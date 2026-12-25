// ======================================================
// FALVEX GATEWAY — detection/identity.ts
// ------------------------------------------------------
// طبقتان من الهوية المستقلة عن الـ IP:
//
//   Layer 1 — Persistent Device Identity  (__Host-falvex_did)
//     معرّف عشوائي ثابت للـ browser installation، يفضل ثابت عبر تغيير الـ IP.
//
//   Layer 2 — Session Identity            (__Host-falvex_sid)
//     معرّف عشوائي قصير العمر للـ browser session الحالية.
//
// قواعد أساسية:
//   - القيمة عشوائية تمامًا (256-bit) — مش مشتقة من IP ولا من بصمة المتصفح.
//   - لا تُقبل أي هوية من هيدر يبعته العميل؛ الكوكي الأول-party فقط.
//   - Redis يخزّن digest (SHA-256) فقط — مش التوكن الخام.
//   - لا يُسجَّل التوكن الخام في أي log.
// ======================================================

import { createHash, randomBytes } from "node:crypto";

// ------------------------------------------------------
// ثوابت
// ------------------------------------------------------

export const DEVICE_ID_COOKIE_NAME = "__Host-falvex_did" as const;
export const SESSION_ID_COOKIE_NAME = "__Host-falvex_sid" as const;

/** 32 bytes = 256 bits of entropy. */
export const IDENTITY_TOKEN_BYTES = 32;

/** base64url(32 bytes) is always exactly 43 characters. */
export const IDENTITY_TOKEN_LENGTH = 43;

/** Persistent device cookie lifetime: 90 days. */
export const DEVICE_ID_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

/**
 * Upper bound for the raw `Cookie` header we are willing to scan.
 * Anything larger is treated as absent rather than parsed.
 */
const MAX_COOKIE_HEADER_LENGTH = 8192;

const IDENTITY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// ------------------------------------------------------
// الأنواع
// ------------------------------------------------------

export interface RequestIdentity {
  /** Raw device token from the cookie — never log this. */
  readonly deviceToken: string | null;
  /** SHA-256 hex digest of `deviceToken`, or null. */
  readonly deviceDigest: string | null;
  /** Raw session token from the cookie — never log this. */
  readonly sessionToken: string | null;
  /** SHA-256 hex digest of `sessionToken`, or null. */
  readonly sessionDigest: string | null;
  /** True when the request had no usable device cookie. */
  readonly needsDeviceCookie: boolean;
  /** True when the request had no usable session cookie. */
  readonly needsSessionCookie: boolean;
  /** Why a cookie was rejected — safe to log, never contains token material. */
  readonly rejectionReason: string | null;
}

// ------------------------------------------------------
// التوليد والتحقق
// ------------------------------------------------------

export function generateIdentityToken(): string {
  return randomBytes(IDENTITY_TOKEN_BYTES).toString("base64url");
}

export function isValidIdentityToken(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length !== IDENTITY_TOKEN_LENGTH) return false;
  if (!IDENTITY_TOKEN_PATTERN.test(value)) return false;
  const buf = Buffer.from(value, "base64url");
  return buf.length === IDENTITY_TOKEN_BYTES;
}

/** One-way digest used in Redis keys. Never reversible to the cookie value. */
export function digestIdentityToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// ------------------------------------------------------
// قراءة الكوكي (صارمة — ترفض التكرار والقيم المشوّهة)
// ------------------------------------------------------

interface CookieScanResult {
  readonly values: readonly string[];
  readonly malformed: boolean;
}

function scanCookieHeader(
  cookieHeader: string | null | undefined,
  name: string,
): CookieScanResult {
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    return { values: [], malformed: false };
  }
  if (cookieHeader.length > MAX_COOKIE_HEADER_LENGTH) {
    return { values: [], malformed: true };
  }

  const values: string[] = [];
  let malformed = false;

  for (const segment of cookieHeader.split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim();
    if (key !== name) continue;
    const raw = segment.slice(eq + 1).trim();
    if (raw.length === 0 || raw.length > IDENTITY_TOKEN_LENGTH * 2) {
      malformed = true;
      continue;
    }
    // A quoted cookie value is never produced by this Gateway.
    if (raw.startsWith('"') || raw.includes('"')) {
      malformed = true;
      continue;
    }
    values.push(raw);
  }

  return { values, malformed };
}

function readIdentityCookie(
  cookieHeader: string | null | undefined,
  name: string,
): { token: string | null; rejected: string | null } {
  const scan = scanCookieHeader(cookieHeader, name);

  if (scan.values.length > 1) {
    return { token: null, rejected: "duplicate_cookie" };
  }
  if (scan.values.length === 0) {
    return {
      token: null,
      rejected: scan.malformed ? "malformed_cookie" : null,
    };
  }

  const candidate = scan.values[0] as string;
  if (!isValidIdentityToken(candidate)) {
    return { token: null, rejected: "invalid_token" };
  }
  return { token: candidate, rejected: null };
}

/**
 * Resolves both identity layers from the raw first-party `Cookie` header.
 *
 * Missing or malformed cookies are never treated as malicious: the caller is
 * told to issue a fresh identifier instead.
 */
export function resolveRequestIdentity(
  cookieHeader: string | null | undefined,
): RequestIdentity {
  const device = readIdentityCookie(cookieHeader, DEVICE_ID_COOKIE_NAME);
  const session = readIdentityCookie(cookieHeader, SESSION_ID_COOKIE_NAME);

  const rejectionReason = device.rejected ?? session.rejected;

  return {
    deviceToken: device.token,
    deviceDigest: device.token ? digestIdentityToken(device.token) : null,
    sessionToken: session.token,
    sessionDigest: session.token ? digestIdentityToken(session.token) : null,
    needsDeviceCookie: device.token === null,
    needsSessionCookie: session.token === null,
    rejectionReason,
  };
}

// ------------------------------------------------------
// الهوية القانونية (Canonical Identity) — للعدادات والحظر المؤقت
// ------------------------------------------------------

/**
 * أنواع الهوية المدعومة للعدادات والحظر على مستوى الجهاز/الجلسة.
 * IP و JA3/JA4 **ممنوعان** كبديل: عنوان الشبكة وبصمة TLS المشتركة ليسا هوية زائر.
 */
export type CanonicalIdentityType =
  | "DEVICE_ID"
  | "DEVICE_FINGERPRINT"
  | "SESSION_ID";

export interface CanonicalIdentity {
  readonly identityType: CanonicalIdentityType;
  readonly identityHash: string;
  /** `${identityType}:${identityHash}` — مطابق لمفتاح subjectKey في الباك */
  readonly subjectKey: string;
  readonly deviceDigest: string | null;
  readonly sessionDigest: string | null;
  readonly deviceFingerprint: string | null;
}

export interface CanonicalIdentityInput {
  /** SHA-256 hex digest of the first-party device token (never the raw token). */
  readonly deviceDigest?: string | null;
  /** SHA-256 hex digest of the first-party session token (never the raw token). */
  readonly sessionDigest?: string | null;
  /** Secondary device fingerprint. */
  readonly deviceFingerprint?: string | null;
  /**
   * True when the fingerprint is already known to belong to more than one
   * independent device subject. An ambiguous fingerprint may never be used
   * as a canonical identity or as an enforcement scope.
   */
  readonly fingerprintAmbiguous?: boolean;
}

/**
 * Resolves the single canonical identity used for challenge-failure counters
 * and temporary identity bans.
 *
 * Priority (mandatory):
 *   1) DEVICE_ID
 *   2) DEVICE_FINGERPRINT — only when unambiguous
 *   3) SESSION_ID
 *
 * JA3/JA4 and IP are never accepted as a fallback. When no reliable identity
 * exists this returns `null` so the caller can preserve safe request-level
 * behavior **without** creating any IP-based counter or ban.
 */
export function resolveCanonicalIdentity(
  input: CanonicalIdentityInput,
): CanonicalIdentity | null {
  const deviceDigest = input.deviceDigest?.trim() || null;
  const sessionDigest = input.sessionDigest?.trim() || null;
  const deviceFingerprint = input.deviceFingerprint?.trim() || null;
  const ambiguous = input.fingerprintAmbiguous === true;

  const build = (
    identityType: CanonicalIdentityType,
    identityHash: string,
  ): CanonicalIdentity => ({
    identityType,
    identityHash,
    subjectKey: `${identityType}:${identityHash}`,
    deviceDigest,
    sessionDigest,
    deviceFingerprint,
  });

  if (deviceDigest) return build("DEVICE_ID", deviceDigest);
  if (deviceFingerprint && !ambiguous)
    return build("DEVICE_FINGERPRINT", deviceFingerprint);
  if (sessionDigest) return build("SESSION_ID", sessionDigest);

  return null;
}

// ------------------------------------------------------
// إصدار الكوكي
// ------------------------------------------------------

/**
 * `__Host-` requires: Secure, Path=/, and no Domain attribute.
 * HttpOnly keeps the value out of reach of the behavior tracker script.
 */
function buildHostPrefixedCookie(name: string, value: string): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function buildDeviceIdCookie(token: string): string {
  return `${buildHostPrefixedCookie(DEVICE_ID_COOKIE_NAME, token)}; Max-Age=${DEVICE_ID_MAX_AGE_SECONDS}`;
}

/** Browser-session lifetime: no Max-Age and no Expires. */
export function buildSessionIdCookie(token: string): string {
  return buildHostPrefixedCookie(SESSION_ID_COOKIE_NAME, token);
}

export default {
  DEVICE_ID_COOKIE_NAME,
  SESSION_ID_COOKIE_NAME,
  IDENTITY_TOKEN_BYTES,
  IDENTITY_TOKEN_LENGTH,
  DEVICE_ID_MAX_AGE_SECONDS,
  generateIdentityToken,
  isValidIdentityToken,
  digestIdentityToken,
  resolveRequestIdentity,
  buildDeviceIdCookie,
  buildSessionIdCookie,
  resolveCanonicalIdentity,
};
