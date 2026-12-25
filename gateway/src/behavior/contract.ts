// gateway/src/behavior/contract.ts
// ==================================================================
// FALVEX - Behavior Tracking Shared Protocol Contract
// ------------------------------------------------------------------
// Single source of truth for browser-to-Gateway Behavior protocol
// constants, limits, event identifiers, and payload shapes.
//
// Architectural boundaries:
//   - Pure protocol definitions & TypeScript types only.
//   - Zero runtime dependencies on Fastify, Prisma, Redis, config.ts,
//     or backend.client.ts so it can be imported safely anywhere.
//   - Browser-facing payloads defined here are untrusted inputs that
//     must be decoded & sanitized before Gateway -> Backend aggregation.
//   - Distinct from Backend's aggregated behaviorIngestBatchSchema.
// ==================================================================

// ======================================================
// 1. Transport & Protocol Identifiers
// ======================================================

/** Default tracking cookie name (matches config.ts tracking.cookieName default). */
export const BEHAVIOR_COOKIE_NAME = "__falvex_tid" as const;

/** Default tracking header name (matches config.ts tracking.headerName default). */
export const BEHAVIOR_HEADER_NAME = "x-falvex-tracking-id" as const;

/** Wire protocol version for browser-to-Gateway telemetry batches. */
export const BEHAVIOR_PROTOCOL_VERSION = 1 as const;

export type BehaviorProtocolVersion = typeof BEHAVIOR_PROTOCOL_VERSION;

// ======================================================
// 2. Bounded Payload & Field Limits
// ======================================================

/** Maximum raw browser-to-Gateway batch payload size (64 KiB). */
export const BEHAVIOR_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Maximum events allowed in a single browser-to-Gateway batch (matches config.ts). */
export const BEHAVIOR_MAX_EVENTS_PER_BATCH = 100;

/** Maximum length of a sanitized path (aligned with Backend behavior.schema.ts). */
export const BEHAVIOR_MAX_PATH_LENGTH = 512;

/** Maximum length of an element label (aligned with Backend behavior.schema.ts). */
export const BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH = 200;

/** Maximum length of a trackingId (aligned with Backend behavior.schema.ts). */
export const BEHAVIOR_MAX_TRACKING_ID_LENGTH = 64;

/** Maximum length of a client session identifier. */
export const BEHAVIOR_MAX_SESSION_ID_LENGTH = 128;

/** Maximum single-event dwell time in milliseconds (24h, aligned with Backend). */
export const BEHAVIOR_MAX_DWELL_MS = 86_400_000;

/** Maximum scroll depth percentage (0..100, aligned with Backend). */
export const BEHAVIOR_MAX_SCROLL_DEPTH = 100;

/** Minimum valid batch sequence number (positive integer). */
export const BEHAVIOR_MIN_SEQ = 1;

/** Maximum valid batch sequence number. */
export const BEHAVIOR_MAX_SEQ = Number.MAX_SAFE_INTEGER;

/** Maximum allowed age of events in milliseconds (5 minutes). */
export const BEHAVIOR_MAX_EVENT_AGE_MS = 5 * 60 * 1000;

/** Maximum allowed future clock skew in milliseconds (1 minute). */
export const BEHAVIOR_MAX_FUTURE_SKEW_MS = 60 * 1000;

/** Maximum distinct pages allowed in a single batch. */
export const BEHAVIOR_MAX_DISTINCT_PAGES = 50;

/** Maximum path segment count before overflow replacement. */
export const BEHAVIOR_MAX_PATH_SEGMENTS = 20;

// ======================================================
// 3. Event Identifiers & Input Modalities
// ======================================================

export const BEHAVIOR_EVENT_TYPES = [
  "page_view",
  "transition",
  "click",
  "scroll",
  "session_heartbeat",
] as const;

export type BehaviorEventType = (typeof BEHAVIOR_EVENT_TYPES)[number];

export const BEHAVIOR_EVENT_TYPE_SET: ReadonlySet<string> = new Set(
  BEHAVIOR_EVENT_TYPES,
);

export const BEHAVIOR_MODALITIES = [
  "unknown",
  "mouse",
  "touch",
  "keyboard",
] as const;

export type BehaviorModality = (typeof BEHAVIOR_MODALITIES)[number];

export const BEHAVIOR_MODALITY_SET: ReadonlySet<string> = new Set(
  BEHAVIOR_MODALITIES,
);

export function isValidBehaviorSeq(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= BEHAVIOR_MIN_SEQ &&
    value <= BEHAVIOR_MAX_SEQ
  );
}

export function isValidBehaviorModality(
  value: unknown,
): value is BehaviorModality {
  return typeof value === "string" && BEHAVIOR_MODALITY_SET.has(value);
}

// ======================================================
// 4. Shared Field Names
// ======================================================

export const BEHAVIOR_PAYLOAD_FIELDS = Object.freeze({
  // Batch envelope / protocol metadata
  version: "version",
  trackingId: "trackingId",
  sessionId: "sessionId",
  seq: "seq",
  modality: "modality",
  sentAt: "sentAt",
  events: "events",

  // Event envelope
  type: "type",
  timestamp: "timestamp",
  data: "data",

  // Event-specific data fields
  path: "path",
  referrerPath: "referrerPath",
  elementLabel: "elementLabel",
  dwellMs: "dwellMs",
  scrollDepth: "scrollDepth",
  rageClick: "rageClick",
  isEntry: "isEntry",
  isExit: "isExit",
  longPause: "longPause",
} as const);

// ======================================================
// 5. Browser-to-Gateway Payload Types (Untrusted Input)
// ======================================================

export interface BehaviorClientEventData {
  readonly path: string;
  readonly referrerPath?: string;
  readonly elementLabel?: string;
  readonly dwellMs?: number;
  readonly scrollDepth?: number;
  readonly rageClick?: boolean;
  readonly isEntry?: boolean;
  readonly isExit?: boolean;
  readonly longPause?: boolean;
}

export interface BehaviorClientEvent {
  readonly type: BehaviorEventType;
  readonly timestamp: string;
  readonly data: BehaviorClientEventData;
}

export interface BehaviorClientBatchPayload {
  readonly version: BehaviorProtocolVersion;
  readonly trackingId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly modality: BehaviorModality;
  readonly sentAt: string;
  readonly events: readonly BehaviorClientEvent[];
}
