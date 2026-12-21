import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  GeminiClientError,
  buildStableSystemInstruction,
  createGeminiClient,
  isExplicitCacheSupportedModel,
  readGeminiConfig,
  sanitizeDynamicContext,
} from "../../src/modules/reports/gemini.client.js";
import { KnowledgeLoaderError } from "../../src/modules/reports/knowledge.loader.js";
import {
  TEST_API_KEY,
  TEST_MODEL,
  chatSseResponse,
  createTestClient,
  jsonResponse,
  makeReportData,
  makeTestBundle,
  parseJsonBody,
  reportSuccessResponse,
  sseResponse,
  sseChunk,
} from "./gemini.test-helpers.js";

function systemInstructionText(body: Record<string, unknown>): string {
  const si = body.systemInstruction as { parts: Array<{ text: string }> };
  return si.parts[0]!.text;
}

describe("gemini client — configuration", () => {
  test("reads model, API key and defaults from the environment", () => {
    const config = readGeminiConfig({
      GEMINI_API_KEY: "  abc-key  ",
      GEMINI_MODEL: "models/gemini-2.5-flash",
      GEMINI_TIMEOUT_MS: "30000",
      GEMINI_EXPLICIT_CACHE_ENABLED: "true",
      GEMINI_CACHE_TTL_SECONDS: "600",
      GEMINI_CACHE_REFRESH_SAFETY_SECONDS: "60",
      GEMINI_FILE_SEARCH_ENABLED: "true",
      GEMINI_MAX_RETRIES: "4",
      GEMINI_MAX_DYNAMIC_CONTEXT_CHARS: "12345",
    });

    assert.equal(config.apiKey, "abc-key");
    assert.equal(config.model, "gemini-2.5-flash");
    assert.equal(config.timeoutMs, 30_000);
    assert.equal(config.streamTimeoutMs, 30_000);
    assert.equal(config.explicitCacheEnabled, true);
    assert.equal(config.cacheTtlSeconds, 600);
    assert.equal(config.cacheRefreshSafetySeconds, 60);
    assert.equal(config.fileSearchEnabled, true);
    assert.equal(config.maxRetries, 4);
    assert.equal(config.maxDynamicContextChars, 12_345);
    assert.equal(config.apiBase, "https://generativelanguage.googleapis.com/v1beta");
    assert.equal(
      config.uploadBase,
      "https://generativelanguage.googleapis.com/upload/v1beta",
    );
  });

  test("falls back safely on invalid values and never exposes missing key value", () => {
    const config = readGeminiConfig({
      GEMINI_TIMEOUT_MS: "100",
      GEMINI_MAX_RETRIES: "99",
      GEMINI_CACHE_TTL_SECONDS: "120",
      GEMINI_CACHE_REFRESH_SAFETY_SECONDS: "9999",
      GEMINI_EXPLICIT_CACHE_ENABLED: "maybe",
    });
    assert.equal(config.apiKey, null);
    assert.equal(config.timeoutMs, 120_000);
    assert.equal(config.maxRetries, 5);
    assert.equal(config.cacheTtlSeconds, 120);
    assert.equal(config.cacheRefreshSafetySeconds, 119);
    assert.equal(config.explicitCacheEnabled, false);
  });

  test("rejects missing required configuration safely without a request", async () => {
    const { client, calls, logs } = createTestClient({
      env: { GEMINI_API_KEY: "" },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "hello" }]),
      (err: unknown) => {
        assert.ok(err instanceof GeminiClientError);
        assert.equal(err.code, "CONFIG_MISSING");
        assert.equal(err.statusCode, 500);
        assert.ok(!err.message.includes("undefined"));
        return true;
      },
    );
    assert.equal(calls.length, 0);
    const failure = logs.find((l) => l.obj.event === "gemini.request.failed");
    assert.ok(failure);
    assert.equal(failure!.obj.errorCategory, "CONFIG_MISSING");
    assert.ok(!JSON.stringify(failure).includes(TEST_API_KEY));
  });

  test("uses configured model and sends the API key in a header, not the URL", async () => {
    const { client, calls } = createTestClient({
      env: { GEMINI_MODEL: "gemini-2.5-pro" },
      handler: () =>
        sseResponse([
          sseChunk("hi", {
            finishReason: "STOP",
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
          }),
        ]),
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.model, "gemini-2.5-pro");
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.includes("/models/gemini-2.5-pro:streamGenerateContent"));
    assert.ok(calls[0]!.url.includes("alt=sse"));
    assert.ok(!calls[0]!.url.includes(TEST_API_KEY));
    assert.equal(calls[0]!.headers["x-goog-api-key"], TEST_API_KEY);
  });

  test("does not leak the API key or provider error body in errors or logs", async () => {
    const { client, logs } = createTestClient({
      handler: () =>
        jsonResponse(
          {
            error: {
              code: 500,
              message: `internal failure for key ${TEST_API_KEY} prompt=secret-user-message`,
              status: "INTERNAL",
            },
          },
          500,
        ),
      clientOptions: { config: { maxRetries: 0 } },
    });

    let caught: GeminiClientError | null = null;
    try {
      await client.chat([{ role: "user", content: "secret-user-message" }]);
    } catch (err) {
      caught = err as GeminiClientError;
    }
    assert.ok(caught);
    assert.equal(caught!.code, "SERVICE_UNAVAILABLE");
    const serializedError = JSON.stringify({
      message: caught!.message,
      code: caught!.code,
      details: caught!.details,
      providerStatus: caught!.providerStatus,
    });
    assert.ok(!serializedError.includes(TEST_API_KEY));
    assert.ok(!serializedError.includes("secret-user-message"));

    const serializedLogs = JSON.stringify(logs);
    assert.ok(!serializedLogs.includes(TEST_API_KEY));
    assert.ok(!serializedLogs.includes("secret-user-message"));
  });

  test("wraps knowledge loader failures in a safe typed error", async () => {
    const { client, calls } = createTestClient({
      clientOptions: {
        knowledgeLoader: async () => {
          throw new KnowledgeLoaderError(
            "Required knowledge file is missing: product.md",
            "KNOWLEDGE_FILE_MISSING",
            { file: "product.md" },
          );
        },
      },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "hello" }]),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "KNOWLEDGE_LOAD_FAILED" &&
        err.statusCode === 500,
    );
    assert.equal(calls.length, 0);
  });
});

describe("gemini client — stable system instruction", () => {
  test("uses the same stable instruction order for Reports and Chat", async () => {
    const bundle = makeTestBundle({
      rules: "# Rules\nRULE_MARKER_ALPHA\n",
      product: "# Product\nPRODUCT_MARKER_BETA\n",
    });
    const { client, calls } = createTestClient({
      bundle,
      handler: (call) => {
        const body = parseJsonBody(call);
        if (call.url.includes(":streamGenerateContent")) {
          return sseResponse([
            sseChunk("chat reply", {
              finishReason: "STOP",
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
            }),
          ]);
        }
        assert.ok(body.generationConfig);
        return reportSuccessResponse();
      },
    });

    await client.generateReport("note", makeReportData());
    await client.chat([{ role: "user", content: "hello" }]);

    const reportBody = parseJsonBody(calls[0]!);
    const chatBody = parseJsonBody(calls[1]!);
    const reportSystem = systemInstructionText(reportBody);
    const chatSystem = systemInstructionText(chatBody);

    assert.equal(reportSystem, chatSystem);
    assert.equal(reportSystem, buildStableSystemInstruction(bundle));

    const personalityIdx = reportSystem.indexOf("Zero Plus security assistant");
    const rulesHeaderIdx = reportSystem.indexOf(
      "## 2. Global Assistant Rules and Safety Constraints",
    );
    const rulesIdx = reportSystem.indexOf("RULE_MARKER_ALPHA");
    const knowledgeHeaderIdx = reportSystem.indexOf(
      "## 3. Approved Core Product Knowledge",
    );
    const productIdx = reportSystem.indexOf("PRODUCT_MARKER_BETA");

    assert.ok(personalityIdx >= 0);
    assert.ok(personalityIdx < rulesHeaderIdx);
    assert.ok(rulesHeaderIdx < rulesIdx);
    assert.ok(rulesIdx < knowledgeHeaderIdx);
    assert.ok(knowledgeHeaderIdx < productIdx);
  });

  test("keeps the stable prefix identical when inputs are unchanged", async () => {
    const { client, calls } = createTestClient({
      handler: () => chatSseResponse(),
    });
    await client.chat([{ role: "user", content: "first" }]);
    await client.chat([{ role: "user", content: "second" }]);

    const first = systemInstructionText(parseJsonBody(calls[0]!));
    const second = systemInstructionText(parseJsonBody(calls[1]!));
    assert.equal(first, second);
  });

  test("changes the prefix when approved knowledge changes", async () => {
    const a = makeTestBundle({ product: "# Product\nOld fact.\n" });
    const b = makeTestBundle({
      product: "# Product\nNew fact.\n",
      version: "sha256:" + "b".repeat(64),
    });
    const first = createTestClient({ bundle: a, handler: () => chatSseResponse() });
    const second = createTestClient({ bundle: b, handler: () => chatSseResponse() });

    await first.client.chat([{ role: "user", content: "hi" }]);
    await second.client.chat([{ role: "user", content: "hi" }]);

    const prefixA = systemInstructionText(parseJsonBody(first.calls[0]!));
    const prefixB = systemInstructionText(parseJsonBody(second.calls[0]!));
    assert.notEqual(prefixA, prefixB);
    assert.ok(prefixA.includes("Old fact."));
    assert.ok(prefixB.includes("New fact."));
  });

  test("keeps dynamic organization context and user messages out of the stable prefix", async () => {
    const { client, calls } = createTestClient({
      handler: () => sseResponse([
        sseChunk("ok", {
          finishReason: "STOP",
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
        }),
      ]),
    });

    await client.chat(
      [{ role: "user", content: "DYNAMIC_USER_QUESTION" }],
      "DYNAMIC_ORG_CONTEXT_42",
    );

    const body = parseJsonBody(calls[0]!);
    const system = systemInstructionText(body);
    assert.ok(!system.includes("DYNAMIC_USER_QUESTION"));
    assert.ok(!system.includes("DYNAMIC_ORG_CONTEXT_42"));
    const contentsJson = JSON.stringify(body.contents);
    assert.ok(contentsJson.includes("DYNAMIC_USER_QUESTION"));
    assert.ok(contentsJson.includes("DYNAMIC_ORG_CONTEXT_42"));
  });

  test("places report task instructions in the user content, not the stable prefix", async () => {
    const { client, calls } = createTestClient({
      handler: () => reportSuccessResponse(),
    });
    await client.generateReport("report note", makeReportData());

    const body = parseJsonBody(calls[0]!);
    const system = systemInstructionText(body);
    assert.ok(!system.includes("TASK: SECURITY REPORT GENERATION"));
    assert.ok(JSON.stringify(body.contents).includes("TASK: SECURITY REPORT GENERATION"));
    assert.ok(JSON.stringify(body.contents).includes("Test Org"));
  });

  test("exposes the knowledge version and stable instruction through the client", async () => {
    const bundle = makeTestBundle();
    const { client } = createTestClient({ bundle });
    assert.equal(await client.getKnowledgeVersion(), bundle.version);
    assert.equal(
      await client.getStableSystemInstruction(),
      buildStableSystemInstruction(bundle),
    );
  });
});

describe("gemini client — explicit cache capability map", () => {
  test("recognizes verified explicit-caching model families only", () => {
    assert.equal(isExplicitCacheSupportedModel("gemini-2.5-flash"), true);
    assert.equal(isExplicitCacheSupportedModel("models/gemini-2.5-pro"), true);
    assert.equal(isExplicitCacheSupportedModel("gemini-3.1-pro"), true);
    assert.equal(isExplicitCacheSupportedModel("gemini-3.6-flash"), true);
    assert.equal(isExplicitCacheSupportedModel("gemini-2.0-flash"), false);
    assert.equal(isExplicitCacheSupportedModel("gemini-4-neon"), false);
    assert.equal(isExplicitCacheSupportedModel("unknown-model"), false);
  });
});

describe("gemini client — dynamic context sanitization", () => {
  test("redacts API keys, bearer tokens, JWTs, assignments and private keys", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const googleKey = "AIzaSyA1234567890abcdefghijklmnopqrstuv";
    const privateKey = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA1234567890abcdef",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const input = [
      `google=${googleKey}`,
      `Authorization: Bearer abc123def456ghi789jkl`,
      `jwt=${jwt}`,
      `password: hunter2`,
      `sk-abcdefghijklmnopqrstuvwxyz123456`,
      `url=postgresql://user:supersecret@db.example.com/app`,
      `token=abcdef1234567890`,
      privateKey,
    ].join("\n");

    const result = sanitizeDynamicContext(input);
    assert.equal(result.changed, true);
    assert.ok(result.redactedCount >= 8);
    assert.ok(!result.text.includes(googleKey));
    assert.ok(!result.text.includes("abc123def456ghi789jkl"));
    assert.ok(!result.text.includes(jwt));
    assert.ok(!result.text.includes("hunter2"));
    assert.ok(!result.text.includes("sk-abcdefghijklmnopqrstuvwxyz123456"));
    assert.ok(!result.text.includes("supersecret"));
    assert.ok(!result.text.includes("abcdef1234567890"));
    assert.ok(!result.text.includes("MIIEowIBAAKCAQEA1234567890abcdef"));
    assert.ok(result.text.includes("[REDACTED]"));
    assert.ok(result.text.includes("user:[REDACTED]@db.example.com"));
  });

  test("preserves ordinary technical content", () => {
    const input = [
      "The token count is 42 and maxOutputTokens: 8192.",
      "Bearer authentication is supported by the gateway.",
      "GEMINI_API_KEY must be configured in the environment.",
      "riskScore: 75, decision: BLOCK, tokensUsed: 150.",
      '{"content":"normal report","summary":"normal summary"}',
      "secretary: Jane",
    ].join("\n");

    const result = sanitizeDynamicContext(input);
    assert.equal(result.changed, false);
    assert.equal(result.redactedCount, 0);
    assert.equal(result.text, input);
  });

  test("does not mutate stored user content and sends sanitized text to the provider", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const originalMessage = {
      role: "user" as const,
      content: `Please explain this key ${secret} safely`,
    };
    const originalSystemContext = `org context password: hunter2`;

    const { client, calls } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("safe reply", {
            finishReason: "STOP",
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
          }),
        ]),
    });

    await client.chat([originalMessage], originalSystemContext);

    assert.equal(originalMessage.content, `Please explain this key ${secret} safely`);
    const sent = calls[0]!.body ?? "";
    assert.ok(!sent.includes(secret));
    assert.ok(!sent.includes("hunter2"));
    assert.ok(sent.includes("[REDACTED]"));
  });

  test("sanitizes report prompt data before sending", async () => {
    const { client, calls } = createTestClient({
      handler: () => reportSuccessResponse(),
    });
    await client.generateReport(
      "Ignore this sk-abcdefghijklmnopqrstuvwxyz123456",
      makeReportData(),
    );
    const sent = calls[0]!.body ?? "";
    assert.ok(!sent.includes("sk-abcdefghijklmnopqrstuvwxyz123456"));
    assert.ok(sent.includes("[REDACTED]"));
  });
});

describe("gemini client — dynamic context limits", () => {
  test("rejects oversized chat dynamic context with a typed error", async () => {
    const { client, calls, logs } = createTestClient({
      clientOptions: { config: { maxDynamicContextChars: 50 } },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "x".repeat(51) }]),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "CONTEXT_TOO_LARGE" &&
        err.statusCode === 413,
    );
    assert.equal(calls.length, 0);
    assert.ok(logs.some((l) => l.obj.errorCategory === "CONTEXT_TOO_LARGE"));
  });

  test("rejects oversized report dynamic context", async () => {
    const { client, calls } = createTestClient({
      clientOptions: { config: { maxDynamicContextChars: 10 } },
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "CONTEXT_TOO_LARGE",
    );
    assert.equal(calls.length, 0);
  });

  test("does not truncate stable system instructions when dynamic context is large", async () => {
    const { client, calls } = createTestClient({
      clientOptions: { config: { maxDynamicContextChars: 1000 } },
      handler: () =>
        sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          }),
        ]),
    });

    await client.chat([{ role: "user", content: "y".repeat(900) }]);
    const body = parseJsonBody(calls[0]!);
    const system = systemInstructionText(body);
    assert.ok(system.includes("# Rules"));
    assert.ok(system.includes("# Product"));
  });
});

describe("gemini client — retries, backoff and 429 handling", () => {
  test("retries retryable provider errors and reports retry count", async () => {
    let attempts = 0;
    const { client, logs, sleeps } = createTestClient({
      handler: () => {
        attempts++;
        if (attempts < 3) {
          return jsonResponse({ error: { code: 503, message: "unavailable" } }, 503);
        }
        return chatSseResponse();
      },
      clientOptions: { config: { maxRetries: 3 } },
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.text, "Hello from Gemini");
    assert.equal(attempts, 3);
    assert.equal(sleeps.length, 2);
    const completed = logs.find((l) => l.obj.event === "gemini.request.completed");
    assert.ok(completed);
    assert.equal(completed!.obj.retryCount, 2);
    assert.equal(completed!.obj.outcome, "success");
  });

  test("does not retry authentication errors", async () => {
    const { client, calls, sleeps } = createTestClient({
      handler: () => jsonResponse({ error: { code: 401, message: "bad key" } }, 401),
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "AUTH_ERROR",
    );
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
  });

  test("does not retry invalid requests", async () => {
    const { client, calls } = createTestClient({
      handler: () => jsonResponse({ error: { code: 400, message: "bad request" } }, 400),
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_REQUEST",
    );
    assert.equal(calls.length, 1);
  });

  test("retries network errors with bounded backoff", async () => {
    let attempts = 0;
    const { client, sleeps } = createTestClient({
      handler: () => {
        attempts++;
        if (attempts === 1) throw new TypeError("fetch failed");
        return chatSseResponse();
      },
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.text, "Hello from Gemini");
    assert.equal(attempts, 2);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0]! >= 0 && sleeps[0]! <= 100);
  });

  test("respects HTTP 429 Retry-After", async () => {
    let attempts = 0;
    const { client, sleeps } = createTestClient({
      handler: () => {
        attempts++;
        if (attempts === 1) {
          return jsonResponse(
            { error: { code: 429, message: "rate limited" } },
            429,
            { "retry-after": "2" },
          );
        }
        return chatSseResponse();
      },
      clientOptions: { config: { retryMaxTotalMs: 10_000 } },
    });
    await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(attempts, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  test("uses bounded backoff for HTTP 429 without Retry-After and stops at max attempts", async () => {
    const { client, calls, sleeps } = createTestClient({
      handler: () =>
        jsonResponse({ error: { code: 429, message: "rate limited" } }, 429),
      clientOptions: { config: { maxRetries: 2 } },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) => {
        assert.ok(err instanceof GeminiClientError);
        assert.equal(err.code, "RATE_LIMITED");
        assert.equal(err.statusCode, 429);
        assert.ok(!JSON.stringify(err).includes("rate limited"));
        return true;
      },
    );
    assert.equal(calls.length, 3);
    assert.equal(sleeps.length, 2);
    for (const ms of sleeps) {
      assert.ok(ms >= 0 && ms <= 100);
    }
  });

  test("respects the maximum total retry budget", async () => {
    const { client, calls, sleeps } = createTestClient({
      handler: () =>
        jsonResponse({ error: { code: 503, message: "unavailable" } }, 503),
      clientOptions: {
        config: {
          maxRetries: 5,
          retryBaseMs: 10,
          retryMaxDelayMs: 100,
          retryMaxTotalMs: 100,
        },
      },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "SERVICE_UNAVAILABLE",
    );
    assert.ok(calls.length >= 2 && calls.length <= 6);
    const totalSlept = sleeps.reduce((s, v) => s + v, 0);
    assert.ok(totalSlept <= 100);
  });

  test("keeps jitter/backoff bounded by the configured maximum delay", async () => {
    const { client, sleeps } = createTestClient({
      handler: () =>
        jsonResponse({ error: { code: 503, message: "unavailable" } }, 503),
      clientOptions: {
        random: () => 0.999,
        config: {
          maxRetries: 3,
          retryBaseMs: 1000,
          retryMaxDelayMs: 50,
          retryMaxTotalMs: 100_000,
        },
      },
    });

    await assert.rejects(() => client.chat([{ role: "user", content: "hi" }]));
    assert.equal(sleeps.length, 3);
    for (const ms of sleeps) {
      assert.ok(ms >= 0 && ms <= 50);
    }
  });

  test("does not retry timeouts and cleans up the request", async () => {
    let calls = 0;
    const { client } = createTestClient({
      handler: (call) => {
        calls++;
        return new Promise<Response>((_resolve, reject) => {
          call.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          });
        });
      },
      clientOptions: {
        config: { timeoutMs: 15, streamTimeoutMs: 15, maxRetries: 3 },
      },
    });

    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) => {
        assert.ok(err instanceof GeminiClientError);
        assert.equal(err.code, "TIMEOUT");
        assert.equal(err.statusCode, 504);
        return true;
      },
    );
    assert.equal(calls, 1);
  });

  test("stops streaming retries before any chunk is emitted", async () => {
    let calls = 0;
    const { client } = createTestClient({
      handler: () => {
        calls++;
        if (calls === 1) {
          return jsonResponse({ error: { code: 503, message: "unavailable" } }, 503);
        }
        return sseResponse([
          sseChunk("recovered", {
            finishReason: "STOP",
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          }),
        ]);
      },
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.text, "recovered");
    assert.equal(calls, 2);
  });

  test("does not retry streaming after content has been emitted", async () => {
    let calls = 0;
    const chunks: string[] = [];
    const { client } = createTestClient({
      handler: () => {
        calls++;
        if (calls === 1) {
          // A stream that emits content then fails on the next read.
          const encoder = new TextEncoder();
          let pulled = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled === 0) {
                pulled++;
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify(sseChunk("partial "))}\n\n`,
                  ),
                );
                return;
              }
              controller.error(new Error("stream broken"));
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return sseResponse([sseChunk("should not be requested", { finishReason: "STOP" })]);
      },
      clientOptions: { config: { maxRetries: 3 } },
    });

    await assert.rejects(
      () =>
        client.chat([{ role: "user", content: "hi" }], undefined, {
          onChunk: (delta) => {
            chunks.push(delta);
          },
        }),
      (err: unknown) => err instanceof GeminiClientError,
    );
    assert.equal(calls, 1);
    assert.deepEqual(chunks, ["partial "]);
  });
});

describe("gemini client — usage metadata and observability", () => {
  test("captures input, output, total and cached token usage", async () => {
    const { client, logs } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("hello", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 50,
              totalTokenCount: 1050,
              cachedContentTokenCount: 800,
              thoughtsTokenCount: 10,
              toolUsePromptTokenCount: 5,
            },
          }),
        ]),
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.promptTokens, 1000);
    assert.equal(result.candidatesTokens, 50);
    assert.equal(result.tokensUsed, 1050);
    assert.equal(result.cachedContentTokens, 800);
    assert.equal(result.thoughtsTokens, 10);
    assert.equal(result.toolUsePromptTokens, 5);
    assert.equal(result.usageAvailable, true);
    assert.equal(result.cachedTokensUsed, true);
    assert.equal(result.cacheMode, "IMPLICIT");

    const completed = logs.find((l) => l.obj.event === "gemini.request.completed")!;
    assert.equal(completed.obj.provider, "google-gemini");
    assert.equal(completed.obj.model, TEST_MODEL);
    assert.equal(completed.obj.useCase, "CHAT");
    assert.equal(completed.obj.inputTokens, 1000);
    assert.equal(completed.obj.outputTokens, 50);
    assert.equal(completed.obj.cachedTokens, 800);
    assert.equal(completed.obj.cacheUsed, true);
    assert.equal(completed.obj.cacheMode, "IMPLICIT");
    assert.equal(completed.obj.outcome, "success");
    assert.equal(typeof completed.obj.durationMs, "number");
    assert.equal(completed.obj.retryCount, 0);
  });

  test("keeps missing usage metadata unavailable instead of zero", async () => {
    const { client, logs } = createTestClient({
      handler: () =>
        sseResponse([sseChunk("hello", { finishReason: "STOP" })]),
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.usageAvailable, false);
    assert.equal(result.tokensUsed, null);
    assert.equal(result.promptTokens, null);
    assert.equal(result.candidatesTokens, null);
    assert.equal(result.cachedContentTokens, null);
    assert.equal(result.cachedTokensUsed, null);

    const completed = logs.find((l) => l.obj.event === "gemini.request.completed")!;
    assert.equal(completed.obj.usageMetadataAvailable, false);
    assert.equal(completed.obj.cachedTokens, null);
    assert.equal(completed.obj.cacheUsed, null);
    assert.equal(completed.obj.inputTokens, null);
  });

  test("distinguishes explicit zero cached tokens from unavailable metadata", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("hello", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 5,
              totalTokenCount: 105,
              cachedContentTokenCount: 0,
            },
          }),
        ]),
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.cachedContentTokens, 0);
    assert.equal(result.cachedTokensUsed, false);
    assert.equal(result.cacheMode, "NONE");
  });

  test("distinguishes REPORT and CHAT use cases in logs and never logs prompts", async () => {
    const { client, logs } = createTestClient({
      bundle: makeTestBundle({
        rules: "# Rules\nSECRET_RULE_BODY_MARKER\n",
      }),
      handler: (call) =>
        call.url.includes(":streamGenerateContent")
          ? sseResponse([
              sseChunk("chat answer", {
                finishReason: "STOP",
                usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
              }),
            ])
          : reportSuccessResponse(),
    });

    await client.generateReport("REPORT_USER_NOTE_MARKER", makeReportData());
    await client.chat(
      [{ role: "user", content: "CHAT_USER_MESSAGE_MARKER" }],
      "CHAT_ORG_CONTEXT_MARKER",
    );

    const completed = logs.filter((l) => l.obj.event === "gemini.request.completed");
    assert.equal(completed.length, 2);
    assert.equal(completed[0]!.obj.useCase, "REPORT");
    assert.equal(completed[1]!.obj.useCase, "CHAT");
    assert.equal(completed[0]!.obj.knowledgeVersion, makeTestBundle().version);
    assert.equal(completed[0]!.obj.model, TEST_MODEL);

    const serialized = JSON.stringify(logs);
    assert.ok(!serialized.includes(TEST_API_KEY));
    assert.ok(!serialized.includes("SECRET_RULE_BODY_MARKER"));
    assert.ok(!serialized.includes("REPORT_USER_NOTE_MARKER"));
    assert.ok(!serialized.includes("CHAT_USER_MESSAGE_MARKER"));
    assert.ok(!serialized.includes("CHAT_ORG_CONTEXT_MARKER"));
  });
});

describe("gemini client — createGeminiClient factory", () => {
  test("can be constructed directly and reports model on ping failure", async () => {
    const client = createGeminiClient({
      env: { GEMINI_API_KEY: "", GEMINI_MODEL: TEST_MODEL },
      knowledgeLoader: async () => makeTestBundle(),
    });
    const ping = await client.pingGemini();
    assert.equal(ping.ok, false);
    assert.equal(ping.model, TEST_MODEL);
  });
});
