# app/api/analyze.py
# ============================================================
# FALVEX — AI Service
# POST /analyze — main pipeline
#
# Pipeline:
#   1) token auth
#   2) cache check (org+ip, TTL from config)
#   3) extract_features
#   4) session_tracker.observe  → drift
#   5) registry.score_and_learn → anomaly + surge
#   6) path_sensitivity
#   7) decision_helper.decide   → recommendation + reasons + future
#   8) clearance_monitor        → optional merge
#   9) phase-2 comparison
#  10) build AnalyzeResponse
#  11) cache write
#
# Non-goals:
#   - Never raises to the caller (FastAPI exception handler catches the rest)
#   - Never blocks on Redis failure (fail-open everywhere)
# ============================================================

from __future__ import annotations

import hashlib
import json
import logging
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from app.config import Settings, get_settings
from app.features.feature_extractor import extract_features
from app.features.behavior_features import (
    BEHAVIOR_FEATURE_SCHEMA_VERSION,
    extract_behavior_vector_from_request,
)
from app.features.path_sensitivity import get_path_sensitivity
from app.features.session_tracker import observe_session
from app.models.behavior_lifecycle import BehaviorLifecycleManager, BehaviorModelState
from app.models.learning_queue import evaluate_learning_eligibility
from app.models.model_registry import OrgScoreBundle, get_registry
from app.persistence.redis_client import get_redis
from app.schemas.request import AnalysisPhase, AnalyzeRequest, FutureAction
from app.schemas.response import (
    AnalyzeResponse,
    AnomalyResult,
    BehaviorResult,
    ConfidenceLevel,
    FutureGuidance,
    LearningMeta,
    Phase2Comparison,
    PathSensitivityResult as RespPathSensitivity,
    PathSensitivityLevel as RespPathLevel,
    Recommendation,
    ReasonItem,
    SessionDriftResult as RespSessionDrift,
    SurgeResult as RespSurge,
)
from app.services.clearance_monitor import (
    clearance_future,
    clearance_recommendation,
    evaluate_request_clearance,
    merge_recommendation,
)
from app.services.decision_helper import decide_from_parts

logger = logging.getLogger("falvex-ai.analyze")

router = APIRouter()

# Sentinel: "state not prefetched — read it here" (keeps _score_behavior
# usable on its own, e.g. from unit tests).
_UNSET = object()


# =============================================================================
# Auth dependency
# =============================================================================

def _verify_token(request: Request, settings: Settings = Depends(get_settings)) -> None:
    """
    بيتحقق من AI_INTERNAL_TOKEN.
    لو الـ token فاضي في الـ config → مفيش check (dev mode).
    """
    expected = (settings.ai_internal_token or "").strip()
    if not expected:
        return
    auth = (request.headers.get("x-ai-token") or "").strip()
    if not auth:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing X-AI-Token header",
        )
    if not _safe_eq(auth, expected):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid AI internal token",
        )


def _safe_eq(a: str, b: str) -> bool:
    """Timing-safe compare بدون import hmac هنا."""
    import hmac as _hmac
    return _hmac.compare_digest(
        a.encode("utf-8"),
        b.encode("utf-8"),
    )


# =============================================================================
# Behavior observation collection (shared by every /analyze exit path)
# =============================================================================

def _behavior_sample_identity(req: AnalyzeRequest) -> Optional[str]:
    """
    Existing event identity for one behavior observation.

    The Gateway already numbers behavior batches per visitor session, so
    (session_id, batch_number) uniquely identifies one observation. It is the
    identity the buffer deduplicates on, which keeps a replayed batch from
    being counted twice toward the training threshold.
    """
    session_id = getattr(req, "session_id", None)
    behavior = getattr(req, "behavior", None)
    batch_number = getattr(behavior, "batch_number", None) if behavior is not None else None
    if not isinstance(session_id, str) or not session_id.strip():
        return None
    if not isinstance(batch_number, int) or isinstance(batch_number, bool):
        return None
    return f"{session_id.strip()}:{batch_number}"


def _prepare_behavior_sample(
    req: AnalyzeRequest,
    org_id: str,
    settings: Settings,
    *,
    anomaly_score: float,
    surge_detected: bool,
    allowed: bool,
) -> Optional[tuple]:
    """
    Build the behavior observation write payload for one request.

    Returns the tuple produced by prepare_behavior_sample_write, or None when
    this request is not eligible REAL training data. Eligibility is decided by
    the existing policy (simulation, challenge outcome, rate limiting, known
    attacker, tor, anomaly, surge, clearance, schema validation) — this helper
    only centralizes the call so no /analyze exit path can skip it silently.
    """
    if not allowed:
        return None
    if req.behavior is None:
        return None
    if not bool(getattr(settings, "behavior_learning_enabled", True)):
        return None
    try:
        from app.training.behavior_training import is_eligible_for_behavior_training
        from app.training.behavior_collector import prepare_behavior_sample_write

        eligible, _reason = is_eligible_for_behavior_training(
            req,
            anomaly_score=anomaly_score,
            surge_detected=surge_detected,
        )
        if not eligible:
            return None
        behavior_vector = extract_behavior_vector_from_request(req, strict=True)
        if behavior_vector is None:
            return None
        return prepare_behavior_sample_write(
            org_id,
            behavior_vector,
            settings=settings,
            sample_id=_behavior_sample_identity(req),
        )
    except Exception:
        return None


def _notify_behavior_sample(org_id: str) -> None:
    """Wake the behavior worker after a clean observation was buffered."""
    try:
        from app.training.behavior_worker import notify_behavior_sample

        notify_behavior_sample(org_id)
    except Exception:
        pass


# =============================================================================
# Cache helpers
# =============================================================================

def _cache_key(req: AnalyzeRequest) -> str:
    """
    مفتاح الكاش: org + ip + path + method + phase + behavior payload digest.

    الـ behavior payload لازم يدخل في المفتاح، وإلا ممكن نرجّع behavior_score
    قديم لباتش مختلف تمامًا.
    """
    parts = [
        str(req.org_id or ""),
        str(req.ip or ""),
        str(req.path or ""),
        str(req.method.value if req.method else ""),
        str(req.phase.value),
        _behavior_digest(req),
    ]
    raw = "|".join(parts)
    return "falvex:cache:analyze:" + hashlib.sha256(raw.encode()).hexdigest()[:24]


def _behavior_digest(req: AnalyzeRequest) -> str:
    """Stable digest of the behavior payload, or '' when absent."""
    behavior = getattr(req, "behavior", None)
    if behavior is None:
        return ""
    try:
        payload = {
            "v": getattr(behavior, "feature_version", None),
            "b": getattr(behavior, "batch_number", None),
            "a": sorted((behavior.attributes or {}).items()),
        }
        return hashlib.sha256(
            json.dumps(payload, sort_keys=True, default=str).encode()
        ).hexdigest()[:16]
    except Exception:
        return "invalid"


def _score_behavior(
    req: AnalyzeRequest,
    org_id: str,
    *,
    state: Any = _UNSET,
) -> BehaviorResult:
    """
    Produce the behavior result for one request.

    Never raises. Never influences anomaly/surge scoring or the recommendation.
    A score is returned only when the rollout mode permits scoring, the model
    is ready, and the feature version matches.

    `state` may carry a BehaviorModelState prefetched on the request path
    (None = malformed/unavailable state, sentinel = fetch it here).
    """
    if state is _UNSET:
        try:
            manager = BehaviorLifecycleManager(get_redis())
            state = manager.try_get_state(org_id)
        except Exception as exc:
            logger.warning("Behavior state unavailable org=%s: %s", org_id, exc)
            return BehaviorResult(status="state_unavailable", rollout_mode="disabled")

    if state is None:
        return BehaviorResult(status="state_unavailable", rollout_mode="disabled")

    rollout_mode = state.rollout_mode.value
    if not state.allows_scoring():
        return BehaviorResult(status="disabled", rollout_mode=rollout_mode)

    if req.behavior is None:
        return BehaviorResult(status="no_payload", rollout_mode=rollout_mode)

    detector = get_registry().get_behavior_model(org_id)
    if detector is None or not detector.is_ready():
        return BehaviorResult(status="not_ready", rollout_mode=rollout_mode)

    behavior_vector = extract_behavior_vector_from_request(req, strict=True)
    if behavior_vector is None:
        return BehaviorResult(
            status="version_mismatch",
            rollout_mode=rollout_mode,
            feature_version=getattr(req.behavior, "feature_version", None),
            model_version=detector.model_version,
        )

    try:
        result = detector.score_one(behavior_vector)
    except Exception as exc:
        logger.warning("Behavior scoring failed org=%s: %s", org_id, exc)
        return BehaviorResult(
            status="scoring_error",
            rollout_mode=rollout_mode,
            model_version=detector.model_version,
        )

    if not result.ready:
        return BehaviorResult(
            status="not_ready",
            rollout_mode=rollout_mode,
            model_version=detector.model_version,
        )

    return BehaviorResult(
        score=result.score,
        available=True,
        status="ready",
        model_version=result.model_version,
        feature_version=BEHAVIOR_FEATURE_SCHEMA_VERSION,
        rollout_mode=rollout_mode,
    )


def _behavior_state_key(org_id: str) -> str:
    return f"falvex:behavior:state:{org_id}"


def _behavior_state_from_raw(org_id: str, data: Any) -> Optional[BehaviorModelState]:
    """Mirror BehaviorLifecycleManager.try_get_state decoding for prefetched data."""
    if not data:
        return BehaviorModelState(org_id=org_id)
    try:
        return BehaviorModelState.from_dict(data)
    except Exception as exc:
        logger.warning("Malformed behavior state org=%s: %s", org_id, exc)
        return None


def _load_cache_and_behavior(
    redis_client: Any,
    cache_key: str,
    org_id: str,
) -> tuple[Optional[Dict[str, Any]], Any]:
    """
    One Redis round trip: response-cache entry + behavior lifecycle state.

    Falls back to the legacy single-key path for custom/test clients without
    MGET support (state sentinel keeps _score_behavior's own lookup).
    """
    get_many = getattr(redis_client, "get_many_json", None)
    if callable(get_many):
        try:
            values = get_many([cache_key, _behavior_state_key(org_id)])
        except Exception:
            values = None
        if values is None:
            # Redis unavailable/failed: cache miss + let behavior decide itself
            return None, _UNSET
        cached_raw = values[0] if len(values) > 0 else None
        state_raw = values[1] if len(values) > 1 else None
        cached = cached_raw if isinstance(cached_raw, dict) else None
        return cached, _behavior_state_from_raw(org_id, state_raw)

    try:
        cached = redis_client.get_json(cache_key)
    except Exception:
        cached = None
    return (cached if isinstance(cached, dict) else None), _UNSET


def _finalize_request_writes(
    redis_client: Any,
    settings: Settings,
    *,
    cache_key: Optional[str],
    response_payload: Optional[Dict[str, Any]],
    org_id: str,
    features: Dict[str, float],
    event_ts: float,
    behavior_sample: Optional[tuple] = None,
    include_traffic_sample: bool = True,
) -> None:
    """
    Write the response-cache entry (pre_decision only), the retraining
    sample, and the optional behavior observation in ONE Redis pipeline round
    trip. Never raises.

    ``include_traffic_sample=False`` is used by the model-not-ready exit path,
    which must buffer behavior observations without changing what that path
    already writes for anomaly/surge retraining.
    """
    write_cache = bool(cache_key and response_payload is not None)
    sample_payload: Optional[str] = None
    sample_key: Optional[str] = None
    sample_max_len = 1000
    sample_ttl = 604_800
    if include_traffic_sample:
        try:
            from app.training.traffic_collector import prepare_sample_write

            prepared = prepare_sample_write(
                org_id, features, settings=settings, event_ts=event_ts
            )
            if prepared is not None:
                sample_key, sample_payload, sample_max_len, sample_ttl = prepared
        except Exception:
            sample_payload = None

    behavior_key: Optional[str] = None
    behavior_payload: Optional[str] = None
    behavior_max_len = 2000
    behavior_ttl = 2_592_000
    if behavior_sample is not None:
        try:
            behavior_key, behavior_payload, behavior_max_len, behavior_ttl = behavior_sample
        except Exception:
            behavior_key = None
            behavior_payload = None

    if (
        not write_cache
        and sample_payload is None
        and behavior_payload is None
    ):
        return

    pipe_factory = getattr(redis_client, "pipeline", None)
    if callable(pipe_factory):
        try:
            batch = pipe_factory()
            if batch is not None:
                if write_cache and response_payload is not None:
                    batch.set(
                        cache_key,  # type: ignore[arg-type]
                        json.dumps(response_payload, default=str, ensure_ascii=False),
                        ttl_sec=int(settings.ai_cache_ttl_sec),
                    )
                if sample_payload is not None and sample_key is not None:
                    batch.rpush(sample_key, sample_payload)
                    batch.ltrim(sample_key, -sample_max_len, -1)
                    batch.expire(sample_key, sample_ttl)
                if behavior_payload is not None and behavior_key is not None:
                    batch.rpush(behavior_key, behavior_payload)
                    batch.ltrim(behavior_key, -behavior_max_len, -1)
                    batch.expire(behavior_key, behavior_ttl)
                if batch.execute() is not None:
                    return
                # Redis error: writes are fail-open, nothing else to do.
                return
        except Exception:
            pass

    # Fallback path for custom/test clients without a pipeline wrapper
    if write_cache and response_payload is not None:
        try:
            redis_client.set_json(
                cache_key, response_payload, ttl_sec=int(settings.ai_cache_ttl_sec)
            )
        except Exception:
            pass
    if sample_payload is not None and sample_key is not None:
        try:
            from app.training.traffic_collector import record_sample

            record_sample(
                redis_client, org_id, features, settings=settings, event_ts=event_ts
            )
        except Exception:
            pass
    if behavior_payload is not None and behavior_key is not None:
        try:
            from app.training.behavior_collector import (
                decode_behavior_sample_entry,
                record_behavior_sample,
            )

            behavior_vector, behavior_sample_id = decode_behavior_sample_entry(
                behavior_payload
            )
            if behavior_vector is not None:
                record_behavior_sample(
                    redis_client,
                    org_id,
                    behavior_vector,
                    settings=settings,
                    sample_id=behavior_sample_id,
                )
        except Exception:
            pass


def _score_for_request(registry: Any, org_id: str, features: Dict[str, float]):
    """
    Score one request. With background learning enabled the request path only
    scores (learning happens later in bounded workers); legacy registries
    (including test doubles) keep the original synchronous call.
    """
    if getattr(registry, "background_learning_enabled", False) and callable(
        getattr(registry, "submit_learning", None)
    ):
        return registry.score_and_learn(org_id, features, learn=False, save=False), True
    return registry.score_and_learn(org_id, features), False


def _cache_get(key: str) -> Optional[Dict[str, Any]]:
    try:
        return get_redis().get_json(key)
    except Exception:
        return None


def _cache_set(key: str, data: Dict[str, Any], ttl: int) -> None:
    try:
        get_redis().set_json(key, data, ttl_sec=ttl)
    except Exception:
        pass


# =============================================================================
# Phase-2 comparison builder
# =============================================================================

def _build_comparison(req: AnalyzeRequest, bundle: OrgScoreBundle) -> Optional[Phase2Comparison]:
    if req.phase != AnalysisPhase.POST_DECISION:
        return None
    gw = req.gateway_outcome
    if gw is None:
        return None

    prev_score = gw.ai_anomaly_score
    prev_rec   = gw.ai_recommendation
    actual     = gw.actual_action

    matched: Optional[bool] = None
    drift_from_pred: Optional[float] = None

    if prev_rec and actual:
        matched = prev_rec.lower() == actual.lower()

    if prev_score is not None:
        try:
            drift_from_pred = round(abs(float(bundle.anomaly.score) - float(prev_score)), 4)
        except (TypeError, ValueError):
            pass

    return Phase2Comparison(
        request_id=gw.request_id,
        previous_anomaly_score=prev_score,
        previous_recommendation=prev_rec,
        actual_action=actual,
        matched=matched,
        drift_from_prediction=drift_from_pred,
        notes=None,
    )


# =============================================================================
# Response builder
# =============================================================================

def _safe_path_level(level_str: Optional[str]) -> RespPathLevel:
    mapping = {
        "low":      RespPathLevel.LOW,
        "medium":   RespPathLevel.MEDIUM,
        "high":     RespPathLevel.HIGH,
        "critical": RespPathLevel.CRITICAL,
    }
    return mapping.get(str(level_str or "").lower(), RespPathLevel.LOW)


def _make_error_response(
    req: AnalyzeRequest,
    error_msg: str,
    start_ms: float,
    model_version: str = "unknown",
) -> AnalyzeResponse:
    """
    Fail-open: لو حاجة اتعطلت في أي خطوة، نرجع allow مع flag.
    """
    logger.error("analyze pipeline error: %s", error_msg)
    return AnalyzeResponse(
        request_id=req.request_id,
        phase=req.phase.value,
        org_id=req.org_id,
        session_id=req.session_id,
        anomaly=AnomalyResult(score=0.0, model_version=model_version),
        session_drift=RespSessionDrift(score=0.0, history_size=0),
        surge=RespSurge(detected=False),
        path_sensitivity=RespPathSensitivity(level=RespPathLevel.LOW),
        recommendation=Recommendation.ALLOW,
        confidence=0.3,
        confidence_level=ConfidenceLevel.LOW,
        reasons=[ReasonItem(
            code="pipeline_error",
            message="Internal error — defaulting to allow (fail-open)",
            weight=0.0,
        )],
        future=FutureGuidance(action=None),
        learning=LearningMeta(
            learned=False,
            model_version=model_version,
            processing_ms=round((time.perf_counter() - start_ms) * 1000, 2),
        ),
        model_version=model_version,
    )


# =============================================================================
# Main pipeline
# =============================================================================

@router.post(
    "/analyze",
    response_model=AnalyzeResponse,
    summary="Analyze a request and return a recommendation",
    response_model_exclude_none=False,
)
async def analyze(
    req: AnalyzeRequest,
    _auth: None = Depends(_verify_token),
    settings: Settings = Depends(get_settings),
) -> AnalyzeResponse:
    """
    Async entrypoint: validation/auth stay on the event loop, while the
    synchronous pipeline (CPU + Redis I/O) runs in a bounded worker thread
    so one request can never block the event loop for others.
    """
    t0 = time.perf_counter()
    return await run_in_threadpool(_analyze_pipeline, req, settings, t0)


def _analyze_pipeline(
    req: AnalyzeRequest,
    settings: Settings,
    t0: float,
) -> AnalyzeResponse:
    model_version = "unknown"

    try:
        org_id = (req.org_id or "unknown").strip() or "unknown"

        # ----------------------------------------------------------------
        # 1) Cache + behavior lifecycle state (one MGET round trip)
        # ----------------------------------------------------------------
        cache_key: Optional[str] = None
        behavior_state: Any = _UNSET
        if req.phase == AnalysisPhase.PRE_DECISION:
            # Cache is only for pre_decision — post_decision is always processed
            cache_key = _cache_key(req)
            cached, behavior_state = _load_cache_and_behavior(
                get_redis(), cache_key, org_id
            )
            if cached is not None:
                try:
                    resp = AnalyzeResponse.model_validate(cached)
                    expected_mode = (
                        behavior_state.rollout_mode.value
                        if behavior_state is not None and behavior_state is not _UNSET
                        else None
                    )
                    if expected_mode is None or (
                        resp.behavior is not None
                        and resp.behavior.rollout_mode == expected_mode
                    ):
                        resp.learning.cache_hit = True
                        return resp
                except Exception:
                    pass  # corrupt cache entry -> continue

        # ----------------------------------------------------------------
        # 2) Extract features
        # ----------------------------------------------------------------
        features: Dict[str, float] = extract_features(req)

        # ----------------------------------------------------------------
        # 3) Session drift
        # ----------------------------------------------------------------
        drift_update = observe_session(req, features, store=True, trusted=True)
        drift        = drift_update.drift

        # ----------------------------------------------------------------
        # 4) Score (inference only when background learning is enabled)
        # ----------------------------------------------------------------
        registry = get_registry()
        bundle, bg_learning = _score_for_request(registry, org_id, features)
        model_version = bundle.anomaly.model_version or "unknown"

        # ----------------------------------------------------------------
        # 4b) Step 81: Behavior analysis — independent from anomaly/surge.
        #     Runs before any early return so a behavior-only org still scores.
        # ----------------------------------------------------------------
        behavior_result = _score_behavior(req, org_id, state=behavior_state)

        # ----------------------------------------------------------------
        # 4c) Model not ready — return neutral response immediately
        # ----------------------------------------------------------------
        if not bundle.anomaly.ready and not bundle.surge.ready:
            elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
            neutral_response = AnalyzeResponse(
                request_id=req.request_id,
                phase=req.phase.value,
                org_id=req.org_id,
                session_id=req.session_id,
                anomaly=AnomalyResult(score=0.0, model_version=model_version),
                session_drift=RespSessionDrift(
                    score=drift if isinstance(drift, (int, float)) else 0.0,
                    history_size=0,
                ),
                surge=RespSurge(detected=False),
                path_sensitivity=RespPathSensitivity(level=RespPathLevel.LOW),
                recommendation=Recommendation.ALLOW,
                confidence=0.0,
                confidence_level=ConfidenceLevel.LOW,
                reasons=[ReasonItem(
                    code="model_not_ready",
                    message="Organization model is not yet trained — defaulting to allow",
                    weight=0.0,
                )],
                future=FutureGuidance(action=None),
                learning=LearningMeta(
                    learned=False,
                    model_version=model_version,
                    org_model_exists=False,
                    cache_hit=False,
                    processing_ms=elapsed_ms,
                    model_status="not_ready",
                ),
                model_version=model_version,
                behavior_score=behavior_result.score,  # Step 81
                behavior=behavior_result,
            )

            # 4c-1) Behavior observations MUST still be collected on this path.
            #     An org whose anomaly/surge models are not ready yet is exactly
            #     the org that needs real behavior samples to reach
            #     MIN_REAL_SAMPLES_FOR_READY; skipping collection here would make
            #     a behavior-only org unable to ever train. This path always
            #     returns ALLOW, and the full existing eligibility policy
            #     (simulation, challenge, rate limit, attacker, tor, clearance,
            #     schema) still decides whether the observation counts.
            #     No anomaly score exists on this path, so the neutral 0.0 that
            #     the response itself reports is passed to the policy.
            not_ready_sample = _prepare_behavior_sample(
                req,
                org_id,
                settings,
                anomaly_score=0.0,
                surge_detected=False,
                allowed=True,
            )
            if not_ready_sample is not None:
                _finalize_request_writes(
                    get_redis(),
                    settings,
                    cache_key=None,
                    response_payload=None,
                    org_id=org_id,
                    features=features,
                    event_ts=time.time(),
                    behavior_sample=not_ready_sample,
                    include_traffic_sample=False,
                )
                _notify_behavior_sample(org_id)

            return neutral_response

        # ----------------------------------------------------------------
        # 4d) Behavior score: exposed in the response for SHADOW/ACTIVE.
        #     Only ACTIVE mode may feed it into the decision ladder.
        # ----------------------------------------------------------------
        behavior_score: Optional[float] = behavior_result.score
        active_behavior_score: Optional[float] = None
        if (
            behavior_result.rollout_mode == "active"
            and behavior_result.available
            and behavior_result.score is not None
        ):
            active_behavior_score = float(behavior_result.score)

        # ----------------------------------------------------------------
        # 5) Path sensitivity (cached classifier — also used by extractor)
        # ----------------------------------------------------------------
        path_sens = get_path_sensitivity(req.path, settings=settings)

        # ----------------------------------------------------------------
        # 6) Decision
        # ----------------------------------------------------------------
        decision = decide_from_parts(
            request      = req,
            anomaly      = bundle.anomaly,
            surge        = bundle.surge,
            drift        = drift,
            path         = path_sens,
            settings     = settings,
            processing_ms= bundle.processing_ms,
            behavior_score = active_behavior_score,
        )

        # ----------------------------------------------------------------
        # 7) Clearance monitor
        # ----------------------------------------------------------------
        cl_decision = evaluate_request_clearance(
            req,
            identity_key  = drift.identity_key or "",
            drift         = drift,
            anomaly_score = float(bundle.anomaly.score),
            path_level    = path_sens.level,
        )

        # merge recommendation (ENFORCE only — SHADOW يرجع None)
        final_rec = merge_recommendation(
            decision.recommendation,
            clearance_recommendation(cl_decision),
        )

        # future action: clearance يتقدم لو أشد
        cl_future = clearance_future(cl_decision)
        base_future_action = (
            decision.future.action if decision.future else None
        )
        final_future_action = _stronger_future(cl_future, base_future_action)

        final_future = FutureGuidance(
            action     = final_future_action,
            reason     = decision.future.reason if decision.future else None,
            ttl_sec    = decision.future.ttl_sec if decision.future else None,
            confidence = decision.future.confidence if decision.future else None,
        )

        # لو clearance monitor أضاف reason
        extra_reasons: List[ReasonItem] = []
        if cl_decision and cl_decision.action.value != "keep":
            extra_reasons.append(ReasonItem(
                code    = f"clearance_{cl_decision.action.value}",
                message = f"Clearance monitor: {', '.join(cl_decision.reasons[:3])}",
                weight  = min(1.0, cl_decision.points / 10.0),
                meta    = {
                    "points":  cl_decision.points,
                    "streak":  cl_decision.streak,
                    "mode":    cl_decision.mode.value,
                    "would":   cl_decision.would_execute,
                },
            ))

        # ----------------------------------------------------------------
        # 7b) Safe background learning: only clean, allowed, non-simulation
        #     traffic may enter the normal baseline. Non-blocking enqueue.
        # ----------------------------------------------------------------
        learning_queued = False
        if bg_learning:
            try:
                eligible, _reason = evaluate_learning_eligibility(
                    req,
                    features,
                    anomaly_score=float(bundle.anomaly.score),
                    surge_detected=bool(decision.flags.get("surge_detected", False)),
                    recommendation=final_rec,
                    settings=settings,
                )
            except Exception:
                eligible = False
            if eligible:
                submit = getattr(registry, "submit_learning", None)
                if callable(submit):
                    learning_queued = bool(
                        submit(
                            org_id,
                            features,
                            anomaly_score=float(bundle.anomaly.score),
                        )
                    )

        # ----------------------------------------------------------------
        # 8) Phase-2 comparison
        # ----------------------------------------------------------------
        comparison = _build_comparison(req, bundle)

        # ----------------------------------------------------------------
        # 9) Build response
        # ----------------------------------------------------------------
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        learned_flag = (
            bool(learning_queued)
            if bg_learning
            else bool(bundle.anomaly_learn and bundle.anomaly_learn.learned)
        )

        response = AnalyzeResponse(
            request_id  = req.request_id,
            phase       = req.phase.value,
            org_id      = req.org_id,
            session_id  = req.session_id,

            anomaly         = decision.anomaly,
            session_drift   = decision.session_drift,
            surge           = decision.surge,
            path_sensitivity= decision.path_sensitivity,

            recommendation  = final_rec,
            confidence      = decision.confidence,
            confidence_level= decision.confidence_level,
            reasons         = decision.reasons + extra_reasons,

            future      = final_future,
            comparison  = comparison,

            behavior_score = behavior_score,  # Step 81: Optional behavior anomaly score
            behavior = behavior_result,

            learning = LearningMeta(
                learned          = learned_flag,
                model_version    = model_version,
                org_model_exists = True,
                cache_hit        = False,
                processing_ms    = elapsed_ms,
                model_status     = "ready",
            ),
            model_version = model_version,
        )

        # ----------------------------------------------------------------
        # 9b) Behavior observation buffer (clean, real, allowed traffic only).
        #     Added to the same final write pipeline (no extra round trip).
        # ----------------------------------------------------------------
        behavior_sample = _prepare_behavior_sample(
            req,
            org_id,
            settings,
            anomaly_score=float(bundle.anomaly.score),
            surge_detected=bool(decision.flags.get("surge_detected", False)),
            allowed=final_rec == Recommendation.ALLOW,
        )

        # ----------------------------------------------------------------
        # 10) Final Redis round trip: response cache (pre_decision only) +
        #     retraining sample retention + behavior observation.
        #     Fail-open, never blocks response.
        # ----------------------------------------------------------------
        _finalize_request_writes(
            get_redis(),
            settings,
            cache_key=cache_key if req.phase == AnalysisPhase.PRE_DECISION else None,
            response_payload=(
                response.model_dump(mode="json")
                if req.phase == AnalysisPhase.PRE_DECISION
                else None
            ),
            org_id=org_id,
            features=features,
            event_ts=time.time(),
            behavior_sample=behavior_sample,
        )
        if behavior_sample is not None:
            _notify_behavior_sample(org_id)

        return response

    except HTTPException:
        raise

    except Exception as exc:
        logger.exception("analyze unhandled error req_id=%s: %s", req.request_id, exc)
        return _make_error_response(req, str(exc), t0, model_version)


# =============================================================================
# Helper: أشد future action
# =============================================================================

_FUTURE_SEVERITY: Dict[Optional[FutureAction], int] = {
    None:                                        0,
    FutureAction.ALLOW_NORMAL:                   0,
    FutureAction.MONITOR:                        1,
    FutureAction.RATE_LIMIT:                     2,
    FutureAction.REVALIDATE_CLEARANCE:           3,
    FutureAction.JAVASCRIPT_CHALLENGE:           4,
    FutureAction.ADVANCED_FINGERPRINT_CHECK:     5,
    FutureAction.BLOCK:                          6,
}


def _stronger_future(
    a: Optional[FutureAction],
    b: Optional[FutureAction],
) -> Optional[FutureAction]:
    sa = _FUTURE_SEVERITY.get(a, 0)
    sb = _FUTURE_SEVERITY.get(b, 0)
    return a if sa >= sb else b