// gateway/src/wireguard/monitor.ts
// ======================================================
// ZERO PLUS GATEWAY — WireGuard Peer Status Monitor
// ======================================================
//
// WireGuard Hub -> Backend database.
//
// Reports authoritative tunnel state (handshake + RX/TX counters) so the
// Backend does not have to infer connectivity from Agent heartbeats alone.
// This is tunnel status only — it says nothing about Agent application health.
//
// Importing this module never starts a timer.
// ======================================================

import {
  classifyPeerConnection,
  listPeers,
  type PeerConnectionState,
  type PeerManagerOptions,
  type WireGuardPeerRecord,
} from "./peers";
import {
  createModuleLogger,
  describeWireGuardError,
  readEnvBool,
  readEnvInt,
  redactBackendSecret,
  resolveBackendConnection,
  resolveWireGuardPeerOptions,
  type BackendConnectionOptions,
  type ResolvedBackendConnection,
} from "./reconcile";

// ------------------------------------------------------
// Backend Contract
// ------------------------------------------------------

/**
 * Exact body accepted by `hubPeerStatusBodySchema`
 * (backend/src/modules/agents/agents.schema.ts) — `.strict()`, one peer per call.
 *
 * `serverId` is intentionally omitted: WireGuard only knows public keys and the
 * Backend resolves the Server by `tunnelPublicKey`. A guessed serverId would
 * trigger SERVER_ID_MISMATCH (403).
 *
 * Counters are decimal strings: the schema accepts `string().regex(/^\d+$/)` and
 * converts with BigInt(), preserving values beyond Number.MAX_SAFE_INTEGER.
 */
export interface HubPeerStatusReport {
  publicKey: string;
  tunnelUp: boolean;
  lastHandshakeAgeSec: number | null;
  lastHandshakeAt: string | null;
  tunnelRxBytes: string;
  tunnelTxBytes: string;
}

export interface PeerReportOutcome {
  publicKey: string;
  connectionState: PeerConnectionState;
  tunnelUp: boolean;
  ok: boolean;
  statusCode: number | null;
  code: string | null;
  message: string | null;
}

export interface MonitorErrorEntry {
  phase: "read" | "report";
  code: string;
  message: string;
  publicKey?: string;
}

export interface MonitorResult {
  success: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  inspected: number;
  reported: number;
  failed: number;
  reports: PeerReportOutcome[];
  errors: MonitorErrorEntry[];
}

export interface MonitorOptions extends BackendConnectionOptions {
  peerOptions?: PeerManagerOptions;
  staleThresholdSec?: number;
}

export interface MonitorScheduleOptions extends MonitorOptions {
  enabled?: boolean;
  intervalMs?: number;
  immediate?: boolean;
}

export interface MonitorHandle {
  stop: () => void;
}

// ------------------------------------------------------
// Errors
// ------------------------------------------------------

export type WireGuardMonitorErrorCode = "WG_STATE_UNREADABLE" | "MONITOR_BUSY";

export class WireGuardMonitorError extends Error {
  public readonly code: WireGuardMonitorErrorCode;

  constructor(code: WireGuardMonitorErrorCode, message: string) {
    super(message);
    this.name = "WireGuardMonitorError";
    this.code = code;
  }
}

// ------------------------------------------------------
// Report Construction
// ------------------------------------------------------

const DEFAULT_STALE_HANDSHAKE_SEC = 180;

export function buildPeerStatusReport(
  peer: Pick<
    WireGuardPeerRecord,
    | "publicKey"
    | "latestHandshakeAt"
    | "latestHandshakeAgeSec"
    | "rxBytes"
    | "txBytes"
  >,
  connectionState: PeerConnectionState,
): HubPeerStatusReport {
  return {
    publicKey: peer.publicKey,
    tunnelUp: connectionState === "connected",
    lastHandshakeAgeSec: peer.latestHandshakeAgeSec,
    lastHandshakeAt: peer.latestHandshakeAt
      ? peer.latestHandshakeAt.toISOString()
      : null,
    tunnelRxBytes: peer.rxBytes.toString(),
    tunnelTxBytes: peer.txBytes.toString(),
  };
}

// ------------------------------------------------------
// Monitoring Cycle
// ------------------------------------------------------

interface ReportSendResult {
  ok: boolean;
  statusCode: number | null;
  code: string | null;
  message: string | null;
}

function emptyResult(startedAt: Date): MonitorResult {
  return {
    success: false,
    startedAt: startedAt.toISOString(),
    completedAt: startedAt.toISOString(),
    durationMs: 0,
    inspected: 0,
    reported: 0,
    failed: 0,
    reports: [],
    errors: [],
  };
}

async function reportPeer(
  report: HubPeerStatusReport,
  connection: ResolvedBackendConnection,
): Promise<ReportSendResult> {
  const res = await connection.transport({
    method: "POST",
    url: `${connection.baseUrl}/internal/gateway/peer-status`,
    headers: {
      "X-Gateway-Key": connection.secret,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "ZeroPlus-Gateway/1.0",
    },
    timeoutMs: connection.timeoutMs,
    body: report,
  });

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      statusCode: res.status,
      code: "BACKEND_AUTH_FAILED",
      message: `Backend rejected the Gateway key (HTTP ${res.status})`,
    };
  }

  if (res.status !== 200) {
    let backendCode: string | null = null;
    try {
      const parsed: unknown = JSON.parse(res.bodyText);
      if (parsed && typeof parsed === "object" && "code" in parsed) {
        const value = (parsed as { code?: unknown }).code;
        if (typeof value === "string") backendCode = value;
      }
    } catch {
      // Non-JSON error body: report the HTTP status only.
    }
    return {
      ok: false,
      statusCode: res.status,
      code: backendCode ?? `HTTP_${res.status}`,
      message: `Backend peer-status report returned HTTP ${res.status}`,
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(res.bodyText);
  } catch {
    return {
      ok: false,
      statusCode: res.status,
      code: "BACKEND_INVALID_RESPONSE",
      message: "Backend peer-status response was not valid JSON",
    };
  }

  const confirmed =
    typeof payload === "object" &&
    payload !== null &&
    (payload as { success?: unknown }).success === true;

  return confirmed
    ? { ok: true, statusCode: res.status, code: null, message: null }
    : {
        ok: false,
        statusCode: res.status,
        code: "BACKEND_INVALID_RESPONSE",
        message: "Backend peer-status response did not confirm success",
      };
}

async function executeMonitor(options: MonitorOptions): Promise<MonitorResult> {
  const startedAt = new Date();
  const result = emptyResult(startedAt);
  const logger = options.logger ?? createModuleLogger("[WG-MONITOR]");
  let connection: ResolvedBackendConnection | null = null;

  try {
    connection = resolveBackendConnection(options, "[WG-MONITOR]");
    const peerOptions = resolveWireGuardPeerOptions(options.peerOptions);
    const staleThresholdSec =
      options.staleThresholdSec ??
      readEnvInt("WG_STALE_HANDSHAKE_SEC", DEFAULT_STALE_HANDSHAKE_SEC);

    let peers: WireGuardPeerRecord[];
    try {
      // One `wg show <iface> dump` per cycle. getPeerStatus() re-runs that same
      // command for every peer, so its classification is applied to this read.
      peers = await listPeers(peerOptions);
    } catch (err) {
      throw new WireGuardMonitorError(
        "WG_STATE_UNREADABLE",
        `Could not read WireGuard interface state: ${describeWireGuardError(err).message}`,
      );
    }

    result.inspected = peers.length;

    // Sequential reporting bounds Backend load, and one peer's failure never
    // stops the remaining peers from being reported.
    for (const peer of peers) {
      const connectionState = classifyPeerConnection(peer, staleThresholdSec);
      const report = buildPeerStatusReport(peer, connectionState);
      const outcome: PeerReportOutcome = {
        publicKey: peer.publicKey,
        connectionState,
        tunnelUp: report.tunnelUp,
        ok: false,
        statusCode: null,
        code: null,
        message: null,
      };

      try {
        const sent = await reportPeer(report, connection);
        outcome.ok = sent.ok;
        outcome.statusCode = sent.statusCode;
        outcome.code = sent.code;
        outcome.message = sent.message;
      } catch (err) {
        const described = describeWireGuardError(err);
        outcome.code = described.code;
        outcome.message = redactBackendSecret(
          described.message,
          connection?.secret ?? "",
        );
      }

      result.reports.push(outcome);
      if (outcome.ok) {
        result.reported += 1;
      } else {
        result.failed += 1;
        result.errors.push({
          phase: "report",
          code: outcome.code ?? "INTERNAL_ERROR",
          message: outcome.message ?? "Peer status report failed",
          publicKey: peer.publicKey,
        });
        logger.warn("Failed to report WireGuard peer status", {
          code: outcome.code,
          statusCode: outcome.statusCode,
          connectionState,
        });
      }
    }

    result.success = result.errors.length === 0;
  } catch (err) {
    const described =
      err instanceof WireGuardMonitorError
        ? { code: err.code, message: err.message }
        : describeWireGuardError(err);
    result.errors.push({
      phase: "read",
      code: described.code,
      message: redactBackendSecret(described.message, connection?.secret ?? ""),
    });
    result.success = false;
    logger.error("WireGuard monitoring cycle failed", { code: described.code });
  } finally {
    const completedAt = new Date();
    result.completedAt = completedAt.toISOString();
    result.durationMs = completedAt.getTime() - startedAt.getTime();
  }

  return result;
}

let activeCycle: Promise<MonitorResult> | null = null;

export function isWireGuardMonitorRunning(): boolean {
  return activeCycle !== null;
}

/**
 * Runs one monitoring cycle. Never starts a timer. Concurrent calls return a
 * MONITOR_BUSY result rather than overlapping.
 */
export async function monitorWireGuardPeers(
  options: MonitorOptions = {},
): Promise<MonitorResult> {
  if (activeCycle) {
    const startedAt = new Date();
    const busy = emptyResult(startedAt);
    busy.errors.push({
      phase: "read",
      code: "MONITOR_BUSY",
      message: "A monitoring cycle is already in progress",
    });
    busy.completedAt = startedAt.toISOString();
    return busy;
  }

  const cycle = executeMonitor(options);
  activeCycle = cycle;
  try {
    return await cycle;
  } finally {
    activeCycle = null;
  }
}

// ------------------------------------------------------
// Periodic Scheduling
// ------------------------------------------------------

const DEFAULT_MONITOR_INTERVAL_MS = 30_000;
const MIN_MONITOR_INTERVAL_MS = 1_000;

let monitorTimer: NodeJS.Timeout | null = null;

export function stopWireGuardMonitor(): void {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}

/**
 * Explicitly starts periodic monitoring. Replaces any existing schedule.
 * Disabled by default (WG_MONITOR_ENABLED).
 */
export function startWireGuardMonitor(
  options: MonitorScheduleOptions = {},
): MonitorHandle {
  const logger = options.logger ?? createModuleLogger("[WG-MONITOR]");
  stopWireGuardMonitor();

  const enabled = options.enabled ?? readEnvBool("WG_MONITOR_ENABLED", false);
  if (!enabled) {
    logger.info("Monitoring disabled; no timer scheduled");
    return { stop: stopWireGuardMonitor };
  }

  const intervalMs = Math.max(
    MIN_MONITOR_INTERVAL_MS,
    options.intervalMs ??
      readEnvInt("WG_MONITOR_INTERVAL_MS", DEFAULT_MONITOR_INTERVAL_MS),
  );

  const tick = (): void => {
    void monitorWireGuardPeers(options)
      .then((result) => {
        logger.info("Monitoring cycle finished", {
          inspected: result.inspected,
          reported: result.reported,
          failed: result.failed,
        });
      })
      .catch((err: unknown) => {
        logger.error("Monitoring cycle crashed", {
          code: describeWireGuardError(err).code,
        });
      });
  };

  if (options.immediate) tick();

  monitorTimer = setInterval(tick, intervalMs);
  if (typeof monitorTimer.unref === "function") monitorTimer.unref();

  logger.info("Monitoring scheduled", { intervalMs });
  return { stop: stopWireGuardMonitor };
}
