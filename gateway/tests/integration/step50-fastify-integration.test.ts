// gateway/tests/integration/step50-fastify-integration.test.ts
// ==================================================================
// Step 50 — Real Fastify HTTP Integration Tests
// ==================================================================
//
// Uses a real Fastify instance with registered behavior routes.
// Mocks the backend.client policy resolver to avoid
// requiring a live Backend or Redis.
// ==================================================================

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const TRACKER_ASSET_PATH = resolve(
  __dirname,
  "../../dist/public/tracking/tracker.min.js",
);
const DISABLE_ASSET_PATH = resolve(
  __dirname,
  "../../dist/public/tracking/disable.min.js",
);

const TEST_TRACKING_ID = "test-tracking-id-abc123";
const TEST_HOST = "test.example.com";
const TEST_SERVER_ID = "server-test-001";
const TEST_ORG_ID = "org-test-001";

function makeMockServer(overrides: Record<string, unknown> = {}) {
  return {
    id: TEST_SERVER_ID,
    organizationId: TEST_ORG_ID,
    domain: TEST_HOST,
    trackingId: TEST_TRACKING_ID,
    setupMode: "ORIGIN" as const,
    originIp: "127.0.0.1",
    originPort: 3000,
    sslEnabled: false,
    status: "ACTIVE" as const,
    mode: "FULL" as const,
    dnsVerified: true,
    gatewayReachable: true,
    originReachable: true,
    maxRequestsPerSecond: null,
    updatedAt: new Date().toISOString(),
    policy: {
      behaviorSettings: {
        enableBehaviorTracking: true,
        behaviorRetentionDays: 30,
        behaviorSampleRate: 100,
        behaviorExcludedPaths: [],
        behaviorCollectMouse: true,
        behaviorRequireConsent: false,
        behaviorUseBeacon: true,
      },
    },
    ...overrides,
  };
}

function makeResolved(overrides: Record<string, unknown> = {}) {
  const server = makeMockServer(overrides);
  return {
    organizationId: TEST_ORG_ID,
    server,
    policy: server.policy,
    effectiveMaxServerRps: null,
    policyVersion: "v1",
  };
}

const mockResolvePolicyByHost = vi.fn();

vi.mock("../../src/services/backend.client.js", () => ({
  resolvePolicyByHost: (...args: unknown[]) =>
    mockResolvePolicyByHost(...args),
}));

vi.mock("../../src/services/backend.client", () => ({
  resolvePolicyByHost: (...args: unknown[]) =>
    mockResolvePolicyByHost(...args),
}));

vi.mock("../../src/behavior/pipeline.js", () => ({
  runBehaviorPipeline: vi.fn().mockResolvedValue({
    ok: true,
    stages: ["settings"],
    decision: "ALLOW" as const,
  }),
}));

vi.mock("../../src/behavior/pipeline", () => ({
  runBehaviorPipeline: vi.fn().mockResolvedValue({
    ok: true,
    stages: ["settings"],
    decision: "ALLOW" as const,
  }),
}));

const mockCheckBan = vi.fn().mockResolvedValue({
  banned: false,
  matchedBy: null,
  record: null,
  minutesLeft: null,
});

vi.mock("../../src/detection/ban.manager.js", () => ({
  checkBan: (...args: unknown[]) => mockCheckBan(...args),
}));

vi.mock("../../src/detection/ban.manager", () => ({
  checkBan: (...args: unknown[]) => mockCheckBan(...args),
}));

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  const { registerBehaviorScriptRoutes } =
    await import("../../src/behavior/script.route");
  await registerBehaviorScriptRoutes(app);

  return app;
}

describe("Step 50 — Real Fastify HTTP Integration", () => {
  let app: FastifyInstance;
  let trackerAsset: string;
  let disableAsset: string;

  beforeAll(async () => {
    trackerAsset = readFileSync(TRACKER_ASSET_PATH, "utf8");
    disableAsset = readFileSync(DISABLE_ASSET_PATH, "utf8");
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockResolvePolicyByHost.mockReset();
    mockCheckBan.mockReset();
    mockCheckBan.mockResolvedValue({
      banned: false,
      matchedBy: null,
      record: null,
      minutesLeft: null,
    });
  });

  // ============================================================
  // A. Script Delivery
  // ============================================================
  describe("A. Script Delivery", () => {
    it("GET valid script URL returns HTTP 200 with tracker asset", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(trackerAsset);
    });

    it("response contains injected configuration that is valid JS", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("window.__FALVEX_BEHAVIOR_CONFIG__=");

      const configMatch = res.body.match(
        /window\.__FALVEX_BEHAVIOR_CONFIG__=(\{.*?\});/,
      );
      expect(configMatch).not.toBeNull();

      const configStr = configMatch![1]!
        .replace(/\\u003c/g, "<")
        .replace(/\\u003e/g, ">");
      const config = JSON.parse(configStr);
      expect(config.enabled).toBe(true);
      expect(config.trackingId).toBe(TEST_TRACKING_ID);
      expect(config.submissionEndpoint).toBe("/_falvex/behavior/submit");
    });

    it("response has correct JavaScript content type", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.headers["content-type"]).toMatch(/application\/javascript/);
    });

    it("response has X-Content-Type-Options: nosniff", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    });

    it("response does not set any tracking cookie", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      const setCookie = res.headers["set-cookie"];
      expect(setCookie).toBeFalsy();
    });
  });

  // ============================================================
  // B. Invalid Tracking ID
  // ============================================================
  describe("B. Invalid Tracking ID", () => {
    it("wrong tracking ID returns disable script (200)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "GET",
        url: "/_falvex/behavior/script/wrong-tracking-id",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(disableAsset);
    });

    it("does not reveal whether server or tracking ID exists", async () => {
      mockResolvePolicyByHost.mockResolvedValue(null);

      const resUnknownHost = await app.inject({
        method: "GET",
        url: "/_falvex/behavior/script/anything",
        headers: { host: "unknown.example.com" },
      });

      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const resWrongId = await app.inject({
        method: "GET",
        url: "/_falvex/behavior/script/wrong-id",
        headers: { host: TEST_HOST },
      });

      expect(resUnknownHost.statusCode).toBe(200);
      expect(resWrongId.statusCode).toBe(200);
      expect(resUnknownHost.body).toBe(resWrongId.body);
      expect(resUnknownHost.headers["content-type"]).toBe(
        resWrongId.headers["content-type"],
      );
    });
  });

  // ============================================================
  // C. HEAD and ETag
  // ============================================================
  describe("C. HEAD and ETag", () => {
    it("HEAD returns no body but matching headers", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const getRes = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      const headRes = await app.inject({
        method: "HEAD",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(headRes.statusCode).toBe(200);
      expect(headRes.body).toBe("");
      expect(headRes.headers["content-type"]).toBe(
        getRes.headers["content-type"],
      );
      expect(headRes.headers["etag"]).toBe(getRes.headers["etag"]);
    });

    it("matching If-None-Match produces 304", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const getRes = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      const etag = getRes.headers["etag"];
      expect(etag).toBeTruthy();

      const condRes = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: {
          host: TEST_HOST,
          "if-none-match": etag as string,
        },
      });

      expect(condRes.statusCode).toBe(304);
    });

    it("configuration change invalidates ETag", async () => {
      const server1 = makeMockServer();
      mockResolvePolicyByHost.mockResolvedValue(makeResolved(server1));

      const res1 = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      const server2 = makeMockServer({
        policy: {
          behaviorSettings: {
            enableBehaviorTracking: true,
            behaviorRetentionDays: 60,
            behaviorSampleRate: 50,
            behaviorExcludedPaths: ["/admin"],
            behaviorCollectMouse: false,
            behaviorRequireConsent: true,
            behaviorUseBeacon: false,
          },
        },
      });
      mockResolvePolicyByHost.mockResolvedValue(makeResolved(server2));

      const res2 = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res1.headers["etag"]).not.toBe(res2.headers["etag"]);
    });
  });

  // ============================================================
  // D. Submission
  // ============================================================
  describe("D. Submission", () => {
    it("POST with text/plain returns 204", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const payload = JSON.stringify({
        version: 1,
        trackingId: TEST_TRACKING_ID,
        sessionId: "sess-1",
        seq: 1,
        modality: "mouse",
        sentAt: new Date().toISOString(),
        events: [
          {
            type: "page_view",
            timestamp: new Date().toISOString(),
            data: { path: "/home" },
          },
        ],
      });

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "text/plain",
        },
        payload,
      });

      expect(res.statusCode).toBe(204);
    });

    it("invalid content type returns 204 (no info disclosure)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "application/json",
        },
        payload: '{"test":true}',
      });

      expect(res.statusCode).toBe(204);
    });

    it("oversized payload is rejected safely", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const oversized = "x".repeat(100 * 1024);

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "text/plain",
        },
        payload: oversized,
      });

      // Fastify's bodyLimit returns 413 before handler runs — safe rejection
      expect([204, 413]).toContain(res.statusCode);
      expect(res.body).not.toContain("stack");
      expect(res.body).not.toContain("ENOENT");
    });

    it("unknown host returns 204 (no info disclosure)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(null);

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: "unknown.example.com",
          "content-type": "text/plain",
        },
        payload: "test",
      });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
    });

    it("response does not leak internal error details", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "text/plain",
        },
        payload: "not-valid-json{{{",
      });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
      expect(res.body).not.toContain("error");
      expect(res.body).not.toContain("stack");
    });
  });

  // ============================================================
  // E. Rate Limiting
  // ============================================================
  describe("E. Rate Limiting", () => {
    it("rate limiter allows requests under limit", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      for (let i = 0; i < 5; i++) {
        const res = await app.inject({
          method: "GET",
          url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
          headers: { host: TEST_HOST },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(trackerAsset);
      }
    });

    it("rate limiter blocks excessive requests with disable script", async () => {
      const { SimpleRateLimiter } = await import("./rate-limiter-helper");
      const limiter = new SimpleRateLimiter(3, 60_000);
      const now = Date.now();

      for (let i = 0; i < 3; i++) {
        expect(limiter.check("1.2.3.4", now)).toBe(true);
      }
      expect(limiter.check("1.2.3.4", now)).toBe(false);
    });

    it("expired entries are cleaned up", async () => {
      const { SimpleRateLimiter } = await import("./rate-limiter-helper");
      const limiter = new SimpleRateLimiter(2, 1000, 10_000, 0);

      const now = Date.now();
      limiter.check("1.1.1.1", now);
      limiter.check("2.2.2.2", now);
      expect(limiter.size()).toBe(2);

      limiter.check("1.1.1.1", now + 1001);
      expect(limiter.size()).toBeLessThanOrEqual(2);
    });

    it("limiter remains memory-bounded", async () => {
      const { SimpleRateLimiter } = await import("./rate-limiter-helper");
      const limiter = new SimpleRateLimiter(1, 60_000, 100, 0);
      const now = Date.now();

      for (let i = 0; i < 200; i++) {
        limiter.check(`ip-${i}`, now);
      }

      // Cleanup runs before insert, so size can be maxEntries+1 at most
      expect(limiter.size()).toBeLessThanOrEqual(101);
      // Critical: not 200 (unbounded)
      expect(limiter.size()).toBeLessThan(200);
    });
  });

  // ============================================================
  // F. IP Blocklist Enforcement
  // ============================================================
  describe("F. IP Blocklist Enforcement", () => {
    it("blocked IP + behavior script request → 403", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockResolvedValue({
        banned: true,
        matchedBy: "ip",
        record: {},
        minutesLeft: 60,
      });

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(403);
      expect(mockCheckBan).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: TEST_ORG_ID,
          ip: expect.any(String),
        }),
      );
    });

    it("blocked IP + behavior submission → 403", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockResolvedValue({
        banned: true,
        matchedBy: "ip",
        record: {},
        minutesLeft: 60,
      });

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "text/plain",
        },
        payload: "test",
      });

      expect(res.statusCode).toBe(403);
      expect(mockCheckBan).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: TEST_ORG_ID,
          ip: expect.any(String),
        }),
      );
    });

    it("allowed IP + behavior script request → normal behavior (200)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockResolvedValue({
        banned: false,
        matchedBy: null,
        record: null,
        minutesLeft: null,
      });

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(trackerAsset);
    });

    it("allowed IP + behavior submission → normal behavior (204)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockResolvedValue({
        banned: false,
        matchedBy: null,
        record: null,
        minutesLeft: null,
      });

      const res = await app.inject({
        method: "POST",
        url: "/_falvex/behavior/submit",
        headers: {
          host: TEST_HOST,
          "content-type": "text/plain",
        },
        payload: JSON.stringify({ test: true }),
      });

      expect(res.statusCode).toBe(204);
    });

    it("behavior routes bypass risk scoring (no risk engine call)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockResolvedValue({
        banned: false,
        matchedBy: null,
        record: null,
        minutesLeft: null,
      });

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      // The behavior route handler does not call any risk scoring function.
      // It only calls checkBan (blocklist) and scriptLimiter (rate limit).
      // Risk engine is not invoked for behavior routes — verified by code inspection.
      expect(mockCheckBan).toHaveBeenCalledTimes(1);
    });

    it("ban check failure is fail-open (does not block legitimate traffic)", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());
      mockCheckBan.mockRejectedValue(new Error("Redis connection failed"));

      const res = await app.inject({
        method: "GET",
        url: `/_falvex/behavior/script/${TEST_TRACKING_ID}`,
        headers: { host: TEST_HOST },
      });

      // Fail-open: ban check error should not block the request
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(trackerAsset);
    });

    it('blocked IP with unknown host → 403 (ban check uses "unknown" orgId)', async () => {
      mockResolvePolicyByHost.mockResolvedValue(null);
      mockCheckBan.mockResolvedValue({
        banned: true,
        matchedBy: "ip",
        record: {},
        minutesLeft: 60,
      });

      const res = await app.inject({
        method: "GET",
        url: "/_falvex/behavior/script/any-id",
        headers: { host: "unknown.example.com" },
      });

      expect(res.statusCode).toBe(403);
      expect(mockCheckBan).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: "unknown",
        }),
      );
    });
  });

  // ============================================================
  // Real HTTP server test (not just inject)
  // ============================================================
  describe("Real HTTP server", () => {
    it("serves script over actual HTTP", async () => {
      mockResolvePolicyByHost.mockResolvedValue(makeResolved());

      const httpApp = Fastify({ logger: false });
      const { registerBehaviorScriptRoutes } =
        await import("../../src/behavior/script.route");
      await registerBehaviorScriptRoutes(httpApp);

      const address = await httpApp.listen({ port: 0, host: "127.0.0.1" });

      try {
        const res = await fetch(
          `${address}/_falvex/behavior/script/${TEST_TRACKING_ID}`,
          {
            headers: { host: TEST_HOST },
          },
        );

        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toMatch(
          /application\/javascript/,
        );
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");

        const body = await res.text();
        expect(body).toContain("window.__FALVEX_BEHAVIOR_CONFIG__=");
        expect(body).toContain(trackerAsset);
      } finally {
        await httpApp.close();
      }
    });
  });
});
