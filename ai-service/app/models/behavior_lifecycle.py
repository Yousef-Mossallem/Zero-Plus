# app/models/behavior_lifecycle.py
# ============================================================
# Zero Plus — AI Service
# Behavior Model Lifecycle and Rollout Management
#
# Purpose:
#   Separate training status from deployment/rollout mode.
#   Manage behavior model activation and state transitions.
#
# Design:
#   • Training status: NONE, PENDING, TRAINING, READY, FAILED
#   • Rollout mode: DISABLED, SHADOW, ACTIVE (independent from training)
#   • Per-organization state tracked in Redis
#   • Activation requires validation
# ============================================================

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from enum import Enum
from typing import Any, Dict, Optional

logger = logging.getLogger("zero-plus-ai.behavior_lifecycle")


# =============================================================================
# Enums
# =============================================================================

class BehaviorTrainingStatus(str, Enum):
    """Training status for behavior model (independent from rollout)."""
    NONE = "none"              # No model exists yet
    PENDING = "pending"        # Waiting for minimum samples
    TRAINING = "training"      # Currently training
    READY = "ready"            # Trained and validated
    FAILED = "failed"          # Training or validation failed


class BehaviorRolloutMode(str, Enum):
    """Deployment/rollout mode (independent from training status)."""
    DISABLED = "disabled"      # Model exists but not used
    SHADOW = "shadow"          # Score calculated but not enforced
    ACTIVE = "active"          # Scores participate in decisions


# Minimum eligible REAL observations required before a behavior model may be
# activated. Synthetic/simulation samples never count toward this threshold.
MIN_REAL_SAMPLES_FOR_READY = 100


# =============================================================================
# State dataclass
# =============================================================================

@dataclass
class BehaviorModelState:
    """
    Complete state for one organization's behavior model.
    
    Separates training lifecycle from deployment mode.
    """
    org_id: str
    
    # Training lifecycle
    training_status: BehaviorTrainingStatus = BehaviorTrainingStatus.NONE
    n_samples: int = 0
    last_trained_at: Optional[float] = None
    training_error: Optional[str] = None
    
    # Evaluation
    evaluated: bool = False
    evaluation_passed: bool = False
    evaluation_metrics: Optional[Dict[str, Any]] = None
    evaluated_at: Optional[float] = None
    
    # Rollout mode
    rollout_mode: BehaviorRolloutMode = BehaviorRolloutMode.DISABLED
    activated_at: Optional[float] = None
    deactivated_at: Optional[float] = None
    
    # Metadata
    feature_version: int = 1
    model_version: str = "behavior-v1"
    created_at: float = 0.0
    updated_at: float = 0.0
    
    def __post_init__(self):
        if self.created_at == 0.0:
            self.created_at = time.time()
        if self.updated_at == 0.0:
            self.updated_at = time.time()
    
    def to_dict(self) -> Dict[str, Any]:
        """Serialize to dict for Redis storage."""
        return {
            "org_id": self.org_id,
            "training_status": self.training_status.value,
            "n_samples": self.n_samples,
            "last_trained_at": self.last_trained_at,
            "training_error": self.training_error,
            "evaluated": self.evaluated,
            "evaluation_passed": self.evaluation_passed,
            "evaluation_metrics": self.evaluation_metrics,
            "evaluated_at": self.evaluated_at,
            "rollout_mode": self.rollout_mode.value,
            "activated_at": self.activated_at,
            "deactivated_at": self.deactivated_at,
            "feature_version": self.feature_version,
            "model_version": self.model_version,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
    
    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "BehaviorModelState":
        """Deserialize from Redis dict."""
        return cls(
            org_id=data.get("org_id", "unknown"),
            training_status=BehaviorTrainingStatus(
                data.get("training_status", "none")
            ),
            n_samples=int(data.get("n_samples", 0)),
            last_trained_at=data.get("last_trained_at"),
            training_error=data.get("training_error"),
            evaluated=bool(data.get("evaluated", False)),
            evaluation_passed=bool(data.get("evaluation_passed", False)),
            evaluation_metrics=data.get("evaluation_metrics"),
            evaluated_at=data.get("evaluated_at"),
            rollout_mode=BehaviorRolloutMode(
                data.get("rollout_mode", "disabled")
            ),
            activated_at=data.get("activated_at"),
            deactivated_at=data.get("deactivated_at"),
            feature_version=int(data.get("feature_version", 1)),
            model_version=str(data.get("model_version", "behavior-v1")),
            created_at=float(data.get("created_at", time.time())),
            updated_at=float(data.get("updated_at", time.time())),
        )
    
    def is_ready_for_activation(self) -> tuple[bool, Optional[str]]:
        """
        Check if model meets activation requirements.

        Returns:
            (can_activate, reason_if_not)
        """
        if self.training_status != BehaviorTrainingStatus.READY:
            return False, f"training_status={self.training_status.value}"

        if not self.evaluated:
            return False, "not_evaluated"

        if not self.evaluation_passed:
            return False, "evaluation_failed"

        if self.n_samples < MIN_REAL_SAMPLES_FOR_READY:
            return False, f"insufficient_samples={self.n_samples}"

        return True, None

    def allows_scoring(self) -> bool:
        """
        True when the rollout mode permits producing a behavior score.

        DISABLED produces no score at all. SHADOW and ACTIVE both score; the
        difference is whether the score may influence enforcement, which is
        decided outside this state.
        """
        return self.rollout_mode in (
            BehaviorRolloutMode.SHADOW,
            BehaviorRolloutMode.ACTIVE,
        )
    
    def mark_training_started(self) -> None:
        """Mark training as started."""
        self.training_status = BehaviorTrainingStatus.TRAINING
        self.training_error = None
        self.updated_at = time.time()
    
    def mark_training_completed(self, n_samples: int) -> None:
        """Mark training as completed successfully."""
        self.training_status = BehaviorTrainingStatus.READY
        self.n_samples = n_samples
        self.last_trained_at = time.time()
        self.training_error = None
        self.updated_at = time.time()
    
    def mark_training_failed(self, error: str) -> None:
        """Mark training as failed."""
        self.training_status = BehaviorTrainingStatus.FAILED
        self.training_error = error
        self.updated_at = time.time()
    
    def mark_evaluation_completed(
        self,
        passed: bool,
        metrics: Optional[Dict[str, Any]] = None
    ) -> None:
        """Mark evaluation as completed."""
        self.evaluated = True
        self.evaluation_passed = passed
        self.evaluation_metrics = metrics or {}
        self.evaluated_at = time.time()
        self.updated_at = time.time()
    
    def activate(self) -> tuple[bool, Optional[str]]:
        """
        Attempt to activate the model.
        
        Returns:
            (success, error_reason_if_failed)
        """
        can_activate, reason = self.is_ready_for_activation()
        if not can_activate:
            return False, reason
        
        self.rollout_mode = BehaviorRolloutMode.ACTIVE
        self.activated_at = time.time()
        self.updated_at = time.time()
        return True, None
    
    def set_shadow(self) -> None:
        """Set rollout mode to SHADOW."""
        self.rollout_mode = BehaviorRolloutMode.SHADOW
        self.updated_at = time.time()
    
    def disable(self) -> None:
        """Disable the model (set to DISABLED mode)."""
        if self.rollout_mode == BehaviorRolloutMode.ACTIVE:
            self.deactivated_at = time.time()
        self.rollout_mode = BehaviorRolloutMode.DISABLED
        self.updated_at = time.time()


# =============================================================================
# State manager
# =============================================================================

class BehaviorLifecycleManager:
    """
    Manages behavior model lifecycle and rollout state using Redis.
    
    Thread-safe. Per-organization state tracking.
    """
    
    def __init__(self, redis_client: Any):
        """
        Args:
            redis_client: Redis client instance
        """
        self.redis = redis_client
    
    def _state_key(self, org_id: str) -> str:
        """Redis key for organization's behavior state."""
        return f"zp:behavior:state:{org_id}"
    
    def get_state(self, org_id: str) -> BehaviorModelState:
        """
        Get current state for an organization.

        Returns default state if not found.
        """
        try:
            data = self.redis.get_json(self._state_key(org_id))
            if data:
                return BehaviorModelState.from_dict(data)
        except Exception as exc:
            logger.warning(
                "Failed to load behavior state org=%s: %s",
                org_id, exc
            )

        # Return default state
        return BehaviorModelState(org_id=org_id)

    def try_get_state(self, org_id: str) -> Optional[BehaviorModelState]:
        """
        Like get_state, but returns None when the state cannot be read.

        Callers use this to distinguish "no state stored" (which defaults to
        DISABLED) from "state backend unavailable", instead of silently
        treating an outage as a rollout decision.
        """
        try:
            data = self.redis.get_json(self._state_key(org_id))
        except Exception as exc:
            logger.warning(
                "Failed to load behavior state org=%s: %s",
                org_id, exc
            )
            return None
        if not data:
            return BehaviorModelState(org_id=org_id)
        try:
            return BehaviorModelState.from_dict(data)
        except Exception as exc:
            logger.warning(
                "Malformed behavior state org=%s: %s",
                org_id, exc
            )
            return None
    
    def save_state(self, state: BehaviorModelState) -> bool:
        """
        Save state to Redis.
        
        Returns True on success.
        """
        try:
            state.updated_at = time.time()
            # Enabled rollout state is operational: it must not silently
            # revert to DISABLED just because the key aged out while the
            # organization had no training writes. Only DISABLED state is
            # allowed to expire.
            ttl_sec = (
                86400 * 30
                if state.rollout_mode == BehaviorRolloutMode.DISABLED
                else None
            )
            self.redis.set_json(
                self._state_key(state.org_id),
                state.to_dict(),
                ttl_sec=ttl_sec,
            )
            return True
        except Exception as exc:
            logger.error(
                "Failed to save behavior state org=%s: %s",
                state.org_id, exc
            )
            return False
    
    def mark_training_started(self, org_id: str) -> None:
        """Mark training as started."""
        state = self.get_state(org_id)
        state.mark_training_started()
        self.save_state(state)
    
    def mark_training_completed(self, org_id: str, n_samples: int) -> None:
        """Mark training as completed."""
        state = self.get_state(org_id)
        state.mark_training_completed(n_samples)
        self.save_state(state)
    
    def mark_training_failed(self, org_id: str, error: str) -> None:
        """Mark training as failed."""
        state = self.get_state(org_id)
        state.mark_training_failed(error)
        self.save_state(state)
    
    def mark_evaluation_completed(
        self,
        org_id: str,
        passed: bool,
        metrics: Optional[Dict[str, Any]] = None
    ) -> None:
        """Mark evaluation as completed."""
        state = self.get_state(org_id)
        state.mark_evaluation_completed(passed, metrics)
        self.save_state(state)
    
    def activate(self, org_id: str) -> tuple[bool, Optional[str]]:
        """
        Attempt to activate behavior model for an organization.
        
        Returns:
            (success, error_reason_if_failed)
        """
        state = self.get_state(org_id)
        success, reason = state.activate()
        
        if success:
            self.save_state(state)
            logger.info("Activated behavior model org=%s", org_id)
        else:
            logger.warning(
                "Cannot activate behavior model org=%s reason=%s",
                org_id, reason
            )
        
        return success, reason
    
    def set_shadow(self, org_id: str) -> None:
        """Set rollout mode to SHADOW."""
        state = self.get_state(org_id)
        state.set_shadow()
        self.save_state(state)
        logger.info("Set behavior model to SHADOW org=%s", org_id)
    
    def disable(self, org_id: str) -> None:
        """Disable behavior model."""
        state = self.get_state(org_id)
        state.disable()
        self.save_state(state)
        logger.info("Disabled behavior model org=%s", org_id)


__all__ = [
    "BehaviorTrainingStatus",
    "BehaviorRolloutMode",
    "BehaviorModelState",
    "BehaviorLifecycleManager",
    "MIN_REAL_SAMPLES_FOR_READY",
]
