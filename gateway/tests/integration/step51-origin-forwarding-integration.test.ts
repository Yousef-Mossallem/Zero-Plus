// gateway/tests/integration/step51-origin-forwarding-integration.test.ts
// ==================================================================
// Step 51 — Real Local HTTP Origin Integration Tests
// ==================================================================
//
// Creates a real local HTTP origin server that records received headers.
// Sends requests through the real Gateway forwarding path.
// Verifies header stripping, reserved path blocking, and forwarding.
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
import http from "node:http";
import Fastify, { type FastifyInstance } from "fastify";

const TEST_HOST = "origin-test.example.com";
const TEST_SERVER_ID = "server-origin-test";
const TEST_ORG_ID = "org-origin-test";
const TEST_TRACKING_ID = "origin-test-tracking-id";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

function createOriginServer(): {
  server: http.Server;
  requests: RecordedRequest[];
  port: number;
  start: () => Promise<number>;
  stop: () => Promise<void>;
} {
  const requests: RecordedRequest[] = [];
  let port = 0;

  const server = http.createServer((req, res) => {
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: {},
    };

    for (const [key, value] of Object.entries(req.headers)) {
      recorded.headers[key.toLowerCase()] = value;
    }

    requests.push(recorded);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("origin-ok");
  });

  return {
    server,
    requests,
    get port() {
      return port;
    },
    start: () =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address() as { port: number };
          port = addr.port;
          resolve(addr.port);
        });
      }),
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const mockResolveServerByHost = vi.fn();
const mockGetCachedOriginInfo = vi.fn().mockResolvedValue(null);
const mockCacheOriginInfo = vi.fn().mockResolvedValue(undefined);

vi.mock("../../src/services/backend.client", () => ({
  resolveServerByHost: (...args: unknown[]) => mockResolveServerByHost(...args),
}));

vi.mock("../../src/services/redis.client", () => ({
  getRedis: () => null,
  getCachedOriginInfo: (...args: unknown[]) => mockGetCachedOriginInfo(...args),
  cacheOriginInfo: (...args: unknown[]) => mockCacheOriginInfo(...args),
}));

function makeGatewayServer(originPort: number) {
  return {
    id: TEST_SERVER_ID,
    organizationId: TEST_ORG_ID,
    domain: TEST_HOST,
    trackingId: TEST_TRACKING_ID,
    setupMode: "ORIGIN" as const,
    originIp: "127.0.0.1",
    originPort,
    sslEnabled: false,
    status: "ACTIVE" as const,
    mode: "FULL" as const,
    dnsVerified: true,
    gatewayReachable: true,
    originReachable: true,
    maxRequestsPerSecond: null,
    updatedAt: new Date().toISOString(),
  };
}

describe("Step 51 — Real Local HTTP Origin Integration", () => {
  let origin: ReturnType<typeof createOriginServer>;
  let gatewayApp: FastifyInstance;
  let originPort: number;

  beforeAll(async () => {
    origin = createOriginServer();
    originPort = await origin.start();

    gatewayApp = Fastify({ logger: false });

    gatewayApp.all("/*", async (request, reply) => {
      const { forwardToOrigin } =
        await import("../../src/proxy/forwardToOrigin");

      const ctx = {
        id: request.id,
        signals: {
          host: TEST_HOST,
          ip: "127.0.0.1",
          ja4: null,
          ja3: null,
          deviceFingerprint: null,
          path: request.url,
          method: request.method,
          orgId: TEST_ORG_ID,
          userAgent: (request.headers["user-agent"] as string) ?? null,
          requestSize: 0,
          timestamp: Date.now(),
          hasClearance: false,
          clearanceToken: null,
        },
        reputation: null,
        riskResult: null,
        decision: null,
        startTime: Date.now(),
      };

      await forwardToOrigin(request, reply, ctx);
    });

    await gatewayApp.ready();
  });

  afterAll(async () => {
    await gatewayApp.close();
    await origin.stop();
  });

  beforeEach(() => {
    origin.requests.length = 0;
    mockResolveServerByHost.mockReset();
    mockGetCachedOriginInfo.mockResolvedValue(null);
    mockCacheOriginInfo.mockResolvedValue(undefined);
  });

  // ============================================================
  // 1-4. Header stripping verification
  // ============================================================
  describe("Header stripping on forwarded requests", () => {
    it("ordinary cookie reaches origin unchanged", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page",
        headers: {
          host: TEST_HOST,
          cookie: "session=abc123; preferences=dark",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);

      const originReq = origin.requests[0]!;
      const cookieHeader = originReq.headers["cookie"];
      expect(cookieHeader).toContain("session=abc123");
      expect(cookieHeader).toContain("preferences=dark");
    });

    it("__falvex_tid tracking cookie is removed before reaching origin", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page",
        headers: {
          host: TEST_HOST,
          cookie: "session=abc123; __falvex_tid=tracking_data; user=guest",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);

      const originReq = origin.requests[0]!;
      const cookieHeader = String(originReq.headers["cookie"] ?? "");
      expect(cookieHeader).not.toContain("__falvex_tid");
      expect(cookieHeader).toContain("session=abc123");
      expect(cookieHeader).toContain("user=guest");
    });

    it("x-falvex-tracking-id header is removed before reaching origin", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page",
        headers: {
          host: TEST_HOST,
          "x-falvex-tracking-id": "some-tracking-value",
          "x-custom-header": "preserved",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);

      const originReq = origin.requests[0]!;
      expect(originReq.headers["x-falvex-tracking-id"]).toBeUndefined();
      expect(originReq.headers["x-custom-header"]).toBe("preserved");
    });

    it("other unrelated headers remain intact", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page",
        headers: {
          host: TEST_HOST,
          accept: "text/html",
          "accept-language": "en-US",
          "x-custom-header": "custom-value",
          "user-agent": "TestBrowser/1.0",
        },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);

      const originReq = origin.requests[0]!;
      expect(originReq.headers["accept"]).toBe("text/html");
      expect(originReq.headers["accept-language"]).toBe("en-US");
      expect(originReq.headers["x-custom-header"]).toBe("custom-value");
      expect(originReq.headers["user-agent"]).toBe("TestBrowser/1.0");
    });
  });

  // ============================================================
  // 5. Original request headers not mutated unexpectedly
  // ============================================================
  describe("Header immutability", () => {
    it("original request headers are preserved in the gateway", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const originalCookie = "session=abc; __falvex_tid=data; user=guest";

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page",
        headers: {
          host: TEST_HOST,
          cookie: originalCookie,
        },
      });

      expect(res.statusCode).toBe(200);

      const originReq = origin.requests[0]!;
      const originCookie = String(originReq.headers["cookie"] ?? "");
      expect(originCookie).not.toContain("__falvex_tid");
      expect(originCookie).toContain("session=abc");
      expect(originCookie).toContain("user=guest");
    });
  });

  // ============================================================
  // 6-7. Unknown /_falvex/* paths return local Gateway 404
  // ============================================================
  describe("Reserved path blocking", () => {
    it("unknown /_falvex/* paths return Gateway 404", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/_falvex/unknown/path",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(404);
    });

    it("local origin receives no request for unknown reserved paths", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      await gatewayApp.inject({
        method: "GET",
        url: "/_falvex/admin",
        headers: { host: TEST_HOST },
      });

      expect(origin.requests).toHaveLength(0);
    });

    it("/_falvex/behavior/extra returns 404 (not a registered behavior route)", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/_falvex/behavior/extra",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(404);
      expect(origin.requests).toHaveLength(0);
    });
  });

  // ============================================================
  // 8. Query strings and encoded reserved-path variants
  // ============================================================
  describe("Bypass prevention", () => {
    it("query string cannot bypass reserved path detection", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/_falvex/test?foo=bar",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(404);
      expect(origin.requests).toHaveLength(0);
    });

    it("URL-encoded /_falvex/ is detected and blocked", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/%5F%66%61%6C%76%65%78/test",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(404);
      expect(origin.requests).toHaveLength(0);
    });

    it("mixed-case /_FALVEX/ is detected and blocked", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/_FALVEX/test",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(404);
      expect(origin.requests).toHaveLength(0);
    });
  });

  // ============================================================
  // 9. Normal non-reserved paths reach origin
  // ============================================================
  describe("Normal path forwarding", () => {
    it("normal paths reach the origin successfully", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/about",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);
      expect(origin.requests[0]!.url).toContain("/about");
    });

    it("root path reaches the origin", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);
    });

    it("nested paths reach the origin", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/api/v1/users",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);
      expect(origin.requests[0]!.url).toContain("/api/v1/users");
    });

    it("paths containing _falvex as substring (not prefix) reach origin", async () => {
      mockResolveServerByHost.mockResolvedValue(makeGatewayServer(originPort));

      const res = await gatewayApp.inject({
        method: "GET",
        url: "/page_falvex_data",
        headers: { host: TEST_HOST },
      });

      expect(res.statusCode).toBe(200);
      expect(origin.requests).toHaveLength(1);
    });
  });
});
