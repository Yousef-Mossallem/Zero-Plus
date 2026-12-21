/**
 * Step 54 — Risk Engine Tests
 * Tests for behavior scoring, three-state semantics, fusion helper, and legacy regression.
 */
import { describe, it, expect } from "vitest";
import {
  calculateRisk,
  buildRiskSignals,
  emptyRiskSignals,
  componentsToMap,
  fuseBehaviorScore,
  RISK_WEIGHTS,
  BEHAVIOR_WEIGHT,
  MAX_RISK_SCORE,
  sumRiskWeights,
  type RiskSignals,
} from "../../src/core/risk.engine";

// ======================================================
// 1. Legacy regression — original five weights unchanged
// ======================================================

describe("Step 54 — Legacy regression", () => {
  it("original five weights sum to 100", () => {
    expect(sumRiskWeights()).toBe(100);
  });

  it("BEHAVIOR_WEIGHT is 15 and separate", () => {
    expect(BEHAVIOR_WEIGHT).toBe(15);
    expect(sumRiskWeights()).toBe(100);
  });

  it("undefined behavior → exact legacy score (clean visitor)", () => {
    const signals: RiskSignals = {
      badIp: false,
      badIpScore: null,
      highRequestRate: false,
      highRequestRateScore: null,
      aiAnomalyScore: 0.1,
      suspiciousFingerprint: false,
      suspiciousFingerprintScore: null,
      priorHistory: false,
      priorHistoryScore: null,
    };
    const result = calculateRisk(signals);
    expect(result.components).toHaveLength(5);
    expect(result.behaviorComponent).toBeUndefined();

    const legacyTotal = result.components.reduce(
      (s, c) => s + c.contribution,
      0,
    );
    expect(result.score).toBe(legacyTotal);
  });

  it("undefined behavior → exact legacy score (Tor + AI=0.8 + hard rate)", () => {
    const signals: RiskSignals = {
      badIp: true,
      badIpScore: 0.9,
      highRequestRate: true,
      highRequestRateScore: 1,
      aiAnomalyScore: 0.8,
      suspiciousFingerprint: false,
      suspiciousFingerprintScore: null,
      priorHistory: false,
      priorHistoryScore: null,
    };
    const resultWithoutBehavior = calculateRisk(signals);

    const signalsWithUndefinedBehavior: RiskSignals = {
      ...signals,
      behavior: undefined,
    };
    const resultWithUndefined = calculateRisk(signalsWithUndefinedBehavior);

    expect(resultWithoutBehavior.score).toBe(resultWithUndefined.score);
    expect(resultWithoutBehavior.components).toEqual(
      resultWithUndefined.components,
    );
    expect(resultWithUndefined.behaviorComponent).toBeUndefined();
  });

  it("emptyRiskSignals produces same result with or without undefined behavior", () => {
    const empty = emptyRiskSignals();
    const r1 = calculateRisk(empty);
    const r2 = calculateRisk({ ...empty, behavior: undefined });
    expect(r1.score).toBe(r2.score);
    expect(r1.components).toEqual(r2.components);
  });
});

// ======================================================
// 2. Behavior disabled (undefined)
// ======================================================

describe("Step 54 — Behavior disabled (undefined)", () => {
  it("no behavior component in components array", () => {
    const result = calculateRisk(emptyRiskSignals());
    const behaviorComp = result.components.find((c) => c.signal === "behavior");
    expect(behaviorComp).toBeUndefined();
  });

  it("no behavior key in componentsToMap", () => {
    const result = calculateRisk(emptyRiskSignals());
    const map = componentsToMap(result);
    expect("behavior" in map).toBe(false);
  });

  it("no behaviorComponent on result", () => {
    const result = calculateRisk(emptyRiskSignals());
    expect(result.behaviorComponent).toBeUndefined();
  });
});

// ======================================================
// 3. Behavior enabled but unavailable (null)
// ======================================================

describe("Step 54 — Behavior enabled but unavailable (null)", () => {
  it("behavior component exists", () => {
    const signals: RiskSignals = { ...emptyRiskSignals(), behavior: null };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent).toBeDefined();
  });

  it("contribution is zero", () => {
    const signals: RiskSignals = { ...emptyRiskSignals(), behavior: null };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("marked unavailable", () => {
    const signals: RiskSignals = { ...emptyRiskSignals(), behavior: null };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.unavailable).toBe(true);
  });

  it("behavior key exists in componentsToMap with zero", () => {
    const signals: RiskSignals = { ...emptyRiskSignals(), behavior: null };
    const result = calculateRisk(signals);
    const map = componentsToMap(result);
    expect(map["behavior"]).toBe(0);
  });

  it("score unchanged from legacy", () => {
    const base = emptyRiskSignals();
    const withNull: RiskSignals = { ...base, behavior: null };
    expect(calculateRisk(base).score).toBe(calculateRisk(withNull).score);
  });
});

// ======================================================
// 4. Valid behavior data
// ======================================================

describe("Step 54 — Valid behavior data", () => {
  it("low score + low confidence → small contribution", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0.2, confidence: 0.5 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent).toBeDefined();
    expect(result.behaviorComponent!.unavailable).toBe(false);
    // round(15 * 0.2 * 0.5) = round(1.5) = 2
    expect(result.behaviorComponent!.contribution).toBe(2);
  });

  it("high score + high confidence → large contribution", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0.9, confidence: 0.95 },
    };
    const result = calculateRisk(signals);
    // round(15 * 0.9 * 0.95) = round(12.825) = 13
    expect(result.behaviorComponent!.contribution).toBe(13);
  });

  it("max score + max confidence → 15", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 1.0, confidence: 1.0 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(15);
  });

  it("zero score → zero contribution", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0, confidence: 0.9 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("score below zero is clamped to 0", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: -0.5, confidence: 0.9 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("score above one is clamped to 1", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 1.5, confidence: 1.0 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(15);
  });

  it("confidence below zero is clamped to 0", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0.8, confidence: -0.5 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("confidence above one is clamped to 1", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0.8, confidence: 1.5 },
    };
    const result = calculateRisk(signals);
    // round(15 * 0.8 * 1.0) = 12
    expect(result.behaviorComponent!.contribution).toBe(12);
  });

  it("non-finite score → treated as 0", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: NaN, confidence: 0.9 },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("non-finite confidence → treated as 0", () => {
    const signals: RiskSignals = {
      ...emptyRiskSignals(),
      behavior: { score: 0.8, confidence: Infinity },
    };
    const result = calculateRisk(signals);
    expect(result.behaviorComponent!.contribution).toBe(0);
  });

  it("final score capped at 100", () => {
    const signals: RiskSignals = {
      badIp: true,
      badIpScore: 1,
      highRequestRate: true,
      highRequestRateScore: 1,
      aiAnomalyScore: 1,
      suspiciousFingerprint: true,
      suspiciousFingerprintScore: 1,
      priorHistory: true,
      priorHistoryScore: 1,
      behavior: { score: 1.0, confidence: 1.0 },
    };
    const result = calculateRisk(signals);
    expect(result.score).toBeLessThanOrEqual(100);
  });
});

// ======================================================
// 5. Component dictionary
// ======================================================

describe("Step 54 — Component dictionary", () => {
  it("undefined behavior → no behavior key", () => {
    const result = calculateRisk(emptyRiskSignals());
    const map = componentsToMap(result);
    expect("behavior" in map).toBe(false);
  });

  it("null behavior → behavior key with zero", () => {
    const result = calculateRisk({ ...emptyRiskSignals(), behavior: null });
    const map = componentsToMap(result);
    expect(map["behavior"]).toBe(0);
  });

  it("valid behavior → behavior key with calculated contribution", () => {
    const result = calculateRisk({
      ...emptyRiskSignals(),
      behavior: { score: 0.5, confidence: 1.0 },
    });
    const map = componentsToMap(result);
    // round(15 * 0.5 * 1.0) = 8
    expect(map["behavior"]).toBe(8);
  });

  it("existing component keys unchanged", () => {
    const result = calculateRisk({
      ...emptyRiskSignals(),
      badIp: true,
      badIpScore: 0.5,
      behavior: { score: 0.5, confidence: 1.0 },
    });
    const map = componentsToMap(result);
    expect("badIp" in map).toBe(true);
    expect("highRequestRate" in map).toBe(true);
    expect("aiAnomaly" in map).toBe(true);
    expect("suspiciousFingerprint" in map).toBe(true);
    expect("priorHistory" in map).toBe(true);
  });
});

// ======================================================
// 6. Fusion helper
// ======================================================

describe("Step 54 — fuseBehaviorScore", () => {
  it("missing AI score → uses rule score alone", () => {
    expect(fuseBehaviorScore(0.7)).toBe(0.7);
  });

  it("null AI score → uses rule score alone", () => {
    expect(fuseBehaviorScore(0.7, null)).toBe(0.7);
  });

  it("valid AI score → 60/40 blend", () => {
    // 0.8 * 0.6 + 0.6 * 0.4 = 0.48 + 0.24 = 0.72
    expect(fuseBehaviorScore(0.8, 0.6)).toBeCloseTo(0.72, 5);
  });

  it("both zero → zero", () => {
    expect(fuseBehaviorScore(0, 0)).toBe(0);
  });

  it("both one → one", () => {
    expect(fuseBehaviorScore(1, 1)).toBe(1);
  });

  it("rule score below zero → clamped", () => {
    expect(fuseBehaviorScore(-0.5)).toBe(0);
  });

  it("rule score above one → clamped", () => {
    expect(fuseBehaviorScore(1.5)).toBe(1);
  });

  it("AI score below zero → clamped", () => {
    // 0.5 * 0.6 + 0 * 0.4 = 0.3
    expect(fuseBehaviorScore(0.5, -0.5)).toBeCloseTo(0.3, 5);
  });

  it("AI score above one → clamped", () => {
    // 0.5 * 0.6 + 1.0 * 0.4 = 0.3 + 0.4 = 0.7
    expect(fuseBehaviorScore(0.5, 1.5)).toBeCloseTo(0.7, 5);
  });

  it("non-finite rule score → treated as 0", () => {
    expect(fuseBehaviorScore(NaN)).toBe(0);
  });

  it("non-finite AI score → uses rule alone", () => {
    expect(fuseBehaviorScore(0.6, NaN)).toBe(0.6);
  });

  it("non-finite AI Infinity → uses rule alone", () => {
    expect(fuseBehaviorScore(0.6, Infinity)).toBe(0.6);
  });

  it("does not mutate inputs", () => {
    const rule = 0.5;
    const ai = 0.8;
    fuseBehaviorScore(rule, ai);
    expect(rule).toBe(0.5);
    expect(ai).toBe(0.8);
  });
});

// ======================================================
// 7. buildRiskSignals — behavior passthrough
// ======================================================

describe("Step 54 — buildRiskSignals behavior", () => {
  it("passes behavior through when provided", () => {
    const signals = buildRiskSignals({
      behavior: { score: 0.5, confidence: 0.8 },
    });
    expect(signals.behavior).toEqual({ score: 0.5, confidence: 0.8 });
  });

  it("does not add behavior when not provided", () => {
    const signals = buildRiskSignals({});
    expect(signals.behavior).toBeUndefined();
  });
});
