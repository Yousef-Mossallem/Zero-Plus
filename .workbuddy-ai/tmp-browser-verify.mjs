// Real-browser end-to-end verification of the Backend-generated tracking snippet.
// The browser loads the lab page through Nginx with the EXACT snippet returned by
// GET /behavior/servers/:id/snippet injected into <head>. Nothing is synthesized:
// the script URL, the tracker asset and the delivery path are all the real ones.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";

const ROOT = "D:/yprojects/FALVEX";
const require = createRequire(path.join(ROOT, "security-lab/package.json"));
const { chromium } = require("playwright");

const LAB_HOST = "falvex-lab.test";
const BASE = `http://${LAB_HOST}`;
const BACKEND = "http://127.0.0.1:4000";

const labState = JSON.parse(fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"));
const token = fs.readFileSync(path.join(ROOT, ".workbuddy-ai/lab-token.txt"), "utf8").trim();
const TRACKING_ID = labState.trackingId;
const SERVER_ID = labState.serverId;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decodeCookie(value) {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad) b64 += "=".repeat(4 - pad);
    return JSON.parse(zlib.gunzipSync(Buffer.from(b64, "base64")).toString("utf8"));
  } catch (e) {
    return { __decodeError: e.message };
  }
}

const out = { trackingId: TRACKING_ID, serverId: SERVER_ID };

// ---- 1. Fetch the Backend-generated snippet ----
const snipRes = await fetch(`${BACKEND}/behavior/servers/${SERVER_ID}/snippet`, {
  headers: { Authorization: `Bearer ${token}` },
});
const snipJson = await snipRes.json();
if (!snipJson?.data) {
  console.error("SNIPPET FAILED", snipRes.status, JSON.stringify(snipJson).slice(0, 400));
  process.exit(1);
}
const snip = snipJson.data;
out.snippet = {
  httpStatus: snipRes.status,
  scriptUrl: snip.scriptUrl,
  trackingId: snip.trackingId,
  enabled: snip.enabled,
  urlContainsTrackingId: snip.scriptUrl.includes(TRACKING_ID),
};

// ---- 2. Script delivery through Nginx ----
// Node cannot resolve falvex-lab.test; go through Nginx with an explicit Host.
const scriptUrlObj = new URL(snip.scriptUrl);
const scriptRes = await fetch(`http://127.0.0.1${scriptUrlObj.pathname}${scriptUrlObj.search}`, {
  headers: { Host: scriptUrlObj.hostname },
});
const scriptBody = await scriptRes.text();
out.scriptDelivery = {
  httpStatus: scriptRes.status,
  contentType: scriptRes.headers.get("content-type"),
  bytes: scriptBody.length,
  looksLikeJs: !scriptBody.trimStart().startsWith("{"),
  hasTrackingIdInBody: scriptBody.includes(TRACKING_ID),
};

// ---- 3. Real browser execution ----
const browser = await chromium.launch({
  args: [`--host-resolver-rules=MAP ${LAB_HOST} 127.0.0.1`],
});
const context = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await context.newPage();

const consoleErrors = [];
const scriptRequests = [];
const requestsWithCookie = [];
const submitRequests = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => consoleErrors.push(String(e)));
page.on("response", (r) => {
  if (r.url().includes("/_falvex/behavior/script")) {
    scriptRequests.push({ url: r.url(), status: r.status(), ct: r.headers()["content-type"] });
  }
  if (r.url().includes("/_falvex/behavior/submit")) {
    submitRequests.push({ url: r.url(), status: r.status() });
  }
});
page.on("request", (r) => {
  const c = r.headers()["cookie"];
  if (c && c.includes("__falvex_tid")) requestsWithCookie.push(r.url());
  if (r.url().includes("/_falvex/behavior/submit")) {
    submitRequests.push({ sent: true, method: r.method(), bytes: (r.postData() || "").length });
  }
});

// Inject the EXACT Backend snippet into the lab page.
await page.route("**/*", async (route) => {
  const req = route.request();
  if (req.resourceType() !== "document") return route.continue();
  // Node cannot resolve falvex-lab.test; go through Nginx with an explicit Host.
  const u = new URL(req.url());
  const upstream = await fetch(`http://127.0.0.1${u.pathname}${u.search}`, {
    headers: { Host: LAB_HOST, "User-Agent": req.headers()["user-agent"] || "" },
  });
  const ct = upstream.headers.get("content-type") || "";
  let body = await upstream.text();
  if (ct.includes("text/html")) {
    body = body.replace("</head>", `${snip.snippet}\n</head>`);
  }
  return route.fulfill({
    status: upstream.status,
    contentType: ct || "text/html; charset=utf-8",
    body,
  });
});

await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
await sleep(1500);

out.browser = {
  trackerActive: await page.evaluate(() => {
    const s = typeof Symbol === "function" && Symbol.for ? Symbol.for("falvex.behavior.tracker.active") : "__falvexBehaviorActive";
    return window[s] === true;
  }),
  sessionKeys: await page.evaluate(() => {
    const out = {};
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("__falvex_")) out[k] = sessionStorage.getItem(k);
    }
    return out;
  }),
  sampleDecision: await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem(`__falvex_${window.__FALVEX_BEHAVIOR_CONFIG__?.trackingId}_sample`)); }
    catch { return null; }
  }),
};

// Real interactions
await page.mouse.move(200, 200);
await page.mouse.move(400, 350);
await page.click("a[href='/catalog.html']", { timeout: 5000 }).catch(() => {});
await sleep(800);
await page.mouse.wheel(0, 600);
await sleep(600);
await page.mouse.wheel(0, 900);
await sleep(600);

// Force a flush by navigating (cookie transport needs a request)
await page.goto(`${BASE}/checkout.html`, { waitUntil: "networkidle" });
await sleep(1000);

const cookies = await context.cookies();
const falvex = cookies.find((c) => c.name === "__falvex_tid");
out.cookie = falvex
  ? { present: true, valueBytes: falvex.value.length, decoded: decodeCookie(falvex.value) }
  : { present: false };

out.transport = {
  scriptRequests,
  requestsWithCookie: requestsWithCookie.length,
  submitRequests,
  consoleErrors,
};

await browser.close();

fs.writeFileSync(path.join(ROOT, ".workbuddy-ai/browser-verify.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
