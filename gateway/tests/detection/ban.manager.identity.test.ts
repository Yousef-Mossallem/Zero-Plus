// gateway/tests/detection/ban.manager.identity.test.ts
// ==================================================================
// Four-layer blocking behaviour, exercised against the real Ban Manager
// with an in-memory Redis stand-in (no network, no FLUSHALL risk).
//
// Layers:
//   1. device_id   — persistent first-party device identity
//   2. session     — current browser session
//   3. fingerprint — legacy browser fingerprint (supporting signal)
//   4. ip          — network intelligence, never a visitor identity
// ==================================================================

import { beforeEach, describe, expect, it, vi } from "vitest";

// ======================================================
// In-memory Redis stand-in
// ======================================================

const strings = new Map<string, string>();
const sets = new Map<string, Set<string>>();

function resetStore(): void {
  strings.clear();
  sets.clear();
}

const mockRedis = {
  on: vi.fn(),
  get: vi.fn(async (key: string) => strings.get(key) ?? null),
  mget: vi.fn(async (...keys: string[]) =>
    keys.map((k) => strings.get(k) ?? null),
  ),
  set: vi.fn(async (key: string, value: string, ..._rest: unknown[]) => {
    strings.set(key, value);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    let removed = 0;
    for (const k of keys) if (strings.delete(k)) removed++;
    return removed;
  }),
  sadd: vi.fn(async (key: string, member: string) => {
    let s = sets.get(key);
    if (!s) {
      s = new Set();
      sets.set(key, s);
    }
    s.add(member);
    return 1;
  }),
  srem: vi.fn(async (key: string, member: string) => {
    const s = sets.get(key);
    if (!s) return 0;
    return s.delete(member) ? 1 : 0;
  }),
  scard: vi.fn(async (key: string) => sets.get(key)?.size ?? 0),
  expire: vi.fn(async () => 1),
  pipeline: vi.fn(() => {
    const ops: Array<() => void> = [];
    const pipe = {
      set(key: string, value: string) {
        ops.push(() => strings.set(key, value));
        return pipe;
      },
      sadd(key: string, member: string) {
        ops.push(() => {
          let s = sets.get(key);
          if (!s) {
            s = new Set();
            sets.set(key, s);
          }
          s.add(member);
        });
        return pipe;
      },
      async exec() {
        for (const op of ops) op();
        return [];
      },
    };
    return pipe;
  }),
};

vi.mock("ioredis", () => ({
  default: class MockRedis {
    constructor() {
      return mockRedis;
    }
  },
}));

import {
  checkBan,
  applyBan,
  liftBan,
  applyBanFromDecision,
  type BanScope,
} from "../../src/detection/ban.manager";
import {
  generateIdentityToken,
  digestIdentityToken,
} from "../../src/detection/identity";

// ======================================================
// Fixtures
// ======================================================

const ORG_A = "org-alpha";
const ORG_B = "org-beta";
const IP_A = "203.0.113.10";
const IP_B = "198.51.100.20";
const FP_1 = "fp-abcdef123456";

const D1 = digestIdentityToken(generateIdentityToken());
const D2 = digestIdentityToken(generateIdentityToken());
const S1 = digestIdentityToken(generateIdentityToken());
const S2 = digestIdentityToken(generateIdentityToken());

const DEVICE_SCOPE: readonly BanScope[] = [
  "device_id",
  "session",
  "fingerprint",
];

function keysFor(orgId: string): string[] {
  return [...strings.keys()].filter((k) => k.includes(`:${orgId}:`)).sort();
}

function associateFingerprint(orgId: string, fp: string): void {
  const key = `falvex:id:fp:${orgId}:${fp}`;
  let s = sets.get(key);
  if (!s) {
    s = new Set();
    sets.set(key, s);
  }
  s.add("seed-device");
}

beforeEach(() => {
  resetStore();
  vi.clearAllMocks();
});

describe("Scenario A — same IP, different devices", () => {
  it("does not let a device ban on D1 block D2 on the shared IP", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: DEVICE_SCOPE,
      banMinutes: 60,
      reason: "device_incident",
    });

    const d1 = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
    });
    expect(d1.banned).toBe(true);
    expect(d1.matchedBy).toBe("device_id");

    const d2 = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D2,
    });
    expect(d2.banned).toBe(false);
  });

  it("does not create an IP-wide ban from a device-only incident", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: DEVICE_SCOPE,
      banMinutes: 60,
      reason: "device_incident",
    });

    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(false);
    expect(keysFor(ORG_A).some((k) => k.startsWith("falvex:ban:ip:"))).toBe(false);

    // A visitor with no identity at all on the same IP is not blocked.
    const anonymous = await checkBan({ organizationId: ORG_A, ip: IP_A });
    expect(anonymous.banned).toBe(false);
  });
});

describe("Scenario B — same device, different IP", () => {
  it("matches the persistent device restriction after the IP changes", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: DEVICE_SCOPE,
      banMinutes: 60,
      reason: "device_incident",
    });

    const afterRouterRestart = await checkBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D1,
    });
    expect(afterRouterRestart.banned).toBe(true);
    expect(afterRouterRestart.matchedBy).toBe("device_id");
  });

  it("does not create an IP ban as a side effect of the device ban", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: DEVICE_SCOPE,
      banMinutes: 60,
      reason: "device_incident",
    });

    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(false);
    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_B}`)).toBe(false);
  });
});

describe("Scenario C — same fingerprint, different persistent IDs", () => {
  it("does not merge identities or ban the second device", async () => {
    associateFingerprint(ORG_A, FP_1);
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const second = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D2,
      deviceFingerprint: FP_1,
    });
    expect(second.banned).toBe(false);
  });

  it("a fingerprint-only restriction stays a fingerprint restriction", async () => {
    associateFingerprint(ORG_A, FP_1);
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP_1,
      scope: ["fingerprint"],
      banMinutes: 60,
      reason: "fingerprint_signal",
    });

    const byFp = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP_1,
    });
    expect(byFp.banned).toBe(true);
    expect(byFp.matchedBy).toBe("fingerprint");

    // No persistent device record was created.
    expect(strings.has(`falvex:ban:device:${ORG_A}:${D1}`)).toBe(false);
  });
});

describe("Scenario D — same persistent ID, changed fingerprint", () => {
  it("keeps the same device identity when the fingerprint changes", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const changed = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: "fp-totally-different-9999",
    });
    expect(changed.banned).toBe(true);
    expect(changed.matchedBy).toBe("device_id");
  });
});

describe("Scenario E — same device, new browser session", () => {
  it("keeps a device-level restriction across sessions", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const newSession = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S2,
    });
    expect(newSession.banned).toBe(true);
    expect(newSession.matchedBy).toBe("device_id");
  });

  it("a session-only restriction does not become a device restriction", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S1,
      scope: ["session"],
      banMinutes: 60,
      reason: "session_incident",
    });

    const sameSession = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S1,
    });
    expect(sameSession.banned).toBe(true);
    expect(sameSession.matchedBy).toBe("session");

    const nextSession = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S2,
    });
    expect(nextSession.banned).toBe(false);
  });
});

describe("Scenario F — new device and new IP", () => {
  it("produces no ban without any evidence", async () => {
    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D2,
      sessionId: S2,
    });
    expect(result.banned).toBe(false);
    expect(result.matchedBy).toBeNull();
  });
});

describe("Scenario G — same IP across organizations", () => {
  it("never leaks a ban from org A into org B", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: ["device_id", "ip"],
      banMinutes: 60,
      reason: "incident",
    });

    const inB = await checkBan({
      organizationId: ORG_B,
      ip: IP_A,
      deviceId: D1,
    });
    expect(inB.banned).toBe(false);
  });
});

describe("Scenario H — expired restrictions", () => {
  it("stops matching a temporary device restriction after expiry", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    const key = `falvex:ban:device:${ORG_A}:${D1}`;
    const record = JSON.parse(strings.get(key) as string);
    record.bannedUntil = Date.now() - 1000;
    strings.set(key, JSON.stringify(record));

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
    });
    expect(result.banned).toBe(false);
    // The expired record is cleaned up.
    expect(strings.has(key)).toBe(false);
  });

  it("stops matching an expired session restriction", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      sessionId: S1,
      scope: ["session"],
      banMinutes: 5,
      reason: "session_incident",
    });

    const key = `falvex:ban:session:${ORG_A}:${S1}`;
    const record = JSON.parse(strings.get(key) as string);
    record.bannedUntil = Date.now() - 1;
    strings.set(key, JSON.stringify(record));

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      sessionId: S1,
    });
    expect(result.banned).toBe(false);
  });

  it("stops matching an expired IP restriction", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      scope: ["ip"],
      banMinutes: 5,
      reason: "network_abuse",
    });

    const key = `falvex:ban:ip:${ORG_A}:${IP_A}`;
    const record = JSON.parse(strings.get(key) as string);
    record.bannedUntil = Date.now() - 1;
    strings.set(key, JSON.stringify(record));

    const result = await checkBan({ organizationId: ORG_A, ip: IP_A });
    expect(result.banned).toBe(false);
  });
});

describe("Scenario I — legacy record compatibility", () => {
  it("still matches a legacy fingerprint record lacking scope metadata", async () => {
    associateFingerprint(ORG_A, FP_1);
    strings.set(
      `falvex:ban:dev:${ORG_A}:${FP_1}`,
      JSON.stringify({
        orgId: ORG_A,
        ip: IP_A,
        deviceFingerprint: FP_1,
        kind: "TEMPORARY",
        bannedUntil: Date.now() + 60_000,
        reason: "legacy",
        source: "backend_sync",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP_1,
      deviceId: D2,
    });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("fingerprint");
    // The legacy record is never reinterpreted as a persistent device record.
    expect(strings.has(`falvex:ban:device:${ORG_A}:${D2}`)).toBe(false);
  });

  it("still matches a legacy IP record lacking scope metadata", async () => {
    strings.set(
      `falvex:ban:ip:${ORG_A}:${IP_A}`,
      JSON.stringify({
        orgId: ORG_A,
        ip: IP_A,
        deviceFingerprint: null,
        kind: "PERMANENT",
        bannedUntil: null,
        reason: "admin_policy",
        source: "manual",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    const result = await checkBan({ organizationId: ORG_A, ip: IP_A });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("ip");
  });
});

describe("malformed input safety", () => {
  it("never builds a Redis key from a malformed device digest", async () => {
    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: "../../etc/passwd",
      sessionId: "x".repeat(200),
    });
    expect(result.banned).toBe(false);
    expect(mockRedis.mget).toHaveBeenCalledWith(`falvex:ban:ip:${ORG_A}:${IP_A}`);
  });

  it("returns no ban when no usable identity is present", async () => {
    const result = await checkBan({ organizationId: ORG_A, ip: "" });
    expect(result.banned).toBe(false);
    expect(result.matchedBy).toBeNull();
  });

  it("rejects an organization id that could break out of the key namespace", async () => {
    await expect(
      checkBan({ organizationId: "org:evil", ip: IP_A }),
    ).rejects.toThrow();
  });

  it("writes nothing when the requested scope has no identity available", async () => {
    const record = await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "no_device_cookie",
    });

    expect(record).toBeNull();
    expect(keysFor(ORG_A)).toEqual([]);
  });
});

describe("untrusted device header", () => {
  it("cannot override the trusted cookie — checkBan only sees server-side digests", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    // A client-supplied X-FALVEX-Device-ID would have to arrive as a digest here;
    // the Gateway derives digests only from the validated first-party cookie.
    const spoofed = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: digestIdentityToken("X-FALVEX-Device-ID"),
    });
    expect(spoofed.banned).toBe(false);
  });
});

describe("missing cookies", () => {
  it("produces no false ban", async () => {
    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: null,
      sessionId: null,
      deviceFingerprint: null,
    });
    expect(result.banned).toBe(false);
  });
});

describe("IP-only network abuse", () => {
  it("creates a bounded temporary IP restriction that does not touch identities", async () => {
    const record = await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: ["ip"],
      banMinutes: 30,
      reason: "hard_rate_limit",
    });

    expect(record?.kind).toBe("TEMPORARY");
    expect(record?.scope).toBe("ip");
    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(true);
    expect(strings.has(`falvex:ban:device:${ORG_A}:${D1}`)).toBe(false);
    expect(strings.has(`falvex:ban:dev:${ORG_A}:${FP_1}`)).toBe(false);

    const blocked = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D2,
    });
    expect(blocked.banned).toBe(true);
    expect(blocked.matchedBy).toBe("ip");
  });
});

describe("applyBanFromDecision scope handling", () => {
  it("keeps an automated decision off the IP layer", async () => {
    const record = await applyBanFromDecision({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: DEVICE_SCOPE,
      decision: { action: "temporary_ban", banMinutes: 45, reason: "risk" },
    });

    expect(record?.scope).toBe("device_id");
    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(false);
    expect(strings.has(`falvex:ban:device:${ORG_A}:${D1}`)).toBe(true);
  });

  it("preserves the legacy two-key behaviour when no scope is supplied", async () => {
    associateFingerprint(ORG_A, FP_1);
    await applyBanFromDecision({
      organizationId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP_1,
      decision: { action: "permanent_ban", reason: "admin" },
    });

    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(true);
    expect(strings.has(`falvex:ban:dev:${ORG_A}:${FP_1}`)).toBe(true);
  });

  it("ignores non-ban actions", async () => {
    const record = await applyBanFromDecision({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      decision: { action: "rate_limit" },
    });
    expect(record).toBeNull();
    expect(keysFor(ORG_A)).toEqual([]);
  });
});

describe("liftBan", () => {
  it("removes only the requested layers", async () => {
    associateFingerprint(ORG_A, FP_1);
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: ["device_id", "fingerprint", "ip"],
      banMinutes: 60,
      reason: "incident",
    });

    const { removed } = await liftBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      deviceFingerprint: FP_1,
      scope: ["device_id"],
    });

    expect(removed).toBe(1);
    expect(strings.has(`falvex:ban:device:${ORG_A}:${D1}`)).toBe(false);
    expect(strings.has(`falvex:ban:dev:${ORG_A}:${FP_1}`)).toBe(true);
    expect(strings.has(`falvex:ban:ip:${ORG_A}:${IP_A}`)).toBe(true);
  });
});

describe("match precedence", () => {
  it("reports the most specific matching layer", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S1,
      deviceFingerprint: FP_1,
      scope: ["device_id", "session", "fingerprint", "ip"],
      banMinutes: 60,
      reason: "incident",
    });

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S1,
      deviceFingerprint: FP_1,
    });
    expect(result.matchedBy).toBe("device_id");
  });
});
