import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const backendRoot = fileURLToPath(new URL("../../", import.meta.url));
const prismaDir = join(backendRoot, "prisma");
const schemaPath = join(prismaDir, "schema.prisma");
const schema = readFileSync(schemaPath, "utf8");

const EXPECTED_STATUSES = ["NONE", "PENDING", "TRAINING", "READY", "FAILED"];

function block(pattern: RegExp): string {
  const match = schema.match(pattern);
  assert.ok(match, `could not find ${pattern} in prisma/schema.prisma`);
  return match[0];
}

describe("Step 71 — Organization AI provisioning state", () => {
  test("AIModelStatus enum exposes the five required states", () => {
    const enumBlock = block(/enum AIModelStatus \{[\s\S]*?\n\}/);
    const values = [...enumBlock.matchAll(/^\s{2}([A-Z_]+)\b/gm)].map(
      (match) => match[1],
    );

    assert.deepEqual(values.sort(), [...EXPECTED_STATUSES].sort());
  });

  test("Organization provisioning fields are declared with the required types", () => {
    const orgBlock = block(/model Organization \{[\s\S]*?\n\}/);

    assert.match(orgBlock, /aiModelStatus\s+AIModelStatus\s+@default\(NONE\)/);
    assert.match(orgBlock, /aiModelRequestedAt\s+DateTime\?/);
    assert.match(orgBlock, /aiModelReadyAt\s+DateTime\?/);
    assert.match(orgBlock, /aiModelLastError\s+String\?/);
    assert.match(orgBlock, /aiModelAttempts\s+Int\s+@default\(0\)/);
  });

  test("existing Organization fields are untouched", () => {
    const orgBlock = block(/model Organization \{[\s\S]*?\n\}/);

    assert.match(orgBlock, /id\s+String\s+@id\s+@default\(uuid\(\)\)/);
    assert.match(orgBlock, /slug\s+String\s+@unique/);
    assert.match(orgBlock, /sizeProfile\s+String\s+@default\("medium"\)/);
    assert.match(orgBlock, /createdAt\s+DateTime\s+@default\(now\(\)\)/);
    assert.match(orgBlock, /updatedAt\s+DateTime\s+@updatedAt/);
  });

  test("generated Prisma client exposes the provisioning enum", async () => {
    const client = await import("@prisma/client");

    assert.deepEqual(
      Object.keys(client.AIModelStatus).sort(),
      [...EXPECTED_STATUSES].sort(),
    );
    assert.equal(client.AIModelStatus.NONE, "NONE");
    assert.equal(client.AIModelStatus.READY, "READY");
  });

  test("prisma schema validates", () => {
    const output = execSync("npx prisma validate", {
      cwd: backendRoot,
      encoding: "utf8",
      stdio: "pipe",
    });

    assert.match(output, /is valid/);
  });
});

describe("Step 71 — database policy", () => {
  test("no Prisma migrations directory exists", () => {
    assert.equal(existsSync(join(prismaDir, "migrations")), false);
  });

  test("no migration files exist under prisma/", () => {
    const found: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          entry.name === "migration.sql" ||
          entry.name === "migration_lock.toml"
        ) {
          found.push(full);
        }
      }
    };

    walk(prismaDir);
    assert.deepEqual(found, []);
  });
});
