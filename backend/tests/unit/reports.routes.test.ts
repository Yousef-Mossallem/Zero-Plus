// backend/tests/unit/reports.routes.test.ts
// Step 90 route tests for /reports using real Fastify routing with
// stubbed auth/permission preHandlers and an injected fake service.
// No database, no network, no Gemini calls.

import assert from "node:assert/strict";
import test from "node:test";

import Fastify from "fastify";

import {
  ReportServiceError,
  type ReportsService,
} from "../../src/modules/reports/reports.service.js";
import { reportRoutes } from "../../src/modules/reports/reports.routes.js";

// ==================================================================
// Fixtures
// ==================================================================

const ORG_A = "org-a";
const ORG_B = "org-b";
const REPORT_ID = "11111111-1111-4111-8111-111111111111";
const SERVER_ID = "22222222-2222-4222-8222-222222222222";
const EVENT_ID = "33333333-3333-4333-8333-333333333333";

// Dynamic period relative to the real clock so schema period checks
// (MAX_LOOKBACK_DAYS) pass regardless of when tests run.
const NOW = new Date();
const PERIOD_END = new Date(
  Date.UTC(
    NOW.getUTCFullYear(),
    NOW.getUTCMonth(),
    NOW.getUTCDate(),
    23,
    59,
    59,
  ),
);
const PERIOD_START = new Date(PERIOD_END.getTime() - 6 * 24 * 60 * 60 * 1000);

interface TestUser {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  permissions: string[];
}

const ADMIN_FULL: TestUser = {
  id: "u-admin",
  email: "admin@example.com",
  role: "ADMIN",
  organizationId: ORG_A,
  permissions: ["reports:view", "reports:create", "reports:delete", "behavior:view"],
};

const OWNER_FULL: TestUser = {
  id: "u-owner",
  email: "owner@example.com",
  role: "OWNER",
  organizationId: ORG_A,
  permissions: ["reports:view", "reports:create", "reports:delete", "behavior:view"],
};

const VIEWER: TestUser = {
  id: "u-viewer",
  email: "viewer@example.com",
  role: "VIEWER",
  organizationId: ORG_A,
  permissions: ["reports:view", "behavior:view"],
};

const ANALYST: TestUser = {
  id: "u-analyst",
  email: "analyst@example.com",
  role: "ANALYST",
  organizationId: ORG_A,
  permissions: ["reports:view", "reports:create", "behavior:view"],
};

const ADMIN_NO_DELETE: TestUser = {
  id: "u-admin2",
  email: "admin2@example.com",
  role: "ADMIN",
  organizationId: ORG_A,
  permissions: ["reports:view", "reports:create"],
};

const NO_PERMS: TestUser = {
  id: "u-none",
  email: "none@example.com",
  role: "VIEWER",
  organizationId: ORG_A,
  permissions: [],
};

type ServiceMethod =
  | "createReport"
  | "getReports"
  | "getReportById"
  | "deleteReport"
  | "chat";

function createFakeService(
  overrides: Partial<Record<ServiceMethod, (...args: any[]) => Promise<any>>> = {},
) {
  const calls: Record<ServiceMethod, any[][]> = {
    createReport: [],
    getReports: [],
    getReportById: [],
    deleteReport: [],
    chat: [],
  };

  const base: Record<ServiceMethod, (...args: any[]) => Promise<any>> = {
    createReport: async (_orgId, input) => ({
      id: REPORT_ID,
      title: input.title ?? "Generated title",
      type: input.type,
      status: "PENDING",
      source: "MANUAL",
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      serverId: input.serverId ?? null,
      createdAt: new Date("2026-12-18T10:00:00.000Z"),
      // Heavy / internal fields must never be serialized by the route
      content: "SHOULD NOT BE RETURNED",
      metadata: { secret: true },
      organizationId: ORG_A,
    }),
    getReports: async () => ({
      reports: [
        {
          id: REPORT_ID,
          title: "Report",
          type: "PERIODIC",
          status: "READY",
        },
      ],
      pagination: {
        total: 1,
        page: 1,
        limit: 20,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
      summary: { READY: 1 },
    }),
    getReportById: async () => ({
      id: REPORT_ID,
      title: "Report detail",
      content: "# Report",
    }),
    deleteReport: async () => ({ id: REPORT_ID }),
    chat: async () => ({
      reply: "Assistant reply",
      model: "gemini-test-model",
      tokensUsed: 42,
    }),
  };

  const service: Record<string, any> = {};
  for (const method of Object.keys(base) as ServiceMethod[]) {
    service[method] = async (...args: any[]) => {
      calls[method].push(args);
      const override = overrides[method];
      if (override) return override(...args);
      return base[method](...args);
    };
  }

  return { service, calls };
}

async function buildApp(options: {
  user?: TestUser | null;
  service: Record<string, any>;
}) {
  const app = Fastify({ logger: false });
  let currentUser: TestUser | null = options.user ?? null;

  // Mirrors the real jwt.plugin.ts preHandlers (401/403 shapes).
  app.decorate("authenticate", async (request: any, reply: any) => {
    if (!currentUser) {
      return reply.status(401).send({
        success: false,
        code: "UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    request.user = {
      ...currentUser,
      permissions: [...currentUser.permissions],
    };
    request.userPermissionSet = new Set(currentUser.permissions);
  });

  app.decorate(
    "requirePermission",
    (permission: string | string[]) => {
      const required = Array.isArray(permission)
        ? permission
        : [permission];
      return async (request: any, reply: any) => {
        const perms: string[] = request.user
          ? [...(request.userPermissionSet ?? request.user.permissions ?? [])]
          : [];
        if (!required.every((p) => perms.includes(p))) {
          return reply.status(403).send({
            success: false,
            code: "FORBIDDEN_PERMISSION",
            message: "ليس لديك الصلاحية المطلوبة",
            required,
          });
        }
      };
    },
  );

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

  await app.register(reportRoutes, {
    prefix: "/reports",
    service: options.service as unknown as ReportsService,
  });
  await app.ready();

  return {
    app,
    setUser: (user: TestUser | null) => {
      currentUser = user;
    },
  };
}

function validCreateBody(overrides: Record<string, unknown> = {}) {
  return {
    type: "PERIODIC",
    periodStart: PERIOD_START.toISOString(),
    periodEnd: PERIOD_END.toISOString(),
    language: "en",
    includeBehavior: false,
    ...overrides,
  };
}

// ==================================================================
// Authentication & permissions
// ==================================================================

test("all report endpoints require authentication and never call the service when unauthenticated", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: null, service });

  const responses = await Promise.all([
    app.inject({ method: "POST", url: "/reports", payload: validCreateBody() }),
    app.inject({ method: "GET", url: "/reports" }),
    app.inject({ method: "GET", url: `/reports/${REPORT_ID}` }),
    app.inject({ method: "DELETE", url: `/reports/${REPORT_ID}` }),
    app.inject({
      method: "POST",
      url: "/reports/chat",
      payload: { message: "Hi" },
    }),
  ]);

  for (const res of responses) {
    assert.equal(res.statusCode, 401);
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "UNAUTHORIZED");
  }
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(calls).map(([name, list]) => [name, list.length]),
    ),
    {
      createReport: 0,
      getReports: 0,
      getReportById: 0,
      deleteReport: 0,
      chat: 0,
    },
  );
  await app.close();
});

test("route permissions are enforced from the authenticated actor", async () => {
  const { service, calls } = createFakeService();
  const { app, setUser } = await buildApp({ user: VIEWER, service });

  // VIEWER cannot create reports
  const createRes = await app.inject({
    method: "POST",
    url: "/reports",
    payload: validCreateBody(),
  });
  assert.equal(createRes.statusCode, 403);
  assert.deepEqual(createRes.json(), {
    success: false,
    code: "FORBIDDEN_PERMISSION",
    message: "ليس لديك الصلاحية المطلوبة",
    required: ["reports:create"],
  });
  assert.equal(calls.createReport.length, 0);

  // VIEWER cannot delete reports (role check first)
  const deleteRes = await app.inject({
    method: "DELETE",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(deleteRes.statusCode, 403);
  assert.equal(deleteRes.json().code, "FORBIDDEN_ROLE");
  assert.equal(calls.deleteReport.length, 0);

  // ADMIN without reports:delete is also rejected
  setUser(ADMIN_NO_DELETE);
  const adminDelete = await app.inject({
    method: "DELETE",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(adminDelete.statusCode, 403);
  assert.equal(adminDelete.json().code, "FORBIDDEN_PERMISSION");
  assert.deepEqual(adminDelete.json().required, ["reports:delete"]);
  assert.equal(calls.deleteReport.length, 0);

  // Missing reports:view blocks list/detail/chat
  setUser(NO_PERMS);
  for (const req of [
    { method: "GET" as const, url: "/reports" },
    { method: "GET" as const, url: `/reports/${REPORT_ID}` },
    {
      method: "POST" as const,
      url: "/reports/chat",
      payload: { message: "Hi" },
    },
  ]) {
    const res = await app.inject(req);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "FORBIDDEN_PERMISSION");
    assert.deepEqual(res.json().required, ["reports:view"]);
  }
  assert.equal(calls.getReports.length, 0);
  assert.equal(calls.getReportById.length, 0);
  assert.equal(calls.chat.length, 0);

  await app.close();
});

// ==================================================================
// POST /reports
// ==================================================================

test("POST /reports validates the body and rejects organization identity in the body", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: ADMIN_FULL, service });

  const tooLongStart = new Date(
    PERIOD_END.getTime() - 40 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const cases: Array<{ payload: Record<string, unknown>; field?: string }> = [
    { payload: validCreateBody({ type: "BOGUS" }), field: "type" },
    { payload: validCreateBody({ periodStart: undefined }), field: "periodStart" },
    {
      payload: validCreateBody({ periodEnd: PERIOD_START.toISOString() }),
      field: "periodEnd",
    },
    {
      payload: validCreateBody({ periodStart: tooLongStart }),
      field: "periodEnd",
    },
    { payload: validCreateBody({ language: "fr" }), field: "language" },
    {
      payload: validCreateBody({ includeBehavior: "yes" }),
      field: "includeBehavior",
    },
    { payload: validCreateBody({ serverId: "not-a-uuid" }), field: "serverId" },
    { payload: validCreateBody({ securityEventId: "nope" }), field: "securityEventId" },
    { payload: validCreateBody({ title: "ab" }), field: "title" },
    {
      payload: validCreateBody({ organizationId: ORG_B }),
      field: "(body)",
    },
    {
      payload: validCreateBody({ permissions: ["reports:delete"] }),
      field: "(body)",
    },
  ];

  for (const testCase of cases) {
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: testCase.payload,
    });
    assert.equal(
      res.statusCode,
      400,
      `expected 400 for ${JSON.stringify(testCase.payload)}`,
    );
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "VALIDATION_ERROR");
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0);
    if (testCase.field) {
      assert.ok(
        body.errors.some((e: any) => e.field === testCase.field),
        `expected error on field ${testCase.field}, got ${JSON.stringify(body.errors)}`,
      );
    }
  }
  assert.equal(calls.createReport.length, 0);
  await app.close();
});

test("POST /reports creates a PENDING report using the JWT organization and parsed options", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: ADMIN_FULL, service });

  const res = await app.inject({
    method: "POST",
    url: "/reports",
    payload: validCreateBody({
      type: "STATISTICS",
      language: "ar",
      includeBehavior: true,
      serverId: SERVER_ID,
      securityEventId: EVENT_ID,
      title: "تقرير شهري",
    }),
  });

  assert.equal(res.statusCode, 201);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(typeof body.message, "string");
  assert.deepEqual(Object.keys(body.data).sort(), [
    "createdAt",
    "id",
    "periodEnd",
    "periodStart",
    "serverId",
    "source",
    "status",
    "title",
    "type",
  ]);
  assert.equal(body.data.id, REPORT_ID);
  assert.equal(body.data.type, "MARKETING_ANALYTICS");
  assert.equal(body.data.status, "PENDING");
  assert.equal(body.data.source, "MANUAL");
  assert.equal(body.data.serverId, SERVER_ID);
  assert.equal(body.data.title, "تقرير شهري");
  assert.ok(!JSON.stringify(body).includes("SHOULD NOT BE RETURNED"));
  assert.ok(!JSON.stringify(body).includes("secret"));

  assert.equal(calls.createReport.length, 1);
  const [orgId, input, actor] = calls.createReport[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(input.type, "MARKETING_ANALYTICS");
  assert.equal(input.language, "ar");
  assert.equal(input.includeBehavior, true);
  assert.equal(input.serverId, SERVER_ID);
  assert.equal(input.securityEventId, EVENT_ID);
  assert.equal(input.title, "تقرير شهري");
  assert.ok(input.periodStart instanceof Date);
  assert.ok(input.periodEnd instanceof Date);
  assert.equal(input.periodStart.toISOString(), PERIOD_START.toISOString());
  assert.equal(input.periodEnd.toISOString(), PERIOD_END.toISOString());
  assert.deepEqual(actor, {
    userId: "u-admin",
    role: "ADMIN",
    permissions: ADMIN_FULL.permissions,
  });

  // Defaults applied by the schema
  const defaultsRes = await app.inject({
    method: "POST",
    url: "/reports",
    payload: {
      type: "PERIODIC",
      periodStart: PERIOD_START.toISOString(),
      periodEnd: PERIOD_END.toISOString(),
    },
  });
  assert.equal(defaultsRes.statusCode, 201);
  const [, defaultInput] = calls.createReport[1]!;
  assert.equal(defaultInput.language, "en");
  assert.equal(defaultInput.includeBehavior, false);
  assert.equal(defaultInput.serverId ?? null, null);

  await app.close();
});

test("POST /reports maps service errors to HTTP responses without leaking internals", async () => {
  // 429 with Retry-After
  {
    const { service } = createFakeService({
      createReport: async () => {
        throw new ReportServiceError(
          "عدد التقارير قيد التوليد وصل الحد الأقصى لهذه المؤسسة",
          429,
          "REPORT_CONCURRENCY_LIMIT",
          { retryAfterSec: 17 },
        );
      },
    });
    const { app } = await buildApp({ user: ADMIN_FULL, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: validCreateBody(),
    });
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["retry-after"], "17");
    assert.deepEqual(res.json(), {
      success: false,
      code: "REPORT_CONCURRENCY_LIMIT",
      message: "عدد التقارير قيد التوليد وصل الحد الأقصى لهذه المؤسسة",
      details: { retryAfterSec: 17 },
    });
    await app.close();
  }

  // 429 shared monthly AI budget exhausted (no Retry-After)
  {
    const { service } = createFakeService({
      createReport: async () => {
        throw new ReportServiceError(
          "تم استهلاك الميزانية الشهرية المتاحة للذكاء الاصطناعي لهذه المؤسسة.",
          429,
          "AI_MONTHLY_BUDGET_EXCEEDED",
          { period: "2026-02", remainingUsd: 0, requiredUsd: 0.05 },
        );
      },
    });
    const { app } = await buildApp({ user: ADMIN_FULL, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: validCreateBody(),
    });
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers["retry-after"], undefined);
    assert.deepEqual(res.json(), {
      success: false,
      code: "AI_MONTHLY_BUDGET_EXCEEDED",
      message:
        "تم استهلاك الميزانية الشهرية المتاحة للذكاء الاصطناعي لهذه المؤسسة.",
      details: { period: "2026-02", remainingUsd: 0, requiredUsd: 0.05 },
    });
    await app.close();
  }

  // 403 behavior:view enforced inside the service
  {
    const { service } = createFakeService({
      createReport: async () => {
        throw new ReportServiceError(
          "ليس لديك الصلاحية المطلوبة",
          403,
          "FORBIDDEN_PERMISSION",
          { required: ["behavior:view"] },
        );
      },
    });
    const { app } = await buildApp({ user: ANALYST, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: validCreateBody({ includeBehavior: true }),
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, "FORBIDDEN_PERMISSION");
    assert.deepEqual(res.json().details, { required: ["behavior:view"] });
    await app.close();
  }

  // 404 cross-org server
  {
    const { service } = createFakeService({
      createReport: async () => {
        throw new ReportServiceError(
          "السيرفر غير موجود ضمن حسابك",
          404,
          "SERVER_NOT_FOUND",
        );
      },
    });
    const { app } = await buildApp({ user: ADMIN_FULL, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: validCreateBody({ serverId: SERVER_ID }),
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, "SERVER_NOT_FOUND");
    await app.close();
  }

  // Unexpected error -> generic 500
  {
    const { service } = createFakeService({
      createReport: async () => {
        throw new Error("secret database connection string");
      },
    });
    const { app } = await buildApp({ user: ADMIN_FULL, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports",
      payload: validCreateBody(),
    });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), {
      success: false,
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    });
    assert.ok(!res.body.includes("secret database connection string"));
    await app.close();
  }
});

// ==================================================================
// GET /reports
// ==================================================================

test("GET /reports parses filters/pagination and returns the listing contract", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: VIEWER, service });

  const res = await app.inject({
    method: "GET",
    url:
      `/reports?status=READY&type=STATISTICS&page=2&limit=5` +
      `&serverId=${SERVER_ID}&sortBy=status&sortOrder=asc`,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.ok(Array.isArray(body.data));
  assert.equal(body.data[0].id, REPORT_ID);
  assert.deepEqual(body.pagination, {
    total: 1,
    page: 1,
    limit: 20,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.deepEqual(body.summary, { READY: 1 });

  assert.equal(calls.getReports.length, 1);
  const [orgId, query] = calls.getReports[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(query.status, "READY");
  assert.equal(query.type, "MARKETING_ANALYTICS");
  assert.equal(query.page, 2);
  assert.equal(query.limit, 5);
  assert.equal(query.serverId, SERVER_ID);
  assert.equal(query.sortBy, "status");
  assert.equal(query.sortOrder, "asc");

  // Defaults
  const defaultRes = await app.inject({ method: "GET", url: "/reports" });
  assert.equal(defaultRes.statusCode, 200);
  const [, defaultQuery] = calls.getReports[1]!;
  assert.equal(defaultQuery.page, 1);
  assert.equal(defaultQuery.limit, 20);
  assert.equal(defaultQuery.sortBy, "createdAt");
  assert.equal(defaultQuery.sortOrder, "desc");
  assert.equal(defaultQuery.status, undefined);
  assert.equal(defaultQuery.type, undefined);

  // Invalid query
  const badRes = await app.inject({ method: "GET", url: "/reports?limit=1000" });
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.json().code, "VALIDATION_ERROR");
  assert.equal(calls.getReports.length, 2);

  await app.close();
});

// ==================================================================
// GET /reports/:id
// ==================================================================

test("GET /reports/:id validates the id, scopes to the JWT organization and maps errors", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: VIEWER, service });

  const okRes = await app.inject({
    method: "GET",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json().success, true);
  assert.equal(okRes.json().data.id, REPORT_ID);
  assert.deepEqual(calls.getReportById[0], [ORG_A, REPORT_ID]);

  const badRes = await app.inject({ method: "GET", url: "/reports/not-a-uuid" });
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.json().code, "VALIDATION_ERROR");
  assert.equal(calls.getReportById.length, 1);

  // Cross-org report id -> service throws REPORT_NOT_FOUND
  const { service: notFoundService } = createFakeService({
    getReportById: async () => {
      throw new ReportServiceError(
        "التقرير غير موجود",
        404,
        "REPORT_NOT_FOUND",
      );
    },
  });
  const notFoundApp = await buildApp({ user: VIEWER, service: notFoundService });
  const notFoundRes = await notFoundApp.app.inject({
    method: "GET",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(notFoundRes.statusCode, 404);
  assert.deepEqual(notFoundRes.json(), {
    success: false,
    code: "REPORT_NOT_FOUND",
    message: "التقرير غير موجود",
  });
  await notFoundApp.app.close();

  await app.close();
});

// ==================================================================
// DELETE /reports/:id
// ==================================================================

test("DELETE /reports/:id allows OWNER/ADMIN with reports:delete and maps errors", async () => {
  const { service, calls } = createFakeService();
  const { app, setUser } = await buildApp({ user: ADMIN_FULL, service });

  const res = await app.inject({
    method: "DELETE",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    success: true,
    message: "تم حذف التقرير",
    data: { id: REPORT_ID },
  });
  assert.deepEqual(calls.deleteReport[0], [ORG_A, REPORT_ID]);

  setUser(OWNER_FULL);
  const ownerRes = await app.inject({
    method: "DELETE",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(ownerRes.statusCode, 200);
  assert.equal(calls.deleteReport.length, 2);

  const badRes = await app.inject({
    method: "DELETE",
    url: "/reports/not-a-uuid",
  });
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.json().code, "VALIDATION_ERROR");
  assert.equal(calls.deleteReport.length, 2);

  const { service: missingService } = createFakeService({
    deleteReport: async () => {
      throw new ReportServiceError(
        "التقرير غير موجود",
        404,
        "REPORT_NOT_FOUND",
      );
    },
  });
  const missingApp = await buildApp({ user: ADMIN_FULL, service: missingService });
  const missingRes = await missingApp.app.inject({
    method: "DELETE",
    url: `/reports/${REPORT_ID}`,
  });
  assert.equal(missingRes.statusCode, 404);
  assert.equal(missingRes.json().code, "REPORT_NOT_FOUND");
  await missingApp.app.close();

  await app.close();
});

// ==================================================================
// POST /reports/chat
// ==================================================================

test("POST /reports/chat preserves the chat contract and validates the request", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: VIEWER, service });

  const res = await app.inject({
    method: "POST",
    url: "/reports/chat",
    payload: {
      message: "What happened?",
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
      ],
      includeContext: false,
      reportId: REPORT_ID,
    },
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    success: true,
    data: {
      reply: "Assistant reply",
      model: "gemini-test-model",
      tokensUsed: 42,
    },
  });
  assert.equal(calls.chat.length, 1);
  const [orgId, input, actor] = calls.chat[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(input.message, "What happened?");
  assert.equal(input.reportId, REPORT_ID);
  assert.equal(input.includeContext, false);
  assert.equal(input.messages.length, 2);
  assert.deepEqual(actor, {
    userId: "u-viewer",
    role: "VIEWER",
    permissions: VIEWER.permissions,
  });

  // Defaults: messages = [], includeContext = true
  const defaultRes = await app.inject({
    method: "POST",
    url: "/reports/chat",
    payload: { message: "Hi" },
  });
  assert.equal(defaultRes.statusCode, 200);
  const [, defaultInput] = calls.chat[1]!;
  assert.deepEqual(defaultInput.messages, []);
  assert.equal(defaultInput.includeContext, true);
  assert.equal(defaultInput.reportId, undefined);

  // Validation failures
  const badCases: Array<Record<string, unknown>> = [
    { message: "" },
    { message: "Hi", reportId: "not-a-uuid" },
    { message: "Hi", serverId: "not-a-uuid" },
    { message: "Hi", messages: [{ role: "tool", content: "x" }] },
    { message: "Hi", organizationId: ORG_B },
    { message: "Hi", permissions: ["reports:delete"] },
  ];
  for (const payload of badCases) {
    const badRes = await app.inject({
      method: "POST",
      url: "/reports/chat",
      payload,
    });
    assert.equal(
      badRes.statusCode,
      400,
      `expected 400 for ${JSON.stringify(payload)}`,
    );
    assert.equal(badRes.json().code, "VALIDATION_ERROR");
  }
  assert.equal(calls.chat.length, 2);

  await app.close();
});

test("POST /reports/chat maps cross-org and not-ready report errors", async () => {
  // Cross-org report reference -> 404 REPORT_NOT_FOUND
  {
    const { service } = createFakeService({
      chat: async () => {
        throw new ReportServiceError(
          "التقرير غير موجود",
          404,
          "REPORT_NOT_FOUND",
        );
      },
    });
    const { app } = await buildApp({ user: VIEWER, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports/chat",
      payload: { message: "Summarize", reportId: REPORT_ID },
    });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), {
      success: false,
      code: "REPORT_NOT_FOUND",
      message: "التقرير غير موجود",
    });
    await app.close();
  }

  // Report not READY -> 409 REPORT_NOT_READY with status details
  {
    const { service } = createFakeService({
      chat: async () => {
        throw new ReportServiceError(
          "التقرير غير جاهز بعد",
          409,
          "REPORT_NOT_READY",
          { status: "PENDING" },
        );
      },
    });
    const { app } = await buildApp({ user: VIEWER, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports/chat",
      payload: { message: "Summarize", reportId: REPORT_ID },
    });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), {
      success: false,
      code: "REPORT_NOT_READY",
      message: "التقرير غير جاهز بعد",
      details: { status: "PENDING" },
    });
    await app.close();
  }

  // tokensUsed null is preserved in the response
  {
    const { service } = createFakeService({
      chat: async () => ({
        reply: "Reply without usage",
        model: "gemini-test-model",
        tokensUsed: null,
      }),
    });
    const { app } = await buildApp({ user: VIEWER, service });
    const res = await app.inject({
      method: "POST",
      url: "/reports/chat",
      payload: { message: "Hi" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().data.tokensUsed, null);
    await app.close();
  }
});
