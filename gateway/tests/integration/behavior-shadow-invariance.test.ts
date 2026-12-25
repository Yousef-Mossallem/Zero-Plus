// gateway/tests/integration/behavior-shadow-invariance.test.ts
// ==================================================================
// Gateway Step C — SHADOW mode must be truly non-invasive.
//
// The same request is pushed through the REAL Gateway pipeline (real
// collector, real AI client, real decision path). Only the AI Service HTTP
// transport, the Backend, the origin and the behavior tracker payload are
// stand-ins. Every behavior scenario must produce the exact same final
// security decision as the behavior-disabled baseline.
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

process.env.BEHAVIOR_TRACKING_ENABLED = "true";
process.env.BEHAVIOR_TRACKING_SECRET = "z".repeat(48);
process.env.AI_ENABLED = "true";
process.env.SIMULATION_ENABLED = "true";
process.env.SIMULATION_TOKEN_SECRET = "test-simulation-secret-0123456789";

// ======================================================
// In-memory Redis stand-in (no real Redis is touched)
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
// AI Service transport stand-in (real ai.client parsing runs)
// ======================================================

const aiPost = vi.fn();
const aiGet = vi.fn();

vi.mock("axios", () => {
  const interceptors = {
    request: { use: () => 0 },
    response: { use: () => 0 },
  };
  const makeInstance = () => ({
    post: (...args: unknown[]) => aiPost(...args),
    get: (...args: unknown[]) => aiGet(...args),
    interceptors,
  });
  return {
    default: {
      create: makeInstance,
      post: (...args: unknown[]) => aiPost(...args),
      get: (...args: unknown[]) => aiGet(...args),
      interceptors,
    },
    AxiosError: class AxiosError extends Error {},
    AxiosInstance: class {},
  };
});

// ======================================================
// Backend / origin / ban stand-ins
// ======================================================

const TEST_ORG = "org-shadow";
const TEST_SERVER_ID = "server-shadow";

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

let currentPolicy = makePolicy();
let currentHost = "shadow.example.com";

const resolvePolicyByHost = vi.fn(async (host: string) => ({
  organizationId: TEST_ORG,
  server: {
    id: TEST_SERVER_ID,
    domain: host,
    trackingId: "tracking-shadow",
    originIp: "127.0.0.1",
    originPort: 8080,
    status: "ONLINE",
    mode: "PROTECT",
    setupMode: "ORIGIN",
    tunnelUp: false,
    lastAgentAt: null,
    maxRequestsPerSecond: null,
  },
  policy: currentPolicy,
  effectiveMaxServerRps: null,
  policyVersion: "v1",
}));

const sentEvents: Array<Record<string, unknown>> = [];

const sendSecurityEvent = vi.fn(async (event: Record<string, unknown>) => {
  sentEvents.push(event);
  return { id: "evt-1" };
});
const sendSecurityEventsBatch = vi.fn(
  async (events: Array<Record<string, unknown>>) => {
    sentEvents.push(...events);
    return { summary: { failed: 0 }, results: [] };
  },
);
const applyReputation = vi.fn(async () => undefined);

vi.mock("../../src/services/backend.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/backend.client")>();
  return {
    ...actual,
    resolvePolicyByHost: (...args: unknown[]) =>
      resolvePolicyByHost(...(args as [string])),
    resolveServerByHost: vi.fn(async () => null),
    lookupReputation: vi.fn(async () => null),
    sendSecurityEvent: (...args: unknown[]) =>
      sendSecurityEvent(...(args as [Record<string, unknown>])),
    sendSecurityEventsBatch: (...args: unknown[]) =>
      sendSecurityEventsBatch(...(args as [Array<Record<string, unknown>>])),
    applyReputation: (...args: unknown[]) => applyReputation(...(args as [])),
  };
});

const forwardToOrigin = vi.fn(
  async (
    _req: unknown,
    reply: { status: (n: number) => { send: (b: unknown) => unknown } },
  ) => reply.status(200).send({ forwarded: true }),
);

vi.mock("../../src/proxy/forwardToOrigin", () => ({
  forwardToOrigin: (...args: unknown[]) =>
    forwardToOrigin(
      ...(args as [
        unknown,
        { status: (n: number) => { send: (b: unknown) => unknown } },
      ]),
    ),
}));

let banResult: {
  banned: boolean;
  matchedBy: string | null;
  record: null;
  minutesLeft: number | null;
} = {
  banned: false,
  matchedBy: null,
  record: null,
  minutesLeft: null,
};

vi.mock("../../src/detection/ban.manager", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/detection/ban.manager")>();
  return {
    ...actual,
    checkBan: vi.fn(async () => banResult),
  };
});

// ======================================================
// Behavior tracker payload stand-in (valid outcome, all 31 features)
// ======================================================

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

function validOutcome() {
  const features: Record<string, unknown> = {};
  const ids = [
    "pointerSpeedMeanPxPerSec",
    "pointerSpeedVariance",
    "pointerStraightLineRatio",
    "pointerDirectionChangeRate",
    "pointerStopCount",
    "pointerStopDurationVariance",
    "pointerSampleIntervalVariability",
    "clickIntervalMs",
    "clickIntervalVariabilityMs",
    "clicksPerPage",
    "rageClickCountPerPage",
    "movementBeforeClickRatio",
    "scrollDepthPercent",
    "scrollSpeedPercentPerSec",
    "scrollSpeedVariability",
    "scrollMechanicalPatternScore",
    "dwellMs",
    "dwellMinMs",
    "dwellMaxMs",
    "dwellVarianceMs",
    "shortDwellRatio",
    "identicalDwellCount",
    "pageNavigationsPerMinute",
    "pageViewIntervalMs",
    "eventsPerBatch",
    "longPauseCountPerSession",
    "distinctPageCount",
    "batchDurationMs",
    "timestampOrderViolations",
    "observationsPerSecond",
    "summaryIntegrity",
  ];
  for (const id of ids) {
    features[id] = {
      id,
      unit: "none",
      value: 12,
      sampleCount: 5,
      available: true,
      unavailableReason: null,
      scorable: true,
      note: "",
    };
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
        seq: 3,
        batchDigest: "digest",
        eventCount: 12,
        pageViewCount: 2,
        transitionCount: 1,
        clickCount: 3,
        scrollEventCount: 2,
        heartbeatCount: 1,
        rageClickCount: 0,
        longPauseCount: 0,
        dwellObservations: [],
      },
    },
    signals: {
      featureSchemaVersion: 1,
      scoringVersion: 1,
      score: 0.3,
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
    batch: { seq: 3 },
    sanitizedBatch: { seq: 3 },
    sanitizationResult: {},
    visitorId: "visitor-shadow",
    timeline: { available: false, timestamps: [], windowMs: 1 },
    intervals: [],
    decision: "ALLOW",
    decoderResult: {},
  };
}

vi.mock("../../src/behavior/pipeline", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/behavior/pipeline")>();
  return {
    ...actual,
    runBehaviorPipeline: vi.fn(async () => validOutcome()),
    commitPipelineSimilarityWithContext: (...args: unknown[]) =>
      commitSpy(...(args as [])),
    submitPipelineAnalyticsWithContext: (...args: unknown[]) =>
      submitSpy(...(args as [])),
  };
});

// ======================================================
// AI responses
// ======================================================

function aiBody(behavior?: Record<string, unknown>): Record<string, unknown> {
  return {
    request_id: "req-shadow",
    phase: "pre_decision",
    org_id: TEST_ORG,
    anomaly: { score: 0.12, is_high: false, model_version: "anomaly-v1" },
    session_drift: { score: 0.05, history_size: 0 },
    surge: { detected: false },
    path_sensitivity: { level: "low" },
    recommendation: "allow",
    confidence: 0.8,
    reasons: [],
    future: { action: null },
    model_version: "anomaly-v1",
    ...(behavior ? { behavior } : {}),
  };
}

function shadowBehavior(
  score: number | null,
  extra: Record<string, unknown> = {},
) {
  return {
    score,
    available: score !== null,
    status: score !== null ? "ready" : "not_ready",
    model_version: "behavior-v1",
    feature_version: 1,
    rollout_mode: "shadow",
    ...extra,
  };
}

type AiMode =
  | { kind: "ok"; behavior?: Record<string, unknown> }
  | { kind: "timeout" }
  | { kind: "malformed" };

function applyAiMode(mode: AiMode): void {
  aiPost.mockImplementation(async () => {
    if (mode.kind === "timeout") {
      throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    }
    if (mode.kind === "malformed") {
      return { status: 200, data: { behavior: { score: 0.9 } } };
    }
    return { status: 200, data: aiBody(mode.behavior) };
  });
}

// ======================================================
// Harness
// ======================================================

let app: FastifyInstance;

interface Outcome {
  status: number;
  forwarded: boolean;
  decision: string | null;
  aiBehavior: Record<string, unknown> | null;
}

async function runScenario(
  host: string,
  policy: Record<string, unknown>,
  mode: AiMode,
  extraHeaders: Record<string, string> = {},
): Promise<Outcome> {
  currentPolicy = makePolicy(policy);
  currentHost = host;
  applyAiMode(mode);

  sentEvents.length = 0;
  forwardToOrigin.mockClear();

  const res = await app.inject({
    method: "GET",
    url: "/checkout",
    headers: { host, cookie: "__falvex_tid=shadow-visitor", ...extraHeaders },
  });

  const { flushEventLogger } = await import("../../src/logging/event-logger");
  await flushEventLogger();
  await new Promise((r) => setTimeout(r, 30));

  const event = sentEvents[sentEvents.length - 1] as
    { decision?: string; reasonDetails?: Record<string, unknown> } | undefined;
  const aiDetails = (event?.reasonDetails?.ai ?? null) as Record<
    string,
    unknown
  > | null;

  return {
    status: res.statusCode,
    forwarded: forwardToOrigin.mock.calls.length > 0,
    decision: event?.decision ?? null,
    aiBehavior: (aiDetails?.behavior ?? null) as Record<string, unknown> | null,
  };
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
  sentEvents.length = 0;
  aiPost.mockReset();
  aiGet.mockReset();
  banResult = {
    banned: false,
    matchedBy: null,
    record: null,
    minutesLeft: null,
  };
  resolvePolicyByHost.mockClear();
});

// ======================================================
// 1. ALLOW baseline — every behavior scenario keeps the same decision
// ======================================================

describe("SHADOW behavior never changes an ALLOW decision", () => {
  it("produces the same final decision for every behavior scenario", async () => {
    const baseline = await runScenario(
      "shadow-disabled.example.com",
      { enableBehaviorTracking: false },
      { kind: "ok" },
    );

    expect(baseline.status).toBe(200);
    expect(baseline.forwarded).toBe(true);
    expect(baseline.decision).toBe("ALLOW");
    expect(baseline.aiBehavior).toBeNull();

    const scenarios: Array<{ name: string; mode: AiMode }> = [
      {
        name: "low-score",
        mode: { kind: "ok", behavior: shadowBehavior(0.02) },
      },
      {
        name: "high-score",
        mode: { kind: "ok", behavior: shadowBehavior(0.99) },
      },
      {
        name: "null-score",
        mode: { kind: "ok", behavior: shadowBehavior(null) },
      },
      {
        name: "invalid-score",
        mode: { kind: "ok", behavior: shadowBehavior(0.5, { score: 4.2 }) },
      },
      { name: "timeout", mode: { kind: "timeout" } },
      { name: "malformed", mode: { kind: "malformed" } },
    ];

    for (const scenario of scenarios) {
      const outcome = await runScenario(
        `shadow-${scenario.name}.example.com`,
        {},
        scenario.mode,
      );

      expect(outcome.status, scenario.name).toBe(baseline.status);
      expect(outcome.forwarded, scenario.name).toBe(baseline.forwarded);
      expect(outcome.decision, scenario.name).toBe(baseline.decision);
    }
  });

  it("records the behavior score without enforcing it", async () => {
    const low = await runScenario(
      "shadow-record-low.example.com",
      {},
      { kind: "ok", behavior: shadowBehavior(0.05) },
    );
    expect(low.aiBehavior).toMatchObject({
      available: true,
      score: 0.05,
      status: "ready",
      rolloutMode: "shadow",
      featureVersion: 1,
      modelVersion: "behavior-v1",
    });

    const high = await runScenario(
      "shadow-record-high.example.com",
      {},
      { kind: "ok", behavior: shadowBehavior(0.97) },
    );
    expect(high.aiBehavior).toMatchObject({ available: true, score: 0.97 });
    expect(high.decision).toBe("ALLOW");
    expect(high.forwarded).toBe(true);
  });

  it("records an unavailable behavior result instead of a fake score", async () => {
    const nullScore = await runScenario(
      "shadow-record-null.example.com",
      {},
      { kind: "ok", behavior: shadowBehavior(null) },
    );
    expect(nullScore.aiBehavior).toMatchObject({
      available: false,
      score: null,
    });
    expect(nullScore.decision).toBe("ALLOW");

    const timeout = await runScenario(
      "shadow-record-timeout.example.com",
      {},
      { kind: "timeout" },
    );
    expect(timeout.aiBehavior).toBeNull();
    expect(timeout.decision).toBe("ALLOW");
  });

  it("sends the full 31-feature vector with the trusted organization context", async () => {
    await runScenario(
      "shadow-vector.example.com",
      {},
      {
        kind: "ok",
        behavior: shadowBehavior(0.4),
      },
    );

    expect(aiPost).toHaveBeenCalled();
    const body = aiPost.mock.calls[0][1] as {
      org_id: string;
      behavior: {
        attributes: Record<string, number>;
        feature_version: number;
      } | null;
    };

    expect(body.org_id).toBe(TEST_ORG);
    expect(body.behavior).not.toBeNull();
    expect(Object.keys(body.behavior!.attributes)).toHaveLength(31);
    expect(body.behavior!.feature_version).toBe(1);
  });
});

// ======================================================
// 2. BLOCK baseline — behavior can never turn a block into an allow
// ======================================================

describe("SHADOW behavior never weakens a BLOCK decision", () => {
  it("keeps the ban decision for every behavior scenario", async () => {
    banResult = {
      banned: true,
      matchedBy: "ip",
      record: null,
      minutesLeft: 30,
    };

    const baseline = await runScenario(
      "shadow-ban-disabled.example.com",
      { enableBehaviorTracking: false },
      { kind: "ok" },
    );

    expect(baseline.status).toBe(403);
    expect(baseline.forwarded).toBe(false);
    expect(baseline.decision).toBe("BLOCK");

    const scenarios: Array<{ name: string; mode: AiMode }> = [
      {
        name: "low-score",
        mode: { kind: "ok", behavior: shadowBehavior(0.0) },
      },
      {
        name: "high-score",
        mode: { kind: "ok", behavior: shadowBehavior(0.99) },
      },
      {
        name: "null-score",
        mode: { kind: "ok", behavior: shadowBehavior(null) },
      },
      { name: "timeout", mode: { kind: "timeout" } },
    ];

    for (const scenario of scenarios) {
      const outcome = await runScenario(
        `shadow-ban-${scenario.name}.example.com`,
        {},
        scenario.mode,
      );

      expect(outcome.status, scenario.name).toBe(403);
      expect(outcome.forwarded, scenario.name).toBe(false);
      expect(outcome.decision, scenario.name).toBe("BLOCK");
    }
  });
});

// ======================================================
// 3. Behavior payload must not leak into the AI decision inputs
// ======================================================

describe("behavior never alters the AI request contract", () => {
  it("keeps anomaly fields identical while behavior varies", async () => {
    await runScenario(
      "shadow-contract-a.example.com",
      {},
      {
        kind: "ok",
        behavior: shadowBehavior(0.01),
      },
    );
    const first = aiPost.mock.calls[0][1] as Record<string, unknown>;

    aiPost.mockClear();
    await runScenario(
      "shadow-contract-b.example.com",
      {},
      {
        kind: "ok",
        behavior: shadowBehavior(0.99),
      },
    );
    const second = aiPost.mock.calls[0][1] as Record<string, unknown>;

    expect(second.phase).toBe(first.phase);
    expect(second.org_id).toBe(first.org_id);
    expect(second.path).toBe(first.path);
    expect(second.method).toBe(first.method);
    expect(second.ip).toBe(first.ip);
  });
});

// ======================================================
// 4. Simulation isolation
// ======================================================

const SIM_RUN_ID = "run-shadow";

function b64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function makeSimulationToken(domain: string): string {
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
        domain,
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

describe("simulation traffic never contaminates real behavior data", () => {
  it("marks simulation traffic for the AI Service and skips the real visitor profile", async () => {
    const host = "shadow-sim.example.com";
    commitSpy.mockClear();
    submitSpy.mockClear();

    const outcome = await runScenario(
      host,
      {},
      { kind: "ok", behavior: shadowBehavior(0.4) },
      {
        "x-falvex-simulation": makeSimulationToken(host),
        "x-falvex-sim-run": SIM_RUN_ID,
      },
    );

    expect(outcome.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));

    const body = aiPost.mock.calls[0][1] as {
      extra?: { simulation?: { active?: boolean } };
    };
    expect(body.extra?.simulation?.active).toBe(true);

    expect(commitSpy).not.toHaveBeenCalled();
    const options = submitSpy.mock.calls[0]?.[1] as
      { simulation?: boolean } | undefined;
    expect(options?.simulation).toBe(true);
  });

  it("keeps real traffic unmarked and commits it to the visitor profile", async () => {
    const host = "shadow-real.example.com";
    commitSpy.mockClear();
    submitSpy.mockClear();

    const outcome = await runScenario(
      host,
      {},
      { kind: "ok", behavior: shadowBehavior(0.4) },
    );
    expect(outcome.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));

    const body = aiPost.mock.calls[0][1] as {
      extra?: { simulation?: { active?: boolean } };
    };
    expect(body.extra?.simulation).toBeUndefined();

    expect(commitSpy).toHaveBeenCalled();
    const options = submitSpy.mock.calls[0]?.[1] as
      { simulation?: boolean } | undefined;
    expect(options?.simulation).toBe(false);
  });
});
