import { describe, expect, it } from "vitest";
import {
  BEHAVIOR_MAX_EXCLUDED_PATHS,
  BEHAVIOR_MAX_EXCLUDED_PATH_LENGTH,
  DEFAULT_BEHAVIOR_SETTINGS,
  resolveBehaviorSettings,
} from "../../src/behavior/settings.js";

describe("Step 36: resolveBehaviorSettings", () => {
  it("A. handles null policy safely and fails closed", () => {
    const res = resolveBehaviorSettings(null);
    expect(res.enabled).toBe(false);
    expect(res.usedFallback).toBe(true);
    expect(res.settings.enableBehaviorTracking).toBe(false);
    expect(res.settings.behaviorSampleRate).toBe(0);
    expect(res.settings.behaviorRetentionDays).toBe(30);
    expect(res.settings.behaviorExcludedPaths).toEqual([]);
  });

  it("B. handles undefined and non-object policy safely", () => {
    for (const bad of [undefined, "invalid", 123, []] as unknown[]) {
      const res = resolveBehaviorSettings(bad as null);
      expect(res.enabled).toBe(false);
      expect(res.usedFallback).toBe(true);
      expect(res.settings.enableBehaviorTracking).toBe(false);
    }
  });

  it("C. missing Behavior configuration keeps tracking disabled", () => {
    const res = resolveBehaviorSettings({});
    expect(res.enabled).toBe(false);
    expect(res.usedFallback).toBe(true);
    expect(res.settings).toEqual({
      ...DEFAULT_BEHAVIOR_SETTINGS,
      behaviorExcludedPaths: [],
    });
  });

  it("D. preserves fully valid configuration including boundaries 0 and 100", () => {
    const res = resolveBehaviorSettings({
      enableBehaviorTracking: true,
      behaviorRetentionDays: 90,
      behaviorSampleRate: 100,
      behaviorExcludedPaths: ["/admin", "/health"],
      behaviorCollectMouse: true,
      behaviorRequireConsent: true,
      behaviorUseBeacon: false,
    });
    expect(res.enabled).toBe(true);
    expect(res.usedFallback).toBe(false);
    expect(res.settings).toEqual({
      enableBehaviorTracking: true,
      behaviorRetentionDays: 90,
      behaviorSampleRate: 100,
      behaviorExcludedPaths: ["/admin", "/health"],
      behaviorCollectMouse: true,
      behaviorRequireConsent: true,
      behaviorUseBeacon: false,
    });

    const zeroSample = resolveBehaviorSettings({
      enableBehaviorTracking: true,
      behaviorRetentionDays: 1,
      behaviorSampleRate: 0,
      behaviorExcludedPaths: [],
      behaviorCollectMouse: false,
      behaviorRequireConsent: false,
      behaviorUseBeacon: true,
    });
    expect(zeroSample.usedFallback).toBe(false);
    expect(zeroSample.settings.behaviorSampleRate).toBe(0);
  });

  it("E1. falls back on invalid sampling percentage while preserving valid fields", () => {
    const invalidRates = [
      -1,
      100.01,
      101,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "50",
      null,
      {},
    ];

    for (const badRate of invalidRates) {
      const res = resolveBehaviorSettings({
        enableBehaviorTracking: true,
        behaviorRetentionDays: 14,
        behaviorSampleRate: badRate as unknown as number,
        behaviorExcludedPaths: ["/login"],
        behaviorCollectMouse: true,
        behaviorRequireConsent: false,
        behaviorUseBeacon: true,
      });

      expect(res.usedFallback).toBe(true);
      expect(res.settings.behaviorSampleRate).toBe(
        DEFAULT_BEHAVIOR_SETTINGS.behaviorSampleRate,
      );
      // Independent valid fields remain intact
      expect(res.enabled).toBe(true);
      expect(res.settings.behaviorRetentionDays).toBe(14);
      expect(res.settings.behaviorExcludedPaths).toEqual(["/login"]);
      expect(res.settings.behaviorCollectMouse).toBe(true);
    }
  });

  it("E2. normalizes excluded paths: trims, deduplicates, drops invalid entries, bounds length & count", () => {
    const nonArray = resolveBehaviorSettings({
      enableBehaviorTracking: true,
      behaviorExcludedPaths: "/admin" as unknown as string[],
    });
    expect(nonArray.settings.behaviorExcludedPaths).toEqual([]);
    expect(nonArray.usedFallback).toBe(true);

    const overlong = "/" + "a".repeat(BEHAVIOR_MAX_EXCLUDED_PATH_LENGTH);
    const res = resolveBehaviorSettings({
      enableBehaviorTracking: true,
      behaviorExcludedPaths: [
        "  /admin  ",
        "/admin", // duplicate
        "",
        "   ",
        123 as unknown as string,
        "no-leading-slash",
        "https://evil.com/path",
        "/with?query=1",
        "/with#fragment",
        "/with space",
        overlong,
        "/ok",
      ],
    });
    expect(res.usedFallback).toBe(true);
    expect(res.settings.behaviorExcludedPaths).toEqual(["/admin", "/ok"]);

    const huge = Array.from({ length: 1500 }, (_, i) => `/p${i}`);
    const bounded = resolveBehaviorSettings({
      enableBehaviorTracking: true,
      behaviorExcludedPaths: huge,
    });
    expect(bounded.usedFallback).toBe(true);
    expect(bounded.settings.behaviorExcludedPaths.length).toBe(
      BEHAVIOR_MAX_EXCLUDED_PATHS,
    );
  });

  it("F. fails closed when enableBehaviorTracking is missing or non-boolean", () => {
    for (const flag of [undefined, null, "true", 1, {}, []]) {
      const res = resolveBehaviorSettings({
        enableBehaviorTracking: flag as unknown as boolean,
        behaviorSampleRate: 100,
      });
      expect(res.enabled).toBe(false);
      expect(res.settings.enableBehaviorTracking).toBe(false);
    }
  });

  it("G. does not mutate frozen input policy objects", () => {
    const input = Object.freeze({
      enableBehaviorTracking: true,
      behaviorRetentionDays: 30,
      behaviorSampleRate: 50,
      behaviorExcludedPaths: Object.freeze([
        " /a ",
        "/b",
      ]) as unknown as string[],
      behaviorCollectMouse: false,
      behaviorRequireConsent: false,
      behaviorUseBeacon: true,
    });

    const res = resolveBehaviorSettings(input);
    expect(res.settings.behaviorExcludedPaths).toEqual(["/a", "/b"]);
    expect(input.behaviorExcludedPaths).toEqual([" /a ", "/b"]);
  });
});
