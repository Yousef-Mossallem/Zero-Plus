# app/features/behavior_features.py
# ============================================================
# Zero Plus — AI Service
# Step 79 — Behavior Feature Vector
#
# Purpose:
#   Convert behavior feature dictionary into a deterministic numerical vector
#   for the behavior anomaly detector.
#
# Requirements:
#   • Fixed feature order and vector length
#   • Explicit feature schema version
#   • Safe handling of missing/invalid/NaN/infinity values
#   • Deterministic output (same input → same vector)
#   • Privacy: NO raw IP, full UA, cookies, passwords, URLs, tokens
#
# Design:
#   Based on BEHAVIOR_ALLOWED_ATTRIBUTES from request.py Step 52.
#   Vector length = 36 (all defined behavior attributes).
#   Missing values = 0.0 (documented neutral).
#   Version = 1 (must match request schema version).
# ============================================================

from __future__ import annotations

import logging
import math
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger("zero-plus-ai.behavior_features")


# =============================================================================
# Feature Schema Version
# =============================================================================

BEHAVIOR_FEATURE_SCHEMA_VERSION = 1

# Must match the request schema version.
# Any change to feature ordering or meaning MUST increment this version.


# =============================================================================
# Feature Ordering (FIXED)
# =============================================================================

BEHAVIOR_FEATURE_ORDER: Tuple[str, ...] = (
    # Pointer movement features
    "pointerSpeedMeanPxPerSec",
    "pointerSpeedVariance",
    "pointerStraightLineRatio",
    "pointerDirectionChangeRate",
    "pointerStopCount",
    "pointerStopDurationVariance",
    "pointerSampleIntervalVariability",
    
    # Click features
    "clickIntervalMs",
    "clickIntervalVariabilityMs",
    "clicksPerPage",
    "rageClickCountPerPage",
    "movementBeforeClickRatio",
    
    # Scroll features
    "scrollDepthPercent",
    "scrollSpeedPercentPerSec",
    "scrollSpeedVariability",
    "scrollMechanicalPatternScore",
    
    # Dwell time features
    "dwellMs",
    "dwellMinMs",
    "dwellMaxMs",
    "dwellVarianceMs",
    "shortDwellRatio",
    "identicalDwellCount",
    
    # Navigation features
    "pageNavigationsPerMinute",
    "pageViewIntervalMs",
    "eventsPerBatch",
    "longPauseCountPerSession",
    "distinctPageCount",
    
    # Batch metadata
    "batchDurationMs",
    "timestampOrderViolations",
    "observationsPerSecond",
    "summaryIntegrity",
)

BEHAVIOR_VECTOR_LENGTH = len(BEHAVIOR_FEATURE_ORDER)

# Sanity check: must match the allowed attributes count
assert BEHAVIOR_VECTOR_LENGTH == 31, f"Expected 31 features, got {BEHAVIOR_VECTOR_LENGTH}"


# =============================================================================
# Feature Bounds & Normalization
# =============================================================================

# Define reasonable bounds for each feature to prevent extreme outliers
# Format: (min_value, max_value, neutral_value)
FEATURE_BOUNDS: Dict[str, Tuple[float, float, float]] = {
    # Pointer movement
    "pointerSpeedMeanPxPerSec": (0.0, 5000.0, 0.0),
    "pointerSpeedVariance": (0.0, 10000.0, 0.0),
    "pointerStraightLineRatio": (0.0, 1.0, 0.5),
    "pointerDirectionChangeRate": (0.0, 100.0, 0.0),
    "pointerStopCount": (0.0, 100.0, 0.0),
    "pointerStopDurationVariance": (0.0, 100000.0, 0.0),
    "pointerSampleIntervalVariability": (0.0, 1.0, 0.0),
    
    # Clicks
    "clickIntervalMs": (0.0, 60000.0, 0.0),
    "clickIntervalVariabilityMs": (0.0, 60000.0, 0.0),
    "clicksPerPage": (0.0, 100.0, 0.0),
    "rageClickCountPerPage": (0.0, 50.0, 0.0),
    "movementBeforeClickRatio": (0.0, 1.0, 0.0),
    
    # Scroll
    "scrollDepthPercent": (0.0, 100.0, 0.0),
    "scrollSpeedPercentPerSec": (0.0, 1000.0, 0.0),
    "scrollSpeedVariability": (0.0, 1.0, 0.0),
    "scrollMechanicalPatternScore": (0.0, 1.0, 0.0),
    
    # Dwell
    "dwellMs": (0.0, 3600000.0, 0.0),
    "dwellMinMs": (0.0, 3600000.0, 0.0),
    "dwellMaxMs": (0.0, 3600000.0, 0.0),
    "dwellVarianceMs": (0.0, 10000000.0, 0.0),
    "shortDwellRatio": (0.0, 1.0, 0.0),
    "identicalDwellCount": (0.0, 100.0, 0.0),
    
    # Navigation
    "pageNavigationsPerMinute": (0.0, 100.0, 0.0),
    "pageViewIntervalMs": (0.0, 3600000.0, 0.0),
    "eventsPerBatch": (0.0, 1000.0, 0.0),
    "longPauseCountPerSession": (0.0, 100.0, 0.0),
    "distinctPageCount": (0.0, 1000.0, 0.0),
    
    # Batch metadata
    "batchDurationMs": (0.0, 3600000.0, 0.0),
    "timestampOrderViolations": (0.0, 100.0, 0.0),
    "observationsPerSecond": (0.0, 1000.0, 0.0),
    "summaryIntegrity": (0.0, 1.0, 1.0),  # 1.0 = perfect integrity
}


# =============================================================================
# Vectorization
# =============================================================================

def behavior_dict_to_vector(
    attributes: Dict[str, float],
    *,
    version: Optional[int] = None,
    strict: bool = True,
) -> Optional[List[float]]:
    """
    Convert a behavior feature dictionary into a fixed-length numerical vector.
    
    Args:
        attributes: Behavior feature dictionary from BehaviorPayload.attributes
        version: Feature schema version (must match BEHAVIOR_FEATURE_SCHEMA_VERSION)
        strict: If True, reject unknown versions. If False, log warning and attempt conversion.
    
    Returns:
        List of floats with length BEHAVIOR_VECTOR_LENGTH, or None if version mismatch
        and strict=True.
    
    Features:
        • Fixed ordering defined by BEHAVIOR_FEATURE_ORDER
        • Missing features receive neutral value (typically 0.0)
        • Invalid values (NaN, infinity, None) replaced with neutral value
        • Values clamped to defined bounds
        • Deterministic output
    
    Privacy:
        Only accepts numerical behavior features. Never stores raw request data.
    """
    # Version check
    expected = BEHAVIOR_FEATURE_SCHEMA_VERSION
    actual = version if version is not None else expected
    
    if actual != expected:
        msg = f"Behavior feature version mismatch: expected={expected} actual={actual}"
        if strict:
            logger.warning(msg)
            return None
        else:
            logger.warning(f"{msg} — attempting conversion anyway (strict=False)")
    
    # Build vector in fixed order
    vector: List[float] = []
    
    for feature_name in BEHAVIOR_FEATURE_ORDER:
        raw_value = attributes.get(feature_name)
        
        # Get bounds for this feature
        bounds = FEATURE_BOUNDS.get(feature_name)
        if bounds is None:
            # Feature not in bounds dict — use default
            min_val, max_val, neutral = 0.0, 1e6, 0.0
            logger.debug(f"No bounds defined for feature {feature_name}, using defaults")
        else:
            min_val, max_val, neutral = bounds
        
        # Handle missing or invalid values
        if raw_value is None:
            final_value = neutral
        elif not isinstance(raw_value, (int, float)):
            logger.debug(f"Non-numeric value for {feature_name}: {type(raw_value).__name__}")
            final_value = neutral
        elif math.isnan(raw_value) or math.isinf(raw_value):
            logger.debug(f"NaN/Inf value for {feature_name}")
            final_value = neutral
        else:
            # Clamp to bounds
            final_value = max(min_val, min(max_val, float(raw_value)))
        
        vector.append(final_value)
    
    # Sanity check: vector length must match
    assert len(vector) == BEHAVIOR_VECTOR_LENGTH, \
        f"Vector length mismatch: expected {BEHAVIOR_VECTOR_LENGTH}, got {len(vector)}"
    
    return vector


def normalize_behavior_vector(vector: List[float]) -> List[float]:
    """
    Normalize a raw behavior vector into the [0, 1] range expected by the
    behavior anomaly model (HalfSpaceTrees).

    ``behavior_dict_to_vector`` keeps the documented raw/clamped feature
    meaning; this function is the single place where the model input range is
    applied, so values are never normalized twice. Every feature bound in
    ``FEATURE_BOUNDS`` has min >= 0 and max > min, so the transform is a
    monotonic min-max scaling; the result is clamped to [0, 1].

    Raises:
        ValueError: if the vector has the wrong length or non-finite values.
    """
    if not validate_behavior_vector(vector):
        raise ValueError("Invalid behavior vector for normalization")

    normalized: List[float] = []
    for feature_name, raw in zip(BEHAVIOR_FEATURE_ORDER, vector):
        bounds = FEATURE_BOUNDS.get(feature_name)
        if bounds is None:
            min_val, max_val = 0.0, 1.0
        else:
            min_val, max_val, _neutral = bounds
        span = max_val - min_val
        if span <= 0:
            scaled = 0.0
        else:
            scaled = (float(raw) - min_val) / span
        normalized.append(max(0.0, min(1.0, scaled)))
    return normalized


def validate_behavior_vector(vector: List[float]) -> bool:
    """
    Validate that a behavior vector has the correct length and contains only finite values.
    
    Args:
        vector: Feature vector to validate
    
    Returns:
        True if valid, False otherwise
    """
    if not isinstance(vector, list):
        return False
    
    if len(vector) != BEHAVIOR_VECTOR_LENGTH:
        return False
    
    for val in vector:
        if not isinstance(val, (int, float)):
            return False
        if math.isnan(val) or math.isinf(val):
            return False
    
    return True


def get_feature_names() -> List[str]:
    """
    Return the ordered list of behavior feature names.
    
    Useful for debugging and model introspection.
    """
    return list(BEHAVIOR_FEATURE_ORDER)


def get_schema_version() -> int:
    """Return the current behavior feature schema version."""
    return BEHAVIOR_FEATURE_SCHEMA_VERSION


def get_vector_length() -> int:
    """Return the fixed behavior vector length."""
    return BEHAVIOR_VECTOR_LENGTH


# =============================================================================
# Convenience: Extract from request
# =============================================================================

def extract_behavior_vector_from_request(
    request: Any,
    *,
    strict: bool = True,
) -> Optional[List[float]]:
    """
    Extract behavior vector from an AnalyzeRequest.
    
    Args:
        request: AnalyzeRequest instance with optional behavior payload
        strict: If True, reject version mismatches
    
    Returns:
        Behavior vector or None if behavior payload is missing or invalid
    """
    if not hasattr(request, 'behavior') or request.behavior is None:
        return None
    
    behavior = request.behavior
    
    if not hasattr(behavior, 'attributes'):
        logger.warning("Behavior payload missing attributes field")
        return None
    
    version = getattr(behavior, 'feature_version', None)
    
    return behavior_dict_to_vector(
        behavior.attributes,
        version=version,
        strict=strict,
    )


__all__ = [
    "BEHAVIOR_FEATURE_SCHEMA_VERSION",
    "BEHAVIOR_FEATURE_ORDER",
    "BEHAVIOR_VECTOR_LENGTH",
    "behavior_dict_to_vector",
    "normalize_behavior_vector",
    "validate_behavior_vector",
    "get_feature_names",
    "get_schema_version",
    "get_vector_length",
    "extract_behavior_vector_from_request",
]
