/**
 * src/health/origin.ts
 * ==================================================================
 * فحص صحة الأصل المحلي (Origin) على سيرفر العميل
 *
 * يطلب ZP_ORIGIN_HEALTH_URL (أو URL ممرَّر) ويقيس:
 *   - originOk
 *   - originLatMs
 *   - originStatusCode
 *   - originError (مختصر)
 *
 * لا يرمي exception للمسار العادي — يرجع نتيجة واضحة دائمًا
 * ==================================================================
 */

import type { AgentConfig } from '../config.js'
import type { Logger } from '../logger.js'
import { createLogger } from '../logger.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type OriginProbeResult = {
  originOk: boolean
  originLatMs: number | null
  originStatusCode: number | null
  originError: string | null
  /** URL الذي تم طلبه فعليًا */
  url: string | null
  /** GET افتراضيًا */
  method: string
  /** متى انتهت المحاولة */
  checkedAt: string
  /** true لو مفيش URL مضبوط — الفحص متتخطّى مش فاشل */
  skipped: boolean
}

export type ProbeOriginOptions = {
  /** يتغلب على config إن وُجد */
  url?: string | null
  /** ثواني؛ افتراضي من config أو 5 */
  timeoutSec?: number
  method?: 'GET' | 'HEAD' | 'OPTIONS'
  /**
   * أكواد تُعتبر نجاحًا — افتراضي كل 2xx
   * مثال: [200, 204, 401] لو health ورا auth
   */
  okStatuses?: number[]
  /**
   * إن true: أي استجابة HTTP (حتى 500) = originOk من ناحية «السيرفر بيرد»
   * مفيد لو endpoint الصحة مش جاهز بعد
   */
  anyHttpMeansUp?: boolean
  /** جسم صغير للتشخيص (مقصوص) */
  includeBodySnippet?: boolean
  signal?: AbortSignal
  logger?: Logger
  /**
   * TLS غير موثّق — للـ localhost بشهادة ذاتية فقط
   * يفضّل false في الإنتاج
   */
  tlsInsecure?: boolean
}

const DEFAULT_TIMEOUT_SEC = 5
const MAX_ERROR_LEN = 180
const MAX_BODY_SNIPPET = 120

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString()
}

function clampTimeoutSec(n: number | undefined, fallback: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback
  return Math.min(60, Math.max(1, Math.round(n)))
}

function cleanError(msg: string): string {
  const t = msg.replace(/\s+/g, ' ').trim()
  if (!t) return 'unknown_error'
  return t.length > MAX_ERROR_LEN ? `${t.slice(0, MAX_ERROR_LEN)}…` : t
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: string }).name === 'AbortError'
  )
}

function statusIsOk(status: number, okStatuses?: number[]): boolean {
  if (okStatuses && okStatuses.length > 0) return okStatuses.includes(status)
  return status >= 200 && status < 300
}

function skippedResult(method: string): OriginProbeResult {
  return {
    originOk: false,
    originLatMs: null,
    originStatusCode: null,
    originError: null,
    url: null,
    method,
    checkedAt: nowIso(),
    skipped: true,
  }
}

function failResult(
  url: string,
  method: string,
  started: number,
  error: string,
  status: number | null = null,
): OriginProbeResult {
  return {
    originOk: false,
    originLatMs: Math.max(0, Date.now() - started),
    originStatusCode: status,
    originError: cleanError(error),
    url,
    method,
    checkedAt: nowIso(),
    skipped: false,
  }
}

async function getInsecureDispatcher(): Promise<unknown | undefined> {
  try {
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const undici = require('undici') as {
      Agent: new (opts: { connect: { rejectUnauthorized: boolean } }) => unknown
    }
    return new undici.Agent({ connect: { rejectUnauthorized: false } })
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------
// Core probe
// ------------------------------------------------------------------

/**
 * فحص مباشر لـ URL
 */
export async function probeOriginUrl(
  url: string,
  options: ProbeOriginOptions = {},
): Promise<OriginProbeResult> {
  const log =
    options.logger?.withComponent?.('health.origin') ??
    options.logger ??
    createLogger('health.origin')

  const method = options.method ?? 'GET'
  const trimmed = url.trim()
  if (!trimmed) return skippedResult(method)

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return failResult(trimmed, method, Date.now(), 'invalid origin URL')
  }

  // منع طلبات غير محلية بالغلط في الإعداد الافتراضي؟ لا — المسوق يختار URL
  // لكن نمنع protocol غريب
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return failResult(
      trimmed,
      method,
      Date.now(),
      `unsupported protocol ${parsed.protocol}`,
    )
  }

  const timeoutSec = clampTimeoutSec(options.timeoutSec, DEFAULT_TIMEOUT_SEC)
  const timeoutMs = timeoutSec * 1000
  const started = Date.now()

  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) {
      return failResult(trimmed, method, started, 'aborted')
    }
    options.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const init: RequestInit & { dispatcher?: unknown } = {
      method,
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        Accept: '*/*',
        'User-Agent': 'ZeroPlus-Agent-OriginProbe/0.6',
        'Cache-Control': 'no-cache',
      },
    }

    if (options.tlsInsecure && parsed.protocol === 'https:') {
      const dispatcher = await getInsecureDispatcher()
      if (dispatcher) Object.assign(init, { dispatcher })
      else log.warn('tlsInsecure requested but undici Agent unavailable')
    }

    const res = await fetch(trimmed, init)
    const originLatMs = Math.max(0, Date.now() - started)
    const status = res.status

    // استهلك الجسم بخفّة عشان keep-alive / sockets
    let snippet: string | null = null
    try {
      const text = await res.text()
      if (options.includeBodySnippet && text) {
        snippet = text.replace(/\s+/g, ' ').trim().slice(0, MAX_BODY_SNIPPET)
      }
    } catch {
      // ignore body errors
    }

    const okHttp = statusIsOk(status, options.okStatuses)
    const originOk = options.anyHttpMeansUp ? true : okHttp

    const result: OriginProbeResult = {
      originOk,
      originLatMs,
      originStatusCode: status,
      originError: originOk
        ? null
        : cleanError(
            snippet
              ? `HTTP ${status}: ${snippet}`
              : `HTTP ${status}`,
          ),
      url: trimmed,
      method,
      checkedAt: nowIso(),
      skipped: false,
    }

    log.debug('origin probe done', {
      url: trimmed,
      originOk,
      originLatMs,
      status,
    })

    return result
  } catch (err) {
    const originLatMs = Math.max(0, Date.now() - started)
    if (isAbortError(err)) {
      const msg = options.signal?.aborted
        ? 'aborted'
        : `timeout after ${timeoutSec}s`
      return {
        originOk: false,
        originLatMs,
        originStatusCode: null,
        originError: cleanError(msg),
        url: trimmed,
        method,
        checkedAt: nowIso(),
        skipped: false,
      }
    }
    const message = err instanceof Error ? err.message : String(err)
    return {
      originOk: false,
      originLatMs,
      originStatusCode: null,
      originError: cleanError(message),
      url: trimmed,
      method,
      checkedAt: nowIso(),
      skipped: false,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * الفحص المعتاد من إعدادات الـ Agent
 */
export async function probeOrigin(
  config: AgentConfig,
  options: Omit<ProbeOriginOptions, 'url' | 'timeoutSec' | 'tlsInsecure'> & {
    url?: string | null
    timeoutSec?: number
    tlsInsecure?: boolean
  } = {},
): Promise<OriginProbeResult> {
  const url =
    (options.url !== undefined ? options.url : config.originHealthUrl)?.trim() ||
    null

  if (!url) {
    return skippedResult(options.method ?? 'GET')
  }

  return probeOriginUrl(url, {
    ...options,
    url,
    timeoutSec:
      options.timeoutSec ?? config.originTimeoutSec ?? DEFAULT_TIMEOUT_SEC,
    tlsInsecure: options.tlsInsecure ?? config.tlsInsecure,
  })
}

/**
 * حقول جاهزة لـ heartbeat/payload
 * skipped → لا نرسل originOk=false كإنذار كاذب إن حابب soft mode
 */
export function originToPayloadFields(
  result: OriginProbeResult,
  opts: { includeWhenSkipped?: boolean } = {},
): {
  originOk?: boolean
  originLatMs?: number | null
  originStatusCode?: number | null
  originError?: string | null
} {
  if (result.skipped && !opts.includeWhenSkipped) {
    return {}
  }
  return {
    originOk: result.originOk,
    originLatMs: result.originLatMs,
    originStatusCode: result.originStatusCode,
    originError: result.originError,
  }
}

/**
 * هل النتيجة تعني «الأصل مش بيرد» بشكل يستحق تحذير السعة؟
 */
export function isOriginUnhealthy(result: OriginProbeResult): boolean {
  if (result.skipped) return false
  return !result.originOk
}

export default {
  probeOrigin,
  probeOriginUrl,
  originToPayloadFields,
  isOriginUnhealthy,
}