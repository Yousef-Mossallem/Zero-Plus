/**
 * src/metrics/collector.ts
 * ==================================================================
 * منسّق المقاييس (Orchestrator): يجمع قراءات cpu / memory / disk / load / net
 * في MetricsSnapshot واحدة جاهزة للـ loop و heartbeat/payload و traffic/sampler.
 *
 * مسؤوليته: التجميع والتنسيق فقط.
 *   ✗ لا تقييم خطورة ولا سعة — ده مكانه capacity/estimator.
 *     (status / trend القادمة من load.ts مجرد وصف للقراءة، بتتمرّر زي ما هي.)
 *
 * التصميم:
 *   1. التوازي: القراءات الحية كلها بتشتغل مع بعض عبر Promise.allSettled
 *      (قراءة CPU لوحدها ~400ms+، فالتسلسل كان هيضيّع النبضة).
 *   2. المهل: كل مصدر له timeout مستقل (افتراضي 2000ms). الـ timeout بيفكّ
 *      انتظار الـ collector بس — مش بيلغي الشغل الجاري جوّه المصدر نفسه.
 *   3. عزل الأخطاء: فشل/تأخّر أي مصدر ⇒ ذلك الجزء null + رسالة في warnings.
 *      collect() لا يرمي exception أبداً.
 *   4. Hardware Cache: مواصفات العتاد (model / cores / RAM total / disk total)
 *      تتقرا مرة كل ساعة وتتخزّن في الذاكرة؛ الاستخدام الحي بيتقرا كل نبضة.
 *   5. Overlap Guard: لو collect() لسه شغّال وجت نبضة جديدة، بنرجّع نفس الـ
 *      promise الجاري (مع تحذير) بدل ما نبدأ تجميع ثاني فوقه.
 *
 * Linux vs Windows (اللي بيحصل فعلاً في القراءات تحت):
 *   ┌────────────┬───────────────────────────┬───────────────────────────────┐
 *   │            │ Linux                     │ Windows                       │
 *   ├────────────┼───────────────────────────┼───────────────────────────────┤
 *   │ load       │ /proc/loadavg حقيقي،      │ مفيش load average أصلاً →     │
 *   │            │ + PSI + cgroup quota      │ تقريب من استخدام CPU          │
 *   │            │                           │ (approximate، psi = null)     │
 *   ├────────────┼───────────────────────────┼───────────────────────────────┤
 *   │ net        │ /proc/net/dev + sysfs     │ systeminformation + PowerShell│
 *   │            │ (errors/dropped/speed)    │ (packets ممكن تكون null)      │
 *   ├────────────┼───────────────────────────┼───────────────────────────────┤
 *   │ disk       │ systeminformation ثم df   │ systeminformation ثم          │
 *   │            │ (+ نوع SSD/NVMe)          │ PowerShell/wmic (من غير نوع)  │
 *   ├────────────┼───────────────────────────┼───────────────────────────────┤
 *   │ memory/cpu │ نفس المصادر               │ نفس المصادر                   │
 *   └────────────┴───────────────────────────┴───────────────────────────────┘
 *   القاعدة: أي تفصيلة مش متاحة على المنصة ⇒ null (مش خطأ). ولا نكتب تحذير
 *   متكرر كل نبضة لشيء متوقّع على المنصة (مثل warm-up تقريب ويندوز).
 *
 * الربط:
 *   loop            → const snap = await collect({ net: { previous, tunnelInterface } })
 *   payload         → snapshotHardwareFields(snap) / snapshotUtilizationFields(snap)
 *                     / snapshotTunnelFields(snap)
 *   traffic/sampler → snapshotNetForSampler(snap) (عدادات خام) + toNetBaselines(snap)
 * ==================================================================
 */

import os from 'os'
import { readCpuStatic, readCpuUsagePercent } from './cpu.js'
import { readMemory } from './memory.js'
import { readAllDisks } from './disk.js'
import { readLoad } from './load.js'
import { readAllNet } from './net.js'
import type { NetSnapshot } from './net.js'
import type {
  CollectMetricsOptions,
  CpuReading,
  DiskReading,
  HardwareInfo,
  HardwarePayloadFields,
  LoadReading,
  MemoryReading,
  MetricsSnapshot,
  MetricsSource,
  NetCounterBaseline,
  NetCountersReading,
  UtilizationInfo,
  UtilizationPayloadFields,
} from './types.js'
import {
  hardwareToPayloadFields,
  metricsNowIso,
  utilizationToPayloadFields,
} from './types.js'

// ------------------------------------------------------------------
// الخيارات والنتيجة
// ------------------------------------------------------------------

/**
 * خيارات collect(). هي CollectMetricsOptions من types.ts:
 *   skipCpuSample · skipMemory · skipDisk · skipLoad · skipNet · skipHardware
 *   timeoutMs · forceHardwareRefresh
 *   + cpu / disk / net / load (خيارات القراءة الفرعية)
 *
 * ملاحظات:
 *   - skipCpuSample: بلا عيّنة CPU حية ⇒ snapshot.cpu = null و cpuPercent = null
 *     (مقصود: مفيش قراءة "تقريبية" ممكن تتفهم غلط على إنها استخدام حقيقي).
 *   - net.tunnelInterface: الـ loop يمرّر config.wgInterface (الافتراضي wg0).
 *   - net.previous: خط الأساس اللي يملكه traffic/sampler لكشف counterReset.
 */
export type CollectOptions = CollectMetricsOptions

/**
 * MetricsSnapshot كاملة: كل حقول التجميع مضمونة الوجود (قيمتها null لو اتخطّت/فشلت).
 * هي MetricsSnapshot فتنفع في أي مكان بيستلمها.
 */
export type CollectedMetrics = MetricsSnapshot & {
  cpu: CpuReading | null
  memory: MemoryReading | null
  disk: DiskReading | null
  load: LoadReading | null
  at: string
}

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

/** مهلة افتراضية لكل مصدر حي (ms) */
const DEFAULT_TIMEOUT_MS = 2_000
const MIN_TIMEOUT_MS = 200
const MAX_TIMEOUT_MS = 30_000

/** CPU بيستنى عيّنة (~400ms) جوّه القراءة، فمهلته = المهلة الأساسية + مدة العيّنة */
const CPU_SAMPLE_MS = 400

/** مواصفات العتاد (si.cpu() ممكن يبطّأ على ويندوز) — حد أدنى أوسع، ونادراً ما بتشتغل */
const HARDWARE_MIN_TIMEOUT_MS = 3_000

/** Windows WMI / PowerShell fallbacks (خاصة net.ts) أبطأ من /proc على Linux */
const WIN_LIVE_MIN_TIMEOUT_MS = 4_000
const WIN_NET_MIN_TIMEOUT_MS = 10_000

/** TTL كاش العتاد = ساعة */
const HARDWARE_TTL_MS = 3_600_000
/** لو القراءة ناقصة (حقل أساسي null) نعيد المحاولة أسرع */
const HARDWARE_INCOMPLETE_TTL_MS = 5 * 60_000
/** بعد فشل/تأخّر قراءة العتاد ما نعيدش المحاولة في كل نبضة */
const HARDWARE_RETRY_BACKOFF_MS = 60_000
/** استبدال عملية refresh عالقة بعد مدة طويلة */
const HARDWARE_STUCK_MS = 2 * 60_000

// ------------------------------------------------------------------
// أدوات صغيرة
// ------------------------------------------------------------------

const SKIPPED: unique symbol = Symbol('skipped')
type Skipped = typeof SKIPPED

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function clampTimeout(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)))
}

/** يرفض لو المصدر اتأخر (بينضّف الـ timer دايماً — مفيش handles معلّقة) */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    )
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** يحوّل نتيجة allSettled لقيمة أو null، ويسجّل سبب الفشل في warnings */
function unwrap<T>(
  label: string,
  r: PromiseSettledResult<T | Skipped>,
  warnings: string[],
): T | null {
  if (r.status === 'rejected') {
    warnings.push(`${label}: ${errMsg(r.reason)}`)
    return null
  }
  return r.value === SKIPPED ? null : r.value
}

function addPrefixed(warnings: string[], label: string, list: readonly string[]): void {
  for (const w of list) warnings.push(`${label}: ${w}`)
}

function hostnameOrNull(): string | null {
  try {
    const h = os.hostname().trim()
    return h || null
  } catch {
    return null
  }
}

function emptyHardware(): HardwareInfo {
  return {
    cpuModel: null,
    cpuCores: null,
    cpuPhysicalCores: null,
    cpuSockets: null,
    cpuSpeedMHz: null,
    cpuSpeedMaxMHz: null,
    memTotalBytes: null,
    diskTotalBytes: null,
    diskMount: null,
    diskType: null,
    hostname: hostnameOrNull(),
    source: 'unknown',
    collectedAt: metricsNowIso(),
  }
}

// ------------------------------------------------------------------
// Hardware Cache (TTL = 3600s)
// ------------------------------------------------------------------

type HardwareCacheEntry = {
  hw: HardwareInfo
  expiresAt: number
  /** مفتاح القرص المطلوب (mount) — لو اتغيّر نقرا من جديد */
  diskKey: string
}

let hardwareCache: HardwareCacheEntry | null = null
let hardwareRetryAfter = 0
let hardwareInflight: { p: Promise<HardwareInfo>; startedAt: number } | null = null

function hardwareIsComplete(hw: HardwareInfo): boolean {
  return (
    hw.cpuModel !== null &&
    hw.cpuCores !== null &&
    hw.memTotalBytes !== null &&
    hw.diskTotalBytes !== null
  )
}

/**
 * بيجمع العتاد: CPU static + إجمالي الرام + القرص المقاس.
 * الرام والقرص بيتاخدوا من قراءات النبضة الحية لو موجودة (من غير قراءة تانية).
 * بيكتب الكاش بنفسه عند الانتهاء — حتى لو الـ collector سابه بعد timeout.
 */
async function buildHardware(
  memLive: Promise<MemoryReading> | null,
  diskLive: Promise<DiskPrimaryResult> | null,
  diskKey: string,
  previous: HardwareInfo | null,
): Promise<HardwareInfo> {
  const [cpuStatic, mem, diskResult] = await Promise.all([
    readCpuStatic(),
    (memLive ?? Promise.resolve(null)).catch(() => null),
    (diskLive ?? Promise.resolve(null)).catch(() => null),
  ])
  const disk = diskResult?.reading ?? null

  const hw: HardwareInfo = {
    cpuModel: cpuStatic.model ?? previous?.cpuModel ?? null,
    cpuCores: cpuStatic.cores ?? previous?.cpuCores ?? null,
    cpuPhysicalCores: cpuStatic.physicalCores ?? previous?.cpuPhysicalCores ?? null,
    cpuSockets: cpuStatic.sockets ?? previous?.cpuSockets ?? null,
    cpuSpeedMHz: cpuStatic.speedMHz ?? previous?.cpuSpeedMHz ?? null,
    cpuSpeedMaxMHz: cpuStatic.speedMaxMHz ?? previous?.cpuSpeedMaxMHz ?? null,
    memTotalBytes: mem?.totalBytes ?? previous?.memTotalBytes ?? null,
    diskTotalBytes: disk?.totalBytes ?? previous?.diskTotalBytes ?? null,
    diskMount: disk?.mount ?? previous?.diskMount ?? null,
    diskType: disk?.type ?? previous?.diskType ?? null,
    hostname: hostnameOrNull(),
    source:
      cpuStatic.model !== null
        ? 'systeminformation'
        : (mem?.source ?? disk?.source ?? previous?.source ?? 'unknown'),
    collectedAt: metricsNowIso(),
  }

  const hasAnything =
    hw.cpuModel !== null ||
    hw.cpuCores !== null ||
    hw.memTotalBytes !== null ||
    hw.diskTotalBytes !== null
  if (!hasAnything) throw new Error('hardware sources returned no data')

  hardwareCache = {
    hw,
    diskKey,
    expiresAt:
      Date.now() + (hardwareIsComplete(hw) ? HARDWARE_TTL_MS : HARDWARE_INCOMPLETE_TTL_MS),
  }
  return hw
}

type DiskPrimaryResult = {
  reading: DiskReading | null
  warnings: string[]
}

/** قراءة عتاد واحدة في نفس الوقت (لو في واحدة جارية نستخدمها بدل ما نكرر) */
function startHardwareRefresh(
  memLive: Promise<MemoryReading> | null,
  diskLive: Promise<DiskPrimaryResult> | null,
  diskKey: string,
  previous: HardwareInfo | null,
): Promise<HardwareInfo> {
  const now = Date.now()
  if (hardwareInflight && now - hardwareInflight.startedAt < HARDWARE_STUCK_MS) {
    return hardwareInflight.p
  }
  const p: Promise<HardwareInfo> = buildHardware(memLive, diskLive, diskKey, previous).finally(
    () => {
      if (hardwareInflight?.p === p) hardwareInflight = null
    },
  )
  hardwareInflight = { p, startedAt: now }
  return p
}

// ------------------------------------------------------------------
// قراءات المصادر (كل واحدة مستقلة)
// ------------------------------------------------------------------

/** قرص رئيسي واحد — readAllDisks عنده كاش ١٥ث داخلي، فالاستدعاء تاني رخيص */
async function readDiskPrimary(
  options: CollectMetricsOptions,
): Promise<DiskPrimaryResult> {
  const snap = await readAllDisks(options.disk ?? {})
  return { reading: snap.primary, warnings: snap.warnings }
}

function emptyNetReading(at: string): NetCountersReading {
  return {
    interfaceName: null,
    ifindex: null,
    rxBytes: null,
    txBytes: null,
    rxPackets: null,
    txPackets: null,
    rxErrors: null,
    txErrors: null,
    rxDropped: null,
    txDropped: null,
    operState: 'unknown',
    linkSpeedMbps: null,
    counterReset: false,
    source: 'unknown',
    at,
    up: null,
    interfaces: [],
    tunnel: null,
    tunnelRxBytes: null,
    tunnelTxBytes: null,
  }
}

/**
 * NetSnapshot → NetCountersReading واحدة (الواجهة العامّة) + الملحقات الاختيارية.
 * عدادات خام فقط — ولا bytes/sec هنا (دي بتاعة traffic/sampler).
 */
function toNetReading(snap: NetSnapshot): NetCountersReading | null {
  if (!snap.primary && !snap.tunnel && snap.interfaces.length === 0) return null
  const base = snap.primary ?? emptyNetReading(snap.at)
  return {
    ...base,
    up: base.operState === 'up' ? true : base.operState === 'down' ? false : null,
    interfaces: snap.interfaces,
    tunnel: snap.tunnel,
    tunnelRxBytes: snap.tunnelRxBytes,
    tunnelTxBytes: snap.tunnelTxBytes,
  }
}

/** استخدام CPU الحي + بيانات العتاد الثابتة (من الكاش) في CpuReading واحدة */
function buildCpuReading(
  usage: { usagePercent: number | null; sampleMs: number },
  hw: HardwareInfo,
): CpuReading {
  return {
    model: hw.cpuModel,
    cores: hw.cpuCores,
    physicalCores: hw.cpuPhysicalCores,
    sockets: hw.cpuSockets,
    speedMHz: hw.cpuSpeedMHz,
    speedMaxMHz: hw.cpuSpeedMaxMHz,
    usagePercent: usage.usagePercent,
    sampleMs: usage.sampleMs,
    source: 'systeminformation',
    at: metricsNowIso(),
  }
}

/** المصدر الأنسب لوصف UtilizationInfo (أول مصدر معروف: cpu ← memory ← disk ← load) */
function pickSource(...sources: Array<MetricsSource | undefined>): MetricsSource {
  for (const s of sources) if (s && s !== 'unknown') return s
  return 'unknown'
}

function buildUtilization(
  cpu: CpuReading | null,
  memory: MemoryReading | null,
  disk: DiskReading | null,
  load: LoadReading | null,
): UtilizationInfo {
  return {
    cpuPercent: cpu?.usagePercent ?? null,
    ramPercent: memory?.usedPercent ?? null,
    ramUsedBytes: memory?.usedBytes ?? null,
    ramAvailableBytes: memory?.availableBytes ?? null,
    ramCachedBytes: memory?.cachedBytes ?? null,
    diskPercent: disk?.usedPercent ?? null,
    diskUsedBytes: disk?.usedBytes ?? null,
    diskAvailableBytes: disk?.availableBytes ?? null,
    loadAvg1m: load?.avg1m ?? null,
    loadAvg5m: load?.avg5m ?? null,
    loadAvg15m: load?.avg15m ?? null,
    source: pickSource(cpu?.source, memory?.source, disk?.source, load?.source),
    collectedAt: metricsNowIso(),
  }
}

// ------------------------------------------------------------------
// التجميع الفعلي (مرة واحدة) — لا يرمي exception
// ------------------------------------------------------------------

async function collectOnce(options: CollectMetricsOptions): Promise<CollectedMetrics> {
  const t0 = performance.now()
  const at = metricsNowIso()
  const warnings: string[] = []

  try {
    const base = clampTimeout(options.timeoutMs)
    const isWin = process.platform === 'win32'
    const liveTimeout = isWin ? Math.max(base, WIN_LIVE_MIN_TIMEOUT_MS) : base
    const netTimeout = isWin ? Math.max(base, WIN_NET_MIN_TIMEOUT_MS) : base
    const sampleMs = options.cpu?.sampleMs ?? CPU_SAMPLE_MS
    const cpuTimeout = base + Math.max(0, Number.isFinite(sampleMs) ? sampleMs : CPU_SAMPLE_MS)
    const hwTimeout = Math.max(base, HARDWARE_MIN_TIMEOUT_MS)
    const diskKey = options.disk?.mount?.trim() ?? ''

    // ---- القراءات الحية: تبدأ كلها فوراً (التوازي) ----
    const cpuP = options.skipCpuSample
      ? null
      : withTimeout(readCpuUsagePercent(options.cpu?.sampleMs), cpuTimeout, 'cpu')

    const memP = options.skipMemory ? null : withTimeout(readMemory(), liveTimeout, 'memory')

    const diskP = options.skipDisk
      ? null
      : withTimeout(readDiskPrimary(options), liveTimeout, 'disk')

    const loadP = options.skipLoad ? null : withTimeout(readLoad(options.load), base, 'load')

    const netP = options.skipNet ? null : withTimeout(readAllNet(options.net ?? {}), netTimeout, 'net')

    // ---- العتاد: من الكاش، أو قراءة جديدة بالتوازي مع الباقي ----
    const cached = hardwareCache
    const cacheFresh =
      cached !== null && cached.diskKey === diskKey && Date.now() < cached.expiresAt
    const matchingCache = cached?.diskKey === diskKey ? cached : null
    const inBackoff = Date.now() < hardwareRetryAfter
    const force = options.forceHardwareRefresh === true

    let hwP: Promise<HardwareInfo> | null = null
    let hardware: HardwareInfo

    if (options.skipHardware) {
      hardware = matchingCache?.hw ?? emptyHardware()
    } else if (!force && cacheFresh && cached) {
      hardware = cached.hw
    } else if (!force && inBackoff) {
      hardware = matchingCache?.hw ?? emptyHardware()
      if (!matchingCache) {
        const secs = Math.ceil((hardwareRetryAfter - Date.now()) / 1000)
        warnings.push(`hardware: unavailable, retrying in ~${secs}s`)
      }
    } else {
      hardware = matchingCache?.hw ?? emptyHardware()
      hwP = withTimeout(
        startHardwareRefresh(memP, diskP, diskKey, matchingCache?.hw ?? null),
        hwTimeout,
        'hardware',
      )
    }

    // ---- ننتظر الكل — فشل أي واحد ما يوقّف الباقي ----
    const [cpuR, memR, diskR, loadR, netR, hwR] = await Promise.allSettled([
      cpuP ?? Promise.resolve(SKIPPED),
      memP ?? Promise.resolve(SKIPPED),
      diskP ?? Promise.resolve(SKIPPED),
      loadP ?? Promise.resolve(SKIPPED),
      netP ?? Promise.resolve(SKIPPED),
      hwP ?? Promise.resolve(SKIPPED),
    ])

    // ---- العتاد ----
    if (hwP) {
      if (hwR.status === 'fulfilled' && hwR.value !== SKIPPED) {
        hardware = hwR.value
        hardwareRetryAfter = 0
      } else if (hwR.status === 'rejected') {
        hardwareRetryAfter = Date.now() + HARDWARE_RETRY_BACKOFF_MS
        warnings.push(
          `hardware: ${errMsg(hwR.reason)}` +
            (matchingCache ? ' — using last cached value' : ' — no cached value'),
        )
      }
    }

    // ---- CPU (الاستخدام الحي + المواصفات من كاش العتاد) ----
    const cpuUsage = unwrap('cpu', cpuR, warnings)
    let cpu: CpuReading | null = null
    if (cpuUsage) {
      cpu = buildCpuReading(cpuUsage, hardware)
      if (cpuUsage.usagePercent === null) warnings.push('cpu: usage unavailable')
    }

    // ---- Memory ----
    const memory = unwrap('memory', memR, warnings)
    if (memory && memory.totalBytes === null) warnings.push('memory: no data')

    // ---- Disk (تحذيرات القراءة تُضاف فقط بعد اكتمال المصدر) ----
    const diskResult = unwrap('disk', diskR, warnings)
    const disk = diskResult?.reading ?? null
    if (diskResult) addPrefixed(warnings, 'disk', diskResult.warnings)
    if (diskResult?.reading === null) {
      warnings.push('disk: no real disk found')
    }

    // ---- Load ----
    const loadSnap = unwrap('load', loadR, warnings)
    let load: LoadReading | null = null
    if (loadSnap) {
      load = loadSnap
      // ويندوز: warm-up التقريب متوقّع ومعروف (approximate=true) — بلا تحذير كل نبضة
      const skipWarmup = loadSnap.approximate
      addPrefixed(
        warnings,
        'load',
        skipWarmup ? loadSnap.warnings.filter((w) => !/warming up/i.test(w)) : loadSnap.warnings,
      )
    }

    // ---- Net ----
    const netSnap = unwrap('net', netR, warnings)
    let net: NetCountersReading | null = null
    if (netSnap) {
      net = toNetReading(netSnap)
      addPrefixed(warnings, 'net', netSnap.warnings)
    }

    // ---- التجميع النهائي ----
    const utilization = buildUtilization(cpu, memory, disk, load)

    return {
      hardware,
      utilization,
      cpu,
      memory,
      disk,
      load,
      net,
      at,
      collectDurationMs: Math.round(performance.now() - t0),
      warnings: [...new Set(warnings)],
    }
  } catch (e) {
    // خط دفاع أخير: أي خطأ غير متوقّع في التنسيق نفسه ما يوصلش للـ loop
    warnings.push(`collector failed unexpectedly: ${errMsg(e)}`)
    const hw = hardwareCache?.hw ?? emptyHardware()
    return {
      hardware: hw,
      utilization: buildUtilization(null, null, null, null),
      cpu: null,
      memory: null,
      disk: null,
      load: null,
      net: null,
      at,
      collectDurationMs: Math.round(performance.now() - t0),
      warnings: [...new Set(warnings)],
    }
  }
}

// ------------------------------------------------------------------
// Overlap Guard + الواجهة العامة
// ------------------------------------------------------------------

let inflight: Promise<CollectedMetrics> | null = null

/** هل في تجميع شغّال دلوقتي؟ */
export function isCollecting(): boolean {
  return inflight !== null
}

/**
 * يجمع لقطة المقاييس الكاملة. لا يرمي exception.
 *
 * Overlap Guard: لو في collect() شغّال، نرجّع نفس الـ promise الجاري (مش تجميع
 * جديد) مع تحذير في نسخة اللقطة المرجّعة — فالـ Agent ما يضغطش على السيرفر.
 * خيارات النبضة المتداخلة (مثل forceHardwareRefresh) بتتجاهل؛ الجارية هي اللي بتحكم.
 * الحارس مضمون إنه بيتفكّ: كل مصدر عنده timeout، واللقطة بترجع دايماً.
 */
export function collect(options: CollectOptions = {}): Promise<CollectedMetrics> {
  if (inflight) {
    return inflight.then((snap) => ({
      ...snap,
      warnings: [
        ...snap.warnings,
        'collector: previous collection still running — reusing it (overlap guard)',
      ],
    }))
  }

  const run: Promise<CollectedMetrics> = collectOnce(options).finally(() => {
    if (inflight === run) inflight = null
  })
  inflight = run
  return run
}

/** اسم بديل (يتماشى مع CollectMetricsOptions) */
export const collectMetrics = collect

/** يصفّر حالة الـ collector الداخلية (للاختبار): الكاش، الـ backoff، الـ overlap guard */
export function resetCollectorState(): void {
  hardwareCache = null
  hardwareRetryAfter = 0
  hardwareInflight = null
  inflight = null
}

// ------------------------------------------------------------------
// مساعدات الـ Payload / Sampler
// ------------------------------------------------------------------

/** حقول العتاد لـ heartbeat/payload (HardwareSnapshot) */
export function snapshotHardwareFields(s: MetricsSnapshot): HardwarePayloadFields {
  return hardwareToPayloadFields(s.hardware)
}

/** حقول الاستخدام الحي لـ heartbeat/payload (UtilizationSnapshot) */
export function snapshotUtilizationFields(s: MetricsSnapshot): UtilizationPayloadFields {
  return utilizationToPayloadFields(s.utilization)
}

/** عدادات نفق الـ Agent الخام (تراكمية — مش معدل) لحقول heartbeat */
export function snapshotTunnelFields(s: MetricsSnapshot): {
  tunnelRxBytes: number | null
  tunnelTxBytes: number | null
} {
  return {
    tunnelRxBytes: s.net?.tunnelRxBytes ?? null,
    tunnelTxBytes: s.net?.tunnelTxBytes ?? null,
  }
}

/** عدادات الشبكة الخام كما هي لـ traffic/sampler (counterReset محفوظ عليها) */
export function snapshotNetForSampler(s: MetricsSnapshot): NetCountersReading | null {
  return s.net
}

/**
 * خط أساس جاهز لتمريره كـ options.net.previous في النبضة اللي بعدها
 * (لو الـ sampler هو مالك الخط الزمني). كل الواجهات + النفق.
 */
export function toNetBaselines(s: MetricsSnapshot): NetCounterBaseline[] {
  if (!s.net) return []
  const all = [...(s.net.interfaces ?? []), ...(s.net.tunnel ? [s.net.tunnel] : [])]
  if (all.length === 0) all.push(s.net) // قراءة واجهة واحدة بدون قائمة
  return all.map((r) => ({
    interfaceName: r.interfaceName,
    ifindex: r.ifindex ?? null,
    rxBytes: r.rxBytes,
    txBytes: r.txBytes,
    rxPackets: r.rxPackets,
    txPackets: r.txPackets,
  }))
}

/** كل أجزاء الـ payload مرة واحدة */
export function snapshotToPayloadParts(s: MetricsSnapshot): {
  hardware: HardwarePayloadFields
  utilization: UtilizationPayloadFields
  tunnel: { tunnelRxBytes: number | null; tunnelTxBytes: number | null }
} {
  return {
    hardware: snapshotHardwareFields(s),
    utilization: snapshotUtilizationFields(s),
    tunnel: snapshotTunnelFields(s),
  }
}

/** سطر ملخّص للـ log */
export function snapshotSummary(s: MetricsSnapshot): string {
  const u = s.utilization
  const f = (n: number | null): string => (n === null ? '?' : String(n))
  return (
    `Metrics: cpu=${f(u.cpuPercent)}% ram=${f(u.ramPercent)}% disk=${f(u.diskPercent)}%` +
    ` load1m=${f(u.loadAvg1m)} | ${s.collectDurationMs}ms` +
    (s.warnings.length > 0 ? ` | ${s.warnings.length} warning(s)` : '')
  )
}

export default {
  collect,
  collectMetrics,
  isCollecting,
  resetCollectorState,
  snapshotHardwareFields,
  snapshotUtilizationFields,
  snapshotTunnelFields,
  snapshotNetForSampler,
  toNetBaselines,
  snapshotToPayloadParts,
  snapshotSummary,
}