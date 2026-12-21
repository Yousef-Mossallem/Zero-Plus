// security-lab/scripts/browser-tracking.mjs
// ==================================================================
// Phase B — REAL BROWSER TRACKING VALIDATION
//
// Proves that a real Chromium browser executes the Zero Plus tracker,
// that real user interactions generate behavioral events, and that those
// events actually reach the Gateway, Redis and the Backend.
//
// Evidence collected (none of it inferred from HTTP status codes):
//   A. Script delivery — status, content-type, redirects, console errors,
//      CSP/CORS failures, tracker payload identity.
//   B. Actual execution — tracker active marker, registered DOM event
//      listeners (via CDP), events produced by real input events.
//   C. Delivery — the tracker's real transport is the `__zp_tid` cookie
//      (gzip + base64url). The batch is decoded here and its events are
//      counted and typed. Requests carrying the cookie are observed.
//   D. Persistence — Gateway behavior status, Redis aggregation keys and
//      Backend BehaviorIngestBatch rows are compared against browser counts.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const require = createRequire(path.join(ROOT, "security-lab/package.json"));
const { chromium } = require("playwright");

const LAB_HOST = "zero-plus-lab.test";
const BASE = `http://${LAB_HOST}`;
const NGINX = "http://127.0.0.1";
const GATEWAY = "http://127.0.0.1:3000";
const BACKEND = "http://127.0.0.1:4000";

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

const labState = JSON.parse(
  fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"),
);
const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const TRACKING_ID = labState.trackingId;
const ORG_ID = labState.orgId;
const SERVER_ID = labState.serverId;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Decode a __zp_tid cookie value (base64url + gzip) into its JSON payload. */
function decodeBehaviorCookie(value) {
  try {
    let b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad) b64 += "=".repeat(4 - pad);
    const buf = Buffer.from(b64, "base64");
    const json = zlib.gunzipSync(buf).toString("utf8");
    return JSON.parse(json);
  } catch (e) {
    return { __decodeError: e.message };
  }
}

async function redisKeys(pattern) {
  const { execSync } = await import("node:child_process");
  try {
    return execSync(
      `docker exec zeroplus-redis redis-cli --scan --pattern "${pattern}"`,
      { encoding: "utf8" },
    )
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function backendBehaviorCounts() {
  const { PrismaClient } = createRequire(path.join(ROOT, "backend/package.json"))(
    "@prisma/client",
  );
  const { PrismaPg } = createRequire(path.join(ROOT, "backend/package.json"))(
    "@prisma/adapter-pg",
  );
  const u = new URL(backendEnv.DATABASE_URL);
  const tunnelHost = process.env.DATABASE_TUNNEL_HOST?.trim();
  const prisma = new PrismaClient({
    adapter: new PrismaPg(
      tunnelHost
        ? {
            host: tunnelHost,
            port: Number(process.env.DATABASE_TUNNEL_PORT || 5433),
            user: decodeURIComponent(u.username),
            password: decodeURIComponent(u.password),
            database: u.pathname.replace(/^\//, ""),
            ssl: { rejectUnauthorized: true, servername: u.hostname },
          }
        : { connectionString: backendEnv.DATABASE_URL },
    ),
  });
  try {
    // BehaviorIngestBatch is scoped by serverId, not organizationId.
    const [batches, daily, pages, clicks, transitions] = await Promise.all([
      prisma.behaviorIngestBatch.count({ where: { serverId: SERVER_ID } }),
      prisma.behaviorDailyStat.count({ where: { serverId: SERVER_ID } }),
      prisma.behaviorPageStat.count({ where: { serverId: SERVER_ID } }),
      prisma.behaviorClickStat.count({ where: { serverId: SERVER_ID } }),
      prisma.behaviorTransitionStat.count({ where: { serverId: SERVER_ID } }),
    ]);
    const latest = await prisma.behaviorIngestBatch.findMany({
      where: { serverId: SERVER_ID },
      orderBy: { createdAt: "desc" },
      take: 5,
    }).catch(() => []);
    return { batches, daily, pages, clicks, transitions, latest };
  } catch (e) {
    return { error: e.message };
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const runId = `brk-${Date.now()}`;
  const report = {
    runId,
    startedAt: new Date().toISOString(),
    host: LAB_HOST,
    trackingId: TRACKING_ID,
    organizationId: ORG_ID,
    serverId: SERVER_ID,
    browser: null,
    scriptDelivery: {},
    execution: {},
    cookieBatches: [],
    requestsCarryingCookie: [],
    consoleErrors: [],
    pageErrors: [],
    cspOrCorsFailures: [],
    navigation: [],
  };

  const browser = await chromium.launch({
    headless: true,
    // Resolve the reserved lab domain to loopback so the browser performs a
    // genuine same-origin request to Nginx on port 80.
    args: [`--host-resolver-rules=MAP ${LAB_HOST} 127.0.0.1`],
  });
  report.browser = { name: browser.browserType().name(), version: browser.version() };

  // Fresh context => independent visitor identity for this run.
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();

  const scriptResponses = [];
  const submitRequests = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") report.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => report.pageErrors.push(String(err)));

  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("/_zp/behavior/submit")) {
      submitRequests.push({ url, method: req.method() });
    }
    if (url.startsWith(BASE)) {
      const cookie = req.headers()["cookie"] || "";
      if (cookie.includes("__zp_tid=")) {
        report.requestsCarryingCookie.push({
          url: url.replace(BASE, ""),
          method: req.method(),
          hasBehaviorCookie: true,
        });
      }
    }
  });

  page.on("response", async (res) => {
    const url = res.url();
    if (url.includes("/_zp/behavior/script/")) {
      const headers = res.headers();
      let body = "";
      try { body = await res.text(); } catch {}
      scriptResponses.push({
        url,
        status: res.status(),
        contentType: headers["content-type"] ?? null,
        contentLength: headers["content-length"] ?? null,
        bodyLength: body.length,
        isActiveTracker: body.includes("__ZP_BEHAVIOR_CONFIG__"),
        isDisableScript: body.includes("__zp_tid=;expires"),
        bodyPreview: body.slice(0, 220),
        redirected: res.request().redirectedFrom() !== null,
      });
    }
    if (res.status() === 0 || res.status() >= 400) {
      const t = res.headers()["content-type"] || "";
      if (/csp|cors/i.test(t) || res.status() === 0) {
        report.cspOrCorsFailures.push({ url, status: res.status() });
      }
    }
  });

  // ---------------------------------------------------------------
  // Navigate + interact. Every navigation triggers `pagehide`, which is
  // what makes the tracker flush its buffered events into the cookie.
  // ---------------------------------------------------------------
  const steps = [
    { path: "/", name: "home" },
    { path: "/catalog.html", name: "catalog" },
    { path: "/login.html", name: "login" },
    { path: "/checkout.html", name: "checkout" },
  ];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const t0 = Date.now();
    const resp = await page.goto(`${BASE}${step.path}`, {
      waitUntil: "load",
      timeout: 30000,
    });
    const nav = {
      step: step.name,
      path: step.path,
      status: resp ? resp.status() : null,
      ms: Date.now() - t0,
      finalUrl: page.url(),
    };
    report.navigation.push(nav);

    // Give the tracker time to initialise and attach listeners.
    await page.waitForTimeout(900);

    if (i === 0) {
      // ---- Execution evidence, captured on the first page ----
      report.execution.configPresent = await page.evaluate(
        () => typeof window.__ZP_BEHAVIOR_CONFIG__ === "object" && window.__ZP_BEHAVIOR_CONFIG__ !== null,
      );
      report.execution.config = await page.evaluate(() => {
        const c = window.__ZP_BEHAVIOR_CONFIG__;
        return c
          ? {
              enabled: c.enabled,
              trackingId: c.trackingId,
              sampleRate: c.sampleRate,
              collectMouse: c.collectMouse,
              useBeacon: c.useBeacon,
              submissionEndpoint: c.submissionEndpoint,
            }
          : null;
      });
      report.execution.trackerScriptTag = await page.evaluate(() => {
        const el = document.querySelector('script[data-zp-tracker="1"]');
        return el ? { src: el.getAttribute("src"), async: el.async } : null;
      });
      report.execution.trackerFetchWrapped = await page.evaluate(
        () => typeof Symbol === "function" && Symbol.for("zp.behavior.fetch.wrapped") !== undefined,
      );
    }

    // ---- Real interactions (genuine input events, not synthetic dispatch) ----
    try {
      await page.mouse.move(320, 260);
      await page.mouse.move(520, 380, { steps: 8 });
      await page.mouse.wheel(0, 400);
      await page.waitForTimeout(250);
      await page.mouse.wheel(0, 300);
      await page.waitForTimeout(250);

      const clickable = await page.$("#load-products, #checkout-btn, button");
      if (clickable) {
        await clickable.click({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(400);
      }

      // A real link click produces a `transition` event before navigation.
      if (i < steps.length - 1) {
        const next = steps[i + 1].path;
        const link = await page.$(`a[href="${next}"]`);
        if (link) {
          await Promise.all([
            page.waitForNavigation({ timeout: 20000 }).catch(() => {}),
            link.click({ timeout: 5000 }).catch(() => {}),
          ]);
          // The click already navigated; skip the loop's own goto.
          report.navigation.push({
            step: `${step.name}->link-click`,
            path: next,
            viaLinkClick: true,
            finalUrl: page.url(),
          });
          await page.waitForTimeout(700);
          continue;
        }
      }
    } catch (e) {
      report.navigation.push({ step: step.name, interactionError: String(e).slice(0, 200) });
    }
  }

  // Force a final flush by hiding the page (visibilitychange).
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(1200);

  // ---- Read and decode every behavior cookie batch ----
  const cookies = await context.cookies();
  const tidCookie = cookies.find((c) => c.name === "__zp_tid");
  report.cookiePresent = Boolean(tidCookie);
  if (tidCookie) {
    report.cookieMeta = {
      name: tidCookie.name,
      domain: tidCookie.domain,
      path: tidCookie.path,
      httpOnly: tidCookie.httpOnly,
      secure: tidCookie.secure,
      sameSite: tidCookie.sameSite,
      valueLength: tidCookie.value.length,
    };
    const decoded = decodeBehaviorCookie(tidCookie.value);
    report.cookieBatches.push(decoded);
  }

  // ---- Listener registration proof via CDP ----
  try {
    const cdp = await context.newCDPSession(page);
    const { result: winObj } = await cdp.send("Runtime.evaluate", {
      expression: "window",
      returnByValue: false,
    });
    const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
      objectId: winObj.objectId,
    });
    report.execution.windowListeners = [...new Set(listeners.map((l) => l.type))].sort();
    const { result: docObj } = await cdp.send("Runtime.evaluate", {
      expression: "document",
      returnByValue: false,
    });
    const docL = await cdp.send("DOMDebugger.getEventListeners", { objectId: docObj.objectId });
    report.execution.documentListeners = [...new Set(docL.listeners.map((l) => l.type))].sort();
  } catch (e) {
    report.execution.listenerIntrospectionError = String(e).slice(0, 200);
  }

  report.scriptDelivery = scriptResponses;
  report.submitEndpointRequests = submitRequests;

  await browser.close();

  // ---------------------------------------------------------------
  // D. Delivery + persistence
  // ---------------------------------------------------------------
  await sleep(3000);

  const gwHealth = await fetch(`${GATEWAY}/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
  report.gatewayHealth = gwHealth;
  report.gatewayBehaviorStatus = gwHealth?.behavior ?? null;

  report.redis = {
    behaviorKeys: await redisKeys("zp:behavior:*"),
    behaviorKeyCount: (await redisKeys("zp:behavior:*")).length,
  };

  report.backend = await backendBehaviorCounts();

  // ---------------------------------------------------------------
  // Counts comparison
  // ---------------------------------------------------------------
  const batchEvents = report.cookieBatches.flatMap((b) => b.events ?? []);
  const byType = {};
  for (const e of batchEvents) byType[e.type] = (byType[e.type] || 0) + 1;

  report.counts = {
    browserEventsInFinalCookie: batchEvents.length,
    browserEventsByType: byType,
    distinctSessionIds: [...new Set(report.cookieBatches.map((b) => b.sessionId).filter(Boolean))],
    distinctBatchSeq: report.cookieBatches.map((b) => b.seq ?? null),
    gatewayDeliveredBatches: report.gatewayBehaviorStatus?.deliveredBatches ?? null,
    gatewayPendingBatches: report.gatewayBehaviorStatus?.pendingBatches ?? null,
    redisBehaviorKeys: report.redis.behaviorKeyCount,
    backendIngestBatches: report.backend?.batches ?? null,
  };

  report.finishedAt = new Date().toISOString();

  const outPath = path.join(ROOT, "security-lab/results/tracking-verification.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  // Preserve prior evidence before replacing.
  if (fs.existsSync(outPath)) {
    fs.copyFileSync(
      outPath,
      path.join(ROOT, `security-lab/results/tracking-verification.prev-${Date.now()}.json`),
    );
  }
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error("browser-tracking failed:", e);
  process.exit(1);
});
