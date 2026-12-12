# app/training/behavior_evaluation.py
# ============================================================
# Zero Plus — AI Service
# Behavior Model Evaluation
#
# Purpose:
#   Evaluate trained behavior models before publication using:
#   - Clean human-like personas
#   - Suspicious bot-like personas
#   - Separate evaluation dataset (not training data)
#   - Clear acceptance criteria
#
# Design:
#   • Evaluation dataset is distinct from training
#   • Metrics: clean FPR, bot detection rate, score distributions
#   • Configurable acceptance thresholds
#   • Explicit pass/fail verdict
# ============================================================

from __future__ import annotations

import hashlib
import logging
import random
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from app.features.behavior_features import (
    behavior_dict_to_vector,
    validate_behavior_vector,
)
from app.models.behavior_detector import BehaviorDetector
from app.training.behavior_training import (
    generate_synthetic_clean_behavior_attributes,
)

logger = logging.getLogger("zero-plus-ai.behavior_evaluation")


# =============================================================================
# Evaluation configuration
# =============================================================================

# Default evaluation dataset sizes
DEFAULT_EVAL_CLEAN_SAMPLES = 100
DEFAULT_EVAL_BOT_SAMPLES = 50

# Acceptance thresholds (configurable)
DEFAULT_MAX_CLEAN_FPR = 0.15  # Max 15% false positive rate on clean traffic
DEFAULT_MIN_BOT_DETECTION = 0.50  # Min 50% detection rate on bots


# =============================================================================
# Bot-like personas
# =============================================================================

def _stable_rng(seed_str: str) -> random.Random:
    """Create deterministic RNG from seed string."""
    h = hashlib.sha256(seed_str.encode("utf-8")).hexdigest()
    return random.Random(int(h[:16], 16))


def generate_suspicious_bot_behavior_attributes(
    rng: random.Random,
    bot_type: str = "fast_bot",
) -> Dict[str, float]:
    """
    Generate synthetic bot-like behavior attributes.
    
    Args:
        rng: Deterministic random number generator
        bot_type: Type of bot (fast_bot, scraper, credential_stuffer, no_mouse)
    
    Returns:
        Behavior attributes dict
    """
    if bot_type == "no_mouse":
        # Bot with no mouse movement at all
        return {
            "pointerSpeedMeanPxPerSec": 0.0,
            "pointerSpeedVariance": 0.0,
            "pointerStraightLineRatio": 0.0,
            "pointerDirectionChangeRate": 0.0,
            "pointerStopCount": 0.0,
            "pointerStopDurationVariance": 0.0,
            "pointerSampleIntervalVariability": 0.0,
            "clickIntervalMs": rng.uniform(10, 100),
            "clickIntervalVariabilityMs": rng.uniform(0, 20),
            "clicksPerPage": rng.uniform(10, 50),
            "rageClickCountPerPage": rng.uniform(5, 20),
            "movementBeforeClickRatio": 0.0,
            "scrollDepthPercent": 100.0,
            "scrollSpeedPercentPerSec": rng.uniform(100, 500),
            "scrollSpeedVariability": 0.0,
            "scrollMechanicalPatternScore": 1.0,
            "dwellMs": rng.uniform(10, 100),
            "dwellMinMs": rng.uniform(5, 50),
            "dwellMaxMs": rng.uniform(50, 200),
            "dwellVarianceMs": 0.0,
            "shortDwellRatio": 1.0,
            "identicalDwellCount": rng.uniform(10, 50),
            "pageNavigationsPerMinute": rng.uniform(10, 50),
            "pageViewIntervalMs": rng.uniform(100, 500),
            "eventsPerBatch": rng.uniform(100, 500),
            "longPauseCountPerSession": 0.0,
            "distinctPageCount": rng.uniform(1, 5),
            "batchDurationMs": rng.uniform(1000, 5000),
            "timestampOrderViolations": rng.uniform(0, 5),
            "observationsPerSecond": rng.uniform(10, 100),
            "summaryIntegrity": rng.uniform(0.3, 0.7),
        }
    
    elif bot_type == "scraper":
        # Web scraper bot
        return {
            "pointerSpeedMeanPxPerSec": 0.0,
            "pointerSpeedVariance": 0.0,
            "pointerStraightLineRatio": 0.0,
            "pointerDirectionChangeRate": 0.0,
            "pointerStopCount": 0.0,
            "pointerStopDurationVariance": 0.0,
            "pointerSampleIntervalVariability": 0.0,
            "clickIntervalMs": 0.0,
            "clickIntervalVariabilityMs": 0.0,
            "clicksPerPage": 0.0,
            "rageClickCountPerPage": 0.0,
            "movementBeforeClickRatio": 0.0,
            "scrollDepthPercent": 100.0,
            "scrollSpeedPercentPerSec": rng.uniform(500, 1000),
            "scrollSpeedVariability": 0.0,
            "scrollMechanicalPatternScore": 1.0,
            "dwellMs": rng.uniform(50, 200),
            "dwellMinMs": rng.uniform(50, 100),
            "dwellMaxMs": rng.uniform(100, 200),
            "dwellVarianceMs": 0.0,
            "shortDwellRatio": 1.0,
            "identicalDwellCount": rng.uniform(20, 100),
            "pageNavigationsPerMinute": rng.uniform(20, 100),
            "pageViewIntervalMs": rng.uniform(50, 500),
            "eventsPerBatch": rng.uniform(50, 200),
            "longPauseCountPerSession": 0.0,
            "distinctPageCount": rng.uniform(50, 200),
            "batchDurationMs": rng.uniform(2000, 10000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(5, 50),
            "summaryIntegrity": rng.uniform(0.5, 0.9),
        }
    
    elif bot_type == "credential_stuffer":
        # Credential stuffing bot (repetitive login attempts)
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(0, 50),
            "pointerSpeedVariance": 0.0,
            "pointerStraightLineRatio": 1.0,
            "pointerDirectionChangeRate": 0.0,
            "pointerStopCount": 0.0,
            "pointerStopDurationVariance": 0.0,
            "pointerSampleIntervalVariability": 0.0,
            "clickIntervalMs": rng.uniform(50, 200),
            "clickIntervalVariabilityMs": 0.0,
            "clicksPerPage": rng.uniform(2, 5),
            "rageClickCountPerPage": 0.0,
            "movementBeforeClickRatio": rng.uniform(0.0, 0.3),
            "scrollDepthPercent": 0.0,
            "scrollSpeedPercentPerSec": 0.0,
            "scrollSpeedVariability": 0.0,
            "scrollMechanicalPatternScore": 1.0,
            "dwellMs": rng.uniform(100, 500),
            "dwellMinMs": rng.uniform(100, 200),
            "dwellMaxMs": rng.uniform(200, 500),
            "dwellVarianceMs": rng.uniform(0, 50),
            "shortDwellRatio": 1.0,
            "identicalDwellCount": rng.uniform(50, 200),
            "pageNavigationsPerMinute": rng.uniform(10, 30),
            "pageViewIntervalMs": rng.uniform(500, 2000),
            "eventsPerBatch": rng.uniform(10, 30),
            "longPauseCountPerSession": 0.0,
            "distinctPageCount": 1.0,
            "batchDurationMs": rng.uniform(5000, 20000),
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": rng.uniform(2, 10),
            "summaryIntegrity": rng.uniform(0.6, 0.9),
        }
    
    else:  # fast_bot (default)
        # Very fast automated bot
        return {
            "pointerSpeedMeanPxPerSec": rng.uniform(0, 20),
            "pointerSpeedVariance": 0.0,
            "pointerStraightLineRatio": 1.0,
            "pointerDirectionChangeRate": 0.0,
            "pointerStopCount": 0.0,
            "pointerStopDurationVariance": 0.0,
            "pointerSampleIntervalVariability": 0.0,
            "clickIntervalMs": rng.uniform(10, 50),
            "clickIntervalVariabilityMs": 0.0,
            "clicksPerPage": rng.uniform(10, 30),
            "rageClickCountPerPage": rng.uniform(3, 10),
            "movementBeforeClickRatio": rng.uniform(0.0, 0.2),
            "scrollDepthPercent": 100.0,
            "scrollSpeedPercentPerSec": rng.uniform(200, 800),
            "scrollSpeedVariability": 0.0,
            "scrollMechanicalPatternScore": 1.0,
            "dwellMs": rng.uniform(10, 100),
            "dwellMinMs": rng.uniform(5, 50),
            "dwellMaxMs": rng.uniform(50, 150),
            "dwellVarianceMs": 0.0,
            "shortDwellRatio": 1.0,
            "identicalDwellCount": rng.uniform(10, 50),
            "pageNavigationsPerMinute": rng.uniform(15, 60),
            "pageViewIntervalMs": rng.uniform(50, 500),
            "eventsPerBatch": rng.uniform(50, 200),
            "longPauseCountPerSession": 0.0,
            "distinctPageCount": rng.uniform(5, 20),
            "batchDurationMs": rng.uniform(1000, 5000),
            "timestampOrderViolations": rng.uniform(0, 3),
            "observationsPerSecond": rng.uniform(10, 50),
            "summaryIntegrity": rng.uniform(0.4, 0.8),
        }


# =============================================================================
# Evaluation dataset generation
# =============================================================================

def generate_evaluation_dataset(
    n_clean: int = DEFAULT_EVAL_CLEAN_SAMPLES,
    n_bot: int = DEFAULT_EVAL_BOT_SAMPLES,
    *,
    seed: str = "behavior_eval",
) -> Tuple[List[List[float]], List[List[float]]]:
    """
    Generate separate evaluation dataset.
    
    Returns:
        (clean_vectors, bot_vectors)
    """
    rng = _stable_rng(seed)
    
    clean_vectors: List[List[float]] = []
    bot_vectors: List[List[float]] = []
    
    # Generate clean samples
    clean_personas = ["normal", "slow", "fast", "careful"]
    for i in range(n_clean):
        persona = clean_personas[i % len(clean_personas)]
        attrs = generate_synthetic_clean_behavior_attributes(rng, persona)
        vector = behavior_dict_to_vector(attrs, version=1, strict=True)
        if vector and validate_behavior_vector(vector):
            clean_vectors.append(vector)
    
    # Generate bot samples
    bot_types = ["fast_bot", "scraper", "credential_stuffer", "no_mouse"]
    for i in range(n_bot):
        bot_type = bot_types[i % len(bot_types)]
        attrs = generate_suspicious_bot_behavior_attributes(rng, bot_type)
        vector = behavior_dict_to_vector(attrs, version=1, strict=True)
        if vector and validate_behavior_vector(vector):
            bot_vectors.append(vector)
    
    logger.info(
        "Generated evaluation dataset: clean=%d bot=%d",
        len(clean_vectors), len(bot_vectors)
    )
    
    return clean_vectors, bot_vectors


# =============================================================================
# Evaluation metrics
# =============================================================================

@dataclass
class EvaluationMetrics:
    """Evaluation metrics for behavior detector."""
    
    # Clean traffic metrics
    clean_samples: int
    clean_mean_score: float
    clean_median_score: float
    clean_p95_score: float
    clean_false_positives: int
    clean_fpr: float  # False positive rate
    
    # Bot traffic metrics
    bot_samples: int
    bot_mean_score: float
    bot_median_score: float
    bot_p05_score: float
    bot_detections: int
    bot_detection_rate: float
    
    # Overall
    total_samples: int
    duration_ms: float
    model_ready: bool
    
    # Pass/fail
    passed: bool
    failure_reasons: List[str] = field(default_factory=list)
    
    def to_dict(self) -> Dict[str, Any]:
        return {
            "clean": {
                "samples": self.clean_samples,
                "mean_score": round(self.clean_mean_score, 4),
                "median_score": round(self.clean_median_score, 4),
                "p95_score": round(self.clean_p95_score, 4),
                "false_positives": self.clean_false_positives,
                "fpr": round(self.clean_fpr, 4),
            },
            "bot": {
                "samples": self.bot_samples,
                "mean_score": round(self.bot_mean_score, 4),
                "median_score": round(self.bot_median_score, 4),
                "p05_score": round(self.bot_p05_score, 4),
                "detections": self.bot_detections,
                "detection_rate": round(self.bot_detection_rate, 4),
            },
            "total_samples": self.total_samples,
            "duration_ms": round(self.duration_ms, 2),
            "model_ready": self.model_ready,
            "passed": self.passed,
            "failure_reasons": self.failure_reasons,
        }


def evaluate_behavior_detector(
    detector: BehaviorDetector,
    clean_vectors: List[List[float]],
    bot_vectors: List[List[float]],
    *,
    max_clean_fpr: float = DEFAULT_MAX_CLEAN_FPR,
    min_bot_detection: float = DEFAULT_MIN_BOT_DETECTION,
    anomaly_threshold: float = 0.60,
) -> EvaluationMetrics:
    """
    Evaluate a trained behavior detector.
    
    Args:
        detector: Trained BehaviorDetector
        clean_vectors: Clean human-like behavior vectors
        bot_vectors: Suspicious bot-like behavior vectors
        max_clean_fpr: Maximum acceptable false positive rate on clean traffic
        min_bot_detection: Minimum acceptable detection rate on bot traffic
        anomaly_threshold: Score threshold for considering something anomalous
    
    Returns:
        EvaluationMetrics with pass/fail verdict
    """
    import time
    import statistics
    
    t0 = time.perf_counter()
    
    # Score clean samples
    clean_scores: List[float] = []
    for vector in clean_vectors:
        result = detector.score_one(vector)
        clean_scores.append(result.score)
    
    # Score bot samples
    bot_scores: List[float] = []
    for vector in bot_vectors:
        result = detector.score_one(vector)
        bot_scores.append(result.score)
    
    # Calculate clean metrics
    clean_false_positives = sum(1 for s in clean_scores if s >= anomaly_threshold)
    clean_fpr = clean_false_positives / len(clean_scores) if clean_scores else 0.0
    clean_mean = statistics.mean(clean_scores) if clean_scores else 0.0
    clean_median = statistics.median(clean_scores) if clean_scores else 0.0
    
    sorted_clean = sorted(clean_scores)
    clean_p95_idx = int(len(sorted_clean) * 0.95)
    clean_p95 = sorted_clean[clean_p95_idx] if sorted_clean else 0.0
    
    # Calculate bot metrics
    bot_detections = sum(1 for s in bot_scores if s >= anomaly_threshold)
    bot_detection_rate = bot_detections / len(bot_scores) if bot_scores else 0.0
    bot_mean = statistics.mean(bot_scores) if bot_scores else 0.0
    bot_median = statistics.median(bot_scores) if bot_scores else 0.0
    
    sorted_bot = sorted(bot_scores)
    bot_p05_idx = int(len(sorted_bot) * 0.05)
    bot_p05 = sorted_bot[bot_p05_idx] if sorted_bot else 0.0
    
    # Determine pass/fail
    failure_reasons: List[str] = []
    
    if not detector.is_ready():
        failure_reasons.append("model_not_ready")
    
    if clean_fpr > max_clean_fpr:
        failure_reasons.append(
            f"clean_fpr_too_high_{clean_fpr:.3f}_max_{max_clean_fpr:.3f}"
        )
    
    if bot_detection_rate < min_bot_detection:
        failure_reasons.append(
            f"bot_detection_too_low_{bot_detection_rate:.3f}_min_{min_bot_detection:.3f}"
        )
    
    if len(clean_scores) < 50:
        failure_reasons.append("insufficient_clean_samples")
    
    if len(bot_scores) < 20:
        failure_reasons.append("insufficient_bot_samples")
    
    passed = len(failure_reasons) == 0
    
    elapsed_ms = (time.perf_counter() - t0) * 1000
    
    metrics = EvaluationMetrics(
        clean_samples=len(clean_scores),
        clean_mean_score=clean_mean,
        clean_median_score=clean_median,
        clean_p95_score=clean_p95,
        clean_false_positives=clean_false_positives,
        clean_fpr=clean_fpr,
        bot_samples=len(bot_scores),
        bot_mean_score=bot_mean,
        bot_median_score=bot_median,
        bot_p05_score=bot_p05,
        bot_detections=bot_detections,
        bot_detection_rate=bot_detection_rate,
        total_samples=len(clean_scores) + len(bot_scores),
        duration_ms=elapsed_ms,
        model_ready=detector.is_ready(),
        passed=passed,
        failure_reasons=failure_reasons,
    )
    
    logger.info(
        "Evaluation complete org=%s passed=%s clean_fpr=%.3f bot_detection=%.3f",
        detector.org_id, passed, clean_fpr, bot_detection_rate
    )
    
    if not passed:
        logger.warning(
            "Evaluation failed org=%s reasons=%s",
            detector.org_id, failure_reasons
        )
    
    return metrics


__all__ = [
    "DEFAULT_EVAL_CLEAN_SAMPLES",
    "DEFAULT_EVAL_BOT_SAMPLES",
    "DEFAULT_MAX_CLEAN_FPR",
    "DEFAULT_MIN_BOT_DETECTION",
    "generate_suspicious_bot_behavior_attributes",
    "generate_evaluation_dataset",
    "EvaluationMetrics",
    "evaluate_behavior_detector",
]
