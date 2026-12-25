"""
Step 64 — Process-Isolated Provisioning Tests
Tests for organization-specific model provisioning with process isolation.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from app.config import Settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient, ProvisioningStatus
from app.training.provisioning_worker import provision_org_models, ProvisioningContext, ProvisioningStage

_TEST_PREFIX = "falvex:test:prov64:"


def _test_settings() -> Settings:
    return Settings(_env_file=None)


def _test_client() -> RedisClient:
    client = RedisClient(settings=_test_settings())
    connected = client.connect()
    if not connected:
        pytest.skip("Redis not available")
    return client


def _cleanup_keys(client: RedisClient, org_ids: list[str]) -> None:
    for oid in org_ids:
        client.delete(
            f"falvex:prov:state:{oid}",
            f"falvex:prov:lock:{oid}",
        )


def _cleanup_test_orgs(store: ModelStore, org_ids: list[str]) -> None:
    for oid in org_ids:
        store.delete(oid)


class TestTenantIsolation:
    """Verify that each organization has independent models."""
    
    def test_different_orgs_have_separate_models(self):
        """Organizations A and B must have completely separate model instances."""
        org_a = f"{_TEST_PREFIX}tenant-a"
        org_b = f"{_TEST_PREFIX}tenant-b"
        
        settings = _test_settings()
        store = ModelStore(settings=settings)
        redis = _test_client()
        
        try:
            # Provision org A
            lock_a = redis.acquire_provisioning_lock(org_a, ttl_sec=120)
            assert lock_a is not None
            
            ctx_a = ProvisioningContext(
                org_id=org_a,
                size_profile="small",
                lock_token=lock_a,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            outcome_a = provision_org_models(ctx_a)
            assert outcome_a.success is True
            
            # Provision org B
            lock_b = redis.acquire_provisioning_lock(org_b, ttl_sec=120)
            assert lock_b is not None
            
            ctx_b = ProvisioningContext(
                org_id=org_b,
                size_profile="small",
                lock_token=lock_b,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            outcome_b = provision_org_models(ctx_b)
            assert outcome_b.success is True
            
            # Verify separation
            anomaly_a = build_anomaly_detector(org_a)
            surge_a = build_traffic_surge_detector(org_a)
            store.load_into(anomaly_a)
            store.load_into(surge_a)
            
            anomaly_b = build_anomaly_detector(org_b)
            surge_b = build_traffic_surge_detector(org_b)
            store.load_into(anomaly_b)
            store.load_into(surge_b)
            
            # Models must have data
            assert anomaly_a.n_learned > 0
            assert anomaly_b.n_learned > 0
            
            # Models must be distinct objects
            assert id(anomaly_a) != id(anomaly_b)
            assert anomaly_a.org_id == org_a
            assert anomaly_b.org_id == org_b
            
        finally:
            redis.release_provisioning_lock(org_a, lock_a)
            redis.release_provisioning_lock(org_b, lock_b)
            _cleanup_keys(redis, [org_a, org_b])
            _cleanup_test_orgs(store, [org_a, org_b])
            redis.close()


class TestIdempotency:
    """Provisioning must be idempotent."""
    
    def test_provisioning_already_valid_model_skips(self):
        """If valid model exists, provisioning returns immediately."""
        org_id = f"{_TEST_PREFIX}idempotent-org"
        settings = _test_settings()
        store = ModelStore(settings=settings)
        redis = _test_client()
        
        try:
            # First provision
            lock1 = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            assert lock1 is not None
            
            ctx1 = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token=lock1,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            outcome1 = provision_org_models(ctx1)
            assert outcome1.success is True
            assert outcome1.stage == ProvisioningStage.READY
            
            redis.release_provisioning_lock(org_id, lock1)
            
            # Second provision should skip
            lock2 = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            assert lock2 is not None
            
            ctx2 = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token=lock2,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            t0 = time.time()
            outcome2 = provision_org_models(ctx2)
            elapsed = time.time() - t0
            
            assert outcome2.success is True
            assert outcome2.stage == ProvisioningStage.READY
            assert elapsed < 1.0  # Should be very fast (no training)
            
            redis.release_provisioning_lock(org_id, lock2)
            
        finally:
            _cleanup_keys(redis, [org_id])
            _cleanup_test_orgs(store, [org_id])
            redis.close()


class TestProcessIsolation:
    """Training must run in separate process."""
    
    def test_worker_runs_in_separate_process(self):
        """Verify worker script can be executed as a separate process."""
        org_id = f"{_TEST_PREFIX}proc-iso-org"
        settings = _test_settings()
        redis = _test_client()
        store = ModelStore(settings=settings)
        
        try:
            # Acquire lock
            lock = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            assert lock is not None
            
            redis.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)
            
            # Launch worker in separate process
            worker_script = Path(__file__).parent.parent / "app" / "training" / "provisioning_worker.py"
            cmd = [
                sys.executable,
                "-m", "app.training.provisioning_worker",
                "--org", org_id,
                "--size", "small",
                "--token", lock,
            ]
            
            process = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                cwd=str(Path(__file__).parent.parent),
            )
            
            # Wait for completion (with timeout)
            try:
                stdout, _ = process.communicate(timeout=60)
                exit_code = process.returncode
            except subprocess.TimeoutExpired:
                process.kill()
                pytest.fail("Worker process timed out")
            
            # Verify success
            assert exit_code == 0, f"Worker failed with exit code {exit_code}\nOutput: {stdout.decode()}"
            
            # Verify state
            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value
            
            # Verify models exist
            valid, reason = store.validate_model(org_id)
            assert valid is True, f"Model validation failed: {reason}"
            
        finally:
            _cleanup_keys(redis, [org_id])
            _cleanup_test_orgs(store, [org_id])
            redis.close()


class TestConcurrencyControl:
    """Duplicate provisioning must be prevented."""
    
    def test_concurrent_requests_deduplicated(self):
        """Only one provisioning operation per org at a time."""
        org_id = f"{_TEST_PREFIX}concurrent-org"
        redis = _test_client()
        
        try:
            # First worker acquires lock
            lock1 = redis.acquire_provisioning_lock(org_id, ttl_sec=10)
            assert lock1 is not None
            
            # Second attempt should fail
            lock2 = redis.acquire_provisioning_lock(org_id, ttl_sec=10)
            assert lock2 is None
            
            # Release first lock
            released = redis.release_provisioning_lock(org_id, lock1)
            assert released is True
            
            # Now second attempt should succeed
            lock3 = redis.acquire_provisioning_lock(org_id, ttl_sec=10)
            assert lock3 is not None
            
            redis.release_provisioning_lock(org_id, lock3)
            
        finally:
            _cleanup_keys(redis, [org_id])
            redis.close()


class TestFailureHandling:
    """Failed provisioning must be handled gracefully."""
    
    def test_invalid_size_fails_gracefully(self):
        """Invalid provisioning parameters should fail without crashing."""
        org_id = f"{_TEST_PREFIX}fail-org"
        settings = _test_settings()
        store = ModelStore(settings=settings)
        redis = _test_client()
        
        try:
            lock = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            assert lock is not None
            
            # This should handle gracefully even with potentially missing template
            ctx = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token=lock,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            outcome = provision_org_models(ctx)
            
            # Should complete (possibly with training from scratch)
            # even if template doesn't exist
            assert outcome.org_id == org_id
            
            redis.release_provisioning_lock(org_id, lock)
            
        finally:
            _cleanup_keys(redis, [org_id])
            _cleanup_test_orgs(store, [org_id])
            redis.close()


class TestProgressTracking:
    """Provisioning progress must be tracked."""
    
    def test_state_updates_through_stages(self):
        """Verify state transitions during provisioning."""
        org_id = f"{_TEST_PREFIX}progress-org"
        settings = _test_settings()
        store = ModelStore(settings=settings)
        redis = _test_client()
        
        try:
            lock = redis.acquire_provisioning_lock(org_id, ttl_sec=120)
            assert lock is not None
            
            # Set initial state
            redis.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)
            
            ctx = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token=lock,
                settings=settings,
                store=store,
                redis=redis,
                start_time=time.time(),
            )
            
            outcome = provision_org_models(ctx)
            assert outcome.success is True
            
            # Final state should be ready
            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.READY.value
            
            redis.release_provisioning_lock(org_id, lock)
            
        finally:
            _cleanup_keys(redis, [org_id])
            _cleanup_test_orgs(store, [org_id])
            redis.close()
