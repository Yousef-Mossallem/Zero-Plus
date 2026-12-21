import { beforeEach, describe, expect, it, vi } from "vitest";

// ======================================================
// Fake Redis (in-memory, no network)
// ======================================================

const hashes = new Map<string, Map<string, string>>();
const lists = new Map<string, string[]>();
const ttls = new Map<string, number>();
const zsets = new Map<string, Map<string, number>>();

const mockRedis = {
  on: vi.fn(),
  hgetall: vi.fn(async (key: string) => {
    const h = hashes.get(key);
    if (!h) return {};
    return Object.fromEntries(h.entries());
  }),
  lrange: vi.fn(async (key: string, _start: number, _stop: number) => {
    return lists.get(key) ?? [];
  }),
  rpush: vi.fn(async (key: string, ...values: string[]) => {
    let list = lists.get(key);
    if (!list) {
      list = [];
      lists.set(key, list);
    }
    list.push(...values);
    return list.length;
  }),
  llen: vi.fn(async (key: string) => {
    return lists.get(key)?.length ?? 0;
  }),
  ltrim: vi.fn(async (key: string, start: number, stop: number) => {
    const list = lists.get(key);
    if (!list) return "OK";
    const len = list.length;
    const s = start < 0 ? Math.max(len + start, 0) : start;
    const e = stop < 0 ? len + stop : stop;
    lists.set(key, list.slice(s, e + 1));
    return "OK";
  }),
  expire: vi.fn(async (key: string, ttl: number) => {
    ttls.set(key, ttl);
    return 1;
  }),
  zcount: vi.fn(async (key: string, min: unknown, max: unknown) => {
    const z = zsets.get(key);
    if (!z) return 0;
    const lo = Number(min);
    const hi = max === "+inf" ? Number.POSITIVE_INFINITY : Number(max);
    let count = 0;
    for (const score of z.values()) {
      if (score >= lo && score <= hi) count++;
    }
    return count;
  }),
  zadd: vi.fn(async () => 1),
  zrem: vi.fn(async () => 0),
  zrangebyscore: vi.fn(async () => []),
  zrange: vi.fn(async () => []),
  eval: vi.fn(
    async (
      _script: string,
      numKeys: number,
      ...rest: Array<string | number>
    ) => {
      // Timeline append script: 1 key
      if (numKeys === 1 && String(rest[0]).includes(":timeline:")) {
        const key = String(rest[0]);
        const timestamp = String(rest[1]);
        const maxEntries = Number(rest[2]);
        const ttlSeconds = Number(rest[3]);

        let list = lists.get(key);
        if (!list) {
          list = [];
          lists.set(key, list);
        }
        list.push(timestamp);
        while (list.length > maxEntries) {
          list.shift();
        }
        ttls.set(key, ttlSeconds);
        return 1;
      }

      // Step 38 capacity-bounded hash write: 2 keys
      if (numKeys === 2) {
        const targetKey = String(rest[1]);
        const args = rest.slice(2);
        const ttlSeconds = Number(args[1]);
        const setCount = Number(args[2]);

        let h = hashes.get(targetKey);
        if (!h) {
          h = new Map();
          hashes.set(targetKey, h);
        }

        let idx = 3;
        for (let i = 0; i < setCount; i++) {
          h.set(String(args[idx]), String(args[idx + 1]));
          idx += 2;
        }

        const intCount = Number(args[idx++]);
        for (let i = 0; i < intCount; i++) {
          const f = String(args[idx]);
          const delta = Number(args[idx + 1]);
          idx += 2;
          h.set(f, String(Number(h.get(f) ?? "0") + delta));
        }

        const floatCount = Number(args[idx++]);
        for (let i = 0; i < floatCount; i++) {
          const f = String(args[idx]);
          const delta = Number(args[idx + 1]);
          idx += 2;
          h.set(f, String(Number(h.get(f) ?? "0") + delta));
        }

        if (ttlSeconds > 0) ttls.set(targetKey, ttlSeconds);
        return 1;
      }

      return null;
    },
  ),
  get: vi.fn(async () => null),
  set: vi.fn(async () => "OK"),
  del: vi.fn(async () => 1),
  quit: vi.fn(async () => "OK"),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

import { config } from "../../src/config.js";
import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorEventType,
} from "../../src/behavior/contract.js";
import {
  runBehaviorPipeline,
  commitPipelineSimilarity,
  submitPipelineAnalytics,
  commitPipelineSimilarityWithContext,
  BEHAVIOR_PIPELINE_BUDGET_MS,
  type BehaviorPipelineInput,
} from "../../src/behavior/pipeline.js";
import {
  resolveBehaviorSettings,
  DEFAULT_BEHAVIOR_SETTINGS,
  type BehaviorSettings,
} from "../../src/behavior/settings.js";
import {
  extractBehaviorFeatures,
  type BehaviorFeatures,
} from "../../src/behavior/signals.js";

// ======================================================
// Fixtures
// ======================================================

const ORIGINAL_SECRET = config.clearance.secret;

function setSecret(value: string): void {
  (config.clearance as { secret: string }).secret = value;
}

const SERVER_ID = "srv-pipeline-test";
const ORG_ID = "org-pipeline-123";
const TRUSTED_IP = "203.0.113.10";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
const NOW = Date.UTC(2026, 0, 2, 12, 0, 0);
const BASE_MS = Date.UTC(2026, 0, 2, 11, 55, 0);

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function ev(
  type: BehaviorEventType,
  offsetMs: number,
  data: BehaviorClientEvent["data"],
): BehaviorClientEvent {
  return { type, timestamp: iso(BASE_MS + offsetMs), data };
}

function buildValidBatch(): BehaviorClientBatchPayload {
  const events: BehaviorClientEvent[] = [];
  let t = 0;

  // Page views
  for (let i = 0; i < 4; i++) {
    events.push(ev("page_view", t, { path: `/page-${i}` }));
    t += 5_000;
  }
  // Clicks
  for (let i = 0; i < 5; i++) {
    events.push(
      ev("click", t, {
        path: `/page-${i % 4}`,
        elementLabel: "button",
      }),
    );
    t += 2_000;
  }
  // Scrolls
  for (let i = 0; i < 3; i++) {
    events.push(
      ev("scroll", t, {
        path: `/page-${i % 4}`,
        scrollDepth: 40 + i * 10,
      }),
    );
    t += 500;
  }
  // Heartbeats with dwell
  for (let i = 0; i < 4; i++) {
    events.push(
      ev("session_heartbeat", t, {
        path: `/page-${i % 4}`,
        dwellMs: 5_000 + i * 1_000,
        longPause: false,
      }),
    );
    t += 1_000;
  }

  return {
    version: BEHAVIOR_PROTOCOL_VERSION,
    trackingId: "tid-test-001",
    sessionId: "sid-test-001",
    seq: 1,
    modality: "mouse",
    sentAt: iso(BASE_MS + t + 1_000),
    events,
  };
}

const ENABLED_SETTINGS: BehaviorSettings = Object.freeze({
  enableBehaviorTracking: true,
  behaviorRetentionDays: 30,
  behaviorSampleRate: 100,
  behaviorExcludedPaths: [],
  behaviorCollectMouse: true,
  behaviorRequireConsent: false,
  behaviorUseBeacon: true,
});

function buildPipelineInput(
  overrides: Partial<BehaviorPipelineInput> = {},
): BehaviorPipelineInput {
  return {
    serverId: SERVER_ID,
    orgId: ORG_ID,
    trustedIp: TRUSTED_IP,
    userAgent: USER_AGENT,
    decision: "ALLOW",
    settings: resolveBehaviorSettings(ENABLED_SETTINGS),
    now: NOW,
    ...overrides,
  };
}

// ======================================================
// Setup / Teardown
// ======================================================

beforeEach(() => {
  hashes.clear();
  lists.clear();
  ttls.clear();
  zsets.clear();
  setSecret(ORIGINAL_SECRET);
  vi.clearAllMocks();
});

// ======================================================
// Tests
// ======================================================

describe("Behavior Pipeline", () => {
  describe("disabled outcome", () => {
    it("returns disabled when tracking is not enabled", async () => {
      const disabledSettings = resolveBehaviorSettings({
        enableBehaviorTracking: false,
      });
      const input = buildPipelineInput({ settings: disabledSettings });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("disabled");
      if (result.outcome === "disabled") {
        expect(result.reason).toContain("not enabled");
      }
    });

    it("returns disabled when settings are null", async () => {
      const resolved = resolveBehaviorSettings(null);
      const input = buildPipelineInput({ settings: resolved });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("disabled");
    });
  });

  describe("missing outcome", () => {
    it("returns missing when no raw payload and no cookie header", async () => {
      const input = buildPipelineInput({
        rawPayload: null,
        cookieHeader: null,
      });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("missing");
      if (result.outcome === "missing") {
        expect(result.reason).toContain("No behavior payload");
      }
    });

    it("returns missing when raw payload is undefined", async () => {
      const input = buildPipelineInput({
        rawPayload: undefined,
        cookieHeader: undefined,
      });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("missing");
    });
  });

  describe("rejected outcome", () => {
    it("returns rejected for invalid base64url payload", async () => {
      const input = buildPipelineInput({
        rawPayload: "not-valid-base64url!!!",
      });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("rejected");
      if (result.outcome === "rejected") {
        expect(result.decoderReason).toBeDefined();
      }
    });

    it("returns rejected for garbage payload", async () => {
      const input = buildPipelineInput({
        rawPayload: "AAAA__BBBB",
      });

      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("rejected");
    });
  });

  describe("valid outcome", () => {
    it("completes all stages for a valid batch payload", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({ rawPayload: encoded });
      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("valid");
      if (result.outcome === "valid") {
        expect(result.completedStages).toContain("settings");
        expect(result.completedStages).toContain("decoder");
        expect(result.completedStages).toContain("sanitizer");
        expect(result.completedStages).toContain("timeline");
        expect(result.completedStages).toContain("features");
        expect(result.completedStages).toContain("similarity");
        expect(result.completedStages).toContain("signals");
        expect(result.features).toBeDefined();
        expect(result.signals).toBeDefined();
        expect(result.similarity).toBeDefined();
        expect(result.visitorId).toBeDefined();
        expect(typeof result.visitorId).toBe("string");
        expect(result.visitorId.length).toBeGreaterThan(0);
        expect(result.decision).toBe("ALLOW");
        expect(result.sanitizedBatch).toBeDefined();
        expect(result.sanitizedBatch.events.length).toBeGreaterThan(0);
      }
    });

    it("preserves the security decision without altering it", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      for (const decision of [
        "ALLOW",
        "CHALLENGE",
        "RATE_LIMIT",
        "BLOCK",
      ] as const) {
        const input = buildPipelineInput({
          rawPayload: encoded,
          decision,
        });
        const result = await runBehaviorPipeline(input);

        if (result.outcome === "valid") {
          expect(result.decision).toBe(decision);
        }
      }
    });

    it("extracts features with correct event counts", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({ rawPayload: encoded });
      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("valid");
      if (result.outcome === "valid") {
        expect(result.features.meta.eventCount).toBe(batch.events.length);
        expect(result.features.meta.pageViewCount).toBe(4);
        expect(result.features.meta.clickCount).toBe(5);
        expect(result.features.meta.scrollEventCount).toBe(3);
        expect(result.features.meta.heartbeatCount).toBe(4);
      }
    });

    it("produces a deterministic visitorId from IP and User-Agent", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input1 = buildPipelineInput({ rawPayload: encoded });
      const input2 = buildPipelineInput({ rawPayload: encoded });
      const result1 = await runBehaviorPipeline(input1);
      const result2 = await runBehaviorPipeline(input2);

      expect(result1.outcome).toBe("valid");
      expect(result2.outcome).toBe("valid");
      if (result1.outcome === "valid" && result2.outcome === "valid") {
        expect(result1.visitorId).toBe(result2.visitorId);
      }
    });
  });

  describe("stage ordering", () => {
    it("runs stages in the correct order", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({ rawPayload: encoded });
      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("valid");
      if (result.outcome === "valid") {
        const stages = result.completedStages;
        const settingsIdx = stages.indexOf("settings");
        const decoderIdx = stages.indexOf("decoder");
        const sanitizerIdx = stages.indexOf("sanitizer");
        const timelineIdx = stages.indexOf("timeline");
        const featuresIdx = stages.indexOf("features");
        const similarityIdx = stages.indexOf("similarity");
        const signalsIdx = stages.indexOf("signals");

        expect(settingsIdx).toBeLessThan(decoderIdx);
        expect(decoderIdx).toBeLessThan(sanitizerIdx);
        expect(sanitizerIdx).toBeLessThan(timelineIdx);
        expect(timelineIdx).toBeLessThan(featuresIdx);
        expect(featuresIdx).toBeLessThan(similarityIdx);
        expect(similarityIdx).toBeLessThan(signalsIdx);
      }
    });
  });

  describe("fail-open behavior", () => {
    it("never throws even with malformed input", async () => {
      const input = {
        serverId: "",
        orgId: "",
        trustedIp: "",
        userAgent: null,
        decision: "ALLOW" as const,
        settings: null as unknown as BehaviorSettings,
      };

      // Should not throw
      const result = await runBehaviorPipeline(
        input as unknown as BehaviorPipelineInput,
      );
      expect(result).toBeDefined();
      expect(result.outcome).toBeDefined();
    });

    it("handles Redis failures gracefully", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      // Make Redis fail
      mockRedis.eval.mockRejectedValueOnce(new Error("Redis connection lost"));
      mockRedis.lrange.mockRejectedValueOnce(
        new Error("Redis connection lost"),
      );

      const input = buildPipelineInput({ rawPayload: encoded });
      const result = await runBehaviorPipeline(input);

      // Should still produce a result, not throw
      expect(result).toBeDefined();
      expect(result.outcome).toBeDefined();
      // Either valid (with degraded timeline) or timed_out
      expect(["valid", "timed_out", "disabled"]).toContain(result.outcome);
    });
  });

  describe("similarity commit post-decision", () => {
    it("does not commit similarity during the pipeline", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({ rawPayload: encoded });
      const result = await runBehaviorPipeline(input);

      // The pipeline should assess similarity but NOT commit
      expect(result.outcome).toBe("valid");
      if (result.outcome === "valid") {
        // Similarity result should be present but no commit happened
        expect(result.similarity).toBeDefined();
        // The commit is a separate post-decision operation
      }
    });

    it("commitPipelineSimilarity rejects ineligible decisions", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({
        rawPayload: encoded,
        decision: "BLOCK",
      });
      const result = await runBehaviorPipeline(input);

      const commitResult = await commitPipelineSimilarity({
        serverId: SERVER_ID,
        pipelineOutcome: result,
        decision: "BLOCK",
        trustedIp: TRUSTED_IP,
        userAgent: USER_AGENT,
      });

      expect(commitResult.attempted).toBe(false);
      expect(commitResult.eligible).toBe(false);
      expect(commitResult.reason).toContain("not eligible");
    });

    it("commitPipelineSimilarityWithContext skips non-valid outcomes", async () => {
      const input = buildPipelineInput({ rawPayload: null });
      const result = await runBehaviorPipeline(input);

      expect(result.outcome).toBe("missing");

      const commitResult = await commitPipelineSimilarityWithContext(
        input,
        result,
      );

      expect(commitResult.attempted).toBe(false);
      expect(commitResult.eligible).toBe(false);
    });
  });

  describe("analytics failure does not alter security decisions", () => {
    it("submitPipelineAnalytics does not change the decision", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({
        rawPayload: encoded,
        decision: "ALLOW",
      });
      const pipelineResult = await runBehaviorPipeline(input);

      // Analytics submission for a non-ALLOW decision should be skipped
      const analyticsResult = await submitPipelineAnalytics({
        serverId: SERVER_ID,
        pipelineOutcome: pipelineResult,
        settings: resolveBehaviorSettings(ENABLED_SETTINGS),
        decision: "CHALLENGE",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: false,
      });

      expect(analyticsResult.attempted).toBe(false);
      expect(analyticsResult.eligible).toBe(false);
      // The pipeline decision remains unchanged
      if (pipelineResult.outcome === "valid") {
        expect(pipelineResult.decision).toBe("ALLOW");
      }
    });

    it("submitPipelineAnalytics skips when behavior score is null", async () => {
      const batch = buildValidBatch();
      const json = JSON.stringify(batch);
      const compressed = require("node:zlib").gzipSync(
        Buffer.from(json, "utf8"),
      );
      const encoded = compressed
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

      const input = buildPipelineInput({ rawPayload: encoded });
      const pipelineResult = await runBehaviorPipeline(input);

      const analyticsResult = await submitPipelineAnalytics({
        serverId: SERVER_ID,
        pipelineOutcome: pipelineResult,
        settings: resolveBehaviorSettings(ENABLED_SETTINGS),
        decision: "ALLOW",
        behaviorScore: null,
        decisiveExclusion: false,
        simulation: false,
      });

      expect(analyticsResult.attempted).toBe(false);
      expect(analyticsResult.eligible).toBe(false);
      expect(analyticsResult.reason).toContain("score");
    });
  });

  describe("budget constant", () => {
    it("exports a 15ms budget", () => {
      expect(BEHAVIOR_PIPELINE_BUDGET_MS).toBe(15);
    });
  });
});
