// backend/src/modules/assistant/assistant.routes.ts
// ==================================================================
// Zero Plus - General AI Assistant Routes (Phase 5 - Step 94)
// ------------------------------------------------------------------
// prefix: /assistant  (متسجل في app.ts)
//
//   POST   /assistant/chat                              [assistant:use] (SSE)
//   GET    /assistant/conversations                     [assistant:use]
//   GET    /assistant/conversations/:conversationId     [assistant:use]
//   DELETE /assistant/conversations/:conversationId     [assistant:use]
//   POST   /assistant/messages/:messageId/feedback      [assistant:use]
//
// قواعد:
//   1) organizationId / userId من JWT فقط (مش من body/query)
//   2) كل المسارات: authenticate + requirePermission("assistant:use")
//   3) rate limit per-user + per-org (in-process — راجع الملاحظة تحت)
//   4) طلب Gemini لا يبدأ قبل انتهاء: auth + permission + validation +
//      daily limit + monthly AI budget reservation + conversation/context/history
//   5) SSE حقيقي عبر streamChat: message_start / message_delta /
//      message_complete / error — بدون fake streaming
//   6) شكل الأخطاء نفس اصطلاح Reports routes:
//      { success: false, code, message, details?, errors? }
//
// ملاحظة rate limiting:
//   الـ backend الحالي مفيهوش Redis مُهيّأ (ioredis موجود كاعتمادية بس
//   مش متوصّل في app.ts) ومفيش @fastify/rate-limit. عشان كده الـ limiter
//   ده in-process لكل instance (نفس نمط agents.routes.ts). الحد اليومي
//   للمؤسسة (assistantDailyUsage) هو الضمان الموزّع الحقيقي عبر Postgres.
// ==================================================================

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodError } from "zod";

import {
  AssistantService,
  AssistantServiceError,
  type AssistantActor,
  type PreparedAssistantChat,
} from "./assistant.service.js";
import {
  assistantChatRequestSchema,
  conversationIdParamsSchema,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  messageFeedbackSchema,
  messageIdParamsSchema,
  type AssistantStreamEvent,
} from "./assistant.schema.js";

// ==================================================================
// 1) Rate limiting (in-process, per user + per org)
// ==================================================================

export const ASSISTANT_RATE_LIMIT_WINDOW_SEC = 60;
export const ASSISTANT_CHAT_RATE_LIMIT_USER = 12;
export const ASSISTANT_CHAT_RATE_LIMIT_ORG = 30;
export const ASSISTANT_READ_RATE_LIMIT_USER = 120;
export const ASSISTANT_READ_RATE_LIMIT_ORG = 300;

export interface AssistantRateLimitConfig {
  windowSec: number;
  chatUserMax: number;
  chatOrgMax: number;
  readUserMax: number;
  readOrgMax: number;
}

export const DEFAULT_ASSISTANT_RATE_LIMIT_CONFIG: AssistantRateLimitConfig = {
  windowSec: ASSISTANT_RATE_LIMIT_WINDOW_SEC,
  chatUserMax: ASSISTANT_CHAT_RATE_LIMIT_USER,
  chatOrgMax: ASSISTANT_CHAT_RATE_LIMIT_ORG,
  readUserMax: ASSISTANT_READ_RATE_LIMIT_USER,
  readOrgMax: ASSISTANT_READ_RATE_LIMIT_ORG,
};

function envPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function readAssistantRateLimitConfig(
  env: NodeJS.ProcessEnv = process.env,
): AssistantRateLimitConfig {
  return {
    windowSec: envPositiveInt(
      env,
      "ASSISTANT_RATE_LIMIT_WINDOW_SEC",
      ASSISTANT_RATE_LIMIT_WINDOW_SEC,
    ),
    chatUserMax: envPositiveInt(
      env,
      "ASSISTANT_CHAT_RATE_LIMIT_USER",
      ASSISTANT_CHAT_RATE_LIMIT_USER,
    ),
    chatOrgMax: envPositiveInt(
      env,
      "ASSISTANT_CHAT_RATE_LIMIT_ORG",
      ASSISTANT_CHAT_RATE_LIMIT_ORG,
    ),
    readUserMax: envPositiveInt(
      env,
      "ASSISTANT_READ_RATE_LIMIT_USER",
      ASSISTANT_READ_RATE_LIMIT_USER,
    ),
    readOrgMax: envPositiveInt(
      env,
      "ASSISTANT_READ_RATE_LIMIT_ORG",
      ASSISTANT_READ_RATE_LIMIT_ORG,
    ),
  };
}

export type AssistantRateLimitScope = "user" | "organization";

export interface AssistantRateLimitDecision {
  allowed: boolean;
  scope: AssistantRateLimitScope;
  limit: number;
  windowSec: number;
  retryAfterSec: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

/**
 * Fixed-window in-process limiter. Each request is checked against BOTH a
 * per-user bucket and a per-organization bucket; neither is incremented if
 * the other is already exhausted.
 *
 * NOTE: this is per-instance only (no Redis is wired in this backend).
 * The organization daily message limit (assistantDailyUsage in Postgres)
 * is the distributed, concurrency-safe limit.
 */
export class InMemoryAssistantRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();
  private readonly maxBuckets: number;

  constructor(
    private readonly config: AssistantRateLimitConfig,
    private readonly now: () => number = () => Date.now(),
    maxBuckets = 20_000,
  ) {
    this.maxBuckets = maxBuckets;
  }

  private prune(currentMs: number): void {
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= currentMs) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxBuckets) {
      const first = this.buckets.keys().next();
      if (first.done) break;
      this.buckets.delete(first.value);
    }
  }

  consume(
    kind: "chat" | "read",
    organizationId: string,
    userId: string,
  ): AssistantRateLimitDecision {
    const currentMs = this.now();
    const windowMs = this.config.windowSec * 1000;
    const userMax =
      kind === "chat" ? this.config.chatUserMax : this.config.readUserMax;
    const orgMax =
      kind === "chat" ? this.config.chatOrgMax : this.config.readOrgMax;

    if (this.buckets.size > this.maxBuckets) this.prune(currentMs);

    const rules: Array<{
      key: string;
      scope: AssistantRateLimitScope;
      max: number;
    }> = [
      { key: `${kind}:user:${organizationId}:${userId}`, scope: "user", max: userMax },
      { key: `${kind}:org:${organizationId}`, scope: "organization", max: orgMax },
    ];

    // Check both buckets first (do not consume if either is exhausted).
    for (const rule of rules) {
      const bucket = this.buckets.get(rule.key);
      if (!bucket || bucket.resetAt <= currentMs) continue;
      if (bucket.count >= rule.max) {
        return {
          allowed: false,
          scope: rule.scope,
          limit: rule.max,
          windowSec: this.config.windowSec,
          retryAfterSec: Math.max(
            1,
            Math.ceil((bucket.resetAt - currentMs) / 1000),
          ),
        };
      }
    }

    for (const rule of rules) {
      const bucket = this.buckets.get(rule.key);
      if (!bucket || bucket.resetAt <= currentMs) {
        this.buckets.set(rule.key, {
          count: 1,
          resetAt: currentMs + windowMs,
        });
      } else {
        bucket.count += 1;
      }
    }

    return {
      allowed: true,
      scope: "user",
      limit: userMax,
      windowSec: this.config.windowSec,
      retryAfterSec: 0,
    };
  }

  reset(): void {
    this.buckets.clear();
  }

  size(): number {
    return this.buckets.size;
  }
}

// ==================================================================
// 2) Helpers (same conventions as reports.routes.ts)
// ==================================================================

function actorFromRequest(request: FastifyRequest): AssistantActor {
  const user = request.user;
  const permissions = request.userPermissionSet
    ? [...request.userPermissionSet]
    : Array.isArray(user?.permissions)
      ? [...user.permissions]
      : [];
  return {
    userId: user?.id ?? "",
    role: user?.role ?? "",
    permissions,
  };
}

function formatZodIssues(error: ZodError) {
  return error.issues.map((issue) => ({
    field: issue.path.map(String).join(".") || "(body)",
    message: issue.message,
  }));
}

function sendValidationError(
  reply: FastifyReply,
  message: string,
  error: ZodError,
) {
  return reply.status(400).send({
    success: false,
    code: "VALIDATION_ERROR",
    message,
    errors: formatZodIssues(error),
  });
}

function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
) {
  if (error instanceof AssistantServiceError) {
    if (error.statusCode === 429) {
      const retry =
        error.retryAfterSec ??
        (error.details as { retryAfterSec?: number } | undefined)
          ?.retryAfterSec;
      if (retry) reply.header("Retry-After", String(retry));
    }

    return reply.status(error.statusCode).send({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details !== undefined && { details: error.details }),
    });
  }

  request.log.error({ err: error }, "Assistant route error");

  return reply.status(500).send({
    success: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
}

// ==================================================================
// 3) SSE helpers
// ==================================================================

const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

function formatSseFrame(event: AssistantStreamEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

// ==================================================================
// 4) Routes
// ==================================================================

export interface AssistantRoutesOptions {
  /** Optional injected service (tests); defaults to a real AssistantService. */
  service?: AssistantService;
  /** Optional rate limit overrides (tests / env tuning). */
  rateLimit?: Partial<AssistantRateLimitConfig>;
  /** Optional clock for deterministic rate limit tests. */
  now?: () => number;
}

export async function assistantRoutes(
  fastify: FastifyInstance,
  opts: AssistantRoutesOptions = {},
) {
  const service = opts.service ?? new AssistantService(fastify);
  const rateLimitConfig: AssistantRateLimitConfig = {
    ...readAssistantRateLimitConfig(process.env),
    ...opts.rateLimit,
  };
  const limiter = new InMemoryAssistantRateLimiter(rateLimitConfig, opts.now);

  const requireUse = [
    fastify.authenticate,
    fastify.requirePermission("assistant:use"),
  ];

  const rateLimit =
    (kind: "chat" | "read") =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!user) return;
      const decision = limiter.consume(kind, user.organizationId, user.id);
      if (!decision.allowed) {
        reply.header("Retry-After", String(decision.retryAfterSec));
        return reply.status(429).send({
          success: false,
          code: "ASSISTANT_RATE_LIMITED",
          message:
            "تم تجاوز الحد المسموح لطلبات المساعد. حاول مرة أخرى بعد قليل.",
          details: {
            scope: decision.scope,
            limit: decision.limit,
            windowSec: decision.windowSec,
            retryAfterSec: decision.retryAfterSec,
          },
        });
      }
    };

  const chatGuards = {
    preHandler: [...requireUse, rateLimit("chat")],
  };
  const readGuards = {
    preHandler: [...requireUse, rateLimit("read")],
  };

  // ================================================================
  // POST /assistant/chat  (SSE streaming)
  // Body: { message, page, serverId?, reportId?, conversationId?, language? }
  // ================================================================
  fastify.post("/chat", chatGuards, async (request, reply) => {
    const parsed = assistantChatRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendValidationError(
        reply,
        "بيانات طلب المساعد غير صالحة",
        parsed.error,
      );
    }

    const organizationId = request.user.organizationId;
    const actor = actorFromRequest(request);

    // Authorization + daily limit + monthly AI budget reservation +
    // conversation + authorized page context + limited history ALL complete
    // here, BEFORE any Gemini request or SSE headers are written.
    let prepared: PreparedAssistantChat;
    try {
      prepared = await service.prepareChat(
        organizationId,
        parsed.data,
        actor,
      );
    } catch (error) {
      return handleRouteError(request, reply, error);
    }

    // From this point the response is a raw SSE stream.
    const controller = new AbortController();
    let finished = false;

    const onClose = () => {
      if (finished) return;
      if (reply.raw.writableEnded) return;
      // Client disconnected before the stream finished.
      controller.abort();
    };

    if (request.raw?.on) request.raw.on("close", onClose);
    if (reply.raw?.on) reply.raw.on("close", onClose);

    try {
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        controller.abort();
        await service.runPreparedChat(prepared, {
          signal: controller.signal,
          emit: () => {
            throw new Error("SSE connection closed");
          },
        });
        return reply;
      }

      reply.hijack();
      reply.raw.writeHead(200, SSE_HEADERS);
      if (typeof reply.raw.flushHeaders === "function") {
        reply.raw.flushHeaders();
      }

      const emit = async (event: AssistantStreamEvent) => {
        if (
          controller.signal.aborted ||
          reply.raw.destroyed ||
          reply.raw.writableEnded
        ) {
          throw new Error("SSE connection closed");
        }
        reply.raw.write(formatSseFrame(event));
      };

      try {
        await service.runPreparedChat(prepared, {
          signal: controller.signal,
          emit,
        });
      } catch (error) {
        // runPreparedChat maps provider errors itself; this is a last-resort
        // guard so the stream never hangs and no internal detail leaks.
        request.log.error({ err: error }, "Assistant SSE stream failed");
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          try {
            reply.raw.write(
              formatSseFrame({
                event: "error",
                data: {
                  code: "INTERNAL_ERROR",
                  message: "Internal server error",
                },
              }),
            );
          } catch {
            // connection already gone
          }
        }
      }
    } finally {
      finished = true;
      if (request.raw?.off) request.raw.off("close", onClose);
      if (reply.raw?.off) reply.raw.off("close", onClose);
      if (!reply.raw.writableEnded && !reply.raw.destroyed) {
        try {
          reply.raw.end();
        } catch {
          // connection already gone
        }
      }
    }

    return reply;
  });

  // ================================================================
  // GET /assistant/conversations
  // Query: page?, limit?
  // ================================================================
  fastify.get("/conversations", readGuards, async (request, reply) => {
    const parsed = listConversationsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendValidationError(
        reply,
        "معلمات الاستعلام غير صالحة",
        parsed.error,
      );
    }

    try {
      const result = await service.listConversations(
        request.user.organizationId,
        actorFromRequest(request),
        parsed.data,
      );

      return reply.status(200).send({
        success: true,
        data: result.conversations,
        pagination: result.pagination,
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // GET /assistant/conversations/:conversationId
  // Query: page?, limit?
  // ================================================================
  fastify.get(
    "/conversations/:conversationId",
    readGuards,
    async (request, reply) => {
      const params = conversationIdParamsSchema.safeParse(request.params);
      if (!params.success) {
        return sendValidationError(
          reply,
          "معرف المحادثة غير صالح",
          params.error,
        );
      }
      const query = listMessagesQuerySchema.safeParse(request.query);
      if (!query.success) {
        return sendValidationError(
          reply,
          "معلمات الاستعلام غير صالحة",
          query.error,
        );
      }

      try {
        const detail = await service.getConversation(
          request.user.organizationId,
          params.data.conversationId,
          actorFromRequest(request),
          query.data,
        );

        return reply.status(200).send({
          success: true,
          data: detail,
        });
      } catch (error) {
        return handleRouteError(request, reply, error);
      }
    },
  );

  // ================================================================
  // DELETE /assistant/conversations/:conversationId
  // ================================================================
  fastify.delete(
    "/conversations/:conversationId",
    readGuards,
    async (request, reply) => {
      const params = conversationIdParamsSchema.safeParse(request.params);
      if (!params.success) {
        return sendValidationError(
          reply,
          "معرف المحادثة غير صالح",
          params.error,
        );
      }

      try {
        const result = await service.deleteConversation(
          request.user.organizationId,
          params.data.conversationId,
          actorFromRequest(request),
        );

        return reply.status(200).send({
          success: true,
          message: "تم حذف المحادثة",
          data: result,
        });
      } catch (error) {
        return handleRouteError(request, reply, error);
      }
    },
  );

  // ================================================================
  // POST /assistant/messages/:messageId/feedback
  // Body: { feedback: "helpful" | "not_helpful" }
  // ================================================================
  fastify.post(
    "/messages/:messageId/feedback",
    readGuards,
    async (request, reply) => {
      const params = messageIdParamsSchema.safeParse(request.params);
      if (!params.success) {
        return sendValidationError(
          reply,
          "معرف الرسالة غير صالح",
          params.error,
        );
      }
      const body = messageFeedbackSchema.safeParse(request.body);
      if (!body.success) {
        return sendValidationError(
          reply,
          "قيمة التقييم غير صالحة",
          body.error,
        );
      }

      try {
        const result = await service.submitFeedback(
          request.user.organizationId,
          params.data.messageId,
          actorFromRequest(request),
          body.data,
        );

        return reply.status(200).send({
          success: true,
          data: result,
        });
      } catch (error) {
        return handleRouteError(request, reply, error);
      }
    },
  );

  return limiter;
}

export default assistantRoutes;
