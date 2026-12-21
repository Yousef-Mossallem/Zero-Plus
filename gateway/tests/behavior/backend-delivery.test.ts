// gateway/tests/behavior/backend-delivery.test.ts
// ==================================================================
// Step 47 — Backend Behavior Batch Delivery Tests
// ------------------------------------------------------------------
// Tests the deliverBehaviorBatch function for all classification
// scenarios, timeout handling, circuit breaker behavior, and
// idempotency support.
// ==================================================================

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import type {
  BehaviorIngestBatchPayload,
  BehaviorDeliveryResult,
} from "../../src/services/backend.client.js";

// Mock axios before importing backend.client
const mockPost = vi.fn();
const mockGet = vi.fn();
const mockAxiosInstance = {
  post: mockPost,
  get: mockGet,
  interceptors: {
    response: {
      use: vi.fn(),
    },
  },
};

vi.mock("axios", () => ({
  default: {
    create: vi.fn(() => mockAxiosInstance),
    isAxiosError: vi.fn(
      (err: unknown) =>
        !!(err && typeof err === "object" && "isAxiosError" in err),
    ),
    isCancel: vi.fn(
      (err: unknown) =>
        !!(
          err &&
          typeof err === "object" &&
          "name" in err &&
          err.name === "CancelError"
        ),
    ),
  },
}));

// Now import after mocking
const { deliverBehaviorBatch, __resetBehaviorCircuit } =
  await import("../../src/services/backend.client.js");

describe("Step 47 — Backend Behavior Batch Delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPost.mockReset();
    mockGet.mockReset();
    __resetBehaviorCircuit();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  const validBatch: BehaviorIngestBatchPayload = {
    trackingId: "test-tracking-id",
    idempotencyKey: "batch-id-12345",
    day: "2024-01-15",
    daily: {
      visitCount: 1,
      pageViewCount: 3,
    },
    pages: [
      {
        path: "/home",
        pageViews: 2,
        totalDwellMs: 5000,
        maxDwellMs: 3000,
        entryCount: 1,
        exitCount: 0,
        totalScrollDepth: 150,
        scrollSampleCount: 2,
        longPauseCount: 0,
      },
    ],
    transitions: [],
    clicks: [],
  };

  describe("Successful Delivery (2xx)", () => {
    it("should return success on 200 OK", async () => {
      mockPost.mockResolvedValue({
        status: 200,
        data: {
          data: {
            accepted: true,
            duplicate: false,
          },
        },
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result).toEqual({
        status: "success",
        accepted: true,
        duplicate: false,
      });
    });

    it("should mark duplicate batches correctly", async () => {
      mockPost.mockResolvedValue({
        status: 200,
        data: {
          data: {
            accepted: false,
            duplicate: true,
          },
        },
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result).toEqual({
        status: "success",
        accepted: false,
        duplicate: true,
      });
    });

    it("should include idempotency header", async () => {
      mockPost.mockResolvedValue({
        status: 200,
        data: { data: { accepted: true, duplicate: false } },
        headers: {},
      });

      await deliverBehaviorBatch("server-123", validBatch);

      expect(mockPost).toHaveBeenCalledWith(
        "/internal/gateway/behavior/batch",
        validBatch,
        expect.objectContaining({
          headers: expect.objectContaining({
            "X-Idempotency-Key": "batch-id-12345",
          }),
        }),
      );
    });
  });

  describe("Permanent Invalid Batch (4xx except 408, 429)", () => {
    it("should mark 400 as permanent invalid batch", async () => {
      mockPost.mockResolvedValue({
        status: 400,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("permanent_invalid_batch");
      expect(result).toMatchObject({
        httpStatus: 400,
        message: expect.stringContaining("400"),
      });
    });

    it("should mark 422 as permanent invalid batch", async () => {
      mockPost.mockResolvedValue({
        status: 422,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("permanent_invalid_batch");
      expect(result).toMatchObject({
        httpStatus: 422,
      });
    });

    it("should reject batches with missing trackingId", async () => {
      const invalidBatch = { ...validBatch, trackingId: "" };

      const result = await deliverBehaviorBatch("server-123", invalidBatch);

      expect(result.status).toBe("permanent_invalid_batch");
      expect(result.message).toContain("trackingId");
      expect(mockPost).not.toHaveBeenCalled();
    });

    it("should reject batches with missing idempotencyKey", async () => {
      const invalidBatch = { ...validBatch, idempotencyKey: "" };

      const result = await deliverBehaviorBatch("server-123", invalidBatch);

      expect(result.status).toBe("permanent_invalid_batch");
      expect(result.message).toContain("idempotencyKey");
      expect(mockPost).not.toHaveBeenCalled();
    });
  });

  describe("Retryable Timeout (408 and network timeout)", () => {
    it("should mark 408 as retryable timeout", async () => {
      mockPost.mockResolvedValue({
        status: 408,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_timeout");
      expect(result).toMatchObject({
        httpStatus: 408,
        message: expect.stringContaining("timeout"),
      });
    });

    it("should handle request timeout as retryable", async () => {
      mockPost.mockRejectedValue({
        name: "AbortError",
        message: "Request aborted",
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_timeout");
    });

    it("should handle ECONNABORTED as retryable timeout", async () => {
      mockPost.mockRejectedValue({
        isAxiosError: true,
        code: "ECONNABORTED",
        message: "timeout",
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_timeout");
    });
  });

  describe("Retryable Rate Limit (429)", () => {
    it("should respect Retry-After header with seconds", async () => {
      mockPost.mockResolvedValue({
        status: 429,
        data: {},
        headers: {
          "retry-after": "120",
        },
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_rate_limit");
      expect(result).toMatchObject({
        httpStatus: 429,
        retryAfterMs: 120_000,
      });
    });

    it("should respect Retry-After header with HTTP-date", async () => {
      const futureDate = new Date(Date.now() + 90_000).toUTCString();
      mockPost.mockResolvedValue({
        status: 429,
        data: {},
        headers: {
          "retry-after": futureDate,
        },
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_rate_limit");
      if (result.status === "retryable_rate_limit") {
        expect(result.retryAfterMs).toBeGreaterThan(80_000);
        expect(result.retryAfterMs).toBeLessThan(100_000);
      }
    });

    it("should use fallback when Retry-After is missing", async () => {
      mockPost.mockResolvedValue({
        status: 429,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_rate_limit");
      expect(result).toMatchObject({
        retryAfterMs: 60_000,
      });
    });

    it("should cap Retry-After at 5 minutes", async () => {
      mockPost.mockResolvedValue({
        status: 429,
        data: {},
        headers: {
          "retry-after": "600",
        },
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      if (result.status === "retryable_rate_limit") {
        expect(result.retryAfterMs).toBe(300_000);
      }
    });
  });

  describe("Retryable Server Error (5xx)", () => {
    it("should mark 500 as retryable server error", async () => {
      mockPost.mockResolvedValue({
        status: 500,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_server_error");
      expect(result).toMatchObject({
        httpStatus: 500,
      });
    });

    it("should mark 503 as retryable server error", async () => {
      mockPost.mockResolvedValue({
        status: 503,
        data: {},
        headers: {},
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_server_error");
      expect(result).toMatchObject({
        httpStatus: 503,
      });
    });

    it("should handle ECONNREFUSED as retryable", async () => {
      mockPost.mockRejectedValue({
        isAxiosError: true,
        code: "ECONNREFUSED",
        message: "Connection refused",
      });

      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("retryable_server_error");
      expect(result.message).toContain("ECONNREFUSED");
    });
  });

  describe("Circuit Breaker", () => {
    it("should open circuit after consecutive failures", async () => {
      mockPost.mockResolvedValue({
        status: 500,
        data: {},
        headers: {},
      });

      // Trigger 5 consecutive failures
      for (let i = 0; i < 5; i++) {
        await deliverBehaviorBatch("server-123", validBatch);
      }

      // 6th attempt should return circuit_open
      const result = await deliverBehaviorBatch("server-123", validBatch);

      expect(result.status).toBe("circuit_open");
      expect(result.message).toContain("breaker");
    });

    it("should not count permanent 4xx as backend failures", async () => {
      mockPost
        .mockResolvedValueOnce({
          status: 400,
          data: {},
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 422,
          data: {},
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 400,
          data: {},
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 200,
          data: { data: { accepted: true, duplicate: false } },
          headers: {},
        });

      const result1 = await deliverBehaviorBatch("server-123", validBatch);
      expect(result1.status).toBe("permanent_invalid_batch");

      const result2 = await deliverBehaviorBatch("server-123", validBatch);
      expect(result2.status).toBe("permanent_invalid_batch");

      const result3 = await deliverBehaviorBatch("server-123", validBatch);
      expect(result3.status).toBe("permanent_invalid_batch");

      // Circuit should NOT be open because 4xx are not counted
      const result4 = await deliverBehaviorBatch("server-123", validBatch);
      expect(result4.status).toBe("success");
    });

    it("should reset circuit after successful request", async () => {
      mockPost
        .mockResolvedValueOnce({
          status: 500,
          data: {},
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 500,
          data: {},
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 200,
          data: { data: { accepted: true, duplicate: false } },
          headers: {},
        })
        .mockResolvedValueOnce({
          status: 500,
          data: {},
          headers: {},
        });

      await deliverBehaviorBatch("server-123", validBatch);
      await deliverBehaviorBatch("server-123", validBatch);

      // Success should reset failure count
      const success = await deliverBehaviorBatch("server-123", validBatch);
      expect(success.status).toBe("success");

      // A single new failure should not open circuit
      const failure = await deliverBehaviorBatch("server-123", validBatch);
      expect(failure.status).toBe("retryable_server_error");
    });
  });

  describe("Idempotency", () => {
    it("should produce stable idempotency key for same batch", async () => {
      mockPost.mockResolvedValue({
        status: 200,
        data: { data: { accepted: true, duplicate: false } },
        headers: {},
      });

      await deliverBehaviorBatch("server-123", validBatch);
      const call1 = mockPost.mock.calls[0];

      await deliverBehaviorBatch("server-123", validBatch);
      const call2 = mockPost.mock.calls[1];

      expect(call1[2].headers["X-Idempotency-Key"]).toBe(
        call2[2].headers["X-Idempotency-Key"],
      );
    });
  });

  describe("Timeout Handling", () => {
    it("should include timeout configuration in request", async () => {
      mockPost.mockResolvedValue({
        status: 200,
        data: { data: { accepted: true, duplicate: false } },
        headers: {},
      });

      await deliverBehaviorBatch("server-123", validBatch);

      expect(mockPost).toHaveBeenCalledWith(
        "/internal/gateway/behavior/batch",
        validBatch,
        expect.objectContaining({
          timeout: 15_000,
          signal: expect.any(Object),
        }),
      );
    });
  });
});
