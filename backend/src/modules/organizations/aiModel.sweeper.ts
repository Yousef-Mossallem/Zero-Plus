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

import type { AIModelStatus, PrismaClient } from '@prisma/client'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'

import {
  AIClientError,
  aiClient,
  type AIClient,
  type AIProvisioningStatusResponse,
} from '../../lib/ai.client.js'
import { ensureOrganizationAIModel } from './organizations.ai.js'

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
} as const

export const AI_MODEL_SWEEPER_LIMITS = {
  minIntervalMs: 5_000,
  maxIntervalMs: 3_600_000,
  minAttempts: 1,
  maxAttempts: 10,
  minBatchSize: 1,
  maxBatchSize: 500,
  minStaleAfterMs: 60_000,
  maxStaleAfterMs: 86_400_000,
} as const

const MAX_ERROR_LENGTH = 200
const RETRY_TRIGGER = 'ai_model_sweeper_retry'

const IN_PROGRESS_STATUSES: readonly AIModelStatus[] = ['PENDING', 'TRAINING']

const STALE_ERROR = 'AI provisioning attempt stalled without progress'
const FAILED_ERROR_FALLBACK = 'AI service reported provisioning failure'

// ------------------------------------------------------------------
// الإعدادات
// ------------------------------------------------------------------

export interface AiModelSweeperConfig {
  enabled: boolean
  /** سبب التعطيل (آمن للّوج — من غير أي secrets) */
  disabledReason: string | null
  intervalMs: number
  maxAttempts: number
  batchSize: number
  staleAfterMs: number
}

function isFalseyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return (
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'off' ||
    normalized === 'no'
  )
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return (
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'on' ||
    normalized === 'yes'
  )
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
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
  )
  const maxAttempts = parseBoundedInt(
    env.AI_MODEL_MAX_ATTEMPTS,
    AI_MODEL_SWEEPER_DEFAULTS.maxAttempts,
    AI_MODEL_SWEEPER_LIMITS.minAttempts,
    AI_MODEL_SWEEPER_LIMITS.maxAttempts,
  )
  const batchSize = parseBoundedInt(
    env.AI_MODEL_SWEEP_BATCH_SIZE,
    AI_MODEL_SWEEPER_DEFAULTS.batchSize,
    AI_MODEL_SWEEPER_LIMITS.minBatchSize,
    AI_MODEL_SWEEPER_LIMITS.maxBatchSize,
  )
  const staleAfterMs = parseBoundedInt(
    env.AI_MODEL_STALE_AFTER_MS,
    AI_MODEL_SWEEPER_DEFAULTS.staleAfterMs,
    AI_MODEL_SWEEPER_LIMITS.minStaleAfterMs,
    AI_MODEL_SWEEPER_LIMITS.maxStaleAfterMs,
  )

  const base: Omit<AiModelSweeperConfig, 'enabled' | 'disabledReason'> = {
    intervalMs,
    maxAttempts,
    batchSize,
    staleAfterMs,
  }

  const rawEnabled = env.AI_MODEL_SWEEPER_ENABLED

  if (rawEnabled !== undefined && isFalseyFlag(rawEnabled)) {
    return {
      ...base,
      enabled: false,
      disabledReason: 'AI_MODEL_SWEEPER_ENABLED is disabled',
    }
  }

  if (!env.AI_ADMIN_API_KEY?.trim()) {
    return {
      ...base,
      enabled: false,
      disabledReason:
        'AI_ADMIN_API_KEY is not configured; AI model status synchronization is disabled',
    }
  }

  // بيئة الاختبار: ما يشتغلش إلا لو اتفعّل صراحةً
  if (rawEnabled === undefined && env.NODE_ENV === 'test') {
    return {
      ...base,
      enabled: false,
      disabledReason:
        'NODE_ENV=test and AI_MODEL_SWEEPER_ENABLED was not set explicitly',
    }
  }

  return { ...base, enabled: true, disabledReason: null }
}

// ------------------------------------------------------------------
// قرار نقي (Pure) — نفس المدخلات → نفس المخرجات
// ------------------------------------------------------------------

export type AiModelSweepDecision =
  | { action: 'none'; reason: string }
  | { action: 'set_training'; reason: string }
  | { action: 'set_ready'; reason: string }
  | { action: 'set_failed'; reason: string; error: string; retry: boolean }

export interface AiModelSweepDecisionInput {
  dbStatus: AIModelStatus
  requestedAt: Date | null
  attempts: number
  ai: AIProvisioningStatusResponse
  now: Date
  staleAfterMs: number
  maxAttempts: number
}

/** رسالة آمنة ومحدودة الطول للتخزين في aiModelLastError */
export function safeAiErrorMessage(raw: string | null | undefined): string {
  const cleaned =
    typeof raw === 'string'
      ? raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
      : ''

  if (!cleaned) return FAILED_ERROR_FALLBACK

  return `AI service reported: ${cleaned}`.slice(0, MAX_ERROR_LENGTH)
}

function resolveAiUpdatedAtMs(
  updatedAt: number | null,
  nowMs: number,
): number | null {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null
  const ms = updatedAt * 1000
  // قيمة خارج أي نافذة منطقية (مستقبل بعيد) تُتجاهل بدل ما تُفسَّر كتقدّم حديث
  if (ms > nowMs + 60_000) return null
  return ms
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
 */
export function decideAiModelSweep(
  input: AiModelSweepDecisionInput,
): AiModelSweepDecision {
  const { dbStatus, requestedAt, attempts, ai, now, staleAfterMs, maxAttempts } =
    input

  const nowMs = now.getTime()
  const aiUpdatedMs = resolveAiUpdatedAtMs(ai.updatedAt, nowMs)
  const lastProgressMs = Math.max(requestedAt?.getTime() ?? 0, aiUpdatedMs ?? 0)
  const isStale = nowMs - lastProgressMs > staleAfterMs
  const canRetry = attempts < maxAttempts

  const aiStatus = ai.status

  if (aiStatus === 'ready') {
    return { action: 'set_ready', reason: 'ai_status_ready' }
  }

  // Redis state ممكن يكون انتهى والموديل نفسه موجود على القرص.
  // model_ready هنا إشارة صريحة من الـ AI service، مش حالة مجهولة.
  if ((aiStatus === 'not_started' || aiStatus === 'none') && ai.modelReady) {
    return { action: 'set_ready', reason: 'ai_model_ready_without_state' }
  }

  if (aiStatus === 'failed') {
    return {
      action: 'set_failed',
      reason: 'ai_status_failed',
      error: safeAiErrorMessage(ai.error),
      retry: canRetry,
    }
  }

  if (aiStatus === 'training') {
    if (isStale) {
      return {
        action: 'set_failed',
        reason: 'stale_training',
        error: STALE_ERROR,
        retry: canRetry,
      }
    }
    return dbStatus === 'TRAINING'
      ? { action: 'none', reason: 'training_unchanged' }
      : { action: 'set_training', reason: 'ai_status_training' }
  }

  if (aiStatus === 'requested' || aiStatus === 'accepted') {
    if (isStale) {
      return {
        action: 'set_failed',
        reason: 'stale_requested',
        error: STALE_ERROR,
        retry: canRetry,
      }
    }
    // ما نرجّعش TRAINING لـ PENDING: نتيجة polling أقدم ما تدهس حالة أحدث
    return { action: 'none', reason: 'request_in_progress' }
  }

  // not_started / none / unknown بدون model_ready
  if (isStale) {
    return {
      action: 'set_failed',
      reason: 'stale_without_progress',
      error: STALE_ERROR,
      retry: canRetry,
    }
  }

  return { action: 'none', reason: `no_progress_status_${aiStatus}` }
}

// ------------------------------------------------------------------
// دورة مسح واحدة
// ------------------------------------------------------------------

export type AiModelSweepOrgAction =
  | 'none'
  | 'set_training'
  | 'set_ready'
  | 'set_failed'
  | 'skipped_unavailable'
  | 'skipped_config'
  | 'error'

export interface AiModelSweepOrgResult {
  organizationId: string
  action: AiModelSweepOrgAction
  reason: string
  updated: boolean
  retried: boolean
}

export interface AiModelSweepResult {
  examined: number
  updated: number
  retried: number
  skipped: number
  failed: number
  results: AiModelSweepOrgResult[]
}

export interface SweepAiModelStatusOptions {
  prisma: PrismaClient
  log: FastifyBaseLogger
  client?: Pick<AIClient, 'getProvisioningStatus' | 'requestProvisioning'>
  now?: Date
  batchSize?: number
  maxAttempts?: number
  staleAfterMs?: number
  /** يسمح بإيقاف الكتابة أثناء الإغلاق */
  shouldStop?: () => boolean
}

interface SweptOrganization {
  id: string
  aiModelStatus: AIModelStatus
  aiModelRequestedAt: Date | null
  aiModelReadyAt: Date | null
  aiModelAttempts: number
}

function isConfigError(error: unknown): boolean {
  return (
    error instanceof AIClientError &&
    (error.code === 'AI_CONFIG_ERROR' || error.code === 'AI_AUTH_ERROR')
  )
}

function describeClientError(error: unknown): string {
  if (error instanceof AIClientError) return error.code
  return 'UNKNOWN_ERROR'
}

/**
 * دورة مسح واحدة على المنظمات اللي حالتها PENDING/TRAINING.
 * ما بترميش: أي خطأ بيتسجل وبتتكمّل الدورة.
 */
export async function sweepAiModelStatus(
  options: SweepAiModelStatusOptions,
): Promise<AiModelSweepResult> {
  const { prisma, log } = options
  const client = options.client ?? aiClient
  const now = options.now ?? new Date()
  const batchSize = options.batchSize ?? AI_MODEL_SWEEPER_DEFAULTS.batchSize
  const maxAttempts = options.maxAttempts ?? AI_MODEL_SWEEPER_DEFAULTS.maxAttempts
  const staleAfterMs =
    options.staleAfterMs ?? AI_MODEL_SWEEPER_DEFAULTS.staleAfterMs
  const shouldStop = options.shouldStop ?? (() => false)

  const result: AiModelSweepResult = {
    examined: 0,
    updated: 0,
    retried: 0,
    skipped: 0,
    failed: 0,
    results: [],
  }

  let organizations: SweptOrganization[]

  try {
    organizations = await prisma.organization.findMany({
      where: { aiModelStatus: { in: [...IN_PROGRESS_STATUSES] } },
      select: {
        id: true,
        aiModelStatus: true,
        aiModelRequestedAt: true,
        aiModelReadyAt: true,
        aiModelAttempts: true,
      },
      orderBy: { aiModelRequestedAt: 'asc' },
      take: batchSize,
    })
  } catch (error) {
    log.warn({ err: error }, 'AI model sweep could not read organizations')
    return result
  }

  for (const organization of organizations) {
    if (shouldStop()) break

    result.examined++

    let aiResponse: AIProvisioningStatusResponse

    try {
      aiResponse = await client.getProvisioningStatus(organization.id)
    } catch (error) {
      // ما نعلّمش حاجة FAILED لمجرد إن الـ AI service مش متاح دلوقتي
      const action: AiModelSweepOrgAction = isConfigError(error)
        ? 'skipped_config'
        : 'skipped_unavailable'

      result.skipped++
      result.results.push({
        organizationId: organization.id,
        action,
        reason: describeClientError(error),
        updated: false,
        retried: false,
      })

      log.warn(
        {
          organizationId: organization.id,
          code: describeClientError(error),
        },
        'AI model status could not be read; organization left unchanged',
      )
      continue
    }

    // ما نكتبش أي حاجة بعد ما يبدأ الإغلاق
    if (shouldStop()) break

    const decision = decideAiModelSweep({
      dbStatus: organization.aiModelStatus,
      requestedAt: organization.aiModelRequestedAt,
      attempts: organization.aiModelAttempts,
      ai: aiResponse,
      now,
      staleAfterMs,
      maxAttempts,
    })

    if (decision.action === 'none') {
      result.results.push({
        organizationId: organization.id,
        action: 'none',
        reason: decision.reason,
        updated: false,
        retried: false,
      })
      continue
    }

    // compare-and-set: الحالة لازم تكون لسه زي ما اتقرت قبل الاستعلام
    const where = {
      id: organization.id,
      aiModelStatus: organization.aiModelStatus,
      aiModelRequestedAt: organization.aiModelRequestedAt,
    }

    let updatedCount = 0

    try {
      if (decision.action === 'set_ready') {
        const update = await prisma.organization.updateMany({
          where,
          data: {
            aiModelStatus: 'READY',
            aiModelReadyAt: organization.aiModelReadyAt ?? now,
            aiModelLastError: null,
          },
        })
        updatedCount = update.count
      } else if (decision.action === 'set_training') {
        const update = await prisma.organization.updateMany({
          where,
          data: { aiModelStatus: 'TRAINING' },
        })
        updatedCount = update.count
      } else {
        const update = await prisma.organization.updateMany({
          where,
          data: {
            aiModelStatus: 'FAILED',
            aiModelLastError: decision.error,
          },
        })
        updatedCount = update.count
      }
    } catch (error) {
      result.failed++
      result.results.push({
        organizationId: organization.id,
        action: 'error',
        reason: 'db_update_failed',
        updated: false,
        retried: false,
      })
      log.warn(
        { err: error, organizationId: organization.id },
        'AI model sweep failed to update organization',
      )
      continue
    }

    if (updatedCount !== 1) {
      // حالة أحدث اتكتبت في النص — ما نلمسش حاجة
      result.results.push({
        organizationId: organization.id,
        action: 'none',
        reason: 'state_changed_since_read',
        updated: false,
        retried: false,
      })
      continue
    }

    result.updated++
    const orgAction: AiModelSweepOrgAction =
      decision.action === 'set_ready'
        ? 'set_ready'
        : decision.action === 'set_training'
          ? 'set_training'
          : 'set_failed'

    let retried = false

    if (
      decision.action === 'set_failed' &&
      decision.retry &&
      !shouldStop()
    ) {
      const retry = await ensureOrganizationAIModel({
        organizationId: organization.id,
        prisma,
        log,
        trigger: RETRY_TRIGGER,
        client,
      })
      retried = retry.outcome === 'requested' || retry.outcome === 'uncertain'
      if (retried) result.retried++
    }

    result.results.push({
      organizationId: organization.id,
      action: orgAction,
      reason: decision.reason,
      updated: true,
      retried,
    })

    log.info(
      {
        organizationId: organization.id,
        action: orgAction,
        reason: decision.reason,
        retried,
      },
      'AI model status synchronized',
    )
  }

  return result
}

// ------------------------------------------------------------------
// الجدولة
// ------------------------------------------------------------------

export interface AiModelSweeperHandle {
  /** يوقف الجدولة وينتظر الدورة الجارية (بمهلة) */
  stop: (options?: { timeoutMs?: number }) => Promise<void>
  readonly stopped: boolean
}

export interface StartAiModelSweeperOptions {
  config?: AiModelSweeperConfig
  client?: Pick<AIClient, 'getProvisioningStatus' | 'requestProvisioning'>
  /** للاختبارات — يشغّل دورة فورية بدل الانتظار للـ interval */
  runImmediately?: boolean
}

let processSweeper: {
  fastify: FastifyInstance
  handle: AiModelSweeperHandle
} | null = null

const STOP_TIMEOUT_MS = 10_000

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
        'AI model status sweeper is already running in this process',
      )
    }
    return processSweeper.handle
  }

  const config = options.config ?? resolveAiModelSweeperConfig()
  const client = options.client ?? aiClient

  let stopped = false
  let running = false
  let inFlight: Promise<unknown> | null = null
  let timer: NodeJS.Timeout | null = null

  const runOnce = (): Promise<unknown> => {
    if (running || stopped) return Promise.resolve(null)
    running = true

    const promise = sweepAiModelStatus({
      prisma: fastify.prisma,
      log: fastify.log,
      client,
      batchSize: config.batchSize,
      maxAttempts: config.maxAttempts,
      staleAfterMs: config.staleAfterMs,
      shouldStop: () => stopped,
    })
      .catch((error: unknown) => {
        fastify.log.warn({ err: error }, 'AI model sweeper cycle failed')
        return null
      })
      .finally(() => {
        running = false
        inFlight = null
      })

    inFlight = promise
    return promise
  }

  if (config.enabled) {
    timer = setInterval(() => {
      void runOnce()
    }, config.intervalMs)
    timer.unref()

    if (options.runImmediately === true) {
      void runOnce()
    }

    fastify.log.info(
      {
        intervalMs: config.intervalMs,
        maxAttempts: config.maxAttempts,
        batchSize: config.batchSize,
        staleAfterMs: config.staleAfterMs,
      },
      'AI model status sweeper started',
    )
  } else {
    fastify.log.warn(
      { reason: config.disabledReason },
      'AI model status sweeper is disabled; AI provisioning status will not be synchronized',
    )
  }

  const handle: AiModelSweeperHandle = {
    get stopped() {
      return stopped
    },
    stop: async (stopOptions?: { timeoutMs?: number }) => {
      if (stopped) return
      stopped = true

      if (timer) {
        clearInterval(timer)
        timer = null
      }

      if (processSweeper?.handle === handle) {
        processSweeper = null
      }

      const pending = inFlight
      if (!pending) return

      const timeoutMs = stopOptions?.timeoutMs ?? STOP_TIMEOUT_MS
      let timeoutHandle: NodeJS.Timeout | null = null

      try {
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(resolve, timeoutMs)
            timeoutHandle.unref()
          }),
        ])
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      }
    },
  }

  processSweeper = { fastify, handle }
  return handle
}

/** للاختبارات — يرجّع الـ handle لو شغّال لهذه الـ instance */
export function getAiModelSweeperHandle(
  fastify: FastifyInstance,
): AiModelSweeperHandle | undefined {
  return processSweeper?.fastify === fastify ? processSweeper.handle : undefined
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
}
