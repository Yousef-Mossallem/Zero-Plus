// ==================================================================
// Zero Plus - Step 78.3 — Encrypted Batch Contract Compatibility
// ------------------------------------------------------------------
// This test is the mandatory cross-package contract check.
//
// It takes the EXACT output of the simulation-local encoder
// (backend/src/modules/simulations/simulations.personas.ts) and feeds it
// to the REAL Gateway decoder implementation
// (gateway/src/behavior/decoder.ts). Nothing is mocked.
//
// NOTE: the Gateway Behavior wire format is gzip + unpadded base64url
// JSON. It carries no encryption, nonce, or authentication tag. The
// simulation encoder mirrors that format exactly and never invents a
// different one.
// ==================================================================

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  SIM_BEHAVIOR_PERSONA_IDS,
  SIM_BEHAVIOR_CONTRACT,
  buildBehaviorCookieHeader,
  encodeBehaviorBatch,
  generateBehaviorSession,
  validateBehaviorBatch,
  type SimBehaviorPersonaId,
} from "../../src/modules/simulations/simulations.personas.js";

// Real Gateway implementation — no mock, no stub.
import {
  decodeBehaviorFromCookie,
  decodeBehaviorPayload,
} from "../../../gateway/src/behavior/decoder.js";

const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const FIXED_SEED = 20260115;

describe("Step 78.3 — simulation encoder output is accepted by the real Gateway decoder", () => {
  for (const persona of SIM_BEHAVIOR_PERSONA_IDS) {
    test(`${persona}: every batch decodes and round-trips exactly`, () => {
      const session = generateBehaviorSession({
        persona: persona as SimBehaviorPersonaId,
        seed: FIXED_SEED,
        sessionIndex: 0,
        nowMs: FIXED_NOW,
      });

      assert.ok(session.batches.length > 0, "session must contain batches");

      for (const batch of session.batches) {
        // Local contract validation must agree with the Gateway rules.
        assert.deepEqual(
          validateBehaviorBatch(batch, FIXED_NOW),
          [],
          "generated batch violates the mirrored contract",
        );

        const encoded = encodeBehaviorBatch(batch);
        assert.ok(encoded.length > 0);

        const decoded = decodeBehaviorPayload(encoded, { now: FIXED_NOW });
        assert.equal(
          decoded.outcome,
          "valid",
          `Gateway rejected the simulation batch: ${
            decoded.outcome === "rejected" ? decoded.reason : decoded.outcome
          }`,
        );
        assert.ok(decoded.outcome === "valid");
        assert.equal(decoded.source, "body");

        // Envelope identity.
        assert.equal(
          decoded.batch.version,
          SIM_BEHAVIOR_CONTRACT.protocolVersion,
        );
        assert.equal(decoded.batch.trackingId, batch.trackingId);
        assert.equal(decoded.batch.sessionId, batch.sessionId);
        assert.equal(decoded.batch.seq, batch.seq);
        assert.equal(decoded.batch.modality, batch.modality);
        assert.equal(decoded.batch.sentAt, batch.sentAt);

        // Event-level identity: the decoder must return the generated data.
        assert.equal(decoded.batch.events.length, batch.events.length);
        for (let i = 0; i < batch.events.length; i += 1) {
          const expected = batch.events[i]!;
          const actual = decoded.batch.events[i]!;
          assert.equal(actual.type, expected.type);
          assert.equal(actual.timestamp, expected.timestamp);
          assert.deepEqual(actual.data, expected.data);
        }
      }
    });

    test(`${persona}: the cookie transport decodes identically`, () => {
      const session = generateBehaviorSession({
        persona: persona as SimBehaviorPersonaId,
        seed: FIXED_SEED,
        sessionIndex: 1,
        nowMs: FIXED_NOW,
      });
      const batch = session.batches[0]!;
      const header = buildBehaviorCookieHeader(encodeBehaviorBatch(batch));

      const decoded = decodeBehaviorFromCookie(header, { now: FIXED_NOW });
      assert.ok(decoded.outcome === "valid", "cookie payload must decode");
      assert.equal(decoded.source, "cookie");
      assert.equal(decoded.batch.sessionId, batch.sessionId);
      assert.equal(decoded.batch.events.length, batch.events.length);
    });
  }

  test("the decoder still rejects payloads the contract forbids", () => {
    const session = generateBehaviorSession({
      persona: "realistic_human",
      seed: FIXED_SEED,
      nowMs: FIXED_NOW,
    });
    const batch = session.batches[0]!;

    // Tamper the version — the real decoder must refuse it.
    const tampered = { ...batch, version: 99 };
    const result = decodeBehaviorPayload(encodeBehaviorBatch(tampered), {
      now: FIXED_NOW,
    });
    assert.equal(result.outcome, "rejected");

    // Events older than the accepted window must be refused.
    const stale = {
      ...batch,
      sentAt: new Date(FIXED_NOW - 10 * 60 * 1000).toISOString(),
    };
    const staleResult = decodeBehaviorPayload(encodeBehaviorBatch(stale), {
      now: FIXED_NOW,
    });
    assert.equal(staleResult.outcome, "rejected");
  });
});
