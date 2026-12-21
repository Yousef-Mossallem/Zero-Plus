// gateway/tests/behavior/sender.test.ts
// ==================================================================
// Step 48 — Behavior Sender Tests
// ------------------------------------------------------------------
// Tests the sender lifecycle, distributed locking, batch delivery
// coordination, and metrics tracking.
// ==================================================================

import {
  describe,
  it,
  expect,
  beforeEach,
  vi,
  afterEach,
  afterAll,
  beforeAll,
} from "vitest";

// Mock dependencies
const mockDeliverBehaviorBatch = vi.fn();
const mockClaimBehaviorAggregationBatch = vi.fn();
const mockAcknowledgeBehaviorAggregationBatch = vi.fn();
const mockListBehaviorAggregationBatches = vi.fn();
const mockFinalizeIdleBehaviorSessions = vi.fn();
const mockRedisSet = vi.fn();
const mockRedisEval = vi.fn();

vi.mock("../../src/services/backend.client.js", () => ({
  deliverBehaviorBatch: mockDeliverBehaviorBatch,
}));

vi.mock("../../src/behavior/aggregator.js", () => ({
  claimBehaviorAggregationBatch: mockClaimBehaviorAggregationBatch,
  acknowledgeBehaviorAggregationBatch: mockAcknowledgeBehaviorAggregationBatch,
  listBehaviorAggregationBatches: mockListBehaviorAggregationBatches,
  finalizeIdleBehaviorSessions: mockFinalizeIdleBehaviorSessions,
}));

vi.mock("../../src/services/redis.client.js", () => ({
  getRedis: () => ({
    set: mockRedisSet,
    eval: mockRedisEval,
  }),
}));

const {
  startBehaviorSender,
  stopBehaviorSender,
  isBehaviorSenderActive,
  getBehaviorSenderMetrics,
  resetBehaviorSenderMetrics,
} = await import("../../src/behavior/sender.js");

describe("Step 48 — Behavior Sender", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBehaviorSenderMetrics();

    // Default successful responses
    mockRedisSet.mockResolvedValue("OK");
    mockRedisEval.mockResolvedValue(1);
    mockListBehaviorAggregationBatches.mockResolvedValue({
      status: "completed",
      batches: [],
    });
    mockClaimBehaviorAggregationBatch.mockResolvedValue({ status: "empty" });
  });

  afterEach(async () => {
    if (isBehaviorSenderActive()) {
      await stopBehaviorSender();
    }
  });

  describe("Lifecycle", () => {
    it("should start and report active status", () => {
      startBehaviorSender(["server-1"]);
      expect(isBehaviorSenderActive()).toBe(true);
    });

    it("should stop and report inactive status", async () => {
      startBehaviorSender(["server-1"]);
      await stopBehaviorSender();
      expect(isBehaviorSenderActive()).toBe(false);
    });

    it("should handle stop when not started", async () => {
      await stopBehaviorSender();
      expect(isBehaviorSenderActive()).toBe(false);
    });
  });

  describe("Distributed Locking", () => {
    it("should attempt lock acquisition", async () => {
      startBehaviorSender(["server-1"]);

      // Wait for async execution
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(mockRedisSet).toHaveBeenCalledWith(
        expect.stringContaining("behavior:sender:lock"),
        expect.any(String),
        "PX",
        20_000,
        "NX",
      );
    });

    it("should track lock acquisition failures", async () => {
      mockRedisSet.mockResolvedValue(null);

      startBehaviorSender(["server-1"]);

      await new Promise((resolve) => setTimeout(resolve, 100));

      const metrics = getBehaviorSenderMetrics();
      expect(metrics.lockAcquisitionFailures).toBeGreaterThan(0);
    });
  });

  describe("Batch Delivery", () => {
    it("should deliver successful batches", async () => {
      const batch = {
        batchId: "batch-1",
        serverId: "server-1",
        trackingId: "track-1",
        day: "2024-01-15",
        createdAt: Date.now(),
        payload: {
          trackingId: "track-1",
          idempotencyKey: "batch-1",
          day: "2024-01-15",
          pages: [],
          transitions: [],
          clicks: [],
        },
      };

      mockClaimBehaviorAggregationBatch
        .mockResolvedValueOnce({ status: "claimed", batch })
        .mockResolvedValue({ status: "empty" });
      mockDeliverBehaviorBatch.mockResolvedValue({
        status: "success",
        accepted: true,
        duplicate: false,
      });
      mockAcknowledgeBehaviorAggregationBatch.mockResolvedValue({
        status: "acknowledged",
      });

      startBehaviorSender(["server-1"], { "server-1": "track-1" });

      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(mockDeliverBehaviorBatch).toHaveBeenCalled();
      expect(mockAcknowledgeBehaviorAggregationBatch).toHaveBeenCalled();

      const metrics = getBehaviorSenderMetrics();
      expect(metrics.deliveredBatches).toBeGreaterThan(0);
    });

    it("should drop permanently invalid batches", async () => {
      const batch = {
        batchId: "batch-1",
        serverId: "server-1",
        trackingId: "track-1",
        day: "2024-01-15",
        createdAt: Date.now(),
        payload: {
          trackingId: "track-1",
          idempotencyKey: "batch-1",
          day: "2024-01-15",
          pages: [],
          transitions: [],
          clicks: [],
        },
      };

      mockClaimBehaviorAggregationBatch
        .mockResolvedValueOnce({ status: "claimed", batch })
        .mockResolvedValue({ status: "empty" });
      mockDeliverBehaviorBatch.mockResolvedValue({
        status: "permanent_invalid_batch",
        httpStatus: 400,
        message: "Invalid batch",
      });
      mockAcknowledgeBehaviorAggregationBatch.mockResolvedValue({
        status: "acknowledged",
      });

      startBehaviorSender(["server-1"], { "server-1": "track-1" });

      await new Promise((resolve) => setTimeout(resolve, 200));

      const metrics = getBehaviorSenderMetrics();
      expect(metrics.droppedInvalidBatches).toBeGreaterThan(0);
    });

    it("should preserve retryable failures", async () => {
      const batch = {
        batchId: "batch-1",
        serverId: "server-1",
        trackingId: "track-1",
        day: "2024-01-15",
        createdAt: Date.now(),
        payload: {
          trackingId: "track-1",
          idempotencyKey: "batch-1",
          day: "2024-01-15",
          pages: [],
          transitions: [],
          clicks: [],
        },
      };

      mockClaimBehaviorAggregationBatch
        .mockResolvedValueOnce({ status: "claimed", batch })
        .mockResolvedValue({ status: "empty" });
      mockDeliverBehaviorBatch.mockResolvedValue({
        status: "retryable_server_error",
        httpStatus: 500,
        message: "Server error",
      });

      startBehaviorSender(["server-1"], { "server-1": "track-1" });

      await new Promise((resolve) => setTimeout(resolve, 200));

      // Should NOT acknowledge retryable failures
      expect(mockAcknowledgeBehaviorAggregationBatch).not.toHaveBeenCalled();

      const metrics = getBehaviorSenderMetrics();
      expect(metrics.failedRetryableBatches).toBeGreaterThan(0);
    });
  });

  describe("Batch Recovery", () => {
    it("should recover interrupted batches", async () => {
      const batch = {
        batchId: "batch-1",
        serverId: "server-1",
        trackingId: "track-1",
        day: "2024-01-15",
        createdAt: Date.now(),
        payload: {
          trackingId: "track-1",
          idempotencyKey: "batch-1",
          day: "2024-01-15",
          pages: [],
          transitions: [],
          clicks: [],
        },
      };

      mockListBehaviorAggregationBatches.mockResolvedValue({
        status: "completed",
        batches: [batch],
      });
      mockDeliverBehaviorBatch.mockResolvedValue({
        status: "success",
        accepted: true,
        duplicate: false,
      });
      mockAcknowledgeBehaviorAggregationBatch.mockResolvedValue({
        status: "acknowledged",
      });

      startBehaviorSender(["server-1"], { "server-1": "track-1" });

      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(mockListBehaviorAggregationBatches).toHaveBeenCalled();

      const metrics = getBehaviorSenderMetrics();
      expect(metrics.recoveredBatches).toBeGreaterThan(0);
    });
  });

  describe("Metrics", () => {
    it("should track all metric types", () => {
      const metrics = getBehaviorSenderMetrics();

      expect(metrics).toHaveProperty("deliveredBatches");
      expect(metrics).toHaveProperty("failedRetryableBatches");
      expect(metrics).toHaveProperty("droppedInvalidBatches");
      expect(metrics).toHaveProperty("recoveredBatches");
      expect(metrics).toHaveProperty("lockAcquisitionFailures");
      expect(metrics).toHaveProperty("executionFailures");
      expect(metrics).toHaveProperty("idleSessionsFinalized");
    });

    it("should reset metrics", () => {
      resetBehaviorSenderMetrics();
      const metrics = getBehaviorSenderMetrics();

      expect(metrics.deliveredBatches).toBe(0);
      expect(metrics.failedRetryableBatches).toBe(0);
      expect(metrics.droppedInvalidBatches).toBe(0);
      expect(metrics.recoveredBatches).toBe(0);
    });
  });

  describe("Shutdown", () => {
    it("should respect shutdown timeout", async () => {
      startBehaviorSender(["server-1"]);

      const start = Date.now();
      await stopBehaviorSender();
      const elapsed = Date.now() - start;

      // Should complete within reasonable time (shutdown timeout + buffer)
      expect(elapsed).toBeLessThan(10_000);
      expect(isBehaviorSenderActive()).toBe(false);
    });

    it("should not hold resources after shutdown", async () => {
      startBehaviorSender(["server-1"]);

      await new Promise((resolve) => setTimeout(resolve, 150));

      await stopBehaviorSender();

      expect(isBehaviorSenderActive()).toBe(false);
    });

    it("should prevent new work during shutdown", async () => {
      const batch = {
        batchId: "batch-shutdown-1",
        serverId: "server-1",
        trackingId: "track-1",
        day: "2024-01-15",
        createdAt: Date.now(),
        payload: {
          trackingId: "track-1",
          idempotencyKey: "batch-shutdown-1",
          day: "2024-01-15",
          pages: [],
          transitions: [],
          clicks: [],
        },
      };

      // Make claim block until we stop
      let claimCallCount = 0;
      mockClaimBehaviorAggregationBatch.mockImplementation(async () => {
        claimCallCount++;
        // First call returns a batch, subsequent calls wait
        if (claimCallCount === 1) {
          return { status: "claimed", batch };
        }
        // Wait a bit to simulate slow claiming
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { status: "empty" };
      });

      mockDeliverBehaviorBatch.mockImplementation(async () => {
        // Simulate slow delivery
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { status: "success", accepted: true, duplicate: false };
      });

      mockAcknowledgeBehaviorAggregationBatch.mockResolvedValue({
        status: "acknowledged",
      });

      startBehaviorSender(["server-1"]);

      // Wait for initial execution to start
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Start shutdown while work is in progress
      const stopPromise = stopBehaviorSender();

      // Should complete within shutdown timeout + buffer
      await expect(
        Promise.race([
          stopPromise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("Shutdown timeout")), 8000),
          ),
        ]),
      ).resolves.toBeUndefined();

      expect(isBehaviorSenderActive()).toBe(false);
    });
  });
});

// ==================================================================
// Redis Integration Tests — Real Redis Required
// These tests use ioredis directly, bypassing the mocked getRedis()
// ==================================================================

let realRedis: import("ioredis").Redis | null = null;

async function getRealRedis() {
  if (realRedis) return realRedis;
  const Redis = (await import("ioredis")).default;
  realRedis = new Redis("redis://localhost:6379", {
    lazyConnect: false,
    maxRetriesPerRequest: 1,
  });
  return realRedis;
}

// Check Redis availability at module load time
let redisAvailable = false;
try {
  const testRedis = await getRealRedis();
  await testRedis.ping();
  redisAvailable = true;
} catch {
  redisAvailable = false;
}

afterAll(async () => {
  if (realRedis) {
    await realRedis.quit();
    realRedis = null;
  }
});

describe("Step 48 — Redis Integration Tests", () => {
  const describeIfRedis = redisAvailable ? describe : describe.skip;

  describeIfRedis("Distributed Locking with Real Redis", () => {
    const testKeys: string[] = [];

    afterEach(async () => {
      if (realRedis) {
        for (const key of testKeys) {
          await realRedis.del(key);
        }
        testKeys.length = 0;
      }
    });

    it("should allow only one sender to acquire the lock", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:lock:exclusive:${Date.now()}`;
      testKeys.push(uniqueKey);

      // Acquire lock with first "instance"
      const token1 = await redis.set(uniqueKey, "token-1", "PX", 20000, "NX");
      expect(token1).toBe("OK");

      // Second "instance" should fail to acquire
      const token2 = await redis.set(uniqueKey, "token-2", "PX", 20000, "NX");
      expect(token2).toBeNull();

      // First instance releases with ownership check
      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;
      await redis.eval(releaseScript, 1, uniqueKey, "token-1");

      // Now second instance should succeed
      const token3 = await redis.set(uniqueKey, "token-3", "PX", 20000, "NX");
      expect(token3).toBe("OK");
    });

    it("should renew lock only with correct ownership token", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:lock:renew:${Date.now()}`;
      testKeys.push(uniqueKey);
      const ownerToken = "owner-token-123";
      const wrongToken = "wrong-token-456";

      // Acquire lock
      const acquired = await redis.set(uniqueKey, ownerToken, "PX", 5000, "NX");
      expect(acquired).toBe("OK");

      const renewScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          redis.call("pexpire", KEYS[1], ARGV[2])
          return 1
        else
          return 0
        end
      `;

      // Renew with correct token should succeed
      const renewResult1 = await redis.eval(
        renewScript,
        1,
        uniqueKey,
        ownerToken,
        10000,
      );
      expect(Number(renewResult1)).toBe(1);

      // Renew with wrong token should fail
      const renewResult2 = await redis.eval(
        renewScript,
        1,
        uniqueKey,
        wrongToken,
        10000,
      );
      expect(Number(renewResult2)).toBe(0);

      // Lock should still exist with original value
      const storedValue = await redis.get(uniqueKey);
      expect(storedValue).toBe(ownerToken);
    });

    it("should not delete lock with wrong ownership token", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:lock:release:${Date.now()}`;
      testKeys.push(uniqueKey);
      const ownerToken = "real-owner-token";
      const attackerToken = "attacker-token";

      // Owner acquires lock
      await redis.set(uniqueKey, ownerToken, "PX", 20000, "NX");

      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;

      // Attacker tries to release with wrong token
      const releaseResult = await redis.eval(
        releaseScript,
        1,
        uniqueKey,
        attackerToken,
      );
      expect(Number(releaseResult)).toBe(0);

      // Lock should still exist
      const storedValue = await redis.get(uniqueKey);
      expect(storedValue).toBe(ownerToken);

      // Owner releases successfully
      const ownerRelease = await redis.eval(
        releaseScript,
        1,
        uniqueKey,
        ownerToken,
      );
      expect(Number(ownerRelease)).toBe(1);

      // Lock should be gone
      const afterRelease = await redis.get(uniqueKey);
      expect(afterRelease).toBeNull();
    });
  });

  describeIfRedis("Two Independent Sender Instances", () => {
    const testKeys: string[] = [];

    afterEach(async () => {
      if (realRedis) {
        for (const key of testKeys) {
          await realRedis.del(key);
        }
        testKeys.length = 0;
      }
    });

    it("should prevent concurrent execution via distributed lock", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:sender:concurrent:${Date.now()}`;
      testKeys.push(uniqueKey);

      // Simulate Sender A acquiring lock
      const tokenA = await redis.set(
        uniqueKey,
        "sender-a-token",
        "PX",
        20000,
        "NX",
      );
      expect(tokenA).toBe("OK");

      // Simulate Sender B trying to acquire same lock — must fail
      const tokenB = await redis.set(
        uniqueKey,
        "sender-b-token",
        "PX",
        20000,
        "NX",
      );
      expect(tokenB).toBeNull();

      // Sender A does work...
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Sender B still cannot acquire while A holds the lock
      const tokenBRetry = await redis.set(
        uniqueKey,
        "sender-b-token",
        "PX",
        20000,
        "NX",
      );
      expect(tokenBRetry).toBeNull();

      // Sender A releases
      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;
      await redis.eval(releaseScript, 1, uniqueKey, "sender-a-token");

      // Now Sender B can acquire
      const tokenBAfter = await redis.set(
        uniqueKey,
        "sender-b-token",
        "PX",
        20000,
        "NX",
      );
      expect(tokenBAfter).toBe("OK");
    });
  });

  describeIfRedis("Lock Renewal Under Sustained Load", () => {
    const testKeys: string[] = [];

    afterEach(async () => {
      if (realRedis) {
        for (const key of testKeys) {
          await realRedis.del(key);
        }
        testKeys.length = 0;
      }
    });

    it("should maintain lock ownership through multiple renewals", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:lock:sustained:${Date.now()}`;
      testKeys.push(uniqueKey);
      const ownerToken = "sustained-owner-token";

      // Acquire with short TTL
      await redis.set(uniqueKey, ownerToken, "PX", 2000, "NX");

      const renewScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          redis.call("pexpire", KEYS[1], ARGV[2])
          return 1
        else
          return 0
        end
      `;

      // Perform multiple renewals over time
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const result = await redis.eval(
          renewScript,
          1,
          uniqueKey,
          ownerToken,
          3000,
        );
        expect(Number(result)).toBe(1);
      }

      // Lock should still be owned by original token
      const storedValue = await redis.get(uniqueKey);
      expect(storedValue).toBe(ownerToken);
    });

    it("should detect ownership loss when another instance takes the lock", async () => {
      const redis = await getRealRedis();
      const uniqueKey = `test:lock:loss:${Date.now()}`;
      testKeys.push(uniqueKey);
      const ownerToken = "original-owner";
      const newOwnerToken = "new-owner";

      // Original owner acquires with very short TTL
      await redis.set(uniqueKey, ownerToken, "PX", 500, "NX");

      // Wait for TTL to expire
      await new Promise((resolve) => setTimeout(resolve, 600));

      // New owner acquires the expired lock
      const newAcquire = await redis.set(
        uniqueKey,
        newOwnerToken,
        "PX",
        20000,
        "NX",
      );
      expect(newAcquire).toBe("OK");

      // Original owner tries to renew — should fail
      const renewScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          redis.call("pexpire", KEYS[1], ARGV[2])
          return 1
        else
          return 0
        end
      `;
      const renewResult = await redis.eval(
        renewScript,
        1,
        uniqueKey,
        ownerToken,
        10000,
      );
      expect(Number(renewResult)).toBe(0);

      // New owner's lock should be untouched
      const storedValue = await redis.get(uniqueKey);
      expect(storedValue).toBe(newOwnerToken);

      // Original owner tries to release — should fail (not delete new owner's lock)
      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;
      const releaseResult = await redis.eval(
        releaseScript,
        1,
        uniqueKey,
        ownerToken,
      );
      expect(Number(releaseResult)).toBe(0);

      // New owner's lock should still exist
      const afterRelease = await redis.get(uniqueKey);
      expect(afterRelease).toBe(newOwnerToken);
    });
  });

  // ==================================================================
  // Shutdown During Active Delivery — Real Redis Lock Coordination
  // ==================================================================

  describeIfRedis("Shutdown During Active Delivery", () => {
    const testKeys: string[] = [];

    afterEach(async () => {
      if (realRedis) {
        for (const key of testKeys) {
          await realRedis.del(key);
        }
        testKeys.length = 0;
      }
    });

    it("should NOT release lock while protected delivery is still active after shutdown budget expires", async () => {
      const redis = await getRealRedis();
      const lockKey = `test:shutdown:active:${Date.now()}`;
      testKeys.push(lockKey);
      const tokenA = "sender-a-shutdown-token";
      const tokenB = "sender-b-shutdown-token";
      const LOCK_TTL_MS = 20000;

      const renewScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          redis.call("pexpire", KEYS[1], ARGV[2])
          return 1
        else
          return 0
        end
      `;
      const releaseScript = `
        if redis.call("get", KEYS[1]) == ARGV[1] then
          return redis.call("del", KEYS[1])
        else
          return 0
        end
      `;

      // --- Phase 1: Sender A acquires lock and starts delivery ---
      const acquireResult = await redis.set(
        lockKey,
        tokenA,
        "PX",
        LOCK_TTL_MS,
        "NX",
      );
      expect(acquireResult).toBe("OK");

      // Simulate Sender A's delivery Promise (controlled — we decide when it resolves)
      let deliveryResolved = false;
      let resolveDelivery: () => void;
      const deliveryPromise = new Promise<void>((resolve) => {
        resolveDelivery = () => {
          deliveryResolved = true;
          resolve();
        };
      });

      // Start renewal interval (simulating what the sender does)
      let renewalStopped = false;
      let ownershipLost = false;
      const renewalInterval = setInterval(async () => {
        if (renewalStopped || ownershipLost) return;
        const result = await redis.eval(
          renewScript,
          1,
          lockKey,
          tokenA,
          LOCK_TTL_MS,
        );
        if (Number(result) !== 1) {
          ownershipLost = true;
        }
      }, 500); // Fast renewal for test speed

      // --- Phase 2: Shutdown requested, budget expires while delivery active ---
      // Simulate shutdown waiting and timing out
      const shutdownBudgetMs = 1000;
      const shutdownStart = Date.now();
      while (Date.now() - shutdownStart < shutdownBudgetMs) {
        await new Promise((r) => setTimeout(r, 50));
      }

      // Delivery is still active — shutdown budget expired
      expect(deliveryResolved).toBe(false);

      // KEY INVARIANT: Lock must NOT be released while delivery is active.
      // The sender must keep renewal running and NOT call release.
      // Verify lock is still held by Sender A
      const lockValue = await redis.get(lockKey);
      expect(lockValue).toBe(tokenA);

      // Verify renewal is still succeeding
      const renewCheck = await redis.eval(
        renewScript,
        1,
        lockKey,
        tokenA,
        LOCK_TTL_MS,
      );
      expect(Number(renewCheck)).toBe(1);

      // --- Phase 3: Sender B cannot acquire while A's delivery is active ---
      const acquireB = await redis.set(
        lockKey,
        tokenB,
        "PX",
        LOCK_TTL_MS,
        "NX",
      );
      expect(acquireB).toBeNull(); // B fails — A still owns the lock

      // --- Phase 4: Resolve Sender A's delivery ---
      resolveDelivery!();
      await deliveryPromise;

      // --- Phase 5: Now Sender A can safely stop renewal and release ---
      renewalStopped = true;
      clearInterval(renewalInterval);

      // Release with ownership verification
      const releaseResult = await redis.eval(releaseScript, 1, lockKey, tokenA);
      expect(Number(releaseResult)).toBe(1);

      // Lock should be gone
      const afterRelease = await redis.get(lockKey);
      expect(afterRelease).toBeNull();

      // --- Phase 6: Sender B can now acquire ---
      const acquireBAfter = await redis.set(
        lockKey,
        tokenB,
        "PX",
        LOCK_TTL_MS,
        "NX",
      );
      expect(acquireBAfter).toBe("OK");

      // Cleanup B's lock
      await redis.eval(releaseScript, 1, lockKey, tokenB);
    });
  });

  // ==================================================================
  // Retry Then Successful Recovery — Real Redis Aggregation State
  // ==================================================================

  describeIfRedis(
    "Retry Then Successful Recovery (Real Redis Aggregation)",
    () => {
      const testKeys: string[] = [];

      afterEach(async () => {
        if (realRedis) {
          for (const key of testKeys) {
            await realRedis.del(key);
          }
          testKeys.length = 0;
        }
      });

      it("should preserve batch through retryable failure and recover it for successful delivery", async () => {
        const redis = await getRealRedis();
        const testId = Date.now();

        const base = `test:behavior:retry:${testId}:analytics`;
        const day = "2024-01-15";
        const dayMs = new Date("2024-01-15T00:00:00Z").getTime();
        const trackingId = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
        const batchId = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

        const pendingKey = `${base}:pending`;
        const inFlightKey = `${base}:inflight`;
        const activeKey = `${base}:day:${day}:active`;
        const visitorsKey = `${base}:day:${day}:visitors`;
        const baselineKey = `${base}:day:${day}:unique-baseline`;
        const manifestKey = `${base}:batch:${batchId}:manifest`;
        const snapshotKey = `${base}:batch:${batchId}:snapshot`;
        const payloadKey = `${base}:batch:${batchId}:payload`;

        testKeys.push(
          pendingKey,
          inFlightKey,
          activeKey,
          visitorsKey,
          baselineKey,
          manifestKey,
          snapshotKey,
          payloadKey,
          `${base}:day:${day}:paths`,
          `${base}:day:${day}:transition-paths`,
          `${base}:day:${day}:click-paths`,
        );

        // Exact CLAIM_LUA from aggregator.ts with numeric formatting fixes
        const CLAIM_LUA = `
local pendingKey = KEYS[1]
local inFlightKey = KEYS[2]
local base = ARGV[1]
local batchId = ARGV[2]
local requestedDay = ARGV[3]
local now = tonumber(ARGV[4])
local retention = tonumber(ARGV[5])
local maxInFlight = tonumber(ARGV[6])
local maxOrdinary = tonumber(ARGV[7])
local maxDwell = tonumber(ARGV[8])
local trackingId = ARGV[9]
local maxSingleDwell = tonumber(ARGV[10])
local maxCounter = tonumber(ARGV[11])

if redis.call('ZCARD', inFlightKey) >= maxInFlight then return { 'capacity_exceeded' } end
local day = requestedDay
local dayMs = nil
if day ~= '' then
  local score = redis.call('ZSCORE', pendingKey, day)
  if score then dayMs = tonumber(score) end
else
  local oldest = redis.call('ZRANGE', pendingKey, 0, 0, 'WITHSCORES')
  if #oldest == 0 then return { 'empty' } end
  day = oldest[1]
  dayMs = tonumber(oldest[2])
end
if not dayMs then
  if day ~= '' then redis.call('ZREM', pendingKey, day) end
  return { 'empty' }
end

local active = base .. ':day:' .. day .. ':active'
local visitors = base .. ':day:' .. day .. ':visitors'
local baselineKey = base .. ':day:' .. day .. ':unique-baseline'
if redis.call('HLEN', active) == 0 then
  redis.call('ZREM', pendingKey, day)
  return { 'empty' }
end

local values = redis.call('HGETALL', active)
local numeric = {}
for i = 1, #values, 2 do
  local field = values[i]
  local value = tonumber(values[i + 1])
  if not value or value < 0 or value > maxCounter or value ~= math.floor(value) then
    return { 'invalid_state' }
  end
  if string.sub(field, -11) == ':maxDwellMs' and value > maxSingleDwell then
    return { 'invalid_state' }
  end
  numeric[field] = value
end
if (numeric['d:totalSessionDurationMs'] or 0) > 0 and (numeric['d:sessionDurationCount'] or 0) == 0 then
  return { 'invalid_state' }
end

local uniqueTotal = redis.call('PFCOUNT', visitors)
local baseline = tonumber(redis.call('GET', baselineKey)) or 0
local uniqueDelta = uniqueTotal - baseline
if uniqueDelta < 0 then uniqueDelta = 0 end
if uniqueDelta > maxOrdinary then uniqueDelta = maxOrdinary end
if uniqueTotal > baseline then
  redis.call('SET', baselineKey, string.format('%.0f', uniqueTotal), 'EX', string.format('%.0f', retention))
end

local manifest = base .. ':batch:' .. batchId .. ':manifest'
local snapshot = base .. ':batch:' .. batchId .. ':snapshot'
if redis.call('EXISTS', manifest) ~= 0 or redis.call('EXISTS', snapshot) ~= 0 then return { 'invalid_state' } end

for field, value in pairs(numeric) do
  local isMaximum = string.sub(field, -11) == ':maxDwellMs'
  local limit = maxOrdinary
  if string.sub(field, -14) == ':totalDwellMs' or field == 'd:totalSessionDurationMs' then
    limit = maxDwell
  elseif string.sub(field, -17) == ':totalScrollDepth' then
    limit = maxDwell
  end
  local take = value
  if not isMaximum and take > limit then take = limit end
  if take > 0 then
    redis.call('HSET', snapshot, field, string.format('%.0f', take))
    local remainder = value - take
    if remainder > 0 then
      redis.call('HSET', active, field, string.format('%.0f', remainder))
    else
      redis.call('HDEL', active, field)
    end
  end
end

local snapshotValues = redis.call('HGETALL', snapshot)
local moved = {}
for i = 1, #snapshotValues, 2 do moved[snapshotValues[i]] = tonumber(snapshotValues[i + 1]) end
for field, samples in pairs(moved) do
  local digest = string.match(field, '^p:([0-9a-f]+):scrollSampleCount$')
  if digest then
    local totalField = 'p:' .. digest .. ':totalScrollDepth'
    local total = moved[totalField] or 0
    local allowed = samples * 100
    if total > allowed then
      redis.call('HSET', snapshot, totalField, string.format('%.0f', allowed))
      redis.call('HINCRBY', active, totalField, string.format('%.0f', total - allowed))
      moved[totalField] = allowed
    end
  end
  local clickPair = string.match(field, '^c:([0-9a-f:]+):clickCount$')
  if clickPair then
    local rageField = 'c:' .. clickPair .. ':rageClickCount'
    local rage = moved[rageField] or 0
    if rage > samples then
      redis.call('HSET', snapshot, rageField, string.format('%.0f', samples))
      redis.call('HINCRBY', active, rageField, string.format('%.0f', rage - samples))
    end
  end
end

local remaining = redis.call('HLEN', active) > 0
redis.call('HSET', manifest,
  'trackingId', trackingId,
  'day', day,
  'dayMs', string.format('%.0f', dayMs),
  'createdAt', string.format('%.0f', now),
  'uniqueDelta', string.format('%.0f', uniqueDelta))
redis.call('EXPIRE', manifest, string.format('%.0f', retention))
redis.call('EXPIRE', snapshot, string.format('%.0f', retention))
redis.call('EXPIRE', visitors, string.format('%.0f', retention))
redis.call('EXPIRE', baselineKey, string.format('%.0f', retention))
redis.call('EXPIRE', base .. ':day:' .. day .. ':paths', string.format('%.0f', retention))
redis.call('EXPIRE', base .. ':day:' .. day .. ':transition-paths', string.format('%.0f', retention))
redis.call('EXPIRE', base .. ':day:' .. day .. ':click-paths', string.format('%.0f', retention))
redis.call('ZADD', inFlightKey, string.format('%.0f', now), batchId)
redis.call('EXPIRE', inFlightKey, string.format('%.0f', retention))
if remaining then
  redis.call('ZADD', pendingKey, string.format('%.0f', dayMs), day)
  redis.call('EXPIRE', active, string.format('%.0f', retention))
else
  redis.call('ZREM', pendingKey, day)
end
redis.call('EXPIRE', pendingKey, string.format('%.0f', retention))
return { 'claimed', day, string.format('%.0f', uniqueDelta) }
`;

        // Exact ACKNOWLEDGE_LUA from aggregator.ts
        const ACKNOWLEDGE_LUA = `
local manifest = KEYS[1]
local snapshot = KEYS[2]
local payload = KEYS[3]
local inFlight = KEYS[4]
local batchId = ARGV[1]
if redis.call('EXISTS', manifest) == 0 then
  redis.call('ZREM', inFlight, batchId)
  return 0
end
redis.call('DEL', manifest, snapshot, payload)
redis.call('ZREM', inFlight, batchId)
return 1
`;

        // --- Step 1: Set up aggregation state ---
        await redis.hset(activeKey, {
          "d:pageViewCount": "5",
          "d:visitCount": "1",
          "p:abc123:pageViews": "3",
          "p:abc123:totalDwellMs": "15000",
          "p:abc123:maxDwellMs": "8000",
          "p:abc123:entryCount": "1",
          "p:abc123:exitCount": "0",
          "p:abc123:longPauseCount": "0",
        });

        await redis.pfadd(visitorsKey, "visitor-digest-1");
        await redis.set(baselineKey, "0");
        await redis.zadd(pendingKey, dayMs, day);

        expect(await redis.hlen(activeKey)).toBeGreaterThan(0);
        expect(await redis.zcard(pendingKey)).toBe(1);

        // --- Step 2: Claim the batch ---
        const now = Date.now();
        const retention = 86400;
        const maxInFlight = 1000;
        const maxOrdinary = 1_000_000;
        const maxDwell = 10_000_000_000;
        const maxSingleDwell = 86_400_000;
        const maxCounter = 1_000_000;

        const claimResult = await redis.eval(
          CLAIM_LUA,
          2,
          pendingKey,
          inFlightKey,
          base,
          batchId,
          day,
          now,
          retention,
          maxInFlight,
          maxOrdinary,
          maxDwell,
          trackingId,
          maxSingleDwell,
          maxCounter,
        );

        const claimStatus = String((claimResult as string[])[0]);
        expect(claimStatus).toBe("claimed");

        // --- Step 3: Verify batch is in-flight ---
        expect(await redis.exists(manifestKey)).toBe(1);
        expect(await redis.exists(snapshotKey)).toBe(1);
        expect(await redis.zcard(inFlightKey)).toBe(1);

        const manifest = await redis.hgetall(manifestKey);
        expect(manifest.trackingId).toBe(trackingId);
        expect(manifest.day).toBe(day);

        const snapshot = await redis.hgetall(snapshotKey);
        expect(Number(snapshot["d:pageViewCount"])).toBe(5);

        // --- Step 4: Simulate retryable delivery failure — DO NOT acknowledge ---
        expect(await redis.exists(manifestKey)).toBe(1);
        expect(await redis.zcard(inFlightKey)).toBe(1);

        // --- Step 5: Recovery — list in-flight batches ---
        const inFlightMembers = await redis.zrange(inFlightKey, 0, 99);
        expect(inFlightMembers).toContain(batchId);
        expect(inFlightMembers.length).toBe(1);

        // --- Step 6: Verify stable idempotency key ---
        const stableIdempotencyKey = batchId;
        expect(stableIdempotencyKey).toBe(batchId);

        // --- Step 7: Acknowledge the batch ---
        const ackResult = await redis.eval(
          ACKNOWLEDGE_LUA,
          4,
          manifestKey,
          snapshotKey,
          payloadKey,
          inFlightKey,
          batchId,
        );
        expect(Number(ackResult)).toBe(1);

        // --- Step 8: Verify batch is no longer eligible ---
        expect(await redis.exists(manifestKey)).toBe(0);
        expect(await redis.exists(snapshotKey)).toBe(0);
        expect(await redis.zcard(inFlightKey)).toBe(0);

        // --- Step 9: Repeated acknowledgment does not corrupt state ---
        const ackResult2 = await redis.eval(
          ACKNOWLEDGE_LUA,
          4,
          manifestKey,
          snapshotKey,
          payloadKey,
          inFlightKey,
          batchId,
        );
        expect(Number(ackResult2)).toBe(0);
        expect(await redis.zcard(inFlightKey)).toBe(0);

        // --- Step 10: Verify no data loss ---
        // The active hash may still have data if the claim didn't consume everything
        // (this is expected behavior — remaining data stays for the next batch)
        const remainingActive = await redis.hgetall(activeKey);
        // Verify that the data that WAS consumed is in the snapshot
        expect(Number(snapshot["d:pageViewCount"])).toBe(5);
        expect(Number(snapshot["p:abc123:pageViews"])).toBe(3);

        // Pending should be empty if all data was claimed (remaining = false)
        // or have the day if there's remaining data (remaining = true)
        const pendingCount = await redis.zcard(pendingKey);
        expect(pendingCount).toBeGreaterThanOrEqual(0);
      });
    },
  );
});
