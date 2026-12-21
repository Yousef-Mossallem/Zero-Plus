// gateway/src/behavior/similarity.ts
// ==================================================================
// Zero Plus Gateway - Historical Behavioral Similarity (Step 45)
// ------------------------------------------------------------------
// Maintains a privacy-preserving historical behavioral profile per
// visitor, isolated per server, and compares an incoming behavior
// batch against that profile.
//
// Architectural boundaries:
//   - Comparison NEVER writes. The historical profile is updated only
//     by the explicitly exported commit function, after the final
//     security decision, so challenged or blocked traffic can never
//     train a visitor's baseline.
//   - No second visitor identity system. `visitorId` must be the
//     identity resolved by timeline.ts (Step 43).
//   - No pipeline integration, no database, no background work.
//   - No raw IP, raw User-Agent, raw visitor/tracking/session id, and
//     no raw payload or event points are ever stored, logged, or
//     returned. Stored identifiers are keyed HMAC digests only.
//   - Churn state is doubly bounded: at most 64 members per source and
//     at most BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER active
//     sources per server, enforced atomically in one Lua script.
//     Capacity exhaustion skips the observation and is never reported
//     as suspicious or as a Redis outage.
//
// Secret rotation:
//   Profile and churn keys are derived with a keyed HMAC over the
//   Gateway clearance secret. Rotating that secret deliberately makes
//   every previously stored profile unreachable through the newly
//   derived keys. No migration or recovery is implemented, by design.
// ==================================================================

import { createHash, createHmac } from "node:crypto";

import {
  BEHAVIOR_MAX_DWELL_MS,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_SCROLL_DEPTH,
} from "./contract.js";
import {
  BEHAVIOR_METRIC_IDS,
  BEHAVIOR_TIME_TOLERANCES,
  type BehaviorMetricId,
} from "./thresholds.js";
import {
  BEHAVIOR_FEATURE_SCHEMA_VERSION,
  type BehaviorFeatureId,
  type BehaviorFeatures,
  type BehaviorSimilarityAssessment,
} from "./signals.js";
import { config } from "../config.js";
import {
  BEHAVIOR_VISITOR_TTL_SECONDS,
  getBehaviorVisitorProfile,
  getRedis,
  upsertBehaviorVisitorProfile,
} from "../services/redis.client.js";
import type { DecisionAction } from "../types/index.js";

// ======================================================
// 1. Constants
// ======================================================

/** Bumped whenever the stored profile shape or meaning changes. */
export const BEHAVIOR_SIMILARITY_PROFILE_SCHEMA_VERSION = 1 as const;

/** Applied by the Step 38 visitor upsert; re-stated for callers. */
export const BEHAVIOR_SIMILARITY_PROFILE_TTL_SECONDS =
  BEHAVIOR_VISITOR_TTL_SECONDS;

/** Retained quantized fingerprints per visitor. Hard bound. */
export const BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS = 5;

/** Churn observation window (10 minutes). */
export const BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS = 10 * 60 * 1000;

/** Hard bound on retained per-source churn members. */
export const BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS = 64;

/**
 * Hard bound on distinct active churn sources tracked per server inside
 * the churn window. Bounds the number of churn Redis keys a server can
 * accumulate: at most this many (server, IP, UA) sources can exist
 * concurrently. Legitimate traffic stays far below this; exhaustion is
 * benign and never produces a suspicious signal.
 */
export const BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER = 1000;

/**
 * Distinct new visitor identities from one source inside the window
 * before churn is reported at all. Deliberately permissive: shared
 * networks legitimately produce several new identities.
 * Provisional - recalibrate at BEHAVIOR_THRESHOLD_CALIBRATION_STEP.
 */
export const BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT = 5;

/** Churn is a weak signal by contract and can never be decisive. */
export const BEHAVIOR_SIMILARITY_CHURN_EVIDENCE_STRENGTH = "weak" as const;

/** Comparable dimensions required before any distance is meaningful. */
export const BEHAVIOR_SIMILARITY_MIN_COMPARABLE_DIMENSIONS = 3;

/** Committed visits required before a radical change may be reported. */
export const BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE = 3;

/**
 * Mean normalized distance (in historical standard deviations) at or
 * above which a stable-device, stable-User-Agent visitor is reported
 * as radically changed. 3 sigma is the conventional substantial-
 * deviation boundary. Provisional - recalibrate at
 * BEHAVIOR_THRESHOLD_CALIBRATION_STEP.
 */
export const BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE = 3;

/**
 * Per-dimension ceiling on the normalized distance, so one noisy
 * metric cannot dominate the aggregate.
 */
export const BEHAVIOR_SIMILARITY_MAX_DIMENSION_Z = 10;

/**
 * Variance floor, expressed as a share of the historical mean
 * magnitude. Without a floor, tiny natural variations produce
 * artificially enormous normalized distances.
 * Provisional - recalibrate at BEHAVIOR_THRESHOLD_CALIBRATION_STEP.
 */
export const BEHAVIOR_SIMILARITY_RELATIVE_STD_DEV_FLOOR = 0.05;

/** Variance floor for metrics with no dedicated project tolerance. */
export const BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR = 1;

/** Maximum accepted normalized User-Agent length. */
export const BEHAVIOR_SIMILARITY_MAX_USER_AGENT_LENGTH = 512;

/** Width of every stored keyed digest (hex characters). */
const DIGEST_LENGTH = 32;

/** Redis hash field carrying the serialized profile. */
const PROFILE_FIELD = "similarityProfile";

const OUTPUT_PRECISION = 6;

/** Every decision the shared contract can produce. */
const KNOWN_DECISION_ACTIONS = [
  "ALLOW",
  "RATE_LIMIT",
  "CHALLENGE",
  "BLOCK",
] as const satisfies readonly DecisionAction[];

/**
 * Outcomes whose traffic may train a visitor's historical profile.
 * BLOCK and CHALLENGE are deliberately excluded.
 */
export const BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS: ReadonlySet<string> =
  new Set<string>(["ALLOW", "RATE_LIMIT"]);

// ======================================================
// 2. Metric Specifications
// ======================================================

interface BehaviorSimilarityMetricSpec {
  readonly featureId: BehaviorFeatureId;
  readonly min: number;
  readonly max: number;
  /** Absolute minimum standard deviation used as the variance floor. */
  readonly minStdDev: number;
}

const METRIC_SPECS: Readonly<
  Record<BehaviorMetricId, BehaviorSimilarityMetricSpec>
> = Object.freeze({
  dwellMs: Object.freeze({
    featureId: "dwellMs",
    min: 0,
    max: BEHAVIOR_MAX_DWELL_MS,
    minStdDev: BEHAVIOR_TIME_TOLERANCES.dwellRoundingToleranceMs,
  }),
  pageViewIntervalMs: Object.freeze({
    featureId: "pageViewIntervalMs",
    min: 0,
    max: BEHAVIOR_MAX_DWELL_MS,
    minStdDev: BEHAVIOR_TIME_TOLERANCES.intervalJitterToleranceMs,
  }),
  clickIntervalMs: Object.freeze({
    featureId: "clickIntervalMs",
    min: 0,
    max: BEHAVIOR_MAX_DWELL_MS,
    minStdDev: BEHAVIOR_TIME_TOLERANCES.intervalJitterToleranceMs,
  }),
  scrollDepthPercent: Object.freeze({
    featureId: "scrollDepthPercent",
    min: 0,
    max: BEHAVIOR_MAX_SCROLL_DEPTH,
    minStdDev: BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR,
  }),
  clicksPerPage: Object.freeze({
    featureId: "clicksPerPage",
    min: 0,
    max: BEHAVIOR_MAX_EVENTS_PER_BATCH,
    minStdDev: BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR,
  }),
  rageClickCountPerPage: Object.freeze({
    featureId: "rageClickCountPerPage",
    min: 0,
    max: BEHAVIOR_MAX_EVENTS_PER_BATCH,
    minStdDev: BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR,
  }),
  longPauseCountPerSession: Object.freeze({
    featureId: "longPauseCountPerSession",
    min: 0,
    max: BEHAVIOR_MAX_EVENTS_PER_BATCH,
    minStdDev: BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR,
  }),
  eventsPerBatch: Object.freeze({
    featureId: "eventsPerBatch",
    min: 0,
    max: BEHAVIOR_MAX_EVENTS_PER_BATCH,
    minStdDev: BEHAVIOR_SIMILARITY_UNIT_STD_DEV_FLOOR,
  }),
});

// ======================================================
// 3. Public Types
// ======================================================

/** Welford accumulator for one metric. */
export interface BehaviorSimilarityMetricState {
  readonly n: number;
  readonly mean: number;
  readonly m2: number;
}

/** Everything persisted for one visitor. Contains no raw identifiers. */
export interface BehaviorSimilarityProfile {
  readonly v: typeof BEHAVIOR_SIMILARITY_PROFILE_SCHEMA_VERSION;
  readonly visits: number;
  readonly lastSeq: number;
  readonly stats: Readonly<
    Partial<Record<BehaviorMetricId, BehaviorSimilarityMetricState>>
  >;
  readonly deviceCategory: string | null;
  readonly userAgentDigest: string | null;
  readonly fingerprints: readonly string[];
}

export interface BehaviorSimilarityDimensionComparison {
  readonly metricId: BehaviorMetricId;
  readonly current: number;
  readonly historicalMean: number;
  readonly historicalStdDev: number;
  readonly appliedStdDevFloor: number;
  readonly normalizedDistance: number;
}

export interface BehaviorSimilarityChurnSignal {
  readonly available: boolean;
  readonly unavailableReason:
    | "missing_trusted_ip"
    | "missing_user_agent"
    | "missing_secret"
    | "redis_unavailable"
    | null;
  /** Distinct new visitor identities from this source inside the window. */
  readonly newVisitorCount: number;
  readonly windowMs: number;
  readonly suspicious: boolean;
  /** Always 'weak' or 'none'. Never decisive. */
  readonly strength: "none" | "weak";
}

export type BehaviorSimilarityErrorReason =
  | "invalid_input"
  | "invalid_profile"
  | "missing_secret"
  | "redis_unavailable"
  | "capacity_exceeded";

/**
 * Step 44 contract fields plus the evidence this module can support.
 * Structurally assignable to BehaviorSimilarityAssessment.
 */
export interface BehaviorSimilarityResult extends BehaviorSimilarityAssessment {
  readonly outcome: "ok" | "error";
  readonly errorReason: BehaviorSimilarityErrorReason | null;
  readonly profileState: "missing" | "present" | "invalid" | "unknown";
  readonly committedVisits: number;
  readonly fingerprint: string | null;
  readonly distance: number | null;
  readonly comparedDimensions: readonly BehaviorSimilarityDimensionComparison[];
  readonly radicalChange: boolean;
  readonly churn: BehaviorSimilarityChurnSignal;
  readonly reason: string;
}

export interface BehaviorSimilarityAssessInput {
  readonly serverId: string;
  /** Identity resolved by timeline.ts. Never a client-chosen value. */
  readonly visitorId: string;
  readonly features: BehaviorFeatures;
  /**
   * Gateway-trusted client IP. Never read from an arbitrary request
   * header inside this module; a missing value disables churn.
   */
  readonly trustedIp?: string | null;
  readonly userAgent?: string | null;
  /** Only from an existing reliable classifier. Never invented here. */
  readonly deviceCategory?: string | null;
  /** Injected for deterministic testing. */
  readonly now?: number;
}

export type BehaviorSimilarityCommitStatus =
  | "committed"
  | "skipped_ineligible_decision"
  | "skipped_duplicate_sequence"
  | "skipped_stale_sequence"
  | "invalid_input"
  | "invalid_profile"
  | "missing_secret"
  | "redis_unavailable"
  | "capacity_exceeded";

export interface BehaviorSimilarityCommitInput extends BehaviorSimilarityAssessInput {
  readonly decision: DecisionAction;
}

/**
 * Outcome of the churn observation attempt on a new profile commit.
 * `capacity_exhausted` (per-server churn source limit reached) is
 * deliberately distinct from `redis_unavailable`: it is a benign,
 * expected condition that must never be reported or treated as a
 * Redis outage or as suspicious behavior.
 */
export type BehaviorSimilarityChurnRecordState =
  "recorded" | "capacity_exhausted" | "redis_unavailable" | "not_applicable";

export interface BehaviorSimilarityCommitResult {
  readonly status: BehaviorSimilarityCommitStatus;
  readonly committed: boolean;
  readonly createdNewProfile: boolean;
  readonly visits: number;
  readonly ttlSeconds: number;
  readonly churnRecorded: boolean;
  readonly churnRecordState: BehaviorSimilarityChurnRecordState;
  readonly reason: string;
}

export interface BehaviorSimilarityKeyParts {
  readonly serverDigest: string;
  readonly profileDigest: string;
}

export interface BehaviorSimilarityFingerprint {
  readonly fingerprint: string | null;
  /** Quantized dimensions actually present in the batch. */
  readonly coverage: number;
}

// ======================================================
// 4. Numeric Helpers
// ======================================================

function round(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** OUTPUT_PRECISION;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value)
  );
}

/**
 * Integer base-2 logarithm of the floored value.
 * Deliberately avoids Math.log2 so quantization is bit-identical on
 * every platform.
 */
function coarseBucket(value: number): number {
  let remaining = Math.floor(value);
  let bucket = 0;
  while (remaining >= 2) {
    remaining = Math.floor(remaining / 2);
    bucket++;
  }
  return bucket;
}

// ======================================================
// 5. Secret, Digests, and Key Derivation
// ======================================================

/**
 * Returns the configured secret, or null when it is absent.
 * There is deliberately no insecure fallback.
 */
function readSecret(): string | null {
  const secret: unknown = config?.clearance?.secret;
  return isNonEmptyString(secret) ? secret : null;
}

function keyedDigest(secret: string, domain: string, value: string): string {
  return createHmac("sha256", secret)
    .update(`${domain}\u0000${value}`, "utf8")
    .digest("hex")
    .slice(0, DIGEST_LENGTH);
}

/**
 * Derives the Redis key components for one visitor profile.
 *
 * Server identity participates in BOTH components, so two servers with
 * an identical visitor identifier produce completely separate keys, and
 * neither the raw server id nor the raw visitor id appears in Redis.
 *
 * Returns null when the secret is unavailable. Never falls back to an
 * unkeyed digest.
 */
export function deriveBehaviorSimilarityKeyParts(
  serverId: string,
  visitorId: string,
): BehaviorSimilarityKeyParts | null {
  const secret = readSecret();
  if (secret === null) return null;
  if (!isNonEmptyString(serverId) || !isNonEmptyString(visitorId)) return null;

  return {
    serverDigest: keyedDigest(secret, "behavior-similarity-server", serverId),
    profileDigest: keyedDigest(
      secret,
      "behavior-similarity-visitor",
      `${serverId}\u0000${visitorId}`,
    ),
  };
}

/**
 * Conservative User-Agent normalization: trim, collapse whitespace,
 * lowercase. Version tokens are preserved so distinct clients stay
 * distinct. Over-long values disable the signal rather than being
 * truncated into a colliding digest.
 */
export function normalizeBehaviorUserAgent(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  if (normalized === "") return null;
  if (normalized.length > BEHAVIOR_SIMILARITY_MAX_USER_AGENT_LENGTH) {
    return null;
  }
  return normalized;
}

function normalizeDeviceCategory(value: unknown): string | null {
  if (!isNonEmptyString(value)) return null;
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(normalized)) return null;
  return normalized;
}

function deriveUserAgentDigest(
  secret: string,
  userAgent: unknown,
): string | null {
  const normalized = normalizeBehaviorUserAgent(userAgent);
  if (normalized === null) return null;
  return keyedDigest(secret, "behavior-similarity-user-agent", normalized);
}

/**
 * Derives the churn source digest from the trusted IP and the
 * normalized User-Agent, scoped to the server. Raw values never reach
 * Redis. Returns null when any required input is missing.
 */
export function deriveBehaviorSimilaritySourceDigest(
  serverId: string,
  trustedIp: unknown,
  userAgent: unknown,
): string | null {
  const secret = readSecret();
  if (secret === null) return null;
  if (!isNonEmptyString(serverId)) return null;
  if (!isNonEmptyString(trustedIp)) return null;

  const normalizedUa = normalizeBehaviorUserAgent(userAgent);
  if (normalizedUa === null) return null;

  return keyedDigest(
    secret,
    "behavior-similarity-source",
    `${serverId}\u0000${trustedIp}\u0000${normalizedUa}`,
  );
}

function churnKey(serverDigest: string, sourceDigest: string): string {
  return `${config.redis.keyPrefix}behavior:${serverDigest}:churn:${sourceDigest}`;
}

/**
 * Server-scoped index of active churn sources. Members are source
 * digests scored by their expiry time; the set is hard-bounded by
 * BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER inside
 * CHURN_RECORD_LUA, which bounds the total number of churn keys per
 * server. Source digests are 32-hex, so the literal "sources" suffix
 * can never collide with a real source key.
 */
function churnIndexKey(serverDigest: string): string {
  return `${config.redis.keyPrefix}behavior:${serverDigest}:churn:sources`;
}

// ======================================================
// 6. Profile Serialization and Validation
// ======================================================

const DIGEST_PATTERN = /^[0-9a-f]{32}$/;

function parseMetricState(
  value: unknown,
): BehaviorSimilarityMetricState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;

  const n = raw.n;
  const mean = raw.mean;
  const m2 = raw.m2;

  if (!isSafeInteger(n) || n < 0) return null;
  if (!isFiniteNumber(mean)) return null;
  if (!isFiniteNumber(m2) || m2 < 0) return null;

  return { n, mean, m2 };
}

/**
 * Strictly validates a deserialized profile. Anything unexpected makes
 * the profile invalid rather than silently degrading to a first visit.
 */
export function parseBehaviorSimilarityProfile(
  raw: unknown,
): BehaviorSimilarityProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;

  if (value.v !== BEHAVIOR_SIMILARITY_PROFILE_SCHEMA_VERSION) return null;

  if (!isSafeInteger(value.visits) || (value.visits as number) < 1) return null;
  if (!isSafeInteger(value.lastSeq) || (value.lastSeq as number) < 0)
    return null;

  const rawStats = value.stats;
  if (!rawStats || typeof rawStats !== "object" || Array.isArray(rawStats)) {
    return null;
  }

  const stats: Partial<
    Record<BehaviorMetricId, BehaviorSimilarityMetricState>
  > = {};
  for (const metricId of BEHAVIOR_METRIC_IDS) {
    const entry = (rawStats as Record<string, unknown>)[metricId];
    if (entry === undefined || entry === null) continue;
    const parsed = parseMetricState(entry);
    if (parsed === null) return null;
    stats[metricId] = parsed;
  }

  const deviceCategory = value.deviceCategory;
  if (deviceCategory !== null && !isNonEmptyString(deviceCategory)) return null;
  if (
    deviceCategory !== null &&
    !/^[a-z0-9_-]{1,32}$/.test(deviceCategory as string)
  ) {
    return null;
  }

  const userAgentDigest = value.userAgentDigest;
  if (userAgentDigest !== null) {
    if (!isNonEmptyString(userAgentDigest)) return null;
    // A raw User-Agent can never satisfy this pattern.
    if (!DIGEST_PATTERN.test(userAgentDigest)) return null;
  }

  const fingerprints = value.fingerprints;
  if (!Array.isArray(fingerprints)) return null;
  if (fingerprints.length > BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS) return null;

  const parsedFingerprints: string[] = [];
  for (const entry of fingerprints) {
    if (!isNonEmptyString(entry)) return null;
    if (!DIGEST_PATTERN.test(entry)) return null;
    parsedFingerprints.push(entry);
  }

  return {
    v: BEHAVIOR_SIMILARITY_PROFILE_SCHEMA_VERSION,
    visits: value.visits as number,
    lastSeq: value.lastSeq as number,
    stats,
    deviceCategory: deviceCategory as string | null,
    userAgentDigest: userAgentDigest as string | null,
    fingerprints: parsedFingerprints,
  };
}

function deserializeProfile(stored: string): BehaviorSimilarityProfile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  return parseBehaviorSimilarityProfile(parsed);
}

// ======================================================
// 7. Current Batch Reading
// ======================================================

/**
 * Reads one supported metric from the extracted features.
 * Unavailable, non-finite, and out-of-range values are excluded rather
 * than coerced, so missing data can never corrupt historical statistics.
 */
function readMetricValue(
  features: BehaviorFeatures,
  metricId: BehaviorMetricId,
): number | null {
  const spec = METRIC_SPECS[metricId];
  const feature = features.features?.[spec.featureId] as
    { available?: unknown; value?: unknown } | undefined;
  if (!feature || feature.available !== true) return null;

  const value = feature.value;
  if (!isFiniteNumber(value)) return null;
  if (value < spec.min || value > spec.max) return null;

  return value;
}

function readCurrentMetrics(
  features: BehaviorFeatures,
): Map<BehaviorMetricId, number> {
  const values = new Map<BehaviorMetricId, number>();
  for (const metricId of BEHAVIOR_METRIC_IDS) {
    const value = readMetricValue(features, metricId);
    if (value !== null) values.set(metricId, value);
  }
  return values;
}

function isUsableFeatures(value: unknown): value is BehaviorFeatures {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (!candidate.features || typeof candidate.features !== "object")
    return false;
  if (!candidate.meta || typeof candidate.meta !== "object") return false;

  const meta = candidate.meta as Record<string, unknown>;
  if (!isSafeInteger(meta.eventCount) || (meta.eventCount as number) < 0) {
    return false;
  }
  if (!isSafeInteger(meta.seq)) return false;

  return true;
}

function readDistinctPageCount(features: BehaviorFeatures): number {
  const feature = features.features?.distinctPageCount as
    { available?: unknown; value?: unknown } | undefined;
  if (!feature || feature.available !== true) return 0;
  const value = feature.value;
  if (!isFiniteNumber(value) || value < 0) return 0;
  return Math.floor(value);
}

// ======================================================
// 8. Fingerprinting
// ======================================================

/**
 * Quantizes the supported metrics into intentionally coarse buckets
 * and hashes the canonical representation.
 *
 * Missing metrics contribute an explicit absent marker and are never
 * replaced with zero. The representation contains no identifier, no
 * path, and no raw payload.
 */
export function buildBehaviorSimilarityFingerprint(
  features: BehaviorFeatures,
): BehaviorSimilarityFingerprint {
  if (!isUsableFeatures(features)) {
    return { fingerprint: null, coverage: 0 };
  }

  const values = readCurrentMetrics(features);
  if (values.size === 0) return { fingerprint: null, coverage: 0 };

  const parts: string[] = [
    `behavior-fingerprint:v${BEHAVIOR_FEATURE_SCHEMA_VERSION}`,
  ];

  for (const metricId of BEHAVIOR_METRIC_IDS) {
    const value = values.get(metricId);
    parts.push(
      value === undefined
        ? `${metricId}=~`
        : `${metricId}=${coarseBucket(value)}`,
    );
  }

  const fingerprint = createHash("sha256")
    .update(parts.join("|"), "utf8")
    .digest("hex")
    .slice(0, DIGEST_LENGTH);

  return { fingerprint, coverage: values.size };
}

// ======================================================
// 9. Distance
// ======================================================

function resolveStdDev(
  state: BehaviorSimilarityMetricState,
  metricId: BehaviorMetricId,
): { stdDev: number; floor: number } {
  const spec = METRIC_SPECS[metricId];
  const variance = state.n >= 2 ? state.m2 / state.n : 0;
  const stdDev =
    Number.isFinite(variance) && variance > 0 ? Math.sqrt(variance) : 0;
  const relative =
    Math.abs(state.mean) * BEHAVIOR_SIMILARITY_RELATIVE_STD_DEV_FLOOR;
  const floor = Math.max(spec.minStdDev, relative);
  return { stdDev, floor };
}

function compareDimensions(
  current: Map<BehaviorMetricId, number>,
  profile: BehaviorSimilarityProfile,
): BehaviorSimilarityDimensionComparison[] {
  const comparisons: BehaviorSimilarityDimensionComparison[] = [];

  for (const metricId of BEHAVIOR_METRIC_IDS) {
    const currentValue = current.get(metricId);
    if (currentValue === undefined) continue;

    const state = profile.stats[metricId];
    if (!state || state.n < 1) continue;

    const { stdDev, floor } = resolveStdDev(state, metricId);
    const applied = Math.max(stdDev, floor);
    const rawZ = Math.abs(currentValue - state.mean) / applied;
    const clamped = Math.min(
      Math.max(rawZ, 0),
      BEHAVIOR_SIMILARITY_MAX_DIMENSION_Z,
    );

    comparisons.push({
      metricId,
      current: round(currentValue),
      historicalMean: round(state.mean),
      historicalStdDev: round(stdDev),
      appliedStdDevFloor: round(applied),
      normalizedDistance: round(clamped),
    });
  }

  return comparisons;
}

function aggregateDistance(
  comparisons: readonly BehaviorSimilarityDimensionComparison[],
): number | null {
  if (comparisons.length === 0) return null;
  let sum = 0;
  for (const comparison of comparisons) sum += comparison.normalizedDistance;
  const distance = sum / comparisons.length;
  return Number.isFinite(distance) ? round(distance) : null;
}

// ======================================================
// 10. Churn
// ======================================================

/**
 * Bounded, windowed record of distinct new visitor identities.
 *
 * Atomic per-server churn source registration: the capacity check, the
 * index registration, and the member recording happen in one Lua call,
 * so concurrent requests can never exceed the per-server source
 * capacity. Capacity exhaustion is benign: the script returns -1
 * without touching the source key, and the commit path treats it as a
 * skipped observation rather than a failure or a suspicious signal.
 *
 * KEYS[1] = churn key (per-source member ZSET)
 * KEYS[2] = churn index key (per-server source ZSET)
 * ARGV[1] = now (ms)
 * ARGV[2] = window (ms)
 * ARGV[3] = max members per source
 * ARGV[4] = max sources per server
 * ARGV[5] = derived visitor digest (source ZSET member)
 * ARGV[6] = derived source digest (index ZSET member)
 *
 * Returns the number of live members in the source ZSET, or -1 when
 * the source is new and the per-server capacity is exhausted.
 */
const CHURN_RECORD_LUA = `
local sourceKey = KEYS[1]
local indexKey = KEYS[2]
local nowMs = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxMembers = tonumber(ARGV[3])
local maxSources = tonumber(ARGV[4])
local member = ARGV[5]
local source = ARGV[6]

redis.call('ZREMRANGEBYSCORE', indexKey, '-inf', nowMs)

local existing = redis.call('ZSCORE', indexKey, source)
if not existing then
  if redis.call('ZCARD', indexKey) >= maxSources then
    return -1
  end
end

redis.call('ZADD', indexKey, nowMs + windowMs, source)
redis.call('EXPIRE', indexKey, math.ceil(windowMs / 1000))

redis.call('ZREMRANGEBYSCORE', sourceKey, '-inf', nowMs)

if redis.call('ZCARD', sourceKey) < maxMembers then
  redis.call('ZADD', sourceKey, nowMs + windowMs, member)
end

redis.call('EXPIRE', sourceKey, math.ceil(windowMs / 1000))
return redis.call('ZCARD', sourceKey)
`;

function unavailableChurn(
  reason: BehaviorSimilarityChurnSignal["unavailableReason"],
): BehaviorSimilarityChurnSignal {
  return {
    available: false,
    unavailableReason: reason,
    newVisitorCount: 0,
    windowMs: BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS,
    suspicious: false,
    strength: "none",
  };
}

function buildChurnSignal(count: number): BehaviorSimilarityChurnSignal {
  const suspicious = count >= BEHAVIOR_SIMILARITY_CHURN_SUSPICIOUS_COUNT;
  return {
    available: true,
    unavailableReason: null,
    newVisitorCount: count,
    windowMs: BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS,
    suspicious,
    strength: suspicious ? BEHAVIOR_SIMILARITY_CHURN_EVIDENCE_STRENGTH : "none",
  };
}

/**
 * Read-only churn observation. Never writes and never refreshes a TTL.
 */
async function readChurn(
  serverDigest: string,
  sourceDigest: string,
  nowMs: number,
): Promise<BehaviorSimilarityChurnSignal> {
  try {
    const count = await getRedis().zcount(
      churnKey(serverDigest, sourceDigest),
      nowMs,
      "+inf",
    );
    const parsed = Number(count);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return unavailableChurn("redis_unavailable");
    }
    return buildChurnSignal(Math.floor(parsed));
  } catch {
    return unavailableChurn("redis_unavailable");
  }
}

async function recordChurn(
  serverDigest: string,
  sourceDigest: string,
  profileDigest: string,
  nowMs: number,
): Promise<BehaviorSimilarityChurnRecordState> {
  try {
    const result = await getRedis().eval(
      CHURN_RECORD_LUA,
      2,
      churnKey(serverDigest, sourceDigest),
      churnIndexKey(serverDigest),
      String(nowMs),
      String(BEHAVIOR_SIMILARITY_CHURN_WINDOW_MS),
      String(BEHAVIOR_SIMILARITY_CHURN_MAX_MEMBERS),
      String(BEHAVIOR_SIMILARITY_CHURN_MAX_SOURCES_PER_SERVER),
      profileDigest,
      sourceDigest,
    );
    const count = Number(result);
    if (count === -1) return "capacity_exhausted";
    if (Number.isFinite(count) && count >= 0) return "recorded";
    return "redis_unavailable";
  } catch {
    return "redis_unavailable";
  }
}

// ======================================================
// 11. Shared Helpers
// ======================================================

function resolveNow(now: unknown): number {
  return isFiniteNumber(now) && now >= 0 ? Math.floor(now) : Date.now();
}

async function loadProfile(
  keyParts: BehaviorSimilarityKeyParts,
): Promise<
  | { kind: "missing" }
  | { kind: "present"; profile: BehaviorSimilarityProfile }
  | { kind: "invalid" }
  | { kind: "error" }
> {
  let stored: Record<string, string> | null;
  try {
    stored = await getBehaviorVisitorProfile(
      keyParts.serverDigest,
      keyParts.profileDigest,
    );
  } catch {
    return { kind: "error" };
  }

  if (stored === null) return { kind: "missing" };

  const serialized = stored[PROFILE_FIELD];
  if (typeof serialized !== "string") return { kind: "invalid" };

  const profile = deserializeProfile(serialized);
  if (profile === null) return { kind: "invalid" };

  return { kind: "present", profile };
}

function errorResult(
  reason: BehaviorSimilarityErrorReason,
  message: string,
): BehaviorSimilarityResult {
  return {
    status: "unavailable",
    exactMatch: false,
    samplePointCount: 0,
    pageCount: 0,
    dimensionCount: 0,
    outcome: "error",
    errorReason: reason,
    profileState: "unknown",
    committedVisits: 0,
    fingerprint: null,
    distance: null,
    comparedDimensions: [],
    radicalChange: false,
    churn: unavailableChurn(
      reason === "missing_secret" ? "missing_secret" : "redis_unavailable",
    ),
    reason: message,
  };
}

/** True when the decision may train a visitor's historical profile. */
export function isBehaviorSimilarityCommitEligible(
  decision: unknown,
): decision is DecisionAction {
  return (
    typeof decision === "string" &&
    BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has(decision)
  );
}

function isKnownDecision(decision: unknown): decision is DecisionAction {
  return (
    typeof decision === "string" &&
    (KNOWN_DECISION_ACTIONS as readonly string[]).includes(decision)
  );
}

// ======================================================
// 12. Comparison (read-only)
// ======================================================

/**
 * Compares an incoming batch against the visitor's committed history.
 *
 * Never writes: the profile is loaded, compared, and left untouched.
 * A storage failure is reported as an explicit error outcome and is
 * never disguised as a first visit.
 */
export async function assessBehaviorSimilarity(
  input: BehaviorSimilarityAssessInput,
): Promise<BehaviorSimilarityResult> {
  if (!input || typeof input !== "object") {
    return errorResult("invalid_input", "Similarity input is missing.");
  }
  if (!isNonEmptyString(input.serverId) || !isNonEmptyString(input.visitorId)) {
    return errorResult(
      "invalid_input",
      "Server identity and visitor identity are required.",
    );
  }
  if (!isUsableFeatures(input.features)) {
    return errorResult("invalid_input", "Behavior features are malformed.");
  }

  const secret = readSecret();
  if (secret === null) {
    return errorResult(
      "missing_secret",
      "No configured secret is available for keyed derivation.",
    );
  }

  const keyParts = deriveBehaviorSimilarityKeyParts(
    input.serverId,
    input.visitorId,
  );
  if (keyParts === null) {
    return errorResult(
      "missing_secret",
      "Keyed profile derivation is unavailable.",
    );
  }

  const loaded = await loadProfile(keyParts);
  if (loaded.kind === "error") {
    return errorResult(
      "redis_unavailable",
      "Historical profile could not be read.",
    );
  }
  if (loaded.kind === "invalid") {
    const result = errorResult(
      "invalid_profile",
      "Stored historical profile failed validation.",
    );
    return { ...result, profileState: "invalid" };
  }

  const features = input.features;
  const nowMs = resolveNow(input.now);
  const current = readCurrentMetrics(features);
  const { fingerprint, coverage } =
    buildBehaviorSimilarityFingerprint(features);
  const samplePointCount = features.meta.eventCount;
  const pageCount = readDistinctPageCount(features);

  const sourceDigest = deriveBehaviorSimilaritySourceDigest(
    input.serverId,
    input.trustedIp,
    input.userAgent,
  );
  const churn =
    sourceDigest === null
      ? unavailableChurn(
          isNonEmptyString(input.trustedIp)
            ? "missing_user_agent"
            : "missing_trusted_ip",
        )
      : await readChurn(keyParts.serverDigest, sourceDigest, nowMs);

  if (loaded.kind === "missing") {
    return {
      status: "insufficient_history",
      exactMatch: false,
      samplePointCount,
      pageCount,
      dimensionCount: coverage,
      outcome: "ok",
      errorReason: null,
      profileState: "missing",
      committedVisits: 0,
      fingerprint,
      distance: null,
      comparedDimensions: [],
      radicalChange: false,
      churn,
      reason:
        "No committed visit exists for this visitor; no personal baseline can be formed.",
    };
  }

  const profile = loaded.profile;
  const comparisons = compareDimensions(current, profile);
  const distance = aggregateDistance(comparisons);

  const exactMatch =
    fingerprint !== null && profile.fingerprints.includes(fingerprint);

  const currentUaDigest = deriveUserAgentDigest(secret, input.userAgent);
  const currentDevice = normalizeDeviceCategory(input.deviceCategory);

  const stableIdentity =
    currentUaDigest !== null &&
    profile.userAgentDigest !== null &&
    currentUaDigest === profile.userAgentDigest &&
    currentDevice !== null &&
    profile.deviceCategory !== null &&
    currentDevice === profile.deviceCategory;

  const radicalChange =
    stableIdentity &&
    distance !== null &&
    profile.visits >= BEHAVIOR_SIMILARITY_MIN_VISITS_FOR_RADICAL_CHANGE &&
    comparisons.length >= BEHAVIOR_SIMILARITY_MIN_COMPARABLE_DIMENSIONS &&
    distance >= BEHAVIOR_SIMILARITY_RADICAL_CHANGE_DISTANCE;

  const status =
    comparisons.length === 0 && coverage === 0
      ? "no_history"
      : comparisons.length === 0
        ? "insufficient_history"
        : "compared";

  return {
    status,
    exactMatch,
    samplePointCount,
    pageCount,
    dimensionCount: coverage,
    outcome: "ok",
    errorReason: null,
    profileState: "present",
    committedVisits: profile.visits,
    fingerprint,
    distance,
    comparedDimensions: comparisons,
    radicalChange,
    churn,
    reason:
      status === "compared"
        ? `Compared ${comparisons.length} dimension(s) against a ${profile.visits}-visit baseline.`
        : "No comparable historical dimension is available for this visitor.",
  };
}

// ======================================================
// 13. Commit
// ======================================================

function updatedStats(
  current: Map<BehaviorMetricId, number>,
  profile: BehaviorSimilarityProfile | null,
): Partial<Record<BehaviorMetricId, BehaviorSimilarityMetricState>> {
  const stats: Partial<
    Record<BehaviorMetricId, BehaviorSimilarityMetricState>
  > = {};

  if (profile !== null) {
    for (const metricId of BEHAVIOR_METRIC_IDS) {
      const existing = profile.stats[metricId];
      if (existing) stats[metricId] = existing;
    }
  }

  // Only metrics present in this batch are updated; a missing metric
  // leaves the accumulated statistics untouched.
  for (const [metricId, value] of current.entries()) {
    const existing = stats[metricId];
    const n = (existing?.n ?? 0) + 1;
    const previousMean = existing?.mean ?? 0;
    const delta = value - previousMean;
    const mean = previousMean + delta / n;
    const delta2 = value - mean;
    const m2 = (existing?.m2 ?? 0) + delta * delta2;

    if (!Number.isFinite(mean) || !Number.isFinite(m2)) continue;

    stats[metricId] = { n, mean, m2: m2 < 0 ? 0 : m2 };
  }

  return stats;
}

function commitFailure(
  status: BehaviorSimilarityCommitStatus,
  reason: string,
  visits = 0,
): BehaviorSimilarityCommitResult {
  return {
    status,
    committed: false,
    createdNewProfile: false,
    visits,
    ttlSeconds: 0,
    churnRecorded: false,
    churnRecordState: "not_applicable",
    reason,
  };
}

/**
 * Commits a visitor's new historical state.
 *
 * Must be invoked explicitly by the caller AFTER the final security
 * decision. It is never called by `assessBehaviorSimilarity`.
 *
 * BLOCK and CHALLENGE outcomes never train the profile.
 *
 * Concurrency: two simultaneous commits for the same visitor both read
 * the same base profile and the last write wins. One visit's statistics
 * may therefore be lost. This is an accepted, bounded limitation; no
 * distributed locking is introduced. Serialized writes cannot tear
 * because the profile is a single hash field written by one atomic
 * script.
 */
export async function commitBehaviorSimilarityProfile(
  input: BehaviorSimilarityCommitInput,
): Promise<BehaviorSimilarityCommitResult> {
  if (!input || typeof input !== "object") {
    return commitFailure("invalid_input", "Commit input is missing.");
  }
  if (!isNonEmptyString(input.serverId) || !isNonEmptyString(input.visitorId)) {
    return commitFailure(
      "invalid_input",
      "Server identity and visitor identity are required.",
    );
  }
  if (!isUsableFeatures(input.features)) {
    return commitFailure("invalid_input", "Behavior features are malformed.");
  }
  if (!isKnownDecision(input.decision)) {
    return commitFailure("invalid_input", "Decision is not a known action.");
  }
  if (!isBehaviorSimilarityCommitEligible(input.decision)) {
    return commitFailure(
      "skipped_ineligible_decision",
      "Outcome is not eligible to train the historical profile.",
    );
  }

  const secret = readSecret();
  if (secret === null) {
    return commitFailure(
      "missing_secret",
      "No configured secret is available for keyed derivation.",
    );
  }

  const keyParts = deriveBehaviorSimilarityKeyParts(
    input.serverId,
    input.visitorId,
  );
  if (keyParts === null) {
    return commitFailure(
      "missing_secret",
      "Keyed profile derivation is unavailable.",
    );
  }

  const loaded = await loadProfile(keyParts);
  if (loaded.kind === "error") {
    return commitFailure(
      "redis_unavailable",
      "Historical profile could not be read.",
    );
  }
  if (loaded.kind === "invalid") {
    return commitFailure(
      "invalid_profile",
      "Stored historical profile failed validation.",
    );
  }

  const existing = loaded.kind === "present" ? loaded.profile : null;
  const seq = input.features.meta.seq;

  if (existing !== null) {
    if (seq === existing.lastSeq) {
      return commitFailure(
        "skipped_duplicate_sequence",
        "Batch sequence was already committed for this visitor.",
        existing.visits,
      );
    }
    if (seq < existing.lastSeq) {
      return commitFailure(
        "skipped_stale_sequence",
        "Batch sequence precedes the last committed sequence.",
        existing.visits,
      );
    }
  }

  const features = input.features;
  const current = readCurrentMetrics(features);
  const { fingerprint } = buildBehaviorSimilarityFingerprint(features);

  const fingerprints = existing ? [...existing.fingerprints] : [];
  if (fingerprint !== null) {
    fingerprints.push(fingerprint);
    while (fingerprints.length > BEHAVIOR_SIMILARITY_MAX_FINGERPRINTS) {
      fingerprints.shift();
    }
  }

  const uaDigest = deriveUserAgentDigest(secret, input.userAgent);
  const deviceCategory = normalizeDeviceCategory(input.deviceCategory);

  const next: BehaviorSimilarityProfile = {
    v: BEHAVIOR_SIMILARITY_PROFILE_SCHEMA_VERSION,
    visits: (existing?.visits ?? 0) + 1,
    lastSeq: seq,
    stats: updatedStats(current, existing),
    // Reliable values overwrite; unavailable values never erase history.
    deviceCategory: deviceCategory ?? existing?.deviceCategory ?? null,
    userAgentDigest: uaDigest ?? existing?.userAgentDigest ?? null,
    fingerprints,
  };

  let writeResult: { ok: boolean; capacityExceeded: boolean };
  try {
    writeResult = await upsertBehaviorVisitorProfile(
      keyParts.serverDigest,
      keyParts.profileDigest,
      { [PROFILE_FIELD]: JSON.stringify(next) },
    );
  } catch {
    return commitFailure(
      "redis_unavailable",
      "Historical profile could not be persisted.",
    );
  }

  if (writeResult.capacityExceeded) {
    return commitFailure(
      "capacity_exceeded",
      "Per-server Behavior key capacity was exceeded.",
    );
  }
  if (!writeResult.ok) {
    return commitFailure(
      "redis_unavailable",
      "Historical profile could not be persisted.",
    );
  }

  let churnRecordState: BehaviorSimilarityChurnRecordState = "not_applicable";
  if (existing === null) {
    const sourceDigest = deriveBehaviorSimilaritySourceDigest(
      input.serverId,
      input.trustedIp,
      input.userAgent,
    );
    if (sourceDigest !== null) {
      churnRecordState = await recordChurn(
        keyParts.serverDigest,
        sourceDigest,
        keyParts.profileDigest,
        resolveNow(input.now),
      );
    }
  }

  return {
    status: "committed",
    committed: true,
    createdNewProfile: existing === null,
    visits: next.visits,
    ttlSeconds: BEHAVIOR_SIMILARITY_PROFILE_TTL_SECONDS,
    churnRecorded: churnRecordState === "recorded",
    churnRecordState,
    reason: "Historical profile committed.",
  };
}
