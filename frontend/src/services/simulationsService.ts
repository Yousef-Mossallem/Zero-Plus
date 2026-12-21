// frontend/src/services/simulationsService.ts
// ==================================================================
// Zero Plus - Simulations Service (Simulation Lab)
// مطابق لـ backend/src/modules/simulations:
//   POST /simulations              → 201 { success, data: Run }
//   POST /simulations/:id/stop     → 200 { success, data: Run }
//   GET  /simulations/:id          → 200 { success, data: Run }
//   GET  /simulations              → 200 { success, data: { items, pagination } }
//   GET  /simulations/:id/events   → 200 { success, data: { events, pagination } }
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";
import type { SecurityEvent } from "./eventsService";

// ------------------------------------------------------------------
// Types & Enums (100% مطابقة للباك إند)
// ------------------------------------------------------------------

export type SimulationPattern =
  | "REALISTIC_MIX"
  | "LEGIT_ONLY"
  | "LOGIN_FOCUS"
  | "RATE_STRESS"
  | "BOT_WAVE"
  | "BAN_RECOVERY"
  | "FULL_PIPELINE"
  | "CUSTOM"
  | "NORMAL"
  | "SUSPICIOUS_BURST"
  | "REPEATED_REQUESTS"
  | "UNUSUAL_BEHAVIOR"
  | "KNOWN_TEST_SOURCE";

export type RunStatus =
  "PENDING" | "RUNNING" | "STOPPED" | "COMPLETED" | "FAILED";
export type Intensity = "LOW" | "MEDIUM" | "HIGH";
export type AiMode = "auto" | "fixed" | "off";
export type DecisionFilter =
  "ALLOW" | "MONITOR" | "RATE_LIMIT" | "CHALLENGE" | "BLOCK";

export type PersonaKey =
  | "legit_ok"
  | "legit_sensitive"
  | "rate_soft"
  | "rate_hard"
  | "bot_ua"
  | "fail_js"
  | "pass_js"
  | "bad_ip";

export type PersonaWeights = Record<PersonaKey, number>;

export type BehaviorPersonaId =
  | "realistic_human"
  | "touch_human"
  | "linear_bot"
  | "replay_bot"
  | "unscripted_bot"
  | "temporal_contradiction_bot";

export interface RunTotals {
  sent: number;
  allowed: number;
  challenged: number;
  rateLimited: number;
  blocked: number;
  failed: number;
}

export interface SimulationStartedBy {
  id: string;
  fullName: string;
  email: string;
}

export interface SimulationRun {
  id: string;
  status: RunStatus;
  pattern: SimulationPattern | string;
  intensity: Intensity | string | null;
  serverId: string;
  serverDomain: string | null;
  serverStatus: string | null;
  serverMode: string | null;
  organizationId: string | null;
  durationSec: number | null;
  targetRps: number | null;
  maxRps: number | null;
  totals: Partial<RunTotals>;
  avgLatencyMs: number | null;
  options: Record<string, unknown>;
  errorMessage: string | null;
  startedByUserId: string | null;
  startedBy: SimulationStartedBy | null;
  tokenExpiresAt: string | null;
  startedAt: string;
  stoppedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface StartSimulationOptions {
  personaWeights?: Partial<PersonaWeights>;
  ipPoolLegit?: number;
  ipPoolAttack?: number;
  enableJaHeaders?: boolean;
  aiMode?: AiMode;
  aiFixedScore?: number;
  paths?: string[];
  seed?: number;
  behaviorPersonas?: BehaviorPersonaId[];
}

export interface StartSimulationInput {
  serverId: string;
  pattern?: SimulationPattern;
  durationSec?: number;
  targetRps?: number;
  maxRps?: number;
  intensity?: Intensity;
  options?: StartSimulationOptions;
}

export interface SimulationsPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface SimulationsListResult {
  items: SimulationRun[];
  pagination: SimulationsPagination;
}

export interface RunEventsResult {
  events: SecurityEvent[];
  pagination: SimulationsPagination;
}

export const TERMINAL_STATUSES: RunStatus[] = [
  "STOPPED",
  "COMPLETED",
  "FAILED",
];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

// ------------------------------------------------------------------
// Normalizers
// ------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function numOrNull(v: unknown): number | null {
  return numOrUndef(v) ?? null;
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function normalizeStatus(v: unknown): RunStatus {
  const s = typeof v === "string" ? v.toUpperCase() : "";
  if (
    s === "PENDING" ||
    s === "RUNNING" ||
    s === "STOPPED" ||
    s === "COMPLETED" ||
    s === "FAILED"
  ) {
    return s;
  }
  return "FAILED";
}

function normalizeTotals(v: unknown): Partial<RunTotals> {
  if (!isObject(v)) return {};
  const out: Partial<RunTotals> = {};
  const keys: Array<keyof RunTotals> = [
    "sent",
    "allowed",
    "challenged",
    "rateLimited",
    "blocked",
    "failed",
  ];
  for (const key of keys) {
    const n = numOrUndef(v[key]);
    if (n !== undefined) out[key] = n;
  }
  return out;
}

function normalizeStartedBy(v: unknown): SimulationStartedBy | null {
  if (!isObject(v)) return null;
  const id = strOrNull(v["id"]);
  if (!id) return null;
  return {
    id,
    fullName: String(v["fullName"] ?? ""),
    email: String(v["email"] ?? ""),
  };
}

function normalizePagination(
  pg: Json,
  fallbackPage: number,
  fallbackLimit: number,
  fallbackCount: number,
): SimulationsPagination {
  const page = numOrUndef(pg["page"]) ?? fallbackPage;
  const limit = numOrUndef(pg["limit"]) ?? fallbackLimit;
  const total = numOrUndef(pg["total"]) ?? fallbackCount;
  const totalPages =
    numOrUndef(pg["totalPages"]) ??
    Math.max(1, Math.ceil(total / Math.max(1, limit)));
  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage:
      typeof pg["hasNextPage"] === "boolean"
        ? pg["hasNextPage"]
        : page < totalPages,
    hasPreviousPage:
      typeof pg["hasPreviousPage"] === "boolean"
        ? pg["hasPreviousPage"]
        : page > 1,
  };
}

export function normalizeRun(raw: unknown): SimulationRun {
  const r: Json = isObject(raw) ? raw : {};
  return {
    id: String(r["id"] ?? ""),
    status: normalizeStatus(r["status"]),
    pattern: String(r["pattern"] ?? ""),
    intensity: strOrNull(r["intensity"]),
    serverId: String(r["serverId"] ?? ""),
    serverDomain: strOrNull(r["serverDomain"]),
    serverStatus: strOrNull(r["serverStatus"]),
    serverMode: strOrNull(r["serverMode"]),
    organizationId: strOrNull(r["organizationId"]),
    durationSec: numOrNull(r["durationSec"]),
    targetRps: numOrNull(r["targetRps"]),
    maxRps: numOrNull(r["maxRps"]),
    totals: normalizeTotals(r["totals"]),
    avgLatencyMs: numOrNull(r["avgLatencyMs"]),
    options: isObject(r["options"]) ? r["options"] : {},
    errorMessage: strOrNull(r["errorMessage"]),
    startedByUserId: strOrNull(r["startedByUserId"]),
    startedBy: normalizeStartedBy(r["startedBy"]),
    tokenExpiresAt: strOrNull(r["tokenExpiresAt"]),
    startedAt: String(r["startedAt"] ?? ""),
    stoppedAt: strOrNull(r["stoppedAt"]),
    createdAt: strOrNull(r["createdAt"]),
    updatedAt: strOrNull(r["updatedAt"]),
  };
}

/** دمج رد الـ Stop (حقول جزئية) فوق الـ Run الحالي */
export function mergeRun(prev: SimulationRun, partial: unknown): SimulationRun {
  const p: Json = isObject(partial) ? partial : {};
  return {
    ...prev,
    status:
      p["status"] !== undefined ? normalizeStatus(p["status"]) : prev.status,
    stoppedAt:
      p["stoppedAt"] !== undefined ? strOrNull(p["stoppedAt"]) : prev.stoppedAt,
    totals:
      p["totals"] !== undefined
        ? { ...prev.totals, ...normalizeTotals(p["totals"]) }
        : prev.totals,
    avgLatencyMs:
      p["avgLatencyMs"] !== undefined
        ? numOrNull(p["avgLatencyMs"])
        : prev.avgLatencyMs,
    errorMessage:
      p["errorMessage"] !== undefined
        ? strOrNull(p["errorMessage"])
        : prev.errorMessage,
  };
}

// ------------------------------------------------------------------
// API Calls (الـ 5 Endpoints فقط)
// ------------------------------------------------------------------

export async function startSimulation(
  input: StartSimulationInput,
): Promise<SimulationRun> {
  const { data } = await api.post<{ success: boolean; data: unknown }>(
    "/simulations",
    input,
  );
  return normalizeRun(data.data);
}

export async function stopSimulation(id: string): Promise<unknown> {
  const { data } = await api.post<{ success: boolean; data: unknown }>(
    `/simulations/${encodeURIComponent(id)}/stop`,
    {},
  );
  return data.data;
}

export async function getSimulation(id: string): Promise<SimulationRun> {
  const { data } = await api.get<{ success: boolean; data: unknown }>(
    `/simulations/${encodeURIComponent(id)}`,
  );
  return normalizeRun(data.data);
}

export async function listSimulations(
  query: {
    page?: number;
    limit?: number;
    status?: RunStatus;
    serverId?: string;
    pattern?: SimulationPattern;
  } = {},
): Promise<SimulationsListResult> {
  const { data } = await api.get<{ success: boolean; data: unknown }>(
    "/simulations",
    {
      params: cleanParams(query),
    },
  );
  const d: Json = isObject(data.data) ? data.data : {};
  const rawItems = Array.isArray(d["items"]) ? d["items"] : [];
  const pg: Json = isObject(d["pagination"]) ? d["pagination"] : {};

  return {
    items: rawItems.map(normalizeRun),
    pagination: normalizePagination(
      pg,
      query.page ?? 1,
      query.limit ?? 20,
      rawItems.length,
    ),
  };
}

export async function getRunEvents(
  runId: string,
  query: { page?: number; limit?: number; decision?: DecisionFilter } = {},
): Promise<RunEventsResult> {
  const { data } = await api.get<{ success: boolean; data: unknown }>(
    `/simulations/${encodeURIComponent(runId)}/events`,
    { params: cleanParams(query) },
  );
  const d: Json = isObject(data.data) ? data.data : {};
  const rawEvents = Array.isArray(d["events"])
    ? (d["events"] as SecurityEvent[])
    : [];
  const pg: Json = isObject(d["pagination"]) ? d["pagination"] : {};

  return {
    events: rawEvents,
    pagination: normalizePagination(
      pg,
      query.page ?? 1,
      query.limit ?? 50,
      rawEvents.length,
    ),
  };
}
