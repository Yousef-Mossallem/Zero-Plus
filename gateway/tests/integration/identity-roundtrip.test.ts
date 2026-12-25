// gateway/tests/integration/identity-roundtrip.test.ts
// ==================================================================
// Requirement 3 — real identity lifecycle against the running app:
//   issue cookie -> replay cookie -> Gateway recognises the same device
//   tampered / duplicated cookies are rejected and replaced
//   device identity survives an IP change
//   device bans persist across sessions; session bans do not escalate
//   the HTTPS-aware branch of the cookie hooks
// ======================================================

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

const TEST_HOST = "identity.example.com";
/** Host whose policy disables behavior tracking, so the deletion path is deterministic. */
const TRACKING_OFF_HOST = "identity-notrack.example.com";
const TEST_ORG = "org-identity";
const TEST_SERVER_ID = "server-identity";

function makePolicy(enableBehaviorTracking: boolean) {
  return {
    organizationId: TEST_ORG,
    allowMaxScore: 30,
    rateLimitMaxScore: 81,
    challengeMaxScore: 31,
    enableJsChallenge: false,
    challengeAllVisitors: false,
    passTokenTtlMinutes: 30,
    rateLimitRequests: 100000,
    rateLimitWindowSec: 60,
    maxRequestsPerIp: 100000,
    maxRequestsWindowSec: 60,
    banOnMaxRequests: false,
    maxServerRps: null,
    capacityWarnPercent: 80,
    autoBanAfterFails: 3,
    temporaryBanMinutes: 120,
    permanentBanScore: 95,
    enableAiAnomaly: false,
    enableBehaviorTracking,
    behaviorRetentionDays: 30,
    behaviorSampleRate: 100,
    behaviorExcludedPaths: [],
    behaviorCollectMouse: true,
    behaviorRequireConsent: false,
    behaviorUseBeacon: true,
  };
}

const resolvePolicyByHost = vi.fn(async (host: string) => ({
  organizationId: TEST_ORG,
  server: {
    id: TEST_SERVER_ID,
    domain: host,
    trackingId: "tracking-identity",
    originIp: "127.0.0.1",
    originPort: 8080,
    status: "ONLINE",
    mode: "PROTECT",
    setupMode: "ORIGIN",
    tunnelUp: false,
    lastAgentAt: null,
    maxRequestsPerSecond: null,
  },
  policy: makePolicy(host !== TRACKING_OFF_HOST),
  effectiveMaxServerRps: null,
  policyVersion: "v1",
}));

vi.mock("../../src/services/backend.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/backend.client")>();
  return {
    ...actual,
    resolvePolicyByHost: (...args: unknown[]) =>
      resolvePolicyByHost(...(args as [string])),
    resolveServerByHost: vi.fn(async () => null),
    lookupReputation: vi.fn(async () => null),
    sendSecurityEvent: vi.fn(async () => undefined),
    sendSecurityEventsBatch: vi.fn(async () => undefined),
  };
});

const forwardToOrigin = vi.fn(
  async (
    _req: unknown,
    reply: { status: (n: number) => { send: (b: unknown) => unknown } },
  ) => reply.status(200).send({ forwarded: true }),
);

vi.mock("../../src/proxy/forwardToOrigin", () => ({
  forwardToOrigin: (...args: unknown[]) => forwardToOrigin(...(args as [])),
}));

import { buildApp } from "../../src/app";
import {
  DEVICE_ID_COOKIE_NAME,
  SESSION_ID_COOKIE_NAME,
  digestIdentityToken,
  generateIdentityToken,
} from "../../src/detection/identity";
import { applyBan } from "../../src/detection/ban.manager";

let app: FastifyInstance;

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === "string") return [raw];
  return [];
}

function cookieValue(cookies: string[], name: string): string | null {
  for (const c of cookies) {
    if (!c.startsWith(`${name}=`)) continue;
    return c.slice(name.length + 1).split(";")[0] ?? null;
  }
  return null;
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
});

describe("identity round-trip", () => {
  it("issues both cookies on the first request and recognises them on replay", async () => {
    const first = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TEST_HOST, "x-forwarded-for": "198.51.100.1" },
    });

    const issued = setCookies(first);
    const deviceToken = cookieValue(issued, DEVICE_ID_COOKIE_NAME);
    const sessionToken = cookieValue(issued, SESSION_ID_COOKIE_NAME);
    expect(deviceToken).toBeTruthy();
    expect(sessionToken).toBeTruthy();

    // Replay both cookies: no new identity is issued.
    const second = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        "x-forwarded-for": "198.51.100.1",
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${sessionToken}`,
      },
    });

    const reissued = setCookies(second);
    expect(cookieValue(reissued, DEVICE_ID_COOKIE_NAME)).toBeNull();
    expect(cookieValue(reissued, SESSION_ID_COOKIE_NAME)).toBeNull();
  });

  it("keeps the device identity but issues a new session when the session cookie is absent", async () => {
    const deviceToken = generateIdentityToken();

    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}`,
      },
    });

    const cookies = setCookies(res);
    expect(cookieValue(cookies, DEVICE_ID_COOKIE_NAME)).toBeNull();
    expect(cookieValue(cookies, SESSION_ID_COOKIE_NAME)).toBeTruthy();
  });

  it("replaces a tampered device cookie instead of trusting it", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=tampered-value-not-a-token`,
      },
    });

    const cookies = setCookies(res);
    const replacement = cookieValue(cookies, DEVICE_ID_COOKIE_NAME);
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe("tampered-value-not-a-token");
  });

  it("replaces a duplicated device cookie instead of picking one", async () => {
    const a = generateIdentityToken();
    const b = generateIdentityToken();

    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${a}; ${DEVICE_ID_COOKIE_NAME}=${b}`,
      },
    });

    const cookies = setCookies(res);
    const replacement = cookieValue(cookies, DEVICE_ID_COOKIE_NAME);
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(a);
    expect(replacement).not.toBe(b);
  });

  it("never derives identity from a client-supplied device header", async () => {
    const spoof = generateIdentityToken();

    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TEST_HOST, "x-falvex-device-id": spoof },
    });

    const cookies = setCookies(res);
    const issued = cookieValue(cookies, DEVICE_ID_COOKIE_NAME);
    expect(issued).toBeTruthy();
    expect(issued).not.toBe(spoof);
  });
});

describe("ban enforcement through the real request path", () => {
  it("blocks the issued device after an IP change, and only that device", async () => {
    const first = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TEST_HOST, "x-forwarded-for": "198.51.100.1" },
    });
    const deviceToken = cookieValue(
      setCookies(first),
      DEVICE_ID_COOKIE_NAME,
    ) as string;

    await applyBan({
      organizationId: TEST_ORG,
      ip: "198.51.100.1",
      deviceId: digestIdentityToken(deviceToken),
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    // Same device, different IP (router restart).
    const changedIp = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        "x-forwarded-for": "203.0.113.77",
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}`,
      },
    });
    expect(changedIp.statusCode).toBe(403);
    expect(changedIp.json()).toMatchObject({
      reason: "banned",
      matchedBy: "device_id",
    });

    // A different device on the original IP is unaffected.
    const otherDevice = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        "x-forwarded-for": "198.51.100.1",
        cookie: `${DEVICE_ID_COOKIE_NAME}=${generateIdentityToken()}`,
      },
    });
    expect(otherDevice.statusCode).toBe(200);
  });

  it("keeps a device ban effective across a new session", async () => {
    const deviceToken = generateIdentityToken();

    await applyBan({
      organizationId: TEST_ORG,
      ip: "198.51.100.1",
      deviceId: digestIdentityToken(deviceToken),
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${generateIdentityToken()}`,
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ matchedBy: "device_id" });
  });

  it("does not escalate a session ban to the device", async () => {
    const deviceToken = generateIdentityToken();
    const sessionToken = generateIdentityToken();

    await applyBan({
      organizationId: TEST_ORG,
      ip: "198.51.100.1",
      deviceId: digestIdentityToken(deviceToken),
      sessionId: digestIdentityToken(sessionToken),
      scope: ["session"],
      banMinutes: 60,
      reason: "session_incident",
    });

    const sameSession = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${sessionToken}`,
      },
    });
    expect(sameSession.statusCode).toBe(403);
    expect(sameSession.json()).toMatchObject({ matchedBy: "session" });

    // New session on the same device is free.
    const newSession = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}; ${SESSION_ID_COOKIE_NAME}=${generateIdentityToken()}`,
      },
    });
    expect(newSession.statusCode).toBe(200);
  });

  it("does not leak a ban across organizations", async () => {
    const deviceToken = generateIdentityToken();

    await applyBan({
      organizationId: "other-org",
      ip: "198.51.100.1",
      deviceId: digestIdentityToken(deviceToken),
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TEST_HOST,
        cookie: `${DEVICE_ID_COOKIE_NAME}=${deviceToken}`,
      },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe("cookie security attributes", () => {
  it("emits __Host- compliant attributes on both cookies", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TEST_HOST },
    });

    const cookies = setCookies(res);
    for (const name of [DEVICE_ID_COOKIE_NAME, SESSION_ID_COOKIE_NAME]) {
      const cookie = cookies.find((c) => c.startsWith(`${name}=`));
      expect(cookie).toBeDefined();
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).not.toMatch(/Domain=/i);
    }
  });

  it("marks the behavior cookie deletion Secure when the request arrived over HTTPS", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: {
        host: TRACKING_OFF_HOST,
        "x-forwarded-proto": "https",
        cookie: "__falvex_tid=abc123",
      },
    });

    const deletion = setCookies(res).find((c) => c.startsWith("__falvex_tid="));
    expect(deletion).toBeDefined();
    expect(deletion).toContain("Secure");
    expect(deletion).toContain("Max-Age=0");
  });

  it("omits Secure on the behavior cookie deletion for plain HTTP", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TRACKING_OFF_HOST, cookie: "__falvex_tid=abc123" },
    });

    const deletion = setCookies(res).find((c) => c.startsWith("__falvex_tid="));
    expect(deletion).toBeDefined();
    expect(deletion).not.toContain("Secure");
  });

  it("does not clear the tracking cookie when tracking is enabled", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/page",
      headers: { host: TEST_HOST, cookie: "__falvex_tid=abc123" },
    });

    expect(
      setCookies(res).find((c) => c.startsWith("__falvex_tid=")),
    ).toBeUndefined();
  });
});
