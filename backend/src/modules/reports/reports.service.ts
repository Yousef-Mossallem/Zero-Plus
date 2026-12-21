// backend/src/modules/reports/reports.service.ts
// ==================================================================
// Zero Plus - Reports Service (Steps 89–90)
// ------------------------------------------------------------------
// المسؤوليات:
//   - إنشاء تقارير أمنية (PENDING → GENERATING → READY | FAILED)
//   - جمع سياق مجمّع (reports.context.ts) واختيار قالب إصدار
//     (reports.prompts.ts) واستدعاء Gemini client الموحّد
//   - تقرير حتمي قصير عند عدم كفاية البيانات بدون استدعاء Gemini
//   - التحقق من البنية والإسناد إلى السياق قبل الحفظ
//   - حفظ المحتوى + الإصدارات + الاستخدام + الحالة
//   - حد تزامن لكل مؤسسة (in-process limiter — راجع الملاحظات)
//   - قائمة / تفاصيل / حذف التقارير
//   - Chat مع سياق إحصائي اختياري أو تقرير محدد (reportId)
//   - إشعار REPORT_READY + بث Socket
//
// ملاحظة أمنية:
//   - organizationId يأتي من JWT فقط (الراوتس تمرره)، والصلاحيات
//     تُفحص من لقطة actor المأخوذة من الطلب المصادَق.
//   - لا تُعاد أي سجلات خام أو عناوين IP إلى Gemini في المسار الجديد.
// ==================================================================

import {
  Prisma,
  type Report,
  type ReportStatus,
  type ReportType,
  type Decision,
} from "@prisma/client";
import type { FastifyInstance } from "fastify";

import { SocketEvents } from "../../plugins/socket.plugin.js";
import { NotificationsService } from "../notifications/notifications.service.js";
import {
  chat as geminiChat,
  generateReportFromContext as geminiGenerateReportFromContext,
  getKnowledgeVersion as geminiGetKnowledgeVersion,
  GeminiClientError,
  type ChatMessageInput,
  type GeminiChatOptions,
  type GeminiContextReportInput,
  type GeminiGenerateResult,
  type GeminiRequestOptions,
} from "./gemini.client.js";
import {
  aiMonthPeriodKey,
  claimFreeManualReportSlot,
  computeMaxReservationUsd,
  decimalToNumber,
  estimateKnowledgeInputTokens,
  getAiMonthlyUsageSnapshot,
  readAiUsageConfig,
  recordFreeAiUsage,
  releaseAiReservation,
  releaseFreeManualReportSlot,
  reserveAiBudget,
  settleAiReservation,
  type AiUsageConfig,
  type AiUsageStore,
} from "../../lib/ai-usage.js";
import {
  buildReportContext,
  ReportContextError,
  type ReportContext,
  type ReportContextActor,
  type ReportLanguage,
} from "./reports.context.js";
import {
  getReportPromptTemplate,
  isSupportedPromptLanguage,
  renderReportPrompt,
  ReportPromptError,
  resolveReportPromptType,
  type RenderedReportPrompt,
} from "./reports.prompts.js";
import {
  MAX_LOOKBACK_DAYS,
  MAX_REPORT_PERIOD_DAYS,
  type ChatInput,
  type CollectedReportData,
  type CreateReportInput,
  type ListReportsQuery,
  type ReportChallengeForAi,
  type ReportEventForAi,
  type ReportReputationForAi,
  type ReportServerSummaryForAi,
  type ReportSimulationForAi,
} from "./reports.schema.js";

// ==================================================================
// Config
// ==================================================================

function envInt(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const REPORT_MAX_EVENTS = envInt("REPORT_MAX_EVENTS", 3000);
const REPORT_MAX_REPUTATIONS = envInt("REPORT_MAX_REPUTATIONS", 500);
const REPORT_MAX_CHALLENGES = envInt("REPORT_MAX_CHALLENGES", 500);
const REPORT_MAX_SIMULATIONS = envInt("REPORT_MAX_SIMULATIONS", 50);

export const REPORT_METADATA_SCHEMA_VERSION = "zero-plus-report-metadata@1";
export const REPORT_MIN_SECURITY_EVENTS = 1;

/** Must match `reportGenerationConfig().maxOutputTokens` in gemini.client.ts. */
export const REPORT_MAX_OUTPUT_TOKENS = 8192;
export const AI_MONTHLY_BUDGET_EXCEEDED = "AI_MONTHLY_BUDGET_EXCEEDED";
export const WEEKLY_REPORT_MAX_ATTEMPTS = 3;

export type ReportBillingClassification =
  | "FREE_MANUAL"
  | "BILLABLE_MANUAL"
  | "WEEKLY_FREE";

export interface ReportBillingContext {
  classification: ReportBillingClassification;
  /** UTC month YYYY-MM used for the free manual slot counter. */
  period: string;
  /** True when this report consumed one of the 4 monthly free manual slots. */
  freeSlotClaimed: boolean;
}

export interface ReportWeeklyContext {
  periodKey: string;
  attempt: number;
}

export interface WeeklyReportRunOptions {
  periodStart: Date;
  periodEnd: Date;
  periodKey: string;
  now?: Date;
}

export interface WeeklyReportRunResult {
  organizationId: string;
  periodKey: string;
  outcome: "GENERATED" | "SKIPPED" | "FAILED";
  reason?: string;
  reportId?: string;
  status?: ReportStatus;
  errorCode?: string | null;
}

const DEFAULT_REPORT_GENERATION_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_CONCURRENT_PER_ORG = 2;
const DEFAULT_CONCURRENCY_RETRY_AFTER_SEC = 30;
const DEFAULT_STALE_GENERATING_MS = 15 * 60 * 1000;

// ==================================================================
// Errors
// ==================================================================

export class ReportServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "ReportServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const reportNotFound = () =>
  new ReportServiceError("التقرير غير موجود", 404, "REPORT_NOT_FOUND");

/** Internal failure with a stable, safe classification for Report.metadata. */
export class ReportGenerationFailure extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    retryable: boolean,
    details?: unknown,
  ) {
    super(message);
    this.name = "ReportGenerationFailure";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface ReportGenerationFailureInfo {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

// ==================================================================
// Types
// ==================================================================

/** Server-side actor snapshot derived from the authenticated request. */
export type ReportActor = ReportContextActor;

export interface ListReportsResult {
  reports: Report[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
  summary: Partial<Record<ReportStatus, number>>;
}

export interface ChatResult {
  reply: string;
  model: string;
  tokensUsed: number | null;
}

export interface ReportRealtimePayload {
  id: string;
  organizationId: string;
  title: string;
  type: ReportType;
  status: ReportStatus;
  serverId: string | null;
  errorMessage: string | null;
  action: "created" | "status_changed" | "deleted";
  updatedAt: string;
}

/**
 * Gemini adapter used by the service. Defaults to the centralized
 * wrappers from gemini.client.ts; tests may inject a mock adapter.
 */
export interface ReportsGeminiAdapter {
  generateReportFromContext(
    input: GeminiContextReportInput,
    options?: GeminiRequestOptions,
  ): Promise<GeminiGenerateResult & { summary: string | null }>;
  chat(
    messages: ChatMessageInput[],
    systemContext?: string,
    options?: GeminiChatOptions,
  ): Promise<GeminiGenerateResult>;
  getKnowledgeVersion(): Promise<string>;
}

const defaultGeminiAdapter: ReportsGeminiAdapter = {
  generateReportFromContext: (input, options) =>
    geminiGenerateReportFromContext(input, options),
  chat: (messages, systemContext, options) =>
    geminiChat(messages, systemContext, options),
  getKnowledgeVersion: () => geminiGetKnowledgeVersion(),
};

export interface ReportsServiceOptions {
  gemini?: ReportsGeminiAdapter;
  concurrency?: ReportConcurrencyLimiter;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

// ==================================================================
// Per-organization concurrency limiter
// ==================================================================

export interface ReportConcurrencyLease {
  release(): void;
}

export interface ReportConcurrencyLimiterOptions {
  maxPerOrganization?: number;
  /** Stale slot expiry so a crashed task cannot block an org forever. */
  slotTtlMs?: number;
  now?: () => number;
}

/**
 * In-process, organization-scoped concurrency limiter.
 *
 * LIMITATION: no Redis client is decorated on the Fastify instance and no
 * Redis connection is managed anywhere in this backend, so a distributed
 * limiter cannot be wired safely with the existing infrastructure. This
 * limiter is therefore per backend process (single-instance deployments).
 * Multi-instance deployments would require a Redis-backed implementation
 * (INCR/EXPIRE/DECR per organization) behind the same tryAcquire contract.
 */
export class ReportConcurrencyLimiter {
  private readonly maxPerOrganization: number;
  private readonly slotTtlMs: number;
  private readonly now: () => number;
  private readonly active = new Map<string, Map<symbol, number>>();

  constructor(options: ReportConcurrencyLimiterOptions = {}) {
    this.maxPerOrganization = Math.max(
      1,
      Math.floor(
        options.maxPerOrganization ?? DEFAULT_MAX_CONCURRENT_PER_ORG,
      ),
    );
    this.slotTtlMs = Math.max(
      1_000,
      Math.floor(options.slotTtlMs ?? 10 * 60 * 1000),
    );
    this.now = options.now ?? (() => Date.now());
  }

  tryAcquire(organizationId: string): ReportConcurrencyLease | null {
    this.sweep(organizationId);
    let slots = this.active.get(organizationId);
    if (!slots) {
      slots = new Map<symbol, number>();
      this.active.set(organizationId, slots);
    }
    if (slots.size >= this.maxPerOrganization) return null;

    const token = Symbol("report-generation-slot");
    slots.set(token, this.now());
    let released = false;

    return {
      release: () => {
        if (released) return;
        released = true;
        const current = this.active.get(organizationId);
        if (!current) return;
        current.delete(token);
        if (current.size === 0) this.active.delete(organizationId);
      },
    };
  }

  activeCount(organizationId: string): number {
    this.sweep(organizationId);
    return this.active.get(organizationId)?.size ?? 0;
  }

  private sweep(organizationId: string): void {
    const slots = this.active.get(organizationId);
    if (!slots) return;
    const cutoff = this.now() - this.slotTtlMs;
    for (const [token, acquiredAt] of slots) {
      if (acquiredAt <= cutoff) slots.delete(token);
    }
    if (slots.size === 0) this.active.delete(organizationId);
  }
}

// ==================================================================
// Helpers
// ==================================================================

function isPrismaError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

function defaultTitle(
  type: ReportType,
  periodStart: Date,
  periodEnd: Date,
  domain?: string | null,
): string {
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const range = `${fmt(periodStart)} → ${fmt(periodEnd)}`;
  const scope = domain ? ` — ${domain}` : "";
  switch (type) {
    case "PERIODIC":
      return `تقرير دوري${scope} (${range})`;
    case "INCIDENT":
      return `تقرير حادثة${scope} (${range})`;
    case "MARKETING_ANALYTICS":
      return `تقرير إحصائي${scope} (${range})`;
    default:
      return `تقرير حسب الطلب${scope} (${range})`;
  }
}

/** إخفاء خفيف لآخر octet — مفيد لو هيتصدر خارجيًا لاحقًا */
function maskIp(ip: string): string {
  if (ip.includes(":")) {
    // IPv6 مبسّط
    const parts = ip.split(":");
    if (parts.length > 2) return parts.slice(0, 3).join(":") + ":*";
    return ip;
  }
  const m = ip.match(/^(\d+\.\d+\.\d+)\.\d+$/);
  return m ? `${m[1]}.x` : ip;
}

// ==================================================================
// Data sufficiency
// ==================================================================

export type ReportInsufficiencyReason =
  | "NO_EVENTS_IN_PERIOD"
  | "INCIDENT_REQUIRES_EVENT";

export interface ReportSufficiencyResult {
  sufficient: boolean;
  reason: ReportInsufficiencyReason | null;
  totalEvents: number;
  eligibleBehaviorVisits: number | null;
  minimumEventsRequired: number;
}

/**
 * Deterministic sufficiency rule:
 * - Sufficient when at least one security event was recorded in the
 *   requested period (securityEvents.totalEvents >= 1).
 * - For non-INCIDENT reports, eligible aggregated behavior data
 *   (behavior.state = AVAILABLE with totalVisits > 0) is also sufficient.
 * - INCIDENT reports always require at least one recorded security event.
 */
export function evaluateReportSufficiency(
  context: ReportContext,
): ReportSufficiencyResult {
  const totalEvents = context.securityEvents.totalEvents;
  const behaviorMetrics =
    context.behavior.state === "AVAILABLE" ? context.behavior.metrics : null;
  const eligibleBehaviorVisits = behaviorMetrics
    ? behaviorMetrics.totalVisits
    : null;
  const hasEligibleBehavior =
    behaviorMetrics !== null && behaviorMetrics.totalVisits > 0;
  const isIncident = context.report.type === "INCIDENT";

  if (totalEvents >= REPORT_MIN_SECURITY_EVENTS) {
    return {
      sufficient: true,
      reason: null,
      totalEvents,
      eligibleBehaviorVisits,
      minimumEventsRequired: REPORT_MIN_SECURITY_EVENTS,
    };
  }
  if (!isIncident && hasEligibleBehavior) {
    return {
      sufficient: true,
      reason: null,
      totalEvents,
      eligibleBehaviorVisits,
      minimumEventsRequired: REPORT_MIN_SECURITY_EVENTS,
    };
  }
  return {
    sufficient: false,
    reason: isIncident ? "INCIDENT_REQUIRES_EVENT" : "NO_EVENTS_IN_PERIOD",
    totalEvents,
    eligibleBehaviorVisits,
    minimumEventsRequired: REPORT_MIN_SECURITY_EVENTS,
  };
}

// ==================================================================
// Deterministic insufficient-data report (no Gemini call)
// ==================================================================

export function buildInsufficientDataReport(
  context: ReportContext,
  sufficiency: ReportSufficiencyResult,
  title: string,
): { content: string; summary: string } {
  const language = context.report.language;
  const totalEvents = context.securityEvents.totalEvents;
  const blockedCount = context.securityEvents.byDecision.BLOCK;
  const period = `${context.report.periodStart} -> ${context.report.periodEnd} (UTC)`;
  const missing = context.dataQuality.missingMetrics;

  if (language === "ar") {
    const reason =
      sufficiency.reason === "INCIDENT_REQUIRES_EVENT"
        ? "تتطلب تقارير الحوادث وجود حدث أمني مسجل واحد على الأقل في الفترة المطلوبة (securityEvents.totalEvents = 0)."
        : "لم تُسجّل أحداث أمنية في الفترة المطلوبة (securityEvents.totalEvents = 0).";
    const lines = [
      `# ${title}`,
      "",
      "## الملخص التنفيذي",
      "",
      `البيانات المتاحة لهذه الفترة غير كافية لتوليد تقرير أمني مُحلَّل بالذكاء الاصطناعي. ${reason}`,
      "",
      "## الإحصاءات المرصودة",
      "",
      `- عدد الأحداث الأمنية المسجلة في الفترة: ${totalEvents}`,
      `- عدد أحداث الحجب: ${blockedCount}`,
      `- عدد السيرفرات ضمن النطاق: ${context.servers.total}`,
      `- عدد مدخلات السمعة: ${context.reputation.totalEntries}`,
      `- حالة بيانات السلوك: ${context.behavior.state}`,
      "",
      "## قيود البيانات",
      "",
      "- لا تتضمن هذه النسخة نتائج أو تقييمات مخاطر أو توصيات مولّدة بالذكاء الاصطناعي لأن قاعدة كفاية البيانات لم تتحقق.",
      ...missing.map((note) => `- ${note}`),
      `- فترة التقرير: ${period}`,
    ];
    return {
      content: lines.join("\n"),
      summary:
        "البيانات غير كافية لتوليد تقرير بالذكاء الاصطناعي: securityEvents.totalEvents = 0 في الفترة المطلوبة، ولا تتضمن النسخة سوى الإحصاءات المرصودة.",
    };
  }

  const reason =
    sufficiency.reason === "INCIDENT_REQUIRES_EVENT"
      ? "Incident reports require at least one recorded security event in the requested period (securityEvents.totalEvents = 0)."
      : "No security events were recorded in the requested period (securityEvents.totalEvents = 0).";
  const lines = [
    `# ${title}`,
    "",
    "## Executive Summary",
    "",
    `The available data for this reporting period is insufficient to generate an AI-analysed security report. ${reason}`,
    "",
    "## Observed Aggregates",
    "",
    `- Security events recorded in the period: ${totalEvents}`,
    `- Blocked events: ${blockedCount}`,
    `- Servers in scope: ${context.servers.total}`,
    `- Reputation entries: ${context.reputation.totalEntries}`,
    `- Behavior data state: ${context.behavior.state}`,
    "",
    "## Data Limitations",
    "",
    "- No AI-generated findings, risk ratings, or recommendations are included because the data sufficiency rule was not met.",
    ...missing.map((note) => `- ${note}`),
    `- Report period: ${period}`,
  ];
  return {
    content: lines.join("\n"),
    summary:
      "Insufficient data for an AI-generated report: securityEvents.totalEvents = 0 in the requested period; only observed aggregates are listed.",
  };
}

// ==================================================================
// Grounding validation
// ==================================================================

export interface ReportGroundingResult {
  ok: boolean;
  checkedNumbers: number;
  violations: string[];
}

function collectAllowedNumbers(value: unknown, out: Set<number>, depth = 0): void {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.add(value);
    return;
  }
  if (typeof value === "string") {
    for (const match of value.matchAll(/\d+(?:\.\d+)?/g)) {
      const parsed = Number(match[0]);
      if (Number.isFinite(parsed)) out.add(parsed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllowedNumbers(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectAllowedNumbers(nested, out, depth + 1);
    }
  }
}

/**
 * Deterministic grounding check: every numeric value in the generated
 * report content/summary must exist in the supplied context (or in the
 * user-supplied title). Markdown heading/list numbering is ignored and
 * the structural constants 0, 1 and 100 are always allowed.
 */
export function validateReportGrounding(
  content: string,
  summary: string,
  context: ReportContext,
  title?: string | null,
): ReportGroundingResult {
  const allowed = new Set<number>([0, 1, 100]);
  collectAllowedNumbers(context, allowed);
  if (typeof title === "string" && title.trim()) {
    collectAllowedNumbers(title, allowed);
  }

  const text = `${content}\n${summary}`.replace(
    /^[ \t]*(?:#{1,6}[ \t]*)?\d+[.)][ \t]+/gm,
    " ",
  );
  const violations = new Set<string>();
  let checkedNumbers = 0;
  // A decimal value is matched atomically before the integer fallback:
  // "39.433" inside an ISO timestamp like "...:39.433Z" must be checked as
  // 39.433 (the same value context collection extracts), never backtracked
  // to a partial integer "39". Identifiers/paths are still skipped by the
  // lookbehind/lookahead guards, so this does not allow any new numbers.
  const regex =
    /(?<![A-Za-z0-9_./-])(?:\d+\.\d+(?![0-9_])|\d+(?![A-Za-z0-9_]))/g;

  for (const match of text.matchAll(regex)) {
    const token = match[0];
    const value = Number(token);
    checkedNumbers++;
    if (!Number.isFinite(value)) continue;
    if (!allowed.has(value)) violations.add(token);
  }

  return {
    ok: violations.size === 0,
    checkedNumbers,
    violations: [...violations].slice(0, 10),
  };
}

// ==================================================================
// Service
// ==================================================================

export class ReportsService {
  private readonly gemini: ReportsGeminiAdapter;
  private readonly concurrency: ReportConcurrencyLimiter;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly aiUsageConfig: AiUsageConfig;
  private readonly generationTimeoutMs: number;
  private readonly concurrencyRetryAfterSec: number;
  private readonly staleGeneratingMs: number;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly fastify: FastifyInstance,
    options: ReportsServiceOptions = {},
  ) {
    const env = options.env ?? process.env;
    this.env = env;
    this.aiUsageConfig = readAiUsageConfig(env);
    this.gemini = options.gemini ?? defaultGeminiAdapter;
    this.now = options.now ?? (() => new Date());
    this.generationTimeoutMs = envInt(
      "REPORT_GENERATION_TIMEOUT_MS",
      DEFAULT_REPORT_GENERATION_TIMEOUT_MS,
      env,
    );
    this.concurrencyRetryAfterSec = envInt(
      "REPORT_CONCURRENCY_RETRY_AFTER_SEC",
      DEFAULT_CONCURRENCY_RETRY_AFTER_SEC,
      env,
    );
    this.staleGeneratingMs = envInt(
      "REPORT_STALE_GENERATING_MS",
      DEFAULT_STALE_GENERATING_MS,
      env,
    );
    this.concurrency =
      options.concurrency ??
      new ReportConcurrencyLimiter({
        maxPerOrganization: envInt(
          "REPORT_MAX_CONCURRENT_PER_ORG",
          DEFAULT_MAX_CONCURRENT_PER_ORG,
          env,
        ),
        slotTtlMs: this.generationTimeoutMs + 60_000,
      });
  }

  private notifications() {
    return new NotificationsService(this.fastify);
  }

  private emitReportStatus(payload: ReportRealtimePayload) {
    try {
      if (typeof this.fastify.broadcastToOrg === "function") {
        this.fastify.broadcastToOrg(
          payload.organizationId,
          // لو SocketEvents.REPORT_STATUS مش معرّف عندك، استخدم نفس اسم السيرفرات أو أضفه
          (SocketEvents as { REPORT_STATUS?: string }).REPORT_STATUS ??
            "report:status",
          payload,
        );
      }
    } catch (err) {
      this.fastify.log.warn(
        { err, reportId: payload.id },
        "broadcast report failed",
      );
    }
  }

  /** Waits for all in-flight background generations (tests / shutdown). */
  async waitForPendingGenerations(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  private trackPending(task: Promise<void>): void {
    this.pending.add(task);
    void task.finally(() => {
      this.pending.delete(task);
    });
  }

  private assertPermission(actor: ReportActor, permission: string): void {
    if (
      !actor ||
      !Array.isArray(actor.permissions) ||
      !actor.permissions.includes(permission)
    ) {
      throw new ReportServiceError(
        "ليس لديك الصلاحية المطلوبة",
        403,
        "FORBIDDEN_PERMISSION",
        { required: [permission] },
      );
    }
  }

  private assertValidPeriod(periodStart: Date, periodEnd: Date): void {
    const start = periodStart instanceof Date ? periodStart.getTime() : NaN;
    const end = periodEnd instanceof Date ? periodEnd.getTime() : NaN;

    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new ReportServiceError(
        "تاريخ غير صالح",
        400,
        "INVALID_REPORT_PERIOD",
        { reason: "INVALID_DATE" },
      );
    }
    if (end <= start) {
      throw new ReportServiceError(
        "periodEnd يجب أن يكون بعد periodStart",
        400,
        "INVALID_REPORT_PERIOD",
        { reason: "END_BEFORE_START" },
      );
    }
    const maxMs = MAX_REPORT_PERIOD_DAYS * 24 * 60 * 60 * 1000;
    if (end - start > maxMs) {
      throw new ReportServiceError(
        `مدة الفترة لا تتجاوز ${MAX_REPORT_PERIOD_DAYS} يومًا`,
        400,
        "INVALID_REPORT_PERIOD",
        { reason: "PERIOD_TOO_LONG", maxDays: MAX_REPORT_PERIOD_DAYS },
      );
    }
    const oldest = this.now().getTime() - MAX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
    if (start < oldest) {
      throw new ReportServiceError(
        `لا يمكن الرجوع أكتر من ${MAX_LOOKBACK_DAYS} يومًا للخلف`,
        400,
        "INVALID_REPORT_PERIOD",
        {
          reason: "TOO_OLD",
          maxLookbackDays: MAX_LOOKBACK_DAYS,
        },
      );
    }
  }

  /**
   * Marks stale GENERATING reports (older than the configured threshold)
   * as FAILED so a previous process crash cannot leave a report stuck.
   */
  private async recoverStaleGeneratingReports(
    organizationId: string,
  ): Promise<void> {
    try {
      const cutoff = new Date(this.now().getTime() - this.staleGeneratingMs);
      const result = await this.fastify.prisma.report.updateMany({
        where: {
          organizationId,
          status: "GENERATING",
          updatedAt: { lt: cutoff },
        },
        data: {
          status: "FAILED",
          errorMessage: "انتهت مهلة توليد التقرير قبل اكتماله",
        },
      });
      if (result.count > 0) {
        this.fastify.log.warn(
          { organizationId, count: result.count },
          "recovered stale GENERATING reports",
        );
      }
    } catch (err) {
      this.fastify.log.warn(
        { err, organizationId },
        "stale report recovery failed",
      );
    }
  }

  // ================================================================
  // createReport — يرجع فورًا + توليد بالخلفية
  // ================================================================

  async createReport(
    organizationId: string,
    input: CreateReportInput,
    actor: ReportActor,
  ): Promise<Report> {
    const prisma = this.fastify.prisma;

    // 1) الصلاحية (من الطلب المصادَق — وليس من الجسم)
    this.assertPermission(actor, "reports:create");

    // 2) نوع التقرير واللغة
    const reportType = resolveReportPromptType(
      (input as { type: unknown }).type,
    );
    if (!reportType) {
      throw new ReportServiceError(
        "نوع التقرير غير مدعوم",
        400,
        "UNSUPPORTED_REPORT_TYPE",
      );
    }
    const language = (input.language ?? "en") as ReportLanguage;
    if (!isSupportedPromptLanguage(language)) {
      throw new ReportServiceError(
        "لغة التقرير غير مدعومة",
        400,
        "UNSUPPORTED_LANGUAGE",
      );
    }
    const includeBehavior = input.includeBehavior === true;

    // 3) الفترة
    this.assertValidPeriod(input.periodStart, input.periodEnd);

    // 4) التحقق من السيرفر لو محدد
    let domain: string | null = null;
    if (input.serverId) {
      const server = await prisma.server.findFirst({
        where: { id: input.serverId, organizationId },
        select: { id: true, domain: true },
      });
      if (!server) {
        throw new ReportServiceError(
          "السيرفر غير موجود ضمن حسابك",
          404,
          "SERVER_NOT_FOUND",
        );
      }
      domain = server.domain;
    }

    if (input.securityEventId) {
      const ev = await prisma.securityEvent.findFirst({
        where: { id: input.securityEventId, organizationId },
        select: { id: true },
      });
      if (!ev) {
        throw new ReportServiceError(
          "الحدث الأمني غير موجود",
          404,
          "SECURITY_EVENT_NOT_FOUND",
        );
      }
    }

    // 5) صلاحية السلوك (إن طُلبت بيانات السلوك)
    //    - الصلاحية تُفحص هنا قبل إنشاء التقرير (403 قياسي).
    //    - حالة تفعيل التتبع تُحدَّد من السياسة داخل context builder
    //      (DISABLED) ولا تمنع إنشاء التقرير.
    if (includeBehavior) {
      this.assertPermission(actor, "behavior:view");
    }

    // 6) استرجاع أي تقارير عالقة من تشغيل سابق (أفضل جهد)
    await this.recoverStaleGeneratingReports(organizationId);

    // 7) حد التزامن لكل مؤسسة
    const slot = this.concurrency.tryAcquire(organizationId);
    if (!slot) {
      throw new ReportServiceError(
        "عدد التقارير قيد التوليد وصل الحد الأقصى لهذه المؤسسة",
        429,
        "REPORT_CONCURRENCY_LIMIT",
        { retryAfterSec: this.concurrencyRetryAfterSec },
      );
    }

    // 7b) تصنيف الفاتورة: أول 4 تقارير يدوية شهريًا مجانية، وما بعدها مدفوع
    //     من الميزانية الشهرية المشتركة (UTC calendar month).
    const now = this.now();
    const period = aiMonthPeriodKey(now);
    let billing: ReportBillingContext;
    try {
      const freeSlot = await claimFreeManualReportSlot(this.aiStore(), {
        organizationId,
        period,
        now,
      });
      if (freeSlot.granted) {
        billing = {
          classification: "FREE_MANUAL",
          period,
          freeSlotClaimed: true,
        };
      } else {
        // Pre-check the shared allowance synchronously so an obviously
        // unaffordable paid report is rejected before creating any row.
        const knowledgeTokens = await estimateKnowledgeInputTokens(this.env);
        const requiredUsd = computeMaxReservationUsd(
          {
            knowledgeTokens,
            dynamicTextChars: 0,
            maxOutputTokens: REPORT_MAX_OUTPUT_TOKENS,
          },
          this.aiUsageConfig,
        );
        const snapshot = await getAiMonthlyUsageSnapshot(this.aiStore(), {
          organizationId,
          period,
          now,
          config: this.aiUsageConfig,
        });
        if (snapshot.remainingUsd.lessThan(requiredUsd)) {
          throw new ReportServiceError(
            "الميزانية الشهرية المتاحة للذكاء الاصطناعي غير كافية لتوليد هذا التقرير.",
            429,
            AI_MONTHLY_BUDGET_EXCEEDED,
            {
              period,
              effectiveBudgetUsd: decimalToNumber(snapshot.effectiveBudgetUsd),
              remainingUsd: decimalToNumber(snapshot.remainingUsd),
              requiredUsd: decimalToNumber(requiredUsd),
            },
          );
        }
        billing = {
          classification: "BILLABLE_MANUAL",
          period,
          freeSlotClaimed: false,
        };
      }
    } catch (err) {
      slot.release();
      throw err;
    }

    // 8) إنشاء التقرير PENDING
    const title =
      input.title?.trim() ||
      defaultTitle(reportType, input.periodStart, input.periodEnd, domain);

    let report: Report;
    try {
      report = await prisma.report.create({
        data: {
          organizationId,
          title,
          type: reportType,
          status: "PENDING",
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          serverId: input.serverId ?? null,
          securityEventId: input.securityEventId ?? null,
          language,
          includesBehaviorData: false,
          source: "MANUAL",
        },
      });
    } catch (err) {
      slot.release();
      if (billing.freeSlotClaimed) {
        try {
          await releaseFreeManualReportSlot(this.aiStore(), {
            organizationId,
            period: billing.period,
          });
        } catch (releaseErr) {
          this.fastify.log.warn(
            { err: releaseErr, organizationId, reportId: null },
            "free manual report slot release failed",
          );
        }
      }
      throw err;
    }

    this.emitReportStatus({
      id: report.id,
      organizationId,
      title: report.title,
      type: report.type,
      status: report.status,
      serverId: report.serverId,
      errorMessage: null,
      action: "created",
      updatedAt: report.updatedAt.toISOString(),
    });

    // خلفية — مش بنستنى
    const task = this.generateAsync(report, organizationId, input, {
      actor,
      reportType,
      language,
      includeBehavior,
      slot,
      billing,
    }).catch((err) => {
      this.fastify.log.error(
        { err, reportId: report.id },
        "generateAsync unhandled",
      );
      slot.release();
    });
    this.trackPending(task);

    return report;
  }

  // ================================================================
  // runWeeklyReportForOrganization — automatic weekly report job
  // ================================================================
  // Idempotent per (organizationId, source=WEEKLY_AUTOMATIC, reportingPeriodKey).
  // - READY exists -> skip
  // - PENDING/GENERATING fresh -> skip (another instance/in-flight)
  // - stale PENDING/GENERATING or retryable FAILED -> retry the SAME row
  // - otherwise create the row; the DB unique constraint prevents duplicates
  //   across instances.
  // Weekly reports are always customer-free (no USD debit, no manual slot),
  // but their real provider cost is recorded via AiUsageRecord.
  // ================================================================

  async runWeeklyReportForOrganization(
    organizationId: string,
    options: WeeklyReportRunOptions,
  ): Promise<WeeklyReportRunResult> {
    const prisma = this.fastify.prisma;
    const now = options.now ?? this.now();
    const base = { organizationId, periodKey: options.periodKey };

    const slot = this.concurrency.tryAcquire(organizationId);
    if (!slot) {
      return { ...base, outcome: "SKIPPED", reason: "CONCURRENCY_LIMIT" };
    }

    let releaseSlotManually = true;
    try {
      const existing = await prisma.report.findFirst({
        where: {
          organizationId,
          source: "WEEKLY_AUTOMATIC",
          reportingPeriodKey: options.periodKey,
        },
      });

      let report: Report;
      let attempt = 1;

      if (existing) {
        const meta =
          existing.metadata && typeof existing.metadata === "object"
            ? (existing.metadata as Record<string, any>)
            : null;
        const weeklyMeta = meta?.weekly;
        const prevAttempt =
          typeof weeklyMeta?.attempt === "number" ? weeklyMeta.attempt : 0;

        if (existing.status === "READY") {
          return {
            ...base,
            outcome: "SKIPPED",
            reason: "ALREADY_READY",
            reportId: existing.id,
            status: existing.status,
          };
        }

        if (existing.status === "PENDING" || existing.status === "GENERATING") {
          const ageMs = now.getTime() - existing.updatedAt.getTime();
          if (ageMs < this.staleGeneratingMs) {
            return {
              ...base,
              outcome: "SKIPPED",
              reason: "IN_PROGRESS",
              reportId: existing.id,
              status: existing.status,
            };
          }
          attempt = prevAttempt + 1;
          if (attempt > WEEKLY_REPORT_MAX_ATTEMPTS) {
            return {
              ...base,
              outcome: "SKIPPED",
              reason: "MAX_ATTEMPTS",
              reportId: existing.id,
              status: existing.status,
            };
          }
          report = await prisma.report.update({
            where: { id: existing.id },
            data: { status: "PENDING", errorMessage: null },
          });
        } else {
          // FAILED
          const errMeta = meta?.error;
          const retryable = errMeta?.retryable !== false;
          attempt = prevAttempt + 1;
          if (!retryable || attempt > WEEKLY_REPORT_MAX_ATTEMPTS) {
            return {
              ...base,
              outcome: "SKIPPED",
              reason: retryable ? "MAX_ATTEMPTS" : "NOT_RETRYABLE",
              reportId: existing.id,
              status: existing.status,
              errorCode:
                typeof errMeta?.code === "string" ? errMeta.code : null,
            };
          }
          report = await prisma.report.update({
            where: { id: existing.id },
            data: { status: "PENDING", errorMessage: null },
          });
        }
      } else {
        try {
          report = await prisma.report.create({
            data: {
              organizationId,
              title: `Weekly Security Report (${options.periodStart
                .toISOString()
                .slice(0, 10)} → ${options.periodEnd
                .toISOString()
                .slice(0, 10)})`,
              type: "PERIODIC",
              status: "PENDING",
              periodStart: options.periodStart,
              periodEnd: options.periodEnd,
              serverId: null,
              securityEventId: null,
              language: "en",
              includesBehaviorData: false,
              source: "WEEKLY_AUTOMATIC",
              reportingPeriodKey: options.periodKey,
            },
          });
        } catch (err) {
          if (isPrismaError(err, "P2002")) {
            return { ...base, outcome: "SKIPPED", reason: "DUPLICATE_PERIOD" };
          }
          throw err;
        }
        this.emitReportStatus({
          id: report.id,
          organizationId,
          title: report.title,
          type: report.type,
          status: report.status,
          serverId: report.serverId,
          errorMessage: null,
          action: "created",
          updatedAt: report.updatedAt.toISOString(),
        });
      }

      // Internal system actor: allowed to include behavior insights only when
      // tracking is enabled and data is sufficient (context builder enforces).
      const actor: ReportActor = {
        userId: "system:weekly-report",
        role: "OWNER",
        permissions: ["reports:create", "reports:view", "behavior:view"],
      };
      const input = {
        type: "PERIODIC",
        periodStart: options.periodStart,
        periodEnd: options.periodEnd,
        language: "en",
        includeBehavior: true,
        serverId: null,
        securityEventId: null,
      } as unknown as CreateReportInput;

      releaseSlotManually = false;
      await this.generateAsync(report, organizationId, input, {
        actor,
        reportType: "PERIODIC",
        language: "en",
        includeBehavior: true,
        slot,
        billing: {
          classification: "WEEKLY_FREE",
          period: aiMonthPeriodKey(now),
          freeSlotClaimed: false,
        },
        weekly: { periodKey: options.periodKey, attempt },
      });

      const finalRow = await prisma.report.findUnique({
        where: { id: report.id },
        select: { status: true, metadata: true },
      });
      const finalStatus: ReportStatus = finalRow?.status ?? "FAILED";
      const finalMeta =
        finalRow?.metadata && typeof finalRow.metadata === "object"
          ? (finalRow.metadata as Record<string, any>)
          : null;
      const errorCode =
        typeof finalMeta?.error?.code === "string"
          ? finalMeta.error.code
          : null;

      return {
        ...base,
        outcome: finalStatus === "READY" ? "GENERATED" : "FAILED",
        reportId: report.id,
        status: finalStatus,
        errorCode,
      };
    } finally {
      if (releaseSlotManually) slot.release();
    }
  }

  // ================================================================
  // generateAsync — خط توليد التقرير الكامل
  // ================================================================

  private async generateAsync(
    report: Report,
    organizationId: string,
    input: CreateReportInput,
    options: {
      actor: ReportActor;
      reportType: ReportType;
      language: ReportLanguage;
      includeBehavior: boolean;
      slot: ReportConcurrencyLease;
      billing: ReportBillingContext;
      weekly?: ReportWeeklyContext;
    },
  ): Promise<void> {
    const prisma = this.fastify.prisma;
    const startedAt = Date.now();
    let stage = "INIT";
    let rendered: RenderedReportPrompt | null = null;
    let knowledgeVersion: string | null = null;
    let context: ReportContext | null = null;
    let budgetReservationId: string | null = null;
    let providerCalled = false;

    try {
      // 1) PENDING → GENERATING
      const generating = await prisma.report.update({
        where: { id: report.id },
        data: { status: "GENERATING", errorMessage: null },
      });
      this.emitReportStatus({
        id: generating.id,
        organizationId,
        title: generating.title,
        type: generating.type,
        status: "GENERATING",
        serverId: generating.serverId,
        errorMessage: null,
        action: "status_changed",
        updatedAt: generating.updatedAt.toISOString(),
      });

      // 2) إصدار المعرفة (محلي — بدون استدعاء Gemini)
      stage = "KNOWLEDGE";
      knowledgeVersion = await this.gemini.getKnowledgeVersion();

      // 3) السياق المجمّع (org-scoped + permission-aware)
      stage = "CONTEXT";
      context = await buildReportContext(prisma, {
        organizationId,
        actor: options.actor,
        reportType: options.reportType,
        language: options.language,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        serverId: input.serverId ?? null,
        securityEventId: input.securityEventId ?? null,
        includeBehavior: options.includeBehavior,
        knowledgeVersion,
        generatedAt: this.now(),
      });

      // 4) قالب الإصدار المناسب
      stage = "PROMPT";
      rendered = renderReportPrompt({
        reportType: options.reportType,
        language: options.language,
        context,
        title: report.title,
      });

      // 5) قاعدة كفاية البيانات
      stage = "SUFFICIENCY";
      const sufficiency = evaluateReportSufficiency(context);
      const includesBehaviorData =
        context.behavior.state === "AVAILABLE" &&
        context.behavior.metrics !== null;

      if (!sufficiency.sufficient) {
        const deterministic = buildInsufficientDataReport(
          context,
          sufficiency,
          report.title,
        );
        const metadata = {
          schemaVersion: REPORT_METADATA_SCHEMA_VERSION,
          generatedBy: "DETERMINISTIC",
          source: report.source,
          billing: {
            classification: options.billing.classification,
            period: options.billing.period,
            customerBillable:
              options.billing.classification === "BILLABLE_MANUAL",
            customerChargeUsd: 0,
          },
          ...(options.weekly
            ? {
                weekly: {
                  periodKey: options.weekly.periodKey,
                  attempt: options.weekly.attempt,
                },
              }
            : {}),
          reportType: context.report.type,
          semanticType: rendered.semanticType,
          templateId: rendered.templateId,
          templateVersion: rendered.templateVersion,
          promptVersion: rendered.promptVersion,
          knowledgeBaseVersion: knowledgeVersion,
          contextSchemaVersion: context.schemaVersion,
          contextEstimatedTokens: context.budget.estimatedTokens,
          contextMaxTokens: context.budget.maxTokens,
          contextWithinBudget: context.budget.withinBudget,
          behaviorState: context.behavior.state,
          includesBehaviorData: false,
          sufficiency: { ...sufficiency },
          usage: {
            available: false,
            source: "NOT_CALLED",
            promptTokens: 0,
            candidatesTokens: 0,
            totalTokens: 0,
            cachedContentTokens: null,
            cachedTokensUsed: null,
            thoughtsTokens: null,
            toolUsePromptTokens: null,
          },
          cacheMode: null,
          finishReason: null,
          durationMs: Date.now() - startedAt,
        } as Prisma.InputJsonValue;

        stage = "PERSIST";
        const updated = await this.persistReady(report.id, {
          content: deterministic.content,
          summary: deterministic.summary,
          tokensUsed: 0,
          modelUsed: null,
          eventCount: context.securityEvents.totalEvents,
          blockedCount: context.securityEvents.byDecision.BLOCK,
          language: options.language,
          promptVersion: rendered.promptVersion,
          knowledgeBaseVersion: knowledgeVersion,
          includesBehaviorData: false,
          metadata,
        });
        await this.afterReady(updated, organizationId);
        return;
      }

      // 6a) Billable manual report: reserve a bounded maximum cost from the
      // shared monthly USD allowance BEFORE calling the provider.
      if (options.billing.classification === "BILLABLE_MANUAL") {
        stage = "BUDGET";
        const knowledgeTokens = await estimateKnowledgeInputTokens(this.env);
        const dynamicChars =
          rendered.instructions.length + (JSON.stringify(context)?.length ?? 0);
        const reserveAmountUsd = computeMaxReservationUsd(
          {
            knowledgeTokens,
            dynamicTextChars: dynamicChars,
            maxOutputTokens: REPORT_MAX_OUTPUT_TOKENS,
          },
          this.aiUsageConfig,
        );
        const reservation = await reserveAiBudget(this.aiStore(), {
          organizationId,
          userId: options.actor.userId,
          sourceModule: "reports",
          operation: "MANUAL_REPORT",
          sourceRecordId: report.id,
          reserveAmountUsd,
          now: this.now(),
          config: this.aiUsageConfig,
        });
        if (!reservation.ok) {
          throw new ReportGenerationFailure(
            AI_MONTHLY_BUDGET_EXCEEDED,
            "الميزانية الشهرية المتاحة للذكاء الاصطناعي غير كافية لتوليد هذا التقرير.",
            false,
            {
              period: reservation.period,
              effectiveBudgetUsd: decimalToNumber(
                reservation.effectiveBudgetUsd,
              ),
              remainingUsd: decimalToNumber(reservation.remainingUsd),
              requiredUsd: decimalToNumber(reservation.requiredUsd),
            },
          );
        }
        budgetReservationId = reservation.reservationId;
      }

      // 6) استدعاء Gemini (مع مهلة محدودة على مستوى الخدمة)
      stage = "GEMINI";
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.generationTimeoutMs);
      timer.unref?.();

      let ai: GeminiGenerateResult & { summary: string | null };
      try {
        providerCalled = true;
        ai = await this.gemini.generateReportFromContext(
          { instructions: rendered.instructions, context },
          { logger: this.fastify.log, signal: controller.signal },
        );
      } catch (err) {
        if (timedOut) {
          throw new ReportGenerationFailure(
            "REPORT_TIMEOUT",
            "انتهت مهلة توليد التقرير",
            true,
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
      if (timedOut) {
        throw new ReportGenerationFailure(
          "REPORT_TIMEOUT",
          "انتهت مهلة توليد التقرير",
          true,
        );
      }

      // 7) التحقق من البنية (Gemini client يتحقق بـ Zod؛ تحقق دفاعي إضافي)
      stage = "VALIDATION";
      const content = typeof ai.text === "string" ? ai.text.trim() : "";
      const summary = typeof ai.summary === "string" ? ai.summary.trim() : "";
      if (!content || !summary || summary.length > 500) {
        throw new ReportGenerationFailure(
          "INVALID_REPORT_OUTPUT",
          "رد Gemini لا يطابق بنية التقرير المطلوبة",
          false,
        );
      }

      // 8) التحقق من الإسناد إلى السياق
      stage = "GROUNDING";
      const grounding = validateReportGrounding(
        content,
        summary,
        context,
        report.title,
      );
      if (!grounding.ok) {
        throw new ReportGenerationFailure(
          "GROUNDING_VALIDATION_FAILED",
          "محتوى التقرير يحتوي قيمًا غير موجودة في السياق",
          false,
          { violations: grounding.violations },
        );
      }

      // 9) الحفظ READY
      stage = "PERSIST";
      const metadata = {
        schemaVersion: REPORT_METADATA_SCHEMA_VERSION,
        generatedBy: "GEMINI",
        source: report.source,
        billing: {
          classification: options.billing.classification,
          period: options.billing.period,
          customerBillable:
            options.billing.classification === "BILLABLE_MANUAL",
        },
        ...(options.weekly
          ? {
              weekly: {
                periodKey: options.weekly.periodKey,
                attempt: options.weekly.attempt,
              },
            }
          : {}),
        reportType: context.report.type,
        semanticType: rendered.semanticType,
        templateId: rendered.templateId,
        templateVersion: rendered.templateVersion,
        promptVersion: rendered.promptVersion,
        knowledgeBaseVersion: knowledgeVersion,
        contextSchemaVersion: context.schemaVersion,
        contextEstimatedTokens: context.budget.estimatedTokens,
        contextMaxTokens: context.budget.maxTokens,
        contextWithinBudget: context.budget.withinBudget,
        behaviorState: context.behavior.state,
        includesBehaviorData,
        sufficiency: { ...sufficiency },
        usage: {
          available: ai.usageAvailable === true,
          promptTokens: ai.promptTokens ?? null,
          candidatesTokens: ai.candidatesTokens ?? null,
          totalTokens: ai.tokensUsed ?? null,
          cachedContentTokens: ai.cachedContentTokens ?? null,
          cachedTokensUsed: ai.cachedTokensUsed ?? null,
          thoughtsTokens: ai.thoughtsTokens ?? null,
          toolUsePromptTokens: ai.toolUsePromptTokens ?? null,
        },
        cacheMode: ai.cacheMode ?? null,
        finishReason: ai.finishReason ?? null,
        grounding: {
          checked: true,
          checkedNumbers: grounding.checkedNumbers,
          violations: 0,
        },
        durationMs: Date.now() - startedAt,
        dataQuality: {
          partial: context.dataQuality.partial,
          truncatedSections: context.dataQuality.truncatedSections,
        },
      } as Prisma.InputJsonValue;

      const updated = await this.persistReady(report.id, {
        content,
        summary,
        tokensUsed: ai.tokensUsed ?? null,
        modelUsed: ai.model,
        eventCount: context.securityEvents.totalEvents,
        blockedCount: context.securityEvents.byDecision.BLOCK,
        language: options.language,
        promptVersion: rendered.promptVersion,
        knowledgeBaseVersion: knowledgeVersion,
        includesBehaviorData,
        metadata,
      });
      // Charge/settle (billable) or record provider cost (free) only after
      // the report is safely persisted READY.
      await this.recordReportUsage({
        report,
        organizationId,
        userId: options.actor.userId,
        billing: options.billing,
        ai,
        budgetReservationId,
      });
      await this.afterReady(updated, organizationId);
    } catch (err) {
      const failureForRelease = this.classifyGenerationError(err);
      if (budgetReservationId) {
        try {
          await releaseAiReservation(this.aiStore(), {
            reservationId: budgetReservationId,
            status: "FAILED",
            errorCode: failureForRelease.code,
            now: this.now(),
          });
        } catch (releaseErr) {
          this.fastify.log.error(
            { err: releaseErr, reservationId: budgetReservationId },
            "report budget reservation release failed",
          );
        }
      }
      // Free operations (weekly / free manual) still record failed provider
      // calls so every real provider operation has an accounting record.
      if (
        providerCalled &&
        options.billing.classification !== "BILLABLE_MANUAL"
      ) {
        try {
          await recordFreeAiUsage(this.aiStore(), {
            organizationId,
            userId: options.actor.userId,
            sourceModule: "reports",
            operation:
              options.billing.classification === "WEEKLY_FREE"
                ? "WEEKLY_REPORT"
                : "MANUAL_REPORT",
            sourceRecordId: report.id,
            status: "FAILED",
            errorCode: failureForRelease.code,
            usage: null,
            now: this.now(),
            config: this.aiUsageConfig,
          });
        } catch (accountingErr) {
          this.fastify.log.error(
            { err: accountingErr, reportId: report.id },
            "Report failure accounting failed",
          );
        }
      }
      await this.handleGenerationFailure(report, organizationId, err, {
        stage,
        language: options.language,
        promptVersion: rendered?.promptVersion ?? null,
        knowledgeVersion,
        includesBehaviorData:
          context?.behavior.state === "AVAILABLE" &&
          context.behavior.metrics !== null,
        billing: options.billing,
        weekly: options.weekly,
      });
    } finally {
      options.slot.release();
    }
  }

  private aiStore(): AiUsageStore {
    return this.fastify.prisma as unknown as AiUsageStore;
  }

  /**
   * Records accounting for a completed provider call:
   * - Billable manual report: settles the reservation with actual usage.
   * - Free manual / weekly report: records real provider cost with zero
   *   customer charge (never touches the shared allowance).
   * Accounting failures are logged and never fail the report itself.
   */
  private async recordReportUsage(args: {
    report: Report;
    organizationId: string;
    userId: string;
    billing: ReportBillingContext;
    ai: GeminiGenerateResult;
    budgetReservationId: string | null;
  }): Promise<void> {
    const usage = {
      usageAvailable: args.ai.usageAvailable === true,
      promptTokens: args.ai.promptTokens ?? null,
      candidatesTokens: args.ai.candidatesTokens ?? null,
      totalTokens: args.ai.tokensUsed ?? null,
      cachedContentTokens: args.ai.cachedContentTokens ?? null,
      thoughtsTokens: args.ai.thoughtsTokens ?? null,
    };
    try {
      if (args.billing.classification === "BILLABLE_MANUAL") {
        if (!args.budgetReservationId) return;
        const settled = await settleAiReservation(this.aiStore(), {
          reservationId: args.budgetReservationId,
          usage,
          model: args.ai.model ?? null,
          finishReason: args.ai.finishReason ?? null,
          sourceRecordId: args.report.id,
          now: this.now(),
          config: this.aiUsageConfig,
        });
        this.fastify.log.info(
          {
            event: "report.usage.settled",
            reportId: args.report.id,
            organizationId: args.organizationId,
            status: settled.status,
            costUnknown: settled.costUnknown,
            providerCostUsd: settled.providerCostUsd?.toString() ?? null,
            customerChargeUsd: settled.customerChargeUsd.toString(),
            period: settled.period,
          },
          "Report usage settled",
        );
        return;
      }

      const operation =
        args.billing.classification === "WEEKLY_FREE"
          ? "WEEKLY_REPORT"
          : "MANUAL_REPORT";
      const recorded = await recordFreeAiUsage(this.aiStore(), {
        organizationId: args.organizationId,
        userId: args.userId,
        sourceModule: "reports",
        operation,
        sourceRecordId: args.report.id,
        usage,
        model: args.ai.model ?? null,
        finishReason: args.ai.finishReason ?? null,
        now: this.now(),
        config: this.aiUsageConfig,
      });
      this.fastify.log.info(
        {
          event: "report.usage.recorded",
          reportId: args.report.id,
          organizationId: args.organizationId,
          operation,
          status: recorded.status,
          costUnknown: recorded.costUnknown,
          providerCostUsd: recorded.providerCostUsd?.toString() ?? null,
          period: recorded.period,
        },
        "Report usage recorded",
      );
    } catch (err) {
      this.fastify.log.error(
        { err, reportId: args.report.id },
        "Report usage accounting failed",
      );
    }
  }

  private async persistReady(
    reportId: string,
    data: {
      content: string;
      summary: string;
      tokensUsed: number | null;
      modelUsed: string | null;
      eventCount: number;
      blockedCount: number;
      language: ReportLanguage;
      promptVersion: string;
      knowledgeBaseVersion: string | null;
      includesBehaviorData: boolean;
      metadata: Prisma.InputJsonValue;
    },
  ): Promise<Report> {
    try {
      return await this.fastify.prisma.report.update({
        where: { id: reportId },
        data: {
          status: "READY",
          content: data.content,
          summary: data.summary,
          tokensUsed: data.tokensUsed,
          modelUsed: data.modelUsed,
          eventCount: data.eventCount,
          blockedCount: data.blockedCount,
          errorMessage: null,
          language: data.language,
          promptVersion: data.promptVersion,
          knowledgeBaseVersion: data.knowledgeBaseVersion,
          includesBehaviorData: data.includesBehaviorData,
          metadata: data.metadata,
        },
      });
    } catch (err) {
      this.fastify.log.error(
        { err, reportId },
        "report persistence failed",
      );
      throw new ReportGenerationFailure(
        "DATABASE_ERROR",
        "تعذر حفظ نتيجة التقرير",
        false,
      );
    }
  }

  private async afterReady(report: Report, organizationId: string): Promise<void> {
    try {
      await this.notifications().create({
        organizationId,
        type: "SYSTEM",
        title: "التقرير جاهز",
        message: `التقرير «${report.title}» أصبح جاهزًا للعرض.`,
        severity: 1,
        metadata: { reportId: report.id, type: report.type },
      });
    } catch (err) {
      // التقرير محفوظ بالفعل READY — فشل الإشعار لا يجب أن يحوّله لـ FAILED
      this.fastify.log.warn(
        { err, reportId: report.id },
        "report ready notification failed",
      );
    }

    this.emitReportStatus({
      id: report.id,
      organizationId,
      title: report.title,
      type: report.type,
      status: report.status,
      serverId: report.serverId,
      errorMessage: null,
      action: "status_changed",
      updatedAt: report.updatedAt.toISOString(),
    });
  }

  private classifyGenerationError(error: unknown): ReportGenerationFailureInfo {
    if (error instanceof ReportGenerationFailure) {
      return {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    if (error instanceof GeminiClientError) {
      const retryable =
        error.code === "RATE_LIMITED" ||
        error.code === "SERVICE_UNAVAILABLE" ||
        error.code === "TIMEOUT" ||
        error.code === "NETWORK";
      return {
        code: error.code,
        message: error.message,
        retryable,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    if (error instanceof ReportContextError) {
      return { code: error.code, message: error.message, retryable: false };
    }
    if (error instanceof ReportPromptError) {
      return { code: error.code, message: error.message, retryable: false };
    }
    return {
      code: "GENERATION_FAILED",
      message: "فشل توليد التقرير",
      retryable: false,
    };
  }

  private async handleGenerationFailure(
    report: Report,
    organizationId: string,
    error: unknown,
    info: {
      stage: string;
      language: ReportLanguage;
      promptVersion: string | null;
      knowledgeVersion: string | null;
      includesBehaviorData: boolean;
      billing?: ReportBillingContext;
      weekly?: ReportWeeklyContext;
    },
  ): Promise<void> {
    const failure = this.classifyGenerationError(error);
    this.fastify.log.error(
      {
        reportId: report.id,
        organizationId,
        stage: info.stage,
        code: failure.code,
        retryable: failure.retryable,
        errorName: error instanceof Error ? error.name : typeof error,
      },
      "report generation failed",
    );

    try {
      const metadata = {
        schemaVersion: REPORT_METADATA_SCHEMA_VERSION,
        generatedBy: "FAILED",
        source: report.source,
        ...(info.billing
          ? {
              billing: {
                classification: info.billing.classification,
                period: info.billing.period,
                customerBillable:
                  info.billing.classification === "BILLABLE_MANUAL",
                customerChargeUsd: 0,
              },
            }
          : {}),
        ...(info.weekly
          ? {
              weekly: {
                periodKey: info.weekly.periodKey,
                attempt: info.weekly.attempt,
              },
            }
          : {}),
        error: {
          code: failure.code,
          retryable: failure.retryable,
          stage: info.stage,
        },
        ...(failure.details !== undefined
          ? { errorDetails: failure.details }
          : {}),
        promptVersion: info.promptVersion,
        knowledgeBaseVersion: info.knowledgeVersion,
        language: info.language,
      } as Prisma.InputJsonValue;

      const failed = await this.fastify.prisma.report.update({
        where: { id: report.id },
        data: {
          status: "FAILED",
          errorMessage: failure.message.slice(0, 1000),
          language: info.language,
          ...(info.promptVersion ? { promptVersion: info.promptVersion } : {}),
          ...(info.knowledgeVersion
            ? { knowledgeBaseVersion: info.knowledgeVersion }
            : {}),
          includesBehaviorData: info.includesBehaviorData,
          metadata,
        },
      });

      this.emitReportStatus({
        id: failed.id,
        organizationId,
        title: failed.title,
        type: failed.type,
        status: "FAILED",
        serverId: failed.serverId,
        errorMessage: failed.errorMessage,
        action: "status_changed",
        updatedAt: failed.updatedAt.toISOString(),
      });

      // A failed manual report must not permanently consume a free slot.
      if (
        info.billing?.classification === "FREE_MANUAL" &&
        info.billing.freeSlotClaimed
      ) {
        try {
          await releaseFreeManualReportSlot(this.aiStore(), {
            organizationId,
            period: info.billing.period,
          });
        } catch (releaseErr) {
          this.fastify.log.warn(
            { err: releaseErr, reportId: report.id, organizationId },
            "free manual report slot release failed",
          );
        }
      }
    } catch (updateErr) {
      this.fastify.log.error(
        { updateErr, reportId: report.id },
        "failed to mark report FAILED",
      );
    }
  }

  // ================================================================
  // collectReportData — (Legacy) تصفية ذكية
  // ================================================================
  // ملاحظة: لم يعد مسار Step 89 يستخدم هذه الدالة (السياق الجديد
  // مجمّع في reports.context.ts). تُترك للتوافق مع أي مستدعٍ قديم.

  async collectReportData(
    organizationId: string,
    serverId: string | null | undefined,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<CollectedReportData> {
    const prisma = this.fastify.prisma;

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true },
    });

    const serverWhere: Prisma.ServerWhereInput = {
      organizationId,
      ...(serverId ? { id: serverId } : {}),
    };

    const servers = await prisma.server.findMany({
      where: serverWhere,
      select: {
        id: true,
        domain: true,
        status: true,
        mode: true,
        dnsVerified: true,
        originReachable: true,
        gatewayReachable: true,
        maxRequestsPerSecond: true,
        safeRequestsPerSecond: true,
        probeRecommendation: true,
      },
    });

    const serverMap = Object.fromEntries(servers.map((s) => [s.id, s.domain]));
    const serverIds = servers.map((s) => s.id);

    const eventBase: Prisma.SecurityEventWhereInput = {
      organizationId,
      createdAt: { gte: periodStart, lte: periodEnd },
      ...(serverId
        ? { serverId }
        : serverIds.length
          ? { serverId: { in: serverIds } }
          : { serverId: { in: [] } }),
    };

    // --- أحداث: BLOCK + CHALLENGE كامل ---
    const criticalEvents = await prisma.securityEvent.findMany({
      where: {
        ...eventBase,
        decision: { in: ["BLOCK", "CHALLENGE"] satisfies Decision[] },
      },
      orderBy: { createdAt: "desc" },
      take: REPORT_MAX_EVENTS,
      select: {
        decision: true,
        riskScore: true,
        path: true,
        method: true,
        countryCode: true,
        ipType: true,
        decidedAtStage: true,
        surgeDetected: true,
        pathSensitive: true,
        isChallenged: true,
        challengeType: true,
        challengePassed: true,
        reasonSummary: true,
        serverId: true,
        ipAddress: true,
        createdAt: true,
      },
    });

    // --- RATE_LIMIT: نجيب دفعة ونأخذ كل 5 ---
    const rateLimitRaw = await prisma.securityEvent.findMany({
      where: { ...eventBase, decision: "RATE_LIMIT" },
      orderBy: { createdAt: "desc" },
      take: Math.min(REPORT_MAX_EVENTS, 5000),
      select: {
        decision: true,
        riskScore: true,
        path: true,
        method: true,
        countryCode: true,
        ipType: true,
        decidedAtStage: true,
        surgeDetected: true,
        pathSensitive: true,
        isChallenged: true,
        challengeType: true,
        challengePassed: true,
        reasonSummary: true,
        serverId: true,
        ipAddress: true,
        createdAt: true,
      },
    });
    const rateLimitSampled = rateLimitRaw.filter((_, i) => i % 5 === 0);

    // --- ALLOW + surge فقط ---
    const allowSurge = await prisma.securityEvent.findMany({
      where: {
        ...eventBase,
        decision: "ALLOW",
        surgeDetected: true,
      },
      orderBy: { createdAt: "desc" },
      take: Math.min(1000, REPORT_MAX_EVENTS),
      select: {
        decision: true,
        riskScore: true,
        path: true,
        method: true,
        countryCode: true,
        ipType: true,
        decidedAtStage: true,
        surgeDetected: true,
        pathSensitive: true,
        isChallenged: true,
        challengeType: true,
        challengePassed: true,
        reasonSummary: true,
        serverId: true,
        ipAddress: true,
        createdAt: true,
      },
    });

    const mapEvent = (
      e: (typeof criticalEvents)[number],
    ): ReportEventForAi => ({
      decision: e.decision,
      riskScore: e.riskScore,
      path: e.path,
      method: e.method,
      countryCode: e.countryCode,
      ipType: e.ipType,
      decidedAtStage: e.decidedAtStage,
      surgeDetected: e.surgeDetected,
      pathSensitive: e.pathSensitive,
      isChallenged: e.isChallenged,
      challengeType: e.challengeType,
      challengePassed: e.challengePassed,
      reasonSummary: e.reasonSummary,
      serverName: serverMap[e.serverId] ?? "سيرفر محذوف",
      ipAddress: maskIp(e.ipAddress),
      createdAt: e.createdAt.toISOString(),
    });

    let events: ReportEventForAi[] = [
      ...criticalEvents.map(mapEvent),
      ...rateLimitSampled.map(mapEvent),
      ...allowSurge.map(mapEvent),
    ];

    if (events.length > REPORT_MAX_EVENTS) {
      events = events.slice(0, REPORT_MAX_EVENTS);
    }

    // --- سمعة ---
    const reputationsRaw = await prisma.reputationEntry.findMany({
      where: {
        organizationId,
        OR: [{ score: { gte: 5 } }, { banStatus: { not: "NONE" } }],
      },
      orderBy: [{ score: "desc" }, { lastSeenAt: "desc" }],
      take: REPORT_MAX_REPUTATIONS,
      select: {
        ipAddress: true,
        score: true,
        banStatus: true,
        bannedUntil: true,
        failedChecksCount: true,
        jsFailCount: true,
        advancedFailCount: true,
        isKnownBotnet: true,
        ipType: true,
        countryCode: true,
        totalRequests: true,
      },
    });

    const reputations: ReportReputationForAi[] = reputationsRaw.map((r) => ({
      ipAddress: maskIp(r.ipAddress),
      score: r.score,
      banStatus: r.banStatus,
      bannedUntil: r.bannedUntil?.toISOString() ?? null,
      failedChecksCount: r.failedChecksCount,
      jsFailCount: r.jsFailCount,
      advancedFailCount: r.advancedFailCount,
      isKnownBotnet: r.isKnownBotnet,
      ipType: r.ipType,
      countryCode: r.countryCode,
      totalRequests: r.totalRequests,
    }));

    // --- تحديات فاشلة ---
    const challengesRaw = await prisma.challengeLog.findMany({
      where: {
        organizationId,
        passed: false,
        createdAt: { gte: periodStart, lte: periodEnd },
        ...(serverId ? { serverId } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: REPORT_MAX_CHALLENGES,
      select: {
        challengeType: true,
        passed: true,
        durationMs: true,
        failureReason: true,
        serverId: true,
        createdAt: true,
      },
    });

    const challenges: ReportChallengeForAi[] = challengesRaw.map((c) => ({
      challengeType: c.challengeType,
      passed: c.passed,
      durationMs: c.durationMs,
      failureReason: c.failureReason,
      serverName: c.serverId ? (serverMap[c.serverId] ?? "سيرفر محذوف") : null,
      createdAt: c.createdAt.toISOString(),
    }));

    // --- محاكاة ---
    const simulationsRaw = await prisma.simulationRun.findMany({
      where: {
        organizationId,
        startedAt: { gte: periodStart, lte: periodEnd },
        ...(serverId ? { serverId } : {}),
      },
      orderBy: { startedAt: "desc" },
      take: REPORT_MAX_SIMULATIONS,
      select: {
        pattern: true,
        status: true,
        targetRps: true,
        totalSent: true,
        totalAllowed: true,
        totalRateLimited: true,
        totalChallenged: true,
        totalBlocked: true,
        serverId: true,
        startedAt: true,
        stoppedAt: true,
      },
    });

    const simulations: ReportSimulationForAi[] = simulationsRaw.map((s) => ({
      pattern: s.pattern,
      status: s.status,
      targetRps: s.targetRps,
      totalSent: s.totalSent,
      totalAllowed: s.totalAllowed,
      totalRateLimited: s.totalRateLimited,
      totalChallenged: s.totalChallenged,
      totalBlocked: s.totalBlocked,
      serverName: serverMap[s.serverId] ?? "سيرفر محذوف",
      startedAt: s.startedAt.toISOString(),
      stoppedAt: s.stoppedAt?.toISOString() ?? null,
    }));

    const serversForAi: ReportServerSummaryForAi[] = servers.map((s) => ({
      domain: s.domain,
      status: s.status,
      mode: s.mode,
      dnsVerified: s.dnsVerified,
      originReachable: s.originReachable,
      gatewayReachable: s.gatewayReachable,
      maxRequestsPerSecond: s.maxRequestsPerSecond,
      safeRequestsPerSecond: s.safeRequestsPerSecond,
      probeRecommendation: s.probeRecommendation,
    }));

    const blockedCount = criticalEvents.filter(
      (e) => e.decision === "BLOCK",
    ).length;
    const challengedCount = criticalEvents.filter(
      (e) => e.decision === "CHALLENGE",
    ).length;

    return {
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      organizationName: org?.name ?? "Organization",
      servers: serversForAi,
      events,
      reputations,
      challenges,
      simulations,
      stats: {
        totalEventsSampled: events.length,
        blockedCount,
        challengedCount,
        rateLimitedSampled: rateLimitSampled.length,
        allowSurgeCount: allowSurge.length,
        highRiskReputations: reputations.length,
        failedChallenges: challenges.length,
      },
    };
  }

  // ================================================================
  // getReports
  // ================================================================

  async getReports(
    organizationId: string,
    query: ListReportsQuery,
  ): Promise<ListReportsResult> {
    const prisma = this.fastify.prisma;
    const where: Prisma.ReportWhereInput = { organizationId };

    if (query.status) where.status = query.status;
    if (query.type) where.type = query.type;
    if (query.serverId) where.serverId = query.serverId;

    if (query.startDate || query.endDate) {
      where.createdAt = {
        ...(query.startDate && { gte: query.startDate }),
        ...(query.endDate && { lte: query.endDate }),
      };
    }

    const skip = (query.page - 1) * query.limit;

    const [reports, total, grouped] = await Promise.all([
      prisma.report.findMany({
        where,
        skip,
        take: query.limit,
        orderBy: {
          [query.sortBy]: query.sortOrder,
        } as Prisma.ReportOrderByWithRelationInput,
        // القائمة: من غير content الثقيل
        select: {
          id: true,
          title: true,
          type: true,
          status: true,
          source: true,
          reportingPeriodKey: true,
          periodStart: true,
          periodEnd: true,
          summary: true,
          errorMessage: true,
          eventCount: true,
          blockedCount: true,
          tokensUsed: true,
          modelUsed: true,
          serverId: true,
          securityEventId: true,
          organizationId: true,
          createdAt: true,
          updatedAt: true,
          content: false,
          metadata: false,
        },
      }),
      prisma.report.count({ where }),
      prisma.report.groupBy({
        by: ["status"],
        where: { organizationId },
        _count: { _all: true },
      }),
    ]);

    const summary: Partial<Record<ReportStatus, number>> = {};
    for (const row of grouped) {
      summary[row.status] = row._count._all;
    }

    const totalPages = Math.ceil(total / query.limit) || 1;

    // findMany مع select بيرجع نوع ضيق — نرجّع كـ Report[] للواجهة
    return {
      reports: reports as unknown as Report[],
      pagination: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages,
        hasNextPage: query.page < totalPages,
        hasPreviousPage: query.page > 1,
      },
      summary,
    };
  }

  // ================================================================
  // getReportById
  // ================================================================

  async getReportById(
    organizationId: string,
    reportId: string,
  ): Promise<Report> {
    const report = await this.fastify.prisma.report.findFirst({
      where: { id: reportId, organizationId },
    });
    if (!report) throw reportNotFound();
    return report;
  }

  // ================================================================
  // deleteReport
  // ================================================================

  async deleteReport(
    organizationId: string,
    reportId: string,
  ): Promise<{ id: string }> {
    const existing = await this.fastify.prisma.report.findFirst({
      where: { id: reportId, organizationId },
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        serverId: true,
      },
    });
    if (!existing) throw reportNotFound();

    try {
      await this.fastify.prisma.report.delete({ where: { id: reportId } });
    } catch (error) {
      if (isPrismaError(error, "P2025")) throw reportNotFound();
      throw error;
    }

    this.emitReportStatus({
      id: existing.id,
      organizationId,
      title: existing.title,
      type: existing.type,
      status: existing.status,
      serverId: existing.serverId,
      errorMessage: null,
      action: "deleted",
      updatedAt: new Date().toISOString(),
    });

    return { id: reportId };
  }

  // ================================================================
  // chat — report-specific when reportId is provided
  // ================================================================

  async chat(
    organizationId: string,
    input: ChatInput,
    actor: ReportActor,
  ): Promise<ChatResult> {
    this.assertPermission(actor, "reports:view");

    let systemContext: string | undefined;
    let scopedServerId: string | null | undefined = input.serverId;

    if (input.reportId) {
      const report = await this.fastify.prisma.report.findFirst({
        where: { id: input.reportId, organizationId },
        select: {
          id: true,
          title: true,
          type: true,
          status: true,
          summary: true,
          content: true,
          periodStart: true,
          periodEnd: true,
          serverId: true,
          language: true,
        },
      });
      if (!report) throw reportNotFound();
      if (
        report.status !== "READY" ||
        typeof report.content !== "string" ||
        !report.content.trim()
      ) {
        throw new ReportServiceError(
          "التقرير غير جاهز بعد",
          409,
          "REPORT_NOT_READY",
          { status: report.status },
        );
      }

      if (!scopedServerId && report.serverId) {
        scopedServerId = report.serverId;
      }

      const reportContext = [
        "--- REPORT SOURCE CONTEXT (authoritative; answer only from this report and the supplied organization data; never invent report facts) ---",
        `Report ID: ${report.id}`,
        `Report title: ${report.title}`,
        `Report type: ${report.type}`,
        `Report language: ${report.language ?? "unknown"}`,
        `Report period (UTC): ${report.periodStart.toISOString()} -> ${report.periodEnd.toISOString()}`,
        `Report summary: ${report.summary ?? ""}`,
        "--- REPORT CONTENT (Markdown) ---",
        report.content,
      ].join("\n");

      if (input.includeContext) {
        const stats = await this.buildChatContext(
          organizationId,
          scopedServerId,
        );
        systemContext = `${reportContext}\n\n--- ORGANIZATION STATISTICS (JSON) ---\n${stats}`;
      } else {
        systemContext = reportContext;
      }
    } else if (input.includeContext) {
      systemContext = await this.buildChatContext(
        organizationId,
        input.serverId,
      );
    }

    const history = input.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    history.push({ role: "user" as const, content: input.message });

    try {
      const result = await this.gemini.chat(history, systemContext, {
        logger: this.fastify.log,
      });
      // Report chat is customer-free, but provider cost is still recorded.
      try {
        await recordFreeAiUsage(this.aiStore(), {
          organizationId,
          userId: actor.userId,
          sourceModule: "reports",
          operation: "REPORT_CHAT",
          sourceRecordId: input.reportId ?? null,
          usage: {
            usageAvailable: result.usageAvailable === true,
            promptTokens: result.promptTokens ?? null,
            candidatesTokens: result.candidatesTokens ?? null,
            totalTokens: result.tokensUsed ?? null,
            cachedContentTokens: result.cachedContentTokens ?? null,
            thoughtsTokens: result.thoughtsTokens ?? null,
          },
          model: result.model ?? null,
          finishReason: result.finishReason ?? null,
          now: this.now(),
          config: this.aiUsageConfig,
        });
      } catch (accountingErr) {
        this.fastify.log.error(
          { err: accountingErr, organizationId },
          "Report chat usage accounting failed",
        );
      }
      return {
        reply: result.text,
        model: result.model,
        tokensUsed: result.tokensUsed,
      };
    } catch (err) {
      try {
        await recordFreeAiUsage(this.aiStore(), {
          organizationId,
          userId: actor.userId,
          sourceModule: "reports",
          operation: "REPORT_CHAT",
          sourceRecordId: input.reportId ?? null,
          status: "FAILED",
          errorCode: err instanceof GeminiClientError ? err.code : "UNKNOWN",
          usage: null,
          now: this.now(),
          config: this.aiUsageConfig,
        });
      } catch (accountingErr) {
        this.fastify.log.error(
          { err: accountingErr, organizationId },
          "Report chat failure accounting failed",
        );
      }
      if (err instanceof GeminiClientError) {
        throw new ReportServiceError(
          err.message,
          err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 502,
          err.code,
          err.details,
        );
      }
      throw err;
    }
  }

  /**
   * إحصائيات سريعة للـ chat — بدون أسرار أو originIp
   */
  private async buildChatContext(
    organizationId: string,
    serverId?: string | null,
  ): Promise<string> {
    const prisma = this.fastify.prisma;
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const eventWhere: Prisma.SecurityEventWhereInput = {
      organizationId,
      createdAt: { gte: since },
      ...(serverId ? { serverId } : {}),
    };

    const [org, serversCount, eventsLast7d, blockedLast7d, bannedIps, servers] =
      await Promise.all([
        prisma.organization.findUnique({
          where: { id: organizationId },
          select: { name: true, plan: true },
        }),
        prisma.server.count({
          where: {
            organizationId,
            ...(serverId ? { id: serverId } : {}),
          },
        }),
        prisma.securityEvent.count({ where: eventWhere }),
        prisma.securityEvent.count({
          where: { ...eventWhere, decision: "BLOCK" },
        }),
        prisma.reputationEntry.count({
          where: {
            organizationId,
            banStatus: { not: "NONE" },
          },
        }),
        prisma.server.findMany({
          where: {
            organizationId,
            ...(serverId ? { id: serverId } : {}),
          },
          select: {
            domain: true,
            status: true,
            mode: true,
            safeRequestsPerSecond: true,
            probeRecommendation: true,
          },
          take: 25,
        }),
      ]);

    const payload = {
      organization: org?.name ?? "unknown",
      plan: org?.plan ?? "unknown",
      window: "last_7_days",
      serversCount,
      eventsLast7d,
      blockedLast7d,
      bannedIps,
      servers: servers.map((s) => ({
        domain: s.domain,
        status: s.status,
        mode: s.mode,
        safeRps: s.safeRequestsPerSecond,
        probe: s.probeRecommendation,
      })),
    };

    return JSON.stringify(payload);
  }
}

export default ReportsService;
