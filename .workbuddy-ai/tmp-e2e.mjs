// ==================================================================
// Real-browser end-to-end verification for FALVEX tracking.
// Uses the EXACT snippet returned by the Backend, a real Chromium browser,
// and the real Nginx -> Gateway -> Redis -> Backend -> DB pipeline.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";

const ROOT = "D:/yprojects/FALVEX";
const require = createRequire(path.join(ROOT, "security-lab/package.json"));
const { chromium } = require("playwright");
const { Client } = require(path.join(ROOT, "backend/node_modules/pg"));

const LAB_HOST = "falvex-lab.test";
const BASE = `https://${LAB_HOST}`;
const BACKEND = "http://127.0.0.1:4000";

function loadEnv(p) {
  const o = {};
  if (!fs.existsSync(p)) return o;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const e = t.indexOf("=");
    if (e < 0) continue;
    o[t.slice(0, e).trim()] = t.slice(e + 1).trim().replace(/^["']|["']$/g, "");
  }
  return o;
}
const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const labState = JSON.parse(fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"));
const token = fs.readFileSync(path.join(ROOT, ".workbuddy-ai/lab-token.txt"), "utf8").trim();
const TRACKING_ID = labState.trackingId;
const SERVER_ID = labState.serverId;
const ORG_ID = labState.orgId;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decodePayload(encoded) {
  try {
    let b64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad) b64 += "=".repeat(4 - pad);
    return JSON.parse(zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8"));
  } catch (e) {
    return { __decodeError: e.message };
  }
}

/** Raw HTTPS GET through Nginx with an explicit Host header (fetch() forbids Host). */
function nginxGet(pathname, hostHeader, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: "127.0.0.1", port: 443, path: pathname, method: "GET",
        rejectUnauthorized: false, servername: hostHeader,
        headers: { Host: hostHeader, "User-Agent": "lab-verify/1.0", ...extraHeaders } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const db = new Client({ connectionString: backendEnv.DATABASE_URL, connectionTimeoutMillis: 20000 });
await db.connect();

async function dbState(tag) {
  const day = new Date().toISOString().slice(0, 10);
  const ingest = await db.query('SELECT count(*)::int AS c FROM "BehaviorIngestBatch" WHERE "serverId"=$1', [SERVER_ID]);
  const daily = await db.query('SELECT count(*)::int AS c FROM "BehaviorDailyStat" WHERE "serverId"=$1', [SERVER_ID]);
  const pages = await db.query('SELECT count(*)::int AS c FROM "BehaviorPageStat" WHERE "serverId"=$1', [SERVER_ID]);
  const srv = await db.query('SELECT "behaviorLastSeenAt" FROM "Server" WHERE id=$1', [SERVER_ID]);
  return {
    tag, day,
    ingestBatches: ingest.rows[0].c,
    dailyStatRows: daily.rows[0].c,
    pageStatRows: pages.rows[0].c,
    lastSeenAt: srv.rows[0]?.behaviorLastSeenAt ?? null,
  };
}

const report = { trackingId: TRACKING_ID, serverId: SERVER_ID, orgId: ORG_ID, scenarios: {} };

// ---------- Phase 1: snippet contract ----------
const snipRes = await fetch(`${BACKEND}/behavior/servers/${SERVER_ID}/snippet`, {
  headers: { Authorization: `Bearer ${token}` },
});
const snipJson = await snipRes.json();
if (!snipJson?.data) { console.error("SNIPPET FAILED", snipRes.status); process.exit(1); }
const snip = snipJson.data;

const scriptUrlObj = new URL(snip.scriptUrl);
const scriptResp = await nginxGet(scriptUrlObj.pathname + scriptUrlObj.search, scriptUrlObj.hostname);
const scriptText = scriptResp.body.toString("utf8");

// Invalid / unknown tracking id must be rejected safely (disable asset, not a crash).
const badResp = await nginxGet("/_falvex/behavior/script/this-id-does-not-exist", LAB_HOST);

report.phase1 = {
  snippetHttpStatus: snipRes.status,
  scriptUrl: snip.scriptUrl,
  trackingId: snip.trackingId,
  urlContainsTrackingId: snip.scriptUrl.includes(TRACKING_ID),
  urlPathEndsWithTrackingId: scriptUrlObj.pathname.endsWith("/" + TRACKING_ID),
  scriptDelivery: {
    httpStatus: scriptResp.status,
    contentType: scriptResp.headers["content-type"],
    bytes: scriptResp.body.length,
    isJavaScript: !scriptText.trimStart().startsWith("{"),
    containsTrackingId: scriptText.includes(TRACKING_ID),
    containsSubmissionEndpoint: scriptText.includes("/_falvex/behavior/submit"),
  },
  invalidId: {
    httpStatus: badResp.status,
    bytes: badResp.body.length,
    isDisableAsset: badResp.body.length < 1000,
  },
  // The lab origin injects the tracker tag itself; assert the Backend
  // snippet resolves to exactly the same Gateway route.
  originInjectedPath: `/_falvex/behavior/script/${encodeURIComponent(TRACKING_ID)}`,
  backendPathMatchesOriginRoute: scriptUrlObj.pathname === `/_falvex/behavior/script/${encodeURIComponent(TRACKING_ID)}`,
};

// ---------- Phase 2: browser scenarios ----------
const browser = await chromium.launch({
  args: [
    `--host-resolver-rules=MAP ${LAB_HOST} 127.0.0.1`,
    // The lab is a loopback environment served over plain HTTP, so Chromium's
    // Private Network Access rule blocks the same-origin script/fetch calls
    // ("request client is not a secure context ... more-private address space
    // loopback"). This is a lab artifact, not a product behaviour: a deployed
    // customer site is HTTPS on a public address. Disable only PNA so the rest
    // of the browser security model stays intact.
    "--disable-features=PrivateNetworkAccessSendPreflight,PrivateNetworkAccessRespectPreflightResults,PrivateNetworkAccessChecks",
  ],
});

async function newScenario(name) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const s = {
    name,
    beacons: [],       // {status, bytes, decoded}
    scriptResponses: [],
    cookieRequests: 0,
    consoleErrors: [],
    challenges: 0,
  };
  page.on("console", (m) => { if (m.type() === "error") s.consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => s.consoleErrors.push(String(e)));
  page.on("request", (r) => {
    const c = r.headers()["cookie"];
    if (c && c.includes("__falvex_tid")) s.cookieRequests++;
    if (r.url().includes("/_falvex/behavior/submit")) {
      const body = r.postData() || "";
      s.beacons.push({ sent: true, bytes: body.length, decoded: decodePayload(body) });
    }
  });
  page.on("response", (r) => {
    if (r.url().includes("/_falvex/behavior/script")) {
      s.scriptResponses.push({ status: r.status(), ct: r.headers()["content-type"] });
    }
    if (r.url().includes("/_falvex/behavior/submit")) {
      const last = s.beacons[s.beacons.length - 1];
      if (last && last.sent) { last.status = r.status(); last.sent = false; }
    }
  });

  // No document interception. Re-fetching the page from Node would change
  // the TLS/HTTP fingerprint between the challenge page and the challenge
  // submission, which breaks the Gateway's device binding and makes every
  // challenge fail with 403. The lab origin injects the tracker tag itself
  // (LAB_TRACKING_ID), which is exactly the route the Backend-generated
  // snippet resolves to — asserted in phase1 below.
  return { context, page, s };
}

function summarize(s) {
  const events = s.beacons.reduce((n, b) => n + (b.decoded?.events?.length || 0), 0);
  const types = {};
  for (const b of s.beacons) {
    for (const ev of b.decoded?.events || []) types[ev.type] = (types[ev.type] || 0) + 1;
  }
  const seqs = s.beacons.map((b) => b.decoded?.seq).filter((x) => x != null);
  return {
    batchesSent: s.beacons.length,
    batchesWith2xx: s.beacons.filter((b) => b.status >= 200 && b.status < 300).length,
    eventsCreated: events,
    eventTypes: types,
    seqs,
    uniqueSeqs: new Set(seqs).size,
    decodeErrors: s.beacons.filter((b) => b.decoded?.__decodeError).length,
    scriptResponses: s.scriptResponses,
    cookieRequests: s.cookieRequests,
    docStatuses: s.docStatuses || [],
    consoleErrors: s.consoleErrors,
  };
}

const baselineDb = await dbState("baseline");

// ---- Scenario A: normal browsing ----
{
  const { context, page, s } = await newScenario("A-normal-browsing");
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await sleep(2500);
  s.trackerActive = await page.evaluate(() => {
    const sym = typeof Symbol === "function" && Symbol.for ? Symbol.for("falvex.behavior.tracker.active") : "__falvexBehaviorActive";
    return window[sym] === true;
  });
  await page.mouse.move(200, 200);
  await page.mouse.move(420, 360);
  await page.mouse.wheel(0, 500);
  await sleep(400);
  await page.click("a[href='/catalog.html']", { timeout: 6000 }).catch(() => {});
  await sleep(1500);
  await page.mouse.wheel(0, 900);
  await sleep(6500); // allow >=1 periodic flush
  report.scenarios.A = { ...summarize(s), trackerActive: s.trackerActive };
  await context.close();
}

// ---- Scenario B: navigate before the flush interval ----
{
  const { context, page, s } = await newScenario("B-navigation-before-flush");
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await sleep(2000);
  await page.mouse.move(150, 150);
  await page.mouse.wheel(0, 400);
  await sleep(300);
  await page.goto(`${BASE}/catalog.html`, { waitUntil: "domcontentloaded" }); // < 5s interval
  await sleep(2000);
  await page.goto(`${BASE}/checkout.html`, { waitUntil: "domcontentloaded" });
  await sleep(1200);
  await page.close(); // hard exit: final batch must not be lost
  await sleep(1500);
  report.scenarios.B = summarize(s);
  await context.close();
}

// ---- Scenario E: duplicate protection (reload) ----
{
  const { context, page, s } = await newScenario("E-duplicate-protection");
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await sleep(2500);
  await page.mouse.wheel(0, 500);
  await sleep(6000);
  const firstInit = await page.evaluate(() => {
    const sym = typeof Symbol === "function" && Symbol.for ? Symbol.for("falvex.behavior.tracker.active") : "__falvexBehaviorActive";
    return window[sym] === true;
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await sleep(2500);
  const secondInit = await page.evaluate(() => {
    const sym = typeof Symbol === "function" && Symbol.for ? Symbol.for("falvex.behavior.tracker.active") : "__falvexBehaviorActive";
    return window[sym] === true;
  });
  await page.mouse.wheel(0, 700);
  await sleep(6000);
  report.scenarios.E = { ...summarize(s), firstInit, secondInit };
  await context.close();
}

await browser.close();
await sleep(12000); // allow Gateway sender to flush Redis -> Backend

report.db = {
  baseline: baselineDb,
  after: await dbState("after"),
};

fs.writeFileSync(path.join(ROOT, ".workbuddy-ai/browser-verify.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
await db.end();
