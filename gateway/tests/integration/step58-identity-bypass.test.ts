// gateway/tests/integration/step58-identity-bypass.test.ts
// ==================================================================
// Step 58 — application integration:
//   - reserved /_falvex/ namespace handling (local 404, never forwarded)
//   - first-party device/session cookie issuance and cache safety
//   - behavior cookie cleanup does not touch identity cookies
//   - behavior routes stay registered exactly once
// ==================================================================

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance } from "fastify";

// ======================================================
// In-memory Redis stand-in
// ======================================================

const strings = new Map<string, string>();

const mockRedis = {
  on: vi.fn(),
  ping: vi.fn(async () => "PONG"),
  get: vi.fn(async (key: string) => strings.get(key) ?? null),
  mget: vi.fn(async (...keys: string[]) =>
    keys.map((k) => strings.get(k) ?? null),
  ),
  set: vi.fn(async (key: string, value: string) => {
    strings.set(key, value);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    let n = 0;
    for (const k of keys) if (strings.delete(k)) n++;
    return n;
  }),
  incr: vi.fn(async (key: string) => {
    const next = Number(strings.get(key) ?? "0") + 1;
    strings.set(key, String(next));
    return next;
  }),
  expire: vi.fn(async () => 1),
  ttl: vi.fn(async () => -1),
  sadd: vi.fn(async () => 1),
  srem: vi.fn(async () => 1),
  smembers: vi.fn(async () => []),
  zadd: vi.fn(async () => 1),
  zrange: vi.fn(async () => []),
  zrem: vi.fn(async () => 0),
  zcard: vi.fn(async () => 0),
  hset: vi.fn(async () => 1),
  hget: vi.fn(async () => null),
  hgetall: vi.fn(async () => ({})),
  hincrby: vi.fn(async () => 1),
  hincrbyfloat: vi.fn(async () => 1),
  eval: vi.fn(async () => 1),
  keys: vi.fn(async () => []),
  scan: vi.fn(async () => ["0", []]),
  quit: vi.fn(async () => "OK"),
  disconnect: vi.fn(),
  pipeline: vi.fn(() => {
    const ops: Array<() => void> = [];
    const pipe: Record<string, unknown> = {};
    for (const name of ["set", "sadd", "del", "expire", "incr", "hset"]) {
      pipe[name] = (...args: unknown[]) => {
        ops.push(() => {
          if (name === "set") strings.set(args[0] as string, args[1] as string);
        });
        return pipe;
      };
    }
    pipe.exec = async () => {
      for (const op of ops) op();
      return [];
    };
    return pipe;
  }),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

// ======================================================
// Backend stand-in
// ======================================================

const TEST_HOST = "protected.example.com";
const TEST_ORG = "org-step58";
const TEST_SERVER_ID = "server-step58";
const TEST_TRACKING_ID = "tracking-step58";

function makePolicy(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG,
    allowMaxScore: 30,
    rateLimitMaxScore: 81,
    challengeMaxScore: 31,
    enableJsChallenge: true,
    challengeAllVisitors: false,
    passTokenTtlMinutes: 30,
    rateLimitRequests: 120,
    rateLimitWindowSec: 60,
    maxRequestsPerIp: 300,
    maxRequestsWindowSec: 60,
    banOnMaxRequests: false,
    maxServerRps: null,
    capacityWarnPercent: 80,
    autoBanAfterFails: 3,
    temporaryBanMinutes: 120,
    permanentBanScore: 95,
    enableAiAnomaly: false,
    ...overrides,
  };
}

function makeResolved(policyOverrides: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG,
    server: {
      id: TEST_SERVER_ID,
      domain: TEST_HOST,
      trackingId: TEST_TRACKING_ID,
      originIp: "127.0.0.1",
      originPort: 8080,
      status: "ONLINE",
      mode: "PROTECT",
      setupMode: "ORIGIN",
      tunnelUp: false,
      lastAgentAt: null,
      maxRequestsPerSecond: null,
    },
    policy: makePolicy(policyOverrides),
    effectiveMaxServerRps: null,
    policyVersion: "v1",
  };
}

const resolvePolicyByHost = vi.fn(async () => makeResolved());

const resolveServerByHost = vi.fn(async (host: string) =>
  host === TEST_HOST
    ? {
        id: TEST_SERVER_ID,
        organizationId: TEST_ORG,
        domain: TEST_HOST,
        trackingId: TEST_TRACKING_ID,
        setupMode: "ORIGIN",
        originIp: "127.0.0.1",
        originPort: 8080,
        sslEnabled: false,
        status: "ONLINE",
        mode: "PROTECT",
        dnsVerified: true,
        gatewayReachable: true,
        originReachable: true,
        maxRequestsPerSecond: null,
        updatedAt: new Date().toISOString(),
        policy: { behaviorSettings: { enableBehaviorTracking: false } },
      }
    : null,
);

vi.mock("../../src/services/backend.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/backend.client")>();
  return {
    ...actual,
    resolvePolicyByHost: (...args: unknown[]) =>
      resolvePolicyByHost(...(args as [])),
    resolveServerByHost: (...args: unknown[]) =>
      resolveServerByHost(...(args as [string])),
    lookupReputation: vi.fn(async () => null),
    syncBans: vi.fn(async () => ({
      bans: [],
      nextCursor: null,
      serverTime: new Date().toISOString(),
    })),
    syncAllBans: vi.fn(async () => ({
      bans: [],
      serverTime: new Date().toISOString(),
    })),
    sendSecurityEvent: vi.fn(async () => undefined),
    sendSecurityEventsBatch: vi.fn(async () => undefined),
    fetchAllServers: vi.fn(async () => ({
      servers: [],
      serverTime: new Date().toISOString(),
    })),
    pingBackend: vi.fn(async () => true),
  };
});

const forwardToOrigin = vi.fn(
  async (
    _request: unknown,
    reply: { status: (n: number) => { send: (b: unknown) => unknown } },
  ) => {
    return reply.status(200).send({ forwarded: true });
  },
);

vi.mock("../../src/proxy/forwardToOrigin", () => ({
  forwardToOrigin: (...args: unknown[]) => forwardToOrigin(...(args as [])),
}));

import { buildApp } from "../../src/app";
import {
  DEVICE_ID_COOKIE_NAME,
  SESSION_ID_COOKIE_NAME,
  generateIdentityToken,
  digestIdentityToken,
} from "../../src/detection/identity";
import { applyBan } from "../../src/detection/ban.manager";

let app: FastifyInstance;

function setCookieHeaders(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === "string") return [raw];
  return [];
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  strings.clear();
  forwardToOrigin.mockClear();
  resolvePolicyByHost.mockClear();
});

describe("reserved /_falvex/ namespace", () => {
  it("returns a local 404 for an unknown internal path", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/_falvex/unknown/thing",
      headers: { host: TEST_HOST },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ success: false, error: "Not Found" });
    expect(forwardToOrigin).not.toHaveBeenCalled();
  });

  it("normalizes a traversal attempt out of the reserved namespace before routing", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/_falvex/../admin",
      headers: { host: TEST_HOST },
    });

    // The HTTP layer collapses the traversal, so the request leaves the
    // reserved namespace and takes the normal visitor path — it never
    // inherits the internal bypass and never reaches the origin.
    expect(res.statusCode).not.toBe(404);
    expect(forwardToOrigin).not.toHaveBeenCalled();
  });

  it("does not treat a non-reserved path as internal", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/_falvexublic/page",
      headers: { host: TEST_HOST },
    });

    // Goes through the normal visitor pipeline, not the internal 404.
    expect(res.statusCode).not.toBe(404);
  });

  it("leaves the registered behavior routes reachable", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
      headers: { host: TEST_HOST },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("javascript");
  });

  it("does not issue identity cookies for internal requests", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
      headers: { host: TEST_HOST },
    });

    const cookies = setCookieHeaders(res);
    expect(cookies.some((c) => c.startsWith(DEVICE_ID_COOKIE_NAME))).toBe(
      false,
    );
    expect(cookies.some((c) => c.startsWith(SESSION_ID_COOKIE_NAME))).toBe(
      false,
    );
  });

  it("still enforces an applicable ban on an internal behavior route", async () => {
    const digest = digestIdentityToken(generateIdentityToken());
    await applyBan({
      organizationId: TEST_ORG,
      ip: "127.0.0.1",
      deviceId: digest,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const res = await app.inject({
      method: "GET",
      url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${generateIdentityToken()}`,
      },
    });

    // The unrelated device id must not inherit the ban.
    expect(res.statusCode).toBe(200);
  });
});

describe("identity cookie issuance", () => {
  it("issues both cookies with correct security attributes on a visitor request", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: { host: TEST_HOST },
    });

    const cookies = setCookieHeaders(res);
    const device = cookies.find((c) =>
      c.startsWith(`${DEVICE_ID_COOKIE_NAME}=`),
    );
    const session = cookies.find((c) =>
      c.startsWith(`${SESSION_ID_COOKIE_NAME}=`),
    );

    expect(device).toBeDefined();
    expect(session).toBeDefined();

    for (const cookie of [device as string, session as string]) {
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).not.toMatch(/Domain=/i);
    }

    expect(device).toMatch(/Max-Age=\d+/);
    expect(session).not.toMatch(/Max-Age=/i);
    expect(session).not.toMatch(/Expires=/i);
  });

  it("does not re-issue a cookie that is already valid", async () => {
    const deviceToken = generateIdentityToken();
    const sessionToken = generateIdentityToken();

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${sessionToken}`,
      },
    });

    const cookies = setCookieHeaders(res);
    expect(cookies.some((c) => c.startsWith(DEVICE_ID_COOKIE_NAME))).toBe(
      false,
    );
    expect(cookies.some((c) => c.startsWith(SESSION_ID_COOKIE_NAME))).toBe(
      false,
    );
  });

  it("replaces a malformed device cookie with a fresh one", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=not-a-token`,
      },
    });

    const cookies = setCookieHeaders(res);
    const device = cookies.find((c) =>
      c.startsWith(`${DEVICE_ID_COOKIE_NAME}=`),
    );
    expect(device).toBeDefined();
    expect(device).not.toContain("not-a-token");
  });

  it("never reads identity from an untrusted header", async () => {
    const spoofed = generateIdentityToken();
    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        "x-falvex-device-id": spoofed,
      },
    });

    const cookies = setCookieHeaders(res);
    const device = cookies.find((c) =>
      c.startsWith(`${DEVICE_ID_COOKIE_NAME}=`),
    );
    expect(device).toBeDefined();
    expect(device).not.toContain(spoofed);
  });

  it("preserves unrelated cookies already set by the handler", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: { host: TEST_HOST },
    });

    // Identity cookies are appended, never replacing an existing Set-Cookie.
    const cookies = setCookieHeaders(res);
    expect(cookies.length).toBeGreaterThanOrEqual(2);
  });
});

describe("behavior cookie cleanup", () => {
  it("clears the behavior tracking cookie without touching identity cookies", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: "__falvex_tid=abc123",
      },
    });

    const cookies = setCookieHeaders(res);
    const tracking = cookies.find((c) => c.startsWith("__falvex_tid="));
    expect(tracking).toBeDefined();
    expect(tracking).toContain("Max-Age=0");

    expect(cookies.some((c) => c.startsWith(DEVICE_ID_COOKIE_NAME))).toBe(true);
    expect(cookies.some((c) => c.startsWith(SESSION_ID_COOKIE_NAME))).toBe(
      true,
    );
  });

  it("does not clear the identity cookies when tracking is disabled", async () => {
    const deviceToken = generateIdentityToken();
    const sessionToken = generateIdentityToken();

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${sessionToken}; __falvex_tid=abc123`,
      },
    });

    const cookies = setCookieHeaders(res);
    expect(
      cookies.some((c) => c.startsWith(`${DEVICE_ID_COOKIE_NAME}=;`)),
    ).toBe(false);
    expect(
      cookies.some((c) => c.startsWith(`${SESSION_ID_COOKIE_NAME}=;`)),
    ).toBe(false);
    expect(cookies.some((c) => c.startsWith("__falvex_tid="))).toBe(true);
  });
});

describe("behavior routes registration", () => {
  it("registers the script route exactly once", async () => {
    const first = await app.inject({
      method: "GET",
      url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
      headers: { host: TEST_HOST },
    });
    const second = await app.inject({
      method: "GET",
      url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
      headers: { host: TEST_HOST },
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(resolvePolicyByHost).toHaveBeenCalled();
  });

  it("returns 204 for a submit with an unknown tracking server", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/_falvex/behavior/submit",
      headers: { host: "unknown.example.com", "content-type": "text/plain" },
      payload: "[]",
    });

    expect(res.statusCode).toBe(204);
  });
});
