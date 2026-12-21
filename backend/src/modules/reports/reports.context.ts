// backend/src/modules/reports/reports.context.ts
// ==================================================================
// Zero Plus - Reports Context Builder (Step 87)
// ------------------------------------------------------------------
// Builds a compact, deterministic, aggregated, organization-scoped
// context for a report. This module:
//   - NEVER calls Gemini.
//   - NEVER contains prompt templates.
//   - NEVER persists reports.
//   - NEVER returns raw database rows or individual visitor data.
//
// Timezone strategy:
//   - All timestamp fields are serialized as ISO 8601 UTC strings.
//   - All period filters compare UTC timestamps.
//   - Behavior aggregates are stored in UTC calendar-day buckets
//     (`@db.Date`) and are queried using the UTC calendar days covered
//     by [periodStart, periodEnd], matching BehaviorService semantics.
// ==================================================================

import type {
  AIModelStatus,
  BanStatus,
  Decision,
  Prisma,
  PrismaClient,
  ReportType,
  ServerSetupMode,
  ServerStatus,
} from "@prisma/client";

import { estimateTokens } from "./knowledge.loader.js";

// ==================================================================
// Constants
// ==================================================================

export const REPORT_CONTEXT_SCHEMA_VERSION = "zero-plus-report-context@1";
export const REPORT_CONTEXT_TIMEZONE = "UTC" as const;

export const DEFAULT_REPORT_CONTEXT_MAX_TOKENS = 12_000;
export const DEFAULT_REPORT_BEHAVIOR_MIN_VISITS = 20;
export const DEFAULT_AGENT_FRESH_WINDOW_SEC = 120;

export type ReportLanguage = "ar" | "en";
export const REPORT_LANGUAGES: readonly ReportLanguage[] = ["ar", "en"];

export const DECISION_ORDER: readonly Decision[] = [
  "ALLOW",
  "MONITOR",
  "RATE_LIMIT",
  "CHALLENGE",
  "BLOCK",
];

export const BAN_STATUS_ORDER: readonly BanStatus[] = [
  "NONE",
  "TEMPORARY",
  "PERMANENT",
];

export const SERVER_STATUS_ORDER: readonly ServerStatus[] = [
  "PENDING",
  "ONLINE",
  "DEGRADED",
  "OFFLINE",
  "MAINTENANCE",
];

export const SERVER_SETUP_MODE_ORDER: readonly ServerSetupMode[] = [
  "ORIGIN",
  "GUARD",
];

export interface ReportContextLimits {
  maxServers: number;
  maxTopRoutes: number;
  maxTopCountries: number;
  maxTopNetworks: number;
  maxTopDetectionStages: number;
  maxTopIpTypes: number;
  maxTopReasons: number;
  maxReputationEntries: number;
  maxBehaviorPages: number;
  maxBehaviorExitPages: number;
  maxBehaviorNavigationPaths: number;
  maxBehaviorClickTargets: number;
}

export const REPORT_CONTEXT_LIMITS: Readonly<ReportContextLimits> = Object.freeze(
  {
    maxServers: 25,
    maxTopRoutes: 10,
    maxTopCountries: 10,
    maxTopNetworks: 10,
    maxTopDetectionStages: 10,
    maxTopIpTypes: 10,
    maxTopReasons: 10,
    maxReputationEntries: 10,
    maxBehaviorPages: 10,
    maxBehaviorExitPages: 10,
    maxBehaviorNavigationPaths: 10,
    maxBehaviorClickTargets: 10,
  },
);

// ==================================================================
// Errors
// ==================================================================

export type ReportContextErrorCode =
  | "ORGANIZATION_NOT_FOUND"
  | "SERVER_NOT_FOUND"
  | "DATABASE_ERROR";

export class ReportContextError extends Error {
  public readonly code: ReportContextErrorCode;
  public readonly statusCode: number;

  constructor(
    message: string,
    code: ReportContextErrorCode,
    statusCode: number,
  ) {
    super(message);
    this.name = "ReportContextError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ==================================================================
// Config
// ==================================================================

export interface ReportContextConfig {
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
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const floored = Math.floor(n);
  return floored > 0 ? floored : fallback;
}

export function readReportContextConfig(
  env: NodeJS.ProcessEnv = process.env,
): ReportContextConfig {
  return {
    maxTokens: envPositiveInt(
      env,
      "REPORT_CONTEXT_MAX_TOKENS",
      DEFAULT_REPORT_CONTEXT_MAX_TOKENS,
    ),
    behaviorMinVisits: envPositiveInt(
      env,
      "REPORT_BEHAVIOR_MIN_VISITS",
      DEFAULT_REPORT_BEHAVIOR_MIN_VISITS,
    ),
    agentFreshWindowSec: envPositiveInt(
      env,
      "AGENT_FRESH_WINDOW_SEC",
      DEFAULT_AGENT_FRESH_WINDOW_SEC,
    ),
  };
}

// ==================================================================
// Public context types (stable key order)
// ==================================================================

export interface ReportContextActor {
  userId: string;
  role: string;
  /** Server-side authenticated permission list (never from request body). */
  permissions: readonly string[];
}

export interface MetricComparison {
  current: number;
  previous: number;
  absoluteChange: number;
  /** null when previous === 0 (percentage change is not mathematically meaningful). */
  percentChange: number | null;
  percentChangeUnavailableReason: "PREVIOUS_PERIOD_ZERO" | null;
}

export interface ServerContextItem {
  domain: string;
  status: ServerStatus;
  setupMode: ServerSetupMode;
  mode: string;
  maxRequestsPerSecond: number | null;
  safeRequestsPerSecond: number | null;
  probeRecommendation: string | null;
  dnsVerified: boolean;
  originReachable: boolean;
  gatewayReachable: boolean;
  lastProbeAt: string | null;
  lastHealthCheckAt: string | null;
  agentVersion: string | null;
  agentOs: string | null;
  lastAgentAt: string | null;
  agentHeartbeatAgeSec: number | null;
  agentHeartbeatFresh: boolean | null;
  tunnelUp: boolean;
  tunnelRegisteredAt: string | null;
  hubLastHandshakeAt: string | null;
  lastHandshakeAgeSec: number | null;
  agentCpuPercent: number | null;
  agentRamPercent: number | null;
  agentDiskPercent: number | null;
  agentLoadAvg1m: number | null;
  estimatedMaxRps: number | null;
  agentOriginOk: boolean | null;
  agentOriginLatMs: number | null;
  behaviorLastSeenAt: string | null;
}

export interface PolicySummary {
  allowMaxScore: number;
  rateLimitMaxScore: number;
  challengeMaxScore: number;
  enableJsChallenge: boolean;
  challengeAllVisitors: boolean;
  passTokenTtlMinutes: number;
  rateLimitRequests: number;
  rateLimitWindowSec: number;
  maxRequestsPerIp: number;
  maxRequestsWindowSec: number;
  banOnMaxRequests: boolean;
  maxServerRps: number | null;
  capacityWarnPercent: number;
  autoBanAfterFails: number;
  temporaryBanMinutes: number;
  advancedBanMinutes: number;
  permanentBanScore: number;
  enableAiAnomaly: boolean;
  enableSurgeDetection: boolean;
  enableBehaviorTracking: boolean;
  behaviorRetentionDays: number;
  behaviorSampleRate: number;
  behaviorExcludedPathsCount: number;
  behaviorCollectMouse: boolean;
  behaviorRequireConsent: boolean;
  behaviorUseBeacon: boolean;
  assistantDailyMessageLimit: number;
}

export interface AiModelSummary {
  status: AIModelStatus;
  requestedAt: string | null;
  readyAt: string | null;
  lastError: string | null;
  attempts: number;
}

export type BehaviorAvailabilityState =
  | "AVAILABLE"
  | "DISABLED"
  | "INSUFFICIENT_DATA"
  | "PERMISSION_DENIED"
  | "NOT_REQUESTED";

export interface BehaviorMetrics {
  periodStartDay: string;
  periodEndDay: string;
  totalVisits: number;
  totalPageViews: number;
  /** Sum of daily unique-visitor counters (NOT distinct visitors across days). */
  sumOfDailyUniqueVisitors: number;
  avgSessionDurationMs: number | null;
  bounceRatePercent: number | null;
  returningVisitPercent: number | null;
  /** Not supported by aggregated daily counters (no distinct cross-day identity). */
  returningVisitorPercent: null;
  returningVisitorPercentSupported: false;
  topPages: Array<{
    path: string;
    pageViews: number;
    avgDwellMs: number;
    maxDwellMs: number;
    entryCount: number;
    exitCount: number;
  }>;
  topExitPages: Array<{
    path: string;
    exitCount: number;
    pageViews: number;
    exitRatePercent: number;
  }>;
  navigationPaths: Array<{
    sourcePath: string;
    destinationPath: string;
    transitionCount: number;
  }>;
  clickTargets: Array<{
    path: string;
    elementLabel: string;
    clickCount: number;
    rageClickCount: number;
  }>;
  totalClicks: number;
  totalRageClicks: number;
}

export interface BehaviorContext {
  state: BehaviorAvailabilityState;
  requested: boolean;
  trackingEnabled: boolean;
  permissionGranted: boolean;
  minimumVisitsRequired: number;
  reason: string | null;
  metrics: BehaviorMetrics | null;
}

export interface ReputationEntrySummary {
  score: number;
  banStatus: BanStatus;
  bannedUntil: string | null;
  bannedAt: string | null;
  isKnownBotnet: boolean;
  ipType: string;
  countryCode: string | null;
  asn: number | null;
  asOrg: string | null;
  totalRequests: number;
  failedChecksCount: number;
  jsFailCount: number;
  advancedFailCount: number;
  lastSeenAt: string;
}

export interface DataQualitySection {
  section: string;
  status: "OK" | "EMPTY" | "PARTIAL" | "UNAVAILABLE";
  notes: string[];
}

export interface ReportContextDataQuality {
  sections: DataQualitySection[];
  truncatedSections: string[];
  missingMetrics: string[];
  partial: boolean;
}

export interface ReportContextBudget {
  maxTokens: number;
  estimatedTokens: number;
  withinBudget: boolean;
  reductionsApplied: string[];
}

export interface ReportContext {
  schemaVersion: typeof REPORT_CONTEXT_SCHEMA_VERSION;
  report: {
    type: ReportType;
    language: ReportLanguage;
    periodStart: string;
    periodEnd: string;
    previousPeriodStart: string;
    previousPeriodEnd: string;
    timezone: typeof REPORT_CONTEXT_TIMEZONE;
    generatedAt: string;
    serverFilter: { serverId: string; domain: string } | null;
    securityEventId: string | null;
    knowledgeVersion: string | null;
  };
  organization: {
    name: string;
    plan: string;
    sizeProfile: string;
    isActive: boolean;
    createdAt: string;
    totalServers: number;
  };
  servers: {
    total: number;
    included: number;
    truncated: boolean;
    byStatus: Record<ServerStatus, number>;
    bySetupMode: Record<ServerSetupMode, number>;
    items: ServerContextItem[];
  };
  securityEvents: {
    totalEvents: number;
    byDecision: Record<Decision, number>;
    riskScore: { average: number | null; max: number | null };
    surgeDetectedEvents: number;
    simulationLinkedEvents: number;
    topRoutes: Array<{ path: string; count: number }>;
    topCountries: Array<{ countryCode: string; count: number }>;
    topNetworks: Array<{ asn: number; label: string | null; count: number }>;
    threatSignals: {
      explicitThreatCategoryAvailable: false;
      byDetectionStage: Array<{ stage: string; count: number }>;
      byIpType: Array<{ ipType: string; count: number }>;
      topReasons: Array<{ reason: string; count: number }>;
    };
    comparison: {
      previousPeriodStart: string;
      previousPeriodEnd: string;
      comparable: boolean;
      totalEvents: MetricComparison;
      byDecision: Record<Decision, MetricComparison>;
    };
  };
  reputation: {
    totalEntries: number;
    byBanStatus: Record<BanStatus, number>;
    knownBotnetEntries: number;
    bannedInPeriod: number;
    topEntries: ReputationEntrySummary[];
  };
  policy: {
    configured: boolean;
    values: PolicySummary | null;
  };
  aiModels: {
    organizationAnomaly: AiModelSummary;
    behaviorModel: AiModelSummary;
  };
  behavior: BehaviorContext;
  dataQuality: ReportContextDataQuality;
  budget: ReportContextBudget;
}

// ==================================================================
// Prisma slice used by this module
// ==================================================================

export type ReportContextPrisma = Pick<
  PrismaClient,
  | "organization"
  | "policy"
  | "server"
  | "securityEvent"
  | "reputationEntry"
  | "behaviorDailyStat"
  | "behaviorPageStat"
  | "behaviorTransitionStat"
  | "behaviorClickStat"
>;

export interface BuildReportContextOptions {
  organizationId: string;
  actor: ReportContextActor;
  reportType: ReportType;
  language: ReportLanguage;
  periodStart: Date;
  periodEnd: Date;
  serverId?: string | null;
  securityEventId?: string | null;
  includeBehavior: boolean;
  knowledgeVersion?: string | null;
  generatedAt?: Date;
  env?: NodeJS.ProcessEnv;
  limits?: Partial<ReportContextLimits>;
  maxTokens?: number;
  behaviorMinVisits?: number;
}

// ==================================================================
// Small deterministic helpers
// ==================================================================

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function round2(value: number): number {
  return roundTo(value, 2);
}

function round1(value: number): number {
  return roundTo(value, 1);
}

function isoOrNull(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

function utcDayStart(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function emptyCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const key of keys) out[key] = 0;
  return out;
}

function compareMetric(
  current: number,
  previous: number,
): MetricComparison {
  const absoluteChange = current - previous;
  if (previous === 0) {
    return {
      current,
      previous,
      absoluteChange,
      percentChange: null,
      percentChangeUnavailableReason: "PREVIOUS_PERIOD_ZERO",
    };
  }
  return {
    current,
    previous,
    absoluteChange,
    percentChange: round2((absoluteChange / previous) * 100),
    percentChangeUnavailableReason: null,
  };
}

function truncateText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function hasBehaviorViewPermission(actor: ReportContextActor): boolean {
  return Array.isArray(actor.permissions) && actor.permissions.includes("behavior:view");
}

// ==================================================================
// Context builder
// ==================================================================

interface OrgRow {
  name: string;
  plan: string;
  sizeProfile: string;
  isActive: boolean;
  createdAt: Date;
  aiModelStatus: AIModelStatus;
  aiModelRequestedAt: Date | null;
  aiModelReadyAt: Date | null;
  aiModelLastError: string | null;
  aiModelAttempts: number;
  behaviorModelStatus: AIModelStatus;
  behaviorModelRequestedAt: Date | null;
  behaviorModelReadyAt: Date | null;
  behaviorModelLastError: string | null;
  behaviorModelAttempts: number;
}

export async function buildReportContext(
  prisma: ReportContextPrisma,
  options: BuildReportContextOptions,
): Promise<ReportContext> {
  const env = options.env ?? process.env;
  const config = readReportContextConfig(env);
  const limits: ReportContextLimits = {
    ...REPORT_CONTEXT_LIMITS,
    ...(options.limits ?? {}),
  };
  const maxTokens = options.maxTokens ?? config.maxTokens;
  const behaviorMinVisits = options.behaviorMinVisits ?? config.behaviorMinVisits;
  const generatedAt = options.generatedAt ?? new Date();

  try {
    return await buildContextInternal({
      prisma,
      options,
      limits,
      maxTokens,
      behaviorMinVisits,
      agentFreshWindowSec: config.agentFreshWindowSec,
      generatedAt,
    });
  } catch (err) {
    if (err instanceof ReportContextError) throw err;
    // Never leak raw database error messages to callers.
    throw new ReportContextError(
      "تعذر جمع بيانات التقرير من قاعدة البيانات",
      "DATABASE_ERROR",
      500,
    );
  }
}

async function buildContextInternal(args: {
  prisma: ReportContextPrisma;
  options: BuildReportContextOptions;
  limits: ReportContextLimits;
  maxTokens: number;
  behaviorMinVisits: number;
  agentFreshWindowSec: number;
  generatedAt: Date;
}): Promise<ReportContext> {
  const { prisma, options, limits, maxTokens, generatedAt } = args;
  const {
    organizationId,
    actor,
    reportType,
    language,
    periodStart,
    periodEnd,
    serverId,
    securityEventId,
    includeBehavior,
    knowledgeVersion,
  } = options;

  const org = (await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      name: true,
      plan: true,
      sizeProfile: true,
      isActive: true,
      createdAt: true,
      aiModelStatus: true,
      aiModelRequestedAt: true,
      aiModelReadyAt: true,
      aiModelLastError: true,
      aiModelAttempts: true,
      behaviorModelStatus: true,
      behaviorModelRequestedAt: true,
      behaviorModelReadyAt: true,
      behaviorModelLastError: true,
      behaviorModelAttempts: true,
    },
  })) as OrgRow | null;

  if (!org) {
    throw new ReportContextError(
      "المنظمة غير موجودة",
      "ORGANIZATION_NOT_FOUND",
      404,
    );
  }

  const policyRow = await prisma.policy.findUnique({
    where: { organizationId },
    select: {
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
    },
  });

  const policy: PolicySummary | null = policyRow
    ? {
        allowMaxScore: policyRow.allowMaxScore,
        rateLimitMaxScore: policyRow.rateLimitMaxScore,
        challengeMaxScore: policyRow.challengeMaxScore,
        enableJsChallenge: policyRow.enableJsChallenge,
        challengeAllVisitors: policyRow.challengeAllVisitors,
        passTokenTtlMinutes: policyRow.passTokenTtlMinutes,
        rateLimitRequests: policyRow.rateLimitRequests,
        rateLimitWindowSec: policyRow.rateLimitWindowSec,
        maxRequestsPerIp: policyRow.maxRequestsPerIp,
        maxRequestsWindowSec: policyRow.maxRequestsWindowSec,
        banOnMaxRequests: policyRow.banOnMaxRequests,
        maxServerRps: policyRow.maxServerRps,
        capacityWarnPercent: policyRow.capacityWarnPercent,
        autoBanAfterFails: policyRow.autoBanAfterFails,
        temporaryBanMinutes: policyRow.temporaryBanMinutes,
        advancedBanMinutes: policyRow.advancedBanMinutes,
        permanentBanScore: policyRow.permanentBanScore,
        enableAiAnomaly: policyRow.enableAiAnomaly,
        enableSurgeDetection: policyRow.enableSurgeDetection,
        enableBehaviorTracking: policyRow.enableBehaviorTracking,
        behaviorRetentionDays: policyRow.behaviorRetentionDays,
        behaviorSampleRate: round2(policyRow.behaviorSampleRate),
        behaviorExcludedPathsCount: Array.isArray(policyRow.behaviorExcludedPaths)
          ? policyRow.behaviorExcludedPaths.length
          : 0,
        behaviorCollectMouse: policyRow.behaviorCollectMouse,
        behaviorRequireConsent: policyRow.behaviorRequireConsent,
        behaviorUseBeacon: policyRow.behaviorUseBeacon,
        assistantDailyMessageLimit: policyRow.assistantDailyMessageLimit,
      }
    : null;

  // ----------------------------------------------------------------
  // Servers (bounded, safe fields only)
  // ----------------------------------------------------------------

  const serverScopeWhere: Prisma.ServerWhereInput = {
    organizationId,
    ...(serverId ? { id: serverId } : {}),
  };

  const [
    orgServersTotal,
    relevantServersTotal,
    serversRaw,
    serverStatusGroups,
    serverSetupModeGroups,
  ] = await Promise.all([
    prisma.server.count({ where: { organizationId } }),
    serverId
      ? prisma.server.count({ where: serverScopeWhere })
      : Promise.resolve(-1),
    prisma.server.findMany({
      where: serverScopeWhere,
      orderBy: [{ domain: "asc" }],
      take: limits.maxServers + 1,
      select: {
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
      },
    }),
    prisma.server.groupBy({
      by: ["status"],
      where: serverScopeWhere,
      _count: { _all: true },
    }),
    prisma.server.groupBy({
      by: ["setupMode"],
      where: serverScopeWhere,
      _count: { _all: true },
    }),
  ]);

  if (serverId && relevantServersTotal === 0) {
    throw new ReportContextError(
      "السيرفر غير موجود ضمن حسابك",
      "SERVER_NOT_FOUND",
      404,
    );
  }

  const serversTruncated = serversRaw.length > limits.maxServers;
  const serversPage = serversTruncated
    ? serversRaw.slice(0, limits.maxServers)
    : serversRaw;
  const serversTotal = serverId
    ? relevantServersTotal
    : orgServersTotal;

  const byStatus = emptyCounts(SERVER_STATUS_ORDER);
  for (const row of serverStatusGroups) {
    byStatus[row.status] = row._count._all;
  }
  const bySetupMode = emptyCounts(SERVER_SETUP_MODE_ORDER);
  for (const row of serverSetupModeGroups) {
    bySetupMode[row.setupMode] = row._count._all;
  }

  const serverItems: ServerContextItem[] = serversPage.map((s) => {
    const lastAgentAt = s.lastAgentAt;
    const ageSec =
      lastAgentAt !== null
        ? Math.max(
            0,
            Math.floor(
              (args.generatedAt.getTime() - lastAgentAt.getTime()) / 1000,
            ),
          )
        : null;
    return {
      domain: s.domain,
      status: s.status,
      setupMode: s.setupMode,
      mode: s.mode,
      maxRequestsPerSecond: s.maxRequestsPerSecond,
      safeRequestsPerSecond: s.safeRequestsPerSecond,
      probeRecommendation: s.probeRecommendation,
      dnsVerified: s.dnsVerified,
      originReachable: s.originReachable,
      gatewayReachable: s.gatewayReachable,
      lastProbeAt: isoOrNull(s.lastProbeAt),
      lastHealthCheckAt: isoOrNull(s.lastHealthCheckAt),
      agentVersion: s.agentVersion,
      agentOs: s.agentOs,
      lastAgentAt: isoOrNull(s.lastAgentAt),
      agentHeartbeatAgeSec: ageSec,
      agentHeartbeatFresh:
        ageSec === null ? null : ageSec <= args.agentFreshWindowSec,
      tunnelUp: s.tunnelUp,
      tunnelRegisteredAt: isoOrNull(s.tunnelRegisteredAt),
      hubLastHandshakeAt: isoOrNull(s.hubLastHandshakeAt),
      lastHandshakeAgeSec: s.lastHandshakeAgeSec,
      agentCpuPercent:
        s.agentCpuPercent === null ? null : round2(s.agentCpuPercent),
      agentRamPercent:
        s.agentRamPercent === null ? null : round2(s.agentRamPercent),
      agentDiskPercent:
        s.agentDiskPercent === null ? null : round2(s.agentDiskPercent),
      agentLoadAvg1m:
        s.agentLoadAvg1m === null ? null : round2(s.agentLoadAvg1m),
      estimatedMaxRps: s.estimatedMaxRps,
      agentOriginOk: s.agentOriginOk,
      agentOriginLatMs: s.agentOriginLatMs,
      behaviorLastSeenAt: isoOrNull(s.behaviorLastSeenAt),
    };
  });

  // ----------------------------------------------------------------
  // Security events (current + previous period aggregates)
  // ----------------------------------------------------------------

  const durationMs = Math.max(0, periodEnd.getTime() - periodStart.getTime());
  const previousPeriodEnd = new Date(periodStart.getTime());
  const previousPeriodStart = new Date(periodStart.getTime() - durationMs);

  const currentWhere: Prisma.SecurityEventWhereInput = {
    organizationId,
    createdAt: { gte: periodStart, lte: periodEnd },
    ...(serverId ? { serverId } : {}),
  };
  const previousWhere: Prisma.SecurityEventWhereInput = {
    organizationId,
    createdAt: { gte: previousPeriodStart, lt: periodStart },
    ...(serverId ? { serverId } : {}),
  };

  const [
    currentDecisionGroups,
    previousDecisionGroups,
    riskAggregate,
    surgeDetectedEvents,
    simulationLinkedEvents,
    routeGroups,
    countryGroups,
    networkGroups,
    stageGroups,
    ipTypeGroups,
    reasonGroups,
  ] = await Promise.all([
    prisma.securityEvent.groupBy({
      by: ["decision"],
      where: currentWhere,
      _count: { _all: true },
    }),
    prisma.securityEvent.groupBy({
      by: ["decision"],
      where: previousWhere,
      _count: { _all: true },
    }),
    prisma.securityEvent.aggregate({
      where: currentWhere,
      _avg: { riskScore: true },
      _max: { riskScore: true },
    }),
    prisma.securityEvent.count({
      where: { ...currentWhere, surgeDetected: true },
    }),
    prisma.securityEvent.count({
      where: { ...currentWhere, simulationRunId: { not: null } },
    }),
    prisma.securityEvent.groupBy({
      by: ["path"],
      where: currentWhere,
      _count: { _all: true },
      orderBy: [{ _count: { path: "desc" } }, { path: "asc" }],
      take: limits.maxTopRoutes,
    }),
    prisma.securityEvent.groupBy({
      by: ["countryCode"],
      where: { ...currentWhere, countryCode: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { countryCode: "desc" } }, { countryCode: "asc" }],
      take: limits.maxTopCountries,
    }),
    prisma.securityEvent.groupBy({
      by: ["asn"],
      where: { ...currentWhere, asn: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { asn: "desc" } }, { asn: "asc" }],
      take: limits.maxTopNetworks,
    }),
    prisma.securityEvent.groupBy({
      by: ["decidedAtStage"],
      where: { ...currentWhere, decidedAtStage: { not: null } },
      _count: { _all: true },
      orderBy: [
        { _count: { decidedAtStage: "desc" } },
        { decidedAtStage: "asc" },
      ],
      take: limits.maxTopDetectionStages,
    }),
    prisma.securityEvent.groupBy({
      by: ["ipType"],
      where: { ...currentWhere, ipType: { not: null } },
      _count: { _all: true },
      orderBy: [{ _count: { ipType: "desc" } }, { ipType: "asc" }],
      take: limits.maxTopIpTypes,
    }),
    prisma.securityEvent.groupBy({
      by: ["reasonSummary"],
      where: { ...currentWhere, reasonSummary: { not: null } },
      _count: { _all: true },
      orderBy: [
        { _count: { reasonSummary: "desc" } },
        { reasonSummary: "asc" },
      ],
      take: limits.maxTopReasons,
    }),
  ]);

  const byDecision = emptyCounts(DECISION_ORDER);
  for (const row of currentDecisionGroups) {
    byDecision[row.decision] = row._count._all;
  }
  const previousByDecision = emptyCounts(DECISION_ORDER);
  for (const row of previousDecisionGroups) {
    previousByDecision[row.decision] = row._count._all;
  }
  const totalEvents = DECISION_ORDER.reduce(
    (sum, decision) => sum + byDecision[decision],
    0,
  );
  const previousTotalEvents = DECISION_ORDER.reduce(
    (sum, decision) => sum + previousByDecision[decision],
    0,
  );

  const topNetworksBase = networkGroups
    .filter((row): row is typeof row & { asn: number } => row.asn !== null)
    .map((row) => ({
      asn: row.asn,
      label: null as string | null,
      count: row._count._all,
    }));

  if (topNetworksBase.length > 0) {
    const asns = topNetworksBase.map((row) => row.asn);
    const labels = await prisma.reputationEntry.findMany({
      where: {
        organizationId,
        asn: { in: asns },
        asOrg: { not: null },
      },
      orderBy: [{ updatedAt: "desc" }],
      take: 200,
      select: { asn: true, asOrg: true },
    });
    const labelByAsn = new Map<number, string>();
    for (const row of labels) {
      if (
        row.asn !== null &&
        row.asOrg &&
        !labelByAsn.has(row.asn)
      ) {
        labelByAsn.set(row.asn, row.asOrg);
      }
    }
    for (const row of topNetworksBase) {
      row.label = labelByAsn.get(row.asn) ?? null;
    }
  }

  const topRoutes = routeGroups.map((row) => ({
    path: row.path,
    count: row._count._all,
  }));
  const topCountries = countryGroups
    .filter((row): row is typeof row & { countryCode: string } => Boolean(row.countryCode))
    .map((row) => ({
      countryCode: row.countryCode,
      count: row._count._all,
    }));
  const byDetectionStage = stageGroups
    .filter((row): row is typeof row & { decidedAtStage: string } =>
      Boolean(row.decidedAtStage),
    )
    .map((row) => ({
      stage: row.decidedAtStage,
      count: row._count._all,
    }));
  const byIpType = ipTypeGroups
    .filter((row): row is typeof row & { ipType: string } => Boolean(row.ipType))
    .map((row) => ({
      ipType: row.ipType,
      count: row._count._all,
    }));
  const topReasons = reasonGroups
    .filter((row): row is typeof row & { reasonSummary: string } =>
      typeof row.reasonSummary === "string" && row.reasonSummary.trim() !== "",
    )
    .map((row) => ({
      reason: row.reasonSummary,
      count: row._count._all,
    }));

  const byDecisionComparison = {} as Record<Decision, MetricComparison>;
  for (const decision of DECISION_ORDER) {
    byDecisionComparison[decision] = compareMetric(
      byDecision[decision],
      previousByDecision[decision],
    );
  }

  // ----------------------------------------------------------------
  // Reputation
  // ----------------------------------------------------------------

  const permanentBanScore = policy?.permanentBanScore ?? 9;

  const [
    reputationTotal,
    reputationBanGroups,
    knownBotnetEntries,
    bannedInPeriod,
    reputationRaw,
  ] = await Promise.all([
    prisma.reputationEntry.count({ where: { organizationId } }),
    prisma.reputationEntry.groupBy({
      by: ["banStatus"],
      where: { organizationId },
      _count: { _all: true },
    }),
    prisma.reputationEntry.count({
      where: { organizationId, isKnownBotnet: true },
    }),
    prisma.reputationEntry.count({
      where: {
        organizationId,
        bannedAt: { gte: periodStart, lte: periodEnd },
      },
    }),
    prisma.reputationEntry.findMany({
      where: {
        organizationId,
        OR: [
          { score: { gte: permanentBanScore } },
          { banStatus: { not: "NONE" } },
        ],
      },
      orderBy: [{ score: "desc" }, { lastSeenAt: "desc" }, { id: "asc" }],
      take: limits.maxReputationEntries,
      select: {
        score: true,
        banStatus: true,
        bannedUntil: true,
        bannedAt: true,
        isKnownBotnet: true,
        ipType: true,
        countryCode: true,
        asn: true,
        asOrg: true,
        totalRequests: true,
        failedChecksCount: true,
        jsFailCount: true,
        advancedFailCount: true,
        lastSeenAt: true,
      },
    }),
  ]);

  const byBanStatus = emptyCounts(BAN_STATUS_ORDER);
  for (const row of reputationBanGroups) {
    byBanStatus[row.banStatus] = row._count._all;
  }

  const topEntries: ReputationEntrySummary[] = reputationRaw.map((r) => ({
    score: r.score,
    banStatus: r.banStatus,
    bannedUntil: isoOrNull(r.bannedUntil),
    bannedAt: isoOrNull(r.bannedAt),
    isKnownBotnet: r.isKnownBotnet,
    ipType: r.ipType,
    countryCode: r.countryCode,
    asn: r.asn,
    asOrg: r.asOrg,
    totalRequests: r.totalRequests,
    failedChecksCount: r.failedChecksCount,
    jsFailCount: r.jsFailCount,
    advancedFailCount: r.advancedFailCount,
    lastSeenAt: r.lastSeenAt.toISOString(),
  }));

  // ----------------------------------------------------------------
  // Behavior (conditional + permission-gated)
  // ----------------------------------------------------------------

  const trackingEnabled = policy?.enableBehaviorTracking === true;
  const permissionGranted = hasBehaviorViewPermission(actor);

  let behavior: BehaviorContext;
  if (!includeBehavior) {
    behavior = {
      state: "NOT_REQUESTED",
      requested: false,
      trackingEnabled,
      permissionGranted,
      minimumVisitsRequired: args.behaviorMinVisits,
      reason: "Behavior data was not requested for this report.",
      metrics: null,
    };
  } else if (!trackingEnabled) {
    behavior = {
      state: "DISABLED",
      requested: true,
      trackingEnabled: false,
      permissionGranted,
      minimumVisitsRequired: args.behaviorMinVisits,
      reason: "Behavior tracking is disabled by organization policy.",
      metrics: null,
    };
  } else if (!permissionGranted) {
    behavior = {
      state: "PERMISSION_DENIED",
      requested: true,
      trackingEnabled: true,
      permissionGranted: false,
      minimumVisitsRequired: args.behaviorMinVisits,
      reason: "The requesting user lacks the behavior:view permission.",
      metrics: null,
    };
  } else {
    behavior = await buildBehaviorContext({
      prisma,
      organizationId,
      serverId: serverId ?? null,
      periodStart,
      periodEnd,
      minimumVisitsRequired: args.behaviorMinVisits,
      limits,
    });
  }

  // ----------------------------------------------------------------
  // Data quality
  // ----------------------------------------------------------------

  const sections: DataQualitySection[] = [];
  const missingMetrics: string[] = [];

  sections.push({
    section: "organization",
    status: "OK",
    notes: [],
  });

  sections.push({
    section: "servers",
    status:
      serversTotal === 0
        ? "EMPTY"
        : serversTruncated
          ? "PARTIAL"
          : "OK",
    notes: serversTruncated
      ? [`Only the first ${limits.maxServers} servers (by domain) are listed.`]
      : [],
  });

  sections.push({
    section: "securityEvents",
    status: totalEvents === 0 ? "EMPTY" : "OK",
    notes:
      totalEvents === 0
        ? ["No security events were recorded in the requested period."]
        : [],
  });

  const comparisonComparable = previousTotalEvents > 0;
  sections.push({
    section: "periodComparison",
    status: comparisonComparable ? "OK" : "PARTIAL",
    notes: comparisonComparable
      ? []
      : [
          "Previous period contains no security events; percentage changes are unavailable and reported as null.",
        ],
  });

  sections.push({
    section: "reputation",
    status: reputationTotal === 0 ? "EMPTY" : "OK",
    notes: [],
  });

  sections.push({
    section: "policy",
    status: policy ? "OK" : "UNAVAILABLE",
    notes: policy ? [] : ["No policy configuration row exists for the organization."],
  });

  sections.push({
    section: "aiModels",
    status: "OK",
    notes: [],
  });

  const behaviorSectionStatus: DataQualitySection["status"] =
    behavior.state === "AVAILABLE"
      ? "OK"
      : behavior.state === "NOT_REQUESTED"
        ? "UNAVAILABLE"
        : "UNAVAILABLE";
  sections.push({
    section: "behavior",
    status: behaviorSectionStatus,
    notes:
      behavior.state === "AVAILABLE"
        ? [
            "Behavior metrics are aggregated daily counters in UTC calendar-day buckets.",
            "returningVisitPercent is the share of visits marked as returning; a distinct cross-day returning-visitor percentage is not supported by the aggregated daily model.",
          ]
        : [behavior.reason ?? `Behavior state: ${behavior.state}`],
  });

  missingMetrics.push(
    "threatCategory: SecurityEvent does not persist a threatCategory field; detection stage, IP type and reason summaries are provided instead.",
  );
  missingMetrics.push(
    "returningVisitorPercent: not supported by aggregated daily behavior counters (returningVisitPercent is provided instead when behavior is AVAILABLE).",
  );
  if (behavior.state !== "AVAILABLE") {
    missingMetrics.push(`behaviorMetrics: ${behavior.state}`);
  }

  // ----------------------------------------------------------------
  // Assemble context (fixed key order)
  // ----------------------------------------------------------------

  const context: ReportContext = {
    schemaVersion: REPORT_CONTEXT_SCHEMA_VERSION,
    report: {
      type: reportType,
      language,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      previousPeriodStart: previousPeriodStart.toISOString(),
      previousPeriodEnd: previousPeriodEnd.toISOString(),
      timezone: REPORT_CONTEXT_TIMEZONE,
      generatedAt: generatedAt.toISOString(),
      serverFilter:
        serverId && serversPage[0]
          ? { serverId, domain: serversPage[0].domain }
          : serverId
            ? { serverId, domain: "" }
            : null,
      securityEventId: securityEventId ?? null,
      knowledgeVersion: knowledgeVersion ?? null,
    },
    organization: {
      name: org.name,
      plan: org.plan,
      sizeProfile: org.sizeProfile,
      isActive: org.isActive,
      createdAt: org.createdAt.toISOString(),
      totalServers: orgServersTotal,
    },
    servers: {
      total: serversTotal,
      included: serverItems.length,
      truncated: serversTruncated,
      byStatus,
      bySetupMode,
      items: serverItems,
    },
    securityEvents: {
      totalEvents,
      byDecision,
      riskScore: {
        average:
          riskAggregate._avg.riskScore === null ||
          riskAggregate._avg.riskScore === undefined
            ? null
            : round1(riskAggregate._avg.riskScore),
        max: riskAggregate._max.riskScore ?? null,
      },
      surgeDetectedEvents,
      simulationLinkedEvents,
      topRoutes,
      topCountries,
      topNetworks: topNetworksBase,
      threatSignals: {
        explicitThreatCategoryAvailable: false,
        byDetectionStage,
        byIpType,
        topReasons,
      },
      comparison: {
        previousPeriodStart: previousPeriodStart.toISOString(),
        previousPeriodEnd: previousPeriodEnd.toISOString(),
        comparable: comparisonComparable,
        totalEvents: compareMetric(totalEvents, previousTotalEvents),
        byDecision: byDecisionComparison,
      },
    },
    reputation: {
      totalEntries: reputationTotal,
      byBanStatus,
      knownBotnetEntries,
      bannedInPeriod,
      topEntries,
    },
    policy: {
      configured: policy !== null,
      values: policy,
    },
    aiModels: {
      organizationAnomaly: {
        status: org.aiModelStatus,
        requestedAt: isoOrNull(org.aiModelRequestedAt),
        readyAt: isoOrNull(org.aiModelReadyAt),
        lastError: truncateText(org.aiModelLastError, 200),
        attempts: org.aiModelAttempts,
      },
      behaviorModel: {
        status: org.behaviorModelStatus,
        requestedAt: isoOrNull(org.behaviorModelRequestedAt),
        readyAt: isoOrNull(org.behaviorModelReadyAt),
        lastError: truncateText(org.behaviorModelLastError, 200),
        attempts: org.behaviorModelAttempts,
      },
    },
    behavior,
    dataQuality: {
      sections,
      truncatedSections: [],
      missingMetrics,
      partial:
        serversTruncated ||
        !comparisonComparable ||
        totalEvents === 0 ||
        policy === null,
    },
    budget: {
      maxTokens,
      estimatedTokens: 0,
      withinBudget: true,
      reductionsApplied: [],
    },
  };

  return enforceContextBudget(context, maxTokens, limits);
}

// ==================================================================
// Behavior aggregation
// ==================================================================

async function buildBehaviorContext(args: {
  prisma: ReportContextPrisma;
  organizationId: string;
  serverId: string | null;
  periodStart: Date;
  periodEnd: Date;
  minimumVisitsRequired: number;
  limits: ReportContextLimits;
}): Promise<BehaviorContext> {
  const { prisma, organizationId, serverId, minimumVisitsRequired, limits } =
    args;

  const startDay = utcDayStart(args.periodStart);
  const endDay = utcDayStart(args.periodEnd);

  // Server scoping: explicit scalar when a server is selected, otherwise
  // restrict through the owning organization relation.
  const scopeWhere: Prisma.BehaviorDailyStatWhereInput = serverId
    ? { serverId }
    : { server: { organizationId } };

  const base = {
    ...scopeWhere,
    day: { gte: startDay, lte: endDay },
  };

  const daily = await prisma.behaviorDailyStat.aggregate({
    where: base,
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

  if (totalVisits < minimumVisitsRequired) {
    return {
      state: "INSUFFICIENT_DATA",
      requested: true,
      trackingEnabled: true,
      permissionGranted: true,
      minimumVisitsRequired,
      reason: `Eligible behavior visits are below the configured minimum threshold (${minimumVisitsRequired}).`,
      metrics: null,
    };
  }

  const pageBase: Prisma.BehaviorPageStatWhereInput = serverId
    ? { serverId }
    : { server: { organizationId } };
  const transitionBase: Prisma.BehaviorTransitionStatWhereInput = serverId
    ? { serverId }
    : { server: { organizationId } };
  const clickBase: Prisma.BehaviorClickStatWhereInput = serverId
    ? { serverId }
    : { server: { organizationId } };

  const [
    pageGroups,
    exitGroups,
    transitionGroups,
    clickGroups,
    clickTotals,
  ] = await Promise.all([
    prisma.behaviorPageStat.groupBy({
      by: ["path"],
      where: { ...pageBase, day: { gte: startDay, lte: endDay } },
      _sum: {
        pageViews: true,
        totalDwellMs: true,
        entryCount: true,
        exitCount: true,
      },
      _max: { maxDwellMs: true },
      orderBy: [{ _sum: { pageViews: "desc" } }, { path: "asc" }],
      take: limits.maxBehaviorPages,
    }),
    prisma.behaviorPageStat.groupBy({
      by: ["path"],
      where: {
        ...pageBase,
        day: { gte: startDay, lte: endDay },
        exitCount: { gt: 0 },
      },
      _sum: { exitCount: true, pageViews: true },
      orderBy: [{ _sum: { exitCount: "desc" } }, { path: "asc" }],
      take: limits.maxBehaviorExitPages,
    }),
    prisma.behaviorTransitionStat.groupBy({
      by: ["sourcePath", "destinationPath"],
      where: { ...transitionBase, day: { gte: startDay, lte: endDay } },
      _sum: { transitionCount: true },
      orderBy: [
        { _sum: { transitionCount: "desc" } },
        { sourcePath: "asc" },
        { destinationPath: "asc" },
      ],
      take: limits.maxBehaviorNavigationPaths,
    }),
    prisma.behaviorClickStat.groupBy({
      by: ["path", "elementLabel"],
      where: { ...clickBase, day: { gte: startDay, lte: endDay } },
      _sum: { clickCount: true, rageClickCount: true },
      orderBy: [
        { _sum: { rageClickCount: "desc" } },
        { _sum: { clickCount: "desc" } },
        { path: "asc" },
        { elementLabel: "asc" },
      ],
      take: limits.maxBehaviorClickTargets,
    }),
    prisma.behaviorClickStat.aggregate({
      where: { ...clickBase, day: { gte: startDay, lte: endDay } },
      _sum: { clickCount: true, rageClickCount: true },
    }),
  ]);

  const totalPageViews = Number(daily._sum.pageViewCount ?? 0);
  const sumOfDailyUniqueVisitors = Number(daily._sum.uniqueVisitorCount ?? 0);
  const totalSessionDurationMs = Number(daily._sum.totalSessionDurationMs ?? 0);
  const sessionDurationCount = Number(daily._sum.sessionDurationCount ?? 0);
  const bounceCount = Number(daily._sum.bounceCount ?? 0);
  const returningVisitCount = Number(daily._sum.returningVisitCount ?? 0);

  const topPages = pageGroups.map((row) => {
    const pageViews = Number(row._sum.pageViews ?? 0);
    const totalDwellMs = Number(row._sum.totalDwellMs ?? 0);
    return {
      path: row.path,
      pageViews,
      avgDwellMs: pageViews > 0 ? Math.round(totalDwellMs / pageViews) : 0,
      maxDwellMs: Number(row._max.maxDwellMs ?? 0),
      entryCount: Number(row._sum.entryCount ?? 0),
      exitCount: Number(row._sum.exitCount ?? 0),
    };
  });

  const topExitPages = exitGroups.map((row) => {
    const exitCount = Number(row._sum.exitCount ?? 0);
    const pageViews = Number(row._sum.pageViews ?? 0);
    return {
      path: row.path,
      exitCount,
      pageViews,
      exitRatePercent: pageViews > 0 ? round2((exitCount / pageViews) * 100) : 0,
    };
  });

  const navigationPaths = transitionGroups.map((row) => ({
    sourcePath: row.sourcePath,
    destinationPath: row.destinationPath,
    transitionCount: Number(row._sum.transitionCount ?? 0),
  }));

  const clickTargets = clickGroups.map((row) => ({
    path: row.path,
    elementLabel: row.elementLabel,
    clickCount: Number(row._sum.clickCount ?? 0),
    rageClickCount: Number(row._sum.rageClickCount ?? 0),
  }));

  return {
    state: "AVAILABLE",
    requested: true,
    trackingEnabled: true,
    permissionGranted: true,
    minimumVisitsRequired,
    reason: null,
    metrics: {
      periodStartDay: utcDayString(startDay),
      periodEndDay: utcDayString(endDay),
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
        totalVisits > 0
          ? round2((returningVisitCount / totalVisits) * 100)
          : null,
      returningVisitorPercent: null,
      returningVisitorPercentSupported: false,
      topPages,
      topExitPages,
      navigationPaths,
      clickTargets,
      totalClicks: Number(clickTotals._sum.clickCount ?? 0),
      totalRageClicks: Number(clickTotals._sum.rageClickCount ?? 0),
    },
  };
}

// ==================================================================
// Token budget enforcement (deterministic, preserves critical data)
// ==================================================================

function measureContext(context: ReportContext): number {
  return estimateTokens(JSON.stringify(context));
}

interface ReducibleList {
  section: string;
  get(): Array<unknown> | null;
  set(next: Array<never>): void;
  /** When true, empty list keeps valid structure (setter receives []). */
}

function halveList(list: Array<unknown>): Array<unknown> {
  if (list.length <= 1) return [];
  return list.slice(0, Math.ceil(list.length / 2));
}

export function enforceContextBudget(
  context: ReportContext,
  maxTokens: number,
  _limits?: ReportContextLimits,
): ReportContext {
  const reductions: string[] = [];
  const truncatedSections = new Set<string>(
    context.dataQuality.truncatedSections,
  );

  const lists: Array<{
    name: string;
    section: string;
    current: () => Array<unknown>;
    apply: (next: Array<unknown>) => void;
  }> = [
    {
      name: "behavior.metrics.navigationPaths",
      section: "behavior",
      current: () => context.behavior.metrics?.navigationPaths ?? [],
      apply: (next) => {
        if (context.behavior.metrics) {
          context.behavior.metrics.navigationPaths =
            next as BehaviorMetrics["navigationPaths"];
        }
      },
    },
    {
      name: "behavior.metrics.clickTargets",
      section: "behavior",
      current: () => context.behavior.metrics?.clickTargets ?? [],
      apply: (next) => {
        if (context.behavior.metrics) {
          context.behavior.metrics.clickTargets =
            next as BehaviorMetrics["clickTargets"];
        }
      },
    },
    {
      name: "behavior.metrics.topExitPages",
      section: "behavior",
      current: () => context.behavior.metrics?.topExitPages ?? [],
      apply: (next) => {
        if (context.behavior.metrics) {
          context.behavior.metrics.topExitPages =
            next as BehaviorMetrics["topExitPages"];
        }
      },
    },
    {
      name: "behavior.metrics.topPages",
      section: "behavior",
      current: () => context.behavior.metrics?.topPages ?? [],
      apply: (next) => {
        if (context.behavior.metrics) {
          context.behavior.metrics.topPages =
            next as BehaviorMetrics["topPages"];
        }
      },
    },
    {
      name: "securityEvents.threatSignals.topReasons",
      section: "securityEvents",
      current: () => context.securityEvents.threatSignals.topReasons,
      apply: (next) => {
        context.securityEvents.threatSignals.topReasons =
          next as typeof context.securityEvents.threatSignals.topReasons;
      },
    },
    {
      name: "securityEvents.topNetworks",
      section: "securityEvents",
      current: () => context.securityEvents.topNetworks,
      apply: (next) => {
        context.securityEvents.topNetworks =
          next as typeof context.securityEvents.topNetworks;
      },
    },
    {
      name: "securityEvents.topCountries",
      section: "securityEvents",
      current: () => context.securityEvents.topCountries,
      apply: (next) => {
        context.securityEvents.topCountries =
          next as typeof context.securityEvents.topCountries;
      },
    },
    {
      name: "securityEvents.topRoutes",
      section: "securityEvents",
      current: () => context.securityEvents.topRoutes,
      apply: (next) => {
        context.securityEvents.topRoutes =
          next as typeof context.securityEvents.topRoutes;
      },
    },
    {
      name: "reputation.topEntries",
      section: "reputation",
      current: () => context.reputation.topEntries,
      apply: (next) => {
        context.reputation.topEntries =
          next as typeof context.reputation.topEntries;
      },
    },
    {
      name: "servers.items",
      section: "servers",
      current: () => context.servers.items,
      apply: (next) => {
        context.servers.items = next as typeof context.servers.items;
        context.servers.included = context.servers.items.length;
        context.servers.truncated = true;
      },
    },
  ];

  // Marking a section PARTIAL at reduction time keeps the measured size
  // (which includes dataQuality notes and budget metadata) accurate while
  // the loop decides whether further reductions are required.
  const markSectionPartial = (sectionName: string): void => {
    const section = context.dataQuality.sections.find(
      (item) => item.section === sectionName,
    );
    if (section && section.status === "OK") {
      section.status = "PARTIAL";
      section.notes.push(
        "Section lists were reduced to fit the context token budget.",
      );
    }
  };

  let guard = 0;
  let estimate = measureContext(context);

  while (estimate > maxTokens && guard < 200) {
    guard++;
    let reduced = false;
    for (const list of lists) {
      if (estimate <= maxTokens) break;
      const current = list.current();
      if (!current || current.length === 0) continue;
      const next = halveList(current);
      const before = current.length;
      list.apply(next);
      reductions.push(`${list.name}:${before}->${next.length}`);
      truncatedSections.add(list.section);
      markSectionPartial(list.section);
      context.budget.reductionsApplied = reductions;
      context.dataQuality.truncatedSections = [...truncatedSections].sort();
      reduced = true;
      estimate = measureContext(context);
    }
    if (!reduced) break;
  }

  context.dataQuality.truncatedSections = [...truncatedSections].sort();
  context.budget.reductionsApplied = reductions;
  context.budget.maxTokens = maxTokens;

  if (reductions.length > 0) {
    context.dataQuality.partial = true;
  }

  // Iterate estimate to a stable value after setting the measured number.
  let stable = measureContext(context);
  for (let i = 0; i < 4; i++) {
    context.budget.estimatedTokens = stable;
    const next = measureContext(context);
    if (next === stable) break;
    stable = next;
  }
  context.budget.estimatedTokens = stable;
  context.budget.withinBudget = stable <= maxTokens;

  return context;
}
