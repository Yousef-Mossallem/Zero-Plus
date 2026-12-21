// gateway/tests/services/ai.client.behavior.test.ts
// ==================================================================
// Gateway Step B — validation of the behavior result returned by the AI
// Service. An unavailable, invalid or version-incompatible score must stay
// unavailable; it must never be coerced into a plausible number.
// ======================================================

import { beforeEach, describe, expect, it, vi } from "vitest";

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock("axios", () => ({
  default: {
    create: () => ({ post: postMock, get: getMock }),
  },
  AxiosError: class AxiosError extends Error {},
  AxiosInstance: class {},
}));

import {
  analyzeWithAi,
  type BuildAnalyzeInput,
} from "../../src/services/ai.client";

function input(overrides: Partial<BuildAnalyzeInput> = {}): BuildAnalyzeInput {
  return {
    phase: "pre_decision",
    orgId: "org-ai-behavior",
    requestId: "req-ai-behavior",
    ip: "198.51.100.9",
    path: "/checkout",
    method: "GET",
    ...overrides,
  };
}

function aiResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    request_id: "req-ai-behavior",
    phase: "pre_decision",
    org_id: "org-ai-behavior",
    anomaly: { score: 0.12, is_high: false, model_version: "anomaly-v1" },
    session_drift: { score: 0.05, history_size: 0 },
    surge: { detected: false },
    path_sensitivity: { level: "low" },
    recommendation: "allow",
    confidence: 0.8,
    reasons: [],
    future: { action: null },
    model_version: "anomaly-v1",
    ...overrides,
  };
}

function okResponse(data: unknown) {
  return { status: 200, data };
}

beforeEach(() => {
  postMock.mockReset();
  getMock.mockReset();
});

describe("behavior result parsing", () => {
  it("accepts a valid behavior block", async () => {
    postMock.mockResolvedValue(
      okResponse(
        aiResponse({
          behavior: {
            score: 0.42,
            available: true,
            status: "ready",
            model_version: "behavior-v1",
            feature_version: 1,
            rollout_mode: "shadow",
          },
        }),
      ),
    );

    const res = await analyzeWithAi(input());

    expect(res.ok).toBe(true);
    expect(res.behavior).toEqual({
      score: 0.42,
      available: true,
      status: "ready",
      modelVersion: "behavior-v1",
      featureVersion: 1,
      rolloutMode: "shadow",
      invalid: false,
    });
    expect(res.behaviorScore).toBe(0.42);
  });

  it("keeps a null score unavailable", async () => {
    postMock.mockResolvedValue(
      okResponse(
        aiResponse({
          behavior: {
            score: null,
            available: false,
            status: "not_ready",
            feature_version: 1,
            rollout_mode: "shadow",
          },
        }),
      ),
    );

    const res = await analyzeWithAi(input());

    expect(res.behavior?.available).toBe(false);
    expect(res.behavior?.score).toBeNull();
    expect(res.behavior?.status).toBe("not_ready");
    expect(res.behaviorScore).toBeUndefined();
  });

  it("rejects an out-of-range score instead of clamping it", async () => {
    for (const score of [1.5, -0.2]) {
      postMock.mockResolvedValue(
        okResponse(
          aiResponse({
            behavior: {
              score,
              available: true,
              status: "ready",
              feature_version: 1,
            },
          }),
        ),
      );

      const res = await analyzeWithAi(input());
      expect(res.behavior?.score).toBeNull();
      expect(res.behavior?.available).toBe(false);
      expect(res.behavior?.status).toBe("invalid_score");
      expect(res.behavior?.invalid).toBe(true);
      expect(res.behaviorScore).toBeUndefined();
    }
  });

  it("rejects non-numeric and non-finite scores", async () => {
    for (const score of ["0.5", true, Number.NaN, Number.POSITIVE_INFINITY]) {
      postMock.mockResolvedValue(
        okResponse(
          aiResponse({
            behavior: {
              score,
              available: true,
              status: "ready",
              feature_version: 1,
            },
          }),
        ),
      );

      const res = await analyzeWithAi(input());
      expect(res.behavior?.available).toBe(false);
      expect(res.behavior?.score).toBeNull();
      expect(res.behaviorScore).toBeUndefined();
    }
  });

  it("treats an incompatible feature version as unavailable", async () => {
    postMock.mockResolvedValue(
      okResponse(
        aiResponse({
          behavior: {
            score: 0.3,
            available: true,
            status: "ready",
            feature_version: 2,
            rollout_mode: "shadow",
          },
        }),
      ),
    );

    const res = await analyzeWithAi(input());

    expect(res.behavior?.available).toBe(false);
    expect(res.behavior?.score).toBeNull();
    expect(res.behavior?.status).toBe("version_mismatch");
    expect(res.behavior?.invalid).toBe(true);
  });

  it("never reports ready when the AI declares the result unavailable", async () => {
    postMock.mockResolvedValue(
      okResponse(
        aiResponse({
          behavior: {
            score: 0.9,
            available: false,
            status: "ready",
            feature_version: 1,
          },
        }),
      ),
    );

    const res = await analyzeWithAi(input());

    expect(res.behavior?.available).toBe(false);
    expect(res.behavior?.score).toBeNull();
    expect(res.behavior?.status).not.toBe("ready");
  });

  it("supports the legacy behavior_score field", async () => {
    postMock.mockResolvedValue(
      okResponse(aiResponse({ behavior_score: 0.25 })),
    );

    const res = await analyzeWithAi(input());

    expect(res.behavior?.available).toBe(true);
    expect(res.behavior?.score).toBe(0.25);
    expect(res.behaviorScore).toBe(0.25);
  });

  it("returns no behavior result when the response carries none", async () => {
    postMock.mockResolvedValue(okResponse(aiResponse()));

    const res = await analyzeWithAi(input());

    expect(res.ok).toBe(true);
    expect(res.behavior).toBeNull();
    expect(res.behaviorScore).toBeUndefined();
  });
});

describe("behavior never disturbs anomaly/surge results", () => {
  it("keeps anomaly, recommendation and surge identical for any behavior score", async () => {
    const variants = [
      undefined,
      { score: 0.01, available: true, status: "ready", feature_version: 1 },
      { score: 0.99, available: true, status: "ready", feature_version: 1 },
      {
        score: null,
        available: false,
        status: "not_ready",
        feature_version: 1,
      },
    ];

    const results = [];
    for (const behavior of variants) {
      postMock.mockResolvedValue(
        okResponse(aiResponse(behavior ? { behavior } : {})),
      );
      results.push(await analyzeWithAi(input()));
    }

    for (const res of results) {
      expect(res.ok).toBe(true);
      expect(res.anomalyScore).toBe(0.12);
      expect(res.recommendation).toBe("allow");
      expect(res.surgeDetected).toBe(false);
      expect(res.confidence).toBe(0.8);
    }
  });
});

describe("AI failures never fabricate a behavior score", () => {
  it("handles upstream errors", async () => {
    for (const status of [400, 401, 500]) {
      postMock.mockResolvedValue({ status, data: { detail: "nope" } });

      const res = await analyzeWithAi(input());

      expect(res.ok).toBe(false);
      expect(res.behavior).toBeNull();
      expect(res.behaviorScore).toBeUndefined();
    }
  });

  it("handles a timeout", async () => {
    postMock.mockRejectedValue(
      Object.assign(new Error("timeout"), { code: "ECONNABORTED" }),
    );

    const res = await analyzeWithAi(input());

    expect(res.ok).toBe(false);
    expect(res.failReason).toBe("ai_timeout");
    expect(res.behavior).toBeNull();
    expect(res.behaviorScore).toBeUndefined();
  });

  it("handles a malformed response shape", async () => {
    postMock.mockResolvedValue(okResponse({ behavior: { score: 0.5 } }));

    const res = await analyzeWithAi(input());

    expect(res.ok).toBe(false);
    expect(res.failReason).toBe("ai_bad_shape");
    expect(res.behavior).toBeNull();
    expect(res.behaviorScore).toBeUndefined();
  });
});
