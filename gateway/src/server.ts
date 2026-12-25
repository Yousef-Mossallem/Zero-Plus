// ======================================================
// ZERO PLUS GATEWAY — Server
// تشغيل السيرفر + تهيئة Redis + مزامنة الحظر
// ======================================================

import type { FastifyInstance } from "fastify";
import { buildApp } from "./app";
import { config } from "./config";
import { getRedis, closeRedis } from "./services/redis.client";
import {
  syncAllBansFromBackend,
  getLastSyncServerTime,
} from "./detection/ban.manager";
import { fetchAllServers } from "./services/backend.client";
import { initializeWireGuardHub } from "./wireguard/hub";
import {
  startWireGuardReconciliation,
  stopWireGuardReconciliation,
  describeWireGuardError,
  type ReconcileHandle,
} from "./wireguard/reconcile";
import {
  startWireGuardMonitor,
  stopWireGuardMonitor,
  type MonitorHandle,
} from "./wireguard/monitor";
import {
  startBehaviorSender,
  stopBehaviorSender,
  isBehaviorSenderActive,
  getBehaviorSenderMetrics,
  syncBehaviorSenderServers,
} from "./behavior/sender";
import { flushEventLogger } from "./logging/event-logger";
import { isBenchmarkModeEnabled, recordRawIngress } from "./logging/decision-benchmark";

const BAN_SYNC_INTERVAL_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const BEHAVIOR_FLUSH_TIMEOUT_MS = 5_000;
/**
 * How often the behavior sender's server list is reconciled with the Backend.
 * Reuses the existing server-listing client, so no new registry, cache or
 * invalidation channel is introduced — a server created after boot becomes
 * deliverable within one interval, without a Gateway restart.
 */
const BEHAVIOR_SERVER_SYNC_INTERVAL_MS = 60_000;

let activeApp: FastifyInstance | null = null;
let banSyncTimer: NodeJS.Timeout | null = null;
let behaviorServerSyncTimer: NodeJS.Timeout | null = null;
let reconcileHandle: ReconcileHandle | null = null;
let monitorHandle: MonitorHandle | null = null;
let shutdownPromise: Promise<void> | null = null;
let behaviorSenderStarted = false;

/**
 * إيقاف الـ Gateway بشكل آمن ومتكرر-آمن (Idempotent).
 *
 * الترتيب: استقبال الطلبات ← timers الجدولة ← flush الـ behavior (بمهلة)
 * ← monitors ← flush الأحداث ← Redis أخيرًا.
 * استدعاءات متزامنة/متكررة تتشارك نفس الـ promise.
 */
export async function shutdownServer(signal?: string): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    console.log(
      `[Server] Shutting down Gateway${signal ? ` (${signal})` : ""}...`,
    );

    const forceTimer = setTimeout(() => {
      console.error("[Server] Shutdown timed out; forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    if (typeof forceTimer.unref === "function") forceTimer.unref();

    try {
      // 1) Stop accepting new incoming requests and drain active ones.
      if (banSyncTimer) {
        clearInterval(banSyncTimer);
        banSyncTimer = null;
      }

      if (behaviorServerSyncTimer) {
        clearInterval(behaviorServerSyncTimer);
        behaviorServerSyncTimer = null;
      }

      if (activeApp) {
        const appToClose = activeApp;
        activeApp = null;
        // Fastify stops the listener first, then drains in-flight requests.
        await appToClose.close();
      }

      // 2) Stop behavior scheduling, then perform the bounded final flush.
      //    Redis is still open here — the flush needs it.
      if (behaviorSenderStarted) {
        try {
          console.log("[Server] Stopping behavior sender (final flush)...");
          await Promise.race([
            stopBehaviorSender(),
            new Promise((resolve) =>
              setTimeout(resolve, BEHAVIOR_FLUSH_TIMEOUT_MS),
            ),
          ]);
          console.log("[Server] Behavior sender stopped");
        } catch (err) {
          console.error(
            "[Server] Behavior sender stop error:",
            (err as Error).message,
          );
        } finally {
          behaviorSenderStarted = false;
        }
      }

      // 3) Stop the remaining Gateway-owned background work.
      try {
        if (monitorHandle) {
          monitorHandle.stop();
          monitorHandle = null;
        } else {
          stopWireGuardMonitor();
        }
      } catch (err) {
        console.error(
          "[Server] Failed to stop WireGuard monitor:",
          describeWireGuardError(err).message,
        );
      }

      try {
        if (reconcileHandle) {
          reconcileHandle.stop();
          reconcileHandle = null;
        } else {
          stopWireGuardReconciliation();
        }
      } catch (err) {
        console.error(
          "[Server] Failed to stop WireGuard reconciliation:",
          describeWireGuardError(err).message,
        );
      }

      // Note: hub.ts has no stop/shutdown lifecycle function; the WireGuard
      // interface and persistent Hub key are intentionally preserved across restarts.

      try {
        await flushEventLogger();
      } catch (err) {
        console.error(
          "[Server] Event log flush failed:",
          (err as Error).message,
        );
      }

      // 4) Redis last — every component that needs it has already stopped.
      await closeRedis();

      console.log("[Server] Gateway shutdown complete");
    } finally {
      clearTimeout(forceTimer);
    }
  })();

  return shutdownPromise;
}

/**
 * تشغيل الـ Gateway
 */
export async function startServer(): Promise<void> {
  let app: FastifyInstance | null = null;
  try {
    console.log("[Server] Connecting to Redis...");
    const redis = getRedis();
    await redis.ping();
    console.log("[Server] Redis OK");

    // مزامنة الحظر من الباك ← Redis (IP + device)
    try {
      console.log("[Server] Syncing bans from Backend...");
      const { written, serverTime } = await syncAllBansFromBackend();
      console.log(
        `[Server] Ban sync done — written=${written} serverTime=${serverTime}`,
      );
    } catch (err) {
      console.warn(
        "[Server] Ban sync failed (Gateway will still start):",
        (err as Error).message,
      );
    }

    console.log("[Server] Building app...");
    app = await buildApp();
    activeApp = app;

    app.addHook("onClose", async () => {
      if (banSyncTimer) {
        clearInterval(banSyncTimer);
        banSyncTimer = null;
      }
      monitorHandle?.stop();
      monitorHandle = null;
      reconcileHandle?.stop();
      reconcileHandle = null;
    });

    // Phase 2-5: WireGuard Hub -> Reconciliation -> Monitor
    if (!config.wireguard.enabled) {
      console.log(
        "[Server] WireGuard disabled (WG_ENABLED=false); skipping Hub initialization",
      );
    } else {
      console.log("[Server] Initializing WireGuard Hub...");
      const hubInfo = await initializeWireGuardHub({
        enabled: config.wireguard.enabled,
        interfaceName: config.wireguard.interfaceName,
        listenPort: config.wireguard.listenPort,
        subnetCidr: config.wireguard.subnetCidr,
        hubTunnelIp: config.wireguard.hubTunnelIp,
        privateKeyPath: config.wireguard.privateKeyPath,
        hubEndpoint: config.wireguard.hubEndpoint,
      });

      if (!hubInfo.initialized) {
        throw new Error("WireGuard Hub failed to report initialized=true");
      }

      console.log(
        `[Server] WireGuard Hub ready (iface=${hubInfo.interfaceName}, port=${hubInfo.listenPort})`,
      );

      reconcileHandle = startWireGuardReconciliation({
        enabled: true,
        immediate: true,
      });

      monitorHandle = startWireGuardMonitor({
        enabled: true,
        immediate: true,
      });
    }

    // Attach earliest possible HTTP ingress timestamp when benchmark mode is enabled.
    if (isBenchmarkModeEnabled()) {
      app.server.prependListener("request", (req) => recordRawIngress(req));
    }

    // تشغيل السيرفر والاستماع للطلبات
    const address = await app.listen({
      port: config.server.port,
      host: config.server.host,
    });

    // تشغيل المزامنة الدورية بعد نجاح تشغيل السيرفر
    banSyncTimer = setInterval(() => {
      void (async () => {
        try {
          const since = await getLastSyncServerTime();
          const { written } = await syncAllBansFromBackend(
            since ? { updatedSince: since } : undefined,
          );
          if (written > 0) {
            app?.log.info({ written }, "ban sync incremental");
          }
        } catch (err) {
          app?.log.warn({ err }, "ban sync interval failed");
        }
      })();
    }, BAN_SYNC_INTERVAL_MS);
    if (typeof banSyncTimer.unref === "function") banSyncTimer.unref();

    // قبل طباعة البانر — عشان حالة الـ behavior المعروضة تكون دقيقة
    await startBehaviorModule();

    printBanner(address);
  } catch (err) {
    console.error(
      "[Server] Failed to start Gateway:",
      describeWireGuardError(err).message,
    );
    try {
      await shutdownServer("startup-failure");
    } catch (cleanupErr) {
      console.error(
        "[Server] Cleanup after startup failure also failed:",
        describeWireGuardError(cleanupErr).message,
      );
    }
    process.exit(1);
  }
}

/**
 * يشغّل موديول الـ behavior مرة واحدة فقط، وفقط لو كان شغّال فعلًا.
 * مفتاح الإيقاف العام أو سر ناقص/ضعيف يعطّل الموديول والـ Gateway يكمّل.
 */
async function startBehaviorModule(): Promise<void> {
  if (!config.tracking.operational) {
    console.log(
      `[Server] Behavior module disabled — ${config.tracking.disabledReason ?? "not operational"}`,
    );
    return;
  }
  if (behaviorSenderStarted || isBehaviorSenderActive()) {
    console.warn("[Server] Behavior sender already started — skipping");
    return;
  }

  const { serverIds, trackingIds, ok } = await resolveBehaviorServers();

  try {
    console.log(
      `[Server] Starting behavior batch sender for ${serverIds.length} server(s)...`,
    );
    startBehaviorSender(serverIds, trackingIds);
    behaviorSenderStarted = true;
    console.log("[Server] Behavior sender started");
  } catch (err) {
    console.error(
      "[Server] Failed to start behavior sender:",
      (err as Error).message,
    );
    console.warn("[Server] Continuing without behavior tracking");
    return;
  }

  // Keep the sender's server list in step with the Backend for the lifetime of
  // the process, so a server created after boot is picked up and a deleted or
  // deactivated one leaves no stale entry — no Gateway restart required.
  behaviorServerSyncTimer = setInterval(() => {
    void reconcileBehaviorServers();
  }, BEHAVIOR_SERVER_SYNC_INTERVAL_MS);
  if (typeof behaviorServerSyncTimer.unref === "function") {
    behaviorServerSyncTimer.unref();
  }

  if (!ok) {
    console.warn(
      "[Server] Initial behavior server resolution failed — the periodic reconciliation will retry",
    );
  }
}

/**
 * Re-resolves the authoritative server list and applies the difference to the
 * behavior sender.
 *
 * Fail-safe: when the Backend cannot be reached the current server set is left
 * untouched, so a transient outage can never silently drop every server.
 */
async function reconcileBehaviorServers(): Promise<void> {
  try {
    const { serverIds, trackingIds, ok } = await resolveBehaviorServers();
    if (!ok) {
      // Backend unreachable — preserve the last known-good server set.
      return;
    }

    const result = syncBehaviorSenderServers(serverIds, trackingIds);
    if (result.added > 0 || result.removed > 0 || result.trackingIdChanged > 0) {
      console.log(
        `[Server] Behavior sender server list reconciled — added=${result.added} removed=${result.removed} trackingIdChanged=${result.trackingIdChanged} total=${result.total}`,
      );
    }
  } catch (err) {
    console.warn(
      "[Server] Behavior server reconciliation failed:",
      (err as Error).message,
    );
  }
}

/**
 * Resolves the server list plus each server's public tracking identifier.
 * The tracking identifier is the only field the Backend uses to associate an
 * ingested behavior batch with its server, so it must come from the Backend —
 * never from a placeholder.
 *
 * `ok` distinguishes "the Backend answered" from "the fetch failed", so a
 * caller reconciling a live server list can never mistake an outage for an
 * empty server list.
 */
async function resolveBehaviorServers(): Promise<{
  serverIds: string[];
  trackingIds: Map<string, string>;
  ok: boolean;
}> {
  try {
    const { servers } = await fetchAllServers();
    const serverIds: string[] = [];
    const trackingIds = new Map<string, string>();
    for (const s of servers) {
      if (typeof s.id !== "string" || s.id.length === 0) continue;
      serverIds.push(s.id);
      if (typeof s.trackingId === "string" && s.trackingId.length > 0) {
        trackingIds.set(s.id, s.trackingId);
      }
    }
    return { serverIds, trackingIds, ok: true };
  } catch (err) {
    console.warn(
      "[Server] Could not resolve server list for the behavior sender:",
      (err as Error).message,
    );
    return { serverIds: [], trackingIds: new Map(), ok: false };
  }
}

function printBanner(address: string): void {
  const line = "─".repeat(60);
  console.log("\n" + line);
  console.log("  ZERO PLUS GATEWAY");
  console.log("  Adaptive Traffic Security Gateway");
  console.log(line);
  console.log(`  Environment   : ${config.server.nodeEnv}`);
  console.log(`  Listening on  : ${address}`);
  console.log(`  Redis         : ${config.redis.url}`);
  console.log(`  Backend URL   : ${config.backend.url}`);
  console.log(
    `  AI Service    : ${config.ai.url} ${config.ai.enabled ? "(enabled)" : "(disabled)"}`,
  );
  console.log(`  Clearance TTL : ${config.clearance.ttlSeconds}s`);
  console.log(
    `  Behavior Track: ${behaviorSenderStarted ? "running" : "disabled"}`,
  );
  console.log(line);
  console.log("  Health        : GET /health");
  console.log("  Ready         : GET /ready");
  if (config.server.isDev) {
    console.log("  Debug FP      : GET /debug/fingerprint");
  }
  console.log(line);
  console.log("  Status: RUNNING");
  console.log(line + "\n");
}

/**
 * حالة موديول الـ behavior للـ health endpoint.
 * لا تعرض أسرارًا ولا هويات زوار ولا تفاصيل Redis.
 */
export function getBehaviorStatus() {
  const senderActive = isBehaviorSenderActive();
  const metrics = getBehaviorSenderMetrics();
  return {
    enabled: config.tracking.operational,
    disabledReason: config.tracking.disabledReason,
    senderActive,
    lastSuccessfulFlushAt: metrics.lastSuccessfulFlushAt,
    pendingBatches: metrics.pendingBatches,
    deliveredBatches: metrics.deliveredBatches,
    failedRetryableBatches: metrics.failedRetryableBatches,
    droppedInvalidBatches: metrics.droppedInvalidBatches,
  };
}

export default startServer;
