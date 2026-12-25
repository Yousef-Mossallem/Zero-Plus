import { describe, expect, it } from "vitest";
import {
  BEHAVIOR_PROTOCOL_VERSION,
  type BehaviorClientBatchPayload,
} from "../../src/behavior/contract.js";
import {
  isPathExcluded,
  normalizePath,
  sanitizeBehaviorBatch,
  sanitizeElementLabel,
} from "../../src/behavior/sanitizer.js";
import { DEFAULT_BEHAVIOR_SETTINGS } from "../../src/behavior/settings.js";

// ======================================================
// Test Fixtures
// ======================================================

const VALID_TIMESTAMP = "2026-12-07T12:00:00.000Z";

const BASE_BATCH: BehaviorClientBatchPayload = {
  version: BEHAVIOR_PROTOCOL_VERSION,
  trackingId: "falvex_test_123",
  sessionId: "sess_abc_456",
  seq: 1,
  modality: "mouse",
  sentAt: VALID_TIMESTAMP,
  events: [],
};

// ======================================================
// 1. Path Normalization Tests
// ======================================================

describe("sanitizer.ts - Path Normalization", () => {
  it("normalizes root path", () => {
    const result = normalizePath("/");
    expect(result.normalized).toBe("/");
    expect(result.didNormalize).toBe(false);
    expect(result.isOverflow).toBe(false);
  });

  it("normalizes normal static path", () => {
    const result = normalizePath("/products/electronics");
    expect(result.normalized).toBe("/products/electronics");
    expect(result.didNormalize).toBe(false);
  });

  it("removes query string", () => {
    const result = normalizePath("/products?category=electronics&page=2");
    expect(result.normalized).toBe("/products");
    expect(result.didNormalize).toBe(false);
  });

  it("removes fragment", () => {
    const result = normalizePath("/pricing#features");
    expect(result.normalized).toBe("/pricing");
    expect(result.didNormalize).toBe(false);
  });

  it("collapses repeated slashes", () => {
    const result = normalizePath("/products//electronics///laptops");
    expect(result.normalized).toBe("/products/electronics/laptops");
    expect(result.didNormalize).toBe(false);
  });

  it("removes trailing slash", () => {
    const result = normalizePath("/products/");
    expect(result.normalized).toBe("/products");
    expect(result.didNormalize).toBe(false);
  });

  it("replaces UUID segments", () => {
    const result = normalizePath(
      "/orders/550e8400-e29b-41d4-a716-446655440000",
    );
    expect(result.normalized).toBe("/orders/:uuid");
    expect(result.didNormalize).toBe(true);
  });

  it("replaces date segments", () => {
    const result = normalizePath("/reports/2026-12-07/summary");
    expect(result.normalized).toBe("/reports/:date/summary");
    expect(result.didNormalize).toBe(true);
  });

  it("replaces numeric ID segments", () => {
    const result = normalizePath("/users/123456/profile");
    expect(result.normalized).toBe("/users/:id/profile");
    expect(result.didNormalize).toBe(true);
  });

  it("replaces email-like segments", () => {
    const result = normalizePath("/users/john.doe@example.com/settings");
    expect(result.normalized).toBe("/users/:email/settings");
    expect(result.didNormalize).toBe(true);
  });

  it("replaces long token segments", () => {
    const result = normalizePath(
      "/reset/abc123def456ghi789jkl012mno345pqr678stu901",
    );
    expect(result.normalized).toBe("/reset/:token");
    expect(result.didNormalize).toBe(true);
  });

  it("preserves static route names", () => {
    const staticPaths = [
      "/products",
      "/dashboard",
      "/settings",
      "/login",
      "/checkout",
    ];
    for (const path of staticPaths) {
      const result = normalizePath(path);
      expect(result.normalized).toBe(path);
      expect(result.didNormalize).toBe(false);
    }
  });

  it("replaces path exceeding max length with overflow", () => {
    const longPath = "/path/" + "x".repeat(600);
    const result = normalizePath(longPath);
    expect(result.normalized).toBe("/overflow");
    expect(result.isOverflow).toBe(true);
  });

  it("replaces path with excessive segments with overflow", () => {
    const segments = Array(25).fill("segment").join("/");
    const result = normalizePath("/" + segments);
    expect(result.normalized).toBe("/overflow");
    expect(result.isOverflow).toBe(true);
  });

  it("idempotence: normalizing twice gives same result", () => {
    const original =
      "/orders/550e8400-e29b-41d4-a716-446655440000?ref=email#top";
    const first = normalizePath(original);
    const second = normalizePath(first.normalized);

    expect(first.normalized).toBe(second.normalized);
    expect(second.didNormalize).toBe(false);
  });
});

// ======================================================
// 2. Excluded Path Tests
// ======================================================

describe("sanitizer.ts - Excluded Paths", () => {
  it("matches exact excluded path", () => {
    const excluded = ["/admin"];
    expect(isPathExcluded("/admin", excluded)).toBe(true);
    expect(isPathExcluded("/products", excluded)).toBe(false);
  });

  it("matches nested path under excluded prefix", () => {
    const excluded = ["/admin"];
    expect(isPathExcluded("/admin/users", excluded)).toBe(true);
    expect(isPathExcluded("/admin/settings/security", excluded)).toBe(true);
  });

  it("does not match unrelated paths", () => {
    const excluded = ["/admin"];
    expect(isPathExcluded("/administrator", excluded)).toBe(false);
    expect(isPathExcluded("/products/admin", excluded)).toBe(false);
  });

  it("handles root exclusion correctly", () => {
    const excluded = ["/"];
    expect(isPathExcluded("/", excluded)).toBe(true);
    expect(isPathExcluded("/products", excluded)).toBe(false);
  });

  it("handles trailing slashes consistently", () => {
    const excluded = ["/admin/"];
    expect(isPathExcluded("/admin", excluded)).toBe(true);
    expect(isPathExcluded("/admin/users", excluded)).toBe(true);
  });

  it("handles multiple excluded paths", () => {
    const excluded = ["/admin", "/internal", "/debug"];
    expect(isPathExcluded("/admin/users", excluded)).toBe(true);
    expect(isPathExcluded("/internal/metrics", excluded)).toBe(true);
    expect(isPathExcluded("/debug", excluded)).toBe(true);
    expect(isPathExcluded("/products", excluded)).toBe(false);
  });
});

// ======================================================
// 3. Element Label Tests
// ======================================================

describe("sanitizer.ts - Element Label Sanitization", () => {
  it("preserves allowed labels", () => {
    const allowed = ["button", "a", "summary", "label"];
    for (const label of allowed) {
      const result = sanitizeElementLabel(label);
      expect(result.sanitized).toBe(label);
      expect(result.didReplace).toBe(false);
    }
  });

  it("preserves allowed input type labels", () => {
    const allowed = [
      "input:submit",
      "input:button",
      "input:reset",
      "input:checkbox",
      "input:radio",
    ];
    for (const label of allowed) {
      const result = sanitizeElementLabel(label);
      expect(result.sanitized).toBe(label);
      expect(result.didReplace).toBe(false);
    }
  });

  it("preserves role-based labels", () => {
    const result = sanitizeElementLabel("button[role=menuitem]");
    expect(result.sanitized).toBe("button[role=menuitem]");
    expect(result.didReplace).toBe(false);
  });

  it("replaces unsupported label with other", () => {
    const result = sanitizeElementLabel("div");
    expect(result.sanitized).toBe("other");
    expect(result.didReplace).toBe(true);
  });

  it("replaces arbitrary text with other", () => {
    const result = sanitizeElementLabel("Click here to submit");
    expect(result.sanitized).toBe("other");
    expect(result.didReplace).toBe(true);
  });

  it("replaces email-like label with other", () => {
    const result = sanitizeElementLabel("user@example.com");
    expect(result.sanitized).toBe("other");
    expect(result.didReplace).toBe(true);
  });

  it("replaces long numeric label with other", () => {
    const result = sanitizeElementLabel("123456789");
    expect(result.sanitized).toBe("other");
    expect(result.didReplace).toBe(true);
  });

  it("replaces long token with other", () => {
    const result = sanitizeElementLabel("abc123def456ghi789jkl012mno345pqr678");
    expect(result.sanitized).toBe("other");
    expect(result.didReplace).toBe(true);
  });

  it("handles undefined label", () => {
    const result = sanitizeElementLabel(undefined);
    expect(result.sanitized).toBe(undefined);
    expect(result.didReplace).toBe(false);
  });
});

// ======================================================
// 4. Batch Sanitization Tests
// ======================================================

describe("sanitizer.ts - Batch Sanitization", () => {
  it("removes events on excluded paths", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: { path: "/admin/users" },
        },
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: { path: "/products" },
        },
      ],
    };

    const settings = {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      enableBehaviorTracking: true,
      behaviorExcludedPaths: ["/admin"],
    };

    const result = sanitizeBehaviorBatch(batch, settings);

    expect(result.batch.events).toHaveLength(1);
    expect(result.batch.events[0].data.path).toBe("/products");
    expect(result.statistics.removedExcludedEvents).toBe(1);
  });

  it("removes transitions with excluded source", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "transition",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/products",
            referrerPath: "/admin/settings",
          },
        },
      ],
    };

    const settings = {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      enableBehaviorTracking: true,
      behaviorExcludedPaths: ["/admin"],
    };

    const result = sanitizeBehaviorBatch(batch, settings);

    expect(result.batch.events).toHaveLength(0);
    expect(result.statistics.removedExcludedTransitions).toBe(1);
  });

  it("removes transitions with excluded destination", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "transition",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/admin/settings",
            referrerPath: "/products",
          },
        },
      ],
    };

    const settings = {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      enableBehaviorTracking: true,
      behaviorExcludedPaths: ["/admin"],
    };

    const result = sanitizeBehaviorBatch(batch, settings);

    expect(result.batch.events).toHaveLength(0);
    expect(result.statistics.removedExcludedTransitions).toBe(1);
  });

  it("normalizes paths with PII", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/users/550e8400-e29b-41d4-a716-446655440000/profile",
          },
        },
      ],
    };

    const result = sanitizeBehaviorBatch(batch, DEFAULT_BEHAVIOR_SETTINGS);

    expect(result.batch.events[0].data.path).toBe("/users/:uuid/profile");
    expect(result.statistics.normalizedPaths).toBe(1);
  });

  it("replaces unsupported labels", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "click",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/home",
            elementLabel: "arbitrary text",
          },
        },
      ],
    };

    const result = sanitizeBehaviorBatch(batch, DEFAULT_BEHAVIOR_SETTINGS);

    expect(result.batch.events[0].data.elementLabel).toBe("other");
    expect(result.statistics.replacedLabels).toBe(1);
  });

  it("records mouse collection state", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: { path: "/home" },
        },
      ],
    };

    const withMouse = sanitizeBehaviorBatch(batch, {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      behaviorCollectMouse: true,
    });
    expect(withMouse.mouseCollectionEnabled).toBe(true);

    const withoutMouse = sanitizeBehaviorBatch(batch, {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      behaviorCollectMouse: false,
    });
    expect(withoutMouse.mouseCollectionEnabled).toBe(false);
  });

  it("idempotence: sanitizing twice gives same result", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/users/123456/profile?secret=token#hash",
            elementLabel: "arbitrary",
          },
        },
      ],
    };

    const first = sanitizeBehaviorBatch(batch, DEFAULT_BEHAVIOR_SETTINGS);
    const second = sanitizeBehaviorBatch(
      first.batch,
      DEFAULT_BEHAVIOR_SETTINGS,
    );

    expect(first.batch.events[0].data.path).toBe(
      second.batch.events[0].data.path,
    );
    expect(first.batch.events[0].data.elementLabel).toBe(
      second.batch.events[0].data.elementLabel,
    );
    expect(second.statistics.normalizedPaths).toBe(0);
    expect(second.statistics.replacedLabels).toBe(0);
  });

  it("does not mutate original batch", () => {
    const original: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/users/123456",
          },
        },
      ],
    };

    const originalPath = original.events[0].data.path;
    sanitizeBehaviorBatch(original, DEFAULT_BEHAVIOR_SETTINGS);

    expect(original.events[0].data.path).toBe(originalPath);
  });
});

// ======================================================
// 5. Privacy Tests
// ======================================================

describe("sanitizer.ts - Privacy Guarantees", () => {
  it("removes all PII patterns from paths", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: {
            path: "/users/john@example.com/orders/550e8400-e29b-41d4-a716-446655440000?token=secret#section",
          },
        },
      ],
    };

    const result = sanitizeBehaviorBatch(batch, DEFAULT_BEHAVIOR_SETTINGS);
    const sanitized = JSON.stringify(result.batch);

    expect(sanitized).not.toContain("john@example.com");
    expect(sanitized).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(sanitized).not.toContain("token=secret");
    expect(sanitized).not.toContain("#section");
  });

  it("does not leak excluded paths in statistics", () => {
    const batch: BehaviorClientBatchPayload = {
      ...BASE_BATCH,
      events: [
        {
          type: "page_view",
          timestamp: VALID_TIMESTAMP,
          data: { path: "/admin/secret-operation" },
        },
      ],
    };

    const settings = {
      ...DEFAULT_BEHAVIOR_SETTINGS,
      enableBehaviorTracking: true,
      behaviorExcludedPaths: ["/admin"],
    };

    const result = sanitizeBehaviorBatch(batch, settings);
    const statsJson = JSON.stringify(result.statistics);

    expect(statsJson).not.toContain("/admin");
    expect(statsJson).not.toContain("secret-operation");
  });
});
