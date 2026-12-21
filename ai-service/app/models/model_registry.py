# app/models/model_registry.py
# ============================================================
# Zero Plus — AI Service
# Model Registry — per-org model manager (anomaly + surge)
# Create · load · score · learn · save · shutdown
#
# Step 66 Refactoring:
#   - Removed inline training from retrieval path
#   - Organization-aware bounded LRU cache
#   - Strict tenant isolation (org_id + kind cache keys)
#   - Never train inside the registry
#   - Missing models simply report not-ready; provisioning is owned by the
#     Admin API (app/api/admin.py), which is the only authenticated dispatcher
# ============================================================

from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Tuple

from app.config import Settings, get_settings
from app.models.anomaly_detector import AnomalyDetector, build_anomaly_detector
from app.models.behavior_detector import BehaviorDetector, build_behavior_detector  # Step 80
from app.models.base_model import FeatureDict, ModelKind, ModelState, ScoreResult, LearnResult
from app.models.learning_queue import LearningQueue
from app.models.traffic_surge_detector import TrafficSurgeDetector, build_traffic_surge_detector
from app.persistence.model_persister import ModelPersister
from app.persistence.model_store import ModelStore, get_model_store

logger = logging.getLogger("zero-plus-ai.registry")


# =============================================================================
# Per-org bundle
# =============================================================================

@dataclass
class OrgModels:
    """All online models owned by one organization."""

    org_id:         str
    anomaly:        AnomalyDetector
    surge:          TrafficSurgeDetector
    behavior:       Optional[BehaviorDetector]  # Step 80 - optional independent behavior model
    created_at:     float = field(default_factory=time.time)
    last_access_at: float = field(default_factory=time.time)
    last_save_at:   float = 0.0
    hits:           int   = 0
    from_disk:      bool  = False
    disk_version:   Optional[int] = None
    disk_trained_at: Optional[float] = None
    dirty_seq:      int   = 0
    saved_seq:      int   = 0
    approx_bytes:   int   = 0

    def touch(self) -> None:
        self.last_access_at = time.time()
        self.hits += 1

    def is_dirty(self) -> bool:
        return self.dirty_seq > self.saved_seq

    def cache_key(self) -> str:
        """Unique cache key for this org's models."""
        return self.org_id

    def info(self) -> Dict[str, Any]:
        return {
            "org_id":         self.org_id,
            "hits":           self.hits,
            "created_at":     self.created_at,
            "last_access_at": self.last_access_at,
            "last_save_at":   self.last_save_at,
            "from_disk":      self.from_disk,
            "dirty":          self.is_dirty(),
            "dirty_seq":      self.dirty_seq,
            "saved_seq":      self.saved_seq,
            "approx_bytes":   self.approx_bytes,
            "anomaly":        self.anomaly.info(),
            "surge":          self.surge.info(),
            "behavior":       self.behavior.info() if self.behavior else None,
        }


@dataclass
class OrgScoreBundle:
    """Combined scoring result for one request."""

    org_id:         str
    anomaly:        ScoreResult
    surge:          ScoreResult
    behavior:       Optional[Any] = None  # Step 80 - BehaviorScoreResult or None
    anomaly_learn:  Optional[LearnResult] = None
    surge_learn:    Optional[LearnResult] = None
    behavior_learn: Optional[Any] = None  # Step 80 - BehaviorLearnResult or None
    processing_ms:  float = 0.0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "org_id":         self.org_id,
            "anomaly":        self.anomaly.to_dict(),
            "surge":          self.surge.to_dict(),
            "behavior":       self.behavior.to_dict() if self.behavior else None,
            "anomaly_learn":  self.anomaly_learn.to_dict() if self.anomaly_learn else None,
            "surge_learn":    self.surge_learn.to_dict()   if self.surge_learn   else None,
            "behavior_learn": self.behavior_learn.to_dict() if self.behavior_learn else None,
            "processing_ms":  self.processing_ms,
        }


# =============================================================================
# Registry
# =============================================================================

class ModelRegistry:
    """
    Central manager for Zero Plus online models.

    Step 66 Responsibilities:
      • One anomaly + one surge model per org_id
      • Lazy load from disk on first access
      • Bounded LRU cache (tenant-aware: org_id is the cache key)
      • NEVER trains inline - returns not-ready if model unavailable
      • score / learn / score_and_learn for ready orgs
      • Periodic + forced save
      • Evict idle orgs from memory while keeping disk copy
      • Clean shutdown: flush all dirty models

    Thread-safe: global lock + per-org locks for model ops.
    """

    def __init__(
        self,
        *,
        store:               Optional[ModelStore] = None,
        settings:            Optional[Settings]   = None,
        max_orgs_in_memory:  Optional[int] = None,
        idle_evict_sec:      float = 3600.0,
        auto_save:           bool  = True,
    ) -> None:
        self.settings            = settings or get_settings()
        self.store               = store or get_model_store(self.settings)
        if max_orgs_in_memory is None:
            max_orgs_in_memory = int(getattr(self.settings, "max_orgs_in_memory", 128) or 128)
        self.max_orgs_in_memory  = max(8, int(max_orgs_in_memory))
        self.idle_evict_sec      = float(idle_evict_sec)
        self.auto_save           = bool(auto_save)

        max_mem_mb = float(getattr(self.settings, "model_max_memory_mb", 512.0) or 0.0)
        self._memory_budget_bytes = int(max_mem_mb * 1024 * 1024) if max_mem_mb > 0 else 0
        self.missing_model_cache_ttl_sec = float(
            getattr(self.settings, "missing_model_cache_ttl_sec", 2.0) or 0.0
        )
        self.behavior_missing_cache_ttl_sec = float(
            getattr(self.settings, "behavior_missing_cache_ttl_sec", 2.0) or 0.0
        )

        # LRU cache: OrderedDict maintains insertion order
        self._orgs: OrderedDict[str, OrgModels] = OrderedDict()
        # Behavior models held independently of an anomaly/surge bundle
        self._behavior_only: Dict[str, BehaviorDetector] = {}
        self._org_locks:  Dict[str, threading.RLock] = {}
        self._global      = threading.RLock()
        self._closed      = False

        # Disk index marker cache (avoids reading _index.json per request)
        self._marker_lock = threading.Lock()
        self._marker_cache: Dict[str, Tuple[Any, Tuple[Optional[int], Optional[float]]]] = {}
        self._has_stat_cache = callable(getattr(self.store, "index_path", None))
        # Negative caches (org missing / behavior artifact missing)
        self._missing_lock = threading.Lock()
        self._missing_cache: Dict[str, Tuple[float, Any]] = {}
        self._behavior_absent_until: Dict[str, float] = {}

        self._stats = {
            "created":     0,
            "loaded":      0,
            "saves":       0,
            "evictions":   0,
            "score_calls": 0,
            "errors":      0,
            "cache_hits":  0,
            "cache_misses": 0,
            "negative_hits": 0,
            "preloaded":   0,
            "saves_skipped_superseded": 0,
            "evict_save_failures": 0,
            "background_learns": 0,
        }

        # Background persistence (dirty tracking, dedupe, bounded queue)
        self.persister: Optional[ModelPersister] = None
        if self.auto_save and bool(getattr(self.settings, "model_persist_enabled", True)):
            self.persister = ModelPersister(
                self,
                max_pending=int(getattr(self.settings, "model_persist_queue_size", 256) or 256),
                workers=int(getattr(self.settings, "model_persist_workers", 1) or 1),
                checkpoint_interval_sec=float(
                    getattr(self.settings, "model_persist_interval_sec", 30.0) or 30.0
                ),
                max_retries=int(getattr(self.settings, "model_persist_max_retries", 3) or 0),
                retry_backoff_sec=float(
                    getattr(self.settings, "model_persist_retry_backoff_sec", 0.5) or 0.0
                ),
                yield_sleep_sec=float(
                    getattr(self.settings, "model_persist_yield_sleep_sec", 0.0) or 0.0
                ),
            )

        # Safe background online learning (bounded queue, lazy workers)
        self.background_learning_enabled = bool(
            getattr(self.settings, "background_learning_enabled", True)
        )
        self.learner: Optional[LearningQueue] = None
        if self.background_learning_enabled:
            self.learner = LearningQueue(
                self.apply_background_learn,
                max_size=int(getattr(self.settings, "learning_queue_size", 10_000) or 10_000),
                workers=int(getattr(self.settings, "learning_workers", 1) or 1),
                max_attempts=int(getattr(self.settings, "learning_max_attempts", 3) or 3),
                shutdown_timeout_sec=float(
                    getattr(self.settings, "learning_shutdown_timeout_sec", 10.0) or 10.0
                ),
            )

        logger.info(
            "ModelRegistry ready (store=%s max_orgs=%s persist=%s bg_learning=%s)",
            self.store.root,
            self.max_orgs_in_memory,
            self.persister is not None,
            self.learner is not None,
        )

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    @property
    def closed(self) -> bool:
        return self._closed

    def _ensure_open(self) -> None:
        if self._closed:
            raise RuntimeError("ModelRegistry is closed")

    def _org_lock(self, org_id: str) -> threading.RLock:
        with self._global:
            lock = self._org_locks.get(org_id)
            if lock is None:
                lock = threading.RLock()
                self._org_locks[org_id] = lock
            return lock

    def _disk_training_marker(
        self, org_id: str
    ) -> Tuple[Optional[int], Optional[float]]:
        """Read (version, trained_at) from the org's disk index, if available."""
        read_index = getattr(self.store, "read_index", None)
        if not callable(read_index):
            return (None, None)
        try:
            index = read_index(org_id)
        except Exception:
            return (None, None)
        if not isinstance(index, dict):
            return (None, None)

        raw_version = index.get("version")
        try:
            version = int(raw_version) if raw_version is not None else None
        except (TypeError, ValueError):
            version = None
        if version is not None and version <= 0:
            version = None

        raw_trained_at = index.get("trained_at")
        trained_at = (
            float(raw_trained_at)
            if isinstance(raw_trained_at, (int, float))
            else None
        )
        return (version, trained_at)

    def _index_stat_key(self, org_id: str) -> Any:
        """Cheap change detector for the org's _index.json (mtime_ns, size)."""
        if not self._has_stat_cache:
            return None
        try:
            st = self.store.index_path(org_id).stat()  # type: ignore[attr-defined]
            return (st.st_mtime_ns, st.st_size)
        except OSError:
            return None

    def _cached_disk_marker(
        self, org_id: str
    ) -> Tuple[Optional[int], Optional[float]]:
        """Disk training marker cached by index stat — one stat per cache hit."""
        if not self._has_stat_cache:
            return self._disk_training_marker(org_id)
        key = self._index_stat_key(org_id)
        with self._marker_lock:
            cached = self._marker_cache.get(org_id)
            if cached is not None and cached[0] == key:
                return cached[1]
        marker = self._disk_training_marker(org_id)
        with self._marker_lock:
            self._marker_cache[org_id] = (key, marker)
        return marker

    def _disk_model_superseded(self, org_id: str, bundle: OrgModels) -> bool:
        """True when a training worker persisted a newer model version on disk."""
        if not bundle.from_disk:
            return False
        disk_version, disk_trained_at = self._cached_disk_marker(org_id)
        if disk_version is None and disk_trained_at is None:
            return False
        return (disk_version, disk_trained_at) != (
            bundle.disk_version,
            bundle.disk_trained_at,
        )

    # ------------------------------------------------------------------
    # Negative caches (missing org / missing behavior artifact)
    # ------------------------------------------------------------------

    def _is_negative_cached(self, org_id: str) -> bool:
        if not self._has_stat_cache or self.missing_model_cache_ttl_sec <= 0:
            return False
        now = time.monotonic()
        with self._missing_lock:
            entry = self._missing_cache.get(org_id)
        if entry is None:
            return False
        expiry, cached_key = entry
        if now >= expiry or cached_key != self._index_stat_key(org_id):
            with self._missing_lock:
                self._missing_cache.pop(org_id, None)
            return False
        return True

    def _remember_missing(self, org_id: str) -> None:
        if not self._has_stat_cache or self.missing_model_cache_ttl_sec <= 0:
            return
        with self._missing_lock:
            self._missing_cache[org_id] = (
                time.monotonic() + self.missing_model_cache_ttl_sec,
                self._index_stat_key(org_id),
            )

    def _forget_missing(self, org_id: str) -> None:
        with self._missing_lock:
            self._missing_cache.pop(org_id, None)

    def _behavior_recently_absent(self, org_id: str) -> bool:
        if self.behavior_missing_cache_ttl_sec <= 0:
            return False
        with self._missing_lock:
            until = self._behavior_absent_until.get(org_id)
            if until is None:
                return False
            if time.monotonic() >= until:
                self._behavior_absent_until.pop(org_id, None)
                return False
            return True

    def _remember_behavior_absent(self, org_id: str) -> None:
        if self.behavior_missing_cache_ttl_sec <= 0:
            return
        with self._missing_lock:
            self._behavior_absent_until[org_id] = (
                time.monotonic() + self.behavior_missing_cache_ttl_sec
            )

    def invalidate_behavior(self, org_id: str) -> None:
        """Drop cached/negative behavior state so the next lookup re-reads disk."""
        oid = (org_id or "unknown").strip() or "unknown"
        with self._missing_lock:
            self._behavior_absent_until.pop(oid, None)
        with self._global:
            self._behavior_only.pop(oid, None)
            bundle = self._orgs.get(oid)
            if bundle is not None:
                bundle.behavior = None

    # ------------------------------------------------------------------
    # get_or_create (Step 66: no inline training)
    # ------------------------------------------------------------------

    def get_or_create(self, org_id: str, *, force_new: bool = False) -> Optional[OrgModels]:
        """
        Return the OrgModels bundle for org_id, loading from disk if needed.

        RAM-first:
          • cache hits only do one stat on _index.json (change detection)
          • missing orgs are negative-cached briefly
          • disk I/O happens once per org (preload or first access), never per
            request
          • NEVER trains inline — provisioning is owned by the Admin API
        """
        self._ensure_open()
        oid = (org_id or "unknown").strip() or "unknown"

        # Fast path: cache hit (LRU)
        if not force_new:
            with self._global:
                bundle = self._orgs.get(oid)
                if bundle is not None:
                    if not self._disk_model_superseded(oid, bundle):
                        self._orgs.move_to_end(oid)
                        bundle.touch()
                        self._stats["cache_hits"] += 1
                        return bundle
                    # A newer model version exists on disk — reload below
                    self._orgs.pop(oid, None)
                elif self._is_negative_cached(oid):
                    self._stats["cache_misses"] += 1
                    self._stats["negative_hits"] += 1
                    return None
            self._stats["cache_misses"] += 1

        # Cache miss or superseded by a retrained disk model — load under org lock
        with self._org_lock(oid):
            bundle = self._get_or_create_under_org_lock(oid, force_new=force_new)
            if bundle is None:
                return None

        bundle.touch()
        # Enforce capacity outside the org lock so evicting another org can
        # never deadlock against concurrent loads.
        self._enforce_capacity()
        return bundle

    def _get_or_create_under_org_lock(
        self, oid: str, *, force_new: bool = False
    ) -> Optional[OrgModels]:
        """Cache check + disk load; caller must hold this org's lock."""
        if not force_new:
            with self._global:
                bundle = self._orgs.get(oid)
                if bundle is not None and not self._disk_model_superseded(oid, bundle):
                    self._orgs.move_to_end(oid)
                    bundle.touch()
                    self._stats["cache_hits"] += 1
                    return bundle
            if self._is_negative_cached(oid):
                return None

        bundle = self._load_or_create_org(oid)
        if bundle is None:
            self._remember_missing(oid)
            return None

        with self._global:
            self._orgs[oid] = bundle
            self._orgs.move_to_end(oid)
            self._forget_missing(oid)
        return bundle

    # ------------------------------------------------------------------
    # _load_or_create_org  — Step 66 refactored
    # ------------------------------------------------------------------

    @staticmethod
    def _estimate_blob_bytes(store: Any, org_id: str) -> int:
        total = 0
        for kind in (ModelKind.ANOMALY, ModelKind.SURGE):
            try:
                total += store.model_path(org_id, kind).stat().st_size
            except Exception:
                continue
        # Compressed blobs expand ~4x in memory; raw blobs expand ~1x.
        return int(total * 2.5)

    def _load_or_create_org(self, org_id: str) -> Optional[OrgModels]:
        """
        Load from disk or return None if not ready.
        
        Step 66: NEVER trains. Only loads existing valid models.
        Step 80: Behavior model is optional and independent.
        """
        anomaly = build_anomaly_detector(org_id)
        surge = build_traffic_surge_detector(org_id)
        behavior: Optional[BehaviorDetector] = None  # Step 80 - optional
        from_disk = False

        # Try loading anomaly and surge from disk (required)
        if self.store.exists(org_id, ModelKind.ANOMALY):
            if self.store.load_into(anomaly):
                from_disk = True
                self._stats["loaded"] += 1
                logger.info(
                    "Loaded anomaly from disk org=%s n=%s",
                    org_id, anomaly.n_learned,
                )

        if self.store.exists(org_id, ModelKind.SURGE):
            if self.store.load_into(surge):
                from_disk = True
                self._stats["loaded"] += 1
                logger.info(
                    "Loaded surge from disk org=%s n=%s",
                    org_id, surge.n_learned,
                )

        # Only return bundle if we loaded valid models
        if not from_disk:
            logger.info("No valid models found on disk org=%s", org_id)
            return None
        
        # Validate models are actually ready
        if anomaly.n_learned < 20 or surge.n_learned < 20:
            logger.warning("Models exist but not ready org=%s anomaly_n=%s surge_n=%s",
                         org_id, anomaly.n_learned, surge.n_learned)
            return None

        # Step 80: Try loading behavior model (optional)
        if self.store.exists(org_id, ModelKind.BEHAVIOR):
            behavior = self._load_behavior_from_disk(org_id)

        disk_version, disk_trained_at = self._cached_disk_marker(org_id)

        bundle = OrgModels(
            org_id=org_id,
            anomaly=anomaly,
            surge=surge,
            behavior=behavior,  # Step 80 - optional
            from_disk=from_disk,
            disk_version=disk_version,
            disk_trained_at=disk_trained_at,
            approx_bytes=self._estimate_blob_bytes(self.store, org_id),
        )

        return bundle

    # ------------------------------------------------------------------
    # Scoring API
    # ------------------------------------------------------------------

    def score_and_learn(
        self,
        org_id:   str,
        features: Mapping[str, Any],
        *,
        learn: bool           = True,
        save:  Optional[bool] = None,
    ) -> OrgScoreBundle:
        """
        Run anomaly + surge for one request.

        Step 66: Returns not-ready result if model unavailable.
        Does NOT block waiting for training.
        """
        self._ensure_open()
        t0  = time.perf_counter()
        oid = (org_id or "unknown").strip() or "unknown"
        feats: FeatureDict = dict(features) if not isinstance(features, dict) else features  # type: ignore[assignment]

        result: Optional[OrgScoreBundle] = None
        with self._org_lock(oid):
            bundle = self._get_or_create_under_org_lock(oid)
            
            # Model not ready
            if bundle is None:
                a_score = ScoreResult(
                    score=0.0, confidence=0.0, ready=False,
                    org_id=oid, kind=ModelKind.ANOMALY.value,
                    details={"reason": "model_not_ready"},
                )
                s_score = ScoreResult(
                    score=0.0, confidence=0.0, ready=False,
                    org_id=oid, kind=ModelKind.SURGE.value,
                    details={"reason": "model_not_ready"},
                )
                elapsed = (time.perf_counter() - t0) * 1000.0
                result = OrgScoreBundle(
                    org_id=oid,
                    anomaly=a_score,
                    surge=s_score,
                    processing_ms=round(elapsed, 3),
                )
            else:
                anomaly = bundle.anomaly
                surge = bundle.surge

                a_learn: Optional[LearnResult] = None
                s_learn: Optional[LearnResult] = None

                try:
                    if learn:
                        a_score, a_learn = anomaly.score_and_learn(feats)
                        s_score, s_learn = surge.score_and_learn(feats)
                    else:
                        a_score = anomaly.score_one(feats)
                        s_score = surge.score_one(feats)

                except Exception as exc:
                    self._stats["errors"] += 1
                    logger.exception("score_and_learn failed org=%s: %s", oid, exc)
                    a_score = ScoreResult(
                        score=0.0, confidence=0.0, ready=False,
                        org_id=oid, kind=ModelKind.ANOMALY.value,
                        details={"error": str(exc)},
                    )
                    s_score = ScoreResult(
                        score=0.0, confidence=0.0, ready=False,
                        org_id=oid, kind=ModelKind.SURGE.value,
                        details={"error": str(exc)},
                    )

                if learn and (
                    (a_learn is not None and a_learn.learned)
                    or (s_learn is not None and s_learn.learned)
                ):
                    bundle.dirty_seq += 1
                    if self.auto_save:
                        self._schedule_persist(bundle)

                # Explicit synchronous save (save=True) is opt-in for callers
                # that need durability before returning. Default auto_save goes
                # through the background persister (no inline disk writes).
                if save is True:
                    self._save_bundle_if_needed(bundle, force=True)

                self._stats["score_calls"] += 1
                elapsed = (time.perf_counter() - t0) * 1000.0

                result = OrgScoreBundle(
                    org_id        = oid,
                    anomaly       = a_score,
                    surge         = s_score,
                    anomaly_learn = a_learn,
                    surge_learn   = s_learn,
                    processing_ms = round(elapsed, 3),
                )

        # Enforce LRU/memory capacity outside the org lock (deadlock-free).
        if result is not None and result.anomaly.details.get("reason") != "model_not_ready":
            self._enforce_capacity()
        return result

    def score_only(self, org_id: str, features: Mapping[str, Any]) -> OrgScoreBundle:
        return self.score_and_learn(org_id, features, learn=False, save=False)

    # ------------------------------------------------------------------
    # Background learning (Phase 7)
    # ------------------------------------------------------------------

    def submit_learning(
        self,
        org_id: str,
        features: Mapping[str, Any],
        *,
        anomaly_score: Optional[float] = None,
    ) -> bool:
        """
        Enqueue one eligible sample for background online learning.

        Non-blocking: returns immediately whether the sample was accepted.
        Never raises (learning is fail-open; inference is unaffected).
        """
        if self._closed or self.learner is None:
            return False
        oid = (org_id or "unknown").strip() or "unknown"
        try:
            return bool(
                self.learner.submit(oid, features, anomaly_score=anomaly_score)
            )
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning("submit_learning failed org=%s: %s", oid, exc)
            return False

    def apply_background_learn(
        self,
        org_id: str,
        features: Mapping[str, Any],
        anomaly_score: Optional[float] = None,
    ) -> bool:
        """
        Apply one sample to the org models under the per-org lock.

        Runs in background learning workers only. Inference uses the same
        per-org lock (short critical section), so score_one and learn_one
        never run concurrently on the same model instance.
        """
        if self._closed:
            return False
        oid = (org_id or "unknown").strip() or "unknown"
        feats: FeatureDict = (
            dict(features) if not isinstance(features, dict) else features  # type: ignore[assignment]
        )
        learned = False
        with self._org_lock(oid):
            bundle = self._get_or_create_under_org_lock(oid)
            if bundle is None:
                return False
            try:
                if anomaly_score is not None and hasattr(
                    bundle.anomaly, "learn_with_score"
                ):
                    a_learn = bundle.anomaly.learn_with_score(feats, anomaly_score)
                else:
                    a_learn = bundle.anomaly.learn_one(feats)
                s_learn = bundle.surge.learn_one(feats)
            except Exception as exc:
                self._stats["errors"] += 1
                logger.exception("background learn failed org=%s: %s", oid, exc)
                return False

            learned = bool(
                (a_learn is not None and a_learn.learned)
                or (s_learn is not None and s_learn.learned)
            )
            if learned:
                self._stats["background_learns"] += 1
                bundle.dirty_seq += 1
                if self.auto_save:
                    self._schedule_persist(bundle)

        self._enforce_capacity()
        return learned

    def _load_behavior_from_disk(self, org_id: str) -> Optional[BehaviorDetector]:
        """
        Load one organization's behavior artifact.

        Returns None when the artifact is missing, corrupt, incompatible, or
        owned by another organization. A bad behavior artifact never affects
        the anomaly/surge models.
        """
        try:
            import joblib

            behavior_path = self.store.model_path(org_id, ModelKind.BEHAVIOR)
            if not behavior_path.exists():
                return None

            behavior = BehaviorDetector.from_dict(
                joblib.load(behavior_path),
                expected_org_id=org_id,
            )
            self._stats["loaded"] += 1
            logger.info(
                "Loaded behavior model from disk org=%s n=%s ready=%s",
                org_id, behavior.n_learned, behavior.is_ready(),
            )
            return behavior
        except Exception as exc:
            logger.warning(
                "Failed to load behavior model org=%s: %s — continuing without it",
                org_id, exc,
            )
            return None

    # ------------------------------------------------------------------
    # Background persistence hooks
    # ------------------------------------------------------------------

    def _schedule_persist(self, bundle: OrgModels) -> None:
        """Called after online learning; never blocks on disk I/O."""
        if self.persister is None:
            return
        try:
            due = (
                self.store.should_save(bundle.anomaly)
                or self.store.should_save(bundle.surge)
            )
        except Exception:
            due = False
        if due:
            self.persister.enqueue(bundle.org_id, bundle, bundle.dirty_seq)
        else:
            self.persister.mark_dirty(bundle.org_id, bundle)

    def collect_dirty_bundles(self) -> List[OrgModels]:
        with self._global:
            return [b for b in self._orgs.values() if b.dirty_seq > b.saved_seq]

    def _persist_bundle(
        self, bundle: OrgModels, *, seq: int, yield_cb: Any = None
    ) -> str:
        """
        Persist one bundle snapshot (called by the background persister).

        Three phases, so the per-org inference lock is held only for the
        minimum consistent capture:

          1. UNDER the org lock: validate, then materialize a DETACHED
             snapshot (`store.capture_snapshot`). River mutates HalfSpaceTrees
             node counters in place during `learn_one`, so a reference to the
             live model is not a safe snapshot — bytes must be produced while
             the model is quiescent.
          2. OUTSIDE the lock: zlib compression, container assembly and blob
             encoding, with `yield_cb` firing between tree chunks.
          3. OUTSIDE the lock: atomic disk write.

        Inference (`score_and_learn`) and background learning
        (`apply_background_learn`) take the same org lock, so keeping phases 2
        and 3 outside it is what stops persistence from blocking requests.
        """
        org_id = bundle.org_id
        anomaly_snapshot = None
        surge_snapshot = None
        with self._org_lock(org_id):
            with self._global:
                current = self._orgs.get(org_id)
            if current is not bundle:
                return "gone"

            if self._disk_model_superseded(org_id, bundle):
                self._stats["saves_skipped_superseded"] += 1
                logger.info(
                    "Skipping save for superseded in-memory model org=%s", org_id
                )
                with self._global:
                    if self._orgs.get(org_id) is bundle:
                        self._orgs.pop(org_id, None)
                return "superseded"

            if bundle.saved_seq >= int(seq):
                return "skipped"

            try:
                anomaly_payload = self.store.build_payload(bundle.anomaly)
                surge_payload = self.store.build_payload(bundle.surge)
                if anomaly_payload is None or surge_payload is None:
                    return "failed"
                # Detached capture — the only work that must be consistent.
                anomaly_snapshot = self.store.capture_snapshot(anomaly_payload)
                surge_snapshot = self.store.capture_snapshot(surge_payload)
                if anomaly_snapshot is None or surge_snapshot is None:
                    return "failed"
            except Exception as exc:
                self._stats["errors"] += 1
                logger.exception("model snapshot failed org=%s: %s", org_id, exc)
                return "failed"

        # ---- Outside the org lock: compression + encoding (GIL-friendly) ----
        try:
            anomaly_bytes = self.store.encode_snapshot_bytes(
                anomaly_snapshot, yield_cb=yield_cb
            )
            surge_bytes = self.store.encode_snapshot_bytes(
                surge_snapshot, yield_cb=yield_cb
            )
        except Exception as exc:
            self._stats["errors"] += 1
            logger.exception("model encode failed org=%s: %s", org_id, exc)
            return "failed"

        # ---- Outside the org lock: atomic disk I/O ----
        try:
            ok_a = self.store.write_blob(
                org_id, ModelKind.ANOMALY, anomaly_payload, anomaly_bytes,
                model_meta=dict(anomaly_payload.get("meta") or {}),
            )
            ok_s = self.store.write_blob(
                org_id, ModelKind.SURGE, surge_payload, surge_bytes,
                model_meta=dict(surge_payload.get("meta") or {}),
            )
        except Exception as exc:
            self._stats["errors"] += 1
            logger.exception("background save failed org=%s: %s", org_id, exc)
            return "failed"

        if not (ok_a and ok_s):
            self._stats["errors"] += 1
            return "failed"

        with self._org_lock(org_id):
            with self._global:
                current = self._orgs.get(org_id)
            if current is not bundle:
                return "saved"
            bundle.saved_seq = max(bundle.saved_seq, int(seq))
            bundle.last_save_at = time.time()
            bundle.approx_bytes = len(anomaly_bytes) + len(surge_bytes)
            try:
                bundle.anomaly.meta.touch_save()
                bundle.surge.meta.touch_save()
            except Exception:
                pass
            self._stats["saves"] += 2
            return "saved"

    # ------------------------------------------------------------------
    # Save / flush
    # ------------------------------------------------------------------

    def _save_bundle_if_needed(
        self, bundle: OrgModels, *, force: bool = False
    ) -> None:
        org_id = bundle.org_id
        with self._org_lock(org_id):
            if self._disk_model_superseded(org_id, bundle):
                self._stats["saves_skipped_superseded"] += 1
                logger.info(
                    "Skipping save for superseded in-memory model org=%s",
                    org_id,
                )
                with self._global:
                    if self._orgs.get(org_id) is bundle:
                        self._orgs.pop(org_id, None)
                return

            seq = bundle.dirty_seq
            saved_any = False
            # Save anomaly and surge
            for model in (bundle.anomaly, bundle.surge):
                try:
                    if force or self.store.should_save(model, force=force):
                        if self.store.save(model, force=True):
                            saved_any = True
                            self._stats["saves"] += 1
                except Exception as exc:
                    self._stats["errors"] += 1
                    logger.exception(
                        "save failed org=%s model=%s: %s",
                        org_id, model.kind, exc,
                    )

            # Step 80: Behavior artifacts are owned by the training/publish flow
            # (app.training.behavior_training). The registry never learns behavior
            # online, so it must never write behavior artifacts — doing so could
            # overwrite a validated model with an untrained in-memory detector.
            if saved_any:
                bundle.saved_seq = max(bundle.saved_seq, seq)
                bundle.last_save_at = time.time()

    def save_org(self, org_id: str, *, force: bool = True) -> bool:
        self._ensure_open()
        oid = (org_id or "unknown").strip() or "unknown"
        with self._org_lock(oid):
            with self._global:
                bundle = self._orgs.get(oid)
            if bundle is None:
                return False
            self._save_bundle_if_needed(bundle, force=force)
            return True

    def save_all(self, *, force: bool = True) -> int:
        """Flush all in-memory orgs. Returns number of orgs attempted."""
        with self._global:
            org_ids = list(self._orgs.keys())
        n = 0
        for oid in org_ids:
            try:
                if self.save_org(oid, force=force):
                    n += 1
            except Exception as exc:
                logger.exception("save_all org=%s: %s", oid, exc)
        return n

    def flush_dirty(self) -> int:
        """Persist every dirty in-memory org synchronously (shutdown/evict)."""
        with self._global:
            bundles = [b for b in self._orgs.values() if b.dirty_seq > b.saved_seq]
        flushed = 0
        for bundle in bundles:
            try:
                if bundle.dirty_seq > bundle.saved_seq:
                    self._save_bundle_if_needed(bundle, force=True)
                    flushed += 1
            except Exception as exc:
                logger.exception("flush_dirty org=%s: %s", bundle.org_id, exc)
        return flushed

    # ------------------------------------------------------------------
    # Eviction (Step 66: LRU with bounded cache + memory budget)
    # ------------------------------------------------------------------

    def _total_approx_bytes_unlocked(self) -> int:
        return sum(int(getattr(b, "approx_bytes", 0) or 0) for b in self._orgs.values())

    def _enforce_capacity(self) -> None:
        """
        Evict LRU orgs until count/memory budget is respected.

        Must be called WITHOUT holding any org lock. Dirty victims are saved
        before eviction (save-before-evict); if saving fails the victim is
        kept in memory and eviction stops rather than losing data.
        """
        while True:
            with self._global:
                if len(self._orgs) <= 1:
                    return
                over_count = len(self._orgs) > self.max_orgs_in_memory
                over_mem = (
                    self._memory_budget_bytes > 0
                    and self._total_approx_bytes_unlocked() > self._memory_budget_bytes
                )
                if not over_count and not over_mem:
                    return
                oid = next(iter(self._orgs))
                bundle = self._orgs.pop(oid)

            with self._org_lock(oid):
                try:
                    if bundle.dirty_seq > bundle.saved_seq:
                        if self._disk_model_superseded(oid, bundle):
                            self._stats["saves_skipped_superseded"] += 1
                        else:
                            ok = True
                            for model in (bundle.anomaly, bundle.surge):
                                if not self.store.save(model, force=True):
                                    ok = False
                            if not ok:
                                self._stats["evict_save_failures"] += 1
                                with self._global:
                                    self._orgs[oid] = bundle
                                    self._orgs.move_to_end(oid, last=False)
                                logger.error(
                                    "Eviction aborted: save failed org=%s", oid
                                )
                                return
                            bundle.saved_seq = bundle.dirty_seq
                            bundle.last_save_at = time.time()
                            self._stats["saves"] += 2
                except Exception as exc:
                    self._stats["evict_save_failures"] += 1
                    logger.warning("evict save failed org=%s: %s", oid, exc)
                    with self._global:
                        self._orgs[oid] = bundle
                        self._orgs.move_to_end(oid, last=False)
                    return
                self._stats["evictions"] += 1
                logger.info("Evicted org models from memory org=%s", oid)

    def evict_org(self, org_id: str, *, save: bool = True) -> bool:
        oid = (org_id or "unknown").strip() or "unknown"
        with self._org_lock(oid):
            with self._global:
                bundle = self._orgs.get(oid)
            if bundle is None:
                return False
            if save and bundle.dirty_seq > bundle.saved_seq:
                if not self._disk_model_superseded(oid, bundle):
                    try:
                        ok = True
                        for model in (bundle.anomaly, bundle.surge):
                            if not self.store.save(model, force=True):
                                ok = False
                        if ok:
                            bundle.saved_seq = bundle.dirty_seq
                            self._stats["saves"] += 2
                    except Exception as exc:
                        logger.warning("evict_org save: %s", exc)
            with self._global:
                self._orgs.pop(oid, None)
                self._stats["evictions"] += 1
            return True
    
    # ------------------------------------------------------------------
    # Step 80: Behavior model access
    # ------------------------------------------------------------------
    
    def get_behavior_model(self, org_id: str) -> Optional[BehaviorDetector]:
        """
        Get the behavior model for an organization if available.

        Step 80: Returns None if not trained yet.
        Does NOT create or provision the model.

        The behavior lifecycle is independent from anomaly/surge: an org may
        have a behavior artifact even when its anomaly/surge models are
        missing or not ready. Missing artifacts are negative-cached briefly so
        a request never hits the disk on every call.
        """
        oid = (org_id or "unknown").strip() or "unknown"

        with self._global:
            cached = self._behavior_only.get(oid)
            if cached is not None:
                return cached
            bundle = self._orgs.get(oid)
            if bundle is not None and bundle.behavior is not None:
                return bundle.behavior

        with self._org_lock(oid):
            with self._global:
                cached = self._behavior_only.get(oid)
                if cached is not None:
                    return cached
                bundle = self._orgs.get(oid)
                if bundle is not None and bundle.behavior is not None:
                    return bundle.behavior

            if self._behavior_recently_absent(oid):
                return None

            behavior = self._load_behavior_from_disk(oid)
            if behavior is not None:
                with self._global:
                    self._behavior_only[oid] = behavior
                    b = self._orgs.get(oid)
                    if b is not None:
                        b.behavior = behavior
                with self._missing_lock:
                    self._behavior_absent_until.pop(oid, None)
            else:
                self._remember_behavior_absent(oid)
            return behavior

    def ensure_behavior_model(self, org_id: str) -> Optional[BehaviorDetector]:
        """
        Ensure a behavior model exists for an organization.

        Creates a new empty behavior model if one doesn't exist yet.
        Does NOT train it, and never persists it.

        Args:
            org_id: Organization identifier

        Returns:
            BehaviorDetector instance (may be untrained)
        """
        oid = (org_id or "unknown").strip() or "unknown"
        existing = self.get_behavior_model(oid)
        if existing is not None:
            return existing

        with self._org_lock(oid):
            behavior = build_behavior_detector(oid)
            with self._global:
                self._behavior_only[oid] = behavior
            with self._missing_lock:
                self._behavior_absent_until.pop(oid, None)
            logger.info("Created new behavior detector org=%s", oid)
            return behavior

    # ------------------------------------------------------------------
    # Startup preload
    # ------------------------------------------------------------------

    def preload(self, *, max_orgs: Optional[int] = None, validate: bool = True) -> Dict[str, Any]:
        """
        Load valid organization models from disk into RAM at startup.

        Validates metadata + blob integrity before loading; corrupt/invalid
        orgs are skipped (never crash startup). Newest-trained orgs are loaded
        first so the LRU cache holds the most relevant tenants.
        """
        t0 = time.perf_counter()
        result: Dict[str, Any] = {
            "attempted": 0,
            "loaded": 0,
            "skipped": 0,
            "failed": 0,
            "behavior_loaded": 0,
            "duration_ms": 0.0,
        }
        list_orgs = getattr(self.store, "list_orgs", None)
        if not callable(list_orgs):
            return result

        try:
            raw_orgs = list(list_orgs())
        except Exception as exc:
            logger.warning("Preload: list_orgs failed: %s", exc)
            raw_orgs = []

        candidates: List[Tuple[float, str]] = []
        behavior_only: List[str] = []
        for oid in raw_orgs:
            if not oid or str(oid).startswith("_"):
                continue
            ok = True
            reason = "ok"
            if validate:
                try:
                    ok, reason = self.store.validate_model(oid)
                except Exception as exc:
                    ok, reason = False, str(exc)
                if ok:
                    # Metadata identity checks
                    for kind in (ModelKind.ANOMALY, ModelKind.SURGE):
                        try:
                            meta = self.store.load_meta(oid, kind)
                        except Exception:
                            meta = None
                        if not isinstance(meta, dict):
                            ok, reason = False, f"missing meta: {kind.value}"
                            break
                        if str(meta.get("org_id", "")) != str(oid):
                            ok, reason = False, f"org_id mismatch in {kind.value} meta"
                            break
            if not ok:
                result["skipped"] += 1
                logger.warning("Preload skipping invalid model org=%s: %s", oid, reason)
                # Behavior-only organizations still get their behavior model
                try:
                    if self.store.exists(oid, ModelKind.BEHAVIOR):
                        behavior_only.append(oid)
                except Exception:
                    pass
                continue
            _version, trained_at = self._cached_disk_marker(oid)
            candidates.append((float(trained_at or 0.0), oid))

        for oid in behavior_only:
            behavior = self._load_behavior_from_disk(oid)
            if behavior is not None:
                with self._global:
                    self._behavior_only[oid] = behavior
                result["behavior_loaded"] += 1

        candidates.sort(reverse=True)
        limit = max_orgs if max_orgs is not None else self.max_orgs_in_memory
        for _trained_at, oid in candidates[: max(0, int(limit))]:
            result["attempted"] += 1
            try:
                bundle = self.get_or_create(oid)
            except Exception as exc:
                result["failed"] += 1
                logger.warning("Preload failed org=%s: %s", oid, exc)
                continue
            if bundle is not None:
                result["loaded"] += 1
                self._stats["preloaded"] += 1
            else:
                result["failed"] += 1

        result["duration_ms"] = round((time.perf_counter() - t0) * 1000.0, 2)
        logger.info(
            "ModelRegistry preload: attempted=%s loaded=%s skipped=%s failed=%s "
            "behavior=%s ms=%s",
            result["attempted"], result["loaded"], result["skipped"],
            result["failed"], result["behavior_loaded"], result["duration_ms"],
        )
        return result

    # ------------------------------------------------------------------
    # Introspection / admin
    # ------------------------------------------------------------------

    def list_loaded_orgs(self) -> List[str]:
        """Orgs currently in memory cache."""
        with self._global:
            return list(self._orgs.keys())

    def list_orgs(self) -> List[str]:
        """All trained orgs: in memory + on disk."""
        in_memory = set(self.list_loaded_orgs())
        on_disk   = set(self.store.list_orgs()) if hasattr(self.store, "list_orgs") else set()
        return sorted(in_memory | on_disk)

    def get_info(self, org_id: str) -> Optional[Dict[str, Any]]:
        oid = (org_id or "unknown").strip() or "unknown"
        with self._global:
            b = self._orgs.get(oid)
            if b is None:
                return None
            return b.info()

    def stats(self) -> Dict[str, Any]:
        with self._global:
            data = {
                **self._stats,
                "loaded_orgs":    len(self._orgs),
                "dirty_orgs":     sum(1 for b in self._orgs.values() if b.is_dirty()),
                "approx_bytes":   sum(int(b.approx_bytes or 0) for b in self._orgs.values()),
                "closed":         self._closed,
                "store":          str(self.store.root),
                "persister":      self.persister.stats() if self.persister is not None else None,
                "learning":       self.learner.stats() if self.learner is not None else None,
            }
            return data

    def reset_org(self, org_id: str, *, delete_disk: bool = False) -> bool:
        """Drop in-memory models; optionally wipe disk."""
        oid = (org_id or "unknown").strip() or "unknown"
        with self._org_lock(oid):
            with self._global:
                self._orgs.pop(oid, None)
                self._behavior_only.pop(oid, None)
            with self._missing_lock:
                self._missing_cache.pop(oid, None)
                self._behavior_absent_until.pop(oid, None)
            with self._marker_lock:
                self._marker_cache.pop(oid, None)
            if delete_disk:
                self.store.delete(oid)
            return True

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    def close(self) -> None:
        """Stop background persistence, flush dirty models, and stop accepting work."""
        if self._closed:
            return
        logger.info(
            "ModelRegistry shutting down — flushing dirty orgs (loaded=%s)",
            len(self._orgs),
        )
        try:
            if self.learner is not None:
                try:
                    self.learner.stop(flush=True)
                except Exception as exc:
                    logger.warning("Learner stop error: %s", exc)
            if self.persister is not None:
                try:
                    self.persister.stop(flush=True, timeout=10.0)
                except Exception as exc:
                    logger.warning("Persister stop error: %s", exc)
            flushed = self.flush_dirty()
            logger.info("ModelRegistry flushed %s dirty orgs", flushed)
        finally:
            with self._global:
                self._orgs.clear()
                self._behavior_only.clear()
                self._closed = True
        logger.info("ModelRegistry closed stats=%s", self._stats)


# =============================================================================
# Process singleton
# =============================================================================

_registry:      Optional[ModelRegistry] = None
_registry_lock: threading.Lock          = threading.Lock()


def peek_registry() -> Optional[ModelRegistry]:
    """Return the live registry singleton without creating one."""
    return _registry


def get_registry() -> ModelRegistry:
    global _registry
    with _registry_lock:
        if _registry is None:
            _registry = ModelRegistry()
        return _registry


def init_registry(
    *,
    store:    Optional[ModelStore]   = None,
    settings: Optional[Settings]     = None,
    **kwargs: Any,
) -> ModelRegistry:
    global _registry
    with _registry_lock:
        if _registry is not None and not _registry.closed:
            try:
                _registry.close()
            except Exception:
                pass
        _registry = ModelRegistry(store=store, settings=settings, **kwargs)
        return _registry


def close_registry() -> None:
    global _registry
    with _registry_lock:
        if _registry is not None:
            _registry.close()
            _registry = None


__all__ = [
    "OrgModels",
    "OrgScoreBundle",
    "ModelRegistry",
    "peek_registry",
    "get_registry",
    "init_registry",
    "close_registry",
]