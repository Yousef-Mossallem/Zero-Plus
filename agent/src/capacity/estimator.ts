/**
 * src/capacity/estimator.ts
 * ==================================================================
 * تقدير suggestedMaxRps من حمل الجهاز — دقة أولًا، وإن مال يميل للتقليل البسيط
 *
 * مش مسؤول عن:
 *   - تفعيل الطابور / Challenge / BLOCK
 *   - قرار GUARD النهائي (ده باك / جتواي)
 *
 * مسؤول عن:
 *   - رقم واحد حذر: أقصى RPS معقول لهذا السيرفر *الآن*
 *   - بناءً على CPU / RAM / load / (اختياري) latency الأصل وعدد الأنوية
 * ==================================================================
 */

import type { HardwareInfo, UtilizationInfo } from '../metrics/types.js'
import type { OriginProbeResult } from '../health/origin.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type CapacityInput = {
  utilization: UtilizationInfo | null | undefined
  hardware?: HardwareInfo | null | undefined
  /** عدد أنوية منطقية — من hardware أو identity.cpuCount */
  cpuCores?: number | null
  origin?: Pick<
    OriginProbeResult,
    'originOk' | 'originLatMs' | 'skipped'
  > | null
  /**
   * RPS أساسي يدوي إن عرف cap السيرفر من تجربة سابقة
   * (يُعدَّل بالضواغط؛ لا يُتجاوز بدون headroom)
   */
  baselineRps?: number | null
  /** آخر suggested أُرسل — لتلطيف القفزات بين النبضات */
  previousSuggestedRps?: number | null
}

export type CapacityEstimate = {
  /** القيمة المرسلة في النبضة */
  suggestedMaxRps: number
  /** قبل الـ clamp النهائي والتلطيف */
  rawRps: number
  /** أصغر حد فرضته الضواغط */
  bindingConstraint: CapacityConstraint
  /** عوامل 0–1 بعد الحساب */
  factors: CapacityFactors
  /** تفاصيل للوج / التشخيص */
  breakdown: CapacityBreakdown
}

export type CapacityConstraint =
  | 'baseline'
  | 'cpu'
  | 'ram'
  | 'load'
  | 'origin_latency'
  | 'origin_down'
  | 'floor'
  | 'unknown'

export type CapacityFactors = {
  cpu: number
  ram: number
  load: number
  origin: number
}

export type CapacityBreakdown = {
  cpuCoresUsed: number
  cpuPercent: number | null
  ramPercent: number | null
  loadAvg1m: number | null
  originLatMs: number | null
  originOk: boolean | null
  baselineRps: number
  headroom: number
}

export type CapacityEstimatorOptions = {
  /**
   * RPS لكل نواة منطقية عند حمل منخفض (نقطة انطلاق تجريبية محافظة)
   * ليس رقم تسويقي — يُضبط بالخبرة لاحقًا
   */
  rpsPerCore?: number
  /** حد أدنى مطلق لـ suggestedMaxRps */
  floorRps?: number
  /** حد أقصى مطلق (حماية من أرقام خيالية) */
  ceilRps?: number
  /**
   * headroom عام يُضرب في الناتج النهائي (0.85 = اترك ~15% هامش)
   * افتراضي محافظة خفيفة
   */
  headroom?: number
  /**
   * فوق هذه النسبة CPU يبدأ التخفيض القوي (0–100)
   */
  cpuSoftLimit?: number
  cpuHardLimit?: number
  ramSoftLimit?: number
  ramHardLimit?: number
  /**
   * loadAvg1m / cores — فوق soft يُخفَّض
   */
  loadSoftRatio?: number
  loadHardRatio?: number
  /** ms — فوق soft يُخفَّض عامل الأصل */
  originLatSoftMs?: number
  originLatHardMs?: number
  /**
   * أقصى نسبة تغيّر من previousSuggestedRps في نبضة واحدة (0–1)
   * 0.35 = لا يقفز أكثر من 35% لأعلى أو لأسفل فجأة
   */
  maxStepFraction?: number
  /** إن true وorigin فاشل (غير skipped) → خفض حاد */
  penalizeOriginDown?: boolean
}

// ------------------------------------------------------------------
// Defaults — محافظة خفيفة، مش تهويل
// ------------------------------------------------------------------

const DEFAULTS: Required<CapacityEstimatorOptions> = {
  // نقطة انطلاق معتدلة-محافظة؛ الدقة تيجي من الضواغط مش من رقم ضخم
  rpsPerCore: 40,
  floorRps: 5,
  ceilRps: 50_000,
  headroom: 0.88,
  cpuSoftLimit: 55,
  cpuHardLimit: 88,
  ramSoftLimit: 70,
  ramHardLimit: 92,
  loadSoftRatio: 0.85,
  loadHardRatio: 1.6,
  originLatSoftMs: 150,
  originLatHardMs: 800,
  maxStepFraction: 0.4,
  penalizeOriginDown: true,
}

// ------------------------------------------------------------------
// Math helpers
// ------------------------------------------------------------------

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

function finiteOrNull(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

/**
 * عامل 1 تحت soft، وينزل لـ 0 عند hard، وبينهم منحنى سلس (smoothstep عكسي)
 * فوق hard → 0
 */
function pressureFactor(
  value: number | null,
  soft: number,
  hard: number,
): number {
  if (value === null) return 1 // نقص القياس ≠ عقاب (ما نقلّلش من غير دليل)
  if (value <= soft) return 1
  if (value >= hard) return 0
  const t = (value - soft) / (hard - soft)
  // smoothstep: 3t² - 2t³ — نزول تدريجي مش خطي قاسي
  const s = t * t * (3 - 2 * t)
  return clamp(1 - s, 0, 1)
}

function minConstraint(
  pairs: Array<{ name: CapacityConstraint; factor: number }>,
): CapacityConstraint {
  let best: CapacityConstraint = 'baseline'
  let bestF = Infinity
  for (const p of pairs) {
    if (p.factor < bestF) {
      bestF = p.factor
      best = p.name
    }
  }
  return best
}

// ------------------------------------------------------------------
// Core
// ------------------------------------------------------------------

/**
 * تقدير suggestedMaxRps
 */
export function estimateCapacity(
  input: CapacityInput,
  options: CapacityEstimatorOptions = {},
): CapacityEstimate {
  const opt = { ...DEFAULTS, ...options }

  const u = input.utilization
  const cpuPercent = finiteOrNull(u?.cpuPercent ?? null)
  const ramPercent = finiteOrNull(u?.ramPercent ?? null)
  const loadAvg1m = finiteOrNull(u?.loadAvg1m ?? null)

  const coresFromHw = finiteOrNull(input.hardware?.cpuCores ?? null)
  const coresFromInput = finiteOrNull(input.cpuCores ?? null)
  const cpuCoresUsed = Math.max(
    1,
    Math.round(coresFromInput ?? coresFromHw ?? 1),
  )

  const baselineFromUser = finiteOrNull(input.baselineRps ?? null)
  const baselineRps =
    baselineFromUser !== null && baselineFromUser > 0
      ? baselineFromUser
      : cpuCoresUsed * opt.rpsPerCore

  // —— عوامل الضغط ——
  const cpuFactor = pressureFactor(
    cpuPercent,
    opt.cpuSoftLimit,
    opt.cpuHardLimit,
  )

  const ramFactor = pressureFactor(
    ramPercent,
    opt.ramSoftLimit,
    opt.ramHardLimit,
  )

  // load بالنسبة لعدد الأنوية
  const loadRatio =
    loadAvg1m !== null ? loadAvg1m / cpuCoresUsed : null
  const loadFactor = pressureFactor(
    loadRatio,
    opt.loadSoftRatio,
    opt.loadHardRatio,
  )

  // الأصل
  let originFactor = 1
  let originLatMs: number | null = null
  let originOk: boolean | null = null

  const origin = input.origin
  if (origin && !origin.skipped) {
    originOk = origin.originOk
    originLatMs = finiteOrNull(origin.originLatMs)
    if (!origin.originOk && opt.penalizeOriginDown) {
      // الأصل واقع: نقترح سعة منخفضة جدًا لكن مش صفر إجباري
      originFactor = Math.min(originFactor, 0.15)
    } else if (originLatMs !== null) {
      originFactor = pressureFactor(
        originLatMs,
        opt.originLatSoftMs,
        opt.originLatHardMs,
      )
    }
  }

  const factors: CapacityFactors = {
    cpu: cpuFactor,
    ram: ramFactor,
    load: loadFactor,
    origin: originFactor,
  }

  // الناتج = baseline × أصغر عامل × headroom
  // ضرب كل العوامل معًا يعاقب مرتين على نفس الضغط المترابط (CPU+load)
  // لذلك نأخذ الحد الأدنى (أضيق عنق زجاجة) — أدق وأقل مبالغة
  const bottleneck = Math.min(cpuFactor, ramFactor, loadFactor, originFactor)
  const bindingConstraint =
    bottleneck >= 0.999
      ? 'baseline'
      : minConstraint([
          { name: 'cpu', factor: cpuFactor },
          { name: 'ram', factor: ramFactor },
          { name: 'load', factor: loadFactor },
          {
            name: originOk === false ? 'origin_down' : 'origin_latency',
            factor: originFactor,
          },
        ])

  let rawRps = baselineRps * bottleneck * opt.headroom

  // تلطيف القفزات مقابل القيمة السابقة (يمنع ترجيح الداشبورد)
  const prev = finiteOrNull(input.previousSuggestedRps ?? null)
  if (prev !== null && prev > 0 && opt.maxStepFraction > 0) {
    const maxUp = prev * (1 + opt.maxStepFraction)
    const maxDown = prev * (1 - opt.maxStepFraction)
    rawRps = clamp(rawRps, maxDown, maxUp)
  }

  let suggestedMaxRps = Math.round(rawRps)
  suggestedMaxRps = clamp(suggestedMaxRps, opt.floorRps, opt.ceilRps)

  // لو كل الضواغط صفر تقريبًا — floor
  if (bottleneck <= 0.02 && suggestedMaxRps === opt.floorRps) {
    // binding already set
  }

  const breakdown: CapacityBreakdown = {
    cpuCoresUsed,
    cpuPercent,
    ramPercent,
    loadAvg1m,
    originLatMs,
    originOk,
    baselineRps: Math.round(baselineRps * 100) / 100,
    headroom: opt.headroom,
  }

  return {
    suggestedMaxRps,
    rawRps: Math.round(rawRps * 100) / 100,
    bindingConstraint:
      suggestedMaxRps <= opt.floorRps && bottleneck < 0.5
        ? bindingConstraint
        : suggestedMaxRps <= opt.floorRps
          ? 'floor'
          : bindingConstraint,
    factors,
    breakdown,
  }
}

/**
 * اختصار: رقم واحد للنبضة
 */
export function estimateSuggestedMaxRps(
  input: CapacityInput,
  options?: CapacityEstimatorOptions,
): number {
  return estimateCapacity(input, options).suggestedMaxRps
}

export default {
  estimateCapacity,
  estimateSuggestedMaxRps,
}