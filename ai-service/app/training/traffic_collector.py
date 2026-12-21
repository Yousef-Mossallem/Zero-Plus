# app/training/traffic_collector.py
# ============================================================
# Zero Plus — AI Service
# Traffic sample collection for organization model retraining
#
# Live traffic is learned inline by the registry, but nothing is retained,
# so a retraining job has no organization data to train on. This module keeps
# a bounded, per-organization buffer of the exact feature vectors that were
# scored, so a retraining worker can replay real traffic.
#
# Guarantees:
#   - Strictly per-organization: every key is derived from a validated org id
#     and a worker only ever reads its own organization's key.
#   - Bounded: the buffer is capped (retraining_buffer_size) and expires
#     (retraining_buffer_ttl_sec), so an idle organization leaves nothing behind.
#   - Fail-open: every function returns a neutral value instead of raising,
#     because the hot path calls record_sample() from /analyze.
# ============================================================

from __future__ import annotations

import json
import logging
import re
import time
from typing import Any, Dict, List, Mapping, Optional

logger = logging.getLogger("zero-plus-ai.traffic-collector")

# Same shape the admin API enforces: organization ids end up in Redis keys.
_ORG_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

_SAMPLES_PREFIX = "zp:train:samples:"

# A sample is only useful if it round-trips as a flat dict of finite numbers.
_MAX_FEATURE_ABS = 1e12


def _samples_key(org_id: str) -> str:
    return f"{_SAMPLES_PREFIX}{org_id}"


def is_valid_org_id(org_id: Optional[str]) -> bool:
    """True when the id is safe to use inside a Redis key."""
    if not isinstance(org_id, str):
        return False
    return bool(_ORG_ID_PATTERN.fullmatch(org_id.strip()))


def _clean_sample(
    features: Mapping[str, Any],
    event_ts: float,
) -> Optional[Dict[str, float]]:
    """Return a JSON-safe copy of the feature vector, or None when unusable."""
    sample: Dict[str, float] = {}
    try:
        for name, value in features.items():
            if not isinstance(name, str) or name.startswith("_"):
                continue
            number = float(value)
            if number != number or abs(number) > _MAX_FEATURE_ABS:  # NaN / inf / absurd
                return None
            sample[name] = number
        sample["_event_ts"] = float(event_ts)
    except (TypeError, ValueError):
        return None

    if len(sample) < 2:  # only the timestamp — nothing to learn from
        return None

    try:
        json.dumps(sample)
    except (TypeError, ValueError):
        return None

    return sample


def prepare_sample_write(
    org_id: str,
    features: Mapping[str, Any],
    *,
    settings,
    event_ts: Optional[float] = None,
):
    """
    Validate + serialize one sample for storage.

    Returns (key, json_payload, max_len, ttl_sec) or None when the sample is
    invalid. Shared by record_sample and the pipelined /analyze finalizer.
    """
    try:
        if not is_valid_org_id(org_id):
            return None
        sample = _clean_sample(features, event_ts if event_ts is not None else time.time())
        if sample is None:
            return None

        max_len = int(getattr(settings, "retraining_buffer_size", 1000) or 1000)
        ttl_sec = int(getattr(settings, "retraining_buffer_ttl_sec", 604_800) or 604_800)
        return (
            _samples_key(org_id.strip()),
            json.dumps(sample),
            max_len,
            ttl_sec,
        )
    except Exception as exc:
        logger.debug("Traffic sample not prepared org=%s: %s", org_id, exc)
        return None


def _is_redis_available(redis) -> bool:
    """Cheap availability check: no PING when already connected."""
    if redis is None:
        return False
    connected = getattr(redis, "is_connected", None)
    if isinstance(connected, bool):
        if connected:
            return True
        # Disconnected: fall back to the legacy check (may reconnect)
        return bool(getattr(redis, "available", False))
    return bool(getattr(redis, "available", False))


def record_sample(
    redis,
    org_id: str,
    features: Mapping[str, Any],
    *,
    settings,
    event_ts: Optional[float] = None,
) -> bool:
    """
    Append one scored traffic sample to the organization's retraining buffer.

    Never raises. Returns True only when the sample was actually stored.
    """
    try:
        if not _is_redis_available(redis):
            return False

        prepared = prepare_sample_write(
            org_id, features, settings=settings, event_ts=event_ts
        )
        if prepared is None:
            return False
        key, payload, max_len, ttl_sec = prepared

        return bool(
            redis.list_push_cap(
                key,
                payload,
                max_len=max_len,
                ttl_sec=ttl_sec,
            )
        )
    except Exception as exc:
        logger.debug("Traffic sample not recorded org=%s: %s", org_id, exc)
        return False


def pending_samples(redis, org_id: str) -> int:
    """Number of unconsumed samples buffered for the organization."""
    try:
        if not is_valid_org_id(org_id) or redis is None:
            return 0
        return int(redis.list_llen(_samples_key(org_id.strip())))
    except Exception:
        return 0


def read_samples(redis, org_id: str) -> List[Dict[str, float]]:
    """
    Read every buffered sample for the organization.

    Malformed entries are skipped; a partially corrupt buffer never blocks a
    training run.
    """
    samples: List[Dict[str, float]] = []
    try:
        if not is_valid_org_id(org_id) or redis is None:
            return samples

        for raw in redis.list_lrange(_samples_key(org_id.strip()), 0, -1):
            try:
                parsed = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(parsed, dict):
                continue
            if not all(isinstance(value, (int, float)) for value in parsed.values()):
                continue
            samples.append({str(k): float(v) for k, v in parsed.items()})
    except Exception as exc:
        logger.warning("Could not read traffic samples org=%s: %s", org_id, exc)
        return samples

    return samples


def consume_samples(redis, org_id: str, consumed: int) -> None:
    """
    Drop the `consumed` oldest samples after a successful training run.

    Samples appended while the worker was training are preserved so no traffic
    is silently lost.
    """
    try:
        if not is_valid_org_id(org_id) or redis is None or consumed <= 0:
            return

        key = _samples_key(org_id.strip())
        remaining = int(redis.list_llen(key))
        if remaining <= consumed:
            redis.delete(key)
        else:
            redis.list_ltrim(key, consumed, -1)
    except Exception as exc:
        logger.warning("Could not consume traffic samples org=%s: %s", org_id, exc)


__all__ = [
    "is_valid_org_id",
    "prepare_sample_write",
    "record_sample",
    "pending_samples",
    "read_samples",
    "consume_samples",
]
