/**
 * src/heartbeat/loop.ts
 * ==================================================================
 * حلقة النبض المستمرة للـ Agent
 *
 * كل دورة:
 *   1) جمع لقطات (metrics/tunnel/… — اختياري؛ الآن minimal)
 *   2) buildHeartbeatPayload / buildMinimalHeartbeatPayload
 *   3) sendHeartbeat عبر client
 *   4) الانتظار nextHeartbeatSec من الباك أو افتراضي config
 *
 * يدعم start / stop نظيف عبر AbortController
 * ==================================================================
 */

import type { AgentConfig } from '../config.js'
import type { AgentIdentity } from '../identity.js'
import type { Logger } from '../logger.js'
import { createLogger } from '../logger.js'
import {
  assertHeartbeatPayload,
  buildHeartbeatPayload,
  buildMinimalHeartbeatPayload,
  type BuildHeartbeatInput,
  type HeartbeatPayload,
  type HardwareSnapshot,
  type OriginSnapshot,
  type TrafficSnapshot,
  type TunnelSnapshot,
  type UtilizationSnapshot,
} from './payload.js'
import {
  isFatalAuthError,
  sendHeartbeat,
  type HeartbeatSendResult,
} from './client.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type HeartbeatGatherResult = {
  hardware?: HardwareSnapshot | null
  utilization?: UtilizationSnapshot | null
  traffic?: TrafficSnapshot | null
  origin?: OriginSnapshot | null
  tunnel?: TunnelSnapshot | null
  suggestedMaxRps?: number | null
  extra?: Record<string, unknown> | null
}

/**
 * دالة اختيارية يجلبها المستدعي لاحقًا (metrics/tunnel)
 * إن لم تُمرَّر → نبضة minimal
 */
export type GatherSnapshotsFn = (ctx: {
  config: AgentConfig
  identity: AgentIdentity
  signal: AbortSignal
  /** رقم الدورة بدءًا من 1 */
  tick: number
}) => Promise<HeartbeatGatherResult | null | undefined>

export type HeartbeatLoopOptions = {
  config: AgentConfig
  identity: AgentIdentity
  logger?: Logger
  /**
   * جمع بيانات حقيقية — اتركها فارغة الآن
   * لاحقًا: ربط collector / origin / tunnel
   */
  gather?: GatherSnapshotsFn
  /**
   * true (افتراضي): إن gather فشل أو رجع فاضي استخدم minimal payload
   * false: اعتبر الفشل خطأ دورة
   */
  fallbackToMinimal?: boolean
  /** أقصى انتظار بين النبضات (ثواني) */
  maxIntervalSec?: number
  /** أدنى انتظار */
  minIntervalSec?: number
  /** retries لأخطاء الشبكة داخل client */
  sendRetries?: number
  /**
   * عند 401/403:
   *  - 'stop' (افتراضي): إيقاف الحلقة
   *  - 'continue': كمّل المحاولة (غير مُستحسن)
   */
  onAuthFailure?: 'stop' | 'continue'
  /** يُستدعى بعد كل نتيجة (مراقبة / metrics داخلية) */
  onResult?: (result: HeartbeatSendResult, payload: HeartbeatPayload) => void
}

export type HeartbeatLoopHandle = {
  /** Promise تنتهي عندما تتوقف الحلقة */
  done: Promise<void>
  stop: (reason?: string) => void
  readonly running: boolean
  /** آخر nextHeartbeatSec معروف */
  readonly lastIntervalSec: number
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function clampInterval(
  sec: number,
  minSec: number,
  maxSec: number,
): number {
  if (!Number.isFinite(sec)) return minSec
  return Math.min(maxSec, Math.max(minSec, Math.round(sec)))
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: string }).name === 'AbortError'
  )
}

function defaultIntervalSec(config: AgentConfig): number {
  const n = config.heartbeatIntervalSec || 30
  return Number.isFinite(n) && n >= 5 ? n : 30
}

async function buildPayloadForTick(
  opts: HeartbeatLoopOptions,
  signal: AbortSignal,
  tick: number,
  log: Logger,
): Promise<HeartbeatPayload> {
  const fallbackToMinimal = opts.fallbackToMinimal !== false

  if (!opts.gather) {
    return buildMinimalHeartbeatPayload(opts.identity)
  }

  try {
    const snap = await opts.gather({
      config: opts.config,
      identity: opts.identity,
      signal,
      tick,
    })

    if (!snap) {
      if (fallbackToMinimal) {
        log.debug('gather returned empty — using minimal payload')
        return buildMinimalHeartbeatPayload(opts.identity)
      }
      throw new Error('gather returned empty')
    }

    const input: BuildHeartbeatInput = {
      identity: opts.identity,
      hardware: snap.hardware,
      utilization: snap.utilization,
      traffic: snap.traffic,
      origin: snap.origin,
      tunnel: snap.tunnel,
      suggestedMaxRps: snap.suggestedMaxRps,
      extra: snap.extra,
    }

    return buildHeartbeatPayload(input)
  } catch (err) {
    if (isAbortError(err)) throw err
    const message = err instanceof Error ? err.message : String(err)
    if (fallbackToMinimal) {
      log.warn('gather failed — using minimal payload', { message })
      return buildMinimalHeartbeatPayload(opts.identity)
    }
    throw err
  }
}

// ------------------------------------------------------------------
// Loop
// ------------------------------------------------------------------

/**
 * يبدأ حلقة النبض ولا يحجب — يُرجع handle للإيقاف
 */
export function startHeartbeatLoop(
  options: HeartbeatLoopOptions,
): HeartbeatLoopHandle {
  const log =
    options.logger?.withComponent('heartbeat.loop') ??
    createLogger('heartbeat.loop')

  const minIntervalSec = options.minIntervalSec ?? 5
  const maxIntervalSec = options.maxIntervalSec ?? 3600
  const onAuthFailure = options.onAuthFailure ?? 'stop'

  const ac = new AbortController()
  let running = true
  let lastIntervalSec = clampInterval(
    defaultIntervalSec(options.config),
    minIntervalSec,
    maxIntervalSec,
  )

  const stop = (reason = 'stop') => {
    if (!running) return
    running = false
    log.info('stopping heartbeat loop', { reason })
    ac.abort()
  }

  const done = (async () => {
    let tick = 0
    log.info('heartbeat loop started', {
      intervalSec: lastIntervalSec,
      hasGather: Boolean(options.gather),
      urlHint: options.config.apiBaseUrl || '(no api url)',
    })

    while (running && !ac.signal.aborted) {
      tick += 1
      const tickStarted = Date.now()

      let payload: HeartbeatPayload
      try {
        payload = await buildPayloadForTick(options, ac.signal, tick, log)
        assertHeartbeatPayload(payload)
      } catch (err) {
        if (isAbortError(err) || ac.signal.aborted) break
        const message = err instanceof Error ? err.message : String(err)
        log.error('payload build failed', { tick, message })
        // انتظر الفترة الافتراضية ثم أعد المحاولة
        try {
          await sleep(lastIntervalSec * 1000, ac.signal)
        } catch {
          break
        }
        continue
      }

      let result: HeartbeatSendResult
      try {
        result = await sendHeartbeat({
          config: options.config,
          identity: options.identity,
          payload,
          signal: ac.signal,
          logger: log,
          retries: options.sendRetries ?? 0,
        })
      } catch (err) {
        if (isAbortError(err) || ac.signal.aborted) break
        const message = err instanceof Error ? err.message : String(err)
        log.error('sendHeartbeat threw', { tick, message })
        result = {
          ok: false,
          status: null,
          errorCode: 'NETWORK',
          message,
          durationMs: Date.now() - tickStarted,
        }
      }

      try {
        options.onResult?.(result, payload)
      } catch (err) {
        log.warn('onResult handler error', {
          message: err instanceof Error ? err.message : String(err),
        })
      }

      if (result.ok) {
        if (result.nextHeartbeatSec != null) {
          lastIntervalSec = clampInterval(
            result.nextHeartbeatSec,
            minIntervalSec,
            maxIntervalSec,
          )
        } else {
          lastIntervalSec = clampInterval(
            defaultIntervalSec(options.config),
            minIntervalSec,
            maxIntervalSec,
          )
        }
        log.debug('tick ok — sleeping', {
          tick,
          sleepSec: lastIntervalSec,
          durationMs: result.durationMs,
        })
      } else {
        if (isFatalAuthError(result) && onAuthFailure === 'stop') {
          log.error('fatal auth error — stopping loop', {
            code: result.errorCode,
            message: result.message,
          })
          running = false
          break
        }
        // فشل مؤقت: حافظ على interval الحالي أو الافتراضي
        lastIntervalSec = clampInterval(
          lastIntervalSec || defaultIntervalSec(options.config),
          minIntervalSec,
          maxIntervalSec,
        )
        log.warn('tick failed — will retry after interval', {
          tick,
          code: result.errorCode,
          sleepSec: lastIntervalSec,
        })
      }

      if (!running || ac.signal.aborted) break

      // اطرح زمن التنفيذ من الانتظار حتى الإيقاع يكون أقرب للمنتظم
      const elapsed = Date.now() - tickStarted
      const sleepMs = Math.max(0, lastIntervalSec * 1000 - elapsed)
      try {
        await sleep(sleepMs, ac.signal)
      } catch {
        break
      }
    }

    running = false
    log.info('heartbeat loop exited', { ticks: tick })
  })()

  return {
    done,
    stop,
    get running() {
      return running && !ac.signal.aborted
    },
    get lastIntervalSec() {
      return lastIntervalSec
    },
  }
}

/**
 * يشغّل الحلقة وينتظر حتى stop أو خطأ قاتل (مفيد من index)
 */
export async function runHeartbeatLoop(
  options: HeartbeatLoopOptions,
): Promise<void> {
  const handle = startHeartbeatLoop(options)
  await handle.done
}

export default {
  startHeartbeatLoop,
  runHeartbeatLoop,
}