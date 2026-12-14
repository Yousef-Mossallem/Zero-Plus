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

import type { AIModelStatus, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger } from 'fastify'

import {
  AIClientError,
  aiClient,
  type AIClient,
  type AIModelSize,
  type AIProvisioningStatus,
} from '../../lib/ai.client.js'

/** الحالات اللي مسموح نبدأ منها محاولة تجهيز جديدة */
const CLAIMABLE_STATUSES: readonly AIModelStatus[] = ['NONE', 'FAILED']

/** الحالات اللي معناها إن عملية تجهيز شغالة بالفعل */
const IN_PROGRESS_STATUSES: readonly AIModelStatus[] = ['PENDING', 'TRAINING']

const VALID_SIZES: ReadonlySet<string> = new Set<AIModelSize>([
  'small',
  'medium',
  'large',
])

const MAX_ERROR_LENGTH = 200

const GENERIC_ERROR = 'AI provisioning request failed'

export type EnsureOrganizationAIModelOutcome =
  /** الموديل جاهز — ولا كتابة ولا طلب HTTP */
  | 'ready'
  /** PENDING/TRAINING — طلب شغال بالفعل */
  | 'in_progress'
  /** الشركة غير موجودة — ما نبعتش أي طلب */
  | 'not_found'
  /** متصل تاني حجز الطلب قبلنا */
  | 'claim_lost'
  /** الـ AI service قبل الطلب */
  | 'requested'
  /** فشل قاطع — الحالة اترجّعت FAILED */
  | 'failed'
  /** النتيجة غير محسومة — سيبنا الحالة PENDING */
  | 'uncertain'
  /** خطأ غير متوقع (قاعدة البيانات غالبًا) — ما تبعتش طلب */
  | 'error'

export interface EnsureOrganizationAIModelResult {
  organizationId: string
  outcome: EnsureOrganizationAIModelOutcome
  /** true لو الدالة دي هي اللي حجزت الطلب (updateMany عدّل صف واحد) */
  claimed: boolean
  aiStatus?: AIProvisioningStatus
  error?: string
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
) => void

export interface EnsureOrganizationAIModelOptions {
  organizationId: string
  /** الـ root Prisma client — مش TransactionClient */
  prisma: PrismaClient
  log: FastifyBaseLogger
  /** سبب الاستدعاء (للـ tracing في اللوج بس) */
  trigger?: string
  /** للاختبارات — الافتراضي هو الـ aiClient المركزي */
  client?: Pick<AIClient, 'requestProvisioning'>
  /** إشعار اختياري بتغيّر الحالة (بيتنفّذ بعد نجاح الكتابة في الـ DB) */
  onStatusChange?: OrganizationAiStatusListener
}

function notifyStatusChange(
  listener: OrganizationAiStatusListener | undefined,
  organizationId: string,
  status: AIModelStatus,
  log: FastifyBaseLogger,
  error?: string | null,
): void {
  if (!listener) return

  try {
    listener(organizationId, status, error)
  } catch (err) {
    // المستمع ما يقدرش يكسر دورة حياة التجهيز
    log.warn(
      { err, organizationId },
      'Organization AI status listener failed',
    )
  }
}

function toAIModelSize(
  sizeProfile: string | null | undefined,
): AIModelSize | undefined {
  const normalized = sizeProfile?.trim().toLowerCase()
  return normalized && VALID_SIZES.has(normalized)
    ? (normalized as AIModelSize)
    : undefined
}

/** رسالة آمنة للتخزين في aiModelLastError (من غير أي secrets) */
function describeProvisioningError(error: unknown): string {
  if (error instanceof AIClientError) {
    return `${error.code}: ${error.message}`.slice(0, MAX_ERROR_LENGTH)
  }
  return GENERIC_ERROR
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
    (error.code === 'AI_TIMEOUT' || error.code === 'AI_INVALID_RESPONSE')
  )
}

function errorCode(error: unknown): string | undefined {
  return error instanceof AIClientError ? error.code : undefined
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
  const { prisma, log } = options
  const trigger = options.trigger ?? 'unspecified'
  const client = options.client ?? aiClient
  const organizationId = options.organizationId?.trim() ?? ''

  if (!organizationId) {
    log.warn(
      { trigger },
      'Organization AI provisioning skipped: empty organizationId',
    )
    return { organizationId, outcome: 'not_found', claimed: false }
  }

  let claimed = false

  try {
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { aiModelStatus: true, sizeProfile: true },
    })

    if (!organization) {
      log.warn(
        { organizationId, trigger },
        'Organization AI provisioning skipped: organization not found',
      )
      return { organizationId, outcome: 'not_found', claimed: false }
    }

    if (organization.aiModelStatus === 'READY') {
      return { organizationId, outcome: 'ready', claimed: false }
    }

    if (IN_PROGRESS_STATUSES.includes(organization.aiModelStatus)) {
      return { organizationId, outcome: 'in_progress', claimed: false }
    }

    // claim ذري: صف واحد بس اللي يتعدل، فأول من يوصل هو صاحب الطلب.
    const claimedAt = new Date()
    const claim = await prisma.organization.updateMany({
      where: {
        id: organizationId,
        aiModelStatus: { in: [...CLAIMABLE_STATUSES] },
      },
      data: {
        aiModelStatus: 'PENDING',
        aiModelRequestedAt: claimedAt,
        aiModelLastError: null,
        aiModelAttempts: { increment: 1 },
      },
    })

    if (claim.count !== 1) {
      return { organizationId, outcome: 'claim_lost', claimed: false }
    }

    claimed = true
    notifyStatusChange(options.onStatusChange, organizationId, 'PENDING', log)
    const size = toAIModelSize(organization.sizeProfile)

    try {
      const response = await client.requestProvisioning(organizationId, size)

      log.info(
        {
          organizationId,
          trigger,
          aiStatus: response.status,
          size: response.size ?? size ?? null,
        },
        'Organization AI model provisioning requested',
      )

      return {
        organizationId,
        outcome: 'requested',
        claimed: true,
        aiStatus: response.status,
      }
    } catch (error) {
      const message = describeProvisioningError(error)

      if (isUncertainOutcome(error)) {
        log.warn(
          {
            organizationId,
            trigger,
            code: errorCode(error),
            err: error,
          },
          'Organization AI provisioning outcome is uncertain; leaving organization PENDING',
        )
        return {
          organizationId,
          outcome: 'uncertain',
          claimed: true,
          error: message,
        }
      }

      // فشل قاطع: نرجّع FAILED بشرط إن الـ claim لسه بتاعنا، فما نكتبش فوق
      // حالة أحدث (TRAINING/READY أو محاولة تانية حجزت بعدنا).
      const rollback = await prisma.organization.updateMany({
        where: {
          id: organizationId,
          aiModelStatus: 'PENDING',
          aiModelRequestedAt: claimedAt,
        },
        data: {
          aiModelStatus: 'FAILED',
          aiModelLastError: message,
        },
      })

      log.warn(
        {
          organizationId,
          trigger,
          code: errorCode(error),
          rolledBack: rollback.count === 1,
          err: error,
        },
        'Organization AI provisioning request failed; organization marked FAILED',
      )

      // ما نبلّغش بـ FAILED إلا لو كتابتنا هي اللي عدّلت الصف فعلًا
      if (rollback.count === 1) {
        notifyStatusChange(
          options.onStatusChange,
          organizationId,
          'FAILED',
          log,
          message,
        )
      }

      return {
        organizationId,
        outcome: 'failed',
        claimed: true,
        error: message,
      }
    }
  } catch (error) {
    log.warn(
      { organizationId, trigger, err: error },
      'Organization AI provisioning guarantee failed unexpectedly',
    )
    return {
      organizationId,
      outcome: 'error',
      claimed,
      error: GENERIC_ERROR,
    }
  }
}
