// Minimal lab server setup for Phase 1/2 tracking verification.
// Reuses the SAME org slug / owner email / domain as security-lab/scripts/bootstrap-lab.mjs.
// Skips AI provisioning (AI is out of scope for this task).
// Uses `pg` directly because the PrismaPg adapter times out in this environment.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";

const ROOT = "D:/yprojects/Zero-Plus";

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
const BACKEND_URL = "http://127.0.0.1:4000";
const LAB_DOMAIN = "zero-plus-lab.test";

function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

const req = createRequire(path.join(ROOT, "backend/package.json"));
const { Client } = req("pg");
const db = new Client({ connectionString: backendEnv.DATABASE_URL, connectionTimeoutMillis: 20000 });
await db.connect();

let orgRes = await db.query('SELECT * FROM "Organization" WHERE slug=$1', ["zero-plus-security-lab"]);
if (orgRes.rowCount === 0) {
  orgRes = await db.query(
    'INSERT INTO "Organization" (id,name,slug,plan,"sizeProfile","isActive","createdAt","updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,$4,true,now(),now()) RETURNING *',
    ["Zero Plus Security Lab", "zero-plus-security-lab", "pro", "medium"],
  );
}
const org = orgRes.rows[0];

let ownerRes = await db.query('SELECT * FROM "User" WHERE email=$1', ["lab-owner@zero-plus-lab.test"]);
if (ownerRes.rowCount === 0) {
  ownerRes = await db.query(
    'INSERT INTO "User" (id,email,"fullName",role,"isActive","organizationId","tokenVersion","createdAt","updatedAt") VALUES (gen_random_uuid(),$1,$2,$3,true,$4,0,now(),now()) RETURNING *',
    ["lab-owner@zero-plus-lab.test", "Security Lab Owner", "OWNER", org.id],
  );
}
const owner = ownerRes.rows[0];

const permissions = JSON.parse(
  execSync(
    `node node_modules/tsx/dist/cli.mjs -e "import { PERMISSION_CATALOG } from './src/lib/permissions.ts'; console.log(JSON.stringify(PERMISSION_CATALOG));"`,
    { cwd: path.join(ROOT, "backend"), encoding: "utf8" },
  ).trim(),
);

const now = Math.floor(Date.now() / 1000);
const token = signJwt(
  { id: owner.id, email: owner.email, role: owner.role, organizationId: org.id, permissions, tokenVersion: owner.tokenVersion ?? 0, iat: now, exp: now + 3600 * 6 },
  backendEnv.JWT_SECRET,
);

let serverRes = await db.query('SELECT * FROM "Server" WHERE domain=$1', [LAB_DOMAIN]);
if (serverRes.rowCount === 0) {
  const res = await fetch(`${BACKEND_URL}/servers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ setupMode: "ORIGIN", domain: LAB_DOMAIN, originIp: "127.0.0.1", originPort: 5055, sslEnabled: false, mode: "PROTECT" }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`POST /servers failed (${res.status}): ${JSON.stringify(j)}`);
  serverRes = await db.query('SELECT * FROM "Server" WHERE id=$1', [j.data.id]);
}
const server = serverRes.rows[0];

await db.query('UPDATE "Server" SET "dnsVerified"=true, status=$2, "updatedAt"=now() WHERE id=$1', [server.id, "ONLINE"]);

await db.query(
  `INSERT INTO "Policy" (id,"organizationId","enableBehaviorTracking","behaviorSampleRate","behaviorUseBeacon","behaviorRequireConsent","behaviorCollectMouse","behaviorExcludedPaths","createdAt","updatedAt")
   VALUES (gen_random_uuid(),$1,true,100,true,false,true,ARRAY[]::text[],now(),now())
   ON CONFLICT ("organizationId") DO UPDATE SET "enableBehaviorTracking"=true,"behaviorSampleRate"=100,"behaviorUseBeacon"=true,"behaviorRequireConsent"=false,"behaviorCollectMouse"=true,"behaviorExcludedPaths"=ARRAY[]::text[],"updatedAt"=now()`,
  [org.id],
);

fs.writeFileSync(path.join(ROOT, ".workbuddy-ai/lab-token.txt"), token);
console.log(JSON.stringify({
  orgId: org.id,
  serverId: server.id,
  domain: server.domain,
  trackingId: server.trackingId,
  setupMode: server.setupMode,
}, null, 2));

await db.end();
