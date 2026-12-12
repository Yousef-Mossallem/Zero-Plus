// ======================================================
// ZERO PLUS GATEWAY — detection/ban.manager.ts
// ------------------------------------------------------
// مسؤولية الملف:
//   1) فحص سريع: هل IP / جهاز محظور؟ (Redis أولاً — مسار S0)
//   2) تطبيق حظر مؤقت أو دائم على Redis
//   3) رفع حظر (يدوي أو بعد انتهاء المدة)
//   4) مزامنة قائمة الحظر من الـ Backend → Redis
//   5) مفاتيح عزل لكل organizationId (شركات منفصلة)
//
// ما لا يفعله:
//   - حساب Risk / اختيار المسار / البروكسي
//   - استبدال سياسة الشركة (المدة والنوع ييجوا من policy أو من الباك)
//
// مصدر الحقيقة:
//   - مسار الطلب الحي: Redis (سريع)
//   - مصدر الإدارة والمزامنة: Backend (syncBans / apply reputation)
// ======================================================

import type Redis from 'ioredis'
import { getRedis } from '../services/redis.client'
import {
  syncBans,
  syncAllBans,
  type BanSyncItem,
  type BanStatus,
} from '../services/backend.client'

// ------------------------------------------------------
// ثوابت المفاتيح
// ------------------------------------------------------

/** حظر على IP داخل شركة */
const keyIp = (orgId: string, ip: string) =>
  `zp:ban:ip:${orgId}:${ip}`

/** حظر على بصمة جهاز داخل شركة (legacy — بصمة المتصفح، مش هوية ثابتة) */
const keyDev = (orgId: string, fp: string) =>
  `zp:ban:dev:${orgId}:${fp}`

/** Layer 1 — هوية الجهاز الثابتة (digest التوكن العشوائي) */
const keyDeviceId = (orgId: string, digest: string) =>
  `zp:ban:device:${orgId}:${digest}`

/** Layer 2 — هوية الجلسة (digest توكن الجلسة) */
const keySession = (orgId: string, digest: string) =>
  `zp:ban:session:${orgId}:${digest}`

/** فهرس بسيط لكل مفاتيح حظر شركة (للمسح/الإحصاء — اختياري) */
const keyOrgIndex = (orgId: string) => `zp:ban:index:${orgId}`

/** آخر وقت مزامنة عامة */
const KEY_SYNC_CURSOR = 'zp:ban:sync:serverTime'

const MAX_REASON_LEN = 200
const MAX_FP_LEN = 128
const MAX_IP_LEN = 64
const DIGEST_LEN = 64

// ------------------------------------------------------
// أنواع
// ------------------------------------------------------

export type BanKind = 'TEMPORARY' | 'PERMANENT'

/**
 * أي طبقة كُتب عليها الحظر.
 * السجلات القديمة بدون `scope` تُقرأ كـ legacy (IP + بصمة) بدون إعادة تفسير.
 */
export type BanScope = 'device_id' | 'session' | 'fingerprint' | 'ip'

export interface BanRecord {
  orgId: string
  ip: string | null
  deviceFingerprint: string | null
  kind: BanKind
  /** Unix ms — null = دائم */
  bannedUntil: number | null
  reason: string
  /** مصدر الكتابة */
  source: 'gateway' | 'backend_sync' | 'manual'
  createdAt: number
  updatedAt: number
  /** الطبقة المستهدفة — غائبة في السجلات القديمة */
  scope?: BanScope
  /** digest هوية الجهاز الثابتة — للمفاتيح الجديدة فقط */
  deviceDigest?: string | null
  /** digest هوية الجلسة — للمفاتيح الجديدة فقط */
  sessionDigest?: string | null
}

export interface BanCheckInput {
  organizationId: string
  ip: string
  deviceFingerprint?: string | null
  /** Layer 1 — SHA-256 hex digest of the first-party device token */
  deviceId?: string | null
  /** Layer 2 — SHA-256 hex digest of the first-party session token */
  sessionId?: string | null
}

export interface BanCheckResult {
  banned: boolean
  /** طابق أي طبقة؟ (الأدق أولًا: device_id → session → fingerprint → ip) */
  matchedBy: BanScope | null
  record: BanRecord | null
  /** دقايق متبقية (مؤقت) */
  minutesLeft: number | null
}

export interface ApplyBanInput {
  organizationId: string
  ip?: string | null
  deviceFingerprint?: string | null
  /** Layer 1 — SHA-256 hex digest of the first-party device token */
  deviceId?: string | null
  /** Layer 2 — SHA-256 hex digest of the first-party session token */
  sessionId?: string | null
  /**
   * الطبقات المطلوب الكتابة عليها.
   * لو مش متحدد → السلوك القديم (IP + بصمة) للتوافق مع أي مستهلك حالي.
   */
  scope?: readonly BanScope[]
  /** مؤقت بالدقائق — يُتجاهل لو permanent */
  banMinutes?: number
  permanent?: boolean
  reason: string
  source?: BanRecord['source']
}

export interface LiftBanInput {
  organizationId: string
  ip?: string | null
  deviceFingerprint?: string | null
  deviceId?: string | null
  sessionId?: string | null
  /** الطبقات المطلوب رفعها — لو مش متحدد → كل الطبقات المتاحة */
  scope?: readonly BanScope[]
}

// ------------------------------------------------------
// Helpers
// ------------------------------------------------------

function nowMs(): number {
  return Date.now()
}

function sanitizeIp(ip: string | null | undefined): string | null {
  if (!ip || typeof ip !== 'string') return null
  const t = ip.trim()
  if (t.length < 3 || t.length > MAX_IP_LEN) return null
  // IPv4 / IPv6 مبسّط — منع حقن مفتاح Redis
  if (!/^[0-9a-fA-F:.]+$/.test(t)) return null
  return t
}

function sanitizeFp(fp: string | null | undefined): string | null {
  if (!fp || typeof fp !== 'string') return null
  const t = fp.trim()
  if (t.length < 8 || t.length > MAX_FP_LEN) return null
  if (!/^[a-zA-Z0-9_\-:.=]+$/.test(t)) return null
  return t
}

/** SHA-256 hex digest — يمنع أي قيمة عشوائية من دخول مفتاح Redis */
function sanitizeDigest(digest: string | null | undefined): string | null {
  if (!digest || typeof digest !== 'string') return null
  const t = digest.trim()
  if (t.length !== DIGEST_LEN) return null
  if (!/^[0-9a-f]{64}$/.test(t)) return null
  return t
}

function sanitizeReason(reason: string): string {
  const t = (reason || 'unspecified').trim().slice(0, MAX_REASON_LEN)
  return t.length > 0 ? t : 'unspecified'
}

function sanitizeOrgId(orgId: string): string {
  const t = (orgId || '').trim()
  if (!t || t.length > 80) {
    throw new Error('[ban.manager] invalid organizationId')
  }
  // uuid أو slug آمن
  if (!/^[a-zA-Z0-9_\-]+$/.test(t)) {
    throw new Error('[ban.manager] invalid organizationId chars')
  }
  return t
}

function parseRecord(raw: string | null): BanRecord | null {
  if (!raw) return null
  try {
    const o = JSON.parse(raw) as BanRecord
    if (!o || typeof o !== 'object') return null
    if (o.kind !== 'TEMPORARY' && o.kind !== 'PERMANENT') return null
    return o
  } catch {
    return null
  }
}

function isRecordActive(rec: BanRecord, now = nowMs()): boolean {
  if (rec.kind === 'PERMANENT') return true
  if (rec.bannedUntil == null) return true
  return rec.bannedUntil > now
}

function minutesLeft(rec: BanRecord, now = nowMs()): number | null {
  if (rec.kind === 'PERMANENT' || rec.bannedUntil == null) return null
  const ms = rec.bannedUntil - now
  if (ms <= 0) return 0
  return Math.ceil(ms / 60000)
}

function redis(): Redis {
  return getRedis() as Redis
}

/** TTL ثواني لمفتاح Redis (حد أدنى 1s) */
function ttlSeconds(bannedUntil: number | null, permanent: boolean): number | null {
  if (permanent || bannedUntil == null) return null // من غير TTL = دائم
  const sec = Math.ceil((bannedUntil - nowMs()) / 1000)
  return Math.max(1, sec)
}

// ------------------------------------------------------
// قراءة — مسار الطلب الحي
// ------------------------------------------------------

/**
 * فحص سريع قبل باقي الـ pipeline.
 *
 * الأولوية للأدق: هوية الجهاز الثابتة → الجلسة → بصمة المتصفح → IP.
 * IP آخر طبقة لأنه عنوان شبكة وليس هوية زائر.
 */
export async function checkBan(input: BanCheckInput): Promise<BanCheckResult> {
  const orgId = sanitizeOrgId(input.organizationId)
  const ip = sanitizeIp(input.ip)
  const fp = sanitizeFp(input.deviceFingerprint)
  const deviceDigest = sanitizeDigest(input.deviceId)
  const sessionDigest = sanitizeDigest(input.sessionId)

  if (!ip && !fp && !deviceDigest && !sessionDigest) {
    return { banned: false, matchedBy: null, record: null, minutesLeft: null }
  }

  const r = redis()
  const now = nowMs()

  // ترتيب الطبقات من الأدق للأعم
  const layers: Array<{ scope: BanScope; key: string }> = []
  if (deviceDigest) layers.push({ scope: 'device_id', key: keyDeviceId(orgId, deviceDigest) })
  if (sessionDigest) layers.push({ scope: 'session', key: keySession(orgId, sessionDigest) })
  if (fp) layers.push({ scope: 'fingerprint', key: keyDev(orgId, fp) })
  if (ip) layers.push({ scope: 'ip', key: keyIp(orgId, ip) })

  // قراءة واحدة لكل الطبقات بدل round-trip لكل مفتاح
  const raws = await r.mget(...layers.map((l) => l.key))

  const expiredKeys: string[] = []

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i] as { scope: BanScope; key: string }
    const rec = parseRecord(raws[i] ?? null)
    if (!rec) continue

    if (isRecordActive(rec, now)) {
      return {
        banned: true,
        matchedBy: layer.scope,
        record: rec,
        minutesLeft: minutesLeft(rec, now),
      }
    }

    // منتهي → نظّف
    expiredKeys.push(layer.key)
  }

  if (expiredKeys.length > 0) {
    try {
      await r.del(...expiredKeys)
    } catch {
      /* تنظيف اختياري — لا يجب أن يكسر الطلب */
    }
  }

  return { banned: false, matchedBy: null, record: null, minutesLeft: null }
}

/**
 * boolean مختصر لـ suspicion-router
 */
export async function isBlacklisted(input: BanCheckInput): Promise<boolean> {
  const res = await checkBan(input)
  return res.banned
}

// ------------------------------------------------------
// كتابة حظر
// ------------------------------------------------------

/**
 * يطبّق حظر على طبقة أو أكثر.
 *
 * `scope` يحدد الطبقات المكتوب عليها بالضبط. بدون `scope` يبقى السلوك القديم
 * (IP + بصمة) من أجل أي مستهلك حالي لم يُحدَّث بعد.
 *
 * لا تُكتب أي طبقة لا تتوفر لها هوية — لا يتم تحويل حادث جهاز إلى حظر IP.
 * يرجع `null` لو لم يُكتب أي شيء.
 */
export async function applyBan(input: ApplyBanInput): Promise<BanRecord | null> {
  const orgId = sanitizeOrgId(input.organizationId)
  const ip = sanitizeIp(input.ip)
  const fp = sanitizeFp(input.deviceFingerprint)
  const deviceDigest = sanitizeDigest(input.deviceId)
  const sessionDigest = sanitizeDigest(input.sessionId)

  const legacyScope: readonly BanScope[] = ['ip', 'fingerprint']
  const requested = input.scope ?? legacyScope

  const targets: Array<{ scope: BanScope; key: string }> = []
  for (const scope of requested) {
    if (scope === 'device_id' && deviceDigest) {
      targets.push({ scope, key: keyDeviceId(orgId, deviceDigest) })
    } else if (scope === 'session' && sessionDigest) {
      targets.push({ scope, key: keySession(orgId, sessionDigest) })
    } else if (scope === 'fingerprint' && fp) {
      targets.push({ scope, key: keyDev(orgId, fp) })
    } else if (scope === 'ip' && ip) {
      targets.push({ scope, key: keyIp(orgId, ip) })
    }
  }

  if (targets.length === 0) {
    if (input.scope === undefined && !ip && !fp) {
      throw new Error('[ban.manager] applyBan requires ip or deviceFingerprint')
    }
    return null
  }

  const permanent = Boolean(input.permanent)
  const minutes =
    !permanent && input.banMinutes != null && input.banMinutes > 0
      ? input.banMinutes
      : permanent
        ? null
        : 15

  const until =
    permanent || minutes == null ? null : nowMs() + minutes * 60 * 1000

  const base = {
    orgId,
    ip,
    deviceFingerprint: fp,
    kind: permanent ? ('PERMANENT' as BanKind) : ('TEMPORARY' as BanKind),
    bannedUntil: until,
    reason: sanitizeReason(input.reason),
    source: input.source ?? 'gateway',
    createdAt: nowMs(),
    updatedAt: nowMs(),
  }

  const r = redis()
  const ttl = ttlSeconds(until, permanent)
  const pipe = r.pipeline()
  let primary: BanRecord | null = null

  for (const target of targets) {
    const record: BanRecord = {
      ...base,
      scope: target.scope,
      deviceDigest: target.scope === 'device_id' ? deviceDigest : null,
      sessionDigest: target.scope === 'session' ? sessionDigest : null,
    }
    if (!primary) primary = record

    const payload = JSON.stringify(record)
    if (ttl == null) pipe.set(target.key, payload)
    else pipe.set(target.key, payload, 'EX', ttl)
    pipe.sadd(keyOrgIndex(orgId), target.key)
  }

  await pipe.exec()
  return primary
}

/**
 * رفع حظر عن طبقة أو أكثر.
 * بدون `scope` يُرفع عن كل الطبقات المتاحة (سلوك قديم).
 */
export async function liftBan(input: LiftBanInput): Promise<{ removed: number }> {
  const orgId = sanitizeOrgId(input.organizationId)
  const ip = sanitizeIp(input.ip)
  const fp = sanitizeFp(input.deviceFingerprint)
  const deviceDigest = sanitizeDigest(input.deviceId)
  const sessionDigest = sanitizeDigest(input.sessionId)
  const r = redis()
  let removed = 0

  const all: readonly BanScope[] = ['device_id', 'session', 'fingerprint', 'ip']
  const requested = input.scope ?? all

  for (const scope of requested) {
    let k: string | null = null
    if (scope === 'device_id' && deviceDigest) k = keyDeviceId(orgId, deviceDigest)
    else if (scope === 'session' && sessionDigest) k = keySession(orgId, sessionDigest)
    else if (scope === 'fingerprint' && fp) k = keyDev(orgId, fp)
    else if (scope === 'ip' && ip) k = keyIp(orgId, ip)
    if (!k) continue

    removed += await r.del(k)
    await r.srem(keyOrgIndex(orgId), k)
  }

  return { removed }
}

// ------------------------------------------------------
// مزامنة من Backend → Redis
// ------------------------------------------------------

function mapSyncItemToRecord(item: BanSyncItem): BanRecord | null {
  if (item.banStatus === 'NONE') return null
  if (item.isAllowlisted) return null

  const permanent = item.banStatus === 'PERMANENT'
  const until = item.bannedUntil ? Date.parse(item.bannedUntil) : null

  if (!permanent && until != null && until <= nowMs()) return null

  const ip = sanitizeIp(item.ipAddress)
  const fp = sanitizeFp(item.deviceFingerprint)
  if (!ip && !fp) return null

  return {
    orgId: item.organizationId,
    ip,
    deviceFingerprint: fp,
    kind: permanent ? 'PERMANENT' : 'TEMPORARY',
    bannedUntil: permanent ? null : until,
    reason: 'backend_sync',
    source: 'backend_sync',
    createdAt: Date.parse(item.updatedAt) || nowMs(),
    updatedAt: Date.parse(item.updatedAt) || nowMs(),
  }
}

/**
 * سجلات الباك = سياسة صريحة (أدمن/منظمة) وليست قرارًا آليًا،
 * لذلك تحتفظ بسلوكها القديم: مفتاح IP + مفتاح البصمة معًا.
 * كل مفتاح يحمل `scope` الخاص به حتى يستطيع القارئ التمييز.
 */
async function writeRecordToRedis(rec: BanRecord): Promise<void> {
  const r = redis()
  const ttl = ttlSeconds(rec.bannedUntil, rec.kind === 'PERMANENT')
  const pipe = r.pipeline()

  const write = (scope: BanScope, key: string) => {
    const payload = JSON.stringify({ ...rec, scope })
    if (ttl == null) pipe.set(key, payload)
    else pipe.set(key, payload, 'EX', ttl)
    pipe.sadd(keyOrgIndex(rec.orgId), key)
  }

  if (rec.ip) write('ip', keyIp(rec.orgId, rec.ip))
  if (rec.deviceFingerprint) {
    write('fingerprint', keyDev(rec.orgId, rec.deviceFingerprint))
  }
  await pipe.exec()
}

/**
 * مزامنة صفحة واحدة من الباك (cursor)
 */
export async function syncBansFromBackend(params?: {
  organizationId?: string
  updatedSince?: string
  limit?: number
  cursor?: string
}): Promise<{ written: number; nextCursor: string | null; serverTime: string }> {
  const page = await syncBans({
    limit: params?.limit ?? 500,
    cursor: params?.cursor,
    updatedSince: params?.updatedSince,
    organizationId: params?.organizationId,
  })

  let written = 0
  for (const item of page.bans) {
    // allowlist أو NONE → امسح مفاتيح محلية لو موجودة
    if (item.isAllowlisted || item.banStatus === 'NONE') {
      await liftBan({
        organizationId: item.organizationId,
        ip: item.ipAddress,
        deviceFingerprint: item.deviceFingerprint,
      })
      continue
    }

    const rec = mapSyncItemToRecord(item)
    if (!rec) continue
    await writeRecordToRedis(rec)
    written++
  }

  const r = redis()
  await r.set(KEY_SYNC_CURSOR, page.serverTime)

  return {
    written,
    nextCursor: page.nextCursor,
    serverTime: page.serverTime,
  }
}

/**
 * مزامنة كاملة (كل الصفحات) — شغّلها عند الإقلاع أو cron
 */
export async function syncAllBansFromBackend(params?: {
  organizationId?: string
  updatedSince?: string
}): Promise<{ written: number; serverTime: string }> {
  const { bans, serverTime } = await syncAllBans(params)
  let written = 0

  for (const item of bans) {
    if (item.isAllowlisted || item.banStatus === ('NONE' as BanStatus)) {
      await liftBan({
        organizationId: item.organizationId,
        ip: item.ipAddress,
        deviceFingerprint: item.deviceFingerprint,
      })
      continue
    }
    const rec = mapSyncItemToRecord(item)
    if (!rec) continue
    await writeRecordToRedis(rec)
    written++
  }

  await redis().set(KEY_SYNC_CURSOR, serverTime)
  return { written, serverTime }
}

export async function getLastSyncServerTime(): Promise<string | null> {
  return redis().get(KEY_SYNC_CURSOR)
}

// ------------------------------------------------------
// استخدام من app بعد قرار ban
// ------------------------------------------------------

/**
 * يطبّق حظر من قرار policy / suspicion-router
 */
export async function applyBanFromDecision(params: {
  organizationId: string
  ip: string
  deviceFingerprint?: string | null
  deviceId?: string | null
  sessionId?: string | null
  scope?: readonly BanScope[]
  decision: {
    action: string
    banMinutes?: number
    reason?: string
  }
}): Promise<BanRecord | null> {
  const { decision } = params
  if (
    decision.action !== 'temporary_ban' &&
    decision.action !== 'permanent_ban' &&
    decision.action !== 'ban'
  ) {
    return null
  }

  return applyBan({
    organizationId: params.organizationId,
    ip: params.ip,
    deviceFingerprint: params.deviceFingerprint,
    deviceId: params.deviceId,
    sessionId: params.sessionId,
    scope: params.scope,
    permanent: decision.action === 'permanent_ban',
    banMinutes: decision.banMinutes ?? 15,
    reason: decision.reason ?? decision.action,
    source: 'gateway',
  })
}

// ------------------------------------------------------
export default {
  checkBan,
  isBlacklisted,
  applyBan,
  liftBan,
  syncBansFromBackend,
  syncAllBansFromBackend,
  getLastSyncServerTime,
  applyBanFromDecision,
  keyIp,
  keyDev,
  keyDeviceId,
  keySession,
}