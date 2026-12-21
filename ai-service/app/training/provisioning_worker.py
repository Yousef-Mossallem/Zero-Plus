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
import shutil
import sys
import tempfile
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
    traffic: bool = False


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
    samples_used: int = 0
    model_version: Optional[int] = None


def _train_on_traffic(ctx: ProvisioningContext, anomaly, surge) -> int:
    """
    Replay the traffic samples collected for this organization.

    Returns the number of samples that were actually learned. A malformed
    sample is skipped and logged; it never aborts the training run.
    """
    from app.training.traffic_collector import read_samples

    samples = read_samples(ctx.redis, ctx.org_id)
    if not samples:
        logger.info("No collected traffic samples org=%s", ctx.org_id)
        return 0

    fed = 0
    skipped = 0
    for sample in samples:
        try:
            anomaly.score_and_learn(sample)
            surge.score_and_learn(sample)
            fed += 1
        except Exception as exc:
            skipped += 1
            logger.warning("Traffic sample rejected org=%s: %s", ctx.org_id, exc)

    logger.info(
        "Traffic replay org=%s learned=%s skipped=%s", ctx.org_id, fed, skipped
    )
    return fed


# The files that make up the servable model. A retraining run snapshots them so
# a failed save/validation can restore the artifact the service was serving.
_MODEL_ARTIFACTS = (
    "anomaly.joblib",
    "anomaly.meta.json",
    "surge.joblib",
    "surge.meta.json",
    "_index.json",
)


def _snapshot_model_artifacts(store: ModelStore, org_id: str) -> Optional[Path]:
    """Copy the current model artifacts to a temporary directory, or None."""
    source = store.org_dir(org_id)
    if not source.exists():
        return None

    try:
        backup = Path(tempfile.mkdtemp(prefix="zp-model-backup-"))
    except OSError as exc:
        logger.warning("Could not create model backup dir org=%s: %s", org_id, exc)
        return None

    try:
        for name in _MODEL_ARTIFACTS:
            path = source / name
            if path.exists():
                shutil.copy2(path, backup / name)
        return backup
    except OSError as exc:
        logger.warning("Could not snapshot model artifacts org=%s: %s", org_id, exc)
        shutil.rmtree(backup, ignore_errors=True)
        return None


def _restore_model_artifacts(
    store: ModelStore, org_id: str, backup: Path
) -> None:
    """Best-effort restore of a previous model snapshot after a failed run."""
    target = store.org_dir(org_id)
    try:
        target.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        logger.error("Could not restore model directory org=%s: %s", org_id, exc)
        return

    for name in _MODEL_ARTIFACTS:
        source = backup / name
        destination = target / name
        try:
            if source.exists():
                shutil.copy2(source, destination)
            else:
                destination.unlink(missing_ok=True)
        except OSError as exc:
            logger.error(
                "Could not restore model artifact org=%s file=%s: %s",
                org_id, name, exc,
            )

    logger.warning("Restored previous model artifacts after failed run org=%s", org_id)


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

    With ctx.traffic the run is a retraining: a fresh model is trained on the
    synthetic baseline plus the traffic samples collected for this organization,
    and the artifacts are only replaced once the new model validates.
    """
    org_id = ctx.org_id
    stage = ProvisioningStage.REQUESTED
    traffic_samples_read = 0
    
    try:
        # Stage 1: Check existing models
        logger.info("Checking existing models org=%s", org_id)
        valid, reason = ctx.store.validate_model(org_id)
        if valid and not ctx.force and not ctx.traffic:
            logger.info("Org already has valid model org=%s", org_id)
            _update_stage(ctx, ProvisioningStage.READY)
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
        
        if ctx.traffic:
            # Retraining builds a new model version: the existing artifact stays
            # on disk (and keeps serving) until the new one is saved and validated.
            logger.info("Retraining from collected traffic org=%s", org_id)
        else:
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
            skip_if_ready=not ctx.force and not ctx.traffic,
            min_learned_to_skip=50,
            extra_samples=0,
        )

        if ctx.traffic:
            traffic_samples_read = _train_on_traffic(ctx, anomaly, surge)
        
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

        # Retraining must not destroy the model that is currently serving if the
        # new artifact cannot be written or validated. Keep a snapshot of the
        # servable files and put it back on any failure below.
        backup_dir: Optional[Path] = None
        if ctx.traffic:
            backup_dir = _snapshot_model_artifacts(ctx.store, org_id)
            if backup_dir is None:
                logger.warning(
                    "No model snapshot is available org=%s; a persist failure "
                    "cannot be rolled back",
                    org_id,
                )

        try:
            if not ctx.store.save(anomaly, force=True):
                raise RuntimeError("Failed to persist the anomaly model")
            if not ctx.store.save(surge, force=True):
                raise RuntimeError("Failed to persist the surge model")

            # Stage 6: Final validation
            valid, reason = ctx.store.validate_model(org_id)
            if not valid:
                raise RuntimeError(f"Post-training validation failed: {reason}")
        except Exception:
            if backup_dir is not None:
                _restore_model_artifacts(ctx.store, org_id, backup_dir)
            raise
        finally:
            if backup_dir is not None:
                shutil.rmtree(backup_dir, ignore_errors=True)

        model_version = ctx.store.record_training_run(
            org_id,
            source="traffic" if ctx.traffic else "bootstrap",
            samples_used=training_result.samples_fed + traffic_samples_read,
            size_profile=ctx.size_profile,
        )
        if model_version is None:
            # The model itself is valid; only the version bookkeeping failed.
            # Do not fail the run (that would discard a usable model), but make
            # the degradation visible in the logs.
            logger.warning(
                "Model persisted but training-run version could not be recorded org=%s",
                org_id,
            )

        if ctx.traffic and traffic_samples_read:
            from app.training.traffic_collector import consume_samples
            consume_samples(ctx.redis, org_id, traffic_samples_read)
        
        # Mark ready
        stage = ProvisioningStage.READY
        _update_stage(ctx, stage)
        
        elapsed = time.time() - ctx.start_time
        logger.info("Provisioning complete org=%s duration=%.1fs version=%s",
                    org_id, elapsed, model_version)
        
        return ProvisioningOutcome(
            success=True,
            org_id=org_id,
            stage=ProvisioningStage.READY,
            duration_sec=elapsed,
            anomaly_learned=training_result.anomaly_learned,
            surge_learned=training_result.surge_learned,
            samples_used=training_result.samples_fed + traffic_samples_read,
            model_version=model_version,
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


def run_worker(org_id: str, size_profile: str, lock_token: str, force: bool = False,
               traffic: bool = False) -> int:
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

    logger.info("Provisioning worker started org=%s size=%s force=%s traffic=%s pid=%s",
               org_id, size_profile, force, traffic, os.getpid())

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
            traffic=traffic,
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
    parser.add_argument("--traffic", action="store_true",
                       help="Train on the traffic samples collected for this organization")

    args = parser.parse_args()

    exit_code = run_worker(
        args.org, args.size, args.token, force=args.force, traffic=args.traffic
    )
    sys.exit(exit_code)


__all__ = [
    "ProvisioningStage",
    "ProvisioningContext",
    "ProvisioningOutcome",
    "provision_org_models",
    "run_worker",
]
