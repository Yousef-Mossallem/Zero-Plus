import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { PrismaClient, type AIModelStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyBaseLogger } from "fastify";

import {
  sweepAiModelStatus,
  type AiModelStatusEventPayload,
} from "../../src/modules/organizations/aiModel.sweeper.js";
import type {
  AIProvisionResponse,
  AIProvisioningStatusResponse,
} from "../../src/lib/ai.client.js";

// ==================================================================
// Real PostgreSQL + the real sweeper write path.
//
// The AI service itself is faked in-process: these tests are about the
// Backend decision -> compare-and-set -> persisted state -> event sequence,
// not about the HTTP contract (covered by organizations.ai.test.ts).
// ==================================================================

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required for integration tests");
}

const RUN_ID = randomUUID().slice(0, 8);
const SLUG_PREFIX = `falvex-t76-db-${RUN_ID}-`;

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: DATABASE_URL }),
});

const log = {
  warn: () => undefined,
  info: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as FastifyBaseLogger;

interface OrgOverrides {
  status: AIModelStatus;
  requestedAt?: Date | null;
  readyAt?: Date | null;
  attempts?: number;
}

async function createOrg(overrides: OrgOverrides) {
  const slug = `${SLUG_PREFIX}${randomUUID().slice(0, 8)}`;
  return prisma.organization.create({
    data: {
      name: `Step 76 DB integration ${slug}`,
      slug,
      sizeProfile: "small",
      aiModelStatus: overrides.status,
      aiModelRequestedAt: overrides.requestedAt ?? null,
      aiModelReadyAt: overrides.readyAt ?? null,
      aiModelAttempts: overrides.attempts ?? 0,
    },
  });
}

function aiStatus(
  orgId: string,
  overrides: Partial<AIProvisioningStatusResponse> = {},
): AIProvisioningStatusResponse {
  return {
    orgId,
    status: "training",
    modelReady: false,
    size: "small",
    attempts: 1,
    updatedAt: Math.floor(Date.now() / 1000),
    error: null,
    modelVersion: null,
    trainedAt: null,
    trainingSource: null,
    ...overrides,
  };
}

function createClient(
  responses: Record<string, AIProvisioningStatusResponse>,
  activeIds: string[] = [],
) {
  return {
    async getProvisioningStatus(
      orgId: string,
    ): Promise<AIProvisioningStatusResponse> {
      const response = responses[orgId];
      if (!response) throw new Error(`no fake status for ${orgId}`);
      return response;
    },
    async requestProvisioning(orgId: string): Promise<AIProvisionResponse> {
      throw new Error(`unexpected provisioning request for ${orgId}`);
    },
    async listActiveProvisioning(): Promise<string[]> {
      return activeIds;
    },
  };
}

function sweep(
  client: ReturnType<typeof createClient>,
  events: AiModelStatusEventPayload[],
) {
  return sweepAiModelStatus({
    prisma,
    log,
    client,
    batchSize: 50,
    maxAttempts: 3,
    staleAfterMs: 7_800_000,
    onStatusChange: (payload) => {
      events.push(payload);
    },
  });
}

describe("Step 76 — AI model sweeper (real database)", () => {
  after(async () => {
    await prisma.organization.deleteMany({
      where: { slug: { startsWith: SLUG_PREFIX } },
    });
    await prisma.$disconnect();
  });

  test("a successful initial training becomes READY and persists readiness", async () => {
    const now = Date.now();
    const organization = await createOrg({
      status: "PENDING",
      requestedAt: new Date(now),
    });
    const events: AiModelStatusEventPayload[] = [];
    const client = createClient({
      [organization.id]: aiStatus(organization.id, {
        status: "ready",
        modelReady: true,
        modelVersion: 4,
        trainedAt: Math.floor(now / 1000),
        trainingSource: "bootstrap",
      }),
    });

    const result = await sweep(client, events);

    const persisted = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(result.updated, 1);
    assert.equal(persisted.aiModelStatus, "READY");
    assert.ok(persisted.aiModelReadyAt instanceof Date);
    assert.equal(persisted.aiModelLastError, null);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, "READY");
    assert.equal(events[0]?.modelVersion, 4);
    assert.equal(events[0]?.trainingSource, "bootstrap");
    assert.equal(events[0]?.retraining, false);
  });

  test("a failed initial training is persisted as FAILED, never READY", async () => {
    const organization = await createOrg({
      status: "PENDING",
      requestedAt: new Date(),
      attempts: 3,
    });
    const events: AiModelStatusEventPayload[] = [];
    const client = createClient({
      [organization.id]: aiStatus(organization.id, {
        status: "failed",
        modelReady: false,
        error: "detector exploded",
      }),
    });

    const result = await sweep(client, events);

    const persisted = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(result.updated, 1);
    assert.equal(persisted.aiModelStatus, "FAILED");
    assert.equal(persisted.aiModelReadyAt, null);
    assert.match(String(persisted.aiModelLastError), /detector exploded/);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, "FAILED");
  });

  test("retraining started by the AI service moves READY to TRAINING", async () => {
    const readyAt = new Date(Date.now() - 86_400_000);
    const organization = await createOrg({
      status: "READY",
      requestedAt: new Date(Date.now() - 60_000),
      readyAt,
      attempts: 1,
    });
    const events: AiModelStatusEventPayload[] = [];
    // A READY organization only enters the sweep through the AI service's
    // active-run list; this is what makes automatic retraining visible.
    const client = createClient(
      {
        [organization.id]: aiStatus(organization.id, {
          status: "training",
          modelReady: true,
          modelVersion: 5,
        }),
      },
      [organization.id],
    );

    const result = await sweep(client, events);

    const persisted = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(result.updated, 1);
    assert.equal(persisted.aiModelStatus, "TRAINING");
    assert.deepEqual(persisted.aiModelReadyAt, readyAt);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, "TRAINING");
    assert.equal(events[0]?.retraining, true);
  });

  test("a failed retraining restores READY instead of destroying the usable model", async () => {
    const readyAt = new Date(Date.now() - 86_400_000);
    const organization = await createOrg({
      status: "TRAINING",
      requestedAt: new Date(Date.now() - 60_000),
      readyAt,
      attempts: 2,
    });
    const events: AiModelStatusEventPayload[] = [];
    const client = createClient({
      [organization.id]: aiStatus(organization.id, {
        status: "failed",
        modelReady: true,
        error: "retraining crashed",
      }),
    });

    const result = await sweep(client, events);

    const persisted = await prisma.organization.findUniqueOrThrow({
      where: { id: organization.id },
    });
    assert.equal(result.updated, 1);
    assert.equal(persisted.aiModelStatus, "READY");
    assert.deepEqual(persisted.aiModelReadyAt, readyAt);
    assert.equal(persisted.aiModelLastError, null);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, "READY");
    assert.match(String(events[0]?.error), /retraining crashed/);
  });

  test("organizations are isolated from each other in one sweep", async () => {
    const readyOrg = await createOrg({
      status: "PENDING",
      requestedAt: new Date(),
    });
    const failedOrg = await createOrg({
      status: "PENDING",
      requestedAt: new Date(),
      attempts: 3,
    });
    const events: AiModelStatusEventPayload[] = [];
    const client = createClient({
      [readyOrg.id]: aiStatus(readyOrg.id, {
        status: "ready",
        modelReady: true,
        modelVersion: 2,
        trainingSource: "bootstrap",
      }),
      [failedOrg.id]: aiStatus(failedOrg.id, {
        status: "failed",
        modelReady: false,
        error: "bad data",
      }),
    });

    const result = await sweep(client, events);

    const [persistedReady, persistedFailed] = await Promise.all([
      prisma.organization.findUniqueOrThrow({ where: { id: readyOrg.id } }),
      prisma.organization.findUniqueOrThrow({ where: { id: failedOrg.id } }),
    ]);
    assert.equal(result.updated, 2);
    assert.equal(persistedReady.aiModelStatus, "READY");
    assert.equal(persistedFailed.aiModelStatus, "FAILED");
    assert.equal(events.length, 2);
    assert.deepEqual(
      events.map((event) => [event.organizationId, event.status]).sort(),
      [
        [failedOrg.id, "FAILED"],
        [readyOrg.id, "READY"],
      ].sort(),
    );
  });
});
