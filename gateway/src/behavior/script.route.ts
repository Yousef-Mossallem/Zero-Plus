// gateway/src/behavior/script.route.ts
// ==================================================================
// Zero Plus Gateway - Behavior Tracking Script Route (Step 50)
// ------------------------------------------------------------------
// Serves the customer-domain behavior tracking script and receives
// final behavior submissions.
//
// Security & Privacy:
//   - Tracking ID verified with crypto.timingSafeEqual (constant-time)
//   - Per-IP rate limiting (bounded memory, automatic expiration)
//   - Bypasses risk engine but NOT IP blocklist
//   - Configuration safely serialized without code injection
//   - Final submission returns 204 (no information disclosure)
//   - ETag changes when tracker asset or configuration changes
//   - No Set-Cookie
//   - No origin forwarding
// ==================================================================

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { resolveBehaviorSettings } from './settings.js';
import { runBehaviorPipeline } from './pipeline.js';
import { BEHAVIOR_COOKIE_NAME } from './contract.js';
import { checkBan } from '../detection/ban.manager.js';
import type { BehaviorPolicySettings } from '../types/index.js';

// ======================================================
// 1. Constants
// ======================================================

const SCRIPT_PATH_PREFIX = '/_zp/behavior/script/';
const SUBMIT_PATH = '/_zp/behavior/submit';

/**
 * هل المسار ده واحد من مسارات الـ behavior المسجَّلة فعلًا؟
 * يستخدمه app.ts عشان يردّ 404 محليًا على أي /_zp/ آخر بدون ما يوصل للـ origin.
 */
export function isRegisteredBehaviorRoute(
  method: string,
  pathname: string,
): boolean {
  const m = method.toUpperCase();
  if (pathname === SUBMIT_PATH) return m === 'POST';
  if (!pathname.startsWith(SCRIPT_PATH_PREFIX)) return false;
  if (pathname.length <= SCRIPT_PATH_PREFIX.length) return false;
  // لا يُسمح بـ segment إضافي أو فارغ
  const rest = pathname.slice(SCRIPT_PATH_PREFIX.length);
  return !rest.includes('/');
}

const MAX_TRACKING_ID_LENGTH = 64;
const TRACKER_ASSET_PATH = join(
  __dirname,
  '../../dist/public/tracking/tracker.min.js',
);
const DISABLE_ASSET_PATH = join(
  __dirname,
  '../../dist/public/tracking/disable.min.js',
);

/** Per-IP rate limit (script endpoint): 60 requests per minute */
const SCRIPT_RATE_LIMIT_PER_MINUTE = 60;
const SCRIPT_RATE_WINDOW_MS = 60_000;

/** Per-IP rate limit (submit endpoint): 100 submissions per minute */
const SUBMIT_RATE_LIMIT_PER_MINUTE = 100;
const SUBMIT_RATE_WINDOW_MS = 60_000;

/** Maximum final submission body size: 8 KiB (actual tracker payloads ~2-4 KiB) */
const MAX_SUBMIT_BODY_BYTES = 8 * 1024;

/** Short cache for script responses (config may change) */
const SCRIPT_CACHE_SECONDS = 60;

// ======================================================
// 2. Asset Loading
// ======================================================

let trackerAsset: string | null = null;
let disableAsset: string | null = null;

function loadTrackerAsset(): string {
  if (trackerAsset !== null) return trackerAsset;
  try {
    trackerAsset = readFileSync(TRACKER_ASSET_PATH, 'utf8');
    return trackerAsset;
  } catch (err) {
    throw new Error(
      `Failed to load behavior tracker asset: ${(err as Error).message}`,
    );
  }
}

function loadDisableAsset(): string {
  if (disableAsset !== null) return disableAsset;
  try {
    disableAsset = readFileSync(DISABLE_ASSET_PATH, 'utf8');
    return disableAsset;
  } catch {
    // Safe no-op fallback (never return an active tracker as fallback)
    disableAsset = `(function(){try{document.cookie='${BEHAVIOR_COOKIE_NAME}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/;SameSite=Lax'}catch(e){}})();`;
    return disableAsset;
  }
}

// ======================================================
// 3. Per-IP Rate Limiter
// ======================================================

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

class SimpleRateLimiter {
  private map = new Map<string, RateLimitEntry>();
  private lastCleanup = Date.now();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly maxEntries = 10_000,
    private readonly cleanupIntervalMs = 60_000,
  ) {}

  check(ip: string, now: number = Date.now()): boolean {
    this.maybeCleanup(now);

    let entry = this.map.get(ip);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      entry = { count: 1, windowStart: now };
      this.map.set(ip, entry);
      return true;
    }

    if (entry.count >= this.maxRequests) {
      return false;
    }

    entry.count++;
    return true;
  }

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanup < this.cleanupIntervalMs) return;
    this.lastCleanup = now;

    const expiredKeys: string[] = [];
    for (const [ip, entry] of this.map.entries()) {
      if (now - entry.windowStart >= this.windowMs) {
        expiredKeys.push(ip);
      }
    }

    for (const ip of expiredKeys) {
      this.map.delete(ip);
    }

    // Bound memory: if still too large, drop oldest entries
    if (this.map.size > this.maxEntries) {
      const toRemove = this.map.size - this.maxEntries;
      let removed = 0;
      for (const ip of this.map.keys()) {
        this.map.delete(ip);
        removed++;
        if (removed >= toRemove) break;
      }
    }
  }

  size(): number {
    return this.map.size;
  }
}

const scriptLimiter = new SimpleRateLimiter(
  SCRIPT_RATE_LIMIT_PER_MINUTE,
  SCRIPT_RATE_WINDOW_MS,
);
const submitLimiter = new SimpleRateLimiter(
  SUBMIT_RATE_LIMIT_PER_MINUTE,
  SUBMIT_RATE_WINDOW_MS,
);

// ======================================================
// 4. Server Resolution
// ======================================================

interface ServerInfo {
  id: string;
  organizationId: string;
  domain: string;
  trackingId: string;
  behaviorSettings: BehaviorPolicySettings | null;
}

/**
 * Resolves server from Host header using the existing server cache.
 * Returns null when server not found, tracking disabled, or no tracking ID.
 * Uses the actual persisted Server.trackingId from the database.
 */
async function resolveServerForTracking(
  host: string,
): Promise<ServerInfo | null> {
  try {
    const { resolveServerByHost } = await import(
      '../services/backend.client.js'
    );
    const server = await resolveServerByHost(host);

    if (!server) {
      return null;
    }

    // The persisted tracking ID must be present
    if (!server.trackingId || typeof server.trackingId !== 'string') {
      return null;
    }

    // Check if behavior tracking is enabled in policy
    const policy = (server as any).policy;
    const behaviorSettings = policy?.behaviorSettings ?? null;
    const resolved = resolveBehaviorSettings(behaviorSettings ?? undefined);

    if (!resolved.enabled) {
      return null;
    }

    return {
      id: server.id,
      organizationId: server.organizationId,
      domain: server.domain,
      trackingId: server.trackingId,
      behaviorSettings: behaviorSettings ?? null,
    };
  } catch {
    return null;
  }
}

// ======================================================
// 5. Timing-Safe Tracking ID Comparison
// ======================================================

/**
 * Compares candidate tracking ID with server tracking ID using
 * constant-time comparison (timing-safe).
 */
function verifyTrackingId(
  candidate: string | null | undefined,
  serverTrackingId: string,
): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  if (candidate.length === 0 || candidate.length > MAX_TRACKING_ID_LENGTH) {
    return false;
  }

  // timingSafeEqual requires equal-length buffers
  // Pad both to same length to avoid timing leak from length comparison
  const maxLen = Math.max(candidate.length, serverTrackingId.length);
  const paddedCandidate = candidate.padEnd(maxLen, '\0');
  const paddedServer = serverTrackingId.padEnd(maxLen, '\0');

  try {
    const candidateBuffer = Buffer.from(paddedCandidate, 'utf8');
    const serverBuffer = Buffer.from(paddedServer, 'utf8');
    return timingSafeEqual(candidateBuffer, serverBuffer);
  } catch {
    return false;
  }
}

// ======================================================
// 6. Configuration Serialization (Injection-Safe)
// ======================================================

/**
 * Safely serializes behavior configuration for injection into JavaScript.
 * Escapes characters that could break out of JS context.
 */
function serializeConfigForScript(config: Record<string, unknown>): string {
  // Use JSON.stringify then escape problematic characters
  let json = JSON.stringify(config);

  // Escape characters that have special meaning in JavaScript or HTML
  json = json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028') // Line separator
    .replace(/\u2029/g, '\\u2029'); // Paragraph separator

  return json;
}

function buildTrackingConfig(
  serverInfo: ServerInfo,
  submissionEndpoint: string,
): Record<string, unknown> {
  const resolved = resolveBehaviorSettings(
    serverInfo.behaviorSettings ?? undefined,
  );
  const settings = resolved.settings;

  return {
    enabled: true,
    enableBehaviorTracking: true,
    trackingId: serverInfo.trackingId,
    sampleRate: settings.behaviorSampleRate,
    behaviorSampleRate: settings.behaviorSampleRate,
    excludedPaths: settings.behaviorExcludedPaths,
    behaviorExcludedPaths: settings.behaviorExcludedPaths,
    collectMouse: settings.behaviorCollectMouse,
    behaviorCollectMouse: settings.behaviorCollectMouse,
    requireConsent: settings.behaviorRequireConsent,
    behaviorRequireConsent: settings.behaviorRequireConsent,
    useBeacon: settings.behaviorUseBeacon,
    behaviorUseBeacon: settings.behaviorUseBeacon,
    submissionEndpoint,
  };
}

function buildActiveScript(
  serverInfo: ServerInfo,
  trackerAsset: string,
): string {
  const config = buildTrackingConfig(serverInfo, SUBMIT_PATH);
  const serialized = serializeConfigForScript(config);

  // Inject configuration before the tracker script
  return `window.__ZP_BEHAVIOR_CONFIG__=${serialized};${trackerAsset}`;
}

// ======================================================
// 7. ETag Generation
// ======================================================

/**
 * Generates ETag that changes when:
 *  - Tracker asset content changes
 *  - Server configuration changes
 *  - Policy version changes
 */
function generateScriptETag(
  serverInfo: ServerInfo,
  trackerAsset: string,
): string {
  const config = buildTrackingConfig(serverInfo, SUBMIT_PATH);
  const configString = JSON.stringify(config);

  const hash = createHash('sha256');
  hash.update(trackerAsset);
  hash.update(configString);
  hash.update(serverInfo.trackingId);

  return `"${hash.digest('hex').slice(0, 16)}"`;
}

// ======================================================
// 8. Script Endpoint Handler
// ======================================================

async function handleScriptRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const trustedIp = (request as any).ctx?.signals?.ip ?? request.ip;

  // Resolve server from Host header (needed for orgId for ban check)
  const host = (request.headers.host ?? '').split(':')[0].toLowerCase();
  const serverInfo = await resolveServerForTracking(host);

  // IP blocklist check — applies to behavior routes too
  const orgId = serverInfo?.organizationId ?? 'unknown';
  try {
    const identity = (request as any).ctx?.identity ?? null;
    const ban = await checkBan({
      organizationId: orgId,
      ip: trustedIp,
      deviceFingerprint: null,
      deviceId: identity?.deviceDigest ?? null,
      sessionId: identity?.sessionDigest ?? null,
    });
    if (ban.banned) {
      reply.status(403);
      reply.header('Content-Type', 'application/json');
      reply.send(JSON.stringify({ error: 'Access Denied' }));
      return;
    }
  } catch {
    // Ban check failure is fail-open (don't block legitimate traffic)
  }

  // Per-IP rate limit
  if (!scriptLimiter.check(trustedIp)) {
    reply.status(200);
    reply.header('Content-Type', 'application/javascript; charset=utf-8');
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.send(loadDisableAsset());
    return;
  }

  // Extract tracking ID from URL path
  const url = request.url;
  const pathMatch = url.match(/\/_zp\/behavior\/script\/([^/?#]+)/);
  const candidateTrackingId = pathMatch?.[1] ?? null;

  // Disabled/invalid case: return disable script (200 OK, valid JS)
  if (
    !serverInfo ||
    !verifyTrackingId(candidateTrackingId, serverInfo.trackingId)
  ) {
    reply.status(200);
    reply.header('Content-Type', 'application/javascript; charset=utf-8');
    reply.header(
      'Cache-Control',
      `public, max-age=${SCRIPT_CACHE_SECONDS}, must-revalidate`,
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.send(loadDisableAsset());
    return;
  }

  // Active tracking case: return configured tracker
  const trackerAsset = loadTrackerAsset();
  const activeScript = buildActiveScript(serverInfo, trackerAsset);
  const etag = generateScriptETag(serverInfo, trackerAsset);

  // Handle conditional requests
  const ifNoneMatch = request.headers['if-none-match'];
  if (ifNoneMatch === etag) {
    reply.status(304);
    reply.header('ETag', etag);
    reply.header('Cache-Control', `public, max-age=${SCRIPT_CACHE_SECONDS}`);
    reply.send();
    return;
  }

  reply.status(200);
  reply.header('Content-Type', 'application/javascript; charset=utf-8');
  reply.header('ETag', etag);
  reply.header('Cache-Control', `public, max-age=${SCRIPT_CACHE_SECONDS}`);
  reply.header('X-Content-Type-Options', 'nosniff');

  // Handle HEAD request
  if (request.method === 'HEAD') {
    reply.send();
  } else {
    reply.send(activeScript);
  }
}

// ======================================================
// 9. Final Submission Endpoint Handler
// ======================================================

async function handleSubmitRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  // Always return 204 No Content (no information disclosure)
  const respond204 = () => {
    reply.status(204);
    reply.header('Content-Length', '0');
    reply.send();
  };

  const trustedIp = (request as any).ctx?.signals?.ip ?? request.ip;

  // Resolve server from Host header (needed for orgId for ban check)
  const host = (request.headers.host ?? '').split(':')[0].toLowerCase();
  const serverInfo = await resolveServerForTracking(host);

  // IP blocklist check — applies to behavior routes too
  const orgId = serverInfo?.organizationId ?? 'unknown';
  try {
    const identity = (request as any).ctx?.identity ?? null;
    const ban = await checkBan({
      organizationId: orgId,
      ip: trustedIp,
      deviceFingerprint: null,
      deviceId: identity?.deviceDigest ?? null,
      sessionId: identity?.sessionDigest ?? null,
    });
    if (ban.banned) {
      reply.status(403);
      reply.header('Content-Type', 'application/json');
      reply.send(JSON.stringify({ error: 'Access Denied' }));
      return;
    }
  } catch {
    // Ban check failure is fail-open (don't block legitimate traffic)
  }

  // Per-IP rate limit
  if (!submitLimiter.check(trustedIp)) {
    respond204();
    return;
  }

  if (!serverInfo) {
    respond204();
    return;
  }

  // Check content type (must be text/plain to avoid CORS preflight)
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('text/plain')) {
    respond204();
    return;
  }

  // Read body (already limited by body size limit configuration)
  let rawPayload: string | null = null;
  try {
    if (typeof request.body === 'string') {
      rawPayload = request.body;
    } else if (Buffer.isBuffer(request.body)) {
      rawPayload = request.body.toString('utf8');
    } else {
      respond204();
      return;
    }

    // Enforce strict size limit
    if (Buffer.byteLength(rawPayload, 'utf8') > MAX_SUBMIT_BODY_BYTES) {
      respond204();
      return;
    }
  } catch {
    respond204();
    return;
  }

  // Run behavior pipeline
  try {
    const resolved = resolveBehaviorSettings(
      serverInfo.behaviorSettings ?? undefined,
    );

    await runBehaviorPipeline({
      serverId: serverInfo.id,
      orgId: serverInfo.organizationId,
      rawPayload,
      cookieHeader: request.headers.cookie ?? null,
      requestHeaders: request.headers as Record<
        string,
        string | string[] | undefined
      >,
      requestMethod: request.method,
      requestPath: request.url,
      trustedIp,
      userAgent:
        typeof request.headers['user-agent'] === 'string'
          ? request.headers['user-agent']
          : null,
      deviceCategory: null,
      decision: 'ALLOW',
      settings: resolved.settings,
    });
  } catch {
    // Pipeline errors never leak through HTTP response
  }

  respond204();
}

// ======================================================
// 10. Route Registration
// ======================================================

export async function registerBehaviorScriptRoutes(
  fastify: FastifyInstance,
): Promise<void> {
  // Preload assets at startup
  try {
    loadTrackerAsset();
    loadDisableAsset();
  } catch (err) {
    fastify.log.error(
      { err },
      'Failed to load behavior tracking assets - routes will return disable script',
    );
  }

  // Script endpoint: GET/HEAD /_zp/behavior/script/{trackingId}
  fastify.route({
    method: ['GET', 'HEAD'],
    url: `${SCRIPT_PATH_PREFIX}:trackingId`,
    handler: handleScriptRequest,
    config: {
      // Skip risk engine but NOT blocklist
      skipRiskEngine: true,
    },
  });

  // Final submission endpoint: POST /_zp/behavior/submit
  fastify.route({
    method: 'POST',
    url: SUBMIT_PATH,
    handler: handleSubmitRequest,
    config: {
      // Skip risk engine but NOT blocklist
      skipRiskEngine: true,
      rawBody: true, // Need raw body for text/plain
    },
    bodyLimit: MAX_SUBMIT_BODY_BYTES,
  });

  fastify.log.info('Behavior tracking script routes registered');
}
