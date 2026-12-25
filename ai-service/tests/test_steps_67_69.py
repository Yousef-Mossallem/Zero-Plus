"""
Focused practical verification for Steps 67, 68, 69.
Tests actual behavior with real Redis and real models.
"""
from __future__ import annotations

import json
import shutil
import sys
import time
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.config import Settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.model_registry import ModelRegistry, init_registry
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient, ProvisioningStatus
from app.training.initial_training import bootstrap_org_models

_TEST_PREFIX = "falvex:t6789:"


def _settings() -> Settings:
    return Settings(_env_file=None, admin_api_key="test-admin-key-123")


def _redis() -> RedisClient:
    r = RedisClient(settings=_settings())
    if not r.connect():
        pytest.skip("Redis not available")
    return r


def _cleanup_redis(r: RedisClient, org_ids: list[str]) -> None:
    for oid in org_ids:
        r.delete(f"falvex:prov:state:{oid}", f"falvex:prov:lock:{oid}")
        client = r._ensure()
        if client is not None:
            try:
                client.lrem("falvex:prov:queue", 0, oid)
            except Exception:
                pass


def _cleanup_store(store: ModelStore, org_ids: list[str]) -> None:
    for oid in org_ids:
        store.delete(oid)


def _prepare_org_model(org_id: str, store: ModelStore) -> None:
    anomaly = build_anomaly_detector(org_id)
    surge = build_traffic_surge_detector(org_id)
    bootstrap_org_models(anomaly, surge, org_id=org_id, size="small", skip_if_ready=False)
    store.save(anomaly, force=True)
    store.save(surge, force=True)


# =========================================================================
# TEST GROUP A — Step 67: Application Lifecycle
# =========================================================================

class TestStep67Templates:
    """Template validation and background generation."""

    def test_validate_existing_templates(self):
        """Valid templates should pass validation."""
        from app.main import _validate_template
        settings = _settings()
        base_dir = Path(settings.base_models_dir_resolved)

        for size in ("small", "medium", "large"):
            template_dir = base_dir / size
            if template_dir.exists():
                assert _validate_template(settings, size) is True, f"Template {size} should be valid"

    def test_validate_missing_template_returns_false(self):
        """Missing template should fail validation."""
        from app.main import _validate_template
        settings = _settings()
        assert _validate_template(settings, "nonexistent_size") is False

    def test_startup_does_not_block(self):
        """_ensure_base_templates should return immediately even if generation needed."""
        from app.main import _ensure_base_templates
        settings = _settings()
        t0 = time.perf_counter()
        _ensure_base_templates(settings)
        elapsed = time.perf_counter() - t0
        assert elapsed < 5.0, f"Template check took too long: {elapsed:.1f}s"


class TestStep67Recovery:
    """Provisioning recovery on startup."""

    def test_abandoned_provisioning_recovered(self):
        """Org in 'training' state without lock should be recovered."""
        r = _redis()
        org_id = f"{_TEST_PREFIX}recover-abandoned"
        try:
            r.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)
            assert not r.exists(f"falvex:prov:lock:{org_id}")

            from app.persistence.redis_client import init_redis
            init_redis(_settings())

            from app.main import _recover_interrupted_provisioning
            _recover_interrupted_provisioning(_settings())

            state = r.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.FAILED.value
        finally:
            _cleanup_redis(r, [org_id])
            r.close()

    def test_active_worker_not_reset(self):
        """Org with active lock should NOT be recovered (left alone)."""
        r = _redis()
        org_id = f"{_TEST_PREFIX}recover-active"
        lock_token = None
        try:
            lock_token = r.acquire_provisioning_lock(org_id, ttl_sec=60)
            assert lock_token is not None
            r.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)

            from app.persistence.redis_client import init_redis
            init_redis(_settings())

            from app.main import _recover_interrupted_provisioning
            _recover_interrupted_provisioning(_settings())

            state = r.get_provisioning_state(org_id)
            assert state is not None
            assert state["status"] == ProvisioningStatus.TRAINING.value
        finally:
            if lock_token:
                r.release_provisioning_lock(org_id, lock_token)
            _cleanup_redis(r, [org_id])
            r.close()

    def test_recovery_idempotent(self):
        """Running recovery twice should be safe."""
        r = _redis()
        org_id = f"{_TEST_PREFIX}recover-idempotent"
        try:
            r.set_provisioning_state(org_id, ProvisioningStatus.TRAINING)

            from app.persistence.redis_client import init_redis
            init_redis(_settings())

            from app.main import _recover_interrupted_provisioning
            _recover_interrupted_provisioning(_settings())
            _recover_interrupted_provisioning(_settings())

            state = r.get_provisioning_state(org_id)
            assert state["status"] == ProvisioningStatus.FAILED.value
        finally:
            _cleanup_redis(r, [org_id])
            r.close()


class TestStep67Shutdown:
    """Graceful shutdown."""

    def test_shutdown_no_workers(self):
        """Shutdown with no workers should complete quickly."""
        from app.main import _shutdown_workers
        t0 = time.perf_counter()
        _shutdown_workers(timeout_sec=2.0)
        elapsed = time.perf_counter() - t0
        assert elapsed < 3.0


# =========================================================================
# TEST GROUP B — Step 68: Graceful Analysis
# =========================================================================

class TestStep68ReadyModel:
    """Ready-model analysis preserves existing behavior."""

    def test_ready_model_returns_scores(self):
        """When model is ready, analysis should return real scores."""
        settings = _settings()
        store = ModelStore(settings=settings)
        org_id = f"{_TEST_PREFIX}ready-org"
        try:
            _prepare_org_model(org_id, store)
            registry = init_registry(store=store, settings=settings)

            bundle = registry.get_or_create(org_id)
            assert bundle is not None
            assert bundle.anomaly.n_learned > 0

            from app.features.feature_extractor import extract_features
            from app.schemas.request import AnalyzeRequest, AnalysisPhase, HttpMethod

            req = AnalyzeRequest(
                phase=AnalysisPhase.PRE_DECISION,
                org_id=org_id,
                request_id="test-ready",
                session_id="sess1",
                ip="1.2.3.4",
                path="/home",
                method=HttpMethod.GET,
                user_agent="Mozilla/5.0",
            )
            feats = extract_features(req)
            result = registry.score_and_learn(org_id, feats, learn=False)

            assert result.anomaly.ready is True
            assert result.org_id == org_id
            registry.close()
        finally:
            _cleanup_store(store, [org_id])
            try:
                registry.close()
            except Exception:
                pass


class TestStep68MissingModel:
    """Missing-model analysis returns neutral response."""

    def test_missing_model_returns_not_ready(self):
        """When model is missing, score_and_learn returns not-ready."""
        settings = _settings()
        store = ModelStore(settings=settings)
        org_id = f"{_TEST_PREFIX}missing-org"
        try:
            registry = init_registry(store=store, settings=settings)

            from app.features.feature_extractor import extract_features
            from app.schemas.request import AnalyzeRequest, AnalysisPhase, HttpMethod

            req = AnalyzeRequest(
                phase=AnalysisPhase.PRE_DECISION,
                org_id=org_id,
                request_id="test-missing",
                session_id="sess2",
                ip="5.6.7.8",
                path="/test",
                method=HttpMethod.GET,
                user_agent="test",
            )
            feats = extract_features(req)

            t0 = time.perf_counter()
            result = registry.score_and_learn(org_id, feats, learn=False)
            elapsed = time.perf_counter() - t0

            assert result.anomaly.ready is False
            assert result.surge.ready is False
            assert result.anomaly.score == 0.0
            assert result.org_id == org_id
            assert elapsed < 1.0, f"Not-ready response took {elapsed:.3f}s (should be < 1s)"
            assert result.anomaly.details.get("reason") == "model_not_ready"
            registry.close()
        finally:
            _cleanup_store(store, [org_id])
            try:
                registry.close()
            except Exception:
                pass

    def test_no_learning_on_not_ready(self):
        """Not-ready path must not trigger any model learning."""
        settings = _settings()
        store = ModelStore(settings=settings)
        org_id = f"{_TEST_PREFIX}no-learn-org"
        try:
            registry = init_registry(store=store, settings=settings)

            bundle_before = registry.get_or_create(org_id)
            assert bundle_before is None

            from app.features.feature_extractor import extract_features
            from app.schemas.request import AnalyzeRequest, AnalysisPhase, HttpMethod

            req = AnalyzeRequest(
                phase=AnalysisPhase.PRE_DECISION,
                org_id=org_id,
                request_id="test-no-learn",
                session_id="sess3",
                ip="9.10.11.12",
                path="/data",
                method=HttpMethod.GET,
                user_agent="test",
            )
            feats = extract_features(req)
            result = registry.score_and_learn(org_id, feats, learn=True)

            assert result.anomaly_learn is None
            assert result.surge_learn is None

            bundle_after = registry.get_or_create(org_id)
            assert bundle_after is None
            registry.close()
        finally:
            _cleanup_store(store, [org_id])
            try:
                registry.close()
            except Exception:
                pass


class TestStep68BackwardCompat:
    """Response backward compatibility."""

    def test_model_status_optional(self):
        """model_status field is optional in LearningMeta."""
        from app.schemas.response import LearningMeta
        lm1 = LearningMeta(learned=False)
        assert lm1.model_status is None

        lm2 = LearningMeta(learned=True, model_status="ready")
        assert lm2.model_status == "ready"

    def test_response_serialization(self):
        """Response with model_status serializes correctly."""
        from app.schemas.response import (
            AnalyzeResponse, AnomalyResult, SessionDriftResult,
            SurgeResult, PathSensitivityResult, PathSensitivityLevel,
            Recommendation, ConfidenceLevel, FutureGuidance, LearningMeta,
        )
        resp = AnalyzeResponse(
            request_id="test",
            phase="pre_decision",
            org_id="test-org",
            anomaly=AnomalyResult(score=0.0),
            session_drift=SessionDriftResult(score=0.0, history_size=0),
            surge=SurgeResult(detected=False),
            path_sensitivity=PathSensitivityResult(level=PathSensitivityLevel.LOW),
            recommendation=Recommendation.ALLOW,
            confidence=0.0,
            confidence_level=ConfidenceLevel.LOW,
            learning=LearningMeta(
                learned=False,
                model_status="not_ready",
                org_model_exists=False,
            ),
        )
        data = resp.model_dump(mode="json")
        assert data["learning"]["model_status"] == "not_ready"
        assert data["learning"]["org_model_exists"] is False
        assert data["recommendation"] == "allow"

    def test_response_without_model_status(self):
        """Old-style response without model_status still works."""
        from app.schemas.response import (
            AnalyzeResponse, AnomalyResult, SessionDriftResult,
            SurgeResult, PathSensitivityResult, PathSensitivityLevel,
            Recommendation, ConfidenceLevel, LearningMeta,
        )
        resp = AnalyzeResponse(
            request_id="old-style",
            phase="pre_decision",
            anomaly=AnomalyResult(score=0.1),
            session_drift=SessionDriftResult(score=0.05, history_size=0),
            recommendation=Recommendation.ALLOW,
            confidence=0.85,
            learning=LearningMeta(learned=True),
        )
        data = resp.model_dump(mode="json")
        assert "model_status" in data["learning"]
        assert data["learning"]["model_status"] is None


# =========================================================================
# TEST GROUP C — Step 69: Admin API
# =========================================================================

class TestStep69Auth:
    """Admin authentication."""

    @staticmethod
    def _make_client():
        from fastapi.testclient import TestClient
        from app.main import create_app
        app = create_app()
        app.state.settings.admin_api_key = "test-admin-key-123"
        return TestClient(app)

    def test_missing_admin_key_rejected(self):
        """Request without admin key should be rejected."""
        client = self._make_client()
        resp = client.post(
            "/admin/provision",
            json={"org_id": "test", "size": "small"},
        )
        assert resp.status_code in (401, 403)

    def test_invalid_admin_key_rejected(self):
        """Request with wrong admin key should be rejected."""
        client = self._make_client()
        resp = client.post(
            "/admin/provision",
            json={"org_id": "test", "size": "small"},
            headers={"x-admin-key": "wrong-key"},
        )
        assert resp.status_code == 403

    def test_valid_admin_key_accepted(self):
        """Request with valid admin key should reach the endpoint."""
        client = self._make_client()
        org_id = "test-auth-org"
        try:
            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers={"x-admin-key": "test-admin-key-123"},
            )
            assert resp.status_code in (202, 503)
        finally:
            r = _redis()
            _cleanup_redis(r, [org_id])
            store = ModelStore(settings=_settings())
            _cleanup_store(store, [org_id])
            r.close()


class TestStep69Provision:
    """Provisioning endpoint."""

    @staticmethod
    def _make_client():
        from fastapi.testclient import TestClient
        from app.main import create_app
        app = create_app()
        app.state.settings.admin_api_key = "test-admin-key-123"
        return TestClient(app)

    def test_provision_returns_202(self):
        """Provisioning should return 202 without waiting."""
        client = self._make_client()
        org_id = f"{_TEST_PREFIX}prov-org"

        try:
            t0 = time.perf_counter()
            resp = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers={"x-admin-key": "test-admin-key-123"},
            )
            elapsed = time.perf_counter() - t0

            assert resp.status_code == 202
            assert elapsed < 5.0, f"Provision took {elapsed:.1f}s (should be async)"
            data = resp.json()
            assert data["org_id"] == org_id
            assert data["status"] in ("accepted", "ready", "training", "requested")
        finally:
            r = _redis()
            _cleanup_redis(r, [org_id])
            store = ModelStore(settings=_settings())
            _cleanup_store(store, [org_id])
            r.close()

    def test_provision_invalid_size_rejected(self):
        """Invalid size profile should return 422."""
        client = self._make_client()
        resp = client.post(
            "/admin/provision",
            json={"org_id": "test", "size": "huge"},
            headers={"x-admin-key": "test-admin-key-123"},
        )
        assert resp.status_code == 422

    def test_provision_deduplication(self):
        """Repeated provisioning should not create duplicate work."""
        client = self._make_client()
        org_id = f"{_TEST_PREFIX}dedup-org"

        try:
            resp1 = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers={"x-admin-key": "test-admin-key-123"},
            )
            assert resp1.status_code == 202

            resp2 = client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers={"x-admin-key": "test-admin-key-123"},
            )
            assert resp2.status_code == 202
            data2 = resp2.json()
            assert data2["status"] in ("accepted", "training", "requested", "ready")
        finally:
            r = _redis()
            _cleanup_redis(r, [org_id])
            store = ModelStore(settings=_settings())
            _cleanup_store(store, [org_id])
            r.close()


class TestStep69Status:
    """Status endpoint."""

    @staticmethod
    def _make_client():
        from fastapi.testclient import TestClient
        from app.main import create_app
        app = create_app()
        app.state.settings.admin_api_key = "test-admin-key-123"
        return TestClient(app)

    def test_status_unknown_org(self):
        """Status for never-provisioned org should return not_started."""
        client = self._make_client()
        org_id = f"{_TEST_PREFIX}status-unknown"

        resp = client.get(
            f"/admin/provision/{org_id}/status",
            headers={"x-admin-key": "test-admin-key-123"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["org_id"] == org_id
        assert data["status"] == "not_started"

    def test_status_after_provision(self):
        """Status should reflect provisioning state."""
        client = self._make_client()
        org_id = f"{_TEST_PREFIX}status-after"

        # Clean before the request too: a leftover valid model from a
        # previously interrupted run makes /admin/provision answer with the
        # idempotent "ready" branch (still HTTP 202) without writing Redis
        # state, so the status endpoint would legitimately return not_started.
        r = _redis()
        try:
            _cleanup_redis(r, [org_id])
            _cleanup_store(ModelStore(settings=_settings()), [org_id])
        finally:
            r.close()

        try:
            client.post(
                "/admin/provision",
                json={"org_id": org_id, "size": "small"},
                headers={"x-admin-key": "test-admin-key-123"},
            )

            resp = client.get(
                f"/admin/provision/{org_id}/status",
                headers={"x-admin-key": "test-admin-key-123"},
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["org_id"] == org_id
            assert data["status"] in ("requested", "training", "accepted", "ready")
        finally:
            r = _redis()
            _cleanup_redis(r, [org_id])
            store = ModelStore(settings=_settings())
            _cleanup_store(store, [org_id])
            r.close()


class TestStep69TenantIsolation:
    """One org cannot receive another org's model or state."""

    def test_tenant_isolation_in_admin(self):
        """Different orgs have independent provisioning state."""
        r = _redis()
        org_a = f"{_TEST_PREFIX}tenant-a"
        org_b = f"{_TEST_PREFIX}tenant-b"
        try:
            r.set_provisioning_state(org_a, ProvisioningStatus.TRAINING)
            r.set_provisioning_state(org_b, ProvisioningStatus.READY)

            state_a = r.get_provisioning_state(org_a)
            state_b = r.get_provisioning_state(org_b)

            assert state_a["status"] == ProvisioningStatus.TRAINING.value
            assert state_b["status"] == ProvisioningStatus.READY.value
            assert state_a["status"] != state_b["status"]
        finally:
            _cleanup_redis(r, [org_a, org_b])
            r.close()


# =========================================================================
# Run
# =========================================================================

if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v", "--tb=short", "-x"]))
