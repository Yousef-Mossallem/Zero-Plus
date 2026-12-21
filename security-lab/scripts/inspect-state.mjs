// security-lab/scripts/inspect-state.mjs
// Read-only inspection of existing lab organization / server / policy / AI / Redis state.
// Used for Organization Continuity (spec section 4) before any mutation.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function loadEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const aiEnv = loadEnv(path.join(ROOT, "ai-service/.env"));

const req = createRequire(path.join(ROOT, "backend/package.json"));
const { PrismaClient } = req("@prisma/client");
const { PrismaPg } = req("@prisma/adapter-pg");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: backendEnv.DATABASE_URL }),
});

const out = { inspectedAt: new Date().toISOString() };

try {
  out.organizations = await prisma.organization.findMany({
    select: {
      id: true, name: true, slug: true, plan: true, sizeProfile: true,
      isActive: true, aiModelStatus: true, aiModelReadyAt: true, createdAt: true,
    },
  });
  out.servers = await prisma.server.findMany({
    select: {
      id: true, domain: true, organizationId: true, trackingId: true, setupMode: true,
      originIp: true, originPort: true, sslEnabled: true, status: true, mode: true,
      dnsVerified: true, gatewayReachable: true, originReachable: true,
    },
  });
  out.policies = await prisma.policy.findMany();
  out.behaviorEventCount = await prisma.behaviorEvent.count().catch(() => "table_missing");
} catch (e) {
  out.dbError = e.message;
} finally {
  await prisma.$disconnect();
}

// ---- AI service behavior lifecycle state (read-only admin GET) ----
const AI_URL = "http://127.0.0.1:8001";
const adminKey = aiEnv.ADMIN_API_KEY || backendEnv.AI_ADMIN_API_KEY;
out.ai = {};
for (const org of out.organizations ?? []) {
  const entry = {};
  try {
    const r = await fetch(`${AI_URL}/admin/behavior/${org.id}/status`, {
      headers: { "X-Admin-Key": adminKey },
    });
    entry.behaviorStatus = { httpStatus: r.status, body: await r.json() };
  } catch (e) {
    entry.behaviorStatus = { error: e.message };
  }
  try {
    const r = await fetch(`${AI_URL}/admin/provision/${org.id}/status`, {
      headers: { "X-Admin-Key": adminKey },
    });
    entry.provisionStatus = { httpStatus: r.status, body: await r.json() };
  } catch (e) {
    entry.provisionStatus = { error: e.message };
  }
  out.ai[org.id] = entry;
}

console.log(JSON.stringify(out, null, 2));
