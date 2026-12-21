# tests/test_model_lifecycle.py
# ============================================================
# Zero Plus — AI Service
# Model lifecycle tests (Phases 4-5)
#
# Covers:
#   • fast serializer (ZPM formats) + legacy joblib compatibility
#   • RAM-first registry: startup preload, metadata validation, negative cache
#   • no per-request disk reads on cache hits
#   • background persistence: dirty tracking, dedupe, bounded queue,
#     periodic checkpoints, retry/backoff, shutdown flush, superseded skip
#   • save-before-evict (LRU + memory budget)
# ============================================================

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Dict, List

import joblib
import pytest

from app.config import Settings
from app.models.anomaly_detector import AnomalyDetector, build_anomaly_detector
from app.models.base_model import ModelKind
from app.models.model_registry import ModelRegistry
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_persister import ModelPersister
from app.persistence.model_store import ModelStore
from app.persistence.serialization import (
    MAGIC_CHUNKED,
    MAGIC_CHUNKED_RAW,
    MAGIC_RAW,
    MAGIC_ZLIB,
    deserialize_payload,
    is_new_format,
    serialize_payload,
)
from app.training.datasets import stable_rng


def _settings(tmp_path: Path, **overrides: Any) -> Settings:
    kwargs: Dict[str, Any] = dict(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
        provisioning_feature_version="1.0.0-test",
        model_persist_enabled=False,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _features(seed: int = 1) -> List[Dict[str, float]]:
    rng = stable_rng(f"lifecycle-{seed}", seed)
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
    """Anomaly detector with tiny HST config so tests stay fast."""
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


# =============================================================================
# Serialization
# =============================================================================

class TestSerialization:
    def test_small_payload_roundtrip_zlib_and_raw(self):
        payload = {"format": "x", "algorithm": {"w": 1.5}, "meta": {"n": 3}}
        for level, magic in ((0, MAGIC_RAW), (3, MAGIC_ZLIB)):
            blob = serialize_payload(payload, compress=level)
            assert blob[:4] == magic
            assert is_new_format(blob)
            assert deserialize_payload(blob) == payload

    def test_hst_chunked_roundtrip_is_equivalent(self):
        det = _small_anomaly("org-ser", learn=30)
        payload = det.export_state()
        feats = _features(1)[0]

        before_score = det.score_one(feats)
        for level in (0, 3):
            yields: List[int] = []
            blob = serialize_payload(
                payload, compress=level, yield_cb=lambda: yields.append(1)
            )
            assert blob[:4] in (MAGIC_CHUNKED, MAGIC_CHUNKED_RAW)
            # One yield per tree + container yield
            assert len(yields) >= det._hst_params["n_trees"]

            restored = deserialize_payload(blob)
            restored_det = AnomalyDetector("org-ser", n_trees=4, height=5, window_size=20)
            restored_det.import_state(restored)
            assert restored_det.n_learned == det.n_learned
            after_score = restored_det.score_one(feats)
            assert after_score.score == pytest.approx(before_score.score, abs=1e-12)

            # Continued learning must stay identical
            for f in _features(3)[:10]:
                det.learn_one(f)
                restored_det.learn_one(f)
            assert restored_det.n_learned == det.n_learned
            assert restored_det.score_one(feats).score == pytest.approx(
                det.score_one(feats).score, abs=1e-12
            )

    def test_legacy_joblib_blob_still_loads(self, tmp_path):
        payload = {"format": "zero-plus-model-v1", "meta": {"n_learned": 3}, "algorithm": {}}
        legacy_path = tmp_path / "legacy.joblib"
        joblib.dump(payload, legacy_path, compress=1)
        raw = legacy_path.read_bytes()

        assert not is_new_format(raw)
        assert deserialize_payload(raw) == payload

    def test_store_save_uses_new_format_and_loads_identically(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        org_id = "org-format"
        det = _small_anomaly(org_id, learn=25)
        feats = _features(1)[0]
        expected = det.score_one(feats).score

        assert store.save(det, force=True)
        blob = store.model_path(org_id, ModelKind.ANOMALY).read_bytes()
        assert blob[:4] == MAGIC_CHUNKED
        assert store.validate_model_kind(org_id, ModelKind.ANOMALY)[0] is True

        loaded = build_anomaly_detector(org_id)
        assert store.load_into(loaded)
        assert loaded.n_learned == det.n_learned
        assert loaded.score_one(feats).score == pytest.approx(expected, abs=1e-12)

    def test_corrupt_blob_rejected_safely(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        org_id = "org-corrupt"
        _prepare_org(store, org_id)
        store.model_path(org_id, ModelKind.ANOMALY).write_bytes(b"garbage-bytes")

        assert store.load_payload(org_id, ModelKind.ANOMALY) is None
        ok, reason = store.validate_model_kind(org_id, ModelKind.ANOMALY)
        assert ok is False
        assert "hash mismatch" in reason

    def test_legacy_joblib_org_model_loads_via_store(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        org_id = "org-legacy"
        # Write old-style joblib artifact + meta + index
        odir = store.org_dir(org_id)
        odir.mkdir(parents=True, exist_ok=True)
        payload = {"format": "zero-plus-model-v1", "meta": {}, "algorithm": {}}
        blob = odir / "anomaly.joblib"
        joblib.dump(payload, blob, compress=1)
        assert store.load_payload(org_id, ModelKind.ANOMALY) == payload


# =============================================================================
# Preload / RAM-first
# =============================================================================

class TestPreloadAndCache:
    def test_preload_loads_valid_and_skips_corrupt(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        for org_id in ("org-a", "org-b", "org-c"):
            _prepare_org(store, org_id)
        # Corrupt one org's blob
        store.model_path("org-b", ModelKind.ANOMALY).write_bytes(b"corrupt")

        registry = ModelRegistry(store=store, settings=settings)
        try:
            info = registry.preload()
            assert info["loaded"] == 2
            assert info["skipped"] >= 1
            assert info["failed"] == 0
            loaded = set(registry.list_loaded_orgs())
            assert {"org-a", "org-c"}.issubset(loaded)
            assert "org-b" not in loaded
            assert registry.get_or_create("org-b") is None
        finally:
            registry.close()

    def test_preload_respects_max_orgs_newest_first(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        for idx, org_id in enumerate(("org-old", "org-mid", "org-new")):
            _prepare_org(store, org_id)
            # Distinct versions/trained_at timestamps
            store.record_training_run(
                org_id, source="bootstrap", samples_used=25, size_profile="small"
            )
            time.sleep(0.01)
        registry = ModelRegistry(store=store, settings=settings)
        try:
            info = registry.preload(max_orgs=2)
            assert info["loaded"] == 2
            loaded = registry.list_loaded_orgs()
            assert "org-new" in loaded
            assert "org-old" not in loaded
        finally:
            registry.close()

    def test_cache_hit_does_not_read_disk(self, tmp_path, monkeypatch):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        _prepare_org(store, "org-hit")

        registry = ModelRegistry(store=store, settings=settings)
        try:
            assert registry.get_or_create("org-hit") is not None

            calls = {"read_index": 0, "load_payload": 0, "load_into": 0}
            orig_read_index = store.read_index
            orig_load_payload = store.load_payload
            orig_load_into = store.load_into

            def counting_read_index(org_id):
                calls["read_index"] += 1
                return orig_read_index(org_id)

            def counting_load_payload(org_id, kind):
                calls["load_payload"] += 1
                return orig_load_payload(org_id, kind)

            def counting_load_into(model, **kwargs):
                calls["load_into"] += 1
                return orig_load_into(model, **kwargs)

            monkeypatch.setattr(store, "read_index", counting_read_index)
            monkeypatch.setattr(store, "load_payload", counting_load_payload)
            monkeypatch.setattr(store, "load_into", counting_load_into)

            for _ in range(25):
                bundle = registry.get_or_create("org-hit")
                assert bundle is not None

            assert calls["read_index"] == 0
            assert calls["load_payload"] == 0
            assert calls["load_into"] == 0
            assert registry.stats()["cache_hits"] >= 25
        finally:
            registry.close()

    def test_missing_org_negative_cache_and_recovery(self, tmp_path):
        settings = _settings(tmp_path, missing_model_cache_ttl_sec=5.0)
        store = ModelStore(settings=settings)
        registry = ModelRegistry(store=store, settings=settings)
        try:
            calls = {"read_index": 0}
            orig = store.read_index

            def counting(org_id):
                calls["read_index"] += 1
                return orig(org_id)

            store.read_index = counting  # type: ignore[method-assign]

            assert registry.get_or_create("org-missing") is None
            first = calls["read_index"]
            for _ in range(10):
                assert registry.get_or_create("org-missing") is None
            # Negative cache absorbs the repeats
            assert calls["read_index"] == first
            assert registry.stats()["negative_hits"] >= 10

            # Model appears on disk -> negative cache invalidated by index change
            _prepare_org(store, "org-missing")
            bundle = registry.get_or_create("org-missing")
            assert bundle is not None
        finally:
            registry.close()

    def test_disk_version_bump_reloads_through_stat_cache(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        org_id = "org-version"
        _prepare_org(store, org_id)
        store.record_training_run(org_id, source="bootstrap", samples_used=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            v1 = registry.get_or_create(org_id)
            assert v1 is not None and v1.disk_version == 1
            assert registry.get_or_create(org_id) is v1

            # Worker writes v2 + bumps version
            _prepare_org(store, org_id, learn=35)
            store.record_training_run(org_id, source="traffic", samples_used=35)
            v2 = registry.get_or_create(org_id)
            assert v2 is not None
            assert v2 is not v1
            assert v2.disk_version == 2
            assert v2.anomaly.n_learned >= 35
        finally:
            registry.close()

    def test_preload_invalid_metadata_skipped(self, tmp_path):
        settings = _settings(tmp_path)
        store = ModelStore(settings=settings)
        _prepare_org(store, "org-meta")
        # Corrupt meta org_id
        meta_path = store.meta_path("org-meta", ModelKind.ANOMALY)
        meta = store.load_meta("org-meta", ModelKind.ANOMALY)
        meta["org_id"] = "someone-else"
        import json

        meta_path.write_text(json.dumps(meta), encoding="utf-8")

        registry = ModelRegistry(store=store, settings=settings)
        try:
            info = registry.preload()
            assert info["loaded"] == 0
            assert info["skipped"] >= 1
            assert registry.list_loaded_orgs() == []
        finally:
            registry.close()


# =============================================================================
# Background persistence (registry integration)
# =============================================================================

def _live_settings(tmp_path: Path, **overrides: Any) -> Settings:
    kwargs: Dict[str, Any] = dict(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
        provisioning_feature_version="1.0.0-test",
        model_persist_enabled=True,
        model_persist_interval_sec=60.0,
        model_persist_queue_size=32,
        model_persist_workers=1,
        model_persist_max_retries=3,
        model_persist_retry_backoff_sec=0.05,
        model_save_every_n=50,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _wait_until(predicate, timeout: float = 5.0, interval: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


class TestBackgroundPersistence:
    def test_request_path_does_not_write_disk_synchronously(self, tmp_path, monkeypatch):
        settings = _live_settings(tmp_path, model_save_every_n=1)
        store = ModelStore(settings=settings)
        org_id = "org-async"
        _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            assert bundle.dirty_seq == 0

            writes: List[Dict[str, Any]] = []
            completed: List[Dict[str, Any]] = []
            orig_write_blob = store.write_blob

            def slow_write_blob(org_id_, kind, payload, blob_bytes, **kwargs):
                entry = {
                    "thread": threading.current_thread().name,
                    "kind": str(kind),
                    "t": time.perf_counter(),
                }
                writes.append(entry)
                time.sleep(0.15)
                ok = orig_write_blob(org_id_, kind, payload, blob_bytes, **kwargs)
                completed.append(entry)
                return ok

            monkeypatch.setattr(store, "write_blob", slow_write_blob)

            feats = _features(1)[0]
            t0 = time.perf_counter()
            registry.score_and_learn(org_id, feats, learn=True)
            registry.score_and_learn(org_id, feats, learn=True)
            elapsed = time.perf_counter() - t0

            # Two learns trigger save at n=50 threshold, but the request path
            # must return without waiting for the slow background writes
            # (synchronous writes would take >= 0.3s for the first save alone).
            assert elapsed < 0.1
            assert completed == []
            assert bundle.dirty_seq >= 2

            assert _wait_until(lambda: bundle.saved_seq >= bundle.dirty_seq, timeout=5.0)
            assert len(writes) >= 2
            assert all(w["thread"].startswith("zp-model-persister") for w in writes)
        finally:
            registry.close()

    def test_threshold_enqueues_immediate_save(self, tmp_path):
        settings = _live_settings(tmp_path, model_save_every_n=50)
        store = ModelStore(settings=settings)
        org_id = "org-threshold"
        _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            feats = _features(1)[0]
            # Surge learns on every sample; anomaly may skip via anti-poisoning.
            for _ in range(24):
                registry.score_and_learn(org_id, feats, learn=True)
            assert registry.stats()["persister"]["accepted"] == 0
            assert bundle.is_dirty()

            # 25th learn brings surge to n=50 -> threshold enqueues an immediate save
            registry.score_and_learn(org_id, feats, learn=True)
            assert _wait_until(
                lambda: bundle.saved_seq >= bundle.dirty_seq, timeout=5.0
            )
            assert registry.stats()["persister"]["accepted"] >= 1
        finally:
            registry.close()

    def test_periodic_checkpoint_persists_sub_threshold_changes(self, tmp_path):
        settings = _live_settings(
            tmp_path, model_save_every_n=1000, model_persist_interval_sec=0.2
        )
        store = ModelStore(settings=settings)
        org_id = "org-checkpoint"
        _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            before = store.load_meta(org_id, ModelKind.SURGE)["n_learned"]
            registry.score_and_learn(org_id, _features(1)[0], learn=True)
            assert bundle.is_dirty()
            assert bundle.surge.n_learned > before

            assert _wait_until(
                lambda: store.load_meta(org_id, ModelKind.SURGE)["n_learned"]
                > before,
                timeout=5.0,
            )
            assert bundle.saved_seq >= bundle.dirty_seq
            persister_stats = registry.stats()["persister"]
            assert persister_stats["checkpoints"] >= 1
            assert persister_stats["saved"] >= 1
        finally:
            registry.close()

    def test_shutdown_flushes_dirty_models(self, tmp_path):
        settings = _live_settings(tmp_path, model_save_every_n=1000)
        store = ModelStore(settings=settings)
        org_id = "org-flush"
        _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        bundle = registry.get_or_create(org_id)
        assert bundle is not None
        registry.score_and_learn(org_id, _features(1)[0], learn=True)
        registry.score_and_learn(org_id, _features(1)[1], learn=True)
        assert bundle.is_dirty()
        expected = bundle.anomaly.n_learned

        registry.close()
        assert store.load_meta(org_id, ModelKind.ANOMALY)["n_learned"] == expected
        assert store.load_meta(org_id, ModelKind.SURGE)["n_learned"] >= expected - 2

    def test_superseded_bundle_is_not_written_by_persister(self, tmp_path):
        settings = _live_settings(tmp_path)
        store = ModelStore(settings=settings)
        org_id = "org-superseded"
        _prepare_org(store, org_id, learn=25)
        store.record_training_run(org_id, source="bootstrap", samples_used=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            v1 = registry.get_or_create(org_id)
            assert v1 is not None
            v1.dirty_seq = 5

            # Worker persists newer version + bumps index
            _prepare_org(store, org_id, learn=35)
            store.record_training_run(org_id, source="traffic", samples_used=35)
            meta_before = store.load_meta(org_id, ModelKind.ANOMALY)

            status = registry._persist_bundle(v1, seq=5)
            assert status == "superseded"
            meta_after = store.load_meta(org_id, ModelKind.ANOMALY)
            assert meta_after["n_learned"] == meta_before["n_learned"] >= 35
            assert "org-superseded" not in registry.list_loaded_orgs()
        finally:
            registry.close()

    def test_eviction_saves_dirty_bundle_before_evicting(self, tmp_path):
        settings = _live_settings(
            tmp_path, max_orgs_in_memory=8, model_save_every_n=1000
        )
        store = ModelStore(settings=settings)
        orgs = [f"org-lru-{i}" for i in range(9)]
        for org_id in orgs:
            _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings, max_orgs_in_memory=8)
        try:
            for org_id in orgs[:8]:
                assert registry.get_or_create(org_id) is not None
            # Learn on org-0 (dirty) then touch the other orgs so org-0 is LRU.
            registry.score_and_learn(orgs[0], _features(1)[0], learn=True)
            expected = registry._orgs[orgs[0]].anomaly.n_learned
            for org_id in orgs[1:8]:
                registry.get_or_create(org_id)

            assert registry.get_or_create(orgs[8]) is not None
            assert len(registry.list_loaded_orgs()) == 8
            assert orgs[0] not in registry.list_loaded_orgs()
            assert store.load_meta(orgs[0], ModelKind.ANOMALY)["n_learned"] == expected
            assert registry.stats()["evictions"] >= 1
        finally:
            registry.close()

    def test_memory_budget_triggers_eviction(self, tmp_path):
        settings = _live_settings(
            tmp_path, model_max_memory_mb=0.000001, model_save_every_n=1000
        )
        store = ModelStore(settings=settings)
        for org_id in ("org-mem-a", "org-mem-b"):
            _prepare_org(store, org_id, learn=25)

        registry = ModelRegistry(store=store, settings=settings)
        try:
            assert registry.get_or_create("org-mem-a") is not None
            assert registry.get_or_create("org-mem-b") is not None
            assert len(registry.list_loaded_orgs()) == 1
            assert registry.stats()["evictions"] >= 1
        finally:
            registry.close()


# =============================================================================
# Persister unit tests (dedupe / bounded queue / retry)
# =============================================================================

class _FakeBundle:
    def __init__(self, org_id: str, seq: int = 1):
        self.org_id = org_id
        self.dirty_seq = seq
        self.saved_seq = 0


class _FakeRegistry:
    def __init__(self, *, delay: float = 0.0, fail_times: int = 0):
        self.delay = delay
        self.fail_times = fail_times
        self.calls: List[str] = []
        self.failures_left = fail_times
        self.gate: threading.Event | None = None
        self.started = threading.Event()

    def collect_dirty_bundles(self):
        return []

    def _persist_bundle(self, bundle, *, seq, yield_cb=None):
        self.calls.append(bundle.org_id)
        self.started.set()
        if self.gate is not None:
            self.gate.wait(timeout=5.0)
        if self.delay:
            time.sleep(self.delay)
        if self.failures_left > 0:
            self.failures_left -= 1
            return "failed"
        bundle.saved_seq = max(bundle.saved_seq, seq)
        return "saved"


class TestModelPersister:
    def test_deduplicates_pending_jobs_per_org(self):
        fake = _FakeRegistry(delay=0.05)
        persister = ModelPersister(fake, max_pending=16, workers=1, checkpoint_interval_sec=60)
        try:
            bundle = _FakeBundle("org-1")
            results = [persister.enqueue("org-1", bundle, seq=1) for _ in range(5)]
            assert all(results)
            assert _wait_until(lambda: bundle.saved_seq >= 1, timeout=3.0)
            stats = persister.stats()
            assert stats["accepted"] == 1
            assert stats["deduped"] >= 4
            assert fake.calls.count("org-1") == 1
            assert stats["saved"] == 1
        finally:
            persister.stop(flush=True, timeout=3.0)

    def test_bounded_queue_drops_when_full(self):
        fake = _FakeRegistry()
        fake.gate = threading.Event()
        persister = ModelPersister(
            fake, max_pending=2, workers=1, checkpoint_interval_sec=60
        )
        try:
            assert persister.enqueue("org-1", _FakeBundle("org-1")) is True
            assert fake.started.wait(timeout=2.0)  # org-1 is inflight

            assert persister.enqueue("org-2", _FakeBundle("org-2")) is True
            assert persister.enqueue("org-3", _FakeBundle("org-3")) is True
            # Queue is full (2 pending) -> org-4 dropped
            assert persister.enqueue("org-4", _FakeBundle("org-4")) is False
            stats = persister.stats()
            assert stats["pending"] == 2
            assert stats["dropped"] == 1
        finally:
            fake.gate.set()
            persister.stop(flush=True, timeout=3.0)

    def test_retries_with_backoff_then_succeeds(self):
        fake = _FakeRegistry(fail_times=2)
        persister = ModelPersister(
            fake,
            max_pending=8,
            workers=1,
            checkpoint_interval_sec=60,
            max_retries=3,
            retry_backoff_sec=0.01,
        )
        try:
            bundle = _FakeBundle("org-retry")
            assert persister.enqueue("org-retry", bundle)
            assert _wait_until(lambda: bundle.saved_seq >= 1, timeout=5.0)
            stats = persister.stats()
            assert stats["failed"] == 2
            assert stats["delayed"] >= 2
            assert stats["saved"] == 1
            assert fake.calls.count("org-retry") == 3
        finally:
            persister.stop(flush=True, timeout=3.0)

    def test_gives_up_after_max_retries(self):
        fake = _FakeRegistry(fail_times=10)
        persister = ModelPersister(
            fake,
            max_pending=8,
            workers=1,
            checkpoint_interval_sec=60,
            max_retries=1,
            retry_backoff_sec=0.01,
        )
        try:
            bundle = _FakeBundle("org-fail")
            assert persister.enqueue("org-fail", bundle)
            assert _wait_until(
                lambda: persister.stats()["processed"] >= 2, timeout=3.0
            )
            stats = persister.stats()
            assert stats["failed"] == 2
            assert stats["pending"] == 0
            assert stats["saved"] == 0
        finally:
            persister.stop(flush=True, timeout=3.0)
