// gateway/src/behavior/timeline.ts
// ==================================================================
// FALVEX Gateway - Behavior Page-Request Timeline
// ------------------------------------------------------------------
// Maintains Gateway-observed page-request timestamps per visitor,
// independently of any client-reported behavior events.
//
// Responsibilities:
//   - Resolve a privacy-conscious visitor identity (never client-supplied)
//   - Classify real page navigations conservatively
//   - Store bounded, expiring timestamp lists in the existing Redis
//   - Read recent timestamps and derive consecutive intervals
//
// Does NOT perform:
//   - Protocol decoding or sanitization (see decoder.ts / sanitizer.ts)
//   - Scoring, classification, or signal integration
//   - Any network call other than the shared Gateway Redis client
// ==================================================================

import { createHmac } from "node:crypto";
import { config } from "../config.js";
import { getRedis } from "../services/redis.client.js";

// ======================================================
// 1. Bounds
// ======================================================

/** Maximum retained timestamps per visitor. Keeps storage bounded. */
export const BEHAVIOR_TIMELINE_MAX_ENTRIES = 50;

/** Lower bound of the allowed retention window (15 minutes). */
export const BEHAVIOR_TIMELINE_MIN_TTL_SECONDS = 15 * 60;

/** Upper bound of the allowed retention window (30 minutes). */
export const BEHAVIOR_TIMELINE_MAX_TTL_SECONDS = 30 * 60;

/** Applied TTL. Sits inside the required 15..30 minute band. */
export const BEHAVIOR_TIMELINE_TTL_SECONDS = BEHAVIOR_TIMELINE_MAX_TTL_SECONDS;

/** Path prefix owned by the Gateway itself. Never recorded. */
export const BEHAVIOR_TIMELINE_RESERVED_PREFIX = "/_falvex/";

/** Stable hash width for visitor identities. */
const VISITOR_ID_LENGTH = 32;

// ======================================================
// 2. Types
// ======================================================

export type TimelineHeaders = Record<string, string | string[] | undefined>;

export interface TimelineVisitorIdentityInput {
  readonly orgId: string;
  readonly ip: string;
  readonly userAgent: string | null;
  /**
   * Gateway-authenticated device fingerprint, if one was established.
   * Never pass an unauthenticated client value here.
   */
  readonly deviceFingerprint?: string | null;
  /**
   * Clearance token only when the caller has already verified it.
   * Never pass an unverified cookie value here.
   */
  readonly verifiedClearanceToken?: string | null;
}

export interface PageNavigationInput {
  readonly method: string;
  readonly path: string;
  readonly headers: TimelineHeaders | null | undefined;
}

export interface TimelineRecordInput extends PageNavigationInput {
  readonly serverId: string;
  readonly orgId: string;
  readonly ip: string;
  readonly userAgent: string | null;
  readonly deviceFingerprint?: string | null;
  readonly verifiedClearanceToken?: string | null;
  /** Injected for deterministic testing. */
  readonly now?: number;
}

export interface TimelineReadInput {
  readonly serverId: string;
  readonly visitorId: string;
  /** Recent window to read, in milliseconds. */
  readonly windowMs: number;
  /** Injected for deterministic testing. */
  readonly now?: number;
}

export interface TimelineSnapshot {
  /** False when Redis was unreachable. `timestamps` is then empty. */
  readonly available: boolean;
  readonly timestamps: readonly number[];
  readonly windowMs: number;
}

// ======================================================
// 3. Visitor Identity
// ======================================================

/**
 * Keyed hash using the Gateway's existing secret. No new secret or
 * configuration is introduced, and the result is not reversible by
 * brute-forcing the IPv4 space the way a plain digest would be.
 */
function keyedHash(value: string): string {
  return createHmac("sha256", config.clearance.secret)
    .update(value, "utf8")
    .digest("hex")
    .slice(0, VISITOR_ID_LENGTH);
}

/**
 * Resolves the timeline visitor identity.
 *
 * Priority:
 *   1. An existing trusted Gateway identity (authenticated device
 *      fingerprint, else a verified clearance token).
 *   2. Otherwise a keyed hash of request IP + User-Agent.
 *
 * The client-provided `trackingId` is deliberately not an input: a visitor
 * must not be able to choose or collide their own timeline identity.
 *
 * Raw IPs, raw User-Agent strings, and raw tokens are never returned or
 * stored - only the truncated keyed hash.
 */
export function resolveTimelineVisitorId(
  input: TimelineVisitorIdentityInput,
): string {
  const orgId = typeof input.orgId === "string" ? input.orgId : "";
  const trusted = input.deviceFingerprint || input.verifiedClearanceToken;

  if (typeof trusted === "string" && trusted !== "") {
    return keyedHash(`${orgId}\u0000trusted\u0000${trusted}`);
  }

  const ip = typeof input.ip === "string" ? input.ip : "";
  const ua = typeof input.userAgent === "string" ? input.userAgent : "";

  return keyedHash(`${orgId}\u0000ipua\u0000${ip}\u0000${ua}`);
}

// ======================================================
// 4. Page-Request Detection
// ======================================================

/**
 * Extensions that are never page navigations.
 * Used as a conservative second line of defense behind Sec-Fetch-Dest.
 */
const STATIC_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  // images
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".bmp",
  ".ico",
  ".svg",
  ".tiff",
  ".apng",
  // scripts and styles
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".map",
  // fonts
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  // media
  ".mp4",
  ".webm",
  ".ogg",
  ".mp3",
  ".wav",
  ".m4a",
  ".m4s",
  ".avi",
  ".mov",
  // documents and archives
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".rar",
  ".7z",
  ".bz2",
  // data and misc
  ".json",
  ".xml",
  ".csv",
  ".txt",
  ".wasm",
  ".manifest",
  ".webmanifest",
]);

function readHeader(
  headers: TimelineHeaders | null | undefined,
  name: string,
): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const target = name.toLowerCase();

  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const raw = headers[key];
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) {
      const first = raw.find((v) => typeof v === "string");
      return typeof first === "string" ? first : undefined;
    }
    return undefined;
  }

  return undefined;
}

/**
 * The ONLY request headers the behavior pipeline is allowed to receive.
 *
 * This is an allowlist, never a denylist: `authorization`, `cookie`,
 * `set-cookie`, `proxy-authorization`, `proxy-authenticate`, API-key and
 * access-token headers — and every other header — are structurally unable to
 * reach the pipeline, the similarity profile or the Backend/AI payloads.
 *
 * The two entries are exactly what {@link isPageNavigationRequest} reads.
 */
export const BEHAVIOR_TIMELINE_SAFE_HEADERS: readonly string[] = [
  "accept",
  "sec-fetch-dest",
];

/**
 * Builds the safe header subset forwarded into the behavior pipeline.
 *
 * Keys are lowercased so downstream lookups are stable regardless of the
 * casing the client used. Values keep their original representation; unknown
 * headers are dropped rather than copied.
 */
export function buildTimelineSafeHeaders(
  headers: TimelineHeaders | null | undefined,
): TimelineHeaders {
  const safe: TimelineHeaders = {};
  if (!headers || typeof headers !== "object") return safe;

  for (const name of BEHAVIOR_TIMELINE_SAFE_HEADERS) {
    const value = readHeader(headers, name);
    if (typeof value === "string") {
      safe[name] = value;
    }
  }

  return safe;
}

/**
 * Normalizes an incoming request URL to the path only.
 *
 * Page-navigation detection is a path decision, so the query string carries no
 * information it can use — and query strings routinely carry tokens, session
 * identifiers and other secrets that must never be forwarded.
 */
export function buildTimelineSafePath(
  url: string | null | undefined,
): string {
  if (typeof url !== "string" || url === "") return "";

  const queryIndex = url.indexOf("?");
  const withoutQuery = queryIndex === -1 ? url : url.slice(0, queryIndex);

  const fragmentIndex = withoutQuery.indexOf("#");
  return fragmentIndex === -1 ? withoutQuery : withoutQuery.slice(0, fragmentIndex);
}

function hasStaticAssetExtension(pathname: string): boolean {
  const lastSlash = pathname.lastIndexOf("/");
  const filename = lastSlash === -1 ? pathname : pathname.slice(lastSlash + 1);
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return false;

  return STATIC_ASSET_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}

/**
 * Decides whether a request is an actual page navigation.
 *
 * Conservative by design: anything ambiguous is NOT recorded.
 *
 * Rules:
 *   - Only GET is eligible.
 *   - Gateway-owned `/_falvex/` paths are never recorded.
 *   - Known static-asset extensions are never recorded.
 *   - `Sec-Fetch-Dest` is authoritative when present: only `document` passes.
 *   - Without `Sec-Fetch-Dest`, `Accept` must advertise `text/html`.
 */
export function isPageNavigationRequest(input: PageNavigationInput): boolean {
  const method = typeof input.method === "string" ? input.method : "";
  if (method.toUpperCase() !== "GET") return false;

  const rawPath = typeof input.path === "string" ? input.path : "";
  const pathname = rawPath.split("?")[0] ?? "";
  if (pathname === "") return false;

  if (
    pathname === BEHAVIOR_TIMELINE_RESERVED_PREFIX.slice(0, -1) ||
    pathname.startsWith(BEHAVIOR_TIMELINE_RESERVED_PREFIX)
  ) {
    return false;
  }

  if (hasStaticAssetExtension(pathname)) return false;

  const fetchDest = readHeader(input.headers, "sec-fetch-dest");
  if (fetchDest !== undefined) {
    return fetchDest.trim().toLowerCase() === "document";
  }

  const accept = readHeader(input.headers, "accept");
  if (accept === undefined) return false;

  return accept.toLowerCase().includes("text/html");
}

// ======================================================
// 5. Redis Storage
// ======================================================

/**
 * Single atomic script: append, trim to the bound, and refresh the TTL.
 *
 * RPUSH preserves arrival order, which is chronological because the caller
 * stamps each entry with its own observation time.
 *
 * KEYS[1] = timeline key
 * ARGV[1] = timestamp (ms)
 * ARGV[2] = max entries
 * ARGV[3] = ttl seconds
 */
const TIMELINE_APPEND_LUA = `
local key = KEYS[1]
local maxEntries = tonumber(ARGV[2])
local ttlSeconds = tonumber(ARGV[3])

redis.call('RPUSH', key, ARGV[1])

local len = redis.call('LLEN', key)
if len > maxEntries then
  redis.call('LTRIM', key, len - maxEntries, -1)
end

redis.call('EXPIRE', key, ttlSeconds)
return 1
`;

function timelineKey(serverId: string, visitorId: string): string {
  return `${config.redis.keyPrefix}behavior:${serverId}:timeline:${visitorId}`;
}

// ======================================================
// 6. Public API
// ======================================================

/**
 * Records an eligible page request.
 *
 * Fire-and-forget by contract: it returns immediately, never awaits the
 * Redis write, never rejects, and can never delay or break the request.
 */
export function recordPageRequest(input: TimelineRecordInput): void {
  try {
    if (!isPageNavigationRequest(input)) return;

    if (typeof input.serverId !== "string" || input.serverId === "") return;
    if (typeof input.ip !== "string" || input.ip === "") return;

    const visitorId = resolveTimelineVisitorId({
      orgId: input.orgId,
      ip: input.ip,
      userAgent: input.userAgent,
      deviceFingerprint: input.deviceFingerprint,
      verifiedClearanceToken: input.verifiedClearanceToken,
    });
    if (visitorId === "") return;

    const timestamp = Number.isFinite(input.now as number)
      ? Math.floor(input.now as number)
      : Date.now();

    const redis = getRedis();
    void redis
      .eval(
        TIMELINE_APPEND_LUA,
        1,
        timelineKey(input.serverId, visitorId),
        String(timestamp),
        String(BEHAVIOR_TIMELINE_MAX_ENTRIES),
        String(BEHAVIOR_TIMELINE_TTL_SECONDS),
      )
      .catch(() => undefined);
  } catch {
    // Recording must never affect the request lifecycle.
  }
}

/**
 * Reads timestamps within the requested recent window.
 *
 * Returns an unavailable, empty snapshot when Redis cannot be reached.
 * Timestamps are never fabricated.
 */
export async function readRecentTimestamps(
  input: TimelineReadInput,
): Promise<TimelineSnapshot> {
  const windowMs =
    typeof input.windowMs === "number" &&
    Number.isFinite(input.windowMs) &&
    input.windowMs > 0
      ? input.windowMs
      : 0;

  const empty: TimelineSnapshot = {
    available: false,
    timestamps: [],
    windowMs,
  };

  if (windowMs === 0) return empty;
  if (typeof input.serverId !== "string" || input.serverId === "") return empty;
  if (typeof input.visitorId !== "string" || input.visitorId === "")
    return empty;

  try {
    const raw = await getRedis().lrange(
      timelineKey(input.serverId, input.visitorId),
      0,
      -1,
    );

    const now = Number.isFinite(input.now as number)
      ? (input.now as number)
      : Date.now();
    const cutoff = now - windowMs;

    const timestamps: number[] = [];
    for (const entry of raw) {
      const parsed = Number(entry);
      if (!Number.isFinite(parsed)) continue;
      if (parsed < cutoff) continue;
      timestamps.push(parsed);
    }

    return { available: true, timestamps, windowMs };
  } catch {
    return empty;
  }
}

/**
 * Calculates the interval between consecutive timestamps.
 *
 * Returns an empty array when fewer than two usable timestamps exist.
 * Intervals are never invented for missing data.
 */
export function calculateIntervals(
  timestamps: readonly number[] | null | undefined,
): number[] {
  if (!Array.isArray(timestamps) || timestamps.length < 2) return [];

  const intervals: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const previous = timestamps[i - 1];
    const current = timestamps[i];
    if (typeof previous !== "number" || typeof current !== "number") continue;
    if (!Number.isFinite(previous) || !Number.isFinite(current)) continue;
    intervals.push(current - previous);
  }

  return intervals;
}
