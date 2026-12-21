import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  GeminiClientError,
  extractSummaryFromReport,
} from "../../src/modules/reports/gemini.client.js";
import {
  TEST_MODEL,
  createTestClient,
  jsonResponse,
  makeReportData,
  parseJsonBody,
  reportSuccessResponse,
} from "./gemini.test-helpers.js";

function reportResponseWithRawText(
  text: string,
  finishReason = "STOP",
  usage?: Record<string, number>,
): Response {
  const body: Record<string, unknown> = {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason,
      },
    ],
  };
  if (usage) body.usageMetadata = usage;
  return jsonResponse(body);
}

function reportBodyWith(
  content: unknown,
  summary: unknown = "Summary text.",
): Response {
  return reportResponseWithRawText(
    JSON.stringify({ content, summary }),
  );
}

describe("gemini client — structured Reports output", () => {
  test("valid JSON response maps to the existing Reports contract", async () => {
    const { client, calls, logs } = createTestClient({
      handler: () =>
        reportSuccessResponse(
          "# Report\nDetails here.",
          "Two sentence summary. Second sentence.",
          {
            promptTokenCount: 700,
            candidatesTokenCount: 120,
            totalTokenCount: 820,
          },
        ),
    });

    const result = await client.generateReport("extra note", makeReportData());

    assert.equal(result.text, "# Report\nDetails here.");
    assert.equal(result.summary, "Two sentence summary. Second sentence.");
    assert.equal(result.model, TEST_MODEL);
    assert.equal(result.tokensUsed, 820);
    assert.equal(result.promptTokens, 700);
    assert.equal(result.candidatesTokens, 120);
    assert.equal(result.finishReason, "STOP");
    assert.equal(result.usageAvailable, true);
    assert.equal(result.cachedContentTokens, null);
    assert.equal(result.cachedTokensUsed, null);

    assert.equal(calls.length, 1);
    const body = parseJsonBody(calls[0]!);
    const gen = body.generationConfig as Record<string, unknown>;
    assert.equal(gen.responseMimeType, "application/json");
    assert.ok(gen.responseSchema);
    assert.equal(gen.temperature, 0.35);
    assert.equal(gen.maxOutputTokens, 8192);

    const schema = gen.responseSchema as {
      required: string[];
      properties: Record<string, unknown>;
    };
    assert.deepEqual(schema.required, ["content", "summary"]);
    assert.ok(schema.properties.content);
    assert.ok(schema.properties.summary);

    const safety = body.safetySettings as Array<{ category: string }>;
    assert.equal(safety.length, 4);
    assert.ok(safety.some((s) => s.category === "HARM_CATEGORY_HARASSMENT"));

    const contents = body.contents as Array<{
      role: string;
      parts: Array<{ text: string }>;
    }>;
    assert.equal(contents[0]!.role, "user");
    const userText = contents[0]!.parts[0]!.text;
    assert.ok(userText.includes("TASK: SECURITY REPORT GENERATION"));
    assert.ok(userText.includes("Test Org"));
    assert.ok(userText.includes("extra note"));
    assert.ok(userText.includes("بيانات الأمان"));

    const completed = logs.find((l) => l.obj.event === "gemini.request.completed");
    assert.ok(completed);
    assert.equal(completed!.obj.useCase, "REPORT");
  });

  test("recovers from invalid JSON within bounded attempts", async () => {
    let callsCount = 0;
    const { client, calls, logs } = createTestClient({
      handler: () => {
        callsCount++;
        if (callsCount === 1) return reportResponseWithRawText("not json {");
        return reportSuccessResponse("Recovered report", "Recovered summary");
      },
      clientOptions: { config: { structuredMaxAttempts: 2 } },
    });

    const result = await client.generateReport(undefined, makeReportData());
    assert.equal(result.text, "Recovered report");
    assert.equal(result.summary, "Recovered summary");
    assert.equal(calls.length, 2);
    assert.ok(
      logs.some((l) => l.obj.event === "gemini.report.validation_retry"),
    );
  });

  test("fails after bounded attempts on invalid JSON", async () => {
    const { client, calls } = createTestClient({
      handler: () => reportResponseWithRawText("not json {"),
      clientOptions: { config: { structuredMaxAttempts: 2 } },
    });

    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) => {
        assert.ok(err instanceof GeminiClientError);
        assert.equal(err.code, "INVALID_RESPONSE");
        assert.equal(err.statusCode, 502);
        assert.deepEqual(err.details, { reason: "JSON_PARSE" });
        return true;
      },
    );
    assert.equal(calls.length, 2);
  });

  test("rejects missing required fields", async () => {
    const { client } = createTestClient({
      handler: () => reportBodyWith("Report body", null),
      clientOptions: { config: { structuredMaxAttempts: 1 } },
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "INVALID_RESPONSE" &&
        (err.details as { reason?: string }).reason === "SCHEMA_VALIDATION",
    );
  });

  test("rejects invalid field types", async () => {
    const { client } = createTestClient({
      handler: () => reportBodyWith(12345, "Summary"),
      clientOptions: { config: { structuredMaxAttempts: 1 } },
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_RESPONSE",
    );
  });

  test("rejects unexpected additional fields", async () => {
    const { client } = createTestClient({
      handler: () =>
        reportResponseWithRawText(
          JSON.stringify({
            content: "Report",
            summary: "Summary",
            unexpected: "extra",
          }),
        ),
      clientOptions: { config: { structuredMaxAttempts: 1 } },
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "INVALID_RESPONSE" &&
        (err.details as { reason?: string }).reason === "SCHEMA_VALIDATION",
    );
  });

  test("rejects empty output without fabricating report data", async () => {
    const { client, calls } = createTestClient({
      handler: () => reportResponseWithRawText(""),
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "EMPTY_RESPONSE",
    );
    assert.equal(calls.length, 1);
  });

  test("rejects truncated output (MAX_TOKENS)", async () => {
    const { client, calls } = createTestClient({
      handler: () =>
        reportResponseWithRawText(
          JSON.stringify({ content: "partial", summary: "partial" }),
          "MAX_TOKENS",
        ),
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) => {
        assert.ok(err instanceof GeminiClientError);
        assert.equal(err.code, "INVALID_RESPONSE");
        assert.equal((err.details as { reason?: string }).reason, "TRUNCATED");
        return true;
      },
    );
    assert.equal(calls.length, 1);
  });

  test("propagates provider failures and rate limits", async () => {
    const failure = createTestClient({
      handler: () => jsonResponse({ error: { code: 500, message: "boom" } }, 500),
      clientOptions: { config: { maxRetries: 0 } },
    });
    await assert.rejects(
      () => failure.client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError &&
        err.code === "SERVICE_UNAVAILABLE",
    );

    const limited = createTestClient({
      handler: () =>
        jsonResponse({ error: { code: 429, message: "quota" } }, 429),
      clientOptions: { config: { maxRetries: 0 } },
    });
    await assert.rejects(
      () => limited.client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "RATE_LIMITED",
    );
  });

  test("keeps usage metadata unavailable when the provider omits it", async () => {
    const { client } = createTestClient({
      handler: () =>
        reportResponseWithRawText(
          JSON.stringify({ content: "Report", summary: "Summary" }),
        ),
    });
    const result = await client.generateReport(undefined, makeReportData());
    assert.equal(result.usageAvailable, false);
    assert.equal(result.tokensUsed, null);
    assert.equal(result.promptTokens, null);
    assert.equal(result.candidatesTokens, null);
    assert.equal(result.cachedContentTokens, null);
    assert.equal(result.cachedTokensUsed, null);
  });

  test("rejects summaries longer than the existing 500-character limit", async () => {
    const { client } = createTestClient({
      handler: () => reportBodyWith("Report", "s".repeat(501)),
      clientOptions: { config: { structuredMaxAttempts: 1 } },
    });
    await assert.rejects(
      () => client.generateReport(undefined, makeReportData()),
      (err: unknown) =>
        err instanceof GeminiClientError && err.code === "INVALID_RESPONSE",
    );
  });

  test("preserves the legacy extractSummaryFromReport helper", () => {
    assert.equal(
      extractSummaryFromReport("Report body\nSUMMARY: A short summary."),
      "A short summary.",
    );
    assert.equal(extractSummaryFromReport("No summary line"), null);
  });
});
