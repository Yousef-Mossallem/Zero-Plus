/**
 * Real Redis integration tests for the behavior aggregator.
 *
 * These tests run against the ACTUAL Redis instance configured in .env.
 * They use a unique test namespace (timestamped server ID) and clean up
 * ALL test keys after each test.
 *
 * Requirements: Redis must be running at the URL in .env.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";

import { config } from "../../src/config.js";
import { getRedis } from "../../src/services/redis.client.js";
import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorEventType,
} from "../../src/behavior/contract.js";
import {
  aggregateBehaviorBatch,
  finalizeIdleBehaviorSessions,
  claimBehaviorAggregationBatch,
  acknowledgeBehaviorAggregationBatch,
  BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS,
  type BehaviorAggregationRedis,
} from "../../src/behavior/aggregator.js";
import type { BehaviorSettings } from "../../src/behavior/settings.js";

// ======================================================
// Constants & Helpers
// ======================================================

const TEST_TIMESTAMP = Date.now();
const TEST_SERVER_ID = `verify-srv-${TEST_TIMESTAMP}`;
const OTHER_SERVER_ID = `verify-srv-other-${TEST_TIMESTAMP}`;
const TRACKING_ID = "tid-verify-01";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0); // June 15, 2026 noon UTC

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function ev(
  type: BehaviorEventType,
  timestamp: string,
  data: BehaviorClientEvent["data"],
): BehaviorClientEvent {
  return { type, timestamp, data };
}

function createTestBatch(
  opts: {
    seq?: number;
    pagePaths?: string[];
    dwellMs?: number;
    scrollDepth?: number;
    clicks?: Array<{ path: string; label: string; rageClick?: boolean }>;
    transitions?: Array<{ from: string; to: string }>;
    baseTimeMs?: number;
  } = {},
): BehaviorClientBatchPayload {
  const baseTimeMs = opts.baseTimeMs ?? NOW - 60_000;
  const events: BehaviorClientEvent[] = [];
  let t = 0;

  const paths = opts.pagePaths ?? ["/page-a", "/page-b", "/page-c"];
  for (const p of paths) {
    events.push(ev("page_view", iso(baseTimeMs + t), { path: p }));
    t += 3_000;
  }

  if (opts.transitions) {
    for (const tr of opts.transitions) {
      events.push(
        ev("transition", iso(baseTimeMs + t), {
          path: tr.to,
          referrerPath: tr.from,
        }),
      );
      t += 1_000;
    }
  }

  if (opts.clicks) {
    for (const c of opts.clicks) {
      events.push(
        ev("click", iso(baseTimeMs + t), {
          path: c.path,
          elementLabel: c.label,
          rageClick: c.rageClick ?? false,
        }),
      );
      t += 500;
    }
  }

  // Add scroll/heartbeat data
  for (const p of paths) {
    events.push(
      ev("scroll", iso(baseTimeMs + t), {
        path: p,
        scrollDepth: opts.scrollDepth ?? 50,
      }),
    );
    t += 200;
  }

  for (const p of paths) {
    events.push(
      ev("session_heartbeat", iso(baseTimeMs + t), {
        path: p,
        dwellMs: opts.dwellMs ?? 5_000,
        scrollDepth: opts.scrollDepth ?? 50,
      }),
    );
    t += 1_000;
  }

  return {
    version: BEHAVIOR_PROTOCOL_VERSION,
    trackingId: TRACKING_ID,
    sessionId: `sid-verify-${TEST_TIMESTAMP}`,
    seq: opts.seq ?? 1,
    modality: "mouse",
    sentAt: iso(baseTimeMs + t + 1_000),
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

// ======================================================
// Redis Setup
// ======================================================

let redis: BehaviorAggregationRedis;
const testKeys = new Set<string>();

/** Collect all keys matching a pattern using SCAN */
async function getRedisKeys(pattern: string): Promise<string[]> {
  const r = getRedis();
  const keys: string[] = [];
  const stream = r.scanStream({ match: pattern, count: 200 });
  for await (const batch of stream) {
    keys.push(...(batch as string[]));
  }
  return keys;
}

/** Clean up all keys matching the test server's namespace */
async function cleanupTestKeys(): Promise<void> {
  const r = getRedis();
  // The aggregator derives keys from serverDigest, so we find them by scanning
  // for our unique server ID pattern in the analytics keys.
  // Since the server ID is digested, we use the test prefix approach:
  // all keys created by our test share the same base prefix pattern.
  const prefix = config.redis.keyPrefix;
  const patterns = [`${prefix}behavior:*`];

  for (const pattern of patterns) {
    const keys = await getRedisKeys(pattern);
    // Filter to only our test keys by checking if the key is related to our test server IDs
    // Since we use unique server IDs, the digests will be unique.
    // We track all keys we created via the test.
    if (keys.length > 0) {
      // Only delete keys that contain our test server digest patterns
      for (const key of keys) {
        if (testKeys.has(key)) {
          await r.del(key);
          testKeys.delete(key);
        }
      }
    }
  }

  // Also clean any remaining test keys by scanning for our test timestamp
  const allKeys = await getRedisKeys(`${prefix}behavior:*verify*`);
  for (const key of allKeys) {
    await r.del(key);
  }

  // Clean keys created by the aggregator (which uses digested server IDs)
  // We need to find them through the known key patterns
  const serverDigest = digestForTest(TEST_SERVER_ID);
  const otherServerDigest = digestForTest(OTHER_SERVER_ID);
  const base = `${prefix}behavior:${serverDigest}:analytics`;
  const otherBase = `${prefix}behavior:${otherServerDigest}:analytics`;

  for (const b of [base, otherBase]) {
    const keysToDelete = await getRedisKeys(`${b}*`);
    for (const key of keysToDelete) {
      await r.del(key);
    }
  }
}

function digestForTest(serverId: string): string {
  const secret = config.clearance.secret;
  return createHmac("sha256", secret)
    .update(`behavior-analytics-server\0${serverId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

// ======================================================
// Setup / Teardown
// ======================================================

beforeAll(async () => {
  redis = getRedis() as unknown as BehaviorAggregationRedis;
  // Verify Redis is connected
  await (getRedis() as any).ping();
  // Clean any leftover test keys from previous runs
  await cleanupTestKeys();
});

afterAll(async () => {
  await cleanupTestKeys();
});

// ======================================================
// Helper: aggregate and track
// ======================================================

async function aggregateAndTrack(
  serverId: string,
  visitorId: string,
  batch: BehaviorClientBatchPayload,
  options: { now?: number; similarityCommittedVisits?: number } = {},
) {
  const result = await aggregateBehaviorBatch(
    {
      serverId,
      visitorId,
      batch,
      settings: ENABLED_SETTINGS,
      decision: "ALLOW",
      behaviorScore: 0.1,
      decisiveExclusion: false,
      simulation: false,
      similarityCommittedVisits: options.similarityCommittedVisits ?? null,
    },
    { now: options.now ?? NOW },
  );
  return result;
}

// ======================================================
// Tests
// ======================================================

describe("Aggregator - Real Redis Integration", () => {
  // --------------------------------------------------
  // 1. Valid event aggregation
  // --------------------------------------------------
  it("1. aggregates a valid batch and verifies Redis state", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1 });
    const result = await aggregateAndTrack(TEST_SERVER_ID, "visitor-v1", batch);

    expect(result.status).toBe("aggregated");
    expect(result.aggregated).toBe(true);

    // Verify Redis has the expected keys
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;

    // Check pending ZSET has the day
    const pendingMembers = await (getRedis() as any).zrangebyscore(
      `${base}:pending`,
      "-inf",
      "+inf",
    );
    expect(pendingMembers.length).toBeGreaterThanOrEqual(1);

    // Check active hash has page view count
    const day = new Date(NOW - 60_000).toISOString().slice(0, 10);
    const activeKey = `${base}:day:${day}:active`;
    const activeData = await (getRedis() as any).hgetall(activeKey);
    expect(Number(activeData["d:pageViewCount"])).toBeGreaterThanOrEqual(3);

    // Check HLL has the visitor
    const visitorsKey = `${base}:day:${day}:visitors`;
    const pfCount = await (getRedis() as any).pfcount(visitorsKey);
    expect(pfCount).toBeGreaterThanOrEqual(1);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 2. Duplicate batch idempotency
  // --------------------------------------------------
  it("2. returns duplicate for the same batch submitted twice", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 10 });
    const visitorId = "visitor-dup";

    const first = await aggregateAndTrack(TEST_SERVER_ID, visitorId, batch);
    expect(first.status).toBe("aggregated");

    const second = await aggregateAndTrack(TEST_SERVER_ID, visitorId, batch);
    expect(second.status).toBe("duplicate");
    expect(second.aggregated).toBe(false);

    // Verify counters were NOT doubled
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const day = new Date(NOW - 60_000).toISOString().slice(0, 10);
    const activeKey = `${base}:day:${day}:active`;
    const activeData = await (getRedis() as any).hgetall(activeKey);
    // pageViewCount should be from one batch only (3 pages)
    expect(Number(activeData["d:pageViewCount"])).toBe(3);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 3. Concurrent aggregation (10 concurrent calls)
  // --------------------------------------------------
  it("3. handles 10 concurrent aggregate calls without data loss", async () => {
    await cleanupTestKeys();
    const promises: Promise<any>[] = [];
    for (let i = 0; i < 10; i++) {
      const batch = createTestBatch({
        seq: 100 + i,
        pagePaths: [`/concurrent/page-${i}`],
        baseTimeMs: NOW - 30_000 + i * 1_000,
      });
      promises.push(
        aggregateAndTrack(TEST_SERVER_ID, `visitor-conc-${i}`, batch),
      );
    }

    const results = await Promise.all(promises);
    const aggregated = results.filter((r) => r.status === "aggregated");
    expect(aggregated.length).toBe(10);

    // Verify all 10 visitors are in the HLL
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const day = new Date(NOW - 30_000).toISOString().slice(0, 10);
    const visitorsKey = `${base}:day:${day}:visitors`;
    const pfCount = await (getRedis() as any).pfcount(visitorsKey);
    expect(pfCount).toBe(10);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 4. Path cardinality limit
  // --------------------------------------------------
  it("4. creates /other bucket when path limit is exceeded", async () => {
    await cleanupTestKeys();
    // Create 250 distinct paths (limit is 200) across multiple batches
    const allPaths: string[] = [];
    for (let i = 0; i < 250; i++) {
      allPaths.push(`/cardinality-test/path-${i}`);
    }

    // Send in batches of 30 paths each (30 paths * 3 events = 90 events < 100 limit)
    const batchSize = 30;
    let seq = 1;
    for (let i = 0; i < allPaths.length; i += batchSize) {
      const batchPaths = allPaths.slice(i, i + batchSize);
      const batch = createTestBatch({
        seq: seq++,
        pagePaths: batchPaths,
        baseTimeMs: NOW - 10_000,
      });
      const result = await aggregateAndTrack(
        TEST_SERVER_ID,
        "visitor-card",
        batch,
      );
      expect(result.status).toBe("aggregated");
    }

    // Verify path registry has capped at the limit + /other
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const day = new Date(NOW - 10_000).toISOString().slice(0, 10);
    const pathsKey = `${base}:day:${day}:paths`;
    const pathsData = await (getRedis() as any).hgetall(pathsKey);
    const pathCount = Object.keys(pathsData).length;
    // Should be at most 200 + 1 (the /other entry is always pre-set)
    expect(pathCount).toBeLessThanOrEqual(201);
    expect(pathCount).toBeGreaterThan(0);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 5. UTC daily boundaries
  // --------------------------------------------------
  it("5. separates events across midnight UTC into different days", async () => {
    await cleanupTestKeys();
    // Event just before midnight UTC
    const beforeMidnight = Date.UTC(2026, 5, 15, 23, 59, 0);
    // Event just after midnight UTC
    const afterMidnight = Date.UTC(2026, 5, 16, 0, 1, 0);

    const batch1 = createTestBatch({
      seq: 1,
      pagePaths: ["/late-night"],
      baseTimeMs: beforeMidnight,
    });
    const batch2 = createTestBatch({
      seq: 2,
      pagePaths: ["/early-morning"],
      baseTimeMs: afterMidnight,
    });

    const r1 = await aggregateAndTrack(TEST_SERVER_ID, "visitor-utc", batch1, {
      now: beforeMidnight,
    });
    expect(r1.status).toBe("aggregated");

    const r2 = await aggregateAndTrack(TEST_SERVER_ID, "visitor-utc", batch2, {
      now: afterMidnight,
    });
    expect(r2.status).toBe("aggregated");

    // Verify two separate days exist in pending
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const pendingMembers = await (getRedis() as any).zrangebyscore(
      `${base}:pending`,
      "-inf",
      "+inf",
    );
    expect(pendingMembers).toContain("2026-06-15");
    expect(pendingMembers).toContain("2026-06-16");

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 6. Session expiration
  // --------------------------------------------------
  it("6. creates a session that can be detected as idle", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/session-test"] });
    const result = await aggregateAndTrack(
      TEST_SERVER_ID,
      "visitor-session",
      batch,
    );
    expect(result.status).toBe("aggregated");

    // Verify session key exists
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const sessionsKey = `${base}:sessions`;
    const members = await (getRedis() as any).zrangebyscore(
      sessionsKey,
      "-inf",
      "+inf",
    );
    expect(members.length).toBeGreaterThanOrEqual(1);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 7. Stale-session finalization
  // --------------------------------------------------
  it("7. finalizes idle sessions via finalizeIdleBehaviorSessions", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/idle-test"] });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-idle", batch);

    // Finalize after timeout
    const laterNow = NOW + BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS + 60_000;
    const result = await finalizeIdleBehaviorSessions({
      serverId: TEST_SERVER_ID,
      now: laterNow,
    });

    expect(result.status).toBe("completed");
    expect(result.examined).toBeGreaterThanOrEqual(1);
    expect(result.finalized).toBe(1);

    // After finalization, the session should be gone
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const sessionsKey = `${base}:sessions`;
    const members = await (getRedis() as any).zrangebyscore(
      sessionsKey,
      "-inf",
      "+inf",
    );
    expect(members.length).toBe(0);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 8. Exactly-once finalization
  // --------------------------------------------------
  it("8. finalizes the same session only once", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/once-test"] });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-once", batch);

    const laterNow = NOW + BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS + 60_000;

    const first = await finalizeIdleBehaviorSessions({
      serverId: TEST_SERVER_ID,
      now: laterNow,
    });
    expect(first.finalized).toBe(1);

    const second = await finalizeIdleBehaviorSessions({
      serverId: TEST_SERVER_ID,
      now: laterNow,
    });
    // Second call should find no idle sessions
    expect(second.finalized).toBe(0);
    expect(second.examined).toBe(0);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 9. Batch claiming
  // --------------------------------------------------
  it("9. claims a batch and creates manifest/snapshot", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/claim-test"] });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-claim", batch);

    const claimResult = await claimBehaviorAggregationBatch({
      serverId: TEST_SERVER_ID,
      trackingId: TRACKING_ID,
    });

    expect(claimResult.status).toBe("claimed");
    if (claimResult.status === "claimed") {
      expect(claimResult.batch.trackingId).toBe(TRACKING_ID);
      expect(claimResult.batch.day).toBeDefined();
      expect(claimResult.batch.payload).toBeDefined();

      // Verify manifest exists in Redis
      const serverDigest = digestForTest(TEST_SERVER_ID);
      const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
      const manifestKey = `${base}:batch:${claimResult.batch.batchId}:manifest`;
      const manifest = await (getRedis() as any).hgetall(manifestKey);
      expect(manifest.trackingId).toBe(TRACKING_ID);
      expect(manifest.day).toBe(claimResult.batch.day);

      // Verify snapshot exists
      const snapshotKey = `${base}:batch:${claimResult.batch.batchId}:snapshot`;
      const snapshotExists = await (getRedis() as any).exists(snapshotKey);
      expect(snapshotExists).toBe(1);
    }

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 10. Batch acknowledgment
  // --------------------------------------------------
  it("10. acknowledges a claimed batch and cleans up", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/ack-test"] });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-ack", batch);

    const claimResult = await claimBehaviorAggregationBatch({
      serverId: TEST_SERVER_ID,
      trackingId: TRACKING_ID,
    });
    expect(claimResult.status).toBe("claimed");

    if (claimResult.status === "claimed") {
      const ackResult = await acknowledgeBehaviorAggregationBatch({
        serverId: TEST_SERVER_ID,
        batchId: claimResult.batch.batchId,
      });
      expect(ackResult.status).toBe("acknowledged");

      // Verify manifest is gone
      const serverDigest = digestForTest(TEST_SERVER_ID);
      const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
      const manifestKey = `${base}:batch:${claimResult.batch.batchId}:manifest`;
      const manifestExists = await (getRedis() as any).exists(manifestKey);
      expect(manifestExists).toBe(0);

      // Verify inflight ZSET no longer contains the batch
      const inflightMembers = await (getRedis() as any).zrange(
        `${base}:inflight`,
        0,
        -1,
      );
      expect(inflightMembers).not.toContain(claimResult.batch.batchId);
    }

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 11. Interrupted claim recovery
  // --------------------------------------------------
  it("11. keeps batch recoverable after claim without ack", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/interrupt-test"] });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-intr", batch);

    const claimResult = await claimBehaviorAggregationBatch({
      serverId: TEST_SERVER_ID,
      trackingId: TRACKING_ID,
    });
    expect(claimResult.status).toBe("claimed");

    if (claimResult.status === "claimed") {
      // Don't acknowledge - simulate interruption
      // The batch should still be retrievable
      const serverDigest = digestForTest(TEST_SERVER_ID);
      const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
      const manifestKey = `${base}:batch:${claimResult.batch.batchId}:manifest`;
      const manifestExists = await (getRedis() as any).exists(manifestKey);
      expect(manifestExists).toBe(1);

      // The batch should appear in the inflight list
      const inflightMembers = await (getRedis() as any).zrange(
        `${base}:inflight`,
        0,
        -1,
      );
      expect(inflightMembers).toContain(claimResult.batch.batchId);
    }

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 12. No lost increments during in-flight
  // --------------------------------------------------
  it("12. preserves new events after claim while batch is in-flight", async () => {
    await cleanupTestKeys();
    // First batch
    const batch1 = createTestBatch({
      seq: 1,
      pagePaths: ["/inflight-a"],
      baseTimeMs: NOW - 60_000,
    });
    await aggregateAndTrack(TEST_SERVER_ID, "visitor-inflight", batch1);

    // Claim the first batch
    const claimResult = await claimBehaviorAggregationBatch({
      serverId: TEST_SERVER_ID,
      trackingId: TRACKING_ID,
    });
    expect(claimResult.status).toBe("claimed");

    // Send new events after claim
    const batch2 = createTestBatch({
      seq: 2,
      pagePaths: ["/inflight-b"],
      baseTimeMs: NOW - 30_000,
    });
    const r2 = await aggregateAndTrack(
      TEST_SERVER_ID,
      "visitor-inflight",
      batch2,
    );
    expect(r2.status).toBe("aggregated");

    // Verify new events were aggregated (active hash has new data)
    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const day = new Date(NOW - 30_000).toISOString().slice(0, 10);
    const activeKey = `${base}:day:${day}:active`;
    const activeData = await (getRedis() as any).hgetall(activeKey);
    // The new batch should have added page views
    expect(Number(activeData["d:pageViewCount"])).toBeGreaterThanOrEqual(1);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 13. HyperLogLog unique visitors
  // --------------------------------------------------
  it("13. tracks 5 unique visitors via HyperLogLog", async () => {
    await cleanupTestKeys();
    for (let i = 0; i < 5; i++) {
      const batch = createTestBatch({
        seq: 1,
        pagePaths: ["/hll-test"],
        baseTimeMs: NOW - 50_000 + i * 1_000,
      });
      const result = await aggregateAndTrack(
        TEST_SERVER_ID,
        `visitor-hll-${i}`,
        batch,
      );
      expect(result.status).toBe("aggregated");
    }

    const serverDigest = digestForTest(TEST_SERVER_ID);
    const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
    const day = new Date(NOW - 50_000).toISOString().slice(0, 10);
    const visitorsKey = `${base}:day:${day}:visitors`;
    const pfCount = await (getRedis() as any).pfcount(visitorsKey);
    expect(pfCount).toBe(5);

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 14. Unique visitor delta correctness
  // --------------------------------------------------
  it("14. reports correct uniqueDelta in claimed batch manifest", async () => {
    await cleanupTestKeys();
    // Add 3 visitors
    for (let i = 0; i < 3; i++) {
      const batch = createTestBatch({
        seq: 1,
        pagePaths: ["/delta-test"],
        baseTimeMs: NOW - 40_000 + i * 1_000,
      });
      await aggregateAndTrack(TEST_SERVER_ID, `visitor-delta-${i}`, batch);
    }

    // Claim the batch
    const claimResult = await claimBehaviorAggregationBatch({
      serverId: TEST_SERVER_ID,
      trackingId: TRACKING_ID,
    });
    expect(claimResult.status).toBe("claimed");

    if (claimResult.status === "claimed") {
      // uniqueDelta should be 3 (first claim, baseline was 0)
      const serverDigest = digestForTest(TEST_SERVER_ID);
      const base = `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`;
      const manifestKey = `${base}:batch:${claimResult.batch.batchId}:manifest`;
      const manifest = await (getRedis() as any).hgetall(manifestKey);
      expect(Number(manifest.uniqueDelta)).toBe(3);
    }

    await cleanupTestKeys();
  });

  // --------------------------------------------------
  // 15. Server/tenant isolation
  // --------------------------------------------------
  it("15. isolates data between different servers", async () => {
    await cleanupTestKeys();
    const batch = createTestBatch({ seq: 1, pagePaths: ["/isolation"] });

    const r1 = await aggregateAndTrack(TEST_SERVER_ID, "visitor-iso", batch);
    expect(r1.status).toBe("aggregated");

    const r2 = await aggregateAndTrack(OTHER_SERVER_ID, "visitor-iso", batch);
    expect(r2.status).toBe("aggregated");

    // Verify separate key namespaces
    const digest1 = digestForTest(TEST_SERVER_ID);
    const digest2 = digestForTest(OTHER_SERVER_ID);
    expect(digest1).not.toBe(digest2);

    const base1 = `${config.redis.keyPrefix}behavior:${digest1}:analytics`;
    const base2 = `${config.redis.keyPrefix}behavior:${digest2}:analytics`;

    // Both should have pending keys
    const pending1 = await (getRedis() as any).zrangebyscore(
      `${base1}:pending`,
      "-inf",
      "+inf",
    );
    const pending2 = await (getRedis() as any).zrangebyscore(
      `${base2}:pending`,
      "-inf",
      "+inf",
    );
    expect(pending1.length).toBeGreaterThanOrEqual(1);
    expect(pending2.length).toBeGreaterThanOrEqual(1);

    // The active keys should be different
    const day = new Date(NOW - 60_000).toISOString().slice(0, 10);
    const active1 = await (getRedis() as any).hgetall(
      `${base1}:day:${day}:active`,
    );
    const active2 = await (getRedis() as any).hgetall(
      `${base2}:day:${day}:active`,
    );
    expect(Object.keys(active1).length).toBeGreaterThan(0);
    expect(Object.keys(active2).length).toBeGreaterThan(0);

    await cleanupTestKeys();
  });
});
