// security-lab/scripts/bootstrap-final-e2e.mjs
// ==================================================================
// Real-API provisioning for the Zero Plus full-system E2E lab.
//
// Creates a fresh organization + OWNER through the product's own WebAuthn
// registration ceremony (POST /auth/register/start -> real Chromium
// navigator.credentials.create() with a CDP virtual authenticator ->
// POST /auth/register/finish), creates the ORIGIN server via POST /servers,
// applies the lab-only DNS/status verification flags directly in PostgreSQL
// (the reserved .test domain cannot be verified through public DNS), applies
// the baseline policy through PATCH /policies/me with propagation
// confirmation, and optionally provisions the AI model profile.
//
// Used by scripts/e2e/runner.mjs (Phase 02) and runnable standalone.
// Secrets are never printed or written to result artifacts.
// ==================================================================
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createConfig, sanitizeConfig } from "./e2e/env.mjs";
import {
  createAiClient,
  createBackendClient,
  createDbClient,
  createGatewayClient,
  createHttp,
  createLedger,
  ensureDir,
  nowIso,
  patchPolicyAndConfirm,
  pathExists,
  writeJsonFile,
  writePrivateState,
  readState,
  sleep,
  modelDirForOrg,
} from "./e2e/helpers.mjs";

export const BASELINE_POLICY = {
  enableBehaviorTracking: false,
  behaviorSampleRate: 100,
  enableJsChallenge: true,
  challengeAllVisitors: false,
  enableAiAnomaly: true,
  allowMaxScore: 30,
  rateLimitMaxScore: 60,
  challengeMaxScore: 80,
  rateLimitRequests: 200,
  rateLimitWindowSec: 60,
  maxRequestsPerIp: 2000,
  maxRequestsWindowSec: 60,
  autoBanAfterFails: 2,
  temporaryBanMinutes: 120,
  banOnMaxRequests: false,
};

function b64urlToBuf(s) {
  const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  return Buffer.from(b64 + (pad ? "=".repeat(4 - pad) : ""), "base64");
}

async function startFixtureServer(webauthnOrigin) {
  let parsed;
  try {
    parsed = new URL(webauthnOrigin);
  } catch {
    throw new Error(`Invalid E2E_WEBAUTHN_ORIGIN: ${webauthnOrigin}`);
  }
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>zero-plus-e2e-webauthn</title></head>
<body><div id="app">zero-plus e2e webauthn fixture</div></body></html>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.once("error", (err) => {
      if (err.code === "EADDRINUSE") {
        // An existing fixture/static server is already bound on the WebAuthn
        // origin; the browser ceremony can still run against it.
        resolve({ server: null, note: "PORT_IN_USE_REUSED_EXISTING_ORIGIN" });
      } else {
        resolve({ server: null, note: `FIXTURE_ERROR: ${err.message}` });
      }
    });
    server.listen(port, "127.0.0.1", () => resolve({ server, note: null }));
  });
}

async function registerOrganizationWithWebAuthn({ config, organizationName, ownerEmail, ownerName, sizeProfile, log }) {
  const { chromium } = await import("playwright").catch(() => {
    throw new Error("Playwright is not installed in security-lab/node_modules; run npm install in security-lab.");
  });
  const fixture = await startFixtureServer(config.webauthnOrigin);
  const browser = await chromium.launch({ headless: true });
  const steps = [];
  const record = (step, ok, detail) => {
    steps.push({ step, ok, detail });
    if (typeof log === "function") log(`[bootstrap] ${ok ? "OK" : "FAIL"} ${step}`);
  };
  if (fixture.note) record("webauthn-fixture-server", fixture.note !== "FIXTURE_ERROR", { note: fixture.note });
  else record("webauthn-fixture-server", true, { origin: config.webauthnOrigin });

  let context;
  try {
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable", { enableUI: false });
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    record("virtual-authenticator", true, { authenticatorId });

    await page.goto(config.webauthnOrigin, { waitUntil: "domcontentloaded", timeout: 30_000 });

    const startRes = await fetch(`${config.backendUrl}/auth/register/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationName,
        fullName: ownerName,
        email: ownerEmail,
        sizeProfile,
      }),
    });
    const startJson = await startRes.json().catch(() => null);
    if (!startRes.ok || !startJson?.data?.options) {
      throw new Error(`register/start failed (${startRes.status}): ${JSON.stringify(startJson)}`);
    }
    const options = startJson.data.options;
    record("auth-register-start", true, {
      httpStatus: startRes.status,
      rpId: startJson.data.rpId ?? null,
      challengePresent: Boolean(options.challenge),
    });

    const credential = await page.evaluate(async (opts) => {
      const decode = (s) => {
        const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
        return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      };
      const publicKey = {
        challenge: decode(opts.challenge),
        rp: opts.rp,
        user: {
          id: decode(opts.user.id),
          name: opts.user.name,
          displayName: opts.user.displayName,
        },
        pubKeyCredParams: opts.pubKeyCredParams,
        timeout: opts.timeout,
        attestation: opts.attestation,
        authenticatorSelection: opts.authenticatorSelection,
        excludeCredentials: (opts.excludeCredentials || []).map((c) => ({
          type: c.type,
          id: decode(c.id),
          transports: c.transports,
        })),
      };
      const cred = await navigator.credentials.create({ publicKey });
      const toB64url = (buf) => {
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      };
      return {
        id: cred.id,
        rawId: toB64url(cred.rawId),
        type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        response: {
          clientDataJSON: toB64url(cred.response.clientDataJSON),
          attestationObject: toB64url(cred.response.attestationObject),
          transports: cred.response.getTransports ? cred.response.getTransports() : [],
        },
        clientExtensionResults: cred.getClientExtensionResults(),
      };
    }, options);
    record("webauthn-credential-created", true, {
      credentialIdPrefix: String(credential.id).slice(0, 12),
    });

    const finishRes = await fetch(`${config.backendUrl}/auth/register/finish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: ownerEmail,
        deviceName: "Zero Plus E2E Virtual Authenticator",
        credential,
      }),
    });
    const finishJson = await finishRes.json().catch(() => null);
    if (!finishRes.ok || !finishJson?.data?.token) {
      throw new Error(`register/finish failed (${finishRes.status}): ${JSON.stringify(finishJson)}`);
    }
    record("auth-register-finish", true, {
      httpStatus: finishRes.status,
      organizationId: finishJson.data.organization?.id ?? null,
      organizationSlug: finishJson.data.organization?.slug ?? null,
      ownerId: finishJson.data.user?.id ?? null,
      role: finishJson.data.user?.role ?? null,
      sizeProfile: finishJson.data.organization?.sizeProfile ?? null,
      tokenIssued: true,
    });
    return {
      token: finishJson.data.token,
      organization: finishJson.data.organization,
      user: finishJson.data.user,
      steps,
    };
  } finally {
    await context?.close().catch(() => {});
    await browser.close().catch(() => {});
    if (fixture.server) fixture.server.close();
  }
}

async function provisionAiModel({ config, secrets, ai, orgId, size, log }) {
  const statesSeen = [];
  if (!secrets.aiAdminKey) {
    return { attempted: false, reason: "AI_ADMIN_KEY_UNAVAILABLE", finalStatus: null, statesSeen };
  }
  const trigger = await ai.triggerProvision(orgId, size);
  if (typeof log === "function") log(`[bootstrap] AI provision trigger HTTP ${trigger.status}`);
  const deadline = Date.now() + config.aiProvisionTimeoutMs;
  let finalStatus = null;
  while (Date.now() < deadline) {
    const st = await ai.provisionStatus(orgId);
    finalStatus = st.body;
    statesSeen.push({
      t: nowIso(),
      status: st.body?.status ?? null,
      stage: st.body?.stage ?? null,
      model_ready: st.body?.model_ready ?? null,
    });
    if (st.body?.status === "ready" && st.body?.model_ready === true) break;
    if (st.body?.status === "failed") break;
    await sleep(2000);
  }
  return {
    attempted: true,
    trigger: { httpStatus: trigger.status, ok: trigger.ok },
    finalStatus,
    statesSeen,
    waitedMs: config.aiProvisionTimeoutMs - Math.max(0, deadline - Date.now()),
  };
}

/**
 * Provision an organization/server pair through real product APIs.
 * For mode "isolation", a second organization/server is created for
 * organization-isolation checks without AI provisioning.
 */
export async function provisionEnvironment({
  config,
  secrets,
  http = createHttp(config.httpTimeoutMs),
  gateway,
  log,
  mode = "primary",
  domainOverride = null,
  organizationNameOverride = null,
  ownerEmailOverride = null,
  provisionAi = true,
}) {
  const isPrimary = mode === "primary";
  const domain = (domainOverride || config.serverDomain).toLowerCase();
  const organizationName = organizationNameOverride || (isPrimary ? config.orgName : `Zero Plus E2E Isolation ${config.runId}`);
  const ownerEmail = ownerEmailOverride || (isPrimary ? config.ownerEmail : `isolation-${config.runId}@zero-plus-lab.test`);
  const ownerName = isPrimary ? config.ownerName : "E2E Isolation Owner";
  const steps = [];

  const reg = await registerOrganizationWithWebAuthn({
    config,
    organizationName,
    ownerEmail,
    ownerName,
    sizeProfile: config.aiProfile,
    log,
  });
  steps.push(...reg.steps);
  const { token, organization, user } = reg;

  // Create ORIGIN server via real POST /servers.
  const serverRes = await fetch(`${config.backendUrl}/servers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      setupMode: "ORIGIN",
      domain,
      originIp: config.originIp,
      originPort: config.originPort,
      sslEnabled: false,
      mode: "PROTECT",
    }),
  });
  const serverJson = await serverRes.json().catch(() => null);
  if (!serverRes.ok || !serverJson?.data?.id) {
    throw new Error(`POST /servers failed (${serverRes.status}): ${JSON.stringify(serverJson)}`);
  }
  let server = serverJson.data;
  steps.push({
    step: "server-created-origin-mode",
    ok: true,
    detail: {
      httpStatus: serverRes.status,
      serverId: server.id,
      domain: server.domain,
      setupMode: server.setupMode,
      originIp: server.originIp,
      originPort: server.originPort,
      sslEnabled: server.sslEnabled,
      mode: server.mode,
      trackingId: server.trackingId,
      status: server.status,
    },
  });

  // Lab-only deviation: reserved .test domain cannot be verified through public
  // DNS and the product has no API for it. Flip verification flags directly for
  // this newly created server only.
  const prisma = createDbClient(secrets);
  if (!prisma) throw new Error("Database client unavailable (DATABASE_URL missing or Prisma unavailable).");
  try {
    server = await prisma.server.update({
      where: { id: server.id },
      data: {
        dnsVerified: true,
        dnsVerifiedAt: new Date(),
        status: "ONLINE",
        gatewayReachable: true,
        originReachable: true,
      },
    });
    steps.push({
      step: "server-dns-marked-verified-lab-only",
      ok: true,
      detail: {
        serverId: server.id,
        status: server.status,
        note: "Reserved .test domain cannot be verified via public DNS; flags set directly for this run-created server.",
      },
    });

    if (!server.trackingId) {
      throw new Error("Created server has no trackingId.");
    }

    const backend = createBackendClient(config, token, secrets, http);
    let policyResult = null;
    if (isPrimary) {
      const confirm = await patchPolicyAndConfirm({
        backend,
        gateway,
        config,
        patch: BASELINE_POLICY,
        label: "bootstrap baseline policy",
        log,
      });
      policyResult = confirm;
      steps.push({
        step: "policy-baseline-confirmed",
        ok: confirm.confirmed === true,
        detail: {
          confirmed: confirm.confirmed,
          alreadyEffective: confirm.alreadyEffective ?? null,
          policyVersionBefore: confirm.policyVersionBefore ?? null,
          policyVersionAfter: confirm.policyVersionAfter ?? null,
          backendPollAttempts: confirm.backendPollAttempts ?? null,
          gatewayCacheWaitMs: confirm.gatewayCacheWaitMs ?? null,
          reason: confirm.reason ?? null,
        },
      });
    }

    const resolve = await backend.resolvePolicy(domain);
    const resolveOk =
      resolve.ok &&
      resolve.organizationId === organization.id &&
      resolve.server?.id === server.id;
    steps.push({
      step: "backend-gateway-resolve",
      ok: resolveOk,
      detail: {
        httpStatus: resolve.status,
        organizationId: resolve.organizationId,
        serverId: resolve.server?.id ?? null,
        setupMode: resolve.server?.setupMode ?? null,
        trackingId: resolve.server?.trackingId ?? null,
        policyVersion: resolve.policyVersion ?? null,
      },
    });

    // Verify Nginx -> Gateway public entrypoint responds (gateway /health route).
    const nginxHealth = await http.rawRequest(`${config.nginxUrl}/health`, {
      method: "GET",
      hostHeader: domain,
      servername: domain,
      headers: { "User-Agent": "zero-plus-e2e-bootstrap" },
    });
    let nginxService = null;
    try {
      nginxService = JSON.parse(nginxHealth.bodyText)?.service ?? null;
    } catch {
      nginxService = null;
    }
    steps.push({
      step: "nginx-gateway-entrypoint",
      ok: nginxHealth.status === 200 && nginxService === "zero-plus-gateway",
      detail: { httpStatus: nginxHealth.status, service: nginxService },
    });

    let aiProvisioning = null;
    if (isPrimary && provisionAi) {
      const ai = createAiClient(config, secrets, http);
      aiProvisioning = await provisionAiModel({
        config,
        secrets,
        ai,
        orgId: organization.id,
        size: config.aiProfile,
        log,
      });
      steps.push({
        step: "ai-provision-status",
        ok: aiProvisioning.finalStatus?.status === "ready" && aiProvisioning.finalStatus?.model_ready === true,
        detail: {
          attempted: aiProvisioning.attempted,
          reason: aiProvisioning.reason ?? null,
          finalStatus: aiProvisioning.finalStatus?.status ?? null,
          stage: aiProvisioning.finalStatus?.stage ?? null,
          model_ready: aiProvisioning.finalStatus?.model_ready ?? null,
          statesSeenCount: aiProvisioning.statesSeen.length,
        },
      });
      if (aiProvisioning.finalStatus?.status === "ready" && aiProvisioning.finalStatus?.model_ready === true) {
        await prisma.organization.update({
          where: { id: organization.id },
          data: { aiModelStatus: "READY", aiModelReadyAt: new Date() },
        });
      }
    }

    const orgModelDir = modelDirForOrg(config, organization.id);
    const behaviorJoblibPresent = pathExists(path.join(orgModelDir, "behavior.joblib"));
    const baseBehaviorJoblibPresent = pathExists(
      path.join(config.aiModelStoreDir, "_base_models", config.aiProfile, "behavior.joblib"),
    );

    const summary = {
      generatedAt: nowIso(),
      mode,
      bootstrapMethod: "REAL_API_WEBAUTHN_VIRTUAL_AUTHENTICATOR",
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        sizeProfile: organization.sizeProfile,
      },
      owner: { id: user.id, email: user.email, role: user.role },
      server: {
        id: server.id,
        domain: server.domain,
        setupMode: server.setupMode,
        originIp: server.originIp,
        originPort: server.originPort,
        sslEnabled: server.sslEnabled,
        mode: server.mode,
        status: server.status,
        trackingId: server.trackingId,
      },
      trackingId: server.trackingId,
      aiProfile: config.aiProfile,
      aiProvisioning: aiProvisioning
        ? {
            attempted: aiProvisioning.attempted,
            reason: aiProvisioning.reason ?? null,
            finalStatus: aiProvisioning.finalStatus,
            statesSeenCount: aiProvisioning.statesSeen.length,
          }
        : null,
      modelFiles: {
        orgModelDir: path.relative(path.resolve(config.aiModelStoreDir, "../.."), orgModelDir),
        behaviorJoblibPresent,
        baseProfileBehaviorJoblibPresent: baseBehaviorJoblibPresent,
      },
      policyBaseline: policyResult
        ? {
            confirmed: policyResult.confirmed === true,
            reason: policyResult.reason ?? null,
            policyVersionAfter: policyResult.policyVersionAfter ?? null,
          }
        : null,
      steps,
    };

    return {
      summary,
      token,
      organization: summary.organization,
      owner: summary.owner,
      server: summary.server,
      trackingId: server.trackingId,
      aiProvisioning,
      steps,
    };
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

async function cliMain() {
  const { config, secrets, validation } = createConfig();
  if (!validation.ok) {
    console.error("Invalid E2E configuration:");
    for (const e of validation.errors) console.error(` - ${e}`);
    process.exit(2);
  }
  ensureDir(config.runDir);
  const http = createHttp(config.httpTimeoutMs);
  const gateway = createGatewayClient(config, secrets, http);
  const result = await provisionEnvironment({ config, secrets, http, gateway, log: console.log });
  writeJsonFile(path.join(config.runDir, "organization-server.json"), result.summary);
  const existing = readState(config.stateFile) || {};
  writePrivateState(config.stateFile, {
    runId: config.runId,
    runDir: config.runDir,
    orgId: result.organization.id,
    ownerId: result.owner.id,
    serverId: result.server.id,
    trackingId: result.trackingId,
    domain: result.server.domain,
    jwtToken: result.token,
    createdAt: nowIso(),
    lastValidClearanceToken: existing.lastValidClearanceToken ?? null,
  });
  console.log(
    JSON.stringify(
      {
        runId: config.runId,
        organizationId: result.organization.id,
        serverId: result.server.id,
        trackingId: result.trackingId,
        aiProfile: config.aiProfile,
        aiReady: result.aiProvisioning?.finalStatus?.model_ready === true,
        runDir: path.relative(process.cwd(), config.runDir),
      },
      null,
      2,
    ),
  );
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  cliMain().catch((err) => {
    console.error("Bootstrap failed:", err?.message || err);
    process.exit(1);
  });
}

// Keep imports used by tooling/type checkers explicit.
void b64urlToBuf;
void sanitizeConfig;
void createLedger;
