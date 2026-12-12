# tests/test_behavior_complete.py
# ============================================================
# Zero Plus — AI Service
# Comprehensive Behavior AI Service Integration Tests
#
# Tests complete behavior lifecycle:
#   • Base template training
#   • Organization-specific training
#   • Clean sample eligibility
#   • Bot evaluation
#   • Rollout modes (DISABLED/SHADOW/ACTIVE)
#   • Persistence and recovery
# ============================================================

import pytest
import tempfile
import time
from pathlib import Path

from app.config import Settings, get_settings
from app.features.behavior_features import behavior_dict_to_vector
from app.models.behavior_detector import build_behavior_detector
from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorTrainingStatus,
    BehaviorRolloutMode,
    BehaviorModelState,
)
from app.training.behavior_training import (
    is_eligible_for_behavior_training,
    generate_synthetic_clean_training_set,
    train_base_behavior_template,
    train_organization_behavior_model,
)
from app.training.behavior_evaluation import (
    generate_evaluation_dataset,
    evaluate_behavior_detector,
)
from app.schemas.request import (
    AnalyzeRequest,
    AnalysisPhase,
    HttpMethod,
    ChallengeOutcome,
    JsChallengeTelemetry,
    IpReputationPayload,
    BehaviorPayload,
)


class TestBehaviorLifecycleManagement:
    """Test behavior model lifecycle and rollout modes."""
    
    def test_lifecycle_state_creation(self):
        """Create behavior model state."""
        state = BehaviorModelState(org_id="test_org_001")
        
        assert state.org_id == "test_org_001"
        assert state.training_status == BehaviorTrainingStatus.NONE
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED
        assert state.n_samples == 0
        assert not state.evaluated
        assert not state.evaluation_passed
    
    def test_lifecycle_state_serialization(self):
        """State should serialize and deserialize correctly."""
        state1 = BehaviorModelState(
            org_id="test_org_002",
            training_status=BehaviorTrainingStatus.READY,
            n_samples=150,
            evaluated=True,
            evaluation_passed=True,
        )
        
        # Serialize
        data = state1.to_dict()
        
        # Deserialize
        state2 = BehaviorModelState.from_dict(data)
        
        assert state2.org_id == "test_org_002"
        assert state2.training_status == BehaviorTrainingStatus.READY
        assert state2.n_samples == 150
        assert state2.evaluated
        assert state2.evaluation_passed
    
    def test_activation_validation(self):
        """Activation should require training + evaluation."""
        state = BehaviorModelState(org_id="test_org_003")
        
        # Cannot activate without training
        can_activate, reason = state.is_ready_for_activation()
        assert not can_activate
        assert "training_status" in reason
        
        # Train
        state.mark_training_completed(100)
        can_activate, reason = state.is_ready_for_activation()
        assert not can_activate
        assert "not_evaluated" in reason
        
        # Evaluate but fail
        state.mark_evaluation_completed(passed=False)
        can_activate, reason = state.is_ready_for_activation()
        assert not can_activate
        assert "evaluation_failed" in reason
        
        # Evaluate and pass
        state.mark_evaluation_completed(passed=True)
        can_activate, reason = state.is_ready_for_activation()
        assert can_activate
        assert reason is None
    
    def test_activation_success(self):
        """Successful activation flow."""
        state = BehaviorModelState(org_id="test_org_004")
        
        state.mark_training_completed(100)
        state.mark_evaluation_completed(passed=True)
        
        success, reason = state.activate()
        assert success
        assert reason is None
        assert state.rollout_mode == BehaviorRolloutMode.ACTIVE
        assert state.activated_at is not None
    
    def test_rollout_mode_transitions(self):
        """Rollout mode should be reversible."""
        state = BehaviorModelState(org_id="test_org_005")
        
        # Start DISABLED
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED
        
        # To SHADOW
        state.set_shadow()
        assert state.rollout_mode == BehaviorRolloutMode.SHADOW
        
        # To ACTIVE (requires validation)
        state.mark_training_completed(100)
        state.mark_evaluation_completed(passed=True)
        success, _ = state.activate()
        assert success
        assert state.rollout_mode == BehaviorRolloutMode.ACTIVE
        
        # Back to SHADOW
        state.set_shadow()
        assert state.rollout_mode == BehaviorRolloutMode.SHADOW
        
        # To DISABLED
        state.disable()
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED


class TestCleanSampleEligibility:
    """Test clean sample eligibility filtering."""
    
    def test_valid_clean_request_is_eligible(self):
        """Normal clean request should be eligible."""
        req = AnalyzeRequest(
            phase=AnalysisPhase.PRE_DECISION,
            org_id="test_org",
            request_id="req_001",
            session_id="sess_001",
            ip="192.168.1.1",
            path="/home",
            method=HttpMethod.GET,
            user_agent="Mozilla/5.0",
            behavior=BehaviorPayload(
                feature_version=1,
                attributes={
                    "pointerSpeedMeanPxPerSec": 150.0,
                    "clickIntervalMs": 500.0,
                },
                confidence=0.9,
                batch_number=1,
                device_type="mouse",
            ),
        )
        
        eligible, reason = is_eligible_for_behavior_training(req)
        assert eligible
        assert reason is None
    
    def test_js_challenge_failed_not_eligible(self):
        """Failed JS challenge should be excluded."""
        req = AnalyzeRequest(
            phase=AnalysisPhase.PRE_DECISION,
            org_id="test_org",
            request_id="req_002",
            session_id="sess_002",
            ip="192.168.1.2",
            path="/home",
            method=HttpMethod.GET,
            user_agent="Mozilla/5.0",
            behavior=BehaviorPayload(
                feature_version=1,
                attributes={"pointerSpeedMeanPxPerSec": 150.0},
                confidence=0.8,
                batch_number=1,
                device_type="mouse",
            ),
            js_challenge=JsChallengeTelemetry(
                challenged=True,
                outcome=ChallengeOutcome.FAILED,
            ),
        )
        
        eligible, reason = is_eligible_for_behavior_training(req)
        assert not eligible
        assert "js_challenge_failed" in reason
    
    def test_known_attacker_ip_not_eligible(self):
        """Known attacker IP should be excluded."""
        req = AnalyzeRequest(
            phase=AnalysisPhase.PRE_DECISION,
            org_id="test_org",
            request_id="req_003",
            session_id="sess_003",
            ip="1.2.3.4",
            path="/home",
            method=HttpMethod.GET,
            user_agent="Mozilla/5.0",
            behavior=BehaviorPayload(
                feature_version=1,
                attributes={"pointerSpeedMeanPxPerSec": 150.0},
                confidence=0.7,
                batch_number=1,
                device_type="mouse",
            ),
            ip_reputation=IpReputationPayload(
                is_known_attacker=True,
            ),
        )
        
        eligible, reason = is_eligible_for_behavior_training(req)
        assert not eligible
        assert "known_attacker_ip" in reason
    
    def test_high_anomaly_score_not_eligible(self):
        """High anomaly score should be excluded."""
        req = AnalyzeRequest(
            phase=AnalysisPhase.PRE_DECISION,
            org_id="test_org",
            request_id="req_004",
            session_id="sess_004",
            ip="192.168.1.4",
            path="/home",
            method=HttpMethod.GET,
            user_agent="Mozilla/5.0",
            behavior=BehaviorPayload(
                feature_version=1,
                attributes={"pointerSpeedMeanPxPerSec": 150.0},
                confidence=0.85,
                batch_number=1,
                device_type="mouse",
            ),
        )
        
        eligible, reason = is_eligible_for_behavior_training(
            req,
            anomaly_score=0.85,
        )
        assert not eligible
        assert "high_anomaly_score" in reason


class TestBaseTemplateTraining:
    """Test base behavior template training."""
    
    def test_generate_synthetic_clean_dataset(self):
        """Generate synthetic clean training set."""
        vectors = generate_synthetic_clean_training_set(
            n_samples=100,
            seed="test_base",
        )
        
        assert len(vectors) >= 90  # Allow some generation failures
        assert all(len(v) == 31 for v in vectors)
        assert all(isinstance(x, float) for v in vectors for x in v)
    
    def test_synthetic_dataset_deterministic(self):
        """Same seed should produce same dataset."""
        vectors1 = generate_synthetic_clean_training_set(
            n_samples=50,
            seed="test_deterministic",
        )
        
        vectors2 = generate_synthetic_clean_training_set(
            n_samples=50,
            seed="test_deterministic",
        )
        
        assert len(vectors1) == len(vectors2)
        assert vectors1 == vectors2
    
    def test_base_template_training_success(self):
        """Train base template successfully."""
        result = train_base_behavior_template(
            size="small",  # 400 samples
            seed="test_base_template",
            force=True,
        )
        
        assert result.success
        assert result.n_samples >= 350  # Allow some margin
        assert result.duration_ms > 0
        assert result.error is None
    
    def test_base_template_training_invalid_size(self):
        """Invalid size should fail gracefully."""
        result = train_base_behavior_template(
            size="invalid",
            seed="test_invalid",
        )
        
        assert not result.success
        assert "invalid_size" in result.error


class TestOrganizationTraining:
    """Test organization-specific training."""
    
    def test_train_org_with_sufficient_samples(self):
        """Train org model with enough samples."""
        # Generate eligible vectors
        vectors = generate_synthetic_clean_training_set(
            n_samples=120,
            seed="test_org_train",
        )
        
        result = train_organization_behavior_model(
            org_id="test_org_006",
            eligible_vectors=vectors,
            min_samples=100,
        )
        
        assert result.success
        assert result.n_samples >= 100
        assert result.model_ready
        assert result.error is None
    
    def test_train_org_insufficient_samples(self):
        """Training with too few samples should fail."""
        vectors = generate_synthetic_clean_training_set(
            n_samples=50,
            seed="test_org_insufficient",
        )
        
        result = train_organization_behavior_model(
            org_id="test_org_007",
            eligible_vectors=vectors,
            min_samples=100,
        )
        
        assert not result.success
        assert "insufficient_samples" in result.error
        assert not result.model_ready


class TestBotEvaluation:
    """Test bot persona evaluation."""
    
    def test_generate_evaluation_dataset(self):
        """Generate evaluation dataset with clean and bot samples."""
        clean_vectors, bot_vectors = generate_evaluation_dataset(
            n_clean=100,
            n_bot=50,
            seed="test_eval",
        )
        
        assert len(clean_vectors) >= 90
        assert len(bot_vectors) >= 45
        assert all(len(v) == 31 for v in clean_vectors)
        assert all(len(v) == 31 for v in bot_vectors)
    
    def test_evaluation_deterministic(self):
        """Same seed should produce same evaluation dataset."""
        clean1, bot1 = generate_evaluation_dataset(
            n_clean=50,
            n_bot=25,
            seed="test_eval_det",
        )
        
        clean2, bot2 = generate_evaluation_dataset(
            n_clean=50,
            n_bot=25,
            seed="test_eval_det",
        )
        
        assert clean1 == clean2
        assert bot1 == bot2
    
    def test_evaluate_trained_detector(self):
        """Evaluate a trained detector."""
        # Train detector
        training_vectors = generate_synthetic_clean_training_set(
            n_samples=150,
            seed="test_eval_train",
        )
        
        detector = build_behavior_detector("test_org_eval_001")
        for vector in training_vectors:
            detector.learn_one(vector)
        
        assert detector.is_ready()
        
        # Generate evaluation dataset (different seed!)
        clean_vectors, bot_vectors = generate_evaluation_dataset(
            n_clean=100,
            n_bot=50,
            seed="test_eval_dataset",  # Different from training
        )
        
        # Evaluate
        metrics = evaluate_behavior_detector(
            detector=detector,
            clean_vectors=clean_vectors,
            bot_vectors=bot_vectors,
            max_clean_fpr=0.20,  # Allow 20% FPR for synthetic testing
            min_bot_detection=0.40,  # Require 40% bot detection
        )
        
        assert metrics.clean_samples >= 90
        assert metrics.bot_samples >= 45
        assert 0.0 <= metrics.clean_fpr <= 1.0
        assert 0.0 <= metrics.bot_detection_rate <= 1.0
        assert metrics.model_ready
        
        # Evaluation may pass or fail depending on random initialization
        # but it should complete without errors
        assert metrics.total_samples > 0
        assert metrics.duration_ms > 0


class TestPersistenceAndRecovery:
    """Test model persistence and recovery."""
    
    def test_detector_roundtrip_persistence(self):
        """Train, save, load, verify."""
        # Train
        vectors = generate_synthetic_clean_training_set(
            n_samples=100,
            seed="test_persistence",
        )
        
        detector1 = build_behavior_detector("test_org_persist_001", seed=42)
        for vector in vectors:
            detector1.learn_one(vector)
        
        assert detector1.is_ready()
        
        # Serialize
        data = detector1.to_dict()
        
        # Deserialize
        from app.models.behavior_detector import BehaviorDetector
        detector2 = BehaviorDetector.from_dict(data)
        
        # Verify
        assert detector2.org_id == detector1.org_id
        assert detector2.n_learned == detector1.n_learned
        assert detector2.is_ready()
        
        # Score should be similar (not identical due to River's internals)
        test_vector = vectors[0]
        score1 = detector1.score_one(test_vector)
        score2 = detector2.score_one(test_vector)
        
        assert score1.ready
        assert score2.ready
        # Scores may differ slightly but should be in same ballpark
        assert abs(score1.score - score2.score) < 0.5


class TestTenantIsolation:
    """Test per-organization isolation."""
    
    def test_independent_org_models(self):
        """Different orgs have independent models."""
        vectors_a = generate_synthetic_clean_training_set(
            n_samples=60,
            seed="org_a_data",
        )
        
        vectors_b = generate_synthetic_clean_training_set(
            n_samples=80,
            seed="org_b_data",
        )
        
        # Train org A
        detector_a = build_behavior_detector("test_org_a")
        for vector in vectors_a:
            detector_a.learn_one(vector)
        
        # Train org B
        detector_b = build_behavior_detector("test_org_b")
        for vector in vectors_b:
            detector_b.learn_one(vector)
        
        assert detector_a.org_id == "test_org_a"
        assert detector_b.org_id == "test_org_b"
        assert detector_a.n_learned == len(vectors_a)
        assert detector_b.n_learned == len(vectors_b)
        
        # Models are independent
        assert detector_a.is_ready()
        assert detector_b.is_ready()


class TestEndToEndWorkflow:
    """Test complete end-to-end workflow."""
    
    def test_complete_lifecycle(self):
        """
        Complete workflow:
        1. Train base template
        2. Train organization model
        3. Evaluate model
        4. Check lifecycle state
        5. Attempt activation
        """
        # Step 1: Base template (small for speed)
        base_result = train_base_behavior_template(
            size="small",
            seed="e2e_base",
            force=True,
        )
        
        assert base_result.success
        
        # Step 2: Organization training
        org_vectors = generate_synthetic_clean_training_set(
            n_samples=120,
            seed="e2e_org",
        )
        
        org_result = train_organization_behavior_model(
            org_id="test_org_e2e",
            eligible_vectors=org_vectors,
            min_samples=100,
        )
        
        assert org_result.success
        assert org_result.model_ready
        
        # Step 3: Evaluation
        # Train actual detector for evaluation
        detector = build_behavior_detector("test_org_e2e")
        for vector in org_vectors:
            detector.learn_one(vector)
        
        clean_eval, bot_eval = generate_evaluation_dataset(
            n_clean=100,
            n_bot=50,
            seed="e2e_eval",
        )
        
        metrics = evaluate_behavior_detector(
            detector=detector,
            clean_vectors=clean_eval,
            bot_vectors=bot_eval,
            max_clean_fpr=0.25,
            min_bot_detection=0.35,
        )
        
        assert metrics.clean_samples >= 90
        assert metrics.bot_samples >= 45
        
        # Step 4: Lifecycle state
        state = BehaviorModelState(org_id="test_org_e2e")
        state.mark_training_completed(org_result.n_samples)
        state.mark_evaluation_completed(
            passed=metrics.passed,
            metrics=metrics.to_dict(),
        )
        
        # Step 5: Activation (if evaluation passed)
        if metrics.passed:
            success, reason = state.activate()
            assert success
            assert state.rollout_mode == BehaviorRolloutMode.ACTIVE
        else:
            # Should not be able to activate
            success, reason = state.activate()
            assert not success


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
