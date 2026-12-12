/**
 * src/tunnel/types.ts
 * ==================================================================
 * أنواع نفق الـ Agent (WireGuard) — تعريف فقط، من غير أوامر نظام
 *
 * يوحّد الأسماء بين:
 *   wireguard.ts  → تشغيل/إيقاف
 *   stats.ts      → قراءة حالة/إحصائيات
 *   manager.ts    → واجهة موحّدة لـ index / gather
 *   heartbeat/payload → حقول النبضة
 * ==================================================================
 */

// ------------------------------------------------------------------
// حالة تشغيل النفق
// ------------------------------------------------------------------

/** حالة منطقية يفهمها الباك والداشبورد */
export type TunnelUpState = boolean

/**
 * مصدر آخر قراءة لحالة النفق
 * - wg_show: خرج `wg show`
 * - wg_quick: wg-quick up/down
 * - sysfs / netlink لاحقًا
 * - net_counters: استدلال من واجهة الشبكة فقط (مرحلة gather الحالية)
 * - unknown
 */
export type TunnelStatsSource =
  | 'wg_show'
  | 'wg_quick'
  | 'sysfs'
  | 'net_counters'
  | 'config'
  | 'unknown'

/** نتيجة محاولة up/down */
export type TunnelActionResult = {
  ok: boolean
  action: 'up' | 'down' | 'reload' | 'status'
  message: string
  /** كود خروج العملية إن وُجد */
  exitCode: number | null
  durationMs: number
  at: string
}

// ------------------------------------------------------------------
// إعداد مطلوب لتشغيل النفق (من config + باك لاحقًا)
// ------------------------------------------------------------------

export type TunnelConfig = {
  /** تفعيل النفق من env */
  enabled: boolean
  /** اسم الواجهة — افتراضي wg0 */
  interfaceName: string
  /** مسار ملف الإعداد، مثل /etc/wireguard/wg0.conf */
  configPath: string | null
  /** عنوان الـ peer داخل النفق إن عُرف من الباك */
  peerIp: string | null
  /** endpoint عام اختياري للتشخيص */
  endpointHost: string | null
  endpointPort: number | null
}

// ------------------------------------------------------------------
// Peer / Handshake
// ------------------------------------------------------------------

export type TunnelPeerInfo = {
  /** المفتاح العام للـ peer (قصير للوج — ليس سرًا خاصًا) */
  publicKey: string | null
  /** endpoint ظاهر من wg show: host:port */
  endpoint: string | null
  /** IP أو CIDR مسموح allowed ips — أول قيمة أو ملخص */
  allowedIps: string | null
  /** آخر handshake ناجح (Date) إن عُرف */
  lastHandshakeAt: Date | null
  /** عمر آخر handshake بالثواني (الآن - lastHandshake) */
  lastHandshakeAgeSec: number | null
  /** بايتات استقبال تراكمية على هذا الـ peer */
  rxBytes: number | null
  /** بايتات إرسال تراكمية */
  txBytes: number | null
  /** ثواني keep-alive إن وُجدت */
  persistentKeepaliveSec: number | null
}

// ------------------------------------------------------------------
// لقطة حالة كاملة (خرج stats / manager.status)
// ------------------------------------------------------------------

/**
 * الحالة الحية للنفق — المصدر الأساسي لـ gather/payload
 * الأسماء متوافقة مع TunnelSnapshot في heartbeat/payload.ts
 */
export type TunnelStatus = {
  /** هل الواجهة مرفوعة والنفق يُعتبر شغّالًا؟ */
  tunnelUp: boolean

  /** اسم الواجهة الفعلي (wg0…) */
  tunnelInterface: string | null

  /** IP الـ peer أو عنوان داخل النفق للعرض/التوجيه */
  tunnelPeerIp: string | null

  /** عمر آخر handshake بالثواني؛ null لو ما فيش handshake */
  lastHandshakeAgeSec: number | null

  /** وقت آخر handshake ISO إن عُرف */
  lastHandshakeAt: string | null

  /** بايتات تراكمية على النفق (مش معدل/ث) */
  tunnelRxBytes: number | null
  tunnelTxBytes: number | null

  /**
   * هل اعتبرنا النفق «صحي» للتشغيل؟
   * مثلًا: up + handshake حديث ضمن عتبة
   */
  healthy: boolean

  /** سبب unhealthy أو تفصيل قصير */
  detail: string | null

  /** peers (عادة peer واحد للـ Agent) */
  peers: TunnelPeerInfo[]

  source: TunnelStatsSource
  collectedAt: string
}

// ------------------------------------------------------------------
// خيارات قراءة / سياسة صحة
// ------------------------------------------------------------------

export type TunnelStatsOptions = {
  interfaceName?: string
  /**
   * أقصى عمر handshake بالثواني لاعتبار النفق healthy
   * افتراضي شائع: 180–300
   */
  maxHandshakeAgeSec?: number
  /** إن true: واجهة up من غير handshake → tunnelUp true لكن healthy false */
  allowUpWithoutHandshake?: boolean
}

export type TunnelManagerOptions = {
  config: TunnelConfig
  stats?: TunnelStatsOptions
  /**
   * لا تشغّل أوامر wg لو disabled
   */
  dryRun?: boolean
}

// ------------------------------------------------------------------
// أخطاء مُصنَّفة (للوج والـ manager)
// ------------------------------------------------------------------

export type TunnelErrorCode =
  | 'DISABLED'
  | 'CONFIG_MISSING'
  | 'WG_NOT_INSTALLED'
  | 'INTERFACE_MISSING'
  | 'PERMISSION_DENIED'
  | 'COMMAND_FAILED'
  | 'TIMEOUT'
  | 'PARSE_FAILED'
  | 'UNKNOWN'

export class TunnelError extends Error {
  readonly code: TunnelErrorCode
  readonly causeMessage: string | null

  constructor(code: TunnelErrorCode, message: string, causeMessage?: string) {
    super(message)
    this.name = 'TunnelError'
    this.code = code
    this.causeMessage = causeMessage ?? null
  }
}

// ------------------------------------------------------------------
// تحويل إلى شكل النبضة (heartbeat/payload TunnelSnapshot)
// ------------------------------------------------------------------

/**
 * يطابق TunnelSnapshot في payload.ts
 */
export type TunnelPayloadFields = {
  tunnelUp?: boolean | null
  lastHandshakeAgeSec?: number | null
  tunnelTxBytes?: number | string | null
  tunnelRxBytes?: number | string | null
  tunnelPeerIp?: string | null
  tunnelInterface?: string | null
}

export function tunnelStatusToPayloadFields(
  status: TunnelStatus,
): TunnelPayloadFields {
  return {
    tunnelUp: status.tunnelUp,
    lastHandshakeAgeSec: status.lastHandshakeAgeSec,
    tunnelTxBytes: status.tunnelTxBytes,
    tunnelRxBytes: status.tunnelRxBytes,
    tunnelPeerIp: status.tunnelPeerIp,
    tunnelInterface: status.tunnelInterface,
  }
}

/** لقطة «نفق مطفي / مش مفعّل» ثابتة */
export function tunnelDisabledStatus(
  interfaceName: string | null = null,
): TunnelStatus {
  return {
    tunnelUp: false,
    tunnelInterface: interfaceName,
    tunnelPeerIp: null,
    lastHandshakeAgeSec: null,
    lastHandshakeAt: null,
    tunnelRxBytes: null,
    tunnelTxBytes: null,
    healthy: false,
    detail: 'tunnel disabled or not started',
    peers: [],
    source: 'config',
    collectedAt: new Date().toISOString(),
  }
}

/** دمج جزئي من عدادات net فقط (قبل wg show) */
export function tunnelStatusFromNetCounters(input: {
  interfaceName: string | null
  rxBytes: number | null
  txBytes: number | null
  operUp?: boolean | null
  peerIp?: string | null
}): TunnelStatus {
  const up = input.operUp === true
  return {
    tunnelUp: up,
    tunnelInterface: input.interfaceName,
    tunnelPeerIp: input.peerIp ?? null,
    lastHandshakeAgeSec: null,
    lastHandshakeAt: null,
    tunnelRxBytes: input.rxBytes,
    tunnelTxBytes: input.txBytes,
    healthy: false,
    detail: up
      ? 'interface up — handshake not verified yet'
      : 'interface not up',
    peers: [],
    source: 'net_counters',
    collectedAt: new Date().toISOString(),
  }
}

// ------------------------------------------------------------------
// ثوابت مساعدة للـ manager/stats
// ------------------------------------------------------------------

export const DEFAULT_WG_INTERFACE = 'wg0'
export const DEFAULT_MAX_HANDSHAKE_AGE_SEC = 180

export function resolveTunnelConfig(partial: {
  enabled?: boolean
  interfaceName?: string | null
  configPath?: string | null
  peerIp?: string | null
  endpointHost?: string | null
  endpointPort?: number | null
}): TunnelConfig {
  const iface =
    partial.interfaceName?.trim() || DEFAULT_WG_INTERFACE
  return {
    enabled: partial.enabled === true,
    interfaceName: iface,
    configPath: partial.configPath?.trim() || null,
    peerIp: partial.peerIp?.trim() || null,
    endpointHost: partial.endpointHost?.trim() || null,
    endpointPort:
      typeof partial.endpointPort === 'number' &&
      Number.isFinite(partial.endpointPort)
        ? partial.endpointPort
        : null,
  }
}

export default {
  TunnelError,
  tunnelStatusToPayloadFields,
  tunnelDisabledStatus,
  tunnelStatusFromNetCounters,
  resolveTunnelConfig,
  DEFAULT_WG_INTERFACE,
  DEFAULT_MAX_HANDSHAKE_AGE_SEC,
}