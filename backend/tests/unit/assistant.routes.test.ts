// backend/tests/unit/assistant.routes.test.ts
// Step 94 route tests for /assistant using real Fastify routing with
// stubbed auth/permission preHandlers. Covers:
// - route-level contract with an injected fake service
// - an integration pass with the real AssistantService + fake Prisma +
//   mock Gemini adapter (no database, no network, no real Gemini calls).

import assert from "node:assert/strict";
import test from "node:test";

import Fastify from "fastify";

import {
  AssistantService,
  AssistantServiceError,
  type PreparedAssistantChat,
} from "../../src/modules/assistant/assistant.service.js";
import { assistantRoutes } from "../../src/modules/assistant/assistant.routes.js";
import { GeminiClientError } from "../../src/modules/reports/gemini.client.js";
import {
  ACTOR_A,
  ACTOR_A_NO_ASSISTANT,
  ACTOR_B,
  CONV_A1,
  CONV_A_OTHER_USER,
  CONV_B1,
  MSG_A1_ASSISTANT,
  MSG_A1_USER,
  MSG_A_OTHER_USER_ASSISTANT,
  ORG_A,
  ORG_B,
  USER_A,
  USER_A2,
  USER_B,
  createFakeAssistantService,
  createMockGemini,
  streamMockChunks,
} from "./assistant.service.fake.js";

// ==================================================================
// Fixtures
// ==================================================================

interface TestUser {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  permissions: string[];
}

const USER_A_FULL: TestUser = {
  id: USER_A,
  email: "a@acme.test",
  role: "ADMIN",
  organizationId: ORG_A,
  permissions: [...ACTOR_A.permissions],
};

const USER_A_LIMITED: TestUser = {
  id: USER_A,
  email: "a@acme.test",
  role: "VIEWER",
  organizationId: ORG_A,
  permissions: ["dashboard:view"],
};

const USER_A2_FULL: TestUser = {
  id: USER_A2,
  email: "a2@acme.test",
  role: "ADMIN",
  organizationId: ORG_A,
  permissions: [...ACTOR_A.permissions],
};

const USER_B_FULL: TestUser = {
  id: USER_B,
  email: "b@globex.test",
  role: "ADMIN",
  organizationId: ORG_B,
  permissions: [...ACTOR_B.permissions],
};

const VALID_TOKEN = "valid-token";
const INVALID_TOKEN = "invalid-token";

const CHAT_BODY = {
  message: "What is the status of my servers?",
  page: "dashboard",
};

// ==================================================================
// App builder with stubbed auth + fake service
// ==================================================================

type ServiceMethod =
  | "prepareChat"
  | "runPreparedChat"
  | "listConversations"
  | "getConversation"
  | "deleteConversation"
  | "submitFeedback";

function createFakeService(
  overrides: Partial<
    Record<ServiceMethod, (...args: any[]) => Promise<any> | any>
  > = {},
) {
  const calls: Record<ServiceMethod, any[][]> = {
    prepareChat: [],
    runPreparedChat: [],
    listConversations: [],
    getConversation: [],
    deleteConversation: [],
    submitFeedback: [],
  };

  const prepared: PreparedAssistantChat = {
    organizationId: ORG_A,
    userId: USER_A,
    conversationId: CONV_A1,
    conversationExpiresAt: new Date("2026-03-12T10:00:00.000Z"),
    userMessageId: "user-msg-1",
    persisted: true,
    page: "dashboard",
    language: "en",
    context: {} as any,
    messages: [{ role: "user", content: "hi" }],
    systemContext: "ctx",
    reservationDay: "2026-02-10",
  };

  const base: Record<ServiceMethod, (...args: any[]) => Promise<any>> = {
    prepareChat: async () => prepared,
    runPreparedChat: async (prep, options) => {
      await options.emit({
        event: "message_start",
        data: {
          conversationId: prep.conversationId,
          userMessageId: prep.userMessageId,
          persisted: prep.persisted,
          historySaved: prep.persisted,
          language: prep.language,
          page: prep.page,
          model: null,
        },
      });
      await options.emit({ event: "message_delta", data: { delta: "Hello " } });
      await options.emit({ event: "message_delta", data: { delta: "world" } });
      await options.emit({
        event: "message_complete",
        data: {
          conversationId: prep.conversationId,
          userMessageId: prep.userMessageId,
          assistantMessageId: "assistant-msg-1",
          persisted: prep.persisted,
          historySaved: prep.persisted,
          language: prep.language,
          page: prep.page,
          usage: {
            promptTokens: 10,
            candidatesTokens: 2,
            totalTokens: 12,
            cachedContentTokens: 0,
            thoughtsTokens: 0,
            usageAvailable: true,
            model: "gemini-test-model",
            durationMs: 5,
            finishReason: "STOP",
            providerStatus: "SUCCEEDED",
          },
        },
      });
    },
    listConversations: async () => ({
      conversations: [
        {
          id: CONV_A1,
          createdAt: "2026-02-10T08:00:00.000Z",
          updatedAt: "2026-02-10T09:00:00.000Z",
          expiresAt: "2026-03-12T10:00:00.000Z",
          lastMessagePreview: "All servers are online.",
          lastMessageRole: "ASSISTANT",
          lastMessageAt: "2026-02-10T09:00:05.000Z",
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
    }),
    getConversation: async (_orgId, conversationId) => ({
      id: conversationId,
      createdAt: "2026-02-10T08:00:00.000Z",
      updatedAt: "2026-02-10T09:00:00.000Z",
      expiresAt: "2026-03-12T10:00:00.000Z",
      messages: [
        {
          id: MSG_A1_USER,
          role: "USER",
          content: "What is the status of my servers?",
          createdAt: "2026-02-10T09:00:00.000Z",
          feedback: null,
          feedbackAt: null,
          usage: null,
        },
      ],
      pagination: {
        total: 1,
        page: 1,
        limit: 50,
        totalPages: 1,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    }),
    deleteConversation: async (_orgId, conversationId) => ({
      id: conversationId,
      deleted: true as const,
    }),
    submitFeedback: async (_orgId, messageId, _actor, input) => ({
      messageId,
      feedback: input.feedback,
      feedbackAt: "2026-02-10T10:00:00.000Z",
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

  return { service, calls, prepared };
}

async function buildApp(options: {
  user?: TestUser | null;
  service: Record<string, any>;
  rateLimit?: Record<string, number>;
  now?: () => number;
}) {
  const app = Fastify({ logger: false });
  let currentUser: TestUser | null = options.user ?? null;
  let authHeaderOverride: string | null = null;

  app.decorate("authenticate", async (request: any, reply: any) => {
    const header = request.headers?.authorization;
    if (authHeaderOverride !== null) {
      // Simulates an invalid/expired JWT
      return reply.status(401).send({
        success: false,
        code: "UNAUTHORIZED",
        message: authHeaderOverride,
      });
    }
    if (!header) {
      return reply.status(401).send({
        success: false,
        code: "UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    if (header !== `Bearer ${VALID_TOKEN}`) {
      return reply.status(401).send({
        success: false,
        code: "UNAUTHORIZED",
        message: "Invalid or expired token",
      });
    }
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
      const required = Array.isArray(permission) ? permission : [permission];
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

  await app.register(assistantRoutes, {
    prefix: "/assistant",
    service: options.service as unknown as AssistantService,
    ...(options.rateLimit ? { rateLimit: options.rateLimit as any } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  await app.ready();

  return {
    app,
    setUser: (user: TestUser | null) => {
      currentUser = user;
    },
    setAuthFailure: (message: string | null) => {
      authHeaderOverride = message;
    },
  };
}

function authHeaders(token: string = VALID_TOKEN) {
  return { authorization: `Bearer ${token}` };
}

function parseSse(body: string) {
  const events: Array<{ event: string; data: any }> = [];
  for (const block of body.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const lines = trimmed.split("\n");
    let event = "";
    let data = "";
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    events.push({ event, data: JSON.parse(data) });
  }
  return events;
}

// ==================================================================
// Authentication & permissions
// ==================================================================

test("all assistant endpoints require authentication (missing JWT -> 401)", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const responses = await Promise.all([
    app.inject({ method: "POST", url: "/assistant/chat", payload: CHAT_BODY }),
    app.inject({ method: "GET", url: "/assistant/conversations" }),
    app.inject({
      method: "GET",
      url: `/assistant/conversations/${CONV_A1}`,
    }),
    app.inject({
      method: "DELETE",
      url: `/assistant/conversations/${CONV_A1}`,
    }),
    app.inject({
      method: "POST",
      url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
      payload: { feedback: "helpful" },
    }),
  ]);

  for (const res of responses) {
    assert.equal(res.statusCode, 401);
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "UNAUTHORIZED");
    assert.equal(typeof body.message, "string");
  }
  for (const method of Object.keys(calls) as ServiceMethod[]) {
    assert.equal(calls[method].length, 0, `${method} must not be called`);
  }
});

test("invalid JWT -> 401 UNAUTHORIZED and service is never called", async () => {
  const { service, calls } = createFakeService();
  const { app, setAuthFailure } = await buildApp({
    user: USER_A_FULL,
    service,
  });
  setAuthFailure("Invalid or expired token");

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(INVALID_TOKEN),
    payload: CHAT_BODY,
  });

  assert.equal(res.statusCode, 401);
  const body = res.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "UNAUTHORIZED");
  assert.equal(calls.prepareChat.length, 0);

  // A syntactically wrong header is also rejected by the auth stub
  setAuthFailure(null);
  const res2 = await app.inject({
    method: "GET",
    url: "/assistant/conversations",
    headers: authHeaders(INVALID_TOKEN),
  });
  assert.equal(res2.statusCode, 401);
  assert.equal(res2.json().code, "UNAUTHORIZED");
  assert.equal(calls.listConversations.length, 0);
});

test("missing assistant:use -> 403 FORBIDDEN_PERMISSION on every endpoint, service untouched", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_LIMITED, service });

  const responses = await Promise.all([
    app.inject({
      method: "POST",
      url: "/assistant/chat",
      headers: authHeaders(),
      payload: CHAT_BODY,
    }),
    app.inject({
      method: "GET",
      url: "/assistant/conversations",
      headers: authHeaders(),
    }),
    app.inject({
      method: "GET",
      url: `/assistant/conversations/${CONV_A1}`,
      headers: authHeaders(),
    }),
    app.inject({
      method: "DELETE",
      url: `/assistant/conversations/${CONV_A1}`,
      headers: authHeaders(),
    }),
    app.inject({
      method: "POST",
      url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
      headers: authHeaders(),
      payload: { feedback: "helpful" },
    }),
  ]);

  for (const res of responses) {
    assert.equal(res.statusCode, 403);
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "FORBIDDEN_PERMISSION");
  }
  for (const method of Object.keys(calls) as ServiceMethod[]) {
    assert.equal(calls[method].length, 0, `${method} must not be called`);
  }
});

// ==================================================================
// Chat endpoint: validation + SSE contract + errors
// ==================================================================

test("POST /assistant/chat streams SSE frames from the service and uses JWT identity", async () => {
  const { service, calls, prepared } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: { message: "  مرحبا  ", page: "servers", language: "ar" },
  });

  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /text\/event-stream/);
  assert.equal(res.headers["cache-control"], "no-cache, no-transform");
  assert.equal(res.headers["x-accel-buffering"], "no");

  const events = parseSse(res.body);
  assert.deepEqual(
    events.map((e) => e.event),
    ["message_start", "message_delta", "message_delta", "message_complete"],
  );
  assert.equal(events[1]!.data.delta, "Hello ");
  assert.equal(events[2]!.data.delta, "world");
  assert.equal(events[3]!.data.usage.totalTokens, 12);

  // Service receives JWT organization/user + validated body only
  assert.equal(calls.prepareChat.length, 1);
  const [orgId, input, actor] = calls.prepareChat[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(actor.userId, USER_A);
  assert.deepEqual(actor.permissions, ACTOR_A.permissions);
  assert.equal(input.message, "مرحبا");
  assert.equal(input.page, "servers");
  assert.equal(input.language, "ar");

  assert.equal(calls.runPreparedChat.length, 1);
  assert.equal(calls.runPreparedChat[0]![0], prepared);
});

test("POST /assistant/chat rejects invalid payloads with 400 before calling the service", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const badBodies: Array<Record<string, unknown>> = [
    { message: "", page: "dashboard" },
    { message: "   ", page: "dashboard" },
    { message: "x".repeat(5001), page: "dashboard" },
    { message: "hello", page: "not-a-page" },
    { message: "hello", page: "dashboard", language: "fr" },
    { message: "hello", page: "dashboard", serverId: "not-a-uuid" },
    { message: "hello", page: "dashboard", reportId: "not-a-uuid" },
    { message: "hello", page: "dashboard", conversationId: "not-a-uuid" },
    // Client-supplied ownership fields are rejected by .strict()
    { message: "hello", page: "dashboard", organizationId: ORG_B },
    { message: "hello", page: "dashboard", userId: USER_B },
  ];

  for (const payload of badBodies) {
    const res = await app.inject({
      method: "POST",
      url: "/assistant/chat",
      headers: authHeaders(),
      payload,
    });
    assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "VALIDATION_ERROR");
    assert.ok(Array.isArray(body.errors) && body.errors.length >= 1);
    assert.equal(typeof body.errors[0].field, "string");
    assert.equal(typeof body.errors[0].message, "string");
  }
  assert.equal(calls.prepareChat.length, 0);
  assert.equal(calls.runPreparedChat.length, 0);
});

test("service errors before streaming keep the JSON error envelope and Retry-After", async () => {
  const cases: Array<{
    error: AssistantServiceError;
    status: number;
    code: string;
    retryAfter?: string;
  }> = [
    {
      error: new AssistantServiceError(
        "تم استهلاك الميزانية الشهرية المتاحة للذكاء الاصطناعي لهذه المؤسسة.",
        429,
        "AI_MONTHLY_BUDGET_EXCEEDED",
        { period: "2026-02", remainingUsd: 0, requiredUsd: 0.05 },
      ),
      status: 429,
      code: "AI_MONTHLY_BUDGET_EXCEEDED",
    },
    {
      error: new AssistantServiceError(
        "تم الوصول إلى الحد اليومي لرسائل المساعد لهذه المؤسسة.",
        429,
        "ASSISTANT_DAILY_LIMIT_REACHED",
        { limit: 50, day: "2026-02-10" },
        120,
      ),
      status: 429,
      code: "ASSISTANT_DAILY_LIMIT_REACHED",
      retryAfter: "120",
    },
    {
      error: new AssistantServiceError(
        "المحادثة غير موجودة",
        404,
        "CONVERSATION_NOT_FOUND",
      ),
      status: 404,
      code: "CONVERSATION_NOT_FOUND",
    },
    {
      error: new AssistantServiceError(
        "التقرير غير موجود",
        404,
        "REPORT_NOT_FOUND",
      ),
      status: 404,
      code: "REPORT_NOT_FOUND",
    },
    {
      error: new AssistantServiceError(
        "حفظ سجل المحادثات غير مفعّل حاليًا.",
        409,
        "CONVERSATION_HISTORY_DISABLED",
      ),
      status: 409,
      code: "CONVERSATION_HISTORY_DISABLED",
    },
  ];

  for (const c of cases) {
    const { service, calls } = createFakeService({
      prepareChat: async () => {
        throw c.error;
      },
    });
    const { app } = await buildApp({ user: USER_A_FULL, service });
    const res = await app.inject({
      method: "POST",
      url: "/assistant/chat",
      headers: authHeaders(),
      payload: CHAT_BODY,
    });

    assert.equal(res.statusCode, c.status);
    assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, c.code);
    assert.equal(typeof body.message, "string");
    if (c.retryAfter) assert.equal(res.headers["retry-after"], c.retryAfter);
    // No Gemini call / no SSE started
    assert.equal(calls.runPreparedChat.length, 0);
    assert.equal(res.body.includes("event: message_start"), false);
  }
});

test("unexpected service failure -> safe 500 INTERNAL_ERROR without stack or raw message", async () => {
  const { service } = createFakeService({
    prepareChat: async () => {
      throw new Error("connection to postgres://secret-host failed");
    },
  });
  const { app } = await buildApp({ user: USER_A_FULL, service });
  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });

  assert.equal(res.statusCode, 500);
  const body = res.json();
  assert.deepEqual(body, {
    success: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
  assert.equal(res.body.includes("secret-host"), false);
  assert.equal(res.body.includes("stack"), false);
});

// ==================================================================
// Conversations + feedback routes
// ==================================================================

test("GET /assistant/conversations lists only the authenticated user's conversations", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const res = await app.inject({
    method: "GET",
    url: "/assistant/conversations?page=2&limit=10",
    headers: authHeaders(),
  });

  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.ok(Array.isArray(body.data));
  assert.equal(body.data.length, 1);
  assert.equal(body.pagination.total, 1);
  assert.equal(body.data[0].messages, undefined);

  const [orgId, actor, query] = calls.listConversations[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(actor.userId, USER_A);
  assert.deepEqual(query, { page: 2, limit: 10 });

  const bad = await app.inject({
    method: "GET",
    url: "/assistant/conversations?limit=500",
    headers: authHeaders(),
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().code, "VALIDATION_ERROR");
  assert.equal(calls.listConversations.length, 1);
});

test("GET/DELETE conversation validate ids and map ownership errors to 404", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const badId = await app.inject({
    method: "GET",
    url: "/assistant/conversations/not-a-uuid",
    headers: authHeaders(),
  });
  assert.equal(badId.statusCode, 400);
  assert.equal(badId.json().code, "VALIDATION_ERROR");

  const okGet = await app.inject({
    method: "GET",
    url: `/assistant/conversations/${CONV_A1}?page=1&limit=25`,
    headers: authHeaders(),
  });
  assert.equal(okGet.statusCode, 200);
  const getBody = okGet.json();
  assert.equal(getBody.success, true);
  assert.equal(getBody.data.id, CONV_A1);
  assert.ok(Array.isArray(getBody.data.messages));
  assert.equal(getBody.data.messages[0].id, MSG_A1_USER);
  const [, , actor, query] = calls.getConversation[0]!;
  assert.equal(actor.userId, USER_A);
  assert.deepEqual(query, { page: 1, limit: 25 });

  const okDelete = await app.inject({
    method: "DELETE",
    url: `/assistant/conversations/${CONV_A1}`,
    headers: authHeaders(),
  });
  assert.equal(okDelete.statusCode, 200);
  const deleteBody = okDelete.json();
  assert.equal(deleteBody.success, true);
  assert.deepEqual(deleteBody.data, { id: CONV_A1, deleted: true });
  const [delOrgId, delConvId, delActor] = calls.deleteConversation[0]!;
  assert.equal(delOrgId, ORG_A);
  assert.equal(delConvId, CONV_A1);
  assert.equal(delActor.userId, USER_A);

  // Cross-org / foreign conversation -> uniform 404 envelope
  const foreign = createFakeService({
    getConversation: async () => {
      throw new AssistantServiceError(
        "المحادثة غير موجودة",
        404,
        "CONVERSATION_NOT_FOUND",
      );
    },
    deleteConversation: async () => {
      throw new AssistantServiceError(
        "المحادثة غير موجودة",
        404,
        "CONVERSATION_NOT_FOUND",
      );
    },
  });
  const foreignApp = await buildApp({
    user: USER_B_FULL,
    service: foreign.service,
  });
  for (const method of ["GET", "DELETE"] as const) {
    const res = await foreignApp.app.inject({
      method,
      url: `/assistant/conversations/${CONV_A1}`,
      headers: authHeaders(),
    });
    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.success, false);
    assert.equal(body.code, "CONVERSATION_NOT_FOUND");
    assert.equal(typeof body.message, "string");
  }
});

test("POST /assistant/messages/:messageId/feedback validates body and maps errors", async () => {
  const { service, calls } = createFakeService();
  const { app } = await buildApp({ user: USER_A_FULL, service });

  const ok = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "not_helpful" },
  });
  assert.equal(ok.statusCode, 200);
  const okBody = ok.json();
  assert.equal(okBody.success, true);
  assert.deepEqual(okBody.data, {
    messageId: MSG_A1_ASSISTANT,
    feedback: "not_helpful",
    feedbackAt: "2026-02-10T10:00:00.000Z",
  });
  const [orgId, messageId, actor, input] = calls.submitFeedback[0]!;
  assert.equal(orgId, ORG_A);
  assert.equal(messageId, MSG_A1_ASSISTANT);
  assert.equal(actor.userId, USER_A);
  assert.deepEqual(input, { feedback: "not_helpful" });

  const badValue = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "love_it" },
  });
  assert.equal(badValue.statusCode, 400);
  assert.equal(badValue.json().code, "VALIDATION_ERROR");

  const extraField = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "helpful", userId: USER_B },
  });
  assert.equal(extraField.statusCode, 400);
  assert.equal(extraField.json().code, "VALIDATION_ERROR");

  const badId = await app.inject({
    method: "POST",
    url: "/assistant/messages/nope/feedback",
    headers: authHeaders(),
    payload: { feedback: "helpful" },
  });
  assert.equal(badId.statusCode, 400);
  assert.equal(badId.json().code, "VALIDATION_ERROR");

  assert.equal(calls.submitFeedback.length, 1);
});

// ==================================================================
// Rate limiting
// ==================================================================

test("rate limit: per-user 429 with Retry-After and safe error structure", async () => {
  const { service, calls } = createFakeService();
  let nowMs = 1_000_000;
  const { app } = await buildApp({
    user: USER_A_FULL,
    service,
    rateLimit: { chatUserMax: 2, chatOrgMax: 100, windowSec: 60 },
    now: () => nowMs,
  });

  for (let i = 0; i < 2; i += 1) {
    const res = await app.inject({
      method: "POST",
      url: "/assistant/chat",
      headers: authHeaders(),
      payload: CHAT_BODY,
    });
    assert.equal(res.statusCode, 200);
  }

  const limited = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(limited.statusCode, 429);
  const body = limited.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "ASSISTANT_RATE_LIMITED");
  assert.equal(typeof body.message, "string");
  assert.equal(body.details.scope, "user");
  assert.equal(body.details.limit, 2);
  assert.equal(body.details.windowSec, 60);
  assert.ok(body.details.retryAfterSec >= 1);
  assert.equal(limited.headers["retry-after"], String(body.details.retryAfterSec));
  // Service was never reached for the limited request
  assert.equal(calls.prepareChat.length, 2);
  assert.equal(calls.runPreparedChat.length, 2);

  // Read endpoints use a separate bucket and still work
  const read = await app.inject({
    method: "GET",
    url: "/assistant/conversations",
    headers: authHeaders(),
  });
  assert.equal(read.statusCode, 200);

  // After the window elapses the user can chat again
  nowMs += 61_000;
  const afterWindow = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(afterWindow.statusCode, 200);
  assert.equal(calls.prepareChat.length, 3);
});

test("rate limit: per-organization 429 blocks a second user in the same org", async () => {
  const { service, calls } = createFakeService();
  const { app, setUser } = await buildApp({
    user: USER_A_FULL,
    service,
    rateLimit: { chatUserMax: 100, chatOrgMax: 1, windowSec: 60 },
  });

  const first = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(first.statusCode, 200);

  setUser(USER_A2_FULL);
  const second = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(second.statusCode, 429);
  const body = second.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "ASSISTANT_RATE_LIMITED");
  assert.equal(body.details.scope, "organization");
  assert.equal(body.details.limit, 1);
  assert.ok(second.headers["retry-after"]);
  assert.equal(calls.prepareChat.length, 1);

  // A user in another organization is unaffected
  setUser(USER_B_FULL);
  const otherOrg = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(otherOrg.statusCode, 200);
});

// ==================================================================
// Integration: real AssistantService + fake Prisma + mock Gemini
// ==================================================================

async function buildIntegrationApp(options: {
  user: TestUser;
  policyA?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  rateLimit?: Record<string, number>;
  gemini?: (
    call: any,
    index: number,
  ) => ReturnType<typeof streamMockChunks> | Promise<any>;
}) {
  const fake = createFakeAssistantService({
    policyA: options.policyA ?? {},
  });
  const gemini = createMockGemini(
    options.gemini ??
      ((call) => streamMockChunks(call.options, ["All ", "good."])),
  );
  const service = new AssistantService(fake.fastify, {
    gemini: gemini.adapter,
    now: fake.clock.now,
    env: options.env ?? {},
  });
  const built = await buildApp({
    user: options.user,
    service: service as unknown as Record<string, any>,
    rateLimit: options.rateLimit,
  });
  return { ...built, fake, gemini, service };
}

test("integration: valid chat via HTTP streams real SSE, persists and counts usage", async () => {
  const { app, fake, gemini } = await buildIntegrationApp({
    user: USER_A_FULL,
  });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: {
      message: "  What is my protection status?  ",
      page: "dashboard",
    },
  });

  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"] as string, /text\/event-stream/);
  const events = parseSse(res.body);
  assert.equal(events[0]!.event, "message_start");
  assert.equal(events[events.length - 1]!.event, "message_complete");

  const deltas = events
    .filter((e) => e.event === "message_delta")
    .map((e) => e.data.delta);
  assert.deepEqual(deltas, ["All ", "good."]);

  const complete = events[events.length - 1]!.data;
  assert.equal(complete.persisted, true);
  assert.ok(complete.assistantMessageId);
  assert.equal(complete.usage.totalTokens, 150);

  assert.equal(gemini.invocationCount(), 1);
  // Prompt context is authorized dashboard data for the JWT organization only
  const ctx = JSON.parse(
    gemini.calls[0]!.systemContext!.slice(
      gemini.calls[0]!.systemContext!.indexOf("{"),
    ),
  );
  assert.equal(ctx.page, "dashboard");
  assert.equal(ctx.organization.name, "Acme Corp");
  assert.equal(
    gemini.calls[0]!.systemContext!.includes("agent-secret-token"),
    false,
  );
  assert.equal(gemini.calls[0]!.systemContext!.includes("Globex"), false);

  // Persisted rows use the JWT identity, never client input
  const newConv = fake.tables.conversations[4]!;
  assert.equal(newConv.organizationId, ORG_A);
  assert.equal(newConv.userId, USER_A);
  const msgs = fake.tables.messages.filter(
    (m) => m.conversationId === newConv.id,
  );
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]!.content, "What is my protection status?");
  assert.equal(fake.tables.usages[0]!.used, 1);
});

test("integration: authorization and limits are enforced before any Gemini call", async () => {
  // 1) Org B is always enabled (no activation switch) -> streams successfully
  const enabledOrg = await buildIntegrationApp({ user: USER_B_FULL });
  const resEnabled = await enabledOrg.app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(resEnabled.statusCode, 200);
  assert.match(resEnabled.headers["content-type"] as string, /text\/event-stream/);
  assert.equal(enabledOrg.gemini.invocationCount(), 1);

  // 2) User without assistant:use
  const noPerm = await buildIntegrationApp({ user: USER_A_LIMITED });
  const resNoPerm = await noPerm.app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(resNoPerm.statusCode, 403);
  assert.equal(resNoPerm.json().code, "FORBIDDEN_PERMISSION");
  assert.equal(noPerm.gemini.invocationCount(), 0);
  assert.equal(noPerm.fake.tables.usages.length, 0);

  // 3) Daily limit reached
  const limited = await buildIntegrationApp({
    user: USER_A_FULL,
    policyA: { assistantDailyMessageLimit: 1 },
    env: {},
  });
  limited.fake.tables.usages.push({
    organizationId: ORG_A,
    day: "2026-02-10",
    used: 1,
  });
  const resLimited = await limited.app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });
  assert.equal(resLimited.statusCode, 429);
  assert.equal(resLimited.json().code, "ASSISTANT_DAILY_LIMIT_REACHED");
  assert.ok(resLimited.headers["retry-after"]);
  assert.equal(limited.gemini.invocationCount(), 0);

  // 4) Invalid page key
  const invalid = await buildIntegrationApp({ user: USER_A_FULL });
  const resInvalid = await invalid.app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: { message: "hi", page: "admin-secrets" },
  });
  assert.equal(resInvalid.statusCode, 400);
  assert.equal(resInvalid.json().code, "VALIDATION_ERROR");
  assert.equal(invalid.gemini.invocationCount(), 0);
});

test("integration: cross-user / cross-org conversation and feedback isolation", async () => {
  const { app, fake, gemini } = await buildIntegrationApp({
    user: USER_A2_FULL,
  });

  // USER_A2 (same org) cannot read, continue, delete or rate USER_A's data
  const foreignConversations = [
    CONV_A1,
    CONV_A_OTHER_USER,
  ];
  // USER_A2 owns CONV_A_OTHER_USER; the other user's is CONV_A1
  const notOwned = CONV_A1;

  const getForeign = await app.inject({
    method: "GET",
    url: `/assistant/conversations/${notOwned}`,
    headers: authHeaders(),
  });
  assert.equal(getForeign.statusCode, 404);
  assert.equal(getForeign.json().code, "CONVERSATION_NOT_FOUND");

  const deleteForeign = await app.inject({
    method: "DELETE",
    url: `/assistant/conversations/${notOwned}`,
    headers: authHeaders(),
  });
  assert.equal(deleteForeign.statusCode, 404);
  assert.equal(fake.tables.conversations.some((c) => c.id === notOwned), true);

  const chatForeign = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: { ...CHAT_BODY, conversationId: notOwned },
  });
  assert.equal(chatForeign.statusCode, 404);
  assert.equal(chatForeign.json().code, "CONVERSATION_NOT_FOUND");
  assert.equal(gemini.invocationCount(), 0);

  const feedbackForeign = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "helpful" },
  });
  assert.equal(feedbackForeign.statusCode, 404);
  assert.equal(feedbackForeign.json().code, "MESSAGE_NOT_FOUND");
  assert.equal(
    fake.tables.messages.find((m) => m.id === MSG_A1_ASSISTANT)!.feedback,
    null,
  );

  // Own listing shows only the caller's conversation
  const list = await app.inject({
    method: "GET",
    url: "/assistant/conversations",
    headers: authHeaders(),
  });
  assert.equal(list.statusCode, 200);
  const listBody = list.json();
  assert.equal(listBody.pagination.total, 1);
  assert.equal(listBody.data[0].id, CONV_A_OTHER_USER);
  assert.equal(
    listBody.data.some((c: any) => foreignConversations.includes(c.id) && c.id !== CONV_A_OTHER_USER),
    false,
  );
});

test("integration: own conversation delete + feedback work end to end", async () => {
  const { app, fake } = await buildIntegrationApp({ user: USER_A_FULL });

  const feedback = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_ASSISTANT}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "helpful" },
  });
  assert.equal(feedback.statusCode, 200);
  assert.equal(feedback.json().data.feedback, "helpful");
  assert.equal(
    fake.tables.messages.find((m) => m.id === MSG_A1_ASSISTANT)!.feedback,
    "HELPFUL",
  );

  const userMessageFeedback = await app.inject({
    method: "POST",
    url: `/assistant/messages/${MSG_A1_USER}/feedback`,
    headers: authHeaders(),
    payload: { feedback: "helpful" },
  });
  assert.equal(userMessageFeedback.statusCode, 400);
  assert.equal(userMessageFeedback.json().code, "INVALID_FEEDBACK_TARGET");

  const deleted = await app.inject({
    method: "DELETE",
    url: `/assistant/conversations/${CONV_A1}`,
    headers: authHeaders(),
  });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json().data, { id: CONV_A1, deleted: true });

  const afterDelete = await app.inject({
    method: "GET",
    url: `/assistant/conversations/${CONV_A1}`,
    headers: authHeaders(),
  });
  assert.equal(afterDelete.statusCode, 404);
  assert.equal(afterDelete.json().code, "CONVERSATION_NOT_FOUND");
});

test("integration: provider failure is delivered as an SSE error event, not a crash", async () => {
  const { app, fake } = await buildIntegrationApp({
    user: USER_A_FULL,
    gemini: () => {
      throw new GeminiClientError("provider down", "SERVICE_UNAVAILABLE", 503);
    },
  });

  const res = await app.inject({
    method: "POST",
    url: "/assistant/chat",
    headers: authHeaders(),
    payload: CHAT_BODY,
  });

  assert.equal(res.statusCode, 200);
  const events = parseSse(res.body);
  assert.equal(events[0]!.event, "message_start");
  const errorEvent = events[events.length - 1]!;
  assert.equal(errorEvent.event, "error");
  assert.equal(errorEvent.data.code, "PROVIDER_UNAVAILABLE");
  assert.equal(errorEvent.data.message.includes("provider down"), false);
  assert.equal(
    events.some((e) => e.event === "message_complete"),
    false,
  );
  assert.equal(fake.tables.usages[0]!.used, 1);
});
