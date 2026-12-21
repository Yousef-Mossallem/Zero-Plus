import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  AIClientError,
  type AIModelSize,
  type AIProvisioningStatus,
  type AIProvisioningStatusResponse,
  type AIProvisionResponse,
} from "../../src/lib/ai.client.js";
import {
  AI_MODEL_SWEEPER_DEFAULTS,
  decideAiModelSweep,
  getAiModelSweeperHandle,
  resolveAiModelSweeperConfig,
  safeAiErrorMessage,
  startAiModelSweeper,
  sweepAiModelStatus,
  type AiModelSweeperConfig,
} from "../../src/modules/organizations/aiModel.sweeper.js";

// ==================================================================
// Fakes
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
    aiModelRequestedAt?: Date | null;
  };
  data: Record<string, unknown>;
}

interface FindManyArgs {
  where: {
    aiModelStatus?: { in: string[] };
    id?: { in: string[] };
  };
  take?: number;
}

function matches(row: OrgRow, where: UpdateManyArgs["where"]): boolean {
  if (where.id !== undefined && where.id !== row.id) return false;

  const statusFilter = where.aiModelStatus;
  if (typeof statusFilter === "string") {
    if (statusFilter !== row.aiModelStatus) return false;
  } else if (statusFilter) {
    if (!statusFilter.in.includes(row.aiModelStatus)) return false;
  }

  if ("aiModelRequestedAt" in where) {
    const expected = where.aiModelRequestedAt;
    if (expected === null || expected === undefined) {
      if (row.aiModelRequestedAt !== null) return false;
    } else if (
      !row.aiModelRequestedAt ||
      row.aiModelRequestedAt.getTime() !== expected.getTime()
    ) {
      return false;
    }
  }

  return true;
}

function applyData(row: OrgRow, data: Record<string, unknown>): void {
  if (typeof data.aiModelStatus === "string") {
    row.aiModelStatus = data.aiModelStatus as Status;
  }
  if ("aiModelRequestedAt" in data) {
    row.aiModelRequestedAt = (data.aiModelRequestedAt as Date | null) ?? null;
  }
  if ("aiModelReadyAt" in data) {
    row.aiModelReadyAt = (data.aiModelReadyAt as Date | null) ?? null;
  }
  if ("aiModelLastError" in data) {
    row.aiModelLastError = (data.aiModelLastError as string | null) ?? null;
  }
  const attempts = data.aiModelAttempts as { increment?: number } | undefined;
  if (attempts?.increment) row.aiModelAttempts += attempts.increment;
}

function createFakePrisma(rows: OrgRow[]) {
  const updateManyCalls: UpdateManyArgs[] = [];
  const findManyCalls: FindManyArgs[] = [];
  const findUniqueCalls: string[] = [];

  const organization = {
    async findMany(args: FindManyArgs) {
      findManyCalls.push(args);
      const idFilter = args.where.id?.in;
      const allowed = args.where.aiModelStatus?.in ?? [];
      const filtered = rows
        .filter((row) =>
          idFilter
            ? idFilter.includes(row.id)
            : allowed.includes(row.aiModelStatus),
        )
        .sort((a, b) => {
          const left =
            a.aiModelRequestedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
          const right =
            b.aiModelRequestedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
          return left - right;
        });
      const selected =
        args.take === undefined ? filtered : filtered.slice(0, args.take);

      return selected.map((row) => ({
        id: row.id,
        aiModelStatus: row.aiModelStatus,
        aiModelRequestedAt: row.aiModelRequestedAt,
        aiModelReadyAt: row.aiModelReadyAt,
        aiModelAttempts: row.aiModelAttempts,
      }));
    },

    async findUnique(args: { where: { id: string } }) {
      findUniqueCalls.push(args.where.id);
      const row = rows.find((candidate) => candidate.id === args.where.id);
      return row
        ? { aiModelStatus: row.aiModelStatus, sizeProfile: row.sizeProfile }
        : null;
    },

    async updateMany(args: UpdateManyArgs) {
      updateManyCalls.push(args);
      const targets = rows.filter((row) => matches(row, args.where));
      for (const row of targets) applyData(row, args.data);
      return { count: targets.length };
    },
  };

  return {
    prisma: { organization } as never,
    updateManyCalls,
    findManyCalls,
    findUniqueCalls,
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
    fatal: () => undefined,
    trace: () => undefined,
    child: () => log,
    level: "info",
  };

  return { log: log as never, warns, infos };
}

function createClient(
  statusImpl: (
    orgId: string,
  ) => Promise<AIProvisioningStatusResponse> | AIProvisioningStatusResponse,
  provisionImpl?: (
    orgId: string,
    size?: AIModelSize,
  ) => Promise<AIProvisionResponse>,
  activeImpl?: () => Promise<string[]>,
) {
  const statusCalls: string[] = [];
  const provisionCalls: Array<{ orgId: string; size?: AIModelSize }> = [];
  const activeCalls: number[] = [];
  let active = 0;
  let maxActive = 0;

  const client = {
    async getProvisioningStatus(orgId: string) {
      statusCalls.push(orgId);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await statusImpl(orgId);
      } finally {
        active--;
      }
    },
    async requestProvisioning(orgId: string, size?: AIModelSize) {
      provisionCalls.push({ orgId, size });
      if (provisionImpl) return provisionImpl(orgId, size);
      return {
        orgId,
        status: "accepted" as const,
        message: "queued",
        size: size ?? null,
      };
    },
    async listActiveProvisioning() {
      activeCalls.push(Date.now());
      if (activeImpl) return activeImpl();
      return [];
    },
  };

  return {
    client,
    statusCalls,
    provisionCalls,
    activeCalls,
    get maxActive() {
      return maxActive;
    },
  };
}

function org(overrides: Partial<OrgRow> = {}): OrgRow {
  return {
    id: "org-1",
    aiModelStatus: "PENDING",
    aiModelRequestedAt: new Date("2026-01-01T00:00:00.000Z"),
    aiModelReadyAt: null,
    aiModelLastError: null,
    aiModelAttempts: 1,
    sizeProfile: "medium",
    ...overrides,
  };
}

function aiResponse(
  overrides: Partial<AIProvisioningStatusResponse> = {},
): AIProvisioningStatusResponse {
  return {
    orgId: "org-1",
    status: "training" as AIProvisioningStatus,
    modelReady: false,
    size: "medium",
    attempts: 1,
    updatedAt: null,
    error: null,
    modelVersion: null,
    trainedAt: null,
    trainingSource: null,
    ...overrides,
  };
}

const NOW = new Date("2026-01-01T00:10:00.000Z");
const FRESH_REQUESTED_AT = new Date("2026-01-01T00:05:00.000Z");
const STALE_AFTER_MS = 600_000;

function sweepOptions(
  db: ReturnType<typeof createFakePrisma>,
  log: unknown,
  client: unknown,
  overrides: Record<string, unknown> = {},
) {
  return {
    prisma: db.prisma,
    log: log as never,
    client: client as never,
    now: NOW,
    staleAfterMs: STALE_AFTER_MS,
    maxAttempts: 3,
    batchSize: 50,
    ...overrides,
  };
}

// ==================================================================
// 76.2 — pure decision
// ==================================================================

describe("Step 76 — decideAiModelSweep", () => {
  const base = {
    requestedAt: FRESH_REQUESTED_AT,
    attempts: 1,
    now: NOW,
    staleAfterMs: STALE_AFTER_MS,
    maxAttempts: 3,
  };

  test("requested and accepted keep the organization PENDING", () => {
    for (const status of ["requested", "accepted"] as const) {
      const decision = decideAiModelSweep({
        ...base,
        dbStatus: "PENDING",
        ai: aiResponse({ status }),
      });
      assert.equal(decision.action, "none", `status ${status}`);
    }
  });

  test("training advances PENDING to TRAINING", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "PENDING",
      ai: aiResponse({ status: "training" }),
    });
    assert.equal(decision.action, "set_training");
  });

  test("training on an already TRAINING organization changes nothing", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      ai: aiResponse({ status: "training" }),
    });
    assert.equal(decision.action, "none");
  });

  test("an in-flight status never downgrades TRAINING back to PENDING", () => {
    for (const status of ["requested", "accepted"] as const) {
      const decision = decideAiModelSweep({
        ...base,
        dbStatus: "TRAINING",
        ai: aiResponse({ status }),
      });
      assert.equal(decision.action, "none", `status ${status}`);
    }
  });

  test("ready is the only status that produces READY", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      ai: aiResponse({ status: "ready", modelReady: true }),
    });
    assert.equal(decision.action, "set_ready");
  });

  test("ready with model_ready=false never produces READY", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      ai: aiResponse({ status: "ready", modelReady: false }),
    });
    assert.equal(decision.action, "set_failed");
    assert.equal(
      decision.action === "set_failed" && decision.reason,
      "ai_ready_without_model",
    );
  });

  test("READY with status=ready and model_ready=false fails once stale", () => {
    const fresh = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "ready", modelReady: false }),
    });
    assert.equal(fresh.action, "none");

    const stale = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "ready", modelReady: false }),
    });
    assert.equal(stale.action, "set_failed");
  });

  test("model_ready with no provisioning state produces READY", () => {
    for (const status of ["not_started", "none"] as const) {
      const decision = decideAiModelSweep({
        ...base,
        dbStatus: "PENDING",
        ai: aiResponse({ status, modelReady: true }),
      });
      assert.equal(decision.action, "set_ready", `status ${status}`);
    }
  });

  test("unknown never becomes READY even when model_ready is true", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "PENDING",
      ai: aiResponse({ status: "unknown", modelReady: true }),
    });
    assert.notEqual(decision.action, "set_ready");
  });

  test("not_started without a ready model never becomes READY", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "PENDING",
      ai: aiResponse({ status: "not_started", modelReady: false }),
    });
    assert.equal(decision.action, "none");
  });

  test("failed is a definitive failure", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      ai: aiResponse({ status: "failed", error: "worker crashed" }),
    });
    assert.equal(decision.action, "set_failed");
    assert.equal(decision.action === "set_failed" && decision.retry, true);
  });

  test("a stalled training attempt is marked stale", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "training", updatedAt: null }),
    });
    assert.equal(decision.action, "set_failed");
    assert.equal(
      decision.action === "set_failed" && decision.reason,
      "stale_training",
    );
  });

  test("recent AI progress prevents a stale verdict", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({
        status: "training",
        updatedAt: NOW.getTime() / 1000 - 5,
      }),
    });
    assert.equal(decision.action, "none");
  });

  test("retry is not offered once max attempts are reached", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "PENDING",
      attempts: 3,
      ai: aiResponse({ status: "failed", error: "boom" }),
    });
    assert.equal(decision.action, "set_failed");
    assert.equal(decision.action === "set_failed" && decision.retry, false);
  });

  test("a future AI updated_at is ignored instead of hiding a stalled attempt", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({
        status: "training",
        updatedAt: (NOW.getTime() + 86_400_000) / 1000,
      }),
    });
    assert.equal(decision.action, "set_failed");
  });

  test("a READY organization with an in-flight retraining becomes TRAINING", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "training", modelReady: true }),
    });

    assert.deepEqual(decision, {
      action: "set_training",
      reason: "retraining_in_progress",
    });
  });

  test("a stalled retraining on READY keeps the model when it is still on disk", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "training", modelReady: true }),
    });

    assert.equal(decision.action, "none");
    assert.match(decision.reason, /model_intact/);
  });

  test("a stalled retraining on READY fails when the model is gone", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "training", modelReady: false }),
    });

    assert.equal(decision.action, "set_failed");
    assert.equal(decision.action === "set_failed" && decision.retry, true);
  });

  test("a failed retraining restores READY when the previous model survives", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({
        status: "failed",
        modelReady: true,
        error: "retraining crashed",
      }),
    });

    assert.equal(decision.action, "restore_ready");
    assert.match(
      decision.action === "restore_ready" ? decision.reason : "",
      /model_intact/,
    );
    assert.equal(
      decision.action === "restore_ready" ? decision.error : null,
      "AI service reported: retraining crashed",
    );
  });

  test("a failed retraining fails when the previous model is gone", () => {
    const decision = decideAiModelSweep({
      ...base,
      dbStatus: "TRAINING",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "failed", modelReady: false }),
    });

    assert.equal(decision.action, "set_failed");
  });

  test("READY with a missing model is only failed once the attempt is stale", () => {
    const fresh = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "not_started", modelReady: false }),
    });
    assert.equal(fresh.action, "none");

    const stale = decideAiModelSweep({
      ...base,
      dbStatus: "READY",
      readyAt: new Date("2025-12-01T00:00:00.000Z"),
      requestedAt: new Date("2025-12-01T00:00:00.000Z"),
      ai: aiResponse({ status: "not_started", modelReady: false }),
    });
    assert.equal(stale.action, "set_failed");
  });
});

describe("Step 76 — safeAiErrorMessage", () => {
  test("falls back to a generic message", () => {
    assert.equal(
      safeAiErrorMessage(null),
      "AI service reported provisioning failure",
    );
    assert.equal(
      safeAiErrorMessage("   "),
      "AI service reported provisioning failure",
    );
  });

  test("is bounded and strips control characters", () => {
    const message = safeAiErrorMessage(`boom\n\u0000${"x".repeat(500)}`);
    assert.ok(message.length <= 200);
    assert.ok(!message.includes("\n"));
    assert.ok(!message.includes("\u0000"));
  });
});

describe("Step 76 — resolveAiModelSweeperConfig", () => {
  test("uses the documented defaults", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      NODE_ENV: "production",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, true);
    assert.equal(config.intervalMs, 60_000);
    assert.equal(config.maxAttempts, 3);
    assert.equal(config.batchSize, 50);
    assert.equal(config.staleAfterMs, 7_800_000);
    assert.deepEqual(
      {
        intervalMs: config.intervalMs,
        maxAttempts: config.maxAttempts,
        batchSize: config.batchSize,
        staleAfterMs: config.staleAfterMs,
      },
      {
        intervalMs: AI_MODEL_SWEEPER_DEFAULTS.intervalMs,
        maxAttempts: AI_MODEL_SWEEPER_DEFAULTS.maxAttempts,
        batchSize: AI_MODEL_SWEEPER_DEFAULTS.batchSize,
        staleAfterMs: AI_MODEL_SWEEPER_DEFAULTS.staleAfterMs,
      },
    );
  });

  test("reads the configured values", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      AI_MODEL_SWEEPER_ENABLED: "true",
      AI_MODEL_SWEEP_INTERVAL_MS: "30000",
      AI_MODEL_MAX_ATTEMPTS: "5",
      AI_MODEL_SWEEP_BATCH_SIZE: "10",
      AI_MODEL_STALE_AFTER_MS: "120000",
      NODE_ENV: "production",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, true);
    assert.equal(config.intervalMs, 30_000);
    assert.equal(config.maxAttempts, 5);
    assert.equal(config.batchSize, 10);
    assert.equal(config.staleAfterMs, 120_000);
  });

  test("is disabled when explicitly turned off", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      AI_MODEL_SWEEPER_ENABLED: "false",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, false);
    assert.match(config.disabledReason ?? "", /AI_MODEL_SWEEPER_ENABLED/);
  });

  test("is disabled with a safe reason when the admin key is missing", () => {
    const config = resolveAiModelSweeperConfig({
      NODE_ENV: "production",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, false);
    assert.match(config.disabledReason ?? "", /AI_ADMIN_API_KEY/);
    assert.ok(!(config.disabledReason ?? "").includes("secret"));
  });

  test("does not start implicitly in a test environment", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      NODE_ENV: "test",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, false);
  });

  test("can be enabled explicitly in a test environment", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      NODE_ENV: "test",
      AI_MODEL_SWEEPER_ENABLED: "true",
    } as NodeJS.ProcessEnv);

    assert.equal(config.enabled, true);
  });

  test("malformed numeric values fall back to defaults", () => {
    const config = resolveAiModelSweeperConfig({
      AI_ADMIN_API_KEY: "secret",
      AI_MODEL_SWEEP_INTERVAL_MS: "abc",
      AI_MODEL_MAX_ATTEMPTS: "-4",
      AI_MODEL_SWEEP_BATCH_SIZE: "0",
      AI_MODEL_STALE_AFTER_MS: "999999999999",
    } as NodeJS.ProcessEnv);

    assert.equal(config.intervalMs, AI_MODEL_SWEEPER_DEFAULTS.intervalMs);
    assert.equal(config.maxAttempts, AI_MODEL_SWEEPER_DEFAULTS.maxAttempts);
    assert.equal(config.batchSize, 1);
    assert.equal(config.staleAfterMs, 86_400_000);
  });
});

// ==================================================================
// 76.3 — sweep cycle
// ==================================================================

describe("Step 76 — sweepAiModelStatus", () => {
  test("only PENDING and TRAINING organizations are examined", async () => {
    const db = createFakePrisma([
      org({ id: "none", aiModelStatus: "NONE" }),
      org({ id: "ready", aiModelStatus: "READY" }),
      org({ id: "failed", aiModelStatus: "FAILED" }),
      org({ id: "pending", aiModelStatus: "PENDING" }),
      org({ id: "training", aiModelStatus: "TRAINING" }),
    ]);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(() => aiResponse());

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.examined, 2);
    assert.deepEqual(statusCalls.sort(), ["pending", "training"]);
    assert.deepEqual(db.findManyCalls[0]?.where.aiModelStatus, {
      in: ["PENDING", "TRAINING"],
    });
  });

  test("the batch size is bounded", async () => {
    const rows = Array.from({ length: 5 }, (_, index) =>
      org({ id: `org-${index}` }),
    );
    const db = createFakePrisma(rows);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(() => aiResponse());

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, { batchSize: 2 }),
    );

    assert.equal(result.examined, 2);
    assert.equal(statusCalls.length, 2);
    assert.equal(db.findManyCalls[0]?.take, 2);
  });

  test("a healthy PENDING attempt is left untouched", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() =>
      aiResponse({ status: "accepted" }),
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 0);
    assert.equal(db.updateManyCalls.length, 0);
    assert.equal(provisionCalls.length, 0);
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 1);
  });

  test("a training organization is advanced with a compare-and-set update", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client } = createClient(() => aiResponse({ status: "training" }));

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "TRAINING");

    const update = db.updateManyCalls[0]!;
    assert.equal(update.where.id, "org-1");
    assert.equal(update.where.aiModelStatus, "PENDING");
    assert.equal(
      update.where.aiModelRequestedAt?.getTime(),
      FRESH_REQUESTED_AT.getTime(),
    );
    assert.deepEqual(update.data, { aiModelStatus: "TRAINING" });
  });

  test("READY sets readyAt, clears the error and preserves attempts", async () => {
    const row = org({
      aiModelStatus: "TRAINING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
      aiModelLastError: "previous failure",
      aiModelAttempts: 2,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() =>
      aiResponse({ status: "ready", modelReady: true }),
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "READY");
    assert.equal(row.aiModelReadyAt?.getTime(), NOW.getTime());
    assert.equal(row.aiModelLastError, null);
    assert.equal(row.aiModelAttempts, 2);
    assert.equal(provisionCalls.length, 0);
  });

  test("an existing readyAt is preserved", async () => {
    const existing = new Date("2025-12-31T00:00:00.000Z");
    const row = org({ aiModelStatus: "TRAINING", aiModelReadyAt: existing });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client } = createClient(() =>
      aiResponse({ status: "ready", modelReady: true }),
    );

    await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(row.aiModelReadyAt?.getTime(), existing.getTime());
  });

  test("an unknown status never produces READY", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client } = createClient(() =>
      aiResponse({ status: "unknown", modelReady: true }),
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 0);
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelReadyAt, null);
  });

  test("a definitive AI failure is stored with a bounded message", async () => {
    const row = org({ aiModelStatus: "TRAINING", aiModelAttempts: 3 });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() =>
      aiResponse({ status: "failed", error: "x".repeat(900) }),
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "FAILED");
    assert.ok((row.aiModelLastError ?? "").length <= 200);
    assert.equal(provisionCalls.length, 0, "max attempts reached");
  });

  test("an AI service outage never fails a healthy pending attempt", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log, warns } = createLogger();
    const { client, provisionCalls } = createClient(() => {
      throw new AIClientError("AI_SERVICE_UNAVAILABLE", "unavailable", {
        retryable: true,
      });
    });

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.skipped, 1);
    assert.equal(result.updated, 0);
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelLastError, null);
    assert.equal(db.updateManyCalls.length, 0);
    assert.equal(provisionCalls.length, 0);
    assert.equal(warns.length, 1);
  });

  test("a configuration error is reported without touching the row", async () => {
    const row = org();
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client } = createClient(() => {
      throw new AIClientError(
        "AI_CONFIG_ERROR",
        "AI_ADMIN_API_KEY is not configured",
      );
    });

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.results[0]?.action, "skipped_config");
    assert.equal(row.aiModelStatus, "PENDING");
  });

  test("the AI service is always queried before a stale verdict", async () => {
    const row = org({
      aiModelStatus: "TRAINING",
      aiModelRequestedAt: new Date("2025-12-01T00:00:00.000Z"),
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(() =>
      aiResponse({ status: "training", updatedAt: null }),
    );

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, { maxAttempts: 1 }),
    );

    assert.deepEqual(statusCalls, ["org-1"]);
    assert.equal(row.aiModelStatus, "FAILED");
    assert.match(row.aiModelLastError ?? "", /stalled/);
    assert.equal(result.updated, 1);
  });

  test("a stale verdict is skipped when the row changed since it was read", async () => {
    const row = org({
      aiModelStatus: "TRAINING",
      aiModelRequestedAt: new Date("2025-12-01T00:00:00.000Z"),
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() => {
      // a newer lifecycle event re-claimed the organization
      row.aiModelRequestedAt = new Date("2026-01-01T00:09:00.000Z");
      row.aiModelStatus = "PENDING";
      return aiResponse({ status: "training", updatedAt: null });
    });

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 0);
    assert.equal(result.results[0]?.reason, "state_changed_since_read");
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(
      row.aiModelRequestedAt?.getTime(),
      new Date("2026-01-01T00:09:00.000Z").getTime(),
    );
    assert.equal(provisionCalls.length, 0);
  });

  test("an older polling result cannot overwrite a newer request", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: new Date("2026-01-01T00:01:00.000Z"),
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() => {
      row.aiModelRequestedAt = new Date("2026-01-01T00:08:00.000Z");
      row.aiModelAttempts = 2;
      return aiResponse({ status: "failed", error: "old failure" });
    });

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 0);
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelLastError, null);
    assert.equal(row.aiModelAttempts, 2);
    assert.equal(provisionCalls.length, 0);
  });

  test("a retry is issued through the existing provisioning guarantee", async () => {
    const row = org({
      aiModelStatus: "TRAINING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
      aiModelAttempts: 1,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() =>
      aiResponse({ status: "failed", error: "worker crashed" }),
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(result.retried, 1);
    assert.deepEqual(provisionCalls, [{ orgId: "org-1", size: "medium" }]);
    assert.equal(row.aiModelStatus, "PENDING");
    assert.equal(row.aiModelAttempts, 2);
  });

  test("a failed retry request is recorded without throwing and emits the retry error", async () => {
    const row = org({ aiModelStatus: "TRAINING", aiModelAttempts: 1 });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const events: Array<Record<string, unknown>> = [];
    const { client } = createClient(
      () => aiResponse({ status: "failed", error: "worker crashed" }),
      async () => {
        throw new AIClientError("AI_CONNECTION_ERROR", "Failed to connect");
      },
    );

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, {
        onStatusChange: (payload: Record<string, unknown>) =>
          events.push(payload),
      }),
    );

    assert.equal(result.updated, 1);
    assert.equal(result.retried, 0);
    assert.equal(row.aiModelStatus, "FAILED");
    assert.match(row.aiModelLastError ?? "", /AI_CONNECTION_ERROR/);
    assert.equal(events.length, 3);
    assert.equal(events[1]?.status, "PENDING");
    assert.equal(events[2]?.status, "FAILED");
    assert.match(String(events[2]?.error), /AI_CONNECTION_ERROR/);
  });

  test("an uncertain retry outcome keeps the organization PENDING", async () => {
    const row = org({ aiModelStatus: "TRAINING", aiModelAttempts: 1 });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client } = createClient(
      () => aiResponse({ status: "failed", error: "worker crashed" }),
      async () => {
        throw new AIClientError("AI_TIMEOUT", "timed out", { retryable: true });
      },
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.retried, 1);
    assert.equal(row.aiModelStatus, "PENDING");
  });

  test("no retry is issued once max attempts are reached", async () => {
    const row = org({ aiModelStatus: "TRAINING", aiModelAttempts: 3 });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(() =>
      aiResponse({ status: "failed", error: "boom" }),
    );

    const first = await sweepAiModelStatus(sweepOptions(db, log, client));
    const second = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(first.updated, 1);
    assert.equal(first.retried, 0);
    assert.equal(second.examined, 0);
    assert.equal(provisionCalls.length, 0);
    assert.equal(row.aiModelStatus, "FAILED");
    assert.equal(row.aiModelAttempts, 3);
  });

  test("concurrent sweepers issue exactly one retry", async () => {
    const row = org({ aiModelStatus: "TRAINING", aiModelAttempts: 1 });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const { client, provisionCalls } = createClient(async () =>
      aiResponse({ status: "failed", error: "worker crashed" }),
    );

    const [first, second] = await Promise.all([
      sweepAiModelStatus(sweepOptions(db, log, client)),
      sweepAiModelStatus(sweepOptions(db, log, client)),
    ]);

    assert.equal(first.updated + second.updated, 1);
    assert.equal(provisionCalls.length, 1);
    assert.equal(row.aiModelAttempts, 2);
  });

  test("organizations are processed independently", async () => {
    const rows = [
      org({ id: "org-ready", aiModelStatus: "TRAINING" }),
      org({ id: "org-failed", aiModelStatus: "TRAINING", aiModelAttempts: 3 }),
      org({ id: "org-pending", aiModelStatus: "PENDING" }),
    ];
    const db = createFakePrisma(rows);
    const { log } = createLogger();
    const { client, statusCalls } = createClient((orgId) => {
      if (orgId === "org-ready")
        return aiResponse({ status: "ready", modelReady: true });
      if (orgId === "org-failed")
        return aiResponse({ status: "failed", error: "boom" });
      return aiResponse({ status: "accepted" });
    });

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.examined, 3);
    assert.equal(statusCalls.length, 3);
    assert.equal(rows[0]?.aiModelStatus, "READY");
    assert.equal(rows[1]?.aiModelStatus, "FAILED");
    assert.equal(rows[2]?.aiModelStatus, "PENDING");
  });

  test("a READY organization with an active AI run is included and moved to TRAINING", async () => {
    const readyRow = org({
      id: "org-ready",
      aiModelStatus: "READY",
      aiModelReadyAt: new Date("2025-12-01T00:00:00.000Z"),
      aiModelRequestedAt: new Date("2025-12-01T00:00:00.000Z"),
    });
    const pendingRow = org({
      id: "org-pending",
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([readyRow, pendingRow]);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(
      (orgId) =>
        aiResponse({
          orgId,
          status: orgId === "org-ready" ? "training" : "accepted",
          modelReady: orgId === "org-ready",
          updatedAt: orgId === "org-ready" ? NOW.getTime() / 1000 - 5 : null,
        }),
      undefined,
      async () => ["org-ready", "org-ready"],
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.deepEqual(statusCalls.sort(), ["org-pending", "org-ready"]);
    assert.equal(result.examined, 2);
    assert.equal(result.updated, 1);
    assert.equal(readyRow.aiModelStatus, "TRAINING");
    assert.equal(pendingRow.aiModelStatus, "PENDING");
    assert.deepEqual(db.findManyCalls[1]?.where.id, {
      in: ["org-ready"],
    });
  });

  test("a failed retraining restores READY and never issues a duplicate retry", async () => {
    const readyAt = new Date("2025-12-01T00:00:00.000Z");
    const row = org({
      aiModelStatus: "TRAINING",
      aiModelReadyAt: readyAt,
      aiModelRequestedAt: new Date("2025-12-30T00:00:00.000Z"),
      aiModelAttempts: 1,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const events: Array<Record<string, unknown>> = [];
    const { client, provisionCalls } = createClient(() =>
      aiResponse({
        status: "failed",
        modelReady: true,
        error: "retraining crashed",
      }),
    );

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, {
        onStatusChange: (payload: Record<string, unknown>) =>
          events.push(payload),
      }),
    );

    assert.equal(result.results[0]?.action, "restore_ready");
    assert.equal(row.aiModelStatus, "READY");
    assert.equal(row.aiModelReadyAt?.getTime(), readyAt.getTime());
    assert.equal(row.aiModelLastError, null);
    assert.equal(provisionCalls.length, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.status, "READY");
    assert.equal(events[0]?.modelReady, true);
    assert.match(String(events[0]?.error), /retraining crashed/);
  });

  test("status events are emitted after the database write with model metadata", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const events: Array<Record<string, unknown>> = [];
    let statusWhenEmitted: string | null = null;
    const { client } = createClient(() =>
      aiResponse({
        status: "ready",
        modelReady: true,
        modelVersion: 5,
        trainedAt: 1733800000,
        trainingSource: "traffic",
      }),
    );

    await sweepAiModelStatus(
      sweepOptions(db, log, client, {
        onStatusChange: (payload: Record<string, unknown>) => {
          statusWhenEmitted = row.aiModelStatus;
          events.push(payload);
        },
      }),
    );

    assert.equal(statusWhenEmitted, "READY");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.organizationId, "org-1");
    assert.equal(events[0]?.status, "READY");
    assert.equal(events[0]?.retraining, false);
    assert.equal(events[0]?.modelVersion, 5);
    assert.equal(
      events[0]?.trainedAt,
      new Date(1733800000 * 1000).toISOString(),
    );
    assert.equal(events[0]?.trainingSource, "traffic");
    assert.equal(events[0]?.error, null);
  });

  test("no status event is emitted when the compare-and-set update loses", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log } = createLogger();
    const events: Array<Record<string, unknown>> = [];
    const { client } = createClient(() => {
      row.aiModelStatus = "TRAINING";
      row.aiModelRequestedAt = new Date("2026-01-01T00:09:00.000Z");
      return aiResponse({ status: "ready", modelReady: true });
    });

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, {
        onStatusChange: (payload: Record<string, unknown>) =>
          events.push(payload),
      }),
    );

    assert.equal(result.updated, 0);
    assert.equal(result.results[0]?.reason, "state_changed_since_read");
    assert.equal(events.length, 0);
  });

  test("a failing status listener never breaks the sweep", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log, warns } = createLogger();
    const { client } = createClient(() =>
      aiResponse({ status: "ready", modelReady: true }),
    );

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, {
        onStatusChange: () => {
          throw new Error("listener exploded");
        },
      }),
    );

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "READY");
    assert.ok(
      warns.some((entry) => entry.msg.includes("listener failed")),
      "the listener failure must be logged",
    );
  });

  test("a 404 on active-run lookup degrades safely without failing the sweep", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log, warns } = createLogger();
    const { client } = createClient(
      () => aiResponse({ status: "ready", modelReady: true }),
      undefined,
      async () => {
        throw new AIClientError(
          "AI_NOT_FOUND",
          "AI service resource not found (404) on /admin/provision/active",
          { statusCode: 404, retryable: false },
        );
      },
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "READY");
    assert.ok(
      warns.some((entry) =>
        entry.msg.includes("/admin/provision/active is not available"),
      ),
    );
  });

  test("missing organization in active-run list is ignored safely", async () => {
    const db = createFakePrisma([]);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(
      () => aiResponse({ status: "training" }),
      undefined,
      async () => ["deleted-org"],
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.examined, 0);
    assert.equal(statusCalls.length, 0);
  });

  test("an active-run lookup failure leaves the normal sweep working", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { log, warns } = createLogger();
    const { client } = createClient(
      () => aiResponse({ status: "training" }),
      undefined,
      async () => {
        throw new AIClientError("AI_SERVICE_UNAVAILABLE", "unavailable");
      },
    );

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.updated, 1);
    assert.equal(row.aiModelStatus, "TRAINING");
    assert.ok(
      warns.some((entry) =>
        entry.msg.includes(
          "could not read organizations with an active AI run",
        ),
      ),
    );
  });

  test("a database read failure never escapes the sweep", async () => {
    const { log, warns } = createLogger();
    const prisma = {
      organization: {
        async findMany() {
          throw new Error("database is down");
        },
      },
    } as never;
    const { client, statusCalls } = createClient(() => aiResponse());

    const result = await sweepAiModelStatus({
      prisma,
      log,
      client: client as never,
      now: NOW,
    });

    assert.equal(result.examined, 0);
    assert.equal(statusCalls.length, 0);
    assert.equal(warns.length, 1);
  });

  test("a database write failure is recorded and the sweep continues", async () => {
    const rows = [org({ id: "org-1" }), org({ id: "org-2" })];
    const db = createFakePrisma(rows);
    const { log } = createLogger();
    const { client } = createClient(() =>
      aiResponse({ status: "ready", modelReady: true }),
    );

    const original = db.prisma.organization.updateMany;
    (db.prisma.organization as { updateMany: unknown }).updateMany = async (
      args: UpdateManyArgs,
    ) => {
      if (args.where.id === "org-1") throw new Error("write failed");
      return original(args);
    };

    const result = await sweepAiModelStatus(sweepOptions(db, log, client));

    assert.equal(result.failed, 1);
    assert.equal(result.updated, 1);
    assert.equal(rows[0]?.aiModelStatus, "PENDING");
    assert.equal(rows[1]?.aiModelStatus, "READY");
  });

  test("no writes happen once the sweeper is stopping", async () => {
    const rows = [org({ id: "org-1" }), org({ id: "org-2" })];
    const db = createFakePrisma(rows);
    const { log } = createLogger();
    const { client, statusCalls } = createClient(() =>
      aiResponse({ status: "ready" }),
    );

    const result = await sweepAiModelStatus(
      sweepOptions(db, log, client, { shouldStop: () => true }),
    );

    assert.equal(result.examined, 0);
    assert.equal(statusCalls.length, 0);
    assert.equal(db.updateManyCalls.length, 0);
  });
});

// ==================================================================
// 76.4 — scheduling
// ==================================================================

function createFakeFastify(db: ReturnType<typeof createFakePrisma>) {
  const { log, warns, infos } = createLogger();
  return {
    fastify: { prisma: db.prisma, log } as never,
    warns,
    infos,
  };
}

function enabledConfig(
  overrides: Partial<AiModelSweeperConfig> = {},
): AiModelSweeperConfig {
  return {
    enabled: true,
    disabledReason: null,
    intervalMs: 5,
    maxAttempts: 3,
    batchSize: 50,
    staleAfterMs: STALE_AFTER_MS,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Step 76 — startAiModelSweeper", () => {
  test("is idempotent per Fastify instance", () => {
    const db = createFakePrisma([]);
    const { fastify } = createFakeFastify(db);
    const { client } = createClient(() => aiResponse());

    const first = startAiModelSweeper(fastify, {
      config: enabledConfig(),
      client,
    });
    const second = startAiModelSweeper(fastify, {
      config: enabledConfig(),
      client,
    });

    assert.equal(first, second);
    assert.equal(getAiModelSweeperHandle(fastify), first);

    return first.stop();
  });

  test("stop is idempotent and clears the handle", async () => {
    const db = createFakePrisma([]);
    const { fastify } = createFakeFastify(db);
    const { client } = createClient(() => aiResponse());

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig(),
      client,
    });
    await handle.stop();
    await handle.stop();

    assert.equal(handle.stopped, true);
    assert.equal(getAiModelSweeperHandle(fastify), undefined);
  });

  test("a disabled configuration starts nothing and warns safely", async () => {
    const db = createFakePrisma([org()]);
    const { fastify, warns } = createFakeFastify(db);
    const { client, statusCalls } = createClient(() => aiResponse());

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig({
        enabled: false,
        disabledReason: "AI_ADMIN_API_KEY is not configured",
      }),
      client,
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    await handle.stop();

    assert.equal(statusCalls.length, 0);
    assert.equal(warns.length, 1);
    assert.ok(
      !JSON.stringify(warns[0]).includes("super-secret"),
      "no secret in the startup warning",
    );
  });

  test("cycles never overlap inside one instance", async () => {
    const db = createFakePrisma([org()]);
    const { fastify } = createFakeFastify(db);
    const gate = deferred<void>();
    const tracker = createClient(async () => {
      await gate.promise;
      return aiResponse({ status: "accepted" });
    });

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig({ intervalMs: 5 }),
      client: tracker.client,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    gate.resolve();
    await handle.stop();

    assert.equal(tracker.maxActive, 1);
    assert.ok(tracker.statusCalls.length >= 1);
  });

  test("an in-flight cycle is awaited and writes nothing after shutdown", async () => {
    const rows = [org({ id: "org-1" }), org({ id: "org-2" })];
    const db = createFakePrisma(rows);
    const { fastify } = createFakeFastify(db);
    const gate = deferred<void>();
    const { client, statusCalls } = createClient(async (orgId) => {
      if (orgId === "org-1") await gate.promise;
      return aiResponse({ status: "ready" });
    });

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig({ intervalMs: 60_000 }),
      client,
      runImmediately: true,
    });

    await new Promise((resolve) => setImmediate(resolve));
    const stopPromise = handle.stop({ timeoutMs: 5_000 });
    gate.resolve();
    await stopPromise;

    assert.deepEqual(statusCalls, ["org-1"]);
    assert.equal(db.updateManyCalls.length, 0);
    assert.equal(rows[0]?.aiModelStatus, "PENDING");
    assert.equal(rows[1]?.aiModelStatus, "PENDING");
  });

  test("an unexpected cycle error does not stop future sweeps", async () => {
    const db = createFakePrisma([org()]);
    const { fastify, warns } = createFakeFastify(db);
    let calls = 0;
    const { client } = createClient(() => {
      calls++;
      throw new Error("unexpected explosion");
    });

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig({ intervalMs: 5 }),
      client,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    await handle.stop();

    assert.ok(calls >= 2, `expected repeated cycles, saw ${calls}`);
    assert.ok(warns.length >= 1);
  });

  test("temporary database ETIMEDOUT on findMany does not stop future sweeps", async () => {
    const row = org({
      aiModelStatus: "PENDING",
      aiModelRequestedAt: FRESH_REQUESTED_AT,
    });
    const db = createFakePrisma([row]);
    const { fastify, warns } = createFakeFastify(db);
    const { client } = createClient(() =>
      aiResponse({ status: "ready", modelReady: true }),
    );

    let dbCalls = 0;
    const origFindMany = db.prisma.organization.findMany;
    (db.prisma.organization as { findMany: unknown }).findMany = async (
      args: FindManyArgs,
    ) => {
      dbCalls++;
      if (dbCalls === 1) {
        throw Object.assign(new Error("connect ETIMEDOUT"), {
          code: "ETIMEDOUT",
        });
      }
      return origFindMany(args);
    };

    const handle = startAiModelSweeper(fastify, {
      config: enabledConfig({ intervalMs: 5 }),
      client,
    });

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && row.aiModelStatus !== "READY") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await handle.stop();

    assert.ok(
      dbCalls >= 2,
      `expected sweeper to recover after ETIMEDOUT, saw ${dbCalls}`,
    );
    assert.equal(row.aiModelStatus, "READY");
    assert.ok(
      warns.some((entry) => entry.msg.includes("could not read organizations")),
    );
  });
});
