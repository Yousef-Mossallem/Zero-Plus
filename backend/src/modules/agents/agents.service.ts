/**
 * backend/src/modules/agents/agents.service.ts
 * ==================================================================
 * Zero Plus - Agent Service
 *
 * المسؤوليات:
 *   1) تفعيل النفق على سيرفر Guard (enable-tunnel)
 *      - توليد AGENT_TOKEN آمن
 *      - حفظ hash في DB (+ التوكن الخام اختياريًا للتطوير)
 *      - بناء أمر التثبيت من متغيرات البيئة
 *      - ما بيلمسش أي حقل DNS / أورجن (originIp / dnsVerified / probe ...)
 *
 *   2) استقبال Heartbeat من الـ Agent
 *      - التحقق من التوكن
 *      - تحديث حقول الـ Agent فقط (tunnelUp / lastAgentAt / مقاييس / agentOriginOk ...)
 *      - GUARD  : بيحدّث status من طبقة الـ Guard (computeGuardStatus: نفق + نبضة حديثة)
 *      - ORIGIN : ما بيكتبش status ولا حقول السعة أبدًا (مسار الأورجن بتاع الـ Probe
 *                 هو مصدر الحقيقة، والنفق ما يكتبش عليه ONLINE بالغلط)
 *      - تسجيل صف في AgentHeartbeat (مع تنظيف دوري للقديم)
 *
 *   3) حالة الـ Agent + آخر النبضات (للداشبورد)
 *   4) تدوير / إبطال التوكن (disableAgent ما بيمسحش سيرفر ولا بيشغّل probe)
 *   5) Sweeper اختياري: يعلّم سيرفرات Guard اللي الـ Agent بتاعها سكت (من غير نبضة)
 *      OFFLINE ويبث للداشبورد (sweepStaleAgents / startAgentSweeper)
 *
 * وضع الربط (setupMode) — مصدره servers.schema.ts:
 *   - enable-tunnel / rotate : GUARD فقط (ORIGIN → 409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE)
 *   - heartbeat              : مقبول من الاتنين (Agent قديم على سيرفر Origin ما يتكسرش)،
 *                              لكن status/السعة بتتكتب لـ GUARD بس
 *   - disable / status / history : متاحين للاتنين (تنضيف توكن قديم مثلًا)
 *
 * الأمان:
 *   - التوكن يُولَّد عشوائيًا (base64url) ويُعرض مرة واحدة عند التفعيل/التدوير
 *   - في DB: agentTokenHash (sha256) للتحقق السريع
 *   - agentToken الخام يُحفظ فقط لو AGENT_STORE_RAW_TOKEN=true (للتطوير)
 *
 * أخطاء الـ service: Error رسالته = الكود (زي ما الراوت متعود)، وفيها
 * statusCode و code كمان (لو الراوت ما يعرفش الكود، Fastify هيستخدم الـ statusCode).
 *
 * أمر التثبيت:
 *   كل الروابط والقوالب من env — غيّر الإصدار/المستودع بدون تعديل كود
 * ==================================================================
 */

import type { FastifyInstance } from 'fastify'
import { createHash, randomBytes } from 'crypto'
import { isIPv4 } from 'net'
import type {
  AgentOs,
  Prisma,
  Server,
  ServerStatus,
} from '@prisma/client'

import { SocketEvents } from '../../plugins/socket.plugin.js'
import { NotificationsService } from '../notifications/notifications.service.js'
import { ensureOrganizationAIModel } from '../organizations/organizations.ai.js'
import {
  computeGuardStatus,
  toRealtimePayload,
} from '../servers/servers.service.js'
import type { ServerRealtimePayload } from '../servers/servers.service.js'
import { supportsFeature } from '../servers/servers.schema.js'
import { WIREGUARD_PUBLIC_KEY_RE } from './agents.schema.js'
import type {
  EnableTunnelInput,
  AgentHeartbeatInput,
  ListHeartbeatsQuery,
  DisableAgentInput,
  InstallCommandPayload,
  AgentStatusSnapshot,
  TunnelRegisterInput,
  TunnelRegisterResponse,
  HubPeerStatusInput,
} from './agents.schema.js'

// ------------------------------------------------------------------
// Config من البيئة
// ------------------------------------------------------------------

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/** طول التوكن بالبايت قبل الترميز (32 = 43 حرف base64url تقريبًا) */
const TOKEN_BYTES = Math.max(16, Math.floor(envNumber('AGENT_TOKEN_BYTES', 32)))

/**
 * نافذة «الـ Agent حي» بالثواني (بعدها isFresh = false).
 * وبتستخدمها الـ sweeper كحد لاعتبار الـ Guard OFFLINE.
 * (الافتراضي 120 — نفس افتراضي GUARD_HEARTBEAT_STALE_SEC في servers.service)
 */
const AGENT_FRESH_WINDOW_SEC = envNumber('AGENT_FRESH_WINDOW_SEC', 120)

/** تلميح الفاصل بين النبضات للـ Agent */
const HEARTBEAT_INTERVAL_SEC = Math.max(
  5,
  Math.floor(envNumber('AGENT_HEARTBEAT_INTERVAL_SEC', 30)),
)

/** مدة الاحتفاظ بتاريخ النبضات بالأيام (0 = لا تنظيف) */
const HEARTBEAT_RETENTION_DAYS = Math.max(
  0,
  envNumber('AGENT_HEARTBEAT_RETENTION_DAYS', 14),
)
/** أقل فاصل بين تنظيفين لنفس السيرفر */
const HEARTBEAT_PRUNE_INTERVAL_MS = 60 * 60 * 1000

/** فاصل الـ sweeper بالثواني (0 = متوقف) */
const SWEEP_INTERVAL_SEC = Math.max(0, envNumber('AGENT_SWEEP_INTERVAL_SEC', 30))
const SWEEP_BATCH = 200

/**
 * هل نخزّن التوكن الخام في DB؟
 * الإنتاج: false (hash فقط)
 * التطوير: true لو حابب تشوف التوكن من DB
 */
const STORE_RAW_TOKEN =
  process.env.AGENT_STORE_RAW_TOKEN === '1' ||
  process.env.AGENT_STORE_RAW_TOKEN === 'true'

// ---- قوالب أمر التثبيت (كل شيء قابل للتغيير من env) ----

const DEFAULT_AGENT_RELEASE_TAG = 'v0.1.0'
const DEFAULT_LINUX_INSTALL_URL = `https://raw.githubusercontent.com/zero-plus-hq/zero-plus-agent/${DEFAULT_AGENT_RELEASE_TAG}/webinstall/install.sh`
const DEFAULT_WINDOWS_INSTALL_URL = `https://raw.githubusercontent.com/zero-plus-hq/zero-plus-agent/${DEFAULT_AGENT_RELEASE_TAG}/webinstall/install.ps1`

function trimSlash(value: string | undefined): string | undefined {
  const v = value?.trim()
  if (!v) return undefined
  return v.replace(/\/$/, '')
}

/**
 * رابط سكربت التثبيت لـ Linux (مثبت على إصدار محدد، وليس main)
 */
function getLinuxInstallScriptUrl(): string {
  return (
    process.env.AGENT_INSTALL_SCRIPT_URL?.trim() || DEFAULT_LINUX_INSTALL_URL
  )
}

/**
 * رابط سكربت التثبيت لـ Windows PowerShell (مثبت على إصدار محدد، وليس main)
 */
function getWindowsInstallScriptUrl(): string {
  return (
    process.env.AGENT_WINDOWS_INSTALL_SCRIPT_URL?.trim() ||
    DEFAULT_WINDOWS_INSTALL_URL
  )
}

/**
 * عنوان بوابة الـ API اللي الـ Agent هيتكلم معاها (إلزامي، بدون fallback لـ localhost)
 */
function getAgentApiBaseUrl(): string {
  const url = trimSlash(process.env.AGENT_API_BASE_URL)
  if (!url) {
    throw new AgentServiceError('AGENT_API_BASE_URL_NOT_CONFIGURED', 503)
  }
  return url
}

/**
 * مسار الـ heartbeat النسبي (الـ Agent يركّبه على API base)
 * افتراضي: /internal/agent/heartbeat
 */
function getHeartbeatPath(): string {
  return (
    process.env.AGENT_HEARTBEAT_PATH?.trim() || '/internal/agent/heartbeat'
  )
}

function getTunnelRegisterPath(): string {
  return (
    process.env.AGENT_TUNNEL_REGISTER_PATH?.trim() ||
    '/internal/agent/tunnel/register'
  )
}

/**
 * Hub handshake staleness window (seconds).
 * Defaults to AGENT_FRESH_WINDOW_SEC when HUB_HANDSHAKE_STALE_SEC is unset.
 */
const HUB_HANDSHAKE_STALE_SEC = Math.max(
  30,
  envNumber('HUB_HANDSHAKE_STALE_SEC', AGENT_FRESH_WINDOW_SEC),
)

const MAX_IP_ALLOC_RETRIES = 5

// ------------------------------------------------------------------
// Gateway Tunnel Client Contract (no fake Gateway APIs)
// ------------------------------------------------------------------

export interface GatewayTunnelPeerPayload {
  serverId: string
  publicKey: string
  allowedIp: string
}

export interface GatewayTunnelClient {
  addOrUpdatePeer(peer: GatewayTunnelPeerPayload): Promise<void>
  removePeer(publicKey: string): Promise<void>
}

let registeredGatewayTunnelClient: GatewayTunnelClient | null = null

export function setGatewayTunnelClient(client: GatewayTunnelClient | null): void {
  registeredGatewayTunnelClient = client
}

function getGatewayTunnelClient(): GatewayTunnelClient {
  if (!registeredGatewayTunnelClient) {
    throw new AgentServiceError('GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED', 503)
  }
  return registeredGatewayTunnelClient
}

interface TunnelHubConfig {
  subnetCidr: string
  hubPublicKey: string
  hubEndpoint: string
  hubTunnelIp: string
}

function getTunnelHubConfig(): TunnelHubConfig {
  const subnetCidr = process.env.WG_TUNNEL_SUBNET?.trim()
  const hubPublicKey = process.env.WG_HUB_PUBLIC_KEY?.trim()
  const hubEndpoint = process.env.WG_HUB_ENDPOINT?.trim()
  const hubTunnelIp = process.env.WG_HUB_TUNNEL_IP?.trim()

  if (!subnetCidr || !hubPublicKey || !hubEndpoint || !hubTunnelIp) {
    throw new AgentServiceError('TUNNEL_HUB_NOT_CONFIGURED', 503)
  }

  if (!WIREGUARD_PUBLIC_KEY_RE.test(hubPublicKey)) {
    throw new AgentServiceError('TUNNEL_HUB_CONFIG_INVALID', 503)
  }

  return {
    subnetCidr,
    hubPublicKey,
    hubEndpoint,
    hubTunnelIp,
  }
}

/** رابط وثائق التثبيت (اختياري في الرد) */
function getAgentDocsUrl(): string | undefined {
  const u = process.env.AGENT_DOCS_URL?.trim()
  return u || undefined
}

// ------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------

/**
 * message = الكود (الراوت بيعمل ERROR_MAP على الرسالة).
 * statusCode: لو الراوت ما يعرفش الكود، Fastify هيستخدمه بدل 500.
 */
export class AgentServiceError extends Error {
  public readonly code: string
  public readonly statusCode: number

  constructor(code: string, statusCode: number) {
    super(code)
    this.name = 'AgentServiceError'
    this.code = code
    this.statusCode = statusCode
  }
}

/** enable-tunnel / rotate: GUARD فقط (AGENT_TUNNEL في servers.schema) */
function assertAgentTunnelAllowed(server: Pick<Server, 'setupMode'>): void {
  if (!supportsFeature(server.setupMode, 'AGENT_TUNNEL')) {
    throw new AgentServiceError('FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE', 409)
  }
}

// ------------------------------------------------------------------
// Helpers — توكن
// ------------------------------------------------------------------

function generateAgentToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url')
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

// ------------------------------------------------------------------
// Helpers — أرقام آمنة
// ------------------------------------------------------------------

function clampPercent(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(100, Math.max(0, value))
}

function positiveInt(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined
  }
  return Math.round(value)
}

// ------------------------------------------------------------------
// Helpers — Socket + إشعارات (نفس عقد servers.service)
// ------------------------------------------------------------------

type Broadcaster = (
  organizationId: string,
  event: string,
  payload: unknown,
) => void

function emitServerStatus(
  fastify: FastifyInstance,
  server: Server,
  action: ServerRealtimePayload['action'],
  previousStatus?: ServerStatus,
): void {
  try {
    const broadcast = (fastify as unknown as { broadcastToOrg?: Broadcaster })
      .broadcastToOrg

    if (typeof broadcast === 'function') {
      broadcast.call(
        fastify,
        server.organizationId,
        SocketEvents.SERVER_STATUS,
        toRealtimePayload(server, action, previousStatus),
      )
    }
  } catch (err) {
    fastify.log.warn(
      { err, serverId: server.id },
      'Failed to broadcast server:status (agents)',
    )
  }
}

function emitAgentMetrics(fastify: FastifyInstance, server: Server): void {
  try {
    const broadcast = (fastify as unknown as { broadcastToOrg?: Broadcaster })
      .broadcastToOrg

    if (typeof broadcast === 'function') {
      broadcast.call(fastify, server.organizationId, 'server:metrics', {
        serverId: server.id,
        domain: server.domain,
        status: server.status,
        tunnelUp: server.tunnelUp,
        lastAgentAt: server.lastAgentAt
          ? server.lastAgentAt.toISOString()
          : null,
        agentCpuPercent: server.agentCpuPercent,
        agentRamPercent: server.agentRamPercent,
        agentDiskPercent: server.agentDiskPercent,
        agentLoadAvg1m: server.agentLoadAvg1m,
        netRxBytesPs: server.netRxBytesPs,
        netTxBytesPs: server.netTxBytesPs,
        agentOriginOk: server.agentOriginOk,
        agentOriginLatMs: server.agentOriginLatMs,
        estimatedMaxRps: server.estimatedMaxRps,
      })
    }
  } catch (err) {
    fastify.log.warn(
      { err, serverId: server.id },
      'Failed to broadcast server:metrics (agents)',
    )
  }
}

/** الإشعار ما يفشلش العملية الأساسية */
async function safeNotify(
  fastify: FastifyInstance,
  input: Parameters<NotificationsService['create']>[0],
): Promise<void> {
  try {
    await new NotificationsService(fastify).create(input)
  } catch (err) {
    fastify.log.warn({ err }, 'Failed to create notification (agents)')
  }
}

/**
 * يضمن طلب تجهيز موديل الـ AI للشركة بدون ما يعطّل النبضة.
 *
 * fire-and-forget: الدالة المركزية ذرّية على مستوى قاعدة البيانات فالتكرار
 * آمن، ولو الـ AI service واقع ما بتفشلش نبضة سليمة.
 */
function requestOrganizationAIModel(
  fastify: FastifyInstance,
  organizationId: string,
  trigger: string,
): void {
  void ensureOrganizationAIModel({
    organizationId,
    prisma: fastify.prisma,
    log: fastify.log,
    trigger,
  })
}

/**
 * إشعارات تغيّر حالة سيرفر Guard (الأورجن بيتعامل معاه reportHealth في servers.service).
 *   - OFFLINE بعد ما كان شغال        → تنبيه
 *   - رجوع من OFFLINE               → SERVER_RECOVERY
 *   - أول اتصال (PENDING → شغال)    → إشعار تفعيل
 */
async function notifyGuardTransition(
  fastify: FastifyInstance,
  server: Pick<Server, 'id' | 'organizationId' | 'domain'>,
  previous: ServerStatus,
  next: ServerStatus,
): Promise<void> {
  if (previous === next) return

  const base = { organizationId: server.organizationId }
  const meta = {
    serverId: server.id,
    domain: server.domain,
    setupMode: 'GUARD' as const,
  }

  if (
    next === 'OFFLINE' &&
    (previous === 'ONLINE' || previous === 'DEGRADED')
  ) {
    await safeNotify(fastify, {
      ...base,
      type: 'SYSTEM',
      title: 'السيرفر لا يستجيب',
      message: `السيرفر ${server.domain} لا يستجيب، تأكد من أن الـ Agent شغال والنفق متصل.`,
      severity: 4,
      metadata: { ...meta, status: next },
    })
    return
  }

  if (previous === 'OFFLINE' && (next === 'ONLINE' || next === 'DEGRADED')) {
    await safeNotify(fastify, {
      ...base,
      type: 'SERVER_RECOVERY',
      title: 'السيرفر رجع يعمل',
      message: `السيرفر ${server.domain} رجع يستجيب من جديد.`,
      severity: 1,
      metadata: { ...meta, status: next },
    })
    return
  }

  if (previous === 'PENDING' && (next === 'ONLINE' || next === 'DEGRADED')) {
    await safeNotify(fastify, {
      ...base,
      type: 'SYSTEM',
      title: 'تم تفعيل الـ Guard',
      message: `الـ Agent اتصل بنجاح والنفق شغال للسيرفر ${server.domain}.`,
      severity: 1,
      metadata: { ...meta, status: next },
    })
  }
}

// ------------------------------------------------------------------
// Helpers — صلاحية المستدعي على السيرفر
// ------------------------------------------------------------------

async function getActorServer(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
) {
  const user = await fastify.prisma.user.findUnique({
    where: { id: actorUserId },
    select: {
      id: true,
      organizationId: true,
      isActive: true,
      role: true,
    },
  })
  if (!user || !user.isActive) {
    throw new AgentServiceError('USER_NOT_FOUND', 401)
  }

  const server = await fastify.prisma.server.findFirst({
    where: {
      id: serverId,
      organizationId: user.organizationId,
    },
    select: {
      id: true,
      domain: true,
      originIp: true,
      organizationId: true,
      setupMode: true,
      status: true,
      avgResponseTimeMs: true,
      agentToken: true,
      agentTokenHash: true,
      agentVersion: true,
      agentOs: true,
      agentArch: true,
      hostname: true,
      cpuModel: true,
      memTotalBytes: true,
      diskTotalBytes: true,
      lastAgentAt: true,
      tunnelUp: true,
      tunnelPeerIp: true,
      tunnelInterface: true,
      lastHandshakeAgeSec: true,
      tunnelRxBytes: true,
      tunnelTxBytes: true,
      agentCpuPercent: true,
      agentRamPercent: true,
      agentDiskPercent: true,
      agentLoadAvg1m: true,
      netRxBytesPs: true,
      netTxBytesPs: true,
      netInterface: true,
      estimatedMaxRps: true,
      agentOriginOk: true,
      agentOriginLatMs: true,
      agentOriginStatusCode: true,
      agentOriginError: true,
    },
  })

  if (!server) {
    throw new AgentServiceError('SERVER_NOT_FOUND', 404)
  }

  return { user, server }
}

// ------------------------------------------------------------------
// بناء أمر التثبيت
// ------------------------------------------------------------------

function buildInstallCommand(params: {
  token: string
  serverId: string
  domain?: string | null
  tunnelEnabled?: boolean
  originHealthUrl?: string
  preferOs?: EnableTunnelInput['preferOs']
  preferArch?: EnableTunnelInput['preferArch']
}): InstallCommandPayload {
  const apiUrl = getAgentApiBaseUrl()
  const heartbeatPath = getHeartbeatPath()
  const tunnelRegisterPath = getTunnelRegisterPath()
  const linuxScriptUrl = getLinuxInstallScriptUrl()
  const windowsScriptUrl = getWindowsInstallScriptUrl()
  const tunnelEnabled = params.tunnelEnabled ?? true

  const linuxEnvParts = [
    `ZP_TUNNEL_ENABLED="${tunnelEnabled}"`,
    `ZP_TUNNEL_REGISTER_PATH="${tunnelRegisterPath}"`,
  ]
  if (params.originHealthUrl) {
    linuxEnvParts.push(`ZP_ORIGIN_HEALTH_URL="${params.originHealthUrl}"`)
  }
  const linuxEnv = linuxEnvParts.join(' ')

  const command = `curl -fsSL "${linuxScriptUrl}" | sudo ${linuxEnv} bash -s -- --api-url "${apiUrl}" --token "${params.token}" --server-id "${params.serverId}"`

  const winEnvParts = [
    `$env:ZP_TUNNEL_ENABLED='${tunnelEnabled}'`,
    `$env:ZP_TUNNEL_REGISTER_PATH='${tunnelRegisterPath}'`,
  ]
  if (params.originHealthUrl) {
    winEnvParts.push(`$env:ZP_ORIGIN_HEALTH_URL='${params.originHealthUrl}'`)
  }
  const windowsCommand = [
    '# Run in PowerShell as Administrator',
    ...winEnvParts,
    `& ([scriptblock]::Create((irm '${windowsScriptUrl}'))) -ApiUrl '${apiUrl}' -Token '${params.token}' -ServerId '${params.serverId}'`,
  ].join('; ')

  return {
    command,
    windowsCommand,
    agentToken: params.token,
    tokenHint:
      'يظهر هذا التوكن مرة واحدة. احفظ الأمر كاملًا. إعادة التفعيل مع rotateToken تولّد توكنًا جديدًا.',
    serverId: params.serverId,
    domain: params.domain || undefined,
    apiUrl,
    heartbeatPath,
    tunnelRegisterPath,
    registrationRequired: true,
    ipAllocationMode: 'backend_on_register',
    registrationNote:
      'After installation, the Agent must register its WireGuard public key via POST /internal/agent/tunnel/register; the backend will allocate its tunnel IP.',
    tunnelEnabled,
    originHealthUrl: params.originHealthUrl ?? null,
    preferOs: params.preferOs,
    preferArch: params.preferArch,
    docsUrl: getAgentDocsUrl(),
  }
}

// ==================================================================
// 1) Enable Tunnel
// ==================================================================

/**
 * يولّد (أو يعيد استخدام) توكن الـ Agent ويرجّع أمر التثبيت.
 *
 * - GUARD فقط (ORIGIN → 409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE)
 * - بيكتب حقول الـ Agent فقط (agentToken / agentTokenHash / tunnelUp / lastAgentAt)
 *   وstatus لسيرفر Guard عند التدوير. ما بيلمسش DNS ولا الأورجن ولا الـ Probe.
 */
export async function enableTunnel(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
  input: EnableTunnelInput = {
    rotateToken: false,
    tunnelEnabled: true,
  },
) {
  const { server } = await getActorServer(fastify, actorUserId, serverId)

  assertAgentTunnelAllowed(server)

  const shouldRotate = input.rotateToken === true
  const hasExisting =
    !!server.agentTokenHash || !!(STORE_RAW_TOKEN && server.agentToken)

  let plainToken: string | null = null

  if (shouldRotate || !hasExisting) {
    plainToken = generateAgentToken()
    const tokenHash = hashToken(plainToken)

    const data: Prisma.ServerUpdateInput = {
      agentTokenHash: tokenHash,
      agentToken: STORE_RAW_TOKEN ? plainToken : null,
    }

    if (shouldRotate) {
      await removeTunnelPeer(fastify, server.id, { strictGatewaySync: false })

      // توكن جديد = Agent جديد: النفق لسه مش Up وماحدش اتصل
      data.tunnelUp = false
      data.lastAgentAt = null
      data.tunnelPublicKey = null
      data.tunnelPeerIp = null
      data.tunnelRegisteredAt = null
      data.hubLastHandshakeAt = null
      // الحالة ترجع PENDING (عمره ما بعت نبضة) إلا لو في صيانة
      if (server.status !== 'MAINTENANCE') data.status = 'PENDING'
    }

    const updated = await fastify.prisma.server.update({
      where: { id: server.id },
      data,
    })

    if (updated.status !== server.status || server.tunnelUp) {
      emitServerStatus(fastify, updated, 'updated', server.status)
    }
  } else if (STORE_RAW_TOKEN && server.agentToken) {
    // تطوير: نعيد نفس التوكن الخام لو مخزّن
    plainToken = server.agentToken
  } else {
    // الإنتاج بدون raw: لازم rotate عشان تشوف التوكن تاني
    throw new AgentServiceError('AGENT_TOKEN_ALREADY_ISSUED', 409)
  }

  if (!plainToken) {
    throw new AgentServiceError('AGENT_TOKEN_ALREADY_ISSUED', 409)
  }

  const install = buildInstallCommand({
    token: plainToken,
    serverId: server.id,
    domain: server.domain,
    tunnelEnabled: input.tunnelEnabled ?? true,
    originHealthUrl: input.originHealthUrl,
    preferOs: input.preferOs,
    preferArch: input.preferArch,
  })

  return {
    serverId: server.id,
    domain: server.domain,
    rotated: shouldRotate || !hasExisting,
    install,
  }
}

// ==================================================================
// 2) Heartbeat (من الـ Agent — مصادقة بالتوكن)
// ==================================================================

/**
 * يستخرج التوكن من الهيدر
 * يدعم: Authorization: Bearer <token>  |  X-Agent-Token: <token>
 */
export function extractAgentToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const x = headers['x-agent-token']
  if (typeof x === 'string' && x.trim()) return x.trim()
  if (Array.isArray(x) && x[0]) return String(x[0]).trim()

  const auth = headers['authorization']
  const raw = Array.isArray(auth) ? auth[0] : auth
  if (!raw || typeof raw !== 'string') return null
  const [scheme, token] = raw.split(' ')
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return null
  return token.trim() || null
}

/**
 * يتحقق من التوكن ويُرجع السيرفر (بحقول الفصل بين Guard/Origin)
 */
async function resolveServerByAgentToken(
  fastify: FastifyInstance,
  plainToken: string,
) {
  if (!plainToken) throw new AgentServiceError('INVALID_AGENT_TOKEN', 401)

  const tokenHash = hashToken(plainToken)

  const server = await fastify.prisma.server.findFirst({
    where: {
      OR: [
        { agentTokenHash: tokenHash },
        ...(STORE_RAW_TOKEN ? [{ agentToken: plainToken }] : []),
      ],
    },
    select: {
      id: true,
      domain: true,
      organizationId: true,
      setupMode: true,
      status: true,
      tunnelUp: true,
      tunnelPeerIp: true,
      tunnelPublicKey: true,
      tunnelRegisteredAt: true,
      hubLastHandshakeAt: true,
      avgResponseTimeMs: true,
      agentTokenHash: true,
      organization: {
        select: { isActive: true },
      },
    },
  })

  if (!server) {
    throw new AgentServiceError('INVALID_AGENT_TOKEN', 401)
  }

  if (!server.organization?.isActive) {
    throw new AgentServiceError('ORGANIZATION_INACTIVE', 403)
  }

  return server
}

/** آخر وقت تنظيف لكل سيرفر (في الذاكرة) */
const lastHeartbeatPrune = new Map<string, number>()

/** تنظيف النبضات القديمة (مرة في الساعة لكل سيرفر، في الخلفية) */
function maybePruneHeartbeats(fastify: FastifyInstance, serverId: string): void {
  if (HEARTBEAT_RETENTION_DAYS <= 0) return

  const now = Date.now()
  const last = lastHeartbeatPrune.get(serverId) ?? 0
  if (now - last < HEARTBEAT_PRUNE_INTERVAL_MS) return

  lastHeartbeatPrune.set(serverId, now)
  if (lastHeartbeatPrune.size > 5000) {
    const first = lastHeartbeatPrune.keys().next()
    if (!first.done) lastHeartbeatPrune.delete(first.value)
  }

  const cutoff = new Date(now - HEARTBEAT_RETENTION_DAYS * 86_400_000)

  fastify.prisma.agentHeartbeat
    .deleteMany({ where: { serverId, createdAt: { lt: cutoff } } })
    .catch((err: unknown) =>
      fastify.log.warn({ err, serverId }, 'Heartbeat prune failed'),
    )
}

/**
 * معالجة نبضة واحدة:
 *
 * الفصل بين المسارين:
 *   - دايمًا: حقول الـ Agent فقط (tunnelUp / lastAgentAt / مقاييس / agentOriginOk ...)
 *   - GUARD : status من computeGuardStatus (نفق + نبضة حديثة)، وsafeRequestsPerSecond
 *             من تقدير الـ Agent. لو الـ Agent بلّغ إن الأصل المحلي واقع → DEGRADED.
 *   - ORIGIN: ما بيكتبش status ولا أي حقل سعة/Probe. النفق ما يرفعش ONLINE على سيرفر
 *             Origin ولا يخطف نتائج قياسه.
 *   - الصيانة (MAINTENANCE) ما بتتغيرش من نبضة أبدًا.
 */
export async function processHeartbeat(
  fastify: FastifyInstance,
  plainToken: string,
  body: AgentHeartbeatInput,
  headerServerId?: string | null,
) {
  const server = await resolveServerByAgentToken(fastify, plainToken)

  const trimmedHeaderId = headerServerId?.trim() || undefined
  const payloadServerId = body.serverId?.trim() || undefined
  if (
    (trimmedHeaderId && trimmedHeaderId !== server.id) ||
    (payloadServerId && payloadServerId !== server.id) ||
    (trimmedHeaderId && payloadServerId && trimmedHeaderId !== payloadServerId)
  ) {
    throw new AgentServiceError('SERVER_ID_MISMATCH', 403)
  }

  const now = new Date()
  const isGuard = server.setupMode === 'GUARD'

  // Hub handshake is authoritative when the Hub has reported handshake status
  const hubHandshakeFresh =
    server.hubLastHandshakeAt !== null
      ? now.getTime() - server.hubLastHandshakeAt.getTime() <=
        HUB_HANDSHAKE_STALE_SEC * 1000
      : null

  const reportedTunnelUp = body.tunnelUp ?? false
  const tunnelUp =
    hubHandshakeFresh === false ? false : reportedTunnelUp

  const agentOs = (body.agentOs ?? undefined) as AgentOs | undefined

  // ---- status (GUARD فقط، وبشرط نفق/نبضة) ----
  let nextStatus: ServerStatus | undefined
  if (isGuard && server.status !== 'MAINTENANCE') {
    nextStatus = computeGuardStatus({
      tunnelUp,
      lastAgentAt: now,
      avgResponseTimeMs: server.avgResponseTimeMs ?? body.originLatMs ?? null,
    })
    // النفق سليم لكن الـ Agent بيقول إن التطبيق المحلي واقع
    if (nextStatus === 'ONLINE' && body.originOk === false) {
      nextStatus = 'DEGRADED'
    }
  }

  // ---- سعة Guard من تقدير الـ Agent (ORIGIN: لأ، سعته من الـ Probe) ----
  const suggestedRps = positiveInt(body.suggestedMaxRps)

  const cpuCores = body.cpuCores ?? body.cpuCount ?? undefined
  const ramMb =
    body.memTotalBytes !== null && body.memTotalBytes !== undefined
      ? Math.round(Number(body.memTotalBytes) / (1024 * 1024))
      : undefined

  const originRecovered = body.originOk === true
  const originOmitted =
    body.originOk === undefined &&
    body.originStatusCode === undefined &&
    body.originError === undefined

  const [updated, heartbeat] = await fastify.prisma.$transaction([
    fastify.prisma.server.update({
      where: { id: server.id },
      data: {
        // —— حقول الـ Agent (للاتنين) ——
        // Note: tunnelPeerIp is backend-assigned and must never be overwritten by heartbeat.
        lastAgentAt: now,
        tunnelUp,
        ...(tunnelUp
          ? {
              tunnelInterface: body.tunnelInterface ?? undefined,
              lastHandshakeAgeSec: body.lastHandshakeAgeSec ?? undefined,
              tunnelRxBytes: body.tunnelRxBytes ?? undefined,
              tunnelTxBytes: body.tunnelTxBytes ?? undefined,
            }
          : {
              tunnelInterface: null,
              lastHandshakeAgeSec: null,
              tunnelRxBytes: null,
              tunnelTxBytes: null,
            }),
        agentVersion: body.agentVersion ?? undefined,
        agentOs: agentOs ?? undefined,
        agentArch: body.agentArch ?? undefined,
        hostname: body.hostname ?? undefined,
        cpuModel: body.cpuModel ?? undefined,
        cpuCores,
        ramMb,
        memTotalBytes: body.memTotalBytes ?? undefined,
        diskTotalBytes: body.diskTotalBytes ?? undefined,
        agentCpuPercent: clampPercent(body.cpuPercent),
        agentRamPercent: clampPercent(body.ramPercent),
        agentDiskPercent: clampPercent(body.diskPercent),
        agentLoadAvg1m: body.loadAvg1m ?? undefined,
        netRxBytesPs: body.netRxBytesPs ?? undefined,
        netTxBytesPs: body.netTxBytesPs ?? undefined,
        netInterface: body.netInterface ?? undefined,
        estimatedMaxRps: body.suggestedMaxRps ?? undefined,
        agentOriginOk: body.originOk !== undefined ? body.originOk : undefined,
        agentOriginLatMs:
          body.originLatMs !== undefined ? body.originLatMs : undefined,
        agentOriginStatusCode:
          originRecovered || originOmitted
            ? null
            : body.originStatusCode !== undefined
              ? body.originStatusCode
              : undefined,
        agentOriginError:
          originRecovered || originOmitted
            ? null
            : body.originError !== undefined
              ? body.originError
              : undefined,

        // —— GUARD فقط ——
        ...(isGuard && nextStatus !== undefined && { status: nextStatus }),
        ...(isGuard &&
          suggestedRps !== undefined && { safeRequestsPerSecond: suggestedRps }),
      },
    }),

    fastify.prisma.agentHeartbeat.create({
      data: {
        serverId: server.id,
        sentAt: body.sentAt ?? undefined,
        agentVersion: body.agentVersion ?? undefined,
        agentOs: agentOs ?? undefined,
        agentArch: body.agentArch ?? undefined,
        hostname: body.hostname ?? undefined,
        tunnelUp,
        tunnelPeerIp: server.tunnelPeerIp ?? null,
        tunnelInterface: tunnelUp ? (body.tunnelInterface ?? undefined) : null,
        lastHandshakeAgeSec: tunnelUp
          ? (body.lastHandshakeAgeSec ?? undefined)
          : null,
        tunnelTxBytes: tunnelUp ? (body.tunnelTxBytes ?? undefined) : null,
        tunnelRxBytes: tunnelUp ? (body.tunnelRxBytes ?? undefined) : null,
        cpuPercent: clampPercent(body.cpuPercent),
        ramPercent: clampPercent(body.ramPercent),
        diskPercent: clampPercent(body.diskPercent),
        loadAvg1m: body.loadAvg1m ?? undefined,
        loadAvg5m: body.loadAvg5m ?? undefined,
        loadAvg15m: body.loadAvg15m ?? undefined,
        netTxBytesPs: body.netTxBytesPs ?? undefined,
        netRxBytesPs: body.netRxBytesPs ?? undefined,
        netInterface: body.netInterface ?? undefined,
        originOk: body.originOk ?? undefined,
        originLatMs: body.originLatMs ?? undefined,
        originStatusCode: originRecovered
          ? null
          : (body.originStatusCode ?? undefined),
        originError: originRecovered ? null : (body.originError ?? undefined),
        suggestedMaxRps: body.suggestedMaxRps ?? undefined,
      },
      select: {
        id: true,
        createdAt: true,
        tunnelUp: true,
        cpuPercent: true,
        ramPercent: true,
      },
    }),
  ])

  // ---- بث لحظي: عند تغيّر الحالة أو حالة النفق + حدث مقاييس خفيف لكل نبضة ----
  const statusChanged = updated.status !== server.status
  const tunnelChanged = updated.tunnelUp !== server.tunnelUp

  if (statusChanged || tunnelChanged) {
    emitServerStatus(
      fastify,
      updated,
      statusChanged ? 'status_changed' : 'updated',
      server.status,
    )
  }

  emitAgentMetrics(fastify, updated)

  // ---- إشعارات (GUARD فقط) ----
  if (isGuard && statusChanged) {
    await notifyGuardTransition(fastify, updated, server.status, updated.status)
  }

  // ---- تجهيز موديل الـ AI (GUARD فقط، بعد ما الـ transaction يـ commit) ----
  if (isGuard && server.status !== 'ONLINE' && updated.status === 'ONLINE') {
    requestOrganizationAIModel(
      fastify,
      updated.organizationId,
      'agent.heartbeat',
    )
  }

  maybePruneHeartbeats(fastify, server.id)

  return {
    ok: true,
    serverId: updated.id,
    domain: updated.domain,
    setupMode: updated.setupMode,
    status: updated.status,
    tunnelUp: updated.tunnelUp,
    lastAgentAt: updated.lastAgentAt,
    heartbeatId: heartbeat.id,
    // تلميح للـ Agent (اختياري لاحقًا: intervalSec من السياسة)
    nextHeartbeatSec: HEARTBEAT_INTERVAL_SEC,
  }
}

// ==================================================================
// 3) حالة + تاريخ النبضات (داشبورد — JWT)
// ==================================================================

export async function getAgentStatus(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
): Promise<AgentStatusSnapshot> {
  const { server } = await getActorServer(fastify, actorUserId, serverId)

  const last = server.lastAgentAt
    ? new Date(server.lastAgentAt).getTime()
    : 0
  const ageSec = last ? (Date.now() - last) / 1000 : Infinity
  const isFresh = ageSec <= AGENT_FRESH_WINDOW_SEC

  return {
    serverId: server.id,
    hasToken: !!(server.agentTokenHash || server.agentToken),
    tunnelUp: server.tunnelUp,
    lastAgentAt: server.lastAgentAt
      ? new Date(server.lastAgentAt).toISOString()
      : null,
    agentVersion: server.agentVersion,
    agentOs: server.agentOs as AgentStatusSnapshot['agentOs'],
    agentArch: server.agentArch,
    hostname: server.hostname,
    cpuModel: server.cpuModel,
    memTotalBytes:
      server.memTotalBytes !== null ? server.memTotalBytes.toString() : null,
    diskTotalBytes:
      server.diskTotalBytes !== null ? server.diskTotalBytes.toString() : null,
    agentCpuPercent: server.agentCpuPercent,
    agentRamPercent: server.agentRamPercent,
    agentDiskPercent: server.agentDiskPercent,
    agentLoadAvg1m: server.agentLoadAvg1m,
    estimatedMaxRps: server.estimatedMaxRps,
    agentOriginOk: server.agentOriginOk,
    agentOriginLatMs: server.agentOriginLatMs,
    agentOriginStatusCode: server.agentOriginStatusCode,
    agentOriginError: server.agentOriginError,
    tunnelPeerIp: server.tunnelPeerIp,
    tunnelInterface: server.tunnelInterface,
    lastHandshakeAgeSec: server.lastHandshakeAgeSec,
    tunnelRxBytes:
      server.tunnelRxBytes !== null ? server.tunnelRxBytes.toString() : null,
    tunnelTxBytes:
      server.tunnelTxBytes !== null ? server.tunnelTxBytes.toString() : null,
    netRxBytesPs: server.netRxBytesPs,
    netTxBytesPs: server.netTxBytesPs,
    netInterface: server.netInterface,
    isFresh,
  }
}

export async function listHeartbeats(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
  query: ListHeartbeatsQuery,
) {
  await getActorServer(fastify, actorUserId, serverId)

  const where: {
    serverId: string
    tunnelUp?: boolean
    createdAt?: { gte?: Date; lte?: Date }
  } = { serverId }

  if (query.tunnelUpOnly === true) {
    where.tunnelUp = true
  }

  if (query.from || query.to) {
    where.createdAt = {}
    if (query.from) where.createdAt.gte = new Date(query.from)
    if (query.to) where.createdAt.lte = new Date(query.to)
  }

  const rawItems = await fastify.prisma.agentHeartbeat.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: Math.min(query.limit, 500),
    select: {
      id: true,
      createdAt: true,
      sentAt: true,
      agentVersion: true,
      agentOs: true,
      agentArch: true,
      hostname: true,
      tunnelUp: true,
      tunnelPeerIp: true,
      tunnelInterface: true,
      lastHandshakeAgeSec: true,
      tunnelTxBytes: true,
      tunnelRxBytes: true,
      cpuPercent: true,
      ramPercent: true,
      diskPercent: true,
      loadAvg1m: true,
      loadAvg5m: true,
      loadAvg15m: true,
      netTxBytesPs: true,
      netRxBytesPs: true,
      netInterface: true,
      originOk: true,
      originLatMs: true,
      originStatusCode: true,
      originError: true,
      suggestedMaxRps: true,
    },
  })

  const items = rawItems.map((item) => ({
    ...item,
    tunnelTxBytes:
      item.tunnelTxBytes !== null ? item.tunnelTxBytes.toString() : null,
    tunnelRxBytes:
      item.tunnelRxBytes !== null ? item.tunnelRxBytes.toString() : null,
  }))

  return {
    serverId,
    items,
    limit: query.limit,
  }
}

// ==================================================================
// 4) تدوير / إبطال التوكن
// ==================================================================

/**
 * يولّد توكن جديد ويلغي القديم + يرجّع أمر تثبيت جديد (GUARD فقط)
 */
export async function rotateAgentToken(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
  _channel?: unknown,
) {
  return enableTunnel(fastify, actorUserId, serverId, {
    rotateToken: true,
    tunnelEnabled: true,
  })
}

/**
 * يقفل النفق (والتوكن لو revokeToken ≠ false).
 *
 * - ما بيمسحش السيرفر (Origin ولا Guard) ولا بيشغّل probe لوحده.
 * - متاح للاتنين: ينضّف توكن Agent قديم على سيرفر Origin من غير ما يلمس
 *   status أو حقول الأورجن.
 * - GUARD: الحالة بتتحسب من طبقة الـ Guard (بعد قفل النفق → OFFLINE، أو
 *   PENDING لو عمره ما اتصل). الصيانة ما بتتغيرش.
 *
 * ملاحظة: لو revokeToken=false والتوكن لسه شغال، الـ Agent لو لسه بيبعت
 * نبضات هيرجّع tunnelUp من جديد. الإبطال هو الإيقاف الفعلي.
 */
export async function disableAgent(
  fastify: FastifyInstance,
  actorUserId: string,
  serverId: string,
  input: DisableAgentInput = { revokeToken: true },
) {
  const { server } = await getActorServer(fastify, actorUserId, serverId)

  // الافتراضي: إبطال (نفس منطق الرد القديم، وبقى متسق مع اللي بيتكتب فعلًا)
  const revoke = input.revokeToken !== false

  await removeTunnelPeer(fastify, server.id, { strictGatewaySync: false })

  const data: Prisma.ServerUpdateInput = {
    tunnelUp: false,
    tunnelPublicKey: null,
    tunnelPeerIp: null,
    tunnelRegisteredAt: null,
    hubLastHandshakeAt: null,
    lastHandshakeAgeSec: null,
    ...(revoke
      ? {
          agentToken: null,
          agentTokenHash: null,
        }
      : {}),
  }

  if (server.setupMode === 'GUARD' && server.status !== 'MAINTENANCE') {
    data.status = computeGuardStatus({
      tunnelUp: false,
      lastAgentAt: server.lastAgentAt,
      avgResponseTimeMs: server.avgResponseTimeMs,
    })
  }

  const updated = await fastify.prisma.server.update({
    where: { id: server.id },
    data,
  })

  if (updated.status !== server.status || server.tunnelUp) {
    emitServerStatus(
      fastify,
      updated,
      updated.status !== server.status ? 'status_changed' : 'updated',
      server.status,
    )
  }

  return {
    ok: true,
    serverId: server.id,
    tokenRevoked: revoke,
    status: updated.status,
  }
}

// ==================================================================
// 4.5) Tunnel Peer Registration, Removal & Hub Peer-Status Reports
// ==================================================================

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'P2002'
  )
}

function ipv4ToInt(ip: string): number {
  const [a = 0, b = 0, c = 0, d = 0] = ip.split('.').map(Number)
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)
}

function intToIpv4(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join('.')
}

function parseIpv4Cidr(cidr: string): { firstHost: number; lastHost: number } {
  const [ipStr, prefixStr] = cidr.split('/')
  const prefix = Number(prefixStr)
  if (
    !ipStr ||
    !isIPv4(ipStr) ||
    !Number.isInteger(prefix) ||
    prefix < 16 ||
    prefix > 30
  ) {
    throw new AgentServiceError('TUNNEL_HUB_CONFIG_INVALID', 503)
  }

  const ipInt = ipv4ToInt(ipStr)
  const mask = (~((1 << (32 - prefix)) - 1)) >>> 0
  const network = (ipInt & mask) >>> 0
  const broadcast = (network | (~mask >>> 0)) >>> 0
  return {
    firstHost: (network + 1) >>> 0,
    lastHost: (broadcast - 1) >>> 0,
  }
}

/**
 * Registers or rotates a WireGuard peer for a GUARD server.
 *
 * - Authenticates via AGENT_TOKEN
 * - Idempotent when the same publicKey is already registered
 * - Allocates tunnel IP from WG_TUNNEL_SUBNET inside a DB transaction
 *   relying on the unique constraint with bounded retries
 * - Syncs peer with Gateway and removes old peer on key rotation
 */
export async function registerTunnelPeer(
  fastify: FastifyInstance,
  plainToken: string,
  input: TunnelRegisterInput,
): Promise<TunnelRegisterResponse> {
  const server = await resolveServerByAgentToken(fastify, plainToken)
  assertAgentTunnelAllowed(server)

  const hubConfig = getTunnelHubConfig()
  const gatewayClient = getGatewayTunnelClient()

  // Idempotent path: same public key already registered with an allocated IP
  if (server.tunnelPublicKey === input.publicKey && server.tunnelPeerIp) {
    await gatewayClient.addOrUpdatePeer({
      serverId: server.id,
      publicKey: input.publicKey,
      allowedIp: server.tunnelPeerIp,
    })

    return {
      hubPublicKey: hubConfig.hubPublicKey,
      hubEndpoint: hubConfig.hubEndpoint,
      agentTunnelIp: server.tunnelPeerIp,
      hubTunnelIp: hubConfig.hubTunnelIp,
    }
  }

  const previousPublicKey = server.tunnelPublicKey
  const { firstHost, lastHost } = parseIpv4Cidr(hubConfig.subnetCidr)
  const hubIpInt = isIPv4(hubConfig.hubTunnelIp)
    ? ipv4ToInt(hubConfig.hubTunnelIp)
    : -1

  let assignedIp: string | null = null
  const now = new Date()

  for (let attempt = 1; attempt <= MAX_IP_ALLOC_RETRIES; attempt++) {
    try {
      assignedIp = await fastify.prisma.$transaction(async (tx) => {
        const current = await tx.server.findUnique({
          where: { id: server.id },
          select: { id: true, tunnelPeerIp: true, tunnelPublicKey: true },
        })
        if (!current) {
          throw new AgentServiceError('SERVER_NOT_FOUND', 404)
        }

        // Reuse existing allocated IP for this server if valid in subnet
        let candidateIp = current.tunnelPeerIp
        if (candidateIp && isIPv4(candidateIp)) {
          const candidateInt = ipv4ToInt(candidateIp)
          if (
            candidateInt < firstHost ||
            candidateInt > lastHost ||
            candidateInt === hubIpInt
          ) {
            candidateIp = null
          }
        } else {
          candidateIp = null
        }

        if (!candidateIp) {
          const usedRows = await tx.server.findMany({
            where: { tunnelPeerIp: { not: null } },
            select: { tunnelPeerIp: true },
          })
          const usedSet = new Set(
            usedRows
              .map((r) => r.tunnelPeerIp)
              .filter((ip): ip is string => typeof ip === 'string'),
          )
          usedSet.add(hubConfig.hubTunnelIp)

          for (let ipInt = firstHost; ipInt <= lastHost; ipInt++) {
            const candidate = intToIpv4(ipInt)
            if (!usedSet.has(candidate)) {
              candidateIp = candidate
              break
            }
          }
        }

        if (!candidateIp) {
          throw new AgentServiceError('TUNNEL_SUBNET_EXHAUSTED', 503)
        }

        await tx.server.update({
          where: { id: server.id },
          data: {
            tunnelPublicKey: input.publicKey,
            tunnelPeerIp: candidateIp,
            tunnelRegisteredAt: now,
          },
        })

        return candidateIp
      })
      break
    } catch (err) {
      if (isPrismaUniqueViolation(err) && attempt < MAX_IP_ALLOC_RETRIES) {
        continue
      }
      throw err
    }
  }

  if (!assignedIp) {
    throw new AgentServiceError('TUNNEL_IP_ALLOCATION_FAILED', 503)
  }

  // Sync new peer with Gateway; roll back DB on failure to avoid split-brain
  try {
    await gatewayClient.addOrUpdatePeer({
      serverId: server.id,
      publicKey: input.publicKey,
      allowedIp: assignedIp,
    })
  } catch (err) {
    fastify.log.error(
      { err, serverId: server.id },
      'Gateway peer sync failed during tunnel registration; rolling back DB',
    )
    await fastify.prisma.server
      .update({
        where: { id: server.id },
        data: {
          tunnelPublicKey: previousPublicKey ?? null,
          tunnelPeerIp: server.tunnelPeerIp ?? null,
          tunnelRegisteredAt: server.tunnelRegisteredAt ?? null,
        },
      })
      .catch((rollbackErr: unknown) =>
        fastify.log.error(
          { err: rollbackErr, serverId: server.id },
          'Failed to roll back tunnel registration in DB',
        ),
      )
    throw new AgentServiceError('GATEWAY_PEER_SYNC_FAILED', 502)
  }

  // On key rotation, remove the old peer from Gateway
  if (previousPublicKey && previousPublicKey !== input.publicKey) {
    try {
      await gatewayClient.removePeer(previousPublicKey)
    } catch (err) {
      fastify.log.warn(
        { err, serverId: server.id },
        'Failed to remove rotated old WireGuard peer from Gateway',
      )
    }
  }

  return {
    hubPublicKey: hubConfig.hubPublicKey,
    hubEndpoint: hubConfig.hubEndpoint,
    agentTunnelIp: assignedIp,
    hubTunnelIp: hubConfig.hubTunnelIp,
  }
}

/**
 * Reusable peer removal for lifecycle operations
 * (disableAgent, rotateAgentToken, deleteServer, organization deactivation).
 */
export async function removeTunnelPeer(
  fastify: FastifyInstance,
  serverId: string,
  opts: { strictGatewaySync?: boolean } = {},
): Promise<{ removed: boolean }> {
  const server = await fastify.prisma.server.findUnique({
    where: { id: serverId },
    select: { id: true, tunnelPublicKey: true, tunnelPeerIp: true },
  })

  if (!server || !server.tunnelPublicKey) {
    return { removed: false }
  }

  const publicKey = server.tunnelPublicKey

  if (registeredGatewayTunnelClient) {
    try {
      await registeredGatewayTunnelClient.removePeer(publicKey)
    } catch (err) {
      fastify.log.error(
        { err, serverId },
        'Failed to remove WireGuard peer from Gateway',
      )
      if (opts.strictGatewaySync) {
        throw new AgentServiceError('GATEWAY_PEER_REMOVE_FAILED', 502)
      }
    }
  } else {
    fastify.log.warn(
      { serverId },
      'GatewayTunnelClient not configured; clearing DB peer state only',
    )
    if (opts.strictGatewaySync) {
      throw new AgentServiceError('GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED', 503)
    }
  }

  await fastify.prisma.server.updateMany({
    where: { id: serverId, tunnelPublicKey: publicKey },
    data: {
      tunnelPublicKey: null,
      tunnelPeerIp: null,
      tunnelRegisteredAt: null,
      hubLastHandshakeAt: null,
      tunnelUp: false,
      lastHandshakeAgeSec: null,
    },
  })

  return { removed: true }
}

/**
 * Receives periodic Hub reports about peer handshake/connectivity status.
 * Authoritative source for tunnel connectivity.
 */
export async function reportHubPeerStatus(
  fastify: FastifyInstance,
  input: HubPeerStatusInput,
) {
  const server = await fastify.prisma.server.findUnique({
    where: { tunnelPublicKey: input.publicKey },
    select: {
      id: true,
      domain: true,
      organizationId: true,
      setupMode: true,
      status: true,
      tunnelUp: true,
      lastAgentAt: true,
      avgResponseTimeMs: true,
    },
  })

  if (!server) {
    throw new AgentServiceError('PEER_NOT_FOUND', 404)
  }

  if (input.serverId && input.serverId !== server.id) {
    throw new AgentServiceError('SERVER_ID_MISMATCH', 403)
  }

  const now = new Date()
  const hubLastHandshakeAt =
    input.lastHandshakeAt ??
    (input.lastHandshakeAgeSec !== null &&
    input.lastHandshakeAgeSec !== undefined
      ? new Date(now.getTime() - input.lastHandshakeAgeSec * 1000)
      : undefined)

  const isGuard = server.setupMode === 'GUARD'
  let nextStatus: ServerStatus | undefined
  if (isGuard && server.status !== 'MAINTENANCE') {
    nextStatus = computeGuardStatus({
      tunnelUp: input.tunnelUp,
      lastAgentAt: server.lastAgentAt,
      avgResponseTimeMs: server.avgResponseTimeMs,
    })
  }

  const updated = await fastify.prisma.server.update({
    where: { id: server.id },
    data: {
      tunnelUp: input.tunnelUp,
      ...(input.lastHandshakeAgeSec !== undefined
        ? { lastHandshakeAgeSec: input.lastHandshakeAgeSec }
        : {}),
      ...(hubLastHandshakeAt !== undefined ? { hubLastHandshakeAt } : {}),
      ...(input.tunnelRxBytes !== undefined
        ? { tunnelRxBytes: input.tunnelRxBytes }
        : {}),
      ...(input.tunnelTxBytes !== undefined
        ? { tunnelTxBytes: input.tunnelTxBytes }
        : {}),
      ...(isGuard && nextStatus !== undefined ? { status: nextStatus } : {}),
    },
  })

  const statusChanged = updated.status !== server.status
  const tunnelChanged = updated.tunnelUp !== server.tunnelUp

  if (statusChanged || tunnelChanged) {
    emitServerStatus(
      fastify,
      updated,
      statusChanged ? 'status_changed' : 'updated',
      server.status,
    )
  }

  if (isGuard && statusChanged) {
    await notifyGuardTransition(fastify, updated, server.status, updated.status)
  }

  // ---- تجهيز موديل الـ AI (GUARD فقط) ----
  if (isGuard && server.status !== 'ONLINE' && updated.status === 'ONLINE') {
    requestOrganizationAIModel(
      fastify,
      updated.organizationId,
      'agent.hub_peer_status',
    )
  }

  return {
    ok: true,
    serverId: updated.id,
    tunnelUp: updated.tunnelUp,
    status: updated.status,
  }
}

// ==================================================================
// 5) Sweeper: Agent سكت (من غير نبضة) → OFFLINE
// ==================================================================

export interface StaleAgentSweepResult {
  checked: number
  markedOffline: number
}

/**
 * يلاقي سيرفرات GUARD اللي tunnelUp=true لكن آخر نبضة أقدم من AGENT_FRESH_WINDOW_SEC
 * (يعني الـ Agent مات/اتفصل من غير ما يبلّغ) ويعلّمها tunnelUp=false + OFFLINE،
 * ويبث للداشبورد ويبعت إشعار. الصيانة بتتحفظ.
 *
 * التحديث مشروط (lastAgentAt لسه قديم) فنبضة وصلت بين القراءة والكتابة ما تتكتبش فوقها.
 */
export async function sweepStaleAgents(
  fastify: FastifyInstance,
  opts: { limit?: number } = {},
): Promise<StaleAgentSweepResult> {
  const cutoff = new Date(Date.now() - AGENT_FRESH_WINDOW_SEC * 1000)
  const handshakeCutoff = new Date(Date.now() - HUB_HANDSHAKE_STALE_SEC * 1000)

  const stale = await fastify.prisma.server.findMany({
    where: {
      setupMode: 'GUARD',
      AND: [
        {
          OR: [
            { lastAgentAt: { lt: cutoff } },
            { hubLastHandshakeAt: { lt: handshakeCutoff } },
          ],
        },
        {
          OR: [
            { tunnelUp: true },
            { status: { in: ['ONLINE', 'DEGRADED'] } },
          ],
        },
      ],
    },
    select: { id: true, status: true },
    take: opts.limit ?? SWEEP_BATCH,
  })

  let markedOffline = 0

  for (const row of stale) {
    try {
      const res = await fastify.prisma.server.updateMany({
        where: {
          id: row.id,
          setupMode: 'GUARD',
          OR: [
            { lastAgentAt: { lt: cutoff } },
            { hubLastHandshakeAt: { lt: handshakeCutoff } },
          ],
        },
        data: {
          tunnelUp: false,
          tunnelInterface: null,
          lastHandshakeAgeSec: null,
          tunnelRxBytes: null,
          tunnelTxBytes: null,
          ...(row.status !== 'MAINTENANCE' ? { status: 'OFFLINE' as const } : {}),
        },
      })

      if (res.count === 0) continue // نبضة وصلت في الأثناء

      const updated = await fastify.prisma.server.findUnique({
        where: { id: row.id },
      })
      if (!updated) continue

      markedOffline++
      emitServerStatus(fastify, updated, 'status_changed', row.status)
      await notifyGuardTransition(fastify, updated, row.status, updated.status)
    } catch (err) {
      fastify.log.warn({ err, serverId: row.id }, 'Stale agent sweep failed')
    }
  }

  return { checked: stale.length, markedOffline }
}

/**
 * يشغّل الـ sweeper دوريًا (AGENT_SWEEP_INTERVAL_SEC، الافتراضي 30، 0 = متوقف).
 * يرجّع دالة إيقاف (استدعيها عند إغلاق السيرفر).
 *
 * مثال في server.ts / app.ts بعد ما الـ app يجهز:
 *   const stopAgentSweeper = startAgentSweeper(app)
 *   app.addHook('onClose', async () => stopAgentSweeper())
 */
export function startAgentSweeper(fastify: FastifyInstance): () => void {
  if (SWEEP_INTERVAL_SEC <= 0) return () => undefined

  let running = false

  const timer = setInterval(() => {
    if (running) return
    running = true
    sweepStaleAgents(fastify)
      .catch((err: unknown) =>
        fastify.log.error({ err }, 'Agent sweeper crashed'),
      )
      .finally(() => {
        running = false
      })
  }, SWEEP_INTERVAL_SEC * 1000)

  timer.unref()

  return () => clearInterval(timer)
}

// ------------------------------------------------------------------
// تصدير
// ------------------------------------------------------------------

export default {
  enableTunnel,
  processHeartbeat,
  extractAgentToken,
  getAgentStatus,
  listHeartbeats,
  rotateAgentToken,
  disableAgent,
  registerTunnelPeer,
  removeTunnelPeer,
  reportHubPeerStatus,
  setGatewayTunnelClient,
  sweepStaleAgents,
  startAgentSweeper,
}