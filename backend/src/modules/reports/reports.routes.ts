// backend/src/modules/reports/reports.routes.ts
// ==================================================================
// Zero Plus - Reports Routes (Dashboard / JWT)
// ------------------------------------------------------------------
// prefix: /reports  (متسجل في app.ts)
//
//   POST   /                 إنشاء تقرير → 201 (PENDING + توليد بالخلفية)   [reports:create]
//   GET    /                 قائمة + فلاتر + pagination                    [reports:view]
//   GET    /:id              تفاصيل تقرير (content كامل)                   [reports:view]
//   DELETE /:id              حذف                              (OWNER, ADMIN) [reports:delete]
//   POST   /chat             محادثة Gemini (عامة أو مرتبطة بتقرير)          [reports:view]
//
// قواعد:
//   1) organizationId من JWT فقط
//   2) الصلاحيات من الطلب المصادَق (requirePermission + فحص داخل الخدمة)
//   3) الحذف للـ OWNER/ADMIN فقط + reports:delete
//   4) طلب includeBehavior يتطلب behavior:view (يُفحص في الخدمة)
//   5) chat مع reportId يتحقق من ملكية التقرير للمؤسسة وجاهزيته
// ==================================================================

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodError } from "zod";

import {
  ReportServiceError,
  ReportsService,
  type ReportActor,
} from "./reports.service.js";
import {
  chatSchema,
  createReportSchema,
  listReportsQuerySchema,
  reportIdParamsSchema,
} from "./reports.schema.js";

const REPORT_MANAGE_ROLES: string[] = ["OWNER", "ADMIN"];

// ==================================================================
// Helpers
// ==================================================================

/**
 * Builds the server-side actor snapshot from the authenticated request.
 * Never reads organizationId or permissions from the request body.
 */
function actorFromRequest(request: FastifyRequest): ReportActor {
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
  if (error instanceof ReportServiceError) {
    if (error.statusCode === 429) {
      const retry = (error.details as { retryAfterSec?: number } | undefined)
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

  request.log.error({ err: error }, "Reports route error");

  return reply.status(500).send({
    success: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
}

// ==================================================================
// Routes
// ==================================================================

export interface ReportRoutesOptions {
  /** Optional injected service (tests); defaults to a real ReportsService. */
  service?: ReportsService;
}

export async function reportRoutes(
  fastify: FastifyInstance,
  opts: ReportRoutesOptions = {},
) {
  const service = opts.service ?? new ReportsService(fastify);

  const canView = {
    preHandler: [
      fastify.authenticate,
      fastify.requirePermission("reports:view"),
    ],
  };

  const canCreate = {
    preHandler: [
      fastify.authenticate,
      fastify.requirePermission("reports:create"),
    ],
  };

  const manage = {
    preHandler: [
      fastify.authenticate,
      fastify.requireRole(REPORT_MANAGE_ROLES),
      fastify.requirePermission("reports:delete"),
    ],
  };

  // ================================================================
  // POST /reports
  // Body: { type, periodStart, periodEnd, serverId?, title?, securityEventId?,
  //         language?, includeBehavior? }
  // ================================================================
  fastify.post("/", canCreate, async (request, reply) => {
    const parsed = createReportSchema.safeParse(request.body);

    if (!parsed.success) {
      return sendValidationError(
        reply,
        "بيانات التقرير غير صالحة",
        parsed.error,
      );
    }

    try {
      const { organizationId } = request.user;
      const report = await service.createReport(
        organizationId,
        parsed.data,
        actorFromRequest(request),
      );

      return reply.status(201).send({
        success: true,
        message: "تم إنشاء التقرير وهو قيد التوليد. ستصلك نتيجة عند الانتهاء.",
        data: {
          id: report.id,
          title: report.title,
          type: report.type,
          status: report.status,
          source: report.source,
          periodStart: report.periodStart,
          periodEnd: report.periodEnd,
          serverId: report.serverId,
          createdAt: report.createdAt,
        },
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // GET /reports
  // ================================================================
  fastify.get("/", canView, async (request, reply) => {
    const parsed = listReportsQuerySchema.safeParse(request.query);

    if (!parsed.success) {
      return sendValidationError(
        reply,
        "معلمات الاستعلام غير صالحة",
        parsed.error,
      );
    }

    try {
      const { organizationId } = request.user;
      const result = await service.getReports(organizationId, parsed.data);

      return reply.status(200).send({
        success: true,
        data: result.reports,
        pagination: result.pagination,
        summary: result.summary,
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // POST /reports/chat
  // مهم: قبل /:id عشان "chat" متتتفسرش كـ id
  // Body: { message, messages?, includeContext?, serverId?, reportId? }
  // ================================================================
  fastify.post("/chat", canView, async (request, reply) => {
    const parsed = chatSchema.safeParse(request.body);

    if (!parsed.success) {
      return sendValidationError(
        reply,
        "بيانات المحادثة غير صالحة",
        parsed.error,
      );
    }

    try {
      const { organizationId } = request.user;
      const result = await service.chat(
        organizationId,
        parsed.data,
        actorFromRequest(request),
      );

      return reply.status(200).send({
        success: true,
        data: {
          reply: result.reply,
          model: result.model,
          tokensUsed: result.tokensUsed,
        },
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // GET /reports/:id
  // ================================================================
  fastify.get("/:id", canView, async (request, reply) => {
    const params = reportIdParamsSchema.safeParse(request.params);

    if (!params.success) {
      return sendValidationError(reply, "معرف التقرير غير صالح", params.error);
    }

    try {
      const { organizationId } = request.user;
      const report = await service.getReportById(
        organizationId,
        params.data.id,
      );

      return reply.status(200).send({
        success: true,
        data: report,
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // DELETE /reports/:id  (OWNER, ADMIN)
  // ================================================================
  fastify.delete("/:id", manage, async (request, reply) => {
    const params = reportIdParamsSchema.safeParse(request.params);

    if (!params.success) {
      return sendValidationError(reply, "معرف التقرير غير صالح", params.error);
    }

    try {
      const { organizationId } = request.user;
      const result = await service.deleteReport(organizationId, params.data.id);

      return reply.status(200).send({
        success: true,
        message: "تم حذف التقرير",
        data: result,
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });
}

export default reportRoutes;
