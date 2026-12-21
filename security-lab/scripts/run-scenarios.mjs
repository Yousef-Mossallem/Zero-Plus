// security-lab/scripts/run-scenarios.mjs
// Executes controlled local security scenarios against Nginx -> Gateway -> Origin
// and collects exact Gateway decision-boundary latency from /internal/benchmark/records.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const RESULTS_DIR = path.join(ROOT, "security-lab/results");

const phaseArg = process.argv[2] || "disabled"; // "disabled" | "enabled"
const samplesArg = Number(process.argv[3] || 5); // repeated requests per scenario
const THROUGH_NGINX = process.env.LAB_BYPASS_NGINX !== "1";

function loadEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const gwEnv = loadEnv(path.join(ROOT, "gateway/.env"));
const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const labState = JSON.parse(fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"));
const scenariosConfig = JSON.parse(fs.readFileSync(path.join(ROOT, "security-lab/config/scenarios.json"), "utf8"));

const BASE_URL = THROUGH_NGINX ? "http://127.0.0.1" : "http://127.0.0.1:3000";
const GATEWAY_INTERNAL = "http://127.0.0.1:3000";
const BACKEND_URL = "http://127.0.0.1:4000";
const DOMAIN = labState.domain;
const GW_KEY = gwEnv.GATEWAY_INTERNAL_SECRET || backendEnv.GATEWAY_SECRET;

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function stats(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) {
    return { count: 0, min: null, max: null, mean: null, p50: null, p90: null, p95: null, p99: null, stddev: null };
  }
  const sum = nums.reduce((a, b) => a + b, 0);
  const mean = sum / nums.length;
  const variance = nums.reduce((a, b) => a + (b - mean) ** 2, 0) / nums.length;
  const r = (n) => Math.round(n * 1000) / 1000;
  return {
    count: nums.length,
    min: r(nums[0]),
    max: r(nums[nums.length - 1]),
    mean: r(mean),
    p50: r(percentile(nums, 50)),
    p90: r(percentile(nums, 90)),
    p95: r(percentile(nums, 95)),
    p99: r(percentile(nums, 99)),
    stddev: r(Math.sqrt(variance)),
  };
}

async function resetBenchmarkBuffer() {
  await fetch(`${GATEWAY_INTERNAL}/internal/benchmark/reset`, {
    method: "POST",
    headers: { "X-Gateway-Key": GW_KEY },
  });
}

async function fetchBenchmarkRecords() {
  const res = await fetch(`${GATEWAY_INTERNAL}/internal/benchmark/records?limit=10000`, {
    headers: { "X-Gateway-Key": GW_KEY },
  });
  const json = await res.json();
  return Array.isArray(json.data) ? json.data : [];
}

async function flushRedisRateLimitsAndBans() {
  const { execSync } = await import("node:child_process");
  // Remove only transient test keys without wiping AI provisioning state
  try {
    const out = execSync(
      'docker exec zeroplus-redis redis-cli --scan --pattern "zp:gw:*"',
      { encoding: "utf8" },
    );
    const keys = out.split(/\r?\n/).filter((k) => /rl:|rate:|ban:|chal:/i.test(k));
    for (const k of keys) {
      execSync(`docker exec zeroplus-redis redis-cli DEL "${k}"`, { stdio: "ignore" });
    }
  } catch {
    // ignore
  }
}

async function sendScenarioRequest(scenario, idx, syntheticIp) {
  const corrId = `${phaseArg}-${scenario.id}-${idx}-${crypto.randomUUID().slice(0, 8)}`;
  const targetUrl = new URL(BASE_URL);
  const bodyStr = scenario.body ? JSON.stringify(scenario.body) : null;
  const headers = {
    Host: DOMAIN,
    "User-Agent":
      scenario.userAgent ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    Accept: "text/html,application/json,*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "X-Forwarded-For": syntheticIp,
    "X-Real-IP": syntheticIp,
    "X-ZP-Test-Scenario": scenario.id,
    "X-ZP-Correlation-Id": corrId,
  };
  if (bodyStr !== null) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(bodyStr);
  }
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port || 80),
        path: scenario.path,
        method: scenario.method,
        headers,
        timeout: 15000,
      },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => {
          resolve({
            corrId,
            httpStatus: res.statusCode || 0,
            endToEndMs: Math.round((performance.now() - t0) * 1000) / 1000,
            error: null,
            syntheticIp,
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({
        corrId,
        httpStatus: 0,
        endToEndMs: Math.round((performance.now() - t0) * 1000) / 1000,
        error: err.message,
        syntheticIp,
      });
    });
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

async function run() {
  const runId = `run-${phaseArg}-${Date.now()}`;
  console.log(`[Lab] Starting phase="${phaseArg}" samples=${samplesArg} via=${BASE_URL} runId=${runId}`);

  // Clear previous benchmark buffer
  await resetBenchmarkBuffer();
  await flushRedisRateLimitsAndBans();

  // Warmup single request so policy cache is warm and doesn't skew cold stats
  await sendScenarioRequest(
    { id: "warmup", method: "GET", path: "/styles.css" },
    0,
    "198.51.100.1",
  );
  await resetBenchmarkBuffer();

  const perScenarioHttp = [];

  for (let sIdx = 0; sIdx < scenariosConfig.scenarios.length; sIdx++) {
    const sc = scenariosConfig.scenarios[sIdx];
    const results = [];
    for (let i = 0; i < samplesArg; i++) {
      // Unique synthetic RFC 5737 TEST-NET-2 IP per sample for clean per-scenario isolation
      const syntheticIp = `198.51.100.${20 + ((sIdx * 10 + i) % 200)}`;
      const r = await sendScenarioRequest(sc, i, syntheticIp);
      results.push(r);
      await new Promise((res) => setTimeout(res, 60));
    }
    perScenarioHttp.push({ scenario: sc, requests: results });
  }

  // Group D — Controlled Rate-limit burst test (same synthetic IP, bounded to 15 requests)
  const rlScenario = {
    id: "ratelimit-burst",
    group: "D-rate-limit",
    method: "GET",
    path: "/api/products",
    expectedClass: "rate_limit_test",
    expectedDecision: "ALLOW_THEN_LIMIT",
  };
  const rlResults = [];
  for (let i = 0; i < 15; i++) {
    const r = await sendScenarioRequest(rlScenario, i, "198.51.100.250");
    rlResults.push(r);
  }
  perScenarioHttp.push({ scenario: rlScenario, requests: rlResults });

  // Group E — Fingerprint / identity variation (stable vs changed UA)
  const fpStableScenario = {
    id: "identity-stable-ua",
    group: "E-identity",
    method: "GET",
    path: "/",
    expectedClass: "legitimate",
    expectedDecision: "ALLOW",
  };
  const fpResults = [];
  for (let i = 0; i < 3; i++) {
    fpResults.push(await sendScenarioRequest(fpStableScenario, i, "198.51.100.240"));
  }
  perScenarioHttp.push({ scenario: fpStableScenario, requests: fpResults });

  // Collect exact Gateway decision benchmark records
  await new Promise((r) => setTimeout(r, 200));
  const records = await fetchBenchmarkRecords();
  const byCorr = new Map(records.map((r) => [r.correlationId, r]));

  // Aggregate per scenario + confusion matrix
  let tp = 0, fp = 0, tn = 0, fn = 0;
  let legitTotal = 0, legitAllow = 0, legitBlock = 0, legitChallenge = 0, legitOther = 0;
  let suspTotal = 0, suspAllow = 0, suspBlock = 0, suspChallenge = 0, suspMonitor = 0, suspRateLimit = 0;

  const scenarioSummaries = [];
  const allTotalMs = [];
  const aiInvokedTotalMs = [];
  const aiNotInvokedTotalMs = [];
  const aiCallOnlyMs = [];
  const challengeTotalMs = [];

  for (const item of perScenarioHttp) {
    const sc = item.scenario;
    const counts = { ALLOW: 0, BLOCK: 0, CHALLENGE: 0, RATE_LIMIT: 0, MONITOR: 0, OTHER: 0 };
    const httpCounts = {};
    const gwMs = [];
    const aiMs = [];
    const e2eMs = [];
    let aiInvokedCount = 0;
    let aiOkCount = 0;
    let aiFailCount = 0;
    let aiTimeoutCount = 0;
    let errors = 0;

    for (const req of item.requests) {
      if (req.error) errors++;
      httpCounts[req.httpStatus] = (httpCounts[req.httpStatus] || 0) + 1;
      e2eMs.push(req.endToEndMs);

      const rec = byCorr.get(req.corrId);
      const decision = rec?.decision || (req.httpStatus === 403 ? "BLOCK" : req.httpStatus === 401 ? "CHALLENGE" : req.httpStatus === 429 ? "RATE_LIMIT" : req.httpStatus >= 200 && req.httpStatus < 400 ? "ALLOW" : "OTHER");
      if (counts[decision] !== undefined) counts[decision]++;
      else counts.OTHER++;

      if (rec) {
        gwMs.push(rec.gatewayTotalMs);
        allTotalMs.push(rec.gatewayTotalMs);
        if (rec.aiInvoked) {
          aiInvokedCount++;
          aiInvokedTotalMs.push(rec.gatewayTotalMs);
          if (rec.stages.aiMs != null) {
            aiMs.push(rec.stages.aiMs);
            aiCallOnlyMs.push(rec.stages.aiMs);
          }
          if (rec.aiStatus === "ok") aiOkCount++;
          else if (rec.aiStatus === "timeout") aiTimeoutCount++;
          else if (rec.aiStatus === "failed") aiFailCount++;
        } else {
          aiNotInvokedTotalMs.push(rec.gatewayTotalMs);
        }
        if (rec.challengeIssued) {
          challengeTotalMs.push(rec.gatewayTotalMs);
        }
      }

      if (sc.expectedClass === "legitimate") {
        legitTotal++;
        if (decision === "ALLOW") { legitAllow++; tn++; }
        else if (decision === "BLOCK") { legitBlock++; fp++; }
        else if (decision === "CHALLENGE") { legitChallenge++; fp++; }
        else { legitOther++; }
      } else if (sc.expectedClass === "suspicious") {
        suspTotal++;
        if (decision === "BLOCK") { suspBlock++; tp++; }
        else if (decision === "CHALLENGE") { suspChallenge++; tp++; }
        else if (decision === "RATE_LIMIT") { suspRateLimit++; tp++; }
        else if (decision === "MONITOR") { suspMonitor++; fn++; }
        else if (decision === "ALLOW") { suspAllow++; fn++; }
        else { fn++; }
      }
    }

    scenarioSummaries.push({
      id: sc.id,
      group: sc.group,
      method: sc.method,
      path: sc.path,
      expectedClass: sc.expectedClass,
      expectedDecision: sc.expectedDecision,
      totalRequests: item.requests.length,
      errors,
      httpCounts,
      decisions: counts,
      ai: { invoked: aiInvokedCount, ok: aiOkCount, failed: aiFailCount, timeout: aiTimeoutCount },
      gatewayDecisionLatencyMs: stats(gwMs),
      aiCallLatencyMs: stats(aiMs),
      endToEndWithOriginMs: stats(e2eMs),
    });
  }

  const pct = (n, d) => (d > 0 ? Math.round((n / d) * 10000) / 100 : null);

  const output = {
    runId,
    timestamp: new Date().toISOString(),
    behaviorPhase: phaseArg,
    via: THROUGH_NGINX ? "nginx->gateway->origin" : "gateway->origin",
    domain: DOMAIN,
    samplesPerScenario: samplesArg,
    totalBenchmarkRecords: records.length,
    accuracy: {
      legitimate: {
        total: legitTotal,
        allow: legitAllow,
        block: legitBlock,
        challenge: legitChallenge,
        other: legitOther,
        acceptanceRatePct: pct(legitAllow, legitTotal),
        falsePositiveRateTotalPct: pct(legitBlock + legitChallenge, legitTotal),
        falsePositiveBlockRatePct: pct(legitBlock, legitTotal),
        falsePositiveChallengeRatePct: pct(legitChallenge, legitTotal),
      },
      suspicious: {
        total: suspTotal,
        allow: suspAllow,
        monitor: suspMonitor,
        rateLimit: suspRateLimit,
        challenge: suspChallenge,
        block: suspBlock,
        detectionRatePct: pct(suspBlock + suspChallenge + suspRateLimit, suspTotal),
        falseNegativeAllowRatePct: pct(suspAllow, suspTotal),
        falseNegativeTotalRatePct: pct(fn, suspTotal),
      },
      confusionMatrix: { tp, fp, tn, fn },
    },
    latencySummaryMs: {
      allRequestsGatewayDecision: stats(allTotalMs),
      aiInvokedGatewayDecision: stats(aiInvokedTotalMs),
      aiNotInvokedGatewayDecision: stats(aiNotInvokedTotalMs),
      aiCallOnly: stats(aiCallOnlyMs),
      challengeIssuedGatewayDecision: stats(challengeTotalMs),
    },
    scenarios: scenarioSummaries,
    rawRecords: records,
  };

  const outFile = path.join(
    RESULTS_DIR,
    phaseArg === "enabled" ? "behavior-enabled-results.json" : "behavior-disabled-results.json",
  );
  fs.writeFileSync(outFile, JSON.stringify(output, null, 2));
  console.log(`[Lab] Saved ${outFile}`);
  console.log(JSON.stringify({
    runId,
    behaviorPhase: phaseArg,
    totalBenchmarkRecords: records.length,
    accuracy: output.accuracy,
    latencySummaryMs: output.latencySummaryMs,
  }, null, 2));
}

run().catch((err) => {
  console.error("[Lab] Scenario run failed:", err);
  process.exit(1);
});
