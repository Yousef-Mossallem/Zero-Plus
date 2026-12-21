import { beforeEach, describe, expect, it, vi } from "vitest";

// ======================================================
// Fake Redis (in-memory, no network)
// ======================================================

const hashes = new Map<string, Map<string, string>>();
const ttls = new Map<string, number>();
const zsets = new Map<string, Map<string, number>>();

let failReads = false;
let failProfileWrites = false;

const mockRedis = {
  on: vi.fn(),
  hgetall: vi.fn(async (key: string) => {
    if (failReads) throw new Error("redis read failure");
    const h = hashes.get(key);
    if (!h) return {};
    return Object.fromEntries(h.entries());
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
  zcard: vi.fn(async (key: string) => zsets.get(key)?.size ?? 0),
  zremrangebyscore: vi.fn(async (key: string, min: number, max: number) => {
    const z = zsets.get(key);
    if (!z) return 0;
    let removed = 0;
    for (const [member, score] of [...z.entries()]) {
      if (score >= min && score <= max) {
        z.delete(member);
        removed++;
      }
    }
    return removed;
  }),
  expire: vi.fn(async (key: string, ttl: number) => {
    ttls.set(key, ttl);
    return 1;
  }),
  eval: vi.fn(
    async (
      _script: string,
      numKeys: number,
      ...rest: Array<string | number>
    ) => {
      // ---- churn record script: source key + per-server index key ----
      // Mirrors CHURN_RECORD_LUA exactly: cleanup, atomic capacity
      // check against the per-server source index, registration, then
      // the bounded member record. Returns -1 on capacity exhaustion
      // without touching the source key or refreshing its TTL.
      if (numKeys === 2 && String(rest[0]).includes(":churn:")) {
        const sourceKey = String(rest[0]);
        const indexKey = String(rest[1]);
        const args = rest.slice(2);
        const nowMs = Number(args[0]);
        const windowMs = Number(args[1]);
        const maxMembers = Number(args[2]);
        const maxSources = Number(args[3]);
        const member = String(args[4]);
        const source = String(args[5]);

        let indexZ = zsets.get(indexKey);
        if (!indexZ) {
          indexZ = new Map();
          zsets.set(indexKey, indexZ);
        }
        for (const [m, score] of [...indexZ.entries()]) {
          if (score <= nowMs) indexZ.delete(m);
        }
        if (!indexZ.has(source) && indexZ.size >= maxSources) return -1;
        indexZ.set(source, nowMs + windowMs);
        ttls.set(indexKey, Math.ceil(windowMs / 1000));

        let z = zsets.get(sourceKey);
        if (!z) {
          z = new Map();
          zsets.set(sourceKey, z);
        }
        for (const [m, score] of [...z.entries()]) {
          if (score <= nowMs) z.delete(m);
        }
        if (z.size < maxMembers) z.set(member, nowMs + windowMs);
        ttls.set(sourceKey, Math.ceil(windowMs / 1000));
        return z.size;
      }

      // ---- Step 38 capacity-bounded hash write: two keys ----
      if (failProfileWrites) throw new Error("redis write failure");

      const indexKey = String(rest[0]);
      const targetKey = String(rest[1]);
      const args = rest.slice(2);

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
      for (const [m, s] of [...z.entries()]) {
        if (s >= 0 && s <= nowMs) z.delete(m);
      }
      if (!z.has(targetKey) && z.size >= maxKeys) return 0;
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

      if (ttlSeconds > 0) ttls.set(targetKey, ttlSeconds);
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

import { config } from "../../src/config.js";
import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorEventType,
} from "../../src/behavior/contract.js";
import {
  BEHAVIOR_DECISIVE_EVIDENCE,
  BEHAVIOR_EVENT_LIMITS,
} from "../../src/behavior/thresholds.js";
import {
  calculateBehaviorSignals,
  extractBehaviorFeatures,
  type BehaviorFeatures,
} from "../../src/behavior/signals.js";
import {
  BEHAVIOR_SIMILARITY_CHURN_EVIDENCE_STRENGTH,
  BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS,
  BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER,
  BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT,
  BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS,
  BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS,
  BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS,
  BEHAVIOR_SIMILARITY_MIN_COMPARABLE_DIMENSIONS,
  BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE,
  BEHAVIOR_SIMILARITY_PROFILE_TTL_SECONDS,
  BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE,
  assessBehaviorSimilarity,
  buildBehaviorSimilarityFingerprint,
  commitBehaviorSimilarityProfile,
  deriveBehaviorSimilarityKeyParts,
  deriveBehaviorSimilaritySourceDigest,
  isBehaviorSimilarityCommitEligible,
  normalizeBehaviorUserAgent,
  parseBehaviorSimilarityProfile,
  type BehaviorSimilarityProfile,
  type BehaviorSimilarityResult,
} from "../../src/behavior/similarity.js";
import {
  getBehaviorVisitorProfile,
  redisKeys,
} from "../../src/services/redis.client.js";

// ======================================================
// Fixtures
// ======================================================

const ORIGINAL_SECRET = config.clearance.secret;

function setSecret(value: string): void {
  (config.clearance as { secret: string }).secret = value;
}

const SERVER_ID = "srv-alpha-9f2c";
const OTHER_SERVER_ID = "srv-beta-41ad";
const VISITOR_ID = "visitor-7c1e0a9b";
const TRUSTED_IP = "203.0.113.7";
const OTHER_IP = "198.51.100.42";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const OTHER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15";
const DEVICE_CATEGORY = "desktop";
const NOW = Date.UTC(2026, 0, 2, 9, 0, 0);
const BASE_MS = Date.UTC(2026, 0, 1, 12, 0, 0);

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

interface BatchSpec {
  seq: number;
  pages?: number;
  clicks?: number;
  scrolls?: number;
  heartbeats?: number;
  clickGapMs?: number;
  pageGapMs?: number;
  dwellMs?: number;
  scrollDepth?: number;
  pathPrefix?: string;
  trackingId?: string;
  sessionId?: string;
}

const BASE_SPEC: BatchSpec = {
  seq: 1,
  pages: 6,
  clicks: 8,
  scrolls: 4,
  heartbeats: 7,
  clickGapMs: 2_000,
  pageGapMs: 5_000,
  dwellMs: 8_000,
  scrollDepth: 60,
};

/** Only the click cadence changes; every other metric stays identical. */
const NEAR_SPEC: BatchSpec = {
  ...BASE_SPEC,
  clickGapMs: 2_100,
  pageGapMs: 5_100,
  dwellMs: 8_200,
  scrollDepth: 62,
};

/** Same event counts, radically different timing and scroll behaviour. */
const RADICAL_SPEC: BatchSpec = {
  ...BASE_SPEC,
  clickGapMs: 200,
  pageGapMs: 500,
  dwellMs: 500,
  scrollDepth: 5,
};

/** Too thin to be rich replay evidence. */
const SPARSE_SPEC: BatchSpec = {
  seq: 1,
  pages: 1,
  clicks: 1,
  scrolls: 0,
  heartbeats: 1,
  clickGapMs: 1_000,
  pageGapMs: 1_000,
  dwellMs: 1_000,
  scrollDepth: 0,
};

function buildBatch(spec: BatchSpec): BehaviorClientBatchPayload {
  const pages = spec.pages ?? 0;
  const clicks = spec.clicks ?? 0;
  const scrolls = spec.scrolls ?? 0;
  const heartbeats = spec.heartbeats ?? 0;
  const clickGapMs = spec.clickGapMs ?? 1_000;
  const pageGapMs = spec.pageGapMs ?? 1_000;
  const dwellMs = spec.dwellMs ?? 1_000;
  const scrollDepth = spec.scrollDepth ?? 0;
  const prefix = spec.pathPrefix ?? "/checkout";

  const events: BehaviorClientEvent[] = [];
  let t = 0;

  for (let i = 0; i < pages; i++) {
    events.push(ev("page_view", t, { path: `${prefix}/page-${i}` }));
    t += pageGapMs;
  }
  for (let i = 0; i < clicks; i++) {
    events.push(
      ev("click", t, {
        path: `${prefix}/page-${i % Math.max(pages, 1)}`,
        elementLabel: "button",
      }),
    );
    t += clickGapMs;
  }
  for (let i = 0; i < scrolls; i++) {
    events.push(
      ev("scroll", t, {
        path: `${prefix}/page-${i % Math.max(pages, 1)}`,
        scrollDepth: scrollDepth + i,
      }),
    );
    t += 500;
  }
  for (let i = 0; i < heartbeats; i++) {
    events.push(
      ev("session_heartbeat", t, {
        path: `${prefix}/page-${i % Math.max(pages, 1)}`,
        dwellMs,
        longPause: false,
      }),
    );
    t += 1_000;
  }

  return {
    version: BEHAVIOR_PROTOCOL_VERSION,
    trackingId: spec.trackingId ?? "tid-8ab31f",
    sessionId: spec.sessionId ?? "sid-4d99c2",
    seq: spec.seq,
    modality: "mouse",
    sentAt: iso(BASE_MS + t + 1_000),
    events,
  };
}

function featuresOf(spec: BatchSpec): BehaviorFeatures {
  return extractBehaviorFeatures(buildBatch(spec));
}

interface CommitOverrides {
  serverId?: string;
  visitorId?: string;
  trustedIp?: string | null;
  userAgent?: string | null;
  deviceCategory?: string | null;
  now?: number;
}

function commit(
  spec: BatchSpec,
  decision: "ALLOW" | "RATE_LIMIT" | "CHALLENGE" | "BLOCK" = "ALLOW",
  overrides: CommitOverrides = {},
) {
  return commitBehaviorSimilarityProfile({
    serverId: overrides.serverId ?? SERVER_ID,
    visitorId: overrides.visitorId ?? VISITOR_ID,
    features: featuresOf(spec),
    decision,
    trustedIp:
      overrides.trustedIp === undefined ? TRUSTED_IP : overrides.trustedIp,
    userAgent:
      overrides.userAgent === undefined ? USER_AGENT : overrides.userAgent,
    deviceCategory:
      overrides.deviceCategory === undefined
        ? DEVICE_CATEGORY
        : overrides.deviceCategory,
    now: overrides.now ?? NOW,
  });
}

function assess(spec: BatchSpec, overrides: CommitOverrides = {}) {
  return assessBehaviorSimilarity({
    serverId: overrides.serverId ?? SERVER_ID,
    visitorId: overrides.visitorId ?? VISITOR_ID,
    features: featuresOf(spec),
    trustedIp:
      overrides.trustedIp === undefined ? TRUSTED_IP : overrides.trustedIp,
    userAgent:
      overrides.userAgent === undefined ? USER_AGENT : overrides.userAgent,
    deviceCategory:
      overrides.deviceCategory === undefined
        ? DEVICE_CATEGORY
        : overrides.deviceCategory,
    now: overrides.now ?? NOW,
  });
}

function profileKey(serverId = SERVER_ID, visitorId = VISITOR_ID): string {
  const parts = deriveBehaviorSimilarityKeyParts(serverId, visitorId);
  if (parts === null) throw new Error("expected derivable key parts");
  return redisKeys.behaviorVisitor(parts.serverDigest, parts.profileDigest);
}

async function readProfile(
  serverId = SERVER_ID,
  visitorId = VISITOR_ID,
): Promise<BehaviorSimilarityProfile | null> {
  const stored = await getBehaviorVisitorProfile(
    ...(() => {
      const parts = deriveBehaviorSimilarityKeyParts(serverId, visitorId);
      if (parts === null) throw new Error("expected derivable key parts");
      return [parts.serverDigest, parts.profileDigest] as const;
    })(),
  );
  if (stored === null) return null;
  const serialized = stored.similarityProfile;
  if (typeof serialized !== "string") return null;
  return parseBehaviorSimilarityProfile(JSON.parse(serialized));
}

function rawProfileString(
  serverId = SERVER_ID,
  visitorId = VISITOR_ID,
): string {
  const h = hashes.get(profileKey(serverId, visitorId));
  return h?.get("similarityProfile") ?? "";
}

function allStoredStrings(): string[] {
  const out: string[] = [];
  for (const key of hashes.keys()) out.push(key);
  for (const h of hashes.values()) {
    for (const [field, value] of h.entries()) out.push(field, value);
  }
  for (const key of zsets.keys()) out.push(key);
  for (const z of zsets.values()) {
    for (const member of z.keys()) out.push(member);
  }
  return out;
}

function assertAllNumbersFinite(value: unknown, path = "result"): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value), `${path} must be finite`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertAllNumbersFinite(entry, `${path}[${index}]`),
    );
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      assertAllNumbersFinite(entry, `${path}.${key}`);
    }
  }
}

beforeEach(() => {
  hashes.clear();
  ttls.clear();
  zsets.clear();
  failReads = false;
  failProfileWrites = false;
  setSecret(ORIGINAL_SECRET);
  vi.clearAllMocks();
});

// ======================================================
// A. Profile identity and isolation
// ======================================================

describe("A. Profile identity and isolation", () => {
  it("1. same server + same visitor produces the same derived profile key", () => {
    const a = deriveBehaviorSimilarityKeyParts(SERVER_ID, VISITOR_ID);
    const b = deriveBehaviorSimilarityKeyParts(SERVER_ID, VISITOR_ID);

    expect(a).not.toBeNull();
    expect(a).toEqual(b);
    expect(profileKey()).toBe(profileKey());
  });

  it("2. different server + same visitor produces completely different keys", () => {
    const a = deriveBehaviorSimilarityKeyParts(SERVER_ID, VISITOR_ID);
    const b = deriveBehaviorSimilarityKeyParts(OTHER_SERVER_ID, VISITOR_ID);

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a?.serverDigest).not.toBe(b?.serverDigest);
    expect(a?.profileDigest).not.toBe(b?.profileDigest);
    expect(profileKey(SERVER_ID, VISITOR_ID)).not.toBe(
      profileKey(OTHER_SERVER_ID, VISITOR_ID),
    );
  });

  it("3. same server + different visitor produces different profile keys", () => {
    const a = deriveBehaviorSimilarityKeyParts(SERVER_ID, VISITOR_ID);
    const b = deriveBehaviorSimilarityKeyParts(SERVER_ID, "visitor-other");

    expect(a?.serverDigest).toBe(b?.serverDigest);
    expect(a?.profileDigest).not.toBe(b?.profileDigest);
  });

  it("4. the raw visitor id never appears in any Redis key or value", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });

    expect(profileKey()).not.toContain(VISITOR_ID);
    for (const entry of allStoredStrings()) {
      expect(entry).not.toContain(VISITOR_ID);
    }
  });

  it("5. the raw server id never appears in any Redis key or value", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });

    expect(profileKey()).not.toContain(SERVER_ID);
    for (const entry of allStoredStrings()) {
      expect(entry).not.toContain(SERVER_ID);
    }
  });

  it("6. a missing secret is handled safely with no insecure fallback", async () => {
    setSecret("");

    expect(deriveBehaviorSimilarityKeyParts(SERVER_ID, VISITOR_ID)).toBeNull();
    expect(
      deriveBehaviorSimilaritySourceDigest(SERVER_ID, TRUSTED_IP, USER_AGENT),
    ).toBeNull();

    const assessment = await assess({ ...BASE_SPEC, seq: 1 });
    expect(assessment.outcome).toBe("error");
    expect(assessment.errorReason).toBe("missing_secret");
    expect(assessment.status).toBe("unavailable");

    const committed = await commit({ ...BASE_SPEC, seq: 1 });
    expect(committed.status).toBe("missing_secret");
    expect(committed.committed).toBe(false);

    expect(hashes.size).toBe(0);
    expect(zsets.size).toBe(0);
  });

  it("7. secret rotation makes previously stored profiles unreachable", async () => {
    const oldKey = profileKey();
    const first = await commit({ ...BASE_SPEC, seq: 1 });
    expect(first.status).toBe("committed");
    expect(hashes.has(oldKey)).toBe(true);

    setSecret("rotated-secret-value-0123456789abcdef");

    const newKey = profileKey();
    expect(newKey).not.toBe(oldKey);

    const assessment = await assess({ ...BASE_SPEC, seq: 2 });
    expect(assessment.status).toBe("insufficient_history");
    expect(assessment.profileState).toBe("missing");

    // The old profile is left untouched; no migration or recovery runs.
    expect(hashes.has(oldKey)).toBe(true);
    expect(hashes.has(newKey)).toBe(false);
  });
});

// ======================================================
// B. First visit
// ======================================================

describe("B. First visit", () => {
  it("1. returns an explicit insufficient-history status", async () => {
    const result = await assess({ ...BASE_SPEC, seq: 1 });

    expect(result.outcome).toBe("ok");
    expect(result.status).toBe("insufficient_history");
    expect(result.profileState).toBe("missing");
    expect(result.committedVisits).toBe(0);
  });

  it("2. does not fabricate historical similarity", async () => {
    const result = await assess({ ...BASE_SPEC, seq: 1 });

    expect(result.distance).toBeNull();
    expect(result.comparedDimensions).toHaveLength(0);
  });

  it("3. does not produce exact replay evidence", async () => {
    const result = await assess({ ...BASE_SPEC, seq: 1 });

    expect(result.exactMatch).toBe(false);

    const signals = calculateBehaviorSignals({
      features: featuresOf({ ...BASE_SPEC, seq: 1 }),
      similarity: result,
    });
    const codes = signals.strongEvidence.map((item) => item.code);
    expect(codes).not.toContain("HISTORICAL_EXACT_MATCH_RICH");
    expect(codes).not.toContain("HISTORICAL_EXACT_MATCH_SPARSE");
  });

  it("4. does not produce radical-change evidence", async () => {
    const result = await assess({ ...RADICAL_SPEC, seq: 1 });

    expect(result.radicalChange).toBe(false);
  });

  it("5. comparison alone never commits a profile", async () => {
    await assess({ ...BASE_SPEC, seq: 1 });

    expect(hashes.size).toBe(0);
    expect(ttls.size).toBe(0);
    expect(await readProfile()).toBeNull();
  });

  it("6. a later explicit eligible commit creates the baseline", async () => {
    await assess({ ...BASE_SPEC, seq: 1 });
    const committed = await commit({ ...BASE_SPEC, seq: 1 });

    expect(committed.status).toBe("committed");
    expect(committed.createdNewProfile).toBe(true);
    expect(committed.visits).toBe(1);

    const profile = await readProfile();
    expect(profile).not.toBeNull();
    expect(profile?.visits).toBe(1);
    expect(profile?.lastSeq).toBe(1);
    expect(profile?.stats.clickIntervalMs?.n).toBe(1);
    expect(profile?.stats.clickIntervalMs?.mean).toBe(2_000);
  });
});

// ======================================================
// C. Similar visits
// ======================================================

describe("C. Similar visits", () => {
  it("1. two nearly identical batches produce a low behavioral distance", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const result = await assess({ ...NEAR_SPEC, seq: 2 });

    expect(result.status).toBe("compared");
    expect(result.distance).not.toBeNull();
    expect(result.distance as number).toBeGreaterThan(0);
    expect(result.distance as number).toBeLessThan(1);
  });

  it("2. small natural changes remain within reasonable variance", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    await commit({ ...BASE_SPEC, seq: 2 });
    const result = await assess({ ...NEAR_SPEC, seq: 3 });

    expect(result.radicalChange).toBe(false);
    expect(result.distance as number).toBeLessThan(
      BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE,
    );
    for (const dimension of result.comparedDimensions) {
      expect(dimension.normalizedDistance).toBeLessThan(1);
    }
  });

  it("3. historical moving averages update correctly", async () => {
    await commit({ ...BASE_SPEC, seq: 1, clickGapMs: 2_000 });
    await commit({ ...BASE_SPEC, seq: 2, clickGapMs: 3_000 });

    const profile = await readProfile();
    const state = profile?.stats.clickIntervalMs;

    expect(state?.n).toBe(2);
    expect(state?.mean).toBe(2_500);
  });

  it("4. historical variance updates correctly", async () => {
    await commit({ ...BASE_SPEC, seq: 1, clickGapMs: 2_000 });
    await commit({ ...BASE_SPEC, seq: 2, clickGapMs: 3_000 });
    const profile = await readProfile();
    const state = profile?.stats.clickIntervalMs;

    // Welford accumulator for {2000, 3000}: m2 = 500000, population variance = 250000.
    expect(state?.m2).toBe(500_000);
    expect(state?.m2 / state?.n).toBe(250_000);

    const assessment = await assess({
      ...BASE_SPEC,
      seq: 3,
      clickGapMs: 2_500,
    });
    const dimension = assessment.comparedDimensions.find(
      (entry) => entry.metricId === "clickIntervalMs",
    );
    expect(dimension?.historicalStdDev).toBe(500);
    expect(dimension?.normalizedDistance).toBe(0);
  });

  it("5. a missing feature never becomes zero", async () => {
    await commit({ ...BASE_SPEC, seq: 1, scrolls: 0 });
    const assessment = await assess({ ...BASE_SPEC, seq: 2, scrolls: 0 });

    expect(assessment.comparedDimensions.map((d) => d.metricId)).not.toContain(
      "scrollDepthPercent",
    );

    const stored = await readProfile();
    expect(stored?.stats.scrollDepthPercent).toBeUndefined();
  });

  it("6. a missing feature does not corrupt historical averages", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const before = await readProfile();
    const scrollBefore = before?.stats.scrollDepthPercent;

    await commit({ ...BASE_SPEC, seq: 2, scrolls: 0 });
    const after = await readProfile();
    const scrollAfter = after?.stats.scrollDepthPercent;

    expect(scrollAfter).toEqual(scrollBefore);
    expect(scrollAfter?.n).toBe(1);
    expect(scrollAfter?.mean).toBe(63);

    // The other metrics still advanced.
    expect(after?.stats.clickIntervalMs?.n).toBe(2);
  });
});

// ======================================================
// D. Exact repetition
// ======================================================

describe("D. Exact repetition", () => {
  it("1. identical rich batches produce the same quantized fingerprint", () => {
    const a = buildBehaviorSimilarityFingerprint(
      featuresOf({ ...BASE_SPEC, seq: 1 }),
    );
    const b = buildBehaviorSimilarityFingerprint(
      featuresOf({ ...BASE_SPEC, seq: 9 }),
    );

    expect(a.fingerprint).not.toBeNull();
    expect(a.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.coverage).toBe(8);
  });

  it("2. an identical rich historical fingerprint produces suspicious replay evidence", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const result = await assess({ ...BASE_SPEC, seq: 2 });

    expect(result.status).toBe("compared");
    expect(result.exactMatch).toBe(true);
    expect(result.samplePointCount).toBeGreaterThanOrEqual(
      BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved,
    );
    expect(result.pageCount).toBeGreaterThanOrEqual(
      BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved,
    );
    expect(result.dimensionCount).toBeGreaterThanOrEqual(
      BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups,
    );

    const signals = calculateBehaviorSignals({
      features: featuresOf({ ...BASE_SPEC, seq: 2 }),
      similarity: result,
    });
    const strong = signals.strongEvidence.find(
      (item) => item.code === "HISTORICAL_EXACT_MATCH_RICH",
    );
    expect(strong).toBeDefined();
    expect(strong?.strength).toBe("strong");
  });

  it("3. sparse identical batches never produce strong replay evidence", async () => {
    await commit({ ...SPARSE_SPEC, seq: 1 });
    const result = await assess({ ...SPARSE_SPEC, seq: 2 });

    expect(result.exactMatch).toBe(true);
    expect(result.samplePointCount).toBeLessThan(
      BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved,
    );

    const signals = calculateBehaviorSignals({
      features: featuresOf({ ...SPARSE_SPEC, seq: 2 }),
      similarity: result,
    });
    expect(signals.strongEvidence.map((item) => item.code)).not.toContain(
      "HISTORICAL_EXACT_MATCH_RICH",
    );
    expect(signals.weakEvidence.map((item) => item.code)).toContain(
      "HISTORICAL_EXACT_MATCH_SPARSE",
    );
  });

  it("4. different quantization buckets produce different fingerprints", () => {
    const a = buildBehaviorSimilarityFingerprint(
      featuresOf({ ...BASE_SPEC, seq: 1, clickGapMs: 2_000 }),
    );
    const b = buildBehaviorSimilarityFingerprint(
      featuresOf({ ...BASE_SPEC, seq: 1, clickGapMs: 20_000 }),
    );

    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("5. fingerprint history never exceeds five entries", async () => {
    for (let seq = 1; seq <= 7; seq++) {
      const committed = await commit({
        ...BASE_SPEC,
        seq,
        clickGapMs: 1_000 * seq,
      });
      expect(committed.status).toBe("committed");
    }

    const profile = await readProfile();
    expect(profile?.fingerprints).toHaveLength(
      BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS,
    );
    expect(profile?.visits).toBe(7);

    // The retained window is the most recent five, in order.
    const newest = buildBehaviorSimilarityFingerprint(
      featuresOf({ ...BASE_SPEC, seq: 7, clickGapMs: 7_000 }),
    );
    expect(profile?.fingerprints[4]).toBe(newest.fingerprint);
  });

  it("6. no raw payload or event points are stored", async () => {
    await commit({ ...BASE_SPEC, seq: 1, pathPrefix: "/secret-area" });
    const serialized = rawProfileString();

    expect(serialized).not.toContain("/secret-area");
    expect(serialized).not.toContain("page-0");
    expect(serialized).not.toContain("button");
    expect(serialized).not.toContain("tid-8ab31f");
    expect(serialized).not.toContain("sid-4d99c2");
    expect(serialized).not.toContain(new Date(BASE_MS).toISOString());

    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "deviceCategory",
        "fingerprints",
        "lastSeq",
        "stats",
        "userAgentDigest",
        "v",
        "visits",
      ].sort(),
    );
  });
});

// ======================================================
// E. Radical changes
// ======================================================

describe("E. Radical changes", () => {
  async function seedBaseline(visits: number): Promise<void> {
    for (let seq = 1; seq <= visits; seq++) {
      const committed = await commit({ ...BASE_SPEC, seq });
      expect(committed.status).toBe("committed");
    }
  }

  it("1. a large change with stable device and User-Agent is reported", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess({ ...RADICAL_SPEC, seq: 4 });

    expect(result.status).toBe("compared");
    expect(result.distance as number).toBeGreaterThanOrEqual(
      BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE,
    );
    expect(result.comparedDimensions.length).toBeGreaterThanOrEqual(
      BEHAVIOR_SIMILARITY_MIN_COMPARABLE_DIMENSIONS,
    );
    expect(result.radicalChange).toBe(true);
  });

  it("2. small natural variation does not produce radical-change evidence", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess({ ...NEAR_SPEC, seq: 4 });

    expect(result.radicalChange).toBe(false);
  });

  it("3. a different device category never qualifies as the same-device signal", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess(
      { ...RADICAL_SPEC, seq: 4 },
      { deviceCategory: "mobile" },
    );

    expect(result.distance as number).toBeGreaterThanOrEqual(
      BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE,
    );
    expect(result.radicalChange).toBe(false);
  });

  it("4. a different User-Agent digest never qualifies as the same-UA signal", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess(
      { ...RADICAL_SPEC, seq: 4 },
      { userAgent: OTHER_USER_AGENT },
    );

    expect(result.radicalChange).toBe(false);
  });

  it("5. missing device information is not fabricated", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess(
      { ...RADICAL_SPEC, seq: 4 },
      { deviceCategory: null },
    );

    expect(result.radicalChange).toBe(false);

    const stored = await readProfile();
    expect(stored?.deviceCategory).toBe(DEVICE_CATEGORY);
  });

  it("6. missing User-Agent information is not fabricated", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE);
    const result = await assess(
      { ...RADICAL_SPEC, seq: 4 },
      { userAgent: null },
    );

    expect(result.radicalChange).toBe(false);

    const stored = await readProfile();
    expect(stored?.userAgentDigest).toMatch(/^[0-9a-f]{32}$/);
  });

  it("7. insufficient history does not produce radical-change evidence", async () => {
    await seedBaseline(BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE - 1);
    const result = await assess({ ...RADICAL_SPEC, seq: 3 });

    expect(result.committedVisits).toBe(
      BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE - 1,
    );
    expect(result.distance as number).toBeGreaterThanOrEqual(
      BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE,
    );
    expect(result.radicalChange).toBe(false);
  });
});

// ======================================================
// F. Visitor churn
// ======================================================

describe("F. Visitor churn", () => {
  it("1. the first new visitor from a source is neutral", async () => {
    const before = await assess({ ...BASE_SPEC, seq: 1 });
    expect(before.churn.available).toBe(true);
    expect(before.churn.newVisitorCount).toBe(0);
    expect(before.churn.suspicious).toBe(false);
    expect(before.churn.strength).toBe("none");

    const committed = await commit({ ...BASE_SPEC, seq: 1 });
    expect(committed.churnRecorded).toBe(true);
    expect(committed.churnRecordState).toBe("recorded");

    const after = await assess({ ...BASE_SPEC, seq: 2 });
    expect(after.churn.newVisitorCount).toBe(1);
    expect(after.churn.suspicious).toBe(false);
    expect(after.churn.strength).toBe("none");
  });

  it("2. repeated new visitor identities from the same source increase the count", async () => {
    for (let i = 0; i < BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT; i++) {
      const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `visitor-new-${i}`,
      });
      expect(committed.createdNewProfile).toBe(true);
      expect(committed.churnRecorded).toBe(true);
      expect(committed.churnRecordState).toBe("recorded");
    }

    const result = await assess(
      { ...BASE_SPEC, seq: 1 },
      { visitorId: "visitor-new-observed" },
    );
    expect(result.churn.available).toBe(true);
    expect(result.churn.newVisitorCount).toBe(
      BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT,
    );
    expect(result.churn.suspicious).toBe(true);
    expect(result.churn.strength).toBe("weak");
  });

  it("3. different source digests are isolated", async () => {
    for (let i = 0; i < BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT; i++) {
      await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `visitor-a-${i}`,
      });
    }

    const other = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "visitor-b",
        trustedIp: OTHER_IP,
      },
    );
    expect(other.churn.newVisitorCount).toBe(0);
    expect(other.churn.suspicious).toBe(false);

    const same = await assess(
      { ...BASE_SPEC, seq: 1 },
      { visitorId: "visitor-c" },
    );
    expect(same.churn.newVisitorCount).toBe(
      BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT,
    );
  });

  it("4. different normalized User-Agent values produce different source digests", () => {
    const a = deriveBehaviorSimilaritySourceDigest(
      SERVER_ID,
      TRUSTED_IP,
      USER_AGENT,
    );
    const b = deriveBehaviorSimilaritySourceDigest(
      SERVER_ID,
      TRUSTED_IP,
      OTHER_USER_AGENT,
    );
    const c = deriveBehaviorSimilaritySourceDigest(
      SERVER_ID,
      TRUSTED_IP,
      `  ${USER_AGENT.toUpperCase()}  `,
    );

    expect(a).not.toBeNull();
    expect(a).not.toBe(b);
    // Normalization is case- and whitespace-insensitive.
    expect(a).toBe(c);
    expect(normalizeBehaviorUserAgent(`  ${USER_AGENT.toUpperCase()}  `)).toBe(
      normalizeBehaviorUserAgent(USER_AGENT),
    );
  });

  it("5. the observation window is limited to 10 minutes", async () => {
    await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "visitor-w1",
    });

    const inside = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "visitor-w2",
        now: NOW + BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS - 1,
      },
    );
    expect(inside.churn.newVisitorCount).toBe(1);

    const outside = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "visitor-w3",
        now: NOW + BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS + 1,
      },
    );
    expect(outside.churn.newVisitorCount).toBe(0);
    expect(outside.churn.suspicious).toBe(false);

    const churnKeys = [...zsets.keys()].filter((key) =>
      key.includes(":churn:"),
    );
    expect(churnKeys.length).toBeGreaterThan(0);
    for (const key of churnKeys) {
      expect(ttls.get(key)).toBe(BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS / 1000);
    }
  });

  it("6. a missing trusted IP disables churn detection", async () => {
    const result = await assess({ ...BASE_SPEC, seq: 1 }, { trustedIp: null });

    expect(result.churn.available).toBe(false);
    expect(result.churn.unavailableReason).toBe("missing_trusted_ip");
    expect(result.churn.newVisitorCount).toBe(0);
    expect(result.churn.strength).toBe("none");

    const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      trustedIp: null,
    });
    expect(committed.status).toBe("committed");
    expect(committed.churnRecorded).toBe(false);
    expect(committed.churnRecordState).toBe("not_applicable");
    expect([...zsets.keys()].some((key) => key.includes(":churn:"))).toBe(
      false,
    );
  });

  it("7. the raw IP never appears in Redis keys or stored values", async () => {
    await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "visitor-ip",
    });
    await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "visitor-ip-2",
    });

    for (const entry of allStoredStrings()) {
      expect(entry).not.toContain(TRUSTED_IP);
    }
  });

  it("8. the raw User-Agent never appears in Redis keys or stored values", async () => {
    await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "visitor-ua",
    });
    await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "visitor-ua-2",
    });

    for (const entry of allStoredStrings()) {
      expect(entry).not.toContain(USER_AGENT);
      expect(entry).not.toContain(OTHER_USER_AGENT);
    }
  });

  it("9. churn never becomes strong decisive evidence by itself", async () => {
    for (let i = 0; i < BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS + 5; i++) {
      await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `visitor-flood-${i}`,
      });
    }

    const result = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "visitor-flood-observer",
      },
    );
    expect(result.churn.newVisitorCount).toBeLessThanOrEqual(
      BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS,
    );
    expect(result.churn.strength).toBe("weak");
    expect(BEHAVIOR_SIMILARITY_CHURN_EVIDENCE_STRENGTH).toBe("weak");

    const signals = calculateBehaviorSignals({
      features: featuresOf({ ...BASE_SPEC, seq: 1 }),
      similarity: result,
    });
    expect(signals.strongEvidence).toHaveLength(0);
    expect(
      signals.routerEligibleEvidence.some((item) =>
        item.code.includes("CHURN"),
      ),
    ).toBe(false);
  });
});

// ======================================================
// J. Churn source capacity (per-server cardinality bound)
// ======================================================

describe("J. Churn source capacity", () => {
  const MAX_SOURCES = BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER;

  function fillIp(index: number): string {
    return `198.51.${Math.floor(index / 256)}.${(index % 256) + 1}`;
  }

  function sourceKeyOf(serverId: string, trustedIp: string): string {
    const parts = deriveBehaviorSimilarityKeyParts(serverId, "placeholder");
    const sourceDigest = deriveBehaviorSimilaritySourceDigest(
      serverId,
      trustedIp,
      USER_AGENT,
    );
    if (parts === null || sourceDigest === null) {
      throw new Error("expected derivable churn key");
    }
    return `${config.redis.keyPrefix}behavior:${parts.serverDigest}:churn:${sourceDigest}`;
  }

  function indexKeyOf(serverId: string): string {
    const parts = deriveBehaviorSimilarityKeyParts(serverId, "placeholder");
    if (parts === null) throw new Error("expected derivable key parts");
    return `${config.redis.keyPrefix}behavior:${parts.serverDigest}:churn:sources`;
  }

  function indexSizeOf(serverId: string): number {
    return zsets.get(indexKeyOf(serverId))?.size ?? 0;
  }

  function sourceKeyCount(serverId: string): number {
    const parts = deriveBehaviorSimilarityKeyParts(serverId, "placeholder");
    const digest = parts?.serverDigest ?? "";
    return [...zsets.keys()].filter(
      (key) =>
        key.includes(digest) &&
        key.includes(":churn:") &&
        !key.endsWith(":sources"),
    ).length;
  }

  async function fillSources(serverId: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        serverId,
        visitorId: `vis-cap-${serverId}-${i}`,
        trustedIp: fillIp(i),
      });
    }
  }

  it("1. the number of churn sources cannot exceed the per-server capacity", async () => {
    expect(MAX_SOURCES).toBe(1000);

    for (let i = 0; i < MAX_SOURCES + 10; i++) {
      const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `vis-cap-${i}`,
        trustedIp: fillIp(i),
      });
      expect(committed.status).toBe("committed");
      expect(committed.churnRecordState).toBe(
        i < MAX_SOURCES ? "recorded" : "capacity_exhausted",
      );
    }

    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);
    expect(sourceKeyCount(SERVER_ID)).toBe(MAX_SOURCES);
  });

  it("2. capacity is independent between servers", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);

    const onOther = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      serverId: OTHER_SERVER_ID,
      visitorId: "vis-other-1",
    });
    expect(onOther.churnRecordState).toBe("recorded");
    expect(indexSizeOf(OTHER_SERVER_ID)).toBe(1);

    const overflow = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-overflow",
      trustedIp: fillIp(MAX_SOURCES + 1),
    });
    expect(overflow.churnRecordState).toBe("capacity_exhausted");
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);
  });

  it("3. concurrent new-source attempts cannot bypass the capacity limit", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES - 1);

    const attempts = Array.from({ length: 20 }, (_, i) =>
      commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `vis-race-${i}`,
        trustedIp: fillIp(MAX_SOURCES - 1 + i),
      }),
    );
    const results = await Promise.all(attempts);

    const recorded = results.filter(
      (result) => result.churnRecordState === "recorded",
    );
    const exhausted = results.filter(
      (result) => result.churnRecordState === "capacity_exhausted",
    );
    expect(recorded.length).toBe(1);
    expect(exhausted.length).toBe(19);
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);
    expect(sourceKeyCount(SERVER_ID)).toBe(MAX_SOURCES);
  });

  it("4. existing sources keep recording when the index is full", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);

    const existing = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-existing-followup",
      trustedIp: fillIp(0),
    });
    expect(existing.churnRecordState).toBe("recorded");

    // The index stays full: the source was refreshed, not re-registered.
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);

    const sourceKey = sourceKeyOf(SERVER_ID, fillIp(0));
    expect(zsets.get(sourceKey)?.size).toBe(2);

    const sourceDigest = deriveBehaviorSimilaritySourceDigest(
      SERVER_ID,
      fillIp(0),
      USER_AGENT,
    );
    const indexZ = zsets.get(indexKeyOf(SERVER_ID));
    expect(indexZ?.get(String(sourceDigest))).toBe(
      NOW + BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS,
    );
    expect(ttls.get(indexKeyOf(SERVER_ID))).toBe(
      BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS / 1000,
    );
  });

  it("5. expired source entries are removed from the index and freed", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);

    const late = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-late",
      trustedIp: fillIp(MAX_SOURCES + 5),
      now: NOW + BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS + 1,
    });
    expect(late.churnRecordState).toBe("recorded");
    // The index was cleaned of all 1000 expired sources; only the new
    // source remains registered. (In real Redis the old per-source
    // keys also vanish through their own 600s TTL; the in-memory mock
    // never garbage-collects empty ZSET keys, so assert the index and
    // the new source key instead of the raw key count.)
    expect(indexSizeOf(SERVER_ID)).toBe(1);
    const lateKey = sourceKeyOf(SERVER_ID, fillIp(MAX_SOURCES + 5));
    expect(zsets.get(lateKey)?.size).toBe(1);
  });

  it("6. capacity exhaustion never breaks assessment or profile commits", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);

    const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-rejected",
      trustedIp: fillIp(MAX_SOURCES + 20),
    });
    expect(committed.status).toBe("committed");
    expect(committed.committed).toBe(true);
    expect(committed.createdNewProfile).toBe(true);
    expect(committed.churnRecordState).toBe("capacity_exhausted");
    expect(committed.churnRecorded).toBe(false);

    const result = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "vis-rejected",
        trustedIp: fillIp(MAX_SOURCES + 20),
      },
    );
    expect(result.outcome).toBe("ok");
    // Normal profile processing is preserved: the commit at capacity
    // still persisted the profile, so assessment sees it as present.
    expect(result.profileState).toBe("present");
    expect(result.churn.available).toBe(true);
    expect(result.churn.newVisitorCount).toBe(0);
    expect(result.churn.suspicious).toBe(false);
    expect(result.churn.strength).toBe("none");
  });

  it("7. capacity exhaustion never produces a suspicious churn signal", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);

    const rejected = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-rej-2",
      trustedIp: fillIp(MAX_SOURCES + 30),
    });
    expect(rejected.churnRecordState).toBe("capacity_exhausted");

    const result = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "vis-rej-2",
        trustedIp: fillIp(MAX_SOURCES + 30),
      },
    );
    expect(result.churn.suspicious).toBe(false);
    expect(result.churn.strength).toBe("none");

    const signals = calculateBehaviorSignals({
      features: featuresOf({ ...BASE_SPEC, seq: 1 }),
      similarity: result,
    });
    // Legitimate historical-match evidence may exist, but nothing
    // churn-derived may appear anywhere in the evidence.
    expect(
      signals.strongEvidence.some((item) => item.code.includes("CHURN")),
    ).toBe(false);
    expect(
      signals.routerEligibleEvidence.some((item) =>
        item.code.includes("CHURN"),
      ),
    ).toBe(false);
  });

  it("8. the per-source member limit of 64 is still enforced", async () => {
    for (let i = 0; i < BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS + 10; i++) {
      const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
        visitorId: `vis-flood-64-${i}`,
      });
      expect(committed.churnRecordState).toBe("recorded");
    }

    const sourceKey = sourceKeyOf(SERVER_ID, TRUSTED_IP);
    expect(zsets.get(sourceKey)?.size).toBe(
      BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS,
    );
    expect(indexSizeOf(SERVER_ID)).toBe(1);
  });

  it("9. a rejected source is never created or registered in the index", async () => {
    await fillSources(SERVER_ID, MAX_SOURCES);

    const rejectedIp = fillIp(MAX_SOURCES + 40);
    const committed = await commit({ ...BASE_SPEC, seq: 1 }, "ALLOW", {
      visitorId: "vis-rej-3",
      trustedIp: rejectedIp,
    });
    expect(committed.churnRecordState).toBe("capacity_exhausted");

    const sourceKey = sourceKeyOf(SERVER_ID, rejectedIp);
    expect(zsets.has(sourceKey)).toBe(false);
    expect(ttls.has(sourceKey)).toBe(false);
    const sourceDigest = deriveBehaviorSimilaritySourceDigest(
      SERVER_ID,
      rejectedIp,
      USER_AGENT,
    );
    expect(zsets.get(indexKeyOf(SERVER_ID))?.has(String(sourceDigest))).toBe(
      false,
    );
    expect(indexSizeOf(SERVER_ID)).toBe(MAX_SOURCES);
  });

  it("10. the churn index stores only derived digests", async () => {
    await fillSources(SERVER_ID, 3);

    const indexZ = zsets.get(indexKeyOf(SERVER_ID));
    expect(indexZ?.size).toBe(3);
    for (const member of indexZ?.keys() ?? []) {
      expect(member).toMatch(/^[0-9a-f]{32}$/);
    }
    for (const key of [...zsets.keys()]) {
      expect(key).not.toContain(TRUSTED_IP);
      expect(key).not.toContain("198.51.");
      expect(key).not.toContain(USER_AGENT);
    }
    for (const entry of allStoredStrings()) {
      expect(entry).not.toContain(TRUSTED_IP);
      expect(entry).not.toContain("198.51.");
      expect(entry).not.toContain(USER_AGENT);
    }
  });
});

// ======================================================
// G. Commit behaviour
// ======================================================

describe("G. Commit behaviour", () => {
  it("1. an eligible decision commits the profile", async () => {
    for (const decision of ["ALLOW", "RATE_LIMIT"] as const) {
      const committed = await commit({ ...BASE_SPEC, seq: 1 }, decision, {
        visitorId: `visitor-${decision}`,
      });
      expect(committed.status).toBe("committed");
      expect(committed.committed).toBe(true);
      expect(committed.visits).toBe(1);
    }
    expect(BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("ALLOW")).toBe(
      true,
    );
    expect(
      BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("RATE_LIMIT"),
    ).toBe(true);
  });

  it("2. BLOCK never commits", async () => {
    const committed = await commit({ ...BASE_SPEC, seq: 1 }, "BLOCK");

    expect(committed.status).toBe("skipped_ineligible_decision");
    expect(committed.committed).toBe(false);
    expect(hashes.size).toBe(0);
    expect(await readProfile()).toBeNull();
  });

  it("3. CHALLENGE never commits", async () => {
    const committed = await commit({ ...BASE_SPEC, seq: 1 }, "CHALLENGE");

    expect(committed.status).toBe("skipped_ineligible_decision");
    expect(committed.committed).toBe(false);
    expect(hashes.size).toBe(0);
  });

  it("4. comparison alone never commits", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const before = rawProfileString();

    await assess({ ...BASE_SPEC, seq: 2 });
    await assess({ ...RADICAL_SPEC, seq: 3 });

    expect(rawProfileString()).toBe(before);
    expect((await readProfile())?.visits).toBe(1);
  });

  it("5. a duplicate sequence does not update the profile", async () => {
    await commit({ ...BASE_SPEC, seq: 5 });
    const before = rawProfileString();

    const duplicate = await commit({ ...BASE_SPEC, seq: 5 });

    expect(duplicate.status).toBe("skipped_duplicate_sequence");
    expect(duplicate.committed).toBe(false);
    expect(duplicate.visits).toBe(1);
    expect(rawProfileString()).toBe(before);
  });

  it("6. a stale sequence does not update the profile", async () => {
    await commit({ ...BASE_SPEC, seq: 5 });
    const before = rawProfileString();

    const stale = await commit({ ...BASE_SPEC, seq: 4 });

    expect(stale.status).toBe("skipped_stale_sequence");
    expect(stale.committed).toBe(false);
    expect(rawProfileString()).toBe(before);
  });

  it("7. a new valid sequence updates the profile", async () => {
    await commit({ ...BASE_SPEC, seq: 5 });
    const updated = await commit({ ...BASE_SPEC, seq: 6 });

    expect(updated.status).toBe("committed");
    expect(updated.visits).toBe(2);
    expect(updated.createdNewProfile).toBe(false);
    expect((await readProfile())?.lastSeq).toBe(6);
  });

  it("8. the 30-day TTL is refreshed on a successful commit", async () => {
    expect(BEHAVIOR_SIMILARITY_PROFILE_TTL_SECONDS).toBe(2_592_000);

    await commit({ ...BASE_SPEC, seq: 1 });
    expect(ttls.get(profileKey())).toBe(2_592_000);

    ttls.set(profileKey(), 1);
    await commit({ ...BASE_SPEC, seq: 2 });
    expect(ttls.get(profileKey())).toBe(2_592_000);
  });

  it("9. a read-only comparison never refreshes the TTL", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    ttls.delete(profileKey());

    const result = await assess({ ...BASE_SPEC, seq: 2 });

    expect(result.status).toBe("compared");
    expect(ttls.has(profileKey())).toBe(false);
  });

  it("10. invalid input never corrupts an existing profile", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const before = rawProfileString();

    const malformed = await commitBehaviorSimilarityProfile({
      serverId: SERVER_ID,
      visitorId: VISITOR_ID,
      features: { features: {}, meta: {} } as unknown as BehaviorFeatures,
      decision: "ALLOW",
    });
    expect(malformed.status).toBe("invalid_input");
    expect(rawProfileString()).toBe(before);

    const unknownDecision = await commitBehaviorSimilarityProfile({
      serverId: SERVER_ID,
      visitorId: VISITOR_ID,
      features: featuresOf({ ...BASE_SPEC, seq: 2 }),
      decision: "SOMETHING_ELSE" as unknown as "ALLOW",
    });
    expect(unknownDecision.status).toBe("invalid_input");
    expect(rawProfileString()).toBe(before);

    const missingIdentity = await commitBehaviorSimilarityProfile({
      serverId: "",
      visitorId: VISITOR_ID,
      features: featuresOf({ ...BASE_SPEC, seq: 2 }),
      decision: "ALLOW",
    });
    expect(missingIdentity.status).toBe("invalid_input");
    expect(rawProfileString()).toBe(before);
  });
});

// ======================================================
// H. Concurrency and storage failures
// ======================================================

describe("H. Concurrency and storage failures", () => {
  it("1. two simultaneous commits never produce malformed serialized data", async () => {
    const results = await Promise.all([
      commit({ ...BASE_SPEC, seq: 1, clickGapMs: 2_000 }),
      commit({ ...BASE_SPEC, seq: 2, clickGapMs: 3_000 }),
    ]);

    expect(results.every((r) => r.status === "committed")).toBe(true);

    const serialized = rawProfileString();
    expect(() => JSON.parse(serialized)).not.toThrow();
    const profile = parseBehaviorSimilarityProfile(JSON.parse(serialized));
    expect(profile).not.toBeNull();
    expect(profile?.visits).toBeGreaterThanOrEqual(1);
  });

  it("2. last-write-wins is bounded and documented", async () => {
    // Both commits read the same missing baseline, so one visit is lost.
    // This is the accepted, bounded concurrency limitation.
    await Promise.all([
      commit({ ...BASE_SPEC, seq: 1, clickGapMs: 2_000 }),
      commit({ ...BASE_SPEC, seq: 2, clickGapMs: 3_000 }),
    ]);

    const profile = await readProfile();
    expect(profile?.visits).toBe(1);
    expect([1, 2]).toContain(profile?.lastSeq);
    expect(profile?.fingerprints.length as number).toBeLessThanOrEqual(
      BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS,
    );
  });

  it("3. malformed Redis JSON is handled safely and never treated as a first visit", async () => {
    const key = profileKey();
    hashes.set(key, new Map([["similarityProfile", '{"v":1,"visits":']]));
    ttls.set(key, 2_592_000);

    const assessment = await assess({ ...BASE_SPEC, seq: 2 });
    expect(assessment.outcome).toBe("error");
    expect(assessment.errorReason).toBe("invalid_profile");
    expect(assessment.profileState).toBe("invalid");
    expect(assessment.status).toBe("unavailable");
    expect(assessment.distance).toBeNull();
    expect(assessment.exactMatch).toBe(false);

    const committed = await commit({ ...BASE_SPEC, seq: 2 });
    expect(committed.status).toBe("invalid_profile");
    expect(committed.committed).toBe(false);
    expect(hashes.get(key)?.get("similarityProfile")).toBe('{"v":1,"visits":');
  });

  it("4. a structurally invalid profile is rejected, including raw User-Agent storage", () => {
    const base = {
      v: 1,
      visits: 2,
      lastSeq: 1,
      stats: {},
      deviceCategory: null,
      userAgentDigest: USER_AGENT,
      fingerprints: [],
    };

    expect(parseBehaviorSimilarityProfile(base)).toBeNull();
    expect(
      parseBehaviorSimilarityProfile({ ...base, userAgentDigest: null }),
    ).not.toBeNull();
    expect(
      parseBehaviorSimilarityProfile({
        ...base,
        visits: 0,
        userAgentDigest: null,
      }),
    ).toBeNull();
    expect(
      parseBehaviorSimilarityProfile({
        ...base,
        userAgentDigest: null,
        fingerprints: ["not-a-digest"],
      }),
    ).toBeNull();
    expect(
      parseBehaviorSimilarityProfile({
        ...base,
        userAgentDigest: null,
        stats: { dwellMs: { n: 1, mean: Number.NaN, m2: 0 } },
      }),
    ).toBeNull();
  });

  it("5. a Redis read failure is never misreported as a first visit", async () => {
    failReads = true;

    const assessment = await assess({ ...BASE_SPEC, seq: 1 });
    expect(assessment.outcome).toBe("error");
    expect(assessment.errorReason).toBe("redis_unavailable");
    expect(assessment.status).toBe("unavailable");
    expect(assessment.profileState).toBe("unknown");
    expect(assessment.exactMatch).toBe(false);
    expect(assessment.distance).toBeNull();

    const committed = await commit({ ...BASE_SPEC, seq: 1 });
    expect(committed.status).toBe("redis_unavailable");
    expect(committed.committed).toBe(false);
  });

  it("6. a Redis write failure is reported correctly", async () => {
    failProfileWrites = true;

    const committed = await commit({ ...BASE_SPEC, seq: 1 });

    expect(committed.status).toBe("redis_unavailable");
    expect(committed.committed).toBe(false);
    expect(hashes.has(profileKey())).toBe(false);
  });

  it("7. a missing profile is distinct from a storage failure", async () => {
    const missing = await assess({ ...BASE_SPEC, seq: 1 });
    expect(missing.outcome).toBe("ok");
    expect(missing.errorReason).toBeNull();
    expect(missing.status).toBe("insufficient_history");
    expect(missing.profileState).toBe("missing");

    failReads = true;
    const failed = await assess({ ...BASE_SPEC, seq: 1 });
    expect(failed.outcome).toBe("error");
    expect(failed.errorReason).toBe("redis_unavailable");
    expect(failed.status).toBe("unavailable");
    expect(failed).not.toEqual(missing);
  });

  it("8. invalid numerical values are safely excluded", async () => {
    const base = featuresOf({ ...BASE_SPEC, seq: 1 });

    const tampered: BehaviorFeatures = {
      ...base,
      features: {
        ...base.features,
        clickIntervalMs: {
          ...base.features.clickIntervalMs,
          value: Number.NaN,
        },
        dwellMs: { ...base.features.dwellMs, value: Number.POSITIVE_INFINITY },
        scrollDepthPercent: {
          ...base.features.scrollDepthPercent,
          value: 5_000,
        },
      },
    };

    const committed = await commitBehaviorSimilarityProfile({
      serverId: SERVER_ID,
      visitorId: VISITOR_ID,
      features: tampered,
      decision: "ALLOW",
    });
    expect(committed.status).toBe("committed");

    const profile = await readProfile();
    expect(profile?.stats.clickIntervalMs).toBeUndefined();
    expect(profile?.stats.dwellMs).toBeUndefined();
    expect(profile?.stats.scrollDepthPercent).toBeUndefined();
    expect(profile?.stats.eventsPerBatch?.n).toBe(1);

    const assessment = await assessBehaviorSimilarity({
      serverId: SERVER_ID,
      visitorId: VISITOR_ID,
      features: tampered,
      now: NOW,
    });
    assertAllNumbersFinite(assessment);
    expect(assessment.comparedDimensions.map((d) => d.metricId)).not.toContain(
      "clickIntervalMs",
    );
  });
});

// ======================================================
// I. Privacy and determinism
// ======================================================

describe("I. Privacy and determinism", () => {
  async function commitRichProfile(): Promise<void> {
    await commit(
      {
        ...BASE_SPEC,
        seq: 1,
        pathPrefix: "/account-settings",
        trackingId: "tid-private-9912",
        sessionId: "sid-private-3371",
      },
      "ALLOW",
      { visitorId: VISITOR_ID, trustedIp: TRUSTED_IP, userAgent: USER_AGENT },
    );
  }

  it("1. no raw IP appears in a serialized profile", async () => {
    await commitRichProfile();
    expect(rawProfileString()).not.toContain(TRUSTED_IP);
  });

  it("2. no raw User-Agent appears in a serialized profile", async () => {
    await commitRichProfile();
    const serialized = rawProfileString();
    expect(serialized).not.toContain(USER_AGENT);
    expect(serialized).not.toContain("Mozilla");
    expect(serialized).not.toContain("Chrome");
  });

  it("3. no raw visitor id appears in a serialized profile", async () => {
    await commitRichProfile();
    expect(rawProfileString()).not.toContain(VISITOR_ID);
  });

  it("4. no raw tracking id appears in a serialized profile", async () => {
    await commitRichProfile();
    expect(rawProfileString()).not.toContain("tid-private-9912");
  });

  it("5. no raw session id appears in a serialized profile", async () => {
    await commitRichProfile();
    expect(rawProfileString()).not.toContain("sid-private-3371");
  });

  it("6. no raw payload or event points appear in a serialized profile", async () => {
    await commitRichProfile();
    const serialized = rawProfileString();

    expect(serialized).not.toContain("/account-settings");
    expect(serialized).not.toContain("page_view");
    expect(serialized).not.toContain("session_heartbeat");
    expect(serialized).not.toContain("2026-01-01");
    expect(serialized).not.toContain("elementLabel");
  });

  it("7. the same input produces deterministic fingerprints", () => {
    const first = buildBehaviorSimilarityFingerprint(featuresOf(BASE_SPEC));
    const second = buildBehaviorSimilarityFingerprint(featuresOf(BASE_SPEC));
    const reExtracted = buildBehaviorSimilarityFingerprint(
      extractBehaviorFeatures(buildBatch(BASE_SPEC)),
    );

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.fingerprint).toBe(reExtracted.fingerprint);
    expect(first.coverage).toBe(second.coverage);
  });

  it("8. the same input produces deterministic comparison results", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    await commit({ ...BASE_SPEC, seq: 2 });

    const a = await assess({ ...NEAR_SPEC, seq: 3 });
    const b = await assess({ ...NEAR_SPEC, seq: 3 });

    expect(a).toEqual(b);
  });

  it("9. no NaN or Infinity appears in any returned numeric field", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const result = await assess({ ...RADICAL_SPEC, seq: 2 });
    const firstVisit = await assess(
      { ...BASE_SPEC, seq: 1 },
      {
        visitorId: "visitor-numeric",
      },
    );

    assertAllNumbersFinite(result);
    assertAllNumbersFinite(firstVisit);
    expect(result.distance).not.toBeNull();
  });

  it("10. the output never exposes secret material or raw identifiers", async () => {
    await commit({ ...BASE_SPEC, seq: 1 });
    const result: BehaviorSimilarityResult = await assess({
      ...BASE_SPEC,
      seq: 2,
    });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(ORIGINAL_SECRET);
    expect(serialized).not.toContain(VISITOR_ID);
    expect(serialized).not.toContain(SERVER_ID);
    expect(serialized).not.toContain(TRUSTED_IP);
    expect(serialized).not.toContain(USER_AGENT);
    expect(serialized).not.toContain("tid-8ab31f");
    expect(serialized).not.toContain("sid-4d99c2");

    const committed = await commit({ ...BASE_SPEC, seq: 2 });
    expect(JSON.stringify(committed)).not.toContain(ORIGINAL_SECRET);
    expect(JSON.stringify(committed)).not.toContain(VISITOR_ID);
  });

  it("11. commit eligibility is explicit and fail-closed", () => {
    expect(isBehaviorSimilarityCommitEligible("ALLOW")).toBe(true);
    expect(isBehaviorSimilarityCommitEligible("RATE_LIMIT")).toBe(true);
    expect(isBehaviorSimilarityCommitEligible("CHALLENGE")).toBe(false);
    expect(isBehaviorSimilarityCommitEligible("BLOCK")).toBe(false);
    expect(isBehaviorSimilarityCommitEligible("UNKNOWN")).toBe(false);
    expect(isBehaviorSimilarityCommitEligible(undefined)).toBe(false);
    expect(BEHAVIOR_EVENT_LIMITS.maxEventsPerBatch).toBe(100);
  });
});
