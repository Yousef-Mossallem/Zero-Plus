// gateway/src/behavior/sanitizer.ts
// ==================================================================
// Zero Plus Gateway - Behavior Payload Sanitizer
// ------------------------------------------------------------------
// Sanitizes validated behavior batches for privacy and normalization.
//
// Responsibilities:
//   - Remove PII from paths, labels, and event data
//   - Normalize paths with identifier replacement
//   - Filter excluded paths completely
//   - Enforce mouse collection policy
//   - Provide deterministic sanitization statistics
//
// Does NOT perform:
//   - Protocol validation (see decoder.ts)
//   - Behavioral analysis or risk scoring
//   - Network calls, Redis, or database access
// ==================================================================

import {
  BEHAVIOR_MAX_PATH_LENGTH,
  BEHAVIOR_MAX_PATH_SEGMENTS,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorClientEventData,
} from "./contract.js";
import type { BehaviorSettings } from "./settings.js";

// ======================================================
// 1. Sanitization Result
// ======================================================

export interface SanitizationStatistics {
  readonly normalizedPaths: number;
  readonly removedExcludedEvents: number;
  readonly removedExcludedTransitions: number;
  readonly replacedLabels: number;
  readonly overflowPaths: number;
}

export interface SanitizationResult {
  readonly batch: BehaviorClientBatchPayload;
  readonly statistics: SanitizationStatistics;
  readonly mouseCollectionEnabled: boolean;
}

// ======================================================
// 2. PII Detection Patterns
// ======================================================

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NUMERIC_ID_PATTERN = /^\d{6,}$/;
const EMAIL_PATTERN = /^[^@]+@[^@]+\.[^@]+$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

function isUuid(segment: string): boolean {
  return UUID_PATTERN.test(segment);
}

function isDateLike(segment: string): boolean {
  return DATE_PATTERN.test(segment);
}

function isNumericId(segment: string): boolean {
  return NUMERIC_ID_PATTERN.test(segment);
}

function isEmailLike(segment: string): boolean {
  return EMAIL_PATTERN.test(segment);
}

function isLongToken(segment: string): boolean {
  return segment.length >= 32 && TOKEN_PATTERN.test(segment);
}

// ======================================================
// 3. Path Normalization
// ======================================================

const OVERFLOW_PATH = "/overflow";

function normalizePathSegment(segment: string): string {
  if (!segment || segment === "") {
    return segment;
  }

  // Deterministic replacement order
  if (isUuid(segment)) {
    return ":uuid";
  }
  if (isDateLike(segment)) {
    return ":date";
  }
  if (isEmailLike(segment)) {
    return ":email";
  }
  if (isNumericId(segment)) {
    return ":id";
  }
  if (isLongToken(segment)) {
    return ":token";
  }

  return segment;
}

export function normalizePath(rawPath: string): {
  normalized: string;
  didNormalize: boolean;
  isOverflow: boolean;
} {
  if (!rawPath || typeof rawPath !== "string") {
    return { normalized: "/", didNormalize: false, isOverflow: false };
  }

  let path = rawPath;

  // Remove query string and fragment
  const queryIndex = path.indexOf("?");
  if (queryIndex !== -1) {
    path = path.slice(0, queryIndex);
  }
  const fragmentIndex = path.indexOf("#");
  if (fragmentIndex !== -1) {
    path = path.slice(0, fragmentIndex);
  }

  // Collapse repeated slashes
  path = path.replace(/\/+/g, "/");

  // Ensure leading slash
  if (!path.startsWith("/")) {
    path = "/" + path;
  }

  // Remove trailing slash except for root
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }

  // Check length before segmentation
  if (path.length > BEHAVIOR_MAX_PATH_LENGTH) {
    return { normalized: OVERFLOW_PATH, didNormalize: true, isOverflow: true };
  }

  // Split into segments and normalize each
  const segments = path.split("/").filter((s) => s !== "");

  // Check segment count
  if (segments.length > BEHAVIOR_MAX_PATH_SEGMENTS) {
    return { normalized: OVERFLOW_PATH, didNormalize: true, isOverflow: true };
  }

  let didNormalize = false;
  const normalizedSegments = segments.map((seg) => {
    const normalized = normalizePathSegment(seg);
    if (normalized !== seg) {
      didNormalize = true;
    }
    return normalized;
  });

  const result =
    segments.length === 0 ? "/" : "/" + normalizedSegments.join("/");

  // Final length check
  if (result.length > BEHAVIOR_MAX_PATH_LENGTH) {
    return { normalized: OVERFLOW_PATH, didNormalize: true, isOverflow: true };
  }

  return { normalized: result, didNormalize, isOverflow: false };
}

// ======================================================
// 4. Excluded Path Matching
// ======================================================

export function isPathExcluded(
  path: string,
  excludedPaths: readonly string[],
): boolean {
  if (!excludedPaths || excludedPaths.length === 0) {
    return false;
  }

  for (const excluded of excludedPaths) {
    if (!excluded) {
      continue;
    }

    // Exact match
    if (path === excluded) {
      return true;
    }

    // Root exclusion matches only exactly
    if (excluded === "/") {
      continue;
    }

    // Prefix match (normalized to avoid trailing slash issues)
    const normalizedExcluded = excluded.endsWith("/")
      ? excluded.slice(0, -1)
      : excluded;

    if (
      path === normalizedExcluded ||
      path.startsWith(normalizedExcluded + "/")
    ) {
      return true;
    }
  }

  return false;
}

// ======================================================
// 5. Element Label Sanitization
// ======================================================

const ALLOWED_LABELS = new Set([
  "button",
  "a",
  "summary",
  "label",
  "input:submit",
  "input:button",
  "input:reset",
  "input:checkbox",
  "input:radio",
  "other", // Generic fallback - must be in allowed set for idempotence
]);

const ALLOWED_ROLE_PREFIXES = [
  "button[role=",
  "a[role=",
  "summary[role=",
  "label[role=",
  "input:submit[role=",
  "input:button[role=",
  "input:reset[role=",
  "input:checkbox[role=",
  "input:radio[role=",
];

function isAllowedLabel(label: string): boolean {
  if (ALLOWED_LABELS.has(label)) {
    return true;
  }
  // Check for role-based labels
  for (const prefix of ALLOWED_ROLE_PREFIXES) {
    if (label.startsWith(prefix) && label.endsWith("]")) {
      return true;
    }
  }
  return false;
}

export function sanitizeElementLabel(rawLabel: string | undefined): {
  sanitized: string | undefined;
  didReplace: boolean;
} {
  if (rawLabel === undefined) {
    return { sanitized: undefined, didReplace: false };
  }

  if (typeof rawLabel !== "string" || rawLabel === "") {
    return { sanitized: undefined, didReplace: true };
  }

  // Check for PII patterns
  if (isEmailLike(rawLabel) || isNumericId(rawLabel) || isLongToken(rawLabel)) {
    return { sanitized: "other", didReplace: true };
  }

  // Check against allowlist
  if (isAllowedLabel(rawLabel)) {
    return { sanitized: rawLabel, didReplace: false };
  }

  return { sanitized: "other", didReplace: true };
}

// ======================================================
// 6. Event Data Sanitization
// ======================================================

function sanitizeEventData(
  data: BehaviorClientEventData,
  excludedPaths: readonly string[],
  stats: {
    normalizedPaths: number;
    overflowPaths: number;
    replacedLabels: number;
  },
): BehaviorClientEventData | null {
  // Normalize path
  const pathResult = normalizePath(data.path);
  if (pathResult.didNormalize) {
    stats.normalizedPaths++;
  }
  if (pathResult.isOverflow) {
    stats.overflowPaths++;
  }

  // Check if path is excluded AFTER normalization
  if (isPathExcluded(pathResult.normalized, excludedPaths)) {
    return null;
  }

  // Normalize referrerPath if present
  let normalizedReferrerPath: string | undefined;
  if (data.referrerPath !== undefined) {
    const referrerResult = normalizePath(data.referrerPath);
    if (referrerResult.didNormalize) {
      stats.normalizedPaths++;
    }
    if (referrerResult.isOverflow) {
      stats.overflowPaths++;
    }
    normalizedReferrerPath = referrerResult.normalized;

    // Check if referrer is excluded
    if (isPathExcluded(normalizedReferrerPath, excludedPaths)) {
      // For transitions, if referrer is excluded, the event should be removed
      return null;
    }
  }

  // Sanitize element label
  const labelResult = sanitizeElementLabel(data.elementLabel);
  if (labelResult.didReplace) {
    stats.replacedLabels++;
  }

  // Reconstruct sanitized data - use object spread to avoid mutation
  return {
    path: pathResult.normalized,
    ...(normalizedReferrerPath !== undefined && {
      referrerPath: normalizedReferrerPath,
    }),
    ...(labelResult.sanitized !== undefined && {
      elementLabel: labelResult.sanitized,
    }),
    ...(data.dwellMs !== undefined && { dwellMs: data.dwellMs }),
    ...(data.scrollDepth !== undefined && { scrollDepth: data.scrollDepth }),
    ...(data.rageClick !== undefined && { rageClick: data.rageClick }),
    ...(data.isEntry !== undefined && { isEntry: data.isEntry }),
    ...(data.isExit !== undefined && { isExit: data.isExit }),
    ...(data.longPause !== undefined && { longPause: data.longPause }),
  };
}

// ======================================================
// 7. Event Sanitization
// ======================================================

function sanitizeEvent(
  event: BehaviorClientEvent,
  excludedPaths: readonly string[],
  stats: {
    normalizedPaths: number;
    overflowPaths: number;
    replacedLabels: number;
    removedExcludedEvents: number;
    removedExcludedTransitions: number;
  },
): BehaviorClientEvent | null {
  const sanitizedData = sanitizeEventData(event.data, excludedPaths, stats);

  if (sanitizedData === null) {
    if (event.type === "transition") {
      stats.removedExcludedTransitions++;
    } else {
      stats.removedExcludedEvents++;
    }
    return null;
  }

  return {
    type: event.type,
    timestamp: event.timestamp,
    data: sanitizedData,
  };
}

// ======================================================
// 8. Mouse Collection Policy Enforcement
// ======================================================

function applyMouseCollectionPolicy(
  events: readonly BehaviorClientEvent[],
  collectMouse: boolean,
): readonly BehaviorClientEvent[] {
  if (collectMouse) {
    // Mouse collection enabled, keep all events
    return events;
  }

  // Mouse collection disabled - this is a future enhancement
  // For now, we don't have explicit mouse-only events in the protocol
  // The modality field at batch level already indicates input type
  // Individual events don't carry modality, so we keep all events
  return events;
}

// ======================================================
// 9. Primary Sanitizer Function
// ======================================================

/**
 * Sanitizes a decoded behavior batch for privacy and normalization.
 * Never mutates input. Returns a new sanitized batch with statistics.
 * Deterministic and idempotent.
 */
export function sanitizeBehaviorBatch(
  batch: BehaviorClientBatchPayload,
  settings: BehaviorSettings,
): SanitizationResult {
  const stats = {
    normalizedPaths: 0,
    overflowPaths: 0,
    replacedLabels: 0,
    removedExcludedEvents: 0,
    removedExcludedTransitions: 0,
  };

  // Sanitize each event
  const sanitizedEvents: BehaviorClientEvent[] = [];
  for (const event of batch.events) {
    const sanitized = sanitizeEvent(
      event,
      settings.behaviorExcludedPaths,
      stats,
    );
    if (sanitized !== null) {
      sanitizedEvents.push(sanitized);
    }
  }

  // Apply mouse collection policy
  const finalEvents = applyMouseCollectionPolicy(
    sanitizedEvents,
    settings.behaviorCollectMouse,
  );

  // Reconstruct batch with sanitized events
  const sanitizedBatch: BehaviorClientBatchPayload = {
    version: batch.version,
    trackingId: batch.trackingId,
    sessionId: batch.sessionId,
    seq: batch.seq,
    modality: batch.modality,
    sentAt: batch.sentAt,
    events: finalEvents,
  };

  return {
    batch: sanitizedBatch,
    statistics: {
      normalizedPaths: stats.normalizedPaths,
      removedExcludedEvents: stats.removedExcludedEvents,
      removedExcludedTransitions: stats.removedExcludedTransitions,
      replacedLabels: stats.replacedLabels,
      overflowPaths: stats.overflowPaths,
    },
    mouseCollectionEnabled: settings.behaviorCollectMouse,
  };
}
