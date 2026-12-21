// backend/src/modules/agents/agents.gateway.ts
// ==================================================================
// Zero Plus - Agents Gateway Routes (X-Gateway-Key)
// ------------------------------------------------------------------
// prefix: /internal/gateway
//
//   GET  /peers        استرجاع الـ peers النشطين لإعادة بناء WireGuard
//   POST /peer-status  استقبال تقارير حالة الـ peer من الـ Hub
// ==================================================================

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodError } from "zod";

import { hubPeerStatusBodySchema } from "./agents.schema.js";
import { AgentServiceError, reportHubPeerStatus } from "./agents.service.js";

function sendValidationError(
  reply: FastifyReply,
  message: string,
  error: ZodError,
) {
  return reply.status(400).send({
    success: false,
    code: "VALIDATION_ERROR",
    message,
    errors: error.issues.map((issue) => ({
      field: issue.path.map(String).join(".") || "(body)",
      message: issue.message,
    })),
  });
}

function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
) {
  if (error instanceof AgentServiceError) {
    return reply.status(error.statusCode).send({
      success: false,
      code: error.code,
      message: error.message,
    });
  }

  request.log.error({ err: error }, "Agents gateway route error");

  return reply.status(500).send({
    success: false,
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
}

export async function agentsGatewayRoutes(fastify: FastifyInstance) {
  const gateway = { preHandler: [fastify.authenticateGateway] };

  // الـ cache عند الـ Gateway نفسه، مش في HTTP
  fastify.addHook("onRequest", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
  });

  // ================================================================
  // GET /internal/gateway/peers
  // ================================================================
  fastify.get("/peers", gateway, async (request, reply) => {
    try {
      const peers = await fastify.prisma.server.findMany({
        where: {
          setupMode: "GUARD",
          tunnelPublicKey: { not: null },
          tunnelPeerIp: { not: null },
          agentTokenHash: { not: null },
          status: { not: "MAINTENANCE" },
          organization: { isActive: true },
        },
        select: {
          id: true,
          domain: true,
          tunnelPublicKey: true,
          tunnelPeerIp: true,
          tunnelRegisteredAt: true,
        },
        orderBy: { createdAt: "asc" },
      });

      return reply.status(200).send({
        success: true,
        data: {
          peers: peers.map((peer) => ({
            serverId: peer.id,
            domain: peer.domain,
            publicKey: peer.tunnelPublicKey as string,
            tunnelPeerIp: peer.tunnelPeerIp as string,
            registeredAt: peer.tunnelRegisteredAt
              ? peer.tunnelRegisteredAt.toISOString()
              : null,
          })),
          count: peers.length,
        },
      });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });

  // ================================================================
  // POST /internal/gateway/peer-status
  // ================================================================
  fastify.post("/peer-status", gateway, async (request, reply) => {
    const body = hubPeerStatusBodySchema.safeParse(request.body);

    if (!body.success) {
      return sendValidationError(
        reply,
        "تقرير حالة الـ peer غير صالح",
        body.error,
      );
    }

    try {
      const data = await reportHubPeerStatus(fastify, body.data);
      return reply.status(200).send({ success: true, data });
    } catch (error) {
      return handleRouteError(request, reply, error);
    }
  });
}

export default agentsGatewayRoutes;
