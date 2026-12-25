// backend/tests/unit/reputation-identity.test.ts
// ==================================================================
// Identity-based Reputation subjects and bans (no DB, no Redis, no network).
//
// Verifies resulting persisted state — not mocked arguments:
//   1. Device ID resolves to its persistent Reputation subject.
//   2. Unambiguous fingerprint fallback works.
//   3. Session-only identity stays session-scoped.
//   4. Same device retains Reputation across IP changes.
//   5. Two devices sharing an IP keep independent Reputation.
//   6. A new device using an old IP inherits nothing.
//   7. Shared JA3/JA4 never merges subjects.
//   8. Ambiguous identity cannot independently trigger permanent enforcement.
//   9. IP-only evidence does not modify device Reputation.
//  10. One event carrying multiple aliases is scored once.
//  11. Legacy IP-only records cannot trigger device bans.
//  12. Manual ban/unban targets only the selected identity.
//  13. Organization isolation.
//  14. Temporary and permanent ban states remain correct.
// ==================================================================

import assert from "node:assert/strict";
import test from "node:test";

import { ReputationService } from "../../src/modules/reputation/reputation.service.js";

// ==================================================================
// In-memory Prisma fake
// ==================================================================

type Row = Record<string, any>;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);

function matchValue(value: unknown, cond: unknown): boolean {
  if (!isPlainObject(cond)) return value === cond;

  if ("in" in cond) {
    const list = (cond as any).in as unknown[];
    return list.some((item) => value === item);
  }
  if ("not" in cond) {
    const target = (cond as any).not;
    if (target === null) return value !== null && value !== undefined;
    return !matchValue(value, target);
  }
  if ("gt" in cond) return value instanceof Date && value > new Date((cond as any).gt);
  if ("gte" in cond) return value instanceof Date && value >= new Date((cond as any).gte);
  if ("lte" in cond) return value instanceof Date && value <= new Date((cond as any).lte);
  if ("lt" in cond) return value instanceof Date && value < new Date((cond as any).lt);
  return value === cond;
}

function matchWhere(row: Row, where: Record<string, any> | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === "OR") {
      const branches = cond as Array<Record<string, any>>;
      if (!branches.some((b) => matchWhere(row, b))) return false;
      continue;
    }
    if (key === "AND") {
      const branches = cond as Array<Record<string, any>>;
      if (!branches.every((b) => matchWhere(row, b))) return false;
      continue;
    }
    // Nested relation filter (e.g. organization: { isActive: true })
    if (key === "organization") {
      if (!matchWhere({ isActive: true }, cond)) return false;
      continue;
    }
    if (!matchValue(row[key], cond)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  if (!orderBy) return rows;
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of clauses) {
      const [field, dir] = Object.entries(clause as Record<string, string>)[0] as [
        string,
        string,
      ];
      const av = a[field];
      const bv = b[field];
      if (av === bv) continue;
      const less = av < bv;
      return dir === "desc" ? (less ? 1 : -1) : less ? -1 : 1;
    }
    return 0;
  });
}

let idSeq = 0;

class FakeModel {
  constructor(
    private readonly store: Row[],
    private readonly defaults: () => Row = () => ({}),
  ) {}

  async findFirst(args: any = {}): Promise<Row | null> {
    const rows = sortRows(
      this.store.filter((r) => matchWhere(r, args.where)),
      args.orderBy,
    );
    return rows[0] ?? null;
  }
  async findMany(args: any = {}): Promise<Row[]> {
    let rows = sortRows(
      this.store.filter((r) => matchWhere(r, args.where)),
      args.orderBy,
    );
    if (args.distinct) {
      const fields = args.distinct as string[];
      const seen = new Set<string>();
      rows = rows.filter((r) => {
        const key = fields.map((f) => String(r[f])).join("\u0000");
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
    if (args.cursor) {
      const idx = rows.findIndex((r) => r.id === args.cursor.id);
      rows = idx >= 0 ? rows.slice(idx + (args.skip ?? 0)) : rows;
    }
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows;
  }
  async count(args: any = {}): Promise<number> {
    return this.store.filter((r) => matchWhere(r, args.where)).length;
  }
  async update(args: any): Promise<Row> {
    const row = this.store.find((r) => r.id === args.where.id);
    if (!row) throw new Error("not found");
    Object.assign(row, args.data);
    row.updatedAt = new Date();
    return row;
  }
  async updateMany(args: any): Promise<{ count: number }> {
    const rows = this.store.filter((r) => matchWhere(r, args.where));
    for (const row of rows) Object.assign(row, args.data);
    return { count: rows.length };
  }
  async create(args: any): Promise<Row> {
    const row: Row = {
      id: `row-${++idSeq}`,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...this.defaults(),
      ...args.data,
    };
    this.store.push(row);
    return row;
  }
}

function createFakePrisma() {
  const entries: Row[] = [];
  const notifications: Row[] = [];
  const challengeLogs: Row[] = [];

  const prisma: any = {
    reputationEntry: new FakeModel(entries, () => ({
      ipAddress: "",
      score: 1,
      failedChecksCount: 0,
      successfulChecks: 0,
      totalRequests: 0,
      banStatus: "NONE",
      bannedUntil: null,
      bannedAt: null,
      banReason: null,
      isManualBan: false,
      isAllowlisted: false,
      isKnownBotnet: false,
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    })),
    notification: new FakeModel(notifications),
    challengeLog: new FakeModel(challengeLogs),
    organization: {
      findUnique: async () => ({ isActive: true }),
    },
    policy: {
      findUnique: async () => ({
        autoBanAfterFails: 3,
        temporaryBanMinutes: 120,
        permanentBanScore: 9,
        banOnMaxRequests: false,
      }),
    },
    server: { findFirst: async () => ({ id: "server-1" }) },
    async $transaction(fn: (tx: any) => Promise<any>) {
      return fn(prisma);
    },
  };

  return { prisma, entries, notifications };
}

function createService() {
  const { prisma, entries, notifications } = createFakePrisma();
  const fastify: any = {
    prisma,
    log: { warn() {}, error() {}, info() {}, debug() {} },
    broadcastToOrg() {},
  };
  return { service: new ReputationService(fastify), entries, notifications };
}

// ==================================================================
// Fixtures
//
// The service keeps a process-wide signal-dedupe cache keyed by
// `${organizationId}:${subjectKey}:${signalType}`. Every test therefore
// allocates its own organization id and identity digests so that one test
// can never dedupe (and silently skip) another test's evidence.
// ==================================================================

const SHARED_IP = "198.51.100.7";
const OTHER_IP = "203.0.113.9";
const JA3_COMMON = "e7d705a3286e19ea42f587b344ee6865";
const JA4_COMMON = "t13d1516h2_8daaf6152771_b0da82dd1658";

let scopeSeq = 0;
/** Organization of the scope most recently allocated by `newScope()`. */
let currentOrg = "";

function newScope() {
  const n = ++scopeSeq;
  const pad = String(n).padStart(4, "0");
  currentOrg = `11111111-1111-4111-8111-11111111${pad}`;
  return {
    org: currentOrg,
    orgB: `22222222-2222-4222-8222-22222222${pad}`,
    deviceA: `a${pad}`.padEnd(64, "a"),
    deviceB: `b${pad}`.padEnd(64, "b"),
    sessionA: `c${pad}`.padEnd(64, "c"),
    sessionB: `d${pad}`.padEnd(64, "d"),
    fpSolo: `fp-solo-${pad}`,
    fpShared: `fp-shared-${pad}`,
  };
}

const applyInput = (over: Record<string, unknown> = {}) => ({
  organizationId: currentOrg,
  requestCount: 1,
  signals: [],
  ...over,
});

// ==================================================================
// 1 + 4 + 5 + 6 — device identity, IP independence
// ==================================================================

test("device id resolves to its persistent reputation subject", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  const first = await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  assert.equal(first.applied, true);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.identityType, "DEVICE_ID");
  assert.equal(entries[0]?.identityHash, DEVICE_A);
  assert.equal(entries[0]?.subjectKey, `DEVICE_ID:${DEVICE_A}`);

  const lookup = await service.lookup({ organizationId: ORG_A, deviceId: DEVICE_A });
  assert.equal(lookup.found, true);
  assert.equal(lookup.matchedBy, "DEVICE_ID");
  assert.equal(lookup.subject?.subjectKey, `DEVICE_ID:${DEVICE_A}`);
});

test("same device retains reputation across IP changes", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  const scoreAfterFirst = entries[0]?.score;

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: OTHER_IP,
      signals: [{ type: "PATH_SCANNING", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  // Still exactly one subject for that device — no IP-keyed row was created.
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.identityType, "DEVICE_ID");
  assert.equal(entries[0]?.identityHash, DEVICE_A);
  assert.ok((entries[0]?.score ?? 0) >= (scoreAfterFirst ?? 0));
});

test("two devices sharing one IP keep independent reputation", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [
        { type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 },
        { type: "PATH_SCANNING", severity: "HIGH", confidence: 1, count: 1 },
      ],
    }),
  );

  const deviceB = await service.apply(
    applyInput({
      deviceId: DEVICE_B,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "LOW", confidence: 1, count: 1 }],
    }),
  );

  assert.equal(entries.length, 2);
  const a = entries.find((r) => r.identityHash === DEVICE_A);
  const b = entries.find((r) => r.identityHash === DEVICE_B);
  assert.ok(a && b);
  assert.notEqual(a.subjectKey, b.subjectKey);
  // Device B must not inherit Device A's accumulated score.
  assert.ok(b.score <= a.score);
  assert.equal(deviceB.applied, true);
});

test("a new device using an old IP does not inherit reputation", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [
        { type: "CHALLENGE_TOO_FAST", severity: "CRITICAL", confidence: 1, count: 1 },
        { type: "PATH_SCANNING", severity: "CRITICAL", confidence: 1, count: 1 },
      ],
    }),
  );

  const lookupNew = await service.lookup({
    organizationId: ORG_A,
    deviceId: DEVICE_B,
    sessionId: SESSION_B,
    ipAddress: SHARED_IP,
  });

  assert.equal(lookupNew.found, false);
  assert.equal(lookupNew.matchedBy, null);
  assert.equal(lookupNew.effective.score, 1);
  assert.equal(lookupNew.effective.isCurrentlyBanned, false);
  assert.equal(entries.filter((r) => r.identityHash === DEVICE_B).length, 0);
});

// ==================================================================
// 2 + 3 — fingerprint fallback and session scoping
// ==================================================================

test("unambiguous fingerprint resolves to an existing subject", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceFingerprint: FP_SOLO,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.identityType, "DEVICE_FINGERPRINT");

  const lookup = await service.lookup({
    organizationId: ORG_A,
    deviceFingerprint: FP_SOLO,
  });
  assert.equal(lookup.found, true);
  assert.equal(lookup.matchedBy, "DEVICE_FINGERPRINT");
});

test("session-only identity stays session-scoped and never becomes permanent", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  for (let i = 0; i < 6; i++) {
    await service.apply(
      applyInput({
        sessionId: SESSION_A,
        ipAddress: SHARED_IP,
        challenge: { type: "JS", passed: false },
        signals: [{ type: "BRUTE_FORCE_PATTERN", severity: "CRITICAL", confidence: 1, count: 1 }],
      }),
    );
  }

  assert.equal(entries.length, 1);
  const row = entries[0]!;
  assert.equal(row.identityType, "SESSION_ID");
  assert.equal(row.subjectKey, `SESSION_ID:${SESSION_A}`);
  // An isolated session must never produce a permanent device ban.
  assert.notEqual(row.banStatus, "PERMANENT");
});

// ==================================================================
// 7 + 8 — TLS and ambiguity
// ==================================================================

test("shared JA3/JA4 never merges two device subjects", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ja3Fingerprint: JA3_COMMON,
      ja4Fingerprint: JA4_COMMON,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  await service.apply(
    applyInput({
      deviceId: DEVICE_B,
      ja3Fingerprint: JA3_COMMON,
      ja4Fingerprint: JA4_COMMON,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  assert.equal(entries.length, 2);
  assert.notEqual(entries[0]?.subjectKey, entries[1]?.subjectKey);

  // A TLS-only lookup must not resolve either device subject.
  const lookup = await service.lookup({
    organizationId: ORG_A,
    ja3Fingerprint: JA3_COMMON,
    ja4Fingerprint: JA4_COMMON,
  });
  assert.equal(lookup.found, false);
});

test("TLS-only evidence cannot create a permanent ban", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  for (let i = 0; i < 6; i++) {
    await service.apply(
      applyInput({
        deviceId: DEVICE_A,
        ipAddress: SHARED_IP,
        signals: [{ type: "TLS_FINGERPRINT_BAD", severity: "CRITICAL", confidence: 1, count: 1 }],
      }),
    );
  }

  assert.equal(entries.length, 1);
  assert.notEqual(entries[0]?.banStatus, "PERMANENT");
});

test("ambiguous fingerprint cannot independently trigger permanent enforcement", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  // Two independent device subjects already share this fingerprint.
  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      deviceFingerprint: FP_SHARED,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  await service.apply(
    applyInput({
      deviceId: DEVICE_B,
      deviceFingerprint: FP_SHARED,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  assert.equal(entries.length, 2);

  // A fingerprint-only request (no device/session identity) is ambiguous.
  const result = await service.apply(
    applyInput({
      deviceFingerprint: FP_SHARED,
      ipAddress: SHARED_IP,
      signals: [{ type: "BRUTE_FORCE_PATTERN", severity: "CRITICAL", confidence: 1, count: 1 }],
    }),
  );

  assert.equal(result.applied, false);
  assert.equal(entries.length, 2, "no third subject may be created");
  assert.ok(entries.every((r) => r.banStatus !== "PERMANENT"));
});

// ==================================================================
// 9 — IP-only evidence
// ==================================================================

test("IP-only evidence does not modify device reputation", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  const result = await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [
        { type: "DATACENTER_IP", severity: "HIGH", confidence: 1, count: 1 },
        { type: "VPN_PROXY_IP", severity: "HIGH", confidence: 1, count: 1 },
        { type: "TOR_EXIT_NODE", severity: "CRITICAL", confidence: 1, count: 1 },
        { type: "HARD_LIMIT_EXCEEDED", severity: "CRITICAL", confidence: 1, count: 1 },
      ],
    }),
  );

  assert.equal(result.applied, false);
  assert.equal(entries.length, 0, "no device reputation row may be created");
});

test("network-only evidence cannot permanently ban a device", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  for (let i = 0; i < 6; i++) {
    await service.apply(
      applyInput({
        deviceId: DEVICE_A,
        ipAddress: SHARED_IP,
        signals: [{ type: "KNOWN_BOTNET", severity: "CRITICAL", confidence: 1, count: 1 }],
      }),
    );
  }

  assert.equal(entries.length, 0);
});

// ==================================================================
// 10 — single scoring per event
// ==================================================================

test("one event carrying multiple aliases is scored once", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  const result = await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      sessionId: SESSION_A,
      deviceFingerprint: FP_SOLO,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  assert.equal(result.applied, true);
  assert.equal(entries.length, 1, "aliases must not create duplicate subjects");
  assert.equal(entries[0]?.identityType, "DEVICE_ID");
  // The strongest identity wins; aliases do not multiply the score.
  assert.equal(result.change?.signals.filter((s) => !s.deduped).length, 1);
});

// ==================================================================
// 11 + 12 — legacy records and manual actions
// ==================================================================

test("legacy IP-only records cannot trigger device bans", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  // Seed a historical IP-only row (no identity fields).
  entries.push({
    id: "legacy-1",
    organizationId: ORG_A,
    ipAddress: SHARED_IP,
    identityType: null,
    identityHash: null,
    subjectKey: null,
    deviceId: null,
    sessionId: null,
    deviceFingerprint: null,
    score: 10,
    banStatus: "PERMANENT",
    bannedUntil: null,
    bannedAt: new Date(),
    banReason: "historical",
    isManualBan: false,
    isAllowlisted: false,
    isKnownBotnet: false,
    failedChecksCount: 9,
    successfulChecks: 0,
    totalRequests: 100,
    firstSeenAt: new Date(),
    lastSeenAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // A new device on that old IP must not inherit the legacy ban.
  const lookup = await service.lookup({
    organizationId: ORG_A,
    deviceId: DEVICE_A,
    ipAddress: SHARED_IP,
  });
  assert.equal(lookup.found, false);
  assert.equal(lookup.effective.isCurrentlyBanned, false);

  // Gateway sync must never surface the legacy row.
  const bans = await service.listBansForGateway({ limit: 50 } as any);
  assert.equal(
    bans.bans.some((b) => b.id === "legacy-1"),
    false,
  );

  // The legacy row itself must remain preserved (no deletion / conversion).
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.ipAddress, SHARED_IP);
  assert.equal(entries[0]?.identityType, null);
});

test("manual ban targets only the selected identity and rejects legacy rows", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  await service.apply(
    applyInput({
      deviceId: DEVICE_B,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  const target = entries.find((r) => r.identityHash === DEVICE_A)!;
  const other = entries.find((r) => r.identityHash === DEVICE_B)!;

  const banned = await service.manualBan(
    ORG_A,
    target.id,
    { type: "PERMANENT", reason: "manual" } as any,
    { userId: "u1", email: "admin@example.com" } as any,
  );

  assert.equal(banned.entry.banStatus, "PERMANENT");
  assert.equal(banned.entry.isManualBan, true);
  assert.equal(target.subjectKey, `DEVICE_ID:${DEVICE_A}`);
  // The unrelated device must be untouched.
  assert.equal(other.banStatus, "NONE");
  assert.equal(other.isManualBan, false);

  const lifted = await service.unban(
    ORG_A,
    target.id,
    { resetScore: false } as any,
    { userId: "u1", email: "admin@example.com" } as any,
  );
  assert.equal(lifted.entry.banStatus, "NONE");
  assert.equal(lifted.entry.isManualBan, false);
  assert.equal(other.banStatus, "NONE");

  // Legacy IP-only rows are read-only history.
  entries.push({
    ...target,
    id: "legacy-2",
    identityType: null,
    identityHash: null,
    subjectKey: null,
    deviceId: null,
    sessionId: null,
  });
  await assert.rejects(
    () =>
      service.manualBan(
        ORG_A,
        "legacy-2",
        { type: "PERMANENT", reason: "manual" } as any,
        { userId: "u1", email: "admin@example.com" } as any,
      ),
    /Legacy IP-only/,
  );
});

// ==================================================================
// 13 + 14 — isolation and ban states
// ==================================================================

test("reputation subjects and lookups stay organization-scoped", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  await service.apply(
    applyInput({
      organizationId: ORG_A,
      deviceId: DEVICE_A,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  const crossOrg = await service.lookup({
    organizationId: ORG_B,
    deviceId: DEVICE_A,
  });
  assert.equal(crossOrg.found, false);
  assert.equal(crossOrg.effective.score, 1);

  const bans = await service.listBansForGateway({
    limit: 50,
    organizationId: ORG_B,
  } as any);
  assert.equal(bans.bans.length, 0);
  assert.equal(entries.length, 1);
});

test("temporary and permanent ban states remain correct", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  // Repeated identity-attributable failures escalate to a permanent ban.
  for (let i = 0; i < 12; i++) {
    await service.apply(
      applyInput({
        deviceId: DEVICE_A,
        ipAddress: SHARED_IP,
        challenge: { type: "JS", passed: false },
        signals: [{ type: "BRUTE_FORCE_PATTERN", severity: "CRITICAL", confidence: 1, count: 1 }],
      }),
    );
  }

  assert.equal(entries.length, 1);
  const row = entries[0]!;
  assert.equal(row.banStatus, "PERMANENT");
  assert.equal(row.bannedUntil, null, "permanent bans must not expire");
  assert.equal(row.isManualBan, false, "automatic bans stay distinguishable");

  const lookup = await service.lookup({ organizationId: ORG_A, deviceId: DEVICE_A });
  assert.equal(lookup.effective.banStatus, "PERMANENT");
  assert.equal(lookup.effective.isCurrentlyBanned, true);

  // Gateway sync exposes the identity references and never an IP key source.
  const bans = await service.listBansForGateway({ limit: 50 } as any);
  const synced = bans.bans.find((b) => b.id === row.id);
  assert.ok(synced);
  assert.equal(synced.deviceId, DEVICE_A);
  assert.equal(synced.banStatus, "PERMANENT");
});

test("temporary bans keep their expiry and never escalate to permanent", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service, entries } = createService();

  // Challenge failures only: enough to cross autoBanAfterFails (3) while the
  // score stays below permanentBanScore (9), so the temporary state is real.
  for (let i = 0; i < 3; i++) {
    await service.apply(
      applyInput({
        deviceId: DEVICE_A,
        ipAddress: SHARED_IP,
        challenge: { type: "JS", passed: false },
      }),
    );
  }

  const row = entries[0]!;
  assert.equal(row.banStatus, "TEMPORARY");
  assert.ok(row.bannedUntil instanceof Date);
  assert.ok(row.bannedUntil.getTime() > Date.now());
  assert.equal(row.isManualBan, false);
  assert.ok(
    row.score < 9,
    `score ${row.score} must stay below the permanent threshold`,
  );
});

test("authoritative fingerprint ambiguity is derived from persistent data", async () => {
  const { org: ORG_A, orgB: ORG_B, deviceA: DEVICE_A, deviceB: DEVICE_B,
          sessionA: SESSION_A, sessionB: SESSION_B,
          fpSolo: FP_SOLO, fpShared: FP_SHARED } = newScope();
  const { service } = createService();

  // Two independent DEVICE_ID subjects sharing one fingerprint.
  await service.apply(
    applyInput({
      deviceId: DEVICE_A,
      deviceFingerprint: FP_SHARED,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );
  await service.apply(
    applyInput({
      deviceId: DEVICE_B,
      deviceFingerprint: FP_SHARED,
      ipAddress: SHARED_IP,
      signals: [{ type: "CHALLENGE_TOO_FAST", severity: "HIGH", confidence: 1, count: 1 }],
    }),
  );

  const result = await service.listAmbiguousFingerprintsForGateway({
    limit: 100,
  } as any);

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.deviceFingerprint, FP_SHARED);
  assert.equal(result.items[0]?.organizationId, ORG_A);
  assert.equal(result.items[0]?.distinctDeviceIds, 2);
  assert.equal(result.truncated, false);

  // Organization isolation: another org sees nothing.
  const otherOrg = await service.listAmbiguousFingerprintsForGateway({
    limit: 100,
    organizationId: ORG_B,
  } as any);
  assert.equal(otherOrg.items.length, 0);
});
