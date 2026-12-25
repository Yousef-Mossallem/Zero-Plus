const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");

const HOST = process.env.LAB_ORIGIN_HOST || "127.0.0.1";
const PORT = Number(process.env.LAB_ORIGIN_PORT || 5055);
const PUBLIC_DIR = path.resolve(__dirname, "public");
const LAB_CONTROL_TOKEN = "falvex-e2e";
const TRACKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// Tracking id is resolved at request time: the E2E runner provisions a fresh
// tracking id per run and pushes it here through the lab-only runtime-config
// endpoint, so no historical id is ever baked into the fixture.
let runtimeTrackingId = (process.env.LAB_TRACKING_ID || "").trim();

function activeTrackingId() {
  const fromEnv = (process.env.LAB_TRACKING_ID || "").trim();
  return fromEnv || runtimeTrackingId || "";
}

const PRODUCTS = [
  {
    id: "p-1",
    name: "Cloud Router Pro",
    category: "networking",
    price: 249,
    badge: "Best seller",
    rating: 4.8,
    stock: 18,
    thumb: "CR",
    accent: "#2563eb",
    summary: "Wi-Fi 7 lab router with isolated guest VLANs and simple edge routing.",
    description:
      "A synthetic demonstration router used only inside the FALVEX local lab storefront. It ships with three isolated VLANs, local-only management, and no real network capabilities.",
    features: ["Wi-Fi 7 dual band", "3 isolated VLANs", "Local-only admin panel"],
  },
  {
    id: "p-2",
    name: "Edge Shield Appliance",
    category: "security",
    price: 499,
    badge: "Lab pick",
    rating: 4.7,
    stock: 9,
    thumb: "ES",
    accent: "#0f766e",
    summary: "Compact security appliance for demonstrating protected edge traffic.",
    description:
      "A synthetic edge appliance fixture for the lab storefront. It simulates a protective gateway in front of a small storefront and performs no real inspection.",
    features: ["Inline edge filtering", "Local event log", "Rack or desk mount"],
  },
  {
    id: "p-3",
    name: "Zero Trust Key",
    category: "auth",
    price: 79,
    badge: "New",
    rating: 4.6,
    stock: 42,
    thumb: "ZK",
    accent: "#7c3aed",
    summary: "Demo hardware key placeholder for passwordless sign-in flows.",
    description:
      "A harmless placeholder credential device used to exercise sign-in forms in the lab storefront. It contains no secrets and cannot authenticate anywhere.",
    features: ["USB-C and NFC placeholder", "Demo-only enrollment", "No stored credentials"],
  },
  {
    id: "p-4",
    name: "Lab Laptop 14",
    category: "compute",
    price: 1199,
    badge: "Workhorse",
    rating: 4.5,
    stock: 6,
    thumb: "L14",
    accent: "#b45309",
    summary: "14-inch synthetic laptop for realistic browsing sessions.",
    description:
      "A synthetic laptop fixture used for browsing and checkout journeys in the local lab storefront. It is a catalogue entry only and is never shipped.",
    features: ["14-inch display placeholder", "All-day battery placeholder", "Quiet fan profile"],
  },
  {
    id: "p-5",
    name: "Monitoring Sensor",
    category: "telemetry",
    price: 149,
    badge: "Eco",
    rating: 4.4,
    stock: 25,
    thumb: "MS",
    accent: "#be123c",
    summary: "Small telemetry sensor for the lab storefront's monitoring aisle.",
    description:
      "A synthetic monitoring sensor fixture for the local lab catalogue. It reports nothing and exists only to make browsing and search interactions realistic.",
    features: ["Temperature and humidity placeholder", "Local display", "Demo-only readings"],
  },
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function injectTrackerIfHtml(content, contentType) {
  if (!contentType.startsWith("text/html")) return content;
  const trackingId = activeTrackingId();
  let html = content.toString("utf8");
  if (trackingId) {
    // Keep the lab fixture's declared tracking id in sync with the freshly
    // provisioned server so the loader never requests a stale tracking id.
    html = html.replace(
      /<meta\s+name="falvex-tracking-id"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="falvex-tracking-id" content="${trackingId}">`,
    );
  }
  if (!trackingId) return Buffer.from(html, "utf8");
  if (html.includes("/_falvex/behavior/script/")) {
    return Buffer.from(html, "utf8");
  }
  // Only inject directly when the page does not use the lab loader fixture.
  if (html.includes("/falvex-tracker-loader.js")) {
    return Buffer.from(html, "utf8");
  }
  const scriptTag = `<script src="/_falvex/behavior/script/${encodeURIComponent(trackingId)}" async></script>`;
  return Buffer.from(
    html.includes("</body>")
      ? html.replace("</body>", `  ${scriptTag}\n</body>`)
      : html + `\n${scriptTag}\n`,
    "utf8",
  );
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Lab-Origin": "falvex-fake-origin",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function filterProducts({ q = "", category = "" }) {
  const query = q.trim().toLowerCase();
  const cat = category.trim().toLowerCase();
  return PRODUCTS.filter((p) => {
    const matchesCategory = !cat || cat === "all" || p.category.toLowerCase() === cat;
    const matchesQuery =
      !query ||
      p.name.toLowerCase().includes(query) ||
      p.category.toLowerCase().includes(query) ||
      p.summary.toLowerCase().includes(query);
    return matchesCategory && matchesQuery;
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = reqUrl.pathname;

  // Lab fixture: simulate the site's first-party device-identity cookie.
  // The Gateway reads `falvex_fp` (header or cookie) as the visitor device
  // fingerprint; without it every lab visitor from 127.0.0.1 collapses to one
  // identity. Each fresh browser context gets its own opaque lab fp id.
  if (!/(?:^|;\s*)falvex_fp=/.test(req.headers.cookie || "")) {
    const visitorFp = `labfp_${crypto.randomBytes(10).toString("hex")}`;
    res.setHeader("Set-Cookie", `falvex_fp=${visitorFp}; Path=/; Max-Age=86400; SameSite=Lax`);
  }

  if (pathname === "/health") {
    return sendJson(res, 200, {
      status: "ok",
      service: "falvex-lab-origin",
      host: HOST,
      port: PORT,
      trackingConfigured: Boolean(activeTrackingId()),
      timestamp: new Date().toISOString(),
    });
  }

  // Lab-only control endpoint used by the E2E runner to point this fixture at
  // the tracking id provisioned for the current run. It is not part of the
  // storefront contract and refuses requests without the lab control header.
  if (pathname === "/__lab/runtime-config") {
    if (req.headers["x-lab-control"] !== LAB_CONTROL_TOKEN) {
      return sendJson(res, 403, { ok: false, error: "LAB_CONTROL_REQUIRED" });
    }
    if (req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        trackingConfigured: Boolean(activeTrackingId()),
        trackingIdLength: activeTrackingId().length,
      });
    }
    if (req.method !== "POST") {
      return sendJson(res, 405, { ok: false, error: "METHOD_NOT_ALLOWED" });
    }
    const raw = await readBody(req);
    let payload = null;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      return sendJson(res, 400, { ok: false, error: "INVALID_JSON" });
    }
    const trackingId = typeof payload?.trackingId === "string" ? payload.trackingId.trim() : "";
    if (!TRACKING_ID_PATTERN.test(trackingId)) {
      return sendJson(res, 400, { ok: false, error: "INVALID_TRACKING_ID" });
    }
    runtimeTrackingId = trackingId;
    return sendJson(res, 200, {
      ok: true,
      trackingConfigured: true,
      trackingId,
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname === "/api/products") {
    if (req.method !== "GET") {
      return sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    }
    const q = reqUrl.searchParams.get("q") || "";
    const category = reqUrl.searchParams.get("category") || "";
    const items = filterProducts({ q, category });
    return sendJson(res, 200, {
      ok: true,
      count: items.length,
      items,
      forwardedHeadersPresent: {
        xFalvexProtected: req.headers["x-falvex-protected"] || null,
        xFalvexRequestId: req.headers["x-falvex-request-id"] || null,
        xForwardedFor: req.headers["x-forwarded-for"] || null,
      },
    });
  }

  if (pathname === "/api/search") {
    if (req.method !== "GET") {
      return sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
    }
    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const category = reqUrl.searchParams.get("category") || "";
    const matches = filterProducts({ q, category });
    return sendJson(res, 200, {
      ok: true,
      query: q,
      count: matches.length,
      results: matches,
    });
  }

  if (pathname === "/api/login" && req.method === "POST") {
    await readBody(req);
    return sendJson(res, 200, {
      ok: true,
      simulated: true,
      message: "Harmless lab login simulation accepted (no real auth).",
    });
  }

  if (pathname === "/api/checkout" && req.method === "POST") {
    const raw = await readBody(req);
    let payload = null;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = null;
    }
    return sendJson(res, 200, {
      ok: true,
      simulated: true,
      orderId: "LAB-ORDER-0001",
      receivedItems: Array.isArray(payload?.items) ? payload.items.length : 1,
      message: "Harmless lab checkout simulation completed.",
    });
  }

  if (pathname === "/api/echo-headers") {
    const forwardedHeadersPresent = {
      xFalvexProtected: req.headers["x-falvex-protected"] || null,
      xFalvexRequestId: req.headers["x-falvex-request-id"] || null,
      xForwardedFor: req.headers["x-forwarded-for"] || null,
    };
    return sendJson(res, 200, {
      ok: true,
      method: req.method,
      path: pathname,
      hasTrackingCookie: String(req.headers.cookie || "").includes("__falvex_tid"),
      ...forwardedHeadersPresent,
      forwardedHeadersPresent,
    });
  }

  if (pathname === "/api/support" && req.method === "POST") {
    const raw = await readBody(req);
    let payload = null;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return sendJson(res, 400, { ok: false, error: "INVALID_JSON" });
    }
    const name = String(payload.name || "").trim();
    const email = String(payload.email || "").trim();
    const message = String(payload.message || "").trim();
    const topic = String(payload.topic || "general").trim() || "general";
    if (!name) {
      return sendJson(res, 400, { ok: false, error: "NAME_REQUIRED", field: "name" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { ok: false, error: "INVALID_EMAIL", field: "email" });
    }
    if (!message) {
      return sendJson(res, 400, { ok: false, error: "MESSAGE_REQUIRED", field: "message" });
    }
    return sendJson(res, 200, {
      ok: true,
      simulated: true,
      ticketId: "LAB-SUPPORT-0001",
      topic,
      message: "Harmless lab support request accepted.",
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { ok: false, error: "Method Not Allowed" });
  }

  const safePath = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.resolve(path.join(PUBLIC_DIR, safePath));
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  }

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    const raw = fs.readFileSync(resolved);
    const body = injectTrackerIfHtml(raw, contentType);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.length,
      "X-Lab-Origin": "falvex-fake-origin",
      "Cache-Control":
        ext === ".css" || ext === ".js" ? "public, max-age=300" : "no-store",
    });
    return res.end(req.method === "HEAD" ? undefined : body);
  }

  return sendJson(res, 404, { ok: false, error: "Not Found", path: pathname });
});

server.listen(PORT, HOST, () => {
  console.log(
    `[LabOrigin] FALVEX fake origin listening on http://${HOST}:${PORT} (private local lab only)`,
  );
});
