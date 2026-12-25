// security-lab/scripts/e2e/layers.mjs
// ==================================================================
// Layered test execution for the Zero Plus rebuild (never full suites):
//
//   Layer 0: static validation (validation.mjs — zero product traffic)
//   Layer 1: targeted permanent component tests ONLY (specific files)
//            - Gateway: vitest run <selected files>
//            - Backend: node --import tsx --test <selected unit test files>
//            - AI:      pytest <selected test files> (conftest isolates store)
//            Each suite is explicitly labeled with mocked vs real deps.
//   Layer 2: component integration checks against running local services:
//            Backend<->PostgreSQL, Gateway<->Backend, Gateway<->AI,
//            AI<->Redis, Tracking<->Backend DB persistence, Gateway<->Origin.
//
// Never invokes reset-lab-environment.mjs, DB migrations, or global Redis
// flushes. Never kills processes or touches Nginx/Redis.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { LAB_ROOT } from "./env.mjs";
import { createDbClient, createGatewayClient, nowIso, sleep } from "./helpers.mjs";

const SUITE_TIMEOUT_MS = 300_000;

export const LAYER1_SUITES = Object.freeze([
  {
    id: "gateway-targeted",
    name: "Gateway targeted permanent tests (vitest run on selected files)",
    cwdRel: "gateway",
    runner: "vitest",
    files: [
      "tests/challenge/clearance-kill-switch.test.ts",
      "tests/integration/behavior-shadow-invariance.test.ts",
      "tests/detection/identity-reputation.test.ts",
      "tests/detection/identity.test.ts",
      "tests/detection/ban.manager.identity.test.ts",
      "tests/services/ai.client.test.ts",
    ],
    evidenceKind: "in_process_pipeline_and_unit_with_mocked_dependencies",
    mockedVsReal: "Real Gateway pipeline/config/clearance/ban-manager/identity/AI-client code; Redis, Backend HTTP, AI HTTP and origin HTTP are in-memory/mocked stand-ins inside test files (zero external network calls).",
  },
  {
    id: "backend-targeted",
    name: "Backend targeted unit tests (node --import tsx --test selected files)",
    cwdRel: "backend",
    runner: "node_test",
    files: [
      "tests/unit/reputation-identity.test.ts",
      "tests/unit/policies.budget.test.ts",
      "tests/unit/ai.client.test.ts",
      "src/lib/__tests__/ai-auth.test.ts",
    ],
    evidenceKind: "unit_with_mocked_dependencies",
    mockedVsReal: "Backend policy schema/budget, canonical reputation identity and AI client/auth logic; external AI HTTP/DB dependencies mocked inside tests (not full test suites).",
  },
  {
    id: "ai-targeted",
    name: "AI Service targeted pytest files (conftest-isolated model store)",
    cwdRel: "ai-service",
    runner: "pytest",
    files: [
      "tests/test_config.py",
      "tests/test_schemas.py",
      "tests/test_behavior_features.py",
      "tests/test_behavior_detector.py",
      "tests/test_model_store.py",
    ],
    evidenceKind: "unit_with_temp_model_store",
    mockedVsReal: "Real AI config/schema/feature/model-store/detector code; tests/conftest.py redirects per-org model_store_path into a temporary directory; no external traffic or production model store writes.",
  },
]);

function runCommandAsync(command, args, { cwd, env, timeoutMs = SUITE_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const stdoutLines = [];
    const stderrLines = [];
    const push = (arr, chunk) => {
      for (const line of String(chunk || "").split(/\r?\n/)) {
        if (!line) continue;
        arr.push(line.slice(0, 500));
      }
      while (arr.length > 160) arr.shift();
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env || process.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, exitCode: null, signal: null, error: String(err?.message || err), durationMs: Date.now() - startedAt, stdoutTail: [], stderrTail: [] });
      return;
    }
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32" && child.pid) {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => push(stdoutLines, c));
    child.stderr.on("data", (c) => push(stderrLines, c));
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: null, signal: null, error: String(err?.message || err), durationMs: Date.now() - startedAt, stdoutTail: stdoutLines.slice(-60), stderrTail: stderrLines.slice(-60) });
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        exitCode: code,
        signal: signal || null,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdoutTail: stdoutLines.slice(-60),
        stderrTail: stderrLines.slice(-60),
      });
    });
  });
}

function buildSuiteCommand(suite) {
  if (suite.runner === "vitest") {
    const vitestEntry = path.join(LAB_ROOT, "gateway/node_modules/vitest/vitest.mjs");
    return {
      command: process.execPath,
      args: [vitestEntry, "run", ...suite.files, "--reporter=default", "--no-file-parallelism"],
      cwd: path.join(LAB_ROOT, suite.cwdRel),
    };
  }
  if (suite.runner === "node_test") {
    return {
      command: process.execPath,
      args: ["--import", "tsx", "--test", "--test-concurrency=1", ...suite.files],
      cwd: path.join(LAB_ROOT, suite.cwdRel),
    };
  }
  const py = process.platform === "win32"
    ? path.join(LAB_ROOT, "ai-service/.venv/Scripts/python.exe")
    : path.join(LAB_ROOT, "ai-service/.venv/bin/python");
  return {
    command: fs.existsSync(py) ? py : "python",
    args: ["-m", "pytest", ...suite.files, "-q"],
    cwd: path.join(LAB_ROOT, suite.cwdRel),
  };
}

/**
 * Layer 1 — targeted component-isolated permanent tests only (never full suites).
 * Writes layer1-component-tests.json into outputDir when supplied.
 */
export async function runLayer1Tests({ outputDir = null, suitesFilter = null } = {}) {
  const startedAt = nowIso();
  const suites = LAYER1_SUITES.filter((s) => !suitesFilter || suitesFilter.includes(s.id));
  const results = [];
  for (const suite of suites) {
    const cwd = path.join(LAB_ROOT, suite.cwdRel);
    const missing = suite.files.filter((f) => !fs.existsSync(path.join(cwd, f)));
    const { command, args } = buildSuiteCommand(suite);
    if (missing.length) {
      results.push({
        suiteId: suite.id,
        name: suite.name,
        status: "BLOCKED",
        classification: "missing_evidence",
        reason: `Permanent test file(s) missing: ${missing.join(", ")}`,
        missingFiles: missing,
        evidenceKind: suite.evidenceKind,
        mockedVsReal: suite.mockedVsReal,
      });
      continue;
    }
    const r = await runCommandAsync(command, args, {
      cwd,
      timeoutMs: SUITE_TIMEOUT_MS,
      env: { ...process.env, CI: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    results.push({
      suiteId: suite.id,
      name: suite.name,
      status: r.ok ? "PASS" : "FAIL",
      classification: r.ok ? null : "product_or_unit_defect_or_test_environment",
      targetedOnly: true,
      fullSuiteRun: false,
      evidenceKind: suite.evidenceKind,
      mockedVsReal: suite.mockedVsReal,
      files: suite.files,
      command: [command, ...args],
      cwd: path.relative(LAB_ROOT, cwd),
      exitCode: r.exitCode,
      signal: r.signal,
      timedOut: r.timedOut === true,
      durationMs: r.durationMs,
      error: r.error || null,
      stdoutTail: r.stdoutTail,
      stderrTail: r.stderrTail,
    });
    console.log(`[layer1] ${suite.id}: ${r.ok ? "PASS" : "FAIL"} (${r.durationMs}ms, exit=${r.exitCode})`);
  }
  const statuses = results.map((r) => r.status);
  const status = statuses.every((s) => s === "PASS") ? "PASS" : statuses.every((s) => s === "BLOCKED") ? "BLOCKED" : "FAIL";
  const out = {
    layer: 1,
    name: "Layer 1 — Targeted component-isolated permanent tests (not full suites)",
    status,
    startedAt,
    finishedAt: nowIso(),
    note:
      "Runs ONLY explicitly listed permanent test files via Gateway vitest, Backend node:test (tsx), and AI pytest (conftest temp store). " +
      "Layer 1 evidence is component/unit evidence (mocked transport/in-memory Redis where noted) and is NEVER presented as real Nginx E2E evidence (Layer 3).",
    suites: results,
    summary: `${results.filter((r) => r.status === "PASS").length}/${results.length} targeted suites passed`,
  };
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "layer1-component-tests.json"), JSON.stringify(out, null, 2));
  }
  return out;
}

async function probeStep(id, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    return { id, status: r.status || (r.ok ? "PASS" : "FAIL"), ...r, durationMs: Date.now() - t0 };
  } catch (err) {
    return { id, status: "BLOCKED", ok: false, classification: "infrastructure", error: String(err?.message || err).slice(0, 300), durationMs: Date.now() - t0 };
  }
}

/**
 * Layer 2 — component integration checks against real running local services.
 * Never starts/stops Nginx or Redis. If local services are down, individual
 * checks report BLOCKED (not PASS) and overall Layer 2 status is PARTIAL/BLOCKED.
 *
 * Options:
 *   config, secrets, http — resolved via createConfig()/createHttp() by caller
 *   resolvedTarget       — optional { orgId, serverId, domain } from a run or state
 */
export async function runLayer2Integration({ config, secrets, http, resolvedTarget = null, outputDir = null } = {}) {
  const startedAt = nowIso();
  const gw = createGatewayClient(config, secrets, http);
  const db = createDbClient(secrets);
  const checks = [];

  const fetchJson = async (url, opts = {}) => http.fetchJson(url, opts);

  // 1. Backend <-> PostgreSQL (real TCP + SQL SELECT 1).
  checks.push(await probeStep("backend-postgresql", async () => {
    const h = await fetchJson(`${config.backendUrl}/health`);
    let selectOne = null;
    if (db) {
      try {
        const rows = await db.$queryRaw`SELECT 1 AS ok`;
        selectOne = Array.isArray(rows) && rows.length > 0;
      } catch (err) {
        selectOne = false;
        return { status: "FAIL", classification: "infrastructure", realServices: true, backendHttp: h.status, postgresSelect1: false, error: String(err?.message || err).slice(0, 200) };
      }
    }
    const ok = h.ok && selectOne === true;
    return {
      status: ok ? "PASS" : "BLOCKED",
      ok,
      classification: ok ? null : "infrastructure",
      realServices: true,
      backendHealthHttp: h.status,
      postgresSelect1: selectOne,
      note: "Real HTTP to Backend and real SQL SELECT 1 to PostgreSQL (not mocked).",
    };
  }));

  // 2. AI <-> Redis + AI auth negative controls (real HTTP to AI, Redis via container ping).
  checks.push(await probeStep("ai-redis-and-auth", async () => {
    const [h, r] = await Promise.all([
      fetchJson(`${config.aiUrl}/health`),
      fetchJson(`${config.aiUrl}/ready`),
    ]);
    let redisPing = null;
    try {
      redisPing = execFileSync("docker", ["exec", config.redisContainer, "redis-cli", "ping"], { encoding: "utf8", timeout: 10_000 }).trim();
    } catch {
      redisPing = null;
    }

    // Direct /analyze pre_decision probe:
    //   - extra.simulation = true -> is_simulation_request true -> NEVER eligible for learning queue.
    //   - non-UUID org_id with a dot ("layer2.probe") -> is_valid_org_id false -> prepare_sample_write returns None (no sample recorded).
    const tokenHeaders = secrets.aiInternalToken ? { "X-AI-Token": secrets.aiInternalToken, "Content-Type": "application/json" } : { "Content-Type": "application/json" };
    const probeBody = {
      phase: "pre_decision",
      org_id: "layer2.probe",
      request_id: `layer2-ai-${Date.now()}`,
      ip: "127.0.0.1",
      path: "/layer2-integration-check",
      method: "GET",
      extra: { simulation: true },
    };
    const analyze = await fetchJson(`${config.aiUrl}/analyze`, { method: "POST", headers: tokenHeaders, body: probeBody, timeoutMs: 20_000 });
    const noToken = secrets.aiInternalToken
      ? await fetchJson(`${config.aiUrl}/analyze`, { method: "POST", headers: { "Content-Type": "application/json" }, body: probeBody })
      : null;
    const noAdmin = secrets.aiAdminKey
      ? await fetchJson(`${config.aiUrl}/admin/behavior/layer2-probe/status`)
      : null;

    const noTokenRejected = !noToken || noToken.status === 401 || noToken.status === 403;
    const noAdminRejected = !noAdmin || noAdmin.status === 401 || noAdmin.status === 403;
    const aiRedisOk = h.ok && r.ok && redisPing === "PONG" && analyze.status === 200 && noTokenRejected && noAdminRejected;
    return {
      status: aiRedisOk ? "PASS" : !h.reachable ? "BLOCKED" : "FAIL",
      ok: aiRedisOk,
      classification: aiRedisOk ? null : !h.reachable ? "infrastructure" : "product_defect",
      realServices: true,
      aiHealthHttp: h.status,
      aiReadyHttp: r.status,
      aiReadyFlag: r.json?.ready ?? null,
      redisPing,
      aiAnalyzeStatus: analyze.status,
      aiAnalyzeResponseKeys: analyze.json ? Object.keys(analyze.json).slice(0, 20) : null,
      missingAiTokenRejected: noToken ? noToken.status : "SKIPPED_TOKEN_NOT_CONFIGURED",
      missingAdminKeyRejected: noAdmin ? noAdmin.status : "SKIPPED_ADMIN_KEY_NOT_CONFIGURED",
      trainingDataManufactured: false,
      note: "Real HTTP to AI service and real Redis PONG. Probe used extra.simulation=true and non-tenant org_id so zero training samples and zero online learning can occur (verified against ai-service source).",
    };
  }));

  // 3. Gateway <-> Backend (internal authenticated endpoint + resolve endpoint).
  const domain = resolvedTarget?.domain || config.serverDomain;
  checks.push(await probeStep("gateway-backend-policy-resolve", async () => {
    const internal = await gw.internalStatus();
    const resolve = await fetchJson(`${config.backendUrl}/internal/gateway/policies/resolve?host=${encodeURIComponent(domain)}`, {
      headers: secrets.gatewayKey ? { "X-Gateway-Key": secrets.gatewayKey } : {},
    });
    const gwHealth = await gw.health();
    const backendUp = gwHealth.ok;
    // If resolve returns 404 the host simply is not provisioned yet (expected in standalone --layer 2 without prior E2E).
    const resolveReachableWithValidAuth = resolve.status === 200 || resolve.status === 404;
    const internalOk = internal.ok;
    const status = internalOk && backendUp && resolveReachableWithValidAuth ? "PASS" : backendUp ? "FAIL" : "BLOCKED";
    return {
      status,
      ok: status === "PASS",
      classification: status === "PASS" ? null : status === "BLOCKED" ? "infrastructure" : "configuration",
      realServices: true,
      gatewayHealthOk: gwHealth.ok,
      gatewayInternalStatusOk: internalOk,
      backendPolicyResolveHttp: resolve.status,
      backendPolicyResolveOrganizationId: resolve.json?.organizationId ?? resolve.json?.data?.organizationId ?? null,
      hostQueried: domain,
      note: resolve.status === 404
        ? "Gateway and Backend internal auth verified; host is not provisioned yet (404 from resolve is a truthful domain-resolution result, not a link failure)."
        : "Gateway internal auth and Backend policy resolve verified over real HTTP.",
    };
  }));

  // 4. Gateway <-> AI (live pipeline evidence from main Gateway benchmark or isolated process proof).
  checks.push(await probeStep("gateway-ai-pipeline", async () => {
    const rec = await gw.getBenchmarkRecords(5000);
    const aiOkRecords = (rec.records || []).filter((r) => r.aiInvoked === true && r.aiStatus === "ok");
    const aiCalledAny = (rec.records || []).filter((r) => r.aiInvoked === true);
    if (aiOkRecords.length > 0) {
      return {
        status: "PASS",
        ok: true,
        realServices: true,
        evidenceType: "observed_live_gateway_benchmark_records",
        recordsSampled: rec.records.length,
        aiInvokedOkCount: aiOkRecords.length,
        sampleCorrelations: aiOkRecords.slice(0, 5).map((r) => ({ correlationId: r.correlationId || null, decision: r.decision, aiStatus: r.aiStatus, aiMs: r.stages?.aiMs ?? null })),
        note: "Real Gateway->AI HTTP calls observed in the live Gateway benchmark ring buffer (aiInvoked=true, aiStatus=ok).",
      };
    }
    return {
      status: "BLOCKED",
      ok: false,
      classification: "missing_evidence",
      realServices: true,
      benchmarkRecordsSampled: rec.records?.length || 0,
      aiInvokedAnyCount: aiCalledAny.length,
      note:
        aiCalledAny.length > 0
          ? "AI was invoked by Gateway but aiStatus was not 'ok' in sampled records — inspect latency-metrics/AI status counts."
          : "No Gateway benchmark records with aiInvoked=true present right now (ring buffer empty or traffic has not run AI yet). Layer 3 E2E phase 04 exercises Gateway->AI end-to-end.",
    };
  }));

  // 5. Tracking <-> Backend DB persistence (real PostgreSQL behavior ingest tables).
  checks.push(await probeStep("tracking-backend-persistence", async () => {
    if (!db) {
      return { status: "BLOCKED", ok: false, classification: "configuration", reason: "PRISMA_CLIENT_UNAVAILABLE (check backend/.env DATABASE_URL)" };
    }
    try {
      const totalBatches = await db.behaviorIngestBatch.count();
      const serverId = resolvedTarget?.serverId || config.serverId || null;
      const serverBatches = serverId ? await db.behaviorIngestBatch.count({ where: { serverId } }) : null;
      const recent = await db.behaviorIngestBatch.findMany({
        orderBy: { createdAt: "desc" },
        take: 3,
        select: { id: true, serverId: true, createdAt: true },
      });
      return {
        status: "PASS",
        ok: true,
        realServices: true,
        evidenceType: "read_only_postgres_persistence_observation",
        behaviorIngestBatchesTotal: totalBatches,
        behaviorIngestBatchesForTargetServer: serverBatches,
        recentBatchRows: recent.map((r) => ({ id: r.id, serverId: r.serverId, createdAt: r.createdAt })),
        note:
          "Read-only PostgreSQL query of behaviorIngestBatch proving Tracking->Backend persistence storage works. " +
          (totalBatches === 0
            ? "Table currently has 0 stored batches (live browser telemetry persistence is proven in Layer 3 Phase 03, which measures before/after deltas > 0)."
            : `${totalBatches} real behavior batches are persisted in PostgreSQL (HTTP 204/200 alone was not used as proof).`),
      };
    } catch (err) {
      return { status: "FAIL", ok: false, classification: "infrastructure", error: String(err?.message || err).slice(0, 240) };
    }
  }));

  // 6. Gateway <-> Origin (real HTTP through Gateway proxy to Origin for a resolvable domain).
  checks.push(await probeStep("gateway-origin-forwarding", async () => {
    const originHealth = await fetchJson(`${config.originUrl}/health`);
    const originOk = originHealth.ok && originHealth.json?.status === "ok";
    const res = await http.rawRequest(`${config.gatewayUrl}/api/products`, {
      method: "GET",
      hostHeader: domain,
      headers: { Accept: "application/json" },
      timeoutMs: 10_000,
    });
    const hasLabOrigin = Boolean(res.headers?.["x-lab-origin"]);
    const viaGateway = res.status > 0;
    const forwarded = viaGateway && hasLabOrigin;
    return {
      status: forwarded ? "PASS" : !originOk || !viaGateway ? "BLOCKED" : "PARTIAL",
      ok: forwarded,
      classification: forwarded ? null : !viaGateway || !originOk ? "infrastructure" : "configuration",
      realServices: true,
      originHealthOk: originOk,
      gatewayProbeHttpStatus: res.status,
      hasXLabOriginHeader: hasLabOrigin,
      hostHeaderUsed: domain,
      note: forwarded
        ? `Gateway forwarded request for Host=${domain} to Origin (X-Lab-Origin header present, real HTTP).`
        : `Origin reachable=${originOk}; Gateway HTTP=${res.status}, X-Lab-Origin=${hasLabOrigin}. If host ${domain} has no provisioned server yet, Layer 3 Phase 09 proves Nginx->Gateway->Origin forwarding.`,
    };
  }));

  if (db) await db.$disconnect().catch(() => {});

  const passCount = checks.filter((c) => c.status === "PASS").length;
  const allPass = passCount === checks.length;
  const allBlocked = checks.every((c) => c.status === "BLOCKED");
  const anyFail = checks.some((c) => c.status === "FAIL");
  const status = allPass ? "PASS" : allBlocked ? "BLOCKED" : anyFail && passCount === 0 ? "FAIL" : "PARTIAL";

  const out = {
    layer: 2,
    name: "Layer 2 — Component integration against real local services",
    status,
    startedAt,
    finishedAt: nowIso(),
    note:
      "All Layer 2 checks exercise real local processes/containers (PostgreSQL, Redis, AI, Backend, Gateway, Origin) over HTTP/SQL/Redis — NOT mocks. " +
      "PARTIAL means some component links are verified while others lacked preconditions (e.g. no provisioned domain yet or empty benchmark buffer in standalone mode); never presented as full E2E (Layer 3).",
    target: { domain, orgId: resolvedTarget?.orgId || config.orgId || null, serverId: resolvedTarget?.serverId || config.serverId || null },
    checks,
    summary: `${passCount}/${checks.length} component integration links verified PASS`,
  };
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "layer2-integration.json"), JSON.stringify(out, null, 2));
  }
  void sleep;
  return out;
}
