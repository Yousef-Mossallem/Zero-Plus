// security-lab/scripts/policy.mjs
// Shared helper for legacy focused lab scripts: resolve endpoints and state
// from environment configuration (security-lab/.env + service .env files) and
// read/patch the lab organization's policy through the real Backend REST API.
// Never writes secrets to disk or to result artifacts.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

import { createConfig, LAB_ROOT, loadServiceEnvs, parseEnvFile } from "./e2e/env.mjs";

export const ROOT = LAB_ROOT;

const { config, secrets } = createConfig();

export const BACKEND_URL = config.backendUrl;
export const GATEWAY_URL = config.gatewayUrl;
export const NGINX_URL = config.nginxUrl;
export const AI_URL = config.aiUrl;
export const LAB_HOST = config.serverDomain;

export function loadEnv(rel) {
  return parseEnvFile(path.join(ROOT, rel));
}

const serviceEnvs = loadServiceEnvs();
export const backendEnv = serviceEnvs.backend;
export const aiEnv = serviceEnvs.ai;
export const gwEnv = serviceEnvs.gateway;

function readStateFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// Prefer the configured run state file (written by the E2E runner); fall back
// to the legacy lab state file for older focused scripts. Never hardcode an id.
export const labState =
  readStateFile(config.stateFile) ||
  readStateFile(path.join(ROOT, "security-lab/config/.lab-state.json")) ||
  {};

export const ORG_ID = labState.orgId || null;
export const SERVER_ID = labState.serverId || null;
export const TRACKING_ID = labState.trackingId || null;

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
  const ownerId = labState.ownerId || config.ownerId;
  const secret = secrets.jwtSecret || backendEnv.JWT_SECRET;
  if (!ownerId || !ORG_ID) {
    throw new Error(
      "No lab organization/owner in run state. Run `npm run e2e` (or bootstrap-final-e2e.mjs) first, or set E2E_TENANT_MODE=reuse with E2E_ORG_ID and E2E_OWNER_ID/E2E_OWNER_TOKEN.",
    );
  }
  if (!secret) {
    throw new Error("backend/.env JWT_SECRET is required to mint a lab owner token.");
  }
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      id: ownerId,
      email: labState.email || labState.ownerEmail || config.ownerEmail,
      role: "OWNER",
      organizationId: ORG_ID,
      permissions: ownerPermissions(),
      tokenVersion: 0,
      iat: now,
      exp: now + 3600 * 6,
    },
    secret,
  );
}

function authToken() {
  return secrets.ownerToken || ownerToken();
}

export async function getPolicy() {
  const res = await fetch(`${BACKEND_URL}/policies/me`, {
    headers: { Authorization: `Bearer ${authToken()}` },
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
      Authorization: `Bearer ${authToken()}`,
    },
    body: JSON.stringify(patch),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`PATCH /policies/me failed (${res.status}): ${JSON.stringify(json)}`);
  return { status: res.status, data: json.data };
}

/** Prisma client connected to the configured lab database. */
export async function labPrisma() {
  const databaseUrl = secrets.databaseUrl || backendEnv.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for labPrisma() (set backend/.env DATABASE_URL or E2E_DATABASE_URL).");
  }
  const req = createRequire(path.join(ROOT, "backend/package.json"));
  const { PrismaClient } = req("@prisma/client");
  const { PrismaPg } = req("@prisma/adapter-pg");
  const tunnelHost = process.env.DATABASE_TUNNEL_HOST?.trim();
  if (tunnelHost) {
    const u = new URL(databaseUrl);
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
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
}

export function redisCli(args) {
  return execSync(`docker exec ${config.redisContainer} redis-cli ${args}`, { encoding: "utf8" }).trim();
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
