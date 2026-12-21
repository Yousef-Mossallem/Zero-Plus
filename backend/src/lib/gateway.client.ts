// backend/src/lib/gateway.client.ts
// ==================================================================
// Zero Plus - Centralized Backend-to-Gateway HTTP Client
// ------------------------------------------------------------------
// Single outgoing client for Backend -> Gateway communication.
// Authenticates with X-Gateway-Key using GATEWAY_INTERNAL_KEY
// (falling back to GATEWAY_SECRET if unset).
// ==================================================================

export type GatewayClientErrorCode =
  | "GATEWAY_CONFIG_ERROR"
  | "GATEWAY_CONNECTION_ERROR"
  | "GATEWAY_TIMEOUT"
  | "GATEWAY_AUTH_ERROR"
  | "GATEWAY_INVALID_RESPONSE"
  | "GATEWAY_CLIENT_ERROR"
  | "GATEWAY_SERVER_ERROR";

export class GatewayClientError extends Error {
  public readonly code: GatewayClientErrorCode;
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(
    code: GatewayClientErrorCode,
    message: string,
    opts?: { statusCode?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(
      message,
      opts?.cause !== undefined ? { cause: opts.cause } : undefined,
    );
    this.name = "GatewayClientError";
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryable = opts?.retryable ?? false;
  }
}

export interface AddPeerInput {
  publicKey: string;
  allowedIp: string;
  serverId?: string;
}

export interface GatewayHubInfo {
  hubPublicKey: string;
  hubEndpoint: string;
  hubTunnelIp: string;
}

export interface GatewayClientOptions {
  baseUrl?: string;
  internalKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;

function resolveDefaultGatewayUrl(): string {
  const configured = process.env.GATEWAY_INTERNAL_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");

  return process.env.NODE_ENV === "production"
    ? "http://gateway:3000"
    : "http://localhost:3000";
}

function resolveGatewayKey(override?: string): string {
  const key = (
    override ??
    process.env.GATEWAY_INTERNAL_KEY ??
    process.env.GATEWAY_SECRET
  )?.trim();

  if (!key) {
    throw new GatewayClientError(
      "GATEWAY_CONFIG_ERROR",
      "GATEWAY_INTERNAL_KEY (or GATEWAY_SECRET) is not configured",
    );
  }

  return key;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHttpError(status: number, path: string): GatewayClientError {
  if (status === 401 || status === 403) {
    return new GatewayClientError(
      "GATEWAY_AUTH_ERROR",
      `Gateway authentication failed (${status}) on ${path}`,
      { statusCode: status, retryable: false },
    );
  }

  if (status === 429) {
    return new GatewayClientError(
      "GATEWAY_SERVER_ERROR",
      `Gateway rate limited request (${status}) on ${path}`,
      { statusCode: status, retryable: true },
    );
  }

  if (status >= 500) {
    return new GatewayClientError(
      "GATEWAY_SERVER_ERROR",
      `Gateway server error (${status}) on ${path}`,
      { statusCode: status, retryable: true },
    );
  }

  return new GatewayClientError(
    "GATEWAY_CLIENT_ERROR",
    `Gateway rejected request (${status}) on ${path}`,
    { statusCode: status, retryable: false },
  );
}

export class GatewayClient {
  private readonly baseUrl: string;
  private readonly internalKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: GatewayClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? resolveDefaultGatewayUrl()).replace(
      /\/+$/,
      "",
    );
    this.internalKey = options.internalKey;
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxRetries = Math.max(
      0,
      Math.min(5, options.maxRetries ?? DEFAULT_MAX_RETRIES),
    );
    this.retryDelayMs = Math.max(
      0,
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const key = resolveGatewayKey(this.internalKey);
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

    let lastError: GatewayClientError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          "X-Gateway-Key": key,
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }

        const res = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          const err = normalizeHttpError(res.status, path);
          if (!err.retryable || attempt === this.maxRetries) {
            throw err;
          }
          lastError = err;
        } else {
          const text = await res.text();
          if (!text.trim()) {
            return undefined as T;
          }
          try {
            return JSON.parse(text) as T;
          } catch (parseErr) {
            throw new GatewayClientError(
              "GATEWAY_INVALID_RESPONSE",
              `Gateway returned invalid JSON on ${path}`,
              { statusCode: res.status, retryable: false, cause: parseErr },
            );
          }
        }
      } catch (err) {
        if (err instanceof GatewayClientError) {
          if (!err.retryable || attempt === this.maxRetries) {
            throw err;
          }
          lastError = err;
        } else if (isTimeoutError(err)) {
          const timeoutErr = new GatewayClientError(
            "GATEWAY_TIMEOUT",
            `Gateway request timed out after ${this.timeoutMs}ms on ${path}`,
            { retryable: true, cause: err },
          );
          if (attempt === this.maxRetries) {
            throw timeoutErr;
          }
          lastError = timeoutErr;
        } else {
          const connErr = new GatewayClientError(
            "GATEWAY_CONNECTION_ERROR",
            `Failed to connect to Gateway on ${path}`,
            { retryable: true, cause: err },
          );
          if (attempt === this.maxRetries) {
            throw connErr;
          }
          lastError = connErr;
        }
      }

      if (this.retryDelayMs > 0 && attempt < this.maxRetries) {
        await sleep(this.retryDelayMs * (attempt + 1));
      }
    }

    throw (
      lastError ??
      new GatewayClientError(
        "GATEWAY_CONNECTION_ERROR",
        `Gateway request failed on ${path}`,
      )
    );
  }

  /**
   * Add or update a WireGuard peer on the Gateway Hub.
   */
  async addPeer(input: AddPeerInput): Promise<void> {
    if (!input.publicKey || !input.allowedIp) {
      throw new GatewayClientError(
        "GATEWAY_CLIENT_ERROR",
        "publicKey and allowedIp are required to add a peer",
        { retryable: false },
      );
    }

    await this.requestJson<unknown>("POST", "/internal/tunnel/peers", {
      publicKey: input.publicKey,
      allowedIp: input.allowedIp,
      ...(input.serverId ? { serverId: input.serverId } : {}),
    });
  }

  /**
   * Remove a specific WireGuard peer by its public key.
   */
  async removePeer(publicKey: string): Promise<void> {
    const trimmed = publicKey.trim();
    if (!trimmed) {
      throw new GatewayClientError(
        "GATEWAY_CLIENT_ERROR",
        "publicKey is required to remove a peer",
        { retryable: false },
      );
    }

    await this.requestJson<unknown>(
      "DELETE",
      `/internal/tunnel/peers/${encodeURIComponent(trimmed)}`,
    );
  }

  /**
   * Read Hub public metadata needed for Agent tunnel registration.
   * Never exposes or returns private keys.
   */
  async getHubInfo(): Promise<GatewayHubInfo> {
    const raw = await this.requestJson<Record<string, unknown>>(
      "GET",
      "/internal/tunnel/hub",
    );

    const payload =
      raw &&
      typeof raw === "object" &&
      "data" in raw &&
      raw.data &&
      typeof raw.data === "object"
        ? (raw.data as Record<string, unknown>)
        : raw;

    const hubPublicKey =
      typeof payload?.hubPublicKey === "string"
        ? payload.hubPublicKey
        : typeof payload?.publicKey === "string"
          ? payload.publicKey
          : null;
    const hubEndpoint =
      typeof payload?.hubEndpoint === "string"
        ? payload.hubEndpoint
        : typeof payload?.endpoint === "string"
          ? payload.endpoint
          : null;
    const hubTunnelIp =
      typeof payload?.hubTunnelIp === "string"
        ? payload.hubTunnelIp
        : typeof payload?.tunnelIp === "string"
          ? payload.tunnelIp
          : null;

    if (!hubPublicKey || !hubEndpoint || !hubTunnelIp) {
      throw new GatewayClientError(
        "GATEWAY_INVALID_RESPONSE",
        "Gateway hub info response is missing required fields",
        { retryable: false },
      );
    }

    return {
      hubPublicKey,
      hubEndpoint,
      hubTunnelIp,
    };
  }
}

export function createGatewayClient(
  options?: GatewayClientOptions,
): GatewayClient {
  return new GatewayClient(options);
}

export const gatewayClient = new GatewayClient();
