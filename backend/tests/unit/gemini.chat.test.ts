import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { GeminiClientError } from "../../src/modules/reports/gemini.client.js";
import {
  TEST_MODEL,
  createTestClient,
  hangingSseResponse,
  jsonResponse,
  parseJsonBody,
  sseChunk,
  sseResponse,
} from "./gemini.test-helpers.js";

describe("gemini client — Chat streaming", () => {
  test("streams a successful multi-chunk response incrementally", async () => {
    const { client, calls, logs } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("Hello"),
          sseChunk(" "),
          sseChunk("world", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 200,
              candidatesTokenCount: 12,
              totalTokenCount: 212,
            },
          }),
        ]),
    });

    const chunks: string[] = [];
    const result = await client.streamChat(
      [{ role: "user", content: "say hello" }],
      undefined,
      { onChunk: (delta) => chunks.push(delta) },
    );

    assert.deepEqual(chunks, ["Hello", " ", "world"]);
    assert.equal(result.text, "Hello world");
    assert.equal(result.model, TEST_MODEL);
    assert.equal(result.promptTokens, 200);
    assert.equal(result.candidatesTokens, 12);
    assert.equal(result.tokensUsed, 212);
    assert.equal(result.finishReason, "STOP");
    assert.equal(result.usageAvailable, true);

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.includes(":streamGenerateContent?alt=sse"));
    const body = parseJsonBody(calls[0]!);
    assert.ok(body.systemInstruction);
    assert.ok(body.contents);
    const gen = body.generationConfig as Record<string, unknown>;
    assert.equal(gen.temperature, 0.55);
    assert.equal(gen.maxOutputTokens, 4096);
    assert.equal(gen.responseMimeType, undefined);

    const completed = logs.find((l) => l.obj.event === "gemini.request.completed");
    assert.ok(completed);
    assert.equal(completed!.obj.useCase, "CHAT");
    assert.equal(completed!.obj.outcome, "success");
  });

  test("parses SSE events split across network reads", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse(
          [
            sseChunk("part one "),
            sseChunk("part two", {
              finishReason: "STOP",
              usageMetadata: {
                promptTokenCount: 10,
                candidatesTokenCount: 4,
                totalTokenCount: 14,
              },
            }),
          ],
          { splitEach: true, includeDone: true },
        ),
    });

    const chunks: string[] = [];
    const result = await client.streamChat(
      [{ role: "user", content: "hi" }],
      undefined,
      { onChunk: (d) => chunks.push(d) },
    );
    assert.equal(result.text, "part one part two");
    assert.deepEqual(chunks, ["part one ", "part two"]);
  });

  test("returns EMPTY_RESPONSE for an empty stream", async () => {
    const { client } = createTestClient({
      handler: () => sseResponse([]),
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "EMPTY_RESPONSE",
    );
  });

  test("returns EMPTY_RESPONSE when stream has finish reason but no text", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse([
          {
            candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 0,
              totalTokenCount: 10,
            },
          },
        ]),
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "EMPTY_RESPONSE",
    );
  });

  test("retries a failure before the first chunk without duplicating output", async () => {
    let attempt = 0;
    const { client, calls } = createTestClient({
      handler: () => {
        attempt++;
        if (attempt === 1) {
          return jsonResponse({ error: { code: 503, message: "unavailable" } }, 503);
        }
        return sseResponse([
          sseChunk("A"),
          sseChunk("B", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 2,
              totalTokenCount: 7,
            },
          }),
        ]);
      },
    });

    const chunks: string[] = [];
    const result = await client.streamChat(
      [{ role: "user", content: "hi" }],
      undefined,
      { onChunk: (d) => chunks.push(d) },
    );
    assert.equal(result.text, "AB");
    assert.deepEqual(chunks, ["A", "B"]);
    assert.equal(calls.length, 2);
  });

  test("handles rate limits before streaming begins", async () => {
    let attempt = 0;
    const { client, sleeps } = createTestClient({
      handler: () => {
        attempt++;
        if (attempt === 1) {
          return jsonResponse(
            { error: { code: 429, message: "quota" } },
            429,
            { "retry-after": "1" },
          );
        }
        return sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]);
      },
      clientOptions: { config: { retryMaxTotalMs: 10_000 } },
    });

    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.text, "ok");
    assert.deepEqual(sleeps, [1000]);
    assert.equal(attempt, 2);
  });

  test("fails safely when the provider rejects the stream with 429 and retries are exhausted", async () => {
    const { client, calls } = createTestClient({
      handler: () =>
        jsonResponse({ error: { code: 429, message: "quota" } }, 429),
      clientOptions: { config: { maxRetries: 0 } },
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "RATE_LIMITED",
    );
    assert.equal(calls.length, 1);
  });

  test("does not retry or duplicate output after chunks were emitted", async () => {
    let calls = 0;
    const chunks: string[] = [];
    const { client } = createTestClient({
      handler: () => {
        calls++;
        const encoder = new TextEncoder();
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled === 0) {
              pulled++;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify(sseChunk("first chunk"))}\n\n`,
                ),
              );
              return;
            }
            controller.error(new Error("connection reset"));
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      clientOptions: { config: { maxRetries: 3 } },
    });

    await assert.rejects(
      () =>
        client.streamChat([{ role: "user", content: "hi" }], undefined, {
          onChunk: (d) => chunks.push(d),
        }),
      (err: unknown) => err instanceof GeminiClientError,
    );
    assert.equal(calls, 1);
    assert.deepEqual(chunks, ["first chunk"]);
  });

  test("supports client cancellation without retrying", async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const { client, calls, logs } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("one"),
          sseChunk("two"),
          sseChunk("three", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 3,
              totalTokenCount: 8,
            },
          }),
        ]),
    });

    await assert.rejects(
      () =>
        client.streamChat([{ role: "user", content: "hi" }], undefined, {
          signal: controller.signal,
          onChunk: (delta) => {
            chunks.push(delta);
            controller.abort();
          },
        }),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "CANCELLED" &&
        err.statusCode === 499,
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(chunks, ["one"]);
    const failed = logs.find((l) => l.obj.event === "gemini.request.failed");
    assert.ok(failed);
    assert.equal(failed!.obj.errorCategory, "CANCELLED");
  });

  test("times out a stalled stream", async () => {
    const { client, calls } = createTestClient({
      handler: (call) => hangingSseResponse(call.signal),
      clientOptions: { config: { streamTimeoutMs: 15, maxRetries: 3 } },
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "TIMEOUT" &&
        err.statusCode === 504,
    );
    assert.equal(calls.length, 1);
  });

  test("detects truncated streams without finish metadata", async () => {
    const { client } = createTestClient({
      handler: () => sseResponse([sseChunk("partial answer")]),
    });
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "INCOMPLETE_RESPONSE",
    );
  });

  test("captures usage metadata from the final chunk only", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("first"),
          sseChunk("second", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 300,
              candidatesTokenCount: 20,
              totalTokenCount: 320,
              cachedContentTokenCount: 250,
            },
          }),
        ]),
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.promptTokens, 300);
    assert.equal(result.candidatesTokens, 20);
    assert.equal(result.tokensUsed, 320);
    assert.equal(result.cachedContentTokens, 250);
    assert.equal(result.cachedTokensUsed, true);
    assert.equal(result.cacheMode, "IMPLICIT");
  });

  test("keeps usage unavailable (not zero) when streaming metadata is absent", async () => {
    const { client, logs } = createTestClient({
      handler: () =>
        sseResponse([sseChunk("answer", { finishReason: "STOP" })]),
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.usageAvailable, false);
    assert.equal(result.tokensUsed, null);
    assert.equal(result.cachedContentTokens, null);
    assert.equal(result.cachedTokensUsed, null);
    const completed = logs.find((l) => l.obj.event === "gemini.request.completed")!;
    assert.equal(completed.obj.cachedTokens, null);
    assert.equal(completed.obj.cacheUsed, null);
  });

  test("keeps the stable instruction prefix consistent across chat requests", async () => {
    const { client, calls } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]),
    });
    await client.chat([{ role: "user", content: "first" }], "ctx one");
    await client.chat(
      [
        { role: "user", content: "previous" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "follow up" },
      ],
      "ctx two",
    );

    const first = parseJsonBody(calls[0]!);
    const second = parseJsonBody(calls[1]!);
    const firstSystem = (first.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!.text;
    const secondSystem = (second.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!.text;
    assert.equal(firstSystem, secondSystem);
    assert.ok(!firstSystem.includes("ctx one"));
    assert.ok(!secondSystem.includes("ctx two"));
  });

  test("places system-role history messages in dynamic context and sanitizes them", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const { client, calls } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]),
    });

    await client.chat([
      { role: "system", content: `system history with ${secret}` },
      { role: "user", content: "question" },
    ]);

    const body = parseJsonBody(calls[0]!);
    const system = (body.systemInstruction as { parts: Array<{ text: string }> }).parts[0]!.text;
    assert.ok(!system.includes(secret));
    assert.ok(!system.includes("system history"));
    const contents = body.contents as Array<{ role: string; parts: Array<{ text: string }> }>;
    assert.equal(contents[0]!.role, "user");
    const serialized = JSON.stringify(contents);
    assert.ok(serialized.includes("system history with [REDACTED]"));
    assert.ok(!serialized.includes(secret));
  });

  test("preserves existing behavior of ensuring the first content is a user turn", async () => {
    const { client, calls } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]),
    });
    await client.chat([
      { role: "assistant", content: "previous answer" },
      { role: "user", content: "question" },
    ]);
    const body = parseJsonBody(calls[0]!);
    const contents = body.contents as Array<{ role: string }>;
    assert.equal(contents[0]!.role, "user");
  });

  test("rejects invalid chat input without making a request", async () => {
    const { client, calls } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("ok", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]),
    });

    await assert.rejects(
      () => client.chat([]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_REQUEST",
    );
    await assert.rejects(
      () => client.chat([{ role: "system", content: "only system" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_REQUEST",
    );
    assert.equal(calls.length, 0);
  });

  test("handles malformed SSE payloads and in-stream error events", async () => {
    const malformed = createTestClient({
      handler: () => sseResponse(["this is not json"]),
    });
    await assert.rejects(
      () => malformed.client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_RESPONSE",
    );

    const errorEvent = createTestClient({
      handler: () =>
        sseResponse([
          { error: { code: 429, message: "rate limited in stream" } },
        ]),
      clientOptions: { config: { maxRetries: 0 } },
    });
    await assert.rejects(
      () => errorEvent.client.chat([{ role: "user", content: "hi" }]),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "RATE_LIMITED",
    );
  });

  test("chat() preserves the existing result contract", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("Reply text", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 20,
              candidatesTokenCount: 5,
              totalTokenCount: 25,
            },
          }),
        ]),
    });
    const result = await client.chat([{ role: "user", content: "hi" }]);
    assert.equal(result.text, "Reply text");
    assert.equal(result.model, TEST_MODEL);
    assert.equal(result.tokensUsed, 25);
    assert.equal(result.finishReason, "STOP");
  });

  test("pingGemini returns ok on a successful streamed reply", async () => {
    const { client } = createTestClient({
      handler: () =>
        sseResponse([
          sseChunk("OK", {
            finishReason: "STOP",
            usageMetadata: {
              promptTokenCount: 5,
              candidatesTokenCount: 1,
              totalTokenCount: 6,
            },
          }),
        ]),
    });
    const ping = await client.pingGemini();
    assert.deepEqual(ping, { ok: true, model: TEST_MODEL });
  });
});
