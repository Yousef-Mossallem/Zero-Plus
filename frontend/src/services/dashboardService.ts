// frontend/src/services/dashboardService.ts
// ==================================================================
// Zero Plus - Dashboard Service
// مربوط بـ backend/modules/dashboard (dashboard.routes.ts / dashboard.schema.ts)
// الصلاحيات: OWNER / ADMIN / ANALYST (VIEWER ← 403)
//   - GET    /dashboard/summary     ?range&serverId&topBy
//   - GET    /dashboard/overview    ?range&serverId
//   - GET    /dashboard/timeline    ?range&serverId
//   - GET    /dashboard/top         ?by&range&limit&serverId
//   - GET    /dashboard/servers
//   - GET    /dashboard/threat-map  ?range&serverId
//   - GET    /dashboard/config
//   - PATCH  /dashboard/config      (OWNER / ADMIN)
//   - DELETE /dashboard/config      (OWNER / ADMIN)
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";

export type DashboardRange = "1h" | "24h" | "7d" | "30d";
export type TopBy = "ip" | "path" | "country" | "asn" | "ipType" | "stage";
export type ThreatLevel = "low" | "medium" | "high" | "critical";
export type AttentionSeverity = "critical" | "warning" | "info";

export interface TrafficOverview {
  total: number;
  allowed: number;
  blocked: number;
  challenged: number;
  rateLimited: number;
  monitored: number;
}

export interface RiskOverview {
  avgScore: number;
  surgeDetected: boolean;
  surgeCount: number;
}

export interface ChallengesOverview {
  total: number;
  passed: number;
  failed: number;
}

export interface ServersCountOverview {
  ONLINE: number;
  DEGRADED: number;
  OFFLINE: number;
  PENDING: number;
  MAINTENANCE: number;
}

export interface ReputationOverview {
  activeBans: number;
  permanentBans: number;
  criticalEntries: number;
  newBansInRange: number;
}

export interface ProtectionOverview {
  policyConfigured: boolean;
  aiAnomalyEnabled: boolean;
  surgeDetectionEnabled: boolean;
}

export interface OverviewData {
  range: DashboardRange;
  rangeLabel: string;
  periodStart: string;
  periodEnd: string;
  traffic: TrafficOverview;
  risk: RiskOverview;
  challenges: ChallengesOverview;
  servers: ServersCountOverview;
  reputation: ReputationOverview;
  unreadNotifications: number;
  serverId: string | null;
  generatedAt: string;
}

export interface TimelinePoint {
  time: string;
  total: number;
  blocked: number;
  challenged: number;
  rateLimited: number;
  allowed: number;
  monitored: number;
  avgRiskScore: number;
}

export interface TimelineData {
  range: DashboardRange;
  interval: string;
  periodStart: string;
  periodEnd: string;
  serverId: string | null;
  points: TimelinePoint[];
  generatedAt: string;
}

export interface TopItem {
  value: string;
  label: string | null;
  total: number;
  blocked: number;
  challenged: number;
  rateLimited: number;
  allowed: number;
  monitored: number;
  avgRiskScore: number;
  maxRiskScore: number;
}

export interface TopData {
  by: TopBy;
  range: DashboardRange;
  limit: number;
  serverId: string | null;
  items: TopItem[];
  generatedAt: string;
}

export interface ServerSummaryItem {
  id: string;
  domain: string;
  status: string;
  mode: string;
  dnsVerified: boolean;
  gatewayReachable: boolean;
  originReachable: boolean;
  avgResponseTimeMs: number | null;
  currentLoadPercent: number | null;
  maxRequestsPerSecond: number | null;
  safeRequestsPerSecond: number | null;
  p95ResponseTimeMs: number | null;
  probeRecommendation: string | null;
  probeConfidence: string | null;
  lastProbeAt: string | null;
  eventsLastHour: number;
  blockedLastHour: number;
  lastHealthCheckAt: string | null;
  lastEventAt: string | null;
}

export interface ServersSummaryData {
  servers: ServerSummaryItem[];
  totals: {
    count: number;
    online: number;
    degraded: number;
    offline: number;
    pending: number;
    maintenance: number;
  };
  generatedAt: string;
}

export interface ThreatCountry {
  code: string;
  total: number;
  blocked: number;
  challenged: number;
  blockRate: number;
  threatLevel: ThreatLevel;
}

export interface ThreatMapData {
  range: DashboardRange;
  periodStart: string;
  periodEnd: string;
  countries: ThreatCountry[];
  unknownCountryTotal: number;
  otherCountryTotal?: number;
  generatedAt: string;
}

export interface RecentActivityItem {
  id: string;
  at: string;
  serverId: string;
  serverDomain: string;
  ip: string;
  path: string;
  method: string;
  decision: string;
  riskScore: number;
  countryCode: string | null;
  challenged: boolean;
  challengePassed: boolean | null;
  reason: string | null;
}

export interface NotificationSummaryItem {
  id: string;
  type: string;
  title: string;
  severity: number;
  createdAt: string;
}

export interface AttentionItem {
  code: string;
  severity: AttentionSeverity;
  title: string;
  message: string;
  count?: number;
}

export interface DashboardSummaryData {
  range: DashboardRange;
  rangeLabel: string;
  periodStart: string;
  periodEnd: string;
  serverId: string | null;
  topBy: TopBy;
  traffic: TrafficOverview;
  risk: RiskOverview;
  challenges: ChallengesOverview;
  servers: ServersCountOverview;
  reputation: ReputationOverview;
  protection: ProtectionOverview;
  timeline: TimelinePoint[];
  top: TopItem[];
  threatMap: {
    countries: ThreatCountry[];
    unknownCountryTotal: number;
    otherCountryTotal: number;
  };
  recentActivity: RecentActivityItem[];
  notifications: {
    unread: number;
    latest: NotificationSummaryItem[];
  };
  attention: AttentionItem[];
  generatedAt: string;
}

export type DashboardWidgetKey =
  | "overview"
  | "attention"
  | "timeline"
  | "top"
  | "threat-map"
  | "servers"
  | "recent-activity"
  | "notifications";

export interface DashboardLayoutItem {
  key: string;
  visible: boolean;
  order?: number;
}

export interface DashboardConfig {
  defaultRange: DashboardRange;
  defaultTopBy: TopBy;
  refreshIntervalSec: number;
  layout: DashboardLayoutItem[] | null;
  defaultServerId: string | null;
  isCustomized: boolean;
  updatedAt: string | null;
}

export interface UpdateDashboardConfigInput {
  defaultRange?: DashboardRange;
  defaultTopBy?: TopBy;
  refreshIntervalSec?: number;
  layout?: DashboardLayoutItem[] | null;
  defaultServerId?: string | null;
}

/** بيفك الـ wrapper { success, data } */
async function get<T>(path: string, params?: object): Promise<T> {
  const { data } = await api.get<{ success: boolean; data: T }>(path, {
    ...(params && { params: cleanParams(params) }),
  });
  return data.data;
}

export const getSummary = (params?: {
  range?: DashboardRange;
  serverId?: string;
  topBy?: TopBy;
}) => get<DashboardSummaryData>("/dashboard/summary", params);

export const getOverview = (range: DashboardRange, serverId?: string) =>
  get<OverviewData>("/dashboard/overview", { range, serverId });

export const getTimeline = (range: DashboardRange, serverId?: string) =>
  get<TimelineData>("/dashboard/timeline", { range, serverId });

export const getTop = (
  by: TopBy,
  range: DashboardRange,
  limit = 10,
  serverId?: string,
) => get<TopData>("/dashboard/top", { by, range, limit, serverId });

export const getServersSummary = () =>
  get<ServersSummaryData>("/dashboard/servers");

export const getThreatMap = (range: DashboardRange, serverId?: string) =>
  get<ThreatMapData>("/dashboard/threat-map", { range, serverId });

export const getDashboardConfig = () =>
  get<DashboardConfig>("/dashboard/config");

export async function updateDashboardConfig(
  body: UpdateDashboardConfigInput,
): Promise<DashboardConfig> {
  const { data } = await api.patch<{ success: boolean; data: DashboardConfig }>(
    "/dashboard/config",
    body,
  );
  return data.data;
}

export async function resetDashboardConfig(): Promise<DashboardConfig> {
  const { data } = await api.delete<{
    success: boolean;
    data: DashboardConfig;
  }>("/dashboard/config");
  return data.data;
}
