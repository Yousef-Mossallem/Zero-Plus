// frontend/src/services/eventsService.ts
// ==================================================================
// FALVEX - Events Service
// مربوط بـ backend/modules/events (events.routes.ts)
//   GET /events        → { success, events, pagination, summary }   (مفيش data wrapper)
//   GET /events/:id    → { success, data }
//
// ملاحظات مهمة من عقد الباك:
//   - organizationId بيتاخد من الـ JWT في الباك، فمبنبعتهوش من هنا أبدًا.
//   - decision في الـ Gateway يقبل MONITOR، لكن فلتر الـ decision في List
//     لا يقبل MONITOR (يرجع 400) — عشان كده EventsQuery.decision يستثنيه.
//   - Socket payload مش Full Event، ومش بديل عن GET /events/:id.
//   - Internal Gateway APIs مش بتتستدعى من المتصفح.
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { Decision, IpType, Pagination } from "./types";

// ------------------------------------------------------------------
// Types (مطابقة لعقد Events Module)
// ------------------------------------------------------------------

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "HEAD";

export type EventSortBy =
  | "createdAt"
  | "riskScore"
  | "ipAddress"
  | "decision"
  | "serverId";

export type EventSortOrder = "asc" | "desc";

/** Decision filter المدعوم في GET /events — MONITOR غير مقبول */
export type EventDecisionFilter = Exclude<Decision, "MONITOR">;

export const EVENT_DECISION_FILTERS: EventDecisionFilter[] = [
  "ALLOW",
  "RATE_LIMIT",
  "CHALLENGE",
  "BLOCK",
];

export const EVENT_SORT_FIELDS: EventSortBy[] = [
  "createdAt",
  "riskScore",
  "ipAddress",
  "decision",
  "serverId",
];

export const HTTP_METHODS: HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
];

export interface EventServerSummary {
  id: string;
  domain: string;
}

export interface SecurityEvent {
  id: string;
  createdAt: string;

  organizationId: string;
  serverId: string;

  ipAddress: string;
  path: string;
  method: HttpMethod;
  userAgent: string | null;
  referer: string | null;
  requestId: string | null;
  host: string | null;

  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  ja3Fingerprint: string | null;
  ja4Fingerprint: string | null;

  riskScore: number;
  anomalyScore: number | null;
  confidence: number | null;

  decision: Decision;
  decidedAtStage: string | null;
  reasonSummary: string | null;
  reasonDetails: Record<string, unknown> | null;
  processingTimeMs: number | null;

  surgeDetected: boolean;
  pathSensitive: boolean;
  recommendation: string | null;

  countryCode: string | null;
  asn: number | null;
  ipType: IpType | null;

  isChallenged: boolean;
  challengeType: string | null;
  challengePassed: boolean | null;

  reputationEntryId: string | null;

  /** بتظهر في List وDetail من include في الباك */
  server?: EventServerSummary | null;
}

/**
 * حقول Reputation Relation الـ15 اللي الـEvents Module بيختارها في Detail.
 *
 * ملاحظة مقصودة: مش بنفترض Values/أنواع مقيدة للحقول اللي الـModule نفسه
 * مش بيحددها (banStatus / identityType / score / bannedUntil)، فالتعامل
 * معاها في الواجهة يكون آمن ولا يحكم عليها.
 */
export interface EventReputationEntry {
  id: string;
  ipAddress: string | null;
  score: number | string | null;
  banStatus: string | null;
  ipType: IpType | string | null;
  countryCode: string | null;
  asn: number | null;
  identityType: string | null;
  identityHash: string | null;
  subjectKey: string | null;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  isManualBan: boolean | null;
  bannedUntil: string | null;
}

export interface SecurityEventDetail extends SecurityEvent {
  /** Relation موجودة في Detail فقط، وقد تكون null */
  reputationEntry: EventReputationEntry | null;
}

export interface EventsQuery {
  page?: number;
  limit?: number;
  serverId?: string;
  decision?: EventDecisionFilter;
  ipAddress?: string;
  countryCode?: string;
  ipType?: IpType;
  method?: HttpMethod;
  path?: string;
  minRiskScore?: number;
  maxRiskScore?: number;
  isChallenged?: boolean;
  challengePassed?: boolean;
  reputationEntryId?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  sortBy?: EventSortBy;
  sortOrder?: EventSortOrder;
}

export interface EventsListResponse {
  success: boolean;
  events: SecurityEvent[];
  pagination: Pagination;
  summary: {
    totalEvents: number;
    averageRiskScore: number;
  };
}

export interface EventDetailResponse {
  success: boolean;
  data: SecurityEventDetail;
}

/**
 * Real-time Socket payload (23 حقلًا) — مش Full Event.
 * مفيهوش relation server/reputationEntry ولا reasonDetails/host... etc.
 */
export interface SecurityEventRealtimePayload {
  id: string;
  organizationId: string;
  serverId: string;
  ipAddress: string;
  path: string;
  method: string;
  riskScore: number;
  anomalyScore: number | null;
  confidence: number | null;
  decision: string;
  reasonSummary: string | null;
  countryCode: string | null;
  ipType: string | null;
  isChallenged: boolean;
  challengePassed: boolean | null;
  createdAt: string;
  highlight: boolean;
  host: string | null;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  ja3Fingerprint: string | null;
  ja4Fingerprint: string | null;
}

/** فحص شكلي بسيط لـ Socket payload قبل استخدامه كإشارة تحديث */
export function isSecurityEventRealtimePayload(
  value: unknown,
): value is SecurityEventRealtimePayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.organizationId === "string" &&
    typeof v.serverId === "string" &&
    typeof v.ipAddress === "string" &&
    typeof v.path === "string" &&
    typeof v.decision === "string" &&
    typeof v.riskScore === "number" &&
    typeof v.createdAt === "string"
  );
}

// ------------------------------------------------------------------
// Calls
// ------------------------------------------------------------------

export async function getEvents(
  query: EventsQuery = {},
): Promise<EventsListResponse> {
  const { data } = await api.get<EventsListResponse>("/events", {
    params: cleanParams(query),
  });
  return data;
}

export async function getEventById(id: string): Promise<SecurityEventDetail> {
  const { data } = await api.get<EventDetailResponse>(
    `/events/${encodeURIComponent(id)}`,
  );
  return data.data;
}
