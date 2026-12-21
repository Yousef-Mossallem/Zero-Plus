// security-lab/scripts/behavior-lifecycle.mjs
// ==================================================================
// Phase C/F — Behavior lifecycle + rollout contract validation.
//
// Drives the AI service's own supported admin API and records what each
// rollout mode actually produces through the real /analyze pipeline.
// Nothing here is mocked: every call hits the running AI service.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, ORG_ID, AI_URL, aiEnv, sleep } from "./policy.mjs";

const adminKey = aiEnv.ADMIN_API_KEY;
const aiToken = aiEnv.AI_INTERNAL_TOKEN || "";

const H = { "Content-Type": "application/json", "X-Admin-Key": adminKey };

async function j(url, init) {
  const r = await fetch(url, init);
  const t = await r.text();
  try { return { status: r.status, body: JSON.parse(t) }; }
  catch { return { status: r.status, body: t }; }
}

const status = () => j(`${AI_URL}/admin/behavior/${ORG_ID}/status`, { headers: H });
const rollout = (mode) =>
  j(`${AI_URL}/admin/behavior/${ORG_ID}/rollout`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ mode }),
  });
const train = () =>
  j(`${AI_URL}/admin/behavior/${ORG_ID}/train`, { method: "POST", headers: H });

/**
 * A schema-valid behavior payload matching ai-service BehaviorPayload:
 * attributes must come from BEHAVIOR_ALLOWED_ATTRIBUTES, plus confidence,
 * batch_number, feature_version and device_type.
 */
function behaviorPayload(seq = 1) {
  return {
    feature_version: 1,
    batch_number: seq,
    confidence: 0.9,
    device_type: "mouse",
    attributes: {
      pointerSpeedMeanPxPerSec: 420.5,
      pointerSpeedVariance: 1800.25,
      pointerStraightLineRatio: 0.72,
      pointerDirectionChangeRate: 0.31,
      pointerStopCount: 4,
      pointerStopDurationVariance: 120.5,
      pointerSampleIntervalVariability: 0.18,
      clickIntervalMs: 850,
      clickIntervalVariabilityMs: 210.4,
      clicksPerPage: 2,
      rageClickCountPerPage: 0,
      movementBeforeClickRatio: 0.65,
      scrollDepthPercent: 55,
      scrollSpeedPercentPerSec: 120.5,
      scrollSpeedVariability: 0.22,
      scrollMechanicalPatternScore: 0.05,
      dwellMs: 3200,
      dwellMinMs: 900,
      dwellMaxMs: 2100,
      dwellVarianceMs: 420.75,
      shortDwellRatio: 0.1,
      identicalDwellCount: 0,
      pageNavigationsPerMinute: 12,
      pageViewIntervalMs: 2400,
      eventsPerBatch: 18,
      longPauseCountPerSession: 1,
      distinctPageCount: 4,
      batchDurationMs: 9000,
      timestampOrderViolations: 0,
      observationsPerSecond: 2.0,
      summaryIntegrity: 1,
    },
  };
}

async function analyze(behavior) {
  const body = {
    phase: "pre_decision",
    org_id: ORG_ID,
    request_id: crypto.randomUUID(),
    session_id: `lifecycle-${crypto.randomUUID().slice(0, 8)}`,
    ip: "198.51.100.77",
    path: "/catalog.html",
    method: "GET",
    user_agent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  };
  if (behavior) body.behavior = behavior;
  const r = await j(`${AI_URL}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-AI-Token": aiToken },
    body: JSON.stringify(body),
  });
  return {
    httpStatus: r.status,
    recommendation: r.body?.recommendation ?? null,
    anomalyScore: r.body?.anomaly?.score ?? null,
    behavior: r.body?.behavior ?? null,
    behaviorScoreTop: r.body?.behavior_score ?? null,
  };
}

async function main() {
  const report = {
    at: new Date().toISOString(),
    orgId: ORG_ID,
    note: "All calls hit the running AI service admin + /analyze endpoints.",
    steps: [],
  };

  const push = (name, data) => report.steps.push({ step: name, ...data });

  // ---- Baseline ----
  const s0 = await status();
  push("initial-status", { httpStatus: s0.status, body: s0.body });

  // ---- Rollout: disabled (explicit) ----
  const rDisabled = await rollout("disabled");
  push("rollout-disabled", { httpStatus: rDisabled.status, body: rDisabled.body });
  const aDisabled = await analyze(behaviorPayload());
  push("analyze-with-behavior-payload-while-disabled", aDisabled);

  // ---- Rollout: shadow ----
  const rShadow = await rollout("shadow");
  push("rollout-shadow", { httpStatus: rShadow.status, body: rShadow.body });
  const sShadow = await status();
  push("status-after-shadow", { httpStatus: sShadow.status, body: sShadow.body });

  const aShadowWith = await analyze(behaviorPayload());
  push("analyze-with-behavior-payload-in-shadow", aShadowWith);
  const aShadowWithout = await analyze(null);
  push("analyze-without-behavior-payload-in-shadow", aShadowWithout);

  // ---- Rollout: active (expected to be refused without a trained model) ----
  const rActive = await rollout("active");
  push("rollout-active", { httpStatus: rActive.status, body: rActive.body });
  const sActive = await status();
  push("status-after-active-attempt", { httpStatus: sActive.status, body: sActive.body });

  // ---- Training attempt from buffered observations ----
  const rTrain = await train();
  push("train-attempt", { httpStatus: rTrain.status, body: rTrain.body });
  await sleep(4000);
  const sTrain = await status();
  push("status-after-train-attempt", { httpStatus: sTrain.status, body: sTrain.body });

  // ---- Restore disabled ----
  const rRestore = await rollout("disabled");
  push("restore-disabled", { httpStatus: rRestore.status, body: rRestore.body });

  // ---- Derived conclusions ----
  report.conclusions = {
    rolloutDisabledIsDefault:
      s0.body?.rollout_mode === "disabled",
    shadowAcceptedWithoutTrainedModel:
      rShadow.status === 200 && rShadow.body?.rollout_mode === "shadow",
    activeRefusedWithoutTrainedModel: rActive.status === 409,
    activeRefusalReason: rActive.body?.detail ?? null,
    behaviorScoreProducedInShadow:
      aShadowWith.behavior?.available === true && aShadowWith.behavior?.score !== null,
    behaviorStatusInShadow: aShadowWith.behavior?.status ?? null,
    shadowChangesRecommendation:
      aShadowWith.recommendation !== aShadowWithout.recommendation,
    behaviorArtifactExists: sShadow.body?.model_ready ?? null,
    nSamples: sTrain.body?.n_samples ?? null,
    trainingStatus: sTrain.body?.training_status ?? null,
  };

  const out = path.join(ROOT, "security-lab/results/behavior-lifecycle.json");
  if (fs.existsSync(out)) {
    fs.copyFileSync(out, path.join(ROOT, `security-lab/results/behavior-lifecycle.prev-${Date.now()}.json`));
  }
  fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error("behavior-lifecycle failed:", e);
  process.exit(1);
});
