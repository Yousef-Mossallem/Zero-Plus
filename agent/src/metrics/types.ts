/**
 * src/metrics/types.ts
 * ==================================================================
 * أنواع المقاييس فقط — لا قراءة نظام هنا
 *
 * تُستخدم في:
 *   cpu / memory / disk / load / net
 *   collector.ts
 *   ثم تُمرَّر عبر gather → heartbeat/payload
 * ==================================================================
 */

import type { LoadReadOptions } from './load.js'

// ------------------------------------------------------------------
// Hardware — مواصفات شبه ثابتة
// ------------------------------------------------------------------

/**
 * لقطة مواصفات العتاد / النظام
 * (اسم المعالج، الأنوية، أحجام RAM/Disk — مش نسبة الاستخدام)
 */
export type HardwareInfo = {
  /** مثال: "Intel(R) Xeon(R) CPU ..." أو null لو غير متاح */
  cpuModel: string | null
  /** عدد الأنوية المنطقية (logical cores) */
  cpuCores: number | null
  /** عدد الأنوية الفيزيائية إن عُرفت */
  cpuPhysicalCores: number | null
  /** مقبس/sockets إن عُرف */
  cpuSockets: number | null
  /** تردد أساسي أو متوسط MHz */
  cpuSpeedMHz: number | null
  /** أقصى تردد MHz إن وُجد */
  cpuSpeedMaxMHz: number | null
  /** إجمالي الرام بالبايت */
  memTotalBytes: number | null
  /** إجمالي مساحة القرص المقاس بالبايت */
  diskTotalBytes: number | null
  /** نقطة التركيب، مثل "/" أو "C:\\" */
  diskMount: string | null
  /** نوع/وصف قرص إن وُجد (NVMe/SSD/…) — اختياري وغير مضمون على VPS */
  diskType: string | null
  /** اسم المضيف وقت القياس (اختياري؛ الهوية الأساسية من identity) */
  hostname: string | null
  /** مصدر القراءة: systeminformation | proc | wmi | unknown */
  source: MetricsSource
  /** وقت أخذ لقطة العتاد ISO */
  collectedAt: string
}

// ------------------------------------------------------------------
// Utilization — حمل حي
// ------------------------------------------------------------------

/**
 * استخدام الموارد الآن (بعد عيّنة زمنية حيث يلزم)
 */
export type UtilizationInfo = {
  /** 0–100 */
  cpuPercent: number | null
  /** 0–100 */
  ramPercent: number | null
  ramUsedBytes: number | null
  ramAvailableBytes: number | null
  /** أحيانًا مفيد للتشخيص (cache/buffers على Linux) */
  ramCachedBytes: number | null
  /** 0–100 للقسم المقاس */
  diskPercent: number | null
  diskUsedBytes: number | null
  diskAvailableBytes: number | null
  /** load average 1 / 5 / 15 دقيقة (Linux؛ على Windows غالبًا null) */
  loadAvg1m: number | null
  loadAvg5m: number | null
  loadAvg15m: number | null
  source: MetricsSource
  collectedAt: string
}

// ------------------------------------------------------------------
// Per-subsystem raw reads (قبل التجميع)
// ------------------------------------------------------------------

export type CpuReading = {
  model: string | null
  cores: number | null
  physicalCores: number | null
  sockets: number | null
  speedMHz: number | null
  speedMaxMHz: number | null
  /** استخدام بعد عيّنة */
  usagePercent: number | null
  /** مدة العيّنة ms إن طُبّقت */
  sampleMs: number | null
  source: MetricsSource
  at: string
}

export type MemoryReading = {
  totalBytes: number | null
  usedBytes: number | null
  availableBytes: number | null
  cachedBytes: number | null
  /** 0–100 */
  usedPercent: number | null
  source: MetricsSource
  at: string
}

export type DiskReading = {
  mount: string | null
  type: string | null
  totalBytes: number | null
  usedBytes: number | null
  availableBytes: number | null
  /** 0–100 */
  usedPercent: number | null
  source: MetricsSource
  at: string
}

export type LoadReading = {
  avg1m: number | null
  avg5m: number | null
  avg15m: number | null
  source: MetricsSource
  at: string
}

/** حالة تشغيل الواجهة كما تُقرأ من النظام (مش تقدير استعمال) */
export type NetOperState = 'up' | 'down' | 'unknown'

/**
 * عدادات تراكمية على واجهة واحدة (ليست معدلًا).
 * الفرق الزمني و bytes/s يُحسبان في traffic/sampler.
 * counterReset = true يعني العداد رجع لورا عن القراءة السابقة
 * (إعادة تشغيل / إعادة تهيئة / التفاف) — الـ sampler يتجاهل فرق هذه الدورة.
 */
export type NetInterfaceCountersReading = {
  interfaceName: string | null
  ifindex?: number | null
  rxBytes: number | null
  txBytes: number | null
  rxPackets: number | null
  txPackets: number | null
  rxErrors: number | null
  txErrors: number | null
  rxDropped: number | null
  txDropped: number | null
  operState: NetOperState
  /** سرعة الرابط بالميجابت/ث إن عُرفت — لحساب نسبة الاستغلال لاحقًا، مش هنا */
  linkSpeedMbps: number | null
  counterReset: boolean
  source: MetricsSource
  at: string
}

export type NetCountersReading = NetInterfaceCountersReading & {
  /** Link state as a boolean for consumers that do not need the raw enum. */
  up?: boolean | null
  /** Per-interface counters and tunnel counters are collector enrichments. */
  interfaces?: NetInterfaceCountersReading[]
  tunnel?: NetInterfaceCountersReading | null
  tunnelRxBytes?: number | null
  tunnelTxBytes?: number | null
}

/**
 * الجزء الذي تُقارن به إعادة التصفير.
 * الـ sampler يمرّره في NetReadOptions.previous إن كان هو مالك الخط الزمني.
 */
export type NetCounterBaseline = {
  interfaceName: string | null
  /** يتغيّر عند إعادة إنشاء الواجهة حتى لو الاسم ثابت */
  ifindex?: number | null
  rxBytes: number | null
  txBytes: number | null
  rxPackets: number | null
  txPackets: number | null
}

// ------------------------------------------------------------------
// Collector output — اللي الـ loop / gather يحتاجه
// ------------------------------------------------------------------

export type MetricsSnapshot = {
  hardware: HardwareInfo
  utilization: UtilizationInfo
  /** آخر عدادات شبكة خام (للـ sampler) */
  net: NetCountersReading | null
  /** زمن التجميع الكلي ms */
  collectDurationMs: number
  /** أخطاء جزئية (فشل disk مثلًا) بدون إسقاط اللقطة كلها */
  warnings: string[]
}

export type MetricsSource =
  | 'systeminformation'
  | 'proc'
  | 'wmi'
  | 'os'
  | 'unknown'

// ------------------------------------------------------------------
// خيارات قراءة اختيارية
// ------------------------------------------------------------------

export type CpuReadOptions = {
  /** مدة عيّنة الاستخدام ms — افتراضي ~400 */
  sampleMs?: number
}

export type DiskReadOptions = {
  /** مسار/حرف للتثبيت؛ افتراضي جذر النظام */
  mount?: string
}

export type NetReadOptions = {
  /** اسم واجهة عامّة مفضّل؛ وإلا تُختار من default route */
  interfaceName?: string
  /**
   * واجهة نفق الـ Agent.
   * الافتراضي داخل readAllNet هو wg0 (نفس ZP_WG_INTERFACE في config.ts).
   * الـ collector يمرّر config.wgInterface عند الاختلاف.
   */
  tunnelInterface?: string
  /**
   * قراءة سابقة يملكها traffic/sampler.
   * إن وُجدت تُستخدم لكشف counterReset بدل ذاكرة هذا الموديول.
   * مصفوفة فاضية = لا يوجد خط أساس (أول عيّنة عند الـ sampler).
   */
  previous?: readonly NetCounterBaseline[] | null
}

export type CollectMetricsOptions = {
  /** Timeout for each live source in milliseconds. */
  timeoutMs?: number
  skipMemory?: boolean
  load?: LoadReadOptions
  forceHardwareRefresh?: boolean
  skipHardware?: boolean
  cpu?: CpuReadOptions
  disk?: DiskReadOptions
  net?: NetReadOptions
  /** تخطي أجزاء لتسريع الاختبار */
  skipCpuSample?: boolean
  skipDisk?: boolean
  skipNet?: boolean
  skipLoad?: boolean
}

// ------------------------------------------------------------------
// تحويل مساعد نحو heartbeat/payload (اختياري من collector)
// ------------------------------------------------------------------

/** يطابق تقريبًا HardwareSnapshot في payload.ts */
export type HardwarePayloadFields = {
  cpuModel?: string | null
  cpuCores?: number | null
  cpuSpeedMHz?: number | null
  memTotalBytes?: number | null
  diskTotalBytes?: number | null
  diskMount?: string | null
}

/** يطابق تقريبًا UtilizationSnapshot في payload.ts */
export type UtilizationPayloadFields = {
  cpuPercent?: number | null
  ramPercent?: number | null
  ramUsedBytes?: number | null
  ramAvailableBytes?: number | null
  diskPercent?: number | null
  diskUsedBytes?: number | null
  loadAvg1m?: number | null
  loadAvg5m?: number | null
  loadAvg15m?: number | null
}

export function hardwareToPayloadFields(h: HardwareInfo): HardwarePayloadFields {
  return {
    cpuModel: h.cpuModel,
    cpuCores: h.cpuCores,
    cpuSpeedMHz: h.cpuSpeedMHz,
    memTotalBytes: h.memTotalBytes,
    diskTotalBytes: h.diskTotalBytes,
    diskMount: h.diskMount,
  }
}

export function utilizationToPayloadFields(
  u: UtilizationInfo,
): UtilizationPayloadFields {
  return {
    cpuPercent: u.cpuPercent,
    ramPercent: u.ramPercent,
    ramUsedBytes: u.ramUsedBytes,
    ramAvailableBytes: u.ramAvailableBytes,
    diskPercent: u.diskPercent,
    diskUsedBytes: u.diskUsedBytes,
    loadAvg1m: u.loadAvg1m,
    loadAvg5m: u.loadAvg5m,
    loadAvg15m: u.loadAvg15m,
  }
}

/** الآن ISO موحّد لكل القراءات */
export function metricsNowIso(): string {
  return new Date().toISOString()
}

export default {
  hardwareToPayloadFields,
  utilizationToPayloadFields,
  metricsNowIso,
}
