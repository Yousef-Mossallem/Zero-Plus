// frontend/src/services/behaviorService.ts
// ==================================================================
// Zero Plus - Behavior Analytics Service
// مربوط بـ backend/src/modules/behavior (behavior.routes.ts)
//   1. GET  /behavior/servers/:serverId/verification       (behavior:view)
//   2. GET  /behavior/servers/:serverId/snippet            (behavior:snippet)
//   3. POST /behavior/servers/:serverId/rotate-tracking-id (behavior:manage)
//   4. GET  /behavior/servers/:serverId/summary            (behavior:view)
//   5. GET  /behavior/servers/:serverId/trend              (behavior:view)
//   6. GET  /behavior/servers/:serverId/pages              (behavior:view)
//   7. GET  /behavior/servers/:serverId/flows              (behavior:view)
//   8. GET  /behavior/servers/:serverId/clicks             (behavior:view)
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { BehaviorSnippetData } from "./policiesService";

export type { BehaviorSnippetData };

export type TrackingState = "NOT_LOADED" | "LOADED_NO_DATA" | "RECEIVING_DATA";

export type BehaviorSortBy =
  | "pageViews"
  | "avgDwellMs"
  | "maxDwellMs"
  | "exitCount"
  | "exitRate"
  | "avgScrollDepth"
  | "longPauseCount"
  | "clickCount"
  | "rageClickCount"
  | "transitionCount"
  | "day";

export type SortOrder = "asc" | "desc";

export interface BehaviorQuery {
  startDate?: string;
  endDate?: string;
  path?: string;
  limit?: number;
  sortBy?: BehaviorSortBy;
  sortOrder?: SortOrder;
}

export interface BehaviorVerificationData {
  serverId: string;
  domain: string;
  trackingId: string;
  state: TrackingState;
  behaviorLastSeenAt: string | null;
  hasBehaviorData: boolean;
  scriptLoadSignalSupported: boolean;
  missingSignal?: string;
}

export interface RotateTrackingIdResult {
  serverId: string;
  domain: string;
  trackingId: string;
  rotatedAt: string;
}

export interface BehaviorSummaryData {
  period: {
    startDate: string;
    endDate: string;
    days: number;
  };
  visitCount: number;
  pageViewCount: number;
  sumOfDailyUniqueVisitors: number;
  totalSessionDurationMs: number;
  sessionDurationCount: number;
  avgSessionDurationMs: number;
  bounceCount: number;
  bounceRatePercent: number;
  returningVisitCount: number;
  returningVisitPercent: number;
  returningVisitorPercent: number | null;
  returningVisitorPercentSupported: boolean;
}

export interface BehaviorTrendPoint {
  day: string;
  visitCount: number;
  pageViewCount: number;
  uniqueVisitorCount: number;
  avgSessionDurationMs: number;
  bounceCount: number;
  bounceRatePercent: number;
  returningVisitCount: number;
  returningVisitPercent: number;
}

export interface BehaviorPageItem {
  path: string;
  pageViews: number;
  totalDwellMs: number;
  avgDwellMs: number;
  maxDwellMs: number;
  entryCount: number;
  exitCount: number;
  exitRatePercent: number;
  avgScrollDepth: number;
  scrollSampleCount: number;
  longPauseCount: number;
}

export interface BehaviorExitPageItem {
  path: string;
  exitCount: number;
  pageViews: number;
  exitRatePercent: number;
}

export interface BehaviorPagesData {
  popularPages: BehaviorPageItem[];
  longestDwellPages: BehaviorPageItem[];
  exitPages: BehaviorExitPageItem[];
}

export interface BehaviorFlowItem {
  sourcePath: string;
  destinationPath: string;
  transitionCount: number;
}

export interface BehaviorClickItem {
  path: string;
  elementLabel: string;
  clickCount: number;
  rageClickCount: number;
}

/** تنظيف Query Parameters بحيث لا نرسل قيماً فارغة أو غير مدعومة */
function buildQuery(q?: BehaviorQuery): Record<string, unknown> | undefined {
  if (!q) return undefined;
  const out: Record<string, unknown> = {};
  if (q.startDate?.trim()) out.startDate = q.startDate.trim();
  if (q.endDate?.trim()) out.endDate = q.endDate.trim();
  if (q.path?.trim()) out.path = q.path.trim();
  if (
    typeof q.limit === "number" &&
    Number.isInteger(q.limit) &&
    q.limit >= 1 &&
    q.limit <= 100
  ) {
    out.limit = q.limit;
  }
  if (q.sortBy) out.sortBy = q.sortBy;
  if (q.sortOrder) out.sortOrder = q.sortOrder;
  return cleanParams(out);
}

export async function getBehaviorVerification(
  serverId: string,
): Promise<BehaviorVerificationData> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorVerificationData;
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/verification`);
  return data.data;
}

export async function getBehaviorSnippet(
  serverId: string,
): Promise<BehaviorSnippetData> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorSnippetData;
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/snippet`);
  return data.data;
}

export async function rotateTrackingId(
  serverId: string,
): Promise<RotateTrackingIdResult> {
  const { data } = await api.post<{
    success: boolean;
    data: RotateTrackingIdResult;
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/rotate-tracking-id`);
  return data.data;
}

export async function getBehaviorSummary(
  serverId: string,
  query?: BehaviorQuery,
): Promise<BehaviorSummaryData> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorSummaryData;
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/summary`, {
    params: buildQuery(query),
  });
  return data.data;
}

export async function getBehaviorTrend(
  serverId: string,
  query?: BehaviorQuery,
): Promise<BehaviorTrendPoint[]> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorTrendPoint[];
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/trend`, {
    params: buildQuery(query),
  });
  return data.data;
}

export async function getBehaviorPages(
  serverId: string,
  query?: BehaviorQuery,
): Promise<BehaviorPagesData> {
  const { data } = await api.get<{ success: boolean; data: BehaviorPagesData }>(
    `/behavior/servers/${encodeURIComponent(serverId)}/pages`,
    { params: buildQuery(query) },
  );
  return data.data;
}

export async function getBehaviorFlows(
  serverId: string,
  query?: BehaviorQuery,
): Promise<BehaviorFlowItem[]> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorFlowItem[];
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/flows`, {
    params: buildQuery(query),
  });
  return data.data;
}

export async function getBehaviorClicks(
  serverId: string,
  query?: BehaviorQuery,
): Promise<BehaviorClickItem[]> {
  const { data } = await api.get<{
    success: boolean;
    data: BehaviorClickItem[];
  }>(`/behavior/servers/${encodeURIComponent(serverId)}/clicks`, {
    params: buildQuery(query),
  });
  return data.data;
}
