// gateway/tests/behavior/ai-feature-contract.test.ts
// ==================================================================
// Gateway Step A — the behavior vector handed to the AI Service must match
// ai-service/app/features/behavior_features.py exactly:
//   - all 31 features
//   - exact AI-defined order
//   - AI-defined neutral value for anything not observed
//   - never NaN / Infinity
//   - deterministic for the same input state
// ==================================================================

import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return {};
    }
  },
}));

import {
  buildBehaviorDataForAi,
  collectAiBuild,
  type CollectorContext,
} from "../../src/risk/signalsCollector";
import {
  buildAnalyzeRequest,
  BEHAVIOR_FEATURE_ORDER,
  BEHAVIOR_FEATURE_NEUTRAL,
  BEHAVIOR_FEATURE_SCHEMA_VERSION,
} from "../../src/services/ai.client";
import type { BehaviorPipelineOutcome } from "../../src/behavior/pipeline";

const AI_FEATURES_PATH = resolve(
  __dirname,
  "../../../ai-service/app/features/behavior_features.py",
);

// ======================================================
// AI Service source of truth (parsed from the Python module)
// ======================================================

function readAiFeatureModule(): string {
  return readFileSync(AI_FEATURES_PATH, "utf8");
}

function parseAiFeatureOrder(source: string): string[] {
  const block = source.match(
    /BEHAVIOR_FEATURE_ORDER:\s*Tuple\[str,\s*\.\.\.\]\s*=\s*\(([\s\S]*?)\n\)/,
  );
  if (!block) throw new Error("BEHAVIOR_FEATURE_ORDER not found in AI module");
  return Array.from(block[1].matchAll(/"([A-Za-z0-9_]+)"/g)).map((m) => m[1]);
}

function parseAiNeutrals(source: string): Record<string, number> {
  const neutrals: Record<string, number> = {};
  const re =
    /"([A-Za-z0-9_]+)"\s*:\s*\(\s*[-+0-9.eE]+\s*,\s*[-+0-9.eE]+\s*,\s*([-+0-9.eE]+)\s*\)/g;
  for (const m of source.matchAll(re)) {
    neutrals[m[1]] = Number(m[2]);
  }
  return neutrals;
}

// ======================================================
// Pipeline outcome fixture
// ======================================================

type FeatureOverride = Partial<{
  available: boolean;
  value: unknown;
}>;

function feature(id: string, value: number, available = true) {
  return {
    id,
    unit: "none" as const,
    value,
    sampleCount: 4,
    available,
    unavailableReason: available ? null : "protocol_unsupported",
    scorable: available,
    note: "",
  };
}

function outcomeWith(
  overrides: Record<string, FeatureOverride> = {},
  batchSeq: unknown = 7,
): BehaviorPipelineOutcome {
  const features: Record<string, unknown> = {};
  for (const id of BEHAVIOR_FEATURE_ORDER) {
    const o = overrides[id] ?? {};
    const available = o.available ?? true;
    const value = "value" in o ? o.value : 42;
    features[id] = feature(id, value as number, available);
  }

  return {
    outcome: "valid",
    features: {
      schemaVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
      features,
      meta: { modality: "mouse" },
    },
    signals: { confidence: 0.9, score: 0.2 },
    sanitizedBatch: { seq: batchSeq },
  } as unknown as BehaviorPipelineOutcome;
}

function ctx(overrides: Partial<CollectorContext> = {}): CollectorContext {
  return {
    orgId: "org-contract",
    requestId: "req-contract",
    ip: "198.51.100.7",
    path: "/checkout",
    method: "GET",
    behaviorEnabled: true,
    behaviorSampleIncluded: true,
    ...overrides,
  };
}

// ======================================================
// 1. Contract with the AI Service source of truth
// ======================================================

describe("Gateway ↔ AI Service behavior feature contract", () => {
  it("uses the exact AI feature order", () => {
    const aiOrder = parseAiFeatureOrder(readAiFeatureModule());
    expect(aiOrder).toHaveLength(31);
    expect([...BEHAVIOR_FEATURE_ORDER]).toEqual(aiOrder);
  });

  it("uses the exact AI neutral values", () => {
    const aiNeutrals = parseAiNeutrals(readAiFeatureModule());
    expect(Object.keys(aiNeutrals).sort()).toEqual(
      [...BEHAVIOR_FEATURE_ORDER].sort(),
    );
    for (const id of BEHAVIOR_FEATURE_ORDER) {
      expect(BEHAVIOR_FEATURE_NEUTRAL[id]).toBe(aiNeutrals[id]);
    }
  });

  it("keeps the feature version the AI Service declares", () => {
    const source = readAiFeatureModule();
    const declared = source.match(
      /BEHAVIOR_FEATURE_SCHEMA_VERSION\s*(?::\s*int)?\s*=\s*(\d+)/,
    );
    expect(declared).not.toBeNull();
    expect(Number(declared![1])).toBe(BEHAVIOR_FEATURE_SCHEMA_VERSION);
  });
});

// ======================================================
// 2. Vector completeness / ordering / neutrals
// ======================================================

describe("buildBehaviorDataForAi — 31 features in AI order", () => {
  it("emits every feature in the AI-defined order", () => {
    const data = buildBehaviorDataForAi(
      ctx({ behaviorPipelineResult: outcomeWith() }),
    );
    expect(data).not.toBeNull();
    expect(Object.keys(data!.attributes)).toEqual([...BEHAVIOR_FEATURE_ORDER]);
    expect(Object.keys(data!.attributes)).toHaveLength(31);
  });

  it("substitutes the AI neutral value for unavailable features", () => {
    const data = buildBehaviorDataForAi(
      ctx({
        behaviorPipelineResult: outcomeWith({
          pointerStraightLineRatio: { available: false },
          summaryIntegrity: { available: false },
          clickIntervalMs: { available: false },
        }),
      }),
    );

    const attributes = data!.attributes;
    expect(attributes.pointerStraightLineRatio).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.pointerStraightLineRatio,
    );
    expect(attributes.summaryIntegrity).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.summaryIntegrity,
    );
    expect(attributes.clickIntervalMs).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.clickIntervalMs,
    );
    // Observed features are untouched.
    expect(attributes.dwellMs).toBe(42);
  });

  it("never emits NaN or Infinity for invalid feature values", () => {
    const data = buildBehaviorDataForAi(
      ctx({
        behaviorPipelineResult: outcomeWith({
          dwellMs: { value: Number.NaN },
          clickIntervalMs: { value: Number.POSITIVE_INFINITY },
          scrollDepthPercent: { value: Number.NEGATIVE_INFINITY },
          eventsPerBatch: { value: "12" },
        }),
      }),
    );

    expect(data).not.toBeNull();
    for (const [id, value] of Object.entries(data!.attributes)) {
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value)).toBe(true);
      expect(value).not.toBeNaN();
      expect(id.length).toBeGreaterThan(0);
    }
    expect(data!.attributes.dwellMs).toBe(BEHAVIOR_FEATURE_NEUTRAL.dwellMs);
    expect(data!.attributes.clickIntervalMs).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.clickIntervalMs,
    );
    expect(data!.attributes.scrollDepthPercent).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.scrollDepthPercent,
    );
    expect(data!.attributes.eventsPerBatch).toBe(
      BEHAVIOR_FEATURE_NEUTRAL.eventsPerBatch,
    );
  });

  it("is deterministic for the same input state", () => {
    const outcome = outcomeWith({ dwellMs: { available: false } });
    const first = buildBehaviorDataForAi(
      ctx({ behaviorPipelineResult: outcome }),
    );
    const second = buildBehaviorDataForAi(
      ctx({ behaviorPipelineResult: outcome }),
    );
    expect(second).toEqual(first);
  });

  it("omits the block entirely when nothing was actually observed", () => {
    const overrides: Record<string, FeatureOverride> = {};
    for (const id of BEHAVIOR_FEATURE_ORDER)
      overrides[id] = { available: false };

    expect(
      buildBehaviorDataForAi(
        ctx({ behaviorPipelineResult: outcomeWith(overrides) }),
      ),
    ).toBeNull();
  });

  it("omits the block when the visitor is ineligible or the pipeline is invalid", () => {
    const outcome = outcomeWith();
    expect(
      buildBehaviorDataForAi(
        ctx({ behaviorEnabled: false, behaviorPipelineResult: outcome }),
      ),
    ).toBeNull();
    expect(
      buildBehaviorDataForAi(
        ctx({ behaviorSampleIncluded: false, behaviorPipelineResult: outcome }),
      ),
    ).toBeNull();
    expect(
      buildBehaviorDataForAi(
        ctx({
          behaviorPipelineResult: {
            outcome: "missing",
            reason: "none",
          } as never,
        }),
      ),
    ).toBeNull();
    expect(
      buildBehaviorDataForAi(
        ctx({ behaviorPipelineResult: outcomeWith({}, 1.5) }),
      ),
    ).toBeNull();
  });

  it("carries the AI feature version, batch number and device type", () => {
    const data = buildBehaviorDataForAi(
      ctx({ behaviorPipelineResult: outcomeWith() }),
    );
    expect(data!.featureVersion).toBe(BEHAVIOR_FEATURE_SCHEMA_VERSION);
    expect(data!.batchNumber).toBe(7);
    expect(data!.deviceType).toBe("mouse");
    expect(data!.confidence).toBe(0.9);
  });
});

// ======================================================
// 3. Wire body
// ======================================================

describe("AI request body carries the complete vector", () => {
  it("sends all 31 attributes in AI order on the wire", () => {
    const body = buildAnalyzeRequest(
      collectAiBuild(
        ctx({
          behaviorPipelineResult: outcomeWith({
            dwellMs: { available: false },
          }),
        }),
        "pre_decision",
      ),
    );

    expect(body.behavior).not.toBeNull();
    const behavior = body.behavior as { attributes: Record<string, number> };
    expect(Object.keys(behavior.attributes)).toEqual([
      ...BEHAVIOR_FEATURE_ORDER,
    ]);
    expect(behavior.attributes.dwellMs).toBe(BEHAVIOR_FEATURE_NEUTRAL.dwellMs);
  });
});

// ======================================================
// 4. Simulation marking
// ======================================================

describe("simulation traffic is marked for the AI Service", () => {
  it("marks simulation traffic in extra.simulation", () => {
    const build = collectAiBuild(
      ctx({
        behaviorPipelineResult: outcomeWith(),
        simulation: { active: true, runId: "run-1", persona: "bot" },
      }),
      "pre_decision",
    );

    const simulation = build.extra?.simulation as
      { active?: boolean; runId?: string } | undefined;
    expect(simulation?.active).toBe(true);
    expect(simulation?.runId).toBe("run-1");
  });

  it("does not mark real traffic as simulation", () => {
    const build = collectAiBuild(
      ctx({ behaviorPipelineResult: outcomeWith() }),
      "pre_decision",
    );
    expect(build.extra?.simulation).toBeUndefined();
  });
});
