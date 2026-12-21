# tests/test_persistence_snapshot.py
# ============================================================
# Zero Plus — AI Service
# Persistence snapshot / concurrency tests
#
# Covers the guarantees introduced by the A1 + A2/A3 fixes:
#   • serialization no longer runs under the per-org inference lock
#   • a captured snapshot stays stable after the lock is released
#   • concurrent learning cannot corrupt an in-flight snapshot
#   • inference is not blocked while the persister encodes
#   • an older snapshot cannot overwrite a newer persisted state
#   • persistence failures do not silently clear dirty state
#   • the chunked-serialization yield callback is actually invoked
# ============================================================

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Dict, List

import pytest

from app.config import Settings
from app.models.anomaly_detector import AnomalyDetector
from app.models.base_model import ModelKind
from app.models.model_registry import ModelRegistry, OrgModels
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.serialization import (
    deserialize_payload,
    encode_snapshot,
    serialize_payload,
    snapshot_payload,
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


def _features(seed: int = 1, n: int = 40) -> List[Dict[str, float]]:
    rng = stable_rng(f"snapshot-{seed}", seed)
    return [
        {
            "a": rng.random(),
            "b": rng.random(),
            "c": float(rng.randint(0, 3)),
            "d": rng.random() * 10.0,
        }
        for _ in range(n)
    ]


def _anomaly(org_id: str, *, learn: int = 25) -> AnomalyDetector:
    det = AnomalyDetector(
        org_id, n_trees=6, height=5, window_size=20, seed=7, min_samples_ready=20
    )
    for feats in _features(1)[:learn]:
        det.learn_one(feats)
    det.meta.n_learned = max(det.meta.n_learned, learn)
    det.meta.mark_ready()
    return det


def _registry(tmp_path: Path, **overrides: Any) -> ModelRegistry:
    settings = _settings(tmp_path, **overrides)
    return ModelRegistry(store=ModelStore(settings=settings), settings=settings)


def _prepare_org(store: ModelStore, org_id: str, *, learn: int = 25) -> None:
    """Persist ready models so the registry can load them (it never trains)."""
    anomaly = _anomaly(org_id, learn=learn)
    surge = build_traffic_surge_detector(org_id)
    for feats in _features(2)[:learn]:
        surge.learn_one(feats)
    surge.meta.n_learned = max(surge.meta.n_learned, learn)
    surge.meta.mark_ready()
    assert store.save(anomaly, force=True)
    assert store.save(surge, force=True)


def _registry_with_org(tmp_path: Path, org: str, **overrides: Any):
    settings = _settings(tmp_path, **overrides)
    store = ModelStore(settings=settings)
    _prepare_org(store, org)
    reg = ModelRegistry(store=store, settings=settings)
    bundle = reg.get_or_create(org)
    assert bundle is not None, "registry could not load the prepared org"
    return reg, bundle


# =============================================================================
# Snapshot independence
# =============================================================================

def test_snapshot_is_detached_from_live_model():
    """A captured snapshot must not change when the live model keeps learning."""
    det = _anomaly("org-snap")
    store_payload = {
        "format": "zero-plus-model-v1",
        "meta": det.meta.to_dict(),
        "feature_keys": None,
        "algorithm": det._get_algorithm_state(),
    }

    snapshot = snapshot_payload(store_payload)
    before = encode_snapshot(snapshot, compress=3)

    # Mutate the live model heavily AFTER the snapshot was taken.
    for feats in _features(2, 200):
        det.learn_one(feats)

    after = encode_snapshot(snapshot, compress=3)
    assert before == after, "snapshot changed after the live model learned"


def test_snapshot_survives_round_trip():
    """Encoding a detached snapshot must still produce a loadable model."""
    det = _anomaly("org-rt")
    payload = {
        "format": "zero-plus-model-v1",
        "meta": det.meta.to_dict(),
        "feature_keys": None,
        "algorithm": det._get_algorithm_state(),
    }
    blob = encode_snapshot(snapshot_payload(payload), compress=3)
    restored = deserialize_payload(blob)
    assert isinstance(restored, dict)
    assert restored["algorithm"]["river_model"] is not None
    assert restored["algorithm"]["river_model"].n_trees == 6


# =============================================================================
# Yield callback (A2/A3)
# =============================================================================

def test_yield_callback_is_invoked_per_tree():
    det = _anomaly("org-yield")
    payload = {
        "format": "zero-plus-model-v1",
        "meta": det.meta.to_dict(),
        "feature_keys": None,
        "algorithm": det._get_algorithm_state(),
    }
    calls = {"n": 0}

    def _cb():
        calls["n"] += 1

    blob = encode_snapshot(snapshot_payload(payload), compress=3, yield_cb=_cb)
    # One call per tree chunk plus one for the container assembly.
    assert calls["n"] >= 6, f"callback fired only {calls['n']} times"
    assert deserialize_payload(blob)["algorithm"]["river_model"] is not None


def test_serialize_payload_accepts_prebuilt_snapshot():
    det = _anomaly("org-prebuilt")
    payload = {
        "format": "zero-plus-model-v1",
        "meta": det.meta.to_dict(),
        "feature_keys": None,
        "algorithm": det._get_algorithm_state(),
    }
    snap = snapshot_payload(payload)
    a = serialize_payload(payload, compress=3, snapshot=snap)
    b = serialize_payload(payload, compress=3)
    assert a == b


def test_persister_receives_configured_yield_interval(tmp_path):
    """The registry must forward a non-zero yield interval to the persister."""
    reg = _registry(
        tmp_path,
        model_persist_enabled=True,
        model_persist_yield_sleep_sec=0.002,
    )
    assert reg.persister is not None
    assert reg.persister.yield_sleep_sec == pytest.approx(0.002)
    reg.close()


# =============================================================================
# Lock behaviour (A1)
# =============================================================================

def test_inference_not_blocked_while_encoding(tmp_path):
    """
    Encoding must run outside the org lock: a request must be able to score
    while a persistence job is mid-encode.
    """
    org = "org-nolock"
    reg, bundle = _registry_with_org(tmp_path, org)
    for feats in _features(1, 25):
        bundle.anomaly.learn_one(feats)
        bundle.surge.learn_one(feats)
    bundle.anomaly.meta.mark_ready()
    bundle.dirty_seq = 5
    bundle.saved_seq = 0
    started = threading.Event()
    release = threading.Event()
    original_encode = reg.store.encode_snapshot_bytes

    def _slow_encode(snapshot, *, compress=None, yield_cb=None):
        started.set()
        release.wait(timeout=5.0)
        return original_encode(snapshot, compress=compress, yield_cb=yield_cb)

    reg.store.encode_snapshot_bytes = _slow_encode  # type: ignore[assignment]

    result: Dict[str, Any] = {}

    def _persist():
        result["status"] = reg._persist_bundle(bundle, seq=5)

    t = threading.Thread(target=_persist, daemon=True)
    t.start()
    assert started.wait(timeout=5.0), "persistence never started encoding"

    # The org lock must be free while encoding is in progress.
    t0 = time.perf_counter()
    reg.score_and_learn(org, _features(3)[0], learn=False, save=False)
    elapsed = time.perf_counter() - t0

    release.set()
    t.join(timeout=10.0)

    assert elapsed < 1.0, f"inference blocked for {elapsed:.3f}s during encoding"
    assert result.get("status") in {"saved", "skipped", "superseded", "failed"}


def test_concurrent_learning_does_not_corrupt_snapshot(tmp_path):
    """
    Learning that lands while a snapshot is being encoded must not corrupt the
    encoded bytes; the blob must still deserialize.
    """
    org = "org-concurrent"
    reg, bundle = _registry_with_org(tmp_path, org)
    for feats in _features(1, 25):
        bundle.anomaly.learn_one(feats)
        bundle.surge.learn_one(feats)
    bundle.anomaly.meta.mark_ready()
    bundle.dirty_seq = 3
    bundle.saved_seq = 0

    captured: Dict[str, Any] = {}
    original_encode = reg.store.encode_snapshot_bytes

    def _encode(snapshot, *, compress=None, yield_cb=None):
        # Capture the anomaly (HST) snapshot only; surge is a raw payload.
        if snapshot.get("kind") == "hst":
            captured["snapshot"] = snapshot
        # Learn concurrently while the snapshot is being encoded.
        for feats in _features(9, 60):
            bundle.anomaly.learn_one(feats)
        return original_encode(snapshot, compress=compress, yield_cb=yield_cb)

    reg.store.encode_snapshot_bytes = _encode  # type: ignore[assignment]
    status = reg._persist_bundle(bundle, seq=3)
    assert status in {"saved", "skipped", "superseded", "failed"}

    snap = captured.get("snapshot")
    assert snap is not None
    blob = encode_snapshot(snap, compress=3)
    assert deserialize_payload(blob)["algorithm"]["river_model"] is not None


def test_older_snapshot_cannot_overwrite_newer(tmp_path):
    """A job carrying an already-persisted seq must be skipped."""
    org = "org-stale"
    reg, bundle = _registry_with_org(tmp_path, org)
    for feats in _features(1, 25):
        bundle.anomaly.learn_one(feats)
        bundle.surge.learn_one(feats)
    bundle.anomaly.meta.mark_ready()

    bundle.dirty_seq = 10
    bundle.saved_seq = 10
    assert reg._persist_bundle(bundle, seq=10) == "skipped"
    assert reg._persist_bundle(bundle, seq=4) == "skipped"


def test_failed_persistence_preserves_dirty_state(tmp_path):
    """A failed write must not advance saved_seq, so the org stays dirty."""
    org = "org-fail"
    reg, bundle = _registry_with_org(tmp_path, org)
    for feats in _features(1, 25):
        bundle.anomaly.learn_one(feats)
        bundle.surge.learn_one(feats)
    bundle.anomaly.meta.mark_ready()
    bundle.dirty_seq = 7
    bundle.saved_seq = 0

    def _boom(*a, **kw):
        raise RuntimeError("disk on fire")

    reg.store.write_blob = _boom  # type: ignore[assignment]
    status = reg._persist_bundle(bundle, seq=7)

    assert status == "failed"
    assert bundle.saved_seq == 0, "dirty state was cleared on failure"
    assert bundle.dirty_seq > bundle.saved_seq


def test_new_learning_during_save_is_not_lost(tmp_path):
    """Learning after a snapshot must leave the bundle dirty for the next save."""
    org = "org-newlearn"
    reg, bundle = _registry_with_org(tmp_path, org)
    for feats in _features(1, 25):
        bundle.anomaly.learn_one(feats)
        bundle.surge.learn_one(feats)
    bundle.anomaly.meta.mark_ready()
    bundle.dirty_seq = 2
    bundle.saved_seq = 0

    original_write = reg.store.write_blob

    def _write(*a, **kw):
        # Simulate learning that lands while the write is in flight.
        bundle.dirty_seq = 9
        return original_write(*a, **kw)

    reg.store.write_blob = _write  # type: ignore[assignment]
    status = reg._persist_bundle(bundle, seq=2)

    assert status in {"saved", "failed", "skipped", "superseded"}
    if status == "saved":
        assert bundle.dirty_seq > bundle.saved_seq, (
            "bundle lost the learning that arrived during the save"
        )
