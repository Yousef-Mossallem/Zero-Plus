// backend/tests/unit/ai-usage.test.ts
// Shared AI usage accounting & monthly USD budget tests.
// Pure in-memory fake store — no database, no network, no Gemini calls.

import assert from "node:assert/strict";
import test from "node:test";

import { Prisma } from "@prisma/client";

import {
  AI_DEFAULT_INPUT_PRICE_USD_PER_1M_TOKENS,
  AI_DEFAULT_MONTHLY_BUDGET_USD,
  AI_DEFAULT_OUTPUT_PRICE_USD_PER_1M_TOKENS,
  AI_FREE_MANUAL_REPORTS_PER_MONTH,
  AiUsageConfigError,
  aiMonthPeriodKey,
  claimFreeManualReportSlot,
  computeMaxReservationUsd,
  computeProviderCostUsd,
  decimalToNumber,
  getAiMonthlyUsageSnapshot,
  getEffectiveMonthlyBudgetUsd,
  normalizeProviderUsage,
  readAiUsageConfig,
  recordFreeAiUsage,
  releaseAiReservation,
  releaseFreeManualReportSlot,
  reserveAiBudget,
  settleAiReservation,
  toDecimal,
  utcDayKey,
  type AiUsageConfig,
  type AiUsageStore,
} from "../../src/lib/ai-usage.js";

const ORG_A = "org-a";

function defaultConfig(overrides: Partial<Record<string, string>> = {}): AiUsageConfig {
  return readAiUsageConfig(overrides as NodeJS.ProcessEnv);
}

// ==================================================================
// In-memory store with atomic conditional updates (synchronous mutation
// inside each async method mirrors a single SQL statement).
// ==================================================================

function matchCondition(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond === undefined) return true;
  if (value instanceof Prisma.Decimal || typeof value === "number") {
    if (
      cond &&
      typeof cond === "object" &&
      !(cond instanceof Prisma.Decimal) &&
      ("lte" in cond || "gte" in cond || "lt" in cond || "gt" in cond)
    ) {
      const v = toDecimal(value);
      const c = cond as Record<string, unknown>;
      if ("lte" in c && !v.lessThanOrEqualTo(toDecimal(c.lte))) return false;
      if ("gte" in c && !v.greaterThanOrEqualTo(toDecimal(c.gte))) return false;
      if ("lt" in c && !v.lessThan(toDecimal(c.lt))) return false;
      if ("gt" in c && !v.greaterThan(toDecimal(c.gt))) return false;
      return true;
    }
    if (typeof cond === "number" || cond instanceof Prisma.Decimal) {
      return toDecimal(value).equals(toDecimal(cond));
    }
  }
  if (
    cond &&
    typeof cond === "object" &&
    !(cond instanceof Prisma.Decimal) &&
    ("lt" in cond || "gt" in cond)
  ) {
    const c = cond as Record<string, unknown>;
    const num = value as number;
    if ("lt" in c && !(num < (c.lt as number))) return false;
    if ("gt" in c && !(num > (c.gt as number))) return false;
    return true;
  }
  return value === cond;
}

function matchWhere(row: Record<string, any>, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "organizationId_period") {
      const k = cond as { organizationId: string; period: string };
      if (row.organizationId !== k.organizationId || row.period !== k.period) {
        return false;
      }
      continue;
    }
    if (!matchCondition(row[key], cond)) return false;
  }
  return true;
}

function applyUpdate(row: Record<string, any>, data: Record<string, any>): void {
  for (const [key, val] of Object.entries(data)) {
    if (val && typeof val === "object" && !(val instanceof Prisma.Decimal)) {
      if ("increment" in val) {
        if (row[key] instanceof Prisma.Decimal) {
          row[key] = row[key].plus(toDecimal(val.increment));
        } else {
          row[key] = (row[key] ?? 0) + Number(val.increment);
        }
        continue;
      }
      if ("decrement" in val) {
        if (row[key] instanceof Prisma.Decimal) {
          row[key] = row[key].minus(toDecimal(val.decrement));
        } else {
          row[key] = (row[key] ?? 0) - Number(val.decrement);
        }
        continue;
      }
    }
    row[key] = val;
  }
}

function createFakeStore(initial?: {
  additionalBudgetByOrg?: Record<string, string | number>;
}): {
  store: AiUsageStore;
  ledgers: Array<Record<string, any>>;
  records: Array<Record<string, any>>;
  setAdditionalBudget: (orgId: string, value: string | number) => void;
} {
  const ledgers: Array<Record<string, any>> = [];
  const records: Array<Record<string, any>> = [];
  const budgets = new Map<string, Prisma.Decimal>();
  for (const [org, val] of Object.entries(
    initial?.additionalBudgetByOrg ?? {},
  )) {
    budgets.set(org, toDecimal(val));
  }
  let seq = 0;

  const store: AiUsageStore = {
    policy: {
      findUnique: async (args: any) => {
        const orgId = args?.where?.organizationId;
        if (!orgId) return null;
        if (budgets.has(orgId)) {
          return { aiAdditionalMonthlyBudgetUsd: budgets.get(orgId) };
        }
        return { aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal(0) };
      },
    },
    aiMonthlyUsage: {
      upsert: async (args: any) => {
        const key = args.where.organizationId_period;
        let row = ledgers.find(
          (l) => l.organizationId === key.organizationId && l.period === key.period,
        );
        if (!row) {
          row = {
            id: `ledger-${++seq}`,
            organizationId: key.organizationId,
            period: key.period,
            usedUsd: new Prisma.Decimal(0),
            freeManualReportsUsed: 0,
            ...(args.create ?? {}),
          };
          ledgers.push(row);
        }
        return { ...row };
      },
      findUnique: async (args: any) => {
        const key = args.where.organizationId_period;
        const row = ledgers.find(
          (l) => l.organizationId === key.organizationId && l.period === key.period,
        );
        return row ? { ...row } : null;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of ledgers) {
          if (!matchWhere(row, args.where)) continue;
          applyUpdate(row, args.data ?? {});
          count += 1;
        }
        return { count };
      },
    },
    aiUsageRecord: {
      create: async (args: any) => {
        const data = args.data ?? {};
        const row: Record<string, any> = {
          id: `usage-${++seq}`,
          organizationId: data.organizationId,
          userId: data.userId ?? null,
          sourceModule: data.sourceModule,
          operation: data.operation,
          status: data.status,
          period: data.period,
          customerBillable: data.customerBillable ?? false,
          costUnknown: data.costUnknown ?? false,
          reservedUsd: data.reservedUsd ?? new Prisma.Decimal(0),
          providerCostUsd: data.providerCostUsd ?? null,
          customerChargeUsd: data.customerChargeUsd ?? new Prisma.Decimal(0),
          model: data.model ?? null,
          promptTokens: data.promptTokens ?? null,
          candidatesTokens: data.candidatesTokens ?? null,
          totalTokens: data.totalTokens ?? null,
          cachedContentTokens: data.cachedContentTokens ?? null,
          thoughtsTokens: data.thoughtsTokens ?? null,
          finishReason: data.finishReason ?? null,
          sourceRecordId: data.sourceRecordId ?? null,
          errorCode: data.errorCode ?? null,
          settledAt: data.settledAt ?? null,
        };
        records.push(row);
        return args.select ? { id: row.id } : { ...row };
      },
      findUnique: async (args: any) => {
        const row = records.find((r) => r.id === args.where.id);
        return row ? { ...row } : null;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const row of records) {
          if (!matchWhere(row, args.where)) continue;
          applyUpdate(row, args.data ?? {});
          count += 1;
        }
        return { count };
      },
    },
  };

  return {
    store,
    ledgers,
    records,
    setAdditionalBudget: (orgId, value) => {
      budgets.set(orgId, toDecimal(value));
    },
  };
}

// ==================================================================
// 1) Config
// ==================================================================

test("config defaults when env is empty", () => {
  const config = readAiUsageConfig({});
  assert.equal(
    decimalToNumber(config.defaultMonthlyBudgetUsd),
    Number(AI_DEFAULT_MONTHLY_BUDGET_USD),
  );
  assert.equal(
    decimalToNumber(config.inputPriceUsdPer1MTokens),
    Number(AI_DEFAULT_INPUT_PRICE_USD_PER_1M_TOKENS),
  );
  assert.equal(
    decimalToNumber(config.outputPriceUsdPer1MTokens),
    Number(AI_DEFAULT_OUTPUT_PRICE_USD_PER_1M_TOKENS),
  );
});

test("config reads custom env values", () => {
  const config = readAiUsageConfig({
    AI_DEFAULT_MONTHLY_BUDGET_USD: "12.50",
    AI_INPUT_PRICE_USD_PER_1M_TOKENS: "2.25",
    AI_OUTPUT_PRICE_USD_PER_1M_TOKENS: "9.75",
  });
  assert.equal(config.defaultMonthlyBudgetUsd.toString(), "12.5");
  assert.equal(config.inputPriceUsdPer1MTokens.toString(), "2.25");
  assert.equal(config.outputPriceUsdPer1MTokens.toString(), "9.75");
});

test("config rejects negative, non-numeric and out-of-range values", () => {
  assert.throws(
    () => readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "-1" }),
    (err: unknown) => err instanceof AiUsageConfigError && err.variable === "AI_DEFAULT_MONTHLY_BUDGET_USD",
  );
  assert.throws(
    () => readAiUsageConfig({ AI_INPUT_PRICE_USD_PER_1M_TOKENS: "abc" }),
    (err: unknown) => err instanceof AiUsageConfigError && err.variable === "AI_INPUT_PRICE_USD_PER_1M_TOKENS",
  );
  assert.throws(
    () => readAiUsageConfig({ AI_OUTPUT_PRICE_USD_PER_1M_TOKENS: "1e3" }),
    (err: unknown) => err instanceof AiUsageConfigError,
  );
  assert.throws(
    () => readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "1000001" }),
    (err: unknown) => err instanceof AiUsageConfigError,
  );
});

// ==================================================================
// 2) Period keys (UTC)
// ==================================================================

test("period keys use UTC calendar month/day", () => {
  assert.equal(aiMonthPeriodKey(new Date("2026-01-31T23:59:59.999Z")), "2026-01");
  assert.equal(aiMonthPeriodKey(new Date("2026-02-01T00:00:00.000Z")), "2026-02");
  assert.equal(aiMonthPeriodKey(new Date("2026-12-31T23:59:59.999Z")), "2026-12");
  assert.equal(utcDayKey(new Date("2026-03-09T23:59:59.999Z")), "2026-03-09");
  assert.equal(utcDayKey(new Date("2026-03-10T00:00:00.000Z")), "2026-03-10");
});

// ==================================================================
// 3) Cost calculation
// ==================================================================

test("provider cost = input + output at configured rates", () => {
  const config = defaultConfig();
  const usage = normalizeProviderUsage({
    usageAvailable: true,
    promptTokens: 1_000_000,
    candidatesTokens: 1_000_000,
    totalTokens: 2_000_000,
  });
  const cost = computeProviderCostUsd(usage, config);
  assert.equal(cost.costUnknown, false);
  assert.equal(cost.inputCostUsd?.toString(), "1.5");
  assert.equal(cost.outputCostUsd?.toString(), "7.5");
  assert.equal(cost.totalCostUsd?.toString(), "9");
});

test("provider cost keeps decimal precision and rounds once at final boundary", () => {
  const config = defaultConfig();
  const usage = normalizeProviderUsage({
    usageAvailable: true,
    promptTokens: 333_333,
    candidatesTokens: 111_111,
    totalTokens: 444_444,
  });
  const cost = computeProviderCostUsd(usage, config);
  // 333333 * 1.5 / 1e6 = 0.4999995 ; 111111 * 7.5 / 1e6 = 0.8333325
  assert.equal(cost.inputCostUsd?.toString(), "0.4999995");
  assert.equal(cost.outputCostUsd?.toString(), "0.8333325");
  assert.equal(cost.totalCostUsd?.toString(), "1.333332");
});

test("provider cost rounds half up at 10 decimal places", () => {
  const config = defaultConfig({
    AI_INPUT_PRICE_USD_PER_1M_TOKENS: "1.5",
    AI_OUTPUT_PRICE_USD_PER_1M_TOKENS: "7.5",
  });
  const usage = normalizeProviderUsage({
    usageAvailable: true,
    promptTokens: 1,
    candidatesTokens: 1,
  });
  const cost = computeProviderCostUsd(usage, config);
  assert.equal(cost.totalCostUsd?.toString(), "0.000009");

  // 1 token at 0.00000015 per 1M = 1.5e-13 -> rounds to 0 at 10dp
  const tiny = computeProviderCostUsd(
    normalizeProviderUsage({
      usageAvailable: true,
      promptTokens: 1,
      candidatesTokens: 0,
    }),
    readAiUsageConfig({ AI_INPUT_PRICE_USD_PER_1M_TOKENS: "0.00000015" }),
  );
  assert.equal(tiny.totalCostUsd?.toString(), "0");
});

test("cached prompt tokens are not double counted", () => {
  const config = defaultConfig();
  const base = computeProviderCostUsd(
    normalizeProviderUsage({
      usageAvailable: true,
      promptTokens: 2000,
      candidatesTokens: 400,
      cachedContentTokens: 0,
    }),
    config,
  );
  const cached = computeProviderCostUsd(
    normalizeProviderUsage({
      usageAvailable: true,
      promptTokens: 2000,
      candidatesTokens: 400,
      cachedContentTokens: 1500,
    }),
    config,
  );
  assert.equal(cached.totalCostUsd?.toString(), base.totalCostUsd?.toString());
});

test("missing usage metadata marks cost unknown without fabricating numbers", () => {
  const config = defaultConfig();
  const unavailable = computeProviderCostUsd(
    normalizeProviderUsage({ usageAvailable: false }),
    config,
  );
  assert.equal(unavailable.costUnknown, true);
  assert.equal(unavailable.totalCostUsd, null);

  const partial = computeProviderCostUsd(
    normalizeProviderUsage({
      usageAvailable: true,
      promptTokens: 1000,
      candidatesTokens: null,
    }),
    config,
  );
  assert.equal(partial.costUnknown, true);
  assert.equal(partial.totalCostUsd, null);

  const normalized = normalizeProviderUsage({ usageAvailable: true });
  assert.equal(normalized.promptTokens, null);
  assert.equal(normalized.candidatesTokens, null);
  assert.equal(normalized.totalTokens, null);
});

test("max reservation rounds up and includes margin and output cap", () => {
  const config = defaultConfig();
  const reserve = computeMaxReservationUsd(
    { knowledgeTokens: 1000, dynamicTextChars: 3000, maxOutputTokens: 4096 },
    config,
  );
  // (1000 + 1000) * 1.2 = 2400 + 512 = 2912 input tokens
  // 2912/1e6*1.5 = 0.004368 ; 4096/1e6*7.5 = 0.03072 ; total 0.035088
  assert.equal(reserve.toString(), "0.035088");
});

// ==================================================================
// 4) Reservation / settlement / release
// ==================================================================

test("reserve then settle adjusts ledger to actual provider cost", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = defaultConfig();

  const reserved = await reserveAiBudget(store, {
    organizationId: ORG_A,
    userId: "user-1",
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.60"),
    now: new Date("2026-03-10T10:00:00Z"),
    config,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.6");
  assert.equal(records[0]!.status, "RESERVED");
  assert.equal(records[0]!.customerBillable, true);
  assert.equal(records[0]!.reservedUsd.toString(), "0.6");
  assert.equal(records[0]!.customerChargeUsd.toString(), "0");

  const settled = await settleAiReservation(store, {
    reservationId: reserved.reservationId,
    usage: {
      usageAvailable: true,
      promptTokens: 1000,
      candidatesTokens: 500,
      totalTokens: 1500,
      cachedContentTokens: 0,
    },
    model: "gemini-test",
    finishReason: "STOP",
    sourceRecordId: "msg-1",
    now: new Date("2026-03-10T10:00:05Z"),
    config,
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.status, "SETTLED");
  assert.equal(settled.providerCostUsd?.toString(), "0.00525");
  assert.equal(settled.customerChargeUsd.toString(), "0.00525");
  // Ledger releases the unused reservation and keeps the actual charge.
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.00525");
  assert.equal(records[0]!.status, "SETTLED");
  assert.equal(records[0]!.promptTokens, 1000);
  assert.equal(records[0]!.candidatesTokens, 500);
  assert.equal(records[0]!.model, "gemini-test");
  assert.equal(records[0]!.sourceRecordId, "msg-1");
});

test("settlement is idempotent and never double-charges", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = defaultConfig();
  const reserved = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.50"),
    config,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;

  const usage = {
    usageAvailable: true,
    promptTokens: 1000,
    candidatesTokens: 500,
  };
  const results = await Promise.all([
    settleAiReservation(store, {
      reservationId: reserved.reservationId,
      usage,
      config,
    }),
    settleAiReservation(store, {
      reservationId: reserved.reservationId,
      usage,
      config,
    }),
  ]);
  const settledCount = results.filter((r) => r.settled).length;
  assert.equal(settledCount, 1);
  assert.equal(results.filter((r) => r.alreadyProcessed).length, 1);
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.00525");
  assert.equal(records.length, 1);

  // A later retry with a different usage does nothing.
  const later = await settleAiReservation(store, {
    reservationId: reserved.reservationId,
    usage: { usageAvailable: true, promptTokens: 9999, candidatesTokens: 9999 },
    config,
  });
  assert.equal(later.settled, false);
  assert.equal(later.alreadyProcessed, true);
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.00525");
});

test("settlement charges actual cost even when it exceeds the reservation", async () => {
  const { store, ledgers } = createFakeStore();
  const config = defaultConfig();
  const reserved = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "MANUAL_REPORT",
    reserveAmountUsd: new Prisma.Decimal("0.01"),
    config,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;
  const settled = await settleAiReservation(store, {
    reservationId: reserved.reservationId,
    usage: { usageAvailable: true, promptTokens: 1_000_000, candidatesTokens: 1_000_000 },
    config,
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.providerCostUsd?.toString(), "9");
  assert.equal(ledgers[0]!.usedUsd.toString(), "9");
});

test("unknown usage settles as COST_UNKNOWN and releases the reservation", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = defaultConfig();
  const reserved = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.30"),
    config,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;

  const settled = await settleAiReservation(store, {
    reservationId: reserved.reservationId,
    usage: { usageAvailable: false },
    config,
  });
  assert.equal(settled.status, "COST_UNKNOWN");
  assert.equal(settled.costUnknown, true);
  assert.equal(settled.providerCostUsd, null);
  assert.equal(settled.customerChargeUsd.toString(), "0");
  assert.equal(ledgers[0]!.usedUsd.toString(), "0");
  assert.equal(records[0]!.status, "COST_UNKNOWN");
  assert.equal(records[0]!.costUnknown, true);
  assert.equal(records[0]!.providerCostUsd, null);
  assert.equal(records[0]!.promptTokens, null);
});

test("release returns the reservation and is idempotent", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = defaultConfig();
  const reserved = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "MANUAL_REPORT",
    reserveAmountUsd: new Prisma.Decimal("0.25"),
    config,
  });
  assert.equal(reserved.ok, true);
  if (!reserved.ok) return;

  const released = await releaseAiReservation(store, {
    reservationId: reserved.reservationId,
    status: "FAILED",
    errorCode: "PROVIDER_UNAVAILABLE",
  });
  assert.equal(released.released, true);
  assert.equal(released.releasedUsd.toString(), "0.25");
  assert.equal(ledgers[0]!.usedUsd.toString(), "0");
  assert.equal(records[0]!.status, "FAILED");
  assert.equal(records[0]!.costUnknown, true);
  assert.equal(records[0]!.errorCode, "PROVIDER_UNAVAILABLE");

  const again = await releaseAiReservation(store, {
    reservationId: reserved.reservationId,
  });
  assert.equal(again.released, false);
  assert.equal(again.alreadyProcessed, true);
  assert.equal(ledgers[0]!.usedUsd.toString(), "0");
});

// ==================================================================
// 5) Shared balance, exhaustion, additional policy budget
// ==================================================================

test("insufficient budget fails without touching ledger or creating records", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "0.01" });

  const first = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.006"),
    config,
  });
  assert.equal(first.ok, true);

  const second = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "MANUAL_REPORT",
    reserveAmountUsd: new Prisma.Decimal("0.006"),
    config,
  });
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.reason, "INSUFFICIENT_BUDGET");
  assert.equal(second.remainingUsd.toString(), "0.004");
  assert.equal(second.requiredUsd.toString(), "0.006");
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.006");
  assert.equal(records.length, 1);

  // Releasing the first reservation restores the shared balance.
  await releaseAiReservation(store, { reservationId: first.reservationId });
  const third = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "MANUAL_REPORT",
    reserveAmountUsd: new Prisma.Decimal("0.006"),
    config,
  });
  assert.equal(third.ok, true);
});

test("assistant and billable manual reports share one monthly allowance", async () => {
  const { store, ledgers } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "0.10" });

  const assistant = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.06"),
    config,
  });
  assert.equal(assistant.ok, true);
  if (!assistant.ok) return;
  await settleAiReservation(store, {
    reservationId: assistant.reservationId,
    usage: { usageAvailable: true, promptTokens: 20_000, candidatesTokens: 4_000 },
    config,
  });
  // actual = 20000/1e6*1.5 + 4000/1e6*7.5 = 0.03 + 0.03 = 0.06
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.06");

  const report = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "MANUAL_REPORT",
    reserveAmountUsd: new Prisma.Decimal("0.05"),
    config,
  });
  assert.equal(report.ok, false);
  if (report.ok) return;
  assert.equal(report.remainingUsd.toString(), "0.04");
  assert.equal(report.requiredUsd.toString(), "0.05");
});

test("policy additional budget increases the effective allowance without altering prior usage", async () => {
  const { store, ledgers } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "0.02" });

  const first = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.02"),
    config,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  await settleAiReservation(store, {
    reservationId: first.reservationId,
    usage: { usageAvailable: true, promptTokens: 10_000, candidatesTokens: 0 },
    config,
  });
  // actual = 0.015
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.015");

  // Without additional budget: 0.02 - 0.015 = 0.005 remaining.
  const blocked = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.01"),
    config,
  });
  assert.equal(blocked.ok, false);

  // Policy adds 0.05 -> effective 0.07; prior usage stays 0.015.
  (store as any).policy.findUnique = async () => ({
    aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.05"),
  });
  assert.equal(
    (await getEffectiveMonthlyBudgetUsd(store, ORG_A, config)).toString(),
    "0.07",
  );
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.015");

  const allowed = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.01"),
    config,
  });
  assert.equal(allowed.ok, true);
});

test("concurrent reservations cannot spend the same remaining balance", async () => {
  const { store, ledgers, records } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "1.00" });

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      reserveAiBudget(store, {
        organizationId: ORG_A,
        sourceModule: "assistant",
        operation: "ASSISTANT_CHAT",
        reserveAmountUsd: new Prisma.Decimal("0.30"),
        config,
      }),
    ),
  );
  const granted = results.filter((r) => r.ok).length;
  const denied = results.filter((r) => !r.ok).length;
  assert.equal(granted, 3);
  assert.equal(denied, 2);
  assert.equal(ledgers[0]!.usedUsd.toString(), "0.9");
  assert.equal(records.length, 3);
});

test("month boundary resets available allowance and settles in reservation period", async () => {
  const { store, ledgers } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "0.05" });

  const jan = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.05"),
    now: new Date("2026-01-31T23:59:00Z"),
    config,
  });
  assert.equal(jan.ok, true);
  if (!jan.ok) return;
  assert.equal(jan.period, "2026-01");

  const feb = await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.05"),
    now: new Date("2026-02-01T00:01:00Z"),
    config,
  });
  assert.equal(feb.ok, true);
  if (!feb.ok) return;
  assert.equal(feb.period, "2026-02");

  // Settle the January reservation after February started.
  await settleAiReservation(store, {
    reservationId: jan.reservationId,
    usage: { usageAvailable: true, promptTokens: 1_000_000, candidatesTokens: 0 },
    now: new Date("2026-02-01T00:02:00Z"),
    config,
  });
  const janLedger = ledgers.find((l) => l.period === "2026-01");
  const febLedger = ledgers.find((l) => l.period === "2026-02");
  assert.equal(janLedger!.usedUsd.toString(), "1.5");
  assert.equal(febLedger!.usedUsd.toString(), "0.05");
});

test("usage snapshot reports budget, used and remaining accurately", async () => {
  const { store } = createFakeStore();
  const config = readAiUsageConfig({ AI_DEFAULT_MONTHLY_BUDGET_USD: "0.10" });
  (store as any).policy.findUnique = async () => ({
    aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.05"),
  });
  await reserveAiBudget(store, {
    organizationId: ORG_A,
    sourceModule: "assistant",
    operation: "ASSISTANT_CHAT",
    reserveAmountUsd: new Prisma.Decimal("0.04"),
    now: new Date("2026-04-15T00:00:00Z"),
    config,
  });
  const snapshot = await getAiMonthlyUsageSnapshot(store, {
    organizationId: ORG_A,
    now: new Date("2026-04-15T00:00:00Z"),
    config,
  });
  assert.equal(snapshot.period, "2026-04");
  assert.equal(snapshot.effectiveBudgetUsd.toString(), "0.15");
  assert.equal(snapshot.usedUsd.toString(), "0.04");
  assert.equal(snapshot.remainingUsd.toString(), "0.11");
});

// ==================================================================
// 6) Free manual report slots
// ==================================================================

test("first 4 manual report slots are free, 5th is denied, release returns a slot", async () => {
  const { store, ledgers } = createFakeStore();
  const now = new Date("2026-03-10T12:00:00Z");
  const period = "2026-03";

  for (let i = 0; i < AI_FREE_MANUAL_REPORTS_PER_MONTH; i += 1) {
    const claim = await claimFreeManualReportSlot(store, {
      organizationId: ORG_A,
      now,
    });
    assert.equal(claim.granted, true);
    assert.equal(claim.period, period);
  }
  const fifth = await claimFreeManualReportSlot(store, {
    organizationId: ORG_A,
    now,
  });
  assert.equal(fifth.granted, false);
  assert.equal(ledgers[0]!.freeManualReportsUsed, 4);
  // Free slots never touch the USD allowance.
  assert.equal(ledgers[0]!.usedUsd.toString(), "0");

  await releaseFreeManualReportSlot(store, { organizationId: ORG_A, period });
  assert.equal(ledgers[0]!.freeManualReportsUsed, 3);

  const again = await claimFreeManualReportSlot(store, {
    organizationId: ORG_A,
    now,
  });
  assert.equal(again.granted, true);
  assert.equal(ledgers[0]!.freeManualReportsUsed, 4);
});

test("concurrent free slot claims grant exactly 4", async () => {
  const { store, ledgers } = createFakeStore();
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      claimFreeManualReportSlot(store, {
        organizationId: ORG_A,
        now: new Date("2026-03-10T12:00:00Z"),
      }),
    ),
  );
  assert.equal(results.filter((r) => r.granted).length, 4);
  assert.equal(results.filter((r) => !r.granted).length, 2);
  assert.equal(ledgers[0]!.freeManualReportsUsed, 4);
});

// ==================================================================
// 7) Free usage recording (provider cost tracked, customer-free)
// ==================================================================

test("free usage records provider cost and zero customer charge", async () => {
  const { store, records, ledgers } = createFakeStore();
  const config = defaultConfig();

  const result = await recordFreeAiUsage(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "WEEKLY_REPORT",
    sourceRecordId: "report-1",
    usage: {
      usageAvailable: true,
      promptTokens: 200_000,
      candidatesTokens: 20_000,
      totalTokens: 220_000,
      cachedContentTokens: 50_000,
    },
    model: "gemini-test",
    finishReason: "STOP",
    now: new Date("2026-03-10T00:05:00Z"),
    config,
  });
  // 200000*1.5/1e6 = 0.3 ; 20000*7.5/1e6 = 0.15 ; total 0.45
  assert.equal(result.status, "SETTLED");
  assert.equal(result.providerCostUsd?.toString(), "0.45");
  assert.equal(result.customerChargeUsd.toString(), "0");
  assert.equal(result.period, "2026-03");
  assert.equal(records.length, 1);
  assert.equal(records[0]!.customerBillable, false);
  assert.equal(records[0]!.providerCostUsd.toString(), "0.45");
  assert.equal(records[0]!.customerChargeUsd.toString(), "0");
  assert.equal(records[0]!.operation, "WEEKLY_REPORT");
  assert.equal(ledgers.length, 0);
});

test("free usage with unavailable metadata is COST_UNKNOWN with null tokens", async () => {
  const { store, records } = createFakeStore();
  const config = defaultConfig();
  const result = await recordFreeAiUsage(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "WEEKLY_REPORT",
    usage: { usageAvailable: false },
    config,
  });
  assert.equal(result.status, "COST_UNKNOWN");
  assert.equal(result.costUnknown, true);
  assert.equal(result.providerCostUsd, null);
  assert.equal(records[0]!.promptTokens, null);
  assert.equal(records[0]!.candidatesTokens, null);
  assert.equal(records[0]!.totalTokens, null);
  assert.equal(records[0]!.providerCostUsd, null);
  assert.equal(records[0]!.customerChargeUsd.toString(), "0");
});

test("failed free provider call records FAILED with unknown cost", async () => {
  const { store, records } = createFakeStore();
  const config = defaultConfig();
  const result = await recordFreeAiUsage(store, {
    organizationId: ORG_A,
    sourceModule: "reports",
    operation: "REPORT_CHAT",
    status: "FAILED",
    errorCode: "PROVIDER_UNAVAILABLE",
    usage: null,
    config,
  });
  assert.equal(result.status, "FAILED");
  assert.equal(result.costUnknown, true);
  assert.equal(result.providerCostUsd, null);
  assert.equal(records[0]!.errorCode, "PROVIDER_UNAVAILABLE");
  assert.equal(records[0]!.status, "FAILED");
});

// ==================================================================
// 8) Decimal conversion helper
// ==================================================================

test("decimalToNumber handles Prisma Decimal, number and string", () => {
  assert.equal(decimalToNumber(new Prisma.Decimal("12.3456")), 12.3456);
  assert.equal(decimalToNumber("0.5"), 0.5);
  assert.equal(decimalToNumber(3), 3);
});
