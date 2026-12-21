// gateway/tests/lifecycle/step59-lifecycle.test.ts
// ==================================================================
// Step 59 — startup, kill switch, secret validation, ordered shutdown,
// and health reporting.
// ==================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ======================================================
// Module-level fakes
// ======================================================

const order: string[] = [];

const appClose = vi.fn(async () => {
  order.push("app.close");
});

const buildApp = vi.fn(async () => ({
  close: appClose,
  listen: vi.fn(async () => "http://127.0.0.1:3000"),
  addHook: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const closeRedis = vi.fn(async () => {
  order.push("redis.close");
});

const startBehaviorSender = vi.fn(() => {
  order.push("sender.start");
});

const stopBehaviorSender = vi.fn(async () => {
  order.push("sender.stop");
});

let senderActive = false;

const flushEventLogger = vi.fn(async () => {
  order.push("events.flush");
});

const monitorStop = vi.fn(() => order.push("wg.monitor.stop"));
const reconcileStop = vi.fn(() => order.push("wg.reconcile.stop"));

vi.mock("../../src/app", () => ({
  buildApp: (...args: unknown[]) => buildApp(...(args as [])),
}));

vi.mock("../../src/services/redis.client", () => ({
  getRedis: () => ({ ping: vi.fn(async () => "PONG") }),
  closeRedis: (...args: unknown[]) => closeRedis(...(args as [])),
}));

vi.mock("../../src/detection/ban.manager", () => ({
  syncAllBansFromBackend: vi.fn(async () => ({
    written: 0,
    serverTime: "now",
  })),
  getLastSyncServerTime: vi.fn(async () => null),
}));

vi.mock("../../src/services/backend.client", () => ({
  fetchAllServers: vi.fn(async () => ({
    servers: [
      { id: "srv-1", trackingId: "track-1" },
      { id: "srv-2", trackingId: "track-2" },
    ],
    serverTime: "now",
  })),
}));

vi.mock("../../src/wireguard/hub", () => ({
  initializeWireGuardHub: vi.fn(async () => ({
    initialized: true,
    interfaceName: "wg0",
    listenPort: 51820,
  })),
}));

vi.mock("../../src/wireguard/reconcile", () => ({
  startWireGuardReconciliation: vi.fn(() => ({ stop: reconcileStop })),
  stopWireGuardReconciliation: vi.fn(() => reconcileStop()),
  describeWireGuardError: (e: unknown) =>
    e instanceof Error ? e : new Error(String(e)),
}));

vi.mock("../../src/wireguard/monitor", () => ({
  startWireGuardMonitor: vi.fn(() => ({ stop: monitorStop })),
  stopWireGuardMonitor: vi.fn(() => monitorStop()),
}));

vi.mock("../../src/behavior/sender", () => ({
  startBehaviorSender: (...args: unknown[]) =>
    startBehaviorSender(...(args as [string[]])),
  stopBehaviorSender: (...args: unknown[]) =>
    stopBehaviorSender(...(args as [])),
  isBehaviorSenderActive: () => senderActive,
  getBehaviorSenderMetrics: () => ({
    deliveredBatches: 3,
    failedRetryableBatches: 0,
    droppedInvalidBatches: 0,
    recoveredBatches: 0,
    lockAcquisitionFailures: 0,
    executionFailures: 0,
    idleSessionsFinalized: 0,
    lastSuccessfulFlushAt: 1700000000000,
    pendingBatches: 0,
  }),
}));

vi.mock("../../src/logging/event-logger", () => ({
  flushEventLogger: (...args: unknown[]) => flushEventLogger(...(args as [])),
}));

const VALID_SECRET = "s".repeat(48);

async function loadServer(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import("../../src/server");
}

beforeEach(() => {
  order.length = 0;
  senderActive = false;
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("kill switch and secret validation", () => {
  it("disables the behavior module when the secret is missing", async () => {
    // Assigning an empty string keeps dotenv from re-injecting the .env value.
    process.env.BEHAVIOR_TRACKING_SECRET = "";
    vi.resetModules();
    const { config } = await import("../../src/config");
    expect(config.tracking.operational).toBe(false);
    expect(config.tracking.disabledReason).toMatch(/BEHAVIOR_TRACKING_SECRET/);
    expect(config.tracking.disabledReason).not.toContain(VALID_SECRET);
  });

  it("disables the behavior module when the kill switch is off", async () => {
    process.env.BEHAVIOR_TRACKING_ENABLED = "false";
    process.env.BEHAVIOR_TRACKING_SECRET = VALID_SECRET;
    vi.resetModules();
    const { config } = await import("../../src/config");
    expect(config.tracking.operational).toBe(false);
    expect(config.tracking.disabledReason).toMatch(
      /BEHAVIOR_TRACKING_ENABLED=false/,
    );
  });

  it("enables the behavior module with a strong secret", async () => {
    process.env.BEHAVIOR_TRACKING_ENABLED = "true";
    process.env.BEHAVIOR_TRACKING_SECRET = VALID_SECRET;
    vi.resetModules();
    const { config } = await import("../../src/config");
    expect(config.tracking.operational).toBe(true);
    expect(config.tracking.disabledReason).toBeNull();
  });

  it("disables the behavior module for a weak secret", async () => {
    process.env.BEHAVIOR_TRACKING_ENABLED = "true";
    process.env.BEHAVIOR_TRACKING_SECRET = "short";
    vi.resetModules();
    const { config } = await import("../../src/config");
    expect(config.tracking.operational).toBe(false);
  });

  it("never hardcodes a default secret", async () => {
    process.env.BEHAVIOR_TRACKING_SECRET = "";
    vi.resetModules();
    const { config } = await import("../../src/config");
    expect(config.tracking.secret).toBe("");
  });
});

describe("startup", () => {
  it("starts the sender once with the resolved server ids and tracking ids", async () => {
    const { startServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();

    expect(startBehaviorSender).toHaveBeenCalledTimes(1);
    expect(startBehaviorSender).toHaveBeenCalledWith(
      ["srv-1", "srv-2"],
      new Map([
        ["srv-1", "track-1"],
        ["srv-2", "track-2"],
      ]),
    );
    expect(order).toContain("sender.start");
  });

  it("does not start the sender when the module is disabled", async () => {
    const { startServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "false",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();

    expect(startBehaviorSender).not.toHaveBeenCalled();
  });

  it("does not start the sender with an invalid secret", async () => {
    const { startServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: "weak",
    });

    await startServer();

    expect(startBehaviorSender).not.toHaveBeenCalled();
  });

  it("still starts the Gateway when the behavior module is disabled", async () => {
    const { startServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "false",
      BEHAVIOR_TRACKING_SECRET: undefined,
    });

    await expect(startServer()).resolves.toBeUndefined();
    expect(buildApp).toHaveBeenCalled();
  });

  it("starts the behavior module before printing the banner so the reported state is accurate", async () => {
    const bannerLines: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        bannerLines.push(args.join(" "));
      });

    try {
      const { startServer } = await loadServer({
        BEHAVIOR_TRACKING_ENABLED: "true",
        BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
      });
      await startServer();
    } finally {
      logSpy.mockRestore();
    }

    // The banner line is indented; the [CONFIG] line is not.
    const banner = bannerLines.find((l) => l.startsWith("  Behavior Track:"));
    expect(banner).toBeDefined();
    expect(banner).toContain("running");
  });
});

describe("ordered shutdown", () => {
  it("stops intake, flushes behavior, then closes Redis last", async () => {
    const { startServer, shutdownServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();
    order.length = 0;

    await shutdownServer("SIGTERM");

    expect(order).toEqual([
      "app.close",
      "sender.stop",
      "wg.monitor.stop",
      "wg.reconcile.stop",
      "events.flush",
      "redis.close",
    ]);
  });

  it("closes the WireGuard monitor and reconciliation", async () => {
    const { startServer, shutdownServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();
    order.length = 0;

    await shutdownServer();

    expect(monitorStop).toHaveBeenCalled();
    expect(reconcileStop).toHaveBeenCalled();
  });

  it("is idempotent for repeated and concurrent calls", async () => {
    const { startServer, shutdownServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();
    order.length = 0;

    await Promise.all([
      shutdownServer("SIGINT"),
      shutdownServer("SIGTERM"),
      shutdownServer(),
    ]);
    await shutdownServer("SIGINT");

    expect(closeRedis).toHaveBeenCalledTimes(1);
    expect(stopBehaviorSender).toHaveBeenCalledTimes(1);
  });

  it("does not hang when the final flush never settles", async () => {
    stopBehaviorSender.mockImplementationOnce(
      () =>
        new Promise<void>(() => {
          /* never settles */
        }),
    );

    const { startServer, shutdownServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();

    const started = Date.now();
    await shutdownServer();
    const elapsed = Date.now() - started;

    // Bounded by BEHAVIOR_FLUSH_TIMEOUT_MS (5s), far below the 15s force exit.
    expect(elapsed).toBeLessThan(12_000);
    expect(closeRedis).toHaveBeenCalled();
  }, 20_000);

  it("skips the behavior flush entirely when the module was never started", async () => {
    const { startServer, shutdownServer } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "false",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    await startServer();
    order.length = 0;

    await shutdownServer();

    expect(stopBehaviorSender).not.toHaveBeenCalled();
    expect(order).toEqual([
      "app.close",
      "wg.monitor.stop",
      "wg.reconcile.stop",
      "events.flush",
      "redis.close",
    ]);
  });
});

describe("health status", () => {
  it("reports the module as disabled with a safe reason", async () => {
    const { getBehaviorStatus } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "false",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    const status = getBehaviorStatus();
    expect(status.enabled).toBe(false);
    expect(status.senderActive).toBe(false);
    expect(status.disabledReason).toMatch(/BEHAVIOR_TRACKING_ENABLED=false/);
  });

  it("reports the sender as inactive until it is actually started", async () => {
    const { getBehaviorStatus } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    expect(getBehaviorStatus().senderActive).toBe(false);
  });

  it("exposes flush state and backlog without secrets or visitor identities", async () => {
    const { getBehaviorStatus } = await loadServer({
      BEHAVIOR_TRACKING_ENABLED: "true",
      BEHAVIOR_TRACKING_SECRET: VALID_SECRET,
    });

    const status = getBehaviorStatus();
    expect(status.lastSuccessfulFlushAt).toBe(1700000000000);
    expect(status.pendingBatches).toBe(0);
    expect(JSON.stringify(status)).not.toContain(VALID_SECRET);
  });
});
