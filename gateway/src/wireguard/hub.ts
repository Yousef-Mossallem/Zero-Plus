// gateway/src/wireguard/hub.ts
// ======================================================
// ZERO PLUS GATEWAY — WireGuard Hub Lifecycle Manager
// ======================================================
//
// Responsibilities:
//   - Load or atomically generate persistent Hub private key (0600)
//   - Derive Hub public key without exposing private key
//   - Prepare WireGuard interface, assign Hub IP & UDP port, bring up
//   - Verify operational state and return public Hub connection info
// ======================================================

import { constants as fsConstants } from 'fs';
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from 'fs/promises';
import path from 'path';

import {
  classifyWgCommandFailure,
  findWgExecutable,
  parseIpv4Cidr,
  runWgCommand,
  validateHostIpInSubnet,
  validateInterfaceName,
  validateWireGuardKey,
  WireGuardPeerError,
  type CommandRunner,
} from './peers';

// ------------------------------------------------------
// Types
// ------------------------------------------------------

export interface WireGuardHubConfig {
  enabled?: boolean;
  interfaceName?: string;
  listenPort?: number;
  subnetCidr?: string;
  hubTunnelIp?: string;
  hubEndpoint?: string;
  privateKeyPath?: string;
  timeoutMs?: number;
  wgPath?: string | null;
  ipPath?: string | null;
  commandRunner?: CommandRunner;
}

export interface WireGuardHubInfo {
  enabled: boolean;
  initialized: boolean;
  interfaceName: string;
  hubPublicKey: string | null;
  hubEndpoint: string | null;
  hubTunnelIp: string | null;
  listenPort: number | null;
  subnetCidr: string | null;
}

export type HubErrorCode =
  | 'HUB_CONFIG_INVALID'
  | 'HUB_KEY_ERROR'
  | 'HUB_DEPENDENCY_MISSING'
  | 'HUB_INIT_FAILED';

export class WireGuardHubError extends Error {
  public readonly code: HubErrorCode;
  public readonly cause?: unknown;

  constructor(code: HubErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'WireGuardHubError';
    this.code = code;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

// ------------------------------------------------------
// Constants
// ------------------------------------------------------

const DEFAULT_INTERFACE = 'wg0';
const DEFAULT_LISTEN_PORT = 51820;
const DEFAULT_PRIVATE_KEY_PATH = '/etc/wireguard/wg0.key';
const DEFAULT_TIMEOUT_MS = 10_000;

// ------------------------------------------------------
// Configuration Resolution
// ------------------------------------------------------

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return ['true', '1', 'yes', 'on'].includes(raw);
}

function resolveHubSettings(input: WireGuardHubConfig) {
  const enabled = input.enabled ?? envBool('WG_ENABLED', false);
  const interfaceName = validateInterfaceName(
    input.interfaceName ?? process.env.WG_INTERFACE ?? DEFAULT_INTERFACE,
  );

  if (!enabled) {
    return { enabled: false as const, interfaceName };
  }

  const listenPort =
    input.listenPort ??
    (process.env.WG_LISTEN_PORT
      ? Number(process.env.WG_LISTEN_PORT)
      : DEFAULT_LISTEN_PORT);

  if (
    !Number.isInteger(listenPort) ||
    listenPort < 1 ||
    listenPort > 65535
  ) {
    throw new WireGuardHubError(
      'HUB_CONFIG_INVALID',
      `Invalid WireGuard UDP listen port: ${listenPort}`,
    );
  }

  const subnetCidr = (
    input.subnetCidr ?? process.env.WG_TUNNEL_SUBNET
  )?.trim();
  const hubTunnelIp = (
    input.hubTunnelIp ?? process.env.WG_HUB_TUNNEL_IP
  )?.trim();
  const hubEndpoint = (
    input.hubEndpoint ?? process.env.WG_HUB_ENDPOINT
  )?.trim();
  const privateKeyPath = (
    input.privateKeyPath ??
    process.env.WG_PRIVATE_KEY_PATH ??
    DEFAULT_PRIVATE_KEY_PATH
  ).trim();

  if (!subnetCidr || !hubTunnelIp || !hubEndpoint || !privateKeyPath) {
    throw new WireGuardHubError(
      'HUB_CONFIG_INVALID',
      'Missing required WireGuard Hub configuration (WG_TUNNEL_SUBNET, WG_HUB_TUNNEL_IP, WG_HUB_ENDPOINT)',
    );
  }

  const { prefix } = parseIpv4Cidr(subnetCidr);
  validateHostIpInSubnet(hubTunnelIp, subnetCidr);

  return {
    enabled: true as const,
    interfaceName,
    listenPort,
    subnetCidr,
    prefix,
    hubTunnelIp,
    hubEndpoint,
    privateKeyPath,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

// ------------------------------------------------------
// Persistent Private Key Management
// ------------------------------------------------------

async function writePrivateKeyAtomically(
  keyPath: string,
  privateKey: string,
): Promise<void> {
  const dir = path.dirname(keyPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dir, 0o700).catch(() => undefined);
  }

  const tmpPath = `${keyPath}.tmp-${process.pid}-${Date.now()}`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    await handle.writeFile(`${privateKey}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;

    await rename(tmpPath, keyPath);
    if (process.platform !== 'win32') {
      await chmod(keyPath, 0o600);
    }
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw new WireGuardHubError(
      'HUB_KEY_ERROR',
      'Failed to persist WireGuard Hub private key',
      err,
    );
  }
}

async function loadOrCreateHubPrivateKey(
  keyPath: string,
  wgBin: string,
  runner: CommandRunner,
  timeoutMs: number,
): Promise<string> {
  try {
    const raw = await readFile(keyPath, 'utf8');
    const trimmed = raw.trim();
    try {
      validateWireGuardKey(trimmed, 'private key');
    } catch {
      throw new WireGuardHubError(
        'HUB_KEY_ERROR',
        `Stored WireGuard private key at ${keyPath} is malformed`,
      );
    }

    if (process.platform !== 'win32') {
      await chmod(keyPath, 0o600).catch(() => undefined);
    }

    return trimmed;
  } catch (err) {
    if (err instanceof WireGuardHubError) throw err;

    const errno = (err as NodeJS.ErrnoException)?.code;
    if (errno !== 'ENOENT') {
      throw new WireGuardHubError(
        'HUB_KEY_ERROR',
        `Unable to read WireGuard private key at ${keyPath} (${errno ?? 'unknown error'})`,
      );
    }
  }

  const genRes = await runner(wgBin, ['genkey'], { timeoutMs });
  if (!genRes.ok) {
    throw classifyWgCommandFailure(genRes, 'wg genkey');
  }

  const generated = genRes.stdout.trim();
  try {
    validateWireGuardKey(generated, 'private key');
  } catch {
    throw new WireGuardHubError(
      'HUB_KEY_ERROR',
      'Generated WireGuard private key failed format validation',
    );
  }

  await writePrivateKeyAtomically(keyPath, generated);
  return generated;
}

async function derivePublicKey(
  privateKey: string,
  wgBin: string,
  runner: CommandRunner,
  timeoutMs: number,
): Promise<string> {
  const pubRes = await runner(wgBin, ['pubkey'], {
    timeoutMs,
    input: `${privateKey}\n`,
  });

  if (!pubRes.ok) {
    throw classifyWgCommandFailure(pubRes, 'wg pubkey');
  }

  const publicKey = pubRes.stdout.trim();
  return validateWireGuardKey(publicKey, 'hub public key');
}

// ------------------------------------------------------
// Hub Initialization
// ------------------------------------------------------

export async function initializeWireGuardHub(
  options: WireGuardHubConfig = {},
): Promise<WireGuardHubInfo> {
  const settings = resolveHubSettings(options);

  if (!settings.enabled) {
    return {
      enabled: false,
      initialized: false,
      interfaceName: settings.interfaceName,
      hubPublicKey: null,
      hubEndpoint: null,
      hubTunnelIp: null,
      listenPort: null,
      subnetCidr: null,
    };
  }

  const runner = options.commandRunner ?? runWgCommand;
  const wgBin = options.commandRunner
    ? (options.wgPath ?? 'wg')
    : (options.wgPath ?? (await findWgExecutable(['wg'])));
  const ipBin = options.commandRunner
    ? (options.ipPath ?? 'ip')
    : (options.ipPath ?? (await findWgExecutable(['ip'])));

  if (!wgBin) {
    throw new WireGuardHubError(
      'HUB_DEPENDENCY_MISSING',
      'WireGuard executable (wg) is not installed',
    );
  }

  if (!ipBin) {
    throw new WireGuardHubError(
      'HUB_DEPENDENCY_MISSING',
      'iproute2 executable (ip) is not installed',
    );
  }

  const privateKey = await loadOrCreateHubPrivateKey(
    settings.privateKeyPath,
    wgBin,
    runner,
    settings.timeoutMs,
  );

  const hubPublicKey = await derivePublicKey(
    privateKey,
    wgBin,
    runner,
    settings.timeoutMs,
  );

  // Check if interface already exists
  const linkCheck = await runner(
    ipBin,
    ['link', 'show', 'dev', settings.interfaceName],
    { timeoutMs: settings.timeoutMs },
  );

  if (!linkCheck.ok) {
    const createRes = await runner(
      ipBin,
      ['link', 'add', 'dev', settings.interfaceName, 'type', 'wireguard'],
      { timeoutMs: settings.timeoutMs },
    );
    if (!createRes.ok) {
      throw classifyWgCommandFailure(createRes, 'create interface');
    }
  }

  // Configure Hub tunnel address idempotently
  const addrRes = await runner(
    ipBin,
    [
      'address',
      'replace',
      `${settings.hubTunnelIp}/${settings.prefix}`,
      'dev',
      settings.interfaceName,
    ],
    { timeoutMs: settings.timeoutMs },
  );
  if (!addrRes.ok) {
    throw classifyWgCommandFailure(addrRes, 'configure hub address');
  }

  // Configure listen-port and private-key via stdin (never CLI args or temp files)
  const setRes = await runner(
    wgBin,
    [
      'set',
      settings.interfaceName,
      'listen-port',
      String(settings.listenPort),
      'private-key',
      '/dev/stdin',
    ],
    { timeoutMs: settings.timeoutMs, input: `${privateKey}\n` },
  );
  if (!setRes.ok) {
    throw classifyWgCommandFailure(setRes, 'configure hub key and port');
  }

  // Bring interface up
  const upRes = await runner(
    ipBin,
    ['link', 'set', 'up', 'dev', settings.interfaceName],
    { timeoutMs: settings.timeoutMs },
  );
  if (!upRes.ok) {
    throw classifyWgCommandFailure(upRes, 'bring interface up');
  }

  // Verify interface is operational and matches expected public key
  const verifyPub = await runner(
    wgBin,
    ['show', settings.interfaceName, 'public-key'],
    { timeoutMs: settings.timeoutMs },
  );
  if (!verifyPub.ok) {
    throw classifyWgCommandFailure(verifyPub, 'verify hub public key');
  }

  const activePub = verifyPub.stdout.trim();
  if (activePub !== hubPublicKey) {
    throw new WireGuardPeerError(
      'COMMAND_FAILED',
      'Active WireGuard interface public key does not match Hub key',
    );
  }

  return {
    enabled: true,
    initialized: true,
    interfaceName: settings.interfaceName,
    hubPublicKey,
    hubEndpoint: settings.hubEndpoint,
    hubTunnelIp: settings.hubTunnelIp,
    listenPort: settings.listenPort,
    subnetCidr: settings.subnetCidr,
  };
}
