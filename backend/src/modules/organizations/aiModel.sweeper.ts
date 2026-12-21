// backend/src/modules/organizations/aiModel.sweeper.ts
// ==================================================================
// Zero Plus - Organization AI Model Status Sweeper (Step 76)
// ------------------------------------------------------------------
// يزامن حالة تجهيز موديل الـ AI بين قاعدة البيانات والـ AI service.
//
// مصدر الحقيقة لطلب التجهيز يفضل organizations.ai.ts (Step 73):
// الـ sweeper ما بياخدش ownership لطلب جديد، وما بيعملش retry mechanism
// جديد — أي إعادة محاولة بتتم عبر ensureOrganizationAIModel() اللي
// بيحجز ذريًا بـ updateMany شرطي.
//
// كل كتابة هنا compare-and-set على (id + aiModelStatus + aiModelRequestedAt)
// اللي اتقرت قبل استعلام الـ AI service، فنتيجة polling قديمة ما تقدرش
// تدهس حالة أحدث (طلب جديد أو READY/TRAINING اتكتب بعد القراءة).
// ==================================================================

import type { AIModelStatus, PrismaClient } from "@prisma/client";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";

import {
  AIClientError,
  aiClient,
  type AIClient,
  type AIProvisioningStatusResponse,
} from "../../lib/ai.client.js";
import { SocketEvents } from "../../plugins/socket.plugin.js";
import {
  ensureOrganizationAIModel,
  syncOrganizationBehaviorModelStatus,
} from "./organizations.ai.js";

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

/**
 * AI service بيسمح بـ max_training_duration_sec لحد 7200 ثانية، والـ lock
 * TTL = المدة + 60 ثانية. الافتراضي هنا = أقصى مدة مدعومة + 600 ثانية سماح،
 * فما بيكونش أقصر من أي تدريب حقيقي مدعوم.
 */
export const AI_MODEL_SWEEPER_DEFAULTS = {
  intervalMs: 60_000,
  maxAttempts: 3,
  batchSize: 50,
  staleAfterMs: 7_800_000,
} as const;

export const AI_MODEL_SWEEPER_LIMITS = {
  minIntervalMs: 5_000,
  maxIntervalMs: 3_600_000,
  minAttempts: 1,
  maxAttempts: 10,
  minBatchSize: 1,
  maxBatchSize: 500,
  minStaleAfterMs: 60_000,
  maxStaleAfterMs: 86_400_000,
} as const;

const MAX_ERROR_LENGTH = 200;
const RETRY_TRIGGER = "ai_model_sweeper_retry";

const IN_PROGRESS_STATUSES: readonly AIModelStatus[] = ["PENDING", "TRAINING"];

const STALE_ERROR = "AI provisioning attempt stalled without progress";
const FAILED_ERROR_FALLBACK = "AI service reported provisioning failure";

// ------------------------------------------------------------------
// الإعدادات
// ------------------------------------------------------------------

export interface AiModelSweeperConfig {
  enabled: boolean;
  /** سبب التعطيل (آمن للّوج — من غير أي secrets) */
  disabledReason: string | null;
  intervalMs: number;
  maxAttempts: number;
  batchSize: number;
  staleAfterMs: number;
}

function isFalseyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized === "0" ||
    normalized === "false" ||
    normalized === "off" ||
    normalized === "no"
  );
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "on" ||
    normalized === "yes"
  );
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * يقرأ إعدادات الـ sweeper من البيئة بدون ما يرمي.
 * أي إعداد ناقص أو تالف بيرجع للافتراضي بدل ما يوقف الـ Backend.
 */
export function resolveAiModelSweeperConfig(
  env: NodeJS.ProcessEnv = process.env,
): AiModelSweeperConfig {
  const intervalMs = parseBoundedInt(
    env.AI_MODEL_SWEEP_INTERVAL_MS,
    AI_MODEL_SWEEPER_DEFAULTS.intervalMs,
    AI_MODEL_SWEEPER_LIMITS.minIntervalMs,
    AI_MODEL_SWEEPER_LIMITS.maxIntervalMs,
  );
  const maxAttempts = parseBoundedInt(
    env.AI_MODEL_MAX_ATTEMPTS,
    AI_MODEL_SWEEPER_DEFAULTS.maxAttempts,
    AI_MODEL_SWEEPER_LIMITS.minAttempts,
    AI_MODEL_SWEEPER_LIMITS.maxAttempts,
  );
  const batchSize = parseBoundedInt(
    env.AI_MODEL_SWEEP_BATCH_SIZE,
    AI_MODEL_SWEEPER_DEFAULTS.batchSize,
    AI_MODEL_SWEEPER_LIMITS.minBatchSize,
    AI_MODEL_SWEEPER_LIMITS.maxBatchSize,
  );
  const staleAfterMs = parseBoundedInt(
    env.AI_MODEL_STALE_AFTER_MS,
    AI_MODEL_SWEEPER_DEFAULTS.staleAfterMs,
    AI_MODEL_SWEEPER_LIMITS.minStaleAfterMs,
    AI_MODEL_SWEEPER_LIMITS.maxStaleAfterMs,
  );

  const base: Omit<AiModelSweeperConfig, "enabled" | "disabledReason"> = {
    intervalMs,
    maxAttempts,
    batchSize,
    staleAfterMs,
  };

  const rawEnabled = env.AI_MODEL_SWEEPER_ENABLED;

  if (rawEnabled !== undefined && isFalseyFlag(rawEnabled)) {
    return {
      ...base,
      enabled: false,
      disabledReason: "AI_MODEL_SWEEPER_ENABLED is disabled",
    };
  }

  if (!env.AI_ADMIN_API_KEY?.trim()) {
    return {
      ...base,
      enabled: false,
      disabledReason:
        "AI_ADMIN_API_KEY is not configured; AI model status synchronization is disabled",
    };
  }

  // بيئة الاختبار: ما يشتغلش إلا لو اتفعّل صراحةً
  if (rawEnabled === undefined && env.NODE_ENV === "test") {
    return {
      ...base,
      enabled: false,
      disabledReason:
        "NODE_ENV=test and AI_MODEL_SWEEPER_ENABLED was not set explicitly",
    };
  }

  return { ...base, enabled: true, disabledReason: null };
}

// ------------------------------------------------------------------
// قرار نقي (Pure) — نفس المدخلات → نفس المخرجات
// ------------------------------------------------------------------

export type AiModelSweepDecision =
  | { action: "none"; reason: string }
  | { action: "set_training"; reason: string }
  | { action: "set_ready"; reason: string }
  /**
   * إعادة تدريب فشلت/تعطّلت والموديل السابق لسه صالح: نرجّع READY بدل ما
   * نمسح موديل شغّال. ما فيش retry: إعادة التدريب responsibility الـ AI service.
   */
  | { action: "restore_ready"; reason: string; error: string }
  | { action: "set_failed"; reason: string; error: string; retry: boolean };

export interface AiModelSweepDecisionInput {
  dbStatus: AIModelStatus;
  requestedAt: Date | null;
  /** وقت ما الموديل بقى جاهز قبل كده (null = لسه مفيش موديل صالح) */
  readyAt?: Date | null;
  attempts: number;
  ai: AIProvisioningStatusResponse;
  now: Date;
  staleAfterMs: number;
  maxAttempts: number;
}

/** رسالة آمنة ومحدودة الطول للتخزين في aiModelLastError */
export function safeAiErrorMessage(raw: string | null | undefined): string {
  const cleaned =
    typeof raw === "string"
      ? raw
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      : "";

  if (!cleaned) return FAILED_ERROR_FALLBACK;

  return `AI service reported: ${cleaned}`.slice(0, MAX_ERROR_LENGTH);
}

function resolveAiUpdatedAtMs(
  updatedAt: number | null,
  nowMs: number,
): number | null {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return null;
  const ms = updatedAt * 1000;
  // قيمة خارج أي نافذة منطقية (مستقبل بعيد) تُتجاهل بدل ما تُفسَّر كتقدّم حديث
  if (ms > nowMs + 60_000) return null;
  return ms;
}

/**
 * يقرر مصير منظمة واحدة بعد ما استعلم من الـ AI service.
 *
 * القواعد:
 *   - ready (أو model_ready=true مع حالة بلا سجل) → READY
 *   - unknown لا يتحول لـ READY أبدًا
 *   - failed → FAILED قاطع
 *   - training / requested / accepted → تقدّم؛ لا نرجّع TRAINING لـ PENDING
 *   - stale = آخر تقدّم (requestedAt أو updatedAt من الـ AI) أقدم من المهلة
 *   - منظمة عندها موديل صالح قبل كده (readyAt ≠ null) ما تفقدش الموديل بسبب
 *     إعادة تدريب فشلت: نرجّع READY طالما الـ AI service لسه بيأكد إن الموديل
 *     متاح (model_ready). ما فيش retry من هنا — الـ AI service هو اللي بيعيد.
 */
export function decideAiModelSweep(
  input: AiModelSweepDecisionInput,
): AiModelSweepDecision {
  const {
    dbStatus,
    requestedAt,
    attempts,
    ai,
    now,
    staleAfterMs,
    maxAttempts,
  } = input;
  const readyAt = input.readyAt ?? null;
  const hasUsableModel = readyAt !== null;

  const nowMs = now.getTime();
  const aiUpdatedMs = resolveAiUpdatedAtMs(ai.updatedAt, nowMs);
  const lastProgressMs = Math.max(
    requestedAt?.getTime() ?? 0,
    aiUpdatedMs ?? 0,
  );
  const isStale = nowMs - lastProgressMs > staleAfterMs;
  const canRetry = attempts < maxAttempts;

  const aiStatus = ai.status;

  const failOrProtect = (
    reason: string,
    error: string,
  ): AiModelSweepDecision => {
    // readyAt يثبت إن الموديل كان شغّال قبل كده، لكن ai.modelReady هو اللي
    // بيأكد إنه لسه موجود على القرص دلوقتي. لو الـ AI service بيقول إن الموديل
    // مش موجود، ما ينفعش نفضل في READY على أساس تاريخ قديم.
    if (!hasUsableModel || !ai.modelReady) {
      return { action: "set_failed", reason, error, retry: canRetry };
    }

    // الموديل السابق لسه شغّال: ما نمسحوش.
    if (dbStatus === "READY") {
      return { action: "none", reason: `${reason}_model_intact` };
    }

    return { action: "restore_ready", reason: `${reason}_model_intact`, error };
  };

  const inFlight =
    aiStatus === "training" ||
    aiStatus === "requested" ||
    aiStatus === "accepted";

  // منظمة جاهزة في الـ DB: أي حالة تخص إعادة تدريب شغّالة من الـ AI service.
  if (dbStatus === "READY") {
    if (
      (aiStatus === "ready" ||
        aiStatus === "not_started" ||
        aiStatus === "none") &&
      ai.modelReady
    ) {
      return { action: "none", reason: "already_ready" };
    }

    if (aiStatus === "ready" && !ai.modelReady) {
      return isStale
        ? failOrProtect(
            "ready_without_model",
            "AI service reported ready without a valid model",
          )
        : { action: "none", reason: "ready_without_model_not_stale" };
    }

    if (inFlight) {
      return isStale
        ? failOrProtect("stale_retraining", STALE_ERROR)
        : { action: "set_training", reason: "retraining_in_progress" };
    }

    if (aiStatus === "failed") {
      return failOrProtect("ai_status_failed", safeAiErrorMessage(ai.error));
    }

    // مفيش حالة ومفيش موديل صالح: الموديل ضاع فعلًا.
    if (isStale) {
      return failOrProtect("stale_without_progress", STALE_ERROR);
    }

    return { action: "none", reason: `no_progress_status_${aiStatus}` };
  }

  if (aiStatus === "ready") {
    if (ai.modelReady) {
      return { action: "set_ready", reason: "ai_status_ready" };
    }
    return failOrProtect(
      "ai_ready_without_model",
      "AI service reported ready without a valid model",
    );
  }

  // Redis state ممكن يكون انتهى والموديل نفسه موجود على القرص.
  // model_ready هنا إشارة صريحة من الـ AI service، مش حالة مجهولة.
  if ((aiStatus === "not_started" || aiStatus === "none") && ai.modelReady) {
    return { action: "set_ready", reason: "ai_model_ready_without_state" };
  }

  if (aiStatus === "failed") {
    return failOrProtect("ai_status_failed", safeAiErrorMessage(ai.error));
  }

  if (aiStatus === "training") {
    if (isStale) {
      return failOrProtect("stale_training", STALE_ERROR);
    }
    return dbStatus === "TRAINING"
      ? { action: "none", reason: "training_unchanged" }
      : { action: "set_training", reason: "ai_status_training" };
  }

  if (aiStatus === "requested" || aiStatus === "accepted") {
    if (isStale) {
      return failOrProtect("stale_requested", STALE_ERROR);
    }
    // ما نرجّعش TRAINING لـ PENDING: نتيجة polling أقدم ما تدهس حالة أحدث
    return { action: "none", reason: "request_in_progress" };
  }

  // not_started / none / unknown بدون model_ready
  if (isStale) {
    return failOrProtect("stale_without_progress", STALE_ERROR);
  }

  return { action: "none", reason: `no_progress_status_${aiStatus}` };
}

// ------------------------------------------------------------------
// دورة مسح واحدة
// ------------------------------------------------------------------

export type AiModelSweepOrgAction =
  | "none"
  | "set_training"
  | "set_ready"
  | "restore_ready"
  | "set_failed"
  | "skipped_unavailable"
  | "skipped_config"
  | "error";

export interface AiModelSweepOrgResult {
  organizationId: string;
  action: AiModelSweepOrgAction;
  reason: string;
  updated: boolean;
  retried: boolean;
}

export interface AiModelSweepResult {
  examined: number;
  updated: number;
  retried: number;
  skipped: number;
  failed: number;
  results: AiModelSweepOrgResult[];
}

/**
 * عميل الـ AI service اللي الـ sweeper بيستخدمه. `listActiveProvisioning`
 * اختياري عشان الـ fakes/tests القديمة تفضل شغّالة، ولما يكون متاح الـ sweeper
 * بيوسّع نطاق المسح ليشمل إعادة التدريب اللي الـ AI service بدأها من نفسه.
 */
export type SweeperAiClient = Pick<
  AIClient,
  "getProvisioningStatus" | "requestProvisioning"
> & {
  listActiveProvisioning?: () => Promise<string[]>;
  /** اختياري: لو متاح، نفس الدورة بتزامن حالة موديل السلوك كمان. */
  getBehaviorStatus?: AIClient["getBehaviorStatus"];
};

/** حمولة حدث realtime لحالة موديل الـ AI (من غير أي secrets) */
export interface AiModelStatusEventPayload {
  organizationId: string;
  status: AIModelStatus;
  /** true = إعادة تدريب لموديل شغّال بالفعل (TRAINING + readyAt ≠ null) */
  retraining: boolean;
  modelReady: boolean;
  modelVersion: number | null;
  /** ISO — وقت آخر تدريب ناجح حسب الـ AI service */
  trainedAt: string | null;
  trainingSource: string | null;
  error: string | null;
  /** ISO */
  at: string;
}

export interface SweepAiModelStatusOptions {
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  client?: SweeperAiClient;
  now?: Date;
  batchSize?: number;
  maxAttempts?: number;
  staleAfterMs?: number;
  /** يسمح بإيقاف الكتابة أثناء الإغلاق */
  shouldStop?: () => boolean;
  /** بيتنادى بعد نجاح أي كتابة على حالة الموديل في قاعدة البيانات */
  onStatusChange?: (payload: AiModelStatusEventPayload) => void;
}

interface SweptOrganization {
  id: string;
  aiModelStatus: AIModelStatus;
  aiModelRequestedAt: Date | null;
  aiModelReadyAt: Date | null;
  aiModelAttempts: number;
}

function isConfigError(error: unknown): boolean {
  return (
    error instanceof AIClientError &&
    (error.code === "AI_CONFIG_ERROR" || error.code === "AI_AUTH_ERROR")
  );
}

function describeClientError(error: unknown): string {
  if (error instanceof AIClientError) return error.code;
  return "UNKNOWN_ERROR";
}

const ORGANIZATION_SELECT = {
  id: true,
  aiModelStatus: true,
  aiModelRequestedAt: true,
  aiModelReadyAt: true,
  aiModelAttempts: true,
} as const;

/**
 * المنظمات اللي الـ AI service بيقول إن عندها عملية تجهيز/إعادة تدريب شغّالة
 * فعلًا. فشل القراءة هنا ما يوقفش الدورة: المسح الأساسي يكمل.
 */
async function readActiveOrganizationIds(
  client: SweeperAiClient,
  log: FastifyBaseLogger,
): Promise<string[]> {
  if (typeof client.listActiveProvisioning !== "function") return [];

  try {
    const ids = await client.listActiveProvisioning();
    if (!Array.isArray(ids)) return [];
    const unique: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0) continue;
      if (!unique.includes(id)) unique.push(id);
    }
    return unique;
  } catch (error) {
    if (error instanceof AIClientError && error.code === "AI_NOT_FOUND") {
      log.warn(
        { code: error.code, statusCode: error.statusCode },
        "AI model sweep could not read organizations with an active AI run; endpoint /admin/provision/active is not available on AI service",
      );
      return [];
    }
    log.warn(
      { err: error },
      "AI model sweep could not read organizations with an active AI run",
    );
    return [];
  }
}

function buildStatusEvent(
  organization: SweptOrganization,
  status: AIModelStatus,
  ai: AIProvisioningStatusResponse,
  error: string | null,
  now: Date,
): AiModelStatusEventPayload {
  return {
    organizationId: organization.id,
    status,
    retraining: status === "TRAINING" && organization.aiModelReadyAt !== null,
    modelReady: ai.modelReady,
    modelVersion: ai.modelVersion,
    trainedAt:
      ai.trainedAt === null
        ? null
        : new Date(ai.trainedAt * 1000).toISOString(),
    trainingSource: ai.trainingSource,
    error,
    at: now.toISOString(),
  };
}

/**
 * دورة مسح واحدة على المنظمات اللي حالتها PENDING/TRAINING، بالإضافة لأي منظمة
 * عندها عملية شغّالة في الـ AI service (إعادة تدريب).
 * ما بترميش: أي خطأ بيتسجل وبتتكمّل الدورة.
 */
export async function sweepAiModelStatus(
  options: SweepAiModelStatusOptions,
): Promise<AiModelSweepResult> {
  const { prisma, log } = options;
  const client = options.client ?? aiClient;
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? AI_MODEL_SWEEPER_DEFAULTS.batchSize;
  const maxAttempts =
    options.maxAttempts ?? AI_MODEL_SWEEPER_DEFAULTS.maxAttempts;
  const staleAfterMs =
    options.staleAfterMs ?? AI_MODEL_SWEEPER_DEFAULTS.staleAfterMs;
  const shouldStop = options.shouldStop ?? (() => false);
  const onStatusChange = options.onStatusChange;

  const emitStatusChange = (payload: AiModelStatusEventPayload): void => {
    if (!onStatusChange) return;
    try {
      onStatusChange(payload);
    } catch (error) {
      // الـ realtime ما يقدرش يكسر دورة المسح
      log.warn(
        { err: error, organizationId: payload.organizationId },
        "AI model status listener failed",
      );
    }
  };

  const result: AiModelSweepResult = {
    examined: 0,
    updated: 0,
    retried: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  let organizations: SweptOrganization[];

  try {
    organizations = await prisma.organization.findMany({
      where: { aiModelStatus: { in: [...IN_PROGRESS_STATUSES] } },
      select: ORGANIZATION_SELECT,
      orderBy: { aiModelRequestedAt: "asc" },
      take: batchSize,
    });
  } catch (error) {
    log.warn({ err: error }, "AI model sweep could not read organizations");
    return result;
  }

  // إعادة التدريب اللي الـ AI service بدأها من نفسه ما بتظهرش في الحالة
  // المخزّنة (READY)، فبنضيف المنظمات اللي عندها عملية شغّالة فعلًا.
  const activeIds = await readActiveOrganizationIds(client, log);

  if (activeIds.length > 0) {
    const knownIds = new Set(organizations.map((row) => row.id));
    const extraIds = activeIds
      .filter((id) => !knownIds.has(id))
      .slice(0, batchSize);

    if (extraIds.length > 0) {
      try {
        const extra = await prisma.organization.findMany({
          where: { id: { in: extraIds } },
          select: ORGANIZATION_SELECT,
        });

        for (const row of extra) {
          if (knownIds.has(row.id)) continue;
          knownIds.add(row.id);
          organizations.push(row);
        }
      } catch (error) {
        log.warn(
          { err: error },
          "AI model sweep could not read organizations with an active AI run",
        );
      }
    }
  }

  for (const organization of organizations) {
    if (shouldStop()) break;

    result.examined++;

    let aiResponse: AIProvisioningStatusResponse;

    try {
      aiResponse = await client.getProvisioningStatus(organization.id);
    } catch (error) {
      // ما نعلّمش حاجة FAILED لمجرد إن الـ AI service مش متاح دلوقتي
      const action: AiModelSweepOrgAction = isConfigError(error)
        ? "skipped_config"
        : "skipped_unavailable";

      result.skipped++;
      result.results.push({
        organizationId: organization.id,
        action,
        reason: describeClientError(error),
        updated: false,
        retried: false,
      });

      log.warn(
        {
          organizationId: organization.id,
          code: describeClientError(error),
        },
        "AI model status could not be read; organization left unchanged",
      );
      continue;
    }

    // ما نكتبش أي حاجة بعد ما يبدأ الإغلاق
    if (shouldStop()) break;

    const decision = decideAiModelSweep({
      dbStatus: organization.aiModelStatus,
      requestedAt: organization.aiModelRequestedAt,
      readyAt: organization.aiModelReadyAt,
      attempts: organization.aiModelAttempts,
      ai: aiResponse,
      now,
      staleAfterMs,
      maxAttempts,
    });

    if (decision.action === "none") {
      result.results.push({
        organizationId: organization.id,
        action: "none",
        reason: decision.reason,
        updated: false,
        retried: false,
      });
      continue;
    }

    // compare-and-set: الحالة لازم تكون لسه زي ما اتقرت قبل الاستعلام
    const where = {
      id: organization.id,
      aiModelStatus: organization.aiModelStatus,
      aiModelRequestedAt: organization.aiModelRequestedAt,
    };

    let updatedCount = 0;

    try {
      if (
        decision.action === "set_ready" ||
        decision.action === "restore_ready"
      ) {
        const update = await prisma.organization.updateMany({
          where,
          data: {
            aiModelStatus: "READY",
            aiModelReadyAt: organization.aiModelReadyAt ?? now,
            aiModelLastError: null,
          },
        });
        updatedCount = update.count;
      } else if (decision.action === "set_training") {
        const update = await prisma.organization.updateMany({
          where,
          data: { aiModelStatus: "TRAINING" },
        });
        updatedCount = update.count;
      } else {
        const update = await prisma.organization.updateMany({
          where,
          data: {
            aiModelStatus: "FAILED",
            aiModelLastError: decision.error,
          },
        });
        updatedCount = update.count;
      }
    } catch (error) {
      result.failed++;
      result.results.push({
        organizationId: organization.id,
        action: "error",
        reason: "db_update_failed",
        updated: false,
        retried: false,
      });
      log.warn(
        { err: error, organizationId: organization.id },
        "AI model sweep failed to update organization",
      );
      continue;
    }

    if (updatedCount !== 1) {
      // حالة أحدث اتكتبت في النص — ما نلمسش حاجة
      result.results.push({
        organizationId: organization.id,
        action: "none",
        reason: "state_changed_since_read",
        updated: false,
        retried: false,
      });
      continue;
    }

    result.updated++;
    const orgAction: AiModelSweepOrgAction =
      decision.action === "set_ready"
        ? "set_ready"
        : decision.action === "restore_ready"
          ? "restore_ready"
          : decision.action === "set_training"
            ? "set_training"
            : "set_failed";

    const nextStatus: AIModelStatus =
      orgAction === "set_ready" || orgAction === "restore_ready"
        ? "READY"
        : orgAction === "set_training"
          ? "TRAINING"
          : "FAILED";

    const eventError =
      decision.action === "set_failed" || decision.action === "restore_ready"
        ? decision.error
        : null;

    if (decision.action === "restore_ready") {
      log.warn(
        {
          organizationId: organization.id,
          reason: decision.reason,
          error: decision.error,
        },
        "AI retraining did not complete; the previously ready model stays active",
      );
    }

    // البث بعد نجاح الكتابة في الـ DB: المستمعين بيشوفوا حالة متسقة
    emitStatusChange(
      buildStatusEvent(organization, nextStatus, aiResponse, eventError, now),
    );

    let retried = false;

    if (decision.action === "set_failed" && decision.retry && !shouldStop()) {
      const retry = await ensureOrganizationAIModel({
        organizationId: organization.id,
        prisma,
        log,
        trigger: RETRY_TRIGGER,
        client,
        onStatusChange: (_organizationId, status, retryError) => {
          emitStatusChange(
            buildStatusEvent(
              organization,
              status,
              aiResponse,
              status === "FAILED" ? (retryError ?? decision.error) : null,
              now,
            ),
          );
        },
      });
      retried = retry.outcome === "requested" || retry.outcome === "uncertain";
      if (retried) result.retried++;
    }

    result.results.push({
      organizationId: organization.id,
      action: orgAction,
      reason: decision.reason,
      updated: true,
      retried,
    });

    log.info(
      {
        organizationId: organization.id,
        action: orgAction,
        reason: decision.reason,
        retried,
      },
      "AI model status synchronized",
    );
  }

  return result;
}

// ------------------------------------------------------------------
// مزامنة حالة موديل السلوك — نفس الدورة، نفس المؤقّت
// ------------------------------------------------------------------

export interface BehaviorSweepResult {
  examined: number;
  updated: number;
  unchanged: number;
  unavailable: number;
  failed: number;
}

export interface SweepBehaviorModelStatusOptions {
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  client?: Pick<AIClient, "getBehaviorStatus">;
  now?: Date;
  batchSize?: number;
  shouldStop?: () => boolean;
}

const BEHAVIOR_CANDIDATE_SELECT = { id: true } as const;

/**
 * يزامن حالة موديل السلوك الحقيقية من الـ AI service.
 *
 * الـ AI service بيدرّب موديل السلوك من نفسه (worker خاص بيه)، فالدورة هنا
 * discovery: تقرأ الحالة الفعلية وتكتبها. ما بتبعتش طلب تدريب، وما بتخترعش
 * حالة، وما بتلمسش حالة مخزّنة لما الـ AI service مش متاح.
 *
 * المنظمات المرشّحة = اللي عندها دورة حياة شغّالة، أو سلوك فعلي بيتسجّل
 * لها (behaviorLastSeenAt)، أو tracking مفعّل في الـ policy.
 */
export async function sweepBehaviorModelStatus(
  options: SweepBehaviorModelStatusOptions,
): Promise<BehaviorSweepResult> {
  const { prisma, log } = options;
  const client = options.client ?? aiClient;
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? AI_MODEL_SWEEPER_DEFAULTS.batchSize;
  const shouldStop = options.shouldStop ?? (() => false);

  const result: BehaviorSweepResult = {
    examined: 0,
    updated: 0,
    unchanged: 0,
    unavailable: 0,
    failed: 0,
  };

  let candidates: { id: string }[];

  try {
    candidates = await prisma.organization.findMany({
      where: {
        OR: [
          { behaviorModelStatus: { in: [...IN_PROGRESS_STATUSES] } },
          { servers: { some: { behaviorLastSeenAt: { not: null } } } },
          { policy: { is: { enableBehaviorTracking: true } } },
        ],
      },
      select: BEHAVIOR_CANDIDATE_SELECT,
      orderBy: { id: "asc" },
      take: batchSize,
    });
  } catch (error) {
    log.warn(
      { err: error },
      "Behavior model sweep could not read candidate organizations",
    );
    return result;
  }

  for (const candidate of candidates) {
    if (shouldStop()) break;
    result.examined++;

    try {
      const sync = await syncOrganizationBehaviorModelStatus({
        organizationId: candidate.id,
        prisma,
        log,
        client,
        now,
        trigger: "behavior_model_sweeper",
      });

      if (sync.outcome === "updated") result.updated++;
      else if (sync.outcome === "unavailable") result.unavailable++;
      else if (sync.outcome === "error") result.failed++;
      else result.unchanged++;
    } catch (error) {
      result.failed++;
      log.warn(
        { err: error, organizationId: candidate.id },
        "Behavior model status sweep failed for organization",
      );
    }
  }

  return result;
}

// ------------------------------------------------------------------
// الجدولة
// ------------------------------------------------------------------

export interface AiModelSweeperHandle {
  /** يوقف الجدولة وينتظر الدورة الجارية (بمهلة) */
  stop: (options?: { timeoutMs?: number }) => Promise<void>;
  readonly stopped: boolean;
}

export interface StartAiModelSweeperOptions {
  config?: AiModelSweeperConfig;
  client?: SweeperAiClient;
  /** للاختبارات — يشغّل دورة فورية بدل الانتظار للـ interval */
  runImmediately?: boolean;
}

let processSweeper: {
  fastify: FastifyInstance;
  handle: AiModelSweeperHandle;
} | null = null;

const STOP_TIMEOUT_MS = 10_000;

/**
 * يشغّل الـ sweeper مرة واحدة بالظبط لكل عملية (process).
 * ما بيبدأش على import، وما بيتراكبش، وما بيرميش unhandled rejections.
 *
 * لو فيه sweeper شغّال بالفعل في نفس العملية (بناء تطبيق تاني) بنرجّع نفس
 * الـ handle بدون interval جديد — التكرار بيتمنع على مستوى العملية كلها.
 */
export function startAiModelSweeper(
  fastify: FastifyInstance,
  options: StartAiModelSweeperOptions = {},
): AiModelSweeperHandle {
  if (processSweeper) {
    if (processSweeper.fastify !== fastify) {
      fastify.log.info(
        "AI model status sweeper is already running in this process",
      );
    }
    return processSweeper.handle;
  }

  const config = options.config ?? resolveAiModelSweeperConfig();
  const client = options.client ?? aiClient;

  let stopped = false;
  let running = false;
  let inFlight: Promise<unknown> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const broadcastStatusChange = (payload: AiModelStatusEventPayload): void => {
    if (typeof fastify.broadcastToOrg !== "function") return;

    try {
      fastify.broadcastToOrg(
        payload.organizationId,
        SocketEvents.AI_MODEL_STATUS,
        payload,
      );
    } catch (error) {
      fastify.log.warn(
        { err: error, organizationId: payload.organizationId },
        "AI model status broadcast failed",
      );
    }
  };

  const runOnce = (): Promise<unknown> => {
    if (running || stopped) return Promise.resolve(null);
    running = true;

    // نفس المؤقّت ونفس علم الإيقاف — مفيش scheduler جديد ولا polling موازي.
    const promise = sweepAiModelStatus({
      prisma: fastify.prisma,
      log: fastify.log,
      client,
      batchSize: config.batchSize,
      maxAttempts: config.maxAttempts,
      staleAfterMs: config.staleAfterMs,
      shouldStop: () => stopped,
      onStatusChange: broadcastStatusChange,
    })
      .catch((error: unknown) => {
        fastify.log.warn({ err: error }, "AI model sweeper cycle failed");
        return null;
      })
      .then(() => {
        if (stopped) return null;
        if (typeof client.getBehaviorStatus !== "function") return null;
        return sweepBehaviorModelStatus({
          prisma: fastify.prisma,
          log: fastify.log,
          client: { getBehaviorStatus: client.getBehaviorStatus.bind(client) },
          batchSize: config.batchSize,
          shouldStop: () => stopped,
        }).catch((error: unknown) => {
          fastify.log.warn(
            { err: error },
            "Behavior model status sweep cycle failed",
          );
          return null;
        });
      })
      .finally(() => {
        running = false;
        inFlight = null;
      });

    inFlight = promise;
    return promise;
  };

  if (config.enabled) {
    timer = setInterval(() => {
      void runOnce();
    }, config.intervalMs);
    timer.unref();

    if (options.runImmediately === true) {
      void runOnce();
    }

    fastify.log.info(
      {
        intervalMs: config.intervalMs,
        maxAttempts: config.maxAttempts,
        batchSize: config.batchSize,
        staleAfterMs: config.staleAfterMs,
      },
      "AI model status sweeper started",
    );
  } else {
    fastify.log.warn(
      { reason: config.disabledReason },
      "AI model status sweeper is disabled; AI provisioning status will not be synchronized",
    );
  }

  const handle: AiModelSweeperHandle = {
    get stopped() {
      return stopped;
    },
    stop: async (stopOptions?: { timeoutMs?: number }) => {
      if (stopped) return;
      stopped = true;

      if (timer) {
        clearInterval(timer);
        timer = null;
      }

      if (processSweeper?.handle === handle) {
        processSweeper = null;
      }

      const pending = inFlight;
      if (!pending) return;

      const timeoutMs = stopOptions?.timeoutMs ?? STOP_TIMEOUT_MS;
      let timeoutHandle: NodeJS.Timeout | null = null;

      try {
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(resolve, timeoutMs);
            timeoutHandle.unref();
          }),
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    },
  };

  processSweeper = { fastify, handle };
  return handle;
}

/** للاختبارات — يرجّع الـ handle لو شغّال لهذه الـ instance */
export function getAiModelSweeperHandle(
  fastify: FastifyInstance,
): AiModelSweeperHandle | undefined {
  return processSweeper?.fastify === fastify
    ? processSweeper.handle
    : undefined;
}

export default {
  AI_MODEL_SWEEPER_DEFAULTS,
  AI_MODEL_SWEEPER_LIMITS,
  resolveAiModelSweeperConfig,
  decideAiModelSweep,
  safeAiErrorMessage,
  sweepAiModelStatus,
  startAiModelSweeper,
  getAiModelSweeperHandle,
};
