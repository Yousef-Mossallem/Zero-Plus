// backend/src/modules/assistant/assistant.schema.ts
// ==================================================================
// Zero Plus - General AI Assistant Validation Schemas & API Contracts
// ------------------------------------------------------------------
// prefix: /assistant  (متسجل في app.ts)
//
//   POST   /assistant/chat                              [assistant:use] (SSE)
//   GET    /assistant/conversations                     [assistant:use]
//   GET    /assistant/conversations/:conversationId     [assistant:use]
//   DELETE /assistant/conversations/:conversationId     [assistant:use]
//   POST   /assistant/messages/:messageId/feedback      [assistant:use]
//
// قواعد:
//   1) organizationId / userId من JWT فقط (مش من body)
//   2) page = قائمة ثابتة من مفاتيح الصفحات المسجّلة فعليًا في الفرونت
//   3) حدود الرسالة مطابقة لاصطلاح Reports chat (4,000 حرف) — بدون قص صامت
//   4) الـ validation هنا مش خط الدفاع الأساسي ضد prompt injection؛
//      الدفاع الحقيقي = authorization + data minimization + system rules
// ==================================================================

import { z } from "zod";
import type {
  AssistantMessageFeedback,
  AssistantMessageRole,
} from "@prisma/client";

// ==================================================================
// 1) حدود وثوابت
// ==================================================================

/**
 * أقصى طول لرسالة المستخدم — 5000 حرف (حد الخادم).
 * الطول الزائد يُرفض (400) ولا يُقصّ بصمت.
 */
export const ASSISTANT_MAX_MESSAGE_LENGTH = 5_000;

/** الحد الافتراضي/الأقصى لصفحات القوائم */
export const ASSISTANT_LIST_DEFAULT_LIMIT = 20;
export const ASSISTANT_LIST_MAX_LIMIT = 50;
export const ASSISTANT_MESSAGES_DEFAULT_LIMIT = 50;
export const ASSISTANT_MESSAGES_MAX_LIMIT = 100;

/**
 * مفاتيح الصفحات المدعومة — مشتقة من المسارات المسجّلة فعليًا في
 * `frontend/src/router/AppRouter.tsx` (بدون الشرطة المائلة الأولى).
 *
 *   dashboard        → /dashboard
 *   servers          → /servers
 *   security-events  → /security-events
 *   reputation       → /reputation
 *   organizations    → /organizations
 *   team             → /team
 *   policies         → /policies
 *   behavior         → /behavior
 *   reports          → /reports
 *   notifications    → /notifications
 *   simulation       → /simulation
 *   profile          → /profile
 *
 * أي قيمة تانية تُرفض (400) — مفيش استعلام عشوائي عبر page.
 */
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

/** خريطة page key → المسار الفعلي في الفرونت (للتوثيق والردود) */
export const ASSISTANT_PAGE_ROUTES: Record<AssistantPageKey, string> = {
  dashboard: "/dashboard",
  servers: "/servers",
  "security-events": "/security-events",
  reputation: "/reputation",
  organizations: "/organizations",
  team: "/team",
  policies: "/policies",
  behavior: "/behavior",
  reports: "/reports",
  notifications: "/notifications",
  simulation: "/simulation",
  profile: "/profile",
};

/** اللغات المدعومة — Arabic + English (نفس اصطلاح التقارير) */
export const ASSISTANT_LANGUAGES = ["ar", "en"] as const;
export type AssistantLanguage = (typeof ASSISTANT_LANGUAGES)[number];

/** اللغة الافتراضية الحتمية عند عدم إرسال language (نفس افتراضي التقارير = en) */
export const ASSISTANT_DEFAULT_LANGUAGE: AssistantLanguage = "en";

/** قيم تقييم الرسالة المسموحة فقط */
export const ASSISTANT_FEEDBACK_VALUES = ["helpful", "not_helpful"] as const;
export type AssistantFeedbackValue = (typeof ASSISTANT_FEEDBACK_VALUES)[number];

/** حدود سجل المحادثة (تُطبّق في الخدمة عند تحميل التاريخ) */
export const ASSISTANT_HISTORY_MAX_MESSAGES = 12;
export const ASSISTANT_HISTORY_MAX_CHARS = 12_000;

// ==================================================================
// 2) Helpers
// ==================================================================

const queryInt = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .default(String(fallback))
    .transform((value) => Number(value))
    .pipe(
      z
        .number({ message: "القيمة يجب أن تكون رقمًا" })
        .int("القيمة يجب أن تكون رقمًا صحيحًا")
        .min(min, `القيمة يجب ألا تقل عن ${min}`)
        .max(max, `القيمة يجب ألا تزيد عن ${max}`),
    );

/**
 * أحرف التحكم C0/C1 غير المسموحة في الرسائل (ما عدا tab / LF / CR).
 * بتُرفض بدل ما تتشال بصمت عشان ما نغيّرش معنى الرسالة.
 * الحروف العربية/الإنجليزية والترقيم والرموز التقنية (مثل `server:view`) تفضل كما هي.
 */
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * تنظيف دفاعي للرسالة قبل استخدامها في البرومبت:
 * - توحيد أسطر CRLF/CR إلى LF
 * - إزالة أحرف التحكم غير المسموحة (لو وصلت من مسار غير الـ schema)
 * - trim
 * لا يغيّر الحروف العربية/الإنجليزية ولا الترقيم ولا المعرّفات التقنية.
 */
export function sanitizeAssistantMessage(input: string): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/\r\n?/g, "\n")
    .replace(new RegExp(DISALLOWED_CONTROL_CHARS.source, "g"), "")
    .trim();
}

const assistantMessageSchema = z
  .string({ message: "الرسالة مطلوبة" })
  .trim()
  .min(1, "الرسالة فارغة")
  .max(
    ASSISTANT_MAX_MESSAGE_LENGTH,
    `الرسالة أطول من ${ASSISTANT_MAX_MESSAGE_LENGTH} حرف`,
  )
  .refine((value) => !DISALLOWED_CONTROL_CHARS.test(value), {
    message: "الرسالة تحتوي على أحرف تحكم غير مسموحة",
  });

const optionalUuid = (label: string) =>
  z
    .string({ message: `${label} غير صالح` })
    .uuid(`${label} غير صالح`)
    .nullish();

// ==================================================================
// 3) Chat request  POST /assistant/chat
// ==================================================================

export const assistantChatRequestSchema = z
  .object({
    /** رسالة المستخدم الحالية (مطلوبة، 1..5000 حرف) */
    message: assistantMessageSchema,

    /** الصفحة الحالية — لازم تكون واحدة من مفاتيح الصفحات الفعلية */
    page: z.enum(ASSISTANT_PAGE_KEYS, {
      message: `page يجب أن تكون واحدة من: ${ASSISTANT_PAGE_KEYS.join(", ")}`,
    }),

    /**
     * اختياري: حصر سياق السيرفرات/الأحداث على سيرفر واحد.
     * الملكية للمؤسسة + الصلاحية بيتحققوا في السياق قبل أي استخدام.
     */
    serverId: optionalUuid("serverId"),

    /**
     * اختياري: ربط السياق بتقرير محدد (نفس المؤسسة + reports:view).
     * التقرير التاني/غير الموجود يرجع 404 بنفس الرسالة (بدون كشف وجوده).
     */
    reportId: optionalUuid("reportId"),

    /**
     * اختياري: متابعة محادثة موجودة.
     * لازم تكون مملوكة لنفس المستخدم + نفس المؤسسة وغير منتهية.
     */
    conversationId: optionalUuid("conversationId"),

    /** لغة الرد المطلوبة — ar أو en، الافتراضي en */
    language: z
      .enum(ASSISTANT_LANGUAGES, {
        message: "language يجب أن يكون ar أو en",
      })
      .default(ASSISTANT_DEFAULT_LANGUAGE),
  })
  .strict();

export type AssistantChatInput = z.infer<typeof assistantChatRequestSchema>;

// ==================================================================
// 4) Conversations
// ==================================================================

export const listConversationsQuerySchema = z.object({
  page: queryInt(1, 1, 100_000),
  limit: queryInt(ASSISTANT_LIST_DEFAULT_LIMIT, 1, ASSISTANT_LIST_MAX_LIMIT),
});

export type ListConversationsQuery = z.infer<
  typeof listConversationsQuerySchema
>;

export const conversationIdParamsSchema = z.object({
  conversationId: z.string().uuid("معرف المحادثة غير صالح"),
});

export type ConversationIdParams = z.infer<typeof conversationIdParamsSchema>;

export const listMessagesQuerySchema = z.object({
  page: queryInt(1, 1, 100_000),
  limit: queryInt(
    ASSISTANT_MESSAGES_DEFAULT_LIMIT,
    1,
    ASSISTANT_MESSAGES_MAX_LIMIT,
  ),
});

export type ListMessagesQuery = z.infer<typeof listMessagesQuerySchema>;

// ==================================================================
// 5) Feedback  POST /assistant/messages/:messageId/feedback
// ==================================================================

export const messageIdParamsSchema = z.object({
  messageId: z.string().uuid("معرف الرسالة غير صالح"),
});

export type MessageIdParams = z.infer<typeof messageIdParamsSchema>;

export const messageFeedbackSchema = z
  .object({
    feedback: z.enum(ASSISTANT_FEEDBACK_VALUES, {
      message: "feedback يجب أن يكون helpful أو not_helpful",
    }),
  })
  .strict();

export type MessageFeedbackInput = z.infer<typeof messageFeedbackSchema>;

// ==================================================================
// 6) Feedback mapping helpers (API value ↔ Prisma enum)
// ==================================================================

export function toPrismaFeedback(
  value: AssistantFeedbackValue,
): AssistantMessageFeedback {
  return value === "helpful" ? "HELPFUL" : "NOT_HELPFUL";
}

export function fromPrismaFeedback(
  value: AssistantMessageFeedback | null | undefined,
): AssistantFeedbackValue | null {
  if (value === "HELPFUL") return "helpful";
  if (value === "NOT_HELPFUL") return "not_helpful";
  return null;
}

// ==================================================================
// 7) API response / stream contracts (explicit, not raw DB models)
// ==================================================================

export interface AssistantPagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

/** حالة الاستخدام الفعلية من المزوّد — null = غير متاحة (لا تُخترع) */
export interface AssistantUsageMetadata {
  promptTokens: number | null;
  candidatesTokens: number | null;
  totalTokens: number | null;
  cachedContentTokens: number | null;
  thoughtsTokens: number | null;
  usageAvailable: boolean;
  model: string | null;
  durationMs: number;
  finishReason: string | null;
  providerStatus: "SUCCEEDED";
}

export interface AssistantMessageUsageDto {
  model: string | null;
  promptTokens: number | null;
  candidatesTokens: number | null;
  totalTokens: number | null;
  cachedContentTokens: number | null;
  usageAvailable: boolean | null;
  durationMs: number | null;
}

export interface AssistantMessageDto {
  id: string;
  role: AssistantMessageRole;
  content: string;
  createdAt: string;
  feedback: AssistantFeedbackValue | null;
  feedbackAt: string | null;
  usage: AssistantMessageUsageDto | null;
}

export interface AssistantConversationSummaryDto {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastMessagePreview: string | null;
  lastMessageRole: AssistantMessageRole | null;
  lastMessageAt: string | null;
}

export interface AssistantConversationListResult {
  conversations: AssistantConversationSummaryDto[];
  pagination: AssistantPagination;
}

export interface AssistantConversationDetailDto {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  messages: AssistantMessageDto[];
  pagination: AssistantPagination;
}

export interface AssistantConversationDeletedDto {
  id: string;
  deleted: true;
}

export interface AssistantFeedbackDto {
  messageId: string;
  feedback: AssistantFeedbackValue;
  feedbackAt: string;
}

// ------------------------------------------------------------------
// SSE stream events (event: <name> + data: <json>)
// ------------------------------------------------------------------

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
  usage: AssistantUsageMetadata;
}

export interface AssistantStreamErrorPayload {
  code: string;
  message: string;
  retryAfterSec?: number;
}

export type AssistantStreamEvent =
  | { event: "message_start"; data: AssistantMessageStartPayload }
  | { event: "message_delta"; data: AssistantMessageDeltaPayload }
  | { event: "message_complete"; data: AssistantMessageCompletePayload }
  | { event: "error"; data: AssistantStreamErrorPayload };

export const ASSISTANT_STREAM_EVENTS = [
  "message_start",
  "message_delta",
  "message_complete",
  "error",
] as const;
