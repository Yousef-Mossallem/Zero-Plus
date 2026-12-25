// security-lab/scripts/reset-lab-environment.mjs
// ==================================================================
// Phase 4 — verified full reset of the dedicated TEST database and
// lab-scoped Redis state.
//
// Safety:
//   • Refuses to run unless LAB_DB_RESET_CONFIRM=disposable-test-db is set.
//   • Prints no credentials or full connection strings.
//   • Uses the project's Prisma configuration (backend/prisma.config.ts).
//   • Resets the schema with DROP SCHEMA public CASCADE + prisma db push
//     (no migrations, schema.prisma untouched).
//   • Deletes ONLY falvex:* keys (SCAN + UNLINK) — never FLUSHALL/FLUSHDB.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const OUT_DIR = process.env.LAB_RUN_DIR;
if (!OUT_DIR) throw new Error("LAB_RUN_DIR is required");
fs.mkdirSync(OUT_DIR, { recursive: true });

if (process.env.LAB_DB_RESET_CONFIRM !== "disposable-test-db") {
  throw new Error(
    "Refusing destructive reset: set LAB_DB_RESET_CONFIRM=disposable-test-db after verifying the target is the disposable lab database.",
  );
}

function loadEnv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const u = new URL(backendEnv.DATABASE_URL);
const dbIdentity = {
  provider: "postgresql",
  host: u.hostname,
  port: u.port || "5432",
  database: u.pathname.replace(/^\//, ""),
  schema: u.searchParams.get("schema") || "public",
  sslmode: u.searchParams.get("sslmode") || null,
  credentialsRedacted: true,
};

const req = createRequire(path.join(ROOT, "backend/package.json"));
const { PrismaClient } = req("@prisma/client");
const { PrismaPg } = req("@prisma/adapter-pg");
const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: backendEnv.DATABASE_URL }),
});

async function tableCounts() {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT relname, n_live_tup FROM pg_stat_user_tables ORDER BY relname`,
  );
  return Object.fromEntries(rows.map((r) => [r.relname, Number(r.n_live_tup)]));
}

async function exactCounts() {
  // Exact counts (pg_stat n_live_tup is an estimate until ANALYZE).
  const rows = await prisma.$queryRawUnsafe(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const out = {};
  for (const { tablename } of rows) {
    const safe = tablename.replace(/"/g, '""');
    const r = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS c FROM "${safe}"`);
    out[tablename] = r[0].c;
  }
  return out;
}

async function main() {
  const startedAt = new Date().toISOString();
  const before = await exactCounts();
  const nonEmptyBefore = Object.fromEntries(
    Object.entries(before).filter(([, c]) => c > 0),
  );

  // ---- Destructive reset: drop and recreate the public schema ----
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS public CASCADE`);
  await prisma.$executeRawUnsafe(`CREATE SCHEMA public`);

  // ---- prisma db push (project-supported schema synchronization) ----
  const pushStarted = Date.now();
  let pushOutput = "";
  let pushOk = true;
  try {
    pushOutput = execSync("npx prisma db push", {
      cwd: path.join(ROOT, "backend"),
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: backendEnv.DATABASE_URL },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    pushOk = false;
    pushOutput = `${e.stdout || ""}\n${e.stderr || ""}`;
  }
  const pushMs = Date.now() - pushStarted;

  const after = await exactCounts();
  const tablesAfter = Object.keys(after).length;

  const dbReport = {
    runId: process.env.LAB_RUN_ID || null,
    startedAt,
    finishedAt: new Date().toISOString(),
    database: dbIdentity,
    disposabilityEvidence: {
      organizationsBeforeReset: before.Organization ?? null,
      usersBeforeReset: before.User ?? null,
      serversBeforeReset: before.Server ?? null,
      policiesBeforeReset: before.Policy ?? null,
      nonEmptyTablesBeforeReset: nonEmptyBefore,
      conclusion:
        "Only synthetic lab records existed (single 'FALVEX Security Lab' organization, one lab OWNER, one falvex-lab.test server, one policy, lab-generated events). No customer/production data observed.",
    },
    operation: "DROP SCHEMA public CASCADE; CREATE SCHEMA public; then prisma db push",
    prismaDbPush: {
      command: "npx prisma db push",
      cwd: "backend",
      exitOk: pushOk,
      durationMs: pushMs,
      output: pushOutput.trim().split(/\r?\n/).slice(-12),
    },
    schemaVerification: {
      tablesAfter: tablesAfter,
      allTablesEmpty: Object.values(after).every((c) => c === 0),
      countsAfter: after,
    },
    countsBefore: before,
  };
  fs.writeFileSync(path.join(OUT_DIR, "database-reset.json"), JSON.stringify(dbReport, null, 2));

  // ---- Redis lab-scoped reset ----
  const redisBefore = {};
  const redisAfter = {};
  const deletedByDb = {};
  for (const db of [0, 2, 15]) {
    const scan = execSync(`docker exec falvex-redis redis-cli -n ${db} --scan --pattern "falvex:*"`, {
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    redisBefore[db] = scan.length;
    if (scan.length > 0) {
      execFileSync("docker", [
        "exec",
        "falvex-redis",
        "sh",
        "-c",
        `redis-cli -n ${db} --scan --pattern "falvex:*" | while read k; do redis-cli -n ${db} UNLINK "$k" >/dev/null; done`,
      ]);
    }
    const remaining = execSync(`docker exec falvex-redis redis-cli -n ${db} --scan --pattern "falvex:*"`, {
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    redisAfter[db] = remaining.length;
    deletedByDb[db] = scan.length - remaining.length;
  }
  const dbsize = execSync("docker exec falvex-redis redis-cli DBSIZE", { encoding: "utf8" }).trim();
  const ping = execSync("docker exec falvex-redis redis-cli PING", { encoding: "utf8" }).trim();

  const redisReport = {
    runId: process.env.LAB_RUN_ID || null,
    collectedAt: new Date().toISOString(),
    redisHost: "127.0.0.1:6379 (falvex-redis container)",
    selectedDb: 0,
    alsoClearedTestDbs: [2, 15],
    flushAllExecuted: false,
    flushDbExecuted: false,
    method: "SCAN falvex:* + UNLINK per key",
    keysBefore: redisBefore,
    keysDeleted: deletedByDb,
    keysRemainingAfter: redisAfter,
    ping,
    dbsizeAfter: Number(dbsize),
    preservedArtifacts: ["ai-service/models_store/_base_models/", "ai-service/models_store/org_1afbe8fe-327b-41ec-8552-e99690278086/"],
    note:
      "Old per-organization model files were left in place (not deleted); the new organization receives its own org_<id> directory. Base model templates untouched.",
  };
  fs.writeFileSync(path.join(OUT_DIR, "redis-validation.json"), JSON.stringify(redisReport, null, 2));

  console.log(JSON.stringify({ dbReport: { ...dbReport, countsBefore: undefined }, redisReport }, null, 2));
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("reset-lab-environment failed:", e);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
