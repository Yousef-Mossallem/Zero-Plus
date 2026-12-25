import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyInstance } from "fastify";

// ==================================================================
// Steps 74 + 75 — تكامل دورة حياة السيرفر والـ GUARD heartbeat
// قاعدة بيانات حقيقية + HTTP حقيقي للـ AI service
// ==================================================================

const RUN_ID = randomUUID().slice(0, 8);
const SLUG_PREFIX = `falvex-t74-${RUN_ID}-`;
const DOMAIN_PREFIX = `t74-${RUN_ID}-`;
const ADMIN_KEY = "lifecycle-test-admin-key";
const GATEWAY_IP = "203.0.113.10";
const ORIGIN_IP = "198.51.100.7";

process.env.GATEWAY_PUBLIC_IPS = GATEWAY_IP;
delete process.env.GATEWAY_CNAME_TARGET;
delete process.env.GATEWAY_SECRET;
delete process.env.AGENT_STORE_RAW_TOKEN;

// ------------------------------------------------------------------
// Fake AI service
// ------------------------------------------------------------------

interface ReceivedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  txDepth: number;
}

type Behaviour =
  { kind: "accept" } | { kind: "reject"; status: number; detail: string };

const received: ReceivedRequest[] = [];
let behaviour: Behaviour = { kind: "accept" };
let txDepth = 0;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

const aiServer = createServer((req, res) => {
  void (async () => {
    const raw = await readBody(req);
    let body: Record<string, unknown> | null = null;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }

    received.push({
      method: req.method ?? "GET",
      path: req.url ?? "",
      body,
      txDepth,
    });

    const current = behaviour;
    if (current.kind === "reject") {
      res.writeHead(current.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: current.detail }));
      return;
    }

    res.writeHead(202, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        org_id: body?.org_id ?? "unknown",
        status: "accepted",
        message: "Provisioning has been queued",
        size: body?.size ?? null,
      }),
    );
  })();
});

await new Promise<void>((resolve) => aiServer.listen(0, "127.0.0.1", resolve));
const AI_BASE_URL = `http://127.0.0.1:${(aiServer.address() as AddressInfo).port}`;

process.env.AI_SERVICE_URL = AI_BASE_URL;
process.env.AI_ADMIN_API_KEY = ADMIN_KEY;

// الـ aiClient singleton بيتقرأ من البيئة وقت تحميل الموديول
const { ServersService } =
  await import("../../src/modules/servers/servers.service.js");
const { dnsTxtRecordValue } =
  await import("../../src/modules/servers/servers.schema.js");
const { processHeartbeat, reportHubPeerStatus, AgentServiceError } =
  await import("../../src/modules/agents/agents.service.js");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

const instrumentedPrisma = new Proxy(prisma, {
  get(target, prop) {
    if (prop === "$transaction") {
      return async (...args: unknown[]) => {
        txDepth++;
        try {
          return await (
            target.$transaction as unknown as (...a: unknown[]) => unknown
          )(...args);
        } finally {
          txDepth--;
        }
      };
    }
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const fastify = {
  prisma: instrumentedPrisma,
  log: {
    warn: () => undefined,
    info: () => undefined,
    error: () => undefined,
    debug: () => undefined,
  },
} as unknown as FastifyInstance;

const serversService = new ServersService(fastify);

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestsFor(orgId: string): ReceivedRequest[] {
  return received.filter((r) => r.body?.org_id === orgId);
}

/** ينتظر لحد ما عدد الطلبات الجديدة يوصل للقيمة المتوقعة */
async function waitForNewRequests(
  orgId: string,
  baseline: number,
  expected: number,
  timeoutMs = 8_000,
): Promise<ReceivedRequest[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (requestsFor(orgId).length >= baseline + expected) break;
    await sleep(25);
  }
  return requestsFor(orgId);
}

/** يستنى شوية ويرجّع عدد الطلبات الجديدة (المتوقع 0) */
async function countNewRequests(
  orgId: string,
  baseline: number,
  ms = 800,
): Promise<number> {
  await sleep(ms);
  return requestsFor(orgId).length - baseline;
}

async function waitForOrgStatus(
  orgId: string,
  status: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  let row = await prisma.organization.findUniqueOrThrow({
    where: { id: orgId },
  });
  while (Date.now() < deadline && row.aiModelStatus !== status) {
    await sleep(50);
    row = await prisma.organization.findUniqueOrThrow({ where: { id: orgId } });
  }
  return row;
}

async function createOrg(sizeProfile = "medium") {
  const slug = `${SLUG_PREFIX}${randomUUID().slice(0, 8)}`;
  return prisma.organization.create({
    data: {
      name: `Lifecycle integration ${slug}`,
      slug,
      sizeProfile,
    },
  });
}

async function resetOrgProvisioning(orgId: string): Promise<void> {
  await prisma.organization.update({
    where: { id: orgId },
    data: {
      aiModelStatus: "NONE",
      aiModelRequestedAt: null,
      aiModelLastError: null,
      aiModelAttempts: 0,
    },
  });
}

function uniqueDomain(): string {
  return `${DOMAIN_PREFIX}${randomUUID().slice(0, 8)}.example.test`;
}

async function createOriginServer(organizationId: string) {
  return serversService.createServer(organizationId, {
    setupMode: "ORIGIN",
    domain: uniqueDomain(),
    originIp: ORIGIN_IP,
    originPort: 443,
    sslEnabled: true,
    mode: undefined,
  });
}

async function createGuardServer(organizationId: string) {
  return serversService.createServer(organizationId, {
    setupMode: "GUARD",
    domain: uniqueDomain(),
    originIp: null,
    originPort: 443,
    sslEnabled: true,
    mode: undefined,
  });
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** ينشئ سيرفر ويستنى طلب التجهيز الناتج عن الإنشاء، ثم يصفّر الحالة */
async function createServerAndReset(
  organizationId: string,
  mode: "ORIGIN" | "GUARD",
) {
  const created =
    mode === "ORIGIN"
      ? await createOriginServer(organizationId)
      : await createGuardServer(organizationId);

  await waitForNewRequests(organizationId, 0, 1);
  await resetOrgProvisioning(organizationId);

  return {
    created,
    baseline: requestsFor(organizationId).length,
  };
}

after(async () => {
  await prisma.organization.deleteMany({
    where: { slug: { startsWith: SLUG_PREFIX } },
  });
  await prisma.$disconnect();
  await new Promise<void>((resolve) => aiServer.close(() => resolve()));
});

// ==================================================================

describe("Step 74 — server lifecycle integration", () => {
  test("server creation triggers provisioning and keeps creation behavior intact", async () => {
    const organization = await createOrg("large");

    const result = await createOriginServer(organization.id);

    // سلوك الإنشاء القائم ما يتغيرش
    assert.equal(result.setupMode, "ORIGIN");
    assert.equal(result.server.domain.endsWith(".example.test"), true);
    assert.equal(result.server.status, "PENDING");
    assert.equal(result.server.originIp, ORIGIN_IP);
    assert.ok(result.dns);
    assert.equal(result.guard, null);
    assert.equal(typeof result.message, "string");
    assert.equal(typeof result.capabilities, "object");

    const requests = await waitForNewRequests(organization.id, 0, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.path, "/admin/provision");
    assert.equal(requests[0]!.body?.size, "large");

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 1);
  });

  test("first ONLINE transition from a gateway health report triggers provisioning", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "ORIGIN",
    );

    const result = await serversService.reportHealth(created.server.id, {
      gatewayReachable: true,
      originReachable: true,
      avgResponseTimeMs: 120,
    });

    assert.equal(result.status, "ONLINE");
    assert.equal(result.previousStatus, "PENDING");

    const requests = await waitForNewRequests(organization.id, baseline, 1);
    assert.equal(requests.length - baseline, 1);
    assert.equal(
      requests[baseline]!.txDepth,
      0,
      "provisioning must start only after the transaction commits",
    );
  });

  test("repeated ONLINE health reports do not create duplicate provisioning requests", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "ORIGIN",
    );

    await serversService.reportHealth(created.server.id, {
      gatewayReachable: true,
      originReachable: true,
      avgResponseTimeMs: 120,
    });
    await waitForNewRequests(organization.id, baseline, 1);
    await resetOrgProvisioning(organization.id);

    const secondBaseline = requestsFor(organization.id).length;

    // الحالة ONLINE قبل وبعد: مفيش انتقال، فمفيش استدعاء أصلًا
    const again = await serversService.reportHealth(created.server.id, {
      gatewayReachable: true,
      originReachable: true,
      avgResponseTimeMs: 110,
    });

    assert.equal(again.status, "ONLINE");
    assert.equal(again.previousStatus, "ONLINE");
    assert.equal(await countNewRequests(organization.id, secondBaseline), 0);
  });

  test("DNS verification transition path triggers provisioning", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "ORIGIN",
    );

    const server = await prisma.server.update({
      where: { id: created.server.id },
      data: { originReachable: true, avgResponseTimeMs: 90 },
    });

    (serversService as unknown as { resolver: unknown }).resolver = {
      resolveTxt: async () => [[dnsTxtRecordValue(server.verificationToken)]],
      resolveCname: async () => {
        throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
      },
      resolve4: async () => [GATEWAY_IP],
    };

    const result = await serversService.verifyServer(
      organization.id,
      server.id,
      {
        step: "all",
      },
    );

    assert.equal(result.ownership?.verified, true);
    assert.equal(result.routing?.verified, true);
    assert.equal(result.server.status, "ONLINE");

    const requests = await waitForNewRequests(organization.id, baseline, 1);
    assert.equal(requests.length - baseline, 1);
    assert.equal(requests[baseline]!.txDepth, 0);
  });

  test("leaving maintenance triggers provisioning on the ONLINE transition", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "ORIGIN",
    );

    await prisma.server.update({
      where: { id: created.server.id },
      data: {
        status: "MAINTENANCE",
        gatewayReachable: true,
        originReachable: true,
        avgResponseTimeMs: 80,
      },
    });

    const updated = await serversService.setMaintenance(
      organization.id,
      created.server.id,
      false,
    );

    assert.equal(updated.status, "ONLINE");

    const requests = await waitForNewRequests(organization.id, baseline, 1);
    assert.equal(requests.length - baseline, 1);
  });

  test("AI service failure does not fail server creation or health processing", async () => {
    behaviour = { kind: "reject", status: 503, detail: "at capacity" };
    try {
      const organization = await createOrg();

      const created = await createOriginServer(organization.id);
      assert.equal(created.server.status, "PENDING");

      const afterCreate = await waitForNewRequests(organization.id, 0, 1);
      assert.equal(afterCreate.length, 1);

      const health = await serversService.reportHealth(created.server.id, {
        gatewayReachable: true,
        originReachable: true,
        avgResponseTimeMs: 100,
      });
      assert.equal(health.status, "ONLINE");

      const row = await waitForOrgStatus(organization.id, "FAILED");
      assert.equal(row.aiModelStatus, "FAILED");
      assert.match(row.aiModelLastError ?? "", /AI_SERVICE_UNAVAILABLE/);
    } finally {
      behaviour = { kind: "accept" };
    }
  });
});

// ==================================================================

describe("Step 75 — GUARD heartbeat integration", () => {
  async function guardServerWithToken(organizationId: string) {
    const { created, baseline } = await createServerAndReset(
      organizationId,
      "GUARD",
    );
    const token = randomUUID().replace(/-/g, "");
    await prisma.server.update({
      where: { id: created.server.id },
      data: { agentTokenHash: hashToken(token) },
    });
    return { serverId: created.server.id, token, baseline };
  }

  test("GUARD first transition to ONLINE triggers provisioning after commit", async () => {
    const organization = await createOrg();
    const { token, baseline } = await guardServerWithToken(organization.id);

    const response = await processHeartbeat(fastify, token, {
      tunnelUp: true,
    } as never);

    assert.equal(response.status, "ONLINE");

    const requests = await waitForNewRequests(organization.id, baseline, 1);
    assert.equal(requests.length - baseline, 1);
    assert.equal(
      requests[baseline]!.txDepth,
      0,
      "provisioning must run after the heartbeat transaction commits",
    );
  });

  test("heartbeat response shape is unchanged", async () => {
    const organization = await createOrg();
    const { serverId, token } = await guardServerWithToken(organization.id);

    const response = await processHeartbeat(fastify, token, {
      tunnelUp: true,
    } as never);

    assert.deepEqual(Object.keys(response).sort(), [
      "domain",
      "heartbeatId",
      "lastAgentAt",
      "nextHeartbeatSec",
      "ok",
      "serverId",
      "setupMode",
      "status",
      "tunnelUp",
    ]);
    assert.equal(response.ok, true);
    assert.equal(response.serverId, serverId);
    assert.equal(response.setupMode, "GUARD");
    assert.equal(response.tunnelUp, true);
    assert.equal(typeof response.heartbeatId, "string");
    assert.equal(typeof response.nextHeartbeatSec, "number");
  });

  test("repeated heartbeats do not create duplicate provisioning requests", async () => {
    const organization = await createOrg();
    const { token, baseline } = await guardServerWithToken(organization.id);

    await processHeartbeat(fastify, token, { tunnelUp: true } as never);
    await waitForNewRequests(organization.id, baseline, 1);
    await resetOrgProvisioning(organization.id);

    const secondBaseline = requestsFor(organization.id).length;

    const second = await processHeartbeat(fastify, token, {
      tunnelUp: true,
    } as never);

    assert.equal(second.status, "ONLINE");
    assert.equal(await countNewRequests(organization.id, secondBaseline), 0);
  });

  test("non-GUARD servers do not trigger provisioning through the heartbeat path", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "ORIGIN",
    );
    const token = randomUUID().replace(/-/g, "");
    await prisma.server.update({
      where: { id: created.server.id },
      data: { agentTokenHash: hashToken(token) },
    });

    const response = await processHeartbeat(fastify, token, {
      tunnelUp: true,
    } as never);

    assert.equal(response.setupMode, "ORIGIN");
    assert.equal(
      response.status,
      "PENDING",
      "ORIGIN status must not be written",
    );
    assert.equal(await countNewRequests(organization.id, baseline), 0);
  });

  test("AI service failure does not fail an otherwise valid heartbeat", async () => {
    behaviour = { kind: "reject", status: 503, detail: "at capacity" };
    try {
      const organization = await createOrg();
      const { token } = await guardServerWithToken(organization.id);
      await resetOrgProvisioning(organization.id);

      const response = await processHeartbeat(fastify, token, {
        tunnelUp: true,
      } as never);

      assert.equal(response.ok, true);
      assert.equal(response.status, "ONLINE");

      const row = await waitForOrgStatus(organization.id, "FAILED");
      assert.equal(row.aiModelStatus, "FAILED");
    } finally {
      behaviour = { kind: "accept" };
    }
  });

  test("invalid agent token still fails the heartbeat exactly as before", async () => {
    const organization = await createOrg();
    await guardServerWithToken(organization.id);

    await assert.rejects(
      () => processHeartbeat(fastify, "not-a-real-token", {} as never),
      (error: unknown) => {
        assert.ok(error instanceof AgentServiceError);
        assert.equal(error.code, "INVALID_AGENT_TOKEN");
        assert.equal(error.statusCode, 401);
        return true;
      },
    );
  });

  test("GUARD first ONLINE via hub peer status triggers provisioning", async () => {
    const organization = await createOrg();
    const { created, baseline } = await createServerAndReset(
      organization.id,
      "GUARD",
    );
    const publicKey = `${"A".repeat(43)}=`;

    await prisma.server.update({
      where: { id: created.server.id },
      data: {
        tunnelPublicKey: publicKey,
        tunnelPeerIp: "10.8.0.5",
        lastAgentAt: new Date(),
      },
    });

    const response = await reportHubPeerStatus(fastify, {
      publicKey,
      serverId: created.server.id,
      tunnelUp: true,
    } as never);

    assert.equal(response.status, "ONLINE");

    const requests = await waitForNewRequests(organization.id, baseline, 1);
    assert.equal(requests.length - baseline, 1);
  });
});
