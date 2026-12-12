/**
 * src/heartbeat/client.ts
 * ==================================================================
 * عميل HTTP لنبضة الـ Agent
 *   POST {apiBaseUrl}{heartbeatPath}
 *   Headers: Bearer + X-Agent-Token (من identity)
 *   Body: JSON من payload.ts
 *
 * يُرجع نجاح/فشل + nextHeartbeatSec إن وُجد في الرد
 * لا يبني الـ payload — يستقبله جاهزًا
 * ==================================================================
 */

import type { AgentConfig } from '../config.js'
import { heartbeatUrl } from '../config.js'
import type { AgentIdentity } from '../identity.js'
import { buildAuthHeaders } from '../identity.js'
import type { Logger } from '../logger.js'
import { createLogger } from '../logger.js'
import type { HeartbeatPayload } from './payload.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type HeartbeatSuccessBody = {
  /** الثواني المقترحة للانتظار قبل النبضة التالية */
  nextHeartbeatSec?: number
  ok?: boolean
  success?: boolean
  message?: string
  [key: string]: unknown
}

export type HeartbeatSendResult =
  | {
      ok: true
      status: number
      nextHeartbeatSec: number | null
      body: HeartbeatSuccessBody | null
      durationMs: number
    }
  | {
      ok: false
      status: number | null
      errorCode:
        | 'UNAUTHORIZED'
        | 'FORBIDDEN'
        | 'HTTP_ERROR'
        | 'NETWORK'
        | 'TIMEOUT'
        | 'INVALID_RESPONSE'
        | 'ABORTED'
      message: string
      durationMs: number
      bodyText?: string
    }

export type SendHeartbeatOptions = {
  config: AgentConfig
  identity: AgentIdentity
  payload: HeartbeatPayload
  /** إلغاء خارجي (إيقاف الـ loop) */
  signal?: AbortSignal
  logger?: Logger
  /**
   * عدد محاولات إضافية عند أخطاء شبكة/timeout فقط
   * الافتراضي 0 = محاولة واحدة (الـ loop يعيد في الدورة التالية)
   */
  retries?: number
  /** تأخير بين المحاولات ms */
  retryDelayMs?: number
}

// ------------------------------------------------------------------
// Internals
// ------------------------------------------------------------------

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      return
    }
    const t = setTimeout(resolve, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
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

function parseNextHeartbeatSec(body: HeartbeatSuccessBody | null): number | null {
  if (!body) return null
  const raw = body.nextHeartbeatSec
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  // حدود معقولة: 5s … 1h
  const n = Math.round(raw)
  if (n < 5) return 5
  if (n > 3600) return 3600
  return n
}

async function readBodyText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

function tryParseJson(text: string): HeartbeatSuccessBody | null {
  if (!text || !text.trim()) return null
  try {
    const v = JSON.parse(text) as unknown
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return v as HeartbeatSuccessBody
    }
    return null
  } catch {
    return null
  }
}

function mapHttpError(
  status: number,
  bodyText: string,
  durationMs: number,
): HeartbeatSendResult {
  if (status === 401) {
    return {
      ok: false,
      status,
      errorCode: 'UNAUTHORIZED',
      message: 'Invalid or missing agent token (401)',
      durationMs,
      bodyText: bodyText.slice(0, 500),
    }
  }
  if (status === 403) {
    return {
      ok: false,
      status,
      errorCode: 'FORBIDDEN',
      message: 'Agent forbidden for this server (403)',
      durationMs,
      bodyText: bodyText.slice(0, 500),
    }
  }
  return {
    ok: false,
    status,
    errorCode: 'HTTP_ERROR',
    message: `Heartbeat HTTP ${status}`,
    durationMs,
    bodyText: bodyText.slice(0, 500),
  }
}

/**
 * Node fetch لا يعطّل التحقق من TLS عبر خيار مباشر في كل الإصدارات بنفس الشكل.
 * عند tlsInsecure نستخدم undici Agent إن وُجد — وإلا تحذير + fetch عادي.
 */
async function getFetchDispatcher(
  tlsInsecure: boolean,
): Promise<unknown | undefined> {
  if (!tlsInsecure) return undefined
  try {
    const undici = await import('node:module').then((m) =>
      m.createRequire(import.meta.url)('undici'),
    ) as {
      Agent: new (opts: { connect: { rejectUnauthorized: boolean } }) => unknown
    }
    return new undici.Agent({ connect: { rejectUnauthorized: false } })
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------
// Core send (single attempt)
// ------------------------------------------------------------------

async function sendOnce(opts: {
  url: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  tlsInsecure: boolean
  signal?: AbortSignal
}): Promise<HeartbeatSendResult> {
  const started = Date.now()
  const timeoutMs = Math.max(2000, opts.timeoutMs)

  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (opts.signal) {
    if (opts.signal.aborted) {
      return {
        ok: false,
        status: null,
        errorCode: 'ABORTED',
        message: 'Heartbeat aborted before send',
        durationMs: 0,
      }
    }
    opts.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const dispatcher = await getFetchDispatcher(opts.tlsInsecure)
    const fetchInit: RequestInit = {
      method: 'POST',
      headers: opts.headers,
      body: opts.body,
      signal: controller.signal,
    }
    if (dispatcher) {
      Object.assign(fetchInit, { dispatcher })
    }

    const res = await fetch(opts.url, fetchInit)
    const durationMs = Date.now() - started
    const text = await readBodyText(res)

    if (!res.ok) {
      return mapHttpError(res.status, text, durationMs)
    }

    const body = tryParseJson(text)
    // 2xx حتى بدون JSON نعتبر نجاحًا تشغيليًا
    return {
      ok: true,
      status: res.status,
      nextHeartbeatSec: parseNextHeartbeatSec(body),
      body,
      durationMs,
    }
  } catch (err) {
    const durationMs = Date.now() - started
    if (isAbortError(err)) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          status: null,
          errorCode: 'ABORTED',
          message: 'Heartbeat aborted',
          durationMs,
        }
      }
      return {
        ok: false,
        status: null,
        errorCode: 'TIMEOUT',
        message: `Heartbeat timed out after ${timeoutMs}ms`,
        durationMs,
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      status: null,
      errorCode: 'NETWORK',
      message: `Heartbeat network error: ${message}`,
      durationMs,
    }
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onExternalAbort)
  }
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * إرسال نبضة واحدة (مع إعادة محاولة اختيارية لأخطاء الشبكة/الوقت فقط)
 */
export async function sendHeartbeat(
  options: SendHeartbeatOptions,
): Promise<HeartbeatSendResult> {
  const log =
    options.logger?.withComponent('heartbeat.client') ??
    createLogger('heartbeat.client')

  const { config, identity, payload } = options
  if (!config.apiBaseUrl) {
    return {
      ok: false,
      status: null,
      errorCode: 'NETWORK',
      message: 'ZP_API_URL is empty',
      durationMs: 0,
    }
  }
  if (!config.agentToken?.trim()) {
    return {
      ok: false,
      status: null,
      errorCode: 'UNAUTHORIZED',
      message: 'ZP_AGENT_TOKEN is empty',
      durationMs: 0,
    }
  }

  let url: string
  try {
    url = heartbeatUrl(config)
    // تحقق سريع
    // eslint-disable-next-line no-new
    new URL(url)
  } catch {
    return {
      ok: false,
      status: null,
      errorCode: 'NETWORK',
      message: `Invalid heartbeat URL from config`,
      durationMs: 0,
    }
  }

  let headers: Record<string, string>
  try {
    headers = buildAuthHeaders(config.agentToken, identity) as unknown as Record<
      string,
      string
    >
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      status: null,
      errorCode: 'UNAUTHORIZED',
      message,
      durationMs: 0,
    }
  }

  let body: string
  try {
    body = JSON.stringify(payload)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      status: null,
      errorCode: 'INVALID_RESPONSE',
      message: `Failed to serialize payload: ${message}`,
      durationMs: 0,
    }
  }

  const retries = Math.max(0, options.retries ?? 0)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 500)
  const timeoutMs = (config.httpTimeoutSec || 15) * 1000

  if (config.tlsInsecure) {
    log.warn('TLS certificate verification disabled (ZP_TLS_INSECURE)')
  }

  let attempt = 0
  let last: HeartbeatSendResult | null = null

  while (attempt <= retries) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        status: null,
        errorCode: 'ABORTED',
        message: 'Heartbeat aborted',
        durationMs: 0,
      }
    }

    log.debug('sending heartbeat', {
      url,
      attempt: attempt + 1,
      bytes: body.length,
    })

    last = await sendOnce({
      url,
      headers,
      body,
      timeoutMs,
      tlsInsecure: config.tlsInsecure,
      signal: options.signal,
    })

    if (last.ok) {
      log.info('heartbeat ok', {
        status: last.status,
        durationMs: last.durationMs,
        nextHeartbeatSec: last.nextHeartbeatSec,
      })
      return last
    }

    // لا نعيد المحاولة على 401/403 — التوكن غلط أو ملغي
    if (
      last.errorCode === 'UNAUTHORIZED' ||
      last.errorCode === 'FORBIDDEN' ||
      last.errorCode === 'ABORTED'
    ) {
      log.error('heartbeat failed (no retry)', {
        code: last.errorCode,
        status: last.status,
        message: last.message,
      })
      return last
    }

    const canRetry =
      attempt < retries &&
      (last.errorCode === 'NETWORK' || last.errorCode === 'TIMEOUT')

    log.warn('heartbeat failed', {
      code: last.errorCode,
      status: last.status,
      message: last.message,
      durationMs: last.durationMs,
      willRetry: canRetry,
    })

    if (!canRetry) return last

    attempt += 1
    try {
      await sleep(retryDelayMs * attempt, options.signal)
    } catch {
      return {
        ok: false,
        status: null,
        errorCode: 'ABORTED',
        message: 'Heartbeat aborted during retry wait',
        durationMs: last.durationMs,
      }
    }
  }

  return (
    last ?? {
      ok: false,
      status: null,
      errorCode: 'NETWORK',
      message: 'Heartbeat failed',
      durationMs: 0,
    }
  )
}

/**
 * هل الخطأ يعني إن التوكن باطل ويجب إيقاف الـ loop أو تنبيه حاد؟
 */
export function isFatalAuthError(result: HeartbeatSendResult): boolean {
  return !result.ok && (result.errorCode === 'UNAUTHORIZED' || result.errorCode === 'FORBIDDEN')
}

export default {
  sendHeartbeat,
  isFatalAuthError,
}