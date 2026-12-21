// security-lab/scripts/provision-org-model.mjs
// Re-provisions the lab organization's AI models (anomaly + surge + behavior)
// through the real AI service admin API and polls until terminal.
// Records before/after state. Does NOT touch base models or other orgs.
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

const aiEnv = loadEnv(path.join(ROOT, "ai-service/.env"));
const backendEnv = loadEnv(path.join(ROOT, "backend/.env"));
const labState = JSON.parse(
  fs.readFileSync(path.join(ROOT, "security-lab/config/.lab-state.json"), "utf8"),
);

const AI_URL = "http://127.0.0.1:8001";
const ORG_ID = labState.orgId;
const SIZE = process.argv[2] || "medium";
const adminKey = aiEnv.ADMIN_API_KEY || backendEnv.AI_ADMIN_API_KEY;
const H = { "Content-Type": "application/json", "X-Admin-Key": adminKey };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const r = await fetch(url, { headers: H });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

const before = {
  provision: (await getJson(`${AI_URL}/admin/provision/${ORG_ID}/status`)).body,
  behavior: (await getJson(`${AI_URL}/admin/behavior/${ORG_ID}/status`)).body,
};

const trigger = await fetch(`${AI_URL}/admin/provision`, {
  method: "POST",
  headers: H,
  body: JSON.stringify({ org_id: ORG_ID, size: SIZE }),
});
const triggerBody = await trigger.json();

const timeline = [];
let final = null;
const deadline = Date.now() + 180_000;
while (Date.now() < deadline) {
  const st = await getJson(`${AI_URL}/admin/provision/${ORG_ID}/status`);
  final = st.body;
  timeline.push({
    t: new Date().toISOString(),
    status: final.status,
    stage: final.stage,
    model_ready: final.model_ready,
    model_version: final.model_version,
    error: final.error,
  });
  if (final.status === "ready" && final.model_ready) break;
  if (final.status === "failed") break;
  await sleep(2000);
}

const after = {
  provision: final,
  behavior: (await getJson(`${AI_URL}/admin/behavior/${ORG_ID}/status`)).body,
};

const report = {
  at: new Date().toISOString(),
  orgId: ORG_ID,
  requestedSize: SIZE,
  before,
  trigger: { httpStatus: trigger.status, body: triggerBody },
  timeline,
  after,
};

fs.writeFileSync(
  path.join(ROOT, "security-lab/results/provisioning-run.json"),
  JSON.stringify(report, null, 2),
);
console.log(JSON.stringify(report, null, 2));
