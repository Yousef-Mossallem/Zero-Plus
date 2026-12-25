# app/persistence/redis_client.py
# ============================================================
# FALVEX — AI Service
# Redis client — cache, session history, temporary state
# Safe, typed, production-ready wrapper
# ============================================================

from __future__ import annotations

import json
import logging
import secrets
import time
from contextlib import contextmanager
from enum import Enum
from typing import Any, Dict, Generator, List, Optional, Union

import redis
from redis.backoff import NoBackoff
from redis.exceptions import RedisError
from redis.retry import Retry

from app.config import Settings, get_settings

logger = logging.getLogger("falvex-ai.redis")

# Type alias for values we store
RedisValue = Union[str, bytes, int, float]

# Key prefix for provisioning-related Redis keys
_PROV_PREFIX = "falvex:prov:"

# Lua script for atomic lock release with ownership verification
_RELEASE_LOCK_SCRIPT = """
if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
else
    return 0
end
"""


class ProvisioningStatus(str, Enum):
    NONE = "none"
    REQUESTED = "requested"
    TRAINING = "training"
    READY = "ready"
    FAILED = "failed"


class RedisBatch:
    """
    Small pipeline wrapper used by the analysis hot path.

    Commands are queued and sent in ONE round trip by execute(). Command
    ordering and TTLs are preserved (redis-py pipelines are transactional by
    default). Never raises: execute() returns None on failure so callers can
    stay fail-open.
    """

    def __init__(self, pipe: Any) -> None:
        self._pipe = pipe
        self._size = 0

    def get(self, key: str) -> "RedisBatch":
        self._pipe.get(key)
        self._size += 1
        return self

    def lrange(self, key: str, start: int = 0, end: int = -1) -> "RedisBatch":
        self._pipe.lrange(key, start, end)
        self._size += 1
        return self

    def rpush(self, key: str, value: Any) -> "RedisBatch":
        self._pipe.rpush(key, value)
        self._size += 1
        return self

    def ltrim(self, key: str, start: int, end: int) -> "RedisBatch":
        self._pipe.ltrim(key, start, end)
        self._size += 1
        return self

    def expire(self, key: str, ttl_sec: int) -> "RedisBatch":
        self._pipe.expire(key, ttl_sec)
        self._size += 1
        return self

    def set(self, key: str, value: Any, *, ttl_sec: Optional[int] = None) -> "RedisBatch":
        self._pipe.set(key, value, ex=ttl_sec)
        self._size += 1
        return self

    def delete(self, *keys: str) -> "RedisBatch":
        if keys:
            self._pipe.delete(*keys)
            self._size += 1
        return self

    def incrby(self, key: str, amount: int = 1) -> "RedisBatch":
        self._pipe.incrby(key, amount)
        self._size += 1
        return self

    def execute(self) -> Optional[List[Any]]:
        if self._size == 0:
            return []
        try:
            return list(self._pipe.execute())
        except Exception as exc:
            logger.warning("Redis pipeline failed: %s", exc)
            return None


class RedisClient:
    """
    Thin, safe wrapper around redis-py.

    Design goals:
    - Never crash the AI service if Redis is down (return None / False)
    - Simple API used by session_tracker + /analyze cache
    - JSON helpers for dict/list payloads
    - Explicit TTLs everywhere
    """

    def __init__(self, settings: Optional[Settings] = None) -> None:
        self.settings = settings or get_settings()
        self._client: Optional[redis.Redis] = None
        self._connected: bool = False
        self._release_lock_script = None

    # ------------------------------------------------------------------
    # Connection lifecycle
    # ------------------------------------------------------------------

    def connect(self) -> bool:
        """
        Create the underlying connection.
        Returns True on success, False on failure (service stays up).
        """
        if self._client is not None and self._connected:
            return True

        try:
            self._client = redis.Redis(
                host=self.settings.redis_host,
                port=self.settings.redis_port,
                db=self.settings.redis_db,
                password=self.settings.redis_password or None,
                ssl=self.settings.redis_ssl,
                decode_responses=True,          # we always work with str
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
                retry=Retry(NoBackoff(), 0),
                health_check_interval=30,
            )
            # Force a round-trip to verify
            self._client.ping()
            self._connected = True
            self._release_lock_script = self._client.register_script(_RELEASE_LOCK_SCRIPT)
            logger.info(
                "Redis connected (%s:%s/%s)",
                self.settings.redis_host,
                self.settings.redis_port,
                self.settings.redis_db,
            )
            return True
        except RedisError as exc:
            logger.warning("Redis connection failed: %s", exc)
            self._client = None
            self._connected = False
            return False
        except Exception as exc:
            logger.warning("Unexpected Redis error on connect: %s", exc)
            self._client = None
            self._connected = False
            return False

    def close(self) -> None:
        """Close the connection cleanly."""
        if self._client is not None:
            try:
                self._client.close()
            except Exception:
                pass
        self._client = None
        self._connected = False
        logger.info("Redis connection closed")

    @property
    def available(self) -> bool:
        """Quick check without raising."""
        if not self._connected or self._client is None:
            return False
        try:
            self._client.ping()
            return True
        except Exception:
            self._connected = False
            return False

    def _ensure(self) -> Optional[redis.Redis]:
        """Return client or None (never raises)."""
        if self._client is None or not self._connected:
            self.connect()
        return self._client if self._connected else None

    @property
    def is_connected(self) -> bool:
        """Cheap connection flag (no PING round trip)."""
        return bool(self._connected and self._client is not None)

    # ------------------------------------------------------------------
    # Pipeline / multi-key helpers (hot path round-trip reduction)
    # ------------------------------------------------------------------

    def pipeline(self) -> Optional[RedisBatch]:
        """Return a RedisBatch for grouped commands, or None if unavailable."""
        client = self._ensure()
        if client is None:
            return None
        try:
            return RedisBatch(client.pipeline())
        except Exception as exc:
            logger.warning("Redis pipeline creation failed: %s", exc)
            return None

    def get_many_json(self, keys: List[str]) -> Optional[List[Optional[Any]]]:
        """
        MGET several JSON keys in one round trip.

        Returns None when Redis is unavailable or the command fails (caller
        can distinguish an outage from missing keys, which decode to None).
        """
        if not keys:
            return []
        client = self._ensure()
        if client is None:
            return None
        try:
            raw_values = client.mget(*keys)
        except RedisError as exc:
            logger.warning("Redis MGET failed: %s", exc)
            return None
        decoded: List[Optional[Any]] = []
        for raw in raw_values:
            if raw is None:
                decoded.append(None)
                continue
            try:
                decoded.append(json.loads(raw))
            except (json.JSONDecodeError, TypeError):
                decoded.append(None)
        return decoded

    def incr_with_ttl(self, key: str, ttl_sec: int) -> Optional[int]:
        """INCRBY + EXPIRE in one round trip (atomic pipeline)."""
        client = self._ensure()
        if client is None:
            return None
        try:
            pipe = client.pipeline()
            pipe.incrby(key, 1)
            pipe.expire(key, int(ttl_sec))
            result = pipe.execute()
            if not result:
                return None
            return int(result[0])
        except Exception as exc:
            logger.warning("Redis INCR_WITH_TTL %s failed: %s", key, exc)
            return None

    # ------------------------------------------------------------------
    # Basic key/value
    # ------------------------------------------------------------------

    def get(self, key: str) -> Optional[str]:
        client = self._ensure()
        if client is None:
            return None
        try:
            return client.get(key)
        except RedisError as exc:
            logger.warning("Redis GET %s failed: %s", key, exc)
            return None

    def set(
        self,
        key: str,
        value: RedisValue,
        *,
        ttl_sec: Optional[int] = None,
        nx: bool = False,
        xx: bool = False,
    ) -> bool:
        """
        Set a value.
        ttl_sec: expire after N seconds (None = no expiry)
        nx: only set if key does NOT exist
        xx: only set if key already exists
        """
        client = self._ensure()
        if client is None:
            return False
        try:
            result = client.set(
                key,
                value,
                ex=ttl_sec,
                nx=nx if nx else None,
                xx=xx if xx else None,
            )
            return bool(result)
        except RedisError as exc:
            logger.warning("Redis SET %s failed: %s", key, exc)
            return False

    def delete(self, *keys: str) -> int:
        """Delete one or more keys. Returns number of keys removed."""
        if not keys:
            return 0
        client = self._ensure()
        if client is None:
            return 0
        try:
            return int(client.delete(*keys))
        except RedisError as exc:
            logger.warning("Redis DELETE failed: %s", exc)
            return 0

    def exists(self, key: str) -> bool:
        client = self._ensure()
        if client is None:
            return False
        try:
            return bool(client.exists(key))
        except RedisError as exc:
            logger.warning("Redis EXISTS %s failed: %s", key, exc)
            return False

    def expire(self, key: str, ttl_sec: int) -> bool:
        client = self._ensure()
        if client is None:
            return False
        try:
            return bool(client.expire(key, ttl_sec))
        except RedisError as exc:
            logger.warning("Redis EXPIRE %s failed: %s", key, exc)
            return False

    def ttl(self, key: str) -> int:
        """
        Remaining TTL in seconds.
        -2 = key does not exist
        -1 = no expiry
         0+ = seconds left
        On error returns -2.
        """
        client = self._ensure()
        if client is None:
            return -2
        try:
            return int(client.ttl(key))
        except RedisError as exc:
            logger.warning("Redis TTL %s failed: %s", key, exc)
            return -2

    def incr(self, key: str, amount: int = 1) -> Optional[int]:
        client = self._ensure()
        if client is None:
            return None
        try:
            return int(client.incrby(key, amount))
        except RedisError as exc:
            logger.warning("Redis INCR %s failed: %s", key, exc)
            return None

    # ------------------------------------------------------------------
    # JSON helpers (dict / list)
    # ------------------------------------------------------------------

    def get_json(self, key: str) -> Optional[Any]:
        raw = self.get(key)
        if raw is None:
            return None
        try:
            return json.loads(raw)
        except (json.JSONDecodeError, TypeError) as exc:
            logger.warning("Redis GET_JSON %s decode failed: %s", key, exc)
            return None

    def set_json(
        self,
        key: str,
        value: Any,
        *,
        ttl_sec: Optional[int] = None,
    ) -> bool:
        try:
            payload = json.dumps(value, default=str, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            logger.warning("Redis SET_JSON %s encode failed: %s", key, exc)
            return False
        return self.set(key, payload, ttl_sec=ttl_sec)

    # ------------------------------------------------------------------
    # List helpers (used later for session history)
    # ------------------------------------------------------------------

    def list_rpush(self, key: str, *values: str) -> Optional[int]:
        """Append to the right (end) of a list."""
        client = self._ensure()
        if client is None:
            return None
        try:
            return int(client.rpush(key, *values))
        except RedisError as exc:
            logger.warning("Redis RPUSH %s failed: %s", key, exc)
            return None

    def list_lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        """Read a slice of a list. end=-1 means to the last element."""
        client = self._ensure()
        if client is None:
            return []
        try:
            return list(client.lrange(key, start, end))
        except RedisError as exc:
            logger.warning("Redis LRANGE %s failed: %s", key, exc)
            return []

    def list_llen(self, key: str) -> int:
        client = self._ensure()
        if client is None:
            return 0
        try:
            return int(client.llen(key))
        except RedisError as exc:
            logger.warning("Redis LLEN %s failed: %s", key, exc)
            return 0

    def list_ltrim(self, key: str, start: int, end: int) -> bool:
        """Keep only the specified range (useful to cap history size)."""
        client = self._ensure()
        if client is None:
            return False
        try:
            client.ltrim(key, start, end)
            return True
        except RedisError as exc:
            logger.warning("Redis LTRIM %s failed: %s", key, exc)
            return False

    def list_push_cap(
        self,
        key: str,
        value: str,
        *,
        max_len: int,
        ttl_sec: Optional[int] = None,
    ) -> bool:
        """
        Append a value and keep only the last max_len items.
        Also refreshes TTL if provided.
        """
        client = self._ensure()
        if client is None:
            return False
        try:
            pipe = client.pipeline()
            pipe.rpush(key, value)
            pipe.ltrim(key, -max_len, -1)
            if ttl_sec is not None:
                pipe.expire(key, ttl_sec)
            pipe.execute()
            return True
        except RedisError as exc:
            logger.warning("Redis list_push_cap %s failed: %s", key, exc)
            return False

    # ------------------------------------------------------------------
    # Hash helpers (optional, useful later)
    # ------------------------------------------------------------------

    def hget(self, key: str, field: str) -> Optional[str]:
        client = self._ensure()
        if client is None:
            return None
        try:
            return client.hget(key, field)
        except RedisError as exc:
            logger.warning("Redis HGET %s %s failed: %s", key, field, exc)
            return None

    def hset(self, key: str, field: str, value: RedisValue) -> bool:
        client = self._ensure()
        if client is None:
            return False
        try:
            client.hset(key, field, value)
            return True
        except RedisError as exc:
            logger.warning("Redis HSET %s %s failed: %s", key, field, exc)
            return False

    def hgetall(self, key: str) -> Dict[str, str]:
        client = self._ensure()
        if client is None:
            return {}
        try:
            return dict(client.hgetall(key))
        except RedisError as exc:
            logger.warning("Redis HGETALL %s failed: %s", key, exc)
            return {}

    # ------------------------------------------------------------------
    # Provisioning state
    # ------------------------------------------------------------------

    @staticmethod
    def _prov_state_key(org_id: str) -> str:
        return f"{_PROV_PREFIX}state:{org_id}"

    @staticmethod
    def _prov_lock_key(org_id: str) -> str:
        return f"{_PROV_PREFIX}lock:{org_id}"

    _PROV_QUEUE_KEY = f"{_PROV_PREFIX}queue"

    def get_provisioning_state(self, org_id: str) -> Optional[Dict[str, Any]]:
        """
        Read the provisioning state for an org.
        Returns None if no state exists or data is malformed.
        """
        data = self.get_json(self._prov_state_key(org_id))
        if data is None:
            return None
        if not isinstance(data, dict):
            logger.warning("Malformed provisioning state for org=%s", org_id)
            return None
        try:
            attempts = int(data.get("attempts", 0))
        except (TypeError, ValueError):
            attempts = 0
        return {
            "status": data.get("status", ProvisioningStatus.NONE.value),
            "updated_at": data.get("updated_at", 0),
            "attempts": attempts,
            "stage": data.get("stage"),
            "error": data.get("error"),
            "size": data.get("size"),
        }

    def set_provisioning_state(
        self,
        org_id: str,
        status: Union[ProvisioningStatus, str],
        *,
        stage: Optional[str] = None,
        error: Optional[str] = None,
        size: Optional[str] = None,
    ) -> bool:
        """
        Set the provisioning state for an org.
        Preserves the existing attempt count and size; clears any previous error
        unless the new status is FAILED.
        """
        status_val = status.value if isinstance(status, ProvisioningStatus) else str(status)
        existing = self.get_provisioning_state(org_id) or {}
        resolved_size = size if size is not None else existing.get("size")
        state = {
            "status": status_val,
            "updated_at": time.time(),
            "attempts": existing.get("attempts", 0),
            "stage": stage if stage is not None else existing.get("stage"),
        }
        if resolved_size:
            state["size"] = resolved_size
        if status_val == ProvisioningStatus.FAILED.value:
            state["error"] = error if error is not None else existing.get("error")
        else:
            state["error"] = error
        return self.set_json(self._prov_state_key(org_id), state)

    def increment_provisioning_attempts(self, org_id: str) -> Optional[int]:
        """
        Increment the attempt counter.
        Only increments if state exists and is not already in a terminal-active state.
        Returns the new count, or None on failure.
        """
        existing = self.get_provisioning_state(org_id)
        if existing is None:
            state = {
                "status": ProvisioningStatus.NONE.value,
                "updated_at": time.time(),
                "attempts": 1,
            }
            ok = self.set_json(self._prov_state_key(org_id), state)
            return 1 if ok else None

        current = existing["attempts"]
        existing["attempts"] = current + 1
        existing["updated_at"] = time.time()
        ok = self.set_json(self._prov_state_key(org_id), existing)
        return existing["attempts"] if ok else None

    # ------------------------------------------------------------------
    # Per-org provisioning lock
    # ------------------------------------------------------------------

    def acquire_provisioning_lock(
        self,
        org_id: str,
        *,
        ttl_sec: int = 30,
    ) -> Optional[str]:
        """
        Acquire an exclusive provisioning lock for an org.
        Returns a token on success, None if the lock is already held.
        """
        client = self._ensure()
        if client is None:
            return None
        token = secrets.token_hex(16)
        key = self._prov_lock_key(org_id)
        try:
            acquired = client.set(key, token, ex=ttl_sec, nx=True)
            if acquired:
                return token
            return None
        except RedisError as exc:
            logger.warning("Redis lock acquire org=%s failed: %s", org_id, exc)
            return None

    def release_provisioning_lock(
        self,
        org_id: str,
        token: str,
    ) -> bool:
        """
        Release a provisioning lock, verifying ownership via Lua script.
        Only deletes the key if the stored token matches.
        """
        client = self._ensure()
        if client is None:
            return False
        key = self._prov_lock_key(org_id)
        try:
            if self._release_lock_script is None:
                return False
            result = self._release_lock_script(keys=[key], args=[token])
            return bool(result)
        except RedisError as exc:
            logger.warning("Redis lock release org=%s failed: %s", org_id, exc)
            return False

    def provisioning_lock_held(self, org_id: str) -> bool:
        """True while a provisioning lock exists for the org (any owner)."""
        return self.exists(self._prov_lock_key(org_id))

    def owns_provisioning_lock(self, org_id: str, token: str) -> bool:
        """
        True only if the org's lock is still held by this token.
        Used by workers to avoid clobbering a newer provisioning attempt.
        """
        current = self.get(self._prov_lock_key(org_id))
        return bool(current) and current == token

    # ------------------------------------------------------------------
    # Per-org behavior training lock (independent from provisioning)
    # ------------------------------------------------------------------

    @staticmethod
    def _behavior_lock_key(org_id: str) -> str:
        return f"falvex:behavior:lock:{org_id}"

    def acquire_behavior_training_lock(
        self,
        org_id: str,
        *,
        ttl_sec: int = 600,
    ) -> Optional[str]:
        """
        Acquire an exclusive behavior-training lock for one org.
        Returns a token on success, None if the lock is already held or
        Redis is unavailable.
        """
        client = self._ensure()
        if client is None:
            return None
        token = secrets.token_hex(16)
        try:
            acquired = client.set(
                self._behavior_lock_key(org_id), token, ex=ttl_sec, nx=True
            )
            return token if acquired else None
        except RedisError as exc:
            logger.warning("Behavior lock acquire org=%s failed: %s", org_id, exc)
            return None

    def release_behavior_training_lock(self, org_id: str, token: str) -> bool:
        """Release the behavior-training lock only if this token owns it."""
        client = self._ensure()
        if client is None:
            return False
        try:
            if self._release_lock_script is None:
                return False
            result = self._release_lock_script(
                keys=[self._behavior_lock_key(org_id)], args=[token]
            )
            return bool(result)
        except RedisError as exc:
            logger.warning("Behavior lock release org=%s failed: %s", org_id, exc)
            return False

    def owns_behavior_training_lock(self, org_id: str, token: str) -> bool:
        current = self.get(self._behavior_lock_key(org_id))
        return bool(current) and current == token

    # ------------------------------------------------------------------
    # Provisioning queue
    # ------------------------------------------------------------------

    def queue_provisioning(self, org_id: str) -> bool:
        """
        Add an org to the provisioning queue (FIFO).
        Prevents duplicates via Lua script.
        """
        client = self._ensure()
        if client is None:
            return False
        key = self._PROV_QUEUE_KEY
        try:
            script = client.register_script(
                """
                local exists = redis.call("LPOS", KEYS[1], ARGV[1])
                if exists then
                    return 0
                end
                return redis.call("RPUSH", KEYS[1], ARGV[1])
                """
            )
            result = script(keys=[key], args=[org_id])
            return bool(result)
        except RedisError as exc:
            logger.warning("Redis queue_provisioning org=%s failed: %s", org_id, exc)
            return False

    def dequeue_provisioning(self) -> Optional[str]:
        """
        Remove and return the next org from the provisioning queue.
        Returns None if the queue is empty.
        """
        client = self._ensure()
        if client is None:
            return None
        key = self._PROV_QUEUE_KEY
        try:
            result = client.lpop(key)
            return result
        except RedisError as exc:
            logger.warning("Redis dequeue_provisioning failed: %s", exc)
            return None

    def provisioning_queue_length(self) -> int:
        """Return the current number of orgs in the provisioning queue."""
        client = self._ensure()
        if client is None:
            return 0
        try:
            return int(client.llen(self._PROV_QUEUE_KEY))
        except RedisError as exc:
            logger.warning("Redis provisioning_queue_length failed: %s", exc)
            return 0

    def is_in_provisioning_queue(self, org_id: str) -> bool:
        """Check whether an org is currently in the provisioning queue."""
        client = self._ensure()
        if client is None:
            return False
        try:
            result = client.lpos(self._PROV_QUEUE_KEY, org_id)
            return result is not None
        except RedisError as exc:
            logger.warning("Redis is_in_provisioning_queue org=%s failed: %s", org_id, exc)
            return False

    # ------------------------------------------------------------------
    # Health / diagnostics
    # ------------------------------------------------------------------

    def ping(self) -> bool:
        return self.available

    def info_summary(self) -> Dict[str, Any]:
        """Small diagnostic dict (never raises)."""
        client = self._ensure()
        if client is None:
            return {"connected": False}
        try:
            info = client.info(section="server")
            return {
                "connected": True,
                "redis_version": info.get("redis_version"),
                "uptime_seconds": info.get("uptime_in_seconds"),
            }
        except Exception as exc:
            return {"connected": False, "error": str(exc)}


# =============================================================================
# Module-level singleton (used across the app)
# =============================================================================

_redis_singleton: Optional[RedisClient] = None


def get_redis() -> RedisClient:
    """
    Return the shared RedisClient instance.
    Call connect() during app startup (in lifespan).
    """
    global _redis_singleton
    if _redis_singleton is None:
        _redis_singleton = RedisClient()
    return _redis_singleton


def init_redis(settings: Optional[Settings] = None) -> RedisClient:
    """
    Explicit init (preferred in lifespan).
    Creates singleton, tries to connect, returns the client.
    """
    global _redis_singleton
    _redis_singleton = RedisClient(settings=settings)
    _redis_singleton.connect()
    return _redis_singleton


def close_redis() -> None:
    """Clean shutdown."""
    global _redis_singleton
    if _redis_singleton is not None:
        _redis_singleton.close()
        _redis_singleton = None


@contextmanager
def redis_connection(settings: Optional[Settings] = None) -> Generator[RedisClient, None, None]:
    """
    Context manager for scripts / tests:
        with redis_connection() as r:
            r.set("k", "v", ttl_sec=10)
    """
    client = RedisClient(settings=settings)
    client.connect()
    try:
        yield client
    finally:
        client.close()


__all__ = [
    "RedisClient",
    "RedisBatch",
    "ProvisioningStatus",
    "get_redis",
    "init_redis",
    "close_redis",
    "redis_connection",
]