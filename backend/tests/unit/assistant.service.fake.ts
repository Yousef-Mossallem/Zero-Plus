// backend/tests/unit/assistant.service.fake.ts
// In-memory fakes for AssistantService tests (Step 93).
// - Wraps assistant.context.fake (organization / policy / server /
//   securityEvent / report / behavior*) and adds the assistant tables:
//   assistantConversation, assistantMessage, assistantDailyUsage.
// - Provides a mock Gemini adapter (records calls, scriptable streaming).
// - Provides a lightweight Fastify stub (prisma, log).
// No database, no network, no real Gemini calls.

import {
  createFakeAssistantPrisma,
  type FakeAssistantContextData,
} from "./assistant.context.fake.js";
import type { Row, RecordedCall } from "./reports.context.fake.js";
import {
  createFakeAiUsageModels,
  type FakeAiUsageModels,
  type FakeRow,
} from "./ai-usage.fake.js";
import {
  GeminiClientError,
  type ChatMessageInput,
  type GeminiChatOptions,
  type GeminiGenerateResult,
} from "../../src/modules/reports/gemini.client.js";
import type {
  AssistantActor,
  AssistantGeminiAdapter,
} from "../../src/modules/assistant/assistant.service.js";

// ==================================================================
// Fixture constants
// ==================================================================

export const ORG_A = "11111111-1111-4111-8111-111111111111";
export const ORG_B = "11111111-1111-4111-8111-222222222222";

export const USER_A = "user-a";
export const USER_A2 = "user-a2";
export const USER_B = "user-b";

export const SERVER_A1 = "22222222-2222-4222-8222-222222222222";
export const SERVER_B1 = "22222222-2222-4222-8222-333333333333";

export const REPORT_A1 = "55555555-5555-4555-8555-555555555555";
export const REPORT_B1 = "55555555-5555-4555-8555-666666666666";

export const CONV_A1 = "33333333-3333-4333-8333-333333333333";
export const CONV_A_EXPIRED = "33333333-3333-4333-8333-444444444444";
export const CONV_A_OTHER_USER = "33333333-3333-4333-8333-555555555555";
export const CONV_B1 = "33333333-3333-4333-8333-666666666666";

export const MSG_A1_USER = "44444444-4444-4444-8444-111111111111";
export const MSG_A1_ASSISTANT = "44444444-4444-4444-8444-222222222222";
export const MSG_A_EXPIRED_ASSISTANT = "44444444-4444-4444-8444-333333333333";
export const MSG_A_OTHER_USER_ASSISTANT = "44444444-4444-4444-8444-444444444444";
export const MSG_B1_ASSISTANT = "44444444-4444-4444-8444-555555555555";

export const DEFAULT_NOW = new Date("2026-02-10T10:00:00.000Z");

export const ALL_ASSISTANT_PERMISSIONS = [
  "assistant:use",
  "dashboard:view",
  "servers:view",
  "events:view",
  "policies:view",
  "reports:view",
  "behavior:view",
] as const;

export const ACTOR_A: AssistantActor = {
  userId: USER_A,
  role: "ADMIN",
  permissions: [...ALL_ASSISTANT_PERMISSIONS],
};

export const ACTOR_A_NO_ASSISTANT: AssistantActor = {
  userId: USER_A,
  role: "VIEWER",
  permissions: ["dashboard:view", "servers:view"],
};

export const ACTOR_A_NO_BEHAVIOR: AssistantActor = {
  userId: USER_A,
  role: "ANALYST",
  permissions: ALL_ASSISTANT_PERMISSIONS.filter((p) => p !== "behavior:view"),
};

export const ACTOR_A2: AssistantActor = {
  userId: USER_A2,
  role: "ADMIN",
  permissions: [...ALL_ASSISTANT_PERMISSIONS],
};

export const ACTOR_B: AssistantActor = {
  userId: USER_B,
  role: "ADMIN",
  permissions: [...ALL_ASSISTANT_PERMISSIONS],
};

// ==================================================================
// Matcher helpers (dates, ranges, OR/AND, nested conversation)
// ==================================================================

function toComparable(value: any): any {
  return value instanceof Date ? value.getTime() : value;
}

function matchValue(value: any, cond: any): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) {
    return toComparable(value) === cond.getTime();
  }
  if (typeof cond !== "object") return value === cond;
  if (Array.isArray(cond)) {
    return Array.isArray(value) && cond.every((item) => value.includes(item));
  }
  if ("not" in cond) {
    const inner = cond.not;
    if (inner === null) return value !== null && value !== undefined;
    return !matchValue(value, inner);
  }
  if ("in" in cond) {
    return Array.isArray(cond.in) && cond.in.includes(value);
  }
  if ("gte" in cond || "gt" in cond || "lte" in cond || "lt" in cond) {
    if (value === null || value === undefined) return false;
    const v = toComparable(value);
    if ("gte" in cond && v < toComparable(cond.gte)) return false;
    if ("gt" in cond && v <= toComparable(cond.gt)) return false;
    if ("lte" in cond && v > toComparable(cond.lte)) return false;
    if ("lt" in cond && v >= toComparable(cond.lt)) return false;
    return true;
  }
  return false;
}

type NestedMatcher = (row: Row, where: any) => boolean;

function matchWhere(row: Row, where: any, nested?: NestedMatcher): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === "OR") {
      const arr = cond as any[];
      if (!arr.some((w) => matchWhere(row, w, nested))) return false;
      continue;
    }
    if (key === "AND") {
      const arr = Array.isArray(cond) ? cond : [cond];
      if (!arr.every((w) => matchWhere(row, w, nested))) return false;
      continue;
    }
    if (nested && key === "conversation") {
      if (!nested(row, cond)) return false;
      continue;
    }
    if (!matchValue(row[key], cond)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: any): Row[] {
  if (!orderBy) return rows;
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      const key = Object.keys(spec)[0]!;
      const dir = spec[key] === "desc" ? -1 : 1;
      const av = toComparable(a[key]);
      const bv = toComparable(b[key]);
      if (av === bv) continue;
      if (av === null || av === undefined) return -1 * dir;
      if (bv === null || bv === undefined) return 1 * dir;
      return av < bv ? -1 * dir : 1 * dir;
    }
    return 0;
  });
}

function pick(row: Row, select: any): Row {
  if (!select || typeof select !== "object") return { ...row };
  const out: Row = {};
  for (const [key, enabled] of Object.entries(select)) {
    if (enabled) out[key] = row[key];
  }
  return out;
}

// ==================================================================
// Assistant service fake
// ==================================================================

export interface AssistantServiceFakeOptions {
  /** Patch org A policy fields (e.g. assistantDailyMessageLimit) */
  policyA?: Record<string, unknown>;
  conversations?: Row[];
  messages?: Row[];
  usages?: Row[];
  now?: Date;
}

export interface FakeClock {
  now: () => Date;
  setNow: (date: Date) => void;
  advance: (ms: number) => void;
}

export interface FakeLogger {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
  infoCalls: Array<{ obj: unknown; msg?: string }>;
  warnCalls: Array<{ obj: unknown; msg?: string }>;
  errorCalls: Array<{ obj: unknown; msg?: string }>;
}

export interface FakeAssistantServicePrisma {
  prisma: Record<string, Record<string, (args?: any) => Promise<any>>>;
  calls: RecordedCall[];
  callsFor: (model: string, method?: string) => RecordedCall[];
  countCalls: (model: string, method?: string) => number;
  tables: {
    conversations: Row[];
    messages: Row[];
    usages: Row[];
    aiLedgers: FakeRow[];
    aiRecords: FakeRow[];
  };
  aiUsage: FakeAiUsageModels;
  clock: FakeClock;
  log: FakeLogger;
  fastify: any;
}

function basePolicyA(overrides: Record<string, unknown> = {}): Row {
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

function defaultContextData(policyA: Record<string, unknown> = {}): FakeAssistantContextData {
  const createdAt = new Date("2025-01-01T00:00:00.000Z");
  return {
    organizations: [
      {
        id: ORG_A,
        name: "Acme Corp",
        slug: "acme",
        plan: "PRO",
        sizeProfile: "MEDIUM",
        isActive: true,
        createdAt,
        aiModelStatus: "READY",
        aiModelRequestedAt: null,
        aiModelReadyAt: null,
        aiModelLastError: null,
        aiModelAttempts: 0,
        behaviorModelStatus: "READY",
        behaviorModelRequestedAt: null,
        behaviorModelReadyAt: null,
        behaviorModelLastError: null,
        behaviorModelAttempts: 0,
      },
      {
        id: ORG_B,
        name: "Globex",
        slug: "globex",
        plan: "BASIC",
        sizeProfile: "SMALL",
        isActive: true,
        createdAt,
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
    ],
    policies: [
      basePolicyA(policyA),
      basePolicyA({
        organizationId: ORG_B,
        assistantDailyMessageLimit: 5,
        enableBehaviorTracking: false,
      }),
    ],
    servers: [
      {
        id: SERVER_A1,
        organizationId: ORG_A,
        name: "prod-web",
        domain: "acme.example.com",
        status: "ONLINE",
        setupMode: "ORIGIN",
        mode: "PROTECT",
        maxRequestsPerSecond: 500,
        safeRequestsPerSecond: 200,
        probeRecommendation: null,
        dnsVerified: true,
        originReachable: true,
        gatewayReachable: true,
        lastProbeAt: new Date("2026-02-10T09:00:00.000Z"),
        lastHealthCheckAt: new Date("2026-02-10T09:55:00.000Z"),
        agentVersion: "1.4.0",
        agentOs: "linux",
        lastAgentAt: new Date("2026-02-10T09:59:30.000Z"),
        tunnelUp: true,
        tunnelRegisteredAt: new Date("2026-02-10T08:00:00.000Z"),
        hubLastHandshakeAt: new Date("2026-02-10T09:59:00.000Z"),
        agentCpuPercent: 12.5,
        agentRamPercent: 40.1,
        agentDiskPercent: 55,
        agentLoadAvg1m: 0.42,
        estimatedMaxRps: 480,
        agentOriginOk: true,
        agentOriginLatMs: 22,
        behaviorLastSeenAt: new Date("2026-02-10T09:00:00.000Z"),
        createdAt,
        updatedAt: createdAt,
        // sensitive columns that must never be selected/serialized
        originIp: "10.0.0.5",
        originPort: 8080,
        agentToken: "agent-secret-token",
        agentTokenHash: "hash-secret",
        verificationToken: "verify-secret",
        trackingId: "tracking-secret",
        tunnelPeerIp: "10.0.0.9",
        tunnelPublicKey: "pubkey-secret",
        tunnelInterface: "wg0",
      },
      {
        id: SERVER_B1,
        organizationId: ORG_B,
        name: "globex-web",
        domain: "globex.example.com",
        status: "ONLINE",
        setupMode: "GUARD",
        mode: "MONITOR_ONLY",
        maxRequestsPerSecond: 100,
        safeRequestsPerSecond: 50,
        probeRecommendation: null,
        dnsVerified: true,
        originReachable: true,
        gatewayReachable: true,
        lastProbeAt: null,
        lastHealthCheckAt: new Date("2026-02-10T09:50:00.000Z"),
        agentVersion: "1.4.0",
        agentOs: "linux",
        lastAgentAt: new Date("2026-02-10T09:58:00.000Z"),
        tunnelUp: false,
        tunnelRegisteredAt: null,
        hubLastHandshakeAt: null,
        agentCpuPercent: 10,
        agentRamPercent: 30,
        agentDiskPercent: 20,
        agentLoadAvg1m: 0.1,
        estimatedMaxRps: 90,
        agentOriginOk: true,
        agentOriginLatMs: 30,
        behaviorLastSeenAt: null,
        createdAt,
        updatedAt: createdAt,
      },
    ],
    securityEvents: [
      {
        id: "evt-a1",
        organizationId: ORG_A,
        serverId: SERVER_A1,
        decision: "BLOCK",
        reasonSummary: "SQL injection attempt",
        decidedAtStage: "GATEWAY",
        ipType: "DATACENTER",
        path: "/login",
        riskScore: 88,
        surgeDetected: false,
        simulationId: null,
        decidedAt: new Date("2026-02-10T09:00:00.000Z"),
        createdAt: new Date("2026-02-10T09:00:00.000Z"),
        // sensitive columns that must never be exposed
        rawHeaders: { cookie: "session=secret-cookie-value" },
        ip: "203.0.113.7",
      },
      {
        id: "evt-b1",
        organizationId: ORG_B,
        serverId: SERVER_B1,
        decision: "ALLOW",
        reasonSummary: "Normal traffic",
        decidedAtStage: "GATEWAY",
        ipType: "RESIDENTIAL",
        path: "/",
        riskScore: 5,
        surgeDetected: false,
        simulationId: null,
        decidedAt: new Date("2026-02-10T09:00:00.000Z"),
        createdAt: new Date("2026-02-10T09:00:00.000Z"),
      },
    ],
    reports: [
      {
        id: REPORT_A1,
        organizationId: ORG_A,
        title: "Weekly security report",
        type: "SECURITY_SUMMARY",
        status: "READY",
        periodStart: new Date("2026-02-01T00:00:00.000Z"),
        periodEnd: new Date("2026-02-07T23:59:59.000Z"),
        summary: "Summary for org A only",
        eventCount: 120,
        blockedCount: 15,
        language: "en",
        createdAt: new Date("2026-02-08T00:00:00.000Z"),
        content: "PRIVATE REPORT CONTENT MUST NOT BE SENT",
        metadata: { secretNote: "report-secret-meta" },
      },
      {
        id: REPORT_B1,
        organizationId: ORG_B,
        title: "Globex private report",
        type: "SECURITY_SUMMARY",
        status: "READY",
        periodStart: new Date("2026-02-01T00:00:00.000Z"),
        periodEnd: new Date("2026-02-07T23:59:59.000Z"),
        summary: "Globex secret summary",
        eventCount: 9,
        blockedCount: 1,
        language: "en",
        createdAt: new Date("2026-02-08T00:00:00.000Z"),
        content: "GLOBEX PRIVATE CONTENT",
        metadata: {},
      },
    ],
  };
}

export function createFakeAssistantService(
  options: AssistantServiceFakeOptions = {},
): FakeAssistantServicePrisma {
  let current = new Date((options.now ?? DEFAULT_NOW).getTime());
  const clock: FakeClock = {
    now: () => new Date(current.getTime()),
    setNow: (date: Date) => {
      current = new Date(date.getTime());
    },
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };

  const base = createFakeAssistantPrisma(
    defaultContextData(options.policyA ?? {}),
  );

  const defaultConversations = (): Row[] => [
    {
      id: CONV_A1,
      organizationId: ORG_A,
      userId: USER_A,
      createdAt: new Date("2026-02-10T08:00:00.000Z"),
      updatedAt: new Date("2026-02-10T09:00:00.000Z"),
      expiresAt: new Date("2026-03-12T10:00:00.000Z"),
    },
    {
      id: CONV_A_EXPIRED,
      organizationId: ORG_A,
      userId: USER_A,
      createdAt: new Date("2026-01-01T08:00:00.000Z"),
      updatedAt: new Date("2026-01-01T09:00:00.000Z"),
      expiresAt: new Date("2026-02-01T00:00:00.000Z"),
    },
    {
      id: CONV_A_OTHER_USER,
      organizationId: ORG_A,
      userId: USER_A2,
      createdAt: new Date("2026-02-09T08:00:00.000Z"),
      updatedAt: new Date("2026-02-09T09:00:00.000Z"),
      expiresAt: new Date("2026-03-11T10:00:00.000Z"),
    },
    {
      id: CONV_B1,
      organizationId: ORG_B,
      userId: USER_B,
      createdAt: new Date("2026-02-09T08:00:00.000Z"),
      updatedAt: new Date("2026-02-09T09:00:00.000Z"),
      expiresAt: new Date("2026-03-11T10:00:00.000Z"),
    },
  ];

  const defaultMessages = (): Row[] => [
    {
      id: MSG_A1_USER,
      conversationId: CONV_A1,
      role: "USER",
      content: "What is the status of my servers?",
      createdAt: new Date("2026-02-10T09:00:00.000Z"),
      expiresAt: new Date("2026-03-12T10:00:00.000Z"),
      feedback: null,
      feedbackAt: null,
      modelUsed: null,
      promptTokens: null,
      candidatesTokens: null,
      totalTokens: null,
      cachedContentTokens: null,
      metadata: null,
    },
    {
      id: MSG_A1_ASSISTANT,
      conversationId: CONV_A1,
      role: "ASSISTANT",
      content: "All servers are online.",
      createdAt: new Date("2026-02-10T09:00:05.000Z"),
      expiresAt: new Date("2026-03-12T10:00:00.000Z"),
      feedback: null,
      feedbackAt: null,
      modelUsed: "gemini-test-model",
      promptTokens: 120,
      candidatesTokens: 30,
      totalTokens: 150,
      cachedContentTokens: 0,
      metadata: {
        schemaVersion: "zero-plus-assistant-usage@1",
        usageAvailable: true,
        durationMs: 850,
        providerStatus: "SUCCEEDED",
      },
    },
    {
      id: MSG_A_EXPIRED_ASSISTANT,
      conversationId: CONV_A_EXPIRED,
      role: "ASSISTANT",
      content: "Expired answer",
      createdAt: new Date("2026-01-01T09:00:00.000Z"),
      expiresAt: new Date("2026-02-01T00:00:00.000Z"),
      feedback: null,
      feedbackAt: null,
      modelUsed: null,
      promptTokens: null,
      candidatesTokens: null,
      totalTokens: null,
      cachedContentTokens: null,
      metadata: null,
    },
    {
      id: MSG_A_OTHER_USER_ASSISTANT,
      conversationId: CONV_A_OTHER_USER,
      role: "ASSISTANT",
      content: "Another user's answer",
      createdAt: new Date("2026-02-09T09:00:00.000Z"),
      expiresAt: new Date("2026-03-11T10:00:00.000Z"),
      feedback: null,
      feedbackAt: null,
      modelUsed: null,
      promptTokens: null,
      candidatesTokens: null,
      totalTokens: null,
      cachedContentTokens: null,
      metadata: null,
    },
    {
      id: MSG_B1_ASSISTANT,
      conversationId: CONV_B1,
      role: "ASSISTANT",
      content: "Globex private answer",
      createdAt: new Date("2026-02-09T09:00:00.000Z"),
      expiresAt: new Date("2026-03-11T10:00:00.000Z"),
      feedback: null,
      feedbackAt: null,
      modelUsed: null,
      promptTokens: null,
      candidatesTokens: null,
      totalTokens: null,
      cachedContentTokens: null,
      metadata: null,
    },
  ];

  const conversations: Row[] = options.conversations ?? defaultConversations();
  const messages: Row[] = options.messages ?? defaultMessages();
  const usages: Row[] = options.usages ?? [];
  let convSeq = 0;
  let msgSeq = 0;

  const matchMessage = (row: Row, where: any): boolean =>
    matchWhere(row, where, (msgRow, convWhere) => {
      const conv = conversations.find((c) => c.id === msgRow.conversationId);
      return conv ? matchWhere(conv, convWhere) : false;
    });

  const conversationModel = {
    findFirst: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "findFirst", args });
      const found = conversations.find((row) => matchWhere(row, args.where));
      return found ? pick(found, args.select) : null;
    },
    findMany: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "findMany", args });
      let rows = conversations.filter((row) => matchWhere(row, args.where));
      rows = sortRows(rows, args.orderBy);
      if (typeof args.skip === "number") rows = rows.slice(args.skip);
      if (typeof args.take === "number") rows = rows.slice(0, args.take);
      return rows.map((row) => {
        const out = pick(row, args.select);
        if (args.select?.messages) {
          const spec = args.select.messages;
          let msgs = messages.filter(
            (m) => m.conversationId === row.id && matchMessage(m, spec.where),
          );
          msgs = sortRows(msgs, spec.orderBy);
          if (typeof spec.take === "number") msgs = msgs.slice(0, spec.take);
          out.messages = msgs.map((m) => pick(m, spec.select));
        }
        return out;
      });
    },
    count: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "count", args });
      return conversations.filter((row) => matchWhere(row, args.where)).length;
    },
    create: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "create", args });
      convSeq += 1;
      const createdAt = clock.now();
      const row: Row = {
        id: `conv-new-${convSeq}`,
        organizationId: args.data.organizationId,
        userId: args.data.userId,
        createdAt,
        updatedAt: createdAt,
        expiresAt: args.data.expiresAt ?? null,
      };
      conversations.push(row);
      return pick(row, args.select);
    },
    updateMany: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "updateMany", args });
      let count = 0;
      for (const row of conversations) {
        if (!matchWhere(row, args.where)) continue;
        Object.assign(row, args.data ?? {});
        count += 1;
      }
      return { count };
    },
    deleteMany: async (args: any = {}) => {
      base.calls.push({ model: "assistantConversation", method: "deleteMany", args });
      const removed = conversations.filter((row) => matchWhere(row, args.where));
      const ids = new Set(removed.map((r) => r.id));
      for (let i = conversations.length - 1; i >= 0; i -= 1) {
        if (ids.has(conversations[i]!.id)) conversations.splice(i, 1);
      }
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (ids.has(messages[i]!.conversationId)) messages.splice(i, 1);
      }
      return { count: removed.length };
    },
  };

  const messageModel = {
    create: async (args: any = {}) => {
      base.calls.push({ model: "assistantMessage", method: "create", args });
      msgSeq += 1;
      const data = args.data ?? {};
      const row: Row = {
        id: `msg-new-${msgSeq}`,
        conversationId: data.conversationId,
        role: data.role,
        content: data.content,
        createdAt: clock.now(),
        expiresAt: data.expiresAt ?? null,
        feedback: data.feedback ?? null,
        feedbackAt: data.feedbackAt ?? null,
        modelUsed: data.modelUsed ?? null,
        promptTokens: data.promptTokens ?? null,
        candidatesTokens: data.candidatesTokens ?? null,
        totalTokens: data.totalTokens ?? null,
        cachedContentTokens: data.cachedContentTokens ?? null,
        metadata: data.metadata ?? null,
      };
      messages.push(row);
      return pick(row, args.select);
    },
    findMany: async (args: any = {}) => {
      base.calls.push({ model: "assistantMessage", method: "findMany", args });
      let rows = messages.filter((row) => matchMessage(row, args.where));
      rows = sortRows(rows, args.orderBy);
      if (typeof args.skip === "number") rows = rows.slice(args.skip);
      if (typeof args.take === "number") rows = rows.slice(0, args.take);
      return rows.map((row) => pick(row, args.select));
    },
    count: async (args: any = {}) => {
      base.calls.push({ model: "assistantMessage", method: "count", args });
      return messages.filter((row) => matchMessage(row, args.where)).length;
    },
    findFirst: async (args: any = {}) => {
      base.calls.push({ model: "assistantMessage", method: "findFirst", args });
      const found = messages.find((row) => matchMessage(row, args.where));
      return found ? pick(found, args.select) : null;
    },
    update: async (args: any = {}) => {
      base.calls.push({ model: "assistantMessage", method: "update", args });
      const row = messages.find((r) => matchMessage(r, args.where));
      if (!row) throw new Error("AssistantMessage not found");
      Object.assign(row, args.data ?? {});
      return pick(row, args.select);
    },
  };

  const usageModel = {
    upsert: async (args: any = {}) => {
      base.calls.push({ model: "assistantDailyUsage", method: "upsert", args });
      const key = args.where?.organizationId_day ?? {};
      let row = usages.find(
        (u) => u.organizationId === key.organizationId && u.day === key.day,
      );
      if (!row) {
        row = {
          organizationId: key.organizationId,
          day: key.day,
          used: args.create?.used ?? 0,
        };
        usages.push(row);
      }
      return { ...row };
    },
    updateMany: async (args: any = {}) => {
      base.calls.push({ model: "assistantDailyUsage", method: "updateMany", args });
      const where = args.where ?? {};
      let count = 0;
      for (const row of usages) {
        if (where.organizationId !== undefined && row.organizationId !== where.organizationId) continue;
        if (where.day !== undefined && row.day !== where.day) continue;
        if (where.used && typeof where.used === "object") {
          if ("lt" in where.used && !(row.used < where.used.lt)) continue;
          if ("gt" in where.used && !(row.used > where.used.gt)) continue;
        }
        const delta = args.data?.used;
        if (delta && typeof delta === "object") {
          if ("increment" in delta) row.used += delta.increment;
          if ("decrement" in delta) row.used = Math.max(0, row.used - delta.decrement);
        }
        count += 1;
      }
      return { count };
    },
  };

  const aiUsage = createFakeAiUsageModels();
  const prisma = {
    ...base.prisma,
    assistantConversation: conversationModel,
    assistantMessage: messageModel,
    assistantDailyUsage: usageModel,
    aiMonthlyUsage: aiUsage.aiMonthlyUsage,
    aiUsageRecord: aiUsage.aiUsageRecord,
  };

  const infoCalls: Array<{ obj: unknown; msg?: string }> = [];
  const warnCalls: Array<{ obj: unknown; msg?: string }> = [];
  const errorCalls: Array<{ obj: unknown; msg?: string }> = [];
  const log: FakeLogger = {
    info: (obj, msg) => infoCalls.push({ obj, msg }),
    warn: (obj, msg) => warnCalls.push({ obj, msg }),
    error: (obj, msg) => errorCalls.push({ obj, msg }),
    infoCalls,
    warnCalls,
    errorCalls,
  };

  const fastify = { prisma, log };

  return {
    prisma,
    calls: base.calls,
    callsFor: base.callsFor,
    countCalls: base.countCalls,
    tables: {
      conversations,
      messages,
      usages,
      aiLedgers: aiUsage.ledgers,
      aiRecords: aiUsage.records,
    },
    aiUsage,
    clock,
    log,
    fastify,
  };
}

// ==================================================================
// Mock Gemini adapter (no network)
// ==================================================================

export interface MockGeminiCall {
  messages: ChatMessageInput[];
  systemContext?: string;
  options?: GeminiChatOptions;
}

export interface MockGeminiController {
  adapter: AssistantGeminiAdapter;
  calls: MockGeminiCall[];
  /** Count of provider invocations (including aborted ones) */
  invocationCount: () => number;
}

/**
 * Simulates the existing Gemini client streaming contract:
 * invokes onChunk for every delta, honors AbortSignal and maps an
 * onChunk throw (client disconnect) to CANCELLED — same as the real client.
 */
export async function streamMockChunks(
  options: GeminiChatOptions | undefined,
  chunks: string[],
  overrides: Partial<GeminiGenerateResult> = {},
): Promise<GeminiGenerateResult> {
  let text = "";
  for (const chunk of chunks) {
    if (options?.signal?.aborted) {
      throw new GeminiClientError("Request cancelled", "CANCELLED", 499);
    }
    text += chunk;
    if (options?.onChunk) {
      try {
        await options.onChunk(chunk);
      } catch {
        throw new GeminiClientError("Request cancelled", "CANCELLED", 499);
      }
    }
  }
  if (options?.signal?.aborted) {
    throw new GeminiClientError("Request cancelled", "CANCELLED", 499);
  }
  return {
    text,
    model: "gemini-test-model",
    tokensUsed: 150,
    promptTokens: 120,
    candidatesTokens: 30,
    cachedContentTokens: 0,
    thoughtsTokens: 0,
    toolUsePromptTokens: 0,
    usageAvailable: true,
    finishReason: "STOP",
    knowledgeVersion: "test-knowledge",
    cacheMode: "none",
    cachedTokensUsed: false,
    ...overrides,
  };
}

export function createMockGemini(
  handler: (
    call: MockGeminiCall,
    index: number,
  ) => Promise<GeminiGenerateResult> | GeminiGenerateResult,
): MockGeminiController {
  const calls: MockGeminiCall[] = [];
  let count = 0;
  const adapter: AssistantGeminiAdapter = {
    streamChat: async (messages, systemContext, options) => {
      const call: MockGeminiCall = { messages, systemContext, options };
      calls.push(call);
      const index = count;
      count += 1;
      return handler(call, index);
    },
  };
  return { adapter, calls, invocationCount: () => count };
}
