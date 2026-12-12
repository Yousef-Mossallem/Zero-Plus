// gateway/src/detection/suspicion-router.behavior.test.ts
// ==================================================================
// Step 56 — Suspicion Router Behavior Challenge Tests
// ==================================================================

import { describe, it, expect } from 'vitest';
import {
  routeSuspicion,
  isBehaviorChallengeEligible,
  type RouteInput,
} from './suspicion-router';

function baseInput(overrides: Partial<RouteInput> = {}): RouteInput {
  return {
    riskScore: 40,
    isBlacklisted: false,
    ...overrides,
  };
}

describe('Step 56 — Suspicion Router Behavior Challenge', () => {
  describe('isBehaviorChallengeEligible', () => {
    it('1. tracking disabled prevents behavior-triggered challenge', () => {
      const input = baseInput({
        behaviorTrackingEnabled: false,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.9,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('2. allowlisted visitor is not eligible', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        isAllowlisted: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.9,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('3. already-blacklisted visitor is not eligible (handled by ban)', () => {
      const input = baseInput({
        isBlacklisted: true,
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.9,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('4. missing strong evidence does not trigger', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: false,
        behaviorConfidence: 0.9,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('5. insufficient confidence does not trigger', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.5,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('5b. NaN confidence does not trigger', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: NaN,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });

    it('6. qualifying strong evidence with sufficient confidence is eligible', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.85,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(true);
    });

    it('6b. confidence exactly at threshold (0.8) is eligible', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.8,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(true);
    });

    it('7. recent successful challenge prevents eligibility (cooldown)', () => {
      const input = baseInput({
        behaviorTrackingEnabled: true,
        behaviorStrongEvidence: true,
        behaviorConfidence: 0.9,
        behaviorRecentSuccessfulChallenge: true,
      });
      expect(isBehaviorChallengeEligible(input)).toBe(false);
    });
  });

  describe('routeSuspicion with behavior', () => {
    it('1. tracking disabled → normal routing', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: false,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).toBe('silent_js_challenge');
      expect(d.reason).toBe('low_risk');
    });

    it('2. allowlisted visitor → normal routing, no behavior challenge', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 50,
          behaviorTrackingEnabled: true,
          isAllowlisted: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).toBe('rate_limit_with_challenge');
      expect(d.reason).toBe('medium_risk');
    });

    it('3. already-blacklisted → ban takes precedence over behavior', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 50,
          isBlacklisted: true,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).toBe('ban');
      expect(d.reason).toBe('blacklisted');
    });

    it('4. missing strong evidence → normal routing', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: false,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).toBe('silent_js_challenge');
      expect(d.reason).toBe('low_risk');
    });

    it('5. insufficient confidence → normal routing', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.5,
        }),
      );
      expect(d.route).toBe('silent_js_challenge');
      expect(d.reason).toBe('low_risk');
    });

    it('6. qualifying strong evidence → advanced_fingerprint_check', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.85,
        }),
      );
      expect(d.route).toBe('advanced_fingerprint_check');
      expect(d.reason).toBe('behavior_strong_evidence');
    });

    it('7. silent challenge is NOT selected for behavior route', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 10,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).not.toBe('silent_js_challenge');
      expect(d.route).toBe('advanced_fingerprint_check');
    });

    it('8. recent successful challenge → normal routing (cooldown)', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
          behaviorRecentSuccessfulChallenge: true,
        }),
      );
      expect(d.route).toBe('silent_js_challenge');
      expect(d.reason).toBe('low_risk');
    });

    it('9. normal routing unchanged when behavior conditions not met', () => {
      const low = routeSuspicion(baseInput({ riskScore: 15 }));
      expect(low.route).toBe('silent_js_challenge');

      const med = routeSuspicion(baseInput({ riskScore: 45 }));
      expect(med.route).toBe('rate_limit_with_challenge');

      const high = routeSuspicion(baseInput({ riskScore: 70 }));
      expect(high.route).toBe('advanced_fingerprint_check');

      const crit = routeSuspicion(baseInput({ riskScore: 90 }));
      expect(crit.route).toBe('ban');
    });

    it('10. existing challenge-failure-to-block behavior unchanged', () => {
      // Blacklist still triggers ban regardless of behavior fields
      const d = routeSuspicion(
        baseInput({
          riskScore: 95,
          isBlacklisted: true,
        }),
      );
      expect(d.route).toBe('ban');
      expect(d.reason).toBe('blacklisted');
    });

    it('behavior challenge does not bypass forceRoute when not eligible', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 20,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: false,
          forceRoute: 'advanced_fingerprint_check',
        }),
      );
      expect(d.route).toBe('advanced_fingerprint_check');
      expect(d.reason).toBe('forced_route');
    });

    it('behavior challenge takes precedence over score-based routing', () => {
      const d = routeSuspicion(
        baseInput({
          riskScore: 10,
          behaviorTrackingEnabled: true,
          behaviorStrongEvidence: true,
          behaviorConfidence: 0.9,
        }),
      );
      expect(d.route).toBe('advanced_fingerprint_check');
      expect(d.reason).toBe('behavior_strong_evidence');
    });
  });
});
