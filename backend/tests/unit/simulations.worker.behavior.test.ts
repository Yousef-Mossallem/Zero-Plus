// ==================================================================
// Zero Plus - Step 78 — Worker wiring for behavior personas
// ------------------------------------------------------------------
// The public simulation options schema is strict and is not part of
// this step's authorized surface, so the worker reads the behavior
// options defensively. These tests cover that boundary and prove the
// emitted cookies are accepted by the real Gateway decoder.
// ==================================================================

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  BehaviorSessionCursor,
  parseOptions,
} from "../../src/modules/simulations/simulations.worker.js";
import {
  SIM_BEHAVIOR_CONTRACT,
  SIM_BEHAVIOR_PERSONA_IDS,
} from "../../src/modules/simulations/simulations.personas.js";
import { decodeBehaviorFromCookie } from "../../../gateway/src/behavior/decoder.js";

describe("Step 78 — worker option parsing", () => {
  test("behavior personas are disabled unless explicitly supplied", () => {
    const opt = parseOptions({});
    assert.deepEqual(opt.behaviorPersonas, []);
    assert.equal(
      opt.behaviorBatchSize,
      SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch,
    );
    assert.equal(opt.behaviorBatchesPerSession, 3);
  });

  test("unknown persona ids are ignored", () => {
    const opt = parseOptions({
      behaviorPersonas: [
        "linear_bot",
        "not_a_persona",
        42,
        null,
        "touch_human",
      ],
    });
    assert.deepEqual(opt.behaviorPersonas, ["linear_bot", "touch_human"]);
  });

  test("every exported persona id is selectable", () => {
    const opt = parseOptions({
      behaviorPersonas: [...SIM_BEHAVIOR_PERSONA_IDS],
    });
    assert.deepEqual(opt.behaviorPersonas, [...SIM_BEHAVIOR_PERSONA_IDS]);
  });

  test("batch size and batch count stay inside contract bounds", () => {
    const huge = parseOptions({
      behaviorBatchSize: 100_000,
      behaviorBatchesPerSession: 100,
    });
    assert.equal(
      huge.behaviorBatchSize,
      SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch,
    );
    assert.equal(huge.behaviorBatchesPerSession, 5);

    const tiny = parseOptions({
      behaviorBatchSize: 1,
      behaviorBatchesPerSession: -5,
    });
    assert.equal(tiny.behaviorBatchSize, 10);
    assert.equal(tiny.behaviorBatchesPerSession, 1);

    // A falsy value falls back to the default, like the other options.
    const falsy = parseOptions({ behaviorBatchesPerSession: 0 });
    assert.equal(falsy.behaviorBatchesPerSession, 3);
  });
});

describe("Step 78 — behavior session cursor", () => {
  test("emits cookies the real Gateway decoder accepts, with rising seq", () => {
    const cursor = new BehaviorSessionCursor(99, 40, 3);
    const seqs: number[] = [];
    const sessionIds = new Set<string>();

    for (let i = 0; i < 3; i += 1) {
      const header = cursor.nextCookieHeader("linear_bot");
      assert.ok(header, "cursor must emit a cookie header");
      const decoded = decodeBehaviorFromCookie(header, { now: Date.now() });
      assert.ok(decoded.outcome === "valid", "cursor cookie must decode");
      seqs.push(decoded.batch.seq);
      sessionIds.add(decoded.batch.sessionId);
    }

    assert.deepEqual(seqs, [1, 2, 3]);
    assert.equal(sessionIds.size, 1, "a session must be consumed sequentially");
  });

  test("starts a new session once the current one is exhausted", () => {
    const cursor = new BehaviorSessionCursor(99, 40, 2);
    const sessionIds: string[] = [];

    for (let i = 0; i < 4; i += 1) {
      const header = cursor.nextCookieHeader("realistic_human");
      assert.ok(header);
      const decoded = decodeBehaviorFromCookie(header, { now: Date.now() });
      assert.ok(decoded.outcome === "valid");
      sessionIds.push(decoded.batch.sessionId);
    }

    assert.equal(new Set(sessionIds).size, 2, "two sessions must be produced");
    assert.equal(sessionIds[0], sessionIds[1]);
    assert.equal(sessionIds[2], sessionIds[3]);
  });

  test("keeps one independent session per persona", () => {
    const cursor = new BehaviorSessionCursor(7, 40, 2);
    const byPersona = new Map<string, string>();

    for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
      const header = cursor.nextCookieHeader(persona);
      assert.ok(header);
      const decoded = decodeBehaviorFromCookie(header, { now: Date.now() });
      assert.ok(decoded.outcome === "valid");
      byPersona.set(persona, decoded.batch.sessionId);
    }

    assert.equal(
      new Set(byPersona.values()).size,
      SIM_BEHAVIOR_PERSONA_IDS.length,
      "each persona must own a distinct session",
    );
  });

  test("a smaller batch size produces smaller batches", () => {
    const cursor = new BehaviorSessionCursor(11, 25, 1);
    const header = cursor.nextCookieHeader("linear_bot");
    assert.ok(header);
    const decoded = decodeBehaviorFromCookie(header, { now: Date.now() });
    assert.ok(decoded.outcome === "valid");
    assert.equal(decoded.batch.events.length, 25);
  });
});
