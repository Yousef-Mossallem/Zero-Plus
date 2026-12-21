// security-lab/scripts/db-tunnel.mjs
// Local TCP tunnel that forwards PostgreSQL connections to the configured
// DATABASE_URL host through the machine's HTTP CONNECT egress proxy.
//
// Why: direct TLS to the Neon pooler is stalled at the network layer
// (TCP connects, SSLRequest answered, TLS ClientHello never completes).
// The same TLS handshake succeeds through the local egress proxy.
//
// The tunnel is byte-transparent: TLS is negotiated end-to-end between the
// Postgres client and the database, so the proxy never sees plaintext
// credentials or query data.
//
// Test-environment utility only. Not part of any deployed service.
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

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
const dbUrl = new URL(backendEnv.DATABASE_URL);

const TARGET_HOST = dbUrl.hostname;
const TARGET_PORT = Number(dbUrl.port || 5432);
const LISTEN_PORT = Number(process.env.DB_TUNNEL_PORT || 5433);
const PROXY_HOST = process.env.DB_TUNNEL_PROXY_HOST || "127.0.0.1";
const PROXY_PORT = Number(process.env.DB_TUNNEL_PROXY_PORT || 53649);

let connSeq = 0;

const server = net.createServer((client) => {
  const id = ++connSeq;
  client.setNoDelay(true);

  const upstream = net.connect({ host: PROXY_HOST, port: PROXY_PORT });
  let established = false;
  let buffered = Buffer.alloc(0);
  // Client bytes that arrive before the proxy CONNECT completes must be held,
  // not dropped: the Postgres client sends its SSLRequest immediately.
  let clientPending = [];

  const fail = (why) => {
    console.error(`[tunnel#${id}] ${why}`);
    client.destroy();
    upstream.destroy();
  };

  upstream.on("connect", () => {
    upstream.write(
      `CONNECT ${TARGET_HOST}:${TARGET_PORT} HTTP/1.1\r\n` +
        `Host: ${TARGET_HOST}:${TARGET_PORT}\r\n\r\n`,
    );
  });

  upstream.on("data", (chunk) => {
    if (established) {
      client.write(chunk);
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end === -1) return;
    const head = buffered.subarray(0, end).toString("latin1");
    const rest = buffered.subarray(end + 4);
    if (!/^HTTP\/1\.[01] 200/.test(head)) {
      return fail(`proxy refused: ${head.split("\r\n")[0]}`);
    }
    established = true;
    buffered = Buffer.alloc(0);
    console.log(`[tunnel#${id}] established -> ${TARGET_HOST}:${TARGET_PORT}`);
    if (rest.length) client.write(rest);
    if (clientPending.length) {
      upstream.write(Buffer.concat(clientPending));
      clientPending = [];
    }
  });

  upstream.on("error", (e) => fail(`upstream error: ${e.code || e.message}`));
  client.on("error", () => upstream.destroy());

  client.on("data", (chunk) => {
    if (established) upstream.write(chunk);
    else clientPending.push(chunk);
  });
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
});

server.listen(LISTEN_PORT, "127.0.0.1", () => {
  console.log(
    `[tunnel] 127.0.0.1:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT} ` +
      `via ${PROXY_HOST}:${PROXY_PORT}`,
  );
});
