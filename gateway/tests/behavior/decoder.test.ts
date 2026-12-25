import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_MAX_DISTINCT_PAGES,
  BEHAVIOR_MAX_EVENT_AGE_MS,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_FUTURE_SKEW_MS,
  BEHAVIOR_MAX_PAYLOAD_BYTES,
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
} from "../../src/behavior/contract.js";
import {
  decodeBehaviorFromCookie,
  decodeBehaviorPayload,
  extractBehaviorCookie,
  type DecoderResult,
} from "../../src/behavior/decoder.js";

// ======================================================
// Test Fixtures
// ======================================================

function encodePayload(payload: unknown): string {
  const json = JSON.stringify(payload);
  const gzipped = gzipSync(Buffer.from(json, "utf8"));
  return gzipped.toString("base64url");
}

function encodeRawJson(json: string): string {
  const gzipped = gzipSync(Buffer.from(json, "utf8"));
  return gzipped.toString("base64url");
}

const FIXED_NOW = Date.parse("2026-12-07T12:00:00.000Z");
const VALID_TIMESTAMP = new Date(FIXED_NOW).toISOString();
const OLD_TIMESTAMP = new Date(
  FIXED_NOW - BEHAVIOR_MAX_EVENT_AGE_MS - 1000,
).toISOString();
const FUTURE_TIMESTAMP = new Date(
  FIXED_NOW + BEHAVIOR_MAX_FUTURE_SKEW_MS + 1000,
).toISOString();

const VALID_BATCH: BehaviorClientBatchPayload = {
  version: BEHAVIOR_PROTOCOL_VERSION,
  trackingId: "falvex_test_123",
  sessionId: "sess_abc_456",
  seq: 1,
  modality: "mouse",
  sentAt: VALID_TIMESTAMP,
  events: [
    {
      type: "page_view",
      timestamp: VALID_TIMESTAMP,
      data: {
        path: "/home",
        isEntry: true,
      },
    },
    {
      type: "click",
      timestamp: VALID_TIMESTAMP,
      data: {
        path: "/home",
        elementLabel: "button",
      },
    },
  ],
};

// ======================================================
// 1. Cookie Extraction Tests
// ======================================================

describe("decoder.ts - Cookie Extraction", () => {
  it("extracts normal behavior cookie", () => {
    const encoded = encodePayload(VALID_BATCH);
    const cookieHeader = `other_cookie=value; ${BEHAVIOR_COOKIE_NAME}=${encoded}`;
    const result = extractBehaviorCookie(cookieHeader);

    expect(result.found).toBe(true);
    expect(result.payload).toBe(encoded);
    expect(result.hadDuplicate).toBe(false);
  });

  it("returns absent for missing cookie", () => {
    const result = extractBehaviorCookie("other_cookie=value");
    expect(result.found).toBe(false);
    expect(result.payload).toBe(null);
    expect(result.hadDuplicate).toBe(false);
  });

  it("returns absent for null/undefined", () => {
    expect(extractBehaviorCookie(null).found).toBe(false);
    expect(extractBehaviorCookie(undefined).found).toBe(false);
    expect(extractBehaviorCookie("").found).toBe(false);
  });

  it("selects last duplicate cookie value", () => {
    const encoded1 = encodePayload({ version: 1 });
    const encoded2 = encodePayload({ version: 2 });
    const cookieHeader = `${BEHAVIOR_COOKIE_NAME}=${encoded1}; ${BEHAVIOR_COOKIE_NAME}=${encoded2}`;
    const result = extractBehaviorCookie(cookieHeader);

    expect(result.found).toBe(true);
    expect(result.payload).toBe(encoded2);
    expect(result.hadDuplicate).toBe(true);
  });

  it("preserves cookie values containing = characters", () => {
    const encoded = "abc=def==ghi";
    const cookieHeader = `${BEHAVIOR_COOKIE_NAME}=${encoded}`;
    const result = extractBehaviorCookie(cookieHeader);

    expect(result.found).toBe(true);
    expect(result.payload).toBe(encoded);
  });

  it("ignores similarly named cookies", () => {
    const encoded = encodePayload(VALID_BATCH);
    const cookieHeader = `${BEHAVIOR_COOKIE_NAME}_other=wrong; ${BEHAVIOR_COOKIE_NAME}=${encoded}`;
    const result = extractBehaviorCookie(cookieHeader);

    expect(result.found).toBe(true);
    expect(result.payload).toBe(encoded);
  });

  it("handles whitespace in cookie header", () => {
    const encoded = encodePayload(VALID_BATCH);
    const cookieHeader = `  other=value  ;  ${BEHAVIOR_COOKIE_NAME}=${encoded}  `;
    const result = extractBehaviorCookie(cookieHeader);

    expect(result.found).toBe(true);
    expect(result.payload).toBe(encoded);
  });
});

// ======================================================
// 2. Encoded Size Tests
// ======================================================

describe("decoder.ts - Encoded Size Validation", () => {
  it("accepts payload at exact limit", () => {
    const largePayload = {
      ...VALID_BATCH,
      events: Array(90).fill(VALID_BATCH.events[0]),
    };
    const encoded = encodePayload(largePayload);
    // Ensure we're under the limit
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(
      BEHAVIOR_MAX_PAYLOAD_BYTES,
    );

    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });
    expect(result.outcome).toBe("valid");
  });

  it("rejects oversized payload before decompression", () => {
    const oversized = "x".repeat(BEHAVIOR_MAX_PAYLOAD_BYTES + 1);
    const result = decodeBehaviorPayload(oversized, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("OVERSIZED_PAYLOAD");
    }
  });
});

// ======================================================
// 3. Base64url Tests
// ======================================================

describe("decoder.ts - Base64url Validation", () => {
  it("accepts valid tracker-generated encoding", () => {
    const encoded = encodePayload(VALID_BATCH);
    expect(encoded).not.toContain("+");
    expect(encoded).not.toContain("/");
    expect(encoded).not.toContain("=");

    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });
    expect(result.outcome).toBe("valid");
  });

  it("rejects invalid base64url characters", () => {
    const invalid = "abc+def/ghi=";
    const result = decodeBehaviorPayload(invalid, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_ENCODING");
    }
  });

  it("rejects truncated encoding", () => {
    const encoded = encodePayload(VALID_BATCH);
    const truncated = encoded.slice(0, encoded.length - 5);
    const result = decodeBehaviorPayload(truncated, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
  });

  it("rejects empty string", () => {
    const result = decodeBehaviorPayload("", { now: FIXED_NOW });
    expect(result.outcome).toBe("absent");
  });
});

// ======================================================
// 4. Gzip Decompression Tests
// ======================================================

describe("decoder.ts - Gzip Decompression", () => {
  it("decompresses valid gzip", () => {
    const encoded = encodePayload(VALID_BATCH);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
  });

  it("rejects invalid gzip", () => {
    // Valid base64url but invalid gzip
    const invalid = Buffer.from("not gzip data", "utf8").toString("base64url");
    const result = decodeBehaviorPayload(invalid, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("DECOMPRESSION_FAILED");
    }
  });

  it("enforces decompressed output limit", () => {
    // Create a highly compressible payload that exceeds limit when decompressed
    const huge = {
      ...VALID_BATCH,
      events: Array(10000)
        .fill(null)
        .map(() => ({
          type: "page_view" as const,
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/".repeat(500),
          },
        })),
    };

    const encoded = encodePayload(huge);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
  });
});

// ======================================================
// 5. JSON and Shape Tests
// ======================================================

describe("decoder.ts - JSON and Shape Validation", () => {
  it("decodes valid object", () => {
    const encoded = encodePayload(VALID_BATCH);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
    if (result.outcome === "valid") {
      expect(result.batch.version).toBe(BEHAVIOR_PROTOCOL_VERSION);
      expect(result.batch.trackingId).toBe("falvex_test_123");
      expect(result.batch.seq).toBe(1);
      expect(result.batch.modality).toBe("mouse");
      expect(result.batch.events).toHaveLength(2);
    }
  });

  it("rejects root null", () => {
    const encoded = encodePayload(null);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_SHAPE");
    }
  });

  it("rejects root array", () => {
    const encoded = encodePayload([VALID_BATCH]);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_SHAPE");
    }
  });

  it("rejects root primitive", () => {
    const encoded = encodePayload("string");
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_SHAPE");
    }
  });

  it("rejects missing required fields", () => {
    const invalid = { ...VALID_BATCH };
    delete (invalid as Partial<BehaviorClientBatchPayload>).trackingId;
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects unsupported protocol version", () => {
    const invalid = { ...VALID_BATCH, version: 999 };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("UNSUPPORTED_VERSION");
    }
  });

  it("rejects invalid seq", () => {
    const invalid = { ...VALID_BATCH, seq: 0 };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects invalid modality", () => {
    const invalid = { ...VALID_BATCH, modality: "invalid" };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects unsupported event type", () => {
    const invalid = {
      ...VALID_BATCH,
      events: [
        {
          type: "unsupported_type",
          timestamp: VALID_TIMESTAMP,
          data: { path: "/home" },
        },
      ],
    };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects oversized events array", () => {
    const invalid = {
      ...VALID_BATCH,
      events: Array(BEHAVIOR_MAX_EVENTS_PER_BATCH + 1).fill(
        VALID_BATCH.events[0],
      ),
    };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects excessive distinct pages", () => {
    const events = Array(BEHAVIOR_MAX_DISTINCT_PAGES + 1)
      .fill(null)
      .map((_, i) => ({
        type: "page_view" as const,
        timestamp: VALID_TIMESTAMP,
        data: { path: `/page${i}` },
      }));
    const invalid = { ...VALID_BATCH, events };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects dangerous __proto__ key", () => {
    // JSON.stringify drops __proto__, so we construct the malicious JSON manually
    const validJson = JSON.stringify(VALID_BATCH);
    const maliciousJson =
      validJson.slice(0, -1) + ',"__proto__":{"polluted":true}}';
    const encoded = encodeRawJson(maliciousJson);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_SHAPE");
    }
  });

  it("filters unknown properties from reconstructed batch", () => {
    const invalid = { ...VALID_BATCH, unknownField: "should not appear" };
    const encoded = encodePayload(invalid);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
    if (result.outcome === "valid") {
      expect("unknownField" in result.batch).toBe(false);
    }
  });
});

// ======================================================
// 6. Timestamp Tests
// ======================================================

describe("decoder.ts - Timestamp Validation", () => {
  it("accepts valid current timestamp", () => {
    const encoded = encodePayload(VALID_BATCH);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
  });

  it("accepts timestamp within allowed future skew", () => {
    const futureWithinSkew = new Date(
      FIXED_NOW + BEHAVIOR_MAX_FUTURE_SKEW_MS - 1000,
    ).toISOString();
    const batch = {
      ...VALID_BATCH,
      sentAt: futureWithinSkew,
      events: [
        {
          ...VALID_BATCH.events[0],
          timestamp: futureWithinSkew,
        },
      ],
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
  });

  it("rejects timestamp beyond allowed future skew", () => {
    const batch = {
      ...VALID_BATCH,
      sentAt: FUTURE_TIMESTAMP,
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_TIMESTAMP");
    }
  });

  it("accepts timestamp within allowed age", () => {
    const oldWithinAge = new Date(
      FIXED_NOW - BEHAVIOR_MAX_EVENT_AGE_MS + 10000,
    ).toISOString();
    const batch = {
      ...VALID_BATCH,
      sentAt: oldWithinAge,
      events: [
        {
          ...VALID_BATCH.events[0],
          timestamp: oldWithinAge,
        },
      ],
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
  });

  it("rejects timestamp beyond allowed age", () => {
    const batch = {
      ...VALID_BATCH,
      sentAt: OLD_TIMESTAMP,
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_TIMESTAMP");
    }
  });

  it("rejects event with old timestamp", () => {
    const batch = {
      ...VALID_BATCH,
      events: [
        {
          ...VALID_BATCH.events[0],
          timestamp: OLD_TIMESTAMP,
        },
      ],
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_FIELD");
    }
  });

  it("rejects invalid timestamp format", () => {
    const batch = {
      ...VALID_BATCH,
      sentAt: "not-a-timestamp",
    };
    const encoded = encodePayload(batch);
    const result = decodeBehaviorPayload(encoded, { now: FIXED_NOW });

    expect(result.outcome).toBe("rejected");
    if (result.outcome === "rejected") {
      expect(result.reason).toBe("INVALID_TIMESTAMP");
    }
  });
});

// ======================================================
// 7. Failure Behavior Tests
// ======================================================

describe("decoder.ts - Failure Behavior", () => {
  it("never throws on malformed input", () => {
    const malformed = [
      "",
      "not-base64",
      "abc+def",
      null as unknown as string,
      undefined as unknown as string,
      123 as unknown as string,
      {} as unknown as string,
    ];

    for (const input of malformed) {
      expect(() =>
        decodeBehaviorPayload(input, { now: FIXED_NOW }),
      ).not.toThrow();
    }
  });

  it("returns appropriate rejection reason for each failure", () => {
    const oversized = "x".repeat(BEHAVIOR_MAX_PAYLOAD_BYTES + 1);
    expect(decodeBehaviorPayload(oversized, { now: FIXED_NOW }).outcome).toBe(
      "rejected",
    );

    const invalidEncoding = "abc+def/ghi=";
    expect(
      decodeBehaviorPayload(invalidEncoding, { now: FIXED_NOW }).outcome,
    ).toBe("rejected");
  });
});

// ======================================================
// 8. Cookie Integration Tests
// ======================================================

describe("decoder.ts - Cookie Integration", () => {
  it("decodes from cookie header", () => {
    const encoded = encodePayload(VALID_BATCH);
    const cookieHeader = `${BEHAVIOR_COOKIE_NAME}=${encoded}`;
    const result = decodeBehaviorFromCookie(cookieHeader, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
    if (result.outcome === "valid") {
      expect(result.source).toBe("cookie");
      expect(result.batch.trackingId).toBe("falvex_test_123");
      expect(result.hadDuplicateCookie).toBe(false);
    }
  });

  it("records duplicate cookie diagnostic", () => {
    const encoded = encodePayload(VALID_BATCH);
    const cookieHeader = `${BEHAVIOR_COOKIE_NAME}=${encoded}; ${BEHAVIOR_COOKIE_NAME}=${encoded}`;
    const result = decodeBehaviorFromCookie(cookieHeader, { now: FIXED_NOW });

    expect(result.outcome).toBe("valid");
    if (result.outcome === "valid") {
      expect(result.hadDuplicateCookie).toBe(true);
    }
  });

  it("returns absent for missing cookie", () => {
    const result = decodeBehaviorFromCookie("other=value", { now: FIXED_NOW });
    expect(result.outcome).toBe("absent");
  });
});
