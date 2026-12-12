/**
 * src/identity.ts
 * ==================================================================
 * هوية الـ Agent في الطلبات واللوج والنبضة
 *
 * - hostname / OS / arch / version
 * - هيدرز التوكن للـ Backend (Authorization + X-Agent-Token)
 * - User-Agent ثابت لطلبات Zero Plus API
 * ==================================================================
 */

import os from 'node:os'
import { agentVersionField, PRODUCT, VERSION } from './version.js'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

/** يطابق ما يهم الباك / الداشبورد تقريبًا (LINUX | WINDOWS | …) */
export type AgentOsLabel = 'LINUX' | 'WINDOWS' | 'DARWIN' | 'UNKNOWN'

export type AgentIdentity = {
  /** اسم الجهاز */
  hostname: string
  /** تسمية مستقرة للباك */
  os: AgentOsLabel
  /** قيمة raw من Node: linux / win32 / darwin … */
  osPlatform: string
  /** إصدار نظام تقريبي (مثلاً 6.1.0 أو Windows 10.x) */
  osRelease: string
  /** amd64 | arm64 | … */
  arch: string
  /** قيمة GOARCH-like أو Node arch بعد توحيد */
  archLabel: string
  /** رقم الـ Agent الظاهر في النبضة */
  agentVersion: string
  /** zpagent/1.0.0 */
  productVersion: string
  /** عدد الأنوية المنطقية */
  cpuCount: number
  /** اختياري من config */
  serverId?: string
}

export type IdentityHeaders = {
  Authorization: string
  'X-Agent-Token': string
  'User-Agent': string
  'Content-Type': string
  'X-Agent-Version': string
  'X-Agent-OS'?: string
  'X-Agent-Arch'?: string
  'X-Server-Id'?: string
}

export type IdentityInput = {
  /** من config — يُضاف للهيدر والنبضة إن وُجد */
  serverId?: string
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function mapOs(platform: string): AgentOsLabel {
  switch (platform) {
    case 'linux':
      return 'LINUX'
    case 'win32':
      return 'WINDOWS'
    case 'darwin':
      return 'DARWIN'
    default:
      return 'UNKNOWN'
  }
}

/**
 * توحيد أسماء المعمارية مع الشائع في Releases
 * x64 → amd64 ، arm → arm64 إن كانت 64
 */
function mapArch(nodeArch: string): string {
  switch (nodeArch) {
    case 'x64':
      return 'amd64'
    case 'arm64':
      return 'arm64'
    case 'arm':
      return 'arm'
    case 'ia32':
      return 'ia32'
    default:
      return nodeArch
  }
}

function safeHostname(): string {
  try {
    const h = os.hostname()
    return h && h.trim() ? h.trim() : 'unknown-host'
  } catch {
    return 'unknown-host'
  }
}

// ------------------------------------------------------------------
// API
// ------------------------------------------------------------------

/**
 * يبني هوية ثابتة لعملية التشغيل الحالية (مرة عند الإقلاع يكفي)
 */
export function buildIdentity(input: IdentityInput = {}): AgentIdentity {
  const platform = os.platform()
  const nodeArch = os.arch()

  return {
    hostname: safeHostname(),
    os: mapOs(platform),
    osPlatform: platform,
    osRelease: os.release(),
    arch: nodeArch,
    archLabel: mapArch(nodeArch),
    agentVersion: agentVersionField(),
    productVersion: `${PRODUCT}/${VERSION}`,
    cpuCount: os.cpus()?.length || 0,
    serverId: input.serverId?.trim() || undefined,
  }
}

/**
 * User-Agent لطلبات الـ API
 * مثال: ZeroPlus-Agent/1.0.0 (linux; amd64; host=srv1)
 */
export function buildUserAgent(identity: AgentIdentity): string {
  const host = identity.hostname.replace(/[^\w.-]+/g, '_').slice(0, 64)
  return `ZeroPlus-Agent/${identity.agentVersion} (${identity.osPlatform}; ${identity.archLabel}; host=${host})`
}

/**
 * هيدرز الاعتماد على بوابة/باك Zero Plus
 * الباك يقرأ عادة Bearer أو X-Agent-Token — نرسل الاثنين
 */
export function buildAuthHeaders(
  agentToken: string,
  identity: AgentIdentity,
): IdentityHeaders {
  const token = agentToken.trim()
  if (!token) {
    throw new Error('identity: agentToken is empty')
  }

  const headers: IdentityHeaders = {
    Authorization: `Bearer ${token}`,
    'X-Agent-Token': token,
    'User-Agent': buildUserAgent(identity),
    'Content-Type': 'application/json',
    'X-Agent-Version': identity.agentVersion,
    'X-Agent-OS': identity.os,
    'X-Agent-Arch': identity.archLabel,
  }

  if (identity.serverId) {
    headers['X-Server-Id'] = identity.serverId
  }

  return headers
}

/**
 * حقول جاهزة للدمج داخل JSON النبضة (من غير التوكن)
 */
export function identityForPayload(identity: AgentIdentity): Record<string, unknown> {
  return {
    hostname: identity.hostname,
    os: identity.os,
    arch: identity.archLabel,
    agentVersion: identity.agentVersion,
    cpuCount: identity.cpuCount,
    ...(identity.serverId ? { serverId: identity.serverId } : {}),
  }
}

/**
 * سطر واحد للوج عند الإقلاع
 */
export function identitySummary(identity: AgentIdentity): string {
  const sid = identity.serverId ? ` serverId=${identity.serverId}` : ''
  return `${identity.productVersion} host=${identity.hostname} os=${identity.os}/${identity.osRelease} arch=${identity.archLabel} cpus=${identity.cpuCount}${sid}`
}

export default {
  buildIdentity,
  buildUserAgent,
  buildAuthHeaders,
  identityForPayload,
  identitySummary,
}