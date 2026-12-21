import { beforeEach, describe, expect, it, vi } from "vitest";

// Provide required config secrets before config.ts is loaded
process.env.CLEARANCE_SECRET = "test-clearance-secret-0123456789";
process.env.GATEWAY_INTERNAL_SECRET = "test-gateway-internal-secret-0123456789";

const hashes = new Map<string, Map<string, string>>();
const ttls = new Map<string, number>();
const zsets = new Map<string, Map<string, number>>();
const kv = new Map<string, string>();

const mockRedis = {
  on: vi.fn(),
  set: vi.fn(
    async (key: string, value: string, mode?: string, ttl?: number) => {
      kv.set(key, value);
      if (mode === "EX" && typeof ttl === "number") ttls.set(key, ttl);
      return "OK";
    },
  ),
  get: vi.fn(async (key: string) => kv.get(key) ?? null),
  del: vi.fn(async (key: string) => {
    kv.delete(key);
    hashes.delete(key);
    ttls.delete(key);
    return 1;
  }),
  incr: vi.fn(async (key: string) => {
    const next = Number(kv.get(key) ?? "0") + 1;
    kv.set(key, String(next));
    return next;
  }),
  expire: vi.fn(async (key: string, ttl: number) => {
    ttls.set(key, ttl);
    return 1;
  }),
  hgetall: vi.fn(async (key: string) => {
    const h = hashes.get(key);
    if (!h) return {};
    return Object.fromEntries(h.entries());
  }),
  zremrangebyscore: vi.fn(async (key: string, min: number, max: number) => {
    const z = zsets.get(key);
    if (!z) return 0;
    let removed = 0;
    for (const [member, score] of z.entries()) {
      if (score >= min && score <= max) {
        z.delete(member);
        removed++;
      }
    }
    return removed;
  }),
  zcard: vi.fn(async (key: string) => zsets.get(key)?.size ?? 0),
  eval: vi.fn(
    async (
      _script: string,
      _numKeys: number,
      indexKey: string,
      targetKey: string,
      ...args: Array<string | number>
    ) => {
      const nowMs = Date.now();
      const maxKeys = Number(args[0]);
      const ttlSeconds = Number(args[1]);
      const setCount = Number(args[2]);
      const expireAtMs = ttlSeconds > 0 ? nowMs + ttlSeconds * 1000 : 0;

      let z = zsets.get(indexKey);
      if (!z) {
        z = new Map();
        zsets.set(indexKey, z);
      }
      for (const [m, s] of z.entries()) {
        if (s >= 0 && s <= nowMs) z.delete(m);
      }

      if (!z.has(targetKey) && z.size >= maxKeys) {
        return 0;
      }

      z.set(targetKey, expireAtMs > 0 ? expireAtMs : Number.POSITIVE_INFINITY);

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

      if (ttlSeconds > 0) {
        ttls.set(targetKey, ttlSeconds);
      }

      return 1;
    },
  ),
  quit: vi.fn(async () => "OK"),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

import {
  BEHAVIOR_SESSION_TTL_SECONDS,
  BEHAVIOR_VISITOR_TTL_SECONDS,
  getBehaviorAggregatedCounters,
  getBehaviorServerKeyCount,
  getBehaviorSession,
  getBehaviorVisitorProfile,
  incrementBehaviorAggregatedCounters,
  incrementRate,
  redisKeys,
  upsertBehaviorSession,
  upsertBehaviorVisitorProfile,
} from "../../src/services/redis.client.js";

describe("Step 38: Behavior Redis client extensions", () => {
  beforeEach(() => {
    hashes.clear();
    ttls.clear();
    zsets.clear();
    kv.clear();
    vi.clearAllMocks();
  });

  it("uses an isolated per-server Behavior namespace without colliding with existing keys", () => {
    const vKey = redisKeys.behaviorVisitor("srv-1", "vis-1");
    const sKey = redisKeys.behaviorSession("srv-1", "sess-1");
    const dKey = redisKeys.behaviorAggDaily("srv-1", "2026-12-07");
    const pKey = redisKeys.behaviorAggPage("srv-1", "2026-12-07", "/home");
    const tKey = redisKeys.behaviorAggTransition("srv-1", "2026-12-07");
    const cKey = redisKeys.behaviorAggClick("srv-1", "2026-12-07");
    const iKey = redisKeys.behaviorKeyIndex("srv-1");

    const all = [vKey, sKey, dKey, pKey, tKey, cKey, iKey];
    expect(new Set(all).size).toBe(all.length);
    for (const k of all) {
      expect(k).toContain(":behavior:srv-1:");
    }
    expect(redisKeys.ban("1.2.3.4")).not.toContain("behavior:");
  });

  it("stores visitor profiles with a 30-day TTL and refreshes TTL on update", async () => {
    expect(BEHAVIOR_VISITOR_TTL_SECONDS).toBe(2_592_000);

    const res1 = await upsertBehaviorVisitorProfile("srv-1", "vis-1", {
      firstSeen: "2026-12-01",
      returning: false,
    });
    expect(res1).toEqual({ ok: true, capacityExceeded: false });
    expect(ttls.get(redisKeys.behaviorVisitor("srv-1", "vis-1"))).toBe(
      2_592_000,
    );

    const res2 = await upsertBehaviorVisitorProfile("srv-1", "vis-1", {
      returning: true,
    });
    expect(res2).toEqual({ ok: true, capacityExceeded: false });

    const profile = await getBehaviorVisitorProfile("srv-1", "vis-1");
    expect(profile).toEqual({ firstSeen: "2026-12-01", returning: "true" });
  });

  it("stores sessions with a 30-minute TTL and atomic increments", async () => {
    expect(BEHAVIOR_SESSION_TTL_SECONDS).toBe(1_800);

    await Promise.all([
      upsertBehaviorSession(
        "srv-1",
        "sess-1",
        { entryPath: "/home" },
        { pageViews: 1 },
      ),
      upsertBehaviorSession(
        "srv-1",
        "sess-1",
        { exitPath: "/pricing" },
        { pageViews: 2 },
      ),
    ]);

    expect(ttls.get(redisKeys.behaviorSession("srv-1", "sess-1"))).toBe(1_800);
    const session = await getBehaviorSession("srv-1", "sess-1");
    expect(session?.pageViews).toBe("3");
    expect(session?.entryPath).toBe("/home");
    expect(session?.exitPath).toBe("/pricing");
  });

  it("atomically increments aggregated counters without setting a fixed TTL", async () => {
    const dailyKey = redisKeys.behaviorAggDaily("srv-1", "2026-12-07");

    await Promise.all([
      incrementBehaviorAggregatedCounters("srv-1", dailyKey, {
        visitCount: 2,
        pageViewCount: 5,
      }),
      incrementBehaviorAggregatedCounters(
        "srv-1",
        dailyKey,
        { visitCount: 3, pageViewCount: 7 },
        { avgHint: 1.5 },
      ),
    ]);

    expect(ttls.has(dailyKey)).toBe(false);
    const counters = await getBehaviorAggregatedCounters(dailyKey);
    expect(counters.visitCount).toBe("5");
    expect(counters.pageViewCount).toBe("12");
    expect(counters.avgHint).toBe("1.5");
  });

  it("enforces per-server key capacity atomically under concurrent writes", async () => {
    const writes = Array.from({ length: 5 }, (_, i) =>
      upsertBehaviorSession(
        "srv-cap",
        `sess-${i}`,
        { active: true },
        {},
        { maxKeysPerServer: 3 },
      ),
    );
    const results = await Promise.all(writes);

    const accepted = results.filter((r) => r.ok);
    const rejected = results.filter((r) => r.capacityExceeded);
    expect(accepted.length).toBe(3);
    expect(rejected.length).toBe(2);
    expect(await getBehaviorServerKeyCount("srv-cap")).toBe(3);

    // Updating an existing key still succeeds even at capacity
    const updateExisting = await upsertBehaviorSession(
      "srv-cap",
      "sess-0",
      { refreshed: true },
      {},
      { maxKeysPerServer: 3 },
    );
    expect(updateExisting).toEqual({ ok: true, capacityExceeded: false });

    // Other servers have independent capacity
    const otherServer = await upsertBehaviorSession(
      "srv-other",
      "sess-0",
      { active: true },
      {},
      { maxKeysPerServer: 3 },
    );
    expect(otherServer).toEqual({ ok: true, capacityExceeded: false });
  });

  it("preserves existing Redis methods like incrementRate", async () => {
    const c1 = await incrementRate("192.0.2.1", 60);
    const c2 = await incrementRate("192.0.2.1", 60);
    expect(c1).toBe(1);
    expect(c2).toBe(2);
  });

  it("rejects cross-server or out-of-namespace targetKey in incrementBehaviorAggregatedCounters", async () => {
    const otherServerKey = redisKeys.behaviorAggDaily("srv-B", "2026-12-07");
    await expect(
      incrementBehaviorAggregatedCounters("srv-A", otherServerKey, {
        visitCount: 1,
      }),
    ).rejects.toThrow(/Invalid behavior aggregated key for server srv-A/);
    expect(await getBehaviorServerKeyCount("srv-A")).toBe(0);
  });

  it("does not create phantom index entries on no-op writes", async () => {
    const res = await upsertBehaviorVisitorProfile("srv-noop", "vis-1", {});
    expect(res).toEqual({ ok: true, capacityExceeded: false });
    expect(await getBehaviorServerKeyCount("srv-noop")).toBe(0);
  });
});
