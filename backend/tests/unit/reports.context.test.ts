// backend/tests/unit/reports.context.test.ts
// Focused mock tests for the Step 87 report context builder.
// No database, no network, no Gemini calls.

import assert from "node:assert/strict";
import test from "node:test";

import {
  BAN_STATUS_ORDER,
  DECISION_ORDER,
  DEFAULT_AGENT_FRESH_WINDOW_SEC,
  DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
  DEFAULT_REPORT_CONTEXT_MAX_TOKENS,
  REPORT_CONTEXT_SCHEMA_VERSION,
  ReportContextError,
  SERVER_SETUP_MODE_ORDER,
  SERVER_STATUS_ORDER,
  buildReportContext,
  enforceContextBudget,
  readReportContextConfig,
  type BuildReportContextOptions,
  type ReportContext,
  type ReportContextActor,
  type ReportContextPrisma,
} from "../../src/modules/reports/reports.context.js";
import {
  createFakeReportContextPrisma,
  type FakeReportContextData,
} from "./reports.context.fake.js";

const ORG_A = "org-a";
const ORG_B = "org-b";

const PERIOD_START = new Date("2026-01-01T00:00:00.000Z");
const PERIOD_END = new Date("2026-01-31T23:59:59.000Z");
const GENERATED_AT = new Date("2026-02-01T00:00:00.000Z");

const ACTOR_ADMIN: ReportContextActor = {
  userId: "user-admin",
  role: "ADMIN",
  permissions: ["reports:view", "reports:create", "behavior:view"],
};

const ACTOR_NO_BEHAVIOR: ReportContextActor = {
  userId: "user-viewer",
  role: "VIEWER",
  permissions: ["reports:view"],
};

function basePolicy(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: ORG_A,
    allowMaxScore: 30,
    rateLimitMaxScore: 55,
    challengeMaxScore: 75,
    enableJsChallenge: true,
    challengeAllVisitors: false,
    passTokenTtlMinutes: 30,
    rateLimitRequests: 100,
    rateLimitWindowSec: 60,
    maxRequestsPerIp: 300,
    maxRequestsWindowSec: 60,
    banOnMaxRequests: true,
    maxServerRps: 500,
    capacityWarnPercent: 80,
    autoBanAfterFails: 5,
    temporaryBanMinutes: 60,
    advancedBanMinutes: 1440,
    permanentBanScore: 80,
    enableAiAnomaly: true,
    enableSurgeDetection: true,
    enableBehaviorTracking: true,
    behaviorRetentionDays: 30,
    behaviorSampleRate: 0.256,
    behaviorExcludedPaths: ["/admin", "/health"],
    behaviorCollectMouse: true,
    behaviorRequireConsent: false,
    behaviorUseBeacon: true,
    assistantDailyMessageLimit: 50,
    ...overrides,
  };
}

function makeData(): FakeReportContextData {
  const organizations = [
    {
      id: ORG_A,
      name: "Acme Corp",
      plan: "PRO",
      sizeProfile: "MEDIUM",
      isActive: true,
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
      aiModelStatus: "READY",
      aiModelRequestedAt: new Date("2025-11-01T00:00:00.000Z"),
      aiModelReadyAt: new Date("2025-11-01T00:05:00.000Z"),
      aiModelLastError: null,
      aiModelAttempts: 2,
      behaviorModelStatus: "PENDING",
      behaviorModelRequestedAt: new Date("2025-12-01T00:00:00.000Z"),
      behaviorModelReadyAt: null,
      behaviorModelLastError: "queued for training",
      behaviorModelAttempts: 1,
    },
    {
      id: ORG_B,
      name: "Globex",
      plan: "BASIC",
      sizeProfile: "SMALL",
      isActive: true,
      createdAt: new Date("2025-02-01T00:00:00.000Z"),
      aiModelStatus: "NONE",
      aiModelRequestedAt: null,
      aiModelReadyAt: null,
      aiModelLastError: null,
      aiModelAttempts: 0,
      behaviorModelStatus: "NONE",
      behaviorModelRequestedAt: null,
      behaviorModelReadyAt: null,
      behaviorModelLastError: null,
      behaviorModelAttempts: 0,
    },
  ];

  const policies = [
    basePolicy(),
    basePolicy({ organizationId: ORG_B, enableBehaviorTracking: false }),
  ];

  const servers = [
    {
      id: "srv-a1",
      organizationId: ORG_A,
      domain: "alpha.example.com",
      status: "ONLINE",
      setupMode: "ORIGIN",
      mode: "PROTECT",
      maxRequestsPerSecond: 100,
      safeRequestsPerSecond: 80,
      probeRecommendation: "OK",
      dnsVerified: true,
      originReachable: true,
      gatewayReachable: true,
      lastProbeAt: new Date("2026-01-31T20:00:00.000Z"),
      lastHealthCheckAt: new Date("2026-01-31T21:00:00.000Z"),
      agentVersion: "1.4.0",
      agentOs: "linux",
      // Exactly 120 seconds before GENERATED_AT (freshness boundary).
      lastAgentAt: new Date(GENERATED_AT.getTime() - 120_000),
      tunnelUp: true,
      tunnelRegisteredAt: new Date("2026-01-01T00:00:00.000Z"),
      hubLastHandshakeAt: new Date("2026-01-31T23:59:00.000Z"),
      lastHandshakeAgeSec: 60,
      agentCpuPercent: 12.345,
      agentRamPercent: 40.126,
      agentDiskPercent: 55.555,
      agentLoadAvg1m: 0.456,
      estimatedMaxRps: 950,
      agentOriginOk: true,
      agentOriginLatMs: 42,
      behaviorLastSeenAt: new Date("2026-01-31T22:00:00.000Z"),
    },
    {
      id: "srv-a2",
      organizationId: ORG_A,
      domain: "beta.example.com",
      status: "DEGRADED",
      setupMode: "GUARD",
      mode: "MONITOR_ONLY",
      maxRequestsPerSecond: 50,
      safeRequestsPerSecond: 25,
      probeRecommendation: "DEGRADED",
      dnsVerified: true,
      originReachable: false,
      gatewayReachable: true,
      lastProbeAt: null,
      lastHealthCheckAt: null,
      agentVersion: "1.3.9",
      agentOs: "windows",
      // 121 seconds before GENERATED_AT (stale by one second).
      lastAgentAt: new Date(GENERATED_AT.getTime() - 121_000),
      tunnelUp: false,
      tunnelRegisteredAt: null,
      hubLastHandshakeAt: null,
      lastHandshakeAgeSec: null,
      agentCpuPercent: null,
      agentRamPercent: null,
      agentDiskPercent: null,
      agentLoadAvg1m: null,
      estimatedMaxRps: null,
      agentOriginOk: false,
      agentOriginLatMs: null,
      behaviorLastSeenAt: null,
    },
    {
      id: "srv-b1",
      organizationId: ORG_B,
      domain: "other.example.com",
      status: "ONLINE",
      setupMode: "GUARD",
      mode: "PROTECT",
      maxRequestsPerSecond: 10,
      safeRequestsPerSecond: 5,
      probeRecommendation: "OK",
      dnsVerified: true,
      originReachable: true,
      gatewayReachable: true,
      lastProbeAt: null,
      lastHealthCheckAt: null,
      agentVersion: "1.0.0",
      agentOs: "linux",
      lastAgentAt: new Date(GENERATED_AT.getTime() - 10_000),
      tunnelUp: true,
      tunnelRegisteredAt: null,
      hubLastHandshakeAt: null,
      lastHandshakeAgeSec: null,
      agentCpuPercent: null,
      agentRamPercent: null,
      agentDiskPercent: null,
      agentLoadAvg1m: null,
      estimatedMaxRps: null,
      agentOriginOk: null,
      agentOriginLatMs: null,
      behaviorLastSeenAt: null,
    },
  ];

  const ev = (partial: Record<string, unknown>) => ({
    organizationId: ORG_A,
    serverId: "srv-a1",
    countryCode: null,
    asn: null,
    decidedAtStage: null,
    ipType: null,
    reasonSummary: null,
    surgeDetected: false,
    simulationRunId: null,
    ...partial,
  });

  const securityEvents = [
    // Current period, org A
    ev({
      id: "e1",
      createdAt: new Date("2026-01-05T10:00:00.000Z"),
      decision: "BLOCK",
      riskScore: 95,
      path: "/login",
      countryCode: "US",
      asn: 111,
      decidedAtStage: "L7",
      ipType: "DATACENTER",
      reasonSummary: "SQL injection pattern",
      surgeDetected: true,
      simulationRunId: "sim-1",
      ipAddress: "203.0.113.10",
    }),
    ev({
      id: "e2",
      createdAt: new Date("2026-01-06T10:00:00.000Z"),
      decision: "CHALLENGE",
      riskScore: 60,
      path: "/login",
      countryCode: "US",
      asn: 111,
      decidedAtStage: "L4",
      ipType: "VPN_PROXY",
      reasonSummary: "Suspicious UA",
    }),
    ev({
      id: "e3",
      createdAt: new Date("2026-01-07T10:00:00.000Z"),
      serverId: "srv-a2",
      decision: "ALLOW",
      riskScore: 10,
      path: "/api/checkout",
      countryCode: "DE",
      asn: 222,
    }),
    ev({
      id: "e4",
      createdAt: new Date("2026-01-08T10:00:00.000Z"),
      serverId: "srv-a2",
      decision: "RATE_LIMIT",
      riskScore: 55,
      path: "/api/checkout",
      countryCode: "DE",
      asn: 222,
      decidedAtStage: "L7",
      ipType: "RESIDENTIAL",
      reasonSummary: "Rate limit exceeded",
      surgeDetected: true,
      simulationRunId: "sim-2",
    }),
    ev({
      id: "e5",
      createdAt: new Date("2026-01-09T10:00:00.000Z"),
      decision: "MONITOR",
      riskScore: 30,
      path: "/login",
      countryCode: "US",
      asn: 111,
      decidedAtStage: "L7",
      ipType: "DATACENTER",
      reasonSummary: "Suspicious UA",
    }),
    // Previous period, org A (2025-12-01T00:00:01Z .. 2026-01-01T00:00:00Z)
    ev({
      id: "p1",
      createdAt: new Date("2025-12-15T00:00:00.000Z"),
      decision: "BLOCK",
      riskScore: 80,
      path: "/login",
      countryCode: "US",
      asn: 111,
    }),
    ev({
      id: "p2",
      createdAt: new Date("2025-12-16T00:00:00.000Z"),
      decision: "ALLOW",
      riskScore: 5,
      path: "/home",
      countryCode: "US",
      asn: 111,
    }),
    ev({
      id: "p3",
      createdAt: new Date("2025-12-17T00:00:00.000Z"),
      serverId: "srv-a2",
      decision: "ALLOW",
      riskScore: 8,
      path: "/home",
      countryCode: "DE",
      asn: 222,
    }),
    // Out of both periods, org A
    ev({
      id: "o1",
      createdAt: new Date("2025-06-01T00:00:00.000Z"),
      decision: "BLOCK",
      riskScore: 99,
      path: "/out-of-period",
    }),
    // Current period, org B (must never leak)
    ev({
      id: "b1",
      organizationId: ORG_B,
      serverId: "srv-b1",
      createdAt: new Date("2026-01-10T00:00:00.000Z"),
      decision: "BLOCK",
      riskScore: 99,
      path: "/org-b-secret",
      countryCode: "ZZ",
      asn: 333,
      decidedAtStage: "L7",
      ipType: "TOR",
      reasonSummary: "Org B secret reason",
      surgeDetected: true,
      simulationRunId: "sim-b",
      ipAddress: "198.51.100.7",
    }),
  ];

  const reputationEntries = [
    {
      id: "r1",
      organizationId: ORG_A,
      ipAddress: "203.0.113.10",
      score: 95,
      banStatus: "PERMANENT",
      bannedUntil: null,
      bannedAt: new Date("2026-01-10T00:00:00.000Z"),
      banReason: "Repeated attacks",
      isManualBan: false,
      isAllowlisted: false,
      failedChecksCount: 5,
      jsFailCount: 2,
      advancedFailCount: 3,
      collectiveHitCount: 0,
      successfulChecks: 0,
      totalRequests: 100,
      lastSeenAt: new Date("2026-01-12T00:00:00.000Z"),
      asn: 111,
      asOrg: "CloudNet",
      isKnownBotnet: true,
      ipType: "DATACENTER",
      countryCode: "US",
      updatedAt: new Date("2026-01-12T00:00:00.000Z"),
    },
    {
      id: "r2",
      organizationId: ORG_A,
      ipAddress: "203.0.113.11",
      score: 70,
      banStatus: "TEMPORARY",
      bannedUntil: new Date("2025-11-01T01:00:00.000Z"),
      bannedAt: new Date("2025-11-01T00:00:00.000Z"),
      banReason: "Temporary ban",
      isManualBan: false,
      isAllowlisted: false,
      failedChecksCount: 2,
      jsFailCount: 1,
      advancedFailCount: 1,
      collectiveHitCount: 0,
      successfulChecks: 1,
      totalRequests: 40,
      lastSeenAt: new Date("2026-01-11T00:00:00.000Z"),
      asn: 222,
      asOrg: null,
      isKnownBotnet: false,
      ipType: "VPN_PROXY",
      countryCode: "DE",
      updatedAt: new Date("2026-01-11T00:00:00.000Z"),
    },
    {
      id: "r3",
      organizationId: ORG_A,
      ipAddress: "203.0.113.12",
      score: 20,
      banStatus: "NONE",
      bannedUntil: null,
      bannedAt: null,
      banReason: null,
      isManualBan: false,
      isAllowlisted: false,
      failedChecksCount: 0,
      jsFailCount: 0,
      advancedFailCount: 0,
      collectiveHitCount: 0,
      successfulChecks: 3,
      totalRequests: 12,
      lastSeenAt: new Date("2026-01-03T00:00:00.000Z"),
      asn: null,
      asOrg: null,
      isKnownBotnet: false,
      ipType: "UNKNOWN",
      countryCode: null,
      updatedAt: new Date("2026-01-03T00:00:00.000Z"),
    },
    {
      id: "r4",
      organizationId: ORG_B,
      ipAddress: "198.51.100.7",
      score: 99,
      banStatus: "PERMANENT",
      bannedUntil: null,
      bannedAt: new Date("2026-01-15T00:00:00.000Z"),
      banReason: "Org B",
      isManualBan: false,
      isAllowlisted: false,
      failedChecksCount: 9,
      jsFailCount: 9,
      advancedFailCount: 9,
      collectiveHitCount: 0,
      successfulChecks: 0,
      totalRequests: 999,
      lastSeenAt: new Date("2026-01-15T00:00:00.000Z"),
      asn: 333,
      asOrg: "EvilCorp",
      isKnownBotnet: true,
      ipType: "TOR",
      countryCode: "ZZ",
      updatedAt: new Date("2026-01-15T00:00:00.000Z"),
    },
  ];

  const behaviorDailyStats = [
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      visitCount: 30,
      pageViewCount: 90,
      uniqueVisitorCount: 25,
      totalSessionDurationMs: 300_000,
      sessionDurationCount: 10,
      bounceCount: 6,
      returningVisitCount: 9,
    },
    {
      serverId: "srv-a1",
      day: new Date("2026-01-20T00:00:00.000Z"),
      visitCount: 10,
      pageViewCount: 30,
      uniqueVisitorCount: 8,
      totalSessionDurationMs: 120_000,
      sessionDurationCount: 4,
      bounceCount: 2,
      returningVisitCount: 3,
    },
    {
      serverId: "srv-a2",
      day: new Date("2026-01-06T00:00:00.000Z"),
      visitCount: 3,
      pageViewCount: 6,
      uniqueVisitorCount: 3,
      totalSessionDurationMs: 30_000,
      sessionDurationCount: 1,
      bounceCount: 1,
      returningVisitCount: 0,
    },
    {
      serverId: "srv-b1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      visitCount: 1000,
      pageViewCount: 5000,
      uniqueVisitorCount: 900,
      totalSessionDurationMs: 9_000_000,
      sessionDurationCount: 500,
      bounceCount: 10,
      returningVisitCount: 800,
    },
    {
      serverId: "srv-a1",
      day: new Date("2025-12-15T00:00:00.000Z"),
      visitCount: 500,
      pageViewCount: 1500,
      uniqueVisitorCount: 400,
      totalSessionDurationMs: 3_000_000,
      sessionDurationCount: 100,
      bounceCount: 50,
      returningVisitCount: 200,
    },
  ];

  const behaviorPageStats = [
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/home",
      pageViews: 50,
      totalDwellMs: 150_000,
      maxDwellMs: 8000,
      entryCount: 20,
      exitCount: 10,
      avgScrollDepth: 0.5,
      totalScrollDepth: 0,
      scrollSampleCount: 0,
      longPauseCount: 0,
    },
    {
      serverId: "srv-a1",
      day: new Date("2026-01-20T00:00:00.000Z"),
      path: "/home",
      pageViews: 10,
      totalDwellMs: 20_000,
      maxDwellMs: 5000,
      entryCount: 4,
      exitCount: 2,
      avgScrollDepth: 0.5,
      totalScrollDepth: 0,
      scrollSampleCount: 0,
      longPauseCount: 0,
    },
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/pricing",
      pageViews: 40,
      totalDwellMs: 80_000,
      maxDwellMs: 6000,
      entryCount: 10,
      exitCount: 20,
      avgScrollDepth: 0.5,
      totalScrollDepth: 0,
      scrollSampleCount: 0,
      longPauseCount: 0,
    },
    {
      serverId: "srv-b1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/org-b-page",
      pageViews: 5000,
      totalDwellMs: 1_000_000,
      maxDwellMs: 100_000,
      entryCount: 1,
      exitCount: 1,
      avgScrollDepth: 0.5,
      totalScrollDepth: 0,
      scrollSampleCount: 0,
      longPauseCount: 0,
    },
    {
      serverId: "srv-a1",
      day: new Date("2025-12-15T00:00:00.000Z"),
      path: "/old-page",
      pageViews: 500,
      totalDwellMs: 100_000,
      maxDwellMs: 10_000,
      entryCount: 1,
      exitCount: 1,
      avgScrollDepth: 0.5,
      totalScrollDepth: 0,
      scrollSampleCount: 0,
      longPauseCount: 0,
    },
  ];

  const behaviorTransitionStats = [
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      sourcePath: "/home",
      destinationPath: "/pricing",
      transitionCount: 15,
    },
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      sourcePath: "/pricing",
      destinationPath: "/home",
      transitionCount: 5,
    },
    {
      serverId: "srv-b1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      sourcePath: "/org-b-page",
      destinationPath: "/org-b-other",
      transitionCount: 99,
    },
  ];

  const behaviorClickStats = [
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/pricing",
      elementLabel: "Buy",
      clickCount: 12,
      rageClickCount: 4,
    },
    {
      serverId: "srv-a1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/home",
      elementLabel: "Nav",
      clickCount: 30,
      rageClickCount: 0,
    },
    {
      serverId: "srv-b1",
      day: new Date("2026-01-05T00:00:00.000Z"),
      path: "/org-b-page",
      elementLabel: "Evil",
      clickCount: 500,
      rageClickCount: 50,
    },
  ];

  return {
    organizations,
    policies,
    servers,
    securityEvents,
    reputationEntries,
    behaviorDailyStats,
    behaviorPageStats,
    behaviorTransitionStats,
    behaviorClickStats,
  };
}

function baseOptions(
  overrides: Partial<BuildReportContextOptions> = {},
): BuildReportContextOptions {
  return {
    organizationId: ORG_A,
    actor: ACTOR_ADMIN,
    reportType: "PERIODIC",
    language: "ar",
    periodStart: PERIOD_START,
    periodEnd: PERIOD_END,
    includeBehavior: true,
    knowledgeVersion: "sha256:test-knowledge-version",
    generatedAt: GENERATED_AT,
    env: {},
    ...overrides,
  };
}

async function build(
  data: FakeReportContextData,
  overrides: Partial<BuildReportContextOptions> = {},
): Promise<{ context: ReportContext; fake: ReturnType<typeof createFakeReportContextPrisma> }> {
  const fake = createFakeReportContextPrisma(data);
  const context = await buildReportContext(
    fake.prisma as unknown as ReportContextPrisma,
    baseOptions(overrides),
  );
  return { context, fake };
}

// ==================================================================
// 1. Full aggregation + org scoping + determinism
// ==================================================================

test("builds a complete organization-scoped context", async () => {
  const { context } = await build(makeData());

  assert.equal(context.schemaVersion, REPORT_CONTEXT_SCHEMA_VERSION);
  assert.equal(context.report.type, "PERIODIC");
  assert.equal(context.report.language, "ar");
  assert.equal(context.report.periodStart, PERIOD_START.toISOString());
  assert.equal(context.report.periodEnd, PERIOD_END.toISOString());
  assert.equal(context.report.previousPeriodEnd, PERIOD_START.toISOString());
  assert.equal(
    context.report.previousPeriodStart,
    new Date(PERIOD_START.getTime() - (PERIOD_END.getTime() - PERIOD_START.getTime())).toISOString(),
  );
  assert.equal(context.report.timezone, "UTC");
  assert.equal(context.report.generatedAt, GENERATED_AT.toISOString());
  assert.equal(context.report.serverFilter, null);
  assert.equal(context.report.securityEventId, null);
  assert.equal(context.report.knowledgeVersion, "sha256:test-knowledge-version");

  // Organization
  assert.equal(context.organization.name, "Acme Corp");
  assert.equal(context.organization.plan, "PRO");
  assert.equal(context.organization.totalServers, 2);

  // Servers (org A only)
  assert.equal(context.servers.total, 2);
  assert.equal(context.servers.included, 2);
  assert.equal(context.servers.truncated, false);
  assert.deepEqual(context.servers.byStatus, {
    PENDING: 0,
    ONLINE: 1,
    DEGRADED: 1,
    OFFLINE: 0,
    MAINTENANCE: 0,
  });
  assert.deepEqual(context.servers.bySetupMode, { ORIGIN: 1, GUARD: 1 });
  assert.deepEqual(Object.keys(context.servers.byStatus), [...SERVER_STATUS_ORDER]);
  assert.deepEqual(
    Object.keys(context.servers.bySetupMode),
    [...SERVER_SETUP_MODE_ORDER],
  );
  assert.deepEqual(
    context.servers.items.map((s) => s.domain),
    ["alpha.example.com", "beta.example.com"],
  );

  const alpha = context.servers.items[0]!;
  assert.equal(alpha.status, "ONLINE");
  assert.equal(alpha.agentHeartbeatAgeSec, 120);
  assert.equal(alpha.agentHeartbeatFresh, true);
  assert.equal(alpha.agentCpuPercent, 12.35);
  assert.equal(alpha.agentRamPercent, 40.13);
  assert.equal(alpha.agentDiskPercent, 55.56);
  assert.equal(alpha.agentLoadAvg1m, 0.46);
  assert.equal(alpha.tunnelUp, true);
  assert.equal(alpha.lastProbeAt, "2026-01-31T20:00:00.000Z");
  assert.equal(alpha.lastAgentAt, "2026-01-31T23:58:00.000Z");

  const beta = context.servers.items[1]!;
  assert.equal(beta.status, "DEGRADED");
  assert.equal(beta.agentHeartbeatAgeSec, 121);
  assert.equal(beta.agentHeartbeatFresh, false);
  assert.equal(beta.agentCpuPercent, null);
  assert.equal(beta.lastProbeAt, null);

  // Security events (current period, org A only)
  assert.equal(context.securityEvents.totalEvents, 5);
  assert.deepEqual(context.securityEvents.byDecision, {
    ALLOW: 1,
    MONITOR: 1,
    RATE_LIMIT: 1,
    CHALLENGE: 1,
    BLOCK: 1,
  });
  assert.deepEqual(Object.keys(context.securityEvents.byDecision), [
    ...DECISION_ORDER,
  ]);
  assert.equal(context.securityEvents.riskScore.average, 50);
  assert.equal(context.securityEvents.riskScore.max, 95);
  assert.equal(context.securityEvents.surgeDetectedEvents, 2);
  assert.equal(context.securityEvents.simulationLinkedEvents, 2);

  assert.deepEqual(context.securityEvents.topRoutes, [
    { path: "/login", count: 3 },
    { path: "/api/checkout", count: 2 },
  ]);
  assert.deepEqual(context.securityEvents.topCountries, [
    { countryCode: "US", count: 3 },
    { countryCode: "DE", count: 2 },
  ]);
  assert.deepEqual(context.securityEvents.topNetworks, [
    { asn: 111, label: "CloudNet", count: 3 },
    { asn: 222, label: null, count: 2 },
  ]);
  assert.equal(
    context.securityEvents.threatSignals.explicitThreatCategoryAvailable,
    false,
  );
  assert.deepEqual(context.securityEvents.threatSignals.byDetectionStage, [
    { stage: "L7", count: 3 },
    { stage: "L4", count: 1 },
  ]);
  assert.deepEqual(context.securityEvents.threatSignals.byIpType, [
    { ipType: "DATACENTER", count: 2 },
    { ipType: "RESIDENTIAL", count: 1 },
    { ipType: "VPN_PROXY", count: 1 },
  ]);
  assert.deepEqual(context.securityEvents.threatSignals.topReasons, [
    { reason: "Suspicious UA", count: 2 },
    { reason: "Rate limit exceeded", count: 1 },
    { reason: "SQL injection pattern", count: 1 },
  ]);

  // Previous-period comparison
  const cmp = context.securityEvents.comparison;
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.previousPeriodStart, context.report.previousPeriodStart);
  assert.equal(cmp.previousPeriodEnd, context.report.previousPeriodEnd);
  assert.deepEqual(cmp.totalEvents, {
    current: 5,
    previous: 3,
    absoluteChange: 2,
    percentChange: 66.67,
    percentChangeUnavailableReason: null,
  });
  assert.deepEqual(cmp.byDecision.BLOCK, {
    current: 1,
    previous: 1,
    absoluteChange: 0,
    percentChange: 0,
    percentChangeUnavailableReason: null,
  });
  assert.deepEqual(cmp.byDecision.ALLOW, {
    current: 1,
    previous: 2,
    absoluteChange: -1,
    percentChange: -50,
    percentChangeUnavailableReason: null,
  });
  assert.equal(cmp.byDecision.MONITOR.previous, 0);
  assert.equal(cmp.byDecision.MONITOR.percentChange, null);
  assert.equal(
    cmp.byDecision.MONITOR.percentChangeUnavailableReason,
    "PREVIOUS_PERIOD_ZERO",
  );
  assert.deepEqual(Object.keys(cmp.byDecision), [...DECISION_ORDER]);

  // Reputation (org A only, no IP addresses)
  assert.equal(context.reputation.totalEntries, 3);
  assert.deepEqual(context.reputation.byBanStatus, {
    NONE: 1,
    TEMPORARY: 1,
    PERMANENT: 1,
  });
  assert.deepEqual(Object.keys(context.reputation.byBanStatus), [
    ...BAN_STATUS_ORDER,
  ]);
  assert.equal(context.reputation.knownBotnetEntries, 1);
  assert.equal(context.reputation.bannedInPeriod, 1);
  assert.deepEqual(
    context.reputation.topEntries.map((entry) => entry.score),
    [95, 70],
  );
  const topEntry = context.reputation.topEntries[0]!;
  assert.equal(topEntry.banStatus, "PERMANENT");
  assert.equal(topEntry.isKnownBotnet, true);
  assert.equal(topEntry.asn, 111);
  assert.equal(topEntry.asOrg, "CloudNet");
  assert.equal(topEntry.bannedAt, "2026-01-10T00:00:00.000Z");
  assert.equal(topEntry.lastSeenAt, "2026-01-12T00:00:00.000Z");
  assert.equal("ipAddress" in topEntry, false);

  // Policy
  assert.equal(context.policy.configured, true);
  assert.equal(context.policy.values?.permanentBanScore, 80);
  assert.equal(context.policy.values?.behaviorExcludedPathsCount, 2);
  assert.equal(context.policy.values?.behaviorSampleRate, 0.26);
  assert.equal(context.policy.values?.assistantDailyMessageLimit, 50);
  assert.equal("assistantEnabled" in (context.policy.values ?? {}), false);

  // AI model status
  assert.deepEqual(context.aiModels.organizationAnomaly, {
    status: "READY",
    requestedAt: "2025-11-01T00:00:00.000Z",
    readyAt: "2025-11-01T00:05:00.000Z",
    lastError: null,
    attempts: 2,
  });
  assert.deepEqual(context.aiModels.behaviorModel, {
    status: "PENDING",
    requestedAt: "2025-12-01T00:00:00.000Z",
    readyAt: null,
    lastError: "queued for training",
    attempts: 1,
  });

  // Behavior (available)
  assert.equal(context.behavior.state, "AVAILABLE");
  assert.equal(context.behavior.requested, true);
  assert.equal(context.behavior.trackingEnabled, true);
  assert.equal(context.behavior.permissionGranted, true);
  assert.equal(context.behavior.minimumVisitsRequired, 20);
  assert.equal(context.behavior.reason, null);
  const metrics = context.behavior.metrics!;
  assert.equal(metrics.periodStartDay, "2026-01-01");
  assert.equal(metrics.periodEndDay, "2026-01-31");
  assert.equal(metrics.totalVisits, 43);
  assert.equal(metrics.totalPageViews, 126);
  assert.equal(metrics.sumOfDailyUniqueVisitors, 36);
  assert.equal(metrics.avgSessionDurationMs, 30_000);
  assert.equal(metrics.bounceRatePercent, 20.93);
  assert.equal(metrics.returningVisitPercent, 27.91);
  assert.equal(metrics.returningVisitorPercent, null);
  assert.equal(metrics.returningVisitorPercentSupported, false);
  assert.deepEqual(metrics.topPages, [
    {
      path: "/home",
      pageViews: 60,
      avgDwellMs: 2833,
      maxDwellMs: 8000,
      entryCount: 24,
      exitCount: 12,
    },
    {
      path: "/pricing",
      pageViews: 40,
      avgDwellMs: 2000,
      maxDwellMs: 6000,
      entryCount: 10,
      exitCount: 20,
    },
  ]);
  assert.deepEqual(metrics.topExitPages, [
    { path: "/pricing", exitCount: 20, pageViews: 40, exitRatePercent: 50 },
    { path: "/home", exitCount: 12, pageViews: 60, exitRatePercent: 20 },
  ]);
  assert.deepEqual(metrics.navigationPaths, [
    { sourcePath: "/home", destinationPath: "/pricing", transitionCount: 15 },
    { sourcePath: "/pricing", destinationPath: "/home", transitionCount: 5 },
  ]);
  assert.deepEqual(metrics.clickTargets, [
    { path: "/pricing", elementLabel: "Buy", clickCount: 12, rageClickCount: 4 },
    { path: "/home", elementLabel: "Nav", clickCount: 30, rageClickCount: 0 },
  ]);
  assert.equal(metrics.totalClicks, 42);
  assert.equal(metrics.totalRageClicks, 4);

  // Data quality
  const sectionStatus = Object.fromEntries(
    context.dataQuality.sections.map((section) => [section.section, section.status]),
  );
  assert.deepEqual(sectionStatus, {
    organization: "OK",
    servers: "OK",
    securityEvents: "OK",
    periodComparison: "OK",
    reputation: "OK",
    policy: "OK",
    aiModels: "OK",
    behavior: "OK",
  });
  assert.equal(context.dataQuality.partial, false);
  assert.deepEqual(context.dataQuality.truncatedSections, []);
  assert.ok(
    context.dataQuality.missingMetrics.some((note) =>
      note.startsWith("threatCategory:"),
    ),
  );
  assert.ok(
    context.dataQuality.missingMetrics.some((note) =>
      note.startsWith("returningVisitorPercent:"),
    ),
  );

  // Budget
  assert.equal(context.budget.maxTokens, DEFAULT_REPORT_CONTEXT_MAX_TOKENS);
  assert.equal(context.budget.withinBudget, true);
  assert.deepEqual(context.budget.reductionsApplied, []);
  assert.ok(context.budget.estimatedTokens > 0);
  assert.ok(context.budget.estimatedTokens <= context.budget.maxTokens);
});

test("never leaks other organizations, out-of-period rows, IPs or raw visitor identifiers", async () => {
  const { context } = await build(makeData());
  const json = JSON.stringify(context);

  assert.equal(json.includes("other.example.com"), false);
  assert.equal(json.includes("Globex"), false);
  assert.equal(json.includes("org-b-secret"), false);
  assert.equal(json.includes("Org B secret reason"), false);
  assert.equal(json.includes("EvilCorp"), false);
  assert.equal(json.includes("out-of-period"), false);
  assert.equal(json.includes("/org-b-page"), false);
  assert.equal(json.includes("org-b-other"), false);
  assert.equal(json.includes("203.0.113.10"), false);
  assert.equal(json.includes("203.0.113.11"), false);
  assert.equal(json.includes("198.51.100.7"), false);
  assert.equal(json.includes("ipAddress"), false);
  assert.equal(json.includes("visitorId"), false);
  assert.equal(json.includes("sessionId"), false);

  assert.deepEqual(
    context.servers.items.map((server) => server.domain),
    ["alpha.example.com", "beta.example.com"],
  );
  assert.deepEqual(
    context.securityEvents.topRoutes.map((route) => route.path),
    ["/login", "/api/checkout"],
  );
  assert.deepEqual(
    context.securityEvents.topNetworks.map((network) => network.asn),
    [111, 222],
  );
  assert.deepEqual(
    context.behavior.metrics?.topPages.map((page) => page.path),
    ["/home", "/pricing"],
  );
});

test("is deterministic and keeps a stable key order", async () => {
  const data = makeData();
  const { context: first } = await build(data);
  const { context: second } = await build(data);

  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(Object.keys(first), [
    "schemaVersion",
    "report",
    "organization",
    "servers",
    "securityEvents",
    "reputation",
    "policy",
    "aiModels",
    "behavior",
    "dataQuality",
    "budget",
  ]);
  assert.deepEqual(Object.keys(first.report), [
    "type",
    "language",
    "periodStart",
    "periodEnd",
    "previousPeriodStart",
    "previousPeriodEnd",
    "timezone",
    "generatedAt",
    "serverFilter",
    "securityEventId",
    "knowledgeVersion",
  ]);
  assert.deepEqual(Object.keys(first.securityEvents), [
    "totalEvents",
    "byDecision",
    "riskScore",
    "surgeDetectedEvents",
    "simulationLinkedEvents",
    "topRoutes",
    "topCountries",
    "topNetworks",
    "threatSignals",
    "comparison",
  ]);
  assert.deepEqual(Object.keys(first.behavior), [
    "state",
    "requested",
    "trackingEnabled",
    "permissionGranted",
    "minimumVisitsRequired",
    "reason",
    "metrics",
  ]);
});

// ==================================================================
// 2. Period boundaries & zero previous period
// ==================================================================

test("applies period boundaries precisely and routes boundary events to the previous period", async () => {
  const data: FakeReportContextData = {
    organizations: makeData().organizations,
    policies: [basePolicy({ enableBehaviorTracking: false })],
    securityEvents: [
      {
        id: "at-start",
        organizationId: ORG_A,
        serverId: null,
        createdAt: PERIOD_START,
        decision: "ALLOW",
        riskScore: 1,
        path: "/a",
      },
      {
        id: "at-end",
        organizationId: ORG_A,
        serverId: null,
        createdAt: PERIOD_END,
        decision: "ALLOW",
        riskScore: 1,
        path: "/b",
      },
      {
        id: "before-start",
        organizationId: ORG_A,
        serverId: null,
        createdAt: new Date(PERIOD_START.getTime() - 1),
        decision: "ALLOW",
        riskScore: 1,
        path: "/c",
      },
      {
        id: "after-end",
        organizationId: ORG_A,
        serverId: null,
        createdAt: new Date(PERIOD_END.getTime() + 1),
        decision: "BLOCK",
        riskScore: 99,
        path: "/d",
      },
    ],
  };

  const { context } = await build(data, { includeBehavior: false });

  assert.equal(context.securityEvents.totalEvents, 2);
  assert.equal(context.securityEvents.comparison.totalEvents.previous, 1);
  assert.equal(context.securityEvents.comparison.totalEvents.current, 2);
  assert.equal(context.securityEvents.comparison.totalEvents.percentChange, 100);
  assert.equal(context.securityEvents.comparison.comparable, true);
  assert.deepEqual(
    context.securityEvents.topRoutes.map((route) => route.path),
    ["/a", "/b"],
  );
});

test("reports null percentage change when the previous period has no events", async () => {
  const data: FakeReportContextData = {
    organizations: makeData().organizations,
    policies: [basePolicy({ enableBehaviorTracking: false })],
    securityEvents: makeData().securityEvents.filter(
      (event) => event.createdAt >= PERIOD_START && event.createdAt <= PERIOD_END && event.organizationId === ORG_A,
    ),
  };

  const { context } = await build(data, { includeBehavior: false });

  assert.equal(context.securityEvents.totalEvents, 5);
  const total = context.securityEvents.comparison.totalEvents;
  assert.equal(total.previous, 0);
  assert.equal(total.absoluteChange, 5);
  assert.equal(total.percentChange, null);
  assert.equal(total.percentChangeUnavailableReason, "PREVIOUS_PERIOD_ZERO");
  assert.equal(context.securityEvents.comparison.comparable, false);
  const comparisonSection = context.dataQuality.sections.find(
    (section) => section.section === "periodComparison",
  );
  assert.equal(comparisonSection?.status, "PARTIAL");
  assert.equal(context.dataQuality.partial, true);
});

// ==================================================================
// 3. Empty data
// ==================================================================

test("produces an empty-safe context with no rows", async () => {
  const data: FakeReportContextData = {
    organizations: makeData().organizations,
    policies: [basePolicy()],
  };

  const { context } = await build(data);

  assert.equal(context.servers.total, 0);
  assert.equal(context.servers.included, 0);
  assert.equal(context.servers.truncated, false);
  assert.deepEqual(context.servers.items, []);
  assert.equal(context.securityEvents.totalEvents, 0);
  assert.deepEqual(context.securityEvents.byDecision, {
    ALLOW: 0,
    MONITOR: 0,
    RATE_LIMIT: 0,
    CHALLENGE: 0,
    BLOCK: 0,
  });
  assert.equal(context.securityEvents.riskScore.average, null);
  assert.equal(context.securityEvents.riskScore.max, null);
  assert.equal(context.securityEvents.surgeDetectedEvents, 0);
  assert.equal(context.securityEvents.simulationLinkedEvents, 0);
  assert.deepEqual(context.securityEvents.topRoutes, []);
  assert.deepEqual(context.securityEvents.topCountries, []);
  assert.deepEqual(context.securityEvents.topNetworks, []);
  assert.deepEqual(context.securityEvents.threatSignals.byDetectionStage, []);
  assert.deepEqual(context.securityEvents.threatSignals.byIpType, []);
  assert.deepEqual(context.securityEvents.threatSignals.topReasons, []);
  assert.equal(context.securityEvents.comparison.totalEvents.percentChange, null);
  assert.equal(context.reputation.totalEntries, 0);
  assert.deepEqual(context.reputation.topEntries, []);
  assert.equal(context.behavior.state, "INSUFFICIENT_DATA");
  assert.equal(context.behavior.metrics, null);

  const sectionStatus = Object.fromEntries(
    context.dataQuality.sections.map((section) => [section.section, section.status]),
  );
  assert.equal(sectionStatus.servers, "EMPTY");
  assert.equal(sectionStatus.securityEvents, "EMPTY");
  assert.equal(sectionStatus.reputation, "EMPTY");
  assert.equal(sectionStatus.periodComparison, "PARTIAL");
  assert.equal(sectionStatus.policy, "OK");
  assert.equal(sectionStatus.behavior, "UNAVAILABLE");
  assert.equal(context.dataQuality.partial, true);
  assert.equal(context.budget.withinBudget, true);
});

// ==================================================================
// 4. Behavior availability states
// ==================================================================

test("behavior NOT_REQUESTED skips all behavior queries", async () => {
  const { context, fake } = await build(makeData(), { includeBehavior: false });

  assert.equal(context.behavior.state, "NOT_REQUESTED");
  assert.equal(context.behavior.requested, false);
  assert.equal(context.behavior.trackingEnabled, true);
  assert.equal(context.behavior.permissionGranted, true);
  assert.equal(context.behavior.metrics, null);
  assert.ok(context.behavior.reason);
  assert.equal(fake.countCalls("behaviorDailyStat"), 0);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
  assert.equal(fake.countCalls("behaviorTransitionStat"), 0);
  assert.equal(fake.countCalls("behaviorClickStat"), 0);
  const section = context.dataQuality.sections.find((s) => s.section === "behavior");
  assert.equal(section?.status, "UNAVAILABLE");
  assert.ok(
    context.dataQuality.missingMetrics.some((note) => note === "behaviorMetrics: NOT_REQUESTED"),
  );
});

test("behavior DISABLED when organization policy disables tracking", async () => {
  const data = makeData();
  data.policies = [basePolicy({ enableBehaviorTracking: false })];

  const { context, fake } = await build(data);

  assert.equal(context.behavior.state, "DISABLED");
  assert.equal(context.behavior.requested, true);
  assert.equal(context.behavior.trackingEnabled, false);
  assert.equal(context.behavior.permissionGranted, true);
  assert.equal(context.behavior.metrics, null);
  assert.match(context.behavior.reason ?? "", /disabled/i);
  assert.equal(fake.countCalls("behaviorDailyStat"), 0);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
});

test("behavior PERMISSION_DENIED is enforced from the server-side actor permissions", async () => {
  const { context, fake } = await build(makeData(), {
    actor: ACTOR_NO_BEHAVIOR,
    includeBehavior: true,
  });

  assert.equal(context.behavior.state, "PERMISSION_DENIED");
  assert.equal(context.behavior.requested, true);
  assert.equal(context.behavior.trackingEnabled, true);
  assert.equal(context.behavior.permissionGranted, false);
  assert.equal(context.behavior.metrics, null);
  assert.match(context.behavior.reason ?? "", /behavior:view/);
  assert.equal(fake.countCalls("behaviorDailyStat"), 0);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
  assert.equal(fake.countCalls("behaviorTransitionStat"), 0);
  assert.equal(fake.countCalls("behaviorClickStat"), 0);
});

test("behavior INSUFFICIENT_DATA when eligible visits are below the minimum", async () => {
  // Org-wide eligible visits are 43 (30 + 10 + 3); the threshold is 44.
  const { context, fake } = await build(makeData(), { behaviorMinVisits: 44 });

  assert.equal(context.behavior.state, "INSUFFICIENT_DATA");
  assert.equal(context.behavior.minimumVisitsRequired, 44);
  assert.equal(context.behavior.metrics, null);
  assert.match(context.behavior.reason ?? "", /44/);
  assert.equal(fake.countCalls("behaviorDailyStat", "aggregate"), 1);
  assert.equal(fake.countCalls("behaviorPageStat"), 0);
  assert.equal(fake.countCalls("behaviorTransitionStat"), 0);
  assert.equal(fake.countCalls("behaviorClickStat"), 0);
});

test("behavior INSUFFICIENT_DATA threshold is configurable through env", async () => {
  const { context } = await build(makeData(), {
    behaviorMinVisits: undefined,
    env: { REPORT_BEHAVIOR_MIN_VISITS: "50" },
  });

  assert.equal(context.behavior.state, "INSUFFICIENT_DATA");
  assert.equal(context.behavior.minimumVisitsRequired, 50);
});

test("behavior AVAILABLE for any actor holding behavior:view", async () => {
  const { context } = await build(makeData(), {
    actor: {
      userId: "viewer-with-behavior",
      role: "VIEWER",
      permissions: ["reports:view", "behavior:view"],
    },
  });

  assert.equal(context.behavior.state, "AVAILABLE");
  assert.equal(context.behavior.metrics?.totalVisits, 43);
});

// ==================================================================
// 5. Server filter scoping
// ==================================================================

test("server filter scopes servers, events, comparison and behavior to that server", async () => {
  const { context } = await build(makeData(), { serverId: "srv-a2" });

  assert.deepEqual(context.report.serverFilter, {
    serverId: "srv-a2",
    domain: "beta.example.com",
  });
  assert.equal(context.servers.total, 1);
  assert.equal(context.servers.included, 1);
  assert.deepEqual(
    context.servers.items.map((server) => server.domain),
    ["beta.example.com"],
  );
  assert.equal(context.servers.byStatus.DEGRADED, 1);
  assert.equal(context.servers.byStatus.ONLINE, 0);

  assert.equal(context.securityEvents.totalEvents, 2);
  assert.equal(context.securityEvents.byDecision.ALLOW, 1);
  assert.equal(context.securityEvents.byDecision.RATE_LIMIT, 1);
  assert.equal(context.securityEvents.surgeDetectedEvents, 1);
  assert.equal(context.securityEvents.simulationLinkedEvents, 1);
  assert.deepEqual(context.securityEvents.topRoutes, [
    { path: "/api/checkout", count: 2 },
  ]);
  assert.deepEqual(context.securityEvents.comparison.totalEvents, {
    current: 2,
    previous: 1,
    absoluteChange: 1,
    percentChange: 100,
    percentChangeUnavailableReason: null,
  });

  // srv-a2 only has 3 eligible visits (< 20).
  assert.equal(context.behavior.state, "INSUFFICIENT_DATA");
  assert.equal(context.behavior.metrics, null);
});

test("server filter scopes previous-period comparison to the selected server", async () => {
  const { context } = await build(makeData(), { serverId: "srv-a1" });

  assert.equal(context.securityEvents.totalEvents, 3);
  assert.deepEqual(context.securityEvents.comparison.totalEvents, {
    current: 3,
    previous: 2,
    absoluteChange: 1,
    percentChange: 50,
    percentChangeUnavailableReason: null,
  });
});

test("rejects a server id that belongs to another organization", async () => {
  const fake = createFakeReportContextPrisma(makeData());
  await assert.rejects(
    () =>
      buildReportContext(
        fake.prisma as unknown as ReportContextPrisma,
        baseOptions({ serverId: "srv-b1" }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReportContextError);
      assert.equal(error.code, "SERVER_NOT_FOUND");
      assert.equal(error.statusCode, 404);
      return true;
    },
  );
});

// ==================================================================
// 6. Per-section limits & truncation
// ==================================================================

test("honors per-section limits and flags truncated servers", async () => {
  const limits = {
    maxServers: 1,
    maxTopRoutes: 1,
    maxTopCountries: 1,
    maxTopNetworks: 1,
    maxTopDetectionStages: 1,
    maxTopIpTypes: 1,
    maxTopReasons: 1,
    maxReputationEntries: 1,
    maxBehaviorPages: 1,
    maxBehaviorExitPages: 1,
    maxBehaviorNavigationPaths: 1,
    maxBehaviorClickTargets: 1,
  };
  const { context } = await build(makeData(), { limits });

  assert.equal(context.servers.total, 2);
  assert.equal(context.servers.included, 1);
  assert.equal(context.servers.truncated, true);
  assert.deepEqual(
    context.servers.items.map((server) => server.domain),
    ["alpha.example.com"],
  );
  const serversSection = context.dataQuality.sections.find(
    (section) => section.section === "servers",
  );
  assert.equal(serversSection?.status, "PARTIAL");
  assert.equal(context.dataQuality.partial, true);

  assert.deepEqual(context.securityEvents.topRoutes, [
    { path: "/login", count: 3 },
  ]);
  assert.deepEqual(context.securityEvents.topCountries, [
    { countryCode: "US", count: 3 },
  ]);
  assert.deepEqual(context.securityEvents.topNetworks, [
    { asn: 111, label: "CloudNet", count: 3 },
  ]);
  assert.deepEqual(context.securityEvents.threatSignals.byDetectionStage, [
    { stage: "L7", count: 3 },
  ]);
  assert.deepEqual(context.securityEvents.threatSignals.byIpType, [
    { ipType: "DATACENTER", count: 2 },
  ]);
  assert.deepEqual(context.securityEvents.threatSignals.topReasons, [
    { reason: "Suspicious UA", count: 2 },
  ]);
  assert.equal(context.reputation.topEntries.length, 1);
  assert.equal(context.reputation.topEntries[0]?.score, 95);

  const metrics = context.behavior.metrics!;
  assert.equal(metrics.topPages.length, 1);
  assert.equal(metrics.topPages[0]?.path, "/home");
  assert.equal(metrics.topExitPages.length, 1);
  assert.equal(metrics.topExitPages[0]?.path, "/pricing");
  assert.equal(metrics.navigationPaths.length, 1);
  assert.equal(metrics.navigationPaths[0]?.transitionCount, 15);
  assert.equal(metrics.clickTargets.length, 1);
  assert.equal(metrics.clickTargets[0]?.elementLabel, "Buy");
});

// ==================================================================
// 7. Token budget enforcement
// ==================================================================

test("enforceContextBudget leaves a context untouched when within budget", async () => {
  const { context } = await build(makeData());
  const before = JSON.stringify({
    topRoutes: context.securityEvents.topRoutes,
    topEntries: context.reputation.topEntries,
    servers: context.servers.items.length,
  });

  const same = enforceContextBudget(context, 1_000_000);

  assert.equal(same, context);
  assert.deepEqual(same.budget.reductionsApplied, []);
  assert.equal(same.budget.withinBudget, true);
  assert.equal(same.budget.maxTokens, 1_000_000);
  assert.equal(
    JSON.stringify({
      topRoutes: same.securityEvents.topRoutes,
      topEntries: same.reputation.topEntries,
      servers: same.servers.items.length,
    }),
    before,
  );
});

test("reduces non-critical lists deterministically to fit a tight token budget", async () => {
  const { context: baseline } = await build(makeData());
  const fullEstimate = baseline.budget.estimatedTokens;
  // Probe the smallest achievable estimate (all reducible lists emptied).
  const { context: minimal } = await build(makeData(), { maxTokens: 1 });
  const minEstimate = minimal.budget.estimatedTokens;
  assert.ok(minEstimate < fullEstimate);
  const tight = Math.floor((fullEstimate + minEstimate) / 2);

  const { context } = await build(makeData(), { maxTokens: tight });

  assert.equal(context.budget.maxTokens, tight);
  assert.ok(context.budget.reductionsApplied.length > 0);
  assert.ok(context.dataQuality.truncatedSections.length > 0);
  assert.equal(context.dataQuality.partial, true);
  assert.equal(context.budget.withinBudget, true);
  assert.ok(context.budget.estimatedTokens <= tight);
  assert.equal(context.budget.withinBudget, context.budget.estimatedTokens <= tight);

  // Critical aggregates survive budget reductions.
  assert.equal(context.organization.name, "Acme Corp");
  assert.equal(context.securityEvents.totalEvents, 5);
  assert.equal(context.securityEvents.byDecision.BLOCK, 1);
  assert.equal(context.behavior.state, "AVAILABLE");
  assert.equal(context.behavior.metrics?.totalVisits, 43);

  // A truncated section must be marked PARTIAL with a note.
  for (const sectionName of context.dataQuality.truncatedSections) {
    const section = context.dataQuality.sections.find(
      (item) => item.section === sectionName,
    );
    assert.ok(section);
    assert.notEqual(section.status, "OK");
    assert.ok(
      section.notes.some((note) => /token budget/i.test(note)),
      `section ${sectionName} should note budget reduction`,
    );
  }

  // Deterministic for identical inputs.
  const { context: again } = await build(makeData(), { maxTokens: tight });
  assert.deepEqual(again.budget, context.budget);
  assert.equal(JSON.stringify(again), JSON.stringify(context));
});

test("reports withinBudget=false when the context cannot fit, without dropping critical data", async () => {
  const { context } = await build(makeData(), { maxTokens: 50 });

  assert.equal(context.budget.withinBudget, false);
  assert.ok(context.budget.estimatedTokens > 50);
  assert.ok(context.budget.reductionsApplied.length > 0);
  assert.deepEqual(context.servers.items, []);
  assert.equal(context.servers.included, 0);
  assert.equal(context.servers.truncated, true);
  assert.equal(context.organization.name, "Acme Corp");
  assert.equal(context.securityEvents.totalEvents, 5);
  assert.equal(context.securityEvents.byDecision.BLOCK, 1);
});

// ==================================================================
// 8. Missing policy / errors / config
// ==================================================================

test("handles a missing policy row with safe defaults", async () => {
  const data = makeData();
  data.policies = [];

  const { context } = await build(data);

  assert.equal(context.policy.configured, false);
  assert.equal(context.policy.values, null);
  const policySection = context.dataQuality.sections.find(
    (section) => section.section === "policy",
  );
  assert.equal(policySection?.status, "UNAVAILABLE");
  assert.equal(context.behavior.state, "DISABLED");
  assert.equal(context.dataQuality.partial, true);
  // permanentBanScore falls back to 9, so the score-20 entry now qualifies.
  assert.deepEqual(
    context.reputation.topEntries.map((entry) => entry.score),
    [95, 70, 20],
  );
});

test("throws typed errors for missing organization and database failures", async () => {
  const emptyFake = createFakeReportContextPrisma({});
  await assert.rejects(
    () =>
      buildReportContext(
        emptyFake.prisma as unknown as ReportContextPrisma,
        baseOptions(),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReportContextError);
      assert.equal(error.code, "ORGANIZATION_NOT_FOUND");
      assert.equal(error.statusCode, 404);
      return true;
    },
  );

  const failingFake = createFakeReportContextPrisma(makeData());
  failingFake.prisma.securityEvent!.groupBy = async () => {
    throw new Error("connection lost password=hunter2");
  };
  await assert.rejects(
    () =>
      buildReportContext(
        failingFake.prisma as unknown as ReportContextPrisma,
        baseOptions(),
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReportContextError);
      assert.equal(error.code, "DATABASE_ERROR");
      assert.equal(error.statusCode, 500);
      assert.equal(error.message, "تعذر جمع بيانات التقرير من قاعدة البيانات");
      assert.equal(error.message.includes("hunter2"), false);
      return true;
    },
  );
});

test("readReportContextConfig applies defaults, overrides and fallbacks", () => {
  assert.deepEqual(readReportContextConfig({}), {
    maxTokens: DEFAULT_REPORT_CONTEXT_MAX_TOKENS,
    behaviorMinVisits: DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
    agentFreshWindowSec: DEFAULT_AGENT_FRESH_WINDOW_SEC,
  });
  assert.deepEqual(
    readReportContextConfig({
      REPORT_CONTEXT_MAX_TOKENS: "5000",
      REPORT_BEHAVIOR_MIN_VISITS: "7",
      AGENT_FRESH_WINDOW_SEC: "60",
    }),
    { maxTokens: 5000, behaviorMinVisits: 7, agentFreshWindowSec: 60 },
  );
  assert.deepEqual(
    readReportContextConfig({
      REPORT_CONTEXT_MAX_TOKENS: "abc",
      REPORT_BEHAVIOR_MIN_VISITS: "-5",
      AGENT_FRESH_WINDOW_SEC: "0",
    }),
    {
      maxTokens: DEFAULT_REPORT_CONTEXT_MAX_TOKENS,
      behaviorMinVisits: DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
      agentFreshWindowSec: DEFAULT_AGENT_FRESH_WINDOW_SEC,
    },
  );
  assert.equal(
    readReportContextConfig({ REPORT_CONTEXT_MAX_TOKENS: "12.9" }).maxTokens,
    12,
  );
});
