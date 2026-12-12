// gateway/src/behavior/strip.ts
// ==================================================================
// Zero Plus Gateway - Behavior Tracking Strip
// ------------------------------------------------------------------
// Removes behavior tracking material from proxied traffic and builds
// the matching cookie deletion instruction.
//
// Responsibilities:
//   - Remove the behavior tracking cookie from outbound Cookie headers
//   - Remove the behavior tracking header (case-insensitively)
//   - Preserve every other cookie, its original value, and its order
//   - Build a deletion instruction matching the tracker's own attributes
//   - Append that instruction without clobbering existing Set-Cookie
//
// Does NOT perform:
//   - Protocol validation (see decoder.ts)
//   - Privacy sanitization (see sanitizer.ts)
//   - Any policy decision (callers decide enablement)
// ==================================================================

import { BEHAVIOR_COOKIE_NAME, BEHAVIOR_HEADER_NAME } from './contract.js';

// ======================================================
// 1. Types
// ======================================================

/**
 * Header bag shape accepted by this module.
 *
 * Node lowercases incoming header names, but this module never assumes it,
 * and HTTP/2 may surface repeated headers (notably `cookie`) as arrays.
 */
export type StrippableHeaders = Record<
  string,
  string | string[] | undefined
>;

export interface BehaviorStripResult {
  /** New header bag with tracking material removed. Original is untouched. */
  readonly headers: StrippableHeaders;
  /** True when the incoming request carried the tracking cookie. */
  readonly hadTrackingCookie: boolean;
  /** True when the tracking header was present and removed. */
  readonly removedTrackingHeader: boolean;
}

export interface BehaviorCookieDeletionOptions {
  /** Emit `Secure`. Mirrors the tracker, which only sets it on HTTPS. */
  readonly secure?: boolean;
  /** Only set when a cookie domain is configured. Omitted otherwise. */
  readonly domain?: string | null;
}

// ======================================================
// 2. Cookie Parsing
// ======================================================

interface CookieSegment {
  /** Original segment text, trimmed. Preserves inner `=` in values. */
  readonly raw: string;
  readonly name: string;
}

function parseCookieSegment(segment: string): CookieSegment | null {
  const trimmed = segment.trim();
  if (trimmed === '') return null;

  // Split on the FIRST '=' only. Cookie values may legitimately contain '='.
  const eq = trimmed.indexOf('=');
  const name = eq === -1 ? trimmed : trimmed.slice(0, eq).trim();
  if (name === '') return null;

  return { raw: trimmed, name };
}

/**
 * Filters a single Cookie header value, dropping only the tracking cookie.
 * Returns null when nothing survives, so the header can be removed entirely.
 */
function filterCookieHeaderValue(value: string): {
  readonly value: string | null;
  readonly hadTrackingCookie: boolean;
} {
  let hadTrackingCookie = false;
  const kept: string[] = [];

  for (const segment of value.split(';')) {
    const parsed = parseCookieSegment(segment);
    if (!parsed) continue;

    if (parsed.name === BEHAVIOR_COOKIE_NAME) {
      hadTrackingCookie = true;
      continue;
    }
    kept.push(parsed.raw);
  }

  if (kept.length === 0) {
    return { value: null, hadTrackingCookie };
  }
  return { value: kept.join('; '), hadTrackingCookie };
}

/** Returns the existing key in `headers` matching `name` case-insensitively. */
function findHeaderKey(
  headers: StrippableHeaders,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return key;
  }
  return undefined;
}

// ======================================================
// 3. Public API - Detection and Stripping
// ======================================================

/**
 * Reports whether the header bag carries the behavior tracking cookie.
 * Safe on missing, empty, or array-valued Cookie headers.
 */
export function hasBehaviorTrackingCookie(
  headers: StrippableHeaders | null | undefined,
): boolean {
  if (!headers || typeof headers !== 'object') return false;

  const cookieKey = findHeaderKey(headers, 'cookie');
  if (cookieKey === undefined) return false;

  const raw = headers[cookieKey];
  const values = Array.isArray(raw) ? raw : [raw];

  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const segment of value.split(';')) {
      const parsed = parseCookieSegment(segment);
      if (parsed && parsed.name === BEHAVIOR_COOKIE_NAME) return true;
    }
  }

  return false;
}

/**
 * Produces a new header bag with the tracking cookie and tracking header
 * removed. Never mutates the input.
 *
 * The Cookie header is dropped entirely only when no cookies remain.
 */
export function stripBehaviorTrackingFromHeaders(
  headers: StrippableHeaders | null | undefined,
): BehaviorStripResult {
  const output: StrippableHeaders = {};

  if (!headers || typeof headers !== 'object') {
    return {
      headers: output,
      hadTrackingCookie: false,
      removedTrackingHeader: false,
    };
  }

  let hadTrackingCookie = false;
  let removedTrackingHeader = false;
  const trackingHeaderName = BEHAVIOR_HEADER_NAME.toLowerCase();

  for (const key of Object.keys(headers)) {
    const lowerKey = key.toLowerCase();

    // Tracking header: remove regardless of casing.
    if (lowerKey === trackingHeaderName) {
      removedTrackingHeader = true;
      continue;
    }

    if (lowerKey !== 'cookie') {
      output[key] = headers[key];
      continue;
    }

    const raw = headers[key];
    const values = Array.isArray(raw) ? raw : [raw];
    const keptValues: string[] = [];

    for (const value of values) {
      if (typeof value !== 'string') continue;
      const filtered = filterCookieHeaderValue(value);
      if (filtered.hadTrackingCookie) hadTrackingCookie = true;
      if (filtered.value !== null) keptValues.push(filtered.value);
    }

    // Remove the header only when no cookies remain at all.
    if (keptValues.length === 0) continue;

    output[key] = Array.isArray(raw) ? keptValues : keptValues[0];
  }

  return { headers: output, hadTrackingCookie, removedTrackingHeader };
}

/**
 * Applies the strip to a live request so the origin never observes tracking
 * material. Returns the same result shape as the pure function.
 *
 * This intentionally mutates the request's header bag - stripping has no
 * effect otherwise. The pure function above stays non-mutating for testing.
 */
export function applyBehaviorTrackingStrip(target: {
  headers: StrippableHeaders;
  raw?: { headers?: StrippableHeaders } | null;
}): BehaviorStripResult {
  const primary = target.headers;
  const result = stripBehaviorTrackingFromHeaders(primary);

  applyToHeaderBag(primary, result.headers);

  const rawHeaders = target.raw?.headers;
  if (rawHeaders && rawHeaders !== primary) {
    applyToHeaderBag(rawHeaders, result.headers);
  }

  return result;
}

function applyToHeaderBag(
  bag: StrippableHeaders,
  stripped: StrippableHeaders,
): void {
  const keep = new Set(Object.keys(stripped).map((k) => k.toLowerCase()));

  for (const key of Object.keys(bag)) {
    if (keep.has(key.toLowerCase())) continue;
    try {
      delete bag[key];
    } catch {
      /* frozen or exotic bag - nothing more we can do */
    }
  }

  for (const [key, value] of Object.entries(stripped)) {
    try {
      bag[key] = value;
    } catch {
      /* ignore */
    }
  }
}

// ======================================================
// 4. Public API - Response Cookie Cleanup
// ======================================================

/** Expires far enough in the past that every conforming client drops it. */
const EXPIRED_COOKIE_DATE = 'Thu, 01 Jan 1970 00:00:00 GMT';

/**
 * Builds a cookie deletion instruction.
 *
 * Attributes mirror what the tracker itself writes (`Path=/`, `SameSite=Lax`,
 * plus `Secure` on HTTPS). `HttpOnly` is deliberately NOT set: the tracker is
 * a browser script and must be able to read and rewrite this cookie, so adding
 * HttpOnly would conflict with the existing contract.
 *
 * No `Domain` is emitted unless one is explicitly configured, keeping the
 * deletion host-only exactly like the tracker's own write.
 */
export function buildBehaviorCookieDeletion(
  options: BehaviorCookieDeletionOptions = {},
): string {
  const parts: string[] = [
    `${BEHAVIOR_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    `Expires=${EXPIRED_COOKIE_DATE}`,
    'SameSite=Lax',
  ];

  if (options.domain) {
    parts.push(`Domain=${options.domain}`);
  }
  if (options.secure === true) {
    parts.push('Secure');
  }

  return parts.join('; ');
}

/**
 * Appends a Set-Cookie instruction while preserving every existing value.
 * Accepts the shapes `reply.getHeader('set-cookie')` can return.
 */
export function appendSetCookieDeletion(
  existing: string | number | string[] | undefined,
  deletion: string,
): string[] {
  const preserved: string[] = [];

  if (Array.isArray(existing)) {
    for (const entry of existing) {
      if (typeof entry === 'string' && entry !== '') preserved.push(entry);
    }
  } else if (typeof existing === 'string' && existing !== '') {
    preserved.push(existing);
  } else if (typeof existing === 'number') {
    preserved.push(String(existing));
  }

  preserved.push(deletion);
  return preserved;
}
