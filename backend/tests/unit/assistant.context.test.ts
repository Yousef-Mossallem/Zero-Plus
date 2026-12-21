// backend/tests/unit/assistant.context.test.ts
// Step 92 context tests: permission-aware page context, tenant/user
// isolation, data minimization, secret exclusion, budget enforcement.
// No database, no network, no Gemini calls.

import assert from "node:assert/strict";
import test from "node:test";

import {
  AssistantContextError,
  buildAssistantContext,
  readAssistantContextConfig,
  type AssistantContextActor,
  type AssistantContextPrisma,
} from "../../src/modules/assistant/assistant.context.js";
import type { AssistantPageKey } from "../../src/modules/assistant/assistant.schema.js";
import {
  createFakeAssistantPrisma,
  type FakeAssistantContextData,
} from "./assistant.context.fake.js";

// ==================================================================
// Fixtures
// ==================================================================

const ORG_A = "org-a";
const ORG_B = "org-b";
const NOW = new Date("2026-12-19T12:00:00.000Z");

const FULL_PERMISSIONS = [
  "assistant:use",
  "dashboard:view",
  "servers:view",
  "events:view",
  "policies:view",
  "reports:view",
  "behavior:view",
];

const FULL_ACTOR: AssistantContextActor = {
  userId: "user-a-owner",
  role: "OWNER",
  permissions: FULL_PERMISSIONS,
};

function actorWith(permissions: string[], userId = "user-a"): AssistantContextActor {
  return { userId, role: "VIEWER", permissions };
}

function basePolicy(organizationId: string, overrides: Record<string, unknown> = {}) {
  return {
    organizationId,
    allowMaxScore: 30,
    rateLimitMaxScore: 60,
    challengeMaxScore: 80,
    enableJsChallenge: true,
    challengeAllVisitors: true,
    passTokenTtlMinutes: 60,
    rateLimitRequests: 30,
    rateLimitWindowSec: 60,
    maxRequestsPerIp: 300,
    maxRequestsWindowSec: 60,
    banOnMaxRequests: true,
    maxServerRps: 500,
    capacityWarnPercent: 80,
    autoBanAfterFails: 2,
    temporaryBanMinutes: 120,
    advancedBanMinutes: 1440,
    permanentBanScore: 9,
    enableAiAnomaly: true,
    enableSurgeDetection: true,
    enableBehaviorTracking: true,
    behaviorRetentionDays: 30,
    behaviorSampleRate: 0.5,
    behaviorExcludedPaths: ["/secret-admin"],
    behaviorCollectMouse: false,
    behaviorRequireConsent: false,
    behaviorUseBeacon: true,
    assistantDailyMessageLimit: 100,
    ...overrides,
  };
}

function serverRow(
  id: string,
  organizationId: string,
  domain: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    organizationId,
    domain,
    status: "ONLINE",
    setupMode: "ORIGIN",
    mode: "PROTECT",
    maxRequestsPerSecond: 100,
    safeRequestsPerSecond: 80,
    probeRecommendation: "OK",
    dnsVerified: true,
    originReachable: true,
    gatewayReachable: true,
    lastProbeAt: new Date("2026-12-19T10:00:00.000Z"),
    lastHealthCheckAt: new Date("2026-12-19T11:00:00.000Z"),
    agentVersion: "1.4.0",
    agentOs: "linux",
    lastAgentAt: new Date(NOW.getTime() - 30_000),
    tunnelUp: true,
    tunnelRegisteredAt: new Date("2026-12-01T00:00:00.000Z"),
    hubLastHandshakeAt: new Date("2026-12-19T11:59:00.000Z"),
    lastHandshakeAgeSec: 60,
    agentCpuPercent: 12.5,
    agentRamPercent: 40.2,
    agentDiskPercent: 55.5,
    agentLoadAvg1m: 0.45,
    estimatedMaxRps: 950,
    agentOriginOk: true,
    agentOriginLatMs: 42,
    behaviorLastSeenAt: new Date("2026-12-19T11:00:00.000Z"),
    // Sensitive columns that must NEVER reach the serialized context:
    originIp: "10.0.0.5",
    originPort: 8443,
    agentToken: "agent-token-secret-123",
    agentTokenHash: "agent-token-hash-secret",
    verificationToken: "verification-token-secret",
    trackingId: "tracking-id-secret",
    tunnelPeerIp: "10.9.9.9",
    tunnelPublicKey: "tunnel-public-key-secret",
    tunnelInterface: "wg-secret0",
    ...overrides,
  };
}

function makeData(): FakeAssistantContextData {
  return {
    organizations: [
      { id: ORG_A, name: "Acme Corp", plan: "PRO", isActive: true },
      { id: ORG_B, name: "Globex", plan: "BASIC", isActive: true },
    ],
    policies: [
      basePolicy(ORG_A),
      basePolicy(ORG_B, {
        enableBehaviorTracking: false,
        behaviorExcludedPaths: ["/org-b-secret-path"],
      }),
    ],
    servers: [
      serverRow("srv-a1", ORG_A, "alpha.example.com"),
      serverRow("srv-a2", ORG_A, "beta.example.com", {
        status: "DEGRADED",
        setupMode: "GUARD",
        mode: "MONITOR_ONLY",
        tunnelUp: false,
      }),
      serverRow("srv-a3", ORG_A, "gamma.example.com", {
        status: "OFFLINE",
        setupMode: "GUARD",
        tunnelUp: false,
      }),
      serverRow("srv-b1", ORG_B, "evil.example.com", {
        originIp: "10.0.0.99",
      }),
    ],
    securityEvents: [
      {
        id: "ev-1",
        organizationId: ORG_A,
        serverId: "srv-a1",
        decision: "BLOCK",
        riskScore: 85,
        reasonSummary: "High risk score",
        decidedAtStage: "POLICY",
        ipType: "DATACENTER",
        path: "/login",
        surgeDetected: true,
        simulationRunId: null,
        createdAt: new Date("2026-12-19T09:00:00.000Z"),
        ipAddress: "203.0.113.5",
        userAgent: "secret-user-agent",
      },
      {
        id: "ev-2",
        organizationId: ORG_A,
        serverId: "srv-a1",
        decision: "CHALLENGE",
        riskScore: 60,
        reasonSummary: "JS challenge required",
        decidedAtStage: "JS_CHALLENGE",
        ipType: "VPN_PROXY",
        path: "/checkout",
        surgeDetected: false,
        simulationRunId: "sim-1",
        createdAt: new Date("2026-12-18T10:00:00.000Z"),
        ipAddress: "203.0.113.6",
      },
      {
        id: "ev-3",
        organizationId: ORG_A,
        serverId: "srv-a2",
        decision: "ALLOW",
        riskScore: 10,
        reasonSummary: null,
        decidedAtStage: null,
        ipType: null,
        path: "/",
        surgeDetected: false,
        simulationRunId: null,
        createdAt: new Date("2026-12-18T11:00:00.000Z"),
      },
      {
        id: "ev-old",
        organizationId: ORG_A,
        serverId: "srv-a1",
        decision: "BLOCK",
        riskScore: 90,
        reasonSummary: "Old event reason",
        decidedAtStage: "POLICY",
        ipType: "TOR",
        path: "/old",
        surgeDetected: false,
        simulationRunId: null,
        createdAt: new Date("2026-11-01T00:00:00.000Z"),
      },
      {
        id: "ev-b1",
        organizationId: ORG_B,
        serverId: "srv-b1",
        decision: "BLOCK",
        riskScore: 99,
        reasonSummary: "Globex-only reason",
        decidedAtStage: "POLICY",
        ipType: "TOR",
        path: "/org-b-only",
        surgeDetected: true,
        simulationRunId: null,
        createdAt: new Date("2026-12-19T08:00:00.000Z"),
      },
    ],
    reports: [
      {
        id: "report-a1",
        organizationId: ORG_A,
        title: "Acme security report",
        type: "PERIODIC",
        status: "READY",
        periodStart: new Date("2026-12-01T00:00:00.000Z"),
        periodEnd: new Date("2026-12-07T23:59:59.000Z"),
        summary: "Acme summary text",
        content: "FULL REPORT CONTENT SECRET",
        metadata: { secret: "report-meta-secret" },
        promptVersion: "prompt-secret",
        knowledgeBaseVersion: "kb-secret",
        eventCount: 12,
        blockedCount: 3,
        language: "en",
        serverId: null,
        createdAt: new Date("2026-12-18T00:00:00.000Z"),
      },
      {
        id: "report-a2",
        organizationId: ORG_A,
        title: "Pending report",
        type: "ON_DEMAND",
        status: "PENDING",
        periodStart: new Date("2026-12-10T00:00:00.000Z"),
        periodEnd: new Date("2026-12-11T00:00:00.000Z"),
        summary: null,
        content: null,
        metadata: null,
        eventCount: 0,
        blockedCount: 0,
        language: "en",
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
      },
      {
        id: "report-b1",
        organizationId: ORG_B,
        title: "Globex report",
        type: "PERIODIC",
        status: "READY",
        periodStart: new Date("2026-12-01T00:00:00.000Z"),
        periodEnd: new Date("2026-12-07T23:59:59.000Z"),
        summary: "Globex secret summary",
        content: "GLOBEX CONTENT",
        metadata: null,
        eventCount: 1,
        blockedCount: 1,
        language: "en",
        createdAt: new Date("2026-12-18T00:00:00.000Z"),
      },
    ],
    behaviorDailyStats: [
      {
        serverId: "srv-a1",
        day: new Date("2026-12-18T00:00:00.000Z"),
        visitCount: 30,
        pageViewCount: 100,
        uniqueVisitorCount: 25,
        avgSessionDurationMs: 20000,
        totalSessionDurationMs: 300000n,
        sessionDurationCount: 15,
        bounceCount: 6,
        returningVisitCount: 9,
      },
      {
        serverId: "srv-b1",
        day: new Date("2026-12-18T00:00:00.000Z"),
        visitCount: 500,
        pageViewCount: 1000,
        uniqueVisitorCount: 400,
        avgSessionDurationMs: 5000,
        totalSessionDurationMs: 2500000n,
        sessionDurationCount: 500,
        bounceCount: 10,
        returningVisitCount: 50,
      },
    ],
    behaviorPageStats: [
      {
        serverId: "srv-a1",
        day: new Date("2026-12-18T00:00:00.000Z"),
        path: "/pricing",
        pageViews: 60,
        entryCount: 10,
        exitCount: 5,
        totalDwellMs: 120000n,
        maxDwellMs: 5000,
      },
      {
        serverId: "srv-b1",
        day: new Date("2026-12-18T00:00:00.000Z"),
        path: "/globex-only-page",
        pageViews: 900,
        entryCount: 100,
        exitCount: 50,
        totalDwellMs: 900000n,
        maxDwellMs: 9000,
      },
    ],
  };
}

function build(
  data: FakeAssistantContextData,
  options: {
    page: AssistantPageKey;
    actor?: AssistantContextActor;
    organizationId?: string;
    serverId?: string | null;
    reportId?: string | null;
    maxTokens?: number;
    now?: Date;
  },
) {
  const fake = createFakeAssistantPrisma(data);
  const promise = buildAssistantContext(
    fake.prisma as unknown as AssistantContextPrisma,
    {
      organizationId: options.organizationId ?? ORG_A,
      actor: options.actor ?? FULL_ACTOR,
      page: options.page,
      serverId: options.serverId ?? null,
      reportId: options.reportId ?? null,
      now: options.now ?? NOW,
      maxTokens: options.maxTokens,
      env: {},
    },
  );
  return { fake, promise };
}

const SECRET_MARKERS = [
  "10.0.0.5",
  "10.0.0.99",
  "agent-token-secret-123",
  "agent-token-hash-secret",
  "verification-token-secret",
  "tracking-id-secret",
  "10.9.9.9",
  "tunnel-public-key-secret",
  "wg-secret0",
  "secret-user-agent",
  "203.0.113.5",
  "203.0.113.6",
  "/secret-admin",
  "/org-b-secret-path",
  "FULL REPORT CONTENT SECRET",
  "report-meta-secret",
  "prompt-secret",
  "kb-secret",
  "evil.example.com",
  "org-b-only",
];

function assertNoSecrets(serialized: string) {
  for (const marker of SECRET_MARKERS) {
    assert.equal(
      serialized.includes(marker),
      false,
      `context must not contain sensitive/foreign marker: ${marker}`,
    );
  }
  assert.equal(serialized.includes('"organizationId"'), false);
}

// ==================================================================
// Dashboard
// ==================================================================

test("context: dashboard returns permission-aware aggregates", async () => {
  const { promise } = build(makeData(), { page: "dashboard" });
  const ctx = await promise;

  assert.equal(ctx.page, "dashboard");
  assert.equal(ctx.pageRoute, "/dashboard");
  assert.equal(ctx.organization?.name, "Acme Corp");
  assert.equal(ctx.hasData, true);

  const servers = ctx.sections.find((s) => s.key === "dashboard.servers");
  assert.equal(servers?.status, "AVAILABLE");
  const serverData = servers?.data as any;
  assert.equal(serverData.total, 3);
  assert.equal(serverData.byStatus.ONLINE, 1);
  assert.equal(serverData.byStatus.DEGRADED, 1);
  assert.equal(serverData.byStatus.OFFLINE, 1);
  assert.equal(serverData.bySetupMode.ORIGIN, 1);
  assert.equal(serverData.bySetupMode.GUARD, 2);
  assert.equal(serverData.byMode.PROTECT, 2);
  assert.equal(serverData.byMode.MONITOR_ONLY, 1);
  assert.equal(serverData.tunnelUpCount, 1);

  const events = ctx.sections.find((s) => s.key === "dashboard.security_events");
  assert.equal(events?.status, "AVAILABLE");
  const eventData = events?.data as any;
  assert.equal(eventData.windows.last24h.totalEvents, 1);
  assert.equal(eventData.windows.last7d.totalEvents, 3);
  assert.equal(eventData.windows.last7d.byDecision.BLOCK, 1);
  assert.equal(eventData.windows.last7d.byDecision.CHALLENGE, 1);
  assert.equal(eventData.windows.last7d.byDecision.ALLOW, 1);
  assert.equal(eventData.windows.last7d.byDecision.RATE_LIMIT, 0);

  const protection = ctx.sections.find((s) => s.key === "dashboard.protection");
  assert.equal(protection?.status, "AVAILABLE");
  const protectionData = protection?.data as any;
  assert.equal(protectionData.jsChallengeEnabled, true);
  assert.equal(protectionData.aiAnomalyEnabled, true);
  assert.equal("assistantEnabled" in protectionData, false);

  assert.equal(ctx.serialized.includes("Globex"), false);
  assertNoSecrets(ctx.serialized);
});

test("context: dashboard requires dashboard:view and gates sub-blocks by permission", async () => {
  // No dashboard:view at all -> forbidden, no DB queries beyond organization
  {
    const { fake, promise } = build(makeData(), {
      page: "dashboard",
      actor: actorWith(["assistant:use"]),
    });
    const ctx = await promise;
    const section = ctx.sections.find((s) => s.key === "dashboard");
    assert.equal(section?.status, "FORBIDDEN");
    assert.equal(section?.requiredPermission, "dashboard:view");
    assert.equal(ctx.hasData, false);
    assert.equal(fake.countCalls("server"), 0);
    assert.equal(fake.countCalls("securityEvent"), 0);
    assert.equal(fake.countCalls("policy"), 0);
  }

  // dashboard:view only -> sub-blocks forbidden without querying their tables
  {
    const { fake, promise } = build(makeData(), {
      page: "dashboard",
      actor: actorWith(["assistant:use", "dashboard:view"]),
    });
    const ctx = await promise;
    const keys = ["dashboard.servers", "dashboard.security_events", "dashboard.protection"];
    for (const key of keys) {
      const section = ctx.sections.find((s) => s.key === key);
      assert.equal(section?.status, "FORBIDDEN", `${key} must be forbidden`);
      assert.equal(section?.data, null);
    }
    assert.equal(fake.countCalls("server"), 0);
    assert.equal(fake.countCalls("securityEvent"), 0);
    assert.equal(fake.countCalls("policy"), 0);
  }
});

// ==================================================================
// Policies
// ==================================================================

test("context: policies returns only the authenticated org policy", async () => {
  const { promise } = build(makeData(), { page: "policies" });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "policy");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.riskScoreThresholds.allowMaxScore, 30);
  assert.equal(data.riskScoreThresholds.challengeMaxScore, 80);
  assert.equal(data.rateLimit.requests, 30);
  assert.equal(data.behaviorTracking.enabled, true);
  assert.equal(data.behaviorTracking.excludedPathsCount, 1);
  assert.equal(data.assistant.dailyMessageLimit, 100);
  assert.equal(JSON.stringify(data).includes("/secret-admin"), false);
  assertNoSecrets(ctx.serialized);
});

test("context: policies requires policies:view before querying", async () => {
  const { fake, promise } = build(makeData(), {
    page: "policies",
    actor: actorWith(["assistant:use", "dashboard:view"]),
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "policy");
  assert.equal(section?.status, "FORBIDDEN");
  assert.equal(section?.requiredPermission, "policies:view");
  assert.equal(fake.countCalls("policy"), 0);
});

test("context: policies reports missing policy row explicitly", async () => {
  const data = makeData();
  data.policies = [];
  const { promise } = build(data, { page: "policies" });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "policy");
  assert.equal(section?.status, "UNAVAILABLE");
  assert.equal(section?.data, null);
  assert.ok(section?.notes.some((n) => n.includes("No policy configuration row")));
});

// ==================================================================
// Servers
// ==================================================================

test("context: servers without serverId returns compact aggregate", async () => {
  const { promise } = build(makeData(), { page: "servers" });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "servers");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.mode, "aggregate");
  assert.equal(data.total, 3);
  assert.equal(data.nonOnlineCount, 2);
  assert.equal(data.problemServers.length, 2);
  assert.deepEqual(
    data.problemServers.map((s: any) => s.domain),
    ["beta.example.com", "gamma.example.com"],
  );
  assertNoSecrets(ctx.serialized);
});

test("context: servers with serverId returns only that verified server", async () => {
  const { promise } = build(makeData(), {
    page: "servers",
    serverId: "srv-a1",
  });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "servers");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.mode, "single_server");
  assert.equal(data.server.domain, "alpha.example.com");
  assert.equal(data.server.status, "ONLINE");
  assert.equal(data.server.setupMode, "ORIGIN");
  assert.equal(data.server.tunnelUp, true);
  assert.equal(data.server.agentHeartbeatFresh, true);
  assert.equal(data.server.agentHeartbeatAgeSec, 30);
  assert.equal("originIp" in data.server, false);
  assert.equal("agentToken" in data.server, false);
  assertNoSecrets(ctx.serialized);
});

test("context: cross-org serverId is rejected with the same safe error", async () => {
  const { promise } = build(makeData(), {
    page: "servers",
    serverId: "srv-b1",
  });
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof AssistantContextError);
    assert.equal(err.code, "SERVER_NOT_FOUND");
    assert.equal(err.statusCode, 404);
    return true;
  });
});

test("context: serverId without servers:view is ignored and forbidden", async () => {
  const { fake, promise } = build(makeData(), {
    page: "servers",
    serverId: "srv-b1",
    actor: actorWith(["assistant:use", "events:view"]),
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "servers");
  assert.equal(section?.status, "FORBIDDEN");
  assert.equal(section?.data, null);
  assert.equal(fake.countCalls("server"), 0);
  assert.ok(ctx.dataQuality.notes.some((n) => n.includes("serverId was ignored")));
});

test("context: server page scopes events and behavior to the verified server", async () => {
  // events page with serverId
  {
    const { promise } = build(makeData(), {
      page: "security-events",
      serverId: "srv-a2",
    });
    const ctx = await promise;
    const section = ctx.sections.find((s) => s.key === "security_events");
    const data = section?.data as any;
    assert.equal(data.serverFilter.domain, "beta.example.com");
    // Only ev-3 belongs to srv-a2
    assert.equal(data.totalEvents, 1);
    assert.equal(data.byDecision.ALLOW, 1);
  }
  // behavior page with serverId
  {
    const { promise } = build(makeData(), {
      page: "behavior",
      serverId: "srv-a1",
    });
    const ctx = await promise;
    const section = ctx.sections.find((s) => s.key === "behavior");
    const data = section?.data as any;
    assert.equal(section?.status, "AVAILABLE");
    assert.equal(data.serverFilter.domain, "alpha.example.com");
    assert.equal(data.totalVisits, 30);
  }
});

// ==================================================================
// Security events
// ==================================================================

test("context: security events returns aggregated stats only for org and window", async () => {
  const { promise } = build(makeData(), { page: "security-events" });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "security_events");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.totalEvents, 3);
  assert.equal(data.byDecision.BLOCK, 1);
  assert.equal(data.byDecision.CHALLENGE, 1);
  assert.equal(data.byDecision.ALLOW, 1);
  assert.equal(data.byDecision.MONITOR, 0);
  assert.equal(data.riskScore.average, 51.7);
  assert.equal(data.riskScore.max, 85);
  assert.equal(data.surgeDetectedEvents, 1);
  assert.equal(data.simulationLinkedEvents, 1);
  assert.equal(data.topReasons.length, 2);
  assert.equal(data.byDetectionStage.length, 2);
  assert.equal(data.byIpType.length, 2);
  assert.equal(data.topPaths.length, 3);
  assert.equal(data.timeRange.from, "2026-12-12T12:00:00.000Z");
  assert.equal(data.timeRange.to, "2026-12-19T12:00:00.000Z");

  // No raw event rows / foreign data / sensitive fields
  assertNoSecrets(ctx.serialized);
  assert.equal(ctx.serialized.includes("203.0.113"), false);
  assert.equal(ctx.serialized.includes("Old event reason"), false);
});

test("context: security events requires events:view before querying", async () => {
  const { fake, promise } = build(makeData(), {
    page: "security-events",
    actor: actorWith(["assistant:use", "servers:view"]),
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "security_events");
  assert.equal(section?.status, "FORBIDDEN");
  assert.equal(fake.countCalls("securityEvent"), 0);
});

// ==================================================================
// Reports
// ==================================================================

test("context: reports page lists only own org reports with summaries", async () => {
  const { promise } = build(makeData(), { page: "reports" });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "reports");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.totalReports, 2);
  assert.equal(data.byStatus.READY, 1);
  assert.equal(data.byStatus.PENDING, 1);
  assert.equal(data.recentReports.length, 2);
  assert.equal(data.recentReports[0].id, "report-a1");
  assert.equal(data.recentReports[0].summary, "Acme summary text");
  assert.equal("content" in data.recentReports[0], false);
  assertNoSecrets(ctx.serialized);
});

test("context: reportId provides summary only after org ownership check", async () => {
  const { promise } = build(makeData(), {
    page: "reports",
    reportId: "report-a1",
  });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "report");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.reportId, "report-a1");
  assert.equal(data.title, "Acme security report");
  assert.equal(data.summary, "Acme summary text");
  assert.equal(data.status, "READY");
  assert.equal("content" in data, false);
  assert.equal("metadata" in data, false);
  assert.equal("promptVersion" in data, false);
  assertNoSecrets(ctx.serialized);
});

test("context: cross-org reportId is rejected without revealing existence", async () => {
  const { promise } = build(makeData(), {
    page: "reports",
    reportId: "report-b1",
  });
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof AssistantContextError);
    assert.equal(err.code, "REPORT_NOT_FOUND");
    assert.equal(err.statusCode, 404);
    assert.equal(err.message, "التقرير غير موجود");
    return true;
  });
});

test("context: reportId without reports:view is forbidden and not queried", async () => {
  const { fake, promise } = build(makeData(), {
    page: "reports",
    reportId: "report-b1",
    actor: actorWith(["assistant:use", "dashboard:view"]),
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "report");
  assert.equal(section?.status, "FORBIDDEN");
  assert.equal(section?.requiredPermission, "reports:view");
  assert.equal(fake.countCalls("report"), 0);
});

// ==================================================================
// Behavior
// ==================================================================

test("context: behavior available when enabled, permitted, and reliable", async () => {
  const { promise } = build(makeData(), { page: "behavior" });
  const ctx = await promise;

  const section = ctx.sections.find((s) => s.key === "behavior");
  assert.equal(section?.status, "AVAILABLE");
  const data = section?.data as any;
  assert.equal(data.timeRange.fromDay, "2026-12-13");
  assert.equal(data.timeRange.toDay, "2026-12-19");
  assert.equal(data.totalVisits, 30);
  assert.equal(data.totalPageViews, 100);
  assert.equal(data.sumOfDailyUniqueVisitors, 25);
  assert.equal(data.avgSessionDurationMs, 20000);
  assert.equal(data.bounceRatePercent, 20);
  assert.equal(data.returningVisitPercent, 30);
  assert.equal(data.returningVisitorPercent, null);
  assert.equal(data.topPages.length, 1);
  assert.equal(data.topPages[0].path, "/pricing");
  assert.equal(data.topPages[0].pageViews, 60);
  assert.equal(data.topPages[0].avgDwellMs, 2000);
  assertNoSecrets(ctx.serialized);
});

test("context: behavior disabled when tracking is disabled", async () => {
  const { fake, promise } = build(makeData(), {
    page: "behavior",
    organizationId: ORG_B,
    actor: { ...FULL_ACTOR, userId: "user-b" },
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "behavior");
  assert.equal(section?.status, "DISABLED");
  assert.equal(section?.data, null);
  assert.equal(fake.countCalls("behaviorDailyStat"), 0);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
  assertNoSecrets(ctx.serialized);
});

test("context: behavior requires behavior:view before any query", async () => {
  const { fake, promise } = build(makeData(), {
    page: "behavior",
    actor: actorWith(["assistant:use", "dashboard:view", "policies:view"]),
  });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "behavior");
  assert.equal(section?.status, "FORBIDDEN");
  assert.equal(section?.requiredPermission, "behavior:view");
  assert.equal(section?.data, null);
  assert.equal(fake.countCalls("behaviorDailyStat"), 0);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
  // Even the policy gate is not queried without the permission.
  assert.equal(fake.countCalls("policy"), 0);
});

test("context: behavior insufficient data is explicit (no fabricated metrics)", async () => {
  const data = makeData();
  data.behaviorDailyStats = [
    {
      serverId: "srv-a1",
      day: new Date("2026-12-18T00:00:00.000Z"),
      visitCount: 5,
      pageViewCount: 10,
      uniqueVisitorCount: 5,
      avgSessionDurationMs: 1000,
      totalSessionDurationMs: 5000n,
      sessionDurationCount: 5,
      bounceCount: 1,
      returningVisitCount: 0,
    },
  ];
  const { promise } = build(data, { page: "behavior" });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "behavior");
  assert.equal(section?.status, "INSUFFICIENT_DATA");
  assert.equal(section?.data, null);
  assert.ok(section?.notes.some((n) => n.includes("minimum reliability threshold")));
});

// ==================================================================
// Empty / unsupported / isolation
// ==================================================================

test("context: missing data yields explicit EMPTY/UNAVAILABLE sections", async () => {
  const data = makeData();
  data.servers = [];
  data.securityEvents = [];
  data.reports = [];
  data.policies = [];
  const { promise } = build(data, { page: "dashboard" });
  const ctx = await promise;

  assert.equal(ctx.sections.find((s) => s.key === "dashboard.servers")?.status, "EMPTY");
  assert.equal(ctx.sections.find((s) => s.key === "dashboard.security_events")?.status, "EMPTY");
  assert.equal(ctx.sections.find((s) => s.key === "dashboard.protection")?.status, "UNAVAILABLE");
  assert.equal(ctx.hasData, false);
});

test("context: unsupported page returns explicit UNAVAILABLE page section", async () => {
  const { fake, promise } = build(makeData(), { page: "reputation" });
  const ctx = await promise;
  const section = ctx.sections.find((s) => s.key === "page");
  assert.equal(section?.status, "UNAVAILABLE");
  assert.equal(section?.data, null);
  assert.equal(fake.countCalls("server"), 0);
  assert.equal(fake.countCalls("securityEvent"), 0);
  assert.equal(ctx.hasData, false);
});

test("context: org B context never includes org A data", async () => {
  const { promise } = build(makeData(), {
    page: "dashboard",
    organizationId: ORG_B,
    actor: { ...FULL_ACTOR, userId: "user-b" },
  });
  const ctx = await promise;
  assert.equal(ctx.organization?.name, "Globex");
  assert.equal(ctx.serialized.includes("Acme"), false);
  assert.equal(ctx.serialized.includes("alpha.example.com"), false);
  assert.equal(ctx.serialized.includes("High risk score"), false);
});

test("context: unknown organization returns ORGANIZATION_NOT_FOUND", async () => {
  const { promise } = build(makeData(), {
    page: "dashboard",
    organizationId: "org-missing",
  });
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof AssistantContextError);
    assert.equal(err.code, "ORGANIZATION_NOT_FOUND");
    assert.equal(err.statusCode, 404);
    return true;
  });
});

test("context: serialization is deterministic for the same input", async () => {
  const first = await build(makeData(), { page: "dashboard" }).promise;
  const second = await build(makeData(), { page: "dashboard" }).promise;
  assert.equal(first.serialized, second.serialized);
  assert.deepEqual(first.budget, second.budget);
});

// ==================================================================
// Budget
// ==================================================================

test("context: token budget reduces lists deterministically", async () => {
  const full = await build(makeData(), { page: "security-events" }).promise;
  const fullTokens = full.budget.estimatedTokens;

  const { promise } = build(makeData(), {
    page: "security-events",
    maxTokens: Math.max(80, Math.floor(fullTokens / 2)),
  });
  const ctx = await promise;
  assert.equal(ctx.budget.withinBudget, true);
  assert.ok(ctx.budget.estimatedTokens <= ctx.budget.maxTokens);
  assert.ok(ctx.budget.reductionsApplied.length > 0);
  assert.ok(ctx.serialized.length <= ctx.budget.maxTokens * 3);
  assert.ok(ctx.budget.estimatedTokens < fullTokens);
});

test("context: extremely small budget still bounds serialized size", async () => {
  const { promise } = build(makeData(), { page: "dashboard", maxTokens: 40 });
  const ctx = await promise;
  assert.equal(ctx.budget.withinBudget, true);
  assert.ok(ctx.serialized.length <= 120);
  assert.ok(ctx.budget.estimatedTokens <= 40);
  assert.ok(
    ctx.budget.reductionsApplied.some((r) => r.includes("omitted")) ||
      ctx.budget.reductionsApplied.includes("serialized:hard_cap"),
  );
});

test("context: config reads env overrides", () => {
  const config = readAssistantContextConfig({
    ASSISTANT_CONTEXT_MAX_TOKENS: "1234",
    ASSISTANT_BEHAVIOR_MIN_VISITS: "33",
    ASSISTANT_AGENT_FRESH_WINDOW_SEC: "90",
  } as NodeJS.ProcessEnv);
  assert.equal(config.maxTokens, 1234);
  assert.equal(config.behaviorMinVisits, 33);
  assert.equal(config.agentFreshWindowSec, 90);

  const defaults = readAssistantContextConfig({} as NodeJS.ProcessEnv);
  assert.equal(defaults.maxTokens, 6000);
  assert.equal(defaults.behaviorMinVisits, 20);
  assert.equal(defaults.agentFreshWindowSec, 120);
});
