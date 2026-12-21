import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  AIClient,
  AIClientError,
  createAIClient,
  type AIClientErrorCode,
  type AIClientOptions,
} from "../../src/lib/ai.client.js";

const BASE_URL = "http://ai.test:8001";
const ADMIN_KEY = "super-secret-admin-key";
const ENV_KEYS = ["AI_ADMIN_API_KEY", "AI_SERVICE_URL", "NODE_ENV"] as const;

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

const originalFetch = globalThis.fetch;
const originalEnv = new Map(
  ENV_KEYS.map((key) => [key, process.env[key]] as const),
);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rawResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  handler: (call: FetchCall, index: number) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];

  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === "string" ? init.body : null,
      signal: init.signal ?? null,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;

  return calls;
}

function newClient(options: AIClientOptions = {}): AIClient {
  return createAIClient({
    baseUrl: BASE_URL,
    adminKey: ADMIN_KEY,
    retryDelayMs: 0,
    ...options,
  });
}

async function expectError(fn: () => Promise<unknown>): Promise<AIClientError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(
      err instanceof AIClientError,
      `expected AIClientError, got ${String(err)}`,
    );
    return err;
  }
  return assert.fail("expected the call to reject");
}

function errorText(err: AIClientError): string {
  const parts: string[] = [err.name, err.message, err.code];
  let cause: unknown = err.cause;
  for (let i = 0; i < 5 && cause; i++) {
    if (cause instanceof Error) {
      parts.push(cause.name, cause.message);
      cause = (cause as { cause?: unknown }).cause;
    } else {
      parts.push(String(cause));
      break;
    }
  }
  return parts.join(" | ");
}

beforeEach(() => {
  process.env.AI_ADMIN_API_KEY = ADMIN_KEY;
  process.env.AI_SERVICE_URL = BASE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("AIClient — provisioning request", () => {
  test("sends POST to /admin/provision with the admin key header", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        {
          org_id: "org-1",
          status: "accepted",
          message: "queued",
          size: "medium",
        },
        202,
      ),
    );

    await newClient().requestProvisioning("org-1");

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.method, "POST");
    assert.equal(call.url, `${BASE_URL}/admin/provision`);
    assert.equal(call.headers["X-Admin-Key"], ADMIN_KEY);
    assert.equal(call.headers["Content-Type"], "application/json");
  });

  test("sends the documented request body", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        { org_id: "org-1", status: "accepted", message: "queued" },
        202,
      ),
    );

    await newClient().requestProvisioning("org-1");
    assert.deepEqual(JSON.parse(calls[0]!.body!), { org_id: "org-1" });

    const sizeCalls = stubFetch(() =>
      jsonResponse(
        { org_id: "org-1", status: "accepted", message: "queued" },
        202,
      ),
    );
    await newClient().requestProvisioning("org-1", "large");
    assert.deepEqual(JSON.parse(sizeCalls[0]!.body!), {
      org_id: "org-1",
      size: "large",
    });
  });

  test("parses a successful provisioning response", async () => {
    stubFetch(() =>
      jsonResponse(
        {
          org_id: "org-1",
          status: "ready",
          message: "Organization model is already provisioned and ready",
          size: "small",
        },
        202,
      ),
    );

    const result = await newClient().requestProvisioning("org-1", "small");

    assert.deepEqual(result, {
      orgId: "org-1",
      status: "ready",
      message: "Organization model is already provisioned and ready",
      size: "small",
    });
  });

  test("rejects an empty organization id before calling the service", async () => {
    const calls = stubFetch(() => jsonResponse({}));

    const err = await expectError(() => newClient().requestProvisioning("   "));

    assert.equal(err.code, "AI_INVALID_REQUEST");
    assert.equal(calls.length, 0);
  });

  test("rejects an unsupported size profile before calling the service", async () => {
    const calls = stubFetch(() => jsonResponse({}));

    const err = await expectError(() =>
      newClient().requestProvisioning("org-1", "huge" as never),
    );

    assert.equal(err.code, "AI_INVALID_REQUEST");
    assert.equal(calls.length, 0);
  });
});

describe("AIClient — provisioning status", () => {
  test("uses GET on the documented status URL with authentication", async () => {
    const calls = stubFetch(() =>
      jsonResponse({ org_id: "org-1", status: "training", model_ready: false }),
    );

    await newClient().getProvisioningStatus("org-1");

    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.method, "GET");
    assert.equal(call.url, `${BASE_URL}/admin/provision/org-1/status`);
    assert.equal(call.headers["X-Admin-Key"], ADMIN_KEY);
    assert.equal(call.body, null);
  });

  test("encodes the organization id in the URL path", async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        org_id: "a/b c",
        status: "not_started",
        model_ready: false,
      }),
    );

    await newClient().getProvisioningStatus("a/b c");

    assert.equal(calls[0]!.url, `${BASE_URL}/admin/provision/a%2Fb%20c/status`);
  });

  test("parses a successful status response", async () => {
    stubFetch(() =>
      jsonResponse({
        org_id: "org-1",
        status: "training",
        model_ready: false,
        size: "medium",
        attempts: 2,
        updated_at: 1733800000.5,
        error: null,
        model_version: 3,
        trained_at: 1733799900.25,
        training_source: "traffic",
      }),
    );

    const result = await newClient().getProvisioningStatus("org-1");

    assert.deepEqual(result, {
      orgId: "org-1",
      status: "training",
      modelReady: false,
      size: "medium",
      attempts: 2,
      updatedAt: 1733800000.5,
      error: null,
      modelVersion: 3,
      trainedAt: 1733799900.25,
      trainingSource: "traffic",
    });
  });

  test("applies safe defaults for optional status fields", async () => {
    stubFetch(() =>
      jsonResponse({
        org_id: "org-1",
        status: "not_started",
        model_ready: true,
      }),
    );

    const result = await newClient().getProvisioningStatus("org-1");

    assert.equal(result.attempts, 0);
    assert.equal(result.updatedAt, null);
    assert.equal(result.size, null);
    assert.equal(result.error, null);
    assert.equal(result.modelVersion, null);
    assert.equal(result.trainedAt, null);
    assert.equal(result.trainingSource, null);
  });

  test("rejects malformed model version metadata instead of trusting it", async () => {
    stubFetch(() =>
      jsonResponse({
        org_id: "org-1",
        status: "ready",
        model_ready: true,
        model_version: 0,
        trained_at: -1,
        training_source: "   ",
      }),
    );

    const result = await newClient().getProvisioningStatus("org-1");

    assert.equal(result.modelVersion, null);
    assert.equal(result.trainedAt, null);
    assert.equal(result.trainingSource, null);
  });

  test("maps 404 to a not-found error", async () => {
    stubFetch(() => jsonResponse({ detail: "Not Found" }, 404));

    const err = await expectError(() =>
      newClient().getProvisioningStatus("org-1"),
    );

    assert.equal(err.code, "AI_NOT_FOUND");
    assert.equal(err.statusCode, 404);
    assert.equal(err.retryable, false);
  });
});

describe("AIClient — active provisioning", () => {
  test("uses GET on /admin/provision/active with authentication", async () => {
    const calls = stubFetch(() => jsonResponse({ org_ids: ["org-1"] }));

    const result = await newClient().listActiveProvisioning();

    assert.deepEqual(result, ["org-1"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.url, `${BASE_URL}/admin/provision/active`);
    assert.equal(calls[0]!.headers["X-Admin-Key"], ADMIN_KEY);
    assert.equal(calls[0]!.body, null);
  });

  test("deduplicates ids and drops blank or non-string entries", async () => {
    stubFetch(() =>
      jsonResponse({
        org_ids: ["org-1", "org-1", "  ", 7, null, "org-2"],
      }),
    );

    const result = await newClient().listActiveProvisioning();

    assert.deepEqual(result, ["org-1", "org-2"]);
  });

  test("rejects a response without an org_ids array", async () => {
    stubFetch(() => jsonResponse({ org_ids: "org-1" }));

    const err = await expectError(() => newClient().listActiveProvisioning());

    assert.equal(err.code, "AI_INVALID_RESPONSE");
    assert.equal(err.retryable, false);
  });

  test("maps 503 to a service-unavailable error", async () => {
    stubFetch(() => jsonResponse({ detail: "unavailable" }, 503));

    const err = await expectError(() => newClient().listActiveProvisioning());

    assert.equal(err.code, "AI_SERVICE_UNAVAILABLE");
    assert.equal(err.retryable, true);
  });
});

describe("AIClient — manual retraining", () => {
  test("sends POST to /admin/retrain/{org_id} with authentication", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        {
          org_id: "org-1",
          status: "accepted",
          message: "Retraining has been queued",
        },
        202,
      ),
    );

    const result = await newClient().requestRetraining("org-1");

    assert.deepEqual(result, {
      orgId: "org-1",
      status: "accepted",
      message: "Retraining has been queued",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.url, `${BASE_URL}/admin/retrain/org-1`);
    assert.equal(calls[0]!.headers["X-Admin-Key"], ADMIN_KEY);
    assert.equal(calls[0]!.body, null);
  });

  test("passes optional size query parameter and accepts already_training", async () => {
    const calls = stubFetch(() =>
      jsonResponse(
        {
          org_id: "org-1",
          status: "already_training",
          message: "Retraining is already in progress",
        },
        202,
      ),
    );

    const result = await newClient().requestRetraining("org-1", "large");

    assert.equal(result.status, "already_training");
    assert.equal(calls[0]!.url, `${BASE_URL}/admin/retrain/org-1?size=large`);
  });

  test("rejects unexpected retraining status values", async () => {
    stubFetch(() =>
      jsonResponse({ org_id: "org-1", status: "wat", message: "nope" }, 202),
    );

    const err = await expectError(() => newClient().requestRetraining("org-1"));

    assert.equal(err.code, "AI_INVALID_RESPONSE");
    assert.equal(err.retryable, false);
  });
});

describe("AIClient — configuration", () => {
  test("fails clearly when the admin key is not configured", async () => {
    delete process.env.AI_ADMIN_API_KEY;
    const calls = stubFetch(() => jsonResponse({}));

    const err = await expectError(() =>
      createAIClient({ baseUrl: BASE_URL }).requestProvisioning("org-1"),
    );

    assert.equal(err.code, "AI_CONFIG_ERROR");
    assert.match(err.message, /AI_ADMIN_API_KEY/);
    assert.equal(calls.length, 0);
  });

  test("fails clearly when the admin key is blank", async () => {
    process.env.AI_ADMIN_API_KEY = "   ";
    stubFetch(() => jsonResponse({}));

    const err = await expectError(() =>
      createAIClient({ baseUrl: BASE_URL }).getProvisioningStatus("org-1"),
    );

    assert.equal(err.code, "AI_CONFIG_ERROR");
  });
});

describe("AIClient — timeouts", () => {
  test("aborts the request and reports a timeout error", async () => {
    const calls = stubFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.signal?.addEventListener("abort", () => {
            reject(call.signal?.reason ?? new Error("aborted"));
          });
        }),
    );

    const err = await expectError(() =>
      newClient({ timeoutMs: 1000, maxRetries: 0 }).requestProvisioning(
        "org-1",
      ),
    );

    assert.equal(err.code, "AI_TIMEOUT");
    assert.equal(err.retryable, true);
    assert.match(err.message, /timed out/);
    assert.equal(calls.length, 1);
  });

  test("retries timeouts within the configured limit", async () => {
    const calls = stubFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.signal?.addEventListener("abort", () => {
            reject(call.signal?.reason ?? new Error("aborted"));
          });
        }),
    );

    const err = await expectError(() =>
      newClient({ timeoutMs: 1000 }).requestProvisioning("org-1"),
    );

    assert.equal(err.code, "AI_TIMEOUT");
    assert.equal(calls.length, 3);
  });
});

describe("AIClient — retries", () => {
  test("does not retry authentication failures", async () => {
    for (const status of [401, 403]) {
      const calls = stubFetch(() =>
        jsonResponse({ detail: "Invalid admin credentials" }, status),
      );

      const err = await expectError(() =>
        newClient().requestProvisioning("org-1"),
      );

      assert.equal(err.code, "AI_AUTH_ERROR");
      assert.equal(err.statusCode, status);
      assert.equal(calls.length, 1, `status ${status} must not be retried`);
    }
  });

  test("does not retry invalid request errors", async () => {
    for (const status of [400, 422]) {
      const calls = stubFetch(() =>
        jsonResponse({ detail: "Invalid size profile: huge" }, status),
      );

      const err = await expectError(() =>
        newClient().requestProvisioning("org-1"),
      );

      assert.equal(err.code, "AI_INVALID_REQUEST");
      assert.equal(err.statusCode, status);
      assert.equal(calls.length, 1, `status ${status} must not be retried`);
    }
  });

  test("does not retry arbitrary non-transient 4xx responses", async () => {
    const calls = stubFetch(() => jsonResponse({ detail: "nope" }, 409));

    const err = await expectError(() =>
      newClient().requestProvisioning("org-1"),
    );

    assert.equal(err.code, "AI_CLIENT_ERROR");
    assert.equal(calls.length, 1);
  });

  test("retries transient 5xx responses and succeeds", async () => {
    const calls = stubFetch((_call, index) =>
      index < 2
        ? jsonResponse({ detail: "at capacity" }, 503)
        : jsonResponse(
            { org_id: "org-1", status: "accepted", message: "queued" },
            202,
          ),
    );

    const result = await newClient().requestProvisioning("org-1");

    assert.equal(result.status, "accepted");
    assert.equal(calls.length, 3);
  });

  test("never exceeds the maximum of 2 retries", async () => {
    const calls = stubFetch(() => jsonResponse({ detail: "boom" }, 500));

    const err = await expectError(() =>
      newClient({ maxRetries: 9 }).getProvisioningStatus("org-1"),
    );

    assert.equal(err.code, "AI_SERVICE_UNAVAILABLE");
    assert.equal(calls.length, 3);
  });

  test("honours maxRetries: 0", async () => {
    const calls = stubFetch(() => jsonResponse({ detail: "boom" }, 500));

    await expectError(() =>
      newClient({ maxRetries: 0 }).getProvisioningStatus("org-1"),
    );

    assert.equal(calls.length, 1);
  });

  test("retries transient network failures", async () => {
    let attempts = 0;
    const calls = stubFetch(() => {
      attempts += 1;
      if (attempts < 3) throw new TypeError("fetch failed");
      return jsonResponse({
        org_id: "org-1",
        status: "not_started",
        model_ready: false,
      });
    });

    const result = await newClient().getProvisioningStatus("org-1");

    assert.equal(result.status, "not_started");
    assert.equal(calls.length, 3);
  });

  test("reports a connection error when every attempt fails", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });

    const err = await expectError(() =>
      newClient().getProvisioningStatus("org-1"),
    );

    assert.equal(err.code, "AI_CONNECTION_ERROR");
    assert.equal(err.retryable, true);
  });
});

describe("AIClient — response validation", () => {
  const cases: Array<{
    name: string;
    response: () => Response;
    code: AIClientErrorCode;
  }> = [
    {
      name: "empty body",
      response: () => rawResponse(""),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "invalid JSON",
      response: () => rawResponse("{not json"),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "non-object body",
      response: () => rawResponse('"ok"'),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "array body",
      response: () => jsonResponse([{ org_id: "org-1" }]),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "missing org_id",
      response: () => jsonResponse({ status: "training", model_ready: false }),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "unknown status value",
      response: () =>
        jsonResponse({ org_id: "org-1", status: "wat", model_ready: false }),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "missing model_ready",
      response: () => jsonResponse({ org_id: "org-1", status: "training" }),
      code: "AI_INVALID_RESPONSE",
    },
    {
      name: "response for a different organization",
      response: () =>
        jsonResponse({
          org_id: "org-2",
          status: "training",
          model_ready: false,
        }),
      code: "AI_INVALID_RESPONSE",
    },
  ];

  for (const testCase of cases) {
    test(`status: ${testCase.name}`, async () => {
      const calls = stubFetch(() => testCase.response());

      const err = await expectError(() =>
        newClient().getProvisioningStatus("org-1"),
      );

      assert.equal(err.code, testCase.code);
      assert.equal(err.retryable, false);
      assert.equal(calls.length, 1);
    });
  }

  test("provision: rejects a non-object success body", async () => {
    stubFetch(() => rawResponse("null"));

    const err = await expectError(() =>
      newClient().requestProvisioning("org-1"),
    );

    assert.equal(err.code, "AI_INVALID_RESPONSE");
  });
});

describe("AIClient — secret safety", () => {
  test("never exposes the admin key in HTTP errors", async () => {
    stubFetch(() => jsonResponse({ detail: "Invalid admin credentials" }, 403));

    const err = await expectError(() =>
      newClient().requestProvisioning("org-1"),
    );

    const serialized = `${errorText(err)} | ${JSON.stringify(err)} | ${String(err.stack)}`;
    assert.ok(!serialized.includes(ADMIN_KEY), "admin key leaked in the error");
  });

  test("never exposes the admin key on unexpected responses", async () => {
    stubFetch(() => rawResponse("{not json"));

    const err = await expectError(() =>
      newClient().getProvisioningStatus("org-1"),
    );

    assert.ok(!errorText(err).includes(ADMIN_KEY));
    assert.ok(!JSON.stringify(err).includes(ADMIN_KEY));
  });

  test("does not place the admin key in the URL", async () => {
    const calls = stubFetch(() =>
      jsonResponse({
        org_id: "org-1",
        status: "not_started",
        model_ready: false,
      }),
    );

    await newClient().getProvisioningStatus("org-1");

    assert.ok(!calls[0]!.url.includes(ADMIN_KEY));
  });
});
