// backend/src/modules/organizations/organizations.routes.ts
// ==================================================================
// Zero Plus - Organizations Routes
// ==================================================================

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { OrganizationsService } from "./organizations.service.js";
import { updateOrganizationSchema } from "./organizations.schema.js";
import {
  requestOrganizationBehaviorTraining,
  setOrganizationBehaviorRollout,
  syncOrganizationBehaviorModelStatus,
} from "./organizations.ai.js";
import type { AIBehaviorRolloutMode } from "../../lib/ai.client.js";

const BEHAVIOR_ROLLOUT_MODES: readonly AIBehaviorRolloutMode[] = [
  "disabled",
  "shadow",
  "active",
];

function parseRolloutMode(body: unknown): AIBehaviorRolloutMode | null {
  const mode =
    body && typeof body === "object"
      ? (body as { mode?: unknown }).mode
      : undefined;
  if (typeof mode !== "string") return null;
  const normalized = mode.trim().toLowerCase();
  return BEHAVIOR_ROLLOUT_MODES.includes(normalized as AIBehaviorRolloutMode)
    ? (normalized as AIBehaviorRolloutMode)
    : null;
}

/**
 * حالة موديل السلوك المخزّنة في قاعدة البيانات — مصدر الحقيقة الوحيد محليًا.
 * rollout mode ما فيش له عمود: مصدره الوحيد هو الـ AI service.
 */
async function readPersistedBehaviorState(
  fastify: FastifyInstance,
  organizationId: string,
) {
  return fastify.prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      behaviorModelStatus: true,
      behaviorModelRequestedAt: true,
      behaviorModelReadyAt: true,
      behaviorModelLastError: true,
      behaviorModelAttempts: true,
    },
  });
}

export async function organizationRoutes(fastify: FastifyInstance) {
  const service = new OrganizationsService(fastify);

  // ================================================================
  // GET /organizations/me
  // جلب بيانات شركتي
  // ================================================================
  /**
   * محتاج:
   * - Header: Authorization: Bearer <token>
   * - التوكن لازم يكون فيه: organizationId
   *
   * بيرجع:
   * - بيانات الشركة + عدد المستخدمين والسيرفرات
   */
  fastify.get(
    "/me",
    {
      preHandler: [fastify.authenticate], // الحماية عن طريق التوكن
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { organizationId } = request.user;

        const organization = await service.getMyOrganization(organizationId);

        return reply.status(200).send({
          success: true,
          data: organization,
        });
      } catch (error: any) {
        if (error.message === "الشركة غير موجودة") {
          return reply.status(404).send({
            success: false,
            message: error.message,
          });
        }

        request.log.error(error);
        return reply.status(500).send({
          success: false,
          message: "Internal server error",
        });
      }
    },
  );

  // ================================================================
  // PATCH /organizations/me
  // تعديل اسم الشركة أو الـ slug
  // ================================================================
  /**
   * محتاج:
   * - Header: Authorization: Bearer <token>
   * - Body (JSON):
   *   {
   *     "name": "اسم جديد"        // اختياري
   *     "slug": "new-slug"        // اختياري
   *   }
   * - لازم تبعت واحد منهم على الأقل
   *
   * بيرجع:
   * - بيانات الشركة بعد التعديل
   */
  fastify.patch(
    "/me",
    {
      preHandler: [fastify.authenticate], // الحماية عن طريق التوكن
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const { organizationId } = request.user;
        const body = updateOrganizationSchema.parse(request.body);

        const updatedOrg = await service.updateOrganization(
          organizationId,
          body,
        );

        return reply.status(200).send({
          success: true,
          message: "تم تحديث البيانات بنجاح",
          data: updatedOrg,
        });
      } catch (error: any) {
        // خطأ من Zod
        if (error.name === "ZodError") {
          return reply.status(400).send({
            success: false,
            message: "Validation failed",
            errors: error.errors,
          });
        }

        // الـ slug مستخدم قبل كده
        if (error.message === "الـ slug مستخدم بالفعل") {
          return reply.status(409).send({
            success: false,
            message: error.message,
          });
        }

        request.log.error(error);
        return reply.status(500).send({
          success: false,
          message: "Internal server error",
        });
      }
    },
  );

  // ================================================================
  // GET /organizations/me/behavior-model
  // الحالة الحقيقية لموديل السلوك (المخزّنة + الحالة المباشرة من الـ AI)
  // ================================================================
  /**
   * organizationId من التوكن بس — ما فيش أي parameter من العميل، فما فيش
   * أي احتمال لاختراق عزل المنظمات.
   *
   * ما بيكشفش أي credential داخلي: الحالة والـ metadata بس.
   */
  fastify.get(
    "/me/behavior-model",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:view"),
      ],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { organizationId } = request.user;

      try {
        const persisted = await readPersistedBehaviorState(
          fastify,
          organizationId,
        );

        if (!persisted) {
          return reply.status(404).send({
            success: false,
            message: "الشركة غير موجودة",
          });
        }

        // اقرأ الحالة الحقيقية من الـ AI service واكتبها. لو الـ AI مش متاح،
        // الحالة المخزّنة بتفضل زي ما هي و syncError بيوضّح السبب.
        const sync = await syncOrganizationBehaviorModelStatus({
          organizationId,
          prisma: fastify.prisma,
          log: request.log,
          trigger: "organizations_me_behavior_model",
        });

        const ai = sync.ai;

        return reply.status(200).send({
          success: true,
          data: {
            status: sync.status ?? persisted.behaviorModelStatus,
            requestedAt: persisted.behaviorModelRequestedAt,
            readyAt: persisted.behaviorModelReadyAt,
            lastError: persisted.behaviorModelLastError,
            attempts: persisted.behaviorModelAttempts,
            syncError: sync.outcome === "unavailable" ? sync.error : null,
            ai: ai
              ? {
                  trainingStatus: ai.trainingStatus,
                  rolloutMode: ai.rolloutMode,
                  nSamples: ai.nSamples,
                  pendingSamples: ai.pendingSamples,
                  minSamples: ai.minSamples,
                  evaluated: ai.evaluated,
                  evaluationPassed: ai.evaluationPassed,
                  evaluationMetrics: ai.evaluationMetrics,
                  modelReady: ai.modelReady,
                  modelVersion: ai.modelVersion,
                  lastTrainedAt: ai.lastTrainedAt,
                  trainingError: ai.trainingError,
                }
              : null,
          },
        });
      } catch (error) {
        request.log.error(error);
        return reply.status(500).send({
          success: false,
          message: "Internal server error",
        });
      }
    },
  );

  // ================================================================
  // POST /organizations/me/behavior-model/train
  // طلب دورة تدريب واحدة — بس لو الـ AI service أكّد إن شروط العينات متحققة
  // ================================================================
  fastify.post(
    "/me/behavior-model/train",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:manage"),
      ],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { organizationId } = request.user;

      try {
        const result = await requestOrganizationBehaviorTraining({
          organizationId,
          prisma: fastify.prisma,
          log: request.log,
          trigger: "organizations_me_behavior_train",
        });

        if (result.outcome === "not_found") {
          return reply.status(404).send({
            success: false,
            message: "الشركة غير موجودة",
          });
        }

        if (result.outcome === "insufficient_samples") {
          return reply.status(409).send({
            success: false,
            error: {
              code: "INSUFFICIENT_QUALIFIED_SAMPLES",
              message:
                "Not enough qualified real behavior samples to start training",
              details: {
                pendingSamples: result.pendingSamples ?? 0,
                minSamples: result.minSamples ?? 0,
              },
            },
          });
        }

        if (result.outcome === "in_progress") {
          return reply.status(409).send({
            success: false,
            error: {
              code: "TRAINING_IN_PROGRESS",
              message: "Behavior model training is already running",
            },
          });
        }

        if (result.outcome === "unavailable") {
          return reply.status(503).send({
            success: false,
            error: {
              code: "AI_SERVICE_UNAVAILABLE",
              message: "AI service is temporarily unavailable",
            },
          });
        }

        if (result.outcome === "error") {
          return reply.status(500).send({
            success: false,
            message: "Internal server error",
          });
        }

        // القبول مش نجاح: الحالة هنا هي اللي الـ AI service بلّغ عنها فعلًا.
        return reply.status(202).send({
          success: true,
          data: {
            accepted: true,
            status: result.status ?? null,
            reason: result.reason ?? null,
          },
        });
      } catch (error) {
        request.log.error(error);
        return reply.status(500).send({
          success: false,
          message: "Internal server error",
        });
      }
    },
  );

  // ================================================================
  // POST /organizations/me/behavior-model/rollout
  // تغيير وضع التشغيل (disabled | shadow | active)
  // ================================================================
  fastify.post(
    "/me/behavior-model/rollout",
    {
      preHandler: [
        fastify.authenticate,
        fastify.requirePermission("behavior:manage"),
      ],
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { organizationId } = request.user;
      const mode = parseRolloutMode(request.body);

      if (!mode) {
        return reply.status(400).send({
          success: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "mode must be one of: disabled, shadow, active",
          },
        });
      }

      try {
        const result = await setOrganizationBehaviorRollout({
          organizationId,
          prisma: fastify.prisma,
          log: request.log,
          mode,
          trigger: "organizations_me_behavior_rollout",
        });

        if (result.outcome === "not_found") {
          return reply.status(404).send({
            success: false,
            message: "الشركة غير موجودة",
          });
        }

        if (result.outcome === "refused") {
          return reply.status(409).send({
            success: false,
            error: {
              code: "ROLLOUT_REFUSED",
              message: "Behavior model rollout change was refused",
              details: { reason: result.reason ?? null },
            },
          });
        }

        if (result.outcome === "unavailable") {
          return reply.status(503).send({
            success: false,
            error: {
              code: "AI_SERVICE_UNAVAILABLE",
              message: "AI service is temporarily unavailable",
            },
          });
        }

        if (result.outcome === "error") {
          return reply.status(500).send({
            success: false,
            message: "Internal server error",
          });
        }

        return reply.status(200).send({
          success: true,
          data: { rolloutMode: result.rolloutMode ?? mode },
        });
      } catch (error) {
        request.log.error(error);
        return reply.status(500).send({
          success: false,
          message: "Internal server error",
        });
      }
    },
  );
}
