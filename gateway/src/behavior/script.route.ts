// gateway/src/behavior/script.route.ts
// ==================================================================
// FALVEX Gateway - Behavior Tracking Script Route (Step 50)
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

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.js";
import { resolveBehaviorSettings } from "./settings.js";
import {
  runBehaviorPipeline,
  commitPipelineSimilarityWithContext,
  submitPipelineAnalyticsWithContext,
  type BehaviorPipelineInput,
} from "./pipeline.js";
import {
  buildTimelineSafeHeaders,
  buildTimelineSafePath,
} from "./timeline.js";
import { BEHAVIOR_COOKIE_NAME } from "./contract.js";
import { checkBan } from "../detection/ban.manager.js";
import type { BehaviorPolicySettings } from "../types/index.js";

// ======================================================
// 1. Constants
// ======================================================

const SCRIPT_PATH_PREFIX = "/_falvex/behavior/script/";
const SUBMIT_PATH = "/_falvex/behavior/submit";

/**
 * هل المسار ده واحد من مسارات الـ behavior المسجَّلة فعلًا؟
 * يستخدمه app.ts عشان يردّ 404 محليًا على أي /_falvex/ آخر بدون ما يوصل للـ origin.
 */
export function isRegisteredBehaviorRoute(
  method: string,
  pathname: string,
): boolean {
  const m = method.toUpperCase();
  if (pathname === SUBMIT_PATH) return m === "POST";
  if (!pathname.startsWith(SCRIPT_PATH_PREFIX)) return false;
  if (pathname.length <= SCRIPT_PATH_PREFIX.length) return false;
  // لا يُسمح بـ segment إضافي أو فارغ
  const rest = pathname.slice(SCRIPT_PATH_PREFIX.length);
  return !rest.includes("/");
}

const MAX_TRACKING_ID_LENGTH = 64;
const TRACKER_ASSET_PATH = join(
  __dirname,
  "../../dist/public/tracking/tracker.min.js",
);
const DISABLE_ASSET_PATH = join(
  __dirname,
  "../../dist/public/tracking/disable.min.js",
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
    trackerAsset = readFileSync(TRACKER_ASSET_PATH, "utf8");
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
    disableAsset = readFileSync(DISABLE_ASSET_PATH, "utf8");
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
    const { resolvePolicyByHost } =
      await import("../services/backend.client.js");
    const resolvedData = await resolvePolicyByHost(host);
    const server = resolvedData?.server;
    const policy = resolvedData?.policy as unknown as
      | Record<string, unknown>
      | undefined;

    if (!server) {
      return null;
    }

    // The persisted tracking ID must be present
    if (!server.trackingId || typeof server.trackingId !== "string") {
      return null;
    }

    // Backend /internal/gateway/policies/resolve returns flat behavior policy fields
    const behaviorSettings =
      (policy?.behaviorSettings as BehaviorPolicySettings | undefined) ??
      (policy as unknown as BehaviorPolicySettings | undefined) ??
      null;
    const resolved = resolveBehaviorSettings(behaviorSettings ?? undefined);

    if (!resolved.enabled) {
      return null;
    }

    return {
      id: server.id,
      organizationId: resolvedData.organizationId,
      domain: server.domain,
      trackingId: server.trackingId,
      behaviorSettings: resolved.settings as BehaviorPolicySettings,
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
  if (!candidate || typeof candidate !== "string") return false;
  if (candidate.length === 0 || candidate.length > MAX_TRACKING_ID_LENGTH) {
    return false;
  }

  // timingSafeEqual requires equal-length buffers
  // Pad both to same length to avoid timing leak from length comparison
  const maxLen = Math.max(candidate.length, serverTrackingId.length);
  const paddedCandidate = candidate.padEnd(maxLen, "\0");
  const paddedServer = serverTrackingId.padEnd(maxLen, "\0");

  try {
    const candidateBuffer = Buffer.from(paddedCandidate, "utf8");
    const serverBuffer = Buffer.from(paddedServer, "utf8");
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
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028") // Line separator
    .replace(/\u2029/g, "\\u2029"); // Paragraph separator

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
  return `window.__FALVEX_BEHAVIOR_CONFIG__=${serialized};${trackerAsset}`;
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

  const hash = createHash("sha256");
  hash.update(trackerAsset);
  hash.update(configString);
  hash.update(serverInfo.trackingId);

  return `"${hash.digest("hex").slice(0, 16)}"`;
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
  const host = (request.headers.host ?? "").split(":")[0].toLowerCase();
  const serverInfo = await resolveServerForTracking(host);

  // IP blocklist check — applies to behavior routes too
  const orgId = serverInfo?.organizationId ?? "unknown";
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
      reply.header("Content-Type", "application/json");
      reply.send(JSON.stringify({ error: "Access Denied" }));
      return;
    }
  } catch {
    // Ban check failure is fail-open (don't block legitimate traffic)
  }

  // Per-IP rate limit
  if (!scriptLimiter.check(trustedIp)) {
    reply.status(200);
    reply.header("Content-Type", "application/javascript; charset=utf-8");
    reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.send(loadDisableAsset());
    return;
  }

  // Extract tracking ID from URL path
  const url = request.url;
  const pathMatch = url.match(/\/_falvex\/behavior\/script\/([^/?#]+)/);
  const candidateTrackingId = pathMatch?.[1] ?? null;

  // Disabled/invalid case: return disable script (200 OK, valid JS)
  //
  // `config.tracking.operational` is the same global kill switch the
  // proxied path (ensureBehaviorAnalysis) and the submit endpoint gate on.
  // Without it here the Gateway would still hand out an ACTIVE tracker while
  // the Behavior module is disabled (BEHAVIOR_TRACKING_ENABLED=false, or the
  // tracking secret missing / shorter than the enforced minimum), which
  // contradicts the fail-closed intent documented in config.ts and the
  // cookie deletion already applied in the app.ts onSend hook.
  if (
    !config.tracking.operational ||
    !serverInfo ||
    !verifyTrackingId(candidateTrackingId, serverInfo.trackingId)
  ) {
    reply.status(200);
    reply.header("Content-Type", "application/javascript; charset=utf-8");
    reply.header(
      "Cache-Control",
      `public, max-age=${SCRIPT_CACHE_SECONDS}, must-revalidate`,
    );
    reply.header("X-Content-Type-Options", "nosniff");
    reply.send(loadDisableAsset());
    return;
  }

  // Active tracking case: return configured tracker
  const trackerAsset = loadTrackerAsset();
  const activeScript = buildActiveScript(serverInfo, trackerAsset);
  const etag = generateScriptETag(serverInfo, trackerAsset);

  // Handle conditional requests
  const ifNoneMatch = request.headers["if-none-match"];
  if (ifNoneMatch === etag) {
    reply.status(304);
    reply.header("ETag", etag);
    reply.header("Cache-Control", `public, max-age=${SCRIPT_CACHE_SECONDS}`);
    reply.send();
    return;
  }

  reply.status(200);
  reply.header("Content-Type", "application/javascript; charset=utf-8");
  reply.header("ETag", etag);
  reply.header("Cache-Control", `public, max-age=${SCRIPT_CACHE_SECONDS}`);
  reply.header("X-Content-Type-Options", "nosniff");

  // Handle HEAD request
  if (request.method === "HEAD") {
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
    reply.header("Content-Length", "0");
    reply.send();
  };

  const trustedIp = (request as any).ctx?.signals?.ip ?? request.ip;

  // Global kill switch. The proxied request path gates on this in
  // ensureBehaviorAnalysis (app.ts), which returns immediately when tracking
  // is not operational. This explicit ingestion endpoint must gate on exactly
  // the same condition, otherwise batches would still be decoded, committed
  // and aggregated into Redis while BEHAVIOR_TRACKING_ENABLED=false or while
  // BEHAVIOR_TRACKING_SECRET is missing / shorter than the enforced minimum.
  if (!config.tracking.operational) {
    respond204();
    return;
  }

  // Resolve server from Host header (needed for orgId for ban check)
  const host = (request.headers.host ?? "").split(":")[0].toLowerCase();
  const serverInfo = await resolveServerForTracking(host);

  // IP blocklist check — applies to behavior routes too
  const orgId = serverInfo?.organizationId ?? "unknown";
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
      reply.header("Content-Type", "application/json");
      reply.send(JSON.stringify({ error: "Access Denied" }));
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
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("text/plain")) {
    respond204();
    return;
  }

  // Read body (already limited by body size limit configuration)
  let rawPayload: string | null = null;
  try {
    if (typeof request.body === "string") {
      rawPayload = request.body;
    } else if (Buffer.isBuffer(request.body)) {
      rawPayload = request.body.toString("utf8");
    } else {
      respond204();
      return;
    }

    // Enforce strict size limit
    if (Buffer.byteLength(rawPayload, "utf8") > MAX_SUBMIT_BODY_BYTES) {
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

    const pipelineInput: BehaviorPipelineInput = {
      serverId: serverInfo.id,
      orgId: serverInfo.organizationId,
      rawPayload,
      // Purpose-limited decode input, consumed only by the local cookie
      // decoder. It is never forwarded as a request header.
      cookieHeader: request.headers.cookie ?? null,
      // Allowlisted, non-secret headers only — never the raw header bag.
      requestHeaders: buildTimelineSafeHeaders(request.headers),
      requestMethod: request.method,
      // Path only: query strings can carry tokens and are never needed here.
      requestPath: buildTimelineSafePath(request.url),
      trustedIp,
      userAgent:
        typeof request.headers["user-agent"] === "string"
          ? request.headers["user-agent"]
          : null,
      deviceCategory: null,
      decision: "ALLOW",
      settings: resolved.settings,
    };

    const outcome = await runBehaviorPipeline(pipelineInput);

    // ---- Post-decision: similarity commit + analytics submission ----
    // This endpoint is an explicit ingestion path, so it MUST run the same
    // post-decision operations the proxied request path runs in app.ts.
    // Without them a batch submitted here was decoded, validated and then
    // silently discarded before it ever reached Redis or the Backend.
    //
    // Deduplication across transports is already guaranteed by the
    // aggregator: the dedup key is derived from (serverId, visitorId, seq),
    // none of which depend on how the batch arrived, so a batch delivered by
    // both cookie and beacon is aggregated exactly once.
    //
    // Awaited (not fire-and-forget) so the 204 is only sent after the batch
    // has been durably accepted downstream.
    if (outcome.outcome === "valid") {
      try {
        await commitPipelineSimilarityWithContext(pipelineInput, outcome);
      } catch {
        /* fail-open: must never break the response */
      }

      try {
        const behaviorScore =
          outcome.signals?.score != null &&
          Number.isFinite(outcome.signals.score)
            ? outcome.signals.score
            : null;

        await submitPipelineAnalyticsWithContext(
          pipelineInput,
          {
            serverId: serverInfo.id,
            settings: resolved.settings,
            decision: "ALLOW",
            behaviorScore,
            decisiveExclusion: false,
            simulation: false,
          },
          outcome,
        );
      } catch {
        /* fail-open: must never break the response */
      }
    }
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
      "Failed to load behavior tracking assets - routes will return disable script",
    );
  }

  // Script endpoint: GET/HEAD /_falvex/behavior/script/{trackingId}
  fastify.route({
    method: ["GET", "HEAD"],
    url: `${SCRIPT_PATH_PREFIX}:trackingId`,
    handler: handleScriptRequest,
    config: {
      // Skip risk engine but NOT blocklist
      skipRiskEngine: true,
    },
  });

  // Final submission endpoint: POST /_falvex/behavior/submit
  fastify.route({
    method: "POST",
    url: SUBMIT_PATH,
    handler: handleSubmitRequest,
    config: {
      // Skip risk engine but NOT blocklist
      skipRiskEngine: true,
      rawBody: true, // Need raw body for text/plain
    },
    bodyLimit: MAX_SUBMIT_BODY_BYTES,
  });

  fastify.log.info("Behavior tracking script routes registered");
}
