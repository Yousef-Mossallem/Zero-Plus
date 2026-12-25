import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_EVENT_TYPES,
  BEHAVIOR_EVENT_TYPE_SET,
  BEHAVIOR_HEADER_NAME,
  BEHAVIOR_MAX_DWELL_MS,
  BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_PATH_LENGTH,
  BEHAVIOR_MAX_PAYLOAD_BYTES,
  BEHAVIOR_MAX_SCROLL_DEPTH,
  BEHAVIOR_MAX_SESSION_ID_LENGTH,
  BEHAVIOR_MAX_TRACKING_ID_LENGTH,
  BEHAVIOR_MODALITIES,
  BEHAVIOR_MODALITY_SET,
  BEHAVIOR_PAYLOAD_FIELDS,
  BEHAVIOR_PROTOCOL_VERSION,
  isValidBehaviorModality,
  isValidBehaviorSeq,
  type BehaviorClientBatchPayload,
  type BehaviorEventType,
} from "../../src/behavior/contract.js";

describe("Step 37: behavior/contract.ts", () => {
  it("matches config.ts default cookie and header names without importing config.ts", () => {
    const configSource = readFileSync(
      resolve(__dirname, "../../src/config.ts"),
      "utf8",
    );
    expect(configSource).toContain(`"${BEHAVIOR_COOKIE_NAME}"`);
    expect(configSource).toContain(`"${BEHAVIOR_HEADER_NAME}"`);
    expect(BEHAVIOR_COOKIE_NAME).toBe("__falvex_tid");
    expect(BEHAVIOR_HEADER_NAME).toBe("x-falvex-tracking-id");
  });

  it("has a stable protocol version and consistent bounded limits", () => {
    expect(BEHAVIOR_PROTOCOL_VERSION).toBe(1);
    expect(BEHAVIOR_MAX_PAYLOAD_BYTES).toBe(65_536);
    expect(BEHAVIOR_MAX_EVENTS_PER_BATCH).toBe(100);
    expect(BEHAVIOR_MAX_PATH_LENGTH).toBe(512);
    expect(BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH).toBe(200);
    expect(BEHAVIOR_MAX_TRACKING_ID_LENGTH).toBe(64);
    expect(BEHAVIOR_MAX_SESSION_ID_LENGTH).toBe(128);
    expect(BEHAVIOR_MAX_DWELL_MS).toBe(86_400_000);
    expect(BEHAVIOR_MAX_SCROLL_DEPTH).toBe(100);
  });

  it("defines unique event identifiers and valid union types", () => {
    expect(new Set(BEHAVIOR_EVENT_TYPES).size).toBe(
      BEHAVIOR_EVENT_TYPES.length,
    );
    expect(BEHAVIOR_EVENT_TYPE_SET.size).toBe(BEHAVIOR_EVENT_TYPES.length);

    const sampleType: BehaviorEventType = "page_view";
    const sampleBatch: BehaviorClientBatchPayload = {
      version: BEHAVIOR_PROTOCOL_VERSION,
      trackingId: "falvex_test123",
      sessionId: "sess_123",
      seq: 1,
      modality: "unknown",
      sentAt: "2026-12-07T00:00:00.000Z",
      events: [
        {
          type: sampleType,
          timestamp: "2026-12-07T00:00:00.000Z",
          data: { path: "/pricing", isEntry: true },
        },
      ],
    };
    expect(sampleBatch.events[0].type).toBe("page_view");
    expect(sampleBatch.seq).toBe(1);
    expect(sampleBatch.modality).toBe("unknown");
  });

  it("validates seq and modality constraints strictly", () => {
    expect(BEHAVIOR_MODALITIES).toEqual([
      "unknown",
      "mouse",
      "touch",
      "keyboard",
    ]);
    expect(BEHAVIOR_MODALITY_SET.size).toBe(4);

    expect(isValidBehaviorSeq(1)).toBe(true);
    expect(isValidBehaviorSeq(42)).toBe(true);
    expect(isValidBehaviorSeq(0)).toBe(false);
    expect(isValidBehaviorSeq(-1)).toBe(false);
    expect(isValidBehaviorSeq(1.5)).toBe(false);
    expect(isValidBehaviorSeq(Number.NaN)).toBe(false);
    expect(isValidBehaviorSeq(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isValidBehaviorSeq("1")).toBe(false);

    for (const m of BEHAVIOR_MODALITIES) {
      expect(isValidBehaviorModality(m)).toBe(true);
    }
    expect(isValidBehaviorModality("stylus")).toBe(false);
    expect(isValidBehaviorModality("")).toBe(false);
    expect(isValidBehaviorModality(123)).toBe(false);
  });

  it("defines unique shared field names and has zero Fastify/runtime imports", () => {
    const fieldValues = Object.values(BEHAVIOR_PAYLOAD_FIELDS);
    expect(new Set(fieldValues).size).toBe(fieldValues.length);

    const contractSource = readFileSync(
      resolve(__dirname, "../../src/behavior/contract.ts"),
      "utf8",
    );
    expect(contractSource).not.toMatch(/from\s+['"]fastify['"]/);
    expect(contractSource).not.toMatch(/from\s+['"]ioredis['"]/);
    expect(contractSource).not.toMatch(/config\.js/);
    expect(contractSource).not.toMatch(/backend\.client\.js/);
  });
});
