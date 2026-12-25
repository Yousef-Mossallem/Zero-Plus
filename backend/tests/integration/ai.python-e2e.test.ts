import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";

// ==================================================================
// Real Backend <-> Real Python AI Service <-> Real PostgreSQL + Redis
// Spawns the workspace Python AI Service (uvicorn) on an ephemeral
// port with an isolated MODEL_STORE_PATH and verifies the complete
// organization AI provisioning, active-run discovery, sweeper sync,
// manual retraining, GET /organizations/me, and Socket.IO flow.
// ==================================================================

const RUN_ID = randomUUID().slice(0, 8);
const SLUG_PREFIX = `falvex-py-e2e-${RUN_ID}-`;
const ADMIN_KEY = `e2e-admin-key-${RUN_ID}`;

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const aiServiceDir = join(repoRoot, "ai-service");
const pythonExe =
  process.platform === "win32"
    ? join(aiServiceDir, ".venv", "Scripts", "python.exe")
    : join(aiServiceDir, ".venv", "bin", "python");
const baseModelsDir = join(aiServiceDir, "models_store", "_base_models");
const tempModelStore = mkdtempSync(join(tmpdir(), "falvex-py-e2e-models-"));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(
  baseUrl: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = "not started";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/ready`);
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = String(err);
    }
    await sleep(250);
  }
  throw new Error(`Python AI service did not become ready: ${lastError}`);
}

const port = await getFreePort();
const AI_BASE_URL = `http://127.0.0.1:${port}`;

process.env.NODE_ENV = "test";
process.env.AGENT_SWEEPER_ENABLED = "false";
process.env.BEHAVIOR_SWEEPER_ENABLED = "false";
process.env.AI_MODEL_SWEEPER_ENABLED = "false";
process.env.AI_SERVICE_URL = AI_BASE_URL;
process.env.AI_ADMIN_API_KEY = ADMIN_KEY;

const { buildApp } = await import("../../src/app.js");
const { AIClient } = await import("../../src/lib/ai.client.js");
const { ensureOrganizationAIModel } =
  await import("../../src/modules/organizations/organizations.ai.js");
import type { AiModelStatusEventPayload } from "../../src/modules/organizations/aiModel.sweeper.js";
const { sweepAiModelStatus, getAiModelSweeperHandle } =
  await import("../../src/modules/organizations/aiModel.sweeper.js");
const { loadUserAuthState } = await import("../../src/lib/authState.js");
const { SocketEvents } = await import("../../src/plugins/socket.plugin.js");

describe("Real Backend <-> Python AI Service E2E Lifecycle", () => {
  let pyProc: ChildProcess | null = null;
  let app: FastifyInstance | null = null;
  const createdOrgIds: string[] = [];

  after(async () => {
    if (app) {
      try {
        await app.prisma.organization.deleteMany({
          where: { slug: { startsWith: SLUG_PREFIX } },
        });
      } catch {
        // best-effort cleanup
      }
      await app.close();
    }

    if (pyProc && !pyProc.killed) {
      pyProc.kill();
      await sleep(300);
    }

    // Best-effort cleanup of Redis keys created during this E2E run
    if (createdOrgIds.length > 0) {
      await new Promise<void>((resolve) => {
        const cleanup = spawn(
          pythonExe,
          [
            "-c",
            `import sys; sys.path.insert(0, '.'); from app.persistence.redis_client import RedisClient; from app.config import Settings; r = RedisClient(Settings(_env_file=None));\nif r.connect():\n for oid in sys.argv[1:]: r.delete(f'falvex:prov:state:{oid}', f'falvex:prov:lock:{oid}', f'falvex:train:samples:{oid}')\n r.close()`,
            ...createdOrgIds,
          ],
          { cwd: aiServiceDir, stdio: "ignore" },
        );
        cleanup.on("close", () => resolve());
        cleanup.on("error", () => resolve());
      });
    }

    rmSync(tempModelStore, { recursive: true, force: true });
  });

  test("provisions, discovers active runs, synchronizes READY, and retrains against real Python AI Service", async () => {
    pyProc = spawn(
      pythonExe,
      [
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ],
      {
        cwd: aiServiceDir,
        env: {
          ...process.env,
          ADMIN_API_KEY: ADMIN_KEY,
          MODEL_STORE_PATH: tempModelStore,
          BASE_MODELS_DIR: baseModelsDir,
          RETRAINING_ENABLED: "false",
          APP_ENV: "test",
        },
        stdio: "pipe",
      },
    );

    let pyLogs = "";
    pyProc.stdout?.on("data", (d) => {
      pyLogs += d.toString();
    });
    pyProc.stderr?.on("data", (d) => {
      pyLogs += d.toString();
    });

    try {
      await waitForHealth(AI_BASE_URL);
    } catch (err) {
      throw new Error(`${String(err)}\nPython logs:\n${pyLogs}`);
    }

    // 1. Verify OpenAPI paths include /admin/provision/active and /admin/retrain/{org_id}
    const openapiRes = await fetch(`${AI_BASE_URL}/openapi.json`);
    assert.equal(openapiRes.status, 200);
    const openapi = (await openapiRes.json()) as {
      paths: Record<string, unknown>;
    };
    const paths = Object.keys(openapi.paths);
    assert.ok(paths.includes("/admin/provision"));
    assert.ok(paths.includes("/admin/provision/{org_id}/status"));
    assert.ok(paths.includes("/admin/provision/active"));
    assert.ok(paths.includes("/admin/retrain/{org_id}"));

    // 2. Build real Backend Fastify app + org + user
    app = await buildApp();
    const initialHandle = getAiModelSweeperHandle(app);
    if (initialHandle) await initialHandle.stop();

    const org = await app.prisma.organization.create({
      data: {
        name: `Python E2E ${RUN_ID}`,
        slug: `${SLUG_PREFIX}org`,
        sizeProfile: "small",
      },
    });
    createdOrgIds.push(org.id);

    const user = await app.prisma.user.create({
      data: {
        email: `py-e2e-${RUN_ID}@example.test`,
        fullName: "Python E2E Owner",
        role: "OWNER",
        organizationId: org.id,
        isActive: true,
        tokenVersion: 0,
      },
    });

    const authState = await loadUserAuthState(app, user.id);
    assert.ok(authState);
    const token = app.signAccessToken({
      id: user.id,
      email: authState.email,
      role: authState.role,
      organizationId: authState.organizationId,
      permissions: authState.permissions,
      tokenVersion: authState.tokenVersion,
    });

    const client = new AIClient({
      baseUrl: AI_BASE_URL,
      adminKey: ADMIN_KEY,
      timeoutMs: 5_000,
      maxRetries: 1,
    });

    const events: AiModelStatusEventPayload[] = [];
    const onStatusChange = (payload: AiModelStatusEventPayload) => {
      events.push(payload);
      app!.broadcastToOrg(
        payload.organizationId,
        SocketEvents.AI_MODEL_STATUS,
        payload,
      );
    };

    // 3. Request provisioning via real ensureOrganizationAIModel
    const prov = await ensureOrganizationAIModel({
      organizationId: org.id,
      prisma: app.prisma,
      log: app.log,
      trigger: "python-e2e-test",
      client,
    });
    assert.equal(prov.outcome, "requested");
    assert.equal(prov.claimed, true);

    // 4. Sweep until Python worker completes provisioning -> READY
    const deadline1 = Date.now() + 120_000;
    let current = await app.prisma.organization.findUniqueOrThrow({
      where: { id: org.id },
    });
    while (Date.now() < deadline1 && current.aiModelStatus !== "READY") {
      await sweepAiModelStatus({
        prisma: app.prisma,
        log: app.log,
        client,
        onStatusChange,
      });
      current = await app.prisma.organization.findUniqueOrThrow({
        where: { id: org.id },
      });
      assert.notEqual(
        current.aiModelStatus,
        "FAILED",
        `Provisioning failed: ${current.aiModelLastError}`,
      );
      if (current.aiModelStatus !== "READY") await sleep(500);
    }

    assert.equal(current.aiModelStatus, "READY");
    assert.ok(current.aiModelReadyAt instanceof Date);
    assert.equal(current.aiModelAttempts, 1);
    assert.equal(current.aiModelLastError, null);

    const statusV1 = await client.getProvisioningStatus(org.id);
    assert.equal(statusV1.status, "ready");
    assert.equal(statusV1.modelReady, true);
    assert.equal(statusV1.size, "small");
    assert.equal(statusV1.modelVersion, 1);
    assert.equal(statusV1.trainingSource, "bootstrap");

    // 5. Duplicate provisioning request is idempotent
    const dup = await client.requestProvisioning(org.id, "small");
    assert.equal(dup.status, "ready");

    // 6. GET /organizations/me reflects READY
    const meReady = await app.inject({
      method: "GET",
      url: "/organizations/me",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(meReady.statusCode, 200);
    assert.equal(meReady.json().data.aiModelStatus, "READY");
    assert.equal(meReady.json().data.sizeProfile, "small");

    // 7. Trigger manual retraining -> active endpoint + sweeper sync v2
    const readyAtBefore = current.aiModelReadyAt!.getTime();
    const retrain = await client.requestRetraining(org.id);
    assert.equal(retrain.orgId, org.id);
    assert.equal(retrain.status, "accepted");

    const activeIds = await client.listActiveProvisioning();
    assert.ok(
      activeIds.includes(org.id),
      `expected ${org.id} in /admin/provision/active, got ${JSON.stringify(activeIds)}`,
    );

    // Sweep right away to catch TRAINING while retraining is active (or READY if very fast)
    await sweepAiModelStatus({
      prisma: app.prisma,
      log: app.log,
      client,
      onStatusChange,
    });

    const deadline2 = Date.now() + 120_000;
    let statusV2 = await client.getProvisioningStatus(org.id);
    while (Date.now() < deadline2 && (statusV2.modelVersion ?? 0) < 2) {
      await sweepAiModelStatus({
        prisma: app.prisma,
        log: app.log,
        client,
        onStatusChange,
      });
      statusV2 = await client.getProvisioningStatus(org.id);
      if ((statusV2.modelVersion ?? 0) < 2) await sleep(500);
    }

    // Final sweep once v2 is ready
    await sweepAiModelStatus({
      prisma: app.prisma,
      log: app.log,
      client,
      onStatusChange,
    });

    assert.equal(statusV2.status, "ready");
    assert.equal(statusV2.modelReady, true);
    assert.equal(statusV2.modelVersion, 2);
    assert.equal(statusV2.trainingSource, "traffic");

    const afterRetrain = await app.prisma.organization.findUniqueOrThrow({
      where: { id: org.id },
    });
    assert.equal(afterRetrain.aiModelStatus, "READY");
    assert.equal(afterRetrain.aiModelReadyAt?.getTime(), readyAtBefore);
    assert.equal(afterRetrain.aiModelAttempts, 1);
    assert.ok(events.some((e) => e.status === "READY" && e.modelVersion === 1));
  });
});
