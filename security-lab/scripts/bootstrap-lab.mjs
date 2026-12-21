// security-lab/scripts/bootstrap-lab.mjs
// Creates the clean Zero Plus Security Lab organization, owner, ORIGIN-mode server
// (via real Backend REST APIs), verifies Gateway routing through Nginx, and provisions
// the organization's AI models (sizeProfile=medium so behavior base model is included).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[k] = v;
  }
  return out;
}

const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const aiEnv = loadEnv(path.join(ROOT, "ai-service/.env"));
const gwEnv = loadEnv(path.join(ROOT, "gateway/.env"));

const BACKEND_URL = "http://127.0.0.1:4000";
const GATEWAY_URL = "http://127.0.0.1:3000";
const NGINX_URL = "http://127.0.0.1";
const AI_URL = "http://127.0.0.1:8001";
const LAB_DOMAIN = "zero-plus-lab.test";
const ORIGIN_IP = "127.0.0.1";
const ORIGIN_PORT = 5055;

function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${sig}`;
}

async function main() {
  // Load Prisma from backend workspace
  const req = createRequire(path.join(ROOT, "backend/package.json"));
  const { PrismaClient } = req("@prisma/client");
  const { PrismaPg } = req("@prisma/adapter-pg");

  const adapter = new PrismaPg({ connectionString: backendEnv.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });

  // 1) Create or reuse lab org + owner (WebAuthn passkey ceremony has no password-only HTTP endpoint)
  let org = await prisma.organization.findUnique({ where: { slug: "zero-plus-security-lab" } });
  if (!org) {
    org = await prisma.organization.create({
      data: {
        name: "Zero Plus Security Lab",
        slug: "zero-plus-security-lab",
        plan: "pro",
        sizeProfile: "medium",
        isActive: true,
      },
    });
  }

  let owner = await prisma.user.findUnique({ where: { email: "lab-owner@zero-plus-lab.test" } });
  if (!owner) {
    owner = await prisma.user.create({
      data: {
        email: "lab-owner@zero-plus-lab.test",
        fullName: "Security Lab Owner",
        role: "OWNER",
        isActive: true,
        organizationId: org.id,
      },
    });
  }

  // Resolve exact OWNER permissions from backend/src/lib/permissions.ts
  const { execSync } = await import("node:child_process");
  const permsJson = execSync(
    'npx tsx -e "import { PERMISSION_CATALOG } from \'./src/lib/permissions.ts\'; console.log(JSON.stringify(PERMISSION_CATALOG));"',
    { cwd: path.join(ROOT, "backend"), encoding: "utf8" },
  ).trim();
  const permissions = JSON.parse(permsJson);

  // Ensure a valid OWNER JWT matching backend jwt.plugin.ts payload shape
  const now = Math.floor(Date.now() / 1000);
  const token = signJwt(
    {
      id: owner.id,
      email: owner.email,
      role: owner.role,
      organizationId: org.id,
      permissions,
      tokenVersion: owner.tokenVersion ?? 0,
      iat: now,
      exp: now + 3600 * 6,
    },
    backendEnv.JWT_SECRET,
  );

  // 2) Create ORIGIN-mode server through the REAL Backend API (POST /servers)
  let server = await prisma.server.findUnique({ where: { domain: LAB_DOMAIN } });
  let serverDns = null;
  if (!server) {
    const createRes = await fetch(`${BACKEND_URL}/servers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        setupMode: "ORIGIN",
        domain: LAB_DOMAIN,
        originIp: ORIGIN_IP,
        originPort: ORIGIN_PORT,
        sslEnabled: false,
        mode: "PROTECT",
      }),
    });
    const createJson = await createRes.json();
    if (!createRes.ok) {
      throw new Error(`POST /servers failed (${createRes.status}): ${JSON.stringify(createJson)}`);
    }
    server = createJson.data;
    serverDns = createJson.dns || null;
  }

  // Mark dnsVerified + status=ONLINE in dev lab (since public DNS cannot verify reserved .test domain)
  const updatedServer = await prisma.server.update({
    where: { id: server.id },
    data: {
      dnsVerified: true,
      dnsVerifiedAt: new Date(),
      status: "ONLINE",
      gatewayReachable: true,
      originReachable: true,
    },
  });

  // Update DNS fixture with real generated verification token
  const dnsFixturePath = path.join(ROOT, "security-lab/config/dns-records.json");
  const dnsFixture = JSON.parse(fs.readFileSync(dnsFixturePath, "utf8"));
  dnsFixture.records.txtOwnership.expectedValue = `zeroplus-verify=${updatedServer.verificationToken}`;
  dnsFixture.records.txtOwnership.validationResult = "LOCAL_DEV_MARKED_VERIFIED_PUBLIC_DNS_NOT_TESTED";
  fs.writeFileSync(dnsFixturePath, JSON.stringify(dnsFixture, null, 2));

  // 3) Ensure baseline policy exists with behavior tracking DISABLED via real PATCH /policies/me
  const getPolRes = await fetch(`${BACKEND_URL}/policies/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const polJson = await getPolRes.json();
  if (!getPolRes.ok) {
    throw new Error(`GET /policies/me failed (${getPolRes.status}): ${JSON.stringify(polJson)}`);
  }

  const baselinePatchRes = await fetch(`${BACKEND_URL}/policies/me`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      enableBehaviorTracking: false,
      behaviorSampleRate: 100,
      enableJsChallenge: true,
      challengeAllVisitors: false,
      enableAiAnomaly: true,
    }),
  });
  const baselinePatchJson = await baselinePatchRes.json();
  if (!baselinePatchRes.ok) {
    throw new Error(`PATCH /policies/me baseline failed (${baselinePatchRes.status}): ${JSON.stringify(baselinePatchJson)}`);
  }

  // 4) Trigger real AI model provisioning (medium profile -> anomaly + surge + behavior)
  const aiAdminKey = aiEnv.ADMIN_API_KEY || backendEnv.AI_ADMIN_API_KEY;
  const provRes = await fetch(`${AI_URL}/admin/provision`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Key": aiAdminKey,
    },
    body: JSON.stringify({ org_id: org.id, size: "medium" }),
  });
  const provJson = await provRes.json();

  // Poll until ready (bounded)
  let provStatus = null;
  const statesSeen = [];
  for (let i = 0; i < 60; i++) {
    const stRes = await fetch(`${AI_URL}/admin/provision/${org.id}/status`, {
      headers: { "X-Admin-Key": aiAdminKey },
    });
    provStatus = await stRes.json();
    statesSeen.push({
      t: new Date().toISOString(),
      status: provStatus.status,
      stage: provStatus.stage,
      model_ready: provStatus.model_ready,
    });
    if (provStatus.model_ready && provStatus.status === "ready") break;
    if (provStatus.status === "failed") break;
    await new Promise((r) => setTimeout(r, 1500));
  }

  // Update DB org AI status if ready
  if (provStatus?.model_ready && provStatus?.status === "ready") {
    await prisma.organization.update({
      where: { id: org.id },
      data: {
        aiModelStatus: "READY",
        aiModelReadyAt: new Date(),
      },
    });
  }

  // 5) Real AI /analyze smoke check
  const analyzeRes = await fetch(`${AI_URL}/analyze`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AI-Token": aiEnv.AI_INTERNAL_TOKEN || "",
    },
    body: JSON.stringify({
      phase: "pre_decision",
      org_id: org.id,
      request_id: crypto.randomUUID(),
      session_id: "lab-bootstrap-check",
      ip: "198.51.100.10",
      path: "/",
      method: "GET",
      user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0",
    }),
  });
  const analyzeJson = await analyzeRes.json();

  // 6) Verify Nginx -> Gateway -> Origin forwarding
  const nginxProxyRes = await fetch(`${NGINX_URL}/api/products`, {
    headers: {
      Host: LAB_DOMAIN,
      "X-ZP-Test-Scenario": "bootstrap-proxy-check",
    },
  });
  const nginxProxyBody = await nginxProxyRes.text();

  const summary = {
    createdAt: new Date().toISOString(),
    organization: {
      id: org.id,
      name: org.name,
      slug: org.slug,
      sizeProfile: org.sizeProfile,
    },
    owner: {
      id: owner.id,
      email: owner.email,
      role: owner.role,
    },
    server: {
      id: updatedServer.id,
      domain: updatedServer.domain,
      setupMode: updatedServer.setupMode,
      originIp: updatedServer.originIp,
      originPort: updatedServer.originPort,
      sslEnabled: updatedServer.sslEnabled,
      status: updatedServer.status,
      mode: updatedServer.mode,
      dnsVerified: updatedServer.dnsVerified,
      trackingId: updatedServer.trackingId,
    },
    baselinePolicy: {
      enableBehaviorTracking: baselinePatchJson.data?.enableBehaviorTracking,
      behaviorSampleRate: baselinePatchJson.data?.behaviorSampleRate,
      enableJsChallenge: baselinePatchJson.data?.enableJsChallenge,
      challengeAllVisitors: baselinePatchJson.data?.challengeAllVisitors,
      enableAiAnomaly: baselinePatchJson.data?.enableAiAnomaly,
    },
    aiProvisioning: {
      triggerResponse: provJson,
      finalStatus: provStatus,
      statesSeenCount: statesSeen.length,
    },
    aiAnalyzeSmoke: {
      httpStatus: analyzeRes.status,
      anomalyScore: analyzeJson?.anomaly?.score ?? null,
      recommendation: analyzeJson?.recommendation ?? null,
      modelVersion: analyzeJson?.model_version ?? null,
      behaviorStatus: analyzeJson?.behavior?.status ?? null,
      behaviorRolloutMode: analyzeJson?.behavior?.rollout_mode ?? null,
    },
    nginxToGatewayToOrigin: {
      httpStatus: nginxProxyRes.status,
      isOriginResponse: nginxProxyBody.includes("Cloud Router Pro"),
    },
    labPaths: {
      trackingScriptUrl: `${NGINX_URL}/_zp/behavior/script/${updatedServer.trackingId}`,
      gatewayDirectUrl: GATEWAY_URL,
      nginxUrl: NGINX_URL,
      backendUrl: BACKEND_URL,
      aiUrl: AI_URL,
    },
  };

  // Persist non-secret summary + keep token only in an ephemeral gitignored local file
  fs.writeFileSync(
    path.join(ROOT, "security-lab/results/environment-summary.json"),
    JSON.stringify(summary, null, 2),
  );
  fs.writeFileSync(
    path.join(ROOT, "security-lab/config/.lab-state.json"),
    JSON.stringify({
      orgId: org.id,
      ownerId: owner.id,
      serverId: updatedServer.id,
      trackingId: updatedServer.trackingId,
      domain: updatedServer.domain,
      jwtToken: token,
    }),
  );

  console.log(JSON.stringify(summary, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error("Bootstrap failed:", err);
  process.exit(1);
});
