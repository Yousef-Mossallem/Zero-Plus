// backend/src/modules/reports/reports.weekly.ts
// ==================================================================
// Zero Plus - Automatic Weekly Security Reports
// ------------------------------------------------------------------
// Real scheduler (no external queue dependency):
//   - Default schedule: Monday 00:00 UTC for the previous complete
//     Monday 00:00:00.000Z → Sunday 23:59:59.999Z (UTC) period.
//   - Idempotent per organization + reporting period:
//       * DB unique constraint on Report(organizationId, source,
//         reportingPeriodKey) prevents duplicates across instances.
//       * READY -> skip; fresh PENDING/GENERATING -> skip; stale
//         PENDING/GENERATING or retryable FAILED -> retry same row.
//   - Restart-safe: each tick recomputes the previous complete week;
//     a crash mid-generation leaves a stale row that is retried after
//     REPORT_STALE_GENERATING_MS.
//   - Weekly reports are always customer-free (no USD debit, no manual
//     report slot), but real provider cost is recorded.
//   - Exposes `runWeeklyReportsForPeriod` for controlled/test execution
//     with a fixed period. No public HTTP endpoint is registered.
// ==================================================================

import type { FastifyInstance } from "fastify";

import {
  ReportsService,
  type WeeklyReportRunResult,
} from "./reports.service.js";

export const DEFAULT_WEEKLY_REPORT_SCHEDULER_INTERVAL_MS = 5 * 60 * 1000;
const MIN_WEEKLY_REPORT_SCHEDULER_INTERVAL_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WeeklyReportSchedulerConfig {
  enabled: boolean;
  intervalMs: number;
}

function envBool(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  return fallback;
}

function envPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

export function readWeeklyReportSchedulerConfig(
  env: NodeJS.ProcessEnv = process.env,
): WeeklyReportSchedulerConfig {
  return {
    enabled: envBool(env, "WEEKLY_REPORT_SCHEDULER_ENABLED", true),
    intervalMs: envPositiveInt(
      env,
      "WEEKLY_REPORT_SCHEDULER_INTERVAL_MS",
      DEFAULT_WEEKLY_REPORT_SCHEDULER_INTERVAL_MS,
      MIN_WEEKLY_REPORT_SCHEDULER_INTERVAL_MS,
    ),
  };
}

// ==================================================================
// Period computation (UTC)
// ==================================================================

export interface WeeklyReportPeriod {
  periodStart: Date;
  /** Inclusive end: Sunday 23:59:59.999Z */
  periodEnd: Date;
  /** Monday date (UTC): YYYY-MM-DD */
  periodKey: string;
}

/**
 * Returns the previous complete Monday–Sunday (UTC) week for `now`.
 * Example: now = Monday 2026-03-09T00:00:00Z
 *   -> periodStart = 2026-03-02T00:00:00.000Z (Mon)
 *      periodEnd   = 2026-03-08T23:59:59.999Z (Sun)
 *      periodKey   = "2026-03-02"
 */
export function computeWeeklyReportPeriod(
  now: Date = new Date(),
): WeeklyReportPeriod {
  const day = now.getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (day + 6) % 7;
  const currentMondayMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - daysSinceMonday,
    0,
    0,
    0,
    0,
  );
  const periodStart = new Date(currentMondayMs - 7 * DAY_MS);
  const periodEnd = new Date(currentMondayMs - 1);
  return {
    periodStart,
    periodEnd,
    periodKey: periodStart.toISOString().slice(0, 10),
  };
}

// ==================================================================
// Controlled execution function (tests / scheduler / live verification)
// ==================================================================

export interface RunWeeklyReportsOptions {
  fastify: FastifyInstance;
  periodStart: Date;
  periodEnd: Date;
  periodKey?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  service?: ReportsService;
  /** Optional restriction (tests / targeted verification). */
  organizationIds?: string[];
}

export interface WeeklyReportsRunSummary {
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  processed: number;
  generated: number;
  failed: number;
  skipped: number;
  results: WeeklyReportRunResult[];
}

export async function runWeeklyReportsForPeriod(
  options: RunWeeklyReportsOptions,
): Promise<WeeklyReportsRunSummary> {
  const periodKey =
    options.periodKey ?? options.periodStart.toISOString().slice(0, 10);
  const fixedNow = options.now;
  const service =
    options.service ??
    new ReportsService(options.fastify, {
      env: options.env,
      now: fixedNow ? () => fixedNow : undefined,
    });

  let organizationIds = options.organizationIds;
  if (!organizationIds) {
    const organizations = await options.fastify.prisma.organization.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    organizationIds = organizations.map((org) => org.id);
  }

  const results: WeeklyReportRunResult[] = [];
  for (const organizationId of organizationIds) {
    try {
      const result = await service.runWeeklyReportForOrganization(
        organizationId,
        {
          periodStart: options.periodStart,
          periodEnd: options.periodEnd,
          periodKey,
          now: options.now,
        },
      );
      results.push(result);
    } catch (err) {
      options.fastify.log.error(
        { err, organizationId, periodKey },
        "Weekly report generation failed for organization",
      );
      results.push({
        organizationId,
        periodKey,
        outcome: "FAILED",
        errorCode: "INTERNAL_ERROR",
      });
    }
  }

  return {
    periodKey,
    periodStart: options.periodStart.toISOString(),
    periodEnd: options.periodEnd.toISOString(),
    processed: organizationIds.length,
    generated: results.filter((r) => r.outcome === "GENERATED").length,
    failed: results.filter((r) => r.outcome === "FAILED").length,
    skipped: results.filter((r) => r.outcome === "SKIPPED").length,
    results,
  };
}

// ==================================================================
// Scheduler
// ==================================================================

export interface WeeklyReportSchedulerOptions {
  intervalMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** When true, run a tick immediately on start (default false). */
  runImmediately?: boolean;
}

export interface WeeklyReportSchedulerHandle {
  stop: () => void;
  runOnce: (now?: Date) => Promise<WeeklyReportsRunSummary | null>;
}

const activeSchedulers = new Map<
  FastifyInstance,
  WeeklyReportSchedulerHandle
>();

export function startWeeklyReportScheduler(
  fastify: FastifyInstance,
  options: WeeklyReportSchedulerOptions = {},
): WeeklyReportSchedulerHandle {
  const existing = activeSchedulers.get(fastify);
  if (existing) return existing;

  const env = options.env ?? process.env;
  const config = readWeeklyReportSchedulerConfig(env);
  const intervalMs = options.intervalMs ?? config.intervalMs;
  const nowFn = options.now ?? (() => new Date());

  let stopped = false;
  let running = false;

  const runOnce = async (
    explicitNow?: Date,
  ): Promise<WeeklyReportsRunSummary | null> => {
    if (stopped || running) return null;
    running = true;
    try {
      const now = explicitNow ?? nowFn();
      const period = computeWeeklyReportPeriod(now);
      return await runWeeklyReportsForPeriod({
        fastify,
        ...period,
        now,
        env,
      });
    } catch (err) {
      fastify.log.error({ err }, "weekly report scheduler tick failed");
      return null;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  timer.unref?.();

  const handle: WeeklyReportSchedulerHandle = {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      activeSchedulers.delete(fastify);
    },
    runOnce,
  };

  activeSchedulers.set(fastify, handle);

  if (options.runImmediately) {
    void runOnce();
  }

  return handle;
}

export function getWeeklyReportSchedulerHandle(
  fastify: FastifyInstance,
): WeeklyReportSchedulerHandle | undefined {
  return activeSchedulers.get(fastify);
}
