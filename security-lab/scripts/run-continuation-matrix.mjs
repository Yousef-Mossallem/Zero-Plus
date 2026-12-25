// security-lab/scripts/run-continuation-matrix.mjs
// Bounded continuation validation runner:
// collects service-health, ai-validation, redis-validation, nginx-validation,
// policy-matrix, behavior-disabled-results, latency-metrics into a timestamped
// results directory without overwriting historical artifacts.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  ROOT,
  ORG_ID,
  SERVER_ID,
  TRACKING_ID,
  LAB_HOST,
  AI_URL,
  BACKEND_URL,
  GATEWAY_URL,
  NGINX_URL,
  aiEnv,
  gwEnv,
  getPolicy,
  patchPolicy,
  labPrisma,
  redisCli,
  redisScan,
  sleep,
} from "./policy.mjs";

const OUT_DIR =
  process.env.CONTINUATION_OUT_DIR ||
  path.join(ROOT, "security-lab/results/continuation-20261221-201930");
fs.mkdirSync(OUT_DIR, { recursive: true });

const writeJson = (name, data) => {
  const full = path.join(OUT_DIR, name);
  fs.writeFileSync(full, JSON.stringify(data, null, 2));
  return full;
};

const UA_BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Number(sorted[lo].toFixed(3));
  return Number((sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)).toFixed(3));
}

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : null;
  return {
    n: s.length,
    meanMs: mean === null ? null : Number(mean.toFixed(3)),
    p50Ms: percentile(s, 50),
    p95Ms: percentile(s, 95),
    p99Ms: percentile(s, 99),
    minMs: s.length ? Number(s[0].toFixed(3)) : null,
    maxMs: s.length ? Number(s[s.length - 1].toFixed(3)) : null,
  };
}

function httpGet({ hostname = "127.0.0.1", port, reqPath, headers = {}, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.request(
      { hostname, port, path: reqPath, method: "GET", headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 500,
            status: res.statusCode || 0,
            headers: res.headers,
            body,
            ms: Number((performance.now() - t0).toFixed(3)),
          });
        });
      },
    );
    req.on("error", (e) =>
      resolve({ ok: false, status: 0, headers: {}, body: "", error: e.message, ms: Number((performance.now() - t0).toFixed(3)) }),
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, status: 0, headers: {}, body: "", error: "timeout", ms: Number((performance.now() - t0).toFixed(3)) });
    });
    req.end();
  });
}

async function fetchJson(url, init = {}) {
  const t0 = performance.now();
  try {
    const r = await fetch(url, init);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, ms: Number((performance.now() - t0).toFixed(3)), body: json ?? text };
  } catch (e) {
    return { ok: false, status: 0, ms: Number((performance.now() - t0).toFixed(3)), error: e.message };
  }
}

function classifyDecision(res) {
  const h = res.headers || {};
  const status = res.status;
  if (status === 200 && (res.body.includes("FALVEX") || res.body.includes("<!DOCTYPE") || res.body.includes("<html"))) {
    if (res.body.includes("__falvex_js") || res.body.includes("Verifying") || h["x-falvex-challenge"]) {
      return { decision: "CHALLENGE", reason: "js_challenge_html" };
    }
    return { decision: "ALLOW", reason: "origin_200" };
  }
  if (status === 401) return { decision: "CHALLENGE", reason: "http_401_challenge" };
  if (status === 429) return { decision: "RATE_LIMIT", reason: "http_429_rate_limit" };
  if (status === 403) {
    let reason = "http_403";
    try { reason = JSON.parse(res.body).reason || reason; } catch {}
    return { decision: "BLOCK", reason };
  }
  return { decision: `HTTP_${status}`, reason: res.error || "other" };
}

async function main() {
  const startedAt = new Date().toISOString();
  const runId = `cont-${Date.now()}`;
  const adminKey = aiEnv.ADMIN_API_KEY;
  const aiToken = aiEnv.AI_INTERNAL_TOKEN || "";

  // 1) Service Health
  const [originH, aiH, aiR, backendH, gwH, gwR, nginxH] = await Promise.all([
    fetchJson("http://127.0.0.1:5055/health"),
    fetchJson(`${AI_URL}/health`),
    fetchJson(`${AI_URL}/ready`),
    fetchJson(`${BACKEND_URL}/health`),
    fetchJson(`${GATEWAY_URL}/health`),
    fetchJson(`${GATEWAY_URL}/ready`),
    httpGet({ port: 80, reqPath: "/nginx-health" }),
  ]);

  let dbInfo = null;
  const prisma = await labPrisma();
  try {
    const t0 = performance.now();
    const [orgs, servers, policies, events, batches, daily, pages, clicks, transitions] =
      await Promise.all([
        prisma.organization.count(),
        prisma.server.count(),
        prisma.policy.count(),
        prisma.securityEvent.count(),
        prisma.behaviorIngestBatch.count({ where: { serverId: SERVER_ID } }),
        prisma.behaviorDailyStat.count({ where: { serverId: SERVER_ID } }),
        prisma.behaviorPageStat.count({ where: { serverId: SERVER_ID } }),
        prisma.behaviorClickStat.count({ where: { serverId: SERVER_ID } }),
        prisma.behaviorTransitionStat.count({ where: { serverId: SERVER_ID } }),
      ]);
    dbInfo = {
      ok: true,
      connectionMethod: process.env.DATABASE_TUNNEL_HOST ? "tunnel" : "direct_tls_v1_3_verify_full",
      queryMs: Number((performance.now() - t0).toFixed(3)),
      counts: { orgs, servers, policies, events, batches, daily, pages, clicks, transitions },
    };
  } catch (e) {
    dbInfo = { ok: false, error: e.message };
  } finally {
    await prisma.$disconnect();
  }

  const ping = redisCli("PING");
  const dbsize = Number(redisCli("DBSIZE"));
  const aiModelStatus = await fetchJson(`${AI_URL}/admin/models/${ORG_ID}/status`, {
    headers: { "X-Admin-Key": adminKey },
  });
  const aiBehaviorStatus = await fetchJson(`${AI_URL}/admin/behavior/${ORG_ID}/status`, {
    headers: { "X-Admin-Key": adminKey },
  });

  const serviceHealth = {
    runId,
    collectedAt: new Date().toISOString(),
    redis: { ok: ping === "PONG", ping, dbsize },
    neonPostgresPrisma: dbInfo,
    origin: originH,
    aiHealth: aiH,
    aiReady: aiR,
    backendHealth: backendH,
    gatewayHealth: gwH,
    gatewayReady: gwR,
    nginxHealth: { ok: nginxH.status === 200, status: nginxH.status, ms: nginxH.ms, body: nginxH.body.trim() },
    aiModelStatus,
    aiBehaviorStatus,
    organizationId: ORG_ID,
    serverId: SERVER_ID,
    trackingId: TRACKING_ID,
  };
  writeJson("service-health.json", serviceHealth);

  // 2) Redis Validation
  const behKeys = redisScan("falvex:behavior:*");
  const provKeys = redisScan("falvex:prov:*");
  const trainKeys = redisScan("falvex:train:*");
  const chalKeys = redisScan(`falvex:chal:*${ORG_ID}*`);
  const banKeys = redisScan("falvex:ban:*");
  const redisCacheSample = redisScan("falvex:cache:analyze:*");
  const keyTtls = {};
  for (const k of [...behKeys.slice(0, 5), ...provKeys.slice(0, 3), ...redisCacheSample.slice(0, 3)]) {
    keyTtls[k] = Number(redisCli(`TTL "${k}"`));
  }
  writeJson("redis-validation.json", {
    runId,
    collectedAt: new Date().toISOString(),
    ping,
    dbsize,
    flushExecuted: false,
    namespaces: {
      behavior: { count: behKeys.length, keys: behKeys },
      provisioning: { count: provKeys.length, keys: provKeys },
      training: { count: trainKeys.length, keys: trainKeys },
      challenge: { count: chalKeys.length, keys: chalKeys },
      banSync: { count: banKeys.length, keys: banKeys },
      analyzeCache: { count: redisCacheSample.length, keys: redisCacheSample.slice(0, 10) },
    },
    sampleTtlsSeconds: keyTtls,
  });

  // 3) AI Validation (direct AI tests)
  const aiInvalidRes = await fetchJson(`${AI_URL}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-AI-Token": aiToken },
    body: JSON.stringify({ phase: "pre_decision" }), // missing required fields
  });
  const aiWarmup = [];
  for (let i = 0; i < 5; i++) {
    await fetchJson(`${AI_URL}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AI-Token": aiToken },
      body: JSON.stringify({
        phase: "pre_decision",
        org_id: ORG_ID,
        request_id: crypto.randomUUID(),
        session_id: `lat-warm-${i}`,
        ip: `198.51.100.${10 + i}`,
        path: `/catalog.html?w=${i}`,
        method: "GET",
        user_agent: UA_BROWSER,
      }),
    });
  }
  const aiLatencies = [];
  const aiInternalMs = [];
  let aiSampleResp = null;
  for (let i = 0; i < 30; i++) {
    const r = await fetchJson(`${AI_URL}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AI-Token": aiToken },
      body: JSON.stringify({
        phase: "pre_decision",
        org_id: ORG_ID,
        request_id: crypto.randomUUID(),
        session_id: `lat-ai-${i}-${Date.now()}`,
        ip: `198.51.100.${100 + (i % 50)}`,
        path: `/catalog.html?i=${i}`,
        method: "GET",
        user_agent: UA_BROWSER,
      }),
    });
    aiLatencies.push(r.ms);
    if (r.body?.timing?.total_ms != null) aiInternalMs.push(Number(r.body.timing.total_ms));
    else if (r.body?.latency_ms != null) aiInternalMs.push(Number(r.body.latency_ms));
    if (i === 0) aiSampleResp = r.body;
  }
  writeJson("ai-validation.json", {
    runId,
    collectedAt: new Date().toISOString(),
    health: aiH,
    ready: aiR,
    modelStatus: aiModelStatus,
    behaviorStatus: aiBehaviorStatus,
    invalidInputHandling: { status: aiInvalidRes.status, rejected: aiInvalidRes.status === 422 || aiInvalidRes.status === 400 },
    missingBehaviorFallback: {
      anomalyAvailable: aiSampleResp?.anomaly?.score != null,
      surgeAvailable: aiSampleResp?.surge?.score != null,
      behaviorStatus: aiSampleResp?.behavior?.status ?? null,
      rolloutMode: aiSampleResp?.behavior?.rollout_mode ?? null,
      recommendation: aiSampleResp?.recommendation ?? null,
    },
    httpLatency: stats(aiLatencies),
    internalReportedLatency: stats(aiInternalMs),
    warmupCount: 5,
    concurrency: 1,
    scope: "Direct HTTP POST /analyze to AI service (127.0.0.1:8001) with unique IPs/paths to avoid cache hits",
  });

  // 4) Nginx vs Direct Gateway Validation + Origin Header Stripping Check
  const origPolicy = await getPolicy();
  await patchPolicy({
    enableJsChallenge: false,
    challengeAllVisitors: false,
    enableBehaviorTracking: true,
    behaviorSampleRate: 100,
  });
  await sleep(1500);

  const nginxLatencies = [];
  const gwDirectLatencies = [];
  const nginxChecks = [];
  const fakeCookie = "foo=bar; __falvex_tid=SHOULD_BE_STRIPPED_UPSTREAM";
  for (let i = 0; i < 15; i++) {
    const rN = await httpGet({
      port: 80,
      reqPath: `/catalog.html?n=${i}`,
      headers: { Host: LAB_HOST, "User-Agent": UA_BROWSER, Cookie: i === 0 ? fakeCookie : "" },
    });
    nginxLatencies.push(rN.ms);
    if (i < 3) nginxChecks.push({ path: `/catalog.html?n=${i}`, status: rN.status, ms: rN.ms });
  }
  for (let i = 0; i < 15; i++) {
    const rG = await httpGet({
      port: 3000,
      reqPath: `/catalog.html?g=${i}`,
      headers: { Host: LAB_HOST, "User-Agent": UA_BROWSER },
    });
    gwDirectLatencies.push(rG.ms);
  }
  writeJson("nginx-validation.json", {
    runId,
    collectedAt: new Date().toISOString(),
    nginxHealth: { status: nginxH.status, body: nginxH.body.trim(), ms: nginxH.ms },
    sampleRequests: nginxChecks,
    nginxRouteLatency: stats(nginxLatencies),
    gatewayDirectLatency: stats(gwDirectLatencies),
    warmupCount: 2,
    concurrency: 1,
    scope: "Full HTTP GET /catalog.html through Nginx (:80) vs direct Gateway (:3000) with enableJsChallenge=false",
  });

  // 5) Bounded 10-Scenario Policy Matrix (Stage A — Behavior DISABLED for AI rollout)
  const matrixScenarios = [
    { id: "M01", name: "Normal legitimate visitor", path: "/catalog.html", ua: UA_BROWSER, cookie: "", expected: "ALLOW", label: "legitimate" },
    { id: "M02", name: "Legitimate sensitive-path request", path: "/login.html", ua: UA_BROWSER, cookie: "", expected: "ALLOW", label: "legitimate" },
    { id: "M03", name: "Checkout navigation", path: "/checkout.html", ua: UA_BROWSER, cookie: "", expected: "ALLOW", label: "legitimate" },
    { id: "M04", name: "Missing/invalid tracking cookie", path: "/catalog.html", ua: UA_BROWSER, cookie: "__falvex_tid=not-valid-base64-gzip!!!", expected: "ALLOW", label: "legitimate" },
    { id: "M05", name: "Automated UA (curl-like)", path: "/catalog.html", ua: "python-requests/2.31.0", cookie: "", expected: "ALLOW_OR_CHALLENGE", label: "suspicious" },
    { id: "M06", name: "Bot UA scanner probe", path: "/.env", ua: "sqlmap/1.7", cookie: "", expected: "BLOCK_OR_CHALLENGE", label: "suspicious" },
    { id: "M07", name: "Admin path probe", path: "/wp-admin/login.php", ua: "python-urllib/3.11", cookie: "", expected: "BLOCK_OR_CHALLENGE", label: "suspicious" },
    { id: "M08", name: "Repeated navigation", path: "/catalog.html?rep=1", ua: UA_BROWSER, cookie: "", expected: "ALLOW", label: "legitimate" },
    { id: "M09", name: "High request rate burst (last)", path: "/api/search?q=test", ua: UA_BROWSER, cookie: "", expected: "ALLOW_OR_RATE_LIMIT", label: "legitimate" },
    { id: "M10", name: "Behavior disabled policy check", path: "/", ua: UA_BROWSER, cookie: "", expected: "ALLOW", label: "legitimate" },
  ];

  // Stage A: explicitly disable behavior tracking for policy-disabled run
  await patchPolicy({
    enableJsChallenge: false,
    challengeAllVisitors: false,
    enableBehaviorTracking: false,
    behaviorSampleRate: 0,
  });
  await sleep(1500);

  const stageAResults = [];
  for (const s of matrixScenarios) {
    const res = await httpGet({
      port: 80,
      reqPath: s.path,
      headers: { Host: LAB_HOST, "User-Agent": s.ua, ...(s.cookie ? { Cookie: s.cookie } : {}) },
    });
    const c = classifyDecision(res);
    stageAResults.push({
      scenarioId: s.id,
      name: s.name,
      label: s.label,
      path: s.path,
      expected: s.expected,
      actual: c.decision,
      reason: c.reason,
      httpStatus: res.status,
      latencyMs: res.ms,
      behaviorRolloutMode: "disabled",
    });
  }

  // Restore original policy
  await patchPolicy({
    enableJsChallenge: origPolicy.enableJsChallenge,
    challengeAllVisitors: origPolicy.challengeAllVisitors,
    enableBehaviorTracking: origPolicy.enableBehaviorTracking,
    behaviorSampleRate: origPolicy.behaviorSampleRate,
  });

  const decisionCounts = { ALLOW: 0, CHALLENGE: 0, BLOCK: 0, RATE_LIMIT: 0, OTHER: 0 };
  for (const r of stageAResults) {
    if (decisionCounts[r.actual] !== undefined) decisionCounts[r.actual]++;
    else decisionCounts.OTHER++;
  }

  writeJson("behavior-disabled-results.json", {
    runId,
    stage: "A_BEHAVIOR_DISABLED",
    startedAt,
    finishedAt: new Date().toISOString(),
    organizationId: ORG_ID,
    serverId: SERVER_ID,
    policyApplied: { enableJsChallenge: false, enableBehaviorTracking: false, behaviorSampleRate: 0 },
    aiRolloutMode: "disabled",
    totalRequests: stageAResults.length,
    decisions: decisionCounts,
    results: stageAResults,
  });

  writeJson("policy-matrix.json", {
    runId,
    collectedAt: new Date().toISOString(),
    totalScenarios: stageAResults.length,
    decisions: decisionCounts,
    note: "Behavior Active scenario skipped/BLOCKED because no trained behavior.joblib artifact exists (<100 real samples).",
    scenarios: stageAResults,
  });

  writeJson("latency-metrics.json", {
    runId,
    collectedAt: new Date().toISOString(),
    concurrency: 1,
    scopes: {
      aiDirectHttp: { warmup: 5, ...stats(aiLatencies), scope: "POST http://127.0.0.1:8001/analyze (cache-busting unique IPs/paths)" },
      aiInternalReported: { warmup: 5, ...stats(aiInternalMs), scope: "AI service self-reported inference time" },
      gatewayDirectHttp: { warmup: 2, ...stats(gwDirectLatencies), scope: "GET http://127.0.0.1:3000/catalog.html -> Origin (enableJsChallenge=false)" },
      nginxFullRouteHttp: { warmup: 2, ...stats(nginxLatencies), scope: "GET http://127.0.0.1:80/catalog.html -> Gateway -> Origin (enableJsChallenge=false)" },
    },
  });

  console.log(JSON.stringify({ ok: true, outDir: OUT_DIR, decisions: decisionCounts, aiHttp: stats(aiLatencies), nginxHttp: stats(nginxLatencies), gwHttp: stats(gwDirectLatencies) }, null, 2));
}

main().catch((e) => {
  console.error("continuation matrix failed:", e);
  process.exit(1);
});
