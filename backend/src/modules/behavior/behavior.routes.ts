// backend/src/modules/behavior/behavior.routes.ts
// ==================================================================
// Zero Plus - Behavior Dashboard Routes (JWT + Permissions)
// ------------------------------------------------------------------
// prefix: /behavior  (registered in app.ts)
//
//   GET  /behavior/servers/:serverId/snippet             (behavior:snippet)
//   GET  /behavior/servers/:serverId/verification        (behavior:view)
//   POST /behavior/servers/:serverId/rotate-tracking-id  (behavior:manage)
//   GET  /behavior/servers/:serverId/summary             (behavior:view)
//   GET  /behavior/servers/:serverId/pages               (behavior:view)
//   GET  /behavior/servers/:serverId/flows               (behavior:view)
//   GET  /behavior/servers/:serverId/clicks              (behavior:view)
//   GET  /behavior/servers/:serverId/trend               (behavior:view)
//
// Security:
//   - organizationId comes strictly from authenticated JWT user context.
//   - Server ownership is enforced by BehaviorService (returns 404 for
//     nonexistent or cross-organization servers to prevent enumeration).
//   - Empty JSON body on POST rotate-tracking-id is converted to {}
//     matching agents.routes.ts so Fastify does not reject empty POSTs.
// ==================================================================

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from "fastify";

import {
  behaviorAnalyticsQuerySchema,
  behaviorServerParamsSchema,
} from "./behavior.schema.js";
import { BehaviorService, BehaviorServiceError } from "./behavior.service.js";

const ERROR_MAP: Record<
  string,
  { status: number; code: string; message: string; messageAr: string }
> = {
  SERVER_NOT_FOUND: {
    status: 404,
    code: "SERVER_NOT_FOUND",
    message: "Server not found in your organization",
    messageAr: "السيرفر غير موجود في منظمتك",
  },
  USER_NOT_FOUND: {
    status: 404,
    code: "USER_NOT_FOUND",
    message: "User not found or inactive",
    messageAr: "المستخدم غير موجود أو غير نشط",
  },
  ORGANIZATION_INACTIVE: {
    status: 403,
    code: "ORGANIZATION_INACTIVE",
    message: "Organization is inactive",
    messageAr: "المنظمة غير نشطة",
  },
  BEHAVIOR_TRACKING_DISABLED: {
    status: 403,
    code: "BEHAVIOR_TRACKING_DISABLED",
    message: "Behavior tracking is disabled by organization policy",
    messageAr: "تتبع السلوك معطّل في سياسة المنظمة",
  },
  TRACKER_SCRIPT_URL_NOT_CONFIGURED: {
    status: 503,
    code: "TRACKER_SCRIPT_URL_NOT_CONFIGURED",
    message: "Behavior tracker script URL is not configured",
    messageAr: "رابط سكربت تتبع السلوك غير مضبوط في الإعدادات",
  },
  INVALID_TRACKER_SCRIPT_URL: {
    status: 500,
    code: "INVALID_TRACKER_SCRIPT_URL",
    message: "Configured behavior tracker script URL is invalid",
    messageAr: "رابط سكربت تتبع السلوك المضبوط غير صالح",
  },
  TRACKING_ID_NOT_AVAILABLE: {
    status: 409,
    code: "TRACKING_ID_NOT_AVAILABLE",
    message: "Server does not have a tracking ID yet",
    messageAr: "الخادم لا يملك معرف تتبع بعد",
  },
  INVALID_DAY: {
    status: 400,
    code: "INVALID_DAY",
    message: "Invalid calendar day",
    messageAr: "تاريخ اليوم غير صالح",
  },
  INVALID_DATE_RANGE: {
    status: 400,
    code: "INVALID_DATE_RANGE",
    message: "Invalid date range",
    messageAr: "نطاق التاريخ غير صالح",
  },
  DATE_RANGE_TOO_LARGE: {
    status: 400,
    code: "DATE_RANGE_TOO_LARGE",
    message: "Requested date range exceeds maximum allowed days",
    messageAr: "نطاق التاريخ المطلوب يتجاوز الحد الأقصى المسموح به",
  },
  TRACKING_ID_ROTATION_FAILED: {
    status: 500,
    code: "TRACKING_ID_ROTATION_FAILED",
    message: "Failed to rotate tracking ID",
    messageAr: "تعذر تدوير معرف التتبع",
  },
};

function handleError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
) {
  if (error instanceof BehaviorServiceError) {
    const mapped = ERROR_MAP[error.code];
    if (mapped) {
      return reply.status(mapped.status).send({
        success: false,
        error: {
          code: mapped.code,
          message: mapped.message,
          messageAr: mapped.messageAr,
        },
      });
    }

    if (error.statusCode >= 400 && error.statusCode < 500) {
      return reply.status(error.statusCode).send({
        success: false,
        error: {
          code: error.code,
          message: error.message,
        },
      });
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  const mappedByMessage = ERROR_MAP[message];
  if (mappedByMessage) {
    return reply.status(mappedByMessage.status).send({
      success: false,
      error: {
        code: mappedByMessage.code,
        message: mappedByMessage.message,
        messageAr: mappedByMessage.messageAr,
      },
    });
  }

  if (
    error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name: string }).name === "ZodError"
  ) {
    const issues = (error as { issues?: unknown }).issues;
    request.log.warn({ issues }, "[behavior.routes] validation failed");

    return reply.status(400).send({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Validation failed",
        messageAr: "فشل التحقق من البيانات",
        details: issues,
      },
    });
  }

  request.log.error({ err: error }, "[behavior.routes] unhandled error");
  return reply.status(500).send({
    success: false,
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred",
      messageAr: "حدث خطأ غير متوقع",
    },
  });
}

function getOrganizationId(request: FastifyRequest): string {
  const orgId = request.user?.organizationId;
  if (!orgId || typeof orgId !== "string") {
    throw new Error("USER_NOT_FOUND");
  }
  return orgId;
}

function parseServerId(params: unknown): string {
  return behaviorServerParamsSchema.parse(params).serverId;
}

function parseAnalyticsQuery(query: unknown) {
  return behaviorAnalyticsQuerySchema.parse(query ?? {});
}

export const behaviorRoutes: FastifyPluginAsync = async (
  fastify: FastifyInstance,
) => {
  const service = new BehaviorService(fastify);

  // Match agents.routes.ts: allow POST with Content-Type: application/json
  // and an empty body (e.g. rotate-tracking-id) without FST_ERR_CTP_EMPTY_JSON_BODY.
  const defaultJsonParser = fastify.getDefaultJsonParser("error", "error");
  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request, body, done) => {
      const raw = typeof body === "string" ? body : String(body ?? "");
      if (raw.trim() === "") {
        done(null, {});
        return;
      }
      defaultJsonParser(request, raw, done);
    },
  );

  fastify.get(
    "/servers/:serverId/snippet",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:snippet"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const data = await service.getTrackingSnippet(orgId, serverId);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/verification",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const data = await service.getVerificationStatus(orgId, serverId);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.post(
    "/servers/:serverId/rotate-tracking-id",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:manage"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const data = await service.rotateTrackingId(orgId, serverId);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/summary",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const query = parseAnalyticsQuery(request.query);
        const data = await service.getSummary(orgId, serverId, query);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/pages",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const query = parseAnalyticsQuery(request.query);
        const [popularPages, longestDwellPages, exitPages] = await Promise.all([
          service.getPopularPages(orgId, serverId, query),
          service.getLongestDwellPages(orgId, serverId, query),
          service.getExitPages(orgId, serverId, query),
        ]);
        return reply.status(200).send({
          success: true,
          data: {
            popularPages,
            longestDwellPages,
            exitPages,
          },
        });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/flows",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const query = parseAnalyticsQuery(request.query);
        const data = await service.getNavigationPaths(orgId, serverId, query);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/clicks",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const query = parseAnalyticsQuery(request.query);
        const data = await service.getTopClickedElements(
          orgId,
          serverId,
          query,
        );
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );

  fastify.get(
    "/servers/:serverId/trend",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request, reply) => {
      try {
        const orgId = getOrganizationId(request);
        const serverId = parseServerId(request.params);
        const query = parseAnalyticsQuery(request.query);
        const data = await service.getDailyTrend(orgId, serverId, query);
        return reply.status(200).send({ success: true, data });
      } catch (error) {
        return handleError(request, reply, error);
      }
    },
  );
};

export default behaviorRoutes;
