# tests/behavior_it_setup.py
# ============================================================
# FALVEX — AI Service
# Helper for the Gateway → AI integration test.
#
# Prepares ONE throwaway test organization with a ready behavior model in
# SHADOW mode, and removes exactly what it created afterwards.
#
#   python -m tests.behavior_it_setup prepare  --org <org_id>
#   python -m tests.behavior_it_setup teardown --org <org_id>
#
# The vectors used here are SYNTHETIC and exist only so the automated
# integration test has a ready model. Never point this at a real
# organization.
# ============================================================

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.config import get_settings
from app.models.behavior_lifecycle import BehaviorLifecycleManager
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient
from app.training.behavior_training import (
    generate_synthetic_clean_training_set,
    train_and_publish_organization_behavior_model,
)


def _clients():
    settings = get_settings()
    redis = RedisClient(settings=settings)
    if not redis.connect():
        raise SystemExit("Redis not available — integration setup BLOCKED")
    return settings, redis, ModelStore(settings=settings)


def prepare(org_id: str) -> None:
    settings, redis, store = _clients()
    lifecycle = BehaviorLifecycleManager(redis)

    result = train_and_publish_organization_behavior_model(
        org_id,
        generate_synthetic_clean_training_set(150, seed=f"it-{org_id}"),
        lifecycle_manager=lifecycle,
        redis_client=redis,
        store=store,
        evaluate=False,
    )
    if not result.success:
        raise SystemExit(f"publish failed: {result.error}")

    lifecycle.set_shadow(org_id)

    state = lifecycle.try_get_state(org_id)
    print(f"org_id={org_id}")
    print(f"n_samples={state.n_samples if state else 'unknown'}")
    print(f"rollout_mode={state.rollout_mode.value if state else 'unknown'}")
    redis.close()


def teardown(org_id: str) -> None:
    _settings, redis, store = _clients()
    client = redis._ensure()
    removed = 0

    if client is not None:
        # Org-scoped keys created by this test only.
        for key in (
            f"falvex:behavior:state:{org_id}",
            f"falvex:behavior:lock:{org_id}",
        ):
            removed += client.delete(key)

        cursor = 0
        while True:
            cursor, keys = client.scan(cursor, match=f"falvex:sess:{org_id}:*", count=100)
            if keys:
                removed += client.delete(*keys)
            if cursor == 0:
                break

        cursor = 0
        while True:
            cursor, keys = client.scan(cursor, match="falvex:cache:analyze:*", count=100)
            stale = []
            for key in keys:
                try:
                    raw = redis.get_json(key)
                except Exception:
                    continue
                if isinstance(raw, dict) and raw.get("org_id") == org_id:
                    stale.append(key)
            if stale:
                removed += client.delete(*stale)
            if cursor == 0:
                break

    store.delete(org_id)
    redis.close()
    print(f"removed_redis_keys={removed} org_id={org_id}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Gateway → AI integration test setup")
    parser.add_argument("action", choices=["prepare", "teardown"])
    parser.add_argument("--org", required=True)
    args = parser.parse_args()

    if args.action == "prepare":
        prepare(args.org)
    else:
        teardown(args.org)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
