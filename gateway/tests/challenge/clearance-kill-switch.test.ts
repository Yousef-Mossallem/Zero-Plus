// gateway/tests/challenge/clearance-kill-switch.test.ts
// ==================================================================
// CLEARANCE_ENABLED global kill switch — focused tests.
//
// Covers:
//  - config default (unset → true) and explicit true/false parsing
//  - token / cookie / header verification while enabled and disabled
//  - clearance cookie issuance suppression while disabled
//  - challenge flow (JS pass marker, JS success, silent JS) preserved
//  - app fast path and issuance paths respect the switch
// ==================================================================

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

type GatewayConfig = (typeof import("../../src/config"))["config"];

const ENV_KEY = "CLEARANCE_ENABLED";
const ORIGINAL_ENV = process.env[ENV_KEY];

const ORG = "org-clearance-kill-switch";
const IP = "127.0.0.1";
const TEST_HOST = "protected.example.com";
const TEST_SERVER_ID = "server-cks";
const TEST_TRACKING_ID = "tracking-cks";

// ======================================================
// Hoisted shared state for mocks
// ======================================================

const h = vi.hoisted(() => {
  const strings = new Map<string, string>();

  const mockRedis: Record<string, unknown> = {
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

  const forwardToOrigin = vi.fn(
    async (
      _request: unknown,
      reply: { status: (n: number) => { send: (b: unknown) => unknown } },
    ) => reply.status(200).send({ forwarded: true }),
  );

  const jsOverride: {
    value: null | ((...args: unknown[]) => unknown);
  } = { value: null };

  const policyOverrides: { value: Record<string, unknown> } = { value: {} };

  return {
    strings,
    mockRedis,
    forwardToOrigin,
    jsOverride,
    policyOverrides,
  };
});

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return h.mockRedis;
    }
  },
}));

vi.mock("../../src/services/backend.client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/backend.client")>();

  const policy = () => ({
    organizationId: ORG,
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
    ...h.policyOverrides.value,
  });

  return {
    ...actual,
    resolvePolicyByHost: vi.fn(async () => ({
      organizationId: ORG,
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
      policy: policy(),
      effectiveMaxServerRps: null,
      policyVersion: "v1",
    })),
    resolveServerByHost: vi.fn(async (host: string) =>
      host === TEST_HOST
        ? {
            id: TEST_SERVER_ID,
            organizationId: ORG,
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
    ),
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

vi.mock("../../src/proxy/forwardToOrigin", () => ({
  forwardToOrigin: (...args: unknown[]) =>
    h.forwardToOrigin(...(args as [unknown, unknown, unknown])),
}));

vi.mock("../../src/challenge/js-challenge", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/challenge/js-challenge")>();
  return {
    ...actual,
    handleJsChallenge: (...args: unknown[]) => {
      const override = h.jsOverride.value;
      if (override) return override(...args);
      return (actual.handleJsChallenge as (...a: unknown[]) => unknown)(
        ...args,
      );
    },
  };
});

// ======================================================
// Helpers
// ======================================================

async function loadClearance(envValue?: string) {
  vi.resetModules();
  if (envValue === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = envValue;

  const cfg = await import("../../src/config");
  const clearance = await import("../../src/challenge/clearance");
  return { config: cfg.config, clearance };
}

function fakeRequest(init: {
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
}): FastifyRequest {
  return {
    cookies: init.cookies ?? {},
    headers: init.headers ?? {},
  } as unknown as FastifyRequest;
}

function makeJsTelemetry() {
  const now = Date.now();
  return {
    challengeId: "chal-test",
    organizationId: ORG,
    ip: IP,
    host: TEST_HOST,
    path: "/some/page",
    userAgent: null,
    edgeJa4: null,
    edgeJa3: null,
    serverDeviceFp: null,
    issuedAt: now,
    solvedAt: now,
    solveDurationMs: 1,
    passed: true,
    failReasons: [],
    suspicionHints: [],
    localSuspicionScore: 0,
    browser: null,
  };
}

function setCookieHeaders(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers["set-cookie"];
  if (Array.isArray(raw)) return raw as string[];
  if (typeof raw === "string") return [raw];
  return [];
}

// ======================================================
// Config + clearance verification unit tests
// ======================================================

describe("CLEARANCE_ENABLED config parsing", () => {
  afterAll(() => {
    if (ORIGINAL_ENV === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = ORIGINAL_ENV;
  });

  it("defaults to true when unset and keeps verification enabled", async () => {
    const { config, clearance } = await loadClearance(undefined);

    expect(config.clearance.enabled).toBe(true);

    const { token } = clearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });
    const result = clearance.verifyClearanceToken({
      token,
      organizationId: ORG,
      ip: IP,
    });
    expect(result.valid).toBe(true);
  });

  it("parses explicit true as enabled", async () => {
    const { config } = await loadClearance("true");
    expect(config.clearance.enabled).toBe(true);
  });

  it("parses explicit false as disabled (string is not truthy)", async () => {
    const { config } = await loadClearance("false");
    expect(config.clearance.enabled).toBe(false);
  });
});

describe("clearance verification boundary", () => {
  it("accepts valid cookie and header tokens while enabled", async () => {
    const { config, clearance } = await loadClearance("true");
    const { token } = clearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });
    const opts = { organizationId: ORG, ip: IP, bindDevice: true };

    expect(
      clearance.verifyClearanceToken({ token, ...opts }).valid,
    ).toBe(true);

    const cookieReq = fakeRequest({
      cookies: { [config.clearance.cookieName]: token },
    });
    expect(clearance.verifyClearanceFromRequest(cookieReq, opts).valid).toBe(
      true,
    );

    const headerReq = fakeRequest({
      headers: { "x-falvex-clearance": token },
    });
    expect(clearance.verifyClearanceFromRequest(headerReq, opts).valid).toBe(
      true,
    );
  });

  it("rejects a previously valid token when disabled (cookie, header, direct)", async () => {
    const { config, clearance } = await loadClearance("true");
    const { token } = clearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });
    const opts = { organizationId: ORG, ip: IP, bindDevice: true };

    // Token was valid while enabled.
    expect(clearance.verifyClearanceToken({ token, ...opts }).valid).toBe(
      true,
    );

    (config.clearance as { enabled: boolean }).enabled = false;

    expect(clearance.verifyClearanceToken({ token, ...opts })).toMatchObject({
      valid: false,
      reason: "disabled",
    });

    const cookieReq = fakeRequest({
      cookies: { [config.clearance.cookieName]: token },
    });
    expect(
      clearance.verifyClearanceFromRequest(cookieReq, opts),
    ).toMatchObject({ valid: false, reason: "disabled" });

    const headerReq = fakeRequest({
      headers: { "x-falvex-clearance": token },
    });
    expect(
      clearance.verifyClearanceFromRequest(headerReq, opts),
    ).toMatchObject({ valid: false, reason: "disabled" });
  });

  it("does not issue a clearance cookie when disabled", async () => {
    const { config, clearance } = await loadClearance("false");
    const setCookie = vi.fn();
    const reply = { setCookie } as unknown as FastifyReply;

    const payload = clearance.setClearanceCookie(reply, {
      organizationId: ORG,
      ip: IP,
    });

    expect(payload).toBeNull();
    expect(setCookie).not.toHaveBeenCalled();
    expect(config.clearance.cookieName).toBeTruthy();
  });

  it("issues a clearance cookie when enabled", async () => {
    const { config, clearance } = await loadClearance("true");
    const setCookie = vi.fn();
    const reply = { setCookie } as unknown as FastifyReply;

    const payload = clearance.setClearanceCookie(reply, {
      organizationId: ORG,
      ip: IP,
    });

    expect(payload).not.toBeNull();
    expect(setCookie).toHaveBeenCalledTimes(1);
    expect(setCookie.mock.calls[0]?.[0]).toBe(config.clearance.cookieName);
  });

  it("keeps the JS-pass challenge marker operational while clearance is disabled", async () => {
    const { config, clearance } = await loadClearance("true");
    const cookies: Record<string, string> = {};
    const reply = {
      setCookie: (name: string, value: string) => {
        cookies[name] = value;
      },
    } as unknown as FastifyReply;

    clearance.setJsPassCookie(reply, { organizationId: ORG, ip: IP });
    expect(cookies[clearance.JS_PASS_COOKIE]).toBeTruthy();

    (config.clearance as { enabled: boolean }).enabled = false;

    const req = fakeRequest({ cookies });
    expect(
      clearance.verifyJsPassFromRequest(req, {
        organizationId: ORG,
        ip: IP,
      }),
    ).toBe(true);
  });
});

// ======================================================
// App-level tests: fast path, issuance, challenge preservation
// ======================================================

describe("gateway app clearance kill switch", () => {
  let app: FastifyInstance;
  let appConfig: typeof GatewayConfig;
  let appClearance: typeof import("../../src/challenge/clearance");

  beforeAll(async () => {
    vi.resetModules();
    delete process.env[ENV_KEY];
    const cfg = await import("../../src/config");
    appConfig = cfg.config;
    appClearance = await import("../../src/challenge/clearance");
    const { buildApp } = await import("../../src/app");
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (ORIGINAL_ENV === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = ORIGINAL_ENV;
  });

  beforeEach(() => {
    h.strings.clear();
    h.forwardToOrigin.mockClear();
    h.jsOverride.value = null;
    h.policyOverrides.value = {};
    (appConfig.clearance as { enabled: boolean }).enabled = true;
  });

  afterEach(() => {
    h.jsOverride.value = null;
    (appConfig.clearance as { enabled: boolean }).enabled = true;
  });

  it("executes the fast path for a valid clearance cookie when enabled", async () => {
    const { token } = appClearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: `${appConfig.clearance.cookieName}=${token}`,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(h.forwardToOrigin).toHaveBeenCalledTimes(1);
    expect(res.json()).toEqual({ forwarded: true });
  });

  it("does not execute the fast path or accept the cookie when disabled", async () => {
    h.policyOverrides.value = { challengeAllVisitors: true };
    const { token } = appClearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });
    (appConfig.clearance as { enabled: boolean }).enabled = false;

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        cookie: `${appConfig.clearance.cookieName}=${token}`,
      },
    });

    // Normal pipeline ran and issued a JS challenge instead of forwarding.
    expect(h.forwardToOrigin).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(
      setCookieHeaders(res).some((c) =>
        c.startsWith(`${appConfig.clearance.cookieName}=`),
      ),
    ).toBe(false);
  });

  it("does not accept the x-falvex-clearance header as an alternative bypass when disabled", async () => {
    h.policyOverrides.value = { challengeAllVisitors: true };
    const { token } = appClearance.issueClearanceToken({
      organizationId: ORG,
      ip: IP,
    });
    (appConfig.clearance as { enabled: boolean }).enabled = false;

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: {
        host: TEST_HOST,
        "x-falvex-clearance": token,
      },
    });

    expect(h.forwardToOrigin).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  it("issues clearance after a successful JS challenge when enabled", async () => {
    h.jsOverride.value = () => ({
      phase: "passed",
      passed: true,
      responseSent: false,
      telemetry: makeJsTelemetry(),
    });

    const res = await app.inject({
      method: "POST",
      url: "/.well-known/falvex/challenge/js",
      headers: {
        host: TEST_HOST,
        "x-falvex-challenge": "js",
      },
    });

    expect(h.forwardToOrigin).toHaveBeenCalledTimes(1);
    expect(
      setCookieHeaders(res).some((c) =>
        c.startsWith(`${appConfig.clearance.cookieName}=`),
      ),
    ).toBe(true);
  });

  it("completes a successful JS challenge normally without issuing clearance when disabled", async () => {
    h.jsOverride.value = () => ({
      phase: "passed",
      passed: true,
      responseSent: false,
      telemetry: makeJsTelemetry(),
    });
    (appConfig.clearance as { enabled: boolean }).enabled = false;

    const res = await app.inject({
      method: "POST",
      url: "/.well-known/falvex/challenge/js",
      headers: {
        host: TEST_HOST,
        "x-falvex-challenge": "js",
      },
    });

    expect(h.forwardToOrigin).toHaveBeenCalledTimes(1);
    expect(
      setCookieHeaders(res).some((c) =>
        c.startsWith(`${appConfig.clearance.cookieName}=`),
      ),
    ).toBe(false);
  });

  it("completes the js.phase disabled/passed path without issuing clearance when disabled", async () => {
    h.policyOverrides.value = { challengeAllVisitors: true };
    h.jsOverride.value = () => ({
      phase: "disabled",
      passed: false,
      responseSent: false,
      telemetry: makeJsTelemetry(),
    });
    (appConfig.clearance as { enabled: boolean }).enabled = false;

    const res = await app.inject({
      method: "GET",
      url: "/some/page",
      headers: { host: TEST_HOST },
    });

    expect(h.forwardToOrigin).toHaveBeenCalledTimes(1);
    expect(
      setCookieHeaders(res).some((c) =>
        c.startsWith(`${appConfig.clearance.cookieName}=`),
      ),
    ).toBe(false);
  });
});
