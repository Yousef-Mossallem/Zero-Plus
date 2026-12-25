"""
Focused regression tests for the provisioning dispatch path.

Covers the defects fixed in the Admin API / dispatch / worker:
  * a provisioning request must start a REAL worker (subprocess) and reach READY
  * a stale `requested` / `training` state must not block a new attempt
  * duplicate requests must not start a second worker
  * the status endpoint must only emit documented statuses
  * the registry must not write provisioning state
  * admin auth + request validation

Uses the real Redis instance and the real model store. Every org id is unique
and disposable; only the keys/directories created here are removed.

Run in isolation (a worker from another module could occupy the single
training slot):  pytest tests/test_provisioning_dispatch.py -v
"""
from __future__ import annotations

import os
import sys
import time
import uuid
from pathlib import Path
from typing import Optional

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.config import get_settings
from app.models.model_registry import ModelRegistry
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import ProvisioningStatus, RedisClient

_TEST_PREFIX = "falvex:dispatch-test:"
_ADMIN_KEY = "test-admin-key-dispatch"


def _unique_org(suffix: str) -> str:
    return f"{_TEST_PREFIX}{suffix}-{uuid.uuid4().hex[:8]}"


def _redis() -> RedisClient:
    client = RedisClient(settings=get_settings())
    if not client.connect():
        pytest.skip("Redis not available")
    return client


def _cleanup(redis: RedisClient, org_ids) -> None:
    store = ModelStore(settings=get_settings())
    for oid in org_ids:
        redis.delete(f"falvex:prov:state:{oid}", f"falvex:prov:lock:{oid}")
        store.delete(oid)


@pytest.fixture(scope="module", autouse=True)
def _admin_key():
    settings = get_settings()
    original = settings.admin_api_key
    settings.admin_api_key = _ADMIN_KEY
    yield
    settings.admin_api_key = original


@pytest.fixture(scope="module", autouse=True)
def _redis_singleton():
    """Connect the process-wide Redis singleton used by the admin endpoints.

    No FastAPI lifespan on purpose: startup recovery would scan every
    organization in Redis, which this test must not do. Without this fixture the
    module only passed when another test module happened to connect first.
    """
    from app.persistence.redis_client import close_redis, init_redis

    init_redis(get_settings())
    yield
    close_redis()


@pytest.fixture()
def client():
    from fastapi.testclient import TestClient
    from app.main import create_app

    # No context manager on purpose: the lifespan would run startup recovery
    # over every org in Redis, which this test must not do.
    return TestClient(create_app())


def _headers(key: Optional[str] = _ADMIN_KEY) -> dict:
    return {"x-admin-key": key} if key is not None else {}


def _poll_until_ready(client, org_id: str, timeout_sec: float = 180.0) -> dict:
    deadline = time.time() + timeout_sec
    last = {}
    while time.time() < deadline:
        resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
        assert resp.status_code == 200, resp.text
        last = resp.json()
        if last["status"] in ("ready", "failed"):
            return last
        time.sleep(0.5)
    pytest.fail(f"Timed out waiting for READY, last status={last}")


# =============================================================================
# Authentication
# =============================================================================

class TestAdminAuth:

    def test_missing_key_rejected(self, client):
        resp = client.post("/admin/provision", json={"org_id": "auth-org", "size": "small"})
        assert resp.status_code == 401

    def test_wrong_key_rejected(self, client):
        resp = client.post(
            "/admin/provision",
            json={"org_id": "auth-org", "size": "small"},
            headers=_headers("wrong-key"),
        )
        assert resp.status_code == 403

    def test_status_requires_key(self, client):
        assert client.get("/admin/provision/auth-org/status").status_code == 401
        assert client.get(
            "/admin/provision/auth-org/status", headers=_headers("wrong-key")
        ).status_code == 403

    def test_error_body_does_not_leak_secret(self, client):
        resp = client.post(
            "/admin/provision",
            json={"org_id": "auth-org", "size": "small"},
            headers=_headers("wrong-key"),
        )
        assert _ADMIN_KEY not in resp.text
        assert get_settings().admin_api_key not in resp.text


# =============================================================================
# Request validation
# =============================================================================

class TestValidation:

    @pytest.mark.parametrize("org_id", ["../etc", "a/b", "org id", "", "  ", "org\nid", "-lead"])
    def test_invalid_org_id_rejected(self, client, org_id):
        resp = client.post(
            "/admin/provision",
            json={"org_id": org_id, "size": "small"},
            headers=_headers(),
        )
        assert resp.status_code == 422, resp.text

    def test_unexpected_field_rejected(self, client):
        resp = client.post(
            "/admin/provision",
            json={"org_id": "valid-org", "size": "small", "force": True},
            headers=_headers(),
        )
        assert resp.status_code == 422

    def test_invalid_size_rejected(self, client):
        resp = client.post(
            "/admin/provision",
            json={"org_id": "valid-org", "size": "huge"},
            headers=_headers(),
        )
        assert resp.status_code == 422

    def test_invalid_org_id_on_status_rejected(self, client):
        resp = client.get("/admin/provision/..%2Fetc/status", headers=_headers())
        assert resp.status_code in (404, 422)


# =============================================================================
# Dispatch
# =============================================================================

class TestDispatch:

    def test_provision_starts_real_worker_and_reaches_ready(self, client):
        """The regression that started this work: 202 must mean a worker runs."""
        redis = _redis()
        org_id = _unique_org("e2e")
        try:
            t0 = time.perf_counter()
            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            elapsed = time.perf_counter() - t0

            assert resp.status_code == 202, resp.text
            assert resp.json()["status"] == "accepted"
            assert elapsed < 10.0, f"provision blocked for {elapsed:.1f}s"

            from app.main import get_tracked_workers
            tracked = get_tracked_workers()
            assert tracked, "no worker process was spawned"
            for pid in tracked:
                assert pid != os.getpid(), "worker ran inside the API process"

            final = _poll_until_ready(client, org_id)
            assert final["status"] == "ready", final
            assert final["model_ready"] is True
            assert final["attempts"] == 1

            store = ModelStore(settings=get_settings())
            valid, reason = store.validate_model(org_id)
            assert valid, f"org model not persisted: {reason}"

            state = redis.get_provisioning_state(org_id)
            assert state["status"] == ProvisioningStatus.READY.value
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_duplicate_request_does_not_start_second_worker(self, client):
        redis = _redis()
        org_id = _unique_org("dup")
        try:
            first = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert first.status_code == 202

            second = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert second.status_code == 202
            assert second.json()["status"] in ("requested", "training", "ready", "accepted")

            final = _poll_until_ready(client, org_id)
            assert final["status"] == "ready"
            assert final["attempts"] == 1, "a second provisioning attempt was started"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_stale_requested_state_does_not_block_recovery(self, client):
        """A `requested` state with no worker behind it must not block forever."""
        redis = _redis()
        org_id = _unique_org("stale")
        try:
            redis.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)
            assert not redis.provisioning_lock_held(org_id)

            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert resp.status_code == 202, resp.text
            assert resp.json()["status"] == "accepted"

            final = _poll_until_ready(client, org_id)
            assert final["status"] == "ready"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_orphaned_lock_is_cleared(self, client):
        """A lock with no active provisioning behind it must not block the org."""
        redis = _redis()
        org_id = _unique_org("orphan")
        try:
            redis.set_provisioning_state(org_id, ProvisioningStatus.FAILED)
            token = redis.acquire_provisioning_lock(org_id, ttl_sec=60)
            assert token is not None

            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert resp.status_code == 202, resp.text
            assert resp.json()["status"] == "accepted"

            final = _poll_until_ready(client, org_id)
            assert final["status"] == "ready"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_capacity_is_enforced(self, client):
        redis = _redis()
        busy_org = _unique_org("busy")
        org_id = _unique_org("capacity")
        try:
            redis.set_provisioning_state(busy_org, ProvisioningStatus.TRAINING)
            token = redis.acquire_provisioning_lock(busy_org, ttl_sec=60)
            assert token is not None

            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert resp.status_code == 503, resp.text
        finally:
            _cleanup(redis, [busy_org, org_id])
            redis.close()

    def test_ready_org_is_idempotent(self, client):
        redis = _redis()
        org_id = _unique_org("idempotent")
        try:
            client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            _poll_until_ready(client, org_id)

            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert resp.status_code == 202
            assert resp.json()["status"] == "ready"

            state = redis.get_provisioning_state(org_id)
            assert state["attempts"] == 1, "an already-ready org was re-provisioned"
        finally:
            _cleanup(redis, [org_id])
            redis.close()


# =============================================================================
# A stale worker must never overwrite a newer attempt
# =============================================================================

class TestStaleWorker:

    def test_stage_updates_skipped_when_lock_lost(self):
        """A worker that lost the lock must not write provisioning state."""
        from app.training.provisioning_worker import (
            ProvisioningContext,
            ProvisioningStage,
            _update_stage,
        )

        redis = _redis()
        org_id = _unique_org("stale-worker")
        try:
            redis.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)

            ctx = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token="not-the-owner",
                settings=get_settings(),
                store=ModelStore(settings=get_settings()),
                redis=redis,
                start_time=time.time(),
            )

            _update_stage(ctx, ProvisioningStage.READY)

            state = redis.get_provisioning_state(org_id)
            assert state["status"] == ProvisioningStatus.REQUESTED.value
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_worker_aborts_before_persisting_when_lock_lost(self):
        """A worker that lost the lock must not save a model over a newer run."""
        from app.training.provisioning_worker import (
            ProvisioningContext,
            ProvisioningStage,
            provision_org_models,
        )

        redis = _redis()
        org_id = _unique_org("lost-lock")
        try:
            redis.set_provisioning_state(org_id, ProvisioningStatus.REQUESTED)

            ctx = ProvisioningContext(
                org_id=org_id,
                size_profile="small",
                lock_token="not-the-owner",
                settings=get_settings(),
                store=ModelStore(settings=get_settings()),
                redis=redis,
                start_time=time.time(),
            )

            outcome = provision_org_models(ctx)

            assert outcome.success is False
            assert outcome.stage == ProvisioningStage.FAILED
            assert "lock" in (outcome.error or "").lower()

            state = redis.get_provisioning_state(org_id)
            assert state["status"] == ProvisioningStatus.REQUESTED.value
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_spawn_failure_releases_lock_and_marks_failed(self, monkeypatch):
        """A worker that cannot be started must not leave the org stuck."""
        import subprocess

        from app.training.initial_training import (
            DISPATCH_SPAWN_FAILED,
            trigger_provisioning_async,
        )

        redis = _redis()
        org_id = _unique_org("spawn-fail")

        def _boom(*args, **kwargs):
            raise OSError("no such file or directory")

        monkeypatch.setattr(subprocess, "Popen", _boom)

        try:
            dispatch = trigger_provisioning_async(org_id, "small", settings=get_settings())

            assert dispatch.started is False
            assert dispatch.reason == DISPATCH_SPAWN_FAILED
            assert not redis.provisioning_lock_held(org_id), "lock leaked after spawn failure"

            state = redis.get_provisioning_state(org_id)
            assert state["status"] == ProvisioningStatus.FAILED.value
            assert state.get("error")
        finally:
            _cleanup(redis, [org_id])
            redis.close()


# =============================================================================
# Status reporting
# =============================================================================

class TestStatus:

    def test_unknown_org_is_not_started(self, client):
        org_id = _unique_org("unknown")
        resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
        assert resp.status_code == 200
        assert resp.json()["status"] == "not_started"
        assert resp.json()["model_ready"] is False

    def test_status_reports_the_recorded_model_version(self, client):
        org_id = _unique_org("version")
        store = ModelStore(settings=get_settings())
        try:
            assert store.record_training_run(
                org_id,
                source="traffic",
                samples_used=42,
                size_profile="small",
            ) == 1
            resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
            assert resp.status_code == 200
            body = resp.json()
            assert body["status"] == "not_started"
            assert body["model_version"] == 1
            assert body["training_source"] == "traffic"
            assert isinstance(body["trained_at"], float)
        finally:
            store.delete(org_id)

    def test_active_provisioning_lists_only_locked_runs(self, client):
        redis = _redis()
        active = _unique_org("active")
        orphan = _unique_org("orphan")
        try:
            redis.acquire_provisioning_lock(active, ttl_sec=30)
            redis.set_provisioning_state(active, "training")
            # A state without a live lock is not an active run.
            redis.set_provisioning_state(orphan, "training")

            resp = client.get("/admin/provision/active", headers=_headers())
            assert resp.status_code == 200
            org_ids = resp.json()["org_ids"]
            assert active in org_ids
            assert orphan not in org_ids
        finally:
            _cleanup(redis, [active, orphan])
            redis.close()

    def test_legacy_stage_value_is_normalized(self, client):
        """Old states stored pipeline stage names in `status`."""
        redis = _redis()
        org_id = _unique_org("legacy")
        try:
            redis.set_json(
                f"falvex:prov:state:{org_id}",
                {"status": "copying_template", "updated_at": time.time(), "attempts": 1},
            )
            resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
            assert resp.status_code == 200
            assert resp.json()["status"] == "training"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_unknown_status_value_is_reported_as_unknown(self, client):
        redis = _redis()
        org_id = _unique_org("bogus")
        try:
            redis.set_json(
                f"falvex:prov:state:{org_id}",
                {"status": "something-else", "updated_at": time.time(), "attempts": 0},
            )
            resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
            assert resp.json()["status"] == "unknown"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_failure_error_is_exposed(self, client):
        redis = _redis()
        org_id = _unique_org("failed")
        try:
            redis.set_provisioning_state(
                org_id,
                ProvisioningStatus.FAILED,
                stage="failed",
                error="post-training validation failed",
            )
            resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
            data = resp.json()
            assert data["status"] == "failed"
            assert data["error"] == "post-training validation failed"
            assert data["stage"] == "failed"
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_ready_state_without_valid_model_reports_failed(self, client):
        redis = _redis()
        org_id = _unique_org("missing-artifact")
        try:
            redis.set_provisioning_state(
                org_id,
                ProvisioningStatus.READY,
                stage="ready",
                size="small",
            )
            resp = client.get(f"/admin/provision/{org_id}/status", headers=_headers())
            assert resp.status_code == 200
            data = resp.json()
            assert data["model_ready"] is False
            assert data["status"] == "failed"
            assert data["size"] == "small"
            assert data["error"]
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_startup_recovery_recovers_abandoned_requested_state(self):
        from app.main import _recover_interrupted_provisioning
        from app.persistence.redis_client import init_redis

        redis = _redis()
        init_redis(get_settings())
        org_id = _unique_org("recover-req")
        try:
            redis.set_provisioning_state(
                org_id,
                ProvisioningStatus.REQUESTED,
                stage="requested",
                size="small",
            )
            _recover_interrupted_provisioning(get_settings())
            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.FAILED.value
        finally:
            _cleanup(redis, [org_id])
            redis.close()

    def test_reap_worker_cleans_up_crashed_worker_lock_and_state(self):
        from app.training.initial_training import _reap_worker

        redis = _redis()
        org_id = _unique_org("crash-reap")
        try:
            token = redis.acquire_provisioning_lock(org_id, ttl_sec=60)
            assert token is not None
            redis.set_provisioning_state(
                org_id,
                ProvisioningStatus.TRAINING,
                stage="training",
                size="small",
            )

            class CrashedProcess:
                def wait(self):
                    return 137

            _reap_worker(CrashedProcess(), 999999, org_id=org_id, token=token)

            assert not redis.provisioning_lock_held(org_id)
            state = redis.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.FAILED.value
            assert "exited unexpectedly" in (state.get("error") or "")
        finally:
            _cleanup(redis, [org_id])
            redis.close()


# =============================================================================
# Registry must not touch provisioning state
# =============================================================================

class TestRegistryNoSideEffects:

    def test_missing_model_does_not_write_provisioning_state(self):
        redis = _redis()
        org_id = _unique_org("registry")
        try:
            registry = ModelRegistry(store=ModelStore(settings=get_settings()),
                                      settings=get_settings())
            try:
                assert registry.get_or_create(org_id) is None
            finally:
                registry.close()

            assert redis.get_provisioning_state(org_id) is None
            assert not redis.provisioning_lock_held(org_id)
            assert not redis.is_in_provisioning_queue(org_id)
        finally:
            _cleanup(redis, [org_id])
            redis.close()


# =============================================================================
# Manual & Traffic-Driven Retraining (real Redis + real worker + registry)
# =============================================================================

class TestRetrainingEndToEnd:

    def test_manual_retrain_uses_org_size_and_collected_traffic_and_reloads_registry(self, client):
        from app.models.model_registry import close_registry, init_registry
        from app.training.initial_training import PROFILES, OrgSize, iter_bootstrap_features
        from app.training.traffic_collector import pending_samples, record_sample

        redis = _redis()
        settings = get_settings()
        store = ModelStore(settings=settings)
        org_id = _unique_org("manual-retrain")
        orig_default_size = settings.default_org_size
        registry = init_registry(store=store, settings=settings)

        try:
            # 1. Initial provisioning with size="small"
            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers=_headers(),
            )
            assert resp.status_code == 202
            initial = _poll_until_ready(client, org_id)
            assert initial["status"] == "ready"
            assert initial["model_version"] == 1
            assert initial["training_source"] == "bootstrap"

            # Cache v1 in ModelRegistry
            bundle_v1 = registry.get_or_create(org_id)
            assert bundle_v1 is not None
            assert bundle_v1.disk_version == 1

            # 2. Record collected traffic samples for this org
            for idx, (_kind, feats) in enumerate(
                iter_bootstrap_features(org_id, PROFILES[OrgSize.SMALL], settings=settings)
            ):
                if idx >= 8:
                    break
                assert record_sample(redis, org_id, feats, settings=settings) is True
            assert pending_samples(redis, org_id) == 8

            # Override default_org_size to prove /admin/retrain uses the org's saved size ("small")
            settings.default_org_size = "large"
            retrain_resp = client.post(f"/admin/retrain/{org_id}", headers=_headers())
            assert retrain_resp.status_code == 202, retrain_resp.text
            assert retrain_resp.json()["status"] == "accepted"

            retrained = _poll_until_ready(client, org_id)
            assert retrained["status"] == "ready", retrained
            assert retrained["model_ready"] is True
            assert retrained["model_version"] == 2
            assert retrained["training_source"] == "traffic"
            assert pending_samples(redis, org_id) == 0

            index = store.read_index(org_id)
            assert index["size_profile"] == "small"
            assert index["version"] == 2
            assert index["training_source"] == "traffic"

            # ModelRegistry must reload v2 and refuse to overwrite v2 with stale v1
            bundle_v2 = registry.get_or_create(org_id)
            assert bundle_v2 is not None
            assert bundle_v2 is not bundle_v1
            assert bundle_v2.disk_version == 2
        finally:
            settings.default_org_size = orig_default_size
            close_registry()
            redis.delete(f"falvex:train:samples:{org_id}")
            _cleanup(redis, [org_id])
            redis.close()

    def test_traffic_driven_retraining_scheduler_via_analyze_and_real_worker(self, client):
        from app.models.model_registry import close_registry, init_registry
        from app.training.retraining_scheduler import RetrainingScheduler
        from app.training.traffic_collector import pending_samples

        redis = _redis()
        settings = get_settings()
        store = ModelStore(settings=settings)
        org_a = _unique_org("traffic-a")
        org_b = _unique_org("traffic-b")

        orig_min_samples = settings.retraining_min_new_samples
        orig_cooldown = settings.retraining_cooldown_sec
        orig_token = settings.ai_internal_token
        settings.retraining_min_new_samples = 10
        settings.retraining_cooldown_sec = 60
        settings.ai_internal_token = ""

        registry = init_registry(store=store, settings=settings)

        try:
            # 1. Provision both orgs initially
            for oid in (org_a, org_b):
                r = client.post(
                    "/admin/provision",
                    json={"org_id": oid, "size": "small"},
                    headers=_headers(),
                )
                assert r.status_code == 202
                st = _poll_until_ready(client, oid)
                assert st["model_version"] == 1

            # 2. Send real /analyze requests: >=10 for org_a, 3 for org_b
            for i in range(10):
                res = client.post(
                    "/analyze",
                    json={
                        "phase": "post_decision",
                        "org_id": org_a,
                        "request_id": f"req-a-{i}",
                        "session_id": f"sess-a-{i}",
                        "ip": f"198.51.100.{10 + i}",
                        "path": f"/api/items/{i}",
                        "method": "GET",
                        "user_agent": "Mozilla/5.0",
                    },
                )
                assert res.status_code == 200, res.text
                assert res.json()["learning"]["model_status"] == "ready"

            for i in range(3):
                res = client.post(
                    "/analyze",
                    json={
                        "phase": "post_decision",
                        "org_id": org_b,
                        "request_id": f"req-b-{i}",
                        "session_id": f"sess-b-{i}",
                        "ip": f"198.51.100.{50 + i}",
                        "path": f"/api/other/{i}",
                        "method": "GET",
                        "user_agent": "Mozilla/5.0",
                    },
                )
                assert res.status_code == 200, res.text

            assert pending_samples(redis, org_a) == 10
            assert pending_samples(redis, org_b) == 3

            # 3. Evaluate with real RetrainingScheduler (cooldown elapsed via clock)
            scheduler = RetrainingScheduler(
                settings=settings,
                store=store,
                redis=redis,
                clock=lambda: time.time() + 120.0,
            )
            decisions = {d.org_id: d for d in scheduler.evaluate_once()}
            assert decisions[org_a].eligible is True
            assert decisions[org_a].dispatched is True
            assert decisions[org_b].eligible is False
            assert decisions[org_b].reason == "insufficient_samples"

            # 4. Wait for real worker to complete org_a retraining
            final_a = _poll_until_ready(client, org_a)
            assert final_a["status"] == "ready", final_a
            assert final_a["model_version"] == 2
            assert final_a["training_source"] == "traffic"
            assert pending_samples(redis, org_a) == 0

            # org_b remains untouched (tenant isolation + insufficient data)
            assert store.model_version(org_b) == 1
            assert pending_samples(redis, org_b) == 3

            # ModelRegistry reloads org_a's new version automatically
            reloaded = registry.get_or_create(org_a)
            assert reloaded is not None
            assert reloaded.disk_version == 2
        finally:
            settings.retraining_min_new_samples = orig_min_samples
            settings.retraining_cooldown_sec = orig_cooldown
            settings.ai_internal_token = orig_token
            close_registry()
            redis.delete(f"falvex:train:samples:{org_a}", f"falvex:train:samples:{org_b}")
            _cleanup(redis, [org_a, org_b])
            redis.close()


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v", "--tb=short"]))
