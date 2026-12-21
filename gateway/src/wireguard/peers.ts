// gateway/src/wireguard/peers.ts
// ======================================================
// ZERO PLUS GATEWAY — Low-Level WireGuard Peer Manager
// ======================================================
//
// Security model:
//   - Never uses shell execution (spawn with explicit binary + args array)
//   - Validates interface names, WireGuard Base64 keys, and IPv4 CIDR hosts
//   - Enforces /32 per-peer AllowedIPs isolation (never full subnet)
//   - Never exposes private keys in logs or errors
// ======================================================

import { spawn } from "child_process";
import { constants as fsConstants } from "fs";
import { access } from "fs/promises";
import { isIPv4 } from "net";
import path from "path";

// ------------------------------------------------------
// Constants
// ------------------------------------------------------

const IFACE_RE = /^[A-Za-z0-9_=+.-]{1,15}$/;
const WIREGUARD_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const MAX_CAPTURE_CHARS = 64 * 1024;
const DEFAULT_STALE_HANDSHAKE_SEC = 180;

const EXTRA_BIN_DIRS = [
  "/usr/bin",
  "/usr/local/bin",
  "/usr/sbin",
  "/sbin",
  "/bin",
  "/usr/local/sbin",
];

// ------------------------------------------------------
// Error Classification
// ------------------------------------------------------

export type WireGuardPeerErrorCode =
  | "INVALID_INTERFACE"
  | "INVALID_PUBLIC_KEY"
  | "INVALID_TUNNEL_IP"
  | "IP_OUTSIDE_SUBNET"
  | "PEER_ALREADY_EXISTS"
  | "PEER_NOT_FOUND"
  | "INTERFACE_MISSING"
  | "WG_NOT_INSTALLED"
  | "PERMISSION_DENIED"
  | "TIMEOUT"
  | "PARSE_FAILED"
  | "COMMAND_FAILED";

export class WireGuardPeerError extends Error {
  public readonly code: WireGuardPeerErrorCode;
  public readonly details?: string | null;

  constructor(
    code: WireGuardPeerErrorCode,
    message: string,
    details?: string | null,
  ) {
    super(message);
    this.name = "WireGuardPeerError";
    this.code = code;
    this.details = details ?? null;
  }
}

// ------------------------------------------------------
// Types
// ------------------------------------------------------

export type PeerConnectionState = "never_connected" | "connected" | "stale";

export interface WireGuardPeerRecord {
  publicKey: string;
  endpoint: string | null;
  allowedIps: string[];
  latestHandshakeAt: Date | null;
  latestHandshakeAgeSec: number | null;
  rxBytes: bigint;
  txBytes: bigint;
  persistentKeepaliveSec: number | null;
}

export interface PeerStatusResult {
  peer: WireGuardPeerRecord;
  connectionState: PeerConnectionState;
}

export interface PeerManagerOptions {
  interfaceName?: string;
  subnetCidr?: string;
  hubTunnelIp?: string;
  timeoutMs?: number;
  wgPath?: string | null;
  commandRunner?: CommandRunner;
}

export interface AddPeerInput {
  publicKey: string;
  tunnelIp: string;
}

export interface AddPeerResult {
  status: "added" | "unchanged";
  publicKey: string;
  allowedIp: string;
}

export interface RemovePeerResult {
  removed: boolean;
  alreadyAbsent: boolean;
  publicKey: string;
}

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
  spawnErrorCode: string | null;
  durationMs: number;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; input?: string },
) => Promise<CommandResult>;

// ------------------------------------------------------
// Secret Redaction & Validation
// ------------------------------------------------------

export function redactWireGuardSecrets(text: string): string {
  return text
    .replace(/(PrivateKey|PresharedKey)\s*[=:]\s*\S+/gi, "$1 = [redacted]")
    .replace(/\b[A-Za-z0-9+/]{43}=/g, "[redacted-key]");
}

function cleanCommandOutput(text: string, max = 1000): string | null {
  const cleaned = redactWireGuardSecrets(text).trim();
  if (!cleaned) return null;
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function validateInterfaceName(interfaceName: string): string {
  const trimmed = interfaceName.trim();
  if (!IFACE_RE.test(trimmed)) {
    throw new WireGuardPeerError(
      "INVALID_INTERFACE",
      "Invalid WireGuard interface name",
    );
  }
  return trimmed;
}

export function validateWireGuardKey(
  key: string,
  label = "public key",
): string {
  const trimmed = key.trim();
  if (!WIREGUARD_KEY_RE.test(trimmed)) {
    throw new WireGuardPeerError(
      "INVALID_PUBLIC_KEY",
      `Invalid WireGuard ${label} format`,
    );
  }
  return trimmed;
}

function ipv4ToInt(ip: string): number {
  const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

export function parseIpv4Cidr(cidr: string): {
  network: number;
  broadcast: number;
  firstHost: number;
  lastHost: number;
  prefix: number;
} {
  const [ipStr, prefixStr] = cidr.trim().split("/");
  const prefix = Number(prefixStr);
  if (
    !ipStr ||
    !isIPv4(ipStr) ||
    !Number.isInteger(prefix) ||
    prefix < 8 ||
    prefix > 30
  ) {
    throw new WireGuardPeerError(
      "INVALID_TUNNEL_IP",
      `Invalid tunnel subnet CIDR: ${cidr}`,
    );
  }

  const ipInt = ipv4ToInt(ipStr);
  const mask = ~((1 << (32 - prefix)) - 1) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return {
    network,
    broadcast,
    firstHost: (network + 1) >>> 0,
    lastHost: (broadcast - 1) >>> 0,
    prefix,
  };
}

export function validateHostIpInSubnet(
  tunnelIp: string,
  subnetCidr: string,
  hubTunnelIp?: string,
): string {
  const ip = tunnelIp.trim();
  if (!isIPv4(ip)) {
    throw new WireGuardPeerError(
      "INVALID_TUNNEL_IP",
      `Invalid IPv4 tunnel address: ${ip}`,
    );
  }

  const { firstHost, lastHost } = parseIpv4Cidr(subnetCidr);
  const ipInt = ipv4ToInt(ip);

  if (ipInt < firstHost || ipInt > lastHost) {
    throw new WireGuardPeerError(
      "IP_OUTSIDE_SUBNET",
      `Tunnel IP ${ip} is outside configured host range ${subnetCidr}`,
    );
  }

  if (hubTunnelIp && ip === hubTunnelIp.trim()) {
    throw new WireGuardPeerError(
      "IP_OUTSIDE_SUBNET",
      `Tunnel IP ${ip} conflicts with Hub tunnel IP`,
    );
  }

  return ip;
}

// ------------------------------------------------------
// Secure Command Execution (No Shell)
// ------------------------------------------------------

function buildCommandEnv(): NodeJS.ProcessEnv {
  const sep = path.delimiter;
  const current = (process.env.PATH ?? "").split(sep).filter(Boolean);
  const extra = process.platform === "win32" ? [] : EXTRA_BIN_DIRS;
  return {
    ...process.env,
    LC_ALL: "C",
    PATH: [...new Set([...current, ...extra])].join(sep),
  };
}

export function runWgCommand(
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; input?: string },
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let spawnError: string | null = null;
    let spawnErrorCode: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        ok: exitCode === 0 && !timedOut && spawnError === null,
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
        spawnError,
        spawnErrorCode,
        durationMs: Date.now() - started,
      });
    };

    const child = spawn(cmd, args, {
      env: buildCommandEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_CHARS) {
        stdout += chunk.toString("utf8");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE_CHARS) {
        stderr += chunk.toString("utf8");
      }
    });

    child.stdin.on("error", () => undefined);
    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnError = err.message;
      spawnErrorCode = err.code ?? null;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));

    if (opts.input !== undefined) {
      child.stdin.end(opts.input);
    } else {
      child.stdin.end();
    }
  });
}

export async function findWgExecutable(
  names: string[] = ["wg"],
  extraDirs: string[] = EXTRA_BIN_DIRS,
): Promise<string | null> {
  const dirs = [
    ...new Set([
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...extraDirs,
    ]),
  ];

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // continue searching
      }
    }
  }
  return null;
}

export function classifyWgCommandFailure(
  res: CommandResult,
  action: string,
): WireGuardPeerError {
  const detail = cleanCommandOutput(
    [res.stderr, res.stdout, res.spawnError ?? ""].filter(Boolean).join("\n"),
  );

  if (res.timedOut) {
    return new WireGuardPeerError(
      "TIMEOUT",
      `WireGuard command timed out during ${action}`,
      detail,
    );
  }

  if (res.spawnErrorCode === "ENOENT") {
    return new WireGuardPeerError(
      "WG_NOT_INSTALLED",
      "WireGuard executable (wg) was not found",
      detail,
    );
  }

  if (res.spawnErrorCode === "EACCES") {
    return new WireGuardPeerError(
      "PERMISSION_DENIED",
      "WireGuard executable is not runnable by the current user",
      detail,
    );
  }

  const lower = (
    res.stderr ||
    res.stdout ||
    res.spawnError ||
    ""
  ).toLowerCase();

  if (
    /permission denied|operation not permitted|must be run as root|requires elevation/.test(
      lower,
    )
  ) {
    return new WireGuardPeerError(
      "PERMISSION_DENIED",
      `Insufficient permissions for WireGuard ${action}`,
      detail,
    );
  }

  if (
    /does not exist|no such device|cannot find device|not a wireguard interface|unable to access interface/.test(
      lower,
    )
  ) {
    return new WireGuardPeerError(
      "INTERFACE_MISSING",
      "WireGuard interface is unavailable or does not exist",
      detail,
    );
  }

  if (/invalid key|key is not the correct length|parse error/.test(lower)) {
    return new WireGuardPeerError(
      "PARSE_FAILED",
      `WireGuard failed to parse arguments during ${action}`,
      detail,
    );
  }

  return new WireGuardPeerError(
    "COMMAND_FAILED",
    `WireGuard command failed during ${action} (exit ${res.exitCode ?? "unknown"})`,
    detail,
  );
}

async function resolveWgBinary(options: PeerManagerOptions): Promise<string> {
  if (options.commandRunner) {
    return options.wgPath ?? "wg";
  }
  const wgBin = options.wgPath ?? (await findWgExecutable(["wg"]));
  if (!wgBin) {
    throw new WireGuardPeerError(
      "WG_NOT_INSTALLED",
      "WireGuard executable (wg) was not found in PATH",
    );
  }
  return wgBin;
}

// ------------------------------------------------------
// Parsing `wg show <iface> dump`
// ------------------------------------------------------

export function parseWgDumpPeers(
  dumpOutput: string,
  nowMs = Date.now(),
): WireGuardPeerRecord[] {
  const lines = dumpOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return [];

  const peers: WireGuardPeerRecord[] = [];

  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i]!.split("\t");
    // Line 0 is the interface line (4 columns: private-key, public-key, listen-port, fwmark)
    if (i === 0 && cols.length <= 5) {
      continue;
    }
    if (cols.length < 8) {
      throw new WireGuardPeerError(
        "PARSE_FAILED",
        `Unexpected wg dump peer row format (expected >= 8 columns, got ${cols.length})`,
      );
    }

    const publicKey = cols[0]!.trim();
    const endpointRaw = cols[2]!.trim();
    const allowedIpsRaw = cols[3]!.trim();
    const handshakeSecRaw = Number(cols[4]!.trim());
    const rxRaw = cols[5]!.trim();
    const txRaw = cols[6]!.trim();
    const keepaliveRaw = cols[7]!.trim();

    if (!WIREGUARD_KEY_RE.test(publicKey)) {
      throw new WireGuardPeerError(
        "PARSE_FAILED",
        "Invalid peer public key in wg dump output",
      );
    }

    const allowedIps =
      allowedIpsRaw === "" || allowedIpsRaw === "(none)"
        ? []
        : allowedIpsRaw
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);

    const hasHandshake =
      Number.isFinite(handshakeSecRaw) && handshakeSecRaw > 0;
    const latestHandshakeAt = hasHandshake
      ? new Date(handshakeSecRaw * 1000)
      : null;
    const latestHandshakeAgeSec =
      latestHandshakeAt !== null
        ? Math.max(0, Math.floor((nowMs - latestHandshakeAt.getTime()) / 1000))
        : null;

    const persistentKeepaliveSec =
      keepaliveRaw === "off" || keepaliveRaw === ""
        ? null
        : Number.isFinite(Number(keepaliveRaw))
          ? Number(keepaliveRaw)
          : null;

    peers.push({
      publicKey,
      endpoint:
        endpointRaw === "(none)" || endpointRaw === "" ? null : endpointRaw,
      allowedIps,
      latestHandshakeAt,
      latestHandshakeAgeSec,
      rxBytes: /^\d+$/.test(rxRaw) ? BigInt(rxRaw) : 0n,
      txBytes: /^\d+$/.test(txRaw) ? BigInt(txRaw) : 0n,
      persistentKeepaliveSec,
    });
  }

  return peers;
}

// ------------------------------------------------------
// Public Peer Operations
// ------------------------------------------------------

export async function listPeers(
  options: PeerManagerOptions = {},
): Promise<WireGuardPeerRecord[]> {
  const iface = validateInterfaceName(options.interfaceName ?? "wg0");
  const wgBin = await resolveWgBinary(options);
  const runner = options.commandRunner ?? runWgCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await runner(wgBin, ["show", iface, "dump"], { timeoutMs });
  if (!res.ok) {
    throw classifyWgCommandFailure(res, "listPeers");
  }

  return parseWgDumpPeers(res.stdout);
}

export function classifyPeerConnection(
  peer: Pick<
    WireGuardPeerRecord,
    "latestHandshakeAt" | "latestHandshakeAgeSec"
  >,
  staleThresholdSec = DEFAULT_STALE_HANDSHAKE_SEC,
): PeerConnectionState {
  if (!peer.latestHandshakeAt || peer.latestHandshakeAgeSec === null) {
    return "never_connected";
  }
  return peer.latestHandshakeAgeSec <= staleThresholdSec
    ? "connected"
    : "stale";
}

export async function getPeerStatus(
  publicKey: string,
  options: PeerManagerOptions & { staleThresholdSec?: number } = {},
): Promise<PeerStatusResult> {
  const validKey = validateWireGuardKey(publicKey);
  const peers = await listPeers(options);
  const peer = peers.find((p) => p.publicKey === validKey);

  if (!peer) {
    throw new WireGuardPeerError(
      "PEER_NOT_FOUND",
      "WireGuard peer does not exist on interface",
    );
  }

  return {
    peer,
    connectionState: classifyPeerConnection(peer, options.staleThresholdSec),
  };
}

export async function addPeer(
  input: AddPeerInput,
  options: PeerManagerOptions & { allowIdempotent?: boolean } = {},
): Promise<AddPeerResult> {
  const iface = validateInterfaceName(options.interfaceName ?? "wg0");
  const publicKey = validateWireGuardKey(input.publicKey);
  const subnetCidr = options.subnetCidr?.trim();

  if (!subnetCidr) {
    throw new WireGuardPeerError(
      "INVALID_TUNNEL_IP",
      "Tunnel subnet CIDR must be configured before adding peers",
    );
  }

  const hostIp = validateHostIpInSubnet(
    input.tunnelIp,
    subnetCidr,
    options.hubTunnelIp,
  );
  const allowedIp = `${hostIp}/32`;

  const existingPeers = await listPeers(options);

  // Isolation check: never allow a peer to claim another peer's IP
  const ipOwner = existingPeers.find(
    (p) => p.publicKey !== publicKey && p.allowedIps.includes(allowedIp),
  );
  if (ipOwner) {
    throw new WireGuardPeerError(
      "PEER_ALREADY_EXISTS",
      `Tunnel IP ${allowedIp} is already assigned to another peer`,
    );
  }

  const samePeer = existingPeers.find((p) => p.publicKey === publicKey);
  if (
    samePeer &&
    samePeer.allowedIps.length === 1 &&
    samePeer.allowedIps[0] === allowedIp
  ) {
    if (options.allowIdempotent === false) {
      throw new WireGuardPeerError(
        "PEER_ALREADY_EXISTS",
        "WireGuard peer already exists with this configuration",
      );
    }
    return {
      status: "unchanged",
      publicKey,
      allowedIp,
    };
  }

  const wgBin = await resolveWgBinary(options);
  const runner = options.commandRunner ?? runWgCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await runner(
    wgBin,
    ["set", iface, "peer", publicKey, "allowed-ips", allowedIp],
    { timeoutMs },
  );

  if (!res.ok) {
    throw classifyWgCommandFailure(res, "addPeer");
  }

  return {
    status: "added",
    publicKey,
    allowedIp,
  };
}

export async function removePeer(
  publicKey: string,
  options: PeerManagerOptions & { throwIfMissing?: boolean } = {},
): Promise<RemovePeerResult> {
  const iface = validateInterfaceName(options.interfaceName ?? "wg0");
  const validKey = validateWireGuardKey(publicKey);

  const existingPeers = await listPeers(options);
  const exists = existingPeers.some((p) => p.publicKey === validKey);

  if (!exists) {
    if (options.throwIfMissing) {
      throw new WireGuardPeerError(
        "PEER_NOT_FOUND",
        "WireGuard peer does not exist on interface",
      );
    }
    return {
      removed: false,
      alreadyAbsent: true,
      publicKey: validKey,
    };
  }

  const wgBin = await resolveWgBinary(options);
  const runner = options.commandRunner ?? runWgCommand;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await runner(wgBin, ["set", iface, "peer", validKey, "remove"], {
    timeoutMs,
  });

  if (!res.ok) {
    throw classifyWgCommandFailure(res, "removePeer");
  }

  return {
    removed: true,
    alreadyAbsent: false,
    publicKey: validKey,
  };
}
