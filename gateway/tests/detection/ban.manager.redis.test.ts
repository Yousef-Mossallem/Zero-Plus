/**
 * Real Redis integration tests for the four-layer ban key families.
 *
 * Runs against the ACTUAL Redis instance configured in .env.
 *
 * SAFETY:
 *   - Uses a unique, timestamped organization id.
 *   - Deletes ONLY keys created by this test (by exact key list).
 *   - Never runs FLUSHALL / FLUSHDB and never touches production keys.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getRedis, closeRedis } from "../../src/services/redis.client";
import {
  checkBan,
  applyBan,
  liftBan,
  type BanRecord,
} from "../../src/detection/ban.manager";
import {
  generateIdentityToken,
  digestIdentityToken,
} from "../../src/detection/identity";

const RUN = Date.now();
const ORG_A = `falvextest-a-${RUN}`;
const ORG_B = `falvextest-b-${RUN}`;

const IP_A = "198.51.100.7";
const IP_B = "203.0.113.9";
const FP = `falvextest-fp-${RUN}`;

const D1_TOKEN = generateIdentityToken();
const D1 = digestIdentityToken(D1_TOKEN);
const D2 = digestIdentityToken(generateIdentityToken());
const S1_TOKEN = generateIdentityToken();
const S1 = digestIdentityToken(S1_TOKEN);

const createdKeys = new Set<string>();

function track(...keys: string[]): void {
  for (const k of keys) createdKeys.add(k);
}

const deviceKey = (org: string, d: string) => `falvex:ban:device:${org}:${d}`;
const sessionKey = (org: string, s: string) => `falvex:ban:session:${org}:${s}`;
const ipKey = (org: string, ip: string) => `falvex:ban:ip:${org}:${ip}`;
const fpKey = (org: string, fp: string) => `falvex:ban:dev:${org}:${fp}`;
const indexKey = (org: string) => `falvex:ban:index:${org}`;

beforeAll(async () => {
  await getRedis().ping();
  track(
    deviceKey(ORG_A, D1),
    deviceKey(ORG_A, D2),
    deviceKey(ORG_B, D1),
    sessionKey(ORG_A, S1),
    ipKey(ORG_A, IP_A),
    ipKey(ORG_A, IP_B),
    ipKey(ORG_B, IP_A),
    fpKey(ORG_A, FP),
    indexKey(ORG_A),
    indexKey(ORG_B),
  );
});

afterAll(async () => {
  const r = getRedis();
  const keys = [...createdKeys];
  if (keys.length > 0) await r.del(...keys);
  await closeRedis();
});

describe("real Redis — device restriction", () => {
  it("creates a device restriction and looks it up", async () => {
    const record = await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      scope: ["device_id"],
      banMinutes: 60,
      reason: "device_incident",
    });

    expect(record?.scope).toBe("device_id");

    const raw = await getRedis().get(deviceKey(ORG_A, D1));
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw as string) as BanRecord;
    expect(parsed.kind).toBe("TEMPORARY");
    expect(parsed.scope).toBe("device_id");
    expect(parsed.deviceDigest).toBe(D1);
    // The raw cookie token is never stored.
    expect(raw).not.toContain(D1_TOKEN);

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
    });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("device_id");
    expect(result.minutesLeft).toBeGreaterThan(0);
  });

  it("stores no raw device token in Redis", async () => {
    const raw = (await getRedis().get(deviceKey(ORG_A, D1))) as string;
    expect(raw).toContain(D1);
    expect(raw).not.toContain(D1_TOKEN);
  });

  it("keeps a device ban across an IP change", async () => {
    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D1,
    });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("device_id");
  });

  it("does not block a different device on the same IP", async () => {
    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D2,
    });
    expect(result.banned).toBe(false);
  });

  it("does not create an IP key from a device-only incident", async () => {
    expect(await getRedis().exists(ipKey(ORG_A, IP_A))).toBe(0);
  });

  it("isolates the same device digest across organizations", async () => {
    const result = await checkBan({
      organizationId: ORG_B,
      ip: IP_A,
      deviceId: D1,
    });
    expect(result.banned).toBe(false);
  });
});

describe("real Redis — session restriction", () => {
  it("creates and looks up a session restriction without touching the device key", async () => {
    await applyBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D1,
      sessionId: S1,
      scope: ["session"],
      banMinutes: 30,
      reason: "session_incident",
    });

    const same = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceId: D2,
      sessionId: S1,
    });
    expect(same.banned).toBe(true);
    expect(same.matchedBy).toBe("session");

    const raw = await getRedis().get(sessionKey(ORG_A, S1));
    const parsed = JSON.parse(raw as string) as BanRecord;
    expect(parsed.scope).toBe("session");
    expect(parsed.sessionDigest).toBe(S1);
  });
});

describe("real Redis — independent IP restriction", () => {
  it("creates a bounded temporary IP restriction", async () => {
    const record = await applyBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D2,
      deviceFingerprint: FP,
      scope: ["ip"],
      banMinutes: 30,
      reason: "network_abuse",
    });

    expect(record?.scope).toBe("ip");

    const ttl = await getRedis().ttl(ipKey(ORG_A, IP_B));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1800);

    const blocked = await checkBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D1,
    });
    expect(blocked.banned).toBe(true);
    expect(blocked.matchedBy).toBe("device_id");

    const anonymous = await checkBan({ organizationId: ORG_A, ip: IP_B });
    expect(anonymous.banned).toBe(true);
    expect(anonymous.matchedBy).toBe("ip");
  });

  it("keeps the IP restriction scoped to its organization", async () => {
    const result = await checkBan({ organizationId: ORG_B, ip: IP_B });
    expect(result.banned).toBe(false);
  });
});

describe("real Redis — legacy key compatibility", () => {
  it("reads a legacy fingerprint record written without scope metadata", async () => {
    const legacy = {
      orgId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP,
      kind: "TEMPORARY",
      bannedUntil: Date.now() + 60_000,
      reason: "legacy",
      source: "backend_sync",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await getRedis().set(fpKey(ORG_A, FP), JSON.stringify(legacy), "EX", 120);

    const result = await checkBan({
      organizationId: ORG_A,
      ip: IP_A,
      deviceFingerprint: FP,
      deviceId: D2,
    });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("fingerprint");
    // Not reinterpreted as a persistent device record.
    expect(await getRedis().exists(deviceKey(ORG_A, D2))).toBe(0);
  });

  it("reads a legacy IP record written without scope metadata", async () => {
    const legacy = {
      orgId: ORG_A,
      ip: IP_A,
      deviceFingerprint: null,
      kind: "PERMANENT",
      bannedUntil: null,
      reason: "admin_policy",
      source: "manual",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await getRedis().set(ipKey(ORG_A, IP_A), JSON.stringify(legacy));

    const result = await checkBan({ organizationId: ORG_A, ip: IP_A });
    expect(result.banned).toBe(true);
    expect(result.matchedBy).toBe("ip");
  });
});

describe("real Redis — TTL expiration", () => {
  it("stops matching after the TTL elapses", async () => {
    const shortOrg = `falvextest-ttl-${RUN}`;
    const digest = digestIdentityToken(generateIdentityToken());
    const key = deviceKey(shortOrg, digest);
    createdKeys.add(key);
    createdKeys.add(indexKey(shortOrg));

    await applyBan({
      organizationId: shortOrg,
      ip: IP_A,
      deviceId: digest,
      scope: ["device_id"],
      banMinutes: 1,
      reason: "ttl_check",
    });

    // Force expiry without waiting a full minute.
    await getRedis().expire(key, 1);

    const before = await checkBan({
      organizationId: shortOrg,
      ip: IP_A,
      deviceId: digest,
    });
    expect(before.banned).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1300));

    const after = await checkBan({
      organizationId: shortOrg,
      ip: IP_A,
      deviceId: digest,
    });
    expect(after.banned).toBe(false);
  }, 15_000);
});

describe("real Redis — lifting", () => {
  it("removes only the requested layers", async () => {
    const { removed } = await liftBan({
      organizationId: ORG_A,
      ip: IP_B,
      deviceId: D1,
      deviceFingerprint: FP,
      scope: ["device_id"],
    });

    expect(removed).toBe(1);
    expect(await getRedis().exists(deviceKey(ORG_A, D1))).toBe(0);
    expect(await getRedis().exists(fpKey(ORG_A, FP))).toBe(1);
  });
});
