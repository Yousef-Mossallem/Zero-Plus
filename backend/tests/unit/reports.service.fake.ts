// backend/tests/unit/reports.service.fake.ts
// In-memory fakes for the Step 89 ReportsService pipeline tests.
// - Extends the context fake with `report` and `notification` models.
// - Provides a mock Gemini adapter (records calls, scriptable behavior).
// - Provides a lightweight Fastify stub (prisma, log, broadcastToOrg).
// No database, no network, no real Gemini calls.

import {
  createFakeReportContextPrisma,
  type FakeReportContextData,
  type RecordedCall,
  type Row,
} from "./reports.context.fake.js";
import {
  createFakeAiUsageModels,
  type FakeAiUsageModels,
} from "./ai-usage.fake.js";
import type { ReportsGeminiAdapter } from "../../src/modules/reports/reports.service.js";
import type {
  ChatMessageInput,
  GeminiChatOptions,
  GeminiContextReportInput,
  GeminiGenerateResult,
  GeminiRequestOptions,
} from "../../src/modules/reports/gemini.client.js";

// ==================================================================
// Fixture constants
// ==================================================================

export const SERVICE_ORG_A = "org-a";
export const SERVICE_ORG_B = "org-b";
export const SERVICE_PERIOD_START = new Date("2026-01-01T00:00:00.000Z");
export const SERVICE_PERIOD_END = new Date("2026-01-31T23:59:59.000Z");
export const SERVICE_NOW = new Date("2026-02-01T00:00:00.000Z");

// ==================================================================
// Fake service data
// ==================================================================

export interface FakeServiceData extends FakeReportContextData {
  reports?: Row[];
  notifications?: Row[];
}

function basePolicy(
  organizationId: string,
  overrides: Record<string, unknown> = {},
): Row {
  return {
    organizationId,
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
    aiAdditionalMonthlyBudgetUsd: "0",
    ...overrides,
  };
}

/**
 * Deterministic fixture:
 * - Org A: 3 security events in January 2026, behavior tracking enabled,
 *   30 eligible visits on 2026-01-05 (>= default threshold 20).
 * - Org B: 1 security event in January 2026, behavior tracking disabled.
 */
export function makeServiceData(
  overrides: Partial<FakeServiceData> = {},
): FakeServiceData {
  const organizations: Row[] = [
    {
      id: SERVICE_ORG_A,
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
      behaviorModelStatus: "READY",
      behaviorModelRequestedAt: new Date("2025-12-01T00:00:00.000Z"),
      behaviorModelReadyAt: new Date("2025-12-01T00:05:00.000Z"),
      behaviorModelLastError: null,
      behaviorModelAttempts: 1,
    },
    {
      id: SERVICE_ORG_B,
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

  const policies: Row[] = [
    basePolicy(SERVICE_ORG_A, { enableBehaviorTracking: true }),
    basePolicy(SERVICE_ORG_B, { enableBehaviorTracking: false }),
  ];

  const serverDefaults = {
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
    // Fresh relative to SERVICE_NOW (30 seconds old).
    lastAgentAt: new Date(SERVICE_NOW.getTime() - 30_000),
    tunnelUp: true,
    tunnelRegisteredAt: new Date("2026-01-01T00:00:00.000Z"),
    hubLastHandshakeAt: new Date("2026-01-31T23:59:00.000Z"),
    lastHandshakeAgeSec: 60,
    agentCpuPercent: 12.5,
    agentRamPercent: 40.2,
    agentDiskPercent: 55.5,
    agentLoadAvg1m: 0.45,
    estimatedMaxRps: 950,
    agentOriginOk: true,
    agentOriginLatMs: 42,
    behaviorLastSeenAt: new Date("2026-01-31T22:00:00.000Z"),
  };

  const servers: Row[] = [
    {
      id: "srv-a1",
      organizationId: SERVICE_ORG_A,
      domain: "alpha.example.com",
      ...serverDefaults,
    },
    {
      id: "srv-a2",
      organizationId: SERVICE_ORG_A,
      domain: "beta.example.com",
      ...serverDefaults,
      status: "DEGRADED",
      mode: "MONITOR_ONLY",
      setupMode: "GUARD",
      maxRequestsPerSecond: 50,
      safeRequestsPerSecond: 25,
      probeRecommendation: "DEGRADED",
      originReachable: false,
      lastAgentAt: new Date(SERVICE_NOW.getTime() - 600_000),
      tunnelUp: false,
      behaviorLastSeenAt: null,
    },
    {
      id: "srv-b1",
      organizationId: SERVICE_ORG_B,
      domain: "other.example.com",
      ...serverDefaults,
      setupMode: "GUARD",
      maxRequestsPerSecond: 10,
      safeRequestsPerSecond: 5,
    },
  ];

  const ev = (partial: Record<string, unknown>): Row => ({
    organizationId: SERVICE_ORG_A,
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

  const securityEvents: Row[] = [
    ev({
      id: "e1",
      createdAt: new Date("2026-01-10T10:00:00.000Z"),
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
      createdAt: new Date("2026-01-11T10:00:00.000Z"),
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
      createdAt: new Date("2026-01-12T10:00:00.000Z"),
      serverId: "srv-a2",
      decision: "ALLOW",
      riskScore: 10,
      path: "/api/checkout",
      countryCode: "DE",
      asn: 222,
    }),
    ev({
      id: "b1",
      organizationId: SERVICE_ORG_B,
      serverId: "srv-b1",
      createdAt: new Date("2026-01-15T10:00:00.000Z"),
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

  const reputationEntries: Row[] = [
    {
      id: "r1",
      organizationId: SERVICE_ORG_A,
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
      organizationId: SERVICE_ORG_B,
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

  const behaviorDay = new Date("2026-01-05T00:00:00.000Z");

  const behaviorDailyStats: Row[] = [
    {
      id: "bd1",
      serverId: "srv-a1",
      day: behaviorDay,
      visitCount: 30,
      pageViewCount: 90,
      uniqueVisitorCount: 25,
      totalSessionDurationMs: 600_000,
      sessionDurationCount: 20,
      bounceCount: 6,
      returningVisitCount: 9,
    },
  ];

  const behaviorPageStats: Row[] = [
    {
      id: "bp1",
      serverId: "srv-a1",
      day: behaviorDay,
      path: "/home",
      pageViews: 60,
      totalDwellMs: 120_000,
      entryCount: 30,
      exitCount: 12,
      maxDwellMs: 9_000,
    },
    {
      id: "bp2",
      serverId: "srv-a1",
      day: behaviorDay,
      path: "/pricing",
      pageViews: 30,
      totalDwellMs: 45_000,
      entryCount: 10,
      exitCount: 18,
      maxDwellMs: 5_000,
    },
  ];

  const behaviorTransitionStats: Row[] = [
    {
      id: "bt1",
      serverId: "srv-a1",
      day: behaviorDay,
      sourcePath: "/home",
      destinationPath: "/pricing",
      transitionCount: 15,
    },
  ];

  const behaviorClickStats: Row[] = [
    {
      id: "bc1",
      serverId: "srv-a1",
      day: behaviorDay,
      path: "/home",
      elementLabel: "Buy button",
      clickCount: 12,
      rageClickCount: 2,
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
    reports: overrides.reports ?? [],
    notifications: overrides.notifications ?? [],
    ...overrides,
  };
}

// ==================================================================
// Where / failure helpers
// ==================================================================

function matchesReportWhere(row: Row, where: any): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    const value = row[key];
    if (cond === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (cond instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== cond.getTime()) {
        return false;
      }
      continue;
    }
    if (typeof cond === "object" && !Array.isArray(cond)) {
      const c = cond as Record<string, any>;
      const toMs = (v: unknown) =>
        v instanceof Date ? v.getTime() : (v as number);
      if ("lt" in c || "lte" in c || "gt" in c || "gte" in c) {
        if (!(value instanceof Date) && typeof value !== "number") return false;
        const v = toMs(value);
        if ("lt" in c && !(v < toMs(c.lt))) return false;
        if ("lte" in c && !(v <= toMs(c.lte))) return false;
        if ("gt" in c && !(v > toMs(c.gt))) return false;
        if ("gte" in c && !(v >= toMs(c.gte))) return false;
        continue;
      }
      if ("in" in c) {
        if (!Array.isArray(c.in) || !c.in.includes(value)) return false;
        continue;
      }
      if ("not" in c) {
        if (value === c.not) return false;
        continue;
      }
      return false;
    }
    if (value !== cond) return false;
  }
  return true;
}

interface FailureRule {
  error: Error;
  match?: (args: any) => boolean;
  remaining: number;
}

// ==================================================================
// Fake environment
// ==================================================================

export interface FakeReportsEnv {
  prisma: any;
  db: FakeServiceData & {
    reports: Row[];
    notifications: Row[];
    aiLedgers: Row[];
    aiRecords: Row[];
  };
  aiUsage: FakeAiUsageModels;
  fastify: any;
  broadcasts: Array<{
    organizationId: string;
    event: string;
    payload: any;
  }>;
  logs: { info: any[]; warn: any[]; error: any[] };
  failNext(
    op: string,
    error: Error,
    match?: (args: any) => boolean,
    times?: number,
  ): void;
  callsFor(model: string, method?: string): RecordedCall[];
  reportUpdates(): Array<{ where: any; data: any }>;
  reportById(id: string): Row | undefined;
}

export interface FakeReportsEnvOptions {
  clock?: () => Date;
}

export function createFakeReportsEnv(
  data: FakeServiceData = makeServiceData(),
  options: FakeReportsEnvOptions = {},
): FakeReportsEnv {
  const base = createFakeReportContextPrisma(data);
  const clock = options.clock ?? (() => new Date());
  const reportRows: Row[] = data.reports ?? [];
  const notificationRows: Row[] = data.notifications ?? [];

  const aiUsage = createFakeAiUsageModels();
  // Keep base.db pointing at the same arrays for direct mutation in tests.
  const sharedDb = base.db as Record<string, any>;
  sharedDb.reports = reportRows;
  sharedDb.notifications = notificationRows;
  sharedDb.aiLedgers = aiUsage.ledgers;
  sharedDb.aiRecords = aiUsage.records;

  const failures = new Map<string, FailureRule[]>();

  const checkFailure = (op: string, args: any) => {
    const rules = failures.get(op);
    if (!rules || rules.length === 0) return;
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]!;
      if (rule.match && !rule.match(args)) continue;
      rule.remaining -= 1;
      if (rule.remaining <= 0) rules.splice(i, 1);
      if (rules.length === 0) failures.delete(op);
      throw rule.error;
    }
  };

  const failNext = (
    op: string,
    error: Error,
    match?: (args: any) => boolean,
    times = 1,
  ) => {
    const rules = failures.get(op) ?? [];
    rules.push({ error, match, remaining: times });
    failures.set(op, rules);
  };

  let reportSeq = 0;
  let notificationSeq = 0;
  const reportUpdateCalls: Array<{ where: any; data: any }> = [];

  const notFound = (entity: string) => {
    const err = new Error(`${entity} not found`) as Error & { code: string };
    err.code = "P2025";
    return err;
  };

  const applyData = (row: Row, data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      row[key] = value;
    }
    row.updatedAt = clock();
  };

  const reportModel = {
    async create(args: any = {}) {
      base.calls.push({ model: "report", method: "create", args });
      checkFailure("report.create", args);
      const stamp = clock();
      const row: Row = {
        id: `report-${++reportSeq}`,
        content: null,
        summary: null,
        errorMessage: null,
        eventCount: 0,
        blockedCount: 0,
        tokensUsed: null,
        modelUsed: null,
        metadata: null,
        language: null,
        promptVersion: null,
        knowledgeBaseVersion: null,
        includesBehaviorData: false,
        source: "MANUAL",
        reportingPeriodKey: null,
        serverId: null,
        securityEventId: null,
        createdAt: stamp,
        updatedAt: stamp,
        ...(args.data ?? {}),
      };
      reportRows.push(row);
      return { ...row };
    },
    async update(args: any = {}) {
      base.calls.push({ model: "report", method: "update", args });
      reportUpdateCalls.push({ where: args.where, data: args.data });
      checkFailure("report.update", args);
      const row = reportRows.find(
        (r) => r.id === args.where?.id && matchesReportWhere(r, args.where),
      );
      if (!row) throw notFound("Report");
      applyData(row, args.data ?? {});
      return { ...row };
    },
    async updateMany(args: any = {}) {
      base.calls.push({ model: "report", method: "updateMany", args });
      checkFailure("report.updateMany", args);
      let count = 0;
      for (const row of reportRows) {
        if (!matchesReportWhere(row, args.where)) continue;
        applyData(row, args.data ?? {});
        count++;
      }
      return { count };
    },
    async findFirst(args: any = {}) {
      base.calls.push({ model: "report", method: "findFirst", args });
      checkFailure("report.findFirst", args);
      const row = reportRows.find((r) => matchesReportWhere(r, args.where));
      return row ? { ...row } : null;
    },
    async findUnique(args: any = {}) {
      base.calls.push({ model: "report", method: "findUnique", args });
      checkFailure("report.findUnique", args);
      const row = reportRows.find(
        (r) => r.id === args.where?.id && matchesReportWhere(r, args.where),
      );
      return row ? { ...row } : null;
    },
    async findMany(args: any = {}) {
      base.calls.push({ model: "report", method: "findMany", args });
      checkFailure("report.findMany", args);
      let rows = reportRows.filter((r) => matchesReportWhere(r, args.where));
      if (args.orderBy) {
        const spec = Array.isArray(args.orderBy)
          ? args.orderBy[0]
          : args.orderBy;
        const key = Object.keys(spec)[0]!;
        const dir = spec[key] === "desc" ? -1 : 1;
        rows = [...rows].sort((a, b) => {
          const av = a[key] instanceof Date ? a[key].getTime() : a[key];
          const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
          if (av === bv) return 0;
          return av > bv ? dir : -dir;
        });
      }
      if (typeof args.skip === "number") rows = rows.slice(args.skip);
      if (typeof args.take === "number") rows = rows.slice(0, args.take);
      return rows.map((r) => ({ ...r }));
    },
    async count(args: any = {}) {
      base.calls.push({ model: "report", method: "count", args });
      checkFailure("report.count", args);
      return reportRows.filter((r) => matchesReportWhere(r, args.where)).length;
    },
    async groupBy(args: any = {}) {
      base.calls.push({ model: "report", method: "groupBy", args });
      checkFailure("report.groupBy", args);
      const by = (args.by ?? []) as string[];
      const groups = new Map<string, Row>();
      for (const row of reportRows) {
        if (!matchesReportWhere(row, args.where)) continue;
        const key = JSON.stringify(by.map((field) => row[field] ?? null));
        let entry = groups.get(key);
        if (!entry) {
          entry = {};
          for (const field of by) entry[field] = row[field] ?? null;
          entry._count = { _all: 0 };
          groups.set(key, entry);
        }
        entry._count._all += 1;
      }
      return [...groups.values()].map((entry) => ({ ...entry }));
    },
    async delete(args: any = {}) {
      base.calls.push({ model: "report", method: "delete", args });
      checkFailure("report.delete", args);
      const index = reportRows.findIndex((r) => r.id === args.where?.id);
      if (index < 0) throw notFound("Report");
      const [removed] = reportRows.splice(index, 1);
      return { ...removed };
    },
  };

  const notificationModel = {
    async create(args: any = {}) {
      base.calls.push({ model: "notification", method: "create", args });
      checkFailure("notification.create", args);
      const row: Row = {
        id: `notification-${++notificationSeq}`,
        isRead: false,
        createdAt: clock(),
        ...(args.data ?? {}),
      };
      notificationRows.push(row);
      return { ...row };
    },
  };

  const prisma = {
    ...base.prisma,
    report: reportModel,
    notification: notificationModel,
    aiMonthlyUsage: aiUsage.aiMonthlyUsage,
    aiUsageRecord: aiUsage.aiUsageRecord,
  };

  const broadcasts: FakeReportsEnv["broadcasts"] = [];
  const logs: FakeReportsEnv["logs"] = { info: [], warn: [], error: [] };

  const fastify = {
    prisma,
    log: {
      info: (obj: any, msg?: string) => logs.info.push({ obj, msg }),
      warn: (obj: any, msg?: string) => logs.warn.push({ obj, msg }),
      error: (obj: any, msg?: string) => logs.error.push({ obj, msg }),
      debug: () => {},
    },
    broadcastToOrg(organizationId: string, event: string, payload: any) {
      broadcasts.push({ organizationId, event, payload });
    },
  };

  const callsFor = (model: string, method?: string) =>
    base.calls.filter(
      (call) =>
        call.model === model &&
        (method === undefined || call.method === method),
    );

  return {
    prisma,
    db: base.db as FakeServiceData & {
      reports: Row[];
      notifications: Row[];
      aiLedgers: Row[];
      aiRecords: Row[];
    },
    aiUsage,
    fastify,
    broadcasts,
    logs,
    failNext,
    callsFor,
    reportUpdates: () => reportUpdateCalls,
    reportById: (id: string) => reportRows.find((r) => r.id === id),
  };
}

// ==================================================================
// Mock Gemini adapter
// ==================================================================

export interface MockGeminiOptions {
  knowledgeVersion?: string;
  generate?: (
    input: GeminiContextReportInput,
    options?: GeminiRequestOptions,
  ) => Promise<GeminiGenerateResult & { summary: string | null }>;
  chat?: (
    messages: ChatMessageInput[],
    systemContext?: string,
    options?: GeminiChatOptions,
  ) => Promise<GeminiGenerateResult>;
}

export interface MockGeminiAdapter extends ReportsGeminiAdapter {
  generateCalls: Array<{
    input: GeminiContextReportInput;
    options?: GeminiRequestOptions;
  }>;
  chatCalls: Array<{
    messages: ChatMessageInput[];
    systemContext?: string;
    options?: GeminiChatOptions;
  }>;
  knowledgeCalls: number;
}

export const MOCK_REPORT_TEXT = [
  "# Security Report",
  "",
  "## Executive Summary",
  "",
  "Observed security events were summarised from the supplied context.",
].join("\n");

export const MOCK_REPORT_SUMMARY = "Summary generated from the supplied report context.";

export function makeMockGeminiResult(
  overrides: Partial<GeminiGenerateResult & { summary: string | null }> = {},
): GeminiGenerateResult & { summary: string | null } {
  return {
    text: MOCK_REPORT_TEXT,
    summary: MOCK_REPORT_SUMMARY,
    model: "gemini-test-model",
    tokensUsed: 321,
    promptTokens: 200,
    candidatesTokens: 121,
    cachedContentTokens: 0,
    thoughtsTokens: 0,
    toolUsePromptTokens: 0,
    usageAvailable: true,
    finishReason: "STOP",
    knowledgeVersion: "kb-test",
    cacheMode: "NONE",
    cachedTokensUsed: false,
    ...overrides,
  };
}

export function createMockGeminiAdapter(
  options: MockGeminiOptions = {},
): MockGeminiAdapter {
  const knowledgeVersion = options.knowledgeVersion ?? "kb-2026.01";
  const generateCalls: MockGeminiAdapter["generateCalls"] = [];
  const chatCalls: MockGeminiAdapter["chatCalls"] = [];
  let knowledgeCalls = 0;

  const adapter: MockGeminiAdapter = {
    generateCalls,
    chatCalls,
    get knowledgeCalls() {
      return knowledgeCalls;
    },
    async getKnowledgeVersion() {
      knowledgeCalls++;
      return knowledgeVersion;
    },
    async generateReportFromContext(input, opts) {
      generateCalls.push({ input, options: opts });
      if (options.generate) return options.generate(input, opts);
      return makeMockGeminiResult({ knowledgeVersion });
    },
    async chat(messages, systemContext, opts) {
      chatCalls.push({ messages, systemContext, options: opts });
      if (options.chat) return options.chat(messages, systemContext, opts);
      return {
        text: "Chat reply from the report.",
        model: "gemini-test-model",
        tokensUsed: 55,
        promptTokens: 40,
        candidatesTokens: 15,
        cachedContentTokens: null,
        thoughtsTokens: null,
        toolUsePromptTokens: null,
        usageAvailable: true,
        finishReason: "STOP",
      };
    },
  };

  return adapter;
}
