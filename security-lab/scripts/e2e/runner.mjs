// security-lab/scripts/e2e/runner.mjs
// ==================================================================
// FALVEX — ONE AUTHORITATIVE FULL-SYSTEM E2E ENTRYPOINT
//
//   Test Browser / Client -> Nginx (TLS) -> Gateway -> Backend / AI -> Origin
//
// Phases:
//   00 environment/config validation
//   01 service & topology verification
//   02 dynamic organization/server provisioning (create or explicit reuse)
//   03 local website & browser tracking delivery
//   04 baseline traffic (behavior disabled)
//   05 behavior tracking & behavior AI (shadow invariance)
//   06 clearance enabled/disabled (runtime-detected, process-level)
//   07 identity & reputation (device/session/fingerprint/TLS/missing/IP separation)
//   08 policy variants + challenge lifecycle, then (after phase 09)
//      08-rate-limit and 08-ip-ban LAST (destructive shared-IP protection)
//   09 Nginx/Origin forwarding & request integrity
//   10 events, metrics, accounting, artifacts & report
//
// No test execution happens during maintenance/static validation tasks.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createConfig,
  sanitizeConfig,
  LAB_ROOT,
} from "./env.mjs";
import {
  BudgetExhaustedError,
  browserFetchScenario,
  classifyResponseBody,
  cleanupExactRunKeys,
  cleanupScopedRedisKeys,
  collectDbEvidence,
  createAiClient,
  createBackendClient,
  createDbClient,
  createGatewayClient,
  createHttp,
  createLedger,
  digestPrefix,
  ensureDir,
  finalizeUnmatchedEntries,
  instrumentBrowserPage,
  launchLabBrowser,
  matchBenchmarkRecords,
  mintOwnerToken,
  modelDirForOrg,
  nowIso,
  patchPolicyAndConfirm,
  pathExists,
  rawGatewayRequest,
  rawLabRequest,
  readState,
  redisCli,
  removeRunModelDir,
  sha256Hex,
  sleep,
  snapshotRedisKeys,
  summarizeCookies,
  writeJsonFile,
  writePrivateState,
} from "./helpers.mjs";
import {
  buildBaselineScenarios,
  buildIdentityBanScenarios,
  buildIdentityProbeDefinitions,
  buildIpBanScenarios,
  buildOriginValidationScenarios,
  buildPolicyScenarios,
  buildRateLimitScenarios,
} from "./matrix.mjs";
import {
  selectBaselineScenarios,
  selectIpBanScenarios,
  selectOriginScenarios,
  selectPolicyVariant,
  selectRateLimitScenarios,
} from "./profiles.mjs";
import {
  applyScenarioEvaluation,
  computeOverallVerdict,
  normalizePhaseStatus,
} from "./statuses.mjs";
import {
  parseRunnerArgs,
  runLayer0Validation,
  runnerHelpText,
  validateReportDirectory,
} from "./validation.mjs";
import { runLayer1Tests, runLayer2Integration } from "./layers.mjs";
import { runIsolatedClearancePhase } from "./clearance-processes.mjs";
import {
  PHASE_ORDER,
  PHASE_TITLES,
  computeSecurityAccuracy,
  phaseStatus,
  writeReportPackage,
} from "./report.mjs";
import { BASELINE_POLICY, provisionEnvironment } from "../bootstrap-final-e2e.mjs";

// Exact editable Policy fields from backend/src/modules/policies/policies.schema.ts
// (runner runs under plain node without tsx, so the list is mirrored here).
const POLICY_EDITABLE_FIELDS = Object.freeze([
  "allowMaxScore",
  "rateLimitMaxScore",
  "challengeMaxScore",
  "enableJsChallenge",
  "challengeAllVisitors",
  "passTokenTtlMinutes",
  "rateLimitRequests",
  "rateLimitWindowSec",
  "maxRequestsPerIp",
  "maxRequestsWindowSec",
  "banOnMaxRequests",
  "maxServerRps",
  "capacityWarnPercent",
  "autoBanAfterFails",
  "temporaryBanMinutes",
  "permanentBanScore",
  "enableAiAnomaly",
  "enableBehaviorTracking",
  "behaviorRetentionDays",
  "behaviorSampleRate",
  "behaviorExcludedPaths",
  "behaviorCollectMouse",
  "behaviorRequireConsent",
  "behaviorUseBeacon",
  "aiAdditionalMonthlyBudgetUsd",
]);

/** Project a resolved policy onto the PATCH-editable field set. */
function projectPolicyPatch(policy) {
  const out = {};
  if (!policy || typeof policy !== "object") return out;
  for (const key of POLICY_EDITABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(policy, key) && policy[key] !== undefined) {
      out[key] = policy[key];
    }
  }
  return out;
}

function policyEditableEquals(expectedPatch, actualPolicy) {
  if (!expectedPatch || !actualPolicy) return false;
  const actual = projectPolicyPatch(actualPolicy);
  for (const key of Object.keys(expectedPatch)) {
    if (JSON.stringify(actual[key]) !== JSON.stringify(expectedPatch[key])) return false;
  }
  return true;
}

function phaseStatusFromEntries(entries) {
  const statuses = entries.map((e) => e.scenarioStatus).filter(Boolean);
  if (!statuses.length) return "BLOCKED";
  if (statuses.includes("FAIL")) return "FAIL";
  if (statuses.every((s) => s === "PASS")) return "PASS";
  if (statuses.every((s) => s === "BLOCKED")) return "BLOCKED";
  return "PARTIAL";
}

/** Register planned scenarios so non-dispatched work is reported as NOT_RUN. */
function registerPlanned(ctx, sc, phaseOverride = null) {
  if (!sc || !sc.scenarioId) return;
  const phase = phaseOverride || sc.phase || null;
  if (!ctx.plannedScenarios.some((p) => p.phase === phase && p.scenarioId === sc.scenarioId)) {
    ctx.plannedScenarios.push({
      scenarioId: sc.scenarioId,
      phase,
      expectedDecision: sc.expectedDecision ?? null,
      expectedClass: sc.expectedClass ?? null,
      eligibleForAccuracy: sc.eligibleForAccuracy === true,
    });
  }
}

function addError(ctx, phase, err) {
  ctx.errors.push({
    phase: phase || "run",
    at: nowIso(),
    message: String(err?.message || err),
    name: err?.name || null,
  });
}

function addLimitation(ctx, phase, message) {
  ctx.limitations.push({ phase: phase || "run", at: nowIso(), message });
}

function countDecisions(entries) {
  const out = {};
  for (const e of entries) {
    const d = e.decision || "UNKNOWN";
    out[d] = (out[d] || 0) + 1;
  }
  return out;
}

function countScenarioStatuses(entries) {
  const out = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIPPED: 0, INVALID: 0, NOT_RUN: 0 };
  for (const e of entries) {
    const s = e.scenarioStatus;
    if (s && Object.prototype.hasOwnProperty.call(out, s)) out[s] += 1;
  }
  return out;
}

function summarizeCookiesSafe(cookies) {
  const s = summarizeCookies(cookies);
  return s;
}

function cookieValue(cookies, name) {
  const c = cookies.find((x) => x.name === name);
  return c ? c.value : null;
}

// ------------------------------------------------------------------
// Browser/page helpers
// ------------------------------------------------------------------

async function getBrowser(ctx) {
  if (!ctx.browserSession) {
    ctx.browserSession = await launchLabBrowser(ctx.config);
  }
  return ctx.browserSession;
}

async function closeBrowser(ctx) {
  if (ctx.browserSession) {
    await ctx.browserSession.browser.close().catch(() => {});
    ctx.browserSession = null;
  }
}

/**
 * Navigate to a public page. A real visitor browser solves the JS challenge
 * automatically; if the first navigation returns the challenge page, wait for
 * the script to solve and reload, retrying a bounded number of times.
 */
async function navigateUntilAllowed(page, url, { attempts = 3, waitMs = 2500 } = {}) {
  let last = { ok: false, status: 0, attempts: 0 };
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(waitMs);
      const status = resp ? resp.status() : 0;
      const inspect = async () =>
        page
          .evaluate(() => {
            const text = document.body ? document.body.innerText : "";
            const hasStore =
              text.includes("FALVEX Lab Store") ||
              text.includes("Product Catalog") ||
              text.includes("Simulated Checkout") ||
              text.includes("Simulated Login") ||
              Boolean(document.querySelector("#product-grid, #product-detail, #checkout-btn, #login-form, #load-products"));
            const html = document.documentElement ? document.documentElement.innerHTML : "";
            const hasChallengeScript =
              html.includes("falvex/challenge") || html.includes("falvex_jspass") || html.includes("javascript challenge");
            return { hasStore, hasChallengeScript, title: document.title || "", url: location.href };
          })
          .catch(() => ({ hasStore: false, hasChallengeScript: false, title: "", url: "" }));
      const info = await inspect();
      last = { status, ...info, attempts: i };
      if (status === 200 && info.hasStore && !info.hasChallengeScript) return { ...last, ok: true };
      // Give the challenge script time to POST the proof and reload.
      await page.waitForTimeout(1800);
      const after = await inspect();
      if (after.hasStore && !after.hasChallengeScript) {
        return { ...last, ...after, ok: true, solvedAfterWait: true };
      }
    } catch (err) {
      last = { ok: false, status: 0, attempts: i, error: String(err?.message || err) };
    }
  }
  return { ...last, ok: false };
}

async function createInstrumentedContext(ctx, { phase, identityLabel, collectorExtra = {} }) {
  const session = await getBrowser(ctx);
  const context = await session.newContext();
  const page = await context.newPage();
  const collector = { requests: [], responses: [], consoleErrors: [], ...collectorExtra };
  instrumentBrowserPage(page, {
    ledger: ctx.ledger,
    phase,
    identityLabel,
    publicHost: ctx.config.serverDomain,
    collector,
  });
  return { context, page, collector };
}

function recordUnmatchedBenchmarkRecords(ctx, records, claimedRecordSet) {
  if (!Array.isArray(records) || !records.length) return 0;
  const existing = new Set(
    ctx.unmatchedBenchmarkRecords.map((r) => `${r.ts || ""}|${r.correlationId || ""}|${r.method || ""}|${r.path || ""}|${r.decision || ""}`),
  );
  let added = 0;
  for (const r of records) {
    if (
      claimedRecordSet &&
      (claimedRecordSet.has(r) || (r.correlationId && claimedRecordSet.has(r.correlationId)))
    ) {
      continue;
    }
    const key = `${r.ts || ""}|${r.correlationId || ""}|${r.method || ""}|${r.path || ""}|${r.decision || ""}`;
    if (existing.has(key)) continue;
    existing.add(key);
    if (ctx.unmatchedBenchmarkRecords.length < 3000) {
      ctx.unmatchedBenchmarkRecords.push({
        ts: r.ts || null,
        correlationId: r.correlationId || null,
        scenario: r.scenario || null,
        method: r.method || null,
        path: r.path || null,
        status: r.status ?? null,
        decision: r.decision || null,
        lane: r.lane || null,
        aiInvoked: r.aiInvoked ?? null,
      });
      added += 1;
    }
  }
  return added;
}

async function matchPhase(ctx, phase, { includeDirect = false } = {}) {
  const recordsRes = await ctx.gateway.getBenchmarkRecords(5000);
  if (!recordsRes.ok) {
    addLimitation(ctx, phase, `Gateway benchmark records unavailable (HTTP ${recordsRes.status}${recordsRes.error ? `: ${recordsRes.error}` : ""}).`);
    const unmatchedEntries = ctx.ledger
      .byPhase(phase)
      .filter((e) => e.trafficClass === "controlled" && (includeDirect || e.directToGateway !== true));
    finalizeUnmatchedEntries(unmatchedEntries);
    for (const e of unmatchedEntries) applyScenarioEvaluation(e);
    return { ok: false, records: 0 };
  }
  const entries = ctx.ledger
    .byPhase(phase)
    .filter((e) => e.trafficClass === "controlled" && (includeDirect || e.directToGateway !== true));
  const protectedCorrelationIds = new Set(ctx.ledger.all().map((e) => e.requestId));
  matchBenchmarkRecords(entries, recordsRes.records, { protectedCorrelationIds });
  finalizeUnmatchedEntries(entries);
  for (const e of entries) applyScenarioEvaluation(e);
  const claimed = new Set();
  for (const e of ctx.ledger.all()) {
    if (e.benchmarkMatch?.matched) {
      if (e.benchmarkMatch.record) claimed.add(e.benchmarkMatch.record);
      if (e.benchmarkMatch.record?.correlationId) claimed.add(e.benchmarkMatch.record.correlationId);
      claimed.add(e.requestId);
    }
  }
  const unmatchedAdded = recordUnmatchedBenchmarkRecords(ctx, recordsRes.records, claimed);
  return { ok: true, records: recordsRes.records.length, unmatchedAdded };
}

/**
 * Controlled scenario batch. Uses stateless Node HTTPS through Nginx with a
 * fresh random __Host-falvex_did / __Host-falvex_sid cookie pair per batch and NEVER a
 * __falvex_clearance cookie: browser contexts that solve a JS challenge would
 * otherwise receive __falvex_clearance and every later browser fetch would take
 * the Gateway clearance fast path (ALLOW), contaminating detection scenarios.
 */
async function runBrowserScenarioSet(ctx, { phase, scenarios, identityLabel, phasePolicy, resetBenchmark = true }) {
  if (resetBenchmark) await ctx.gateway.resetBenchmark();
  const healthBefore = await ctx.gateway.health();
  const clearedBefore = healthBefore.gateway?.clearedFastPath ?? null;
  const did = randomIdentityToken();
  const sid = randomIdentityToken();
  const cookieHeader = `__Host-falvex_did=${did}; __Host-falvex_sid=${sid}`;
  const results = [];
  let budgetExhausted = false;
  for (const sc of scenarios) {
    registerPlanned(ctx, sc, phase);
    try {
      const entry = ctx.ledger.addEntry({
        phase,
        scenarioId: sc.scenarioId,
        kind: "scenario",
        trafficClass: "controlled",
        clientType: "node_https",
        identityLabel,
        method: sc.method || "GET",
        path: sc.path,
        expectedClass: sc.expectedClass,
        expectedDecision: sc.expectedDecision,
        expectedAiInvocation: sc.expectedAiInvocation || "any",
        assertionMode: sc.assertionMode || "decision",
        intendedMechanism: sc.intendedMechanism,
        enforcementType: sc.enforcementType || null,
        eligibleForAccuracy: sc.eligibleForAccuracy === true,
        phasePolicy,
      });
      entry.notes.push(
        "Stateless Node HTTPS through Nginx with fresh __Host-falvex_did/__Host-falvex_sid cookies and no __falvex_clearance cookie (clearance fast-path isolation).",
      );
      await rawLabRequest(ctx.config, ctx.http, entry, {
        headers: { Cookie: cookieHeader, ...(sc.headers || {}) },
        body: sc.body,
      });
      results.push({ sc, entry, result: { status: entry.httpStatus, jsonPreview: entry.response?.jsonPreview ?? null } });
      await sleep(70);
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        budgetExhausted = true;
        addLimitation(ctx, phase, err.message);
        break;
      }
      throw err;
    }
  }
  await sleep(600);
  const healthAfter = await ctx.gateway.health();
  const clearedAfter = healthAfter.gateway?.clearedFastPath ?? null;
  const clearedDelta =
    typeof clearedBefore === "number" && typeof clearedAfter === "number" ? clearedAfter - clearedBefore : null;
  if (clearedDelta !== null && clearedDelta !== 0) {
    addLimitation(
      ctx,
      phase,
      `Gateway clearedFastPath incremented by ${clearedDelta} during stateless HTTPS scenario batch; possible clearance contamination.`,
    );
  }
  const match = await matchPhase(ctx, phase);
  return { results, budgetExhausted, match, clearedFastPathDelta: clearedDelta };
}

async function sendRawProbe(ctx, opts) {
  const entry = ctx.ledger.addEntry({
    phase: opts.phase,
    scenarioId: opts.scenarioId || null,
    kind: opts.kind || "probe",
    trafficClass: opts.trafficClass || "controlled",
    clientType: "node_https",
    identityLabel: opts.identityLabel || null,
    method: opts.method || "GET",
    path: opts.path,
    expectedClass: opts.expectedClass ?? null,
    expectedDecision: opts.expectedDecision ?? null,
    expectedAiInvocation: opts.expectedAiInvocation || "any",
    assertionMode: opts.assertionMode || "decision",
    intendedMechanism: opts.intendedMechanism ?? null,
    enforcementType: opts.enforcementType || null,
    eligibleForAccuracy: opts.eligibleForAccuracy === true,
    phasePolicy: opts.phasePolicy || null,
  });
  if (opts.note) entry.notes.push(opts.note);
  const res = await rawLabRequest(ctx.config, ctx.http, entry, {
    headers: opts.headers || {},
    body: opts.body,
    hostDomain: opts.hostDomain,
  });
  await sleep(opts.delayMs ?? 50);
  return { entry, res };
}

async function sendDirectGatewayProbe(ctx, opts) {
  const entry = ctx.ledger.addEntry({
    phase: opts.phase,
    scenarioId: opts.scenarioId || null,
    kind: opts.kind || "probe",
    trafficClass: opts.trafficClass || "controlled",
    clientType: "node_http_direct_gateway",
    identityLabel: opts.identityLabel || null,
    method: opts.method || "GET",
    path: opts.path,
    expectedClass: opts.expectedClass ?? null,
    expectedDecision: opts.expectedDecision ?? null,
    expectedAiInvocation: opts.expectedAiInvocation || "any",
    assertionMode: opts.assertionMode || "decision",
    intendedMechanism: opts.intendedMechanism ?? null,
    enforcementType: opts.enforcementType || null,
    eligibleForAccuracy: opts.eligibleForAccuracy === true,
    phasePolicy: opts.phasePolicy || null,
  });
  if (opts.note) entry.notes.push(opts.note);
  const res = await rawGatewayRequest(ctx.config, ctx.http, entry, {
    baseUrl: opts.baseUrl,
    headers: opts.headers || {},
    body: opts.body,
    hostDomain: opts.hostDomain,
    sourceIp: opts.sourceIp,
  });
  await sleep(opts.delayMs ?? 40);
  return { entry, res };
}

async function safePatch(ctx, patch, label, { expectedKeys, host, phase } = {}) {
  if (!ctx.backend) {
    return { confirmed: false, reason: "BACKEND_CLIENT_UNAVAILABLE", label, patch };
  }
  const evidence = await patchPolicyAndConfirm({
    backend: ctx.backend,
    gateway: ctx.gateway,
    config: ctx.config,
    patch,
    label,
    expectedKeys,
    log: (m) => console.log(m),
    host,
  });
  ctx.policyEvidence.push(evidence);
  if (!evidence.confirmed) {
    addLimitation(ctx, phase || "policy", `Policy update "${label}" not confirmed: ${evidence.reason}`);
  }
  return evidence;
}

function baselinePolicySnapshot(policy) {
  if (!policy) return null;
  return {
    enableBehaviorTracking: policy.enableBehaviorTracking ?? null,
    behaviorSampleRate: policy.behaviorSampleRate ?? null,
    enableJsChallenge: policy.enableJsChallenge ?? null,
    challengeAllVisitors: policy.challengeAllVisitors ?? null,
    enableAiAnomaly: policy.enableAiAnomaly ?? null,
    allowMaxScore: policy.allowMaxScore ?? null,
    rateLimitMaxScore: policy.rateLimitMaxScore ?? null,
    challengeMaxScore: policy.challengeMaxScore ?? null,
    rateLimitRequests: policy.rateLimitRequests ?? null,
    rateLimitWindowSec: policy.rateLimitWindowSec ?? null,
    maxRequestsPerIp: policy.maxRequestsPerIp ?? null,
    maxRequestsWindowSec: policy.maxRequestsWindowSec ?? null,
    autoBanAfterFails: policy.autoBanAfterFails ?? null,
    temporaryBanMinutes: policy.temporaryBanMinutes ?? null,
    banOnMaxRequests: policy.banOnMaxRequests ?? null,
  };
}

function randomIdentityToken() {
  return crypto.randomBytes(32).toString("base64url"); // 43 chars, same contract as DEVICE_ID/SESSION_ID
}

function findTrackerRequests(collector, trackingId) {
  const trackerReqs = collector.requests.filter((r) => r.pathname.startsWith("/_falvex/behavior/script/"));
  const trackerResps = collector.responses.filter((r) => r.pathname.startsWith("/_falvex/behavior/script/"));
  const expectedPath = `/_falvex/behavior/script/${encodeURIComponent(trackingId)}`;
  const expectedResp = trackerResps.find((r) => r.pathname === expectedPath) || null;
  const staleIds = trackerReqs
    .map((r) => decodeURIComponent(r.pathname.slice("/_falvex/behavior/script/".length)))
    .filter((id) => id !== trackingId);
  return {
    requests: trackerReqs,
    responses: trackerResps,
    expectedPath,
    expectedStatus: expectedResp?.status ?? null,
    delivered: expectedResp?.status === 200,
    staleIds,
  };
}

async function configureOriginTracking(ctx, phase) {
  const res = await ctx.http.fetchJson(`${ctx.config.originUrl}/__lab/runtime-config`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lab-Control": "falvex-e2e" },
    body: { trackingId: ctx.trackingId },
  });
  const ok = res.ok;
  if (!ok) {
    addLimitation(
      ctx,
      phase,
      `Origin runtime tracking configuration failed (HTTP ${res.status}${res.error ? `: ${res.error}` : ""}); origin may fall back to its state file/env.`,
    );
  }
  return { ok, status: res.status, body: res.json, error: res.error };
}

function saveRunState(ctx) {
  if (!ctx.config.stateFile) return;
  const prior = readState(ctx.config.stateFile) || {};
  writePrivateState(ctx.config.stateFile, {
    runId: ctx.config.runId,
    runDir: ctx.config.runDir,
    orgId: ctx.org?.id ?? null,
    ownerId: ctx.owner?.id ?? ctx.config.ownerId ?? prior.ownerId ?? null,
    serverId: ctx.server?.id ?? null,
    trackingId: ctx.trackingId ?? null,
    domain: ctx.config.serverDomain,
    jwtToken: ctx.authToken ?? prior.jwtToken ?? null,
    createdAt: nowIso(),
    lastValidClearanceToken: ctx.lastValidClearanceToken ?? prior.lastValidClearanceToken ?? null,
  });
}

// ------------------------------------------------------------------
// Phase 00
// ------------------------------------------------------------------

async function phase00(ctx) {
  const validation = ctx.validation;
  if (!validation.ok) {
    return { status: "FAIL", blockedReason: "CONFIG_INVALID", summary: validation.errors.join("; ") };
  }
  if (fs.existsSync(ctx.config.runDir)) {
    const existing = fs.readdirSync(ctx.config.runDir);
    if (existing.length > 0) {
      return {
        status: "BLOCKED",
        blockedReason: "RESULTS_DIR_ALREADY_EXISTS",
        summary: `Run directory already contains files: ${path.relative(LAB_ROOT, ctx.config.runDir)}. Choose a new E2E_RUN_ID.`,
      };
    }
  }
  return {
    status: "PASS",
    summary: `Configuration valid (${validation.warnings.length} warning(s)).`,
    details: validation,
  };
}

// ------------------------------------------------------------------
// Phase 01
// ------------------------------------------------------------------

async function phase01(ctx) {
  const [backendHealth, gatewayHealth, gatewayReady, gatewayInternal, gatewayBenchmark, aiHealth, aiReady, originHealth] =
    await Promise.all([
      ctx.backend.health(),
      ctx.gateway.health(),
      ctx.gateway.ready(),
      ctx.gateway.internalStatus(),
      ctx.gateway.benchmarkEnabled(),
      ctx.ai.health(),
      ctx.ai.ready(),
      ctx.http.fetchJson(`${ctx.config.originUrl}/health`),
    ]);

  const nginxToGatewayRes = await ctx.http.rawRequest(`${ctx.config.nginxUrl}/health`, {
    method: "GET",
    hostHeader: ctx.config.serverDomain,
    servername: ctx.config.serverDomain,
    headers: { "User-Agent": "falvex-e2e-topology" },
  });
  let nginxGatewayService = null;
  try {
    nginxGatewayService = JSON.parse(nginxToGatewayRes.bodyText)?.service ?? null;
  } catch {
    nginxGatewayService = null;
  }
  const nginxHealthRes = await ctx.http.rawRequest(`${ctx.config.nginxUrl}/nginx-health`, {
    method: "GET",
    hostHeader: ctx.config.serverDomain,
    servername: ctx.config.serverDomain,
    headers: { "User-Agent": "falvex-e2e-topology" },
  }).catch(() => ({ status: 0, bodyText: "", error: "request failed" }));

  // Optional DB connectivity check (read-only SELECT 1).
  let dbConnectivity = { configured: Boolean(ctx.secrets.databaseUrl), checked: false, ok: null };
  if (ctx.config.dbEvidence && ctx.secrets.databaseUrl) {
    try {
      ctx.db = ctx.db || createDbClient(ctx.secrets);
      if (ctx.db) {
        await ctx.db.$queryRaw`SELECT 1`;
        dbConnectivity = { configured: true, checked: true, ok: true };
      } else {
        dbConnectivity = { configured: true, checked: true, ok: false, reason: "PRISMA_CLIENT_UNAVAILABLE" };
      }
    } catch (err) {
      dbConnectivity = { configured: true, checked: true, ok: false, error: String(err?.message || err) };
    }
  } else if (ctx.config.dbEvidence) {
    dbConnectivity = { configured: false, checked: false, ok: false, reason: "DATABASE_URL_MISSING" };
  }

  const originHealthOk = originHealth.ok && originHealth.json?.status === "ok";
  const critical = {
    backend: backendHealth.ok,
    gateway: gatewayHealth.ok,
    ai: aiHealth.ok,
    origin: originHealthOk,
    nginxToGateway: nginxToGatewayRes.status === 200 && nginxGatewayService === "falvex-gateway",
  };
  const allCriticalOk = Object.values(critical).every(Boolean);

  const benchmarkEnabled = gatewayBenchmark.ok && gatewayBenchmark.enabled === true;
  ctx.runtime.gatewayBenchmarkEnabled = benchmarkEnabled;
  if (!benchmarkEnabled) {
    addLimitation(
      ctx,
      "01",
      `Gateway benchmark mode is not enabled/observable (GET /internal/benchmark/records enabled=${String(gatewayBenchmark.enabled)}, HTTP ${gatewayBenchmark.status}); decision-level phases will be blocked.`,
    );
  }

  const serviceHealth = {
    generatedAt: nowIso(),
    services: {
      backend: { url: ctx.config.backendUrl, health: backendHealth },
      gateway: {
        url: ctx.config.gatewayUrl,
        health: gatewayHealth,
        ready: gatewayReady,
        internalStatusOk: gatewayInternal.ok,
        benchmarkMode: benchmarkEnabled,
      },
      ai: { url: ctx.config.aiUrl, health: aiHealth, ready: aiReady },
      origin: { url: ctx.config.originUrl, health: { ok: originHealth.ok, status: originHealth.status, body: originHealth.json } },
      nginx: {
        url: ctx.config.nginxUrl,
        toGateway: {
          httpStatus: nginxToGatewayRes.status,
          service: nginxGatewayService,
          reachedGateway: nginxToGatewayRes.status === 200 && nginxGatewayService === "falvex-gateway",
        },
        nginxHealth: { httpStatus: nginxHealthRes.status, body: String(nginxHealthRes.bodyText || "").slice(0, 120) },
      },
    },
    topology: {
      critical,
      allCriticalOk,
      redisConnectedViaGateway: gatewayHealth.redis === "connected",
      dbConnectivity,
      note: "Service health 200 responses alone are not treated as topology health; Nginx->Gateway entrypoint and DB connectivity are checked separately.",
    },
    checks: {
      processRunning: null,
      healthEndpointResponding: {
        backend: backendHealth.status === 200,
        gateway: gatewayHealth.status === 200,
        ai: aiHealth.status === 200,
        origin: originHealth.status === 200,
      },
      readyForWork: {
        gateway: gatewayReady.ok,
        ai: aiReady.ok,
        backend: null,
        origin: null,
        note: "backend/origin expose no separate readiness endpoint; health + real traffic phases verify them.",
      },
      gatewayToBackend: gatewayInternal.ok || gatewayBenchmark.ok,
      gatewayToAi: gatewayHealth.body?.gateway?.ai ? true : null,
      gatewayToOrigin: null,
      note: "Gateway->Origin is proven by real forwarded traffic in phases 03/04/09; recorded as null here rather than inferred from health endpoints.",
    },
  };
  ctx.artifacts.serviceHealth = serviceHealth;

  if (ctx.config.dbEvidence && dbConnectivity.ok === false) {
    addLimitation(ctx, "01", `Database connectivity check failed: ${dbConnectivity.error || dbConnectivity.reason}`);
  }

  // Snapshot Redis keys before any traffic for optional exact cleanup.
  if (ctx.config.cleanupTestState) {
    ctx.redisBeforeKeys = snapshotRedisKeys(ctx.config.redisContainer, "falvex:*");
    if (!ctx.redisBeforeKeys) {
      addLimitation(ctx, "01", "Redis snapshot unavailable; scoped cleanup will be skipped.");
    }
  }

  const status = allCriticalOk ? "PASS" : "BLOCKED";
  return {
    status,
    blockedReason: allCriticalOk ? null : "TOPOLOGY_UNHEALTHY",
    summary: allCriticalOk
      ? `All critical services reachable; benchmark=${benchmarkEnabled}; redis=${gatewayHealth.redis}.`
      : `Critical topology checks failed: ${Object.entries(critical).filter(([, v]) => !v).map(([k]) => k).join(", ")}`,
    details: { critical, benchmarkEnabled, dbConnectivity },
  };
}

// ------------------------------------------------------------------
// Phase 02
// ------------------------------------------------------------------

async function phase02(ctx) {
  const priorState = readState(ctx.config.stateFile);
  if (ctx.config.tenantMode === "reuse") {
    ctx.lastValidClearanceToken = priorState?.lastValidClearanceToken || null;
    const resolve = await ctx.backend.resolvePolicy(ctx.config.serverDomain);
    if (!resolve.ok || !resolve.data) {
      return {
        status: "BLOCKED",
        blockedReason: "REUSE_SERVER_RESOLVE_FAILED",
        summary: `No server resolved for ${ctx.config.serverDomain} (HTTP ${resolve.status}). Reuse mode never creates a replacement organization.`,
      };
    }
    if (resolve.organizationId !== ctx.config.orgId) {
      return {
        status: "BLOCKED",
        blockedReason: "ORG_MISMATCH",
        summary: `Resolved organization ${resolve.organizationId} does not match E2E_ORG_ID ${ctx.config.orgId}.`,
      };
    }
    if (ctx.config.serverId && resolve.server?.id !== ctx.config.serverId) {
      return {
        status: "BLOCKED",
        blockedReason: "SERVER_MISMATCH",
        summary: `Resolved server ${resolve.server?.id} does not match E2E_SERVER_ID ${ctx.config.serverId}.`,
      };
    }
    if (resolve.server?.setupMode !== "ORIGIN") {
      return {
        status: "BLOCKED",
        blockedReason: "NOT_ORIGIN_MODE",
        summary: `Reused server setupMode=${resolve.server?.setupMode}; the primary full E2E suite requires ORIGIN topology.`,
      };
    }
    ctx.trackingId = resolve.server?.trackingId || null;
    if (!ctx.trackingId) {
      return { status: "FAIL", blockedReason: "TRACKING_ID_MISSING", summary: "Reused server has no trackingId." };
    }
    ctx.org = {
      id: resolve.organizationId,
      name: null,
      slug: null,
      sizeProfile: null,
      createdByRun: false,
    };
    ctx.server = resolve.server;
    ctx.owner = { id: ctx.config.ownerId || null };
    ctx.tenantCreatedByRun = false;
    ctx.authToken =
      ctx.secrets.ownerToken ||
      mintOwnerToken({
        ownerId: ctx.config.ownerId,
        organizationId: ctx.config.orgId,
        email: ctx.config.ownerEmail,
        jwtSecret: ctx.secrets.jwtSecret,
      });
    if (!ctx.authToken) {
      return {
        status: "BLOCKED",
        blockedReason: "OWNER_TOKEN_UNAVAILABLE",
        summary: "Reuse mode could not obtain an owner token (E2E_OWNER_TOKEN or E2E_OWNER_ID + JWT_SECRET).",
      };
    }
    ctx.backend = createBackendClient(ctx.config, ctx.authToken, ctx.secrets, ctx.http);
    const policyCheck = await ctx.backend.getPolicy();
    if (!policyCheck.ok || !policyCheck.policy) {
      return {
        status: "BLOCKED",
        blockedReason: "REUSE_AUTH_FAILED",
        summary: `GET /policies/me failed for reused organization (HTTP ${policyCheck.status}).`,
      };
    }
    // Capture the actual original policy BEFORE any mutation so Phase 10 can
    // restore exactly this state (never a hardcoded BASELINE_POLICY in reuse mode).
    ctx.originalPolicyPatch = projectPolicyPatch(policyCheck.policy);
    ctx.policyCapture = {
      capturedAt: nowIso(),
      mode: "reuse",
      source: "GET /policies/me",
      capturedBeforeAnyMutation: true,
      capturedAfterProvisioningBaseline: false,
      fieldCount: Object.keys(ctx.originalPolicyPatch).length,
      originalPolicyVersion: resolve.policyVersion ?? null,
    };
    const aiStatus = await ctx.ai.provisionStatus(ctx.org.id);
    const aiBody = aiStatus.body || {};
    const originConfig = await configureOriginTracking(ctx, "02");
    saveRunState(ctx);
    ctx.artifacts.organizationServer = {
      generatedAt: nowIso(),
      mode: "reuse",
      organization: ctx.org,
      server: {
        id: ctx.server.id,
        domain: ctx.server.domain,
        setupMode: ctx.server.setupMode,
        mode: ctx.server.mode,
        status: ctx.server.status,
        originIp: ctx.server.originIp,
        originPort: ctx.server.originPort,
        trackingId: ctx.trackingId,
      },
      trackingId: ctx.trackingId,
      aiProfile: ctx.config.aiProfile,
      aiProvisioning: {
        statusHttp: aiStatus.status,
        status: aiBody.status ?? null,
        model_ready: aiBody.model_ready ?? null,
        stage: aiBody.stage ?? null,
      },
      modelFiles: {
        behaviorJoblibPresent: pathExists(path.join(modelDirForOrg(ctx.config, ctx.org.id), "behavior.joblib")),
        baseProfileBehaviorJoblibPresent: pathExists(
          path.join(ctx.config.aiModelStoreDir, "_base_models", ctx.config.aiProfile, "behavior.joblib"),
        ),
      },
      originRuntimeConfig: originConfig,
      note: "Reused organization/server resolved through GET /internal/gateway/policies/resolve; no organization or server was created.",
    };
    const partial = aiBody.model_ready !== true || !originConfig.ok;
    return {
      status: partial ? "PARTIAL" : "PASS",
      summary: `Reused organization ${ctx.org.id}, server ${ctx.server.id}, trackingId obtained dynamically.`,
      details: { aiStatus: aiBody, originRuntimeConfig: originConfig },
    };
  }

  // create mode
  if (ctx.config.tenantMode === "create" && priorState?.orgId && priorState.orgId !== ctx.config.orgId) {
    // Never reuse the previous organization in create mode.
    ctx.lastValidClearanceToken = null;
  }
  ctx.backend = createBackendClient(ctx.config, null, ctx.secrets, ctx.http);
  const result = await provisionEnvironment({
    config: ctx.config,
    secrets: ctx.secrets,
    http: ctx.http,
    gateway: ctx.gateway,
    log: (m) => console.log(m),
    mode: "primary",
    provisionAi: true,
  });
  ctx.org = { ...result.organization, createdByRun: true };
  ctx.owner = { id: result.owner.id, email: result.owner.email };
  ctx.server = result.server;
  ctx.trackingId = result.trackingId;
  ctx.authToken = result.token;
  ctx.tenantCreatedByRun = true;
  ctx.backend = createBackendClient(ctx.config, ctx.authToken, ctx.secrets, ctx.http);
  ctx.lastValidClearanceToken = null;
  // Capture the actual post-provisioning policy (created org) before any
  // phase mutates it, so restoration targets the real captured state.
  {
    const createdPolicy = await ctx.backend.getPolicy();
    if (createdPolicy.ok && createdPolicy.policy) {
      ctx.originalPolicyPatch = projectPolicyPatch(createdPolicy.policy);
      ctx.policyCapture = {
        capturedAt: nowIso(),
        mode: "create",
        source: "GET /policies/me",
        capturedBeforeAnyMutation: true,
        capturedAfterProvisioningBaseline: true,
        fieldCount: Object.keys(ctx.originalPolicyPatch).length,
        originalPolicyVersion: null,
      };
    } else {
      ctx.originalPolicyPatch = projectPolicyPatch(BASELINE_POLICY);
      ctx.policyCapture = {
        capturedAt: nowIso(),
        mode: "create",
        source: "BASELINE_POLICY_FALLBACK_AFTER_GET_POLICY_FAILED",
        capturedBeforeAnyMutation: true,
        capturedAfterProvisioningBaseline: true,
        fieldCount: Object.keys(ctx.originalPolicyPatch).length,
        getPolicyHttpStatus: createdPolicy.status,
        originalPolicyVersion: null,
      };
      addLimitation(ctx, "02", `Could not capture created-organization policy via GET /policies/me (HTTP ${createdPolicy.status}); falling back to the provisioning BASELINE_POLICY.`);
    }
  }
  const originConfig = await configureOriginTracking(ctx, "02");
  saveRunState(ctx);

  // Optional second organization/server for organization-isolation checks.
  let isolation = { available: false, reason: "DISABLED" };
  if (ctx.config.orgIsolationCheck) {
    const label = `isolation-${ctx.config.runId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 60);
    const isoDomain = `${label}.falvex-lab.test`;
    try {
      const iso = await provisionEnvironment({
        config: ctx.config,
        secrets: ctx.secrets,
        http: ctx.http,
        gateway: ctx.gateway,
        log: (m) => console.log(m),
        mode: "isolation",
        domainOverride: isoDomain,
        organizationNameOverride: `FALVEX E2E Isolation ${ctx.config.runId}`,
        ownerEmailOverride: `isolation-${ctx.config.runId}@falvex-lab.test`,
        provisionAi: false,
      });
      ctx.isolation = {
        available: true,
        orgId: iso.organization.id,
        serverId: iso.server.id,
        domain: isoDomain,
        token: iso.token,
        trackingId: iso.trackingId,
      };
      isolation = { available: true, orgId: iso.organization.id, serverId: iso.server.id, domain: isoDomain };
    } catch (err) {
      ctx.isolation = { available: false, error: String(err?.message || err) };
      isolation = { available: false, reason: "ISOLATION_PROVISION_FAILED", error: String(err?.message || err) };
      addLimitation(ctx, "02", `Organization isolation tenant provisioning failed: ${err?.message || err}`);
    }
  } else {
    isolation = { available: false, reason: "DISABLED_BY_E2E_ORG_ISOLATION_CHECK" };
  }

  const baselineStep = result.steps.find((s) => s.step === "policy-baseline-confirmed");
  const resolveStep = result.steps.find((s) => s.step === "backend-gateway-resolve");
  const aiStep = result.steps.find((s) => s.step === "ai-provision-status");
  const aiReady = aiStep?.ok === true;
  const baselineConfirmed = baselineStep?.ok === true;
  const resolveOk = resolveStep?.ok === true;

  ctx.artifacts.organizationServer = {
    ...result.summary,
    mode: "create",
    originRuntimeConfig: originConfig,
    isolation,
    createdByRun: true,
  };

  if (!resolveOk) {
    return {
      status: "FAIL",
      blockedReason: "SERVER_RESOLVE_VERIFICATION_FAILED",
      summary: "Provisioned server did not resolve back to the created organization.",
    };
  }
  if (!baselineConfirmed) addLimitation(ctx, "02", "Baseline policy was not confirmed during provisioning; phase 04 will re-confirm before traffic.");
  if (!aiReady) addLimitation(ctx, "02", `AI provisioning not ready (status=${result.aiProvisioning?.finalStatus?.status ?? "unknown"}).`);
  if (!originConfig.ok) addLimitation(ctx, "02", "Origin runtime tracking configuration endpoint unavailable.");

  const status = baselineConfirmed && aiReady && originConfig.ok ? "PASS" : "PARTIAL";
  return {
    status,
    summary: `Created organization ${ctx.org.id}, server ${ctx.server.id}, trackingId ${ctx.trackingId}; AI profile=${ctx.config.aiProfile} ready=${aiReady}.`,
    details: { baselineConfirmed, aiReady, resolveOk, isolation },
  };
}

// ------------------------------------------------------------------
// Phase 03
// ------------------------------------------------------------------

async function phase03(ctx) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  if (!ctx.trackingId) return { status: "BLOCKED", blockedReason: "TRACKING_ID_MISSING", summary: "No trackingId available." };

  // Behavior telemetry can only be produced while the resolved policy enables
  // behavior tracking: the Gateway answers the tracker script route with the
  // disable stub when tracking is off (script.route.ts resolveServerForTracking
  // returns null when !resolved.enabled), so no beacon can ever be submitted
  // under the behavior-disabled baseline policy.
  const trackingPolicy = { ...BASELINE_POLICY, enableBehaviorTracking: true };
  const trackingPolicyEvidence = await safePatch(ctx, trackingPolicy, "phase03 behavior tracking enabled", { phase: "03" });
  if (!trackingPolicyEvidence.confirmed) {
    addLimitation(ctx, "03", `Behavior tracking could not be enabled for the browser journey: ${trackingPolicyEvidence.reason}`);
  }

  const { context, page, collector } = await createInstrumentedContext(ctx, {
    phase: "03",
    identityLabel: "tracking-visitor",
  });

  const healthBefore = await ctx.gateway.health();
  let dbBatchesBefore = null;
  if (ctx.config.dbEvidence && ctx.db) {
    try {
      dbBatchesBefore = await ctx.db.behaviorIngestBatch.count({ where: { serverId: ctx.server.id } });
    } catch {
      dbBatchesBefore = null;
    }
  }

  let nav;
  try {
    nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
    await page.waitForTimeout(1500);

    const domInfo = await page
      .evaluate(() => {
        const meta = document.querySelector('meta[name="falvex-tracking-id"]');
        const scripts = Array.from(document.querySelectorAll('script[data-falvex-tracker]'));
        return {
          metaContent: meta ? meta.getAttribute("content") || "" : null,
          loaderPresent: Boolean(document.querySelector('script[src*="falvex-tracker-loader.js"]')),
          trackerScripts: scripts.map((s) => ({ src: s.src, async: s.async })),
          title: document.title || "",
        };
      })
      .catch(() => ({ metaContent: null, loaderPresent: false, trackerScripts: [], title: "" }));

    const cookiesAfterLoad = await context.cookies();
    const cookieSummaryAfterLoad = summarizeCookiesSafe(cookiesAfterLoad);

    // Realistic browsing journey to exercise the behavior tracker.
    const journeySteps = [];
    const tryStep = async (name, fn) => {
      try {
        const detail = await fn();
        journeySteps.push({ step: name, ok: true, detail: detail ?? null });
      } catch (err) {
        journeySteps.push({ step: name, ok: false, error: String(err?.message || err).slice(0, 160) });
      }
    };

    await tryStep("catalog-navigation", async () => {
      const r = await page.goto(`${ctx.config.publicBaseUrl}/catalog.html`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(600);
      return { status: r ? r.status() : null };
    });
    await tryStep("category-filter", async () => {
      await page.selectOption("#category-filter", "security");
      await page.waitForTimeout(250);
      return { value: await page.inputValue("#category-filter") };
    });
    await tryStep("search-interaction", async () => {
      const input = page.locator("#catalog-search, #search-input").first();
      if ((await input.count()) === 0) return { skipped: "no search input" };
      await input.fill("router");
      await input.press("Enter");
      await page.waitForTimeout(350);
      return { filled: true };
    });
    await tryStep("product-navigation", async () => {
      const r = await page.goto(`${ctx.config.publicBaseUrl}/product.html?id=p-1`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(600);
      return { status: r ? r.status() : null };
    });
    await tryStep("scroll-interaction", async () => {
      await page.mouse.move(360, 260);
      await page.mouse.move(640, 430, { steps: 8 });
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(250);
      return { scrolled: true };
    });
    await tryStep("add-to-cart", async () => {
      const btn = page.locator("#add-to-cart").first();
      if ((await btn.count()) === 0) return { skipped: "no add-to-cart button" };
      await btn.click({ timeout: 5000 });
      await page.waitForTimeout(300);
      return { clicked: true };
    });
    await tryStep("login-form", async () => {
      await page.goto(`${ctx.config.publicBaseUrl}/login.html`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(400);
      await page.fill("#login-user", "demo-user");
      await page.fill("#login-pass", "demo-not-real");
      await page.click('#login-form button[type="submit"]');
      await page.waitForTimeout(500);
      return { submitted: true };
    });
    await tryStep("checkout-interaction", async () => {
      await page.goto(`${ctx.config.publicBaseUrl}/checkout.html`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(400);
      const btn = page.locator("#checkout-btn").first();
      if ((await btn.count()) > 0) await btn.click({ timeout: 5000 });
      await page.waitForTimeout(500);
      return { clicked: (await btn.count()) > 0 };
    });
    await tryStep("support-page", async () => {
      const r = await page.goto(`${ctx.config.publicBaseUrl}/support.html`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(400);
      const form = page.locator("#support-form").first();
      if ((await form.count()) === 0) return { skipped: "no support form" };
      // Loading/error/success states: empty message triggers the error state,
      // then a valid message triggers the success state.
      await page.fill("#support-name", "E2E Visitor");
      await page.fill("#support-email", "visitor@falvex-lab.test");
      await page.fill("#support-message", "");
      await page.click('#support-form button[type="submit"]');
      await page.waitForTimeout(350);
      const errorState = await page.locator("#support-status").getAttribute("data-state").catch(() => null);
      await page.fill("#support-message", "Simulated support request from the local FALVEX E2E suite.");
      await page.click('#support-form button[type="submit"]');
      await page.waitForTimeout(600);
      const successState = await page.locator("#support-status").getAttribute("data-state").catch(() => null);
      return { status: r ? r.status() : null, errorState, successState };
    });

    // Flush any buffered telemetry (visibilitychange is a supported flush trigger).
    await page
      .evaluate(() => {
        try {
          Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        } catch {
          /* ignore */
        }
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("pagehide"));
      })
      .catch(() => {});
    await page.waitForTimeout(1800);

    const cookiesFinal = await context.cookies();
    const cookieSummaryFinal = summarizeCookiesSafe(cookiesFinal);
    const behaviorCookie = cookieValue(cookiesFinal, "__falvex_tid");
    const tracker = findTrackerRequests(collector, ctx.trackingId);
    const loaderReqs = collector.responses.filter((r) => r.pathname === "/falvex-tracker-loader.js");
    const submitReqs = collector.responses.filter((r) => r.pathname === "/_falvex/behavior/submit");
    const submit2xx = submitReqs.filter((r) => r.status >= 200 && r.status < 300);

    const healthAfter = await ctx.gateway.health();
    let dbBatchesAfter = null;
    if (ctx.config.dbEvidence && ctx.db) {
      try {
        dbBatchesAfter = await ctx.db.behaviorIngestBatch.count({ where: { serverId: ctx.server.id } });
      } catch {
        dbBatchesAfter = null;
      }
    }
    const behaviorBefore = healthBefore.behavior || {};
    const behaviorAfter = healthAfter.behavior || {};
    const deliveredDelta =
      typeof behaviorBefore.deliveredBatches === "number" && typeof behaviorAfter.deliveredBatches === "number"
        ? behaviorAfter.deliveredBatches - behaviorBefore.deliveredBatches
        : null;

    const metaMatchesTrackingId = domInfo.metaContent === ctx.trackingId;
    const duplicateTrackerScripts = domInfo.trackerScripts.length > 1;

    const scriptDelivery = {
      pageNavigation: nav,
      websiteLoaded: nav.ok === true,
      loaderPresent: domInfo.loaderPresent,
      loaderRequested: loaderReqs.length > 0,
      loaderStatus: loaderReqs[0]?.status ?? null,
      metaContentPresent: Boolean(domInfo.metaContent),
      metaMatchesTrackingId,
      expectedTrackingId: ctx.trackingId,
      expectedScriptPath: tracker.expectedPath,
      trackerScriptRequests: tracker.requests,
      trackerScriptResponses: tracker.responses,
      delivered: tracker.delivered,
      staleTrackingIdRequested: tracker.staleIds.length > 0,
      staleTrackingIds: tracker.staleIds,
      trackerScriptTagCount: domInfo.trackerScripts.length,
      duplicateTrackerScripts,
    };

    const dbBatchesDelta =
      dbBatchesBefore != null && dbBatchesAfter != null ? dbBatchesAfter - dbBatchesBefore : "UNAVAILABLE";
    const telemetryStates = {
      websiteLoaded: nav.ok === true,
      trackingScriptDelivered: tracker.delivered,
      deviceCookieIssued: cookieSummaryFinal.deviceId.present === true,
      sessionCookieIssued: cookieSummaryFinal.sessionId.present === true,
      telemetryGenerated: Boolean(behaviorCookie) || submitReqs.length > 0,
      telemetrySubmittedToGateway: submit2xx.length > 0,
      gatewayDeliveredBatchesDelta: deliveredDelta,
      backendStoredBatchesDelta: dbBatchesDelta,
      backendPersistedVerified: typeof dbBatchesDelta === "number" && dbBatchesDelta > 0,
      aiReceivedBehaviorFeatures: "DEFERRED_TO_PHASE_05",
      note:
        "Script download, beacon delivery, backend storage and AI behavior receipt are recorded as separate states; a script 200 alone is not treated as successful telemetry persistence.",
    };

    const tracking = {
      generatedAt: nowIso(),
      runId: ctx.config.runId,
      organizationId: ctx.org.id,
      serverId: ctx.server.id,
      trackingId: ctx.trackingId,
      publicBaseUrl: ctx.config.publicBaseUrl,
      scriptDelivery,
      dom: { title: domInfo.title, metaContent: domInfo.metaContent, trackerScriptTagCount: domInfo.trackerScripts.length },
      cookies: { afterLoad: cookieSummaryAfterLoad, final: cookieSummaryFinal },
      journeySteps,
      collector: {
        requestCount: collector.requests.length,
        responseCount: collector.responses.length,
        behaviorSubmitRequests: submitReqs,
        consoleErrors: collector.consoleErrors.slice(0, 20),
      },
      telemetryStates,
      gatewayBehavior: {
        before: behaviorBefore,
        after: behaviorAfter,
      },
      dbBatches: { before: dbBatchesBefore, after: dbBatchesAfter },
    };
    ctx.artifacts.trackingVerification = tracking;

    const failures = [];
    if (!nav.ok) failures.push("WEBSITE_NOT_LOADED");
    if (!tracker.delivered) failures.push("TRACKING_SCRIPT_NOT_DELIVERED");
    if (!metaMatchesTrackingId) failures.push("TRACKING_META_MISMATCH");
    if (tracker.staleIds.length > 0) failures.push("STALE_TRACKING_ID_REQUESTED");
    if (duplicateTrackerScripts) failures.push("DUPLICATE_TRACKER_SCRIPT_INJECTION");
    if (!cookieSummaryFinal.deviceId.present) failures.push("DEVICE_ID_COOKIE_MISSING");
    if (!cookieSummaryFinal.sessionId.present) failures.push("SESSION_ID_COOKIE_MISSING");

    if (failures.length) {
      return {
        status: "FAIL",
        classification: "product_defect",
        blockedReason: failures[0],
        summary: `Tracking verification failed: ${failures.join(", ")}`,
        details: { failures, telemetryStates },
      };
    }
    const partial =
      telemetryStates.telemetrySubmittedToGateway !== true || telemetryStates.backendPersistedVerified !== true;
    return {
      status: partial ? "PARTIAL" : "PASS",
      summary: `Tracking script delivered for dynamic trackingId; telemetry submitted=${telemetryStates.telemetrySubmittedToGateway}; backend batches delta=${telemetryStates.backendStoredBatchesDelta} (persistedVerified=${telemetryStates.backendPersistedVerified}).`,
      details: { telemetryStates },
    };
  } finally {
    await context.close().catch(() => {});
  }
}

function prerequisiteBlocked(ctx, phases = ["01", "02"]) {
  for (const p of phases) {
    const s = phaseStatus(ctx, p);
    if (["FAIL", "BLOCKED", "SETUP_FAILURE"].includes(s)) return `PREREQUISITE_PHASE_${p}_${s}`;
  }
  return null;
}

function benchmarkBlocked(ctx) {
  if (ctx.runtime.gatewayBenchmarkEnabled === true) return null;
  return "BENCHMARK_MODE_DISABLED";
}

// ------------------------------------------------------------------
// Phase 04 — baseline traffic
// ------------------------------------------------------------------

async function phase04(ctx) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, classification: "infrastructure", summary: `Prerequisite not satisfied: ${blocked}` };
  const benchBlocked = benchmarkBlocked(ctx);
  if (benchBlocked) return { status: "BLOCKED", blockedReason: benchBlocked, classification: "configuration", summary: "Gateway benchmark mode is required for decision accounting." };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", classification: "configuration", summary: "Request budget exhausted." };

  const evidence = await safePatch(ctx, BASELINE_POLICY, "phase04 baseline (behavior disabled)", { phase: "04" });
  if (!evidence.confirmed) {
    return { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", classification: "configuration", summary: `Policy not confirmed: ${evidence.reason}` };
  }
  const policySnap = evidence.resolvedPolicySnapshot;

  await ctx.gateway.resetBenchmark();
  const profileDef = ctx.config.profileDefinition;
  const catalog = buildBaselineScenarios("04");
  const scenarios = profileDef ? selectBaselineScenarios(catalog, profileDef) : catalog;
  const run = await runBrowserScenarioSet(ctx, {
    phase: "04",
    scenarios,
    identityLabel: "baseline-visitor",
    phasePolicy: policySnap,
    resetBenchmark: false,
  });
  const entries = ctx.ledger.byPhase("04").filter((e) => e.trafficClass === "controlled" && e.scenarioId);
  const matched = entries.filter((e) => e.benchmarkMatch?.matched).length;
  const decisions = countDecisions(entries);
  const statusCounts = {};
  for (const e of entries) statusCounts[e.scenarioStatus || "NOT_RUN"] = (statusCounts[e.scenarioStatus || "NOT_RUN"] || 0) + 1;
  let status = phaseStatusFromEntries(entries);
  if (run.budgetExhausted && status === "PASS") status = "PARTIAL";
  const classification = status === "FAIL" ? "product_defect" : run.budgetExhausted ? "configuration" : null;
  return {
    status,
    classification,
    blockedReason: status === "FAIL" ? "BASELINE_SCENARIO_ASSERTION_FAILED" : null,
    summary: `Baseline traffic (${ctx.config.profile || "custom"}): ${entries.length}/${scenarios.length} scenarios, matched=${matched}, decisions=${JSON.stringify(decisions)}, statuses=${JSON.stringify(statusCounts)}, clearedFastPathDelta=${run.clearedFastPathDelta}.`,
    details: {
      policy: policySnap,
      scenarioCount: scenarios.length,
      dispatched: entries.length,
      matched,
      decisions,
      statusCounts,
      budgetExhausted: run.budgetExhausted,
      clearedFastPathDelta: run.clearedFastPathDelta,
    },
  };
}

// ------------------------------------------------------------------
// Phase 05 — behavior tracking & AI (shadow invariance)
// ------------------------------------------------------------------

async function phase05(ctx) {
  const mode = ctx.config.behaviorMode;
  if (mode === "disabled") {
    ctx.artifacts.behaviorResults = {
      status: "NOT_RUN",
      requestedMode: mode,
      reason: "E2E_BEHAVIOR_MODE=disabled",
      note: "Phase 05 skipped by configuration; baseline behavior-disabled traffic still ran in phase 04.",
    };
    return { status: "NOT_RUN", blockedReason: "BEHAVIOR_MODE_DISABLED", summary: "Behavior mode disabled by configuration." };
  }
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  const benchBlocked = benchmarkBlocked(ctx);
  if (benchBlocked) return { status: "BLOCKED", blockedReason: benchBlocked, summary: "Gateway benchmark mode is required." };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", summary: "Request budget exhausted." };

  const profileDef = ctx.config.profileDefinition;
  const orgModelDir = modelDirForOrg(ctx.config, ctx.org.id);
  const modelFiles = {
    orgModelDir: path.relative(LAB_ROOT, orgModelDir),
    behaviorJoblibPresent: pathExists(path.join(orgModelDir, "behavior.joblib")),
    baseProfileBehaviorJoblibPresent: pathExists(
      path.join(ctx.config.aiModelStoreDir, "_base_models", ctx.config.aiProfile, "behavior.joblib"),
    ),
  };
  if (ctx.config.aiProfile === "small" && !modelFiles.baseProfileBehaviorJoblibPresent) {
    addLimitation(ctx, "05", "Selected AI profile 'small' has no behavior.joblib; behavior inference is not supported by this profile.");
  }

  const statusBefore = await ctx.ai.behaviorStatus(ctx.org.id);
  const backendModelBefore = await ctx.backend.getBehaviorModel();
  const bodyBefore = statusBefore.body || {};
  const modelState = {
    aiProfile: ctx.config.aiProfile,
    modelFiles,
    trainingStatus: bodyBefore.training_status ?? backendModelBefore.data?.ai?.trainingStatus ?? null,
    rolloutMode: bodyBefore.rollout_mode ?? backendModelBefore.data?.ai?.rolloutMode ?? null,
    modelReady: bodyBefore.model_ready ?? backendModelBefore.data?.ai?.modelReady ?? null,
    nSamples: bodyBefore.n_samples ?? backendModelBefore.data?.ai?.nSamples ?? null,
    behaviorStatusHttp: statusBefore.status,
    backendModelHttp: backendModelBefore.status,
  };

  // Rollout handling: shadow can be requested without a trained model; active
  // is only attempted when the model state supports it.
  const rolloutAttempts = [];
  let rolloutMode = modelState.rolloutMode;
  const wantsShadow = mode === "shadow" || mode === "both";
  const wantsActive = mode === "active" || mode === "both";
  if (wantsShadow && rolloutMode !== "shadow" && rolloutMode !== "active") {
    const r = await ctx.ai.setBehaviorRollout(ctx.org.id, "shadow");
    rolloutAttempts.push({ requested: "shadow", httpStatus: r.status, body: r.body });
    if (r.ok) rolloutMode = "shadow";
  }
  let activeAttempt = null;
  if (wantsActive) {
    const canActivate = modelState.modelReady === true && modelState.behaviorJoblibPresent && modelState.trainingStatus === "ready";
    if (!canActivate) {
      activeAttempt = {
        status: "BLOCKED",
        reason: !modelState.behaviorJoblibPresent
          ? "BEHAVIOR_COMPONENT_MISSING"
          : modelState.modelReady !== true
            ? "MODEL_NOT_READY"
            : "TRAINING_NOT_READY",
        note: "Active rollout was not forced because model requirements are not satisfied.",
      };
      addLimitation(ctx, "05", `Active behavior rollout not attempted: ${activeAttempt.reason}.`);
    } else {
      const r = await ctx.ai.setBehaviorRollout(ctx.org.id, "active");
      rolloutAttempts.push({ requested: "active", httpStatus: r.status, body: r.body });
      activeAttempt = { status: r.ok ? "ROLLOUT_ACCEPTED" : "ROLLOUT_REFUSED", httpStatus: r.status, body: r.body };
      if (r.ok) rolloutMode = "active";
    }
  }

  // One bounded training attempt (real lifecycle; never fabricate readiness).
  const trainAttempt = await ctx.backend.trainBehaviorModel();
  let trainingTimeline = [];
  if (trainAttempt.ok && trainAttempt.status !== 409) {
    const deadline = Date.now() + ctx.config.behaviorTrainingTimeoutMs;
    while (Date.now() < deadline) {
      const st = await ctx.ai.behaviorStatus(ctx.org.id);
      trainingTimeline.push({
        t: nowIso(),
        training_status: st.body?.training_status ?? null,
        rollout_mode: st.body?.rollout_mode ?? null,
        model_ready: st.body?.model_ready ?? null,
        n_samples: st.body?.n_samples ?? null,
      });
      if (st.body?.training_status === "ready" || st.body?.training_status === "failed") break;
      await sleep(2000);
    }
  } else if (trainAttempt.status === 409) {
    addLimitation(ctx, "05", "Behavior model training refused with 409 (insufficient qualified samples; requires 100 real telemetry samples).");
  }

  const statusAfter = await ctx.ai.behaviorStatus(ctx.org.id);
  const bodyAfter = statusAfter.body || {};
  const finalModelState = {
    ...modelState,
    trainingStatus: bodyAfter.training_status ?? modelState.trainingStatus,
    rolloutMode: bodyAfter.rollout_mode ?? rolloutMode ?? modelState.rolloutMode,
    modelReady: bodyAfter.model_ready ?? modelState.modelReady,
    nSamples: bodyAfter.n_samples ?? modelState.nSamples,
  };
  ctx.runtime.behaviorRolloutMode = finalModelState.rolloutMode;

  // Shadow invariance traffic: same 47 scenarios with behavior tracking enabled.
  const behaviorPolicy = { ...BASELINE_POLICY, enableBehaviorTracking: true, behaviorSampleRate: 100 };
  const evidence = await safePatch(ctx, behaviorPolicy, "phase05 behavior enabled", { phase: "05" });
  if (!evidence.confirmed) {
    const out = {
      status: "BLOCKED",
      blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED",
      requestedMode: mode,
      aiProfile: ctx.config.aiProfile,
      model: finalModelState,
      policyConfirmation: evidence,
      shadowInvariance: { result: "NOT_EVALUATED", reason: "POLICY_NOT_CONFIRMED" },
    };
    ctx.artifacts.behaviorResults = out;
    return { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", summary: `Policy not confirmed: ${evidence.reason}`, details: out };
  }

  const { context, page } = await createInstrumentedContext(ctx, { phase: "05", identityLabel: "behavior-visitor" });
  let entries05 = [];
  let budgetExhausted = false;
  let nav = null;
  try {
    await ctx.gateway.resetBenchmark();
    nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
    // Generate genuine browser telemetry before scenario traffic.
    try {
      await page.goto(`${ctx.config.publicBaseUrl}/catalog.html`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(500);
      await page.mouse.move(400, 280);
      await page.mouse.move(660, 440, { steps: 8 });
      await page.mouse.wheel(0, 500);
      await page.waitForTimeout(300);
      await page.goto(`${ctx.config.publicBaseUrl}/product.html?id=p-1`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(500);
      const add = page.locator("#add-to-cart").first();
      if ((await add.count()) > 0) await add.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(600);
    } catch {
      /* journey is best-effort; scenario traffic is still valid */
    }
    const scenarios = profileDef
      ? selectBaselineScenarios(buildBaselineScenarios("05"), profileDef, { behavior: true })
      : buildBaselineScenarios("05");
    const run = await runBrowserScenarioSet(ctx, {
      phase: "05",
      scenarios,
      identityLabel: "behavior-visitor",
      phasePolicy: evidence.resolvedPolicySnapshot,
      resetBenchmark: false,
    });
    budgetExhausted = run.budgetExhausted;
    entries05 = ctx.ledger.byPhase("05").filter((e) => e.trafficClass === "controlled" && e.scenarioId);
  } finally {
    await context.close().catch(() => {});
  }

  // Compare equivalent scenarios between phase 04 (disabled) and phase 05 (enabled/shadow).
  const entries04 = ctx.ledger.byPhase("04").filter((e) => e.trafficClass === "controlled" && e.scenarioId);
  const byId04 = new Map(entries04.map((e) => [String(e.scenarioId || "").replace(/^P04-/, ""), e]));
  const byId05 = new Map(entries05.map((e) => [String(e.scenarioId || "").replace(/^P05-/, ""), e]));
  const diffs = [];
  let compared = 0;
  let identical = 0;
  for (const [id, e05] of byId05.entries()) {
    const e04 = byId04.get(id);
    if (!e04 || !e04.decision || !e05.decision) continue;
    compared += 1;
    if (e04.decision === e05.decision) identical += 1;
    else {
      diffs.push({
        catalogId: id,
        scenarioId: id,
        scenarioIdDisabled: e04.scenarioId,
        scenarioIdEnabled: e05.scenarioId,
        requestIdDisabled: e04.requestId,
        requestIdEnabled: e05.requestId,
        correlationIdDisabled: e04.benchmarkMatch?.record?.correlationId || e04.requestId,
        correlationIdEnabled: e05.benchmarkMatch?.record?.correlationId || e05.requestId,
        disabledDecision: e04.decision,
        enabledDecision: e05.decision,
        behaviorEnabled: e05.behaviorEnabled,
        behaviorOutcome: e05.behaviorOutcome,
        aiInvoked: e05.aiInvoked,
      });
    }
  }
  const behaviorObservedEntries = entries05.filter((e) => e.behaviorEnabled === true || e.behaviorOutcome);
  const behaviorOutcomeCounts = {};
  for (const e of entries05) {
    const o = e.behaviorOutcome || "null";
    behaviorOutcomeCounts[o] = (behaviorOutcomeCounts[o] || 0) + 1;
  }
  const validBehaviorOutcomes = entries05.filter((e) => e.behaviorOutcome === "valid").length;
  const rolloutEffective = finalModelState.rolloutMode === "shadow" || finalModelState.rolloutMode === "active";

  let invariance;
  if (!rolloutEffective) {
    invariance = {
      result: "NOT_EVALUATED",
      reason: `ROLLOUT_MODE_${String(finalModelState.rolloutMode || "unknown").toUpperCase()}_NOT_SHADOW`,
      comparedScenarios: compared,
      identicalDecisions: identical,
      differingDecisions: diffs.length,
    };
  } else if (compared === 0) {
    invariance = { result: "NOT_EVALUATED", reason: "NO_EVALUATED_SCENARIO_PAIRS", comparedScenarios: 0, identicalDecisions: 0, differingDecisions: 0 };
  } else if (behaviorObservedEntries.length === 0) {
    invariance = {
      result: "NOT_EVALUATED",
      reason: "BEHAVIOR_PIPELINE_NOT_OBSERVED_IN_BENCHMARK_RECORDS",
      comparedScenarios: compared,
      identicalDecisions: identical,
      differingDecisions: diffs.length,
    };
  } else if (diffs.length === 0) {
    invariance = {
      result: "PASS",
      reason: finalModelState.rolloutMode === "shadow"
        ? "All paired decisions identical while behavior pipeline was observed in Shadow mode."
        : "All paired decisions identical while behavior pipeline was observed (active mode does not require invariance).",
      comparedScenarios: compared,
      identicalDecisions: identical,
      differingDecisions: 0,
    };
  } else {
    invariance = {
      result: finalModelState.rolloutMode === "shadow" ? "FAIL" : "DIFFERENCES_OBSERVED",
      reason:
        finalModelState.rolloutMode === "shadow"
          ? "Behavior Shadow mode changed at least one final decision (invariance violated)."
          : "Decisions differed with behavior active; active mode is allowed to affect decisions.",
      comparedScenarios: compared,
      identicalDecisions: identical,
      differingDecisions: diffs.length,
      diffs,
    };
  }

  if (validBehaviorOutcomes === 0) {
    addLimitation(ctx, "05", `No Gateway benchmark record reported behaviorOutcome="valid" (counts=${JSON.stringify(behaviorOutcomeCounts)}); behavior feature delivery to AI is not proven.`);
  }

  const scenarioStatus = phaseStatusFromEntries(entries05);
  const statusCounts = {};
  for (const e of entries05) statusCounts[e.scenarioStatus || "NOT_RUN"] = (statusCounts[e.scenarioStatus || "NOT_RUN"] || 0) + 1;
  let overallStatus =
    invariance.result === "FAIL" || scenarioStatus === "FAIL"
      ? "FAIL"
      : invariance.result === "PASS" && scenarioStatus === "PASS"
        ? "PASS"
        : "PARTIAL";
  if (budgetExhausted && overallStatus === "PASS") overallStatus = "PARTIAL";
  const overallClassification =
    overallStatus === "FAIL"
      ? "product_defect"
      : overallStatus === "PARTIAL"
        ? budgetExhausted
          ? "configuration"
          : "missing_evidence"
        : null;

  const out = {
    status: overallStatus,
    classification: overallClassification,
    requestedMode: mode,
    aiProfile: ctx.config.aiProfile,
    policy: evidence.resolvedPolicySnapshot,
    model: finalModelState,
    rolloutAttempts,
    active: activeAttempt,
    training: {
      httpStatus: trainAttempt.status,
      body: trainAttempt.data ?? trainAttempt.raw ?? null,
      timeline: trainingTimeline,
    },
    traffic: {
      nav,
      scenarioCount: entries05.length,
      decisions: countDecisions(entries05),
      statusCounts,
      behaviorEnabledCount: entries05.filter((e) => e.behaviorEnabled === true).length,
      behaviorOutcomeCounts,
      validBehaviorOutcomes,
      budgetExhausted,
    },
    shadowInvariance: invariance,
    comparison: {
      phase04Count: entries04.length,
      phase05Count: entries05.length,
      comparedScenarios: compared,
      identicalDecisions: identical,
      differingDecisions: diffs.length,
      diffs,
    },
    note:
      "Script load, telemetry delivery, backend persistence, AI receipt, model availability and rollout are distinct states. Shadow invariance compares equivalent scenarios from separate fresh identities.",
  };
  ctx.artifacts.behaviorResults = out;
  return {
    status: out.status,
    classification: overallClassification,
    blockedReason: out.status === "PARTIAL" ? invariance.reason : out.status === "FAIL" ? "SHADOW_INVARIANCE_OR_SCENARIO_FAILED" : null,
    summary: `Behavior mode=${mode}, profile=${ctx.config.aiProfile}, rollout=${finalModelState.rolloutMode}, modelReady=${finalModelState.modelReady}, invariance=${invariance.result} (${invariance.comparedScenarios} compared), scenarioStatus=${scenarioStatus}.`,
    details: { invariance: invariance.result, model: finalModelState, statusCounts },
  };
}

// ------------------------------------------------------------------
// Phase 06 — clearance enabled/disabled
// ------------------------------------------------------------------

async function detectClearanceRuntime(ctx, policyConfirmed) {
  const healthBefore = await ctx.gateway.health();
  const clearedBefore = healthBefore.gateway?.clearedFastPath ?? null;
  const { context, page, collector } = await createInstrumentedContext(ctx, {
    phase: "06",
    identityLabel: "clearance-detect",
  });
  try {
    const nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
    const cookiesAfterHome = await context.cookies();
    let followUp1 = null;
    let followUp2 = null;
    try {
      const r1 = await page.goto(`${ctx.config.publicBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      followUp1 = r1 ? r1.status() : 0;
      await page.waitForTimeout(800);
      const r2 = await page.goto(`${ctx.config.publicBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      followUp2 = r2 ? r2.status() : 0;
      await page.waitForTimeout(800);
    } catch {
      /* recorded as null */
    }
    const cookiesFinal = await context.cookies();
    const healthAfter = await ctx.gateway.health();
    const clearedAfter = healthAfter.gateway?.clearedFastPath ?? null;
    const clearedDelta =
      typeof clearedBefore === "number" && typeof clearedAfter === "number" ? clearedAfter - clearedBefore : null;
    const clearanceCookie = cookieValue(cookiesFinal, "__falvex_clearance") || cookieValue(cookiesAfterHome, "__falvex_clearance");
    const jspass = cookieValue(cookiesFinal, "falvex_jspass") || cookieValue(cookiesAfterHome, "falvex_jspass");
    const challengeRequests = collector.requests.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge"));
    const challengeResponses = collector.responses.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge") || r.status === 401);

    let runtimeMode = "unknown";
    if (clearanceCookie || (typeof clearedDelta === "number" && clearedDelta > 0)) {
      runtimeMode = "enabled";
    } else if (jspass && !clearanceCookie && clearedDelta === 0) {
      runtimeMode = "disabled";
    }

    return {
      runtimeMode,
      evidence: {
        policyConfirmed: policyConfirmed === true,
        nav,
        followUpStatuses: [followUp1, followUp2],
        cookies: summarizeCookiesSafe(cookiesFinal),
        clearanceCookieIssued: Boolean(clearanceCookie),
        jspassIssued: Boolean(jspass),
        challengeRequests: challengeRequests.length,
        challengeResponses: challengeResponses.length,
        clearedFastPathBefore: clearedBefore,
        clearedFastPathAfter: clearedAfter,
        clearedFastPathDelta: clearedDelta,
        gatewayFileClearanceEnabledHint: ctx.config.gatewayFileClearanceEnabled,
        note:
          "Runtime mode is determined from observable behavior (issued clearance cookie and Gateway clearedFastPath counter), not from .env alone.",
      },
      clearanceToken: clearanceCookie || null,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function phase06(ctx) {
  // Clearance ON/OFF is verified on two independent runner-owned Gateway
  // processes (separate loopback ports, explicit CLEARANCE_ENABLED, config
  // handshake). The legacy single-process helpers below remain only as
  // unreferenced historical code and are never called.
  const result = await runIsolatedClearancePhase(ctx, {
    createInstrumentedContext,
    navigateUntilAllowed,
    prerequisiteBlocked,
    safePatch,
    registerPlanned,
  });
  if (ctx.lastValidClearanceToken) saveRunState(ctx);
  return result;
}

async function runClearanceEnabledChecks(ctx, policySnap) {
  const checks = {
    clearanceCookieIssued: false,
    challengeIssued: false,
    challengeSolved: false,
    followUpAllowed: false,
    tamperedTokenRejectedByFastPath: null,
    validTokenHitsFastPath: null,
  };
  let validToken = null;
  const { context, page, collector } = await createInstrumentedContext(ctx, {
    phase: "06",
    identityLabel: "clearance-enabled",
  });
  try {
    const nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
    await page.waitForTimeout(1000);
    let cookies = await context.cookies();
    // Follow-ups: the first allowed response may set the clearance cookie; the
    // second request with that cookie should use the fast path.
    let followStatus = null;
    let followOrigin = false;
    for (let i = 0; i < 2; i += 1) {
      try {
        const r = await page.goto(`${ctx.config.publicBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
        followStatus = r ? r.status() : 0;
        const body = await page.content().catch(() => "");
        followOrigin = body.includes("Cloud Router Pro") || body.includes('"ok":true');
        await page.waitForTimeout(700);
        cookies = await context.cookies();
      } catch {
        /* recorded via null */
      }
    }
    const clearanceCookie = cookieValue(cookies, "__falvex_clearance");
    validToken = clearanceCookie || null;
    checks.clearanceCookieIssued = Boolean(clearanceCookie);
    checks.challengeIssued =
      collector.responses.some((r) => r.status === 401) ||
      collector.requests.some((r) => r.pathname.startsWith("/.well-known/falvex/challenge"));
    checks.challengeSolved = Boolean(cookieValue(cookies, "falvex_jspass")) || Boolean(clearanceCookie);
    checks.followUpAllowed = followStatus === 200 && followOrigin;
    checks.nav = nav;
    checks.followUpStatus = followStatus;

    if (validToken) {
      // Valid token fast path via raw HTTPS.
      const h1 = await ctx.gateway.health();
      const before = h1.gateway?.clearedFastPath ?? null;
      const { entry: validEntry } = await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-VALID",
        path: "/api/products",
        headers: { Cookie: `__falvex_clearance=${validToken}` },
        identityLabel: "clearance-valid-token",
        note: "valid clearance token from enabled-mode browser context",
      });
      const h2 = await ctx.gateway.health();
      const after = h2.gateway?.clearedFastPath ?? null;
      const delta = typeof before === "number" && typeof after === "number" ? after - before : null;
      checks.validTokenHitsFastPath = delta != null ? delta > 0 : null;
      checks.validTokenFastPathDelta = delta;

      // Tampered token must not hit fast path.
      const tampered = `${validToken.slice(0, -1)}${validToken.endsWith("A") ? "B" : "A"}`;
      const h3 = await ctx.gateway.health();
      const before3 = h3.gateway?.clearedFastPath ?? null;
      await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-TAMPERED",
        path: "/api/products",
        headers: { Cookie: `__falvex_clearance=${tampered}` },
        identityLabel: "clearance-tampered-token",
        note: "tampered clearance token must not take the fast path",
      });
      const h4 = await ctx.gateway.health();
      const after4 = h4.gateway?.clearedFastPath ?? null;
      const delta4 = typeof before3 === "number" && typeof after4 === "number" ? after4 - before3 : null;
      checks.tamperedTokenFastPathDelta = delta4;
      checks.tamperedTokenRejectedByFastPath = delta4 != null ? delta4 === 0 : null;
      void validEntry;
    }
    await matchPhase(ctx, "06");
  } finally {
    await context.close().catch(() => {});
  }

  if (validToken) {
    ctx.lastValidClearanceToken = validToken;
    saveRunState(ctx);
  }

  const failures = [];
  if (!checks.clearanceCookieIssued) failures.push("CLEARANCE_COOKIE_NOT_ISSUED");
  if (!checks.followUpAllowed) failures.push("FOLLOW_UP_NOT_ALLOWED");
  if (checks.validTokenHitsFastPath === false) failures.push("VALID_TOKEN_FAST_PATH_NOT_OBSERVED");
  if (checks.tamperedTokenRejectedByFastPath === false) failures.push("TAMPERED_TOKEN_HIT_FAST_PATH");
  if (failures.length) {
    return {
      status: "FAIL",
      blockedReason: failures[0],
      summary: `Enabled-mode checks failed: ${failures.join(", ")}`,
      checks,
      policy: policySnap,
    };
  }
  const partial = checks.validTokenHitsFastPath !== true || checks.tamperedTokenRejectedByFastPath !== true;
  return {
    status: partial ? "PARTIAL" : "PASS",
    summary: `Clearance enabled: cookie issued=${checks.clearanceCookieIssued}, fast path=${checks.validTokenHitsFastPath}, tampered rejected=${checks.tamperedTokenRejectedByFastPath}.`,
    checks,
    policy: policySnap,
  };
}

async function runClearanceDisabledChecks(ctx, policySnap) {
  const checks = {
    noClearanceCookieIssued: false,
    clearedFastPathDeltaZero: false,
    oldValidTokenBypassRejected: null,
    invalidTokenRejected: null,
    headerBypassRejected: null,
    challengeMarkerBypassRejected: null,
    normalInspectionObserved: null,
  };

  const healthBefore = await ctx.gateway.health();
  const clearedBefore = healthBefore.gateway?.clearedFastPath ?? null;

  const { context, page, collector } = await createInstrumentedContext(ctx, {
    phase: "06",
    identityLabel: "clearance-disabled",
  });
  try {
    const nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
    await page.waitForTimeout(1000);
    let cookies = await context.cookies();
    for (let i = 0; i < 2; i += 1) {
      try {
        await page.goto(`${ctx.config.publicBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await page.waitForTimeout(700);
        cookies = await context.cookies();
      } catch {
        /* ignore */
      }
    }
    checks.nav = nav;
    checks.browserCookies = summarizeCookiesSafe(cookies);
    checks.noClearanceCookieIssued = !cookies.some((c) => c.name === "__falvex_clearance");
    checks.challengeMarkerPresent = cookies.some((c) => c.name === "falvex_jspass");

    const oldToken = ctx.lastValidClearanceToken || null;
    // 1) Old valid token (if available from a prior enabled run/state) as cookie.
    if (oldToken) {
      const h1 = await ctx.gateway.health();
      const b1 = h1.gateway?.clearedFastPath ?? null;
      await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-OLD-TOKEN-COOKIE",
        path: "/api/products",
        headers: { Cookie: `__falvex_clearance=${oldToken}` },
        identityLabel: "clearance-old-token-cookie",
        note: "old valid clearance token cookie in disabled mode must not bypass inspection",
      });
      const h2 = await ctx.gateway.health();
      const a1 = h2.gateway?.clearedFastPath ?? null;
      const d1 = typeof b1 === "number" && typeof a1 === "number" ? a1 - b1 : null;
      checks.oldValidTokenFastPathDelta = d1;
      checks.oldValidTokenBypassRejected = d1 != null ? d1 === 0 : null;
    } else {
      checks.oldValidTokenBypassRejected = "NOT_EVALUATED";
    }

    // 2) Synthetic invalid token as cookie.
    {
      const h1 = await ctx.gateway.health();
      const b1 = h1.gateway?.clearedFastPath ?? null;
      await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-INVALID-COOKIE",
        path: "/api/products",
        headers: { Cookie: "__falvex_clearance=invalid-lab-token" },
        identityLabel: "clearance-invalid-cookie",
      });
      const h2 = await ctx.gateway.health();
      const a1 = h2.gateway?.clearedFastPath ?? null;
      const d1 = typeof b1 === "number" && typeof a1 === "number" ? a1 - b1 : null;
      checks.invalidTokenFastPathDelta = d1;
      checks.invalidTokenRejected = d1 != null ? d1 === 0 : null;
    }

    // 3) Clearance header (old valid token if available, otherwise synthetic).
    {
      const headerToken = oldToken || "invalid-lab-token";
      const h1 = await ctx.gateway.health();
      const b1 = h1.gateway?.clearedFastPath ?? null;
      await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-HEADER",
        path: "/api/products",
        headers: { "x-falvex-clearance": headerToken },
        identityLabel: "clearance-header",
        note: "x-falvex-clearance header must not bypass inspection when clearance is disabled",
      });
      const h2 = await ctx.gateway.health();
      const a1 = h2.gateway?.clearedFastPath ?? null;
      const d1 = typeof b1 === "number" && typeof a1 === "number" ? a1 - b1 : null;
      checks.headerFastPathDelta = d1;
      checks.headerBypassRejected = d1 != null ? d1 === 0 : null;
    }

    // 4) Challenge-stage marker (falvex_jspass) must not act as a clearance bypass.
    {
      const h1 = await ctx.gateway.health();
      const b1 = h1.gateway?.clearedFastPath ?? null;
      await sendRawProbe(ctx, {
        phase: "06",
        scenarioId: "P06-CLR-JSPASS",
        path: "/api/products",
        headers: { Cookie: "falvex_jspass=invalid-lab-marker" },
        identityLabel: "clearance-jspass-marker",
        note: "JS challenge-stage marker must not grant a clearance fast-path bypass when clearance is disabled",
      });
      const h2 = await ctx.gateway.health();
      const a1 = h2.gateway?.clearedFastPath ?? null;
      const d1 = typeof b1 === "number" && typeof a1 === "number" ? a1 - b1 : null;
      checks.challengeMarkerFastPathDelta = d1;
      checks.challengeMarkerBypassRejected = d1 != null ? d1 === 0 : null;
    }

    const healthAfter = await ctx.gateway.health();
    const clearedAfter = healthAfter.gateway?.clearedFastPath ?? null;
    checks.clearedFastPathBefore = clearedBefore;
    checks.clearedFastPathAfter = clearedAfter;
    checks.clearedFastPathDelta =
      typeof clearedBefore === "number" && typeof clearedAfter === "number" ? clearedAfter - clearedBefore : null;
    checks.clearedFastPathDeltaZero = checks.clearedFastPathDelta === 0;
    checks.challengeRequestsObserved = collector.requests.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge")).length;

    await matchPhase(ctx, "06");
    const phaseEntries = ctx.ledger.byPhase("06").filter((e) => e.scenarioId && e.scenarioId.startsWith("P06-CLR-"));
    const inspected = phaseEntries.filter((e) => e.decisionSource === "gateway_benchmark" && e.decision).length;
    checks.rawProbeCount = phaseEntries.length;
    checks.normalInspectionObserved = phaseEntries.length > 0 && inspected === phaseEntries.length;
    checks.rawProbeDecisions = countDecisions(phaseEntries);
  } finally {
    await context.close().catch(() => {});
  }

  const failures = [];
  if (!checks.noClearanceCookieIssued) failures.push("CLEARANCE_COOKIE_ISSUED_WHILE_DISABLED");
  if (!checks.clearedFastPathDeltaZero) failures.push("CLEARED_FAST_PATH_INCREMENTED_WHILE_DISABLED");
  if (checks.invalidTokenRejected === false) failures.push("INVALID_TOKEN_BYPASSED");
  if (checks.headerBypassRejected === false) failures.push("CLEARANCE_HEADER_BYPASSED");
  if (checks.challengeMarkerBypassRejected === false) failures.push("CHALLENGE_MARKER_BYPASSED");
  if (checks.oldValidTokenBypassRejected === false) failures.push("OLD_VALID_TOKEN_BYPASSED");
  if (checks.normalInspectionObserved === false) failures.push("NORMAL_INSPECTION_NOT_OBSERVED");

  if (checks.oldValidTokenBypassRejected === "NOT_EVALUATED") {
    addLimitation(ctx, "06", "Old valid clearance token was unavailable (no previous enabled-mode token in state); old-token rejection recorded as NOT_EVALUATED, synthetic invalid token/header/marker checks still executed.");
  }

  if (failures.length) {
    return {
      status: "FAIL",
      blockedReason: failures[0],
      summary: `Disabled-mode checks failed: ${failures.join(", ")}`,
      checks,
      policy: policySnap,
    };
  }
  const partial = checks.oldValidTokenBypassRejected === "NOT_EVALUATED" || checks.normalInspectionObserved !== true;
  return {
    status: partial ? "PARTIAL" : "PASS",
    summary: `Clearance disabled: no cookie=${checks.noClearanceCookieIssued}, clearedFastPathDelta=${checks.clearedFastPathDelta}, oldTokenRejected=${checks.oldValidTokenBypassRejected}, headerRejected=${checks.headerBypassRejected}, markerRejected=${checks.challengeMarkerBypassRejected}.`,
    checks,
    policy: policySnap,
  };
}

// ------------------------------------------------------------------
// Phase 07 — identity & reputation
// ------------------------------------------------------------------

async function phase07(ctx) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", summary: "Request budget exhausted." };

  const neutral = {
    ...BASELINE_POLICY,
    enableJsChallenge: true,
    challengeAllVisitors: false,
  };
  const neutralEvidence = await safePatch(ctx, neutral, "phase07 identity neutral policy", { phase: "07" });
  if (!neutralEvidence.confirmed) {
    const out = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", summary: `Policy not confirmed: ${neutralEvidence.reason}` };
    ctx.artifacts.identityResults = out;
    return { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", summary: out.summary };
  }

  const profileDef = ctx.config.profileDefinition;
  const plan = {
    identityBrowserContexts: profileDef?.identityBrowserContexts ?? 2,
    identityBrowserRequests: profileDef?.identityBrowserRequests ?? 3,
    identityRawKeys: profileDef?.identityRawKeys ?? 10,
    identityBanScenarios: profileDef?.identityBanScenarios ?? 4,
    orgIsolationCheck: ctx.config.orgIsolationCheck === true,
    crossOrgProbes: profileDef?.crossOrgProbes ?? 2,
  };
  const definitions = buildIdentityProbeDefinitions();
  const browserIdentity = {};
  const rawProbes = {};

  // Browser-based device/session identity checks (fresh isolated contexts).
  // Context/request counts are bounded by the selected profile.
  const browserRuns = [];
  const browserLabels = ["identity-a", "identity-b"].slice(0, Math.max(1, plan.identityBrowserContexts));
  try {
    for (const label of browserLabels) {
      const { context, page } = await createInstrumentedContext(ctx, { phase: "07", identityLabel: label });
      try {
        await ctx.gateway.resetBenchmark();
        const nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
        const cookiesBefore = await context.cookies();
        const didBefore = cookieValue(cookiesBefore, "__Host-falvex_did");
        for (let i = 1; i <= plan.identityBrowserRequests; i += 1) {
          const scenarioId = `P07-${label}-REQ-${i}`;
          registerPlanned(ctx, {
            scenarioId,
            phase: "07",
            expectedDecision: "ALLOW",
            expectedClass: "legitimate",
            eligibleForAccuracy: false,
          });
          const entry = ctx.ledger.addEntry({
            phase: "07",
            scenarioId,
            kind: "probe",
            trafficClass: "controlled",
            clientType: "browser_fetch",
            identityLabel: label,
            method: "GET",
            path: "/api/products",
            expectedClass: "legitimate",
            expectedDecision: "ALLOW",
            expectedAiInvocation: "any",
            assertionMode: "decision",
            intendedMechanism: "none",
            eligibleForAccuracy: false,
            phasePolicy: neutralEvidence.resolvedPolicySnapshot,
          });
          await browserFetchScenario(page, entry, ctx.config);
          await sleep(70);
        }
        await page.waitForTimeout(800);
        const cookiesAfter = await context.cookies();
        const didAfter = cookieValue(cookiesAfter, "__Host-falvex_did");
        const summary = summarizeCookiesSafe(cookiesAfter);
        browserRuns.push({
          label,
          navStatus: nav.status,
          device: summary.deviceId,
          session: summary.sessionId,
          deviceStableAcrossRequests: Boolean(didBefore) && didBefore === didAfter,
          deviceCookieLength43: summary.deviceId.present && summary.deviceId.length === 43,
          didDigestPrefix: digestPrefix(didBefore),
        });
        await matchPhase(ctx, "07");
      } finally {
        await context.close().catch(() => {});
      }
    }
  } catch (err) {
    if (err instanceof BudgetExhaustedError) addLimitation(ctx, "07", err.message);
    else throw err;
  }

  browserIdentity.runA = browserRuns[0] || null;
  browserIdentity.runB = browserRuns[1] || null;
  browserIdentity.contextsPlanned = plan.identityBrowserContexts;
  browserIdentity.requestsPerContext = plan.identityBrowserRequests;
  browserIdentity.deviceIdStable =
    browserRuns.length > 0 ? browserRuns.every((r) => r.deviceStableAcrossRequests && r.deviceCookieLength43) : "NOT_EVALUATED";
  browserIdentity.distinctDevices =
    browserRuns.length >= 2
      ? Boolean(browserRuns[0].didDigestPrefix) &&
        Boolean(browserRuns[1].didDigestPrefix) &&
        browserRuns[0].didDigestPrefix !== browserRuns[1].didDigestPrefix
      : "SKIPPED_BY_PROFILE";
  browserIdentity.secureAndHttpOnly =
    browserRuns.length > 0 ? browserRuns.every((r) => r.device.secure === true && r.device.httpOnly === true) : "NOT_EVALUATED";
  browserIdentity.note =
    "Raw device/session cookie values are never recorded; only presence, length, flags and SHA-256 digest prefixes are stored.";

  // Raw HTTPS identity probes with controlled cookies.
  const did1 = randomIdentityToken();
  const did2 = randomIdentityToken();
  const sid1 = randomIdentityToken();
  const sid2 = randomIdentityToken();
  const fp1 = `labfp_${crypto.randomBytes(8).toString("hex")}`;
  const probePlan = [
    {
      key: "deviceId",
      scenarioId: "P07-RAW-DEVICE-1",
      cookie: `__Host-falvex_did=${did1}; __Host-falvex_sid=${sid1}`,
      identityLabel: "raw-device-id-1",
    },
    {
      key: "deviceId",
      scenarioId: "P07-RAW-DEVICE-2",
      cookie: `__Host-falvex_did=${did1}; __Host-falvex_sid=${sid2}`,
      identityLabel: "raw-device-id-1-new-session",
    },
    {
      key: "sessionId",
      scenarioId: "P07-RAW-SESSION-ONLY",
      cookie: `__Host-falvex_sid=${sid1}`,
      identityLabel: "raw-session-only",
    },
    {
      key: "distinctDevice",
      scenarioId: "P07-RAW-DEVICE-2-ONLY",
      cookie: `__Host-falvex_did=${did2}; __Host-falvex_sid=${sid2}`,
      identityLabel: "raw-device-id-2",
    },
    {
      key: "fingerprintFallback",
      scenarioId: "P07-RAW-FP-ONLY",
      cookie: `falvex_fp=${fp1}`,
      identityLabel: "raw-fingerprint-only",
    },
    {
      key: "ambiguousFingerprint",
      scenarioId: "P07-RAW-FP-AMBIG-1",
      cookie: `__Host-falvex_did=${did1}; __Host-falvex_sid=${sid1}; falvex_fp=${fp1}`,
      identityLabel: "raw-ambiguous-fp-device-1",
    },
    {
      key: "ambiguousFingerprint",
      scenarioId: "P07-RAW-FP-AMBIG-2",
      cookie: `__Host-falvex_did=${did2}; __Host-falvex_sid=${sid2}; falvex_fp=${fp1}`,
      identityLabel: "raw-ambiguous-fp-device-2",
    },
    {
      key: "tlsOnly",
      scenarioId: "P07-RAW-TLS-ONLY-1",
      cookie: null,
      identityLabel: "raw-tls-only",
      note: "no identity cookies; TLS fingerprint is supporting evidence only",
    },
    {
      key: "tlsOnly",
      scenarioId: "P07-RAW-TLS-ONLY-2",
      cookie: null,
      identityLabel: "raw-tls-only",
    },
    {
      key: "missingIdentity",
      scenarioId: "P07-RAW-MISSING-IDENTITY",
      cookie: null,
      identityLabel: "raw-missing-identity",
      note: "no usable identity: must not fall back to IP as device identity",
    },
  ];

  try {
    await ctx.gateway.resetBenchmark();
    const selectedProbes = probePlan.slice(0, Math.max(0, Math.min(probePlan.length, plan.identityRawKeys)));
    for (const p of selectedProbes) {
      registerPlanned(ctx, {
        scenarioId: p.scenarioId,
        phase: "07",
        expectedDecision: null,
        expectedClass: "legitimate",
        eligibleForAccuracy: false,
      });
      const headers = p.cookie ? { Cookie: p.cookie } : {};
      const { entry, res } = await sendRawProbe(ctx, {
        phase: "07",
        scenarioId: p.scenarioId,
        path: definitions[p.key]?.path || "/api/products",
        headers,
        identityLabel: p.identityLabel,
        expectedClass: "legitimate",
        eligibleForAccuracy: false,
        note: p.note || definitions[p.key]?.description || null,
      });
      const bucket = rawProbes[p.key] || { probes: [] };
      bucket.probes.push({
        scenarioId: p.scenarioId,
        httpStatus: res.status,
        decision: null,
        identityLabel: p.identityLabel,
        cookieKind: p.cookie ? p.cookie.split("=")[0].replace(/^Cookie: /, "") : "none",
        note: p.note || null,
      });
      rawProbes[p.key] = bucket;
      void entry;
    }
    await sleep(800);
    await matchPhase(ctx, "07");
    // Populate decisions from matched benchmark records.
    const phaseEntries = ctx.ledger.byPhase("07");
    for (const [key, bucket] of Object.entries(rawProbes)) {
      for (const probe of bucket.probes) {
        const e = phaseEntries.find((x) => x.scenarioId === probe.scenarioId);
        probe.decision = e?.decision ?? null;
        probe.benchmarkMatched = e?.benchmarkMatch?.matched === true;
        probe.originServed = e?.originServed ?? null;
      }
      bucket.decisions = countDecisions(
        bucket.probes.map((p) => ({ decision: p.decision })).filter((x) => x.decision),
      );
      bucket.matchedCount = bucket.probes.filter((p) => p.benchmarkMatched).length;
    }
  } catch (err) {
    if (err instanceof BudgetExhaustedError) addLimitation(ctx, "07", err.message);
    else throw err;
  }

  // Temporary identity ban test (challenge failures with fixed DEVICE_ID).
  // Profile-gated: smoke profiles skip this subphase entirely.
  let temporaryBan = { status: "NOT_RUN" };
  let identityBanTestDid = null;
  if (plan.identityBanScenarios <= 0) {
    temporaryBan = {
      status: "SKIPPED",
      reason: "IDENTITY_BAN_SUBPHASE_NOT_IN_PROFILE",
      planned: 0,
      profile: ctx.config.profile || null,
    };
  } else {
    try {
      const banPolicy = {
        ...BASELINE_POLICY,
        enableJsChallenge: true,
        challengeAllVisitors: true,
        autoBanAfterFails: 2,
        temporaryBanMinutes: 5,
        banOnMaxRequests: false,
      };
      const banEvidence = await safePatch(ctx, banPolicy, "phase07 temporary identity ban policy", { phase: "07" });
      if (!banEvidence.confirmed) {
        temporaryBan = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", reason: banEvidence.reason };
      } else {
        await ctx.gateway.resetBenchmark();
        const bannedDid = randomIdentityToken();
        const bannedSid = randomIdentityToken();
        const controlDid = randomIdentityToken();
        const controlSid = randomIdentityToken();
        const allDefs = buildIdentityBanScenarios("07");
        const defs = allDefs.slice(0, Math.min(allDefs.length, plan.identityBanScenarios));
        const seq = [];
        const sendBanProbe = async (sc, cookie) => {
          registerPlanned(ctx, sc, "07");
          const { entry, res } = await sendRawProbe(ctx, {
            phase: "07",
            scenarioId: sc.scenarioId,
            path: sc.path,
            method: sc.method || "GET",
            headers: { Cookie: cookie, ...(sc.headers || {}) },
            body: sc.body,
            identityLabel: sc.id,
            expectedClass: sc.expectedClass ?? null,
            expectedDecision: sc.expectedDecision ?? null,
            assertionMode: sc.assertionMode || "decision",
            intendedMechanism: sc.intendedMechanism ?? null,
            enforcementType: sc.enforcementType || null,
            eligibleForAccuracy: false,
            note: sc.description,
          });
          seq.push({
            scenarioId: sc.scenarioId,
            id: sc.id,
            httpStatus: res.status,
            decision: null,
            failCount: entry.bodyFields?.failCount ?? null,
            banned: entry.bodyFields?.banned ?? null,
            entry,
          });
        };
        let redisCleanup = null;
        try {
          await sendBanProbe(defs[0], `__Host-falvex_did=${bannedDid}; __Host-falvex_sid=${bannedSid}`);
          await sendBanProbe(defs[1], `__Host-falvex_did=${bannedDid}; __Host-falvex_sid=${bannedSid}`);
          await sendBanProbe(defs[2], `__Host-falvex_did=${bannedDid}; __Host-falvex_sid=${bannedSid}`);
          await sendBanProbe(defs[3], `__Host-falvex_did=${controlDid}; __Host-falvex_sid=${controlSid}`);
          await sleep(800);
          await matchPhase(ctx, "07");
          for (const s of seq) {
            s.decision = s.entry.decision;
            s.scenarioStatus = s.entry.scenarioStatus ?? null;
          }
          const bannedProbe = seq.find((s) => s.id === "IDBAN-BANNED");
          const controlProbe = seq.find((s) => s.id === "IDBAN-CONTROL");
          const failProbes = seq.filter((s) => s.id.startsWith("IDBAN-F"));
          const identityBanObserved =
            bannedProbe?.decision === "BLOCK" &&
            controlProbe?.decision !== "BLOCK" &&
            (controlProbe?.decision === "CHALLENGE" || controlProbe?.decision === "ALLOW");
          if (identityBanObserved) identityBanTestDid = bannedDid;
          temporaryBan = {
            status: identityBanObserved ? "PASS" : bannedProbe?.decision ? "FAIL" : "NOT_EVALUATED",
            sequence: seq.map((s) => ({
              id: s.id,
              httpStatus: s.httpStatus,
              decision: s.decision,
              scenarioStatus: s.scenarioStatus,
              failCount: s.failCount,
              banned: s.banned,
            })),
            challengeFailDecisions: failProbes.map((s) => s.decision),
            bannedIdentityDecision: bannedProbe?.decision ?? null,
            freshIdentityControlDecision: controlProbe?.decision ?? null,
            identityBanObserved,
            note:
              "Fixed DEVICE_ID fails JS challenge twice; the banned identity is expected to be blocked while a fresh DEVICE_ID is only challenged/allowed. IP thresholds were kept high and banOnMaxRequests=false to isolate identity reputation.",
          };
          if (!identityBanObserved) {
            addLimitation(ctx, "07", "Temporary identity ban was not clearly observed (banned identity decision=" + String(bannedProbe?.decision) + ", control=" + String(controlProbe?.decision) + ").");
          }
        } finally {
          try {
            redisCleanup = cleanupScopedRedisKeys(ctx.config.redisContainer, {
              orgId: ctx.org.id,
              exactKeys: [
                `falvex:chal:fail:${ctx.org.id}:DEVICE_ID:${sha256Hex(bannedDid)}`,
                `falvex:ban:device:${ctx.org.id}:${sha256Hex(bannedDid)}`,
                `falvex:ban:session:${ctx.org.id}:${sha256Hex(bannedSid)}`,
              ],
              prefixes: [`falvex:ban:dev:${ctx.org.id}:`],
            });
          } catch (cleanupErr) {
            redisCleanup = { performed: false, error: String(cleanupErr?.message || cleanupErr) };
          }
          temporaryBan.redisCleanup = {
            performed: redisCleanup.performed === true,
            deletedCount: redisCleanup.deletedCount ?? 0,
            failedCount: Array.isArray(redisCleanup.failed) ? redisCleanup.failed.length : 0,
          };
        }
      }
    } catch (err) {
      if (err instanceof BudgetExhaustedError) addLimitation(ctx, "07", err.message);
      else throw err;
    }
  }

  // DB evidence scoped to this organization (aggregate identity resolution proof).
  let dbEvidence = null;
  if (ctx.config.dbEvidence) {
    try {
      ctx.db = ctx.db || createDbClient(ctx.secrets);
      dbEvidence = await collectDbEvidence(ctx.db, { orgId: ctx.org.id, serverId: ctx.server.id });
    } catch (err) {
      dbEvidence = { available: false, reason: "DB_QUERY_FAILED", error: String(err?.message || err) };
    }
  } else {
    dbEvidence = { available: false, reason: "E2E_DB_EVIDENCE=false" };
  }
  if (dbEvidence.available) {
    rawProbes.dbAggregate = {
      securityEventIdentityCoverage: {
        totalEvents: dbEvidence.securityEvents?.total ?? null,
        withDeviceId: dbEvidence.securityEvents?.withDeviceId ?? null,
        withSessionId: dbEvidence.securityEvents?.withSessionId ?? null,
        withDeviceFingerprint: dbEvidence.securityEvents?.withDeviceFingerprint ?? null,
        withJa3: dbEvidence.securityEvents?.withJa3 ?? null,
        withJa4: dbEvidence.securityEvents?.withJa4 ?? null,
      },
      reputationByType: dbEvidence.reputation?.byIdentityType ?? null,
      reputationBanned: dbEvidence.reputation?.banned ?? null,
      ipValuedSubjectKeys: dbEvidence.reputation?.ipValuedSubjectKeys ?? null,
      organizationScoped: dbEvidence.reputation?.organizationScoped === true,
    };
  }

  // Organization isolation checks.
  const isolation = {
    scopedResolution: true,
    resolvedOrganizationId: ctx.org.id,
    nonexistentHostRejected: null,
    dbOrganizationScoped: dbEvidence.available ? dbEvidence.securityEvents?.organizationScoped === true : "UNAVAILABLE",
    crossOrg: { status: "NOT_RUN" },
    note: "All run state is keyed by the provisioned organization/server; server resolution is organization-scoped.",
  };
  try {
    const other = await ctx.backend.resolvePolicy(`nonexistent-${ctx.config.runId}.falvex-lab.test`);
    isolation.nonexistentHostRejected = other.status === 404;
  } catch {
    isolation.nonexistentHostRejected = null;
  }
  if (!plan.orgIsolationCheck || plan.crossOrgProbes <= 0) {
    isolation.crossOrg = {
      status: "SKIPPED",
      reason: "ORG_ISOLATION_NOT_IN_PROFILE",
      profile: ctx.config.profile || null,
    };
  } else if (ctx.isolation?.available) {
    const isoBackend = createBackendClient(ctx.config, ctx.isolation.token, ctx.secrets, ctx.http);
    let isoOriginalPatch = null;
    let isoOriginalCapture = null;
    try {
      try {
        const isoOriginal = await isoBackend.getPolicy();
        if (isoOriginal.ok && isoOriginal.policy) {
          isoOriginalPatch = projectPolicyPatch(isoOriginal.policy);
          isoOriginalCapture = {
            capturedAt: nowIso(),
            source: "GET /policies/me",
            fieldCount: Object.keys(isoOriginalPatch).length,
          };
        } else {
          isoOriginalCapture = {
            capturedAt: nowIso(),
            source: "GET /policies/me",
            error: isoOriginal.error || `HTTP_${isoOriginal.status}`,
            fieldCount: 0,
          };
        }
      } catch (captureErr) {
        isoOriginalCapture = {
          capturedAt: nowIso(),
          source: "GET /policies/me",
          error: String(captureErr?.message || captureErr),
          fieldCount: 0,
        };
      }
      const isoPolicy = {
        ...(isoOriginalPatch && Object.keys(isoOriginalPatch).length ? isoOriginalPatch : BASELINE_POLICY),
        enableJsChallenge: true,
        challengeAllVisitors: true,
        autoBanAfterFails: 2,
        temporaryBanMinutes: 5,
        banOnMaxRequests: false,
      };
      const isoPatch = await patchPolicyAndConfirm({
        backend: isoBackend,
        gateway: ctx.gateway,
        config: ctx.config,
        patch: isoPolicy,
        label: "isolation org strict policy",
        log: (m) => console.log(m),
        host: ctx.isolation.domain,
      });
      const primaryResolve = await ctx.backend.resolvePolicy(ctx.config.serverDomain);
      const isoResolve = await isoBackend.resolvePolicy(ctx.isolation.domain);
      // Cross-org ban isolation: the DEVICE_ID banned in the primary org (when
      // the identity-ban subphase ran) must not be blocked by identity
      // reputation on the isolation server.
      const bannedDidForIsolation = identityBanTestDid || randomIdentityToken();
      registerPlanned(ctx, {
        scenarioId: "P07-ISO-ORG-A",
        phase: "07",
        expectedDecision: "CHALLENGE_OR_ALLOW",
        expectedClass: "legitimate",
        eligibleForAccuracy: false,
      });
      const isoProbe1 = await sendRawProbe(ctx, {
        phase: "07",
        scenarioId: "P07-ISO-ORG-A",
        path: "/api/products",
        headers: { Cookie: `__Host-falvex_did=${bannedDidForIsolation}; __Host-falvex_sid=${randomIdentityToken()}` },
        identityLabel: "isolation-primary-org",
        hostDomain: ctx.isolation.domain,
        expectedClass: "legitimate",
        expectedDecision: "CHALLENGE_OR_ALLOW",
        eligibleForAccuracy: false,
        note: "isolation tenant traffic (not primary org); reuses primary-org banned DEVICE_ID when available",
      });
      registerPlanned(ctx, {
        scenarioId: "P07-ISO-ORG-B",
        phase: "07",
        expectedDecision: "CHALLENGE_OR_ALLOW",
        expectedClass: "legitimate",
        eligibleForAccuracy: false,
      });
      const isoProbe2 = await sendRawProbe(ctx, {
        phase: "07",
        scenarioId: "P07-ISO-ORG-B",
        path: "/api/products",
        headers: { Cookie: `__Host-falvex_did=${randomIdentityToken()}; __Host-falvex_sid=${randomIdentityToken()}` },
        identityLabel: "isolation-other-identity",
        hostDomain: ctx.isolation.domain,
        expectedClass: "legitimate",
        expectedDecision: "CHALLENGE_OR_ALLOW",
        eligibleForAccuracy: false,
      });
      await matchPhase(ctx, "07");
      isolation.crossOrg = {
        status:
          isoPatch.confirmed && primaryResolve.organizationId === ctx.org.id && isoResolve.organizationId === ctx.isolation.orgId
            ? "PASS"
            : "PARTIAL",
        isolationOrgId: ctx.isolation.orgId,
        isolationDomain: ctx.isolation.domain,
        isolationPolicyConfirmed: isoPatch.confirmed === true,
        isolationPolicyReason: isoPatch.reason ?? null,
        originalPolicyCaptured: isoOriginalCapture,
        primaryOrgResolvedUnchanged: primaryResolve.organizationId === ctx.org.id,
        isolationOrgResolved: isoResolve.organizationId === ctx.isolation.orgId,
        isolationTrafficHttpStatuses: [isoProbe1.res.status, isoProbe2.res.status],
        reusedPrimaryBannedDeviceId: identityBanTestDid != null,
        note: "Policy of the second organization was changed; primary organization resolution must remain unchanged. Cross-org traffic probes are auxiliary evidence only.",
      };
    } catch (err) {
      isolation.crossOrg = { status: "NOT_EVALUATED", reason: "ISOLATION_CHECK_FAILED", error: String(err?.message || err) };
      addLimitation(ctx, "07", `Organization isolation traffic check failed: ${err?.message || err}`);
    } finally {
      let isoRestore;
      if (isoOriginalPatch && Object.keys(isoOriginalPatch).length) {
        try {
          const restorePatch = await patchPolicyAndConfirm({
            backend: isoBackend,
            gateway: ctx.gateway,
            config: ctx.config,
            patch: isoOriginalPatch,
            label: "isolation org restore captured original policy",
            log: (m) => console.log(m),
            host: ctx.isolation.domain,
          });
          const verify = await isoBackend.resolvePolicy(ctx.isolation.domain);
          isoRestore = {
            attempted: true,
            confirmed: restorePatch.confirmed === true,
            alreadyEffective: restorePatch.alreadyEffective === true,
            reason: restorePatch.reason ?? null,
            resolvedMatchesOriginal: verify.ok && policyEditableEquals(isoOriginalPatch, verify.policy),
          };
          if (!isoRestore.confirmed || !isoRestore.resolvedMatchesOriginal) {
            addLimitation(ctx, "07", "Isolation organization policy restore was not fully verified.");
          }
        } catch (restoreErr) {
          isoRestore = { attempted: true, confirmed: false, error: String(restoreErr?.message || restoreErr) };
          addLimitation(ctx, "07", `Isolation organization policy restore failed: ${restoreErr?.message || restoreErr}`);
        }
      } else {
        isoRestore = { attempted: false, reason: "ORIGINAL_ISOLATION_POLICY_NOT_CAPTURED" };
      }
      if (isolation.crossOrg && typeof isolation.crossOrg === "object") isolation.crossOrg.policyRestore = isoRestore;
    }
  } else {
    isolation.crossOrg = { status: "NOT_EVALUATED", reason: ctx.isolation?.reason || "ISOLATION_TENANT_UNAVAILABLE" };
  }

  // Evaluate missing-identity / IP-as-device rules from DB evidence.
  const ipAsDevice =
    dbEvidence.available ? (dbEvidence.reputation?.ipValuedSubjectKeys ?? 0) > 0 : null;
  const identityBanRequired = plan.identityBanScenarios > 0;
  const isolationRequired = plan.orgIsolationCheck === true && plan.crossOrgProbes > 0;

  const checks = {
    deviceIdStable: browserIdentity.deviceIdStable === true,
    distinctDevices:
      browserIdentity.distinctDevices === "SKIPPED_BY_PROFILE"
        ? "SKIPPED_BY_PROFILE"
        : browserIdentity.distinctDevices === true,
    deviceCookieSecureHttpOnly: browserIdentity.secureAndHttpOnly === true,
    sessionOnlyProcessed: rawProbes.sessionId?.matchedCount > 0,
    tlsOnlyProcessed: rawProbes.tlsOnly?.matchedCount > 0,
    missingIdentityProcessed: rawProbes.missingIdentity?.matchedCount > 0,
    noIpValuedDeviceIdentity: ipAsDevice === null ? "NOT_EVALUATED" : ipAsDevice === false,
    temporaryIdentityBan: temporaryBan.status,
    organizationIsolation: isolation.crossOrg.status,
  };

  const failures = [];
  if (!checks.deviceIdStable) failures.push("DEVICE_ID_NOT_STABLE_OR_WRONG_LENGTH");
  if (checks.distinctDevices === false) failures.push("DISTINCT_DEVICES_NOT_OBSERVED");
  if (!checks.deviceCookieSecureHttpOnly) failures.push("DEVICE_COOKIE_FLAGS_INVALID");
  if (checks.noIpValuedDeviceIdentity === false) failures.push("IP_VALUED_DEVICE_IDENTITY_FOUND");
  if (checks.temporaryIdentityBan === "FAIL") failures.push("IDENTITY_BAN_TEST_FAILED");

  let status = "PASS";
  if (failures.length) status = "FAIL";
  else if (
    checks.noIpValuedDeviceIdentity === "NOT_EVALUATED" ||
    (identityBanRequired && checks.temporaryIdentityBan !== "PASS") ||
    (isolationRequired && checks.organizationIsolation !== "PASS")
  ) {
    status = "PARTIAL";
  }

  const out = {
    status,
    policy: neutralEvidence.resolvedPolicySnapshot,
    browserIdentity,
    rawProbes,
    temporaryBan,
    organizationIsolation: isolation,
    ipSeparation: {
      note: "IP/network protection is exercised separately in the final destructive subphase (08-ip-ban) after all clean-IP phases. An IP-level block is never counted as device reputation or AI detection.",
      ipValuedDeviceIdentity: ipAsDevice,
    },
    dbEvidence: dbEvidence.available
      ? {
          available: true,
          reputation: dbEvidence.reputation,
          securityEvents: {
            total: dbEvidence.securityEvents.total,
            byDecision: dbEvidence.securityEvents.byDecision,
            withDeviceId: dbEvidence.securityEvents.withDeviceId,
            withSessionId: dbEvidence.securityEvents.withSessionId,
            withDeviceFingerprint: dbEvidence.securityEvents.withDeviceFingerprint,
            withJa3: dbEvidence.securityEvents.withJa3,
            withJa4: dbEvidence.securityEvents.withJa4,
          },
        }
      : dbEvidence,
    checks,
    note:
      "Identity evidence uses hashed contracts only. Raw cookies are never persisted or printed; probes use fresh random 256-bit tokens per run.",
  };
  ctx.artifacts.identityResults = out;
  return {
    status,
    blockedReason: failures[0] || null,
    summary: `Identity: deviceStable=${checks.deviceIdStable}, distinct=${checks.distinctDevices}, identityBan=${temporaryBan.status}, orgIsolation=${isolation.crossOrg.status}, noIpDevice=${checks.noIpValuedDeviceIdentity}.`,
    details: { checks },
  };
}

// ------------------------------------------------------------------
// Phase 08 — policy variants + challenge lifecycle (non-destructive part)
// ------------------------------------------------------------------

async function phase08(ctx) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  const benchBlocked = benchmarkBlocked(ctx);
  if (benchBlocked) return { status: "BLOCKED", blockedReason: benchBlocked, summary: "Gateway benchmark mode is required." };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", summary: "Request budget exhausted." };

  const subphases = {};
  const policyResults = {
    generatedAt: nowIso(),
    propagationEvidence: [],
    subphases,
    rateLimit: null,
    ipBan: null,
  };
  ctx.artifacts.policyResults = policyResults;

  const profileDef = ctx.config.profileDefinition;

  // ---- 08-policy-strict ----
  {
    const strictInProfile = profileDef ? selectPolicyVariant(profileDef, "strict") : true;
    if (!strictInProfile) {
      subphases.strict = { status: "SKIPPED", reason: "POLICY_VARIANT_NOT_IN_PROFILE" };
    } else {
      const strictPolicy = {
        ...BASELINE_POLICY,
        allowMaxScore: 10,
        rateLimitMaxScore: 25,
        challengeMaxScore: 45,
        challengeAllVisitors: true,
        enableBehaviorTracking: false,
      };
      const ev = await safePatch(ctx, strictPolicy, "phase08 policy strict", { phase: "08" });
      policyResults.propagationEvidence.push(ev);
      if (!ev.confirmed) {
        subphases.strict = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", evidence: ev };
      } else {
        const strictScenarios = buildPolicyScenarios(
          "08",
          "strict",
          profileDef?.policyVariantLevels?.strict || null,
        );
        const run = await runBrowserScenarioSet(ctx, {
          phase: "08",
          scenarios: strictScenarios,
          identityLabel: "policy-strict",
          phasePolicy: ev.resolvedPolicySnapshot,
          resetBenchmark: true,
        });
        const entries = ctx.ledger
          .byPhase("08")
          .filter((e) => e.trafficClass === "controlled" && e.identityLabel === "policy-strict" && e.scenarioId);
        let status = phaseStatusFromEntries(entries);
        if (run.budgetExhausted && status === "PASS") status = "PARTIAL";
        subphases.strict = {
          status,
          scenarios: entries.length,
          plannedScenarios: strictScenarios.length,
          decisions: countDecisions(entries),
          statusCounts: countScenarioStatuses(entries),
          policy: ev.resolvedPolicySnapshot,
          budgetExhausted: run.budgetExhausted === true,
          clearedFastPathDelta: run.clearedFastPathDelta ?? null,
        };
      }
    }
  }

  // ---- 08-policy-permissive ----
  {
    const permissiveInProfile = profileDef ? selectPolicyVariant(profileDef, "permissive") : true;
    if (!permissiveInProfile) {
      subphases.permissive = { status: "SKIPPED", reason: "POLICY_VARIANT_NOT_IN_PROFILE" };
    } else {
      const permissivePolicy = {
        ...BASELINE_POLICY,
        allowMaxScore: 70,
        rateLimitMaxScore: 85,
        challengeMaxScore: 95,
        challengeAllVisitors: false,
        enableBehaviorTracking: false,
      };
      const ev = await safePatch(ctx, permissivePolicy, "phase08 policy permissive", { phase: "08" });
      policyResults.propagationEvidence.push(ev);
      if (!ev.confirmed) {
        subphases.permissive = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", evidence: ev };
      } else {
        const permissiveScenarios = buildPolicyScenarios(
          "08",
          "permissive",
          profileDef?.policyVariantLevels?.permissive || null,
        );
        const run = await runBrowserScenarioSet(ctx, {
          phase: "08",
          scenarios: permissiveScenarios,
          identityLabel: "policy-permissive",
          phasePolicy: ev.resolvedPolicySnapshot,
          resetBenchmark: true,
        });
        const entries = ctx.ledger
          .byPhase("08")
          .filter((e) => e.trafficClass === "controlled" && e.identityLabel === "policy-permissive" && e.scenarioId);
        let status = phaseStatusFromEntries(entries);
        if (run.budgetExhausted && status === "PASS") status = "PARTIAL";
        subphases.permissive = {
          status,
          scenarios: entries.length,
          plannedScenarios: permissiveScenarios.length,
          decisions: countDecisions(entries),
          statusCounts: countScenarioStatuses(entries),
          policy: ev.resolvedPolicySnapshot,
          budgetExhausted: run.budgetExhausted === true,
          clearedFastPathDelta: run.clearedFastPathDelta ?? null,
        };
      }
    }
  }

  // ---- 08-challenge lifecycle ----
  const challengeResults = { generatedAt: nowIso(), status: "NOT_RUN", checks: {} };
  ctx.artifacts.challengeResults = challengeResults;
  if (profileDef && profileDef.challengeLifecycle === false) {
    subphases.challenge = { status: "SKIPPED", reason: "CHALLENGE_LIFECYCLE_NOT_IN_PROFILE" };
    challengeResults.status = "SKIPPED";
    challengeResults.reason = "CHALLENGE_LIFECYCLE_NOT_IN_PROFILE";
  } else {
    const challengePolicy = {
      ...BASELINE_POLICY,
      enableJsChallenge: true,
      challengeAllVisitors: true,
      autoBanAfterFails: 2,
      temporaryBanMinutes: 5,
      enableBehaviorTracking: false,
    };
    const ev = await safePatch(ctx, challengePolicy, "phase08 challenge lifecycle policy", { phase: "08" });
    policyResults.propagationEvidence.push(ev);
    if (!ev.confirmed) {
      subphases.challenge = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", evidence: ev };
      challengeResults.status = "BLOCKED";
      challengeResults.blockedReason = "BLOCKED_POLICY_NOT_CONFIRMED";
    } else {
      await ctx.gateway.resetBenchmark();
      const { context, page, collector } = await createInstrumentedContext(ctx, {
        phase: "08",
        identityLabel: "challenge-visitor",
      });
      let browserChecks = {};
      try {
        const nav = await navigateUntilAllowed(page, `${ctx.config.publicBaseUrl}/`);
        await page.waitForTimeout(1200);
        const cookies = await context.cookies();
        const challengeReqs = collector.requests.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge"));
        const challengeResps = collector.responses.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge") || r.status === 401);
        let followStatus = null;
        let followOrigin = false;
        try {
          const r = await page.goto(`${ctx.config.publicBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
          followStatus = r ? r.status() : 0;
          const body = await page.content().catch(() => "");
          followOrigin = body.includes("Cloud Router Pro") || body.includes('"ok":true');
        } catch {
          /* recorded null */
        }
        browserChecks = {
          nav,
          challengeIssued: challengeResps.length > 0 || nav.status === 401,
          proofPosted: challengeReqs.length > 0,
          jspassIssued: Boolean(cookieValue(cookies, "falvex_jspass")),
          clearanceIssued: Boolean(cookieValue(cookies, "__falvex_clearance")),
          followUpStatus: followStatus,
          followUpOriginContent: followOrigin,
          solved: Boolean(cookieValue(cookies, "falvex_jspass") || cookieValue(cookies, "__falvex_clearance")),
          cookies: summarizeCookiesSafe(cookies),
        };
      } finally {
        await context.close().catch(() => {});
      }

      // Automation client (navigator.webdriver=true) must be rejected by challenge.
      let automationChecks = {};
      let autoSession = null;
      try {
        autoSession = await launchLabBrowser(ctx.config, { automationControlled: true });
        const autoContext = await autoSession.newContext();
        const autoPage = await autoContext.newPage();
        const autoCollector = { requests: [], responses: [], consoleErrors: [] };
        instrumentBrowserPage(autoPage, {
          ledger: ctx.ledger,
          phase: "08",
          identityLabel: "challenge-automation",
          publicHost: ctx.config.serverDomain,
          collector: autoCollector,
        });
        let autoNav = null;
        try {
          const r = await autoPage.goto(`${ctx.config.publicBaseUrl}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
          autoNav = r ? r.status() : 0;
        } catch {
          autoNav = 0;
        }
        await autoPage.waitForTimeout(3000);
        const autoCookies = await autoContext.cookies();
        const webdriverValue = await autoPage.evaluate(() => navigator.webdriver).catch(() => null);
        automationChecks = {
          navStatus: autoNav,
          navigatorWebdriver: webdriverValue,
          jspassIssued: autoCookies.some((c) => c.name === "falvex_jspass"),
          clearanceIssued: autoCookies.some((c) => c.name === "__falvex_clearance"),
          rejected: !autoCookies.some((c) => c.name === "falvex_jspass") && !autoCookies.some((c) => c.name === "__falvex_clearance"),
          challengeResponses: autoCollector.responses.filter((r) => r.status === 401 || r.pathname.includes("/.well-known/falvex/challenge")).slice(0, 5),
        };
        await autoContext.close().catch(() => {});
      } catch (err) {
        automationChecks = { error: String(err?.message || err) };
        addLimitation(ctx, "08", `Automation challenge client failed: ${err?.message || err}`);
      } finally {
        if (autoSession) await autoSession.browser.close().catch(() => {});
      }

      // Advanced fingerprint challenge: raw non-JS request with no cookies.
      registerPlanned(ctx, {
        scenarioId: "P08-ADV-FINGERPRINT",
        phase: "08",
        expectedDecision: "CHALLENGE_OR_BLOCK",
        expectedClass: "malicious",
        eligibleForAccuracy: false,
      });
      const advProbe = await sendRawProbe(ctx, {
        phase: "08",
        scenarioId: "P08-ADV-FINGERPRINT",
        path: "/api/products",
        headers: {},
        identityLabel: "advanced-fingerprint-raw",
        expectedClass: "malicious",
        expectedDecision: "CHALLENGE_OR_BLOCK",
        assertionMode: "decision",
        intendedMechanism: "js_challenge",
        enforcementType: "challenge",
        eligibleForAccuracy: false,
        note: "non-JS raw client without cookies should receive a challenge, not origin content",
      });
      await sleep(500);
      await matchPhase(ctx, "08");
      const advEntry = ctx.ledger.byPhase("08").find((e) => e.scenarioId === "P08-ADV-FINGERPRINT");
      const advancedChecks = {
        httpStatus: advProbe.res.status,
        decision: advEntry?.decision ?? null,
        originServed: advProbe.entry.originServed === true,
        challengeObserved:
          advEntry?.decision === "CHALLENGE" ||
          advEntry?.decision === "BLOCK" ||
          advProbe.res.status === 401 ||
          advProbe.res.status === 403,
      };

      const checks = { browser: browserChecks, automation: automationChecks, advancedFingerprint: advancedChecks };
      challengeResults.checks = checks;
      const failures = [];
      if (!browserChecks.challengeIssued) failures.push("CHALLENGE_NOT_ISSUED");
      if (!browserChecks.proofPosted) failures.push("CHALLENGE_PROOF_NOT_POSTED");
      if (!browserChecks.solved) failures.push("CHALLENGE_NOT_SOLVED");
      if (!browserChecks.followUpOriginContent) failures.push("FOLLOW_UP_NOT_ALLOWED");
      if (automationChecks.rejected === false) failures.push("AUTOMATION_CLIENT_NOT_REJECTED");
      if (!advancedChecks.challengeObserved) failures.push("ADVANCED_FINGERPRINT_CHALLENGE_NOT_OBSERVED");

      let status = "PASS";
      if (failures.length) status = "FAIL";
      else if (automationChecks.rejected !== true || !advancedChecks.challengeObserved) status = "PARTIAL";
      challengeResults.status = status;
      challengeResults.failures = failures;
      subphases.challenge = { status, failures };
      if (failures.length) addLimitation(ctx, "08", `Challenge lifecycle failures: ${failures.join(", ")}`);
    }
  }

  // Overall phase 08 (non-destructive portion; rate-limit/IP-ban appended later).
  // Profile-excluded subphases are SKIPPED and do not degrade the phase status.
  const statuses = [subphases.strict?.status, subphases.permissive?.status, subphases.challenge?.status].filter(
    (s) => s && s !== "SKIPPED",
  );
  let overall = "PASS";
  if (statuses.includes("FAIL")) overall = "FAIL";
  else if (statuses.length && statuses.every((s) => s === "BLOCKED")) overall = "BLOCKED";
  else if (statuses.includes("BLOCKED") || statuses.includes("PARTIAL")) overall = "PARTIAL";
  else if (statuses.length === 0) overall = "BLOCKED";

  ctx.phase08Subphases = subphases;
  return {
    status: overall,
    blockedReason: overall === "BLOCKED" ? "ALL_POLICY_SUBPHASES_BLOCKED" : null,
    classification: overall === "FAIL" ? "product_defect" : overall === "BLOCKED" ? "configuration" : null,
    summary: `Policy strict=${subphases.strict?.status}, permissive=${subphases.permissive?.status}, challenge=${subphases.challenge?.status}. Rate-limit/IP-ban run after phase 09.`,
    details: { subphases },
  };
}

// ------------------------------------------------------------------
// Phase 09 — Nginx / Origin forwarding (runs before destructive IP phases)
// ------------------------------------------------------------------

async function phase09(ctx) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  const benchBlocked = benchmarkBlocked(ctx);
  if (benchBlocked) return { status: "BLOCKED", blockedReason: benchBlocked, summary: "Gateway benchmark mode is required." };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", summary: "Request budget exhausted." };

  const evidence = await safePatch(ctx, BASELINE_POLICY, "phase09 origin validation baseline policy", { phase: "09" });
  if (!evidence.confirmed) {
    const out = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", summary: `Policy not confirmed: ${evidence.reason}` };
    ctx.artifacts.originValidation = out;
    return { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", summary: out.summary };
  }

  // Nginx -> Gateway public host routing.
  const gwHealthViaNginx = await ctx.http.rawRequest(`${ctx.config.nginxUrl}/health`, {
    method: "GET",
    hostHeader: ctx.config.serverDomain,
    servername: ctx.config.serverDomain,
    headers: { "User-Agent": "falvex-e2e-origin-validation" },
  });
  let gwService = null;
  try {
    gwService = JSON.parse(gwHealthViaNginx.bodyText)?.service ?? null;
  } catch {
    gwService = null;
  }
  const nginxToGateway = {
    httpStatus: gwHealthViaNginx.status,
    service: gwService,
    ok: gwHealthViaNginx.status === 200 && gwService === "falvex-gateway",
  };

  const profileDef = ctx.config.profileDefinition;
  const allOriginScenarios = buildOriginValidationScenarios("09");
  const originScenarios = profileDef ? selectOriginScenarios(allOriginScenarios, profileDef) : allOriginScenarios;

  let scenarioResults = [];
  let forwarding = {};
  let blockedOrChallenged = {};
  let correlation = {};
  {
    const run = await runBrowserScenarioSet(ctx, {
      phase: "09",
      scenarios: originScenarios,
      identityLabel: "origin-visitor",
      phasePolicy: evidence.resolvedPolicySnapshot,
      resetBenchmark: true,
    });
    scenarioResults = run.results.map(({ sc, entry, result }) => ({
      scenarioId: sc.scenarioId,
      id: sc.id,
      method: sc.method,
      path: sc.path,
      httpStatus: entry.httpStatus,
      decision: entry.decision,
      originServed: entry.originServed,
      matched: entry.benchmarkMatch?.matched === true,
      matchMethod: entry.benchmarkMatch?.matchMethod || null,
      jsonPreview: sc.id === "O03" ? result?.jsonPreview ?? null : undefined,
    }));

    const echo = scenarioResults.find((r) => r.id === "O03");
    const echoJson = echo?.jsonPreview || null;
    const forwardedHeadersPresent =
      echoJson?.forwardedHeadersPresent ||
      (echoJson && ("xFalvexProtected" in echoJson || "xFalvexRequestId" in echoJson || "xForwardedFor" in echoJson)
        ? {
            xFalvexProtected: echoJson.xFalvexProtected,
            xFalvexRequestId: echoJson.xFalvexRequestId,
            xForwardedFor: echoJson.xForwardedFor,
          }
        : null);
    forwarding = {
      echoScenario: echo || null,
      forwardedHeadersPresent,
      xFalvexProtected: Boolean(forwardedHeadersPresent?.xFalvexProtected),
      xFalvexRequestId: Boolean(forwardedHeadersPresent?.xFalvexRequestId),
      xForwardedFor: Boolean(forwardedHeadersPresent?.xForwardedFor),
      note: "Origin /api/echo-headers reports headers that arrived at the fake origin through Nginx -> Gateway.",
    };

    // Blocked/challenged handling: malicious probe must not be forwarded.
    registerPlanned(ctx, {
      scenarioId: "P09-BLOCKED-PROBE",
      phase: "09",
      expectedDecision: null,
      expectedClass: "malicious",
      eligibleForAccuracy: false,
    });
    const blockProbe = await sendRawProbe(ctx, {
      phase: "09",
      scenarioId: "P09-BLOCKED-PROBE",
      path: "/wp-login.php",
      headers: {},
      identityLabel: "origin-blocked-probe",
      expectedClass: "malicious",
      assertionMode: "observational",
      intendedMechanism: "policy",
      eligibleForAccuracy: false,
      note: "malicious probe through Nginx: blocked/challenged requests must not serve origin content",
    });
    await sleep(600);
    await matchPhase(ctx, "09");
    const blockEntry = ctx.ledger.byPhase("09").find((e) => e.scenarioId === "P09-BLOCKED-PROBE");
    blockedOrChallenged = {
      probePath: "/wp-login.php",
      httpStatus: blockProbe.res.status,
      decision: blockEntry?.decision ?? null,
      originServed: blockEntry?.originServed === true,
      gatewayErrorBody: blockProbe.entry.response?.gatewayErrorBody === true,
      note:
        blockEntry?.decision === "ALLOW"
          ? "Probe was ALLOWed by the Gateway; origin returned 404 (origin 404 after ALLOW is not a Gateway error)."
          : "Blocked/challenged requests are not forwarded to the origin.",
    };

    const phaseEntries = ctx.ledger
      .byPhase("09")
      .filter((e) => e.trafficClass === "controlled" && e.scenarioId);
    const matchMethods = {};
    for (const e of phaseEntries) {
      const m = e.benchmarkMatch?.matched ? e.benchmarkMatch.matchMethod : "unmatched";
      matchMethods[m] = (matchMethods[m] || 0) + 1;
    }
    correlation = {
      scenarioEntries: phaseEntries.length,
      matched: phaseEntries.filter((e) => e.benchmarkMatch?.matched).length,
      methods: matchMethods,
      allMatched: phaseEntries.every((e) => e.benchmarkMatch?.matched),
    };

    const failures = [];
    if (!nginxToGateway.ok) failures.push("NGINX_TO_GATEWAY_FAILED");
    const badOrigin = scenarioResults.filter((r) => r.httpStatus !== 200 || r.originServed !== true || r.decision !== "ALLOW");
    if (badOrigin.length) failures.push("ORIGIN_PROBE_NOT_ALLOWED_OR_NOT_SERVED");
    if (!forwarding.xFalvexProtected || !forwarding.xFalvexRequestId || !forwarding.xForwardedFor) {
      failures.push("FORWARDED_HEADERS_MISSING");
    }
    if (!correlation.allMatched) failures.push("CORRELATION_NOT_MATCHED");

    let status = "PASS";
    if (failures.length) status = failures.some((f) => f === "NGINX_TO_GATEWAY_FAILED" || f === "ORIGIN_PROBE_NOT_ALLOWED_OR_NOT_SERVED") ? "FAIL" : "PARTIAL";
    const out = {
      status,
      policy: evidence.resolvedPolicySnapshot,
      profile: ctx.config.profile || null,
      https: {
        publicBaseUrl: ctx.config.publicBaseUrl,
        nginxUrl: ctx.config.nginxUrl,
        httpsUsed: ctx.config.publicBaseUrl.startsWith("https://"),
        labCertificateIgnoredInBrowser: true,
      },
      nginxToGateway,
      scenarios: scenarioResults,
      scenariosPlanned: originScenarios.length,
      clearedFastPathDelta: run.clearedFastPathDelta ?? null,
      forwarding,
      blockedOrChallenged,
      correlation,
      failures,
    };
    ctx.artifacts.originValidation = out;
    return {
      status,
      blockedReason: failures[0] || null,
      classification: status === "FAIL" ? "product_defect" : null,
      summary: `Origin validation: nginxToGateway=${nginxToGateway.ok}, origin probes=${scenarioResults.length}, forwardedHeaders=${Boolean(forwarding.xFalvexProtected && forwarding.xFalvexRequestId && forwarding.xForwardedFor)}, matched=${correlation.matched}/${correlation.scenarioEntries}.`,
      details: { failures, correlation },
    };
  }
}

// ------------------------------------------------------------------
// Phase 08 destructive subphases — rate limiting, then IP ban LAST
// ------------------------------------------------------------------

async function phase08Destructive(ctx) {
  if (!["PASS", "PARTIAL"].includes(phaseStatus(ctx, "09"))) {
    // Origin validation is independent of these destructive subphases, but if
    // it did not run we still record why destructive subphases are skipped
    // only when prerequisites failed.
  }
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) return { status: "BLOCKED", blockedReason: blocked, summary: `Prerequisite not satisfied: ${blocked}` };
  const benchBlocked = benchmarkBlocked(ctx);
  if (benchBlocked) return { status: "BLOCKED", blockedReason: benchBlocked, summary: "Gateway benchmark mode is required." };
  if (ctx.ledger.budgetExhausted) return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", summary: "Request budget exhausted." };

  const policyResults = ctx.artifacts.policyResults || {
    generatedAt: nowIso(),
    propagationEvidence: [],
    subphases: {},
    rateLimit: null,
    ipBan: null,
  };
  ctx.artifacts.policyResults = policyResults;

  const profileDef = ctx.config.profileDefinition;
  const rlCount = profileDef?.rateLimitScenarios ?? 16;
  const rlHard = Math.max(1, profileDef?.rateLimitHardLimit ?? 8);
  const ipCount = profileDef?.ipBanScenarios ?? 0;
  const ipHard = Math.max(1, profileDef?.ipBanHardLimit ?? 1);

  // ---- 08-rate-limit ----
  if (rlCount <= 0) {
    policyResults.rateLimit = { status: "SKIPPED", reason: "RATE_LIMIT_SUBPHASE_NOT_IN_PROFILE" };
    policyResults.subphases = { ...(policyResults.subphases || {}), rateLimit: { status: "SKIPPED" } };
  } else {
    const rateLimitPolicy = {
      ...BASELINE_POLICY,
      enableJsChallenge: false,
      challengeAllVisitors: false,
      rateLimitRequests: rlHard,
      rateLimitWindowSec: 60,
      maxRequestsPerIp: rlHard,
      maxRequestsWindowSec: 60,
      banOnMaxRequests: false,
      enableBehaviorTracking: false,
    };
    const rlEv = await safePatch(ctx, rateLimitPolicy, "phase08 rate-limit policy", { phase: "08" });
    policyResults.propagationEvidence.push(rlEv);
    if (!rlEv.confirmed) {
      policyResults.rateLimit = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", evidence: rlEv };
    } else if (rlEv.observed?.banOnMaxRequests !== false) {
      policyResults.rateLimit = {
        status: "BLOCKED",
        blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED",
        evidence: rlEv,
        note: "Resolved policy did not confirm banOnMaxRequests=false; rate-limit probes were not sent to avoid an IP-ban confound.",
      };
    } else {
      await ctx.gateway.resetBenchmark();
      const healthBefore = await ctx.gateway.health();
      const clearedBefore = healthBefore.gateway?.clearedFastPath ?? null;
      const did = randomIdentityToken();
      const sid = randomIdentityToken();
      const cookieHeader = `__Host-falvex_did=${did}; __Host-falvex_sid=${sid}`;
      const sourceIp = "192.0.2.10";
      const allScenarios = buildRateLimitScenarios("08", { count: rlCount, hardLimit: rlHard });
      const scenarios = profileDef ? selectRateLimitScenarios(allScenarios, profileDef) : allScenarios;
      let budgetExhausted = false;
      let redisCleanup = null;
      try {
        for (const sc of scenarios) {
          registerPlanned(ctx, sc, "08");
          try {
            await sendDirectGatewayProbe(ctx, {
              phase: "08",
              scenarioId: sc.scenarioId,
              kind: "scenario",
              path: sc.path,
              method: sc.method,
              headers: { Cookie: cookieHeader },
              body: sc.body,
              sourceIp,
              identityLabel: "rate-limit-identity",
              expectedClass: sc.expectedClass,
              expectedDecision: sc.expectedDecision,
              expectedAiInvocation: "any",
              assertionMode: sc.assertionMode || "decision",
              intendedMechanism: sc.intendedMechanism || "rate_limit",
              enforcementType: sc.enforcementType || "rate_limit",
              eligibleForAccuracy: false,
              phasePolicy: rlEv.resolvedPolicySnapshot,
              note: "Direct loopback Gateway request with synthetic RFC 5737 source IP, no clearance cookie (isolates the rate limiter; AI invocation is not asserted for enforcement probes).",
            });
          } catch (err) {
            if (err instanceof BudgetExhaustedError) {
              budgetExhausted = true;
              addLimitation(ctx, "08", err.message);
              break;
            }
            throw err;
          }
        }
        await sleep(800);
        await matchPhase(ctx, "08", { includeDirect: true });
      } finally {
        try {
          redisCleanup = cleanupScopedRedisKeys(ctx.config.redisContainer, {
            orgId: ctx.org.id,
            exactKeys: [
              `falvex:rl:soft:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:hard:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:ban:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:soft:dev:${ctx.org.id}:${sha256Hex(did)}`,
              `falvex:rl:hard:dev:${ctx.org.id}:${sha256Hex(did)}`,
              `falvex:ban:dev:${ctx.org.id}:${sha256Hex(did)}`,
              `falvex:ban:device:${ctx.org.id}:${sha256Hex(did)}`,
              `falvex:ban:session:${ctx.org.id}:${sha256Hex(sid)}`,
            ],
            prefixes: [
              `falvex:ban:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:soft:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:hard:ip:${ctx.org.id}:${sourceIp}`,
            ],
          });
        } catch (cleanupErr) {
          redisCleanup = { performed: false, error: String(cleanupErr?.message || cleanupErr) };
        }
      }
      const healthAfter = await ctx.gateway.health();
      const clearedAfter = healthAfter.gateway?.clearedFastPath ?? null;
      const entries = ctx.ledger
        .byPhase("08")
        .filter((e) => e.directToGateway === true && e.intendedMechanism === "rate_limit" && e.scenarioId);
      const decisions = countDecisions(entries);
      const rateLimited = entries.filter((e) => e.decision === "RATE_LIMIT").length;
      const blockedCount = entries.filter((e) => e.decision === "BLOCK").length;
      const allowedCount = entries.filter((e) => e.decision === "ALLOW").length;
      const matched = entries.filter((e) => e.benchmarkMatch?.matched).length;
      const statusCounts = countScenarioStatuses(entries);
      const failures = [];
      if (rateLimited === 0) failures.push("NO_RATE_LIMIT_OBSERVED");
      if (blockedCount > 0) failures.push("UNEXPECTED_BLOCK_DURING_RATE_LIMIT_PHASE");
      if (matched < entries.length) failures.push("UNMATCHED_RATE_LIMIT_PROBES");
      if (budgetExhausted) failures.push("BUDGET_EXHAUSTED");
      let status = phaseStatusFromEntries(entries);
      if (failures.some((f) => f === "NO_RATE_LIMIT_OBSERVED" || f === "UNEXPECTED_BLOCK_DURING_RATE_LIMIT_PHASE")) {
        status = budgetExhausted ? "PARTIAL" : "FAIL";
      } else if (budgetExhausted && status === "PASS") {
        status = "PARTIAL";
      }
      policyResults.rateLimit = {
        status,
        policy: rlEv.resolvedPolicySnapshot,
        syntheticIp: sourceIp,
        hardLimit: rlHard,
        probes: entries.length,
        plannedScenarios: scenarios.length,
        matched,
        rateLimited,
        allowed: allowedCount,
        blocked: blockedCount,
        decisions,
        statusCounts,
        budgetExhausted,
        redisCleanup: {
          performed: redisCleanup?.performed === true,
          deletedCount: redisCleanup?.deletedCount ?? 0,
          failedCount: Array.isArray(redisCleanup?.failed) ? redisCleanup.failed.length : 0,
        },
        clearedFastPathDelta:
          typeof clearedBefore === "number" && typeof clearedAfter === "number" ? clearedAfter - clearedBefore : null,
        failures,
        note:
          `Policy confirmed banOnMaxRequests=false and maxRequestsPerIp=${rlHard} (equal to rateLimitRequests=${rlHard}; the hard limit drives the RATE_LIMIT decision). Probes were sent directly to the Gateway loopback with synthetic RFC 5737 IP ${sourceIp} and no clearance cookie so the rate limiter is isolated from Clearance fast path, Nginx limits and shared-IP bans.`,
      };
      policyResults.subphases = { ...(policyResults.subphases || {}), rateLimit: { status } };
      if (failures.length) addLimitation(ctx, "08", `Rate-limit subphase: ${failures.join(", ")}`);
    }
  }

  // ---- 08-ip-ban LAST (destructive shared-IP protection) ----
  if (ipCount <= 0) {
    policyResults.ipBan = { status: "SKIPPED", reason: "IP_BAN_SUBPHASE_NOT_IN_PROFILE" };
    policyResults.subphases = { ...(policyResults.subphases || {}), ipBan: { status: "SKIPPED" } };
    ctx.runtime.ipBlocked = null;
  } else {
    const ipBanPolicy = {
      ...BASELINE_POLICY,
      enableJsChallenge: false,
      challengeAllVisitors: false,
      rateLimitRequests: ipHard,
      rateLimitWindowSec: 60,
      maxRequestsPerIp: ipHard,
      maxRequestsWindowSec: 60,
      banOnMaxRequests: true,
      enableBehaviorTracking: false,
    };
    const ipEv = await safePatch(ctx, ipBanPolicy, "phase08 IP-ban policy (last destructive subphase)", { phase: "08" });
    policyResults.propagationEvidence.push(ipEv);
    if (!ipEv.confirmed) {
      policyResults.ipBan = { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", evidence: ipEv };
      ctx.runtime.ipBlocked = null;
    } else if (ipEv.observed?.banOnMaxRequests !== true) {
      policyResults.ipBan = {
        status: "BLOCKED",
        blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED",
        evidence: ipEv,
        note: "Resolved policy did not confirm banOnMaxRequests=true; IP-ban probes were not sent.",
      };
      ctx.runtime.ipBlocked = null;
    } else {
      await ctx.gateway.resetBenchmark();
      const sourceIp = "198.51.100.20";
      const identities = [];
      const allScenarios = buildIpBanScenarios("08", { count: ipCount, hardLimit: ipHard });
      const scenarios = profileDef ? selectIpBanScenarios(allScenarios, profileDef) : allScenarios;
      let budgetExhausted = false;
      let redisCleanup = null;
      try {
        for (const sc of scenarios) {
          registerPlanned(ctx, sc, "08");
          const freshAfter = sc.id === "IPB-AFTER";
          const did = randomIdentityToken();
          const sid = randomIdentityToken();
          identities.push({ did, sid });
          try {
            await sendDirectGatewayProbe(ctx, {
              phase: "08",
              scenarioId: sc.scenarioId,
              kind: "scenario",
              path: sc.path,
              method: sc.method,
              headers: { Cookie: `__Host-falvex_did=${did}; __Host-falvex_sid=${sid}` },
              body: sc.body,
              sourceIp,
              identityLabel: freshAfter ? "ip-ban-fresh-identity" : "ip-ban-probe",
              expectedClass: sc.expectedClass,
              expectedDecision: sc.expectedDecision,
              expectedAiInvocation: "any",
              assertionMode: sc.assertionMode || "decision",
              intendedMechanism: sc.intendedMechanism || "ip_network_protection",
              enforcementType: sc.enforcementType || "ip_ban",
              eligibleForAccuracy: false,
              phasePolicy: ipEv.resolvedPolicySnapshot,
              note: sc.description,
            });
          } catch (err) {
            if (err instanceof BudgetExhaustedError) {
              budgetExhausted = true;
              addLimitation(ctx, "08", err.message);
              break;
            }
            throw err;
          }
        }
        await sleep(800);
        await matchPhase(ctx, "08", { includeDirect: true });
      } finally {
        const exactKeys = [
          `falvex:ban:ip:${ctx.org.id}:${sourceIp}`,
          `falvex:rl:soft:ip:${ctx.org.id}:${sourceIp}`,
          `falvex:rl:hard:ip:${ctx.org.id}:${sourceIp}`,
        ];
        for (const { did, sid } of identities) {
          exactKeys.push(
            `falvex:rl:soft:dev:${ctx.org.id}:${sha256Hex(did)}`,
            `falvex:rl:hard:dev:${ctx.org.id}:${sha256Hex(did)}`,
            `falvex:ban:dev:${ctx.org.id}:${sha256Hex(did)}`,
            `falvex:ban:device:${ctx.org.id}:${sha256Hex(did)}`,
            `falvex:ban:session:${ctx.org.id}:${sha256Hex(sid)}`,
          );
        }
        try {
          redisCleanup = cleanupScopedRedisKeys(ctx.config.redisContainer, {
            orgId: ctx.org.id,
            exactKeys,
            prefixes: [
              `falvex:ban:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:soft:ip:${ctx.org.id}:${sourceIp}`,
              `falvex:rl:hard:ip:${ctx.org.id}:${sourceIp}`,
            ],
          });
        } catch (cleanupErr) {
          redisCleanup = { performed: false, error: String(cleanupErr?.message || cleanupErr) };
        }
      }
      const entries = ctx.ledger
        .byPhase("08")
        .filter((e) => e.directToGateway === true && e.intendedMechanism === "ip_network_protection" && e.scenarioId);
      const decisions = countDecisions(entries);
      const blocked = entries.filter((e) => e.decision === "BLOCK").length;
      const rateLimited = entries.filter((e) => e.decision === "RATE_LIMIT").length;
      const statusCounts = countScenarioStatuses(entries);
      const afterEntry = entries.find((e) => e.scenarioId === "P08-IPB-AFTER-FRESH-IDENTITY");
      const freshIdentityAffected = afterEntry?.decision === "BLOCK" || afterEntry?.decision === "RATE_LIMIT";
      const ipBanObserved = blocked > 0 || rateLimited > 0;
      ctx.runtime.ipBlocked = ipBanObserved;
      const failures = [];
      if (!ipBanObserved) failures.push("NO_IP_NETWORK_PROTECTION_OBSERVED");
      if (afterEntry && !freshIdentityAffected) failures.push("FRESH_IDENTITY_NOT_AFFECTED_BY_IP_PROTECTION");
      if (budgetExhausted) failures.push("BUDGET_EXHAUSTED");
      let status = phaseStatusFromEntries(entries);
      if (
        failures.some(
          (f) => f === "NO_IP_NETWORK_PROTECTION_OBSERVED" || f === "FRESH_IDENTITY_NOT_AFFECTED_BY_IP_PROTECTION",
        )
      ) {
        status = budgetExhausted ? "PARTIAL" : "FAIL";
      } else if (budgetExhausted && status === "PASS") {
        status = "PARTIAL";
      }
      policyResults.ipBan = {
        status,
        policy: ipEv.resolvedPolicySnapshot,
        syntheticIp: sourceIp,
        hardLimit: ipHard,
        probes: entries.length,
        plannedScenarios: scenarios.length,
        blocked,
        rateLimited,
        decisions,
        statusCounts,
        budgetExhausted,
        redisCleanup: {
          performed: redisCleanup?.performed === true,
          deletedCount: redisCleanup?.deletedCount ?? 0,
          failedCount: Array.isArray(redisCleanup?.failed) ? redisCleanup.failed.length : 0,
        },
        ipBanObserved,
        freshIdentityProbe: afterEntry
          ? {
              decision: afterEntry.decision,
              httpStatus: afterEntry.httpStatus,
              matched: afterEntry.benchmarkMatch?.matched === true,
              scenarioStatus: afterEntry.scenarioStatus ?? null,
            }
          : null,
        freshIdentityAffectedByIpProtection: freshIdentityAffected,
        attribution:
          "IP-scoped network protection only. These probes are never counted as device reputation, AI detection, or challenge detection.",
        failures,
        note:
          `This destructive shared-IP subphase runs LAST after all clean-IP phases. Policy banOnMaxRequests=true was confirmed before probes; maxRequestsPerIp=${ipHard} with rateLimitRequests=${ipHard} (equal RPS, satisfying the backend hard>=soft invariant) isolates the IP threshold ban. Probes were sent directly to Gateway loopback with synthetic RFC 5737 IP ${sourceIp}.`,
      };
      policyResults.subphases = { ...(policyResults.subphases || {}), ipBan: { status } };
      if (failures.length) addLimitation(ctx, "08", `IP-ban subphase: ${failures.join(", ")}`);
    }
  }

  // Update overall phase 08 status combining non-destructive + destructive.
  // Profile-excluded subphases (SKIPPED) do not degrade the phase status.
  const allSub = {
    ...(ctx.phase08Subphases || {}),
    ...(policyResults.subphases || {}),
  };
  const statuses = Object.values(allSub)
    .map((s) => s?.status)
    .filter((s) => s && s !== "SKIPPED");
  let overall = "PASS";
  if (statuses.includes("FAIL")) overall = "FAIL";
  else if (statuses.length && statuses.every((s) => s === "BLOCKED")) overall = "BLOCKED";
  else if (statuses.includes("BLOCKED") || statuses.includes("PARTIAL")) overall = "PARTIAL";
  else if (statuses.length === 0) overall = "BLOCKED";
  const meta = ctx.phases["08"];
  if (meta) {
    meta.status = overall;
    meta.summary = `Policy strict=${allSub.strict?.status}, permissive=${allSub.permissive?.status}, challenge=${allSub.challenge?.status}, rateLimit=${policyResults.rateLimit?.status}, ipBan=${policyResults.ipBan?.status}.`;
    meta.blockedReason = overall === "BLOCKED" ? "ALL_SUBPHASES_BLOCKED" : null;
    meta.classification = overall === "FAIL" ? "product_defect" : overall === "BLOCKED" ? "configuration" : null;
    meta.details = { subphases: allSub };
  }
  return { status: overall, summary: meta?.summary || "Phase 08 subphases complete." };
}

// ------------------------------------------------------------------
// Phase 10 — events, metrics, cleanup, final report
// ------------------------------------------------------------------

async function phase10(ctx) {
  // Restore the exact policy captured before the first mutation. In create mode
  // the captured policy is the provisioning baseline; in reuse mode it is the
  // actual pre-existing policy read via GET /policies/me in phase 02.
  let restoreEvidence = null;
  let restoreVerification = null;
  if (ctx.backend && ctx.org) {
    const originalPatch =
      ctx.originalPolicyPatch && Object.keys(ctx.originalPolicyPatch).length ? ctx.originalPolicyPatch : null;
    if (originalPatch) {
      restoreEvidence = await safePatch(ctx, originalPatch, "phase10 restore captured original policy", { phase: "10" });
      if (ctx.artifacts.policyResults && restoreEvidence) {
        ctx.artifacts.policyResults.propagationEvidence.push(restoreEvidence);
      }
      let resolved = null;
      try {
        resolved = await ctx.backend.resolvePolicy(ctx.config.serverDomain);
      } catch (err) {
        resolved = { ok: false, error: String(err?.message || err) };
      }
      const matches = resolved?.ok === true && policyEditableEquals(originalPatch, resolved.policy);
      restoreVerification = {
        resolvedOk: resolved?.ok === true,
        policyVersion: resolved?.policyVersion ?? null,
        matchesCapturedOriginal: matches,
        fieldCount: Object.keys(originalPatch).length,
        checkedAt: nowIso(),
      };
      if (!restoreEvidence?.confirmed || !matches) {
        addLimitation(
          ctx,
          "10",
          `Captured original policy restore not fully verified (confirmed=${restoreEvidence?.confirmed === true}, matches=${matches}).`,
        );
      }
    } else {
      restoreVerification = { resolvedOk: false, matchesCapturedOriginal: false, reason: "NO_CAPTURED_ORIGINAL_POLICY" };
      addLimitation(ctx, "10", "No captured original policy available; policy restore skipped.");
    }
    ctx.policyRestoration = {
      captured: ctx.policyCapture || null,
      source: ctx.policyCapture?.mode === "reuse" ? "captured_original_policy" : "captured_provisioning_baseline",
      restoreEvidence: restoreEvidence
        ? {
            confirmed: restoreEvidence.confirmed === true,
            alreadyEffective: restoreEvidence.alreadyEffective === true,
            reason: restoreEvidence.reason ?? null,
            policyVersionBefore: restoreEvidence.policyVersionBefore ?? null,
            policyVersionAfter: restoreEvidence.policyVersionAfter ?? null,
          }
        : null,
      verification: restoreVerification,
      restored: restoreEvidence?.confirmed === true && restoreVerification?.matchesCapturedOriginal === true,
      restoredAt: nowIso(),
    };
    ctx.runtime.policyRestored = ctx.policyRestoration.restored;
  }

  // Gateway runtime stats: compare phase 01 snapshot with final snapshot.
  const healthStart = ctx.artifacts.serviceHealth?.services?.gateway?.health?.gateway ?? null;
  const healthEndRes = await ctx.gateway.health();
  const healthEnd = healthEndRes.gateway ?? null;
  const delta = {};
  if (healthStart && healthEnd) {
    for (const key of ["requests", "lightLane", "clearedFastPath", "challengeAllFast", "clearanceRevoked"]) {
      if (typeof healthStart[key] === "number" && typeof healthEnd[key] === "number") {
        delta[key] = healthEnd[key] - healthStart[key];
      }
    }
    if (healthStart.ai && healthEnd.ai) {
      delta.ai = {};
      for (const k of ["called", "ok", "failed", "timeout", "shed", "skipped", "post"]) {
        if (typeof healthStart.ai[k] === "number" && typeof healthEnd.ai[k] === "number") {
          delta.ai[k] = healthEnd.ai[k] - healthStart.ai[k];
        }
      }
    }
  }
  ctx.runtime.gatewayRuntime = {
    start: healthStart ? { ...healthStart } : null,
    end: healthEnd ? { ...healthEnd } : null,
    behaviorEnd: healthEndRes.behavior ?? null,
  };
  ctx.runtime.gatewayStatsDelta = delta;

  // Read-only DB evidence for the final report.
  if (ctx.config.dbEvidence && !ctx.dbEvidence) {
    try {
      ctx.db = ctx.db || createDbClient(ctx.secrets);
      ctx.dbEvidence = await collectDbEvidence(ctx.db, {
        orgId: ctx.org?.id || ctx.config.orgId,
        serverId: ctx.server?.id || ctx.config.serverId,
      });
    } catch (err) {
      ctx.dbEvidence = { available: false, reason: "DB_QUERY_FAILED", error: String(err?.message || err) };
    }
  }
  if (!ctx.config.dbEvidence) {
    ctx.dbEvidence = { available: false, reason: "E2E_DB_EVIDENCE=false" };
  }

  // Scoped cleanup (optional, exact resources only).
  const cleanup = {
    requested: {
      cleanupTestState: ctx.config.cleanupTestState === true,
      cleanupCreatedTenant: ctx.config.cleanupCreatedTenant === true,
      retainState: ctx.config.retainState === true,
      retainResults: ctx.config.retainResults === true,
    },
    performed: {},
  };
  if (ctx.config.cleanupTestState) {
    if (!ctx.tenantCreatedByRun) {
      cleanup.performed.redis = { performed: false, reason: "TENANT_NOT_CREATED_BY_THIS_RUN" };
    } else if (!ctx.redisBeforeKeys) {
      cleanup.performed.redis = { performed: false, reason: "NO_BEFORE_SNAPSHOT" };
    } else {
      cleanup.performed.redis = cleanupExactRunKeys(ctx.config.redisContainer, {
        beforeKeys: ctx.redisBeforeKeys,
        orgId: ctx.org.id,
      });
    }
  } else {
    cleanup.performed.redis = { performed: false, reason: "DISABLED_BY_DEFAULT_SAFE_DEFAULT" };
  }
  if (ctx.config.cleanupCreatedTenant) {
    if (ctx.tenantCreatedByRun && ctx.org?.id) {
      const removed = removeRunModelDir(ctx.config, ctx.org.id);
      cleanup.performed.createdTenantModelDir = removed;
      cleanup.performed.createdTenantNote =
        "Only the exact generated AI model directory for the run-created organization is removed. Organization/server database rows are retained because no verified scoped organization-deletion API exists in the allowed contract.";
      if (removed.removed) addLimitation(ctx, "10", "Created-tenant cleanup removed the run's AI model directory; organization/server rows were intentionally retained (no verified scoped deletion API).");
    } else {
      cleanup.performed.createdTenantModelDir = { removed: false, reason: "TENANT_NOT_CREATED_BY_THIS_RUN" };
    }
  }
  ctx.cleanup = cleanup;

  // State file retention (contains JWT/clearance token; gitignored).
  if (!ctx.config.retainState) {
    try {
      if (fs.existsSync(ctx.config.stateFile)) {
        fs.unlinkSync(ctx.config.stateFile);
        cleanup.performed.stateFile = { removed: true, path: path.relative(LAB_ROOT, ctx.config.stateFile) };
      } else {
        cleanup.performed.stateFile = { removed: false, reason: "not_found" };
      }
    } catch (err) {
      cleanup.performed.stateFile = { removed: false, error: String(err?.message || err) };
    }
  } else {
    cleanup.performed.stateFile = { removed: false, retained: true, path: path.relative(LAB_ROOT, ctx.config.stateFile) };
  }

  return {
    status: "PASS",
    summary: `Artifacts ready; cleanup requested=${JSON.stringify(cleanup.requested)}; dbEvidence=${ctx.dbEvidence?.available === true}.`,
    details: { cleanup, dbEvidenceAvailable: ctx.dbEvidence?.available === true, restoreBaselineConfirmed: restoreEvidence?.confirmed === true },
  };
}

// ------------------------------------------------------------------
// Final status & reporting
// ------------------------------------------------------------------

function computeOverallStatus(ctx) {
  const verdict = computeOverallVerdict(ctx, {
    phaseOrder: PHASE_ORDER,
    phaseStatus,
    plannedScenarios: ctx.plannedScenarios || [],
  });
  ctx.overallVerdict = verdict;
  ctx.scenarioRollup = verdict.scenarioRollup || null;
  ctx.overallClassification = verdict.classification ?? null;
  return verdict;
}

function persistReport(ctx) {
  if (!ctx.config.retainResults) {
    addLimitation(ctx, "10", "E2E_RETAIN_RESULTS=false: run artifacts were not written to disk.");
    return null;
  }
  ctx.finishedAt = nowIso();
  const pkg = writeReportPackage(ctx);
  return pkg;
}

async function runPhase(ctx, id, title, fn) {
  const meta = {
    id,
    title,
    status: "NOT_RUN",
    startedAt: nowIso(),
    finishedAt: null,
    summary: null,
    blockedReason: null,
    details: null,
    contaminated: false,
  };
  ctx.phases[id] = meta;
  if (!ctx.config.phases.includes(id)) {
    meta.blockedReason = "EXCLUDED_BY_E2E_PHASES";
    meta.finishedAt = nowIso();
    console.log(`\n=== Phase ${id}: ${title} — NOT_RUN (excluded by E2E_PHASES) ===`);
    return meta;
  }
  console.log(`\n=== Phase ${id}: ${title} ===`);
  try {
    const result = (await fn(meta)) || {};
    Object.assign(meta, result);
    meta.status = normalizePhaseStatus(meta.status);
  } catch (err) {
    meta.status = "FAIL";
    meta.blockedReason = "PHASE_EXCEPTION";
    meta.summary = String(err?.message || err);
    addError(ctx, id, err);
    console.error(`[phase ${id}] exception:`, err?.stack || err);
  } finally {
    meta.finishedAt = nowIso();
    console.log(`[phase ${id}] ${meta.status}${meta.summary ? ` — ${meta.summary}` : ""}`);
  }
  return meta;
}

function layerExitCode(status) {
  if (status === "PASS") return 0;
  if (status === "FAIL") return 1;
  return 2;
}

export async function runFullE2E({ argv = [] } = {}) {
  const parsedArgs = parseRunnerArgs(argv);
  if (!parsedArgs.ok) {
    console.error("Invalid runner arguments:");
    for (const e of parsedArgs.errors) console.error(` - ${e}`);
    return 2;
  }
  if (parsedArgs.help) {
    console.log(runnerHelpText());
    return 0;
  }

  // Layer 0 — static validation (argument parsing, syntax checks, module
  // imports, profile/catalog invariants, report schema self-test). Zero
  // product traffic is sent.
  if (parsedArgs.validateConfig || parsedArgs.layer === "0") {
    const layer0 = await runLayer0Validation({ argv, processEnv: process.env });
    console.log(JSON.stringify(layer0, null, 2));
    return layer0.status === "PASS" ? 0 : 2;
  }

  // Layers 1 and 2 — targeted permanent component tests and real-service
  // component integration. These are distinct from Layer 3 (full E2E through
  // Nginx) and never spend the E2E controlled-request budget.
  if (parsedArgs.layer === "1" || parsedArgs.layer === "2" || parsedArgs.layer === "all") {
    const { config, secrets } = createConfig({ processEnv: process.env, profile: parsedArgs.profile || undefined });
    const http = createHttp(config.httpTimeoutMs);
    const layers = [];
    if (parsedArgs.layer === "all") {
      layers.push(await runLayer0Validation({ argv: ["--profile", config.profile || parsedArgs.profile || "standard"], processEnv: process.env }));
    }
    if (parsedArgs.layer === "1" || parsedArgs.layer === "all") {
      layers.push(await runLayer1Tests({ outputDir: path.join(config.resultsDir, `layer1-${config.runId}`) }));
    }
    if (parsedArgs.layer === "2" || parsedArgs.layer === "all") {
      layers.push(
        await runLayer2Integration({
          config,
          secrets,
          http,
          outputDir: path.join(config.resultsDir, `layer2-${config.runId}`),
        }),
      );
    }
    const statuses = layers.map((l) => l.status);
    const status = statuses.every((s) => s === "PASS")
      ? "PASS"
      : statuses.includes("FAIL")
        ? "FAIL"
        : statuses.every((s) => s === "BLOCKED")
          ? "BLOCKED"
          : "PARTIAL";
    const summary = { layer: parsedArgs.layer, status, layers: layers.map((l) => ({ layer: l.layer, name: l.name, status: l.status, summary: l.summary })) };
    console.log(JSON.stringify(summary, null, 2));
    return layerExitCode(status);
  }

  const { config, secrets, validation } = createConfig({ processEnv: process.env, profile: parsedArgs.profile || undefined });
  if (!validation.ok) {
    console.error("Invalid E2E configuration:");
    for (const e of validation.errors) console.error(` - ${e}`);
    if (validation.warnings.length) {
      console.error("Warnings:");
      for (const w of validation.warnings) console.error(` - ${w}`);
    }
    return 2;
  }

  const ctx = {
    config,
    secrets,
    validation,
    http: createHttp(config.httpTimeoutMs),
    gateway: null,
    backend: null,
    ai: null,
    ledger: createLedger(config),
    phases: {},
    phaseOrder: [...PHASE_ORDER],
    artifacts: {},
    errors: [],
    limitations: [],
    policyEvidence: [],
    runtime: {},
    startedAt: nowIso(),
    finishedAt: null,
    org: null,
    server: null,
    trackingId: null,
    authToken: null,
    tenantCreatedByRun: false,
    lastValidClearanceToken: null,
    overallStatus: "PARTIAL",
    overallStatusReason: null,
    overallClassification: null,
    overallVerdict: null,
    scenarioRollup: null,
    cleanup: null,
    db: null,
    dbEvidence: null,
    browserSession: null,
    isolation: null,
    redisBeforeKeys: null,
    phase08Subphases: null,
    plannedScenarios: [],
    unmatchedBenchmarkRecords: [],
    originalPolicyPatch: null,
    policyCapture: null,
    policyRestoration: null,
    layer0Result: null,
    layerEvidenceDetails: null,
  };

  ctx.gateway = createGatewayClient(config, secrets, ctx.http);
  ctx.ai = createAiClient(config, secrets, ctx.http);
  ctx.backend = createBackendClient(config, null, secrets, ctx.http);

  let exitCode = 0;
  try {
    await runPhase(ctx, "00", PHASE_TITLES["00"], () => phase00(ctx));
    if (phaseStatus(ctx, "00") === "PASS" || phaseStatus(ctx, "00") === "PARTIAL") {
      await runPhase(ctx, "01", PHASE_TITLES["01"], () => phase01(ctx));
      await runPhase(ctx, "02", PHASE_TITLES["02"], () => phase02(ctx));
      await runPhase(ctx, "03", PHASE_TITLES["03"], () => phase03(ctx));
      await runPhase(ctx, "04", PHASE_TITLES["04"], () => phase04(ctx));
      await runPhase(ctx, "05", PHASE_TITLES["05"], () => phase05(ctx));
      await runPhase(ctx, "06", PHASE_TITLES["06"], () => phase06(ctx));
      await runPhase(ctx, "07", PHASE_TITLES["07"], () => phase07(ctx));
      await runPhase(ctx, "08", PHASE_TITLES["08"], () => phase08(ctx));
      await runPhase(ctx, "09", PHASE_TITLES["09"], () => phase09(ctx));
      if (ctx.config.phases.includes("08")) {
        // Rate limiting and IP ban are appended to phase 08 AFTER phase 09 so
        // the destructive shared-IP ban cannot contaminate clean-IP phases.
        try {
          await phase08Destructive(ctx);
        } catch (err) {
          addError(ctx, "08", err);
          if (ctx.phases["08"]) {
            ctx.phases["08"].status = "FAIL";
            ctx.phases["08"].summary = `Destructive subphases failed: ${err?.message || err}`;
            ctx.phases["08"].blockedReason = "DESTRUCTIVE_SUBPHASE_EXCEPTION";
          }
        }
      } else if (ctx.phases["08"]) {
        ctx.phases["08"].status = "NOT_RUN";
        ctx.phases["08"].blockedReason = "EXCLUDED_BY_E2E_PHASES";
      }
    } else {
      for (const id of PHASE_ORDER.slice(1)) {
        ctx.phases[id] = {
          id,
          title: PHASE_TITLES[id],
          status: "NOT_RUN",
          startedAt: null,
          finishedAt: null,
          summary: "Skipped because phase 00 did not pass.",
          blockedReason: "PREREQUISITE_PHASE_00_FAILED",
          details: null,
          contaminated: false,
        };
      }
    }

    await runPhase(ctx, "10", PHASE_TITLES["10"], () => phase10(ctx));
  } catch (err) {
    addError(ctx, "runner", err);
    console.error("Runner exception:", err?.stack || err);
    exitCode = 1;
  } finally {
    // Top-level fallback: if the run aborted before phase 10 could restore the
    // captured original policy, restore it here (Backend API only, no traffic).
    if (
      ctx.originalPolicyPatch &&
      Object.keys(ctx.originalPolicyPatch).length &&
      ctx.backend &&
      ctx.org &&
      ctx.policyRestoration?.restored !== true
    ) {
      try {
        const fallback = await safePatch(
          ctx,
          ctx.originalPolicyPatch,
          "runner top-level finally restore captured original policy",
          { phase: "10" },
        );
        ctx.policyRestoration = {
          ...(ctx.policyRestoration || {}),
          captured: ctx.policyCapture || ctx.policyRestoration?.captured || null,
          source: "runner_finally_fallback",
          restoreEvidence: fallback
            ? {
                confirmed: fallback.confirmed === true,
                alreadyEffective: fallback.alreadyEffective === true,
                reason: fallback.reason ?? null,
                policyVersionBefore: fallback.policyVersionBefore ?? null,
                policyVersionAfter: fallback.policyVersionAfter ?? null,
              }
            : null,
          restored: fallback?.confirmed === true,
          restoredAt: nowIso(),
        };
        ctx.runtime.policyRestored = ctx.policyRestoration.restored;
        if (ctx.artifacts.policyResults && fallback) {
          ctx.artifacts.policyResults.propagationEvidence.push(fallback);
        }
      } catch (restoreErr) {
        addLimitation(ctx, "10", `Top-level policy restore fallback failed: ${restoreErr?.message || restoreErr}`);
      }
    }
    await closeBrowser(ctx);
    if (ctx.db) await ctx.db.$disconnect().catch(() => {});
    const overall = computeOverallStatus(ctx);
    ctx.overallStatus = overall.status;
    ctx.overallStatusReason = overall.reason;
    if (ctx.phases["10"] && ctx.phases["10"].status === "PASS") {
      ctx.phases["10"].summary = `${ctx.phases["10"].summary || ""} Overall=${overall.status}.`.trim();
    }
    let pkg = null;
    try {
      pkg = persistReport(ctx);
    } catch (err) {
      console.error("Report generation failed:", err?.stack || err);
      exitCode = 1;
    }
    if (pkg && pkg.runDir) {
      try {
        const reportValidation = validateReportDirectory(pkg.runDir);
        ctx.runtime.reportValidation = reportValidation;
        if (!reportValidation.ok) {
          console.error("Report artifact validation failed:");
          for (const e of reportValidation.errors) console.error(` - ${e}`);
          exitCode = 1;
        }
      } catch (err) {
        ctx.runtime.reportValidation = { ok: false, errors: [String(err?.message || err)] };
        console.error("Report artifact validation threw:", err?.message || err);
        exitCode = 1;
      }
    }
    console.log("\n=== FULL E2E SUMMARY ===");
    console.log(JSON.stringify({ runId: ctx.config.runId, profile: ctx.config.profile || null, overallStatus: overall.status, reason: overall.reason, classification: overall.classification ?? null, phases: PHASE_ORDER.map((id) => ({ phase: id, status: phaseStatus(ctx, id) })), scenarioCounts: overall.scenarioRollup?.counts || null, budgetUsed: ctx.ledger.budgetUsed, budgetMax: ctx.ledger.maxBudget }, null, 2));
    if (pkg) {
      console.log(`Report: ${path.join(path.relative(LAB_ROOT, pkg.runDir), "full-e2e-report.md")}`);
    }
    if (overall.status === "FAIL") exitCode = 1;
  }
  return exitCode;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runFullE2E({ argv: process.argv.slice(2) })
    .then((code) => process.exit(code || 0))
    .catch((err) => {
      console.error("E2E runner fatal:", err?.stack || err);
      process.exit(1);
    });
}

void sanitizeConfig;
void computeSecurityAccuracy;
void classifyResponseBody;
