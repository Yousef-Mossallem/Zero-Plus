// gateway/src/behavior/settings.ts
// ==================================================================
// Zero Plus Gateway - Behavior Settings Normalization
// ------------------------------------------------------------------
// Transforms raw Behavior policy values from Backend into a safe,
// deterministic, fail-closed BehaviorSettings object.
//
// Follows the same philosophy as core/policy.engine.ts:
//   - Never mutates the input object.
//   - Validates each field independently; one malformed field falls
//     back to its own safe default without invalidating valid fields.
//   - Fail-closed: missing, null, or malformed enablement flag keeps
//     Behavior tracking disabled.
//   - Does NOT introduce a second policy cache or network calls.
// ==================================================================

import type { BehaviorPolicySettings } from "../types/index.js";

export const BEHAVIOR_MIN_RETENTION_DAYS = 1;
export const BEHAVIOR_MAX_RETENTION_DAYS = 365;
export const BEHAVIOR_MIN_SAMPLE_RATE = 0;
export const BEHAVIOR_MAX_SAMPLE_RATE = 100;
export const BEHAVIOR_MAX_EXCLUDED_PATHS = 100;
export const BEHAVIOR_MAX_EXCLUDED_PATH_LENGTH = 200;
const MAX_RAW_EXCLUDED_PATHS_SCAN = 1000;

// Matches Backend policies.schema.ts: literal path starting with /,
// no whitespace, no query string (?), no fragment (#).
const LITERAL_PATH_REGEX = /^\/[^?#\s]*$/;

export type BehaviorSettings = Readonly<BehaviorPolicySettings>;

export interface ResolvedBehaviorSettings {
  readonly settings: BehaviorSettings;
  readonly enabled: boolean;
  readonly usedFallback: boolean;
}

export const DEFAULT_BEHAVIOR_SETTINGS: BehaviorSettings = Object.freeze({
  enableBehaviorTracking: false,
  behaviorRetentionDays: 30,
  behaviorSampleRate: 0,
  behaviorExcludedPaths: Object.freeze([]) as unknown as string[],
  behaviorCollectMouse: false,
  behaviorRequireConsent: false,
  behaviorUseBeacon: true,
});

function isValidRetentionDays(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= BEHAVIOR_MIN_RETENTION_DAYS &&
    value <= BEHAVIOR_MAX_RETENTION_DAYS
  );
}

function isValidSamplingPercentage(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= BEHAVIOR_MIN_SAMPLE_RATE &&
    value <= BEHAVIOR_MAX_SAMPLE_RATE
  );
}

function normalizeExcludedPaths(value: unknown): {
  paths: string[];
  usedFallback: boolean;
} {
  if (!Array.isArray(value)) {
    return { paths: [], usedFallback: true };
  }

  let usedFallback = false;
  const seen = new Set<string>();
  const normalized: string[] = [];

  const scanLimit = Math.min(value.length, MAX_RAW_EXCLUDED_PATHS_SCAN);
  if (value.length > MAX_RAW_EXCLUDED_PATHS_SCAN) {
    usedFallback = true;
  }

  for (let i = 0; i < scanLimit; i++) {
    const entry: unknown = value[i];
    if (typeof entry !== "string") {
      usedFallback = true;
      continue;
    }

    const trimmed = entry.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > BEHAVIOR_MAX_EXCLUDED_PATH_LENGTH ||
      !LITERAL_PATH_REGEX.test(trimmed)
    ) {
      usedFallback = true;
      continue;
    }

    if (seen.has(trimmed)) {
      usedFallback = true;
      continue;
    }

    if (normalized.length >= BEHAVIOR_MAX_EXCLUDED_PATHS) {
      usedFallback = true;
      break;
    }

    seen.add(trimmed);
    normalized.push(trimmed);
  }

  return { paths: normalized, usedFallback };
}

/**
 * Normalizes raw Backend Behavior policy fields into a safe, immutable
 * BehaviorSettings object. Never throws and never mutates input.
 */
export function resolveBehaviorSettings(
  raw?: Partial<BehaviorPolicySettings> | Record<string, unknown> | null,
): ResolvedBehaviorSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      settings: Object.freeze({
        ...DEFAULT_BEHAVIOR_SETTINGS,
        behaviorExcludedPaths: [],
      }),
      enabled: false,
      usedFallback: true,
    };
  }

  const input = raw as Record<string, unknown>;
  let usedFallback = false;

  let enableBehaviorTracking = DEFAULT_BEHAVIOR_SETTINGS.enableBehaviorTracking;
  if (typeof input.enableBehaviorTracking === "boolean") {
    enableBehaviorTracking = input.enableBehaviorTracking;
  } else {
    usedFallback = true;
  }

  let behaviorRetentionDays = DEFAULT_BEHAVIOR_SETTINGS.behaviorRetentionDays;
  if (isValidRetentionDays(input.behaviorRetentionDays)) {
    behaviorRetentionDays = input.behaviorRetentionDays;
  } else {
    usedFallback = true;
  }

  let behaviorSampleRate = DEFAULT_BEHAVIOR_SETTINGS.behaviorSampleRate;
  if (isValidSamplingPercentage(input.behaviorSampleRate)) {
    behaviorSampleRate = input.behaviorSampleRate;
  } else {
    usedFallback = true;
  }

  const excludedResult = normalizeExcludedPaths(input.behaviorExcludedPaths);
  if (excludedResult.usedFallback) {
    usedFallback = true;
  }

  let behaviorCollectMouse = DEFAULT_BEHAVIOR_SETTINGS.behaviorCollectMouse;
  if (typeof input.behaviorCollectMouse === "boolean") {
    behaviorCollectMouse = input.behaviorCollectMouse;
  } else {
    usedFallback = true;
  }

  let behaviorRequireConsent = DEFAULT_BEHAVIOR_SETTINGS.behaviorRequireConsent;
  if (typeof input.behaviorRequireConsent === "boolean") {
    behaviorRequireConsent = input.behaviorRequireConsent;
  } else {
    usedFallback = true;
  }

  let behaviorUseBeacon = DEFAULT_BEHAVIOR_SETTINGS.behaviorUseBeacon;
  if (typeof input.behaviorUseBeacon === "boolean") {
    behaviorUseBeacon = input.behaviorUseBeacon;
  } else {
    usedFallback = true;
  }

  const settings: BehaviorSettings = Object.freeze({
    enableBehaviorTracking,
    behaviorRetentionDays,
    behaviorSampleRate,
    behaviorExcludedPaths: Object.freeze(
      excludedResult.paths,
    ) as unknown as string[],
    behaviorCollectMouse,
    behaviorRequireConsent,
    behaviorUseBeacon,
  });

  return {
    settings,
    enabled: settings.enableBehaviorTracking,
    usedFallback,
  };
}
