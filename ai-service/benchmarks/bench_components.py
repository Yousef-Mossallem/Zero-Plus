# benchmarks/bench_components.py
# ============================================================
# FALVEX — AI Service component (stage-level) benchmark
#
# Measures each stage of the /analyze pipeline in-process, directly against
# the real modules, the real Redis server and the real model artifacts:
#   feature extraction, session drift, anomaly score, anomaly learn, surge,
#   behavior, path sensitivity, decision, clearance, traffic-sample recording,
#   response serialization, cache I/O, index file reads, model loading.
#
# Isolation: uses a private copy of the model store (benchmarks/.bench_store)
# and a separate Redis logical DB, so lab/production state is never touched.
#
# Run (from ai-service):
#   .venv/Scripts/python.exe benchmarks/bench_components.py --label baseline
# ============================================================

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import os
import shutil
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from _benchutil import (  # noqa: E402
    AI_SERVICE_ROOT,
    BENCH_ROOT,
    PROD_MODEL_STORE,
    RESULTS_DIR,
    hardware_summary,
    process_metrics,
    stats,
)

parser = argparse.ArgumentParser(description="Stage-level AI service benchmark")
parser.add_argument("--label", required=True, help="baseline | after | <tag>")
parser.add_argument("--store", default="", help="Private model store directory")
parser.add_argument("--source-templates", default="", help="Directory holding _base_models to copy")
parser.add_argument("--redis-db", type=int, default=2)
parser.add_argument("--size", default="medium", choices=["small", "medium", "large"])
parser.add_argument("--iterations", type=int, default=2000)
parser.add_argument("--warmup", type=int, default=200)
parser.add_argument(
    "--persist",
    choices=["on", "off"],
    default="on",
    help="Toggle background model persistence for a controlled comparison.",
)
args = parser.parse_args()

if args.persist == "off":
    os.environ["MODEL_PERSIST_ENABLED"] = "false"
os.environ["BACKGROUND_LEARNING_ENABLED"] = "true"

STORE = Path(args.store or (BENCH_ROOT / ".bench_store" / args.label)).resolve()
SOURCE_TEMPLATES = Path(args.source_templates or PROD_MODEL_STORE).resolve()
os.environ["MODEL_STORE_PATH"] = str(STORE)
os.environ["REDIS_DB"] = str(args.redis_db)
os.environ["RETRAINING_ENABLED"] = "false"
os.environ.setdefault("LOG_LEVEL", "ERROR")

logging.basicConfig(level=logging.ERROR)

# ---- private store: copy base templates only (never org models) ----
STORE.mkdir(parents=True, exist_ok=True)
dst_base = STORE / "_base_models"
if not dst_base.exists():
    shutil.copytree(SOURCE_TEMPLATES / "_base_models", dst_base)

from app.config import get_settings  # noqa: E402

settings = get_settings()

from app.api import analyze as analyze_mod  # noqa: E402
from app.features.behavior_features import behavior_dict_to_vector  # noqa: E402
from app.features.feature_extractor import extract_features  # noqa: E402
from app.features.path_sensitivity import get_path_sensitivity  # noqa: E402
from app.features.session_tracker import observe_session  # noqa: E402
from app.models.base_model import ModelKind  # noqa: E402
from app.models.behavior_detector import BehaviorDetector  # noqa: E402
from app.models.model_registry import init_registry  # noqa: E402
from app.persistence.model_store import ModelStore, init_model_store  # noqa: E402
from app.persistence.redis_client import init_redis  # noqa: E402
from app.schemas.request import (  # noqa: E402
    ChallengeOutcome,
    ClearancePayload,
    FingerprintAuthPayload,
    IpReputationPayload,
    JsChallengeTelemetry,
    RateLimitPayload,
)
from app.services.clearance_monitor import evaluate_request_clearance  # noqa: E402
from app.services.decision_helper import decide_from_parts  # noqa: E402
from app.training.traffic_collector import record_sample  # noqa: E402
from app.schemas.request import AnalyzeRequest  # noqa: E402

ORG = f"bench-comp-{args.label}"
SIZE = args.size
N = args.iterations
WARM = args.warmup

t_import0 = time.perf_counter()
import app.main  # noqa: E402,F401  (already imported modules; measures nothing new)
del t_import0

# ---- infrastructure ----
store = init_model_store(settings)
redis = init_redis(settings)
assert redis.available, "Redis is required for the component benchmark"
registry = init_registry(store=store, settings=settings)

prov = store.provision_from_template(ORG, SIZE)
print("provision:", prov.to_dict())

results: Dict[str, Any] = {
    "label": args.label,
    "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    "hardware": hardware_summary(),
    "config": {
        "org_size": SIZE,
        "iterations": N,
        "warmup": WARM,
        "redis_db": args.redis_db,
        "model_store": str(STORE),
        "model_save_every_n": settings.model_save_every_n,
    },
    "stages": {},
}


def record(name: str, values: List[float]) -> None:
    if values:
        results["stages"][name] = stats(values)


def ms(fn, *a, **kw) -> float:
    t = time.perf_counter()
    fn(*a, **kw)
    return (time.perf_counter() - t) * 1000.0


UA_HUMAN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
UA_BOT = "sqlmap/1.7-test (security-lab)"
BEHAVIOR_HUMAN = {
    "pointerSpeedMeanPxPerSec": 182.0, "pointerSpeedVariance": 830.0,
    "pointerStraightLineRatio": 0.62, "pointerDirectionChangeRate": 7.1,
    "pointerStopCount": 3.0, "pointerStopDurationVariance": 760.0,
    "pointerSampleIntervalVariability": 0.27, "clickIntervalMs": 1180.0,
    "clickIntervalVariabilityMs": 310.0, "clicksPerPage": 3.0,
    "rageClickCountPerPage": 0.0, "movementBeforeClickRatio": 0.78,
    "scrollDepthPercent": 71.0, "scrollSpeedPercentPerSec": 33.0,
    "scrollSpeedVariability": 0.36, "scrollMechanicalPatternScore": 0.11,
    "dwellMs": 11200.0, "dwellMinMs": 2900.0, "dwellMaxMs": 24100.0,
    "dwellVarianceMs": 5100.0, "shortDwellRatio": 0.29, "identicalDwellCount": 0.0,
    "pageNavigationsPerMinute": 3.6, "pageViewIntervalMs": 16700.0,
    "eventsPerBatch": 54.0, "longPauseCountPerSession": 2.0, "distinctPageCount": 9.0,
    "batchDurationMs": 64000.0, "timestampOrderViolations": 0.0,
    "observationsPerSecond": 2.8, "summaryIntegrity": 0.98,
}


def make_request(kind: str, i: int) -> AnalyzeRequest:
    """kind: minimal | rich_legit | rich_suspicious | behavior | no_identity"""
    rid = f"bench-{args.label}-{i}-{uuid.uuid4().hex[:8]}"
    sid = f"sess-{args.label}-{i % 40}"
    # `_cache_key` is built from org|ip|path|method|phase|behavior-digest and
    # does NOT include request_id, so the IP must be unique per iteration or
    # the benchmark silently measures cached responses. 198.51.x.y gives
    # 62,500 distinct keys.
    ip = f"198.51.{(i // 250) % 250}.{i % 250 + 1}"
    base = dict(
        phase="pre_decision", org_id=ORG, request_id=rid, ip=ip,
        path="/products", method="GET", user_agent=UA_HUMAN, session_id=sid,
        timestamp=None,
    )
    if kind == "minimal":
        return AnalyzeRequest(**base)
    if kind == "no_identity":
        b = dict(base)
        b.pop("session_id")
        return AnalyzeRequest(**b)
    rich = dict(
        fingerprint_auth=FingerprintAuthPayload(
            has_usable_device_fp=True, device_fp=f"fp_{i % 40}", device_fp_source="cookie",
            ja4="t13d1516h2_8daaf6152771_b1ff8ab2d16f", ja4_valid_format=True,
            edge_server_token_ok=True,
        ),
        ip_reputation=IpReputationPayload(score=4.0, country="EG", city="Cairo"),
        rate_limit=RateLimitPayload(limited=False, current_count=i % 30, limit=100,
                                    remaining=70, window_sec=60),
        risk_score_so_far=8.0,
        ja4="t13d1516h2_8daaf6152771_b1ff8ab2d16f",
        device_fp=f"fp_{i % 40}",
    )
    if kind == "rich_legit":
        rich["js_challenge"] = JsChallengeTelemetry(
            challenged=True, outcome=ChallengeOutcome.PASSED, solve_time_ms=1450.0,
            suspicion_score=0.05,
        )
        return AnalyzeRequest(**{**base, **rich})
    if kind == "clearance":
        # returning, cleared visitor: exercises the clearance monitor path
        rich["js_challenge"] = JsChallengeTelemetry(
            challenged=True, outcome=ChallengeOutcome.PASSED, solve_time_ms=1450.0,
            suspicion_score=0.05,
        )
        rich["clearance"] = ClearancePayload(present=True, valid=True, source="cookie",
                                             ttl_minutes=60)
        return AnalyzeRequest(**{**base, **rich})
    if kind == "behavior":
        rich["behavior"] = {
            "attributes": BEHAVIOR_HUMAN, "confidence": 0.9, "batch_number": i % 7,
            "feature_version": 1, "device_type": "mouse",
        }
        return AnalyzeRequest(**{**base, **rich})
    if kind == "rich_suspicious":
        rich["user_agent"] = UA_BOT
        rich["ip_reputation"] = IpReputationPayload(score=71.0, is_proxy=True,
                                                    is_datacenter=True)
        rich["rate_limit"] = RateLimitPayload(limited=True, current_count=240, limit=100,
                                              remaining=0, window_sec=60)
        rich["risk_score_so_far"] = 66.0
        rich["fingerprint_auth"] = FingerprintAuthPayload(has_usable_device_fp=False)
        rich.pop("ja4")
        rich.pop("device_fp")
        rich["js_challenge"] = JsChallengeTelemetry(
            challenged=True, outcome=ChallengeOutcome.FAILED, solve_time_ms=12.0,
            suspicion_score=0.9, hard_failure=True,
        )
        return AnalyzeRequest(**{**base, **rich})
    raise ValueError(kind)


KINDS = ["minimal", "rich_legit", "rich_suspicious", "behavior", "clearance"]

# =============================================================================
# 1) Model loading (cold artifact -> ready detector)
# =============================================================================
import joblib  # noqa: E402

load: Dict[str, List[float]] = {"anomaly_joblib_load_import": [], "surge_joblib_load_import": []}
from app.models.anomaly_detector import build_anomaly_detector  # noqa: E402
from app.models.traffic_surge_detector import build_traffic_surge_detector  # noqa: E402

for _ in range(15):
    t = time.perf_counter()
    a = build_anomaly_detector(ORG)
    a.import_state(joblib.load(str(store.model_path(ORG, ModelKind.ANOMALY))))
    load["anomaly_joblib_load_import"].append((time.perf_counter() - t) * 1000)
    t = time.perf_counter()
    s = build_traffic_surge_detector(ORG)
    s.import_state(joblib.load(str(store.model_path(ORG, ModelKind.SURGE))))
    load["surge_joblib_load_import"].append((time.perf_counter() - t) * 1000)

behavior_template = STORE / "_base_models" / SIZE / "behavior.joblib"
behavior_detector: Optional[BehaviorDetector] = None
if behavior_template.exists():
    ls = []
    for _ in range(15):
        t = time.perf_counter()
        behavior_detector = BehaviorDetector.from_dict(
            joblib.load(str(behavior_template)), expected_org_id=f"_template_{SIZE}"
        )
        ls.append((time.perf_counter() - t) * 1000)
    load["behavior_joblib_load_from_dict"] = ls

results["model_load"] = {k: stats(v) for k, v in load.items()}
results["model_files"] = {
    p.name: p.stat().st_size for p in sorted(store.org_dir(ORG).glob("*")) if p.is_file()
}
if behavior_template.exists():
    results["model_files"]["behavior.joblib(template)"] = behavior_template.stat().st_size

# =============================================================================
# 2) Redis round trip reference
# =============================================================================
ref: Dict[str, List[float]] = {"ping": [], "get_missing": [], "setex": [], "pipeline_rpush_ltrim_expire": []}
probe_key = f"falvex:bench:probe:{args.label}"
for _ in range(N):
    ref["ping"].append(ms(redis._ensure().ping))
    ref["get_missing"].append(ms(redis._ensure().get, probe_key + "-missing"))
for k, v in ref.items():
    record(f"redis.{k}", v)

# =============================================================================
# 3) Stage timings (single, interleaved over realistic request kinds)
# =============================================================================
stages: Dict[str, List[float]] = {
    "cache_key": [], "cache_get": [], "cache_set": [],
    "extract_features": [], "path_sensitivity": [],
    "session_observe": [], "session_observe_no_history": [],
    "registry_score_and_learn": [], "anomaly_score_only": [],
    "registry_get_or_create": [],
    "index_read_file": [], "index_superseded_check": [],
    "behavior_state_and_score": [], "behavior_score_only": [],
    "decide": [], "clearance_evaluate": [],
    "record_sample": [], "response_build_and_serialize": [],
    "cache_set": [], "warm_analyze_total": [],
}
per_kind_total: Dict[str, List[float]] = {k: [] for k in KINDS}

bundle = registry.get_or_create(ORG)
assert bundle is not None, "bench org model did not load"

cache_hit_count = 0
pipeline_exec_count = 0

# ---------------------------------------------------------------------------
# 3a) Stage profiling pass — isolated stages only, NO end-to-end analyze().
#
#     Deliberately excluded: the extra `learn_one` / `surge.score_and_learn` /
#     `score_and_learn(learn=True)` calls the previous version made. The real
#     request path scores with `learn=False` and hands learning to the bounded
#     background queue, so those extra mutations were not representative and
#     inflated background-persistence pressure ~3x.
# ---------------------------------------------------------------------------
for i in range(WARM + N):
    kind = KINDS[i % len(KINDS)]
    req = make_request(kind, i)
    measuring = i >= WARM
    S = (lambda name, v: stages[name].append(v)) if measuring else (lambda name, v: None)

    S("cache_key", ms(analyze_mod._cache_key, req))
    key = analyze_mod._cache_key(req)
    S("cache_get", ms(analyze_mod._cache_get, key))

    S("path_sensitivity", ms(get_path_sensitivity, req.path, settings=settings))

    t = time.perf_counter()
    features = extract_features(req, settings=settings)
    S("extract_features", (time.perf_counter() - t) * 1000)

    t = time.perf_counter()
    upd = observe_session(req, features, store=True, trusted=True)
    S("session_observe", (time.perf_counter() - t) * 1000)
    drift = upd.drift

    S("registry_get_or_create", ms(registry.get_or_create, ORG))

    # Matches the production request path exactly: score only, no inline learn.
    t = time.perf_counter()
    b = registry.score_and_learn(ORG, features, learn=False, save=False)
    S("registry_score_and_learn", (time.perf_counter() - t) * 1000)

    S("anomaly_score_only", ms(bundle.anomaly.score_one, features))

    S("index_read_file", ms(store.read_index, ORG))
    S("index_superseded_check", ms(registry._disk_model_superseded, ORG, bundle))

    S("behavior_state_and_score", ms(analyze_mod._score_behavior, req, ORG))
    if behavior_detector is not None and req.behavior is not None:
        vec = behavior_dict_to_vector(req.behavior.attributes, version=1)
        S("behavior_score_only", ms(behavior_detector.score_one, vec))

    path_sens = get_path_sensitivity(req.path, settings=settings)
    S("decide", ms(decide_from_parts, request=req, anomaly=b.anomaly, surge=b.surge,
                   drift=drift, path=path_sens, settings=settings, processing_ms=b.processing_ms))
    S("clearance_evaluate", ms(evaluate_request_clearance, req,
                               identity_key=drift.identity_key or "", drift=drift,
                               anomaly_score=float(b.anomaly.score), path_level=path_sens.level))
    S("record_sample", ms(record_sample, redis, ORG, features, settings=settings, event_ts=time.time()))

# ---------------------------------------------------------------------------
# 3b) End-to-end warm analyze() — the PRIMARY measurement.
#
#     - No cache pre-population: the previous version called `_cache_set(key,
#       resp_sample, ...)` immediately before `analyze()` with the same
#       request, so every measured iteration returned a cached response
#       (proved by `pipeline_server_reported_ms` being constant).
#     - Fresh, never-seen cache keys via unique client IPs.
#     - One persistent event loop instead of `asyncio.run()` per iteration.
#     - Real cache-hit / pipeline-execution counters.
# ---------------------------------------------------------------------------
loop = asyncio.new_event_loop()
try:
    for i in range(WARM + N):
        kind = KINDS[i % len(KINDS)]
        req = make_request(kind, 1_000_000 + i)  # disjoint key space from 3a
        measuring = i >= WARM

        t = time.perf_counter()
        r = loop.run_until_complete(analyze_mod.analyze(req, None, settings))
        total = (time.perf_counter() - t) * 1000

        if measuring:
            stages["warm_analyze_total"].append(total)
            if getattr(r.learning, "cache_hit", False):
                cache_hit_count += 1
            else:
                pipeline_exec_count += 1
            per_kind_total[kind].append(total)
finally:
    loop.close()

# ---------------------------------------------------------------------------
# 3c) Response serialization / cache-write cost, measured separately so it
#     never sits inside the end-to-end timing above.
# ---------------------------------------------------------------------------
resp_sample: Optional[Dict[str, Any]] = None
loop = asyncio.new_event_loop()
try:
    _probe = loop.run_until_complete(
        analyze_mod.analyze(make_request("rich_legit", 2_000_000), None, settings)
    )
finally:
    loop.close()
resp_sample = _probe.model_dump(mode="json")


def _ser():
    rr = analyze_mod.AnalyzeResponse.model_validate(resp_sample)
    json.dumps(rr.model_dump(mode="json"))


for i in range(200):
    _k = analyze_mod._cache_key(make_request("rich_legit", 3_000_000 + i))
    stages["response_build_and_serialize"].append(ms(_ser))
    stages["cache_set"].append(ms(analyze_mod._cache_set, _k, resp_sample,
                                  settings.ai_cache_ttl_sec))

results["workload"] = {
    "warm_analyze_iterations": len(stages["warm_analyze_total"]),
    "cache_hit_count": cache_hit_count,
    "pipeline_exec_count": pipeline_exec_count,
    "cache_hit_ratio": round(cache_hit_count / max(1, cache_hit_count + pipeline_exec_count), 4),
    "persistence": args.persist,
}

for name, values in stages.items():
    record(name, values)
results["pipeline_server_reported_ms_by_request_kind"] = {
    k: stats(v) for k, v in per_kind_total.items()
}

# =============================================================================
# 4) Steady-state sequential throughput (in-process pipeline)
# =============================================================================
reqs = [make_request(KINDS[i % len(KINDS)], 10_000 + i) for i in range(300)]
loop = asyncio.new_event_loop()
try:
    t = time.perf_counter()
    for r in reqs:
        loop.run_until_complete(analyze_mod.analyze(r, None, settings))
    seq_s = time.perf_counter() - t
finally:
    loop.close()
results["sequential_inprocess_throughput_req_per_sec"] = round(len(reqs) / seq_s, 2)

results["process"] = process_metrics()
RESULTS_DIR.mkdir(parents=True, exist_ok=True)
out = RESULTS_DIR / f"components-{args.label}-{SIZE}.json"
out.write_text(json.dumps(results, indent=2), encoding="utf-8")

print(f"\n=== component benchmark: {args.label} / {SIZE} (n={N}) ===")
for name, st in results["stages"].items():
    print(f"{name:34s} p50={st['p50']:8.3f}  p90={st['p90']:8.3f}  p99={st['p99']:8.3f}  max={st['max']:9.3f} ms")
print("model load:", {k: round(v['p50'], 2) for k, v in results["model_load"].items()})
print("in-process sequential req/s:", results["sequential_inprocess_throughput_req_per_sec"])
print("workload:", json.dumps(results["workload"]))

_w = results["stages"].get("warm_analyze_total")
if _w:
    print(f"\n*** PRIMARY METRIC warm analyze(): p50={_w['p50']:.3f}  "
          f"p95={_w['p95']:.3f}  p99={_w['p99']:.3f}  mean={_w['mean']:.3f} ms "
          f"(n={_w['n']})")
    if results["workload"]["pipeline_exec_count"] == 0:
        print("!!! INVALID: every measured request was served from cache.")
    elif results["workload"]["cache_hit_ratio"] > 0.05:
        print(f"!!! WARNING: cache-hit ratio {results['workload']['cache_hit_ratio']} "
              "is too high for a latency benchmark.")
    if _w["stddev"] == 0.0:
        print("!!! INVALID: zero variance — timings are not real measurements.")
print("saved:", out)
