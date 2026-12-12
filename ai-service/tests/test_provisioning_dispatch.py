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

_TEST_PREFIX = "zp:dispatch-test:"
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
        redis.delete(f"zp:prov:state:{oid}", f"zp:prov:lock:{oid}")
        store.delete(oid)


@pytest.fixture(scope="module", autouse=True)
def _admin_key():
    settings = get_settings()
    original = settings.admin_api_key
    settings.admin_api_key = _ADMIN_KEY
    yield
    settings.admin_api_key = original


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

    def test_legacy_stage_value_is_normalized(self, client):
        """Old states stored pipeline stage names in `status`."""
        redis = _redis()
        org_id = _unique_org("legacy")
        try:
            redis.set_json(
                f"zp:prov:state:{org_id}",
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
                f"zp:prov:state:{org_id}",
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


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v", "--tb=short"]))
