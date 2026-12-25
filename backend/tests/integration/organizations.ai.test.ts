import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyBaseLogger } from "fastify";

// ==================================================================
// قاعدة بيانات حقيقية + HTTP حقيقي (الـ AI service متوقّع على سيرفر محلي)
// ==================================================================

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_ID = randomUUID().slice(0, 8);
const SLUG_PREFIX = `falvex-t73-${RUN_ID}-`;
const ADMIN_KEY = "integration-test-admin-key";

// ------------------------------------------------------------------
// Fake AI service — نفس عقد /admin/provision اللي بيستخدمه الـ AI client
// ------------------------------------------------------------------

interface ReceivedRequest {
  method: string;
  path: string;
  adminKey: string | undefined;
  body: Record<string, unknown> | null;
  txDepth: number;
}

type Behaviour =
  | { kind: "accept" }
  | { kind: "reject"; status: number; detail: string }
  | { kind: "slow"; delayMs: number };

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

function send(res: ServerResponse, status: number, body: unknown): void {
  try {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  } catch {
    // العميل قطع الاتصال (timeout) — متوقع في اختبار الـ timeout
  }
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
      adminKey: req.headers["x-admin-key"] as string | undefined,
      body,
      txDepth,
    });

    const current = behaviour;

    if (current.kind === "slow") {
      await new Promise((resolve) => setTimeout(resolve, current.delayMs));
      send(res, 202, {
        org_id: body?.org_id ?? "unknown",
        status: "accepted",
        message: "queued",
        size: body?.size ?? null,
      });
      return;
    }

    if (current.kind === "reject") {
      send(res, current.status, { detail: current.detail });
      return;
    }

    send(res, 202, {
      org_id: body?.org_id ?? "unknown",
      status: "accepted",
      message: "Provisioning has been queued",
      size: body?.size ?? null,
    });
  })();
});

await new Promise<void>((resolve) => aiServer.listen(0, "127.0.0.1", resolve));
const AI_BASE_URL = `http://127.0.0.1:${(aiServer.address() as AddressInfo).port}`;

process.env.AI_SERVICE_URL = AI_BASE_URL;
process.env.AI_ADMIN_API_KEY = ADMIN_KEY;

// الـ singleton بيتقرأ من البيئة وقت تحميل الموديول، فلازم الـ import بعد الضبط
const { ensureOrganizationAIModel } =
  await import("../../src/modules/organizations/organizations.ai.js");
const { AIClient } = await import("../../src/lib/ai.client.js");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: DATABASE_URL }),
});

/**
 * Prisma مغلّف بعدّاد للـ transactions: أي طلب HTTP بيوصل والـ transaction
 * مفتوح بيتسجّل بـ txDepth > 0.
 */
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

const log = {
  warn: () => undefined,
  info: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as FastifyBaseLogger;

function makeClient(
  overrides: { timeoutMs?: number; maxRetries?: number } = {},
) {
  return new AIClient({
    baseUrl: AI_BASE_URL,
    adminKey: ADMIN_KEY,
    timeoutMs: overrides.timeoutMs ?? 2_000,
    maxRetries: overrides.maxRetries ?? 0,
    retryDelayMs: 10,
  });
}

async function createOrg(
  overrides: {
    aiModelStatus?: "NONE" | "PENDING" | "TRAINING" | "READY" | "FAILED";
    aiModelAttempts?: number;
    sizeProfile?: string;
  } = {},
) {
  const slug = `${SLUG_PREFIX}${randomUUID().slice(0, 8)}`;
  return prisma.organization.create({
    data: {
      name: `Step 73 integration ${slug}`,
      slug,
      sizeProfile: overrides.sizeProfile ?? "medium",
      ...(overrides.aiModelStatus
        ? { aiModelStatus: overrides.aiModelStatus }
        : {}),
      ...(overrides.aiModelAttempts !== undefined
        ? { aiModelAttempts: overrides.aiModelAttempts }
        : {}),
    },
  });
}

function requestsFor(orgId: string): ReceivedRequest[] {
  return received.filter((r) => r.body?.org_id === orgId);
}

describe("Step 73 — organization AI provisioning (real database + real HTTP)", () => {
  after(async () => {
    await prisma.organization.deleteMany({
      where: { slug: { startsWith: SLUG_PREFIX } },
    });
    await prisma.$disconnect();
    await new Promise<void>((resolve) => aiServer.close(() => resolve()));
  });

  test("concurrent callers produce exactly one claim and one AI request", async () => {
    const organization = await createOrg();
    const before = received.length;

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        ensureOrganizationAIModel({
          organizationId: organization.id,
          prisma: instrumentedPrisma,
          log,
          trigger: "concurrency-test",
          client: makeClient(),
        }),
      ),
    );

    const claimed = results.filter((r) => r.claimed);
    assert.equal(
      claimed.length,
      1,
      "exactly one caller may claim provisioning",
    );
    assert.equal(claimed[0]!.outcome, "requested");

    assert.equal(
      results.filter((r) => r.outcome === "claim_lost").length,
      7,
      "every other caller must lose the claim",
    );

    const requests = requestsFor(organization.id);
    assert.equal(
      requests.length,
      1,
      "exactly one provisioning request is sent",
    );
    assert.equal(requests[0]!.method, "POST");
    assert.equal(requests[0]!.path, "/admin/provision");
    assert.equal(requests[0]!.adminKey, ADMIN_KEY);
    assert.equal(requests[0]!.body?.size, "medium");
    assert.equal(received.length - before, 1);

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 1);
    assert.ok(row.aiModelRequestedAt instanceof Date);
    assert.equal(row.aiModelLastError, null);
  });

  test("READY organization causes zero HTTP requests and zero writes", async () => {
    const organization = await createOrg({
      aiModelStatus: "READY",
      aiModelAttempts: 4,
    });
    const before = received.length;

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "ready");
    assert.equal(received.length, before);

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelStatus, "READY");
    assert.equal(row.aiModelAttempts, 4);
    assert.equal(row.aiModelRequestedAt, null);
    assert.equal(row.aiModelReadyAt, null);
  });

  test("PENDING organization does not trigger another AI request", async () => {
    const organization = await createOrg({
      aiModelStatus: "PENDING",
      aiModelAttempts: 1,
    });
    const before = received.length;

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "in_progress");
    assert.equal(received.length, before);

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelAttempts, 1);
  });

  test("TRAINING organization does not trigger another AI request", async () => {
    const organization = await createOrg({ aiModelStatus: "TRAINING" });
    const before = received.length;

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "in_progress");
    assert.equal(received.length, before);
  });

  test("FAILED organization is claimed for a new attempt", async () => {
    const organization = await createOrg({
      aiModelStatus: "FAILED",
      aiModelAttempts: 2,
    });
    await prisma.organization.update({
      where: { id: organization.id },
      data: { aiModelLastError: "previous failure" },
    });

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "requested");

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 3);
    assert.equal(row.aiModelLastError, null);
    assert.equal(requestsFor(organization.id).length, 1);
  });

  test("nonexistent organization never reaches the AI service", async () => {
    const before = received.length;

    const result = await ensureOrganizationAIModel({
      organizationId: randomUUID(),
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "not_found");
    assert.equal(received.length, before);
  });

  test("default wiring uses the centralized AI client against the real HTTP endpoint", async () => {
    const organization = await createOrg({ sizeProfile: "small" });

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      trigger: "default-client",
    });

    assert.equal(result.outcome, "requested");
    assert.equal(result.aiStatus, "accepted");

    const requests = requestsFor(organization.id);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.body?.size, "small");
  });

  test("a definitively rejected request marks the organization FAILED", async () => {
    behaviour = { kind: "reject", status: 503, detail: "at capacity" };
    try {
      const organization = await createOrg({ aiModelAttempts: 1 });

      const result = await ensureOrganizationAIModel({
        organizationId: organization.id,
        prisma: instrumentedPrisma,
        log,
        client: makeClient(),
      });

      assert.equal(result.outcome, "failed");
      assert.equal(result.claimed, true);

      const row = await prisma.organization.findUniqueOrThrow({
        where: { id: organization.id },
      });
      assert.equal(row.aiModelStatus, "FAILED");
      assert.equal(row.aiModelAttempts, 2, "attempts must not be reset");
      assert.match(row.aiModelLastError ?? "", /AI_SERVICE_UNAVAILABLE/);
      assert.ok(!/integration-test-admin-key/.test(row.aiModelLastError ?? ""));
    } finally {
      behaviour = { kind: "accept" };
    }
  });

  test("a timed out request leaves the organization PENDING", async () => {
    behaviour = { kind: "slow", delayMs: 1_500 };
    try {
      const organization = await createOrg();

      const result = await ensureOrganizationAIModel({
        organizationId: organization.id,
        prisma: instrumentedPrisma,
        log,
        client: makeClient({ timeoutMs: 300 }),
      });

      assert.equal(result.outcome, "uncertain");

      const row = await prisma.organization.findUniqueOrThrow({
        where: { id: organization.id },
      });
      assert.equal(row.aiModelStatus, "PENDING");
      assert.equal(row.aiModelLastError, null);
    } finally {
      behaviour = { kind: "accept" };
    }
  });

  test("failure handling does not overwrite a newer state", async () => {
    const organization = await createOrg();

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: {
        async requestProvisioning() {
          // حالة أحدث: الـ AI service بلّغ إن التدريب شغال
          await prisma.organization.update({
            where: { id: organization.id },
            data: { aiModelStatus: "TRAINING" },
          });
          const { AIClientError } = await import("../../src/lib/ai.client.js");
          throw new AIClientError("AI_CONNECTION_ERROR", "connection dropped");
        },
      },
    });

    assert.equal(result.outcome, "failed");

    const row = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(row.aiModelStatus, "TRAINING");
    assert.equal(row.aiModelLastError, null);
  });

  test("no AI network call happens inside a Prisma transaction", async () => {
    const organization = await createOrg();

    const result = await ensureOrganizationAIModel({
      organizationId: organization.id,
      prisma: instrumentedPrisma,
      log,
      client: makeClient(),
    });

    assert.equal(result.outcome, "requested");

    const requests = requestsFor(organization.id);
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0]!.txDepth,
      0,
      "the provisioning request must be sent outside any transaction",
    );
  });

  test("the transaction detector actually observes an in-transaction request", async () => {
    const organization = await createOrg();

    await instrumentedPrisma.$transaction(async () => {
      await ensureOrganizationAIModel({
        organizationId: organization.id,
        prisma: instrumentedPrisma,
        log,
        client: makeClient(),
      });
    });

    const requests = requestsFor(organization.id);
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0]!.txDepth,
      1,
      "detector sanity check: an in-transaction call is visible",
    );
  });
});
