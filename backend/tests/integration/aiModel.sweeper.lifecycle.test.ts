import "dotenv/config";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

// ==================================================================
// Step 77 — دورة حياة الـ AI model sweeper داخل التطبيق الحقيقي
// تطبيق Fastify حقيقي + قاعدة بيانات حقيقية، بدون أي mock للـ lifecycle
// ==================================================================

process.env.NODE_ENV = "test";
process.env.AGENT_SWEEPER_ENABLED = "false";
process.env.BEHAVIOR_SWEEPER_ENABLED = "false";
process.env.AI_SERVICE_URL = "http://127.0.0.1:9";
process.env.AI_ADMIN_API_KEY = "lifecycle-test-admin-key";
process.env.AI_MODEL_SWEEPER_ENABLED = "true";
process.env.AI_MODEL_SWEEP_INTERVAL_MS = "60000";

const { buildApp } = await import("../../src/app.js");
const { getAiModelSweeperHandle } =
  await import("../../src/modules/organizations/aiModel.sweeper.js");

const openApps: FastifyInstance[] = [];

async function buildTrackedApp(): Promise<FastifyInstance> {
  const app = await buildApp();
  openApps.push(app);
  return app;
}

after(async () => {
  for (const app of openApps.reverse()) {
    try {
      await app.close();
    } catch {
      // cleanup only
    }
  }
});

describe("Step 77 — AI model sweeper application lifecycle", () => {
  test("the backend starts with the sweeper enabled and health still works", async () => {
    const app = await buildTrackedApp();

    const handle = getAiModelSweeperHandle(app);
    assert.ok(handle, "sweeper handle must exist for the owning instance");
    assert.equal(handle?.stopped, false);

    const health = await app.inject({ method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().status, "ok");
    assert.equal(health.json().service, "zero-plus-backend");
  });

  test("the existing database connection is not disrupted", async () => {
    const app = openApps[0]!;
    const count = await app.prisma.organization.count();
    assert.equal(typeof count, "number");
    assert.ok(count >= 0);
  });

  test("the not-found handler still responds", async () => {
    const app = openApps[0]!;
    const response = await app.inject({
      method: "GET",
      url: "/definitely-not-a-route",
    });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().code, "NOT_FOUND");
  });

  test("a second application instance never creates a second interval", async () => {
    const first = openApps[0]!;
    const firstHandle = getAiModelSweeperHandle(first);

    const second = await buildTrackedApp();

    assert.equal(
      getAiModelSweeperHandle(second),
      undefined,
      "the second instance must not own the process sweeper",
    );

    await second.close();

    assert.equal(
      getAiModelSweeperHandle(first),
      firstHandle,
      "closing the second instance must not stop the running sweeper",
    );
    assert.equal(firstHandle?.stopped, false);
  });

  test("shutdown stops the sweeper", async () => {
    const app = openApps[0]!;
    const handle = getAiModelSweeperHandle(app);
    assert.ok(handle);

    await app.close();
    openApps.splice(openApps.indexOf(app), 1);

    assert.equal(handle?.stopped, true);
    assert.equal(getAiModelSweeperHandle(app), undefined);
  });

  test("the backend starts safely when the AI credentials are missing", async () => {
    const previousKey = process.env.AI_ADMIN_API_KEY;
    delete process.env.AI_ADMIN_API_KEY;

    try {
      const app = await buildTrackedApp();

      const handle = getAiModelSweeperHandle(app);
      assert.ok(handle, "a disabled sweeper still exposes a stoppable handle");
      assert.equal(handle?.stopped, false);

      const health = await app.inject({ method: "GET", url: "/health" });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().status, "ok");

      const count = await app.prisma.organization.count();
      assert.equal(typeof count, "number");

      await app.close();
      openApps.splice(openApps.indexOf(app), 1);
      assert.equal(handle?.stopped, true);
    } finally {
      if (previousKey !== undefined) process.env.AI_ADMIN_API_KEY = previousKey;
    }
  });

  test("the backend starts safely when the sweeper is explicitly disabled", async () => {
    const previous = process.env.AI_MODEL_SWEEPER_ENABLED;
    process.env.AI_MODEL_SWEEPER_ENABLED = "false";

    try {
      const app = await buildTrackedApp();

      const handle = getAiModelSweeperHandle(app);
      assert.ok(handle);

      const health = await app.inject({ method: "GET", url: "/health" });
      assert.equal(health.statusCode, 200);

      await app.close();
      openApps.splice(openApps.indexOf(app), 1);
    } finally {
      if (previous !== undefined)
        process.env.AI_MODEL_SWEEPER_ENABLED = previous;
    }
  });
});
