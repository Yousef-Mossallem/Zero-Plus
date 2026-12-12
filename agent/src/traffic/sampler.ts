/**
 * src/traffic/sampler.ts
 * ==================================================================
 * تحويل عدادات الشبكة التراكمية → معدلات (bytes/s)
 *
 * المدخل: قراءتان من metrics/net (NetCountersReading) + فرق الزمن
 * المخرج: netRxBytesPs / netTxBytesPs (+ اختياري استغلال الخط)
 *
 * يحمي من:
 *   - elapsed = 0 أو سالب
 *   - counterReset / عدّاد رجع للخلف
 *   - قيم غير finite
 *   - قفزات غير منطقية (اختياري clamp)
 *
 * لا يقرأ النظام بنفسه — يعتمد على net.ts / collector
 * ==================================================================
 */

import type { NetCountersReading, NetCounterBaseline } from '../metrics/types.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type TrafficSample = {
  /** بايت/ثانية استقبال على الواجهة المقاسة */
  netRxBytesPs: number | null
  /** بايت/ثانية إرسال */
  netTxBytesPs: number | null
  /** بايت/ثانية إجمالي (rx+tx) */
  netBytesPs: number | null
  /** اسم الواجهة */
  netInterface: string | null
  /** مدة العيّنة بالثواني (الفرق الزمني المستخدم) */
  sampleSec: number | null
  /** فرق البايتات الخام في الفترة */
  deltaRxBytes: number | null
  deltaTxBytes: number | null
  /**
   * نسبة استغلال تقديري للينك 0–100 إن وُجدت linkSpeedMbps
   * (على أساس إجمالي rx+tx مقابل سعة ثنائية الاتجاه تقريبية)
   */
  linkUtilPercent: number | null
  /** سرعة الكارت Mbps من القراءة الحالية */
  linkSpeedMbps: number | null
  /** true لو لم يُحسب معدل بسبب reset أو زمن غير صالح */
  invalid: boolean
  /** سبب عدم الحساب */
  invalidReason: TrafficInvalidReason | null
  /** هل اكتشفنا counterReset من القراءة الحالية أو من المقارنة */
  counterReset: boolean
}

export type TrafficInvalidReason =
  | 'missing_previous'
  | 'missing_counters'
  | 'counter_reset'
  | 'non_positive_elapsed'
  | 'clock_went_backwards'
  | 'iface_changed'
  | 'no_finite_rate'

export type SampleTrafficInput = {
  previous: NetCountersReading | NetCounterBaseline | null | undefined
  current: NetCountersReading
  /**
   * زمن القراءة السابقة ms (Date.now أو timestamp محفوظ)
   * إن لم يُمرَّر نحاول من previous.at / current.at
   */
  previousAtMs?: number | null
  currentAtMs?: number | null
  /**
   * أقصى معدل معقول بايت/ث — فوقها نعتبر القراءة مشبوهة (null)
   * افتراضي ~ 100 Gbit/s
   */
  maxBytesPerSec?: number
  /**
   * عند reset: رجّع أصفار بدل null (مفيد للنبضة الأولى بعد إعادة الواجهة)
   * افتراضي false → invalid + null rates
   */
  zeroOnReset?: boolean
}

export type TrafficSamplerState = {
  previous: NetCountersReading | null
  previousAtMs: number | null
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const DEFAULT_MAX_BYTES_PS = (100_000_000_000 / 8) // 100 Gbit/s → bytes/s

function finiteNonNeg(n: unknown): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null
  return n
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

function ifaceOf(
  r: NetCountersReading | NetCounterBaseline | null | undefined,
): string | null {
  if (!r) return null
  const name = r.interfaceName
  if (typeof name !== 'string' || !name.trim()) return null
  return name.trim()
}

function sameIface(
  a: NetCountersReading | NetCounterBaseline | null | undefined,
  b: NetCountersReading | NetCounterBaseline | null | undefined,
): boolean {
  const na = ifaceOf(a)
  const nb = ifaceOf(b)
  if (!na || !nb) return false
  if (process.platform === 'win32') return na.toLowerCase() === nb.toLowerCase()
  return na === nb
}

function bytesOf(
  r: NetCountersReading | NetCounterBaseline | null | undefined,
  which: 'rx' | 'tx',
): number | null {
  if (!r) return null
  return which === 'rx' ? finiteNonNeg(r.rxBytes) : finiteNonNeg(r.txBytes)
}

function emptySample(
  partial: Partial<TrafficSample> & {
    invalid: boolean
    invalidReason: TrafficInvalidReason | null
  },
): TrafficSample {
  return {
    netRxBytesPs: null,
    netTxBytesPs: null,
    netBytesPs: null,
    netInterface: partial.netInterface ?? null,
    sampleSec: partial.sampleSec ?? null,
    deltaRxBytes: partial.deltaRxBytes ?? null,
    deltaTxBytes: partial.deltaTxBytes ?? null,
    linkUtilPercent: null,
    linkSpeedMbps: partial.linkSpeedMbps ?? null,
    invalid: partial.invalid,
    invalidReason: partial.invalidReason,
    counterReset: partial.counterReset ?? false,
  }
}

function rateFromDelta(
  delta: number | null,
  elapsedSec: number,
  maxBytesPs: number,
): number | null {
  if (delta === null) return null
  if (!(elapsedSec > 0)) return null
  const rate = delta / elapsedSec
  if (!Number.isFinite(rate) || rate < 0) return null
  if (rate > maxBytesPs) return null
  // تقريب لمنزلة معقولة بدون ضوضاء زائدة
  return Math.round(rate * 1000) / 1000
}

/**
 * استغلال الخط:
 * نفترض سعة تقريبية full-duplex ≈ linkSpeedMbps لكل اتجاه،
 * والاستخدام = (rxPs+txPs) / (2 * capacityBytesPs) — تقدير محافظ للعرض
 * إن حابب half-duplex لاحقًا يمكن ضبطه.
 */
function estimateLinkUtilPercent(
  rxPs: number | null,
  txPs: number | null,
  linkSpeedMbps: number | null,
): number | null {
  const mbps = finiteNonNeg(linkSpeedMbps)
  if (mbps === null || mbps <= 0) return null
  const capBytesPs = (mbps * 1_000_000) / 8 // bit/s → byte/s لاتجاه واحد
  if (capBytesPs <= 0) return null
  const rx = rxPs ?? 0
  const tx = txPs ?? 0
  // استخدام بالنسبة لسعة اتجاهين (full duplex)
  const util = ((rx + tx) / (2 * capBytesPs)) * 100
  if (!Number.isFinite(util) || util < 0) return null
  return Math.min(100, Math.round(util * 100) / 100)
}

function countersWentBackwards(
  prev: NetCountersReading | NetCounterBaseline,
  cur: NetCountersReading,
): boolean {
  const pairs: Array<[number | null, number | null]> = [
    [bytesOf(prev, 'rx'), bytesOf(cur, 'rx')],
    [bytesOf(prev, 'tx'), bytesOf(cur, 'tx')],
  ]
  // packets إن وُجدت على النوع الكامل
  if ('rxPackets' in prev || 'rxPackets' in cur) {
    const pr = finiteNonNeg((prev as NetCountersReading).rxPackets)
    const cr = finiteNonNeg(cur.rxPackets)
    const pt = finiteNonNeg((prev as NetCountersReading).txPackets)
    const ct = finiteNonNeg(cur.txPackets)
    pairs.push([pr, cr], [pt, ct])
  }
  return pairs.some(([p, c]) => p !== null && c !== null && c < p)
}

// ------------------------------------------------------------------
// Core API
// ------------------------------------------------------------------

/**
 * عيّنة واحدة من قراءتين متتاليتين
 */
export function sampleTraffic(input: SampleTrafficInput): TrafficSample {
  const {
    previous,
    current,
    maxBytesPerSec = DEFAULT_MAX_BYTES_PS,
    zeroOnReset = false,
  } = input

  const iface = ifaceOf(current)
  const linkSpeedMbps =
    'linkSpeedMbps' in current
      ? finiteNonNeg(current.linkSpeedMbps)
      : null

  const flaggedReset =
    'counterReset' in current ? Boolean(current.counterReset) : false

  if (!previous) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'missing_previous',
      counterReset: flaggedReset,
    })
  }

  if (!sameIface(previous, current)) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'iface_changed',
      counterReset: true,
    })
  }

  const curRx = bytesOf(current, 'rx')
  const curTx = bytesOf(current, 'tx')
  const prevRx = bytesOf(previous, 'rx')
  const prevTx = bytesOf(previous, 'tx')

  if (curRx === null && curTx === null) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'missing_counters',
      counterReset: flaggedReset,
    })
  }

  const wentBack = countersWentBackwards(previous, current)
  const reset = flaggedReset || wentBack

  if (reset) {
    if (zeroOnReset) {
      return {
        netRxBytesPs: 0,
        netTxBytesPs: 0,
        netBytesPs: 0,
        netInterface: iface,
        sampleSec: null,
        deltaRxBytes: 0,
        deltaTxBytes: 0,
        linkUtilPercent: 0,
        linkSpeedMbps,
        invalid: false,
        invalidReason: null,
        counterReset: true,
      }
    }
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'counter_reset',
      counterReset: true,
      deltaRxBytes: null,
      deltaTxBytes: null,
    })
  }

  // الزمن
  let prevMs =
    finiteNonNeg(input.previousAtMs ?? null) ??
    parseIsoMs('at' in previous ? (previous as NetCountersReading).at : null)
  let curMs =
    finiteNonNeg(input.currentAtMs ?? null) ?? parseIsoMs(current.at)

  if (prevMs === null || curMs === null) {
    // fallback: لا نقدر نحسب rate بدقة — invalid
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'non_positive_elapsed',
      counterReset: false,
    })
  }

  if (curMs < prevMs) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      invalid: true,
      invalidReason: 'clock_went_backwards',
      counterReset: false,
    })
  }

  const elapsedMs = curMs - prevMs
  const elapsedSec = elapsedMs / 1000
  if (!(elapsedSec > 0)) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      sampleSec: 0,
      invalid: true,
      invalidReason: 'non_positive_elapsed',
      counterReset: false,
    })
  }

  const deltaRx =
    prevRx !== null && curRx !== null ? curRx - prevRx : null
  const deltaTx =
    prevTx !== null && curTx !== null ? curTx - prevTx : null

  const netRxBytesPs = rateFromDelta(deltaRx, elapsedSec, maxBytesPerSec)
  const netTxBytesPs = rateFromDelta(deltaTx, elapsedSec, maxBytesPerSec)

  if (netRxBytesPs === null && netTxBytesPs === null) {
    return emptySample({
      netInterface: iface,
      linkSpeedMbps,
      sampleSec: Math.round(elapsedSec * 1000) / 1000,
      deltaRxBytes: deltaRx,
      deltaTxBytes: deltaTx,
      invalid: true,
      invalidReason: 'no_finite_rate',
      counterReset: false,
    })
  }

  const rx = netRxBytesPs ?? 0
  const tx = netTxBytesPs ?? 0
  const netBytesPs =
    netRxBytesPs !== null || netTxBytesPs !== null
      ? Math.round((rx + tx) * 1000) / 1000
      : null

  return {
    netRxBytesPs,
    netTxBytesPs,
    netBytesPs,
    netInterface: iface,
    sampleSec: Math.round(elapsedSec * 1000) / 1000,
    deltaRxBytes: deltaRx,
    deltaTxBytes: deltaTx,
    linkUtilPercent: estimateLinkUtilPercent(
      netRxBytesPs,
      netTxBytesPs,
      linkSpeedMbps,
    ),
    linkSpeedMbps,
    invalid: false,
    invalidReason: null,
    counterReset: false,
  }
}

/**
 * شكل جاهز لـ heartbeat/payload traffic snapshot
 */
export function trafficSampleToPayloadFields(sample: TrafficSample): {
  netTxBytesPs: number | null
  netRxBytesPs: number | null
  netInterface: string | null
} {
  if (sample.invalid) {
    return {
      netTxBytesPs: null,
      netRxBytesPs: null,
      netInterface: sample.netInterface,
    }
  }
  return {
    netTxBytesPs: sample.netTxBytesPs,
    netRxBytesPs: sample.netRxBytesPs,
    netInterface: sample.netInterface,
  }
}

// ------------------------------------------------------------------
// Stateful helper — يخزّن القراءة السابقة بين النبضات
// ------------------------------------------------------------------

export function createTrafficSampler(options?: {
  maxBytesPerSec?: number
  zeroOnReset?: boolean
}): {
  /** مرّر قراءة net الحالية (primary من snapshot) */
  push: (current: NetCountersReading, atMs?: number) => TrafficSample
  reset: () => void
  snapshot: () => TrafficSamplerState
} {
  let previous: NetCountersReading | null = null
  let previousAtMs: number | null = null

  return {
    push(current: NetCountersReading, atMs?: number): TrafficSample {
      const currentAtMs =
        finiteNonNeg(atMs ?? null) ?? parseIsoMs(current.at) ?? Date.now()

      const sample = sampleTraffic({
        previous,
        current,
        previousAtMs,
        currentAtMs,
        maxBytesPerSec: options?.maxBytesPerSec,
        zeroOnReset: options?.zeroOnReset,
      })

      // حدّث الخط حتى لو invalid بسبب reset — القراءة الحالية تصبح أساس الجاية
      previous = current
      previousAtMs = currentAtMs
      return sample
    },
    reset() {
      previous = null
      previousAtMs = null
    },
    snapshot() {
      return { previous, previousAtMs }
    },
  }
}

/**
 * من NetSnapshot (readAllNet): عيّن primary للـ sampler
 * يبني NetCounterBaseline[] لتمريرها لـ options.previous في net لو حابب
 */
export function toCounterBaselines(
  readings: Array<NetCountersReading | null | undefined>,
): NetCounterBaseline[] {
  const out: NetCounterBaseline[] = []
  for (const r of readings) {
    if (!r?.interfaceName) continue
    out.push({
      interfaceName: r.interfaceName,
      ifindex: 'ifindex' in r ? (r as { ifindex?: number | null }).ifindex ?? null : null,
      rxBytes: r.rxBytes,
      txBytes: r.txBytes,
      rxPackets: r.rxPackets ?? null,
      txPackets: r.txPackets ?? null,
    })
  }
  return out
}

export default {
  sampleTraffic,
  trafficSampleToPayloadFields,
  createTrafficSampler,
  toCounterBaselines,
}