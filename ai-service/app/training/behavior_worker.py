# app/training/behavior_worker.py
# ============================================================
# Zero Plus — AI Service
# Background behavior model training worker
#
# Production path for organization-specific behavior models:
#   /analyze (clean eligible observation) → behavior_collector (Redis list)
#   → BehaviorTrainingWorker → train_and_publish_organization_behavior_model
#   → validated artifact on disk + lifecycle state READY (rollout unchanged)
#
# Guarantees:
#   • Bounded in-process notification queue (deduped per org).
#   • Single background thread; one training run at a time (bounded CPU).
#   • Org-scoped Redis lock inside train_and_publish prevents duplicate work.
#   • Failures are recorded in lifecycle state (FAILED) and never kill the loop.
#   • Never raises into the request path; shutdown waits for in-flight work.
# ============================================================

from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Optional

from app.models.behavior_lifecycle import (
    BehaviorLifecycleManager,
    BehaviorTrainingStatus,
    MIN_REAL_SAMPLES_FOR_READY,
)
from app.training.behavior_collector import (
    consume_behavior_samples,
    pending_behavior_samples,
    read_behavior_sample_batch,
)

logger = logging.getLogger("zero-plus-ai.behavior_worker")


class BehaviorTrainingWorker:
    """Background worker that trains/publishes org behavior models."""

    def __init__(
        self,
        *,
        settings: Any,
        store: Any,
        redis: Any,
        registry: Any = None,
        clock=time.time,
    ) -> None:
        self.settings = settings
        self.store = store
        self.redis = redis
        self.registry = registry
        self._clock = clock

        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._pending: "OrderedDict[str, None]" = OrderedDict()
        self._last_attempt: Dict[str, float] = {}
        self._stats: Dict[str, Any] = {
            "cycles": 0,
            "orgs_checked": 0,
            "trained": 0,
            "failed": 0,
            "skipped": 0,
            "samples_consumed": 0,
            "last_error": None,
            "last_run_ms": None,
            "started_at": None,
            "last_cycle_at": None,
        }

    # ------------------------------------------------------------------
    # Configuration
    # ------------------------------------------------------------------

    @property
    def enabled(self) -> bool:
        return bool(getattr(self.settings, "behavior_learning_enabled", True))

    @property
    def interval_sec(self) -> float:
        try:
            return max(0.05, float(getattr(self.settings, "behavior_training_interval_sec", 30.0) or 30.0))
        except (TypeError, ValueError):
            return 30.0

    @property
    def cooldown_sec(self) -> float:
        try:
            return max(0.0, float(getattr(self.settings, "behavior_training_cooldown_sec", 3600) or 0.0))
        except (TypeError, ValueError):
            return 3600.0

    @property
    def min_samples(self) -> int:
        """
        Minimum number of qualified REAL observations required to train.

        The configured value may raise the bar but can never lower it below
        MIN_REAL_SAMPLES_FOR_READY, which is the same constant the lifecycle
        uses to gate activation. One threshold, two enforcement points.
        """
        try:
            configured = int(
                getattr(self.settings, "behavior_min_samples_for_training", MIN_REAL_SAMPLES_FOR_READY)
                or MIN_REAL_SAMPLES_FOR_READY
            )
        except (TypeError, ValueError):
            configured = MIN_REAL_SAMPLES_FOR_READY
        return max(MIN_REAL_SAMPLES_FOR_READY, configured)

    @property
    def max_orgs_per_cycle(self) -> int:
        try:
            return max(1, int(getattr(self.settings, "behavior_training_max_orgs_per_cycle", 25) or 25))
        except (TypeError, ValueError):
            return 25

    @property
    def max_samples(self) -> int:
        try:
            return max(1, int(getattr(self.settings, "behavior_training_max_samples", 5000) or 5000))
        except (TypeError, ValueError):
            return 5000

    @property
    def queue_limit(self) -> int:
        try:
            return max(1, int(getattr(self.settings, "behavior_training_queue_size", 512) or 512))
        except (TypeError, ValueError):
            return 512

    # ------------------------------------------------------------------
    # Notification (request path)
    # ------------------------------------------------------------------

    def notify(self, org_id: str) -> None:
        """Record that an org may have new behavior observations. O(1), safe."""
        oid = (org_id or "").strip()
        if not oid:
            return
        with self._lock:
            if oid in self._pending:
                return
            self._pending[oid] = None
            while len(self._pending) > self.queue_limit:
                self._pending.popitem(last=False)
        self._wake.set()

    def _drain_pending(self, limit: int) -> List[str]:
        with self._lock:
            out: List[str] = []
            while self._pending and len(out) < limit:
                oid, _ = self._pending.popitem(last=False)
                out.append(oid)
            return out

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def start(self) -> bool:
        if not self.enabled:
            logger.info("Behavior training worker disabled by configuration")
            return False
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return True
            self._stop.clear()
            self._stats["started_at"] = self._clock()
            self._thread = threading.Thread(
                target=self._loop,
                name="zp-behavior-trainer",
                daemon=True,
            )
            self._thread.start()
        logger.info(
            "Behavior training worker started interval=%ss min_samples=%s cooldown=%ss",
            self.interval_sec, self.min_samples, self.cooldown_sec,
        )
        return True

    def stop(self, flush: bool = True, timeout: Optional[float] = None) -> bool:
        self._stop.set()
        self._wake.set()
        with self._lock:
            thread = self._thread
        if thread is None:
            return True
        wait = timeout
        if wait is None:
            wait = float(getattr(self.settings, "behavior_training_shutdown_timeout_sec", 10.0) or 10.0)
        if thread is threading.current_thread():
            return True
        thread.join(timeout=max(0.05, wait))
        alive = thread.is_alive()
        if alive:
            logger.warning(
                "Behavior training worker did not stop within %.1fs (in-flight training continues)",
                wait,
            )
        else:
            with self._lock:
                self._thread = None
            logger.info("Behavior training worker stopped")
        return not alive

    @property
    def running(self) -> bool:
        with self._lock:
            return self._thread is not None and self._thread.is_alive()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.run_once()
            except Exception as exc:  # pragma: no cover - defensive
                logger.exception("Behavior training cycle crashed: %s", exc)
                self._stats["last_error"] = str(exc)
            self._wake.wait(timeout=self.interval_sec)
            self._wake.clear()

    # ------------------------------------------------------------------
    # One cycle
    # ------------------------------------------------------------------

    def _redis_available(self) -> bool:
        if self.redis is None:
            return False
        try:
            available = getattr(self.redis, "available", True)
            if callable(available):
                available = available()
            return bool(available)
        except Exception:
            return False

    def _candidate_orgs(self, explicit: Optional[Iterable[str]]) -> List[str]:
        limit = self.max_orgs_per_cycle
        if explicit is not None:
            seen: "OrderedDict[str, None]" = OrderedDict()
            for org_id in explicit:
                oid = (org_id or "").strip()
                if oid and oid not in seen:
                    seen[oid] = None
                if len(seen) >= limit:
                    break
            return list(seen)

        candidates: "OrderedDict[str, None]" = OrderedDict()
        for oid in self._drain_pending(limit):
            candidates[oid] = None

        if len(candidates) < limit and self.store is not None:
            try:
                for oid in self.store.list_orgs():
                    if len(candidates) >= limit:
                        break
                    if oid not in candidates:
                        candidates[oid] = None
            except Exception as exc:
                logger.warning("Behavior worker could not list orgs: %s", exc)
        return list(candidates)

    def _should_skip_for_cooldown(self, state: Any, now: float) -> bool:
        if self.cooldown_sec <= 0:
            return False
        last = state.last_trained_at
        if last is None and state.training_status == BehaviorTrainingStatus.FAILED:
            last = state.updated_at
        if last is None:
            return False
        try:
            return (now - float(last)) < self.cooldown_sec
        except (TypeError, ValueError):
            return False

    def run_once(self, org_ids: Optional[Iterable[str]] = None) -> List[Dict[str, Any]]:
        """
        Evaluate candidate organizations once.

        Returns a list of per-org outcome dicts (useful for tests/metrics).
        Never raises.
        """
        t0 = time.perf_counter()
        outcomes: List[Dict[str, Any]] = []
        self._stats["cycles"] += 1
        self._stats["last_cycle_at"] = self._clock()

        if not self.enabled:
            return outcomes
        if not self._redis_available():
            self._stats["skipped"] += 1
            return outcomes

        manager = BehaviorLifecycleManager(self.redis)
        now = self._clock()
        candidates = self._candidate_orgs(org_ids)
        trained_any = False

        for org_id in candidates:
            self._stats["orgs_checked"] += 1
            outcome: Dict[str, Any] = {"org_id": org_id, "action": "skipped", "reason": None}
            try:
                pending = pending_behavior_samples(self.redis, org_id)
                if pending < self.min_samples:
                    outcome["reason"] = f"insufficient_samples:{pending}"
                    self._stats["skipped"] += 1
                    outcomes.append(outcome)
                    continue

                state = manager.try_get_state(org_id)
                if state is None:
                    outcome["reason"] = "state_unavailable"
                    self._stats["skipped"] += 1
                    outcomes.append(outcome)
                    continue

                if self._should_skip_for_cooldown(state, now):
                    outcome["reason"] = "cooldown"
                    self._stats["skipped"] += 1
                    outcomes.append(outcome)
                    continue

                batch = read_behavior_sample_batch(
                    self.redis, org_id, limit=self.max_samples
                )
                vectors = batch.vectors
                if len(vectors) < self.min_samples:
                    outcome["reason"] = f"insufficient_valid_samples:{len(vectors)}"
                    self._stats["skipped"] += 1
                    outcomes.append(outcome)
                    continue

                self._last_attempt[org_id] = now
                from app.training.behavior_training import (
                    train_and_publish_organization_behavior_model,
                )

                result = train_and_publish_organization_behavior_model(
                    org_id,
                    vectors,
                    lifecycle_manager=manager,
                    redis_client=self.redis,
                    store=self.store,
                    min_samples=self.min_samples,
                    evaluate=True,
                )

                outcome["result"] = result.to_dict()
                if result.success:
                    # Trim exactly the entries that were read from the head of
                    # the list — never the validated/unique count, which would
                    # leave skipped entries in place and re-train on them.
                    consume_behavior_samples(self.redis, org_id, batch.raw_count)
                    self._stats["trained"] += 1
                    self._stats["samples_consumed"] += len(vectors)
                    outcome["action"] = "trained"
                    outcome["samples_used"] = len(vectors)
                    outcome["samples_read"] = batch.raw_count
                    outcome["samples_invalid"] = batch.invalid_count
                    outcome["samples_duplicate"] = batch.duplicate_count
                    trained_any = True
                    self._invalidate_registry(org_id)
                    logger.info(
                        "Behavior model published org=%s samples=%s version=%s",
                        org_id, result.n_samples, result.model_ready,
                    )
                else:
                    self._stats["failed"] += 1
                    self._stats["last_error"] = result.error
                    outcome["action"] = "failed"
                    outcome["reason"] = result.error
                    logger.warning(
                        "Behavior training failed org=%s error=%s", org_id, result.error,
                    )
            except Exception as exc:
                logger.exception("Behavior worker error org=%s: %s", org_id, exc)
                self._stats["failed"] += 1
                self._stats["last_error"] = str(exc)
                outcome["action"] = "error"
                outcome["reason"] = str(exc)
            outcomes.append(outcome)

        elapsed_ms = (time.perf_counter() - t0) * 1000
        self._stats["last_run_ms"] = round(elapsed_ms, 2)
        if trained_any:
            # Something changed on disk; wake the registry negative cache.
            pass
        return outcomes

    def _invalidate_registry(self, org_id: str) -> None:
        registry = self.registry
        if registry is None:
            try:
                from app.models.model_registry import peek_registry
                registry = peek_registry()
            except Exception:
                registry = None
        if registry is None:
            return
        try:
            invalidate = getattr(registry, "invalidate_behavior", None)
            if callable(invalidate):
                invalidate(org_id)
        except Exception as exc:
            logger.debug("Behavior registry invalidation failed org=%s: %s", org_id, exc)

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            pending = len(self._pending)
            running = self._thread is not None and self._thread.is_alive()
        data = dict(self._stats)
        data.update({
            "enabled": self.enabled,
            "running": running,
            "pending_orgs": pending,
            "interval_sec": self.interval_sec,
            "min_samples": self.min_samples,
            "cooldown_sec": self.cooldown_sec,
        })
        return data


# =============================================================================
# Process singleton (wired by app lifespan)
# =============================================================================

_worker: Optional[BehaviorTrainingWorker] = None
_worker_lock = threading.Lock()


def set_behavior_worker(worker: Optional[BehaviorTrainingWorker]) -> None:
    global _worker
    with _worker_lock:
        _worker = worker


def get_behavior_worker() -> Optional[BehaviorTrainingWorker]:
    with _worker_lock:
        return _worker


def notify_behavior_sample(org_id: str) -> None:
    """Non-blocking notification used by /analyze after a clean sample is buffered."""
    worker = get_behavior_worker()
    if worker is None:
        return
    try:
        worker.notify(org_id)
    except Exception:
        pass


__all__ = [
    "BehaviorTrainingWorker",
    "set_behavior_worker",
    "get_behavior_worker",
    "notify_behavior_sample",
]
