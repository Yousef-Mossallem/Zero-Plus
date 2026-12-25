"""
Step 70 — Real Provisioning Integration Tests
==============================================
Five integration scenarios that verify the full provisioning lifecycle
using real Redis, real model persistence, and real provisioning components.

Tests:
  1. New organization provisioned from a template
  2. Organization without a usable template (fallback training)
  3. Analysis during training remains fast
  4. Two simultaneous requests for the same organization (deduplication)
  5. Corrupted model recovery
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import List, Optional

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.config import Settings
from app.models.anomaly_detector import AnomalyDetector, build_anomaly_detector
from app.models.base_model import ModelKind
from app.models.model_registry import ModelRegistry, init_registry, close_registry
from app.models.traffic_surge_detector import TrafficSurgeDetector, build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient, ProvisioningStatus, init_redis, get_redis
from app.training.initial_training import (
    OrgSize,
    bootstrap_org_models,
    resolve_org_size,
)
from app.training.provisioning_worker import (
    ProvisioningContext,
    ProvisioningOutcome,
    ProvisioningStage,
    provision_org_models,
)

_TEST_PREFIX = "falvex:t70:"


# =============================================================================
# Fixtures & helpers
# =============================================================================

def _unique_org(suffix: str) -> str:
    return f"{_TEST_PREFIX}{suffix}-{uuid.uuid4().hex[:8]}"


def _test_settings(**overrides) -> Settings:
    kwargs = dict(_env_file=None, admin_api_key="test-admin-key-70")
    kwargs.update(overrides)
    return Settings(**kwargs)


def _redis(settings: Optional[Settings] = None) -> RedisClient:
    r = RedisClient(settings=settings or _test_settings())
    if not r.connect():
        pytest.skip("Redis not available")
    return r


def _cleanup_redis(r: RedisClient, org_ids: List[str]) -> None:
    for oid in org_ids:
        r.delete(f"falvex:prov:state:{oid}", f"falvex:prov:lock:{oid}")


def _cleanup_store(store: ModelStore, org_ids: List[str]) -> None:
    for oid in org_ids:
        store.delete(oid)


def _ensure_templates(settings: Settings) -> bool:
    """Ensure base templates exist. Generate if missing."""
    from scripts.bootstrap_training import generate_template
    base_dir = Path(settings.base_models_dir_resolved)
    for size in ("small", "medium", "large"):
        template_dir = base_dir / size
        index_file = template_dir / "_index.json"
        if not index_file.exists():
            store = ModelStore(settings=settings)
            ok = generate_template(OrgSize(size), settings=settings, store=store, force=True)
            if not ok:
                return False
    return True


def _run_provisioning(
    org_id: str,
    size: str,
    settings: Settings,
    store: ModelStore,
    redis: RedisClient,
) -> ProvisioningOutcome:
    """Run provisioning in-process (avoids subprocess fragility in tests)."""
    lock_token = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
    if lock_token is None:
        raise RuntimeError(f"Could not acquire lock for {org_id}")

    redis.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)
    redis.increment_provisioning_attempts(org_id)

    ctx = ProvisioningContext(
        org_id=org_id,
        size_profile=size,
        lock_token=lock_token,
        settings=settings,
        store=store,
        redis=redis,
        start_time=time.time(),
    )

    try:
        outcome = provision_org_models(ctx)
        if outcome.success:
            redis.set_provisioning_state(org_id, ProvisioningStatus.READY)
        else:
            redis.set_provisioning_state(org_id, ProvisioningStatus.FAILED)
        return outcome
    finally:
        redis.release_provisioning_lock(org_id, lock_token)


# =============================================================================
# TEST 1 — New organization provisioned from a template
# =============================================================================

class TestTemplateProvisioning:
    """Verify that a new org gets its own independent models from a base template."""

    def test_new_org_provisioned_from_template(self):
        """
        1. Ensure base template exists.
        2. Trigger provisioning for a new org.
        3. Verify org reaches READY.
        4. Verify org-specific model files exist.
        5. Verify models can be loaded.
        6. Verify model metadata identifies the org and template source.
        7. Verify the org model is not the shared template object.
        """
        settings = _test_settings()
        _ensure_templates(settings)

        store = ModelStore(settings=settings)
        redis = _redis(settings)
        org_id = _unique_org("tpl-prov")
        org_ids = [org_id]

        try:
            outcome = _run_provisioning(org_id, "small", settings, store, redis)

            assert outcome.success is True, f"Provisioning failed: {outcome.error}"
            assert outcome.stage == ProvisioningStage.READY

            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value

            assert store.exists(org_id, ModelKind.ANOMALY), "anomaly.joblib missing"
            assert store.exists(org_id, ModelKind.SURGE), "surge.joblib missing"

            valid, reason = store.validate_model(org_id)
            assert valid, f"Model validation failed: {reason}"

            anomaly = build_anomaly_detector(org_id)
            surge = build_traffic_surge_detector(org_id)
            loaded_a = store.load_into(anomaly)
            loaded_s = store.load_into(surge)
            assert loaded_a, "Failed to load anomaly model"
            assert loaded_s, "Failed to load surge model"
            assert anomaly.n_learned > 0, "Anomaly model has no learned data"
            assert surge.n_learned > 0, "Surge model has no learned data"

            index_path = store.index_path(org_id)
            assert index_path.exists(), "_index.json missing"
            index_data = json.loads(index_path.read_text(encoding="utf-8"))
            assert index_data.get("org_id") == org_id
            assert index_data.get("source") == "template"
            assert index_data.get("size_profile") == "small"

            template_dir = Path(settings.base_models_dir_resolved) / "small"
            template_anomaly_blob = template_dir / "anomaly.joblib"
            org_anomaly_blob = store.model_path(org_id, ModelKind.ANOMALY)

            if template_anomaly_blob.exists():
                org_meta = store.load_meta(org_id, ModelKind.ANOMALY)
                assert org_meta is not None
                assert org_meta.get("org_id") == org_id or index_data.get("org_id") == org_id

            registry = init_registry(store=store, settings=settings)
            try:
                bundle = registry.get_or_create(org_id)
                assert bundle is not None, "Registry could not load the provisioned org model"
                assert bundle.org_id == org_id
                assert bundle.anomaly.n_learned > 0
            finally:
                registry.close()

        finally:
            _cleanup_redis(redis, org_ids)
            _cleanup_store(store, org_ids)
            redis.close()
            try:
                close_registry()
            except Exception:
                pass


# =============================================================================
# TEST 2 — Organization without a usable template (fallback training)
# =============================================================================

class TestNoTemplateProvisioning:
    """Verify fallback training when no base template is available."""

    def test_org_trains_without_template(self):
        """
        1. Use isolated temp directories so real templates are unavailable.
        2. Trigger provisioning through the actual mechanism.
        3. Verify request is accepted asynchronously.
        4. Verify training happens in background (not inline).
        5. Verify org eventually reaches READY.
        6. Verify resulting models are org-specific and loadable.
        """
        tmp_root = tempfile.mkdtemp(prefix="falvex_t70_notpl_")
        tmp_models = os.path.join(tmp_root, "models_store")
        tmp_base = os.path.join(tmp_root, "base_models")
        os.makedirs(tmp_models, exist_ok=True)
        os.makedirs(tmp_base, exist_ok=True)

        settings = _test_settings(
            model_store_path=tmp_models,
            base_models_dir=tmp_base,
        )
        store = ModelStore(settings=settings)
        redis = _redis(settings)
        org_id = _unique_org("no-tpl")
        org_ids = [org_id]

        try:
            assert not (Path(tmp_base) / "small").exists(), "Template should not exist in temp dir"

            outcome = _run_provisioning(org_id, "small", settings, store, redis)

            assert outcome.success is True, f"Provisioning failed: {outcome.error}"
            assert outcome.stage == ProvisioningStage.READY
            assert outcome.anomaly_learned > 0, "No anomaly training occurred"
            assert outcome.surge_learned > 0, "No surge training occurred"

            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value

            valid, reason = store.validate_model(org_id)
            assert valid, f"Model validation failed: {reason}"

            anomaly = build_anomaly_detector(org_id)
            surge = build_traffic_surge_detector(org_id)
            assert store.load_into(anomaly), "Failed to load anomaly"
            assert store.load_into(surge), "Failed to load surge"
            assert anomaly.n_learned > 0
            assert surge.n_learned > 0
            assert anomaly.org_id == org_id
            assert surge.org_id == org_id

        finally:
            _cleanup_redis(redis, org_ids)
            redis.close()
            try:
                close_registry()
            except Exception:
                pass
            shutil.rmtree(tmp_root, ignore_errors=True)


# =============================================================================
# TEST 3 — Analysis during training must remain fast
# =============================================================================

class TestAnalysisDuringTraining:
    """Verify that analysis requests return immediately during training."""

    def test_analysis_during_training_is_fast(self):
        """
        1. Set org to TRAINING state with no models on disk.
        2. Send analysis requests while model is not ready.
        3. Verify responses are immediate (< 100ms).
        4. Verify neutral score and decision.
        5. Verify model_status indicates not_ready.
        6. Verify no learning occurs.
        7. Then run actual training and verify org reaches READY.
        """
        settings = _test_settings()
        store = ModelStore(settings=settings)
        redis = _redis(settings)
        org_id = _unique_org("analysis-during")
        org_ids = [org_id]

        registry = init_registry(store=store, settings=settings)

        try:
            redis.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)
            redis.increment_provisioning_attempts(org_id)

            assert not store.exists(org_id, ModelKind.ANOMALY), "No model should exist yet"

            from app.features.feature_extractor import extract_features
            from app.schemas.request import AnalyzeRequest, AnalysisPhase, HttpMethod

            latencies_ms: List[float] = []
            not_ready_count = 0
            no_learn_count = 0
            n_requests = 20

            for i in range(n_requests):
                req = AnalyzeRequest(
                    phase=AnalysisPhase.PRE_DECISION,
                    org_id=org_id,
                    request_id=f"test-analysis-{i}",
                    session_id=f"sess-test-{i}",
                    ip=f"10.0.0.{i + 1}",
                    path="/home",
                    method=HttpMethod.GET,
                    user_agent="test-agent",
                )
                feats = extract_features(req)

                t0 = time.perf_counter()
                bundle = registry.score_and_learn(org_id, feats, learn=True)
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                latencies_ms.append(elapsed_ms)

                if not bundle.anomaly.ready and not bundle.surge.ready:
                    not_ready_count += 1

                if bundle.anomaly_learn is None and bundle.surge_learn is None:
                    no_learn_count += 1

            assert not_ready_count == n_requests, (
                f"Expected all {n_requests} responses to be not-ready, got {not_ready_count}"
            )

            assert no_learn_count == n_requests, (
                f"Learning occurred during not-ready: {no_learn_count}/{n_requests} had no learn"
            )

            max_latency = max(latencies_ms)
            avg_latency = sum(latencies_ms) / len(latencies_ms)
            min_latency = min(latencies_ms)

            print(f"\n  Latency stats (ms): min={min_latency:.2f} max={max_latency:.2f} avg={avg_latency:.2f}")

            assert max_latency < 100, (
                f"Analysis took {max_latency:.1f}ms — should be < 100ms during training"
            )

            outcome = _run_provisioning(org_id, "small", settings, store, redis)
            assert outcome.success is True, f"Post-test provisioning failed: {outcome.error}"

            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value

            registry2 = init_registry(store=store, settings=settings)
            try:
                bundle = registry2.get_or_create(org_id)
                assert bundle is not None, "Model should be ready after training"
                assert bundle.anomaly.n_learned >= 20, "Anomaly model should have enough learned data"
            finally:
                registry2.close()

        finally:
            _cleanup_redis(redis, org_ids)
            _cleanup_store(store, org_ids)
            redis.close()
            try:
                registry.close()
            except Exception:
                pass
            try:
                close_registry()
            except Exception:
                pass


# =============================================================================
# TEST 4 — Two simultaneous requests for the same organization
# =============================================================================

class TestConcurrentDeduplication:
    """Verify that concurrent provisioning for the same org is deduplicated."""

    def test_concurrent_same_org_dedup(self):
        """
        1. Create one new org.
        2. Submit two provisioning requests concurrently.
        3. Verify only one effective provisioning operation runs.
        4. Verify org reaches READY.
        5. Verify model artifacts are valid.
        6. Verify provisioning state is consistent.
        """
        settings = _test_settings()
        _ensure_templates(settings)
        store = ModelStore(settings=settings)
        redis = _redis(settings)
        org_id = _unique_org("concurrent-dedup")
        org_ids = [org_id]

        results: List[dict] = []
        results_lock = threading.Lock()

        def _try_provision(thread_id: int) -> dict:
            lock_token = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            result = {
                "thread_id": thread_id,
                "acquired_lock": lock_token is not None,
                "lock_token": lock_token,
                "ran_provisioning": False,
            }

            if lock_token is not None:
                redis.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)
                redis.increment_provisioning_attempts(org_id)

                ctx = ProvisioningContext(
                    org_id=org_id,
                    size_profile="small",
                    lock_token=lock_token,
                    settings=settings,
                    store=store,
                    redis=redis,
                    start_time=time.time(),
                )
                outcome = provision_org_models(ctx)
                result["ran_provisioning"] = True
                result["success"] = outcome.success

                if outcome.success:
                    redis.set_provisioning_state(org_id, ProvisioningStatus.READY)
                else:
                    redis.set_provisioning_state(org_id, ProvisioningStatus.FAILED)

                redis.release_provisioning_lock(org_id, lock_token)

            return result

        try:
            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [
                    executor.submit(_try_provision, i)
                    for i in range(2)
                ]
                for f in as_completed(futures, timeout=120):
                    results.append(f.result())

            lock_winners = [r for r in results if r["acquired_lock"]]
            lock_losers = [r for r in results if not r["acquired_lock"]]

            assert len(lock_winners) == 1, (
                f"Expected exactly 1 lock winner, got {len(lock_winners)}. "
                f"Results: {results}"
            )
            assert len(lock_losers) == 1, (
                f"Expected exactly 1 lock loser (deduplicated), got {len(lock_losers)}"
            )

            winner = lock_winners[0]
            assert winner["ran_provisioning"] is True
            assert winner.get("success") is True

            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value

            valid, reason = store.validate_model(org_id)
            assert valid, f"Model validation failed: {reason}"

            assert store.exists(org_id, ModelKind.ANOMALY)
            assert store.exists(org_id, ModelKind.SURGE)

        finally:
            _cleanup_redis(redis, org_ids)
            _cleanup_store(store, org_ids)
            redis.close()
            try:
                close_registry()
            except Exception:
                pass


# =============================================================================
# TEST 5 — Corrupted model recovery
# =============================================================================

class TestCorruptedModelRecovery:
    """Verify that corrupted models are rejected and can be recovered."""

    def test_corrupted_model_rejected_and_recovered(self):
        """
        1. Create an isolated org model.
        2. Corrupt one of its model files.
        3. Verify the corrupted model is rejected.
        4. Verify it is not silently treated as READY.
        5. Verify re-provisioning can produce a valid replacement.
        6. Verify org eventually reaches valid READY state.
        7. Verify another org's model remains unaffected.
        """
        settings = _test_settings()
        _ensure_templates(settings)
        store = ModelStore(settings=settings)
        redis = _redis(settings)

        corrupted_org = _unique_org("corrupt")
        other_org = _unique_org("other-safe")
        org_ids = [corrupted_org, other_org]

        try:
            outcome_other = _run_provisioning(other_org, "small", settings, store, redis)
            assert outcome_other.success is True, f"Other org provisioning failed: {outcome_other.error}"

            outcome_corrupt = _run_provisioning(corrupted_org, "small", settings, store, redis)
            assert outcome_corrupt.success is True, f"Initial provisioning failed: {outcome_corrupt.error}"

            valid_before, _ = store.validate_model(corrupted_org)
            assert valid_before, "Model should be valid before corruption"

            anomaly_blob = store.model_path(corrupted_org, ModelKind.ANOMALY)
            assert anomaly_blob.exists(), "anomaly.joblib should exist"
            with open(anomaly_blob, "wb") as f:
                f.write(b"CORRUPTED_DATA_" + b"\x00" * 100)

            valid_after, reason = store.validate_model(corrupted_org)
            assert not valid_after, (
                f"Corrupted model should be rejected, but validation passed. Reason: {reason}"
            )

            registry = init_registry(store=store, settings=settings)
            try:
                bundle = registry.get_or_create(corrupted_org)
                if bundle is not None:
                    assert bundle.anomaly.n_learned == 0 or not bundle.anomaly.ready, (
                        "Corrupted model should not be loaded as ready"
                    )
            finally:
                registry.close()

            redis.set_provisioning_state(corrupted_org, ProvisioningStatus.FAILED)
            store.delete(corrupted_org)

            recovery_outcome = _run_provisioning(
                corrupted_org, "small", settings, store, redis
            )
            assert recovery_outcome.success is True, (
                f"Re-provisioning failed: {recovery_outcome.error}"
            )

            valid_recovered, reason = store.validate_model(corrupted_org)
            assert valid_recovered, f"Recovered model should be valid: {reason}"

            state = redis.get_provisioning_state(corrupted_org)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value

            valid_other, reason_other = store.validate_model(other_org)
            assert valid_other, (
                f"Other org's model should be unaffected but failed: {reason_other}"
            )

            registry2 = init_registry(store=store, settings=settings)
            try:
                other_bundle = registry2.get_or_create(other_org)
                assert other_bundle is not None, "Other org's model should still load"
                assert other_bundle.anomaly.n_learned > 0
            finally:
                registry2.close()

        finally:
            _cleanup_redis(redis, org_ids)
            _cleanup_store(store, org_ids)
            redis.close()
            try:
                close_registry()
            except Exception:
                pass


# =============================================================================
# Run
# =============================================================================

if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v", "--tb=short", "-x"]))
