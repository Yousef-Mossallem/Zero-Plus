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
from app.models.traffic_surge_detector import TrafficSurgeDetector, build_traffic_surge_detector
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

    def touch(self) -> None:
        self.last_access_at = time.time()
        self.hits += 1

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
        max_orgs_in_memory:  int   = 128,
        idle_evict_sec:      float = 3600.0,
        auto_save:           bool  = True,
    ) -> None:
        self.settings            = settings or get_settings()
        self.store               = store or get_model_store(self.settings)
        self.max_orgs_in_memory  = max(8, int(max_orgs_in_memory))
        self.idle_evict_sec      = float(idle_evict_sec)
        self.auto_save           = bool(auto_save)

        # LRU cache: OrderedDict maintains insertion order
        self._orgs: OrderedDict[str, OrgModels] = OrderedDict()
        # Behavior models held independently of an anomaly/surge bundle
        self._behavior_only: Dict[str, BehaviorDetector] = {}
        self._org_locks:  Dict[str, threading.RLock] = {}
        self._global      = threading.RLock()
        self._closed      = False

        self._stats = {
            "created":     0,
            "loaded":      0,
            "saves":       0,
            "evictions":   0,
            "score_calls": 0,
            "errors":      0,
            "cache_hits":  0,
            "cache_misses": 0,
        }

        logger.info(
            "ModelRegistry ready (store=%s max_orgs=%s)",
            self.store.root,
            self.max_orgs_in_memory,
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

    def _disk_model_superseded(self, org_id: str, bundle: OrgModels) -> bool:
        """True when a training worker persisted a newer model version on disk."""
        if not bundle.from_disk:
            return False
        disk_version, disk_trained_at = self._disk_training_marker(org_id)
        if disk_version is None and disk_trained_at is None:
            return False
        return (disk_version, disk_trained_at) != (
            bundle.disk_version,
            bundle.disk_trained_at,
        )

    # ------------------------------------------------------------------
    # get_or_create (Step 66: no inline training)
    # ------------------------------------------------------------------

    def get_or_create(self, org_id: str, *, force_new: bool = False) -> Optional[OrgModels]:
        """
        Return the OrgModels bundle for org_id, loading from disk if needed.

        Step 66: NEVER trains inline. Returns None if model is not ready.
        Provisioning is not triggered here — it is owned by the Admin API.
        """
        self._ensure_open()
        oid = (org_id or "unknown").strip() or "unknown"

        # Check cache first (LRU)
        with self._global:
            if not force_new and oid in self._orgs:
                bundle = self._orgs[oid]
                if not self._disk_model_superseded(oid, bundle):
                    # Move to end (LRU)
                    self._orgs.move_to_end(oid)
                    bundle.touch()
                    self._stats["cache_hits"] += 1
                    return bundle
            self._stats["cache_misses"] += 1

        # Cache miss or superseded by a retrained disk model — try loading
        with self._org_lock(oid):
            # Double-check after acquiring lock
            with self._global:
                if not force_new and oid in self._orgs:
                    bundle = self._orgs[oid]
                    if not self._disk_model_superseded(oid, bundle):
                        self._orgs.move_to_end(oid)
                        bundle.touch()
                        return bundle

            bundle = self._load_or_create_org(oid)

            if bundle is None:
                return None
            
            with self._global:
                self._orgs[oid] = bundle
                self._orgs.move_to_end(oid)
                self._maybe_evict_lru()
            
            bundle.touch()
            return bundle

    # ------------------------------------------------------------------
    # _load_or_create_org  — Step 66 refactored
    # ------------------------------------------------------------------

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

        disk_version, disk_trained_at = self._disk_training_marker(org_id)

        bundle = OrgModels(
            org_id=org_id,
            anomaly=anomaly,
            surge=surge,
            behavior=behavior,  # Step 80 - optional
            from_disk=from_disk,
            disk_version=disk_version,
            disk_trained_at=disk_trained_at,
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

        with self._org_lock(oid):
            bundle = self.get_or_create(oid)
            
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
                return OrgScoreBundle(
                    org_id=oid,
                    anomaly=a_score,
                    surge=s_score,
                    processing_ms=round(elapsed, 3),
                )
            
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

            do_save = self.auto_save if save is None else bool(save)
            if do_save:
                self._save_bundle_if_needed(bundle, force=save is True)

            self._stats["score_calls"] += 1
            elapsed = (time.perf_counter() - t0) * 1000.0

            return OrgScoreBundle(
                org_id        = oid,
                anomaly       = a_score,
                surge         = s_score,
                anomaly_learn = a_learn,
                surge_learn   = s_learn,
                processing_ms = round(elapsed, 3),
            )

    def score_only(self, org_id: str, features: Mapping[str, Any]) -> OrgScoreBundle:
        return self.score_and_learn(org_id, features, learn=False, save=False)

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
    # Save / flush
    # ------------------------------------------------------------------

    def _save_bundle_if_needed(
        self, bundle: OrgModels, *, force: bool = False
    ) -> None:
        if self._disk_model_superseded(bundle.org_id, bundle):
            logger.info(
                "Skipping save for superseded in-memory model org=%s",
                bundle.org_id,
            )
            with self._global:
                if self._orgs.get(bundle.org_id) is bundle:
                    self._orgs.pop(bundle.org_id, None)
            return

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
                    bundle.org_id, model.kind, exc,
                )
        
        # Step 80: Behavior artifacts are owned by the training/publish flow
        # (app.training.behavior_training). The registry never learns behavior
        # online, so it must never write behavior artifacts — doing so could
        # overwrite a validated model with an untrained in-memory detector.
        if saved_any:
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

    # ------------------------------------------------------------------
    # Eviction (Step 66: LRU with bounded cache)
    # ------------------------------------------------------------------

    def _maybe_evict_lru(self) -> None:
        """
        Evict least recently used orgs if cache exceeds max size.
        Caller must hold _global lock.
        
        Step 66: LRU eviction using OrderedDict.
        """
        while len(self._orgs) > self.max_orgs_in_memory:
            # Evict least recently used (first in OrderedDict)
            if not self._orgs:
                break
            oid = next(iter(self._orgs))
            self._evict_one_unlocked(oid)

    def _evict_one_unlocked(self, org_id: str) -> None:
        bundle = self._orgs.get(org_id)
        if bundle is None:
            return
        if not self._disk_model_superseded(org_id, bundle):
            try:
                self.store.save(bundle.anomaly, force=True)
                self.store.save(bundle.surge,   force=True)
                self._stats["saves"] += 2
            except Exception as exc:
                logger.warning("evict save failed org=%s: %s", org_id, exc)
        self._orgs.pop(org_id, None)
        self._stats["evictions"] += 1
        logger.info("Evicted org models from memory org=%s", org_id)

    def evict_org(self, org_id: str, *, save: bool = True) -> bool:
        oid = (org_id or "unknown").strip() or "unknown"
        with self._org_lock(oid):
            with self._global:
                if oid not in self._orgs:
                    return False
                if save:
                    b = self._orgs[oid]
                    if not self._disk_model_superseded(oid, b):
                        try:
                            self.store.save(b.anomaly, force=True)
                            self.store.save(b.surge,   force=True)
                            # Behavior artifacts are persisted by the training flow only.
                        except Exception as exc:
                            logger.warning("evict_org save: %s", exc)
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
        missing or not ready.

        Args:
            org_id: Organization identifier

        Returns:
            BehaviorDetector if available and ready, None otherwise
        """
        oid = (org_id or "unknown").strip() or "unknown"

        bundle = self.get_or_create(oid)
        if bundle is not None and bundle.behavior is not None:
            return bundle.behavior

        with self._org_lock(oid):
            with self._global:
                cached = self._behavior_only.get(oid)
            if cached is not None:
                return cached

            behavior = self._load_behavior_from_disk(oid)
            if behavior is not None:
                with self._global:
                    self._behavior_only[oid] = behavior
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
            logger.info("Created new behavior detector org=%s", oid)
            return behavior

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
            return {
                **self._stats,
                "loaded_orgs":    len(self._orgs),
                "closed":         self._closed,
                "store":          str(self.store.root),
            }

    def reset_org(self, org_id: str, *, delete_disk: bool = False) -> bool:
        """Drop in-memory models; optionally wipe disk."""
        oid = (org_id or "unknown").strip() or "unknown"
        with self._org_lock(oid):
            with self._global:
                self._orgs.pop(oid, None)
                self._behavior_only.pop(oid, None)
            if delete_disk:
                self.store.delete(oid)
            return True

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    def close(self) -> None:
        """Save all and stop accepting work."""
        if self._closed:
            return
        logger.info(
            "ModelRegistry shutting down — flushing %s orgs", len(self._orgs)
        )
        try:
            self.save_all(force=True)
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
    "get_registry",
    "init_registry",
    "close_registry",
]