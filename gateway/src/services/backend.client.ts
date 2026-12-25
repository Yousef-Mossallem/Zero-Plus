// gateway/src/services/backend.client.ts
import axios, { AxiosInstance, AxiosError } from "axios";
import { config } from "../config";
import type { OriginProbeResult } from "./origin.probe";
import type {
  ActiveWireGuardPeer,
  BehaviorBatch,
  BehaviorBatchResult,
  GatewayServer,
  HubPeerStatusPayload,
  HubPeerStatusResult,
  PolicyResolveServer,
  ServerMode,
  ServerSetupMode,
  ServerStatus,
  WireGuardPeersData,
} from "../types";

export type {
  ActiveWireGuardPeer,
  BehaviorBatch,
  BehaviorBatchResult,
  GatewayServer,
  HubPeerStatusPayload,
  HubPeerStatusResult,
  PolicyResolveServer,
  ServerMode,
  ServerSetupMode,
  ServerStatus,
  WireGuardPeersData,
};

// ======================================================
// الأنواع المشتركة
// ======================================================

export interface BackendSuccess<T> {
  success: true;
  data: T;
}

export interface BackendError {
  success: false;
  code?: string;
  message: string;
  errors?: Array<{ field: string; message: string }>;
  details?: Record<string, unknown>;
}

export type BackendResponse<T> = BackendSuccess<T> | BackendError;

// -------------------- Servers --------------------

export interface ServersListData {
  servers: GatewayServer[];
  nextCursor: string | null;
  serverTime: string;
}

/**
 * تقرير صحة موسّع — يشمل نتائج الـ Origin Probe
 * ملاحظة: الـ Backend لازم يقبل الحقول الجديدة (أو يتجاهل الزيادة لو لسه مش محدّث)
 */
export interface ServerHealthPayload {
  originReachable?: boolean;
  /** لا تُرسل من الـ Probe — تثبتها DNS verify أو الترافيك الحقيقي */
  gatewayReachable?: boolean;
  avgResponseTimeMs?: number;
  p95ResponseTimeMs?: number;
  loadLatencyP99Ms?: number;
  currentLoadPercent?: number;
  maxRequestsPerSecond?: number;
  safeRequestsPerSecond?: number;
  probeErrorRate?: number;
  probeConfidence?: "high" | "medium" | "low";
  probeRecommendation?: "excellent" | "good" | "fair" | "poor" | "down";
  probeDetails?: {
    steps: Array<{
      connections: number;
      rps: number;
      p99Ms: number;
      errorRate: number;
    }>;
    runs: Array<{ rps: number }>;
    saturated?: boolean;
    redirected?: boolean;
  };
  lastError?: string;
}

export interface ServerHealthResult {
  id: string;
  status: ServerStatus;
  previousStatus: ServerStatus;
}

// -------------------- Policies --------------------

export interface OrgPolicyFromBackend {
  organizationId: string;
  allowMaxScore: number;
  rateLimitMaxScore: number;
  challengeMaxScore: number;
  enableJsChallenge: boolean;
  challengeAllVisitors: boolean;
  passTokenTtlMinutes: number;
  rateLimitRequests: number;
  rateLimitWindowSec: number;
  maxRequestsPerIp: number;
  maxRequestsWindowSec: number;
  banOnMaxRequests: boolean;
  maxServerRps: number | null;
  capacityWarnPercent: number;
  autoBanAfterFails: number;
  temporaryBanMinutes: number;
  permanentBanScore: number;
  enableAiAnomaly: boolean;
}

export interface PolicyResolveData {
  organizationId: string;
  server: PolicyResolveServer;
  policy: OrgPolicyFromBackend;
  effectiveMaxServerRps: number | null;
  policyVersion: string;
}

export interface PolicyVersionData {
  organizationId: string;
  policyVersion: string;
}

// -------------------- Reputation --------------------

export type BanStatus = "NONE" | "TEMPORARY" | "PERMANENT";
export type SignalSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface ReputationEffective {
  score: number;
  scoreBand: string;
  banStatus: BanStatus;
  isCurrentlyBanned: boolean;
  bannedUntil: string | null;
  minutesLeftOnBan: number | null;
  isAllowlisted: boolean;
  isManualBan: boolean;
  isKnownBotnet: boolean;
  failedChecksCount: number;
  reputationRiskPoints: number;
}

export type ReputationMatchedBy =
  | "DEVICE_ID"
  | "DEVICE_FINGERPRINT"
  | "SESSION_ID";

export interface ReputationSubjectRef {
  identityType: ReputationMatchedBy;
  identityHash: string;
  subjectKey: string;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  legacyIpOnly: boolean;
}

export interface ReputationLookupData {
  found: boolean;
  matchedBy: ReputationMatchedBy | null;
  matchedIdentity: ReputationSubjectRef | null;
  subject: ReputationSubjectRef | null;
  entry: Record<string, unknown> | null;
  effective: ReputationEffective;
}

export interface ReputationSignal {
  type: string;
  severity: SignalSeverity;
  confidence?: number;
  count?: number;
  anomalyScore?: number;
  note?: string;
}

export interface ReputationApplyPayload {
  organizationId: string;
  serverId?: string;
  /** Optional network metadata only — never an identity key. */
  ipAddress?: string;
  /** First-party SHA-256 device digest (never raw token). */
  deviceId?: string;
  /** First-party SHA-256 session digest (never raw token). */
  sessionId?: string;
  requestCount?: number;
  signals: ReputationSignal[];
  challenge?: {
    type: string;
    passed: boolean;
    durationMs?: number;
    failureReason?: string;
  };
  deviceFingerprint?: string;
  ja3Fingerprint?: string;
  ja4Fingerprint?: string;
  countryCode?: string;
  asn?: number;
  asOrg?: string;
  ipType?: string;
  lastPath?: string;
  lastUserAgent?: string;
  avgRequestRate?: number;
  idempotencyKey?: string;
}

export interface ReputationApplyResult {
  applied: boolean;
  entry: Record<string, unknown> | null;
  change: {
    scoreBefore: number;
    scoreAfter: number;
    pointsRaw: number;
    pointsApplied: number;
    decayApplied: number;
    failedChecksBefore: number;
    failedChecksAfter: number;
    banStatusBefore: BanStatus;
    banStatusAfter: BanStatus;
    newlyBanned: boolean;
    banType: string | null;
    signals: unknown[];
  } | null;
}

export interface ReputationBatchResult {
  results: Array<
    | { index: number; ok: true; result: ReputationApplyResult }
    | { index: number; ok: false; code: string; message: string }
  >;
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    newlyBanned: number;
  };
}

export interface BanSyncItem {
  id: string;
  organizationId: string;
  /** Legacy metadata only — Gateway sync must ignore this. */
  ipAddress: string | null;
  deviceId: string | null;
  sessionId: string | null;
  deviceFingerprint: string | null;
  ja3Fingerprint: string | null;
  ja4Fingerprint: string | null;
  banStatus: BanStatus;
  bannedUntil: string | null;
  isAllowlisted: boolean;
  updatedAt: string;
}

export interface BansSyncData {
  bans: BanSyncItem[];
  nextCursor: string | null;
  serverTime: string;
}

// -------------------- Events --------------------

export type EventDecision =
  "ALLOW" | "MONITOR" | "RATE_LIMIT" | "CHALLENGE" | "BLOCK";

export type HttpMethod =
  "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD";

export type IpTypeValue =
  "RESIDENTIAL" | "MOBILE" | "DATACENTER" | "VPN_PROXY" | "TOR" | "UNKNOWN";

export type ChallengeTypeValue =
  "JS_SILENT" | "TLS_FINGERPRINT" | "RATE_LIMIT_SOFT" | "CAPTCHA_FALLBACK";

export type DetectionStageValue =
  | "BAN_LIST"
  | "PASS_TOKEN"
  | "IP_LOOKUP"
  | "JS_CHALLENGE"
  | "HISTORY_MATCH"
  | "DEEP_COMPARISON"
  | "TLS_FINGERPRINT"
  | "AI_ANOMALY"
  | "HARD_LIMIT"
  | "POLICY"
  | "SURGE_DETECTED"
  | "CLEARANCE_REVOKED";

export interface GatewaySecurityEvent {
  organizationId: string;
  serverId: string;
  ipAddress: string;
  path: string;
  method: HttpMethod;
  riskScore: number;
  decision: EventDecision;
  decidedAtStage?: DetectionStageValue;
  userAgent?: string;
  referer?: string;
  requestId?: string;
  /** Host/domain للطلب — سياق، ليس هوية. */
  host?: string;
  /** هوية الحدث — digests فقط، لا توكنات خام. */
  deviceId?: string;
  sessionId?: string;
  deviceFingerprint?: string;
  /** JA3/JA4 = دليل داعم فقط. */
  ja3Fingerprint?: string;
  ja4Fingerprint?: string;
  anomalyScore?: number;
  confidence?: number;
  reasonSummary?: string;
  reasonDetails?: Record<string, unknown>;
  processingTimeMs?: number;
  surgeDetected?: boolean;
  pathSensitive?: boolean;
  recommendation?: string;
  countryCode?: string;
  asn?: number;
  ipType?: IpTypeValue;
  isChallenged?: boolean;
  challengeType?: ChallengeTypeValue;
  challengePassed?: boolean;
  reputationEntryId?: string;
  /** ربط الحدث بـ Run محاكاة (SecurityEvent.simulationRunId في Prisma) */
  simulationRunId?: string;
}

export interface EventCreated {
  id: string;
  createdAt: string;
}

export interface EventsBatchResult {
  success: boolean;
  summary: { total: number; succeeded: number; failed: number };
  results: Array<
    | { index: number; ok: true; id: string }
    | { index: number; ok: false; code: number; message: string }
  >;
}

// ======================================================
// إنشاء الـ Axios Instance
// ======================================================

function createClient(): AxiosInstance {
  const client = axios.create({
    baseURL: config.backend.url,
    timeout: config.backend.timeoutMs,
    headers: {
      "Content-Type": "application/json",
      "X-Gateway-Key": config.backend.internalSecret,
      "User-Agent": "ZeroPlus-Gateway/1.0",
    },
  });

  client.interceptors.response.use(
    (response) => response,
    (error: AxiosError<BackendError>) => {
      if (error.response) {
        const data = error.response.data;
        const message =
          data?.message || `Backend error ${error.response.status}`;
        const code = data?.code || `HTTP_${error.response.status}`;

        const err = new Error(`[Backend] ${code}: ${message}`) as Error & {
          status?: number;
          code?: string;
          details?: unknown;
        };
        err.status = error.response.status;
        err.code = code;
        err.details = data;
        return Promise.reject(err);
      }

      if (error.code === "ECONNABORTED") {
        return Promise.reject(new Error("[Backend] Request timeout"));
      }

      return Promise.reject(
        new Error(`[Backend] Network error: ${error.message}`),
      );
    },
  );

  return client;
}

const api = createClient();

// ======================================================
// Servers API
// ======================================================

function isValidGatewayServer(server: unknown): server is GatewayServer {
  if (!server || typeof server !== "object") return false;
  const s = server as Record<string, unknown>;
  return (
    typeof s.id === "string" &&
    s.id.length > 0 &&
    typeof s.domain === "string" &&
    s.domain.length > 0 &&
    typeof s.organizationId === "string" &&
    s.organizationId.length > 0 &&
    typeof s.originPort === "number" &&
    (s.setupMode === undefined ||
      s.setupMode === "ORIGIN" ||
      s.setupMode === "GUARD")
  );
}

export async function fetchServers(params?: {
  limit?: number;
  cursor?: string;
  updatedSince?: string;
}): Promise<ServersListData> {
  const response = await api.get<BackendSuccess<ServersListData>>(
    "/internal/gateway/servers",
    { params },
  );
  const data = response.data.data;
  if (!data || !Array.isArray(data.servers)) {
    throw new Error("[Backend] Invalid servers list response");
  }
  return {
    ...data,
    servers: data.servers.filter(isValidGatewayServer),
  };
}

export async function fetchAllServers(
  updatedSince?: string,
): Promise<{ servers: GatewayServer[]; serverTime: string }> {
  const all: GatewayServer[] = [];
  let cursor: string | undefined;
  let serverTime = new Date().toISOString();

  do {
    const page = await fetchServers({
      limit: 500,
      cursor,
      updatedSince,
    });
    all.push(...page.servers);
    cursor = page.nextCursor ?? undefined;
    serverTime = page.serverTime;
  } while (cursor);

  return { servers: all, serverTime };
}

export async function resolveServerByHost(
  host: string,
): Promise<GatewayServer> {
  const response = await api.get<BackendSuccess<GatewayServer>>(
    "/internal/gateway/servers/resolve",
    { params: { host } },
  );
  const server = response.data.data;
  if (!isValidGatewayServer(server)) {
    throw new Error("[Backend] Invalid server resolve response");
  }
  return server;
}

/**
 * تبليغ صحة السيرفر (بعد Origin Probe أو health دوري)
 */
export async function reportServerHealth(
  serverId: string,
  payload: ServerHealthPayload,
): Promise<ServerHealthResult> {
  const response = await api.post<BackendSuccess<ServerHealthResult>>(
    `/internal/gateway/servers/${serverId}/health`,
    payload,
  );
  return response.data.data;
}

// ======================================================
// Origin Probe → Backend
// ======================================================

/**
 * يرسل نتيجة الـ Origin Probe الكاملة إلى reportServerHealth
 * - لا يضبط gatewayReachable (ده من DNS verify / ترافيك حقيقي)
 * - يرسل RPS + latency + step history + confidence
 */
export async function sendOriginProbeResult(
  r: OriginProbeResult,
): Promise<void> {
  if (!r.serverId) return;

  const steps =
    r.load?.stepHistory?.map((s) => ({
      connections: s.connections,
      rps: s.rps,
      p99Ms: s.p99,
      errorRate: s.errRate,
    })) ?? [];

  const runs =
    r.runs?.map((run) => ({ rps: run.sustainedRps })) ??
    (r.load ? [{ rps: r.load.sustainedRps }] : []);

  // saturated = آخر مرحلة في الـ step history مش healthy
  const saturated = r.load?.stepHistory?.length
    ? r.load.stepHistory[r.load.stepHistory.length - 1]?.healthy === false
    : undefined;

  const note =
    r.summary.notes?.length > 0 ? r.summary.notes.join(" | ") : undefined;

  const lastErrorRaw = r.health.error ?? note ?? undefined;
  const lastError =
    typeof lastErrorRaw === "string" ? lastErrorRaw.slice(0, 500) : undefined;

  await reportServerHealth(r.serverId, {
    originReachable: r.health.alive,
    // ❌ لا نرسل gatewayReachable من هنا

    avgResponseTimeMs: r.latency?.avgResponseTimeMs,
    p95ResponseTimeMs: r.latency?.p95ResponseTimeMs,
    loadLatencyP99Ms: r.load?.latency?.p99,

    // السعة: sustained من الـ summary / load — للتسعير
    maxRequestsPerSecond:
      r.summary.estimatedMaxRps ?? r.load?.sustainedRps ?? undefined,
    safeRequestsPerSecond: r.summary.safeRps ?? undefined,

    probeErrorRate: r.load?.errorRate,
    probeConfidence: r.summary.confidence,
    probeRecommendation: r.summary.recommendation,

    probeDetails: r.load
      ? {
          steps,
          runs,
          saturated,
          redirected: r.health.redirected === true,
        }
      : {
          steps: [],
          runs,
          redirected: r.health.redirected === true,
        },

    lastError,
  });
}

// ======================================================
// Policies API
// ======================================================

export async function resolvePolicyByHost(
  host: string,
): Promise<PolicyResolveData> {
  const response = await api.get<BackendSuccess<PolicyResolveData>>(
    "/internal/gateway/policies/resolve",
    { params: { host } },
  );
  return response.data.data;
}

export async function resolvePolicyByServerId(
  serverId: string,
): Promise<PolicyResolveData> {
  const response = await api.get<BackendSuccess<PolicyResolveData>>(
    `/internal/gateway/policies/by-server/${serverId}`,
  );
  return response.data.data;
}

export async function getPolicyByOrg(
  organizationId: string,
): Promise<OrgPolicyFromBackend> {
  const response = await api.get<BackendSuccess<OrgPolicyFromBackend>>(
    `/internal/gateway/policies/by-org/${organizationId}`,
  );
  return response.data.data;
}

export async function getPolicyVersion(
  organizationId: string,
): Promise<PolicyVersionData> {
  const response = await api.get<BackendSuccess<PolicyVersionData>>(
    `/internal/gateway/policies/version/${organizationId}`,
  );
  return response.data.data;
}

// ======================================================
// Reputation API
// ======================================================

export async function lookupReputation(params: {
  organizationId: string;
  ipAddress?: string;
  deviceId?: string;
  sessionId?: string;
  deviceFingerprint?: string;
  ja3Fingerprint?: string;
  ja4Fingerprint?: string;
}): Promise<ReputationLookupData> {
  const response = await api.get<BackendSuccess<ReputationLookupData>>(
    "/internal/gateway/reputation/lookup",
    { params },
  );
  return response.data.data;
}

export async function applyReputation(
  payload: ReputationApplyPayload,
): Promise<ReputationApplyResult> {
  const response = await api.post<BackendSuccess<ReputationApplyResult>>(
    "/internal/gateway/reputation/apply",
    payload,
  );
  return response.data.data;
}

export async function applyReputationBatch(
  reports: ReputationApplyPayload[],
): Promise<ReputationBatchResult> {
  const response = await api.post<BackendSuccess<ReputationBatchResult>>(
    "/internal/gateway/reputation/apply-batch",
    { reports },
  );
  return response.data.data;
}

export async function syncBans(params?: {
  limit?: number;
  cursor?: string;
  updatedSince?: string;
  organizationId?: string;
}): Promise<BansSyncData> {
  const response = await api.get<BackendSuccess<BansSyncData>>(
    "/internal/gateway/reputation/bans",
    { params },
  );
  return response.data.data;
}

export async function syncAllBans(params?: {
  updatedSince?: string;
  organizationId?: string;
}): Promise<{ bans: BanSyncItem[]; serverTime: string }> {
  const all: BanSyncItem[] = [];
  let cursor: string | undefined;
  let serverTime = new Date().toISOString();

  do {
    const page = await syncBans({
      limit: 500,
      cursor,
      updatedSince: params?.updatedSince,
      organizationId: params?.organizationId,
    });
    all.push(...page.bans);
    cursor = page.nextCursor ?? undefined;
    serverTime = page.serverTime;
  } while (cursor);

  return { bans: all, serverTime };
}

// ------------------------------------------------------
// البصمات الملتبسة — مصدر دائم (PostgreSQL) مستقل عن حالة Redis
// ------------------------------------------------------

export interface FingerprintAmbiguityItem {
  organizationId: string;
  deviceFingerprint: string;
  distinctDeviceIds: number;
}

export interface FingerprintAmbiguityData {
  items: FingerprintAmbiguityItem[];
  truncated: boolean;
  serverTime: string;
}

export async function fetchAmbiguousFingerprints(params?: {
  limit?: number;
  organizationId?: string;
}): Promise<FingerprintAmbiguityData> {
  const response = await api.get<BackendSuccess<FingerprintAmbiguityData>>(
    "/internal/gateway/reputation/fingerprint-ambiguity",
    { params },
  );
  return response.data.data;
}

// ======================================================
// Security Events API
// ======================================================

export async function sendSecurityEvent(
  event: GatewaySecurityEvent,
): Promise<EventCreated> {
  const response = await api.post<BackendSuccess<EventCreated>>(
    "/internal/gateway/events",
    event,
  );
  return response.data.data;
}

/** مجموعة أحداث (حتى 100). الرد قد يكون 207 */
export async function sendSecurityEventsBatch(
  events: GatewaySecurityEvent[],
): Promise<EventsBatchResult> {
  const response = await api.post<EventsBatchResult>(
    "/internal/gateway/events/batch",
    { events },
    { validateStatus: (s) => s === 200 || s === 207 },
  );
  return response.data;
}

// ======================================================
// WireGuard Peers & Hub Status API
// ======================================================

/**
 * استرجاع قائمة الـ WireGuard peers النشطين من الـ Backend
 * GET /internal/gateway/peers
 */
export async function fetchActivePeers(): Promise<WireGuardPeersData> {
  const response = await api.get<BackendSuccess<WireGuardPeersData>>(
    "/internal/gateway/peers",
  );
  const data = response.data.data;
  if (!data || !Array.isArray(data.peers)) {
    throw new Error("[Backend] Invalid active peers response");
  }
  return {
    peers: data.peers,
    count: typeof data.count === "number" ? data.count : data.peers.length,
  };
}

/**
 * تبليغ حالة اتصال الـ WireGuard peer من الـ Hub إلى الـ Backend
 * POST /internal/gateway/peer-status
 */
export async function reportHubPeerStatus(
  payload: HubPeerStatusPayload,
): Promise<HubPeerStatusResult> {
  const response = await api.post<BackendSuccess<HubPeerStatusResult>>(
    "/internal/gateway/peer-status",
    payload,
  );
  return response.data.data;
}

// ======================================================
// Behavioral Tracking API
// ======================================================

// -------------------- Behavior Delivery Types --------------------

export interface BehaviorIngestDailyMetrics {
  readonly visitCount?: number;
  readonly pageViewCount?: number;
  readonly uniqueVisitorCount?: number;
  readonly totalSessionDurationMs?: number;
  readonly sessionDurationCount?: number;
  readonly bounceCount?: number;
  readonly returningVisitCount?: number;
}

export interface BehaviorIngestPageMetrics {
  readonly path: string;
  readonly pageViews: number;
  readonly totalDwellMs: number;
  readonly maxDwellMs: number;
  readonly entryCount: number;
  readonly exitCount: number;
  readonly totalScrollDepth: number;
  readonly scrollSampleCount: number;
  readonly longPauseCount: number;
}

export interface BehaviorIngestTransitionMetrics {
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly transitionCount: number;
}

export interface BehaviorIngestClickMetrics {
  readonly path: string;
  readonly elementLabel: string;
  readonly clickCount: number;
  readonly rageClickCount: number;
}

export interface BehaviorIngestBatchPayload {
  readonly trackingId: string;
  readonly idempotencyKey: string;
  readonly day: string;
  readonly daily?: BehaviorIngestDailyMetrics;
  readonly pages: readonly BehaviorIngestPageMetrics[];
  readonly transitions: readonly BehaviorIngestTransitionMetrics[];
  readonly clicks: readonly BehaviorIngestClickMetrics[];
}

export type BehaviorDeliveryStatus =
  | "success"
  | "retryable_timeout"
  | "retryable_server_error"
  | "retryable_rate_limit"
  | "permanent_invalid_batch"
  | "circuit_open";

export interface BehaviorDeliverySuccess {
  readonly status: "success";
  readonly accepted: boolean;
  readonly duplicate: boolean;
}

export interface BehaviorDeliveryRetryable {
  readonly status:
    "retryable_timeout" | "retryable_server_error" | "retryable_rate_limit";
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
  readonly message: string;
}

export interface BehaviorDeliveryPermanentError {
  readonly status: "permanent_invalid_batch";
  readonly httpStatus: number;
  readonly message: string;
}

export interface BehaviorDeliveryCircuitOpen {
  readonly status: "circuit_open";
  readonly message: string;
}

export type BehaviorDeliveryResult =
  | BehaviorDeliverySuccess
  | BehaviorDeliveryRetryable
  | BehaviorDeliveryPermanentError
  | BehaviorDeliveryCircuitOpen;

// -------------------- Circuit Breaker State --------------------

interface BehaviorCircuitBreaker {
  consecutiveFailures: number;
  openUntil: number;
  lastSuccess: number;
}

const behaviorCircuit: BehaviorCircuitBreaker = {
  consecutiveFailures: 0,
  openUntil: 0,
  lastSuccess: Date.now(),
};

const BEHAVIOR_CIRCUIT_FAILURE_THRESHOLD = 5;
const BEHAVIOR_CIRCUIT_OPEN_MS = 30_000;
const BEHAVIOR_DELIVERY_TIMEOUT_MS = 15_000;

/** For testing only: reset circuit breaker state */
export function __resetBehaviorCircuit(): void {
  behaviorCircuit.consecutiveFailures = 0;
  behaviorCircuit.openUntil = 0;
  behaviorCircuit.lastSuccess = Date.now();
}

function isBehaviorCircuitOpen(): boolean {
  return Date.now() < behaviorCircuit.openUntil;
}

function recordBehaviorFailure(): void {
  behaviorCircuit.consecutiveFailures++;
  if (
    behaviorCircuit.consecutiveFailures >= BEHAVIOR_CIRCUIT_FAILURE_THRESHOLD
  ) {
    behaviorCircuit.openUntil = Date.now() + BEHAVIOR_CIRCUIT_OPEN_MS;
    console.warn(
      `[BackendClient] Behavior circuit breaker opened for ${BEHAVIOR_CIRCUIT_OPEN_MS}ms after ${behaviorCircuit.consecutiveFailures} failures`,
    );
  }
}

function recordBehaviorSuccess(): void {
  if (behaviorCircuit.consecutiveFailures > 0) {
    console.log(
      `[BackendClient] Behavior circuit breaker reset after ${behaviorCircuit.consecutiveFailures} failures`,
    );
  }
  behaviorCircuit.consecutiveFailures = 0;
  behaviorCircuit.openUntil = 0;
  behaviorCircuit.lastSuccess = Date.now();
}

function parseRetryAfter(header: string | undefined): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 300_000);
  }
  const httpDate = Date.parse(header);
  if (Number.isFinite(httpDate)) {
    const delay = Math.max(0, httpDate - Date.now());
    return Math.min(delay, 300_000);
  }
  return undefined;
}

/**
 * إرسال دفعة سلوكية مجمّعة إلى الـ Backend
 * يستخدم نفس آلية المصادقة (X-Gateway-Key) ويطبق timeout محدود وresponse classification دقيق
 */
export async function deliverBehaviorBatch(
  serverId: string,
  batch: BehaviorIngestBatchPayload,
): Promise<BehaviorDeliveryResult> {
  if (isBehaviorCircuitOpen()) {
    return {
      status: "circuit_open",
      message: "Backend behavior circuit breaker is open",
    };
  }

  if (
    !batch ||
    typeof batch.trackingId !== "string" ||
    batch.trackingId.trim() === ""
  ) {
    return {
      status: "permanent_invalid_batch",
      httpStatus: 400,
      message: "Invalid batch: missing trackingId",
    };
  }

  if (!batch.idempotencyKey || typeof batch.idempotencyKey !== "string") {
    return {
      status: "permanent_invalid_batch",
      httpStatus: 400,
      message: "Invalid batch: missing idempotencyKey",
    };
  }

  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => {
    abortController.abort();
  }, BEHAVIOR_DELIVERY_TIMEOUT_MS);

  try {
    const response = await api.post<
      BackendSuccess<{ accepted: boolean; duplicate: boolean }>
    >("/internal/gateway/behavior/batch", batch, {
      headers: {
        "X-Idempotency-Key": batch.idempotencyKey,
      },
      signal: abortController.signal,
      timeout: BEHAVIOR_DELIVERY_TIMEOUT_MS,
      validateStatus: (status) => status >= 200 && status < 600,
    });

    clearTimeout(timeoutHandle);

    if (response.status >= 200 && response.status < 300) {
      recordBehaviorSuccess();
      const data = response.data.data || { accepted: true, duplicate: false };
      return {
        status: "success",
        accepted: data.accepted ?? true,
        duplicate: data.duplicate ?? false,
      };
    }

    if (response.status === 408) {
      recordBehaviorFailure();
      return {
        status: "retryable_timeout",
        httpStatus: 408,
        message: "Backend request timeout",
      };
    }

    if (response.status === 429) {
      recordBehaviorFailure();
      const retryAfter = parseRetryAfter(response.headers["retry-after"]);
      return {
        status: "retryable_rate_limit",
        httpStatus: 429,
        retryAfterMs: retryAfter ?? 60_000,
        message: "Backend rate limit exceeded",
      };
    }

    if (response.status >= 500) {
      recordBehaviorFailure();
      return {
        status: "retryable_server_error",
        httpStatus: response.status,
        message: `Backend server error ${response.status}`,
      };
    }

    if (response.status >= 400 && response.status < 500) {
      return {
        status: "permanent_invalid_batch",
        httpStatus: response.status,
        message: `Backend rejected batch with ${response.status}`,
      };
    }

    recordBehaviorFailure();
    return {
      status: "retryable_server_error",
      httpStatus: response.status,
      message: `Unexpected backend status ${response.status}`,
    };
  } catch (err) {
    clearTimeout(timeoutHandle);

    if (
      axios.isCancel(err) ||
      (err as Error).name === "AbortError" ||
      (err as Error).message?.includes("abort")
    ) {
      recordBehaviorFailure();
      return {
        status: "retryable_timeout",
        message: "Request timeout",
      };
    }

    if (axios.isAxiosError(err)) {
      if (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT") {
        recordBehaviorFailure();
        return {
          status: "retryable_timeout",
          message: "Connection timeout",
        };
      }

      if (
        err.code === "ECONNREFUSED" ||
        err.code === "ENOTFOUND" ||
        err.code === "ENETUNREACH"
      ) {
        recordBehaviorFailure();
        return {
          status: "retryable_server_error",
          message: `Network error: ${err.code}`,
        };
      }
    }

    recordBehaviorFailure();
    return {
      status: "retryable_server_error",
      message: (err as Error).message || "Unknown error",
    };
  }
}

/**
 * إرسال دفعة إشارات سلوكية مفكوكة التشفير إلى الـ Backend (deprecated - use deliverBehaviorBatch)
 * ملاحظة: يتطلب تفعيل المسار المقابل في الـ Backend عند ربط خط التتبع
 */
export async function sendBehaviorBatch(
  batch: BehaviorBatch,
): Promise<BehaviorBatchResult> {
  if (
    !batch ||
    !batch.metadata ||
    typeof batch.metadata.trackingId !== "string" ||
    batch.metadata.trackingId.trim() === "" ||
    typeof batch.metadata.sessionId !== "string" ||
    batch.metadata.sessionId.trim() === "" ||
    !Array.isArray(batch.signals)
  ) {
    throw new Error("[Backend] Invalid behavior batch payload");
  }

  if (batch.signals.length === 0) {
    throw new Error(
      "[Backend] Behavior batch must contain at least one signal",
    );
  }

  if (batch.signals.length > config.tracking.maxBatchSize) {
    throw new Error(
      `[Backend] Behavior batch size (${batch.signals.length}) exceeds configured maxBatchSize (${config.tracking.maxBatchSize})`,
    );
  }

  const response = await api.post<BackendSuccess<BehaviorBatchResult>>(
    "/internal/gateway/behavior/batch",
    batch,
    {
      headers: {
        [config.tracking.headerName]: batch.metadata.trackingId,
      },
    },
  );
  return response.data.data;
}

// ======================================================
// Utility
// ======================================================

export async function pingBackend(): Promise<boolean> {
  try {
    await api.get("/internal/gateway/servers", {
      params: { limit: 1 },
      timeout: 3000,
    });
    return true;
  } catch (err) {
    console.error("[BackendClient] Ping failed:", (err as Error).message);
    return false;
  }
}

// ======================================================
// Default export
// ======================================================

export default {
  // Servers
  fetchServers,
  fetchAllServers,
  resolveServerByHost,
  reportServerHealth,
  sendOriginProbeResult,

  // Policies
  resolvePolicyByHost,
  resolvePolicyByServerId,
  getPolicyByOrg,
  getPolicyVersion,

  // Reputation
  lookupReputation,
  applyReputation,
  applyReputationBatch,
  syncBans,
  syncAllBans,

  // Events
  sendSecurityEvent,
  sendSecurityEventsBatch,

  // WireGuard
  fetchActivePeers,
  reportHubPeerStatus,

  // Behavioral Tracking
  sendBehaviorBatch,
  deliverBehaviorBatch,

  // Utility
  pingBackend,
};
