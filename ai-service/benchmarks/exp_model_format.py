# benchmarks/exp_model_format.py
# ============================================================
# Standalone experiment (does not modify production code):
#   1) Can a fast "pickle protocol 5 + zlib" file be read back by joblib.load
#      with identical model state?  (joblib's own NumpyPickler is ~10x slower)
#   2) How long do the persistence operations take for the CURRENT artifact?
#   3) How do smaller HalfSpaceTrees configurations compare on size, save/load
#      time, scoring speed and score agreement with the current configuration?
#      (Statistical quality on held-out data is evaluated separately in
#      Phase 4 — this only establishes the cost/consistency trade-off.)
# ============================================================
from __future__ import annotations

import copy
import io
import json
import os
import pickle
import sys
import tempfile
import time
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import joblib  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _benchutil import PROD_MODEL_STORE  # noqa: E402

from app.config import get_settings  # noqa: E402
from app.models.anomaly_detector import AnomalyDetector  # noqa: E402
from app.training.initial_training import PROFILES, OrgSize, iter_bootstrap_features  # noqa: E402


def ms(fn, *a, **k):
    t = time.perf_counter()
    r = fn(*a, **k)
    return (time.perf_counter() - t) * 1000.0, r


def count_objects(obj, seen=None):
    seen = seen if seen is not None else set()
    if id(obj) in seen:
        return 0
    seen.add(id(obj))
    n = 1
    if isinstance(obj, dict):
        for k, v in obj.items():
            n += count_objects(k, seen) + count_objects(v, seen)
    elif isinstance(obj, (list, tuple, set, frozenset)):
        for v in obj:
            n += count_objects(v, seen)
    elif hasattr(obj, "__dict__"):
        n += count_objects(vars(obj), seen)
    return n


out = {}
tpl = PROD_MODEL_STORE / "_base_models" / "medium" / "anomaly.joblib"
t_load_joblib, payload = ms(joblib.load, tpl)
out["current_artifact"] = {
    "file_kb": round(tpl.stat().st_size / 1024, 1),
    "joblib_load_ms": round(t_load_joblib, 1),
}

# joblib.dump time (to a temp file, same as production compress=3)
with tempfile.TemporaryDirectory() as d:
    p = Path(d) / "a.joblib"
    t1, _ = ms(joblib.dump, payload, p, compress=3)
    out["current_artifact"]["joblib_dump_ms"] = round(t1, 1)
    out["current_artifact"]["joblib_file_kb"] = round(p.stat().st_size / 1024, 1)

    # pickle + zlib fast path
    t2, raw = ms(pickle.dumps, payload, protocol=5)
    t3, comp = ms(zlib.compress, raw, 3)
    q = Path(d) / "b.joblib"
    q.write_bytes(comp)
    t4, loaded = ms(joblib.load, q)
    back = loaded["algorithm"]["river_model"] if isinstance(loaded, dict) else None
    orig = payload["algorithm"]["river_model"]
    out["fast_path"] = {
        "pickle_dumps_ms": round(t2, 1),
        "zlib_compress_ms": round(t3, 1),
        "joblib_load_of_fast_file_ms": round(t4, 1),
        "fast_file_kb": round(q.stat().st_size / 1024, 1),
        "readable_by_joblib": isinstance(loaded, dict),
    }
    # score agreement between original and re-loaded model
    feats = {}
    for _kind, f in iter_bootstrap_features("exp-org", PROFILES[OrgSize.MEDIUM]):
        feats = f
        break
    s1 = orig.score_one({k: v for k, v in feats.items() if not k.startswith("_")})
    s2 = back.score_one({k: v for k, v in feats.items() if not k.startswith("_")})
    out["fast_path"]["score_orig_vs_reloaded"] = [round(s1, 6), round(s2, 6)]
    t5, r = ms(pickle.loads, raw)
    out["fast_path"]["pickle_loads_ms"] = round(t5, 1)

print(json.dumps(out, indent=2))
