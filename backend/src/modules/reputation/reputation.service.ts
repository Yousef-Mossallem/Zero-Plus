// backend/src/modules/reputation/reputation.service.ts
// ==================================================================
// Zero Plus - Reputation Service
// + Socket.IO: reputation:update للداشبورد عند تغيّر مهم
// ==================================================================

import { Prisma, type BanStatus, type ReputationEntry } from "@prisma/client";
import type { FastifyInstance } from "fastify";

import { SocketEvents } from "../../plugins/socket.plugin.js";

import {
  REPUTATION_TUNING,
  SIGNAL_CATALOG,
  computeSignalPoints,
  getScoreBand,
  pointsFromSignals,
  repeatOffenderFactor,
  reputationRiskPoints,
  resolveEffectiveBan,
} from "./reputation.schema.js";

import type {
  AllowlistInput,
  AppliedSignalResult,
  ApplyReputationBatchInput,
  ApplyReputationBatchResult,
  ApplyReputationInput,
  ApplyReputationResult,
  GatewayBanItem,
  GatewayBansListResult,
  GatewayBansQuery,
  GatewayFingerprintAmbiguityQuery,
  GatewayFingerprintAmbiguityResult,
  FingerprintAmbiguityItem,
  ListReputationQuery,
  LookupReputationQuery,
  LookupReputationResult,
  ManualBanInput,
  ReputationChallengesQuery,
  ReputationEntryPublic,
  ReputationIdentityType,
  ReputationMatchedBy,
  ReputationStatsResult,
  ReputationSubjectRef,
  ResetReputationInput,
  ScoreBand,
  Severity,
  SignalDefinition,
  SignalInput,
  SignalType,
  UnbanInput,
} from "./reputation.schema.js";

// ==================================================================
// Config
// ==================================================================

const DEFAULT_POLICY = {
  autoBanAfterFails: 2,
  temporaryBanMinutes: 120,
  permanentBanScore: 9,
  banOnMaxRequests: true,
} as const;

type PolicySnapshot = {
  autoBanAfterFails: number;
  temporaryBanMinutes: number;
  permanentBanScore: number;
  banOnMaxRequests: boolean;
};

interface OrgContext {
  policy: PolicySnapshot;
}

const MAX_FAILED_PER_REPORT = 2;
const CRITICAL_SCORE = 8;
const MAX_TX_ATTEMPTS = 3;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const ORG_ACTIVE_CACHE_TTL_MS = 30_000;

// ==================================================================
// Types & Errors
// ==================================================================

export class ReputationServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "ReputationServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ReputationActor {
  userId: string;
  email?: string;
}

export interface ListReputationResult {
  data: ReputationEntryPublic[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}

export interface ChallengeLogPublic {
  id: string;
  challengeType: string;
  passed: boolean;
  durationMs: number | null;
  failureReason: string | null;
  serverId: string | null;
  createdAt: string;
}

export interface ListChallengesResult {
  data: ChallengeLogPublic[];
  pagination: ListReputationResult["pagination"];
}

export interface ManualActionResult {
  entry: ReputationEntryPublic;
  changed: boolean;
}

/** Payload لحظي للداشبورد */
export interface ReputationRealtimePayload {
  id: string;
  organizationId: string;
  ipAddress: string;
  identityType: ReputationIdentityType | "LEGACY_IP" | null;
  identityHash: string | null;
  subjectKey: string | null;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  isLegacyIpOnly: boolean;
  score: number;
  scoreBand: ScoreBand;
  banStatus: BanStatus;
  bannedUntil: string | null;
  isAllowlisted: boolean;
  isManualBan: boolean;
  isKnownBotnet: boolean;
  failedChecksCount: number;
  action:
    | "manual_ban"
    | "unban"
    | "allowlist"
    | "reset"
    | "auto_ban"
    | "escalated"
    | "critical_score"
    | "updated";
  updatedAt: string;
}

// ==================================================================
// Helpers
// ==================================================================

const round2 = (value: number) => Math.round(value * 100) / 100;
const clampScore = (value: number) =>
  Math.min(10, Math.max(1, Math.round(value)));

function isPrismaError(
  error: unknown,
  code: string,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

const notFound = () =>
  new ReputationServiceError(
    "سجل السمعة غير موجود",
    404,
    "REPUTATION_NOT_FOUND",
  );

const TLS_ONLY_SIGNAL_TYPES = new Set<SignalType>([
  "TLS_FINGERPRINT_BAD",
  "TLS_FINGERPRINT_MISMATCH",
]);

/**
 * أدلة على مستوى الشبكة فقط — مش منسوبة لهوية جهاز بعينها.
 * مشاركة عنوان (CGNAT / Wi-Fi) أو تصنيف IP لا يجوز أن يعدّل سمعة جهاز
 * أو يُنشئ حظرًا دائمًا له. تظل هذه الإشارات مؤثرة على قرار الطلب (risk/challenge)
 * في الـ Gateway، لكنها لا تُسمّم سجل السمعة الدائم.
 */
const NETWORK_ONLY_SIGNAL_TYPES = new Set<SignalType>([
  "DATACENTER_IP",
  "VPN_PROXY_IP",
  "TOR_EXIT_NODE",
  "KNOWN_BOTNET",
  "HARD_LIMIT_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
  "FINGERPRINT_ROTATION",
]);

/**
 * true = كل الأدلة الإيجابية على مستوى الشبكة/الـ IP فقط.
 * في الحالة دي لا نعدّل سجل السمعة الدائم للجهاز إطلاقًا.
 */
function isNetworkOnlyEvidence(
  accepted: SignalInput[],
  challenge: ApplyReputationInput["challenge"],
): boolean {
  let hasNetwork = false;
  let hasIdentityAttributable = false;

  for (const signal of accepted) {
    if (computeSignalPoints(signal) <= 0) continue;
    if (NETWORK_ONLY_SIGNAL_TYPES.has(signal.type)) {
      hasNetwork = true;
      continue;
    }
    hasIdentityAttributable = true;
  }

  // فشل تحدٍّ حقيقي منسوب للهوية، ما لم يكن تحدي TLS.
  if (challenge && challenge.passed === false) {
    if (challenge.type === "TLS_FINGERPRINT") hasNetwork = true;
    else hasIdentityAttributable = true;
  }
  if (challenge && challenge.passed === true) {
    hasIdentityAttributable = true;
  }

  return hasNetwork && !hasIdentityAttributable;
}

function isIdentityBackedEntry(entry: ReputationEntry): boolean {
  return Boolean(entry.identityType && entry.identityHash && entry.subjectKey);
}

function normalizeIdentityType(
  value: string | null | undefined,
): ReputationIdentityType | null {
  return value === "DEVICE_ID" ||
    value === "DEVICE_FINGERPRINT" ||
    value === "SESSION_ID"
    ? value
    : null;
}

function entryIdentityLabel(entry: {
  identityType?: string | null;
  identityHash?: string | null;
  ipAddress?: string | null;
}): string {
  if (entry.identityType && entry.identityHash) {
    return `${entry.identityType} (${entry.identityHash})`;
  }
  return entry.ipAddress ? `legacy_ip (${entry.ipAddress})` : "unknown";
}

function toSubjectRef(entry: ReputationEntry): ReputationSubjectRef | null {
  const identityType = normalizeIdentityType(entry.identityType);
  if (!identityType || !entry.identityHash || !entry.subjectKey) return null;
  return {
    identityType,
    identityHash: entry.identityHash,
    subjectKey: entry.subjectKey,
    deviceId: entry.deviceId ?? null,
    sessionId: entry.sessionId ?? null,
    deviceFingerprint: entry.deviceFingerprint ?? null,
    legacyIpOnly: false,
  };
}

/** يحوّل صفحة سجلات مع مراعاة حالة الالتباس المحسوبة مسبقًا. */
function toPublicListWithAmbiguity(
  rows: ReputationEntry[],
  ambiguousFingerprints: ReadonlySet<string>,
): ReputationEntryPublic[] {
  return rows.map((row) => toPublic(row, ambiguousFingerprints));
}

export function toPublic(
  entry: ReputationEntry,
  ambiguousFingerprints?: ReadonlySet<string>,
): ReputationEntryPublic {
  return {
    id: entry.id,
    organizationId: entry.organizationId,
    ipAddress: entry.ipAddress,
    identityType:
      normalizeIdentityType(entry.identityType) ??
      (entry.identityType ? null : "LEGACY_IP"),
    identityHash: entry.identityHash ?? null,
    subjectKey: entry.subjectKey ?? null,
    deviceId: entry.deviceId ?? null,
    sessionId: entry.sessionId ?? null,
    deviceFingerprint: entry.deviceFingerprint,
    isLegacyIpOnly: !isIdentityBackedEntry(entry),
    fingerprintAmbiguous: entry.deviceFingerprint
      ? ambiguousFingerprints
        ? ambiguousFingerprints.has(entry.deviceFingerprint)
        : null
      : null,
    ja3Fingerprint: entry.ja3Fingerprint,
    ja4Fingerprint: entry.ja4Fingerprint,
    countryCode: entry.countryCode,
    asn: entry.asn,
    asOrg: entry.asOrg,
    ipType: entry.ipType,
    score: entry.score,
    scoreBand: getScoreBand(entry.score),
    banStatus: entry.banStatus,
    bannedUntil: entry.bannedUntil?.toISOString() ?? null,
    bannedAt: entry.bannedAt?.toISOString() ?? null,
    banReason: entry.banReason,
    isManualBan: entry.isManualBan,
    isAllowlisted: entry.isAllowlisted,
    failedChecksCount: entry.failedChecksCount,
    successfulChecks: entry.successfulChecks,
    totalRequests: entry.totalRequests,
    lastFailedAt: entry.lastFailedAt?.toISOString() ?? null,
    lastPath: entry.lastPath,
    lastUserAgent: entry.lastUserAgent,
    avgRequestRate: entry.avgRequestRate,
    isKnownBotnet: entry.isKnownBotnet,
    firstSeenAt: entry.firstSeenAt.toISOString(),
    lastSeenAt: entry.lastSeenAt.toISOString(),
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
  };
}

function toRealtimePayload(
  entry: ReputationEntryPublic,
  action: ReputationRealtimePayload["action"],
): ReputationRealtimePayload {
  return {
    id: entry.id,
    organizationId: entry.organizationId,
    ipAddress: entry.ipAddress,
    identityType: entry.identityType,
    identityHash: entry.identityHash,
    subjectKey: entry.subjectKey,
    deviceId: entry.deviceId,
    sessionId: entry.sessionId,
    deviceFingerprint: entry.deviceFingerprint,
    isLegacyIpOnly: entry.isLegacyIpOnly,
    score: entry.score,
    scoreBand: entry.scoreBand,
    banStatus: entry.banStatus,
    bannedUntil: entry.bannedUntil,
    isAllowlisted: entry.isAllowlisted,
    isManualBan: entry.isManualBan,
    isKnownBotnet: entry.isKnownBotnet,
    failedChecksCount: entry.failedChecksCount,
    action,
    updatedAt: entry.updatedAt,
  };
}

function computeDecay(entry: ReputationEntry, now: Date) {
  const none = {
    steps: 0,
    scorePoints: 0,
    failedAfter: entry.failedChecksCount,
    anchor: null as Date | null,
  };

  const activeTemporaryBan =
    entry.banStatus === "TEMPORARY" &&
    entry.bannedUntil !== null &&
    entry.bannedUntil.getTime() > now.getTime();

  if (
    entry.isAllowlisted ||
    entry.isManualBan ||
    entry.isKnownBotnet ||
    entry.banStatus === "PERMANENT" ||
    activeTemporaryBan
  ) {
    return none;
  }

  const from = entry.lastFailedAt ?? entry.createdAt;
  const periodMs = REPUTATION_TUNING.DECAY_AFTER_HOURS * 3_600_000;
  const steps = Math.floor((now.getTime() - from.getTime()) / periodMs);

  if (steps <= 0) return none;

  return {
    steps,
    scorePoints: Math.min(
      Math.max(0, entry.score - 1),
      steps * REPUTATION_TUNING.DECAY_STEP,
    ),
    failedAfter: Math.max(0, entry.failedChecksCount - steps),
    anchor: new Date(from.getTime() + steps * periodMs),
  };
}

const SEVERITY_ORDER: Record<Severity, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

function mergeSignals(
  signals: ApplyReputationInput["signals"],
): Array<SignalInput & { note?: string }> {
  const merged = new Map<SignalType, SignalInput & { note?: string }>();

  for (const signal of signals) {
    const type = signal.type as SignalType;
    const current = merged.get(type);

    if (!current) {
      merged.set(type, {
        type,
        severity: signal.severity,
        confidence: signal.confidence,
        count: signal.count,
        ...(signal.anomalyScore !== undefined
          ? { anomalyScore: signal.anomalyScore }
          : {}),
        ...(signal.note !== undefined ? { note: signal.note } : {}),
      });
      continue;
    }

    current.count = (current.count ?? 1) + signal.count;
    current.confidence = Math.max(current.confidence ?? 0, signal.confidence);
    current.anomalyScore = Math.max(
      current.anomalyScore ?? 0,
      signal.anomalyScore ?? 0,
    );

    if (
      SEVERITY_ORDER[signal.severity] >
      SEVERITY_ORDER[current.severity ?? "MEDIUM"]
    ) {
      current.severity = signal.severity;
    }
  }

  return [...merged.values()];
}

function describeSignals(signals: SignalInput[]): string {
  const labels = signals
    .filter((s) => computeSignalPoints(s) > 0)
    .sort((a, b) => computeSignalPoints(b) - computeSignalPoints(a))
    .slice(0, 3)
    .map((s) => (SIGNAL_CATALOG[s.type] as SignalDefinition).label);

  return labels.length > 0 ? labels.join("، ") : "أدلة سلبية متراكمة";
}

const signalSeen = new Map<string, number>();
const idempotencySeen = new Map<string, number>();
const orgActiveCache = new Map<
  string,
  { active: boolean; expiresAt: number }
>();

function isFresh(map: Map<string, number>, key: string, nowMs: number) {
  const expiresAt = map.get(key);
  return expiresAt !== undefined && expiresAt > nowMs;
}

function prune(map: Map<string, number>, nowMs: number) {
  if (map.size < 5000) return;
  for (const [key, expiresAt] of map) {
    if (expiresAt <= nowMs) map.delete(key);
  }
}

type ReputationDb =
  | Prisma.TransactionClient
  | FastifyInstance["prisma"];

interface IdentityTarget {
  entry: ReputationEntry | null;
  identityType: ReputationIdentityType | null;
  identityHash: string | null;
  subjectKey: string | null;
  matchedBy: ReputationMatchedBy | null;
  matchedHash: string | null;
  ambiguousFingerprint: boolean;
  hadUsableIdentity: boolean;
}

function subjectKeyFor(
  identityType: ReputationIdentityType,
  identityHash: string,
): string {
  return `${identityType}:${identityHash}`;
}

/**
 * Resolve only an existing canonical identity (never IP, never legacy IP rows).
 *
 * Precedence:
 *   1) device_id (if supplied, only device_id is used — no FP/TLS merge)
 *   2) unambiguous device_fingerprint (exactly one canonical subject)
 *   3) session_id when no stronger usable identity matched
 *
 * For `apply` a new canonical subject is proposed when nothing exists yet.
 * Ambiguous fingerprints are never turned into a shared subject.
 */
async function resolveIdentityTarget(
  db: ReputationDb,
  organizationId: string,
  input: {
    deviceId?: string | null;
    sessionId?: string | null;
    deviceFingerprint?: string | null;
  },
  options: { allowCreateSubject: boolean },
): Promise<IdentityTarget> {
  const deviceId = input.deviceId?.trim() || null;
  const sessionId = input.sessionId?.trim() || null;
  const deviceFingerprint = input.deviceFingerprint?.trim() || null;

  const empty = (ambiguousFingerprint = false): IdentityTarget => ({
    entry: null,
    identityType: null,
    identityHash: null,
    subjectKey: null,
    matchedBy: null,
    matchedHash: null,
    ambiguousFingerprint,
    hadUsableIdentity: false,
  });

  if (deviceId) {
    const existing = await db.reputationEntry.findFirst({
      where: {
        organizationId,
        deviceId,
        identityType: "DEVICE_ID",
        identityHash: deviceId,
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    });
    if (existing) {
      return {
        entry: existing,
        identityType: "DEVICE_ID",
        identityHash: deviceId,
        subjectKey: existing.subjectKey ?? subjectKeyFor("DEVICE_ID", deviceId),
        matchedBy: "DEVICE_ID",
        matchedHash: deviceId,
        ambiguousFingerprint: false,
        hadUsableIdentity: true,
      };
    }
    if (!options.allowCreateSubject) return empty();
    return {
      entry: null,
      identityType: "DEVICE_ID",
      identityHash: deviceId,
      subjectKey: subjectKeyFor("DEVICE_ID", deviceId),
      matchedBy: null,
      matchedHash: null,
      ambiguousFingerprint: false,
      hadUsableIdentity: true,
    };
  }

  let fingerprintAmbiguous = false;
  if (deviceFingerprint) {
    const rows = await db.reputationEntry.findMany({
      where: {
        organizationId,
        deviceFingerprint,
        identityType: { not: null },
        identityHash: { not: null },
        subjectKey: { not: null },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    });
    const distinctSubjects = new Map<string, ReputationEntry>();
    for (const row of rows) {
      const key = row.subjectKey;
      if (key && !distinctSubjects.has(key)) distinctSubjects.set(key, row);
    }

    if (distinctSubjects.size === 1) {
      const only = [...distinctSubjects.values()][0] as ReputationEntry;
      const canonicalType =
        normalizeIdentityType(only.identityType) ?? "DEVICE_FINGERPRINT";
      return {
        entry: only,
        identityType: canonicalType,
        identityHash: only.identityHash ?? deviceFingerprint,
        subjectKey: only.subjectKey ?? subjectKeyFor(canonicalType, only.identityHash ?? deviceFingerprint),
        matchedBy: "DEVICE_FINGERPRINT",
        matchedHash: deviceFingerprint,
        ambiguousFingerprint: false,
        hadUsableIdentity: true,
      };
    }

    if (distinctSubjects.size > 1) {
      fingerprintAmbiguous = true;
    } else if (options.allowCreateSubject) {
      return {
        entry: null,
        identityType: "DEVICE_FINGERPRINT",
        identityHash: deviceFingerprint,
        subjectKey: subjectKeyFor("DEVICE_FINGERPRINT", deviceFingerprint),
        matchedBy: null,
        matchedHash: null,
        ambiguousFingerprint: false,
        hadUsableIdentity: true,
      };
    }
  }

  if (sessionId) {
    const existing = await db.reputationEntry.findFirst({
      where: {
        organizationId,
        sessionId,
        identityType: { not: null },
        identityHash: { not: null },
        subjectKey: { not: null },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    });
    if (existing) {
      const canonicalType =
        normalizeIdentityType(existing.identityType) ?? "SESSION_ID";
      return {
        entry: existing,
        identityType: canonicalType,
        identityHash: existing.identityHash ?? sessionId,
        subjectKey: existing.subjectKey ?? subjectKeyFor(canonicalType, existing.identityHash ?? sessionId),
        matchedBy: "SESSION_ID",
        matchedHash: sessionId,
        ambiguousFingerprint: fingerprintAmbiguous,
        hadUsableIdentity: true,
      };
    }
    if (!options.allowCreateSubject) return empty(fingerprintAmbiguous);
    return {
      entry: null,
      identityType: "SESSION_ID",
      identityHash: sessionId,
      subjectKey: subjectKeyFor("SESSION_ID", sessionId),
      matchedBy: null,
      matchedHash: null,
      ambiguousFingerprint: fingerprintAmbiguous,
      hadUsableIdentity: true,
    };
  }

  return empty(fingerprintAmbiguous);
}

function isTlsOnlyEvidence(
  accepted: SignalInput[],
  challenge: ApplyReputationInput["challenge"],
): boolean {
  let hasTls = false;
  let hasNonTls = false;

  // Challenge failures are materialised as CHALLENGE_FAILED signals. That
  // synthetic signal inherits its nature from the challenge type, so a failed
  // TLS_FINGERPRINT challenge remains TLS-only evidence unless a non-TLS
  // positive signal is also present.
  const isSyntheticChallengeFail =
    challenge !== undefined && challenge.passed === false;

  for (const signal of accepted) {
    if (computeSignalPoints(signal) <= 0) continue;

    if (TLS_ONLY_SIGNAL_TYPES.has(signal.type)) {
      hasTls = true;
      continue;
    }

    if (isSyntheticChallengeFail && signal.type === "CHALLENGE_FAILED") {
      if (challenge?.type === "TLS_FINGERPRINT") hasTls = true;
      else hasNonTls = true;
      continue;
    }

    hasNonTls = true;
  }

  if (challenge && challenge.passed === false) {
    if (challenge.type === "TLS_FINGERPRINT") hasTls = true;
    else hasNonTls = true;
  }

  return hasTls && !hasNonTls;
}

// ==================================================================
// Service
// ==================================================================

export class ReputationService {
  constructor(private readonly fastify: FastifyInstance) {}

  // ================================================================
  // Socket
  // ================================================================

  private emitReputationUpdate(payload: ReputationRealtimePayload) {
    try {
      if (typeof this.fastify.broadcastToOrg === "function") {
        this.fastify.broadcastToOrg(
          payload.organizationId,
          SocketEvents.REPUTATION_UPDATE,
          payload,
        );
      }
    } catch (err) {
      this.fastify.log.warn(
        { err, id: payload.id },
        "Failed to broadcast reputation:update",
      );
    }
  }

  /** بعد apply: بث عند تحوّل مهم فقط */
  private maybeEmitAfterApply(result: ApplyReputationResult) {
    if (!result.applied || !result.entry || !result.change) return;

    const { change, entry } = result;

    if (change.newlyBanned) {
      this.emitReputationUpdate(toRealtimePayload(entry, "auto_ban"));
      return;
    }

    if (
      change.banStatusBefore === "TEMPORARY" &&
      change.banStatusAfter === "PERMANENT"
    ) {
      this.emitReputationUpdate(toRealtimePayload(entry, "escalated"));
      return;
    }

    if (
      change.scoreAfter >= CRITICAL_SCORE &&
      change.scoreBefore < CRITICAL_SCORE
    ) {
      this.emitReputationUpdate(toRealtimePayload(entry, "critical_score"));
    }
  }

  // ================================================================
  // Private: سياق الشركة والـ Policy
  // ================================================================

  private async getOrgContext(
    organizationId: string,
    cache?: Map<string, OrgContext>,
  ): Promise<OrgContext> {
    const hit = cache?.get(organizationId);
    if (hit) return hit;

    const org = await this.fastify.prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        isActive: true,
        policy: {
          select: {
            autoBanAfterFails: true,
            temporaryBanMinutes: true,
            permanentBanScore: true,
            banOnMaxRequests: true,
          },
        },
      },
    });

    if (!org) {
      throw new ReputationServiceError(
        "المؤسسة غير موجودة",
        404,
        "ORGANIZATION_NOT_FOUND",
      );
    }

    if (!org.isActive) {
      throw new ReputationServiceError(
        "المؤسسة غير مفعّلة",
        403,
        "ORGANIZATION_INACTIVE",
      );
    }

    const ctx: OrgContext = {
      policy: { ...DEFAULT_POLICY, ...(org.policy ?? {}) },
    };
    cache?.set(organizationId, ctx);
    return ctx;
  }

  private async assertOrgActiveCached(organizationId: string) {
    const nowMs = Date.now();
    const hit = orgActiveCache.get(organizationId);

    if (hit && hit.expiresAt > nowMs) {
      if (!hit.active) {
        throw new ReputationServiceError(
          "المؤسسة غير مفعّلة",
          403,
          "ORGANIZATION_INACTIVE",
        );
      }
      return;
    }

    const org = await this.fastify.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { isActive: true },
    });

    if (!org) {
      throw new ReputationServiceError(
        "المؤسسة غير موجودة",
        404,
        "ORGANIZATION_NOT_FOUND",
      );
    }

    orgActiveCache.set(organizationId, {
      active: org.isActive,
      expiresAt: nowMs + ORG_ACTIVE_CACHE_TTL_MS,
    });

    if (!org.isActive) {
      throw new ReputationServiceError(
        "المؤسسة غير مفعّلة",
        403,
        "ORGANIZATION_INACTIVE",
      );
    }
  }

  private async loadPolicy(organizationId: string): Promise<PolicySnapshot> {
    const policy = await this.fastify.prisma.policy.findUnique({
      where: { organizationId },
      select: {
        autoBanAfterFails: true,
        temporaryBanMinutes: true,
        permanentBanScore: true,
        banOnMaxRequests: true,
      },
    });
    return { ...DEFAULT_POLICY, ...(policy ?? {}) };
  }

  private async runSerializable<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fastify.prisma.$transaction(fn, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error) {
        const retryable =
          isPrismaError(error, "P2034") || isPrismaError(error, "P2002");
        if (retryable && attempt < MAX_TX_ATTEMPTS) continue;
        if (retryable) {
          throw new ReputationServiceError(
            "حصل تعارض أثناء حفظ السمعة، حاول مرة أخرى",
            409,
            "CONFLICT",
          );
        }
        throw error;
      }
    }
  }

  private async findOwned(
    db: Prisma.TransactionClient | FastifyInstance["prisma"],
    organizationId: string,
    id: string,
  ): Promise<ReputationEntry> {
    const entry = await db.reputationEntry.findFirst({
      where: { id, organizationId },
    });
    if (!entry) throw notFound();
    return entry;
  }

  private async writeAudit(
    tx: Prisma.TransactionClient,
    organizationId: string,
    title: string,
    message: string,
    metadata: Record<string, unknown>,
    severity = 1,
  ) {
    await tx.notification.create({
      data: {
        organizationId,
        type: "SYSTEM",
        title,
        message,
        severity,
        metadata: metadata as Prisma.InputJsonObject,
      },
    });
  }

  // ================================================================
  // Dashboard: قراءة
  // ================================================================

  /**
   * يحسب البصمات الملتبسة (مرتبطة بأكثر من هوية جهاز مستقلة) لمجموعة بصمات،
   * مقصورة على المؤسسة. مصدر دائم — لا يعتمد على حالة Redis.
   */
  private async ambiguousFingerprintSet(
    organizationId: string,
    fingerprints: ReadonlyArray<string | null | undefined>,
  ): Promise<Set<string>> {
    const fps = [
      ...new Set(fingerprints.filter((f): f is string => Boolean(f))),
    ];
    if (fps.length === 0) return new Set();

    const rows = await this.fastify.prisma.reputationEntry.findMany({
      where: {
        organizationId,
        identityType: "DEVICE_ID",
        deviceId: { not: null },
        deviceFingerprint: { in: fps },
      },
      select: { deviceFingerprint: true, deviceId: true },
      distinct: ["deviceFingerprint", "deviceId"],
    });

    const byFingerprint = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.deviceFingerprint || !row.deviceId) continue;
      const set = byFingerprint.get(row.deviceFingerprint) ?? new Set<string>();
      set.add(row.deviceId);
      byFingerprint.set(row.deviceFingerprint, set);
    }

    const ambiguous = new Set<string>();
    for (const [fp, ids] of byFingerprint) {
      if (ids.size >= 2) ambiguous.add(fp);
    }
    return ambiguous;
  }

  private async toPublicWithAmbiguity(
    organizationId: string,
    entry: ReputationEntry,
  ): Promise<ReputationEntryPublic> {
    const ambiguous = await this.ambiguousFingerprintSet(organizationId, [
      entry.deviceFingerprint,
    ]);
    return toPublic(entry, ambiguous);
  }

  async list(
    organizationId: string,
    query: ListReputationQuery,
  ): Promise<ListReputationResult> {
    const now = new Date();
    const and: Prisma.ReputationEntryWhereInput[] = [];

    if (query.banStatus === "PERMANENT") {
      and.push({ banStatus: "PERMANENT" });
    } else if (query.banStatus === "TEMPORARY") {
      and.push({ banStatus: "TEMPORARY", bannedUntil: { gt: now } });
    } else if (query.banStatus === "NONE") {
      and.push({
        OR: [
          { banStatus: "NONE" },
          { banStatus: "TEMPORARY", bannedUntil: { lte: now } },
          { banStatus: "TEMPORARY", bannedUntil: null },
        ],
      });
    }

    if (query.search) {
      and.push({
        OR: [
          { ipAddress: { contains: query.search, mode: "insensitive" } },
          {
            deviceFingerprint: {
              contains: query.search,
              mode: "insensitive",
            },
          },
          {
            identityHash: { contains: query.search, mode: "insensitive" },
          },
          {
            subjectKey: { contains: query.search, mode: "insensitive" },
          },
          {
            deviceId: { contains: query.search, mode: "insensitive" },
          },
          {
            sessionId: { contains: query.search, mode: "insensitive" },
          },
        ],
      });
    }

    const where: Prisma.ReputationEntryWhereInput = {
      organizationId,
      ...(and.length > 0 && { AND: and }),
      ...(query.ipType && { ipType: query.ipType }),
      ...(query.countryCode && { countryCode: query.countryCode }),
      ...(query.asn !== undefined && { asn: query.asn }),
      ...(query.isAllowlisted !== undefined && {
        isAllowlisted: query.isAllowlisted,
      }),
      ...(query.isManualBan !== undefined && {
        isManualBan: query.isManualBan,
      }),
      ...(query.isKnownBotnet !== undefined && {
        isKnownBotnet: query.isKnownBotnet,
      }),
      ...((query.minScore !== undefined || query.maxScore !== undefined) && {
        score: {
          ...(query.minScore !== undefined && { gte: query.minScore }),
          ...(query.maxScore !== undefined && { lte: query.maxScore }),
        },
      }),
      ...((query.lastSeenAfter || query.lastSeenBefore) && {
        lastSeenAt: {
          ...(query.lastSeenAfter && {
            gte: new Date(query.lastSeenAfter),
          }),
          ...(query.lastSeenBefore && {
            lte: new Date(query.lastSeenBefore),
          }),
        },
      }),
    };

    const [total, rows] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.reputationEntry.count({ where }),
      this.fastify.prisma.reputationEntry.findMany({
        where,
        orderBy: [
          {
            [query.sortBy]: query.sortOrder,
          } as Prisma.ReputationEntryOrderByWithRelationInput,
          { id: "asc" },
        ],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);

    const totalPages = Math.ceil(total / query.limit);

    return {
      data: toPublicListWithAmbiguity(rows, await this.ambiguousFingerprintSet(
        organizationId,
        rows.map((r) => r.deviceFingerprint),
      )),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNextPage: query.page < totalPages,
        hasPreviousPage: query.page > 1,
      },
    };
  }

  async getById(
    organizationId: string,
    id: string,
  ): Promise<ReputationEntryPublic> {
    return this.toPublicWithAmbiguity(
      organizationId,
      await this.findOwned(this.fastify.prisma, organizationId, id),
    );
  }

  async listChallenges(
    organizationId: string,
    id: string,
    query: ReputationChallengesQuery,
  ): Promise<ListChallengesResult> {
    await this.findOwned(this.fastify.prisma, organizationId, id);

    const where: Prisma.ChallengeLogWhereInput = {
      reputationEntryId: id,
      organizationId,
      ...(query.passed !== undefined && { passed: query.passed }),
    };

    const [total, rows] = await this.fastify.prisma.$transaction([
      this.fastify.prisma.challengeLog.count({ where }),
      this.fastify.prisma.challengeLog.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);

    const totalPages = Math.ceil(total / query.limit);

    return {
      data: rows.map((log) => ({
        id: log.id,
        challengeType: log.challengeType,
        passed: log.passed,
        durationMs: log.durationMs,
        failureReason: log.failureReason,
        serverId: log.serverId,
        createdAt: log.createdAt.toISOString(),
      })),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNextPage: query.page < totalPages,
        hasPreviousPage: query.page > 1,
      },
    };
  }

  async getStats(organizationId: string): Promise<ReputationStatsResult> {
    const now = new Date();
    const db = this.fastify.prisma;
    const base = { organizationId };

    const [
      total,
      permanent,
      activeTemporary,
      allowlisted,
      knownBotnets,
      clean,
      low,
      elevated,
      high,
      critical,
    ] = await db.$transaction([
      db.reputationEntry.count({ where: base }),
      db.reputationEntry.count({
        where: { ...base, banStatus: "PERMANENT" },
      }),
      db.reputationEntry.count({
        where: {
          ...base,
          banStatus: "TEMPORARY",
          bannedUntil: { gt: now },
        },
      }),
      db.reputationEntry.count({
        where: { ...base, isAllowlisted: true },
      }),
      db.reputationEntry.count({
        where: { ...base, isKnownBotnet: true },
      }),
      db.reputationEntry.count({ where: { ...base, score: { lte: 1 } } }),
      db.reputationEntry.count({
        where: { ...base, score: { gte: 2, lte: 3 } },
      }),
      db.reputationEntry.count({
        where: { ...base, score: { gte: 4, lte: 6 } },
      }),
      db.reputationEntry.count({
        where: { ...base, score: { gte: 7, lte: 8 } },
      }),
      db.reputationEntry.count({ where: { ...base, score: { gte: 9 } } }),
    ]);

    const byBand: Record<ScoreBand, number> = {
      CLEAN: clean,
      LOW: low,
      ELEVATED: elevated,
      HIGH: high,
      CRITICAL: critical,
    };

    return {
      total,
      byBanStatus: {
        NONE: Math.max(0, total - permanent - activeTemporary),
        TEMPORARY: activeTemporary,
        PERMANENT: permanent,
      },
      byBand,
      allowlisted,
      knownBotnets,
    };
  }

  // ================================================================
  // Dashboard: إجراءات يدوية (+ Socket بعد النجاح)
  // ================================================================

  async manualBan(
    organizationId: string,
    id: string,
    input: ManualBanInput,
    actor: ReputationActor,
  ): Promise<ManualActionResult> {
    const policy = await this.loadPolicy(organizationId);

    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      const entry = await this.findOwned(tx, organizationId, id);

      if (!isIdentityBackedEntry(entry)) {
        throw new ReputationServiceError(
          "Legacy IP-only records are read-only history and cannot be manually banned. Target an identity-backed record instead.",
          409,
          "LEGACY_IP_ENTRY",
        );
      }

      if (entry.isAllowlisted) {
        throw new ReputationServiceError(
          "الجهاز ده موثوق (allowlist). ارفع الثقة عنه الأول قبل الحظر",
          409,
          "ENTRY_ALLOWLISTED",
        );
      }

      const now = new Date();
      const permanent = input.type === "PERMANENT";

      const updated = await tx.reputationEntry.update({
        where: { id },
        data: {
          banStatus: input.type,
          bannedUntil: permanent
            ? null
            : new Date(
                now.getTime() +
                  (input.minutes ?? policy.temporaryBanMinutes) * 60_000,
              ),
          bannedAt: now,
          banReason: input.reason,
          isManualBan: true,
          ...(permanent && {
            score: Math.max(entry.score, policy.permanentBanScore),
          }),
        },
      });

      await tx.notification.create({
        data: {
          organizationId,
          type: "NEW_BLOCK",
          title: permanent ? "حظر دائم يدوي" : "حظر مؤقت يدوي",
          message: `${actor.email ?? "مستخدم"} حظر ${entryIdentityLabel(entry)}: ${input.reason}`,
          severity: permanent ? 3 : 2,
          metadata: {
            action: "MANUAL_BAN",
            reputationEntryId: id,
            identityType: entry.identityType,
            identityHash: entry.identityHash,
            subjectKey: entry.subjectKey,
            deviceId: entry.deviceId,
            sessionId: entry.sessionId,
            deviceFingerprint: entry.deviceFingerprint,
            banType: input.type,
            bannedUntil: updated.bannedUntil?.toISOString() ?? null,
            reason: input.reason,
            byUserId: actor.userId,
            byEmail: actor.email ?? null,
          } as Prisma.InputJsonObject,
        },
      });

      return {
        entry: await this.toPublicWithAmbiguity(organizationId, updated),
        changed: true,
      };
    });

    if (outcome.changed) {
      this.emitReputationUpdate(toRealtimePayload(outcome.entry, "manual_ban"));
    }

    return outcome;
  }

  async unban(
    organizationId: string,
    id: string,
    input: UnbanInput,
    actor: ReputationActor,
  ): Promise<ManualActionResult> {
    const policy = await this.loadPolicy(organizationId);

    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      const entry = await this.findOwned(tx, organizationId, id);

      if (entry.banStatus === "NONE" && !input.resetScore) {
        return {
        entry: await this.toPublicWithAmbiguity(organizationId, entry),
        changed: false,
      };
      }

      const updated = await tx.reputationEntry.update({
        where: { id },
        data: {
          banStatus: "NONE",
          bannedUntil: null,
          bannedAt: null,
          banReason: null,
          isManualBan: false,
          ...(input.resetScore
            ? { score: 1, failedChecksCount: 0, lastFailedAt: null }
            : {
                score: Math.min(entry.score, policy.permanentBanScore - 1),
                failedChecksCount: Math.min(
                  entry.failedChecksCount,
                  Math.max(0, policy.autoBanAfterFails - 1),
                ),
              }),
        },
      });

      await this.writeAudit(
        tx,
        organizationId,
        "تم رفع الحظر",
        `${actor.email ?? "مستخدم"} رفع الحظر عن ${entryIdentityLabel(entry)}`,
        {
          action: "UNBAN",
          reputationEntryId: id,
          identityType: entry.identityType,
          identityHash: entry.identityHash,
          subjectKey: entry.subjectKey,
          deviceId: entry.deviceId,
          sessionId: entry.sessionId,
          deviceFingerprint: entry.deviceFingerprint,
          previousBanStatus: entry.banStatus,
          resetScore: input.resetScore,
          reason: input.reason ?? null,
          byUserId: actor.userId,
          byEmail: actor.email ?? null,
        },
      );

      return {
        entry: await this.toPublicWithAmbiguity(organizationId, updated),
        changed: true,
      };
    });

    if (outcome.changed) {
      this.emitReputationUpdate(toRealtimePayload(outcome.entry, "unban"));
    }

    return outcome;
  }

  async setAllowlist(
    organizationId: string,
    id: string,
    input: AllowlistInput,
    actor: ReputationActor,
  ): Promise<ManualActionResult> {
    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      const entry = await this.findOwned(tx, organizationId, id);

      if (!isIdentityBackedEntry(entry)) {
        throw new ReputationServiceError(
          "Legacy IP-only records are read-only history and cannot be added to the allowlist.",
          409,
          "LEGACY_IP_ENTRY",
        );
      }

      if (entry.isAllowlisted === input.enabled) {
        return {
        entry: await this.toPublicWithAmbiguity(organizationId, entry),
        changed: false,
      };
      }

      const updated = await tx.reputationEntry.update({
        where: { id },
        data: input.enabled
          ? {
              isAllowlisted: true,
              banStatus: "NONE",
              bannedUntil: null,
              bannedAt: null,
              banReason: null,
              isManualBan: false,
            }
          : { isAllowlisted: false },
      });

      await this.writeAudit(
        tx,
        organizationId,
        input.enabled ? "تمت إضافة جهاز موثوق" : "تم إلغاء الثقة في جهاز",
        `${actor.email ?? "مستخدم"} ${input.enabled ? "وثّق" : "ألغى توثيق"} ${entryIdentityLabel(entry)}`,
        {
          action: input.enabled ? "ALLOWLIST_ON" : "ALLOWLIST_OFF",
          reputationEntryId: id,
          identityType: entry.identityType,
          identityHash: entry.identityHash,
          subjectKey: entry.subjectKey,
          deviceId: entry.deviceId,
          sessionId: entry.sessionId,
          deviceFingerprint: entry.deviceFingerprint,
          reason: input.reason ?? null,
          byUserId: actor.userId,
          byEmail: actor.email ?? null,
        },
      );

      return {
        entry: await this.toPublicWithAmbiguity(organizationId, updated),
        changed: true,
      };
    });

    if (outcome.changed) {
      this.emitReputationUpdate(toRealtimePayload(outcome.entry, "allowlist"));
    }

    return outcome;
  }

  async resetReputation(
    organizationId: string,
    id: string,
    input: ResetReputationInput,
    actor: ReputationActor,
  ): Promise<ManualActionResult> {
    const outcome = await this.fastify.prisma.$transaction(async (tx) => {
      const entry = await this.findOwned(tx, organizationId, id);

      const updated = await tx.reputationEntry.update({
        where: { id },
        data: {
          score: 1,
          failedChecksCount: 0,
          lastFailedAt: null,
          banStatus: "NONE",
          bannedUntil: null,
          bannedAt: null,
          banReason: null,
          isManualBan: false,
          isKnownBotnet: false,
        },
      });

      await this.writeAudit(
        tx,
        organizationId,
        "تم تصفير سمعة جهاز",
        `${actor.email ?? "مستخدم"} صفّر سمعة ${entryIdentityLabel(entry)}`,
        {
          action: "RESET",
          reputationEntryId: id,
          identityType: entry.identityType,
          identityHash: entry.identityHash,
          subjectKey: entry.subjectKey,
          deviceId: entry.deviceId,
          sessionId: entry.sessionId,
          deviceFingerprint: entry.deviceFingerprint,
          scoreBefore: entry.score,
          reason: input.reason ?? null,
          byUserId: actor.userId,
          byEmail: actor.email ?? null,
        },
      );

      return {
        entry: await this.toPublicWithAmbiguity(organizationId, updated),
        changed: true,
      };
    });

    if (outcome.changed) {
      this.emitReputationUpdate(toRealtimePayload(outcome.entry, "reset"));
    }

    return outcome;
  }

  // ================================================================
  // Gateway: LOOKUP
  // ================================================================

  async lookup(query: LookupReputationQuery): Promise<LookupReputationResult> {
    await this.assertOrgActiveCached(query.organizationId);

    const db = this.fastify.prisma;
    const now = new Date();

    const target = await resolveIdentityTarget(db, query.organizationId, query, {
      allowCreateSubject: false,
    });
    let chosen = target.entry;

    if (!chosen || !isIdentityBackedEntry(chosen)) {
      return {
        found: false,
        matchedBy: null,
        matchedIdentity: null,
        subject: null,
        entry: null,
        effective: {
          score: 1,
          scoreBand: "CLEAN",
          banStatus: "NONE",
          isCurrentlyBanned: false,
          bannedUntil: null,
          minutesLeftOnBan: null,
          isAllowlisted: false,
          isManualBan: false,
          isKnownBotnet: false,
          failedChecksCount: 0,
          reputationRiskPoints: 0,
        },
      };
    }

    const matchedBy = target.matchedBy;
    const matchedHash = target.matchedHash;
    const matchedIdentity: ReputationSubjectRef | null =
      matchedBy && matchedHash && chosen.subjectKey
        ? {
            identityType: matchedBy,
            identityHash: matchedHash,
            subjectKey: chosen.subjectKey,
            deviceId: chosen.deviceId ?? null,
            sessionId: chosen.sessionId ?? null,
            deviceFingerprint: chosen.deviceFingerprint ?? null,
            legacyIpOnly: false,
          }
        : toSubjectRef(chosen);

    if (
      chosen.banStatus === "TEMPORARY" &&
      !resolveEffectiveBan(chosen.banStatus, chosen.bannedUntil, now)
        .isCurrentlyBanned
    ) {
      await db.reputationEntry.updateMany({
        where: {
          id: chosen.id,
          banStatus: "TEMPORARY",
          OR: [{ bannedUntil: null }, { bannedUntil: { lte: now } }],
        },
        data: {
          banStatus: "NONE",
          bannedUntil: null,
          bannedAt: null,
          banReason: null,
          isManualBan: false,
        },
      });
      chosen = { ...chosen, banStatus: "NONE", bannedUntil: null };
    }

    const decay = computeDecay(chosen, now);
    const effectiveScore = Math.max(1, chosen.score - decay.scorePoints);

    const ban = chosen.isAllowlisted
      ? {
          banStatusEffective: "NONE" as BanStatus,
          isCurrentlyBanned: false,
          minutesLeftOnBan: null,
        }
      : resolveEffectiveBan(chosen.banStatus, chosen.bannedUntil, now);

    return {
      found: true,
      matchedBy,
      matchedIdentity,
      subject: toSubjectRef(chosen),
      entry: await this.toPublicWithAmbiguity(query.organizationId, chosen),
      effective: {
        score: effectiveScore,
        scoreBand: getScoreBand(effectiveScore),
        banStatus: ban.banStatusEffective,
        isCurrentlyBanned: ban.isCurrentlyBanned,
        bannedUntil:
          ban.banStatusEffective === "TEMPORARY"
            ? (chosen.bannedUntil?.toISOString() ?? null)
            : null,
        minutesLeftOnBan: ban.minutesLeftOnBan,
        isAllowlisted: chosen.isAllowlisted,
        isManualBan: chosen.isManualBan,
        isKnownBotnet: chosen.isKnownBotnet,
        failedChecksCount: decay.failedAfter,
        reputationRiskPoints: chosen.isAllowlisted
          ? 0
          : reputationRiskPoints(effectiveScore),
      },
    };
  }

  // ================================================================
  // Gateway: APPLY
  // ================================================================

  async apply(input: ApplyReputationInput): Promise<ApplyReputationResult> {
    return this.applyWithCache(input, new Map());
  }

  async applyBatch(
    input: ApplyReputationBatchInput,
  ): Promise<ApplyReputationBatchResult> {
    const cache = new Map<string, OrgContext>();
    const results: ApplyReputationBatchResult["results"] = [];
    let succeeded = 0;
    let newlyBanned = 0;

    for (const [index, report] of input.reports.entries()) {
      try {
        const result = await this.applyWithCache(report, cache);
        results.push({ index, ok: true, result });
        succeeded++;
        if (result.change?.newlyBanned) newlyBanned++;
      } catch (error) {
        if (error instanceof ReputationServiceError) {
          results.push({
            index,
            ok: false,
            code: error.code,
            message: error.message,
          });
        } else {
          this.fastify.log.error(
            { err: error, index },
            "Reputation batch item failed",
          );
          results.push({
            index,
            ok: false,
            code: "INTERNAL_ERROR",
            message: "Internal error",
          });
        }
      }
    }

    return {
      results,
      summary: {
        total: input.reports.length,
        succeeded,
        failed: input.reports.length - succeeded,
        newlyBanned,
      },
    };
  }

  private async applyWithCache(
    input: ApplyReputationInput,
    cache: Map<string, OrgContext>,
  ): Promise<ApplyReputationResult> {
    const { organizationId } = input;
    const nowMs = Date.now();

    const ctx = await this.getOrgContext(organizationId, cache);

    if (input.serverId) {
      const server = await this.fastify.prisma.server.findFirst({
        where: { id: input.serverId, organizationId },
        select: { id: true },
      });

      if (!server) {
        throw new ReputationServiceError(
          "السيرفر غير موجود أو لا ينتمي لهذه المؤسسة",
          404,
          "SERVER_NOT_FOUND",
        );
      }
    }

    const idemKey = input.idempotencyKey
      ? `${organizationId}:${input.idempotencyKey}`
      : null;

    if (idemKey && isFresh(idempotencySeen, idemKey, nowMs)) {
      const target = await resolveIdentityTarget(
        this.fastify.prisma,
        organizationId,
        input,
        { allowCreateSubject: false },
      );
      const existing =
        target.entry && isIdentityBackedEntry(target.entry)
          ? target.entry
          : null;

      return {
        applied: false,
        entry: existing
          ? await this.toPublicWithAmbiguity(organizationId, existing)
          : null,
        change: null,
      };
    }

    const { result, marks } = await this.runSerializable((tx) =>
      this.applyInTransaction(tx, input, ctx.policy),
    );

    for (const mark of marks) signalSeen.set(mark.key, mark.expiresAt);
    if (idemKey) idempotencySeen.set(idemKey, nowMs + IDEMPOTENCY_TTL_MS);
    prune(signalSeen, nowMs);
    prune(idempotencySeen, nowMs);

    // بعد الـ commit فقط
    this.maybeEmitAfterApply(result);

    return result;
  }

  private async applyInTransaction(
    tx: Prisma.TransactionClient,
    input: ApplyReputationInput,
    policy: PolicySnapshot,
  ): Promise<{
    result: ApplyReputationResult;
    marks: Array<{ key: string; expiresAt: number }>;
  }> {
    const { organizationId } = input;
    const now = new Date();
    const nowMs = now.getTime();
    const marks: Array<{ key: string; expiresAt: number }> = [];

    // Resolve canonical org-scoped identity. No IP fallback, no legacy IP rows,
    // no shared TLS subject, and no merge of established Device IDs.
    const target = await resolveIdentityTarget(tx, organizationId, input, {
      allowCreateSubject: true,
    });
    if (
      !target.identityType ||
      !target.identityHash ||
      !target.subjectKey ||
      target.ambiguousFingerprint
    ) {
      return {
        result: { applied: false, entry: null, change: null },
        marks: [],
      };
    }
    const identityType = target.identityType;
    const identityHash = target.identityHash;
    const subjectKey = target.subjectKey;
    const existing =
      target.entry && isIdentityBackedEntry(target.entry)
        ? target.entry
        : null;

    const candidates: SignalInput[] = mergeSignals(input.signals);

    if (input.challenge) {
      candidates.push({
        type: input.challenge.passed ? "CHALLENGE_PASSED" : "CHALLENGE_FAILED",
        severity: "MEDIUM",
        confidence: 1,
        count: 1,
      });
    }

    const accepted: SignalInput[] = [];
    const dedupedTypes: SignalType[] = [];

    // أدلة الشبكة/الـ IP فقط لا تُعدّل سمعة الجهاز الدائمة ولا تُنشئ حظرًا له.
    // (حماية إساءة الشبكة المستقلة في الـ Gateway تظل قائمة ومنفصلة.)
    if (isNetworkOnlyEvidence(candidates, input.challenge)) {
      return {
        result: { applied: false, entry: null, change: null },
        marks: [],
      };
    }

    for (const signal of candidates) {
      const def: SignalDefinition = SIGNAL_CATALOG[signal.type];
      const key = `${organizationId}:${subjectKey}:${signal.type}`;

      if (def.dedupeWindowSec > 0) {
        if (isFresh(signalSeen, key, nowMs)) {
          dedupedTypes.push(signal.type);
          continue;
        }
        marks.push({
          key,
          expiresAt: nowMs + def.dedupeWindowSec * 1000,
        });
      }

      accepted.push(signal);
    }

    const rawBase = pointsFromSignals(accepted).raw;

    if (!existing && rawBase <= 0) {
      return {
        result: { applied: false, entry: null, change: null },
        marks: [],
      };
    }

    const enrichment = this.buildEnrichment(input);

    if (existing?.isAllowlisted) {
      const saved = await tx.reputationEntry.update({
        where: { id: existing.id },
        data: {
          lastSeenAt: now,
          totalRequests: existing.totalRequests + input.requestCount,
          ...(input.challenge?.passed && {
            successfulChecks: existing.successfulChecks + 1,
          }),
          ...enrichment,
        },
      });

      await this.logChallenge(tx, input, saved.id);

      return {
        result: {
          applied: true,
          entry: await this.toPublicWithAmbiguity(organizationId, saved),
          change: {
            scoreBefore: existing.score,
            scoreAfter: existing.score,
            pointsRaw: 0,
            pointsApplied: 0,
            decayApplied: 0,
            failedChecksBefore: existing.failedChecksCount,
            failedChecksAfter: existing.failedChecksCount,
            banStatusBefore: "NONE",
            banStatusAfter: "NONE",
            newlyBanned: false,
            banType: null,
            signals: [],
          },
        },
        marks: [],
      };
    }

    let scoreBase = 1;
    let failedBase = 0;
    const decay = existing ? computeDecay(existing, now) : null;

    if (existing) {
      scoreBase = existing.score - (decay?.scorePoints ?? 0);
      failedBase = decay?.failedAfter ?? existing.failedChecksCount;
    }

    const factor = rawBase > 0 ? repeatOffenderFactor(failedBase) : 1;
    const pointsRaw = round2(pointsFromSignals(accepted).raw * factor);

    const pointsApplied = Math.round(
      Math.min(
        REPUTATION_TUNING.MAX_POINTS_PER_REPORT,
        Math.max(REPUTATION_TUNING.MIN_POINTS_PER_REPORT, pointsRaw),
      ),
    );

    const negativeEvidence = pointsApplied > 0 || pointsRaw > 0;

    const failedSignals = accepted.filter(
      (s) =>
        (SIGNAL_CATALOG[s.type] as SignalDefinition).countsAsFailedCheck &&
        computeSignalPoints(s) > 0,
    ).length;

    const failedInc = Math.min(MAX_FAILED_PER_REPORT, failedSignals);
    const failedAfter = failedBase + failedInc;
    const successInc = accepted.some((s) => s.type === "CHALLENGE_PASSED")
      ? 1
      : 0;

    const scoreBefore = existing?.score ?? 1;
    const scoreAfter = clampScore(scoreBase + pointsApplied);

    const banBefore = existing
      ? resolveEffectiveBan(existing.banStatus, existing.bannedUntil, now)
      : null;

    let banStatus: BanStatus = banBefore?.banStatusEffective ?? "NONE";
    let bannedUntil: Date | null =
      banStatus === "TEMPORARY" ? (existing?.bannedUntil ?? null) : null;
    let bannedAt: Date | null =
      banStatus !== "NONE" ? (existing?.bannedAt ?? null) : null;
    let banReason: string | null =
      banStatus !== "NONE" ? (existing?.banReason ?? null) : null;
    let isManualBan =
      banStatus !== "NONE" ? (existing?.isManualBan ?? false) : false;

    const reasonText = describeSignals(accepted);
    const hardLimitHit = accepted.some(
      (s) => s.type === "HARD_LIMIT_EXCEEDED" && computeSignalPoints(s) > 0,
    );
    const tlsOnlyEvidence = isTlsOnlyEvidence(accepted, input.challenge);
    // هوية جلسة معزولة لا تتحول تلقائيًا إلى حظر جهاز دائم:
    // الجلسة ليست جهازًا دائمًا، والحظر الدائم يجب أن يتبع هوية جهاز موثّقة.
    const sessionOnlySubject = identityType === "SESSION_ID";

    if (banStatus !== "PERMANENT" && negativeEvidence) {
      // TLS-only evidence may raise score/risk, but must NEVER create a
      // permanent device ban by itself.
      if (
        scoreAfter >= policy.permanentBanScore &&
        !tlsOnlyEvidence &&
        !sessionOnlySubject
      ) {
        banStatus = "PERMANENT";
        bannedUntil = null;
        bannedAt = now;
        banReason = `سمعة حرجة (${scoreAfter}/10): ${reasonText}`;
        isManualBan = false;
      } else if (!isManualBan) {
        // autoBanAfterFails = 0 means disabled.
        const failTrigger =
          policy.autoBanAfterFails > 0 &&
          failedInc > 0 &&
          failedAfter >= policy.autoBanAfterFails;
        const limitTrigger = hardLimitHit && policy.banOnMaxRequests;

        if (failTrigger || limitTrigger) {
          const until = new Date(nowMs + policy.temporaryBanMinutes * 60_000);

          if (banStatus === "TEMPORARY") {
            if (!bannedUntil || until > bannedUntil) bannedUntil = until;
          } else {
            banStatus = "TEMPORARY";
            bannedUntil = until;
            bannedAt = now;
            banReason = limitTrigger
              ? "تجاوز الحد الأقصى للطلبات"
              : `فشل ${failedAfter} اختبار: ${reasonText}`;
          }
        }
      }
    }

    const wasBanned = banBefore?.isCurrentlyBanned ?? false;
    const newlyBanned = !wasBanned && banStatus !== "NONE";

    const knownBotnet =
      accepted.some((s) => s.type === "KNOWN_BOTNET") && pointsApplied > 0;

    const lastFailedAt = negativeEvidence ? now : (decay?.anchor ?? undefined);

    const identityFields = {
      identityType,
      identityHash,
      subjectKey,
      deviceId:
        identityType === "DEVICE_ID"
          ? identityHash
          : (input.deviceId ?? existing?.deviceId ?? null),
      sessionId:
        identityType === "SESSION_ID"
          ? identityHash
          : (input.sessionId ?? existing?.sessionId ?? null),
      deviceFingerprint:
        input.deviceFingerprint ??
        (identityType === "DEVICE_FINGERPRINT" ? identityHash : null),
    };

    const data = {
      score: scoreAfter,
      failedChecksCount: failedAfter,
      successfulChecks: (existing?.successfulChecks ?? 0) + successInc,
      totalRequests: (existing?.totalRequests ?? 0) + input.requestCount,
      banStatus,
      bannedUntil,
      bannedAt,
      banReason,
      isManualBan,
      lastSeenAt: now,
      ...(lastFailedAt && { lastFailedAt }),
      ...(knownBotnet && { isKnownBotnet: true }),
      ...enrichment,
      ...(existing ? {} : identityFields),
    };

    const saved = existing
      ? await tx.reputationEntry.update({
          where: { id: existing.id },
          data,
        })
      : await tx.reputationEntry.create({
          data: {
            organizationId,
            ipAddress: "",
            firstSeenAt: now,
            ...data,
            ...identityFields,
          },
        });

    await this.logChallenge(tx, input, saved.id);

    const subjectLabel = entryIdentityLabel(identityFields);
    const subjectMetadata = {
      reputationEntryId: saved.id,
      identityType,
      identityHash,
      subjectKey,
      deviceId: identityFields.deviceId,
      sessionId: identityFields.sessionId,
      deviceFingerprint: identityFields.deviceFingerprint,
    };

    if (newlyBanned) {
      await tx.notification.create({
        data: {
          organizationId,
          type: "NEW_BLOCK",
          title:
            banStatus === "PERMANENT" ? "حظر دائم تلقائي" : "حظر مؤقت تلقائي",
          message: `تم حظر ${subjectLabel}: ${banReason ?? reasonText}`,
          severity: banStatus === "PERMANENT" ? 4 : 3,
          metadata: {
            ...subjectMetadata,
            banType: banStatus,
            bannedUntil: bannedUntil?.toISOString() ?? null,
            score: scoreAfter,
            failedChecks: failedAfter,
            signals: accepted.map((s) => s.type),
          } as Prisma.InputJsonObject,
        },
      });
    } else if (scoreAfter >= CRITICAL_SCORE && scoreBefore < CRITICAL_SCORE) {
      await tx.notification.create({
        data: {
          organizationId,
          type: "CRITICAL_REPUTATION",
          title: "سمعة حرجة لمصدر مشبوه",
          message: `سمعة ${subjectLabel} وصلت ${scoreAfter}/10: ${reasonText}`,
          severity: 4,
          metadata: {
            ...subjectMetadata,
            score: scoreAfter,
            signals: accepted.map((s) => s.type),
          } as Prisma.InputJsonObject,
        },
      });
    }

    const signals: AppliedSignalResult[] = [
      ...accepted.map((s) => ({
        type: s.type,
        points: round2(
          computeSignalPoints(s) * (computeSignalPoints(s) > 0 ? factor : 1),
        ),
        deduped: false,
      })),
      ...dedupedTypes.map((type) => ({
        type,
        points: 0,
        deduped: true,
      })),
    ];

    return {
      result: {
        applied: true,
        entry: toPublic(saved),
        change: {
          scoreBefore,
          scoreAfter,
          pointsRaw,
          pointsApplied,
          decayApplied: decay?.scorePoints ?? 0,
          failedChecksBefore: existing?.failedChecksCount ?? 0,
          failedChecksAfter: failedAfter,
          banStatusBefore: banBefore?.banStatusEffective ?? "NONE",
          banStatusAfter: banStatus,
          newlyBanned,
          banType: banStatus === "NONE" ? null : banStatus,
          signals,
        },
      },
      marks,
    };
  }

  private buildEnrichment(input: ApplyReputationInput) {
    // Identity references are canonical subject attributes, not enrichment
    // metadata. They are written only when a subject is created so an incoming
    // request can never merge established Device IDs or attach unrelated
    // session/fingerprint references to an existing subject.
    return {
      ...(input.ja3Fingerprint && { ja3Fingerprint: input.ja3Fingerprint }),
      ...(input.ja4Fingerprint && { ja4Fingerprint: input.ja4Fingerprint }),
      ...(input.countryCode && { countryCode: input.countryCode }),
      ...(input.asn !== undefined && { asn: input.asn }),
      ...(input.asOrg && { asOrg: input.asOrg }),
      ...(input.ipType && { ipType: input.ipType }),
      ...(input.lastPath && { lastPath: input.lastPath }),
      ...(input.lastUserAgent && { lastUserAgent: input.lastUserAgent }),
      ...(input.avgRequestRate !== undefined && {
        avgRequestRate: input.avgRequestRate,
      }),
    };
  }

  private async logChallenge(
    tx: Prisma.TransactionClient,
    input: ApplyReputationInput,
    reputationEntryId: string,
  ) {
    if (!input.challenge) return;

    await tx.challengeLog.create({
      data: {
        challengeType: input.challenge.type,
        passed: input.challenge.passed,
        durationMs: input.challenge.durationMs ?? null,
        failureReason: input.challenge.passed
          ? null
          : (input.challenge.failureReason ?? null),
        reputationEntryId,
        serverId: input.serverId ?? null,
        organizationId: input.organizationId,
      },
    });
  }

  // ================================================================
  // Gateway: مزامنة الحظر
  // ================================================================

  /**
   * مصدر دائم لحالة التباس بصمات الأجهزة.
   *
   * البصمة "ملتبسة" = مرتبطة بأكثر من هوية جهاز مستقلة (DEVICE_ID) داخل نفس
   * المؤسسة. هذه المعلومة مشتقة من PostgreSQL، فهي تنجو من فقدان حالة Redis
   * بعد إعادة التشغيل، وتسمح للـ Gateway بفرض القرار دون انتظار حركة مرور
   * جديدة تعيد بناء حالته المحلية.
   *
   * لا تُستخدم أبدًا لدمج subjects ولا لنقل سمعة ولا لتخمين ملكية سجلات IP.
   */
  async listAmbiguousFingerprintsForGateway(
    query: GatewayFingerprintAmbiguityQuery,
  ): Promise<GatewayFingerprintAmbiguityResult> {
    const serverTime = new Date();

    // أزواج (بصمة، هوية جهاز) متمايزة، مقصورة على subjects من نوع DEVICE_ID.
    const rows = await this.fastify.prisma.reputationEntry.findMany({
      where: {
        organization: { isActive: true },
        identityType: "DEVICE_ID",
        deviceId: { not: null },
        deviceFingerprint: { not: null },
        ...(query.organizationId && {
          organizationId: query.organizationId,
        }),
      },
      select: {
        organizationId: true,
        deviceFingerprint: true,
        deviceId: true,
      },
      distinct: ["organizationId", "deviceFingerprint", "deviceId"],
    });

    const byFingerprint = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.deviceFingerprint || !row.deviceId) continue;
      const key = `${row.organizationId}\u0000${row.deviceFingerprint}`;
      const set = byFingerprint.get(key) ?? new Set<string>();
      set.add(row.deviceId);
      byFingerprint.set(key, set);
    }

    const items: FingerprintAmbiguityItem[] = [];
    for (const [key, deviceIds] of byFingerprint) {
      if (deviceIds.size < 2) continue;
      const [organizationId, deviceFingerprint] = key.split("\u0000");
      if (!organizationId || !deviceFingerprint) continue;
      items.push({
        organizationId,
        deviceFingerprint,
        distinctDeviceIds: deviceIds.size,
      });
    }

    // ترتيب حتمي للاستجابة
    items.sort(
      (a, b) =>
        a.organizationId.localeCompare(b.organizationId) ||
        a.deviceFingerprint.localeCompare(b.deviceFingerprint),
    );

    const truncated = items.length > query.limit;
    return {
      items: truncated ? items.slice(0, query.limit) : items,
      truncated,
      serverTime: serverTime.toISOString(),
    };
  }

  async listBansForGateway(
    query: GatewayBansQuery,
  ): Promise<GatewayBansListResult> {
    const serverTime = new Date();

    // Identity-backed rows only. Legacy IP-only rows stay readable in the
    // dashboard but are never converted or synced to Gateway identity bans.
    const where: Prisma.ReputationEntryWhereInput = {
      organization: { isActive: true },
      identityType: { not: null },
      identityHash: { not: null },
      subjectKey: { not: null },
      ...(query.organizationId && {
        organizationId: query.organizationId,
      }),
      ...(query.updatedSince
        ? { updatedAt: { gt: new Date(query.updatedSince) } }
        : {
            OR: [
              { banStatus: "PERMANENT" },
              {
                banStatus: "TEMPORARY",
                bannedUntil: { gt: serverTime },
              },
              { isAllowlisted: true },
            ],
          }),
    };

    const rows = await this.fastify.prisma.reputationEntry.findMany({
      where,
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: query.limit + 1,
      ...(query.cursor && { cursor: { id: query.cursor }, skip: 1 }),
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;

    const bans: GatewayBanItem[] = page.map((entry) => ({
      id: entry.id,
      organizationId: entry.organizationId,
      ipAddress: entry.ipAddress || null,
      deviceId: entry.deviceId ?? null,
      sessionId: entry.sessionId ?? null,
      deviceFingerprint: entry.deviceFingerprint,
      ja3Fingerprint: entry.ja3Fingerprint,
      ja4Fingerprint: entry.ja4Fingerprint,
      banStatus: entry.banStatus,
      bannedUntil: entry.bannedUntil?.toISOString() ?? null,
      isAllowlisted: entry.isAllowlisted,
      updatedAt: entry.updatedAt.toISOString(),
    }));

    return {
      bans,
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
      serverTime: serverTime.toISOString(),
    };
  }
}
