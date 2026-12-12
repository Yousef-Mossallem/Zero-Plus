/**
 * backend/src/modules/agents/agents.schema.ts
 * ==================================================================
 * Zero Plus - Agent Validation (Zod)
 *
 * يغطي:
 *   1) تفعيل النفق من الداشبورد (enable-tunnel)
 *      → توليد AGENT_TOKEN + أمر التثبيت
 *   2) نبضة الـ Agent (heartbeat) من السيرفر الداخلي
 *      → تحديث Server + تسجيل AgentHeartbeat
 *   3) استعلامات اختيارية (آخر نبضات / حالة النفق)
 *
 * ملاحظات أمان:
 *   - التوكن يُعرض مرة واحدة عند التفعيل (أو عند إعادة التوليد)
 *   - في DB يُفضَّل تخزين hash (agentTokenHash) والنص الخام اختياري/مؤقت
 *   - مسار الـ heartbeat داخلي: يتحقق من Bearer AGENT_TOKEN وليس JWT المستخدم
 *
 * الحقول متوافقة مع:
 *   Server (agentToken, agentTokenHash, agentVersion, agentOs, agentArch,
 *           lastAgentAt, tunnelUp, tunnelPeerIp, agentCpuPercent, ...)
 *   AgentHeartbeat (سجل تاريخي لكل نبضة)
 * ==================================================================
 */

import { z } from 'zod'

// ------------------------------------------------------------------
// مشترك
// ------------------------------------------------------------------

const uuidSchema = z.string().uuid('معرّف غير صالح')

/** نظام تشغيل الـ Agent — متوافق مع Prisma enum AgentOs */
export const agentOsSchema = z.enum(
  ['LINUX', 'WINDOWS', 'DARWIN', 'UNKNOWN'],
  {
    message: 'نظام التشغيل يجب أن يكون LINUX أو WINDOWS أو DARWIN أو UNKNOWN',
  },
)

export type AgentOsInput = z.infer<typeof agentOsSchema>

const agentOsInputSchema = z
  .string()
  .trim()
  .transform((val): AgentOsInput => {
    const upper = val.toUpperCase()
    if (upper === 'WIN32' || upper === 'WINDOWS') return 'WINDOWS'
    if (upper === 'MACOS' || upper === 'DARWIN') return 'DARWIN'
    if (upper === 'LINUX') return 'LINUX'
    return 'UNKNOWN'
  })
  .pipe(agentOsSchema)

/** معمارية شائعة */
const agentArchSchema = z
  .string()
  .trim()
  .max(32)
  .regex(/^[a-zA-Z0-9_-]+$/, 'صيغة المعمارية غير صالحة')
  .optional()
  .nullable()

/** نسبة مئوية 0–100 (أو قيم قريبة للسماح بهامش قياس) */
const percentSchema = z
  .number()
  .finite()
  .min(0)
  .max(100.5)
  .optional()
  .nullable()

/** رقم غير سالب */
const nonNegIntSchema = z.number().int().min(0).optional().nullable()

const nonNegFloatSchema = z.number().finite().min(0).optional().nullable()

/** إصدار الـ Agent مثل 1.0.0 أو 1.2.3-beta */
const agentVersionSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional()
  .nullable()

const hostnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .optional()
  .nullable()

const interfaceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_.:-]+$/, 'اسم واجهة الشبكة غير صالح')
  .optional()
  .nullable()

const bigIntBytesSchema = z
  .union([
    z.number().int().min(0),
    z.string().trim().regex(/^\d+$/, 'قيمة البايتات يجب أن تكون أرقامًا فقط'),
  ])
  .optional()
  .nullable()
  .transform((v) => {
    if (v === undefined || v === null) return null
    return BigInt(v)
  })

const sentAtSchema = z
  .union([
    z.date(),
    z.string().datetime({ offset: true }),
    z.string().datetime(),
  ])
  .optional()
  .nullable()
  .transform((v) => {
    if (v === undefined || v === null) return null
    return v instanceof Date ? v : new Date(v)
  })

// Reject control characters, whitespace, and shell metacharacters
const UNSAFE_URL_CHARS = /[\x00-\x1f\x7f\s;&|`$(){}[\]<>\\'"!*?~#]/

export const originHealthUrlSchema = z
  .string()
  .trim()
  .min(1, 'رابط فحص الأصل مطلوب')
  .max(2048, 'رابط فحص الأصل طويل جدًا')
  .refine((val) => !UNSAFE_URL_CHARS.test(val), {
    message: 'الرابط يحتوي على أحرف غير مسموح بها',
  })
  .refine(
    (val) => {
      try {
        const parsed = new URL(val)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return false
        }
        if (parsed.username !== '' || parsed.password !== '') {
          return false
        }
        return parsed.hostname.length > 0
      } catch {
        return false
      }
    },
    {
      message:
        'رابط فحص الأصل يجب أن يكون HTTP أو HTTPS صالحًا وبدون بيانات اعتماد',
    },
  )

// ==================================================================
// Params
// ==================================================================

/**
 * POST /servers/:serverId/enable-tunnel
 * GET  /servers/:serverId/agent-status  (اختياري)
 * GET  /servers/:serverId/heartbeats    (اختياري)
 */
export const serverIdParamsSchema = z
  .object({
    serverId: uuidSchema,
  })
  .strict()

/**
 * توافق مع مسارات قديمة تستخدم :id
 * يُفضّل توحيد الاسم على serverId في الـ routes
 */
export const serverIdAliasParamsSchema = z
  .object({
    id: uuidSchema.optional(),
    serverId: uuidSchema.optional(),
  })
  .strict()
  .refine((d) => !!(d.serverId || d.id), {
    message: 'معرّف السيرفر مطلوب',
  })
  .transform((d) => ({
    serverId: (d.serverId || d.id) as string,
  }))

// ==================================================================
// 1) تفعيل النفق — من لوحة التحكم (JWT + صلاحية servers:enable-agent)
// ==================================================================

/**
 * POST /servers/:serverId/enable-tunnel
 *
 * body اختياري:
 *   - rotateToken: إعادة توليد توكن جديد (يلغي القديم)
 *   - tunnelEnabled: تفعيل أو تعطيل النفق (افتراضي true)
 *   - originHealthUrl: رابط فحص الأصل المحلي (HTTP/HTTPS فقط)
 *   - preferOs / preferArch: لتخصيص سطر الأمر الراجع
 */
export const enableTunnelBodySchema = z
  .object({
    /** true = امسح التوكن القديم وولّد واحد جديد */
    rotateToken: z.boolean().optional().default(false),

    /** تفعيل النفق في إعدادات الـ Agent (افتراضي true) */
    tunnelEnabled: z.boolean().optional().default(true),

    /** رابط فحص صحة الأصل المحلي (اختياري، HTTP/HTTPS فقط بدون credentials) */
    originHealthUrl: originHealthUrlSchema.optional(),

    /** تلميح لنظام التشغيل عند بناء الأمر (لا يُحفظ كحقيقة) */
    preferOs: agentOsSchema.optional(),

    /** تلميح للمعمارية: amd64 | arm64 */
    preferArch: z
      .enum(['amd64', 'arm64', 'x86_64', 'aarch64'])
      .optional(),
  })
  .strict()

export type EnableTunnelInput = Omit<
  z.infer<typeof enableTunnelBodySchema>,
  'tunnelEnabled'
> & {
  tunnelEnabled?: boolean
  /** @deprecated Kept for backward compatibility with existing consumers */
  installChannel?: 'script' | 'docker' | 'binary'
}

// ==================================================================
// 2) Heartbeat — من الـ Agent (مصادقة AGENT_TOKEN)
// ==================================================================

/**
 * POST /internal/agent/heartbeat
 *
 * المصادقة: Authorization: Bearer <AGENT_TOKEN>
 * أو هيدر بديل: X-Agent-Token: <AGENT_TOKEN>
 *
 * الـ service يفك التوكن → يجد Server → يحدّث snapshot على Server
 * ويسجّل صف في AgentHeartbeat
 */
export const agentHeartbeatBodySchema = z
  .object({
    // ---------- هوية الـ Agent ----------
    sentAt: sentAtSchema,
    agentVersion: agentVersionSchema,
    os: agentOsInputSchema.optional().nullable(),
    agentOs: agentOsInputSchema.optional().nullable(),
    arch: agentArchSchema,
    agentArch: agentArchSchema,
    hostname: hostnameSchema,
    cpuCount: nonNegIntSchema,
    serverId: z.string().trim().min(1).max(128).optional().nullable(),

    // ---------- العتاد (Hardware) ----------
    cpuModel: z.string().trim().min(1).max(255).optional().nullable(),
    cpuCores: nonNegIntSchema,
    cpuSpeedMHz: nonNegFloatSchema,
    memTotalBytes: bigIntBytesSchema,
    diskTotalBytes: bigIntBytesSchema,
    diskMount: z.string().trim().min(1).max(128).optional().nullable(),

    // ---------- حالة النفق (WireGuard / tunnel) ----------
    tunnelUp: z.boolean().optional().default(false),

    /** ثواني منذ آخر handshake ناجح مع الـ peer */
    lastHandshakeAgeSec: nonNegIntSchema,

    /** بايتات تراكمية على النفق (للمراقبة) */
    tunnelTxBytes: bigIntBytesSchema,
    tunnelRxBytes: bigIntBytesSchema,

    // Note: tunnelPeerIp is intentionally not accepted from Agent heartbeat input;
    // it is backend-assigned during tunnel registration.
    tunnelInterface: interfaceNameSchema,

    // ---------- مقاييس المضيف ----------
    cpuPercent: percentSchema,
    ramPercent: percentSchema,
    ramUsedBytes: bigIntBytesSchema,
    ramAvailableBytes: bigIntBytesSchema,
    diskPercent: percentSchema,
    diskUsedBytes: bigIntBytesSchema,
    loadAvg1m: nonNegFloatSchema,
    loadAvg5m: nonNegFloatSchema,
    loadAvg15m: nonNegFloatSchema,

    /** معدل الشبكة منذ آخر نبضة (بايت/ثانية) */
    netTxBytesPs: nonNegFloatSchema,
    netRxBytesPs: nonNegFloatSchema,
    netInterface: interfaceNameSchema,

    // ---------- صحة الـ Origin من منظور الـ Agent ----------
    originOk: z.boolean().optional().nullable(),
    originLatMs: nonNegIntSchema,
    originStatusCode: z.number().int().min(0).max(599).optional().nullable(),
    originError: z.string().trim().max(500).optional().nullable(),

    /**
     * تقدير السعة من الـ Agent نفسه (اختياري)
     * يُحفظ على Server.estimatedMaxRps وعلى النبضة
     */
    suggestedMaxRps: nonNegIntSchema,

    // ---------- قياسات/تشخيص إضافي ----------
    metricsWarnings: z.array(z.string().max(500)).max(50).optional().nullable(),
    collectDurationMs: nonNegFloatSchema,
    capacityConstraint: z.string().trim().max(128).optional().nullable(),
    trafficInvalid: z.boolean().optional().nullable(),

    /**
     * حقول إضافية مستقبلية بدون كسر الـ schema
     */
    meta: z.record(z.string(), z.unknown()).optional().nullable(),
  })
  .transform(({ os, arch, agentOs, agentArch, ...rest }) => ({
    ...rest,
    agentOs: agentOs ?? os ?? null,
    agentArch: agentArch ?? arch ?? null,
  }))

export type AgentHeartbeatInput = z.infer<typeof agentHeartbeatBodySchema>

// ==================================================================
// 3) استعلامات اختيارية (للداشبورد)
// ==================================================================

/**
 * GET /servers/:serverId/heartbeats
 * آخر N نبضة لمخططات السعة / التسعير
 */
export const listHeartbeatsQuerySchema = z.object({
  /** عدد الصفوف (الأحدث أولاً) */
  limit: z.coerce.number().int().min(1).max(500).default(50),

  /**
   * من تاريخ (ISO) — اختياري
   * مثال: 2026-11-01T00:00:00.000Z
   */
  from: z
    .string()
    .datetime({ offset: true })
    .optional()
    .or(z.string().datetime().optional()),

  to: z
    .string()
    .datetime({ offset: true })
    .optional()
    .or(z.string().datetime().optional()),

  /** فقط النبضات والنفق Up */
  tunnelUpOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
})

export type ListHeartbeatsQuery = z.infer<typeof listHeartbeatsQuerySchema>

/**
 * GET /servers/:serverId/agent-status
 * ملخص سريع لحالة الـ Agent (من snapshot على Server)
 * مفيش query — params فقط
 */
export const emptyQuerySchema = z.object({}).strict().optional().default({})

// ==================================================================
// 4) إبطال / تدوير التوكن (اختياري من الداشبورد)
// ==================================================================

/**
 * POST /servers/:serverId/rotate-agent-token
 * أو يُغطّى عبر enable-tunnel مع rotateToken: true
 *
 * body فاضي أو تأكيد صريح
 */
export const rotateAgentTokenBodySchema = z
  .object({
    /** يجب true لتأكيد التدوير */
    confirm: z.literal(true).optional(),
  })
  .strict()
  .optional()
  .default({})

export type RotateAgentTokenInput = z.infer<typeof rotateAgentTokenBodySchema>

/**
 * POST /servers/:serverId/disable-agent
 * إيقاف اعتماد التوكن الحالي (مسح hash / تعليم tunnel لأسفل)
 */
export const disableAgentBodySchema = z
  .object({
    /** مسح التوكن نهائيًا من DB */
    revokeToken: z.boolean().optional().default(true),
  })
  .strict()
  .default({ revokeToken: true })

export type DisableAgentInput = z.infer<typeof disableAgentBodySchema>

// ==================================================================
// 4.5) تسجيل نفق WireGuard (من الـ Agent — مصادقة AGENT_TOKEN)
// ==================================================================

/**
 * WireGuard Base64 public key format: 43 Base64 chars + '=' (32 bytes).
 * Confirmed against agent/src/tunnel/wireguard.ts (KEY_RE).
 */
export const WIREGUARD_PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/

export const wireGuardPublicKeySchema = z
  .string()
  .trim()
  .regex(
    WIREGUARD_PUBLIC_KEY_RE,
    'مفتاح WireGuard العام غير صالح (يجب أن يكون 43 حرف Base64 متبوعًا بـ =)',
  )

/**
 * POST /internal/agent/tunnel/register
 * يقبل المفتاح العام للـ Agent فقط.
 */
export const tunnelRegisterBodySchema = z
  .object({
    publicKey: wireGuardPublicKeySchema,
  })
  .strict()

export type TunnelRegisterInput = z.infer<typeof tunnelRegisterBodySchema>

export const tunnelRegisterResponseSchema = z.object({
  hubPublicKey: wireGuardPublicKeySchema,
  hubEndpoint: z.string().min(1),
  agentTunnelIp: z.string().min(1),
  hubTunnelIp: z.string().min(1),
})

export type TunnelRegisterResponse = z.infer<typeof tunnelRegisterResponseSchema>

/**
 * تقرير حالة الـ peer من الـ Hub (Gateway)
 */
export const hubPeerStatusBodySchema = z
  .object({
    publicKey: wireGuardPublicKeySchema,
    serverId: uuidSchema.optional(),
    tunnelUp: z.boolean(),
    lastHandshakeAgeSec: nonNegIntSchema,
    lastHandshakeAt: sentAtSchema,
    tunnelRxBytes: bigIntBytesSchema,
    tunnelTxBytes: bigIntBytesSchema,
  })
  .strict()

export type HubPeerStatusInput = z.infer<typeof hubPeerStatusBodySchema>

// ==================================================================
// 5) أشكال مساعدة للاستجابة (توثيق / type-only — مش validation وارد)
// ==================================================================

/**
 * شكل أمر التثبيت الراجع من enable-tunnel
 * (للاستخدام في TypeScript على الـ service/routes — مش Zod request)
 */
export type InstallCommandPayload = {
  /** @deprecated Kept for backward compatibility with existing consumers */
  channel?: 'script' | 'docker' | 'binary'
  /** الأمر الكامل للنسخ واللصق (Linux / macOS) */
  command: string
  /** أمر التثبيت على Windows PowerShell (اختياري) */
  windowsCommand?: string
  /** التوكن مرة واحدة — لا يُعاد في GET لاحق */
  agentToken: string
  /** متى ينتهي عرض التوكن في الواجهة (اختياري) */
  tokenHint?: string
  serverId: string
  domain?: string
  apiUrl?: string
  heartbeatPath?: string
  tunnelRegisterPath?: string
  registrationRequired?: boolean
  ipAllocationMode?: 'backend_on_register'
  registrationNote?: string
  tunnelEnabled?: boolean
  originHealthUrl?: string | null
  preferOs?: AgentOsInput
  preferArch?: string
  /** رابط وثائق أو سكربت */
  docsUrl?: string
}

/**
 * ملخص حالة الـ Agent من Server snapshot
 */
export type AgentStatusSnapshot = {
  serverId: string
  hasToken: boolean
  tunnelUp: boolean
  lastAgentAt: string | null
  agentVersion: string | null
  agentOs: AgentOsInput | null
  agentArch: string | null
  hostname?: string | null
  cpuModel?: string | null
  memTotalBytes?: string | null
  diskTotalBytes?: string | null
  agentCpuPercent: number | null
  agentRamPercent: number | null
  agentDiskPercent: number | null
  agentLoadAvg1m: number | null
  estimatedMaxRps: number | null
  agentOriginOk: boolean | null
  agentOriginLatMs: number | null
  agentOriginStatusCode?: number | null
  agentOriginError?: string | null
  tunnelPeerIp: string | null
  tunnelInterface?: string | null
  lastHandshakeAgeSec?: number | null
  tunnelRxBytes?: string | null
  tunnelTxBytes?: string | null
  netRxBytesPs?: number | null
  netTxBytesPs?: number | null
  netInterface?: string | null
  /** هل آخر نبضة ضمن نافذة fresh (مثلاً 2 دقيقة) */
  isFresh: boolean
}

// ==================================================================
// Types المُصدَّرة للـ service / routes
// ==================================================================

export type ServerIdParams = z.infer<typeof serverIdParamsSchema>
export type EnableTunnelBody = EnableTunnelInput
export type AgentHeartbeatBody = AgentHeartbeatInput
