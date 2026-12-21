// security-lab/scripts/collect-health.mjs
// Phase A — baseline service health with REAL responses (not container status).
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  ROOT, ORG_ID, SERVER_ID, TRACKING_ID, LAB_HOST,
  BACKEND_URL, GATEWAY_URL, NGINX_URL, AI_URL,
  aiEnv, backendEnv, labPrisma, redisCli, sleep,
} from "./policy.mjs";

const results = {};

async function probe(name, url, opts = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, opts);
    const ms = performance.now() - t0;
    let body = null;
    try { body = await res.json(); } catch { try { body = await res.text(); } catch {} }
    results[name] = {
      ok: res.status >= 200 && res.status < 300,
      httpStatus: res.status,
      responseTimeMs: Number(ms.toFixed(2)),
      url,
      body: typeof body === "string" ? body.slice(0, 200) : body,
    };
  } catch (e) {
    results[name] = { ok: false, error: e.message, url };
  }
}

async function main() {
  // ---- Redis ----
  try {
    results.redis = {
      ok: redisCli("PING") === "PONG",
      ping: redisCli("PING"),
      dbsize: Number(redisCli("DBSIZE")),
      infoServer: redisCli("INFO server").split("\n").filter((l) => /redis_version|os|arch/.test(l)).slice(0, 4),
    };
  } catch (e) {
    results.redis = { ok: false, error: e.message };
  }

  // ---- PostgreSQL / Prisma (through the lab tunnel) ----
  try {
    const prisma = await labPrisma();
    const t0 = performance.now();
    const [orgs, servers, policies, events] = await Promise.all([
      prisma.organization.count(),
      prisma.server.count(),
      prisma.policy.count(),
      prisma.securityEvent.count(),
    ]);
    results.postgresPrisma = {
      ok: true,
      queryTimeMs: Number((performance.now() - t0).toFixed(2)),
      counts: { organizations: orgs, servers, policies, securityEvents: events },
      note: "Connected through the lab DB tunnel; direct TLS to the database host is blocked on this network.",
    };
    await prisma.$disconnect();
  } catch (e) {
    results.postgresPrisma = { ok: false, error: e.message };
  }

  // ---- HTTP services ----
  await probe("origin", "http://127.0.0.1:5055/health");
  await probe("aiHealth", `${AI_URL}/health`);
  await probe("aiReady", `${AI_URL}/ready`);
  await probe("backendHealth", `${BACKEND_URL}/health`);
  await probe("gatewayHealth", `${GATEWAY_URL}/health`);
  await probe("gatewayReady", `${GATEWAY_URL}/ready`);
  await probe("nginxHealth", `${NGINX_URL}/nginx-health`);

  // ---- Nginx -> Gateway -> Origin end-to-end ----
  let e2e = {};
  try {
    const out = execSync(
      `curl -s --noproxy '*' -i --max-time 20 ` +
        `-H "Host: ${LAB_HOST}" -H "User-Agent: Mozilla/5.0 Chrome/131.0" ` +
        `"${NGINX_URL}/api/products"`,
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const head = out.split(/\r?\n\r?\n/)[0] || "";
    e2e = {
      status: Number((head.match(/^HTTP\/[\d.]+\s+(\d+)/m) || [])[1] || 0),
      body: out.slice(head.length),
    };
  } catch (e) {
    e2e = { error: e.message };
  }
  results.nginxToGatewayToOrigin = {
    // A 401 means the Gateway answered with a JS challenge: the request did
    // reach Nginx -> Gateway. Only a 502/0 indicates a broken upstream path.
    reachedGateway: e2e.status !== 0 && e2e.status !== 502,
    httpStatus: e2e.status ?? null,
    isOriginResponse: String(e2e.body || "").includes("Cloud Router Pro"),
    note:
      e2e.status === 401
        ? "Gateway answered with a JS challenge (expected while enableJsChallenge=true)."
        : e2e.status === 200
          ? "Origin content returned through Nginx -> Gateway -> Origin."
          : "Unexpected status.",
    error: e2e.error ?? null,
  };

  // ---- Service-to-service auth: Gateway -> Backend policy resolve ----
  results.internalAuth = {};
  try {
    const key = (() => {
      const env = fs.readFileSync(path.join(ROOT, "backend/.env"), "utf8");
      const m = env.match(/^GATEWAY_SECRET\s*=\s*(.+)$/m);
      return m ? m[1].trim().replace(/^["']|["']$/g, "") : null;
    })();
    const r = await fetch(
      `${BACKEND_URL}/internal/gateway/policies/resolve?host=${encodeURIComponent(LAB_HOST)}`,
      { headers: { "X-Gateway-Key": key } },
    );
    const j = await r.json().catch(() => null);
    results.internalAuth.gatewayKey = {
      ok: r.status === 200 && j?.success === true,
      httpStatus: r.status,
      message: j?.message ?? null,
    };
  } catch (e) {
    results.internalAuth.gatewayKey = { ok: false, error: e.message };
  }

  // ---- AI model readiness for the lab org ----
  try {
    const r = await fetch(`${AI_URL}/admin/provision/${ORG_ID}/status`, {
      headers: { "X-Admin-Key": aiEnv.ADMIN_API_KEY },
    });
    results.aiModel = { ok: r.status === 200, httpStatus: r.status, body: await r.json() };
  } catch (e) {
    results.aiModel = { ok: false, error: e.message };
  }
  try {
    const r = await fetch(`${AI_URL}/admin/behavior/${ORG_ID}/status`, {
      headers: { "X-Admin-Key": aiEnv.ADMIN_API_KEY },
    });
    results.aiBehavior = { ok: r.status === 200, httpStatus: r.status, body: await r.json() };
  } catch (e) {
    results.aiBehavior = { ok: false, error: e.message };
  }

  // ---- Organization model status in the database ----
  try {
    const prisma = await labPrisma();
    const org = await prisma.organization.findUnique({
      where: { id: ORG_ID },
      select: { id: true, name: true, slug: true, sizeProfile: true, aiModelStatus: true, aiModelReadyAt: true },
    });
    const server = await prisma.server.findUnique({
      where: { id: SERVER_ID },
      select: { id: true, domain: true, trackingId: true, status: true, mode: true, setupMode: true, originIp: true, originPort: true, dnsVerified: true },
    });
    results.organization = org;
    results.server = server;
    await prisma.$disconnect();
  } catch (e) {
    results.organization = { error: e.message };
  }

  // ---- Nginx upstream health ----
  try {
    results.nginxUpstream = {
      containerStatus: execSync("docker inspect -f '{{.State.Health.Status}}' zero-plus-nginx", { encoding: "utf8" }).trim(),
      upstream: "zero_plus_gateway -> gateway:3000",
    };
  } catch (e) {
    results.nginxUpstream = { error: e.message };
  }

  const report = {
    collectedAt: new Date().toISOString(),
    scope: "Local Zero Plus security lab only.",
    ...results,
  };

  const out = path.join(ROOT, "security-lab/results/service-health.json");
  if (fs.existsSync(out)) {
    fs.copyFileSync(out, path.join(ROOT, `security-lab/results/service-health.prev-${Date.now()}.json`));
  }
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error("collect-health failed:", e);
  process.exit(1);
});
