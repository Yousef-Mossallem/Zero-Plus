// frontend/src/services/reportsService.ts
// ==================================================================
// Zero Plus - Reports Service
// مربوط بـ backend/modules/reports (reports.routes.ts / reports.schema.ts)
//   POST   /reports        → 201 { success, message, data:{id,title,type,status,...} }
//   GET    /reports        → { success, data[], pagination, summary:{[status]:count} } (من غير content)
//   GET    /reports/:id    → { success, data: Report كامل }
//   DELETE /reports/:id    → { success, message, data }          (OWNER/ADMIN)
//   POST   /reports/chat   → { success, data:{ reply, model, tokensUsed } }
// قيود الباك: periodEnd بعد periodStart • الفترة ≤ 31 يوم • مش أقدم من 365 يوم
// والتواريخ ISO UTC بتنتهي بـ Z.
//
// ملاحظة مهمة:
// - STATISTICS هو نوع إدخال للعميل، الـ Backend يحوّله داخليًا إلى
//   MARKETING_ANALYTICS. لذلك Report.type دائمًا من نوع ReportType (المخزّن).
// - List API لا يرجع content ولا metadata؛ Detail API هو مصدرهما.
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { Pagination } from "./types";

/** الأنواع المخزّنة فعليًا في Backend (Prisma ReportType) */
export type ReportType =
  | "PERIODIC"
  | "INCIDENT"
  | "ON_DEMAND"
  | "MARKETING_ANALYTICS";

/**
 * الأنواع المقبولة في POST /reports أو GET /reports?type=
 * STATISTICS و MARKETING_ANALYTICS يمثّلان نفس نوع التقرير الإحصائي.
 */
export type ReportTypeInput =
  | "PERIODIC"
  | "INCIDENT"
  | "ON_DEMAND"
  | "STATISTICS"
  | "MARKETING_ANALYTICS";

export type ReportStatus = "PENDING" | "GENERATING" | "READY" | "FAILED";
export type ReportSource = "MANUAL" | "WEEKLY_AUTOMATIC";
export type ReportLanguage = "ar" | "en";

export interface ReportUsageMetadata {
  available?: boolean;
  source?: string;
  promptTokens?: number | null;
  candidatesTokens?: number | null;
  totalTokens?: number | null;
  cachedContentTokens?: number | null;
  cachedTokensUsed?: number | null;
  thoughtsTokens?: number | null;
  toolUsePromptTokens?: number | null;
}

export interface ReportMetadata {
  schemaVersion?: string;
  generatedBy?: string;
  source?: string;
  reportType?: string;
  semanticType?: string;
  templateId?: string;
  templateVersion?: string;
  promptVersion?: string | null;
  knowledgeBaseVersion?: string | null;
  contextSchemaVersion?: string;
  contextEstimatedTokens?: number | null;
  contextMaxTokens?: number | null;
  contextWithinBudget?: boolean;
  behaviorState?: string;
  includesBehaviorData?: boolean;
  language?: string;
  durationMs?: number | null;
  cacheMode?: string | null;
  finishReason?: string | null;
  sufficiency?: {
    sufficient?: boolean;
    reason?: string | null;
    totalEvents?: number;
    eligibleBehaviorVisits?: number | null;
    minimumEventsRequired?: number;
  };
  usage?: ReportUsageMetadata;
  grounding?: {
    checked?: boolean;
    checkedNumbers?: number;
    violations?: number;
  };
  dataQuality?: {
    partial?: boolean;
    truncatedSections?: string[];
  };
  billing?: {
    classification?: string;
    period?: string;
    customerBillable?: boolean;
    customerChargeUsd?: number | string | null;
  };
  weekly?: {
    periodKey?: string;
    attempt?: number;
  };
  error?: {
    code?: string;
    retryable?: boolean;
    stage?: string;
  };
  errorDetails?: unknown;
  [key: string]: unknown;
}

export interface Report {
  id: string;
  title: string;
  type: ReportType;
  status: ReportStatus;
  source?: ReportSource;
  reportingPeriodKey?: string | null;
  periodStart: string;
  periodEnd: string;
  /** مش بيجي في القائمة، بيجي من GET /reports/:id بس */
  content?: string | null;
  summary: string | null;
  errorMessage: string | null;
  eventCount: number;
  blockedCount: number;
  tokensUsed: number | null;
  modelUsed: string | null;
  /** من Detail API فقط */
  language?: ReportLanguage | string | null;
  promptVersion?: string | null;
  knowledgeBaseVersion?: string | null;
  includesBehaviorData?: boolean;
  metadata?: ReportMetadata | null;
  serverId: string | null;
  securityEventId: string | null;
  organizationId: string;
  createdAt: string;
  updatedAt: string;
}

/** رد POST /reports (مختصر) */
export interface CreatedReport {
  id: string;
  title: string;
  type: ReportType;
  status: ReportStatus;
  source?: ReportSource;
  periodStart: string;
  periodEnd: string;
  serverId: string | null;
  createdAt: string;
}

/** Payload حدث السوكيت report:status (ReportRealtimePayload في الباك) */
export interface ReportSocketPayload {
  id: string;
  organizationId: string;
  title: string;
  type: ReportType;
  status: ReportStatus;
  serverId: string | null;
  errorMessage: string | null;
  action: "created" | "status_changed" | "deleted";
  updatedAt: string;
}

export interface ReportsQuery {
  page?: number;
  limit?: number;
  status?: ReportStatus;
  type?: ReportTypeInput;
  serverId?: string;
  startDate?: string;
  endDate?: string;
  sortBy?: "createdAt" | "updatedAt" | "periodStart" | "status" | "type";
  sortOrder?: "asc" | "desc";
}

export interface CreateReportInput {
  type: ReportTypeInput;
  periodStart: string;
  periodEnd: string;
  serverId?: string | null;
  securityEventId?: string | null;
  title?: string;
  language?: ReportLanguage;
  includeBehavior?: boolean;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface ChatInput {
  message: string;
  messages: ChatMessage[];
  includeContext: boolean;
  serverId?: string | null;
  reportId?: string | null;
}

export async function listReports(query: ReportsQuery = {}): Promise<{
  data: Report[];
  pagination: Pagination;
  summary: Partial<Record<ReportStatus, number>>;
}> {
  const { data } = await api.get<{
    data: Report[];
    pagination: Pagination;
    summary: Partial<Record<ReportStatus, number>>;
  }>("/reports", { params: cleanParams(query) });
  return {
    data: data.data,
    pagination: data.pagination,
    summary: data.summary ?? {},
  };
}

export async function getReport(id: string): Promise<Report> {
  const { data } = await api.get<{ data: Report }>(
    `/reports/${encodeURIComponent(id)}`,
  );
  return data.data;
}

export async function createReport(
  input: CreateReportInput,
): Promise<{ message: string; report: CreatedReport }> {
  // الـ Backend يستخدم schema.strict()؛ نبعت الحقول المدعومة فقط
  const payload: CreateReportInput = {
    type: input.type,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    ...(input.serverId ? { serverId: input.serverId } : {}),
    ...(input.securityEventId ? { securityEventId: input.securityEventId } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.language ? { language: input.language } : {}),
    ...(typeof input.includeBehavior === "boolean"
      ? { includeBehavior: input.includeBehavior }
      : {}),
  };
  const { data } = await api.post<{ message: string; data: CreatedReport }>(
    "/reports",
    payload,
  );
  return { message: data.message, report: data.data };
}

export async function deleteReport(id: string): Promise<{ message: string }> {
  const { data } = await api.delete<{ message: string }>(
    `/reports/${encodeURIComponent(id)}`,
  );
  return { message: data.message };
}

export async function chatWithReports(
  input: ChatInput,
): Promise<{ reply: string; model: string; tokensUsed: number | null }> {
  const payload = {
    message: input.message,
    messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
    includeContext: input.includeContext,
    ...(input.serverId ? { serverId: input.serverId } : {}),
    ...(input.reportId ? { reportId: input.reportId } : {}),
  };
  const { data } = await api.post<{
    data: { reply: string; model: string; tokensUsed: number | null };
  }>("/reports/chat", payload);
  return data.data;
}
