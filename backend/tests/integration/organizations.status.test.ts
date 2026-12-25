import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

// ==================================================================
// Tests B6 & B7 — Organization API (GET /organizations/me) + Socket.IO
// Uses real Fastify app (buildApp), real PostgreSQL, real JWT auth,
// and real Socket.IO plugin/rooms.
// ==================================================================

process.env.NODE_ENV = "test";
process.env.AGENT_SWEEPER_ENABLED = "false";
process.env.BEHAVIOR_SWEEPER_ENABLED = "false";
process.env.AI_MODEL_SWEEPER_ENABLED = "false";

const { buildApp } = await import("../../src/app.js");
const { getAiModelSweeperHandle, startAiModelSweeper } =
  await import("../../src/modules/organizations/aiModel.sweeper.js");
import type { AiModelStatusEventPayload } from "../../src/modules/organizations/aiModel.sweeper.js";
const { SocketEvents } = await import("../../src/plugins/socket.plugin.js");
const { loadUserAuthState } = await import("../../src/lib/authState.js");
import type {
  AIProvisionResponse,
  AIProvisioningStatusResponse,
} from "../../src/lib/ai.client.js";

const RUN_ID = randomUUID().slice(0, 8);
const SLUG_PREFIX = `falvex-org-api-${RUN_ID}-`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

describe("Organization API & Socket.IO AI Status Propagation (B6 & B7)", () => {
  let app: FastifyInstance;

  after(async () => {
    if (app) {
      await app.prisma.organization.deleteMany({
        where: { slug: { startsWith: SLUG_PREFIX } },
      });
      await app.close();
    }
  });

  test("GET /organizations/me rejects unauthenticated requests, enforces org isolation, and reflects sweeper + Socket.IO updates", async () => {
    app = await buildApp();

    // Stop the disabled startup handle so we can run a controlled sweeper cycle on this app
    const initialHandle = getAiModelSweeperHandle(app);
    if (initialHandle) {
      await initialHandle.stop();
    }

    // 1. Unauthenticated request must be rejected
    const unauth = await app.inject({
      method: "GET",
      url: "/organizations/me",
    });
    assert.equal(unauth.statusCode, 401);

    // 2. Create two isolated organizations and users
    const orgA = await app.prisma.organization.create({
      data: {
        name: `Org A ${RUN_ID}`,
        slug: `${SLUG_PREFIX}a`,
        sizeProfile: "small",
        aiModelStatus: "PENDING",
        aiModelRequestedAt: new Date(),
        aiModelAttempts: 1,
      },
    });
    const orgB = await app.prisma.organization.create({
      data: {
        name: `Org B ${RUN_ID}`,
        slug: `${SLUG_PREFIX}b`,
        sizeProfile: "large",
        aiModelStatus: "FAILED",
        aiModelLastError: "orgB failure",
        aiModelAttempts: 3,
      },
    });

    const userA = await app.prisma.user.create({
      data: {
        email: `user-a-${RUN_ID}@example.test`,
        fullName: "User A",
        role: "OWNER",
        organizationId: orgA.id,
        isActive: true,
        tokenVersion: 0,
      },
    });
    const userB = await app.prisma.user.create({
      data: {
        email: `user-b-${RUN_ID}@example.test`,
        fullName: "User B",
        role: "OWNER",
        organizationId: orgB.id,
        isActive: true,
        tokenVersion: 0,
      },
    });

    const [stateA, stateB] = await Promise.all([
      loadUserAuthState(app, userA.id),
      loadUserAuthState(app, userB.id),
    ]);
    assert.ok(stateA && stateB);

    const tokenA = app.signAccessToken({
      id: userA.id,
      email: stateA.email,
      role: stateA.role,
      organizationId: stateA.organizationId,
      permissions: stateA.permissions,
      tokenVersion: stateA.tokenVersion,
    });
    const tokenB = app.signAccessToken({
      id: userB.id,
      email: stateB.email,
      role: stateB.role,
      organizationId: stateB.organizationId,
      permissions: stateB.permissions,
      tokenVersion: stateB.tokenVersion,
    });

    // 3. Before sweep: GET /organizations/me returns PENDING for orgA and FAILED for orgB
    const beforeA = await app.inject({
      method: "GET",
      url: "/organizations/me",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    assert.equal(beforeA.statusCode, 200);
    assert.equal(beforeA.json().data.id, orgA.id);
    assert.equal(beforeA.json().data.aiModelStatus, "PENDING");

    const beforeB = await app.inject({
      method: "GET",
      url: "/organizations/me",
      headers: { authorization: `Bearer ${tokenB}` },
    });
    assert.equal(beforeB.statusCode, 200);
    assert.equal(beforeB.json().data.id, orgB.id);
    assert.equal(beforeB.json().data.aiModelStatus, "FAILED");
    assert.equal(beforeB.json().data.aiModelLastError, "orgB failure");

    // 4. Spy on Socket.IO room emission & broadcastToOrg after DB update
    const broadcasts: Array<{
      orgId: string;
      event: string;
      payload: AiModelStatusEventPayload;
      dbStatusAtEmit: string;
    }> = [];
    const roomEmissions: Array<{
      rooms: string[];
      event: string;
      payload: unknown;
    }> = [];

    const originalBroadcast = app.broadcastToOrg.bind(app);
    app.broadcastToOrg = (organizationId, event, payload) => {
      // Read DB synchronously via queued check or mark emission; we also check DB right after
      broadcasts.push({
        orgId: organizationId,
        event,
        payload: payload as AiModelStatusEventPayload,
        dbStatusAtEmit: "captured",
      });
      originalBroadcast(organizationId, event, payload);
    };

    const originalIoTo = app.io.to.bind(app.io);
    app.io.to = ((room: string | string[]) => {
      const target = originalIoTo(room);
      const originalEmit = target.emit.bind(target);
      target.emit = ((event: string, ...args: unknown[]) => {
        roomEmissions.push({
          rooms: Array.isArray(room) ? room : [room],
          event,
          payload: args[0],
        });
        return originalEmit(event, ...args);
      }) as typeof target.emit;
      return target;
    }) as typeof app.io.to;

    // 5. Run sweeper with fake AI client reporting READY v3 for orgA
    const trainedAtEpoch = Math.floor(Date.now() / 1000);
    const fakeAiClient = {
      async getProvisioningStatus(
        orgId: string,
      ): Promise<AIProvisioningStatusResponse> {
        assert.equal(orgId, orgA.id);
        return {
          orgId,
          status: "ready",
          modelReady: true,
          size: "small",
          attempts: 1,
          updatedAt: trainedAtEpoch,
          error: null,
          modelVersion: 3,
          trainedAt: trainedAtEpoch,
          trainingSource: "bootstrap",
        };
      },
      async requestProvisioning(): Promise<AIProvisionResponse> {
        throw new Error("unexpected requestProvisioning");
      },
      async listActiveProvisioning(): Promise<string[]> {
        return [];
      },
    };

    const handle = startAiModelSweeper(app, {
      config: {
        enabled: true,
        disabledReason: null,
        intervalMs: 60_000,
        maxAttempts: 3,
        batchSize: 50,
        staleAfterMs: 600_000,
      },
      client: fakeAiClient,
      runImmediately: true,
    });

    try {
      const emitted = await waitFor(async () =>
        broadcasts.find(
          (b) =>
            b.orgId === orgA.id && b.event === SocketEvents.AI_MODEL_STATUS,
        ),
      );

      assert.equal(emitted.event, "ai_model:status");
      assert.equal(emitted.payload.organizationId, orgA.id);
      assert.equal(emitted.payload.status, "READY");
      assert.equal(emitted.payload.modelReady, true);
      assert.equal(emitted.payload.modelVersion, 3);
      assert.equal(emitted.payload.trainingSource, "bootstrap");
      assert.equal(emitted.payload.retraining, false);
      assert.equal(emitted.payload.error, null);

      // Verify Socket.IO emitted strictly to orgA's room
      assert.ok(
        roomEmissions.some(
          (e) =>
            e.rooms.includes(`org:${orgA.id}`) &&
            e.event === SocketEvents.AI_MODEL_STATUS,
        ),
      );
      assert.equal(
        roomEmissions.some((e) => e.rooms.includes(`org:${orgB.id}`)),
        false,
      );

      // 6. GET /organizations/me reflects the latest persisted READY status for orgA, orgB unchanged
      const afterA = await app.inject({
        method: "GET",
        url: "/organizations/me",
        headers: { authorization: `Bearer ${tokenA}` },
      });
      assert.equal(afterA.statusCode, 200);
      assert.equal(afterA.json().data.aiModelStatus, "READY");
      assert.ok(afterA.json().data.aiModelReadyAt);
      assert.equal(afterA.json().data.aiModelLastError, null);

      const afterB = await app.inject({
        method: "GET",
        url: "/organizations/me",
        headers: { authorization: `Bearer ${tokenB}` },
      });
      assert.equal(afterB.statusCode, 200);
      assert.equal(afterB.json().data.aiModelStatus, "FAILED");
      assert.equal(afterB.json().data.aiModelLastError, "orgB failure");
    } finally {
      await handle.stop();
    }
  });
});
