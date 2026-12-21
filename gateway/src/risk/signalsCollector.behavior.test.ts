// gateway/src/risk/signalsCollector.behavior.test.ts
// ==================================================================
// Step 55 — Behavior Signals Collector Tests
// ==================================================================

import { describe, it, expect } from "vitest";
import {
  collectRiskSignals,
  collectBehaviorSignal,
  type CollectorContext,
} from "./signalsCollector";
import type { BehaviorPipelineOutcome } from "../behavior/pipeline";
import type { BehaviorSignalResult } from "../behavior/signals";

function baseContext(
  overrides: Partial<CollectorContext> = {},
): CollectorContext {
  return {
    orgId: "org-1",
    requestId: "req-1",
    ip: "1.2.3.4",
    path: "/page",
    method: "GET",
    ...overrides,
  };
}

function validPipelineOutcome(
  score: number,
  confidence: number,
  overrides?: Partial<BehaviorSignalResult>,
): BehaviorPipelineOutcome {
  const signals: BehaviorSignalResult = {
    featureSchemaVersion: 1,
    scoringVersion: 1,
    score,
    confidence,
    coverage: 0.8,
    groups: [],
    weakEvidence: [],
    strongEvidence: overrides?.strongEvidence ?? [],
    routerEligibleEvidence: overrides?.routerEligibleEvidence ?? [],
    featureSummary: {} as BehaviorSignalResult["featureSummary"],
    integrity: { summaryVerificationAvailable: false, note: "" },
    configurationIssues: [],
    ...overrides,
  };

  return {
    outcome: "valid",
    elapsedMs: 5,
    completedStages: [
      "settings",
      "decoder",
      "sanitizer",
      "timeline",
      "features",
      "similarity",
      "signals",
    ],
    features: {} as BehaviorPipelineOutcome extends {
      outcome: "valid";
      features: infer F;
    }
      ? F
      : never,
    signals,
    similarity: {} as BehaviorPipelineOutcome extends {
      outcome: "valid";
      similarity: infer S;
    }
      ? S
      : never,
    batch: {
      version: 1,
      trackingId: "tid",
      sessionId: "sid",
      seq: 3,
      modality: "mouse" as const,
      sentAt: "2024-01-01T00:00:00Z",
      events: [],
    },
    sanitizedBatch: {
      version: 1,
      trackingId: "tid",
      sessionId: "sid",
      seq: 3,
      modality: "mouse" as const,
      sentAt: "2024-01-01T00:00:00Z",
      events: [],
    },
    sanitizationResult: {
      batch: {} as never,
      removedEvents: 0,
      removedFields: 0,
      warnings: [],
    },
    visitorId: "visitor-1",
    timeline: { available: true, timestamps: [], windowMs: 1800000 },
    intervals: [],
    decision: "ALLOW" as const,
    decoderResult: { outcome: "valid", batch: {} as never },
  } as BehaviorPipelineOutcome;
}

describe("Step 55 — Behavior Signals Collector", () => {
  describe("collectBehaviorSignal", () => {
    it("1. disabled tracking leaves signal undefined", () => {
      const ctx = baseContext({ behaviorEnabled: false });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeUndefined();
      expect(result.strongEvidence).toEqual([]);
    });

    it("2. visitor outside sample leaves signal undefined", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: false,
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeUndefined();
    });

    it("3. excluded path leaves signal undefined", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        path: "/admin",
        behaviorResolvedSettings: {
          settings: {
            enableBehaviorTracking: true,
            behaviorRetentionDays: 30,
            behaviorSampleRate: 100,
            behaviorExcludedPaths: ["/admin"],
            behaviorCollectMouse: false,
            behaviorRequireConsent: false,
            behaviorUseBeacon: true,
          },
          enabled: true,
          usedFallback: false,
        },
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeUndefined();
    });

    it("4. eligible visitor with missing pipeline data produces null", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: { outcome: "missing", reason: "No payload" },
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });

    it("5. eligible visitor with valid pipeline data receives correct score and confidence", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(0.75, 0.9),
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toEqual({ score: 0.75, confidence: 0.9 });
      expect(result.batchNumber).toBe(3);
    });

    it("6. invalid pipeline data does not become a valid signal", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(NaN, 0.9),
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });

    it("6b. infinite score does not become a valid signal", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(Infinity, 0.9),
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });

    it("7. strong evidence is passed separately from ordinary risk signals", () => {
      const strongItem = {
        code: "BATCH_EXACT_REPLAY" as const,
        strength: "strong" as const,
        reason: "Exact replay detected",
        measuredValue: null,
        thresholdReference: "trusted context",
        routerEligible: true,
      };
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(0.5, 0.8, {
          strongEvidence: [strongItem],
          routerEligibleEvidence: [strongItem],
        }),
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toEqual({ score: 0.5, confidence: 0.8 });
      expect(result.strongEvidence).toHaveLength(1);
      expect(result.strongEvidence[0].code).toBe("BATCH_EXACT_REPLAY");
      expect(result.routerEligibleEvidence).toHaveLength(1);
    });

    it("8. collector does not execute the pipeline", () => {
      // The collector only reads behaviorPipelineResult from context.
      // If no result is provided, it returns null (not triggering anything).
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        // No behaviorPipelineResult set
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });

    it("9. existing risk signals remain unchanged when behavior is disabled", () => {
      const ctxWithoutBehavior = baseContext();
      const ctxWithBehaviorDisabled = baseContext({ behaviorEnabled: false });

      const signalsWithout = collectRiskSignals(ctxWithoutBehavior);
      const signalsWith = collectRiskSignals(ctxWithBehaviorDisabled);

      expect(signalsWithout.behavior).toBeUndefined();
      expect(signalsWith.behavior).toBeUndefined();
    });
  });

  describe("collectRiskSignals with behavior", () => {
    it("includes behavior signal in risk signals when valid", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(0.6, 0.85),
      });
      const signals = collectRiskSignals(ctx);
      expect(signals.behavior).toEqual({ score: 0.6, confidence: 0.85 });
    });

    it("sets behavior to null when eligible but no data", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: { outcome: "disabled", reason: "off" },
      });
      const signals = collectRiskSignals(ctx);
      expect(signals.behavior).toBeNull();
    });

    it("leaves behavior undefined when tracking disabled", () => {
      const ctx = baseContext({ behaviorEnabled: false });
      const signals = collectRiskSignals(ctx);
      expect(signals.behavior).toBeUndefined();
    });

    it("clamps score and confidence to [0,1]", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: validPipelineOutcome(1.5, -0.3),
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toEqual({ score: 1, confidence: 0 });
    });

    it("null pipeline result produces null signal", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: null,
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });

    it("timed_out pipeline result produces null signal", () => {
      const ctx = baseContext({
        behaviorEnabled: true,
        behaviorSampleIncluded: true,
        behaviorPipelineResult: {
          outcome: "timed_out",
          elapsedMs: 20,
          completedStages: ["settings"],
          decision: "ALLOW",
        },
      });
      const result = collectBehaviorSignal(ctx);
      expect(result.signal).toBeNull();
    });
  });
});
