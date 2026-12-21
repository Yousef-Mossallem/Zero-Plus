// backend/src/lib/ai-usage.ts
// ==================================================================
// Zero Plus - Shared AI Usage Accounting & Monthly USD Budget
// ------------------------------------------------------------------
// Central, minimal accounting layer shared by:
//   - General AI Assistant (ASSISTANT_CHAT)
//   - Manual report generation (MANUAL_REPORT)
//   - Automatic weekly report generation (WEEKLY_REPORT)
//   - Report-specific / legacy report chat (REPORT_CHAT)
//
// Design notes:
//   - One organization-level monthly USD allowance:
//       Effective Monthly Budget =
//         AI_DEFAULT_MONTHLY_BUDGET_USD + Policy.aiAdditionalMonthlyBudgetUsd
//   - Period key is the UTC calendar month (YYYY-MM).
//   - Provider cost is computed from actual provider token metadata:
//       inputCost  = promptTokens    / 1e6 * AI_INPUT_PRICE_USD_PER_1M_TOKENS
//       outputCost = candidatesTokens/ 1e6 * AI_OUTPUT_PRICE_USD_PER_1M_TOKENS
//       totalCost  = inputCost + outputCost
//     Rounded once at the final boundary to USD_DECIMALS (10) decimal
//     places (ROUND_HALF_UP). Reservations round UP (ROUND_CEIL) so they
//     never under-reserve.
//   - Cached prompt tokens: Gemini's `promptTokenCount` already includes
//     `cachedContentTokenCount` (it is a subset). We charge `promptTokens`
//     once at the input rate and never add cached tokens on top. Cached
//     token counts are stored for observability only.
//   - Missing usage metadata => cost is marked unknown (no fabricated charge).
//   - Billable operations reserve a bounded maximum before the provider
//     call using an atomic conditional increment on AiMonthlyUsage.usedUsd,
//     then settle with actual usage (adjusting by actual - reserved) or
//     release the reservation on failure. Status transitions are guarded
//     (where status = RESERVED) so retries never double-charge.
//   - Free operations (weekly reports, first 4 manual reports per month,
//     report chat) never touch the customer allowance, but still record
//     their real provider cost (free for the customer != zero provider cost).
// ==================================================================

import { Prisma, type AiUsageOperation } from "@prisma/client";

import { loadKnowledge } from "../modules/reports/knowledge.loader.js";

// ==================================================================
// Constants & config
// ==================================================================

export const AI_DEFAULT_MONTHLY_BUDGET_USD = "1.00";
export const AI_DEFAULT_INPUT_PRICE_USD_PER_1M_TOKENS = "1.50";
export const AI_DEFAULT_OUTPUT_PRICE_USD_PER_1M_TOKENS = "7.50";

export const AI_USD_DECIMALS = 10;
export const AI_TOKENS_PER_PRICE_UNIT = 1_000_000;
export const AI_FREE_MANUAL_REPORTS_PER_MONTH = 4;

/** Safety margin applied to estimated input tokens when reserving. */
export const AI_RESERVATION_INPUT_MARGIN = new Prisma.Decimal("1.2");
/** Fixed overhead (tokens) added to estimated input tokens when reserving. */
export const AI_RESERVATION_OVERHEAD_TOKENS = 512;

const MAX_BUDGET_USD = "1000000";
const MAX_PRICE_USD = "10000";

export class AiUsageConfigError extends Error {
  public readonly variable: string;

  constructor(variable: string, message: string) {
    super(`${variable}: ${message}`);
    this.name = "AiUsageConfigError";
    this.variable = variable;
  }
}

export interface AiUsageConfig {
  defaultMonthlyBudgetUsd: Prisma.Decimal;
  inputPriceUsdPer1MTokens: Prisma.Decimal;
  outputPriceUsdPer1MTokens: Prisma.Decimal;
}

const DECIMAL_PATTERN = /^\d+(\.\d+)?$/;

function parseDecimalEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string,
  max: string,
): Prisma.Decimal {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return new Prisma.Decimal(fallback);
  }
  const trimmed = raw.trim();
  if (!DECIMAL_PATTERN.test(trimmed)) {
    throw new AiUsageConfigError(
      name,
      "must be a non-negative decimal number (e.g. 1.00)",
    );
  }
  let value: Prisma.Decimal;
  try {
    value = new Prisma.Decimal(trimmed);
  } catch {
    throw new AiUsageConfigError(name, "is not a valid decimal number");
  }
  if (!value.isFinite() || value.isNegative()) {
    throw new AiUsageConfigError(name, "must be a finite non-negative number");
  }
  if (value.greaterThan(max)) {
    throw new AiUsageConfigError(name, `must not exceed ${max}`);
  }
  return value;
}

/**
 * Reads and validates the shared AI pricing/budget configuration from env.
 * Missing/blank variables fall back to documented defaults; present but
 * invalid values throw (fail fast instead of silently mispricing usage).
 */
export function readAiUsageConfig(
  env: NodeJS.ProcessEnv = process.env,
): AiUsageConfig {
  return {
    defaultMonthlyBudgetUsd: parseDecimalEnv(
      env,
      "AI_DEFAULT_MONTHLY_BUDGET_USD",
      AI_DEFAULT_MONTHLY_BUDGET_USD,
      MAX_BUDGET_USD,
    ),
    inputPriceUsdPer1MTokens: parseDecimalEnv(
      env,
      "AI_INPUT_PRICE_USD_PER_1M_TOKENS",
      AI_DEFAULT_INPUT_PRICE_USD_PER_1M_TOKENS,
      MAX_PRICE_USD,
    ),
    outputPriceUsdPer1MTokens: parseDecimalEnv(
      env,
      "AI_OUTPUT_PRICE_USD_PER_1M_TOKENS",
      AI_DEFAULT_OUTPUT_PRICE_USD_PER_1M_TOKENS,
      MAX_PRICE_USD,
    ),
  };
}

// ==================================================================
// Decimal helpers
// ==================================================================

export function toDecimal(value: unknown): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  if (typeof value === "number" || typeof value === "string") {
    const decimal = new Prisma.Decimal(value);
    if (!decimal.isFinite()) {
      throw new Error("Invalid decimal value");
    }
    return decimal;
  }
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { toString?: unknown }).toString === "function"
  ) {
    const decimal = new Prisma.Decimal((value as object).toString());
    if (!decimal.isFinite()) {
      throw new Error("Invalid decimal value");
    }
    return decimal;
  }
  throw new Error("Invalid decimal value");
}

export function decimalToNumber(value: unknown): number {
  return toDecimal(value).toNumber();
}

export function roundUsdHalfUp(amount: Prisma.Decimal): Prisma.Decimal {
  return amount.toDecimalPlaces(AI_USD_DECIMALS, Prisma.Decimal.ROUND_HALF_UP);
}

export function roundUsdCeil(amount: Prisma.Decimal): Prisma.Decimal {
  return amount.toDecimalPlaces(AI_USD_DECIMALS, Prisma.Decimal.ROUND_CEIL);
}

// ==================================================================
// Period helpers (UTC)
// ==================================================================

/** UTC calendar month key: YYYY-MM */
export function aiMonthPeriodKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** UTC calendar day key: YYYY-MM-DD */
export function utcDayKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ==================================================================
// Usage normalization & cost calculation
// ==================================================================

export interface AiProviderUsageInput {
  usageAvailable?: boolean | null;
  promptTokens?: number | null;
  candidatesTokens?: number | null;
  totalTokens?: number | null;
  cachedContentTokens?: number | null;
  thoughtsTokens?: number | null;
}

export interface NormalizedAiUsage {
  usageAvailable: boolean;
  promptTokens: number | null;
  candidatesTokens: number | null;
  totalTokens: number | null;
  cachedContentTokens: number | null;
  thoughtsTokens: number | null;
}

function normalizeTokenCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  return Math.floor(value);
}

/**
 * Normalizes provider usage metadata. Never fabricates missing numbers:
 * unknown token counts stay null.
 */
export function normalizeProviderUsage(
  input: AiProviderUsageInput | null | undefined,
): NormalizedAiUsage {
  const promptTokens = normalizeTokenCount(input?.promptTokens);
  const candidatesTokens = normalizeTokenCount(input?.candidatesTokens);
  const totalTokens = normalizeTokenCount(input?.totalTokens);
  const cachedContentTokens = normalizeTokenCount(input?.cachedContentTokens);
  const thoughtsTokens = normalizeTokenCount(input?.thoughtsTokens);
  return {
    usageAvailable: input?.usageAvailable === true,
    promptTokens,
    candidatesTokens,
    totalTokens,
    cachedContentTokens,
    thoughtsTokens,
  };
}

export interface AiCostBreakdown {
  costUnknown: boolean;
  inputCostUsd: Prisma.Decimal | null;
  outputCostUsd: Prisma.Decimal | null;
  totalCostUsd: Prisma.Decimal | null;
}

/**
 * Computes provider cost (and therefore the pass-through customer charge for
 * billable operations) from normalized usage metadata.
 *
 * - If usage metadata is unavailable, or prompt/candidates token counts are
 *   missing, cost is UNKNOWN (null) and nothing is fabricated.
 * - Cached tokens are a subset of promptTokens and are NOT charged twice.
 */
export function computeProviderCostUsd(
  usage: NormalizedAiUsage,
  config: AiUsageConfig,
): AiCostBreakdown {
  if (
    !usage.usageAvailable ||
    usage.promptTokens === null ||
    usage.candidatesTokens === null
  ) {
    return {
      costUnknown: true,
      inputCostUsd: null,
      outputCostUsd: null,
      totalCostUsd: null,
    };
  }

  const inputCost = new Prisma.Decimal(usage.promptTokens)
    .div(AI_TOKENS_PER_PRICE_UNIT)
    .mul(config.inputPriceUsdPer1MTokens);
  const outputCost = new Prisma.Decimal(usage.candidatesTokens)
    .div(AI_TOKENS_PER_PRICE_UNIT)
    .mul(config.outputPriceUsdPer1MTokens);
  const total = roundUsdHalfUp(inputCost.plus(outputCost));

  return {
    costUnknown: false,
    inputCostUsd: roundUsdHalfUp(inputCost),
    outputCostUsd: roundUsdHalfUp(outputCost),
    totalCostUsd: total,
  };
}

// ==================================================================
// Reservation estimation (bounded maximum cost)
// ==================================================================

export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 3);
}

/**
 * Upper bound on input tokens sent to Gemini: the stable knowledge bundle
 * (core + file search docs when enabled) plus estimated dynamic tokens.
 * Falls back to the configured knowledge core max tokens if loading fails.
 */
export async function estimateKnowledgeInputTokens(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    const bundle = await loadKnowledge({ env });
    const rawFlag = env.GEMINI_FILE_SEARCH_ENABLED;
    const fileSearchEnabled =
      typeof rawFlag === "string" &&
      ["1", "true", "yes", "on"].includes(rawFlag.trim().toLowerCase());
    return (
      bundle.core.estimatedTokens +
      (fileSearchEnabled ? bundle.fileSearch.estimatedTokens : 0)
    );
  } catch {
    const raw = Number(env.GEMINI_KNOWLEDGE_CORE_MAX_TOKENS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 60_000;
  }
}

export interface ReservationEstimateInput {
  /** Estimated/known knowledge (static) input tokens. */
  knowledgeTokens: number;
  /** Dynamic input text (system context + conversation history + prompt). */
  dynamicTextChars: number;
  /** Provider output token cap for this operation. */
  maxOutputTokens: number;
}

/**
 * Bounded maximum cost reserved before calling the provider:
 *   inputTokens  = ceil((knowledgeTokens + ceil(chars / 3)) * 1.2) + 512
 *   outputTokens = maxOutputTokens
 *   reserveUsd   = roundUp(inputTokens/1e6*inputPrice + outputTokens/1e6*outputPrice)
 */
export function computeMaxReservationUsd(
  input: ReservationEstimateInput,
  config: AiUsageConfig,
): Prisma.Decimal {
  const knowledgeTokens = Number.isFinite(input.knowledgeTokens)
    ? Math.max(0, Math.ceil(input.knowledgeTokens))
    : 0;
  const dynamicTokens = estimateTokensFromChars(input.dynamicTextChars);
  const estimatedInput = knowledgeTokens + dynamicTokens;
  const boundedInput =
    Math.ceil(
      new Prisma.Decimal(estimatedInput).mul(AI_RESERVATION_INPUT_MARGIN).toNumber(),
    ) + AI_RESERVATION_OVERHEAD_TOKENS;
  const outputTokens = Number.isFinite(input.maxOutputTokens)
    ? Math.max(0, Math.floor(input.maxOutputTokens))
    : 0;

  const inputCost = new Prisma.Decimal(boundedInput)
    .div(AI_TOKENS_PER_PRICE_UNIT)
    .mul(config.inputPriceUsdPer1MTokens);
  const outputCost = new Prisma.Decimal(outputTokens)
    .div(AI_TOKENS_PER_PRICE_UNIT)
    .mul(config.outputPriceUsdPer1MTokens);
  return roundUsdCeil(inputCost.plus(outputCost));
}

// ==================================================================
// Store contract (PrismaClient-compatible, fake-friendly)
// ==================================================================

export interface AiUsageStore {
  policy: {
    findUnique: (args: any) => Promise<any>;
  };
  aiMonthlyUsage: {
    upsert: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
  aiUsageRecord: {
    create: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
  };
}

// ==================================================================
// Budget & ledger reads
// ==================================================================

export async function getEffectiveMonthlyBudgetUsd(
  store: AiUsageStore,
  organizationId: string,
  config: AiUsageConfig,
): Promise<Prisma.Decimal> {
  const policy = await store.policy.findUnique({
    where: { organizationId },
    select: { aiAdditionalMonthlyBudgetUsd: true },
  });
  const additional =
    policy?.aiAdditionalMonthlyBudgetUsd != null
      ? toDecimal(policy.aiAdditionalMonthlyBudgetUsd)
      : new Prisma.Decimal(0);
  const effective = config.defaultMonthlyBudgetUsd.plus(
    additional.isNegative() ? new Prisma.Decimal(0) : additional,
  );
  return effective.isNegative() ? new Prisma.Decimal(0) : effective;
}

export interface AiMonthlyUsageSnapshot {
  organizationId: string;
  period: string;
  effectiveBudgetUsd: Prisma.Decimal;
  usedUsd: Prisma.Decimal;
  remainingUsd: Prisma.Decimal;
  freeManualReportsUsed: number;
}

export async function getAiMonthlyUsageSnapshot(
  store: AiUsageStore,
  input: {
    organizationId: string;
    period?: string;
    now?: Date;
    config: AiUsageConfig;
  },
): Promise<AiMonthlyUsageSnapshot> {
  const period =
    input.period ?? aiMonthPeriodKey(input.now ?? new Date());
  const [budget, ledger] = await Promise.all([
    getEffectiveMonthlyBudgetUsd(store, input.organizationId, input.config),
    store.aiMonthlyUsage.findUnique({
      where: {
        organizationId_period: {
          organizationId: input.organizationId,
          period,
        },
      },
    }),
  ]);
  const usedUsd = ledger ? toDecimal(ledger.usedUsd) : new Prisma.Decimal(0);
  const rawRemaining = budget.minus(usedUsd);
  return {
    organizationId: input.organizationId,
    period,
    effectiveBudgetUsd: budget,
    usedUsd,
    remainingUsd: rawRemaining.isNegative()
      ? new Prisma.Decimal(0)
      : rawRemaining,
    freeManualReportsUsed:
      typeof ledger?.freeManualReportsUsed === "number"
        ? ledger.freeManualReportsUsed
        : 0,
  };
}

async function ensureLedgerRow(
  store: AiUsageStore,
  organizationId: string,
  period: string,
): Promise<void> {
  await store.aiMonthlyUsage.upsert({
    where: { organizationId_period: { organizationId, period } },
    create: {
      organizationId,
      period,
      usedUsd: new Prisma.Decimal(0),
      freeManualReportsUsed: 0,
    },
    update: {},
  });
}

// ==================================================================
// Reservation lifecycle (billable operations)
// ==================================================================

export interface ReserveAiBudgetInput {
  organizationId: string;
  userId?: string | null;
  sourceModule: string;
  operation: AiUsageOperation;
  sourceRecordId?: string | null;
  model?: string | null;
  reserveAmountUsd: Prisma.Decimal;
  period?: string;
  now?: Date;
  config: AiUsageConfig;
}

export type ReserveAiBudgetResult =
  | {
      ok: true;
      reservationId: string;
      reservedUsd: Prisma.Decimal;
      period: string;
      effectiveBudgetUsd: Prisma.Decimal;
      remainingUsdAfterReserve: Prisma.Decimal;
    }
  | {
      ok: false;
      reason: "INSUFFICIENT_BUDGET";
      period: string;
      effectiveBudgetUsd: Prisma.Decimal;
      remainingUsd: Prisma.Decimal;
      requiredUsd: Prisma.Decimal;
    };

/**
 * Atomically reserves a bounded maximum amount from the shared monthly USD
 * allowance. Two concurrent requests can never spend the same remaining
 * balance because the conditional UPDATE checks `usedUsd <= budget - amount`
 * and increments in the same statement.
 */
export async function reserveAiBudget(
  store: AiUsageStore,
  input: ReserveAiBudgetInput,
): Promise<ReserveAiBudgetResult> {
  const period =
    input.period ?? aiMonthPeriodKey(input.now ?? new Date());
  const amount = roundUsdCeil(input.reserveAmountUsd);
  const effectiveBudgetUsd = await getEffectiveMonthlyBudgetUsd(
    store,
    input.organizationId,
    input.config,
  );

  await ensureLedgerRow(store, input.organizationId, period);

  const maxAllowedUsed = effectiveBudgetUsd.minus(amount);
  if (maxAllowedUsed.isNegative()) {
    const snapshot = await getAiMonthlyUsageSnapshot(store, {
      organizationId: input.organizationId,
      period,
      config: input.config,
    });
    return {
      ok: false,
      reason: "INSUFFICIENT_BUDGET",
      period,
      effectiveBudgetUsd,
      remainingUsd: snapshot.remainingUsd,
      requiredUsd: amount,
    };
  }

  const updated = await store.aiMonthlyUsage.updateMany({
    where: {
      organizationId: input.organizationId,
      period,
      usedUsd: { lte: maxAllowedUsed },
    },
    data: { usedUsd: { increment: amount } },
  });

  if (updated.count === 0) {
    const snapshot = await getAiMonthlyUsageSnapshot(store, {
      organizationId: input.organizationId,
      period,
      config: input.config,
    });
    return {
      ok: false,
      reason: "INSUFFICIENT_BUDGET",
      period,
      effectiveBudgetUsd,
      remainingUsd: snapshot.remainingUsd,
      requiredUsd: amount,
    };
  }

  let record: { id: string };
  try {
    record = await store.aiUsageRecord.create({
      data: {
        organizationId: input.organizationId,
        userId: input.userId ?? null,
        sourceModule: input.sourceModule,
        operation: input.operation,
        status: "RESERVED",
        period,
        customerBillable: true,
        costUnknown: false,
        reservedUsd: amount,
        customerChargeUsd: new Prisma.Decimal(0),
        model: input.model ?? null,
        sourceRecordId: input.sourceRecordId ?? null,
      },
      select: { id: true },
    });
  } catch (err) {
    // Roll back the ledger increment if the usage record could not be created.
    try {
      await store.aiMonthlyUsage.updateMany({
        where: {
          organizationId: input.organizationId,
          period,
          usedUsd: { gte: amount },
        },
        data: { usedUsd: { decrement: amount } },
      });
    } catch {
      // Best effort rollback; the original error is rethrown.
    }
    throw err;
  }

  const after = await getAiMonthlyUsageSnapshot(store, {
    organizationId: input.organizationId,
    period,
    config: input.config,
  });

  return {
    ok: true,
    reservationId: record.id,
    reservedUsd: amount,
    period,
    effectiveBudgetUsd,
    remainingUsdAfterReserve: after.remainingUsd,
  };
}

export interface SettleAiReservationInput {
  reservationId: string;
  usage: AiProviderUsageInput | NormalizedAiUsage;
  model?: string | null;
  finishReason?: string | null;
  sourceRecordId?: string | null;
  config: AiUsageConfig;
  now?: Date;
}

export interface SettleAiReservationResult {
  settled: boolean;
  alreadyProcessed: boolean;
  status: "SETTLED" | "COST_UNKNOWN" | "MISSING";
  costUnknown: boolean;
  providerCostUsd: Prisma.Decimal | null;
  customerChargeUsd: Prisma.Decimal;
  period: string | null;
}

/**
 * Settles a reservation with actual provider usage metadata.
 * - Known usage: charges the actual provider cost (delta vs reserved is
 *   applied to the ledger, releasing unused reservation).
 * - Unknown usage: marks the record COST_UNKNOWN, releases the reservation,
 *   and does not fabricate a charge.
 * Idempotent: only a record still in RESERVED can transition.
 */
export async function settleAiReservation(
  store: AiUsageStore,
  input: SettleAiReservationInput,
): Promise<SettleAiReservationResult> {
  const now = input.now ?? new Date();
  const record = await store.aiUsageRecord.findUnique({
    where: { id: input.reservationId },
  });
  if (!record) {
    return {
      settled: false,
      alreadyProcessed: true,
      status: "MISSING",
      costUnknown: false,
      providerCostUsd: null,
      customerChargeUsd: new Prisma.Decimal(0),
      period: null,
    };
  }

  const reservedUsd = toDecimal(record.reservedUsd ?? 0);
  if (record.status !== "RESERVED") {
    return {
      settled: false,
      alreadyProcessed: true,
      status: record.status === "SETTLED" ? "SETTLED" : "COST_UNKNOWN",
      costUnknown: record.costUnknown === true,
      providerCostUsd:
        record.providerCostUsd != null
          ? toDecimal(record.providerCostUsd)
          : null,
      customerChargeUsd: toDecimal(record.customerChargeUsd ?? 0),
      period: record.period ?? null,
    };
  }

  const usage = normalizeProviderUsage(input.usage);
  const cost = computeProviderCostUsd(usage, input.config);

  if (cost.costUnknown || cost.totalCostUsd === null) {
    const transitioned = await store.aiUsageRecord.updateMany({
      where: { id: record.id, status: "RESERVED" },
      data: {
        status: "COST_UNKNOWN",
        costUnknown: true,
        providerCostUsd: null,
        customerChargeUsd: new Prisma.Decimal(0),
        promptTokens: usage.promptTokens,
        candidatesTokens: usage.candidatesTokens,
        totalTokens: usage.totalTokens,
        cachedContentTokens: usage.cachedContentTokens,
        thoughtsTokens: usage.thoughtsTokens,
        model: input.model ?? record.model ?? null,
        finishReason: input.finishReason ?? null,
        ...(input.sourceRecordId !== undefined
          ? { sourceRecordId: input.sourceRecordId }
          : {}),
        settledAt: now,
      },
    });
    if (transitioned.count === 0) {
      return {
        settled: false,
        alreadyProcessed: true,
        status: "COST_UNKNOWN",
        costUnknown: true,
        providerCostUsd: null,
        customerChargeUsd: new Prisma.Decimal(0),
        period: record.period ?? null,
      };
    }
    await decrementLedger(store, record.organizationId, record.period, reservedUsd);
    return {
      settled: true,
      alreadyProcessed: false,
      status: "COST_UNKNOWN",
      costUnknown: true,
      providerCostUsd: null,
      customerChargeUsd: new Prisma.Decimal(0),
      period: record.period ?? null,
    };
  }

  const chargeUsd = cost.totalCostUsd;
  const delta = chargeUsd.minus(reservedUsd);

  const transitioned = await store.aiUsageRecord.updateMany({
    where: { id: record.id, status: "RESERVED" },
    data: {
      status: "SETTLED",
      costUnknown: false,
      providerCostUsd: chargeUsd,
      customerChargeUsd: chargeUsd,
      promptTokens: usage.promptTokens,
      candidatesTokens: usage.candidatesTokens,
      totalTokens: usage.totalTokens,
      cachedContentTokens: usage.cachedContentTokens,
      thoughtsTokens: usage.thoughtsTokens,
      model: input.model ?? record.model ?? null,
      finishReason: input.finishReason ?? null,
      ...(input.sourceRecordId !== undefined
        ? { sourceRecordId: input.sourceRecordId }
        : {}),
      settledAt: now,
    },
  });
  if (transitioned.count === 0) {
    return {
      settled: false,
      alreadyProcessed: true,
      status: "SETTLED",
      costUnknown: false,
      providerCostUsd: chargeUsd,
      customerChargeUsd: chargeUsd,
      period: record.period ?? null,
    };
  }

  if (delta.isPositive()) {
    await store.aiMonthlyUsage.updateMany({
      where: {
        organizationId: record.organizationId,
        period: record.period,
      },
      data: { usedUsd: { increment: delta } },
    });
  } else if (delta.isNegative()) {
    await decrementLedger(
      store,
      record.organizationId,
      record.period,
      delta.abs(),
    );
  }

  return {
    settled: true,
    alreadyProcessed: false,
    status: "SETTLED",
    costUnknown: false,
    providerCostUsd: chargeUsd,
    customerChargeUsd: chargeUsd,
    period: record.period ?? null,
  };
}

export interface ReleaseAiReservationInput {
  reservationId: string;
  status?: "RELEASED" | "FAILED";
  errorCode?: string | null;
  now?: Date;
}

export interface ReleaseAiReservationResult {
  released: boolean;
  alreadyProcessed: boolean;
  releasedUsd: Prisma.Decimal;
}

/** Releases an outstanding reservation (failure before/at provider call). */
export async function releaseAiReservation(
  store: AiUsageStore,
  input: ReleaseAiReservationInput,
): Promise<ReleaseAiReservationResult> {
  const record = await store.aiUsageRecord.findUnique({
    where: { id: input.reservationId },
  });
  if (!record) {
    return {
      released: false,
      alreadyProcessed: true,
      releasedUsd: new Prisma.Decimal(0),
    };
  }
  if (record.status !== "RESERVED") {
    return {
      released: false,
      alreadyProcessed: true,
      releasedUsd: new Prisma.Decimal(0),
    };
  }

  const reservedUsd = toDecimal(record.reservedUsd ?? 0);
  const transitioned = await store.aiUsageRecord.updateMany({
    where: { id: record.id, status: "RESERVED" },
    data: {
      status: input.status ?? "RELEASED",
      errorCode: input.errorCode ?? null,
      costUnknown: input.status === "FAILED" ? true : false,
    },
  });
  if (transitioned.count === 0) {
    return {
      released: false,
      alreadyProcessed: true,
      releasedUsd: new Prisma.Decimal(0),
    };
  }

  await decrementLedger(store, record.organizationId, record.period, reservedUsd);
  return {
    released: true,
    alreadyProcessed: false,
    releasedUsd: reservedUsd,
  };
}

async function decrementLedger(
  store: AiUsageStore,
  organizationId: string,
  period: string,
  amount: Prisma.Decimal,
): Promise<void> {
  if (!amount.isPositive()) return;
  await store.aiMonthlyUsage.updateMany({
    where: {
      organizationId,
      period,
      usedUsd: { gte: amount },
    },
    data: { usedUsd: { decrement: amount } },
  });
}

// ==================================================================
// Free usage recording (customer-free, provider cost still recorded)
// ==================================================================

export interface RecordFreeAiUsageInput {
  organizationId: string;
  userId?: string | null;
  sourceModule: string;
  operation: AiUsageOperation;
  sourceRecordId?: string | null;
  usage?: AiProviderUsageInput | NormalizedAiUsage | null;
  /** Explicit status for failed provider calls; defaults to SETTLED/COST_UNKNOWN */
  status?: "SETTLED" | "COST_UNKNOWN" | "FAILED";
  errorCode?: string | null;
  model?: string | null;
  finishReason?: string | null;
  period?: string;
  now?: Date;
  config: AiUsageConfig;
}

export interface RecordFreeAiUsageResult {
  id: string;
  status: "SETTLED" | "COST_UNKNOWN" | "FAILED";
  costUnknown: boolean;
  providerCostUsd: Prisma.Decimal | null;
  customerChargeUsd: Prisma.Decimal;
  period: string;
}

export async function recordFreeAiUsage(
  store: AiUsageStore,
  input: RecordFreeAiUsageInput,
): Promise<RecordFreeAiUsageResult> {
  const now = input.now ?? new Date();
  const period = input.period ?? aiMonthPeriodKey(now);
  const usage = normalizeProviderUsage(input.usage);
  const cost = computeProviderCostUsd(usage, input.config);

  const failed = input.status === "FAILED";
  const costUnknown = failed || cost.costUnknown;
  const finalStatus: "SETTLED" | "COST_UNKNOWN" | "FAILED" = failed
    ? "FAILED"
    : cost.costUnknown || input.status === "COST_UNKNOWN"
      ? "COST_UNKNOWN"
      : "SETTLED";
  const providerCostUsd =
    !failed && !cost.costUnknown ? cost.totalCostUsd : null;

  const record = await store.aiUsageRecord.create({
    data: {
      organizationId: input.organizationId,
      userId: input.userId ?? null,
      sourceModule: input.sourceModule,
      operation: input.operation,
      status: finalStatus,
      period,
      customerBillable: false,
      costUnknown,
      reservedUsd: new Prisma.Decimal(0),
      providerCostUsd,
      customerChargeUsd: new Prisma.Decimal(0),
      model: input.model ?? null,
      promptTokens: usage.promptTokens,
      candidatesTokens: usage.candidatesTokens,
      totalTokens: usage.totalTokens,
      cachedContentTokens: usage.cachedContentTokens,
      thoughtsTokens: usage.thoughtsTokens,
      finishReason: input.finishReason ?? null,
      sourceRecordId: input.sourceRecordId ?? null,
      errorCode: input.errorCode ?? null,
      settledAt: failed ? null : now,
    },
    select: { id: true },
  });

  return {
    id: record.id,
    status: finalStatus,
    costUnknown,
    providerCostUsd,
    customerChargeUsd: new Prisma.Decimal(0),
    period,
  };
}

// ==================================================================
// Free manual report slots (first 4 manual reports per org per month)
// ==================================================================

export interface FreeManualSlotResult {
  granted: boolean;
  limit: number;
  period: string;
}

/**
 * Atomically claims one of the 4 monthly free manual report slots.
 * `freeManualReportsUsed < 4` is checked and incremented in one statement.
 */
export async function claimFreeManualReportSlot(
  store: AiUsageStore,
  input: {
    organizationId: string;
    period?: string;
    now?: Date;
  },
): Promise<FreeManualSlotResult> {
  const period = input.period ?? aiMonthPeriodKey(input.now ?? new Date());
  await ensureLedgerRow(store, input.organizationId, period);

  const updated = await store.aiMonthlyUsage.updateMany({
    where: {
      organizationId: input.organizationId,
      period,
      freeManualReportsUsed: { lt: AI_FREE_MANUAL_REPORTS_PER_MONTH },
    },
    data: { freeManualReportsUsed: { increment: 1 } },
  });

  return {
    granted: updated.count === 1,
    limit: AI_FREE_MANUAL_REPORTS_PER_MONTH,
    period,
  };
}

/** Returns a previously claimed free slot (failed generation). */
export async function releaseFreeManualReportSlot(
  store: AiUsageStore,
  input: {
    organizationId: string;
    period: string;
  },
): Promise<void> {
  await store.aiMonthlyUsage.updateMany({
    where: {
      organizationId: input.organizationId,
      period: input.period,
      freeManualReportsUsed: { gt: 0 },
    },
    data: { freeManualReportsUsed: { decrement: 1 } },
  });
}
