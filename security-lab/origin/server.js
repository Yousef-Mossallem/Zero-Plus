const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const HOST = process.env.LAB_ORIGIN_HOST || "127.0.0.1";
const PORT = Number(process.env.LAB_ORIGIN_PORT || 5055);
const TRACKING_ID = process.env.LAB_TRACKING_ID || "";
const PUBLIC_DIR = path.join(__dirname, "public");

const PRODUCTS = [
  { id: "p-1", name: "Cloud Router Pro", category: "networking", price: 249 },
  { id: "p-2", name: "Edge Shield Appliance", category: "security", price: 499 },
  { id: "p-3", name: "Zero Trust Key", category: "auth", price: 79 },
  { id: "p-4", name: "Lab Laptop 14", category: "compute", price: 1199 },
  { id: "p-5", name: "Monitoring Sensor", category: "telemetry", price: 149 },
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
  const activeTrackingId = process.env.LAB_TRACKING_ID || TRACKING_ID;
  if (!activeTrackingId) return content;
  const html = content.toString("utf8");
  const scriptTag = `<script src="/_zp/behavior/script/${encodeURIComponent(activeTrackingId)}" async></script>`;
  if (html.includes("/_zp/behavior/script/")) return content;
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
    "X-Lab-Origin": "zero-plus-fake-origin",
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

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = reqUrl.pathname;

  if (pathname === "/health") {
    return sendJson(res, 200, {
      status: "ok",
      service: "zero-plus-lab-origin",
      host: HOST,
      port: PORT,
      trackingConfigured: Boolean(process.env.LAB_TRACKING_ID || TRACKING_ID),
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname === "/api/products") {
    return sendJson(res, 200, {
      ok: true,
      count: PRODUCTS.length,
      items: PRODUCTS,
      forwardedHeadersPresent: {
        xZeroPlusProtected: req.headers["x-zeroplus-protected"] || null,
        xZeroPlusRequestId: req.headers["x-zeroplus-request-id"] || null,
        xForwardedFor: req.headers["x-forwarded-for"] || null,
      },
    });
  }

  if (pathname === "/api/search") {
    const q = (reqUrl.searchParams.get("q") || "").trim().toLowerCase();
    const matches = q
      ? PRODUCTS.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.category.toLowerCase().includes(q),
        )
      : PRODUCTS;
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
    await readBody(req);
    return sendJson(res, 200, {
      ok: true,
      simulated: true,
      orderId: "LAB-ORDER-0001",
      message: "Harmless lab checkout simulation completed.",
    });
  }

  if (pathname === "/api/echo-headers") {
    return sendJson(res, 200, {
      ok: true,
      method: req.method,
      path: pathname,
      hasTrackingCookie: String(req.headers.cookie || "").includes("__zp_tid"),
      xZeroPlusProtected: req.headers["x-zeroplus-protected"] || null,
      xZeroPlusRequestId: req.headers["x-zeroplus-request-id"] || null,
    });
  }

  const safePath = pathname === "/" ? "/index.html" : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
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
      "X-Lab-Origin": "zero-plus-fake-origin",
      "Cache-Control":
        ext === ".css" || ext === ".js"
          ? "public, max-age=300"
          : "no-store",
    });
    return res.end(body);
  }

  return sendJson(res, 404, { ok: false, error: "Not Found", path: pathname });
});

server.listen(PORT, HOST, () => {
  console.log(
    `[LabOrigin] Zero Plus fake origin listening on http://${HOST}:${PORT} (private local lab only)`,
  );
});
