// gateway/tests/integration/gateway-ai-live-integration.test.ts
// ==================================================================
// Gateway → AI Service LIVE integration.
//
// These tests use the real Gateway AI client over real HTTP against a
// running AI Service. Nothing about the AI transport is mocked here.
//
// Requirements (otherwise the suite is reported BLOCKED and skipped):
//   • AI Service reachable at FALVEX_GW_AI_IT_URL (default http://127.0.0.1:8001)
//   • FALVEX_GW_AI_IT_ORG — a test organization whose behavior model is READY and
//     in SHADOW mode (see ai-service/tests/behavior_it_setup.py)
//   • AI_INTERNAL_SECRET matching the AI Service token (defaults to .env)
//
// The "AI unavailable" and "invalid response" cases intentionally point the
// real client at a dead port / a local stub server — the transport is real,
// the endpoint is not the AI Service.
// ==================================================================

import { afterAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return {};
    }
  },
}));

const AI_URL = process.env.FALVEX_GW_AI_IT_URL ?? "http://127.0.0.1:8001";
const ORG = process.env.FALVEX_GW_AI_IT_ORG ?? "";
const TOKEN =
  process.env.FALVEX_GW_AI_IT_TOKEN ?? process.env.AI_INTERNAL_SECRET ?? "";

process.env.AI_URL = AI_URL;
process.env.AI_ENABLED = "true";
if (TOKEN) process.env.AI_INTERNAL_SECRET = TOKEN;

const {
  analyzeWithAi,
  buildAnalyzeRequest,
  BEHAVIOR_FEATURE_ORDER,
  BEHAVIOR_FEATURE_SCHEMA_VERSION,
} = await import("../../src/services/ai.client");
const { collectAiBuild } = await import("../../src/risk/signalsCollector");
type CollectorContext =
  import("../../src/risk/signalsCollector").CollectorContext;
type BehaviorPipelineOutcome =
  import("../../src/behavior/pipeline").BehaviorPipelineOutcome;

// ======================================================
// Fixtures
// ======================================================

function feature(id: string, value: number) {
  return {
    id,
    unit: "none" as const,
    value,
    sampleCount: 4,
    available: true,
    unavailableReason: null,
    scorable: true,
    note: "",
  };
}

function outcomeWith(value: number, seq = 7): BehaviorPipelineOutcome {
  const features: Record<string, unknown> = {};
  for (const id of BEHAVIOR_FEATURE_ORDER as readonly string[]) {
    features[id] = feature(id, value);
  }
  return {
    outcome: "valid",
    features: {
      schemaVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
      features,
      meta: { modality: "mouse" },
    },
    signals: { confidence: 0.9, score: 0.2 },
    sanitizedBatch: { seq },
  } as unknown as BehaviorPipelineOutcome;
}

function ctx(overrides: Partial<CollectorContext> = {}): CollectorContext {
  return {
    orgId: ORG,
    requestId: `it-${Math.random().toString(36).slice(2, 10)}`,
    sessionId: `it-sess-${Math.random().toString(36).slice(2, 10)}`,
    ip: "198.51.100.90",
    path: "/checkout",
    method: "GET",
    userAgent: "gateway-live-it",
    behaviorEnabled: true,
    behaviorSampleIncluded: true,
    ...overrides,
  } as CollectorContext;
}

function build(overrides: Partial<CollectorContext> = {}) {
  return collectAiBuild(ctx(overrides), "pre_decision");
}

// ======================================================
// Reachability gate
// ======================================================

async function isReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const reachable = await isReachable(AI_URL);
const skipReason = !ORG
  ? "FALVEX_GW_AI_IT_ORG is not set — live integration BLOCKED"
  : !reachable
    ? `AI Service unreachable at ${AI_URL} — live integration BLOCKED`
    : "";

if (skipReason) {
  console.warn(`[gateway-ai-live-integration] SKIPPED: ${skipReason}`);
}

// ======================================================
// 1. Live Gateway → AI scenarios
// ======================================================

describe.skipIf(skipReason !== "")("Gateway → AI live integration", () => {
  it("1. existing behavior is preserved when no behavior data is sent", async () => {
    const res = await analyzeWithAi(
      build({ behaviorPipelineResult: undefined }),
    );

    expect(res.ok).toBe(true);
    expect(res.failed).toBe(false);
    expect(typeof res.anomalyScore).toBe("number");
    expect(typeof res.surgeDetected).toBe("boolean");
    expect(res.recommendation).not.toBeNull();
    expect(Array.isArray(res.reasons)).toBe(true);
    expect(res.behaviorScore).toBeUndefined();
    expect(res.behavior?.available).toBe(false);
    expect(res.behavior?.score).toBeNull();
  });

  it("2. SHADOW org returns an available behavior score", async () => {
    const res = await analyzeWithAi(
      build({ behaviorPipelineResult: outcomeWith(42) }),
    );

    expect(res.ok).toBe(true);
    expect(res.behavior).not.toBeNull();
    expect(res.behavior?.available).toBe(true);
    expect(res.behavior?.status).toBe("ready");
    expect(res.behavior?.rolloutMode).toBe("shadow");
    expect(typeof res.behaviorScore).toBe("number");
    expect(Number.isFinite(res.behaviorScore as number)).toBe(true);
    expect(res.behaviorScore as number).toBeGreaterThanOrEqual(0);
    expect(res.behaviorScore as number).toBeLessThanOrEqual(1);
  });

  it("3. a high behavior score never changes anomaly, surge or the recommendation", async () => {
    const baseline = await analyzeWithAi(
      build({ behaviorPipelineResult: outcomeWith(42) }),
    );
    const extreme = await analyzeWithAi(
      build({ behaviorPipelineResult: outcomeWith(1_000_000, 8) }),
    );

    expect(baseline.ok).toBe(true);
    expect(extreme.ok).toBe(true);

    expect(extreme.anomalyScore).toBe(baseline.anomalyScore);
    expect(extreme.recommendation).toBe(baseline.recommendation);
    expect(extreme.surgeDetected).toBe(baseline.surgeDetected);
    expect(extreme.confidence).toBe(baseline.confidence);
    expect(extreme.pathSensitivity).toBe(baseline.pathSensitivity);
  });

  it("4. an organization without a behavior model stays unavailable", async () => {
    const res = await analyzeWithAi(
      build({
        orgId: `${ORG}-missing`,
        behaviorPipelineResult: outcomeWith(42),
      }),
    );

    expect(res.ok).toBe(true);
    expect(res.behavior?.available).toBe(false);
    expect(res.behavior?.score).toBeNull();
    expect(res.behaviorScore).toBeUndefined();
    expect(res.behavior?.status).not.toBe("ready");
  });

  it("5. tenant isolation — another org never receives this org score", async () => {
    const mine = await analyzeWithAi(
      build({ behaviorPipelineResult: outcomeWith(42) }),
    );
    const other = await analyzeWithAi(
      build({ orgId: `${ORG}-other`, behaviorPipelineResult: outcomeWith(42) }),
    );

    expect(mine.behavior?.available).toBe(true);
    expect(other.behavior?.available).toBe(false);
    expect(other.behaviorScore).toBeUndefined();
  });

  it("6. simulation traffic is marked on the wire and still scores", async () => {
    const simulationCtx = ctx({
      behaviorPipelineResult: outcomeWith(42),
      simulation: { active: true, runId: "it-run-1", persona: "bot" },
    } as Partial<CollectorContext>);

    const body = buildAnalyzeRequest(
      collectAiBuild(simulationCtx, "pre_decision"),
    );
    expect(
      (body.extra as { simulation?: { active?: boolean } })?.simulation?.active,
    ).toBe(true);

    const res = await analyzeWithAi(
      collectAiBuild(simulationCtx, "pre_decision"),
    );
    expect(res.ok).toBe(true);
    expect(res.behavior?.available).toBe(true);
  });

  it("7. the request carries the trusted org id and the full 31-feature vector", async () => {
    const body = buildAnalyzeRequest(
      build({ behaviorPipelineResult: outcomeWith(42) }),
    );

    expect(body.org_id).toBe(ORG);
    const behavior = body.behavior as {
      attributes: Record<string, number>;
    } | null;
    expect(behavior).not.toBeNull();
    expect(Object.keys(behavior!.attributes)).toEqual([
      ...BEHAVIOR_FEATURE_ORDER,
    ]);
    expect(Object.keys(behavior!.attributes)).toHaveLength(31);
  });
});

// ======================================================
// 2. Transport failures (real client, non-AI endpoint)
// ======================================================

describe("Gateway AI transport failures", () => {
  let stub: Server | null = null;

  afterAll(async () => {
    if (stub) {
      await new Promise<void>((resolve) => stub!.close(() => resolve()));
      stub = null;
    }
  });

  it("8. an unreachable AI Service never fabricates a behavior score", async () => {
    vi.resetModules();
    process.env.AI_URL = "http://127.0.0.1:9";
    const { analyzeWithAi: fresh } =
      await import("../../src/services/ai.client");
    const { collectAiBuild: freshCollect } =
      await import("../../src/risk/signalsCollector");

    const res = await fresh(
      freshCollect(
        {
          orgId: ORG || "it-org",
          requestId: "it-unreachable",
          ip: "198.51.100.91",
          path: "/checkout",
          method: "GET",
          behaviorEnabled: true,
          behaviorSampleIncluded: true,
          behaviorPipelineResult: outcomeWith(42),
        } as CollectorContext,
        "pre_decision",
      ),
    );

    expect(res.ok).toBe(false);
    expect(res.failed).toBe(true);
    expect(res.behavior).toBeNull();
    expect(res.behaviorScore).toBeUndefined();
    expect(["ai_refused", "ai_network_error", "ai_timeout"]).toContain(
      res.failReason,
    );

    process.env.AI_URL = AI_URL;
  });

  it("9. a malformed AI response never fabricates a behavior score", async () => {
    stub = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ behavior: { score: 0.5 } }));
    });
    await new Promise<void>((resolve) =>
      stub!.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (stub.address() as AddressInfo).port;

    vi.resetModules();
    process.env.AI_URL = `http://127.0.0.1:${port}`;
    const { analyzeWithAi: fresh } =
      await import("../../src/services/ai.client");
    const { collectAiBuild: freshCollect } =
      await import("../../src/risk/signalsCollector");

    const res = await fresh(
      freshCollect(
        {
          orgId: ORG || "it-org",
          requestId: "it-malformed",
          ip: "198.51.100.92",
          path: "/checkout",
          method: "GET",
          behaviorEnabled: true,
          behaviorSampleIncluded: true,
          behaviorPipelineResult: outcomeWith(42),
        } as CollectorContext,
        "pre_decision",
      ),
    );

    expect(res.ok).toBe(false);
    expect(res.failReason).toBe("ai_bad_shape");
    expect(res.behavior).toBeNull();
    expect(res.behaviorScore).toBeUndefined();

    process.env.AI_URL = AI_URL;
  });
});
