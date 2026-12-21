// backend/src/modules/dashboard/dashboard.service.ts
// ==================================================================
// Zero Plus - Dashboard Service
// ------------------------------------------------------------------
// قراءة فقط للتحليلات + إعدادات لوحة على مستوى المؤسسة.
//
// كل الاستعلامات الثقيلة تشتغل بالتوازي (Promise.all) وكل الاستعلامات
// مقصورة على organizationId القادم من JWT.
//
// getOverview        → أرقام الصفحة الرئيسية
// getTimeline        → نقاط الرسم البياني (date_trunc / 5m buckets)
// getTop             → أعلى ip/path/country/asn/ipType/stage
// getServersSummary  → ملخص كل السيرفرات + أحداث آخر ساعة
// getThreatMap       → توزيع الدول + threatLevel
// getSummary         → كل ما تحتاجه صفحة الداشبورد الواحدة في طلب واحد
// getConfig          → إعدادات اللوحة الفعلية (أو الافتراضية)
// updateConfig       → تعديل جزئي لإعدادات اللوحة
// resetConfig        → حذف الإعدادات المخصصة والعودة للافتراضي
//
// ملاحظات اتساق البيانات:
// - SecurityEvent هو المصدر الوحيد لأرقام الترافيك/المخاطر.
// - ReputationEntry هو المصدر الوحيد لأرقام الحظر/السمعة.
// - Server هو المصدر الوحيد لحالة السيرفرات.
// - Notification هو المصدر الوحيد للإشعارات.
// - Dashboard يخزّن إعدادات العرض فقط، ولا يخزّن أي إحصائية.
// ==================================================================

import {
  Prisma,
  type Dashboard as PrismaDashboard,
  type DashboardRange as PrismaDashboardRange,
  type DashboardTopBy as PrismaDashboardTopBy,
  type ServerStatus,
} from "@prisma/client";
import type { FastifyInstance } from "fastify";

import {
  computeThreatLevel,
  dashboardLayoutSchema,
  periodFromRange,
  RANGE_CONFIG,
  SUMMARY_NOTIFICATIONS_LIMIT,
  SUMMARY_RECENT_LIMIT,
  SUMMARY_THREAT_COUNTRIES_LIMIT,
  SUMMARY_TOP_LIMIT,
  type AttentionItem,
  type DashboardConfigResult,
  type DashboardConfigUpdate,
  type DashboardRange,
  type DashboardReputationStats,
  type DashboardSummaryResult,
  type NotificationSummaryItem,
  type OverviewResult,
  type RecentActivityItem,
  type ServerSummaryItem,
  type ServersSummaryResult,
  type SummaryQuery,
  type ThreatMapCountry,
  type ThreatMapResult,
  type TimelinePoint,
  type TimelineResult,
  type TopBy,
  type TopItem,
  type TopResult,
} from "./dashboard.schema.js";

// ==================================================================
// Errors
// ==================================================================

export class DashboardServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "DashboardServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// ==================================================================
// Enum mappings (API contract <-> Prisma enums)
// ==================================================================

const RANGE_TO_PRISMA: Record<DashboardRange, PrismaDashboardRange> = {
  "1h": "LAST_1H",
  "24h": "LAST_24H",
  "7d": "LAST_7D",
  "30d": "LAST_30D",
};

const PRISMA_TO_RANGE: Record<PrismaDashboardRange, DashboardRange> = {
  LAST_1H: "1h",
  LAST_24H: "24h",
  LAST_7D: "7d",
  LAST_30D: "30d",
};

const TOP_BY_TO_PRISMA: Record<TopBy, PrismaDashboardTopBy> = {
  ip: "IP",
  path: "PATH",
  country: "COUNTRY",
  asn: "ASN",
  ipType: "IP_TYPE",
  stage: "STAGE",
};

const PRISMA_TO_TOP_BY: Record<PrismaDashboardTopBy, TopBy> = {
  IP: "ip",
  PATH: "path",
  COUNTRY: "country",
  ASN: "asn",
  IP_TYPE: "ipType",
  STAGE: "stage",
};

/**
 * القيم الافتراضية لازم تطابق defaults في Dashboard model
 * داخل prisma/schema.prisma.
 */
const CONFIG_DEFAULTS: DashboardConfigResult = {
  defaultRange: "24h",
  defaultTopBy: "ip",
  refreshIntervalSec: 45,
  layout: null,
  defaultServerId: null,
  isCustomized: false,
  updatedAt: null,
};

// ==================================================================
// Helpers
// ==================================================================

function emptyServerStatus(): Record<ServerStatus, number> {
  return {
    ONLINE: 0,
    DEGRADED: 0,
    OFFLINE: 0,
    PENDING: 0,
    MAINTENANCE: 0,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** فلتر سيرفر آمن يُدمج داخل استعلامات SecurityEvent الخام */
function eventServerFilter(serverId?: string): Prisma.Sql {
  return serverId ? Prisma.sql`AND se."serverId" = ${serverId}` : Prisma.empty;
}

function eventWhere(
  organizationId: string,
  periodStart: Date,
  periodEnd: Date,
  serverId?: string,
): Prisma.SecurityEventWhereInput {
  return {
    organizationId,
    createdAt: { gte: periodStart, lte: periodEnd },
    ...(serverId ? { serverId } : {}),
  };
}

// ==================================================================
// Raw rows
// ==================================================================

type EventStatsRow = {
  total: bigint;
  allowed: bigint;
  monitored: bigint;
  rate_limited: bigint;
  blocked: bigint;
  challenged: bigint;
  challenge_passed: bigint;
  challenge_failed: bigint;
  surge_count: bigint;
  avg_risk: number | null;
};

type ReputationStatsRow = {
  active_bans: bigint;
  permanent_bans: bigint;
  critical_entries: bigint;
  new_bans: bigint;
};

type TimelineRow = {
  bucket: Date;
  total: bigint;
  blocked: bigint;
  challenged: bigint;
  rate_limited: bigint;
  allowed: bigint;
  monitored: bigint;
  challenge_passed: bigint;
  challenge_failed: bigint;
  surge_count: bigint;
  risk_sum: number | null;
};

type TopRow = {
  value: string | null;
  total: bigint;
  allowed: bigint;
  monitored: bigint;
  rate_limited: bigint;
  blocked: bigint;
  challenged: bigint;
  avg_risk: number | null;
  max_risk: number | null;
};

type AsnLabelRow = {
  asn: number;
  label: string | null;
};

type ThreatRow = {
  code: string | null;
  total: bigint;
  blocked: bigint;
  challenged: bigint;
};

type ServerEventRow = {
  serverId: string;
  total: bigint;
  blocked: bigint;
};

type ServerLastEventRow = {
  serverId: string;
  createdAt: Date;
};

// ==================================================================
// SQL fragments
// ==================================================================

/**
 * أبعاد Top. كل بُعد يعرّف:
 * - value: التعبير المعروض (مع COALESCE لقيمة واضحة)
 * - groupBy: العمود الفعلي للتجميع (يفيد indexes ويفادي تكرار التعبير)
 */
const TOP_DIMENSION_SQL: Record<
  TopBy,
  { value: Prisma.Sql; groupBy: Prisma.Sql }
> = {
  ip: {
    value: Prisma.sql`se."ipAddress"`,
    groupBy: Prisma.sql`se."ipAddress"`,
  },
  path: {
    value: Prisma.sql`se.path`,
    groupBy: Prisma.sql`se.path`,
  },
  country: {
    value: Prisma.sql`COALESCE(se."countryCode", 'ZZ')`,
    groupBy: Prisma.sql`se."countryCode"`,
  },
  asn: {
    value: Prisma.sql`COALESCE(se.asn::text, 'unknown')`,
    groupBy: Prisma.sql`se.asn`,
  },
  ipType: {
    value: Prisma.sql`COALESCE(se."ipType"::text, 'UNKNOWN')`,
    groupBy: Prisma.sql`se."ipType"`,
  },
  stage: {
    value: Prisma.sql`COALESCE(se."decidedAtStage"::text, 'UNKNOWN')`,
    groupBy: Prisma.sql`se."decidedAtStage"`,
  },
};

/**
 * يبني نقاط الـ timeline كاملة (بما فيها الـ buckets الفارغة = أصفار).
 * كل الحدود UTC لأن createdAt يُخزَّن UTC.
 */
function buildTimelinePoints(
  rows: TimelineRow[],
  range: DashboardRange,
  periodStart: Date,
  periodEnd: Date,
): TimelinePoint[] {
  const bucketMs = RANGE_CONFIG[range].bucketMinutes * 60_000;
  const byBucket = new Map<number, TimelineRow>();

  for (const row of rows) {
    byBucket.set(new Date(row.bucket).getTime(), row);
  }

  const first = Math.floor(periodStart.getTime() / bucketMs) * bucketMs;
  const last = Math.floor(periodEnd.getTime() / bucketMs) * bucketMs;

  const points: TimelinePoint[] = [];

  for (let ts = first; ts <= last; ts += bucketMs) {
    const row = byBucket.get(ts);

    if (!row) {
      points.push({
        time: new Date(ts).toISOString(),
        total: 0,
        blocked: 0,
        challenged: 0,
        rateLimited: 0,
        allowed: 0,
        monitored: 0,
        avgRiskScore: 0,
      });
      continue;
    }

    const total = Number(row.total);

    points.push({
      time: new Date(ts).toISOString(),
      total,
      blocked: Number(row.blocked),
      challenged: Number(row.challenged),
      rateLimited: Number(row.rate_limited),
      allowed: Number(row.allowed),
      monitored: Number(row.monitored),
      avgRiskScore: total > 0 ? round1(Number(row.risk_sum ?? 0) / total) : 0,
    });
  }

  return points;
}

// ==================================================================
// Service
// ==================================================================

export class DashboardService {
  constructor(private readonly fastify: FastifyInstance) {}

  private get prisma() {
    return this.fastify.prisma;
  }

  /**
   * يتأكد إن السيرفر تابع لنفس المنظمة (لو اتبعت serverId)
   */
  private async assertServerOwned(
    organizationId: string,
    serverId: string | undefined,
  ): Promise<void> {
    if (!serverId) return;
    const s = await this.prisma.server.findFirst({
      where: { id: serverId, organizationId },
      select: { id: true },
    });
    if (!s) {
      throw new DashboardServiceError(
        "السيرفر غير موجود ضمن حسابك",
        404,
        "SERVER_NOT_FOUND",
      );
    }
  }

  // ================================================================
  // GET /dashboard/overview
  // ================================================================

  async getOverview(
    organizationId: string,
    range: DashboardRange,
    serverId?: string,
  ): Promise<OverviewResult> {
    await this.assertServerOwned(organizationId, serverId);

    const { periodStart, periodEnd, config } = periodFromRange(range);

    const [eventStats, reputation, serversGrouped, unreadNotifications] =
      await Promise.all([
        this.queryEventStats(organizationId, periodStart, periodEnd, serverId),
        this.queryReputationStats(organizationId, periodStart, periodEnd),
        this.prisma.server.groupBy({
          by: ["status"],
          where: { organizationId },
          _count: { _all: true },
        }),
        this.prisma.notification.count({
          where: { organizationId, isRead: false },
        }),
      ]);

    const servers = emptyServerStatus();
    for (const row of serversGrouped) {
      servers[row.status] = row._count._all;
    }

    const surgeCount = Number(eventStats.surge_count);
    const challenged = Number(eventStats.challenged);

    return {
      range,
      rangeLabel: config.label,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      traffic: {
        total: Number(eventStats.total),
        allowed: Number(eventStats.allowed),
        blocked: Number(eventStats.blocked),
        challenged,
        rateLimited: Number(eventStats.rate_limited),
        monitored: Number(eventStats.monitored),
      },
      risk: {
        avgScore: round1(Number(eventStats.avg_risk ?? 0)),
        surgeDetected: surgeCount > 0,
        surgeCount,
      },
      challenges: {
        total: challenged,
        passed: Number(eventStats.challenge_passed),
        failed: Number(eventStats.challenge_failed),
      },
      servers,
      reputation,
      unreadNotifications,
      serverId: serverId ?? null,
      generatedAt: new Date().toISOString(),
    };
  }

  // ================================================================
  // GET /dashboard/timeline
  // ================================================================

  async getTimeline(
    organizationId: string,
    range: DashboardRange,
    serverId?: string,
  ): Promise<TimelineResult> {
    await this.assertServerOwned(organizationId, serverId);

    const { periodStart, periodEnd, config } = periodFromRange(range);
    const rows = await this.queryTimelineRows(
      organizationId,
      range,
      periodStart,
      periodEnd,
      serverId,
    );

    return {
      range,
      interval: config.interval,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      serverId: serverId ?? null,
      points: buildTimelinePoints(rows, range, periodStart, periodEnd),
      generatedAt: new Date().toISOString(),
    };
  }

  // ================================================================
  // GET /dashboard/top
  // ================================================================

  async getTop(
    organizationId: string,
    by: TopBy,
    range: DashboardRange,
    limit: number,
    serverId?: string,
  ): Promise<TopResult> {
    await this.assertServerOwned(organizationId, serverId);

    const { periodStart, periodEnd } = periodFromRange(range);
    const items = await this.queryTopItems(
      by,
      organizationId,
      periodStart,
      periodEnd,
      limit,
      serverId,
    );

    return {
      by,
      range,
      limit,
      serverId: serverId ?? null,
      items,
      generatedAt: new Date().toISOString(),
    };
  }

  // ================================================================
  // GET /dashboard/servers
  // ================================================================

  async getServersSummary(
    organizationId: string,
  ): Promise<ServersSummaryResult> {
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);

    const servers = await this.prisma.server.findMany({
      where: { organizationId },
      orderBy: { domain: "asc" },
      select: {
        id: true,
        domain: true,
        status: true,
        mode: true,
        dnsVerified: true,
        gatewayReachable: true,
        originReachable: true,
        avgResponseTimeMs: true,
        currentLoadPercent: true,
        maxRequestsPerSecond: true,
        safeRequestsPerSecond: true,
        p95ResponseTimeMs: true,
        probeRecommendation: true,
        probeConfidence: true,
        lastProbeAt: true,
        lastHealthCheckAt: true,
      },
    });

    const ids = servers.map((s) => s.id);

    let evRows: ServerEventRow[] = [];
    let lastRows: ServerLastEventRow[] = [];

    if (ids.length > 0) {
      [evRows, lastRows] = await Promise.all([
        this.prisma.$queryRaw<ServerEventRow[]>`
          SELECT
            se."serverId" AS "serverId",
            COUNT(*)::bigint AS total,
            COUNT(*) FILTER (WHERE se.decision = 'BLOCK')::bigint AS blocked
          FROM "SecurityEvent" se
          WHERE se."organizationId" = ${organizationId}
            AND se."createdAt" >= ${hourAgo}
            AND se."serverId" IN (${Prisma.join(ids)})
          GROUP BY se."serverId"
        `,
        this.prisma.$queryRaw<ServerLastEventRow[]>`
          SELECT DISTINCT ON (se."serverId")
            se."serverId" AS "serverId",
            se."createdAt" AS "createdAt"
          FROM "SecurityEvent" se
          WHERE se."organizationId" = ${organizationId}
            AND se."serverId" IN (${Prisma.join(ids)})
          ORDER BY se."serverId", se."createdAt" DESC
        `,
      ]);
    }

    const evMap = new Map(
      evRows.map((r) => [
        r.serverId,
        { total: Number(r.total), blocked: Number(r.blocked) },
      ]),
    );

    const lastMap = new Map(
      lastRows.map((r) => [r.serverId, new Date(r.createdAt)]),
    );

    const items: ServerSummaryItem[] = servers.map((s) => {
      const ev = evMap.get(s.id);
      return {
        id: s.id,
        domain: s.domain,
        status: s.status,
        mode: s.mode,
        dnsVerified: s.dnsVerified,
        gatewayReachable: s.gatewayReachable,
        originReachable: s.originReachable,
        avgResponseTimeMs: s.avgResponseTimeMs,
        currentLoadPercent: s.currentLoadPercent,
        maxRequestsPerSecond: s.maxRequestsPerSecond,
        safeRequestsPerSecond: s.safeRequestsPerSecond,
        p95ResponseTimeMs: s.p95ResponseTimeMs,
        probeRecommendation: s.probeRecommendation,
        probeConfidence: s.probeConfidence,
        lastProbeAt: s.lastProbeAt?.toISOString() ?? null,
        eventsLastHour: ev?.total ?? 0,
        blockedLastHour: ev?.blocked ?? 0,
        lastHealthCheckAt: s.lastHealthCheckAt?.toISOString() ?? null,
        lastEventAt: lastMap.get(s.id)?.toISOString() ?? null,
      };
    });

    const totals = {
      count: items.length,
      online: items.filter((s) => s.status === "ONLINE").length,
      degraded: items.filter((s) => s.status === "DEGRADED").length,
      offline: items.filter((s) => s.status === "OFFLINE").length,
      pending: items.filter((s) => s.status === "PENDING").length,
      maintenance: items.filter((s) => s.status === "MAINTENANCE").length,
    };

    return {
      servers: items,
      totals,
      generatedAt: new Date().toISOString(),
    };
  }

  // ================================================================
  // GET /dashboard/threat-map
  // ================================================================

  async getThreatMap(
    organizationId: string,
    range: DashboardRange,
    serverId?: string,
  ): Promise<ThreatMapResult> {
    await this.assertServerOwned(organizationId, serverId);

    const { periodStart, periodEnd } = periodFromRange(range);

    return this.queryThreatMapData(
      organizationId,
      range,
      periodStart,
      periodEnd,
      serverId,
    );
  }

  // ================================================================
  // GET /dashboard/summary
  // ================================================================

  async getSummary(
    organizationId: string,
    query: SummaryQuery,
  ): Promise<DashboardSummaryResult> {
    const [configRow, policy, organization] = await Promise.all([
      this.prisma.dashboard.findUnique({ where: { organizationId } }),
      this.prisma.policy.findUnique({
        where: { organizationId },
        select: { enableAiAnomaly: true, enableSurgeDetection: true },
      }),
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { aiModelStatus: true, behaviorModelStatus: true },
      }),
    ]);

    const range =
      query.range ??
      (configRow
        ? PRISMA_TO_RANGE[configRow.defaultRange]
        : CONFIG_DEFAULTS.defaultRange);

    const topBy =
      query.topBy ??
      (configRow
        ? PRISMA_TO_TOP_BY[configRow.defaultTopBy]
        : CONFIG_DEFAULTS.defaultTopBy);

    let serverId: string | undefined;

    if (query.serverId === "all") {
      serverId = undefined;
    } else if (query.serverId) {
      await this.assertServerOwned(organizationId, query.serverId);
      serverId = query.serverId;
    } else if (configRow?.defaultServerId) {
      await this.assertServerOwned(organizationId, configRow.defaultServerId);
      serverId = configRow.defaultServerId;
    }

    const { periodStart, periodEnd, config } = periodFromRange(range);

    const [
      timelineRows,
      topItems,
      recentEvents,
      servers,
      reputation,
      unreadNotifications,
      latestNotifications,
      threatMap,
    ] = await Promise.all([
      this.queryTimelineRows(
        organizationId,
        range,
        periodStart,
        periodEnd,
        serverId,
      ),
      this.queryTopItems(
        topBy,
        organizationId,
        periodStart,
        periodEnd,
        SUMMARY_TOP_LIMIT,
        serverId,
      ),
      this.prisma.securityEvent.findMany({
        where: eventWhere(organizationId, periodStart, periodEnd, serverId),
        orderBy: { createdAt: "desc" },
        take: SUMMARY_RECENT_LIMIT,
        select: {
          id: true,
          createdAt: true,
          serverId: true,
          ipAddress: true,
          path: true,
          method: true,
          decision: true,
          riskScore: true,
          countryCode: true,
          isChallenged: true,
          challengePassed: true,
          reasonSummary: true,
          server: { select: { domain: true } },
        },
      }),
      this.prisma.server.findMany({
        where: { organizationId },
        select: { status: true, mode: true },
      }),
      this.queryReputationStats(organizationId, periodStart, periodEnd),
      this.prisma.notification.count({
        where: { organizationId, isRead: false },
      }),
      this.prisma.notification.findMany({
        where: { organizationId, isRead: false },
        orderBy: { createdAt: "desc" },
        take: SUMMARY_NOTIFICATIONS_LIMIT,
        select: {
          id: true,
          type: true,
          title: true,
          severity: true,
          createdAt: true,
        },
      }),
      this.queryThreatMapData(
        organizationId,
        range,
        periodStart,
        periodEnd,
        serverId,
      ),
    ]);

    // ---- تجميع أرقام الفترة من نفس استعلام الـ timeline (بدون استعلام إضافي)
    let total = 0;
    let allowed = 0;
    let monitored = 0;
    let rateLimited = 0;
    let blocked = 0;
    let challenged = 0;
    let challengePassed = 0;
    let challengeFailed = 0;
    let surgeCount = 0;
    let riskSum = 0;

    for (const row of timelineRows) {
      total += Number(row.total);
      allowed += Number(row.allowed);
      monitored += Number(row.monitored);
      rateLimited += Number(row.rate_limited);
      blocked += Number(row.blocked);
      challenged += Number(row.challenged);
      challengePassed += Number(row.challenge_passed);
      challengeFailed += Number(row.challenge_failed);
      surgeCount += Number(row.surge_count);
      riskSum += Number(row.risk_sum ?? 0);
    }

    const serversCount = emptyServerStatus();
    for (const server of servers) {
      serversCount[server.status] += 1;
    }

    const monitorOnlyCount = servers.filter(
      (server) => server.mode === "MONITOR_ONLY",
    ).length;

    // ---- Attention Required: فقط حالات مدعومة ببيانات فعلية
    const attention: AttentionItem[] = [];

    if (servers.length === 0) {
      attention.push({
        code: "NO_SERVERS",
        severity: "info",
        title: "لا توجد سيرفرات محمية",
        message:
          "لم يتم إضافة أي سيرفر بعد. أضف سيرفرًا لبدء المراقبة والحماية.",
      });
    }

    if (serversCount.OFFLINE > 0) {
      attention.push({
        code: "SERVERS_OFFLINE",
        severity: "critical",
        title: "سيرفرات غير متصلة",
        message: `${serversCount.OFFLINE} سيرفر في حالة OFFLINE ويحتاج إلى مراجعة.`,
        count: serversCount.OFFLINE,
      });
    }

    if (serversCount.DEGRADED > 0) {
      attention.push({
        code: "SERVERS_DEGRADED",
        severity: "warning",
        title: "أداء متدهور",
        message: `${serversCount.DEGRADED} سيرفر في حالة DEGRADED.`,
        count: serversCount.DEGRADED,
      });
    }

    if (surgeCount > 0) {
      attention.push({
        code: "SURGE_DETECTED",
        severity: "warning",
        title: "ارتفاع مفاجئ في الطلبات",
        message: `تم رصد ${surgeCount} حدث ارتفاع مفاجئ خلال الفترة المحددة.`,
        count: surgeCount,
      });
    }

    if (organization?.aiModelStatus === "FAILED") {
      attention.push({
        code: "AI_MODEL_FAILED",
        severity: "warning",
        title: "فشل تجهيز موديل الشذوذ",
        message:
          "فشلت آخر محاولة لتجهيز موديل الذكاء الاصطناعي الخاص بالشذوذ. راجع إعدادات المؤسسة.",
      });
    }

    if (organization?.behaviorModelStatus === "FAILED") {
      attention.push({
        code: "BEHAVIOR_MODEL_FAILED",
        severity: "warning",
        title: "فشل تجهيز موديل السلوك",
        message:
          "فشلت آخر محاولة لتجهيز موديل تحليل السلوك. راجع إعدادات المؤسسة.",
      });
    }

    if (monitorOnlyCount > 0) {
      attention.push({
        code: "MONITOR_ONLY_SERVERS",
        severity: "info",
        title: "حماية غير مفعّلة بالكامل",
        message: `${monitorOnlyCount} سيرفر يعمل بوضع MONITOR_ONLY (مراقبة بدون حظر).`,
        count: monitorOnlyCount,
      });
    }

    const severityRank = { critical: 0, warning: 1, info: 2 } as const;
    attention.sort(
      (a, b) => severityRank[a.severity] - severityRank[b.severity],
    );

    const threatCountries = threatMap.countries.slice(
      0,
      SUMMARY_THREAT_COUNTRIES_LIMIT,
    );

    const otherCountryTotal = threatMap.countries
      .slice(SUMMARY_THREAT_COUNTRIES_LIMIT)
      .reduce((sum, country) => sum + country.total, 0);

    const recentActivity: RecentActivityItem[] = recentEvents.map((event) => ({
      id: event.id,
      at: event.createdAt.toISOString(),
      serverId: event.serverId,
      serverDomain: event.server.domain,
      ip: event.ipAddress,
      path: event.path,
      method: event.method,
      decision: event.decision,
      riskScore: event.riskScore,
      countryCode: event.countryCode,
      challenged: event.isChallenged,
      challengePassed: event.challengePassed,
      reason: event.reasonSummary,
    }));

    const notifications: NotificationSummaryItem[] = latestNotifications.map(
      (notification) => ({
        id: notification.id,
        type: notification.type,
        title: notification.title,
        severity: notification.severity,
        createdAt: notification.createdAt.toISOString(),
      }),
    );

    return {
      range,
      rangeLabel: config.label,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      serverId: serverId ?? null,
      topBy,
      traffic: {
        total,
        allowed,
        blocked,
        challenged,
        rateLimited,
        monitored,
      },
      risk: {
        avgScore: total > 0 ? round1(riskSum / total) : 0,
        surgeDetected: surgeCount > 0,
        surgeCount,
      },
      challenges: {
        total: challenged,
        passed: challengePassed,
        failed: challengeFailed,
      },
      servers: serversCount,
      reputation,
      protection: {
        policyConfigured: policy !== null,
        aiAnomalyEnabled: policy?.enableAiAnomaly ?? null,
        surgeDetectionEnabled: policy?.enableSurgeDetection ?? null,
      },
      timeline: buildTimelinePoints(
        timelineRows,
        range,
        periodStart,
        periodEnd,
      ),
      top: topItems,
      threatMap: {
        countries: threatCountries,
        unknownCountryTotal: threatMap.unknownCountryTotal,
        otherCountryTotal,
      },
      recentActivity,
      notifications: {
        unread: unreadNotifications,
        latest: notifications,
      },
      attention,
      generatedAt: new Date().toISOString(),
    };
  }

  // ================================================================
  // Dashboard configuration
  // ================================================================

  async getConfig(organizationId: string): Promise<DashboardConfigResult> {
    const row = await this.prisma.dashboard.findUnique({
      where: { organizationId },
    });

    return this.mapConfig(row);
  }

  async updateConfig(
    organizationId: string,
    input: DashboardConfigUpdate,
  ): Promise<DashboardConfigResult> {
    if (input.defaultServerId) {
      await this.assertServerOwned(organizationId, input.defaultServerId);
    }

    const createData: Prisma.DashboardUncheckedCreateInput = {
      organizationId,
    };
    const updateData: Prisma.DashboardUncheckedUpdateInput = {};

    if (input.defaultRange !== undefined) {
      const value = RANGE_TO_PRISMA[input.defaultRange];
      createData.defaultRange = value;
      updateData.defaultRange = value;
    }

    if (input.defaultTopBy !== undefined) {
      const value = TOP_BY_TO_PRISMA[input.defaultTopBy];
      createData.defaultTopBy = value;
      updateData.defaultTopBy = value;
    }

    if (input.refreshIntervalSec !== undefined) {
      createData.refreshIntervalSec = input.refreshIntervalSec;
      updateData.refreshIntervalSec = input.refreshIntervalSec;
    }

    if (input.layout !== undefined) {
      const value =
        input.layout === null
          ? Prisma.DbNull
          : (input.layout as Prisma.InputJsonValue);
      createData.layout = value;
      updateData.layout = value;
    }

    if (input.defaultServerId !== undefined) {
      createData.defaultServerId = input.defaultServerId;
      updateData.defaultServerId = input.defaultServerId;
    }

    const row = await this.prisma.dashboard.upsert({
      where: { organizationId },
      create: createData,
      update: updateData,
    });

    return this.mapConfig(row);
  }

  async resetConfig(organizationId: string): Promise<DashboardConfigResult> {
    await this.prisma.dashboard.deleteMany({ where: { organizationId } });
    return { ...CONFIG_DEFAULTS };
  }

  private mapConfig(row: PrismaDashboard | null): DashboardConfigResult {
    if (!row) return { ...CONFIG_DEFAULTS };

    const parsedLayout =
      row.layout === null ? null : dashboardLayoutSchema.safeParse(row.layout);

    return {
      defaultRange: PRISMA_TO_RANGE[row.defaultRange],
      defaultTopBy: PRISMA_TO_TOP_BY[row.defaultTopBy],
      refreshIntervalSec: row.refreshIntervalSec,
      layout: parsedLayout?.success ? parsedLayout.data : null,
      defaultServerId: row.defaultServerId,
      isCustomized: true,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  // ================================================================
  // Private aggregations
  // ================================================================

  /** كل إحصاءات الأحداث في استعلام واحد بدل 7 استعلامات منفصلة */
  private async queryEventStats(
    organizationId: string,
    periodStart: Date,
    periodEnd: Date,
    serverId?: string,
  ): Promise<EventStatsRow> {
    const rows = await this.prisma.$queryRaw<EventStatsRow[]>`
      SELECT
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE se.decision = 'ALLOW')::bigint AS allowed,
        COUNT(*) FILTER (WHERE se.decision = 'MONITOR')::bigint AS monitored,
        COUNT(*) FILTER (WHERE se.decision = 'RATE_LIMIT')::bigint AS rate_limited,
        COUNT(*) FILTER (WHERE se.decision = 'BLOCK')::bigint AS blocked,
        COUNT(*) FILTER (WHERE se."isChallenged" = true)::bigint AS challenged,
        COUNT(*) FILTER (
          WHERE se."isChallenged" = true AND se."challengePassed" = true
        )::bigint AS challenge_passed,
        COUNT(*) FILTER (
          WHERE se."isChallenged" = true AND se."challengePassed" = false
        )::bigint AS challenge_failed,
        COUNT(*) FILTER (WHERE se."surgeDetected" = true)::bigint AS surge_count,
        AVG(se."riskScore")::float AS avg_risk
      FROM "SecurityEvent" se
      WHERE se."organizationId" = ${organizationId}
        AND se."createdAt" >= ${periodStart}
        AND se."createdAt" <= ${periodEnd}
        ${eventServerFilter(serverId)}
    `;

    return (
      rows[0] ?? {
        total: BigInt(0),
        allowed: BigInt(0),
        monitored: BigInt(0),
        rate_limited: BigInt(0),
        blocked: BigInt(0),
        challenged: BigInt(0),
        challenge_passed: BigInt(0),
        challenge_failed: BigInt(0),
        surge_count: BigInt(0),
        avg_risk: null,
      }
    );
  }

  /**
   * إحصاءات السمعة في استعلام واحد.
   * عتبة critical تُقرأ من Policy داخل نفس الاستعلام (افتراضي 9).
   */
  private async queryReputationStats(
    organizationId: string,
    periodStart: Date,
    periodEnd: Date,
  ): Promise<DashboardReputationStats> {
    const rows = await this.prisma.$queryRaw<ReputationStatsRow[]>`
      WITH threshold AS (
        SELECT COALESCE(MAX(p."permanentBanScore"), 9) AS value
        FROM "Policy" p
        WHERE p."organizationId" = ${organizationId}
      )
      SELECT
        (
          SELECT COUNT(*)::bigint
          FROM "ReputationEntry" re
          WHERE re."organizationId" = ${organizationId}
            AND re."banStatus" = 'TEMPORARY'
            AND (re."bannedUntil" IS NULL OR re."bannedUntil" > ${periodEnd})
        ) AS active_bans,
        (
          SELECT COUNT(*)::bigint
          FROM "ReputationEntry" re
          WHERE re."organizationId" = ${organizationId}
            AND re."banStatus" = 'PERMANENT'
        ) AS permanent_bans,
        (
          SELECT COUNT(*)::bigint
          FROM "ReputationEntry" re
          WHERE re."organizationId" = ${organizationId}
            AND re."score" >= (SELECT value FROM threshold)
        ) AS critical_entries,
        (
          SELECT COUNT(*)::bigint
          FROM "ReputationEntry" re
          WHERE re."organizationId" = ${organizationId}
            AND re."bannedAt" >= ${periodStart}
            AND re."bannedAt" <= ${periodEnd}
            AND re."banStatus" <> 'NONE'
        ) AS new_bans
    `;

    const row = rows[0];

    return {
      activeBans: Number(row?.active_bans ?? 0),
      permanentBans: Number(row?.permanent_bans ?? 0),
      criticalEntries: Number(row?.critical_entries ?? 0),
      newBansInRange: Number(row?.new_bans ?? 0),
    };
  }

  /**
   * صفوف الـ timeline الخام. كل الـ buckets بتترجع UTC صريحة:
   * createdAt مخزّن timestamp بدون timezone، لذلك AT TIME ZONE 'UTC'
   * بتحوّله لـ timestamptz مفهوم صح عند قراءته من الـ driver.
   */
  private async queryTimelineRows(
    organizationId: string,
    range: DashboardRange,
    periodStart: Date,
    periodEnd: Date,
    serverId?: string,
  ): Promise<TimelineRow[]> {
    // 1h → buckets كل 5 دقايق | غيرها → date_trunc(hour|day) بحدود UTC صريحة.
    // الـ bucket دائمًا timestamptz حتى يقرأه الـ driver كـ instant صحيح.
    const bucket =
      range === "1h"
        ? Prisma.sql`to_timestamp(
            floor(extract(epoch FROM se."createdAt") / 300) * 300
          )`
        : Prisma.sql`date_trunc(
            ${Prisma.raw(`'${RANGE_CONFIG[range].truncUnit}'`)},
            se."createdAt"
          ) AT TIME ZONE 'UTC'`;

    return this.prisma.$queryRaw<TimelineRow[]>`
      SELECT
        ${bucket} AS bucket,
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE se.decision = 'BLOCK')::bigint AS blocked,
        COUNT(*) FILTER (WHERE se."isChallenged" = true)::bigint AS challenged,
        COUNT(*) FILTER (WHERE se.decision = 'RATE_LIMIT')::bigint AS rate_limited,
        COUNT(*) FILTER (WHERE se.decision = 'ALLOW')::bigint AS allowed,
        COUNT(*) FILTER (WHERE se.decision = 'MONITOR')::bigint AS monitored,
        COUNT(*) FILTER (
          WHERE se."isChallenged" = true AND se."challengePassed" = true
        )::bigint AS challenge_passed,
        COUNT(*) FILTER (
          WHERE se."isChallenged" = true AND se."challengePassed" = false
        )::bigint AS challenge_failed,
        COUNT(*) FILTER (WHERE se."surgeDetected" = true)::bigint AS surge_count,
        SUM(se."riskScore")::float AS risk_sum
      FROM "SecurityEvent" se
      WHERE se."organizationId" = ${organizationId}
        AND se."createdAt" >= ${periodStart}
        AND se."createdAt" <= ${periodEnd}
        ${eventServerFilter(serverId)}
      GROUP BY 1
      ORDER BY 1 ASC
    `;
  }

  /**
   * Top aggregation موحّد لكل الأبعاد.
   * الـ dimension نفسه ثابت من enum مُتحقق منه، فلا يوجد SQL injection.
   */
  private async queryTopItems(
    by: TopBy,
    organizationId: string,
    periodStart: Date,
    periodEnd: Date,
    limit: number,
    serverId?: string,
  ): Promise<TopItem[]> {
    const dimension = TOP_DIMENSION_SQL[by];

    const rows = await this.prisma.$queryRaw<TopRow[]>`
      SELECT
        ${dimension.value} AS value,
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE se.decision = 'ALLOW')::bigint AS allowed,
        COUNT(*) FILTER (WHERE se.decision = 'MONITOR')::bigint AS monitored,
        COUNT(*) FILTER (WHERE se.decision = 'RATE_LIMIT')::bigint AS rate_limited,
        COUNT(*) FILTER (WHERE se.decision = 'BLOCK')::bigint AS blocked,
        COUNT(*) FILTER (WHERE se."isChallenged" = true)::bigint AS challenged,
        AVG(se."riskScore")::float AS avg_risk,
        MAX(se."riskScore")::int AS max_risk
      FROM "SecurityEvent" se
      WHERE se."organizationId" = ${organizationId}
        AND se."createdAt" >= ${periodStart}
        AND se."createdAt" <= ${periodEnd}
        ${eventServerFilter(serverId)}
      GROUP BY ${dimension.groupBy}
      ORDER BY total DESC, value ASC
      LIMIT ${limit}
    `;

    const items: TopItem[] = rows.map((r) => ({
      value: r.value ?? "UNKNOWN",
      label: null,
      total: Number(r.total),
      blocked: Number(r.blocked),
      challenged: Number(r.challenged),
      rateLimited: Number(r.rate_limited),
      allowed: Number(r.allowed),
      monitored: Number(r.monitored),
      avgRiskScore: round1(Number(r.avg_risk ?? 0)),
      maxRiskScore: Number(r.max_risk ?? 0),
    }));

    // asOrg label للـ ASN: استعلام صغير منفصل بدل correlated subquery داخل
    // استعلام التجميع (كان يسبب عمود غير مجمّع + تكلفة لكل صف).
    if (by === "asn" && items.length > 0) {
      const asns = items
        .map((item) => Number(item.value))
        .filter((asn) => Number.isInteger(asn));

      if (asns.length > 0) {
        const labels = await this.prisma.$queryRaw<AsnLabelRow[]>`
          SELECT DISTINCT ON (re.asn)
            re.asn AS asn,
            re."asOrg" AS label
          FROM "ReputationEntry" re
          WHERE re."organizationId" = ${organizationId}
            AND re.asn IN (${Prisma.join(asns)})
            AND re."asOrg" IS NOT NULL
          ORDER BY re.asn, re."updatedAt" DESC
        `;

        const labelMap = new Map(
          labels.map((label) => [String(label.asn), label.label]),
        );

        for (const item of items) {
          item.label = labelMap.get(item.value) ?? null;
        }
      }
    }

    return items;
  }

  /** توزيع الدول + threat level (مشترك بين /threat-map و /summary) */
  private async queryThreatMapData(
    organizationId: string,
    range: DashboardRange,
    periodStart: Date,
    periodEnd: Date,
    serverId?: string,
  ): Promise<ThreatMapResult> {
    const rows = await this.prisma.$queryRaw<ThreatRow[]>`
      SELECT
        se."countryCode" AS code,
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE se.decision = 'BLOCK')::bigint AS blocked,
        COUNT(*) FILTER (WHERE se."isChallenged" = true)::bigint AS challenged
      FROM "SecurityEvent" se
      WHERE se."organizationId" = ${organizationId}
        AND se."createdAt" >= ${periodStart}
        AND se."createdAt" <= ${periodEnd}
        ${eventServerFilter(serverId)}
      GROUP BY se."countryCode"
      ORDER BY total DESC
    `;

    let unknownCountryTotal = 0;
    const countries: ThreatMapCountry[] = [];

    for (const r of rows) {
      const total = Number(r.total);
      const blocked = Number(r.blocked);
      const challenged = Number(r.challenged);

      if (!r.code) {
        unknownCountryTotal += total;
        continue;
      }

      const blockRate = total > 0 ? blocked / total : 0;

      countries.push({
        code: r.code,
        total,
        blocked,
        challenged,
        blockRate: round1(blockRate * 100) / 100,
        threatLevel: computeThreatLevel(blockRate),
      });
    }

    return {
      range,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      countries,
      unknownCountryTotal,
      generatedAt: new Date().toISOString(),
    };
  }
}

export default DashboardService;
