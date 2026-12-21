// gateway/tests/behavior/sender.tracking-association.test.ts
// ==================================================================
// Regression: behavior batches must be associated with their server.
//
// `BehaviorIngestBatchPayload` carries only `trackingId` — there is no
// `serverId` field and `deliverBehaviorBatch` does not send one. The Backend
// therefore identifies the server solely by `trackingId`.
//
// The sender previously claimed every server with a hardcoded
// `'gateway-tracking-id'`, which CLAIM_LUA writes into the claimed manifest.
// Every batch from every server was therefore delivered with the same
// placeholder, so the Backend could not associate any batch with its server.
// ======================================================

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

const mockDeliverBehaviorBatch = vi.fn();
const mockClaimBehaviorAggregationBatch = vi.fn();
const mockAcknowledgeBehaviorAggregationBatch = vi.fn();
const mockListBehaviorAggregationBatches = vi.fn();
const mockFinalizeIdleBehaviorSessions = vi.fn();
const mockRedisSet = vi.fn();
const mockRedisEval = vi.fn();

vi.mock("../../src/services/backend.client.js", () => ({
  deliverBehaviorBatch: mockDeliverBehaviorBatch,
}));

vi.mock("../../src/behavior/aggregator.js", () => ({
  claimBehaviorAggregationBatch: mockClaimBehaviorAggregationBatch,
  acknowledgeBehaviorAggregationBatch: mockAcknowledgeBehaviorAggregationBatch,
  listBehaviorAggregationBatches: mockListBehaviorAggregationBatches,
  finalizeIdleBehaviorSessions: mockFinalizeIdleBehaviorSessions,
}));

vi.mock("../../src/services/redis.client.js", () => ({
  getRedis: () => ({ set: mockRedisSet, eval: mockRedisEval }),
}));

const {
  startBehaviorSender,
  stopBehaviorSender,
  isBehaviorSenderActive,
  getBehaviorSenderMetrics,
  resetBehaviorSenderMetrics,
  addServerToSender,
} = await import("../../src/behavior/sender.js");

function claimedBatch(serverId: string, trackingId: string) {
  return {
    batchId: `batch-${serverId}`,
    serverId,
    trackingId,
    day: "2024-01-15",
    createdAt: Date.now(),
    payload: {
      trackingId,
      idempotencyKey: `batch-${serverId}`,
      day: "2024-01-15",
      pages: [],
      transitions: [],
      clicks: [],
    },
  };
}

const SETTLE_MS = 200;

describe("behavior sender — server/tracking association", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetBehaviorSenderMetrics();
    mockRedisSet.mockResolvedValue("OK");
    mockRedisEval.mockResolvedValue(1);
    mockListBehaviorAggregationBatches.mockResolvedValue({
      status: "completed",
      batches: [],
    });
    mockClaimBehaviorAggregationBatch.mockResolvedValue({ status: "empty" });
    mockAcknowledgeBehaviorAggregationBatch.mockResolvedValue({
      status: "acknowledged",
    });
  });

  afterEach(async () => {
    if (isBehaviorSenderActive()) await stopBehaviorSender();
  });

  it("claims with the server's real tracking id, never a placeholder", async () => {
    startBehaviorSender(["server-1"], { "server-1": "real-track-abc123" });

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockClaimBehaviorAggregationBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "server-1",
        trackingId: "real-track-abc123",
      }),
    );

    const claimedTrackingIds = mockClaimBehaviorAggregationBatch.mock.calls.map(
      (call) => (call[0] as { trackingId: string }).trackingId,
    );
    expect(claimedTrackingIds).not.toContain("gateway-tracking-id");
  });

  it("uses each server's own tracking id", async () => {
    startBehaviorSender(["server-1", "server-2"], {
      "server-1": "track-one",
      "server-2": "track-two",
    });

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    const byServer = new Map(
      mockClaimBehaviorAggregationBatch.mock.calls.map((call) => {
        const arg = call[0] as { serverId: string; trackingId: string };
        return [arg.serverId, arg.trackingId];
      }),
    );

    expect(byServer.get("server-1")).toBe("track-one");
    expect(byServer.get("server-2")).toBe("track-two");
  });

  it("accepts a Map of tracking ids", async () => {
    startBehaviorSender(["server-1"], new Map([["server-1", "map-track-id"]]));

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockClaimBehaviorAggregationBatch).toHaveBeenCalledWith(
      expect.objectContaining({ trackingId: "map-track-id" }),
    );
  });

  it("never claims or delivers for a server with no tracking id", async () => {
    startBehaviorSender(["server-1"]);

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockClaimBehaviorAggregationBatch).not.toHaveBeenCalled();
    expect(mockDeliverBehaviorBatch).not.toHaveBeenCalled();
    expect(
      getBehaviorSenderMetrics().skippedUnidentifiedServers,
    ).toBeGreaterThan(0);
  });

  it("rejects a tracking id that would fail aggregator validation", async () => {
    startBehaviorSender(["server-1"], { "server-1": "has spaces and $ymbols" });

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockClaimBehaviorAggregationBatch).not.toHaveBeenCalled();
    expect(
      getBehaviorSenderMetrics().skippedUnidentifiedServers,
    ).toBeGreaterThan(0);
  });

  it("rejects an over-long tracking id", async () => {
    startBehaviorSender(["server-1"], { "server-1": "x".repeat(65) });

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockClaimBehaviorAggregationBatch).not.toHaveBeenCalled();
  });

  it("delivers a batch whose payload carries the real tracking id", async () => {
    mockClaimBehaviorAggregationBatch
      .mockResolvedValueOnce({
        status: "claimed",
        batch: claimedBatch("server-1", "real-track-abc123"),
      })
      .mockResolvedValue({ status: "empty" });
    mockDeliverBehaviorBatch.mockResolvedValue({
      status: "success",
      accepted: true,
      duplicate: false,
    });

    startBehaviorSender(["server-1"], { "server-1": "real-track-abc123" });

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    expect(mockDeliverBehaviorBatch).toHaveBeenCalled();
    const deliveredPayload = mockDeliverBehaviorBatch.mock.calls[0]?.[1] as {
      trackingId: string;
    };
    expect(deliveredPayload.trackingId).toBe("real-track-abc123");
    expect(deliveredPayload.trackingId).not.toBe("gateway-tracking-id");
  });

  it("keeps the untouched pending data in Redis when a server is skipped", async () => {
    startBehaviorSender(["server-1"]);

    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    // Nothing is claimed, so nothing is acknowledged or dropped.
    expect(mockAcknowledgeBehaviorAggregationBatch).not.toHaveBeenCalled();
    expect(getBehaviorSenderMetrics().droppedInvalidBatches).toBe(0);
  });

  it("can supply a tracking id later via addServerToSender", async () => {
    startBehaviorSender([]);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockClaimBehaviorAggregationBatch).not.toHaveBeenCalled();

    addServerToSender("server-1", "late-track-id");

    // The next scheduled run picks it up; trigger one via shutdown-free flush
    // by stopping (which performs the bounded final flush).
    await stopBehaviorSender();

    expect(mockClaimBehaviorAggregationBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "server-1",
        trackingId: "late-track-id",
      }),
    );
  });
});
