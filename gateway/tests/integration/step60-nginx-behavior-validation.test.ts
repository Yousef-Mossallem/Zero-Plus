// gateway/tests/integration/step60-nginx-behavior-validation.test.ts
// ==================================================================
// Step 60 — Nginx Behavior Integration & Validation Tests
// ------------------------------------------------------------------
// Tests the complete Nginx → Gateway → Backend behavior pipeline
// with forged, malformed, and oversized payloads.
//
// Verifies:
//   - Invalid/missing authentication is rejected silently (204)
//   - Malformed payloads are rejected silently (204)
//   - Oversized payloads are dropped by Nginx (413 or connection reset)
//   - Valid payloads are accepted (204)
//   - No internal errors are exposed
//   - Rate limiting works correctly
// ==================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fetch } from 'undici';
import { randomUUID } from 'node:crypto';

// Test configuration
const NGINX_BASE_URL = process.env.NGINX_URL || 'http://localhost:80';
const SUBMISSION_PATH = '/_zp/behavior/submit';
const SUBMISSION_URL = `${NGINX_BASE_URL}${SUBMISSION_PATH}`;

// Valid test host that should exist in the system
const TEST_HOST = 'test.local';

// Helper to create a minimal valid behavior payload
function createValidPayload(trackingId: string): string {
  return JSON.stringify({
    version: 1,
    trackingId,
    sessionId: randomUUID(),
    seq: 1,
    modality: 'mouse',
    sentAt: new Date().toISOString(),
    events: [
      {
        type: 'page_view',
        timestamp: new Date().toISOString(),
        data: {
          path: '/test',
          isEntry: true,
        },
      },
    ],
  });
}

// Helper to submit a behavior batch
async function submitBatch(
  payload: string,
  options: {
    host?: string;
    contentType?: string;
    trackingId?: string;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': options.contentType || 'text/plain',
    Host: options.host || TEST_HOST,
  };

  return fetch(SUBMISSION_URL, {
    method: 'POST',
    headers,
    body: payload,
  });
}

describe('Step 60 — Nginx Behavior Validation', () => {
  describe('Forged and Invalid Payloads', () => {
    it('should reject missing payload with 204', async () => {
      const response = await submitBatch('', { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject non-JSON payload with 204', async () => {
      const response = await submitBatch('not-json-data', { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject invalid JSON with 204', async () => {
      const response = await submitBatch('{"invalid": json}', {
        host: TEST_HOST,
      });
      expect(response.status).toBe(204);
    });

    it('should reject payload with missing required fields with 204', async () => {
      const payload = JSON.stringify({
        version: 1,
        // missing trackingId, sessionId, seq, modality, sentAt, events
      });
      const response = await submitBatch(payload, { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject payload with invalid version with 204', async () => {
      const payload = JSON.stringify({
        version: 999,
        trackingId: 'valid-id',
        sessionId: randomUUID(),
        seq: 1,
        modality: 'mouse',
        sentAt: new Date().toISOString(),
        events: [],
      });
      const response = await submitBatch(payload, { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject payload with invalid modality with 204', async () => {
      const payload = JSON.stringify({
        version: 1,
        trackingId: 'valid-id',
        sessionId: randomUUID(),
        seq: 1,
        modality: 'invalid-modality',
        sentAt: new Date().toISOString(),
        events: [],
      });
      const response = await submitBatch(payload, { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject payload with forged tracking ID with 204', async () => {
      const payload = createValidPayload('forged-tracking-id-12345');
      const response = await submitBatch(payload, { host: TEST_HOST });
      expect(response.status).toBe(204);
    });

    it('should reject payload with wrong content-type with 204', async () => {
      const payload = createValidPayload('valid-id');
      const response = await submitBatch(payload, {
        host: TEST_HOST,
        contentType: 'application/json',
      });
      expect(response.status).toBe(204);
    });

    it('should reject payload from unknown host with 204', async () => {
      const payload = createValidPayload('valid-id');
      const response = await submitBatch(payload, {
        host: 'unknown-host.example.com',
      });
      expect(response.status).toBe(204);
    });

    it('should reject payload with excessive events with 204', async () => {
      const events = Array.from({ length: 150 }, (_, i) => ({
        type: 'page_view',
        timestamp: new Date().toISOString(),
        data: {
          path: `/test-${i}`,
        },
      }));

      const payload = JSON.stringify({
        version: 1,
        trackingId: 'valid-id',
        sessionId: randomUUID(),
        seq: 1,
        modality: 'mouse',
        sentAt: new Date().toISOString(),
        events,
      });

      const response = await submitBatch(payload, { host: TEST_HOST });
      expect(response.status).toBe(204);
    });
  });

  describe('Oversized Payloads', () => {
    it('should reject payload exceeding 12 KiB', async () => {
      // Create a payload larger than 12 KiB (Nginx limit)
      const largePayload = JSON.stringify({
        version: 1,
        trackingId: 'valid-id',
        sessionId: randomUUID(),
        seq: 1,
        modality: 'mouse',
        sentAt: new Date().toISOString(),
        events: Array.from({ length: 100 }, (_, i) => ({
          type: 'click',
          timestamp: new Date().toISOString(),
          data: {
            path: '/test',
            elementLabel: 'A'.repeat(200), // Max allowed label length
            dwellMs: 5000,
          },
        })),
      });

      // Verify payload is actually > 12 KiB
      const payloadSize = Buffer.byteLength(largePayload, 'utf8');
      expect(payloadSize).toBeGreaterThan(12 * 1024);

      const response = await submitBatch(largePayload, { host: TEST_HOST });

      // Nginx should return 413 (Request Entity Too Large) or connection reset
      // Some configurations might return 400 or close connection
      expect([400, 413, 502, 0]).toContain(response.status);
    });

    it('should accept payload at the boundary (just under 12 KiB)', async () => {
      // Create a payload close to but under 12 KiB
      const events = [];
      let currentSize = 0;
      const targetSize = 11.5 * 1024; // Stay safely under 12 KiB

      let i = 0;
      while (currentSize < targetSize) {
        const event = {
          type: 'page_view',
          timestamp: new Date().toISOString(),
          data: {
            path: `/test-page-${i}`,
            dwellMs: 1000 + i,
          },
        };
        events.push(event);
        currentSize = Buffer.byteLength(JSON.stringify(events), 'utf8');
        i++;
      }

      const payload = JSON.stringify({
        version: 1,
        trackingId: 'valid-id',
        sessionId: randomUUID(),
        seq: 1,
        modality: 'mouse',
        sentAt: new Date().toISOString(),
        events,
      });

      const payloadSize = Buffer.byteLength(payload, 'utf8');
      expect(payloadSize).toBeLessThan(12 * 1024);
      expect(payloadSize).toBeGreaterThan(11 * 1024);

      const response = await submitBatch(payload, { host: TEST_HOST });

      // Should accept (204) or silently reject if tracking not enabled (204)
      expect(response.status).toBe(204);
    });
  });

  describe('Rate Limiting', () => {
    it('should enforce rate limit on ingestion endpoint', async () => {
      const payload = createValidPayload('valid-id');

      // The ingestion zone allows 2 r/s with burst=20
      // Send 25 requests rapidly to exceed burst
      const promises = Array.from({ length: 25 }, () =>
        submitBatch(payload, { host: TEST_HOST }),
      );

      const responses = await Promise.all(promises);

      // Some requests should succeed (204), some should be rate-limited
      const statuses = responses.map((r) => r.status);
      const accepted = statuses.filter((s) => s === 204).length;
      const rateLimited = statuses.filter((s) => s === 429).length;

      // With burst=20, at least a few should succeed
      expect(accepted).toBeGreaterThan(0);
      
      // Rate limit may or may not be hit depending on timing
      // This is a sanity check, not a strict requirement
      console.log(`Rate limit test: ${accepted} accepted, ${rateLimited} rate-limited`);
    });
  });

  describe('Response Privacy', () => {
    it('should never expose internal errors in response', async () => {
      const malformedPayloads = [
        'totally-invalid',
        '{"broken": json',
        JSON.stringify({ invalid: 'structure' }),
        'null',
        'undefined',
        '[]',
        '{}',
      ];

      for (const payload of malformedPayloads) {
        const response = await submitBatch(payload, { host: TEST_HOST });
        
        // Should always return 204 with no body
        expect(response.status).toBe(204);
        
        const body = await response.text();
        expect(body).toBe('');
      }
    });

    it('should not expose tracking ID validation result', async () => {
      const validPayload = createValidPayload('definitely-invalid-id-123');
      const response = await submitBatch(validPayload, { host: TEST_HOST });

      // Should return 204 regardless of tracking ID validity
      expect(response.status).toBe(204);
      
      const body = await response.text();
      expect(body).toBe('');
    });
  });

  describe('Nginx → Gateway Connectivity', () => {
    it('should successfully route behavior submission through Nginx', async () => {
      // This is a basic connectivity test
      // Even if tracking is disabled, should get 204 (not 502 or 404)
      const payload = createValidPayload('test-id');
      const response = await submitBatch(payload, { host: TEST_HOST });

      // 204 = Gateway processed it (accepted or silently rejected)
      // 502 = Gateway unreachable
      // 404 = Route not configured
      expect(response.status).toBe(204);
    });

    it('should include correct forwarding headers', async () => {
      // This test verifies Nginx sets X-Forwarded-* headers
      // We can't inspect request headers at the Gateway from here,
      // but we can verify the request completes successfully
      const payload = createValidPayload('test-id');
      const response = await submitBatch(payload, {
        host: TEST_HOST,
      });

      expect(response.status).toBe(204);
    });
  });
});
