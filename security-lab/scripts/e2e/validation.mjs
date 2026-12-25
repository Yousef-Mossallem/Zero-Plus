// security-lab/scripts/e2e/validation.mjs
// ==================================================================
// Layer 0 — static validation (ZERO product traffic).
//
// Checks:
//   - Runner argument parsing (--profile, --validate-config, --layer, --help)
//   - Syntax (`node --check`) of all E2E modules and origin JS
//   - Side-effect-free module imports (runner.mjs is guarded by isDirectRun)
//   - Configuration resolution for every profile + negative cases (external
//     URLs, invalid profiles, over-budget requests, non-loopback domains)
//   - Scenario catalog invariants & profile definitions (uniqueness, level
//     counts, eligibility flags, expected controlled totals within bounds)
//   - Report artifact schema validator (exact status sets, confusion matrix
//     exclusions, zero-denominator N/A semantics, secret scanning)
//
// Nothing in this module sends HTTP requests or touches Redis/PostgreSQL.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createConfig, E2E_SCRIPTS_DIR, LAB_DIR, LAB_ROOT } from "./env.mjs";
import { E2E_PROFILES, PROFILE_NAMES, validateProfileDefinition } from "./profiles.mjs";
import { TRAFFIC_CLASS_SET } from "./helpers.mjs";
import {
  OVERALL_STATUS_SET,
  PHASE_STATUS_SET,
  SCENARIO_STATUS_SET,
  FAILURE_CLASSIFICATION_SET,
} from "./statuses.mjs";
import {
  buildBaselineScenarios,
  buildIdentityBanScenarios,
  buildIpBanScenarios,
  buildOriginValidationScenarios,
  buildPolicyScenarios,
  buildRateLimitScenarios,
} from "./matrix.mjs";

export const LAYER_NAMES = Object.freeze(["0", "1", "2", "all", "e2e"]);

/**
 * Pure CLI argument parser for the authoritative runner.
 * Supported flags:
 *   --profile <smoke|standard|comprehensive>  or  --profile=<name>
 *   --validate-config   (Layer 0 static validation only; no product traffic)
 *   --layer <0|1|2|all|e2e>   or  --layer=<...>
 *   --help
 */
export function parseRunnerArgs(argv = []) {
  const out = {
    ok: true,
    errors: [],
    profile: null,
    validateConfig: false,
    layer: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--validate-config") {
      out.validateConfig = true;
    } else if (arg === "--profile") {
      const val = argv[i + 1];
      if (!val || String(val).startsWith("--")) {
        out.errors.push("--profile requires a value (smoke|standard|comprehensive)");
      } else {
        out.profile = String(val).trim().toLowerCase();
        i += 1;
      }
    } else if (arg.startsWith("--profile=")) {
      out.profile = arg.slice("--profile=".length).trim().toLowerCase();
    } else if (arg === "--layer") {
      const val = argv[i + 1];
      if (!val || String(val).startsWith("--")) {
        out.errors.push("--layer requires a value (0|1|2|all|e2e)");
      } else {
        out.layer = String(val).trim().toLowerCase();
        i += 1;
      }
    } else if (arg.startsWith("--layer=")) {
      out.layer = arg.slice("--layer=".length).trim().toLowerCase();
    } else {
      out.errors.push(`Unknown argument "${arg}" (supported: --profile, --validate-config, --layer, --help)`);
    }
  }
  if (out.profile !== null && !PROFILE_NAMES.includes(out.profile)) {
    out.errors.push(`Invalid --profile "${out.profile}" (expected ${PROFILE_NAMES.join("|")})`);
  }
  if (out.layer !== null && !LAYER_NAMES.includes(out.layer)) {
    out.errors.push(`Invalid --layer "${out.layer}" (expected ${LAYER_NAMES.join("|")})`);
  }
  out.ok = out.errors.length === 0;
  return out;
}

const SYNTAX_CHECK_FILES = [
  "security-lab/scripts/e2e/runner.mjs",
  "security-lab/scripts/e2e/env.mjs",
  "security-lab/scripts/e2e/helpers.mjs",
  "security-lab/scripts/e2e/matrix.mjs",
  "security-lab/scripts/e2e/profiles.mjs",
  "security-lab/scripts/e2e/statuses.mjs",
  "security-lab/scripts/e2e/validation.mjs",
  "security-lab/scripts/e2e/report.mjs",
  "security-lab/scripts/e2e/clearance-processes.mjs",
  "security-lab/scripts/e2e/layers.mjs",
  "security-lab/scripts/bootstrap-final-e2e.mjs",
  "security-lab/origin/server.js",
  "security-lab/origin/public/app.js",
];

const IMPORT_MODULES = [
  "./profiles.mjs",
  "./statuses.mjs",
  "./env.mjs",
  "./matrix.mjs",
  "./helpers.mjs",
  "./report.mjs",
  "./validation.mjs",
  "./runner.mjs",
];

const ENFORCEMENT_MECHANISMS = new Set(["rate_limit", "ip_network_protection", "ip_ban", "identity_ban", "challenge_fail_counter"]);

export function scanForSecrets(serialized) {
  const findings = [];
  const patterns = [
    { name: "JWT token literal", re: /eyJhbGciOi[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
    { name: "DATABASE_URL with credentials", re: /postgres(?:ql)?:\/\/[^:\s"']+:[^@\s"']+@/i },
    { name: "Redis URL with password", re: /redis:\/\/:[^@\s"']+@/i },
    { name: "Bearer credential", re: /"authorization"\s*:\s*"Bearer\s+[^"]+"/i },
    { name: "raw device/session cookie value", re: /"(__Host-falvex_did|__Host-falvex_sid)"\s*:\s*"([A-Za-z0-9_-]{43})"/ },
    { name: "sensitive field populated", re: /"(?:jwtToken|ownerToken|gatewayKey|aiAdminKey|aiInternalToken|clearanceToken)"\s*:\s*"(?!\[REDACTED\])[^"]{4,}"/ },
  ];
  for (const p of patterns) {
    const m = serialized.match(p.re);
    if (m) findings.push({ pattern: p.name, samplePrefix: m[0].slice(0, 24) + "…" });
  }
  return findings;
}

/**
 * Validate an in-memory report artifacts map (as produced by report.mjs).
 * Also usable with a run directory via validateReportDirectory().
 */
export function validateReportArtifacts(artifacts, { fromDirectory = false, readFile = null } = {}) {
  const errors = [];
  const read = (name) => {
    if (fromDirectory) {
      const p = path.join(artifacts, name);
      if (!fs.existsSync(p)) return null;
      const raw = fs.readFileSync(p, "utf8");
      return { raw, parsed: name.endsWith(".json") ? safeJsonParse(raw) : null };
    }
    if (!(name in (artifacts || {}))) return null;
    const v = artifacts[name];
    if (typeof v === "string") return { raw: v, parsed: name.endsWith(".json") ? safeJsonParse(v) : null };
    return { raw: JSON.stringify(v, null, 2), parsed: v };
  };
  void readFile;

  const requiredJson = [
    "summary.json",
    "phases.json",
    "metrics.json",
    "environment-summary.json",
    "organization-server.json",
  ];
  for (const name of requiredJson) {
    const item = read(name);
    if (!item) {
      errors.push(`Missing required artifact: ${name}`);
      continue;
    }
    if (!item.parsed || typeof item.parsed !== "object") {
      errors.push(`Invalid or empty JSON artifact: ${name}`);
    }
  }
  for (const name of ["metrics.csv", "issues.md", "report.md", "request-ledger.jsonl"]) {
    const item = read(name);
    if (!item) {
      errors.push(`Missing required artifact: ${name}`);
    } else if (!String(item.raw || "").trim()) {
      // request-ledger.jsonl may legitimately be non-empty with header line only;
      // runner always writes at least the meta line so every file is non-empty.
      errors.push(`Empty required artifact: ${name}`);
    }
  }

  const summary = read("summary.json")?.parsed;
  if (summary) {
    if (!OVERALL_STATUS_SET.has(summary.overallStatus)) {
      errors.push(`summary.json overallStatus "${summary.overallStatus}" not in PASS|PARTIAL|FAIL|BLOCKED`);
    }
    if (summary.profile && !PROFILE_NAMES.includes(summary.profile)) {
      errors.push(`summary.json profile "${summary.profile}" invalid`);
    }
    if (summary.scenarioStatuses) {
      for (const key of Object.keys(summary.scenarioStatuses)) {
        if (!SCENARIO_STATUS_SET.has(key)) errors.push(`summary.json scenarioStatuses contains non-scenario status "${key}"`);
      }
      if ("PARTIAL" in summary.scenarioStatuses || "NOT_EVALUATED" in summary.scenarioStatuses || "SETUP_FAILURE" in summary.scenarioStatuses) {
        errors.push("summary.json scenarioStatuses uses non-scenario status labels (PARTIAL/NOT_EVALUATED/SETUP_FAILURE forbidden)");
      }
    }
  }

  const phasesDoc = read("phases.json")?.parsed;
  if (phasesDoc) {
    const list = Array.isArray(phasesDoc.phases) ? phasesDoc.phases : Array.isArray(phasesDoc) ? phasesDoc : null;
    if (!list) errors.push("phases.json must contain a phases array");
    else {
      for (const p of list) {
        if (!PHASE_STATUS_SET.has(p.status)) errors.push(`phases.json phase ${p.phase} invalid status "${p.status}"`);
      }
    }
  }

  const metrics = read("metrics.json")?.parsed;
  if (metrics) {
    const validateCm = (label, block) => {
      if (!block) return;
      for (const k of ["TP", "FN", "TN", "FP"]) {
        if (!Number.isInteger(block[k]) || block[k] < 0) errors.push(`${label}.${k} must be a non-negative integer`);
      }
      for (const k of ["accuracy", "precision", "recall", "f1", "falsePositiveRate", "falseNegativeRate", "legitimatePassRate"]) {
        if (!(block[k] === null || (typeof block[k] === "number" && Number.isFinite(block[k])))) {
          errors.push(`${label}.${k} must be a number or null (N/A)`);
        }
      }
    };
    if (metrics.detection?.confusionMatrix) {
      validateCm("detection.confusionMatrix", metrics.detection.confusionMatrix);
      const rows = metrics.detection.rows || [];
      for (const r of rows) {
        if (ENFORCEMENT_MECHANISMS.has(r.intendedMechanism) || r.enforcementType) {
          errors.push(`Confusion matrix row ${r.requestId} includes enforcement mechanism ${r.intendedMechanism || r.enforcementType}`);
        }
        if (r.scenarioStatus === "INVALID" || r.scenarioStatus === "NOT_RUN" || r.scenarioStatus === "BLOCKED" || r.scenarioStatus === "SKIPPED") {
          errors.push(`Confusion matrix row ${r.requestId} includes non-measurement scenarioStatus ${r.scenarioStatus}`);
        }
      }
    } else {
      errors.push("metrics.json missing detection.confusionMatrix");
    }
    for (const [label, block] of Object.entries(metrics.detection?.perPhase || {})) {
      validateCm(`detection.perPhase.${label}`, block.metrics || block);
    }
  }

  // Secret scan across all textual artifacts (excluding intentional policy field names).
  const scanNames = [...requiredJson, "metrics.csv", "issues.md", "report.md", "request-ledger.jsonl", "request-accounting.json"];
  for (const name of scanNames) {
    const item = read(name);
    if (item && item.raw) {
      const hits = scanForSecrets(item.raw);
      if (hits.length) errors.push(`Secret pattern found in ${name}: ${hits.map((h) => h.pattern).join(", ")}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function safeJsonParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function validateReportDirectory(runDir) {
  return validateReportArtifacts(runDir, { fromDirectory: true });
}

function validateCsvShape(csvText) {
  const lines = String(csvText || "").trim().split(/\r?\n/);
  if (!lines.length || !lines[0]) return ["metrics.csv is empty"];
  const headerCols = lines[0].split(",").length;
  for (let i = 1; i < lines.length; i += 1) {
    // Parse respecting quoted CSV fields.
    const cols = [];
    let cur = "";
    let inQ = false;
    for (let j = 0; j < lines[i].length; j += 1) {
      const ch = lines[i][j];
      if (inQ) {
        if (ch === '"' && lines[i][j + 1] === '"') {
          cur += '"';
          j += 1;
        } else if (ch === '"') {
          inQ = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQ = true;
      } else if (ch === ",") {
        cols.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cols.push(cur);
    if (cols.length !== headerCols) return [`metrics.csv row ${i + 1} has ${cols.length} columns, expected ${headerCols}`];
    for (const v of cols) {
      if (/null|NaN|undefined/.test(v)) return [`metrics.csv row ${i + 1} contains raw ${v} (zero-denominator/missing must be N/A or UNAVAILABLE)`];
    }
  }
  return [];
}

/**
 * Run the complete Layer 0 static validation. Performs ZERO network calls
 * and never writes to the database, Redis, or product state.
 */
export async function runLayer0Validation({ argv = [], processEnv = process.env } = {}) {
  const startedAt = new Date().toISOString();
  const checks = [];
  const add = (id, ok, detail = null, extra = {}) => checks.push({ id, status: ok ? "PASS" : "FAIL", detail, ...extra });

  // 1. Runner argument parser unit checks.
  {
    const p1 = parseRunnerArgs(["--profile", "smoke", "--validate-config"]);
    const p2 = parseRunnerArgs(["--profile=comprehensive"]);
    const p3 = parseRunnerArgs(["--profile", "bogus"]);
    const p4 = parseRunnerArgs([]);
    const ok = p1.ok && p1.profile === "smoke" && p1.validateConfig && p2.ok && p2.profile === "comprehensive" && !p3.ok && p4.ok && p4.profile === null;
    add("args.parser", ok, ok ? "CLI argument parser unit cases passed" : { p1, p2, p3, p4 });
    const parsedRun = parseRunnerArgs(argv);
    add("args.invocation", parsedRun.ok, parsedRun.ok ? "Invocation arguments valid" : parsedRun.errors);
  }

  // 2. Syntax checks (local node --check; zero execution of product code).
  {
    const failures = [];
    for (const rel of SYNTAX_CHECK_FILES) {
      const abs = path.join(LAB_ROOT, rel);
      if (!fs.existsSync(abs)) {
        failures.push({ file: rel, error: "FILE_MISSING" });
        continue;
      }
      try {
        execFileSync(process.execPath, ["--check", abs], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
      } catch (err) {
        failures.push({ file: rel, error: String(err.stderr || err.message || err).slice(0, 400) });
      }
    }
    add("syntax.modules", failures.length === 0, failures.length ? failures : `Checked ${SYNTAX_CHECK_FILES.length} modules with node --check`);
  }

  // 3. Dynamic imports (side-effect-free modules).
  {
    const importFailures = [];
    for (const spec of IMPORT_MODULES) {
      try {
        const mod = await import(spec);
        if (!mod || typeof mod !== "object") importFailures.push({ spec, error: "EMPTY_MODULE" });
      } catch (err) {
        importFailures.push({ spec, error: String(err?.message || err).slice(0, 400) });
      }
    }
    add("imports.modules", importFailures.length === 0, importFailures.length ? importFailures : `Imported ${IMPORT_MODULES.length} E2E modules without side effects`);
  }

  // 4. Profile definitions & budget invariants.
  {
    const baseFull = buildBaselineScenarios("04");
    const levelCounts = {
      legitimate: baseFull.filter((s) => s.level === "legitimate").length,
      level1: baseFull.filter((s) => s.level === "level1").length,
      level2: baseFull.filter((s) => s.level === "level2").length,
      level3: baseFull.filter((s) => s.level === "level3").length,
    };
    const catalogCaps = {
      ...levelCounts,
      identityRawKeys: 10,
      originScenarios: buildOriginValidationScenarios("09").length,
    };
    const errs = [];
    if (baseFull.length !== 47 || levelCounts.legitimate !== 17 || levelCounts.level1 !== 10 || levelCounts.level2 !== 10 || levelCounts.level3 !== 10) {
      errs.push(`Baseline catalog shape mismatch: total=${baseFull.length}, levels=${JSON.stringify(levelCounts)}`);
    }
    for (const name of PROFILE_NAMES) {
      const p = E2E_PROFILES[name];
      for (const e of validateProfileDefinition(p, { catalogCaps })) errs.push(`${name}: ${e}`);
    }
    add("profiles.definitions", errs.length === 0, errs.length ? errs : "All 3 profiles valid and within budget ranges");
  }

  // 5. Configuration resolution for each profile + negative cases.
  {
    const cfgErrors = [];
    const resolved = {};
    for (const name of PROFILE_NAMES) {
      // Strip any ambient overrides that would mask profile defaults.
      const cleanEnv = { ...processEnv };
      for (const k of Object.keys(cleanEnv)) if (k.startsWith("E2E_")) delete cleanEnv[k];
      const { config, secrets, validation } = createConfig({ processEnv: cleanEnv, profile: name });
      resolved[name] = {
        profile: config.profile,
        requestBudget: config.requestBudget,
        maxControlledRequests: config.profileRequestRange?.max,
        minControlledRequests: config.profileRequestRange?.min,
        expectedControlledRequests: config.expectedControlledRequests,
        expectedControlledByPart: config.expectedControlledByPart,
        phases: config.phases,
        orgIsolationCheck: config.orgIsolationCheck,
        clearanceModes: config.clearanceModes,
      };
      if (!validation.ok) cfgErrors.push(`${name}: config validation failed: ${validation.errors.join("; ")}`);
      if (config.requestBudget > config.profileRequestRange.max) cfgErrors.push(`${name}: budget exceeds max`);
      if (config.expectedControlledRequests < config.profileRequestRange.min || config.expectedControlledRequests > config.profileRequestRange.max) {
        cfgErrors.push(`${name}: expected controlled requests ${config.expectedControlledRequests} outside [${config.profileRequestRange.min}, ${config.profileRequestRange.max}]`);
      }
      // Secret separation check: config must not serialize secret values.
      const cfgText = JSON.stringify(config);
      for (const s of [secrets.gatewayKey, secrets.aiAdminKey, secrets.databaseUrl, secrets.aiInternalToken]) {
        if (s && s.length >= 6 && cfgText.includes(s)) cfgErrors.push(`${name}: secret leaked into serializable config`);
      }
    }
    // Negative env cases.
    const cleanBase = { ...processEnv };
    for (const k of Object.keys(cleanBase)) if (k.startsWith("E2E_")) delete cleanBase[k];
    const badUrl = createConfig({ processEnv: { ...cleanBase, E2E_NGINX_URL: "https://example.com" }, profile: "smoke" });
    if (badUrl.validation.ok || !badUrl.validation.errors.some((e) => e.includes("external targets are forbidden"))) {
      cfgErrors.push("Negative case failed: external E2E_NGINX_URL was not rejected");
    }
    const badProfile = createConfig({ processEnv: cleanBase, profile: "not-a-profile" });
    if (badProfile.validation.ok) cfgErrors.push("Negative case failed: unknown profile was not rejected");
    const badBudget = createConfig({ processEnv: { ...cleanBase, E2E_REQUEST_BUDGET: "999" }, profile: "smoke" });
    if (badBudget.validation.ok) cfgErrors.push("Negative case failed: smoke budget > 40 was not rejected");
    const badReuse = createConfig({ processEnv: { ...cleanBase, E2E_TENANT_MODE: "reuse" }, profile: "smoke" });
    if (badReuse.validation.ok) cfgErrors.push("Negative case failed: reuse without E2E_ORG_ID was not rejected");
    add("config.profiles_and_safety", cfgErrors.length === 0, cfgErrors.length ? cfgErrors : { resolved }, { resolved });
  }

  // 6. Catalog invariants & cross-profile unique scenario IDs.
  {
    const errs = [];
    const allCatalog = [
      ...buildBaselineScenarios("04"),
      ...buildBaselineScenarios("05"),
      ...buildPolicyScenarios("08", "strict"),
      ...buildPolicyScenarios("08", "permissive"),
      ...buildRateLimitScenarios("08", { count: 16, hardLimit: 10 }),
      ...buildIpBanScenarios("08", { count: 28, hardLimit: 14 }),
      ...buildOriginValidationScenarios("09"),
      ...buildIdentityBanScenarios("07"),
    ];
    for (const sc of allCatalog) {
      if (!sc.scenarioId || typeof sc.scenarioId !== "string") errs.push("Scenario missing scenarioId");
      if (sc.scenarioId && sc.scenarioId.length > 80) errs.push(`scenarioId too long (>80): ${sc.scenarioId}`);
      if (sc.enforcementType || ["rate_limit", "ip_network_protection", "challenge_fail_counter", "identity_reputation"].includes(sc.intendedMechanism)) {
        if (sc.eligibleForAccuracy !== false) errs.push(`Enforcement scenario eligibleForAccuracy must be false: ${sc.scenarioId}`);
      }
    }
    // Duplicate check within phase scope (P04 vs P05 share suffix intentionally).
    const byPhase = new Map();
    for (const sc of allCatalog) {
      const key = `${sc.phase}::${sc.scenarioId}`;
      if (byPhase.has(key)) errs.push(`Duplicate scenarioId within phase: ${key}`);
      byPhase.set(key, true);
    }
    // Rate limit / IP-ban boundary invariants for each profile.
    const rlProfiles = { smoke: [4, 2], standard: [10, 6], comprehensive: [16, 10] };
    for (const [name, [count, hard]] of Object.entries(rlProfiles)) {
      const rl = buildRateLimitScenarios("08", { count, hardLimit: hard });
      if (rl.length !== count) errs.push(`${name} rate limit count ${rl.length} != ${count}`);
      rl.forEach((s, i) => {
        const within = i < hard;
        if (s.expectedDecision !== (within ? "ALLOW" : "RATE_LIMIT")) errs.push(`${s.scenarioId} unexpected expectedDecision`);
      });
    }
    const idb = buildIdentityBanScenarios("07");
    if (idb.length !== 4 || idb.some((s) => s.eligibleForAccuracy !== false)) errs.push("Identity ban catalog invariants failed");
    add("matrix.catalog_invariants", errs.length === 0, errs.length ? errs.slice(0, 25) : "Catalog uniqueness, eligibility and boundary invariants passed");
  }

  // 7. Status state machine & decision matcher self-checks (pure functions).
  {
    const errs = [];
    const { evaluateScenarioEntry, matchesExpectedDecision } = await import("./statuses.mjs");
    const base = {
      trafficClass: "controlled",
      dispatched: true,
      benchmarkMatch: { matched: true, record: {} },
      decision: "ALLOW",
      expectedDecision: "ALLOW",
      expectedAiInvocation: "any",
      assertionMode: "decision",
      httpStatus: 200,
    };
    if (evaluateScenarioEntry(base).status !== "PASS") errs.push("Matched ALLOW/ALLOW must be PASS");
    if (evaluateScenarioEntry({ ...base, expectedDecision: "BLOCK" }).status !== "FAIL") errs.push("Matched ALLOW/BLOCK must be FAIL");
    if (evaluateScenarioEntry({ ...base, benchmarkMatch: { matched: false }, httpStatus: 403 }).status !== "INVALID") {
      errs.push("Unmatched HTTP 403 must be INVALID (never inferred as BLOCK)");
    }
    if (evaluateScenarioEntry({ ...base, httpStatus: 429, decision: null, benchmarkMatch: { matched: false } }).status !== "INVALID") {
      errs.push("Unmatched HTTP 429 must be INVALID");
    }
    if (evaluateScenarioEntry({ ...base, expectedAiInvocation: "not_invoked", aiInvoked: true }).status !== "FAIL") {
      errs.push("AI invocation expectation mismatch must FAIL");
    }
    if (!matchesExpectedDecision("BLOCK", "MITIGATE") || !matchesExpectedDecision("CHALLENGE", "CHALLENGE_OR_ALLOW") || matchesExpectedDecision("MONITOR", "ALLOW")) {
      errs.push("Decision matcher semantics broken");
    }
    add("statuses.state_machine", errs.length === 0, errs.length ? errs : "Scenario status state machine self-checks passed");
  }

  // 8. Traffic class taxonomy check (exact 7 categories).
  {
    const { classifyAuxTrafficClass } = await import("./helpers.mjs");
    const samples = [
      { trafficClass: "controlled" },
      { kind: "browser_nav", path: "/" },
      { kind: "browser_aux", resourceType: "script", path: "/app.js" },
      { path: "/_falvex/behavior/submit" },
      { path: "/health" },
      { kind: "service_internal", path: "/internal/benchmark/records" },
      { kind: "mystery", path: "/weird" },
    ].map((s) => classifyAuxTrafficClass(s));
    const bad = samples.filter((c) => !TRAFFIC_CLASS_SET.has(c));
    add("ledger.traffic_classes", bad.length === 0, bad.length ? { samples, bad } : { samples });
  }

  // 9. Report builder self-test on a synthetic in-memory context (no disk/network).
  {
    try {
      const { buildReportArtifacts } = await import("./report.mjs");
      const fakeEntries = [
        {
          requestId: "test-1", runId: "selftest", phase: "04", scenarioId: "P04-L01", kind: "scenario", trafficClass: "controlled",
          eligibleForAccuracy: true, scenarioStatus: "PASS", benchmarkMatch: { matched: true, matchMethod: "correlationId", record: { gatewayTotalMs: 12, decision: "ALLOW" } },
          decision: "ALLOW", expectedDecision: "ALLOW", expectedClass: "legitimate", intendedMechanism: "none", enforcementType: null,
          clientMs: 20, httpStatus: 200, aiInvoked: false, aiStatus: null, networkError: null,
        },
        {
          requestId: "test-2", runId: "selftest", phase: "08", scenarioId: "P08-RL-03", kind: "scenario", trafficClass: "controlled",
          eligibleForAccuracy: false, scenarioStatus: "PASS", benchmarkMatch: { matched: true, matchMethod: "correlationId", record: { gatewayTotalMs: 5, decision: "RATE_LIMIT" } },
          decision: "RATE_LIMIT", expectedDecision: "RATE_LIMIT", expectedClass: "malicious", intendedMechanism: "rate_limit", enforcementType: "rate_limit",
          clientMs: 8, httpStatus: 429, aiInvoked: false, aiStatus: null, networkError: null,
        },
      ];
      const fakeCtx = {
        config: {
          runId: "selftest", profile: "smoke", tenantMode: "create", serverDomain: "falvex-lab.test",
          backendUrl: "http://127.0.0.1:4000", gatewayUrl: "http://127.0.0.1:3000", aiUrl: "http://127.0.0.1:8001",
          nginxUrl: "https://127.0.0.1", originUrl: "http://127.0.0.1:5055", publicBaseUrl: "https://falvex-lab.test",
          aiProfile: "medium", clearanceModes: ["enabled", "disabled"], behaviorMode: "shadow",
          policyPropagationTimeoutMs: 30000, gatewayPolicyCacheTtlMs: 10000, requestBudget: 40, phases: ["04"],
          gatewayFileClearanceEnabled: true,
          stateFile: "config/.lab-state.json", resultsDir: "results", runDir: "results/selftest",
          retainState: false, retainResults: true, cleanupTestState: false, cleanupCreatedTenant: false,
          dbEvidence: true, orgIsolationCheck: false,
        },
        validation: { ok: true, errors: [], warnings: [] },
        ledger: {
          all: () => fakeEntries,
          controlledEntries: () => fakeEntries.filter((e) => e.trafficClass === "controlled"),
          maxBudget: 40, budgetUsed: 2, budgetByPhase: { "04": 1, "08": 1 }, budgetExhausted: false,
        },
        phases: { "04": { status: "PASS" }, "08": { status: "PASS" } },
        phaseOrder: ["04"],
        plannedScenarios: [],
        startedAt: nowIsoString(), finishedAt: nowIsoString(), overallStatus: "PARTIAL", overallStatusReason: "self-test",
        errors: [], limitations: [], artifacts: {}, runtime: {},
      };
      const { artifacts } = buildReportArtifacts(fakeCtx);
      const schemaRes = validateReportArtifacts(artifacts);
      const csvErrs = validateCsvShape(typeof artifacts["metrics.csv"] === "string" ? artifacts["metrics.csv"] : artifacts["metrics.csv"]?.raw || "");
      // Fix csv read for in-memory artifacts:
      const csvText = typeof artifacts["metrics.csv"] === "string" ? artifacts["metrics.csv"] : "";
      const csvRealErrs = validateCsvShape(csvText);
      void csvErrs;
      const combined = [...schemaRes.errors, ...csvRealErrs];
      // Confirm rate-limit entry is NOT in TP/FP confusion matrix.
      const cm = artifacts["metrics.json"]?.detection?.confusionMatrix;
      if (!cm || cm.TP + cm.FN + cm.TN + cm.FP !== 1) combined.push(`Expected confusion matrix total 1 (baseline only), got ${JSON.stringify(cm)}`);
      add("report.schema_and_metrics_selftest", combined.length === 0, combined.length ? combined : "Report artifacts schema, CSV and confusion matrix exclusion self-test passed");
    } catch (err) {
      add("report.schema_and_metrics_selftest", false, String(err?.stack || err).slice(0, 600));
    }
  }

  const failed = checks.filter((c) => c.status === "FAIL");
  const result = {
    layer: 0,
    name: "Layer 0 — Static validation (zero product traffic)",
    status: failed.length === 0 ? "PASS" : "FAIL",
    startedAt,
    finishedAt: new Date().toISOString(),
    productTrafficSent: false,
    checks,
    summary: `${checks.length - failed.length}/${checks.length} static checks passed`,
  };
  return result;
}

function nowIsoString() {
  return new Date().toISOString();
}

export function runnerHelpText() {
  return [
    "FALVEX authoritative full-system E2E runner",
    "",
    "Usage: node scripts/e2e/runner.mjs [--profile smoke|standard|comprehensive] [--validate-config] [--layer 0|1|2|all|e2e]",
    "",
    "Profiles (same scenario definitions/assertions; only coverage depth/quantity differs):",
    "  smoke          30-40 controlled benchmark requests (expected 37; budget 40)",
    "  standard       100-140 controlled benchmark requests (expected 114; budget 140) — DEFAULT",
    "  comprehensive  180-240 controlled benchmark requests (expected 200; budget 240)",
    "",
    "Modes:",
    "  (default)          Full Layer 3 real E2E through Nginx -> Gateway -> Backend/AI/Origin (+ isolated Clearance Gateways).",
    "  --validate-config  Run Layer 0 static validation only (zero product traffic; exit 0 pass, 2 fail).",
    "  --layer 0          Same as --validate-config.",
    "  --layer 1          Run targeted permanent component tests (Gateway vitest, Backend node:test, AI pytest).",
    "  --layer 2          Run component integration checks (requires local services running).",
    "  --layer all        Run Layer 0 + Layer 1 + Layer 2; Layer 1/2 reports are written under security-lab/results/layer{1,2}-<runId>/.",
    "  --layer e2e        Run Layer 3 real E2E explicitly.",
    "",
    "Environment configuration is documented in security-lab/.env.example.",
    "Never invokes reset-lab-environment.mjs; never stops Nginx/Redis/user processes.",
  ].join("\n");
}

void E2E_SCRIPTS_DIR;
void LAB_DIR;
void fileURLToPath;
