/**
 * src/metrics/cpu.ts
 * ==================================================================
 * قراءة المعالج عبر systeminformation
 * - مواصفات: model / cores / physical / speed
 * - استخدام % بعيّنة زمنية (currentLoad)
 * ==================================================================
 */

import si from 'systeminformation'
import type { CpuReadOptions, CpuReading, MetricsSource } from './types.js'
import { metricsNowIso } from './types.js'

const SOURCE: MetricsSource = 'systeminformation'

const DEFAULT_SAMPLE_MS = 400
const MIN_SAMPLE_MS = 100
const MAX_SAMPLE_MS = 5000

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function finiteOrNull(n: unknown): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return n
}

function clampPercent(n: number | null): number | null {
  if (n === null) return null
  const v = Math.round(n * 100) / 100
  return Math.min(100, Math.max(0, v))
}

function clampSampleMs(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SAMPLE_MS
  return Math.min(MAX_SAMPLE_MS, Math.max(MIN_SAMPLE_MS, Math.round(raw)))
}

function cleanModel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!s) return null
  // بعض الأنظمة ترجع "Unknown" أو فاضي بعد trim
  if (/^unknown$/i.test(s)) return null
  return s.slice(0, 128)
}

/**
 * systeminformation.cpu() أحيانًا يرجّع speed بالـ GHz كرقم عشري
 * وأحيانًا MHz — نوحّد إلى MHz بأفضل جهد
 */
function normalizeSpeedToMHz(
  speed: unknown,
  speedMin?: unknown,
  speedMax?: unknown,
): { speedMHz: number | null; speedMaxMHz: number | null } {
  const toMHz = (v: unknown): number | null => {
    const n = finiteOrNull(v)
    if (n === null || n <= 0) return null
    // إن كانت القيمة صغيرة غالبًا GHz (مثل 2.4 أو 3.1)
    if (n > 0 && n < 100) return Math.round(n * 1000)
    // غير ذلك نعتبرها MHz
    return Math.round(n)
  }

  const primary = toMHz(speed) ?? toMHz(speedMin)
  const max = toMHz(speedMax) ?? primary
  return { speedMHz: primary, speedMaxMHz: max }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ------------------------------------------------------------------
// Static-ish CPU info (model, cores, frequency)
// ------------------------------------------------------------------

export type CpuStaticInfo = {
  model: string | null
  cores: number | null
  physicalCores: number | null
  sockets: number | null
  speedMHz: number | null
  speedMaxMHz: number | null
  vendor: string | null
  brand: string | null
  flags: string | null
}

/**
 * مواصفات المعالج بدون قياس الاستخدام
 * مناسبة للتخزين مرة عند الإقلاع أو كل نبضة (رخيصة نسبيًا)
 */
export async function readCpuStatic(): Promise<CpuStaticInfo> {
  try {
    const cpu = await si.cpu()
    const speeds = normalizeSpeedToMHz(
      cpu.speed,
      // بعض الإصدارات توفّر speedMin
      (cpu as { speedMin?: number }).speedMin,
      cpu.speedMax,
    )

    const cores = finiteOrNull(cpu.cores)
    const physical = finiteOrNull(cpu.physicalCores)
    const processors = finiteOrNull(cpu.processors)

    const brand = cleanModel(cpu.brand)
    const manufacturer = cleanModel(cpu.manufacturer)
    // brand أدق للعرض غالبًا؛ نفضّله كـ model
    const model =
      brand ||
      cleanModel([manufacturer, brand].filter(Boolean).join(' ')) ||
      manufacturer

    return {
      model,
      cores: cores !== null && cores > 0 ? Math.round(cores) : null,
      physicalCores:
        physical !== null && physical > 0 ? Math.round(physical) : null,
      sockets:
        processors !== null && processors > 0 ? Math.round(processors) : null,
      speedMHz: speeds.speedMHz,
      speedMaxMHz: speeds.speedMaxMHz,
      vendor: manufacturer,
      brand,
      flags: typeof cpu.flags === 'string' && cpu.flags.trim()
        ? cpu.flags.trim().slice(0, 512)
        : null,
    }
  } catch {
    return {
      model: null,
      cores: null,
      physicalCores: null,
      sockets: null,
      speedMHz: null,
      speedMaxMHz: null,
      vendor: null,
      brand: null,
      flags: null,
    }
  }
}

// ------------------------------------------------------------------
// Usage % — sampled
// ------------------------------------------------------------------

/**
 * نسبة استخدام المعالج عبر currentLoad
 * المكتبة داخليًا تعتمد فرقين زمنيين؛ نمرّر فترة انتظار مناسبة للدقة
 */
export async function readCpuUsagePercent(
  sampleMs?: number,
): Promise<{ usagePercent: number | null; sampleMs: number }> {
  const wait = clampSampleMs(sampleMs)
  try {
    // interim: true + interval يحسّن استقرار العيّنة في systeminformation
    const load = await si.currentLoad()
    // قراءة أولى أحيانًا تكون أقل موثوقية على بعض الأنظمة —
    // نأخذ عيّنة ثانية بعد الانتظار
    await sleep(wait)
    const load2 = await si.currentLoad()

    const raw =
      finiteOrNull(load2.currentLoad) ??
      finiteOrNull(load.currentLoad) ??
      null

    // متوسط أنوية إن كان الإجمالي فارغًا
    let usage = raw
    if (usage === null && Array.isArray(load2.cpus) && load2.cpus.length > 0) {
      const parts = load2.cpus
        .map((c) => finiteOrNull(c.load))
        .filter((n): n is number => n !== null)
      if (parts.length > 0) {
        usage = parts.reduce((a, b) => a + b, 0) / parts.length
      }
    }

    return {
      usagePercent: clampPercent(usage),
      sampleMs: wait,
    }
  } catch {
    return { usagePercent: null, sampleMs: wait }
  }
}

/**
 * تفاصيل اختيارية لكل نواة (للتشخيص؛ مش ضرورية في كل Heartbeat)
 */
export async function readCpuPerCoreLoad(): Promise<number[] | null> {
  try {
    const load = await si.currentLoad()
    if (!Array.isArray(load.cpus) || load.cpus.length === 0) return null
    return load.cpus.map((c) => {
      const n = finiteOrNull(c.load)
      return n === null ? 0 : Math.min(100, Math.max(0, Math.round(n * 100) / 100))
    })
  } catch {
    return null
  }
}

// ------------------------------------------------------------------
// Public: full reading
// ------------------------------------------------------------------

/**
 * قراءة كاملة: مواصفات + استخدام %
 * هذا ما يستدعيه collector عادةً كل نبضة
 */
export async function readCpu(options: CpuReadOptions = {}): Promise<CpuReading> {
  const at = metricsNowIso()
  const sampleMs = clampSampleMs(options.sampleMs)

  const [staticInfo, usage] = await Promise.all([
    readCpuStatic(),
    readCpuUsagePercent(sampleMs),
  ])

  // إن فشل static cores نحاول من os موازي داخل currentLoad طول القائمة
  let cores = staticInfo.cores
  if (cores === null) {
    try {
      const load = await si.currentLoad()
      if (Array.isArray(load.cpus) && load.cpus.length > 0) {
        cores = load.cpus.length
      }
    } catch {
      // ignore
    }
  }

  return {
    model: staticInfo.model,
    cores,
    physicalCores: staticInfo.physicalCores,
    sockets: staticInfo.sockets,
    speedMHz: staticInfo.speedMHz,
    speedMaxMHz: staticInfo.speedMaxMHz,
    usagePercent: usage.usagePercent,
    sampleMs: usage.sampleMs,
    source: SOURCE,
    at,
  }
}

/**
 * نسخة خفيفة بدون انتظار عيّنة طويلة — أقل دقة للاستخدام
 * مفيدة لو حابب تفصل المواصفات عن الـ %
 */
export async function readCpuFast(): Promise<CpuReading> {
  const at = metricsNowIso()
  try {
    const [staticInfo, load] = await Promise.all([readCpuStatic(), si.currentLoad()])
    return {
      model: staticInfo.model,
      cores: staticInfo.cores,
      physicalCores: staticInfo.physicalCores,
      sockets: staticInfo.sockets,
      speedMHz: staticInfo.speedMHz,
      speedMaxMHz: staticInfo.speedMaxMHz,
      usagePercent: clampPercent(finiteOrNull(load.currentLoad)),
      sampleMs: 0,
      source: SOURCE,
      at,
    }
  } catch {
    return {
      model: null,
      cores: null,
      physicalCores: null,
      sockets: null,
      speedMHz: null,
      speedMaxMHz: null,
      usagePercent: null,
      sampleMs: 0,
      source: SOURCE,
      at,
    }
  }
}

export default {
  readCpu,
  readCpuFast,
  readCpuStatic,
  readCpuUsagePercent,
  readCpuPerCoreLoad,
}