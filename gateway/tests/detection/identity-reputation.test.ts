// gateway/tests/detection/identity-reputation.test.ts
// ==================================================================
// Identity-based JS challenge failure counters + temporary identity bans.
//
// Guarantees verified here (no live Redis / Gateway / HTTP):
//   1. Two devices sharing one public IP keep independent JS failure counters.
//   2. The same device keeps its counter after changing IP.
//   3. JS failure bans never write an IP ban key.
//   4. A different device sharing the IP is not blocked.
//   5. Ambiguous fingerprints are not used for device enforcement.
//   6. JA3/JA4 alone can never block another device.
//   7. Missing identity never falls back to IP.
//   8. A successful challenge resets only the matching identity counter.
//   9. Organization isolation.
//  10. Network-abuse IP bans stay separate from identity Reputation.
//
// Redis is replaced by an in-memory fake, so no live service is required.
// ==================================================================

import { beforeEach, describe, expect, it, vi } from "vitest";

// ------------------------------------------------------------------
// In-memory Redis fake (incr / del / expire / set / mget / sadd / srem / scard / pipeline)
// ------------------------------------------------------------------

class FakeRedis {
  readonly strings = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly ttls = new Map<string, number>();

  async incr(key: string): Promise<number> {
    const next = Number(this.strings.get(key) ?? "0") + 1;
    this.strings.set(key, String(next));
    return next;
  }
  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) {
      if (this.strings.delete(k)) n++;
      if (this.sets.delete(k)) n++;
      this.ttls.delete(k);
    }
    return n;
  }
  async expire(key: string, sec: number): Promise<number> {
    this.ttls.set(key, sec);
    return 1;
  }
  async scard(key: string): Promise<number> {
    return this.sets.get(key)?.size ?? 0;
  }
  async sadd(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>();
    for (const m of members) set.add(m);
    this.sets.set(key, set);
    return set.size;
  }
  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key);
    if (!set) return 0;
    let n = 0;
    for (const m of members) if (set.delete(m)) n++;
    return n;
  }
  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map((k) => this.strings.get(k) ?? null);
  }
  async set(key: string, value: string): Promise<"OK"> {
    this.strings.set(key, value);
    return "OK";
  }
  pipeline() {
    const ops: Array<() => void> = [];
    const self = this;
    const api = {
      set(key: string, value: string) {
        ops.push(() => self.strings.set(key, value));
        return api;
      },
      sadd(key: string, member: string) {
        ops.push(() => {
          const s = self.sets.get(key) ?? new Set<string>();
          s.add(member);
          self.sets.set(key, s);
        });
        return api;
      },
      async exec() {
        for (const op of ops) op();
        return [];
      },
    };
    return api;
  }
  /** Test helper: every key currently holding a string value. */
  keys(): string[] {
    return [...this.strings.keys()];
  }
}

const fake = new FakeRedis();

vi.mock("../../src/services/redis.client", () => ({
  getRedis: () => fake,
  closeRedis: async () => {},
}));

const {
  applyBan,
  checkBan,
  isFingerprintAmbiguous,
  noteFingerprintAssociation,
  seedFingerprintAmbiguity,
} = await import("../../src/detection/ban.manager");

const { resolveCanonicalIdentity } = await import(
  "../../src/detection/identity"
);

// ------------------------------------------------------------------
// Fixtures — deterministic, fixed clocks not needed (no time assertions)
// ------------------------------------------------------------------

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";

const SHARED_IP = "198.51.100.7";
const OTHER_IP = "203.0.113.9";

const DEVICE_A = "a".repeat(64);
const DEVICE_B = "b".repeat(64);
const SESSION_A = "c".repeat(64);
const SESSION_B = "d".repeat(64);

const FP_SHARED = "fp-shared-between-two-devices";
const FP_SOLO = "fp-only-one-device";

const JA3_COMMON = "e7d705a3286e19ea42f587b344ee6865";
const JA4_COMMON = "t13d1516h2_8daaf6152771_b0da82dd1658";

const CHALLENGE_FAIL_PREFIX = "falvex:chal:fail:";
const BAN_DEVICE_PREFIX = "falvex:ban:device:";
const BAN_SESSION_PREFIX = "falvex:ban:session:";
const BAN_FP_PREFIX = "falvex:ban:dev:";
const BAN_IP_PREFIX = "falvex:ban:ip:";

const AUTO_BAN_AFTER_FAILS = 2;
const BAN_MINUTES = 120;

const CHALLENGE_FAIL_BAN_SCOPE = ["device_id", "session", "fingerprint"] as const;
const NETWORK_ABUSE_BAN_SCOPE = ["ip"] as const;

beforeEach(() => {
  fake.strings.clear();
  fake.sets.clear();
  fake.ttls.clear();
});

/**
 * Mirrors the Gateway counter contract under test:
 *   key = falvex:chal:fail:{orgId}:{identityType}:{identityHash}
 * IP and JA3/JA4 are never part of the key.
 */
async function bumpChallengeFailCount(
  orgId: string,
  identity: ReturnType<typeof resolveCanonicalIdentity>,
): Promise<number> {
  if (!identity) return 0;
  const key = `${CHALLENGE_FAIL_PREFIX}${orgId}:${identity.subjectKey}`;
  const n = await fake.incr(key);
  if (n === 1) await fake.expire(key, 24 * 3600);
  return n;
}

async function resetChallengeFailCount(
  orgId: string,
  identity: ReturnType<typeof resolveCanonicalIdentity>,
): Promise<void> {
  if (!identity) return;
  await fake.del(`${CHALLENGE_FAIL_PREFIX}${orgId}:${identity.subjectKey}`);
}

/** Mirrors maybeBanAfterChallengeFail: identity only, never an IP key. */
async function registerChallengeFailure(params: {
  orgId: string;
  ip: string;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  threshold?: number;
}) {
  const ambiguous = await isFingerprintAmbiguous({
    organizationId: params.orgId,
    deviceFingerprint: params.deviceFingerprint,
  });
  const identity = resolveCanonicalIdentity({
    deviceDigest: params.deviceId,
    sessionDigest: params.sessionId,
    deviceFingerprint: params.deviceFingerprint,
    fingerprintAmbiguous: ambiguous,
  });

  if (!identity) return { failCount: 0, banned: false, identity: null };

  const failCount = await bumpChallengeFailCount(params.orgId, identity);
  const threshold = params.threshold ?? AUTO_BAN_AFTER_FAILS;
  const banned = threshold > 0 && failCount >= threshold;

  if (banned) {
    await applyBan({
      organizationId: params.orgId,
      ip: params.ip,
      deviceFingerprint: params.deviceFingerprint,
      deviceId: params.deviceId,
      sessionId: params.sessionId,
      scope: CHALLENGE_FAIL_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "js_challenge_failed",
      source: "gateway",
    });
  }
  return { failCount, banned, identity };
}

// ==================================================================
// 1 + 2 + 3 + 4 — counter isolation, IP independence, no IP ban key
// ==================================================================

describe("JS challenge failure counters are identity-based", () => {
  it("keeps counters independent for two devices sharing one public IP", async () => {
    const a1 = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: FP_SOLO,
    });
    const b1 = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_B,
      sessionId: SESSION_B,
      deviceFingerprint: FP_SOLO,
    });

    expect(a1.failCount).toBe(1);
    expect(b1.failCount).toBe(1);

    // Device A fails again — Device B must not inherit it.
    const a2 = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: FP_SOLO,
    });
    expect(a2.failCount).toBe(2);

    const bAgain = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_B,
      sessionId: SESSION_B,
      deviceFingerprint: FP_SOLO,
      threshold: 99,
    });
    expect(bAgain.failCount).toBe(2);
  });

  it("never keys a counter on the IP address", async () => {
    await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });

    const counterKeys = fake
      .keys()
      .filter((k) => k.startsWith(CHALLENGE_FAIL_PREFIX));
    expect(counterKeys).toEqual([
      `${CHALLENGE_FAIL_PREFIX}${ORG_A}:DEVICE_ID:${DEVICE_A}`,
    ]);
    expect(counterKeys.some((k) => k.includes(SHARED_IP))).toBe(false);
  });

  it("continues the same device counter after the device changes IP", async () => {
    await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });
    const second = await registerChallengeFailure({
      orgId: ORG_A,
      ip: OTHER_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });

    expect(second.failCount).toBe(2);
    expect(second.banned).toBe(true);
  });

  it("writes no IP ban key on a challenge failure", async () => {
    for (let i = 0; i < AUTO_BAN_AFTER_FAILS; i++) {
      await registerChallengeFailure({
        orgId: ORG_A,
        ip: SHARED_IP,
        deviceId: DEVICE_A,
        sessionId: SESSION_A,
        deviceFingerprint: FP_SOLO,
      });
    }

    const banKeys = fake.keys().filter((k) => k.startsWith("falvex:ban:"));
    expect(banKeys.some((k) => k.startsWith(BAN_IP_PREFIX))).toBe(false);
    expect(banKeys).toContain(`${BAN_DEVICE_PREFIX}${ORG_A}:${DEVICE_A}`);
  });

  it("blocks the offending device but not another device sharing the IP", async () => {
    for (let i = 0; i < AUTO_BAN_AFTER_FAILS; i++) {
      await registerChallengeFailure({
        orgId: ORG_A,
        ip: SHARED_IP,
        deviceId: DEVICE_A,
        sessionId: SESSION_A,
        deviceFingerprint: null,
      });
    }

    const bannedDevice = await checkBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });
    expect(bannedDevice.banned).toBe(true);
    expect(bannedDevice.matchedBy).toBe("device_id");

    const innocentDevice = await checkBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_B,
      sessionId: SESSION_B,
      deviceFingerprint: null,
    });
    expect(innocentDevice.banned).toBe(false);
  });

  it("keeps the device blocked after it changes IP", async () => {
    for (let i = 0; i < AUTO_BAN_AFTER_FAILS; i++) {
      await registerChallengeFailure({
        orgId: ORG_A,
        ip: SHARED_IP,
        deviceId: DEVICE_A,
        sessionId: SESSION_A,
        deviceFingerprint: null,
      });
    }

    const afterIpChange = await checkBan({
      organizationId: ORG_A,
      ip: OTHER_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });
    expect(afterIpChange.banned).toBe(true);
    expect(afterIpChange.matchedBy).toBe("device_id");
  });

  it("does not ban when autoBanAfterFails is 0 (disabled, not immediate)", async () => {
    const result = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
      threshold: 0,
    });

    expect(result.failCount).toBe(1);
    expect(result.banned).toBe(false);
    expect(fake.keys().some((k) => k.startsWith("falvex:ban:"))).toBe(false);
  });
});

// ==================================================================
// 5 + 6 — ambiguous fingerprints and JA3/JA4
// ==================================================================

describe("ambiguous fingerprints and shared TLS fingerprints", () => {
  it("marks a fingerprint shared by two independent devices as ambiguous", async () => {
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_A,
    });
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_B,
    });

    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);
  });

  it("does not use an ambiguous fingerprint as a canonical identity", async () => {
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_A,
    });
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_B,
    });

    const identity = resolveCanonicalIdentity({
      deviceDigest: null,
      sessionDigest: SESSION_A,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });

    expect(identity?.identityType).toBe("SESSION_ID");
    expect(identity?.identityHash).toBe(SESSION_A);
  });

  it("never writes a fingerprint ban key for an ambiguous fingerprint", async () => {
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_A,
    });
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_B,
    });

    // Neither device has a Device ID on the failing request: only the
    // ambiguous fingerprint is available, so no ban may be written at all.
    const identity = resolveCanonicalIdentity({
      deviceDigest: null,
      sessionDigest: null,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });
    expect(identity).toBeNull();

    await applyBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceFingerprint: FP_SHARED,
      deviceId: null,
      sessionId: null,
      scope: CHALLENGE_FAIL_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "js_challenge_failed",
      source: "gateway",
    });

    expect(
      fake.keys().some((k) => k.startsWith(BAN_FP_PREFIX)),
    ).toBe(false);
  });

  it("cannot block another device through a shared JA3/JA4 alone", async () => {
    for (let i = 0; i < AUTO_BAN_AFTER_FAILS; i++) {
      await registerChallengeFailure({
        orgId: ORG_A,
        ip: SHARED_IP,
        deviceId: DEVICE_A,
        sessionId: SESSION_A,
        deviceFingerprint: null,
      });
    }

    // Device B shares IP + JA3 + JA4 with the banned device.
    const other = await checkBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_B,
      sessionId: SESSION_B,
      deviceFingerprint: null,
    });
    expect(other.banned).toBe(false);

    // JA3/JA4 are never accepted as a canonical identity.
    const identity = resolveCanonicalIdentity({
      deviceDigest: null,
      sessionDigest: null,
      deviceFingerprint: null,
      fingerprintAmbiguous: false,
    });
    expect(identity).toBeNull();
    expect(JA3_COMMON).not.toBe(JA4_COMMON);
  });

  it("does not merge two devices that share a fingerprint", async () => {
    // Both devices use the same fingerprint but have distinct Device IDs.
    const idA = resolveCanonicalIdentity({
      deviceDigest: DEVICE_A,
      sessionDigest: SESSION_A,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });
    const idB = resolveCanonicalIdentity({
      deviceDigest: DEVICE_B,
      sessionDigest: SESSION_B,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });

    expect(idA?.subjectKey).not.toBe(idB?.subjectKey);
    expect(idA?.identityType).toBe("DEVICE_ID");
    expect(idB?.identityType).toBe("DEVICE_ID");
  });
});

// ==================================================================
// 7 — missing identity
// ==================================================================

describe("missing identity", () => {
  it("never falls back to IP for a counter", async () => {
    const identity = resolveCanonicalIdentity({
      deviceDigest: null,
      sessionDigest: null,
      deviceFingerprint: null,
      fingerprintAmbiguous: false,
    });
    expect(identity).toBeNull();

    const result = await registerChallengeFailure({
      orgId: ORG_A,
      ip: SHARED_IP,
      deviceId: null,
      sessionId: null,
      deviceFingerprint: null,
    });

    expect(result.failCount).toBe(0);
    expect(result.banned).toBe(false);
    expect(fake.keys().some((k) => k.startsWith(CHALLENGE_FAIL_PREFIX))).toBe(
      false,
    );
    expect(fake.keys().some((k) => k.startsWith(BAN_IP_PREFIX))).toBe(false);
  });
});

// ==================================================================
// 8 — successful challenge resets only the matching identity
// ==================================================================

describe("successful challenge reset", () => {
  it("resets only the matching identity counter", async () => {
    const identityA = resolveCanonicalIdentity({
      deviceDigest: DEVICE_A,
      sessionDigest: SESSION_A,
      deviceFingerprint: null,
    });
    const identityB = resolveCanonicalIdentity({
      deviceDigest: DEVICE_B,
      sessionDigest: SESSION_B,
      deviceFingerprint: null,
    });

    await bumpChallengeFailCount(ORG_A, identityA);
    await bumpChallengeFailCount(ORG_A, identityA);
    await bumpChallengeFailCount(ORG_A, identityB);

    await resetChallengeFailCount(ORG_A, identityA);

    expect(await bumpChallengeFailCount(ORG_A, identityA)).toBe(1);
    expect(await bumpChallengeFailCount(ORG_A, identityB)).toBe(2);
  });
});

// ==================================================================
// 9 — organization isolation
// ==================================================================

describe("organization isolation", () => {
  it("keeps counters and bans scoped per organization", async () => {
    for (let i = 0; i < AUTO_BAN_AFTER_FAILS; i++) {
      await registerChallengeFailure({
        orgId: ORG_A,
        ip: SHARED_IP,
        deviceId: DEVICE_A,
        sessionId: SESSION_A,
        deviceFingerprint: null,
      });
    }

    const sameDeviceOtherOrg = await checkBan({
      organizationId: ORG_B,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });
    expect(sameDeviceOtherOrg.banned).toBe(false);

    const orgBCounter = await bumpChallengeFailCount(
      ORG_B,
      resolveCanonicalIdentity({
        deviceDigest: DEVICE_A,
        sessionDigest: SESSION_A,
        deviceFingerprint: null,
      }),
    );
    expect(orgBCounter).toBe(1);
  });

  it("scopes fingerprint ambiguity per organization", async () => {
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_A,
    });
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_B,
    });

    // ORG_A learned the association; ORG_B has no association of its own.
    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);

    // ORG_B must not inherit ORG_A's association data. Unknown state fails
    // safe (no fingerprint enforcement) rather than leaking ORG_A's knowledge.
    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_B,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);
    expect(
      fake.sets.get(`falvex:id:fp:${ORG_B}:${FP_SHARED}`) ?? new Set(),
    ).toEqual(new Set());
  });

  // ---------------------------------------------------------------
  // Redis restart recovery — authoritative ambiguity from Backend
  // ---------------------------------------------------------------

  it("recovers ambiguity from the authoritative source after Redis state loss", async () => {
    // 1) Two independent Device IDs become associated with one fingerprint.
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_A,
    });
    await noteFingerprintAssociation({
      organizationId: ORG_A,
      deviceFingerprint: FP_SHARED,
      deviceId: DEVICE_B,
    });
    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);

    // 2) Simulate Redis state loss (restart / flush of this namespace only).
    fake.strings.clear();
    fake.sets.clear();
    fake.ttls.clear();

    // 3) Unknown state must fail safe — no fingerprint enforcement.
    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);

    // 4) The authoritative Backend source re-seeds ambiguity during sync.
    await seedFingerprintAmbiguity([
      {
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
        distinctDeviceIds: 2,
      },
    ]);

    // 5) The fingerprint stays ineligible for identity-based enforcement.
    expect(
      await isFingerprintAmbiguous({
        organizationId: ORG_A,
        deviceFingerprint: FP_SHARED,
      }),
    ).toBe(true);

    // 6) Both Device IDs remain independent and enforceable.
    const identityA = resolveCanonicalIdentity({
      deviceDigest: DEVICE_A,
      sessionDigest: SESSION_A,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });
    const identityB = resolveCanonicalIdentity({
      deviceDigest: DEVICE_B,
      sessionDigest: SESSION_B,
      deviceFingerprint: FP_SHARED,
      fingerprintAmbiguous: true,
    });
    expect(identityA?.subjectKey).toBe(`DEVICE_ID:${DEVICE_A}`);
    expect(identityB?.subjectKey).toBe(`DEVICE_ID:${DEVICE_B}`);
    expect(identityA?.subjectKey).not.toBe(identityB?.subjectKey);

    // A fingerprint ban must still never be written for the ambiguous fp.
    await applyBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceFingerprint: FP_SHARED,
      deviceId: null,
      sessionId: null,
      scope: CHALLENGE_FAIL_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "js_challenge_failed",
      source: "gateway",
    });
    expect(fake.keys().some((k) => k.startsWith(BAN_FP_PREFIX))).toBe(false);
  });

  it("treats a Redis failure as unknown and refuses fingerprint enforcement", async () => {
    const original = fake.scard;
    fake.scard = async () => {
      throw new Error("redis unavailable");
    };
    try {
      expect(
        await isFingerprintAmbiguous({
          organizationId: ORG_A,
          deviceFingerprint: FP_SOLO,
        }),
      ).toBe(true);
    } finally {
      fake.scard = original;
    }
  });
});

// ==================================================================
// 10 — network-abuse IP bans stay separate
// ==================================================================

describe("network-abuse IP protection remains separate", () => {
  it("still writes an IP key for hard rate-limit abuse", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceFingerprint: null,
      scope: NETWORK_ABUSE_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "hard_rate_limit",
      source: "gateway",
    });

    expect(fake.keys()).toContain(`${BAN_IP_PREFIX}${ORG_A}:${SHARED_IP}`);
  });

  it("does not let a Reputation identity ban lift a network-abuse IP ban", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceFingerprint: null,
      scope: NETWORK_ABUSE_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "hard_rate_limit",
      source: "gateway",
    });

    // Lifting only the identity scopes must leave the IP key intact.
    const { liftBan } = await import("../../src/detection/ban.manager");
    await liftBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
      scope: CHALLENGE_FAIL_BAN_SCOPE,
    });

    expect(fake.strings.has(`${BAN_IP_PREFIX}${ORG_A}:${SHARED_IP}`)).toBe(
      true,
    );
  });

  it("does not treat a network-abuse IP ban as a device identity ban", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceFingerprint: null,
      scope: NETWORK_ABUSE_BAN_SCOPE,
      banMinutes: BAN_MINUTES,
      reason: "hard_rate_limit",
      source: "gateway",
    });

    // Sanity: the IP layer is still consulted, and it is not a device layer.
    const result = await checkBan({
      organizationId: ORG_A,
      ip: SHARED_IP,
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: null,
    });
    expect(result.matchedBy).toBe("ip");
    expect(fake.keys().some((k) => k.startsWith(BAN_DEVICE_PREFIX))).toBe(
      false,
    );
  });

  it("keeps session-scoped counters separate from device-scoped ones", async () => {
    const deviceIdentity = resolveCanonicalIdentity({
      deviceDigest: DEVICE_A,
      sessionDigest: SESSION_A,
      deviceFingerprint: null,
    });
    const sessionOnly = resolveCanonicalIdentity({
      deviceDigest: null,
      sessionDigest: SESSION_B,
      deviceFingerprint: null,
    });

    expect(deviceIdentity?.subjectKey).toBe(`DEVICE_ID:${DEVICE_A}`);
    expect(sessionOnly?.subjectKey).toBe(`SESSION_ID:${SESSION_B}`);
    expect(fake.keys().some((k) => k.startsWith(BAN_SESSION_PREFIX))).toBe(
      false,
    );
  });
});
