# app/api/health.py
# ============================================================
# Zero Plus — AI Service
# Health & readiness endpoints
# ============================================================

from datetime import datetime, timezone
from typing import Any, Dict

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

router = APIRouter(tags=["Health"])


@router.get("/health", summary="Liveness probe")
async def health() -> Dict[str, Any]:
    """
    Simple liveness check.
    Returns 200 as long as the process is running.
    Used by Docker / Kubernetes / load balancers.
    """
    return {
        "status": "ok",
        "service": "zero-plus-ai",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/ready", summary="Readiness probe")
async def ready(request: Request) -> JSONResponse:
    """
    Readiness check.
    Later we will also verify Redis connectivity and that models can be loaded.
    For now it only confirms the application has finished startup.
    """
    app = request.app
    startup_complete = getattr(app.state, "startup_complete", False)

    body = {
        "status": "ready" if startup_complete else "starting",
        "service": "zero-plus-ai",
        "startup_complete": startup_complete,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    status_code = 200 if startup_complete else 503
    return JSONResponse(content=body, status_code=status_code)


@router.get("/info", summary="Service information")
async def info(request: Request) -> Dict[str, Any]:
    """
    Basic runtime information (safe to expose internally).
    """
    settings = request.app.state.settings

    return {
        "service": settings.app_name,
        "env": settings.app_env,
        "debug": settings.app_debug,
        "version": "0.1.0",
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/health/background", summary="Background workers health metrics")
def background_health() -> Dict[str, Any]:
    """
    Internal health metrics for background persistence + background learning.

    Exposes counters (accepted/processed/delayed/dropped/retried/failed,
    queue size, inflight, dirty orgs, save counts) without triggering any
    registry creation or disk I/O.
    """
    try:
        from app.models import model_registry as registry_module

        registry = getattr(registry_module, "_registry", None)
        behavior_stats = None
        try:
            from app.training.behavior_worker import get_behavior_worker

            worker = get_behavior_worker()
            if worker is not None:
                behavior_stats = worker.stats()
        except Exception:
            behavior_stats = None
        if registry is None or getattr(registry, "closed", False):
            return {
                "available": False,
                "behavior_training": behavior_stats,
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
        stats = registry.stats()
        return {
            "available": True,
            "loaded_orgs": stats.get("loaded_orgs"),
            "dirty_orgs": stats.get("dirty_orgs"),
            "approx_bytes": stats.get("approx_bytes"),
            "persistence": stats.get("persister"),
            "learning": stats.get("learning"),
            "behavior_training": behavior_stats,
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
    except Exception as exc:
        return {
            "available": False,
            "error": str(exc),
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }