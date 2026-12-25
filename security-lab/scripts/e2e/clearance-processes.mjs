// security-lab/scripts/e2e/clearance-processes.mjs
// ==================================================================
// Extracted responsibility: Clearance process-level orchestration and
// independent-process verification (Phase 06).
//
// Contract:
//   - CLEARANCE_ENABLED is a process-level kill switch. ON and OFF tests run
//     on independently initialized Gateway processes on separate loopback
//     ports — never by editing .env and assuming a running process changed.
//   - Each child process is spawned directly with `node --import tsx` (no npx
//     wrapper, so child.kill targets the exact OS process), verifies its own
//     effective `config.clearance.enabled` from gateway/src/config.ts and
//     prints a config handshake line.
//   - The runner never stops user processes, Nginx, or Redis, and never kills
//     an arbitrary port occupant. It stops ONLY ChildProcess handles that it
//     spawned itself.
//   - Raw tokens/cookies are held in memory only; persisted evidence contains
//     presence booleans, flags, lengths and digest prefixes — never values.
// ==================================================================
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { LAB_ROOT } from "./env.mjs";
import {
  applyScenarioEvaluation,
  matchesExpectedDecision,
} from "./statuses.mjs";
import {
  createGatewayClient,
  digestPrefix,
  finalizeUnmatchedEntries,
  matchBenchmarkRecords,
  nowIso,
  rawGatewayRequest,
  sleep,
} from "./helpers.mjs";
import { BASELINE_POLICY } from "../bootstrap-final-e2e.mjs";

const CONFIG_PREFIX = "__E2E_CONFIG__";
const ERROR_PREFIX = "__E2E_";
const STARTUP_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 10_000;

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : null;
      srv.close(() => (port ? resolve(port) : reject(new Error("Could not allocate free loopback port"))));
    });
  });
}

function pushTail(list, chunk, maxLines = 160, maxLineLen = 400) {
  const lines = String(chunk || "").split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    list.push(line.slice(0, maxLineLen));
  }
  while (list.length > maxLines) list.shift();
}

/** Build the CommonJS bootstrap evaluated inside the child via `node -e`. */
function childBootstrapCode() {
  return `
(async () => {
  try {
    const { config } = require("./src/config.ts");
    const expectedEnabled = process.env.CLEARANCE_ENABLED === "true";
    const expectedPort = Number(process.env.PORT);
    const handshake = {
      pid: process.pid,
      nodeVersion: process.version,
      clearanceEnabled: config.clearance.enabled === true,
      expectedClearanceEnabled: expectedEnabled,
      clearanceMatch: config.clearance.enabled === expectedEnabled,
      port: config.server.port,
      expectedPort,
      portMatch: config.server.port === expectedPort,
      host: config.server.host,
      cookieName: config.clearance.cookieName,
      nodeEnv: (config.server && config.server.nodeEnv) || process.env.NODE_ENV || null,
      benchmarkModeEnv: process.env.GATEWAY_BENCHMARK_MODE === "true",
    };
    console.log("${CONFIG_PREFIX}" + JSON.stringify(handshake));
    if (!handshake.clearanceMatch || !handshake.portMatch) {
      console.error("${ERROR_PREFIX}CONFIG_MISMATCH__ effective config did not match requested PORT/CLEARANCE_ENABLED");
      process.exit(3);
      return;
    }
    const { startServer, shutdownServer } = require("./src/server.ts");
    let stopping = false;
    const onSig = (sig) => {
      if (stopping) return;
      stopping = true;
      shutdownServer(sig)
        .then(() => process.exit(0))
        .catch((e) => { console.error("[E2E child] shutdown error:", e && e.message ? e.message : String(e)); process.exit(1); });
    };
    process.once("SIGINT", () => onSig("SIGINT"));
    process.once("SIGTERM", () => onSig("SIGTERM"));
    await startServer();
  } catch (err) {
    console.error("${ERROR_PREFIX}BOOTSTRAP_EXCEPTION__" + String(err && err.stack ? err.stack : err));
    process.exit(1);
  }
})();
`;
}

/**
 * Spawn one isolated runner-owned Gateway child process and wait until:
 *   1. config handshake received and matches requested mode + port,
 *   2. /health returns ok,
 *   3. benchmark mode is enabled and readable with X-Gateway-Key.
 */
export async function startIsolatedGateway({ mode, config, secrets, http, timeoutMs = STARTUP_TIMEOUT_MS }) {
  if (mode !== "enabled" && mode !== "disabled") {
    throw new Error(`Invalid clearance process mode "${mode}"`);
  }
  const expectedEnabled = mode === "enabled";
  const cwd = path.join(LAB_ROOT, "gateway");
  let lastFailure = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const browserBaseUrl = `http://${config.serverDomain}:${port}`;
    const stdoutTail = [];
    const stderrTail = [];
    const handshakeRef = { value: null };

    const childEnv = {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      CLEARANCE_ENABLED: expectedEnabled ? "true" : "false",
      GATEWAY_BENCHMARK_MODE: "true",
      NODE_ENV: "development",
    };

    let child;
    try {
      child = spawn(process.execPath, ["--import", "tsx", "-e", childBootstrapCode()], {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      lastFailure = { reason: "SPAWN_THROW", error: String(err?.message || err), port };
      continue;
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pushTail(stdoutTail, chunk);
      const text = String(chunk);
      const idx = text.indexOf(CONFIG_PREFIX);
      if (idx >= 0 && !handshakeRef.value) {
        const line = text.slice(idx + CONFIG_PREFIX.length).split(/\r?\n/)[0].trim();
        try {
          handshakeRef.value = JSON.parse(line);
        } catch {
          /* partial line — full line remains in stdoutTail */
        }
      }
      // Handle handshake split across chunks by scanning joined tail.
      if (!handshakeRef.value) {
        const joined = stdoutTail.join("\n");
        const m = joined.match(/__E2E_CONFIG__(\{[^\r\n]+\})/);
        if (m) {
          try {
            handshakeRef.value = JSON.parse(m[1]);
          } catch {
            /* ignore */
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => pushTail(stderrTail, chunk));

    const client = createGatewayClient({ ...config, gatewayUrl: baseUrl }, secrets, http);
    const handle = {
      mode,
      expectedClearanceEnabled: expectedEnabled,
      port,
      baseUrl,
      browserBaseUrl,
      pid: child.pid || null,
      child,
      client,
      startedAt: nowIso(),
      stopped: false,
      stopResult: null,
      configHandshake: null,
      publicEvidence: null,
    };
    Object.defineProperty(handle, "child", { enumerable: false });
    Object.defineProperty(handle, "client", { enumerable: false });
    Object.defineProperty(handle, "stdoutTail", { value: stdoutTail, enumerable: false });
    Object.defineProperty(handle, "stderrTail", { value: stderrTail, enumerable: false });

    const startedWait = Date.now();
    let exitedEarly = null;
    child.once("exit", (code, signal) => {
      exitedEarly = { code, signal, at: nowIso() };
    });

    while (Date.now() - startedWait < timeoutMs) {
      if (exitedEarly) {
        // Try to recover handshake from full buffered tail if not yet parsed.
        if (!handshakeRef.value) {
          const m = stdoutTail.join("\n").match(/__E2E_CONFIG__(\{[^\r\n]+\})/);
          if (m) {
            try {
              handshakeRef.value = JSON.parse(m[1]);
            } catch {
              /* ignore */
            }
          }
        }
        lastFailure = {
          reason: "ISOLATED_GATEWAY_EXITED_EARLY",
          port,
          exit: exitedEarly,
          handshake: handshakeRef.value,
          stdoutTail: stdoutTail.slice(-40),
          stderrTail: stderrTail.slice(-40),
        };
        break;
      }
      if (handshakeRef.value) {
        const hs = handshakeRef.value;
        if (hs.clearanceEnabled !== expectedEnabled || hs.port !== port) {
          lastFailure = {
            reason: "CONFIG_HANDSHAKE_MISMATCH",
            port,
            handshake: hs,
          };
          await stopIsolatedGateway(handle);
          throw new Error(`Isolated Gateway config handshake mismatch for mode=${mode}: expected clearance=${expectedEnabled}, got ${JSON.stringify(hs)}`);
        }
        handle.configHandshake = hs;
        const [h, bench] = await Promise.all([client.health(), client.benchmarkEnabled()]);
        if (h.ok && bench.ok && bench.enabled === true) {
          handle.publicEvidence = {
            mode,
            expectedClearanceEnabled: expectedEnabled,
            pid: handle.pid,
            port,
            baseUrl,
            started: true,
            startedAt: handle.startedAt,
            readyAt: nowIso(),
            startupDurationMs: Date.now() - startedWait,
            configHandshake: hs,
            healthOk: h.ok,
            benchmarkEnabled: true,
            configHandshakeVerified: hs.clearanceEnabled === expectedEnabled && hs.port === port,
            stopped: false,
          };
          return handle;
        }
      }
      await sleep(500);
    }

    if (!lastFailure) {
      lastFailure = {
        reason: "ISOLATED_GATEWAY_READY_TIMEOUT",
        timeoutMs,
        port,
        handshake: handshakeRef.value,
        stdoutTail: stdoutTail.slice(-40),
        stderrTail: stderrTail.slice(-40),
      };
    }
    await stopIsolatedGateway(handle);
    if (lastFailure.reason === "CONFIG_HANDSHAKE_MISMATCH") throw new Error(`Isolated Gateway handshake mismatch: ${JSON.stringify(lastFailure.handshake)}`);
  }

  return { failed: true, mode, error: lastFailure };
}

/**
 * Stop ONLY a ChildProcess that this module spawned. Never touches any other
 * PID or port occupant. On Windows uses child.kill() first and falls back to
 * taskkill scoped strictly to this child's exact PID (never by port name).
 */
export async function stopIsolatedGateway(handle) {
  if (!handle || handle.stopped) return handle?.stopResult || { stopped: true, alreadyStopped: true };
  const child = handle.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    handle.stopped = true;
    handle.stopResult = { stopped: true, alreadyExited: true, exitCode: child?.exitCode ?? null, signal: child?.signalCode ?? null, portVerifiedClosed: null };
    if (handle.publicEvidence) Object.assign(handle.publicEvidence, { stopped: true, stop: handle.stopResult });
    return handle.stopResult;
  }

  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    child.kill("SIGTERM");
  } catch {
    /* process may have exited concurrently */
  }

  let timer;
  const timeoutResult = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timeout: true }), STOP_GRACE_MS);
  });
  let outcome = await Promise.race([exited, timeoutResult]);
  clearTimeout(timer);

  if (outcome && outcome.timeout) {
    try {
      if (process.platform === "win32" && child.pid) {
        const { execFileSync } = await import("node:child_process");
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      /* best-effort force kill of own child */
    }
    outcome = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve({ killedFallback: true }), 4000)),
    ]);
  }

  // Verify port is no longer serving HTTP (read-only local probe).
  let portClosed = null;
  try {
    const httpMod = await import("node:http");
    portClosed = await new Promise((resolve) => {
      const req = httpMod.get({ host: "127.0.0.1", port: handle.port, path: "/health", timeout: 1500 }, (res) => {
        res.resume();
        resolve(false);
      });
      req.on("error", () => resolve(true));
      req.on("timeout", () => {
        req.destroy();
        resolve(true);
      });
    });
  } catch {
    portClosed = null;
  }

  handle.stopped = true;
  handle.stopResult = {
    stopped: true,
    exitCode: outcome?.code ?? null,
    signal: outcome?.signal ?? null,
    forcedKillUsed: Boolean(outcome?.timeout || outcome?.killedFallback),
    portClosedAfterStop: portClosed,
    stoppedAt: nowIso(),
  };
  if (handle.publicEvidence) Object.assign(handle.publicEvidence, { stopped: true, stop: handle.stopResult });
  return handle.stopResult;
}

/** Convenience helper for other modules (e.g. Layer 2 isolated Gateway checks). */
export function gatewayClientForHandle(handle) {
  return handle.client;
}

function cookieFromList(cookies, name) {
  const found = (cookies || []).find((c) => c.name === name);
  return found ? found.value : null;
}

function nonEmptyClearanceSetCookie(res) {
  return (res.setCookies || []).some((line) => /^__falvex_clearance=[^;]+/.test(line));
}

async function runBrowserLifecycleOnIsolated(ctx, handle, { phase, navigateUntilAllowed, createInstrumentedContext }) {
  const client = handle.client;
  const healthBefore = await client.health();
  const clearedBefore = healthBefore.gateway?.clearedFastPath ?? null;
  const { context, page, collector } = await createInstrumentedContext(ctx, {
    phase,
    identityLabel: `clearance-${handle.mode}-browser`,
  });
  const out = {
    browserBaseUrl: handle.browserBaseUrl,
    nav: null,
    followUp: null,
    clearanceCookieIssued: false,
    jspassIssued: false,
    cookies: null,
    clearedFastPathBefore: clearedBefore,
    clearedFastPathAfter: null,
    clearedFastPathDelta: null,
    challengeRequests: 0,
    challengeResponses: 0,
    tokenDigestPrefix: null,
  };
  let token = null;
  try {
    out.nav = await navigateUntilAllowed(page, `${handle.browserBaseUrl}/`);
    await page.waitForTimeout(1200);
    let followStatus = null;
    let followOrigin = false;
    try {
      const r1 = await page.goto(`${handle.browserBaseUrl}/api/products`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      followStatus = r1 ? r1.status() : 0;
      const body = await page.content().catch(() => "");
      followOrigin = body.includes("Cloud Router Pro") || body.includes('"ok":true') || body.includes("items");
      await page.waitForTimeout(700);
    } catch {
      /* recorded as null/false */
    }
    const cookies = await context.cookies();
    const healthAfter = await client.health();
    const clearedAfter = healthAfter.gateway?.clearedFastPath ?? null;
    token = cookieFromList(cookies, "__falvex_clearance");
    out.clearanceCookieIssued = Boolean(token);
    out.jspassIssued = Boolean(cookieFromList(cookies, "falvex_jspass"));
    out.cookies = summarizeCookieFlagsOnly(cookies);
    out.clearedFastPathAfter = clearedAfter;
    out.clearedFastPathDelta =
      typeof clearedBefore === "number" && typeof clearedAfter === "number" ? clearedAfter - clearedBefore : null;
    out.followUp = { httpStatus: followStatus, originContent: followOrigin };
    out.challengeRequests = collector.requests.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge")).length;
    out.challengeResponses = collector.responses.filter((r) => r.pathname.startsWith("/.well-known/falvex/challenge") || r.status === 401).length;
    out.tokenDigestPrefix = token ? digestPrefix(token) : null;
  } catch (err) {
    out.error = String(err?.message || err).slice(0, 240);
  } finally {
    await context.close().catch(() => {});
  }
  return { evidence: out, token };
}

function summarizeCookieFlagsOnly(cookies) {
  const names = ["__falvex_clearance", "falvex_jspass", "__Host-falvex_did", "__Host-falvex_sid", "falvex_fp"];
  const out = {};
  for (const name of names) {
    const c = (cookies || []).find((x) => x.name === name);
    out[name] = c
      ? { present: true, length: c.value.length, secure: c.secure === true, httpOnly: c.httpOnly === true }
      : { present: false };
  }
  return out;
}

function makeChecksResult(pairs) {
  // pairs: [{ name, ok: true|false|null, detail? }] — null means indeterminate.
  const failures = [];
  let indeterminate = false;
  for (const p of pairs) {
    if (p.ok === false) failures.push(p.detail ? `${p.name}:${p.detail}` : p.name);
    else if (p.ok === null) indeterminate = true;
  }
  return {
    passed: failures.length ? false : indeterminate ? null : true,
    failures,
    checks: Object.fromEntries(pairs.map((p) => [p.name, p.ok])),
    classification: failures.length ? "product_defect" : null,
  };
}

async function runRawProbesOnIsolated(ctx, handle, probeDefs, { registerPlanned }) {
  const entries = [];
  const measurements = {};
  const protectedCorrelationIds = new Set(ctx.ledger.all().map((e) => e.requestId));

  for (const def of probeDefs) {
    registerPlanned(ctx, {
      scenarioId: def.scenarioId,
      phase: "06",
      expectedDecision: def.expectedDecision,
      expectedClass: def.expectedClass,
      eligibleForAccuracy: false,
    });
    if (def.blockedReason) {
      const blockedEntry = ctx.ledger.addEntry({
        phase: "06",
        scenarioId: def.scenarioId,
        kind: "probe",
        clientType: "node_http_direct_gateway",
        method: def.method || "GET",
        path: def.path || "/api/products",
        expectedClass: def.expectedClass,
        expectedDecision: def.expectedDecision,
        assertionMode: def.assertionMode || "pipeline_processed",
        eligibleForAccuracy: false,
        dispatched: false,
        blockedReason: def.blockedReason,
        blockedClassification: def.blockedClassification || "infrastructure",
      });
      applyScenarioEvaluation(blockedEntry);
      entries.push(blockedEntry);
      continue;
    }

    let entry;
    try {
      const beforeH = await handle.client.health();
      const before = beforeH.gateway?.clearedFastPath ?? null;
      entry = ctx.ledger.addEntry({
        phase: "06",
        scenarioId: def.scenarioId,
        kind: "probe",
        clientType: "node_http_direct_gateway",
        identityLabel: def.identityLabel || `clearance-${handle.mode}`,
        method: def.method || "GET",
        path: def.path || "/api/products",
        expectedClass: def.expectedClass ?? "legitimate",
        expectedDecision: def.expectedDecision,
        expectedAiInvocation: def.expectedAiInvocation || "any",
        assertionMode: def.assertionMode || "decision",
        intendedMechanism: "clearance",
        enforcementType: null,
        eligibleForAccuracy: false,
      });
      entry.targetGatewayPort = handle.port;
      entry.notes.push("Direct loopback request to isolated runner-owned Gateway process (Host header = lab domain); benchmark matched on that isolated process.");
      const res = await rawGatewayRequest(ctx.config, ctx.http, entry, {
        baseUrl: handle.baseUrl,
        headers: def.headers || {},
        body: def.body,
        hostDomain: ctx.config.serverDomain,
      });
      await sleep(120);
      const afterH = await handle.client.health();
      const after = afterH.gateway?.clearedFastPath ?? null;
      const delta = typeof before === "number" && typeof after === "number" ? after - before : null;
      const nonEmptyIssued = nonEmptyClearanceSetCookie(res) || entry.setClearanceNonEmpty === true;

      measurements[def.scenarioId] = {
        httpStatus: res.status,
        clearedFastPathBefore: before,
        clearedFastPathAfter: after,
        clearedFastPathDelta: delta,
        nonEmptyClearanceSetCookie: nonEmptyIssued,
        revokeCookieEmitted: (res.setCookies || []).some((c) => c.startsWith("__falvex_clearance=")) && !nonEmptyIssued,
        originServed: entry.originServed === true,
        bodyFields: entry.bodyFields,
      };

      const pairs = [];
      if (def.mode === "enabled" && def.scenarioId === "P06-CLR-VALID-COOKIE") {
        pairs.push({ name: "VALID_COOKIE_HIT_FAST_PATH", ok: delta === null ? null : delta >= 1, detail: `delta=${delta}` });
      } else if (def.scenarioId === "P06-CLR-VALID-HEADER") {
        // Verified code contract (gateway/src/app.ts): fast path triggers on cookie
        // (signals.hasClearance); x-falvex-clearance header alone is verified at unit
        // level (clearance-kill-switch.test.ts) and must not trigger cookie fast path.
        pairs.push({ name: "HEADER_ONLY_NOT_COOKIE_FAST_PATH", ok: delta === null ? null : delta === 0, detail: `delta=${delta}` });
      } else {
        // Tampered / replayed-on-OFF / forged markers: fast path delta MUST be 0
        // and no new non-empty __falvex_clearance must be issued.
        pairs.push({ name: "CLEARANCE_FAST_PATH_DELTA_ZERO", ok: delta === null ? null : delta === 0, detail: `delta=${delta}` });
        pairs.push({ name: "NO_NEW_NON_EMPTY_CLEARANCE_COOKIE", ok: nonEmptyIssued === false, detail: `issued=${nonEmptyIssued}` });
      }
      entry.checksResult = makeChecksResult(pairs);
      measurements[def.scenarioId].checksResult = entry.checksResult;
    } catch (err) {
      if (entry) {
        entry.networkError = entry.networkError || String(err?.message || err).slice(0, 200);
        entry.completedAt = entry.completedAt || nowIso();
      } else {
        throw err;
      }
    }
    if (entry) entries.push(entry);
    await sleep(def.delayMs ?? 60);
  }

  await sleep(600);
  const recordsRes = await handle.client.getBenchmarkRecords(5000);
  const batchEntries = entries.filter((e) => e.dispatched !== false);
  if (recordsRes.ok) {
    matchBenchmarkRecords(batchEntries, recordsRes.records, { protectedCorrelationIds });
  }
  finalizeUnmatchedEntries(batchEntries);
  for (const e of entries) applyScenarioEvaluation(e);
  return { entries, measurements, benchmarkRecordsAvailable: recordsRes.ok, benchmarkRecordCount: recordsRes.records?.length ?? 0 };
}

/**
 * Phase 06 entrypoint called by runner.mjs. Executes Clearance ON and OFF on
 * two independent, isolated, runner-owned Gateway processes. Returns the
 * standard phase result object and writes ctx.artifacts.clearanceResults.
 */
export async function runIsolatedClearancePhase(ctx, { createInstrumentedContext, navigateUntilAllowed, prerequisiteBlocked, safePatch, registerPlanned }) {
  const blocked = prerequisiteBlocked(ctx, ["01", "02"]);
  if (blocked) {
    return { status: "BLOCKED", blockedReason: blocked, classification: "infrastructure", summary: `Prerequisite not satisfied: ${blocked}` };
  }
  if (ctx.ledger.budgetExhausted) {
    return { status: "BLOCKED", blockedReason: "BUDGET_EXHAUSTED", classification: "configuration", summary: "Request budget exhausted." };
  }

  // Policy enabling JS challenge WITHOUT challengeAllVisitors so a passing
  // browser JS proof directly issues __falvex_clearance on the ON process, and
  // the OFF process never issues __falvex_clearance. Raw probes replay exact
  // tokens to verify fast-path and pipeline behavior.
  const clearancePolicy = {
    ...BASELINE_POLICY,
    enableJsChallenge: true,
    challengeAllVisitors: false,
    autoBanAfterFails: 2,
    temporaryBanMinutes: 5,
  };
  const policyEv = await safePatch(ctx, clearancePolicy, "phase06 isolated clearance policy", { phase: "06" });
  if (!policyEv.confirmed) {
    const out = {
      status: "BLOCKED",
      orchestration: "independent_isolated_gateway_processes",
      blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED",
      summary: `Policy not confirmed: ${policyEv.reason}`,
      policyEvidence: policyEv,
      modes: { enabled: { status: "BLOCKED", blockedReason: "POLICY_NOT_CONFIRMED" }, disabled: { status: "BLOCKED", blockedReason: "POLICY_NOT_CONFIRMED" } },
    };
    ctx.artifacts.clearanceResults = out;
    return { status: "BLOCKED", blockedReason: "BLOCKED_POLICY_NOT_CONFIRMED", classification: "configuration", summary: out.summary };
  }

  const requested = Array.isArray(ctx.config.clearanceModes) && ctx.config.clearanceModes.length
    ? ctx.config.clearanceModes
    : ["enabled", "disabled"];

  const out = {
    generatedAt: nowIso(),
    status: "NOT_RUN",
    orchestration: "independent_isolated_gateway_processes",
    note:
      "Clearance ON and OFF were tested on two independent runner-owned Gateway processes on separate loopback ports, each verifying config.clearance.enabled in its own process at startup. " +
      "The user's Gateway on port 3000, Nginx, and Redis were never stopped or restarted. Raw tokens are never persisted (digest prefixes only).",
    policy: policyEv.resolvedPolicySnapshot,
    requestedModes: requested,
    processes: {},
    modes: {},
    crossProcessTokenReplay: {
      performed: false,
      sameTokenUsedOnBothProcesses: false,
      tokenDigestPrefix: null,
      note: "Exact valid token minted by the ON process is replayed via Cookie and x-falvex-clearance header into the OFF process. Raw token value is held only in memory.",
    },
  };
  ctx.artifacts.clearanceResults = out;

  let validTokenFromOn = null; // memory only
  const modeResults = { enabled: null, disabled: null };

  for (const mode of ["enabled", "disabled"]) {
    if (!requested.includes(mode)) {
      const skipped = {
        status: "SKIPPED",
        blockedReason: "E2E_CLEARANCE_MODES_EXCLUDES_MODE",
        summary: `Mode excluded by E2E_CLEARANCE_MODES=${requested.join(",")}.`,
      };
      out.modes[mode] = skipped;
      modeResults[mode] = skipped;
      continue;
    }

    const handle = await startIsolatedGateway({
      mode,
      config: ctx.config,
      secrets: ctx.secrets,
      http: ctx.http,
      timeoutMs: STARTUP_TIMEOUT_MS,
    });
    if (!handle || handle.failed) {
      const failInfo = {
        status: "BLOCKED",
        blockedReason: handle?.error?.reason || "ISOLATED_GATEWAY_START_FAILED",
        summary: `Could not start isolated runner-owned Gateway with CLEARANCE_ENABLED=${mode === "enabled"}. User Gateway on port 3000 was not touched.`,
        startEvidence: handle?.error || null,
      };
      out.modes[mode] = failInfo;
      modeResults[mode] = failInfo;
      out.processes[mode] = { started: false, stopped: true, startFailure: handle?.error || { reason: "UNKNOWN" } };
      addLimitationLocal(ctx, "06", `Isolated Gateway for mode ${mode} failed to start: ${handle?.error?.reason || "unknown"}`);
      continue;
    }

    out.processes[mode] = handle.publicEvidence;
    try {
      // Re-verify effective policy resolves identically on backend and isolated process has fresh policy.
      const resolveCheck = await ctx.backend.resolvePolicy(ctx.config.serverDomain);
      const browserLife = await runBrowserLifecycleOnIsolated(ctx, handle, {
        phase: "06",
        navigateUntilAllowed,
        createInstrumentedContext,
      });
      const modeChecks = {
        effectiveConfigHandshakeMatchesMode: handle.configHandshake?.clearanceEnabled === (mode === "enabled"),
        configHandshake: handle.configHandshake,
        policyResolvedForLabDomain: resolveCheck.ok && resolveCheck.organizationId === ctx.org?.id,
        enableJsChallengeResolved: resolveCheck.policy?.enableJsChallenge === true,
        challengeAllVisitorsResolved: resolveCheck.policy?.challengeAllVisitors === true ? false : true,
        browser: browserLife.evidence,
      };

      let probeDefs = [];
      if (mode === "enabled") {
        const t = browserLife.token;
        probeDefs = [
          {
            scenarioId: "P06-CLR-VALID-COOKIE",
            mode,
            method: "GET",
            path: "/api/products",
            headers: t ? { Cookie: `__falvex_clearance=${t}` } : {},
            expectedClass: "legitimate",
            expectedDecision: "ALLOW",
            assertionMode: "decision",
            blockedReason: t ? null : "NO_VALID_CLEARANCE_COOKIE_FROM_BROWSER",
            identityLabel: "clearance-on-valid-cookie",
          },
          {
            scenarioId: "P06-CLR-VALID-HEADER",
            mode,
            method: "GET",
            path: "/api/products",
            headers: t ? { "x-falvex-clearance": t } : {},
            expectedClass: "legitimate",
            expectedDecision: "ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: t ? null : "NO_VALID_CLEARANCE_TOKEN_FROM_BROWSER",
            identityLabel: "clearance-on-valid-header",
          },
          {
            scenarioId: "P06-CLR-TAMPERED",
            mode,
            method: "GET",
            path: "/api/products",
            headers: t ? { Cookie: `__falvex_clearance=${t.slice(0, -1)}${t.endsWith("A") ? "B" : "A"}` } : { Cookie: "__falvex_clearance=invalid-lab-token" },
            expectedClass: "legitimate",
            expectedDecision: "CHALLENGE_OR_ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: null,
            identityLabel: "clearance-on-tampered",
          },
        ];
      } else {
        const t = validTokenFromOn;
        probeDefs = [
          {
            scenarioId: "P06-CLR-OLD-TOKEN-COOKIE",
            mode,
            method: "GET",
            path: "/api/products",
            headers: t ? { Cookie: `__falvex_clearance=${t}` } : {},
            expectedClass: "legitimate",
            expectedDecision: "CHALLENGE_OR_ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: t ? null : "NO_PRIOR_ENABLED_TOKEN_FOR_REPLAY",
            blockedClassification: "configuration",
            identityLabel: "clearance-off-replay-cookie",
          },
          {
            scenarioId: "P06-CLR-OLD-TOKEN-HEADER",
            mode,
            method: "GET",
            path: "/api/products",
            headers: t ? { "x-falvex-clearance": t } : {},
            expectedClass: "legitimate",
            expectedDecision: "CHALLENGE_OR_ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: t ? null : "NO_PRIOR_ENABLED_TOKEN_FOR_REPLAY",
            blockedClassification: "configuration",
            identityLabel: "clearance-off-replay-header",
          },
          {
            scenarioId: "P06-CLR-INVALID-COOKIE",
            mode,
            method: "GET",
            path: "/api/products",
            headers: { Cookie: "__falvex_clearance=invalid-lab-token" },
            expectedClass: "legitimate",
            expectedDecision: "CHALLENGE_OR_ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: null,
            identityLabel: "clearance-off-invalid-cookie",
          },
          {
            scenarioId: "P06-CLR-FORGED-JSPASS",
            mode,
            method: "GET",
            path: "/api/products",
            headers: { Cookie: "falvex_jspass=invalid-lab-marker" },
            expectedClass: "legitimate",
            expectedDecision: "CHALLENGE_OR_ALLOW",
            assertionMode: "pipeline_processed",
            blockedReason: null,
            identityLabel: "clearance-off-forged-jspass",
          },
        ];
      }

      const probeRun = await runRawProbesOnIsolated(ctx, handle, probeDefs, { registerPlanned });
      const byScenario = (id) => probeRun.entries.find((e) => e.scenarioId === id) || null;

      if (mode === "enabled") {
        modeChecks.clearanceCookieIssued = browserLife.evidence.clearanceCookieIssued;
        modeChecks.validTokenFastPathObserved = byScenario("P06-CLR-VALID-COOKIE")?.scenarioStatus === "PASS";
        modeChecks.tamperedRejectedByFastPath = byScenario("P06-CLR-TAMPERED")?.scenarioStatus === "PASS";
        ctx.runtime.clearanceModeDetected = "enabled_verified_on_isolated_process";
        if (browserLife.token) {
          validTokenFromOn = browserLife.token; // memory only
          ctx.lastValidClearanceToken = browserLife.token; // stored only in gitignored private state file
          out.crossProcessTokenReplay.tokenDigestPrefix = digestPrefix(browserLife.token);
        }
      } else {
        modeChecks.noClearanceCookieIssued = browserLife.evidence.clearanceCookieIssued === false;
        modeChecks.browserFastPathCounterDeltaZero = browserLife.evidence.clearedFastPathDelta === 0 || browserLife.evidence.clearedFastPathDelta === null
          ? browserLife.evidence.clearedFastPathDelta === 0
          : false;
        const replayProbe = byScenario("P06-CLR-OLD-TOKEN-COOKIE");
        out.crossProcessTokenReplay.performed = replayProbe?.dispatched !== false;
        out.crossProcessTokenReplay.sameTokenUsedOnBothProcesses = Boolean(validTokenFromOn) && replayProbe?.scenarioStatus !== undefined && out.crossProcessTokenReplay.performed;
        out.crossProcessTokenReplay.onProcessTokenDigestPrefix = out.crossProcessTokenReplay.tokenDigestPrefix;
        out.crossProcessTokenReplay.replayProbeStatus = replayProbe?.scenarioStatus || null;
        out.crossProcessTokenReplay.replayFastPathDelta = probeRun.measurements["P06-CLR-OLD-TOKEN-COOKIE"]?.clearedFastPathDelta ?? null;
        modeChecks.oldTokenCookieNoBypass = replayProbe ? replayProbe.scenarioStatus === "PASS" : false;
        modeChecks.allDisabledProbesNoFastPath = probeRun.entries
          .filter((e) => e.dispatched !== false)
          .every((e) => probeRun.measurements[e.scenarioId]?.clearedFastPathDelta === 0);
      }

      // Evaluate mode status from checks + scenario statuses.
      const failures = [];
      const invalidOrBlocked = [];
      if (!modeChecks.effectiveConfigHandshakeMatchesMode) failures.push("EFFECTIVE_CONFIG_HANDSHAKE_MISMATCH");
      if (mode === "enabled") {
        if (!modeChecks.clearanceCookieIssued) {
          if (browserLife.evidence.nav?.ok === false) invalidOrBlocked.push("BROWSER_NAVIGATION_FAILED_BEFORE_CLEARANCE_TEST");
          else failures.push("CLEARANCE_COOKIE_NOT_ISSUED_ON_ENABLED_PROCESS");
        }
      } else {
        if (!modeChecks.noClearanceCookieIssued) failures.push("CLEARANCE_COOKIE_ISSUED_ON_DISABLED_PROCESS");
        if (modeChecks.browserFastPathCounterDeltaZero !== true) {
          if (browserLife.evidence.clearedFastPathDelta === null) invalidOrBlocked.push("CLEARED_COUNTER_UNAVAILABLE_ON_OFF_BROWSER");
          else failures.push("CLEARANCE_FAST_PATH_COUNTER_NONZERO_ON_DISABLED_BROWSER");
        }
      }
      for (const e of probeRun.entries) {
        if (e.scenarioStatus === "FAIL") failures.push(`SCENARIO_FAIL_${e.scenarioId}:${e.scenarioStatusReason}`);
        else if (["BLOCKED", "INVALID", "NOT_RUN"].includes(e.scenarioStatus)) {
          invalidOrBlocked.push(`SCENARIO_${e.scenarioStatus}_${e.scenarioId}`);
        }
      }

      let modeStatus = "PASS";
      if (failures.length) modeStatus = "FAIL";
      else if (invalidOrBlocked.length) {
        // If all probes blocked by missing dependency (e.g. no token) and nothing passed, BLOCKED; otherwise PARTIAL.
        const anyPass = probeRun.entries.some((e) => e.scenarioStatus === "PASS");
        modeStatus = !anyPass && invalidOrBlocked.length === probeRun.entries.length && invalidOrBlocked.every((s) => s.startsWith("SCENARIO_BLOCKED_")) ? "BLOCKED" : "PARTIAL";
      }

      const mOut = {
        status: modeStatus,
        summary:
          mode === "enabled"
            ? `Isolated Gateway CLEARANCE_ENABLED=true (verified ${handle.configHandshake?.clearanceEnabled}); cookieIssued=${modeChecks.clearanceCookieIssued}, validFastPath=${modeChecks.validTokenFastPathObserved}, tamperedNoFastPath=${modeChecks.tamperedRejectedByFastPath}.`
            : `Isolated Gateway CLEARANCE_ENABLED=false (verified ${handle.configHandshake?.clearanceEnabled}); noCookieIssued=${modeChecks.noClearanceCookieIssued}, oldTokenReplayNoBypass=${modeChecks.oldTokenCookieNoBypass}, allProbesFastPathDeltaZero=${modeChecks.allDisabledProbesNoFastPath}.`,
        checks: modeChecks,
        rawProbes: probeRun.entries.map((e) => ({
          scenarioId: e.scenarioId,
          requestId: e.requestId,
          scenarioStatus: e.scenarioStatus,
          reason: e.scenarioStatusReason,
          decision: e.decision,
          httpStatus: e.httpStatus,
          benchmarkMatched: e.benchmarkMatch?.matched === true,
          measurement: probeRun.measurements[e.scenarioId] || null,
        })),
        failures,
        unverifiedReasons: invalidOrBlocked,
        isolatedBenchmark: {
          available: probeRun.benchmarkRecordsAvailable,
          recordsCount: probeRun.benchmarkRecordCount,
          port: handle.port,
        },
      };
      out.modes[mode] = mOut;
      modeResults[mode] = mOut;
      ctx.artifacts.clearanceResults = out;
    } catch (err) {
      const mOut = {
        status: "FAIL",
        classification: "harness_defect",
        blockedReason: "CLEARANCE_MODE_EXECUTION_EXCEPTION",
        summary: String(err?.message || err).slice(0, 300),
      };
      out.modes[mode] = mOut;
      modeResults[mode] = mOut;
    } finally {
      await stopIsolatedGateway(handle);
      out.processes[mode] = handle.publicEvidence;
      out.modes[mode].isolatedProcessStopped = handle.stopped === true;
      ctx.artifacts.clearanceResults = out;
    }
  }

  ctx.runtime.clearanceIsolatedSummary = {
    enabled: modeResults.enabled?.status || "NOT_RUN",
    disabled: modeResults.disabled?.status || "NOT_RUN",
  };

  const statuses = modeResults ? [out.modes.enabled?.status, out.modes.disabled?.status] : [];
  const plannedStatuses = requested.map((m) => out.modes[m]?.status || "NOT_RUN");
  let overall = "PASS";
  let classification = null;
  let blockedReason = null;
  if (plannedStatuses.every((s) => s === "PASS")) {
    overall = "PASS";
  } else if (plannedStatuses.some((s) => s === "FAIL")) {
    overall = "FAIL";
    blockedReason = "CLEARANCE_MODE_ASSERTION_FAILED";
    classification = "product_defect";
  } else if (plannedStatuses.every((s) => s === "BLOCKED")) {
    overall = "BLOCKED";
    blockedReason = "ALL_REQUESTED_CLEARANCE_MODES_BLOCKED";
    classification = "infrastructure";
  } else {
    overall = "PARTIAL";
    blockedReason = "CLEARANCE_MODES_INCOMPLETE_OR_UNVERIFIED";
    classification = "missing_evidence";
  }
  out.status = overall;
  out.blockedReason = blockedReason;
  out.summary = `Isolated clearance processes: enabled=${out.modes.enabled?.status || "NOT_RUN"}, disabled=${out.modes.disabled?.status || "NOT_RUN"} (process statuses: ${statuses.join(",")}).`;
  void matchesExpectedDecision;

  return {
    status: overall,
    blockedReason,
    classification,
    summary: out.summary,
    details: {
      enabled: out.modes.enabled?.status,
      disabled: out.modes.disabled?.status,
      processes: Object.fromEntries(
        Object.entries(out.processes).map(([k, v]) => [
          k,
          v ? { port: v.port, started: v.started, stopped: v.stopped, handshakeVerified: v.configHandshakeVerified } : null,
        ]),
      ),
    },
  };
}

function addLimitationLocal(ctx, phase, message) {
  if (Array.isArray(ctx.limitations)) ctx.limitations.push({ phase, at: nowIso(), message });
}
