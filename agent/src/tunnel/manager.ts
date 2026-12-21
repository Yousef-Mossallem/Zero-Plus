/**
 * src/tunnel/manager.ts
 * ==================================================================
 * Unified lifecycle facade for the Agent WireGuard tunnel.
 *
 * Responsibilities:
 *   - ensureUp(): validate enabled flag, bring up the interface via
 *     wireguard.ts idempotently, collect initial stats via stats.ts,
 *     and normalize failures into TunnelError.
 *   - down(): cleanly and idempotently tear down the interface on
 *     shutdown without hanging or crashing process exit.
 *   - status(): heartbeat-safe health & stats check that never throws
 *     and returns structured TunnelStatus immediately when disabled.
 *   - Concurrency/reentrancy guards to prevent overlapping up/down/status
 *     operations from racing on interface state.
 *
 * Consumers: src/index.ts, src/heartbeat/gather.ts
 * ==================================================================
 */

import type { AgentConfig } from "../config.js";
import { createLogger, type LogFields, type Logger } from "../logger.js";
import { provisionTunnel, type ProvisionErrorCode } from "./provision.js";
import {
  clearTunnelStatsCache,
  readTunnelStats,
  readTunnelStatsOrThrow,
  type NetFallback,
} from "./stats.js";
import {
  DEFAULT_WG_INTERFACE,
  TunnelError,
  resolveTunnelConfig,
  tunnelDisabledStatus,
  tunnelStatusToPayloadFields,
  type TunnelActionResult,
  type TunnelConfig,
  type TunnelErrorCode,
  type TunnelManagerOptions,
  type TunnelPayloadFields,
  type TunnelStatsOptions,
  type TunnelStatus,
} from "./types.js";
import {
  WireGuardController,
  classifyFailure,
  redactSecrets,
  type WireGuardActionResult,
  type WireGuardDiagnosis,
  type WireGuardLogger,
  type WireGuardOptions,
} from "./wireguard.js";

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

const DEFAULT_DOWN_TIMEOUT_MS = 5_000;
const DEFAULT_STATUS_MUTATION_WAIT_MS = 3_000;

// ------------------------------------------------------------------
// Public Types
// ------------------------------------------------------------------

export type TunnelLifecycleState =
  | "disabled"
  | "down"
  | "bringing_up"
  | "up"
  | "degraded"
  | "bringing_down"
  | "error";

export type TunnelErrorMetadata = {
  action: TunnelActionResult["action"];
  interfaceName: string;
  hint?: string | null;
  exitCode?: number | null;
  attempts?: number;
  command?: string | null;
};

export type TunnelErrorSnapshot = {
  code: TunnelErrorCode;
  message: string;
  causeMessage: string | null;
  at: string;
  action: TunnelActionResult["action"];
  hint: string | null;
};

export type TunnelManagerStatus = TunnelStatus & {
  enabled: boolean;
  state: TunnelLifecycleState;
  lastError: TunnelErrorSnapshot | null;
};

export type TunnelDownResult = TunnelActionResult & {
  alreadyInState: boolean;
  errorCode: TunnelErrorCode | null;
  dryRun: boolean;
  state: TunnelLifecycleState;
};

export type TunnelStatusCallOptions = {
  /** Optional net_counters fallback (e.g. from metrics collector) */
  fallback?: NetFallback;
  /** Bypass stats.ts short TTL cache */
  forceRefresh?: boolean;
};

export type TunnelManagerConfig = TunnelManagerOptions & {
  agentConfig?: AgentConfig;
  logger?: Logger;
  wireguard?: Omit<WireGuardOptions, "dryRun" | "logger">;
  /** Maximum time down() waits during shutdown before returning safely */
  downTimeoutMs?: number;
  /** Maximum time status() waits for an in-flight up/down mutation */
  statusMutationWaitMs?: number;
};

export type TunnelManagerSnapshot = {
  enabled: boolean;
  dryRun: boolean;
  state: TunnelLifecycleState;
  config: TunnelConfig;
  lastStatus: TunnelManagerStatus | null;
  lastError: TunnelErrorSnapshot | null;
  lastTransitionAt: string | null;
};

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toWireGuardLogger(log: Logger): WireGuardLogger {
  const toFields = (meta: unknown): LogFields | undefined => {
    if (meta === undefined || meta === null) return undefined;
    if (typeof meta === "object" && !Array.isArray(meta)) {
      return meta as LogFields;
    }
    return { detail: redactSecrets(String(meta)) };
  };

  return {
    debug: (msg, meta) => log.debug(redactSecrets(msg), toFields(meta)),
    info: (msg, meta) => log.info(redactSecrets(msg), toFields(meta)),
    warn: (msg, meta) => log.warn(redactSecrets(msg), toFields(meta)),
    error: (msg, meta) => log.error(redactSecrets(msg), toFields(meta)),
  };
}

type EnrichedTunnelError = TunnelError & {
  cause?: unknown;
  metadata?: TunnelErrorMetadata;
};

function attachErrorMetadata(
  error: TunnelError,
  cause: unknown,
  metadata: TunnelErrorMetadata,
): TunnelError {
  const enriched = error as EnrichedTunnelError;
  if (cause !== undefined) {
    enriched.cause = cause;
  }
  enriched.metadata = metadata;
  return error;
}

function normalizeTunnelError(
  err: unknown,
  metadata: TunnelErrorMetadata,
  contextPrefix?: string,
): TunnelError {
  if (err instanceof TunnelError) {
    const safeMsg = redactSecrets(err.message);
    const message =
      contextPrefix && !safeMsg.startsWith(contextPrefix)
        ? `${contextPrefix}: ${safeMsg}`
        : safeMsg;
    const safeCause = err.causeMessage
      ? redactSecrets(err.causeMessage)
      : undefined;
    const existingMeta = (err as EnrichedTunnelError).metadata;
    const normalized = new TunnelError(err.code, message, safeCause);
    return attachErrorMetadata(normalized, err, {
      ...metadata,
      hint: metadata.hint ?? existingMeta?.hint ?? null,
    });
  }

  const rawText = redactSecrets(errMsg(err));
  const nodeErr = err as NodeJS.ErrnoException | null;
  const spawnErrorCode =
    nodeErr && typeof nodeErr === "object" && typeof nodeErr.code === "string"
      ? nodeErr.code
      : null;
  const timedOut =
    /timed out|timeout/i.test(rawText) || spawnErrorCode === "ETIMEDOUT";
  const classified = classifyFailure(rawText, { timedOut, spawnErrorCode });
  const code: TunnelErrorCode =
    classified.code === "COMMAND_FAILED" && !timedOut && !spawnErrorCode
      ? "UNKNOWN"
      : classified.code;
  const message = contextPrefix ? `${contextPrefix}: ${rawText}` : rawText;
  const normalized = new TunnelError(code, message, rawText);
  return attachErrorMetadata(normalized, err, {
    ...metadata,
    hint: metadata.hint ?? classified.hint,
  });
}

function errorFromActionResult(
  result: WireGuardActionResult,
  interfaceName: string,
): TunnelError {
  const code: TunnelErrorCode = result.errorCode ?? "COMMAND_FAILED";
  const message = redactSecrets(result.message);
  const causeParts: string[] = [];
  if (result.output) causeParts.push(redactSecrets(result.output));
  if (result.hint) causeParts.push(`hint: ${result.hint}`);
  if (result.exitCode !== null) causeParts.push(`exitCode=${result.exitCode}`);
  const causeMessage =
    causeParts.length > 0 ? causeParts.join(" | ") : undefined;

  const err = new TunnelError(code, message, causeMessage);
  return attachErrorMetadata(err, undefined, {
    action: result.action,
    interfaceName,
    hint: result.hint,
    exitCode: result.exitCode,
    attempts: result.attempts,
    command: result.command,
  });
}

function toErrorSnapshot(
  err: TunnelError,
  action: TunnelActionResult["action"],
): TunnelErrorSnapshot {
  const meta = (err as EnrichedTunnelError).metadata;
  return {
    code: err.code,
    message: redactSecrets(err.message),
    causeMessage: err.causeMessage ? redactSecrets(err.causeMessage) : null,
    at: nowIso(),
    action: meta?.action ?? action,
    hint: meta?.hint ?? null,
  };
}

function mapProvisionErrorCode(
  code: ProvisionErrorCode | null,
): TunnelErrorCode {
  switch (code) {
    case "CONFIG_MISSING":
      return "CONFIG_MISSING";
    case "FS_ERROR":
      return "PERMISSION_DENIED";
    case "WG_START_FAILED":
      return "COMMAND_FAILED";
    default:
      return "UNKNOWN";
  }
}

function classifyStatsDetail(detail: string | null): TunnelErrorCode {
  if (!detail) return "UNKNOWN";
  const d = detail.toLowerCase();
  if (d.includes("not installed") || d.includes("not found in path")) {
    return "WG_NOT_INSTALLED";
  }
  if (d.includes("permission denied")) return "PERMISSION_DENIED";
  if (d.includes("timed out")) return "TIMEOUT";
  if (d.includes("does not exist")) return "INTERFACE_MISSING";
  if (d.includes("failed to parse")) return "PARSE_FAILED";
  if (d.includes("invalid interface name")) return "CONFIG_MISSING";
  return "COMMAND_FAILED";
}

async function waitBounded(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new TunnelError(
              "TIMEOUT",
              `${label} timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Convert AgentConfig (from src/config.ts) into TunnelConfig.
 */
export function tunnelConfigFromAgentConfig(cfg: AgentConfig): TunnelConfig {
  return resolveTunnelConfig({
    enabled: cfg.tunnelEnabled,
    interfaceName: cfg.wgInterface,
    configPath: cfg.wgConfigPath,
    peerIp: cfg.tunnelPeerIp,
  });
}

// ------------------------------------------------------------------
// TunnelManager
// ------------------------------------------------------------------

export class TunnelManager {
  private readonly cfg: TunnelConfig;
  private readonly agentConfig: AgentConfig | null;
  private readonly wireguardOpts:
    Omit<WireGuardOptions, "dryRun" | "logger"> | undefined;
  private readonly statsOpts: TunnelStatsOptions;
  private readonly dryRun: boolean;
  private readonly downTimeoutMs: number;
  private readonly statusMutationWaitMs: number;
  private readonly log: Logger;
  private readonly wg: WireGuardController;

  private state: TunnelLifecycleState;
  private provisioned = false;
  private lastStatus: TunnelManagerStatus | null = null;
  private lastError: TunnelErrorSnapshot | null = null;
  private lastTransitionAt: string | null = null;

  // Concurrency / reentrancy guards
  private mutationChain: Promise<void> = Promise.resolve();
  private pendingMutations = 0;
  private tailOp: "up" | "down" | null = null;
  private tailPromise: Promise<unknown> | null = null;
  private inflightStatus: Promise<TunnelManagerStatus> | null = null;

  constructor(options: TunnelManagerConfig) {
    this.cfg = resolveTunnelConfig(options.config);
    this.agentConfig = options.agentConfig ?? null;
    this.wireguardOpts = options.wireguard;
    this.dryRun = options.dryRun === true;
    this.downTimeoutMs = Math.max(
      500,
      options.downTimeoutMs ?? DEFAULT_DOWN_TIMEOUT_MS,
    );
    this.statusMutationWaitMs = Math.max(
      0,
      options.statusMutationWaitMs ?? DEFAULT_STATUS_MUTATION_WAIT_MS,
    );
    this.statsOpts = {
      ...options.stats,
      interfaceName:
        options.stats?.interfaceName?.trim() || this.cfg.interfaceName,
    };

    const baseLogger = options.logger ?? createLogger("tunnel.manager");
    this.log = baseLogger.withComponent("tunnel.manager");

    this.wg = new WireGuardController(this.cfg, {
      ...options.wireguard,
      dryRun: this.dryRun,
      logger: toWireGuardLogger(this.log),
    });

    this.state = this.cfg.enabled ? "down" : "disabled";
  }

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  get interfaceName(): string {
    return this.cfg.interfaceName || DEFAULT_WG_INTERFACE;
  }

  /**
   * Ensure the WireGuard tunnel is up when enabled in config.
   * - If disabled, returns an inactive disabled status without throwing or running wg.
   * - If enabled, brings up the interface idempotently, collects stats, and throws
   *   a normalized TunnelError on failure.
   */
  ensureUp(): Promise<TunnelManagerStatus> {
    if (this.tailOp === "up" && this.tailPromise) {
      return this.tailPromise as Promise<TunnelManagerStatus>;
    }
    return this.enqueueMutation("up", () => this.doEnsureUp());
  }

  /**
   * Cleanly tear down the WireGuard interface.
   * Safe to call multiple times, when disabled, or during shutdown; bounded by
   * downTimeoutMs and never throws so process exit cannot hang or crash.
   */
  down(): Promise<TunnelDownResult> {
    if (this.tailOp === "down" && this.tailPromise) {
      return this.tailPromise as Promise<TunnelDownResult>;
    }
    return this.enqueueCoalescedDown();
  }

  /**
   * Read current tunnel status and stats for heartbeat ticks or diagnostics.
   * Never throws unhandled rejections.
   */
  status(options: TunnelStatusCallOptions = {}): Promise<TunnelManagerStatus> {
    if (!this.cfg.enabled) {
      return Promise.resolve(this.buildDisabledStatus(true));
    }

    if (this.inflightStatus && !options.forceRefresh) {
      return this.inflightStatus;
    }

    const run = this.doStatus(options).finally(() => {
      if (this.inflightStatus === run) {
        this.inflightStatus = null;
      }
    });
    this.inflightStatus = run;
    return run;
  }

  /**
   * Reload peer configuration without dropping the tunnel (Linux only).
   * Throws normalized TunnelError on failure when enabled.
   */
  reload(
    opts: { fallbackToRestart?: boolean } = {},
  ): Promise<TunnelActionResult> {
    return this.enqueueMutation(null, () =>
      this.doReload(opts.fallbackToRestart === true),
    );
  }

  /**
   * Run WireGuard environment/config diagnostics.
   */
  diagnose(): Promise<WireGuardDiagnosis> {
    return this.wg.diagnose();
  }

  /**
   * Return the latest tracked manager state snapshot without invoking commands.
   */
  getState(): TunnelManagerSnapshot {
    return {
      enabled: this.cfg.enabled,
      dryRun: this.dryRun,
      state: this.state,
      config: { ...this.cfg },
      lastStatus: this.lastStatus,
      lastError: this.lastError,
      lastTransitionAt: this.lastTransitionAt,
    };
  }

  /**
   * Convert a TunnelStatus into heartbeat payload fields.
   */
  toPayloadFields(status?: TunnelStatus): TunnelPayloadFields {
    const resolved =
      status ?? this.lastStatus ?? this.buildDisabledStatus(false);
    return tunnelStatusToPayloadFields(resolved);
  }

  // ------------------------------------------------------------------
  // Mutation Queue / Concurrency Guards
  // ------------------------------------------------------------------

  private enqueueMutation<T>(
    opTag: "up" | "down" | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.pendingMutations += 1;
    const run = this.mutationChain.then(fn, fn);
    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    );

    if (opTag !== null) {
      this.tailOp = opTag;
      this.tailPromise = run;
    } else {
      this.tailOp = null;
      this.tailPromise = null;
    }

    return run.finally(() => {
      this.pendingMutations = Math.max(0, this.pendingMutations - 1);
      if (this.tailPromise === run) {
        this.tailOp = null;
        this.tailPromise = null;
      }
    });
  }

  private enqueueCoalescedDown(): Promise<TunnelDownResult> {
    const deadline = Date.now() + this.downTimeoutMs;
    const prevChain = this.mutationChain;
    this.pendingMutations += 1;

    const run = (async (): Promise<TunnelDownResult> => {
      const preWaitBudget = Math.max(
        250,
        Math.min(this.downTimeoutMs - 250, deadline - Date.now()),
      );
      const drained = await waitBounded(prevChain, preWaitBudget);
      if (!drained) {
        this.log.warn(
          "previous tunnel operation did not finish before shutdown budget; proceeding with down",
          {
            interface: this.interfaceName,
            waitMs: preWaitBudget,
          },
        );
      }
      const remaining = Math.max(250, deadline - Date.now());
      return this.doDown(remaining);
    })();

    this.mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    this.tailOp = "down";
    this.tailPromise = run;

    return run.finally(() => {
      this.pendingMutations = Math.max(0, this.pendingMutations - 1);
      if (this.tailPromise === run) {
        this.tailOp = null;
        this.tailPromise = null;
      }
    });
  }

  // ------------------------------------------------------------------
  // Internal Lifecycle Implementations
  // ------------------------------------------------------------------

  private async doEnsureUp(): Promise<TunnelManagerStatus> {
    if (!this.cfg.enabled) {
      return this.buildDisabledStatus(true);
    }

    const iface = this.interfaceName;
    this.transition("bringing_up", "bringing up WireGuard tunnel", {
      interface: iface,
      dryRun: this.dryRun,
      configPathSet: Boolean(this.cfg.configPath),
    });

    if (this.agentConfig && !this.provisioned) {
      const prov = await provisionTunnel({
        config: this.agentConfig,
        logger: this.log,
        dryRun: this.dryRun,
        wireguard: this.wireguardOpts,
        skipUp: true,
      });

      if (!prov.ok) {
        const mappedCode = mapProvisionErrorCode(prov.errorCode);
        const provErr = new TunnelError(
          mappedCode,
          redactSecrets(`tunnel provisioning failed: ${prov.message}`),
          prov.errorCode ?? undefined,
        );
        const enriched = attachErrorMetadata(provErr, undefined, {
          action: "up",
          interfaceName: iface,
        });
        this.recordError("up", enriched);
        throw enriched;
      }

      if (prov.configPath) {
        this.cfg.configPath = prov.configPath;
      }
      if (prov.tunnelIp) {
        this.cfg.peerIp = prov.tunnelIp;
      }
      this.provisioned = true;
    }

    let upResult: WireGuardActionResult;
    try {
      upResult = await this.wg.up();
    } catch (err) {
      const normalized = normalizeTunnelError(
        err,
        { action: "up", interfaceName: iface },
        `failed to bring up interface ${iface}`,
      );
      this.recordError("up", normalized);
      throw normalized;
    }

    if (!upResult.ok) {
      const normalized = errorFromActionResult(upResult, iface);
      this.recordError("up", normalized);
      throw normalized;
    }

    if (upResult.warnings.length > 0) {
      this.log.warn("wireguard up warnings", {
        interface: iface,
        warnings: upResult.warnings.map(redactSecrets),
      });
    }

    clearTunnelStatsCache();

    if (this.dryRun) {
      this.lastError = null;
      const status = this.attachManagerFields(
        {
          ...tunnelDisabledStatus(iface),
          tunnelUp: false,
          tunnelPeerIp: this.cfg.peerIp,
          detail: upResult.message,
          source: "config",
        },
        "up",
      );
      this.transition("up", "tunnel dry-run up complete", {
        interface: iface,
        dryRun: true,
      });
      this.lastStatus = status;
      return status;
    }

    let stats: TunnelStatus;
    try {
      stats = await readTunnelStatsOrThrow(this.statsOpts);
    } catch (err) {
      const normalized = normalizeTunnelError(
        err,
        { action: "status", interfaceName: iface },
        `interface ${iface} came up but initial stats check failed`,
      );
      this.recordError("status", normalized);
      throw normalized;
    }

    const enriched = this.withConfiguredPeerIp(stats);
    this.lastError = null;
    const nextState: TunnelLifecycleState = enriched.tunnelUp
      ? enriched.healthy
        ? "up"
        : "degraded"
      : "degraded";
    const managed = this.attachManagerFields(enriched, nextState);
    this.lastStatus = managed;

    this.transition(
      nextState,
      nextState === "up"
        ? "WireGuard tunnel is up and healthy"
        : "WireGuard tunnel interface is up (awaiting healthy handshake)",
      {
        interface: iface,
        alreadyInState: upResult.alreadyInState,
        attempts: upResult.attempts,
        durationMs: upResult.durationMs,
        healthy: managed.healthy,
        detail: managed.detail,
        peerIp: managed.tunnelPeerIp,
      },
    );

    return managed;
  }

  private async doDown(timeoutMs: number): Promise<TunnelDownResult> {
    const startedAt = Date.now();
    const iface = this.interfaceName;

    if (!this.cfg.enabled) {
      const disabled = this.state !== "disabled";
      this.transition("disabled", "tunnel is disabled; skipping down", {
        interface: iface,
      });
      if (disabled) {
        this.lastStatus = this.buildDisabledStatus(false);
      }
      return {
        ok: true,
        action: "down",
        message: "tunnel is disabled in config",
        exitCode: null,
        durationMs: Date.now() - startedAt,
        at: nowIso(),
        alreadyInState: true,
        errorCode: null,
        dryRun: this.dryRun,
        state: this.state,
      };
    }

    this.transition("bringing_down", "bringing down WireGuard tunnel", {
      interface: iface,
      dryRun: this.dryRun,
    });

    try {
      const res = await runWithTimeout(
        () => this.wg.down(),
        timeoutMs,
        `wireguard down (${iface})`,
      );

      clearTunnelStatsCache();

      if (res.warnings.length > 0) {
        this.log.warn("wireguard down warnings", {
          interface: iface,
          warnings: res.warnings.map(redactSecrets),
        });
      }

      if (res.ok) {
        this.lastError = null;
        this.transition(
          "down",
          res.alreadyInState
            ? "WireGuard tunnel was already down"
            : "WireGuard tunnel brought down",
          {
            interface: iface,
            alreadyInState: res.alreadyInState,
            durationMs: res.durationMs,
            dryRun: res.dryRun,
          },
        );
        this.lastStatus = this.attachManagerFields(
          {
            ...tunnelDisabledStatus(iface),
            tunnelPeerIp: this.cfg.peerIp,
            detail: res.message,
            source: res.dryRun ? "config" : "wg_quick",
          },
          "down",
        );
        return {
          ok: true,
          action: "down",
          message: res.message,
          exitCode: res.exitCode,
          durationMs: Date.now() - startedAt,
          at: res.at,
          alreadyInState: res.alreadyInState,
          errorCode: null,
          dryRun: res.dryRun,
          state: this.state,
        };
      }

      const normalized = errorFromActionResult(res, iface);
      this.recordError("down", normalized, "warn");
      return {
        ok: false,
        action: "down",
        message: normalized.message,
        exitCode: res.exitCode,
        durationMs: Date.now() - startedAt,
        at: res.at,
        alreadyInState: false,
        errorCode: normalized.code,
        dryRun: res.dryRun,
        state: this.state,
      };
    } catch (err) {
      clearTunnelStatsCache();
      const normalized = normalizeTunnelError(
        err,
        { action: "down", interfaceName: iface },
        `failed to bring down interface ${iface}`,
      );
      this.recordError("down", normalized, "warn");
      return {
        ok: false,
        action: "down",
        message: normalized.message,
        exitCode: null,
        durationMs: Date.now() - startedAt,
        at: nowIso(),
        alreadyInState: false,
        errorCode: normalized.code,
        dryRun: this.dryRun,
        state: this.state,
      };
    }
  }

  private async doStatus(
    options: TunnelStatusCallOptions,
  ): Promise<TunnelManagerStatus> {
    if (!this.cfg.enabled) {
      return this.buildDisabledStatus(true);
    }

    if (this.pendingMutations > 0 && this.statusMutationWaitMs > 0) {
      await waitBounded(this.mutationChain, this.statusMutationWaitMs);
    }

    const iface = this.interfaceName;

    if (this.dryRun) {
      const current = this.lastStatus;
      const status = this.attachManagerFields(
        {
          ...tunnelDisabledStatus(iface),
          tunnelUp: current?.tunnelUp ?? false,
          tunnelPeerIp: this.cfg.peerIp,
          detail: current?.detail ?? "dry-run mode — wg stats skipped",
          source: "config",
        },
        this.state,
      );
      this.lastStatus = status;
      return status;
    }

    try {
      if (options.forceRefresh) {
        clearTunnelStatsCache();
      }

      const raw = await readTunnelStats(this.statsOpts, options.fallback);
      const stats = this.withConfiguredPeerIp(raw);

      if (stats.tunnelUp) {
        this.lastError = null;
        const nextState: TunnelLifecycleState = stats.healthy
          ? "up"
          : "degraded";
        this.transition(
          nextState,
          nextState === "up"
            ? "tunnel status healthy"
            : "tunnel status degraded",
          {
            interface: iface,
            detail: stats.detail,
            handshakeAgeSec: stats.lastHandshakeAgeSec,
            source: stats.source,
          },
        );
        const managed = this.attachManagerFields(stats, nextState);
        this.lastStatus = managed;
        return managed;
      }

      // Interface is not up: distinguish clean "down" vs command/stat failure
      const isCleanMissing =
        stats.source === "wg_show" &&
        typeof stats.detail === "string" &&
        /does not exist/i.test(stats.detail);

      if (isCleanMissing) {
        this.lastError = null;
        this.transition("down", "tunnel interface is down", {
          interface: iface,
          detail: stats.detail,
        });
        const managed = this.attachManagerFields(stats, "down");
        this.lastStatus = managed;
        return managed;
      }

      const code = classifyStatsDetail(stats.detail);
      const normalized = new TunnelError(
        code,
        redactSecrets(stats.detail ?? `tunnel ${iface} status unavailable`),
      );
      const nextState: TunnelLifecycleState =
        stats.source === "net_counters" ? "degraded" : "error";
      this.recordError("status", normalized, "warn", nextState);
      const managed = this.attachManagerFields(stats, this.state);
      this.lastStatus = managed;
      return managed;
    } catch (err) {
      const normalized = normalizeTunnelError(
        err,
        { action: "status", interfaceName: iface },
        `failed to collect tunnel status for ${iface}`,
      );
      this.recordError("status", normalized, "warn", "error");
      const fallbackStatus = tunnelDisabledStatus(iface);
      const managed = this.attachManagerFields(
        {
          ...fallbackStatus,
          tunnelPeerIp: this.cfg.peerIp,
          detail: normalized.message,
          source: "unknown",
        },
        "error",
      );
      this.lastStatus = managed;
      return managed;
    }
  }

  private async doReload(
    fallbackToRestart: boolean,
  ): Promise<TunnelActionResult> {
    const iface = this.interfaceName;
    if (!this.cfg.enabled) {
      const err = new TunnelError("DISABLED", "cannot reload disabled tunnel");
      this.recordError("reload", err, "warn", "disabled");
      throw err;
    }

    let res: WireGuardActionResult;
    try {
      res = await this.wg.reload({ fallbackToRestart });
    } catch (err) {
      clearTunnelStatsCache();
      const normalized = normalizeTunnelError(
        err,
        { action: "reload", interfaceName: iface },
        `failed to reload configuration for ${iface}`,
      );
      this.recordError("reload", normalized);
      throw normalized;
    }
    clearTunnelStatsCache();
    if (!res.ok) {
      const normalized = errorFromActionResult(res, iface);
      this.recordError("reload", normalized);
      throw normalized;
    }
    this.lastError = null;
    this.log.info("tunnel configuration reloaded", {
      interface: iface,
      durationMs: res.durationMs,
    });
    return res;
  }

  // ------------------------------------------------------------------
  // State & Logging Helpers
  // ------------------------------------------------------------------

  private buildDisabledStatus(logTransition: boolean): TunnelManagerStatus {
    this.lastError = null;
    if (logTransition) {
      this.transition("disabled", "tunnel disabled in config", {
        interface: null,
      });
    }
    const base = tunnelDisabledStatus(null);
    const status: TunnelManagerStatus = {
      ...base,
      detail: "tunnel disabled in config",
      enabled: false,
      state: "disabled",
      lastError: null,
    };
    this.lastStatus = status;
    return status;
  }

  private withConfiguredPeerIp(status: TunnelStatus): TunnelStatus {
    if (status.tunnelPeerIp || !this.cfg.peerIp) return status;
    return {
      ...status,
      tunnelPeerIp: this.cfg.peerIp,
    };
  }

  private attachManagerFields(
    status: TunnelStatus,
    state: TunnelLifecycleState,
  ): TunnelManagerStatus {
    return {
      ...status,
      enabled: this.cfg.enabled,
      state,
      lastError: this.lastError,
    };
  }

  private transition(
    next: TunnelLifecycleState,
    msg: string,
    fields?: LogFields,
  ): void {
    const changed = this.state !== next;
    this.state = next;
    if (changed) {
      this.lastTransitionAt = nowIso();
    }

    if (!changed) {
      this.log.debug(msg, { state: next, ...fields });
      return;
    }

    if (next === "degraded") {
      this.log.warn(msg, { state: next, ...fields });
    } else if (next === "error") {
      this.log.error(msg, { state: next, ...fields });
    } else {
      this.log.info(msg, { state: next, ...fields });
    }
  }

  private recordError(
    action: TunnelActionResult["action"],
    err: TunnelError,
    level: "warn" | "error" = "error",
    state: TunnelLifecycleState = "error",
  ): void {
    const prev = this.lastError;
    const snapshot = toErrorSnapshot(err, action);
    const errorChanged =
      !prev || prev.code !== snapshot.code || prev.message !== snapshot.message;
    const stateChanged = this.state !== state;

    this.lastError = snapshot;
    this.state = state;
    if (stateChanged) {
      this.lastTransitionAt = snapshot.at;
    }

    const fields: LogFields = {
      state,
      action,
      interface: this.interfaceName,
      code: snapshot.code,
      message: snapshot.message,
      ...(snapshot.causeMessage ? { cause: snapshot.causeMessage } : {}),
      ...(snapshot.hint ? { hint: snapshot.hint } : {}),
    };

    if (!stateChanged && !errorChanged) {
      this.log.debug(`tunnel ${action} still failing`, fields);
      return;
    }

    if (level === "warn") {
      this.log.warn(`tunnel ${action} failed`, fields);
    } else {
      this.log.error(`tunnel ${action} failed`, fields);
    }
  }
}

// ------------------------------------------------------------------
// Factories & Re-exports
// ------------------------------------------------------------------

export function createTunnelManager(
  options: TunnelManagerConfig,
): TunnelManager {
  return new TunnelManager(options);
}

export function createTunnelManagerFromAgentConfig(
  agentConfig: AgentConfig,
  options: Omit<TunnelManagerConfig, "config"> = {},
): TunnelManager {
  return new TunnelManager({
    ...options,
    agentConfig,
    config: tunnelConfigFromAgentConfig(agentConfig),
  });
}

export { TunnelError, tunnelStatusToPayloadFields };

export default {
  TunnelManager,
  TunnelError,
  createTunnelManager,
  createTunnelManagerFromAgentConfig,
  tunnelConfigFromAgentConfig,
  tunnelStatusToPayloadFields,
};
