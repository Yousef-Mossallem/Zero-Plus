# tests/test_behavior_production.py
# ============================================================
# Zero Plus — AI Service
# Phase 8 regression tests: behavior correctness + production lifecycle
#
# Covers:
#   • raw feature meaning preserved / single normalization inside detector
#   • edge + invalid values never crash inference
#   • trained detector separates clean vs bot traffic
#   • DISABLED / SHADOW / ACTIVE rollout semantics
#   • ACTIVE never blocks alone and never weakens an existing escalation
#   • /analyze buffers only clean, real, allowed behavior observations
#   • background worker trains, publishes, persists, reloads, retrains
#   • org isolation, failed training handling, worker lifecycle
#   • admin rollout/status/train endpoints
# ============================================================

from __future__ import annotations

import asyncio
import hashlib
import json
import random
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import joblib
import pytest

from app.config import Settings
from app.features.behavior_features import (
    BEHAVIOR_FEATURE_ORDER,
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    BEHAVIOR_VECTOR_LENGTH,
    behavior_dict_to_vector,
    normalize_behavior_vector,
)
from app.features.session_tracker import SessionDriftResult, SessionUpdateResult
from app.models.base_model import ModelKind, ScoreResult
from app.models.behavior_detector import (
    BehaviorDetector,
    INPUT_SCALING_MINMAX01,
    INPUT_SCALING_RAW_V0,
    build_behavior_detector,
)
from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorModelState,
    BehaviorRolloutMode,
    BehaviorTrainingStatus,
)
from app.models.model_registry import ModelRegistry, OrgScoreBundle
from app.persistence.model_store import ModelStore
from app.schemas.request import (
    AnalysisPhase,
    AnalyzeRequest,
    BehaviorPayload,
    HttpMethod,
)
from app.schemas.response import Recommendation
from app.services.decision_helper import decide_from_parts
from app.training.behavior_collector import (
    behavior_samples_key,
    pending_behavior_samples,
    read_behavior_samples,
    record_behavior_sample,
)
from app.training.behavior_evaluation import (
    evaluate_behavior_detector,
    generate_evaluation_dataset,
    generate_suspicious_bot_behavior_attributes,
)
from app.training.behavior_training import (
    generate_synthetic_clean_behavior_attributes,
    generate_synthetic_clean_training_set,
    train_and_publish_organization_behavior_model,
)
from app.training.behavior_worker import BehaviorTrainingWorker


# =============================================================================
# Helpers
# =============================================================================

def _settings(tmp_path: Path, **overrides: Any) -> Settings:
    kwargs: Dict[str, Any] = dict(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
        model_persist_enabled=False,
        background_learning_enabled=False,
        behavior_training_cooldown_sec=0,
        behavior_training_interval_sec=0.05,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _store(tmp_path: Path, settings: Optional[Settings] = None) -> ModelStore:
    return ModelStore(root=tmp_path / "models", settings=settings or _settings(tmp_path))


def _attrs(seed: str = "clean-attrs", persona: str = "normal") -> Dict[str, float]:
    rng = random.Random(seed)
    return generate_synthetic_clean_behavior_attributes(rng, persona)


def _bot_attrs(seed: str = "bot-attrs", bot_type: str = "fast_bot") -> Dict[str, float]:
    rng = random.Random(seed)
    return generate_suspicious_bot_behavior_attributes(rng, bot_type)


def _payload(attrs: Dict[str, float], **overrides: Any) -> BehaviorPayload:
    data: Dict[str, Any] = dict(
        attributes=attrs,
        confidence=0.9,
        batch_number=1,
        feature_version=BEHAVIOR_FEATURE_SCHEMA_VERSION,
        device_type="mouse",
    )
    data.update(overrides)
    return BehaviorPayload(**data)


def _request(org_id: str = "org-prod", **overrides: Any) -> AnalyzeRequest:
    base: Dict[str, Any] = dict(
        phase=AnalysisPhase.PRE_DECISION,
        org_id=org_id,
        request_id="req-prod-1",
        session_id="sess-prod-1",
        ip="198.51.100.10",
        path="/products",
        method=HttpMethod.GET,
        user_agent="pytest",
    )
    base.update(overrides)
    return AnalyzeRequest(**base)


def _ready_bundle(
    org_id: str,
    *,
    anomaly_score: float = 0.12,
    surge_score: float = 0.05,
    anomaly_ready: bool = True,
) -> OrgScoreBundle:
    return OrgScoreBundle(
        org_id=org_id,
        anomaly=ScoreResult(
            score=anomaly_score,
            confidence=0.8,
            ready=anomaly_ready,
            model_version="anomaly-v1",
            org_id=org_id,
            kind=ModelKind.ANOMALY.value,
            details={},
        ),
        surge=ScoreResult(
            score=surge_score,
            confidence=0.7,
            ready=True,
            model_version="surge-v1",
            org_id=org_id,
            kind=ModelKind.SURGE.value,
            details={},
        ),
        processing_ms=1.0,
    )


def _trained_detector(org_id: str, *, n: int = 120, seed: str = "prod-train") -> BehaviorDetector:
    detector = build_behavior_detector(org_id)
    for vector in generate_synthetic_clean_training_set(n, seed=seed):
        detector.learn_one(vector)
    return detector


class FakeRedis:
    """Thread-safe in-memory Redis stand-in (lists, json, locks, TTLs)."""

    def __init__(self) -> None:
        self.data: Dict[str, str] = {}
        self.lists: Dict[str, List[str]] = {}
        self.ttls: Dict[str, int] = {}
        self.locks: Dict[str, str] = {}
        self.released: List[str] = []
        self.available = True
        self._lock = threading.Lock()

    # --- json ---
    def get_json(self, key: str) -> Optional[Any]:
        with self._lock:
            raw = self.data.get(key)
            return json.loads(raw) if raw is not None else None

    def set_json(self, key: str, value: Any, ttl_sec: Optional[int] = None) -> bool:
        with self._lock:
            self.data[key] = json.dumps(value)
            if ttl_sec is not None:
                self.ttls[key] = ttl_sec
        return True

    # --- lists ---
    def list_rpush(self, key: str, *values: str) -> Optional[int]:
        with self._lock:
            bucket = self.lists.setdefault(key, [])
            bucket.extend(values)
            return len(bucket)

    def list_lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        with self._lock:
            items = list(self.lists.get(key, []))
        if end == -1:
            return items[start:]
        return items[start:end + 1]

    def list_llen(self, key: str) -> int:
        with self._lock:
            return len(self.lists.get(key, []))

    def list_ltrim(self, key: str, start: int, end: int) -> bool:
        with self._lock:
            items = self.lists.get(key, [])
            trimmed = items[start:] if end == -1 else items[start:end + 1]
            if trimmed:
                self.lists[key] = trimmed
            else:
                self.lists.pop(key, None)
        return True

    def list_push_cap(
        self,
        key: str,
        value: str,
        *,
        max_len: int,
        ttl_sec: Optional[int] = None,
    ) -> bool:
        with self._lock:
            bucket = self.lists.setdefault(key, [])
            bucket.append(value)
            if max_len > 0 and len(bucket) > max_len:
                del bucket[: len(bucket) - max_len]
            if ttl_sec is not None:
                self.ttls[key] = ttl_sec
        return True

    def delete(self, *keys: str) -> int:
        removed = 0
        with self._lock:
            for key in keys:
                if key in self.data:
                    self.data.pop(key, None)
                    removed += 1
                if key in self.lists:
                    self.lists.pop(key, None)
                    removed += 1
                self.ttls.pop(key, None)
        return removed

    def expire(self, key: str, ttl_sec: int) -> bool:
        with self._lock:
            self.ttls[key] = ttl_sec
        return True

    # --- behavior training lock ---
    def acquire_behavior_training_lock(self, org_id: str, *, ttl_sec: int = 600) -> Optional[str]:
        with self._lock:
            if org_id in self.locks:
                return None
            token = f"token::{org_id}"
            self.locks[org_id] = token
            return token

    def release_behavior_training_lock(self, org_id: str, token: str) -> bool:
        with self._lock:
            self.released.append(org_id)
            if self.locks.get(org_id) != token:
                return False
            del self.locks[org_id]
            return True

    def owns_behavior_training_lock(self, org_id: str, token: str) -> bool:
        with self._lock:
            return self.locks.get(org_id) == token


class _StubRegistry:
    def __init__(self, bundle: OrgScoreBundle, detector: Optional[BehaviorDetector]) -> None:
        self._bundle = bundle
        self._detector = detector
        self.background_learning_enabled = False

    def score_and_learn(self, org_id: str, features: Any, **kwargs: Any) -> OrgScoreBundle:
        return self._bundle

    def get_behavior_model(self, org_id: str) -> Optional[BehaviorDetector]:
        return self._detector


def _neutral_observe(req: Any, features: Any, **kwargs: Any) -> SessionUpdateResult:
    return SessionUpdateResult(
        identity_key="identity-prod",
        history_size_after=1,
        stored=False,
        drift=SessionDriftResult(score=0.0, identity_key="identity-prod"),
    )


def _patch_analyze(monkeypatch, redis: FakeRedis, detector=None, bundle=None):
    from app.api import analyze as analyze_module

    org_id = (bundle.org_id if bundle is not None else "org-prod")
    registry = _StubRegistry(bundle or _ready_bundle(org_id), detector)
    monkeypatch.setattr(analyze_module, "get_redis", lambda: redis)
    monkeypatch.setattr(analyze_module, "get_registry", lambda: registry)
    monkeypatch.setattr(analyze_module, "observe_session", _neutral_observe)
    return registry


def _active_state(org_id: str) -> BehaviorModelState:
    state = BehaviorModelState(org_id=org_id)
    state.training_status = BehaviorTrainingStatus.READY
    state.n_samples = 200
    state.evaluated = True
    state.evaluation_passed = True
    ok, reason = state.activate()
    assert ok, reason
    return state


# =============================================================================
# 1. Feature correctness / normalization
# =============================================================================

class TestBehaviorNormalization:
    def test_raw_vector_keeps_feature_meaning_and_bounds(self):
        attrs = {
            "pointerSpeedMeanPxPerSec": 2500.0,
            "dwellMs": 9_999_999.0,  # above max -> clamped to raw max
            "scrollDepthPercent": -10.0,  # below min -> clamped to 0
        }
        vector = behavior_dict_to_vector(attrs, version=1)
        assert vector is not None
        idx = BEHAVIOR_FEATURE_ORDER.index
        # Raw feature units are preserved (no hidden normalization here).
        assert vector[idx("pointerSpeedMeanPxPerSec")] == 2500.0
        assert vector[idx("dwellMs")] == 3_600_000.0
        assert vector[idx("scrollDepthPercent")] == 0.0

    def test_normalize_maps_bounds_into_unit_interval(self):
        raw = [0.0] * BEHAVIOR_VECTOR_LENGTH
        idx = BEHAVIOR_FEATURE_ORDER.index
        raw[idx("pointerSpeedMeanPxPerSec")] = 5000.0  # max
        raw[idx("pointerSpeedMeanPxPerSec")] = 5000.0
        raw[idx("dwellMs")] = 3_600_000.0
        raw[idx("scrollDepthPercent")] = 100.0
        raw[idx("pointerStraightLineRatio")] = 0.5
        normalized = normalize_behavior_vector(raw)
        assert len(normalized) == BEHAVIOR_VECTOR_LENGTH
        assert all(0.0 <= v <= 1.0 for v in normalized)
        assert normalized[idx("pointerSpeedMeanPxPerSec")] == 1.0
        assert normalized[idx("dwellMs")] == 1.0
        assert normalized[idx("scrollDepthPercent")] == 1.0
        assert normalized[idx("pointerStraightLineRatio")] == 0.5
        assert normalized[idx("clicksPerPage")] == 0.0

    def test_normalize_clamps_out_of_range_and_rejects_invalid(self):
        raw = [0.0] * BEHAVIOR_VECTOR_LENGTH
        idx = BEHAVIOR_FEATURE_ORDER.index
        raw[idx("pointerSpeedMeanPxPerSec")] = -500.0
        raw[idx("dwellMs")] = 99_000_000.0
        normalized = normalize_behavior_vector(raw)
        assert normalized[idx("pointerSpeedMeanPxPerSec")] == 0.0
        assert normalized[idx("dwellMs")] == 1.0

        with pytest.raises(ValueError):
            normalize_behavior_vector([0.0] * 5)
        with pytest.raises(ValueError):
            bad = [0.0] * BEHAVIOR_VECTOR_LENGTH
            bad[0] = float("nan")
            normalize_behavior_vector(bad)
        with pytest.raises(ValueError):
            bad = [0.0] * BEHAVIOR_VECTOR_LENGTH
            bad[0] = float("inf")
            normalize_behavior_vector(bad)

    def test_detector_normalizes_exactly_once(self):
        """minmax detector on raw vector == legacy raw detector on normalized vector."""
        vectors = generate_synthetic_clean_training_set(120, seed="norm-equiv")
        current = build_behavior_detector("org-equiv")
        legacy = build_behavior_detector("org-equiv", input_scaling=INPUT_SCALING_RAW_V0)
        for vector in vectors:
            current.learn_one(vector)
            legacy.learn_one(normalize_behavior_vector(vector))

        probe = behavior_dict_to_vector(_bot_attrs("norm-equiv-bot"), version=1)
        assert probe is not None
        score_current = current.score_one(probe).score
        score_legacy = legacy.score_one(normalize_behavior_vector(probe)).score
        assert score_current == pytest.approx(score_legacy, abs=1e-9)
        assert current.input_scaling == INPUT_SCALING_MINMAX01
        assert current.info()["input_scaling"] == INPUT_SCALING_MINMAX01

    def test_invalid_and_edge_vectors_never_crash_detector(self):
        detector = build_behavior_detector("org-edge")
        for bad in (
            None,
            "not-a-vector",
            [0.0] * 5,
            [0.0] * BEHAVIOR_VECTOR_LENGTH + [1.0],
            [None] * BEHAVIOR_VECTOR_LENGTH,
            [float("nan")] * BEHAVIOR_VECTOR_LENGTH,
            [float("inf")] * BEHAVIOR_VECTOR_LENGTH,
            ["x"] * BEHAVIOR_VECTOR_LENGTH,
        ):
            score = detector.score_one(bad)  # type: ignore[arg-type]
            assert score.score == 0.0
            assert score.ready is False
            assert score.details and "error" in score.details
            learn = detector.learn_one(bad)  # type: ignore[arg-type]
            assert learn.learned is False
        assert detector.n_learned == 0

        # Extreme finite values are clamped by behavior_dict_to_vector and then
        # scaled into [0, 1]; inference stays finite.
        extreme = behavior_dict_to_vector(
            {name: 1e12 for name in BEHAVIOR_FEATURE_ORDER}, version=1
        )
        assert extreme is not None
        result = detector.score_one(extreme)
        assert 0.0 <= result.score <= 1.0
        assert detector.learn_one(extreme).learned is True

    def test_trained_detector_separates_clean_and_bot(self):
        detector = _trained_detector("org-separation", n=120, seed="sep-train")
        clean_eval, bot_eval = generate_evaluation_dataset(
            n_clean=100, n_bot=50, seed="sep-eval"
        )
        metrics = evaluate_behavior_detector(detector, clean_eval, bot_eval)
        assert metrics.clean_fpr <= 0.10
        assert metrics.bot_detection_rate >= 0.90
        assert metrics.bot_mean_score > metrics.clean_mean_score + 0.25


# =============================================================================
# 2. Rollout modes + decision integration
# =============================================================================

class TestBehaviorRolloutModes:
    def test_disabled_exposes_no_score_and_no_influence(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-disabled"
        BehaviorLifecycleManager(redis).save_state(BehaviorModelState(org_id=org))
        detector = _trained_detector(org)
        _patch_analyze(monkeypatch, redis, detector, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(_request(org, request_id="base"), None, Settings(_env_file=None))
        )
        disabled = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="dis", behavior=_payload(_bot_attrs())),
                None,
                Settings(_env_file=None),
            )
        )
        assert disabled.behavior is not None
        assert disabled.behavior.status == "disabled"
        assert disabled.behavior.rollout_mode == "disabled"
        assert disabled.behavior.score is None
        assert disabled.behavior_score is None
        assert disabled.recommendation == baseline.recommendation == Recommendation.ALLOW
        assert disabled.confidence == baseline.confidence
        assert all(r.code != "high_behavior_anomaly" for r in disabled.reasons)

    def test_shadow_exposes_score_but_never_changes_decision(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-shadow"
        state = BehaviorModelState(org_id=org)
        state.training_status = BehaviorTrainingStatus.READY
        state.n_samples = 200
        state.evaluated = True
        state.evaluation_passed = True
        state.set_shadow()
        BehaviorLifecycleManager(redis).save_state(state)
        detector = _trained_detector(org)
        _patch_analyze(monkeypatch, redis, detector, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(_request(org, request_id="base"), None, Settings(_env_file=None))
        )
        shadow = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="shadow", behavior=_payload(_bot_attrs())),
                None,
                Settings(_env_file=None),
            )
        )
        assert shadow.behavior is not None
        assert shadow.behavior.status == "ready"
        assert shadow.behavior.rollout_mode == "shadow"
        assert shadow.behavior.score is not None and shadow.behavior.score >= 0.75
        assert shadow.behavior_score == shadow.behavior.score

        # SHADOW never changes ALLOW/BLOCK/CHALLENGE, confidence, or scores.
        assert shadow.recommendation == baseline.recommendation == Recommendation.ALLOW
        assert shadow.confidence == baseline.confidence
        assert shadow.anomaly.score == baseline.anomaly.score
        assert all(r.code != "high_behavior_anomaly" for r in shadow.reasons)

    def test_active_high_behavior_escalates_clean_path(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-active"
        BehaviorLifecycleManager(redis).save_state(_active_state(org))
        detector = _trained_detector(org)
        _patch_analyze(monkeypatch, redis, detector, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(_request(org, request_id="base"), None, Settings(_env_file=None))
        )
        active = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="active", behavior=_payload(_bot_attrs())),
                None,
                Settings(_env_file=None),
            )
        )
        assert baseline.recommendation == Recommendation.ALLOW
        assert active.behavior is not None
        assert active.behavior.rollout_mode == "active"
        assert active.behavior.status == "ready"
        assert active.behavior.score is not None and active.behavior.score >= 0.75
        # Low-sensitivity path: ALLOW -> MONITOR, never BLOCK.
        assert active.recommendation == Recommendation.MONITOR
        assert any(r.code == "high_behavior_anomaly" for r in active.reasons)

    def test_active_high_behavior_on_sensitive_path_challenges_never_blocks(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-active-path"
        BehaviorLifecycleManager(redis).save_state(_active_state(org))
        detector = _trained_detector(org)
        _patch_analyze(monkeypatch, redis, detector, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="base", path="/checkout"),
                None,
                Settings(_env_file=None),
            )
        )
        active = asyncio.run(
            analyze_module.analyze(
                _request(
                    org,
                    request_id="active",
                    path="/checkout",
                    behavior=_payload(_bot_attrs()),
                ),
                None,
                Settings(_env_file=None),
            )
        )
        assert baseline.recommendation == Recommendation.ALLOW
        assert active.recommendation == Recommendation.JAVASCRIPT_CHALLENGE
        assert active.recommendation != Recommendation.BLOCK
        assert active.recommendation != Recommendation.REVOKE_CLEARANCE

    def test_active_low_behavior_does_not_change_decision(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-active-low"
        BehaviorLifecycleManager(redis).save_state(_active_state(org))
        detector = _trained_detector(org)
        _patch_analyze(monkeypatch, redis, detector, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="base", path="/checkout"),
                None,
                Settings(_env_file=None),
            )
        )
        active = asyncio.run(
            analyze_module.analyze(
                _request(
                    org,
                    request_id="active",
                    path="/checkout",
                    behavior=_payload(_attrs("prod-train-normal")),
                ),
                None,
                Settings(_env_file=None),
            )
        )
        assert active.behavior is not None
        assert active.behavior.score is not None
        assert active.behavior.score < 0.50  # below medium threshold
        assert active.recommendation == baseline.recommendation == Recommendation.ALLOW
        assert active.confidence == baseline.confidence

    def test_active_with_missing_model_is_safe(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-active-missing"
        BehaviorLifecycleManager(redis).save_state(_active_state(org))
        _patch_analyze(monkeypatch, redis, None, _ready_bundle(org))

        baseline = asyncio.run(
            analyze_module.analyze(_request(org, request_id="base"), None, Settings(_env_file=None))
        )
        active = asyncio.run(
            analyze_module.analyze(
                _request(org, request_id="active", behavior=_payload(_bot_attrs())),
                None,
                Settings(_env_file=None),
            )
        )
        assert active.behavior is not None
        assert active.behavior.status == "not_ready"
        assert active.behavior.score is None
        assert active.recommendation == baseline.recommendation == Recommendation.ALLOW

    def test_active_never_weakens_or_blocks_via_decision_helper(self):
        request = _request("org-decide", path="/checkout")
        settings = Settings(_env_file=None)

        base_kwargs = dict(
            request=request,
            anomaly=ScoreResult(
                score=0.12, confidence=0.8, ready=True,
                model_version="a", org_id="org-decide", kind="anomaly", details={},
            ),
            surge=ScoreResult(
                score=0.05, confidence=0.7, ready=True,
                model_version="s", org_id="org-decide", kind="surge", details={},
            ),
            drift=SessionDriftResult(score=0.0, identity_key="identity-prod"),
            settings=settings,
        )
        without = decide_from_parts(**base_kwargs)
        with_max = decide_from_parts(**base_kwargs, behavior_score=1.0)
        assert without.recommendation == Recommendation.ALLOW
        assert with_max.recommendation == Recommendation.JAVASCRIPT_CHALLENGE
        assert with_max.recommendation not in (
            Recommendation.BLOCK,
            Recommendation.REVOKE_CLEARANCE,
        )

        # Existing hard escalation is never downgraded by behavior.
        strong_kwargs = dict(
            base_kwargs,
            anomaly=ScoreResult(
                score=0.95, confidence=0.9, ready=True,
                model_version="a", org_id="org-decide", kind="anomaly",
                details={"detected": True},
            ),
        )
        strong = decide_from_parts(**strong_kwargs)
        strong_with_behavior = decide_from_parts(**strong_kwargs, behavior_score=0.0)
        assert strong.recommendation == strong_with_behavior.recommendation
        assert strong.recommendation in (
            Recommendation.BLOCK,
            Recommendation.STRICT,
            Recommendation.ADVANCED_FINGERPRINT,
            Recommendation.JAVASCRIPT_CHALLENGE,
        )


# =============================================================================
# 3. Production observation collection via /analyze
# =============================================================================

class TestBehaviorObservationCollection:
    def test_clean_allowed_request_buffers_behavior_vector(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-collect"
        _patch_analyze(monkeypatch, redis, None, _ready_bundle(org))

        resp = asyncio.run(
            analyze_module.analyze(
                _request(org, behavior=_payload(_attrs("collect-clean"))),
                None,
                Settings(_env_file=None),
            )
        )
        assert resp.learning.model_status == "ready"
        assert pending_behavior_samples(redis, org) == 1
        vectors = read_behavior_samples(redis, org)
        assert len(vectors) == 1
        assert len(vectors[0]) == BEHAVIOR_VECTOR_LENGTH
        assert all(isinstance(v, float) for v in vectors[0])
        # Bounded + TTL applied
        assert behavior_samples_key(org) in redis.ttls

    def test_simulation_and_non_allow_traffic_is_not_buffered(self, monkeypatch):
        from app.api import analyze as analyze_module

        settings = Settings(_env_file=None)
        org = "org-collect-reject"
        redis = FakeRedis()
        _patch_analyze(monkeypatch, redis, None, _ready_bundle(org))

        # Simulation marker
        asyncio.run(
            analyze_module.analyze(
                _request(
                    org,
                    request_id="sim",
                    behavior=_payload(_attrs("sim-clean")),
                    extra={"simulation": True},
                ),
                None,
                settings,
            )
        )
        # Behavior payload with JS challenge failure (bot-like)
        asyncio.run(
            analyze_module.analyze(
                _request(
                    org,
                    request_id="jsfail",
                    behavior=_payload(_attrs("jsfail")),
                    js_challenge={"outcome": "failed", "suspicion_score": 0.9},
                ),
                None,
                settings,
            )
        )
        # Medium anomaly -> MONITOR, not ALLOW: must not be buffered
        _patch_analyze(monkeypatch, redis, None, _ready_bundle(org, anomaly_score=0.55))
        asyncio.run(
            analyze_module.analyze(
                _request(
                    org,
                    request_id="monitor",
                    ip="198.51.100.11",
                    behavior=_payload(_attrs("monitor-clean")),
                ),
                None,
                settings,
            )
        )
        assert pending_behavior_samples(redis, org) == 0
        assert redis.lists.get(behavior_samples_key(org), []) == []

    def test_request_without_behavior_payload_buffers_nothing(self, monkeypatch):
        from app.api import analyze as analyze_module

        redis = FakeRedis()
        org = "org-collect-none"
        _patch_analyze(monkeypatch, redis, None, _ready_bundle(org))
        asyncio.run(
            analyze_module.analyze(_request(org), None, Settings(_env_file=None))
        )
        assert pending_behavior_samples(redis, org) == 0


# =============================================================================
# 4. Background training worker + complete lifecycle
# =============================================================================

def _seed_samples(redis: FakeRedis, org_id: str, n: int, seed: str) -> List[List[float]]:
    vectors = generate_synthetic_clean_training_set(n, seed=seed)
    for vector in vectors:
        assert record_behavior_sample(redis, org_id, vector, settings=Settings(_env_file=None)) is True
    return vectors


class TestBehaviorTrainingLifecycle:
    def test_worker_trains_publishes_persists_and_reloads(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        org = "org-prod-lifecycle"
        _seed_samples(redis, org, 100, "prod-lifecycle")
        assert pending_behavior_samples(redis, org) == 100

        registry = ModelRegistry(store=store, settings=settings, auto_save=False)
        worker = BehaviorTrainingWorker(
            settings=settings, store=store, redis=redis, registry=registry
        )
        outcomes = worker.run_once([org])
        assert len(outcomes) == 1
        assert outcomes[0]["action"] == "trained"

        state = BehaviorLifecycleManager(redis).get_state(org)
        assert state.training_status == BehaviorTrainingStatus.READY
        assert state.evaluated is True
        assert state.evaluation_passed is True
        assert state.n_samples == 100
        assert state.last_trained_at is not None
        # Publishing never auto-activates.
        assert state.rollout_mode == BehaviorRolloutMode.DISABLED

        path = store.model_path(org, ModelKind.BEHAVIOR)
        assert path.exists()
        reloaded = BehaviorDetector.from_dict(
            joblib.load(str(path)), expected_org_id=org
        )
        assert reloaded.is_ready()
        assert reloaded.n_learned == 100
        assert reloaded.input_scaling == INPUT_SCALING_MINMAX01

        # Consumed samples are gone.
        assert pending_behavior_samples(redis, org) == 0

        # Registry reload path (simulates restart: fresh registry on same store).
        fresh = ModelRegistry(store=store, settings=settings, auto_save=False)
        loaded = fresh.get_behavior_model(org)
        assert loaded is not None and loaded.is_ready()
        assert loaded.org_id == org

        stats = worker.stats()
        assert stats["trained"] == 1
        assert stats["samples_consumed"] == 100
        registry.close()
        fresh.close()

    def test_worker_retrains_when_new_batch_arrives(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        org = "org-prod-retrain"
        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=redis)
        registry = ModelRegistry(store=store, settings=settings, auto_save=False)
        worker.registry = registry

        _seed_samples(redis, org, 100, "retrain-1")
        first = worker.run_once([org])
        assert first[0]["action"] == "trained"
        first_detector = registry.get_behavior_model(org)
        assert first_detector is not None
        first_hash = hashlib.sha256(
            store.model_path(org, ModelKind.BEHAVIOR).read_bytes()
        ).hexdigest()

        # Below threshold: skipped, samples retained.
        _seed_samples(redis, org, 50, "retrain-2")
        skipped = worker.run_once([org])
        assert skipped[0]["action"] == "skipped"
        assert skipped[0]["reason"].startswith("insufficient_samples")
        assert pending_behavior_samples(redis, org) == 50

        # Cross threshold: retrain + invalidate cached registry entry.
        _seed_samples(redis, org, 50, "retrain-3")
        second = worker.run_once([org])
        assert second[0]["action"] == "trained"
        second_detector = registry.get_behavior_model(org)
        assert second_detector is not None
        assert second_detector is not first_detector
        assert pending_behavior_samples(redis, org) == 0
        new_hash = hashlib.sha256(
            store.model_path(org, ModelKind.BEHAVIOR).read_bytes()
        ).hexdigest()
        assert new_hash != first_hash
        state = BehaviorLifecycleManager(redis).get_state(org)
        assert state.training_status == BehaviorTrainingStatus.READY
        assert state.n_samples == 100
        assert worker.stats()["trained"] == 2
        registry.close()

    def test_worker_keeps_organizations_isolated(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=redis)
        org_a, org_b = "org-iso-a", "org-iso-b"

        _seed_samples(redis, org_a, 100, "iso-a")
        outcomes = worker.run_once([org_a, org_b])
        by_org = {o["org_id"]: o for o in outcomes}
        assert by_org[org_a]["action"] == "trained"
        assert by_org[org_b]["action"] == "skipped"

        assert store.model_path(org_a, ModelKind.BEHAVIOR).exists()
        assert store.model_path(org_b, ModelKind.BEHAVIOR).exists() is False
        assert pending_behavior_samples(redis, org_a) == 0
        assert BehaviorLifecycleManager(redis).get_state(org_b).training_status == BehaviorTrainingStatus.NONE

        # Org B's artifact cannot be loaded as org A's and vice versa.
        raw = joblib.load(str(store.model_path(org_a, ModelKind.BEHAVIOR)))
        with pytest.raises(ValueError):
            BehaviorDetector.from_dict(raw, expected_org_id=org_b)

        _seed_samples(redis, org_b, 100, "iso-b")
        outcomes = worker.run_once([org_b])
        assert outcomes[0]["action"] == "trained"
        state_b = BehaviorLifecycleManager(redis).get_state(org_b)
        assert state_b.training_status == BehaviorTrainingStatus.READY
        # Training B never changed A's lifecycle state.
        state_a = BehaviorLifecycleManager(redis).get_state(org_a)
        assert state_a.training_status == BehaviorTrainingStatus.READY

    def test_worker_handles_training_failure_safely(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        org = "org-prod-fail"

        class _BrokenStore:
            def model_path(self, org_id: str, kind: Any) -> Path:
                raise RuntimeError("disk full")

        worker = BehaviorTrainingWorker(
            settings=settings, store=_BrokenStore(), redis=redis
        )
        _seed_samples(redis, org, 100, "fail-samples")
        outcomes = worker.run_once([org])
        assert outcomes[0]["action"] == "failed"
        state = BehaviorLifecycleManager(redis).get_state(org)
        assert state.training_status == BehaviorTrainingStatus.FAILED
        assert state.training_error
        # Samples are retained for a later retry.
        assert pending_behavior_samples(redis, org) == 100
        # Worker stays alive/usable after a failure.
        stats = worker.stats()
        assert stats["failed"] == 1
        assert stats["last_error"]

    def test_worker_requires_minimum_samples(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        org = "org-prod-few"
        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=redis)
        _seed_samples(redis, org, 99, "few")
        outcomes = worker.run_once([org])
        assert outcomes[0]["action"] == "skipped"
        assert store.model_path(org, ModelKind.BEHAVIOR).exists() is False
        assert BehaviorLifecycleManager(redis).get_state(org).training_status == BehaviorTrainingStatus.NONE

    def test_worker_skips_when_redis_unavailable_or_disabled(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)

        class _DownRedis:
            available = False

        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=_DownRedis())
        assert worker.run_once(["org-x"]) == []
        assert worker.stats()["skipped"] == 1

        disabled_settings = _settings(tmp_path, behavior_learning_enabled=False)
        worker2 = BehaviorTrainingWorker(settings=disabled_settings, store=store, redis=FakeRedis())
        assert worker2.enabled is False
        assert worker2.run_once(["org-x"]) == []
        assert worker2.start() is False

    def test_worker_start_stop_and_notify(self, tmp_path):
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        org = "org-prod-thread"
        _seed_samples(redis, org, 100, "thread")
        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=redis)
        assert worker.start() is True
        assert worker.running is True
        worker.notify(org)

        deadline = time.time() + 8.0
        while time.time() < deadline:
            if worker.stats()["trained"] >= 1:
                break
            time.sleep(0.05)
        assert worker.stats()["trained"] >= 1
        assert worker.stop(flush=True, timeout=2.0) is True
        assert worker.running is False

    def test_train_and_publish_default_evaluation_now_passes(self, tmp_path):
        """Regression: the publish path used to fail evaluation for any small
        real sample set because HST scored 0 until its window filled."""
        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        org = "org-publish-default-eval"
        vectors = generate_synthetic_clean_training_set(100, seed="publish-default")
        result = train_and_publish_organization_behavior_model(
            org,
            vectors,
            lifecycle_manager=BehaviorLifecycleManager(redis),
            redis_client=redis,
            store=store,
            evaluate=True,
        )
        assert result.success is True, result.error
        assert result.model_ready is True
        state = BehaviorLifecycleManager(redis).get_state(org)
        assert state.training_status == BehaviorTrainingStatus.READY
        assert state.evaluated is True
        assert state.evaluation_passed is True


# =============================================================================
# 5. Admin behavior lifecycle endpoints
# =============================================================================

class TestAdminBehaviorEndpoints:
    def _patch(self, monkeypatch, redis: FakeRedis):
        from app.api import admin as admin_module

        monkeypatch.setattr(admin_module, "get_redis", lambda: redis)
        monkeypatch.setattr(admin_module, "_behavior_model_artifact_ready", lambda org_id: True)
        return admin_module

    def test_status_and_rollout_transitions(self, monkeypatch):
        from app.api.admin import BehaviorRolloutRequest
        from fastapi import HTTPException

        redis = FakeRedis()
        admin_module = self._patch(monkeypatch, redis)
        org = "org-admin-beh"

        # Default state: disabled, not ready.
        status = asyncio.run(admin_module.behavior_status(org, None))
        assert status.rollout_mode == "disabled"
        assert status.training_status == "none"
        assert status.model_ready is True  # patched artifact check

        # Cannot activate before READY + evaluated + enough real samples.
        with pytest.raises(HTTPException) as exc:
            asyncio.run(
                admin_module.behavior_rollout(
                    org, BehaviorRolloutRequest(mode="active"), None
                )
            )
        assert exc.value.status_code == 409

        # Shadow is allowed independently of training readiness.
        resp = asyncio.run(
            admin_module.behavior_rollout(org, BehaviorRolloutRequest(mode="shadow"), None)
        )
        assert resp.success is True
        assert resp.rollout_mode == "shadow"
        state = BehaviorLifecycleManager(redis).get_state(org)
        assert state.allows_scoring() is True

        # Mark ready + evaluated + 100 real samples, then activate.
        state.training_status = BehaviorTrainingStatus.READY
        state.n_samples = 100
        state.evaluated = True
        state.evaluation_passed = True
        BehaviorLifecycleManager(redis).save_state(state)

        resp = asyncio.run(
            admin_module.behavior_rollout(org, BehaviorRolloutRequest(mode="active"), None)
        )
        assert resp.success is True
        assert resp.rollout_mode == "active"
        assert BehaviorLifecycleManager(redis).get_state(org).rollout_mode == BehaviorRolloutMode.ACTIVE

        # Back to disabled.
        resp = asyncio.run(
            admin_module.behavior_rollout(org, BehaviorRolloutRequest(mode="disabled"), None)
        )
        assert resp.rollout_mode == "disabled"
        assert BehaviorLifecycleManager(redis).get_state(org).allows_scoring() is False

    def test_status_reports_pending_samples_and_metrics(self, monkeypatch):
        redis = FakeRedis()
        admin_module = self._patch(monkeypatch, redis)
        org = "org-admin-status"
        state = BehaviorModelState(org_id=org)
        state.training_status = BehaviorTrainingStatus.READY
        state.n_samples = 150
        state.evaluated = True
        state.evaluation_passed = True
        state.evaluation_metrics = {"clean": {"fpr": 0.0}, "bot": {"detection_rate": 1.0}}
        BehaviorLifecycleManager(redis).save_state(state)
        _seed_samples(redis, org, 5, "status-pending")

        status = asyncio.run(admin_module.behavior_status(org, None))
        assert status.training_status == "ready"
        assert status.n_samples == 150
        assert status.evaluated is True
        assert status.evaluation_passed is True
        assert status.pending_samples == 5
        assert status.evaluation_metrics is not None

    def test_manual_train_endpoint_uses_worker(self, tmp_path, monkeypatch):
        from app.api import admin as admin_module
        from app.training.behavior_worker import (
            BehaviorTrainingWorker,
            set_behavior_worker,
        )

        settings = _settings(tmp_path)
        store = _store(tmp_path, settings)
        redis = FakeRedis()
        self._patch(monkeypatch, redis)
        org = "org-admin-train"
        _seed_samples(redis, org, 100, "admin-train")
        worker = BehaviorTrainingWorker(settings=settings, store=store, redis=redis)
        set_behavior_worker(worker)
        try:
            resp = asyncio.run(admin_module.behavior_train(org, None))
        finally:
            set_behavior_worker(None)
        assert resp.status == "trained"
        assert resp.outcome is not None
        assert store.model_path(org, ModelKind.BEHAVIOR).exists()
