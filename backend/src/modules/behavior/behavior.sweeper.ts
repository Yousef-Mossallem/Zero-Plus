// backend/src/modules/behavior/behavior.sweeper.ts
// ==================================================================
// Zero Plus - Behavior Data Retention Sweeper
// ------------------------------------------------------------------
// Periodically removes expired Behavior analytics and idempotency
// records per organization according to Policy.behaviorRetentionDays
// (schema default: 30 days, valid range: 1..365).
//
// Cutoff semantics (UTC):
//   - BehaviorDailyStat / BehaviorPageStat / BehaviorTransitionStat /
//     BehaviorClickStat use calendar `day` (@db.Date, UTC midnight):
//       cutoffDay = todayUtcMidnight - retentionDays * 86_400_000
//       deletes records with `day < cutoffDay` (records on cutoffDay
//       and newer are preserved).
//   - BehaviorIngestBatch uses rolling `createdAt` (DateTime):
//       cutoffCreatedAt = now - retentionDays * 86_400_000
//       deletes records with `createdAt < cutoffCreatedAt` so recent
//       Gateway retries remain protected by idempotency.
//
// Safety:
//   - Bounded batch deletion (BEHAVIOR_SWEEP_BATCH_SIZE = 500).
//   - Strictly scoped to each organization's server IDs.
//   - One organization's error is logged and does not abort others.
//   - Prevents overlapping runs and duplicate local timers.
// ==================================================================

import type { FastifyInstance } from "fastify";

import { POLICY_DEFAULTS } from "../policies/policies.schema.js";

const MS_PER_DAY = 86_400_000;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 365;

export const BEHAVIOR_SWEEP_BATCH_SIZE = 500;
export const BEHAVIOR_SWEEP_INTERVAL_MS = MS_PER_DAY;

export interface BehaviorSweepOrgResult {
  organizationId: string;
  retentionDays: number;
  deleted: {
    dailyStats: number;
    pageStats: number;
    transitionStats: number;
    clickStats: number;
    ingestBatches: number;
  };
}

export interface BehaviorSweepResult {
  organizationsProcessed: number;
  organizationsSkipped: number;
  organizationsFailed: number;
  totalDeleted: number;
  results: BehaviorSweepOrgResult[];
}

export function computeUtcBehaviorCutoffs(
  retentionDays: number,
  now: Date = new Date(),
): { cutoffDay: Date; cutoffCreatedAt: Date } {
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return {
    cutoffDay: new Date(todayUtcMs - retentionDays * MS_PER_DAY),
    cutoffCreatedAt: new Date(now.getTime() - retentionDays * MS_PER_DAY),
  };
}

function isValidRetentionDays(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_RETENTION_DAYS &&
    value <= MAX_RETENTION_DAYS
  );
}

async function deleteInBatches(
  batchSize: number,
  fetchIds: (take: number) => Promise<Array<{ id: string }>>,
  deleteIds: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let totalDeleted = 0;

  while (true) {
    const rows = await fetchIds(batchSize);
    if (rows.length === 0) break;

    const ids = rows.map((r) => r.id);
    const res = await deleteIds(ids);
    totalDeleted += res.count;

    if (rows.length < batchSize) break;
  }

  return totalDeleted;
}

/**
 * Runs one retention sweep across all organizations.
 */
export async function sweepExpiredBehaviorData(
  fastify: FastifyInstance,
  options?: { now?: Date; batchSize?: number },
): Promise<BehaviorSweepResult> {
  const now = options?.now ?? new Date();
  const batchSize = options?.batchSize ?? BEHAVIOR_SWEEP_BATCH_SIZE;
  const prisma = fastify.prisma;

  const organizations = await prisma.organization.findMany({
    select: {
      id: true,
      policy: {
        select: {
          behaviorRetentionDays: true,
        },
      },
    },
  });

  let organizationsProcessed = 0;
  let organizationsSkipped = 0;
  let organizationsFailed = 0;
  let totalDeleted = 0;
  const results: BehaviorSweepOrgResult[] = [];

  for (const org of organizations) {
    const rawRetentionDays =
      org.policy?.behaviorRetentionDays ??
      POLICY_DEFAULTS.behaviorRetentionDays;

    if (!isValidRetentionDays(rawRetentionDays)) {
      organizationsSkipped++;
      fastify.log.warn(
        {
          organizationId: org.id,
          behaviorRetentionDays: rawRetentionDays,
        },
        "Skipping behavior retention sweep due to invalid retention configuration",
      );
      continue;
    }

    try {
      const servers = await prisma.server.findMany({
        where: { organizationId: org.id },
        select: { id: true },
      });

      if (servers.length === 0) {
        organizationsProcessed++;
        continue;
      }

      const serverIds = servers.map((s) => s.id);
      const { cutoffDay, cutoffCreatedAt } = computeUtcBehaviorCutoffs(
        rawRetentionDays,
        now,
      );

      const dailyStats = await deleteInBatches(
        batchSize,
        (take) =>
          prisma.behaviorDailyStat.findMany({
            where: { serverId: { in: serverIds }, day: { lt: cutoffDay } },
            select: { id: true },
            orderBy: { id: "asc" },
            take,
          }),
        (ids) =>
          prisma.behaviorDailyStat.deleteMany({
            where: { id: { in: ids }, serverId: { in: serverIds } },
          }),
      );

      const pageStats = await deleteInBatches(
        batchSize,
        (take) =>
          prisma.behaviorPageStat.findMany({
            where: { serverId: { in: serverIds }, day: { lt: cutoffDay } },
            select: { id: true },
            orderBy: { id: "asc" },
            take,
          }),
        (ids) =>
          prisma.behaviorPageStat.deleteMany({
            where: { id: { in: ids }, serverId: { in: serverIds } },
          }),
      );

      const transitionStats = await deleteInBatches(
        batchSize,
        (take) =>
          prisma.behaviorTransitionStat.findMany({
            where: { serverId: { in: serverIds }, day: { lt: cutoffDay } },
            select: { id: true },
            orderBy: { id: "asc" },
            take,
          }),
        (ids) =>
          prisma.behaviorTransitionStat.deleteMany({
            where: { id: { in: ids }, serverId: { in: serverIds } },
          }),
      );

      const clickStats = await deleteInBatches(
        batchSize,
        (take) =>
          prisma.behaviorClickStat.findMany({
            where: { serverId: { in: serverIds }, day: { lt: cutoffDay } },
            select: { id: true },
            orderBy: { id: "asc" },
            take,
          }),
        (ids) =>
          prisma.behaviorClickStat.deleteMany({
            where: { id: { in: ids }, serverId: { in: serverIds } },
          }),
      );

      const ingestBatches = await deleteInBatches(
        batchSize,
        (take) =>
          prisma.behaviorIngestBatch.findMany({
            where: {
              serverId: { in: serverIds },
              createdAt: { lt: cutoffCreatedAt },
            },
            select: { id: true },
            orderBy: { id: "asc" },
            take,
          }),
        (ids) =>
          prisma.behaviorIngestBatch.deleteMany({
            where: { id: { in: ids }, serverId: { in: serverIds } },
          }),
      );

      const orgDeleted =
        dailyStats + pageStats + transitionStats + clickStats + ingestBatches;
      totalDeleted += orgDeleted;
      organizationsProcessed++;

      results.push({
        organizationId: org.id,
        retentionDays: rawRetentionDays,
        deleted: {
          dailyStats,
          pageStats,
          transitionStats,
          clickStats,
          ingestBatches,
        },
      });
    } catch (err) {
      organizationsFailed++;
      fastify.log.error(
        { err, organizationId: org.id },
        "Behavior retention sweep failed for organization",
      );
    }
  }

  return {
    organizationsProcessed,
    organizationsSkipped,
    organizationsFailed,
    totalDeleted,
    results,
  };
}

const activeSweepers = new WeakMap<FastifyInstance, () => void>();

/**
 * Starts the daily Behavior retention sweeper for a Fastify instance.
 * Calling more than once on the same instance returns the existing stop handle
 * without creating duplicate timers.
 */
export function startBehaviorSweeper(
  fastify: FastifyInstance,
  options?: { intervalMs?: number },
): () => void {
  const existingStop = activeSweepers.get(fastify);
  if (existingStop) return existingStop;

  const intervalMs = options?.intervalMs ?? BEHAVIOR_SWEEP_INTERVAL_MS;
  if (intervalMs <= 0) return () => undefined;

  let running = false;
  let stopped = false;

  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    sweepExpiredBehaviorData(fastify)
      .catch((err: unknown) => {
        fastify.log.error({ err }, "Behavior retention sweeper crashed");
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    activeSweepers.delete(fastify);
  };

  activeSweepers.set(fastify, stop);
  return stop;
}

export default {
  BEHAVIOR_SWEEP_BATCH_SIZE,
  BEHAVIOR_SWEEP_INTERVAL_MS,
  computeUtcBehaviorCutoffs,
  sweepExpiredBehaviorData,
  startBehaviorSweeper,
};
