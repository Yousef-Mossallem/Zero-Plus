// frontend/src/services/assistantService.ts
// ==================================================================
// Zero Plus - Global AI Assistant Service
// مربوط بـ backend/modules/assistant (assistant.routes.ts / assistant.schema.ts)
//
//   POST   /assistant/chat                              → SSE stream
//   GET    /assistant/conversations                     → list conversations
//   GET    /assistant/conversations/:conversationId     → conversation messages
//   DELETE /assistant/conversations/:conversationId     → delete conversation
//   POST   /assistant/messages/:messageId/feedback      → helpful / not_helpful
//
// ملاحظات مهمة:
// - الـ Base URL هو نفس VITE_API_URL المستخدم في api.ts (مفيش base جديد).
// - المصادقة نفس JWT المستخدم في باقي التطبيق (Authorization: Bearer).
// - POST /chat بيرجع text/event-stream، فبنستخدم fetch + ReadableStream
//   (EventSource مش بيقدر يبعت POST ولا headers).
// - الـ Backend schema صارم: منبعتش أي حقول إضافية. لا organizationId ولا userId.
// - أخطاء SSE (event: error) ممكن توصل مع HTTP 200، فمش بنعتمد على
//   response.ok وحده — بنقرأ الأحداث ونرمي AssistantApiError عند error.
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { Pagination } from "./types";
import { useAuthStore } from "../store/authStore";

// ==================================================================
// Types — مطابقة لعقود assistant.schema.ts
// ==================================================================

export const ASSISTANT_PAGE_KEYS = [
  "dashboard",
  "servers",
  "security-events",
  "reputation",
  "organizations",
  "team",
  "policies",
  "behavior",
  "reports",
  "notifications",
  "simulation",
  "profile",
] as const;

export type AssistantPageKey = (typeof ASSISTANT_PAGE_KEYS)[number];

export const ASSISTANT_MAX_MESSAGE_LENGTH = 5_000;
export const ASSISTANT_LIST_DEFAULT_LIMIT = 20;
export const ASSISTANT_LIST_MAX_LIMIT = 50;
export const ASSISTANT_MESSAGES_DEFAULT_LIMIT = 50;
export const ASSISTANT_MESSAGES_MAX_LIMIT = 100;

export type AssistantLanguage = "ar" | "en";
export type AssistantFeedbackValue = "helpful" | "not_helpful";
export type AssistantMessageRole = "USER" | "ASSISTANT";

/** الصفحات اللي ليها Context حقيقي في الـ Backend حاليًا */
export const ASSISTANT_LIVE_CONTEXT_PAGES: AssistantPageKey[] = [
  "dashboard",
  "servers",
  "security-events",
  "policies",
  "reports",
  "behavior",
];

export interface AssistantPagination extends Pagination {}

export interface AssistantMessageUsage {
  model: string | null;
  promptTokens: number | null;
  candidatesTokens: number | null;
  totalTokens: number | null;
  cachedContentTokens: number | null;
  usageAvailable: boolean | null;
  durationMs: number | null;
}

export interface AssistantUsage extends AssistantMessageUsage {
  thoughtsTokens: number | null;
  finishReason: string | null;
  providerStatus: string;
}

export interface AssistantMessageDto {
  id: string;
  role: AssistantMessageRole;
  content: string;
  createdAt: string;
  feedback: AssistantFeedbackValue | null;
  feedbackAt: string | null;
  usage: AssistantMessageUsage | null;
}

export interface AssistantConversationSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastMessagePreview: string | null;
  lastMessageRole: AssistantMessageRole | null;
  lastMessageAt: string | null;
}

export interface AssistantConversationDetail {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  messages: AssistantMessageDto[];
  pagination: AssistantPagination;
}

export interface AssistantChatInput {
  message: string;
  page: AssistantPageKey;
  serverId?: string | null;
  reportId?: string | null;
  conversationId?: string | null;
  language?: AssistantLanguage;
}

export interface AssistantMessageStartPayload {
  conversationId: string | null;
  userMessageId: string | null;
  persisted: boolean;
  historySaved: boolean;
  language: AssistantLanguage;
  page: AssistantPageKey;
  model: string | null;
}

export interface AssistantMessageDeltaPayload {
  delta: string;
}

export interface AssistantMessageCompletePayload {
  conversationId: string | null;
  userMessageId: string | null;
  assistantMessageId: string | null;
  persisted: boolean;
  historySaved: boolean;
  language: AssistantLanguage;
  page: AssistantPageKey;
  usage: AssistantUsage;
}

export interface AssistantStreamErrorPayload {
  code: string;
  message: string;
  retryAfterSec?: number;
}

// ==================================================================
// Error — بنحافظ على code/status/retryAfterSec/details
// ==================================================================

export class AssistantApiError extends Error {
  code: string;
  status?: number;
  retryAfterSec?: number;
  details?: unknown;
  fieldErrors: Record<string, string>;

  constructor(
    code: string,
    message: string,
    options: {
      status?: number;
      retryAfterSec?: number;
      details?: unknown;
      fieldErrors?: Record<string, string>;
    } = {},
  ) {
    super(message);
    this.name = "AssistantApiError";
    this.code = code;
    this.status = options.status;
    this.retryAfterSec = options.retryAfterSec;
    this.details = options.details;
    this.fieldErrors = options.fieldErrors ?? {};
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null;
}

function readRetryAfter(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  }
  return undefined;
}

function readFieldErrors(data: Json): Record<string, string> {
  const out: Record<string, string> = {};
  const errors = data["errors"];
  if (Array.isArray(errors)) {
    for (const item of errors) {
      if (!isObject(item) || typeof item["message"] !== "string") continue;
      const field =
        typeof item["field"] === "string"
          ? item["field"]
          : Array.isArray(item["path"])
            ? item["path"].map(String).join(".")
            : "";
      if (field && !out[field]) out[field] = item["message"];
    }
  }
  return out;
}

function errorFromEnvelope(
  data: unknown,
  status: number | undefined,
  fallbackMessage: string,
  retryAfterHeader?: unknown,
): AssistantApiError {
  const obj = isObject(data) ? data : {};
  const nested = isObject(obj["error"]) ? obj["error"] : null;
  const code =
    (typeof obj["code"] === "string" ? obj["code"] : undefined) ??
    (nested && typeof nested["code"] === "string"
      ? nested["code"]
      : undefined) ??
    (status === 401
      ? "UNAUTHORIZED"
      : status === 403
        ? "FORBIDDEN_PERMISSION"
        : status === 429
          ? "ASSISTANT_RATE_LIMITED"
          : "UNKNOWN_ERROR");
  const message =
    (typeof obj["message"] === "string" && obj["message"]
      ? obj["message"]
      : undefined) ??
    (nested && typeof nested["message"] === "string" && nested["message"]
      ? nested["message"]
      : undefined) ??
    fallbackMessage;
  const details = obj["details"] ?? nested?.["details"];
  const retryAfterSec =
    readRetryAfter(retryAfterHeader) ??
    readRetryAfter(isObject(details) ? details["retryAfterSec"] : undefined);

  return new AssistantApiError(code, message, {
    status,
    retryAfterSec,
    details,
    fieldErrors: readFieldErrors(obj),
  });
}

function normalizeAxiosError(error: unknown): AssistantApiError {
  if (error instanceof AssistantApiError) return error;
  if (!isObject(error)) {
    return new AssistantApiError(
      "NETWORK_ERROR",
      "Could not reach the assistant.",
    );
  }
  const response = error["response"];
  if (!isObject(response)) {
    return new AssistantApiError(
      "NETWORK_ERROR",
      "Could not reach the assistant. Check your connection and try again.",
    );
  }
  const status =
    typeof response["status"] === "number" ? response["status"] : undefined;
  const headers = isObject(response["headers"]) ? response["headers"] : {};
  const getHeader = (name: string): unknown => {
    const getter = headers["get"];
    if (typeof getter === "function") {
      try {
        const value = (getter as (key: string) => unknown).call(headers, name);
        if (value !== undefined && value !== null) return value;
      } catch {
        // fall through to plain property lookup
      }
    }
    return headers[name.toLowerCase()] ?? headers[name];
  };
  return errorFromEnvelope(
    response["data"],
    status,
    typeof error["message"] === "string"
      ? error["message"]
      : "Request failed",
    getHeader("retry-after"),
  );
}

// ==================================================================
// Auth / base URL helpers
// ==================================================================

function getApiBase(): string {
  const fromConfig = (import.meta.env.VITE_API_URL as string | undefined)?.trim();
  if (fromConfig) return fromConfig.replace(/\/+$/, "");
  const fromAxios = (api.defaults.baseURL ?? "").replace(/\/+$/, "");
  return fromAxios;
}

function getAccessToken(): string | null {
  try {
    const token = useAuthStore.getState().token;
    if (token) return token;
  } catch {
    // fall through to persisted storage
  }
  try {
    const raw = localStorage.getItem("zero-plus-auth");
    if (raw) {
      const parsed = JSON.parse(raw) as { state?: { token?: unknown } };
      if (typeof parsed.state?.token === "string") return parsed.state.token;
    }
  } catch {
    // ignore malformed storage
  }
  try {
    return localStorage.getItem("zp_token");
  } catch {
    return null;
  }
}

// ==================================================================
// SSE streaming chat
// ==================================================================

export interface AssistantStreamHandlers {
  onStart?: (payload: AssistantMessageStartPayload) => void;
  onDelta?: (delta: string) => void;
  onComplete?: (payload: AssistantMessageCompletePayload) => void;
}

type SseEvent = { event: string; data: unknown };

/** يحوّل إطار SSE خام (سطور event:/data:) إلى حدث منفصل */
function parseSseFrame(frame: string): SseEvent | null {
  let event = "message";
  const dataLines: string[] = [];
  const lines = frame.replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const sep = line.indexOf(":");
    const field = sep === -1 ? line : line.slice(0, sep);
    let value = sep === -1 ? "" : line.slice(sep + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join("\n");
  try {
    return { event, data: JSON.parse(raw) as unknown };
  } catch {
    return null;
  }
}

/**
 * POST /assistant/chat — SSE streaming
 *
 * - بيحفظ conversationId من message_start عن طريق onStart فورًا.
 * - onDelta بتتنادى مع كل جزء نص جديد بالترتيب.
 * - onComplete بتتنادى مع assistantMessageId/usage.
 * - أخطاء الـ SSE (event: error) أو HTTP غير 2xx بترمي AssistantApiError
 *   (بعد ما تكون الأجزاء السابقة اتبعتت لـ onDelta).
 */
export async function streamAssistantChat(
  input: AssistantChatInput,
  handlers: AssistantStreamHandlers = {},
  signal?: AbortSignal,
): Promise<void> {
  const base = getApiBase();
  const token = getAccessToken();

  // الـ body مطابق للـ schema الصارم: الحقول الستة فقط
  const body = {
    message: input.message,
    page: input.page,
    serverId: input.serverId ?? null,
    reportId: input.reportId ?? null,
    conversationId: input.conversationId ?? null,
    language: input.language ?? "en",
  };

  let response: Response;
  try {
    response = await fetch(`${base}/assistant/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    throw new AssistantApiError(
      "NETWORK_ERROR",
      "Could not reach the assistant. Check your connection and try again.",
    );
  }

  if (!response.ok) {
    const contentType = response.headers.get("content-type") ?? "";
    let data: unknown = null;
    try {
      if (contentType.includes("application/json")) {
        data = await response.json();
      } else {
        const text = await response.text();
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = { message: text };
        }
      }
    } catch {
      data = null;
    }
    throw errorFromEnvelope(
      data,
      response.status,
      `Request failed with status ${response.status}`,
      response.headers.get("retry-after"),
    );
  }

  const stream = response.body;
  if (!stream) {
    throw new AssistantApiError(
      "STREAM_UNAVAILABLE",
      "The assistant response stream is unavailable.",
      { status: response.status },
    );
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;

  const dispatch = (frame: string): void => {
    const parsed = parseSseFrame(frame);
    if (!parsed) return;
    const { event, data } = parsed;
    const payload = isObject(data) ? data : {};

    if (event === "message_start") {
      handlers.onStart?.({
        conversationId:
          typeof payload["conversationId"] === "string"
            ? payload["conversationId"]
            : null,
        userMessageId:
          typeof payload["userMessageId"] === "string"
            ? payload["userMessageId"]
            : null,
        persisted: payload["persisted"] === true,
        historySaved: payload["historySaved"] === true,
        language: payload["language"] === "ar" ? "ar" : "en",
        page: (ASSISTANT_PAGE_KEYS as readonly string[]).includes(
          String(payload["page"]),
        )
          ? (payload["page"] as AssistantPageKey)
          : "dashboard",
        model: typeof payload["model"] === "string" ? payload["model"] : null,
      });
      return;
    }

    if (event === "message_delta") {
      if (typeof payload["delta"] === "string" && payload["delta"]) {
        handlers.onDelta?.(payload["delta"]);
      }
      return;
    }

    if (event === "message_complete") {
      completed = true;
      const usageRaw = isObject(payload["usage"]) ? payload["usage"] : {};
      const num = (v: unknown) => (typeof v === "number" ? v : null);
      handlers.onComplete?.({
        conversationId:
          typeof payload["conversationId"] === "string"
            ? payload["conversationId"]
            : null,
        userMessageId:
          typeof payload["userMessageId"] === "string"
            ? payload["userMessageId"]
            : null,
        assistantMessageId:
          typeof payload["assistantMessageId"] === "string"
            ? payload["assistantMessageId"]
            : null,
        persisted: payload["persisted"] === true,
        historySaved: payload["historySaved"] === true,
        language: payload["language"] === "ar" ? "ar" : "en",
        page: (ASSISTANT_PAGE_KEYS as readonly string[]).includes(
          String(payload["page"]),
        )
          ? (payload["page"] as AssistantPageKey)
          : "dashboard",
        usage: {
          model: typeof usageRaw["model"] === "string" ? usageRaw["model"] : null,
          promptTokens: num(usageRaw["promptTokens"]),
          candidatesTokens: num(usageRaw["candidatesTokens"]),
          totalTokens: num(usageRaw["totalTokens"]),
          cachedContentTokens: num(usageRaw["cachedContentTokens"]),
          thoughtsTokens: num(usageRaw["thoughtsTokens"]),
          usageAvailable: usageRaw["usageAvailable"] === true,
          durationMs: num(usageRaw["durationMs"]) ?? 0,
          finishReason:
            typeof usageRaw["finishReason"] === "string"
              ? usageRaw["finishReason"]
              : null,
          providerStatus:
            typeof usageRaw["providerStatus"] === "string"
              ? usageRaw["providerStatus"]
              : "SUCCEEDED",
        },
      });
      return;
    }

    if (event === "error") {
      const code =
        typeof payload["code"] === "string" ? payload["code"] : "UNKNOWN_ERROR";
      const message =
        typeof payload["message"] === "string"
          ? payload["message"]
          : "The assistant request failed.";
      throw new AssistantApiError(code, message, {
        retryAfterSec: readRetryAfter(payload["retryAfterSec"]),
      });
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // الباك يكتب \n، لكن بنتعامل مع \r\n برضه
      buffer = buffer.replace(/\r\n/g, "\n");
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        dispatch(frame);
        idx = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, "\n");
    if (buffer.trim()) dispatch(buffer);
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // ignore cancel failure
    }
    if (isAbortError(error) || signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  if (!completed) {
    throw new AssistantApiError(
      "STREAM_INTERRUPTED",
      "The connection was interrupted before the answer finished.",
    );
  }
}

// ==================================================================
// Conversations
// ==================================================================

export async function listAssistantConversations(
  page = 1,
  limit = ASSISTANT_LIST_DEFAULT_LIMIT,
): Promise<{
  data: AssistantConversationSummary[];
  pagination: AssistantPagination;
}> {
  try {
    const { data } = await api.get<{
      data: AssistantConversationSummary[];
      pagination: AssistantPagination;
    }>("/assistant/conversations", {
      params: cleanParams({
        page: Math.max(1, page),
        limit: Math.max(1, Math.min(limit, ASSISTANT_LIST_MAX_LIMIT)),
      }),
    });
    return {
      data: data.data ?? [],
      pagination: data.pagination as AssistantPagination,
    };
  } catch (error) {
    throw normalizeAxiosError(error);
  }
}

export async function getAssistantConversation(
  conversationId: string,
  page = 1,
  limit = ASSISTANT_MESSAGES_DEFAULT_LIMIT,
): Promise<AssistantConversationDetail> {
  try {
    const { data } = await api.get<{ data: AssistantConversationDetail }>(
      `/assistant/conversations/${encodeURIComponent(conversationId)}`,
      {
        params: cleanParams({
          page: Math.max(1, page),
          limit: Math.max(1, Math.min(limit, ASSISTANT_MESSAGES_MAX_LIMIT)),
        }),
      },
    );
    return data.data;
  } catch (error) {
    throw normalizeAxiosError(error);
  }
}

/**
 * تحميل كل رسائل المحادثة (الترتيب تصاعدي: Page 1 فيها أقدم الرسائل).
 * بنلف على الصفحات لحد آخر واحدة بحد أقصى آمن.
 */
export async function getAssistantConversationMessages(
  conversationId: string,
): Promise<AssistantMessageDto[]> {
  const limit = ASSISTANT_MESSAGES_MAX_LIMIT;
  const first = await getAssistantConversation(conversationId, 1, limit);
  const all = [...first.messages];
  let page = 1;
  let hasNext = first.pagination.hasNextPage;
  let totalPages = first.pagination.totalPages;
  const maxPages = 50;
  while (hasNext && page < totalPages && page < maxPages) {
    page += 1;
    const next = await getAssistantConversation(conversationId, page, limit);
    all.push(...next.messages);
    hasNext = next.pagination.hasNextPage;
    totalPages = next.pagination.totalPages;
  }
  // ضمان الترتيب التصاعدي حسب createdAt
  all.sort((a, b) => {
    const ta = new Date(a.createdAt).getTime();
    const tb = new Date(b.createdAt).getTime();
    return ta - tb;
  });
  return all;
}

export async function deleteAssistantConversation(
  conversationId: string,
): Promise<{ id: string; deleted: boolean }> {
  try {
    const { data } = await api.delete<{
      message: string;
      data: { id: string; deleted: boolean };
    }>(`/assistant/conversations/${encodeURIComponent(conversationId)}`);
    return data.data;
  } catch (error) {
    throw normalizeAxiosError(error);
  }
}

// ==================================================================
// Feedback
// ==================================================================

export async function submitAssistantFeedback(
  messageId: string,
  feedback: AssistantFeedbackValue,
): Promise<{
  messageId: string;
  feedback: AssistantFeedbackValue;
  feedbackAt: string;
}> {
  try {
    const { data } = await api.post<{
      data: {
        messageId: string;
        feedback: AssistantFeedbackValue;
        feedbackAt: string;
      };
    }>(
      `/assistant/messages/${encodeURIComponent(messageId)}/feedback`,
      { feedback },
    );
    return data.data;
  } catch (error) {
    throw normalizeAxiosError(error);
  }
}
