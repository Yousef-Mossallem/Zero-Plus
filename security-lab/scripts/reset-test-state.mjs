// security-lab/scripts/reset-test-state.mjs
// ==================================================================
// Test-scoped state reset for the FALVEX security lab.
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
import { ROOT, ORG_ID, SERVER_ID, redisCli, redisScan, labPrisma } from "./policy.mjs";

if (!ORG_ID) {
  console.error("No lab organization in run state. Run `npm run e2e` (or bootstrap-final-e2e.mjs) first.");
  process.exit(1);
}

// Client IPs that can reach the lab (loopback + docker bridge gateway).
const LAB_IPS = (process.env.LAB_IPS || "127.0.0.1,172.18.0.1,::1")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function redis(args) {
  return redisCli(args);
}

function scan(pattern) {
  return redisScan(pattern);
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
    key.includes(`falvex:sess:${ORG_ID}`) ||
    key.includes(`falvex:advfp:sess:${ORG_ID}`) ||
    key.includes(`falvex:sessrot:${ORG_ID}`);
  if (!matchesLabIp && !isSessionKey) return false;
  redis(`DEL "${key}"`);
  report.deletedKeys.push(key);
  return true;
}

const patterns = [
  `falvex:chal:fail:${ORG_ID}:*`,
  `falvex:sess:${ORG_ID}:*`,
  `falvex:advfp:sess:${ORG_ID}:*`,
  `falvex:sessrot:${ORG_ID}:*`,
  `falvex:ai:prev:${ORG_ID}:*`,
  `falvex:ai:future:${ORG_ID}:*`,
  `falvex:rl:${ORG_ID}:*`,
  `falvex:rate:${ORG_ID}:*`,
];

for (const p of patterns) {
  for (const key of scan(p)) deleteIfLabScoped(key);
}

// Report what was deliberately preserved.
for (const p of ["falvex:prov:*", "falvex:train:*", "falvex:behavior:state:*", "falvex:ban:sync*"]) {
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
  const prisma = await labPrisma();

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
