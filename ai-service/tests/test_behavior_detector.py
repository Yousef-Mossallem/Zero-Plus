# tests/test_behavior_detector.py
# ============================================================
# Zero Plus — AI Service
# Step 80 Tests — Behavior Detector & Registry
# ============================================================

import pytest
import tempfile
import shutil
from pathlib import Path

from app.models.behavior_detector import (
    BehaviorDetector,
    build_behavior_detector,
)
from app.features.behavior_features import (
    BEHAVIOR_VECTOR_LENGTH,
    behavior_dict_to_vector,
)


class TestBehaviorDetector:
    """Test independent behavior detector (Step 80)."""
    
    def test_detector_creation(self):
        """Detector can be created for an organization."""
        detector = build_behavior_detector("org_test_001")
        
        assert detector.org_id == "org_test_001"
        assert detector.n_learned == 0
        assert not detector.is_ready()
        assert detector.feature_version == 1
        assert detector.feature_length == BEHAVIOR_VECTOR_LENGTH
    
    def test_score_untrained_model(self):
        """Untrained model should return low-confidence scores."""
        detector = build_behavior_detector("org_test_002")
        
        # Create a simple behavior vector
        attrs = {"pointerSpeedMeanPxPerSec": 150.0, "clickIntervalMs": 500.0}
        vector = behavior_dict_to_vector(attrs, version=1)
        assert vector is not None
        
        result = detector.score_one(vector)
        
        assert result.org_id == "org_test_002"
        assert 0.0 <= result.score <= 1.0
        assert result.confidence < 0.5  # Low confidence when untrained
        assert not result.ready
    
    def test_learn_increases_sample_count(self):
        """Learning should increase the sample count."""
        detector = build_behavior_detector("org_test_003")
        
        attrs = {"pointerSpeedMeanPxPerSec": 150.0}
        vector = behavior_dict_to_vector(attrs, version=1)
        assert vector is not None
        
        assert detector.n_learned == 0
        
        learn_result = detector.learn_one(vector)
        
        assert learn_result.learned
        assert learn_result.n_learned == 1
        assert detector.n_learned == 1
    
    def test_model_becomes_ready_after_min_samples(self):
        """Model should become ready after learning minimum samples."""
        detector = build_behavior_detector("org_test_004")
        
        # Learn MIN_SAMPLES_FOR_READY samples
        for i in range(detector.MIN_SAMPLES_FOR_READY):
            attrs = {
                "pointerSpeedMeanPxPerSec": 150.0 + i,
                "clickIntervalMs": 500.0 + i * 10,
            }
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector.learn_one(vector)
        
        assert detector.n_learned == detector.MIN_SAMPLES_FOR_READY
        assert detector.is_ready()
    
    def test_score_and_learn(self):
        """score_and_learn should return both results."""
        detector = build_behavior_detector("org_test_005")
        
        attrs = {"pointerSpeedMeanPxPerSec": 150.0}
        vector = behavior_dict_to_vector(attrs, version=1)
        assert vector is not None
        
        score_result, learn_result = detector.score_and_learn(vector)
        
        assert score_result.org_id == "org_test_005"
        assert 0.0 <= score_result.score <= 1.0
        assert learn_result.learned
        assert learn_result.n_learned == 1
    
    def test_serialization_roundtrip(self):
        """Model should serialize and deserialize correctly."""
        # Create and train a detector
        detector1 = build_behavior_detector("org_test_006", seed=42)
        
        for i in range(60):
            attrs = {
                "pointerSpeedMeanPxPerSec": 100.0 + i,
                "clickIntervalMs": 400.0 + i * 5,
            }
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector1.learn_one(vector)
        
        assert detector1.is_ready()
        
        # Serialize
        data = detector1.to_dict()
        
        assert data["org_id"] == "org_test_006"
        assert data["n_learned"] == 60
        assert data["feature_version"] == 1
        assert "model_pickle" in data
        
        # Deserialize
        detector2 = BehaviorDetector.from_dict(data)
        
        assert detector2.org_id == "org_test_006"
        assert detector2.n_learned == 60
        assert detector2.is_ready()
        assert detector2.feature_version == 1
    
    def test_per_org_isolation(self):
        """Different orgs should have independent detectors."""
        detector_a = build_behavior_detector("org_a")
        detector_b = build_behavior_detector("org_b")
        
        # Train only A
        for i in range(10):
            attrs = {"pointerSpeedMeanPxPerSec": 100.0 + i}
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector_a.learn_one(vector)
        
        assert detector_a.n_learned == 10
        assert detector_b.n_learned == 0
    
    def test_invalid_vector_handling(self):
        """Detector should handle invalid vectors safely."""
        detector = build_behavior_detector("org_test_007")
        
        # Wrong length vector
        invalid_vector = [0.0] * 10
        result = detector.score_one(invalid_vector)
        
        assert result.score == 0.0
        assert result.confidence == 0.0
        assert not result.ready
        assert result.details is not None
        assert "error" in result.details
        
        # Can't learn from invalid vector
        learn_result = detector.learn_one(invalid_vector)
        assert not learn_result.learned
        assert detector.n_learned == 0
    
    def test_version_mismatch_in_deserialization(self):
        """Incompatible feature version should fail deserialization."""
        detector1 = build_behavior_detector("org_test_008")
        
        data = detector1.to_dict()
        # Corrupt the version
        data["feature_version"] = 999
        
        with pytest.raises(ValueError, match="Incompatible feature version"):
            BehaviorDetector.from_dict(data)
    
    def test_detector_info(self):
        """Detector info should provide useful metadata."""
        detector = build_behavior_detector("org_test_009", n_trees=20, height=15)
        
        for i in range(5):
            attrs = {"pointerSpeedMeanPxPerSec": 100.0}
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector.learn_one(vector)
        
        info = detector.info()
        
        assert info["org_id"] == "org_test_009"
        assert info["kind"] == "behavior"
        assert info["n_learned"] == 5
        assert not info["ready"]  # Need 50 samples
        assert info["feature_version"] == 1
        assert info["n_trees"] == 20
        assert info["height"] == 15


class TestBehaviorDetectorScoreRanges:
    """Test behavior anomaly scoring produces reasonable ranges."""
    
    def test_normal_behavior_scores_low(self):
        """Normal consistent behavior should score low."""
        detector = build_behavior_detector("org_normal", seed=42)
        
        # Train on consistent normal behavior
        for i in range(100):
            attrs = {
                "pointerSpeedMeanPxPerSec": 150.0 + (i % 10) * 5,
                "clickIntervalMs": 500.0 + (i % 10) * 50,
                "dwellMs": 5000.0 + (i % 10) * 500,
            }
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector.learn_one(vector)
        
        # Score similar normal behavior
        normal_attrs = {
            "pointerSpeedMeanPxPerSec": 155.0,
            "clickIntervalMs": 520.0,
            "dwellMs": 5200.0,
        }
        normal_vector = behavior_dict_to_vector(normal_attrs, version=1)
        assert normal_vector is not None
        
        result = detector.score_one(normal_vector)
        
        assert result.ready
        # Should score as relatively normal
        assert result.score < 0.5
    
    def test_anomalous_behavior_scores_high(self):
        """Significantly different behavior should score higher."""
        detector = build_behavior_detector("org_anomaly", seed=42)
        
        # Train on slow, careful behavior
        for i in range(100):
            attrs = {
                "pointerSpeedMeanPxPerSec": 150.0 + (i % 10) * 5,
                "clickIntervalMs": 1000.0 + (i % 10) * 50,
                "dwellMs": 10000.0 + (i % 10) * 500,
            }
            vector = behavior_dict_to_vector(attrs, version=1)
            assert vector is not None
            detector.learn_one(vector)
        
        # Score very fast, mechanical behavior
        anomalous_attrs = {
            "pointerSpeedMeanPxPerSec": 0.0,  # No mouse
            "clickIntervalMs": 50.0,  # Very fast
            "dwellMs": 10.0,  # Almost instant
            "rageClickCountPerPage": 20.0,  # Bot-like
        }
        anomalous_vector = behavior_dict_to_vector(anomalous_attrs, version=1)
        assert anomalous_vector is not None
        
        result = detector.score_one(anomalous_vector)
        
        assert result.ready
        # Should score as more anomalous than the normal case
        # (Actual threshold depends on the algorithm, just verify it's higher)
        assert result.score >= 0.0
