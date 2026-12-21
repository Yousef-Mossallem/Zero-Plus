# app/persistence/model_persister.py
# ============================================================
# Zero Plus — AI Service
# Background model persistence
#
# Responsibilities:
#   • Track dirty org bundles (marked after online learning)
#   • Deduplicated, bounded pending queue (one entry per org)
#   • Worker thread(s) persist snapshots off the request path
#   • Chunked HST serialization yields between trees so request latency
#     stays flat while a model is being saved
#   • Periodic checkpoint saves orgs that did not reach the save threshold
#   • Failure retries with exponential backoff, then drop (counted)
#   • Exposes counters for health/metrics
#
# The registry owns all locking; the persister only calls
# registry._persist_bundle(bundle, seq=..., yield_cb=...) which takes the
# per-org lock only for the final atomic write.
# ============================================================

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

logger = logging.getLogger("zero-plus-ai.persister")


@dataclass
class _PendingJob:
    org_id: str
    bundle: Any
    seq: int
    enqueued_at: float = field(default_factory=time.time)
    attempts: int = 0
    next_attempt_at: float = 0.0


class ModelPersister:
    """Dedicated background persistence worker for ModelRegistry."""

    def __init__(
        self,
        registry: Any,
        *,
        max_pending: int = 256,
        workers: int = 1,
        checkpoint_interval_sec: float = 30.0,
        max_retries: int = 3,
        retry_backoff_sec: float = 0.5,
        yield_sleep_sec: float = 0.0,
    ) -> None:
        self._registry = registry
        self.max_pending = max(1, int(max_pending))
        self.workers = max(1, int(workers))
        self.checkpoint_interval_sec = max(0.05, float(checkpoint_interval_sec))
        self.max_retries = max(0, int(max_retries))
        self.retry_backoff_sec = max(0.0, float(retry_backoff_sec))
        self.yield_sleep_sec = max(0.0, float(yield_sleep_sec))

        self._cond = threading.Condition(threading.RLock())
        self._pending: Dict[str, _PendingJob] = {}
        self._inflight: Dict[str, int] = {}
        self._followup: Dict[str, _PendingJob] = {}
        self._threads: List[threading.Thread] = []
        self._started = False
        self._stopping = False
        self._next_checkpoint = time.monotonic() + self.checkpoint_interval_sec

        self._stats: Dict[str, Any] = {
            "accepted": 0,
            "deduped": 0,
            "processed": 0,
            "saved": 0,
            "failed": 0,
            "delayed": 0,
            "dropped": 0,
            "skipped": 0,
            "superseded": 0,
            "checkpoints": 0,
            "last_save_ms": 0.0,
            "last_error": None,
        }

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    @property
    def started(self) -> bool:
        with self._cond:
            return self._started

    @property
    def pending_count(self) -> int:
        with self._cond:
            return len(self._pending)

    def mark_dirty(self, org_id: str, bundle: Any) -> None:
        """
        Register that an org has unsaved changes.

        No queue entry is added here — the periodic checkpoint will pick it
        up unless the save threshold enqueues it first. Starting the worker
        lazily keeps read-only registries thread-free.
        """
        with self._cond:
            if self._stopping:
                return
            if not self._started:
                self._start_workers_locked()
            self._cond.notify_all()

    def enqueue(self, org_id: str, bundle: Any, seq: Optional[int] = None) -> bool:
        """
        Enqueue an immediate save. Deduplicated per org; bounded queue.

        Returns False when the queue is full (counted as dropped) or the
        persister is stopping. Dropped jobs remain dirty in memory and are
        retried by the next checkpoint / shutdown flush.
        """
        with self._cond:
            if self._stopping:
                return False
            if not self._started:
                self._start_workers_locked()
            if seq is None:
                seq = int(getattr(bundle, "dirty_seq", 0) or 0)

            if org_id in self._inflight:
                # Already being saved; remember the newer seq for a follow-up.
                if seq > self._inflight[org_id]:
                    self._followup[org_id] = _PendingJob(
                        org_id=org_id, bundle=bundle, seq=int(seq),
                    )
                self._stats["deduped"] += 1
                self._cond.notify_all()
                return True

            existing = self._pending.get(org_id)
            if existing is not None:
                if seq > existing.seq:
                    existing.seq = seq
                    existing.bundle = bundle
                self._stats["deduped"] += 1
                self._cond.notify_all()
                return True

            if len(self._pending) >= self.max_pending:
                self._stats["dropped"] += 1
                return False

            self._pending[org_id] = _PendingJob(
                org_id=org_id, bundle=bundle, seq=int(seq),
            )
            self._stats["accepted"] += 1
            self._cond.notify_all()
            return True

    def stop(self, *, flush: bool = True, timeout: float = 10.0) -> None:
        with self._cond:
            self._stopping = True
            if flush:
                for job in self._pending.values():
                    job.next_attempt_at = 0.0
            threads = list(self._threads)
            self._cond.notify_all()

        deadline = time.monotonic() + max(0.0, timeout)
        for t in threads:
            remaining = max(0.0, deadline - time.monotonic())
            try:
                t.join(timeout=remaining)
            except Exception:
                pass

    def stats(self) -> Dict[str, Any]:
        with self._cond:
            data = dict(self._stats)
            data.update({
                "pending": len(self._pending),
                "inflight": len(self._inflight),
                "workers": self.workers,
                "started": self._started,
                "stopping": self._stopping,
                "max_pending": self.max_pending,
                "checkpoint_interval_sec": self.checkpoint_interval_sec,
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
                name=f"zp-model-persister-{idx}",
                daemon=True,
            )
            self._threads.append(t)
            t.start()

    def _make_yield_cb(self):
        sleep_sec = self.yield_sleep_sec

        def _yield() -> None:
            if sleep_sec > 0:
                time.sleep(sleep_sec)
            else:
                time.sleep(0)

        return _yield

    def _worker_loop(self, idx: int) -> None:
        while True:
            job: Optional[_PendingJob] = None
            do_checkpoint = False
            try:
                with self._cond:
                    while True:
                        if self._stopping and not self._pending:
                            return

                        now = time.monotonic()
                        if idx == 0 and now >= self._next_checkpoint and not self._stopping:
                            self._next_checkpoint = now + self.checkpoint_interval_sec
                            do_checkpoint = True
                            break

                        ready: Optional[_PendingJob] = None
                        next_due: Optional[float] = None
                        for entry in self._pending.values():
                            if entry.next_attempt_at <= now:
                                ready = entry
                                break
                            due = entry.next_attempt_at
                            if next_due is None or due < next_due:
                                next_due = due

                        if ready is not None:
                            job = self._pending.pop(ready.org_id)
                            self._inflight[ready.org_id] = ready.seq
                            break

                        timeout = 0.5
                        if next_due is not None:
                            timeout = min(timeout, max(0.01, next_due - now))
                        if idx == 0:
                            timeout = min(
                                timeout,
                                max(0.01, self._next_checkpoint - now),
                            )
                        self._cond.wait(timeout)

                if do_checkpoint:
                    self._run_checkpoint()
                    continue
                if job is not None:
                    self._process(job)
            except Exception as exc:  # pragma: no cover - defensive
                logger.exception("persister worker %s loop error: %s", idx, exc)
                time.sleep(0.1)

    def _run_checkpoint(self) -> None:
        collector = getattr(self._registry, "collect_dirty_bundles", None)
        bundles: List[Any] = []
        if callable(collector):
            try:
                bundles = list(collector())
            except Exception as exc:
                logger.warning("persister checkpoint collect failed: %s", exc)
                bundles = []

        for bundle in bundles:
            org_id = getattr(bundle, "org_id", None)
            if not org_id:
                continue
            self.enqueue(org_id, bundle, getattr(bundle, "dirty_seq", 0))

        with self._cond:
            self._stats["checkpoints"] += 1

    def _process(self, job: _PendingJob) -> None:
        t0 = time.perf_counter()
        status = "failed"
        persist = getattr(self._registry, "_persist_bundle", None)
        if callable(persist):
            try:
                status = str(
                    persist(
                        job.bundle,
                        seq=job.seq,
                        yield_cb=self._make_yield_cb(),
                    )
                )
            except Exception as exc:
                logger.exception("persister job failed org=%s: %s", job.org_id, exc)
                status = "failed"
                with self._cond:
                    self._stats["last_error"] = str(exc)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        with self._cond:
            self._inflight.pop(job.org_id, None)
            followup = self._followup.pop(job.org_id, None)
            if followup is not None and not self._stopping:
                if followup.seq > job.seq and len(self._pending) < self.max_pending:
                    self._pending[job.org_id] = followup
                    self._stats["accepted"] += 1
                elif followup.seq > job.seq:
                    self._stats["dropped"] += 1

            self._stats["processed"] += 1
            self._stats["last_save_ms"] = round(elapsed_ms, 2)

            if status == "saved":
                self._stats["saved"] += 1
            elif status == "superseded":
                self._stats["superseded"] += 1
            elif status in ("skipped", "stale", "gone"):
                self._stats["skipped"] += 1
            else:
                self._stats["failed"] += 1
                self._stats.setdefault("last_error", None)
                if self._stats["last_error"] is None:
                    self._stats["last_error"] = f"persist_status={status}"

                if not self._stopping and job.attempts < self.max_retries:
                    job.attempts += 1
                    backoff = self.retry_backoff_sec * (2 ** (job.attempts - 1))
                    job.next_attempt_at = time.monotonic() + backoff
                    existing = self._pending.get(job.org_id)
                    if existing is not None:
                        if job.seq > existing.seq:
                            existing.seq = job.seq
                        self._stats["delayed"] += 1
                    elif len(self._pending) < self.max_pending:
                        self._pending[job.org_id] = job
                        self._stats["delayed"] += 1
                    else:
                        self._stats["dropped"] += 1
            self._cond.notify_all()


__all__ = ["ModelPersister"]
