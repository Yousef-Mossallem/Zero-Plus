// backend/tests/unit/reports.billing.test.ts
// Reports free manual quota, shared USD budget billing, weekly automatic
// reports, and scheduler/period tests. Mock Prisma + mock Gemini adapter only.

import assert from "node:assert/strict";
import test from "node:test";

import { Prisma } from "@prisma/client";

import {
  AI_MONTHLY_BUDGET_EXCEEDED,
  REPORT_MAX_OUTPUT_TOKENS,
  ReportConcurrencyLimiter,
  ReportServiceError,
  ReportsService,
  type ReportActor,
} from "../../src/modules/reports/reports.service.js";
import { GeminiClientError } from "../../src/modules/reports/gemini.client.js";
import {
  computeMaxReservationUsd,
  estimateKnowledgeInputTokens,
  readAiUsageConfig,
} from "../../src/lib/ai-usage.js";
import {
  computeWeeklyReportPeriod,
  readWeeklyReportSchedulerConfig,
  runWeeklyReportsForPeriod,
  startWeeklyReportScheduler,
} from "../../src/modules/reports/reports.weekly.js";
import type { CreateReportInput } from "../../src/modules/reports/reports.schema.js";
import {
  SERVICE_NOW,
  SERVICE_ORG_A,
  SERVICE_PERIOD_END,
  SERVICE_PERIOD_START,
  createFakeReportsEnv,
  createMockGeminiAdapter,
  makeMockGeminiResult,
  makeServiceData,
  type FakeServiceData,
} from "./reports.service.fake.js";

// ==================================================================
// Harness
// ==================================================================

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

const WEEKLY_START = new Date("2026-01-05T00:00:00.000Z"); // Monday
const WEEKLY_END = new Date("2026-01-11T23:59:59.999Z"); // Sunday
const WEEKLY_KEY = "2026-01-05";

function makeInput(overrides: Record<string, unknown> = {}): CreateReportInput {
  return {
    type: "PERIODIC",
    periodStart: new Date(SERVICE_PERIOD_START),
    periodEnd: new Date(SERVICE_PERIOD_END),
    language: "en",
    includeBehavior: false,
    ...overrides,
  } as CreateReportInput;
}

function harness(
  opts: {
    data?: FakeServiceData;
    env?: Record<string, string>;
    generate?: (
      input: any,
      options?: any,
    ) => Promise<any> | any;
  } = {},
) {
  const data = opts.data ?? makeServiceData();
  const env = createFakeReportsEnv(data);
  const gemini = createMockGeminiAdapter({
    knowledgeVersion: "kb-test",
    ...(opts.generate ? { generate: opts.generate } : {}),
  });
  const service = new ReportsService(env.fastify as any, {
    gemini,
    now: () => new Date(SERVICE_NOW),
    env: {
      REPORT_GENERATION_TIMEOUT_MS: "5000",
      ...opts.env,
    },
    concurrency: new ReportConcurrencyLimiter({
      maxPerOrganization: 10,
      slotTtlMs: 60_000,
    }),
  });
  return { env, gemini, service, data };
}

async function expectServiceError(
  fn: () => Promise<unknown>,
  statusCode: number,
  code: string,
): Promise<ReportServiceError> {
  let captured: ReportServiceError | null = null;
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof ReportServiceError);
    assert.equal(err.statusCode, statusCode);
    assert.equal(err.code, code);
    captured = err;
    return true;
  });
  return captured!;
}

async function createAndWait(
  service: ReportsService,
  input: CreateReportInput = makeInput(),
) {
  const report = await service.createReport(SERVICE_ORG_A, input, ACTOR_ADMIN);
  await service.waitForPendingGenerations();
  return report;
}

// ==================================================================
// Free manual reports (4 per org per UTC month)
// ==================================================================

test("first 4 manual reports in a month are free and record provider cost only", async () => {
  const { env, gemini, service } = harness();

  for (let i = 0; i < 4; i += 1) {
    const report = await createAndWait(service);
    const row = env.reportById(report.id);
    assert.equal(row?.status, "READY");
    assert.equal(row?.source, "MANUAL");
    assert.equal((row?.metadata as any).billing.classification, "FREE_MANUAL");
  }

  assert.equal(env.db.reports.length, 4);
  assert.equal(env.db.aiLedgers.length, 1);
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");

  assert.equal(env.db.aiRecords.length, 4);
  for (const record of env.db.aiRecords) {
    assert.equal(record.operation, "MANUAL_REPORT");
    assert.equal(record.customerBillable, false);
    assert.equal(record.status, "SETTLED");
    assert.equal(record.customerChargeUsd.toString(), "0");
    // 200*1.5/1e6 + 121*7.5/1e6 = 0.0003 + 0.0009075 = 0.0012075
    assert.equal(record.providerCostUsd.toString(), "0.0012075");
    assert.equal(record.period, "2026-02");
  }
  assert.equal(gemini.generateCalls.length, 4);
});

test("5th manual report in the month is billable against the shared allowance", async () => {
  const { env, gemini, service } = harness();

  for (let i = 0; i < 4; i += 1) {
    await createAndWait(service);
  }
  const fifth = await createAndWait(service);

  const fifthRow = env.reportById(fifth.id);
  assert.equal(fifthRow?.status, "READY");
  assert.equal(
    (fifthRow?.metadata as any).billing.classification,
    "BILLABLE_MANUAL",
  );
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0.0012075");

  assert.equal(env.db.aiRecords.length, 5);
  const billable = env.db.aiRecords[4]!;
  assert.equal(billable.operation, "MANUAL_REPORT");
  assert.equal(billable.customerBillable, true);
  assert.equal(billable.status, "SETTLED");
  assert.equal(billable.customerChargeUsd.toString(), "0.0012075");
  assert.equal(billable.providerCostUsd.toString(), "0.0012075");
  assert.equal(billable.sourceRecordId, fifth.id);
  assert.equal(billable.userId, ACTOR_ADMIN.userId);
  assert.equal(gemini.generateCalls.length, 5);
});

test("concurrent manual report creation grants exactly 4 free slots", async () => {
  const { env, service } = harness();

  const reports = await Promise.all(
    Array.from({ length: 6 }, () =>
      service.createReport(SERVICE_ORG_A, makeInput(), ACTOR_ADMIN),
    ),
  );
  await service.waitForPendingGenerations();

  const classifications = reports.map(
    (r) => (env.reportById(r.id)?.metadata as any).billing.classification,
  );
  assert.equal(
    classifications.filter((c) => c === "FREE_MANUAL").length,
    4,
  );
  assert.equal(
    classifications.filter((c) => c === "BILLABLE_MANUAL").length,
    2,
  );
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
  // Only the 2 billable reports touch the USD allowance.
  assert.equal(
    env.db.aiRecords.filter((r) => r.customerBillable === true).length,
    2,
  );
  assert.equal(
    env.db.aiRecords.filter((r) => r.customerBillable === false).length,
    4,
  );
});

test("failed manual generation releases the free slot and is not billed", async () => {
  let calls = 0;
  const { env, service } = harness({
    generate: () => {
      calls += 1;
      if (calls === 1) {
        throw new GeminiClientError("provider down", "SERVICE_UNAVAILABLE", 503);
      }
      return makeMockGeminiResult();
    },
  });

  const failed = await createAndWait(service);
  const failedRow = env.reportById(failed.id);
  assert.equal(failedRow?.status, "FAILED");
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 0);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");
  assert.equal(env.db.aiRecords.length, 1);
  assert.equal(env.db.aiRecords[0]!.status, "FAILED");
  assert.equal(env.db.aiRecords[0]!.customerBillable, false);
  assert.equal(env.db.aiRecords[0]!.customerChargeUsd.toString(), "0");
  assert.equal(env.db.aiRecords[0]!.errorCode, "SERVICE_UNAVAILABLE");
  assert.equal((failedRow?.metadata as any).error.code, "SERVICE_UNAVAILABLE");

  // The next report still gets a free slot (the failed one did not consume it).
  const second = await createAndWait(service);
  const secondRow = env.reportById(second.id);
  assert.equal(secondRow?.status, "READY");
  assert.equal(
    (secondRow?.metadata as any).billing.classification,
    "FREE_MANUAL",
  );
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 1);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");
});

// ==================================================================
// Billable manual reports / insufficient allowance
// ==================================================================

test("insufficient allowance rejects the 5th manual report before creating it or calling Gemini", async () => {
  const { env, gemini, service } = harness({
    env: { AI_DEFAULT_MONTHLY_BUDGET_USD: "0.0001" },
  });

  for (let i = 0; i < 4; i += 1) {
    await createAndWait(service);
  }
  assert.equal(gemini.generateCalls.length, 4);

  const err = await expectServiceError(
    () => service.createReport(SERVICE_ORG_A, makeInput(), ACTOR_ADMIN),
    429,
    AI_MONTHLY_BUDGET_EXCEEDED,
  );
  const details = err.details as Record<string, unknown>;
  assert.equal(details.period, "2026-02");
  assert.equal(details.remainingUsd, 0.0001);
  assert.equal(typeof details.requiredUsd, "number");
  assert.ok((details.requiredUsd as number) > 0.0001);

  assert.equal(env.db.reports.length, 4);
  assert.equal(gemini.generateCalls.length, 4);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
});

test("generation-time reservation failure marks the report FAILED without provider call or debit", async () => {
  const baseEnv = { REPORT_GENERATION_TIMEOUT_MS: "5000" };
  const knowledgeTokens = await estimateKnowledgeInputTokens(baseEnv);
  const config = readAiUsageConfig(baseEnv);
  const precheck = computeMaxReservationUsd(
    {
      knowledgeTokens,
      dynamicTextChars: 0,
      maxOutputTokens: REPORT_MAX_OUTPUT_TOKENS,
    },
    config,
  );
  // Budget exactly equals the creation pre-check but not the larger
  // generation-time reservation (which includes the report context).
  const budget = precheck.toFixed(10);

  const { env, gemini, service } = harness({
    env: { AI_DEFAULT_MONTHLY_BUDGET_USD: budget },
  });

  for (let i = 0; i < 4; i += 1) {
    await createAndWait(service);
  }
  assert.equal(gemini.generateCalls.length, 4);

  const fifth = await createAndWait(service);
  const row = env.reportById(fifth.id);
  assert.equal(row?.status, "FAILED");
  assert.equal((row?.metadata as any).error.code, AI_MONTHLY_BUDGET_EXCEEDED);
  assert.equal((row?.metadata as any).error.stage, "BUDGET");
  assert.equal(gemini.generateCalls.length, 4);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");
  // No billing usage record was created because the provider was never called.
  assert.equal(env.db.aiRecords.length, 4);
});

test("policy additional USD budget increases the effective allowance for paid reports", async () => {
  const data = makeServiceData();
  data.policies![0]!.aiAdditionalMonthlyBudgetUsd = "0.5";
  const { env, service } = harness({
    data,
    env: { AI_DEFAULT_MONTHLY_BUDGET_USD: "0.0001" },
  });

  for (let i = 0; i < 4; i += 1) {
    await createAndWait(service);
  }
  const fifth = await createAndWait(service);
  const row = env.reportById(fifth.id);
  assert.equal(row?.status, "READY");
  assert.equal(
    (row?.metadata as any).billing.classification,
    "BILLABLE_MANUAL",
  );
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0.0012075");
});

// ==================================================================
// Automatic weekly reports
// ==================================================================

test("weekly report is customer-free, excluded from manual quota, records provider usage, and is idempotent", async () => {
  const { env, gemini, service } = harness();

  // Exhaust all 4 free manual slots first: weekly must still be generated
  // and must not consume a manual slot.
  for (let i = 0; i < 4; i += 1) {
    await createAndWait(service);
  }
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
  const generateCallsBefore = gemini.generateCalls.length;

  const first = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(first.generated, 1);
  assert.equal(first.results[0]!.outcome, "GENERATED");
  const weeklyId = first.results[0]!.reportId!;

  const row = env.reportById(weeklyId)!;
  assert.equal(row.source, "WEEKLY_AUTOMATIC");
  assert.equal(row.reportingPeriodKey, WEEKLY_KEY);
  assert.equal(row.type, "PERIODIC");
  assert.equal(row.status, "READY");
  const meta = row.metadata as any;
  assert.equal(meta.source, "WEEKLY_AUTOMATIC");
  assert.equal(meta.billing.classification, "WEEKLY_FREE");
  assert.equal(meta.billing.customerBillable, false);
  assert.equal(meta.weekly.periodKey, WEEKLY_KEY);
  assert.equal(meta.weekly.attempt, 1);
  assert.equal(gemini.generateCalls.length, generateCallsBefore + 1);

  // Customer-free: manual quota and USD ledger untouched.
  assert.equal(env.db.aiLedgers[0]!.freeManualReportsUsed, 4);
  assert.equal(env.db.aiLedgers[0]!.usedUsd.toString(), "0");

  // Provider cost recorded internally, customer charge zero.
  const weeklyRecord = env.db.aiRecords.find(
    (r) => r.sourceRecordId === weeklyId,
  )!;
  assert.equal(weeklyRecord.operation, "WEEKLY_REPORT");
  assert.equal(weeklyRecord.customerBillable, false);
  assert.equal(weeklyRecord.status, "SETTLED");
  assert.equal(weeklyRecord.providerCostUsd.toString(), "0.0012075");
  assert.equal(weeklyRecord.customerChargeUsd.toString(), "0");
  assert.equal(weeklyRecord.sourceModule, "reports");

  // Re-running for the same period is a no-op (one report per org+period).
  const second = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(second.skipped, 1);
  assert.equal(second.results[0]!.reason, "ALREADY_READY");
  assert.equal(second.results[0]!.reportId, weeklyId);
  assert.equal(
    env.db.reports.filter(
      (r) =>
        r.organizationId === SERVICE_ORG_A &&
        r.source === "WEEKLY_AUTOMATIC" &&
        r.reportingPeriodKey === WEEKLY_KEY,
    ).length,
    1,
  );
  assert.equal(gemini.generateCalls.length, generateCallsBefore + 1);
  assert.equal(
    env.db.aiRecords.filter((r) => r.sourceRecordId === weeklyId).length,
    1,
  );
});

test("weekly report retries the same row after a retryable provider failure", async () => {
  let calls = 0;
  const { env, gemini, service } = harness({
    generate: () => {
      calls += 1;
      if (calls === 1) {
        throw new GeminiClientError("provider down", "SERVICE_UNAVAILABLE", 503);
      }
      return makeMockGeminiResult();
    },
  });

  const first = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(first.failed, 1);
  assert.equal(first.results[0]!.outcome, "FAILED");
  assert.equal(first.results[0]!.errorCode, "SERVICE_UNAVAILABLE");
  const reportId = first.results[0]!.reportId!;

  let row = env.reportById(reportId)!;
  assert.equal(row.status, "FAILED");
  assert.equal((row.metadata as any).error.retryable, true);
  assert.equal((row.metadata as any).weekly.attempt, 1);
  assert.equal(env.db.aiRecords.length, 1);
  assert.equal(env.db.aiRecords[0]!.status, "FAILED");
  assert.equal(env.db.aiRecords[0]!.operation, "WEEKLY_REPORT");
  assert.equal(env.db.aiRecords[0]!.errorCode, "SERVICE_UNAVAILABLE");

  // Retry: same report row, no duplicate.
  const second = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(second.generated, 1);
  assert.equal(second.results[0]!.reportId, reportId);
  row = env.reportById(reportId)!;
  assert.equal(row.status, "READY");
  assert.equal((row.metadata as any).weekly.attempt, 2);
  assert.equal(env.db.reports.length, 1);
  assert.equal(env.db.aiRecords.length, 2);
  assert.equal(env.db.aiRecords[1]!.status, "SETTLED");
  assert.equal(env.db.aiRecords[1]!.sourceRecordId, reportId);
  assert.equal(env.db.aiLedgers.length, 0);
  assert.equal(gemini.generateCalls.length, 2);

  // Third run: already ready.
  const third = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(third.skipped, 1);
  assert.equal(gemini.generateCalls.length, 2);
});

test("weekly job skips a duplicate period when another instance wins the unique constraint", async () => {
  const { env, gemini, service } = harness();
  const duplicate = new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed",
    { code: "P2002", clientVersion: "7.10.0" },
  );
  env.failNext("report.create", duplicate);

  const summary = await runWeeklyReportsForPeriod({
    fastify: env.fastify,
    periodStart: WEEKLY_START,
    periodEnd: WEEKLY_END,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(summary.skipped, 1);
  assert.equal(summary.results[0]!.reason, "DUPLICATE_PERIOD");
  assert.equal(env.db.reports.length, 0);
  assert.equal(gemini.generateCalls.length, 0);
});

test("weekly job skips fresh in-progress rows and recovers stale ones after restart", async () => {
  const periodStart = WEEKLY_START;
  const periodEnd = WEEKLY_END;
  const freshData = makeServiceData({
    reports: [
      {
        id: "weekly-fresh",
        organizationId: SERVICE_ORG_A,
        title: "Weekly Security Report",
        type: "PERIODIC",
        status: "GENERATING",
        periodStart,
        periodEnd,
        source: "WEEKLY_AUTOMATIC",
        reportingPeriodKey: WEEKLY_KEY,
        language: "en",
        metadata: null,
        createdAt: new Date(SERVICE_NOW.getTime() - 60_000),
        updatedAt: new Date(SERVICE_NOW.getTime() - 30_000),
      },
    ],
  });
  const fresh = harness({ data: freshData });
  const freshSummary = await runWeeklyReportsForPeriod({
    fastify: fresh.env.fastify,
    periodStart,
    periodEnd,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service: fresh.service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(freshSummary.skipped, 1);
  assert.equal(freshSummary.results[0]!.reason, "IN_PROGRESS");
  assert.equal(fresh.gemini.generateCalls.length, 0);

  // Stale PENDING/GENERATING (older than stale threshold) is retried on the
  // same row after a restart/crash.
  const staleData = makeServiceData({
    reports: [
      {
        id: "weekly-stale",
        organizationId: SERVICE_ORG_A,
        title: "Weekly Security Report",
        type: "PERIODIC",
        status: "PENDING",
        periodStart,
        periodEnd,
        source: "WEEKLY_AUTOMATIC",
        reportingPeriodKey: WEEKLY_KEY,
        language: "en",
        metadata: null,
        createdAt: new Date(SERVICE_NOW.getTime() - 3_600_000),
        updatedAt: new Date(SERVICE_NOW.getTime() - 3_600_000),
      },
    ],
  });
  const stale = harness({ data: staleData });
  const staleSummary = await runWeeklyReportsForPeriod({
    fastify: stale.env.fastify,
    periodStart,
    periodEnd,
    periodKey: WEEKLY_KEY,
    now: SERVICE_NOW,
    service: stale.service,
    organizationIds: [SERVICE_ORG_A],
  });
  assert.equal(staleSummary.generated, 1);
  assert.equal(staleSummary.results[0]!.reportId, "weekly-stale");
  assert.equal(stale.env.db.reports.length, 1);
  assert.equal(stale.env.reportById("weekly-stale")?.status, "READY");
  assert.equal(stale.gemini.generateCalls.length, 1);
});

// ==================================================================
// Period computation & scheduler config
// ==================================================================

test("computeWeeklyReportPeriod returns the previous complete Mon–Sun UTC week", () => {
  const monday = computeWeeklyReportPeriod(new Date("2026-03-09T00:00:00.000Z"));
  assert.equal(monday.periodStart.toISOString(), "2026-03-02T00:00:00.000Z");
  assert.equal(monday.periodEnd.toISOString(), "2026-03-08T23:59:59.999Z");
  assert.equal(monday.periodKey, "2026-03-02");

  const wednesday = computeWeeklyReportPeriod(
    new Date("2026-03-11T12:34:56.000Z"),
  );
  assert.equal(wednesday.periodStart.toISOString(), "2026-03-02T00:00:00.000Z");
  assert.equal(wednesday.periodEnd.toISOString(), "2026-03-08T23:59:59.999Z");

  const sunday = computeWeeklyReportPeriod(new Date("2026-03-08T23:59:59.000Z"));
  assert.equal(sunday.periodStart.toISOString(), "2026-02-23T00:00:00.000Z");
  assert.equal(sunday.periodEnd.toISOString(), "2026-03-01T23:59:59.999Z");
  assert.equal(sunday.periodKey, "2026-02-23");

  // Year boundary (2026-01-01 is a Thursday).
  const newYear = computeWeeklyReportPeriod(new Date("2026-01-01T00:00:00.000Z"));
  assert.equal(newYear.periodStart.toISOString(), "2025-12-22T00:00:00.000Z");
  assert.equal(newYear.periodEnd.toISOString(), "2025-12-28T23:59:59.999Z");
  assert.equal(newYear.periodKey, "2025-12-22");
});

test("readWeeklyReportSchedulerConfig defaults and env overrides", () => {
  const defaults = readWeeklyReportSchedulerConfig({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.intervalMs, 5 * 60 * 1000);

  assert.equal(
    readWeeklyReportSchedulerConfig({
      WEEKLY_REPORT_SCHEDULER_ENABLED: "false",
    }).enabled,
    false,
  );
  assert.equal(
    readWeeklyReportSchedulerConfig({
      WEEKLY_REPORT_SCHEDULER_ENABLED: "0",
    }).enabled,
    false,
  );
  assert.equal(
    readWeeklyReportSchedulerConfig({
      WEEKLY_REPORT_SCHEDULER_INTERVAL_MS: "60000",
    }).intervalMs,
    60_000,
  );
  // Invalid / too small intervals fall back to the default.
  assert.equal(
    readWeeklyReportSchedulerConfig({
      WEEKLY_REPORT_SCHEDULER_INTERVAL_MS: "abc",
    }).intervalMs,
    5 * 60 * 1000,
  );
  assert.equal(
    readWeeklyReportSchedulerConfig({
      WEEKLY_REPORT_SCHEDULER_INTERVAL_MS: "10",
    }).intervalMs,
    5 * 60 * 1000,
  );
});

test("weekly scheduler start/stop is idempotent and exposes controlled runOnce", async () => {
  const { env, gemini, service } = harness();
  // Use a dedicated fastify-like stub whose prisma returns no organizations
  // so the manual runOnce is a safe no-op (no real provider calls).
  const stub = {
    prisma: {
      organization: { findMany: async () => [] },
    },
    log: env.fastify.log,
  } as any;

  const handle = startWeeklyReportScheduler(stub, {
    intervalMs: 60_000,
    env: {},
    now: () => new Date("2026-03-09T00:00:00.000Z"),
  });
  const again = startWeeklyReportScheduler(stub, { intervalMs: 60_000 });
  assert.equal(again, handle);

  const summary = await handle.runOnce(new Date("2026-03-09T00:00:00.000Z"));
  assert.ok(summary);
  assert.equal(summary!.processed, 0);
  assert.equal(summary!.periodKey, "2026-03-02");

  handle.stop();
  const afterStop = await handle.runOnce(new Date("2026-03-09T00:00:00.000Z"));
  assert.equal(afterStop, null);
  assert.equal(gemini.generateCalls.length, 0);
  assert.equal(service instanceof ReportsService, true);
  void env;
});
