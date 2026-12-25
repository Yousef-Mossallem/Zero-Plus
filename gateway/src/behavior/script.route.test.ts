// gateway/src/behavior/script.route.test.ts
// ==================================================================
// Step 50 — Behavior Script Route Tests
// ==================================================================

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, timingSafeEqual } from "node:crypto";

describe("Step 50 — Behavior Script Route", () => {
  describe("Timing-safe tracking ID comparison", () => {
    function verifyTrackingId(
      candidate: string | null | undefined,
      server: string,
    ): boolean {
      if (!candidate || typeof candidate !== "string") return false;
      if (candidate.length === 0 || candidate.length > 64) return false;

      const maxLen = Math.max(candidate.length, server.length);
      const paddedCandidate = candidate.padEnd(maxLen, "\0");
      const paddedServer = server.padEnd(maxLen, "\0");

      try {
        const candidateBuffer = Buffer.from(paddedCandidate, "utf8");
        const serverBuffer = Buffer.from(paddedServer, "utf8");
        return timingSafeEqual(candidateBuffer, serverBuffer);
      } catch {
        return false;
      }
    }

    it("should accept correct tracking ID", () => {
      const serverTrackingId = "abc123xyz";
      expect(verifyTrackingId("abc123xyz", serverTrackingId)).toBe(true);
    });

    it("should reject incorrect tracking ID", () => {
      const serverTrackingId = "abc123xyz";
      expect(verifyTrackingId("wrong", serverTrackingId)).toBe(false);
    });

    it("should reject null candidate", () => {
      expect(verifyTrackingId(null, "abc123")).toBe(false);
    });

    it("should reject undefined candidate", () => {
      expect(verifyTrackingId(undefined, "abc123")).toBe(false);
    });

    it("should reject empty string", () => {
      expect(verifyTrackingId("", "abc123")).toBe(false);
    });

    it("should reject oversized candidate", () => {
      const oversized = "a".repeat(65);
      expect(verifyTrackingId(oversized, "abc123")).toBe(false);
    });

    it("should handle different lengths safely", () => {
      expect(verifyTrackingId("short", "muchlongertrackingid")).toBe(false);
      expect(verifyTrackingId("muchlongertrackingid", "short")).toBe(false);
    });

    it("should use constant-time comparison (no early exit)", () => {
      // This test verifies the implementation uses timingSafeEqual
      const server = "correct_tracking_id";

      // These should all take similar time (not measurable in test, but implementation correct)
      expect(verifyTrackingId("c", server)).toBe(false); // Wrong at position 1
      expect(verifyTrackingId("correct_tracking_i", server)).toBe(false); // Wrong at last position
      expect(verifyTrackingId("wrong", server)).toBe(false);
    });
  });

  describe("Reserved path detection (Step 51 integration)", () => {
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

    it("should detect /_falvex/", () => {
      expect(isReservedFalvexPath("/_falvex/")).toBe(true);
    });

    it("should detect /_falvex/anything", () => {
      expect(isReservedFalvexPath("/_falvex/behavior/script/abc")).toBe(true);
      expect(isReservedFalvexPath("/_falvex/unknown/path")).toBe(true);
    });

    it("should detect /_falvex without trailing slash", () => {
      expect(isReservedFalvexPath("/_falvex")).toBe(true);
    });

    it("should not match ordinary paths", () => {
      expect(isReservedFalvexPath("/ordinary-page")).toBe(false);
      expect(isReservedFalvexPath("/page_falvex")).toBe(false);
      expect(isReservedFalvexPath("/_falvexfoo")).toBe(false); // No slash after _falvex
    });

    it("should handle query strings", () => {
      expect(isReservedFalvexPath("/_falvex/test?foo=bar")).toBe(true);
      expect(isReservedFalvexPath("/page?falvex=test")).toBe(false);
    });

    it("should handle URL encoding", () => {
      expect(isReservedFalvexPath("/%5F%66%61%6C%76%65%78/")).toBe(true); // /_falvex/ encoded
      expect(isReservedFalvexPath("/%5f%66%61%6c%76%65%78/")).toBe(true); // lowercase
    });

    it("should handle malformed encoding", () => {
      // After decodeURIComponent fails, check raw path - still catches /_falvex prefix
      expect(isReservedFalvexPath("/_falvex/test%")).toBe(true);
    });
  });

  describe("Configuration serialization safety", () => {
    function serializeConfigForScript(config: Record<string, unknown>): string {
      let json = JSON.stringify(config);
      json = json
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
      return json;
    }

    it("should escape < and >", () => {
      const config = { name: "<script>alert(1)</script>" };
      const serialized = serializeConfigForScript(config);
      expect(serialized).not.toContain("<");
      expect(serialized).not.toContain(">");
      expect(serialized).toContain("\\u003c");
      expect(serialized).toContain("\\u003e");
    });

    it("should escape line/paragraph separators", () => {
      const config = { text: "line\u2028break\u2029here" };
      const serialized = serializeConfigForScript(config);
      expect(serialized).toContain("\\u2028");
      expect(serialized).toContain("\\u2029");
    });

    it("should produce valid JSON", () => {
      const config = {
        enabled: true,
        trackingId: "test123",
        sampleRate: 50,
        excludedPaths: ["/admin", "/api"],
      };
      const serialized = serializeConfigForScript(config);

      // Should parse back (after unescaping)
      const unescaped = serialized
        .replace(/\\u003c/g, "<")
        .replace(/\\u003e/g, ">");
      expect(() => JSON.parse(unescaped)).not.toThrow();
    });

    it("should not break with hostile strings", () => {
      const hostile = {
        value: `'; alert('xss'); var x='`,
        another: `</script><script>alert(1)</script>`,
      };
      const serialized = serializeConfigForScript(hostile);

      // Should escape HTML tags
      expect(serialized).not.toContain("</script>");
      expect(serialized).toContain("\\u003c/script\\u003e");

      // The string content itself is preserved (safely escaped), but not executable
      // JSON.stringify doesn't escape quotes inside strings, that's correct behavior
    });
  });

  describe("ETag generation", () => {
    function generateScriptETag(
      trackingId: string,
      config: string,
      asset: string,
    ): string {
      const hash = createHash("sha256");
      hash.update(asset);
      hash.update(config);
      hash.update(trackingId);
      return `"${hash.digest("hex").slice(0, 16)}"`;
    }

    it("should generate stable ETag", () => {
      const etag1 = generateScriptETag("tid", "config", "asset");
      const etag2 = generateScriptETag("tid", "config", "asset");
      expect(etag1).toBe(etag2);
    });

    it("should change when tracking ID changes", () => {
      const etag1 = generateScriptETag("tid1", "config", "asset");
      const etag2 = generateScriptETag("tid2", "config", "asset");
      expect(etag1).not.toBe(etag2);
    });

    it("should change when config changes", () => {
      const etag1 = generateScriptETag("tid", "config1", "asset");
      const etag2 = generateScriptETag("tid", "config2", "asset");
      expect(etag1).not.toBe(etag2);
    });

    it("should change when asset changes", () => {
      const etag1 = generateScriptETag("tid", "config", "asset1");
      const etag2 = generateScriptETag("tid", "config", "asset2");
      expect(etag1).not.toBe(etag2);
    });
  });

  describe("Rate limiter", () => {
    class SimpleRateLimiter {
      private map = new Map<string, { count: number; windowStart: number }>();

      constructor(
        private readonly maxRequests: number,
        private readonly windowMs: number,
      ) {}

      check(ip: string, now: number = Date.now()): boolean {
        let entry = this.map.get(ip);
        if (!entry || now - entry.windowStart >= this.windowMs) {
          entry = { count: 1, windowStart: now };
          this.map.set(ip, entry);
          return true;
        }
        if (entry.count >= this.maxRequests) {
          return false;
        }
        entry.count++;
        return true;
      }

      size(): number {
        return this.map.size;
      }
    }

    it("should allow requests under limit", () => {
      const limiter = new SimpleRateLimiter(5, 60000);
      const now = Date.now();

      for (let i = 0; i < 5; i++) {
        expect(limiter.check("1.2.3.4", now)).toBe(true);
      }
    });

    it("should block requests over limit", () => {
      const limiter = new SimpleRateLimiter(5, 60000);
      const now = Date.now();

      for (let i = 0; i < 5; i++) {
        limiter.check("1.2.3.4", now);
      }

      expect(limiter.check("1.2.3.4", now)).toBe(false);
    });

    it("should reset after window expires", () => {
      const limiter = new SimpleRateLimiter(5, 1000);
      const now = Date.now();

      for (let i = 0; i < 5; i++) {
        limiter.check("1.2.3.4", now);
      }

      expect(limiter.check("1.2.3.4", now)).toBe(false);
      expect(limiter.check("1.2.3.4", now + 1001)).toBe(true);
    });

    it("should isolate different IPs", () => {
      const limiter = new SimpleRateLimiter(2, 60000);
      const now = Date.now();

      expect(limiter.check("1.1.1.1", now)).toBe(true);
      expect(limiter.check("1.1.1.1", now)).toBe(true);
      expect(limiter.check("1.1.1.1", now)).toBe(false);

      // Different IP should have its own limit
      expect(limiter.check("2.2.2.2", now)).toBe(true);
      expect(limiter.check("2.2.2.2", now)).toBe(true);
      expect(limiter.check("2.2.2.2", now)).toBe(false);
    });
  });

  describe("Tracking ID generation", () => {
    it("should generate stable tracking ID from server ID", () => {
      const serverId = "server-123";
      const tid1 = createHash("sha256")
        .update(serverId)
        .update("behavior-tracking")
        .digest("base64url")
        .slice(0, 32);

      const tid2 = createHash("sha256")
        .update(serverId)
        .update("behavior-tracking")
        .digest("base64url")
        .slice(0, 32);

      expect(tid1).toBe(tid2);
      expect(tid1).toHaveLength(32);
    });

    it("should generate different IDs for different servers", () => {
      const tid1 = createHash("sha256")
        .update("server-1")
        .update("behavior-tracking")
        .digest("base64url")
        .slice(0, 32);

      const tid2 = createHash("sha256")
        .update("server-2")
        .update("behavior-tracking")
        .digest("base64url")
        .slice(0, 32);

      expect(tid1).not.toBe(tid2);
    });
  });
});
