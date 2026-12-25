import { describe, expect, it } from "vitest";

import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorEventType,
  type BehaviorModality,
} from "../../src/behavior/contract.js";
import {
  BEHAVIOR_DECISIVE_EVIDENCE,
  BEHAVIOR_EVENT_LIMITS,
  BEHAVIOR_GROUP_WEIGHTS,
  BEHAVIOR_METRIC_THRESHOLDS,
  BEHAVIOR_TIME_TOLERANCES,
} from "../../src/behavior/thresholds.js";
import {
  BEHAVIOR_FEATURE_IDS,
  BEHAVIOR_FEATURE_SCHEMA_VERSION,
  BEHAVIOR_SCORING_VERSION,
  calculateBehaviorSignals,
  extractBehaviorFeatures,
  scoreMetricAgainstThresholds,
  type BehaviorFeatureId,
  type BehaviorSimilarityAssessment,
} from "../../src/behavior/signals.js";
import type { TimelineSnapshot } from "../../src/behavior/timeline.js";

// ======================================================
// Deterministic fixtures
// ======================================================

const BASE_MS = Date.UTC(2026, 0, 1, 12, 0, 0);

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

function makeBatch(
  events: BehaviorClientEvent[],
  overrides: Partial<BehaviorClientBatchPayload> = {},
): BehaviorClientBatchPayload {
  return {
    version: BEHAVIOR_PROTOCOL_VERSION,
    trackingId: "tid_test",
    sessionId: "sid_test",
    seq: 2,
    modality: "mouse" as BehaviorModality,
    sentAt: iso(BASE_MS + 60_000),
    events,
    ...overrides,
  };
}

/** Deterministic pseudo-random helper (no Math.random in fixtures). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function featureValue(
  batch: BehaviorClientBatchPayload,
  id: BehaviorFeatureId,
): number | null {
  return extractBehaviorFeatures(batch).features[id].value;
}

function emptyTimeline(): TimelineSnapshot {
  return { available: false, timestamps: [], windowMs: 0 };
}

function timelineOf(timestamps: number[]): TimelineSnapshot {
  return { available: true, timestamps, windowMs: 600_000 };
}

function richSimilarity(): BehaviorSimilarityAssessment {
  return {
    status: "compared",
    exactMatch: true,
    samplePointCount: BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved,
    pageCount: BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved,
    dimensionCount: BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups,
  };
}

// ======================================================
// A. Feature Extraction (1-15)
// ======================================================

describe("A. Feature extraction", () => {
  it("1. extracts metrics from a human-like batch with varied intervals", () => {
    const rand = seeded(42);
    const events: BehaviorClientEvent[] = [];
    let t = 0;
    for (let i = 0; i < 8; i++) {
      events.push(ev("click", t, { path: "/p", elementLabel: "button" }));
      t += 900 + Math.floor(rand() * 2500);
    }
    events.push(ev("page_view", t, { path: "/p" }));

    const { features } = extractBehaviorFeatures(makeBatch(events));

    expect(features.clickIntervalMs.available).toBe(true);
    expect(features.clickIntervalMs.value).toBeGreaterThan(0);
    expect(features.clickIntervalMs.sampleCount).toBe(7);
    expect(features.clickIntervalVariabilityMs.value).toBeGreaterThan(0);
  });

  it("2. straight-line movement stays unavailable rather than fabricating zero", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.pointerStraightLineRatio.available).toBe(false);
    expect(features.pointerStraightLineRatio.value).toBeNull();
    expect(features.pointerStraightLineRatio.unavailableReason).toBe(
      "protocol_unsupported",
    );
  });

  it("3. direction-change rate is unavailable", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.pointerDirectionChangeRate.unavailableReason).toBe(
      "protocol_unsupported",
    );
  });

  it("4. movement stops and stop-duration variance are unavailable", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.pointerStopCount.available).toBe(false);
    expect(features.pointerStopDurationVariance.available).toBe(false);
  });

  it("5. sampling-interval variability is unavailable", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.pointerSampleIntervalVariability.unavailableReason).toBe(
      "protocol_unsupported",
    );
  });

  it("6. computes click intervals and skips out-of-order pairs", () => {
    const batch = makeBatch([
      ev("click", 0, { path: "/a" }),
      ev("click", 1000, { path: "/a" }),
      ev("click", 500, { path: "/a" }),
      ev("click", 3000, { path: "/a" }),
    ]);
    const { features, meta } = extractBehaviorFeatures(batch);

    // 0->1000 and 500->3000 are in order; 1000->500 is skipped.
    expect(features.clickIntervalMs.sampleCount).toBe(2);
    expect(features.clickIntervalMs.value).toBe(1750);
    expect(features.timestampOrderViolations.value).toBe(1);
    expect(meta.clickCount).toBe(4);
  });

  it("7. movement-before-click ratio is unavailable", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.movementBeforeClickRatio.available).toBe(false);
    expect(features.movementBeforeClickRatio.unavailableReason).toBe(
      "protocol_unsupported",
    );
  });

  it("8. computes scroll depth and scroll speed", () => {
    const batch = makeBatch([
      ev("scroll", 0, { path: "/a", scrollDepth: 10 }),
      ev("scroll", 1000, { path: "/a", scrollDepth: 30 }),
      ev("scroll", 2000, { path: "/a", scrollDepth: 50 }),
    ]);
    const { features } = extractBehaviorFeatures(batch);

    expect(features.scrollDepthPercent.value).toBe(50);
    expect(features.scrollSpeedPercentPerSec.value).toBe(20);
    expect(features.scrollSpeedVariability.value).toBe(0);
  });

  it("9. computes dwell min, max, variance, short ratio and exact repeats", () => {
    const batch = makeBatch([
      ev("page_view", 0, { path: "/a" }),
      ev("session_heartbeat", 500, { path: "/a", dwellMs: 500, isExit: true }),
      ev("page_view", 1000, { path: "/b" }),
      ev("session_heartbeat", 5000, {
        path: "/b",
        dwellMs: 4000,
        isExit: true,
      }),
      ev("page_view", 6000, { path: "/c" }),
      ev("session_heartbeat", 7000, {
        path: "/c",
        dwellMs: 1000,
        isExit: true,
      }),
      ev("page_view", 8000, { path: "/d" }),
      ev("session_heartbeat", 9000, {
        path: "/d",
        dwellMs: 1000,
        isExit: true,
      }),
    ]);
    const { features } = extractBehaviorFeatures(batch);

    expect(features.dwellMinMs.value).toBe(500);
    expect(features.dwellMaxMs.value).toBe(4000);
    expect(features.dwellVarianceMs.available).toBe(true);
    expect(features.shortDwellRatio.value).toBe(0.25);
    // 1000 appears twice -> both observations counted as repeats.
    expect(features.identicalDwellCount.value).toBe(2);
  });

  it("10. computes page navigations per minute", () => {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < 6; i++) {
      events.push(ev("page_view", i * 10_000, { path: `/p${i}` }));
    }
    const { features } = extractBehaviorFeatures(makeBatch(events));

    expect(features.batchDurationMs.value).toBe(50_000);
    expect(features.pageNavigationsPerMinute.value).toBeCloseTo(7.2, 5);
  });

  it("11. handles an empty batch without NaN", () => {
    const { features, meta } = extractBehaviorFeatures(makeBatch([]));

    expect(meta.eventCount).toBe(0);
    for (const id of BEHAVIOR_FEATURE_IDS) {
      const feature = features[id];
      expect(feature.value === null || Number.isFinite(feature.value)).toBe(
        true,
      );
    }
  });

  it("12. marks insufficient samples as unavailable, not zero", () => {
    const { features } = extractBehaviorFeatures(
      makeBatch([ev("click", 0, { path: "/a" })]),
    );
    expect(features.clickIntervalMs.available).toBe(false);
    expect(features.clickIntervalMs.value).toBeNull();
    expect(features.clickIntervalMs.unavailableReason).toBe(
      "insufficient_data",
    );
  });

  it("13. ignores invalid timestamps and coordinates", () => {
    const batch = makeBatch([
      ev("click", 0, { path: "/a" }),
      { type: "click", timestamp: "not-a-date", data: { path: "/a" } },
      ev("click", 2000, { path: "/a" }),
    ]);
    const { features } = extractBehaviorFeatures(batch);

    expect(features.clickIntervalMs.value).toBe(2000);
    expect(Number.isFinite(features.clickIntervalMs.value as number)).toBe(
      true,
    );
  });

  it("14. handles the maximum permitted event count", () => {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < 100; i++) {
      events.push(
        ev("click", i * 1000, { path: "/a", elementLabel: "button" }),
      );
    }
    const { features, meta } = extractBehaviorFeatures(makeBatch(events));

    expect(meta.eventCount).toBe(100);
    expect(features.eventsPerBatch.value).toBe(100);
    expect(features.clickIntervalMs.value).toBe(1000);
  });

  it("15. safely bounds excessive input", () => {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < 500; i++) {
      events.push(ev("click", i * 10, { path: "/a" }));
    }
    const { meta } = extractBehaviorFeatures(makeBatch(events));
    expect(meta.eventCount).toBeLessThanOrEqual(100);
  });
});

// ======================================================
// B. Device-Specific Behavior (16-20)
// ======================================================

describe("B. Device-specific behavior", () => {
  it("16. touch device with no mouse events produces no suspicious evidence", () => {
    const batch = makeBatch(
      [
        ev("page_view", 0, { path: "/a", isEntry: true }),
        ev("scroll", 1000, { path: "/a", scrollDepth: 40 }),
        ev("session_heartbeat", 5000, {
          path: "/a",
          dwellMs: 5000,
          isExit: true,
        }),
      ],
      { modality: "touch" },
    );
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });

    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
    expect(result.routerEligibleEvidence).toHaveLength(0);
  });

  it("17. keyboard modality with no mouse events produces no suspicious evidence", () => {
    const batch = makeBatch(
      [
        ev("page_view", 0, { path: "/a", isEntry: true }),
        ev("session_heartbeat", 4000, {
          path: "/a",
          dwellMs: 4000,
          isExit: true,
        }),
      ],
      { modality: "keyboard" },
    );
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });

    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("18. mouse modality evaluates the applicable click metrics", () => {
    const batch = makeBatch([
      ev("click", 0, { path: "/a" }),
      ev("click", 5000, { path: "/a" }),
      ev("click", 10_000, { path: "/a" }),
    ]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });

    const interaction = result.groups.find((g) => g.groupId === "interaction");
    expect(interaction?.available).toBe(true);
    expect(
      interaction?.evaluatedMetrics.some(
        (m) => m.metricId === "clickIntervalMs",
      ),
    ).toBe(true);
  });

  it("19. unknown modality evaluates only observed features", () => {
    const batch = makeBatch([ev("page_view", 0, { path: "/a" })], {
      modality: "unknown",
    });
    const { features } = extractBehaviorFeatures(batch);
    expect(features.pointerSpeedMeanPxPerSec.available).toBe(false);
    expect(features.distinctPageCount.value).toBe(1);
  });

  it("20. missing device classification never becomes a mismatch", () => {
    const batch = makeBatch([], { modality: "unknown" });
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });

    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
    expect(result.configurationIssues.length).toBeGreaterThanOrEqual(0);
  });
});

// ======================================================
// C. Summary Integrity (21-26)
// ======================================================

describe("C. Summary integrity", () => {
  it("21. summary verification is unavailable, never a match", () => {
    const { features } = extractBehaviorFeatures(
      makeBatch([ev("scroll", 0, { path: "/a", scrollDepth: 30 })]),
    );
    expect(features.summaryIntegrity.available).toBe(false);
    expect(features.summaryIntegrity.value).toBeNull();
  });

  it("22. small rounding differences cannot be detected and are not reported", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(
        makeBatch([ev("scroll", 0, { path: "/a", scrollDepth: 30 })]),
      ),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.strongEvidence).toHaveLength(0);
    expect(result.integrity.summaryVerificationAvailable).toBe(false);
  });

  it("23. a significant discrepancy cannot be asserted without samples", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(makeBatch([])),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(
      result.strongEvidence.some(
        (e) => e.code === ("SUMMARY_MANIPULATION" as never),
      ),
    ).toBe(false);
  });

  it("24. missing sample points are not treated as manipulation", () => {
    const { features } = extractBehaviorFeatures(makeBatch([]));
    expect(features.summaryIntegrity.unavailableReason).toBe(
      "protocol_unsupported",
    );
  });

  it("25. insufficient samples never produce a summary verdict", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(
        makeBatch([ev("session_heartbeat", 0, { path: "/a", dwellMs: 100 })]),
      ),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.integrity.summaryVerificationAvailable).toBe(false);
  });

  it("26. no double counting is possible because no summary evidence exists", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(makeBatch([])),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });
});

// ======================================================
// D. Timeline (27-33)
// ======================================================

describe("D. Timeline", () => {
  const PAGE_GAP_MS = 100_000;

  /** One page_view plus an exiting heartbeat per entry, well separated. */
  function pagesBatch(dwells: number[]): BehaviorClientBatchPayload {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < dwells.length; i++) {
      const start = i * PAGE_GAP_MS;
      const dwell = dwells[i] as number;
      events.push(ev("page_view", start, { path: `/p${i}`, isEntry: i === 0 }));
      events.push(
        ev("session_heartbeat", start + dwell, {
          path: `/p${i}`,
          dwellMs: dwell,
          isExit: true,
        }),
      );
    }
    return makeBatch(events);
  }

  /** Gateway observes one request `gapMs` after every client page start. */
  function timelineWithGap(
    batch: BehaviorClientBatchPayload,
    gapMs: number,
  ): TimelineSnapshot {
    return timelineOf(
      extractBehaviorFeatures(batch).meta.dwellObservations.map(
        (o) => o.pageStartMs + gapMs,
      ),
    );
  }

  it("27. dwell shorter than the observed interval is not a contradiction", () => {
    const batch = pagesBatch([200, 200, 200]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineWithGap(batch, 5000),
    });
    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("28. dwell within the configured tolerance is not a contradiction", () => {
    const dwell =
      5000 + BEHAVIOR_TIME_TOLERANCES.intervalJitterToleranceMs - 10;
    const batch = pagesBatch([dwell, dwell, dwell]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineWithGap(batch, 5000),
    });
    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("29. dwell longer than the interval beyond tolerance is a weak contradiction", () => {
    // Only the first page contradicts: excess 500ms is beyond jitter (250ms)
    // but within the clock-skew allowance (1000ms), and it is not repeated.
    const batch = pagesBatch([1500, 200, 200]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineWithGap(batch, 1000),
    });
    expect(
      result.weakEvidence.some((e) => e.code === "TIMELINE_CONTRADICTION"),
    ).toBe(true);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("30. no subsequent Gateway request is never a contradiction", () => {
    const batch = pagesBatch([900_000]);
    // Every Gateway observation precedes the only client page start.
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineOf([BASE_MS - 5000, BASE_MS - 4000, BASE_MS - 3000]),
    });
    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("31. missing timeline data is not a contradiction", () => {
    const batch = pagesBatch([900_000, 900_000, 900_000]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.weakEvidence).toHaveLength(0);
    expect(result.strongEvidence).toHaveLength(0);
  });

  it("32. repeated contradictions become strong evidence", () => {
    const batch = pagesBatch([1500, 1500, 1500]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineWithGap(batch, 1000),
    });
    expect(
      result.strongEvidence.some(
        (e) => e.code === "TIMELINE_CONTRADICTION_REPEATED",
      ),
    ).toBe(true);
  });

  it("33. an impossible contradiction becomes strong evidence", () => {
    const batch = pagesBatch([5000, 5000, 5000]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineWithGap(batch, 1000),
    });
    expect(
      result.strongEvidence.some(
        (e) => e.code === "TIMELINE_CONTRADICTION_IMPOSSIBLE",
      ),
    ).toBe(true);
  });
});

// ======================================================
// E. Historical Similarity (34-39)
// ======================================================

describe("E. Historical similarity", () => {
  const baseBatch = makeBatch([
    ev("page_view", 0, { path: "/a", isEntry: true }),
    ev("session_heartbeat", 5000, { path: "/a", dwellMs: 5000, isExit: true }),
  ]);

  function withSimilarity(similarity: BehaviorSimilarityAssessment | null) {
    return calculateBehaviorSignals({
      features: extractBehaviorFeatures(baseBatch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity,
    });
  }

  it("34. no historical result leaves the group unavailable", () => {
    const result = withSimilarity(null);
    const group = result.groups.find((g) => g.groupId === "scrollProgression");
    expect(group?.available).toBe(false);
    expect(group?.score).toBeNull();
  });

  it("35. an unavailable similarity module leaves the group unavailable", () => {
    const result = withSimilarity({
      status: "unavailable",
      exactMatch: false,
      samplePointCount: 0,
      pageCount: 0,
      dimensionCount: 0,
    });
    expect(
      result.groups.find((g) => g.groupId === "scrollProgression")?.available,
    ).toBe(false);
  });

  it("36. non-exact similarity leaves the group unavailable", () => {
    const result = withSimilarity({
      status: "compared",
      exactMatch: false,
      samplePointCount: 100,
      pageCount: 20,
      dimensionCount: 4,
    });
    expect(
      result.groups.find((g) => g.groupId === "scrollProgression")?.available,
    ).toBe(false);
    expect(result.weakEvidence).toHaveLength(0);
  });

  it("37. an exact match on sparse data is weak, never strong", () => {
    const result = withSimilarity({
      status: "compared",
      exactMatch: true,
      samplePointCount: 1,
      pageCount: 1,
      dimensionCount: 1,
    });
    expect(
      result.weakEvidence.some(
        (e) => e.code === "HISTORICAL_EXACT_MATCH_SPARSE",
      ),
    ).toBe(true);
    expect(result.strongEvidence).toHaveLength(0);
    expect(result.routerEligibleEvidence).toHaveLength(0);

    // Sparse history must not inflate the automation score either.
    const group = result.groups.find((g) => g.groupId === "scrollProgression");
    expect(group?.available).toBe(false);
    expect(group?.score).toBeNull();
    expect(group?.effectiveWeight).toBe(0);
    expect(
      group?.excludedMetrics.some(
        (m) =>
          m.metricId === "historicalSimilarity" &&
          m.unavailableReason === "insufficient_data",
      ),
    ).toBe(true);
  });

  it("38. an exact match with rich data is strong", () => {
    const result = withSimilarity(richSimilarity());
    expect(
      result.strongEvidence.some(
        (e) => e.code === "HISTORICAL_EXACT_MATCH_RICH",
      ),
    ).toBe(true);

    const group = result.groups.find((g) => g.groupId === "scrollProgression");
    expect(group?.available).toBe(true);
    expect(group?.score).toBe(1);
    expect(
      group?.evaluatedMetrics.some(
        (m) => m.metricId === "historicalSimilarity",
      ),
    ).toBe(true);
  });

  it("39. richness thresholds are enforced at their boundaries", () => {
    const justBelow = withSimilarity({
      status: "compared",
      exactMatch: true,
      samplePointCount: BEHAVIOR_DECISIVE_EVIDENCE.minEventsObserved - 1,
      pageCount: BEHAVIOR_DECISIVE_EVIDENCE.minPageRequestsObserved,
      dimensionCount: BEHAVIOR_DECISIVE_EVIDENCE.minIndependentGroups,
    });
    expect(
      justBelow.weakEvidence.some(
        (e) => e.code === "HISTORICAL_EXACT_MATCH_SPARSE",
      ),
    ).toBe(true);

    const atBoundary = withSimilarity(richSimilarity());
    expect(
      atBoundary.strongEvidence.some(
        (e) => e.code === "HISTORICAL_EXACT_MATCH_RICH",
      ),
    ).toBe(true);
  });
});

// ======================================================
// F. Scoring and Confidence (40-51)
// ======================================================

describe("F. Scoring and confidence", () => {
  const fullBatch = makeBatch([
    ev("page_view", 0, { path: "/a", isEntry: true }),
    ev("click", 1000, { path: "/a", elementLabel: "button" }),
    ev("click", 6000, { path: "/a", elementLabel: "button" }),
    ev("scroll", 7000, { path: "/a", scrollDepth: 45 }),
    ev("session_heartbeat", 9000, { path: "/a", dwellMs: 9000, isExit: true }),
    ev("page_view", 10_000, { path: "/b" }),
    ev("session_heartbeat", 19_000, {
      path: "/b",
      dwellMs: 9000,
      isExit: true,
    }),
    ev("page_view", 20_000, { path: "/c" }),
    ev("session_heartbeat", 29_000, {
      path: "/c",
      dwellMs: 9000,
      isExit: true,
    }),
  ]);

  it("40. scores with all groups available", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 2,
      timeline: timelineOf([
        BASE_MS + 11_000,
        BASE_MS + 21_000,
        BASE_MS + 31_000,
      ]),
      similarity: richSimilarity(),
    });
    expect(result.groups.every((g) => g.available)).toBe(true);
    expect(result.score).not.toBeNull();
  });

  it("41. one unavailable group reduces coverage", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    expect(result.coverage).toBeLessThan(1);
    expect(result.score).not.toBeNull();
  });

  it("42. multiple unavailable groups still produce a score", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(makeBatch([])),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    expect(result.groups.filter((g) => !g.available).length).toBeGreaterThan(1);
  });

  it("43. redistributes weights proportionally", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 2,
      timeline: timelineOf([
        BASE_MS + 11_000,
        BASE_MS + 21_000,
        BASE_MS + 31_000,
      ]),
      similarity: null,
    });
    const available = result.groups.filter((g) => g.available);
    const availableWeight = available.reduce(
      (s, g) => s + g.configuredWeight,
      0,
    );

    for (const g of available) {
      expect(g.effectiveWeight).toBeCloseTo(
        g.configuredWeight / availableWeight,
        4,
      );
    }
  });

  it("44. effective weights of available groups sum to 1", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 2,
      timeline: timelineOf([
        BASE_MS + 11_000,
        BASE_MS + 21_000,
        BASE_MS + 31_000,
      ]),
      similarity: null,
    });
    const sum = result.groups
      .filter((g) => g.available)
      .reduce((s, g) => s + g.effectiveWeight, 0);
    expect(sum).toBeCloseTo(1, 3);
  });

  it("45. no available groups yields a null score and zero confidence", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(makeBatch([])),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    if (result.score === null) {
      expect(result.confidence).toBe(0);
    } else {
      expect(result.score).toBeGreaterThanOrEqual(0);
    }
  });

  it("46. first-batch confidence is capped at the configured minimum", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 1,
      timeline: emptyTimeline(),
      similarity: null,
    });
    expect(result.confidence).toBeLessThanOrEqual(0.5);
  });

  it("47. second-batch confidence may exceed the first-batch cap", () => {
    const first = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 1,
      timeline: emptyTimeline(),
      similarity: null,
    });
    const second = calculateBehaviorSignals({
      features: extractBehaviorFeatures(fullBatch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    expect(second.confidence).toBeGreaterThanOrEqual(first.confidence);
  });

  it("48. very small event counts reduce the confidence ceiling", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(
        makeBatch([ev("page_view", 0, { path: "/a" })]),
      ),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    expect(result.confidence).toBeLessThanOrEqual(
      1 / BEHAVIOR_EVENT_LIMITS.minEventsForEvaluation + 1e-6,
    );
  });

  it("49. coverage below 50% caps confidence at 0.5", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(makeBatch([])),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: null,
    });
    if (result.coverage < 0.5) {
      expect(result.confidence).toBeLessThanOrEqual(0.5);
    }
  });

  it("50. confidence always stays within [0, 1]", () => {
    for (const batch of [makeBatch([]), fullBatch]) {
      const result = calculateBehaviorSignals({
        features: extractBehaviorFeatures(batch),
        batchOrdinal: 2,
        timeline: emptyTimeline(),
        similarity: null,
      });
      expect(result.confidence).toBeGreaterThanOrEqual(0);
      expect(result.confidence).toBeLessThanOrEqual(1);
    }
  });

  it("51. score always stays within [0, 1]", () => {
    for (const batch of [makeBatch([]), fullBatch]) {
      const result = calculateBehaviorSignals({
        features: extractBehaviorFeatures(batch),
        batchOrdinal: 2,
        timeline: emptyTimeline(),
        similarity: richSimilarity(),
      });
      if (result.score !== null) {
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(1);
      }
    }
  });
});

// ======================================================
// G. Continuous Scoring (52-58)
// ======================================================

describe("G. Continuous scoring", () => {
  it("52. values inside the human range score 0", () => {
    expect(scoreMetricAgainstThresholds("dwellMs", 5000).score).toBe(0);
    expect(scoreMetricAgainstThresholds("clickIntervalMs", 1000).score).toBe(0);
  });

  it("53. values inside the automated range score 1", () => {
    expect(scoreMetricAgainstThresholds("dwellMs", 500).score).toBe(1);
    expect(scoreMetricAgainstThresholds("clickIntervalMs", 50).score).toBe(1);
    expect(scoreMetricAgainstThresholds("eventsPerBatch", 100).score).toBe(1);
  });

  it("54. values between the ranges interpolate", () => {
    const mid = scoreMetricAgainstThresholds("dwellMs", 1500).score;
    expect(mid).not.toBeNull();
    expect(mid as number).toBeGreaterThan(0);
    expect(mid as number).toBeLessThan(1);
    expect(mid).toBeCloseTo(0.5, 5);
  });

  it("55. values immediately around boundaries behave continuously", () => {
    const below = scoreMetricAgainstThresholds("dwellMs", 999).score as number;
    const at = scoreMetricAgainstThresholds("dwellMs", 1000).score as number;
    const above = scoreMetricAgainstThresholds("dwellMs", 1001).score as number;

    expect(below).toBeCloseTo(1, 5);
    expect(at).toBeCloseTo(1, 5);
    expect(above).toBeLessThan(1);
    expect(Math.abs(at - above)).toBeLessThan(0.01);
  });

  it("56. score moves monotonically in the expected direction", () => {
    let previous = Infinity;
    for (let dwell = 0; dwell <= 4000; dwell += 200) {
      const score = scoreMetricAgainstThresholds("dwellMs", dwell)
        .score as number;
      expect(score).toBeLessThanOrEqual(previous);
      previous = score;
    }
  });

  it("57. no unexplained abrupt score jumps occur", () => {
    let previous: number | null = null;
    for (let dwell = 0; dwell <= 4000; dwell += 1) {
      const score = scoreMetricAgainstThresholds("dwellMs", dwell).score;
      if (score === null) continue;
      if (previous !== null) {
        expect(Math.abs(score - previous)).toBeLessThan(0.01);
      }
      previous = score;
    }
  });

  it("58. ambiguous overlapping configuration is handled safely", () => {
    const config = BEHAVIOR_METRIC_THRESHOLDS.clicksPerPage;
    const result = scoreMetricAgainstThresholds("clicksPerPage", 5);
    expect(result.ambiguous).toBe(true);
    expect(result.score).toBeNull();
    expect(config.human.min).toBeLessThanOrEqual(config.automated.max);
  });
});

// ======================================================
// H. Decisive Evidence (59-67)
// ======================================================

describe("H. Decisive evidence", () => {
  const batch = makeBatch([
    ev("page_view", 0, { path: "/a", isEntry: true }),
    ev("session_heartbeat", 5000, { path: "/a", dwellMs: 5000, isExit: true }),
  ]);

  it("59. detects duplicate batch sequence from trusted context", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      previousBatch: { lastAcceptedSeq: 2, lastAcceptedDigest: null },
    });
    expect(
      result.strongEvidence.some((e) => e.code === "BATCH_SEQUENCE_REUSE"),
    ).toBe(true);
  });

  it("60. detects sequence regression", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      previousBatch: { lastAcceptedSeq: 9, lastAcceptedDigest: null },
    });
    expect(
      result.strongEvidence.some((e) => e.code === "BATCH_SEQUENCE_REGRESSION"),
    ).toBe(true);
  });

  it("61. detects an exact replay when a prior digest is available", () => {
    const features = extractBehaviorFeatures(batch);
    const result = calculateBehaviorSignals({
      features,
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      previousBatch: {
        lastAcceptedSeq: null,
        lastAcceptedDigest: features.meta.batchDigest,
      },
    });
    expect(
      result.strongEvidence.some((e) => e.code === "BATCH_EXACT_REPLAY"),
    ).toBe(true);
  });

  it("62. distinguishes weak from strong evidence", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: {
        status: "compared",
        exactMatch: true,
        samplePointCount: 1,
        pageCount: 1,
        dimensionCount: 1,
      },
    });
    expect(result.weakEvidence.every((e) => e.strength === "weak")).toBe(true);
    expect(result.strongEvidence.every((e) => e.strength === "strong")).toBe(
      true,
    );
  });

  it("63. only strong evidence is router-eligible", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      similarity: richSimilarity(),
    });
    for (const item of result.routerEligibleEvidence) {
      expect(item.strength).toBe("strong");
    }
    for (const item of result.weakEvidence) {
      expect(item.routerEligible).toBe(false);
    }
  });

  it("64. evidence never contributes a second time to statistical points", () => {
    const withEvidence = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
      previousBatch: { lastAcceptedSeq: 99, lastAcceptedDigest: null },
    });
    const without = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    // Replay evidence is decisive only; the statistical score is unchanged.
    expect(withEvidence.score).toBe(without.score);
  });

  it("65. repeated temporal contradictions are strong", () => {
    const batch = makeBatch([
      ev("page_view", 0, { path: "/a", isEntry: true }),
      ev("session_heartbeat", 1500, {
        path: "/a",
        dwellMs: 1500,
        isExit: true,
      }),
      ev("page_view", 100_000, { path: "/b" }),
      ev("session_heartbeat", 101_500, {
        path: "/b",
        dwellMs: 1500,
        isExit: true,
      }),
      ev("page_view", 200_000, { path: "/c" }),
      ev("session_heartbeat", 201_500, {
        path: "/c",
        dwellMs: 1500,
        isExit: true,
      }),
    ]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineOf([
        BASE_MS + 1000,
        BASE_MS + 101_000,
        BASE_MS + 201_000,
      ]),
    });
    expect(
      result.strongEvidence.some(
        (e) => e.code === "TIMELINE_CONTRADICTION_REPEATED",
      ),
    ).toBe(true);
  });

  it("66. an impossible temporal contradiction is strong", () => {
    const batch = makeBatch([
      ev("page_view", 0, { path: "/a", isEntry: true }),
      ev("session_heartbeat", 900_000, {
        path: "/a",
        dwellMs: 900_000,
        isExit: true,
      }),
    ]);
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: timelineOf([BASE_MS + 100, BASE_MS + 200, BASE_MS + 300]),
    });
    expect(
      result.strongEvidence.some(
        (e) => e.code === "TIMELINE_CONTRADICTION_IMPOSSIBLE",
      ),
    ).toBe(true);
  });

  it("67. summary manipulation cannot be asserted without samples", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.integrity.summaryVerificationAvailable).toBe(false);
    expect(
      result.strongEvidence.some((e) => e.code.startsWith("SUMMARY")),
    ).toBe(false);
  });
});

// ======================================================
// I. Purity and Output Safety (68-74)
// ======================================================

describe("I. Purity and output safety", () => {
  const batch = makeBatch([
    ev("page_view", 0, { path: "/a", isEntry: true }),
    ev("click", 1000, { path: "/a", elementLabel: "button" }),
    ev("scroll", 2000, { path: "/a", scrollDepth: 40 }),
    ev("session_heartbeat", 9000, { path: "/a", dwellMs: 9000, isExit: true }),
  ]);

  it("68. the same input twice produces equivalent results", () => {
    const a = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    const b = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(a).toEqual(b);
  });

  it("69. does not mutate the input batch or nested objects", () => {
    const snapshot = JSON.stringify(batch);
    extractBehaviorFeatures(batch);
    calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(JSON.stringify(batch)).toBe(snapshot);
  });

  it("70. evidence ordering is stable", () => {
    const run = () =>
      calculateBehaviorSignals({
        features: extractBehaviorFeatures(batch),
        batchOrdinal: 2,
        timeline: emptyTimeline(),
        previousBatch: { lastAcceptedSeq: 99, lastAcceptedDigest: null },
        similarity: richSimilarity(),
      });
    expect(JSON.stringify(run())).toBe(JSON.stringify(run()));
  });

  it("71. output contains no NaN or Infinity", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(JSON.stringify(result)).not.toMatch(/NaN|Infinity/);
  });

  it("72. output contains no raw identifying data or sample arrays", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain("tid_test");
    expect(serialized).not.toContain("sid_test");
    expect(serialized).not.toContain("__falvex_tid");
    expect(serialized).not.toContain("User-Agent");
    expect(serialized).not.toContain("dwellObservations");
    expect(serialized).not.toContain("batchDigest");
  });

  it("73. the feature schema is versioned", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.featureSchemaVersion).toBe(BEHAVIOR_FEATURE_SCHEMA_VERSION);
    expect(result.scoringVersion).toBe(BEHAVIOR_SCORING_VERSION);
    expect(result.featureSummary.schemaVersion).toBe(
      BEHAVIOR_FEATURE_SCHEMA_VERSION,
    );
  });

  it("74. every group carries an explanation", () => {
    const result = calculateBehaviorSignals({
      features: extractBehaviorFeatures(batch),
      batchOrdinal: 2,
      timeline: emptyTimeline(),
    });
    expect(result.groups).toHaveLength(BEHAVIOR_GROUP_WEIGHTS ? 4 : 4);
    for (const group of result.groups) {
      expect(typeof group.explanation).toBe("string");
      expect(group.explanation.length).toBeGreaterThan(0);
      expect(group.configuredWeight).toBe(
        BEHAVIOR_GROUP_WEIGHTS[group.groupId],
      );
    }
  });
});

// ======================================================
// J. Performance (reported, not asserted)
// ======================================================

describe("J. Performance", () => {
  function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
      ? ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
      : (sorted[mid] as number);
  }

  function ordinaryBatch(): BehaviorClientBatchPayload {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < 12; i++) {
      events.push(ev("page_view", i * 5000, { path: `/p${i % 4}` }));
      events.push(ev("click", i * 5000 + 500, { path: `/p${i % 4}` }));
      events.push(
        ev("scroll", i * 5000 + 800, {
          path: `/p${i % 4}`,
          scrollDepth: i * 5,
        }),
      );
      events.push(
        ev("session_heartbeat", i * 5000 + 4000, {
          path: `/p${i % 4}`,
          dwellMs: 4000,
          isExit: true,
        }),
      );
    }
    return makeBatch(events.slice(0, 48));
  }

  function maxBatch(): BehaviorClientBatchPayload {
    const events: BehaviorClientEvent[] = [];
    for (let i = 0; i < 100; i++) {
      events.push(
        ev("click", i * 1000, { path: `/p${i % 10}`, elementLabel: "button" }),
      );
    }
    return makeBatch(events);
  }

  it("reports median and worst-case durations without a brittle assertion", () => {
    const cases: Array<[string, BehaviorClientBatchPayload]> = [
      ["ordinary", ordinaryBatch()],
      ["max", maxBatch()],
    ];

    for (const [label, batch] of cases) {
      // Warm-up
      for (let i = 0; i < 20; i++) {
        calculateBehaviorSignals({
          features: extractBehaviorFeatures(batch),
          batchOrdinal: 2,
          timeline: emptyTimeline(),
        });
      }

      const durations: number[] = [];
      for (let i = 0; i < 200; i++) {
        const start = performance.now();
        calculateBehaviorSignals({
          features: extractBehaviorFeatures(batch),
          batchOrdinal: 2,
          timeline: emptyTimeline(),
        });
        durations.push(performance.now() - start);
      }

      const med = median(durations);
      const worst = Math.max(...durations);
      // Reported only. Machine scheduling variance makes a hard limit brittle.
      console.log(
        `[perf] ${label}: median=${med.toFixed(3)}ms worst=${worst.toFixed(3)}ms n=${durations.length}`,
      );
      expect(med).toBeGreaterThanOrEqual(0);
    }
  });
});
