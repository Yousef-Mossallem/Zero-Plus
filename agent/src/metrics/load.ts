/**
 * src/metrics/load.ts
 * ==================================================================
 * قراءة "ضغط الشغل على المعالج" (Load Average) وتحويله لمعلومات مفهومة
 *
 * المسؤولية:
 *   - قراءة load average (١ / ٥ / ١٥ دقيقة)
 *   - تحويله لرقم منسوب للأنوية (perCore) — الرقم اللي يتقارن بين السيرفرات
 *   - تصنيف الحالة بكلمة: idle / normal / busy / high / overloaded
 *   - اتجاه الحمل: rising / stable / falling
 *   - مؤشرات الاختناق الحقيقية PSI (cpu / memory / io) على Linux
 *   - عدد العمليات: شغالة / محجوبة على I/O / الإجمالي
 *   - الأنوية الفعلية (مع احترام حدود الـ container: cgroup quota)
 *   - أنوية فاضية (headroom) وأعلى حمل في آخر ١٥ دقيقة
 *
 * المصادر:
 *   Linux   : /proc/loadavg + /proc/stat + /proc/pressure/* + cgroup
 *   macOS   : os.loadavg()
 *   Windows : مفيش load average أصلاً → تقريب من استخدام المعالج
 *             (approximate = true) بمتوسطات متحركة ١ / ٥ / ١٥ دقيقة
 *
 * متوافق مع types.ts الحالي: LoadSnapshot هو LoadReading + حقول زيادة،
 * فمفيش أي تعديل مطلوب في types.ts.
 *
 * المستهلِك: collector.ts (ثم capacity/estimator + heartbeat/payload)
 * ==================================================================
 */

import os from 'os'
import { readFile } from 'fs/promises'
import type { LoadReading, MetricsSource } from './types.js'
import { metricsNowIso } from './types.js'

// ------------------------------------------------------------------
// الأنواع
// ------------------------------------------------------------------

export type LoadStatus = 'idle' | 'normal' | 'busy' | 'high' | 'overloaded' | 'unknown'
export type LoadTrend = 'rising' | 'stable' | 'falling' | 'unknown'
export type Bottleneck = 'cpu' | 'memory' | 'io' | 'none'
export type CoresSource = 'override' | 'cgroup-quota' | 'os' | 'unknown'

/** حدود تصنيف الحالة (على الحمل المنسوب للنواة الواحدة) */
export type LoadThresholds = {
  /** أقل من كده = idle */
  idle: number
  /** أقل من كده = normal */
  normal: number
  /** أقل من كده = busy (١.٠ = كل الأنوية مشغولة بالكامل) */
  busy: number
  /** أقل من كده = high، وفوقه overloaded */
  high: number
}

/** قياس PSI واحد: نسبة الوقت (٪) اللي العمليات ضيّعته وهي مستنية المورد */
export type PsiMetric = {
  avg10: number
  avg60: number
  avg300: number
  /** إجمالي وقت الانتظار بالميكروثانية من بداية التشغيل */
  totalUs: number
}

export type PsiResource = {
  /** بعض العمليات استنت */
  some: PsiMetric | null
  /** كل العمليات استنت (توقّف كامل) — موجود للرام والـ I/O */
  full: PsiMetric | null
}

export type PressureInfo = {
  cpu: PsiResource | null
  memory: PsiResource | null
  io: PsiResource | null
  /** أكتر مورد مختنق حالياً (أو none) */
  bottleneck: Bottleneck
}

export type LoadReadOptions = {
  /** تجاهل الكشف التلقائي واستخدام عدد أنوية محدد */
  coresOverride?: number
  /** تعديل حدود التصنيف */
  thresholds?: Partial<LoadThresholds>
  /** تخطي قراءة PSI */
  skipPressure?: boolean
  /** تخطي قراءة عدد العمليات */
  skipProcs?: boolean
}

/**
 * نتيجة الـ load الكاملة.
 * هي LoadReading (avg1m/avg5m/avg15m/source/at) + الحقول الإضافية،
 * فتنفع مكان LoadReading في أي مكان.
 */
export type LoadSnapshot = LoadReading & {
  /** عدد الأنوية الفعلي المستخدم في الحساب (ممكن يبقى كسر في الـ containers) */
  cores: number | null
  coresSource: CoresSource
  /** الحمل ÷ الأنوية — ١.٠ = كل الأنوية مشغولة */
  perCore1m: number | null
  perCore5m: number | null
  perCore15m: number | null
  status: LoadStatus
  trend: LoadTrend
  /** هل الحمل وصل لطاقة كل الأنوية أو عداها؟ (perCore1m >= 1) */
  saturated: boolean | null
  /** كام نواة لسه فاضية تقريباً (cores - avg1m) */
  headroomCores: number | null
  /** عمليات شغالة دلوقتي على المعالج (من غير الـ Agent نفسه) */
  runningProcs: number | null
  /** عمليات محجوبة مستنية I/O (Linux) — سبب شائع لارتفاع الحمل بدون ضغط CPU */
  blockedProcs: number | null
  /** إجمالي العمليات/الـ threads المجدولة (Linux) */
  totalProcs: number | null
  /** مؤشرات الاختناق الحقيقية (Linux 4.20+ مع تفعيل PSI) أو null */
  pressure: PressureInfo | null
  /** أعلى perCore1m سُجّل داخل الـ Agent في آخر ١٥ دقيقة */
  recentPeakPerCore1m: number | null
  /** true = القيم تقريبية (ويندوز) مش load average حقيقي */
  approximate: boolean
  /** تنبيهات جزئية (مش بتوقف القراءة) */
  warnings: string[]
}

/** الحقول اللي تتحط في الـ heartbeat payload */
export type LoadPayloadFields = {
  loadAvg1m: number | null
  loadAvg5m: number | null
  loadAvg15m: number | null
  loadPerCore1m: number | null
  loadStatus: LoadStatus
  loadTrend: LoadTrend
  loadSaturated: boolean | null
  loadHeadroomCores: number | null
  loadBlockedProcs: number | null
  loadBottleneck: Bottleneck
  loadApproximate: boolean
}

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

const DEFAULT_THRESHOLDS: LoadThresholds = {
  idle: 0.2,
  normal: 0.7,
  busy: 1.0,
  high: 1.5,
}

/**
 * حدود PSI (على avg10 لنوع "some") اللي لو اتعدّت نعتبر المورد مختنق.
 * القيم تقديرية: الرام والـ I/O بيتأثروا بنسب أقل من المعالج.
 */
const PSI_THRESHOLDS = { cpu: 20, memory: 10, io: 20 } as const

const HISTORY_WINDOW_MS = 15 * 60_000
const HISTORY_MAX_SAMPLES = 600
const WINDOWS_WARMUP_MS = 15 * 60_000
const WINDOWS_MIN_WINDOW_MS = 250
const WINDOWS_FIRST_SAMPLE_MS = 300

// ------------------------------------------------------------------
// أدوات صغيرة
// ------------------------------------------------------------------

function round(n: number, digits = 2): number {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** يقرا ملف نصي أو يرجّع null (الملف مش موجود / مفيش صلاحية) */
async function tryRead(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** عدد الأنوية المنطقية المتاحة للعملية (بيحترم CPU affinity لو متاح) */
function logicalCores(): number | null {
  const n =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length
  return Number.isFinite(n) && n >= 1 ? n : null
}

// ------------------------------------------------------------------
// الأنوية الفعلية (مع حدود الـ container)
// ------------------------------------------------------------------

/** يحلّل "max 100000" أو "150000 100000" من cgroup v2 → عدد الأنوية أو null */
function parseCpuMax(text: string): number | null {
  const [quotaStr, periodStr] = text.trim().split(/\s+/)
  if (!quotaStr || quotaStr === 'max') return null
  const quota = Number(quotaStr)
  const period = Number(periodStr)
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return null
  }
  return quota / period
}

/** cgroup v1: quota = -1 معناها مفيش حد */
function parseCfs(quotaText: string, periodText: string): number | null {
  const quota = Number(quotaText.trim())
  const period = Number(periodText.trim())
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return null
  }
  return quota / period
}

/** حد المعالج المفروض على الـ container (docker --cpus / k8s limits) أو null */
async function readCgroupCpuQuota(): Promise<number | null> {
  // cgroup v2
  const v2 = await tryRead('/sys/fs/cgroup/cpu.max')
  if (v2 !== null) return parseCpuMax(v2)

  // cgroup v1 (مساران شائعان)
  for (const dir of ['/sys/fs/cgroup/cpu', '/sys/fs/cgroup/cpu,cpuacct']) {
    const [q, p] = await Promise.all([
      tryRead(`${dir}/cpu.cfs_quota_us`),
      tryRead(`${dir}/cpu.cfs_period_us`),
    ])
    if (q !== null && p !== null) return parseCfs(q, p)
  }
  return null
}

async function resolveCores(
  override: number | undefined,
): Promise<{ cores: number | null; source: CoresSource }> {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return { cores: round(override), source: 'override' }
  }

  const logical = logicalCores()

  if (process.platform === 'linux') {
    const quota = await readCgroupCpuQuota()
    if (quota !== null && (logical === null || quota < logical)) {
      return { cores: round(quota), source: 'cgroup-quota' }
    }
  }

  return logical !== null
    ? { cores: logical, source: 'os' }
    : { cores: null, source: 'unknown' }
}

// ------------------------------------------------------------------
// Linux: /proc/loadavg + /proc/stat
// ------------------------------------------------------------------

type LoadavgParsed = {
  avg: [number, number, number]
  running: number
  total: number
}

/** شكل الملف: "0.52 0.58 0.59 1/467 12345" */
function parseLoadavg(text: string): LoadavgParsed | null {
  const m = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+)\/(\d+)/.exec(
    text.trim(),
  )
  if (!m) return null
  return {
    avg: [Number(m[1]), Number(m[2]), Number(m[3])],
    running: Number(m[4]),
    total: Number(m[5]),
  }
}

/** يطلّع procs_running و procs_blocked من /proc/stat */
function parseProcStat(text: string): { running: number | null; blocked: number | null } {
  let running: number | null = null
  let blocked: number | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('procs_running ')) running = Number(line.slice(14).trim())
    else if (line.startsWith('procs_blocked ')) blocked = Number(line.slice(14).trim())
  }
  return {
    running: running !== null && Number.isFinite(running) ? running : null,
    blocked: blocked !== null && Number.isFinite(blocked) ? blocked : null,
  }
}

async function readProcStat(): Promise<{ running: number | null; blocked: number | null } | null> {
  const text = await tryRead('/proc/stat')
  return text === null ? null : parseProcStat(text)
}

// ------------------------------------------------------------------
// Linux: PSI (Pressure Stall Information)
// ------------------------------------------------------------------

/**
 * شكل الملف (/proc/pressure/cpu):
 *   some avg10=0.00 avg60=0.00 avg300=0.00 total=12345
 *   full avg10=0.00 avg60=0.00 avg300=0.00 total=0      (الأنوية الجديدة)
 */
function parsePsi(text: string): PsiResource | null {
  const res: PsiResource = { some: null, full: null }
  const re = /^(some|full)\s+avg10=([\d.]+)\s+avg60=([\d.]+)\s+avg300=([\d.]+)\s+total=(\d+)/
  for (const line of text.split('\n')) {
    const m = re.exec(line.trim())
    if (!m) continue
    const metric: PsiMetric = {
      avg10: Number(m[2]),
      avg60: Number(m[3]),
      avg300: Number(m[4]),
      totalUs: Number(m[5]),
    }
    if (m[1] === 'some') res.some = metric
    else res.full = metric
  }
  return res.some || res.full ? res : null
}

async function readPsiFile(name: 'cpu' | 'memory' | 'io'): Promise<PsiResource | null> {
  const text = await tryRead(`/proc/pressure/${name}`)
  return text === null ? null : parsePsi(text)
}

/** المورد اللي أكتر حاجة عدّت حدّها (نسبة avg10 للحد) — أو none */
function pickBottleneck(p: { cpu: PsiResource | null; memory: PsiResource | null; io: PsiResource | null }): Bottleneck {
  let best: Bottleneck = 'none'
  let bestRatio = 1 // لازم يعدّي الحد (≥ 1) عشان يتحسب
  for (const key of ['cpu', 'memory', 'io'] as const) {
    const v = p[key]?.some?.avg10 ?? 0
    const ratio = v / PSI_THRESHOLDS[key]
    if (ratio >= bestRatio) {
      best = key
      bestRatio = ratio
    }
  }
  return best
}

async function readPressure(): Promise<PressureInfo | null> {
  const [cpu, memory, io] = await Promise.all([
    readPsiFile('cpu'),
    readPsiFile('memory'),
    readPsiFile('io'),
  ])
  if (!cpu && !memory && !io) return null // الكيرنل قديم أو PSI مقفول
  return { cpu, memory, io, bottleneck: pickBottleneck({ cpu, memory, io }) }
}

// ------------------------------------------------------------------
// ويندوز: تقريب load average من استخدام المعالج
// ------------------------------------------------------------------

type CpuTimes = { idle: number; total: number }

function sampleCpuTimes(): CpuTimes {
  let idle = 0
  let total = 0
  for (const c of os.cpus()) {
    const t = c.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

let prevCpu: { t: CpuTimes; ts: number } | null = null
let winEma: { ts: number; first: number; v: [number, number, number] } | null = null

/**
 * ويندوز مفيهوش load average. بنقيس استخدام المعالج ونضربه في عدد الأنوية
 * فيطلع "حمل مكافئ"، وبنطلّع منه متوسطات متحركة أُسّية ١ / ٥ / ١٥ دقيقة.
 *
 * تنبيه: ده بيقيس الاستخدام مش طول الطابور، فمش هيعدّي عدد الأنوية أبداً
 * (يعني الحالة القصوى فعلياً high مش overloaded). علشان كده approximate=true.
 */
async function readWindowsApprox(
  cores: number | null,
  warnings: string[],
): Promise<[number, number, number] | null> {
  if (!cores) {
    warnings.push('windows approximation needs a known core count')
    return null
  }

  let base = prevCpu
  if (!base) {
    base = { t: sampleCpuTimes(), ts: Date.now() }
    await sleep(WINDOWS_FIRST_SAMPLE_MS)
  }

  const curT = sampleCpuTimes()
  const ts = Date.now()

  // لو الاستدعاء اتكرر بسرعة، نافذة القياس صغيرة جداً ومش دقيقة → نرجّع آخر قيم
  if (prevCpu && ts - prevCpu.ts < WINDOWS_MIN_WINDOW_MS) {
    return winEma ? [...winEma.v] as [number, number, number] : null
  }

  const dTotal = curT.total - base.t.total
  const dIdle = curT.idle - base.t.idle
  prevCpu = { t: curT, ts }

  if (dTotal <= 0) {
    warnings.push('windows cpu sample window was empty')
    return winEma ? [...winEma.v] as [number, number, number] : null
  }

  const util = Math.min(1, Math.max(0, 1 - dIdle / dTotal))
  const x = util * cores

  if (!winEma) {
    winEma = { ts, first: ts, v: [x, x, x] }
  } else {
    const dt = (ts - winEma.ts) / 1000
    const taus = [60, 300, 900] as const
    const next: [number, number, number] = [winEma.v[0], winEma.v[1], winEma.v[2]]
    for (let i = 0; i < 3; i++) {
      const alpha = 1 - Math.exp(-dt / taus[i])
      next[i] = next[i] + alpha * (x - next[i])
    }
    winEma = { ts, first: winEma.first, v: next }
  }

  const elapsed = ts - winEma.first
  if (elapsed < WINDOWS_WARMUP_MS) {
    warnings.push(
      `windows load approximation is warming up (${Math.round(elapsed / 1000)}s of 900s) — 5m/15m values are not stable yet`,
    )
  }
  return [winEma.v[0], winEma.v[1], winEma.v[2]]
}

// ------------------------------------------------------------------
// التصنيف والاتجاه
// ------------------------------------------------------------------

/** يصنّف الحمل المنسوب للنواة (perCore) بكلمة */
export function classifyLoad(
  perCore: number | null,
  thresholds: Partial<LoadThresholds> = {},
): LoadStatus {
  if (perCore === null || !Number.isFinite(perCore)) return 'unknown'
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds }
  if (perCore < t.idle) return 'idle'
  if (perCore < t.normal) return 'normal'
  if (perCore < t.busy) return 'busy'
  if (perCore < t.high) return 'high'
  return 'overloaded'
}

/**
 * اتجاه الحمل: مقارنة ١ دقيقة بـ ١٥ دقيقة.
 * لازم الفرق يكون كبير بالنسبة للأنوية ونسبياً (٢٥٪) عشان نتجنب الضوضاء.
 */
export function computeTrend(
  avg1m: number | null,
  avg15m: number | null,
  cores: number | null,
): LoadTrend {
  if (avg1m === null || avg15m === null || cores === null || cores <= 0) return 'unknown'
  const diffPerCore = (avg1m - avg15m) / cores
  const ratio = avg15m > 0.05 ? avg1m / avg15m : avg1m > 0.05 ? Infinity : 1
  if (diffPerCore >= 0.15 && ratio >= 1.25) return 'rising'
  if (diffPerCore <= -0.15 && ratio <= 0.8) return 'falling'
  return 'stable'
}

// ------------------------------------------------------------------
// سجل قصير داخل الـ Agent (أعلى حمل في آخر ١٥ دقيقة)
// ------------------------------------------------------------------

let history: { ts: number; v: number }[] = []

function recordAndPeak(perCore1m: number | null): number | null {
  const now = Date.now()
  history = history.filter((h) => now - h.ts <= HISTORY_WINDOW_MS)
  if (perCore1m !== null) {
    history.push({ ts: now, v: perCore1m })
    if (history.length > HISTORY_MAX_SAMPLES) history = history.slice(-HISTORY_MAX_SAMPLES)
  }
  if (history.length === 0) return null
  return round(history.reduce((m, h) => (h.v > m ? h.v : m), 0))
}

/** يصفّر الحالة الداخلية (للاختبار) */
export function resetLoadState(): void {
  history = []
  prevCpu = null
  winEma = null
}

// ------------------------------------------------------------------
// الدالة الرئيسية
// ------------------------------------------------------------------

type Averages = {
  avg: [number | null, number | null, number | null]
  source: MetricsSource
  approximate: boolean
  running: number | null
  total: number | null
}

async function readAverages(cores: number | null, warnings: string[]): Promise<Averages> {
  const none: Averages = {
    avg: [null, null, null],
    source: 'unknown',
    approximate: false,
    running: null,
    total: null,
  }

  if (process.platform === 'win32') {
    const w = await readWindowsApprox(cores, warnings)
    return w
      ? { ...none, avg: [w[0], w[1], w[2]], source: 'os', approximate: true }
      : none
  }

  if (process.platform === 'linux') {
    const text = await tryRead('/proc/loadavg')
    const parsed = text === null ? null : parseLoadavg(text)
    if (parsed) {
      return {
        avg: parsed.avg,
        source: 'proc',
        approximate: false,
        running: parsed.running,
        total: parsed.total,
      }
    }
    warnings.push('/proc/loadavg unavailable — falling back to os.loadavg()')
  }

  // macOS / BSD / fallback
  const la = os.loadavg()
  if (la.length === 3 && la.every((n) => Number.isFinite(n))) {
    return { ...none, avg: [la[0], la[1], la[2]], source: 'os' }
  }
  warnings.push('no load average source available')
  return none
}

function emptySnapshot(warnings: string[]): LoadSnapshot {
  return {
    avg1m: null,
    avg5m: null,
    avg15m: null,
    source: 'unknown',
    at: metricsNowIso(),
    cores: null,
    coresSource: 'unknown',
    perCore1m: null,
    perCore5m: null,
    perCore15m: null,
    status: 'unknown',
    trend: 'unknown',
    saturated: null,
    headroomCores: null,
    runningProcs: null,
    blockedProcs: null,
    totalProcs: null,
    pressure: null,
    recentPeakPerCore1m: null,
    approximate: false,
    warnings,
  }
}

/**
 * يقرا الحمل الكامل. لا يرمي exception — أي فشل بيرجع قيم null مع تنبيه.
 */
export async function readLoad(options: LoadReadOptions = {}): Promise<LoadSnapshot> {
  const warnings: string[] = []
  try {
    const { cores, source: coresSource } = await resolveCores(options.coresOverride)
    const isLinux = process.platform === 'linux'

    // القراءات مستقلة عن بعض → بتشتغل بالتوازي
    const [averages, procStat, pressure] = await Promise.all([
      readAverages(cores, warnings),
      isLinux && !options.skipProcs ? readProcStat() : Promise.resolve(null),
      isLinux && !options.skipPressure ? readPressure() : Promise.resolve(null),
    ])

    const [a1, a5, a15] = averages.avg
    const norm = (a: number | null): number | null =>
      a !== null && cores !== null && cores > 0 ? a / cores : null
    const p1 = norm(a1)
    const p5 = norm(a5)
    const p15 = norm(a15)

    const r2 = (n: number | null): number | null => (n === null ? null : round(n))

    // العمليات الشغالة بتشمل الـ Agent نفسه وهو بيقرا → نطرح ١
    const runningRaw = procStat?.running ?? averages.running
    const runningProcs =
      options.skipProcs || runningRaw === null ? null : Math.max(runningRaw - 1, 0)

    return {
      avg1m: r2(a1),
      avg5m: r2(a5),
      avg15m: r2(a15),
      source: averages.source,
      at: metricsNowIso(),
      cores,
      coresSource,
      perCore1m: r2(p1),
      perCore5m: r2(p5),
      perCore15m: r2(p15),
      status: classifyLoad(p1, options.thresholds),
      trend: computeTrend(a1, a15, cores),
      saturated: p1 === null ? null : p1 >= 1,
      headroomCores: a1 !== null && cores !== null ? round(Math.max(cores - a1, 0)) : null,
      runningProcs,
      blockedProcs: procStat?.blocked ?? null,
      totalProcs: options.skipProcs ? null : averages.total,
      pressure,
      recentPeakPerCore1m: recordAndPeak(p1),
      approximate: averages.approximate,
      warnings,
    }
  } catch (e) {
    warnings.push(`load read failed: ${errMsg(e)}`)
    return emptySnapshot(warnings)
  }
}

// ------------------------------------------------------------------
// مساعدات للـ collector / payload / log
// ------------------------------------------------------------------

/** يحوّل النتيجة لحقول جاهزة للـ heartbeat payload */
export function loadToPayloadFields(l: LoadSnapshot): LoadPayloadFields {
  return {
    loadAvg1m: l.avg1m,
    loadAvg5m: l.avg5m,
    loadAvg15m: l.avg15m,
    loadPerCore1m: l.perCore1m,
    loadStatus: l.status,
    loadTrend: l.trend,
    loadSaturated: l.saturated,
    loadHeadroomCores: l.headroomCores,
    loadBlockedProcs: l.blockedProcs,
    loadBottleneck: l.pressure?.bottleneck ?? 'none',
    loadApproximate: l.approximate,
  }
}

/** سطر ملخص للـ log */
export function loadSummary(l: LoadSnapshot): string {
  const avg = [l.avg1m, l.avg5m, l.avg15m].map((n) => (n === null ? '?' : n.toFixed(2))).join(' / ')
  return (
    `Load: ${avg}` +
    ` | cores=${l.cores ?? '?'}` +
    ` perCore=${l.perCore1m ?? '?'}` +
    ` status=${l.status} trend=${l.trend}` +
    (l.saturated ? ' SATURATED' : '') +
    (l.blockedProcs ? ` blocked=${l.blockedProcs}` : '') +
    (l.pressure && l.pressure.bottleneck !== 'none' ? ` bottleneck=${l.pressure.bottleneck}` : '') +
    (l.approximate ? ' (approx)' : '') +
    ` [${l.source}]`
  )
}

/** دوال داخلية متاحة للاختبار فقط */
export const _internal = {
  parseLoadavg,
  parseProcStat,
  parsePsi,
  parseCpuMax,
  parseCfs,
  pickBottleneck,
  readWindowsApprox,
}