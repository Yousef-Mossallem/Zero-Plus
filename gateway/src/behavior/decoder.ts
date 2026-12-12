// gateway/src/behavior/decoder.ts
// ==================================================================
// Zero Plus Gateway - Behavior Payload Decoder
// ------------------------------------------------------------------
// Decodes and validates untrusted browser-to-Gateway behavior batches
// from gzip+base64url encoded cookies or request bodies.
//
// Responsibilities:
//   - Extract encoded payload from cookies (not from x-zp-tracking-id header)
//   - Validate encoding, decompression bounds, protocol structure
//   - Reconstruct safe, validated BehaviorClientBatchPayload
//   - Never throw on malformed client input
//
// Does NOT perform:
//   - Privacy sanitization (see sanitizer.ts)
//   - Behavioral analysis or risk scoring
//   - Network calls, Redis, or database access
// ==================================================================

import { gunzipSync } from 'node:zlib';
import {
  BEHAVIOR_COOKIE_NAME,
  BEHAVIOR_EVENT_TYPE_SET,
  BEHAVIOR_MAX_DWELL_MS,
  BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH,
  BEHAVIOR_MAX_EVENT_AGE_MS,
  BEHAVIOR_MAX_EVENTS_PER_BATCH,
  BEHAVIOR_MAX_FUTURE_SKEW_MS,
  BEHAVIOR_MAX_PATH_LENGTH,
  BEHAVIOR_MAX_PAYLOAD_BYTES,
  BEHAVIOR_MAX_SCROLL_DEPTH,
  BEHAVIOR_MAX_SESSION_ID_LENGTH,
  BEHAVIOR_MAX_TRACKING_ID_LENGTH,
  BEHAVIOR_MAX_DISTINCT_PAGES,
  BEHAVIOR_PROTOCOL_VERSION,
  isValidBehaviorModality,
  isValidBehaviorSeq,
  type BehaviorClientBatchPayload,
  type BehaviorClientEvent,
  type BehaviorClientEventData,
  type BehaviorEventType,
  type BehaviorModality,
} from './contract.js';

// ======================================================
// 1. Rejection Reasons
// ======================================================

export const DECODER_REJECTION_REASONS = [
  'OVERSIZED_PAYLOAD',
  'INVALID_ENCODING',
  'DECOMPRESSION_FAILED',
  'INVALID_SHAPE',
  'UNSUPPORTED_VERSION',
  'INVALID_FIELD',
  'INVALID_TIMESTAMP',
] as const;

export type DecoderRejectionReason = (typeof DECODER_REJECTION_REASONS)[number];

// ======================================================
// 2. Result Types
// ======================================================

export type DecoderSource = 'cookie' | 'body';

export interface DecoderResultAbsent {
  readonly outcome: 'absent';
}

export interface DecoderResultRejected {
  readonly outcome: 'rejected';
  readonly reason: DecoderRejectionReason;
}

export interface DecoderResultValid {
  readonly outcome: 'valid';
  readonly batch: BehaviorClientBatchPayload;
  readonly source: DecoderSource;
  readonly hadDuplicateCookie: boolean;
}

export type DecoderResult =
  | DecoderResultAbsent
  | DecoderResultRejected
  | DecoderResultValid;

// ======================================================
// 3. Cookie Extraction
// ======================================================

export interface CookieExtractionResult {
  readonly found: boolean;
  readonly payload: string | null;
  readonly hadDuplicate: boolean;
}

/**
 * Extracts the behavior tracking cookie from a cookie header string.
 * Selects the LAST occurrence if duplicates exist.
 * Never throws.
 */
export function extractBehaviorCookie(
  cookieHeader: string | null | undefined,
): CookieExtractionResult {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return { found: false, payload: null, hadDuplicate: false };
  }

  try {
    const pairs = cookieHeader.split(';');
    const targetPrefix = `${BEHAVIOR_COOKIE_NAME}=`;
    let lastValue: string | null = null;
    let count = 0;

    for (const pair of pairs) {
      const trimmed = pair.trim();
      if (trimmed.startsWith(targetPrefix)) {
        lastValue = trimmed.slice(targetPrefix.length);
        count++;
      }
    }

    if (lastValue === null) {
      return { found: false, payload: null, hadDuplicate: false };
    }

    return {
      found: true,
      payload: lastValue,
      hadDuplicate: count > 1,
    };
  } catch {
    return { found: false, payload: null, hadDuplicate: false };
  }
}

// ======================================================
// 4. Decoding Options
// ======================================================

export interface DecodeOptions {
  /**
   * Current server time for timestamp validation.
   * Injected for deterministic testing.
   */
  readonly now?: number;
}

// ======================================================
// 5. Base64url Validation and Decoding
// ======================================================

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function isValidBase64url(encoded: string): boolean {
  if (!encoded || typeof encoded !== 'string') {
    return false;
  }
  // Base64url should not contain padding characters
  if (encoded.includes('=') || encoded.includes('+') || encoded.includes('/')) {
    return false;
  }
  return BASE64URL_PATTERN.test(encoded);
}

function decodeBase64url(encoded: string): Buffer | null {
  try {
    if (!isValidBase64url(encoded)) {
      return null;
    }
    // Convert base64url to standard base64
    let base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    // Add padding if needed
    const padding = base64.length % 4;
    if (padding > 0) {
      base64 += '='.repeat(4 - padding);
    }
    return Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
}

// ======================================================
// 6. Bounded Decompression
// ======================================================

function decompressGzip(compressed: Buffer): Buffer | null {
  try {
    // Node.js gunzipSync with maxOutputLength is available in Node 26+
    const decompressed = gunzipSync(compressed, {
      maxOutputLength: BEHAVIOR_MAX_PAYLOAD_BYTES,
    });
    return decompressed;
  } catch {
    return null;
  }
}

// ======================================================
// 7. Timestamp Validation
// ======================================================

function isValidTimestamp(
  timestamp: unknown,
  now: number,
): timestamp is string {
  if (typeof timestamp !== 'string') {
    return false;
  }

  try {
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return false;
    }

    // Check future skew
    if (parsed > now + BEHAVIOR_MAX_FUTURE_SKEW_MS) {
      return false;
    }

    // Check age
    if (parsed < now - BEHAVIOR_MAX_EVENT_AGE_MS) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

// ======================================================
// 8. Event Data Validation
// ======================================================

function isValidEventData(data: unknown): data is BehaviorClientEventData {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }

  const obj = data as Record<string, unknown>;

  // path is required
  if (typeof obj.path !== 'string' || obj.path.length > BEHAVIOR_MAX_PATH_LENGTH) {
    return false;
  }

  // referrerPath is optional
  if (
    obj.referrerPath !== undefined &&
    (typeof obj.referrerPath !== 'string' ||
      obj.referrerPath.length > BEHAVIOR_MAX_PATH_LENGTH)
  ) {
    return false;
  }

  // elementLabel is optional
  if (
    obj.elementLabel !== undefined &&
    (typeof obj.elementLabel !== 'string' ||
      obj.elementLabel.length > BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH)
  ) {
    return false;
  }

  // dwellMs is optional
  if (
    obj.dwellMs !== undefined &&
    (typeof obj.dwellMs !== 'number' ||
      !Number.isInteger(obj.dwellMs) ||
      obj.dwellMs < 0 ||
      obj.dwellMs > BEHAVIOR_MAX_DWELL_MS)
  ) {
    return false;
  }

  // scrollDepth is optional
  if (
    obj.scrollDepth !== undefined &&
    (typeof obj.scrollDepth !== 'number' ||
      !Number.isInteger(obj.scrollDepth) ||
      obj.scrollDepth < 0 ||
      obj.scrollDepth > BEHAVIOR_MAX_SCROLL_DEPTH)
  ) {
    return false;
  }

  // Boolean flags are optional
  if (obj.rageClick !== undefined && typeof obj.rageClick !== 'boolean') {
    return false;
  }
  if (obj.isEntry !== undefined && typeof obj.isEntry !== 'boolean') {
    return false;
  }
  if (obj.isExit !== undefined && typeof obj.isExit !== 'boolean') {
    return false;
  }
  if (obj.longPause !== undefined && typeof obj.longPause !== 'boolean') {
    return false;
  }

  return true;
}

function reconstructEventData(data: Record<string, unknown>): BehaviorClientEventData {
  return {
    path: data.path as string,
    ...(data.referrerPath !== undefined && { referrerPath: data.referrerPath as string }),
    ...(data.elementLabel !== undefined && { elementLabel: data.elementLabel as string }),
    ...(data.dwellMs !== undefined && { dwellMs: data.dwellMs as number }),
    ...(data.scrollDepth !== undefined && { scrollDepth: data.scrollDepth as number }),
    ...(data.rageClick !== undefined && { rageClick: data.rageClick as boolean }),
    ...(data.isEntry !== undefined && { isEntry: data.isEntry as boolean }),
    ...(data.isExit !== undefined && { isExit: data.isExit as boolean }),
    ...(data.longPause !== undefined && { longPause: data.longPause as boolean }),
  };
}

// ======================================================
// 9. Event Validation
// ======================================================

function isValidEvent(
  event: unknown,
  now: number,
): event is BehaviorClientEvent {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return false;
  }

  const obj = event as Record<string, unknown>;

  // type validation
  if (!BEHAVIOR_EVENT_TYPE_SET.has(obj.type as string)) {
    return false;
  }

  // timestamp validation
  if (!isValidTimestamp(obj.timestamp, now)) {
    return false;
  }

  // data validation
  if (!isValidEventData(obj.data)) {
    return false;
  }

  return true;
}

function reconstructEvent(event: Record<string, unknown>): BehaviorClientEvent {
  return {
    type: event.type as BehaviorEventType,
    timestamp: event.timestamp as string,
    data: reconstructEventData(event.data as Record<string, unknown>),
  };
}

// ======================================================
// 10. Payload Validation and Reconstruction
// ======================================================

function hasDangerousKeys(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  return keys.includes('__proto__') || keys.includes('constructor') || keys.includes('prototype');
}

function validateAndReconstructPayload(
  raw: unknown,
  now: number,
): BehaviorClientBatchPayload | DecoderRejectionReason {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'INVALID_SHAPE';
  }

  const obj = raw as Record<string, unknown>;

  // Check for dangerous keys
  if (hasDangerousKeys(obj)) {
    return 'INVALID_SHAPE';
  }

  // version
  if (obj.version !== BEHAVIOR_PROTOCOL_VERSION) {
    return 'UNSUPPORTED_VERSION';
  }

  // trackingId
  if (
    typeof obj.trackingId !== 'string' ||
    obj.trackingId.length === 0 ||
    obj.trackingId.length > BEHAVIOR_MAX_TRACKING_ID_LENGTH
  ) {
    return 'INVALID_FIELD';
  }

  // sessionId
  if (
    typeof obj.sessionId !== 'string' ||
    obj.sessionId.length === 0 ||
    obj.sessionId.length > BEHAVIOR_MAX_SESSION_ID_LENGTH
  ) {
    return 'INVALID_FIELD';
  }

  // seq
  if (!isValidBehaviorSeq(obj.seq)) {
    return 'INVALID_FIELD';
  }

  // modality
  if (!isValidBehaviorModality(obj.modality)) {
    return 'INVALID_FIELD';
  }

  // sentAt
  if (!isValidTimestamp(obj.sentAt, now)) {
    return 'INVALID_TIMESTAMP';
  }

  // events
  if (!Array.isArray(obj.events)) {
    return 'INVALID_FIELD';
  }

  if (obj.events.length > BEHAVIOR_MAX_EVENTS_PER_BATCH) {
    return 'INVALID_FIELD';
  }

  // Validate distinct page count
  const distinctPaths = new Set<string>();
  for (const event of obj.events) {
    if (event && typeof event === 'object' && !Array.isArray(event)) {
      const eventObj = event as Record<string, unknown>;
      if (eventObj.data && typeof eventObj.data === 'object' && !Array.isArray(eventObj.data)) {
        const dataObj = eventObj.data as Record<string, unknown>;
        if (typeof dataObj.path === 'string') {
          distinctPaths.add(dataObj.path);
          if (distinctPaths.size > BEHAVIOR_MAX_DISTINCT_PAGES) {
            return 'INVALID_FIELD';
          }
        }
      }
    }
  }

  // Validate each event
  const validatedEvents: BehaviorClientEvent[] = [];
  for (const event of obj.events) {
    if (!isValidEvent(event, now)) {
      return 'INVALID_FIELD';
    }
    validatedEvents.push(reconstructEvent(event as unknown as Record<string, unknown>));
  }

  // Reconstruct safe payload
  return {
    version: obj.version as typeof BEHAVIOR_PROTOCOL_VERSION,
    trackingId: obj.trackingId as string,
    sessionId: obj.sessionId as string,
    seq: obj.seq as number,
    modality: obj.modality as BehaviorModality,
    sentAt: obj.sentAt as string,
    events: validatedEvents,
  };
}

// ======================================================
// 11. Primary Decoder Function
// ======================================================

/**
 * Decodes a raw gzip+base64url encoded behavior payload.
 * Never throws. Returns a discriminated result.
 */
export function decodeBehaviorPayload(
  rawPayload: string | null | undefined,
  options: DecodeOptions = {},
): DecoderResult {
  const now = options.now ?? Date.now();

  if (!rawPayload || typeof rawPayload !== 'string') {
    return { outcome: 'absent' };
  }

  try {
    // Size check before decoding
    const encodedBytes = Buffer.byteLength(rawPayload, 'utf8');
    if (encodedBytes > BEHAVIOR_MAX_PAYLOAD_BYTES) {
      return { outcome: 'rejected', reason: 'OVERSIZED_PAYLOAD' };
    }

    // Base64url decode
    const compressed = decodeBase64url(rawPayload);
    if (!compressed) {
      return { outcome: 'rejected', reason: 'INVALID_ENCODING' };
    }

    // Bounded gzip decompression
    const decompressed = decompressGzip(compressed);
    if (!decompressed) {
      return { outcome: 'rejected', reason: 'DECOMPRESSION_FAILED' };
    }

    // UTF-8 decode
    let jsonString: string;
    try {
      jsonString = decompressed.toString('utf8');
      // Validate UTF-8 by attempting to encode it back
      Buffer.from(jsonString, 'utf8');
    } catch {
      return { outcome: 'rejected', reason: 'INVALID_ENCODING' };
    }

    // JSON parse
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonString);
    } catch {
      return { outcome: 'rejected', reason: 'INVALID_SHAPE' };
    }

    // Validate and reconstruct
    const result = validateAndReconstructPayload(parsed, now);
    if (typeof result === 'string') {
      return { outcome: 'rejected', reason: result };
    }

    return {
      outcome: 'valid',
      batch: result,
      source: 'body',
      hadDuplicateCookie: false,
    };
  } catch {
    // Unexpected errors should not propagate
    return { outcome: 'rejected', reason: 'DECOMPRESSION_FAILED' };
  }
}

/**
 * Extracts and decodes behavior payload from request cookies.
 * Never throws. Returns a discriminated result.
 */
export function decodeBehaviorFromCookie(
  cookieHeader: string | null | undefined,
  options: DecodeOptions = {},
): DecoderResult {
  const extraction = extractBehaviorCookie(cookieHeader);

  if (!extraction.found || !extraction.payload) {
    return { outcome: 'absent' };
  }

  const result = decodeBehaviorPayload(extraction.payload, options);

  if (result.outcome === 'valid') {
    return {
      ...result,
      source: 'cookie',
      hadDuplicateCookie: extraction.hadDuplicate,
    };
  }

  return result;
}
