# app/models/behavior_detector.py
# ============================================================
# Zero Plus — AI Service
# Step 80 — Independent Behavior Anomaly Detector
#
# Purpose:
#   Detect anomalous user behavior patterns using behavior features.
#   Independent from existing anomaly/surge detectors.
#   Per-organization isolated models.
#
# Design:
#   • Uses River's online learning (HalfSpaceTrees for anomaly detection)
#   • Fixed feature vector from behavior_features.py
#   • Per-organization model artifacts
#   • Safe persistence with atomic writes
#   • Handles missing/corrupted/incompatible artifacts safely
#   • Never shares training data between organizations
# ============================================================

from __future__ import annotations

import hashlib
import json
import logging
import pickle
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

from river import anomaly

from app.features.behavior_features import (
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    BEHAVIOR_VECTOR_LENGTH,
    normalize_behavior_vector,
    validate_behavior_vector,
)
from app.models.base_model import FeatureDict, ModelKind, ModelState

logger = logging.getLogger("zero-plus-ai.behavior")

# Input scaling markers stored in serialized artifacts.
#   minmax01_v1: raw clamped vector -> [0, 1] using FEATURE_BOUNDS (current)
#   raw_v0:      legacy artifacts trained on raw values; loaded without scaling
#                so an old artifact keeps behaving the way it was trained.
INPUT_SCALING_MINMAX01 = "minmax01_v1"
INPUT_SCALING_RAW_V0 = "raw_v0"
_VALID_INPUT_SCALINGS = (INPUT_SCALING_MINMAX01, INPUT_SCALING_RAW_V0)


def stable_seed(value: str) -> int:
    """
    Deterministic 31-bit seed derived from a string.

    Python's built-in hash() for str is salted per process (PYTHONHASHSEED),
    so it must never be used for reproducible model seeding.
    """
    digest = hashlib.sha256(str(value).encode("utf-8")).hexdigest()
    return int(digest[:16], 16) % 2**31


# =============================================================================
# Behavior Detector
# =============================================================================

@dataclass
class BehaviorScoreResult:
    """Result from behavior anomaly detection."""
    score: float  # 0.0 = normal, 1.0 = highly anomalous
    confidence: float  # 0.0 to 1.0
    ready: bool  # Model is trained and ready
    org_id: str
    model_version: str
    details: Optional[Dict[str, Any]] = None
    
    def to_dict(self) -> Dict[str, Any]:
        return {
            "score": self.score,
            "confidence": self.confidence,
            "ready": self.ready,
            "org_id": self.org_id,
            "model_version": self.model_version,
            "details": self.details or {},
        }


@dataclass
class BehaviorLearnResult:
    """Result from learning one behavior sample."""
    learned: bool
    n_learned: int
    details: Optional[Dict[str, Any]] = None
    
    def to_dict(self) -> Dict[str, Any]:
        return {
            "learned": self.learned,
            "n_learned": self.n_learned,
            "details": self.details or {},
        }


class BehaviorDetector:
    """
    Independent behavior anomaly detector using behavior features.
    
    Per-organization model that learns normal user behavior patterns
    and detects deviations.
    
    Design:
        • Uses River's HalfSpaceTrees (memory-efficient, online)
        • Expects fixed-length vector from behavior_features.py
        • Minimum samples required before model is considered ready
        • Atomic saves to prevent corruption
        • Version tracking for compatibility
    """
    
    MIN_SAMPLES_FOR_READY = 50  # Minimum clean samples before model is ready
    
    def __init__(
        self,
        org_id: str,
        *,
        n_trees: int = 15,
        height: int = 10,
        window_size: int = 50,
        seed: Optional[int] = None,
        input_scaling: str = INPUT_SCALING_MINMAX01,
    ):
        """
        Initialize behavior detector for one organization.
        
        Args:
            org_id: Organization identifier (tenant isolation)
            n_trees: Number of trees in forest (more = better accuracy, more memory)
            height: Max tree depth
            window_size: Sliding window size for samples
            seed: Random seed for reproducibility (None = random)
            input_scaling: Input preprocessing contract stored with the artifact
        """
        if input_scaling not in _VALID_INPUT_SCALINGS:
            raise ValueError(f"Unsupported behavior input_scaling: {input_scaling}")

        self.org_id = org_id
        self.kind = ModelKind.BEHAVIOR
        self.state = ModelState.NEW  # Correct enum value
        self.input_scaling = input_scaling
        
        # Model hyperparameters
        self.n_trees = n_trees
        self.height = height
        self.window_size = window_size
        self.seed = seed if seed is not None else stable_seed(org_id)
        
        # River model - HalfSpaceTrees (good for high-dimensional data)
        self.model = anomaly.HalfSpaceTrees(
            n_trees=self.n_trees,
            height=self.height,
            window_size=self.window_size,
            seed=self.seed,
        )
        
        # Metadata
        self.n_learned = 0
        self.feature_version = BEHAVIOR_FEATURE_SCHEMA_VERSION
        self.feature_length = BEHAVIOR_VECTOR_LENGTH
        self.created_at = time.time()
        self.last_learn_at: Optional[float] = None
        self.model_version = f"behavior-v{self.feature_version}"

    def _prepare_vector(self, vector: List[float]) -> List[float]:
        """
        Convert a validated raw behavior vector to the model input range.

        HalfSpaceTrees partitions every feature over [0, 1]; production vectors
        carry raw feature units, so they must be scaled once here (never in
        behavior_dict_to_vector and never again in callers).
        """
        if self.input_scaling == INPUT_SCALING_MINMAX01:
            return normalize_behavior_vector(vector)
        return [float(v) for v in vector]
    
    def score_one(self, vector: List[float]) -> BehaviorScoreResult:
        """
        Score a single behavior vector for anomaly.
        
        Args:
            vector: Fixed-length behavior feature vector
        
        Returns:
            BehaviorScoreResult with score 0..1
        """
        if not validate_behavior_vector(vector):
            logger.warning("Invalid behavior vector org=%s", self.org_id)
            return BehaviorScoreResult(
                score=0.0,
                confidence=0.0,
                ready=False,
                org_id=self.org_id,
                model_version=self.model_version,
                details={"error": "invalid_vector"},
            )
        
        ready = self.is_ready()
        
        try:
            # Normalize once, then convert to dict for River ({index: value})
            x_dict = {i: v for i, v in enumerate(self._prepare_vector(vector))}
            
            # Score returns 0 (normal) to 1 (anomalous)
            raw_score = self.model.score_one(x_dict)
            
            # Clamp to [0, 1]
            score = max(0.0, min(1.0, float(raw_score)))
            
            # Confidence increases with more training samples
            confidence = min(1.0, self.n_learned / (self.MIN_SAMPLES_FOR_READY * 2))
            
            return BehaviorScoreResult(
                score=score,
                confidence=confidence,
                ready=ready,
                org_id=self.org_id,
                model_version=self.model_version,
            )
        
        except Exception as exc:
            logger.exception("Behavior score_one failed org=%s: %s", self.org_id, exc)
            return BehaviorScoreResult(
                score=0.0,
                confidence=0.0,
                ready=False,
                org_id=self.org_id,
                model_version=self.model_version,
                details={"error": str(exc)},
            )
    
    def learn_one(self, vector: List[float]) -> BehaviorLearnResult:
        """
        Learn from one behavior vector.
        
        Args:
            vector: Fixed-length behavior feature vector (from clean/normal samples)
        
        Returns:
            BehaviorLearnResult
        """
        if not validate_behavior_vector(vector):
            logger.warning("Cannot learn from invalid vector org=%s", self.org_id)
            return BehaviorLearnResult(
                learned=False,
                n_learned=self.n_learned,
                details={"error": "invalid_vector"},
            )
        
        try:
            # Normalize once (same transform as score_one), then convert to dict
            x_dict = {i: v for i, v in enumerate(self._prepare_vector(vector))}
            
            # Learn (online update)
            self.model.learn_one(x_dict)
            
            self.n_learned += 1
            self.last_learn_at = time.time()
            
            # Update state if ready
            if self.is_ready():
                self.state = ModelState.READY
            
            return BehaviorLearnResult(
                learned=True,
                n_learned=self.n_learned,
            )
        
        except Exception as exc:
            logger.exception("Behavior learn_one failed org=%s: %s", self.org_id, exc)
            return BehaviorLearnResult(
                learned=False,
                n_learned=self.n_learned,
                details={"error": str(exc)},
            )
    
    def score_and_learn(
        self, vector: List[float]
    ) -> tuple[BehaviorScoreResult, BehaviorLearnResult]:
        """
        Score then learn from one vector (typical online learning pattern).
        
        Args:
            vector: Behavior feature vector
        
        Returns:
            (BehaviorScoreResult, BehaviorLearnResult)
        """
        score_result = self.score_one(vector)
        learn_result = self.learn_one(vector)
        return score_result, learn_result
    
    def is_ready(self) -> bool:
        """
        Check if model has enough samples to be considered ready.

        HalfSpaceTrees returns 0 until its first window is complete, so a
        model is only usable once n_learned >= window_size as well.
        """
        return self.n_learned >= max(self.MIN_SAMPLES_FOR_READY, self.window_size)
    
    def info(self) -> Dict[str, Any]:
        """Return model metadata for introspection."""
        return {
            "org_id": self.org_id,
            "kind": self.kind.value,
            "state": self.state.value,
            "n_learned": self.n_learned,
            "ready": self.is_ready(),
            "feature_version": self.feature_version,
            "feature_length": self.feature_length,
            "model_version": self.model_version,
            "input_scaling": self.input_scaling,
            "n_trees": self.n_trees,
            "height": self.height,
            "window_size": self.window_size,
            "created_at": self.created_at,
            "last_learn_at": self.last_learn_at,
        }
    
    def to_dict(self) -> Dict[str, Any]:
        """
        Serialize model to dict for persistence.
        
        Includes both metadata and the pickled River model.
        """
        return {
            "org_id": self.org_id,
            "kind": self.kind.value,
            "state": self.state.value,
            "n_learned": self.n_learned,
            "feature_version": self.feature_version,
            "feature_length": self.feature_length,
            "model_version": self.model_version,
            "input_scaling": self.input_scaling,
            "n_trees": self.n_trees,
            "height": self.height,
            "window_size": self.window_size,
            "seed": self.seed,
            "created_at": self.created_at,
            "last_learn_at": self.last_learn_at,
            "model_pickle": pickle.dumps(self.model),
        }
    
    @classmethod
    def from_dict(
        cls,
        data: Dict[str, Any],
        *,
        expected_org_id: Optional[str] = None,
    ) -> "BehaviorDetector":
        """
        Deserialize model from dict.

        Args:
            data: Serialized model dict
            expected_org_id: When provided, the artifact must belong to this
                organization or a ValueError is raised. This prevents a
                misplaced or swapped artifact from being served to another
                tenant.

        Returns:
            BehaviorDetector instance

        Raises:
            ValueError: If data is invalid, incompatible, or owned by another org
        """
        org_id = data.get("org_id")
        if not org_id:
            raise ValueError("Missing org_id in serialized data")

        if expected_org_id is not None and str(org_id) != str(expected_org_id):
            raise ValueError(
                f"Behavior artifact org mismatch: artifact={org_id} expected={expected_org_id}"
            )
        
        # Check version compatibility
        saved_version = data.get("feature_version")
        if saved_version != BEHAVIOR_FEATURE_SCHEMA_VERSION:
            raise ValueError(
                f"Incompatible feature version: saved={saved_version} "
                f"current={BEHAVIOR_FEATURE_SCHEMA_VERSION}"
            )
        
        # Create instance
        input_scaling = data.get("input_scaling") or INPUT_SCALING_RAW_V0
        if input_scaling not in _VALID_INPUT_SCALINGS:
            raise ValueError(f"Unsupported behavior input_scaling: {input_scaling}")

        detector = cls(
            org_id=org_id,
            n_trees=data.get("n_trees", 15),
            height=data.get("height", 10),
            window_size=data.get("window_size", 50),
            seed=data.get("seed"),
            input_scaling=input_scaling,
        )
        
        # Restore metadata
        detector.n_learned = data.get("n_learned", 0)
        detector.created_at = data.get("created_at", time.time())
        detector.last_learn_at = data.get("last_learn_at")
        
        # Restore River model
        model_pickle = data.get("model_pickle")
        if model_pickle:
            try:
                detector.model = pickle.loads(model_pickle)
            except Exception as exc:
                logger.error("Failed to unpickle behavior model org=%s: %s", org_id, exc)
                raise ValueError(f"Failed to restore model: {exc}")
        
        # Update state
        if detector.is_ready():
            detector.state = ModelState.READY
        
        return detector


# =============================================================================
# Factory
# =============================================================================

def build_behavior_detector(org_id: str, **kwargs: Any) -> BehaviorDetector:
    """
    Build a new behavior detector for an organization.
    
    Args:
        org_id: Organization identifier
        **kwargs: Hyperparameters (n_trees, height, window_size, seed)
    
    Returns:
        BehaviorDetector instance
    """
    return BehaviorDetector(org_id, **kwargs)


__all__ = [
    "BehaviorDetector",
    "BehaviorScoreResult",
    "BehaviorLearnResult",
    "build_behavior_detector",
    "stable_seed",
    "INPUT_SCALING_MINMAX01",
    "INPUT_SCALING_RAW_V0",
]
