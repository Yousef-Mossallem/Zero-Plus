// security-lab/scripts/e2e/report.mjs
// ==================================================================
// Reporting & metrics for the one authoritative FALVEX E2E runner.
//
// Truthfulness rules enforced here:
//   - Decisions come ONLY from matched Gateway benchmark records (never HTTP
//     status alone).
//   - TP/FN/TN/FP come only from valid, matched detection scenarios
//     (eligibleForAccuracy=true, controlled traffic, scenarioStatus PASS/FAIL,
//     non-enforcement mechanism). Rate-limit, IP-ban, identity-ban and
//     challenge-fail enforcement are reported separately in `enforcement`.
//   - Invalid / blocked / skipped / not-run scenarios are excluded from the
//     confusion matrix and counted explicitly.
//   - Zero denominators produce null in JSON with display "N/A" (never fake 0),
//     and "N/A" in CSV/Markdown. Unobserved values render "UNAVAILABLE".
//   - Overall status is strictly PASS | PARTIAL | FAIL | BLOCKED. Scenario
//     statuses are strictly PASS | FAIL | BLOCKED | SKIPPED | INVALID | NOT_RUN.
//   - Secrets and raw cookie/token values are never written.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import { ensureDir, nowIso, percentileStats, writeJsonFile, TRAFFIC_CLASSES } from "./helpers.mjs";
import { sanitizeConfig, LAB_ROOT } from "./env.mjs";
import { normalizePhaseStatus, SCENARIO_STATUSES, FAILURE_CLASSIFICATIONS } from "./statuses.mjs";

export const PHASE_TITLES = {
  "00": "Environment and configuration validation",
  "01": "Service and topology verification",
  "02": "Dynamic organization and server provisioning",
  "03": "Local website and browser tracking",
  "04": "Baseline traffic (behavior disabled)",
  "05": "Behavior tracking and behavior AI",
  "06": "Clearance enabled/disabled (isolated Gateway processes)",
  "07": "Identity and reputation",
  "08": "Policy, challenge, rate limiting, and IP banning",
  "09": "Nginx, origin forwarding, and request integrity",
  "10": "Events, metrics, policy restoration, and final accounting",
};

export const PHASE_ORDER = ["00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10"];

const MITIGATED = new Set(["BLOCK", "CHALLENGE", "RATE_LIMIT"]);
const ALLOWED = new Set(["ALLOW", "MONITOR"]);
const ENFORCEMENT_MECHANISMS = new Set([
  "rate_limit",
  "ip_network_protection",
  "ip_ban",
  "identity_ban",
  "challenge_fail_counter",
]);
const NON_MEASUREMENT_STATUSES = new Set(["INVALID", "SKIPPED", "NOT_RUN", "BLOCKED"]);

export function phaseStatus(ctx, id) {
  return ctx.phases?.[id]?.status || "NOT_RUN";
}

function isEnforcementEntry(e) {
  return Boolean(e.enforcementType) || ENFORCEMENT_MECHANISMS.has(e.intendedMechanism);
}

// ------------------------------------------------------------------
// Accuracy classification (confusion matrix)
// ------------------------------------------------------------------

export function classifyLedgerEntry(entry) {
  if (entry.eligibleForAccuracy !== true) return null;
  if (entry.trafficClass && entry.trafficClass !== "controlled") {
    return { category: "EXCLUDED_NON_CONTROLLED", reason: `traffic_class_${entry.trafficClass}` };
  }
  if (isEnforcementEntry(entry)) {
    return { category: "EXCLUDED_ENFORCEMENT", reason: "enforcement_mechanism_reported_separately" };
  }
  if (NON_MEASUREMENT_STATUSES.has(entry.scenarioStatus) || entry.phaseContaminated) {
    return { category: "EXCLUDED_SCENARIO_STATUS", reason: entry.scenarioStatus || "PHASE_CONTAMINATED" };
  }
  if (!entry.benchmarkMatch?.matched || !entry.decision) {
    return { category: "EXCLUDED_UNMATCHED", reason: entry.benchmarkMatch?.matched ? "benchmark_without_decision" : "NO_MATCHED_GATEWAY_DECISION" };
  }
  const d = String(entry.decision).toUpperCase();
  const mitigated = MITIGATED.has(d);
  const allowed = ALLOWED.has(d);
  const exp = entry.expectedDecision;
  const expectedClass = entry.expectedClass;

  if (expectedClass === "legitimate") {
    if (exp === "CHALLENGE_OR_ALLOW" || exp === "ALLOW_OR_CHALLENGE") {
      if (allowed || d === "CHALLENGE") {
        return {
          category: "TN",
          reason: d === "CHALLENGE" ? "expected_policy_challenge" : "allowed_as_expected",
          mechanismObserved: d === "CHALLENGE" ? "challenge" : "none",
        };
      }
      if (mitigated) return { category: "FP", reason: `legitimate_${d.toLowerCase()}_under_policy`, mechanismObserved: d.toLowerCase() };
      return { category: "UNEXPECTED_RESULT", reason: `unknown_decision_${d}` };
    }
    if (allowed) return { category: "TN", reason: "allowed_as_expected", mechanismObserved: "none" };
    if (mitigated) return { category: "FP", reason: `legitimate_${d.toLowerCase()}`, mechanismObserved: d.toLowerCase() };
    return { category: "UNEXPECTED_RESULT", reason: `unknown_decision_${d}` };
  }

  if (expectedClass === "malicious") {
    if (mitigated) {
      const observed = d === "CHALLENGE" ? "challenge" : d === "RATE_LIMIT" ? "rate_limit" : "block";
      return { category: "TP", reason: `mitigated_by_${observed}`, mechanismObserved: observed };
    }
    if (allowed) return { category: "FN", reason: `malicious_${d.toLowerCase()}` };
    return { category: "UNEXPECTED_RESULT", reason: `unknown_decision_${d}` };
  }
  return { category: "UNEXPECTED_RESULT", reason: "missing_expected_class" };
}

function r4(n) {
  return n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000;
}

function ratioOrNull(num, den) {
  return den > 0 ? r4(num / den) : null;
}

export function metricsFromCounts(c) {
  const tp = c.TP || 0;
  const fn = c.FN || 0;
  const tn = c.TN || 0;
  const fp = c.FP || 0;
  const precisionDen = tp + fp;
  const recallDen = tp + fn;
  const fprDen = fp + tn;
  const fnrDen = fn + tp;
  const totalDen = tp + fn + tn + fp;
  const precision = ratioOrNull(tp, precisionDen);
  const recall = ratioOrNull(tp, recallDen);
  // F1 computed from unrounded ratios when both denominators exist and P+R>0.
  const pRaw = precisionDen > 0 ? tp / precisionDen : null;
  const rRaw = recallDen > 0 ? tp / recallDen : null;
  const f1 = pRaw != null && rRaw != null && pRaw + rRaw > 0 ? r4((2 * pRaw * rRaw) / (pRaw + rRaw)) : precision === 0 && recall === 0 ? 0 : null;
  const accuracy = ratioOrNull(tp + tn, totalDen);
  const falsePositiveRate = ratioOrNull(fp, fprDen);
  const falseNegativeRate = ratioOrNull(fn, fnrDen);
  const legitimatePassRate = ratioOrNull(tn, fprDen);
  const disp = (v) => (v === null ? "N/A" : v);
  return {
    TP: tp,
    FN: fn,
    TN: tn,
    FP: fp,
    totalClassified: totalDen,
    accuracy,
    precision,
    recall,
    f1,
    falsePositiveRate,
    falseNegativeRate,
    legitimatePassRate,
    display: {
      accuracy: disp(accuracy),
      precision: disp(precision),
      recall: disp(recall),
      f1: disp(f1),
      falsePositiveRate: disp(falsePositiveRate),
      falseNegativeRate: disp(falseNegativeRate),
      legitimatePassRate: disp(legitimatePassRate),
    },
    denominators: {
      accuracy: { formula: "(TP + TN) / (TP + FN + TN + FP)", value: totalDen },
      precision: { formula: "TP / (TP + FP)", value: precisionDen },
      recall: { formula: "TP / (TP + FN)", value: recallDen },
      f1: { formula: "2 * precision * recall / (precision + recall) (unrounded P/R)", value: precision != null || recall != null ? precisionDen + recallDen : 0 },
      falsePositiveRate: { formula: "FP / (FP + TN)", value: fprDen },
      falseNegativeRate: { formula: "FN / (FN + TP)", value: fnrDen },
      legitimatePassRate: { formula: "TN / (TN + FP)", value: fprDen },
    },
  };
}

function emptyCounts() {
  return { TP: 0, FN: 0, TN: 0, FP: 0, UNEXPECTED_RESULT: 0 };
}

function buildDetectionBlock(entries, ctx, { label, status, note = null }) {
  const counts = emptyCounts();
  const excludedByReason = {};
  const excludedByScenarioStatus = {};
  const reasons = {};
  const mechanismCounts = {};
  const rows = [];
  const matrixRows = [];
  for (const entry of entries) {
    const res = classifyLedgerEntry(entry);
    if (!res) continue;
    if (["TP", "FN", "TN", "FP"].includes(res.category)) {
      counts[res.category] += 1;
      if (res.reason) reasons[res.reason] = (reasons[res.reason] || 0) + 1;
      if (res.mechanismObserved) mechanismCounts[res.mechanismObserved] = (mechanismCounts[res.mechanismObserved] || 0) + 1;
      matrixRows.push(entry);
    } else if (res.category === "UNEXPECTED_RESULT") {
      counts.UNEXPECTED_RESULT += 1;
    } else {
      excludedByReason[res.reason || res.category] = (excludedByReason[res.reason || res.category] || 0) + 1;
      const st = NON_MEASUREMENT_STATUSES.has(entry.scenarioStatus) ? entry.scenarioStatus : "EXCLUDED_PRE_DECISION";
      excludedByScenarioStatus[st] = (excludedByScenarioStatus[st] || 0) + 1;
    }
    rows.push({
      requestId: entry.requestId,
      scenarioId: entry.scenarioId,
      phase: entry.phase,
      expectedClass: entry.expectedClass,
      expectedDecision: entry.expectedDecision,
      intendedMechanism: entry.intendedMechanism,
      enforcementType: entry.enforcementType || null,
      actualDecision: entry.decision,
      httpStatus: entry.httpStatus,
      scenarioStatus: entry.scenarioStatus || null,
      classification: entry.classification || null,
      category: res.category,
      inConfusionMatrix: ["TP", "FN", "TN", "FP"].includes(res.category),
      reason: res.reason || null,
      mechanismObserved: res.mechanismObserved || null,
      matchedBy: entry.benchmarkMatch?.matchMethod || null,
    });
  }
  return {
    label,
    status: status || null,
    eligibleScenarios: entries.length,
    confusionMatrixIncluded: matrixRows.length,
    excludedCount: entries.length - matrixRows.length - counts.UNEXPECTED_RESULT,
    counts,
    metrics: metricsFromCounts(counts),
    excludedByReason,
    excludedByScenarioStatus,
    reasons,
    mechanismsObserved: mechanismCounts,
    rows,
    note,
  };
}

export function computeSecurityAccuracy(ctx) {
  const all = ctx.ledger.all();
  const eligible = all.filter((e) => e.eligibleForAccuracy === true);
  const perPhaseRaw = {};
  for (const phaseId of PHASE_ORDER) {
    const list = eligible.filter((e) => e.phase === phaseId);
    if (list.length) perPhaseRaw[phaseId] = list;
  }
  const perPhase = {};
  for (const [phaseId, list] of Object.entries(perPhaseRaw)) {
    if (phaseId === "08") {
      for (const variant of ["strict", "permissive"]) {
        const sub = list.filter((e) => String(e.scenarioId || "").startsWith(`P08-${variant}-`));
        if (sub.length) {
          perPhase[`08-policy-${variant}`] = buildDetectionBlock(sub, ctx, {
            label: `08-policy-${variant}`,
            status: phaseStatus(ctx, "08"),
            note: variant === "strict" ? "Strict policy (challengeAllVisitors=true): legitimate CHALLENGE is expected policy handling (TN)." : null,
          });
        }
      }
      continue;
    }
    perPhase[phaseId] = buildDetectionBlock(list, ctx, { label: phaseId, status: phaseStatus(ctx, phaseId) });
  }

  const overall = buildDetectionBlock(eligible, ctx, {
    label: "all-detection-scenarios",
    status: null,
  });

  // Backward-compatible perPhase shape used by earlier tooling (counts + metrics).
  const compatPerPhase = {};
  for (const [k, block] of Object.entries(perPhase)) {
    compatPerPhase[k] = {
      phase: k,
      status: block.status,
      eligibleRequests: block.eligibleScenarios,
      classifiedRequests: block.confusionMatrixIncluded,
      excludedRequests: block.excludedCount,
      reconciled: block.eligibleScenarios === block.rows.length,
      counts: block.metrics ? { ...block.counts, ...block.excludedByScenarioStatus } : block.counts,
      metrics: block.metrics,
      reasons: block.reasons,
      mechanismsObserved: block.mechanismsObserved,
      rows: block.rows,
      note: block.note,
    };
  }

  return {
    generatedAt: nowIso(),
    note:
      "TP/FN/TN/FP are computed ONLY from valid, matched detection scenarios (eligibleForAccuracy=true, controlled, scenarioStatus PASS/FAIL, non-enforcement). " +
      "Rate-limit, IP-ban, identity-ban and challenge-fail enforcement are excluded and reported in metrics.json enforcement. " +
      "INVALID/SKIPPED/NOT_RUN/BLOCKED and unmatched scenarios are excluded and counted under excludedByReason/excludedByScenarioStatus. " +
      "Zero denominators yield null in JSON and N/A in CSV/Markdown (never fake 0).",
    confusionMatrix: overall.metrics,
    rows: overall.rows.filter((r) => r.inConfusionMatrix),
    excludedCount: overall.excludedCount,
    excludedByReason: overall.excludedByReason,
    excludedByScenarioStatus: overall.excludedByScenarioStatus,
    unexpectedResultCount: overall.metrics ? overall.counts.UNEXPECTED_RESULT : 0,
    perPhaseDetailed: perPhase,
    perPhase: compatPerPhase,
  };
}

// ------------------------------------------------------------------
// Enforcement results (rate limit, IP ban, identity ban, challenge)
// ------------------------------------------------------------------

export function computeEnforcementResults(ctx) {
  const controlled = ctx.ledger.all().filter((e) => e.trafficClass === "controlled");
  const makeBlock = (title, filter) => {
    const list = controlled.filter(filter);
    const byScenarioStatus = {};
    for (const st of SCENARIO_STATUSES) byScenarioStatus[st] = 0;
    const decisions = {};
    let expectationMetCount = 0;
    let validMatched = 0;
    const probes = [];
    for (const e of list) {
      const st = SCENARIO_STATUSES.includes(e.scenarioStatus) ? e.scenarioStatus : "NOT_RUN";
      byScenarioStatus[st] += 1;
      const d = e.decision || "UNKNOWN";
      decisions[d] = (decisions[d] || 0) + 1;
      if (e.benchmarkMatch?.matched && e.decision && !NON_MEASUREMENT_STATUSES.has(st)) validMatched += 1;
      if (e.expectationMet === true) expectationMetCount += 1;
      probes.push({
        requestId: e.requestId,
        scenarioId: e.scenarioId,
        phase: e.phase,
        expectedDecision: e.expectedDecision,
        decision: e.decision,
        httpStatus: e.httpStatus,
        scenarioStatus: st,
        classification: e.classification || null,
        reason: e.scenarioStatusReason || null,
        sourceIpSynthetic: e.sourceIpSynthetic || null,
        rateLimitHeaders: e.rateLimitHeaders || null,
        matchedBy: e.bodyFields?.matchedBy || null,
        failCount: e.bodyFields?.failCount ?? null,
        benchmarkMatched: e.benchmarkMatch?.matched === true,
      });
    }
    return {
      title,
      probes: list.length,
      byScenarioStatus,
      decisions,
      validMatched,
      expectationMet: expectationMetCount,
      passed: list.length > 0 && byScenarioStatus.PASS === list.length,
      status:
        list.length === 0
          ? "SKIPPED"
          : byScenarioStatus.FAIL > 0
            ? "FAIL"
            : byScenarioStatus.PASS === list.length
              ? "PASS"
              : byScenarioStatus.BLOCKED === list.length
                ? "BLOCKED"
                : "PARTIAL",
      probeDetails: probes,
    };
  };
  const rateLimit = makeBlock("Rate limiting (banOnMaxRequests=false)", (e) => e.enforcementType === "rate_limit" || (e.intendedMechanism === "rate_limit" && e.phase === "08"));
  const ipBan = makeBlock("IP-scoped ban (banOnMaxRequests=true, synthetic TEST-NET IP)", (e) => e.enforcementType === "ip_ban" || e.intendedMechanism === "ip_network_protection");
  const identityBan = makeBlock("Identity-scoped ban (challenge failure counter -> DEVICE_ID)", (e) => e.enforcementType === "identity_ban");
  return {
    generatedAt: nowIso(),
    note:
      "Enforcement lifecycle outcomes are reported here separately and are NEVER included in the TP/FN/TN/FP confusion matrix or detection accuracy metrics. " +
      "A generic IP ban is never attributed to device reputation or AI detection; rate-limit results are never contaminated by prior IP bans because each subphase uses its own synthetic RFC 5737 IP and cleans its exact Redis keys immediately.",
    rateLimit,
    ipBan,
    identityBan,
    rateLimitPhase08Status: ctx.artifacts.policyResults?.rateLimit?.status || null,
    ipBanPhase08Status: ctx.artifacts.policyResults?.ipBan?.status || null,
  };
}

// ------------------------------------------------------------------
// Request accounting — 7 exact traffic categories + reconciliation
// ------------------------------------------------------------------

export function classifyReconciliationRecord(r) {
  const p = String(r?.path || r?.pathname || "/").split("?")[0];
  if (p.startsWith("/_falvex/") || p.includes("/behavior/submit") || p.startsWith("/falvex-tracker")) return "tracking";
  if (["/health", "/ready", "/nginx-health"].includes(p)) return "health";
  if (p.startsWith("/internal/")) return "service_internal";
  if (/\.(css|js|png|jpg|svg|ico|woff2?|map)$/.test(p)) return "asset";
  if (r?.correlationId && r.correlationId.includes("-aux-")) return "browser_nav";
  return "unmatched";
}

export function computeRequestAccounting(ctx) {
  const entries = ctx.ledger.all();
  const controlled = entries.filter((e) => e.trafficClass === "controlled");

  const byTrafficClass = {};
  for (const tc of TRAFFIC_CLASSES) byTrafficClass[tc] = entries.filter((e) => e.trafficClass === tc).length;
  // Any legacy/unknown trafficClass strings are surfaced, never hidden.
  const unknownTrafficClasses = entries.filter((e) => !TRAFFIC_CLASSES.includes(e.trafficClass)).map((e) => e.trafficClass);

  const countBy = (list, fn) => {
    const out = {};
    for (const item of list) {
      const key = fn(item);
      out[key] = (out[key] || 0) + 1;
    }
    return out;
  };

  const reachedNginx = entries.filter((e) => e.reachedNginx === true || (e.httpStatus && e.httpStatus > 0 && !e.directToGateway)).length;
  const reachedGateway = entries.filter((e) => e.gatewayReceived === true).length;
  const inspected = entries.filter((e) => e.benchmarkMatch?.matched && e.decision).length;
  const forwardedToOrigin = entries.filter((e) => e.forwardedToOrigin === true || e.originServed === true).length;

  const decisionCounts = countBy(controlled.filter((e) => e.decision), (e) => String(e.decision).toUpperCase());

  const perPhase = {};
  for (const phaseId of PHASE_ORDER) {
    const list = entries.filter((e) => e.phase === phaseId);
    if (!list.length) continue;
    const pClasses = {};
    for (const tc of TRAFFIC_CLASSES) pClasses[tc] = list.filter((e) => e.trafficClass === tc).length;
    perPhase[phaseId] = {
      totalLedgerRequests: list.length,
      byTrafficClass: pClasses,
      controlledSent: list.filter((e) => e.trafficClass === "controlled" && e.dispatched !== false).length,
      controlledMatchedBenchmark: list.filter((e) => e.trafficClass === "controlled" && e.benchmarkMatch?.matched).length,
      controlledScenarioStatus: countBy(list.filter((e) => e.trafficClass === "controlled"), (e) => e.scenarioStatus || "NOT_RUN"),
      inspected: list.filter((e) => e.benchmarkMatch?.matched && e.decision).length,
      decisionsControlled: countBy(list.filter((e) => e.trafficClass === "controlled" && e.decision), (e) => String(e.decision).toUpperCase()),
      matchMethods: countBy(list.filter((e) => e.benchmarkMatch?.matched), (e) => e.benchmarkMatch.matchMethod || "unknown"),
    };
  }

  // Cross-layer reconciliation (never force totals to match).
  const unmatchedBench = Array.isArray(ctx.unmatchedBenchmarkRecords) ? ctx.unmatchedBenchmarkRecords : [];
  const unmatchedBenchByCategory = countBy(unmatchedBench, classifyReconciliationRecord);
  const ledgerRequestIds = new Set(entries.map((e) => e.requestId));
  const matchedCorrelationIds = new Set(
    entries.filter((e) => e.benchmarkMatch?.matched).map((e) => e.benchmarkMatch.record?.correlationId).filter(Boolean),
  );
  // Gateway benchmark records observed across phases (matched + unclaimed captured at match time).
  const observedBenchmarkTotal = matchedCorrelationIds.size + unmatchedBench.length;
  const dbSecurityEvents = ctx.dbEvidence?.available ? ctx.dbEvidence.securityEvents?.total ?? null : null;

  const classifications = [];
  if (unmatchedBenchByCategory.unmatched > 0) {
    classifications.push({
      kind: "gateway_benchmark_without_ledger_request",
      count: unmatchedBenchByCategory.unmatched,
      explanation:
        "Gateway emitted benchmark records without a matching client-ledger correlationId (e.g. browser challenge POSTs not carrying X-FALVEX-Correlation-Id on initial auto-solve, or traffic from another local client on shared Gateway). Investigated by scenario label; totals are not forced to match.",
    });
  }
  const controlledUnmatched = controlled.filter((e) => !e.benchmarkMatch?.matched && e.dispatched !== false);
  if (controlledUnmatched.length > 0) {
    classifications.push({
      kind: "controlled_ledger_without_benchmark_record",
      count: controlledUnmatched.length,
      explanation: "Controlled client requests with no matched Gateway benchmark record (Nginx edge rejection, network error, timeout, or non-emitting code path). Marked INVALID, excluded from security metrics.",
    });
  }

  return {
    generatedAt: nowIso(),
    trafficCategories: TRAFFIC_CLASSES,
    byTrafficClass,
    unknownTrafficClasses: [...new Set(unknownTrafficClasses)],
    budget: {
      max: ctx.ledger.maxBudget,
      used: ctx.ledger.budgetUsed,
      byPhase: ctx.ledger.budgetByPhase,
      exhausted: ctx.ledger.budgetExhausted,
      controlledLedgerEntries: controlled.length,
      expectedControlledRequests: ctx.config.expectedControlledRequests ?? null,
      note: "Only trafficClass === 'controlled' consumes the profile request budget. Browser navigations, static assets, tracking beacons, health checks and service-to-service calls are recorded in their own categories and never consume benchmark budget.",
    },
    trafficAccounting: {
      totalLedgerRequests: entries.length,
      intentionalRequestsSent: controlled.length,
      controlledRequestsSent: controlled.length,
      browserAuxiliaryRequests: byTrafficClass.browser_nav + byTrafficClass.asset,
      browserNavigationRequests: byTrafficClass.browser_nav,
      staticAssetRequests: byTrafficClass.asset,
      trackingRequests: byTrafficClass.tracking,
      internalHealthRequests: byTrafficClass.health,
      serviceToServiceRequests: byTrafficClass.service_internal,
      unmatchedCategoryClientRequests: byTrafficClass.unmatched,
      reachedNginx,
      reachedGateway,
      gatewayReceiptUnknown: entries.filter((e) => (e.reachedNginx === true || e.directToGateway) && e.gatewayReceived !== true).length,
      inspected,
      forwardedToOrigin,
      notReachedGateway: entries.filter((e) => e.networkError && !e.httpStatus).length,
      infrastructureRejected: entries.filter((e) => !e.benchmarkMatch?.matched && e.httpStatus >= 500).length,
    },
    reconciliation: {
      note:
        "Cross-layer reconciliation compares client ledger, Gateway benchmark records, and (when available) Backend security event DB counts. Nginx access logs and AI internal logs are not tailed wholesale on a shared host; discrepancies are classified, never forced to equal totals.",
      layers: {
        clientLedger: { total: entries.length, byTrafficClass },
        clientLedgerControlled: { total: controlled.length, matchedBenchmark: controlled.filter((e) => e.benchmarkMatch?.matched).length },
        gatewayBenchmarkObserved: {
          matchedToControlledLedger: matchedCorrelationIds.size,
          unclaimedRecordsCaptured: unmatchedBench.length,
          unclaimedByCategory: unmatchedBenchByCategory,
          totalCaptured: observedBenchmarkTotal,
          idsSampleOverlapCheck: [...matchedCorrelationIds].filter((id) => !ledgerRequestIds.has(id)).length,
        },
        backendSecurityEventDbRowsForOrg: dbSecurityEvents,
        backendDbNote: "DB securityEvent rows are asynchronous event-logger writes and may exclude dropped/filtered events or lag flushes; compared as corroborating evidence only.",
      },
      discrepancyClassifications: classifications,
    },
    actualDecisions: {
      counts: decisionCounts,
      knownDecisions: Object.values(decisionCounts).reduce((a, b) => a + b, 0),
      unknownDecisionControlled: controlled.filter((e) => !e.decision).length,
      note: "Decisions come only from matched Gateway benchmark records; HTTP status alone is never mapped to a security decision.",
    },
    expectedVsActual: {
      legitimate: {
        allowedAsExpected: controlled.filter((e) => e.expectedClass === "legitimate" && ALLOWED.has(String(e.decision || "").toUpperCase())).length,
        challengedOrBlocked: controlled.filter((e) => e.expectedClass === "legitimate" && MITIGATED.has(String(e.decision || "").toUpperCase())).length,
        neverEvaluated: controlled.filter((e) => e.expectedClass === "legitimate" && !e.decision).length,
      },
      malicious: {
        mitigated: controlled.filter((e) => e.expectedClass === "malicious" && MITIGATED.has(String(e.decision || "").toUpperCase())).length,
        allowedOrForwarded: controlled.filter((e) => e.expectedClass === "malicious" && ALLOWED.has(String(e.decision || "").toUpperCase())).length,
        neverEvaluated: controlled.filter((e) => e.expectedClass === "malicious" && !e.decision).length,
      },
      note: "Covers all controlled ledger entries; confusion matrix metrics in metrics.json restrict to valid matched detection scenarios only.",
    },
    perPhase,
  };
}

// ------------------------------------------------------------------
// Performance & AI accounting
// ------------------------------------------------------------------

function isPerformanceEligible(e) {
  return (
    e.trafficClass === "controlled" &&
    e.benchmarkMatch?.matched === true &&
    Boolean(e.decision) &&
    !NON_MEASUREMENT_STATUSES.has(e.scenarioStatus) &&
    !isEnforcementEntry(e)
  );
}

export function buildLatencyMetrics(ctx) {
  const all = ctx.ledger.all();
  const controlled = all.filter((e) => e.trafficClass === "controlled");
  const perfPool = all.filter(isPerformanceEligible);
  const excludedPerfCount = controlled.length - perfPool.length;

  const summarizePool = (list) => {
    const matched = list.filter((e) => e.benchmarkMatch?.matched);
    const gw = matched.map((e) => e.benchmarkMatch.record?.gatewayTotalMs).filter((v) => typeof v === "number");
    const cl = matched.map((e) => e.clientMs).filter((v) => typeof v === "number");
    const errCount = matched.filter((e) => e.networkError || e.httpStatus >= 500).length;
    const timeoutCount = matched.filter(
      (e) => e.networkError && /timeout|aborted|ETIMEDOUT|AbortError/i.test(String(e.networkError)),
    ).length;
    return {
      populationSize: list.length,
      matchedCount: matched.length,
      gatewayDecisionMs: percentileStats(gw),
      clientObservedMs: percentileStats(cl),
      errorCount: errCount,
      errorRate: matched.length ? r4(errCount / matched.length) : null,
      errorRateDisplay: matched.length ? `${(Math.round((errCount / matched.length) * 10000) / 100).toFixed(2)}%` : "N/A",
      timeoutCount,
      timeoutRate: matched.length ? r4(timeoutCount / matched.length) : null,
      timeoutRateDisplay: matched.length ? `${(Math.round((timeoutCount / matched.length) * 10000) / 100).toFixed(2)}%` : "N/A",
    };
  };

  const aiScope = all.filter((e) => e.benchmarkMatch?.matched && e.decision);
  const aiStatusCounts = {};
  for (const e of aiScope) {
    const s = e.aiInvoked === true ? e.aiStatus || "invoked_unknown_status" : e.aiStatus || "not_invoked";
    aiStatusCounts[s] = (aiStatusCounts[s] || 0) + 1;
  }
  const expectedInvoked = aiScope.filter((e) => e.expectedAiInvocation === "invoked").length;
  const expectedNotInvoked = aiScope.filter((e) => e.expectedAiInvocation === "not_invoked").length;
  const expectedAny = aiScope.length - expectedInvoked - expectedNotInvoked;
  const actualInvoked = aiScope.filter((e) => e.aiInvoked === true).length;
  const aiDecisions = countByLocal(aiScope.filter((e) => e.aiInvoked === true), (e) => e.decision || "UNKNOWN");
  const aiSuccessWhenExpected = aiScope.filter((e) => e.expectedAiInvocation === "invoked" && e.aiInvoked === true && e.aiStatus === "ok").length;
  const finalDecisionCounts = countByLocal(aiScope.filter((e) => e.aiInvoked === true), (e) => e.decision || "UNKNOWN");

  const perPhase = {};
  for (const phaseId of PHASE_ORDER) {
    const list = all.filter((e) => e.phase === phaseId && e.trafficClass === "controlled");
    if (!list.length) continue;
    perPhase[phaseId] = {
      benchmarkControlledNonEnforcement: summarizePool(list.filter(isPerformanceEligible)),
      allMatchedControlledObservational: {
        count: list.filter((e) => e.benchmarkMatch?.matched && e.decision).length,
        gatewayDecisionMs: percentileStats(list.filter((e) => e.benchmarkMatch?.matched).map((e) => e.benchmarkMatch.record?.gatewayTotalMs)),
        clientObservedMs: percentileStats(list.filter((e) => e.benchmarkMatch?.matched).map((e) => e.clientMs)),
      },
    };
  }

  const ai = {
    generatedAt: nowIso(),
    population: "All controlled ledger entries matched to a Gateway benchmark decision (includes enforcement probes for transparency; invocation is counted separately from detection).",
    totalMatchedEntries: aiScope.length,
    expected: {
      invoked: expectedInvoked,
      notInvoked: expectedNotInvoked,
      unconstrainedAny: expectedAny,
      expectedAiInvokedWhenSpecifiedAndMatched: expectedInvoked + expectedNotInvoked,
      expectedVsActualInvocationAgreement: aiScope.filter(
        (e) =>
          (e.expectedAiInvocation === "invoked" && e.aiInvoked === true) ||
          (e.expectedAiInvocation === "not_invoked" && e.aiInvoked === false),
      ).length,
    },
    actual: {
      invoked: actualInvoked,
      notInvoked: aiScope.filter((e) => e.aiInvoked === false).length,
      unknownInvocationFlag: aiScope.filter((e) => e.aiInvoked !== true && e.aiInvoked !== false).length,
      successOk: aiScope.filter((e) => e.aiInvoked === true && e.aiStatus === "ok").length,
      failed: aiScope.filter((e) => e.aiInvoked === true && (e.aiStatus === "failed" || e.aiStatus === "error")).length,
      timeout: aiScope.filter((e) => e.aiInvoked === true && e.aiStatus === "timeout").length,
      shed: aiScope.filter((e) => e.aiInvoked === true && e.aiStatus === "shed").length,
      skipped: aiScope.filter((e) => e.aiInvoked === true && e.aiStatus === "skipped").length,
      otherStatus: aiStatusCounts,
      successWhenExpectedInvoked: aiSuccessWhenExpected,
    },
    latencyAiStageMs: percentileStats(aiScope.filter((e) => e.aiInvoked === true).map((e) => e.aiMs)),
    decisionsWhenInvoked: aiDecisions,
    finalDecisionCountsWhenInvoked: finalDecisionCounts,
    note:
      "AI invocation != AI detection. A request can invoke AI and receive ALLOW (low anomaly score), or be mitigated by an earlier/later mechanism without AI invocation. " +
      "AI latency is the Gateway benchmark aiMs stage; final decision is taken from the Gateway decision, not from aiInvoked alone.",
  };

  const mainPerf = summarizePool(perfPool);
  return {
    generatedAt: nowIso(),
    populationNote:
      "Primary performance percentiles cover ONLY valid, matched, non-enforcement controlled benchmark requests (scenarioStatus PASS/FAIL with matched Gateway decision). " +
      "Browser navigation documents, static assets, tracking beacons, health checks, warm-up navigations, and rate-limit/IP-ban/identity-ban enforcement traffic are excluded.",
    populationSize: mainPerf.populationSize,
    excludedControlledCount: excludedPerfCount,
    gatewayDecisionMs: mainPerf.gatewayDecisionMs,
    clientObservedMs: mainPerf.clientObservedMs,
    errorRate: mainPerf.errorRate,
    errorRateDisplay: mainPerf.errorRateDisplay,
    timeoutRate: mainPerf.timeoutRate,
    timeoutRateDisplay: mainPerf.timeoutRateDisplay,
    // Keep legacy field name for downstream readers, pointing to AI stage latency:
    aiStageMs: ai.latencyAiStageMs,
    ai,
    gatewayRuntimeDeltas: ctx.runtime?.gatewayStatsDelta ?? null,
    perPhase,
  };
}

function countByLocal(list, fn) {
  const out = {};
  for (const item of list) {
    const k = fn(item);
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

// ------------------------------------------------------------------
// Artifact helpers
// ------------------------------------------------------------------

function pickPolicy(policy) {
  if (!policy) return null;
  const keys = [
    "enableBehaviorTracking",
    "behaviorSampleRate",
    "enableJsChallenge",
    "challengeAllVisitors",
    "enableAiAnomaly",
    "allowMaxScore",
    "rateLimitMaxScore",
    "challengeMaxScore",
    "rateLimitRequests",
    "rateLimitWindowSec",
    "maxRequestsPerIp",
    "maxRequestsWindowSec",
    "autoBanAfterFails",
    "temporaryBanMinutes",
    "banOnMaxRequests",
    "permanentBanScore",
  ];
  return Object.fromEntries(keys.map((k) => [k, policy[k] ?? null]));
}

function summarizePhases(ctx) {
  return PHASE_ORDER.map((id) => {
    const p = ctx.phases?.[id];
    const planned = Array.isArray(ctx.config.phases) ? ctx.config.phases.includes(id) : true;
    return {
      phase: id,
      title: PHASE_TITLES[id],
      planned,
      status: normalizePhaseStatus(p?.status || "NOT_RUN"),
      blockedReason: p?.blockedReason || null,
      classification: p?.classification || null,
      summary: p?.summary || null,
      startedAt: p?.startedAt || null,
      finishedAt: p?.finishedAt || null,
    };
  });
}

function buildErrorsAndLimitations(ctx) {
  const controlled = ctx.ledger.all().filter((e) => e.trafficClass === "controlled");
  return {
    generatedAt: nowIso(),
    errors: ctx.errors,
    limitations: ctx.limitations,
    warnings: ctx.validation?.warnings || [],
    nonPassingPhases: summarizePhases(ctx).filter((p) => p.status !== "PASS"),
    scenarioFailures: controlled.filter((e) => e.scenarioStatus === "FAIL").map((e) => ({
      scenarioId: e.scenarioId, requestId: e.requestId, phase: e.phase, reason: e.scenarioStatusReason, classification: e.classification,
    })),
    scenarioInvalidOrBlocked: controlled.filter((e) => ["INVALID", "BLOCKED", "NOT_RUN"].includes(e.scenarioStatus)).map((e) => ({
      scenarioId: e.scenarioId, requestId: e.requestId, phase: e.phase, status: e.scenarioStatus, reason: e.scenarioStatusReason || e.blockedReason,
    })),
  };
}

function buildEnvironmentSummary(ctx) {
  return {
    generatedAt: nowIso(),
    runId: ctx.config.runId,
    configuration: sanitizeConfig(ctx.config),
    validation: ctx.validation,
    runtimeEnvironment: {
      node: process.version,
      platform: process.platform,
      cwd: path.relative(LAB_ROOT, process.cwd()) || ".",
    },
    organization: ctx.org
      ? {
          id: ctx.org.id,
          name: ctx.org.name ?? null,
          slug: ctx.org.slug ?? null,
          sizeProfile: ctx.org.sizeProfile ?? null,
          createdByRun: ctx.tenantCreatedByRun === true,
          createdVsReused: ctx.tenantCreatedByRun ? "created" : "reused",
        }
      : null,
    server: ctx.server
      ? {
          id: ctx.server.id,
          domain: ctx.server.domain,
          trackingId: ctx.server.trackingId,
          setupMode: ctx.server.setupMode ?? null,
          mode: ctx.server.mode ?? null,
          status: ctx.server.status ?? null,
          originIp: ctx.server.originIp ?? null,
          originPort: ctx.server.originPort ?? null,
        }
      : null,
    effectiveRuntime: {
      gatewayBenchmarkEnabled: ctx.runtime?.gatewayBenchmarkEnabled ?? null,
      clearanceModeDetected: ctx.runtime?.clearanceModeDetected ?? null,
      isolatedClearanceProcesses: ctx.artifacts.clearanceResults?.processes
        ? Object.fromEntries(
            Object.entries(ctx.artifacts.clearanceResults.processes).map(([k, v]) => [
              k,
              v
                ? {
                    port: v.port ?? null,
                    configHandshake: v.configHandshake ?? null,
                    started: v.started === true,
                    stopped: v.stopped === true,
                  }
                : null,
            ]),
          )
        : null,
      gatewayFileClearanceEnabled: ctx.config.gatewayFileClearanceEnabled,
      behaviorRolloutMode: ctx.runtime?.behaviorRolloutMode ?? null,
      aiProfile: ctx.config.aiProfile,
    },
  };
}

function buildIssuesMarkdown(ctx, scenariosRollup) {
  const L = [];
  const push = (s = "") => L.push(s);
  push(`# Run Issues, Limitations & Classifications — \`${ctx.config.runId}\``);
  push("");
  push(`- Profile: **${ctx.config.profile || "custom"}**`);
  push(`- Overall status: **${ctx.overallStatus || "PARTIAL"}**`);
  push(`- Classification: \`${ctx.overallClassification || "n/a"}\``);
  push(`- Reason: ${ctx.overallStatusReason || ""}`);
  push("");
  push(`> Harness, configuration, infrastructure, or missing-evidence failures are classified separately from product security defects (\`classification\` field).`);
  push("");

  push(`## Errors`);
  push("");
  if (ctx.errors.length) for (const e of ctx.errors) push(`- **[${e.phase || "run"}]** ${String(e.message).replace(/\r?\n/g, " ").slice(0, 400)}`);
  else push(`- None.`);
  push("");

  push(`## Limitations and configuration warnings`);
  push("");
  if (ctx.limitations.length) for (const l of ctx.limitations) push(`- **[${l.phase || "run"}]** ${String(l.message).replace(/\r?\n/g, " ").slice(0, 400)}`);
  else push(`- No explicit limitations recorded.`);
  for (const w of ctx.validation?.warnings || []) push(`- **[config warning]** ${String(w).replace(/\r?\n/g, " ").slice(0, 400)}`);
  push("");

  const byCls = {};
  for (const s of scenariosRollup.scenarios || []) {
    if (s.classification) byCls[s.classification] = (byCls[s.classification] || 0) + 1;
  }
  push(`## Scenario outcomes requiring attention (non-PASS)`);
  push("");
  push(`Classification histogram: ${JSON.stringify(byCls)}`);
  push("");
  const nonPass = (scenariosRollup.scenarios || []).filter((s) => s.status !== "PASS");
  if (!nonPass.length) {
    push(`- No non-PASS scenarios among planned or dispatched scenarios.`);
  } else {
    push(`| Scenario | Phase | Status | Classification | Reason |`);
    push(`|---|---|---|---|---|`);
    for (const s of nonPass.slice(0, 500)) {
      push(`| \`${s.scenarioId}\` | ${s.phase} | ${s.status} | ${s.classification || "n/a"} | ${String(s.reason || "").replace(/\|/g, "\\|").slice(0, 200)} |`);
    }
    if (nonPass.length > 500) push(`\n_…and ${nonPass.length - 500} more (see \`scenarios.json\`)._`);
  }
  push("");

  push(`## Non-PASS phases`);
  push("");
  const nonPassPhases = summarizePhases(ctx).filter((p) => p.status !== "PASS");
  if (!nonPassPhases.length) push(`- None.`);
  for (const p of nonPassPhases) {
    push(`- **Phase ${p.phase} (${p.title})** — \`${p.status}\`${p.planned ? "" : " (not in planned phase list)"}${p.blockedReason ? ` — reason: ${p.blockedReason}` : ""}${p.summary ? ` — ${String(p.summary).slice(0, 240)}` : ""}`);
  }
  push("");
  return L.join("\n");
}

function csvEscape(val) {
  if (val === null || val === undefined) return "";
  const s = String(val);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function buildMetricsCsv(metrics, latency, accounting) {
  const rows = [["section", "scope", "metric", "value", "numerator_or_count", "denominator", "unit", "notes"]];
  const addMetric = (scope, key, m, num, den) => {
    rows.push(["detection", scope, key, m.display?.[key] ?? (m[key] === null ? "N/A" : m[key]), num ?? "", den ?? "", "ratio", m.denominators?.[key]?.formula || ""]);
  };
  const addBlock = (scope, block) => {
    rows.push(["confusion_matrix", scope, "TP", block.TP, "", "", "count", ""]);
    rows.push(["confusion_matrix", scope, "FN", block.FN, "", "", "count", ""]);
    rows.push(["confusion_matrix", scope, "TN", block.TN, "", "", "count", ""]);
    rows.push(["confusion_matrix", scope, "FP", block.FP, "", "", "count", ""]);
    addMetric(scope, "accuracy", block, block.TP + block.TN, block.totalClassified);
    addMetric(scope, "precision", block, block.TP, block.denominators.precision.value);
    addMetric(scope, "recall", block, block.TP, block.denominators.recall.value);
    addMetric(scope, "f1", block, "", "", "ratio");
    addMetric(scope, "falsePositiveRate", block, block.FP, block.denominators.falsePositiveRate.value);
    addMetric(scope, "falseNegativeRate", block, block.FN, block.denominators.falseNegativeRate.value);
    addMetric(scope, "legitimatePassRate", block, block.TN, block.denominators.legitimatePassRate.value);
  };
  addBlock("all-valid-detection", metrics.confusionMatrix);
  for (const [scope, block] of Object.entries(metrics.perPhaseDetailed || {})) addBlock(scope, block.metrics);

  for (const kind of ["rateLimit", "ipBan", "identityBan"]) {
    const e = metrics.enforcement?.[kind];
    if (!e) continue;
    rows.push(["enforcement", kind, "probes", e.probes, "", "", "count", "Excluded from confusion matrix"]);
    for (const st of SCENARIO_STATUSES) rows.push(["enforcement", kind, `status_${st}`, e.byScenarioStatus[st] || 0, "", "", "count", ""]);
  }

  const pushPerf = (scope, gw, cl, errRate, timeoutRate, count) => {
    rows.push(["performance_gateway_ms", scope, "count", gw.count, count, "", "count", "Valid matched controlled non-enforcement benchmark requests"]);
    for (const k of ["mean", "min", "max", "p50", "p95", "p99"]) {
      rows.push(["performance_gateway_ms", scope, k, gw[k] === null ? "N/A" : gw[k], gw.count, "", "ms", gw.count === 0 ? "N/A: zero sample count" : ""]);
    }
    for (const k of ["mean", "min", "max", "p50", "p95", "p99"]) {
      rows.push(["performance_client_ms", scope, k, cl[k] === null ? "N/A" : cl[k], cl.count, "", "ms", cl.count === 0 ? "N/A: zero sample count" : ""]);
    }
    rows.push(["performance_rates", scope, "errorRate", errRate == null ? "N/A" : errRate, "", count, "ratio", errRate == null ? "N/A: zero denominator" : ""]);
    rows.push(["performance_rates", scope, "timeoutRate", timeoutRate == null ? "N/A" : timeoutRate, "", count, "ratio", timeoutRate == null ? "N/A: zero denominator" : ""]);
  };
  pushPerf("valid-controlled-benchmark", latency.gatewayDecisionMs, latency.clientObservedMs, latency.errorRate, latency.timeoutRate, latency.populationSize);

  const ai = latency.ai;
  for (const [k, v] of Object.entries(ai.actual)) {
    if (typeof v === "number") rows.push(["ai_accounting", "all", k, v, "", "", "count", "AI invocation is not equivalent to detection"]);
  }
  rows.push(["ai_accounting", "all", "expectedInvoked", ai.expected.invoked, "", "", "count", ""]);

  for (const tc of TRAFFIC_CLASSES) {
    rows.push(["traffic_accounting", "all", tc, accounting.byTrafficClass[tc] || 0, "", "", "count", "Seven traffic categories; only 'controlled' consumes profile budget"]);
  }
  rows.push(["traffic_accounting", "all", "budgetUsed", accounting.budget.used, "", accounting.budget.max, "count", ""]);
  return rows.map((r) => r.map(csvEscape).join(",")).join("\n") + "\n";
}

function fmt(v, suffix = "") {
  if (v === null || v === undefined) return "N/A";
  return `${v}${suffix}`;
}
function fmtUnavail(v) {
  if (v === null || v === undefined) return "UNAVAILABLE";
  return String(v);
}
function fmtPct(v) {
  return v === null || v === undefined ? "N/A" : `${(v * 100).toFixed(2)}%`;
}

function renderMarkdown(ctx, artifacts, metricsBundle) {
  const L = [];
  const push = (s = "") => L.push(s);
  const status = ctx.overallStatus || "PARTIAL";
  const summary = artifacts["summary.json"];
  const env = artifacts["environment-summary.json"];
  const accounting = artifacts["request-accounting.json"];
  const latency = metricsBundle.performance;
  const accuracy = metricsBundle.accuracyFull;
  const enforcement = metricsBundle.enforcement;
  const ai = latency.ai;
  const behavior = artifacts["behavior-results.json"];
  const clearance = artifacts["clearance-results.json"];
  const identity = artifacts["identity-reputation-results.json"];
  const policy = artifacts["policy-results.json"];
  const challenge = artifacts["challenge-results.json"];
  const origin = artifacts["origin-validation.json"];
  const tracking = artifacts["tracking-verification.json"];
  const events = artifacts["events-metrics.json"];

  push(`# FALVEX — FULL E2E REPORT`);
  push("");
  push(`- **Run ID:** \`${ctx.config.runId}\``);
  push(`- **Profile:** \`${ctx.config.profile || "custom"}\` (${ctx.config.profileDefinition?.description || "custom phase selection"})`);
  push(`- **Generated:** ${nowIso()}`);
  push(`- **Overall verdict:** **${status}**`);
  push(`- **Verdict reason:** ${ctx.overallStatusReason || ""}`);
  push(`- **Scope statement:** ${summary.scopeStatement}`);
  push("");
  push(`> Layers: Layer 3 real E2E through Nginx -> Gateway -> Backend/AI/Redis/PostgreSQL -> Origin (except direct loopback synthetic-IP probes to Gateway and direct isolated-process Clearance probes, each labeled explicitly). Layer 0/1/2 results are recorded in \`layers\` below only when actually executed and linked to this run — never fabricated.`);
  push(`- **Layers record:** ${JSON.stringify(summary.layers)}`);
  push("");

  push(`## 1. Phase status (exact phase statuses)`);
  push("");
  push(`| Phase | Title | Planned | Status | Summary / blocked reason |`);
  push(`|---|---|---|---|---|`);
  for (const p of summarizePhases(ctx)) {
    const text = `${p.blockedReason ? `[${p.blockedReason}] ` : ""}${p.summary || ""}`.replace(/\|/g, "\\|");
    push(`| ${p.phase} | ${p.title} | ${p.planned ? "yes" : "no"} | **${p.status}** | ${text.slice(0, 240)} |`);
  }
  push("");

  push(`## 2. Scenario execution states`);
  push("");
  push(`Scenario statuses use the exact set \`PASS, FAIL, BLOCKED, SKIPPED, INVALID, NOT_RUN\` (never PARTIAL/NOT_EVALUATED):`);
  push("");
  push(`| Status | Count |`);
  push(`|---|---:|`);
  for (const [k, v] of Object.entries(summary.scenarioStatuses)) push(`| ${k} | ${v} |`);
  push("");
  push(`Failure classifications: \`${JSON.stringify(summary.classifications)}\`. Product security defects: **${summary.productDefects}**; harness/config/infrastructure non-product failures: **${summary.harnessOrConfigFailures}**.`);
  push("");

  push(`## 3. Environment & provisioning`);
  push("");
  push(`| Item | Value |`);
  push(`|---|---|`);
  push(`| Organization | ${env.organization ? `\`${env.organization.id}\` (${env.organization.createdVsReused})` : "UNAVAILABLE"} |`);
  push(`| Server | ${env.server ? `\`${env.server.id}\` (\`${env.server.domain}\`)` : "UNAVAILABLE"} |`);
  push(`| Public base URL | \`${ctx.config.publicBaseUrl}\` |`);
  push(`| Gateway file hint CLEARANCE_ENABLED | ${fmtUnavail(env.effectiveRuntime.gatewayFileClearanceEnabled)} (never authoritative; see isolated processes below) |`);
  push(`| Isolated Clearance processes | \`${JSON.stringify(env.effectiveRuntime.isolatedClearanceProcesses)}\` |`);
  push(`| Behavior mode / rollout | \`${ctx.config.behaviorMode}\` / \`${fmtUnavail(env.effectiveRuntime.behaviorRolloutMode)}\` |`);
  push(`| Policy restoration | \`${JSON.stringify(summary.policyRestoration || null)}\` |`);
  push("");

  push(`## 4. Request accounting (7 traffic categories)`);
  push("");
  push(`| Traffic category | Count |`);
  push(`|---|---:|`);
  for (const tc of TRAFFIC_CLASSES) push(`| \`${tc}\` | ${accounting.byTrafficClass[tc] || 0} |`);
  push("");
  push(`- **Controlled benchmark budget:** used **${accounting.budget.used}** / max **${accounting.budget.max}** (expected estimate ${fmtUnavail(accounting.budget.expectedControlledRequests)}). Only \`controlled\` consumes budget.`);
  push(`- **Decisions of controlled entries (from Gateway benchmark only):** ${JSON.stringify(accounting.actualDecisions.counts)}`);
  push(`- **Reconciliation (not forced to match):** \`${JSON.stringify(accounting.reconciliation.layers.gatewayBenchmarkObserved)}\`; DB securityEvent rows for org: ${fmtUnavail(accounting.reconciliation.layers.backendSecurityEventDbRowsForOrg)}.`);
  for (const c of accounting.reconciliation.discrepancyClassifications) {
    push(`  - Discrepancy \`${c.kind}\` (count=${c.count}): ${c.explanation}`);
  }
  push("");

  push(`## 5. Detection metrics (confusion matrix — enforcement excluded)`);
  push("");
  const cm = accuracy.confusionMatrix;
  push(`Valid matched detection scenarios in confusion matrix: **${cm.totalClassified}**; excluded from matrix: **${accuracy.excludedCount}** (by scenario state: \`${JSON.stringify(accuracy.excludedByScenarioStatus)}\`).`);
  push("");
  push(`| Scope | TP | FN | TN | FP | Accuracy | Precision | Recall | F1 | FPR | FNR | Legitimate Pass Rate |`);
  push(`|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
  const pushRow = (label, b) => {
    const m = b.metrics || b;
    push(`| ${label} | ${m.TP} | ${m.FN} | ${m.TN} | ${m.FP} | ${fmtPct(m.accuracy)} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmt(m.f1)} | ${fmtPct(m.falsePositiveRate)} | ${fmtPct(m.falseNegativeRate)} | ${fmtPct(m.legitimatePassRate)} |`);
  };
  pushRow("all-valid-detection", accuracy.perPhaseDetailed ? { metrics: cm } : { metrics: cm });
  for (const [label, b] of Object.entries(accuracy.perPhaseDetailed || {})) pushRow(label, b);
  push("");
  push(`Zero denominators render as **N/A** (never fake 0). Legitimate Pass Rate = TN / (TN + FP).`);
  push("");

  push(`## 6. Enforcement results (reported separately — never in confusion matrix)`);
  push("");
  push(`| Mechanism | Probes | PASS | FAIL | INVALID | BLOCKED | Status |`);
  push(`|---|---:|---:|---:|---:|---:|---|`);
  for (const [key, label] of [["rateLimit", "Rate limiting"], ["ipBan", "IP-scoped ban"], ["identityBan", "Identity ban"]]) {
    const e = enforcement[key];
    push(`| ${label} | ${e.probes} | ${e.byScenarioStatus.PASS || 0} | ${e.byScenarioStatus.FAIL || 0} | ${e.byScenarioStatus.INVALID || 0} | ${e.byScenarioStatus.BLOCKED || 0} | ${e.status} |`);
  }
  push("");

  push(`## 7. Performance (valid matched controlled non-enforcement benchmark requests only)`);
  push("");
  const gw = latency.gatewayDecisionMs;
  const cl = latency.clientObservedMs;
  push(`Population: **${latency.populationSize}** valid matched controlled requests (excluded ${latency.excludedControlledCount} controlled entries from rate-limit/IP-ban/unmatched/invalid categories).`);
  push("");
  push(`| Metric | Count | Mean (ms) | Min (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) |`);
  push(`|---|---:|---:|---:|---:|---:|---:|---:|`);
  push(`| Gateway decision (benchmark) | ${gw.count} | ${fmt(gw.mean)} | ${fmt(gw.min)} | ${fmt(gw.p50)} | ${fmt(gw.p95)} | ${fmt(gw.p99)} | ${fmt(gw.max)} |`);
  push(`| Client observed | ${cl.count} | ${fmt(cl.mean)} | ${fmt(cl.min)} | ${fmt(cl.p50)} | ${fmt(cl.p95)} | ${fmt(cl.p99)} | ${fmt(cl.max)} |`);
  push("");
  push(`- Error rate: **${latency.errorRateDisplay}**; timeout rate: **${latency.timeoutRateDisplay}** (N/A when population is 0).`);
  push("");

  push(`## 8. AI accounting (invocation != detection)`);
  push("");
  push(`- Population (matched controlled benchmark decisions): ${ai.totalMatchedEntries}`);
  push(`- Expected invocation: invoked=${ai.expected.invoked}, not_invoked=${ai.expected.notInvoked}, any=${ai.expected.unconstrainedAny}`);
  push(`- Actual invocation: invoked=${ai.actual.invoked}, not_invoked=${ai.actual.notInvoked}, unknown=${ai.actual.unknownInvocationFlag}`);
  push(`- AI outcomes when invoked: ok=${ai.actual.successOk}, failed=${ai.actual.failed}, timeout=${ai.actual.timeout}, shed=${ai.actual.shed}, skipped=${ai.actual.skipped}`);
  push(`- AI stage latency (aiMs): count=${ai.latencyAiStageMs.count}, mean=${fmt(ai.latencyAiStageMs.mean)}, p50=${fmt(ai.latencyAiStageMs.p50)}, p95=${fmt(ai.latencyAiStageMs.p95)}, p99=${fmt(ai.latencyAiStageMs.p99)}`);
  push(`- Final Gateway decisions when AI invoked: \`${JSON.stringify(ai.finalDecisionCountsWhenInvoked)}\``);
  push(`- Note: ${ai.note}`);
  push("");

  push(`## 9. Behavior & tracking (pipeline stages kept separate)`);
  push("");
  if (tracking) {
    push(`- Script delivered: **${tracking.scriptDelivery?.delivered === true}** (stale trackingIds: ${JSON.stringify(tracking.scriptDelivery?.staleIds || [])})`);
    const ts = tracking.telemetryStates || {};
    push(`- Telemetry states: scriptDelivered=${ts.trackingScriptDelivered}, generated=${ts.telemetryGenerated}, submittedToGateway=${ts.telemetrySubmittedToGateway}, gatewayDeliveredBatchesDelta=${fmtUnavail(ts.gatewayDeliveredBatchesDelta)}, backendStoredBatchesDelta=${fmtUnavail(ts.backendStoredBatchesDelta)}, backendPersistedVerified=${fmtUnavail(ts.backendPersistedVerified)}`);
    push(`- Note: ${ts.note || ""}`);
  } else push(`- Phase 03 tracking not run.`);
  if (behavior && behavior.model) {
    push(`- Behavior phase status: **${behavior.status || "NOT_RUN"}**; rollout=${fmtUnavail(behavior.model.rolloutMode)}, modelReady=${fmtUnavail(behavior.model.modelReady)}, nSamples=${fmtUnavail(behavior.model.nSamples)} (never manufactured).`);
    push(`- Shadow invariance: **${behavior.shadowInvariance?.result || "NOT_EVALUATED"}** — ${behavior.shadowInvariance?.reason || ""} (${behavior.shadowInvariance?.comparedScenarios ?? 0} pairs compared)`);
    if (behavior.shadowInvariance?.diffs?.length) {
      for (const d of behavior.shadowInvariance.diffs.slice(0, 20)) {
        push(`  - Diff pair catalog \`${d.catalogId || d.scenarioId}\`: disabled scenario=\`${d.scenarioIdDisabled}\` (request=\`${d.requestIdDisabled}\`, corr=\`${d.correlationIdDisabled}\`) decision=${d.disabledDecision}; enabled scenario=\`${d.scenarioIdEnabled}\` (request=\`${d.requestIdEnabled}\`, corr=\`${d.correlationIdEnabled}\`) decision=${d.enabledDecision}`);
      }
    }
  } else {
    push(`- Phase 05 behavior: **${behavior?.status || "NOT_RUN"}** (${behavior?.reason || "not run"}) — reported honestly, never as passing.`);
  }
  push("");

  push(`## 10. Clearance enabled / disabled (independent Gateway processes)`);
  push("");
  if (clearance) {
    push(`- Orchestration mode: \`${clearance.orchestration || "unknown"}\`; isolated process configs verified via child config handshake (\`config.clearance.enabled\`).`);
    push(`- Processes summary: \`${JSON.stringify(env.effectiveRuntime.isolatedClearanceProcesses)}\``);
    for (const mode of ["enabled", "disabled"]) {
      const m = clearance.modes?.[mode];
      push(`### Clearance ${mode.toUpperCase()} — ${m?.status || "NOT_RUN"}`);
      if (m?.blockedReason) push(`- Blocked reason: \`${m.blockedReason}\``);
      if (m?.checks) {
        const checks = Object.fromEntries(Object.entries(m.checks).filter(([k]) => !["nav", "collector"].includes(k)));
        push(`- Checks: \`${JSON.stringify(checks).slice(0, 1400)}\``);
      }
      push("");
    }
  } else push(`- Phase 06 not run.`);
  push("");

  push(`## 11. Identity, policy, challenge, origin`);
  push("");
  if (identity) {
    push(`- Identity phase status: **${identity.status || "NOT_RUN"}**`);
    push(`- Checks: \`${JSON.stringify(identity.checks || {}).slice(0, 600)}\``);
  }
  if (policy) {
    push(`- Policy propagation evidence entries: ${(policy.propagationEvidence || []).length}; subphases: ${Object.entries(policy.subphases || {}).map(([k, v]) => `${k}=${v.status}`).join(", ")}`);
  }
  if (challenge) push(`- Challenge lifecycle: **${challenge.status || "NOT_RUN"}** (checks: \`${JSON.stringify(challenge.checks || {}).slice(0, 600)}\`)`);
  if (origin) push(`- Origin validation: **${origin.status || "NOT_RUN"}**; forwarding=\`${JSON.stringify(origin.forwarding || {}).slice(0, 500)}\`; scenarios=${origin.scenarios?.length ?? 0}`);
  push("");

  push(`## 12. Events, database & policy restoration`);
  push("");
  if (events?.dbEvidence?.available) {
    const db = events.dbEvidence;
    push(`- Security events (org ${ctx.org?.id || "n/a"}): total=${db.securityEvents?.total}, byDecision=\`${JSON.stringify(db.securityEvents?.byDecision || {})}\`, organizationScoped=${db.securityEvents?.organizationScoped}`);
    push(`- Reputation rows: total=${db.reputation?.rows}, canonicalRows=${db.reputation?.canonicalRows}, legacyRows=${db.reputation?.legacyRows} (legacyIpRows=${db.reputation?.legacyIpRows}, never treated as device bans), canonical IP-shaped subjectKeys=${db.reputation?.ipValuedSubjectKeys}`);
  } else {
    push(`- DB evidence unavailable: \`${events?.dbEvidence?.reason || "not collected"}\`.`);
  }
  push(`- Policy restoration detail: \`${JSON.stringify(ctx.policyRestoration || ctx.artifacts.policyRestoration || null).slice(0, 1000)}\``);
  push("");

  push(`## 13. Errors and limitations`);
  push("");
  if (!ctx.errors.length && !ctx.limitations.length) push(`- None recorded in runner error list (see \`issues.md\` for scenario-level classifications).`);
  for (const e of ctx.errors) push(`- ERROR [${e.phase || "run"}]: ${String(e.message).slice(0, 300)}`);
  for (const l of ctx.limitations) push(`- LIMITATION [${l.phase || "run"}]: ${String(l.message).slice(0, 300)}`);
  push("");

  push(`## 14. Artifacts in this run directory`);
  push("");
  push(`See \`summary.json\` \`artifacts\` array for the exact written file list (includes summary.json, phases.json, metrics.json, metrics.csv, request-ledger.jsonl, issues.md, environment-summary.json, organization-server.json, report.md and detailed phase/metric files).`);
  push("");
  push(`_Generated by security-lab/scripts/e2e/report.mjs. N/A = zero denominator; UNAVAILABLE = value not observable in this run._`);
  push("");
  return L.join("\n");
}

export function buildReportArtifacts(ctx) {
  const accuracyFull = computeSecurityAccuracy(ctx);
  const enforcement = computeEnforcementResults(ctx);
  const accounting = computeRequestAccounting(ctx);
  const latency = buildLatencyMetrics(ctx);

  const rollup = ctx.overallVerdict?.scenarioRollup || ctx.scenarioRollup || { counts: {}, classifications: {}, scenarios: [] };
  const scenarioStatuses = Object.fromEntries(SCENARIO_STATUSES.map((s) => [s, rollup.counts?.[s] || 0]));
  const classifications = {};
  for (const c of FAILURE_CLASSIFICATIONS) {
    if (rollup.classifications?.[c]) classifications[c] = rollup.classifications[c];
  }

  const plannedPhases = Array.isArray(ctx.config.phases) ? ctx.config.phases : PHASE_ORDER;
  const fullMatrixCoverage =
    ctx.config.profile === "comprehensive" &&
    plannedPhases.length === PHASE_ORDER.length &&
    ctx.config.clearanceModes?.length === 2 &&
    ctx.config.behaviorMode !== "disabled";
  const scopeStatement = fullMatrixCoverage
    ? "Comprehensive profile executed across all 11 phases with both clearance modes: overall verdict covers the full selected matrix scope (see non-PASS scenarios above for exact outcomes)."
    : `Profile "${ctx.config.profile || "custom"}" selected a bounded subset of catalog scenarios (${accounting.budget.used} controlled requests used). A PASS verdict (if earned) applies ONLY to that planned profile scope and is NOT a full-matrix/comprehensive pass.`;

  const phasesSummary = summarizePhases(ctx);
  const policyRestoration = ctx.policyRestoration || ctx.artifacts.policyRestoration || null;
  const layerEvidence = ctx.layerEvidence || {
    note: "Layer 0/1/2 are executed via --validate-config / --layer flags (their reports live in their own result folders). Only layers explicitly recorded here were run as part of this run.",
    layer0: ctx.layer0Result || null,
    layer1: ctx.layerEvidenceDetails?.layer1 || null,
    layer2: ctx.layerEvidenceDetails?.layer2 || null,
    layer3: { status: ctx.overallStatus || "PARTIAL", profile: ctx.config.profile, realE2eThroughNginx: true },
  };

  const metricsPayload = {
    generatedAt: nowIso(),
    runId: ctx.config.runId,
    profile: ctx.config.profile || null,
    scopeStatement,
    detection: {
      confusionMatrix: accuracyFull.confusionMatrix,
      perPhase: Object.fromEntries(Object.entries(accuracyFull.perPhaseDetailed || {}).map(([k, b]) => [k, b.metrics])),
      perPhaseDetailed: accuracyFull.perPhaseDetailed,
      rows: accuracyFull.rows,
      excludedCount: accuracyFull.excludedCount,
      excludedByReason: accuracyFull.excludedByReason,
      excludedByScenarioStatus: accuracyFull.excludedByScenarioStatus,
      unexpectedResultCount: accuracyFull.unexpectedResultCount,
      note: accuracyFull.note,
    },
    enforcement,
    performance: latency,
    ai: latency.ai,
    scenarioStatusCounts: scenarioStatuses,
    classifications,
  };

  const summary = {
    generatedAt: nowIso(),
    runId: ctx.config.runId,
    startedAt: ctx.startedAt,
    finishedAt: ctx.finishedAt || nowIso(),
    profile: ctx.config.profile || null,
    profileDescription: ctx.config.profileDefinition?.description || null,
    profileRequestRange: ctx.config.profileRequestRange || null,
    scopeStatement,
    fullCatalogComprehensiveScope: fullMatrixCoverage,
    overallStatus: ctx.overallStatus,
    overallStatusReason: ctx.overallStatusReason || null,
    overallClassification: ctx.overallClassification || null,
    scenarioStatuses,
    classifications,
    productDefects: rollup.productDefects ?? 0,
    harnessOrConfigFailures: rollup.harnessOrConfigFailures ?? 0,
    phaseStatuses: Object.fromEntries(phasesSummary.map((p) => [p.phase, p.status])),
    layers: layerEvidence,
    requestBudget: {
      max: ctx.ledger.maxBudget,
      used: ctx.ledger.budgetUsed,
      expectedControlledRequests: ctx.config.expectedControlledRequests ?? null,
      byTrafficClass: accounting.byTrafficClass,
    },
    detectionSummary: {
      confusionMatrix: accuracyFull.confusionMatrix,
      excludedFromConfusionMatrix: accuracyFull.excludedCount,
    },
    enforcementSummary: {
      rateLimit: enforcement.rateLimit.status,
      ipBan: enforcement.ipBan.status,
      identityBan: enforcement.identityBan.status,
    },
    policyRestoration,
    organization: ctx.org
      ? { id: ctx.org.id, createdByRun: ctx.tenantCreatedByRun === true, createdVsReused: ctx.tenantCreatedByRun ? "created" : "reused" }
      : { createdVsReused: "unknown" },
    server: ctx.server ? { id: ctx.server.id, domain: ctx.server.domain } : null,
    artifacts: [], // filled below
  };

  const phasesPayload = {
    generatedAt: nowIso(),
    runId: ctx.config.runId,
    profile: ctx.config.profile || null,
    overallStatus: ctx.overallStatus,
    plannedPhases,
    phases: phasesSummary,
  };

  const ledgerAll = ctx.ledger.all();
  const jsonlLines = ledgerAll.map((e) => JSON.stringify(safeLedgerEntryForDisk(e)));
  if (!jsonlLines.length) jsonlLines.push(JSON.stringify({ recordType: "ledger_meta", runId: ctx.config.runId, entries: 0 }));

  const issuesMd = buildIssuesMarkdown(ctx, rollup);

  const csv = buildMetricsCsv(
    { confusionMatrix: accuracyFull.confusionMatrix, perPhaseDetailed: accuracyFull.perPhaseDetailed, enforcement },
    latency,
    accounting,
  );

  const artifacts = {
    "summary.json": summary,
    "phases.json": phasesPayload,
    "metrics.json": metricsPayload,
    "metrics.csv": csv,
    "request-ledger.jsonl": jsonlLines.join("\n") + "\n",
    "issues.md": issuesMd,
    "scenarios.json": {
      generatedAt: nowIso(),
      runId: ctx.config.runId,
      profile: ctx.config.profile || null,
      statusSet: SCENARIO_STATUSES,
      counts: scenarioStatuses,
      classifications,
      scenarios: rollup.scenarios || [],
    },
    "run-manifest.json": {
      runId: ctx.config.runId,
      startedAt: ctx.startedAt,
      finishedAt: ctx.finishedAt || nowIso(),
      overallStatus: ctx.overallStatus,
      overallStatusReason: ctx.overallStatusReason || null,
      configuration: sanitizeConfig(ctx.config),
      validation: { ok: ctx.validation?.ok, errors: ctx.validation?.errors || [], warnings: ctx.validation?.warnings || [] },
      phases: phasesSummary,
      cleanup: ctx.cleanup || null,
      policyRestoration,
    },
    "environment-summary.json": buildEnvironmentSummary(ctx),
    "service-health.json": ctx.artifacts.serviceHealth || { available: false, reason: "PHASE_01_NOT_RUN" },
    "organization-server.json": ctx.artifacts.organizationServer || { available: false, reason: "PHASE_02_NOT_RUN" },
    "tracking-verification.json": ctx.artifacts.trackingVerification || { available: false, reason: "PHASE_03_NOT_RUN" },
    "behavior-results.json": ctx.artifacts.behaviorResults || { status: "NOT_RUN", note: "Phase 05 not run" },
    "clearance-results.json": ctx.artifacts.clearanceResults || { status: "NOT_RUN", note: "Phase 06 not run" },
    "identity-reputation-results.json": ctx.artifacts.identityResults || { status: "NOT_RUN", note: "Phase 07 not run" },
    "policy-results.json": ctx.artifacts.policyResults || { status: "NOT_RUN", note: "Phase 08 not run" },
    "challenge-results.json": ctx.artifacts.challengeResults || { status: "NOT_RUN", note: "Phase 08 challenge lifecycle not run" },
    "origin-validation.json": ctx.artifacts.originValidation || { status: "NOT_RUN", note: "Phase 09 not run" },
    "request-ledger.json": {
      generatedAt: nowIso(),
      runId: ctx.config.runId,
      count: ledgerAll.length,
      entries: ledgerAll.map(safeLedgerEntryForDisk),
    },
    "request-accounting.json": accounting,
    "latency-metrics.json": latency,
    "security-accuracy.json": accuracyFull,
    "enforcement-results.json": enforcement,
    "ai-accounting.json": latency.ai,
    "events-metrics.json": {
      generatedAt: nowIso(),
      dbEvidence: ctx.dbEvidence || { available: false, reason: "DB_EVIDENCE_NOT_COLLECTED" },
      gatewayRuntime: ctx.runtime?.gatewayRuntime || null,
      gatewayStatsDelta: ctx.runtime?.gatewayStatsDelta || null,
    },
    "errors-and-limitations.json": buildErrorsAndLimitations(ctx),
    "policy-restoration.json": policyRestoration || { status: "NOT_RUN", reason: "Restoration not executed or recorded" },
  };

  const markdown = renderMarkdown(ctx, artifacts, { performance: latency, enforcement, accuracyFull });
  artifacts["report.md"] = markdown;
  artifacts["full-e2e-report.md"] = markdown;

  const fileNames = Object.keys(artifacts).sort();
  artifacts["summary.json"].artifacts = fileNames;
  artifacts["run-manifest.json"].artifacts = fileNames;

  return { artifacts, markdown, fileNames };
}

/**
 * Project ledger entries to a JSON-safe representation that never carries
 * raw Set-Cookie headers or tokens (entries already avoid storing raw cookies;
 * benchmarkMatch.record comes from the Gateway benchmark ring buffer and is
 * sanitized defensively for cookie/token fields).
 */
export function safeLedgerEntryForDisk(e) {
  const clone = { ...e };
  if (clone.response && typeof clone.response === "object") {
    const { ...rest } = clone.response;
    clone.response = rest;
    // Ensure no raw set-cookie header string is present.
    if ("setCookie" in clone.response) delete clone.response.setCookie;
    if ("setCookies" in clone.response) delete clone.response.setCookies;
  }
  if (e.benchmarkMatch?.record && typeof e.benchmarkMatch.record === "object") {
    const rec = { ...e.benchmarkMatch.record };
    for (const k of Object.keys(rec)) {
      if (/cookie|token|secret|password|authorization/i.test(k) && k !== "clearanceTokenPresent") {
        // Keep only non-sensitive benchmark metadata fields (benchmark records
        // normally store hashes/booleans, never raw secrets, but strip defensively).
        if (typeof rec[k] === "string" && rec[k].length > 64) delete rec[k];
      }
    }
    clone.benchmarkMatch = { ...e.benchmarkMatch, record: rec };
  }
  return clone;
}

/** Write the complete run package into ctx.config.runDir. */
export function writeReportPackage(ctx) {
  ensureDir(ctx.config.runDir);
  const { artifacts, markdown, fileNames } = buildReportArtifacts(ctx);
  for (const [name, value] of Object.entries(artifacts)) {
    const filePath = path.join(ctx.config.runDir, name);
    if (typeof value === "string") {
      fs.writeFileSync(filePath, value, "utf8");
    } else {
      writeJsonFile(filePath, value);
    }
  }
  return {
    runDir: ctx.config.runDir,
    files: fileNames,
    markdown,
    artifacts,
  };
}
