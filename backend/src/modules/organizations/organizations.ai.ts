// backend/src/modules/organizations/organizations.ai.ts
// ==================================================================
// Zero Plus - Organization AI Model Provisioning Guarantee (Step 73)
// ------------------------------------------------------------------
// دالة مركزية واحدة بتضمن إن الشركة اللي محتاجة موديل AI يتبعتلها طلب
// تجهيز مرة واحدة بالظبط، من غير تكرار ومن غير ما تعطّل دورة حياة السيرفر.
//
// مصدر الحقيقة هو حالة Organization في قاعدة البيانات (مش أي mutex في الذاكرة):
//   READY            → رجوع فوري: ولا كتابة، ولا طلب HTTP
//   PENDING/TRAINING → الطلب شغال بالفعل، ما نبعتش طلب تاني
//   NONE/FAILED      → claim ذري بـ updateMany شرطي؛ صاحب الـ claim بس هو
//                      اللي يبعت الطلب للـ AI service
//
// ⚠ ممنوع استدعاء الدالة من داخل Prisma transaction: طلب الـ HTTP بيتم بعد
//   الـ claim مباشرة على الـ root client. نوع الـ prisma هنا PrismaClient
//   (مش TransactionClient) عشان الـ compiler يمنع تمرير tx client.
// ==================================================================

import type { AIModelStatus, PrismaClient } from "@prisma/client";
import type { FastifyBaseLogger } from "fastify";

import {
  AIClientError,
  aiClient,
  type AIClient,
  type AIBehaviorRolloutMode,
  type AIBehaviorRolloutResponse,
  type AIBehaviorStatusResponse,
  type AIBehaviorTrainResponse,
  type AIModelSize,
  type AIProvisioningStatus,
} from "../../lib/ai.client.js";

/** الحالات اللي مسموح نبدأ منها محاولة تجهيز جديدة */
const CLAIMABLE_STATUSES: readonly AIModelStatus[] = ["NONE", "FAILED"];

/** الحالات اللي معناها إن عملية تجهيز شغالة بالفعل */
const IN_PROGRESS_STATUSES: readonly AIModelStatus[] = ["PENDING", "TRAINING"];

const VALID_SIZES: ReadonlySet<string> = new Set<AIModelSize>([
  "small",
  "medium",
  "large",
]);

const MAX_ERROR_LENGTH = 200;

const GENERIC_ERROR = "AI provisioning request failed";

export type EnsureOrganizationAIModelOutcome =
  /** الموديل جاهز — ولا كتابة ولا طلب HTTP */
  | "ready"
  /** PENDING/TRAINING — طلب شغال بالفعل */
  | "in_progress"
  /** الشركة غير موجودة — ما نبعتش أي طلب */
  | "not_found"
  /** متصل تاني حجز الطلب قبلنا */
  | "claim_lost"
  /** الـ AI service قبل الطلب */
  | "requested"
  /** فشل قاطع — الحالة اترجّعت FAILED */
  | "failed"
  /** النتيجة غير محسومة — سيبنا الحالة PENDING */
  | "uncertain"
  /** خطأ غير متوقع (قاعدة البيانات غالبًا) — ما تبعتش طلب */
  | "error";

export interface EnsureOrganizationAIModelResult {
  organizationId: string;
  outcome: EnsureOrganizationAIModelOutcome;
  /** true لو الدالة دي هي اللي حجزت الطلب (updateMany عدّل صف واحد) */
  claimed: boolean;
  aiStatus?: AIProvisioningStatus;
  error?: string;
}

/**
 * بيتنادى بعد أي كتابة ناجحة على حالة الموديل في قاعدة البيانات، عشان الـ
 * realtime يتحدّث. ما بيتنادىش لو مفيش كتابة (ready / in_progress / …).
 * المستمع اختياري: المستدعين الحاليين مش ملزمين يمرّروه.
 */
export type OrganizationAiStatusListener = (
  organizationId: string,
  status: AIModelStatus,
  error?: string | null,
) => void;

export interface EnsureOrganizationAIModelOptions {
  organizationId: string;
  /** الـ root Prisma client — مش TransactionClient */
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  /** سبب الاستدعاء (للـ tracing في اللوج بس) */
  trigger?: string;
  /** للاختبارات — الافتراضي هو الـ aiClient المركزي */
  client?: Pick<AIClient, "requestProvisioning">;
  /** إشعار اختياري بتغيّر الحالة (بيتنفّذ بعد نجاح الكتابة في الـ DB) */
  onStatusChange?: OrganizationAiStatusListener;
}

function notifyStatusChange(
  listener: OrganizationAiStatusListener | undefined,
  organizationId: string,
  status: AIModelStatus,
  log: FastifyBaseLogger,
  error?: string | null,
): void {
  if (!listener) return;

  try {
    listener(organizationId, status, error);
  } catch (err) {
    // المستمع ما يقدرش يكسر دورة حياة التجهيز
    log.warn({ err, organizationId }, "Organization AI status listener failed");
  }
}

function toAIModelSize(
  sizeProfile: string | null | undefined,
): AIModelSize | undefined {
  const normalized = sizeProfile?.trim().toLowerCase();
  return normalized && VALID_SIZES.has(normalized)
    ? (normalized as AIModelSize)
    : undefined;
}

/** رسالة آمنة للتخزين في aiModelLastError (من غير أي secrets) */
function describeProvisioningError(error: unknown): string {
  if (error instanceof AIClientError) {
    return `${error.code}: ${error.message}`.slice(0, MAX_ERROR_LENGTH);
  }
  return GENERIC_ERROR;
}

/**
 * النتيجة غير محسومة: الطلب ممكن يكون وصل وقُبل فعلًا.
 *
 * AI_TIMEOUT        → الطلب ممكن يكون اتقبل قبل ما يقطع.
 * AI_INVALID_RESPONSE → الـ AI service ردّ 2xx (يعني قبل) بس الرد مش مفهوم.
 *
 * في الحالتين ما نرجّعش الحالة لـ FAILED: كده أي حدث لاحق في دورة الحياة
 * هيحجز محاولة جديدة ويبعت طلب مكرر على عملية تجهيز شغالة بالفعل. الفشل
 * القاطع بس (رفض صريح / اتصال لم يتم) هو اللي بيرجّع FAILED.
 */
function isUncertainOutcome(error: unknown): boolean {
  return (
    error instanceof AIClientError &&
    (error.code === "AI_TIMEOUT" || error.code === "AI_INVALID_RESPONSE")
  );
}

function errorCode(error: unknown): string | undefined {
  return error instanceof AIClientError ? error.code : undefined;
}

/**
 * يضمن إن طلب تجهيز موديل الـ AI للشركة اتبدأ لو محتاج.
 *
 * ما بيستناش التدريب، وما بيعملش polling، وما بيرميش أي خطأ على المستدعي:
 * أي فشل بيتسجل في اللوج وبيترجع في النتيجة بس.
 */
export async function ensureOrganizationAIModel(
  options: EnsureOrganizationAIModelOptions,
): Promise<EnsureOrganizationAIModelResult> {
  const { prisma, log } = options;
  const trigger = options.trigger ?? "unspecified";
  const client = options.client ?? aiClient;
  const organizationId = options.organizationId?.trim() ?? "";

  if (!organizationId) {
    log.warn(
      { trigger },
      "Organization AI provisioning skipped: empty organizationId",
    );
    return { organizationId, outcome: "not_found", claimed: false };
  }

  let claimed = false;

  try {
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { aiModelStatus: true, sizeProfile: true },
    });

    if (!organization) {
      log.warn(
        { organizationId, trigger },
        "Organization AI provisioning skipped: organization not found",
      );
      return { organizationId, outcome: "not_found", claimed: false };
    }

    if (organization.aiModelStatus === "READY") {
      return { organizationId, outcome: "ready", claimed: false };
    }

    if (IN_PROGRESS_STATUSES.includes(organization.aiModelStatus)) {
      return { organizationId, outcome: "in_progress", claimed: false };
    }

    // claim ذري: صف واحد بس اللي يتعدل، فأول من يوصل هو صاحب الطلب.
    const claimedAt = new Date();
    const claim = await prisma.organization.updateMany({
      where: {
        id: organizationId,
        aiModelStatus: { in: [...CLAIMABLE_STATUSES] },
      },
      data: {
        aiModelStatus: "PENDING",
        aiModelRequestedAt: claimedAt,
        aiModelLastError: null,
        aiModelAttempts: { increment: 1 },
      },
    });

    if (claim.count !== 1) {
      return { organizationId, outcome: "claim_lost", claimed: false };
    }

    claimed = true;
    notifyStatusChange(options.onStatusChange, organizationId, "PENDING", log);
    const size = toAIModelSize(organization.sizeProfile);

    try {
      const response = await client.requestProvisioning(organizationId, size);

      log.info(
        {
          organizationId,
          trigger,
          aiStatus: response.status,
          size: response.size ?? size ?? null,
        },
        "Organization AI model provisioning requested",
      );

      return {
        organizationId,
        outcome: "requested",
        claimed: true,
        aiStatus: response.status,
      };
    } catch (error) {
      const message = describeProvisioningError(error);

      if (isUncertainOutcome(error)) {
        log.warn(
          {
            organizationId,
            trigger,
            code: errorCode(error),
            err: error,
          },
          "Organization AI provisioning outcome is uncertain; leaving organization PENDING",
        );
        return {
          organizationId,
          outcome: "uncertain",
          claimed: true,
          error: message,
        };
      }

      // فشل قاطع: نرجّع FAILED بشرط إن الـ claim لسه بتاعنا، فما نكتبش فوق
      // حالة أحدث (TRAINING/READY أو محاولة تانية حجزت بعدنا).
      const rollback = await prisma.organization.updateMany({
        where: {
          id: organizationId,
          aiModelStatus: "PENDING",
          aiModelRequestedAt: claimedAt,
        },
        data: {
          aiModelStatus: "FAILED",
          aiModelLastError: message,
        },
      });

      log.warn(
        {
          organizationId,
          trigger,
          code: errorCode(error),
          rolledBack: rollback.count === 1,
          err: error,
        },
        "Organization AI provisioning request failed; organization marked FAILED",
      );

      // ما نبلّغش بـ FAILED إلا لو كتابتنا هي اللي عدّلت الصف فعلًا
      if (rollback.count === 1) {
        notifyStatusChange(
          options.onStatusChange,
          organizationId,
          "FAILED",
          log,
          message,
        );
      }

      return {
        organizationId,
        outcome: "failed",
        claimed: true,
        error: message,
      };
    }
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Organization AI provisioning guarantee failed unexpectedly",
    );
    return {
      organizationId,
      outcome: "error",
      claimed,
      error: GENERIC_ERROR,
    };
  }
}

// ==================================================================
// Behavior model lifecycle (independent from the anomaly/surge model)
// ==================================================================
//
// مصدر الحقيقة هو حالة السلوك في الـ AI service. الـ Backend هنا:
//   • يقرأ الحالة الحقيقية (training status + rollout mode + metadata)
//   • ما يخترعش حالة ولا بيفترض إن "اتبعت طلب" = "التدريب نجح"
//   • ما يكتبش READY إلا لما الـ AI service يأكد إن الموديل متاح ومُقيَّم
//   • ما يحوّلش READY لـ FAILED لمجرد إن طلب حالة فشل مؤقتًا
//   • ما يخلطش بين حالة التدريب (lifecycle) ووضع التشغيل (rollout) —
//     الـ rollout مفيش له عمود في قاعدة البيانات ومصدره الوحيد هو الـ AI.
// ==================================================================

const BEHAVIOR_ORGANIZATION_SELECT = {
  id: true,
  behaviorModelStatus: true,
  behaviorModelRequestedAt: true,
  behaviorModelReadyAt: true,
  behaviorModelAttempts: true,
} as const;

const BEHAVIOR_GENERIC_ERROR = "AI behavior lifecycle request failed";

/** رسالة آمنة للتخزين في behaviorModelLastError (من غير أي secrets) */
function describeBehaviorError(error: unknown): string {
  if (error instanceof AIClientError) {
    return `${error.code}: ${error.message}`.slice(0, MAX_ERROR_LENGTH);
  }
  return BEHAVIOR_GENERIC_ERROR;
}

function safeBehaviorErrorText(raw: string | null | undefined): string | null {
  const cleaned =
    typeof raw === "string"
      ? raw
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      : "";
  if (!cleaned) return null;
  return `AI service reported: ${cleaned}`.slice(0, MAX_ERROR_LENGTH);
}

/**
 * قرار نقي: ماذا نكتب في قاعدة البيانات بناءً على رد الـ AI service.
 *
 * `nextStatus === null` يعني "لا تكتب حالة" — تُستعمل لما الـ AI service
 * يردّ بحالة لا تسمح بتأكيد موديل صالح، فنترك آخر حالة صحيحة كما هي.
 */
export interface BehaviorStatusDecision {
  nextStatus: AIModelStatus | null;
  /** true = الموديل بقى جاهز في هذه الدورة */
  markReady: boolean;
  error: string | null;
  reason: string;
}

export interface BehaviorStatusDecisionInput {
  dbStatus: AIModelStatus;
  /** وقت ما الموديل بقى جاهز قبل كده (null = لسه مفيش موديل صالح) */
  readyAt: Date | null;
  ai: AIBehaviorStatusResponse;
}

export function decideBehaviorStatusSync(
  input: BehaviorStatusDecisionInput,
): BehaviorStatusDecision {
  const { dbStatus, readyAt, ai } = input;
  const hasUsableModel = readyAt !== null;

  // الموديل جاهز فعلًا: الـ AI service لازم يأكد الثلاثة مع بعض — الحالة،
  // وجود الـ artifact على القرص، ونجاح التقييم. أي نقص = ما نكتبش READY.
  const fullyConfirmedReady =
    ai.trainingStatus === "ready" &&
    ai.modelReady &&
    ai.evaluated &&
    ai.evaluationPassed;

  if (ai.trainingStatus === "training") {
    return {
      nextStatus: dbStatus === "TRAINING" ? null : "TRAINING",
      markReady: false,
      error: null,
      reason: "ai_status_training",
    };
  }

  if (ai.trainingStatus === "failed") {
    // موديل سابق لسه موجود على القرص: ما نمسحوش. نفس حماية الـ sweeper
    // بتاعة موديل الـ anomaly.
    if (hasUsableModel && ai.modelReady) {
      return {
        nextStatus: null,
        markReady: false,
        error: safeBehaviorErrorText(ai.trainingError),
        reason: "ai_status_failed_model_intact",
      };
    }
    return {
      nextStatus: "FAILED",
      markReady: false,
      error: safeBehaviorErrorText(ai.trainingError),
      reason: "ai_status_failed",
    };
  }

  if (ai.trainingStatus === "ready") {
    if (!fullyConfirmedReady) {
      // ready بدون artifact/تقييم: ما نكتبش READY وما نرجّعش الحالة —
      // نسجّل السبب بس عشان يكون ظاهر للمشغّل.
      return {
        nextStatus: null,
        markReady: false,
        error: safeBehaviorErrorText(
          "behavior model reported ready without artifact or passing evaluation",
        ),
        reason: "ready_without_confirmation",
      };
    }
    return {
      nextStatus: dbStatus === "READY" ? null : "READY",
      markReady: true,
      error: null,
      reason: "ai_status_ready",
    };
  }

  if (ai.trainingStatus === "pending") {
    // ما نرجّعش TRAINING لـ PENDING: قراءة أقدم ما تدهس حالة أحدث.
    return {
      nextStatus:
        dbStatus === "TRAINING" || dbStatus === "READY" ? null : "PENDING",
      markReady: false,
      error: null,
      reason: "ai_status_pending",
    };
  }

  // "none": حالة الـ AI service ممكن تكون انتهت صلاحيتها في Redis والموديل
  // نفسه لسه صالح على القرص. ما نرجّعش موديل شغّال لـ NONE.
  if (hasUsableModel) {
    return {
      nextStatus: null,
      markReady: false,
      error: null,
      reason: "ai_state_absent_model_intact",
    };
  }

  return {
    nextStatus: dbStatus === "NONE" ? null : "NONE",
    markReady: false,
    error: null,
    reason: "ai_status_none",
  };
}

export type SyncOrganizationBehaviorModelOutcome =
  | "updated"
  | "unchanged"
  | "not_found"
  /** الـ AI service مش متاح — آخر حالة صحيحة اتحفظت زي ما هي */
  | "unavailable"
  | "error";

export interface SyncOrganizationBehaviorModelResult {
  organizationId: string;
  outcome: SyncOrganizationBehaviorModelOutcome;
  status?: AIModelStatus;
  reason?: string;
  error?: string;
  ai?: AIBehaviorStatusResponse;
}

export interface SyncOrganizationBehaviorModelOptions {
  organizationId: string;
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  client?: Pick<AIClient, "getBehaviorStatus">;
  now?: Date;
  trigger?: string;
}

/**
 * يقرأ حالة موديل السلوك الحقيقية من الـ AI service ويكتبها في قاعدة البيانات.
 *
 * ما بيرميش. لما الـ AI service مش متاح: الحالة المخزّنة ما بتتغيرش، والسبب
 * بيتسجّل في behaviorModelLastError بس.
 */
export async function syncOrganizationBehaviorModelStatus(
  options: SyncOrganizationBehaviorModelOptions,
): Promise<SyncOrganizationBehaviorModelResult> {
  const { prisma, log } = options;
  const client = options.client ?? aiClient;
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? "unspecified";
  const organizationId = options.organizationId?.trim() ?? "";

  if (!organizationId) {
    return { organizationId, outcome: "not_found" };
  }

  let organization: {
    id: string;
    behaviorModelStatus: AIModelStatus;
    behaviorModelRequestedAt: Date | null;
    behaviorModelReadyAt: Date | null;
    behaviorModelAttempts: number;
  } | null;

  try {
    organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: BEHAVIOR_ORGANIZATION_SELECT,
    });
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Behavior model status sync could not read the organization",
    );
    return { organizationId, outcome: "error", error: BEHAVIOR_GENERIC_ERROR };
  }

  if (!organization) {
    return { organizationId, outcome: "not_found" };
  }

  let ai: AIBehaviorStatusResponse;
  try {
    ai = await client.getBehaviorStatus(organizationId);
  } catch (error) {
    // فشل اتصال مؤقت: ما نلمسش الحالة. نسجّل السبب بس.
    const message = describeBehaviorError(error);
    try {
      await prisma.organization.updateMany({
        where: { id: organizationId },
        data: { behaviorModelLastError: message },
      });
    } catch {
      // تسجيل السبب best-effort — ما يقدرش يكسر المزامنة.
    }

    log.warn(
      { organizationId, trigger, code: errorCode(error) },
      "Behavior model status could not be read; persisted status left unchanged",
    );
    return { organizationId, outcome: "unavailable", error: message };
  }

  const decision = decideBehaviorStatusSync({
    dbStatus: organization.behaviorModelStatus,
    readyAt: organization.behaviorModelReadyAt,
    ai,
  });

  const data: {
    behaviorModelStatus?: AIModelStatus;
    behaviorModelReadyAt?: Date;
    behaviorModelLastError?: string | null;
  } = {};

  if (decision.nextStatus !== null) {
    data.behaviorModelStatus = decision.nextStatus;
  }
  if (decision.markReady) {
    data.behaviorModelReadyAt = organization.behaviorModelReadyAt ?? now;
  }
  if (decision.error !== null || decision.nextStatus !== null) {
    data.behaviorModelLastError = decision.error;
  }

  if (Object.keys(data).length === 0) {
    return {
      organizationId,
      outcome: "unchanged",
      status: organization.behaviorModelStatus,
      reason: decision.reason,
      ai,
    };
  }

  try {
    // compare-and-set: الحالة لازم تكون لسه زي ما اتقرت قبل استعلام الـ AI
    const update = await prisma.organization.updateMany({
      where: {
        id: organizationId,
        behaviorModelStatus: organization.behaviorModelStatus,
        behaviorModelRequestedAt: organization.behaviorModelRequestedAt,
      },
      data,
    });

    if (update.count !== 1) {
      return {
        organizationId,
        outcome: "unchanged",
        status: organization.behaviorModelStatus,
        reason: "state_changed_since_read",
        ai,
      };
    }
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Behavior model status sync failed to update the organization",
    );
    return { organizationId, outcome: "error", error: BEHAVIOR_GENERIC_ERROR };
  }

  if (decision.nextStatus !== null) {
    log.info(
      {
        organizationId,
        trigger,
        from: organization.behaviorModelStatus,
        to: decision.nextStatus,
        reason: decision.reason,
        modelVersion: ai.modelVersion,
      },
      "Behavior model status synchronized",
    );
  }

  return {
    organizationId,
    outcome: "updated",
    status: decision.nextStatus ?? organization.behaviorModelStatus,
    reason: decision.reason,
    error: decision.error ?? undefined,
    ai,
  };
}

export type RequestBehaviorTrainingOutcome =
  /** الـ AI service رفض: العينات المؤهلة أقل من الحد الأدنى */
  | "insufficient_samples"
  /** تدريب شغّال بالفعل — ما نبعتش طلب تاني */
  | "in_progress"
  /** الطلب اتقبل — وده مش معناه إن التدريب نجح */
  | "requested"
  | "not_found"
  | "unavailable"
  | "error";

export interface RequestBehaviorTrainingResult {
  organizationId: string;
  outcome: RequestBehaviorTrainingOutcome;
  /** الحالة الفعلية بعد الطلب (من الـ AI service، مش من قبول الطلب) */
  status?: AIModelStatus;
  reason?: string;
  error?: string;
  pendingSamples?: number;
  minSamples?: number;
  response?: AIBehaviorTrainResponse;
}

export interface RequestBehaviorTrainingOptions {
  organizationId: string;
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  client?: Pick<AIClient, "getBehaviorStatus" | "requestBehaviorTraining">;
  now?: Date;
  trigger?: string;
}

/**
 * يطلب دورة تدريب واحدة لموديل السلوك — بس لما الـ AI service نفسه يأكد إن
 * شروط العينات المؤهلة متحققة.
 *
 * ما بيعتبرش القبول (202) نجاح: بعد الطلب بيقرأ الحالة الحقيقية ويكتبها.
 * ما بيرميش.
 */
export async function requestOrganizationBehaviorTraining(
  options: RequestBehaviorTrainingOptions,
): Promise<RequestBehaviorTrainingResult> {
  const { prisma, log } = options;
  const client = options.client ?? aiClient;
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? "unspecified";
  const organizationId = options.organizationId?.trim() ?? "";

  if (!organizationId) {
    return { organizationId, outcome: "not_found" };
  }

  let organization: { id: string } | null;
  try {
    organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Behavior training request could not read the organization",
    );
    return { organizationId, outcome: "error", error: BEHAVIOR_GENERIC_ERROR };
  }

  if (!organization) {
    return { organizationId, outcome: "not_found" };
  }

  let before: AIBehaviorStatusResponse;
  try {
    before = await client.getBehaviorStatus(organizationId);
  } catch (error) {
    return {
      organizationId,
      outcome: "unavailable",
      error: describeBehaviorError(error),
    };
  }

  // منع التكرار: دورة تدريب شغّالة بالفعل.
  if (before.trainingStatus === "training") {
    return {
      organizationId,
      outcome: "in_progress",
      status: "TRAINING",
      reason: "training_already_running",
      pendingSamples: before.pendingSamples,
      minSamples: before.minSamples,
    };
  }

  // الـ AI service هو اللي بيأكد إن شروط العينات المؤهلة متحققة — الـ Backend
  // ما بيعدّش صفوف ولا بيخترع threshold.
  if (before.minSamples > 0 && before.pendingSamples < before.minSamples) {
    return {
      organizationId,
      outcome: "insufficient_samples",
      reason: `pending_samples=${before.pendingSamples} < min_samples=${before.minSamples}`,
      pendingSamples: before.pendingSamples,
      minSamples: before.minSamples,
    };
  }

  let response: AIBehaviorTrainResponse;
  try {
    response = await client.requestBehaviorTraining(organizationId);
  } catch (error) {
    return {
      organizationId,
      outcome: "unavailable",
      error: describeBehaviorError(error),
    };
  }

  try {
    await prisma.organization.updateMany({
      where: { id: organizationId },
      data: {
        behaviorModelRequestedAt: now,
        behaviorModelAttempts: { increment: 1 },
      },
    });
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Behavior training request was accepted but the attempt could not be recorded",
    );
  }

  // القبول مش نجاح: اقرأ الحالة الحقيقية بعد الطلب واكتبها.
  const sync = await syncOrganizationBehaviorModelStatus({
    organizationId,
    prisma,
    log,
    client,
    now,
    trigger: `${trigger}:post_train`,
  });

  return {
    organizationId,
    outcome: "requested",
    status: sync.status,
    reason: sync.reason,
    error: sync.error,
    pendingSamples: before.pendingSamples,
    minSamples: before.minSamples,
    response,
  };
}

export type SetBehaviorRolloutOutcome =
  | "applied"
  /** الـ AI service (أو الحارس المحلي) رفض — الموديل مش مؤهل للتفعيل */
  | "refused"
  | "not_found"
  | "unavailable"
  | "error";

export interface SetBehaviorRolloutResult {
  organizationId: string;
  outcome: SetBehaviorRolloutOutcome;
  rolloutMode?: AIBehaviorRolloutMode;
  reason?: string;
  error?: string;
  ai?: AIBehaviorStatusResponse;
  response?: AIBehaviorRolloutResponse;
}

export interface SetBehaviorRolloutOptions {
  organizationId: string;
  prisma: PrismaClient;
  log: FastifyBaseLogger;
  mode: AIBehaviorRolloutMode;
  client?: Pick<AIClient, "getBehaviorStatus" | "setBehaviorRollout">;
  trigger?: string;
}

/**
 * يغيّر وضع تشغيل موديل السلوك.
 *
 * الـ AI service هو المسؤول عن تأكيد إن الموديل متاح ومؤهل. الحارس المحلي
 * هنا دفاع بالعمق بس: ما بيحاولش يفعّل موديل مش جاهز، والقرار النهائي للـ AI.
 *
 * ما فيش عمود rollout في قاعدة البيانات — وضع التشغيل مصدره الوحيد هو الـ AI
 * service، فما فيش مصدر حقيقة تاني.
 */
export async function setOrganizationBehaviorRollout(
  options: SetBehaviorRolloutOptions,
): Promise<SetBehaviorRolloutResult> {
  const { prisma, log, mode } = options;
  const client = options.client ?? aiClient;
  const trigger = options.trigger ?? "unspecified";
  const organizationId = options.organizationId?.trim() ?? "";

  if (!organizationId) {
    return { organizationId, outcome: "not_found" };
  }

  let organization: { id: string } | null;
  try {
    organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      "Behavior rollout change could not read the organization",
    );
    return { organizationId, outcome: "error", error: BEHAVIOR_GENERIC_ERROR };
  }

  if (!organization) {
    return { organizationId, outcome: "not_found" };
  }

  let ai: AIBehaviorStatusResponse;
  try {
    ai = await client.getBehaviorStatus(organizationId);
  } catch (error) {
    return {
      organizationId,
      outcome: "unavailable",
      error: describeBehaviorError(error),
    };
  }

  if (mode === "active") {
    const blockers: string[] = [];
    if (ai.trainingStatus !== "ready") {
      blockers.push(`training_status=${ai.trainingStatus}`);
    }
    if (!ai.modelReady) blockers.push("model_artifact_missing");
    if (!ai.evaluated) blockers.push("not_evaluated");
    if (!ai.evaluationPassed) blockers.push("evaluation_failed");

    if (blockers.length > 0) {
      return {
        organizationId,
        outcome: "refused",
        rolloutMode: ai.rolloutMode,
        reason: `behavior model cannot be activated: ${blockers.join(", ")}`,
        ai,
      };
    }
  }

  let response: AIBehaviorRolloutResponse;
  try {
    response = await client.setBehaviorRollout(organizationId, mode);
  } catch (error) {
    return {
      organizationId,
      outcome: "unavailable",
      error: describeBehaviorError(error),
      ai,
    };
  }

  if (!response.success) {
    return {
      organizationId,
      outcome: "refused",
      rolloutMode: ai.rolloutMode,
      reason: response.reason ?? "AI service refused the rollout change",
      ai,
      response,
    };
  }

  log.info(
    { organizationId, trigger, mode: response.rolloutMode },
    "Behavior model rollout mode changed",
  );

  return {
    organizationId,
    outcome: "applied",
    rolloutMode: response.rolloutMode,
    ai,
    response,
  };
}
