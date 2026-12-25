# tests/test_request_pipeline.py
# ============================================================
# FALVEX — AI Service
# Request pipeline tests (Phase 6)
#
# Covers:
#   • Redis pipeline helpers (MGET, batch ordering/TTL, INCR+EXPIRE)
#   • Session tracker pipelined read/write correctness
#   • /analyze pipeline round-trip count, cache path, response contract
#   • Background-learning gating inside the pipeline
#   • Concurrent analysis safety
#   • Event-loop responsiveness (blocking pipeline runs off the loop)
#   • No model disk I/O on warm requests
# ============================================================

from __future__ import annotations

import asyncio
import json
import math
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from app.api import analyze as analyze_module
from app.config import Settings
from app.features import session_tracker as session_module
from app.features.session_tracker import (
    SessionDriftResult,
    SessionTracker,
    SessionUpdateResult,
    resolve_identity,
)
from app.models.anomaly_detector import AnomalyDetector
from app.models.base_model import ModelKind, ScoreResult
from app.models.model_registry import ModelRegistry, OrgScoreBundle
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient
from app.schemas.request import AnalysisPhase, AnalyzeRequest, HttpMethod
from app.schemas.response import Recommendation
from app.training.datasets import stable_rng

REDIS_DB = int(os.environ.get("REDIS_DB", "2"))

# Response keys captured from the pre-optimization baseline (HTTP JSON)
BASELINE_RESPONSE_KEYS = {
    "anomaly",
    "behavior",
    "behavior_score",
    "comparison",
    "confidence",
    "confidence_level",
    "future",
    "learning",
    "model_version",
    "org_id",
    "path_sensitivity",
    "phase",
    "reasons",
    "recommendation",
    "request_id",
    "session_drift",
    "session_id",
    "surge",
    "ts",
}


# =============================================================================
# Helpers
# =============================================================================

def _redis_settings(**overrides: Any) -> Settings:
    kwargs: Dict[str, Any] = dict(
        _env_file=None,
        redis_db=REDIS_DB,
        model_persist_enabled=False,
        background_learning_enabled=False,
    )
    kwargs.update(overrides)
    return Settings(**kwargs)


def _redis() -> RedisClient:
    client = RedisClient(settings=_redis_settings())
    if not client.connect():
        pytest.skip("Redis not available")
    return client


def _features(seed: int = 1) -> List[Dict[str, float]]:
    rng = stable_rng(f"pipeline-{seed}", seed)
    out = []
    for _ in range(40):
        out.append({
            "a": rng.random(),
            "b": rng.random(),
            "c": float(rng.randint(0, 3)),
            "d": rng.random() * 10.0,
        })
    return out


def _request(org_id: str, **overrides: Any) -> AnalyzeRequest:
    base: Dict[str, Any] = dict(
        phase=AnalysisPhase.PRE_DECISION,
        org_id=org_id,
        request_id=f"req-{uuid.uuid4().hex[:8]}",
        session_id=None,
        ip=f"198.51.100.{uuid.uuid4().int % 200 + 1}",
        path="/products",
        method=HttpMethod.GET,
        user_agent="Mozilla/5.0 (test)",
    )
    base.update(overrides)
    return AnalyzeRequest(**base)


class _CountingBatch:
    def __init__(self, inner: Any, owner: "_CountingRedis") -> None:
        self._inner = inner
        self._owner = owner

    def _call(self, name: str, *args: Any, **kwargs: Any) -> "_CountingBatch":
        getattr(self._inner, name)(*args, **kwargs)
        return self

    def get(self, key): return self._call("get", key)
    def lrange(self, key, start=0, end=-1): return self._call("lrange", key, start, end)
    def rpush(self, key, value): return self._call("rpush", key, value)
    def ltrim(self, key, start, end): return self._call("ltrim", key, start, end)
    def expire(self, key, ttl): return self._call("expire", key, ttl)
    def set(self, key, value, *, ttl_sec=None): return self._call("set", key, value, ttl_sec=ttl_sec)
    def delete(self, *keys): return self._call("delete", *keys)
    def incrby(self, key, amount=1): return self._call("incrby", key, amount)

    def execute(self) -> Optional[List[Any]]:
        self._owner.round_trips += 1
        self._owner.calls.append("pipeline_execute")
        return self._inner.execute()


class _CountingRedis:
    """Proxy around RedisClient counting network round trips."""

    def __init__(self, inner: RedisClient) -> None:
        self._inner = inner
        self.round_trips = 0
        self.calls: List[str] = []
        self._lock = threading.Lock()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def reset_counts(self) -> None:
        with self._lock:
            self.round_trips = 0
            self.calls = []

    def get_many_json(self, keys: List[str]):
        with self._lock:
            self.round_trips += 1
            self.calls.append("get_many_json")
        return self._inner.get_many_json(keys)

    def pipeline(self):
        batch = self._inner.pipeline()
        if batch is None:
            return None
        return _CountingBatch(batch, self)


class _StubRegistry:
    background_learning_enabled = True

    def __init__(self, bundle: OrgScoreBundle, detector: Any = None) -> None:
        self._bundle = bundle
        self._detector = detector
        self.submitted: List[Dict[str, Any]] = []
        self._lock = threading.Lock()

    def score_and_learn(self, org_id: str, features: Any, **kwargs: Any) -> OrgScoreBundle:
        return self._bundle

    def get_behavior_model(self, org_id: str):
        return self._detector

    def submit_learning(self, org_id: str, features: Any, *, anomaly_score: float = None) -> bool:
        with self._lock:
            self.submitted.append({
                "org_id": org_id,
                "features": dict(features),
                "anomaly_score": anomaly_score,
            })
        return True


class _FakeRedis:
    def __init__(self) -> None:
        self.data: Dict[str, str] = {}
        self.available = True

    def get_json(self, key: str):
        raw = self.data.get(key)
        return json.loads(raw) if raw is not None else None

    def set_json(self, key: str, value: Any, ttl_sec: int = None) -> bool:
        self.data[key] = json.dumps(value, default=str)
        return True

    def list_push_cap(self, key: str, value: str, *, max_len: int, ttl_sec=None) -> bool:
        return True


def _ready_bundle(org_id: str) -> OrgScoreBundle:
    return OrgScoreBundle(
        org_id=org_id,
        anomaly=ScoreResult(
            score=0.12, confidence=0.8, ready=True, model_version="anomaly-v1",
            org_id=org_id, kind=ModelKind.ANOMALY.value, details={},
        ),
        surge=ScoreResult(
            score=0.05, confidence=0.7, ready=True, model_version="surge-v1",
            org_id=org_id, kind=ModelKind.SURGE.value, details={},
        ),
        processing_ms=1.0,
    )


def _neutral_observe(req, features, **kwargs):
    return SessionUpdateResult(
        identity_key="identity-test",
        history_size_after=1,
        stored=False,
        drift=SessionDriftResult(score=0.0, identity_key="identity-test"),
    )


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


# =============================================================================
# Redis helpers
# =============================================================================

class TestRedisHelpers:
    def test_get_many_json_single_roundtrip_and_decoding(self):
        client = _redis()
        raw = client._client
        prefix = f"falvex:test:req:{uuid.uuid4().hex[:8]}"
        k1, k2, k3, kbad = f"{prefix}:a", f"{prefix}:b", f"{prefix}:c", f"{prefix}:bad"
        try:
            client.set_json(k1, {"x": 1}, ttl_sec=30)
            client.set_json(k2, [1, 2, 3], ttl_sec=30)
            raw.set(kbad, "not-json")
            values = client.get_many_json([k1, k2, k3, kbad])
            assert values == [{"x": 1}, [1, 2, 3], None, None]
        finally:
            raw.delete(k1, k2, k3, kbad)

    def test_pipeline_batch_preserves_order_and_ttls(self):
        client = _redis()
        raw = client._client
        prefix = f"falvex:test:req:{uuid.uuid4().hex[:8]}"
        k_set, k_list = f"{prefix}:set", f"{prefix}:list"
        try:
            batch = client.pipeline()
            assert batch is not None
            batch.set(k_set, "v", ttl_sec=25)
            batch.rpush(k_list, "1")
            batch.rpush(k_list, "2")
            batch.rpush(k_list, "3")
            batch.ltrim(k_list, -2, -1)
            batch.expire(k_list, 20)
            result = batch.execute()
            assert result is not None
            assert raw.get(k_set) == "v"
            assert raw.lrange(k_list, 0, -1) == ["2", "3"]
            assert 0 < raw.ttl(k_set) <= 25
            assert 0 < raw.ttl(k_list) <= 20
        finally:
            raw.delete(k_set, k_list)

    def test_incr_with_ttl_single_roundtrip(self):
        client = _redis()
        raw = client._client
        key = f"falvex:test:req:{uuid.uuid4().hex[:8]}:counter"
        try:
            assert client.incr_with_ttl(key, 30) == 1
            assert client.incr_with_ttl(key, 30) == 2
            assert raw.get(key) == "2"
            assert 0 < raw.ttl(key) <= 30
        finally:
            raw.delete(key)


# =============================================================================
# Session tracker pipelining
# =============================================================================

class TestSessionTrackerPipelining:
    def test_pipelined_observe_matches_sequential_semantics(self):
        client = _redis()
        settings = _redis_settings()
        tracker = SessionTracker(redis_client=client, settings=settings)

        # Any fallback to single-command helpers proves the pipelined path
        # was bypassed and fails the test.
        def _boom(*args, **kwargs):
            raise AssertionError("sequential Redis path used")

        client.get_json = _boom  # type: ignore[method-assign]
        client.set_json = _boom  # type: ignore[method-assign]
        client.list_lrange = _boom  # type: ignore[method-assign]
        client.list_push_cap = _boom  # type: ignore[method-assign]
        client.delete = _boom  # type: ignore[method-assign]

        org = f"org-sess-{uuid.uuid4().hex[:8]}"
        req = _request(org, session_id=f"sess-{uuid.uuid4().hex[:8]}", ip="203.0.113.9")
        identity, kind = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
        meta_key = identity + ":meta"
        raw = client._client
        try:
            assert kind == "sid"
            f1 = {"f1": 1.0, "f2": 2.0, "f3": 3.0}
            f2 = {"f1": 2.0, "f2": 2.0, "f3": 4.0}
            f3 = {"f1": 2.0, "f2": 2.0, "f3": 4.0}

            r1 = tracker.observe(req, f1)
            assert r1.stored is True
            assert r1.drift.history_size == 0
            assert r1.history_size_after == 1

            r2 = tracker.observe(req, f2)
            assert r2.stored is True
            assert r2.drift.history_size == 1
            assert r2.history_size_after == 2

            r3 = tracker.observe(req, f3)
            assert r3.stored is True
            assert r3.drift.history_size == 2
            assert r3.history_size_after == 3

            assert raw.llen(identity) == 3
            meta = json.loads(raw.get(meta_key))
            assert meta["schema"] == session_module.SCHEMA_VERSION
            assert meta["feature_keys"] == ["f1", "f2", "f3"]
            assert 0 < raw.ttl(identity) <= settings.session_ttl_sec
            assert 0 < raw.ttl(meta_key) <= settings.session_ttl_sec

            # Untrusted / dry-run observations are scored but never stored
            r_untrusted = tracker.observe(req, f2, store=True, trusted=False)
            assert r_untrusted.stored is False
            assert "not_stored_untrusted" in r_untrusted.drift.reasons
            assert raw.llen(identity) == 3

            r_dry = tracker.observe(req, f2, store=False)
            assert r_dry.stored is False
            assert raw.llen(identity) == 3

            # Meta loss with existing history triggers a schema reset + fresh write
            raw.delete(meta_key)
            r_reset = tracker.observe(req, f1)
            assert "schema_reset" in r_reset.drift.reasons
            assert r_reset.stored is True
            assert raw.llen(identity) == 1
        finally:
            raw.delete(identity, meta_key)

    def test_pipelined_rotation_tracking(self):
        client = _redis()
        settings = _redis_settings()
        tracker = SessionTracker(redis_client=client, settings=settings)
        tracker.rotation_threshold = 3
        org = f"org-rot-{uuid.uuid4().hex[:8]}"
        ip = "203.0.113.55"
        raw = client._client
        rot_key = f"falvex:sessrot:{org}:{session_module._short_hash(ip, salt=tracker.salt)}"
        identities: List[str] = []
        try:
            for i in range(3):
                req = _request(org, session_id=f"rot-sess-{i}-{uuid.uuid4().hex[:6]}", ip=ip)
                identity, _ = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
                identities.append(identity)
                res = tracker.observe(req, {"f1": float(i), "f2": 1.0})
                if i == 2:
                    assert res.drift.identity_rotation is True
                    assert res.drift.details["ip_distinct_identities"] == 3.0
            assert raw.llen(rot_key) == 3
            assert 0 < raw.ttl(rot_key) <= settings.session_ttl_sec
        finally:
            keys = [rot_key]
            for identity in identities:
                keys.extend([identity, identity + ":meta"])
            raw.delete(*keys)


# =============================================================================
# /analyze pipeline
# =============================================================================

class TestAnalyzePipeline:
    def _patch(self, monkeypatch, *, settings: Settings, stub: _StubRegistry, redis_client: Any):
        monkeypatch.setattr(analyze_module, "get_redis", lambda: redis_client)
        monkeypatch.setattr(analyze_module, "get_registry", lambda: stub)
        tracker = SessionTracker(redis_client=redis_client, settings=settings)
        monkeypatch.setattr(session_module, "_tracker", tracker)
        return tracker

    def test_round_trips_cache_and_response_contract(self, monkeypatch):
        client = _redis()
        raw = client._client
        counting = _CountingRedis(client)
        settings = _redis_settings(ai_cache_ttl_sec=60, session_ttl_sec=60)
        org = f"org-pipe-{uuid.uuid4().hex[:8]}"
        stub = _StubRegistry(_ready_bundle(org))
        tracker = self._patch(monkeypatch, settings=settings, stub=stub, redis_client=counting)

        req = _request(org, session_id=f"sess-{uuid.uuid4().hex[:8]}")
        identity, _ = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
        meta_key = identity + ":meta"
        rot_key = (
            f"falvex:sessrot:{org}:"
            f"{session_module._short_hash(req.ip, salt=tracker.salt)}"
        )
        cache_key = analyze_module._cache_key(req)
        samples_key = f"falvex:train:samples:{org}"
        try:
            counting.reset_counts()
            resp = analyze_module._analyze_pipeline(req, settings, time.perf_counter())
            first_trips = counting.round_trips
            first_calls = list(counting.calls)

            assert resp.learning.model_status == "ready"
            assert resp.learning.cache_hit is False
            assert resp.learning.learned is True
            assert len(stub.submitted) == 1
            assert stub.submitted[0]["org_id"] == org

            # Pipeline layout: MGET(cache+state), session read, session write,
            # final cache+sample write = 4 round trips (was ~9 before).
            assert first_trips == 4, first_calls
            assert first_calls.count("get_many_json") == 1
            assert first_calls.count("pipeline_execute") == 3

            # API response contract preserved
            payload = resp.model_dump(mode="json")
            assert set(payload.keys()) == BASELINE_RESPONSE_KEYS
            assert resp.recommendation == Recommendation.ALLOW

            # Cache + retraining sample written in the final pipeline
            assert raw.get(cache_key) is not None
            assert 0 < raw.ttl(cache_key) <= settings.ai_cache_ttl_sec
            assert raw.llen(samples_key) == 1
            sample = json.loads(raw.lrange(samples_key, 0, -1)[0])
            assert "_event_ts" in sample and "path_sens_weight" in sample
            assert raw.llen(identity) == 1

            # Second identical request hits the response cache in ONE round trip
            counting.reset_counts()
            resp2 = analyze_module._analyze_pipeline(req, settings, time.perf_counter())
            assert resp2.learning.cache_hit is True
            assert counting.round_trips == 1
            assert counting.calls == ["get_many_json"]
            assert len(stub.submitted) == 1
            assert raw.llen(identity) == 1
        finally:
            raw.delete(cache_key, identity, meta_key, rot_key, samples_key)

    def test_blocked_decision_is_not_submitted_for_learning(self, monkeypatch):
        client = _redis()
        raw = client._client
        settings = _redis_settings()
        org = f"org-block-{uuid.uuid4().hex[:8]}"
        bundle = _ready_bundle(org)
        bundle.anomaly = ScoreResult(
            score=0.97, confidence=0.9, ready=True, model_version="anomaly-v1",
            org_id=org, kind=ModelKind.ANOMALY.value, details={},
        )
        bundle.surge = ScoreResult(
            score=0.8, confidence=0.8, ready=True, model_version="surge-v1",
            org_id=org, kind=ModelKind.SURGE.value, details={"detected": True},
        )
        stub = _StubRegistry(bundle)
        self._patch(monkeypatch, settings=settings, stub=stub, redis_client=client)

        req = _request(org, session_id=f"sess-{uuid.uuid4().hex[:8]}", risk_score_so_far=95.0)
        identity, _ = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
        meta_key = identity + ":meta"
        cache_key = analyze_module._cache_key(req)
        samples_key = f"falvex:train:samples:{org}"
        try:
            resp = analyze_module._analyze_pipeline(req, settings, time.perf_counter())
            assert resp.recommendation != Recommendation.ALLOW
            assert stub.submitted == []
            assert resp.learning.learned is False
            assert raw.get(cache_key) is not None
            assert raw.llen(samples_key) == 1  # retained for retraining buffer
        finally:
            raw.delete(cache_key, identity, meta_key, samples_key)

    def test_simulation_traffic_is_not_learned(self, monkeypatch):
        client = _redis()
        raw = client._client
        settings = _redis_settings()
        org = f"org-sim-{uuid.uuid4().hex[:8]}"
        stub = _StubRegistry(_ready_bundle(org))
        self._patch(monkeypatch, settings=settings, stub=stub, redis_client=client)

        req = _request(
            org,
            session_id=f"sess-{uuid.uuid4().hex[:8]}",
            extra={"simulation": True},
        )
        identity, _ = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
        meta_key = identity + ":meta"
        cache_key = analyze_module._cache_key(req)
        samples_key = f"falvex:train:samples:{org}"
        try:
            resp = analyze_module._analyze_pipeline(req, settings, time.perf_counter())
            assert resp.recommendation == Recommendation.ALLOW
            assert stub.submitted == []
            assert resp.learning.learned is False
        finally:
            raw.delete(cache_key, identity, meta_key, samples_key)

    def test_event_loop_stays_responsive_during_pipeline(self, monkeypatch):
        settings = _redis_settings()
        org = f"org-loop-{uuid.uuid4().hex[:8]}"
        stub = _StubRegistry(_ready_bundle(org))
        fake = _FakeRedis()
        monkeypatch.setattr(analyze_module, "get_redis", lambda: fake)
        monkeypatch.setattr(analyze_module, "get_registry", lambda: stub)
        monkeypatch.setattr(analyze_module, "observe_session", _neutral_observe)

        real_extract = analyze_module.extract_features

        def slow_extract(req, **kwargs):
            time.sleep(0.15)
            return real_extract(req, **kwargs)

        monkeypatch.setattr(analyze_module, "extract_features", slow_extract)
        req = _request(org)

        async def _run():
            done = False
            ticks = 0

            async def ticker():
                nonlocal ticks
                while not done:
                    ticks += 1
                    await asyncio.sleep(0.01)

            task = asyncio.create_task(analyze_module.analyze(req, None, settings))
            tick_task = asyncio.create_task(ticker())
            response = await task
            done = True
            await tick_task
            return response, ticks

        resp, ticks = asyncio.run(_run())
        assert resp.learning.model_status == "ready"
        # 150ms of blocking work in the worker thread must not freeze the loop
        assert ticks >= 5, f"event loop blocked: only {ticks} ticks"

    def test_concurrent_analysis_is_safe(self, monkeypatch):
        client = _redis()
        raw = client._client
        settings = _redis_settings()
        org = f"org-conc-{uuid.uuid4().hex[:8]}"
        stub = _StubRegistry(_ready_bundle(org))
        tracker = self._patch(
            monkeypatch, settings=settings, stub=stub, redis_client=client
        )

        requests: List[AnalyzeRequest] = []
        for i in range(48):
            req = _request(
                org,
                ip=f"198.51.100.{i + 1}",
                session_id=f"conc-sess-{i}-{uuid.uuid4().hex[:6]}",
            )
            requests.append(req)

        results: List[Any] = []
        errors: List[BaseException] = []
        lock = threading.Lock()

        def worker(batch: List[AnalyzeRequest]):
            try:
                for req in batch:
                    resp = analyze_module._analyze_pipeline(
                        req, settings, time.perf_counter()
                    )
                    with lock:
                        results.append(resp)
            except BaseException as exc:  # pragma: no cover
                with lock:
                    errors.append(exc)

        threads = [
            threading.Thread(target=worker, args=(requests[i::6],))
            for i in range(6)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30.0)

        try:
            assert errors == []
            assert len(results) == 48
            for resp in results:
                assert resp.learning.model_status == "ready"
                assert all(r.code != "pipeline_error" for r in resp.reasons)
                assert math.isfinite(resp.anomaly.score)
        finally:
            keys: List[str] = []
            for req in requests:
                identity, _ = resolve_identity(req, getattr(settings, "session_hash_salt", ""))
                rot_key = (
                    f"falvex:sessrot:{org}:"
                    f"{session_module._short_hash(req.ip, salt=tracker.salt)}"
                )
                keys.extend([
                    identity,
                    identity + ":meta",
                    rot_key,
                    analyze_module._cache_key(req),
                ])
            keys.append(f"falvex:train:samples:{org}")
            # unique keys only
            raw.delete(*sorted(set(keys)))

    def test_warm_request_does_no_model_disk_io(self, tmp_path, monkeypatch):
        settings = Settings(
            _env_file=None,
            model_store_path=str(tmp_path / "models"),
            base_models_dir=str(tmp_path / "base_models"),
            provisioning_feature_version="1.0.0-test",
            model_persist_enabled=False,
            background_learning_enabled=False,
        )
        store = ModelStore(settings=settings)
        org = f"org-warm-{uuid.uuid4().hex[:8]}"
        _prepare_org(store, org, learn=25)
        registry = ModelRegistry(store=store, settings=settings)
        try:
            assert registry.get_or_create(org) is not None

            def _no_disk(*args, **kwargs):
                raise AssertionError("model disk I/O on warm request path")

            monkeypatch.setattr(store, "load_payload", _no_disk)
            monkeypatch.setattr(store, "load_into", _no_disk)
            monkeypatch.setattr(store, "save", _no_disk)
            monkeypatch.setattr(store, "write_blob", _no_disk)
            monkeypatch.setattr(store, "build_payload", _no_disk)

            fake = _FakeRedis()
            monkeypatch.setattr(analyze_module, "get_redis", lambda: fake)
            monkeypatch.setattr(analyze_module, "get_registry", lambda: registry)
            monkeypatch.setattr(analyze_module, "observe_session", _neutral_observe)

            for i in range(3):
                req = _request(org, ip=f"198.51.100.{i + 1}")
                resp = analyze_module._analyze_pipeline(
                    req, settings, time.perf_counter()
                )
                assert resp.learning.model_status == "ready"
                assert all(r.code != "pipeline_error" for r in resp.reasons)
        finally:
            registry.close()
