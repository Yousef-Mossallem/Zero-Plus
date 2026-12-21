// backend/tests/unit/assistant.schema.test.ts
// Step 91 schema tests for the General AI Assistant request/response
// contracts. No database, no network, no Gemini calls.

import assert from "node:assert/strict";
import test from "node:test";

import {
  ASSISTANT_DEFAULT_LANGUAGE,
  ASSISTANT_FEEDBACK_VALUES,
  ASSISTANT_LANGUAGES,
  ASSISTANT_MAX_MESSAGE_LENGTH,
  ASSISTANT_PAGE_KEYS,
  ASSISTANT_PAGE_ROUTES,
  assistantChatRequestSchema,
  conversationIdParamsSchema,
  fromPrismaFeedback,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  messageFeedbackSchema,
  messageIdParamsSchema,
  sanitizeAssistantMessage,
  toPrismaFeedback,
} from "../../src/modules/assistant/assistant.schema.js";

const UUID_A = "11111111-1111-4111-8111-111111111111";

function parseChat(overrides: Record<string, unknown> = {}) {
  return assistantChatRequestSchema.safeParse({
    message: "How do I read the dashboard?",
    page: "dashboard",
    ...overrides,
  });
}

test("schema: valid English message", () => {
  const parsed = parseChat({ message: "  Explain the risk score thresholds  " });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.message, "Explain the risk score thresholds");
  assert.equal(parsed.data.page, "dashboard");
  assert.equal(parsed.data.language, ASSISTANT_DEFAULT_LANGUAGE);
  assert.equal(parsed.data.language, "en");
});

test("schema: valid Arabic message preserves Arabic text and punctuation", () => {
  const message = "كيف أقرأ سياسة الحماية؟ وهل `challengeMaxScore` يعمل مع ORIGIN؟";
  const parsed = parseChat({ message, page: "policies", language: "ar" });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.message, message);
  assert.equal(parsed.data.language, "ar");
});

test("schema: accepts Arabic and English languages only", () => {
  for (const language of ASSISTANT_LANGUAGES) {
    const parsed = parseChat({ language });
    assert.equal(parsed.success, true);
  }
  const bad = parseChat({ language: "fr" });
  assert.equal(bad.success, false);
  if (!bad.success) {
    assert.ok(bad.error.issues.some((i) => i.path.join(".") === "language"));
  }
});

test("schema: empty and whitespace-only messages are rejected", () => {
  for (const message of ["", "   ", "\n\t  \n"]) {
    const parsed = parseChat({ message });
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.ok(parsed.error.issues.some((i) => i.path.join(".") === "message"));
    }
  }
});

test("schema: oversized message is rejected (no silent truncation)", () => {
  assert.equal(ASSISTANT_MAX_MESSAGE_LENGTH, 5_000);

  const exact = "a".repeat(5_000);
  const exactParsed = parseChat({ message: exact });
  assert.equal(exactParsed.success, true);
  if (exactParsed.success) assert.equal(exactParsed.data.message.length, 5_000);

  const tooLong = "a".repeat(5_001);
  const parsed = parseChat({ message: tooLong });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.ok(parsed.error.issues.some((i) => i.path.join(".") === "message"));
  }
});

test("schema: 5000-char Arabic/English message with punctuation and identifiers is preserved", () => {
  const prefix =
    "اشرح لي سياسة الحماية rateLimitRequests / maxRequestsPerIp وقيمة 300! " +
    "Explain server:view, behavior:view and rateLimitWindowSec=60? ";
  const fill = "نص/Text-123. ".repeat(600);
  const message = `${prefix}${fill}`.slice(0, 5_000);
  assert.equal(message.length, 5_000);

  const parsed = parseChat({ message });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.message, message);
    assert.ok(parsed.data.message.includes("اشرح لي سياسة الحماية"));
    assert.ok(parsed.data.message.includes("rateLimitRequests"));
    assert.ok(parsed.data.message.includes("server:view"));
  }
});

test("schema: message with disallowed control characters is rejected", () => {
  const parsed = parseChat({ message: "hello\u0000world" });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.ok(parsed.error.issues.some((i) => i.path.join(".") === "message"));
  }

  // Tabs and newlines are allowed.
  const multiline = parseChat({ message: "line 1\n\tline 2" });
  assert.equal(multiline.success, true);
});

test("schema: invalid page key is rejected and all supported pages are accepted", () => {
  for (const page of ASSISTANT_PAGE_KEYS) {
    const parsed = parseChat({ page });
    assert.equal(parsed.success, true, `page ${page} should be accepted`);
    assert.ok(ASSISTANT_PAGE_ROUTES[page].startsWith("/"));
  }

  for (const page of [
    "admin",
    "/dashboard",
    "DASHBOARD",
    "settings",
    "",
    "users",
    "__proto__",
  ]) {
    const parsed = parseChat({ page });
    assert.equal(parsed.success, false, `page ${String(page)} must be rejected`);
  }
});

test("schema: invalid identifiers are rejected", () => {
  for (const field of ["serverId", "reportId", "conversationId"] as const) {
    const bad = parseChat({ [field]: "not-a-uuid" });
    assert.equal(bad.success, false, `${field} must be a uuid`);
    if (!bad.success) {
      assert.ok(bad.error.issues.some((i) => i.path.join(".") === field));
    }

    const good = parseChat({ [field]: UUID_A });
    assert.equal(good.success, true);
    if (good.success) assert.equal(good.data[field], UUID_A);

    // null is treated as "not provided"
    const nullish = parseChat({ [field]: null });
    assert.equal(nullish.success, true);
    if (nullish.success) assert.equal(nullish.data[field], null);
  }
});

test("schema: chat request rejects unknown fields", () => {
  const parsed = parseChat({ organizationId: "org-b" });
  assert.equal(parsed.success, false);
});

test("schema: sanitizeAssistantMessage preserves content and strips control chars", () => {
  assert.equal(sanitizeAssistantMessage("  hello\r\nworld  "), "hello\nworld");
  assert.equal(sanitizeAssistantMessage("a\u0000b\u001fc"), "abc");
  assert.equal(
    sanitizeAssistantMessage("اشرح server:view و behavior:view"),
    "اشرح server:view و behavior:view",
  );
  assert.equal(sanitizeAssistantMessage("   "), "");
});

test("schema: feedback accepts only helpful / not_helpful", () => {
  assert.deepEqual([...ASSISTANT_FEEDBACK_VALUES], ["helpful", "not_helpful"]);
  for (const value of ["helpful", "not_helpful"]) {
    const parsed = messageFeedbackSchema.safeParse({ feedback: value });
    assert.equal(parsed.success, true);
  }
  for (const value of ["HELPFUL", "bad", "", 1, null]) {
    const parsed = messageFeedbackSchema.safeParse({ feedback: value });
    assert.equal(parsed.success, false);
  }
  const extra = messageFeedbackSchema.safeParse({
    feedback: "helpful",
    userId: "u-other",
  });
  assert.equal(extra.success, false);
});

test("schema: feedback mapping is lossless", () => {
  assert.equal(toPrismaFeedback("helpful"), "HELPFUL");
  assert.equal(toPrismaFeedback("not_helpful"), "NOT_HELPFUL");
  assert.equal(fromPrismaFeedback("HELPFUL"), "helpful");
  assert.equal(fromPrismaFeedback("NOT_HELPFUL"), "not_helpful");
  assert.equal(fromPrismaFeedback(null), null);
});

test("schema: conversation params and pagination queries validate", () => {
  assert.equal(
    conversationIdParamsSchema.safeParse({ conversationId: UUID_A }).success,
    true,
  );
  assert.equal(
    conversationIdParamsSchema.safeParse({ conversationId: "bad" }).success,
    false,
  );
  assert.equal(
    messageIdParamsSchema.safeParse({ messageId: UUID_A }).success,
    true,
  );
  assert.equal(messageIdParamsSchema.safeParse({ messageId: 123 }).success, false);

  const defaults = listConversationsQuerySchema.safeParse({});
  assert.equal(defaults.success, true);
  if (defaults.success) {
    assert.equal(defaults.data.page, 1);
    assert.equal(defaults.data.limit, 20);
  }

  const overMax = listConversationsQuerySchema.safeParse({ limit: "500" });
  assert.equal(overMax.success, false);

  const messages = listMessagesQuerySchema.safeParse({ page: "2", limit: "10" });
  assert.equal(messages.success, true);
  if (messages.success) {
    assert.equal(messages.data.page, 2);
    assert.equal(messages.data.limit, 10);
  }
  assert.equal(listMessagesQuerySchema.safeParse({ limit: "0" }).success, false);
});
