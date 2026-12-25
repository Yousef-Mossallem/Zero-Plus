// security-lab/scripts/e2e/env.mjs
// ==================================================================
// Environment-driven configuration for the Zero Plus full-system E2E lab.
//
// Resolution order:
//   1. security-lab/.env (optional, gitignored)
//   2. process environment (wins over the file)
//   3. service env files (backend/.env, gateway/.env, ai-service/.env)
//      are read only to resolve internal service secrets/URLs.
//
// Secrets never leave this module in serializable config: `createConfig()`
// returns `{ config, secrets, validation }` where `config` is safe to log
// and `secrets` must never be written to results or stdout.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { estimateControlledRequests, getProfile, parseProfileName } from "./profiles.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const LAB_ROOT = path.resolve(__dirname, "../../..");
export const LAB_DIR = path.join(LAB_ROOT, "security-lab");
export const E2E_SCRIPTS_DIR = __dirname;
export const LAB_CONFIG_DIR = path.join(LAB_DIR, "config");
export const DEFAULT_STATE_FILE = path.join(LAB_CONFIG_DIR, ".e2e-state.json");
export const DEFAULT_RESULTS_DIR = path.join(LAB_DIR, "results");

export const KNOWN_PHASES = ["00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10"];

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Minimal, side-effect free .env parser (KEY=VALUE, optional quotes). */
export function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    let key = trimmed.slice(0, eq).trim();
    if (key.startsWith("export ")) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadLabEnv(processEnv = process.env) {
  const fileEnv = parseEnvFile(path.join(LAB_DIR, ".env"));
  const merged = { ...fileEnv };
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export function loadServiceEnvs() {
  return {
    backend: parseEnvFile(path.join(LAB_ROOT, "backend/.env")),
    gateway: parseEnvFile(path.join(LAB_ROOT, "gateway/.env")),
    ai: parseEnvFile(path.join(LAB_ROOT, "ai-service/.env")),
  };
}

function trimUrl(value, fallback) {
  const raw = String(value ?? "").trim() || fallback;
  return raw.replace(/\/+$/, "");
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return null;
  return n;
}

function parseBool(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return null;
}

export function parseClearanceModes(raw) {
  const v = String(raw ?? "both").trim().toLowerCase();
  if (v === "both") return ["enabled", "disabled"];
  if (v === "enabled" || v === "disabled") return [v];
  return null;
}

export function parseBehaviorMode(raw) {
  const v = String(raw ?? "shadow").trim().toLowerCase();
  if (["disabled", "shadow", "active", "both"].includes(v)) return v;
  return null;
}

export function generateRunId(now = new Date()) {
  const stamp = now
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  const suffix = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${suffix}`;
}

function isLocalUrl(url) {
  return LOCAL_HOSTNAMES.has(url.hostname.toLowerCase());
}

function isValidLabDomain(domain) {
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(domain)) return false;
  if (domain.length > 253) return false;
  if (domain === "localhost") return true;
  return (
    domain.endsWith(".test") ||
    domain.endsWith(".localhost") ||
    domain.endsWith(".invalid")
  );
}

function uuidLike(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Resolve and validate the complete lab configuration.
 * Returns { config, secrets, validation }.
 */
export function createConfig({ processEnv = process.env, profile: profileOverride = null } = {}) {
  const env = loadLabEnv(processEnv);
  const serviceEnv = loadServiceEnvs();
  const errors = [];
  const warnings = [];

  const profileRaw = profileOverride || env.E2E_PROFILE || "standard";
  const profileName = parseProfileName(profileRaw);
  const profile = profileName ? getProfile(profileName) : null;
  if (!profile) errors.push(`E2E_PROFILE must be smoke|standard|comprehensive (got "${profileRaw}").`);

  const runIdRaw = String(env.E2E_RUN_ID ?? "").trim();
  const runId = runIdRaw || generateRunId();
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(runId)) {
    errors.push("E2E_RUN_ID must match /^[A-Za-z0-9._-]{1,80}$/ (used as results directory name).");
  }

  const tenantModeRaw = String(env.E2E_TENANT_MODE ?? "create").trim().toLowerCase();
  const tenantMode = tenantModeRaw === "reuse" || tenantModeRaw === "create" ? tenantModeRaw : null;
  if (!tenantMode) errors.push(`E2E_TENANT_MODE must be "create" or "reuse" (got "${tenantModeRaw}").`);

  const orgId = String(env.E2E_ORG_ID ?? "").trim() || null;
  const serverId = String(env.E2E_SERVER_ID ?? "").trim() || null;
  const serverDomain = (String(env.E2E_SERVER_DOMAIN ?? "zero-plus-lab.test").trim() || "zero-plus-lab.test").toLowerCase();

  if (tenantMode === "reuse" && !orgId) {
    errors.push("E2E_TENANT_MODE=reuse requires E2E_ORG_ID (the organization will never be guessed).");
  }
  if (orgId && !uuidLike(orgId)) {
    errors.push("E2E_ORG_ID must be a UUID.");
  }
  if (serverId && !uuidLike(serverId)) {
    errors.push("E2E_SERVER_ID must be a UUID.");
  }
  if (tenantMode === "create" && orgId) {
    errors.push("E2E_ORG_ID is only valid with E2E_TENANT_MODE=reuse; create mode always provisions a fresh organization.");
  }
  if (!isValidLabDomain(serverDomain)) {
    errors.push("E2E_SERVER_DOMAIN must be a local lab domain (.test/.localhost/.invalid or localhost).");
  }

  const backendUrl = trimUrl(env.E2E_BACKEND_URL, "http://127.0.0.1:4000");
  const gatewayUrl = trimUrl(env.E2E_GATEWAY_URL, "http://127.0.0.1:3000");
  const aiUrl = trimUrl(env.E2E_AI_URL, "http://127.0.0.1:8001");
  const nginxUrl = trimUrl(env.E2E_NGINX_URL, "https://127.0.0.1");
  const originUrl = trimUrl(env.E2E_ORIGIN_URL, "http://127.0.0.1:5055");

  const endpointEntries = [
    ["E2E_BACKEND_URL", backendUrl],
    ["E2E_GATEWAY_URL", gatewayUrl],
    ["E2E_AI_URL", aiUrl],
    ["E2E_NGINX_URL", nginxUrl],
    ["E2E_ORIGIN_URL", originUrl],
  ];
  for (const [name, value] of endpointEntries) {
    try {
      const u = new URL(value);
      if (!["http:", "https:"].includes(u.protocol)) {
        errors.push(`${name} must be an http(s) URL.`);
      } else if (!isLocalUrl(u)) {
        errors.push(`${name} must target the local lab (127.0.0.1/localhost/::1); external targets are forbidden.`);
      }
    } catch {
      errors.push(`${name} is not a valid URL.`);
    }
  }

  const publicBaseUrl = trimUrl(
    env.E2E_PUBLIC_BASE_URL,
    `${nginxUrl.startsWith("https:") ? "https:" : "http:"}//${serverDomain}`,
  );
  try {
    const pub = new URL(publicBaseUrl);
    if (!["http:", "https:"].includes(pub.protocol)) {
      errors.push("E2E_PUBLIC_BASE_URL must be an http(s) URL.");
    }
    if (pub.hostname.toLowerCase() !== serverDomain && !LOCAL_HOSTNAMES.has(pub.hostname.toLowerCase())) {
      errors.push("E2E_PUBLIC_BASE_URL host must equal E2E_SERVER_DOMAIN (public lab entrypoint).");
    }
  } catch {
    errors.push("E2E_PUBLIC_BASE_URL is not a valid URL.");
  }

  const aiProfileRaw = String(env.E2E_AI_PROFILE ?? "medium").trim().toLowerCase();
  const aiProfile = ["small", "medium", "large"].includes(aiProfileRaw) ? aiProfileRaw : null;
  if (!aiProfile) errors.push(`E2E_AI_PROFILE must be small|medium|large (got "${aiProfileRaw}").`);

  const defaultClearanceModes = profile?.clearanceModes.length === 2 ? "both" : profile?.clearanceModes[0];
  const clearanceModes = parseClearanceModes(env.E2E_CLEARANCE_MODES ?? defaultClearanceModes);
  if (!clearanceModes) errors.push("E2E_CLEARANCE_MODES must be enabled|disabled|both.");

  const behaviorMode = parseBehaviorMode(env.E2E_BEHAVIOR_MODE);
  if (!behaviorMode) errors.push("E2E_BEHAVIOR_MODE must be disabled|shadow|active|both.");

  const policyPropagationTimeoutMs = parsePositiveInt(env.E2E_POLICY_PROPAGATION_TIMEOUT_MS, 30_000);
  if (policyPropagationTimeoutMs === null) {
    errors.push("E2E_POLICY_PROPAGATION_TIMEOUT_MS must be a positive integer (milliseconds).");
  }

  const gatewayPolicyCacheTtlMs = parsePositiveInt(
    env.E2E_GATEWAY_POLICY_CACHE_TTL_MS ?? serviceEnv.gateway.GATEWAY_POLICY_CACHE_TTL_MS,
    10_000,
  );
  if (gatewayPolicyCacheTtlMs === null) {
    errors.push("GATEWAY_POLICY_CACHE_TTL_MS / E2E_GATEWAY_POLICY_CACHE_TTL_MS must be a positive integer.");
  }

  const behaviorTrainingTimeoutMs = parsePositiveInt(env.E2E_BEHAVIOR_TRAINING_TIMEOUT_MS, 15_000);
  if (behaviorTrainingTimeoutMs === null) errors.push("E2E_BEHAVIOR_TRAINING_TIMEOUT_MS must be a positive integer.");

  const aiProvisionTimeoutMs = parsePositiveInt(env.E2E_AI_PROVISION_TIMEOUT_MS, 180_000);
  if (aiProvisionTimeoutMs === null) errors.push("E2E_AI_PROVISION_TIMEOUT_MS must be a positive integer.");

  const httpTimeoutMs = parsePositiveInt(env.E2E_HTTP_TIMEOUT_MS, 15_000);
  if (httpTimeoutMs === null) errors.push("E2E_HTTP_TIMEOUT_MS must be a positive integer.");

  const requestBudget = parsePositiveInt(env.E2E_REQUEST_BUDGET, profile?.requestBudget ?? 140);
  if (requestBudget === null) {
    errors.push("E2E_REQUEST_BUDGET must be a positive integer.");
  } else if (profile && requestBudget > profile.maxControlledRequests) {
    errors.push(`E2E_REQUEST_BUDGET cannot exceed the ${profile.name} profile maximum of ${profile.maxControlledRequests} controlled requests.`);
  }

  const retainState = parseBool(env.E2E_RETAIN_STATE, true);
  if (retainState === null) errors.push("E2E_RETAIN_STATE must be true|false.");
  const retainResults = parseBool(env.E2E_RETAIN_RESULTS, true);
  if (retainResults === null) errors.push("E2E_RETAIN_RESULTS must be true|false.");
  const cleanupTestState = parseBool(env.E2E_CLEANUP_TEST_STATE, false);
  if (cleanupTestState === null) errors.push("E2E_CLEANUP_TEST_STATE must be true|false.");
  const cleanupCreatedTenant = parseBool(env.E2E_CLEANUP_CREATED_TENANT, false);
  if (cleanupCreatedTenant === null) errors.push("E2E_CLEANUP_CREATED_TENANT must be true|false.");
  const dbEvidence = parseBool(env.E2E_DB_EVIDENCE, true);
  if (dbEvidence === null) errors.push("E2E_DB_EVIDENCE must be true|false.");
  const orgIsolationCheck = parseBool(env.E2E_ORG_ISOLATION_CHECK, profile?.orgIsolationCheck ?? true);
  if (orgIsolationCheck === null) errors.push("E2E_ORG_ISOLATION_CHECK must be true|false.");
  const verbose = parseBool(env.E2E_VERBOSE, false);
  if (verbose === null) errors.push("E2E_VERBOSE must be true|false.");

  const originIp = String(env.E2E_ORIGIN_IP ?? "127.0.0.1").trim() || "127.0.0.1";
  const originPort = parsePositiveInt(env.E2E_ORIGIN_PORT, 5055);
  if (originPort === null) errors.push("E2E_ORIGIN_PORT must be a positive integer.");

  const stateFileRaw = String(env.E2E_STATE_FILE ?? "").trim();
  const stateFile = stateFileRaw
    ? path.resolve(LAB_ROOT, stateFileRaw)
    : DEFAULT_STATE_FILE;
  const resultsDirRaw = String(env.E2E_RESULTS_DIR ?? "").trim();
  const resultsDir = resultsDirRaw ? path.resolve(LAB_ROOT, resultsDirRaw) : DEFAULT_RESULTS_DIR;

  let phases = [...(profile?.phases ?? KNOWN_PHASES)];
  const phasesRaw = String(env.E2E_PHASES ?? "").trim();
  if (phasesRaw) {
    phases = phasesRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const invalid = phases.filter((p) => !KNOWN_PHASES.includes(p));
    if (invalid.length) errors.push(`E2E_PHASES contains unknown phase(s): ${invalid.join(", ")}.`);
  }

  const webauthnOrigin = trimUrl(env.E2E_WEBAUTHN_ORIGIN, "http://localhost:5173");
  const webauthnRpId = String(env.E2E_WEBAUTHN_RP_ID ?? "localhost").trim() || "localhost";

  const ownerToken = String(env.E2E_OWNER_TOKEN ?? "").trim() || null;
  const ownerId = String(env.E2E_OWNER_ID ?? "").trim() || null;
  const jwtSecret = String(serviceEnv.backend.JWT_SECRET ?? "").trim() || null;

  if (tenantMode === "reuse" && !ownerToken && !(ownerId && jwtSecret)) {
    errors.push(
      "E2E_TENANT_MODE=reuse requires E2E_OWNER_TOKEN, or E2E_OWNER_ID plus backend/.env JWT_SECRET (never logged).",
    );
  }
  if (tenantMode === "reuse" && ownerId && !uuidLike(ownerId)) {
    errors.push("E2E_OWNER_ID must be a UUID.");
  }

  const gatewayKey =
    String(env.E2E_GATEWAY_KEY ?? "").trim() ||
    String(serviceEnv.gateway.GATEWAY_INTERNAL_SECRET ?? "").trim() ||
    String(serviceEnv.backend.GATEWAY_SECRET ?? "").trim() ||
    null;
  if (!gatewayKey) {
    warnings.push("Gateway internal key not found (E2E_GATEWAY_KEY / GATEWAY_INTERNAL_SECRET / GATEWAY_SECRET); internal benchmark and policy-resolve calls will be unavailable.");
  }

  const aiAdminKey =
    String(env.E2E_AI_ADMIN_KEY ?? "").trim() ||
    String(serviceEnv.ai.ADMIN_API_KEY ?? "").trim() ||
    String(serviceEnv.backend.AI_ADMIN_API_KEY ?? "").trim() ||
    null;
  if (!aiAdminKey) {
    warnings.push("AI admin key not found (E2E_AI_ADMIN_KEY / ADMIN_API_KEY / AI_ADMIN_API_KEY); AI provisioning status checks may be unavailable.");
  }

  // DB/Redis connection strings: backend/.env is the service source of truth;
  // E2E_DATABASE_URL / E2E_REDIS_URL may override it explicitly. If both are
  // present and disagree, fail fast instead of silently picking one.
  const explicitDatabaseUrl = String(env.E2E_DATABASE_URL ?? "").trim() || null;
  const backendDatabaseUrl = String(serviceEnv.backend.DATABASE_URL ?? "").trim() || null;
  if (explicitDatabaseUrl && backendDatabaseUrl && explicitDatabaseUrl !== backendDatabaseUrl) {
    errors.push(
      "Conflicting database configuration: E2E_DATABASE_URL and backend/.env DATABASE_URL differ. Keep a single source.",
    );
  }
  const databaseUrl = explicitDatabaseUrl || backendDatabaseUrl || null;
  if (!databaseUrl) {
    if (tenantMode === "create") {
      errors.push("backend/.env DATABASE_URL is required for create mode (lab-only server verification flags).");
    } else if (dbEvidence) {
      warnings.push("DATABASE_URL is missing; DB evidence will be recorded as unavailable.");
    }
  }

  const explicitRedisUrl = String(env.E2E_REDIS_URL ?? "").trim() || null;
  const backendRedisUrl = String(serviceEnv.backend.REDIS_URL ?? "").trim() || null;
  if (explicitRedisUrl && backendRedisUrl && explicitRedisUrl !== backendRedisUrl) {
    errors.push(
      "Conflicting Redis configuration: E2E_REDIS_URL and backend/.env REDIS_URL differ. Keep a single source.",
    );
  }
  const redisUrl = explicitRedisUrl || backendRedisUrl || null;
  if (!redisUrl) warnings.push("REDIS_URL not found in backend/.env; Redis connectivity will rely on Gateway /health.");

  const clearanceFileSettingRaw = String(serviceEnv.gateway.CLEARANCE_ENABLED ?? "true").trim().toLowerCase();
  const clearanceFileSetting = !["0", "false", "no", "off"].includes(clearanceFileSettingRaw);

  const config = {
    runId,
    profile: profile?.name ?? null,
    profileDefinition: profile,
    profileRequestRange: profile
      ? { min: profile.minControlledRequests, max: profile.maxControlledRequests }
      : null,
    tenantMode,
    orgId,
    serverId,
    serverDomain,
    originIp,
    originPort,
    backendUrl,
    gatewayUrl,
    aiUrl,
    nginxUrl,
    originUrl,
    publicBaseUrl,
    aiProfile,
    clearanceModes: clearanceModes || [],
    behaviorMode,
    policyPropagationTimeoutMs,
    gatewayPolicyCacheTtlMs,
    behaviorTrainingTimeoutMs,
    aiProvisionTimeoutMs,
    httpTimeoutMs,
    requestBudget,
    phases,
    stateFile,
    resultsDir,
    runDir: path.join(resultsDir, runId),
    retainState,
    retainResults,
    cleanupTestState,
    cleanupCreatedTenant,
    dbEvidence,
    orgIsolationCheck,
    verbose,
    webauthnOrigin,
    webauthnRpId,
    ownerEmail: String(env.E2E_OWNER_EMAIL ?? "").trim() || `e2e-owner-${runId}@zero-plus-lab.test`,
    ownerName: String(env.E2E_OWNER_NAME ?? "").trim() || "E2E Owner",
    orgName: String(env.E2E_ORG_NAME ?? "").trim() || `Zero Plus E2E ${runId}`,
    ownerId,
    redisContainer: String(env.E2E_REDIS_CONTAINER ?? "zeroplus-redis").trim() || "zeroplus-redis",
    // Lab fixture gateway file value: recorded only as a hint. Runtime evidence
    // from Phase 06 is authoritative.
    gatewayFileClearanceEnabled: clearanceFileSetting,
    gatewayFileBenchmarkMode: String(serviceEnv.gateway.GATEWAY_BENCHMARK_MODE ?? "").trim() || null,
    aiModelStoreDir: path.join(LAB_ROOT, "ai-service/models_store"),
  };

  const expectedControlled = profile
    ? estimateControlledRequests(profile, {
        behaviorMode: behaviorMode || "shadow",
        clearanceModes: clearanceModes || profile.clearanceModes,
        orgIsolationCheck,
        phases,
      })
    : { expected: null, byPart: {} };
  config.expectedControlledRequests = expectedControlled.expected;
  config.expectedControlledByPart = expectedControlled.byPart;
  if (profile && behaviorMode === "disabled") {
    // Phase 05 does not send controlled scenarios when behavior is disabled;
    // that is a declared scope reduction and yields PARTIAL (never PASS).
    warnings.push("E2E_BEHAVIOR_MODE=disabled reduces planned scenario coverage (phase 05 will be reported NOT_RUN -> overall PARTIAL).");
  }

  const secrets = {
    gatewayKey,
    aiAdminKey,
    databaseUrl,
    redisUrl,
    jwtSecret,
    ownerToken,
    aiInternalToken: String(serviceEnv.ai.AI_INTERNAL_TOKEN ?? "").trim() || null,
    hasGatewayKey: Boolean(gatewayKey),
    hasAiAdminKey: Boolean(aiAdminKey),
    hasDatabaseUrl: Boolean(databaseUrl),
    hasRedisUrl: Boolean(redisUrl),
    hasOwnerToken: Boolean(ownerToken),
  };

  const validation = {
    ok: errors.length === 0,
    errors,
    warnings,
    checkedAt: new Date().toISOString(),
    // Safe summary (no secret values).
    resolved: {
      runId,
      profile: config.profile,
      profileRequestRange: config.profileRequestRange,
      tenantMode,
      orgId,
      serverId,
      serverDomain,
      publicBaseUrl,
      endpoints: { backend: backendUrl, gateway: gatewayUrl, ai: aiUrl, nginx: nginxUrl, origin: originUrl },
      aiProfile,
      clearanceModes: config.clearanceModes,
      behaviorMode,
      policyPropagationTimeoutMs,
      gatewayPolicyCacheTtlMs,
      requestBudget,
      expectedControlledRequests: expectedControlled.expected,
      expectedControlledByPart: expectedControlled.byPart,
      orgIsolationCheck,
      phases,
      stateFile,
      resultsDir,
      runDir: config.runDir,
      secretsPresent: {
        gatewayKey: Boolean(gatewayKey),
        aiAdminKey: Boolean(aiAdminKey),
        databaseUrl: Boolean(databaseUrl),
        redisUrl: Boolean(redisUrl),
        ownerToken: Boolean(ownerToken),
      },
    },
  };

  return { config, secrets, validation };
}

/** Safe config projection for manifests/reports (never includes secret values). */
export function sanitizeConfig(config) {
  return {
    runId: config.runId,
    profile: config.profile,
    profileRequestRange: config.profileRequestRange,
    tenantMode: config.tenantMode,
    orgId: config.orgId,
    serverId: config.serverId,
    serverDomain: config.serverDomain,
    originIp: config.originIp,
    originPort: config.originPort,
    endpoints: {
      backend: config.backendUrl,
      gateway: config.gatewayUrl,
      ai: config.aiUrl,
      nginx: config.nginxUrl,
      origin: config.originUrl,
      publicBase: config.publicBaseUrl,
    },
    aiProfile: config.aiProfile,
    clearanceModes: config.clearanceModes,
    behaviorMode: config.behaviorMode,
    policyPropagationTimeoutMs: config.policyPropagationTimeoutMs,
    gatewayPolicyCacheTtlMs: config.gatewayPolicyCacheTtlMs,
    behaviorTrainingTimeoutMs: config.behaviorTrainingTimeoutMs,
    aiProvisionTimeoutMs: config.aiProvisionTimeoutMs,
    httpTimeoutMs: config.httpTimeoutMs,
    requestBudget: config.requestBudget,
    expectedControlledRequests: config.expectedControlledRequests ?? null,
    phases: config.phases,
    stateFile: path.relative(LAB_ROOT, config.stateFile),
    resultsDir: path.relative(LAB_ROOT, config.resultsDir),
    runDir: path.relative(LAB_ROOT, config.runDir),
    retainState: config.retainState,
    retainResults: config.retainResults,
    cleanupTestState: config.cleanupTestState,
    cleanupCreatedTenant: config.cleanupCreatedTenant,
    dbEvidence: config.dbEvidence,
    orgIsolationCheck: config.orgIsolationCheck,
    gatewayFileClearanceEnabled: config.gatewayFileClearanceEnabled,
    gatewayFileBenchmarkMode: config.gatewayFileBenchmarkMode,
  };
}
