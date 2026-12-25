// security-lab/scripts/tracking-delivery.mjs
// ==================================================================
// Phase B (delivery half) — proves that browser-generated behavior events
// actually traverse Gateway -> Redis -> Backend.
//
// Why a dedicated script:
//   The Gateway's clearance fast path (gateway/src/app.ts, step 5) forwards
//   cleared visitors to the origin WITHOUT calling ensureBehaviorAnalysis.
//   A cleared browser therefore never has its __falvex_tid cookie decoded.
//   To exercise the real collection path this script runs the browser with
//   the JS challenge disabled, so every navigation stays on the full
//   assessment path where behavior analysis does run.
//
// Policy is applied through the real Backend API and restored afterwards.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import {
  ROOT, ORG_ID, SERVER_ID, TRACKING_ID, LAB_HOST,
  getPolicy, patchPolicy, labPrisma, redisScan, sleep,
} from "./policy.mjs";

const require = createRequire(path.join(ROOT, "security-lab/package.json"));
const { chromium } = require("playwright");
const BASE = `http://${LAB_HOST}`;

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

async function main() {
  const runId = `deliv-${Date.now()}`;
  const report = {
    runId,
    startedAt: new Date().toISOString(),
    organizationId: ORG_ID,
    serverId: SERVER_ID,
    trackingId: TRACKING_ID,
    policyBefore: null,
    policyApplied: null,
    policyAfterRestore: null,
    navigation: [],
    cookieBatches: [],
    requestsCarryingCookie: [],
    execution: {},
    consoleErrors: [],
  };

  const before = await getPolicy();
  report.policyBefore = {
    enableJsChallenge: before.enableJsChallenge,
    challengeAllVisitors: before.challengeAllVisitors,
    enableBehaviorTracking: before.enableBehaviorTracking,
    behaviorSampleRate: before.behaviorSampleRate,
  };

  // Disable the JS challenge so the browser never obtains clearance and every
  // navigation stays on the full assessment path (where behavior runs).
  const applied = await patchPolicy({
    enableJsChallenge: false,
    challengeAllVisitors: false,
    enableBehaviorTracking: true,
    behaviorSampleRate: 100,
  });
  report.policyApplied = {
    httpStatus: applied.status,
    enableJsChallenge: applied.data.enableJsChallenge,
    enableBehaviorTracking: applied.data.enableBehaviorTracking,
    behaviorSampleRate: applied.data.behaviorSampleRate,
  };

  // The Gateway caches the resolved policy. Poll until a cookie-less request
  // is no longer answered with a JS challenge, otherwise the browser would
  // obtain clearance and immediately fall onto the clearance fast path.
  const http = await import("node:http");
  const probeStatus = () =>
    new Promise((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: 80,
          path: "/catalog.html",
          method: "GET",
          timeout: 15000,
          headers: {
            Host: LAB_HOST,
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        },
      );
      req.on("error", () => resolve(0));
      req.on("timeout", () => {
        req.destroy();
        resolve(0);
      });
      req.end();
    });

  report.policyPropagation = { attempts: 0, statuses: [] };
  for (let i = 0; i < 40; i++) {
    const st = await probeStatus();
    report.policyPropagation.attempts++;
    report.policyPropagation.statuses.push(st);
    if (st === 200) break;
    await sleep(1500);
  }

  const browser = await chromium.launch({
    headless: true,
    args: [`--host-resolver-rules=MAP ${LAB_HOST} 127.0.0.1`],
  });
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  page.on("console", (m) => {
    if (m.type() === "error") report.consoleErrors.push(m.text());
  });

  // Observe the cookie actually travelling on the wire.
  page.on("request", async (req) => {
    const url = req.url();
    if (!url.startsWith(BASE)) return;
    try {
      const h = await req.allHeaders();
      if ((h.cookie || "").includes("__falvex_tid=")) {
        report.requestsCarryingCookie.push({
          path: url.replace(BASE, "") || "/",
          method: req.method(),
        });
      }
    } catch {}
  });

  const steps = ["/", "/catalog.html", "/login.html", "/checkout.html", "/"];
  for (let i = 0; i < steps.length; i++) {
    const t0 = Date.now();
    const resp = await page.goto(`${BASE}${steps[i]}`, { waitUntil: "load", timeout: 30000 });
    report.navigation.push({
      path: steps[i],
      status: resp ? resp.status() : null,
      ms: Date.now() - t0,
    });
    await page.waitForTimeout(900);

    // Real input: pointer movement, wheel scrolling and a genuine click.
    await page.mouse.move(300, 240);
    await page.mouse.move(560, 420, { steps: 10 });
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(300);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(300);
    const btn = await page.$("#load-products, #checkout-btn, button");
    if (btn) {
      await btn.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
    }

    if (i === 1) {
      report.execution = await page.evaluate(() => {
        const c = window.__FALVEX_BEHAVIOR_CONFIG__;
        return {
          configPresent: typeof c === "object" && c !== null,
          config: c
            ? { enabled: c.enabled, trackingId: c.trackingId, sampleRate: c.sampleRate }
            : null,
          trackerTag: (() => {
            const el = document.querySelector('script[data-falvex-tracker="1"]');
            return el ? el.getAttribute("src") : null;
          })(),
        };
      });
    }
  }

  // Final flush so the last page's events reach the cookie, then one more
  // navigation so the Gateway actually receives that cookie.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(1200);
  const finalResp = await page.goto(`${BASE}/catalog.html`, { waitUntil: "load", timeout: 30000 });
  report.navigation.push({
    path: "/catalog.html (cookie-carrying)",
    status: finalResp ? finalResp.status() : null,
  });
  await page.waitForTimeout(1500);

  const cookies = await context.cookies();
  const tid = cookies.find((c) => c.name === "__falvex_tid");
  report.cookiePresent = Boolean(tid);
  if (tid) {
    report.cookieMeta = {
      domain: tid.domain, path: tid.path, httpOnly: tid.httpOnly,
      secure: tid.secure, sameSite: tid.sameSite, valueLength: tid.value.length,
    };
    const decoded = decodeCookie(tid.value);
    report.cookieBatches.push(decoded);
  }

  await browser.close();
  await sleep(4000); // allow the Gateway sender to flush to the Backend

  // ---- Delivery evidence ----
  report.gateway = await fetch("http://127.0.0.1:3000/health")
    .then((r) => r.json())
    .then((j) => j.behavior)
    .catch((e) => ({ error: e.message }));

  const behaviorKeys = redisScan("falvex:behavior:*");
  report.redis = { behaviorKeys, count: behaviorKeys.length };

  const prisma = await labPrisma();
  try {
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
    });
    report.backend = { batches, daily, pages, clicks, transitions, latest };
  } catch (e) {
    report.backend = { error: e.message };
  } finally {
    await prisma.$disconnect();
  }

  const events = report.cookieBatches.flatMap((b) => b.events ?? []);
  const byType = {};
  for (const e of events) byType[e.type] = (byType[e.type] || 0) + 1;
  report.counts = {
    browserEventsInFinalCookie: events.length,
    browserEventsByType: byType,
    sessionId: report.cookieBatches[0]?.sessionId ?? null,
    batchSeq: report.cookieBatches[0]?.seq ?? null,
    requestsCarryingCookie: report.requestsCarryingCookie.length,
    gatewayDeliveredBatches: report.gateway?.deliveredBatches ?? null,
    gatewayPendingBatches: report.gateway?.pendingBatches ?? null,
    redisBehaviorKeys: report.redis.count,
    backendIngestBatches: report.backend?.batches ?? null,
  };

  // ---- Restore policy ----
  const restored = await patchPolicy({
    enableJsChallenge: before.enableJsChallenge,
    challengeAllVisitors: before.challengeAllVisitors,
    enableBehaviorTracking: before.enableBehaviorTracking,
    behaviorSampleRate: before.behaviorSampleRate,
  });
  report.policyAfterRestore = {
    httpStatus: restored.status,
    enableJsChallenge: restored.data.enableJsChallenge,
    enableBehaviorTracking: restored.data.enableBehaviorTracking,
  };

  report.finishedAt = new Date().toISOString();

  const out = path.join(ROOT, "security-lab/results/tracking-delivery.json");
  if (fs.existsSync(out)) {
    fs.copyFileSync(out, path.join(ROOT, `security-lab/results/tracking-delivery.prev-${Date.now()}.json`));
  }
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error("tracking-delivery failed:", e);
  process.exit(1);
});
