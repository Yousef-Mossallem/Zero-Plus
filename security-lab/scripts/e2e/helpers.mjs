// security-lab/scripts/e2e/helpers.mjs
// ==================================================================
// Shared helpers for the authoritative FALVEX E2E runner and focused
// lab scripts: HTTP clients, gateway benchmark matching, policy propagation
// confirmation, browser instrumentation, ledger/accounting primitives,
// scoped cleanup and read-only DB evidence.
//
// No helper logs or persists raw cookies, JWTs, database URLs or secrets.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFileSync, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { URL } from "node:url";
import { LAB_ROOT, LAB_DIR } from "./env.mjs";

export const REAL_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const nowIso = () => new Date().toISOString();
export const sha256Hex = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
export const digestPrefix = (value, len = 12) => (value ? sha256Hex(value).slice(0, len) : null);

export function percentileStats(values) {
  const nums = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!nums.length) {
    return { count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  }
  const pct = (p) => {
    const idx = (p / 100) * (nums.length - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    return lo === hi ? nums[lo] : nums[lo] + (nums[hi] - nums[lo]) * (idx - lo);
  };
  const r = (n) => Math.round(n * 100) / 100;
  return {
    count: nums.length,
    min: r(nums[0]),
    max: r(nums[nums.length - 1]),
    mean: r(nums.reduce((a, b) => a + b, 0) / nums.length),
    p50: r(pct(50)),
    p95: r(pct(95)),
    p99: r(pct(99)),
  };
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeJsonFile(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

export function readJsonIfExists(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writePrivateState(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), { mode: 0o600 });
}

export function readState(filePath) {
  return readJsonIfExists(filePath, null);
}

export function truncate(text, max = 160) {
  if (typeof text !== "string") return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// ------------------------------------------------------------------
// HTTP layer
// ------------------------------------------------------------------

export function createHttp(defaultTimeoutMs = 15_000) {
  async function fetchJson(url, opts = {}) {
    const t0 = performance.now();
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init = {
        method: opts.method || "GET",
        headers: { ...(opts.headers || {}) },
        signal: controller.signal,
      };
      if (opts.body !== undefined) {
        if (typeof opts.body === "string") {
          init.body = opts.body;
        } else {
          init.body = JSON.stringify(opts.body);
          if (!Object.keys(init.headers).some((h) => h.toLowerCase() === "content-type")) {
            init.headers["Content-Type"] = "application/json";
          }
        }
      }
      const res = await fetch(url, init);
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return {
        ok: res.ok,
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        json,
        text,
        ms: Math.round((performance.now() - t0) * 100) / 100,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        headers: {},
        json: null,
        text: "",
        ms: Math.round((performance.now() - t0) * 100) / 100,
        error: err?.name === "AbortError" ? `timeout after ${timeoutMs}ms` : String(err?.message || err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Raw HTTP/HTTPS request (used for Node-side lab clients that need explicit
   * Host/SNI control and optional untrusted lab TLS certificate).
   */
  function rawRequest(urlString, opts = {}) {
    const t0 = performance.now();
    return new Promise((resolve) => {
      let url;
      try {
        url = new URL(urlString);
      } catch (err) {
        resolve({ ok: false, status: 0, headers: {}, setCookies: [], bodyText: "", ms: 0, error: `bad url: ${err.message}` });
        return;
      }
      const isHttps = url.protocol === "https:";
      const headers = { ...(opts.headers || {}) };
      if (opts.hostHeader) headers.Host = opts.hostHeader;
      const hostHeader = headers.Host || headers.host || url.host;
      const servername = opts.servername || String(hostHeader).split(":")[0];
      let body = opts.body;
      if (body !== undefined && typeof body !== "string") body = JSON.stringify(body);
      if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-length")) {
        headers["Content-Length"] = Buffer.byteLength(body);
      }
      if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      const options = {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: opts.method || "GET",
        headers,
        timeout: opts.timeoutMs ?? defaultTimeoutMs,
      };
      if (isHttps) {
        options.rejectUnauthorized = opts.rejectUnauthorized ?? false; // local lab certificate only
        options.servername = servername;
      }
      const lib = isHttps ? https : http;
      const req = lib.request(options, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          const setCookies = Array.isArray(res.headers["set-cookie"]) ? res.headers["set-cookie"] : [];
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode || 0,
            headers: res.headers,
            setCookies,
            bodyText,
            ms: Math.round((performance.now() - t0) * 100) / 100,
            error: null,
          });
        });
      });
      req.on("timeout", () => {
        req.destroy(new Error(`timeout after ${options.timeout}ms`));
      });
      req.on("error", (err) => {
        resolve({
          ok: false,
          status: 0,
          headers: {},
          setCookies: [],
          bodyText: "",
          ms: Math.round((performance.now() - t0) * 100) / 100,
          error: String(err?.message || err),
        });
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  return { fetchJson, rawRequest };
}

/** Safe response classification — never returns raw body or tokens. */
export function classifyResponseBody(res) {
  const text = typeof res?.bodyText === "string" ? res.bodyText : typeof res?.text === "string" ? res.text : "";
  const headers = res?.headers || {};
  const contentType = String(headers["content-type"] || "");
  const lower = text.toLowerCase();
  const isOriginContent =
    text.includes("Cloud Router Pro") ||
    text.includes("FALVEX Lab Store") ||
    text.includes('"ok":true') ||
    text.includes('"status":"ok"') ||
    String(headers["x-lab-origin"] || "").includes("falvex-fake-origin");
  const looksLikeChallenge =
    (contentType.includes("text/html") || lower.includes("<html")) &&
    (lower.includes("falvex/challenge") ||
      lower.includes("falvex_jspass") ||
      lower.includes("javascript challenge") ||
      lower.includes("advanced fingerprint"));
  const gatewayErrorBody = text.includes('"success":false');
  return {
    contentType,
    bodyLength: text.length,
    isOriginContent,
    looksLikeChallenge,
    gatewayErrorBody,
    hasLabOriginHeader: Boolean(headers["x-lab-origin"]),
    hasCorrelationHeader: Boolean(headers["x-falvex-correlation-id"]),
  };
}

export function isOriginServed(res) {
  const c = classifyResponseBody(res);
  return c.isOriginContent || c.hasLabOriginHeader;
}

// ------------------------------------------------------------------
// Service clients
// ------------------------------------------------------------------

function unwrapData(json) {
  if (!json || typeof json !== "object") return null;
  if (json.data && typeof json.data === "object") return json.data;
  return json;
}

export function createGatewayClient(config, secrets, http) {
  const keyHeaders = () => (secrets.gatewayKey ? { "X-Gateway-Key": secrets.gatewayKey } : {});
  const base = config.gatewayUrl;

  async function health() {
    const r = await http.fetchJson(`${base}/health`);
    return {
      reachable: r.status > 0,
      ok: r.ok,
      status: r.status,
      ms: r.ms,
      body: r.json,
      error: r.error,
      service: r.json?.service ?? null,
      redis: r.json?.redis ?? null,
      gateway: r.json?.gateway ?? null,
      behavior: r.json?.behavior ?? null,
      policyCacheSize: r.json?.policyCacheSize ?? null,
    };
  }

  async function ready() {
    const r = await http.fetchJson(`${base}/ready`);
    return { ok: r.ok && r.json?.ready === true, status: r.status, body: r.json, error: r.error };
  }

  async function internalStatus() {
    const r = await http.fetchJson(`${base}/internal/status`, { headers: keyHeaders() });
    return { ok: r.ok, status: r.status, data: unwrapData(r.json), error: r.error };
  }

  async function benchmarkEnabled() {
    const r = await http.fetchJson(`${base}/internal/benchmark/records?limit=1`, { headers: keyHeaders() });
    return { ok: r.ok, status: r.status, enabled: r.json?.enabled === true, error: r.error };
  }

  async function resetBenchmark() {
    const r = await http.fetchJson(`${base}/internal/benchmark/reset`, {
      method: "POST",
      headers: keyHeaders(),
    });
    return { ok: r.ok, status: r.status, cleared: r.json?.cleared ?? null, error: r.error };
  }

  async function getBenchmarkRecords(limit = 5000) {
    const r = await http.fetchJson(`${base}/internal/benchmark/records?limit=${limit}`, {
      headers: keyHeaders(),
    });
    return {
      ok: r.ok,
      status: r.status,
      enabled: r.json?.enabled === true,
      records: Array.isArray(r.json?.data) ? r.json.data : [],
      error: r.error,
    };
  }

  return { health, ready, internalStatus, benchmarkEnabled, resetBenchmark, getBenchmarkRecords };
}

export function createBackendClient(config, authToken, secrets, http) {
  const base = config.backendUrl;
  const authHeaders = () => ({
    "Content-Type": "application/json",
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  });

  async function health() {
    const r = await http.fetchJson(`${base}/health`);
    return { reachable: r.status > 0, ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function getPolicy() {
    const r = await http.fetchJson(`${base}/policies/me`, { headers: authHeaders() });
    return { ok: r.ok, status: r.status, policy: unwrapData(r.json), error: r.error, raw: r.json };
  }

  async function patchPolicy(patch) {
    const r = await http.fetchJson(`${base}/policies/me`, {
      method: "PATCH",
      headers: authHeaders(),
      body: patch,
    });
    return { ok: r.ok, status: r.status, policy: unwrapData(r.json), error: r.error, raw: r.json };
  }

  async function resolvePolicy(host = config.serverDomain) {
    const headers = secrets.gatewayKey ? { "X-Gateway-Key": secrets.gatewayKey } : {};
    const r = await http.fetchJson(
      `${base}/internal/gateway/policies/resolve?host=${encodeURIComponent(host)}`,
      { headers },
    );
    const data = unwrapData(r.json);
    return {
      ok: r.ok,
      status: r.status,
      data,
      organizationId: data?.organizationId ?? null,
      server: data?.server ?? null,
      policy: data?.policy ?? null,
      policyVersion: data?.policyVersion ?? null,
      error: r.error,
      raw: r.json,
    };
  }

  async function getBehaviorModel() {
    const r = await http.fetchJson(`${base}/organizations/me/behavior-model`, { headers: authHeaders() });
    return { ok: r.ok, status: r.status, data: unwrapData(r.json), error: r.error };
  }

  async function trainBehaviorModel() {
    const r = await http.fetchJson(`${base}/organizations/me/behavior-model/train`, {
      method: "POST",
      headers: authHeaders(),
      body: {},
    });
    return { ok: r.ok, status: r.status, data: unwrapData(r.json), error: r.error };
  }

  return { health, getPolicy, patchPolicy, resolvePolicy, getBehaviorModel, trainBehaviorModel };
}

export function createAiClient(config, secrets, http) {
  const base = config.aiUrl;
  const adminHeaders = () => ({
    "Content-Type": "application/json",
    ...(secrets.aiAdminKey ? { "X-Admin-Key": secrets.aiAdminKey } : {}),
  });

  async function health() {
    const r = await http.fetchJson(`${base}/health`);
    return { reachable: r.status > 0, ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function ready() {
    const r = await http.fetchJson(`${base}/ready`);
    const readyFlag = r.json?.ready === true || r.json?.status === "ready" || r.json?.startup_complete === true;
    return { ok: r.ok && readyFlag, status: r.status, body: r.json, error: r.error };
  }

  async function provisionStatus(orgId) {
    const r = await http.fetchJson(`${base}/admin/provision/${orgId}/status`, { headers: adminHeaders() });
    return { ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function triggerProvision(orgId, size) {
    const r = await http.fetchJson(`${base}/admin/provision`, {
      method: "POST",
      headers: adminHeaders(),
      body: { org_id: orgId, size },
    });
    return { ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function behaviorStatus(orgId) {
    const r = await http.fetchJson(`${base}/admin/behavior/${orgId}/status`, { headers: adminHeaders() });
    return { ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function setBehaviorRollout(orgId, mode) {
    const r = await http.fetchJson(`${base}/admin/behavior/${orgId}/rollout`, {
      method: "POST",
      headers: adminHeaders(),
      body: { mode },
    });
    return { ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  async function trainBehavior(orgId) {
    const r = await http.fetchJson(`${base}/admin/behavior/${orgId}/train`, {
      method: "POST",
      headers: adminHeaders(),
    });
    return { ok: r.ok, status: r.status, body: r.json, error: r.error };
  }

  return { health, ready, provisionStatus, triggerProvision, behaviorStatus, setBehaviorRollout, trainBehavior };
}

// ------------------------------------------------------------------
// Policy propagation confirmation (bounded polling + gateway cache TTL)
// ------------------------------------------------------------------

function policyValuesMatch(policy, patch, keys) {
  if (!policy) return false;
  return keys.every((k) => policy[k] === patch[k]);
}

/**
 * PATCH /policies/me, then confirm the effective policy through the supported
 * observable contract:
 *   1. GET /internal/gateway/policies/resolve?host=... -> policyVersion + policy
 *      (bounded polling until the expected values + version are observable)
 *   2. Wait out the Gateway's documented per-host policy cache TTL
 *      (GATEWAY_POLICY_CACHE_TTL_MS, default 10000ms from gateway/src/app.ts)
 *      so the Gateway's next resolve observes the confirmed version.
 * No arbitrary fixed sleep is used: the only wait is derived from the
 * Gateway cache contract and bounded by E2E_POLICY_PROPAGATION_TIMEOUT_MS.
 */
export async function patchPolicyAndConfirm({ backend, gateway, config, patch, label, expectedKeys, log, host: hostOverride }) {
  const startedAt = Date.now();
  const deadline = startedAt + config.policyPropagationTimeoutMs;
  const host = hostOverride || config.serverDomain;
  const keys = expectedKeys || Object.keys(patch);
  const say = (msg) => {
    if (typeof log === "function") log(`[policy] ${label || "update"}: ${msg}`);
  };

  const before = await backend.resolvePolicy(host);
  if (!before.ok || !before.policy) {
    return {
      confirmed: false,
      reason: "POLICY_RESOLVE_UNAVAILABLE_BEFORE_PATCH",
      label: label || null,
      patch,
      httpStatus: before.status,
      error: before.error || before.raw?.message || null,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const beforeVersion = before.policyVersion;
  if (policyValuesMatch(before.policy, patch, keys)) {
    say("already effective before PATCH (no propagation wait needed)");
    return {
      confirmed: true,
      alreadyEffective: true,
      label: label || null,
      patch,
      policyVersionBefore: beforeVersion,
      policyVersionAfter: beforeVersion,
      backendPollAttempts: 0,
      backendElapsedMs: Date.now() - startedAt,
      gatewayCacheTtlMs: config.gatewayPolicyCacheTtlMs,
      gatewayCacheWaitMs: 0,
      totalElapsedMs: Date.now() - startedAt,
      observed: Object.fromEntries(keys.map((k) => [k, before.policy[k]])),
      gatewayHealthy: null,
    };
  }

  const patched = await backend.patchPolicy(patch);
  if (!patched.ok) {
    return {
      confirmed: false,
      reason: "PATCH_FAILED",
      label: label || null,
      patch,
      httpStatus: patched.status,
      error: patched.error || patched.raw?.message || null,
      elapsedMs: Date.now() - startedAt,
    };
  }
  say(`PATCH accepted (${patched.status}); polling policy resolve for version/values`);

  let attempts = 0;
  let lastResolve = null;
  let backendConfirmed = false;
  let confirmedVersion = null;
  while (Date.now() < deadline) {
    attempts += 1;
    lastResolve = await backend.resolvePolicy(host);
    if (lastResolve.ok && lastResolve.policy) {
      const versionChanged = lastResolve.policyVersion !== beforeVersion;
      const valuesMatch = policyValuesMatch(lastResolve.policy, patch, keys);
      if (valuesMatch && (versionChanged || lastResolve.policyVersion === beforeVersion)) {
        backendConfirmed = true;
        confirmedVersion = lastResolve.policyVersion;
        break;
      }
    }
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
  }

  if (!backendConfirmed) {
    return {
      confirmed: false,
      reason: "POLICY_PROPAGATION_TIMEOUT",
      label: label || null,
      patch,
      policyVersionBefore: beforeVersion,
      policyVersionAfter: lastResolve?.policyVersion ?? null,
      backendPollAttempts: attempts,
      backendElapsedMs: Date.now() - startedAt,
      lastObserved: lastResolve?.policy ? Object.fromEntries(keys.map((k) => [k, lastResolve.policy[k]])) : null,
      error: lastResolve?.error || lastResolve?.raw?.message || null,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const ttl = config.gatewayPolicyCacheTtlMs;
  const remaining = deadline - Date.now();
  if (ttl > 0 && remaining < ttl + 250) {
    return {
      confirmed: false,
      reason: "GATEWAY_CACHE_TTL_EXCEEDS_PROPAGATION_TIMEOUT",
      label: label || null,
      patch,
      policyVersionBefore: beforeVersion,
      policyVersionAfter: confirmedVersion,
      backendPollAttempts: attempts,
      backendElapsedMs: Date.now() - startedAt,
      gatewayCacheTtlMs: ttl,
      remainingMs: remaining,
      error: `Need ${ttl + 250}ms for Gateway cache expiry but only ${remaining}ms remain in E2E_POLICY_PROPAGATION_TIMEOUT_MS.`,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // Wait out the Gateway per-host policy cache TTL, polling /health to record
  // gateway availability during the wait (no security traffic is sent).
  const cacheWaitTarget = ttl > 0 ? ttl + 500 : 0;
  const cacheWaitStart = Date.now();
  let gatewayHealthy = null;
  while (Date.now() - cacheWaitStart < cacheWaitTarget) {
    const chunk = Math.min(2000, cacheWaitTarget - (Date.now() - cacheWaitStart));
    await sleep(Math.max(0, chunk));
    const h = await gateway.health();
    gatewayHealthy = h.ok && h.status === 200;
  }
  const cacheWaitMs = Date.now() - cacheWaitStart;
  say(`confirmed policyVersion=${confirmedVersion} after ${attempts} poll(s), cache wait ${cacheWaitMs}ms`);

  return {
    confirmed: true,
    alreadyEffective: false,
    label: label || null,
    patch,
    policyVersionBefore: beforeVersion,
    policyVersionAfter: confirmedVersion,
    backendPollAttempts: attempts,
    backendElapsedMs: Date.now() - startedAt - cacheWaitMs,
    gatewayCacheTtlMs: ttl,
    gatewayCacheWaitMs: cacheWaitMs,
    totalElapsedMs: Date.now() - startedAt,
    observed: lastResolve?.policy ? Object.fromEntries(keys.map((k) => [k, lastResolve.policy[k]])) : null,
    gatewayHealthy,
    resolvedPolicySnapshot: lastResolve?.policy
      ? {
          organizationId: lastResolve.policy.organizationId ?? null,
          enableBehaviorTracking: lastResolve.policy.enableBehaviorTracking ?? null,
          behaviorSampleRate: lastResolve.policy.behaviorSampleRate ?? null,
          enableJsChallenge: lastResolve.policy.enableJsChallenge ?? null,
          challengeAllVisitors: lastResolve.policy.challengeAllVisitors ?? null,
          enableAiAnomaly: lastResolve.policy.enableAiAnomaly ?? null,
          allowMaxScore: lastResolve.policy.allowMaxScore ?? null,
          rateLimitMaxScore: lastResolve.policy.rateLimitMaxScore ?? null,
          challengeMaxScore: lastResolve.policy.challengeMaxScore ?? null,
          rateLimitRequests: lastResolve.policy.rateLimitRequests ?? null,
          maxRequestsPerIp: lastResolve.policy.maxRequestsPerIp ?? null,
          banOnMaxRequests: lastResolve.policy.banOnMaxRequests ?? null,
        }
      : null,
  };
}

// ------------------------------------------------------------------
// Ledger / request accounting primitives
// ------------------------------------------------------------------

export class BudgetExhaustedError extends Error {
  constructor(message = "request budget exhausted") {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

export const TRAFFIC_CLASSES = Object.freeze([
  "controlled",
  "browser_nav",
  "asset",
  "tracking",
  "health",
  "service_internal",
  "unmatched",
]);
export const TRAFFIC_CLASS_SET = new Set(TRAFFIC_CLASSES);

const STATIC_PATH_RE = /\.(?:css|js|mjs|png|jpg|jpeg|svg|ico|gif|webp|woff2?|ttf|map|txt)$/i;
const HEALTH_PATHS = new Set(["/health", "/ready", "/nginx-health", "/live", "/livez", "/readyz"]);

/**
 * Map an auxiliary request to one of the 7 exact traffic categories.
 * Browser page-initiated non-scenario requests (document navigations and
 * page XHR/fetch calls that do not carry X-FALVEX-E2E-Request-Id, e.g. challenge
 * POSTs or page-initiated JSON loads) are grouped under "browser_nav".
 */
export function classifyAuxTrafficClass({ trafficClass, kind, resourceType, path: p, headers = {} } = {}) {
  if (trafficClass && TRAFFIC_CLASS_SET.has(trafficClass)) return trafficClass;
  const pathname = String(p || "/").split("?")[0];
  const lowerHeaders = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (
    pathname.startsWith("/_falvex/") ||
    pathname.startsWith("/falvex-tracker") ||
    pathname.includes("/behavior/submit")
  ) {
    return "tracking";
  }
  if (HEALTH_PATHS.has(pathname)) return "health";
  if (kind === "service_internal" || pathname.startsWith("/internal/") || lowerHeaders["x-gateway-key"]) {
    return "service_internal";
  }
  if (resourceType === "document" || kind === "browser_nav") return "browser_nav";
  if (
    STATIC_PATH_RE.test(pathname) ||
    kind === "asset" ||
    ["stylesheet", "script", "image", "font", "media"].includes(String(resourceType || ""))
  ) {
    return "asset";
  }
  if (String(kind || "").startsWith("browser")) return "browser_nav";
  return "unmatched";
}

/** Extract only allow-listed non-sensitive fields from a JSON response body. */
export function safeBodyFields(json) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const allowed = [
    "ok",
    "success",
    "reason",
    "matchedBy",
    "failCount",
    "banned",
    "error",
    "message",
    "orderId",
    "ticketId",
    "simulated",
    "count",
    "status",
    "service",
    "forwardedHeadersPresent",
  ];
  const out = {};
  let any = false;
  for (const k of allowed) {
    if (json[k] !== undefined) {
      out[k] = typeof json[k] === "string" ? json[k].slice(0, 160) : json[k];
      any = true;
    }
  }
  return any ? out : null;
}

const SENSITIVE_PREVIEW_KEY_RE = /^(?:token|access_?token|refresh_?token|password|pass|secret|jwt|jwtToken|authorization|cookie|set-cookie|clearance|clearanceToken|databaseUrl|redisUrl|api_?key|apiKey|private_?key|privateKey|x-ai-token)$/i;

export function sanitizeJsonPreview(value, depth = 0) {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return value.length > 120 ? value.slice(0, 120) : value;
  if (depth >= 3) return null;
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => sanitizeJsonPreview(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (SENSITIVE_PREVIEW_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
        continue;
      }
      out[k] = sanitizeJsonPreview(v, depth + 1);
    }
    return out;
  }
  return null;
}

function extractRateLimitHeaders(headers = {}) {
  const out = {};
  for (const k of [
    "x-ratelimit-soft-limit",
    "x-ratelimit-soft-remaining",
    "x-ratelimit-hard-limit",
    "x-ratelimit-hard-remaining",
    "retry-after",
  ]) {
    if (headers[k] !== undefined) out[k] = String(headers[k]);
  }
  return Object.keys(out).length ? out : null;
}

export function createLedger(config) {
  const entries = [];
  const auxByKey = new Map();
  let seq = 0;
  let budgetUsed = 0;
  const budgetByPhase = {};
  let budgetExhausted = false;

  function nextRequestId(phase, label = "req") {
    seq += 1;
    // Gateway correlationId is sanitized to [A-Za-z0-9._:-] and sliced to 96
    // chars. Keeping requestId <= 80 guarantees correlationId === requestId.
    const safeRunId = String(config.runId).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 28);
    const safePhase = String(phase).replace(/[^A-Za-z0-9]/g, "").slice(0, 4) || "00";
    const safeLabel = String(label).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 34);
    return `${safeRunId}-${safePhase}-${String(seq).padStart(4, "0")}-${safeLabel}`.slice(0, 80);
  }

  function spend(phase, n = 1) {
    budgetUsed += n;
    budgetByPhase[phase] = (budgetByPhase[phase] || 0) + n;
    if (budgetUsed > config.requestBudget) {
      budgetExhausted = true;
      throw new BudgetExhaustedError(`request budget ${config.requestBudget} exhausted at phase ${phase}`);
    }
  }

  function addEntry(entry) {
    const phase = entry.phase || "unknown";
    const kind = entry.kind || "scenario";
    const trafficClass = entry.trafficClass || (["scenario", "probe"].includes(kind) ? "controlled" : "unmatched");
    // Only deliberate controlled probes consume the profile budget. Browser
    // assets/navigations, tracking, health and service-to-service calls remain
    // visible in the ledger but cannot silently exhaust scenario coverage.
    if (trafficClass === "controlled") spend(phase, 1);
    const full = {
      requestId: entry.requestId || nextRequestId(phase, entry.scenarioId || "req"),
      runId: config.runId,
      phase,
      scenarioId: entry.scenarioId || null,
      kind,
      trafficClass,
      identityLabel: entry.identityLabel || null,
      clientType: entry.clientType || "browser_fetch",
      method: entry.method || "GET",
      path: entry.path || "/",
      pathname: String(entry.path || "/").split("?")[0],
      sentAt: entry.sentAt || nowIso(),
      completedAt: null,
      reachedNginx: false,
      httpStatus: null,
      clientMs: null,
      networkError: null,
      response: {
        contentType: null,
        bodyLength: null,
        isOriginContent: false,
        looksLikeChallenge: false,
        gatewayErrorBody: false,
        hasLabOriginHeader: false,
        hasCorrelationHeader: false,
      },
      expectedClass: entry.expectedClass ?? null,
      expectedDecision: entry.expectedDecision ?? null,
      expectedAiInvocation: entry.expectedAiInvocation || "any",
      intendedMechanism: entry.intendedMechanism ?? null,
      enforcementType: entry.enforcementType || null,
      assertionMode: entry.assertionMode || "decision",
      eligibleForAccuracy: entry.eligibleForAccuracy === true,
      scenarioStatus: entry.scenarioStatus || "NOT_RUN",
      scenarioStatusReason: null,
      classification: null,
      expectationMet: null,
      checksResult: null,
      rateLimitHeaders: null,
      bodyFields: null,
      dispatched: true,
      neverSent: false,
      blockedReason: entry.blockedReason || null,
      skippedReason: entry.skippedReason || null,
      phasePolicy: entry.phasePolicy || null,
      benchmarkMatch: { matched: false, matchMethod: null, record: null },
      decision: null,
      decisionSource: "unavailable",
      gatewayReceived: null,
      inspected: null,
      forwardedToOrigin: null,
      originServed: null,
      aiInvoked: null,
      aiStatus: null,
      aiMs: null,
      behaviorEnabled: null,
      behaviorOutcome: null,
      lane: null,
      challengeIssued: null,
      correlationId: null,
      errorCode: null,
      phaseContaminated: false,
      contaminationReason: null,
      notes: [],
    };
    entries.push(full);
    return full;
  }

  function recordAux(aux) {
    const phase = aux.phase || "unknown";
    const kind = aux.kind || "browser_aux";
    const pathname = String(aux.path || "/").split("?")[0];
    const trafficClass = classifyAuxTrafficClass({
      trafficClass: aux.trafficClass,
      kind,
      resourceType: aux.resourceType,
      path: aux.path,
      headers: aux.headers,
    });
    const entry = {
      requestId: `${config.runId}-${phase}-aux-${String(seq + 1).padStart(4, "0")}`,
      runId: config.runId,
      phase,
      scenarioId: null,
      kind,
      trafficClass,
      identityLabel: aux.identityLabel || null,
      clientType: aux.clientType || "browser_nav",
      method: aux.method || "GET",
      path: aux.path || "/",
      pathname: String(aux.path || "/").split("?")[0],
      sentAt: aux.sentAt || nowIso(),
      completedAt: null,
      reachedNginx: false,
      httpStatus: null,
      clientMs: null,
      networkError: null,
      response: null,
      expectedClass: null,
      expectedDecision: null,
      expectedAiInvocation: "any",
      intendedMechanism: null,
      enforcementType: null,
      eligibleForAccuracy: false,
      assertionMode: "auxiliary",
      scenarioStatus: "SKIPPED",
      scenarioStatusReason: "auxiliary_traffic_not_a_scenario",
      classification: null,
      expectationMet: null,
      checksResult: null,
      rateLimitHeaders: null,
      bodyFields: null,
      dispatched: true,
      resourceType: aux.resourceType || null,
      phasePolicy: null,
      benchmarkMatch: { matched: false, matchMethod: null, record: null },
      decision: null,
      decisionSource: "unavailable",
      gatewayReceived: null,
      inspected: null,
      forwardedToOrigin: null,
      originServed: null,
      aiInvoked: null,
      aiStatus: null,
      aiMs: null,
      behaviorEnabled: null,
      behaviorOutcome: null,
      lane: null,
      challengeIssued: null,
      correlationId: null,
      errorCode: null,
      phaseContaminated: false,
      contaminationReason: null,
      notes: ["auxiliary browser request (outside controlled-request budget and security accuracy denominator)"],
    };
    seq += 1;
    entries.push(entry);
    return entry;
  }

  return {
    entries,
    auxByKey,
    get budgetUsed() {
      return budgetUsed;
    },
    get budgetByPhase() {
      return { ...budgetByPhase };
    },
    get budgetExhausted() {
      return budgetExhausted;
    },
    get maxBudget() {
      return config.requestBudget;
    },
    nextRequestId,
    spend,
    addEntry,
    recordAux,
    byPhase: (phase) => entries.filter((e) => e.phase === phase),
    controlledEntries: () => entries.filter((e) => e.trafficClass === "controlled"),
    scenarioEntries: () => entries.filter((e) => e.eligibleForAccuracy === true),
    all: () => entries,
  };
}

// ------------------------------------------------------------------
// Benchmark matching
// ------------------------------------------------------------------

function normalizePath(p) {
  return String(p || "").split("?")[0];
}

/**
 * Match ledger scenario entries to Gateway benchmark records.
 * Priority: correlationId -> scenario header -> method+pathname+time FIFO.
 * The Gateway sanitizes these headers; if Nginx strips them, the fallback
 * still attributes records using method, pathname and time ordering.
 */
export function matchBenchmarkRecords(entries, records, { protectedCorrelationIds = null, maxTimeDeltaMs = 30_000 } = {}) {
  const pool = [...records];
  const consumed = new Set();
  const take = (idx) => {
    const rec = pool[idx];
    consumed.add(idx);
    return rec;
  };
  const available = (idx) => !consumed.has(idx);

  // Pass 1: correlationId
  for (const entry of entries) {
    if (entry.benchmarkMatch?.matched) continue;
    const idx = pool.findIndex(
      (r, i) => available(i) && r.correlationId && r.correlationId === entry.requestId,
    );
    if (idx >= 0) {
      const rec = take(idx);
      entry.benchmarkMatch = { matched: true, matchMethod: "correlationId", record: rec };
    }
  }
  // Pass 2: scenario id
  for (const entry of entries) {
    if (entry.benchmarkMatch?.matched) continue;
    if (!entry.scenarioId) continue;
    const sanitized = String(entry.scenarioId).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80);
    const idx = pool.findIndex(
      (r, i) => available(i) && r.scenario && r.scenario === sanitized && r.scenario !== "unclassified",
    );
    if (idx >= 0) {
      const rec = take(idx);
      entry.benchmarkMatch = { matched: true, matchMethod: "scenarioHeader", record: rec };
    }
  }
  // Pass 3: method + pathname + nearest timestamp (FIFO within phase)
  for (const entry of entries) {
    if (entry.benchmarkMatch?.matched) continue;
    const wantMethod = String(entry.method || "GET").toUpperCase();
    const wantPath = normalizePath(entry.path);
    const sentMs = Date.parse(entry.sentAt) || 0;
    let bestIdx = -1;
    let bestDelta = Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      if (!available(i)) continue;
      const r = pool[i];
      if (String(r.method || "").toUpperCase() !== wantMethod) continue;
      if (normalizePath(r.path) !== wantPath) continue;
      if (protectedCorrelationIds && r.correlationId && protectedCorrelationIds.has(r.correlationId)) continue;
      const ts = Date.parse(r.ts) || 0;
      if (!sentMs || !ts) continue;
      const delta = Math.abs(ts - sentMs);
      if (delta > maxTimeDeltaMs) continue;
      if (delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const rec = take(bestIdx);
      entry.benchmarkMatch = {
        matched: true,
        matchMethod: "methodPathTimeFallback",
        record: rec,
        timeDeltaMs: bestDelta,
      };
    }
  }

  // Apply benchmark fields to entries (matched ones).
  for (const entry of entries) {
    const rec = entry.benchmarkMatch?.record;
    if (!rec) continue;
    entry.decision = rec.decision ?? null;
    entry.decisionSource = rec.decision ? "gateway_benchmark" : "unavailable";
    entry.gatewayReceived = true;
    entry.inspected = Boolean(rec.decision);
    entry.aiInvoked = rec.aiInvoked ?? null;
    entry.aiStatus = rec.aiStatus ?? null;
    entry.aiMs = rec.stages?.aiMs ?? null;
    entry.behaviorEnabled = rec.behaviorEnabled ?? null;
    entry.behaviorOutcome = rec.behaviorOutcome ?? null;
    entry.lane = rec.lane ?? null;
    entry.challengeIssued = rec.challengeIssued ?? null;
    entry.correlationId = rec.correlationId ?? null;
    entry.errorCode = rec.errorCode ?? null;
    entry.forwardedToOrigin =
      entry.decision === "ALLOW" || entry.decision === "MONITOR"
        ? entry.response?.isOriginContent === true || entry.response?.hasLabOriginHeader === true
          ? true
          : entry.httpStatus === 404
            ? true // origin 404 after gateway ALLOW still means forwarded
            : null
        : entry.decision
          ? false
          : null;
  }
  return entries;
}

/** Fill gatewayReceived for unmatched entries without inventing decisions. */
export function finalizeUnmatchedEntries(entries) {
  for (const entry of entries) {
    if (entry.benchmarkMatch?.matched) continue;
    if (entry.networkError) {
      entry.reachedNginx = false;
      entry.gatewayReceived = false;
    } else if (entry.httpStatus >= 500) {
      entry.reachedNginx = true;
      entry.gatewayReceived = false;
    } else if (entry.httpStatus > 0) {
      // Nginx answered, but without a Gateway benchmark record the actual
      // security decision is unknown (never inferred from HTTP status alone).
      entry.reachedNginx = true;
      entry.gatewayReceived = null;
      entry.inspected = null;
    }
  }
}

// ------------------------------------------------------------------
// Browser helpers
// ------------------------------------------------------------------

export function requirePlaywright() {
  const require = createRequire(path.join(LAB_DIR, "package.json"));
  return require("playwright");
}

export async function launchLabBrowser(config, { automationControlled = false } = {}) {
  const { chromium } = requirePlaywright();
  const args = [`--host-resolver-rules=MAP ${config.serverDomain} 127.0.0.1`];
  if (!automationControlled) args.push("--disable-blink-features=AutomationControlled");
  const browser = await chromium.launch({ headless: true, args });
  return {
    browser,
    async newContext(extra = {}) {
      const context = await browser.newContext({
        ignoreHTTPSErrors: true,
        userAgent: REAL_UA,
        viewport: { width: 1280, height: 800 },
        ...extra,
      });
      if (!automationControlled) {
        await context.addInitScript(() => {
          Object.defineProperty(navigator, "webdriver", { get: () => false });
        });
      }
      return context;
    },
  };
}

export function summarizeCookies(cookies) {
  const find = (name) => cookies.find((c) => c.name === name) || null;
  const did = find("__Host-falvex_did");
  const sid = find("__Host-falvex_sid");
  const clearance = find("__falvex_clearance");
  const jspass = find("falvex_jspass");
  const tid = find("__falvex_tid");
  const falvexFp = find("falvex_fp");
  return {
    deviceId: did
      ? {
          present: true,
          length: did.value.length,
          digestPrefix: digestPrefix(did.value),
          secure: did.secure === true,
          httpOnly: did.httpOnly === true,
          sameSite: did.sameSite ?? null,
        }
      : { present: false },
    sessionId: sid
      ? {
          present: true,
          length: sid.value.length,
          digestPrefix: digestPrefix(sid.value),
          secure: sid.secure === true,
          httpOnly: sid.httpOnly === true,
        }
      : { present: false },
    clearance: clearance
      ? { present: true, length: clearance.value.length, secure: clearance.secure === true, httpOnly: clearance.httpOnly === true }
      : { present: false },
    jspass: jspass ? { present: true, length: jspass.value.length } : { present: false },
    behaviorCookie: tid ? { present: true, length: tid.value.length } : { present: false },
    deviceFingerprintCookie: falvexFp ? { present: true, length: falvexFp.value.length } : { present: false },
  };
}

/**
 * Instrument a browser page: records every same-origin auxiliary request into
 * the ledger (scenario requests carrying X-FALVEX-E2E-Request-Id are skipped so
 * they are never double-counted) and collects request/response evidence.
 */
export function instrumentBrowserPage(page, { ledger, phase, identityLabel, publicHost, collector }) {
  const byRequest = new Map();
  const auxEntries = [];

  page.on("request", (request) => {
    let url;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (url.hostname !== publicHost) return;
    if (collector) {
      collector.requests.push({
        method: request.method(),
        path: `${url.pathname}${url.search}`,
        pathname: url.pathname,
        resourceType: request.resourceType(),
        at: nowIso(),
      });
    }
    const headers = request.headers();
    if (headers["x-falvex-e2e-request-id"]) return; // scenario request tracked explicitly
    const entry = ledger.recordAux({
      phase,
      identityLabel,
      kind: request.resourceType() === "document" ? "browser_nav" : "browser_aux",
      resourceType: request.resourceType(),
      clientType: "browser",
      method: request.method(),
      path: `${url.pathname}${url.search}`,
      sentAt: nowIso(),
    });
    if (entry) byRequest.set(request, entry);
  });

  page.on("response", async (response) => {
    let url;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (url.hostname !== publicHost) return;
    const req = response.request();
    const entry = byRequest.get(req);
    if (entry) {
      entry.reachedNginx = true;
      entry.httpStatus = response.status();
      entry.completedAt = nowIso();
      const h = response.headers();
      entry.response = {
        contentType: h["content-type"] || null,
        isOriginContent: false,
        looksLikeChallenge: false,
        gatewayErrorBody: false,
        hasLabOriginHeader: Boolean(h["x-lab-origin"]),
        hasCorrelationHeader: Boolean(h["x-falvex-correlation-id"]),
        bodyLength: null,
      };
      entry.originServed = Boolean(h["x-lab-origin"]) || null;
      entry.forwardedToOrigin = entry.originServed;
      byRequest.delete(req);
    }
    if (collector) {
      collector.responses.push({
        method: req.method(),
        path: `${url.pathname}${url.search}`,
        pathname: url.pathname,
        status: response.status(),
        contentType: response.headers()["content-type"] || null,
        resourceType: req.resourceType(),
        at: nowIso(),
      });
    }
  });

  page.on("requestfailed", (request) => {
    let url;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (url.hostname !== publicHost) return;
    const entry = byRequest.get(request);
    if (entry) {
      entry.networkError = request.failure()?.errorText || "requestfailed";
      entry.completedAt = nowIso();
      byRequest.delete(request);
    }
  });

  if (collector) {
    page.on("console", (msg) => {
      if (msg.type() === "error") collector.consoleErrors.push(truncate(msg.text(), 200));
    });
    page.on("pageerror", (err) => collector.consoleErrors.push(`PAGEERROR ${truncate(err.message, 200)}`));
  }

  return { auxEntries };
}

/** Execute one scenario request from inside the browser page (real TLS/JA4/cookies). */
export async function browserFetchScenario(page, entry, config, { body } = {}) {
  const payload = {
    path: entry.path,
    method: entry.method || "GET",
    headers: {
      "X-FALVEX-E2E-Request-Id": entry.requestId,
      "X-FALVEX-Correlation-Id": entry.requestId,
      "X-FALVEX-Test-Scenario": entry.scenarioId || "unclassified",
      Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
    },
    body: body !== undefined ? body : undefined,
  };
  const result = await page.evaluate(async (p) => {
    const t0 = performance.now();
    try {
      const init = {
        method: p.method,
        headers: p.headers,
        credentials: "include",
        redirect: "manual",
      };
      if (p.body !== undefined) {
        init.body = typeof p.body === "string" ? p.body : JSON.stringify(p.body);
        init.headers["Content-Type"] = "application/json";
      }
      const res = await fetch(p.path, init);
      const clientMs = performance.now() - t0;
      let text = "";
      try {
        text = await res.text();
      } catch {
        /* ignore */
      }
      const contentType = res.headers.get("content-type") || "";
      const lower = text.toLowerCase();
      let jsonPreview = null;
      if (contentType.includes("json") && text.length <= 8192) {
        try {
          jsonPreview = JSON.parse(text);
        } catch {
          jsonPreview = null;
        }
      }
      return {
        ok: true,
        status: res.status,
        clientMs,
        contentType,
        jsonPreview,
        hasLabOriginHeader: Boolean(res.headers.get("x-lab-origin")),
        hasCorrelationHeader: Boolean(res.headers.get("x-falvex-correlation-id")),
        isOriginContent:
          text.includes("Cloud Router Pro") ||
          text.includes("FALVEX Lab Store") ||
          text.includes('"ok":true') ||
          text.includes('"status":"ok"') ||
          Boolean(res.headers.get("x-lab-origin")),
        looksLikeChallenge:
          (contentType.includes("text/html") || lower.includes("<html")) &&
          (lower.includes("falvex/challenge") ||
            lower.includes("falvex_jspass") ||
            lower.includes("javascript challenge") ||
            lower.includes("advanced fingerprint")),
        gatewayErrorBody: text.includes('"success":false'),
        bodyLength: text.length,
      };
    } catch (e) {
      return {
        ok: false,
        status: 0,
        clientMs: performance.now() - t0,
        error: String(e),
        isOriginContent: false,
        looksLikeChallenge: false,
        gatewayErrorBody: false,
      };
    }
  }, payload);

  entry.clientType = "browser_fetch";
  entry.completedAt = nowIso();
  entry.reachedNginx = result.ok === true;
  entry.httpStatus = result.status ?? 0;
  entry.clientMs = result.clientMs != null ? Math.round(result.clientMs * 100) / 100 : null;
  entry.networkError = result.ok ? null : result.error || "fetch failed";
  entry.response = {
    contentType: result.contentType || null,
    bodyLength: result.bodyLength ?? null,
    isOriginContent: result.isOriginContent === true,
    looksLikeChallenge: result.looksLikeChallenge === true,
    gatewayErrorBody: result.gatewayErrorBody === true,
    hasLabOriginHeader: result.hasLabOriginHeader === true,
    hasCorrelationHeader: result.hasCorrelationHeader === true,
  };
  entry.response.jsonPreview = sanitizeJsonPreview(result.jsonPreview);
  entry.response.bodyFields = safeBodyFields(result.jsonPreview);
  entry.originServed = result.isOriginContent === true;
  if (!entry.benchmarkMatch?.matched) {
    entry.forwardedToOrigin =
      result.isOriginContent === true ? true : entry.httpStatus === 404 ? true : null;
  }
  return result;
}

/** Raw HTTPS request through Nginx using the configured public Host/SNI. */
export async function rawLabRequest(config, http, entry, { headers = {}, body, hostDomain } = {}) {
  const domain = hostDomain || config.serverDomain;
  const url = `${config.nginxUrl}${entry.path.startsWith("/") ? entry.path : `/${entry.path}`}`;
  const res = await http.rawRequest(url, {
    method: entry.method || "GET",
    hostHeader: domain,
    servername: domain,
    headers: {
      "User-Agent": REAL_UA,
      Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
      "X-FALVEX-E2E-Request-Id": entry.requestId,
      "X-FALVEX-Correlation-Id": entry.requestId,
      "X-FALVEX-Test-Scenario": entry.scenarioId || "unclassified",
      ...headers,
    },
    body,
  });
  const cls = classifyResponseBody(res);
  entry.clientType = "node_https";
  entry.completedAt = nowIso();
  entry.reachedNginx = res.status > 0;
  entry.httpStatus = res.status;
  entry.clientMs = res.ms;
  entry.networkError = res.error || null;
  let parsedJson = null;
  try {
    if (cls.contentType.includes("json") && res.bodyText) parsedJson = JSON.parse(res.bodyText);
  } catch {
    parsedJson = null;
  }
  entry.rateLimitHeaders = extractRateLimitHeaders(res.headers);
  entry.bodyFields = safeBodyFields(parsedJson);
  entry.setClearanceNonEmpty = (res.setCookies || []).some((c) => /^__falvex_clearance=[^;]+/.test(c));
  entry.setClearanceAny = (res.setCookies || []).some((c) => c.startsWith("__falvex_clearance="));
  entry.response = {
    contentType: cls.contentType || null,
    bodyLength: cls.bodyLength,
    isOriginContent: cls.isOriginContent,
    looksLikeChallenge: cls.looksLikeChallenge,
    gatewayErrorBody: cls.gatewayErrorBody,
    hasLabOriginHeader: cls.hasLabOriginHeader,
    hasCorrelationHeader: cls.hasCorrelationHeader,
    jsonPreview: sanitizeJsonPreview(parsedJson),
  };
  entry.originServed = cls.isOriginContent;
  entry.forwardedToOrigin = cls.isOriginContent ? true : res.status === 404 && !res.error ? true : null;
  return res;
}

/**
 * Direct loopback HTTP request to a Gateway process (main Gateway or an
 * isolated runner-owned Gateway) bypassing Nginx so synthetic RFC 5737
 * source IPs (X-Real-IP / X-Forwarded-For) reach the Gateway rate limiter
 * and ban checks directly. Decisions still come only from matched benchmark
 * records on the target Gateway; HTTP status is never treated as a decision.
 */
export async function rawGatewayRequest(
  config,
  http,
  entry,
  { baseUrl = config.gatewayUrl, headers = {}, body, hostDomain, sourceIp, timeoutMs } = {},
) {
  const domain = hostDomain || config.serverDomain;
  const url = `${String(baseUrl).replace(/\/+$/, "")}${entry.path.startsWith("/") ? entry.path : `/${entry.path}`}`;
  const finalHeaders = {
    "User-Agent": REAL_UA,
    Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
    "X-FALVEX-E2E-Request-Id": entry.requestId,
    "X-FALVEX-Correlation-Id": entry.requestId,
    "X-FALVEX-Test-Scenario": entry.scenarioId || "unclassified",
    ...headers,
  };
  if (sourceIp) {
    finalHeaders["X-Real-IP"] = sourceIp;
    finalHeaders["X-Forwarded-For"] = sourceIp;
  }
  const res = await http.rawRequest(url, {
    method: entry.method || "GET",
    hostHeader: domain,
    headers: finalHeaders,
    body,
    timeoutMs: timeoutMs ?? config.httpTimeoutMs,
  });
  const cls = classifyResponseBody(res);
  let parsedJson = null;
  try {
    if (cls.contentType.includes("json") && res.bodyText) parsedJson = JSON.parse(res.bodyText);
  } catch {
    parsedJson = null;
  }
  entry.clientType = "node_http_direct_gateway";
  entry.directToGateway = true;
  entry.targetGatewayBaseUrl = baseUrl;
  entry.sourceIpSynthetic = sourceIp || null;
  entry.completedAt = nowIso();
  entry.reachedNginx = false;
  entry.httpStatus = res.status;
  entry.clientMs = res.ms;
  entry.networkError = res.error || null;
  entry.rateLimitHeaders = extractRateLimitHeaders(res.headers);
  entry.bodyFields = safeBodyFields(parsedJson);
  entry.setClearanceNonEmpty = (res.setCookies || []).some((c) => /^__falvex_clearance=[^;]+/.test(c));
  entry.setClearanceAny = (res.setCookies || []).some((c) => c.startsWith("__falvex_clearance="));
  entry.response = {
    contentType: cls.contentType || null,
    bodyLength: cls.bodyLength,
    isOriginContent: cls.isOriginContent,
    looksLikeChallenge: cls.looksLikeChallenge,
    gatewayErrorBody: cls.gatewayErrorBody,
    hasLabOriginHeader: cls.hasLabOriginHeader,
    hasCorrelationHeader: cls.hasCorrelationHeader,
    jsonPreview: sanitizeJsonPreview(parsedJson),
  };
  entry.originServed = cls.isOriginContent || cls.hasLabOriginHeader;
  entry.forwardedToOrigin = entry.originServed ? true : res.status === 404 && !res.error ? true : null;
  return res;
}

// ------------------------------------------------------------------
// Scoped Redis cleanup (optional, exact keys only)
// ------------------------------------------------------------------

export function redisCli(container, args) {
  return execFileSync("docker", ["exec", container, "redis-cli", ...args], {
    encoding: "utf8",
    timeout: 15_000,
  }).trim();
}

export function snapshotRedisKeys(container, pattern = "falvex:*") {
  try {
    const out = redisCli(container, ["--scan", "--pattern", pattern]);
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Delete only keys that (a) did not exist before the run, (b) belong to the
 * run-created organization, and (c) match known org-scoped lab key families.
 * Never uses FLUSHALL/FLUSHDB/KEYS/wildcard DEL.
 */
export function cleanupExactRunKeys(container, { beforeKeys, orgId }) {
  if (!Array.isArray(beforeKeys) || !orgId) {
    return { performed: false, reason: "missing_before_snapshot_or_org", deletedKeys: [] };
  }
  const after = snapshotRedisKeys(container, "falvex:*");
  if (!after) return { performed: false, reason: "redis_unavailable", deletedKeys: [] };
  const beforeSet = new Set(beforeKeys);
  const orgPattern = new RegExp(orgId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const safePrefixes = [
    "falvex:ban:device:",
    "falvex:ban:session:",
    "falvex:ban:ip:",
    "falvex:ban:dev:",
    "falvex:chal:fail:",
    "falvex:rl:soft:",
    "falvex:rl:hard:",
    "falvex:id:fp:",
    "falvex:gw:",
    "falvex:behavior:",
  ];
  const candidates = after.filter(
    (k) =>
      !beforeSet.has(k) &&
      k !== `falvex:ban:index:${orgId}` &&
      orgPattern.test(k) &&
      safePrefixes.some((p) => k.startsWith(p)),
  );
  const deleted = [];
  const failed = [];
  for (const key of candidates) {
    try {
      redisCli(container, ["DEL", key]);
      if (key.startsWith("falvex:ban:")) {
        try {
          redisCli(container, ["SREM", `falvex:ban:index:${orgId}`, key]);
        } catch {
          /* best-effort index member removal */
        }
      }
      deleted.push(key);
    } catch (err) {
      failed.push({ key, error: String(err?.message || err) });
    }
  }
  return {
    performed: true,
    beforeCount: beforeKeys.length,
    afterCount: after.length,
    candidateCount: candidates.length,
    deletedKeys: deleted,
    failed,
    preservedUnrelated: after.filter((k) => !deleted.includes(k)).length,
    note: "Only new keys containing the run-created organization ID and matching known org-scoped prefixes were deleted with exact DEL.",
  };
}

/**
 * Immediately clean up exact org-scoped keys created by a synthetic probe
 * subphase (e.g. rate-limit/IP-ban on a synthetic TEST-NET IP or challenge
 * fail counters for a run-generated DEVICE_ID). Never uses FLUSHALL/FLUSHDB
 * or wildcard DEL, never deletes `falvex:ban:index:<orgId>` (only SREMs deleted
 * members). Every candidate key must provably contain `orgId`.
 */
export function cleanupScopedRedisKeys(container, { orgId, exactKeys = [], prefixes = [] } = {}) {
  if (!orgId || typeof orgId !== "string") {
    return { performed: false, reason: "ORG_ID_REQUIRED", deletedKeys: [] };
  }
  const deleted = [];
  const failed = [];
  const targets = new Set(exactKeys.filter((k) => typeof k === "string" && k.includes(orgId) && k !== `falvex:ban:index:${orgId}`));
  for (const prefix of prefixes) {
    if (typeof prefix !== "string" || !prefix.startsWith("falvex:") || !prefix.includes(orgId)) continue;
    try {
      const found = snapshotRedisKeys(container, `${prefix}*`) || [];
      for (const k of found.slice(0, 5000)) {
        if (k.includes(orgId) && k !== `falvex:ban:index:${orgId}`) targets.add(k);
      }
    } catch (err) {
      failed.push({ prefix, error: String(err?.message || err) });
    }
  }
  const indexKey = `falvex:ban:index:${orgId}`;
  for (const key of targets) {
    try {
      redisCli(container, ["DEL", key]);
      if (key.startsWith("falvex:ban:")) {
        try {
          redisCli(container, ["SREM", indexKey, key]);
        } catch {
          /* best-effort */
        }
      }
      deleted.push(key);
    } catch (err) {
      failed.push({ key, error: String(err?.message || err) });
    }
  }
  return { performed: true, deletedCount: deleted.length, deletedKeys: deleted, failed };
}

// ------------------------------------------------------------------
// Read-only DB evidence (best effort, never required for the run)
// ------------------------------------------------------------------

export const CANONICAL_IDENTITY_TYPES = new Set(["DEVICE_ID", "DEVICE_FINGERPRINT", "SESSION_ID"]);

export function createDbClient(secrets) {
  if (!secrets.databaseUrl) return null;
  try {
    const req = createRequire(path.join(LAB_ROOT, "backend/package.json"));
    const { PrismaClient } = req("@prisma/client");
    const { PrismaPg } = req("@prisma/adapter-pg");
    return new PrismaClient({ adapter: new PrismaPg({ connectionString: secrets.databaseUrl }) });
  } catch {
    return null;
  }
}

const EVENT_FIELDS = [
  "organizationId",
  "serverId",
  "host",
  "method",
  "path",
  "ipAddress",
  "deviceId",
  "sessionId",
  "deviceFingerprint",
  "ja3Fingerprint",
  "ja4Fingerprint",
  "decision",
  "decidedAtStage",
  "reasonSummary",
  "riskScore",
  "anomalyScore",
  "confidence",
  "processingTimeMs",
  "isChallenged",
  "challengeType",
  "challengePassed",
  "reputationEntryId",
];

export async function collectDbEvidence(db, { orgId, serverId }) {
  if (!db) return { available: false, reason: "DB_CLIENT_UNAVAILABLE" };
  const out = { available: true, collectedAt: nowIso() };
  try {
    const events = await db.securityEvent.findMany({
      where: { organizationId: orgId },
      select: Object.fromEntries(EVENT_FIELDS.map((f) => [f, true])),
    });
    const coverage = {};
    for (const field of EVENT_FIELDS) {
      const present = events.filter((e) => e[field] !== null && e[field] !== undefined && e[field] !== "").length;
      coverage[field] = {
        present,
        total: events.length,
        pct: events.length ? Math.round((present / events.length) * 10000) / 100 : null,
      };
    }
    const byDecision = {};
    const byStage = {};
    for (const e of events) {
      const d = e.decision ?? "null";
      byDecision[d] = (byDecision[d] || 0) + 1;
      const s = e.decidedAtStage ?? "null";
      byStage[s] = (byStage[s] || 0) + 1;
    }
    const orgs = new Set(events.map((e) => e.organizationId));
    const servers = new Set(events.map((e) => e.serverId));
    out.securityEvents = {
      total: events.length,
      byDecision,
      byDecidedAtStage: byStage,
      coverage,
      distinctOrganizations: orgs.size,
      distinctServers: servers.size,
      organizationScoped: orgs.size === 1 && orgs.has(orgId),
      serverScoped: servers.size === 1 && servers.has(serverId),
      withReputationEntry: events.filter((e) => e.reputationEntryId).length,
      withDeviceId: events.filter((e) => e.deviceId).length,
      withSessionId: events.filter((e) => e.sessionId).length,
      withDeviceFingerprint: events.filter((e) => e.deviceFingerprint).length,
      withJa3: events.filter((e) => e.ja3Fingerprint).length,
      withJa4: events.filter((e) => e.ja4Fingerprint).length,
    };

    const rep = await db.reputationEntry.findMany({
      where: { organizationId: orgId },
      select: {
        identityType: true,
        subjectKey: true,
        score: true,
        banStatus: true,
        failedChecksCount: true,
        jsFailCount: true,
        totalRequests: true,
        organizationId: true,
      },
    });
    const byType = {};
    for (const r of rep) byType[r.identityType] = (byType[r.identityType] || 0) + 1;
    // Only canonical device/session/fingerprint identity rows count as
    // device identities. Legacy IP-keyed reputation rows (identityType null
    // or LEGACY_IP) are historical IP network records, never device bans.
    const looksLikeIpSubject = (key) =>
      key.startsWith("IP:") || /^\d{1,3}(\.\d{1,3}){3}$/.test(key) || (key.includes(":") && !/^(DEVICE_ID|DEVICE_FINGERPRINT|SESSION_ID):/.test(key));
    const canonicalRows = rep.filter((r) => r.identityType && CANONICAL_IDENTITY_TYPES.has(r.identityType));
    const legacyRows = rep.filter((r) => !r.identityType || !CANONICAL_IDENTITY_TYPES.has(r.identityType));
    const ipValued = canonicalRows.filter((r) => looksLikeIpSubject(String(r.subjectKey || ""))).length;
    const legacyIpRows = legacyRows.filter((r) => looksLikeIpSubject(String(r.subjectKey || "")) || r.identityType === "LEGACY_IP").length;
    out.reputation = {
      rows: rep.length,
      byIdentityType: byType,
      canonicalRows: canonicalRows.length,
      legacyRows: legacyRows.length,
      legacyIpRows,
      banned: rep.filter((r) => r.banStatus && r.banStatus !== "NONE").length,
      ipValuedSubjectKeys: ipValued,
      note: "ipValuedSubjectKeys counts only canonical DEVICE_ID/DEVICE_FINGERPRINT/SESSION_ID rows whose subjectKey looks like an IP; legacy IP rows are reported separately as legacyIpRows.",
      organizationScoped: [...new Set(rep.map((r) => r.organizationId))].every((id) => id === orgId),
    };

    out.behavior = {};
    try {
      out.behavior.ingestBatches = await db.behaviorIngestBatch.count({ where: { serverId } });
      out.behavior.dailyStats = await db.behaviorDailyStat.count({ where: { serverId } });
      out.behavior.pageStats = await db.behaviorPageStat.count({ where: { serverId } });
      out.behavior.clickStats = await db.behaviorClickStat.count({ where: { serverId } });
      out.behavior.transitionStats = await db.behaviorTransitionStat.count({ where: { serverId } });
    } catch (err) {
      out.behavior.error = String(err?.message || err);
    }
    return out;
  } catch (err) {
    return { available: false, reason: "DB_QUERY_FAILED", error: String(err?.message || err), collectedAt: nowIso() };
  }
}

// ------------------------------------------------------------------
// Reuse-mode owner token (lab-only, never logged or persisted in results)
// ------------------------------------------------------------------

let cachedPermissionCatalog = null;
export function mintOwnerToken({ ownerId, organizationId, email, jwtSecret }) {
  if (!ownerId || !organizationId || !jwtSecret) return null;
  try {
    if (!cachedPermissionCatalog) {
      const json = execSync(
        'npx tsx -e "import { PERMISSION_CATALOG } from \'./src/lib/permissions.ts\'; console.log(JSON.stringify(PERMISSION_CATALOG));"',
        { cwd: path.join(LAB_ROOT, "backend"), encoding: "utf8", timeout: 60_000 },
      ).trim();
      cachedPermissionCatalog = JSON.parse(json);
    }
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(
      JSON.stringify({
        id: ownerId,
        email: email || "e2e-owner@falvex-lab.test",
        role: "OWNER",
        organizationId,
        permissions: cachedPermissionCatalog,
        tokenVersion: 0,
        iat: now,
        exp: now + 3600 * 2,
      }),
    ).toString("base64url");
    const sig = crypto.createHmac("sha256", jwtSecret).update(`${header}.${body}`).digest("base64url");
    return `${header}.${body}.${sig}`;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// Filesystem helpers (lab-created artifacts only)
// ------------------------------------------------------------------

export function modelDirForOrg(config, orgId) {
  return path.join(config.aiModelStoreDir, `org_${orgId}`);
}

export function pathExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function removeRunModelDir(config, orgId) {
  const dir = modelDirForOrg(config, orgId);
  const store = path.resolve(config.aiModelStoreDir);
  const resolved = path.resolve(dir);
  if (!resolved.startsWith(store + path.sep)) {
    return { removed: false, reason: "path_outside_model_store" };
  }
  if (!/^org_[0-9a-f-]{36}$/i.test(path.basename(resolved))) {
    return { removed: false, reason: "not_an_org_model_dir" };
  }
  if (!fs.existsSync(resolved)) return { removed: false, reason: "not_found" };
  fs.rmSync(resolved, { recursive: true, force: true });
  return { removed: true, path: path.relative(LAB_ROOT, resolved) };
}
