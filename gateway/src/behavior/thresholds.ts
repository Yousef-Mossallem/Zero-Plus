// gateway/src/behavior/thresholds.ts
// ==================================================================
// Zero Plus Gateway - Behavior Detection Thresholds (PROVISIONAL)
// ------------------------------------------------------------------
// Centralizes the provisional Behavior detection thresholds so no magic
// numbers are scattered across future detection code.
//
// ------------------------------------------------------------------
// PROVISIONAL: every value in this file is an initial, deliberately
// conservative placeholder. Real collected data does not exist yet.
// These values MUST be recalibrated in Step 61 once a representative
// corpus of human and automated sessions has been gathered.
// ------------------------------------------------------------------
//
// This module defines constants and types only. It performs no scoring
// and no classification.
//
// Metrics referenced here are limited to those already established by
// gateway/src/behavior/contract.ts (dwellMs, scrollDepth, rageClick,
// longPause, seq, modality, event counts) and by Step 43's
// Gateway-observed page-request timeline (intervals).
// ==================================================================

import {
  BEHAVIOR_MAX_DISTINCT_PAGES,
  BEHAVIOR_MAX_DWELL_MS,
  BEHAVIOR_MAX_EVENT_AGE_MS,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_FUTURE_SKEW_MS,
  BEHAVIOR_MAX_SCROLL_DEPTH,
} from "./contract.js";
import { BEHAVIOR_TIMELINE_MAX_ENTRIES } from "./timeline.js";

// ======================================================
// 1. Calibration Metadata
// ======================================================

/** Roadmap step that must recalibrate every value in this file. */
export const BEHAVIOR_THRESHOLD_CALIBRATION_STEP = 61 as const;

/** Explicit marker so provisional values cannot be mistaken for tuned ones. */
export const BEHAVIOR_THRESHOLDS_ARE_PROVISIONAL = true as const;

// ======================================================
// 2. Group Weights
// ======================================================

export const BEHAVIOR_GROUP_IDS = [
  "navigationTiming",
  "interaction",
  "scrollProgression",
  "sessionConsistency",
] as const;

export type BehaviorGroupId = (typeof BEHAVIOR_GROUP_IDS)[number];

/**
 * Point weight per detection group. Sums to exactly 100.
 * Provisional - requires calibration in Step 61.
 */
export const BEHAVIOR_GROUP_WEIGHTS: Readonly<Record<BehaviorGroupId, number>> =
  Object.freeze({
    navigationTiming: 35,
    interaction: 30,
    scrollProgression: 25,
    sessionConsistency: 10,
  });

/** Required sum of all group weights. */
export const BEHAVIOR_TOTAL_GROUP_WEIGHT = 100 as const;

/**
 * Maximum points any single group may contribute.
 * A group can never exceed its own weight, so the total is bounded by 100.
 */
export const BEHAVIOR_GROUP_MAX_POINTS: Readonly<
  Record<BehaviorGroupId, number>
> = Object.freeze({
  navigationTiming: BEHAVIOR_GROUP_WEIGHTS.navigationTiming,
  interaction: BEHAVIOR_GROUP_WEIGHTS.interaction,
  scrollProgression: BEHAVIOR_GROUP_WEIGHTS.scrollProgression,
  sessionConsistency: BEHAVIOR_GROUP_WEIGHTS.sessionConsistency,
});

/** Hard ceiling on a combined Behavior score. */
export const BEHAVIOR_MAX_TOTAL_POINTS = BEHAVIOR_TOTAL_GROUP_WEIGHT;

// ======================================================
// 3. Metric Range Thresholds
// ======================================================

export const BEHAVIOR_METRIC_IDS = [
  "dwellMs",
  "pageViewIntervalMs",
  "clickIntervalMs",
  "scrollDepthPercent",
  "clicksPerPage",
  "rageClickCountPerPage",
  "longPauseCountPerSession",
  "eventsPerBatch",
] as const;

export type BehaviorMetricId = (typeof BEHAVIOR_METRIC_IDS)[number];

export type BehaviorMetricUnit = "ms" | "percent" | "count";

export interface BehaviorRange {
  readonly min: number;
  readonly max: number;
}

export interface BehaviorMetricThreshold {
  readonly metric: BehaviorMetricId;
  readonly group: BehaviorGroupId;
  readonly unit: BehaviorMetricUnit;
  /** Band considered consistent with a human visitor. */
  readonly human: BehaviorRange;
  /** Band considered consistent with an automated visitor. */
  readonly automated: BehaviorRange;
  /** Always true until Step 61 calibration. */
  readonly provisional: true;
}

/**
 * Human-range and automated-range bands per metric.
 *
 * Ranges may overlap. Consumers must treat the overlap as inconclusive
 * rather than resolving it here. All values are provisional.
 */
export const BEHAVIOR_METRIC_THRESHOLDS: Readonly<
  Record<BehaviorMetricId, BehaviorMetricThreshold>
> = Object.freeze({
  dwellMs: Object.freeze({
    metric: "dwellMs",
    group: "navigationTiming",
    unit: "ms",
    human: Object.freeze({ min: 2_000, max: BEHAVIOR_MAX_DWELL_MS }),
    automated: Object.freeze({ min: 0, max: 1_000 }),
    provisional: true,
  }),
  pageViewIntervalMs: Object.freeze({
    metric: "pageViewIntervalMs",
    group: "navigationTiming",
    unit: "ms",
    human: Object.freeze({ min: 1_500, max: 600_000 }),
    automated: Object.freeze({ min: 0, max: 200 }),
    provisional: true,
  }),
  clickIntervalMs: Object.freeze({
    metric: "clickIntervalMs",
    group: "interaction",
    unit: "ms",
    human: Object.freeze({ min: 300, max: 60_000 }),
    automated: Object.freeze({ min: 0, max: 100 }),
    provisional: true,
  }),
  scrollDepthPercent: Object.freeze({
    metric: "scrollDepthPercent",
    group: "scrollProgression",
    unit: "percent",
    human: Object.freeze({ min: 5, max: BEHAVIOR_MAX_SCROLL_DEPTH }),
    automated: Object.freeze({ min: 0, max: 2 }),
    provisional: true,
  }),
  clicksPerPage: Object.freeze({
    metric: "clicksPerPage",
    group: "interaction",
    unit: "count",
    human: Object.freeze({ min: 0, max: 40 }),
    automated: Object.freeze({ min: 0, max: 0 }),
    provisional: true,
  }),
  rageClickCountPerPage: Object.freeze({
    metric: "rageClickCountPerPage",
    group: "interaction",
    unit: "count",
    human: Object.freeze({ min: 0, max: 2 }),
    automated: Object.freeze({ min: 5, max: Number.MAX_SAFE_INTEGER }),
    provisional: true,
  }),
  longPauseCountPerSession: Object.freeze({
    metric: "longPauseCountPerSession",
    group: "sessionConsistency",
    unit: "count",
    human: Object.freeze({ min: 1, max: Number.MAX_SAFE_INTEGER }),
    automated: Object.freeze({ min: 0, max: 0 }),
    provisional: true,
  }),
  eventsPerBatch: Object.freeze({
    metric: "eventsPerBatch",
    group: "sessionConsistency",
    unit: "count",
    human: Object.freeze({ min: 1, max: 40 }),
    automated: Object.freeze({
      min: BEHAVIOR_MAX_EVENTS_PER_BATCH,
      max: BEHAVIOR_MAX_EVENTS_PER_BATCH,
    }),
    provisional: true,
  }),
});

// ======================================================
// 4. Confidence Thresholds
// ======================================================

export interface BehaviorConfidenceThresholds {
  /** Below this, no Behavior conclusion may be drawn at all. */
  readonly minimumForEvaluation: number;
  /** At or above this, a session may be flagged as suspicious. */
  readonly minimumToFlagSuspicious: number;
  /** At or above this, escalation to a stronger check is permitted. */
  readonly minimumToEscalate: number;
  /** At or above this, decisive evidence may be declared. */
  readonly minimumForDecisiveAction: number;
  /** Confidence is always clamped to this ceiling. */
  readonly maximum: number;
}

/** Provisional. Requires calibration in Step 61. */
export const BEHAVIOR_CONFIDENCE_THRESHOLDS: BehaviorConfidenceThresholds =
  Object.freeze({
    minimumForEvaluation: 0.5,
    minimumToFlagSuspicious: 0.65,
    minimumToEscalate: 0.8,
    minimumForDecisiveAction: 0.9,
    maximum: 1,
  });

// ======================================================
// 5. Event and Observation Limits
// ======================================================

export interface BehaviorEventLimits {
  /** Contract ceiling. Never exceeded by evaluation input. */
  readonly maxEventsPerBatch: number;
  /** Contract ceiling. Never exceeded by evaluation input. */
  readonly maxDistinctPagesPerBatch: number;
  /** Step 43 timeline bound. */
  readonly maxTimelineEntries: number;
  /** Maximum intervals derived from a full timeline. */
  readonly maxIntervalsEvaluated: number;
  /** Below this, a session is too thin to evaluate. */
  readonly minEventsForEvaluation: number;
  /** Below this, timeline-based timing is not evaluated. */
  readonly minPageRequestsForEvaluation: number;
}

/** Provisional minimums; maximums mirror the existing contract. */
export const BEHAVIOR_EVENT_LIMITS: BehaviorEventLimits = Object.freeze({
  maxEventsPerBatch: BEHAVIOR_MAX_EVENTS_PER_BATCH,
  maxDistinctPagesPerBatch: BEHAVIOR_MAX_DISTINCT_PAGES,
  maxTimelineEntries: BEHAVIOR_TIMELINE_MAX_ENTRIES,
  maxIntervalsEvaluated: BEHAVIOR_TIMELINE_MAX_ENTRIES - 1,
  minEventsForEvaluation: 10,
  minPageRequestsForEvaluation: 3,
});

// ======================================================
// 6. Time-Comparison Tolerance Margins
// ======================================================

export interface BehaviorTimeTolerances {
  /** Slack when comparing client timestamps to Gateway time. */
  readonly timestampSkewToleranceMs: number;
  /** Slack when comparing an interval to a threshold band. */
  readonly intervalJitterToleranceMs: number;
  /** Slack for dwell values, which are rounded client-side. */
  readonly dwellRoundingToleranceMs: number;
  /** Slack when reading a timeline window near its boundary. */
  readonly timelineWindowToleranceMs: number;
  /** Contract-enforced maximum event age. */
  readonly maxEventAgeMs: number;
  /** Contract-enforced maximum future clock skew. */
  readonly maxFutureSkewMs: number;
}

/** Provisional margins; contract-derived values are not tunable here. */
export const BEHAVIOR_TIME_TOLERANCES: BehaviorTimeTolerances = Object.freeze({
  timestampSkewToleranceMs: 1_000,
  intervalJitterToleranceMs: 250,
  dwellRoundingToleranceMs: 50,
  timelineWindowToleranceMs: 500,
  maxEventAgeMs: BEHAVIOR_MAX_EVENT_AGE_MS,
  maxFutureSkewMs: BEHAVIOR_MAX_FUTURE_SKEW_MS,
});

// ======================================================
// 7. Decisive Evidence Conditions
// ======================================================

export interface BehaviorDecisiveEvidenceConditions {
  /** Independent groups that must agree. */
  readonly minIndependentGroups: number;
  /** Share of its own weight each agreeing group must reach. */
  readonly minGroupScoreRatio: number;
  /** Observed events required before decisive evidence is possible. */
  readonly minEventsObserved: number;
  /** Observed page requests required before decisive evidence is possible. */
  readonly minPageRequestsObserved: number;
  /** Confidence required before decisive evidence is possible. */
  readonly minConfidence: number;
  /** Decisive evidence is refused while any strong human signal stands. */
  readonly requireNoContradictingHumanSignal: boolean;
  /** The lowest-weight group must still participate. */
  readonly requireSessionConsistencyAgreement: boolean;
}

/**
 * Conditions that must ALL hold before evidence may be called decisive.
 * Deliberately strict: provisional values favour false negatives.
 */
export const BEHAVIOR_DECISIVE_EVIDENCE: BehaviorDecisiveEvidenceConditions =
  Object.freeze({
    minIndependentGroups: 3,
    minGroupScoreRatio: 0.8,
    minEventsObserved: 25,
    minPageRequestsObserved: 5,
    minConfidence: BEHAVIOR_CONFIDENCE_THRESHOLDS.minimumForDecisiveAction,
    requireNoContradictingHumanSignal: true,
    requireSessionConsistencyAgreement: true,
  });
