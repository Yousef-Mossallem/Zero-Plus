import { createHmac, randomUUID } from "node:crypto";

import {
  BEHAVIOR_EVENT_TYPE_SET,
  BEHAVIOR_MAX_DWELL_MS,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_SCROLL_DEPTH,
  BEHAVIOR_PROTOCOL_VERSION,
  isValidBehaviorSeq,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
} from "./contract.js";
import { normalizePath, sanitizeElementLabel } from "./sanitizer.js";
import type { BehaviorSettings } from "./settings.js";
import { config } from "../config.js";
import { getRedis } from "../services/redis.client.js";

export const BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
export const BEHAVIOR_ANALYTICS_SESSION_PAGE_LIMIT = 50;
export const BEHAVIOR_ANALYTICS_MAX_PATHS = 200;
export const BEHAVIOR_ANALYTICS_MAX_TRANSITIONS = 500;
export const BEHAVIOR_ANALYTICS_MAX_CLICKS = 500;
export const BEHAVIOR_ANALYTICS_MAX_IN_FLIGHT_BATCHES = 1000;
export const BEHAVIOR_ANALYTICS_MAX_DYNAMIC_KEYS = 10_000;
export const BEHAVIOR_ANALYTICS_DEFAULT_EXCLUSION_SCORE = 0.8;
export const BEHAVIOR_ANALYTICS_OTHER_PATH = "/other";

const DAY_MS = 86_400_000;
const SESSION_STATE_TTL_SECONDS = 86_400;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const BACKEND_MAX_COUNTER = 1_000_000;
const BACKEND_MAX_DWELL_TOTAL = 10_000_000_000;
const BACKEND_MAX_SCROLL_TOTAL = 100_000_000;
const DIGEST_LENGTH = 32;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACKING_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface BehaviorAggregationRedis {
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    mode: "EX",
    ttlSeconds: number,
  ): Promise<unknown>;
  zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    ...args: Array<string | number>
  ): Promise<string[]>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
}

export interface BehaviorAggregationStoreOptions {
  readonly redis?: BehaviorAggregationRedis;
  readonly now?: number;
  readonly retentionDays?: number;
  readonly maxDynamicKeys?: number;
  readonly maxInFlightBatches?: number;
}

export interface AggregateBehaviorBatchInput {
  readonly serverId: string;
  readonly visitorId: string;
  readonly batch: BehaviorClientBatchPayload;
  readonly settings: BehaviorSettings;
  readonly decision: string;
  readonly behaviorScore: number | null;
  readonly decisiveExclusion: boolean;
  readonly simulation: boolean;
  readonly similarityCommittedVisits?: number | null;
  readonly exclusionScoreThreshold?: number;
}

export type BehaviorAggregationStatus =
  | "aggregated"
  | "duplicate"
  | "excluded"
  | "empty"
  | "invalid_input"
  | "missing_secret"
  | "capacity_exceeded"
  | "redis_unavailable";

export interface BehaviorAggregationResult {
  readonly status: BehaviorAggregationStatus;
  readonly aggregated: boolean;
  readonly reason: string;
}

export interface FinalizeIdleBehaviorSessionsInput extends BehaviorAggregationStoreOptions {
  readonly serverId: string;
  readonly limit?: number;
}

export interface FinalizeIdleBehaviorSessionsResult {
  readonly status:
    "completed" | "invalid_input" | "missing_secret" | "redis_unavailable";
  readonly examined: number;
  readonly finalized: number;
  readonly active: number;
  readonly missing: number;
  readonly corrupted: number;
}

export interface BehaviorIngestDailyMetrics {
  readonly visitCount?: number;
  readonly pageViewCount?: number;
  readonly uniqueVisitorCount?: number;
  readonly totalSessionDurationMs?: number;
  readonly sessionDurationCount?: number;
  readonly bounceCount?: number;
  readonly returningVisitCount?: number;
}

export interface BehaviorIngestPageMetrics {
  readonly path: string;
  readonly pageViews: number;
  readonly totalDwellMs: number;
  readonly maxDwellMs: number;
  readonly entryCount: number;
  readonly exitCount: number;
  readonly totalScrollDepth: number;
  readonly scrollSampleCount: number;
  readonly longPauseCount: number;
}

export interface BehaviorIngestTransitionMetrics {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly transitionCount: number;
}

export interface BehaviorIngestClickMetrics {
  readonly path: string;
  readonly elementLabel: string;
  readonly clickCount: number;
  readonly rageClickCount: number;
}

export interface BehaviorIngestBatchPayload {
  readonly trackingId: string;
  readonly idempotencyKey: string;
  readonly day: string;
  readonly daily?: BehaviorIngestDailyMetrics;
  readonly pages: readonly BehaviorIngestPageMetrics[];
  readonly transitions: readonly BehaviorIngestTransitionMetrics[];
  readonly clicks: readonly BehaviorIngestClickMetrics[];
}

export interface BehaviorClaimedAggregationBatch {
  readonly batchId: string;
  readonly serverId: string;
  readonly trackingId: string;
  readonly day: string;
  readonly createdAt: number;
  readonly payload: BehaviorIngestBatchPayload;
}

export type BehaviorClaimErrorStatus =
  | "invalid_input"
  | "invalid_state"
  | "missing_secret"
  | "capacity_exceeded"
  | "redis_unavailable";

export type ClaimBehaviorAggregationResult =
  | {
      readonly status: "claimed";
      readonly batch: BehaviorClaimedAggregationBatch;
    }
  | { readonly status: "empty" }
  | { readonly status: BehaviorClaimErrorStatus };

export interface ClaimBehaviorAggregationInput extends BehaviorAggregationStoreOptions {
  readonly serverId: string;
  /** Server-authenticated public tracking identifier used by Backend ingestion. */
  readonly trackingId: string;
  readonly day?: string;
}

export interface BehaviorAggregationBatchLookup extends BehaviorAggregationStoreOptions {
  readonly serverId: string;
  readonly batchId: string;
}

export type GetBehaviorAggregationResult =
  | {
      readonly status: "found";
      readonly batch: BehaviorClaimedAggregationBatch;
    }
  | { readonly status: "not_found" }
  | { readonly status: BehaviorClaimErrorStatus };

export interface ListBehaviorAggregationInput extends BehaviorAggregationStoreOptions {
  readonly serverId: string;
  readonly limit?: number;
}

export type ListBehaviorAggregationResult =
  | {
      readonly status: "completed";
      readonly batches: readonly BehaviorClaimedAggregationBatch[];
    }
  | { readonly status: BehaviorClaimErrorStatus };

export type AcknowledgeBehaviorAggregationResult =
  | { readonly status: "acknowledged" | "not_found" }
  | { readonly status: BehaviorClaimErrorStatus };

interface AnalyticsContext {
  readonly secret: string;
  readonly redis: BehaviorAggregationRedis;
  readonly base: string;
  readonly serverDigest: string;
  readonly retentionDays: number;
  readonly retentionSeconds: number;
  readonly now: number;
  readonly maxDynamicKeys: number;
  readonly maxInFlightBatches: number;
}

interface PreparedPath {
  readonly d: string;
  readonly p: string;
}

interface PreparedPage extends PreparedPath {
  v: number;
  dw: number;
  mw: number;
  ss: number;
  sc: number;
  lp: number;
}

interface PreparedTransition {
  readonly sd: string;
  readonly sp: string;
  readonly dd: string;
  readonly dp: string;
  c: number;
}

interface PreparedClick {
  readonly pd: string;
  readonly pp: string;
  readonly ld: string;
  readonly l: string;
  c: number;
  rc: number;
}

interface PreparedDay {
  readonly day: string;
  readonly dayMs: number;
  pageViews: number;
  readonly pages: Map<string, PreparedPage>;
  readonly transitions: Map<string, PreparedTransition>;
  readonly clicks: Map<string, PreparedClick>;
}

interface PreparedActivity extends PreparedPath {
  readonly t: number;
  readonly day: string;
  readonly dayMs: number;
  readonly pv: boolean;
}

interface PreparedBatch {
  readonly days: readonly PreparedDay[];
  readonly activity: readonly PreparedActivity[];
}

const LUA_COMMON = `
local function safeNumber(value)
  local n = tonumber(value)
  if not n or n < 0 or n > maxCounter or n ~= math.floor(n) then return nil end
  return n
end

local function increment(key, field, delta)
  local amount = safeNumber(delta)
  if not amount or amount == 0 then return end
  local current = safeNumber(redis.call('HGET', key, field)) or 0
  local nextValue = current + amount
  if nextValue > maxCounter then nextValue = maxCounter end
  redis.call('HSET', key, field, string.format('%.0f', nextValue))
end

local function maximum(key, field, value)
  local amount = safeNumber(value)
  if not amount then return end
  local current = safeNumber(redis.call('HGET', key, field)) or 0
  if amount > current then redis.call('HSET', key, field, string.format('%.0f', amount)) end
end

local function dayActive(day) return base .. ':day:' .. day .. ':active' end
local function dayVisitors(day) return base .. ':day:' .. day .. ':visitors' end
local function dayPaths(day) return base .. ':day:' .. day .. ':paths' end
local function dayTransitions(day) return base .. ':day:' .. day .. ':transition-paths' end
local function dayClicks(day) return base .. ':day:' .. day .. ':click-paths' end
local function dayBaseline(day) return base .. ':day:' .. day .. ':unique-baseline' end

local function touchDay(day, dayMs, pendingKey, retention)
  redis.call('ZADD', pendingKey, dayMs, day)
  redis.call('EXPIRE', pendingKey, retention)
  redis.call('EXPIRE', dayActive(day), retention)
  redis.call('EXPIRE', dayVisitors(day), retention)
  redis.call('EXPIRE', dayPaths(day), retention)
  redis.call('EXPIRE', dayTransitions(day), retention)
  redis.call('EXPIRE', dayClicks(day), retention)
  redis.call('EXPIRE', dayBaseline(day), retention)
end

local function validSession(state)
  if type(state) ~= 'table' then return false end
  if not safeNumber(state.startedAt) or not safeNumber(state.lastActivity) then return false end
  if not safeNumber(state.startDayMs) or not safeNumber(state.lastDayMs) then return false end
  if not safeNumber(state.pageViewCount) then return false end
  if type(state.startDay) ~= 'string' or type(state.lastDay) ~= 'string' then return false end
  if type(state.entryDigest) ~= 'string' or type(state.entryPath) ~= 'string' then return false end
  if type(state.lastDigest) ~= 'string' or type(state.lastPath) ~= 'string' then return false end
  return true
end

local function finalizeSession(state, pendingKey, retention)
  local duration = state.lastActivity - state.startedAt
  if duration < 0 then duration = 0 end
  if duration > maxCounter then duration = maxCounter end

  local dailyKey = dayActive(state.startDay)
  increment(dailyKey, 'd:visitCount', 1)
  increment(dailyKey, 'd:sessionDurationCount', 1)
  increment(dailyKey, 'd:totalSessionDurationMs', duration)
  if state.pageViewCount == 1 then increment(dailyKey, 'd:bounceCount', 1) end
  if state.returning == true then increment(dailyKey, 'd:returningVisitCount', 1) end
  touchDay(state.startDay, state.startDayMs, pendingKey, retention)

  local exitKey = dayActive(state.lastDay)
  increment(exitKey, 'p:' .. state.lastDigest .. ':exitCount', 1)
  touchDay(state.lastDay, state.lastDayMs, pendingKey, retention)
end
`;

const AGGREGATE_LUA = `
-- FALVEX_BEHAVIOR_AGGREGATE_V1
local base
local maxCounter
${LUA_COMMON}
local dedupKey = KEYS[1]
local capacityKey = KEYS[2]
local sessionKey = KEYS[3]
local sessionIndexKey = KEYS[4]
local pendingKey = KEYS[5]
local now = tonumber(ARGV[1])
local dedupTtl = tonumber(ARGV[2])
local retention = tonumber(ARGV[3])
local maxDynamicKeys = tonumber(ARGV[4])
base = ARGV[5]
local visitorDigest = ARGV[6]
local sessionTimeout = tonumber(ARGV[7])
local maxSessionPages = tonumber(ARGV[8])
local days = cjson.decode(ARGV[9])
local activity = cjson.decode(ARGV[10])
local returning = ARGV[11] == '1'
local otherDigest = ARGV[12]
local otherPath = ARGV[13]
local otherLabelDigest = ARGV[14]
local maxPaths = tonumber(ARGV[15])
local maxTransitions = tonumber(ARGV[16])
local maxClicks = tonumber(ARGV[17])
maxCounter = tonumber(ARGV[18])
local sessionStateTtl = tonumber(ARGV[19])

local claimed = redis.call('SET', dedupKey, '1', 'NX', 'EX', dedupTtl)
if not claimed then return { 'duplicate' } end

redis.call('ZREMRANGEBYSCORE', capacityKey, 0, now)
if redis.call('ZCARD', capacityKey) >= maxDynamicKeys then
  redis.call('DEL', dedupKey)
  return { 'capacity_exceeded' }
end
redis.call('ZADD', capacityKey, now + dedupTtl * 1000, dedupKey)
redis.call('EXPIRE', capacityKey, retention)

local function resolvePath(registry, digest, path)
  if digest == otherDigest then return otherDigest, otherPath end
  local existing = redis.call('HGET', registry, digest)
  if existing then return digest, existing end
  if redis.call('HLEN', registry) >= maxPaths then return otherDigest, otherPath end
  redis.call('HSET', registry, digest, path)
  return digest, path
end

local function resolveTransition(registry, sourceDigest, sourcePath, destinationDigest, destinationPath)
  local field = sourceDigest .. ':' .. destinationDigest
  if redis.call('HGET', registry, field) then return sourceDigest, sourcePath, destinationDigest, destinationPath end
  if redis.call('HLEN', registry) >= maxTransitions then
    return otherDigest, otherPath, otherDigest, otherPath
  end
  redis.call('HSET', registry, field, cjson.encode({ s = sourcePath, d = destinationPath }))
  return sourceDigest, sourcePath, destinationDigest, destinationPath
end

local function resolveClick(registry, pathDigest, path, labelDigest, label)
  local field = pathDigest .. ':' .. labelDigest
  if redis.call('HGET', registry, field) then return pathDigest, path, labelDigest, label end
  if redis.call('HLEN', registry) >= maxClicks then
    return otherDigest, otherPath, otherLabelDigest, 'other'
  end
  redis.call('HSET', registry, field, cjson.encode({ p = path, l = label }))
  return pathDigest, path, labelDigest, label
end

local state = nil
local rawState = redis.call('GET', sessionKey)
if rawState then
  local ok, decoded = pcall(cjson.decode, rawState)
  if ok and validSession(decoded) then state = decoded end
  if not state then
    redis.call('DEL', sessionKey)
    redis.call('ZREM', sessionIndexKey, visitorDigest)
    redis.call('ZREM', capacityKey, sessionKey)
  end
end

local firstActivity = activity[1]
if state and firstActivity.t >= state.lastActivity and firstActivity.t - state.lastActivity >= sessionTimeout then
  finalizeSession(state, pendingKey, retention)
  redis.call('DEL', sessionKey)
  redis.call('ZREM', sessionIndexKey, visitorDigest)
  redis.call('ZREM', capacityKey, sessionKey)
  state = nil
end

for _, day in ipairs(days) do
  local active = dayActive(day.day)
  local paths = dayPaths(day.day)
  local transitions = dayTransitions(day.day)
  local clicks = dayClicks(day.day)
  redis.call('HSET', paths, otherDigest, otherPath)
  redis.call('HSET', transitions, otherDigest .. ':' .. otherDigest, cjson.encode({ s = otherPath, d = otherPath }))
  redis.call('HSET', clicks, otherDigest .. ':' .. otherLabelDigest, cjson.encode({ p = otherPath, l = 'other' }))
  redis.call('PFADD', dayVisitors(day.day), visitorDigest)
  increment(active, 'd:pageViewCount', day.pageViews)

  for _, page in ipairs(day.pages) do
    local digest, path = resolvePath(paths, page.d, page.p)
    local prefix = 'p:' .. digest .. ':'
    increment(active, prefix .. 'pageViews', page.v)
    increment(active, prefix .. 'totalDwellMs', page.dw)
    maximum(active, prefix .. 'maxDwellMs', page.mw)
    increment(active, prefix .. 'totalScrollDepth', page.ss)
    increment(active, prefix .. 'scrollSampleCount', page.sc)
    increment(active, prefix .. 'longPauseCount', page.lp)
  end

  for _, transition in ipairs(day.transitions) do
    local sd, sp, dd, dp = resolveTransition(transitions, transition.sd, transition.sp, transition.dd, transition.dp)
    local pair = sd .. ':' .. dd
    if not redis.call('HGET', transitions, pair) then
      redis.call('HSET', transitions, pair, cjson.encode({ s = sp, d = dp }))
    end
    increment(active, 't:' .. pair .. ':transitionCount', transition.c)
  end

  for _, click in ipairs(day.clicks) do
    local pd, pp, ld, ll = resolveClick(clicks, click.pd, click.pp, click.ld, click.l)
    local pair = pd .. ':' .. ld
    if not redis.call('HGET', clicks, pair) then
      redis.call('HSET', clicks, pair, cjson.encode({ p = pp, l = ll }))
    end
    increment(active, 'c:' .. pair .. ':clickCount', click.c)
    increment(active, 'c:' .. pair .. ':rageClickCount', click.rc)
  end
  touchDay(day.day, day.dayMs, pendingKey, retention)
end

if not state then
  local entryDayPaths = dayPaths(firstActivity.day)
  local digest, path = resolvePath(entryDayPaths, firstActivity.d, firstActivity.p)
  state = {
    startedAt = firstActivity.t,
    lastActivity = firstActivity.t,
    startDay = firstActivity.day,
    startDayMs = firstActivity.dayMs,
    lastDay = firstActivity.day,
    lastDayMs = firstActivity.dayMs,
    entryDigest = digest,
    entryPath = path,
    lastDigest = digest,
    lastPath = path,
    pageViewCount = 0,
    pages = {},
    returning = returning,
  }
  increment(dayActive(firstActivity.day), 'p:' .. digest .. ':entryCount', 1)
  touchDay(firstActivity.day, firstActivity.dayMs, pendingKey, retention)
end

for _, item in ipairs(activity) do
  local digest, path = resolvePath(dayPaths(item.day), item.d, item.p)
  if item.pv then
    state.pageViewCount = state.pageViewCount + 1
    table.insert(state.pages, { d = digest, p = path, t = item.t })
    while #state.pages > maxSessionPages do table.remove(state.pages, 1) end
  end
  if item.t >= state.lastActivity then
    state.lastActivity = item.t
    state.lastDay = item.day
    state.lastDayMs = item.dayMs
    state.lastDigest = digest
    state.lastPath = path
  end
end

redis.call('SET', sessionKey, cjson.encode(state), 'EX', sessionStateTtl)
redis.call('ZADD', sessionIndexKey, state.lastActivity, visitorDigest)
redis.call('EXPIRE', sessionIndexKey, retention)
redis.call('ZADD', capacityKey, now + sessionStateTtl * 1000, sessionKey)
return { 'aggregated' }
`;

const FINALIZE_IDLE_LUA = `
-- FALVEX_BEHAVIOR_FINALIZE_IDLE_V1
local base
local maxCounter
${LUA_COMMON}
local sessionKey = KEYS[1]
local sessionIndexKey = KEYS[2]
local pendingKey = KEYS[3]
local capacityKey = KEYS[4]
local visitorDigest = ARGV[1]
local cutoff = tonumber(ARGV[2])
local retention = tonumber(ARGV[3])
base = ARGV[4]
maxCounter = tonumber(ARGV[5])

local rawState = redis.call('GET', sessionKey)
if not rawState then
  redis.call('ZREM', sessionIndexKey, visitorDigest)
  redis.call('ZREM', capacityKey, sessionKey)
  return { 'missing' }
end
local ok, state = pcall(cjson.decode, rawState)
if not ok or not validSession(state) then
  redis.call('DEL', sessionKey)
  redis.call('ZREM', sessionIndexKey, visitorDigest)
  redis.call('ZREM', capacityKey, sessionKey)
  return { 'corrupted' }
end
if state.lastActivity > cutoff then
  redis.call('ZADD', sessionIndexKey, state.lastActivity, visitorDigest)
  return { 'active' }
end
finalizeSession(state, pendingKey, retention)
redis.call('DEL', sessionKey)
redis.call('ZREM', sessionIndexKey, visitorDigest)
redis.call('ZREM', capacityKey, sessionKey)
return { 'finalized' }
`;

const CLAIM_LUA = `
-- FALVEX_BEHAVIOR_CLAIM_V1
local pendingKey = KEYS[1]
local inFlightKey = KEYS[2]
local base = ARGV[1]
local batchId = ARGV[2]
local requestedDay = ARGV[3]
local now = tonumber(ARGV[4])
local retention = tonumber(ARGV[5])
local maxInFlight = tonumber(ARGV[6])
local maxOrdinary = tonumber(ARGV[7])
local maxDwell = tonumber(ARGV[8])
local trackingId = ARGV[9]
local maxSingleDwell = tonumber(ARGV[10])
local maxCounter = tonumber(ARGV[11])

if redis.call('ZCARD', inFlightKey) >= maxInFlight then return { 'capacity_exceeded' } end
local day = requestedDay
local dayMs = nil
if day ~= '' then
  local score = redis.call('ZSCORE', pendingKey, day)
  if score then dayMs = tonumber(score) end
else
  local oldest = redis.call('ZRANGE', pendingKey, 0, 0, 'WITHSCORES')
  if #oldest == 0 then return { 'empty' } end
  day = oldest[1]
  dayMs = tonumber(oldest[2])
end
if not dayMs then
  if day ~= '' then redis.call('ZREM', pendingKey, day) end
  return { 'empty' }
end

local active = base .. ':day:' .. day .. ':active'
local visitors = base .. ':day:' .. day .. ':visitors'
local baselineKey = base .. ':day:' .. day .. ':unique-baseline'
if redis.call('HLEN', active) == 0 then
  redis.call('ZREM', pendingKey, day)
  return { 'empty' }
end

local values = redis.call('HGETALL', active)
local numeric = {}
for i = 1, #values, 2 do
  local field = values[i]
  local value = tonumber(values[i + 1])
  if not value or value < 0 or value > maxCounter or value ~= math.floor(value) then
    return { 'invalid_state' }
  end
  if string.sub(field, -11) == ':maxDwellMs' and value > maxSingleDwell then
    return { 'invalid_state' }
  end
  numeric[field] = value
end
if (numeric['d:totalSessionDurationMs'] or 0) > 0 and (numeric['d:sessionDurationCount'] or 0) == 0 then
  return { 'invalid_state' }
end

local uniqueTotal = redis.call('PFCOUNT', visitors)
local baseline = tonumber(redis.call('GET', baselineKey)) or 0
local uniqueDelta = uniqueTotal - baseline
if uniqueDelta < 0 then uniqueDelta = 0 end
if uniqueDelta > maxOrdinary then uniqueDelta = maxOrdinary end
if uniqueTotal > baseline then
  redis.call('SET', baselineKey, string.format('%.0f', uniqueTotal), 'EX', retention)
end

local manifest = base .. ':batch:' .. batchId .. ':manifest'
local snapshot = base .. ':batch:' .. batchId .. ':snapshot'
if redis.call('EXISTS', manifest) ~= 0 or redis.call('EXISTS', snapshot) ~= 0 then return { 'invalid_state' } end

for field, value in pairs(numeric) do
  local isMaximum = string.sub(field, -11) == ':maxDwellMs'
  local limit = maxOrdinary
  if string.sub(field, -14) == ':totalDwellMs' or field == 'd:totalSessionDurationMs' then
    limit = maxDwell
  elseif string.sub(field, -17) == ':totalScrollDepth' then
    limit = maxDwell
  end
  local take = value
  if not isMaximum and take > limit then take = limit end
  if take > 0 then
    redis.call('HSET', snapshot, field, string.format('%.0f', take))
    local remainder = value - take
    if remainder > 0 then
      redis.call('HSET', active, field, string.format('%.0f', remainder))
    else
      redis.call('HDEL', active, field)
    end
  end
end

local snapshotValues = redis.call('HGETALL', snapshot)
local moved = {}
for i = 1, #snapshotValues, 2 do moved[snapshotValues[i]] = tonumber(snapshotValues[i + 1]) end
for field, samples in pairs(moved) do
  local digest = string.match(field, '^p:([0-9a-f]+):scrollSampleCount$')
  if digest then
    local totalField = 'p:' .. digest .. ':totalScrollDepth'
    local total = moved[totalField] or 0
    local allowed = samples * 100
    if total > allowed then
      redis.call('HSET', snapshot, totalField, string.format('%.0f', allowed))
      redis.call('HINCRBY', active, totalField, string.format('%.0f', total - allowed))
      moved[totalField] = allowed
    end
  end
  local clickPair = string.match(field, '^c:([0-9a-f:]+):clickCount$')
  if clickPair then
    local rageField = 'c:' .. clickPair .. ':rageClickCount'
    local rage = moved[rageField] or 0
    if rage > samples then
      redis.call('HSET', snapshot, rageField, string.format('%.0f', samples))
      redis.call('HINCRBY', active, rageField, string.format('%.0f', rage - samples))
    end
  end
end

local remaining = redis.call('HLEN', active) > 0
redis.call('HSET', manifest,
  'trackingId', trackingId,
  'day', day,
  'dayMs', string.format('%.0f', dayMs),
  'createdAt', string.format('%.0f', now),
  'uniqueDelta', string.format('%.0f', uniqueDelta))
redis.call('EXPIRE', manifest, retention)
redis.call('EXPIRE', snapshot, retention)
redis.call('EXPIRE', visitors, retention)
redis.call('EXPIRE', baselineKey, retention)
redis.call('EXPIRE', base .. ':day:' .. day .. ':paths', retention)
redis.call('EXPIRE', base .. ':day:' .. day .. ':transition-paths', retention)
redis.call('EXPIRE', base .. ':day:' .. day .. ':click-paths', retention)
redis.call('ZADD', inFlightKey, now, batchId)
redis.call('EXPIRE', inFlightKey, retention)
if remaining then
  redis.call('ZADD', pendingKey, dayMs, day)
  redis.call('EXPIRE', active, retention)
else
  redis.call('ZREM', pendingKey, day)
end
redis.call('EXPIRE', pendingKey, retention)
return { 'claimed', day, string.format('%.0f', uniqueDelta) }
`;

const ACKNOWLEDGE_LUA = `
-- FALVEX_BEHAVIOR_ACKNOWLEDGE_V1
local manifest = KEYS[1]
local snapshot = KEYS[2]
local payload = KEYS[3]
local inFlight = KEYS[4]
local batchId = ARGV[1]
if redis.call('EXISTS', manifest) == 0 then
  redis.call('ZREM', inFlight, batchId)
  return 0
end
redis.call('DEL', manifest, snapshot, payload)
redis.call('ZREM', inFlight, batchId)
return 1
`;

const RETAIN_LUA = `
-- FALVEX_BEHAVIOR_RETAIN_V1
local manifest = KEYS[1]
local snapshot = KEYS[2]
local payload = KEYS[3]
local inFlight = KEYS[4]
local pending = KEYS[5]
local base = ARGV[1]
local retention = tonumber(ARGV[2])
if redis.call('EXISTS', manifest) == 0 then return 0 end
local day = redis.call('HGET', manifest, 'day')
redis.call('EXPIRE', manifest, retention)
redis.call('EXPIRE', snapshot, retention)
redis.call('EXPIRE', payload, retention)
redis.call('EXPIRE', inFlight, retention)
if day then
  redis.call('EXPIRE', base .. ':day:' .. day .. ':active', retention)
  redis.call('EXPIRE', base .. ':day:' .. day .. ':visitors', retention)
  redis.call('EXPIRE', base .. ':day:' .. day .. ':paths', retention)
  redis.call('EXPIRE', base .. ':day:' .. day .. ':transition-paths', retention)
  redis.call('EXPIRE', base .. ':day:' .. day .. ':click-paths', retention)
  redis.call('EXPIRE', base .. ':day:' .. day .. ':unique-baseline', retention)
  redis.call('EXPIRE', pending, retention)
end
return 1
`;

function readSecret(): string | null {
  const secret: unknown = config?.clearance?.secret;
  return typeof secret === "string" && secret !== "" ? secret : null;
}

function digest(secret: string, domain: string, value: string): string {
  return createHmac("sha256", secret)
    .update(`${domain}\u0000${value}`, "utf8")
    .digest("hex")
    .slice(0, DIGEST_LENGTH);
}

function positiveInteger(
  value: unknown,
  fallback: number,
  maximum: number,
): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, maximum)
    : fallback;
}

function retentionDays(value: unknown): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 365
    ? value
    : 30;
}

function validNow(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Date.now();
}

function context(
  serverId: string,
  options: BehaviorAggregationStoreOptions,
): AnalyticsContext | { readonly error: "invalid_input" | "missing_secret" } {
  if (
    typeof serverId !== "string" ||
    serverId.trim() === "" ||
    serverId.length > 256
  ) {
    return { error: "invalid_input" };
  }
  const secret = readSecret();
  if (secret === null) return { error: "missing_secret" };
  const serverDigest = digest(secret, "behavior-analytics-server", serverId);
  const days = retentionDays(options.retentionDays);
  return {
    secret,
    redis: options.redis ?? (getRedis() as unknown as BehaviorAggregationRedis),
    base: `${config.redis.keyPrefix}behavior:${serverDigest}:analytics`,
    serverDigest,
    retentionDays: days,
    retentionSeconds: (days * DAY_MS) / 1000,
    now: validNow(options.now),
    maxDynamicKeys: positiveInteger(
      options.maxDynamicKeys,
      BEHAVIOR_ANALYTICS_MAX_DYNAMIC_KEYS,
      1_000_000,
    ),
    maxInFlightBatches: positiveInteger(
      options.maxInFlightBatches,
      BEHAVIOR_ANALYTICS_MAX_IN_FLIGHT_BATCHES,
      100_000,
    ),
  };
}

function dayParts(timestamp: number): { day: string; dayMs: number } | null {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return null;
  const date = new Date(timestamp);
  const dayMs = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
  return { day: new Date(dayMs).toISOString().slice(0, 10), dayMs };
}

function isValidDay(day: string): boolean {
  const match = DAY_PATTERN.exec(day);
  if (!match) return false;
  const parsed = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  );
  return (
    Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === day
  );
}

function preparedPath(
  secret: string,
  serverId: string,
  rawPath: string,
): PreparedPath {
  const path = normalizePath(rawPath).normalized;
  return {
    d: digest(secret, "behavior-analytics-path", `${serverId}\u0000${path}`),
    p: path,
  };
}

function dayFor(
  map: Map<string, PreparedDay>,
  timestamp: number,
): PreparedDay | null {
  const parts = dayParts(timestamp);
  if (!parts) return null;
  const existing = map.get(parts.day);
  if (existing) return existing;
  const created: PreparedDay = {
    ...parts,
    pageViews: 0,
    pages: new Map(),
    transitions: new Map(),
    clicks: new Map(),
  };
  map.set(parts.day, created);
  return created;
}

function pageFor(day: PreparedDay, path: PreparedPath): PreparedPage {
  const existing = day.pages.get(path.d);
  if (existing) return existing;
  const created: PreparedPage = {
    ...path,
    v: 0,
    dw: 0,
    mw: 0,
    ss: 0,
    sc: 0,
    lp: 0,
  };
  day.pages.set(path.d, created);
  return created;
}

function validEvent(event: BehaviorClientEvent): boolean {
  return Boolean(
    event &&
    typeof event === "object" &&
    BEHAVIOR_EVENT_TYPE_SET.has(event.type) &&
    event.data &&
    typeof event.data.path === "string",
  );
}

function prepareBatch(
  batch: BehaviorClientBatchPayload,
  secret: string,
  serverId: string,
): PreparedBatch | null {
  if (
    !batch ||
    batch.version !== BEHAVIOR_PROTOCOL_VERSION ||
    !isValidBehaviorSeq(batch.seq) ||
    !Array.isArray(batch.events) ||
    batch.events.length > BEHAVIOR_MAX_EVENTS_PER_BATCH
  ) {
    return null;
  }

  const days = new Map<string, PreparedDay>();
  const activity: PreparedActivity[] = [];

  for (const event of batch.events) {
    if (!validEvent(event)) continue;
    const timestamp = Date.parse(event.timestamp);
    const day = dayFor(days, timestamp);
    if (!day) continue;
    const path = preparedPath(secret, serverId, event.data.path);
    activity.push({
      ...path,
      t: timestamp,
      day: day.day,
      dayMs: day.dayMs,
      pv: event.type === "page_view",
    });
    const page = pageFor(day, path);

    if (event.type === "page_view") {
      day.pageViews++;
      page.v++;
    }

    if (
      typeof event.data.dwellMs === "number" &&
      Number.isSafeInteger(event.data.dwellMs) &&
      event.data.dwellMs >= 0 &&
      event.data.dwellMs <= BEHAVIOR_MAX_DWELL_MS
    ) {
      page.dw += event.data.dwellMs;
      page.mw = Math.max(page.mw, event.data.dwellMs);
    }

    if (
      typeof event.data.scrollDepth === "number" &&
      Number.isSafeInteger(event.data.scrollDepth) &&
      event.data.scrollDepth >= 0 &&
      event.data.scrollDepth <= BEHAVIOR_MAX_SCROLL_DEPTH
    ) {
      page.ss += event.data.scrollDepth;
      page.sc++;
    }
    if (event.data.longPause === true) page.lp++;

    if (
      event.type === "transition" &&
      typeof event.data.referrerPath === "string"
    ) {
      const source = preparedPath(secret, serverId, event.data.referrerPath);
      const key = `${source.d}:${path.d}`;
      const transition = day.transitions.get(key) ?? {
        sd: source.d,
        sp: source.p,
        dd: path.d,
        dp: path.p,
        c: 0,
      };
      transition.c++;
      day.transitions.set(key, transition);
    }

    if (event.type === "click") {
      const label =
        sanitizeElementLabel(event.data.elementLabel).sanitized ?? "other";
      const labelDigest = digest(secret, "behavior-analytics-label", label);
      const key = `${path.d}:${labelDigest}`;
      const click = day.clicks.get(key) ?? {
        pd: path.d,
        pp: path.p,
        ld: labelDigest,
        l: label,
        c: 0,
        rc: 0,
      };
      click.c++;
      if (event.data.rageClick === true) click.rc++;
      day.clicks.set(key, click);
    }
  }

  activity.sort((a, b) => a.t - b.t);
  const serializedDays = [...days.values()]
    .filter((day) => {
      const activityCount = activity.filter(
        (item) => item.day === day.day,
      ).length;
      return activityCount > 0;
    })
    .sort((a, b) => a.dayMs - b.dayMs);
  if (activity.length === 0) return { days: [], activity: [] };
  return { days: serializedDays, activity };
}

function luaDays(days: readonly PreparedDay[]): string {
  return JSON.stringify(
    days.map((day) => ({
      day: day.day,
      dayMs: day.dayMs,
      pageViews: day.pageViews,
      pages: [...day.pages.values()],
      transitions: [...day.transitions.values()],
      clicks: [...day.clicks.values()],
    })),
  );
}

function excludedResult(reason: string): BehaviorAggregationResult {
  return { status: "excluded", aggregated: false, reason };
}

export async function aggregateBehaviorBatch(
  input: AggregateBehaviorBatchInput,
  options: BehaviorAggregationStoreOptions = {},
): Promise<BehaviorAggregationResult> {
  try {
    if (!input || typeof input !== "object") {
      return {
        status: "invalid_input",
        aggregated: false,
        reason: "Aggregation input is missing.",
      };
    }
    if (!input.settings?.enableBehaviorTracking)
      return excludedResult("Behavior tracking is disabled.");
    if (input.simulation === true)
      return excludedResult("Simulation traffic is excluded.");
    if (input.decision !== "ALLOW")
      return excludedResult("Only final ALLOW traffic is eligible.");
    if (input.decisiveExclusion === true)
      return excludedResult("Decisive exclusion evidence is present.");
    if (
      typeof input.behaviorScore !== "number" ||
      !Number.isFinite(input.behaviorScore)
    ) {
      return excludedResult("No behavior suspicion score is available.");
    }
    const threshold =
      typeof input.exclusionScoreThreshold === "number" &&
      Number.isFinite(input.exclusionScoreThreshold)
        ? Math.min(1, Math.max(0, input.exclusionScoreThreshold))
        : BEHAVIOR_ANALYTICS_DEFAULT_EXCLUSION_SCORE;
    if (
      input.behaviorScore < 0 ||
      input.behaviorScore > 1 ||
      input.behaviorScore > threshold
    ) {
      return excludedResult(
        "Behavior suspicion exceeds the analytics threshold.",
      );
    }
    if (
      typeof input.visitorId !== "string" ||
      input.visitorId === "" ||
      input.visitorId.length > 256
    ) {
      return {
        status: "invalid_input",
        aggregated: false,
        reason: "Trusted visitor identity is required.",
      };
    }

    const ctx = context(input.serverId, {
      ...options,
      retentionDays:
        options.retentionDays ?? input.settings.behaviorRetentionDays,
    });
    if ("error" in ctx) {
      return {
        status: ctx.error,
        aggregated: false,
        reason: "Analytics storage cannot be derived safely.",
      };
    }
    const prepared = prepareBatch(input.batch, ctx.secret, input.serverId);
    if (prepared === null) {
      return {
        status: "invalid_input",
        aggregated: false,
        reason: "Behavior batch is invalid.",
      };
    }
    if (prepared.activity.length === 0) {
      return {
        status: "empty",
        aggregated: false,
        reason: "Behavior batch has no valid events.",
      };
    }

    const visitorDigest = digest(
      ctx.secret,
      "behavior-analytics-visitor",
      `${input.serverId}\u0000${input.visitorId}`,
    );
    const batchDigest = digest(
      ctx.secret,
      "behavior-analytics-batch",
      `${input.serverId}\u0000${input.visitorId}\u0000${input.batch.seq}`,
    );
    const otherDigest = digest(
      ctx.secret,
      "behavior-analytics-path",
      `${input.serverId}\u0000${BEHAVIOR_ANALYTICS_OTHER_PATH}`,
    );
    const otherLabelDigest = digest(
      ctx.secret,
      "behavior-analytics-label",
      "other",
    );
    const visits = input.similarityCommittedVisits;
    const returning =
      typeof visits === "number" && Number.isSafeInteger(visits) && visits > 0;
    const dedupTtl = Math.max(7 * 86_400, ctx.retentionSeconds);

    const raw = await ctx.redis.eval(
      AGGREGATE_LUA,
      5,
      `${ctx.base}:dedup:${batchDigest}`,
      `${ctx.base}:capacity`,
      `${ctx.base}:session:${visitorDigest}`,
      `${ctx.base}:sessions`,
      `${ctx.base}:pending`,
      ctx.now,
      dedupTtl,
      ctx.retentionSeconds,
      ctx.maxDynamicKeys,
      ctx.base,
      visitorDigest,
      BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS,
      BEHAVIOR_ANALYTICS_SESSION_PAGE_LIMIT,
      luaDays(prepared.days),
      JSON.stringify(prepared.activity),
      returning ? "1" : "0",
      otherDigest,
      BEHAVIOR_ANALYTICS_OTHER_PATH,
      otherLabelDigest,
      BEHAVIOR_ANALYTICS_MAX_PATHS,
      BEHAVIOR_ANALYTICS_MAX_TRANSITIONS,
      BEHAVIOR_ANALYTICS_MAX_CLICKS,
      MAX_COUNTER,
      SESSION_STATE_TTL_SECONDS,
    );
    const status = Array.isArray(raw) ? String(raw[0]) : "";
    if (
      status === "aggregated" ||
      status === "duplicate" ||
      status === "capacity_exceeded"
    ) {
      return {
        status,
        aggregated: status === "aggregated",
        reason:
          status === "aggregated"
            ? "Behavior batch aggregated."
            : status === "duplicate"
              ? "Behavior batch was already aggregated."
              : "Analytics key capacity is exhausted.",
      };
    }
    return {
      status: "redis_unavailable",
      aggregated: false,
      reason: "Unexpected analytics storage response.",
    };
  } catch (err) {
    console.error("[BEHAVIOR AGGREGATOR] Lua eval error:", err);
    return {
      status: "redis_unavailable",
      aggregated: false,
      reason: "Analytics storage is unavailable.",
    };
  }
}

export async function finalizeIdleBehaviorSessions(
  input: FinalizeIdleBehaviorSessionsInput,
): Promise<FinalizeIdleBehaviorSessionsResult> {
  const empty = {
    examined: 0,
    finalized: 0,
    active: 0,
    missing: 0,
    corrupted: 0,
  };
  try {
    if (!input || typeof input !== "object")
      return { status: "invalid_input", ...empty };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error, ...empty };
    const limit = positiveInteger(input.limit, 100, 1000);
    const cutoff = ctx.now - BEHAVIOR_ANALYTICS_SESSION_TIMEOUT_MS;
    const indexKey = `${ctx.base}:sessions`;
    const members = await ctx.redis.zrangebyscore(
      indexKey,
      "-inf",
      cutoff,
      "LIMIT",
      0,
      limit,
    );
    const result = { ...empty, examined: members.length };
    const finalized = await Promise.all(
      members.map(async (visitorDigest) => {
        const raw = await ctx.redis.eval(
          FINALIZE_IDLE_LUA,
          4,
          `${ctx.base}:session:${visitorDigest}`,
          indexKey,
          `${ctx.base}:pending`,
          `${ctx.base}:capacity`,
          visitorDigest,
          cutoff,
          ctx.retentionSeconds,
          ctx.base,
          MAX_COUNTER,
        );
        return Array.isArray(raw) ? String(raw[0]) : "corrupted";
      }),
    );
    for (const status of finalized) {
      if (status === "finalized") result.finalized++;
      else if (status === "active") result.active++;
      else if (status === "missing") result.missing++;
      else result.corrupted++;
    }
    return { status: "completed", ...result };
  } catch {
    return { status: "redis_unavailable", ...empty };
  }
}

function validBatchId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function batchKeys(
  base: string,
  batchId: string,
): {
  manifest: string;
  snapshot: string;
  payload: string;
} {
  const prefix = `${base}:batch:${batchId}`;
  return {
    manifest: `${prefix}:manifest`,
    snapshot: `${prefix}:snapshot`,
    payload: `${prefix}:payload`,
  };
}

function numericField(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function validBackendPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 512 &&
    value.startsWith("/") &&
    !/[\s?#\u0000-\u001f\u007f]/.test(value)
  );
}

function emptyPage(path: string): {
  path: string;
  pageViews: number;
  totalDwellMs: number;
  maxDwellMs: number;
  entryCount: number;
  exitCount: number;
  totalScrollDepth: number;
  scrollSampleCount: number;
  longPauseCount: number;
} {
  return {
    path,
    pageViews: 0,
    totalDwellMs: 0,
    maxDwellMs: 0,
    entryCount: 0,
    exitCount: 0,
    totalScrollDepth: 0,
    scrollSampleCount: 0,
    longPauseCount: 0,
  };
}

async function buildClaimedBatch(
  ctx: AnalyticsContext,
  batchId: string,
): Promise<BehaviorClaimedAggregationBatch | null> {
  const keys = batchKeys(ctx.base, batchId);
  const manifest = await ctx.redis.hgetall(keys.manifest);
  const trackingId = manifest.trackingId;
  const day = manifest.day;
  const createdAt = numericField(manifest.createdAt);
  const uniqueDelta = numericField(manifest.uniqueDelta);
  if (
    !trackingId ||
    !TRACKING_ID_PATTERN.test(trackingId) ||
    !day ||
    !isValidDay(day) ||
    createdAt === null ||
    uniqueDelta === null ||
    uniqueDelta > BACKEND_MAX_COUNTER
  )
    return null;

  const storedPayload = await ctx.redis.get(keys.payload);
  if (storedPayload !== null) {
    try {
      const parsed = JSON.parse(storedPayload) as BehaviorIngestBatchPayload;
      if (
        parsed.idempotencyKey === batchId &&
        parsed.trackingId === trackingId &&
        parsed.day === day
      ) {
        return {
          batchId,
          serverId: "",
          trackingId,
          day,
          createdAt,
          payload: parsed,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  const [snapshot, pathRegistry, transitionRegistry, clickRegistry] =
    await Promise.all([
      ctx.redis.hgetall(keys.snapshot),
      ctx.redis.hgetall(`${ctx.base}:day:${day}:paths`),
      ctx.redis.hgetall(`${ctx.base}:day:${day}:transition-paths`),
      ctx.redis.hgetall(`${ctx.base}:day:${day}:click-paths`),
    ]);

  const daily: Record<string, number> = {};
  const pages = new Map<string, ReturnType<typeof emptyPage>>();
  const transitions = new Map<
    string,
    { sourcePath: string; destinationPath: string; transitionCount: number }
  >();
  const clicks = new Map<
    string,
    {
      path: string;
      elementLabel: string;
      clickCount: number;
      rageClickCount: number;
    }
  >();

  for (const [field, rawValue] of Object.entries(snapshot)) {
    const value = numericField(rawValue);
    if (value === null) return null;
    const parts = field.split(":");
    if (parts.length === 2 && parts[0] === "d") {
      daily[parts[1] as string] = value;
      continue;
    }
    if (parts.length === 3 && parts[0] === "p") {
      const path = pathRegistry[parts[1] as string];
      if (!validBackendPath(path)) return null;
      const page = pages.get(path) ?? emptyPage(path);
      const metric = parts[2] as keyof Omit<BehaviorIngestPageMetrics, "path">;
      if (!(metric in page)) return null;
      (page as unknown as Record<string, string | number>)[metric] = value;
      pages.set(path, page);
      continue;
    }
    if (
      parts.length === 4 &&
      parts[0] === "t" &&
      parts[3] === "transitionCount"
    ) {
      const pair = `${parts[1]}:${parts[2]}`;
      const rawPaths = transitionRegistry[pair];
      if (!rawPaths) return null;
      const parsed = JSON.parse(rawPaths) as { s?: unknown; d?: unknown };
      if (
        !validBackendPath(parsed.s) ||
        !validBackendPath(parsed.d) ||
        value < 1
      )
        return null;
      transitions.set(pair, {
        sourcePath: parsed.s,
        destinationPath: parsed.d,
        transitionCount: value,
      });
      continue;
    }
    if (
      parts.length === 4 &&
      parts[0] === "c" &&
      (parts[3] === "clickCount" || parts[3] === "rageClickCount")
    ) {
      const pair = `${parts[1]}:${parts[2]}`;
      const rawPaths = clickRegistry[pair];
      if (!rawPaths) return null;
      const parsed = JSON.parse(rawPaths) as { p?: unknown; l?: unknown };
      if (
        !validBackendPath(parsed.p) ||
        typeof parsed.l !== "string" ||
        parsed.l.length < 1 ||
        parsed.l.length > 200 ||
        /[\u0000-\u001f\u007f]/.test(parsed.l)
      )
        return null;
      const click = clicks.get(pair) ?? {
        path: parsed.p,
        elementLabel: parsed.l,
        clickCount: 0,
        rageClickCount: 0,
      };
      click[parts[3]] = value;
      clicks.set(pair, click);
      continue;
    }
    return null;
  }

  if (uniqueDelta > 0 || Object.keys(daily).length > 0)
    daily.uniqueVisitorCount = uniqueDelta;
  const pageList = [...pages.values()].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const transitionList = [...transitions.values()].sort((a, b) =>
    `${a.sourcePath}\u0000${a.destinationPath}`.localeCompare(
      `${b.sourcePath}\u0000${b.destinationPath}`,
    ),
  );
  const clickList = [...clicks.values()].sort((a, b) =>
    `${a.path}\u0000${a.elementLabel}`.localeCompare(
      `${b.path}\u0000${b.elementLabel}`,
    ),
  );
  if (
    pageList.length > BEHAVIOR_ANALYTICS_MAX_PATHS ||
    transitionList.length > BEHAVIOR_ANALYTICS_MAX_TRANSITIONS ||
    clickList.length > BEHAVIOR_ANALYTICS_MAX_CLICKS
  )
    return null;

  for (const page of pageList) {
    if (
      page.pageViews > BACKEND_MAX_COUNTER ||
      page.entryCount > BACKEND_MAX_COUNTER ||
      page.exitCount > BACKEND_MAX_COUNTER ||
      page.scrollSampleCount > BACKEND_MAX_COUNTER ||
      page.longPauseCount > BACKEND_MAX_COUNTER ||
      page.totalDwellMs > BACKEND_MAX_DWELL_TOTAL ||
      page.maxDwellMs > BEHAVIOR_MAX_DWELL_MS ||
      page.totalScrollDepth > page.scrollSampleCount * 100
    )
      return null;
  }
  for (const click of clickList) {
    if (
      click.clickCount > BACKEND_MAX_COUNTER ||
      click.rageClickCount > BACKEND_MAX_COUNTER ||
      click.rageClickCount > click.clickCount
    )
      return null;
  }
  if (
    Object.values(daily).some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    )
  )
    return null;
  if (
    (daily.totalSessionDurationMs ?? 0) > BACKEND_MAX_DWELL_TOTAL ||
    ((daily.totalSessionDurationMs ?? 0) > 0 &&
      (daily.sessionDurationCount ?? 0) === 0)
  )
    return null;

  const payload: BehaviorIngestBatchPayload = {
    trackingId,
    idempotencyKey: batchId,
    day,
    ...(Object.keys(daily).length > 0 ? { daily } : {}),
    pages: pageList,
    transitions: transitionList,
    clicks: clickList,
  };
  if (
    !payload.daily &&
    pageList.length === 0 &&
    transitionList.length === 0 &&
    clickList.length === 0
  )
    return null;
  await ctx.redis.set(
    keys.payload,
    JSON.stringify(payload),
    "EX",
    ctx.retentionSeconds,
  );
  return { batchId, serverId: "", trackingId, day, createdAt, payload };
}

function withServerId(
  batch: BehaviorClaimedAggregationBatch,
  serverId: string,
): BehaviorClaimedAggregationBatch {
  return { ...batch, serverId };
}

export async function claimBehaviorAggregationBatch(
  input: ClaimBehaviorAggregationInput,
): Promise<ClaimBehaviorAggregationResult> {
  try {
    if (
      !input ||
      typeof input !== "object" ||
      !TRACKING_ID_PATTERN.test(input.trackingId) ||
      (input.day !== undefined && !isValidDay(input.day))
    )
      return { status: "invalid_input" };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error };
    const batchId = randomUUID();
    const keys = batchKeys(ctx.base, batchId);
    const raw = await ctx.redis.eval(
      CLAIM_LUA,
      2,
      `${ctx.base}:pending`,
      `${ctx.base}:inflight`,
      ctx.base,
      batchId,
      input.day ?? "",
      ctx.now,
      ctx.retentionSeconds,
      ctx.maxInFlightBatches,
      BACKEND_MAX_COUNTER,
      BACKEND_MAX_DWELL_TOTAL,
      input.trackingId,
      BEHAVIOR_MAX_DWELL_MS,
      MAX_COUNTER,
    );
    const status = Array.isArray(raw) ? String(raw[0]) : "";
    if (
      status === "empty" ||
      status === "capacity_exceeded" ||
      status === "invalid_state"
    )
      return { status };
    if (status !== "claimed") return { status: "redis_unavailable" };
    const batch = await buildClaimedBatch(ctx, batchId);
    if (!batch) return { status: "invalid_state" };
    return { status: "claimed", batch: withServerId(batch, input.serverId) };
  } catch {
    return { status: "redis_unavailable" };
  }
}

export async function getBehaviorAggregationBatch(
  input: BehaviorAggregationBatchLookup,
): Promise<GetBehaviorAggregationResult> {
  try {
    if (!input || typeof input !== "object" || !validBatchId(input.batchId))
      return { status: "invalid_input" };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error };
    const keys = batchKeys(ctx.base, input.batchId);
    const manifest = await ctx.redis.hgetall(keys.manifest);
    if (Object.keys(manifest).length === 0) return { status: "not_found" };
    const batch = await buildClaimedBatch(ctx, input.batchId);
    return batch
      ? { status: "found", batch: withServerId(batch, input.serverId) }
      : { status: "invalid_state" };
  } catch {
    return { status: "redis_unavailable" };
  }
}

export async function listBehaviorAggregationBatches(
  input: ListBehaviorAggregationInput,
): Promise<ListBehaviorAggregationResult> {
  try {
    if (!input || typeof input !== "object") return { status: "invalid_input" };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error };
    const limit = positiveInteger(input.limit, 100, 1000);
    const ids = await ctx.redis.zrange(`${ctx.base}:inflight`, 0, limit - 1);
    const batches: BehaviorClaimedAggregationBatch[] = [];
    for (const batchId of ids) {
      if (!validBatchId(batchId)) continue;
      const batch = await buildClaimedBatch(ctx, batchId);
      if (batch) batches.push(withServerId(batch, input.serverId));
    }
    return { status: "completed", batches };
  } catch {
    return { status: "redis_unavailable" };
  }
}

export async function acknowledgeBehaviorAggregationBatch(
  input: BehaviorAggregationBatchLookup,
): Promise<AcknowledgeBehaviorAggregationResult> {
  try {
    if (!input || typeof input !== "object" || !validBatchId(input.batchId))
      return { status: "invalid_input" };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error };
    const keys = batchKeys(ctx.base, input.batchId);
    const raw = await ctx.redis.eval(
      ACKNOWLEDGE_LUA,
      4,
      keys.manifest,
      keys.snapshot,
      keys.payload,
      `${ctx.base}:inflight`,
      input.batchId,
    );
    return { status: Number(raw) === 1 ? "acknowledged" : "not_found" };
  } catch {
    return { status: "redis_unavailable" };
  }
}

export async function retainBehaviorAggregationBatch(
  input: BehaviorAggregationBatchLookup,
): Promise<GetBehaviorAggregationResult> {
  try {
    if (!input || typeof input !== "object" || !validBatchId(input.batchId))
      return { status: "invalid_input" };
    const ctx = context(input.serverId, input);
    if ("error" in ctx) return { status: ctx.error };
    const keys = batchKeys(ctx.base, input.batchId);
    const raw = await ctx.redis.eval(
      RETAIN_LUA,
      5,
      keys.manifest,
      keys.snapshot,
      keys.payload,
      `${ctx.base}:inflight`,
      `${ctx.base}:pending`,
      ctx.base,
      ctx.retentionSeconds,
    );
    if (Number(raw) !== 1) return { status: "not_found" };
    const batch = await buildClaimedBatch(ctx, input.batchId);
    return batch
      ? { status: "found", batch: withServerId(batch, input.serverId) }
      : { status: "invalid_state" };
  } catch {
    return { status: "redis_unavailable" };
  }
}
