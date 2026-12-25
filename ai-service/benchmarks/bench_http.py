# benchmarks/bench_http.py
# ============================================================
# FALVEX — AI Service HTTP load benchmark
#
# Measures the real /analyze endpoint over HTTP, independently of Gateway
# and Backend. Reports client-observed latency AND the server-reported
# internal processing time (learning.processing_ms) so network/HTTP time
# is never mixed with model processing time.
#
# Scenarios: startup, first request (cold model load), warm single request,
# cache hit, concurrency 2/5/10/20, behavior rollout enabled, org profiles.
#
# Isolation: private model store copy + separate Redis logical DB.
# Run (from ai-service):
#   .venv/Scripts/python.exe benchmarks/bench_http.py --label baseline
# ============================================================

from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

import httpx  # noqa: E402

from _benchutil import (  # noqa: E402
    service_pid,
    AI_SERVICE_ROOT,
    BENCH_ROOT,
    PROD_MODEL_STORE,
    RESULTS_DIR,
    hardware_summary,
    process_metrics,
    read_env_value,
    stats,
)

parser = argparse.ArgumentParser(description="HTTP load benchmark for /analyze")
parser.add_argument("--label", required=True)
parser.add_argument("--store", default="")
parser.add_argument("--source-templates", default="")
parser.add_argument("--redis-db", type=int, default=2)
parser.add_argument("--port", type=int, default=8011)
parser.add_argument("--sequential-samples", type=int, default=400)
parser.add_argument("--concurrency-samples", type=int, default=200)
parser.add_argument("--levels", default="2,5,10,20")
parser.add_argument("--timeout-sec", type=float, default=30.0)
parser.add_argument("--reuse-server", action="store_true", help="Do not start/stop the server")
args = parser.parse_args()

STORE = Path(args.store or (BENCH_ROOT / ".bench_store" / args.label)).resolve()
SOURCE_TEMPLATES = Path(args.source_templates or PROD_MODEL_STORE).resolve()
STORE.mkdir(parents=True, exist_ok=True)
dst_base = STORE / "_base_models"
if not dst_base.exists():
    shutil.copytree(SOURCE_TEMPLATES / "_base_models", dst_base)

BASE = f"http://127.0.0.1:{args.port}"
TOKEN = read_env_value("AI_INTERNAL_TOKEN")
ADMIN_KEY = read_env_value("ADMIN_API_KEY")
RUN = uuid.uuid4().hex[:6]

KINDS = ["minimal", "rich_legit", "rich_suspicious", "behavior", "clearance"]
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

_seq = 0


def make_payload(org: str, kind: str, *, unique_ip: bool = True) -> Dict[str, Any]:
    """Build a /analyze body. unique_ip=True guarantees a response-cache miss."""
    global _seq
    _seq += 1
    i = _seq
    ip = f"203.0.113.{i % 250 + 1}" if unique_ip else "203.0.113.7"
    body: Dict[str, Any] = {
        "phase": "pre_decision", "org_id": org, "request_id": f"bh-{RUN}-{i}",
        "session_id": f"sess-{RUN}-{i % 40}", "ip": ip, "path": "/products",
        "method": "GET", "user_agent": UA_HUMAN,
    }
    if kind == "minimal":
        return body
    body.update({
        "fingerprint_auth": {
            "has_usable_device_fp": True, "device_fp": f"fp_{i % 40}", "device_fp_source": "cookie",
            "ja4": "t13d1516h2_8daaf6152771_b1ff8ab2d16f", "ja4_valid_format": True,
            "edge_server_token_ok": True,
        },
        "ip_reputation": {"score": 4.0, "country": "EG", "city": "Cairo"},
        "rate_limit": {"limited": False, "current_count": i % 30, "limit": 100,
                       "remaining": 70, "window_sec": 60},
        "risk_score_so_far": 8.0,
        "ja4": "t13d1516h2_8daaf6152771_b1ff8ab2d16f",
        "device_fp": f"fp_{i % 40}",
    })
    if kind == "behavior":
        body["behavior"] = {"attributes": BEHAVIOR_HUMAN, "confidence": 0.9,
                            "batch_number": i % 7, "feature_version": 1, "device_type": "mouse"}
    elif kind == "clearance":
        body["js_challenge"] = {"challenged": True, "outcome": "passed", "solve_time_ms": 1450.0,
                                "suspicion_score": 0.05}
        body["clearance"] = {"present": True, "valid": True, "source": "cookie", "ttl_minutes": 60}
    elif kind == "rich_suspicious":
        body["user_agent"] = UA_BOT
        body["ip_reputation"] = {"score": 71.0, "is_proxy": True, "is_datacenter": True}
        body["rate_limit"] = {"limited": True, "current_count": 240, "limit": 100,
                              "remaining": 0, "window_sec": 60}
        body["risk_score_so_far"] = 66.0
        body["fingerprint_auth"] = {"has_usable_device_fp": False}
        body.pop("ja4"); body.pop("device_fp")
        body["js_challenge"] = {"challenged": True, "outcome": "failed", "solve_time_ms": 12.0,
                                "suspicion_score": 0.9, "hard_failure": True}
    return body


class Server:
    def __init__(self) -> None:
        self.proc: Optional[subprocess.Popen] = None
        self.pid: Optional[int] = None   # real interpreter pid (venv launcher spawns a child)
        self.startup_sec: Optional[float] = None

    def start(self) -> None:
        env = dict(os.environ)
        env.update({
            "MODEL_STORE_PATH": str(STORE), "REDIS_DB": str(args.redis_db),
            "RETRAINING_ENABLED": "false", "LOG_LEVEL": "WARNING",
        })
        py = str(AI_SERVICE_ROOT / ".venv" / "Scripts" / "python.exe")
        if not Path(py).exists():
            py = sys.executable
        t = time.perf_counter()
        self.proc = subprocess.Popen(
            [py, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1",
             "--port", str(args.port), "--log-level", "warning", "--no-access-log"],
            cwd=str(AI_SERVICE_ROOT), env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        deadline = time.perf_counter() + 120
        while time.perf_counter() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError("server exited during startup")
            try:
                if httpx.get(f"{BASE}/ready", timeout=2.0).status_code == 200:
                    self.startup_sec = round(time.perf_counter() - t, 3)
                    self.pid = service_pid(self.proc.pid)
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.05)
        raise RuntimeError("server did not become ready")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def provision(client: httpx.Client, org: str, size: str) -> Dict[str, Any]:
    """Real provisioning path: POST /admin/provision, poll status until ready."""
    t = time.perf_counter()
    r = client.post(f"{BASE}/admin/provision", json={"org_id": org, "size": size},
                    headers={"x-admin-key": ADMIN_KEY}, timeout=30)
    first = r.json()
    deadline = time.perf_counter() + 600
    status: Dict[str, Any] = {}
    while time.perf_counter() < deadline:
        s = client.get(f"{BASE}/admin/provision/{org}/status",
                       headers={"x-admin-key": ADMIN_KEY}, timeout=30)
        status = s.json()
        if status.get("status") in ("ready", "failed"):
            break
        time.sleep(0.2)
    return {"http": r.status_code, "first": first, "final": status,
            "wall_sec": round(time.perf_counter() - t, 2)}


def summarize(lat: List[float], server_ms: List[float], errors: int, timeouts: int,
              wall: float, cpu0: Dict[str, Any], cpu1: Dict[str, Any], n: int) -> Dict[str, Any]:
    cores = (cpu1.get("cpu_sec") or 0) - (cpu0.get("cpu_sec") or 0)
    out: Dict[str, Any] = {
        "samples": n, "errors": errors, "timeouts": timeouts,
        "error_rate": round(errors / n, 5) if n else None,
        "timeout_rate": round(timeouts / n, 5) if n else None,
        "wall_sec": round(wall, 3),
        "throughput_req_per_sec": round(n / wall, 2) if wall else None,
        "client_latency_ms": stats(lat),
        "server_internal_processing_ms": stats(server_ms),
        "over_100ms": sum(1 for v in lat if v > 100),
        "over_100ms_pct": round(100 * sum(1 for v in lat if v > 100) / len(lat), 2) if lat else None,
        "over_2500ms": sum(1 for v in lat if v > 2500),
        "server_cpu_sec_used": round(cores, 3),
        "server_cpu_utilization_pct_of_machine": round(100 * cores / wall / (os.cpu_count() or 1), 1) if wall else None,
        "server_cpu_cores_used_avg": round(cores / wall, 2) if wall else None,
        "server_working_set_mb": cpu1.get("working_set_mb"),
        "server_peak_working_set_mb": cpu1.get("peak_working_set_mb"),
        "server_private_mb": cpu1.get("private_mb"),
    }
    return out


async def run_level(client: httpx.AsyncClient, org: str, concurrency: int, total: int,
                    kinds: List[str]) -> Dict[str, Any]:
    lat: List[float] = []
    server_ms: List[float] = []
    per_worker = max(1, total // concurrency)
    counter = {"n": 0, "errors": 0, "timeouts": 0}

    async def worker(w: int) -> None:
        for _ in range(per_worker):
            kind = kinds[counter["n"] % len(kinds)]
            counter["n"] += 1
            body = make_payload(org, kind)
            t = time.perf_counter()
            try:
                r = await client.post("/analyze", json=body,
                                      headers={"x-ai-token": TOKEN}, timeout=args.timeout_sec)
                dt = (time.perf_counter() - t) * 1000
                if r.status_code != 200:
                    counter["errors"] += 1
                    continue
                lat.append(dt)
                try:
                    server_ms.append(float(r.json().get("learning", {}).get("processing_ms") or 0))
                except Exception:
                    pass
            except httpx.TimeoutException:
                counter["timeouts"] += 1
            except httpx.HTTPError as exc:
                counter["errors"] += 1
                print(f"  [transport error @concurrency={concurrency}] {type(exc).__name__}: {exc} "
                      f"| server alive={server.proc is not None and server.proc.poll() is None}")

    pid = server.pid
    cpu0 = process_metrics(pid)
    t = time.perf_counter()
    try:
        await asyncio.gather(*(worker(w) for w in range(concurrency)))
    finally:
        wall = time.perf_counter() - t
        cpu1 = process_metrics(pid)
    return summarize(lat, server_ms, counter["errors"], counter["timeouts"], wall, cpu0, cpu1,
                     per_worker * concurrency)


server: Server = Server()
results: Dict[str, Any] = {
    "label": args.label,
    "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    "hardware": hardware_summary(),
    "config": {
        "port": args.port, "redis_db": args.redis_db, "model_store": str(STORE),
        "sequential_samples": args.sequential_samples,
        "concurrency_samples": args.concurrency_samples,
        "levels": [int(x) for x in args.levels.split(",")],
        "client_timeout_sec": args.timeout_sec,
        "uvicorn_workers": 1,
        "request_kinds": KINDS,
    },
}

server.start()
print("startup (spawn -> /ready 200):", server.startup_sec, "s",
      "| service pid:", server.pid, "| launcher pid:", server.proc.pid if server.proc else None,
      "| rss after start MB:", process_metrics(server.pid).get("working_set_mb"))
results["service_pid"] = server.pid
results["memory_after_startup"] = process_metrics(server.pid)
results["startup_sec"] = server.startup_sec

try:
    with httpx.Client(timeout=30.0) as c:
        # HTTP + network floor: trivial endpoint, no model work
        floor = []
        for _ in range(200):
            t = time.perf_counter()
            c.get(f"{BASE}/health")
            floor.append((time.perf_counter() - t) * 1000)
        results["http_floor_health_ms"] = stats(floor)

        orgs = {s: f"bench-{args.label}-{s}" for s in ("small", "medium", "large")}
        prov = {}
        for size, org in orgs.items():
            prov[size] = provision(c, org, size)
            print(f"provision {size}: {prov[size]['wall_sec']}s status={prov[size]['final'].get('status')} "
                  f"version={prov[size]['final'].get('model_version')} source={prov[size]['final'].get('training_source')}")
        results["provisioning"] = prov
        ORG = orgs["medium"]

        # ---- behavior rollout "enabled" for a bench org (operator-style state) ----
        import redis as _redis
        rc = _redis.Redis(host="127.0.0.1", port=6379, db=args.redis_db, decode_responses=True)
        be_org = f"bench-{args.label}-behavior"
        provision(c, be_org, "medium")
        rc.set(f"falvex:behavior:state:{be_org}", json.dumps({
            "org_id": be_org, "training_status": "ready", "n_samples": 1000,
            "evaluated": True, "evaluation_passed": True, "rollout_mode": "shadow",
            "feature_version": 1, "model_version": "behavior-v1",
        }))

    async def run_all() -> None:
      headers = {"x-ai-token": TOKEN}
      limits = httpx.Limits(max_connections=64, max_keepalive_connections=64)
      async with httpx.AsyncClient(base_url=BASE, headers=headers, limits=limits,
                                   timeout=args.timeout_sec) as client:
        # ---------------- first request after model available (cold in-process load) ----------------
        # Orgs below were provisioned AFTER startup and never scored by this process.
        for size, org in orgs.items():
            fresh = f"bench-{args.label}-cold-{size}"
            with httpx.Client(timeout=30.0) as c2:
                provision(c2, fresh, size)
            lat = []
            for _ in range(6):
                body = make_payload(fresh, "rich_legit")
                t = time.perf_counter()
                r = await client.post("/analyze", json=body)
                lat.append((time.perf_counter() - t) * 1000)
            results.setdefault("first_request_after_model_available", {})[size] = {
                "requests_in_order_ms": [round(x, 2) for x in lat],
                "first_ms": round(lat[0], 2),
                "warm_after_ms": stats(lat[1:]),
            }
            print(f"first-request {size}: {lat[0]:.1f} ms (then {[round(x,1) for x in lat[1:]]})")

        # ---------------- warm sequential (cache-busting) ----------------
        pid = server.pid
        cpu0 = process_metrics(pid)
        lat, sms, errs = [], [], 0
        t_all = time.perf_counter()
        for i in range(args.sequential_samples):
            kind = KINDS[i % len(KINDS)]
            t = time.perf_counter()
            try:
                r = await client.post("/analyze", json=make_payload(ORG, kind))
                dt = (time.perf_counter() - t) * 1000
                if r.status_code != 200:
                    errs += 1
                    continue
                lat.append(dt)
                sms.append(float(r.json()["learning"]["processing_ms"] or 0))
            except httpx.HTTPError:
                errs += 1
        wall = time.perf_counter() - t_all
        results["warm_sequential"] = summarize(lat, sms, errs, 0, wall, cpu0, process_metrics(pid),
                                               args.sequential_samples)
        s = results["warm_sequential"]
        print(f"warm sequential n={len(lat)}: client p50={s['client_latency_ms']['p50']} p95={s['client_latency_ms']['p95']} "
              f"p99={s['client_latency_ms']['p99']} max={s['client_latency_ms']['max']} | "
              f"internal p50={s['server_internal_processing_ms']['p50']} max={s['server_internal_processing_ms']['max']}")

        # ---------------- cache hit ----------------
        lat, sms = [], []
        body = make_payload(ORG, "rich_legit", unique_ip=False)
        for i in range(300):
            t = time.perf_counter()
            r = await client.post("/analyze", json=body)
            lat.append((time.perf_counter() - t) * 1000)
            sms.append(float(r.json()["learning"]["processing_ms"] or 0))
        results["cache_hit"] = {"client_latency_ms": stats(lat), "server_internal_processing_ms": stats(sms),
                                "cache_hit_flag": r.json()["learning"].get("cache_hit")}
        print(f"cache hit: client p50={stats(lat)['p50']} ms")

        # ---------------- concurrency levels ----------------
        results["concurrency"] = {}
        for level in [int(x) for x in args.levels.split(",")]:
            res = await run_level(client, ORG, level, args.concurrency_samples, KINDS)
            results["concurrency"][str(level)] = res
            cl = res["client_latency_ms"]
            print(f"concurrency={level:2d}: rps={res['throughput_req_per_sec']:7.2f} client p50={cl['p50']:8.2f} "
                  f"p95={cl['p95']:8.2f} p99={cl['p99']:9.2f} max={cl['max']:9.2f} errs={res['errors']} "
                  f"t/o={res['timeouts']} cpu_cores={res['server_cpu_cores_used_avg']} ws={res['server_working_set_mb']}MB")

        # ---------------- behavior rollout enabled (shadow) ----------------
        lat, sms = [], []
        for i in range(150):
            t = time.perf_counter()
            r = await client.post("/analyze", json=make_payload(be_org, "behavior"))
            lat.append((time.perf_counter() - t) * 1000)
            j = r.json()
            sms.append(float(j["learning"]["processing_ms"] or 0))
        results["behavior_shadow"] = {
            "client_latency_ms": stats(lat), "server_internal_processing_ms": stats(sms),
            "behavior_block": j.get("behavior"),
        }
        print("behavior shadow:", j.get("behavior"))

        # ---------------- per org profile ----------------
        results["org_profiles"] = {}
        for size, org in orgs.items():
            lat, sms = [], []
            for i in range(150):
                t = time.perf_counter()
                r = await client.post("/analyze", json=make_payload(org, KINDS[i % len(KINDS)]))
                lat.append((time.perf_counter() - t) * 1000)
                sms.append(float(r.json()["learning"]["processing_ms"] or 0))
            results["org_profiles"][size] = {"client_latency_ms": stats(lat),
                                             "server_internal_processing_ms": stats(sms)}
            print(f"profile {size}: internal p50={stats(sms)['p50']} p99={stats(sms)['p99']} max={stats(sms)['max']}")

        # ---------------- response contract snapshot ----------------
        r = await client.post("/analyze", json=make_payload(ORG, "rich_legit"))
        results["response_keys"] = sorted(r.json().keys())
        results["sample_recommendation"] = r.json().get("recommendation")
        results["sample_anomaly_score"] = r.json().get("anomaly", {}).get("score")

    try:
        asyncio.run(run_all())
    except Exception as exc:  # keep partial results; never silently lose a baseline
        results["aborted"] = f"{type(exc).__name__}: {exc}"
        print("ABORTED:", results["aborted"])
finally:
    if not args.reuse_server:
        server.stop()

RESULTS_DIR.mkdir(parents=True, exist_ok=True)
out = RESULTS_DIR / f"http-{args.label}.json"
out.write_text(json.dumps(results, indent=2), encoding="utf-8")
print("saved:", out)
