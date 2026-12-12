// gateway/tests/integration/rate-limiter-helper.ts
// ==================================================================
// Step 50 — Rate Limiter helper for integration tests
// Mirrors the SimpleRateLimiter from script.route.ts for isolated testing.
// ==================================================================

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

export class SimpleRateLimiter {
  private map = new Map<string, RateLimitEntry>();
  private lastCleanup = Date.now();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly maxEntries = 10_000,
    private readonly cleanupIntervalMs = 60_000,
  ) {}

  check(ip: string, now: number = Date.now()): boolean {
    this.maybeCleanup(now);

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

  private maybeCleanup(now: number): void {
    if (now - this.lastCleanup < this.cleanupIntervalMs) return;
    this.lastCleanup = now;

    const expiredKeys: string[] = [];
    for (const [ip, entry] of this.map.entries()) {
      if (now - entry.windowStart >= this.windowMs) {
        expiredKeys.push(ip);
      }
    }

    for (const ip of expiredKeys) {
      this.map.delete(ip);
    }

    if (this.map.size > this.maxEntries) {
      const toRemove = this.map.size - this.maxEntries;
      let removed = 0;
      for (const ip of this.map.keys()) {
        this.map.delete(ip);
        removed++;
        if (removed >= toRemove) break;
      }
    }
  }

  size(): number {
    return this.map.size;
  }
}
