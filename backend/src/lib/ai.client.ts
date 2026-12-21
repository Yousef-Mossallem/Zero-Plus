// backend/src/lib/ai.client.ts
// ==================================================================
// Zero Plus - Centralized Backend-to-AI Service HTTP Client
// ------------------------------------------------------------------
// Single outgoing client for Backend -> AI Service admin API.
// Authenticates with X-Admin-Key using AI_ADMIN_API_KEY.
// ==================================================================

export type AIClientErrorCode =
  | "AI_CONFIG_ERROR"
  | "AI_CONNECTION_ERROR"
  | "AI_TIMEOUT"
  | "AI_AUTH_ERROR"
  | "AI_INVALID_REQUEST"
  | "AI_NOT_FOUND"
  | "AI_INVALID_RESPONSE"
  | "AI_CLIENT_ERROR"
  | "AI_SERVICE_UNAVAILABLE";

export class AIClientError extends Error {
  public readonly code: AIClientErrorCode;
  public readonly statusCode?: number;
  public readonly retryable: boolean;
  /** Raw `detail` string returned by the AI service, when present. */
  public readonly detail?: string;

  constructor(
    code: AIClientErrorCode,
    message: string,
    opts?: {
      statusCode?: number;
      retryable?: boolean;
      cause?: unknown;
      detail?: string;
    },
  ) {
    super(
      message,
      opts?.cause !== undefined ? { cause: opts.cause } : undefined,
    );
    this.name = "AIClientError";
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.retryable = opts?.retryable ?? false;
    this.detail = opts?.detail;
  }
}

export type AIModelSize = "small" | "medium" | "large";

/**
 * Status values produced by the AI service admin API
 * (`ProvisioningStatus` + the endpoint-level "not_started"/"accepted"/"unknown").
 */
export type AIProvisioningStatus =
  | "not_started"
  | "none"
  | "requested"
  | "accepted"
  | "training"
  | "ready"
  | "failed"
  | "unknown";

export interface AIProvisionResponse {
  orgId: string;
  status: AIProvisioningStatus;
  message: string;
  size: AIModelSize | null;
}

export interface AIProvisioningStatusResponse {
  orgId: string;
  status: AIProvisioningStatus;
  modelReady: boolean;
  size: AIModelSize | null;
  attempts: number;
  updatedAt: number | null;
  error: string | null;
  /** رقم نسخة الموديل الفعلي على القرص (null لو لسه مفيش موديل) */
  modelVersion: number | null;
  /** وقت آخر تدريب ناجح (epoch seconds) */
  trainedAt: number | null;
  /** 'bootstrap' | 'traffic' */
  trainingSource: string | null;
}

export type AIRetrainStatus = "accepted" | "already_training";

export interface AIRetrainResponse {
  orgId: string;
  status: AIRetrainStatus;
  message: string;
}

// ------------------------------------------------------------------
// Behavior model lifecycle (AI service /admin/behavior/*)
// ------------------------------------------------------------------

/** Training lifecycle reported by the AI service. Never invented locally. */
export type AIBehaviorTrainingStatus =
  | "none"
  | "pending"
  | "training"
  | "ready"
  | "failed";

/** Rollout mode reported by the AI service. Independent of training status. */
export type AIBehaviorRolloutMode = "disabled" | "shadow" | "active";

export interface AIBehaviorStatusResponse {
  orgId: string;
  trainingStatus: AIBehaviorTrainingStatus;
  rolloutMode: AIBehaviorRolloutMode;
  nSamples: number;
  evaluated: boolean;
  evaluationPassed: boolean;
  evaluationMetrics: Record<string, unknown> | null;
  /** True only when the AI service confirms the artifact exists on disk. */
  modelReady: boolean;
  modelVersion: string;
  /** Qualified observations currently buffered for this organization. */
  pendingSamples: number;
  /** Threshold the AI training worker actually enforces. */
  minSamples: number;
  lastTrainedAt: number | null;
  trainingError: string | null;
}

export interface AIBehaviorRolloutResponse {
  orgId: string;
  rolloutMode: AIBehaviorRolloutMode;
  success: boolean;
  /** Why the AI service refused the change (activation guard). */
  reason: string | null;
  message: string;
}

export interface AIBehaviorTrainResponse {
  orgId: string;
  status: string;
  message: string;
  outcome: Record<string, unknown> | null;
}

export interface AIClientOptions {
  baseUrl?: string;
  adminKey?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRIES_LIMIT = 2;
const MAX_ORG_ID_LENGTH = 128;
const MAX_ERROR_DETAIL_LENGTH = 200;
const MAX_TRAINING_SOURCE_LENGTH = 32;
const MAX_ACTIVE_ORGS = 1_000;

const KNOWN_STATUSES: ReadonlySet<string> = new Set<AIProvisioningStatus>([
  "not_started",
  "none",
  "requested",
  "accepted",
  "training",
  "ready",
  "failed",
  "unknown",
]);

const KNOWN_RETRAIN_STATUSES: ReadonlySet<string> = new Set<AIRetrainStatus>([
  "accepted",
  "already_training",
]);

const KNOWN_SIZES: ReadonlySet<string> = new Set<AIModelSize>([
  "small",
  "medium",
  "large",
]);

const KNOWN_BEHAVIOR_TRAINING_STATUSES: ReadonlySet<string> =
  new Set<AIBehaviorTrainingStatus>([
    "none",
    "pending",
    "training",
    "ready",
    "failed",
  ]);

const KNOWN_BEHAVIOR_ROLLOUT_MODES: ReadonlySet<string> =
  new Set<AIBehaviorRolloutMode>(["disabled", "shadow", "active"]);

const MAX_MODEL_VERSION_LENGTH = 64;
const MAX_TRAINING_ERROR_LENGTH = 300;
const MAX_ROLLOUT_REASON_LENGTH = 300;

function resolveDefaultAiServiceUrl(): string {
  const configured = process.env.AI_SERVICE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");

  return process.env.NODE_ENV === "production"
    ? "http://ai-service:8001"
    : "http://localhost:8001";
}

function resolveAdminKey(override?: string): string {
  const key = (override ?? process.env.AI_ADMIN_API_KEY)?.trim();

  if (!key) {
    throw new AIClientError(
      "AI_CONFIG_ERROR",
      "AI_ADMIN_API_KEY is not configured",
    );
  }

  return key;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseStatus(value: unknown, path: string): AIProvisioningStatus {
  if (typeof value !== "string" || !KNOWN_STATUSES.has(value)) {
    throw new AIClientError(
      "AI_INVALID_RESPONSE",
      `AI service returned an unexpected provisioning status on ${path}`,
      { retryable: false },
    );
  }

  return value as AIProvisioningStatus;
}

function parseSize(value: unknown): AIModelSize | null {
  return typeof value === "string" && KNOWN_SIZES.has(value)
    ? (value as AIModelSize)
    : null;
}

function parseModelVersion(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

function parseEpochSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function parseTrainingSource(value: unknown): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, MAX_TRAINING_SOURCE_LENGTH)
    : null;
}

function parseBehaviorTrainingStatus(
  value: unknown,
  path: string,
): AIBehaviorTrainingStatus {
  if (
    typeof value !== "string" ||
    !KNOWN_BEHAVIOR_TRAINING_STATUSES.has(value)
  ) {
    throw new AIClientError(
      "AI_INVALID_RESPONSE",
      `AI service returned an unexpected behavior training status on ${path}`,
      { retryable: false },
    );
  }

  return value as AIBehaviorTrainingStatus;
}

function parseBehaviorRolloutMode(
  value: unknown,
  path: string,
): AIBehaviorRolloutMode {
  if (typeof value !== "string" || !KNOWN_BEHAVIOR_ROLLOUT_MODES.has(value)) {
    throw new AIClientError(
      "AI_INVALID_RESPONSE",
      `AI service returned an unexpected behavior rollout mode on ${path}`,
      { retryable: false },
    );
  }

  return value as AIBehaviorRolloutMode;
}

function parseNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function parseBoundedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, max)
    : null;
}

function parseOrgId(value: unknown, path: string): string {
  if (typeof value !== "string" || !value) {
    throw new AIClientError(
      "AI_INVALID_RESPONSE",
      `AI service response is missing org_id on ${path}`,
      { retryable: false },
    );
  }

  return value;
}

function assertOrgId(orgId: unknown): string {
  const trimmed = typeof orgId === "string" ? orgId.trim() : "";

  if (!trimmed) {
    throw new AIClientError(
      "AI_INVALID_REQUEST",
      "orgId is required for AI provisioning",
      { retryable: false },
    );
  }

  if (trimmed.length > MAX_ORG_ID_LENGTH) {
    throw new AIClientError(
      "AI_INVALID_REQUEST",
      `orgId must not exceed ${MAX_ORG_ID_LENGTH} characters`,
      { retryable: false },
    );
  }

  return trimmed;
}

function assertSize(size: unknown): AIModelSize | undefined {
  if (size === undefined || size === null) return undefined;

  if (typeof size !== "string" || !KNOWN_SIZES.has(size)) {
    throw new AIClientError(
      "AI_INVALID_REQUEST",
      "size must be one of: small, medium, large",
      { retryable: false },
    );
  }

  return size as AIModelSize;
}

function normalizeHttpError(
  status: number,
  path: string,
  detail: string | null,
): AIClientError {
  const suffix = detail ? `: ${detail}` : "";
  const opts = { statusCode: status, detail: detail ?? undefined };

  if (status === 401 || status === 403) {
    return new AIClientError(
      "AI_AUTH_ERROR",
      `AI service authentication failed (${status}) on ${path}${suffix}`,
      { ...opts, retryable: false },
    );
  }

  if (status === 404) {
    return new AIClientError(
      "AI_NOT_FOUND",
      `AI service resource not found (${status}) on ${path}${suffix}`,
      { ...opts, retryable: false },
    );
  }

  if (status === 400 || status === 422) {
    return new AIClientError(
      "AI_INVALID_REQUEST",
      `AI service rejected the request (${status}) on ${path}${suffix}`,
      { ...opts, retryable: false },
    );
  }

  if (status >= 500) {
    return new AIClientError(
      "AI_SERVICE_UNAVAILABLE",
      `AI service is unavailable (${status}) on ${path}${suffix}`,
      { ...opts, retryable: true },
    );
  }

  return new AIClientError(
    "AI_CLIENT_ERROR",
    `AI service rejected the request (${status}) on ${path}${suffix}`,
    { ...opts, retryable: false },
  );
}

export class AIClient {
  private readonly baseUrl: string;
  private readonly adminKey?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: AIClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? resolveDefaultAiServiceUrl()).replace(
      /\/+$/,
      "",
    );
    this.adminKey = options.adminKey;
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxRetries = Math.max(
      0,
      Math.min(MAX_RETRIES_LIMIT, options.maxRetries ?? DEFAULT_MAX_RETRIES),
    );
    this.retryDelayMs = Math.max(
      0,
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    );
  }

  private async readErrorDetail(res: Response): Promise<string | null> {
    let text: string;
    try {
      text = await res.text();
    } catch {
      return null;
    }

    if (!text.trim()) return null;

    try {
      const detail = asRecord(JSON.parse(text))?.detail;
      if (typeof detail === "string" && detail.trim()) {
        return detail.trim().slice(0, MAX_ERROR_DETAIL_LENGTH);
      }
    } catch {
      // Non-JSON error bodies are intentionally not forwarded.
    }

    return null;
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const key = resolveAdminKey(this.adminKey);
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

    let lastError: AIClientError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          "X-Admin-Key": key,
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }

        const res = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!res.ok) {
          const detail = await this.readErrorDetail(res);
          const err = normalizeHttpError(res.status, path, detail);
          if (!err.retryable || attempt === this.maxRetries) {
            throw err;
          }
          lastError = err;
        } else {
          const text = await res.text();
          if (!text.trim()) {
            throw new AIClientError(
              "AI_INVALID_RESPONSE",
              `AI service returned an empty response on ${path}`,
              { statusCode: res.status, retryable: false },
            );
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch (parseErr) {
            throw new AIClientError(
              "AI_INVALID_RESPONSE",
              `AI service returned invalid JSON on ${path}`,
              { statusCode: res.status, retryable: false, cause: parseErr },
            );
          }

          return parsed;
        }
      } catch (err) {
        if (err instanceof AIClientError) {
          if (!err.retryable || attempt === this.maxRetries) {
            throw err;
          }
          lastError = err;
        } else if (isTimeoutError(err)) {
          const timeoutErr = new AIClientError(
            "AI_TIMEOUT",
            `AI service request timed out after ${this.timeoutMs}ms on ${path}`,
            { retryable: true, cause: err },
          );
          if (attempt === this.maxRetries) {
            throw timeoutErr;
          }
          lastError = timeoutErr;
        } else {
          const connErr = new AIClientError(
            "AI_CONNECTION_ERROR",
            `Failed to connect to AI service on ${path}`,
            { retryable: true, cause: err },
          );
          if (attempt === this.maxRetries) {
            throw connErr;
          }
          lastError = connErr;
        }
      }

      if (this.retryDelayMs > 0 && attempt < this.maxRetries) {
        await sleep(this.retryDelayMs * (attempt + 1));
      }
    }

    throw (
      lastError ??
      new AIClientError(
        "AI_CONNECTION_ERROR",
        `AI service request failed on ${path}`,
      )
    );
  }

  /**
   * Request AI model provisioning for an organization.
   * Retries are safe: the AI service deduplicates concurrent/repeated
   * provisioning requests for the same organization.
   */
  async requestProvisioning(
    orgId: string,
    size?: AIModelSize,
  ): Promise<AIProvisionResponse> {
    const id = assertOrgId(orgId);
    const validSize = assertSize(size);
    const path = "/admin/provision";

    const raw = asRecord(
      await this.requestJson(
        "POST",
        path,
        validSize ? { org_id: id, size: validSize } : { org_id: id },
      ),
    );

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      status: parseStatus(raw.status, path),
      message: typeof raw.message === "string" ? raw.message : "",
      size: parseSize(raw.size),
    };
  }

  /**
   * Read the current AI model provisioning status for an organization.
   */
  async getProvisioningStatus(
    orgId: string,
  ): Promise<AIProvisioningStatusResponse> {
    const id = assertOrgId(orgId);
    const path = `/admin/provision/${encodeURIComponent(id)}/status`;

    const raw = asRecord(await this.requestJson("GET", path));

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    if (typeof raw.model_ready !== "boolean") {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service response is missing model_ready on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      status: parseStatus(raw.status, path),
      modelReady: raw.model_ready,
      size: parseSize(raw.size),
      attempts:
        typeof raw.attempts === "number" && Number.isFinite(raw.attempts)
          ? raw.attempts
          : 0,
      updatedAt:
        typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at)
          ? raw.updated_at
          : null,
      error: typeof raw.error === "string" ? raw.error : null,
      modelVersion: parseModelVersion(raw.model_version),
      trainedAt: parseEpochSeconds(raw.trained_at),
      trainingSource: parseTrainingSource(raw.training_source),
    };
  }

  /**
   * Request manual retraining for an organization's existing model.
   */
  async requestRetraining(
    orgId: string,
    size?: AIModelSize,
  ): Promise<AIRetrainResponse> {
    const id = assertOrgId(orgId);
    const validSize = assertSize(size);
    const query = validSize ? `?size=${encodeURIComponent(validSize)}` : "";
    const path = `/admin/retrain/${encodeURIComponent(id)}${query}`;

    const raw = asRecord(await this.requestJson("POST", path));

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    if (
      typeof raw.status !== "string" ||
      !KNOWN_RETRAIN_STATUSES.has(raw.status)
    ) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected retraining status on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      status: raw.status as AIRetrainStatus,
      message: typeof raw.message === "string" ? raw.message : "",
    };
  }

  /**
   * قائمة المنظمات اللي عندها عملية تجهيز/إعادة تدريب شغّالة فعلًا في الـ AI
   * service (الـ lock متاح). الـ AI service بيبدأ إعادة التدريب من نفسه، فالـ
   * Backend محتاج يعرف إن فيه عملية شغّالة حتى لو حالة المنظمة في قاعدة
   * البيانات READY.
   */
  async listActiveProvisioning(): Promise<string[]> {
    const path = "/admin/provision/active";

    const raw = asRecord(await this.requestJson("GET", path));
    const orgIds = raw?.org_ids;

    if (!Array.isArray(orgIds)) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const unique: string[] = [];
    for (const value of orgIds) {
      if (typeof value !== "string" || !value.trim()) continue;
      if (unique.includes(value)) continue;
      unique.push(value);
      if (unique.length >= MAX_ACTIVE_ORGS) break;
    }

    return unique;
  }

  // ==================================================================
  // Behavior model lifecycle
  // ==================================================================

  /**
   * Read the real behavior model lifecycle state for one organization.
   *
   * Every field is taken from the AI service response — the Backend never
   * derives or invents a status, and never treats "a request was sent" as
   * "training succeeded".
   */
  async getBehaviorStatus(orgId: string): Promise<AIBehaviorStatusResponse> {
    const id = assertOrgId(orgId);
    const path = `/admin/behavior/${encodeURIComponent(id)}/status`;

    const raw = asRecord(await this.requestJson("GET", path));

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    if (typeof raw.model_ready !== "boolean") {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service response is missing model_ready on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      trainingStatus: parseBehaviorTrainingStatus(raw.training_status, path),
      rolloutMode: parseBehaviorRolloutMode(raw.rollout_mode, path),
      nSamples: parseNonNegativeInt(raw.n_samples),
      evaluated: raw.evaluated === true,
      evaluationPassed: raw.evaluation_passed === true,
      evaluationMetrics: asRecord(raw.evaluation_metrics),
      modelReady: raw.model_ready,
      modelVersion:
        parseBoundedString(raw.model_version, MAX_MODEL_VERSION_LENGTH) ?? "",
      pendingSamples: parseNonNegativeInt(raw.pending_samples),
      minSamples: parseNonNegativeInt(raw.min_samples),
      lastTrainedAt: parseEpochSeconds(raw.last_trained_at),
      trainingError: parseBoundedString(
        raw.training_error,
        MAX_TRAINING_ERROR_LENGTH,
      ),
    };
  }

  /**
   * Ask the AI service to run one behavior training cycle for an organization.
   *
   * A 202 means the cycle was attempted, NOT that a model was produced — the
   * caller must read the resulting lifecycle state afterwards.
   */
  async requestBehaviorTraining(
    orgId: string,
  ): Promise<AIBehaviorTrainResponse> {
    const id = assertOrgId(orgId);
    const path = `/admin/behavior/${encodeURIComponent(id)}/train`;

    const raw = asRecord(await this.requestJson("POST", path));

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      status: typeof raw.status === "string" ? raw.status : "unknown",
      message: typeof raw.message === "string" ? raw.message : "",
      outcome: asRecord(raw.outcome),
    };
  }

  /**
   * Change the behavior rollout mode.
   *
   * The AI service is the authority on whether a model may be activated: a
   * 409 is returned as `success: false` with the guard's reason instead of an
   * exception, so an unqualified model can never be forced active.
   */
  async setBehaviorRollout(
    orgId: string,
    mode: AIBehaviorRolloutMode,
  ): Promise<AIBehaviorRolloutResponse> {
    const id = assertOrgId(orgId);
    if (!KNOWN_BEHAVIOR_ROLLOUT_MODES.has(mode)) {
      throw new AIClientError(
        "AI_INVALID_REQUEST",
        "mode must be one of: disabled, shadow, active",
        { retryable: false },
      );
    }

    const path = `/admin/behavior/${encodeURIComponent(id)}/rollout`;

    let raw: Record<string, unknown> | null;
    try {
      raw = asRecord(await this.requestJson("POST", path, { mode }));
    } catch (err) {
      if (err instanceof AIClientError && err.statusCode === 409) {
        return {
          orgId: id,
          rolloutMode: mode,
          success: false,
          reason:
            parseBoundedString(err.detail, MAX_ROLLOUT_REASON_LENGTH) ??
            "behavior model cannot be activated",
          message: "AI service refused the rollout change",
        };
      }
      throw err;
    }

    if (!raw) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service returned an unexpected response body on ${path}`,
        { retryable: false },
      );
    }

    const responseOrgId = parseOrgId(raw.org_id, path);
    if (responseOrgId !== id) {
      throw new AIClientError(
        "AI_INVALID_RESPONSE",
        `AI service responded for a different organization on ${path}`,
        { retryable: false },
      );
    }

    return {
      orgId: responseOrgId,
      rolloutMode: parseBehaviorRolloutMode(raw.rollout_mode, path),
      success: raw.success === true,
      reason: parseBoundedString(raw.reason, MAX_ROLLOUT_REASON_LENGTH),
      message: typeof raw.message === "string" ? raw.message : "",
    };
  }
}

export function createAIClient(options?: AIClientOptions): AIClient {
  return new AIClient(options);
}

export const aiClient = new AIClient();
