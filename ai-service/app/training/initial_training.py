# app/training/initial_training.py
# ============================================================
# FALVEX — AI Service
# Initial training / warm-start for new organization models
#
# يشتغل في حالتين:
#   1) أوتوماتيك: لما org جديد يتضاف → bootstrap_via_registry()
#   2) يدوي من CLI: عشان تدرّب قبل الإطلاق
#      python -m app.training.initial_training \
#             --org acme --size large --samples 10000
#
# المبدأ:
#   - Curriculum order: طبيعي → mild → sensitive_ok → مشبوه → هجوم
#   - مفيش تسميم: session_tracker مش بيتستخدم هنا
#   - كل SAVE_EVERY عينة بيتحفظ على الديسك
#   - لو الموديل عنده بيانات (n_learned >= threshold) → بيتخطى
# ============================================================

from __future__ import annotations

import argparse
import hashlib
import logging
import math
import random
import sys
import threading
import time
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from app.config import Settings, get_settings
from app.features.feature_extractor import extract_features
from app.models.anomaly_detector import AnomalyDetector
from app.models.base_model import FeatureDict
from app.models.model_registry import ModelRegistry, OrgModels
from app.models.traffic_surge_detector import TrafficSurgeDetector
from app.schemas.request import (
    AdvancedFingerprintTelemetry,
    AnalysisPhase,
    AnalyzeRequest,
    ChallengeOutcome,
    ClearancePayload,
    FingerprintAuthPayload,
    HttpMethod,
    IpReputationPayload,
    JsChallengeTelemetry,
    RateLimitPayload,
)
from app.training.datasets import (
    ALL_KINDS,
    CLEAN_KINDS,
    EVAL_KINDS,
    build_synthetic_request,
    is_clean_kind,
    iter_dataset_features,
    stable_rng,
)

logger = logging.getLogger("falvex-ai.training")

SAVE_EVERY = 500   # احفظ كل كام عينة في الـ CLI mode


# =============================================================================
# Org sizes  (بيتحددوا لما org جديد يتضاف)
# =============================================================================

class OrgSize(str, Enum):
    SMALL  = "small"
    MEDIUM = "medium"
    LARGE  = "large"


@dataclass(frozen=True)
class BootstrapProfile:
    size:            OrgSize
    n_normal:        int
    n_mild:          int
    n_suspicious:    int
    n_sensitive_ok:  int
    n_sensitive_bad: int
    normal_gap_sec:  Tuple[float, float]
    burst_gap_sec:   Tuple[float, float]
    seed_salt:       int = 17


# Sizes are chosen so the three templates together cover > 10,000 distinct
# samples (and > 10,000 clean learned samples) while keeping template
# generation fast. Only clean scenarios are learned; suspicious/attack
# samples are kept for evaluation only.
PROFILES: Dict[OrgSize, BootstrapProfile] = {
    OrgSize.SMALL: BootstrapProfile(
        size             = OrgSize.SMALL,
        n_normal         = 760,
        n_mild           = 260,
        n_suspicious     = 130,
        n_sensitive_ok   = 210,
        n_sensitive_bad  = 180,
        normal_gap_sec   = (0.08, 0.35),
        burst_gap_sec    = (0.002, 0.02),
        seed_salt        = 11,
    ),
    OrgSize.MEDIUM: BootstrapProfile(
        size             = OrgSize.MEDIUM,
        n_normal         = 1900,
        n_mild           = 640,
        n_suspicious     = 290,
        n_sensitive_ok   = 520,
        n_sensitive_bad  = 420,
        normal_gap_sec   = (0.05, 0.25),
        burst_gap_sec    = (0.001, 0.015),
        seed_salt        = 23,
    ),
    OrgSize.LARGE: BootstrapProfile(
        size             = OrgSize.LARGE,
        n_normal         = 3900,
        n_mild           = 1280,
        n_suspicious     = 540,
        n_sensitive_ok   = 1060,
        n_sensitive_bad  = 780,
        normal_gap_sec   = (0.03, 0.18),
        burst_gap_sec    = (0.0008, 0.01),
        seed_salt        = 41,
    ),
}

# Approximate totals (including burst samples added by the generator):
#   small  ~1,700 samples (clean ~1,230)   medium ~4,000 (clean ~3,060)
#   large  ~8,100 samples (clean ~6,240)   aggregate > 13,000 samples,
#   > 10,000 distinct clean learned samples across the three templates.


def resolve_org_size(
    value: Optional[str],
    settings: Optional[Settings] = None,
) -> OrgSize:
    raw = (value or "").strip().lower()
    if not raw and settings is not None:
        raw = (settings.default_org_size or "medium").strip().lower()
    if not raw:
        raw = "medium"
    try:
        return OrgSize(raw)
    except ValueError:
        return OrgSize.MEDIUM


# =============================================================================
# Result
# =============================================================================

@dataclass
class BootstrapResult:
    org_id:          str
    size:            OrgSize
    samples_fed:     int
    anomaly_learned: int
    surge_learned:   int
    duration_ms:     float
    skipped:         bool           = False
    reason:          Optional[str]  = None
    profile:         Optional[Dict[str, Any]] = None
    clean_samples:   int            = 0
    eval_samples:    int            = 0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "org_id":          self.org_id,
            "size":            self.size.value,
            "samples_fed":     self.samples_fed,
            "clean_samples":   self.clean_samples,
            "eval_samples":    self.eval_samples,
            "anomaly_learned": self.anomaly_learned,
            "surge_learned":   self.surge_learned,
            "duration_ms":     self.duration_ms,
            "skipped":         self.skipped,
            "reason":          self.reason,
            "profile":         self.profile,
        }


# Request pools and builders live in app.training.datasets so the bootstrap,
# evaluation and benchmark tooling share one deterministic source.


# =============================================================================
# Curriculum iterator
# =============================================================================

_CURRICULUM_NORMAL   = ["normal", "mild", "sensitive_ok"]
_CURRICULUM_ATTACK   = ["suspicious", "sensitive_bad",
                         "attack_bot", "attack_scanner",
                         "attack_cred", "attack_tor"]


def iter_bootstrap_features(
    org_id:   str,
    profile:  BootstrapProfile,
    *,
    settings: Optional[Settings] = None,
    extra:    int = 0,           # عينات إضافية فوق الـ profile
) -> Iterable[Tuple[str, FeatureDict]]:
    """
    Deterministic curriculum of (scenario_kind, features).

    Order:
      1) normal / mild / sensitive_ok  → clean baseline (learned)
      2) suspicious / attacks          → evaluation-only scenarios
      3) extra                         → optional CLI volume

    Consumers that learn must filter with `is_clean_kind(kind)`; the bootstrap
    trainer below does exactly that.
    """
    return iter_dataset_features(
        org_id,
        n_normal=profile.n_normal,
        n_mild=profile.n_mild,
        n_sensitive_ok=profile.n_sensitive_ok,
        n_suspicious=profile.n_suspicious,
        n_sensitive_bad=profile.n_sensitive_bad,
        normal_gap_sec=profile.normal_gap_sec,
        burst_gap_sec=profile.burst_gap_sec,
        seed_salt=profile.seed_salt,
        settings=settings,
        extra=extra,
    )


# =============================================================================
# Core bootstrap (بيتستخدم من الكود — بدون disk I/O)
# =============================================================================

def bootstrap_org_models(
    anomaly:             AnomalyDetector,
    surge:               TrafficSurgeDetector,
    *,
    org_id:              str,
    size:                Optional[str] = None,
    settings:            Optional[Settings] = None,
    skip_if_ready:       bool = True,
    min_learned_to_skip: int  = 50,
    extra_samples:       int  = 0,
) -> BootstrapResult:
    """
    يغذي الموديلات بعينات اصطناعية نظيفة فقط (clean baseline).
    مش بيحفظ على الديسك — المُستدعي يقرر متى يحفظ.

    Only scenarios where `is_clean_kind(kind)` is true are learned by the
    anomaly / surge models. Suspicious and attack scenarios are generated for
    evaluation purposes only and never pollute the baseline; they are counted
    in `eval_samples`.
    """
    settings = settings or get_settings()
    org_size = resolve_org_size(size, settings)
    profile  = PROFILES[org_size]
    t0       = time.perf_counter()

    if skip_if_ready and anomaly.n_learned >= min_learned_to_skip:
        return BootstrapResult(
            org_id          = org_id,
            size            = org_size,
            samples_fed     = 0,
            anomaly_learned = anomaly.n_learned,
            surge_learned   = surge.n_learned,
            duration_ms     = 0.0,
            skipped         = True,
            reason          = f"already_warm n_learned={anomaly.n_learned}",
            profile         = _profile_dict(profile),
        )

    fed = 0
    eval_samples = 0
    for kind, feats in iter_bootstrap_features(
        org_id, profile, settings=settings, extra=extra_samples
    ):
        if not is_clean_kind(kind):
            eval_samples += 1
            continue
        anomaly.score_and_learn(feats)
        surge.score_and_learn(feats)
        fed += 1

    elapsed = (time.perf_counter() - t0) * 1000.0
    logger.info(
        "Bootstrap org=%s size=%s clean=%s eval_skipped=%s anomaly_n=%s surge_n=%s ms=%.1f",
        org_id, org_size.value, fed, eval_samples,
        anomaly.n_learned, surge.n_learned, elapsed,
    )
    return BootstrapResult(
        org_id          = org_id,
        size            = org_size,
        samples_fed     = fed,
        anomaly_learned = anomaly.n_learned,
        surge_learned   = surge.n_learned,
        duration_ms     = round(elapsed, 2),
        profile         = _profile_dict(profile),
        clean_samples   = fed,
        eval_samples    = eval_samples,
    )


def bootstrap_org_bundle(
    bundle:        OrgModels,
    *,
    size:          Optional[str] = None,
    settings:      Optional[Settings] = None,
    skip_if_ready: bool = True,
    extra_samples: int  = 0,
) -> BootstrapResult:
    return bootstrap_org_models(
        bundle.anomaly,
        bundle.surge,
        org_id        = bundle.org_id,
        size          = size,
        settings      = settings,
        skip_if_ready = skip_if_ready,
        extra_samples = extra_samples,
    )


def bootstrap_via_registry(
    registry: ModelRegistry,
    org_id:   str,
    *,
    size:          Optional[str] = None,
    settings:      Optional[Settings] = None,
    save:          bool = True,
    force:         bool = False,
    extra_samples: int  = 0,
) -> BootstrapResult:
    """
    الدالة الرئيسية — بيتستدعيها الـ registry لما org جديد يتضاف.
    force=True بيعيد التدريب حتى لو الموديل عنده بيانات.
    """
    settings = settings or get_settings()
    bundle   = registry.get_or_create(org_id)
    result   = bootstrap_org_bundle(
        bundle,
        size          = size,
        settings      = settings,
        skip_if_ready = not force,
        extra_samples = extra_samples,
    )
    if save and not result.skipped:
        registry.save_org(org_id, force=True)
    return result


# =============================================================================
# CLI — لما تشغّله يدوي
# =============================================================================

def _cli_train(org_id: str, samples: int, size: str, fast: bool) -> None:
    from app.persistence.redis_client import init_redis
    from app.persistence.model_store import init_model_store
    from app.models.model_registry import init_registry, get_registry

    settings = get_settings()
    init_redis(settings)
    store    = init_model_store(settings)
    init_registry(store=store, settings=settings)
    registry = get_registry()

    org_size = resolve_org_size(size, settings)
    profile  = PROFILES[org_size]
    base     = _profile_dict(profile)["total"]
    extra    = max(0, samples - base)

    print(f"""
╔{'═'*58}╗
║{'  FALVEX — Bootstrap Training (CLI)':^58}║
╚{'═'*58}╝
  org      = {org_id}
  size     = {org_size.value}
  samples  = {samples}  (profile={base} + extra={extra})
  fast     = {fast}
{'─'*60}""")

    t0 = time.perf_counter()

    bundle = registry.get_or_create(org_id)
    fed = 0
    skipped = 0
    seen = 0
    saved_at = 0
    target = max(1, samples)

    for kind, feats in iter_bootstrap_features(
        org_id, profile, settings=settings, extra=extra
    ):
        seen += 1
        if is_clean_kind(kind):
            bundle.anomaly.score_and_learn(feats)
            bundle.surge.score_and_learn(feats)
            fed += 1
        else:
            skipped += 1

        if seen % 100 == 0:
            elapsed = time.perf_counter() - t0
            rate    = seen / elapsed if elapsed > 0 else 0.0
            eta     = max(0, target - seen) / rate if rate > 0 else 0.0
            pct     = min(100.0, seen / target * 100.0)
            print(f"  [{seen:>6}/{target}]  {pct:5.1f}%"
                  f"  {rate:5.0f} req/s"
                  f"  ETA {eta:5.0f}s")

        if fed - saved_at >= SAVE_EVERY:
            registry.save_org(org_id, force=True)
            saved_at = fed
            print(f"  💾  saved at {fed}")

        if not fast:
            time.sleep(0.001)

    # final save
    registry.save_org(org_id, force=True)

    elapsed = time.perf_counter() - t0
    rate = fed / elapsed if elapsed > 0 else 0.0
    print(f"""
{'─'*60}
  ✅  Done
  fed      = {fed} clean  (eval skipped = {skipped})
  anomaly  = {bundle.anomaly.n_learned} learned
  surge    = {bundle.surge.n_learned} learned
  elapsed  = {elapsed:.1f}s  ({rate:.0f} req/s)
{'─'*60}
""")


def _profile_dict(p: BootstrapProfile) -> Dict[str, Any]:
    clean = p.n_normal + p.n_mild + p.n_sensitive_ok
    total = (p.n_normal + p.n_mild + p.n_suspicious
             + p.n_sensitive_ok + p.n_sensitive_bad)
    return {
        "size":           p.size.value,
        "n_normal":       p.n_normal,
        "n_mild":         p.n_mild,
        "n_suspicious":   p.n_suspicious,
        "n_sensitive_ok": p.n_sensitive_ok,
        "n_sensitive_bad":p.n_sensitive_bad,
        "total":          total,
        "clean":          clean,
        "eval":           total - clean,
    }


# =============================================================================
# Process-isolated provisioning orchestration (Step 64)
# =============================================================================

DISPATCH_STARTED = "started"
DISPATCH_ALREADY_RUNNING = "already_running"
DISPATCH_AT_CAPACITY = "at_capacity"
DISPATCH_REDIS_UNAVAILABLE = "redis_unavailable"
DISPATCH_SPAWN_FAILED = "spawn_failed"


@dataclass(frozen=True)
class ProvisioningDispatch:
    """Outcome of an attempt to start a provisioning worker."""

    started: bool
    reason: str
    pid: Optional[int] = None
    status: Optional[str] = None


def _active_statuses() -> Tuple[str, str]:
    from app.persistence.redis_client import ProvisioningStatus
    return (
        ProvisioningStatus.REQUESTED.value,
        ProvisioningStatus.TRAINING.value,
    )


def _count_active_training_locks(redis) -> int:
    """
    Count locks that belong to a provisioning run that is actually active.

    A lock whose org is not in an active state is orphaned (the worker died or
    already finished without releasing) and must not block other organizations.
    """
    try:
        client = redis._ensure()
        if client is None:
            return 0

        active_statuses = _active_statuses()
        active = 0
        cursor = 0
        while True:
            cursor, keys = client.scan(cursor, match="falvex:prov:lock:*", count=100)
            for key in keys:
                org_id = str(key)[len("falvex:prov:lock:"):]
                state = redis.get_provisioning_state(org_id) or {}
                if state.get("status") in active_statuses:
                    active += 1
            if cursor == 0:
                break
        return active
    except Exception as exc:
        logger.warning("Failed to count active locks: %s", exc)
        return 0


def _service_root() -> Path:
    """Directory that must be the worker's cwd so `app.*` imports resolve."""
    return Path(__file__).resolve().parents[2]


_dispatch_lock = threading.Lock()


def _reap_worker(
    process,
    pid: int,
    *,
    org_id: Optional[str] = None,
    token: Optional[str] = None,
) -> None:
    """Wait for a detached worker so it is untracked and never left as a zombie.

    If the worker exits non-zero (or crashed) while still holding its Redis
    provisioning lock, release the lock and mark the run failed so the
    organization does not remain stuck until the lock TTL expires.
    """
    returncode = None
    try:
        returncode = process.wait()
    except Exception:
        pass
    try:
        from app.main import untrack_worker
        untrack_worker(pid)
    except Exception:
        pass

    if org_id and token and returncode not in (None, 0):
        try:
            from app.persistence.redis_client import get_redis, ProvisioningStatus

            redis = get_redis()
            if redis.available and redis.owns_provisioning_lock(org_id, token):
                state = redis.get_provisioning_state(org_id) or {}
                if state.get("status") in _active_statuses():
                    redis.set_provisioning_state(
                        org_id,
                        ProvisioningStatus.FAILED,
                        stage="failed",
                        error=f"provisioning worker exited unexpectedly (code {returncode})",
                    )
                redis.release_provisioning_lock(org_id, token)
        except Exception as exc:
            logger.warning("Worker cleanup failed org=%s pid=%s: %s", org_id, pid, exc)


def trigger_provisioning_async(
    org_id: str,
    size: Optional[str] = None,
    *,
    settings: Optional[Settings] = None,
    force: bool = False,
    traffic: bool = False,
) -> ProvisioningDispatch:
    """
    Start a provisioning worker for an organization.

    The lock is the single mutual-exclusion point: the state is written before
    the lock is taken, so a lock held while the state is inactive can only be
    an orphan and is cleared instead of blocking recovery.

    `traffic=True` asks the worker to train on the traffic samples collected
    for this organization (retraining) instead of only the synthetic baseline.

    Returns a ProvisioningDispatch describing why a worker was or was not started.
    """
    from app.persistence.redis_client import get_redis, ProvisioningStatus
    import subprocess
    import sys

    settings = settings or get_settings()
    redis = get_redis()

    if not redis.available:
        logger.warning("Redis unavailable — cannot start provisioning org=%s", org_id)
        return ProvisioningDispatch(False, DISPATCH_REDIS_UNAVAILABLE)

    size_profile = resolve_org_size(size, settings).value
    lock_ttl = int(getattr(settings, "max_training_duration_sec", 1800)) + 60

    with _dispatch_lock:
        active_statuses = _active_statuses()
        state = redis.get_provisioning_state(org_id) or {}
        status = state.get("status", "")

        if redis.provisioning_lock_held(org_id):
            if status in active_statuses:
                logger.info("Provisioning already running org=%s status=%s", org_id, status)
                return ProvisioningDispatch(False, DISPATCH_ALREADY_RUNNING, status=status)
            logger.warning("Clearing orphaned provisioning lock org=%s status=%s", org_id, status)
            redis.delete(f"falvex:prov:lock:{org_id}")

        max_concurrent = getattr(settings, "max_concurrent_training", 1)
        active_count = _count_active_training_locks(redis)
        if active_count >= max_concurrent:
            logger.info("At training capacity (%s/%s), cannot start org=%s",
                       active_count, max_concurrent, org_id)
            return ProvisioningDispatch(False, DISPATCH_AT_CAPACITY, status=status or None)

        token = redis.acquire_provisioning_lock(org_id, ttl_sec=lock_ttl)
        if token is None:
            logger.info("Could not acquire provisioning lock org=%s", org_id)
            latest_status = (redis.get_provisioning_state(org_id) or {}).get("status")
            return ProvisioningDispatch(
                False,
                DISPATCH_ALREADY_RUNNING,
                status=latest_status or ProvisioningStatus.REQUESTED.value,
            )

        redis.set_provisioning_state(
            org_id,
            ProvisioningStatus.REQUESTED,
            stage="requested",
            size=size_profile,
        )
        redis.increment_provisioning_attempts(org_id)
    cmd = [
        sys.executable,
        "-m", "app.training.provisioning_worker",
        "--org", org_id,
        "--size", size_profile,
        "--token", token,
    ]
    if force:
        cmd.append("--force")
    if traffic:
        cmd.append("--traffic")

    try:
        # stdout/stderr are inherited on purpose: a pipe that nobody drains
        # would deadlock a chatty worker.
        process = subprocess.Popen(
            cmd,
            cwd=str(_service_root()),
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
    except Exception as exc:
        logger.exception("Failed to start provisioning worker org=%s: %s", org_id, exc)
        redis.release_provisioning_lock(org_id, token)
        redis.set_provisioning_state(
            org_id,
            ProvisioningStatus.FAILED,
            stage="failed",
            error="failed to start the provisioning worker",
        )
        return ProvisioningDispatch(False, DISPATCH_SPAWN_FAILED)

    try:
        from app.main import track_worker
        track_worker(process.pid, process, org_id=org_id, token=token)
    except Exception:
        pass  # tracking is best-effort

    threading.Thread(
        target=_reap_worker,
        args=(process, process.pid),
        kwargs={"org_id": org_id, "token": token},
        name=f"provisioning-reaper-{process.pid}",
        daemon=True,
    ).start()

    logger.info("Started provisioning worker org=%s size=%s pid=%s",
               org_id, size_profile, process.pid)
    return ProvisioningDispatch(True, DISPATCH_STARTED, pid=process.pid)


# =============================================================================
# Entrypoint
# =============================================================================

if __name__ == "__main__":
    p = argparse.ArgumentParser(
        description="FALVEX — bootstrap a new org model"
    )
    p.add_argument("--org",     required=True,
                   help="org_id (same as in /analyze)")
    p.add_argument("--samples", type=int, default=5000,
                   help="Total samples to feed (default: 5000)")
    p.add_argument("--size",    default="large",
                   choices=["small", "medium", "large"],
                   help="Org size profile (default: large)")
    p.add_argument("--fast",    action="store_true",
                   help="Skip 1ms sleep (faster, more CPU)")
    args = p.parse_args()
    _cli_train(args.org, args.samples, args.size, args.fast)


__all__ = [
    "OrgSize",
    "BootstrapProfile",
    "BootstrapResult",
    "PROFILES",
    "resolve_org_size",
    "build_synthetic_request",
    "iter_bootstrap_features",
    "bootstrap_org_models",
    "bootstrap_org_bundle",
    "bootstrap_via_registry",
    "ProvisioningDispatch",
    "trigger_provisioning_async",
]