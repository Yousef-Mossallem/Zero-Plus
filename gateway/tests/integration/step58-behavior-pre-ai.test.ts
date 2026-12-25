// gateway/tests/integration/step58-behavior-pre-ai.test.ts
// ==================================================================
// Step 58 — behavior must be available before AI request construction.
//
// Asserts, against the real app pipeline:
//   - the behavior pipeline runs exactly once per request
//   - it runs BEFORE analyzeWithAi receives its build
//   - the AI build carries the behavior result
//   - ineligible/disabled behavior contributes nothing
//   - errors/timeouts in behavior never break a visitor request
//   - simulation traffic is excluded from customer aggregation
// ==================================================================

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";

// Must be set before src/config is evaluated.
process.env.BEHAVIOR_TRACKING_ENABLED = "true";
process.env.BEHAVIOR_TRACKING_SECRET = "z".repeat(48);
process.env.AI_ENABLED = "true";
process.env.SIMULATION_ENABLED = "true";
process.env.SIMULATION_TOKEN_SECRET = "test-simulation-secret-0123456789";

// ======================================================
// In-memory Redis stand-in
// ======================================================

const strings = new Map<string, string>();

const mockRedis = {
  on: vi.fn(),
  ping: vi.fn(async () => "PONG"),
  get: vi.fn(async (key: string) => strings.get(key) ?? null),
  mget: vi.fn(async (...keys: string[]) =>
    keys.map((k) => strings.get(k) ?? null),
  ),
  set: vi.fn(async (key: string, value: string) => {
    strings.set(key, value);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    let n = 0;
    for (const k of keys) if (strings.delete(k)) n++;
    return n;
  }),
  incr: vi.fn(async (key: string) => {
    const next = Number(strings.get(key) ?? "0") + 1;
    strings.set(key, String(next));
    return next;
  }),
  expire: vi.fn(async () => 1),
  ttl: vi.fn(async () => -1),
  sadd: vi.fn(async () => 1),
  srem: vi.fn(async () => 1),
  smembers: vi.fn(async () => []),
  zadd: vi.fn(async () => 1),
  zrange: vi.fn(async () => []),
  zrem: vi.fn(async () => 0),
  zcard: vi.fn(async () => 0),
  hset: vi.fn(async () => 1),
  hget: vi.fn(async () => null),
  hgetall: vi.fn(async () => ({})),
  hincrby: vi.fn(async () => 1),
  hincrbyfloat: vi.fn(async () => 1),
  eval: vi.fn(async () => 1),
  keys: vi.fn(async () => []),
  scan: vi.fn(async () => ["0", []]),
  quit: vi.fn(async () => "OK"),
  disconnect: vi.fn(),
  pipeline: vi.fn(() => {
    const ops: Array<() => void> = [];
    const pipe: Record<string, unknown> = {};
    for (const name of ["set", "sadd", "del", "expire", "incr", "hset"]) {
      pipe[name] = (...args: unknown[]) => {
        ops.push(() => {
          if (name === "set") strings.set(args[0] as string, args[1] as string);
        });
        return pipe;
      };
    }
    pipe.exec = async () => {
      for (const op of ops) op();
      return [];
    };
    return pipe;
  }),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

// ======================================================
// Backend + origin stand-ins
// ======================================================

const TEST_HOST = "behavior.example.com";
const TEST_ORG = "org-behavior";
const TEST_SERVER_ID = "server-behavior";

function makePolicy(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG,
    allowMaxScore: 30,
    rateLimitMaxScore: 81,
    challengeMaxScore: 31,
    enableJsChallenge: false,
    challengeAllVisitors: false,
    passTokenTtlMinutes: 30,
    rateLimitRequests: 100000,
    rateLimitWindowSec: 60,
    maxRequestsPerIp: 100000,
    maxRequestsWindowSec: 60,
    banOnMaxRequests: false,
    maxServerRps: null,
    capacityWarnPercent: 80,
    autoBanAfterFails: 3,
    temporaryBanMinutes: 120,
    permanentBanScore: 95,
    enableAiAnomaly: true,
    // The Gateway resolves behavior settings from the policy itself.
    enableBehaviorTracking: true,
    behaviorRetentionDays: 30,
    behaviorSampleRate: 100,
    behaviorExcludedPaths: [],
    behaviorCollectMouse: true,
    behaviorRequireConsent: false,
    behaviorUseBeacon: true,
    ...overrides,
  };
}

const resolvePolicyByHost = vi.fn(async () => ({
  organizationId: TEST_ORG,
  server: {
    id: TEST_SERVER_ID,
    domain: TEST_HOST,
    trackingId: "tracking-behavior",
    originIp: "127.0.0.1",
    originPort: 8080,
    status: "ONLINE",
    mode: "PROTECT",
    setupMode: "ORIGIN",
    tunnelUp: false,
    lastAgentAt: null,
    maxRequestsPerSecond: null,
  },
  policy: makePolicy(),
  effectiveMaxServerRps: null,
  policyVersion: "v1",
}));

vi.mock("../../src/services/backend.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/backend.client")>();
  return {
    ...actual,
    resolvePolicyByHost: (...args: unknown[]) =>
      resolvePolicyByHost(...(args as [])),
    resolveServerByHost: vi.fn(async () => null),
    lookupReputation: vi.fn(async () => null),
    sendSecurityEvent: vi.fn(async () => undefined),
    sendSecurityEventsBatch: vi.fn(async () => undefined),
  };
});

const forwardToOrigin = vi.fn(
  async (
    _req: unknown,
    reply: { status: (n: number) => { send: (b: unknown) => unknown } },
  ) => reply.status(200).send({ forwarded: true }),
);

vi.mock("../../src/proxy/forwardToOrigin", () => ({
  forwardToOrigin: (...args: unknown[]) => forwardToOrigin(...(args as [])),
}));

// ======================================================
// Behavior pipeline + AI spies
// ======================================================

const callOrder: string[] = [];
const pipelineCalls: unknown[] = [];
const aiBuilds: Array<Record<string, unknown>> = [];
let pipelineImplementation: () => Promise<unknown>;

const commitSpy = vi.fn(async () => ({
  attempted: false,
  eligible: false,
  reason: "test",
}));
const submitSpy = vi.fn(async () => ({
  attempted: false,
  eligible: false,
  reason: "test",
}));

vi.mock("../../src/behavior/pipeline", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/behavior/pipeline")>();
  return {
    ...actual,
    runBehaviorPipeline: vi.fn(async (input: unknown) => {
      callOrder.push("behavior_pipeline");
      pipelineCalls.push(input);
      return pipelineImplementation();
    }),
    commitPipelineSimilarityWithContext: (...args: unknown[]) =>
      commitSpy(...(args as [])),
    submitPipelineAnalyticsWithContext: (...args: unknown[]) =>
      submitSpy(...(args as [])),
  };
});

const analyzeWithAi = vi.fn(async (build: Record<string, unknown>) => {
  callOrder.push("ai_analyze");
  aiBuilds.push(build);
  return {
    ok: true,
    failed: false,
    failReason: null,
    anomalyScore: 0.1,
    recommendation: "allow",
    confidence: 0.9,
    sessionDriftScore: 0,
    surgeDetected: false,
    pathSensitivity: "low",
    reasons: [],
    future: null,
    comparison: null,
    behaviorScore: undefined,
    modelVersion: "test",
    raw: null,
    processingMs: 1,
  };
});

vi.mock("../../src/services/ai.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/ai.client")>();
  return {
    ...actual,
    analyzeWithAi: (...args: unknown[]) =>
      analyzeWithAi(...(args as [Record<string, unknown>])),
  };
});

// ======================================================
// Valid pipeline outcome fixture
// ======================================================

function validOutcome() {
  const feature = (id: string, value: number) => ({
    id,
    unit: "ms" as const,
    value,
    sampleCount: 5,
    available: true,
    unavailableReason: null,
    scorable: true,
    note: "",
  });

  const features: Record<string, unknown> = {};
  for (const id of ["dwellMs", "clickIntervalMs", "eventsPerBatch"]) {
    features[id] = feature(id, 120);
  }

  return {
    outcome: "valid",
    elapsedMs: 2,
    completedStages: [
      "settings",
      "decoder",
      "sanitizer",
      "timeline",
      "features",
      "signals",
      "similarity",
    ],
    features: {
      schemaVersion: 1,
      features,
      meta: {
        modality: "mouse",
        seq: 7,
        batchDigest: "digest",
        eventCount: 10,
        pageViewCount: 2,
        transitionCount: 1,
        clickCount: 3,
        scrollEventCount: 2,
        heartbeatCount: 0,
        rageClickCount: 0,
        longPauseCount: 0,
        dwellObservations: [],
      },
    },
    signals: {
      featureSchemaVersion: 1,
      scoringVersion: 1,
      score: 0.4,
      confidence: 0.9,
      coverage: 0.8,
      groups: [],
      weakEvidence: [],
      strongEvidence: [],
      routerEligibleEvidence: [],
      featureSummary: {},
      integrity: { summaryVerificationAvailable: false, note: "" },
      configurationIssues: [],
    },
    similarity: {},
    batch: { seq: 7 },
    sanitizedBatch: { seq: 7 },
    sanitizationResult: {},
    visitorId: "visitor-1",
    timeline: { available: false, timestamps: [], windowMs: 1 },
    intervals: [],
    decision: "ALLOW",
    decoderResult: {},
  };
}

let app: FastifyInstance;

// ======================================================
// Simulation token helper (same contract as backend)
// ======================================================

const SIM_RUN_ID = "run-step58";

function b64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function makeSimulationToken(): string {
  const secret = process.env.SIMULATION_TOKEN_SECRET as string;
  const nowSec = Math.floor(Date.now() / 1000);
  const body = b64url(
    Buffer.from(
      JSON.stringify({
        v: 1,
        jti: `jti-${nowSec}`,
        runId: SIM_RUN_ID,
        organizationId: TEST_ORG,
        serverId: TEST_SERVER_ID,
        domain: TEST_HOST,
        iat: nowSec,
        exp: nowSec + 300,
        maxRps: 40,
      }),
      "utf8",
    ),
  );
  const sig = b64url(
    createHmac("sha256", secret).update(body, "utf8").digest(),
  );
  return `${body}.${sig}`;
}

beforeAll(async () => {
  const { buildApp } = await import("../../src/app");
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  strings.clear();
  callOrder.length = 0;
  pipelineCalls.length = 0;
  aiBuilds.length = 0;
  commitSpy.mockClear();
  submitSpy.mockClear();
  analyzeWithAi.mockClear();
  forwardToOrigin.mockClear();
  pipelineImplementation = async () => validOutcome();
});

describe("behavior before AI request construction", () => {
  it("runs the pipeline before analyzeWithAi receives its build", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    expect(res.statusCode).toBe(200);
    expect(callOrder).toContain("behavior_pipeline");
    expect(callOrder).toContain("ai_analyze");
    expect(callOrder.indexOf("behavior_pipeline")).toBeLessThan(
      callOrder.indexOf("ai_analyze"),
    );
  });

  it("runs the pipeline exactly once per request", async () => {
    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    expect(pipelineCalls).toHaveLength(1);
  });

  it("gives the AI build the actual behavior result", async () => {
    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    expect(aiBuilds.length).toBeGreaterThan(0);
    const build = aiBuilds[0] as {
      behaviorData?: Record<string, unknown> | null;
    };
    expect(build.behaviorData).not.toBeNull();
    expect(build.behaviorData).toBeDefined();
    expect(build.behaviorData?.batchNumber).toBe(7);
    expect(build.behaviorData?.deviceType).toBe("mouse");
    expect(build.behaviorData?.featureVersion).toBe(1);
    expect(typeof build.behaviorData?.confidence).toBe("number");
  });

  it("contributes nothing to the AI build when the pipeline has no valid data", async () => {
    pipelineImplementation = async () => ({
      outcome: "missing",
      reason: "No behavior payload was present in the request.",
    });

    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    const build = aiBuilds[0] as { behaviorData?: unknown };
    expect(build.behaviorData).toBeNull();
  });

  it("does not break the request when the behavior pipeline throws", async () => {
    pipelineImplementation = async () => {
      throw new Error("behavior exploded");
    };

    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    expect(res.statusCode).toBe(200);
    expect(forwardToOrigin).toHaveBeenCalled();
  });

  it("does not break the request when the behavior pipeline hangs", async () => {
    pipelineImplementation = () =>
      new Promise(() => {
        /* never settles */
      });

    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    expect(res.statusCode).toBe(200);
  });

  it("still forwards normally when the behavior module is disabled by policy", async () => {
    // A distinct host avoids the Gateway's per-host policy cache.
    const disabledHost = "behavior-disabled.example.com";
    resolvePolicyByHost.mockImplementationOnce(
      async () =>
        ({
          organizationId: TEST_ORG,
          server: {
            id: TEST_SERVER_ID,
            domain: disabledHost,
            trackingId: "tracking-behavior",
            originIp: "127.0.0.1",
            originPort: 8080,
            status: "ONLINE",
            mode: "PROTECT",
            setupMode: "ORIGIN",
            tunnelUp: false,
            lastAgentAt: null,
            maxRequestsPerSecond: null,
          },
          policy: makePolicy({
            enableBehaviorTracking: false,
          }),
          effectiveMaxServerRps: null,
          policyVersion: "v1",
        }) as never,
    );

    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: disabledHost, cookie: "__falvex_tid=abc" },
    });

    expect(res.statusCode).toBe(200);
    expect(pipelineCalls).toHaveLength(0);
    const build = aiBuilds[0] as { behaviorData?: unknown } | undefined;
    expect(build?.behaviorData ?? null).toBeNull();
  });
});

describe("post-decision behavior handling", () => {
  it("reuses the pre-computed outcome and never runs the pipeline twice", async () => {
    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    // Allow the fire-and-forget post-decision work to run.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(pipelineCalls).toHaveLength(1);
    expect(commitSpy).toHaveBeenCalled();
    expect(submitSpy).toHaveBeenCalled();
  });

  it("marks non-simulation traffic as simulation=false for aggregation", async () => {
    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    const options = submitSpy.mock.calls[0]?.[1] as { simulation?: boolean };
    expect(options?.simulation).toBe(false);
  });

  it("does not submit analytics when the pipeline produced no valid outcome", async () => {
    pipelineImplementation = async () => ({
      outcome: "missing",
      reason: "No behavior payload was present in the request.",
    });

    await app.inject({
      method: "GET",
      url: "/checkout",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc" },
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(submitSpy).not.toHaveBeenCalled();
    expect(commitSpy).not.toHaveBeenCalled();
  });
});

describe("simulation traffic isolation", () => {
  it("marks an authenticated simulation request and excludes it from aggregation", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: {
        host: TEST_HOST,
        cookie: "__falvex_tid=abc",
        "x-falvex-simulation": makeSimulationToken(),
        "x-falvex-sim-run": SIM_RUN_ID,
      },
    });

    expect(res.statusCode).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 50));

    const options = submitSpy.mock.calls[0]?.[1] as { simulation?: boolean };
    expect(options?.simulation).toBe(true);
  });

  it("does not issue identity cookies for authenticated simulation traffic", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: {
        host: TEST_HOST,
        "x-falvex-simulation": makeSimulationToken(),
        "x-falvex-sim-run": SIM_RUN_ID,
      },
    });

    const raw = res.headers["set-cookie"];
    const cookies = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? [raw]
        : [];
    expect(cookies.some((c) => String(c).startsWith("__Host-falvex_did="))).toBe(
      false,
    );
    expect(cookies.some((c) => String(c).startsWith("__Host-falvex_sid="))).toBe(
      false,
    );
  });

  it("never trusts an unauthenticated simulation header", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/checkout",
      headers: {
        host: TEST_HOST,
        cookie: "__falvex_tid=abc",
        "x-falvex-simulation": "not.a-valid-token",
        "x-falvex-sim-run": SIM_RUN_ID,
      },
    });

    expect(res.statusCode).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 50));

    const options = submitSpy.mock.calls[0]?.[1] as { simulation?: boolean };
    expect(options?.simulation).toBe(false);
  });
});
