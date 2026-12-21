// ==================================================================
// Zero Plus - Step 78.5 — Behavior-only calibration harness
// ------------------------------------------------------------------
// Runs the six simulation personas through the REAL Gateway evaluation
// path (decoder -> sanitizer -> features -> signals -> risk -> policy).
// Nothing is mocked and no other risk signal is supplied, so IP
// reputation, attack signatures and rate limits cannot hide a
// behavioral false positive.
//
// Deterministic: fixed seed, fixed reference instant, 30 independent
// sessions per persona, bounded local workload.
// ==================================================================

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  SIM_BEHAVIOR_PERSONA_IDS,
  encodeBehaviorBatch,
  generateBehaviorSession,
  type SimBehaviorPersonaId,
  type SimBehaviorSession,
} from "../../src/modules/simulations/simulations.personas.js";

// ---- Real Gateway implementation (no mocks) ------------------------
import { decodeBehaviorPayload } from "../../../gateway/src/behavior/decoder.js";
import { sanitizeBehaviorBatch } from "../../../gateway/src/behavior/sanitizer.js";
import { resolveBehaviorSettings } from "../../../gateway/src/behavior/settings.js";
import {
  calculateBehaviorSignals,
  extractBehaviorFeatures,
  type BehaviorSignalResult,
} from "../../../gateway/src/behavior/signals.js";
import {
  BEHAVIOR_WEIGHT,
  calculateRisk,
} from "../../../gateway/src/core/risk.engine.js";
import {
  DEFAULT_POLICY,
  decidePolicy,
} from "../../../gateway/src/core/policy.engine.js";
import { routeSuspicion } from "../../../gateway/src/detection/suspicion-router.js";

const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const FIXED_SEED = 20260115;
const SESSIONS_PER_PERSONA = 30;
const BATCHES_PER_SESSION = 3;

const SETTINGS = resolveBehaviorSettings({
  enableBehaviorTracking: true,
  behaviorRetentionDays: 30,
  behaviorSampleRate: 100,
  behaviorExcludedPaths: [],
  behaviorCollectMouse: true,
  behaviorRequireConsent: false,
  behaviorUseBeacon: true,
}).settings;

type Decision = "ALLOW" | "CHALLENGE" | "RATE_LIMIT" | "BLOCK";

interface Sample {
  persona: SimBehaviorPersonaId;
  sessionIndex: number;
  behaviorScore: number;
  confidence: number;
  coverage: number;
  riskScore: number;
  decision: Decision;
  route: string;
  strongEvidence: string[];
  configurationIssues: string[];
}

function mapAction(action: string): Decision {
  if (action === "challenge") return "CHALLENGE";
  if (action === "rate_limit") return "RATE_LIMIT";
  if (action === "temporary_ban" || action === "permanent_ban") return "BLOCK";
  return "ALLOW";
}

/**
 * Evaluates the last batch of a session through the real Gateway path.
 * The timeline is truncated to the batch `sentAt`, exactly as the
 * Gateway would observe it at that moment.
 */
function evaluateSession(session: SimBehaviorSession): Sample {
  const batch = session.batches[session.batches.length - 1]!;
  const encoded = encodeBehaviorBatch(batch);

  const decoded = decodeBehaviorPayload(encoded, { now: FIXED_NOW });
  assert.ok(decoded.outcome === "valid", "simulation batch must decode");

  const sanitized = sanitizeBehaviorBatch(decoded.batch, SETTINGS);
  const features = extractBehaviorFeatures(sanitized.batch);

  const sentAtMs = Date.parse(batch.sentAt);
  const timeline = {
    available: true,
    timestamps: session.pageRequestTimestampsMs.filter((ts) => ts <= sentAtMs),
    windowMs: 5 * 60 * 1000,
  };

  const signals: BehaviorSignalResult = calculateBehaviorSignals({
    features,
    batchOrdinal: batch.seq,
    timeline,
    previousBatch: null,
    similarity: null,
  });

  const behaviorScore = signals.score ?? 0;
  const risk = calculateRisk({
    behavior: { score: behaviorScore, confidence: signals.confidence },
  });

  const policyDecision = decidePolicy({ riskScore: risk.score });
  const route = routeSuspicion({
    riskScore: risk.score,
    isBlacklisted: false,
    behaviorTrackingEnabled: true,
    isAllowlisted: false,
    behaviorStrongEvidence: signals.strongEvidence.length > 0,
    behaviorConfidence: signals.confidence,
    behaviorRecentSuccessfulChallenge: false,
  });

  return {
    persona: session.persona,
    sessionIndex: session.sessionIndex,
    behaviorScore,
    confidence: signals.confidence,
    coverage: signals.coverage,
    riskScore: risk.score,
    decision: mapAction(policyDecision.action),
    route: route.route,
    strongEvidence: signals.strongEvidence.map((e) => e.code),
    configurationIssues: [...signals.configurationIssues],
  };
}

function collectSamples(persona: SimBehaviorPersonaId): Sample[] {
  const samples: Sample[] = [];
  for (let i = 0; i < SESSIONS_PER_PERSONA; i += 1) {
    const session = generateBehaviorSession({
      persona,
      seed: FIXED_SEED,
      sessionIndex: i,
      nowMs: FIXED_NOW,
      batchesPerSession: BATCHES_PER_SESSION,
    });
    samples.push(evaluateSession(session));
  }
  return samples;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low]!;
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
}

interface PersonaSummary {
  persona: SimBehaviorPersonaId;
  samples: number;
  medianScore: number;
  p95Score: number;
  medianRisk: number;
  p95Risk: number;
  allow: number;
  challenge: number;
  rateLimit: number;
  block: number;
  medianConfidence: number;
  medianCoverage: number;
}

function summarize(
  persona: SimBehaviorPersonaId,
  samples: Sample[],
): PersonaSummary {
  const scores = samples.map((s) => s.behaviorScore);
  const risks = samples.map((s) => s.riskScore);
  const confidences = samples.map((s) => s.confidence);
  const coverages = samples.map((s) => s.coverage);
  const count = (d: Decision) => samples.filter((s) => s.decision === d).length;
  return {
    persona,
    samples: samples.length,
    medianScore: percentile(scores, 50),
    p95Score: percentile(scores, 95),
    medianRisk: percentile(risks, 50),
    p95Risk: percentile(risks, 95),
    allow: count("ALLOW"),
    challenge: count("CHALLENGE"),
    rateLimit: count("RATE_LIMIT"),
    block: count("BLOCK"),
    medianConfidence: percentile(confidences, 50),
    medianCoverage: percentile(coverages, 50),
  };
}

const ALL_SAMPLES = new Map<SimBehaviorPersonaId, Sample[]>();
const SUMMARIES = new Map<SimBehaviorPersonaId, PersonaSummary>();

for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
  const samples = collectSamples(persona);
  ALL_SAMPLES.set(persona, samples);
  SUMMARIES.set(persona, summarize(persona, samples));
}

function summaryOf(persona: SimBehaviorPersonaId): PersonaSummary {
  const summary = SUMMARIES.get(persona);
  assert.ok(summary, `missing summary for ${persona}`);
  return summary;
}

describe("Step 78.5 — behavior-only calibration", () => {
  test("reports the measured per-persona distribution", () => {
    const header =
      "persona | samples | medianScore | p95Score | medianRisk | p95Risk | ALLOW | CHALLENGE | RATE_LIMIT | BLOCK | conf | coverage";
    const lines = [header];
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const s = summaryOf(persona);
      lines.push(
        [
          s.persona,
          s.samples,
          s.medianScore.toFixed(4),
          s.p95Score.toFixed(4),
          s.medianRisk.toFixed(2),
          s.p95Risk.toFixed(2),
          s.allow,
          s.challenge,
          s.rateLimit,
          s.block,
          s.medianConfidence.toFixed(2),
          s.medianCoverage.toFixed(2),
        ].join(" | "),
      );
    }
    console.log(
      `\n[Step 78.5 behavior-only calibration]\n${lines.join("\n")}\n`,
    );
    assert.equal(SUMMARIES.size, SIM_BEHAVIOR_PERSONA_IDS.length);
  });

  test("every persona produced the required number of independent samples", () => {
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const samples = ALL_SAMPLES.get(persona)!;
      assert.equal(samples.length, SESSIONS_PER_PERSONA);
      const uniqueSessions = new Set(samples.map((s) => s.sessionIndex));
      assert.equal(uniqueSessions.size, SESSIONS_PER_PERSONA);
    }
  });

  test("realistic human stays far below the behavior-only challenge threshold", () => {
    const s = summaryOf("realistic_human");
    assert.equal(s.challenge, 0, "realistic human must not be challenged");
    assert.equal(s.rateLimit, 0);
    assert.equal(s.block, 0);
    assert.ok(
      s.p95Risk < DEFAULT_POLICY.challengeScore / 2,
      `realistic human P95 risk ${s.p95Risk} must stay well below challengeScore ${DEFAULT_POLICY.challengeScore}`,
    );
  });

  test("touch human is never challenged by behavior-only scoring", () => {
    const s = summaryOf("touch_human");
    assert.equal(s.challenge, 0, "touch human must not be challenged");
    assert.equal(s.rateLimit, 0);
    assert.equal(s.block, 0);
    assert.ok(
      s.p95Risk < DEFAULT_POLICY.challengeScore / 2,
      `touch human P95 risk ${s.p95Risk} must stay well below challengeScore ${DEFAULT_POLICY.challengeScore}`,
    );
  });

  test("touch human is not penalised relative to mouse human", () => {
    const touch = summaryOf("touch_human");
    const mouse = summaryOf("realistic_human");
    assert.ok(
      touch.medianScore <= mouse.medianScore + 0.05,
      `touch median ${touch.medianScore} must not exceed mouse median ${mouse.medianScore} by more than tolerance`,
    );
  });

  test("scripted bots score clearly above the realistic human P95", () => {
    const human = summaryOf("realistic_human");
    for (const persona of [
      "linear_bot",
      "replay_bot",
      "temporal_contradiction_bot",
    ] as SimBehaviorPersonaId[]) {
      const bot = summaryOf(persona);
      const margin = bot.medianScore - human.p95Score;
      assert.ok(
        margin >= 0.25,
        `${persona} median ${bot.medianScore} must exceed realistic-human P95 ${human.p95Score} by a meaningful margin (got ${margin})`,
      );
    }
  });

  test("temporal contradiction bot produces timeline contradiction evidence", () => {
    const samples = ALL_SAMPLES.get("temporal_contradiction_bot")!;
    const withContradiction = samples.filter((s) =>
      s.strongEvidence.some((code) =>
        code.startsWith("TIMELINE_CONTRADICTION"),
      ),
    );
    assert.ok(
      withContradiction.length >= SESSIONS_PER_PERSONA * 0.8,
      `expected timeline contradiction evidence in most sessions, got ${withContradiction.length}/${samples.length}`,
    );
  });

  test("unscripted bot produces a measurable but non-extreme signal", () => {
    const s = summaryOf("unscripted_bot");
    const human = summaryOf("realistic_human");
    assert.ok(
      s.medianScore > human.medianScore,
      "unscripted bot must be measurably above the realistic human median",
    );
    assert.ok(
      s.medianScore < summaryOf("linear_bot").medianScore,
      "unscripted bot must not be forced to the scripted-bot level",
    );
  });

  test("behavior-only risk is structurally capped below the challenge threshold", () => {
    // Documented scope limit: the behavior component contributes
    // round(BEHAVIOR_WEIGHT * score * confidence) with BEHAVIOR_WEIGHT
    // defined in gateway/src/core/risk.engine.ts (read-only for this
    // task) and challengeScore in gateway/src/core/policy.engine.ts
    // (read-only). A behavior-only request can therefore never reach a
    // non-ALLOW policy decision, no matter how thresholds.ts is tuned.
    const ceiling = Math.round(BEHAVIOR_WEIGHT * 1 * 1);
    assert.ok(
      ceiling < DEFAULT_POLICY.challengeScore,
      `behavior-only ceiling ${ceiling} must stay below challengeScore ${DEFAULT_POLICY.challengeScore}`,
    );
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const s = summaryOf(persona);
      assert.ok(s.medianRisk <= ceiling);
    }
  });

  test("the ambiguous clicksPerPage band is reported as a configuration issue", () => {
    const samples = ALL_SAMPLES.get("linear_bot")!;
    const withIssue = samples.filter((s) =>
      s.configurationIssues.some((issue) => issue.includes("clicksPerPage")),
    );
    assert.ok(
      withIssue.length > 0,
      "the overlapping clicksPerPage bands must be surfaced as a configuration issue",
    );
  });
});
