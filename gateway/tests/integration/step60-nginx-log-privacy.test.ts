// gateway/tests/integration/step60-nginx-log-privacy.test.ts
// ==================================================================
// Step 60 — Nginx Access Log Privacy Verification
// ------------------------------------------------------------------
// Verifies that Nginx access logs do NOT contain sensitive tracking data:
//   - Cookie values
//   - Tracking identity tokens
//   - Authorization headers
//   - Device/session identifiers
//   - Request bodies
//
// This test sends requests with distinctive synthetic values and verifies
// they do NOT appear in Nginx access logs.
// ==================================================================

import { describe, it, expect } from "vitest";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

const NGINX_CONTAINER = "falvex-nginx";
const NGINX_ACCESS_LOG = "/var/log/nginx/access.log";

// Distinctive synthetic values that should NEVER appear in logs
const SYNTHETIC_COOKIE =
  "__falvex_tid=SYNTHETIC_TRACKING_ID_12345_SHOULD_NOT_APPEAR_IN_LOGS";
const SYNTHETIC_AUTH =
  "Bearer SYNTHETIC_JWT_TOKEN_67890_SHOULD_NOT_APPEAR_IN_LOGS";
const SYNTHETIC_DEVICE_ID =
  "__Host-falvex_did=SYNTHETIC_DEVICE_ID_ABCDE_SHOULD_NOT_APPEAR";

async function getNginxAccessLog(): Promise<string> {
  try {
    const { stdout } = await execAsync(
      `docker exec ${NGINX_CONTAINER} cat ${NGINX_ACCESS_LOG}`,
    );
    return stdout;
  } catch (error) {
    throw new Error(
      `Failed to read Nginx access log: ${(error as Error).message}`,
    );
  }
}

async function sendRequestWithSensitiveHeaders(): Promise<void> {
  try {
    await fetch("http://localhost/_falvex/behavior/submit", {
      method: "POST",
      headers: {
        Host: "test.local",
        "Content-Type": "text/plain",
        Cookie: SYNTHETIC_COOKIE,
        Authorization: SYNTHETIC_AUTH,
        "X-Device-Id": SYNTHETIC_DEVICE_ID,
      },
      body: JSON.stringify({
        version: 1,
        trackingId: "SYNTHETIC_TRACKING_ID_IN_BODY",
        sessionId: "SYNTHETIC_SESSION_ID_IN_BODY",
        seq: 1,
        modality: "mouse",
        sentAt: new Date().toISOString(),
        events: [],
      }),
    });
  } catch {
    // Request may timeout or fail, but we only care about log contents
  }
}

describe("Step 60 — Nginx Log Privacy", () => {
  it("should not log cookie values", async () => {
    // Send request with synthetic cookie
    await sendRequestWithSensitiveHeaders();

    // Wait for log to be written
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Read access log
    const log = await getNginxAccessLog();

    // Verify synthetic cookie value does NOT appear
    expect(log).not.toContain(
      "SYNTHETIC_TRACKING_ID_12345_SHOULD_NOT_APPEAR_IN_LOGS",
    );
    expect(log).not.toContain(SYNTHETIC_COOKIE);
  }, 15000);

  it("should not log Authorization header", async () => {
    await sendRequestWithSensitiveHeaders();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const log = await getNginxAccessLog();

    // Verify synthetic auth token does NOT appear
    expect(log).not.toContain(
      "SYNTHETIC_JWT_TOKEN_67890_SHOULD_NOT_APPEAR_IN_LOGS",
    );
    expect(log).not.toContain("Bearer ");
  }, 15000);

  it("should not log device identifier headers", async () => {
    await sendRequestWithSensitiveHeaders();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const log = await getNginxAccessLog();

    // Verify synthetic device ID does NOT appear
    expect(log).not.toContain("SYNTHETIC_DEVICE_ID_ABCDE_SHOULD_NOT_APPEAR");
    expect(log).not.toContain(SYNTHETIC_DEVICE_ID);
  }, 15000);

  it("should not log request body content", async () => {
    await sendRequestWithSensitiveHeaders();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const log = await getNginxAccessLog();

    // Verify payload content does NOT appear
    expect(log).not.toContain("SYNTHETIC_TRACKING_ID_IN_BODY");
    expect(log).not.toContain("SYNTHETIC_SESSION_ID_IN_BODY");
  }, 15000);

  it("should log only operational metadata", async () => {
    await sendRequestWithSensitiveHeaders();
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const log = await getNginxAccessLog();
    const lastLogLine = log.trim().split("\n").pop() || "";

    // Should contain operational fields
    expect(lastLogLine).toMatch(/POST .*\/_falvex\/behavior\/submit/);
    expect(lastLogLine).toMatch(/\d{3}/); // Status code
    expect(lastLogLine).toMatch(/rt=[\d.]+/); // Response time
    expect(lastLogLine).toMatch(/ja3=/); // JA3 fingerprint field (may be empty)
    expect(lastLogLine).toMatch(/ja4=/); // JA4 fingerprint field (may be empty)
    expect(lastLogLine).toMatch(/tls=/); // TLS protocol field (may be empty)
    expect(lastLogLine).toMatch(/xff=/); // X-Forwarded-For

    // Should NOT contain cookie/auth
    expect(lastLogLine).not.toMatch(/Cookie:/);
    expect(lastLogLine).not.toMatch(/Authorization:/);
  }, 15000);
});
