// security-lab/scripts/e2e/profiles.mjs
// ==================================================================
// Bounded execution profiles for the one authoritative E2E runner.
// Profiles select coverage depth/quantity from the existing catalog in
// matrix.mjs; they never define competing scenario definitions.
// Self-contained (no imports from env.mjs or matrix.mjs) to avoid cycles.
// ==================================================================

export const PROFILE_NAMES = ["smoke", "standard", "comprehensive"];
export const DEFAULT_PROFILE = "standard";

function freezeLevels(levels) {
  return Object.freeze({ legitimate: levels.legitimate, level1: levels.level1, level2: levels.level2, level3: levels.level3 });
}

const ALL_PHASES = Object.freeze(["00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10"]);

export const E2E_PROFILES = Object.freeze({
  smoke: Object.freeze({
    name: "smoke",
    description: "Bounded smoke coverage across every phase using independent clearance processes and synthetic-IP rate limiting.",
    minControlledRequests: 30,
    maxControlledRequests: 40,
    requestBudget: 40,
    phases: ALL_PHASES,
    baseline: freezeLevels({ legitimate: 4, level1: 2, level2: 0, level3: 0 }),
    behaviorBaseline: freezeLevels({ legitimate: 4, level1: 2, level2: 0, level3: 0 }),
    clearanceModes: Object.freeze(["enabled", "disabled"]),
    clearanceEnabledProbes: 3,
    clearanceDisabledProbes: 4,
    identityBrowserContexts: 1,
    identityBrowserRequests: 2,
    identityRawKeys: 3,
    identityBanScenarios: 0,
    orgIsolationCheck: false,
    crossOrgProbes: 0,
    policyVariants: Object.freeze(["strict"]),
    policyVariantLevels: Object.freeze({
      strict: freezeLevels({ legitimate: 2, level1: 2, level2: 0, level3: 0 }),
      permissive: freezeLevels({ legitimate: 2, level1: 1, level2: 1, level3: 0 }),
    }),
    challengeLifecycle: true,
    originScenarios: 3,
    originBlockProbe: true,
    rateLimitScenarios: 4,
    rateLimitHardLimit: 2,
    ipBanScenarios: 0,
    ipBanHardLimit: 0,
  }),
  standard: Object.freeze({
    name: "standard",
    description: "Default E2E profile with broad baseline/shadow pairing, policy variants, identity bans, org isolation, rate limit and IP ban.",
    minControlledRequests: 100,
    maxControlledRequests: 140,
    requestBudget: 140,
    phases: ALL_PHASES,
    baseline: freezeLevels({ legitimate: 12, level1: 6, level2: 4, level3: 0 }),
    behaviorBaseline: freezeLevels({ legitimate: 12, level1: 6, level2: 4, level3: 0 }),
    clearanceModes: Object.freeze(["enabled", "disabled"]),
    clearanceEnabledProbes: 3,
    clearanceDisabledProbes: 4,
    identityBrowserContexts: 2,
    identityBrowserRequests: 2,
    identityRawKeys: 8,
    identityBanScenarios: 4,
    orgIsolationCheck: true,
    crossOrgProbes: 2,
    policyVariants: Object.freeze(["strict", "permissive"]),
    policyVariantLevels: Object.freeze({
      strict: freezeLevels({ legitimate: 3, level1: 2, level2: 1, level3: 0 }),
      permissive: freezeLevels({ legitimate: 3, level1: 2, level2: 1, level3: 0 }),
    }),
    challengeLifecycle: true,
    originScenarios: 7,
    originBlockProbe: true,
    rateLimitScenarios: 10,
    rateLimitHardLimit: 6,
    ipBanScenarios: 14,
    ipBanHardLimit: 10,
  }),
  comprehensive: Object.freeze({
    name: "comprehensive",
    description: "Full 47-scenario baseline and shadow-paired baseline, all policy levels, full identity/raw/TLS/fingerprint set, rate limit and IP ban.",
    minControlledRequests: 180,
    maxControlledRequests: 240,
    requestBudget: 240,
    phases: ALL_PHASES,
    baseline: freezeLevels({ legitimate: 17, level1: 10, level2: 10, level3: 10 }),
    behaviorBaseline: freezeLevels({ legitimate: 17, level1: 10, level2: 10, level3: 10 }),
    clearanceModes: Object.freeze(["enabled", "disabled"]),
    clearanceEnabledProbes: 3,
    clearanceDisabledProbes: 4,
    identityBrowserContexts: 2,
    identityBrowserRequests: 3,
    identityRawKeys: 10,
    identityBanScenarios: 4,
    orgIsolationCheck: true,
    crossOrgProbes: 2,
    policyVariants: Object.freeze(["strict", "permissive"]),
    policyVariantLevels: Object.freeze({
      strict: freezeLevels({ legitimate: 3, level1: 3, level2: 3, level3: 3 }),
      permissive: freezeLevels({ legitimate: 3, level1: 3, level2: 3, level3: 3 }),
    }),
    challengeLifecycle: true,
    originScenarios: 7,
    originBlockProbe: true,
    rateLimitScenarios: 16,
    rateLimitHardLimit: 10,
    ipBanScenarios: 28,
    ipBanHardLimit: 14,
  }),
});

export function parseProfileName(raw) {
  const value = String(raw ?? DEFAULT_PROFILE).trim().toLowerCase();
  return PROFILE_NAMES.includes(value) ? value : null;
}

export function getProfile(raw) {
  const name = parseProfileName(raw);
  return name ? E2E_PROFILES[name] : null;
}

export function sumLevelCounts(limits) {
  if (!limits) return 0;
  return (limits.legitimate || 0) + (limits.level1 || 0) + (limits.level2 || 0) + (limits.level3 || 0);
}

/**
 * Expected controlled benchmark requests for a profile under the given
 * resolved runtime options. Matches the runner's controlled-entry creation
 * sites exactly (auxiliary browser/tracking/health/service calls excluded).
 */
export function estimateControlledRequests(
  profile,
  {
    behaviorMode = "shadow",
    clearanceModes = profile.clearanceModes,
    orgIsolationCheck = profile.orgIsolationCheck,
    phases = profile.phases,
  } = {},
) {
  const has = (id) => phases.includes(id);
  const parts = {
    "04-baseline": has("04") ? sumLevelCounts(profile.baseline) : 0,
    "05-behavior": has("05") && behaviorMode !== "disabled" ? sumLevelCounts(profile.behaviorBaseline) : 0,
    "06-clearance":
      (has("06") && clearanceModes.includes("enabled") ? profile.clearanceEnabledProbes : 0) +
      (has("06") && clearanceModes.includes("disabled") ? profile.clearanceDisabledProbes : 0),
    "07-identity": has("07")
      ? profile.identityBrowserContexts * profile.identityBrowserRequests +
        profile.identityRawKeys +
        profile.identityBanScenarios +
        (orgIsolationCheck ? profile.crossOrgProbes : 0)
      : 0,
    "08-policy-challenge": has("08")
      ? profile.policyVariants.reduce((acc, v) => acc + sumLevelCounts(profile.policyVariantLevels[v]), 0) +
        (profile.challengeLifecycle ? 1 : 0)
      : 0,
    "08-rate-limit": has("08") ? profile.rateLimitScenarios : 0,
    "08-ip-ban": has("08") ? profile.ipBanScenarios : 0,
    "09-origin": has("09") ? profile.originScenarios + (profile.originBlockProbe ? 1 : 0) : 0,
  };
  const expected = Object.values(parts).reduce((a, b) => a + b, 0);
  return { expected, byPart: parts };
}

/** Validate a profile definition object for static/layer-0 checks. */
export function validateProfileDefinition(profile, { catalogCaps } = {}) {
  const errors = [];
  if (!profile || typeof profile !== "object") return ["profile must be an object"];
  if (!PROFILE_NAMES.includes(profile.name)) errors.push(`profile.name invalid: ${profile.name}`);
  for (const key of ["minControlledRequests", "maxControlledRequests", "requestBudget"]) {
    if (!Number.isInteger(profile[key]) || profile[key] <= 0) errors.push(`${profile.name}.${key} must be a positive integer`);
  }
  if (profile.minControlledRequests > profile.maxControlledRequests) {
    errors.push(`${profile.name}: minControlledRequests exceeds maxControlledRequests`);
  }
  if (profile.requestBudget < profile.minControlledRequests || profile.requestBudget > profile.maxControlledRequests) {
    errors.push(`${profile.name}: requestBudget (${profile.requestBudget}) must be within [${profile.minControlledRequests}, ${profile.maxControlledRequests}]`);
  }
  if (profile.minControlledRequests < 30) errors.push(`${profile.name}: smoke floor guard (min >= 30) violated`);
  for (const p of profile.phases) {
    if (!ALL_PHASES.includes(p)) errors.push(`${profile.name}: unknown phase ${p}`);
  }
  for (const [k, v] of Object.entries(profile.baseline || {})) {
    if (!Number.isInteger(v) || v < 0) errors.push(`${profile.name}.baseline.${k} must be a non-negative integer`);
  }
  for (const variant of profile.policyVariants) {
    if (!profile.policyVariantLevels[variant]) errors.push(`${profile.name}: missing policyVariantLevels.${variant}`);
  }
  if (profile.behaviorBaseline && JSON.stringify(profile.behaviorBaseline) !== JSON.stringify(profile.baseline)) {
    errors.push(`${profile.name}: behaviorBaseline must equal baseline so shadow invariance pairs identical scenario subsets 1:1`);
  }
  const est = estimateControlledRequests(profile).expected;
  if (est < profile.minControlledRequests || est > profile.maxControlledRequests) {
    errors.push(`${profile.name}: estimated controlled requests ${est} outside [${profile.minControlledRequests}, ${profile.maxControlledRequests}]`);
  }
  if (est > profile.requestBudget) {
    errors.push(`${profile.name}: estimated controlled requests ${est} exceeds requestBudget ${profile.requestBudget}`);
  }
  if (catalogCaps) {
    const b = profile.baseline;
    if ((b.legitimate || 0) > (catalogCaps.legitimate ?? 17)) errors.push(`${profile.name}: baseline.legitimate exceeds catalog`);
    if ((b.level1 || 0) > (catalogCaps.level1 ?? 10)) errors.push(`${profile.name}: baseline.level1 exceeds catalog`);
    if ((b.level2 || 0) > (catalogCaps.level2 ?? 10)) errors.push(`${profile.name}: baseline.level2 exceeds catalog`);
    if ((b.level3 || 0) > (catalogCaps.level3 ?? 10)) errors.push(`${profile.name}: baseline.level3 exceeds catalog`);
    if (profile.identityRawKeys > (catalogCaps.identityRawKeys ?? 10)) errors.push(`${profile.name}: identityRawKeys exceeds probePlan size`);
    if (profile.originScenarios > (catalogCaps.originScenarios ?? 7)) errors.push(`${profile.name}: originScenarios exceeds catalog`);
  }
  return errors;
}

function takeByLevel(scenarios, level, count) {
  return scenarios.filter((scenario) => scenario.level === level).slice(0, count);
}

/** Select a deterministic subset while preserving the catalog's stable order. */
export function selectBaselineScenarios(scenarios, profile, { behavior = false } = {}) {
  const limits = behavior ? profile.behaviorBaseline : profile.baseline;
  const selected = [
    ...takeByLevel(scenarios, "legitimate", limits.legitimate),
    ...takeByLevel(scenarios, "level1", limits.level1),
    ...takeByLevel(scenarios, "level2", limits.level2),
    ...takeByLevel(scenarios, "level3", limits.level3),
  ];
  const selectedIds = new Set(selected.map((scenario) => scenario.scenarioId));
  return scenarios.filter((scenario) => selectedIds.has(scenario.scenarioId));
}

export function selectPolicyVariant(profile, variant) {
  return profile.policyVariants.includes(variant);
}

export function selectOriginScenarios(scenarios, profile) {
  return scenarios.slice(0, profile.originScenarios);
}

export function selectRateLimitScenarios(scenarios, profile) {
  return scenarios.slice(0, profile.rateLimitScenarios);
}

export function selectIpBanScenarios(scenarios, profile) {
  if (profile.ipBanScenarios <= 0) return [];
  return scenarios.slice(0, Math.min(profile.ipBanScenarios, scenarios.length));
}
