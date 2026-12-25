"""
Traffic-driven retraining — focused tests.

Covers the links that were missing from the AI training lifecycle:

  traffic sample collection → eligibility → real training job →
  model artifact + version → status the backend can read

Redis is faked in-memory on purpose: these tests must run (and assert the real
training path) on machines without a Redis server. They are unit/contract tests
with a fake Redis and a REAL model store + REAL detectors — not a full
service-to-service integration run.
"""
from __future__ import annotations

import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.config import Settings
from app.persistence.model_store import ModelStore
from app.training.initial_training import PROFILES, OrgSize, iter_bootstrap_features
from app.training.provisioning_worker import (
    ProvisioningContext,
    ProvisioningStage,
    provision_org_models,
)
from app.training.retraining_scheduler import RetrainingScheduler
from app.training.traffic_collector import (
    consume_samples,
    is_valid_org_id,
    pending_samples,
    read_samples,
    record_sample,
)

ORG = "retrain-test-org"


# =============================================================================
# Fakes
# =============================================================================

class FakeRedis:
    """Minimal in-memory stand-in for the RedisClient surface used here."""

    def __init__(self) -> None:
        self.lists: Dict[str, List[str]] = {}
        self.json: Dict[str, Any] = {}
        self.locks: Dict[str, str] = {}
        self.states: Dict[str, Dict[str, Any]] = {}
        self.owns_lock = True

    @property
    def available(self) -> bool:
        return True

    # --- lists -----------------------------------------------------------
    def list_push_cap(self, key: str, value: str, *, max_len: int, ttl_sec=None) -> bool:
        items = self.lists.setdefault(key, [])
        items.append(value)
        del items[:-max_len]
        return True

    def list_llen(self, key: str) -> int:
        return len(self.lists.get(key, []))

    def list_lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        items = self.lists.get(key, [])
        if end == -1:
            return items[start:]
        return items[start : end + 1]

    def list_ltrim(self, key: str, start: int, end: int) -> bool:
        items = self.lists.get(key, [])
        if end == -1:
            self.lists[key] = items[start:]
        else:
            self.lists[key] = items[start : end + 1]
        return True

    def delete(self, *keys: str) -> int:
        removed = 0
        for key in keys:
            removed += int(self.lists.pop(key, None) is not None)
            removed += int(self.json.pop(key, None) is not None)
        return removed

    # --- provisioning state ---------------------------------------------
    def get_provisioning_state(self, org_id: str) -> Optional[Dict[str, Any]]:
        return self.states.get(org_id)

    def set_provisioning_state(self, org_id: str, status, *, stage=None, error=None) -> bool:
        status_val = getattr(status, "value", status)
        existing = self.states.get(org_id, {})
        self.states[org_id] = {
            "status": status_val,
            "updated_at": time.time(),
            "attempts": existing.get("attempts", 0),
            "stage": stage if stage is not None else existing.get("stage"),
            "error": error,
        }
        return True

    def increment_provisioning_attempts(self, org_id: str) -> int:
        state = self.states.setdefault(org_id, {"status": "none", "attempts": 0})
        state["attempts"] = state.get("attempts", 0) + 1
        return state["attempts"]

    # --- locks -----------------------------------------------------------
    def acquire_provisioning_lock(self, org_id: str, *, ttl_sec: int = 30) -> Optional[str]:
        if org_id in self.locks:
            return None
        self.locks[org_id] = "token"
        return "token"

    def release_provisioning_lock(self, org_id: str, token: str) -> bool:
        return self.locks.pop(org_id, None) == token

    def provisioning_lock_held(self, org_id: str) -> bool:
        return org_id in self.locks

    def owns_provisioning_lock(self, org_id: str, token: str) -> bool:
        return self.owns_lock and self.locks.get(org_id) == token


class FakeStore:
    """Model-store surface used by the scheduler."""

    def __init__(self, orgs: Dict[str, Dict[str, Any]], valid: bool = True) -> None:
        self.orgs = orgs
        self.valid = valid

    def list_orgs(self) -> List[str]:
        return list(self.orgs)

    def validate_model(self, org_id: str):
        return (self.valid, "ok")

    def read_index(self, org_id: str) -> Dict[str, Any]:
        return self.orgs.get(org_id, {})


class FakeDispatch:
    def __init__(self, started: bool = True, reason: str = "started") -> None:
        self.started = started
        self.reason = reason


def _settings(tmp_path: Path, **overrides) -> Settings:
    kwargs = dict(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        retraining_enabled=True,
        retraining_min_new_samples=10,
        retraining_cooldown_sec=60,
        retraining_buffer_size=50,
        retraining_check_interval_sec=30,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _features(settings: Settings, count: int) -> List[Dict[str, float]]:
    profile = PROFILES[OrgSize.SMALL]
    out: List[Dict[str, float]] = []
    for _kind, feats in iter_bootstrap_features(ORG, profile, settings=settings):
        out.append(dict(feats))
        if len(out) >= count:
            break
    return out


# =============================================================================
# Traffic collection
# =============================================================================

class TestTrafficCollector:

    def test_records_and_counts_samples(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        feats = _features(settings, 3)

        assert record_sample(redis, ORG, feats[0], settings=settings) is True
        assert record_sample(redis, ORG, feats[1], settings=settings) is True

        assert pending_samples(redis, ORG) == 2
        samples = read_samples(redis, ORG)
        assert len(samples) == 2
        assert all(isinstance(v, float) for v in samples[0].values())
        assert "_event_ts" in samples[0]

    def test_rejects_unsafe_organization_ids(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        feats = _features(settings, 1)

        assert is_valid_org_id(ORG) is True
        for bad in ["", "   ", "../etc", "org id", None]:
            assert record_sample(redis, bad, feats[0], settings=settings) is False  # type: ignore[arg-type]
        assert pending_samples(redis, ORG) == 0

    def test_rejects_non_numeric_features(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()

        assert record_sample(redis, ORG, {"a": "not-a-number"}, settings=settings) is False
        assert record_sample(redis, ORG, {"a": float("nan")}, settings=settings) is False
        assert pending_samples(redis, ORG) == 0

    def test_buffer_is_bounded(self, tmp_path):
        settings = _settings(tmp_path, retraining_buffer_size=50)
        redis = FakeRedis()
        for feats in _features(settings, 60):
            record_sample(redis, ORG, feats, settings=settings)

        assert pending_samples(redis, ORG) == 50

    def test_read_skips_malformed_entries(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        record_sample(redis, ORG, _features(settings, 1)[0], settings=settings)
        redis.lists[f"falvex:train:samples:{ORG}"].insert(0, "{not json")
        redis.lists[f"falvex:train:samples:{ORG}"].insert(0, '{"a": "text"}')

        samples = read_samples(redis, ORG)
        assert len(samples) == 1

    def test_consume_keeps_samples_collected_during_training(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        feats = _features(settings, 4)
        for f in feats[:2]:
            record_sample(redis, ORG, f, settings=settings)

        consume_samples(redis, ORG, 2)
        assert pending_samples(redis, ORG) == 0

        # a sample appended while the worker was training survives the trim
        record_sample(redis, ORG, feats[2], settings=settings)
        record_sample(redis, ORG, feats[3], settings=settings)
        consume_samples(redis, ORG, 1)
        assert pending_samples(redis, ORG) == 1

    def test_organizations_are_isolated(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        feats = _features(settings, 2)

        record_sample(redis, ORG, feats[0], settings=settings)
        record_sample(redis, "other-org", feats[1], settings=settings)

        assert pending_samples(redis, ORG) == 1
        assert pending_samples(redis, "other-org") == 1
        assert read_samples(redis, ORG) != read_samples(redis, "other-org")


# =============================================================================
# Eligibility + dispatch
# =============================================================================

class TestRetrainingScheduler:

    def _scheduler(self, tmp_path, redis, store, dispatcher, **overrides):
        settings = _settings(tmp_path, **overrides)
        return RetrainingScheduler(
            settings=settings,
            store=store,
            redis=redis,
            dispatcher=dispatcher,
            clock=lambda: 1_000_000.0,
        )

    def _fill(self, redis, settings, count):
        for feats in _features(settings, count):
            record_sample(redis, ORG, feats, settings=settings)

    def test_dispatches_a_real_job_when_eligible(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {"size_profile": "large", "trained_at": 0}})
        calls: List[Dict[str, Any]] = []

        def dispatcher(org_id, size, *, settings, force, traffic):
            calls.append({"org": org_id, "size": size, "force": force, "traffic": traffic})
            return FakeDispatch(True, "started")

        self._fill(redis, settings, 10)
        scheduler = self._scheduler(tmp_path, redis, store, dispatcher)
        decisions = scheduler.evaluate_once()

        assert len(decisions) == 1
        assert decisions[0].eligible is True
        assert decisions[0].dispatched is True
        assert calls == [{"org": ORG, "size": "large", "force": True, "traffic": True}]

    def test_insufficient_samples_never_trains(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {}})
        self._fill(redis, settings, 9)

        scheduler = self._scheduler(
            tmp_path, redis, store, lambda *a, **k: pytest.fail("must not dispatch")
        )
        decision = scheduler.evaluate_org(ORG)

        assert decision.eligible is False
        assert decision.reason == "insufficient_samples"

    def test_cooldown_blocks_a_second_run(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {"trained_at": 1_000_000.0 - 10}})
        self._fill(redis, settings, 10)

        scheduler = self._scheduler(
            tmp_path, redis, store, lambda *a, **k: pytest.fail("must not dispatch")
        )
        decision = scheduler.evaluate_org(ORG)

        assert decision.eligible is False
        assert decision.reason == "cooldown"

    def test_run_in_flight_is_never_duplicated(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {}})
        self._fill(redis, settings, 10)
        redis.set_provisioning_state(ORG, "training", stage="training")
        redis.acquire_provisioning_lock(ORG)

        scheduler = self._scheduler(
            tmp_path, redis, store, lambda *a, **k: pytest.fail("must not dispatch")
        )
        decision = scheduler.evaluate_org(ORG)

        assert decision.eligible is False
        assert decision.reason == "run_in_flight"

    def test_organization_without_a_usable_model_is_left_to_provisioning(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {}}, valid=False)
        self._fill(redis, settings, 10)

        scheduler = self._scheduler(
            tmp_path, redis, store, lambda *a, **k: pytest.fail("must not dispatch")
        )
        decision = scheduler.evaluate_org(ORG)

        assert decision.eligible is False
        assert decision.reason == "model_not_ready"

    def test_disabled_scheduler_does_nothing(self, tmp_path):
        settings = _settings(tmp_path, retraining_enabled=False)
        redis = FakeRedis()
        store = FakeStore({ORG: {}})
        self._fill(redis, settings, 10)

        scheduler = RetrainingScheduler(
            settings=settings,
            store=store,
            redis=redis,
            dispatcher=lambda *a, **k: pytest.fail("must not dispatch"),
        )
        assert scheduler.evaluate_once() == []

    def test_capacity_rejection_is_reported_not_retried_immediately(self, tmp_path):
        settings = _settings(tmp_path)
        redis = FakeRedis()
        store = FakeStore({ORG: {}})
        self._fill(redis, settings, 10)

        scheduler = self._scheduler(
            tmp_path, redis, store, lambda *a, **k: FakeDispatch(False, "at_capacity")
        )
        decisions = scheduler.evaluate_once()
        assert decisions[0].dispatched is False
        assert decisions[0].reason == "at_capacity"

        # the same organization is not re-dispatched on the very next cycle
        again = scheduler.evaluate_once()
        assert again[0].reason == "recent_attempt"


# =============================================================================
# Worker: retraining produces a new model version
# =============================================================================

def _context(settings, store, redis, *, traffic: bool, force: bool = True) -> ProvisioningContext:
    redis.locks[ORG] = "token"
    return ProvisioningContext(
        org_id=ORG,
        size_profile="small",
        lock_token="token",
        settings=settings,
        store=store,
        redis=redis,
        start_time=time.time(),
        force=force,
        traffic=traffic,
    )


class TestTrafficRetrainingWorker:

    def test_retraining_trains_on_collected_traffic_and_bumps_the_version(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        redis = FakeRedis()

        initial = provision_org_models(_context(settings, store, redis, traffic=False, force=False))
        assert initial.success is True
        assert initial.model_version == 1

        for feats in _features(settings, 6):
            record_sample(redis, ORG, feats, settings=settings)
        assert pending_samples(redis, ORG) == 6

        retrained = provision_org_models(_context(settings, store, redis, traffic=True))

        assert retrained.success is True
        assert retrained.stage is ProvisioningStage.READY
        assert retrained.model_version == 2
        assert retrained.samples_used > initial.samples_used

        # consumed samples are not replayed by the next run
        assert pending_samples(redis, ORG) == 0

        valid, reason = store.validate_model(ORG)
        assert valid is True, reason

        index = store.read_index(ORG)
        assert index["version"] == 2
        assert index["training_source"] == "traffic"

    def test_failed_retraining_keeps_the_previous_model_and_the_data(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        redis = FakeRedis()

        initial = provision_org_models(_context(settings, store, redis, traffic=False, force=False))
        assert initial.success is True

        for feats in _features(settings, 5):
            record_sample(redis, ORG, feats, settings=settings)

        # the worker loses its lock right before persisting
        redis.owns_lock = False
        failed = provision_org_models(_context(settings, store, redis, traffic=True))

        assert failed.success is False
        assert failed.stage is ProvisioningStage.FAILED

        valid, reason = store.validate_model(ORG)
        assert valid is True, "a failed retraining must not destroy the usable model"
        assert store.model_version(ORG) == initial.model_version
        assert pending_samples(redis, ORG) == 5, "samples must survive a failed run"

    def test_a_persist_failure_is_reported_and_keeps_the_previous_model(
        self, tmp_path, monkeypatch
    ):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        redis = FakeRedis()

        initial = provision_org_models(_context(settings, store, redis, traffic=False, force=False))
        assert initial.success is True

        for feats in _features(settings, 5):
            record_sample(redis, ORG, feats, settings=settings)

        calls = {"count": 0}

        def failing_save(model, *, force: bool = False) -> bool:
            calls["count"] += 1
            return False

        monkeypatch.setattr(store, "save", failing_save)

        failed = provision_org_models(_context(settings, store, redis, traffic=True))

        assert failed.success is False
        assert failed.stage is ProvisioningStage.FAILED
        assert "persist" in (failed.error or "").lower()
        assert calls["count"] == 1, "the worker must stop after the first failed save"

        valid, reason = store.validate_model(ORG)
        assert valid is True, reason
        assert store.model_version(ORG) == initial.model_version
        assert pending_samples(redis, ORG) == 5, "samples must survive a failed save"

    def test_a_partial_persist_failure_restores_the_previous_artifacts(
        self, tmp_path, monkeypatch
    ):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        redis = FakeRedis()

        initial = provision_org_models(_context(settings, store, redis, traffic=False, force=False))
        assert initial.success is True

        for feats in _features(settings, 5):
            record_sample(redis, ORG, feats, settings=settings)

        paths = [
            store.model_path(ORG, "anomaly"),
            store.meta_path(ORG, "anomaly"),
            store.model_path(ORG, "surge"),
            store.meta_path(ORG, "surge"),
            store.index_path(ORG),
        ]
        before = {path: path.read_bytes() for path in paths}

        original_save = store.save
        calls = {"count": 0}

        def failing_second_save(model, *, force: bool = False) -> bool:
            calls["count"] += 1
            if calls["count"] == 2:
                return False
            return original_save(model, force=force)

        monkeypatch.setattr(store, "save", failing_second_save)

        failed = provision_org_models(_context(settings, store, redis, traffic=True))

        assert failed.success is False
        assert failed.stage is ProvisioningStage.FAILED
        assert calls["count"] == 2
        for path, content in before.items():
            assert path.read_bytes() == content, f"{path.name} was not restored"

        valid, reason = store.validate_model(ORG)
        assert valid is True, reason
        assert store.model_version(ORG) == initial.model_version
        assert pending_samples(redis, ORG) == 5
