// frontend/src/services/reputationService.ts
// ==================================================================
// FALVEX - Reputation Service (Dashboard APIs only)
// مربوط بـ backend/modules/reputation (reputation.routes.ts)
//
//   GET  /reputation                → { success, data[], pagination }
//   GET  /reputation/stats          → { success, data: stats }
//   GET  /reputation/:id            → { success, data }
//   GET  /reputation/:id/challenges → { success, data[], pagination }
//   POST /reputation/:id/ban        → { type, minutes?, reason }      (OWNER/ADMIN/ANALYST)
//   POST /reputation/:id/unban      → { reason?, resetScore? }        (OWNER/ADMIN/ANALYST)
//   POST /reputation/:id/allowlist  → { enabled, reason? }            (OWNER/ADMIN/ANALYST)
//   POST /reputation/:id/reset      → { confirm: true, reason? }      (OWNER/ADMIN/ANALYST)
//
// قواعد عقد مهمة:
//   - organizationId بييجي من JWT في الباك، ومبنبعتهوش من هنا.
//   - Dashboard APIs بترجّع Raw Stored Values (مفيش Decay هنا).
//   - Internal Gateway APIs مش بتتستدعى من المتصفح نهائيًا.
//   - Socket payload (20 حقل) مش Full ReputationEntryPublic؛ مجرد إشارة
//     لإعادة جلب البيانات من REST.
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { BanStatus, IpType, Pagination } from "./types";

// ------------------------------------------------------------------
// Enums / Unions
// ------------------------------------------------------------------

export type ScoreBand = "CLEAN" | "LOW" | "ELEVATED" | "HIGH" | "CRITICAL";

export const SCORE_BANDS: ScoreBand[] = [
  "CLEAN",
  "LOW",
  "ELEVATED",
  "HIGH",
  "CRITICAL",
];

export type ReputationIdentityType =
  | "DEVICE_ID"
  | "DEVICE_FINGERPRINT"
  | "SESSION_ID"
  // Legacy يظهر في الـPublic Response فقط ولا يُستخدم لإنشاء سجلات جديدة
  | "LEGACY_IP";

export const IDENTITY_TYPES: ReputationIdentityType[] = [
  "DEVICE_ID",
  "DEVICE_FINGERPRINT",
  "SESSION_ID",
  "LEGACY_IP",
];

// ------------------------------------------------------------------
// ReputationEntryPublic — 37 حقلًا كما يرجعها الـBackend
// ------------------------------------------------------------------

export interface ReputationEntryPublic {
  id: string;
  organizationId: string;
  /** Network metadata فقط؛ قد تكون "" في السجلات الجديدة */
  ipAddress: string;
  identityType: ReputationIdentityType | null;
  identityHash: string | null;
  subjectKey: string | null;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  isLegacyIpOnly: boolean;
  /** null = غير محسوبة/غير متاحة (مش false) */
  fingerprintAmbiguous: boolean | null;
  ja3Fingerprint: string | null;
  ja4Fingerprint: string | null;
  countryCode: string | null;
  asn: number | null;
  asOrg: string | null;
  ipType: IpType;
  /** Raw stored score (1–10) */
  score: number;
  scoreBand: ScoreBand;
  /** Raw stored ban status */
  banStatus: BanStatus;
  bannedUntil: string | null;
  bannedAt: string | null;
  banReason: string | null;
  isManualBan: boolean;
  isAllowlisted: boolean;
  failedChecksCount: number;
  successfulChecks: number;
  totalRequests: number;
  lastFailedAt: string | null;
  lastPath: string | null;
  lastUserAgent: string | null;
  avgRequestRate: number | null;
  isKnownBotnet: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

/** Alias مختصر للاستخدام الداخلي */
export type ReputationEntry = ReputationEntryPublic;

// ------------------------------------------------------------------
// Stats
// ------------------------------------------------------------------

export interface ReputationStatsResult {
  total: number;
  byBanStatus: Record<BanStatus, number>;
  byBand: Record<ScoreBand, number>;
  allowlisted: number;
  knownBotnets: number;
}

export type ReputationStats = ReputationStatsResult;

// ------------------------------------------------------------------
// Challenge History
// ------------------------------------------------------------------

export interface ChallengeLogPublic {
  id: string;
  challengeType: string;
  passed: boolean;
  durationMs: number | null;
  failureReason: string | null;
  serverId: string | null;
  createdAt: string;
}

export type ChallengeLog = ChallengeLogPublic;

export interface ReputationChallengesQuery {
  page?: number;
  limit?: number;
  passed?: boolean;
}

// ------------------------------------------------------------------
// Query / Sorting
// ------------------------------------------------------------------

export type ReputationSortBy =
  | "score"
  | "lastSeenAt"
  | "firstSeenAt"
  | "failedChecksCount"
  | "totalRequests"
  | "bannedUntil"
  | "createdAt";

export const REPUTATION_SORT_FIELDS: ReputationSortBy[] = [
  "score",
  "lastSeenAt",
  "firstSeenAt",
  "failedChecksCount",
  "totalRequests",
  "bannedUntil",
  "createdAt",
];

export type ReputationSortOrder = "asc" | "desc";

export interface ReputationQuery {
  page?: number;
  limit?: number;
  banStatus?: BanStatus;
  ipType?: IpType;
  /** حرفان ASCII، يتم تحويلهما Uppercase */
  countryCode?: string;
  asn?: number;
  minScore?: number; // 1..10
  maxScore?: number; // 1..10
  isAllowlisted?: boolean;
  isManualBan?: boolean;
  isKnownBotnet?: boolean;
  search?: string;
  lastSeenAfter?: string;
  lastSeenBefore?: string;
  sortBy?: ReputationSortBy;
  sortOrder?: ReputationSortOrder;
}

export interface ReputationListResult {
  data: ReputationEntryPublic[];
  pagination: Pagination;
}

// ------------------------------------------------------------------
// Mutation inputs / results
// ------------------------------------------------------------------

export type BanInput =
  | { type: "TEMPORARY"; minutes: number; reason: string }
  | { type: "PERMANENT"; reason: string };

export interface UnbanInput {
  reason?: string;
  resetScore?: boolean;
}

export interface AllowlistInput {
  enabled: boolean;
  reason?: string;
}

export interface ResetInput {
  reason?: string;
}

export interface ActionResult {
  message: string;
  entry: ReputationEntryPublic;
  /** في الـban مش موجود في الـResponse؛ في unban/allowlist بيكون boolean */
  changed: boolean | undefined;
}

// ------------------------------------------------------------------
// Realtime payload (20 حقلًا — مش Full Entry)
// ------------------------------------------------------------------

export type ReputationRealtimeAction =
  | "manual_ban"
  | "unban"
  | "allowlist"
  | "reset"
  | "auto_ban"
  | "escalated"
  | "critical_score"
  | "updated";

export const REPUTATION_REALTIME_ACTIONS: ReputationRealtimeAction[] = [
  "manual_ban",
  "unban",
  "allowlist",
  "reset",
  "auto_ban",
  "escalated",
  "critical_score",
  "updated",
];

export interface ReputationRealtimePayload {
  id: string;
  organizationId: string;
  ipAddress: string;
  identityType: ReputationIdentityType | null;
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
  action: ReputationRealtimeAction;
  updatedAt: string;
}

const BAN_STATUSES: BanStatus[] = ["NONE", "TEMPORARY", "PERMANENT"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** حماية: نتحقق من شكل الـSocket payload قبل التعامل معاه كإشارة تحديث */
export function isReputationRealtimePayload(
  value: unknown,
): value is ReputationRealtimePayload {
  if (!isRecord(value)) return false;

  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (
    typeof value.organizationId !== "string" ||
    value.organizationId.length === 0
  ) {
    return false;
  }
  if (typeof value.ipAddress !== "string") return false;
  if (
    value.identityType !== null &&
    !IDENTITY_TYPES.includes(value.identityType as ReputationIdentityType)
  ) {
    return false;
  }
  if (
    !isNullableString(value.identityHash) ||
    !isNullableString(value.subjectKey) ||
    !isNullableString(value.deviceId) ||
    !isNullableString(value.sessionId) ||
    !isNullableString(value.deviceFingerprint) ||
    !isNullableString(value.bannedUntil)
  ) {
    return false;
  }
  if (
    typeof value.isLegacyIpOnly !== "boolean" ||
    typeof value.score !== "number" ||
    typeof value.scoreBand !== "string" ||
    !SCORE_BANDS.includes(value.scoreBand as ScoreBand) ||
    typeof value.banStatus !== "string" ||
    !BAN_STATUSES.includes(value.banStatus as BanStatus) ||
    typeof value.isAllowlisted !== "boolean" ||
    typeof value.isManualBan !== "boolean" ||
    typeof value.isKnownBotnet !== "boolean" ||
    typeof value.failedChecksCount !== "number" ||
    typeof value.action !== "string" ||
    !REPUTATION_REALTIME_ACTIONS.includes(
      value.action as ReputationRealtimeAction,
    ) ||
    typeof value.updatedAt !== "string"
  ) {
    return false;
  }

  return true;
}

// ------------------------------------------------------------------
// Reads
// ------------------------------------------------------------------

export async function listReputation(
  query: ReputationQuery = {},
): Promise<ReputationListResult> {
  const { data } = await api.get<{
    success: boolean;
    data: ReputationEntryPublic[];
    pagination: Pagination;
  }>("/reputation", {
    params: cleanParams(query),
  });
  return { data: data.data, pagination: data.pagination };
}

export async function getReputationStats(): Promise<ReputationStatsResult> {
  const { data } = await api.get<{
    success: boolean;
    data: ReputationStatsResult;
  }>("/reputation/stats");
  return data.data;
}

export async function getReputationById(
  id: string,
): Promise<ReputationEntryPublic> {
  const { data } = await api.get<{
    success: boolean;
    data: ReputationEntryPublic;
  }>(`/reputation/${encodeURIComponent(id)}`);
  return data.data;
}

export async function listChallenges(
  id: string,
  query: ReputationChallengesQuery = {},
): Promise<{ data: ChallengeLogPublic[]; pagination: Pagination }> {
  const { data } = await api.get<{
    success: boolean;
    data: ChallengeLogPublic[];
    pagination: Pagination;
  }>(`/reputation/${encodeURIComponent(id)}/challenges`, {
    // cleanParams بيحتفظ بـ false كقيمة صالحة (مش "غياب فلتر")
    params: cleanParams(query),
  });
  return { data: data.data, pagination: data.pagination };
}

// ------------------------------------------------------------------
// Actions (OWNER / ADMIN / ANALYST)
// ------------------------------------------------------------------

async function action(path: string, body: object): Promise<ActionResult> {
  const { data } = await api.post<{
    success: boolean;
    message: string;
    data: ReputationEntryPublic;
    changed?: boolean;
  }>(path, body);
  return { message: data.message, entry: data.data, changed: data.changed };
}

function cleanOptionalReason(reason?: string): string | undefined {
  const trimmed = reason?.trim();
  return trimmed ? trimmed : undefined;
}

export const banEntry = (id: string, input: BanInput) => {
  // الباك strict schema: minutes ممنوع مع PERMANENT ومطلوب مع TEMPORARY
  const body =
    input.type === "PERMANENT"
      ? { type: "PERMANENT", reason: input.reason.trim() }
      : {
          type: "TEMPORARY",
          minutes: input.minutes,
          reason: input.reason.trim(),
        };
  return action(`/reputation/${encodeURIComponent(id)}/ban`, body);
};

export const unbanEntry = (id: string, input: UnbanInput = {}) => {
  const reason = cleanOptionalReason(input.reason);
  const body: { reason?: string; resetScore?: boolean } = {
    ...(reason && { reason }),
    ...(input.resetScore !== undefined && { resetScore: input.resetScore }),
  };
  return action(`/reputation/${encodeURIComponent(id)}/unban`, body);
};

export const setAllowlist = (id: string, input: AllowlistInput) => {
  const reason = cleanOptionalReason(input.reason);
  return action(`/reputation/${encodeURIComponent(id)}/allowlist`, {
    enabled: input.enabled,
    ...(reason && { reason }),
  });
};

export const resetEntry = (id: string, input: ResetInput = {}) => {
  const reason = cleanOptionalReason(input.reason);
  return action(`/reputation/${encodeURIComponent(id)}/reset`, {
    confirm: true,
    ...(reason && { reason }),
  });
};
