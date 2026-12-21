// backend/tests/unit/policies.budget.test.ts
// Policy AI budget field tests:
//  - schema validation (aiAdditionalMonthlyBudgetUsd)
//  - route serialization (numeric JSON output, not Prisma Decimal objects)
//  - role gating (VIEWER cannot change it)
//  - reset to default 0
//  - effective allowance changes without altering prior usage
// No database, no network.

import assert from "node:assert/strict";
import test from "node:test";

import Fastify from "fastify";
import { Prisma } from "@prisma/client";

import {
  POLICY_DEFAULTS,
  POLICY_EDITABLE_FIELDS,
  resetPolicySchema,
  updatePolicySchema,
} from "../../src/modules/policies/policies.schema.js";
import {
  policiesInternalRoutes,
  policiesRoutes,
} from "../../src/modules/policies/policies.routes.js";
import {
  getAiMonthlyUsageSnapshot,
  getEffectiveMonthlyBudgetUsd,
  readAiUsageConfig,
  type AiUsageStore,
} from "../../src/lib/ai-usage.js";
import { createFakeAiUsageModels } from "./ai-usage.fake.js";

// ==================================================================
// Fixtures
// ==================================================================

const ORG_A = "11111111-1111-4111-8111-111111111111";

interface TestUser {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  permissions: string[];
}

const OWNER: TestUser = {
  id: "u-owner",
  email: "owner@example.com",
  role: "OWNER",
  organizationId: ORG_A,
  permissions: ["policies:view", "policies:update"],
};

const ANALYST: TestUser = {
  id: "u-analyst",
  email: "analyst@example.com",
  role: "ANALYST",
  organizationId: ORG_A,
  permissions: ["policies:view", "policies:update"],
};

const VIEWER: TestUser = {
  id: "u-viewer",
  email: "viewer@example.com",
  role: "VIEWER",
  organizationId: ORG_A,
  permissions: ["policies:view"],
};

function buildPolicyRow(
  organizationId: string,
  overrides: Record<string, unknown> = {},
) {
  const now = new Date("2026-02-10T00:00:00.000Z");
  return {
    id: `policy-${organizationId}`,
    organizationId,
    ...POLICY_DEFAULTS,
    behaviorExcludedPaths: [...POLICY_DEFAULTS.behaviorExcludedPaths],
    aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal(
      String(POLICY_DEFAULTS.aiAdditionalMonthlyBudgetUsd),
    ),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createFakePolicyPrisma(initialRows: Record<string, any>) {
  const rows = new Map<string, any>(Object.entries(initialRows));
  const calls = {
    policyUpdate: [] as Array<{ where: any; data: any }>,
    notificationCreate: [] as any[],
  };

  const policy = {
    findUnique: async ({ where }: any) => rows.get(where.organizationId) ?? null,
    findUniqueOrThrow: async ({ where }: any) => {
      const row = rows.get(where.organizationId);
      if (!row) throw new Error("policy not found");
      return row;
    },
    createMany: async ({ data }: any) => {
      let count = 0;
      for (const item of data) {
        if (!rows.has(item.organizationId)) {
          rows.set(item.organizationId, buildPolicyRow(item.organizationId));
          count += 1;
        }
      }
      return { count };
    },
    update: async ({ where, data }: any) => {
      calls.policyUpdate.push({ where, data });
      const current = rows.get(where.organizationId);
      if (!current) throw new Error("policy not found");
      const next: Record<string, any> = {
        ...current,
        ...data,
        updatedAt: new Date(current.updatedAt.getTime() + 1000),
      };
      if (
        typeof next.aiAdditionalMonthlyBudgetUsd === "number" ||
        typeof next.aiAdditionalMonthlyBudgetUsd === "string"
      ) {
        next.aiAdditionalMonthlyBudgetUsd = new Prisma.Decimal(
          String(next.aiAdditionalMonthlyBudgetUsd),
        );
      }
      rows.set(where.organizationId, next);
      return next;
    },
  };

  const notification = {
    create: async ({ data }: any) => {
      calls.notificationCreate.push(data);
      return { id: `notif-${calls.notificationCreate.length}`, ...data };
    },
  };

  const prisma = {
    policy,
    notification,
    $transaction: async (fn: any) => fn({ policy, notification }),
  };

  return { prisma, rows, calls };
}

async function buildApp(options: {
  user?: TestUser | null;
  rows?: Record<string, any>;
} = {}) {
  const app = Fastify({ logger: false }) as any;
  let currentUser: TestUser | null = options.user ?? null;
  const fake = createFakePolicyPrisma(
    options.rows ?? { [ORG_A]: buildPolicyRow(ORG_A) },
  );

  app.decorate("prisma", fake.prisma);

  app.decorate("authenticate", async (request: any, reply: any) => {
    if (!currentUser) {
      return reply.status(401).send({
        success: false,
        code: "UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    request.user = { ...currentUser, permissions: [...currentUser.permissions] };
    request.userPermissionSet = new Set(currentUser.permissions);
  });

  app.decorate("requireRole", (roles: string[]) => {
    const allowed = new Set(roles.map((r) => r.toUpperCase()));
    return async (request: any, reply: any) => {
      if (!request.user) {
        return reply.status(401).send({
          success: false,
          code: "UNAUTHORIZED",
          message: "Unauthorized",
        });
      }
      const role = String(request.user.role ?? "").toUpperCase();
      if (!allowed.has(role)) {
        return reply.status(403).send({
          success: false,
          code: "FORBIDDEN_ROLE",
          message: "ليس لديك صلاحية لتنفيذ هذا الإجراء",
        });
      }
    };
  });

  app.decorate("authenticateGateway", async () => {});

  await app.register(policiesRoutes, { prefix: "/api/policies" });
  await app.register(policiesInternalRoutes, { prefix: "/internal/gateway" });
  await app.ready();

  return {
    app,
    fake,
    setUser: (user: TestUser | null) => {
      currentUser = user;
    },
  };
}

// ==================================================================
// Schema
// ==================================================================

test("aiAdditionalMonthlyBudgetUsd is an editable policy field with default 0", () => {
  assert.ok(
    (POLICY_EDITABLE_FIELDS as readonly string[]).includes(
      "aiAdditionalMonthlyBudgetUsd",
    ),
  );
  assert.equal(POLICY_DEFAULTS.aiAdditionalMonthlyBudgetUsd, 0);
});

test("updatePolicySchema accepts valid additional monthly budgets", () => {
  for (const value of [0, 1, 0.5, 12.3456, 0.0001, 1_000_000]) {
    const parsed = updatePolicySchema.safeParse({
      aiAdditionalMonthlyBudgetUsd: value,
    });
    assert.equal(
      parsed.success,
      true,
      `expected valid budget ${value}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`,
    );
    if (parsed.success) {
      assert.equal(parsed.data.aiAdditionalMonthlyBudgetUsd, value);
    }
  }
});

test("updatePolicySchema rejects negative, non-numeric, out-of-range and over-precise budgets", () => {
  const invalid: Array<{ value: unknown; label: string }> = [
    { value: -1, label: "negative" },
    { value: -0.0001, label: "small negative" },
    { value: "5", label: "string" },
    { value: null, label: "null" },
    { value: Number.NaN, label: "NaN" },
    { value: Number.POSITIVE_INFINITY, label: "Infinity" },
    { value: 1_000_001, label: "above max" },
    { value: 0.00001, label: "5 decimal places" },
    { value: 1.12345, label: "5 decimal places (larger)" },
  ];

  for (const { value, label } of invalid) {
    const parsed = updatePolicySchema.safeParse({
      aiAdditionalMonthlyBudgetUsd: value,
    });
    assert.equal(parsed.success, false, `expected rejection for ${label}`);
    if (!parsed.success) {
      assert.ok(
        parsed.error.issues.some((issue) =>
          issue.path.includes("aiAdditionalMonthlyBudgetUsd"),
        ),
        `expected issue on aiAdditionalMonthlyBudgetUsd for ${label}`,
      );
    }
  }
});

test("updatePolicySchema rejects the removed assistantEnabled switch as an unknown field", () => {
  for (const payload of [
    { assistantEnabled: true },
    { assistantEnabled: false },
    { aiAdditionalMonthlyBudgetUsd: 1, assistantEnabled: true },
  ]) {
    const parsed = updatePolicySchema.safeParse(payload);
    assert.equal(parsed.success, false);
  }
});

test("resetPolicySchema accepts aiAdditionalMonthlyBudgetUsd as a resettable field", () => {
  const parsed = resetPolicySchema.safeParse({
    confirm: true,
    fields: ["aiAdditionalMonthlyBudgetUsd"],
  });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.deepEqual(parsed.data.fields, ["aiAdditionalMonthlyBudgetUsd"]);
  }
});

// ==================================================================
// Routes
// ==================================================================

test("GET /api/policies/me serializes aiAdditionalMonthlyBudgetUsd as a JSON number and hides assistantEnabled", async () => {
  const { app } = await buildApp({
    user: VIEWER,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.25"),
      }),
    },
  });

  const res = await app.inject({ method: "GET", url: "/api/policies/me" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(typeof body.data.aiAdditionalMonthlyBudgetUsd, "number");
  assert.equal(body.data.aiAdditionalMonthlyBudgetUsd, 0.25);
  assert.equal("assistantEnabled" in body.data, false);
  assert.ok(!res.body.includes('"d"'));
  await app.close();
});

test("GET /api/policies/defaults includes numeric aiAdditionalMonthlyBudgetUsd = 0", async () => {
  const { app } = await buildApp({ user: VIEWER });
  const res = await app.inject({ method: "GET", url: "/api/policies/defaults" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.data.aiAdditionalMonthlyBudgetUsd, 0);
  assert.equal("assistantEnabled" in body.data, false);
  await app.close();
});

test("VIEWER cannot change aiAdditionalMonthlyBudgetUsd (403 FORBIDDEN_ROLE, no write)", async () => {
  const { app, fake } = await buildApp({
    user: VIEWER,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.25"),
      }),
    },
  });

  for (const req of [
    {
      method: "PATCH" as const,
      url: "/api/policies/me",
      payload: { aiAdditionalMonthlyBudgetUsd: 25 },
    },
    {
      method: "POST" as const,
      url: "/api/policies/me/reset",
      payload: { confirm: true, fields: ["aiAdditionalMonthlyBudgetUsd"] },
    },
  ]) {
    const res = await app.inject(req);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "FORBIDDEN_ROLE");
  }

  assert.equal(fake.calls.policyUpdate.length, 0);
  assert.equal(
    fake.rows
      .get(ORG_A)!
      .aiAdditionalMonthlyBudgetUsd.equals(new Prisma.Decimal("0.25")),
    true,
  );
  await app.close();
});

test("unauthenticated requests cannot read or change the policy", async () => {
  const { app, fake } = await buildApp({ user: null });
  const responses = await Promise.all([
    app.inject({ method: "GET", url: "/api/policies/me" }),
    app.inject({
      method: "PATCH",
      url: "/api/policies/me",
      payload: { aiAdditionalMonthlyBudgetUsd: 5 },
    }),
    app.inject({
      method: "POST",
      url: "/api/policies/me/reset",
      payload: { confirm: true },
    }),
  ]);
  for (const res of responses) {
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "UNAUTHORIZED");
  }
  assert.equal(fake.calls.policyUpdate.length, 0);
  await app.close();
});

test("OWNER PATCH updates aiAdditionalMonthlyBudgetUsd and returns a numeric value plus change entry", async () => {
  const { app, fake } = await buildApp({
    user: OWNER,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.25"),
      }),
    },
  });

  const res = await app.inject({
    method: "PATCH",
    url: "/api/policies/me",
    payload: { aiAdditionalMonthlyBudgetUsd: 12.3456 },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(typeof body.data.aiAdditionalMonthlyBudgetUsd, "number");
  assert.equal(body.data.aiAdditionalMonthlyBudgetUsd, 12.3456);
  assert.deepEqual(body.changes, [
    {
      field: "aiAdditionalMonthlyBudgetUsd",
      from: 0.25,
      to: 12.3456,
    },
  ]);

  assert.equal(fake.calls.policyUpdate.length, 1);
  assert.equal(fake.calls.policyUpdate[0]!.data.aiAdditionalMonthlyBudgetUsd, 12.3456);
  assert.equal(fake.calls.notificationCreate.length, 1);
  assert.equal(fake.calls.notificationCreate[0].type, "POLICY_CHANGED");
  assert.equal(
    fake.calls.notificationCreate[0].metadata.changes[0].field,
    "aiAdditionalMonthlyBudgetUsd",
  );

  const stored = fake.rows.get(ORG_A)!.aiAdditionalMonthlyBudgetUsd;
  assert.ok(stored instanceof Prisma.Decimal);
  assert.equal(stored.toString(), "12.3456");
  await app.close();
});

test("ANALYST may update the budget; setting the same value is a no-op", async () => {
  const { app, fake } = await buildApp({
    user: ANALYST,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("2.5"),
      }),
    },
  });

  const same = await app.inject({
    method: "PATCH",
    url: "/api/policies/me",
    payload: { aiAdditionalMonthlyBudgetUsd: 2.5 },
  });
  assert.equal(same.statusCode, 200);
  assert.deepEqual(same.json().changes, []);
  assert.equal(fake.calls.policyUpdate.length, 0);

  const changed = await app.inject({
    method: "PATCH",
    url: "/api/policies/me",
    payload: { aiAdditionalMonthlyBudgetUsd: 3 },
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.json().data.aiAdditionalMonthlyBudgetUsd, 3);
  assert.equal(fake.calls.policyUpdate.length, 1);
  await app.close();
});

test("PATCH rejects invalid budgets with 400 VALIDATION_ERROR and does not write", async () => {
  const { app, fake } = await buildApp({ user: OWNER });

  const invalidPayloads: Array<Record<string, unknown>> = [
    { aiAdditionalMonthlyBudgetUsd: -5 },
    { aiAdditionalMonthlyBudgetUsd: "5" },
    { aiAdditionalMonthlyBudgetUsd: null },
    { aiAdditionalMonthlyBudgetUsd: 0.00001 },
    { aiAdditionalMonthlyBudgetUsd: 1_000_001 },
    { assistantEnabled: true },
    { assistantEnabled: true, aiAdditionalMonthlyBudgetUsd: 1 },
  ];

  for (const payload of invalidPayloads) {
    const res = await app.inject({
      method: "PATCH",
      url: "/api/policies/me",
      payload,
    });
    assert.equal(
      res.statusCode,
      400,
      `expected 400 for ${JSON.stringify(payload)}`,
    );
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "VALIDATION_ERROR");
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0);
  }

  assert.equal(fake.calls.policyUpdate.length, 0);
  await app.close();
});

test("POST /api/policies/me/reset with fields resets aiAdditionalMonthlyBudgetUsd to 0", async () => {
  const { app, fake } = await buildApp({
    user: OWNER,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("12.3456"),
      }),
    },
  });

  const res = await app.inject({
    method: "POST",
    url: "/api/policies/me/reset",
    payload: { confirm: true, fields: ["aiAdditionalMonthlyBudgetUsd"] },
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.data.aiAdditionalMonthlyBudgetUsd, 0);
  assert.equal(typeof body.data.aiAdditionalMonthlyBudgetUsd, "number");
  assert.deepEqual(body.changes, [
    { field: "aiAdditionalMonthlyBudgetUsd", from: 12.3456, to: 0 },
  ]);
  assert.equal(fake.calls.policyUpdate.length, 1);
  assert.deepEqual(Object.keys(fake.calls.policyUpdate[0]!.data), [
    "aiAdditionalMonthlyBudgetUsd",
  ]);
  await app.close();
});

test("gateway policy payload exposes aiAdditionalMonthlyBudgetUsd as a number", async () => {
  const { app } = await buildApp({
    user: VIEWER,
    rows: {
      [ORG_A]: buildPolicyRow(ORG_A, {
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal("0.75"),
      }),
    },
  });

  const res = await app.inject({
    method: "GET",
    url: `/internal/gateway/policies/by-org/${ORG_A}`,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.data.organizationId, ORG_A);
  assert.equal(typeof body.data.aiAdditionalMonthlyBudgetUsd, "number");
  assert.equal(body.data.aiAdditionalMonthlyBudgetUsd, 0.75);
  assert.equal("assistantEnabled" in body.data, false);
  await app.close();
});

// ==================================================================
// Effective allowance changes without altering prior usage
// ==================================================================

test("changing aiAdditionalMonthlyBudgetUsd changes the effective allowance without altering prior usage", async () => {
  const config = readAiUsageConfig({});
  const aiUsage = createFakeAiUsageModels({
    ledgers: [
      {
        id: "ledger-1",
        organizationId: ORG_A,
        period: "2026-02",
        usedUsd: new Prisma.Decimal("0.4"),
        freeManualReportsUsed: 2,
      },
    ],
  });

  let additional = "2.5";
  const store = {
    policy: {
      findUnique: async () => ({
        aiAdditionalMonthlyBudgetUsd: new Prisma.Decimal(additional),
      }),
    },
    ...aiUsage,
  } as unknown as AiUsageStore;

  // Default 1.00 + 2.50 = 3.50
  const before = await getAiMonthlyUsageSnapshot(store, {
    organizationId: ORG_A,
    period: "2026-02",
    config,
  });
  assert.equal(before.effectiveBudgetUsd.toString(), "3.5");
  assert.equal(before.usedUsd.toString(), "0.4");
  assert.equal(before.remainingUsd.toString(), "3.1");
  assert.equal(before.freeManualReportsUsed, 2);

  // Policy increase -> effective allowance grows, usage untouched
  additional = "5";
  const increased = await getEffectiveMonthlyBudgetUsd(store, ORG_A, config);
  assert.equal(increased.toString(), "6");

  const after = await getAiMonthlyUsageSnapshot(store, {
    organizationId: ORG_A,
    period: "2026-02",
    config,
  });
  assert.equal(after.effectiveBudgetUsd.toString(), "6");
  assert.equal(after.usedUsd.toString(), "0.4");
  assert.equal(after.remainingUsd.toString(), "5.6");
  assert.equal(after.freeManualReportsUsed, 2);
  assert.equal(aiUsage.ledgers[0]!.usedUsd.toString(), "0.4");

  // Policy reset to 0 -> back to the default 1.00 allowance, usage untouched
  additional = "0";
  const reset = await getAiMonthlyUsageSnapshot(store, {
    organizationId: ORG_A,
    period: "2026-02",
    config,
  });
  assert.equal(reset.effectiveBudgetUsd.toString(), "1");
  assert.equal(reset.usedUsd.toString(), "0.4");
  assert.equal(reset.remainingUsd.toString(), "0.6");
  assert.equal(aiUsage.ledgers[0]!.usedUsd.toString(), "0.4");
});
