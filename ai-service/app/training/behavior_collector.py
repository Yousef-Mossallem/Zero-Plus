# app/training/behavior_collector.py
# ============================================================
# Zero Plus — AI Service
# Behavior observation buffer (Redis, per organization)
#
# Purpose:
#   Collect clean, eligible, real behavior observations produced by the
#   /analyze pipeline so the background behavior training worker can create
#   and refresh organization-specific behavior models.
#
# Rules:
#   • Only validated 31-dim behavior vectors are stored (no raw PII).
#   • Bounded list length + TTL per organization.
#   • Simulation / suspicious observations are filtered BEFORE this module
#     (see behavior_training.is_eligible_for_behavior_training).
#   • Every observation carries the existing event identity
#     (session_id + behavior batch_number) so a replayed batch can never be
#     counted twice toward the training threshold.
#   • Never raises: Redis failures are fail-open.
# ============================================================

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from typing import Any, List, Optional, Tuple

from app.features.behavior_features import validate_behavior_vector

logger = logging.getLogger("zero-plus-ai.behavior_collector")

BEHAVIOR_SAMPLES_KEY_PREFIX = "zp:behavior:samples"

DEFAULT_BUFFER_SIZE = 2000
DEFAULT_BUFFER_TTL_SEC = 2_592_000  # 30 days

# Upper bound for a stored event identity, so a hostile payload can never
# inflate the Redis entry beyond the vector itself.
MAX_SAMPLE_ID_LENGTH = 200


def behavior_samples_key(org_id: str) -> str:
    return f"{BEHAVIOR_SAMPLES_KEY_PREFIX}:{org_id}"


def _buffer_config(settings: Any) -> Tuple[int, int]:
    max_len = int(getattr(settings, "behavior_buffer_size", DEFAULT_BUFFER_SIZE) or DEFAULT_BUFFER_SIZE)
    ttl = int(getattr(settings, "behavior_buffer_ttl_sec", DEFAULT_BUFFER_TTL_SEC) or DEFAULT_BUFFER_TTL_SEC)
    return max(1, max_len), max(1, ttl)


def _normalize_sample_id(sample_id: Optional[str]) -> Optional[str]:
    """Trim/validate an event identity; None means "no identity available"."""
    if not isinstance(sample_id, str):
        return None
    cleaned = sample_id.strip()
    if not cleaned:
        return None
    return cleaned[:MAX_SAMPLE_ID_LENGTH]


def encode_behavior_sample_entry(
    vector: List[float],
    sample_id: Optional[str] = None,
) -> str:
    """
    Serialize one observation for the Redis list.

    Entries written before identity tracking existed are plain JSON arrays;
    new entries that carry an identity are objects ``{"id": ..., "v": [...]}``.
    Both shapes are accepted on read (see decode_behavior_sample_entry).
    """
    values = [float(v) for v in vector]
    normalized_id = _normalize_sample_id(sample_id)
    if normalized_id is None:
        return json.dumps(values, separators=(",", ":"))
    return json.dumps({"id": normalized_id, "v": values}, separators=(",", ":"))


def decode_behavior_sample_entry(
    raw: Any,
) -> Tuple[Optional[List[float]], Optional[str]]:
    """
    Decode one stored entry into ``(vector, sample_id)``.

    Returns ``(None, None)`` when the entry is corrupt, is not a canonical
    31-dimensional vector, or fails feature validation. Never raises.
    """
    try:
        if isinstance(raw, (bytes, bytearray)):
            raw = raw.decode("utf-8")
        data = json.loads(raw) if isinstance(raw, str) else raw
        sample_id: Optional[str] = None
        if isinstance(data, dict):
            sample_id = _normalize_sample_id(data.get("id"))
            data = data.get("v")
        if not isinstance(data, list):
            return None, None
        vector = [float(v) for v in data]
        if not validate_behavior_vector(vector):
            return None, None
        return vector, sample_id
    except Exception:
        return None, None


def prepare_behavior_sample_write(
    org_id: str,
    vector: List[float],
    *,
    settings: Any,
    sample_id: Optional[str] = None,
) -> Optional[Tuple[str, str, int, int]]:
    """
    Build the Redis write payload for one behavior observation.

    ``sample_id`` is the existing event identity (session_id + batch_number).
    It is stored alongside the vector so replayed batches can be rejected at
    training time instead of inflating the qualified-sample count.

    Returns (key, json_payload, max_len, ttl_sec) or None when the vector is
    invalid. Used by the /analyze final write pipeline so collection adds no
    extra round trip.
    """
    try:
        if not validate_behavior_vector(vector):
            return None
        payload = encode_behavior_sample_entry(vector, sample_id)
        max_len, ttl = _buffer_config(settings)
        return behavior_samples_key(org_id), payload, max_len, ttl
    except Exception:
        return None


def record_behavior_sample(
    redis: Any,
    org_id: str,
    vector: List[float],
    *,
    settings: Any,
    sample_id: Optional[str] = None,
) -> bool:
    """Append one behavior vector (fallback path when no pipeline is available)."""
    prepared = prepare_behavior_sample_write(
        org_id, vector, settings=settings, sample_id=sample_id
    )
    if prepared is None or redis is None:
        return False
    key, payload, max_len, ttl = prepared
    try:
        rpush = getattr(redis, "list_rpush", None)
        if callable(rpush):
            if rpush(key, payload) is None:
                return False
            ltrim = getattr(redis, "list_ltrim", None)
            if callable(ltrim):
                ltrim(key, -max_len, -1)
            expire = getattr(redis, "expire", None)
            if callable(expire):
                expire(key, ttl)
            return True
        client = getattr(redis, "_ensure", lambda: None)()
        if client is None:
            return False
        client.rpush(key, payload)
        client.ltrim(key, -max_len, -1)
        client.expire(key, ttl)
        return True
    except Exception as exc:
        logger.debug("Behavior sample write failed org=%s: %s", org_id, exc)
        return False


def pending_behavior_samples(redis: Any, org_id: str) -> int:
    """Number of buffered behavior observations for one organization."""
    if redis is None:
        return 0
    key = behavior_samples_key(org_id)
    try:
        llen = getattr(redis, "list_llen", None)
        if callable(llen):
            return max(0, int(llen(key) or 0))
        client = getattr(redis, "_ensure", lambda: None)()
        if client is None:
            return 0
        return max(0, int(client.llen(key) or 0))
    except Exception:
        return 0


@dataclass
class BehaviorSampleBatch:
    """
    One read of an organization's behavior buffer.

    ``raw_count`` is the number of list entries actually read from Redis and is
    the ONLY correct value for consume_behavior_samples(): trimming by the
    validated/unique count would leave unread entries at the head of the list
    and re-train on them on the next cycle.
    """

    vectors: List[List[float]] = field(default_factory=list)
    raw_count: int = 0
    invalid_count: int = 0
    duplicate_count: int = 0

    def __len__(self) -> int:  # pragma: no cover - convenience
        return len(self.vectors)


def _lrange_raw(redis: Any, key: str, start: int, end: int) -> List[Any]:
    try:
        lrange = getattr(redis, "list_lrange", None)
        if callable(lrange):
            return list(lrange(key, start, end) or [])
        client = getattr(redis, "_ensure", lambda: None)()
        if client is None:
            return []
        return list(client.lrange(key, start, end) or [])
    except Exception:
        return []


def read_behavior_sample_batch(
    redis: Any,
    org_id: str,
    *,
    limit: Optional[int] = None,
) -> BehaviorSampleBatch:
    """
    Read buffered behavior observations for one organization.

    An entry is a qualified sample only when it decodes to a validated
    31-dimensional vector AND its event identity has not already been seen in
    this read window. Corrupt entries, schema-invalid vectors and replayed
    batches are excluded from ``vectors`` but still counted in ``raw_count``.
    Entries stored before identity tracking existed carry no identity and are
    therefore always kept (they cannot be proven duplicates).
    """
    batch = BehaviorSampleBatch()
    if redis is None:
        return batch

    key = behavior_samples_key(org_id)
    end = -1 if limit is None else max(0, int(limit) - 1)
    raw_items = _lrange_raw(redis, key, 0, end)
    batch.raw_count = len(raw_items)

    seen_ids: set = set()
    for raw in raw_items:
        vector, sample_id = decode_behavior_sample_entry(raw)
        if vector is None:
            batch.invalid_count += 1
            continue
        if sample_id is not None:
            if sample_id in seen_ids:
                batch.duplicate_count += 1
                continue
            seen_ids.add(sample_id)
        batch.vectors.append(vector)
    return batch


def read_behavior_samples(
    redis: Any,
    org_id: str,
    *,
    limit: Optional[int] = None,
) -> List[List[float]]:
    """
    Read buffered behavior vectors for one organization.

    Invalid/corrupt entries and replayed batches are skipped; the returned list
    only contains validated, non-duplicate 31-dimensional vectors.
    """
    return read_behavior_sample_batch(redis, org_id, limit=limit).vectors


def consume_behavior_samples(redis: Any, org_id: str, count: int) -> bool:
    """
    Drop the oldest ``count`` consumed observations, keeping newer ones.

    LTRIM with start >= length leaves an empty list (Redis removes empty list
    keys automatically), so consumed samples are never replayed.
    """
    if redis is None or count <= 0:
        return False
    key = behavior_samples_key(org_id)
    try:
        ltrim = getattr(redis, "list_ltrim", None)
        if callable(ltrim):
            return bool(ltrim(key, int(count), -1))
        client = getattr(redis, "_ensure", lambda: None)()
        if client is None:
            return False
        client.ltrim(key, int(count), -1)
        return True
    except Exception as exc:
        logger.debug("Behavior sample consume failed org=%s: %s", org_id, exc)
        return False


def clear_behavior_samples(redis: Any, org_id: str) -> bool:
    """Remove all buffered behavior observations for one organization."""
    if redis is None:
        return False
    key = behavior_samples_key(org_id)
    try:
        delete = getattr(redis, "delete", None)
        if callable(delete):
            delete(key)
            return True
        client = getattr(redis, "_ensure", lambda: None)()
        if client is None:
            return False
        client.delete(key)
        return True
    except Exception:
        return False


__all__ = [
    "BEHAVIOR_SAMPLES_KEY_PREFIX",
    "MAX_SAMPLE_ID_LENGTH",
    "BehaviorSampleBatch",
    "behavior_samples_key",
    "encode_behavior_sample_entry",
    "decode_behavior_sample_entry",
    "prepare_behavior_sample_write",
    "record_behavior_sample",
    "pending_behavior_samples",
    "read_behavior_sample_batch",
    "read_behavior_samples",
    "consume_behavior_samples",
    "clear_behavior_samples",
]
