// gateway/src/behavior/sender.ts
// ==================================================================
// Zero Plus Gateway - Behavior Batch Sender
// ------------------------------------------------------------------
// Coordinates scheduled delivery of aggregated behavior batches from
// Redis to the Backend, with distributed locking, circuit breaker
// integration, idle session finalization, and bounded shutdown.
//
// Architectural boundaries:
//   - Uses existing aggregator APIs for batch discovery and claiming.
//   - Uses Step 47 deliverBehaviorBatch for backend communication.
//   - Implements distributed Redis lock for multi-instance safety.
//   - Never holds a lock indefinitely (bounded TTL).
//   - Fail-safe: unacknowledged batches remain recoverable.
//   - Bounded shutdown with 5-second maximum flush attempt.
// ==================================================================

import { randomUUID } from "node:crypto";
import {
  claimBehaviorAggregationBatch,
  acknowledgeBehaviorAggregationBatch,
  listBehaviorAggregationBatches,
  finalizeIdleBehaviorSessions,
  type BehaviorClaimedAggregationBatch,
  type ClaimBehaviorAggregationResult,
  type AcknowledgeBehaviorAggregationResult,
  type FinalizeIdleBehaviorSessionsResult,
} from "./aggregator.js";
import {
  deliverBehaviorBatch,
  type BehaviorDeliveryResult,
  type BehaviorIngestBatchPayload,
} from "../services/backend.client.js";
import { getRedis } from "../services/redis.client.js";
import { config } from "../config.js";

// ======================================================
// 1. Configuration & Constants
// ======================================================

const SENDER_INTERVAL_MS = 45_000; // 45 seconds
const SENDER_JITTER_MS = 15_000; // ±15 seconds
const THRESHOLD_PENDING_BATCHES = 50;
const IDLE_SESSION_SWEEP_MS = 60_000; // 1 minute
const SHUTDOWN_TIMEOUT_MS = 5_000;
const DISTRIBUTED_LOCK_TTL_MS = 20_000;
const DISTRIBUTED_LOCK_KEY = `${config.redis.keyPrefix}behavior:sender:lock`;
const MAX_RECOVERY_BATCHES = 100;
const MAX_BACKLOG_SIZE = 1000;

// Lock renewal: renew at 40% of TTL to ensure we always have time
const LOCK_RENEWAL_INTERVAL_MS = Math.floor(DISTRIBUTED_LOCK_TTL_MS * 0.4); // 8 seconds

// ======================================================
// 2. Sender State
// ======================================================

interface BehaviorSenderState {
  started: boolean;
  stopping: boolean;
  schedulerHandle: NodeJS.Timeout | null;
  sessionSweeperHandle: NodeJS.Timeout | null;
  executing: boolean;
  executionPromise: Promise<void> | null;
  lockOwnershipToken: string | null;
  lockLost: boolean;
  renewalHandle: NodeJS.Timeout | null;
  servers: Set<string>;
  /**
   * Server-authenticated public tracking identifier per serverId.
   * Backend ingestion associates a batch with its server solely through this
   * value, so a server without one is never claimed or delivered.
   */
  trackingIds: Map<string, string>;
}

const senderState: BehaviorSenderState = {
  started: false,
  stopping: false,
  schedulerHandle: null,
  sessionSweeperHandle: null,
  executing: false,
  executionPromise: null,
  lockOwnershipToken: null,
  lockLost: false,
  renewalHandle: null,
  servers: new Set(),
  trackingIds: new Map(),
};

// ======================================================
// 3. Metrics
// ======================================================

interface BehaviorSenderMetrics {
  deliveredBatches: number;
  failedRetryableBatches: number;
  droppedInvalidBatches: number;
  recoveredBatches: number;
  lockAcquisitionFailures: number;
  executionFailures: number;
  idleSessionsFinalized: number;
  lastSuccessfulFlushAt: number | null;
  pendingBatches: number;
  /** Servers skipped because no valid tracking identifier was available. */
  skippedUnidentifiedServers: number;
}

const metrics: BehaviorSenderMetrics = {
  deliveredBatches: 0,
  failedRetryableBatches: 0,
  droppedInvalidBatches: 0,
  recoveredBatches: 0,
  lockAcquisitionFailures: 0,
  executionFailures: 0,
  idleSessionsFinalized: 0,
  /** Unix ms of the last execution that completed without an error. */
  lastSuccessfulFlushAt: null as number | null,
  /** Batches left behind by the last run (0 unless the backlog limit was hit). */
  pendingBatches: 0,
  skippedUnidentifiedServers: 0,
};

export function getBehaviorSenderMetrics(): Readonly<BehaviorSenderMetrics> {
  return { ...metrics };
}

export function resetBehaviorSenderMetrics(): void {
  metrics.deliveredBatches = 0;
  metrics.failedRetryableBatches = 0;
  metrics.droppedInvalidBatches = 0;
  metrics.recoveredBatches = 0;
  metrics.lockAcquisitionFailures = 0;
  metrics.executionFailures = 0;
  metrics.idleSessionsFinalized = 0;
  metrics.lastSuccessfulFlushAt = null;
  metrics.pendingBatches = 0;
  metrics.skippedUnidentifiedServers = 0;
}

// ======================================================
// 4. Distributed Redis Lock
// ======================================================

const RENEW_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    redis.call("pexpire", KEYS[1], ARGV[2])
    return 1
  else
    return 0
  end
`;

async function acquireDistributedLock(): Promise<string | null> {
  const redis = getRedis();
  const token = randomUUID();
  try {
    const acquired = await redis.set(
      DISTRIBUTED_LOCK_KEY,
      token,
      "PX",
      DISTRIBUTED_LOCK_TTL_MS,
      "NX",
    );
    return acquired === "OK" ? token : null;
  } catch (err) {
    console.error(
      "[BehaviorSender] Lock acquisition error:",
      (err as Error).message,
    );
    return null;
  }
}

async function renewDistributedLock(token: string): Promise<boolean> {
  const redis = getRedis();
  try {
    const result = await redis.eval(
      RENEW_LOCK_LUA,
      1,
      DISTRIBUTED_LOCK_KEY,
      token,
      DISTRIBUTED_LOCK_TTL_MS,
    );
    return Number(result) === 1;
  } catch (err) {
    console.error(
      "[BehaviorSender] Lock renewal error:",
      (err as Error).message,
    );
    return false;
  }
}

async function releaseDistributedLock(token: string): Promise<void> {
  const redis = getRedis();
  try {
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    await redis.eval(script, 1, DISTRIBUTED_LOCK_KEY, token);
  } catch (err) {
    console.error(
      "[BehaviorSender] Lock release error:",
      (err as Error).message,
    );
  }
}

function startLockRenewal(token: string): void {
  stopLockRenewal();
  senderState.renewalHandle = setInterval(async () => {
    if (senderState.lockLost || senderState.lockOwnershipToken !== token) {
      stopLockRenewal();
      return;
    }
    const renewed = await renewDistributedLock(token);
    if (!renewed) {
      console.error("[BehaviorSender] Lock renewal failed — ownership lost");
      senderState.lockLost = true;
      stopLockRenewal();
    }
  }, LOCK_RENEWAL_INTERVAL_MS);
}

function stopLockRenewal(): void {
  if (senderState.renewalHandle) {
    clearInterval(senderState.renewalHandle);
    senderState.renewalHandle = null;
  }
}

// ======================================================
// 5. Batch Delivery
// ======================================================

async function deliverSingleBatch(
  serverId: string,
  batch: BehaviorClaimedAggregationBatch,
): Promise<BehaviorDeliveryResult> {
  return await deliverBehaviorBatch(serverId, batch.payload);
}

async function processBatch(
  serverId: string,
  batch: BehaviorClaimedAggregationBatch,
): Promise<void> {
  // Do not start new deliveries if lock ownership was lost or we are stopping
  if (senderState.lockLost || senderState.stopping) {
    console.warn(
      `[BehaviorSender] Skipping batch ${batch.batchId} — lock lost or stopping`,
    );
    return;
  }

  const result = await deliverSingleBatch(serverId, batch);

  // After delivery, re-check ownership before acknowledging
  if (senderState.lockLost) {
    console.warn(
      `[BehaviorSender] Lock lost during delivery of ${batch.batchId} — not acknowledging`,
    );
    metrics.failedRetryableBatches++;
    return;
  }

  if (result.status === "success") {
    metrics.deliveredBatches++;
    const ackResult = await acknowledgeBehaviorAggregationBatch({
      serverId,
      batchId: batch.batchId,
    });
    if (ackResult.status === "acknowledged") {
      console.log(
        `[BehaviorSender] Batch ${batch.batchId} delivered and acknowledged for server ${serverId}`,
      );
    }
  } else if (result.status === "permanent_invalid_batch") {
    metrics.droppedInvalidBatches++;
    console.warn(
      `[BehaviorSender] Dropping invalid batch ${batch.batchId}: ${result.message}`,
    );
    await acknowledgeBehaviorAggregationBatch({
      serverId,
      batchId: batch.batchId,
    });
  } else if (result.status === "circuit_open") {
    console.warn(
      `[BehaviorSender] Circuit open, deferring batch ${batch.batchId}`,
    );
    metrics.failedRetryableBatches++;
  } else {
    metrics.failedRetryableBatches++;
    console.warn(
      `[BehaviorSender] Retryable failure for batch ${batch.batchId}: ${result.status}`,
    );
  }
}

// ======================================================
// 6. Batch Recovery
// ======================================================

async function recoverInterruptedBatches(serverId: string): Promise<number> {
  const result = await listBehaviorAggregationBatches({
    serverId,
    limit: MAX_RECOVERY_BATCHES,
  });

  if (result.status !== "completed") {
    console.warn(
      `[BehaviorSender] Recovery list failed for ${serverId}: ${result.status}`,
    );
    return 0;
  }

  let recovered = 0;
  for (const batch of result.batches) {
    await processBatch(serverId, batch);
    recovered++;
  }

  return recovered;
}

// ======================================================
// 7. Batch Claiming & Delivery Loop
// ======================================================

/** Mirrors the aggregator's claim-time validation. */
const TRACKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isUsableTrackingId(value: string | undefined): value is string {
  return typeof value === "string" && TRACKING_ID_PATTERN.test(value);
}

async function claimAndDeliverBatches(
  serverId: string,
  trackingId: string,
  force = false,
): Promise<number> {
  let delivered = 0;
  let consecutiveEmpty = 0;

  while (consecutiveEmpty < 3) {
    // Stop claiming if shutting down (unless this is the final flush) or lock lost
    if ((senderState.stopping && !force) || senderState.lockLost) {
      console.log(
        `[BehaviorSender] Stopping claim loop for ${serverId} — stopping=${senderState.stopping}, lockLost=${senderState.lockLost}`,
      );
      break;
    }

    const claimResult = await claimBehaviorAggregationBatch({
      serverId,
      trackingId,
    });

    if (claimResult.status === "empty") {
      consecutiveEmpty++;
      continue;
    }

    if (claimResult.status !== "claimed") {
      console.warn(
        `[BehaviorSender] Claim failed for ${serverId}: ${claimResult.status}`,
      );
      break;
    }

    consecutiveEmpty = 0;
    await processBatch(serverId, claimResult.batch);
    delivered++;

    if (delivered >= MAX_BACKLOG_SIZE) {
      console.warn(`[BehaviorSender] Reached backlog limit for ${serverId}`);
      break;
    }
  }

  return delivered;
}

// ======================================================
// 8. Main Sender Execution
// ======================================================

async function executeSender(force = false): Promise<void> {
  if (senderState.executing) {
    console.log("[BehaviorSender] Execution already in progress, skipping");
    return;
  }

  if (senderState.stopping && !force) {
    console.log("[BehaviorSender] Sender is stopping, skipping execution");
    return;
  }

  senderState.executing = true;
  senderState.lockLost = false;

  const executionPromise = (async () => {
    let failed = false;
    try {
      const token = await acquireDistributedLock();
      if (!token) {
        metrics.lockAcquisitionFailures++;
        console.log(
          "[BehaviorSender] Failed to acquire distributed lock, another instance is active",
        );
        return;
      }

      senderState.lockOwnershipToken = token;
      startLockRenewal(token);

      console.log("[BehaviorSender] Starting execution");

      for (const serverId of senderState.servers) {
        if (senderState.lockLost || (senderState.stopping && !force)) break;

        const trackingId = senderState.trackingIds.get(serverId);
        if (!isUsableTrackingId(trackingId)) {
          // Delivering with a placeholder would mis-attribute the batch on the
          // Backend. Leave the pending data in Redis for a later run.
          metrics.skippedUnidentifiedServers++;
          console.warn(
            `[BehaviorSender] Skipping server ${serverId} — no valid tracking identifier`,
          );
          continue;
        }

        try {
          const recovered = await recoverInterruptedBatches(serverId);
          if (recovered > 0) {
            metrics.recoveredBatches += recovered;
            console.log(
              `[BehaviorSender] Recovered ${recovered} batches for ${serverId}`,
            );
          }

          const delivered = await claimAndDeliverBatches(
            serverId,
            trackingId,
            force,
          );
          console.log(
            `[BehaviorSender] Delivered ${delivered} new batches for ${serverId}`,
          );
          metrics.pendingBatches =
            delivered >= MAX_BACKLOG_SIZE ? metrics.pendingBatches + 1 : 0;
        } catch (err) {
          failed = true;
          console.error(
            `[BehaviorSender] Error processing server ${serverId}:`,
            (err as Error).message,
          );
          metrics.executionFailures++;
        }
      }

      if (!failed) metrics.lastSuccessfulFlushAt = Date.now();
    } catch (err) {
      console.error(
        "[BehaviorSender] Execution error:",
        (err as Error).message,
      );
      metrics.executionFailures++;
    } finally {
      // Always clean up lock ownership when the operation actually settles.
      // This runs regardless of whether shutdown's wait budget expired.
      stopLockRenewal();

      if (senderState.lockOwnershipToken && !senderState.lockLost) {
        await releaseDistributedLock(senderState.lockOwnershipToken);
      }
      senderState.lockOwnershipToken = null;
      senderState.executing = false;
      senderState.executionPromise = null;
    }
  })();

  senderState.executionPromise = executionPromise;
  return executionPromise;
}

// ======================================================
// 9. Idle Session Finalization
// ======================================================

async function sweepIdleSessions(): Promise<void> {
  for (const serverId of senderState.servers) {
    try {
      const result = await finalizeIdleBehaviorSessions({
        serverId,
        limit: 100,
      });

      if (result.status === "completed" && result.finalized > 0) {
        metrics.idleSessionsFinalized += result.finalized;
        console.log(
          `[BehaviorSender] Finalized ${result.finalized} idle sessions for ${serverId}`,
        );
      }
    } catch (err) {
      console.error(
        `[BehaviorSender] Session sweep error for ${serverId}:`,
        (err as Error).message,
      );
    }
  }
}

// ======================================================
// 10. Scheduling
// ======================================================

function scheduleNextExecution(): void {
  if (!senderState.started) return;

  const jitter = Math.random() * SENDER_JITTER_MS * 2 - SENDER_JITTER_MS;
  const delay = SENDER_INTERVAL_MS + jitter;

  senderState.schedulerHandle = setTimeout(() => {
    executeSender().catch((err) => {
      console.error("[BehaviorSender] Unhandled execution error:", err);
    });
    scheduleNextExecution();
  }, delay);
}

function scheduleSessionSweep(): void {
  if (!senderState.started) return;

  senderState.sessionSweeperHandle = setTimeout(() => {
    sweepIdleSessions().catch((err) => {
      console.error("[BehaviorSender] Unhandled session sweep error:", err);
    });
    scheduleSessionSweep();
  }, IDLE_SESSION_SWEEP_MS);
}

// ======================================================
// 11. Public API
// ======================================================

/**
 * Starts the sender.
 *
 * `trackingIds` maps serverId to that server's public tracking identifier, which
 * is the only field the Backend uses to associate a batch with its server.
 * Servers without a valid identifier are skipped rather than delivered with a
 * placeholder.
 */
export function startBehaviorSender(
  servers: string[],
  trackingIds?: ReadonlyMap<string, string> | Record<string, string>,
): void {
  if (senderState.started) {
    console.warn("[BehaviorSender] Already started");
    return;
  }

  senderState.started = true;
  senderState.stopping = false;
  senderState.servers = new Set(servers);
  senderState.trackingIds = new Map(
    trackingIds instanceof Map
      ? trackingIds
      : Object.entries(trackingIds ?? {}),
  );

  console.log(`[BehaviorSender] Starting for ${servers.length} servers`);

  // Immediate initial execution
  executeSender().catch((err) => {
    console.error("[BehaviorSender] Initial execution error:", err);
  });

  scheduleNextExecution();
  scheduleSessionSweep();
}

export async function stopBehaviorSender(): Promise<void> {
  if (!senderState.started && !senderState.stopping) {
    console.log("[BehaviorSender] Not started, nothing to stop");
    return;
  }

  console.log("[BehaviorSender] Stopping...");
  senderState.stopping = true;
  senderState.started = false;

  // 1) Stop all scheduled executions — no new work will be scheduled.
  if (senderState.schedulerHandle) {
    clearTimeout(senderState.schedulerHandle);
    senderState.schedulerHandle = null;
  }

  if (senderState.sessionSweeperHandle) {
    clearTimeout(senderState.sessionSweeperHandle);
    senderState.sessionSweeperHandle = null;
  }

  // Capture the active execution promise before waiting.
  // The executeSender finally block owns lock renewal stop and lock release.
  const activeExecution = senderState.executionPromise;

  const shutdownStart = Date.now();
  const shutdownDeadline = shutdownStart + SHUTDOWN_TIMEOUT_MS;

  // 2) Let any in-flight execution settle within the documented budget.
  while (senderState.executing && Date.now() < shutdownDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // 3) Final flush — bounded, so shutdown can never hang on it.
  if (!senderState.executing && senderState.servers.size > 0) {
    const remaining = Math.max(0, shutdownDeadline - Date.now());
    if (remaining > 0) {
      try {
        await Promise.race([
          executeSender(true),
          new Promise((resolve) => setTimeout(resolve, remaining)),
        ]);
      } catch (err) {
        console.error(
          "[BehaviorSender] Final flush error:",
          (err as Error).message,
        );
      }
    }
  }

  if (senderState.executing) {
    // The active delivery has not settled within the shutdown budget.
    // Do NOT stop renewal or release the lock here.
    // The executeSender finally block will handle cleanup when the
    // protected operation actually completes or loses ownership.
    // Lock renewal continues to protect ownership in the background.
    console.warn(
      "[BehaviorSender] Shutdown budget expired while delivery is still active. " +
        "Lock ownership and renewal are preserved until the active operation settles. " +
        "The shutdown caller may proceed, but the protected operation retains safe semantics.",
    );

    // Attach a background handler so the execution promise settles cleanly
    // even though the shutdown caller is no longer waiting.
    if (activeExecution) {
      activeExecution.catch((err) => {
        console.error(
          "[BehaviorSender] Background execution error after shutdown:",
          (err as Error).message,
        );
      });
    }
  }

  console.log("[BehaviorSender] Stopped");
}

export function isBehaviorSenderActive(): boolean {
  return senderState.started;
}

export function isBehaviorSenderStopping(): boolean {
  return senderState.stopping;
}

export function isBehaviorSenderExecuting(): boolean {
  return senderState.executing;
}

export function isBehaviorLockLost(): boolean {
  return senderState.lockLost;
}

export function addServerToSender(serverId: string, trackingId?: string): void {
  senderState.servers.add(serverId);
  if (trackingId !== undefined) {
    senderState.trackingIds.set(serverId, trackingId);
  }
  console.log(
    `[BehaviorSender] Added server ${serverId}, total: ${senderState.servers.size}`,
  );
}

export function removeServerFromSender(serverId: string): void {
  senderState.servers.delete(serverId);
  senderState.trackingIds.delete(serverId);
  console.log(
    `[BehaviorSender] Removed server ${serverId}, remaining: ${senderState.servers.size}`,
  );
}

/**
 * Current server set, for observability and reconciliation diffing.
 * A copy — callers can never mutate sender state through it.
 */
export function getBehaviorSenderServers(): {
  serverIds: string[];
  trackingIds: Record<string, string>;
} {
  return {
    serverIds: [...senderState.servers],
    trackingIds: Object.fromEntries(senderState.trackingIds),
  };
}

export interface BehaviorSenderSyncResult {
  added: number;
  removed: number;
  trackingIdChanged: number;
  total: number;
}

/**
 * Reconciles the sender's server set with the authoritative Backend list.
 *
 * This is the single mutation point for "which servers exist", so there is no
 * second registry to drift:
 *   • a newly available server becomes deliverable without a Gateway restart;
 *   • existing servers keep working;
 *   • a deleted or deactivated server leaves no stale entry (its tracking
 *     identifier is dropped with it, so no batch can be mis-attributed);
 *   • a regenerated tracking identifier replaces the old one;
 *   • a server that lost its identifier is kept but skipped by the delivery
 *     loop, exactly like at startup.
 *
 * Callers must only invoke this with a list they actually fetched — passing
 * an empty list because the Backend was unreachable would drop every server.
 */
export function syncBehaviorSenderServers(
  servers: readonly string[],
  trackingIds?: ReadonlyMap<string, string> | Record<string, string>,
): BehaviorSenderSyncResult {
  const nextServers = new Set<string>();
  for (const id of servers) {
    if (typeof id === "string" && id.length > 0) nextServers.add(id);
  }

  const source =
    trackingIds instanceof Map
      ? [...trackingIds.entries()]
      : Object.entries(trackingIds ?? {});
  const nextTrackingIds = new Map<string, string>();
  for (const [serverId, trackingId] of source) {
    if (!nextServers.has(serverId)) continue;
    if (typeof trackingId !== "string" || trackingId.length === 0) continue;
    nextTrackingIds.set(serverId, trackingId);
  }

  let added = 0;
  let removed = 0;
  let trackingIdChanged = 0;

  for (const serverId of nextServers) {
    if (!senderState.servers.has(serverId)) {
      added++;
      continue;
    }
    const previous = senderState.trackingIds.get(serverId);
    const next = nextTrackingIds.get(serverId);
    if (previous !== next) trackingIdChanged++;
  }
  for (const serverId of senderState.servers) {
    if (!nextServers.has(serverId)) removed++;
  }

  senderState.servers = nextServers;
  senderState.trackingIds = nextTrackingIds;

  return { added, removed, trackingIdChanged, total: nextServers.size };
}

// Exported for testing only
export const __test = {
  acquireDistributedLock,
  renewDistributedLock,
  releaseDistributedLock,
  DISTRIBUTED_LOCK_KEY,
  DISTRIBUTED_LOCK_TTL_MS,
  RENEW_LOCK_LUA,
  resetState(): void {
    senderState.started = false;
    senderState.stopping = false;
    senderState.executing = false;
    senderState.executionPromise = null;
    senderState.lockOwnershipToken = null;
    senderState.lockLost = false;
    senderState.servers = new Set();
    senderState.trackingIds = new Map();
    if (senderState.schedulerHandle) {
      clearTimeout(senderState.schedulerHandle);
      senderState.schedulerHandle = null;
    }
    if (senderState.sessionSweeperHandle) {
      clearTimeout(senderState.sessionSweeperHandle);
      senderState.sessionSweeperHandle = null;
    }
    stopLockRenewal();
    senderState.servers.clear();
  },
};
