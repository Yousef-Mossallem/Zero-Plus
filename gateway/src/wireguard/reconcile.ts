// gateway/src/wireguard/reconcile.ts
// ======================================================
// ZERO PLUS GATEWAY — WireGuard Peer Reconciliation
// ======================================================
//
// Backend database  -> desired peers
// WireGuard iface   -> actual peers
// This module converges actual state onto desired state.
//
// Destructive-operation safeguards:
//   - Removals only run after a fully validated Backend response.
//   - Removals only run after the actual interface state was read.
//   - Removals are skipped entirely if any add failed in this run.
//   - A failed/invalid request is NEVER treated as an empty peer list.
//
// Importing this module never starts a timer.
// ======================================================

import axios from "axios";

import { config } from "../config";
import {
  addPeer,
  listPeers,
  redactWireGuardSecrets,
  removePeer,
  validateHostIpInSubnet,
  validateWireGuardKey,
  WireGuardPeerError,
  type PeerManagerOptions,
  type WireGuardPeerRecord,
} from "./peers";

// ------------------------------------------------------
// Shared Backend Connection Helpers
// (also consumed by monitor.ts and peers.routes.ts)
// ------------------------------------------------------

export interface BackendHttpRequest {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  body?: unknown;
}

export interface BackendHttpResponse {
  status: number;
  bodyText: string;
}

export type BackendHttpTransport = (
  request: BackendHttpRequest,
) => Promise<BackendHttpResponse>;

export interface WireGuardModuleLogger {
  info: (message: string, context?: Record<string, unknown>) => void;
  warn: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
}

export interface BackendConnectionOptions {
  backendUrl?: string;
  backendSecret?: string;
  timeoutMs?: number;
  transport?: BackendHttpTransport;
  logger?: WireGuardModuleLogger;
}

export interface ResolvedBackendConnection {
  baseUrl: string;
  secret: string;
  timeoutMs: number;
  transport: BackendHttpTransport;
  logger: WireGuardModuleLogger;
}

const DEFAULT_BACKEND_TIMEOUT_MS = 5_000;
const MIN_BACKEND_TIMEOUT_MS = 500;

export function readEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function readEnvBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return ["true", "1", "yes", "on"].includes(raw);
}

export function createModuleLogger(prefix: string): WireGuardModuleLogger {
  return {
    info: (message, context) =>
      console.log(`${prefix} ${message}`, context ?? ""),
    warn: (message, context) =>
      console.warn(`${prefix} ${message}`, context ?? ""),
    error: (message, context) =>
      console.error(`${prefix} ${message}`, context ?? ""),
  };
}

export function describeWireGuardError(err: unknown): {
  code: string;
  message: string;
} {
  if (err instanceof WireGuardReconcileError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof WireGuardPeerError) {
    return { code: err.code, message: redactWireGuardSecrets(err.message) };
  }
  if (err instanceof Error) {
    return {
      code: "INTERNAL_ERROR",
      message: redactWireGuardSecrets(err.message),
    };
  }
  return { code: "INTERNAL_ERROR", message: "Unknown error" };
}

/** Guarantees the shared secret cannot reach results or logs via an error message. */
export function redactBackendSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted-secret]") : text;
}

/**
 * Outgoing Gateway -> Backend secret.
 * The Backend's `authenticateGateway` compares X-Gateway-Key against its own
 * GATEWAY_SECRET, so the Gateway must send the matching value. The existing
 * Gateway convention (services/backend.client.ts) is config.backend.internalSecret
 * (GATEWAY_INTERNAL_SECRET), which is documented to equal Backend GATEWAY_SECRET.
 */
export function resolveBackendSharedSecret(override?: string): string {
  const secret = (
    override ??
    process.env.WG_BACKEND_SECRET ??
    config.backend.internalSecret ??
    ""
  ).trim();

  if (!secret) {
    throw new WireGuardReconcileError(
      "CONFIG_INVALID",
      "Backend shared secret is not configured (GATEWAY_INTERNAL_SECRET)",
    );
  }
  return secret;
}

export function resolveBackendBaseUrl(override?: string): string {
  const url = (
    override ??
    process.env.WG_BACKEND_URL ??
    config.backend.url ??
    ""
  ).trim();

  if (!url || !/^https?:\/\//i.test(url)) {
    throw new WireGuardReconcileError(
      "CONFIG_INVALID",
      "Backend internal URL is not configured (BACKEND_URL)",
    );
  }
  return url.replace(/\/+$/, "");
}

export const axiosBackendTransport: BackendHttpTransport = async (request) => {
  try {
    const res = await axios.request<string>({
      method: request.method,
      url: request.url,
      headers: request.headers,
      data: request.body,
      timeout: request.timeoutMs,
      responseType: "text",
      // Keep the raw body so malformed JSON is detectable instead of coerced.
      transformResponse: [(data: unknown) => data],
      validateStatus: () => true,
      maxRedirects: 0,
    });
    return {
      status: res.status,
      bodyText:
        typeof res.data === "string" ? res.data : String(res.data ?? ""),
    };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    // Never surface the axios error object: it carries the request headers.
    if (code === "ECONNABORTED" || code === "ETIMEDOUT") {
      throw new WireGuardReconcileError(
        "BACKEND_TIMEOUT",
        `Backend request timed out after ${request.timeoutMs}ms`,
      );
    }
    throw new WireGuardReconcileError(
      "BACKEND_UNAVAILABLE",
      `Backend request failed (${code ?? "network error"})`,
    );
  }
};

export function resolveBackendConnection(
  options: BackendConnectionOptions = {},
  loggerPrefix = "[WG]",
): ResolvedBackendConnection {
  const timeoutMs = Math.max(
    MIN_BACKEND_TIMEOUT_MS,
    options.timeoutMs ??
      readEnvInt(
        "WG_BACKEND_TIMEOUT_MS",
        config.backend.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS,
      ),
  );

  return {
    baseUrl: resolveBackendBaseUrl(options.backendUrl),
    secret: resolveBackendSharedSecret(options.backendSecret),
    timeoutMs,
    transport: options.transport ?? axiosBackendTransport,
    logger: options.logger ?? createModuleLogger(loggerPrefix),
  };
}

export function resolveWireGuardPeerOptions(
  overrides: PeerManagerOptions = {},
): PeerManagerOptions {
  return {
    interfaceName: overrides.interfaceName ?? process.env.WG_INTERFACE ?? "wg0",
    subnetCidr: overrides.subnetCidr ?? process.env.WG_TUNNEL_SUBNET,
    hubTunnelIp: overrides.hubTunnelIp ?? process.env.WG_HUB_TUNNEL_IP,
    timeoutMs:
      overrides.timeoutMs ?? readEnvInt("WG_COMMAND_TIMEOUT_MS", 10_000),
    wgPath: overrides.wgPath ?? null,
    commandRunner: overrides.commandRunner,
  };
}

// ------------------------------------------------------
// Errors
// ------------------------------------------------------

export type WireGuardReconcileErrorCode =
  | "CONFIG_INVALID"
  | "BACKEND_UNAVAILABLE"
  | "BACKEND_TIMEOUT"
  | "BACKEND_AUTH_FAILED"
  | "BACKEND_INVALID_RESPONSE"
  | "DESIRED_STATE_INVALID"
  | "WG_STATE_UNREADABLE"
  | "RECONCILE_BUSY"
  | "INTERNAL_ERROR";

export class WireGuardReconcileError extends Error {
  public readonly code: WireGuardReconcileErrorCode;

  constructor(code: WireGuardReconcileErrorCode, message: string) {
    super(message);
    this.name = "WireGuardReconcileError";
    this.code = code;
  }
}

// ------------------------------------------------------
// Types
// ------------------------------------------------------

/** Verified shape of GET /internal/gateway/peers -> data.peers[] */
export interface DesiredPeer {
  serverId: string;
  domain: string;
  publicKey: string;
  tunnelPeerIp: string;
  registeredAt: string | null;
}

export type ReconcilePhase = "fetch" | "validate" | "read" | "add" | "remove";

export interface ReconcileOperation {
  action: "added" | "removed" | "unchanged";
  publicKey: string;
  serverId: string | null;
  allowedIp: string | null;
  alreadyAbsent?: boolean;
}

export interface ReconcileErrorEntry {
  phase: ReconcilePhase;
  code: string;
  message: string;
  publicKey?: string;
  serverId?: string | null;
}

export interface ReconcileResult {
  success: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  desiredCount: number;
  actualCount: number;
  added: ReconcileOperation[];
  removed: ReconcileOperation[];
  unchanged: ReconcileOperation[];
  errors: ReconcileErrorEntry[];
  /** True when obsolete peers were left in place because an add failed. */
  removalsSkipped: boolean;
}

export interface ReconcileOptions extends BackendConnectionOptions {
  peerOptions?: PeerManagerOptions;
}

export interface ReconcileScheduleOptions extends ReconcileOptions {
  enabled?: boolean;
  intervalMs?: number;
  immediate?: boolean;
}

export interface ReconcileHandle {
  stop: () => void;
}

// ------------------------------------------------------
// Desired-State Validation
// ------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidDesired(message: string): never {
  throw new WireGuardReconcileError("DESIRED_STATE_INVALID", message);
}

/**
 * Validates the complete Backend response before any destructive change.
 * Reuses peers.ts key/subnet validation — no second validation system.
 */
export function parseDesiredPeers(
  payload: unknown,
  peerOptions: PeerManagerOptions,
): DesiredPeer[] {
  if (!isRecord(payload) || payload.success !== true) {
    throw new WireGuardReconcileError(
      "BACKEND_INVALID_RESPONSE",
      "Backend peer list response is not a success envelope",
    );
  }

  const data = payload.data;
  if (!isRecord(data) || !Array.isArray(data.peers)) {
    throw new WireGuardReconcileError(
      "BACKEND_INVALID_RESPONSE",
      "Backend peer list response is missing data.peers",
    );
  }

  const rawPeers = data.peers;
  const count = data.count;
  if (!Number.isInteger(count) || count !== rawPeers.length) {
    throw new WireGuardReconcileError(
      "BACKEND_INVALID_RESPONSE",
      "Backend peer list count does not match the returned peers (partial response)",
    );
  }

  const subnetCidr = peerOptions.subnetCidr?.trim();
  if (!subnetCidr) {
    throw new WireGuardReconcileError(
      "CONFIG_INVALID",
      "WG_TUNNEL_SUBNET must be configured before reconciling peers",
    );
  }

  const desired: DesiredPeer[] = [];
  const seenKeys = new Set<string>();
  const seenIps = new Map<string, string>();

  for (const raw of rawPeers) {
    if (!isRecord(raw)) invalidDesired("Peer entry is not an object");

    const serverId = raw.serverId;
    if (typeof serverId !== "string" || !serverId.trim()) {
      invalidDesired("Peer entry is missing a valid serverId");
    }

    const domain = raw.domain;
    if (typeof domain !== "string") {
      invalidDesired(`Peer ${serverId} is missing a domain`);
    }

    let publicKey: string;
    try {
      publicKey = validateWireGuardKey(String(raw.publicKey ?? ""));
    } catch {
      invalidDesired(`Peer ${serverId} has an invalid WireGuard public key`);
    }

    let tunnelPeerIp: string;
    try {
      tunnelPeerIp = validateHostIpInSubnet(
        String(raw.tunnelPeerIp ?? ""),
        subnetCidr,
        peerOptions.hubTunnelIp,
      );
    } catch (err) {
      invalidDesired(
        `Peer ${serverId} has an invalid tunnel IP: ${describeWireGuardError(err).message}`,
      );
    }

    const registeredAt = raw.registeredAt;
    if (
      registeredAt !== null &&
      (typeof registeredAt !== "string" ||
        !Number.isFinite(Date.parse(registeredAt)))
    ) {
      invalidDesired(`Peer ${serverId} has an invalid registeredAt timestamp`);
    }

    if (seenKeys.has(publicKey)) {
      invalidDesired(`Duplicate public key in Backend peer list: ${publicKey}`);
    }
    const ipOwner = seenIps.get(tunnelPeerIp);
    if (ipOwner !== undefined && ipOwner !== publicKey) {
      invalidDesired(
        `Conflicting tunnel IP ${tunnelPeerIp} assigned to multiple peers`,
      );
    }

    seenKeys.add(publicKey);
    seenIps.set(tunnelPeerIp, publicKey);
    desired.push({
      serverId: serverId.trim(),
      domain,
      publicKey,
      tunnelPeerIp,
      registeredAt: registeredAt as string | null,
    });
  }

  return desired;
}

// ------------------------------------------------------
// Reconciliation
// ------------------------------------------------------

function emptyResult(startedAt: Date): ReconcileResult {
  return {
    success: false,
    startedAt: startedAt.toISOString(),
    completedAt: startedAt.toISOString(),
    durationMs: 0,
    desiredCount: 0,
    actualCount: 0,
    added: [],
    removed: [],
    unchanged: [],
    errors: [],
    removalsSkipped: false,
  };
}

async function fetchDesiredPeers(
  connection: ResolvedBackendConnection,
  peerOptions: PeerManagerOptions,
): Promise<DesiredPeer[]> {
  const res = await connection.transport({
    method: "GET",
    url: `${connection.baseUrl}/internal/gateway/peers`,
    headers: {
      "X-Gateway-Key": connection.secret,
      Accept: "application/json",
      "User-Agent": "ZeroPlus-Gateway/1.0",
    },
    timeoutMs: connection.timeoutMs,
  });

  if (res.status === 401 || res.status === 403) {
    throw new WireGuardReconcileError(
      "BACKEND_AUTH_FAILED",
      `Backend rejected the Gateway key (HTTP ${res.status})`,
    );
  }
  if (res.status !== 200) {
    throw new WireGuardReconcileError(
      "BACKEND_UNAVAILABLE",
      `Backend peer list returned HTTP ${res.status}`,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(res.bodyText);
  } catch {
    throw new WireGuardReconcileError(
      "BACKEND_INVALID_RESPONSE",
      "Backend peer list returned invalid JSON",
    );
  }

  return parseDesiredPeers(payload, peerOptions);
}

async function executeReconcile(
  options: ReconcileOptions,
): Promise<ReconcileResult> {
  const startedAt = new Date();
  const result = emptyResult(startedAt);
  const logger = options.logger ?? createModuleLogger("[WG-RECONCILE]");
  let connection: ResolvedBackendConnection | null = null;

  try {
    connection = resolveBackendConnection(options, "[WG-RECONCILE]");
    const peerOptions = resolveWireGuardPeerOptions(options.peerOptions);

    const desired = await fetchDesiredPeers(connection, peerOptions);
    result.desiredCount = desired.length;

    let actual: WireGuardPeerRecord[];
    try {
      actual = await listPeers(peerOptions);
    } catch (err) {
      const described = describeWireGuardError(err);
      throw new WireGuardReconcileError(
        "WG_STATE_UNREADABLE",
        `Could not read WireGuard interface state: ${described.message}`,
      );
    }
    result.actualCount = actual.length;

    const actualByKey = new Map(actual.map((peer) => [peer.publicKey, peer]));
    const desiredKeys = new Set(desired.map((peer) => peer.publicKey));

    // Step 3 — add missing peers / repair mismatched AllowedIPs.
    for (const peer of desired) {
      const allowedIp = `${peer.tunnelPeerIp}/32`;
      const existing = actualByKey.get(peer.publicKey);
      if (
        existing &&
        existing.allowedIps.length === 1 &&
        existing.allowedIps[0] === allowedIp
      ) {
        result.unchanged.push({
          action: "unchanged",
          publicKey: peer.publicKey,
          serverId: peer.serverId,
          allowedIp,
        });
        continue;
      }

      try {
        const added = await addPeer(
          { publicKey: peer.publicKey, tunnelIp: peer.tunnelPeerIp },
          peerOptions,
        );
        result.added.push({
          action: added.status === "added" ? "added" : "unchanged",
          publicKey: added.publicKey,
          serverId: peer.serverId,
          allowedIp: added.allowedIp,
        });
      } catch (err) {
        const described = describeWireGuardError(err);
        result.errors.push({
          phase: "add",
          code: described.code,
          message: described.message,
          publicKey: peer.publicKey,
          serverId: peer.serverId,
        });
        logger.warn("Failed to add WireGuard peer", {
          serverId: peer.serverId,
          code: described.code,
        });
      }
    }

    // Step 4 — remove obsolete peers, only after a clean add phase.
    const addFailed = result.errors.some((entry) => entry.phase === "add");
    if (addFailed) {
      result.removalsSkipped = true;
      logger.warn(
        "Skipping obsolete peer removal: one or more required peers could not be added",
      );
    } else {
      for (const peer of actual) {
        if (desiredKeys.has(peer.publicKey)) continue;
        try {
          const removed = await removePeer(peer.publicKey, peerOptions);
          result.removed.push({
            action: "removed",
            publicKey: removed.publicKey,
            serverId: null,
            allowedIp: peer.allowedIps[0] ?? null,
            alreadyAbsent: removed.alreadyAbsent,
          });
        } catch (err) {
          const described = describeWireGuardError(err);
          result.errors.push({
            phase: "remove",
            code: described.code,
            message: described.message,
            publicKey: peer.publicKey,
          });
          logger.warn("Failed to remove obsolete WireGuard peer", {
            code: described.code,
          });
        }
      }
    }

    result.success = result.errors.length === 0;
  } catch (err) {
    const described = describeWireGuardError(err);
    const phase: ReconcilePhase =
      described.code === "WG_STATE_UNREADABLE"
        ? "read"
        : described.code === "DESIRED_STATE_INVALID" ||
            described.code === "CONFIG_INVALID"
          ? "validate"
          : "fetch";
    result.errors.push({
      phase,
      code: described.code,
      message: redactBackendSecret(described.message, connection?.secret ?? ""),
    });
    result.success = false;
    logger.error("WireGuard reconciliation failed", {
      code: described.code,
      phase,
    });
  } finally {
    const completedAt = new Date();
    result.completedAt = completedAt.toISOString();
    result.durationMs = completedAt.getTime() - startedAt.getTime();
  }

  return result;
}

let activeRun: Promise<ReconcileResult> | null = null;

export function isWireGuardReconciliationRunning(): boolean {
  return activeRun !== null;
}

/**
 * Runs one reconciliation. Never starts a timer and never throws for
 * Backend/WireGuard failures — those are returned in `result.errors`.
 * A concurrent call returns a RECONCILE_BUSY result instead of overlapping.
 */
export async function reconcileWireGuardPeers(
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  if (activeRun) {
    const startedAt = new Date();
    const busy = emptyResult(startedAt);
    busy.errors.push({
      phase: "fetch",
      code: "RECONCILE_BUSY",
      message: "A reconciliation run is already in progress",
    });
    busy.completedAt = startedAt.toISOString();
    return busy;
  }

  const run = executeReconcile(options);
  activeRun = run;
  try {
    return await run;
  } finally {
    activeRun = null;
  }
}

// ------------------------------------------------------
// Periodic Scheduling
// ------------------------------------------------------

const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
const MIN_RECONCILE_INTERVAL_MS = 1_000;

let reconcileTimer: NodeJS.Timeout | null = null;

export function stopWireGuardReconciliation(): void {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
}

/**
 * Explicitly starts periodic reconciliation. Replaces any existing schedule.
 * Disabled by default (WG_RECONCILE_ENABLED) so importing/starting is opt-in.
 */
export function startWireGuardReconciliation(
  options: ReconcileScheduleOptions = {},
): ReconcileHandle {
  const logger = options.logger ?? createModuleLogger("[WG-RECONCILE]");
  stopWireGuardReconciliation();

  const enabled = options.enabled ?? readEnvBool("WG_RECONCILE_ENABLED", false);
  if (!enabled) {
    logger.info("Reconciliation disabled; no timer scheduled");
    return { stop: stopWireGuardReconciliation };
  }

  const intervalMs = Math.max(
    MIN_RECONCILE_INTERVAL_MS,
    options.intervalMs ??
      readEnvInt("WG_RECONCILE_INTERVAL_MS", DEFAULT_RECONCILE_INTERVAL_MS),
  );

  const tick = (): void => {
    void reconcileWireGuardPeers(options)
      .then((result) => {
        if (!result.success) {
          logger.warn("Reconciliation cycle reported errors", {
            errors: result.errors.length,
            removalsSkipped: result.removalsSkipped,
          });
        }
      })
      .catch((err: unknown) => {
        logger.error("Reconciliation cycle crashed", {
          code: describeWireGuardError(err).code,
        });
      });
  };

  if (options.immediate) tick();

  reconcileTimer = setInterval(tick, intervalMs);
  if (typeof reconcileTimer.unref === "function") reconcileTimer.unref();

  logger.info("Reconciliation scheduled", { intervalMs });
  return { stop: stopWireGuardReconciliation };
}
