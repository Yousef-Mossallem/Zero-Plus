// ======================================================
// FALVEX GATEWAY — Decision Latency Benchmark Module
// ------------------------------------------------------
// Lightweight, monotonic (performance.now()) instrumentation
// from HTTP request ingress to final security decision.
//
// Strictly excludes origin forwarding, response streaming,
// and client download time.
//
// Disabled by default. Enable with GATEWAY_BENCHMARK_MODE=true.
// ======================================================

import type { IncomingMessage } from "node:http";
import { performance } from "node:perf_hooks";

/** Earliest Node.js HTTP ingress timestamp (process.hrtime.bigint()), scoped per IncomingMessage. */
const rawIngressNsMap = new WeakMap<IncomingMessage, bigint>();

export function recordRawIngress(req: IncomingMessage): void {
  if (!isBenchmarkModeEnabled()) return;
  if (!rawIngressNsMap.has(req)) {
    rawIngressNsMap.set(req, process.hrtime.bigint());
  }
}

export type BenchmarkAiStatus =
  | "not_invoked"
  | "ok"
  | "timeout"
  | "failed"
  | "shed"
  | "skipped";

export interface BenchmarkStages {
  identityMs: number | null;
  fingerprintMs: number | null;
  reputationMs: number | null;
  rateLimitMs: number | null;
  riskCollectionMs: number | null;
  policyMs: number | null;
  aiMs: number | null;
  challengeMs: number | null;
  decisionMs: number | null;
  behaviorMs: number | null;
  resolveMs: number | null;
  banMs: number | null;
}

export interface BenchmarkRecord {
  type: "GATEWAY_DECISION_BENCHMARK";
  ts: string;
  scenario: string;
  correlationId: string;
  method: string;
  path: string;
  lane: "full" | "light";
  decision: string;
  aiInvoked: boolean;
  aiStatus: BenchmarkAiStatus;
  aiSkippedReason: string | null;
  behaviorEnabled: boolean;
  behaviorOutcome: string | null;
  challengeIssued: boolean;
  gatewayTotalMs: number;
  ingressBoundary?: "http_prepend_listener" | "fastify_on_request";
  stages: BenchmarkStages;
  errorCode: string | null;
}

export interface RequestBenchmarkTracker {
  ingressNs: bigint;
  ingressBoundary: "http_prepend_listener" | "fastify_on_request";
  scenario: string;
  correlationId: string;
  method: string;
  path: string;
  emitted: boolean;
  stages: BenchmarkStages;
  aiInvoked: boolean;
  aiStatus: BenchmarkAiStatus;
  aiSkippedReason: string | null;
  behaviorEnabled: boolean;
  behaviorOutcome: string | null;
  challengeIssued: boolean;
  errorCode: string | null;
}

const MAX_BUFFERED_RECORDS = 10_000;

export function isBenchmarkModeEnabled(): boolean {
  const raw = process.env.GATEWAY_BENCHMARK_MODE;
  if (!raw) return false;
  return ["true", "1", "yes", "on"].includes(raw.trim().toLowerCase());
}

const ringBuffer: BenchmarkRecord[] = [];

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

function sanitizeScenario(raw: unknown): string {
  if (typeof raw !== "string") return "unclassified";
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "unclassified";
}

function sanitizeCorrelationId(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:-]/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 96) : fallback;
}

export function createBenchmarkTracker(params: {
  requestId: string;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  rawReq?: IncomingMessage;
}): RequestBenchmarkTracker | null {
  if (!isBenchmarkModeEnabled()) return null;

  const scenarioHeader = params.headers["x-falvex-test-scenario"];
  const corrHeader = params.headers["x-falvex-correlation-id"];
  const rawIngress = params.rawReq ? rawIngressNsMap.get(params.rawReq) : undefined;

  return {
    ingressNs: rawIngress ?? process.hrtime.bigint(),
    ingressBoundary: rawIngress !== undefined ? "http_prepend_listener" : "fastify_on_request",
    scenario: sanitizeScenario(
      Array.isArray(scenarioHeader) ? scenarioHeader[0] : scenarioHeader,
    ),
    correlationId: sanitizeCorrelationId(
      Array.isArray(corrHeader) ? corrHeader[0] : corrHeader,
      params.requestId,
    ),
    method: params.method,
    path: params.path,
    emitted: false,
    stages: {
      identityMs: null,
      fingerprintMs: null,
      reputationMs: null,
      rateLimitMs: null,
      riskCollectionMs: null,
      policyMs: null,
      aiMs: null,
      challengeMs: null,
      decisionMs: null,
      behaviorMs: null,
      resolveMs: null,
      banMs: null,
    },
    aiInvoked: false,
    aiStatus: "not_invoked",
    aiSkippedReason: null,
    behaviorEnabled: false,
    behaviorOutcome: null,
    challengeIssued: false,
    errorCode: null,
  };
}

export function markBenchmarkStage(
  tracker: RequestBenchmarkTracker | null | undefined,
  stage: keyof BenchmarkStages,
  startMs: number,
): void {
  if (!tracker || tracker.emitted) return;
  tracker.stages[stage] = roundMs(performance.now() - startMs);
}

export function benchmarkNow(): number {
  return performance.now();
}

export function emitBenchmarkDecision(
  tracker: RequestBenchmarkTracker | null | undefined,
  params: {
    decision: string;
    lane: "full" | "light";
    behaviorEnabled?: boolean;
    behaviorOutcome?: string | null;
    challengeIssued?: boolean;
    errorCode?: string | null;
  },
): BenchmarkRecord | null {
  if (!tracker || tracker.emitted) return null;
  tracker.emitted = true;

  const totalMs = roundMs(Number(process.hrtime.bigint() - tracker.ingressNs) / 1_000_000);
  if (params.behaviorEnabled !== undefined) {
    tracker.behaviorEnabled = params.behaviorEnabled;
  }
  if (params.behaviorOutcome !== undefined) {
    tracker.behaviorOutcome = params.behaviorOutcome;
  }
  if (params.challengeIssued !== undefined) {
    tracker.challengeIssued = params.challengeIssued;
  }
  if (params.errorCode !== undefined) {
    tracker.errorCode = params.errorCode;
  }

  const record: BenchmarkRecord = {
    type: "GATEWAY_DECISION_BENCHMARK",
    ts: new Date().toISOString(),
    scenario: tracker.scenario,
    correlationId: tracker.correlationId,
    method: tracker.method,
    path: tracker.path,
    lane: params.lane,
    decision: params.decision,
    aiInvoked: tracker.aiInvoked,
    aiStatus: tracker.aiStatus,
    aiSkippedReason: tracker.aiSkippedReason,
    behaviorEnabled: tracker.behaviorEnabled,
    behaviorOutcome: tracker.behaviorOutcome,
    challengeIssued: tracker.challengeIssued,
    gatewayTotalMs: totalMs,
    ingressBoundary: tracker.ingressBoundary,
    stages: { ...tracker.stages },
    errorCode: tracker.errorCode,
  };

  if (ringBuffer.length >= MAX_BUFFERED_RECORDS) {
    ringBuffer.shift();
  }
  ringBuffer.push(record);

  // Compact single-line structured JSON log for benchmark mode.
  // No sensitive headers, cookies, tokens, or request bodies are logged.
  process.stdout.write(JSON.stringify(record) + "\n");

  return record;
}

export function getBenchmarkRecords(options?: {
  scenario?: string;
  limit?: number;
}): BenchmarkRecord[] {
  let records = options?.scenario
    ? ringBuffer.filter((r) => r.scenario === options.scenario)
    : ringBuffer.slice();

  if (options?.limit && options.limit > 0 && records.length > options.limit) {
    records = records.slice(records.length - options.limit);
  }
  return records;
}

export function clearBenchmarkRecords(): number {
  const count = ringBuffer.length;
  ringBuffer.length = 0;
  return count;
}
