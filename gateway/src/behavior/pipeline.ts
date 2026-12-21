// gateway/src/behavior/pipeline.ts
// ==================================================================
// Zero Plus Gateway - Behavior Analytics Pipeline Orchestrator
// ------------------------------------------------------------------
// Orchestrates the existing behavior components into a single,
// time-bounded, fail-open pipeline that runs alongside the security
// decision without ever altering it.
//
// Architectural boundaries:
//   - The pipeline NEVER changes ALLOW/CHALLENGE/RATE_LIMIT/BLOCK
//     decisions. It is purely observational.
//   - ~15ms total processing budget. Exceeding it produces a
//     `timed_out` outcome and aborts remaining stages.
//   - Fail-open: every stage is wrapped in try/catch. An error in
//     any stage degrades gracefully rather than breaking the request.
//   - Similarity commit and analytics submission are separate
//     post-decision operations, exported independently.
//   - No HTTP delivery, retry logic, or sender implementation.
//
// Pipeline stages (ordered):
//   1. Settings resolution
//   2. Payload decoding
//   3. Privacy sanitization
//   4. Timeline recording and reading
//   5. Feature extraction
//   6. Similarity assessment
//   7. Signal calculation
// ==================================================================

import {
  resolveBehaviorSettings,
  type ResolvedBehaviorSettings,
  type BehaviorSettings,
} from "./settings.js";
import {
  decodeBehaviorPayload,
  decodeBehaviorFromCookie,
  type DecoderResult,
} from "./decoder.js";
import { sanitizeBehaviorBatch, type SanitizationResult } from "./sanitizer.js";
import {
  resolveTimelineVisitorId,
  recordPageRequest,
  readRecentTimestamps,
  calculateIntervals,
  type TimelineSnapshot,
} from "./timeline.js";
import {
  extractBehaviorFeatures,
  calculateBehaviorSignals,
  type BehaviorFeatures,
  type BehaviorSignalResult,
  type BehaviorSimilarityAssessment,
} from "./signals.js";
import {
  assessBehaviorSimilarity,
  commitBehaviorSimilarityProfile,
  isBehaviorSimilarityCommitEligible,
  type BehaviorSimilarityResult,
  type BehaviorSimilarityAssessInput,
  type BehaviorSimilarityCommitResult,
} from "./similarity.js";
import {
  aggregateBehaviorBatch,
  type BehaviorAggregationResult,
  type BehaviorAggregationStoreOptions,
} from "./aggregator.js";
import type { BehaviorClientBatchPayload } from "./contract.js";
import type { DecisionAction } from "../types/index.js";

// ======================================================
// 1. Constants
// ======================================================

/** Total processing budget in milliseconds. */
export const BEHAVIOR_PIPELINE_BUDGET_MS = 15;

/** Timeline window for reading recent page-request timestamps. */
export const BEHAVIOR_PIPELINE_TIMELINE_WINDOW_MS = 30 * 60 * 1000;

// ======================================================
// 2. Pipeline Input
// ======================================================

export interface BehaviorPipelineInput {
  readonly serverId: string;
  readonly orgId: string;
  /** Raw encoded payload from the request body, if any. */
  readonly rawPayload?: string | null;
  /** Raw cookie header string for cookie-based decoding. */
  readonly cookieHeader?: string | null;
  /** Request headers for timeline page-navigation detection. */
  readonly requestHeaders?: Record<
    string,
    string | string[] | undefined
  > | null;
  /** Request method for timeline page-navigation detection. */
  readonly requestMethod?: string;
  /** Request path for timeline page-navigation detection. */
  readonly requestPath?: string;
  /** Gateway-trusted client IP. Never from an arbitrary header inside this module. */
  readonly trustedIp: string;
  /** User-Agent string, if available. */
  readonly userAgent: string | null;
  /** Device category from a reliable classifier, if available. */
  readonly deviceCategory?: string | null;
  /** The security decision already made by the Gateway. */
  readonly decision: DecisionAction;
  /** Pre-resolved settings, or raw policy to resolve. */
  readonly settings: BehaviorSettings | ResolvedBehaviorSettings;
  /** Injected for deterministic testing. */
  readonly now?: number;
}

// ======================================================
// 3. Pipeline Outcomes
// ======================================================

export interface PipelineOutcomeDisabled {
  readonly outcome: "disabled";
  readonly reason: string;
}

export interface PipelineOutcomeMissing {
  readonly outcome: "missing";
  readonly reason: string;
}

export interface PipelineOutcomeRejected {
  readonly outcome: "rejected";
  readonly reason: string;
  readonly decoderReason?: string;
}

export interface PipelineOutcomeTimedOut {
  readonly outcome: "timed_out";
  readonly elapsedMs: number;
  readonly completedStages: readonly string[];
  readonly partialFeatures?: BehaviorFeatures;
  readonly partialSignals?: BehaviorSignalResult;
  readonly partialSimilarity?: BehaviorSimilarityResult;
  readonly partialBatch?: BehaviorClientBatchPayload;
  readonly visitorId?: string;
  readonly decision: DecisionAction;
}

export interface PipelineOutcomeValid {
  readonly outcome: "valid";
  readonly elapsedMs: number;
  readonly completedStages: readonly string[];
  readonly features: BehaviorFeatures;
  readonly signals: BehaviorSignalResult;
  readonly similarity: BehaviorSimilarityResult;
  readonly batch: BehaviorClientBatchPayload;
  readonly sanitizedBatch: BehaviorClientBatchPayload;
  readonly sanitizationResult: SanitizationResult;
  readonly visitorId: string;
  readonly timeline: TimelineSnapshot;
  readonly intervals: readonly number[];
  readonly decision: DecisionAction;
  readonly decoderResult: DecoderResult;
}

export type BehaviorPipelineOutcome =
  | PipelineOutcomeDisabled
  | PipelineOutcomeMissing
  | PipelineOutcomeRejected
  | PipelineOutcomeTimedOut
  | PipelineOutcomeValid;

// ======================================================
// 4. Post-Decision Operation Types
// ======================================================

export interface PipelineSimilarityCommitInput {
  readonly serverId: string;
  readonly pipelineOutcome: BehaviorPipelineOutcome;
  readonly decision: DecisionAction;
  readonly trustedIp?: string | null;
  readonly userAgent?: string | null;
  readonly deviceCategory?: string | null;
  readonly now?: number;
}

export interface PipelineSimilarityCommitResult {
  readonly attempted: boolean;
  readonly eligible: boolean;
  readonly result?: BehaviorSimilarityCommitResult;
  readonly reason: string;
}

export interface PipelineAnalyticsSubmitInput {
  readonly serverId: string;
  readonly pipelineOutcome: BehaviorPipelineOutcome;
  readonly settings: BehaviorSettings | ResolvedBehaviorSettings;
  readonly decision: DecisionAction;
  readonly behaviorScore: number | null;
  readonly decisiveExclusion: boolean;
  readonly simulation: boolean;
  readonly exclusionScoreThreshold?: number;
  readonly storeOptions?: BehaviorAggregationStoreOptions;
}

export interface PipelineAnalyticsSubmitResult {
  readonly attempted: boolean;
  readonly eligible: boolean;
  readonly result?: BehaviorAggregationResult;
  readonly reason: string;
}

// ======================================================
// 5. Settings Resolution Helper
// ======================================================

function resolveSettings(
  input: BehaviorSettings | ResolvedBehaviorSettings,
): ResolvedBehaviorSettings {
  if ("enabled" in input && "usedFallback" in input) {
    return input as ResolvedBehaviorSettings;
  }
  return resolveBehaviorSettings(input as Record<string, unknown>);
}

// ======================================================
// 6. Pipeline Timer
// ======================================================

function nowMs(): number {
  return performance.now();
}

function remainingBudget(startMs: number): number {
  return BEHAVIOR_PIPELINE_BUDGET_MS - (nowMs() - startMs);
}

function isExpired(startMs: number): boolean {
  return remainingBudget(startMs) <= 0;
}

// ======================================================
// 7. Main Pipeline
// ======================================================

/**
 * Runs the behavior analytics pipeline.
 *
 * Never throws. Always returns a discriminated outcome.
 * Never alters the security decision.
 */
export async function runBehaviorPipeline(
  input: BehaviorPipelineInput,
): Promise<BehaviorPipelineOutcome> {
  const startMs = nowMs();
  const completedStages: string[] = [];

  try {
    // ---- Stage 1: Settings resolution ----
    const resolved = resolveSettings(input.settings);
    completedStages.push("settings");

    if (!resolved.enabled) {
      return {
        outcome: "disabled",
        reason: "Behavior tracking is not enabled for this server.",
      };
    }

    // ---- Stage 2: Payload decoding ----
    if (isExpired(startMs)) {
      return buildTimedOut(startMs, completedStages, input.decision);
    }

    let decoderResult: DecoderResult;
    try {
      const decodeNow = input.now ?? Date.now();
      const options = { now: decodeNow };

      if (input.rawPayload && typeof input.rawPayload === "string") {
        decoderResult = decodeBehaviorPayload(input.rawPayload, options);
      } else if (input.cookieHeader && typeof input.cookieHeader === "string") {
        decoderResult = decodeBehaviorFromCookie(input.cookieHeader, options);
      } else {
        decoderResult = { outcome: "absent" };
      }
    } catch {
      decoderResult = { outcome: "rejected", reason: "INVALID_SHAPE" };
    }
    completedStages.push("decoder");

    if (decoderResult.outcome === "absent") {
      return {
        outcome: "missing",
        reason: "No behavior payload was present in the request.",
      };
    }

    if (decoderResult.outcome === "rejected") {
      return {
        outcome: "rejected",
        reason: `Decoder rejected the behavior payload: ${decoderResult.reason}`,
        decoderReason: decoderResult.reason,
      };
    }

    // ---- Stage 3: Sanitization ----
    if (isExpired(startMs)) {
      return buildTimedOut(startMs, completedStages, input.decision);
    }

    let sanitizationResult: SanitizationResult;
    try {
      sanitizationResult = sanitizeBehaviorBatch(
        decoderResult.batch,
        resolved.settings,
      );
    } catch {
      return {
        outcome: "rejected",
        reason: "Sanitization stage failed.",
      };
    }
    completedStages.push("sanitizer");

    const sanitizedBatch = sanitizationResult.batch;

    if (sanitizedBatch.events.length === 0) {
      return {
        outcome: "missing",
        reason: "All events were removed during sanitization.",
      };
    }

    // ---- Stage 4: Timeline ----
    if (isExpired(startMs)) {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        undefined,
        undefined,
        undefined,
        sanitizedBatch,
      );
    }

    let visitorId: string;
    let timeline: TimelineSnapshot;
    let intervals: number[];

    try {
      visitorId = resolveTimelineVisitorId({
        orgId: input.orgId,
        ip: input.trustedIp,
        userAgent: input.userAgent,
      });

      // Fire-and-forget recording
      if (input.requestMethod && input.requestPath) {
        recordPageRequest({
          serverId: input.serverId,
          orgId: input.orgId,
          method: input.requestMethod,
          path: input.requestPath,
          headers: input.requestHeaders ?? null,
          ip: input.trustedIp,
          userAgent: input.userAgent,
          now: input.now,
        });
      }

      timeline = await readRecentTimestamps({
        serverId: input.serverId,
        visitorId,
        windowMs: BEHAVIOR_PIPELINE_TIMELINE_WINDOW_MS,
        now: input.now,
      });

      intervals = calculateIntervals(timeline.timestamps);
    } catch {
      visitorId = resolveTimelineVisitorId({
        orgId: input.orgId,
        ip: input.trustedIp,
        userAgent: input.userAgent,
      });
      timeline = {
        available: false,
        timestamps: [],
        windowMs: BEHAVIOR_PIPELINE_TIMELINE_WINDOW_MS,
      };
      intervals = [];
    }
    completedStages.push("timeline");

    // ---- Stage 5: Feature extraction ----
    if (isExpired(startMs)) {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        undefined,
        undefined,
        undefined,
        sanitizedBatch,
        visitorId,
      );
    }

    let features: BehaviorFeatures;
    try {
      features = extractBehaviorFeatures(sanitizedBatch);
    } catch {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        undefined,
        undefined,
        undefined,
        sanitizedBatch,
        visitorId,
      );
    }
    completedStages.push("features");

    // ---- Stage 6: Similarity assessment ----
    if (isExpired(startMs)) {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        features,
        undefined,
        undefined,
        sanitizedBatch,
        visitorId,
      );
    }

    let similarity: BehaviorSimilarityResult;
    try {
      const assessInput: BehaviorSimilarityAssessInput = {
        serverId: input.serverId,
        visitorId,
        features,
        trustedIp: input.trustedIp,
        userAgent: input.userAgent,
        deviceCategory: input.deviceCategory ?? null,
        now: input.now,
      };
      similarity = await assessBehaviorSimilarity(assessInput);
    } catch {
      similarity = {
        status: "unavailable",
        exactMatch: false,
        samplePointCount: 0,
        pageCount: 0,
        dimensionCount: 0,
        outcome: "error",
        errorReason: "redis_unavailable",
        profileState: "unknown",
        committedVisits: 0,
        fingerprint: null,
        distance: null,
        comparedDimensions: [],
        radicalChange: false,
        churn: {
          available: false,
          unavailableReason: "redis_unavailable",
          newVisitorCount: 0,
          windowMs: 0,
          suspicious: false,
          strength: "none",
        },
        reason: "Similarity assessment failed.",
      };
    }
    completedStages.push("similarity");

    // ---- Stage 7: Signal calculation ----
    if (isExpired(startMs)) {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        features,
        undefined,
        similarity,
        sanitizedBatch,
        visitorId,
      );
    }

    let signals: BehaviorSignalResult;
    try {
      const similarityAssessment: BehaviorSimilarityAssessment = {
        status: similarity.status,
        exactMatch: similarity.exactMatch,
        samplePointCount: similarity.samplePointCount,
        pageCount: similarity.pageCount,
        dimensionCount: similarity.dimensionCount,
      };

      signals = calculateBehaviorSignals({
        features,
        timeline,
        similarity: similarityAssessment,
      });
    } catch {
      return buildTimedOut(
        startMs,
        completedStages,
        input.decision,
        features,
        undefined,
        similarity,
        sanitizedBatch,
        visitorId,
      );
    }
    completedStages.push("signals");

    // ---- Build valid outcome ----
    const elapsedMs = nowMs() - startMs;

    return {
      outcome: "valid",
      elapsedMs,
      completedStages,
      features,
      signals,
      similarity,
      batch: decoderResult.batch,
      sanitizedBatch,
      sanitizationResult,
      visitorId,
      timeline,
      intervals,
      decision: input.decision,
      decoderResult,
    };
  } catch {
    // Catch-all: the pipeline must never break the request lifecycle.
    return {
      outcome: "disabled",
      reason: "Pipeline encountered an unexpected error and was aborted.",
    };
  }
}

// ======================================================
// 8. Timed-Out Outcome Builder
// ======================================================

function buildTimedOut(
  startMs: number,
  completedStages: readonly string[],
  decision: DecisionAction,
  partialFeatures?: BehaviorFeatures,
  partialSignals?: BehaviorSignalResult,
  partialSimilarity?: BehaviorSimilarityResult,
  partialBatch?: BehaviorClientBatchPayload,
  visitorId?: string,
): PipelineOutcomeTimedOut {
  return {
    outcome: "timed_out",
    elapsedMs: nowMs() - startMs,
    completedStages: [...completedStages],
    partialFeatures,
    partialSignals,
    partialSimilarity,
    partialBatch,
    visitorId,
    decision,
  };
}

// ======================================================
// 9. Post-Decision: Similarity Commit
// ======================================================

/**
 * Commits the similarity profile if the pipeline produced a valid
 * outcome and the decision is eligible.
 *
 * Must be called AFTER the final security decision. Never changes
 * the decision.
 */
export async function commitPipelineSimilarity(
  input: PipelineSimilarityCommitInput,
): Promise<PipelineSimilarityCommitResult> {
  try {
    if (input.pipelineOutcome.outcome !== "valid") {
      return {
        attempted: false,
        eligible: false,
        reason: `Pipeline outcome is '${input.pipelineOutcome.outcome}', not 'valid'.`,
      };
    }

    if (!isBehaviorSimilarityCommitEligible(input.decision)) {
      return {
        attempted: false,
        eligible: false,
        reason: `Decision '${input.decision}' is not eligible to train the historical profile.`,
      };
    }

    const valid = input.pipelineOutcome;
    const result = await commitBehaviorSimilarityProfile({
      serverId: input.serverId,
      visitorId: valid.visitorId,
      features: valid.features,
      decision: input.decision,
      trustedIp: input.trustedIp ?? null,
      userAgent: input.userAgent ?? null,
      deviceCategory: input.deviceCategory ?? null,
      now: input.now,
    });

    return {
      attempted: true,
      eligible: true,
      result,
      reason: result.reason,
    };
  } catch {
    return {
      attempted: false,
      eligible: false,
      reason: "Similarity commit encountered an unexpected error.",
    };
  }
}

/**
 * Extended version of commitPipelineSimilarity that accepts the full
 * pipeline input context for proper commit parameters.
 */
export async function commitPipelineSimilarityWithContext(
  pipelineInput: BehaviorPipelineInput,
  pipelineOutcome: BehaviorPipelineOutcome,
  options?: { now?: number },
): Promise<PipelineSimilarityCommitResult> {
  try {
    if (pipelineOutcome.outcome !== "valid") {
      return {
        attempted: false,
        eligible: false,
        reason: `Pipeline outcome is '${pipelineOutcome.outcome}', not 'valid'.`,
      };
    }

    if (!isBehaviorSimilarityCommitEligible(pipelineInput.decision)) {
      return {
        attempted: false,
        eligible: false,
        reason: `Decision '${pipelineInput.decision}' is not eligible to train the historical profile.`,
      };
    }

    const valid = pipelineOutcome;
    const result = await commitBehaviorSimilarityProfile({
      serverId: pipelineInput.serverId,
      visitorId: valid.visitorId,
      features: valid.features,
      decision: pipelineInput.decision,
      trustedIp: pipelineInput.trustedIp,
      userAgent: pipelineInput.userAgent,
      deviceCategory: pipelineInput.deviceCategory ?? null,
      now: options?.now,
    });

    return {
      attempted: true,
      eligible: true,
      result,
      reason: result.reason,
    };
  } catch {
    return {
      attempted: false,
      eligible: false,
      reason: "Similarity commit encountered an unexpected error.",
    };
  }
}

// ======================================================
// 10. Post-Decision: Analytics Submission
// ======================================================

/**
 * Submits the sanitized batch to the analytics aggregator if the
 * pipeline produced a valid outcome and the traffic is eligible.
 *
 * Must be called AFTER the final security decision. An analytics
 * failure never changes the security decision.
 */
export async function submitPipelineAnalytics(
  input: PipelineAnalyticsSubmitInput,
): Promise<PipelineAnalyticsSubmitResult> {
  try {
    if (input.pipelineOutcome.outcome !== "valid") {
      return {
        attempted: false,
        eligible: false,
        reason: `Pipeline outcome is '${input.pipelineOutcome.outcome}', not 'valid'.`,
      };
    }

    if (input.decision !== "ALLOW") {
      return {
        attempted: false,
        eligible: false,
        reason: `Decision '${input.decision}' is not eligible for analytics submission.`,
      };
    }

    const valid = input.pipelineOutcome;

    // Analytics requires a behavior score
    if (input.behaviorScore === null || !Number.isFinite(input.behaviorScore)) {
      return {
        attempted: false,
        eligible: false,
        reason: "No behavior suspicion score is available.",
      };
    }

    const resolvedSettings = resolveSettings(input.settings);

    const result = await aggregateBehaviorBatch(
      {
        serverId: input.serverId,
        visitorId: valid.visitorId,
        batch: valid.sanitizedBatch,
        settings: resolvedSettings.settings,
        decision: input.decision,
        behaviorScore: input.behaviorScore,
        decisiveExclusion: input.decisiveExclusion,
        simulation: input.simulation,
        similarityCommittedVisits: valid.similarity.committedVisits,
        exclusionScoreThreshold: input.exclusionScoreThreshold,
      },
      input.storeOptions,
    );

    return {
      attempted: true,
      eligible: true,
      result,
      reason: result.reason,
    };
  } catch {
    return {
      attempted: false,
      eligible: false,
      reason: "Analytics submission encountered an unexpected error.",
    };
  }
}

/**
 * Extended version of submitPipelineAnalytics that accepts the full
 * pipeline input context for proper aggregation parameters.
 */
export async function submitPipelineAnalyticsWithContext(
  pipelineInput: BehaviorPipelineInput,
  analyticsInput: Omit<PipelineAnalyticsSubmitInput, "pipelineOutcome">,
  pipelineOutcome: BehaviorPipelineOutcome,
): Promise<PipelineAnalyticsSubmitResult> {
  try {
    if (pipelineOutcome.outcome !== "valid") {
      return {
        attempted: false,
        eligible: false,
        reason: `Pipeline outcome is '${pipelineOutcome.outcome}', not 'valid'.`,
      };
    }

    if (analyticsInput.decision !== "ALLOW") {
      return {
        attempted: false,
        eligible: false,
        reason: `Decision '${analyticsInput.decision}' is not eligible for analytics submission.`,
      };
    }

    if (
      analyticsInput.behaviorScore === null ||
      !Number.isFinite(analyticsInput.behaviorScore)
    ) {
      return {
        attempted: false,
        eligible: false,
        reason: "No behavior suspicion score is available.",
      };
    }

    const valid = pipelineOutcome;
    const resolved = resolveSettings(pipelineInput.settings);

    const result = await aggregateBehaviorBatch(
      {
        serverId: pipelineInput.serverId,
        visitorId: valid.visitorId,
        batch: valid.sanitizedBatch,
        settings: resolved.settings,
        decision: analyticsInput.decision,
        behaviorScore: analyticsInput.behaviorScore,
        decisiveExclusion: analyticsInput.decisiveExclusion,
        simulation: analyticsInput.simulation,
        similarityCommittedVisits: valid.similarity.committedVisits,
        exclusionScoreThreshold: analyticsInput.exclusionScoreThreshold,
      },
      analyticsInput.storeOptions,
    );

    return {
      attempted: true,
      eligible: true,
      result,
      reason: result.reason,
    };
  } catch {
    return {
      attempted: false,
      eligible: false,
      reason: "Analytics submission encountered an unexpected error.",
    };
  }
}
