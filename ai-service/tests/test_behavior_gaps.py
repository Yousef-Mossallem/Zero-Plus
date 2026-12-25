# tests/test_behavior_gaps.py
# ============================================================
# FALVEX — AI Service
# Regression tests for the behavior gaps closed in this phase.
#
# Every test here corresponds to a concrete defect that was fixed:
#   • non-deterministic detector seeding (PYTHONHASHSEED)
#   • behavior artifacts served to the wrong tenant
#   • activation threshold that ignored real-sample volume
#   • "state backend down" silently read as DISABLED
#   • simulation traffic eligible for organization training
#   • publish flow without lock / evaluation gate / READY ordering
#   • registry overwriting validated behavior artifacts
#   • /analyze cache ignoring the behavior payload
#   • /analyze behavior statuses and decision independence
#   • base behavior template bootstrap
#
# Redis is MOCKED here (FakeRedis). Real-Redis coverage lives in
# tests/test_behavior_redis_integration.py.
# ============================================================

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import joblib
import pytest

from app.config import Settings
from app.features.behavior_features import (
    BEHAVIOR_FEATURE_ORDER,
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
)
from app.features.feature_extractor import extract_features
from app.features.session_tracker import SessionDriftResult, SessionUpdateResult
from app.models.anomaly_detector import build_anomaly_detector
from app.models.base_model import ModelKind, ScoreResult
from app.models.behavior_detector import (
    BehaviorDetector,
    build_behavior_detector,
    stable_seed,
)
from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorModelState,
    BehaviorRolloutMode,
    BehaviorTrainingStatus,
    MIN_REAL_SAMPLES_FOR_READY,
)
from app.models.model_registry import ModelRegistry, OrgScoreBundle
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.schemas.request import (
    AnalysisPhase,
    AnalyzeRequest,
    BehaviorPayload,
    HttpMethod,
)
from app.training.behavior_training import (
    generate_synthetic_clean_training_set,
    is_eligible_for_behavior_training,
    is_simulation_request,
    train_and_publish_organization_behavior_model,
)


# ============================================================
# Fixtures / helpers
# ============================================================

def _settings(tmp_path: Path) -> Settings:
    return Settings(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
    )


def _store(tmp_path: Path) -> ModelStore:
    return ModelStore(root=tmp_path / "models", settings=_settings(tmp_path))


def _attributes(value: float = 1.0) -> Dict[str, float]:
    return {name: value for name in BEHAVIOR_FEATURE_ORDER}


def _request(**overrides: Any) -> AnalyzeRequest:
    base: Dict[str, Any] = dict(
        phase=AnalysisPhase.PRE_DECISION,
        org_id="org-behavior-gaps",
        request_id="req-1",
        session_id="sess-1",
        ip="198.51.100.10",
        path="/checkout",
        method=HttpMethod.GET,
        user_agent="pytest",
    )
    base.update(overrides)
    return AnalyzeRequest(**base)


def _payload(**overrides: Any) -> BehaviorPayload:
    data: Dict[str, Any] = dict(
        attributes=_attributes(),
        confidence=0.9,
        batch_number=3,
        feature_version=BEHAVIOR_FEATURE_SCHEMA_VERSION,
        device_type="mouse",
    )
    data.update(overrides)
    return BehaviorPayload(**data)


def _vectors(n: int = 150, seed: str = "behavior-gaps") -> List[List[float]]:
    return generate_synthetic_clean_training_set(n, seed=seed)


def _trained_detector(org_id: str, *, n: int = 60, seed: str = "gap-detector") -> BehaviorDetector:
    detector = build_behavior_detector(org_id)
    for vector in generate_synthetic_clean_training_set(n, seed=seed):
        detector.learn_one(vector)
    return detector


class FakeRedis:
    """In-memory stand-in for the Redis client. MOCKED — not real Redis."""

    def __init__(self) -> None:
        self.data: Dict[str, str] = {}
        self.locks: Dict[str, str] = {}
        self.released: List[str] = []
        self.fail_get = False

    def get_json(self, key: str) -> Optional[Any]:
        if self.fail_get:
            raise RuntimeError("redis unavailable")
        raw = self.data.get(key)
        return json.loads(raw) if raw is not None else None

    def set_json(self, key: str, value: Any, ttl_sec: Optional[int] = None) -> bool:
        self.data[key] = json.dumps(value)
        return True

    def acquire_behavior_training_lock(self, org_id: str, *, ttl_sec: int = 600) -> Optional[str]:
        if org_id in self.locks:
            return None
        token = f"token::{org_id}"
        self.locks[org_id] = token
        return token

    def release_behavior_training_lock(self, org_id: str, token: str) -> bool:
        self.released.append(org_id)
        if self.locks.get(org_id) != token:
            return False
        del self.locks[org_id]
        return True

    def owns_behavior_training_lock(self, org_id: str, token: str) -> bool:
        return self.locks.get(org_id) == token


class _StubRegistry:
    """Minimal registry stand-in for /analyze tests."""

    def __init__(self, bundle: OrgScoreBundle, detector: Optional[BehaviorDetector]) -> None:
        self._bundle = bundle
        self._detector = detector

    def score_and_learn(self, org_id: str, features: Any, **kwargs: Any) -> OrgScoreBundle:
        return self._bundle

    def get_behavior_model(self, org_id: str) -> Optional[BehaviorDetector]:
        return self._detector


def _ready_bundle(org_id: str) -> OrgScoreBundle:
    return OrgScoreBundle(
        org_id=org_id,
        anomaly=ScoreResult(
            score=0.12,
            confidence=0.8,
            ready=True,
            model_version="anomaly-v1",
            org_id=org_id,
            kind=ModelKind.ANOMALY.value,
            details={},
        ),
        surge=ScoreResult(
            score=0.05,
            confidence=0.7,
            ready=True,
            model_version="surge-v1",
            org_id=org_id,
            kind=ModelKind.SURGE.value,
            details={},
        ),
        processing_ms=1.0,
    )


def _shadow_state(org_id: str) -> BehaviorModelState:
    state = BehaviorModelState(org_id=org_id)
    state.training_status = BehaviorTrainingStatus.READY
    state.n_samples = 200
    state.evaluated = True
    state.evaluation_passed = True
    state.set_shadow()
    return state


# ============================================================
# 1. Detector — deterministic seeding and artifact ownership
# ============================================================

class TestDetectorSeedAndOwnership:
    def test_stable_seed_matches_sha256_derivation(self):
        digest = hashlib.sha256(b"org-seed").hexdigest()
        assert stable_seed("org-seed") == int(digest[:16], 16) % 2**31

    def test_stable_seed_is_repeatable_and_org_specific(self):
        assert stable_seed("org-a") == stable_seed("org-a")
        assert stable_seed("org-a") != stable_seed("org-b")

    def test_default_seed_is_derived_from_org_id(self):
        detector = BehaviorDetector("org-seed-default")
        assert detector.seed == stable_seed("org-seed-default")

    def test_same_org_detectors_score_identically(self):
        vectors = _vectors(60, seed="determinism")
        first = build_behavior_detector("org-determinism")
        second = build_behavior_detector("org-determinism")
        for vector in vectors:
            first.learn_one(vector)
            second.learn_one(vector)
        assert first.score_one(vectors[0]).score == second.score_one(vectors[0]).score

    def test_from_dict_rejects_artifact_owned_by_another_org(self):
        detector = _trained_detector("org-owner")
        with pytest.raises(ValueError, match="org mismatch"):
            BehaviorDetector.from_dict(
                detector.to_dict(),
                expected_org_id="org-other",
            )

    def test_from_dict_accepts_matching_org(self):
        detector = _trained_detector("org-owner")
        reloaded = BehaviorDetector.from_dict(
            detector.to_dict(),
            expected_org_id="org-owner",
        )
        assert reloaded.n_learned == detector.n_learned
        assert reloaded.is_ready()

    def test_from_dict_rejects_incompatible_feature_version(self):
        detector = _trained_detector("org-owner")
        data = detector.to_dict()
        data["feature_version"] = BEHAVIOR_FEATURE_SCHEMA_VERSION + 1
        with pytest.raises(ValueError, match="Incompatible feature version"):
            BehaviorDetector.from_dict(data, expected_org_id="org-owner")


# ============================================================
# 2. Lifecycle — activation gate, scoring gate, state reads
# ============================================================

class TestLifecycleGates:
    def test_activation_threshold_is_one_hundred_real_samples(self):
        assert MIN_REAL_SAMPLES_FOR_READY == 100

    def test_activation_blocked_below_threshold(self):
        state = BehaviorModelState(
            org_id="org-lc",
            training_status=BehaviorTrainingStatus.READY,
            n_samples=MIN_REAL_SAMPLES_FOR_READY - 1,
            evaluated=True,
            evaluation_passed=True,
        )
        can_activate, reason = state.is_ready_for_activation()
        assert can_activate is False
        assert "insufficient_samples" in (reason or "")

    def test_activation_allowed_at_threshold(self):
        state = BehaviorModelState(
            org_id="org-lc",
            training_status=BehaviorTrainingStatus.READY,
            n_samples=MIN_REAL_SAMPLES_FOR_READY,
            evaluated=True,
            evaluation_passed=True,
        )
        assert state.is_ready_for_activation() == (True, None)

    def test_activate_refuses_below_threshold_and_keeps_rollout(self):
        state = BehaviorModelState(
            org_id="org-lc",
            training_status=BehaviorTrainingStatus.READY,
            n_samples=10,
            evaluated=True,
            evaluation_passed=True,
        )
        ok, _ = state.activate()
        assert ok is False
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED

    def test_allows_scoring_only_for_shadow_and_active(self):
        state = BehaviorModelState(org_id="org-lc")
        assert state.allows_scoring() is False

        state.set_shadow()
        assert state.allows_scoring() is True

        state.rollout_mode = BehaviorRolloutMode.ACTIVE
        assert state.allows_scoring() is True

    def test_try_get_state_returns_none_when_backend_fails(self):
        redis = FakeRedis()
        redis.fail_get = True
        manager = BehaviorLifecycleManager(redis)
        assert manager.try_get_state("org-lc") is None

    def test_try_get_state_returns_none_for_malformed_state(self):
        redis = FakeRedis()
        redis.data["falvex:behavior:state:org-lc"] = json.dumps(
            {"org_id": "org-lc", "training_status": "not-a-status"}
        )
        manager = BehaviorLifecycleManager(redis)
        assert manager.try_get_state("org-lc") is None

    def test_try_get_state_returns_default_when_absent(self):
        manager = BehaviorLifecycleManager(FakeRedis())
        state = manager.try_get_state("org-lc")
        assert state is not None
        assert state.training_status == BehaviorTrainingStatus.NONE
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED

    def test_get_state_still_fails_open_to_default(self):
        redis = FakeRedis()
        redis.fail_get = True
        manager = BehaviorLifecycleManager(redis)
        state = manager.get_state("org-lc")
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED


# ============================================================
# 3. Simulation traffic never becomes organization training data
# ============================================================

class TestSimulationNeverTrains:
    @pytest.mark.parametrize(
        "marker",
        [True, {"active": True}, "true", "YES", "1"],
    )
    def test_simulation_markers_are_detected(self, marker):
        assert is_simulation_request(_request(extra={"simulation": marker})) is True

    @pytest.mark.parametrize(
        "marker",
        [False, {"active": False}, "no", None, 0],
    )
    def test_non_simulation_markers_are_not_detected(self, marker):
        assert is_simulation_request(_request(extra={"simulation": marker})) is False

    def test_request_without_extra_is_not_simulation(self):
        assert is_simulation_request(_request()) is False

    def test_simulation_request_is_never_eligible(self):
        req = _request(
            behavior=_payload(),
            extra={"simulation": {"active": True, "runId": "run-1"}},
        )
        assert is_eligible_for_behavior_training(req) == (False, "simulation_traffic")

    def test_simulation_excluded_even_when_everything_else_is_clean(self):
        req = _request(
            behavior=_payload(),
            extra={"simulation": True},
        )
        assert is_eligible_for_behavior_training(
            req, anomaly_score=0.0, surge_detected=False
        ) == (False, "simulation_traffic")

    def test_real_request_with_behavior_is_eligible(self):
        req = _request(behavior=_payload())
        assert is_eligible_for_behavior_training(req) == (True, None)

    def test_request_without_behavior_payload_is_rejected(self):
        assert is_eligible_for_behavior_training(_request()) == (
            False,
            "no_behavior_payload",
        )

    def test_feature_version_mismatch_is_rejected(self):
        req = _request(behavior=_payload(feature_version=2))
        ok, reason = is_eligible_for_behavior_training(req)
        assert ok is False
        assert reason == "version_mismatch_2"


# ============================================================
# 4. Publish flow — lock, thresholds, evaluation gate, ordering
# ============================================================

class TestPublishFlow:
    def test_insufficient_samples_never_publishes(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        org_id = "org-publish-few"

        result = train_and_publish_organization_behavior_model(
            org_id,
            _vectors(20, seed="few"),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
        )

        assert result.success is False
        assert result.error.startswith("insufficient_samples")
        assert store.model_path(org_id, ModelKind.BEHAVIOR).exists() is False
        assert lifecycle.get_state(org_id).training_status == BehaviorTrainingStatus.FAILED

    def test_lock_contention_blocks_training_and_leaves_state_untouched(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        org_id = "org-publish-locked"
        held_token = redis.acquire_behavior_training_lock(org_id)

        result = train_and_publish_organization_behavior_model(
            org_id,
            _vectors(),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
        )

        assert result.success is False
        assert result.error == "training_locked"
        assert store.model_path(org_id, ModelKind.BEHAVIOR).exists() is False
        # State must not even be marked as training.
        assert lifecycle.get_state(org_id).training_status == BehaviorTrainingStatus.NONE
        # The other holder's lock is untouched.
        assert redis.owns_behavior_training_lock(org_id, held_token) is True

    def test_successful_publish_persists_validates_and_marks_ready(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        org_id = "org-publish-ok"
        vectors = _vectors()

        result = train_and_publish_organization_behavior_model(
            org_id,
            vectors,
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
            evaluate=True,
            max_clean_fpr=1.0,
            min_bot_detection=0.0,
        )

        assert result.success is True
        assert result.model_ready is True

        path = store.model_path(org_id, ModelKind.BEHAVIOR)
        assert path.exists()
        reloaded = BehaviorDetector.from_dict(joblib.load(path), expected_org_id=org_id)
        assert reloaded.is_ready()
        assert reloaded.n_learned == result.n_samples

        state = lifecycle.get_state(org_id)
        assert state.training_status == BehaviorTrainingStatus.READY
        assert state.n_samples == result.n_samples
        assert state.evaluated is True
        assert state.evaluation_passed is True
        # Publishing never activates the model.
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED

    def test_failed_evaluation_preserves_previous_artifact(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        org_id = "org-publish-eval"

        first = train_and_publish_organization_behavior_model(
            org_id,
            _vectors(),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
            evaluate=True,
            max_clean_fpr=1.0,
            min_bot_detection=0.0,
        )
        assert first.success is True

        path = store.model_path(org_id, ModelKind.BEHAVIOR)
        before = hashlib.sha256(path.read_bytes()).hexdigest()

        second = train_and_publish_organization_behavior_model(
            org_id,
            _vectors(seed="behavior-gaps-2"),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
            evaluate=True,
            # Unattainable detection threshold: forces an evaluation failure
            # regardless of how good the trained model is.
            max_clean_fpr=0.0,
            min_bot_detection=1.01,
        )

        assert second.success is False
        assert second.error == "evaluation_failed"
        assert hashlib.sha256(path.read_bytes()).hexdigest() == before

        state = lifecycle.get_state(org_id)
        assert state.training_status == BehaviorTrainingStatus.FAILED
        assert state.evaluated is True
        assert state.evaluation_passed is False

    def test_persistence_failure_never_marks_ready(self, tmp_path):
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        org_id = "org-publish-disk"

        class _BrokenStore:
            def model_path(self, org_id: str, kind: Any) -> Path:
                raise RuntimeError("disk full")

        result = train_and_publish_organization_behavior_model(
            org_id,
            _vectors(),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=_BrokenStore(),
            evaluate=False,
        )

        assert result.success is False
        state = lifecycle.get_state(org_id)
        assert state.training_status == BehaviorTrainingStatus.FAILED
        assert state.training_status != BehaviorTrainingStatus.READY

    def test_lock_is_released_after_success_and_after_failure(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)

        train_and_publish_organization_behavior_model(
            "org-lock-success",
            _vectors(),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
            evaluate=False,
        )
        assert "org-lock-success" not in redis.locks

        train_and_publish_organization_behavior_model(
            "org-lock-failure",
            _vectors(10, seed="lock-fail"),
            lifecycle_manager=lifecycle,
            redis_client=redis,
            store=store,
            evaluate=False,
        )
        assert "org-lock-failure" not in redis.locks

    def test_organizations_are_isolated(self, tmp_path):
        store = _store(tmp_path)
        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)

        for org_id in ("org-iso-a", "org-iso-b"):
            result = train_and_publish_organization_behavior_model(
                org_id,
                _vectors(),
                lifecycle_manager=lifecycle,
                redis_client=redis,
                store=store,
                evaluate=False,
            )
            assert result.success is True

        path_a = store.model_path("org-iso-a", ModelKind.BEHAVIOR)
        path_b = store.model_path("org-iso-b", ModelKind.BEHAVIOR)
        assert path_a != path_b
        assert path_a.exists() and path_b.exists()

        assert BehaviorDetector.from_dict(
            joblib.load(path_a), expected_org_id="org-iso-a"
        ).org_id == "org-iso-a"
        with pytest.raises(ValueError, match="org mismatch"):
            BehaviorDetector.from_dict(joblib.load(path_a), expected_org_id="org-iso-b")


# ============================================================
# 5. Registry — behavior independence and artifact protection
# ============================================================

def _prepare_bundle_org(store: ModelStore, org_id: str) -> None:
    """Persist anomaly + surge artifacts so the registry can load a bundle."""
    from app.training.initial_training import bootstrap_org_models

    anomaly = build_anomaly_detector(org_id)
    surge = build_traffic_surge_detector(org_id)
    bootstrap_org_models(anomaly, surge, org_id=org_id, size="small", skip_if_ready=False)
    assert store.save(anomaly, force=True)
    assert store.save(surge, force=True)


def _write_behavior_artifact(store: ModelStore, detector: BehaviorDetector) -> Path:
    path = store.model_path(detector.org_id, ModelKind.BEHAVIOR)
    path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(detector.to_dict(), path, compress=3)
    return path


class TestRegistryBehaviorIsolation:
    def test_behavior_artifact_loads_without_anomaly_or_surge(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        org_id = "org-behavior-only"
        _write_behavior_artifact(store, _trained_detector(org_id))

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            assert registry.get_or_create(org_id) is None
            detector = registry.get_behavior_model(org_id)
            assert detector is not None
            assert detector.is_ready()
            assert detector.org_id == org_id
        finally:
            registry.close()

    def test_foreign_behavior_artifact_is_rejected(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        org_id = "org-foreign"
        path = store.model_path(org_id, ModelKind.BEHAVIOR)
        path.parent.mkdir(parents=True, exist_ok=True)
        joblib.dump(_trained_detector("org-somebody-else").to_dict(), path, compress=3)

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            assert registry.get_behavior_model(org_id) is None
        finally:
            registry.close()

    def test_corrupt_behavior_artifact_is_ignored(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        org_id = "org-corrupt"
        path = store.model_path(org_id, ModelKind.BEHAVIOR)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"not-a-joblib-file")

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            assert registry.get_behavior_model(org_id) is None
        finally:
            registry.close()

    def test_registry_never_writes_behavior_artifacts(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            registry.ensure_behavior_model("org-unpublished")
        finally:
            registry.close()

        assert store.model_path("org-unpublished", ModelKind.BEHAVIOR).exists() is False

    def test_bad_behavior_artifact_does_not_break_anomaly_or_surge(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        org_id = "org-bundle-corrupt"
        _prepare_bundle_org(store, org_id)

        path = store.model_path(org_id, ModelKind.BEHAVIOR)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"corrupt")

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            assert bundle.behavior is None

            features = extract_features(_request(org_id=org_id))
            result = registry.score_and_learn(org_id, features, learn=False, save=False)
            assert result.anomaly.ready is True
            assert result.surge.ready is True
        finally:
            registry.close()

    def test_save_and_evict_preserve_behavior_artifact(self, tmp_path):
        store = _store(tmp_path)
        settings = _settings(tmp_path)
        org_id = "org-bundle-behavior"
        _prepare_bundle_org(store, org_id)
        path = _write_behavior_artifact(store, _trained_detector(org_id))
        before = hashlib.sha256(path.read_bytes()).hexdigest()

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            assert bundle.behavior is not None
            assert bundle.behavior.is_ready()

            registry.save_org(org_id, force=True)
            registry.evict_org(org_id, save=True)
        finally:
            registry.close()

        assert hashlib.sha256(path.read_bytes()).hexdigest() == before


# ============================================================
# 6. /analyze — cache key, behavior statuses, decision independence
# ============================================================

class TestAnalyzeBehaviorContract:
    def test_cache_key_changes_with_behavior_payload(self):
        from app.api.analyze import _cache_key

        first = _cache_key(_request(behavior=_payload()))
        second = _cache_key(_request(behavior=_payload(batch_number=4)))
        assert first != second

    def test_cache_key_is_stable_for_identical_payload(self):
        from app.api.analyze import _cache_key

        assert _cache_key(_request(behavior=_payload())) == _cache_key(
            _request(behavior=_payload())
        )

    def test_cache_key_ignores_attribute_order(self):
        from app.api.analyze import _cache_key

        forward = _payload(attributes=_attributes())
        reversed_attrs = dict(reversed(list(_attributes().items())))
        backward = _payload(attributes=reversed_attrs)

        assert _cache_key(_request(behavior=forward)) == _cache_key(
            _request(behavior=backward)
        )

    def test_cache_key_without_behavior_is_unchanged(self):
        from app.api.analyze import _cache_key

        assert _cache_key(_request()) == _cache_key(_request())

    def _patch_analyze(self, monkeypatch, redis: FakeRedis, detector):
        from app.api import analyze as analyze_module

        registry = _StubRegistry(_ready_bundle("org-behavior-gaps"), detector)
        monkeypatch.setattr(analyze_module, "get_redis", lambda: redis)
        monkeypatch.setattr(analyze_module, "get_registry", lambda: registry)
        return registry

    def test_score_behavior_disabled(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        lifecycle = BehaviorLifecycleManager(redis)
        lifecycle.save_state(BehaviorModelState(org_id="org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "disabled"
        assert result.available is False
        assert result.score is None

    def test_score_behavior_state_unavailable(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        redis.fail_get = True
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "state_unavailable"
        assert result.available is False
        assert result.score is None

    def test_score_behavior_without_payload(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        result = _score_behavior(_request(), "org-behavior-gaps")
        assert result.status == "no_payload"
        assert result.score is None

    def test_score_behavior_when_model_missing(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, None)

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "not_ready"
        assert result.score is None

    def test_score_behavior_when_model_untrained(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(
            monkeypatch, redis, build_behavior_detector("org-behavior-gaps")
        )

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "not_ready"
        assert result.score is None

    def test_score_behavior_version_mismatch(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        result = _score_behavior(
            _request(behavior=_payload(feature_version=2)), "org-behavior-gaps"
        )
        assert result.status == "version_mismatch"
        assert result.available is False
        assert result.score is None

    def test_score_behavior_ready(self, monkeypatch):
        from app.api.analyze import _score_behavior

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "ready"
        assert result.available is True
        assert result.score is not None
        assert 0.0 <= result.score <= 1.0
        assert result.feature_version == BEHAVIOR_FEATURE_SCHEMA_VERSION
        assert result.rollout_mode == "shadow"

    def test_score_behavior_scoring_error(self, monkeypatch):
        from app.api.analyze import _score_behavior

        class _ExplodingDetector:
            model_version = "behavior-v1"

            def is_ready(self) -> bool:
                return True

            def score_one(self, vector):
                raise RuntimeError("boom")

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _ExplodingDetector())

        result = _score_behavior(_request(behavior=_payload()), "org-behavior-gaps")
        assert result.status == "scoring_error"
        assert result.available is False
        assert result.score is None

    def test_behavior_never_changes_the_decision(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        BehaviorLifecycleManager(redis).save_state(_shadow_state("org-behavior-gaps"))
        self._patch_analyze(monkeypatch, redis, _trained_detector("org-behavior-gaps"))

        monkeypatch.setattr(
            analyze_module,
            "observe_session",
            lambda req, features, **kwargs: SessionUpdateResult(
                identity_key="identity-1",
                history_size_after=1,
                stored=False,
                drift=SessionDriftResult(score=0.0, identity_key="identity-1"),
            ),
        )

        settings = Settings(_env_file=None)

        baseline = asyncio.run(
            analyze_module.analyze(_request(), None, settings)
        )
        with_behavior = asyncio.run(
            analyze_module.analyze(_request(behavior=_payload()), None, settings)
        )

        # The pipeline really ran (not the fail-open error response).
        assert baseline.learning.model_status == "ready"
        assert with_behavior.learning.model_status == "ready"
        assert all(r.code != "pipeline_error" for r in baseline.reasons)

        assert with_behavior.recommendation == baseline.recommendation
        assert with_behavior.anomaly.score == baseline.anomaly.score
        assert with_behavior.surge.detected == baseline.surge.detected
        assert with_behavior.confidence == baseline.confidence

        assert baseline.behavior is not None
        assert baseline.behavior.status == "no_payload"
        assert with_behavior.behavior is not None
        assert with_behavior.behavior.status == "ready"
        assert with_behavior.behavior.score is not None


# ============================================================
# 7. Base behavior template bootstrap
# ============================================================

class TestBehaviorTemplateBootstrap:
    def _generate(self, tmp_path: Path, **kwargs: Any) -> bool:
        from app.training.initial_training import OrgSize
        from scripts.bootstrap_training import generate_behavior_template

        return generate_behavior_template(
            OrgSize.SMALL,
            settings=_settings(tmp_path),
            **kwargs,
        )

    def _blob(self, tmp_path: Path) -> Path:
        return Path(_settings(tmp_path).base_models_dir_resolved) / "small" / "behavior.joblib"

    def test_template_is_generated_validated_and_idempotent(self, tmp_path):
        assert self._generate(tmp_path, seed="gap-template") is True
        blob = self._blob(tmp_path)
        assert blob.exists()

        first = hashlib.sha256(blob.read_bytes()).hexdigest()
        assert self._generate(tmp_path, seed="gap-template") is True
        assert hashlib.sha256(blob.read_bytes()).hexdigest() == first

        loaded = BehaviorDetector.from_dict(
            joblib.load(str(blob)),
            expected_org_id="_template_small",
        )
        assert loaded.is_ready()

    def test_foreign_template_artifact_is_regenerated(self, tmp_path):
        blob = self._blob(tmp_path)
        blob.parent.mkdir(parents=True, exist_ok=True)
        joblib.dump(_trained_detector("org-not-a-template").to_dict(), str(blob), compress=3)

        assert self._generate(tmp_path, seed="gap-template") is True
        loaded = BehaviorDetector.from_dict(
            joblib.load(str(blob)),
            expected_org_id="_template_small",
        )
        assert loaded.is_ready()

    def test_template_never_marks_an_organization_ready(self, tmp_path):
        assert self._generate(tmp_path, seed="gap-template") is True

        store = _store(tmp_path)
        # The template lives under base_models_dir, never in the org model store.
        assert store.model_path("_template_small", ModelKind.BEHAVIOR).exists() is False
        assert list(store.root.glob("*/behavior.joblib")) == []
