import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  createTestClient,
  jsonResponse,
  makeReportData,
  makeTestBundle,
  parseJsonBody,
  reportSuccessResponse,
  sseChunk,
  sseResponse,
  type CapturedLog,
  type FetchCall,
} from "./gemini.test-helpers.js";

const T0 = 1_700_000_000_000;

const CACHE_ENV = {
  GEMINI_EXPLICIT_CACHE_ENABLED: "true",
  GEMINI_CACHE_MIN_TOKENS: "10",
  GEMINI_CACHE_TTL_SECONDS: "1800",
  GEMINI_CACHE_REFRESH_SAFETY_SECONDS: "300",
};

function cacheResource(
  name: string,
  expireAtMs: number,
  totalTokenCount = 12345,
): Response {
  return jsonResponse({
    name,
    expireTime: new Date(expireAtMs).toISOString(),
    usageMetadata: { totalTokenCount },
  });
}

function logsFor(logs: CapturedLog[], event: string): CapturedLog[] {
  return logs.filter((entry) => entry.obj.event === event);
}

function systemInstructionText(body: Record<string, unknown>): string {
  const si = body.systemInstruction as { parts: Array<{ text: string }> };
  return si.parts[0]!.text;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function generateCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((c) => c.url.includes(":generateContent"));
}

function cacheCreateCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter(
    (c) => c.method === "POST" && c.url.endsWith("/cachedContents"),
  );
}

function cacheDeleteCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter(
    (c) => c.method === "DELETE" && c.url.includes("/cachedContents/"),
  );
}

describe("gemini client — explicit context caching", () => {
  test("does not create or attach a cache when explicit caching is disabled", async () => {
    const { client, calls, logs } = createTestClient({
      env: { GEMINI_EXPLICIT_CACHE_ENABLED: "false" },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(cacheCreateCalls(calls).length, 0);
    assert.equal(cacheDeleteCalls(calls).length, 0);
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.cachedContent, undefined);
    assert.ok(typeof body.systemInstruction === "object");
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.cacheMode, "NONE");
    assert.equal(completed[0]!.obj.cacheRequested, false);
  });

  test("skips explicit cache for models outside the documented capability map", async () => {
    const { client, calls, logs } = createTestClient({
      env: { ...CACHE_ENV, GEMINI_MODEL: "gemini-2.0-flash" },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.cacheMode, "NONE");
    assert.equal(cacheCreateCalls(calls).length, 0);
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.cachedContent, undefined);
    assert.ok(systemInstructionText(body).includes("## 1. Assistant Personality"));
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.cacheMode, "NONE");
  });

  test("skips explicit cache when the SDK capability reports it unavailable", async () => {
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      clientOptions: { capabilities: { explicitCache: false } },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.cacheMode, "NONE");
    assert.equal(cacheCreateCalls(calls).length, 0);
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.cacheMode, "NONE");
  });

  test("skips explicit cache when the stable prefix is below the configured minimum", async () => {
    const { client, calls, logs } = createTestClient({
      env: { ...CACHE_ENV, GEMINI_CACHE_MIN_TOKENS: "100000" },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.cacheMode, "NONE");
    assert.equal(cacheCreateCalls(calls).length, 0);
    const skipped = logsFor(logs, "gemini.cache.skipped");
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]!.obj.reason, "PREFIX_TOO_SMALL");
    assert.equal(skipped[0]!.obj.cacheMinTokens, 100000);
    // Metadata only — never the knowledge content itself.
    assert.ok(!JSON.stringify(skipped[0]!.obj).includes("Always be accurate"));
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.cachedContent, undefined);
    assert.ok(typeof body.systemInstruction === "object");
  });

  test("creates one cache, reuses it, keeps dynamic data out, and reports cache usage from metadata", async () => {
    let generateCount = 0;
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          return cacheResource("cachedContents/cache-1", T0 + 1_800_000);
        }
        if (call.url.includes(":generateContent")) {
          generateCount++;
          if (generateCount === 1) {
            // No cachedContentTokenCount field: metadata does not confirm a hit.
            return reportSuccessResponse(
              "# Report one",
              "First summary.",
              {
                promptTokenCount: 600,
                candidatesTokenCount: 100,
                totalTokenCount: 700,
              },
            );
          }
          return reportSuccessResponse(
            "# Report two",
            "Second summary.",
            {
              promptTokenCount: 600,
              candidatesTokenCount: 100,
              totalTokenCount: 700,
              cachedContentTokenCount: 500,
            },
          );
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const first = await client.generateReport(
      "UNIQUE-REPORT-MARKER-XYZ focus on login abuse",
      makeReportData(),
    );
    const second = await client.generateReport(
      "UNIQUE-REPORT-MARKER-XYZ follow-up",
      makeReportData(),
    );

    assert.equal(first.text, "# Report one");
    assert.equal(second.text, "# Report two");

    const creates = cacheCreateCalls(calls);
    assert.equal(creates.length, 1);
    const createBody = parseJsonBody(creates[0]!);
    assert.equal(createBody.model, "models/gemini-2.5-flash");
    assert.equal(createBody.ttl, "1800s");
    assert.equal(createBody.displayName, `zero-plus-${"a".repeat(16)}`);
    assert.equal(createBody.tools, undefined);
    const cachedPrefix = systemInstructionText(createBody);
    assert.ok(cachedPrefix.includes("## 1. Assistant Personality"));
    assert.ok(cachedPrefix.includes("Always be accurate and never fabricate data."));
    assert.ok(cachedPrefix.includes("Zero Plus protects websites from bots"));
    // Dynamic report content must never be part of the cached prefix.
    assert.ok(!cachedPrefix.includes("UNIQUE-REPORT-MARKER-XYZ"));
    assert.ok(!cachedPrefix.includes("Test Org"));

    const generates = generateCalls(calls);
    assert.equal(generates.length, 2);
    for (const call of generates) {
      const body = parseJsonBody(call);
      assert.equal(body.cachedContent, "cachedContents/cache-1");
      assert.equal(body.systemInstruction, undefined);
      assert.equal(body.tools, undefined);
    }
    // Dynamic data is still sent in the (non-cached) user turn.
    assert.ok(generates[0]!.body!.includes("UNIQUE-REPORT-MARKER-XYZ"));

    const createdLogs = logsFor(logs, "gemini.cache.created");
    assert.equal(createdLogs.length, 1);
    assert.equal(createdLogs[0]!.obj.cacheCreationTokens, 12345);
    assert.equal(createdLogs[0]!.obj.ttlSeconds, 1800);

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 2);
    assert.equal(completed[0]!.obj.cacheMode, "EXPLICIT");
    assert.equal(completed[0]!.obj.cacheRequested, true);
    // Creation tokens (12345) are never counted as a cache hit.
    assert.equal(completed[0]!.obj.cacheUsed, null);
    assert.equal(completed[0]!.obj.cachedTokens, null);
    assert.equal(completed[1]!.obj.cacheMode, "EXPLICIT");
    assert.equal(completed[1]!.obj.cacheUsed, true);
    assert.equal(completed[1]!.obj.cachedTokens, 500);
    assert.notEqual(completed[1]!.obj.cachedTokens, 12345);

    assert.equal(first.cacheMode, "EXPLICIT");
    assert.equal(first.cachedTokensUsed, null);
    assert.equal(second.cacheMode, "EXPLICIT");
    assert.equal(second.cachedTokensUsed, true);
    assert.equal(second.cachedContentTokens, 500);
  });

  test("single-flights concurrent cache creation for the same key", async () => {
    const gate = deferred();
    const { client, calls } = createTestClient({
      env: CACHE_ENV,
      handler: async (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          await gate.promise;
          return cacheResource("cachedContents/cache-1", T0 + 1_800_000);
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const p1 = client.generateReport("first", makeReportData());
    const p2 = client.generateReport("second", makeReportData());
    await new Promise((resolve) => setTimeout(resolve, 10));
    gate.resolve();
    await Promise.all([p1, p2]);

    assert.equal(cacheCreateCalls(calls).length, 1);
    const generates = generateCalls(calls);
    assert.equal(generates.length, 2);
    for (const call of generates) {
      assert.equal(parseJsonBody(call).cachedContent, "cachedContents/cache-1");
    }
  });

  test("creates a new cache and deletes the old one when the knowledge version changes", async () => {
    let currentBundle = makeTestBundle({
      version: "sha256:" + "a".repeat(64),
    });
    let createCount = 0;
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      clientOptions: { knowledgeLoader: async () => currentBundle },
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          createCount++;
          return cacheResource(
            `cachedContents/cache-${createCount}`,
            T0 + 1_800_000,
          );
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const first = await client.generateReport("one", makeReportData());
    currentBundle = makeTestBundle({ version: "sha256:" + "b".repeat(64) });
    const second = await client.generateReport("two", makeReportData());

    assert.equal(first.knowledgeVersion, "sha256:" + "a".repeat(64));
    assert.equal(second.knowledgeVersion, "sha256:" + "b".repeat(64));
    assert.equal(cacheCreateCalls(calls).length, 2);
    const generates = generateCalls(calls);
    assert.equal(parseJsonBody(generates[0]!).cachedContent, "cachedContents/cache-1");
    assert.equal(parseJsonBody(generates[1]!).cachedContent, "cachedContents/cache-2");

    const deletes = cacheDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.ok(deletes[0]!.url.endsWith("/cachedContents/cache-1"));

    const created = logsFor(logs, "gemini.cache.created");
    assert.equal(created.length, 2);
    assert.equal(created[0]!.obj.knowledgeVersion, "sha256:" + "a".repeat(64));
    assert.equal(created[1]!.obj.knowledgeVersion, "sha256:" + "b".repeat(64));
  });

  test("uses the current cache while refreshing it in the background inside the safety window", async () => {
    let createCount = 0;
    const { client, calls, logs, setNow } = createTestClient({
      env: CACHE_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          createCount++;
          const expireAt =
            createCount === 1 ? T0 + 1_800_000 : T0 + 1_600_000 + 1_800_000;
          return cacheResource(`cachedContents/cache-${createCount}`, expireAt);
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("first", makeReportData());
    assert.equal(cacheCreateCalls(calls).length, 1);

    // T0 + 1600s: still valid (expires at T0 + 1800s) but inside the 300s
    // refresh safety window.
    setNow(T0 + 1_600_000);
    await client.generateReport("second", makeReportData());
    await new Promise((resolve) => setTimeout(resolve, 10));

    const generates = generateCalls(calls);
    assert.equal(parseJsonBody(generates[1]!).cachedContent, "cachedContents/cache-1");
    assert.equal(cacheCreateCalls(calls).length, 2);
    const created = logsFor(logs, "gemini.cache.created");
    assert.equal(created.length, 2);
    assert.ok(cacheDeleteCalls(calls).some((c) => c.url.endsWith("/cachedContents/cache-1")));

    // Subsequent requests pick up the refreshed cache without creating more.
    await client.generateReport("third", makeReportData());
    const allGenerates = generateCalls(calls);
    assert.equal(allGenerates.length, 3);
    assert.equal(parseJsonBody(allGenerates[2]!).cachedContent, "cachedContents/cache-2");
    assert.equal(cacheCreateCalls(calls).length, 2);
  });

  test("keeps a retired cache alive until in-flight requests release it", async () => {
    let createCount = 0;
    let generateCount = 0;
    const refreshGate = deferred();
    const generateGate = deferred();

    const { client, calls, setNow } = createTestClient({
      env: CACHE_ENV,
      handler: async (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          createCount++;
          if (createCount === 1) {
            return cacheResource("cachedContents/cache-1", T0 + 1_800_000);
          }
          await refreshGate.promise;
          return cacheResource(
            "cachedContents/cache-2",
            T0 + 1_600_000 + 1_800_000,
          );
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) {
          generateCount++;
          if (generateCount === 2) await generateGate.promise;
          return reportSuccessResponse();
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("first", makeReportData());
    assert.equal(cacheCreateCalls(calls).length, 1);

    setNow(T0 + 1_600_000);
    const pending = client.generateReport("second", makeReportData());
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cacheCreateCalls(calls).length, 2);
    assert.equal(generateCalls(calls).length, 2);
    // Refresh is still gated; no delete yet.
    assert.equal(cacheDeleteCalls(calls).length, 0);

    // Let the refreshed cache install while the second request still uses cache-1.
    refreshGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cacheDeleteCalls(calls).length, 0);

    // Finish the in-flight request: now cache-1 can be deleted.
    generateGate.resolve();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const deletes = cacheDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.ok(deletes[0]!.url.endsWith("/cachedContents/cache-1"));
    assert.equal(parseJsonBody(generateCalls(calls)[1]!).cachedContent, "cachedContents/cache-1");
  });

  test("creates a fresh cache after the current one has expired", async () => {
    let createCount = 0;
    const { client, calls, setNow } = createTestClient({
      env: CACHE_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          createCount++;
          const expireAt =
            createCount === 1 ? T0 + 1_800_000 : T0 + 1_800_001 + 1_800_000;
          return cacheResource(`cachedContents/cache-${createCount}`, expireAt);
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("first", makeReportData());
    setNow(T0 + 1_800_001);
    await client.generateReport("second", makeReportData());

    assert.equal(cacheCreateCalls(calls).length, 2);
    const generates = generateCalls(calls);
    assert.equal(parseJsonBody(generates[1]!).cachedContent, "cachedContents/cache-2");
    const deletes = cacheDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.ok(deletes[0]!.url.endsWith("/cachedContents/cache-1"));
  });

  test("falls back to inline stable instructions when cache creation fails", async () => {
    let cacheAttempts = 0;
    const { client, calls, logs } = createTestClient({
      env: { ...CACHE_ENV, GEMINI_MAX_RETRIES: "0" },
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          cacheAttempts++;
          return jsonResponse(
            { error: { code: 500, message: "internal backend error" } },
            500,
          );
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(cacheAttempts, 1);
    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(result.cacheMode, "FALLBACK");
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.cachedContent, undefined);
    assert.ok(systemInstructionText(body).includes("## 1. Assistant Personality"));

    const failed = logsFor(logs, "gemini.cache.creation_failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.obj.reason, "SERVICE_UNAVAILABLE");
    // Provider error body must never be logged or surfaced.
    assert.ok(!JSON.stringify(failed[0]!.obj).includes("internal backend error"));

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.cacheMode, "FALLBACK");
    assert.equal(completed[0]!.obj.cacheRequested, false);
    assert.equal(completed[0]!.obj.cacheUsed, null);
  });

  test("retries without explicit cache when the provider reports the cache invalid", async () => {
    let generateCount = 0;
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          return cacheResource("cachedContents/cache-1", T0 + 1_800_000);
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) {
          generateCount++;
          const body = parseJsonBody(call);
          if (body.cachedContent) {
            return jsonResponse(
              {
                error: {
                  code: 404,
                  message: "CachedContent not found or expired.",
                },
              },
              404,
            );
          }
          return reportSuccessResponse();
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(result.cacheMode, "FALLBACK");
    assert.equal(generateCount, 2);
    const generates = generateCalls(calls);
    const firstBody = parseJsonBody(generates[0]!);
    const secondBody = parseJsonBody(generates[1]!);
    assert.equal(firstBody.cachedContent, "cachedContents/cache-1");
    assert.equal(secondBody.cachedContent, undefined);
    assert.ok(systemInstructionText(secondBody).includes("## 1. Assistant Personality"));

    assert.equal(cacheDeleteCalls(calls).length, 1);
    const fallback = logsFor(logs, "gemini.cache.fallback");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.obj.reason, "CACHE_NOT_FOUND");
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.cacheMode, "FALLBACK");
    assert.equal(completed[0]!.obj.cacheRequested, false);
  });

  test("applies the explicit cache to streaming Chat requests without caching dynamic context", async () => {
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          return cacheResource("cachedContents/cache-1", T0 + 1_800_000);
        }
        if (call.url.includes(":streamGenerateContent?alt=sse")) {
          return sseResponse([
            sseChunk("Hello from stream", {
              finishReason: "STOP",
              usageMetadata: {
                promptTokenCount: 200,
                candidatesTokenCount: 20,
                totalTokenCount: 220,
                cachedContentTokenCount: 150,
              },
            }),
          ]);
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.chat(
      [{ role: "user", content: "hi" }],
      "CHAT-DYNAMIC-CONTEXT-MARKER-123",
    );

    assert.equal(result.text, "Hello from stream");
    assert.equal(result.cacheMode, "EXPLICIT");
    assert.equal(result.cachedContentTokens, 150);
    assert.equal(result.cachedTokensUsed, true);

    const createBody = parseJsonBody(cacheCreateCalls(calls)[0]!);
    const cachedPrefix = systemInstructionText(createBody);
    assert.ok(!cachedPrefix.includes("CHAT-DYNAMIC-CONTEXT-MARKER-123"));
    assert.ok(!cachedPrefix.includes("hi"));

    const streamCall = calls.find((c) =>
      c.url.includes(":streamGenerateContent?alt=sse"),
    )!;
    const body = parseJsonBody(streamCall);
    assert.equal(body.cachedContent, "cachedContents/cache-1");
    assert.equal(body.systemInstruction, undefined);
    assert.ok(streamCall.body!.includes("CHAT-DYNAMIC-CONTEXT-MARKER-123"));

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.useCase, "CHAT");
    assert.equal(completed[0]!.obj.cacheMode, "EXPLICIT");
    assert.equal(completed[0]!.obj.cacheUsed, true);
  });

  test("logs cache deletion failures without failing the request", async () => {
    let currentBundle = makeTestBundle({
      version: "sha256:" + "a".repeat(64),
    });
    let createCount = 0;
    const { client, calls, logs } = createTestClient({
      env: CACHE_ENV,
      clientOptions: { knowledgeLoader: async () => currentBundle },
      handler: (call) => {
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          createCount++;
          return cacheResource(
            `cachedContents/cache-${createCount}`,
            T0 + 1_800_000,
          );
        }
        if (call.method === "DELETE" && call.url.includes("/cachedContents/")) {
          return jsonResponse({ error: { message: "delete failed" } }, 500);
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("one", makeReportData());
    currentBundle = makeTestBundle({ version: "sha256:" + "b".repeat(64) });
    const second = await client.generateReport("two", makeReportData());
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(second.text, "# Security Report\nAll good.");
    assert.equal(second.cacheMode, "EXPLICIT");
    assert.equal(cacheDeleteCalls(calls).length, 1);
    const deleteFailed = logsFor(logs, "gemini.cache.delete_failed");
    assert.equal(deleteFailed.length, 1);
    assert.equal(deleteFailed[0]!.obj.providerStatus, 500);
  });
});
