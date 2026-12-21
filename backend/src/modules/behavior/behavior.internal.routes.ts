// backend/src/modules/behavior/behavior.internal.routes.ts
// ==================================================================
// Zero Plus - Behavior Internal Routes (Gateway -> Backend)
// ------------------------------------------------------------------
// prefix: /internal/gateway/behavior  (registered in app.ts)
//
//   POST /internal/gateway/behavior
//   POST /internal/gateway/behavior/batch
//
// Authentication: X-Gateway-Key (fastify.authenticateGateway)
// Validation:     behaviorIngestBatchSchema (strict)
// Invalid batch:  logged safely (no raw payload / labels / keys) and
//                 acknowledged as ignored so the Gateway stops retrying
//                 permanently invalid payloads.
// Transient DB/infra errors: returned as 5xx so the Gateway can retry.
// ==================================================================

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { behaviorIngestBatchSchema } from "./behavior.schema.js";
import { BehaviorService, BehaviorServiceError } from "./behavior.service.js";

/** Explicit 1 MiB body-size limit for internal behavior batches */
export const BEHAVIOR_INTERNAL_MAX_BODY_BYTES = 1024 * 1024;

export async function behaviorInternalRoutes(fastify: FastifyInstance) {
  const service = new BehaviorService(fastify);

  fastify.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });

  const handleIngest = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = behaviorIngestBatchSchema.safeParse(request.body);

    if (!parsed.success) {
      const issuePaths = Array.from(
        new Set(
          parsed.error.issues
            .slice(0, 10)
            .map((issue) => issue.path.map(String).join(".") || "(body)"),
        ),
      );

      request.log.warn(
        {
          reason: "INVALID_BEHAVIOR_BATCH",
          issueCount: parsed.error.issues.length,
          issuePaths,
          requestId: request.id,
        },
        "Ignored invalid behavior batch from gateway",
      );

      return reply.status(200).send({
        success: true,
        accepted: false,
        ignored: true,
        reason: "INVALID_BEHAVIOR_BATCH",
      });
    }

    try {
      const result = await service.ingestBatch(parsed.data);

      return reply.status(200).send({
        success: true,
        accepted: result.accepted,
        ignored: false,
        duplicate: result.duplicate,
        data: {
          serverId: result.serverId,
          day: result.day,
          lastSeenUpdated: result.lastSeenUpdated,
        },
      });
    } catch (error) {
      if (error instanceof BehaviorServiceError) {
        return reply.status(error.statusCode).send({
          success: false,
          code: error.code,
          message: error.message,
        });
      }

      request.log.error(
        { err: error, requestId: request.id },
        "Behavior internal ingest error",
      );

      return reply.status(500).send({
        success: false,
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      });
    }
  };

  const routeOptions = {
    preHandler: [fastify.authenticateGateway],
    bodyLimit: BEHAVIOR_INTERNAL_MAX_BODY_BYTES,
  };

  fastify.post("/", routeOptions, handleIngest);
  fastify.post("/batch", routeOptions, handleIngest);
}

export default behaviorInternalRoutes;
