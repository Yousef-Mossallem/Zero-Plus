# app/training/behavior_training.py
# ============================================================
# Zero Plus — AI Service
# Behavior Model Training Workflow
#
# Purpose:
#   Train organization-specific behavior models with proper:
#   - Clean sample eligibility filtering
#   - Synthetic/real data isolation
#   - Minimum sample thresholds
#   - Training locks
#   - Atomic persistence
#
# Design:
#   • Base template: Trained on synthetic clean personas
#   • Organization models: Trained ONLY on real eligible clean observations
#   • Never mix synthetic samples into production training
#   • Explicit minimum threshold (100 real observations by default)
# ============================================================

from __future__ import annotations

import hashlib
import logging
import random
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from app.config import Settings, get_settings
from app.features.behavior_features import (
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    BEHAVIOR_VECTOR_LENGTH,
    behavior_dict_to_vector,
    validate_behavior_vector,
)
from app.models.behavior_detector import (
    BehaviorDetector,
    build_behavior_detector,
    stable_seed,
)
from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorTrainingStatus,
    MIN_REAL_SAMPLES_FOR_READY,
)
from app.schemas.request import AnalyzeRequest, ChallengeOutcome

logger = logging.getLogger("zero-plus-ai.behavior_training")


# =============================================================================
# Configuration
# =============================================================================

# MIN_REAL_SAMPLES_FOR_READY is re-exported from behavior_lifecycle so both
# modules share one threshold (imported above).
BASE_TEMPLATE_SIZES = {
    "small": 400,   # Clean synthetic samples
    "medium": 1000,
    "large": 3000,
}


# =============================================================================
# Clean sample eligibility
# =============================================================================

def is_simulation_request(request: AnalyzeRequest) -> bool:
    """
    True when the Gateway marked this observation as simulation traffic.

    The Gateway sends `extra.simulation` (true, or an object with `active`).
    Simulation observations must never enter organization behavior training.
    """
    extra = getattr(request, "extra", None)
    if not isinstance(extra, dict):
        return False
    marker = extra.get("simulation")
    if isinstance(marker, bool):
        return marker
    if isinstance(marker, dict):
        return bool(marker.get("active"))
    if isinstance(marker, str):
        return marker.strip().lower() in {"1", "true", "yes"}
    return False


def is_eligible_for_behavior_training(
    request: AnalyzeRequest,
    *,
    anomaly_score: Optional[float] = None,
    surge_detected: Optional[bool] = None,
) -> tuple[bool, Optional[str]]:
    """
    Determine if a request observation is eligible for behavior training.

    Only clean, legitimate observations should be learned from.

    Args:
        request: Request to evaluate
        anomaly_score: Optional anomaly score from detector
        surge_detected: Optional surge detection result

    Returns:
        (is_eligible, reason_if_not)
    """
    # Synthetic/simulation traffic must never become real training data
    if is_simulation_request(request):
        return False, "simulation_traffic"

    # Must have behavior payload
    if not hasattr(request, 'behavior') or request.behavior is None:
        return False, "no_behavior_payload"
    
    # Must have valid behavior attributes
    if not hasattr(request.behavior, 'attributes'):
        return False, "no_behavior_attributes"
    
    # Feature version must match
    behavior_version = getattr(request.behavior, 'feature_version', None)
    if behavior_version != BEHAVIOR_FEATURE_SCHEMA_VERSION:
        return False, f"version_mismatch_{behavior_version}"
    
    # Exclude known bot traffic
    js_challenge = getattr(request, 'js_challenge', None)
    if js_challenge:
        outcome = getattr(js_challenge, 'outcome', None)
        if outcome == ChallengeOutcome.FAILED:
            return False, "js_challenge_failed"
        if getattr(js_challenge, 'hard_failure', False):
            return False, "js_hard_failure"
        
        # Very high suspicion score from JS challenge
        suspicion = getattr(js_challenge, 'suspicion_score', 0.0)
        if suspicion and suspicion > 0.75:
            return False, "js_high_suspicion"
    
    # Exclude blocked or heavily rate-limited requests
    rate_limit = getattr(request, 'rate_limit', None)
    if rate_limit:
        if getattr(rate_limit, 'limited', False):
            current = getattr(rate_limit, 'current_count', 0)
            limit = getattr(rate_limit, 'limit', 100)
            if current > limit * 2:  # Severely over limit
                return False, "rate_limit_exceeded"
    
    # Exclude known bad IPs
    ip_rep = getattr(request, 'ip_reputation', None)
    if ip_rep:
        if getattr(ip_rep, 'is_known_attacker', False):
            return False, "known_attacker_ip"
        if getattr(ip_rep, 'is_tor_exit', False):
            # Tor can be legitimate but adds noise
            return False, "tor_exit"
        
        # Very high IP risk score
        score = getattr(ip_rep, 'score', 0.0)
        if score and score > 80.0:
            return False, "high_ip_risk"
    
    # Exclude high anomaly scores (if provided)
    if anomaly_score is not None and anomaly_score > 0.70:
        return False, "high_anomaly_score"
    
    # Exclude surge traffic (if provided)
    if surge_detected:
        return False, "surge_detected"
    
    # Exclude invalid clearance
    clearance = getattr(request, 'clearance', None)
    if clearance:
        if getattr(clearance, 'revoked', False):
            return False, "clearance_revoked"
        if getattr(clearance, 'expired', False):
            return False, "clearance_expired"
    
    # Must be able to extract valid vector
    try:
        vector = behavior_dict_to_vector(
            request.behavior.attributes,
            version=behavior_version,
            strict=True,
        )
        if vector is None or not validate_behavior_vector(vector):
            return False, "invalid_vector"
    except Exception as exc:
        return False, f"vector_extraction_error_{type(exc).__name__}"
    
    # Passed all filters
    return True, None


# =============================================================================
# Synthetic clean personas for base template
# =============================================================================

def _stable_rng(seed_str: str) -> random.Random:
    """Create deterministic RNG from seed string."""
    h = hashlib.sha256(seed_str.encode("utf-8")).hexdigest()
    return random.Random(int(h[:16], 16))


def generate_synthetic_clean_behavior_attributes(
    rng: random.Random,
    persona: str = "normal",
) -> Dict[str, float]:
    """
    Generate synthetic behavior attributes for clean human-like personas.
    
    Args:
        rng: Deterministic random number generator
        persona: Persona type (normal, slow, fast, careful)
    
    Returns:
        Behavior attributes dict
    """
    if persona == "slow":
        # Slow, careful user
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(80, 150),
            "pointerSpeedVariance": rng.uniform(300, 800),
            "pointerStraightLineRatio": rng.uniform(0.4, 0.7),
            "pointerDirectionChangeRate": rng.uniform(3, 8),
            "pointerStopCount": rng.uniform(2, 6),
            "pointerStopDurationVariance": rng.uniform(500, 2000),
            "pointerSampleIntervalVariability": rng.uniform(0.1, 0.4),
            "clickIntervalMs": rng.uniform(1000, 3000),
            "clickIntervalVariabilityMs": rng.uniform(200, 800),
            "clicksPerPage": rng.uniform(1, 5),
            "rageClickCountPerPage": 0.0,
            "movementBeforeClickRatio": rng.uniform(0.7, 0.95),
            "scrollDepthPercent": rng.uniform(50, 90),
            "scrollSpeedPercentPerSec": rng.uniform(10, 30),
            "scrollSpeedVariability": rng.uniform(0.2, 0.5),
            "scrollMechanicalPatternScore": rng.uniform(0.0, 0.2),
            "dwellMs": rng.uniform(8000, 30000),
            "dwellMinMs": rng.uniform(2000, 8000),
            "dwellMaxMs": rng.uniform(15000, 60000),
            "dwellVarianceMs": rng.uniform(2000, 10000),
            "shortDwellRatio": rng.uniform(0.1, 0.3),
            "identicalDwellCount": rng.uniform(0, 2),
            "pageNavigationsPerMinute": rng.uniform(1, 4),
            "pageViewIntervalMs": rng.uniform(10000, 40000),
            "eventsPerBatch": rng.uniform(20, 60),
            "longPauseCountPerSession": rng.uniform(1, 5),
            "distinctPageCount": rng.uniform(3, 15),
            "batchDurationMs": rng.uniform(30000, 120000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(0.5, 3.0),
            "summaryIntegrity": rng.uniform(0.95, 1.0),
        }
    
    elif persona == "fast":
        # Fast, confident user
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(200, 400),
            "pointerSpeedVariance": rng.uniform(1000, 2000),
            "pointerStraightLineRatio": rng.uniform(0.6, 0.85),
            "pointerDirectionChangeRate": rng.uniform(8, 15),
            "pointerStopCount": rng.uniform(1, 4),
            "pointerStopDurationVariance": rng.uniform(100, 500),
            "pointerSampleIntervalVariability": rng.uniform(0.15, 0.35),
            "clickIntervalMs": rng.uniform(300, 1000),
            "clickIntervalVariabilityMs": rng.uniform(50, 300),
            "clicksPerPage": rng.uniform(2, 8),
            "rageClickCountPerPage": rng.uniform(0, 1),
            "movementBeforeClickRatio": rng.uniform(0.5, 0.8),
            "scrollDepthPercent": rng.uniform(60, 100),
            "scrollSpeedPercentPerSec": rng.uniform(30, 80),
            "scrollSpeedVariability": rng.uniform(0.3, 0.6),
            "scrollMechanicalPatternScore": rng.uniform(0.0, 0.25),
            "dwellMs": rng.uniform(2000, 10000),
            "dwellMinMs": rng.uniform(500, 3000),
            "dwellMaxMs": rng.uniform(5000, 20000),
            "dwellVarianceMs": rng.uniform(1000, 5000),
            "shortDwellRatio": rng.uniform(0.3, 0.6),
            "identicalDwellCount": rng.uniform(0, 1),
            "pageNavigationsPerMinute": rng.uniform(4, 10),
            "pageViewIntervalMs": rng.uniform(3000, 15000),
            "eventsPerBatch": rng.uniform(40, 100),
            "longPauseCountPerSession": rng.uniform(0, 2),
            "distinctPageCount": rng.uniform(5, 25),
            "batchDurationMs": rng.uniform(20000, 80000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(2.0, 8.0),
            "summaryIntegrity": rng.uniform(0.9, 1.0),
        }
    
    elif persona == "careful":
        # Very careful, deliberate user
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(60, 120),
            "pointerSpeedVariance": rng.uniform(200, 600),
            "pointerStraightLineRatio": rng.uniform(0.3, 0.6),
            "pointerDirectionChangeRate": rng.uniform(2, 6),
            "pointerStopCount": rng.uniform(4, 10),
            "pointerStopDurationVariance": rng.uniform(1000, 3000),
            "pointerSampleIntervalVariability": rng.uniform(0.2, 0.5),
            "clickIntervalMs": rng.uniform(1500, 4000),
            "clickIntervalVariabilityMs": rng.uniform(300, 1000),
            "clicksPerPage": rng.uniform(1, 4),
            "rageClickCountPerPage": 0.0,
            "movementBeforeClickRatio": rng.uniform(0.8, 1.0),
            "scrollDepthPercent": rng.uniform(40, 80),
            "scrollSpeedPercentPerSec": rng.uniform(5, 20),
            "scrollSpeedVariability": rng.uniform(0.1, 0.4),
            "scrollMechanicalPatternScore": rng.uniform(0.0, 0.15),
            "dwellMs": rng.uniform(10000, 50000),
            "dwellMinMs": rng.uniform(3000, 10000),
            "dwellMaxMs": rng.uniform(20000, 100000),
            "dwellVarianceMs": rng.uniform(5000, 20000),
            "shortDwellRatio": rng.uniform(0.0, 0.2),
            "identicalDwellCount": rng.uniform(0, 1),
            "pageNavigationsPerMinute": rng.uniform(0.5, 2.5),
            "pageViewIntervalMs": rng.uniform(20000, 80000),
            "eventsPerBatch": rng.uniform(10, 40),
            "longPauseCountPerSession": rng.uniform(2, 8),
            "distinctPageCount": rng.uniform(2, 10),
            "batchDurationMs": rng.uniform(60000, 240000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(0.2, 1.5),
            "summaryIntegrity": rng.uniform(0.95, 1.0),
        }
    
    else:  # normal
        # Typical user
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(120, 250),
            "pointerSpeedVariance": rng.uniform(500, 1200),
            "pointerStraightLineRatio": rng.uniform(0.5, 0.75),
            "pointerDirectionChangeRate": rng.uniform(5, 10),
            "pointerStopCount": rng.uniform(2, 6),
            "pointerStopDurationVariance": rng.uniform(300, 1500),
            "pointerSampleIntervalVariability": rng.uniform(0.15, 0.4),
            "clickIntervalMs": rng.uniform(500, 2000),
            "clickIntervalVariabilityMs": rng.uniform(100, 500),
            "clicksPerPage": rng.uniform(2, 6),
            "rageClickCountPerPage": rng.uniform(0, 1),
            "movementBeforeClickRatio": rng.uniform(0.6, 0.9),
            "scrollDepthPercent": rng.uniform(50, 95),
            "scrollSpeedPercentPerSec": rng.uniform(15, 50),
            "scrollSpeedVariability": rng.uniform(0.2, 0.5),
            "scrollMechanicalPatternScore": rng.uniform(0.0, 0.3),
            "dwellMs": rng.uniform(4000, 20000),
            "dwellMinMs": rng.uniform(1000, 5000),
            "dwellMaxMs": rng.uniform(10000, 40000),
            "dwellVarianceMs": rng.uniform(2000, 10000),
            "shortDwellRatio": rng.uniform(0.2, 0.4),
            "identicalDwellCount": rng.uniform(0, 2),
            "pageNavigationsPerMinute": rng.uniform(2, 6),
            "pageViewIntervalMs": rng.uniform(5000, 30000),
            "eventsPerBatch": rng.uniform(30, 80),
            "longPauseCountPerSession": rng.uniform(1, 4),
            "distinctPageCount": rng.uniform(3, 20),
            "batchDurationMs": rng.uniform(30000, 150000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(1.0, 5.0),
            "summaryIntegrity": rng.uniform(0.9, 1.0),
        }


def generate_synthetic_clean_training_set(
    n_samples: int,
    *,
    seed: str = "base_template",
) -> List[List[float]]:
    """
    Generate synthetic clean behavior training set.
    
    Args:
        n_samples: Number of samples to generate
        seed: Seed for deterministic generation
    
    Returns:
        List of behavior vectors
    """
    rng = _stable_rng(seed)
    personas = ["normal", "slow", "fast", "careful"]
    vectors: List[List[float]] = []
    
    for i in range(n_samples):
        # Mix personas for diversity
        persona = personas[i % len(personas)]
        
        # Generate attributes
        attrs = generate_synthetic_clean_behavior_attributes(rng, persona)
        
        # Convert to vector
        vector = behavior_dict_to_vector(attrs, version=1, strict=True)
        
        if vector and validate_behavior_vector(vector):
            vectors.append(vector)
        else:
            logger.warning("Generated invalid vector, skipping")
    
    logger.info(
        "Generated %d synthetic clean behavior vectors (seed=%s)",
        len(vectors), seed
    )
    
    return vectors


# =============================================================================
# Base template training
# =============================================================================

@dataclass
class BaseTrainingResult:
    """Result from base template training."""
    success: bool
    n_samples: int
    duration_ms: float
    error: Optional[str] = None
    detector: Optional[BehaviorDetector] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "success": self.success,
            "n_samples": self.n_samples,
            "duration_ms": self.duration_ms,
            "error": self.error,
        }


def train_base_behavior_template(
    size: str = "medium",
    *,
    seed: Optional[str] = None,
    force: bool = False,
) -> BaseTrainingResult:
    """
    Train a base behavior model template using synthetic clean data.

    This template is NOT organization-specific. It represents a general
    baseline of clean human behavior.

    Args:
        size: Template size (small/medium/large)
        seed: Optional seed for deterministic generation
        force: Regenerate even if exists

    Returns:
        BaseTrainingResult (includes the trained detector when successful)
    """
    t0 = time.perf_counter()

    if size not in BASE_TEMPLATE_SIZES:
        return BaseTrainingResult(
            success=False,
            n_samples=0,
            duration_ms=0.0,
            error=f"invalid_size_{size}",
        )

    n_samples = BASE_TEMPLATE_SIZES[size]
    seed_str = seed or f"base_behavior_template_{size}"

    logger.info(
        "Training base behavior template size=%s n_samples=%d",
        size, n_samples
    )

    try:
        # Generate synthetic training data
        vectors = generate_synthetic_clean_training_set(
            n_samples,
            seed=seed_str,
        )

        if len(vectors) < n_samples * 0.9:
            return BaseTrainingResult(
                success=False,
                n_samples=len(vectors),
                duration_ms=(time.perf_counter() - t0) * 1000,
                error="insufficient_valid_samples",
            )

        # Train detector
        detector = build_behavior_detector(
            f"_template_{size}",
            seed=stable_seed(seed_str),
        )

        for vector in vectors:
            detector.learn_one(vector)

        # Verify ready
        if not detector.is_ready():
            return BaseTrainingResult(
                success=False,
                n_samples=detector.n_learned,
                duration_ms=(time.perf_counter() - t0) * 1000,
                error="model_not_ready",
            )

        elapsed_ms = (time.perf_counter() - t0) * 1000

        logger.info(
            "Base template training complete size=%s n_learned=%d ms=%.1f",
            size, detector.n_learned, elapsed_ms
        )

        return BaseTrainingResult(
            success=True,
            n_samples=detector.n_learned,
            duration_ms=elapsed_ms,
            detector=detector,
        )

    except Exception as exc:
        logger.exception("Base template training failed: %s", exc)
        return BaseTrainingResult(
            success=False,
            n_samples=0,
            duration_ms=(time.perf_counter() - t0) * 1000,
            error=str(exc),
        )


# =============================================================================
# Organization-specific training
# =============================================================================

@dataclass
class OrgTrainingResult:
    """Result from organization-specific training."""
    success: bool
    org_id: str
    n_samples: int
    n_eligible: int
    n_rejected: int
    duration_ms: float
    model_ready: bool
    error: Optional[str] = None
    rejection_reasons: Optional[Dict[str, int]] = None
    
    def to_dict(self) -> Dict[str, Any]:
        return {
            "success": self.success,
            "org_id": self.org_id,
            "n_samples": self.n_samples,
            "n_eligible": self.n_eligible,
            "n_rejected": self.n_rejected,
            "duration_ms": self.duration_ms,
            "model_ready": self.model_ready,
            "error": self.error,
            "rejection_reasons": self.rejection_reasons or {},
        }


def train_organization_behavior_model(
    org_id: str,
    eligible_vectors: List[List[float]],
    *,
    min_samples: int = MIN_REAL_SAMPLES_FOR_READY,
    lifecycle_manager: Optional[BehaviorLifecycleManager] = None,
) -> OrgTrainingResult:
    """
    Train or update organization-specific behavior model.
    
    Args:
        org_id: Organization identifier
        eligible_vectors: Pre-validated eligible behavior vectors
        min_samples: Minimum samples required for READY status
        lifecycle_manager: Optional lifecycle manager for state tracking
    
    Returns:
        OrgTrainingResult
    """
    t0 = time.perf_counter()
    
    if lifecycle_manager:
        lifecycle_manager.mark_training_started(org_id)
    
    logger.info(
        "Training behavior model org=%s eligible_samples=%d min=%d",
        org_id, len(eligible_vectors), min_samples
    )
    
    try:
        # Check minimum threshold
        if len(eligible_vectors) < min_samples:
            error = f"insufficient_samples_{len(eligible_vectors)}_min_{min_samples}"
            if lifecycle_manager:
                lifecycle_manager.mark_training_failed(org_id, error)
            
            return OrgTrainingResult(
                success=False,
                org_id=org_id,
                n_samples=0,
                n_eligible=len(eligible_vectors),
                n_rejected=0,
                duration_ms=(time.perf_counter() - t0) * 1000,
                model_ready=False,
                error=error,
            )
        
        # Build detector
        detector = build_behavior_detector(org_id)
        
        # Train on eligible samples
        learned = 0
        for vector in eligible_vectors:
            if validate_behavior_vector(vector):
                result = detector.learn_one(vector)
                if result.learned:
                    learned += 1
        
        # Check if ready
        model_ready = detector.is_ready()
        
        elapsed_ms = (time.perf_counter() - t0) * 1000
        
        if lifecycle_manager:
            if model_ready:
                lifecycle_manager.mark_training_completed(org_id, learned)
            else:
                lifecycle_manager.mark_training_failed(
                    org_id,
                    f"not_ready_n={learned}",
                )
        
        logger.info(
            "Behavior training complete org=%s learned=%d ready=%s ms=%.1f",
            org_id, learned, model_ready, elapsed_ms
        )
        
        return OrgTrainingResult(
            success=True,
            org_id=org_id,
            n_samples=learned,
            n_eligible=len(eligible_vectors),
            n_rejected=len(eligible_vectors) - learned,
            duration_ms=elapsed_ms,
            model_ready=model_ready,
        )
    
    except Exception as exc:
        logger.exception("Behavior training failed org=%s: %s", org_id, exc)
        
        if lifecycle_manager:
            lifecycle_manager.mark_training_failed(org_id, str(exc))
        
        return OrgTrainingResult(
            success=False,
            org_id=org_id,
            n_samples=0,
            n_eligible=len(eligible_vectors),
            n_rejected=0,
            duration_ms=(time.perf_counter() - t0) * 1000,
            model_ready=False,
            error=str(exc),
        )


def _persist_behavior_detector(detector: BehaviorDetector, store: Any) -> None:
    """
    Atomically write a behavior artifact and verify it reloads correctly.

    The artifact is written to a temp file in the destination directory and
    then replaced, so a crash never leaves a half-written model in place.
    """
    import os
    import tempfile

    import joblib

    from app.models.base_model import ModelKind

    path = store.model_path(detector.org_id, ModelKind.BEHAVIOR)
    path.parent.mkdir(parents=True, exist_ok=True)

    fd, tmp_path = tempfile.mkstemp(
        dir=str(path.parent),
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    os.close(fd)
    try:
        joblib.dump(detector.to_dict(), tmp_path, compress=3)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    reloaded = BehaviorDetector.from_dict(
        joblib.load(path),
        expected_org_id=detector.org_id,
    )
    if not reloaded.is_ready() or reloaded.n_learned != detector.n_learned:
        raise ValueError(
            "behavior artifact validation failed after save "
            f"(n_learned saved={detector.n_learned} loaded={reloaded.n_learned})"
        )


def train_and_publish_organization_behavior_model(
    org_id: str,
    eligible_vectors: List[List[float]],
    *,
    lifecycle_manager: Optional[BehaviorLifecycleManager] = None,
    redis_client: Optional[Any] = None,
    store: Optional[Any] = None,
    min_samples: int = MIN_REAL_SAMPLES_FOR_READY,
    lock_ttl_sec: int = 600,
    evaluate: bool = True,
    eval_seed: Optional[str] = None,
    max_clean_fpr: Optional[float] = None,
    min_bot_detection: Optional[float] = None,
) -> OrgTrainingResult:
    """
    Train, evaluate, and publish an organization behavior model.

    Ordering guarantees:
      1. Org-scoped Redis lock prevents concurrent training of the same org.
      2. Training happens in memory only.
      3. Evaluation runs on a dataset separate from the training vectors.
      4. A failed evaluation prevents publication and preserves the previous
         valid artifact.
      5. READY is assigned only after successful persistence and reload
         validation.
      6. Rollout mode is never changed here — ACTIVE requires an explicit
         activate() call.
    """
    t0 = time.perf_counter()
    lock_token: Optional[str] = None

    if redis_client is not None:
        lock_token = redis_client.acquire_behavior_training_lock(
            org_id, ttl_sec=lock_ttl_sec
        )
        if not lock_token:
            return OrgTrainingResult(
                success=False,
                org_id=org_id,
                n_samples=0,
                n_eligible=len(eligible_vectors),
                n_rejected=0,
                duration_ms=(time.perf_counter() - t0) * 1000,
                model_ready=False,
                error="training_locked",
            )

    try:
        if lifecycle_manager:
            lifecycle_manager.mark_training_started(org_id)

        if len(eligible_vectors) < min_samples:
            error = f"insufficient_samples_{len(eligible_vectors)}_min_{min_samples}"
            if lifecycle_manager:
                lifecycle_manager.mark_training_failed(org_id, error)
            return OrgTrainingResult(
                success=False,
                org_id=org_id,
                n_samples=0,
                n_eligible=len(eligible_vectors),
                n_rejected=0,
                duration_ms=(time.perf_counter() - t0) * 1000,
                model_ready=False,
                error=error,
            )

        detector = build_behavior_detector(org_id)

        learned = 0
        for vector in eligible_vectors:
            if validate_behavior_vector(vector):
                if detector.learn_one(vector).learned:
                    learned += 1

        if not detector.is_ready():
            error = f"not_ready_n={learned}"
            if lifecycle_manager:
                lifecycle_manager.mark_training_failed(org_id, error)
            return OrgTrainingResult(
                success=False,
                org_id=org_id,
                n_samples=learned,
                n_eligible=len(eligible_vectors),
                n_rejected=len(eligible_vectors) - learned,
                duration_ms=(time.perf_counter() - t0) * 1000,
                model_ready=False,
                error=error,
            )

        if evaluate:
            from app.training.behavior_evaluation import (
                DEFAULT_MAX_CLEAN_FPR,
                DEFAULT_MIN_BOT_DETECTION,
                evaluate_behavior_detector,
                generate_evaluation_dataset,
            )

            clean_eval, bot_eval = generate_evaluation_dataset(
                seed=eval_seed or f"behavior_eval_{org_id}",
            )
            metrics = evaluate_behavior_detector(
                detector=detector,
                clean_vectors=clean_eval,
                bot_vectors=bot_eval,
                max_clean_fpr=(
                    DEFAULT_MAX_CLEAN_FPR if max_clean_fpr is None else max_clean_fpr
                ),
                min_bot_detection=(
                    DEFAULT_MIN_BOT_DETECTION
                    if min_bot_detection is None
                    else min_bot_detection
                ),
            )
            if lifecycle_manager:
                lifecycle_manager.mark_evaluation_completed(
                    org_id, passed=metrics.passed, metrics=metrics.to_dict()
                )
            if not metrics.passed:
                error = "evaluation_failed"
                if lifecycle_manager:
                    lifecycle_manager.mark_training_failed(org_id, error)
                logger.warning(
                    "Behavior model not published org=%s reasons=%s",
                    org_id, metrics.failure_reasons,
                )
                return OrgTrainingResult(
                    success=False,
                    org_id=org_id,
                    n_samples=learned,
                    n_eligible=len(eligible_vectors),
                    n_rejected=len(eligible_vectors) - learned,
                    duration_ms=(time.perf_counter() - t0) * 1000,
                    model_ready=False,
                    error=error,
                )

        if store is None:
            from app.persistence.model_store import get_model_store

            store = get_model_store()

        _persist_behavior_detector(detector, store)

        if lifecycle_manager:
            lifecycle_manager.mark_training_completed(org_id, learned)

        return OrgTrainingResult(
            success=True,
            org_id=org_id,
            n_samples=learned,
            n_eligible=len(eligible_vectors),
            n_rejected=len(eligible_vectors) - learned,
            duration_ms=(time.perf_counter() - t0) * 1000,
            model_ready=True,
        )

    except Exception as exc:
        logger.exception("Behavior training/publish failed org=%s: %s", org_id, exc)
        if lifecycle_manager:
            lifecycle_manager.mark_training_failed(org_id, str(exc))
        return OrgTrainingResult(
            success=False,
            org_id=org_id,
            n_samples=0,
            n_eligible=len(eligible_vectors),
            n_rejected=0,
            duration_ms=(time.perf_counter() - t0) * 1000,
            model_ready=False,
            error=str(exc),
        )

    finally:
        if redis_client is not None and lock_token:
            try:
                redis_client.release_behavior_training_lock(org_id, lock_token)
            except Exception as exc:  # pragma: no cover - defensive
                logger.warning("Could not release behavior lock org=%s: %s", org_id, exc)


__all__ = [
    "MIN_REAL_SAMPLES_FOR_READY",
    "BASE_TEMPLATE_SIZES",
    "is_simulation_request",
    "is_eligible_for_behavior_training",
    "generate_synthetic_clean_behavior_attributes",
    "generate_synthetic_clean_training_set",
    "BaseTrainingResult",
    "train_base_behavior_template",
    "OrgTrainingResult",
    "train_organization_behavior_model",
    "train_and_publish_organization_behavior_model",
]
