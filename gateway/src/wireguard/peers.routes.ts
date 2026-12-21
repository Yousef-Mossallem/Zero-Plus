// gateway/src/wireguard/peers.routes.ts
// ======================================================
// ZERO PLUS GATEWAY — Internal WireGuard Peer API
// ======================================================
//
// Backend -> Gateway only. Never a public customer-facing API.
//
//   POST   /internal/tunnel/peers
//   DELETE /internal/tunnel/peers/:publicKey
//   GET    /internal/tunnel/hub
//
// Protection layers (route-level checks do NOT replace Docker network
// isolation, firewall rules, or binding the internal listener privately):
//   1. Source address must be loopback / private / unique-local.
//   2. X-Gateway-Key compared with crypto.timingSafeEqual.
//   3. Cache-Control: no-store on every response.
//
// Registering this plugin never starts reconciliation or monitoring timers.
// ======================================================

import { timingSafeEqual } from "crypto";
import { isIPv4, isIPv6 } from "net";

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from "fastify";

import { config } from "../config";
import {
  initializeWireGuardHub,
  type WireGuardHubConfig,
  type WireGuardHubInfo,
  WireGuardHubError,
} from "./hub";
import {
  addPeer,
  redactWireGuardSecrets,
  removePeer,
  validateWireGuardKey,
  WireGuardPeerError,
  type PeerManagerOptions,
} from "./peers";
import { resolveWireGuardPeerOptions } from "./reconcile";

// ------------------------------------------------------
// Internal Network Restriction
// ------------------------------------------------------

function stripZoneId(address: string): string {
  const percent = address.indexOf("%");
  return percent === -1 ? address : address.slice(0, percent);
}

/** Normalizes IPv4-mapped IPv6 (::ffff:a.b.c.d and hex form) to plain IPv4. */
export function normalizeSocketAddress(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const address = stripZoneId(raw.trim());
  if (!address) return null;

  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const tail = address.slice(7);
    if (isIPv4(tail)) return tail;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail.toLowerCase());
    if (hex) {
      const high = parseInt(hex[1], 16);
      const low = parseInt(hex[2], 16);
      return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
    }
    return null;
  }
  return address;
}

export function isInternalAddress(raw: string | null | undefined): boolean {
  const address = normalizeSocketAddress(raw);
  if (!address) return false;

  if (isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    if (a === 127) return true; // loopback
    if (a === 10) return true; // private
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 169 && b === 254) return true; // link-local
    return false;
  }

  if (isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true; // loopback
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // fc00::/7 unique-local
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // fe80::/10 link-local
    return false;
  }

  return false;
}

/**
 * The app sets `trustProxy: true`, so `request.ip` can be derived from a
 * client-supplied X-Forwarded-For. The socket address is authoritative; both
 * must be internal, which fails closed on spoofed forwarding headers.
 */
export function isInternalRequest(request: FastifyRequest): boolean {
  const socketAddress = request.raw.socket?.remoteAddress;
  if (!isInternalAddress(socketAddress)) return false;
  return isInternalAddress(request.ip);
}

// ------------------------------------------------------
// Authentication
// ------------------------------------------------------

function createInternalAuth(expectedKey: string) {
  const expected = Buffer.from(expectedKey, "utf8");

  return async function authenticateInternal(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const header = request.headers["x-gateway-key"];
    if (typeof header !== "string" || header.length === 0) {
      await reply.status(401).send({
        success: false,
        code: "MISSING_GATEWAY_KEY",
        message: "Missing X-Gateway-Key header",
      });
      return;
    }

    const provided = Buffer.from(header, "utf8");
    const valid =
      expected.length > 0 &&
      provided.length === expected.length &&
      timingSafeEqual(provided, expected);

    if (!valid) {
      // Never log the supplied key or the expected key.
      request.log.warn(
        { ip: request.ip },
        "Invalid internal WireGuard API key",
      );
      await reply.status(401).send({
        success: false,
        code: "INVALID_GATEWAY_KEY",
        message: "Invalid Gateway key",
      });
    }
  };
}

// ------------------------------------------------------
// Body / Param Handling
// ------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The app installs a buffer content-type parser, so bodies may arrive raw. */
function parseBody(body: unknown): Record<string, unknown> | null {
  try {
    if (Buffer.isBuffer(body)) return parseBody(body.toString("utf8"));
    if (typeof body === "string") {
      const parsed: unknown = JSON.parse(body);
      return isRecord(parsed) ? parsed : null;
    }
    return isRecord(body) ? body : null;
  } catch {
    return null;
  }
}

function badRequest(reply: FastifyReply, code: string, message: string) {
  return reply.status(400).send({ success: false, code, message });
}

/**
 * The Backend sends `allowedIp` as the bare allocated host IP. A `/32` suffix is
 * accepted and stripped; any other prefix is rejected because peers.ts enforces
 * per-peer /32 isolation. All remaining validation stays in peers.ts.
 */
function toTunnelIp(allowedIp: string): string | null {
  const trimmed = allowedIp.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("/")) return trimmed;
  const [host, prefix] = trimmed.split("/");
  if (!host || prefix !== "32") return null;
  return host;
}

function decodePublicKeyParam(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// ------------------------------------------------------
// Error Mapping
// ------------------------------------------------------

const PEER_ERROR_STATUS: Record<string, number> = {
  INVALID_PUBLIC_KEY: 400,
  INVALID_TUNNEL_IP: 400,
  IP_OUTSIDE_SUBNET: 400,
  PEER_ALREADY_EXISTS: 409,
  PEER_NOT_FOUND: 404,
  INVALID_INTERFACE: 500,
  INTERFACE_MISSING: 503,
  WG_NOT_INSTALLED: 503,
  PERMISSION_DENIED: 503,
  TIMEOUT: 503,
  PARSE_FAILED: 503,
  COMMAND_FAILED: 500,
};

const HUB_ERROR_STATUS: Record<string, number> = {
  HUB_CONFIG_INVALID: 503,
  HUB_DEPENDENCY_MISSING: 503,
  HUB_INIT_FAILED: 503,
  HUB_KEY_ERROR: 500,
};

function sendOperationError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
): FastifyReply {
  if (err instanceof WireGuardPeerError) {
    const status = PEER_ERROR_STATUS[err.code] ?? 500;
    if (status >= 500) {
      request.log.error(
        { code: err.code, message: redactWireGuardSecrets(err.message) },
        "WireGuard peer operation failed",
      );
    }
    return reply.status(status).send({
      success: false,
      code: err.code,
      message: redactWireGuardSecrets(err.message),
    });
  }

  if (err instanceof WireGuardHubError) {
    const status = HUB_ERROR_STATUS[err.code] ?? 503;
    request.log.error(
      { code: err.code, message: redactWireGuardSecrets(err.message) },
      "WireGuard hub operation failed",
    );
    return reply.status(status).send({
      success: false,
      code: err.code,
      message: redactWireGuardSecrets(err.message),
    });
  }

  const message = err instanceof Error ? err.message : "Unknown error";
  request.log.error(
    { message: redactWireGuardSecrets(message) },
    "Unexpected internal WireGuard API error",
  );
  return reply.status(500).send({
    success: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
}

// ------------------------------------------------------
// Hub Info Cache
// ------------------------------------------------------

let cachedHubInfo: WireGuardHubInfo | null = null;

/**
 * Lets startup integration publish the Hub info produced by
 * initializeWireGuardHub() so GET /internal/tunnel/hub is a pure read.
 */
export function setWireGuardHubInfo(info: WireGuardHubInfo | null): void {
  cachedHubInfo = info;
}

export function getCachedWireGuardHubInfo(): WireGuardHubInfo | null {
  return cachedHubInfo;
}

// ------------------------------------------------------
// Route Plugin
// ------------------------------------------------------

export interface WireGuardPeersRoutesOptions {
  /** Overrides the incoming Backend -> Gateway shared secret. */
  internalKey?: string;
  peerOptions?: PeerManagerOptions;
  hubOptions?: WireGuardHubConfig;
  hubInitializer?: (options: WireGuardHubConfig) => Promise<WireGuardHubInfo>;
}

/**
 * Incoming direction only. The Backend's GatewayClient sends its
 * GATEWAY_INTERNAL_KEY (falling back to GATEWAY_SECRET); this Gateway validates
 * against GATEWAY_INTERNAL_SECRET, which must hold the same value.
 * WG_INTERNAL_API_KEY allows the two directions to be separated if they diverge.
 * The outgoing direction is configured separately in reconcile.ts.
 */
function resolveIncomingKey(override?: string): string {
  return (
    override ??
    process.env.WG_INTERNAL_API_KEY ??
    config.backend.internalSecret ??
    ""
  ).trim();
}

export const wireGuardPeersRoutes: FastifyPluginAsync<
  WireGuardPeersRoutesOptions
> = async (fastify: FastifyInstance, options: WireGuardPeersRoutesOptions) => {
  const internalKey = resolveIncomingKey(options.internalKey);

  if (internalKey.length < 32) {
    fastify.log.warn(
      "Internal WireGuard API key is missing or shorter than 32 chars; all requests will be rejected",
    );
  }

  const authenticateInternal = createInternalAuth(internalKey);
  const peerOptions = resolveWireGuardPeerOptions(options.peerOptions);
  const initializeHub = options.hubInitializer ?? initializeWireGuardHub;
  const guarded = { preHandler: [authenticateInternal] };

  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!isInternalRequest(request)) {
      request.log.warn(
        { socketIp: request.raw.socket?.remoteAddress ?? null, ip: request.ip },
        "Rejected non-internal WireGuard API request",
      );
      return reply.status(403).send({
        success: false,
        code: "FORBIDDEN_SOURCE",
        message: "Internal network access only",
      });
    }
  });

  // ====================================================
  // POST /internal/tunnel/peers
  // ====================================================
  fastify.post("/internal/tunnel/peers", guarded, async (request, reply) => {
    const body = parseBody(request.body);
    if (!body) {
      return badRequest(
        reply,
        "INVALID_BODY",
        "Request body must be a JSON object",
      );
    }

    if (typeof body.publicKey !== "string" || !body.publicKey.trim()) {
      return badRequest(reply, "INVALID_PUBLIC_KEY", "publicKey is required");
    }
    if (typeof body.allowedIp !== "string" || !body.allowedIp.trim()) {
      return badRequest(reply, "INVALID_ALLOWED_IP", "allowedIp is required");
    }

    let publicKey: string;
    try {
      publicKey = validateWireGuardKey(body.publicKey);
    } catch (err) {
      return sendOperationError(request, reply, err);
    }

    const tunnelIp = toTunnelIp(body.allowedIp);
    if (!tunnelIp) {
      return badRequest(
        reply,
        "INVALID_ALLOWED_IP",
        "allowedIp must be a host address or a /32 host route",
      );
    }

    let serverId: string | null = null;
    if (body.serverId !== undefined && body.serverId !== null) {
      if (
        typeof body.serverId !== "string" ||
        !body.serverId.trim() ||
        body.serverId.length > 128
      ) {
        return badRequest(
          reply,
          "INVALID_SERVER_ID",
          "serverId must be a short string",
        );
      }
      serverId = body.serverId.trim();
    }

    try {
      // Only publicKey + tunnelIp reach peers.ts: no private keys, no Endpoint,
      // no Hub configuration overrides are accepted from the Backend.
      const result = await addPeer({ publicKey, tunnelIp }, peerOptions);
      return reply.status(result.status === "added" ? 201 : 200).send({
        success: true,
        data: {
          status: result.status,
          publicKey: result.publicKey,
          allowedIp: result.allowedIp,
          serverId,
        },
      });
    } catch (err) {
      return sendOperationError(request, reply, err);
    }
  });

  // ====================================================
  // DELETE /internal/tunnel/peers/:publicKey
  // ====================================================
  fastify.delete<{ Params: { publicKey: string } }>(
    "/internal/tunnel/peers/:publicKey",
    guarded,
    async (request, reply) => {
      const decoded = decodePublicKeyParam(request.params.publicKey);
      if (!decoded) {
        return badRequest(
          reply,
          "INVALID_PUBLIC_KEY",
          "publicKey path parameter is required",
        );
      }

      let publicKey: string;
      try {
        publicKey = validateWireGuardKey(decoded);
      } catch (err) {
        return sendOperationError(request, reply, err);
      }

      try {
        // Idempotent: an already-absent peer is a success, not a 404, so the
        // Backend can retry removal without rolling back its own record.
        const result = await removePeer(publicKey, peerOptions);
        return reply.status(200).send({
          success: true,
          data: {
            removed: result.removed,
            alreadyAbsent: result.alreadyAbsent,
            publicKey: result.publicKey,
          },
        });
      } catch (err) {
        return sendOperationError(request, reply, err);
      }
    },
  );

  // ====================================================
  // GET /internal/tunnel/hub
  // ====================================================
  fastify.get("/internal/tunnel/hub", guarded, async (request, reply) => {
    try {
      const info =
        cachedHubInfo ?? (await initializeHub(options.hubOptions ?? {}));
      if (!cachedHubInfo) cachedHubInfo = info;

      if (
        !info.enabled ||
        !info.initialized ||
        !info.hubPublicKey ||
        !info.hubEndpoint ||
        !info.hubTunnelIp
      ) {
        return reply.status(503).send({
          success: false,
          code: "HUB_NOT_INITIALIZED",
          message: "WireGuard Hub is not enabled or not initialized",
        });
      }

      // Public operational metadata only. WireGuardHubInfo carries no private
      // key, key path, or secret, and none is added here.
      return reply.status(200).send({
        success: true,
        data: {
          hubPublicKey: info.hubPublicKey,
          hubEndpoint: info.hubEndpoint,
          hubTunnelIp: info.hubTunnelIp,
          interfaceName: info.interfaceName,
          listenPort: info.listenPort,
          subnetCidr: info.subnetCidr,
          enabled: info.enabled,
          initialized: info.initialized,
        },
      });
    } catch (err) {
      return sendOperationError(request, reply, err);
    }
  });
};

export default wireGuardPeersRoutes;
