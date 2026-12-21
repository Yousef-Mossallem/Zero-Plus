// security-lab/scripts/reset-test-state.mjs
// ==================================================================
// Test-scoped state reset for the Zero Plus security lab.
//
// Clears ONLY the per-IP challenge-failure counters and per-visitor
// session/challenge state for the lab organization and the lab client IPs.
// This is the isolation mechanism required between experiment stages:
// challenge clearance and blocked visitor identities must not leak from
// one stage into the next.
//
// Explicitly NOT done:
//   • no FLUSHDB / FLUSHALL
//   • no deletion of organization data
//   • no deletion of model registry, provisioning or training state
//   • no deletion of other organizations' keys
// ==================================================================
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const labState = JSON.parse(
  fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"),
);

const ORG_ID = labState.orgId;
const SERVER_ID = labState.serverId;

// Client IPs that can reach the lab (loopback + docker bridge gateway).
const LAB_IPS = (process.env.LAB_IPS || "127.0.0.1,172.18.0.1,::1")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function redis(args) {
  return execSync(`docker exec zeroplus-redis redis-cli ${args}`, {
    encoding: "utf8",
  }).trim();
}

function scan(pattern) {
  return redis(`--scan --pattern "${pattern}"`)
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

const report = {
  at: new Date().toISOString(),
  organizationId: ORG_ID,
  serverId: SERVER_ID,
  labIps: LAB_IPS,
  deletedKeys: [],
  preservedNamespaces: [],
  scope: "test-only: per-IP challenge counters and per-visitor session state for the lab org",
};

/**
 * Delete a key only when it belongs to this organization AND to one of the
 * lab client IPs. Anything else is left untouched.
 */
function deleteIfLabScoped(key) {
  if (!key.includes(ORG_ID)) return false;
  const matchesLabIp = LAB_IPS.some((ip) => key.includes(ip));
  // Session keys are keyed by an opaque session digest, not an IP, so they
  // are matched by namespace + org only.
  const isSessionKey =
    key.includes(`zp:sess:${ORG_ID}`) ||
    key.includes(`zp:advfp:sess:${ORG_ID}`) ||
    key.includes(`zp:sessrot:${ORG_ID}`);
  if (!matchesLabIp && !isSessionKey) return false;
  redis(`DEL "${key}"`);
  report.deletedKeys.push(key);
  return true;
}

const patterns = [
  `zp:chal:fail:${ORG_ID}:*`,
  `zp:sess:${ORG_ID}:*`,
  `zp:advfp:sess:${ORG_ID}:*`,
  `zp:sessrot:${ORG_ID}:*`,
  `zp:ai:prev:${ORG_ID}:*`,
  `zp:ai:future:${ORG_ID}:*`,
  `zp:rl:${ORG_ID}:*`,
  `zp:rate:${ORG_ID}:*`,
];

for (const p of patterns) {
  for (const key of scan(p)) deleteIfLabScoped(key);
}

// Report what was deliberately preserved.
for (const p of ["zp:prov:*", "zp:train:*", "zp:behavior:state:*", "zp:ban:sync*"]) {
  report.preservedNamespaces.push({ pattern: p, keys: scan(p) });
}

// ------------------------------------------------------------------
// Persisted reputation counters for the lab client IPs.
//
// The Gateway reads `failedChecksCount` from the Backend reputation entry
// and applies `policy.autoBanAfterFails`. Stale counters left by a previous
// run therefore ban the lab client before any challenge is even issued,
// which makes every stage start from a blocked identity.
//
// Only the lab client IPs inside the lab organization are reset. Rows are
// never deleted, and no other organization or IP is touched.
// ------------------------------------------------------------------
report.dbReputationReset = { skipped: true };

if (process.env.RESET_DB_REPUTATION === "true") {
  const { createRequire } = await import("node:module");
  const req = createRequire(path.join(ROOT, "backend/package.json"));
  const { PrismaClient } = req("@prisma/client");
  const { PrismaPg } = req("@prisma/adapter-pg");

  const backendEnv = {};
  for (const line of fs.readFileSync(path.join(ROOT, "backend/.env"), "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    backendEnv[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  const u = new URL(backendEnv.DATABASE_URL);

  const tunnelHost = process.env.DATABASE_TUNNEL_HOST?.trim();
  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      tunnelHost
        ? {
            host: tunnelHost,
            port: Number(process.env.DATABASE_TUNNEL_PORT || 5433),
            user: decodeURIComponent(u.username),
            password: decodeURIComponent(u.password),
            database: u.pathname.replace(/^\//, ""),
            ssl: { rejectUnauthorized: true, servername: u.hostname },
          }
        : { connectionString: backendEnv.DATABASE_URL },
    ),
  });

  try {
    const before = await prisma.reputationEntry.findMany({
      where: { organizationId: ORG_ID, ipAddress: { in: LAB_IPS } },
      select: {
        ipAddress: true, score: true, failedChecksCount: true, jsFailCount: true,
        advancedFailCount: true, successfulChecks: true, totalRequests: true,
        collectiveHitCount: true, banStatus: true,
      },
    });

    const updated = await prisma.reputationEntry.updateMany({
      where: { organizationId: ORG_ID, ipAddress: { in: LAB_IPS } },
      data: {
        score: 1,
        failedChecksCount: 0,
        jsFailCount: 0,
        advancedFailCount: 0,
        successfulChecks: 0,
        totalRequests: 0,
        collectiveHitCount: 0,
        banStatus: "NONE",
        bannedUntil: null,
        banReason: null,
      },
    });

    report.dbReputationReset = {
      skipped: false,
      scope: "lab organization + lab client IPs only",
      before,
      rowsUpdated: updated.count,
    };
  } catch (e) {
    report.dbReputationReset = { skipped: false, error: e.message };
  } finally {
    await prisma.$disconnect();
  }
}

report.deletedCount = report.deletedKeys.length;
report.dbsizeAfter = redis("DBSIZE");

console.log(JSON.stringify(report, null, 2));
