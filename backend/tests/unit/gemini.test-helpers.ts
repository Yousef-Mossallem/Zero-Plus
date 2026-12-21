import assert from "node:assert/strict";

import {
  createGeminiClient,
  type GeminiClient,
  type GeminiClientOptions,
  type GeminiLogger,
} from "../../src/modules/reports/gemini.client.js";
import type {
  KnowledgeBundle,
  KnowledgeDocument,
  KnowledgeGroupSummary,
} from "../../src/modules/reports/knowledge.loader.js";
import type { CollectedReportData } from "../../src/modules/reports/reports.schema.js";

export const TEST_API_KEY = "test-key-do-not-log-1234567890";
export const TEST_MODEL = "gemini-2.5-flash";

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

export type FetchHandler = (
  call: FetchCall,
  index: number,
) => Response | Promise<Response>;

export function createFetchMock(handler: FetchHandler): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: unknown, init: RequestInit = {}) => {
    const rawHeaders = (init.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k.toLowerCase()] = String(v);
    }
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : null,
      signal: init.signal ?? null,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain" },
  });
}

export function sseResponse(
  chunks: Array<string | Record<string, unknown>>,
  options: {
    status?: number;
    headers?: Record<string, string>;
    includeDone?: boolean;
    splitEach?: boolean;
  } = {},
): Response {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  for (const chunk of chunks) {
    const data = typeof chunk === "string" ? chunk : JSON.stringify(chunk);
    parts.push(`data: ${data}\n\n`);
  }
  if (options.includeDone) parts.push("data: [DONE]\n\n");

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) {
        if (options.splitEach) {
          // Deliver each SSE event split across two reads.
          const mid = Math.floor(part.length / 2);
          controller.enqueue(encoder.encode(part.slice(0, mid)));
          controller.enqueue(encoder.encode(part.slice(mid)));
        } else {
          controller.enqueue(encoder.encode(part));
        }
      }
      controller.close();
    },
  });

  return new Response(body, {
    status: options.status ?? 200,
    headers: {
      "content-type": "text/event-stream",
      ...(options.headers ?? {}),
    },
  });
}

/** A stream that never ends; rejects when the provided signal aborts. */
export function hangingSseResponse(signal?: AbortSignal | null): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            try {
              controller.error(
                new DOMException("The operation was aborted", "AbortError"),
              );
            } catch {
              // ignore
            }
          },
          { once: true },
        );
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

export function sseChunk(
  text: string,
  options: {
    finishReason?: string;
    usageMetadata?: Record<string, number>;
    grounding?: boolean;
  } = {},
): Record<string, unknown> {
  const candidate: Record<string, unknown> = {
    content: { role: "model", parts: [{ text }] },
  };
  if (options.finishReason) candidate.finishReason = options.finishReason;
  if (options.grounding) {
    candidate.groundingMetadata = {
      groundingChunks: [{ retrievedContext: { text: "source" } }],
    };
  }
  const chunk: Record<string, unknown> = { candidates: [candidate] };
  if (options.usageMetadata) chunk.usageMetadata = options.usageMetadata;
  return chunk;
}

function makeDoc(
  id: string,
  file: string,
  classification: KnowledgeDocument["classification"],
  content: string,
): KnowledgeDocument {
  return {
    id,
    file,
    classification,
    group: classification === "file-search" ? "fileSearch" : "core",
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    chars: content.length,
    estimatedTokens: Math.ceil(content.length / 3),
    sha256: "0".repeat(64),
  };
}

function summarize(docs: KnowledgeDocument[]): KnowledgeGroupSummary {
  const content = docs.map((d) => d.content).join("\n\n---\n\n");
  return {
    documents: docs,
    content,
    chars: content.length,
    estimatedTokens: Math.ceil(content.length / 3),
  };
}

export interface TestBundleOptions {
  rules?: string;
  product?: string;
  fileSearchDocs?: Array<{ id: string; file: string; content: string }>;
  version?: string;
}

export function makeTestBundle(options: TestBundleOptions = {}): KnowledgeBundle {
  const rules = makeDoc(
    "rules",
    "rules.md",
    "core-rules",
    options.rules ?? "# Rules\nAlways be accurate and never fabricate data.\n",
  );
  const product = makeDoc(
    "product",
    "product.md",
    "core-knowledge",
    options.product ?? "# Product\nZero Plus protects websites from bots and attacks.\n",
  );
  const fileSearchDocs = (
    options.fileSearchDocs ?? [
      { id: "pages", file: "pages.md", content: "# Pages\nDashboard guide.\n" },
      { id: "reports", file: "reports.md", content: "# Reports\nReport guide.\n" },
    ]
  ).map((d) => makeDoc(d.id, d.file, "file-search", d.content));

  const core = summarize([rules, product]);
  const fileSearch = summarize(fileSearchDocs);
  const combined = [...core.documents, ...fileSearch.documents]
    .map((d) => d.content)
    .join("\n\n---\n\n");

  return {
    version: options.version ?? "sha256:" + "a".repeat(64),
    core,
    fileSearch,
    totalBytes: [...core.documents, ...fileSearch.documents].reduce(
      (s, d) => s + d.bytes,
      0,
    ),
    totalChars: combined.length,
    totalEstimatedTokens: Math.ceil(combined.length / 3),
    tokenEstimate: {
      method: "conservative_chars_div_3",
      note: "test",
    },
    thresholds: {
      coreMaxTokens: 60_000,
      totalMaxTokens: 500_000,
      cacheMinTokens: 4_096,
    },
    warnings: [],
  };
}

export function makeReportData(
  overrides: Partial<CollectedReportData> = {},
): CollectedReportData {
  return {
    periodStart: "2026-12-01T00:00:00.000Z",
    periodEnd: "2026-12-07T23:59:59.000Z",
    organizationName: "Test Org",
    servers: [
      {
        domain: "example.com",
        status: "ONLINE",
        mode: "ORIGIN",
        dnsVerified: true,
        originReachable: true,
        gatewayReachable: true,
        maxRequestsPerSecond: 100,
        safeRequestsPerSecond: 80,
        probeRecommendation: null,
      },
    ],
    events: [
      {
        decision: "BLOCK",
        riskScore: 90,
        path: "/login",
        method: "POST",
        countryCode: "US",
        ipType: "DATACENTER",
        decidedAtStage: "RISK",
        surgeDetected: false,
        pathSensitive: true,
        isChallenged: false,
        challengeType: null,
        challengePassed: null,
        reasonSummary: "high risk",
        serverName: "example.com",
        ipAddress: "203.0.113.x",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
    ],
    reputations: [],
    challenges: [],
    simulations: [],
    stats: {
      totalEventsSampled: 1,
      blockedCount: 1,
      challengedCount: 0,
      rateLimitedSampled: 0,
      allowSurgeCount: 0,
      highRiskReputations: 0,
      failedChallenges: 0,
    },
    ...overrides,
  };
}

export interface CapturedLog {
  level: "info" | "warn" | "error";
  obj: Record<string, unknown>;
  msg?: string;
}

export function createCaptureLogger(): {
  logger: GeminiLogger;
  logs: CapturedLog[];
} {
  const logs: CapturedLog[] = [];
  const logger: GeminiLogger = {
    info(obj, msg) {
      logs.push({ level: "info", obj, msg });
    },
    warn(obj, msg) {
      logs.push({ level: "warn", obj, msg });
    },
    error(obj, msg) {
      logs.push({ level: "error", obj, msg });
    },
  };
  return { logger, logs };
}

export interface TestClientOptions {
  env?: Record<string, string>;
  handler?: FetchHandler;
  bundle?: KnowledgeBundle;
  logger?: GeminiLogger;
  clientOptions?: Partial<GeminiClientOptions>;
}

export function createTestClient(options: TestClientOptions = {}): {
  client: GeminiClient;
  calls: FetchCall[];
  logs: CapturedLog[];
  sleeps: number[];
  bundle: KnowledgeBundle;
  setNow: (value: number) => void;
} {
  const bundle = options.bundle ?? makeTestBundle();
  const { fetch, calls } = createFetchMock(
    options.handler ??
      (() => {
        throw new Error("Unexpected fetch call in test");
      }),
  );
  const capture = createCaptureLogger();
  const sleeps: number[] = [];
  let nowValue = 1_700_000_000_000;

  const env: Record<string, string> = {
    GEMINI_API_KEY: TEST_API_KEY,
    GEMINI_MODEL: TEST_MODEL,
    GEMINI_EXPLICIT_CACHE_ENABLED: "false",
    GEMINI_FILE_SEARCH_ENABLED: "false",
    GEMINI_RETRY_BASE_MS: "10",
    GEMINI_RETRY_MAX_DELAY_MS: "100",
    GEMINI_RETRY_MAX_TOTAL_MS: "1000",
    ...(options.env ?? {}),
  };

  const client = createGeminiClient({
    env,
    fetch,
    logger: options.logger ?? capture.logger,
    now: () => nowValue,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowValue += ms;
    },
    random: () => 0.5,
    knowledgeLoader: async () => bundle,
    ...(options.clientOptions ?? {}),
  });

  return {
    client,
    calls,
    logs: capture.logs,
    sleeps,
    bundle,
    setNow: (value: number) => {
      nowValue = value;
    },
  };
}

export function parseJsonBody(call: FetchCall): Record<string, unknown> {
  assert.ok(call.body, "expected request body");
  return JSON.parse(call.body) as Record<string, unknown>;
}

export function chatSuccessResponse(
  text = "Hello from Gemini",
  usage: Record<string, number> = {
    promptTokenCount: 120,
    candidatesTokenCount: 30,
    totalTokenCount: 150,
  },
): Response {
  return jsonResponse({
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: usage,
  });
}

export function chatSseResponse(
  text = "Hello from Gemini",
  usage: Record<string, number> = {
    promptTokenCount: 120,
    candidatesTokenCount: 30,
    totalTokenCount: 150,
  },
): Response {
  return sseResponse([
    sseChunk(text, { finishReason: "STOP", usageMetadata: usage }),
  ]);
}

export function reportSuccessResponse(
  content = "# Security Report\nAll good.",
  summary = "All good during the period.",
  usage: Record<string, number> = {
    promptTokenCount: 500,
    candidatesTokenCount: 100,
    totalTokenCount: 600,
  },
): Response {
  return jsonResponse({
    candidates: [
      {
        content: {
          role: "model",
          parts: [{ text: JSON.stringify({ content, summary }) }],
        },
        finishReason: "STOP",
      },
    ],
    usageMetadata: usage,
  });
}
