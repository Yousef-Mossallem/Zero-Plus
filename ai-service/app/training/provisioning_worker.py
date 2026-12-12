# app/training/provisioning_worker.py
# ============================================================
# Zero Plus — AI Service
# Organization Model Provisioning Worker
#
# Process-isolated training worker that provisions and trains
# organization-specific models. Never runs in the API process.
# ============================================================

from __future__ import annotations

import argparse
import logging
import os
import sys
import time
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Optional

from app.config import Settings, get_settings
from app.models.anomaly_detector import build_anomaly_detector
from app.models.traffic_surge_detector import build_traffic_surge_detector
from app.persistence.model_store import ModelStore
from app.persistence.redis_client import RedisClient, ProvisioningStatus
from app.training.initial_training import (
    OrgSize,
    bootstrap_org_models,
    resolve_org_size,
)

logger = logging.getLogger("zero-plus-ai.provisioning-worker")


class ProvisioningStage(str, Enum):
    """Provisioning pipeline stages."""
    REQUESTED = "requested"
    COPYING_TEMPLATE = "copying_template"
    VALIDATING_TEMPLATE = "validating_template"
    TRAINING = "training"
    VALIDATING_RESULT = "validating_result"
    READY = "ready"
    FAILED = "failed"


# The externally visible `status` must stay inside ProvisioningStatus — callers
# (including the backend) reject unknown values. The fine-grained pipeline
# stage is reported separately.
_STAGE_STATUS = {
    ProvisioningStage.REQUESTED: ProvisioningStatus.REQUESTED,
    ProvisioningStage.COPYING_TEMPLATE: ProvisioningStatus.TRAINING,
    ProvisioningStage.VALIDATING_TEMPLATE: ProvisioningStatus.TRAINING,
    ProvisioningStage.TRAINING: ProvisioningStatus.TRAINING,
    ProvisioningStage.VALIDATING_RESULT: ProvisioningStatus.TRAINING,
    ProvisioningStage.READY: ProvisioningStatus.READY,
    ProvisioningStage.FAILED: ProvisioningStatus.FAILED,
}


@dataclass
class ProvisioningContext:
    """Input context for a provisioning operation."""
    org_id: str
    size_profile: str
    lock_token: str
    settings: Settings
    store: ModelStore
    redis: RedisClient
    start_time: float
    force: bool = False


@dataclass
class ProvisioningOutcome:
    """Result of a provisioning operation."""
    success: bool
    org_id: str
    stage: ProvisioningStage
    duration_sec: float
    anomaly_learned: int = 0
    surge_learned: int = 0
    error: Optional[str] = None


def provision_org_models(ctx: ProvisioningContext) -> ProvisioningOutcome:
    """
    Main provisioning orchestration.
    
    Pipeline:
    1. Check if org already has valid models
    2. Copy template if available
    3. Validate copied template
    4. Train/adapt organization-specific model
    5. Validate final result
    6. Mark ready
    
    All stages update Redis state for progress tracking.
    """
    org_id = ctx.org_id
    stage = ProvisioningStage.REQUESTED
    
    try:
        # Stage 1: Check existing models
        logger.info("Checking existing models org=%s", org_id)
        valid, reason = ctx.store.validate_model(org_id)
        if valid and not ctx.force:
            logger.info("Org already has valid model org=%s", org_id)
            elapsed = time.time() - ctx.start_time
            return ProvisioningOutcome(
                success=True,
                org_id=org_id,
                stage=ProvisioningStage.READY,
                duration_sec=elapsed,
            )
        
        # Stage 2: Copy template
        stage = ProvisioningStage.COPYING_TEMPLATE
        _update_stage(ctx, stage)
        
        logger.info("Copying template org=%s size=%s", org_id, ctx.size_profile)
        template_dir = Path(ctx.settings.base_models_dir_resolved) / ctx.size_profile
        
        if template_dir.exists():
            result = ctx.store.provision_from_template(org_id, ctx.size_profile)
            if not result.success:
                if result.reason and "not found" in result.reason.lower():
                    logger.warning("Template not found, will train from scratch: %s", result.reason)
                else:
                    raise RuntimeError(f"Template provisioning failed: {result.reason}")
            elif not result.skipped:
                logger.info("Template copied successfully org=%s", org_id)
        else:
            logger.warning("Template directory does not exist: %s", template_dir)
        
        # Stage 3: Validate template
        stage = ProvisioningStage.VALIDATING_TEMPLATE
        _update_stage(ctx, stage)
        
        # Load or create models
        anomaly = build_anomaly_detector(org_id)
        surge = build_traffic_surge_detector(org_id)
        
        # Try loading from disk
        loaded_anomaly = ctx.store.load_into(anomaly)
        loaded_surge = ctx.store.load_into(surge)
        
        if loaded_anomaly and loaded_surge:
            logger.info("Loaded models from disk org=%s anomaly_n=%s surge_n=%s",
                       org_id, anomaly.n_learned, surge.n_learned)
        else:
            logger.info("No valid template loaded, will train from scratch org=%s", org_id)
        
        # Stage 4: Training
        stage = ProvisioningStage.TRAINING
        _update_stage(ctx, stage)
        
        logger.info("Starting training org=%s size=%s", org_id, ctx.size_profile)
        training_result = bootstrap_org_models(
            anomaly,
            surge,
            org_id=org_id,
            size=ctx.size_profile,
            settings=ctx.settings,
            skip_if_ready=not ctx.force,
            min_learned_to_skip=50,
            extra_samples=0,
        )
        
        logger.info("Training complete org=%s samples=%s anomaly_n=%s surge_n=%s",
                   org_id,
                   training_result.samples_fed,
                   training_result.anomaly_learned,
                   training_result.surge_learned)
        
        # Stage 5: Persist models
        stage = ProvisioningStage.VALIDATING_RESULT
        _update_stage(ctx, stage)

        if not _owns_lock(ctx):
            raise RuntimeError("provisioning lock was lost before persisting the model")

        logger.info("Persisting models org=%s", org_id)
        ctx.store.save(anomaly, force=True)
        ctx.store.save(surge, force=True)
        
        # Stage 6: Final validation
        valid, reason = ctx.store.validate_model(org_id)
        if not valid:
            raise RuntimeError(f"Post-training validation failed: {reason}")
        
        # Mark ready
        stage = ProvisioningStage.READY
        _update_stage(ctx, stage)
        
        elapsed = time.time() - ctx.start_time
        logger.info("Provisioning complete org=%s duration=%.1fs", org_id, elapsed)
        
        return ProvisioningOutcome(
            success=True,
            org_id=org_id,
            stage=ProvisioningStage.READY,
            duration_sec=elapsed,
            anomaly_learned=training_result.anomaly_learned,
            surge_learned=training_result.surge_learned,
        )
        
    except Exception as exc:
        elapsed = time.time() - ctx.start_time
        error_msg = str(exc)
        logger.exception("Provisioning failed org=%s stage=%s: %s", org_id, stage.value, error_msg)
        
        # Sanitize error message (remove any potential sensitive info)
        safe_error = error_msg[:200] if error_msg else "unknown error"
        
        return ProvisioningOutcome(
            success=False,
            org_id=org_id,
            stage=ProvisioningStage.FAILED,
            duration_sec=elapsed,
            error=safe_error,
        )


def _owns_lock(ctx: ProvisioningContext) -> bool:
    """True while this worker still owns the org provisioning lock."""
    try:
        return ctx.redis.owns_provisioning_lock(ctx.org_id, ctx.lock_token)
    except Exception as exc:
        logger.warning("Lock ownership check failed org=%s: %s", ctx.org_id, exc)
        return False


def _update_stage(
    ctx: ProvisioningContext,
    stage: ProvisioningStage,
    *,
    error: Optional[str] = None,
) -> None:
    """
    Update Redis with the current provisioning stage.

    Writes are skipped when the lock is no longer owned by this worker, so a
    stale worker can never overwrite a newer provisioning attempt.
    """
    try:
        if not _owns_lock(ctx):
            logger.warning(
                "Provisioning lock lost org=%s — skipping stage update to %s",
                ctx.org_id, stage.value,
            )
            return
        ctx.redis.set_provisioning_state(
            ctx.org_id,
            _STAGE_STATUS[stage],
            stage=stage.value,
            error=error,
        )
        logger.debug("Updated stage org=%s stage=%s", ctx.org_id, stage.value)
    except Exception as exc:
        logger.warning("Failed to update stage org=%s: %s", ctx.org_id, exc)


def run_worker(org_id: str, size_profile: str, lock_token: str, force: bool = False) -> int:
    """
    Worker entry point - runs in a separate process.

    Returns:
        0 on success
        1 on failure
    """
    # Initialize environment
    settings = get_settings()

    # Setup logging
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        handlers=[logging.StreamHandler(sys.stdout)],
    )

    logger.info("Provisioning worker started org=%s size=%s force=%s pid=%s",
               org_id, size_profile, force, os.getpid())

    start_time = time.time()

    # Initialize infrastructure
    store = ModelStore(settings=settings)
    redis = RedisClient(settings=settings)

    if not redis.connect():
        logger.error("Cannot connect to Redis, aborting")
        return 1

    ctx: Optional[ProvisioningContext] = None

    try:
        ctx = ProvisioningContext(
            org_id=org_id,
            size_profile=size_profile,
            lock_token=lock_token,
            settings=settings,
            store=store,
            redis=redis,
            start_time=start_time,
            force=force,
        )

        outcome = provision_org_models(ctx)

        # Update final state in Redis
        if outcome.success:
            _update_stage(ctx, ProvisioningStage.READY)
            logger.info("Worker completed successfully org=%s duration=%.1fs",
                       org_id, outcome.duration_sec)
            return 0
        else:
            _update_stage(ctx, ProvisioningStage.FAILED, error=outcome.error)
            logger.error("Worker failed org=%s error=%s", org_id, outcome.error)
            return 1

    except Exception as exc:
        logger.exception("Worker crashed org=%s: %s", org_id, exc)
        if ctx is not None:
            try:
                _update_stage(
                    ctx,
                    ProvisioningStage.FAILED,
                    error="provisioning worker crashed",
                )
            except Exception:
                pass
        return 1

    finally:
        # Release lock
        try:
            released = redis.release_provisioning_lock(org_id, lock_token)
            if released:
                logger.info("Lock released org=%s", org_id)
            else:
                logger.warning("Could not release lock org=%s (may have expired)", org_id)
        except Exception as exc:
            logger.warning("Error releasing lock org=%s: %s", org_id, exc)

        redis.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Zero Plus provisioning worker")
    parser.add_argument("--org", required=True, help="Organization ID")
    parser.add_argument("--size", required=True, choices=["small", "medium", "large"],
                       help="Organization size profile")
    parser.add_argument("--token", required=True, help="Lock token")
    parser.add_argument("--force", action="store_true",
                       help="Retrain even when a valid model already exists")

    args = parser.parse_args()

    exit_code = run_worker(args.org, args.size, args.token, force=args.force)
    sys.exit(exit_code)


__all__ = [
    "ProvisioningStage",
    "ProvisioningContext",
    "ProvisioningOutcome",
    "provision_org_models",
    "run_worker",
]
