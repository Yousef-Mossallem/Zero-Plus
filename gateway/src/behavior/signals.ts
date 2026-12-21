// gateway/src/behavior/signals.ts
// ==================================================================
// Zero Plus Gateway - Behavior Signal Extraction & Scoring Engine
// ------------------------------------------------------------------
// Transforms validated behavior batches into measurable features,
// evaluates them against the provisional thresholds, and produces a
// deterministic, explainable behavioral score with confidence and
// evidence.
//
// Both exported functions are PURE:
//   - No Redis, network, database, or file access
//   - No Date.now(), no Math.random(), no mutable global state
//   - No mutation of the input batch or any nested object
//   - Same input always produces deeply equivalent output
//
// ==================================================================
// UPSTREAM LIMITATION (verified against contract.ts / decoder.ts /
// sanitizer.ts / tracker.source.js):
//
//   The Behavior protocol carries NO sample points. The tracker's
//   `mousemove` handler never calls `pushEvent`; it only updates the
//   batch-level modality and a local counter. `scroll` emits only a
//   throttled monotonic max-depth value, never positions over time.
//   There are no client-reported summaries distinct from sample
//   points, because there are no sample points to summarize.
//
//   Consequently every pointer-movement metric, every
//   movement-before-click metric, and the entire client-summary
//   verification path are reported as `unavailable` with an explicit
//   reason. They are NEVER fabricated as zero and never contribute
//   automation likelihood.
// ==================================================================

import { createHash } from "node:crypto";

import {
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
} from "./contract.js";
import {
  BEHAVIOR_CONFIDENCE_THRESHOLDS,
  BEHAVIOR_DECISIVE_EVIDENCE,
  BEHAVIOR_EVENT_LIMITS,
  BEHAVIOR_GROUP_IDS,
  BEHAVIOR_GROUP_WEIGHTS,
  BEHAVIOR_MAX_TOTAL_POINTS,
  BEHAVIOR_METRIC_THRESHOLDS,
  BEHAVIOR_TIME_TOLERANCES,
  type BehaviorGroupId,
  type BehaviorMetricId,
} from "./thresholds.js";
import type { TimelineSnapshot } from "./timeline.js";

// ======================================================
// 1. Versions
// ======================================================

/** Bumped whenever the extracted feature set changes shape or meaning. */
export const BEHAVIOR_FEATURE_SCHEMA_VERSION = 1 as const;

/** Bumped whenever scoring, interpolation, or evidence rules change. */
export const BEHAVIOR_SCORING_VERSION = 1 as const;

// ======================================================
// 2. Feature Identifiers
// ======================================================

export const BEHAVIOR_FEATURE_IDS = [
  // Pointer movement (structurally unavailable in this protocol)
  "pointerSpeedMeanPxPerSec",
  "pointerSpeedVariance",
  "pointerStraightLineRatio",
  "pointerDirectionChangeRate",
  "pointerStopCount",
  "pointerStopDurationVariance",
  "pointerSampleIntervalVariability",
  // Click
  "clickIntervalMs",
  "clickIntervalVariabilityMs",
  "clicksPerPage",
  "rageClickCountPerPage",
  "movementBeforeClickRatio",
  // Scroll
  "scrollDepthPercent",
  "scrollSpeedPercentPerSec",
  "scrollSpeedVariability",
  "scrollMechanicalPatternScore",
  // Dwell
  "dwellMs",
  "dwellMinMs",
  "dwellMaxMs",
  "dwellVarianceMs",
  "shortDwellRatio",
  "identicalDwellCount",
  // Navigation
  "pageNavigationsPerMinute",
  "pageViewIntervalMs",
  // Consistency / integrity
  "eventsPerBatch",
  "longPauseCountPerSession",
  "distinctPageCount",
  "batchDurationMs",
  "timestampOrderViolations",
  "observationsPerSecond",
  "summaryIntegrity",
] as const;

export type BehaviorFeatureId = (typeof BEHAVIOR_FEATURE_IDS)[number];

export type BehaviorFeatureUnit =
  | "px_per_second"
  | "px2_per_second2"
  | "ratio"
  | "rate"
  | "count"
  | "ms"
  | "ms2"
  | "percent"
  | "percent_per_second"
  | "per_minute"
  | "per_second"
  | "none";

/**
 * Why a feature could not be produced.
 *
 * - `protocol_unsupported`   the protocol cannot carry the data at all
 * - `not_applicable`         inapplicable for this modality / device
 * - `insufficient_data`      applicable but too few observations
 * - `configuration_ambiguous` thresholds overlap and cannot be interpreted
 */
export type BehaviorUnavailableReason =
  | "protocol_unsupported"
  | "not_applicable"
  | "insufficient_data"
  | "configuration_ambiguous";

export interface BehaviorFeature {
  readonly id: BehaviorFeatureId;
  readonly unit: BehaviorFeatureUnit;
  /** Numeric value, or null when unavailable. Never NaN or Infinity. */
  readonly value: number | null;
  /** Observations that contributed to `value`. */
  readonly sampleCount: number;
  readonly available: boolean;
  readonly unavailableReason: BehaviorUnavailableReason | null;
  /** True when the feature can be compared against a configured threshold. */
  readonly scorable: boolean;
  /** Short technical explanation. Never contains raw identifying data. */
  readonly note: string;
}

export type BehaviorFeatureSet = Readonly<
  Record<BehaviorFeatureId, BehaviorFeature>
>;

// ======================================================
// 3. Extraction Context (derived, no PII)
// ======================================================

export interface BehaviorExtractionMeta {
  /** Batch-level interaction modality, exactly as supplied. */
  readonly modality: BehaviorClientBatchPayload["modality"];
  /** Tracker-established batch ordinal (`nextBatchSeq`). */
  readonly seq: number;
  /** Deterministic content digest used for replay detection. */
  readonly batchDigest: string;
  readonly eventCount: number;
  readonly pageViewCount: number;
  readonly transitionCount: number;
  readonly clickCount: number;
  readonly scrollEventCount: number;
  readonly heartbeatCount: number;
  readonly rageClickCount: number;
  readonly longPauseCount: number;
  /** Page starts paired with a client-reported dwell, for timeline checks. */
  readonly dwellObservations: readonly DwellObservation[];
}

export interface DwellObservation {
  /** Client-reported page start, Unix ms. */
  readonly pageStartMs: number;
  /** Client-reported dwell duration in ms. */
  readonly dwellMs: number;
}

export interface BehaviorFeatures {
  readonly schemaVersion: typeof BEHAVIOR_FEATURE_SCHEMA_VERSION;
  readonly features: BehaviorFeatureSet;
  readonly meta: BehaviorExtractionMeta;
}

// ======================================================
// 4. Numeric Helpers (deterministic, no NaN/Infinity escape)
// ======================================================

const OUTPUT_PRECISION = 6;

function round(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** OUTPUT_PRECISION;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function isUsableNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/** Population variance. Returns null for fewer than two samples. */
function populationVariance(values: readonly number[]): number | null {
  const n = values.length;
  if (n < 2) return null;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i] as number;
  const mean = sum / n;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const diff = (values[i] as number) - mean;
    acc += diff * diff;
  }
  const variance = acc / n;
  return Number.isFinite(variance) ? variance : null;
}

function mean(values: readonly number[]): number | null {
  const n = values.length;
  if (n === 0) return null;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i] as number;
  const result = sum / n;
  return Number.isFinite(result) ? result : null;
}

function maxOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let best = values[0] as number;
  for (let i = 1; i < values.length; i++) {
    const v = values[i] as number;
    if (v > best) best = v;
  }
  return best;
}

function minOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let best = values[0] as number;
  for (let i = 1; i < values.length; i++) {
    const v = values[i] as number;
    if (v < best) best = v;
  }
  return best;
}

function unavailable(
  id: BehaviorFeatureId,
  unit: BehaviorFeatureUnit,
  reason: BehaviorUnavailableReason,
  note: string,
  sampleCount = 0,
): BehaviorFeature {
  return {
    id,
    unit,
    value: null,
    sampleCount,
    available: false,
    unavailableReason: reason,
    scorable: false,
    note,
  };
}

function available(
  id: BehaviorFeatureId,
  unit: BehaviorFeatureUnit,
  value: number | null,
  sampleCount: number,
  scorable: boolean,
  note: string,
): BehaviorFeature {
  if (value === null || !Number.isFinite(value)) {
    return unavailable(id, unit, "insufficient_data", note, sampleCount);
  }
  return {
    id,
    unit,
    value: round(value),
    sampleCount,
    available: true,
    unavailableReason: null,
    scorable,
    note,
  };
}

// ======================================================
// 5. Deterministic Batch Digest
// ======================================================

function buildBatchDigest(events: readonly BehaviorClientEvent[]): string {
  const hash = createHash("sha256");
  for (let i = 0; i < events.length; i++) {
    const event = events[i] as BehaviorClientEvent;
    const d = event.data;
    hash.update(
      [
        event.type,
        event.timestamp,
        d.path,
        d.referrerPath ?? "",
        d.elementLabel ?? "",
        d.dwellMs ?? "",
        d.scrollDepth ?? "",
        d.rageClick ?? "",
        d.isEntry ?? "",
        d.isExit ?? "",
        d.longPause ?? "",
      ].join("\u0001"),
    );
    hash.update("\u0002");
  }
  return hash.digest("hex").slice(0, 32);
}

// ======================================================
// 6. Feature Extraction
// ======================================================

const PROTOCOL_NO_POINTER_NOTE =
  "Protocol carries no pointer sample points; the tracker never emits movement events.";

const PROTOCOL_NO_SUMMARY_NOTE =
  "Protocol carries no client summaries distinct from sample points, and no sample points exist to recalculate from.";

/**
 * Extracts measurable behavioral features from a validated batch.
 *
 * Pure: no clock, no randomness, no I/O, no mutation of `batch`.
 */
export function extractBehaviorFeatures(
  batch: BehaviorClientBatchPayload,
): BehaviorFeatures {
  const events: readonly BehaviorClientEvent[] = Array.isArray(batch.events)
    ? batch.events.slice(0, BEHAVIOR_MAX_EVENTS_PER_BATCH)
    : [];

  const clickTimestamps: number[] = [];
  const pageViewTimestamps: number[] = [];
  const scrollSamples: Array<{ ts: number; depth: number }> = [];
  const dwellValues: number[] = [];
  const dwellObservations: DwellObservation[] = [];
  const distinctPaths = new Set<string>();

  let clickCount = 0;
  let pageViewCount = 0;
  let transitionCount = 0;
  let scrollEventCount = 0;
  let heartbeatCount = 0;
  let rageClickCount = 0;
  let longPauseCount = 0;
  let timestampOrderViolations = 0;
  let previousTimestamp: number | null = null;

  // Most recent page start per path, used to pair reported dwell with a start.
  const lastPageStartByPath = new Map<string, number>();

  let firstTimestamp: number | null = null;
  let lastTimestamp: number | null = null;

  for (let i = 0; i < events.length; i++) {
    const event = events[i] as BehaviorClientEvent;
    const data = event.data;
    const ts = parseTimestamp(event.timestamp);

    if (typeof data.path === "string" && data.path !== "") {
      distinctPaths.add(data.path);
    }

    if (ts === null) continue;

    if (previousTimestamp !== null && ts < previousTimestamp) {
      timestampOrderViolations++;
    }
    previousTimestamp = ts;

    if (firstTimestamp === null || ts < firstTimestamp) firstTimestamp = ts;
    if (lastTimestamp === null || ts > lastTimestamp) lastTimestamp = ts;

    switch (event.type) {
      case "page_view":
        pageViewCount++;
        pageViewTimestamps.push(ts);
        lastPageStartByPath.set(data.path, ts);
        break;

      case "transition":
        transitionCount++;
        lastPageStartByPath.set(data.path, ts);
        break;

      case "click":
        clickCount++;
        clickTimestamps.push(ts);
        if (data.rageClick === true) rageClickCount++;
        break;

      case "scroll":
        scrollEventCount++;
        if (isUsableNumber(data.scrollDepth)) {
          scrollSamples.push({ ts, depth: data.scrollDepth });
        }
        break;

      case "session_heartbeat":
        heartbeatCount++;
        if (data.longPause === true) longPauseCount++;
        if (isUsableNumber(data.dwellMs)) {
          dwellValues.push(data.dwellMs);
          const pageStart = lastPageStartByPath.get(data.path);
          if (pageStart !== undefined && pageStart <= ts) {
            dwellObservations.push({
              pageStartMs: pageStart,
              dwellMs: data.dwellMs,
            });
          }
        }
        break;

      default:
        break;
    }
  }

  const eventCount = events.length;
  const distinctPageCount = distinctPaths.size;
  const batchDurationMs =
    firstTimestamp !== null &&
    lastTimestamp !== null &&
    lastTimestamp > firstTimestamp
      ? lastTimestamp - firstTimestamp
      : null;

  // ---- Consecutive intervals, skipping out-of-order pairs ----
  const clickIntervals: number[] = [];
  for (let i = 1; i < clickTimestamps.length; i++) {
    const prev = clickTimestamps[i - 1] as number;
    const curr = clickTimestamps[i] as number;
    const delta = curr - prev;
    if (delta > 0) clickIntervals.push(delta);
  }

  const pageViewIntervals: number[] = [];
  for (let i = 1; i < pageViewTimestamps.length; i++) {
    const prev = pageViewTimestamps[i - 1] as number;
    const curr = pageViewTimestamps[i] as number;
    const delta = curr - prev;
    if (delta > 0) pageViewIntervals.push(delta);
  }

  const scrollSpeeds: number[] = [];
  for (let i = 1; i < scrollSamples.length; i++) {
    const prev = scrollSamples[i - 1] as { ts: number; depth: number };
    const curr = scrollSamples[i] as { ts: number; depth: number };
    const deltaT = curr.ts - prev.ts;
    const deltaDepth = curr.depth - prev.depth;
    if (deltaT > 0 && deltaDepth > 0) {
      scrollSpeeds.push((deltaDepth / deltaT) * 1000);
    }
  }

  // ---- Dwell aggregates ----
  const dwellMean = mean(dwellValues);
  const dwellVariance = populationVariance(dwellValues);

  let shortDwellCount = 0;
  for (let i = 0; i < dwellValues.length; i++) {
    if ((dwellValues[i] as number) < 1000) shortDwellCount++;
  }
  const shortDwellRatio =
    dwellValues.length > 0 ? shortDwellCount / dwellValues.length : null;

  // Exact-duplicate observations: values compared before any rounding.
  const dwellFrequency = new Map<number, number>();
  for (let i = 0; i < dwellValues.length; i++) {
    const v = dwellValues[i] as number;
    dwellFrequency.set(v, (dwellFrequency.get(v) ?? 0) + 1);
  }
  let identicalDwellCount = 0;
  for (const count of dwellFrequency.values()) {
    if (count > 1) identicalDwellCount += count;
  }

  const navigationsPerMinute =
    batchDurationMs !== null && batchDurationMs > 0
      ? pageViewCount / (batchDurationMs / 60_000)
      : null;

  const observationsPerSecond =
    batchDurationMs !== null && batchDurationMs > 0
      ? eventCount / (batchDurationMs / 1000)
      : null;

  const features: BehaviorFeatureSet = {
    // ---- Pointer movement: structurally unavailable ----
    pointerSpeedMeanPxPerSec: unavailable(
      "pointerSpeedMeanPxPerSec",
      "px_per_second",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerSpeedVariance: unavailable(
      "pointerSpeedVariance",
      "px2_per_second2",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerStraightLineRatio: unavailable(
      "pointerStraightLineRatio",
      "ratio",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerDirectionChangeRate: unavailable(
      "pointerDirectionChangeRate",
      "rate",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerStopCount: unavailable(
      "pointerStopCount",
      "count",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerStopDurationVariance: unavailable(
      "pointerStopDurationVariance",
      "ms2",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),
    pointerSampleIntervalVariability: unavailable(
      "pointerSampleIntervalVariability",
      "ms",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),

    // ---- Click ----
    clickIntervalMs: available(
      "clickIntervalMs",
      "ms",
      mean(clickIntervals),
      clickIntervals.length,
      true,
      "Mean interval between consecutive in-order click events.",
    ),
    clickIntervalVariabilityMs: available(
      "clickIntervalVariabilityMs",
      "ms",
      (() => {
        const variance = populationVariance(clickIntervals);
        return variance === null ? null : Math.sqrt(variance);
      })(),
      clickIntervals.length,
      false,
      "Standard deviation of consecutive click intervals. No configured threshold.",
    ),
    clicksPerPage: available(
      "clicksPerPage",
      "count",
      distinctPageCount > 0 ? clickCount / distinctPageCount : null,
      clickCount,
      true,
      "Click events divided by distinct pages in the batch.",
    ),
    rageClickCountPerPage: available(
      "rageClickCountPerPage",
      "count",
      distinctPageCount > 0 ? rageClickCount / distinctPageCount : null,
      rageClickCount,
      true,
      "Client-flagged rage clicks divided by distinct pages.",
    ),
    movementBeforeClickRatio: unavailable(
      "movementBeforeClickRatio",
      "ratio",
      "protocol_unsupported",
      PROTOCOL_NO_POINTER_NOTE,
    ),

    // ---- Scroll ----
    scrollDepthPercent: available(
      "scrollDepthPercent",
      "percent",
      maxOf(scrollSamples.map((s) => s.depth)),
      scrollSamples.length,
      true,
      "Deepest client-reported scroll depth percentage in the batch.",
    ),
    scrollSpeedPercentPerSec: available(
      "scrollSpeedPercentPerSec",
      "percent_per_second",
      mean(scrollSpeeds),
      scrollSpeeds.length,
      false,
      "Mean depth-percent gained per second between scroll events. No configured threshold.",
    ),
    scrollSpeedVariability: available(
      "scrollSpeedVariability",
      "percent_per_second",
      (() => {
        const variance = populationVariance(scrollSpeeds);
        return variance === null ? null : Math.sqrt(variance);
      })(),
      scrollSpeeds.length,
      false,
      "Standard deviation of scroll speeds. No configured threshold.",
    ),
    scrollMechanicalPatternScore: unavailable(
      "scrollMechanicalPatternScore",
      "none",
      "configuration_ambiguous",
      "No mechanical-pattern threshold is defined in thresholds.ts.",
    ),

    // ---- Dwell ----
    dwellMs: available(
      "dwellMs",
      "ms",
      dwellMean,
      dwellValues.length,
      true,
      "Mean client-reported dwell duration.",
    ),
    dwellMinMs: available(
      "dwellMinMs",
      "ms",
      minOf(dwellValues),
      dwellValues.length,
      false,
      "Minimum client-reported dwell duration.",
    ),
    dwellMaxMs: available(
      "dwellMaxMs",
      "ms",
      maxOf(dwellValues),
      dwellValues.length,
      false,
      "Maximum client-reported dwell duration.",
    ),
    dwellVarianceMs: available(
      "dwellVarianceMs",
      "ms2",
      dwellVariance,
      dwellValues.length,
      false,
      "Population variance of client-reported dwell durations.",
    ),
    shortDwellRatio: available(
      "shortDwellRatio",
      "ratio",
      shortDwellRatio,
      dwellValues.length,
      false,
      "Share of dwell observations below 1000 ms.",
    ),
    identicalDwellCount: available(
      "identicalDwellCount",
      "count",
      dwellValues.length > 0 ? identicalDwellCount : null,
      dwellValues.length,
      false,
      "Observations whose exact, unrounded dwell value repeats within the batch.",
    ),

    // ---- Navigation ----
    pageNavigationsPerMinute: available(
      "pageNavigationsPerMinute",
      "per_minute",
      navigationsPerMinute,
      pageViewCount,
      false,
      "Page-view events per minute across the observed batch span.",
    ),
    pageViewIntervalMs: available(
      "pageViewIntervalMs",
      "ms",
      mean(pageViewIntervals),
      pageViewIntervals.length,
      true,
      "Mean interval between consecutive in-order page_view events.",
    ),

    // ---- Consistency / integrity ----
    eventsPerBatch: available(
      "eventsPerBatch",
      "count",
      eventCount,
      eventCount,
      true,
      "Total events carried by the batch.",
    ),
    longPauseCountPerSession: available(
      "longPauseCountPerSession",
      "count",
      longPauseCount,
      longPauseCount,
      true,
      "session_heartbeat events flagged longPause.",
    ),
    distinctPageCount: available(
      "distinctPageCount",
      "count",
      distinctPageCount,
      eventCount,
      false,
      "Distinct normalized paths observed in the batch.",
    ),
    batchDurationMs: available(
      "batchDurationMs",
      "ms",
      batchDurationMs,
      eventCount,
      false,
      "Span between the earliest and latest event timestamp.",
    ),
    timestampOrderViolations: available(
      "timestampOrderViolations",
      "count",
      timestampOrderViolations,
      eventCount,
      false,
      "Events whose timestamp precedes the previous event in array order.",
    ),
    observationsPerSecond: available(
      "observationsPerSecond",
      "per_second",
      observationsPerSecond,
      eventCount,
      false,
      "Events per second across the observed batch span.",
    ),
    summaryIntegrity: unavailable(
      "summaryIntegrity",
      "none",
      "protocol_unsupported",
      PROTOCOL_NO_SUMMARY_NOTE,
    ),
  };

  return {
    schemaVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
    features,
    meta: {
      modality: batch.modality,
      seq: batch.seq,
      batchDigest: buildBatchDigest(events),
      eventCount,
      pageViewCount,
      transitionCount,
      clickCount,
      scrollEventCount,
      heartbeatCount,
      rageClickCount,
      longPauseCount,
      dwellObservations,
    },
  };
}

// ======================================================
// 7. Continuous Metric Scoring
// ======================================================

export interface BehaviorMetricEvaluation {
  readonly metricId:
    BehaviorMetricId | "timelineConsistency" | "historicalSimilarity";
  readonly group: BehaviorGroupId;
  readonly score: number | null;
  readonly available: boolean;
  readonly unavailableReason: BehaviorUnavailableReason | null;
  /** False when the slot informs coverage but must not add statistical points. */
  readonly contributesScore: boolean;
  readonly measuredValue: number | null;
  readonly thresholdReference: string;
}

/**
 * Interpolates a measured value between the configured human and
 * automated bands.
 *
 * Returns `null` when the configured bands overlap or cannot be ordered
 * safely. Never invents a threshold.
 */
export function scoreMetricAgainstThresholds(
  metricId: BehaviorMetricId,
  value: number | null,
): { score: number | null; ambiguous: boolean } {
  if (value === null || !Number.isFinite(value)) {
    return { score: null, ambiguous: false };
  }

  const config = BEHAVIOR_METRIC_THRESHOLDS[metricId];
  const { human, automated } = config;

  // Automated band strictly below the human band.
  if (automated.max < human.min) {
    if (value <= automated.max) return { score: 1, ambiguous: false };
    if (value >= human.min) return { score: 0, ambiguous: false };
    const span = human.min - automated.max;
    if (span <= 0) return { score: null, ambiguous: true };
    return {
      score: clamp01((human.min - value) / span),
      ambiguous: false,
    };
  }

  // Automated band strictly above the human band.
  if (automated.min > human.max) {
    if (value >= automated.min) return { score: 1, ambiguous: false };
    if (value <= human.max) return { score: 0, ambiguous: false };
    const span = automated.min - human.max;
    if (span <= 0) return { score: null, ambiguous: true };
    return {
      score: clamp01((value - human.max) / span),
      ambiguous: false,
    };
  }

  // Overlapping or touching bands: cannot be interpreted safely.
  return { score: null, ambiguous: true };
}

// ======================================================
// 8. Group Roles (spec section 6 table)
// ======================================================

/**
 * Maps each configured group id to the analytical role assigned by the
 * Step 44 specification, matched by configured weight.
 *
 * NOTE: this deliberately differs from the per-metric `group` field in
 * thresholds.ts for `scrollDepthPercent`, which thresholds.ts assigns to
 * `scrollProgression`. The specification places scrolling in the 35%
 * interaction group and historical similarity in the 25% slot. Weights
 * are still imported from BEHAVIOR_GROUP_WEIGHTS and never duplicated.
 */
export const BEHAVIOR_GROUP_ROLES = Object.freeze({
  interaction: "movement_clicks_scroll",
  navigationTiming: "dwell_and_timeline",
  scrollProgression: "historical_similarity",
  sessionConsistency: "consistency_and_integrity",
} as const satisfies Readonly<Record<BehaviorGroupId, string>>);

export type BehaviorGroupRole = (typeof BEHAVIOR_GROUP_ROLES)[BehaviorGroupId];

/** Metrics evaluated inside each group, in stable order. */
const GROUP_METRICS: Readonly<
  Record<BehaviorGroupId, readonly BehaviorMetricId[]>
> = Object.freeze({
  interaction: Object.freeze([
    "clickIntervalMs",
    "clicksPerPage",
    "rageClickCountPerPage",
    "scrollDepthPercent",
  ] as const),
  navigationTiming: Object.freeze(["dwellMs", "pageViewIntervalMs"] as const),
  scrollProgression: Object.freeze([] as readonly BehaviorMetricId[]),
  sessionConsistency: Object.freeze([
    "longPauseCountPerSession",
    "eventsPerBatch",
  ] as const),
});

/** Feature id supplying each metric's measured value. */
const METRIC_FEATURE: Readonly<Record<BehaviorMetricId, BehaviorFeatureId>> =
  Object.freeze({
    dwellMs: "dwellMs",
    pageViewIntervalMs: "pageViewIntervalMs",
    clickIntervalMs: "clickIntervalMs",
    scrollDepthPercent: "scrollDepthPercent",
    clicksPerPage: "clicksPerPage",
    rageClickCountPerPage: "rageClickCountPerPage",
    longPauseCountPerSession: "longPauseCountPerSession",
    eventsPerBatch: "eventsPerBatch",
  });

/**
 * Modality applicability. Pointer movement metrics are not part of any
 * group here, but click and scroll metrics are only meaningful when the
 * corresponding interaction actually occurred.
 */
function isMetricApplicableForModality(
  metricId: BehaviorMetricId,
  modality: BehaviorClientBatchPayload["modality"],
): boolean {
  // Click and scroll metrics are shared across modalities; the tracker
  // reports them regardless of input device. No metric here is
  // mouse-exclusive, so no modality is penalised for its absence.
  void metricId;
  void modality;
  return true;
}

// ======================================================
// 9. Scoring Input
// ======================================================

/**
 * Trusted previous-batch context for replay detection.
 * Never derived from the client's own claims.
 */
export interface BehaviorPreviousBatchContext {
  readonly lastAcceptedSeq: number | null;
  readonly lastAcceptedDigest: string | null;
}

/**
 * Explicit contract for a future historical similarity component.
 * `similarity.ts` does not exist yet, so this assessment must be
 * supplied by the caller. No comparison is performed here.
 */
export interface BehaviorSimilarityAssessment {
  readonly status:
    "unavailable" | "no_history" | "insufficient_history" | "compared";
  readonly exactMatch: boolean;
  readonly samplePointCount: number;
  readonly pageCount: number;
  readonly dimensionCount: number;
}

export interface BehaviorSignalInput {
  readonly features: BehaviorFeatures;
  /**
   * Trusted batch ordinal. When omitted, the tracker-established batch
   * ordinal carried by the batch (`seq`) is used.
   */
  readonly batchOrdinal?: number | null;
  readonly timeline?: TimelineSnapshot | null;
  readonly previousBatch?: BehaviorPreviousBatchContext | null;
  readonly similarity?: BehaviorSimilarityAssessment | null;
}

// ======================================================
// 10. Timeline Contradiction Analysis
// ======================================================

export interface TimelineContradiction {
  readonly pageStartMs: number;
  readonly claimedDwellMs: number;
  readonly observedIntervalMs: number;
  readonly excessMs: number;
  readonly impossible: boolean;
}

export interface TimelineAnalysis {
  readonly available: boolean;
  readonly unavailableReason: BehaviorUnavailableReason | null;
  readonly comparedCount: number;
  readonly contradictions: readonly TimelineContradiction[];
  readonly note: string;
}

function analyzeTimeline(
  features: BehaviorFeatures,
  timeline: TimelineSnapshot | null | undefined,
): TimelineAnalysis {
  if (!timeline || timeline.available !== true) {
    return {
      available: false,
      unavailableReason: "insufficient_data",
      comparedCount: 0,
      contradictions: [],
      note: "No Gateway timeline observations supplied.",
    };
  }

  const timestamps = Array.isArray(timeline.timestamps)
    ? timeline.timestamps.filter((t) => isUsableNumber(t))
    : [];

  if (timestamps.length < BEHAVIOR_EVENT_LIMITS.minPageRequestsForEvaluation) {
    return {
      available: false,
      unavailableReason: "insufficient_data",
      comparedCount: 0,
      contradictions: [],
      note: "Fewer Gateway observations than the configured evaluation minimum.",
    };
  }

  // Gateway timestamps are stored chronologically; avoid re-sorting.
  const observations = features.meta.dwellObservations;
  const jitter = BEHAVIOR_TIME_TOLERANCES.intervalJitterToleranceMs;
  const skew = BEHAVIOR_TIME_TOLERANCES.timestampSkewToleranceMs;

  const contradictions: TimelineContradiction[] = [];
  let comparedCount = 0;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i] as DwellObservation;

    let nextGateway: number | null = null;
    for (let j = 0; j < timestamps.length; j++) {
      const candidate = timestamps[j] as number;
      if (candidate > obs.pageStartMs) {
        nextGateway = candidate;
        break;
      }
    }

    // No subsequent Gateway request is NOT a contradiction.
    if (nextGateway === null) continue;

    const intervalMs = nextGateway - obs.pageStartMs;
    if (intervalMs <= 0) continue;

    comparedCount++;

    const excessMs = obs.dwellMs - intervalMs;
    if (excessMs <= jitter) continue;

    contradictions.push({
      pageStartMs: obs.pageStartMs,
      claimedDwellMs: obs.dwellMs,
      observedIntervalMs: intervalMs,
      excessMs,
      // Beyond any configured clock-skew allowance.
      impossible: excessMs > skew,
    });
  }

  return {
    available: true,
    unavailableReason: null,
    comparedCount,
    contradictions,
    note: "Client dwell compared against the next Gateway-observed page request.",
  };
}

// ======================================================
// 11. Evidence
// ======================================================

export const BEHAVIOR_EVIDENCE_CODES = [
  "BATCH_SEQUENCE_REUSE",
  "BATCH_SEQUENCE_REGRESSION",
  "BATCH_EXACT_REPLAY",
  "HISTORICAL_EXACT_MATCH_SPARSE",
  "HISTORICAL_EXACT_MATCH_RICH",
  "TIMELINE_CONTRADICTION",
  "TIMELINE_CONTRADICTION_REPEATED",
  "TIMELINE_CONTRADICTION_IMPOSSIBLE",
] as const;

export type BehaviorEvidenceCode = (typeof BEHAVIOR_EVIDENCE_CODES)[number];

export type BehaviorEvidenceStrength = "weak" | "strong";

export interface BehaviorEvidenceItem {
  readonly code: BehaviorEvidenceCode;
  readonly strength: BehaviorEvidenceStrength;
  readonly reason: string;
  readonly measuredValue: number | null;
  readonly thresholdReference: string;
  readonly routerEligible: boolean;
}

// ======================================================
// 12. Result Types
// ======================================================

export interface BehaviorGroupResult {
  readonly groupId: BehaviorGroupId;
  readonly role: BehaviorGroupRole;
  readonly configuredWeight: number;
  readonly effectiveWeight: number;
  readonly available: boolean;
  readonly score: number | null;
  readonly coverage: number;
  readonly evaluatedMetrics: readonly BehaviorMetricEvaluation[];
  readonly excludedMetrics: readonly BehaviorMetricEvaluation[];
  readonly explanation: string;
}

export interface BehaviorIntegrityResult {
  readonly summaryVerificationAvailable: boolean;
  readonly note: string;
}

export interface BehaviorFeatureSummary {
  readonly schemaVersion: typeof BEHAVIOR_FEATURE_SCHEMA_VERSION;
  readonly eventCount: number;
  readonly distinctPageCount: number | null;
  readonly batchDurationMs: number | null;
  readonly clickIntervalMs: number | null;
  readonly clicksPerPage: number | null;
  readonly rageClickCountPerPage: number | null;
  readonly scrollDepthPercent: number | null;
  readonly dwellMs: number | null;
  readonly dwellVarianceMs: number | null;
  readonly shortDwellRatio: number | null;
  readonly pageViewIntervalMs: number | null;
  readonly pageNavigationsPerMinute: number | null;
  readonly eventsPerBatch: number | null;
  readonly longPauseCountPerSession: number | null;
  readonly timestampOrderViolations: number | null;
}

export interface BehaviorSignalResult {
  readonly featureSchemaVersion: typeof BEHAVIOR_FEATURE_SCHEMA_VERSION;
  readonly scoringVersion: typeof BEHAVIOR_SCORING_VERSION;
  /** Automation likelihood in [0, 1], or null when no group is available. */
  readonly score: number | null;
  readonly confidence: number;
  readonly coverage: number;
  readonly groups: readonly BehaviorGroupResult[];
  readonly weakEvidence: readonly BehaviorEvidenceItem[];
  readonly strongEvidence: readonly BehaviorEvidenceItem[];
  readonly routerEligibleEvidence: readonly BehaviorEvidenceItem[];
  readonly featureSummary: BehaviorFeatureSummary;
  readonly integrity: BehaviorIntegrityResult;
  readonly configurationIssues: readonly string[];
}

// ======================================================
// 13. Group Evaluation
// ======================================================

function evaluateGroupMetrics(
  groupId: BehaviorGroupId,
  features: BehaviorFeatures,
  timelineAnalysis: TimelineAnalysis,
): {
  evaluated: BehaviorMetricEvaluation[];
  excluded: BehaviorMetricEvaluation[];
} {
  const evaluated: BehaviorMetricEvaluation[] = [];
  const excluded: BehaviorMetricEvaluation[] = [];
  const metricIds = GROUP_METRICS[groupId];

  for (let i = 0; i < metricIds.length; i++) {
    const metricId = metricIds[i] as BehaviorMetricId;
    const featureId = METRIC_FEATURE[metricId];
    const feature = features.features[featureId];
    const config = BEHAVIOR_METRIC_THRESHOLDS[metricId];
    const thresholdReference = `${metricId}: human[${config.human.min}, ${config.human.max}] automated[${config.automated.min}, ${config.automated.max}]`;

    if (!isMetricApplicableForModality(metricId, features.meta.modality)) {
      excluded.push({
        metricId,
        group: groupId,
        score: null,
        available: false,
        unavailableReason: "not_applicable",
        contributesScore: false,
        measuredValue: null,
        thresholdReference,
      });
      continue;
    }

    if (!feature.available) {
      excluded.push({
        metricId,
        group: groupId,
        score: null,
        available: false,
        unavailableReason: feature.unavailableReason,
        contributesScore: false,
        measuredValue: null,
        thresholdReference,
      });
      continue;
    }

    const { score, ambiguous } = scoreMetricAgainstThresholds(
      metricId,
      feature.value,
    );

    if (ambiguous) {
      excluded.push({
        metricId,
        group: groupId,
        score: null,
        available: false,
        unavailableReason: "configuration_ambiguous",
        contributesScore: false,
        measuredValue: feature.value,
        thresholdReference,
      });
      continue;
    }

    if (score === null) {
      excluded.push({
        metricId,
        group: groupId,
        score: null,
        available: false,
        unavailableReason: "insufficient_data",
        contributesScore: false,
        measuredValue: feature.value,
        thresholdReference,
      });
      continue;
    }

    evaluated.push({
      metricId,
      group: groupId,
      score: round(score),
      available: true,
      unavailableReason: null,
      contributesScore: true,
      measuredValue: feature.value,
      thresholdReference,
    });
  }

  // The timeline slot informs coverage but must never add statistical
  // points; contradictions are represented in the evidence system only.
  if (groupId === "navigationTiming") {
    const entry: BehaviorMetricEvaluation = {
      metricId: "timelineConsistency",
      group: groupId,
      score: null,
      available: timelineAnalysis.available,
      unavailableReason: timelineAnalysis.unavailableReason,
      contributesScore: false,
      measuredValue: timelineAnalysis.comparedCount,
      thresholdReference: `minPageRequestsForEvaluation: ${BEHAVIOR_EVENT_LIMITS.minPageRequestsForEvaluation}`,
    };
    if (entry.available) evaluated.push(entry);
    else excluded.push(entry);
  }

  return { evaluated, excluded };
}

function buildGroupResult(
  groupId: BehaviorGroupId,
  features: BehaviorFeatures,
  timelineAnalysis: TimelineAnalysis,
  similarity: BehaviorSimilarityAssessment | null | undefined,
): BehaviorGroupResult {
  const role = BEHAVIOR_GROUP_ROLES[groupId];
  const configuredWeight = BEHAVIOR_GROUP_WEIGHTS[groupId];

  if (groupId === "scrollProgression") {
    return buildSimilarityGroup(groupId, role, configuredWeight, similarity);
  }

  const { evaluated, excluded } = evaluateGroupMetrics(
    groupId,
    features,
    timelineAnalysis,
  );

  const scored = evaluated.filter(
    (m) => m.contributesScore && m.score !== null,
  );
  const coverageSlots = evaluated.length + excluded.length;
  const coverage =
    coverageSlots > 0 ? clamp01(evaluated.length / coverageSlots) : 0;

  if (scored.length === 0) {
    return {
      groupId,
      role,
      configuredWeight,
      effectiveWeight: 0,
      available: false,
      score: null,
      coverage: round(coverage),
      evaluatedMetrics: evaluated,
      excludedMetrics: excluded,
      explanation: `No scorable metric available for role ${role}.`,
    };
  }

  let sum = 0;
  for (let i = 0; i < scored.length; i++) sum += scored[i]?.score ?? 0;
  const groupScore = clamp01(sum / scored.length);

  return {
    groupId,
    role,
    configuredWeight,
    effectiveWeight: 0,
    available: true,
    score: round(groupScore),
    coverage: round(coverage),
    evaluatedMetrics: evaluated,
    excludedMetrics: excluded,
    explanation: `Role ${role} scored from ${scored.length} metric(s) with equal weighting.`,
  };
}

function buildSimilarityGroup(
  groupId: BehaviorGroupId,
  role: BehaviorGroupRole,
  configuredWeight: number,
  similarity: BehaviorSimilarityAssessment | null | undefined,
): BehaviorGroupResult {
  const thresholdReference = `minEventsObserved: ${BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved}, minPageRequestsObserved: ${BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved}, minIndependentGroups: ${BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups}`;

  const isExactMatch =
    !!similarity && similarity.status === "compared" && similarity.exactMatch;

  const rich =
    isExactMatch &&
    similarity.samplePointCount >=
      BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved &&
    similarity.pageCount >=
      BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved &&
    similarity.dimensionCount >=
      BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups;

  if (!rich) {
    const reason =
      !similarity || similarity.status === "unavailable"
        ? "No trusted similarity assessment supplied."
        : similarity.status === "no_history"
          ? "No historical data available."
          : similarity.status === "insufficient_history"
            ? "Historical data is insufficient for comparison."
            : !isExactMatch
              ? "Historical comparison is not an exact match."
              : "Exact historical match on sparse data; reported as weak evidence only and deliberately withheld from the score.";

    return {
      groupId,
      role,
      configuredWeight,
      effectiveWeight: 0,
      available: false,
      score: null,
      coverage: 0,
      evaluatedMetrics: [],
      excludedMetrics: [
        {
          metricId: "historicalSimilarity",
          group: groupId,
          score: null,
          available: false,
          unavailableReason: isExactMatch
            ? "insufficient_data"
            : "protocol_unsupported",
          contributesScore: false,
          measuredValue: isExactMatch ? similarity.samplePointCount : null,
          thresholdReference,
        },
      ],
      explanation: reason,
    };
  }

  return {
    groupId,
    role,
    configuredWeight,
    effectiveWeight: 0,
    available: true,
    score: 1,
    coverage: 1,
    evaluatedMetrics: [
      {
        metricId: "historicalSimilarity",
        group: groupId,
        score: 1,
        available: true,
        unavailableReason: null,
        contributesScore: true,
        measuredValue: similarity.samplePointCount,
        thresholdReference,
      },
    ],
    excludedMetrics: [],
    explanation: "Exact historical match supported by sufficient richness.",
  };
}

// ======================================================
// 14. Confidence
// ======================================================

function calculateConfidence(
  eventCount: number,
  coverage: number,
  isFirstBatch: boolean,
  hasAnyAvailableGroup: boolean,
): number {
  if (!hasAnyAvailableGroup) return 0;

  let base = 1;
  if (isFirstBatch)
    base = Math.min(base, BEHAVIOR_CONFIDENCE_THRESHOLDS.minimumForEvaluation);

  const minEvents = BEHAVIOR_EVENT_LIMITS.minEventsForEvaluation;
  const eventCeiling = minEvents > 0 ? clamp01(eventCount / minEvents) : 1;

  // Below 50% coverage the confidence is capped at 0.5; above it the cap
  // rises continuously to 1.0 so there is no hard cliff.
  const coverageCap = coverage < 0.5 ? 0.5 : clamp01(0.5 + (coverage - 0.5));

  const confidence = Math.min(base, eventCeiling, coverageCap);
  return round(clamp01(confidence));
}

// ======================================================
// 15. Evidence Construction
// ======================================================

function buildEvidence(
  features: BehaviorFeatures,
  input: BehaviorSignalInput,
  timelineAnalysis: TimelineAnalysis,
): { weak: BehaviorEvidenceItem[]; strong: BehaviorEvidenceItem[] } {
  const weak: BehaviorEvidenceItem[] = [];
  const strong: BehaviorEvidenceItem[] = [];

  const previous = input.previousBatch ?? null;
  const currentSeq = features.meta.seq;
  const currentDigest = features.meta.batchDigest;

  if (previous) {
    if (
      previous.lastAcceptedDigest !== null &&
      previous.lastAcceptedDigest === currentDigest
    ) {
      strong.push({
        code: "BATCH_EXACT_REPLAY",
        strength: "strong",
        reason: "Batch content digest matches the last accepted batch.",
        measuredValue: null,
        thresholdReference: "trusted previous-batch context",
        routerEligible: false,
      });
    }

    if (previous.lastAcceptedSeq !== null) {
      if (currentSeq === previous.lastAcceptedSeq) {
        strong.push({
          code: "BATCH_SEQUENCE_REUSE",
          strength: "strong",
          reason: "Batch sequence number was already accepted.",
          measuredValue: currentSeq,
          thresholdReference: "trusted previous-batch context",
          routerEligible: false,
        });
      } else if (currentSeq < previous.lastAcceptedSeq) {
        strong.push({
          code: "BATCH_SEQUENCE_REGRESSION",
          strength: "strong",
          reason: "Batch sequence number moved backwards.",
          measuredValue: currentSeq,
          thresholdReference: "trusted previous-batch context",
          routerEligible: false,
        });
      }
    }
  }

  const similarity = input.similarity ?? null;
  if (similarity && similarity.status === "compared" && similarity.exactMatch) {
    const rich =
      similarity.samplePointCount >=
        BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved &&
      similarity.pageCount >=
        BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved &&
      similarity.dimensionCount >=
        BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups;

    const item: BehaviorEvidenceItem = {
      code: rich
        ? "HISTORICAL_EXACT_MATCH_RICH"
        : "HISTORICAL_EXACT_MATCH_SPARSE",
      strength: rich ? "strong" : "weak",
      reason: rich
        ? "Exact historical match supported by sufficient richness."
        : "Exact historical match on sparse data; a single-page visit can produce this naturally.",
      measuredValue: similarity.samplePointCount,
      thresholdReference: `minEventsObserved: ${BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved}, minPageRequestsObserved: ${BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved}`,
      routerEligible: false,
    };
    if (rich) strong.push(item);
    else weak.push(item);
  }

  if (
    timelineAnalysis.available &&
    timelineAnalysis.contradictions.length > 0
  ) {
    const contradictions = timelineAnalysis.contradictions;
    const impossible = contradictions.filter((c) => c.impossible);
    const thresholdReference = `intervalJitterToleranceMs: ${BEHAVIOR_TIME_TOLERANCES.intervalJitterToleranceMs}, timestampSkewToleranceMs: ${BEHAVIOR_TIME_TOLERANCES.timestampSkewToleranceMs}`;

    if (impossible.length > 0) {
      const worst = impossible.reduce((a, b) =>
        b.excessMs > a.excessMs ? b : a,
      );
      strong.push({
        code: "TIMELINE_CONTRADICTION_IMPOSSIBLE",
        strength: "strong",
        reason:
          "Claimed dwell exceeds the observed interval beyond any configured clock-skew allowance.",
        measuredValue: round(worst.excessMs),
        thresholdReference,
        routerEligible: false,
      });
    } else if (contradictions.length >= 2) {
      strong.push({
        code: "TIMELINE_CONTRADICTION_REPEATED",
        strength: "strong",
        reason: "Repeated dwell-versus-interval contradictions observed.",
        measuredValue: contradictions.length,
        thresholdReference,
        routerEligible: false,
      });
    } else {
      const only = contradictions[0] as TimelineContradiction;
      weak.push({
        code: "TIMELINE_CONTRADICTION",
        strength: "weak",
        reason:
          "A single dwell-versus-interval discrepancy beyond the configured jitter tolerance.",
        measuredValue: round(only.excessMs),
        thresholdReference,
        routerEligible: false,
      });
    }
  }

  return { weak, strong };
}

// ======================================================
// 16. Primary Scoring Function
// ======================================================

/**
 * Produces a deterministic, explainable behavioral result.
 *
 * Pure: historical, replay, and timeline context must be supplied
 * explicitly. No Redis, network, clock, randomness, or hidden state.
 */
export function calculateBehaviorSignals(
  input: BehaviorSignalInput,
): BehaviorSignalResult {
  const features = input.features;
  const timelineAnalysis = analyzeTimeline(features, input.timeline ?? null);

  const configurationIssues: string[] = [];
  const groups: BehaviorGroupResult[] = [];

  for (let i = 0; i < BEHAVIOR_GROUP_IDS.length; i++) {
    const groupId = BEHAVIOR_GROUP_IDS[i] as BehaviorGroupId;
    const result = buildGroupResult(
      groupId,
      features,
      timelineAnalysis,
      input.similarity ?? null,
    );
    groups.push(result);

    for (const metric of result.excludedMetrics) {
      if (metric.unavailableReason === "configuration_ambiguous") {
        configurationIssues.push(
          `Metric ${metric.metricId} has overlapping human/automated bands and cannot be interpreted safely.`,
        );
      }
    }
  }

  // ---- Weight redistribution ----
  let availableWeight = 0;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i] as BehaviorGroupResult;
    if (g.available) availableWeight += g.configuredWeight;
  }

  const coverage = clamp01(availableWeight / BEHAVIOR_MAX_TOTAL_POINTS);

  const redistributed: BehaviorGroupResult[] = groups.map((g) => ({
    ...g,
    effectiveWeight:
      g.available && availableWeight > 0
        ? round(g.configuredWeight / availableWeight)
        : 0,
  }));

  // ---- Final score ----
  let score: number | null = null;
  if (availableWeight > 0) {
    let weighted = 0;
    for (let i = 0; i < redistributed.length; i++) {
      const g = redistributed[i] as BehaviorGroupResult;
      if (g.available && g.score !== null) {
        weighted += g.effectiveWeight * g.score;
      }
    }
    score = round(clamp01(weighted));
  }

  // ---- Confidence ----
  const batchOrdinal =
    typeof input.batchOrdinal === "number" &&
    Number.isFinite(input.batchOrdinal)
      ? input.batchOrdinal
      : features.meta.seq;
  const isFirstBatch = batchOrdinal <= 1;

  const confidence = calculateConfidence(
    features.meta.eventCount,
    coverage,
    isFirstBatch,
    availableWeight > 0,
  );

  // ---- Evidence ----
  const { weak, strong } = buildEvidence(features, input, timelineAnalysis);

  const decisiveGateSatisfied =
    features.meta.eventCount >= BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved &&
    confidence >= BEHAVIOR_DECISIVE_EVIDENCE.minConfidence &&
    redistributed.some(
      (g) => g.groupId === "sessionConsistency" && g.available,
    );

  const finalizedStrong = strong.map((item) => ({
    ...item,
    routerEligible: decisiveGateSatisfied,
  }));

  const routerEligible = finalizedStrong.filter((item) => item.routerEligible);

  const f = features.features;

  return {
    featureSchemaVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
    scoringVersion: BEHAVIOR_SCORING_VERSION,
    score,
    confidence,
    coverage: round(coverage),
    groups: redistributed,
    weakEvidence: weak,
    strongEvidence: finalizedStrong,
    routerEligibleEvidence: routerEligible,
    featureSummary: {
      schemaVersion: BEHAVIOR_FEATURE_SCHEMA_VERSION,
      eventCount: features.meta.eventCount,
      distinctPageCount: f.distinctPageCount.value,
      batchDurationMs: f.batchDurationMs.value,
      clickIntervalMs: f.clickIntervalMs.value,
      clicksPerPage: f.clicksPerPage.value,
      rageClickCountPerPage: f.rageClickCountPerPage.value,
      scrollDepthPercent: f.scrollDepthPercent.value,
      dwellMs: f.dwellMs.value,
      dwellVarianceMs: f.dwellVarianceMs.value,
      shortDwellRatio: f.shortDwellRatio.value,
      pageViewIntervalMs: f.pageViewIntervalMs.value,
      pageNavigationsPerMinute: f.pageNavigationsPerMinute.value,
      eventsPerBatch: f.eventsPerBatch.value,
      longPauseCountPerSession: f.longPauseCountPerSession.value,
      timestampOrderViolations: f.timestampOrderViolations.value,
    },
    integrity: {
      summaryVerificationAvailable: false,
      note: PROTOCOL_NO_SUMMARY_NOTE,
    },
    configurationIssues,
  };
}
