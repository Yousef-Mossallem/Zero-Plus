# tests/test_behavior_features.py
# ============================================================
# Zero Plus — AI Service
# Step 79 Tests — Behavior Feature Vector
# ============================================================

import math
import pytest
from app.features.behavior_features import (
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    BEHAVIOR_VECTOR_LENGTH,
    behavior_dict_to_vector,
    validate_behavior_vector,
    get_feature_names,
    get_schema_version,
    get_vector_length,
)


class TestBehaviorFeatureVector:
    """Test behavior feature vectorization (Step 79)."""
    
    def test_schema_version_is_defined(self):
        """Schema version must be explicitly defined."""
        assert BEHAVIOR_FEATURE_SCHEMA_VERSION == 1
        assert get_schema_version() == 1
    
    def test_vector_length_is_fixed(self):
        """Vector length must be fixed and match feature count."""
        assert BEHAVIOR_VECTOR_LENGTH == 31
        assert get_vector_length() == 31
        assert len(get_feature_names()) == 31
    
    def test_feature_order_is_stable(self):
        """Feature order must be deterministic."""
        names1 = get_feature_names()
        names2 = get_feature_names()
        assert names1 == names2
        
        # First and last features must be in expected positions
        assert names1[0] == "pointerSpeedMeanPxPerSec"
        assert names1[-1] == "summaryIntegrity"
    
    def test_empty_dict_produces_neutral_vector(self):
        """Empty attributes dict should produce a valid neutral vector."""
        vec = behavior_dict_to_vector({}, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert all(isinstance(v, float) for v in vec)
        assert validate_behavior_vector(vec)
    
    def test_full_valid_attributes(self):
        """Full valid attributes dict should produce correct vector."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 150.0,
            "pointerSpeedVariance": 500.0,
            "pointerStraightLineRatio": 0.75,
            "pointerDirectionChangeRate": 5.0,
            "pointerStopCount": 3.0,
            "pointerStopDurationVariance": 1000.0,
            "pointerSampleIntervalVariability": 0.2,
            "clickIntervalMs": 500.0,
            "clickIntervalVariabilityMs": 100.0,
            "clicksPerPage": 5.0,
            "rageClickCountPerPage": 0.0,
            "movementBeforeClickRatio": 0.9,
            "scrollDepthPercent": 80.0,
            "scrollSpeedPercentPerSec": 25.0,
            "scrollSpeedVariability": 0.3,
            "scrollMechanicalPatternScore": 0.1,
            "dwellMs": 5000.0,
            "dwellMinMs": 1000.0,
            "dwellMaxMs": 10000.0,
            "dwellVarianceMs": 2000.0,
            "shortDwellRatio": 0.2,
            "identicalDwellCount": 1.0,
            "pageNavigationsPerMinute": 3.0,
            "pageViewIntervalMs": 20000.0,
            "eventsPerBatch": 50.0,
            "longPauseCountPerSession": 2.0,
            "distinctPageCount": 5.0,
            "batchDurationMs": 60000.0,
            "timestampOrderViolations": 0.0,
            "observationsPerSecond": 10.0,
            "summaryIntegrity": 1.0,
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert vec[0] == 150.0  # First feature
        assert vec[-1] == 1.0   # Last feature (summaryIntegrity)
        assert validate_behavior_vector(vec)
    
    def test_missing_features_get_neutral_values(self):
        """Missing features should be filled with neutral values (typically 0.0)."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 100.0,
            # All other features missing
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert vec[0] == 100.0
        # Most missing features should be 0.0
        assert vec[1] == 0.0  # pointerSpeedVariance
        assert validate_behavior_vector(vec)
    
    def test_nan_values_replaced_with_neutral(self):
        """NaN values should be replaced with neutral values."""
        attrs = {
            "pointerSpeedMeanPxPerSec": float('nan'),
            "clickIntervalMs": 500.0,
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert not math.isnan(vec[0])  # NaN replaced
        assert vec[0] == 0.0  # neutral value
        assert validate_behavior_vector(vec)
    
    def test_infinity_values_replaced_with_neutral(self):
        """Infinity values should be replaced with neutral values."""
        attrs = {
            "pointerSpeedMeanPxPerSec": float('inf'),
            "clickIntervalMs": float('-inf'),
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert not math.isinf(vec[0])
        assert not math.isinf(vec[7])  # clickIntervalMs position
        assert validate_behavior_vector(vec)
    
    def test_none_values_treated_as_missing(self):
        """None values should be treated as missing and get neutral value."""
        attrs = {
            "pointerSpeedMeanPxPerSec": None,
            "clickIntervalMs": 500.0,
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert vec[0] == 0.0  # None → neutral
        assert validate_behavior_vector(vec)
    
    def test_values_clamped_to_bounds(self):
        """Extreme values should be clamped to defined bounds."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 999999.0,  # Way above max
            "pointerStraightLineRatio": 5.0,       # Above 1.0 max
            "scrollDepthPercent": -50.0,           # Below 0.0 min
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        # Values should be clamped
        assert vec[0] <= 5000.0  # Max for pointerSpeedMeanPxPerSec
        assert 0.0 <= vec[2] <= 1.0  # pointerStraightLineRatio
        assert vec[12] >= 0.0  # scrollDepthPercent
        assert validate_behavior_vector(vec)
    
    def test_deterministic_output(self):
        """Same input should always produce the same vector."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 150.0,
            "clickIntervalMs": 500.0,
            "dwellMs": 5000.0,
        }
        
        vec1 = behavior_dict_to_vector(attrs, version=1)
        vec2 = behavior_dict_to_vector(attrs, version=1)
        
        assert vec1 is not None
        assert vec2 is not None
        assert vec1 == vec2
    
    def test_unknown_version_strict_mode(self):
        """Unknown feature version should return None in strict mode."""
        attrs = {"pointerSpeedMeanPxPerSec": 150.0}
        
        vec = behavior_dict_to_vector(attrs, version=999, strict=True)
        assert vec is None
    
    def test_unknown_version_non_strict_mode(self):
        """Unknown feature version should still attempt conversion in non-strict mode."""
        attrs = {"pointerSpeedMeanPxPerSec": 150.0}
        
        vec = behavior_dict_to_vector(attrs, version=999, strict=False)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert validate_behavior_vector(vec)
    
    def test_validate_behavior_vector_accepts_valid(self):
        """validate_behavior_vector should accept valid vectors."""
        vec = [0.0] * BEHAVIOR_VECTOR_LENGTH
        assert validate_behavior_vector(vec)
        
        vec = [float(i) for i in range(BEHAVIOR_VECTOR_LENGTH)]
        assert validate_behavior_vector(vec)
    
    def test_validate_behavior_vector_rejects_wrong_length(self):
        """validate_behavior_vector should reject wrong length."""
        vec = [0.0] * 10  # Too short
        assert not validate_behavior_vector(vec)
        
        vec = [0.0] * 100  # Too long
        assert not validate_behavior_vector(vec)
    
    def test_validate_behavior_vector_rejects_nan(self):
        """validate_behavior_vector should reject NaN."""
        vec = [0.0] * BEHAVIOR_VECTOR_LENGTH
        vec[0] = float('nan')
        assert not validate_behavior_vector(vec)
    
    def test_validate_behavior_vector_rejects_inf(self):
        """validate_behavior_vector should reject infinity."""
        vec = [0.0] * BEHAVIOR_VECTOR_LENGTH
        vec[0] = float('inf')
        assert not validate_behavior_vector(vec)
    
    def test_validate_behavior_vector_rejects_non_numeric(self):
        """validate_behavior_vector should reject non-numeric values."""
        vec = [0.0] * (BEHAVIOR_VECTOR_LENGTH - 1)
        vec.append("string")  # type: ignore
        assert not validate_behavior_vector(vec)
    
    def test_extra_unknown_attributes_ignored(self):
        """Unknown attributes should be silently ignored."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 150.0,
            "unknownFeature": 999.0,
            "anotherUnknown": "value",
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert validate_behavior_vector(vec)


class TestBehaviorVectorIntegration:
    """Integration tests for behavior feature extraction."""
    
    def test_full_pipeline_realistic_human(self):
        """Test realistic human behavior features."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 180.0,
            "pointerSpeedVariance": 800.0,
            "pointerStraightLineRatio": 0.65,
            "pointerDirectionChangeRate": 8.0,
            "clickIntervalMs": 1200.0,
            "clicksPerPage": 3.0,
            "scrollDepthPercent": 75.0,
            "scrollSpeedPercentPerSec": 20.0,
            "dwellMs": 8000.0,
            "pageNavigationsPerMinute": 2.5,
            "summaryIntegrity": 1.0,
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert validate_behavior_vector(vec)
        
        # Human behavior should have reasonable values
        assert vec[0] > 0.0  # Has pointer movement
        assert vec[-1] == 1.0  # Perfect integrity
    
    def test_full_pipeline_suspicious_bot(self):
        """Test suspicious bot-like behavior features."""
        attrs = {
            "pointerSpeedMeanPxPerSec": 0.0,  # No mouse movement
            "pointerSpeedVariance": 0.0,
            "pointerStraightLineRatio": 1.0,  # Perfectly straight
            "clickIntervalMs": 100.0,  # Very fast clicks
            "clicksPerPage": 50.0,  # Many clicks
            "rageClickCountPerPage": 10.0,  # Rage clicking
            "scrollDepthPercent": 100.0,  # Instant full scroll
            "scrollMechanicalPatternScore": 1.0,  # Perfect mechanical pattern
            "dwellMs": 50.0,  # Very short dwell
            "shortDwellRatio": 1.0,  # All short dwells
            "summaryIntegrity": 0.5,  # Lower integrity
        }
        
        vec = behavior_dict_to_vector(attrs, version=1)
        assert vec is not None
        assert len(vec) == BEHAVIOR_VECTOR_LENGTH
        assert validate_behavior_vector(vec)
        
        # Bot behavior characteristics should be preserved
        assert vec[0] == 0.0  # No pointer movement
        assert vec[10] == 10.0  # Rage clicks
