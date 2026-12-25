// security-lab/scripts/test-tracking-and-enable-behavior.mjs
// Enables behavior tracking via real Backend API, verifies the Gateway script endpoint
// returns active vs disabled JS, submits a contract-valid behavior batch via Nginx->Gateway,
// and records exact backend/AI behavior state.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const labState = JSON.parse(fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"));

const BACKEND_URL = "http://127.0.0.1:4000";
const DOMAIN = labState.domain;
const TRACKING_ID = labState.trackingId;

function httpReq({ port = 80, reqPath, method = "GET", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers,
        timeout: 10000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function main() {
  // 1) Enable behavior tracking via real PATCH /policies/me
  const patchRes = await fetch(`${BACKEND_URL}/policies/me`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${labState.jwtToken}`,
    },
    body: JSON.stringify({
      enableBehaviorTracking: true,
      behaviorSampleRate: 100,
      behaviorCollectMouse: true,
      behaviorUseBeacon: true,
      behaviorRequireConsent: false,
    }),
  });
  const patchJson = await patchRes.json();

  // Wait for Gateway policy cache TTL (10s) to expire so new policy is fetched
  await new Promise((r) => setTimeout(r, 11000));

  // 2) Fetch tracking script via Nginx -> Gateway
  const scriptPath = `/_falvex/behavior/script/${TRACKING_ID}`;
  const scriptRes = await httpReq({
    port: 80,
    reqPath: scriptPath,
    method: "GET",
    headers: {
      Host: DOMAIN,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0",
    },
  });

  const isActiveTracker = scriptRes.body.includes("window.__FALVEX_BEHAVIOR_CONFIG__=");
  const isDisableScript = scriptRes.body.includes("Max-Age=0") || scriptRes.body.includes("expires=Thu, 01 Jan 1970");

  // 3) Inspect what Backend /internal/gateway/servers/resolve actually returns (root cause check!)
  const envContent = fs.readFileSync(path.join(ROOT, "gateway/.env"), "utf8");
  const gwKeyMatch = envContent.match(/^GATEWAY_INTERNAL_SECRET=(.+)$/m);
  const gwKey = gwKeyMatch ? gwKeyMatch[1].trim().replace(/^["']|["']$/g, "") : "";
  const resolveRes = await httpReq({
    port: 4000,
    reqPath: `/internal/gateway/servers/resolve?host=${encodeURIComponent(DOMAIN)}`,
    method: "GET",
    headers: { "X-Gateway-Key": gwKey },
  });
  let resolveKeys = [];
  let hasPolicyField = false;
  try {
    const parsed = JSON.parse(resolveRes.body);
    resolveKeys = Object.keys(parsed.data || {});
    hasPolicyField = "policy" in (parsed.data || {});
  } catch {
    // ignore
  }

  // 4) Send a contract-valid behavior batch to POST /_falvex/behavior/submit via Nginx -> Gateway
  const payload = JSON.stringify({
    version: 1,
    trackingId: TRACKING_ID,
    sessionId: "lab-sess-0001-tracking-test",
    seq: 1,
    modality: "mouse",
    sentAt: new Date().toISOString(),
    events: [
      { type: "page_view", timestamp: new Date().toISOString(), data: { path: "/" } },
      { type: "click", timestamp: new Date().toISOString(), data: { path: "/", label: "button" } },
      { type: "scroll", timestamp: new Date().toISOString(), data: { path: "/", depth: 50 } },
    ],
  });

  const submitRes = await httpReq({
    port: 80,
    reqPath: "/_falvex/behavior/submit",
    method: "POST",
    headers: {
      Host: DOMAIN,
      "Content-Type": "text/plain;charset=UTF-8",
      "Content-Length": Buffer.byteLength(payload),
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0",
    },
    body: payload,
  });

  // 5) Check Gateway health behavior metrics
  const gwHealthRes = await fetch("http://127.0.0.1:3000/health");
  const gwHealth = await gwHealthRes.json();

  // 6) Check AI service behavior model status
  const aiEnv = fs.readFileSync(path.join(ROOT, "ai-service/.env"), "utf8");
  const aiTokenMatch = aiEnv.match(/^AI_INTERNAL_TOKEN=(.+)$/m);
  const aiToken = aiTokenMatch ? aiTokenMatch[1].trim().replace(/^["']|["']$/g, "") : "";
  const aiCheckRes = await fetch("http://127.0.0.1:8001/analyze", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AI-Token": aiToken,
    },
    body: JSON.stringify({
      phase: "pre_decision",
      org_id: labState.orgId,
      request_id: "behavior-check-001",
      session_id: "lab-sess-0001-tracking-test",
      ip: "198.51.100.55",
      path: "/",
      method: "GET",
    }),
  });
  const aiCheck = await aiCheckRes.json();

  const report = {
    timestamp: new Date().toISOString(),
    policyUpdate: {
      httpStatus: patchRes.status,
      enableBehaviorTracking: patchJson.data?.enableBehaviorTracking,
      behaviorSampleRate: patchJson.data?.behaviorSampleRate,
      behaviorCollectMouse: patchJson.data?.behaviorCollectMouse,
      behaviorUseBeacon: patchJson.data?.behaviorUseBeacon,
    },
    trackingScript: {
      url: `http://127.0.0.1${scriptPath}`,
      httpStatus: scriptRes.status,
      contentType: scriptRes.headers["content-type"] || null,
      bodyLength: scriptRes.body.length,
      isActiveTracker,
      isDisableScript,
      bodyPreview: scriptRes.body.slice(0, 220),
    },
    rootCauseCheck_serversResolve: {
      httpStatus: resolveRes.status,
      keysReturned: resolveKeys,
      hasPolicyField,
      note: hasPolicyField
        ? "Server resolve includes policy field"
        : "CONFIRMED DEFECT: /internal/gateway/servers/resolve does NOT return policy/behaviorSettings, so script.route.ts always falls back to disable.min.js!",
    },
    behaviorSubmit: {
      url: "http://127.0.0.1/_falvex/behavior/submit",
      httpStatus: submitRes.status,
    },
    gatewayBehaviorStatus: gwHealth.behavior || null,
    aiBehaviorState: {
      behavior: aiCheck.behavior || null,
      modelVersion: aiCheck.model_version || null,
    },
  };

  fs.writeFileSync(
    path.join(ROOT, "security-lab/results/tracking-verification.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error("Tracking verification failed:", err);
  process.exit(1);
});
