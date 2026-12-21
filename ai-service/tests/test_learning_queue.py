# tests/test_learning_queue.py
# ============================================================
# Zero Plus — AI Service
# Safe background learning tests (Phase 7)
#
# Covers:
#   • bounded queue + counters (accepted/processed/delayed/dropped)
#   • invalid sample rejection
#   • worker exception recovery / retry bound / continued operation
#   • graceful shutdown flush and discard modes
#   • per-org duplicate-processing prevention (2 workers)
#   • eligibility gate (simulation / suspicious / invalid / untrusted)
#   • registry integration: isolated org learning + safe inference concurrency
# ============================================================

from __future__ import annotations

import math
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest

from app.config import Settings
from app.models.anomaly_detector import AnomalyDetector
from app.models.learning_queue import (
    LearningQueue,
    evaluate_learning_eligibility,
    validate_learning_features,
)
from app.models.model_registry import ModelRegistry
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.schemas.response import Recommendation
from app.training.datasets import stable_rng


# =============================================================================
# Helpers
# =============================================================================

def _wait_until(predicate, timeout: float = 5.0, interval: float = 0.01) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def _settings(tmp_path: Path, **overrides: Any) -> Settings:
    kwargs: Dict[str, Any] = dict(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
        provisioning_feature_version="1.0.0-test",
        model_persist_enabled=False,
        background_learning_enabled=True,
        learning_queue_size=64,
        learning_workers=1,
        learning_max_attempts=2,
        learning_shutdown_timeout_sec=3.0,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _features(seed: int = 1) -> List[Dict[str, float]]:
    rng = stable_rng(f"learning-{seed}", seed)
    out = []
    for _ in range(40):
        out.append({
            "a": rng.random(),
            "b": rng.random(),
            "c": float(rng.randint(0, 3)),
            "d": rng.random() * 10.0,
        })
    return out


def _small_anomaly(org_id: str, *, learn: int = 25) -> AnomalyDetector:
    det = AnomalyDetector(
        org_id, n_trees=4, height=5, window_size=20, seed=7,
        min_samples_ready=20,
    )
    for feats in _features(1)[:learn]:
        det.learn_one(feats)
    det.meta.n_learned = max(det.meta.n_learned, learn)
    det.meta.mark_ready()
    return det


def _prepare_org(store: ModelStore, org_id: str, *, learn: int = 25) -> None:
    anomaly = _small_anomaly(org_id, learn=learn)
    surge = build_traffic_surge_detector(org_id)
    for feats in _features(2)[:learn]:
        surge.learn_one(feats)
    surge.meta.n_learned = max(surge.meta.n_learned, learn)
    surge.meta.mark_ready()
    assert store.save(anomaly, force=True)
    assert store.save(surge, force=True)


def _request(**overrides: Any) -> Any:
    base: Dict[str, Any] = dict(
        extra={},
        js_challenge=None,
        rate_limit=None,
        ip_reputation=None,
        clearance=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


# =============================================================================
# Queue unit tests
# =============================================================================

class TestLearningQueue:
    def test_validate_features_rejects_invalid(self):
        assert validate_learning_features({"a": 1.0, "b": 2.0}) == {"a": 1.0, "b": 2.0}
        assert validate_learning_features(None) is None
        assert validate_learning_features({}) is None
        assert validate_learning_features({"a": 1.0}) is None  # too small
        assert validate_learning_features({"a": float("nan"), "b": 1.0}) is None
        assert validate_learning_features({"a": float("inf"), "b": 1.0}) is None
        assert validate_learning_features({"a": "x", "b": 1.0}) is None
        assert validate_learning_features({"a": True, "b": 1.0}) is None
        assert validate_learning_features({"_hidden": 1.0, "b": 1.0}) is None
        assert validate_learning_features({"a": 1.0, "": 2.0}) is None

    def test_submit_rejects_invalid_without_starting_workers(self):
        applied: List[str] = []
        q = LearningQueue(lambda org, feats, score: applied.append(org) or True)
        try:
            assert q.submit("org-a", {"a": float("nan"), "b": 1.0}) is False
            assert q.submit("org-a", {}) is False
            assert q.submit("org-a", {"a": 1.0}) is False
            stats = q.stats()
            assert stats["rejected"] == 3
            assert stats["accepted"] == 0
            assert stats["started"] is False
            assert applied == []
        finally:
            q.stop(flush=True, timeout=1.0)

    def test_processes_jobs_and_tracks_counters(self):
        seen: List[tuple] = []
        lock = threading.Lock()

        def apply(org_id, feats, score):
            with lock:
                seen.append((org_id, feats.get("a"), score))
            return org_id == "org-a"

        q = LearningQueue(apply, max_size=16, workers=1)
        try:
            assert q.submit("org-a", {"a": 1.0, "b": 2.0}, anomaly_score=0.1)
            assert q.submit("org-b", {"a": 2.0, "b": 2.0}, anomaly_score=0.2)
            assert q.submit("org-a", {"a": 3.0, "b": 2.0}, anomaly_score=0.3)
            assert _wait_until(lambda: q.stats()["processed"] == 3)
            stats = q.stats()
            assert stats["accepted"] == 3
            assert stats["learned"] == 2
            assert stats["skipped"] == 1
            assert stats["failed"] == 0
            assert stats["dropped"] == 0
            assert stats["delayed"] >= 1
            assert stats["queue_size"] == 0
            assert [s[0] for s in seen] == ["org-a", "org-b", "org-a"]
            assert seen[0][2] == 0.1
        finally:
            q.stop(flush=True, timeout=2.0)

    def test_bounded_queue_drops_when_full(self):
        gate = threading.Event()
        started = threading.Event()

        def apply(org_id, feats, score):
            started.set()
            gate.wait(timeout=5.0)
            return True

        q = LearningQueue(apply, max_size=2, workers=1)
        try:
            assert q.submit("org-1", {"a": 1.0, "b": 1.0}) is True
            assert started.wait(timeout=2.0)
            assert q.submit("org-2", {"a": 2.0, "b": 1.0}) is True
            assert q.submit("org-3", {"a": 3.0, "b": 1.0}) is True
            assert q.submit("org-4", {"a": 4.0, "b": 1.0}) is False
            stats = q.stats()
            assert stats["queue_size"] == 2
            assert stats["dropped"] == 1
            gate.set()
            assert _wait_until(lambda: q.stats()["processed"] == 3)
        finally:
            gate.set()
            q.stop(flush=True, timeout=2.0)

    def test_worker_recovers_after_exception_and_retries(self):
        calls = {"n": 0}

        def apply(org_id, feats, score):
            calls["n"] += 1
            if calls["n"] <= 2:
                raise RuntimeError("transient boom")
            return True

        q = LearningQueue(
            apply, max_size=8, workers=1, max_attempts=3, shutdown_timeout_sec=2.0
        )
        try:
            assert q.submit("org-x", {"a": 1.0, "b": 1.0})
            assert _wait_until(lambda: q.stats()["learned"] == 1)
            stats = q.stats()
            assert stats["failed"] == 2
            assert stats["retried"] == 2
            assert stats["dropped"] == 0
            assert stats["last_error"] and "transient boom" in stats["last_error"]

            # Worker must still be alive for subsequent samples
            assert q.submit("org-y", {"a": 2.0, "b": 1.0})
            assert _wait_until(lambda: q.stats()["learned"] == 2)
        finally:
            q.stop(flush=True, timeout=2.0)

    def test_gives_up_after_max_attempts_and_continues(self):
        def apply(org_id, feats, score):
            if org_id == "org-bad":
                raise RuntimeError("permanent boom")
            return True

        q = LearningQueue(
            apply, max_size=8, workers=1, max_attempts=2, shutdown_timeout_sec=2.0
        )
        try:
            assert q.submit("org-bad", {"a": 1.0, "b": 1.0})
            assert q.submit("org-good", {"a": 2.0, "b": 1.0})
            assert _wait_until(lambda: q.stats()["learned"] == 1)
            assert _wait_until(lambda: q.stats()["processed"] >= 3)
            stats = q.stats()
            assert stats["failed"] == 2
            assert stats["dropped"] >= 1
            assert stats["queue_size"] == 0
        finally:
            q.stop(flush=True, timeout=2.0)

    def test_shutdown_flushes_queued_jobs(self):
        seen: List[str] = []

        def apply(org_id, feats, score):
            time.sleep(0.005)
            seen.append(org_id)
            return True

        q = LearningQueue(apply, max_size=32, workers=1, shutdown_timeout_sec=5.0)
        for i in range(10):
            assert q.submit(f"org-{i}", {"a": float(i), "b": 1.0})
        q.stop(flush=True, timeout=5.0)
        stats = q.stats()
        assert stats["stopping"] is True
        assert stats["accepted"] == 10
        assert stats["processed"] == 10
        assert stats["learned"] == 10
        assert stats["dropped"] == 0
        assert len(seen) == 10

    def test_shutdown_without_flush_drops_remaining_queue(self):
        gate = threading.Event()
        started = threading.Event()

        def apply(org_id, feats, score):
            started.set()
            gate.wait(timeout=3.0)
            return True

        q = LearningQueue(apply, max_size=16, workers=1, shutdown_timeout_sec=0.5)
        try:
            assert q.submit("org-0", {"a": 0.0, "b": 1.0})
            assert started.wait(timeout=2.0)
            for i in range(1, 5):
                assert q.submit(f"org-{i}", {"a": float(i), "b": 1.0})
            q.stop(flush=False, timeout=0.5)
            stats = q.stats()
            assert stats["dropped"] >= 4
            assert stats["queue_size"] == 0
        finally:
            gate.set()

    def test_workers_prevent_duplicate_org_processing(self):
        lock = threading.Lock()
        active: Dict[str, int] = {}
        max_active: Dict[str, int] = {}
        processed: List[str] = []

        def apply(org_id, feats, score):
            with lock:
                active[org_id] = active.get(org_id, 0) + 1
                max_active[org_id] = max(max_active.get(org_id, 0), active[org_id])
            time.sleep(0.05)
            with lock:
                active[org_id] -= 1
                processed.append(org_id)
            return True

        q = LearningQueue(apply, max_size=16, workers=2, shutdown_timeout_sec=2.0)
        try:
            assert q.submit("org-same", {"a": 1.0, "b": 1.0})
            assert q.submit("org-same", {"a": 2.0, "b": 1.0})
            assert q.submit("org-other", {"a": 3.0, "b": 1.0})
            assert _wait_until(lambda: q.stats()["processed"] == 3, timeout=5.0)
            assert max_active.get("org-same", 0) == 1
            assert processed.count("org-same") == 2
            assert processed.count("org-other") == 1
        finally:
            q.stop(flush=True, timeout=2.0)


# =============================================================================
# Eligibility gate
# =============================================================================

class TestLearningEligibility:
    FEATS = {"a": 1.0, "b": 2.0}

    def test_allows_clean_allowed_request(self):
        ok, reason = evaluate_learning_eligibility(
            _request(),
            self.FEATS,
            anomaly_score=0.12,
            surge_detected=False,
            recommendation=Recommendation.ALLOW,
        )
        assert (ok, reason) == (True, None)

    def test_rejects_simulation_traffic(self):
        for marker in (True, {"active": True}, "true"):
            ok, reason = evaluate_learning_eligibility(
                _request(extra={"simulation": marker}),
                self.FEATS,
                anomaly_score=0.1,
                surge_detected=False,
                recommendation=Recommendation.ALLOW,
            )
            assert ok is False
            assert reason == "simulation_traffic"

    def test_rejects_non_allow_recommendation(self):
        for rec in (
            Recommendation.MONITOR,
            Recommendation.BLOCK,
            Recommendation.JAVASCRIPT_CHALLENGE,
            Recommendation.REVOKE_CLEARANCE,
        ):
            ok, reason = evaluate_learning_eligibility(
                _request(),
                self.FEATS,
                anomaly_score=0.2,
                surge_detected=False,
                recommendation=rec,
            )
            assert ok is False
            assert reason == f"decision_{rec.value}"

    def test_rejects_surge_high_anomaly_and_invalid_features(self):
        ok, reason = evaluate_learning_eligibility(
            _request(),
            self.FEATS,
            anomaly_score=0.1,
            surge_detected=True,
            recommendation=Recommendation.ALLOW,
        )
        assert (ok, reason) == (False, "surge_detected")

        ok, reason = evaluate_learning_eligibility(
            _request(),
            self.FEATS,
            anomaly_score=0.95,
            surge_detected=False,
            recommendation=Recommendation.ALLOW,
        )
        assert (ok, reason) == (False, "high_anomaly_score")

        ok, reason = evaluate_learning_eligibility(
            _request(),
            {"a": float("nan"), "b": 1.0},
            anomaly_score=0.1,
            surge_detected=False,
            recommendation=Recommendation.ALLOW,
        )
        assert (ok, reason) == (False, "invalid_features")

    def test_rejects_untrusted_request_signals(self):
        cases = [
            (_request(ip_reputation=SimpleNamespace(is_known_attacker=True, is_tor_exit=False, score=0.0)), "known_attacker_ip"),
            (_request(ip_reputation=SimpleNamespace(is_known_attacker=False, is_tor_exit=True, score=0.0)), "tor_exit"),
            (_request(ip_reputation=SimpleNamespace(is_known_attacker=False, is_tor_exit=False, score=95.0)), "high_ip_risk"),
            (_request(js_challenge=SimpleNamespace(outcome=SimpleNamespace(value="failed"), hard_failure=False, suspicion_score=0.0)), "js_challenge_failed"),
            (_request(rate_limit=SimpleNamespace(limited=True, current_count=250, limit=100)), "rate_limit_exceeded"),
            (_request(clearance=SimpleNamespace(revoked=True, expired=False)), "clearance_revoked"),
            (_request(clearance=SimpleNamespace(revoked=False, expired=True)), "clearance_expired"),
        ]
        for req, expected in cases:
            ok, reason = evaluate_learning_eligibility(
                req,
                self.FEATS,
                anomaly_score=0.1,
                surge_detected=False,
                recommendation=Recommendation.ALLOW,
            )
            assert ok is False, expected
            assert reason == expected


# =============================================================================
# Registry integration
# =============================================================================

class TestRegistryBackgroundLearning:
    def test_submit_learning_updates_only_target_org(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        for org in ("org-learn-a", "org-learn-b"):
            _prepare_org(store, org, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            bundle_a = registry.get_or_create("org-learn-a")
            bundle_b = registry.get_or_create("org-learn-b")
            assert bundle_a is not None and bundle_b is not None
            before_a = bundle_a.surge.n_learned
            before_b = bundle_b.surge.n_learned

            samples = _features(9)
            for i in range(5):
                assert registry.submit_learning(
                    "org-learn-a", samples[i], anomaly_score=0.1
                )

            assert _wait_until(
                lambda: registry.stats()["learning"]["processed"] == 5
            )
            assert bundle_a.surge.n_learned == before_a + 5
            assert bundle_a.anomaly.n_learned == 25 + 5
            assert bundle_a.dirty_seq >= 5
            assert bundle_b.surge.n_learned == before_b
            assert bundle_b.dirty_seq == 0
            lstat = registry.stats()["learning"]
            assert lstat["accepted"] == 5
            assert lstat["learned"] == 5
            assert lstat["failed"] == 0
        finally:
            registry.close()

    def test_background_learning_disabled_creates_no_learner(self, tmp_path):
        settings = _settings(tmp_path, background_learning_enabled=False)
        store = ModelStore(settings=settings)
        registry = ModelRegistry(store=store, settings=settings)
        try:
            assert registry.learner is None
            assert registry.background_learning_enabled is False
            assert registry.submit_learning("org-x", {"a": 1.0, "b": 2.0}) is False
            assert registry.stats()["learning"] is None
        finally:
            registry.close()

    def test_concurrent_inference_and_background_learning_is_safe(self, tmp_path):
        settings = _settings(
            tmp_path, learning_workers=1, learning_queue_size=128
        )
        store = ModelStore(settings=settings)
        org_id = "org-concurrent"
        _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            errors: List[BaseException] = []
            scores: List[float] = []
            score_lock = threading.Lock()
            stop = threading.Event()

            def scorer(seed: int):
                rng = stable_rng(f"scorer-{seed}", seed)
                while not stop.is_set():
                    try:
                        feats = {"a": rng.random(), "b": rng.random(), "c": 1.0, "d": rng.random()}
                        res = registry.score_only(org_id, feats)
                        with score_lock:
                            scores.append(res.anomaly.score)
                    except BaseException as exc:  # pragma: no cover
                        errors.append(exc)
                        return

            threads = [threading.Thread(target=scorer, args=(i,)) for i in range(3)]
            for t in threads:
                t.start()

            samples = _features(11)
            for i in range(20):
                assert registry.submit_learning(org_id, samples[i], anomaly_score=0.1)

            assert _wait_until(
                lambda: registry.stats()["learning"]["processed"] == 20, timeout=10.0
            )
            stop.set()
            for t in threads:
                t.join(timeout=5.0)

            assert errors == []
            assert len(scores) > 0
            assert all(math.isfinite(s) and 0.0 <= s <= 1.0 for s in scores)
            assert registry.stats()["errors"] == 0
            assert bundle.anomaly.n_learned == 25 + 20
        finally:
            registry.close()
