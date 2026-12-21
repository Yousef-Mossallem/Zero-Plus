// gateway/src/logging/event-logger.behavior.test.ts
// ==================================================================
// Step 57 — Behavior Event Logging Tests
// ==================================================================

import { describe, it, expect, vi } from "vitest";
import { buildSecurityEvent, type EventLoggerInput } from "./event-logger";
import type { AiAnalyzeResult, AiBehaviorResult } from "../services/ai.client";

// Mock the backend client to prevent actual HTTP calls
vi.mock("../services/backend.client", () => ({
  sendSecurityEvent: vi.fn().mockResolvedValue({ id: "evt-1" }),
  sendSecurityEventsBatch: vi
    .fn()
    .mockResolvedValue({ summary: { failed: 0 }, results: [] }),
  applyReputation: vi.fn().mockResolvedValue(undefined),
}));

function baseInput(
  overrides: Partial<EventLoggerInput> = {},
): EventLoggerInput {
  return {
    organizationId: "org-1",
    serverId: "srv-1",
    ipAddress: "1.2.3.4",
    path: "/page",
    method: "GET",
    riskScore: 40,
    decision: "ALLOW",
    ...overrides,
  };
}

describe("Step 57 — Behavior Event Logging", () => {
  describe("buildSecurityEvent — behavior in reasonDetails", () => {
    it("1. valid behavior metadata is included in reason details", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.65,
          behaviorConfidence: 0.85,
          behaviorBatchNumber: 5,
          behaviorEvidenceCodes: [
            "BATCH_EXACT_REPLAY",
            "TIMELINE_CONTRADICTION_IMPOSSIBLE",
          ],
          behaviorContribution: 8,
          behaviorGroupBreakdown: { interaction: 0.7, navigationTiming: 0.5 },
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      expect(details.behavior).toBeDefined();

      const behavior = details.behavior as Record<string, unknown>;
      expect(behavior.state).toBe("valid");
      expect(behavior.score).toBe(0.65);
      expect(behavior.confidence).toBe(0.85);
      expect(behavior.batchNumber).toBe(5);
      expect(behavior.contribution).toBe(8);
      expect(behavior.evidenceCodes).toEqual([
        "BATCH_EXACT_REPLAY",
        "TIMELINE_CONTRADICTION_IMPOSSIBLE",
      ]);
      expect(behavior.groupBreakdown).toEqual({
        interaction: 0.7,
        navigationTiming: 0.5,
      });
    });

    it("2. behavior-disabled events do not contain a behavior object", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: false,
          behaviorState: "disabled",
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      expect(details.behavior).toBeUndefined();
    });

    it("3. missing behavior data does not create an empty object", () => {
      const event = buildSecurityEvent(baseInput());
      const details = event.reasonDetails as Record<string, unknown>;
      expect(details.behavior).toBeUndefined();
    });

    it("3b. no_data state creates minimal behavior object", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "no_data",
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      expect(details.behavior).toBeDefined();
      const behavior = details.behavior as Record<string, unknown>;
      expect(behavior.state).toBe("no_data");
      expect(behavior.score).toBeUndefined();
      expect(behavior.confidence).toBeUndefined();
    });

    it("4. raw behavior attributes and raw event data are never logged", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
        }),
      );

      const detailsStr = JSON.stringify(event.reasonDetails);
      // Must not contain raw behavior data keywords
      expect(detailsStr).not.toContain("mouseMovements");
      expect(detailsStr).not.toContain("keyboardEvents");
      expect(detailsStr).not.toContain("rawEvents");
      expect(detailsStr).not.toContain("rawAttributes");
      expect(detailsStr).not.toContain("interactionSequences");
    });

    it("5. evidence codes limit is enforced", () => {
      const manyCodes = Array.from({ length: 20 }, (_, i) => `CODE_${i}`);
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
          behaviorEvidenceCodes: manyCodes,
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      const codes = behavior.evidenceCodes as string[];
      expect(codes.length).toBeLessThanOrEqual(8);
    });

    it("5b. group breakdown limit is enforced", () => {
      const manyGroups: Record<string, number> = {};
      for (let i = 0; i < 20; i++) {
        manyGroups[`group_${i}`] = 0.5;
      }

      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
          behaviorGroupBreakdown: manyGroups,
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      const groups = behavior.groupBreakdown as Record<string, number>;
      expect(Object.keys(groups).length).toBeLessThanOrEqual(4);
    });

    it("6. non-finite numeric values are safely handled", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: NaN,
          behaviorConfidence: Infinity,
          behaviorBatchNumber: -1,
          behaviorContribution: NaN,
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      expect(behavior.state).toBe("valid");
      expect(behavior.score).toBeUndefined();
      expect(behavior.confidence).toBeUndefined();
      expect(behavior.batchNumber).toBeUndefined();
      expect(behavior.contribution).toBeUndefined();
    });

    it("6b. out-of-range values are clamped", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 1.5,
          behaviorConfidence: -0.5,
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      expect(behavior.score).toBe(1);
      expect(behavior.confidence).toBe(0);
    });

    it("7. existing event details remain unchanged when behavior is absent", () => {
      const withBehavior = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
        }),
      );
      const withoutBehavior = buildSecurityEvent(baseInput());

      // Core fields should be the same
      expect(withBehavior.riskScore).toBe(withoutBehavior.riskScore);
      expect(withBehavior.decision).toBe(withoutBehavior.decision);
      expect(withBehavior.ipAddress).toBe(withoutBehavior.ipAddress);
    });

    it("8. the final object remains JSON-compatible", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.65,
          behaviorConfidence: 0.85,
          behaviorBatchNumber: 5,
          behaviorEvidenceCodes: ["BATCH_EXACT_REPLAY"],
          behaviorContribution: 8,
          behaviorGroupBreakdown: { interaction: 0.7 },
        }),
      );

      const serialized = JSON.stringify(event.reasonDetails);
      const parsed = JSON.parse(serialized);
      expect(parsed.behavior).toBeDefined();
      expect(parsed.behavior.state).toBe("valid");
      expect(parsed.behavior.score).toBe(0.65);
    });

    it("9. group breakdown values are clamped to [0,1]", () => {
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
          behaviorGroupBreakdown: {
            interaction: 1.5,
            navigationTiming: -0.3,
          },
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      const groups = behavior.groupBreakdown as Record<string, number>;
      expect(groups.interaction).toBe(1);
      expect(groups.navigationTiming).toBe(0);
    });

    it("10. evidence codes with oversized strings are truncated", () => {
      const longCode = "A".repeat(200);
      const event = buildSecurityEvent(
        baseInput({
          behaviorTrackingEnabled: true,
          behaviorState: "valid",
          behaviorScore: 0.5,
          behaviorConfidence: 0.8,
          behaviorEvidenceCodes: [longCode],
        }),
      );

      const details = event.reasonDetails as Record<string, unknown>;
      const behavior = details.behavior as Record<string, unknown>;
      const codes = behavior.evidenceCodes as string[];
      expect(codes[0].length).toBeLessThanOrEqual(64);
    });
  });
});

// ======================================================
// AI Service behavior result (observation only)
// ======================================================

describe("AI behavior result recording", () => {
  function aiResult(
    behavior: AiBehaviorResult | null,
    overrides: Partial<AiAnalyzeResult> = {},
  ): AiAnalyzeResult {
    return {
      ok: true,
      failed: false,
      anomalyScore: 0.12,
      recommendation: "allow",
      confidence: 0.8,
      sessionDriftScore: 0.05,
      surgeDetected: false,
      pathSensitivity: "low",
      reasons: [],
      future: null,
      comparison: null,
      behaviorScore: behavior?.available
        ? (behavior.score as number)
        : undefined,
      behavior,
      modelVersion: "anomaly-v1",
      raw: null,
      processingMs: 3,
      ...overrides,
    };
  }

  function behaviorResult(
    overrides: Partial<AiBehaviorResult> = {},
  ): AiBehaviorResult {
    return {
      score: 0.42,
      available: true,
      status: "ready",
      modelVersion: "behavior-v1",
      featureVersion: 1,
      rolloutMode: "shadow",
      invalid: false,
      ...overrides,
    };
  }

  function aiBehaviorOf(event: ReturnType<typeof buildSecurityEvent>) {
    const details = event.reasonDetails as Record<string, unknown>;
    const ai = details.ai as Record<string, unknown>;
    return ai.behavior as Record<string, unknown>;
  }

  it("records score, status, version and rollout mode", () => {
    const event = buildSecurityEvent(
      baseInput({ ai: aiResult(behaviorResult()) }),
    );

    expect(aiBehaviorOf(event)).toEqual({
      available: true,
      status: "ready",
      score: 0.42,
      modelVersion: "behavior-v1",
      featureVersion: 1,
      rolloutMode: "shadow",
      invalid: false,
    });
  });

  it("records an unavailable result without inventing a score", () => {
    const event = buildSecurityEvent(
      baseInput({
        ai: aiResult(
          behaviorResult({
            score: null,
            available: false,
            status: "not_ready",
          }),
        ),
      }),
    );

    const behavior = aiBehaviorOf(event);
    expect(behavior.available).toBe(false);
    expect(behavior.score).toBeNull();
    expect(behavior.status).toBe("not_ready");
  });

  it("flags a rejected score", () => {
    const event = buildSecurityEvent(
      baseInput({
        ai: aiResult(
          behaviorResult({
            score: null,
            available: false,
            status: "invalid_score",
            invalid: true,
          }),
        ),
      }),
    );

    const behavior = aiBehaviorOf(event);
    expect(behavior.invalid).toBe(true);
    expect(behavior.score).toBeNull();
  });

  it("omits the block when the AI returned no behavior data", () => {
    const event = buildSecurityEvent(baseInput({ ai: aiResult(null) }));
    expect(aiBehaviorOf(event)).toBeNull();
  });

  it("never records raw behavior attributes", () => {
    const event = buildSecurityEvent(
      baseInput({ ai: aiResult(behaviorResult()) }),
    );
    const serialized = JSON.stringify(event.reasonDetails);
    expect(serialized).not.toContain("attributes");
    expect(serialized).not.toContain("dwellMs");
    expect(serialized).not.toContain("clickIntervalMs");
  });

  it("truncates oversized AI-provided strings", () => {
    const event = buildSecurityEvent(
      baseInput({
        ai: aiResult(
          behaviorResult({
            status: "x".repeat(500),
            modelVersion: "m".repeat(500),
            rolloutMode: "r".repeat(500),
          }),
        ),
      }),
    );

    const behavior = aiBehaviorOf(event);
    expect((behavior.status as string).length).toBeLessThanOrEqual(64);
    expect((behavior.modelVersion as string).length).toBeLessThanOrEqual(64);
    expect((behavior.rolloutMode as string).length).toBeLessThanOrEqual(32);
  });
});
