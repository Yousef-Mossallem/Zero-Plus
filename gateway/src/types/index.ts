// ======================================================
// ZERO PLUS GATEWAY — Types
// كل الأنواع المشتركة بين ملفات الـ Gateway
// ======================================================

// ------ الإشارات الخام اللي بتيجي مع كل طلب ------
export interface Signals {
  host: string;
  ip: string;                        // IP الزائر
  ja4: string | null;                // JA4 fingerprint من Nginx header
  ja3: string | null;                // JA3 fingerprint (TLS)
  deviceFingerprint: string | null;  // بصمة الجهاز (cookie/header)
  path: string;                      // المسار المطلوب /login /api/...
  method: string;                    // GET POST PUT DELETE
  orgId: string;                     // الشركة المستهدفة
  userAgent: string | null;          // User-Agent header
  requestSize: number;               // حجم الطلب بالـ bytes
  timestamp: number;                 // وقت الطلب Unix ms
  hasClearance: boolean;             // عنده clearance cookie صالح؟
  clearanceToken: string | null;     // التوكن نفسه لو موجود
}

// ------ مكونات الـ Risk Score ------
export interface RiskComponents {
  ipScore: number;          // سمعة الـ IP  (0–30)
  rateScore: number;        // معدل الطلبات (0–25)
  ja4Score: number;         // بصمة TLS مشبوهة (0–15)
  fingerprintScore: number; // بصمة الجهاز (0–15)
  aiScore: number;          // شذوذ من AI Service (0–30)
  pathScore: number;        // حساسية المسار (0–10)
  historyScore: number;     // سجل سابق في Redis (0–20)
}

// ------ نتيجة محرك المخاطر ------
export interface RiskResult {
  score: number;            // المجموع 0–100
  components: RiskComponents;
  reasons: string[];        // أسباب بشرية للـ logging
}

// ------ القرار النهائي ------
export type DecisionAction = 'ALLOW' | 'RATE_LIMIT' | 'CHALLENGE' | 'BLOCK';

export type ChallengeType = 'JS_SILENT' | 'FINGERPRINT' | 'JA4';

export interface Decision {
  action: DecisionAction;
  challengeType?: ChallengeType;  // لو action = CHALLENGE
  reason: string;                 // سبب القرار للـ logging
  score: number;                  // الـ Risk Score
  riskComponents: RiskComponents;
}

// ------ السمعة من Backend/Redis ------
export interface ReputationEntry {
  ip: string;
  score: number;            // 0–10
  bannedUntil: number | null; // Unix ms أو null
  isPermanent: boolean;
  points: number;           // نقاط متراكمة
}

// ------ الـ Context الكامل للطلب ------
export interface RequestContext {
  id: string;               // UUID لكل طلب
  signals: Signals;
  reputation: ReputationEntry | null;
  riskResult: RiskResult | null;
  decision: Decision | null;
  startTime: number;        // لحساب وقت المعالجة
}

// ------ السياسة الخاصة بكل شركة ------
export interface OrgPolicy {
  orgId: string;
  allowThreshold: number;       // default: 30
  rateLimitThreshold: number;   // default: 60
  challengeThreshold: number;   // default: 80
  // blockThreshold = ما فوق challengeThreshold
  customRules: PolicyRule[];
}

export interface PolicyRule {
  field: keyof Signals;
  operator: 'eq' | 'contains' | 'gt' | 'lt';
  value: string | number;
  action: DecisionAction;
}

// ------ رد AI Service ------
export interface AIAnalysisResult {
  orgId: string;
  anomalyScore: number;     // 0–1
  surgeDetected: boolean;
  pathSensitivity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  recommendation: DecisionAction;
}

// ------ Security Event للـ logging ------
export interface SecurityEvent {
  requestId: string;
  orgId: string;
  ip: string;
  ja4: string | null;
  ja3: string | null;
  deviceFingerprint: string | null;
  path: string;
  method: string;
  action: DecisionAction;
  score: number;
  riskComponents: RiskComponents;
  reasons: string[];
  timestamp: number;
  processingTimeMs: number;
}

// ------ Clearance Cookie ------
export interface ClearancePayload {
  ip: string;
  deviceFingerprint: string;
  orgId: string;
  issuedAt: number;
  expiresAt: number;
}

// ------ Ban في Redis ------
export interface BanEntry {
  ip: string;
  deviceFingerprint: string | null;
  bannedUntil: number;      // Unix ms
  isPermanent: boolean;
  reason: string;
}

// ======================================================
// Server & WireGuard Types (aligned with Prisma & Backend)
// ======================================================

export type ServerSetupMode = 'ORIGIN' | 'GUARD';

export type ServerStatus =
  | 'PENDING'
  | 'ONLINE'
  | 'DEGRADED'
  | 'OFFLINE'
  | 'MAINTENANCE';

export type ServerMode = 'PROTECT' | 'MONITOR_ONLY';

/**
 * Server payload returned by Backend /internal/gateway/servers and /servers/resolve.
 * Supports both ORIGIN (direct originIp) and GUARD (WireGuard tunnelPeerIp) modes.
 */
export interface GatewayServer {
  id: string;
  domain: string;
  organizationId: string;
  trackingId: string;
  setupMode?: ServerSetupMode;
  originIp: string | null;
  originPort: number;
  sslEnabled: boolean;
  status: ServerStatus;
  mode: ServerMode;
  dnsVerified: boolean;
  gatewayReachable: boolean;
  originReachable: boolean;
  tunnelUp?: boolean;
  tunnelPeerIp?: string | null;
  lastAgentAt?: string | null;
  maxRequestsPerSecond: number | null;
  safeRequestsPerSecond?: number | null;
  updatedAt: string;
}

/**
 * Server summary embedded in Backend /internal/gateway/policies/resolve responses.
 */
export interface PolicyResolveServer {
  id: string;
  domain: string;
  trackingId: string;
  originIp: string | null;
  originPort: number;
  status: ServerStatus;
  mode: ServerMode;
  setupMode: ServerSetupMode;
  tunnelUp: boolean;
  lastAgentAt: string | null;
  maxRequestsPerSecond: number | null;
}

// ------ WireGuard Peer & Hub Types ------

export type WireGuardPeerConnectionState =
  | 'connected'
  | 'stale'
  | 'never_connected';

/** Active WireGuard peer returned by GET /internal/gateway/peers */
export interface ActiveWireGuardPeer {
  serverId: string;
  domain: string;
  publicKey: string;
  tunnelPeerIp: string;
  registeredAt: string | null;
}

export interface WireGuardPeersData {
  peers: ActiveWireGuardPeer[];
  count: number;
}

/** Hub peer status report sent to POST /internal/gateway/peer-status */
export interface HubPeerStatusPayload {
  publicKey: string;
  serverId?: string;
  tunnelUp: boolean;
  lastHandshakeAgeSec: number | null;
  lastHandshakeAt: string | null;
  tunnelRxBytes: string;
  tunnelTxBytes: string;
}

export interface HubPeerStatusResult {
  ok: boolean;
  serverId: string;
  tunnelUp: boolean;
  status: ServerStatus;
}

// ======================================================
// Behavioral Tracking Types
// ======================================================

export type BehaviorSignalType =
  | 'page_view'
  | 'transition'
  | 'click'
  | 'scroll'
  | 'session_heartbeat';

export interface BehaviorSignalMetadata {
  path: string;
  referrerPath?: string;
  elementLabel?: string;
  dwellMs?: number;
  scrollDepth?: number;
  rageClick?: boolean;
  isEntry?: boolean;
  isExit?: boolean;
  longPause?: boolean;
}

export interface BehaviorSignal {
  type: BehaviorSignalType;
  timestamp: string;
  metadata: BehaviorSignalMetadata;
}

export interface BehaviorBatchMetadata {
  batchId: string;
  trackingId: string;
  serverId?: string;
  organizationId?: string;
  sessionId: string;
  visitorId?: string;
  isReturning?: boolean;
  isBounce?: boolean;
  sessionDurationMs?: number;
  day: string;
  sentAt: string;
  receivedAt: string;
}

export interface BehaviorBatch {
  metadata: BehaviorBatchMetadata;
  signals: BehaviorSignal[];
}

export interface BehaviorBatchResult {
  accepted: boolean;
  processedCount: number;
  receivedAt: string;
}

export interface BehaviorPolicySettings {
  enableBehaviorTracking: boolean;
  behaviorRetentionDays: number;
  behaviorSampleRate: number;
  behaviorExcludedPaths: string[];
  behaviorCollectMouse: boolean;
  behaviorRequireConsent: boolean;
  behaviorUseBeacon: boolean;
}