// security-lab/scripts/e2e/statuses.mjs
// ==================================================================
// Explicit execution states and verdict rules for the authoritative E2E
// runner. Distinguishes product security defects from harness/config/
// infrastructure failures and never infers security decisions from HTTP
// status alone.
// ==================================================================

export const SCENARIO_STATUSES = Object.freeze([
  "PASS",
  "FAIL",
  "BLOCKED",
  "SKIPPED",
  "INVALID",
  "NOT_RUN",
]);
export const SCENARIO_STATUS_SET = new Set(SCENARIO_STATUSES);

export const PHASE_STATUSES = Object.freeze([
  "PASS",
  "PARTIAL",
  "FAIL",
  "BLOCKED",
  "SKIPPED",
  "NOT_RUN",
]);
export const PHASE_STATUS_SET = new Set(PHASE_STATUSES);

export const OVERALL_STATUSES = Object.freeze(["PASS", "PARTIAL", "FAIL", "BLOCKED"]);
export const OVERALL_STATUS_SET = new Set(OVERALL_STATUSES);

export const FAILURE_CLASSIFICATIONS = Object.freeze([
  "product_defect",
  "harness_defect",
  "incorrect_expectation",
  "configuration",
  "infrastructure",
  "stale_state",
  "missing_evidence",
  "invalid_measurement",
]);
export const FAILURE_CLASSIFICATION_SET = new Set(FAILURE_CLASSIFICATIONS);

const MITIGATE_DECISIONS = new Set(["BLOCK", "CHALLENGE", "RATE_LIMIT"]);

export function normalizeScenarioStatus(status) {
  return SCENARIO_STATUS_SET.has(status) ? status : "INVALID";
}

export function normalizePhaseStatus(status) {
  if (PHASE_STATUS_SET.has(status)) return status;
  if (status === "SETUP_FAILURE") return "FAIL";
  if (status === "NOT_EVALUATED") return "NOT_RUN";
  return "PARTIAL";
}

export function normalizeOverallStatus(status) {
  return OVERALL_STATUS_SET.has(status) ? status : "PARTIAL";
}

export function matchesExpectedDecision(decision, expectedDecision) {
  if (expectedDecision === null || expectedDecision === undefined || expectedDecision === "any") return true;
  if (!decision) return false;
  const d = String(decision).toUpperCase();
  const exp = String(expectedDecision).toUpperCase();
  if (exp === "MITIGATE") return MITIGATE_DECISIONS.has(d);
  if (exp === "CHALLENGE_OR_ALLOW" || exp === "ALLOW_OR_CHALLENGE") return d === "CHALLENGE" || d === "ALLOW";
  if (exp === "CHALLENGE_OR_BLOCK" || exp === "BLOCK_OR_CHALLENGE") return d === "CHALLENGE" || d === "BLOCK";
  if (exp === "RATE_LIMIT_OR_BLOCK" || exp === "BLOCK_OR_RATE_LIMIT") return d === "RATE_LIMIT" || d === "BLOCK";
  if (exp === "ALLOW") return d === "ALLOW";
  return d === exp;
}

export function matchesAiInvocationExpectation(entry) {
  const exp = entry.expectedAiInvocation || "any";
  if (exp === "any" || exp === null) return true;
  if (exp === "invoked") return entry.aiInvoked === true;
  if (exp === "not_invoked") return entry.aiInvoked === false;
  return true;
}

/**
 * Evaluate a single controlled ledger entry into one of the six exact
 * scenario statuses. Requires a matched Gateway benchmark decision for
 * PASS/FAIL decision outcomes; missing/unmatched decisions are INVALID
 * (missing_evidence/infrastructure), never inferred from HTTP status.
 */
export function evaluateScenarioEntry(entry) {
  if (entry.trafficClass !== "controlled") {
    return { status: "SKIPPED", reason: "non_controlled_traffic", classification: null, expectationMet: null };
  }
  if (entry.skippedReason) {
    return { status: "SKIPPED", reason: String(entry.skippedReason), classification: null, expectationMet: null };
  }
  if (entry.blockedReason) {
    return {
      status: "BLOCKED",
      reason: String(entry.blockedReason),
      classification: entry.blockedClassification || "infrastructure",
      expectationMet: null,
    };
  }
  if (entry.neverSent === true || entry.dispatched === false) {
    return { status: "NOT_RUN", reason: entry.notDispatchedReason || "NOT_DISPATCHED", classification: null, expectationMet: null };
  }
  if (entry.phaseContaminated) {
    return {
      status: "INVALID",
      reason: entry.contaminationReason || "PHASE_CONTAMINATED",
      classification: "invalid_measurement",
      expectationMet: null,
    };
  }
  const matched = entry.benchmarkMatch?.matched === true && Boolean(entry.decision);
  if (!matched) {
    if (entry.budgetExhaustedBeforeSend) {
      return { status: "BLOCKED", reason: "BUDGET_EXHAUSTED_BEFORE_DISPATCH", classification: "configuration", expectationMet: null };
    }
    if (entry.networkError) {
      return {
        status: "INVALID",
        reason: `NETWORK_ERROR_WITHOUT_GATEWAY_DECISION: ${entry.networkError}`,
        classification: "infrastructure",
        expectationMet: null,
      };
    }
    if (entry.httpStatus >= 500) {
      return {
        status: "INVALID",
        reason: `HTTP_${entry.httpStatus}_WITHOUT_GATEWAY_BENCHMARK_DECISION`,
        classification: "infrastructure",
        expectationMet: null,
      };
    }
    if (entry.httpStatus === 429 && entry.response?.gatewayErrorBody !== true) {
      return {
        status: "INVALID",
        reason: "EDGE_429_WITHOUT_GATEWAY_DECISION (likely Nginx limit_req before Gateway or unmatched record)",
        classification: "infrastructure",
        expectationMet: null,
      };
    }
    return {
      status: "INVALID",
      reason: entry.benchmarkMatch?.matched
        ? "GATEWAY_BENCHMARK_RECORD_WITHOUT_DECISION"
        : "NO_MATCHED_GATEWAY_BENCHMARK_RECORD (HTTP status never used as decision)",
      classification: "missing_evidence",
      expectationMet: null,
    };
  }

  // Matched to a real Gateway benchmark decision.
  if (entry.checksResult && entry.checksResult.passed === null) {
    return {
      status: "INVALID",
      reason: `INDETERMINATE_ASSERTION_CHECKS: ${(entry.checksResult.failures || ["measurement_unavailable"]).join(", ")}`,
      classification: "invalid_measurement",
      expectationMet: null,
    };
  }
  if (entry.checksResult && entry.checksResult.passed === false) {
    return {
      status: "FAIL",
      reason: `ASSERTION_CHECKS_FAILED: ${(entry.checksResult.failures || []).join(", ")}`,
      classification: entry.checksResult.classification || "product_defect",
      expectationMet: false,
    };
  }
  if (!matchesAiInvocationExpectation(entry)) {
    return {
      status: "FAIL",
      reason: `EXPECTED_AI_${String(entry.expectedAiInvocation).toUpperCase()}_ACTUAL_${entry.aiInvoked}`,
      classification: entry.mismatchClassification || "product_defect",
      expectationMet: false,
    };
  }
  const mode = entry.assertionMode || "decision";
  const decOk =
    mode === "observational" || mode === "pipeline_processed"
      ? Boolean(entry.decision)
      : matchesExpectedDecision(entry.decision, entry.expectedDecision);
  if (!decOk) {
    return {
      status: "FAIL",
      reason: `EXPECTED_DECISION_${entry.expectedDecision}_ACTUAL_${entry.decision}`,
      classification: entry.mismatchClassification || "product_defect",
      expectationMet: false,
    };
  }
  return {
    status: "PASS",
    reason: "gateway_benchmark_decision_and_assertions_matched",
    classification: null,
    expectationMet: true,
  };
}

/** Apply scenario evaluation result onto the ledger entry in place. */
export function applyScenarioEvaluation(entry) {
  const res = evaluateScenarioEntry(entry);
  entry.scenarioStatus = res.status;
  entry.scenarioStatusReason = res.reason;
  entry.classification = res.classification;
  entry.expectationMet = res.expectationMet;
  return res;
}

export function emptyScenarioStatusCounts() {
  return { PASS: 0, FAIL: 0, BLOCKED: 0, SKIPPED: 0, INVALID: 0, NOT_RUN: 0 };
}

/**
 * Compute the run's overall verdict (exact set PASS|PARTIAL|FAIL|BLOCKED)
 * and scenario status rollup from planned scenario registry + ledger.
 */
export function computeScenarioRollup(ctx, plannedScenarios) {
  const controlled = ctx.ledger.controlledEntries();
  const byScenarioPhase = new Map();
  for (const e of controlled) {
    if (!e.scenarioId) continue;
    const key = `${e.phase}::${e.scenarioId}`;
    if (!byScenarioPhase.has(key)) byScenarioPhase.set(key, e);
  }

  // 1) Ensure every controlled entry is evaluated from its current evidence.
  for (const e of controlled) {
    if (!e.scenarioId) continue;
    if (e.blockedReason || e.skippedReason || e.benchmarkMatch?.matched || e.networkError || e.completedAt || e.dispatched === false) {
      applyScenarioEvaluation(e);
    }
  }

  const scenarios = [];
  const seen = new Set();
  if (plannedScenarios) {
    for (const p of plannedScenarios) {
      const key = `${p.phase}::${p.scenarioId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = byScenarioPhase.get(key);
      if (entry) {
        if (!entry.scenarioStatus || entry.scenarioStatus === "NOT_RUN") applyScenarioEvaluation(entry);
        scenarios.push({
          scenarioId: p.scenarioId,
          phase: p.phase,
          expectedDecision: entry.expectedDecision ?? p.expectedDecision ?? null,
          expectedClass: entry.expectedClass ?? p.expectedClass ?? null,
          status: normalizeScenarioStatus(entry.scenarioStatus),
          reason: entry.scenarioStatusReason || null,
          classification: entry.classification || null,
          expectationMet: entry.expectationMet ?? null,
          requestId: entry.requestId,
          decision: entry.decision,
          httpStatus: entry.httpStatus,
          benchmarkMatched: entry.benchmarkMatch?.matched === true,
          eligibleForAccuracy: entry.eligibleForAccuracy === true,
          dispatched: true,
        });
      } else {
        scenarios.push({
          scenarioId: p.scenarioId,
          phase: p.phase,
          expectedDecision: p.expectedDecision ?? null,
          expectedClass: p.expectedClass ?? null,
          status: "NOT_RUN",
          reason: p.notRunReason || "PLANNED_SCENARIO_NOT_DISPATCHED",
          classification: p.classification || null,
          expectationMet: null,
          requestId: null,
          decision: null,
          httpStatus: null,
          benchmarkMatched: false,
          eligibleForAccuracy: p.eligibleForAccuracy === true,
          dispatched: false,
        });
      }
    }
  }

  // Also include any controlled scenario entries that were not pre-registered.
  for (const e of controlled) {
    if (!e.scenarioId) continue;
    const key = `${e.phase}::${e.scenarioId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!e.scenarioStatus || e.scenarioStatus === "NOT_RUN") applyScenarioEvaluation(e);
    scenarios.push({
      scenarioId: e.scenarioId,
      phase: e.phase,
      expectedDecision: e.expectedDecision,
      expectedClass: e.expectedClass,
      status: normalizeScenarioStatus(e.scenarioStatus),
      reason: e.scenarioStatusReason || null,
      classification: e.classification || null,
      expectationMet: e.expectationMet ?? null,
      requestId: e.requestId,
      decision: e.decision,
      httpStatus: e.httpStatus,
      benchmarkMatched: e.benchmarkMatch?.matched === true,
      eligibleForAccuracy: e.eligibleForAccuracy === true,
      dispatched: true,
    });
  }

  const counts = emptyScenarioStatusCounts();
  const classifications = {};
  for (const s of scenarios) {
    counts[s.status] = (counts[s.status] || 0) + 1;
    if (s.classification) classifications[s.classification] = (classifications[s.classification] || 0) + 1;
  }
  return {
    counts,
    classifications,
    totalPlannedOrDispatched: scenarios.length,
    productDefects: scenarios.filter((s) => s.status === "FAIL" && s.classification === "product_defect").length,
    harnessOrConfigFailures: scenarios.filter(
      (s) => s.status === "FAIL" && s.classification && s.classification !== "product_defect",
    ).length,
    scenarios,
  };
}

/**
 * Compute overall verdict strictly in { PASS, PARTIAL, FAIL, BLOCKED }.
 * A critical skipped/invalid/unverified phase or scenario prevents PASS.
 */
export function computeOverallVerdict(ctx, { phaseOrder, phaseStatus, plannedScenarios }) {
  const rollup = computeScenarioRollup(ctx, plannedScenarios);
  const plannedPhaseIds = Array.isArray(ctx.config.phases) ? ctx.config.phases : phaseOrder;
  const phaseStatuses = Object.fromEntries(phaseOrder.map((id) => [id, normalizePhaseStatus(phaseStatus(ctx, id))]));
  const core = ["00", "01", "02"].filter((id) => plannedPhaseIds.includes(id));
  const coreStatuses = core.map((id) => phaseStatuses[id]);
  const nonCorePlanned = plannedPhaseIds.filter((id) => !core.includes(id) && id !== "10");
  const nonCoreStatuses = nonCorePlanned.map((id) => phaseStatuses[id]);

  const failClass = (fallback = "product_defect") => {
    if (rollup.productDefects > 0) return "product_defect";
    for (const id of phaseOrder) {
      const cls = ctx.phases?.[id]?.classification;
      if (phaseStatuses[id] === "FAIL" && cls) return cls;
    }
    for (const c of ["harness_defect", "configuration", "infrastructure"]) {
      if (rollup.classifications[c] > 0) return c;
    }
    return fallback;
  };

  // Core setup failures/blocks.
  if (coreStatuses.includes("FAIL")) {
    const cls = failClass("harness_defect");
    return {
      status: "FAIL",
      reason: `Core setup phase failed (${core.filter((id) => phaseStatuses[id] === "FAIL").join(", ")}) — classification=${cls}`,
      classification: cls,
      scenarioRollup: rollup,
      phaseStatuses,
    };
  }
  if (coreStatuses.includes("BLOCKED")) {
    return {
      status: "BLOCKED",
      reason: `Core prerequisite phase blocked (${core.filter((id) => phaseStatuses[id] === "BLOCKED").join(", ")}).`,
      classification: ctx.phases?.[core.find((id) => phaseStatuses[id] === "BLOCKED")]?.classification || "infrastructure",
      scenarioRollup: rollup,
      phaseStatuses,
    };
  }

  // Scenario FAIL (any executed scenario whose assertion failed).
  if (rollup.counts.FAIL > 0 || nonCoreStatuses.includes("FAIL")) {
    const cls = failClass("product_defect");
    return {
      status: "FAIL",
      reason: `${rollup.counts.FAIL} scenario(s) failed; failing phases: ${nonCorePlanned.filter((id) => phaseStatuses[id] === "FAIL").join(", ") || "none"} (classification=${cls}).`,
      classification: cls,
      scenarioRollup: rollup,
      phaseStatuses,
    };
  }

  // BLOCKED: either no non-core phase ran (all blocked), or partial coverage.
  if (nonCorePlanned.length > 0 && nonCoreStatuses.every((s) => s === "BLOCKED")) {
    return {
      status: "BLOCKED",
      reason: "All planned non-core phases were blocked.",
      classification: "infrastructure",
      scenarioRollup: rollup,
      phaseStatuses,
    };
  }

  // Any non-PASS signal in planned phases or scenarios => PARTIAL (never PASS).
  const nonPassPhases = nonCorePlanned.filter((id) => phaseStatuses[id] !== "PASS");
  const nonPassScenarios = rollup.scenarios.filter((s) => s.status !== "PASS");
  if (nonPassPhases.length > 0 || nonPassScenarios.length > 0 || phaseStatuses["10"] !== "PASS") {
    const parts = [];
    if (nonPassPhases.length) parts.push(`non-passing planned phases: ${nonPassPhases.map((id) => `${id}=${phaseStatuses[id]}`).join(", ")}`);
    if (nonPassScenarios.length) parts.push(`non-passing scenarios: ${JSON.stringify(Object.fromEntries(Object.entries(rollup.counts).filter(([k, v]) => k !== "PASS" && v > 0)))}`);
    if (phaseStatuses["10"] !== "PASS") parts.push(`phase 10 (artifacts/restoration) status=${phaseStatuses["10"]}`);
    return {
      status: "PARTIAL",
      reason: `Incomplete or unverified execution: ${parts.join("; ")}`,
      classification: "incomplete_verification",
      scenarioRollup: rollup,
      phaseStatuses,
    };
  }

  return {
    status: "PASS",
    reason: `All planned phases and scenarios for profile "${ctx.config.profile || "custom"}" passed.`,
    classification: null,
    scenarioRollup: rollup,
    phaseStatuses,
  };
}
