// backend/src/modules/assistant/assistant.context.ts
// ==================================================================
// Zero Plus - General AI Assistant — Authorized Page Context Builder
// ------------------------------------------------------------------
// المدخل الوحيد لبناء سياق الصفحة:
//   buildAssistantContext(prisma, input)
//
// المبادئ:
//   1) organizationId / actor (userId + permissions) من الخادم فقط
//      (JWT) — ممنوع أي org ID من العميل.
//   2) فحص الصلاحية قبل أي استعلام DB لكل قسم (don't fetch then hide).
//   3) كل الاستعلامات مقيدة بـ organizationId (عزل المستأجرين).
//   4) Data minimization: تجميعات وعدادات وملخصات محدودة فقط —
//      ممنوع صفوف خام أو IPs أو رؤوس HTTP أو أي أسرار.
//   5) ممنوع اختيار أعمدة حساسة (originIp / agentToken / tunnel keys /
//      verificationToken / trackingId ...) حتى لو موجودة في الصف.
//   6) Token budget صارم + ترتيب ثابت + serialization ثابت + تقليص متوقع.
//   7) إعادة استخدام estimateTokens من knowledge.loader (مش مقدر تاني).
// ==================================================================

import type { Prisma, PrismaClient } from "@prisma/client";

import {
  DEFAULT_AGENT_FRESH_WINDOW_SEC,
  DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
} from "../reports/reports.context.js";
import {
  TOKEN_ESTIMATE_METHOD,
  TOKEN_ESTIMATE_NOTE,
  estimateTokens,
} from "../reports/knowledge.loader.js";
import { sanitizeDynamicContext } from "../reports/gemini.client.js";
import {
  ASSISTANT_DEFAULT_LANGUAGE,
  ASSISTANT_PAGE_ROUTES,
  type AssistantLanguage,
  type AssistantPageKey,
} from "./assistant.schema.js";

// ==================================================================
// 1) Constants & config
// ==================================================================

export const ASSISTANT_CONTEXT_SCHEMA_VERSION =
  "zero-plus-assistant-context@1" as const;
export const ASSISTANT_CONTEXT_TIMEZONE = "UTC" as const;

/** الحد الافتراضي لسياق المساعد (تقدير tokens) — قابل للضبط بالـ env */
export const DEFAULT_ASSISTANT_CONTEXT_MAX_TOKENS = 6_000;

export const ASSISTANT_CONTEXT_LIMITS = Object.freeze({
  maxServersListed: 5,
  maxRecentReports: 5,
  maxTopReasons: 5,
  maxDetectionStages: 6,
  maxIpTypes: 6,
  maxTopPaths: 5,
  maxBehaviorPages: 5,
  maxReasonChars: 80,
  maxPathChars: 120,
  maxTitleChars: 120,
  maxSummaryChars: 400,
  recentWindowDays: 7,
  dashboardWindowHours: 24,
});

export interface AssistantContextConfig {
  maxTokens: number;
  behaviorMinVisits: number;
  agentFreshWindowSec: number;
}

function envPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function readAssistantContextConfig(
  env: NodeJS.ProcessEnv = process.env,
): AssistantContextConfig {
  return {
    maxTokens: envPositiveInt(
      env,
      "ASSISTANT_CONTEXT_MAX_TOKENS",
      DEFAULT_ASSISTANT_CONTEXT_MAX_TOKENS,
    ),
    behaviorMinVisits: envPositiveInt(
      env,
      "ASSISTANT_BEHAVIOR_MIN_VISITS",
      DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
    ),
    agentFreshWindowSec: envPositiveInt(
      env,
      "ASSISTANT_AGENT_FRESH_WINDOW_SEC",
      DEFAULT_AGENT_FRESH_WINDOW_SEC,
    ),
  };
}

// ==================================================================
// 2) Errors & types
// ==================================================================

export type AssistantContextErrorCode =
  | "ORGANIZATION_NOT_FOUND"
  | "SERVER_NOT_FOUND"
  | "REPORT_NOT_FOUND"
  | "DATABASE_ERROR";

export class AssistantContextError extends Error {
  public readonly code: AssistantContextErrorCode;
  public readonly statusCode: number;

  constructor(
    message: string,
    code: AssistantContextErrorCode,
    statusCode = 500,
  ) {
    super(message);
    this.name = "AssistantContextError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface AssistantContextActor {
  userId: string;
  role: string;
  /** قائمة الصلاحيات المحسوبة من الخادم (JWT) — مش من العميل */
  permissions: readonly string[];
}

export interface BuildAssistantContextInput {
  /** من JWT فقط */
  organizationId: string;
  actor: AssistantContextActor;
  /** مفتاح صفحة متحقق منه بالـ schema (allowlist) */
  page: AssistantPageKey;
  serverId?: string | null;
  reportId?: string | null;
  language?: AssistantLanguage;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  maxTokens?: number;
}

export type AssistantContextSectionStatus =
  | "AVAILABLE"
  | "EMPTY"
  | "UNAVAILABLE"
  | "FORBIDDEN"
  | "DISABLED"
  | "INSUFFICIENT_DATA"
  | "NOT_FOUND";

export interface AssistantContextSection {
  key: string;
  status: AssistantContextSectionStatus;
  requiredPermission: string | null;
  data: unknown;
  notes: string[];
}

export interface AssistantContextBudget {
  maxTokens: number;
  estimatedTokens: number;
  withinBudget: boolean;
  reductionsApplied: string[];
}

export interface AssistantContext {
  schemaVersion: typeof ASSISTANT_CONTEXT_SCHEMA_VERSION;
  generatedAt: string;
  timezone: typeof ASSISTANT_CONTEXT_TIMEZONE;
  page: AssistantPageKey;
  pageRoute: string;
  language: AssistantLanguage;
  organization: { name: string; plan: string } | null;
  sections: AssistantContextSection[];
  dataQuality: {
    unavailableSections: string[];
    notes: string[];
  };
  budget: AssistantContextBudget;
  tokenEstimate: {
    method: typeof TOKEN_ESTIMATE_METHOD;
    note: string;
  };
  /** JSON مُسلّس مُنقّى ومحدود الحجم — ده اللي يتبعت لـ Gemini */
  serialized: string;
  /** true لو فيه قسم واحد على الأقل AVAILABLE ببيانات */
  hasData: boolean;
}

export type AssistantContextPrisma = Pick<
  PrismaClient,
  | "organization"
  | "policy"
  | "server"
  | "securityEvent"
  | "report"
  | "behaviorDailyStat"
  | "behaviorPageStat"
>;

// ==================================================================
// 3) Deterministic helpers
// ==================================================================

const SERVER_STATUSES = [
  "PENDING",
  "ONLINE",
  "DEGRADED",
  "OFFLINE",
  "MAINTENANCE",
] as const;
const SERVER_SETUP_MODES = ["ORIGIN", "GUARD"] as const;
const SERVER_MODES = ["PROTECT", "MONITOR_ONLY"] as const;
const DECISIONS = ["ALLOW", "MONITOR", "RATE_LIMIT", "CHALLENGE", "BLOCK"] as const;
const REPORT_STATUSES = ["PENDING", "GENERATING", "READY", "FAILED"] as const;

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function hasPermission(actor: AssistantContextActor, permission: string): boolean {
  return (
    Array.isArray(actor.permissions) && actor.permissions.includes(permission)
  );
}

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) out[key] = 0;
  return out;
}

function tally<K extends string>(
  keys: readonly K[],
  rows: readonly unknown[],
  field: string,
): Record<K, number> {
  const out = zeroCounts(keys);
  const allowed = new Set<string>(keys);
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const key = row[field];
    if (typeof key !== "string" || !allowed.has(key)) continue;
    const count = (row._count as { _all?: number } | undefined)?._all ?? 0;
    out[key as K] = Number.isFinite(count) ? count : 0;
  }
  return out;
}

function sumCounts(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0);
}

function iso(date: Date | null | undefined): string | null {
  return date instanceof Date ? date.toISOString() : null;
}

function round1(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function round2(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

/** يقلل النص ويشيل أحرف التحكم ويقصّه — للقيم النصية القادمة من DB */
function truncateText(
  value: string | null | undefined,
  max: number,
): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

function utcDayStart(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function utcDayString(date: Date): string {
  return utcDayStart(date).toISOString().slice(0, 10);
}

function forbiddenSection(
  key: string,
  requiredPermission: string,
): AssistantContextSection {
  return {
    key,
    status: "FORBIDDEN",
    requiredPermission,
    data: null,
    notes: [
      `Access to this section requires the "${requiredPermission}" permission.`,
    ],
  };
}

// ==================================================================
// 4) Safe field selections (never secrets / internal addresses)
// ==================================================================

/**
 * حقول السيرفر المسموحة في سياق المساعد.
 * ممنوع: originIp / originPort / agentToken / agentTokenHash /
 * verificationToken / trackingId / tunnelPeerIp / tunnelPublicKey /
 * tunnelInterface / tunnelRxBytes / tunnelTxBytes ...
 */
const SERVER_DETAIL_SELECT = {
  id: true,
  domain: true,
  status: true,
  setupMode: true,
  mode: true,
  maxRequestsPerSecond: true,
  safeRequestsPerSecond: true,
  probeRecommendation: true,
  dnsVerified: true,
  originReachable: true,
  gatewayReachable: true,
  lastProbeAt: true,
  lastHealthCheckAt: true,
  agentVersion: true,
  agentOs: true,
  lastAgentAt: true,
  tunnelUp: true,
  tunnelRegisteredAt: true,
  hubLastHandshakeAt: true,
  lastHandshakeAgeSec: true,
  agentCpuPercent: true,
  agentRamPercent: true,
  agentDiskPercent: true,
  agentLoadAvg1m: true,
  estimatedMaxRps: true,
  agentOriginOk: true,
  agentOriginLatMs: true,
  behaviorLastSeenAt: true,
} satisfies Prisma.ServerSelect;

const POLICY_SELECT = {
  allowMaxScore: true,
  rateLimitMaxScore: true,
  challengeMaxScore: true,
  enableJsChallenge: true,
  challengeAllVisitors: true,
  passTokenTtlMinutes: true,
  rateLimitRequests: true,
  rateLimitWindowSec: true,
  maxRequestsPerIp: true,
  maxRequestsWindowSec: true,
  banOnMaxRequests: true,
  maxServerRps: true,
  capacityWarnPercent: true,
  autoBanAfterFails: true,
  temporaryBanMinutes: true,
  advancedBanMinutes: true,
  permanentBanScore: true,
  enableAiAnomaly: true,
  enableSurgeDetection: true,
  enableBehaviorTracking: true,
  behaviorRetentionDays: true,
  behaviorSampleRate: true,
  behaviorExcludedPaths: true,
  behaviorCollectMouse: true,
  behaviorRequireConsent: true,
  behaviorUseBeacon: true,
  assistantDailyMessageLimit: true,
} satisfies Prisma.PolicySelect;

interface ServerScope {
  id: string;
  domain: string;
}

interface BuildArgs {
  prisma: AssistantContextPrisma;
  organizationId: string;
  actor: AssistantContextActor;
  now: Date;
  config: AssistantContextConfig;
  serverScope: ServerScope | null;
}

// ==================================================================
// 5) Resource scope resolution (before page providers)
// ==================================================================

async function resolveServerScope(
  prisma: AssistantContextPrisma,
  organizationId: string,
  serverId: string,
): Promise<ServerScope> {
  const server = await prisma.server.findFirst({
    where: { id: serverId, organizationId },
    select: { id: true, domain: true },
  });
  if (!server) {
    // نفس الرسالة سواء كان السيرفر مش موجود أو تابع لمؤسسة تانية
    throw new AssistantContextError(
      "السيرفر غير موجود ضمن حسابك",
      "SERVER_NOT_FOUND",
      404,
    );
  }
  return { id: server.id, domain: server.domain };
}

// ==================================================================
// 6) Page providers
// ==================================================================

async function buildDashboardSections(
  args: BuildArgs,
): Promise<AssistantContextSection[]> {
  const { prisma, organizationId, actor, now, serverScope } = args;

  if (!hasPermission(actor, "dashboard:view")) {
    return [forbiddenSection("dashboard", "dashboard:view")];
  }

  const sections: AssistantContextSection[] = [];
  const serverFilter = serverScope ? { domain: serverScope.domain } : null;

  // ---- Servers block (requires servers:view) ----
  if (!hasPermission(actor, "servers:view")) {
    sections.push(forbiddenSection("dashboard.servers", "servers:view"));
  } else {
    const where: Prisma.ServerWhereInput = {
      organizationId,
      ...(serverScope ? { id: serverScope.id } : {}),
    };
    const [statusGroups, setupGroups, modeGroups, tunnelUpCount] =
      await Promise.all([
        prisma.server.groupBy({
          by: ["status"],
          where,
          _count: { _all: true },
        }),
        prisma.server.groupBy({
          by: ["setupMode"],
          where,
          _count: { _all: true },
        }),
        prisma.server.groupBy({
          by: ["mode"],
          where,
          _count: { _all: true },
        }),
        prisma.server.count({ where: { ...where, tunnelUp: true } }),
      ]);
    const byStatus = tally(SERVER_STATUSES, statusGroups, "status");
    const bySetupMode = tally(SERVER_SETUP_MODES, setupGroups, "setupMode");
    const byMode = tally(SERVER_MODES, modeGroups, "mode");
    const total = sumCounts(byStatus);
    sections.push({
      key: "dashboard.servers",
      status: total === 0 ? "EMPTY" : "AVAILABLE",
      requiredPermission: "servers:view",
      data: {
        total,
        byStatus,
        bySetupMode,
        byMode,
        tunnelUpCount,
        serverFilter,
      },
      notes:
        total === 0
          ? ["No servers are registered for this organization."]
          : [],
    });
  }

  // ---- Security events block (requires events:view) ----
  if (!hasPermission(actor, "events:view")) {
    sections.push(
      forbiddenSection("dashboard.security_events", "events:view"),
    );
  } else {
    const base: Prisma.SecurityEventWhereInput = {
      organizationId,
      ...(serverScope ? { serverId: serverScope.id } : {}),
    };
    const since24h = new Date(
      now.getTime() -
        ASSISTANT_CONTEXT_LIMITS.dashboardWindowHours * 60 * 60 * 1000,
    );
    const since7d = new Date(
      now.getTime() -
        ASSISTANT_CONTEXT_LIMITS.recentWindowDays * 24 * 60 * 60 * 1000,
    );
    const [groups24h, groups7d] = await Promise.all([
      prisma.securityEvent.groupBy({
        by: ["decision"],
        where: { ...base, createdAt: { gte: since24h, lte: now } },
        _count: { _all: true },
      }),
      prisma.securityEvent.groupBy({
        by: ["decision"],
        where: { ...base, createdAt: { gte: since7d, lte: now } },
        _count: { _all: true },
      }),
    ]);
    const counts24h = tally(DECISIONS, groups24h, "decision");
    const counts7d = tally(DECISIONS, groups7d, "decision");
    const total24h = sumCounts(counts24h);
    const total7d = sumCounts(counts7d);
    sections.push({
      key: "dashboard.security_events",
      status: total7d === 0 ? "EMPTY" : "AVAILABLE",
      requiredPermission: "events:view",
      data: {
        timezone: ASSISTANT_CONTEXT_TIMEZONE,
        serverFilter,
        windows: {
          last24h: {
            from: since24h.toISOString(),
            to: now.toISOString(),
            totalEvents: total24h,
            byDecision: counts24h,
          },
          last7d: {
            from: since7d.toISOString(),
            to: now.toISOString(),
            totalEvents: total7d,
            byDecision: counts7d,
          },
        },
      },
      notes:
        total7d === 0
          ? ["No security events were recorded in the last 7 days (UTC)."]
          : [],
    });
  }

  // ---- High-level protection status (requires policies:view) ----
  if (!hasPermission(actor, "policies:view")) {
    sections.push(forbiddenSection("dashboard.protection", "policies:view"));
  } else {
    const policy = await prisma.policy.findUnique({
      where: { organizationId },
      select: {
        enableJsChallenge: true,
        challengeAllVisitors: true,
        enableAiAnomaly: true,
        enableSurgeDetection: true,
        enableBehaviorTracking: true,
        rateLimitRequests: true,
        rateLimitWindowSec: true,
        maxRequestsPerIp: true,
      },
    });
    if (!policy) {
      sections.push({
        key: "dashboard.protection",
        status: "UNAVAILABLE",
        requiredPermission: "policies:view",
        data: null,
        notes: ["No policy configuration row exists for the organization."],
      });
    } else {
      sections.push({
        key: "dashboard.protection",
        status: "AVAILABLE",
        requiredPermission: "policies:view",
        data: {
          policyConfigured: true,
          jsChallengeEnabled: policy.enableJsChallenge,
          challengeAllVisitors: policy.challengeAllVisitors,
          aiAnomalyEnabled: policy.enableAiAnomaly,
          surgeDetectionEnabled: policy.enableSurgeDetection,
          behaviorTrackingEnabled: policy.enableBehaviorTracking,
          rateLimit: {
            requests: policy.rateLimitRequests,
            windowSec: policy.rateLimitWindowSec,
          },
          maxRequestsPerIp: policy.maxRequestsPerIp,
        },
        notes: [],
      });
    }
  }

  return sections;
}

async function buildPolicySection(
  args: BuildArgs,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor } = args;

  if (!hasPermission(actor, "policies:view")) {
    return forbiddenSection("policy", "policies:view");
  }

  const policy = await prisma.policy.findUnique({
    where: { organizationId },
    select: POLICY_SELECT,
  });

  if (!policy) {
    return {
      key: "policy",
      status: "UNAVAILABLE",
      requiredPermission: "policies:view",
      data: null,
      notes: ["No policy configuration row exists for the organization."],
    };
  }

  return {
    key: "policy",
    status: "AVAILABLE",
    requiredPermission: "policies:view",
    data: {
      riskScoreThresholds: {
        allowMaxScore: policy.allowMaxScore,
        rateLimitMaxScore: policy.rateLimitMaxScore,
        challengeMaxScore: policy.challengeMaxScore,
      },
      jsChallenge: {
        enabled: policy.enableJsChallenge,
        challengeAllVisitors: policy.challengeAllVisitors,
        passTokenTtlMinutes: policy.passTokenTtlMinutes,
      },
      rateLimit: {
        requests: policy.rateLimitRequests,
        windowSec: policy.rateLimitWindowSec,
      },
      hardLimit: {
        maxRequestsPerIp: policy.maxRequestsPerIp,
        maxRequestsWindowSec: policy.maxRequestsWindowSec,
        banOnMaxRequests: policy.banOnMaxRequests,
        maxServerRps: policy.maxServerRps,
        capacityWarnPercent: policy.capacityWarnPercent,
      },
      autoBan: {
        autoBanAfterFails: policy.autoBanAfterFails,
        temporaryBanMinutes: policy.temporaryBanMinutes,
        advancedBanMinutes: policy.advancedBanMinutes,
        permanentBanScore: policy.permanentBanScore,
      },
      features: {
        aiAnomalyEnabled: policy.enableAiAnomaly,
        surgeDetectionEnabled: policy.enableSurgeDetection,
      },
      behaviorTracking: {
        enabled: policy.enableBehaviorTracking,
        retentionDays: policy.behaviorRetentionDays,
        sampleRate: round2(policy.behaviorSampleRate),
        excludedPathsCount: Array.isArray(policy.behaviorExcludedPaths)
          ? policy.behaviorExcludedPaths.length
          : 0,
        collectMouse: policy.behaviorCollectMouse,
        requireConsent: policy.behaviorRequireConsent,
        useBeacon: policy.behaviorUseBeacon,
      },
      assistant: {
        dailyMessageLimit: policy.assistantDailyMessageLimit,
      },
    },
    notes: [],
  };
}

async function buildServersSection(
  args: BuildArgs,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor, now, config, serverScope } = args;

  if (!hasPermission(actor, "servers:view")) {
    return forbiddenSection("servers", "servers:view");
  }

  // ---- Single server (verified owned + permission already checked) ----
  if (serverScope) {
    const server = await prisma.server.findFirst({
      where: { id: serverScope.id, organizationId },
      select: SERVER_DETAIL_SELECT,
    });
    if (!server) {
      throw new AssistantContextError(
        "السيرفر غير موجود ضمن حسابك",
        "SERVER_NOT_FOUND",
        404,
      );
    }
    const agentHeartbeatAgeSec =
      server.lastAgentAt instanceof Date
        ? Math.max(0, Math.floor((now.getTime() - server.lastAgentAt.getTime()) / 1000))
        : null;
    const agentHeartbeatFresh =
      agentHeartbeatAgeSec === null
        ? null
        : agentHeartbeatAgeSec <= config.agentFreshWindowSec;

    return {
      key: "servers",
      status: "AVAILABLE",
      requiredPermission: "servers:view",
      data: {
        mode: "single_server",
        serverFilter: { domain: server.domain },
        server: {
          id: server.id,
          domain: server.domain,
          status: server.status,
          setupMode: server.setupMode,
          mode: server.mode,
          maxRequestsPerSecond: server.maxRequestsPerSecond,
          safeRequestsPerSecond: server.safeRequestsPerSecond,
          probeRecommendation: truncateText(server.probeRecommendation, 80),
          dnsVerified: server.dnsVerified,
          originReachable: server.originReachable,
          gatewayReachable: server.gatewayReachable,
          lastProbeAt: iso(server.lastProbeAt),
          lastHealthCheckAt: iso(server.lastHealthCheckAt),
          agentVersion: truncateText(server.agentVersion, 40),
          agentOs: server.agentOs,
          lastAgentAt: iso(server.lastAgentAt),
          agentHeartbeatAgeSec,
          agentHeartbeatFresh,
          tunnelUp: server.tunnelUp,
          tunnelRegisteredAt: iso(server.tunnelRegisteredAt),
          hubLastHandshakeAt: iso(server.hubLastHandshakeAt),
          lastHandshakeAgeSec: server.lastHandshakeAgeSec,
          agentCpuPercent: server.agentCpuPercent,
          agentRamPercent: server.agentRamPercent,
          agentDiskPercent: server.agentDiskPercent,
          agentLoadAvg1m: server.agentLoadAvg1m,
          estimatedMaxRps: server.estimatedMaxRps,
          agentOriginOk: server.agentOriginOk,
          agentOriginLatMs: server.agentOriginLatMs,
          behaviorLastSeenAt: iso(server.behaviorLastSeenAt),
        },
      },
      notes: [],
    };
  }

  // ---- Compact aggregate (no serverId) ----
  const where: Prisma.ServerWhereInput = { organizationId };
  const [statusGroups, setupGroups, modeGroups, tunnelUpCount, problemCount, problemServers] =
    await Promise.all([
      prisma.server.groupBy({
        by: ["status"],
        where,
        _count: { _all: true },
      }),
      prisma.server.groupBy({
        by: ["setupMode"],
        where,
        _count: { _all: true },
      }),
      prisma.server.groupBy({
        by: ["mode"],
        where,
        _count: { _all: true },
      }),
      prisma.server.count({ where: { ...where, tunnelUp: true } }),
      prisma.server.count({
        where: { organizationId, status: { not: "ONLINE" } },
      }),
      prisma.server.findMany({
        where: { organizationId, status: { not: "ONLINE" } },
        orderBy: [{ status: "asc" }, { domain: "asc" }],
        take: ASSISTANT_CONTEXT_LIMITS.maxServersListed,
        select: {
          domain: true,
          status: true,
          setupMode: true,
          mode: true,
          tunnelUp: true,
          lastAgentAt: true,
          lastHealthCheckAt: true,
        },
      }),
    ]);

  const byStatus = tally(SERVER_STATUSES, statusGroups, "status");
  const bySetupMode = tally(SERVER_SETUP_MODES, setupGroups, "setupMode");
  const byMode = tally(SERVER_MODES, modeGroups, "mode");
  const total = sumCounts(byStatus);

  const notes: string[] = [];
  if (total === 0) notes.push("No servers are registered for this organization.");
  if (problemCount > problemServers.length) {
    notes.push(
      `Only the first ${problemServers.length} non-ONLINE servers are listed (of ${problemCount}).`,
    );
  }

  return {
    key: "servers",
    status: total === 0 ? "EMPTY" : "AVAILABLE",
    requiredPermission: "servers:view",
    data: {
      mode: "aggregate",
      total,
      byStatus,
      bySetupMode,
      byMode,
      tunnelUpCount,
      nonOnlineCount: problemCount,
      problemServers: problemServers.map((s) => ({
        domain: s.domain,
        status: s.status,
        setupMode: s.setupMode,
        mode: s.mode,
        tunnelUp: s.tunnelUp,
        lastAgentAt: iso(s.lastAgentAt),
        lastHealthCheckAt: iso(s.lastHealthCheckAt),
      })),
    },
    notes,
  };
}

async function buildSecurityEventsSection(
  args: BuildArgs,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor, now, serverScope } = args;

  if (!hasPermission(actor, "events:view")) {
    return forbiddenSection("security_events", "events:view");
  }

  const since = new Date(
    now.getTime() -
      ASSISTANT_CONTEXT_LIMITS.recentWindowDays * 24 * 60 * 60 * 1000,
  );
  const base: Prisma.SecurityEventWhereInput = {
    organizationId,
    ...(serverScope ? { serverId: serverScope.id } : {}),
    createdAt: { gte: since, lte: now },
  };

  const [
    totalEvents,
    decisionGroups,
    reasonGroups,
    stageGroups,
    ipTypeGroups,
    pathGroups,
    riskAggregate,
    surgeDetectedEvents,
    simulationLinkedEvents,
  ] = await Promise.all([
    prisma.securityEvent.count({ where: base }),
    prisma.securityEvent.groupBy({
      by: ["decision"],
      where: base,
      _count: { _all: true },
    }),
    prisma.securityEvent.groupBy({
      by: ["reasonSummary"],
      where: { ...base, reasonSummary: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { reasonSummary: "desc" } }, { reasonSummary: "asc" }],
      take: ASSISTANT_CONTEXT_LIMITS.maxTopReasons,
    }),
    prisma.securityEvent.groupBy({
      by: ["decidedAtStage"],
      where: { ...base, decidedAtStage: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { decidedAtStage: "desc" } }, { decidedAtStage: "asc" }],
      take: ASSISTANT_CONTEXT_LIMITS.maxDetectionStages,
    }),
    prisma.securityEvent.groupBy({
      by: ["ipType"],
      where: { ...base, ipType: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { ipType: "desc" } }, { ipType: "asc" }],
      take: ASSISTANT_CONTEXT_LIMITS.maxIpTypes,
    }),
    prisma.securityEvent.groupBy({
      by: ["path"],
      where: base,
      _count: { _all: true },
      orderBy: [{ _count: { path: "desc" } }, { path: "asc" }],
      take: ASSISTANT_CONTEXT_LIMITS.maxTopPaths,
    }),
    prisma.securityEvent.aggregate({
      where: base,
      _avg: { riskScore: true },
      _max: { riskScore: true },
    }),
    prisma.securityEvent.count({
      where: { ...base, surgeDetected: true },
    }),
    prisma.securityEvent.count({
      where: { ...base, simulationRunId: { not: null } },
    }),
  ]);

  const byDecision = tally(DECISIONS, decisionGroups, "decision");

  const topReasons = reasonGroups
    .map((raw) => {
      const row = raw as unknown as {
        reasonSummary: string | null;
        _count?: { _all?: number };
      };
      const reason = truncateText(
        row.reasonSummary,
        ASSISTANT_CONTEXT_LIMITS.maxReasonChars,
      );
      return reason
        ? { reason, count: Number(row._count?._all ?? 0) }
        : null;
    })
    .filter((item): item is { reason: string; count: number } => item !== null);

  const byDetectionStage = stageGroups.map((raw) => {
    const row = raw as unknown as {
      decidedAtStage: string | null;
      _count?: { _all?: number };
    };
    return {
      stage: String(row.decidedAtStage ?? "UNKNOWN"),
      count: Number(row._count?._all ?? 0),
    };
  });

  const byIpType = ipTypeGroups.map((raw) => {
    const row = raw as unknown as {
      ipType: string | null;
      _count?: { _all?: number };
    };
    return {
      ipType: String(row.ipType ?? "UNKNOWN"),
      count: Number(row._count?._all ?? 0),
    };
  });

  const topPaths = pathGroups
    .map((raw) => {
      const row = raw as unknown as {
        path: string | null;
        _count?: { _all?: number };
      };
      const path = truncateText(row.path, ASSISTANT_CONTEXT_LIMITS.maxPathChars);
      return path ? { path, count: Number(row._count?._all ?? 0) } : null;
    })
    .filter((item): item is { path: string; count: number } => item !== null);

  const avgRisk =
    riskAggregate._avg?.riskScore === null ||
    riskAggregate._avg?.riskScore === undefined
      ? null
      : round1(riskAggregate._avg.riskScore);
  const maxRisk = riskAggregate._max?.riskScore ?? null;

  return {
    key: "security_events",
    status: totalEvents === 0 ? "EMPTY" : "AVAILABLE",
    requiredPermission: "events:view",
    data: {
      timezone: ASSISTANT_CONTEXT_TIMEZONE,
      timeRange: { from: since.toISOString(), to: now.toISOString() },
      serverFilter: serverScope ? { domain: serverScope.domain } : null,
      totalEvents,
      byDecision,
      riskScore: { average: avgRisk, max: maxRisk },
      surgeDetectedEvents,
      simulationLinkedEvents,
      topReasons,
      byDetectionStage,
      byIpType,
      topPaths,
    },
    notes:
      totalEvents === 0
        ? ["No security events were recorded in the last 7 days (UTC)."]
        : [
            "Aggregated summary only; raw security event records are not included.",
          ],
  };
}

async function buildReportsSection(
  args: BuildArgs,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor } = args;

  if (!hasPermission(actor, "reports:view")) {
    return forbiddenSection("reports", "reports:view");
  }

  const [statusGroups, recent] = await Promise.all([
    prisma.report.groupBy({
      by: ["status"],
      where: { organizationId },
      _count: { _all: true },
    }),
    prisma.report.findMany({
      where: { organizationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: ASSISTANT_CONTEXT_LIMITS.maxRecentReports,
      select: {
        id: true,
        title: true,
        type: true,
        status: true,
        periodStart: true,
        periodEnd: true,
        summary: true,
        eventCount: true,
        blockedCount: true,
        language: true,
        createdAt: true,
      },
    }),
  ]);

  const byStatus = tally(REPORT_STATUSES, statusGroups, "status");
  const totalReports = sumCounts(byStatus);

  return {
    key: "reports",
    status: totalReports === 0 ? "EMPTY" : "AVAILABLE",
    requiredPermission: "reports:view",
    data: {
      totalReports,
      byStatus,
      recentReports: recent.map((r) => ({
        id: r.id,
        title: truncateText(r.title, ASSISTANT_CONTEXT_LIMITS.maxTitleChars) ?? "",
        type: r.type,
        status: r.status,
        periodStart: r.periodStart.toISOString(),
        periodEnd: r.periodEnd.toISOString(),
        language: r.language ?? null,
        eventCount: r.eventCount,
        blockedCount: r.blockedCount,
        summary: truncateText(
          r.summary,
          ASSISTANT_CONTEXT_LIMITS.maxSummaryChars,
        ),
        createdAt: r.createdAt.toISOString(),
      })),
      recentReportsTruncated: totalReports > recent.length,
    },
    notes:
      totalReports === 0
        ? ["No reports exist for this organization."]
        : [
            "Report summaries only; full report content and metadata are not included.",
          ],
  };
}

async function buildBehaviorSection(
  args: BuildArgs,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor, now, config, serverScope } = args;

  // Permission checked BEFORE any DB query.
  if (!hasPermission(actor, "behavior:view")) {
    return forbiddenSection("behavior", "behavior:view");
  }

  const policy = await prisma.policy.findUnique({
    where: { organizationId },
    select: { enableBehaviorTracking: true },
  });

  if (!policy || !policy.enableBehaviorTracking) {
    return {
      key: "behavior",
      status: "DISABLED",
      requiredPermission: "behavior:view",
      data: null,
      notes: [
        policy
          ? "Behavior tracking is disabled by organization policy."
          : "No policy configuration row exists for the organization.",
      ],
    };
  }

  const endDay = utcDayStart(now);
  const startDay = new Date(
    endDay.getTime() -
      (ASSISTANT_CONTEXT_LIMITS.recentWindowDays - 1) * 24 * 60 * 60 * 1000,
  );

  const dailyScope: Prisma.BehaviorDailyStatWhereInput = serverScope
    ? { serverId: serverScope.id }
    : { server: { organizationId } };

  const daily = await prisma.behaviorDailyStat.aggregate({
    where: { ...dailyScope, day: { gte: startDay, lte: endDay } },
    _sum: {
      visitCount: true,
      pageViewCount: true,
      uniqueVisitorCount: true,
      totalSessionDurationMs: true,
      sessionDurationCount: true,
      bounceCount: true,
      returningVisitCount: true,
    },
  });

  const totalVisits = Number(daily._sum.visitCount ?? 0);
  const minimumVisitsRequired = config.behaviorMinVisits;

  if (totalVisits < minimumVisitsRequired) {
    const hasAnyRow = daily._sum.visitCount !== null && daily._sum.visitCount !== undefined;
    return {
      key: "behavior",
      status: "INSUFFICIENT_DATA",
      requiredPermission: "behavior:view",
      data: null,
      notes: [
        hasAnyRow
          ? `Observed behavior visits are below the minimum reliability threshold (${minimumVisitsRequired}).`
          : "No aggregated behavior data is available for the last 7 days (UTC).",
      ],
    };
  }

  const pageScope: Prisma.BehaviorPageStatWhereInput = serverScope
    ? { serverId: serverScope.id }
    : { server: { organizationId } };

  const pageGroups = await prisma.behaviorPageStat.groupBy({
    by: ["path"],
    where: { ...pageScope, day: { gte: startDay, lte: endDay } },
    _sum: {
      pageViews: true,
      entryCount: true,
      exitCount: true,
      totalDwellMs: true,
    },
    orderBy: [{ _sum: { pageViews: "desc" } }, { path: "asc" }],
    take: ASSISTANT_CONTEXT_LIMITS.maxBehaviorPages,
  });

  const totalPageViews = Number(daily._sum.pageViewCount ?? 0);
  const sumOfDailyUniqueVisitors = Number(daily._sum.uniqueVisitorCount ?? 0);
  const totalSessionDurationMs = Number(daily._sum.totalSessionDurationMs ?? 0);
  const sessionDurationCount = Number(daily._sum.sessionDurationCount ?? 0);
  const bounceCount = Number(daily._sum.bounceCount ?? 0);
  const returningVisitCount = Number(daily._sum.returningVisitCount ?? 0);

  const topPages = pageGroups
    .map((raw) => {
      const row = raw as unknown as {
        path: string;
        _sum?: {
          pageViews?: number | null;
          entryCount?: number | null;
          exitCount?: number | null;
          totalDwellMs?: bigint | number | null;
        };
      };
      const path = truncateText(row.path, ASSISTANT_CONTEXT_LIMITS.maxPathChars);
      if (!path) return null;
      const pageViews = Number(row._sum?.pageViews ?? 0);
      const totalDwellMs = Number(row._sum?.totalDwellMs ?? 0);
      return {
        path,
        pageViews,
        entryCount: Number(row._sum?.entryCount ?? 0),
        exitCount: Number(row._sum?.exitCount ?? 0),
        avgDwellMs: pageViews > 0 ? Math.round(totalDwellMs / pageViews) : null,
      };
    })
    .filter(
      (
        item,
      ): item is {
        path: string;
        pageViews: number;
        entryCount: number;
        exitCount: number;
        avgDwellMs: number | null;
      } => item !== null,
    );

  return {
    key: "behavior",
    status: "AVAILABLE",
    requiredPermission: "behavior:view",
    data: {
      timezone: ASSISTANT_CONTEXT_TIMEZONE,
      timeRange: {
        fromDay: utcDayString(startDay),
        toDay: utcDayString(endDay),
      },
      serverFilter: serverScope ? { domain: serverScope.domain } : null,
      minimumVisitsRequired,
      totalVisits,
      totalPageViews,
      sumOfDailyUniqueVisitors,
      avgSessionDurationMs:
        sessionDurationCount > 0
          ? Math.round(totalSessionDurationMs / sessionDurationCount)
          : null,
      bounceRatePercent:
        totalVisits > 0 ? round2((bounceCount / totalVisits) * 100) : null,
      returningVisitPercent:
        totalVisits > 0 ? round2((returningVisitCount / totalVisits) * 100) : null,
      returningVisitorPercent: null,
      returningVisitorPercentSupported: false,
      topPages,
    },
    notes: [
      "Behavior metrics are aggregated daily counters in UTC calendar-day buckets.",
      "returningVisitPercent is the share of visits marked as returning; a distinct cross-day returning-visitor percentage is not supported by the aggregated daily model.",
    ],
  };
}

function unsupportedPageSection(page: AssistantPageKey): AssistantContextSection {
  return {
    key: "page",
    status: "UNAVAILABLE",
    requiredPermission: null,
    data: null,
    notes: [
      `No live page data provider is attached for the "${page}" page (${ASSISTANT_PAGE_ROUTES[page]}).`,
      "Answer product questions from approved Zero Plus knowledge and state clearly when page-specific data is unavailable.",
    ],
  };
}

async function buildReportSection(
  args: BuildArgs,
  reportId: string,
): Promise<AssistantContextSection> {
  const { prisma, organizationId, actor } = args;

  // Permission checked BEFORE any DB query.
  if (!hasPermission(actor, "reports:view")) {
    return forbiddenSection("report", "reports:view");
  }

  const report = await prisma.report.findFirst({
    where: { id: reportId, organizationId },
    select: {
      id: true,
      title: true,
      type: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      summary: true,
      eventCount: true,
      blockedCount: true,
      language: true,
    },
  });

  if (!report) {
    // Same message whether missing or owned by another organization.
    throw new AssistantContextError(
      "التقرير غير موجود",
      "REPORT_NOT_FOUND",
      404,
    );
  }

  const summary = truncateText(
    report.summary,
    ASSISTANT_CONTEXT_LIMITS.maxSummaryChars,
  );

  const notes: string[] = [
    "Report summary only; full report content, prompts, and metadata are not included.",
  ];
  if (report.status !== "READY") {
    notes.push(`Report status is ${report.status}; the summary may be unavailable.`);
  } else if (!summary) {
    notes.push("The report has no stored summary.");
  }

  return {
    key: "report",
    status: "AVAILABLE",
    requiredPermission: "reports:view",
    data: {
      reportId: report.id,
      title:
        truncateText(report.title, ASSISTANT_CONTEXT_LIMITS.maxTitleChars) ?? "",
      type: report.type,
      status: report.status,
      language: report.language ?? null,
      periodStart: report.periodStart.toISOString(),
      periodEnd: report.periodEnd.toISOString(),
      eventCount: report.eventCount,
      blockedCount: report.blockedCount,
      summary,
    },
    notes,
  };
}

// ==================================================================
// 7) Token budget enforcement (deterministic, bounded)
// ==================================================================

interface ReducibleList {
  name: string;
  sectionKey: string;
  property: string;
}

const REDUCIBLE_LISTS: readonly ReducibleList[] = [
  { name: "behavior.topPages", sectionKey: "behavior", property: "topPages" },
  { name: "reports.recentReports", sectionKey: "reports", property: "recentReports" },
  { name: "security_events.topReasons", sectionKey: "security_events", property: "topReasons" },
  { name: "security_events.byDetectionStage", sectionKey: "security_events", property: "byDetectionStage" },
  { name: "security_events.byIpType", sectionKey: "security_events", property: "byIpType" },
  { name: "security_events.topPaths", sectionKey: "security_events", property: "topPaths" },
  { name: "servers.problemServers", sectionKey: "servers", property: "problemServers" },
];

/** ترتيب إسقاط الأقسام لو القوائم وحدها مش كفاية (الأقل أهمية أولًا) */
const DROPPABLE_SECTION_ORDER: readonly string[] = [
  "behavior",
  "reports",
  "dashboard.protection",
  "dashboard.security_events",
  "dashboard.servers",
  "security_events",
  "servers",
  "policy",
  "report",
  "page",
];

function halveList(list: unknown[]): unknown[] {
  if (list.length <= 1) return [];
  return list.slice(0, Math.ceil(list.length / 2));
}

function enforceBudget(
  payload: Record<string, unknown>,
  sections: AssistantContextSection[],
  maxTokens: number,
): { serialized: string; budget: AssistantContextBudget; sections: AssistantContextSection[] } {
  const reductions: string[] = [];
  const estimate = () => estimateTokens(JSON.stringify(payload));

  let current = estimate();
  let guard = 0;

  // Phase 1: halve reducible lists deterministically
  while (current > maxTokens && guard < 200) {
    guard++;
    let reduced = false;
    for (const descriptor of REDUCIBLE_LISTS) {
      if (current <= maxTokens) break;
      const section = sections.find((s) => s.key === descriptor.sectionKey);
      if (!section || !section.data || typeof section.data !== "object") continue;
      const data = section.data as Record<string, unknown>;
      const list = data[descriptor.property];
      if (!Array.isArray(list) || list.length === 0) continue;
      const next = halveList(list);
      data[descriptor.property] = next;
      reductions.push(
        `${descriptor.name}:${list.length}->${next.length}`,
      );
      if (
        !section.notes.includes(
          "Some lists were reduced to fit the context token budget.",
        )
      ) {
        section.notes.push(
          "Some lists were reduced to fit the context token budget.",
        );
      }
      reduced = true;
      current = estimate();
    }
    if (!reduced) break;
  }

  // Phase 2: omit whole section payloads in fixed order
  if (current > maxTokens) {
    for (const key of DROPPABLE_SECTION_ORDER) {
      if (current <= maxTokens) break;
      const section = sections.find((s) => s.key === key);
      if (!section || section.data === null) continue;
      section.data = null;
      section.status = "UNAVAILABLE";
      section.notes = ["Section data was omitted to fit the context token budget."];
      reductions.push(`section.${key}:omitted`);
      current = estimate();
    }
  }

  let serialized = JSON.stringify(payload);
  const sanitized = sanitizeDynamicContext(serialized);
  if (sanitized.changed) {
    const quality = payload["dataQuality"] as { notes?: string[] } | undefined;
    if (quality && Array.isArray(quality.notes)) {
      quality.notes.push("Secret-like patterns were redacted from the context.");
    }
    serialized = sanitizeDynamicContext(JSON.stringify(payload)).text;
    reductions.push("sanitize:secret_patterns_redacted");
  } else {
    serialized = sanitized.text;
  }

  // Phase 3: hard cap (only reachable with an extremely small configured budget)
  const hardCapChars = maxTokens * 3;
  if (serialized.length > hardCapChars) {
    serialized = serialized.slice(0, hardCapChars);
    reductions.push("serialized:hard_cap");
  }

  const estimatedTokens = estimateTokens(serialized);
  const budget: AssistantContextBudget = {
    maxTokens,
    estimatedTokens,
    withinBudget: estimatedTokens <= maxTokens,
    reductionsApplied: reductions,
  };

  return { serialized, budget, sections };
}

// ==================================================================
// 8) Public entry point
// ==================================================================

export async function buildAssistantContext(
  prisma: AssistantContextPrisma,
  input: BuildAssistantContextInput,
): Promise<AssistantContext> {
  const env = input.env ?? process.env;
  const config = readAssistantContextConfig(env);
  const maxTokens = input.maxTokens ?? config.maxTokens;
  const now = input.now ?? new Date();
  const language: AssistantLanguage =
    input.language ?? ASSISTANT_DEFAULT_LANGUAGE;

  try {
    return await buildContextInternal({
      prisma,
      input,
      config,
      maxTokens,
      now,
      language,
    });
  } catch (err) {
    if (err instanceof AssistantContextError) throw err;
    // Never leak raw database error messages to callers.
    throw new AssistantContextError(
      "تعذر تجهيز سياق المساعد من قاعدة البيانات",
      "DATABASE_ERROR",
      500,
    );
  }
}

async function buildContextInternal(args: {
  prisma: AssistantContextPrisma;
  input: BuildAssistantContextInput;
  config: AssistantContextConfig;
  maxTokens: number;
  now: Date;
  language: AssistantLanguage;
}): Promise<AssistantContext> {
  const { prisma, input, config, maxTokens, now, language } = args;
  const { organizationId, actor, page } = input;

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { name: true, plan: true },
  });
  if (!org) {
    throw new AssistantContextError(
      "المنظمة غير موجودة",
      "ORGANIZATION_NOT_FOUND",
      404,
    );
  }

  const notes: string[] = [];
  const serverId = input.serverId ?? null;
  const reportId = input.reportId ?? null;

  // serverId never grants access: ownership + permission are verified here.
  let serverScope: ServerScope | null = null;
  if (serverId) {
    if (hasPermission(actor, "servers:view")) {
      serverScope = await resolveServerScope(prisma, organizationId, serverId);
    } else {
      notes.push(
        "serverId was ignored because the current user lacks servers:view; page data is not server-scoped.",
      );
    }
  }

  const buildArgs: BuildArgs = {
    prisma,
    organizationId,
    actor,
    now,
    config,
    serverScope,
  };

  let sections: AssistantContextSection[];
  switch (page) {
    case "dashboard":
      sections = await buildDashboardSections(buildArgs);
      break;
    case "policies":
      sections = [await buildPolicySection(buildArgs)];
      break;
    case "servers":
      sections = [await buildServersSection(buildArgs)];
      break;
    case "security-events":
      sections = [await buildSecurityEventsSection(buildArgs)];
      break;
    case "reports":
      sections = [await buildReportsSection(buildArgs)];
      break;
    case "behavior":
      sections = [await buildBehaviorSection(buildArgs)];
      break;
    default:
      sections = [unsupportedPageSection(page)];
      break;
  }

  if (reportId) {
    sections.push(await buildReportSection(buildArgs, reportId));
  }

  const payload: Record<string, unknown> = {
    schemaVersion: ASSISTANT_CONTEXT_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    timezone: ASSISTANT_CONTEXT_TIMEZONE,
    page,
    pageRoute: ASSISTANT_PAGE_ROUTES[page],
    language,
    organization: { name: org.name, plan: org.plan },
    sections,
    dataQuality: {
      unavailableSections: sections
        .filter(
          (s) =>
            s.status !== "AVAILABLE" &&
            s.status !== "EMPTY",
        )
        .map((s) => s.key),
      notes,
    },
  };

  const { serialized, budget, sections: finalSections } = enforceBudget(
    payload,
    sections,
    maxTokens,
  );

  return {
    schemaVersion: ASSISTANT_CONTEXT_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    timezone: ASSISTANT_CONTEXT_TIMEZONE,
    page,
    pageRoute: ASSISTANT_PAGE_ROUTES[page],
    language,
    organization: { name: org.name, plan: org.plan },
    sections: finalSections,
    dataQuality: {
      unavailableSections: finalSections
        .filter((s) => s.status !== "AVAILABLE" && s.status !== "EMPTY")
        .map((s) => s.key),
      notes,
    },
    budget,
    tokenEstimate: {
      method: TOKEN_ESTIMATE_METHOD,
      note: TOKEN_ESTIMATE_NOTE,
    },
    serialized,
    hasData: finalSections.some(
      (s) => s.status === "AVAILABLE" && s.data !== null,
    ),
  };
}
