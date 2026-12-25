// backend/src/modules/behavior/behavior.service.ts
// ==================================================================
// FALVEX - Behavior Analytics Service
// ------------------------------------------------------------------
// Responsibilities:
//   1. Atomic, idempotent ingestion of aggregated Behavior batches
//      with throttled Server.behaviorLastSeenAt updates (1 min).
//   2. Scoped dashboard analytics queries (summary, popular pages,
//      longest dwell pages, exit pages, navigation paths, clicked
//      elements, daily trend) with additive average calculations.
//   3. Safe tracking snippet generation (requiring configured
//      BEHAVIOR_TRACKER_SCRIPT_URL; never inventing Gateway routes).
//   4. Deterministic tracking verification state + secure trackingId
//      rotation reusing Step 27 generation logic.
// ==================================================================

import { Prisma, type ServerSetupMode } from "@prisma/client";
import type { FastifyInstance } from "fastify";

import {
  MAX_TRACKING_ID_ATTEMPTS,
  generateTrackingId,
  isTrackingIdUniqueViolation,
} from "../servers/servers.service.js";
import {
  BEHAVIOR_MAX_DATE_RANGE_DAYS,
  parseCalendarDay,
  parseQueryDay,
  resolveBehaviorDateRange,
  toUtcDayString,
  type BehaviorAnalyticsQuery,
  type BehaviorClickBatchItemInput,
  type BehaviorIngestBatchInput,
  type BehaviorPageBatchItemInput,
  type BehaviorTransitionBatchItemInput,
} from "./behavior.schema.js";

// ==================================================================
// Config & Constants
// ==================================================================

export const BEHAVIOR_LAST_SEEN_THROTTLE_MS = 60_000; // 1 minute

export type TrackingVerificationState =
  "NOT_LOADED" | "LOADED_NO_DATA" | "RECEIVING_DATA";

// ==================================================================
// Errors
// ==================================================================

export class BehaviorServiceError extends Error {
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
    this.name = "BehaviorServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

// ==================================================================
// Response Types
// ==================================================================

export interface BehaviorIngestResult {
  accepted: true;
  duplicate: boolean;
  serverId: string;
  day: string;
  lastSeenUpdated: boolean;
}

export interface BehaviorSummaryResult {
  period: { startDate: string; endDate: string; days: number };
  visitCount: number;
  pageViewCount: number;
  /** Sum of daily uniqueVisitorCount (visitor-days across multi-day ranges). */
  sumOfDailyUniqueVisitors: number;
  totalSessionDurationMs: number;
  sessionDurationCount: number;
  avgSessionDurationMs: number;
  bounceCount: number;
  bounceRatePercent: number;
  returningVisitCount: number;
  /** Percentage of visits marked as returning (returningVisitCount / visitCount * 100). */
  returningVisitPercent: number;
  /**
   * Not supported by aggregated daily counters (BehaviorDailyStat tracks
   * returningVisitCount rather than distinct visitor identities across days).
   */
  returningVisitorPercent: null;
  returningVisitorPercentSupported: false;
}

export interface BehaviorPageMetric {
  path: string;
  pageViews: number;
  totalDwellMs: number;
  avgDwellMs: number;
  maxDwellMs: number;
  entryCount: number;
  exitCount: number;
  exitRatePercent: number;
  avgScrollDepth: number;
  scrollSampleCount: number;
  longPauseCount: number;
}

export interface BehaviorExitPageMetric {
  path: string;
  exitCount: number;
  pageViews: number;
  exitRatePercent: number;
}

export interface BehaviorTransitionMetric {
  sourcePath: string;
  destinationPath: string;
  transitionCount: number;
}

export interface BehaviorClickMetric {
  path: string;
  elementLabel: string;
  clickCount: number;
  rageClickCount: number;
}

export interface BehaviorDailyTrendPoint {
  day: string;
  visitCount: number;
  pageViewCount: number;
  uniqueVisitorCount: number;
  avgSessionDurationMs: number;
  bounceCount: number;
  bounceRatePercent: number;
  returningVisitCount: number;
  returningVisitPercent: number;
}

export interface BehaviorDashboardResult {
  server: { id: string; domain: string };
  period: { startDate: string; endDate: string; days: number };
  summary: BehaviorSummaryResult;
  popularPages: BehaviorPageMetric[];
  longestDwellPages: BehaviorPageMetric[];
  exitPages: BehaviorExitPageMetric[];
  navigationPaths: BehaviorTransitionMetric[];
  topClickedElements: BehaviorClickMetric[];
  dailyTrend: BehaviorDailyTrendPoint[];
}

export interface BehaviorSnippetResult {
  serverId: string;
  domain: string;
  trackingId: string;
  setupMode: ServerSetupMode;
  enabled: boolean;
  scriptUrl: string;
  snippet: string;
  config: {
    trackingId: string;
    domain: string;
    sampleRate: number;
    excludedPaths: string[];
    collectMouse: boolean;
    requireConsent: boolean;
    useBeacon: boolean;
  };
  instructions: string[];
}

export interface BehaviorVerificationStatusResult {
  serverId: string;
  domain: string;
  trackingId: string;
  state: TrackingVerificationState;
  behaviorLastSeenAt: string | null;
  hasBehaviorData: boolean;
  scriptLoadSignalSupported: false;
  missingSignal: string;
}

export interface RotateTrackingIdResult {
  serverId: string;
  domain: string;
  trackingId: string;
  rotatedAt: string;
}

// ==================================================================
// Helpers
// ==================================================================

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isPrismaError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

function isIdempotencyViolation(error: unknown): boolean {
  if (!isPrismaError(error, "P2002")) return false;
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.includes("idempotencyKey");
  }
  if (typeof target === "string") {
    return target.includes("idempotencyKey");
  }
  // Prisma 7 + @prisma/adapter-pg may omit meta.target and put the constraint name in message
  return (
    error.message.includes("BehaviorIngestBatch_serverId_idempotencyKey_key") ||
    error.message.includes("idempotencyKey")
  );
}

function isPathExcluded(
  path: string,
  excludedPaths: readonly string[],
): boolean {
  for (const excluded of excludedPaths) {
    if (excluded === "/") {
      if (path === "/") return true;
      continue;
    }
    const normalized = excluded.endsWith("/")
      ? excluded.slice(0, -1)
      : excluded;
    if (path === normalized || path.startsWith(`${normalized}/`)) {
      return true;
    }
  }
  return false;
}

function mergePages(
  items: readonly BehaviorPageBatchItemInput[],
  excludedPaths: readonly string[],
): BehaviorPageBatchItemInput[] {
  const byPath = new Map<string, BehaviorPageBatchItemInput>();

  for (const item of items) {
    if (isPathExcluded(item.path, excludedPaths)) continue;
    const existing = byPath.get(item.path);
    if (!existing) {
      byPath.set(item.path, { ...item });
    } else {
      existing.pageViews += item.pageViews;
      existing.totalDwellMs += item.totalDwellMs;
      existing.maxDwellMs = Math.max(existing.maxDwellMs, item.maxDwellMs);
      existing.entryCount += item.entryCount;
      existing.exitCount += item.exitCount;
      existing.totalScrollDepth += item.totalScrollDepth;
      existing.scrollSampleCount += item.scrollSampleCount;
      existing.longPauseCount += item.longPauseCount;
    }
  }

  return Array.from(byPath.values());
}

function mergeTransitions(
  items: readonly BehaviorTransitionBatchItemInput[],
  excludedPaths: readonly string[],
): BehaviorTransitionBatchItemInput[] {
  const byPair = new Map<string, BehaviorTransitionBatchItemInput>();

  for (const item of items) {
    if (
      isPathExcluded(item.sourcePath, excludedPaths) ||
      isPathExcluded(item.destinationPath, excludedPaths)
    ) {
      continue;
    }
    const key = `${item.sourcePath}\0${item.destinationPath}`;
    const existing = byPair.get(key);
    if (!existing) {
      byPair.set(key, { ...item });
    } else {
      existing.transitionCount += item.transitionCount;
    }
  }

  return Array.from(byPair.values());
}

function mergeClicks(
  items: readonly BehaviorClickBatchItemInput[],
  excludedPaths: readonly string[],
): BehaviorClickBatchItemInput[] {
  const byKey = new Map<string, BehaviorClickBatchItemInput>();

  for (const item of items) {
    if (isPathExcluded(item.path, excludedPaths)) continue;
    const key = `${item.path}\0${item.elementLabel}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item });
    } else {
      existing.clickCount += item.clickCount;
      existing.rageClickCount += item.rageClickCount;
    }
  }

  return Array.from(byKey.values());
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Gateway route that serves the tracker asset.
 * Must stay in sync with gateway/src/behavior/script.route.ts
 * (`SCRIPT_PATH_PREFIX` = "/_falvex/behavior/script/").
 */
const GATEWAY_TRACKER_SCRIPT_ROUTE = "/_falvex/behavior/script";

/**
 * Validates the configured Gateway tracker location.
 *
 * BEHAVIOR_TRACKER_SCRIPT_URL is the PUBLIC, customer-facing Gateway location.
 * It may be configured either as a bare Gateway base URL
 * (`https://edge.example.com`) or as the complete script route prefix
 * (`https://edge.example.com/_falvex/behavior/script`). It must never be an
 * internal Docker service URL or a customer website URL.
 */
function validateScriptUrl(rawUrl: string | undefined): URL {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new BehaviorServiceError(
      "Tracker script endpoint is not configured (BEHAVIOR_TRACKER_SCRIPT_URL is unset and no Gateway tracker route exists yet)",
      503,
      "TRACKER_SCRIPT_URL_NOT_CONFIGURED",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BehaviorServiceError(
      "Configured BEHAVIOR_TRACKER_SCRIPT_URL is not a valid URL",
      500,
      "INVALID_TRACKER_SCRIPT_URL",
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BehaviorServiceError(
      "BEHAVIOR_TRACKER_SCRIPT_URL must use http or https protocol",
      500,
      "INVALID_TRACKER_SCRIPT_URL",
    );
  }

  return parsed;
}

/**
 * Builds the final tracker script URL for one specific server.
 *
 * The server-specific tracking ID is ALWAYS appended as the final path
 * segment, so the result matches the Gateway route
 * `GET /_falvex/behavior/script/{trackingId}` exactly. The Gateway verifies that
 * segment against the persisted Server.trackingId with a timing-safe compare,
 * so a URL without it can never return the active tracker.
 *
 * The identifier is never hardcoded and never taken from the organization ID.
 */
function buildTrackerScriptUrl(
  rawUrl: string | undefined,
  trackingId: string | null | undefined,
): string {
  if (typeof trackingId !== "string" || trackingId.trim().length === 0) {
    throw new BehaviorServiceError(
      "Server does not have a tracking ID yet",
      409,
      "TRACKING_ID_NOT_AVAILABLE",
    );
  }

  const parsed = validateScriptUrl(rawUrl);

  // Normalize so we never emit a double slash before the identifier.
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const encoded = encodeURIComponent(trackingId.trim());

  parsed.pathname = basePath.endsWith(GATEWAY_TRACKER_SCRIPT_ROUTE)
    ? `${basePath}/${encoded}`
    : `${basePath}${GATEWAY_TRACKER_SCRIPT_ROUTE}/${encoded}`;

  return parsed.toString();
}

/**
 * Deterministic verification state resolver.
 * Note: LOADED_NO_DATA requires an explicit scriptLoadedAt signal from Gateway/tracker.
 */
export function resolveTrackingVerificationState(input: {
  behaviorLastSeenAt: Date | null;
  hasBehaviorData: boolean;
  scriptLoadedAt?: Date | null;
}): TrackingVerificationState {
  if (input.behaviorLastSeenAt !== null || input.hasBehaviorData) {
    return "RECEIVING_DATA";
  }
  if (input.scriptLoadedAt !== undefined && input.scriptLoadedAt !== null) {
    return "LOADED_NO_DATA";
  }
  return "NOT_LOADED";
}

interface RawPageRow {
  path: string;
  pageViews: bigint | number;
  totalDwellMs: bigint | number;
  maxDwellMs: number;
  entryCount: bigint | number;
  exitCount: bigint | number;
  totalScrollDepth: number;
  scrollSampleCount: bigint | number;
  longPauseCount: bigint | number;
}

function toPageMetric(row: {
  path: string;
  pageViews: number;
  totalDwellMs: number;
  maxDwellMs: number;
  entryCount: number;
  exitCount: number;
  totalScrollDepth: number;
  scrollSampleCount: number;
  longPauseCount: number;
}): BehaviorPageMetric {
  return {
    path: row.path,
    pageViews: row.pageViews,
    totalDwellMs: row.totalDwellMs,
    avgDwellMs:
      row.pageViews > 0 ? Math.round(row.totalDwellMs / row.pageViews) : 0,
    maxDwellMs: row.maxDwellMs,
    entryCount: row.entryCount,
    exitCount: row.exitCount,
    exitRatePercent:
      row.pageViews > 0 ? round2((row.exitCount / row.pageViews) * 100) : 0,
    avgScrollDepth:
      row.scrollSampleCount > 0
        ? round2(row.totalScrollDepth / row.scrollSampleCount)
        : 0,
    scrollSampleCount: row.scrollSampleCount,
    longPauseCount: row.longPauseCount,
  };
}

// ==================================================================
// Service
// ==================================================================

export class BehaviorService {
  constructor(private readonly fastify: FastifyInstance) {}

  // ----------------------------------------------------------------
  // Ownership & Range Helpers
  // ----------------------------------------------------------------

  private async findOwnedServer(organizationId: string, serverId: string) {
    const server = await this.fastify.prisma.server.findFirst({
      where: { id: serverId, organizationId },
      select: {
        id: true,
        domain: true,
        trackingId: true,
        setupMode: true,
        behaviorLastSeenAt: true,
        organizationId: true,
      },
    });

    if (!server) {
      throw new BehaviorServiceError(
        "Server not found",
        404,
        "SERVER_NOT_FOUND",
      );
    }

    return server;
  }

  private resolveQueryRange(query: BehaviorAnalyticsQuery) {
    const startParsed = query.startDate
      ? parseQueryDay(query.startDate)
      : undefined;
    const endParsed = query.endDate ? parseQueryDay(query.endDate) : undefined;

    if (query.startDate && !startParsed) {
      throw new BehaviorServiceError(
        "Invalid startDate",
        400,
        "INVALID_DATE_RANGE",
      );
    }
    if (query.endDate && !endParsed) {
      throw new BehaviorServiceError(
        "Invalid endDate",
        400,
        "INVALID_DATE_RANGE",
      );
    }

    const range = resolveBehaviorDateRange(
      startParsed ?? undefined,
      endParsed ?? undefined,
    );

    if (range.startDay.getTime() > range.endDay.getTime()) {
      throw new BehaviorServiceError(
        "startDate cannot be after endDate",
        400,
        "INVALID_DATE_RANGE",
      );
    }

    if (range.days - 1 > BEHAVIOR_MAX_DATE_RANGE_DAYS) {
      throw new BehaviorServiceError(
        `Date range cannot exceed ${BEHAVIOR_MAX_DATE_RANGE_DAYS} days`,
        400,
        "DATE_RANGE_TOO_LARGE",
      );
    }

    return {
      startDay: range.startDay,
      endDay: range.endDay,
      days: range.days,
      startDateStr: toUtcDayString(range.startDay),
      endDateStr: toUtcDayString(range.endDay),
    };
  }

  // ----------------------------------------------------------------
  // 1) Ingestion & Atomic Aggregation
  // ----------------------------------------------------------------

  async ingestBatch(
    input: BehaviorIngestBatchInput,
  ): Promise<BehaviorIngestResult> {
    const prisma = this.fastify.prisma;
    const dayDate = parseCalendarDay(input.day);

    if (!dayDate) {
      throw new BehaviorServiceError(
        "Invalid calendar day",
        400,
        "INVALID_DAY",
      );
    }

    const server = await prisma.server.findUnique({
      where: { trackingId: input.trackingId },
      select: {
        id: true,
        organizationId: true,
        behaviorLastSeenAt: true,
        organization: {
          select: {
            isActive: true,
            policy: {
              select: {
                enableBehaviorTracking: true,
                behaviorExcludedPaths: true,
              },
            },
          },
        },
      },
    });

    if (!server) {
      throw new BehaviorServiceError(
        "Server not found for trackingId",
        404,
        "SERVER_NOT_FOUND",
      );
    }

    if (!server.organization.isActive) {
      throw new BehaviorServiceError(
        "Organization is inactive",
        403,
        "ORGANIZATION_INACTIVE",
      );
    }

    if (!server.organization.policy?.enableBehaviorTracking) {
      throw new BehaviorServiceError(
        "Behavior tracking is disabled by organization policy",
        403,
        "BEHAVIOR_TRACKING_DISABLED",
      );
    }

    const excludedPaths =
      server.organization.policy.behaviorExcludedPaths ?? [];
    const mergedPages = mergePages(input.pages, excludedPaths);
    const mergedTransitions = mergeTransitions(
      input.transitions,
      excludedPaths,
    );
    const mergedClicks = mergeClicks(input.clicks, excludedPaths);

    try {
      await prisma.$transaction(async (tx) => {
        // Record idempotency key first inside the transaction.
        // Concurrent/duplicate batches hit BehaviorIngestBatch_serverId_idempotencyKey_key (P2002)
        // and roll back before any counter is incremented.
        await tx.behaviorIngestBatch.create({
          data: {
            serverId: server.id,
            idempotencyKey: input.idempotencyKey,
            day: dayDate,
          },
        });

        if (input.daily) {
          const d = input.daily;
          await tx.behaviorDailyStat.upsert({
            where: {
              serverId_day: { serverId: server.id, day: dayDate },
            },
            create: {
              serverId: server.id,
              day: dayDate,
              visitCount: d.visitCount,
              pageViewCount: d.pageViewCount,
              uniqueVisitorCount: d.uniqueVisitorCount,
              totalSessionDurationMs: BigInt(d.totalSessionDurationMs),
              sessionDurationCount: d.sessionDurationCount,
              avgSessionDurationMs:
                d.sessionDurationCount > 0
                  ? Math.round(
                      d.totalSessionDurationMs / d.sessionDurationCount,
                    )
                  : 0,
              bounceCount: d.bounceCount,
              returningVisitCount: d.returningVisitCount,
            },
            update: {
              visitCount: { increment: d.visitCount },
              pageViewCount: { increment: d.pageViewCount },
              uniqueVisitorCount: { increment: d.uniqueVisitorCount },
              totalSessionDurationMs: {
                increment: BigInt(d.totalSessionDurationMs),
              },
              sessionDurationCount: { increment: d.sessionDurationCount },
              bounceCount: { increment: d.bounceCount },
              returningVisitCount: { increment: d.returningVisitCount },
            },
          });
        }

        for (const page of mergedPages) {
          await tx.behaviorPageStat.upsert({
            where: {
              serverId_day_path: {
                serverId: server.id,
                day: dayDate,
                path: page.path,
              },
            },
            create: {
              serverId: server.id,
              day: dayDate,
              path: page.path,
              pageViews: page.pageViews,
              totalDwellMs: BigInt(page.totalDwellMs),
              maxDwellMs: page.maxDwellMs,
              entryCount: page.entryCount,
              exitCount: page.exitCount,
              totalScrollDepth: page.totalScrollDepth,
              scrollSampleCount: page.scrollSampleCount,
              avgScrollDepth:
                page.scrollSampleCount > 0
                  ? round2(page.totalScrollDepth / page.scrollSampleCount)
                  : 0,
              longPauseCount: page.longPauseCount,
            },
            update: {
              pageViews: { increment: page.pageViews },
              totalDwellMs: { increment: BigInt(page.totalDwellMs) },
              entryCount: { increment: page.entryCount },
              exitCount: { increment: page.exitCount },
              totalScrollDepth: { increment: page.totalScrollDepth },
              scrollSampleCount: { increment: page.scrollSampleCount },
              longPauseCount: { increment: page.longPauseCount },
            },
          });

          if (page.maxDwellMs > 0) {
            await tx.behaviorPageStat.updateMany({
              where: {
                serverId: server.id,
                day: dayDate,
                path: page.path,
                maxDwellMs: { lt: page.maxDwellMs },
              },
              data: { maxDwellMs: page.maxDwellMs },
            });
          }
        }

        for (const tr of mergedTransitions) {
          await tx.behaviorTransitionStat.upsert({
            where: {
              serverId_day_sourcePath_destinationPath: {
                serverId: server.id,
                day: dayDate,
                sourcePath: tr.sourcePath,
                destinationPath: tr.destinationPath,
              },
            },
            create: {
              serverId: server.id,
              day: dayDate,
              sourcePath: tr.sourcePath,
              destinationPath: tr.destinationPath,
              transitionCount: tr.transitionCount,
            },
            update: {
              transitionCount: { increment: tr.transitionCount },
            },
          });
        }

        for (const cl of mergedClicks) {
          await tx.behaviorClickStat.upsert({
            where: {
              serverId_day_path_elementLabel: {
                serverId: server.id,
                day: dayDate,
                path: cl.path,
                elementLabel: cl.elementLabel,
              },
            },
            create: {
              serverId: server.id,
              day: dayDate,
              path: cl.path,
              elementLabel: cl.elementLabel,
              clickCount: cl.clickCount,
              rageClickCount: cl.rageClickCount,
            },
            update: {
              clickCount: { increment: cl.clickCount },
              rageClickCount: { increment: cl.rageClickCount },
            },
          });
        }
      });
    } catch (error) {
      if (isIdempotencyViolation(error)) {
        return {
          accepted: true,
          duplicate: true,
          serverId: server.id,
          day: input.day,
          lastSeenUpdated: false,
        };
      }
      throw error;
    }

    // Independent throttled update of behaviorLastSeenAt (min 1 minute interval).
    // Runs after the metric transaction commits so a failure here never triggers
    // metric double-counting.
    const now = new Date();
    const threshold = new Date(now.getTime() - BEHAVIOR_LAST_SEEN_THROTTLE_MS);
    let lastSeenUpdated = false;

    if (!server.behaviorLastSeenAt || server.behaviorLastSeenAt < threshold) {
      try {
        const res = await prisma.server.updateMany({
          where: {
            id: server.id,
            OR: [
              { behaviorLastSeenAt: null },
              { behaviorLastSeenAt: { lt: threshold } },
            ],
          },
          data: { behaviorLastSeenAt: now },
        });
        lastSeenUpdated = res.count > 0;
      } catch (err) {
        this.fastify.log.warn(
          { err, serverId: server.id },
          "Failed to update behaviorLastSeenAt after behavior batch commit",
        );
      }
    }

    return {
      accepted: true,
      duplicate: false,
      serverId: server.id,
      day: input.day,
      lastSeenUpdated,
    };
  }

  // ----------------------------------------------------------------
  // 2) Dashboard Analytics Queries
  // ----------------------------------------------------------------

  private async querySummary(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
  ): Promise<BehaviorSummaryResult> {
    const agg = await this.fastify.prisma.behaviorDailyStat.aggregate({
      where: {
        serverId,
        day: { gte: range.startDay, lte: range.endDay },
      },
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

    const visitCount = Number(agg._sum.visitCount ?? 0);
    const pageViewCount = Number(agg._sum.pageViewCount ?? 0);
    const sumOfDailyUniqueVisitors = Number(agg._sum.uniqueVisitorCount ?? 0);
    const totalSessionDurationMs = Number(agg._sum.totalSessionDurationMs ?? 0);
    const sessionDurationCount = Number(agg._sum.sessionDurationCount ?? 0);
    const bounceCount = Number(agg._sum.bounceCount ?? 0);
    const returningVisitCount = Number(agg._sum.returningVisitCount ?? 0);

    return {
      period: {
        startDate: range.startDateStr,
        endDate: range.endDateStr,
        days: range.days,
      },
      visitCount,
      pageViewCount,
      sumOfDailyUniqueVisitors,
      totalSessionDurationMs,
      sessionDurationCount,
      avgSessionDurationMs:
        sessionDurationCount > 0
          ? Math.round(totalSessionDurationMs / sessionDurationCount)
          : 0,
      bounceCount,
      bounceRatePercent:
        visitCount > 0 ? round2((bounceCount / visitCount) * 100) : 0,
      returningVisitCount,
      returningVisitPercent:
        visitCount > 0 ? round2((returningVisitCount / visitCount) * 100) : 0,
      returningVisitorPercent: null,
      returningVisitorPercentSupported: false,
    };
  }

  private async queryPageMetricsRaw(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    opts: {
      pathFilter?: string;
      orderExprSql: Prisma.Sql;
      havingSql?: Prisma.Sql;
      limit: number;
    },
  ): Promise<BehaviorPageMetric[]> {
    const pathCondition = opts.pathFilter
      ? Prisma.sql`AND "path" ILIKE ${`%${opts.pathFilter}%`}`
      : Prisma.empty;
    const havingClause = opts.havingSql ?? Prisma.empty;

    const rows = await this.fastify.prisma.$queryRaw<RawPageRow[]>`
      SELECT
        "path",
        COALESCE(SUM("pageViews"), 0) AS "pageViews",
        COALESCE(SUM("totalDwellMs"), 0) AS "totalDwellMs",
        COALESCE(MAX("maxDwellMs"), 0) AS "maxDwellMs",
        COALESCE(SUM("entryCount"), 0) AS "entryCount",
        COALESCE(SUM("exitCount"), 0) AS "exitCount",
        COALESCE(SUM("totalScrollDepth"), 0) AS "totalScrollDepth",
        COALESCE(SUM("scrollSampleCount"), 0) AS "scrollSampleCount",
        COALESCE(SUM("longPauseCount"), 0) AS "longPauseCount"
      FROM "BehaviorPageStat"
      WHERE "serverId" = ${serverId}
        AND "day" >= ${range.startDay}::date
        AND "day" <= ${range.endDay}::date
        ${pathCondition}
      GROUP BY "path"
      ${havingClause}
      ORDER BY ${opts.orderExprSql}
      LIMIT ${opts.limit}
    `;

    return rows.map((r) =>
      toPageMetric({
        path: r.path,
        pageViews: Number(r.pageViews),
        totalDwellMs: Number(r.totalDwellMs),
        maxDwellMs: Number(r.maxDwellMs),
        entryCount: Number(r.entryCount),
        exitCount: Number(r.exitCount),
        totalScrollDepth: Number(r.totalScrollDepth),
        scrollSampleCount: Number(r.scrollSampleCount),
        longPauseCount: Number(r.longPauseCount),
      }),
    );
  }

  private async queryPopularPages(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorPageMetric[]> {
    const dir = query.sortOrder === "asc" ? "asc" : "desc";
    const dirSql = dir === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;

    if (query.sortBy === "avgDwellMs") {
      return this.queryPageMetricsRaw(serverId, range, {
        pathFilter: query.path,
        orderExprSql: Prisma.sql`(SUM("totalDwellMs")::double precision / NULLIF(SUM("pageViews"), 0)) ${dirSql} NULLS LAST, SUM("pageViews") DESC`,
        limit: query.limit,
      });
    }

    if (query.sortBy === "exitRate") {
      return this.queryPageMetricsRaw(serverId, range, {
        pathFilter: query.path,
        orderExprSql: Prisma.sql`(SUM("exitCount")::double precision / NULLIF(SUM("pageViews"), 0)) ${dirSql} NULLS LAST, SUM("exitCount") DESC`,
        limit: query.limit,
      });
    }

    if (query.sortBy === "avgScrollDepth") {
      return this.queryPageMetricsRaw(serverId, range, {
        pathFilter: query.path,
        orderExprSql: Prisma.sql`(SUM("totalScrollDepth")::double precision / NULLIF(SUM("scrollSampleCount"), 0)) ${dirSql} NULLS LAST, SUM("pageViews") DESC`,
        limit: query.limit,
      });
    }

    const where: Prisma.BehaviorPageStatWhereInput = {
      serverId,
      day: { gte: range.startDay, lte: range.endDay },
      ...(query.path && {
        path: { contains: query.path, mode: "insensitive" },
      }),
    };

    const orderBy =
      query.sortBy === "maxDwellMs"
        ? ({ _max: { maxDwellMs: dir } } as const)
        : query.sortBy === "exitCount"
          ? ({ _sum: { exitCount: dir } } as const)
          : query.sortBy === "longPauseCount"
            ? ({ _sum: { longPauseCount: dir } } as const)
            : ({ _sum: { pageViews: dir } } as const);

    const grouped = await this.fastify.prisma.behaviorPageStat.groupBy({
      by: ["path"],
      where,
      _sum: {
        pageViews: true,
        totalDwellMs: true,
        entryCount: true,
        exitCount: true,
        totalScrollDepth: true,
        scrollSampleCount: true,
        longPauseCount: true,
      },
      _max: {
        maxDwellMs: true,
      },
      orderBy,
      take: query.limit,
    });

    return grouped.map((row) =>
      toPageMetric({
        path: row.path,
        pageViews: Number(row._sum.pageViews ?? 0),
        totalDwellMs: Number(row._sum.totalDwellMs ?? 0),
        maxDwellMs: Number(row._max.maxDwellMs ?? 0),
        entryCount: Number(row._sum.entryCount ?? 0),
        exitCount: Number(row._sum.exitCount ?? 0),
        totalScrollDepth: Number(row._sum.totalScrollDepth ?? 0),
        scrollSampleCount: Number(row._sum.scrollSampleCount ?? 0),
        longPauseCount: Number(row._sum.longPauseCount ?? 0),
      }),
    );
  }

  private async queryLongestDwellPages(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorPageMetric[]> {
    const dirSql =
      query.sortOrder === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    return this.queryPageMetricsRaw(serverId, range, {
      pathFilter: query.path,
      havingSql: Prisma.sql`HAVING SUM("pageViews") > 0`,
      orderExprSql: Prisma.sql`(SUM("totalDwellMs")::double precision / NULLIF(SUM("pageViews"), 0)) ${dirSql} NULLS LAST, SUM("pageViews") DESC`,
      limit: query.limit,
    });
  }

  private async queryExitPages(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorExitPageMetric[]> {
    const dir = query.sortOrder === "asc" ? "asc" : "desc";

    if (query.sortBy === "exitRate") {
      const dirSql = dir === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
      const rows = await this.queryPageMetricsRaw(serverId, range, {
        pathFilter: query.path,
        havingSql: Prisma.sql`HAVING SUM("exitCount") > 0`,
        orderExprSql: Prisma.sql`(SUM("exitCount")::double precision / NULLIF(SUM("pageViews"), 0)) ${dirSql} NULLS LAST, SUM("exitCount") DESC`,
        limit: query.limit,
      });
      return rows.map((r) => ({
        path: r.path,
        exitCount: r.exitCount,
        pageViews: r.pageViews,
        exitRatePercent: r.exitRatePercent,
      }));
    }

    const grouped = await this.fastify.prisma.behaviorPageStat.groupBy({
      by: ["path"],
      where: {
        serverId,
        day: { gte: range.startDay, lte: range.endDay },
        exitCount: { gt: 0 },
        ...(query.path && {
          path: { contains: query.path, mode: "insensitive" },
        }),
      },
      _sum: {
        exitCount: true,
        pageViews: true,
      },
      orderBy: { _sum: { exitCount: dir } },
      take: query.limit,
    });

    return grouped.map((row) => {
      const exitCount = Number(row._sum.exitCount ?? 0);
      const pageViews = Number(row._sum.pageViews ?? 0);
      return {
        path: row.path,
        exitCount,
        pageViews,
        exitRatePercent:
          pageViews > 0 ? round2((exitCount / pageViews) * 100) : 0,
      };
    });
  }

  private async queryNavigationPaths(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorTransitionMetric[]> {
    const dir = query.sortOrder === "asc" ? "asc" : "desc";
    const grouped = await this.fastify.prisma.behaviorTransitionStat.groupBy({
      by: ["sourcePath", "destinationPath"],
      where: {
        serverId,
        day: { gte: range.startDay, lte: range.endDay },
        ...(query.path && {
          OR: [
            { sourcePath: { contains: query.path, mode: "insensitive" } },
            { destinationPath: { contains: query.path, mode: "insensitive" } },
          ],
        }),
      },
      _sum: { transitionCount: true },
      orderBy: { _sum: { transitionCount: dir } },
      take: query.limit,
    });

    return grouped.map((row) => ({
      sourcePath: row.sourcePath,
      destinationPath: row.destinationPath,
      transitionCount: Number(row._sum.transitionCount ?? 0),
    }));
  }

  private async queryTopClickedElements(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorClickMetric[]> {
    const dir = query.sortOrder === "asc" ? "asc" : "desc";
    const orderBy =
      query.sortBy === "rageClickCount"
        ? ({ _sum: { rageClickCount: dir } } as const)
        : ({ _sum: { clickCount: dir } } as const);

    const grouped = await this.fastify.prisma.behaviorClickStat.groupBy({
      by: ["path", "elementLabel"],
      where: {
        serverId,
        day: { gte: range.startDay, lte: range.endDay },
        ...(query.path && {
          path: { contains: query.path, mode: "insensitive" },
        }),
      },
      _sum: {
        clickCount: true,
        rageClickCount: true,
      },
      orderBy,
      take: query.limit,
    });

    return grouped.map((row) => ({
      path: row.path,
      elementLabel: row.elementLabel,
      clickCount: Number(row._sum.clickCount ?? 0),
      rageClickCount: Number(row._sum.rageClickCount ?? 0),
    }));
  }

  private async queryDailyTrend(
    serverId: string,
    range: ReturnType<BehaviorService["resolveQueryRange"]>,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorDailyTrendPoint[]> {
    const dayOrder = query.sortBy === "day" ? query.sortOrder : "asc";
    const rows = await this.fastify.prisma.behaviorDailyStat.findMany({
      where: {
        serverId,
        day: { gte: range.startDay, lte: range.endDay },
      },
      orderBy: { day: dayOrder },
      take: BEHAVIOR_MAX_DATE_RANGE_DAYS + 1,
    });

    return rows.map((row) => {
      const visitCount = row.visitCount;
      const totalDurationMs = Number(row.totalSessionDurationMs);
      const durationCount = row.sessionDurationCount;
      return {
        day: toUtcDayString(row.day),
        visitCount,
        pageViewCount: row.pageViewCount,
        uniqueVisitorCount: row.uniqueVisitorCount,
        avgSessionDurationMs:
          durationCount > 0 ? Math.round(totalDurationMs / durationCount) : 0,
        bounceCount: row.bounceCount,
        bounceRatePercent:
          visitCount > 0 ? round2((row.bounceCount / visitCount) * 100) : 0,
        returningVisitCount: row.returningVisitCount,
        returningVisitPercent:
          visitCount > 0
            ? round2((row.returningVisitCount / visitCount) * 100)
            : 0,
      };
    });
  }

  async getSummary(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorSummaryResult> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.querySummary(serverId, range);
  }

  async getPopularPages(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorPageMetric[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryPopularPages(serverId, range, query);
  }

  async getLongestDwellPages(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorPageMetric[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryLongestDwellPages(serverId, range, query);
  }

  async getExitPages(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorExitPageMetric[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryExitPages(serverId, range, query);
  }

  async getNavigationPaths(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorTransitionMetric[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryNavigationPaths(serverId, range, query);
  }

  async getTopClickedElements(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorClickMetric[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryTopClickedElements(serverId, range, query);
  }

  async getDailyTrend(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorDailyTrendPoint[]> {
    await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);
    return this.queryDailyTrend(serverId, range, query);
  }

  async getDashboardAnalytics(
    organizationId: string,
    serverId: string,
    query: BehaviorAnalyticsQuery,
  ): Promise<BehaviorDashboardResult> {
    const server = await this.findOwnedServer(organizationId, serverId);
    const range = this.resolveQueryRange(query);

    const [
      summary,
      popularPages,
      longestDwellPages,
      exitPages,
      navigationPaths,
      topClickedElements,
      dailyTrend,
    ] = await Promise.all([
      this.querySummary(serverId, range),
      this.queryPopularPages(serverId, range, query),
      this.queryLongestDwellPages(serverId, range, query),
      this.queryExitPages(serverId, range, query),
      this.queryNavigationPaths(serverId, range, query),
      this.queryTopClickedElements(serverId, range, query),
      this.queryDailyTrend(serverId, range, query),
    ]);

    return {
      server: { id: server.id, domain: server.domain },
      period: {
        startDate: range.startDateStr,
        endDate: range.endDateStr,
        days: range.days,
      },
      summary,
      popularPages,
      longestDwellPages,
      exitPages,
      navigationPaths,
      topClickedElements,
      dailyTrend,
    };
  }

  // ----------------------------------------------------------------
  // 3) Tracking Snippet Generation
  // ----------------------------------------------------------------

  async getTrackingSnippet(
    organizationId: string,
    serverId: string,
    options?: { scriptUrl?: string },
  ): Promise<BehaviorSnippetResult> {
    const server = await this.fastify.prisma.server.findFirst({
      where: { id: serverId, organizationId },
      select: {
        id: true,
        domain: true,
        trackingId: true,
        setupMode: true,
        organization: {
          select: {
            policy: {
              select: {
                enableBehaviorTracking: true,
                behaviorSampleRate: true,
                behaviorExcludedPaths: true,
                behaviorCollectMouse: true,
                behaviorRequireConsent: true,
                behaviorUseBeacon: true,
              },
            },
          },
        },
      },
    });

    if (!server) {
      throw new BehaviorServiceError(
        "Server not found",
        404,
        "SERVER_NOT_FOUND",
      );
    }

    const scriptUrl = buildTrackerScriptUrl(
      options?.scriptUrl ?? process.env.BEHAVIOR_TRACKER_SCRIPT_URL,
      server.trackingId,
    );

    const policy = server.organization.policy;
    const config = {
      trackingId: server.trackingId,
      domain: server.domain,
      sampleRate: policy?.behaviorSampleRate ?? 1,
      excludedPaths: policy?.behaviorExcludedPaths ?? [],
      collectMouse: policy?.behaviorCollectMouse ?? false,
      requireConsent: policy?.behaviorRequireConsent ?? false,
      useBeacon: policy?.behaviorUseBeacon ?? true,
    };

    const safeConfigJson = escapeJsonForInlineScript(config);
    const snippet = [
      `<script>`,
      `window.__FALVEX_BEHAVIOR_CONFIG__ = ${safeConfigJson};`,
      `</script>`,
      `<script defer src="${escapeHtmlAttr(scriptUrl)}" data-tracking-id="${escapeHtmlAttr(server.trackingId)}" data-domain="${escapeHtmlAttr(server.domain)}"></script>`,
    ].join("\n");

    const instructions =
      server.setupMode === "GUARD"
        ? [
            "Paste the script snippet before the closing </head> tag of your application served through the FALVEX Guard tunnel.",
            "Ensure your Agent tunnel is connected and DNS is routed through the FALVEX Gateway so behavior batches can be forwarded.",
            "Enable Behavior Tracking in your organization Policy if it is currently disabled.",
          ]
        : [
            "Paste the script snippet before the closing </head> tag of your origin website.",
            "Ensure DNS ownership and Gateway routing verification are completed so traffic flows through the FALVEX Gateway.",
            "Enable Behavior Tracking in your organization Policy if it is currently disabled.",
          ];

    return {
      serverId: server.id,
      domain: server.domain,
      trackingId: server.trackingId,
      setupMode: server.setupMode,
      enabled: policy?.enableBehaviorTracking ?? false,
      scriptUrl,
      snippet,
      config,
      instructions,
    };
  }

  // ----------------------------------------------------------------
  // 4) Tracking Verification State & Tracking ID Rotation
  // ----------------------------------------------------------------

  async getVerificationStatus(
    organizationId: string,
    serverId: string,
  ): Promise<BehaviorVerificationStatusResult> {
    const server = await this.findOwnedServer(organizationId, serverId);

    const anyStat = await this.fastify.prisma.behaviorDailyStat.findFirst({
      where: { serverId: server.id },
      select: { id: true },
    });

    const hasBehaviorData =
      server.behaviorLastSeenAt !== null || anyStat !== null;

    const state = resolveTrackingVerificationState({
      behaviorLastSeenAt: server.behaviorLastSeenAt,
      hasBehaviorData,
      // No script-load signal or field exists in schema.prisma or Gateway yet.
      scriptLoadedAt: null,
    });

    return {
      serverId: server.id,
      domain: server.domain,
      trackingId: server.trackingId,
      state,
      behaviorLastSeenAt: server.behaviorLastSeenAt
        ? server.behaviorLastSeenAt.toISOString()
        : null,
      hasBehaviorData,
      scriptLoadSignalSupported: false,
      missingSignal:
        "No script-loaded confirmation field or Gateway ping endpoint exists yet; LOADED_NO_DATA cannot be distinguished from NOT_LOADED without adding a script-load signal.",
    };
  }

  async rotateTrackingId(
    organizationId: string,
    serverId: string,
  ): Promise<RotateTrackingIdResult> {
    await this.findOwnedServer(organizationId, serverId);

    for (let attempt = 1; attempt <= MAX_TRACKING_ID_ATTEMPTS; attempt++) {
      const nextTrackingId = generateTrackingId();
      try {
        const updated = await this.fastify.prisma.server.update({
          where: { id: serverId },
          data: { trackingId: nextTrackingId },
          select: {
            id: true,
            domain: true,
            trackingId: true,
            updatedAt: true,
          },
        });

        return {
          serverId: updated.id,
          domain: updated.domain,
          trackingId: updated.trackingId,
          rotatedAt: updated.updatedAt.toISOString(),
        };
      } catch (error) {
        if (isTrackingIdUniqueViolation(error)) {
          if (attempt < MAX_TRACKING_ID_ATTEMPTS) {
            continue;
          }
          throw new BehaviorServiceError(
            "Unable to rotate trackingId due to uniqueness collision",
            500,
            "TRACKING_ID_ROTATION_FAILED",
          );
        }
        if (isPrismaError(error, "P2025")) {
          throw new BehaviorServiceError(
            "Server not found",
            404,
            "SERVER_NOT_FOUND",
          );
        }
        throw error;
      }
    }

    throw new BehaviorServiceError(
      "Unable to rotate trackingId due to uniqueness collision",
      500,
      "TRACKING_ID_ROTATION_FAILED",
    );
  }
}
