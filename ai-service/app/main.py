# app/main.py
# ============================================================
# Zero Plus — AI Service
# FastAPI application entrypoint
#
# مسؤوليات هذا الملف فقط:
#   1) يبني تطبيق FastAPI
#   2) startup:  Redis → ModelStore → Registry → ClearanceMonitor → Routers
#   3) shutdown: save_all → close_registry → close_redis
#   4) يربط الـ routers  (/health  +  /analyze)
#   5) يخلي الإعدادات متاحة عبر app.state
#
# Step 67 additions:
#   - Background template generation if missing
#   - Recovery of interrupted provisioning on startup
#   - Graceful shutdown with worker termination
#
# لا يحسب anomaly ولا recommendation — ده شغل analyze.py والملفات تحتها.
# ============================================================

from __future__ import annotations

import atexit
import logging
import signal
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Dict, Optional, Set

from fastapi import FastAPI, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.config import Settings, get_settings

logger = logging.getLogger("zero-plus-ai")


# =============================================================================
# Logging
# =============================================================================

def setup_logging(level: str = "INFO") -> None:
    logging.basicConfig(
        level=getattr(logging, level.upper(), logging.INFO),
        format="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        handlers=[logging.StreamHandler(sys.stdout)],
        force=True,
    )


# =============================================================================
# Step 67 — Worker Process Tracking
# =============================================================================

_worker_processes: Dict[int, Dict[str, Any]] = {}
_worker_lock = threading.Lock()
_shutting_down = False


def track_worker(
    pid: int,
    process: "object",
    *,
    org_id: Optional[str] = None,
    token: Optional[str] = None,
) -> None:
    with _worker_lock:
        _worker_processes[pid] = {
            "process": process,
            "org_id": org_id,
            "token": token,
        }


def untrack_worker(pid: int) -> None:
    with _worker_lock:
        _worker_processes.pop(pid, None)


def get_tracked_workers() -> Dict[int, Dict[str, Any]]:
    with _worker_lock:
        return dict(_worker_processes)


# =============================================================================
# Step 67 — Template Validation & Background Generation
# =============================================================================

def _validate_template(settings: Settings, size: str) -> bool:
    """Check whether a base template exists and has valid metadata."""
    import json

    template_dir = Path(settings.base_models_dir_resolved) / size
    if not template_dir.exists():
        return False

    anomaly_blob = template_dir / "anomaly.joblib"
    surge_blob = template_dir / "surge.joblib"
    index_file = template_dir / "_index.json"

    if not anomaly_blob.exists() or not surge_blob.exists():
        return False

    if not index_file.exists():
        return False

    try:
        index = json.loads(index_file.read_text(encoding="utf-8"))
        models = index.get("models", {})
        anomaly_n = models.get("anomaly", {}).get("n_learned", 0)
        surge_n = models.get("surge", {}).get("n_learned", 0)
        return anomaly_n > 0 and surge_n > 0
    except Exception:
        return False


def _generate_template_background(settings: Settings, size: str) -> None:
    """Generate a single template in background thread."""
    try:
        from scripts.bootstrap_training import generate_template
        from app.training.initial_training import OrgSize
        from app.persistence.model_store import ModelStore

        store = ModelStore(settings=settings)
        ok = generate_template(OrgSize(size), settings=settings, store=store, force=True)
        if ok:
            logger.info("Background template generation completed: %s", size)
        else:
            logger.error("Background template generation FAILED for %s", size)
    except Exception as exc:
        logger.exception("Background template generation error for %s: %s", size, exc)


def _ensure_base_templates(settings: Settings) -> None:
    """Check templates; generate missing ones in background (non-blocking)."""
    missing = []
    for size in ("small", "medium", "large"):
        if not _validate_template(settings, size):
            missing.append(size)
        else:
            logger.info("Base template valid: %s", size)

    if not missing:
        logger.info("All base templates present and valid")
        return

    logger.warning("Missing/invalid templates: %s — starting background generation", missing)
    for size in missing:
        t = threading.Thread(
            target=_generate_template_background,
            args=(settings, size),
            name=f"template-gen-{size}",
            daemon=True,
        )
        t.start()


# =============================================================================
# Step 67 — Provisioning Recovery
# =============================================================================

def _recover_interrupted_provisioning(settings: Settings) -> None:
    """
    Scan Redis for orgs left in 'training' state after a crash/restart.
    If the lock has expired (no active worker), mark as failed and requeue.
    """
    try:
        from app.persistence.redis_client import get_redis, ProvisioningStatus

        redis = get_redis()
        if not redis.available:
            logger.warning("Redis not available — skipping provisioning recovery")
            return

        client = redis._ensure()
        if client is None:
            return

        recovered = 0
        skipped = 0
        cursor = 0
        while True:
            cursor, keys = client.scan(cursor, match="zp:prov:state:*", count=100)
            for key in keys:
                try:
                    state = redis.get_json(key)
                    if not state or not isinstance(state, dict):
                        continue
                    if state.get("status") not in (
                        ProvisioningStatus.REQUESTED.value,
                        ProvisioningStatus.TRAINING.value,
                    ):
                        continue

                    org_id = key[len("zp:prov:state:"):]
                    lock_key = f"zp:prov:lock:{org_id}"
                    lock_exists = redis.exists(lock_key)

                    if lock_exists:
                        skipped += 1
                        logger.info(
                            "Recovery: org=%s has active lock, skipping", org_id
                        )
                        continue

                    logger.warning(
                        "Recovery: org=%s abandoned (training but no lock) — marking failed",
                        org_id,
                    )
                    redis.set_provisioning_state(
                        org_id,
                        ProvisioningStatus.FAILED,
                        stage="failed",
                        error="provisioning was interrupted before completion",
                    )
                    recovered += 1
                except Exception as exc:
                    logger.warning("Recovery: error processing key %s: %s", key, exc)
            if cursor == 0:
                break

        logger.info(
            "Provisioning recovery complete: recovered=%d skipped_active=%d",
            recovered,
            skipped,
        )
    except Exception as exc:
        logger.exception("Provisioning recovery failed: %s", exc)


# =============================================================================
# Step 67 — Graceful Shutdown
# =============================================================================

def _abandon_worker_provisioning(org_id: Optional[str], token: Optional[str]) -> None:
    """
    Release the lock of an interrupted worker and mark the org as failed.

    Without this, a terminated worker leaves its lock behind and startup
    recovery would keep skipping the org until the lock TTL expires.
    """
    if not org_id:
        return
    try:
        from app.persistence.redis_client import get_redis, ProvisioningStatus

        redis = get_redis()
        if not redis.available:
            return

        if token:
            redis.release_provisioning_lock(org_id, token)

        state = redis.get_provisioning_state(org_id) or {}
        if state.get("status") in (
            ProvisioningStatus.REQUESTED.value,
            ProvisioningStatus.TRAINING.value,
        ):
            redis.set_provisioning_state(
                org_id,
                ProvisioningStatus.FAILED,
                stage="failed",
                error="provisioning interrupted by service shutdown",
            )
            logger.warning("Marked interrupted provisioning as failed org=%s", org_id)
    except Exception as exc:
        logger.warning("Failed to abandon provisioning org=%s: %s", org_id, exc)


def _shutdown_workers(timeout_sec: float = 10.0) -> None:
    """Terminate tracked worker processes with bounded wait."""
    global _shutting_down
    _shutting_down = True

    workers = get_tracked_workers()
    if not workers:
        logger.info("No active worker processes to shut down")
        return

    logger.info("Shutting down %d worker process(es)…", len(workers))

    for pid, info in workers.items():
        try:
            info["process"].terminate()
            logger.debug("Sent terminate to worker pid=%d", pid)
        except Exception as exc:
            logger.warning("Failed to terminate worker pid=%d: %s", pid, exc)

    deadline = time.monotonic() + timeout_sec
    for pid, info in workers.items():
        remaining = max(0.1, deadline - time.monotonic())
        try:
            info["process"].wait(timeout=remaining)
            logger.info("Worker pid=%d stopped", pid)
        except Exception:
            try:
                info["process"].kill()
                logger.warning("Worker pid=%d force-killed after timeout", pid)
            except Exception:
                pass

    for info in workers.values():
        _abandon_worker_provisioning(info.get("org_id"), info.get("token"))

    with _worker_lock:
        _worker_processes.clear()

    logger.info("Worker shutdown complete")


# =============================================================================
# Lifespan  (startup / shutdown)
# =============================================================================

@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings: Settings = app.state.settings
    app.state.startup_complete = False

    logger.info("━━━ Zero Plus AI Service ━━━ starting (env=%s)", settings.app_env)

    # ------------------------------------------------------------------
    # 1) Redis
    # ------------------------------------------------------------------
    try:
        from app.persistence.redis_client import init_redis
        redis_client = init_redis(settings)
        if redis_client.available:
            logger.info("Redis connected ✓")
        else:
            logger.warning(
                "Redis unavailable — service stays up (fail-open). "
                "Cache and session history will not work until Redis recovers."
            )
        app.state.redis = redis_client
    except Exception as exc:
        logger.error("Redis init error (non-fatal): %s", exc)
        app.state.redis = None

    # ------------------------------------------------------------------
    # 2) Model store (directory / path)
    # ------------------------------------------------------------------
    try:
        from app.persistence.model_store import init_model_store
        store = init_model_store(settings)
        app.state.model_store = store
        logger.info("ModelStore ready path=%s", store.root)
    except Exception as exc:
        logger.error("ModelStore init error (non-fatal): %s", exc)
        app.state.model_store = None

    # ------------------------------------------------------------------
    # 3) Model registry  (anomaly + surge per org, RAM-first)
    # ------------------------------------------------------------------
    try:
        from app.models.model_registry import init_registry
        store_arg = getattr(app.state, "model_store", None)
        registry = init_registry(store=store_arg, settings=settings)
        app.state.registry = registry
        logger.info("ModelRegistry ready ✓")
        # Preload valid org models into RAM so requests never wait on disk.
        if getattr(settings, "model_preload_on_startup", True):
            try:
                max_preload = int(getattr(settings, "model_preload_max_orgs", 0) or 0) or None
                preload_info = registry.preload(max_orgs=max_preload)
                app.state.preload_info = preload_info
                logger.info(
                    "ModelRegistry preload complete: loaded=%s skipped=%s failed=%s ms=%s",
                    preload_info.get("loaded"),
                    preload_info.get("skipped"),
                    preload_info.get("failed"),
                    preload_info.get("duration_ms"),
                )
            except Exception as exc:
                logger.error("Model preload error (non-fatal): %s", exc)
    except Exception as exc:
        logger.error("ModelRegistry init error (non-fatal): %s", exc)
        app.state.registry = None

    # ------------------------------------------------------------------
    # 3b) Step 67 — Recover interrupted provisioning
    # ------------------------------------------------------------------
    try:
        _recover_interrupted_provisioning(settings)
    except Exception as exc:
        logger.error("Provisioning recovery error (non-fatal): %s", exc)

    # ------------------------------------------------------------------
    # 3c) Step 67 — Ensure base templates exist
    # ------------------------------------------------------------------
    try:
        _ensure_base_templates(settings)
    except Exception as exc:
        logger.error("Template check error (non-fatal): %s", exc)

    # ------------------------------------------------------------------
    # 3d) Traffic-driven retraining scheduler
    # ------------------------------------------------------------------
    try:
        from app.training.retraining_scheduler import RetrainingScheduler

        scheduler = RetrainingScheduler(
            settings=settings,
            store=getattr(app.state, "model_store", None),
            redis=getattr(app.state, "redis", None),
        )
        app.state.retraining_scheduler = scheduler
        if scheduler.enabled:
            scheduler.start()
            logger.info("Retraining scheduler enabled ✓")
        else:
            logger.info("Retraining scheduler disabled by configuration")
    except Exception as exc:
        logger.error("Retraining scheduler init error (non-fatal): %s", exc)
        app.state.retraining_scheduler = None

    # ------------------------------------------------------------------
    # 3e) Background behavior model training worker
    # ------------------------------------------------------------------
    try:
        from app.training.behavior_worker import (
            BehaviorTrainingWorker,
            set_behavior_worker,
        )

        behavior_worker = BehaviorTrainingWorker(
            settings=settings,
            store=getattr(app.state, "model_store", None),
            redis=getattr(app.state, "redis", None),
            registry=getattr(app.state, "registry", None),
        )
        app.state.behavior_worker = behavior_worker
        set_behavior_worker(behavior_worker)
        if behavior_worker.enabled:
            behavior_worker.start()
        else:
            logger.info("Behavior training worker disabled by configuration")
    except Exception as exc:
        logger.error("Behavior training worker init error (non-fatal): %s", exc)
        app.state.behavior_worker = None

    # ------------------------------------------------------------------
    # 4) Clearance monitor singleton  (wire revoke callback if available)
    # ------------------------------------------------------------------
    try:
        from app.services.clearance_monitor import get_clearance_monitor
        monitor = get_clearance_monitor()
        app.state.clearance_monitor = monitor
        logger.info(
            "ClearanceMonitor ready mode=%s ✓",
            monitor.mode.value,
        )
    except Exception as exc:
        logger.error("ClearanceMonitor init error (non-fatal): %s", exc)
        app.state.clearance_monitor = None

    # ------------------------------------------------------------------
    # 5) Session tracker singleton (pre-warm, not strictly necessary)
    # ------------------------------------------------------------------
    try:
        from app.features.session_tracker import get_session_tracker
        get_session_tracker()
        logger.info("SessionTracker ready ✓")
    except Exception as exc:
        logger.error("SessionTracker init error (non-fatal): %s", exc)

    # ------------------------------------------------------------------
    # Ready
    # ------------------------------------------------------------------
    app.state.startup_complete = True
    logger.info(
        "━━━ Zero Plus AI Service ━━━ ready  %s:%s",
        settings.app_host,
        settings.app_port,
    )

    # ==================== YIELD — application runs ====================
    yield
    # ==================================================================

    # ------------------------------------------------------------------
    # Shutdown — الترتيب مهم: حفظ الموديلات أولاً قبل إغلاق أي اتصال
    # ------------------------------------------------------------------
    logger.info("━━━ Zero Plus AI Service ━━━ shutting down …")
    app.state.startup_complete = False

    # Stop dispatching new training jobs before terminating running workers
    try:
        scheduler = getattr(app.state, "retraining_scheduler", None)
        if scheduler is not None:
            await scheduler.stop()
    except Exception as exc:
        logger.error("Retraining scheduler shutdown error (non-fatal): %s", exc)

    # Stop background behavior training worker (waits for in-flight run)
    try:
        from app.training.behavior_worker import set_behavior_worker
        behavior_worker = getattr(app.state, "behavior_worker", None)
        if behavior_worker is not None:
            behavior_worker.stop(flush=True)
        set_behavior_worker(None)
    except Exception as exc:
        logger.error("Behavior worker shutdown error (non-fatal): %s", exc)

    # Step 67: Terminate active worker processes first
    try:
        max_duration = getattr(settings, "max_training_duration_sec", 1800)
        shutdown_timeout = min(15.0, max(5.0, max_duration * 0.01))
        _shutdown_workers(timeout_sec=shutdown_timeout)
    except Exception as exc:
        logger.error("Worker shutdown error (non-fatal): %s", exc)

    # حفظ كل الموديلات المتعلّمة (dirty فقط عبر close)
    try:
        from app.models.model_registry import close_registry
        reg = getattr(app.state, "registry", None)
        if reg is not None and not reg.closed:
            close_registry()
            logger.info("ModelRegistry flushed & closed ✓")
        else:
            close_registry()
            logger.info("ModelRegistry closed ✓")
    except Exception as exc:
        logger.error("ModelRegistry shutdown error: %s", exc)

    # إغلاق Redis
    try:
        from app.persistence.redis_client import close_redis
        close_redis()
        logger.info("Redis closed ✓")
    except Exception as exc:
        logger.error("Redis shutdown error: %s", exc)

    logger.info("━━━ Zero Plus AI Service ━━━ stopped")


# =============================================================================
# Application factory
# =============================================================================

def create_app() -> FastAPI:
    settings = get_settings()
    setup_logging(settings.log_level)

    app = FastAPI(
        title="Zero Plus AI Service",
        description=(
            "Online-learning AI service for the Zero Plus traffic gateway.\n\n"
            "Returns anomaly scores, session-drift, surge detection, and "
            "actionable recommendations: "
            "ALLOW / MONITOR / RATE_LIMIT / JS_CHALLENGE / "
            "ADVANCED_FINGERPRINT / STRICT / REVOKE_CLEARANCE / BLOCK."
        ),
        version="1.0.0",
        lifespan=lifespan,
        # Swagger/ReDoc only in non-production
        docs_url="/docs"  if not settings.is_production else None,
        redoc_url="/redoc" if not settings.is_production else None,
    )

    # Settings متاحة لكل الملفات عبر request.app.state.settings
    app.state.settings         = settings
    app.state.startup_complete = False
    app.state.redis            = None
    app.state.registry         = None
    app.state.model_store      = None
    app.state.clearance_monitor = None
    app.state.retraining_scheduler = None
    app.state.behavior_worker = None

    # ------------------------------------------------------------------
    # CORS  (الـ Gateway هو الـ caller الحقيقي)
    # ------------------------------------------------------------------
    app.add_middleware(
        CORSMiddleware,
        allow_origins     = settings.cors_origins_list,
        allow_credentials = True,
        allow_methods     = ["POST", "GET", "OPTIONS"],
        allow_headers     = ["*"],
    )

    # ------------------------------------------------------------------
    # Routers
    # ------------------------------------------------------------------
    from app.api.health import router as health_router
    app.include_router(health_router)

    # analyze router
    try:
        from app.api.analyze import router as analyze_router
        app.include_router(analyze_router, prefix="", tags=["analyze"])
        logger.debug("analyze router registered ✓")
    except ImportError as exc:
        logger.warning("analyze router not found (skipped): %s", exc)

    # admin router (Step 69)
    try:
        from app.api.admin import router as admin_router
        app.include_router(admin_router)
        logger.debug("admin router registered ✓")
    except ImportError as exc:
        logger.warning("admin router not found (skipped): %s", exc)

    # ------------------------------------------------------------------
    # Global exception handler  (رد موحد لأي خطأ غير متوقع)
    # ------------------------------------------------------------------
    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception) -> JSONResponse:
        logger.exception(
            "Unhandled error  %s %s", request.method, request.url.path
        )
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content={
                "status": "error",
                "detail": "Internal server error",
                "path": str(request.url.path),
            },
        )

    return app


# =============================================================================
# Entrypoint for  `uvicorn app.main:app`
# =============================================================================

app = create_app()
