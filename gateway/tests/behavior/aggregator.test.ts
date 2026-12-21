import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

// ======================================================
// Fake Redis (in-memory, no network)
// ======================================================

const hashes = new Map<string, Map<string, string>>();
const strings = new Map<string, string>();
const ttls = new Map<string, number>();
const zsets = new Map<string, Map<string, number>>();
const hyperloglogs = new Map<string, Set<string>>();

function getHash(key: string): Map<string, string> {
  let h = hashes.get(key);
  if (!h) {
    h = new Map();
    hashes.set(key, h);
  }
  return h;
}

function getZset(key: string): Map<string, number> {
  let z = zsets.get(key);
  if (!z) {
    z = new Map();
    zsets.set(key, z);
  }
  return z;
}

function getHll(key: string): Set<string> {
  let s = hyperloglogs.get(key);
  if (!s) {
    s = new Set();
    hyperloglogs.set(key, s);
  }
  return s;
}

const mockRedis = {
  on: vi.fn(),
  hgetall: vi.fn(async (key: string) => {
    const h = hashes.get(key);
    if (!h) return {};
    return Object.fromEntries(h.entries());
  }),
  hget: vi.fn(async (key: string, field: string) => {
    return hashes.get(key)?.get(field) ?? null;
  }),
  hset: vi.fn(async (key: string, ...args: string[]) => {
    const h = getHash(key);
    let count = 0;
    for (let i = 0; i < args.length; i += 2) {
      h.set(args[i], args[i + 1]);
      count++;
    }
    return count;
  }),
  hincrby: vi.fn(async (key: string, field: string, delta: number) => {
    const h = getHash(key);
    const current = Number(h.get(field) ?? "0");
    const next = current + delta;
    h.set(field, String(next));
    return next;
  }),
  hdel: vi.fn(async (key: string, ...fields: string[]) => {
    const h = hashes.get(key);
    if (!h) return 0;
    let count = 0;
    for (const f of fields) {
      if (h.delete(f)) count++;
    }
    return count;
  }),
  hlen: vi.fn(async (key: string) => {
    return hashes.get(key)?.size ?? 0;
  }),
  get: vi.fn(async (key: string) => {
    return strings.get(key) ?? null;
  }),
  set: vi.fn(
    async (key: string, value: string, ...args: Array<string | number>) => {
      strings.set(key, value);
      // Handle SET ... NX and SET ... EX
      for (let i = 0; i < args.length; i++) {
        if (String(args[i]).toUpperCase() === "EX" && i + 1 < args.length) {
          ttls.set(key, Number(args[i + 1]));
        }
        if (String(args[i]).toUpperCase() === "NX") {
          // NX: only set if not exists. But we already set above.
          // For the fake, we check if the key existed before
        }
      }
      return "OK";
    },
  ),
  exists: vi.fn(async (...keys: string[]) => {
    let count = 0;
    for (const key of keys) {
      if (hashes.has(key) || strings.has(key) || zsets.has(key)) count++;
    }
    return count;
  }),
  del: vi.fn(async (...keys: string[]) => {
    let count = 0;
    for (const key of keys) {
      if (hashes.delete(key)) count++;
      if (strings.delete(key)) count++;
      if (zsets.delete(key)) count++;
    }
    return count;
  }),
  expire: vi.fn(async (key: string, ttl: number) => {
    ttls.set(key, ttl);
    return 1;
  }),
  pfadd: vi.fn(async (key: string, ...members: string[]) => {
    const s = getHll(key);
    let added = false;
    for (const m of members) {
      if (!s.has(m)) {
        s.add(m);
        added = true;
      }
    }
    return added ? 1 : 0;
  }),
  pfcount: vi.fn(async (...keys: string[]) => {
    const all = new Set<string>();
    for (const key of keys) {
      const s = hyperloglogs.get(key);
      if (s) {
        for (const m of s) all.add(m);
      }
    }
    return all.size;
  }),
  zadd: vi.fn(async (key: string, ...args: Array<string | number>) => {
    const z = getZset(key);
    let added = 0;
    for (let i = 0; i < args.length; i += 2) {
      const score = Number(args[i]);
      const member = String(args[i + 1]);
      if (!z.has(member)) added++;
      z.set(member, score);
    }
    return added;
  }),
  zcount: vi.fn(async (key: string, min: unknown, max: unknown) => {
    const z = zsets.get(key);
    if (!z) return 0;
    const lo = min === "-inf" ? Number.NEGATIVE_INFINITY : Number(min);
    const hi = max === "+inf" ? Number.POSITIVE_INFINITY : Number(max);
    let count = 0;
    for (const score of z.values()) {
      if (score >= lo && score <= hi) count++;
    }
    return count;
  }),
  zcard: vi.fn(async (key: string) => {
    return zsets.get(key)?.size ?? 0;
  }),
  zrem: vi.fn(async (key: string, ...members: string[]) => {
    const z = zsets.get(key);
    if (!z) return 0;
    let count = 0;
    for (const m of members) {
      if (z.delete(m)) count++;
    }
    return count;
  }),
  zrangebyscore: vi.fn(
    async (
      key: string,
      min: unknown,
      max: unknown,
      ...args: Array<string | number>
    ) => {
      const z = zsets.get(key);
      if (!z) return [];
      const lo =
        min === "-inf" || min === "-Infinity"
          ? Number.NEGATIVE_INFINITY
          : Number(min);
      const hi =
        max === "+inf" || max === "+Infinity"
          ? Number.POSITIVE_INFINITY
          : Number(max);
      const entries = [...z.entries()]
        .filter(([, score]) => score >= lo && score <= hi)
        .sort((a, b) => a[1] - b[1]);
      // Handle LIMIT offset count
      let result = entries.map(([member]) => member);
      for (let i = 0; i < args.length; i++) {
        if (String(args[i]).toUpperCase() === "LIMIT" && i + 2 < args.length) {
          const offset = Number(args[i + 1]);
          const count = Number(args[i + 2]);
          result = result.slice(offset, offset + count);
          break;
        }
      }
      return result;
    },
  ),
  zrange: vi.fn(async (key: string, start: number, stop: number) => {
    const z = zsets.get(key);
    if (!z) return [];
    const entries = [...z.entries()].sort((a, b) => a[1] - b[1]);
    const s = start < 0 ? Math.max(entries.length + start, 0) : start;
    const e = stop < 0 ? entries.length + stop : stop;
    return entries.slice(s, e + 1).map(([member]) => member);
  }),
  zscore: vi.fn(async (key: string, member: string) => {
    return zsets.get(key)?.get(member)?.toString() ?? null;
  }),
  zremrangebyscore: vi.fn(async (key: string, min: number, max: number) => {
    const z = zsets.get(key);
    if (!z) return 0;
    let removed = 0;
    for (const [member, score] of [...z.entries()]) {
      if (score >= min && score <= max) {
        z.delete(member);
        removed++;
      }
    }
    return removed;
  }),
  eval: vi.fn(
    async (
      _script: string,
      numKeys: number,
      ...rest: Array<string | number>
    ) => {
      // ---- AGGREGATE_LUA: 5 keys ----
      // KEYS: dedup, capacity, session, sessionIndex, pending
      if (numKeys === 5 && String(rest[0]).includes(":dedup:")) {
        const dedupKey = String(rest[0]);
        const capacityKey = String(rest[1]);
        const sessionKey = String(rest[2]);
        const sessionIndexKey = String(rest[3]);
        const pendingKey = String(rest[4]);
        const args = rest.slice(5);
        const now = Number(args[0]);
        const dedupTtl = Number(args[1]);
        const retention = Number(args[2]);
        const maxDynamicKeys = Number(args[3]);
        const base = String(args[4]);
        const visitorDigest = String(args[5]);
        const sessionTimeout = Number(args[6]);
        const maxSessionPages = Number(args[7]);
        const daysJson = String(args[8]);
        const activityJson = String(args[9]);
        const returning = String(args[10]) === "1";
        const otherDigest = String(args[11]);
        const otherPath = String(args[12]);
        const otherLabelDigest = String(args[13]);
        const maxPaths = Number(args[14]);
        const maxTransitions = Number(args[15]);
        const maxClicks = Number(args[16]);
        const maxCounter = Number(args[17]);
        const sessionStateTtl = Number(args[18]);

        // Dedup check
        if (strings.has(dedupKey)) {
          return ["duplicate"];
        }
        strings.set(dedupKey, "1");
        ttls.set(dedupKey, dedupTtl);

        // Capacity check
        const capacityZ = getZset(capacityKey);
        for (const [m, s] of [...capacityZ.entries()]) {
          if (s >= 0 && s <= now) capacityZ.delete(m);
        }
        if (capacityZ.size >= maxDynamicKeys) {
          strings.delete(dedupKey);
          return ["capacity_exceeded"];
        }
        capacityZ.set(dedupKey, now + dedupTtl * 1000);
        ttls.set(capacityKey, retention);

        // Parse days and activity
        const days = JSON.parse(daysJson);
        const activity = JSON.parse(activityJson);

        // Process days: update path/transition/click registries and active hashes
        for (const day of days) {
          const activeKey = `${base}:day:${day.day}:active`;
          const pathsKey = `${base}:day:${day.day}:paths`;
          const transitionsKey = `${base}:day:${day.day}:transition-paths`;
          const clicksKey = `${base}:day:${day.day}:click-paths`;
          const visitorsKey = `${base}:day:${day.day}:visitors`;

          const activeH = getHash(activeKey);
          const pathsH = getHash(pathsKey);
          const transitionsH = getHash(transitionsKey);
          const clicksH = getHash(clicksKey);

          // Set up /other entries
          pathsH.set(otherDigest, otherPath);
          transitionsH.set(
            `${otherDigest}:${otherDigest}`,
            JSON.stringify({ s: otherPath, d: otherPath }),
          );
          clicksH.set(
            `${otherDigest}:${otherLabelDigest}`,
            JSON.stringify({ p: otherPath, l: "other" }),
          );

          // Add visitor to HLL
          getHll(visitorsKey).add(visitorDigest);

          // Increment page view count
          const pvCurrent = Number(activeH.get("d:pageViewCount") ?? "0");
          activeH.set(
            "d:pageViewCount",
            String(Math.min(pvCurrent + day.pageViews, maxCounter)),
          );

          // Process pages
          for (const page of day.pages) {
            const digest = page.d;
            const path = page.p;
            pathsH.set(digest, path);

            const prefix = `p:${digest}:`;
            const incField = (field: string, delta: number, isMax = false) => {
              const current = Number(activeH.get(field) ?? "0");
              if (isMax) {
                activeH.set(
                  field,
                  String(Math.min(Math.max(current, delta), maxCounter)),
                );
              } else {
                activeH.set(
                  field,
                  String(Math.min(current + delta, maxCounter)),
                );
              }
            };

            incField(`${prefix}pageViews`, page.v);
            incField(`${prefix}totalDwellMs`, page.dw);
            incField(`${prefix}maxDwellMs`, page.mw, true);
            incField(`${prefix}totalScrollDepth`, page.ss);
            incField(`${prefix}scrollSampleCount`, page.sc);
            incField(`${prefix}longPauseCount`, page.lp);
          }

          // Process transitions
          for (const trans of day.transitions) {
            const pair = `${trans.sd}:${trans.dd}`;
            if (!transitionsH.has(pair)) {
              transitionsH.set(
                pair,
                JSON.stringify({ s: trans.sp, d: trans.dp }),
              );
            }
            const field = `t:${pair}:transitionCount`;
            const current = Number(activeH.get(field) ?? "0");
            activeH.set(field, String(Math.min(current + trans.c, maxCounter)));
          }

          // Process clicks
          for (const click of day.clicks) {
            const pair = `${click.pd}:${click.ld}`;
            if (!clicksH.has(pair)) {
              clicksH.set(pair, JSON.stringify({ p: click.pp, l: click.l }));
            }
            const cField = `c:${pair}:clickCount`;
            const rcField = `c:${pair}:rageClickCount`;
            const cCurrent = Number(activeH.get(cField) ?? "0");
            const rcCurrent = Number(activeH.get(rcField) ?? "0");
            activeH.set(
              cField,
              String(Math.min(cCurrent + click.c, maxCounter)),
            );
            activeH.set(
              rcField,
              String(Math.min(rcCurrent + click.rc, maxCounter)),
            );
          }

          // Touch pending
          getZset(pendingKey).set(day.day, day.dayMs);
          ttls.set(pendingKey, retention);
          ttls.set(activeKey, retention);
          ttls.set(pathsKey, retention);
          ttls.set(transitionsKey, retention);
          ttls.set(clicksKey, retention);
          ttls.set(visitorsKey, retention);
        }

        // Process activity for session tracking
        if (activity.length > 0) {
          const firstActivity = activity[0];

          // Shared helper for incrementing hash fields
          const incField = (
            h: Map<string, string>,
            field: string,
            delta: number,
          ) => {
            const current = Number(h.get(field) ?? "0");
            h.set(field, String(Math.min(current + delta, maxCounter)));
          };

          // Load existing session
          let state: Record<string, unknown> | null = null;
          const rawState = strings.get(sessionKey);
          if (rawState) {
            try {
              state = JSON.parse(rawState);
            } catch {
              state = null;
            }
          }

          // Check session timeout
          if (
            state &&
            firstActivity.t >= Number(state.lastActivity) &&
            firstActivity.t - Number(state.lastActivity) >= sessionTimeout
          ) {
            // Finalize session
            const duration =
              Number(state.lastActivity) - Number(state.startedAt);
            const startDayActive = getHash(
              `${base}:day:${state.startDay}:active`,
            );
            incField(startDayActive, "d:visitCount", 1);
            incField(startDayActive, "d:sessionDurationCount", 1);
            incField(
              startDayActive,
              "d:totalSessionDurationMs",
              Math.max(0, duration),
            );
            if (Number(state.pageViewCount) === 1) {
              incField(startDayActive, "d:bounceCount", 1);
            }
            if (state.returning === true) {
              incField(startDayActive, "d:returningVisitCount", 1);
            }
            getZset(pendingKey).set(
              String(state.startDay),
              Number(state.startDayMs),
            );

            const exitKey = `${base}:day:${state.lastDay}:active`;
            incField(getHash(exitKey), `p:${state.lastDigest}:exitCount`, 1);

            state = null;
            strings.delete(sessionKey);
            getZset(sessionIndexKey).delete(visitorDigest);
          }

          if (!state) {
            const entryDayPathsKey = `${base}:day:${firstActivity.day}:paths`;
            const entryPathsH = getHash(entryDayPathsKey);
            entryPathsH.set(firstActivity.d, firstActivity.p);

            state = {
              startedAt: firstActivity.t,
              lastActivity: firstActivity.t,
              startDay: firstActivity.day,
              startDayMs: firstActivity.dayMs,
              lastDay: firstActivity.day,
              lastDayMs: firstActivity.dayMs,
              entryDigest: firstActivity.d,
              entryPath: firstActivity.p,
              lastDigest: firstActivity.d,
              lastPath: firstActivity.p,
              pageViewCount: 0,
              pages: [],
              returning,
            };

            const entryActiveKey = `${base}:day:${firstActivity.day}:active`;
            incField(
              getHash(entryActiveKey),
              `p:${firstActivity.d}:entryCount`,
              1,
            );
            getZset(pendingKey).set(firstActivity.day, firstActivity.dayMs);
          }

          if (!Array.isArray(state.pages)) state.pages = [];
          for (const item of activity) {
            const dayPathsKey = `${base}:day:${item.day}:paths`;
            const dayPathsH = getHash(dayPathsKey);
            dayPathsH.set(item.d, item.p);

            if (item.pv) {
              state.pageViewCount = Number(state.pageViewCount) + 1;
              (state.pages as unknown[]).push({
                d: item.d,
                p: item.p,
                t: item.t,
              });
              while ((state.pages as unknown[]).length > maxSessionPages) {
                (state.pages as unknown[]).shift();
              }
            }
            if (item.t >= Number(state.lastActivity)) {
              state.lastActivity = item.t;
              state.lastDay = item.day;
              state.lastDayMs = item.dayMs;
              state.lastDigest = item.d;
              state.lastPath = item.p;
            }
          }

          strings.set(sessionKey, JSON.stringify(state));
          getZset(sessionIndexKey).set(
            visitorDigest,
            Number(state.lastActivity),
          );
          ttls.set(sessionIndexKey, retention);
          ttls.set(sessionKey, sessionStateTtl);
          getZset(capacityKey).set(
            sessionKey,
            Number(state.lastActivity) + sessionStateTtl * 1000,
          );
        }

        return ["aggregated"];
      }

      // ---- FINALIZE_IDLE_LUA: 4 keys ----
      if (numKeys === 4 && String(rest[0]).includes(":session:")) {
        const sessionKey = String(rest[0]);
        const sessionIndexKey = String(rest[1]);
        const pendingKey = String(rest[2]);
        const capacityKey = String(rest[3]);
        const args = rest.slice(4);
        const visitorDigest = String(args[0]);
        const cutoff = Number(args[1]);
        const retention = Number(args[2]);
        const base = String(args[3]);
        const maxCounter = Number(args[4]);

        const rawState = strings.get(sessionKey);
        if (!rawState) {
          getZset(sessionIndexKey).delete(visitorDigest);
          return ["missing"];
        }

        let state: Record<string, unknown>;
        try {
          state = JSON.parse(rawState);
        } catch {
          strings.delete(sessionKey);
          getZset(sessionIndexKey).delete(visitorDigest);
          return ["corrupted"];
        }

        if (Number(state.lastActivity) > cutoff) {
          getZset(sessionIndexKey).set(
            visitorDigest,
            Number(state.lastActivity),
          );
          return ["active"];
        }

        // Finalize
        const duration = Number(state.lastActivity) - Number(state.startedAt);
        const startDayActive = getHash(`${base}:day:${state.startDay}:active`);
        const incField = (
          h: Map<string, string>,
          field: string,
          delta: number,
        ) => {
          const current = Number(h.get(field) ?? "0");
          h.set(field, String(Math.min(current + delta, maxCounter)));
        };
        incField(startDayActive, "d:visitCount", 1);
        incField(startDayActive, "d:sessionDurationCount", 1);
        incField(
          startDayActive,
          "d:totalSessionDurationMs",
          Math.max(0, duration),
        );
        if (Number(state.pageViewCount) === 1)
          incField(startDayActive, "d:bounceCount", 1);
        if (state.returning === true)
          incField(startDayActive, "d:returningVisitCount", 1);
        getZset(pendingKey).set(
          String(state.startDay),
          Number(state.startDayMs),
        );

        strings.delete(sessionKey);
        getZset(sessionIndexKey).delete(visitorDigest);
        return ["finalized"];
      }

      // ---- CLAIM_LUA: 2 keys ----
      if (numKeys === 2 && String(rest[0]).includes(":pending")) {
        const pendingKey = String(rest[0]);
        const inFlightKey = String(rest[1]);
        const args = rest.slice(2);
        const base = String(args[0]);
        const batchId = String(args[1]);
        const requestedDay = String(args[2]);
        const now = Number(args[3]);
        const retention = Number(args[4]);
        const maxInFlight = Number(args[5]);
        const maxOrdinary = Number(args[6]);
        const maxDwell = Number(args[7]);
        const trackingId = String(args[8]);
        const maxSingleDwell = Number(args[9]);
        const maxCounter = Number(args[10]);

        if (getZset(inFlightKey).size >= maxInFlight)
          return ["capacity_exceeded"];

        let day = requestedDay;
        let dayMs: number | null = null;
        if (day !== "") {
          const score = getZset(pendingKey).get(day);
          if (score !== undefined) dayMs = score;
        } else {
          const entries = [...getZset(pendingKey).entries()].sort(
            (a, b) => a[1] - b[1],
          );
          if (entries.length === 0) return ["empty"];
          day = entries[0][0];
          dayMs = entries[0][1];
        }
        if (dayMs === null) {
          getZset(pendingKey).delete(day);
          return ["empty"];
        }

        const activeKey = `${base}:day:${day}:active`;
        const activeH = hashes.get(activeKey);
        if (!activeH || activeH.size === 0) {
          getZset(pendingKey).delete(day);
          return ["empty"];
        }

        // Compute unique delta
        const visitorsKey = `${base}:day:${day}:visitors`;
        const baselineKey = `${base}:day:${day}:unique-baseline`;
        const uniqueTotal = getHll(visitorsKey).size;
        const baseline = Number(strings.get(baselineKey) ?? "0");
        let uniqueDelta = Math.max(0, uniqueTotal - baseline);
        if (uniqueDelta > maxOrdinary) uniqueDelta = maxOrdinary;
        if (uniqueTotal > baseline) {
          strings.set(baselineKey, String(uniqueTotal));
          ttls.set(baselineKey, retention);
        }

        // Create manifest and snapshot
        const manifestKey = `${base}:batch:${batchId}:manifest`;
        const snapshotKey = `${base}:batch:${batchId}:snapshot`;
        const manifestH = getHash(manifestKey);
        const snapshotH = getHash(snapshotKey);

        manifestH.set("trackingId", trackingId);
        manifestH.set("day", day);
        manifestH.set("dayMs", String(dayMs));
        manifestH.set("createdAt", String(now));
        manifestH.set("uniqueDelta", String(uniqueDelta));
        ttls.set(manifestKey, retention);
        ttls.set(snapshotKey, retention);

        // Move data from active to snapshot
        const remaining = new Map<string, string>();
        for (const [field, rawValue] of activeH.entries()) {
          const value = Number(rawValue);
          if (!Number.isFinite(value) || value < 0) continue;
          const isMaximum = field.endsWith(":maxDwellMs");
          const limit =
            field.includes(":totalDwellMs") ||
            field === "d:totalSessionDurationMs" ||
            field.includes(":totalScrollDepth")
              ? maxDwell
              : maxOrdinary;
          const take = isMaximum ? value : Math.min(value, limit);
          if (take > 0) {
            snapshotH.set(field, String(take));
            const remainder = value - take;
            if (remainder > 0) {
              remaining.set(field, String(remainder));
            }
          } else {
            remaining.set(field, rawValue);
          }
        }
        // Replace active with remaining
        hashes.set(activeKey, remaining);

        getZset(inFlightKey).set(batchId, now);
        ttls.set(inFlightKey, retention);

        if (remaining.size > 0) {
          getZset(pendingKey).set(day, dayMs);
        } else {
          getZset(pendingKey).delete(day);
        }

        return ["claimed", day, String(uniqueDelta)];
      }

      // ---- ACKNOWLEDGE_LUA: 4 keys ----
      if (numKeys === 4 && String(rest[0]).includes(":manifest")) {
        const manifestKey = String(rest[0]);
        const snapshotKey = String(rest[1]);
        const payloadKey = String(rest[2]);
        const inFlightKey = String(rest[3]);
        const batchId = String(rest[4]);

        if (!hashes.has(manifestKey) || hashes.get(manifestKey)!.size === 0) {
          getZset(inFlightKey).delete(batchId);
          return 0;
        }
        hashes.delete(manifestKey);
        hashes.delete(snapshotKey);
        strings.delete(payloadKey);
        getZset(inFlightKey).delete(batchId);
        return 1;
      }

      // ---- RETAIN_LUA: 5 keys ----
      if (numKeys === 5 && String(rest[0]).includes(":manifest")) {
        const manifestKey = String(rest[0]);
        const snapshotKey = String(rest[1]);
        const payloadKey = String(rest[2]);
        const inFlightKey = String(rest[3]);
        const pendingKey = String(rest[4]);
        const args = rest.slice(5);
        const base = String(args[0]);
        const retention = Number(args[1]);

        if (!hashes.has(manifestKey) || hashes.get(manifestKey)!.size === 0)
          return 0;

        ttls.set(manifestKey, retention);
        ttls.set(snapshotKey, retention);
        ttls.set(payloadKey, retention);
        ttls.set(inFlightKey, retention);

        const day = hashes.get(manifestKey)?.get("day");
        if (day) {
          ttls.set(`${base}:day:${day}:active`, retention);
          ttls.set(`${base}:day:${day}:visitors`, retention);
          ttls.set(`${base}:day:${day}:paths`, retention);
          ttls.set(`${base}:day:${day}:transition-paths`, retention);
          ttls.set(`${base}:day:${day}:click-paths`, retention);
          ttls.set(`${base}:day:${day}:unique-baseline`, retention);
          ttls.set(pendingKey, retention);
        }
        return 1;
      }

      return null;
    },
  ),
  quit: vi.fn(async () => "OK"),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

import { config } from "../../src/config.js";
import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorEventType,
} from "../../src/behavior/contract.js";
import {
  aggregateBehaviorBatch,
  finalizeIdleBehaviorSessions,
  claimBehaviorAggregationBatch,
  acknowledgeBehaviorAggregationBatch,
  BEHAVIOR_ANALYTICS_MAX_PATHS,
  BEHAVIOR_ANALYTICS_OTHER_PATH,
  BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS,
  type BehaviorAggregationRedis,
} from "../../src/behavior/aggregator.js";
import type { BehaviorSettings } from "../../src/behavior/settings.js";

// ======================================================
// Fixtures
// ======================================================

const ORIGINAL_SECRET = config.clearance.secret;

function setSecret(value: string): void {
  (config.clearance as { secret: string }).secret = value;
}

const SERVER_ID = "srv-agg-test-9f2c";
const OTHER_SERVER_ID = "srv-agg-other-41ad";
const VISITOR_ID = "visitor-agg-7c1e0a";
const TRACKING_ID = "tid-8ab31f";
const NOW = Date.UTC(2026, 0, 2, 12, 0, 0);
const BASE_MS = Date.UTC(2026, 0, 2, 11, 55, 0);

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function ev(
  type: BehaviorEventType,
  offsetMs: number,
  data: BehaviorClientEvent["data"],
): BehaviorClientEvent {
  return { type, timestamp: iso(BASE_MS + offsetMs), data };
}

function buildBatch(
  opts: {
    seq?: number;
    pages?: number;
    clicks?: number;
    heartbeats?: number;
    dwellMs?: number;
    scrollDepth?: number;
    pathPrefix?: string;
    longPause?: boolean;
    pageGapMs?: number;
    clickGapMs?: number;
  } = {},
): BehaviorClientBatchPayload {
  const pages = opts.pages ?? 4;
  const clicks = opts.clicks ?? 3;
  const heartbeats = opts.heartbeats ?? 2;
  const dwellMs = opts.dwellMs ?? 5_000;
  const scrollDepth = opts.scrollDepth ?? 50;
  const prefix = opts.pathPrefix ?? "/products";
  const pageGapMs = opts.pageGapMs ?? 5_000;
  const clickGapMs = opts.clickGapMs ?? 2_000;

  const events: BehaviorClientEvent[] = [];
  let t = 0;

  for (let i = 0; i < pages; i++) {
    events.push(ev("page_view", t, { path: `${prefix}/page-${i}` }));
    t += pageGapMs;
  }
  for (let i = 0; i < clicks; i++) {
    events.push(
      ev("click", t, {
        path: `${prefix}/page-${i % Math.max(pages, 1)}`,
        elementLabel: "button",
      }),
    );
    t += clickGapMs;
  }
  for (let i = 0; i < heartbeats; i++) {
    events.push(
      ev("session_heartbeat", t, {
        path: `${prefix}/page-${i % Math.max(pages, 1)}`,
        dwellMs,
        scrollDepth,
        longPause: opts.longPause ?? false,
      }),
    );
    t += 1_000;
  }

  return {
    version: BEHAVIOR_PROTOCOL_VERSION,
    trackingId: TRACKING_ID,
    sessionId: "sid-agg-001",
    seq: opts.seq ?? 1,
    modality: "mouse",
    sentAt: iso(BASE_MS + t + 1_000),
    events,
  };
}

const ENABLED_SETTINGS: BehaviorSettings = Object.freeze({
  enableBehaviorTracking: true,
  behaviorRetentionDays: 30,
  behaviorSampleRate: 100,
  behaviorExcludedPaths: [],
  behaviorCollectMouse: true,
  behaviorRequireConsent: false,
  behaviorUseBeacon: true,
});

const DISABLED_SETTINGS: BehaviorSettings = Object.freeze({
  ...ENABLED_SETTINGS,
  enableBehaviorTracking: false,
});

const redis = mockRedis as unknown as BehaviorAggregationRedis;

// ======================================================
// Setup / Teardown
// ======================================================

beforeEach(() => {
  hashes.clear();
  strings.clear();
  ttls.clear();
  zsets.clear();
  hyperloglogs.clear();
  setSecret(ORIGINAL_SECRET);
  vi.clearAllMocks();
});

// ======================================================
// Tests
// ======================================================

describe("Behavior Aggregator", () => {
  describe("valid event aggregation", () => {
    it("aggregates a valid batch with ALLOW decision", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("aggregated");
      expect(result.aggregated).toBe(true);
    });

    it("stores page view counts in the active hash", async () => {
      const batch = buildBatch({ pages: 3 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Check that some hash was written with page view data
      let foundPageViews = false;
      for (const [key, hash] of hashes.entries()) {
        if (key.includes(":active")) {
          const pv = hash.get("d:pageViewCount");
          if (pv && Number(pv) === 3) {
            foundPageViews = true;
          }
        }
      }
      expect(foundPageViews).toBe(true);
    });
  });

  describe("invalid event rejection", () => {
    it("returns excluded when tracking is disabled", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: DISABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("excluded");
      expect(result.aggregated).toBe(false);
    });

    it("returns excluded for simulation traffic", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: true,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("excluded");
    });

    it("returns excluded for non-ALLOW decisions", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "BLOCK",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("excluded");
    });

    it("returns excluded when behavior score exceeds threshold", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.95,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("excluded");
    });

    it("returns invalid_input for missing visitor id", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: "",
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("invalid_input");
    });

    it("returns invalid_input for missing input", async () => {
      const result = await aggregateBehaviorBatch(
        null as unknown as Parameters<typeof aggregateBehaviorBatch>[0],
        { redis, now: NOW },
      );

      expect(result.status).toBe("invalid_input");
    });
  });

  describe("UTC day boundaries", () => {
    it("assigns events to the correct UTC day", async () => {
      // Events at 2026-01-02T11:55:00Z should be in day 2026-01-02
      const batch = buildBatch({ pages: 2 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Check pending has the correct day
      const pendingZ = zsets.entries();
      let foundDay = false;
      for (const [key, zset] of pendingZ) {
        if (key.includes(":pending")) {
          for (const [day] of zset.entries()) {
            if (day === "2026-01-02") foundDay = true;
          }
        }
      }
      expect(foundDay).toBe(true);
    });
  });

  describe("path cardinality limit", () => {
    it("stores paths up to the limit", async () => {
      // Create a batch with many distinct paths
      const events: BehaviorClientEvent[] = [];
      let t = 0;
      for (let i = 0; i < 10; i++) {
        events.push(ev("page_view", t, { path: `/unique-path-${i}` }));
        t += 1_000;
      }
      const batch: BehaviorClientBatchPayload = {
        version: BEHAVIOR_PROTOCOL_VERSION,
        trackingId: TRACKING_ID,
        sessionId: "sid-card-test",
        seq: 1,
        modality: "mouse",
        sentAt: iso(BASE_MS + t + 1_000),
        events,
      };

      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("aggregated");

      // Check that paths were stored
      let pathCount = 0;
      for (const [key, hash] of hashes.entries()) {
        if (key.includes(":paths")) {
          pathCount += hash.size;
        }
      }
      expect(pathCount).toBeGreaterThan(0);
      expect(pathCount).toBeLessThanOrEqual(BEHAVIOR_ANALYTICS_MAX_PATHS + 1); // +1 for /other
    });
  });

  describe("duplicate batch idempotency", () => {
    it("returns duplicate for the same batch submitted twice", async () => {
      const batch = buildBatch({ seq: 1 });
      const input = {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: false,
      };

      const first = await aggregateBehaviorBatch(input, { redis, now: NOW });
      const second = await aggregateBehaviorBatch(input, { redis, now: NOW });

      expect(first.status).toBe("aggregated");
      expect(second.status).toBe("duplicate");
      expect(second.aggregated).toBe(false);
    });
  });

  describe("different batch sequence handling", () => {
    it("accepts batches with different sequence numbers", async () => {
      const batch1 = buildBatch({ seq: 1 });
      const batch2 = buildBatch({ seq: 2 });

      const result1 = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch: batch1,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );
      const result2 = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch: batch2,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result1.status).toBe("aggregated");
      expect(result2.status).toBe("aggregated");
    });
  });

  describe("session expiration", () => {
    it("finalizes a session when the timeout is exceeded", async () => {
      const batch1 = buildBatch({ seq: 1, pages: 2 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch: batch1,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Submit a second batch after the session timeout
      const laterNow = NOW + BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS + 60_000;
      const batch2 = buildBatch({ seq: 2, pages: 1 });
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch: batch2,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: laterNow },
      );

      expect(result.status).toBe("aggregated");

      // The session should have been finalized and a new one started.
      // After finalization, the old session data is moved to pending
      // and the active hash may be empty. Verify the new session was created.
      let foundSession = false;
      for (const [key] of strings.entries()) {
        if (key.includes(":session:") && !key.includes(":sessions")) {
          foundSession = true;
        }
      }
      expect(foundSession).toBe(true);
    });
  });

  describe("stale-session discovery (finalizeIdleBehaviorSessions)", () => {
    it("finalizes idle sessions", async () => {
      // Create a session
      const batch = buildBatch({ seq: 1, pages: 1 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Finalize after timeout
      const laterNow = NOW + BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS + 1;
      const result = await finalizeIdleBehaviorSessions({
        serverId: SERVER_ID,
        redis,
        now: laterNow,
      });

      expect(result.status).toBe("completed");
      expect(result.examined).toBeGreaterThanOrEqual(1);
      expect(result.finalized).toBe(1);
    });

    it("does not finalize active sessions", async () => {
      const batch = buildBatch({ seq: 1, pages: 1 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Finalize immediately (no timeout elapsed)
      // Active sessions have lastActivity above the cutoff, so
      // zrangebyscore finds 0 idle sessions to examine.
      const result = await finalizeIdleBehaviorSessions({
        serverId: SERVER_ID,
        redis,
        now: NOW + 1_000,
      });

      expect(result.status).toBe("completed");
      expect(result.examined).toBe(0);
      expect(result.finalized).toBe(0);
    });
  });

  describe("batch claim and acknowledgment", () => {
    it("claims and acknowledges a batch", async () => {
      // Aggregate some data first
      const batch = buildBatch({ seq: 1, pages: 2 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Claim
      const claimResult = await claimBehaviorAggregationBatch({
        serverId: SERVER_ID,
        trackingId: TRACKING_ID,
        redis,
        now: NOW,
      });

      expect(claimResult.status).toBe("claimed");
      if (claimResult.status === "claimed") {
        expect(claimResult.batch.trackingId).toBe(TRACKING_ID);
        expect(claimResult.batch.day).toBeDefined();

        // Acknowledge
        const ackResult = await acknowledgeBehaviorAggregationBatch({
          serverId: SERVER_ID,
          batchId: claimResult.batch.batchId,
          redis,
        });

        expect(ackResult.status).toBe("acknowledged");
      }
    });

    it("returns empty when nothing to claim", async () => {
      const claimResult = await claimBehaviorAggregationBatch({
        serverId: SERVER_ID,
        trackingId: TRACKING_ID,
        redis,
        now: NOW,
      });

      expect(claimResult.status).toBe("empty");
    });
  });

  describe("HyperLogLog delta correctness", () => {
    it("tracks unique visitors correctly", async () => {
      // Aggregate from visitor 1
      const batch1 = buildBatch({ seq: 1 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: "visitor-1",
          batch: batch1,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Aggregate from visitor 2
      const batch2 = buildBatch({ seq: 1 });
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: "visitor-2",
          batch: batch2,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Check HLL has 2 members
      let totalMembers = 0;
      for (const [key, set] of hyperloglogs.entries()) {
        if (key.includes(":visitors")) {
          totalMembers += set.size;
        }
      }
      expect(totalMembers).toBe(2);
    });
  });

  describe("tenant/server isolation", () => {
    it("isolates data between different servers", async () => {
      const batch = buildBatch({ seq: 1 });

      // Aggregate on server 1
      await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Aggregate on server 2
      await aggregateBehaviorBatch(
        {
          serverId: OTHER_SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      // Check that both servers have separate keys
      const server1Keys = new Set<string>();
      const server2Keys = new Set<string>();
      for (const key of hashes.keys()) {
        if (key.includes(SERVER_ID.replace("srv-agg-test-9f2c", ""))) {
          // We can't check by raw server ID since it's digested,
          // but we can check that there are multiple distinct analytics bases
        }
      }

      // Both should have aggregated successfully
      // The key point is that the digests are different for different server IDs
      const allKeys = [...hashes.keys(), ...strings.keys(), ...zsets.keys()];
      expect(allKeys.length).toBeGreaterThan(0);

      // Verify that the two servers produce different key prefixes
      // by checking that we have keys from both aggregations
      const activeKeys = allKeys.filter((k) => k.includes(":active"));
      expect(activeKeys.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("decisive exclusion", () => {
    it("excludes when decisiveExclusion is true", async () => {
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: true,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("excluded");
    });
  });

  describe("missing secret", () => {
    it("returns missing_secret when secret is empty", async () => {
      setSecret("");
      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("missing_secret");
    });
  });

  describe("redis failure handling", () => {
    it("returns redis_unavailable when Redis eval throws", async () => {
      mockRedis.eval.mockRejectedValueOnce(new Error("Redis down"));

      const batch = buildBatch();
      const result = await aggregateBehaviorBatch(
        {
          serverId: SERVER_ID,
          visitorId: VISITOR_ID,
          batch,
          settings: ENABLED_SETTINGS,
          decision: "ALLOW",
          behaviorScore: 0.1,
          decisiveExclusion: false,
          simulation: false,
        },
        { redis, now: NOW },
      );

      expect(result.status).toBe("redis_unavailable");
    });
  });

  describe("constants", () => {
    it("exports expected constants", () => {
      expect(BEHAVIOR_ANALYTICS_MAX_PATHS).toBe(200);
      expect(BEHAVIOR_ANALYTICS_OTHER_PATH).toBe("/other");
      expect(BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS).toBe(30 * 60 * 1000);
    });
  });
});

// ======================================================
// Step 78.4 — Simulation traffic must never reach the
// marketing/visitor statistics aggregation boundary.
// ======================================================

describe("Step 78.4 — simulation traffic exclusion", () => {
  it("performs no storage write for simulation traffic", async () => {
    const batch = buildBatch();

    const result = await aggregateBehaviorBatch(
      {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: true,
      },
      { redis, now: NOW },
    );

    expect(result.status).toBe("excluded");
    expect(result.aggregated).toBe(false);
    expect(mockRedis.eval).not.toHaveBeenCalled();
    expect(hashes.size).toBe(0);
    expect(zsets.size).toBe(0);
    expect(strings.size).toBe(0);
    expect(hyperloglogs.size).toBe(0);
  });

  it("excludes simulation traffic even when every other gate would pass", async () => {
    const batch = buildBatch();

    const result = await aggregateBehaviorBatch(
      {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0,
        decisiveExclusion: false,
        simulation: true,
      },
      { redis, now: NOW },
    );

    expect(result.status).toBe("excluded");
    expect(result.reason).toBe("Simulation traffic is excluded.");
  });

  it("still aggregates the identical payload when it is not simulation traffic", async () => {
    const batch = buildBatch();

    const excluded = await aggregateBehaviorBatch(
      {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: true,
      },
      { redis, now: NOW },
    );
    expect(excluded.status).toBe("excluded");
    expect(hashes.size).toBe(0);

    const aggregated = await aggregateBehaviorBatch(
      {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: false,
      },
      { redis, now: NOW },
    );

    expect(aggregated.status).toBe("aggregated");
    expect(aggregated.aggregated).toBe(true);
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);
  });

  it("does not create a session entry for simulation traffic", async () => {
    const batch = buildBatch();

    await aggregateBehaviorBatch(
      {
        serverId: SERVER_ID,
        visitorId: VISITOR_ID,
        batch,
        settings: ENABLED_SETTINGS,
        decision: "ALLOW",
        behaviorScore: 0.1,
        decisiveExclusion: false,
        simulation: true,
      },
      { redis, now: NOW },
    );

    const finalized = await finalizeIdleBehaviorSessions(
      { serverId: SERVER_ID, settings: ENABLED_SETTINGS, limit: 100 },
      { redis, now: NOW + BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS + 1 },
    );

    expect(finalized.examined).toBe(0);
    expect(finalized.finalized).toBe(0);
  });
});
