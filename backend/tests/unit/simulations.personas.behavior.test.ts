// ==================================================================
// Zero Plus - Step 78.1 / 78.2 / 78.6 — Behavior persona generation
// ------------------------------------------------------------------
// Verifies the six simulation personas produce deterministic, bounded,
// contract-valid synthetic sessions with the intended characteristics.
// ==================================================================

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  SIM_BEHAVIOR_CONTRACT,
  SIM_BEHAVIOR_LIMITS,
  SIM_BEHAVIOR_PERSONA_IDS,
  buildBehaviorCookieHeader,
  deriveBehaviorSeed,
  encodeBehaviorBatch,
  generateBehaviorSession,
  mulberry32,
  validateBehaviorBatch,
  type SimBehaviorEvent,
  type SimBehaviorPersonaId,
  type SimBehaviorSession,
} from "../../src/modules/simulations/simulations.personas.js";

const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const FIXED_SEED = 4242;

function build(
  persona: SimBehaviorPersonaId,
  overrides: Partial<{
    seed: number;
    sessionIndex: number;
    batchesPerSession: number;
    batchSize: number;
  }> = {},
): SimBehaviorSession {
  return generateBehaviorSession({
    persona,
    seed: overrides.seed ?? FIXED_SEED,
    sessionIndex: overrides.sessionIndex ?? 0,
    nowMs: FIXED_NOW,
    batchesPerSession: overrides.batchesPerSession,
    batchSize: overrides.batchSize,
  });
}

function timestampsOf(events: SimBehaviorEvent[]): number[] {
  return events.map((e) => Date.parse(e.timestamp));
}

describe("Step 78.1 — the six personas exist and are selectable", () => {
  test("exactly the six required personas are exported", () => {
    assert.deepEqual([...SIM_BEHAVIOR_PERSONA_IDS].sort(), [
      "linear_bot",
      "realistic_human",
      "replay_bot",
      "temporal_contradiction_bot",
      "touch_human",
      "unscripted_bot",
    ]);
  });

  for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
    test(`${persona} is selectable and produces a described session`, () => {
      const session = build(persona);
      assert.equal(session.persona, persona);
      assert.ok(session.description.length > 0);
      assert.ok(session.batches.length >= 1);
    });
  }

  test("an unsupported persona is rejected", () => {
    assert.throws(() =>
      generateBehaviorSession({
        persona: "not_a_persona" as SimBehaviorPersonaId,
        seed: 1,
        nowMs: FIXED_NOW,
      }),
    );
  });
});

describe("Step 78.2 — deterministic generation", () => {
  for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
    test(`${persona} is reproducible for a fixed seed`, () => {
      const a = build(persona);
      const b = build(persona);
      assert.deepEqual(a, b);
    });

    test(`${persona} changes when the seed changes`, () => {
      const a = build(persona, { seed: FIXED_SEED });
      const b = build(persona, { seed: FIXED_SEED + 1 });
      assert.notDeepEqual(a.batches, b.batches);
    });
  }

  test("mulberry32 is stable and bounded", () => {
    const first = mulberry32(12345);
    const second = mulberry32(12345);
    for (let i = 0; i < 50; i += 1) {
      const value = first();
      assert.equal(value, second());
      assert.ok(value >= 0 && value < 1);
    }
  });

  test("deriveBehaviorSeed is stable and seed-dependent", () => {
    assert.equal(
      deriveBehaviorSeed("linear_bot", 7, 3),
      deriveBehaviorSeed("linear_bot", 7, 3),
    );
    assert.notEqual(
      deriveBehaviorSeed("linear_bot", 7, 3),
      deriveBehaviorSeed("linear_bot", 7, 4),
    );
  });
});

describe("Step 78.2 — unique session identifiers", () => {
  test("session and tracking ids are unique across personas and indices", () => {
    const sessionIds = new Set<string>();
    const trackingIds = new Set<string>();
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      for (let i = 0; i < 20; i += 1) {
        const session = build(persona, { sessionIndex: i });
        assert.ok(!sessionIds.has(session.sessionId), "duplicate sessionId");
        assert.ok(!trackingIds.has(session.trackingId), "duplicate trackingId");
        sessionIds.add(session.sessionId);
        trackingIds.add(session.trackingId);
      }
    }
  });

  test("ids stay inside the contract length limits", () => {
    const session = build("realistic_human");
    assert.ok(
      session.sessionId.length <= SIM_BEHAVIOR_CONTRACT.maxSessionIdLength,
    );
    assert.ok(
      session.trackingId.length <= SIM_BEHAVIOR_CONTRACT.maxTrackingIdLength,
    );
  });
});

describe("Step 78.2 — batch size and event count constraints", () => {
  for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
    test(`${persona} respects batch and payload bounds`, () => {
      const session = build(persona);
      for (const batch of session.batches) {
        assert.ok(batch.events.length > 0);
        assert.ok(
          batch.events.length <= SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch,
          `${persona} produced ${batch.events.length} events`,
        );
        const encoded = encodeBehaviorBatch(batch);
        assert.ok(
          Buffer.byteLength(encoded, "utf8") <=
            SIM_BEHAVIOR_CONTRACT.maxPayloadBytes,
        );
      }
    });
  }

  test("a smaller requested batch size is honoured by scripted bots", () => {
    const session = build("linear_bot", { batchSize: 40 });
    for (const batch of session.batches) {
      assert.equal(batch.events.length, 40);
    }
  });

  test("the batch count stays inside the configured bounds", () => {
    const session = build("realistic_human", { batchesPerSession: 5 });
    assert.ok(
      session.batches.length <= SIM_BEHAVIOR_LIMITS.maxBatchesPerSession,
    );
  });

  test("sequence numbers start at the contract minimum and increment", () => {
    const session = build("realistic_human");
    session.batches.forEach((batch, index) => {
      assert.equal(batch.seq, SIM_BEHAVIOR_CONTRACT.minSeq + index);
    });
  });
});

describe("Step 78.2 — timestamps and temporal relationships", () => {
  for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
    test(`${persona} stays inside the accepted event window`, () => {
      const session = build(persona);
      for (const batch of session.batches) {
        for (const ts of timestampsOf(batch.events)) {
          assert.ok(Number.isFinite(ts));
          assert.ok(ts <= FIXED_NOW + SIM_BEHAVIOR_CONTRACT.maxFutureSkewMs);
          assert.ok(ts >= FIXED_NOW - SIM_BEHAVIOR_CONTRACT.maxEventAgeMs);
        }
        assert.ok(
          Date.parse(batch.sentAt) <=
            FIXED_NOW + SIM_BEHAVIOR_CONTRACT.maxFutureSkewMs,
        );
      }
    });

    test(`${persona} produces the minimum page requests for evaluation`, () => {
      const session = build(persona);
      assert.ok(
        session.pageRequestTimestampsMs.length >=
          SIM_BEHAVIOR_LIMITS.minPageRequestsPerSession,
      );
      for (let i = 1; i < session.pageRequestTimestampsMs.length; i += 1) {
        assert.ok(
          session.pageRequestTimestampsMs[i]! >=
            session.pageRequestTimestampsMs[i - 1]!,
          "page request timestamps must be ascending",
        );
      }
    });
  }

  test("non-contradictory personas emit events in timestamp order", () => {
    for (const persona of [
      "realistic_human",
      "touch_human",
      "linear_bot",
      "replay_bot",
      "unscripted_bot",
    ] as SimBehaviorPersonaId[]) {
      const session = build(persona);
      for (const batch of session.batches) {
        const ts = timestampsOf(batch.events);
        for (let i = 1; i < ts.length; i += 1) {
          assert.ok(
            ts[i]! >= ts[i - 1]!,
            `${persona} emitted an out-of-order event`,
          );
        }
      }
    }
  });

  test("the session span stays bounded", () => {
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const session = build(persona);
      const all = session.batches.flatMap((b) => timestampsOf(b.events));
      const span = Math.max(...all) - Math.min(...all);
      assert.ok(
        span <= SIM_BEHAVIOR_LIMITS.maxSessionSpanMs,
        `${persona} span ${span} exceeds the bounded limit`,
      );
    }
  });
});

describe("Step 78.1 — persona characteristics", () => {
  test("realistic human has natural timing variation and coherent progression", () => {
    const session = build("realistic_human");
    assert.equal(session.modality, "mouse");
    const intervals: number[] = [];
    for (let i = 1; i < session.pageRequestTimestampsMs.length; i += 1) {
      intervals.push(
        session.pageRequestTimestampsMs[i]! -
          session.pageRequestTimestampsMs[i - 1]!,
      );
    }
    const unique = new Set(intervals);
    assert.ok(
      unique.size >= Math.max(2, Math.floor(intervals.length / 2)),
      "human page intervals must vary",
    );

    // Transitions must reference a path that was actually visited before.
    const visited = new Set<string>();
    for (const batch of session.batches) {
      for (const event of batch.events) {
        if (event.type === "transition") {
          assert.ok(
            visited.has(event.data.referrerPath!),
            "transition referrer must be a previously visited path",
          );
        }
        visited.add(event.data.path);
      }
    }
  });

  test("linear bot is highly repetitive with a fixed cadence", () => {
    const session = build("linear_bot");
    assert.equal(session.modality, "unknown");
    const intervals: number[] = [];
    for (let i = 1; i < session.pageRequestTimestampsMs.length; i += 1) {
      intervals.push(
        session.pageRequestTimestampsMs[i]! -
          session.pageRequestTimestampsMs[i - 1]!,
      );
    }
    assert.equal(
      new Set(intervals).size,
      1,
      "linear bot must use a fixed cadence",
    );

    const clicks = session.batches[0]!.events.filter((e) => e.type === "click");
    const clickTs = timestampsOf(clicks);
    const clickIntervals = new Set<number>();
    for (let i = 1; i < clickTs.length; i += 1) {
      clickIntervals.add(clickTs[i]! - clickTs[i - 1]!);
    }
    assert.equal(
      clickIntervals.size,
      1,
      "linear bot clicks must be evenly spaced",
    );
  });

  test("replay bot replays one synthetic recording for every batch", () => {
    const session = build("replay_bot");
    assert.ok(session.batches.length >= 2);
    const first = JSON.stringify(session.batches[0]!.events);
    for (const batch of session.batches.slice(1)) {
      assert.equal(JSON.stringify(batch.events), first);
    }
  });

  test("unscripted bot is variable but still machine generated", () => {
    const session = build("unscripted_bot");
    const intervals: number[] = [];
    for (let i = 1; i < session.pageRequestTimestampsMs.length; i += 1) {
      intervals.push(
        session.pageRequestTimestampsMs[i]! -
          session.pageRequestTimestampsMs[i - 1]!,
      );
    }
    assert.ok(
      new Set(intervals).size > 3,
      "unscripted bot must vary its timing",
    );
    for (const interval of intervals) {
      assert.ok(interval > 0);
    }
  });

  test("temporal contradiction bot contains intentional inconsistencies", () => {
    const session = build("temporal_contradiction_bot");
    const batch = session.batches[0]!;

    const ts = timestampsOf(batch.events);
    let outOfOrder = 0;
    for (let i = 1; i < ts.length; i += 1) {
      if (ts[i]! < ts[i - 1]!) outOfOrder += 1;
    }
    assert.ok(outOfOrder > 0, "expected out-of-order events");

    // At least one heartbeat claims a dwell far beyond the observed gap.
    const pageStarts = session.pageRequestTimestampsMs;
    const heartbeats = batch.events.filter(
      (e) => e.type === "session_heartbeat",
    );
    let impossible = 0;
    for (const heartbeat of heartbeats) {
      const dwell = heartbeat.data.dwellMs ?? 0;
      const start = pageStarts.find(
        (candidate) => candidate > Date.parse(heartbeat.timestamp) - 100_000,
      );
      if (start === undefined) continue;
      const next = pageStarts.find((candidate) => candidate > start);
      if (next === undefined) continue;
      if (dwell - (next - start) > 1_000) impossible += 1;
    }
    assert.ok(impossible > 0, "expected at least one impossible dwell claim");
  });

  test("touch human has coherent touch-device characteristics", () => {
    const session = build("touch_human");
    assert.equal(session.modality, "touch");

    const scrollDepths: number[] = [];
    for (const batch of session.batches) {
      for (const event of batch.events) {
        assert.equal(
          event.type === "click" ? event.data.rageClick : undefined,
          undefined,
        );
        if (event.type === "scroll" && event.data.scrollDepth !== undefined) {
          scrollDepths.push(event.data.scrollDepth);
        }
      }
    }
    assert.ok(scrollDepths.length > 0);
    for (const depth of scrollDepths) {
      assert.ok(depth >= 0 && depth <= SIM_BEHAVIOR_CONTRACT.maxScrollDepth);
    }

    // Scroll depth must be monotonic per page, as the real tracker emits it.
    for (const batch of session.batches) {
      const perPath = new Map<string, number>();
      for (const event of batch.events) {
        if (event.type !== "scroll") continue;
        const previous = perPath.get(event.data.path) ?? 0;
        assert.ok(
          (event.data.scrollDepth ?? 0) >= previous,
          "scroll depth must never decrease for a path",
        );
        perPath.set(event.data.path, event.data.scrollDepth ?? 0);
      }
    }
  });
});

describe("Step 78.2 — synthetic data only", () => {
  test("paths come from the fixed synthetic navigation set", () => {
    const allowed = new Set([
      "/",
      "/pricing",
      "/docs",
      "/blog",
      "/signup",
      "/checkout",
      "/account",
      "/search",
    ]);
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const session = build(persona);
      for (const batch of session.batches) {
        for (const event of batch.events) {
          assert.ok(
            allowed.has(event.data.path),
            `unexpected path ${event.data.path}`,
          );
          if (event.data.referrerPath !== undefined) {
            assert.ok(allowed.has(event.data.referrerPath));
          }
        }
      }
    }
  });

  test("element labels stay inside the Gateway sanitizer allowlist", () => {
    const allowed = new Set([
      "button",
      "a",
      "summary",
      "label",
      "input:submit",
      "other",
    ]);
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const session = build(persona);
      for (const batch of session.batches) {
        for (const event of batch.events) {
          if (event.data.elementLabel !== undefined) {
            assert.ok(allowed.has(event.data.elementLabel));
          }
        }
      }
    }
  });
});

describe("Step 78.3 — encoder helpers", () => {
  test("the cookie header uses the contract cookie name", () => {
    const header = buildBehaviorCookieHeader("abc");
    assert.equal(header, `${SIM_BEHAVIOR_CONTRACT.cookieName}=abc`);
  });

  test("encoded output is unpadded base64url", () => {
    const session = build("realistic_human");
    const encoded = encodeBehaviorBatch(session.batches[0]!);
    assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  });

  test("validateBehaviorBatch accepts every generated batch", () => {
    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const session = build(persona);
      for (const batch of session.batches) {
        assert.deepEqual(validateBehaviorBatch(batch, FIXED_NOW), []);
      }
    }
  });

  test("validateBehaviorBatch rejects a contract violation", () => {
    const session = build("realistic_human");
    const batch = { ...session.batches[0]!, version: 2 };
    assert.ok(validateBehaviorBatch(batch, FIXED_NOW).length > 0);
  });
});
