# app/models/learning_queue.py
# ============================================================
# Zero Plus — AI Service
# Safe background online learning
#
# Moves online learning off the /analyze request path:
#   • Bounded FIFO queue (no unbounded memory growth)
#   • Controlled worker concurrency (daemon threads, lazy start)
#   • Counters: accepted / processed / learned / skipped / failed /
#     retried / delayed / dropped / rejected + queue/inflight gauges
#   • Worker exceptions are caught, logged, retried with a bound, and
#     never silently stop learning
#   • Graceful shutdown drains queued samples (bounded wait)
#   • Duplicate processing prevented per organization (in-flight set)
#   • Eligibility gate: only clean, allowed, non-simulation traffic may
#     ever become training data
# ============================================================

from __future__ import annotations

import logging
import math
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Dict, Mapping, Optional, Tuple

from app.training.behavior_training import is_simulation_request

logger = logging.getLogger("zero-plus-ai.learning")

# Hard cap on feature vector width accepted for learning (safety bound).
MAX_LEARNING_FEATURES = 512
# Minimum number of numeric features required to be a useful sample.
MIN_LEARNING_FEATURES = 2


# =============================================================================
# Feature validation
# =============================================================================

def validate_learning_features(
    features: Mapping[str, Any],
) -> Optional[Dict[str, float]]:
    """
    Return a JSON-safe copy of the feature vector, or None when invalid.

    Invalid means: not a mapping, empty/too small, too wide, non-string keys,
    or any non-finite / non-numeric value. Invalid samples must never be
    learned.
    """
    if not isinstance(features, Mapping):
        return None
    if len(features) < MIN_LEARNING_FEATURES or len(features) > MAX_LEARNING_FEATURES:
        return None

    clean: Dict[str, float] = {}
    try:
        for name, value in features.items():
            if not isinstance(name, str) or not name or name.startswith("_"):
                return None
            if isinstance(value, bool):
                return None
            number = float(value)
            if not math.isfinite(number):
                return None
            clean[name] = number
    except (TypeError, ValueError):
        return None
    return clean


# =============================================================================
# Eligibility (never learn suspicious / invalid / simulation traffic)
# =============================================================================

def _recommendation_value(recommendation: Any) -> str:
    return str(getattr(recommendation, "value", recommendation) or "").lower()


def evaluate_learning_eligibility(
    request: Any,
    features: Mapping[str, Any],
    *,
    anomaly_score: float,
    surge_detected: bool,
    recommendation: Any,
    settings: Any = None,
) -> Tuple[bool, Optional[str]]:
    """
    Decide whether one analyzed request may be used as normal traffic for
    online learning.

    Returns (eligible, reason_if_not). Mirrors the existing request-level
    trust filters used for behavior training, plus the decision pipeline's
    final recommendation (only ALLOW samples are learned).
    """
    if request is None:
        return False, "no_request"

    # Synthetic / simulation traffic never becomes training data
    try:
        if is_simulation_request(request):
            return False, "simulation_traffic"
    except Exception:
        return False, "simulation_check_failed"

    if validate_learning_features(features) is None:
        return False, "invalid_features"

    # Request-level trust filters (same semantics as behavior eligibility)
    js_challenge = getattr(request, "js_challenge", None)
    if js_challenge is not None:
        outcome = getattr(js_challenge, "outcome", None)
        outcome_val = str(getattr(outcome, "value", outcome) or "").lower()
        if outcome_val == "failed":
            return False, "js_challenge_failed"
        if getattr(js_challenge, "hard_failure", False):
            return False, "js_hard_failure"
        suspicion = getattr(js_challenge, "suspicion_score", 0.0) or 0.0
        try:
            if float(suspicion) > 0.75:
                return False, "js_high_suspicion"
        except (TypeError, ValueError):
            pass

    rate_limit = getattr(request, "rate_limit", None)
    if rate_limit is not None and getattr(rate_limit, "limited", False):
        try:
            current = float(getattr(rate_limit, "current_count", 0) or 0)
            limit = float(getattr(rate_limit, "limit", 100) or 100)
            if current > limit * 2:
                return False, "rate_limit_exceeded"
        except (TypeError, ValueError):
            pass

    ip_rep = getattr(request, "ip_reputation", None)
    if ip_rep is not None:
        if getattr(ip_rep, "is_known_attacker", False):
            return False, "known_attacker_ip"
        if getattr(ip_rep, "is_tor_exit", False):
            return False, "tor_exit"
        try:
            if float(getattr(ip_rep, "score", 0.0) or 0.0) > 80.0:
                return False, "high_ip_risk"
        except (TypeError, ValueError):
            pass

    clearance = getattr(request, "clearance", None)
    if clearance is not None:
        if getattr(clearance, "revoked", False):
            return False, "clearance_revoked"
        if getattr(clearance, "expired", False):
            return False, "clearance_expired"

    if surge_detected:
        return False, "surge_detected"

    # Only the cleanest decision outcome may become normal baseline data.
    rec = _recommendation_value(recommendation)
    if rec != "allow":
        return False, f"decision_{rec or 'unknown'}"

    max_anomaly = float(getattr(settings, "learning_max_anomaly_score", 0.70) or 0.70)
    try:
        if float(anomaly_score) > max_anomaly:
            return False, "high_anomaly_score"
    except (TypeError, ValueError):
        return False, "invalid_anomaly_score"

    return True, None


# =============================================================================
# Queue
# =============================================================================

@dataclass
class _LearningJob:
    org_id: str
    features: Dict[str, float]
    anomaly_score: Optional[float] = None
    attempts: int = 0
    enqueued_at: float = 0.0


class LearningQueue:
    """
    Bounded background learning queue with controlled workers.

    `apply_fn(org_id, features, anomaly_score)` returns True when the sample
    was learned (or False when intentionally skipped). Exceptions are treated
    as transient failures: the job is retried up to `max_attempts`, then
    abandoned (counted) while the worker keeps running.
    """

    def __init__(
        self,
        apply_fn: Callable[..., bool],
        *,
        max_size: int = 10_000,
        workers: int = 1,
        max_attempts: int = 3,
        shutdown_timeout_sec: float = 10.0,
    ) -> None:
        self._apply = apply_fn
        self.max_size = max(1, int(max_size))
        self.workers = max(1, int(workers))
        self.max_attempts = max(1, int(max_attempts))
        self.shutdown_timeout_sec = max(0.1, float(shutdown_timeout_sec))

        self._cond = threading.Condition(threading.RLock())
        self._queue: deque[_LearningJob] = deque()
        self._inflight_orgs: Dict[str, int] = {}
        self._threads = []
        self._started = False
        self._stopping = False
        self._active_workers = 0

        self._stats: Dict[str, Any] = {
            "accepted": 0,
            "processed": 0,
            "learned": 0,
            "skipped": 0,
            "failed": 0,
            "retried": 0,
            "delayed": 0,
            "dropped": 0,
            "rejected": 0,
            "last_error": None,
            "last_process_ms": 0.0,
        }

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    @property
    def started(self) -> bool:
        with self._cond:
            return self._started

    @property
    def queue_size(self) -> int:
        with self._cond:
            return len(self._queue)

    def submit(
        self,
        org_id: str,
        features: Mapping[str, Any],
        *,
        anomaly_score: Optional[float] = None,
    ) -> bool:
        """
        Enqueue one learning sample. Never blocks on workers or disk.

        Returns True when accepted. Invalid samples are rejected and counted;
        samples arriving while the queue is full are dropped and counted
        (they remain non-learned rather than growing memory without bound).
        """
        clean = validate_learning_features(features)
        if clean is None:
            with self._cond:
                self._stats["rejected"] += 1
            return False

        oid = str(org_id or "unknown").strip() or "unknown"
        score: Optional[float] = None
        if anomaly_score is not None:
            try:
                score = float(anomaly_score)
                if not math.isfinite(score):
                    score = None
            except (TypeError, ValueError):
                score = None

        with self._cond:
            if self._stopping:
                self._stats["dropped"] += 1
                return False
            if not self._started:
                self._start_workers_locked()
            if len(self._queue) >= self.max_size:
                self._stats["dropped"] += 1
                return False

            backlog = bool(self._queue) or self._active_workers >= self.workers
            self._queue.append(
                _LearningJob(
                    org_id=oid,
                    features=clean,
                    anomaly_score=score,
                    enqueued_at=time.time(),
                )
            )
            self._stats["accepted"] += 1
            if backlog:
                self._stats["delayed"] += 1
            self._cond.notify()
            return True

    def stop(self, *, flush: bool = True, timeout: Optional[float] = None) -> None:
        """
        Stop workers. flush=True drains queued jobs first (bounded wait).
        flush=False discards queued jobs (counted as dropped).
        """
        wait_sec = self.shutdown_timeout_sec if timeout is None else max(0.0, float(timeout))
        with self._cond:
            self._stopping = True
            if not flush and self._queue:
                self._stats["dropped"] += len(self._queue)
                self._queue.clear()
            threads = list(self._threads)
            self._cond.notify_all()

        deadline = time.monotonic() + wait_sec
        for t in threads:
            remaining = max(0.0, deadline - time.monotonic())
            try:
                t.join(timeout=remaining)
            except Exception:
                pass

        with self._cond:
            if self._queue:
                # Timed out with work remaining — count it rather than hide it.
                self._stats["dropped"] += len(self._queue)
                self._queue.clear()

    def stats(self) -> Dict[str, Any]:
        with self._cond:
            data = dict(self._stats)
            data.update({
                "queue_size": len(self._queue),
                "inflight": sum(self._inflight_orgs.values()),
                "active_workers": self._active_workers,
                "workers": self.workers,
                "max_size": self.max_size,
                "max_attempts": self.max_attempts,
                "started": self._started,
                "stopping": self._stopping,
            })
            return data

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    def _start_workers_locked(self) -> None:
        if self._started:
            return
        self._started = True
        for idx in range(self.workers):
            t = threading.Thread(
                target=self._worker_loop,
                args=(idx,),
                name=f"zp-learner-{idx}",
                daemon=True,
            )
            self._threads.append(t)
            t.start()

    def _pop_ready_locked(self) -> Optional[_LearningJob]:
        """Pop the oldest job whose org is not currently being learned."""
        if not self._queue:
            return None
        for idx, job in enumerate(self._queue):
            if self._inflight_orgs.get(job.org_id, 0) <= 0:
                del self._queue[idx]
                self._inflight_orgs[job.org_id] = 1
                return job
        return None

    def _worker_loop(self, idx: int) -> None:
        while True:
            job: Optional[_LearningJob] = None
            try:
                with self._cond:
                    while True:
                        if self._stopping and not self._queue:
                            return
                        job = self._pop_ready_locked()
                        if job is not None:
                            self._active_workers += 1
                            break
                        if self._queue:
                            # All queued jobs belong to orgs currently being
                            # learned by another worker — wait briefly.
                            self._cond.wait(0.005)
                            continue
                        if self._stopping:
                            return
                        self._cond.wait(0.5)

                self._process(job)
            except Exception as exc:  # pragma: no cover - defensive
                logger.exception("learning worker %s loop error: %s", idx, exc)
                if job is not None:
                    with self._cond:
                        cnt = self._inflight_orgs.get(job.org_id, 0) - 1
                        if cnt <= 0:
                            self._inflight_orgs.pop(job.org_id, None)
                        else:
                            self._inflight_orgs[job.org_id] = cnt
                time.sleep(0.05)
            finally:
                if job is not None:
                    with self._cond:
                        self._active_workers = max(0, self._active_workers - 1)
                        self._cond.notify_all()

    def _process(self, job: _LearningJob) -> None:
        t0 = time.perf_counter()
        status = "skipped"
        try:
            learned = bool(
                self._apply(job.org_id, job.features, job.anomaly_score)
            )
            status = "learned" if learned else "skipped"
        except Exception as exc:
            logger.exception(
                "learning job failed org=%s attempt=%s: %s",
                job.org_id, job.attempts + 1, exc,
            )
            status = "failed"
            with self._cond:
                self._stats["failed"] += 1
                self._stats["last_error"] = str(exc)
                job.attempts += 1
                if job.attempts < self.max_attempts and not self._stopping:
                    if len(self._queue) < self.max_size:
                        job.enqueued_at = time.time()
                        self._queue.append(job)
                        self._stats["retried"] += 1
                    else:
                        self._stats["dropped"] += 1
                else:
                    self._stats["dropped"] += 1
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        with self._cond:
            self._stats["processed"] += 1
            self._stats["last_process_ms"] = round(elapsed_ms, 3)
            if status == "learned":
                self._stats["learned"] += 1
            elif status == "skipped":
                self._stats["skipped"] += 1
            cnt = self._inflight_orgs.get(job.org_id, 0) - 1
            if cnt <= 0:
                self._inflight_orgs.pop(job.org_id, None)
            else:
                self._inflight_orgs[job.org_id] = cnt
            self._cond.notify_all()


__all__ = [
    "LearningQueue",
    "MAX_LEARNING_FEATURES",
    "MIN_LEARNING_FEATURES",
    "validate_learning_features",
    "evaluate_learning_eligibility",
]
