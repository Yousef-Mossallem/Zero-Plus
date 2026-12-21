// security-lab/scripts/policy.mjs
// Shared helper: read/patch the lab organization's policy through the REAL
// Backend REST API (PATCH /policies/me) using a freshly signed OWNER JWT.
// Never writes secrets to disk or to result artifacts.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "../..");

export const BACKEND_URL = "http://127.0.0.1:4000";
export const GATEWAY_URL = "http://127.0.0.1:3000";
export const NGINX_URL = "http://127.0.0.1";
export const AI_URL = "http://127.0.0.1:8001";
export const LAB_HOST = "zero-plus-lab.test";

export function loadEnv(rel) {
  const out = {};
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return out;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 0) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

export const backendEnv = loadEnv("backend/.env");
export const aiEnv = loadEnv("ai-service/.env");
export const gwEnv = loadEnv("gateway/.env");

export const labState = JSON.parse(
  fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"),
);
export const ORG_ID = labState.orgId;
export const SERVER_ID = labState.serverId;
export const TRACKING_ID = labState.trackingId;

function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${sig}`;
}

let cachedPermissions = null;
function ownerPermissions() {
  if (cachedPermissions) return cachedPermissions;
  const json = execSync(
    'npx tsx -e "import { PERMISSION_CATALOG } from \'./src/lib/permissions.ts\'; console.log(JSON.stringify(PERMISSION_CATALOG));"',
    { cwd: path.join(ROOT, "backend"), encoding: "utf8" },
  ).trim();
  cachedPermissions = JSON.parse(json);
  return cachedPermissions;
}

/** Mint an OWNER JWT for the lab organization (never persisted). */
export function ownerToken() {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      id: labState.ownerId,
      email: "lab-owner@zero-plus-lab.test",
      role: "OWNER",
      organizationId: ORG_ID,
      permissions: ownerPermissions(),
      tokenVersion: 0,
      iat: now,
      exp: now + 3600 * 6,
    },
    backendEnv.JWT_SECRET,
  );
}

export async function getPolicy() {
  const res = await fetch(`${BACKEND_URL}/policies/me`, {
    headers: { Authorization: `Bearer ${ownerToken()}` },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`GET /policies/me failed (${res.status}): ${JSON.stringify(json)}`);
  return json.data;
}

export async function patchPolicy(patch) {
  const res = await fetch(`${BACKEND_URL}/policies/me`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken()}`,
    },
    body: JSON.stringify(patch),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`PATCH /policies/me failed (${res.status}): ${JSON.stringify(json)}`);
  return { status: res.status, data: json.data };
}

/** Prisma client connected to Neon (uses lab DB tunnel when DATABASE_TUNNEL_HOST is set). */
export async function labPrisma() {
  const req = createRequire(path.join(ROOT, "backend/package.json"));
  const { PrismaClient } = req("@prisma/client");
  const { PrismaPg } = req("@prisma/adapter-pg");
  const tunnelHost = process.env.DATABASE_TUNNEL_HOST?.trim();
  if (tunnelHost) {
    const u = new URL(backendEnv.DATABASE_URL);
    return new PrismaClient({
      adapter: new PrismaPg({
        host: tunnelHost,
        port: Number(process.env.DATABASE_TUNNEL_PORT || 5433),
        user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        database: u.pathname.replace(/^\//, ""),
        ssl: { rejectUnauthorized: true, servername: u.hostname },
      }),
    });
  }
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: backendEnv.DATABASE_URL,
    }),
  });
}

export function redisCli(args) {
  return execSync(`docker exec zeroplus-redis redis-cli ${args}`, { encoding: "utf8" }).trim();
}

export function redisScan(pattern) {
  try {
    return redisCli(`--scan --pattern "${pattern}"`)
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
