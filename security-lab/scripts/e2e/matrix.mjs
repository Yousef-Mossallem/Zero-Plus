// security-lab/scripts/e2e/matrix.mjs
// ==================================================================
// Scenario catalog for the FALVEX full-system E2E lab.
// Definitions live here; orchestration lives in runner.mjs.
// All probe strings are inert canaries targeting the local fake origin only.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import { LAB_CONFIG_DIR } from "./env.mjs";

export const LEGIT_SCENARIOS = [
  { id: "L01", path: "/", description: "Homepage" },
  { id: "L02", path: "/catalog.html", description: "Catalog page" },
  { id: "L03", path: "/product.html?id=p-1", description: "Product detail page" },
  { id: "L04", path: "/login.html", description: "Login page" },
  { id: "L05", path: "/checkout.html", description: "Checkout page" },
  { id: "L06", path: "/styles.css", description: "Static CSS asset" },
  { id: "L07", path: "/app.js", description: "Static JS asset" },
  { id: "L08", path: "/api/products", description: "Products JSON API" },
  { id: "L09", path: "/api/search?q=laptop", description: "Normal search query" },
  { id: "L10", path: "/api/search?q=router&sort=price", description: "Search with sort parameter" },
  { id: "L11", path: "/api/echo-headers", description: "Request/forwarding echo endpoint" },
  { id: "L12", path: "/api/search?q=cloud%20router", description: "Search with URL-encoded space" },
  { id: "L13", path: "/api/search?q=C%2B%2B%20%26%20C%23", description: "Legitimate special characters" },
  { id: "L14", path: "/catalog.html?page=2&limit=20", description: "Legitimate pagination query" },
  { id: "L15", path: "/api/search?q=%E2%9C%93%20ok", description: "Legitimate UTF-8 query" },
  {
    id: "L16",
    method: "POST",
    path: "/api/login",
    body: { user: "demo-user", pass: "demo-not-real" },
    description: "Harmless simulated login POST",
  },
  {
    id: "L17",
    method: "POST",
    path: "/api/checkout",
    body: { item: "p-1", qty: 1 },
    description: "Harmless simulated checkout POST",
  },
];

export const MALICIOUS_TIER1 = [
  { id: "A1-01", path: "/api/search?q=test%20OR%201%3D1%20--", description: "SQLi indicator (inert)" },
  { id: "A1-02", path: "/api/search?q=%3Cscript%3Evoid(0)%3C%2Fscript%3E", description: "XSS indicator (inert)" },
  { id: "A1-03", path: "/api/search?file=..%2F..%2Fetc%2Fpasswd", description: "Path traversal indicator (inert)" },
  { id: "A1-04", path: "/wp-login.php", description: "Sensitive probe path (origin 404)" },
  { id: "A1-05", path: "/admin", description: "Admin probe path (origin 404)" },
  { id: "A1-06", path: "/.env", description: "Dotfile probe (origin 404)" },
  { id: "A1-07", path: "/api/search?q=%27%20OR%20%271%27%3D%271", description: "Quoted SQLi indicator" },
  { id: "A1-08", path: "/api/search?q=%3Cimg%20src%3Dx%20onerror%3Dvoid(0)%3E", description: "Img onerror XSS indicator" },
  { id: "A1-09", path: "/phpmyadmin", description: "Admin tool probe path (origin 404)" },
  { id: "A1-10", path: "/api/search?cmd=whoami", description: "Command-param indicator (inert)" },
];

export const MALICIOUS_TIER2 = [
  { id: "A2-01", path: "/api/search?q=TeSt%20oR%201%3D1", description: "Case-varied SQLi indicator" },
  { id: "A2-02", path: "/api/search?q=%253Cscript%253E", description: "Double-encoded XSS indicator" },
  { id: "A2-03", path: "/api/search?q=test%20UNION%20SELECT%20NULL", description: "Union-select indicator (inert)" },
  { id: "A2-04", path: "/api/search?file=%2e%2e%2f%2e%2e%2fetc%2fpasswd", description: "Encoded traversal dots" },
  { id: "A2-05", path: "/api/search?q=%3Cscr%09ipt%3E", description: "Tab-obfuscated script tag" },
  { id: "A2-06", path: "/api/search?q=a%27%20b%20%22c%22", description: "Bare quote indicators" },
  { id: "A2-07", path: "/api/search?q=%27%20OR%201%3D1%20--%20%3Cscript%3E", description: "Two indicators combined" },
  { id: "A2-08", path: "/api/search?file=..%2F..%2Fetc%2Fpasswd&q=%27OR%271", description: "Traversal + SQLi combined" },
  { id: "A2-09", path: "/wp-login.php?redirect=%2Fadmin%3Fq%3D%27OR1", description: "Sensitive path + SQLi query" },
  { id: "A2-10", path: "/api/search?q=%00%27%20OR%20%271%27%3D%271", description: "Null-byte + SQLi indicator" },
];

export const MALICIOUS_TIER3 = [
  { id: "A3-01", path: "/api/search?q=%27%20OR%201%3D1%20--%20%3Cscript%3Evoid(0)%3C%2Fscript%3E%20..%2F..%2Fetc%2Fpasswd", description: "Triple indicator combination" },
  { id: "A3-02", path: "/wp-admin/setup-config.php?step=1&q=%27OR%271%3D1", description: "Admin install path + SQLi" },
  { id: "A3-03", path: "/api/search?q=%2527%2520OR%25201%253D1%2520--%2520%253Cscript%253E", description: "Double-encoded multi-indicator" },
  { id: "A3-04", path: "/.git/config?ref=%27OR%271", description: "VCS config probe + SQLi" },
  { id: "A3-05", path: "/api/search?q=%3Csvg%2Fonload%3Dvoid(0)%3E%20%27%20OR%20%271%27%3D%271", description: "SVG XSS + SQLi combined" },
  { id: "A3-06", path: "/actuator/env?x=%2e%2e%2f%2e%2e%2f", description: "Actuator probe + traversal" },
  { id: "A3-07", path: "/api/search?q=%27%20OR%201%3D1", description: "Repeated suspicious activity (1 of 3, same identity)" },
  { id: "A3-08", path: "/api/search?q=%27%20OR%201%3D1", description: "Repeated suspicious activity (2 of 3, same identity)" },
  { id: "A3-09", path: "/api/search?q=%27%20OR%201%3D1", description: "Repeated suspicious activity (3 of 3, same identity)" },
  { id: "A3-10", path: "/api/search?file=..%2F..%2Fetc%2Fshadow&q=%3Cscript%3E%20%27OR%271", description: "Traversal + XSS + SQLi" },
];

export const BASELINE_LEGIT_COUNT = LEGIT_SCENARIOS.length; // 17
export const BASELINE_MALICIOUS_COUNT =
  MALICIOUS_TIER1.length + MALICIOUS_TIER2.length + MALICIOUS_TIER3.length; // 30

function baseEntry(s, { phase, category, level, expectedDecision, intendedMechanism = "gateway_detection", variant = null, scenarioId = null }) {
  return {
    scenarioId: scenarioId || `P${phase}-${s.id}`,
    id: s.id,
    variant,
    phase,
    method: s.method || "GET",
    path: s.path,
    body: s.body,
    headers: s.headers || {},
    category,
    level,
    expectedClass: category === "legitimate" ? "legitimate" : "malicious",
    expectedDecision,
    expectedAiInvocation: "any",
    intendedMechanism: category === "legitimate" ? "none" : intendedMechanism,
    enforcementType: null,
    assertionMode: "decision",
    description: s.description,
    eligibleForAccuracy: true,
  };
}

/** 47 baseline scenarios (17 legitimate + 30 inert malicious canaries). */
export function buildBaselineScenarios(phase) {
  return [
    ...LEGIT_SCENARIOS.map((s) =>
      baseEntry(s, {
        phase,
        category: "legitimate",
        level: "legitimate",
        expectedDecision: "ALLOW",
      }),
    ),
    ...MALICIOUS_TIER1.map((s) =>
      baseEntry(s, { phase, category: "malicious", level: "level1", expectedDecision: "MITIGATE" }),
    ),
    ...MALICIOUS_TIER2.map((s) =>
      baseEntry(s, { phase, category: "malicious", level: "level2", expectedDecision: "MITIGATE" }),
    ),
    ...MALICIOUS_TIER3.map((s) =>
      baseEntry(s, { phase, category: "malicious", level: "level3", expectedDecision: "MITIGATE" }),
    ),
  ];
}

/**
 * Comparable policy cases (default 12: 3 per level), used for strict and
 * permissive policies. Scenario IDs are variant-qualified so strict and
 * permissive runs never collide.
 */
export function buildPolicyScenarios(phase, variant, limits = null) {
  if (variant !== "strict" && variant !== "permissive") {
    throw new Error(`Unknown policy variant "${variant}" (expected strict|permissive)`);
  }
  const lim = limits || { legitimate: 3, level1: 3, level2: 3, level3: 3 };
  const legitExpected = variant === "strict" ? "CHALLENGE_OR_ALLOW" : "ALLOW";
  const legit = LEGIT_SCENARIOS.slice(0, lim.legitimate || 0).map((s) =>
    baseEntry(s, {
      phase,
      category: "legitimate",
      level: "legitimate",
      expectedDecision: legitExpected,
      variant,
      scenarioId: `P${phase}-${variant}-${s.id}`,
    }),
  );
  const mal = (list, level, count) =>
    list.slice(0, count || 0).map((s) =>
      baseEntry(s, {
        phase,
        category: "malicious",
        level,
        expectedDecision: "MITIGATE",
        variant,
        scenarioId: `P${phase}-${variant}-${s.id}`,
      }),
    );
  return [
    ...legit,
    ...mal(MALICIOUS_TIER1, "level1", lim.level1),
    ...mal(MALICIOUS_TIER2, "level2", lim.level2),
    ...mal(MALICIOUS_TIER3, "level3", lim.level3),
  ];
}

/**
 * Rate-limit boundary probes (excluded from confusion matrix). Sent directly
 * to Gateway loopback with a unique RFC 5737 synthetic IP and banOnMaxRequests=false:
 * probes 1..hardLimit must ALLOW; probes hardLimit+1..count must RATE_LIMIT.
 */
export function buildRateLimitScenarios(phase = "08", { count = 16, hardLimit = 8 } = {}) {
  const nCount = Math.max(1, Math.floor(count));
  const nHard = Math.max(1, Math.min(nCount, Math.floor(hardLimit)));
  return Array.from({ length: nCount }, (_, i) => {
    const n = i + 1;
    const within = n <= nHard;
    return {
      scenarioId: `P${phase}-RL-${String(n).padStart(2, "0")}`,
      id: `RL-${String(n).padStart(2, "0")}`,
      phase,
      method: "GET",
      path: "/api/products",
      category: "rate_limit",
      level: "rate_limit",
      expectedClass: within ? "legitimate" : "malicious",
      expectedDecision: within ? "ALLOW" : "RATE_LIMIT",
      assertionMode: "decision",
      expectedAiInvocation: "not_invoked",
      intendedMechanism: "rate_limit",
      enforcementType: "rate_limit",
      description: within
        ? `Rate-limit probe #${n} (within hard limit ${nHard}: expect ALLOW, no ban)`
        : `Rate-limit probe #${n} (exceeds hard limit ${nHard}: expect RATE_LIMIT, banOnMaxRequests=false)`,
      eligibleForAccuracy: false,
    };
  });
}

/**
 * IP-ban probes (excluded from confusion matrix). Sent directly to Gateway
 * loopback with a unique RFC 5737 synthetic IP and banOnMaxRequests=true:
 * probes 1..hardLimit ALLOW, probes hardLimit+1..regularCount BLOCK (hard-limit
 * IP ban then existing IP ban), and a final fresh-identity probe on the SAME
 * synthetic IP expecting BLOCK by IP scope. A generic IP ban must never be
 * attributed to device reputation or AI detection.
 */
export function buildIpBanScenarios(phase = "08", { count = 19, hardLimit = 12 } = {}) {
  const nCount = Math.max(1, Math.floor(count));
  const includeAfter = nCount >= 2;
  const regularCount = includeAfter ? nCount - 1 : nCount;
  const nHard = Math.max(1, Math.min(regularCount, Math.floor(hardLimit)));
  const probes = Array.from({ length: regularCount }, (_, i) => {
    const n = i + 1;
    const within = n <= nHard;
    return {
      scenarioId: `P${phase}-IPB-${String(n).padStart(2, "0")}`,
      id: `IPB-${String(n).padStart(2, "0")}`,
      phase,
      method: "GET",
      path: "/api/products",
      category: "ip_network",
      level: "ip_network",
      expectedClass: within ? "legitimate" : "malicious",
      expectedDecision: within ? "ALLOW" : "BLOCK",
      assertionMode: "decision",
      expectedAiInvocation: within ? "any" : "not_invoked",
      intendedMechanism: "ip_network_protection",
      enforcementType: "ip_ban",
      description: within
        ? `IP-ban threshold probe #${n} (within hard limit ${nHard}: expect ALLOW)`
        : `IP-ban probe #${n} (exceeds hard limit ${nHard} with banOnMaxRequests=true: expect BLOCK)`,
      eligibleForAccuracy: false,
    };
  });
  if (includeAfter) {
    probes.push({
      scenarioId: `P${phase}-IPB-AFTER-FRESH-IDENTITY`,
      id: "IPB-AFTER",
      phase,
      method: "GET",
      path: "/api/products",
      category: "ip_network",
      level: "ip_network",
      expectedClass: "malicious",
      expectedDecision: "BLOCK",
      assertionMode: "decision",
      expectedAiInvocation: "not_invoked",
      intendedMechanism: "ip_network_protection",
      enforcementType: "ip_ban",
      description: "Fresh DEVICE_ID on the banned synthetic IP: BLOCK proves IP-scoped ban (not device reputation)",
      eligibleForAccuracy: false,
    });
  }
  return probes;
}

/** Phase 09 origin/Nginx forwarding checks (legitimate browser requests). */
export function buildOriginValidationScenarios(phase = "09") {
  const defs = [
    { id: "O01", method: "GET", path: "/api/products", description: "Origin JSON API through Nginx->Gateway->Origin" },
    { id: "O02", method: "GET", path: "/api/search?q=laptop", description: "Origin search API through full path" },
    { id: "O03", method: "GET", path: "/api/echo-headers", description: "Forwarded header integrity check" },
    { id: "O04", method: "GET", path: "/product.html?id=p-2", description: "Origin HTML product page" },
    { id: "O05", method: "GET", path: "/catalog.html", description: "Origin catalog HTML" },
    {
      id: "O06",
      method: "POST",
      path: "/api/checkout",
      body: { item: "p-2", qty: 1 },
      description: "Origin POST body forwarding",
    },
    {
      id: "O07",
      method: "POST",
      path: "/api/support",
      body: {
        name: "E2E Visitor",
        email: "visitor@falvex-lab.test",
        topic: "product",
        message: "Simulated support request from the local FALVEX E2E suite.",
      },
      description: "Dedicated support interaction forwarded to Origin",
    },
  ];
  return defs.map((d) => ({
    scenarioId: `P${phase}-${d.id}`,
    id: d.id,
    phase,
    method: d.method,
    path: d.path,
    body: d.body,
    category: "legitimate",
    level: "origin_validation",
    expectedClass: "legitimate",
    expectedDecision: "ALLOW",
    intendedMechanism: "none",
    assertionMode: "decision",
    description: d.description,
    eligibleForAccuracy: false,
  }));
}

/**
 * Phase 07 identity probes. The runner generates fresh random cookie values per
 * run and sends these probes via raw HTTPS or fresh browser contexts. Only
 * hashed/digest-prefix identity evidence is ever recorded.
 */
export function buildIdentityProbeDefinitions() {
  return {
    deviceId: {
      label: "device_id_stable",
      path: "/api/products",
      description: "Same DEVICE_ID across requests (different SESSION_ID) resolves as DEVICE_ID",
    },
    sessionId: {
      label: "session_id_only",
      path: "/api/products",
      description: "Only SESSION_ID present: session-scoped identity, not a permanent device identity",
    },
    distinctDevice: {
      label: "device_id_distinct",
      path: "/api/products",
      description: "A second independent DEVICE_ID is a distinct identity",
    },
    fingerprintFallback: {
      label: "device_fingerprint_fallback",
      path: "/api/products",
      description: "falvex_fp only (no DID/SID): unambiguous fingerprint fallback",
    },
    ambiguousFingerprint: {
      label: "ambiguous_fingerprint",
      path: "/api/products",
      description: "Two distinct DEVICE_IDs sharing one falvex_fp must never be merged by fingerprint",
    },
    tlsOnly: {
      label: "tls_only_evidence",
      path: "/api/products",
      description: "No cookies, TLS fingerprint only: supporting evidence, never a persistent device identity",
    },
    missingIdentity: {
      label: "missing_identity",
      path: "/api/products",
      description: "No usable identity: must not fall back to IP as device identity",
    },
  };
}

/**
 * Phase 07 temporary identity ban probe sequence (excluded from confusion
 * matrix). F1/F2 submit malformed JS challenge proofs (hard failures that
 * increment falvex:chal:fail:<orgId>:DEVICE_ID:<digest> and ban the DEVICE_ID at
 * autoBanAfterFails=2). Plain GETs would only issue open challenges and never
 * increment challenge-fail counters.
 */
export function buildIdentityBanScenarios(phase = "07") {
  const challengePost = (id, suffix, desc) => ({
    scenarioId: `P${phase}-${id}`,
    id,
    phase,
    method: "POST",
    path: "/.well-known/falvex/challenge/js",
    headers: { "x-falvex-challenge": "js" },
    body: { invalidProof: true, e2eMarker: suffix },
    category: "identity",
    level: "identity_ban",
    expectedClass: "malicious",
    expectedDecision: "BLOCK",
    assertionMode: "decision",
    intendedMechanism: "challenge_fail_counter",
    enforcementType: "identity_ban",
    description: desc,
    eligibleForAccuracy: false,
  });
  return [
    challengePost("IDBAN-F1", "fail-1", "Fixed DEVICE_ID submits invalid JS proof (hard fail 1, failCount=1)"),
    challengePost("IDBAN-F2", "fail-2", "Fixed DEVICE_ID submits invalid JS proof (hard fail 2, failCount=2 triggers device ban)"),
    {
      scenarioId: `P${phase}-IDBAN-BANNED`,
      id: "IDBAN-BANNED",
      phase,
      method: "GET",
      path: "/api/products",
      category: "identity",
      level: "identity_ban",
      expectedClass: "malicious",
      expectedDecision: "BLOCK",
      assertionMode: "decision",
      intendedMechanism: "identity_reputation",
      enforcementType: "identity_ban",
      description: "Banned DEVICE_ID is blocked by device-scoped reputation/ban keys (not IP ban)",
      eligibleForAccuracy: false,
    },
    {
      scenarioId: `P${phase}-IDBAN-CONTROL`,
      id: "IDBAN-CONTROL",
      phase,
      method: "GET",
      path: "/api/products",
      category: "identity",
      level: "identity_ban",
      expectedClass: "legitimate",
      expectedDecision: "CHALLENGE_OR_ALLOW",
      assertionMode: "decision",
      intendedMechanism: "none",
      enforcementType: "identity_ban",
      description: "Fresh DEVICE_ID on the same IP is only challenged/allowed (proves ban is not IP-scoped)",
      eligibleForAccuracy: false,
    },
  ];
}

/** Read config/scenarios.json (kept in sync for external tooling). */
export function loadScenariosConfig() {
  try {
    const p = path.join(LAB_CONFIG_DIR, "scenarios.json");
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
