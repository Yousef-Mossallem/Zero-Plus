# app/training/retraining_scheduler.py
# ============================================================
# Zero Plus — AI Service
# Traffic-driven retraining scheduler
#
# Closes the loop that the admin API left open:
#
#   live traffic → traffic_collector buffer → eligibility check (this module)
#   → trigger_provisioning_async (real worker) → model artifact + version
#   → provisioning state → backend status synchronization
#
# Rules enforced here:
#   - Only organizations that already have a valid model are retrained; a
#     missing/broken model stays the responsibility of initial provisioning.
#   - An organization with a run in flight is never dispatched twice (the Redis
#     lock is the real guard, the state check avoids useless work).
#   - Retraining requires both enough new traffic samples and a cooldown since
#     the last completed training run.
#   - Nothing here ever raises: a scheduler failure must not take the API down.
# ============================================================

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger("zero-plus-ai.retraining")

_ACTIVE_STATUSES = ("requested", "training")


@dataclass(frozen=True)
class RetrainingDecision:
    org_id: str
    eligible: bool
    reason: str
    pending_samples: int = 0
    dispatched: bool = False


class RetrainingScheduler:
    """Background loop that dispatches traffic-driven retraining jobs."""

    def __init__(
        self,
        *,
        settings,
        store,
        redis,
        dispatcher: Optional[Callable[..., Any]] = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.settings = settings
        self.store = store
        self.redis = redis
        self._clock = clock
        self._dispatcher = dispatcher
        self._last_attempt: Dict[str, float] = {}
        self._task: Optional[asyncio.Task] = None
        self._stopped = asyncio.Event()

    # ------------------------------------------------------------------
    # Configuration helpers
    # ------------------------------------------------------------------

    @property
    def enabled(self) -> bool:
        return bool(getattr(self.settings, "retraining_enabled", False))

    @property
    def interval_sec(self) -> int:
        return int(getattr(self.settings, "retraining_check_interval_sec", 300) or 300)

    @property
    def min_new_samples(self) -> int:
        return int(getattr(self.settings, "retraining_min_new_samples", 200) or 200)

    @property
    def cooldown_sec(self) -> int:
        return int(getattr(self.settings, "retraining_cooldown_sec", 21_600) or 21_600)

    @property
    def max_orgs_per_cycle(self) -> int:
        return int(getattr(self.settings, "retraining_max_orgs_per_cycle", 25) or 25)

    def _dispatch(self, org_id: str, size: str):
        dispatcher = self._dispatcher
        if dispatcher is None:
            from app.training.initial_training import trigger_provisioning_async
            dispatcher = trigger_provisioning_async
        return dispatcher(
            org_id,
            size,
            settings=self.settings,
            force=True,
            traffic=True,
        )

    # ------------------------------------------------------------------
    # Eligibility
    # ------------------------------------------------------------------

    def _run_in_flight(self, org_id: str) -> bool:
        state = self.redis.get_provisioning_state(org_id) or {}
        if state.get("status") not in _ACTIVE_STATUSES:
            return False
        return bool(self.redis.provisioning_lock_held(org_id))

    def evaluate_org(self, org_id: str, now: Optional[float] = None) -> RetrainingDecision:
        """Decide whether one organization must be retrained right now."""
        from app.training.traffic_collector import pending_samples

        now = self._clock() if now is None else now

        try:
            valid, _reason = self.store.validate_model(org_id)
        except Exception as exc:
            logger.warning("Retraining check failed org=%s: %s", org_id, exc)
            return RetrainingDecision(org_id, False, "store_unavailable")

        if not valid:
            # Initial provisioning owns organizations without a usable model.
            return RetrainingDecision(org_id, False, "model_not_ready")

        if self._run_in_flight(org_id):
            return RetrainingDecision(org_id, False, "run_in_flight")

        pending = pending_samples(self.redis, org_id)
        if pending < self.min_new_samples:
            return RetrainingDecision(org_id, False, "insufficient_samples", pending)

        index = self.store.read_index(org_id)
        try:
            trained_at = float(index.get("trained_at", 0) or 0)
        except (TypeError, ValueError):
            trained_at = 0.0

        if trained_at and (now - trained_at) < self.cooldown_sec:
            return RetrainingDecision(org_id, False, "cooldown", pending)

        last_attempt = self._last_attempt.get(org_id)
        if last_attempt is not None and (now - last_attempt) < self.interval_sec * 2:
            return RetrainingDecision(org_id, False, "recent_attempt", pending)

        return RetrainingDecision(org_id, True, "eligible", pending)

    # ------------------------------------------------------------------
    # Cycle
    # ------------------------------------------------------------------

    def evaluate_once(self) -> List[RetrainingDecision]:
        """Evaluate every known organization once and dispatch eligible ones."""
        decisions: List[RetrainingDecision] = []

        if not self.enabled:
            return decisions

        try:
            if self.redis is None or not self.redis.available:
                logger.debug("Retraining cycle skipped: Redis unavailable")
                return decisions
            org_ids = self.store.list_orgs()
        except Exception as exc:
            logger.warning("Retraining cycle could not list organizations: %s", exc)
            return decisions

        now = self._clock()

        for org_id in org_ids[: self.max_orgs_per_cycle]:
            decision = self.evaluate_org(org_id, now)
            if not decision.eligible:
                decisions.append(decision)
                continue

            size = self._resolve_size(org_id)
            self._last_attempt[org_id] = now

            try:
                dispatch = self._dispatch(org_id, size)
            except Exception as exc:
                logger.exception("Retraining dispatch failed org=%s: %s", org_id, exc)
                decisions.append(
                    RetrainingDecision(org_id, True, "dispatch_error", decision.pending_samples)
                )
                continue

            started = bool(getattr(dispatch, "started", False))
            reason = str(getattr(dispatch, "reason", "unknown"))
            logger.info(
                "Retraining dispatch org=%s size=%s started=%s reason=%s samples=%s",
                org_id, size, started, reason, decision.pending_samples,
            )
            decisions.append(
                RetrainingDecision(
                    org_id,
                    True,
                    reason,
                    decision.pending_samples,
                    dispatched=started,
                )
            )

        return decisions

    def _resolve_size(self, org_id: str) -> str:
        """Use the size profile the organization was provisioned with."""
        try:
            size = str(self.store.read_index(org_id).get("size_profile") or "").strip().lower()
        except Exception:
            size = ""
        if size in {"small", "medium", "large"}:
            return size
        return str(getattr(self.settings, "default_org_size", "medium") or "medium")

    # ------------------------------------------------------------------
    # Background loop
    # ------------------------------------------------------------------

    async def run_forever(self) -> None:
        """Evaluate on a fixed interval until stop() is called."""
        logger.info(
            "Retraining scheduler started interval=%ss min_samples=%s cooldown=%ss",
            self.interval_sec, self.min_new_samples, self.cooldown_sec,
        )
        try:
            while not self._stopped.is_set():
                try:
                    await asyncio.to_thread(self.evaluate_once)
                except Exception as exc:
                    logger.exception("Retraining cycle error: %s", exc)

                try:
                    await asyncio.wait_for(self._stopped.wait(), timeout=self.interval_sec)
                except asyncio.TimeoutError:
                    continue
        finally:
            logger.info("Retraining scheduler stopped")

    def start(self) -> None:
        if self._task is not None or not self.enabled:
            return
        self._stopped.clear()
        self._task = asyncio.create_task(self.run_forever(), name="retraining-scheduler")

    async def stop(self) -> None:
        self._stopped.set()
        task = self._task
        self._task = None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.warning("Retraining scheduler stopped with an error: %s", exc)


__all__ = ["RetrainingScheduler", "RetrainingDecision"]
