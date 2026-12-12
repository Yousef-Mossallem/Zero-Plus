// backend/src/modules/dashboard/dashboard.routes.ts
// ==================================================================
// Zero Plus - Dashboard Routes (Dashboard / JWT)
// ------------------------------------------------------------------
// prefix: /dashboard  (متسجل في app.ts — لا يمكن التحقق منه من داخل الموديول)
//
//   GET   /overview      ?range=24h&serverId=
//   GET   /summary       ?range=&serverId=&topBy=
//   GET   /timeline      ?range=24h&serverId=
//   GET   /top           ?by=path&range=24h&limit=10&serverId=
//   GET   /servers
//   GET   /threat-map    ?range=24h&serverId=
//   GET   /config
//   PATCH /config        (OWNER | ADMIN)
//   DELETE /config       (OWNER | ADMIN) — reset للافتراضي
//
// قواعد:
//   1) التحليلات قراءة فقط؛ الاستثناء الوحيد هو إعدادات اللوحة
//   2) organizationId من JWT فقط
//   3) قراءة الداشبورد: OWNER | ADMIN | ANALYST  (مش VIEWER)
//   4) كتابة الإعدادات: OWNER | ADMIN
// ==================================================================

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ZodError } from 'zod'

import {
  DashboardService,
  DashboardServiceError,
} from './dashboard.service.js'
import {
  dashboardConfigUpdateSchema,
  overviewQuerySchema,
  summaryQuerySchema,
  timelineQuerySchema,
  topQuerySchema,
  threatMapQuerySchema,
} from './dashboard.schema.js'

const DASHBOARD_ROLES: string[] = ['OWNER', 'ADMIN', 'ANALYST']
const DASHBOARD_CONFIG_ROLES: string[] = ['OWNER', 'ADMIN']

// ==================================================================
// Helpers
// ==================================================================

function formatZodIssues(error: ZodError, fallbackField = '(query)') {
  return error.issues.map((issue) => ({
    field: issue.path.map(String).join('.') || fallbackField,
    message: issue.message,
  }))
}

function sendValidationError(
  reply: FastifyReply,
  message: string,
  error: ZodError,
  fallbackField = '(query)',
) {
  return reply.status(400).send({
    success: false,
    code: 'VALIDATION_ERROR',
    message,
    errors: formatZodIssues(error, fallbackField),
  })
}

function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
) {
  if (error instanceof DashboardServiceError) {
    return reply.status(error.statusCode).send({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details !== undefined && { details: error.details }),
    })
  }

  request.log.error({ err: error }, 'Dashboard route error')

  return reply.status(500).send({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  })
}

// ==================================================================
// Routes
// ==================================================================

export async function dashboardRoutes(fastify: FastifyInstance) {
  const service = new DashboardService(fastify)

  const access = {
    preHandler: [
      fastify.authenticate,
      fastify.requireRole(DASHBOARD_ROLES),
    ],
  }

  const configAccess = {
    preHandler: [
      fastify.authenticate,
      fastify.requireRole(DASHBOARD_CONFIG_ROLES),
    ],
  }

  // ================================================================
  // GET /dashboard/overview
  // ================================================================
  fastify.get('/overview', access, async (request, reply) => {
    const parsed = overviewQuerySchema.safeParse(request.query)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'معلمات الاستعلام غير صالحة',
        parsed.error,
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.getOverview(
        organizationId,
        parsed.data.range,
        parsed.data.serverId,
      )

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/summary
  // ================================================================
  fastify.get('/summary', access, async (request, reply) => {
    const parsed = summaryQuerySchema.safeParse(request.query)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'معلمات الاستعلام غير صالحة',
        parsed.error,
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.getSummary(organizationId, parsed.data)

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/timeline
  // ================================================================
  fastify.get('/timeline', access, async (request, reply) => {
    const parsed = timelineQuerySchema.safeParse(request.query)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'معلمات الاستعلام غير صالحة',
        parsed.error,
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.getTimeline(
        organizationId,
        parsed.data.range,
        parsed.data.serverId,
      )

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/top
  // ================================================================
  fastify.get('/top', access, async (request, reply) => {
    const parsed = topQuerySchema.safeParse(request.query)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'معلمات الاستعلام غير صالحة',
        parsed.error,
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.getTop(
        organizationId,
        parsed.data.by,
        parsed.data.range,
        parsed.data.limit,
        parsed.data.serverId,
      )

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/servers
  // ================================================================
  fastify.get('/servers', access, async (request, reply) => {
    try {
      const { organizationId } = request.user
      const data = await service.getServersSummary(organizationId)

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/threat-map
  // ================================================================
  fastify.get('/threat-map', access, async (request, reply) => {
    const parsed = threatMapQuerySchema.safeParse(request.query)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'معلمات الاستعلام غير صالحة',
        parsed.error,
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.getThreatMap(
        organizationId,
        parsed.data.range,
        parsed.data.serverId,
      )

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // GET /dashboard/config
  // ================================================================
  fastify.get('/config', access, async (request, reply) => {
    try {
      const { organizationId } = request.user
      const data = await service.getConfig(organizationId)

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // PATCH /dashboard/config
  // ================================================================
  fastify.patch('/config', configAccess, async (request, reply) => {
    const parsed = dashboardConfigUpdateSchema.safeParse(request.body)

    if (!parsed.success) {
      return sendValidationError(
        reply,
        'بيانات الإعدادات غير صالحة',
        parsed.error,
        '(body)',
      )
    }

    try {
      const { organizationId } = request.user
      const data = await service.updateConfig(organizationId, parsed.data)

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })

  // ================================================================
  // DELETE /dashboard/config — reset
  // ================================================================
  fastify.delete('/config', configAccess, async (request, reply) => {
    try {
      const { organizationId } = request.user
      const data = await service.resetConfig(organizationId)

      return reply.status(200).send({ success: true, data })
    } catch (error) {
      return handleRouteError(request, reply, error)
    }
  })
}

export default dashboardRoutes