// gateway/tests/detection/identity.test.ts
// ==================================================================
// Layer 1 (Persistent Device Identity) + Layer 2 (Session Identity)
//
// Verifies the first-party cookie contract: entropy, strict validation,
// duplicate/ambiguous rejection, digest-only Redis representation,
// and `__Host-` cookie attribute correctness.
// ==================================================================

import { describe, it, expect } from "vitest";
import {
  DEVICE_ID_COOKIE_NAME,
  SESSION_ID_COOKIE_NAME,
  IDENTITY_TOKEN_BYTES,
  IDENTITY_TOKEN_LENGTH,
  DEVICE_ID_MAX_AGE_SECONDS,
  generateIdentityToken,
  isValidIdentityToken,
  digestIdentityToken,
  resolveRequestIdentity,
  buildDeviceIdCookie,
  buildSessionIdCookie,
} from "../../src/detection/identity";

describe("identity token generation", () => {
  it("produces 256 bits of URL-safe randomness", () => {
    const token = generateIdentityToken();
    expect(token).toHaveLength(IDENTITY_TOKEN_LENGTH);
    expect(Buffer.from(token, "base64url")).toHaveLength(IDENTITY_TOKEN_BYTES);
    expect(/^[A-Za-z0-9_-]+$/.test(token)).toBe(true);
  });

  it("never repeats", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(generateIdentityToken());
    expect(seen.size).toBe(500);
  });

  it("is not derived from any input", () => {
    // Generation takes no arguments — nothing can be folded into the token.
    expect(generateIdentityToken.length).toBe(0);
  });
});

describe("identity token validation", () => {
  it("accepts a well-formed token", () => {
    expect(isValidIdentityToken(generateIdentityToken())).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["too short", "a".repeat(42)],
    ["too long", "a".repeat(44)],
    ["non-url-safe characters", "a".repeat(42) + "+"],
    ["padding", "a".repeat(42) + "="],
    ["path separator", "a".repeat(42) + "/"],
    ["non-string", 12345],
    ["null", null],
    ["undefined", undefined],
    ["object", {}],
  ])("rejects %s", (_label, value) => {
    expect(isValidIdentityToken(value)).toBe(false);
  });
});

describe("digest representation", () => {
  it("is a 64-char sha-256 hex digest that never equals the token", () => {
    const token = generateIdentityToken();
    const digest = digestIdentityToken(token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toContain(token);
  });

  it("is stable for the same token and distinct across tokens", () => {
    const a = generateIdentityToken();
    const b = generateIdentityToken();
    expect(digestIdentityToken(a)).toBe(digestIdentityToken(a));
    expect(digestIdentityToken(a)).not.toBe(digestIdentityToken(b));
  });
});

describe("resolveRequestIdentity", () => {
  const device = generateIdentityToken();
  const session = generateIdentityToken();

  it("reads both layers from the first-party cookie header", () => {
    const result = resolveRequestIdentity(
      `${DEVICE_ID_COOKIE_NAME}=${device}; ${SESSION_ID_COOKIE_NAME}=${session}`,
    );
    expect(result.deviceToken).toBe(device);
    expect(result.sessionToken).toBe(session);
    expect(result.deviceDigest).toBe(digestIdentityToken(device));
    expect(result.sessionDigest).toBe(digestIdentityToken(session));
    expect(result.needsDeviceCookie).toBe(false);
    expect(result.needsSessionCookie).toBe(false);
  });

  it("flags issuance when cookies are absent — never treats it as malicious", () => {
    const result = resolveRequestIdentity(undefined);
    expect(result.deviceToken).toBeNull();
    expect(result.sessionToken).toBeNull();
    expect(result.deviceDigest).toBeNull();
    expect(result.sessionDigest).toBeNull();
    expect(result.needsDeviceCookie).toBe(true);
    expect(result.needsSessionCookie).toBe(true);
    expect(result.rejectionReason).toBeNull();
  });

  it("rejects a malformed device cookie and requests a new one", () => {
    const result = resolveRequestIdentity(
      `${DEVICE_ID_COOKIE_NAME}=not-a-valid-token`,
    );
    expect(result.deviceToken).toBeNull();
    expect(result.deviceDigest).toBeNull();
    expect(result.needsDeviceCookie).toBe(true);
    expect(result.rejectionReason).toBe("invalid_token");
  });

  it("rejects an oversized cookie value without producing a digest", () => {
    const result = resolveRequestIdentity(
      `${DEVICE_ID_COOKIE_NAME}=${"x".repeat(4096)}`,
    );
    expect(result.deviceDigest).toBeNull();
    expect(result.needsDeviceCookie).toBe(true);
  });

  it("rejects duplicated/ambiguous cookie values safely", () => {
    const result = resolveRequestIdentity(
      `${DEVICE_ID_COOKIE_NAME}=${device}; ${DEVICE_ID_COOKIE_NAME}=${generateIdentityToken()}`,
    );
    expect(result.deviceToken).toBeNull();
    expect(result.deviceDigest).toBeNull();
    expect(result.rejectionReason).toBe("duplicate_cookie");
  });

  it("ignores unrelated cookies", () => {
    const result = resolveRequestIdentity(
      `__falvex_tid=tracking; falvex_fp=abc12345; ${DEVICE_ID_COOKIE_NAME}=${device}`,
    );
    expect(result.deviceToken).toBe(device);
    expect(result.sessionToken).toBeNull();
  });

  it("never derives identity from a header-like value", () => {
    // resolveRequestIdentity only accepts the raw Cookie header.
    const result = resolveRequestIdentity("X-FALVEX-Device-ID=spoofed");
    expect(result.deviceToken).toBeNull();
    expect(result.deviceDigest).toBeNull();
  });

  it("rejects an oversized cookie header without scanning it", () => {
    const result = resolveRequestIdentity(`a=${"x".repeat(9000)}`);
    expect(result.deviceDigest).toBeNull();
    expect(result.rejectionReason).toBe("malformed_cookie");
  });
});

describe("cookie issuance", () => {
  it("builds a compliant __Host- device cookie", () => {
    const token = generateIdentityToken();
    const cookie = buildDeviceIdCookie(token);
    expect(cookie.startsWith(`${DEVICE_ID_COOKIE_NAME}=${token}`)).toBe(true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain(`Max-Age=${DEVICE_ID_MAX_AGE_SECONDS}`);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it("builds a browser-session __Host- session cookie", () => {
    const token = generateIdentityToken();
    const cookie = buildSessionIdCookie(token);
    expect(cookie.startsWith(`${SESSION_ID_COOKIE_NAME}=${token}`)).toBe(true);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toMatch(/Domain=/i);
    expect(cookie).not.toMatch(/Max-Age=/i);
    expect(cookie).not.toMatch(/Expires=/i);
  });

  it("uses distinct cookie names for the two layers", () => {
    expect(DEVICE_ID_COOKIE_NAME).not.toBe(SESSION_ID_COOKIE_NAME);
    expect(DEVICE_ID_COOKIE_NAME.startsWith("__Host-")).toBe(true);
    expect(SESSION_ID_COOKIE_NAME.startsWith("__Host-")).toBe(true);
  });
});
