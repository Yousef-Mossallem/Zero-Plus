# tests/test_behavior_redis_integration.py
# ============================================================
# FALVEX — AI Service
# REAL Redis integration tests for behavior training locks and state.
#
# These tests talk to the actual Redis instance configured for the AI
# Service. They are NOT mocked.
#
# Safety rules honored here:
#   • Only org-scoped keys created by these tests are touched.
#   • No FLUSHDB / FLUSHALL, no key scans, no deletes of unknown keys.
#   • Every org id is unique per run and removed in the fixture teardown.
#   • If Redis is unreachable the suite skips and must be reported BLOCKED.
# ============================================================

from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path
from typing import Callable, List, Optional

import pytest

from app.config import Settings, get_settings
from app.models.base_model import ModelKind
from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorModelState,
    BehaviorRolloutMode,
    BehaviorTrainingStatus,
)
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient
from app.training.behavior_training import (
    generate_synthetic_clean_training_set,
    train_and_publish_organization_behavior_model,
)

_TEST_PREFIX = "falvex:test:behavior-gap:"


def _lock_key(org_id: str) -> str:
    return f"falvex:behavior:lock:{org_id}"


def _state_key(org_id: str) -> str:
    return f"falvex:behavior:state:{org_id}"


@pytest.fixture(scope="module")
def redis_client():
    client = RedisClient(settings=get_settings())
    if not client.connect():
        pytest.skip("Redis not available — real Redis integration tests BLOCKED")
    yield client
    client.close()


@pytest.fixture
def new_org(redis_client):
    created: List[str] = []

    def _new(tag: str) -> str:
        org_id = f"{_TEST_PREFIX}{tag}-{uuid.uuid4().hex[:12]}"
        created.append(org_id)
        return org_id

    yield _new

    for org_id in created:
        redis_client.delete(_lock_key(org_id), _state_key(org_id))


@pytest.fixture
def store(tmp_path: Path) -> ModelStore:
    settings = Settings(
        _env_file=None,
        model_store_path=str(tmp_path / "models"),
        base_models_dir=str(tmp_path / "base_models"),
    )
    return ModelStore(root=tmp_path / "models", settings=settings)


# ============================================================
# Lock primitives
# ============================================================

def test_lock_is_exclusive_per_org(redis_client, new_org):
    org_a = new_org("lock-a")
    org_b = new_org("lock-b")

    token_a = redis_client.acquire_behavior_training_lock(org_a, ttl_sec=30)
    assert token_a
    assert redis_client.acquire_behavior_training_lock(org_a, ttl_sec=30) is None

    token_b = redis_client.acquire_behavior_training_lock(org_b, ttl_sec=30)
    assert token_b
    assert token_b != token_a

    assert redis_client.owns_behavior_training_lock(org_a, token_a) is True
    assert redis_client.release_behavior_training_lock(org_a, "not-the-token") is False
    assert redis_client.owns_behavior_training_lock(org_a, token_a) is True

    assert redis_client.release_behavior_training_lock(org_a, token_a) is True
    assert redis_client.exists(_lock_key(org_a)) is False

    # The lock can be taken again once released.
    assert redis_client.acquire_behavior_training_lock(org_a, ttl_sec=30) is not None


def test_lock_expires_with_its_ttl(redis_client, new_org):
    org_id = new_org("ttl")

    token = redis_client.acquire_behavior_training_lock(org_id, ttl_sec=2)
    assert token
    ttl = redis_client.ttl(_lock_key(org_id))
    assert 0 < ttl <= 2

    time.sleep(2.5)
    assert redis_client.exists(_lock_key(org_id)) is False
    assert redis_client.acquire_behavior_training_lock(org_id, ttl_sec=30) is not None


def test_concurrent_acquire_has_exactly_one_winner(redis_client, new_org):
    org_id = new_org("concurrent")
    workers = 8
    barrier = threading.Barrier(workers)
    guard = threading.Lock()
    tokens: List[Optional[str]] = []

    def worker() -> None:
        barrier.wait()
        token = redis_client.acquire_behavior_training_lock(org_id, ttl_sec=30)
        with guard:
            tokens.append(token)

    threads = [threading.Thread(target=worker) for _ in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert len(tokens) == workers
    winners = [t for t in tokens if t]
    assert len(winners) == 1
    assert redis_client.owns_behavior_training_lock(org_id, winners[0]) is True


# ============================================================
# Lifecycle state in real Redis
# ============================================================

def test_state_is_stored_per_org(redis_client, new_org):
    org_a = new_org("state-a")
    org_b = new_org("state-b")
    manager = BehaviorLifecycleManager(redis_client)

    state = BehaviorModelState(org_id=org_a)
    state.training_status = BehaviorTrainingStatus.READY
    state.n_samples = 150
    state.set_shadow()
    assert manager.save_state(state) is True

    loaded = manager.try_get_state(org_a)
    assert loaded is not None
    assert loaded.training_status == BehaviorTrainingStatus.READY
    assert loaded.n_samples == 150
    assert loaded.rollout_mode == BehaviorRolloutMode.SHADOW

    other = manager.try_get_state(org_b)
    assert other is not None
    assert other.training_status == BehaviorTrainingStatus.NONE
    assert other.rollout_mode == BehaviorRolloutMode.DISABLED


# ============================================================
# Publish flow against real Redis
# ============================================================

def test_publish_takes_and_releases_the_real_lock(redis_client, new_org, store):
    org_id = new_org("publish")
    manager = BehaviorLifecycleManager(redis_client)
    vectors = generate_synthetic_clean_training_set(150, seed="redis-publish")

    result = train_and_publish_organization_behavior_model(
        org_id,
        vectors,
        lifecycle_manager=manager,
        redis_client=redis_client,
        store=store,
        evaluate=False,
    )

    assert result.success is True
    assert redis_client.exists(_lock_key(org_id)) is False

    state = manager.try_get_state(org_id)
    assert state is not None
    assert state.training_status == BehaviorTrainingStatus.READY
    assert state.n_samples == result.n_samples
    assert state.rollout_mode == BehaviorRolloutMode.DISABLED

    assert store.model_path(org_id, ModelKind.BEHAVIOR).exists()


def test_publish_reports_locked_when_another_holder_owns_it(redis_client, new_org, store):
    org_id = new_org("locked")
    manager = BehaviorLifecycleManager(redis_client)
    holder_token = redis_client.acquire_behavior_training_lock(org_id, ttl_sec=30)
    assert holder_token

    result = train_and_publish_organization_behavior_model(
        org_id,
        generate_synthetic_clean_training_set(150, seed="redis-locked"),
        lifecycle_manager=manager,
        redis_client=redis_client,
        store=store,
        evaluate=False,
    )

    assert result.success is False
    assert result.error == "training_locked"
    assert store.model_path(org_id, ModelKind.BEHAVIOR).exists() is False

    state = manager.try_get_state(org_id)
    assert state is not None
    assert state.training_status == BehaviorTrainingStatus.NONE

    assert redis_client.owns_behavior_training_lock(org_id, holder_token) is True


def test_failed_publish_releases_the_real_lock(redis_client, new_org, store):
    org_id = new_org("fail")
    manager = BehaviorLifecycleManager(redis_client)

    result = train_and_publish_organization_behavior_model(
        org_id,
        generate_synthetic_clean_training_set(20, seed="redis-fail"),
        lifecycle_manager=manager,
        redis_client=redis_client,
        store=store,
        evaluate=False,
    )

    assert result.success is False
    assert result.error.startswith("insufficient_samples")
    assert redis_client.exists(_lock_key(org_id)) is False
    assert store.model_path(org_id, ModelKind.BEHAVIOR).exists() is False

    state = manager.try_get_state(org_id)
    assert state is not None
    assert state.training_status == BehaviorTrainingStatus.FAILED


def test_two_orgs_train_independently(redis_client, new_org, store):
    manager = BehaviorLifecycleManager(redis_client)
    org_a = new_org("iso-a")
    org_b = new_org("iso-b")

    for org_id, seed in ((org_a, "redis-iso-a"), (org_b, "redis-iso-b")):
        result = train_and_publish_organization_behavior_model(
            org_id,
            generate_synthetic_clean_training_set(150, seed=seed),
            lifecycle_manager=manager,
            redis_client=redis_client,
            store=store,
            evaluate=False,
        )
        assert result.success is True

    assert store.model_path(org_a, ModelKind.BEHAVIOR).exists()
    assert store.model_path(org_b, ModelKind.BEHAVIOR).exists()
    assert redis_client.exists(_lock_key(org_a)) is False
    assert redis_client.exists(_lock_key(org_b)) is False


# ============================================================
# Redis unavailable
# ============================================================

def test_unavailable_redis_never_raises():
    settings = get_settings().model_copy(update={"redis_port": 6399})
    client = RedisClient(settings=settings)
    try:
        assert client.connect() is False
        org_id = f"{_TEST_PREFIX}down-{uuid.uuid4().hex[:8]}"
        assert client.acquire_behavior_training_lock(org_id, ttl_sec=30) is None
        assert client.release_behavior_training_lock(org_id, "token") is False
        assert client.owns_behavior_training_lock(org_id, "token") is False
        assert client.exists(_lock_key(org_id)) is False
    finally:
        client.close()


def test_publish_refuses_to_run_when_redis_is_unavailable(tmp_path):
    settings = get_settings().model_copy(update={"redis_port": 6399})
    client = RedisClient(settings=settings)
    store = ModelStore(
        root=tmp_path / "models",
        settings=Settings(
            _env_file=None,
            model_store_path=str(tmp_path / "models"),
            base_models_dir=str(tmp_path / "base_models"),
        ),
    )
    org_id = f"{_TEST_PREFIX}down-publish-{uuid.uuid4().hex[:8]}"
    try:
        assert client.connect() is False
        result = train_and_publish_organization_behavior_model(
            org_id,
            generate_synthetic_clean_training_set(150, seed="redis-down"),
            redis_client=client,
            store=store,
            evaluate=False,
        )
        # Training is refused rather than silently proceeding without a lock.
        assert result.success is False
        assert result.error == "training_locked"
        assert store.model_path(org_id, ModelKind.BEHAVIOR).exists() is False
    finally:
        client.close()
