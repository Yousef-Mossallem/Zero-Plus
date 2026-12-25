# app/api/admin.py
# ============================================================
# FALVEX — AI Service
# Admin Provisioning API (Step 69)
#
# Authenticated endpoints for managing organization provisioning.
# All endpoints require a valid admin API key.
#
# This module is the ONLY dispatcher of provisioning workers: the model
# registry never starts provisioning on its own.
# ============================================================

from __future__ import annotations

import logging
import re
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, ConfigDict, Field

from app.config import Settings, get_settings
from app.models.behavior_lifecycle import MIN_REAL_SAMPLES_FOR_READY
from app.persistence.redis_client import ProvisioningStatus, get_redis

logger = logging.getLogger("falvex-ai.admin")

router = APIRouter(prefix="/admin", tags=["admin"])

# Organization ids end up in Redis keys, filesystem paths and worker argv.
_ORG_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

_ACTIVE_STATUSES = (
    ProvisioningStatus.REQUESTED.value,
    ProvisioningStatus.TRAINING.value,
)

_KNOWN_STATUSES = {s.value for s in ProvisioningStatus}


# =============================================================================
# Schemas
# =============================================================================

class ProvisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    org_id: str = Field(..., min_length=1, max_length=128)
    size: str = Field(default="medium", pattern="^(small|medium|large)$")


class ProvisionResponse(BaseModel):
    org_id: str
    status: str
    message: str
    size: Optional[str] = None


class StatusResponse(BaseModel):
    org_id: str
    status: str
    model_ready: bool
    size: Optional[str] = None
    attempts: int = 0
    updated_at: Optional[float] = None
    error: Optional[str] = None
    stage: Optional[str] = None
    model_version: Optional[int] = None
    trained_at: Optional[float] = None
    training_source: Optional[str] = None


class ActiveProvisioningResponse(BaseModel):
    org_ids: list[str]


class RetrainResponse(BaseModel):
    org_id: str
    status: str
    message: str


class BehaviorStatusResponse(BaseModel):
    org_id: str
    training_status: str
    rollout_mode: str
    n_samples: int
    evaluated: bool
    evaluation_passed: bool
    evaluation_metrics: Optional[Dict[str, Any]] = None
    model_ready: bool
    model_version: str
    pending_samples: int = 0
    # Threshold actually enforced by the training worker for this deployment.
    # Exposed so callers can confirm sample eligibility without duplicating
    # (and drifting from) the AI-side constant.
    min_samples: int = MIN_REAL_SAMPLES_FOR_READY
    last_trained_at: Optional[float] = None
    training_error: Optional[str] = None


class BehaviorRolloutRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: str = Field(..., pattern="^(disabled|shadow|active)$")


class BehaviorRolloutResponse(BaseModel):
    org_id: str
    rollout_mode: str
    success: bool
    reason: Optional[str] = None
    message: str


class BehaviorTrainResponse(BaseModel):
    org_id: str
    status: str
    message: str
    outcome: Optional[Dict[str, Any]] = None


# =============================================================================
# Auth dependency
# =============================================================================

def _verify_admin_key(request: Request, settings: Settings = Depends(get_settings)) -> None:
    admin_key = (settings.admin_api_key or "").strip()
    if not admin_key:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Admin API is not configured",
        )
    provided = (request.headers.get("x-admin-key") or "").strip()
    if not provided:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing admin authentication",
        )
    import hmac as _hmac
    if not _hmac.compare_digest(provided.encode("utf-8"), admin_key.encode("utf-8")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid admin credentials",
        )


# =============================================================================
# Helpers
# =============================================================================

_VALID_SIZES = {"small", "medium", "large"}


def _validate_org_id(raw: str) -> str:
    org_id = (raw or "").strip()
    if not _ORG_ID_PATTERN.fullmatch(org_id):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Invalid organization identifier",
        )
    return org_id


def _normalize_status(raw: Optional[str]) -> str:
    """
    Map a stored status onto the documented provisioning status set.

    Older states may still hold fine-grained pipeline stage names; those are
    reported as `training` so callers never receive an unknown status.
    """
    value = (raw or "").strip().lower()
    if value in _KNOWN_STATUSES:
        return value
    try:
        from app.training.provisioning_worker import ProvisioningStage
        if value in {stage.value for stage in ProvisioningStage}:
            return ProvisioningStatus.TRAINING.value
    except Exception:
        pass
    return "unknown"


def _get_provisioning_state(org_id: str) -> Optional[Dict[str, Any]]:
    try:
        redis = get_redis()
        return redis.get_provisioning_state(org_id)
    except Exception:
        return None


def _org_model_ready(org_id: str) -> bool:
    """
    Side-effect free readiness check.

    Deliberately does NOT go through the model registry: loading a bundle there
    is a cache mutation, and provisioning must never be triggered by a read.
    """
    try:
        from app.persistence.model_store import get_model_store
        valid, _ = get_model_store().validate_model(org_id)
        return valid
    except Exception:
        return False


def _org_model_index(org_id: str) -> Dict[str, Any]:
    """Side-effect free read of the organization model index (version, size…)."""
    try:
        from app.persistence.model_store import get_model_store
        index = get_model_store().read_index(org_id)
        return index if isinstance(index, dict) else {}
    except Exception:
        return {}


def _org_size_profile(org_id: str, fallback: str) -> str:
    """The size profile this organization was provisioned with."""
    size = str(_org_model_index(org_id).get("size_profile") or "").strip().lower()
    return size if size in _VALID_SIZES else fallback


def _provisioning_active(org_id: str) -> Optional[str]:
    """
    Return the status of a provisioning run that is genuinely in flight.

    A state alone is not enough: an interrupted run leaves `requested` or
    `training` behind forever. The lock is the real liveness signal.
    """
    try:
        redis = get_redis()
        state = redis.get_provisioning_state(org_id) or {}
        status_value = state.get("status", "")
        if status_value in _ACTIVE_STATUSES and redis.provisioning_lock_held(org_id):
            return status_value
        return None
    except Exception:
        return None


# =============================================================================
# POST /admin/provision — trigger organization provisioning
# =============================================================================

@router.post("/provision", response_model=ProvisionResponse, status_code=status.HTTP_202_ACCEPTED)
async def provision_org(
    body: ProvisionRequest,
    _auth: None = Depends(_verify_admin_key),
    settings: Settings = Depends(get_settings),
) -> ProvisionResponse:
    org_id = _validate_org_id(body.org_id)
    size = body.size.strip().lower()

    if size not in _VALID_SIZES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid size profile: {size}. Must be one of: small, medium, large",
        )

    # Case 1: Model already ready — idempotent, no work started
    if _org_model_ready(org_id):
        return ProvisionResponse(
            org_id=org_id,
            status="ready",
            message="Organization model is already provisioned and ready",
            size=_org_size_profile(org_id, size),
        )

    # Case 2: A worker is genuinely running for this org
    active = _provisioning_active(org_id)
    if active:
        return ProvisionResponse(
            org_id=org_id,
            status=active,
            message="Provisioning is already in progress",
            size=size,
        )

    # Case 3: Dispatch a real worker
    from app.training.initial_training import (
        DISPATCH_ALREADY_RUNNING,
        DISPATCH_SPAWN_FAILED,
        trigger_provisioning_async,
    )

    try:
        dispatch = trigger_provisioning_async(org_id, size, settings=settings)
    except Exception as exc:
        logger.exception("Failed to trigger provisioning org=%s: %s", org_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to initiate provisioning",
        )

    if dispatch.started:
        logger.info("Admin triggered provisioning org=%s size=%s pid=%s",
                    org_id, size, dispatch.pid)
        return ProvisionResponse(
            org_id=org_id,
            status="accepted",
            message="Provisioning has been queued",
            size=size,
        )

    if dispatch.reason == DISPATCH_ALREADY_RUNNING:
        return ProvisionResponse(
            org_id=org_id,
            status=dispatch.status or ProvisioningStatus.REQUESTED.value,
            message="Provisioning is already in progress",
            size=size,
        )

    if dispatch.reason == DISPATCH_SPAWN_FAILED:
        logger.error("Provisioning worker could not be started org=%s", org_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to initiate provisioning",
        )

    logger.warning("Provisioning rejected org=%s reason=%s", org_id, dispatch.reason)
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Provisioning cannot be accepted at this time",
    )


# =============================================================================
# GET /admin/provision/{org_id}/status — provisioning status
# =============================================================================

@router.get("/provision/{org_id}/status", response_model=StatusResponse)
async def provisioning_status(
    org_id: str,
    _auth: None = Depends(_verify_admin_key),
    settings: Settings = Depends(get_settings),
) -> StatusResponse:
    org_id = _validate_org_id(org_id)

    redis = get_redis()
    if not redis.available:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Provisioning status is temporarily unavailable",
        )

    state = _get_provisioning_state(org_id)
    model_ready = _org_model_ready(org_id)
    index = _org_model_index(org_id)

    try:
        model_version = int(index.get("version")) if index.get("version") is not None else None
    except (TypeError, ValueError):
        model_version = None
    if model_version is not None and model_version <= 0:
        model_version = None

    trained_at = index.get("trained_at")
    training_source = index.get("training_source")
    index_size = str(index.get("size_profile") or "").strip().lower()
    state_size = str((state or {}).get("size") or "").strip().lower()
    resolved_size = (
        index_size
        if index_size in _VALID_SIZES
        else (state_size if state_size in _VALID_SIZES else None)
    )

    if state is None:
        return StatusResponse(
            org_id=org_id,
            status="not_started",
            model_ready=model_ready,
            size=resolved_size,
            model_version=model_version,
            trained_at=trained_at if isinstance(trained_at, (int, float)) else None,
            training_source=training_source if isinstance(training_source, str) else None,
        )

    normalized_status = _normalize_status(state.get("status"))
    error_value = state.get("error")
    stage_value = state.get("stage")
    if normalized_status == ProvisioningStatus.READY.value and not model_ready:
        normalized_status = ProvisioningStatus.FAILED.value
        stage_value = "failed"
        error_value = error_value or "provisioned model artifacts are missing or invalid"

    return StatusResponse(
        org_id=org_id,
        status=normalized_status,
        model_ready=model_ready,
        size=resolved_size,
        attempts=state.get("attempts", 0),
        updated_at=state.get("updated_at"),
        error=error_value,
        stage=stage_value,
        model_version=model_version,
        trained_at=trained_at if isinstance(trained_at, (int, float)) else None,
        training_source=training_source if isinstance(training_source, str) else None,
    )


# =============================================================================
# GET /admin/provision/active — organizations with a run genuinely in flight
# =============================================================================

@router.get("/provision/active", response_model=ActiveProvisioningResponse)
async def active_provisioning(
    _auth: None = Depends(_verify_admin_key),
) -> ActiveProvisioningResponse:
    """
    List organizations whose provisioning/retraining run is actually running.

    The backend uses this to notice retraining started by the AI service for an
    organization whose persisted status is already READY.
    """
    redis = get_redis()
    if not redis.available:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Provisioning status is temporarily unavailable",
        )

    client = redis._ensure()
    if client is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Provisioning status is temporarily unavailable",
        )

    org_ids: list[str] = []
    cursor = 0
    while True:
        cursor, keys = client.scan(cursor, match="falvex:prov:lock:*", count=100)
        for key in keys:
            org_id = str(key)[len("falvex:prov:lock:"):]
            if org_id and _provisioning_active(org_id):
                org_ids.append(org_id)
        if cursor == 0:
            break

    return ActiveProvisioningResponse(org_ids=sorted(set(org_ids)))


# =============================================================================
# POST /admin/retrain/{org_id} — manual retraining
# =============================================================================

@router.post("/retrain/{org_id}", response_model=RetrainResponse, status_code=status.HTTP_202_ACCEPTED)
async def retrain_org(
    org_id: str,
    request: Request,
    _auth: None = Depends(_verify_admin_key),
    settings: Settings = Depends(get_settings),
) -> RetrainResponse:
    org_id = _validate_org_id(org_id)
    size = _org_size_profile(org_id, (settings.default_org_size or "medium").strip().lower())

    # Parse optional size from query params
    size_param = request.query_params.get("size", "").strip().lower()
    if size_param:
        if size_param not in _VALID_SIZES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Invalid size: {size_param}. Must be one of: small, medium, large",
            )
        size = size_param

    active = _provisioning_active(org_id)
    if active:
        return RetrainResponse(
            org_id=org_id,
            status="already_training",
            message="Retraining is already in progress for this organization",
        )

    from app.training.initial_training import (
        DISPATCH_ALREADY_RUNNING,
        DISPATCH_SPAWN_FAILED,
        trigger_provisioning_async,
    )

    try:
        dispatch = trigger_provisioning_async(
            org_id, size, settings=settings, force=True, traffic=True
        )
    except Exception as exc:
        logger.exception("Failed to trigger retraining org=%s: %s", org_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to initiate retraining",
        )

    if dispatch.started:
        logger.info("Admin triggered retraining org=%s size=%s pid=%s",
                    org_id, size, dispatch.pid)
        return RetrainResponse(
            org_id=org_id,
            status="accepted",
            message="Retraining has been queued",
        )

    if dispatch.reason == DISPATCH_ALREADY_RUNNING:
        return RetrainResponse(
            org_id=org_id,
            status="already_training",
            message="Retraining is already in progress for this organization",
        )

    if dispatch.reason == DISPATCH_SPAWN_FAILED:
        logger.error("Retraining worker could not be started org=%s", org_id)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to initiate retraining",
        )

    logger.warning("Retraining rejected org=%s reason=%s", org_id, dispatch.reason)
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Retraining cannot be accepted at this time",
    )


# =============================================================================
# Behavior model lifecycle endpoints
# =============================================================================

def _behavior_model_artifact_ready(org_id: str) -> bool:
    try:
        from app.models.base_model import ModelKind
        from app.persistence.model_store import get_model_store

        store = get_model_store()
        return store.model_path(org_id, ModelKind.BEHAVIOR).exists()
    except Exception:
        return False


@router.get(
    "/behavior/{org_id}/status",
    response_model=BehaviorStatusResponse,
    summary="Behavior model lifecycle status for one organization",
)
async def behavior_status(
    org_id: str,
    _auth: None = Depends(_verify_admin_key),
) -> BehaviorStatusResponse:
    org_id = _validate_org_id(org_id)
    try:
        from app.models.behavior_lifecycle import BehaviorLifecycleManager
        from app.training.behavior_collector import pending_behavior_samples
        from app.training.behavior_worker import get_behavior_worker

        redis = get_redis()
        manager = BehaviorLifecycleManager(redis)
        state = manager.get_state(org_id)
        pending = pending_behavior_samples(redis, org_id)
        # Report the threshold the worker actually enforces, not a copy of the
        # constant, so an operator raising the setting sees it here too.
        worker = get_behavior_worker()
        min_samples = (
            int(worker.min_samples) if worker is not None else MIN_REAL_SAMPLES_FOR_READY
        )
    except Exception as exc:
        logger.warning("Behavior status failed org=%s: %s", org_id, exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Behavior lifecycle state unavailable",
        )
    return BehaviorStatusResponse(
        org_id=org_id,
        training_status=state.training_status.value,
        rollout_mode=state.rollout_mode.value,
        n_samples=state.n_samples,
        evaluated=state.evaluated,
        evaluation_passed=state.evaluation_passed,
        evaluation_metrics=state.evaluation_metrics,
        model_ready=_behavior_model_artifact_ready(org_id),
        model_version=state.model_version,
        pending_samples=pending,
        min_samples=min_samples,
        last_trained_at=state.last_trained_at,
        training_error=state.training_error,
    )


@router.post(
    "/behavior/{org_id}/rollout",
    response_model=BehaviorRolloutResponse,
    summary="Change behavior model rollout mode (disabled | shadow | active)",
)
async def behavior_rollout(
    org_id: str,
    body: BehaviorRolloutRequest,
    _auth: None = Depends(_verify_admin_key),
) -> BehaviorRolloutResponse:
    org_id = _validate_org_id(org_id)
    mode = body.mode.strip().lower()
    try:
        from app.models.behavior_lifecycle import BehaviorLifecycleManager

        manager = BehaviorLifecycleManager(get_redis())
    except Exception as exc:
        logger.warning("Behavior rollout init failed org=%s: %s", org_id, exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Behavior lifecycle state unavailable",
        )

    if mode == "disabled":
        manager.disable(org_id)
        state = manager.get_state(org_id)
        return BehaviorRolloutResponse(
            org_id=org_id,
            rollout_mode=state.rollout_mode.value,
            success=True,
            message="Behavior model disabled",
        )
    if mode == "shadow":
        manager.set_shadow(org_id)
        state = manager.get_state(org_id)
        return BehaviorRolloutResponse(
            org_id=org_id,
            rollout_mode=state.rollout_mode.value,
            success=True,
            message="Behavior model set to SHADOW (score exposed, decision unchanged)",
        )

    success, reason = manager.activate(org_id)
    state = manager.get_state(org_id)
    if not success:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Behavior model cannot be activated: {reason}",
        )
    return BehaviorRolloutResponse(
        org_id=org_id,
        rollout_mode=state.rollout_mode.value,
        success=True,
        reason=None,
        message="Behavior model activated",
    )


@router.post(
    "/behavior/{org_id}/train",
    response_model=BehaviorTrainResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Run behavior training once from buffered clean observations",
)
async def behavior_train(
    org_id: str,
    _auth: None = Depends(_verify_admin_key),
) -> BehaviorTrainResponse:
    org_id = _validate_org_id(org_id)
    try:
        from starlette.concurrency import run_in_threadpool
        from app.training.behavior_worker import get_behavior_worker

        worker = get_behavior_worker()
        if worker is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Behavior training worker is not running",
            )
        outcomes = await run_in_threadpool(worker.run_once, [org_id])
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("Manual behavior training failed org=%s: %s", org_id, exc)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Behavior training failed to run",
        )

    outcome = outcomes[0] if outcomes else None
    action = (outcome or {}).get("action", "skipped")
    return BehaviorTrainResponse(
        org_id=org_id,
        status=action,
        message=f"Behavior training cycle finished: {action}",
        outcome=outcome,
    )
