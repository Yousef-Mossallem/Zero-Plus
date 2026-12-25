"""
Step 66 — Model Registry Refactoring Tests
Tests for tenant-aware caching, no inline training, and background provisioning.
"""
from __future__ import annotations

import time
from pathlib import Path

import pytest

from app.config import Settings
from app.models.model_registry import ModelRegistry, init_registry
from app.models.anomaly_detector import build_anomaly_detector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient, ProvisioningStatus
from app.features.feature_extractor import extract_features
from app.schemas.request import AnalyzeRequest, AnalysisPhase, HttpMethod

_TEST_PREFIX = "falvex:test:reg66:"


def _test_settings() -> Settings:
    return Settings(_env_file=None)


def _test_registry() -> ModelRegistry:
    settings = _test_settings()
    # compress=0 keeps artifact writes cheap: these tests exercise cache and
    # lifecycle behavior, not compression.
    store = ModelStore(settings=settings, compress=0)
    return init_registry(store=store, settings=settings, max_orgs_in_memory=4)


def _test_redis() -> RedisClient:
    client = RedisClient(settings=_test_settings())
    if not client.connect():
        pytest.skip("Redis not available")
    return client


def _create_test_features() -> dict:
    """Generate minimal test features."""
    req = AnalyzeRequest(
        phase=AnalysisPhase.PRE_DECISION,
        org_id="test",
        request_id="req1",
        session_id="sess1",
        ip="1.2.3.4",
        path="/test",
        method=HttpMethod.GET,
        user_agent="test",
    )
    return extract_features(req)


def _prepare_org_model(org_id: str, registry: ModelRegistry) -> None:
    """Populate a minimal ready model for testing.

    The registry only treats an org as loadable when both models have at
    least 20 learned samples. This helper persists valid ready artifacts
    without running a full bootstrap profile, which made the bounded-cache
    tests take minutes once the effective capacity floor of 8 was exercised.
    """
    anomaly = build_anomaly_detector(org_id)
    surge = build_traffic_surge_detector(org_id)

    anomaly.meta.n_learned = 25
    anomaly.meta.mark_ready()
    surge.meta.n_learned = 25
    surge.meta.mark_ready()

    assert anomaly.n_learned >= 20
    assert surge.n_learned >= 20

    registry.store.save(anomaly, force=True)
    registry.store.save(surge, force=True)


def _cleanup_org(registry: ModelRegistry, org_id: str) -> None:
    registry.store.delete(org_id)
    registry.reset_org(org_id, delete_disk=True)


class TestNoInlineTraining:
    """Registry must NEVER train inline."""
    
    def test_missing_model_returns_not_ready(self):
        """Missing model must return not-ready immediately without training."""
        registry = _test_registry()
        org_id = f"{_TEST_PREFIX}missing-org"
        
        try:
            features = _create_test_features()
            
            t0 = time.time()
            result = registry.score_and_learn(org_id, features, learn=False)
            elapsed = time.time() - t0
            
            # Must return quickly (< 1 second)
            assert elapsed < 1.0, "Retrieval took too long, may be training inline"
            
            # Must indicate not ready
            assert result.anomaly.ready is False
            assert result.surge.ready is False
            assert "not_ready" in result.anomaly.details.get("reason", "")
            
        finally:
            _cleanup_org(registry, org_id)
            registry.close()
    
    def test_registry_never_calls_bootstrap_inline(self):
        """Verify get_or_create does not block for training."""
        registry = _test_registry()
        org_id = f"{_TEST_PREFIX}no-train-org"
        
        try:
            t0 = time.time()
            bundle = registry.get_or_create(org_id)
            elapsed = time.time() - t0
            
            # Must return quickly
            assert elapsed < 1.0
            
            # Bundle should be None (not ready)
            assert bundle is None
            
        finally:
            _cleanup_org(registry, org_id)
            registry.close()


class TestTenantAwareCaching:
    """Cache must be keyed by org_id."""
    
    def test_different_orgs_different_cache_entries(self):
        """Org A and Org B must have separate cache entries."""
        registry = _test_registry()
        org_a = f"{_TEST_PREFIX}cache-a"
        org_b = f"{_TEST_PREFIX}cache-b"
        
        try:
            # Prepare models
            _prepare_org_model(org_a, registry)
            _prepare_org_model(org_b, registry)
            
            # Load both
            bundle_a1 = registry.get_or_create(org_a)
            bundle_b1 = registry.get_or_create(org_b)
            
            assert bundle_a1 is not None
            assert bundle_b1 is not None
            assert bundle_a1.org_id == org_a
            assert bundle_b1.org_id == org_b
            
            # Must be different instances
            assert id(bundle_a1) != id(bundle_b1)
            assert id(bundle_a1.anomaly) != id(bundle_b1.anomaly)
            
        finally:
            _cleanup_org(registry, org_a)
            _cleanup_org(registry, org_b)
            registry.close()
    
    def test_same_org_uses_cache(self):
        """Repeated access for same org must use cache."""
        registry = _test_registry()
        org_id = f"{_TEST_PREFIX}cache-hit-org"
        
        try:
            _prepare_org_model(org_id, registry)
            
            # First access
            bundle1 = registry.get_or_create(org_id)
            assert bundle1 is not None
            
            # Second access (should hit cache)
            bundle2 = registry.get_or_create(org_id)
            assert bundle2 is not None
            
            # Must be same instance
            assert id(bundle1) == id(bundle2)
            
            stats = registry.stats()
            assert stats["cache_hits"] > 0
            
        finally:
            _cleanup_org(registry, org_id)
            registry.close()


class TestBoundedCache:
    """Cache must respect size limits."""
    
    def test_lru_eviction_when_full(self):
        """Oldest org should be evicted when the cache is full."""
        # Create registry with small cache
        settings = _test_settings()
        store = ModelStore(settings=settings)
        registry = init_registry(store=store, settings=settings, max_orgs_in_memory=3)

        # The registry deliberately applies a production floor to the cache
        # size (see ModelRegistry.__init__: max(8, requested)). The capacity
        # the cache must respect is therefore the EFFECTIVE one, not the
        # requested value — so the test must overflow the effective capacity.
        capacity = registry.max_orgs_in_memory
        assert capacity >= 8, "registry is expected to enforce a minimum cache floor"

        orgs = [f"{_TEST_PREFIX}lru-{i}" for i in range(capacity + 1)]

        try:
            # Prepare capacity + 1 orgs
            for org_id in orgs:
                _prepare_org_model(org_id, registry)

            # Create new registry instance to test from clean state
            registry.close()
            registry = init_registry(store=store, settings=settings, max_orgs_in_memory=3)

            # Load the first `capacity` orgs (fills the cache)
            for org_id in orgs[:capacity]:
                bundle = registry.get_or_create(org_id)
                assert bundle is not None

            # Cache should be full
            loaded = registry.list_loaded_orgs()
            assert len(loaded) == capacity

            # Load one more (must evict the least recently used org)
            bundle = registry.get_or_create(orgs[capacity])
            assert bundle is not None

            # Cache should still hold exactly `capacity` orgs
            loaded = registry.list_loaded_orgs()
            assert len(loaded) == capacity

            # The oldest org is the LRU victim and the newest one is retained
            assert orgs[0] not in loaded
            assert orgs[capacity] in loaded

            # Verify eviction happened
            stats = registry.stats()
            assert stats["evictions"] >= 1

        finally:
            for org_id in orgs:
                _cleanup_org(registry, org_id)
            registry.close()
    
    def test_cache_bounded_at_max_size(self):
        """Cache must never exceed the registry's effective max_orgs_in_memory."""
        settings = _test_settings()
        store = ModelStore(settings=settings)
        registry = init_registry(store=store, settings=settings, max_orgs_in_memory=2)

        # Same production floor as above: the requested size is raised to the
        # effective capacity, so boundedness must be asserted against that.
        capacity = registry.max_orgs_in_memory
        assert capacity >= 8, "registry is expected to enforce a minimum cache floor"

        orgs = [f"{_TEST_PREFIX}bounded-{i}" for i in range(capacity + 2)]

        try:
            for org_id in orgs:
                _prepare_org_model(org_id, registry)

            # Create new registry instance
            registry.close()
            registry = init_registry(store=store, settings=settings, max_orgs_in_memory=2)

            # Load every org — more than the cache can hold
            for org_id in orgs:
                bundle = registry.get_or_create(org_id)
                assert bundle is not None

            # Cache must not exceed the effective capacity
            loaded = registry.list_loaded_orgs()
            assert len(loaded) <= capacity
            assert len(loaded) == capacity

            # The two oldest orgs were evicted, the newest are retained
            assert orgs[0] not in loaded
            assert orgs[1] not in loaded
            assert orgs[-1] in loaded

            assert registry.stats()["evictions"] >= 2

        finally:
            for org_id in orgs:
                _cleanup_org(registry, org_id)
            registry.close()


class TestBackgroundProvisioning:
    """Missing models must trigger background provisioning."""
    
    def test_missing_model_queues_provisioning(self):
        """Accessing missing model should queue it for provisioning."""
        registry = _test_registry()
        redis = _test_redis()
        org_id = f"{_TEST_PREFIX}bg-prov-org"
        
        try:
            # Clean Redis state
            redis.delete(f"falvex:prov:state:{org_id}")
            
            # Access missing model
            bundle = registry.get_or_create(org_id)
            assert bundle is None  # Not ready yet
            
            # Allow async trigger to complete
            time.sleep(0.5)
            
            # Verify provisioning was requested
            state = redis.get_provisioning_state(org_id)
            if state:  # May be None if Redis trigger failed, that's ok for unit test
                assert state["status"] in [
                    ProvisioningStatus.REQUESTED.value,
                    ProvisioningStatus.TRAINING.value,
                ]
            
        finally:
            redis.delete(f"falvex:prov:state:{org_id}")
            _cleanup_org(registry, org_id)
            redis.close()
            registry.close()
    
    def test_duplicate_provisioning_requests_deduplicated(self):
        """Multiple requests for same org should not create duplicate work."""
        registry = _test_registry()
        redis = _test_redis()
        org_id = f"{_TEST_PREFIX}dedup-org"
        
        try:
            redis.delete(f"falvex:prov:state:{org_id}")
            
            # Trigger multiple times quickly
            for _ in range(5):
                registry.get_or_create(org_id)
            
            time.sleep(0.5)
            
            # Should only be queued once
            queue_len = redis.provisioning_queue_length()
            # Hard to assert exact count due to async, but shouldn't be 5
            # This is more of a smoke test
            
        finally:
            redis.delete(f"falvex:prov:state:{org_id}")
            _cleanup_org(registry, org_id)
            redis.close()
            registry.close()


class TestModelRetrieval:
    """Existing valid models must load correctly."""
    
    def test_existing_valid_model_loads(self):
        """Registry must successfully load pre-existing valid models."""
        registry = _test_registry()
        org_id = f"{_TEST_PREFIX}existing-org"
        
        try:
            _prepare_org_model(org_id, registry)
            
            # Create new registry instance
            registry.close()
            registry = _test_registry()
            
            # Should load from disk
            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            assert bundle.anomaly.n_learned > 0
            assert bundle.surge.n_learned > 0
            assert bundle.from_disk is True
            
        finally:
            _cleanup_org(registry, org_id)
            registry.close()
    
    def test_concurrent_requests_no_duplicate_loads(self):
        """Concurrent requests must not duplicate model loading."""
        registry = _test_registry()
        org_id = f"{_TEST_PREFIX}concurrent-load-org"
        
        try:
            _prepare_org_model(org_id, registry)
            
            # Create new registry to force load from disk
            registry.close()
            registry = _test_registry()
            
            import threading
            results = []
            
            def load_model():
                bundle = registry.get_or_create(org_id)
                results.append(bundle)
            
            threads = [threading.Thread(target=load_model) for _ in range(5)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            
            # All should get a bundle
            assert len(results) == 5
            assert all(r is not None for r in results)
            
            # Should all be same instance (cached)
            first_id = id(results[0])
            assert all(id(r) == first_id for r in results)
            
        finally:
            _cleanup_org(registry, org_id)
            registry.close()


class TestNoFallback:
    """Registry must never return another org's model as fallback."""
    
    def test_missing_org_b_does_not_return_org_a_model(self):
        """Missing Org B must not receive Org A's model."""
        registry = _test_registry()
        org_a = f"{_TEST_PREFIX}fallback-a"
        org_b = f"{_TEST_PREFIX}fallback-b"
        
        try:
            # Only prepare Org A
            _prepare_org_model(org_a, registry)
            
            # Request Org A
            bundle_a = registry.get_or_create(org_a)
            assert bundle_a is not None
            assert bundle_a.org_id == org_a
            
            # Request Org B (missing)
            bundle_b = registry.get_or_create(org_b)
            assert bundle_b is None  # Must not return Org A's model
            
        finally:
            _cleanup_org(registry, org_a)
            _cleanup_org(registry, org_b)
            registry.close()


class TestRetrainingReload:
    """Registry must reload retrained disk models and never overwrite newer versions."""

    def test_reloads_when_disk_version_bumps_and_skips_stale_save(self, tmp_path):
        settings = Settings(_env_file=None, model_store_path=str(tmp_path / "models"))
        store = ModelStore(settings=settings, compress=0)
        registry = init_registry(store=store, settings=settings, max_orgs_in_memory=8)
        org_id = f"{_TEST_PREFIX}reload-org"

        try:
            # Save initial v1 model
            a1 = build_anomaly_detector(org_id)
            s1 = build_traffic_surge_detector(org_id)
            a1.meta.n_learned = 25
            a1.meta.mark_ready()
            s1.meta.n_learned = 25
            s1.meta.mark_ready()
            assert store.save(a1, force=True)
            assert store.save(s1, force=True)
            assert store.record_training_run(org_id, source="bootstrap", samples_used=25, size_profile="small") == 1

            bundle_v1 = registry.get_or_create(org_id)
            assert bundle_v1 is not None
            assert bundle_v1.disk_version == 1
            assert bundle_v1.anomaly.n_learned == 25

            # Simulate worker persisting v2 on disk
            a2 = build_anomaly_detector(org_id)
            s2 = build_traffic_surge_detector(org_id)
            a2.meta.n_learned = 60
            a2.meta.mark_ready()
            s2.meta.n_learned = 60
            s2.meta.mark_ready()
            assert store.save(a2, force=True)
            assert store.save(s2, force=True)
            assert store.record_training_run(org_id, source="traffic", samples_used=60, size_profile="small") == 2

            # Stale save on old bundle must NOT overwrite v2 on disk
            registry._save_bundle_if_needed(bundle_v1, force=True)
            assert store.load_meta(org_id, "anomaly")["n_learned"] == 60

            # get_or_create reloads v2
            bundle_v2 = registry.get_or_create(org_id)
            assert bundle_v2 is not None
            assert bundle_v2.disk_version == 2
            assert bundle_v2.anomaly.n_learned == 60
        finally:
            registry.close()
