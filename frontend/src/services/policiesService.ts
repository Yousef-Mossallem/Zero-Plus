// frontend/src/services/policiesService.ts
// ==================================================================
// FALVEX - Policies Service + Behavior Tracking Snippet
// مربوط بـ backend/modules/policies & backend/modules/behavior
//   GET   /policies/defaults                 → { success, data: defaults }
//   GET   /policies/me                       → { success, data: Policy }
//   PATCH /policies/me                       → { success, message, data, changes }
//   POST  /policies/me/reset                 → { success, message, data, changes }
//   GET   /behavior/servers/:serverId/snippet → { success, data: BehaviorSnippetData }
// ==================================================================

import api from "./api";

export interface PolicyValues {
  // حدود الـ Risk Score
  allowMaxScore: number;
  rateLimitMaxScore: number;
  challengeMaxScore: number;
  // الاختبارات
  enableJsChallenge: boolean;
  challengeAllVisitors: boolean;
  passTokenTtlMinutes: number;
  // Rate limit الناعم
  rateLimitRequests: number;
  rateLimitWindowSec: number;
  // الحد الأقصى لكل IP
  maxRequestsPerIp: number;
  maxRequestsWindowSec: number;
  banOnMaxRequests: boolean;
  // سعة السيرفر
  maxServerRps: number | null;
  capacityWarnPercent: number;
  // الحظر التلقائي
  autoBanAfterFails: number;
  temporaryBanMinutes: number;
  permanentBanScore: number;
  // AI
  enableAiAnomaly: boolean;
  // Additional monthly AI budget in USD (added on top of the default allowance)
  aiAdditionalMonthlyBudgetUsd: number;
  // Behavior Tracking Settings
  enableBehaviorTracking: boolean;
  behaviorRetentionDays: number;
  behaviorSampleRate: number;
  behaviorExcludedPaths: string[];
  behaviorCollectMouse: boolean;
  behaviorRequireConsent: boolean;
  behaviorUseBeacon: boolean;
}

export type PolicyFieldKey = keyof PolicyValues;

export interface Policy extends PolicyValues {
  organizationId?: string;
  updatedAt: string;
  /** Additional Prisma columns may be returned by GET/PATCH/reset. */
  id?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface PolicyChange {
  field: PolicyFieldKey;
  from: number | boolean | string[] | null;
  to: number | boolean | string[] | null;
}

export interface PolicyMutation {
  message: string;
  policy: Policy;
  changes: PolicyChange[];
}

export interface BehaviorSnippetData {
  serverId: string;
  domain: string;
  trackingId: string;
  setupMode: string;
  enabled: boolean;
  scriptUrl: string;
  snippet: string;
  config: {
    trackingId: string;
    domain: string;
    sampleRate: number;
    excludedPaths: string[];
    collectMouse: boolean;
    requireConsent: boolean;
    useBeacon: boolean;
  };
  instructions: string[];
}

export async function getPolicyDefaults(): Promise<PolicyValues> {
  const { data } = await api.get<{ success: boolean; data: PolicyValues }>(
    "/policies/defaults",
  );
  return data.data;
}

export async function getMyPolicy(): Promise<Policy> {
  const { data } = await api.get<{ success: boolean; data: Policy }>(
    "/policies/me",
  );
  return data.data;
}

export async function updateMyPolicy(
  patch: Partial<PolicyValues>,
): Promise<PolicyMutation> {
  const { data } = await api.patch<{
    message: string;
    data: Policy;
    changes: PolicyChange[];
  }>("/policies/me", patch);
  return { message: data.message, policy: data.data, changes: data.changes };
}

export async function resetMyPolicy(
  fields?: PolicyFieldKey[],
): Promise<PolicyMutation> {
  const { data } = await api.post<{
    message: string;
    data: Policy;
    changes: PolicyChange[];
  }>("/policies/me/reset", {
    confirm: true,
    // Do not send an empty array: omitted `fields` means reset ALL fields.
    ...(fields !== undefined && { fields }),
  });
  return { message: data.message, policy: data.data, changes: data.changes };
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
