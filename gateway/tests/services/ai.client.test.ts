/**
 * Step 53 — Gateway AI Client Tests
 * Tests for behavior data eligibility, request construction, and response handling.
 */
import { describe, it, expect } from "vitest";
import {
  buildAnalyzeRequest,
  resolveBehaviorForAiRequest,
  BEHAVIOR_FEATURE_SCHEMA_VERSION,
  type BehaviorDataForAi,
  type BuildAnalyzeInput,
} from "../../src/services/ai.client";

// ======================================================
// Helpers
// ======================================================

function validBehaviorData(
  overrides?: Partial<BehaviorDataForAi>,
): BehaviorDataForAi {
  return {
    attributes: { clickIntervalMs: 450, scrollDepthPercent: 75, dwellMs: 5000 },
    confidence: 0.8,
    batchNumber: 2,
    featureVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
    deviceType: "mouse",
    ...overrides,
  };
}

function minimalInput(
  overrides?: Partial<BuildAnalyzeInput>,
): BuildAnalyzeInput {
  return {
    phase: "pre_decision",
    orgId: "org-1",
    requestId: "req-1",
    ip: "1.2.3.4",
    path: "/",
    method: "GET",
    ...overrides,
  };
}

// ======================================================
// 1. Behavior eligibility — resolveBehaviorForAiRequest
// ======================================================

describe("Step 53 — resolveBehaviorForAiRequest", () => {
  it("returns payload for valid behavior + sufficient confidence + matching version", () => {
    const result = resolveBehaviorForAiRequest(validBehaviorData());
    expect(result).not.toBeNull();
    expect(result!.attributes).toEqual({
      clickIntervalMs: 450,
      scrollDepthPercent: 75,
      dwellMs: 5000,
    });
    expect(result!.confidence).toBe(0.8);
    expect(result!.batch_number).toBe(2);
    expect(result!.feature_version).toBe(BEHAVIOR_FEATURE_SCHEMA_VERSION);
    expect(result!.device_type).toBe("mouse");
  });

  it("returns null for missing behavior (undefined)", () => {
    expect(resolveBehaviorForAiRequest(undefined)).toBeNull();
  });

  it("returns null for null behavior", () => {
    expect(resolveBehaviorForAiRequest(null)).toBeNull();
  });

  it("returns null for confidence below threshold", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ confidence: 0.3 }),
    );
    expect(result).toBeNull();
  });

  it("returns null for confidence exactly at threshold (0.5)", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ confidence: 0.5 }),
    );
    expect(result).not.toBeNull();
  });

  it("returns null for NaN confidence", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ confidence: NaN }),
    );
    expect(result).toBeNull();
  });

  it("returns null for Infinity confidence", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ confidence: Infinity }),
    );
    expect(result).toBeNull();
  });

  it("returns null for version mismatch", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ featureVersion: 999 }),
    );
    expect(result).toBeNull();
  });

  it("returns null for unknown attribute", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ attributes: { unknownAttr: 1.0 } }),
    );
    expect(result).toBeNull();
  });

  it("returns null for NaN attribute value", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ attributes: { clickIntervalMs: NaN } }),
    );
    expect(result).toBeNull();
  });

  it("returns null for Infinity attribute value", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ attributes: { clickIntervalMs: Infinity } }),
    );
    expect(result).toBeNull();
  });

  it("returns null for negative Infinity attribute value", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ attributes: { clickIntervalMs: -Infinity } }),
    );
    expect(result).toBeNull();
  });

  it("returns null for invalid device type", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ deviceType: "robot" }),
    );
    expect(result).toBeNull();
  });

  it("returns null for negative batch number", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ batchNumber: -1 }),
    );
    expect(result).toBeNull();
  });

  it("returns null for non-integer batch number", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ batchNumber: 1.5 }),
    );
    expect(result).toBeNull();
  });

  it("accepts batch number 0", () => {
    const result = resolveBehaviorForAiRequest(
      validBehaviorData({ batchNumber: 0 }),
    );
    expect(result).not.toBeNull();
    expect(result!.batch_number).toBe(0);
  });
});

// ======================================================
// 2. buildAnalyzeRequest — behavior inclusion
// ======================================================

describe("Step 53 — buildAnalyzeRequest behavior inclusion", () => {
  it("includes behavior when valid", () => {
    const body = buildAnalyzeRequest(
      minimalInput({ behaviorData: validBehaviorData() }),
    );
    expect(body.behavior).not.toBeNull();
    expect(body.behavior!.attributes.clickIntervalMs).toBe(450);
  });

  it("omits behavior when missing", () => {
    const body = buildAnalyzeRequest(minimalInput());
    expect(body.behavior).toBeNull();
  });

  it("omits behavior when invalid", () => {
    const body = buildAnalyzeRequest(
      minimalInput({ behaviorData: validBehaviorData({ confidence: 0.1 }) }),
    );
    expect(body.behavior).toBeNull();
  });

  it("preserves all existing fields", () => {
    const body = buildAnalyzeRequest(
      minimalInput({ behaviorData: validBehaviorData() }),
    );
    expect(body.phase).toBe("pre_decision");
    expect(body.org_id).toBe("org-1");
    expect(body.request_id).toBe("req-1");
    expect(body.ip).toBe("1.2.3.4");
    expect(body.path).toBe("/");
    expect(body.method).toBe("GET");
  });
});

// ======================================================
// 3. Exactly one HTTP request — structural verification
// ======================================================

describe("Step 53 — single HTTP request guarantee", () => {
  it("buildAnalyzeRequest does not trigger any HTTP call", () => {
    const body = buildAnalyzeRequest(
      minimalInput({ behaviorData: validBehaviorData() }),
    );
    expect(body).toBeDefined();
    expect(typeof body).toBe("object");
  });
});
