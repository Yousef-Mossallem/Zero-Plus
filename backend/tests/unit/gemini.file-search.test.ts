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

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const UPLOAD_BASE = "https://generativelanguage.googleapis.com/upload/v1beta";

const FILE_SEARCH_ENV = {
  GEMINI_FILE_SEARCH_ENABLED: "true",
  GEMINI_MAX_RETRIES: "0",
};

function logsFor(logs: CapturedLog[], event: string): CapturedLog[] {
  return logs.filter((entry) => entry.obj.event === event);
}

function systemInstructionText(body: Record<string, unknown>): string {
  const si = body.systemInstruction as { parts: Array<{ text: string }> };
  return si.parts[0]!.text;
}

function generateCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((c) => c.url.includes(":generateContent"));
}

function storeCreateCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter(
    (c) => c.method === "POST" && c.url === `${API_BASE}/fileSearchStores`,
  );
}

function uploadCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((c) => c.url.includes(":uploadToFileSearchStore"));
}

function storeDeleteCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter(
    (c) =>
      c.method === "DELETE" && c.url.includes(`${API_BASE}/fileSearchStores/`),
  );
}

function groundedReportResponse(): Response {
  return jsonResponse({
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              text: JSON.stringify({
                content: "# Grounded report",
                summary: "Grounded summary.",
              }),
            },
          ],
        },
        finishReason: "STOP",
        groundingMetadata: {
          groundingChunks: [{ retrievedContext: { text: "source" } }],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 400,
      candidatesTokenCount: 80,
      totalTokenCount: 480,
    },
  });
}

describe("gemini client — optional File Search", () => {
  test("makes no File Search calls and attaches no tools when disabled", async () => {
    const { client, calls, logs } = createTestClient({
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(storeCreateCalls(calls).length, 0);
    assert.equal(uploadCalls(calls).length, 0);
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.tools, undefined);
    const prefix = systemInstructionText(body);
    assert.ok(prefix.includes("Zero Plus protects websites from bots"));
    // File Search documents are never duplicated into the stable prefix.
    assert.ok(!prefix.includes("Dashboard guide."));
    assert.ok(!prefix.includes("Report guide."));

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.fileSearch, "disabled");
    assert.equal(completed[0]!.obj.fileSearchGrounded, null);
  });

  test("creates a store, uploads documents in manifest order, and attaches tools", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op-1", done: true });
        }
        if (call.url.includes(":generateContent")) return groundedReportResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Grounded report");

    const creates = storeCreateCalls(calls);
    assert.equal(creates.length, 1);
    assert.deepEqual(parseJsonBody(creates[0]!), {
      displayName: `zero-plus-knowledge-${"a".repeat(12)}`,
    });

    const uploads = uploadCalls(calls);
    assert.equal(uploads.length, 2);
    for (const upload of uploads) {
      assert.equal(
        upload.url,
        `${UPLOAD_BASE}/fileSearchStores/store-1:uploadToFileSearchStore`,
      );
      assert.match(
        upload.headers["content-type"] ?? "",
        /^multipart\/related; boundary=zero-plus-knowledge-boundary$/,
      );
    }
    // Manifest order preserved: pages before reports.
    const firstUpload = uploads[0]!.body!;
    const secondUpload = uploads[1]!.body!;
    assert.ok(firstUpload.includes('"key":"document_id","stringValue":"pages"'));
    assert.ok(firstUpload.includes('"displayName":"pages.md"'));
    assert.ok(firstUpload.includes('"key":"knowledge_version","stringValue":"sha256:' + "a".repeat(64) + '"'));
    assert.ok(firstUpload.includes('"mimeType":"text/markdown"'));
    assert.ok(firstUpload.includes("# Pages\nDashboard guide."));
    assert.ok(secondUpload.includes('"key":"document_id","stringValue":"reports"'));
    assert.ok(secondUpload.includes('"displayName":"reports.md"'));
    assert.ok(secondUpload.includes("# Reports\nReport guide."));
    assert.ok(firstUpload.indexOf("--zero-plus-knowledge-boundary--") > 0);

    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.deepEqual(body.tools, [
      { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-1"] } },
    ]);
    const prefix = systemInstructionText(body);
    assert.ok(prefix.includes("## 1. Assistant Personality"));
    assert.ok(prefix.includes("Always be accurate and never fabricate data."));
    // File Search docs are NOT duplicated in the stable prefix.
    assert.ok(!prefix.includes("Dashboard guide."));
    assert.ok(!prefix.includes("Report guide."));

    const storeReady = logsFor(logs, "gemini.file_search.store_ready");
    assert.equal(storeReady.length, 1);
    assert.equal(storeReady[0]!.obj.documentsUploaded, 2);
    assert.ok(!JSON.stringify(storeReady[0]!.obj).includes("Dashboard guide."));

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.fileSearch, "attached");
    assert.equal(completed[0]!.obj.fileSearchGrounded, true);
  });

  test("reuses the same store for unchanged knowledge and avoids duplicate uploads", async () => {
    const { client, calls } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op-1", done: true });
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("one", makeReportData());
    await client.generateReport("two", makeReportData());

    assert.equal(storeCreateCalls(calls).length, 1);
    assert.equal(uploadCalls(calls).length, 2);
    assert.equal(storeDeleteCalls(calls).length, 0);
    const generates = generateCalls(calls);
    assert.equal(generates.length, 2);
    for (const call of generates) {
      assert.deepEqual(parseJsonBody(call).tools, [
        { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-1"] } },
      ]);
    }
  });

  test("uses an operator-managed store without creating or uploading anything", async () => {
    const { client, calls, logs } = createTestClient({
      env: {
        ...FILE_SEARCH_ENV,
        GEMINI_FILE_SEARCH_STORE: "existing-store",
      },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(storeCreateCalls(calls).length, 0);
    assert.equal(uploadCalls(calls).length, 0);
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.deepEqual(body.tools, [
      {
        fileSearch: {
          fileSearchStoreNames: ["fileSearchStores/existing-store"],
        },
      },
    ]);
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.fileSearch, "attached");
    assert.equal(completed[0]!.obj.fileSearchGrounded, false);
  });

  test("creates a new store, re-uploads, and deletes the old store when the knowledge version changes", async () => {
    let currentBundle = makeTestBundle({
      version: "sha256:" + "a".repeat(64),
    });
    let storeCount = 0;
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      clientOptions: { knowledgeLoader: async () => currentBundle },
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          storeCount++;
          return jsonResponse({ name: `fileSearchStores/store-${storeCount}` });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op", done: true });
        }
        if (call.method === "DELETE" && call.url.includes("/fileSearchStores/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("one", makeReportData());
    currentBundle = makeTestBundle({ version: "sha256:" + "b".repeat(64) });
    await client.generateReport("two", makeReportData());

    assert.equal(storeCreateCalls(calls).length, 2);
    const uploads = uploadCalls(calls);
    assert.equal(uploads.length, 4);
    assert.ok(uploads[0]!.url.includes("store-1"));
    assert.ok(uploads[2]!.url.includes("store-2"));
    assert.ok(uploads[2]!.body!.includes('"key":"knowledge_version","stringValue":"sha256:' + "b".repeat(64) + '"'));

    const deletes = storeDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0]!.url, `${API_BASE}/fileSearchStores/store-1`);

    const generates = generateCalls(calls);
    assert.deepEqual(parseJsonBody(generates[0]!).tools, [
      { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-1"] } },
    ]);
    assert.deepEqual(parseJsonBody(generates[1]!).tools, [
      { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-2"] } },
    ]);
    assert.equal(logsFor(logs, "gemini.file_search.store_ready").length, 2);
  });

  test("falls back safely when store creation fails", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse(
            { error: { code: 500, message: "store backend down" } },
            500,
          );
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(storeCreateCalls(calls).length, 1);
    assert.equal(uploadCalls(calls).length, 0);
    assert.equal(storeDeleteCalls(calls).length, 0);

    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.tools, undefined);
    assert.ok(systemInstructionText(body).includes("## 1. Assistant Personality"));

    const initFailed = logsFor(logs, "gemini.file_search.initialization_failed");
    assert.equal(initFailed.length, 1);
    assert.equal(initFailed[0]!.obj.reason, "SERVICE_UNAVAILABLE");
    assert.ok(!JSON.stringify(initFailed[0]!.obj).includes("store backend down"));
    const fallback = logsFor(logs, "gemini.file_search.fallback");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.obj.reason, "STORE_UNAVAILABLE");

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.fileSearch, "fallback");
    assert.equal(completed[0]!.obj.fileSearchGrounded, null);
  });

  test("deletes a partially initialized store when an upload fails", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse(
            { error: { code: 400, message: "bad upload payload" } },
            400,
          );
        }
        if (call.method === "DELETE" && call.url.includes("/fileSearchStores/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.text, "# Security Report\nAll good.");
    assert.equal(uploadCalls(calls).length, 1);
    const deletes = storeDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0]!.url, `${API_BASE}/fileSearchStores/store-1`);

    const initFailed = logsFor(logs, "gemini.file_search.initialization_failed");
    assert.equal(initFailed.length, 1);
    assert.equal(initFailed[0]!.obj.reason, "INVALID_REQUEST");
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.tools, undefined);
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.fileSearch, "fallback");
    assert.equal(completed[0]!.obj.fileSearchGrounded, null);
  });

  test("retries without tools when the provider rejects File Search, and does not retry it for that version", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op", done: true });
        }
        if (call.method === "DELETE" && call.url.includes("/fileSearchStores/")) {
          return jsonResponse({});
        }
        if (call.url.includes(":generateContent")) {
          const body = parseJsonBody(call);
          if (body.tools) {
            return jsonResponse(
              {
                error: {
                  code: 400,
                  message: "File search is not supported for this model.",
                },
              },
              400,
            );
          }
          // Even if the response carries grounding metadata, it must not be
          // reported as grounded when tools were not attached.
          return groundedReportResponse();
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("first", makeReportData());

    assert.equal(result.text, "# Grounded report");
    assert.equal(result.cacheMode, "NONE");
    const generates = generateCalls(calls);
    assert.equal(generates.length, 2);
    assert.ok(parseJsonBody(generates[0]!).tools);
    assert.equal(parseJsonBody(generates[1]!).tools, undefined);
    assert.ok(
      systemInstructionText(parseJsonBody(generates[1]!)).includes(
        "## 1. Assistant Personality",
      ),
    );
    const deletes = storeDeleteCalls(calls);
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0]!.url, `${API_BASE}/fileSearchStores/store-1`);

    const fallback = logsFor(logs, "gemini.file_search.fallback");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.obj.reason, "STORE_INVALID");
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.fileSearch, "fallback");
    assert.equal(completed[0]!.obj.fileSearchGrounded, null);
    assert.equal(completed[0]!.obj.cacheMode, "NONE");

    // A follow-up request for the same version does not try File Search again.
    const second = await client.generateReport("second", makeReportData());
    assert.equal(second.text, "# Grounded report");
    assert.equal(storeCreateCalls(calls).length, 1);
    assert.equal(uploadCalls(calls).length, 2);
    const allGenerates = generateCalls(calls);
    assert.equal(allGenerates.length, 3);
    assert.equal(parseJsonBody(allGenerates[2]!).tools, undefined);
    const completedAll = logsFor(logs, "gemini.request.completed");
    assert.equal(completedAll.length, 2);
    assert.equal(completedAll[1]!.obj.fileSearch, "fallback");
    assert.equal(completedAll[1]!.obj.fileSearchGrounded, null);
  });

  test("falls back without calls when there are no File Search documents", async () => {
    const bundle = makeTestBundle({ fileSearchDocs: [] });
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      bundle,
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("report", makeReportData());

    assert.equal(storeCreateCalls(calls).length, 0);
    assert.equal(uploadCalls(calls).length, 0);
    const fallback = logsFor(logs, "gemini.file_search.fallback");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.obj.reason, "NO_DOCUMENTS");
    const body = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(body.tools, undefined);
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.fileSearch, "fallback");
  });

  test("falls back without calls when the File Search capability is unavailable", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      clientOptions: { capabilities: { fileSearch: false } },
      handler: (call) => {
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    await client.generateReport("report", makeReportData());

    assert.equal(storeCreateCalls(calls).length, 0);
    assert.equal(uploadCalls(calls).length, 0);
    const fallback = logsFor(logs, "gemini.file_search.fallback");
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0]!.obj.reason, "FEATURE_UNAVAILABLE");
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.fileSearch, "fallback");
  });

  test("attaches File Search tools to streaming Chat requests and reports grounding", async () => {
    const { client, calls, logs } = createTestClient({
      env: FILE_SEARCH_ENV,
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op", done: true });
        }
        if (call.url.includes(":streamGenerateContent?alt=sse")) {
          return sseResponse([
            sseChunk("Grounded answer", {
              finishReason: "STOP",
              grounding: true,
              usageMetadata: {
                promptTokenCount: 300,
                candidatesTokenCount: 20,
                totalTokenCount: 320,
              },
            }),
          ]);
        }
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);

    assert.equal(result.text, "Grounded answer");
    const streamCall = calls.find((c) =>
      c.url.includes(":streamGenerateContent?alt=sse"),
    )!;
    const body = parseJsonBody(streamCall);
    assert.deepEqual(body.tools, [
      { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-1"] } },
    ]);
    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.obj.useCase, "CHAT");
    assert.equal(completed[0]!.obj.fileSearch, "attached");
    assert.equal(completed[0]!.obj.fileSearchGrounded, true);
  });

  test("stores File Search tools inside the explicit cache when both features are enabled", async () => {
    const { client, calls, logs } = createTestClient({
      env: {
        ...FILE_SEARCH_ENV,
        GEMINI_EXPLICIT_CACHE_ENABLED: "true",
        GEMINI_CACHE_MIN_TOKENS: "10",
      },
      handler: (call) => {
        if (call.method === "POST" && call.url === `${API_BASE}/fileSearchStores`) {
          return jsonResponse({ name: "fileSearchStores/store-1" });
        }
        if (call.url.includes(":uploadToFileSearchStore")) {
          return jsonResponse({ name: "operations/op", done: true });
        }
        if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
          return jsonResponse({
            name: "cachedContents/cache-1",
            expireTime: new Date(1_700_000_000_000 + 1_800_000).toISOString(),
            usageMetadata: { totalTokenCount: 9000 },
          });
        }
        if (call.url.includes(":generateContent")) return reportSuccessResponse();
        throw new Error(`unexpected call ${call.method} ${call.url}`);
      },
    });

    const result = await client.generateReport("report", makeReportData());

    assert.equal(result.cacheMode, "EXPLICIT");
    const cacheCreate = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/cachedContents"),
    )!;
    const cacheBody = parseJsonBody(cacheCreate);
    assert.deepEqual(cacheBody.tools, [
      { fileSearch: { fileSearchStoreNames: ["fileSearchStores/store-1"] } },
    ]);
    const cachedPrefix = systemInstructionText(cacheBody);
    assert.ok(cachedPrefix.includes("## 1. Assistant Personality"));
    assert.ok(!cachedPrefix.includes("Dashboard guide."));

    const generateBody = parseJsonBody(generateCalls(calls)[0]!);
    assert.equal(generateBody.cachedContent, "cachedContents/cache-1");
    assert.equal(generateBody.systemInstruction, undefined);
    assert.equal(generateBody.tools, undefined);

    const completed = logsFor(logs, "gemini.request.completed");
    assert.equal(completed[0]!.obj.cacheMode, "EXPLICIT");
    assert.equal(completed[0]!.obj.fileSearch, "attached");
  });
});
