// backend/tests/unit/reports.service.chat.test.ts
// Step 89/90 tests for the report-specific chat contract and the
// organization-scoped listing/detail/delete methods. Mock Prisma + mock
// Gemini adapter only; no database or network.

import assert from "node:assert/strict";
import test from "node:test";

import {
  ReportServiceError,
  ReportsService,
  type ReportActor,
} from "../../src/modules/reports/reports.service.js";
import { GeminiClientError } from "../../src/modules/reports/gemini.client.js";
import type { ChatInput } from "../../src/modules/reports/reports.schema.js";
import {
  SERVICE_NOW,
  SERVICE_ORG_A,
  SERVICE_ORG_B,
  SERVICE_PERIOD_END,
  SERVICE_PERIOD_START,
  createFakeReportsEnv,
  createMockGeminiAdapter,
  makeServiceData,
  type MockGeminiOptions,
} from "./reports.service.fake.js";

const ACTOR_ADMIN: ReportActor = {
  userId: "user-admin",
  role: "ADMIN",
  permissions: [
    "reports:view",
    "reports:create",
    "reports:delete",
    "behavior:view",
  ],
};

function harness(geminiOptions: MockGeminiOptions = {}) {
  const data = makeServiceData({
    reports: [
      {
        id: "rep-a-ready",
        organizationId: SERVICE_ORG_A,
        title: "January report",
        type: "PERIODIC",
        status: "READY",
        summary: "January summary",
        content:
          "# January report\n\n## Executive Summary\n\nThree events observed.",
        periodStart: SERVICE_PERIOD_START,
        periodEnd: SERVICE_PERIOD_END,
        serverId: "srv-a1",
        language: "en",
        createdAt: new Date("2026-01-31T23:00:00.000Z"),
        updatedAt: new Date("2026-01-31T23:00:00.000Z"),
      },
      {
        id: "rep-a-pending",
        organizationId: SERVICE_ORG_A,
        title: "Pending report",
        type: "PERIODIC",
        status: "PENDING",
        summary: null,
        content: null,
        periodStart: SERVICE_PERIOD_START,
        periodEnd: SERVICE_PERIOD_END,
        serverId: null,
        language: "en",
        createdAt: new Date("2026-01-31T23:00:00.000Z"),
        updatedAt: new Date("2026-01-31T23:00:00.000Z"),
      },
      {
        id: "rep-a-failed",
        organizationId: SERVICE_ORG_A,
        title: "Failed report",
        type: "INCIDENT",
        status: "FAILED",
        summary: null,
        content: null,
        periodStart: SERVICE_PERIOD_START,
        periodEnd: SERVICE_PERIOD_END,
        serverId: null,
        language: "en",
        createdAt: new Date("2026-01-30T23:00:00.000Z"),
        updatedAt: new Date("2026-01-30T23:00:00.000Z"),
      },
      {
        id: "rep-b-ready",
        organizationId: SERVICE_ORG_B,
        title: "Org B report",
        type: "PERIODIC",
        status: "READY",
        summary: "ORG-B-SECRET summary",
        content: "ORG-B-SECRET content",
        periodStart: SERVICE_PERIOD_START,
        periodEnd: SERVICE_PERIOD_END,
        serverId: "srv-b1",
        language: "en",
        createdAt: new Date("2026-01-31T23:00:00.000Z"),
        updatedAt: new Date("2026-01-31T23:00:00.000Z"),
      },
    ],
  });
  const env = createFakeReportsEnv(data);
  const gemini = createMockGeminiAdapter({
    knowledgeVersion: "kb-2026.01",
    ...geminiOptions,
  });
  const service = new ReportsService(env.fastify as any, {
    gemini,
    now: () => new Date(SERVICE_NOW),
    env: {},
  });
  return { env, gemini, service };
}

function makeChatInput(overrides: Record<string, unknown> = {}): ChatInput {
  return {
    message: "Summarize the report",
    messages: [],
    includeContext: false,
    ...overrides,
  } as ChatInput;
}

async function expectServiceError(
  fn: () => Promise<unknown>,
  statusCode: number,
  code: string,
): Promise<ReportServiceError> {
  let captured: ReportServiceError | null = null;
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(
      err instanceof ReportServiceError,
      `expected ReportServiceError, got ${String(err)}`,
    );
    assert.equal(err.statusCode, statusCode);
    assert.equal(err.code, code);
    captured = err;
    return true;
  });
  return captured!;
}

// ==================================================================
// Report-specific chat
// ==================================================================

test("chat is report-specific, org-scoped and refuses foreign, non-ready or unauthorized requests", async () => {
  const { env, gemini, service } = harness();

  // Cross-tenant report access is denied before any Gemini call
  await expectServiceError(
    () =>
      service.chat(
        SERVICE_ORG_A,
        makeChatInput({ reportId: "rep-b-ready" }),
        ACTOR_ADMIN,
      ),
    404,
    "REPORT_NOT_FOUND",
  );
  assert.equal(gemini.chatCalls.length, 0);

  // Non-ready report is rejected with its status
  const pendingErr = await expectServiceError(
    () =>
      service.chat(
        SERVICE_ORG_A,
        makeChatInput({ reportId: "rep-a-pending" }),
        ACTOR_ADMIN,
      ),
    409,
    "REPORT_NOT_READY",
  );
  assert.deepEqual(pendingErr.details, { status: "PENDING" });
  await expectServiceError(
    () =>
      service.chat(
        SERVICE_ORG_A,
        makeChatInput({ reportId: "rep-a-failed" }),
        ACTOR_ADMIN,
      ),
    409,
    "REPORT_NOT_READY",
  );
  assert.equal(gemini.chatCalls.length, 0);

  // Missing reports:view permission
  const noPermErr = await expectServiceError(
    () =>
      service.chat(
        SERVICE_ORG_A,
        makeChatInput({ reportId: "rep-a-ready" }),
        { userId: "u-none", role: "VIEWER", permissions: [] },
      ),
    403,
    "FORBIDDEN_PERMISSION",
  );
  assert.deepEqual(noPermErr.details, { required: ["reports:view"] });
  assert.equal(gemini.chatCalls.length, 0);

  // Success: report content is the authoritative source context
  const result = await service.chat(
    SERVICE_ORG_A,
    makeChatInput({
      message: "What happened?",
      reportId: "rep-a-ready",
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
      ],
    }),
    ACTOR_ADMIN,
  );
  assert.deepEqual(result, {
    reply: "Chat reply from the report.",
    model: "gemini-test-model",
    tokensUsed: 55,
  });
  assert.equal(gemini.chatCalls.length, 1);
  const call = gemini.chatCalls[0]!;
  assert.equal(call.messages.length, 3);
  assert.deepEqual(call.messages[0], { role: "user", content: "Hello" });
  assert.deepEqual(call.messages[1], { role: "assistant", content: "Hi" });
  assert.deepEqual(call.messages[2], {
    role: "user",
    content: "What happened?",
  });
  const systemContext = call.systemContext!;
  assert.ok(systemContext.includes("REPORT SOURCE CONTEXT"));
  assert.ok(systemContext.includes("rep-a-ready"));
  assert.ok(systemContext.includes("January report"));
  assert.ok(systemContext.includes("January summary"));
  assert.ok(systemContext.includes("# January report"));
  assert.ok(systemContext.includes("Three events observed."));
  assert.ok(
    systemContext.includes(
      "answer only from this report and the supplied organization data",
    ),
  );
  assert.ok(!systemContext.includes("ORG-B-SECRET"));
  assert.ok(!systemContext.includes("ORGANIZATION STATISTICS (JSON)"));

  // includeContext appends org-scoped statistics, scoped to the report's server
  await service.chat(
    SERVICE_ORG_A,
    makeChatInput({
      message: "Show stats",
      reportId: "rep-a-ready",
      includeContext: true,
    }),
    ACTOR_ADMIN,
  );
  assert.equal(gemini.chatCalls.length, 2);
  const second = gemini.chatCalls[1]!;
  const secondContext = second.systemContext!;
  assert.ok(secondContext.includes("ORGANIZATION STATISTICS (JSON)"));
  const marker = "--- ORGANIZATION STATISTICS (JSON) ---\n";
  const stats = JSON.parse(secondContext.slice(secondContext.indexOf(marker) + marker.length));
  assert.equal(stats.organization, "Acme Corp");
  assert.equal(stats.window, "last_7_days");
  assert.equal(stats.serversCount, 1);
  assert.equal(stats.servers.length, 1);
  assert.equal(stats.servers[0].domain, "alpha.example.com");
  assert.ok(!secondContext.includes("Globex"));
  assert.ok(!secondContext.includes("ORG-B-SECRET"));
  // The report content is still present alongside the statistics
  assert.ok(secondContext.includes("# January report"));
});

test("chat maps Gemini errors to ReportServiceError and preserves the legacy no-report contract", async () => {
  const { service } = harness({
    chat: async () => {
      throw new GeminiClientError("rate limited", "RATE_LIMITED", 429, {
        retryAfterSec: 12,
      });
    },
  });
  const err = await expectServiceError(
    () =>
      service.chat(
        SERVICE_ORG_A,
        makeChatInput({ message: "Hi", includeContext: false }),
        ACTOR_ADMIN,
      ),
    429,
    "RATE_LIMITED",
  );
  assert.deepEqual(err.details, { retryAfterSec: 12 });

  // Without reportId and without includeContext, no system context is sent
  const legacy = harness();
  const result = await legacy.service.chat(
    SERVICE_ORG_A,
    makeChatInput({ message: "Hi", includeContext: false }),
    ACTOR_ADMIN,
  );
  assert.equal(result.reply, "Chat reply from the report.");
  assert.equal(legacy.gemini.chatCalls.length, 1);
  assert.equal(legacy.gemini.chatCalls[0]!.systemContext, undefined);
  assert.deepEqual(legacy.gemini.chatCalls[0]!.messages, [
    { role: "user", content: "Hi" },
  ]);

  // Without reportId but with includeContext, the legacy org stats context is sent
  const legacyWithContext = harness();
  await legacyWithContext.service.chat(
    SERVICE_ORG_A,
    makeChatInput({ message: "Hi", includeContext: true }),
    ACTOR_ADMIN,
  );
  const ctx = legacyWithContext.gemini.chatCalls[0]!.systemContext!;
  assert.ok(ctx.includes('"organization":"Acme Corp"'));
  assert.ok(ctx.includes('"window":"last_7_days"'));
  assert.ok(!ctx.includes("Globex"));
  assert.ok(!ctx.includes("REPORT SOURCE CONTEXT"));
});

// ==================================================================
// Listing / detail / delete scoping (existing contracts preserved)
// ==================================================================

test("listing, detail and delete stay organization-scoped and preserve response shapes", async () => {
  const { env, service } = harness();

  const list = await service.getReports(SERVICE_ORG_A, {
    page: 1,
    limit: 10,
    sortBy: "createdAt",
    sortOrder: "desc",
  } as any);
  assert.deepEqual(
    list.reports.map((r) => r.id).sort(),
    ["rep-a-failed", "rep-a-pending", "rep-a-ready"],
  );
  assert.deepEqual(list.pagination, {
    total: 3,
    page: 1,
    limit: 10,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.equal(list.summary.READY, 1);
  assert.equal(list.summary.PENDING, 1);
  assert.equal(list.summary.FAILED, 1);
  assert.ok(list.reports.every((r) => r.organizationId === SERVICE_ORG_A));

  await expectServiceError(
    () => service.getReportById(SERVICE_ORG_A, "rep-b-ready"),
    404,
    "REPORT_NOT_FOUND",
  );
  const detail = await service.getReportById(SERVICE_ORG_A, "rep-a-ready");
  assert.equal(detail.id, "rep-a-ready");
  assert.equal(detail.title, "January report");

  await expectServiceError(
    () => service.deleteReport(SERVICE_ORG_A, "rep-b-ready"),
    404,
    "REPORT_NOT_FOUND",
  );
  assert.ok(env.reportById("rep-b-ready"));

  const deleted = await service.deleteReport(SERVICE_ORG_A, "rep-a-ready");
  assert.deepEqual(deleted, { id: "rep-a-ready" });
  assert.equal(env.reportById("rep-a-ready"), undefined);
  assert.ok(env.reportById("rep-b-ready"));
  assert.ok(
    env.broadcasts.some(
      (b) => b.payload.action === "deleted" && b.payload.id === "rep-a-ready",
    ),
  );
});
