import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  AIClientError,
  type AIModelSize,
  type AIProvisionResponse,
} from "../../src/lib/ai.client.js";
import { ensureOrganizationAIModel } from "../../src/modules/organizations/organizations.ai.js";

// ==================================================================
// Fakes — تحاكي دلالات الـ updateMany الشرطي (مش mutex في الذاكرة)
// ==================================================================

type Status = "NONE" | "PENDING" | "TRAINING" | "READY" | "FAILED";

interface OrgRow {
  id: string;
  aiModelStatus: Status;
  aiModelRequestedAt: Date | null;
  aiModelReadyAt: Date | null;
  aiModelLastError: string | null;
  aiModelAttempts: number;
  sizeProfile: string;
}

interface UpdateManyArgs {
  where: {
    id?: string;
    aiModelStatus?: string | { in: string[] };
    aiModelRequestedAt?: Date;
  };
  data: Record<string, unknown>;
}

function createFakePrisma(row: OrgRow | null) {
  const updateManyCalls: UpdateManyArgs[] = [];
  let findUniqueCalls = 0;

  const organization = {
    async findUnique() {
      findUniqueCalls++;
      return row
        ? { aiModelStatus: row.aiModelStatus, sizeProfile: row.sizeProfile }
        : null;
    },
    async updateMany(args: UpdateManyArgs) {
      updateManyCalls.push(args);
      if (!row) return { count: 0 };
      if (args.where.id !== undefined && args.where.id !== row.id) {
        return { count: 0 };
      }

      const statusFilter = args.where.aiModelStatus;
      if (typeof statusFilter === "string") {
        if (statusFilter !== row.aiModelStatus) return { count: 0 };
      } else if (statusFilter) {
        if (!statusFilter.in.includes(row.aiModelStatus)) return { count: 0 };
      }

      if (args.where.aiModelRequestedAt instanceof Date) {
        const current = row.aiModelRequestedAt;
        if (
          !current ||
          current.getTime() !== args.where.aiModelRequestedAt.getTime()
        ) {
          return { count: 0 };
        }
      }

      const data = args.data;
      if (typeof data.aiModelStatus === "string") {
        row.aiModelStatus = data.aiModelStatus as Status;
      }
      if (data.aiModelRequestedAt !== undefined) {
        row.aiModelRequestedAt = data.aiModelRequestedAt as Date | null;
      }
      if (data.aiModelLastError !== undefined) {
        row.aiModelLastError = data.aiModelLastError as string | null;
      }
      const attempts = data.aiModelAttempts as
        { increment?: number } | undefined;
      if (attempts?.increment) row.aiModelAttempts += attempts.increment;

      return { count: 1 };
    },
  };

  return {
    prisma: { organization } as never,
    row,
    updateManyCalls,
    get findUniqueCalls() {
      return findUniqueCalls;
    },
  };
}

function createLogger() {
  const warns: Array<{ obj: unknown; msg: string }> = [];
  const infos: Array<{ obj: unknown; msg: string }> = [];

  const log = {
    warn: (obj: unknown, msg: string) => warns.push({ obj, msg }),
    info: (obj: unknown, msg: string) => infos.push({ obj, msg }),
    error: () => undefined,
    debug: () => undefined,
  };

  return { log: log as never, warns, infos };
}

function createClient(
  impl?: (orgId: string, size?: AIModelSize) => Promise<AIProvisionResponse>,
) {
  const calls: Array<{ orgId: string; size?: AIModelSize }> = [];

  const client = {
    async requestProvisioning(orgId: string, size?: AIModelSize) {
      calls.push({ orgId, size });
      if (impl) return impl(orgId, size);
      return {
        orgId,
        status: "accepted" as const,
        message: "queued",
        size: size ?? null,
      };
    },
  };

  return { client, calls };
}

function org(overrides: Partial<OrgRow> = {}): OrgRow {
  return {
    id: "org-1",
    aiModelStatus: "NONE",
    aiModelRequestedAt: null,
    aiModelReadyAt: null,
    aiModelLastError: null,
    aiModelAttempts: 0,
    sizeProfile: "medium",
    ...overrides,
  };
}

const ORG_ID = "org-1";

// ==================================================================

describe("Step 73 — ensureOrganizationAIModel", () => {
  test("READY organization returns without any database mutation", async () => {
    const row = org({ aiModelStatus: "READY", aiModelAttempts: 3 });
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "ready");
    assert.equal(result.claimed, false);
    assert.equal(db.updateManyCalls.length, 0);
    assert.equal(row.aiModelAttempts, 3);
    assert.equal(row.aiModelRequestedAt, null);
    assert.equal(calls.length, 0);
  });

  test("READY organization triggers zero AI HTTP requests", async () => {
    const db = createFakePrisma(org({ aiModelStatus: "READY" }));
    const { log } = createLogger();
    const { client, calls } = createClient();

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(calls.length, 0);
  });

  test("NONE organization is atomically claimed and moved to PENDING", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "requested");
    assert.equal(result.claimed, true);

    assert.equal(db.updateManyCalls.length, 1);
    const claim = db.updateManyCalls[0]!;
    assert.equal(claim.where.id, ORG_ID);
    assert.deepEqual(claim.where.aiModelStatus, { in: ["NONE", "FAILED"] });
    assert.equal(claim.data.aiModelStatus, "PENDING");
    assert.equal(claim.data.aiModelLastError, null);
    assert.deepEqual(claim.data.aiModelAttempts, { increment: 1 });
    assert.ok(claim.data.aiModelRequestedAt instanceof Date);

    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 1);
    assert.equal(calls.length, 1);
  });

  test("status listener observes PENDING only after the claim is committed", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const events: Array<{ status: Status; rowStatus: Status }> = [];
    const { client } = createClient();

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
      onStatusChange: (_organizationId, status) => {
        events.push({ status, rowStatus: row.aiModelStatus });
      },
    });

    assert.deepEqual(events, [{ status: "PENDING", rowStatus: "PENDING" }]);
  });

  test("a throwing status listener never breaks provisioning", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log, warns } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
      onStatusChange: () => {
        throw new Error("listener exploded");
      },
    });

    assert.equal(result.outcome, "requested");
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(calls.length, 1);
    assert.ok(
      warns.some((entry) => entry.msg.includes("listener failed")),
      "the listener failure must be logged",
    );
  });

  test("FAILED organization can be claimed for a new attempt", async () => {
    const row = org({
      aiModelStatus: "FAILED",
      aiModelAttempts: 2,
      aiModelLastError: "AI_CONNECTION_ERROR: boom",
      aiModelRequestedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "requested");
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 3);
    assert.equal(row.aiModelLastError, null);
    assert.equal(calls.length, 1);
  });

  test("PENDING organization does not send another AI request", async () => {
    const db = createFakePrisma(org({ aiModelStatus: "PENDING" }));
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "in_progress");
    assert.equal(result.claimed, false);
    assert.equal(calls.length, 0);
    assert.equal(db.updateManyCalls.length, 0);
  });

  test("TRAINING organization does not send another AI request", async () => {
    const db = createFakePrisma(org({ aiModelStatus: "TRAINING" }));
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "in_progress");
    assert.equal(calls.length, 0);
    assert.equal(db.updateManyCalls.length, 0);
  });

  test("nonexistent organization is handled safely", async () => {
    const db = createFakePrisma(null);
    const { log, warns } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: "missing-org",
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "not_found");
    assert.equal(result.claimed, false);
    assert.equal(calls.length, 0);
    assert.equal(db.updateManyCalls.length, 0);
    assert.equal(warns.length, 1);
  });

  test("empty organizationId never reaches the AI service", async () => {
    const db = createFakePrisma(null);
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: "   ",
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "not_found");
    assert.equal(calls.length, 0);
    assert.equal(db.findUniqueCalls, 0);
  });

  test("provisioning request uses the AI client with the org id and size profile", async () => {
    const db = createFakePrisma(org({ sizeProfile: "large" }));
    const { log } = createLogger();
    const { client, calls } = createClient();

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.deepEqual(calls, [{ orgId: ORG_ID, size: "large" }]);
  });

  test("unknown size profile is omitted instead of rejected", async () => {
    const db = createFakePrisma(org({ sizeProfile: "enterprise" }));
    const { log } = createLogger();
    const { client, calls } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "requested");
    assert.deepEqual(calls, [{ orgId: ORG_ID, size: undefined }]);
  });

  test("attempt count increments exactly once per successful claim", async () => {
    const row = org({ aiModelAttempts: 4 });
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client } = createClient();

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(row.aiModelAttempts, 5);
  });

  test("a lost claim sends no AI request", async () => {
    const { log } = createLogger();
    const { client, calls } = createClient();

    // Simulate a concurrent caller that already claimed the row: the
    // conditional update matches nothing even though the first read said NONE.
    const row = org();
    const raced = createFakePrisma(row);
    const originalFindUnique = raced.prisma.organization.findUnique;
    (raced.prisma.organization as { findUnique: unknown }).findUnique =
      async () => {
        const value = await originalFindUnique();
        row.aiModelStatus = "PENDING";
        return value;
      };

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: raced.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "claim_lost");
    assert.equal(result.claimed, false);
    assert.equal(calls.length, 0);
    assert.equal(row.aiModelAttempts, 0);
    assert.equal(row.aiModelStatus, "PENDING");
  });

  test("AI service failure logs a warning, marks FAILED and does not throw", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log, warns } = createLogger();
    const { client } = createClient(async () => {
      throw new AIClientError("AI_CONNECTION_ERROR", "Failed to connect");
    });

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "failed");
    assert.equal(result.claimed, true);
    assert.equal(row.aiModelStatus, "FAILED");
    assert.match(row.aiModelLastError ?? "", /AI_CONNECTION_ERROR/);
    assert.equal(row.aiModelAttempts, 1);
    assert.equal(warns.length, 1);
  });

  test("failure rollback is conditional on the claim owned by this attempt", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client } = createClient(async () => {
      throw new AIClientError("AI_SERVICE_UNAVAILABLE", "unavailable");
    });

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    const rollback = db.updateManyCalls[1]!;
    assert.equal(rollback.where.id, ORG_ID);
    assert.equal(rollback.where.aiModelStatus, "PENDING");
    assert.ok(rollback.where.aiModelRequestedAt instanceof Date);
    assert.equal(rollback.data.aiModelStatus, "FAILED");
    assert.equal(rollback.data.aiModelAttempts, undefined);
  });

  test("status listener sees FAILED after a successful rollback", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const events: Array<{ status: Status; rowStatus: Status }> = [];
    const { client } = createClient(async () => {
      throw new AIClientError("AI_CONNECTION_ERROR", "Failed to connect");
    });

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
      onStatusChange: (_organizationId, status) => {
        events.push({ status, rowStatus: row.aiModelStatus });
      },
    });

    assert.deepEqual(events, [
      { status: "PENDING", rowStatus: "PENDING" },
      { status: "FAILED", rowStatus: "FAILED" },
    ]);
  });

  test("no FAILED event is emitted when the rollback loses the race", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const events: Status[] = [];
    const { client } = createClient(async () => {
      row.aiModelStatus = "READY";
      row.aiModelRequestedAt = new Date("2030-01-01T00:00:00.000Z");
      throw new AIClientError("AI_CONNECTION_ERROR", "Failed to connect");
    });

    await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
      onStatusChange: (_organizationId, status) => events.push(status),
    });

    assert.deepEqual(events, ["PENDING"]);
  });

  test("failure handling does not overwrite a newer state", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client } = createClient(async () => {
      // A newer lifecycle event already moved the organization forward.
      row.aiModelStatus = "READY";
      row.aiModelRequestedAt = new Date("2030-01-01T00:00:00.000Z");
      throw new AIClientError("AI_CONNECTION_ERROR", "Failed to connect");
    });

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "failed");
    assert.equal(row.aiModelStatus, "READY");
    assert.equal(row.aiModelLastError, null);
  });

  test("timeout leaves the organization PENDING instead of allowing a duplicate attempt", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log, warns } = createLogger();
    const { client } = createClient(async () => {
      throw new AIClientError("AI_TIMEOUT", "timed out", { retryable: true });
    });

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "uncertain");
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(db.updateManyCalls.length, 1);
    assert.equal(warns.length, 1);
  });

  test("an unexpected 2xx body leaves the organization PENDING", async () => {
    const row = org();
    const db = createFakePrisma(row);
    const { log } = createLogger();
    const { client } = createClient(async () => {
      throw new AIClientError("AI_INVALID_RESPONSE", "bad body");
    });

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma: db.prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "uncertain");
    assert.equal(row.aiModelStatus, "PENDING");
  });

  test("database failures never escape to the caller", async () => {
    const { log, warns } = createLogger();
    const { client, calls } = createClient();
    const prisma = {
      organization: {
        async findUnique() {
          throw new Error("database is down");
        },
        async updateMany() {
          throw new Error("database is down");
        },
      },
    } as never;

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "error");
    assert.equal(result.claimed, false);
    assert.equal(calls.length, 0);
    assert.equal(warns.length, 1);
  });

  test("never opens a Prisma transaction", async () => {
    let transactions = 0;
    const row = org();
    const db = createFakePrisma(row);
    const prisma = {
      organization: db.prisma.organization,
      async $transaction() {
        transactions++;
        throw new Error("transactions are not allowed here");
      },
    } as never;

    const { log } = createLogger();
    const { client } = createClient();

    const result = await ensureOrganizationAIModel({
      organizationId: ORG_ID,
      prisma,
      log,
      client,
    });

    assert.equal(result.outcome, "requested");
    assert.equal(transactions, 0);
  });
});
