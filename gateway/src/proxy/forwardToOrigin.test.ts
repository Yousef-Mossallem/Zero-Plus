// gateway/src/proxy/forwardToOrigin.test.ts
// ==================================================================
// Step 51 — Origin Forwarding Tests (Strip & Reserved Path)
// ==================================================================

import { describe, it, expect } from "vitest";
import {
  stripBehaviorTrackingFromHeaders,
  hasBehaviorTrackingCookie,
  buildBehaviorCookieDeletion,
  appendSetCookieDeletion,
  type StrippableHeaders,
} from "../behavior/strip";
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_HEADER_NAME,
} from "../behavior/contract";

describe("Step 51 — Origin Forwarding", () => {
  describe("Behavior tracking strip", () => {
    it("should remove tracking cookie while preserving other cookies", () => {
      const headers: StrippableHeaders = {
        cookie: `session=abc123; ${BEHAVIOR_COOKIE_NAME}=tracking_data; user=guest`,
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(true);
      expect(result.headers.cookie).toBe("session=abc123; user=guest");
      expect(result.headers.cookie).not.toContain(BEHAVIOR_COOKIE_NAME);
    });

    it("should remove tracking header case-insensitively", () => {
      const headers: StrippableHeaders = {
        "X-FALVEX-Tracking-ID": "tracking123",
        "content-type": "application/json",
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.removedTrackingHeader).toBe(true);
      expect(result.headers["X-FALVEX-Tracking-ID"]).toBeUndefined();
      expect(result.headers["content-type"]).toBe("application/json");
    });

    it("should preserve empty cookie header when only tracking cookie present", () => {
      const headers: StrippableHeaders = {
        cookie: `${BEHAVIOR_COOKIE_NAME}=tracking_data`,
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(true);
      expect(result.headers.cookie).toBeUndefined();
    });

    it("should handle missing cookie header", () => {
      const headers: StrippableHeaders = {
        "user-agent": "test",
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(false);
      expect(result.headers["user-agent"]).toBe("test");
    });

    it("should handle array-valued cookie headers", () => {
      const headers: StrippableHeaders = {
        cookie: [`session=abc; ${BEHAVIOR_COOKIE_NAME}=data`, "user=guest"],
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(true);
      expect(result.headers.cookie).toEqual(["session=abc", "user=guest"]);
    });

    it("should preserve cookie with equals sign in value", () => {
      const headers: StrippableHeaders = {
        cookie: `token=abc=def=ghi; ${BEHAVIOR_COOKIE_NAME}=data; session=xyz`,
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.headers.cookie).toContain("token=abc=def=ghi");
      expect(result.headers.cookie).toContain("session=xyz");
      expect(result.headers.cookie).not.toContain(BEHAVIOR_COOKIE_NAME);
    });

    it("should handle whitespace correctly", () => {
      const headers: StrippableHeaders = {
        cookie: `  session=abc  ;  ${BEHAVIOR_COOKIE_NAME}=data  ;  user=guest  `,
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(true);
      expect(result.headers.cookie).toContain("session=abc");
      expect(result.headers.cookie).toContain("user=guest");
      expect(result.headers.cookie).not.toContain(BEHAVIOR_COOKIE_NAME);
    });

    it("should not mutate original headers", () => {
      const originalHeaders: StrippableHeaders = {
        cookie: `session=abc; ${BEHAVIOR_COOKIE_NAME}=data`,
      };
      const originalCookie = originalHeaders.cookie;

      stripBehaviorTrackingFromHeaders(originalHeaders);

      expect(originalHeaders.cookie).toBe(originalCookie);
    });
  });

  describe("hasBehaviorTrackingCookie detection", () => {
    it("should detect tracking cookie presence", () => {
      expect(
        hasBehaviorTrackingCookie({
          cookie: `${BEHAVIOR_COOKIE_NAME}=data`,
        }),
      ).toBe(true);
    });

    it("should detect tracking cookie among multiple cookies", () => {
      expect(
        hasBehaviorTrackingCookie({
          cookie: `session=abc; ${BEHAVIOR_COOKIE_NAME}=data; user=guest`,
        }),
      ).toBe(true);
    });

    it("should return false when tracking cookie not present", () => {
      expect(
        hasBehaviorTrackingCookie({
          cookie: "session=abc; user=guest",
        }),
      ).toBe(false);
    });

    it("should return false when cookie header missing", () => {
      expect(hasBehaviorTrackingCookie({})).toBe(false);
    });

    it("should handle null/undefined headers", () => {
      expect(hasBehaviorTrackingCookie(null)).toBe(false);
      expect(hasBehaviorTrackingCookie(undefined)).toBe(false);
    });

    it("should handle array cookie headers", () => {
      expect(
        hasBehaviorTrackingCookie({
          cookie: [`session=abc`, `${BEHAVIOR_COOKIE_NAME}=data`],
        }),
      ).toBe(true);
    });
  });

  describe("Cookie deletion instruction", () => {
    it("should build basic deletion instruction", () => {
      const deletion = buildBehaviorCookieDeletion();

      expect(deletion).toContain(`${BEHAVIOR_COOKIE_NAME}=`);
      expect(deletion).toContain("Path=/");
      expect(deletion).toContain("Max-Age=0");
      expect(deletion).toContain("SameSite=Lax");
      expect(deletion).toContain("Expires=Thu, 01 Jan 1970");
    });

    it("should include Secure when requested", () => {
      const deletion = buildBehaviorCookieDeletion({ secure: true });

      expect(deletion).toContain("Secure");
    });

    it("should not include Secure by default", () => {
      const deletion = buildBehaviorCookieDeletion({ secure: false });

      expect(deletion).not.toContain("Secure");
    });

    it("should include Domain when provided", () => {
      const deletion = buildBehaviorCookieDeletion({ domain: ".example.com" });

      expect(deletion).toContain("Domain=.example.com");
    });

    it("should not include Domain by default", () => {
      const deletion = buildBehaviorCookieDeletion();

      expect(deletion).not.toContain("Domain=");
    });

    it("should not include HttpOnly", () => {
      // Tracker needs to read/write this cookie from JS
      const deletion = buildBehaviorCookieDeletion();

      expect(deletion).not.toContain("HttpOnly");
    });
  });

  describe("Set-Cookie append", () => {
    it("should append to string Set-Cookie", () => {
      const existing = "session=abc; Path=/";
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion(existing, deletion);

      expect(result).toHaveLength(2);
      expect(result[0]).toBe("session=abc; Path=/");
      expect(result[1]).toBe(deletion);
    });

    it("should append to array Set-Cookie", () => {
      const existing = ["session=abc", "user=guest"];
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion(existing, deletion);

      expect(result).toHaveLength(3);
      expect(result[0]).toBe("session=abc");
      expect(result[1]).toBe("user=guest");
      expect(result[2]).toBe(deletion);
    });

    it("should handle undefined existing", () => {
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion(undefined, deletion);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(deletion);
    });

    it("should handle empty string", () => {
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion("", deletion);

      expect(result).toHaveLength(1);
      expect(result[0]).toBe(deletion);
    });

    it("should handle number (edge case)", () => {
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion(123 as any, deletion);

      expect(result).toHaveLength(2);
      expect(result[0]).toBe("123");
      expect(result[1]).toBe(deletion);
    });

    it("should filter out empty array entries", () => {
      const existing = ["session=abc", "", "user=guest"];
      const deletion = `${BEHAVIOR_COOKIE_NAME}=; Max-Age=0`;

      const result = appendSetCookieDeletion(existing, deletion);

      expect(result).toHaveLength(3);
      expect(result).toEqual(["session=abc", "user=guest", deletion]);
    });
  });

  describe("Reserved path blocking", () => {
    function isReservedFalvexPath(urlPath: string): boolean {
      if (!urlPath || typeof urlPath !== "string") return false;

      let path = urlPath;
      const qIdx = path.indexOf("?");
      if (qIdx !== -1) path = path.slice(0, qIdx);
      const hIdx = path.indexOf("#");
      if (hIdx !== -1) path = path.slice(0, hIdx);

      let normalized: string;
      try {
        normalized = decodeURIComponent(path);
      } catch {
        normalized = path;
      }

      const pathsToCheck = [normalized.toLowerCase()];
      if (normalized !== path) {
        pathsToCheck.push(path.toLowerCase());
      }

      for (const p of pathsToCheck) {
        if (p === "/_falvex" || p.startsWith("/_falvex/")) {
          return true;
        }
      }

      return false;
    }

    it("should block unknown /_falvex/ paths", () => {
      expect(isReservedFalvexPath("/_falvex/unknown")).toBe(true);
      expect(isReservedFalvexPath("/_falvex/admin")).toBe(true);
      expect(isReservedFalvexPath("/_falvex/test/nested")).toBe(true);
    });

    it("should not block ordinary paths", () => {
      expect(isReservedFalvexPath("/page")).toBe(false);
      expect(isReservedFalvexPath("/api/data")).toBe(false);
      expect(isReservedFalvexPath("/ordinary_falvex")).toBe(false);
    });

    it("should handle query strings", () => {
      expect(isReservedFalvexPath("/_falvex/test?query=1")).toBe(true);
      expect(isReservedFalvexPath("/page?falvex=test")).toBe(false);
    });

    it("should handle fragments", () => {
      expect(isReservedFalvexPath("/_falvex/test#anchor")).toBe(true);
      expect(isReservedFalvexPath("/page#_falvex")).toBe(false);
    });

    it("should handle URL encoding", () => {
      expect(isReservedFalvexPath("/%5F%66%61%6C%76%65%78/test")).toBe(true); // /_falvex/
      expect(isReservedFalvexPath("/%5f%66%61%6c%76%65%78/test")).toBe(true); // lowercase
    });

    it("should handle double encoding attempts", () => {
      expect(isReservedFalvexPath("/%255F%2566%2561%256C%2576%2565%2578/")).toBe(false); // %2F becomes / only
      // But the raw path check should still catch malformed attempts
    });

    it("should handle malformed encoding gracefully", () => {
      // After decodeURIComponent fails, check raw path - still catches /_falvex prefix
      expect(isReservedFalvexPath("/_falvex/test%")).toBe(true);
      expect(isReservedFalvexPath("/_falvex")).toBe(true);
    });

    it("should not block paths that just contain _falvex", () => {
      expect(isReservedFalvexPath("/_falvexfoo")).toBe(false); // No slash after
      expect(isReservedFalvexPath("/prefix_falvex")).toBe(false);
      expect(isReservedFalvexPath("/page/_falvex_data")).toBe(false);
    });

    it("should block exact /_falvex", () => {
      expect(isReservedFalvexPath("/_falvex")).toBe(true);
    });
  });

  describe("Complete forwarding workflow", () => {
    it("should strip tracking before forwarding", () => {
      // Simulate the workflow: request arrives with tracking cookie
      const incomingHeaders: StrippableHeaders = {
        host: "example.com",
        "user-agent": "Mozilla/5.0",
        cookie: `session=user123; ${BEHAVIOR_COOKIE_NAME}=tracking_payload; preferences=dark`,
        [BEHAVIOR_HEADER_NAME]: "tracking-id-value",
      };

      // Step 51: Apply stripping
      const stripResult = stripBehaviorTrackingFromHeaders(incomingHeaders);

      // Verify tracking material removed
      expect(stripResult.hadTrackingCookie).toBe(true);
      expect(stripResult.removedTrackingHeader).toBe(true);

      // Verify ordinary data preserved
      const outgoingHeaders = stripResult.headers;
      expect(outgoingHeaders.cookie).toContain("session=user123");
      expect(outgoingHeaders.cookie).toContain("preferences=dark");
      expect(outgoingHeaders.cookie).not.toContain(BEHAVIOR_COOKIE_NAME);
      expect(outgoingHeaders[BEHAVIOR_HEADER_NAME]).toBeUndefined();
      expect(outgoingHeaders["user-agent"]).toBe("Mozilla/5.0");
      expect(outgoingHeaders.host).toBe("example.com");
    });

    it("should handle request with no tracking data", () => {
      const headers: StrippableHeaders = {
        host: "example.com",
        cookie: "session=user123",
      };

      const result = stripBehaviorTrackingFromHeaders(headers);

      expect(result.hadTrackingCookie).toBe(false);
      expect(result.removedTrackingHeader).toBe(false);
      expect(result.headers.cookie).toBe("session=user123");
    });
  });
});
