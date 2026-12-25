# benchmarks/bench_model_quality.py
# ============================================================
# FALVEX — AI Service
# Phase 9 — model size / accuracy configuration benchmark
#
# Compares multiple HalfSpaceTrees configurations for:
#   1) the request anomaly detector (AnomalyDetector)
#   2) the independent behavior detector (BehaviorDetector)
#
# Methodology:
#   • ONE independent evaluation dataset, generated with a different seed/org
#     than the training data (clean train never overlaps eval scenarios).
#   • Same training loop (score_and_learn over clean scenarios), same eval
#     order, same thresholds for every configuration.
#   • Ranking metrics (PR-AUC / ROC-AUC) are reported separately from binary
#     classification metrics (at fixed thresholds) so a model that ranks well
#     but is poorly calibrated is not mistaken for a good binary classifier.
#   • Model size is the real persisted FVM blob size + raw state pickle size.
#   • Inference latency, training time, CPU time and approximate RAM are
#     measured with the same harness for every configuration.
#
# Usage:
#   python benchmarks/bench_model_quality.py
#   python benchmarks/bench_model_quality.py --train-clean 2400 --output benchmarks/results/model-quality-phase9.json
# ============================================================

from __future__ import annotations

import argparse
import json
import math
import os
import pickle
import statistics
import sys
import tempfile
import time
import tracemalloc
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

import numpy as np

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

from app.config import Settings  # noqa: E402
from app.models.anomaly_detector import build_anomaly_detector  # noqa: E402
from app.models.behavior_detector import build_behavior_detector  # noqa: E402
from app.features.behavior_features import (  # noqa: E402
    BEHAVIOR_FEATURE_ORDER,
    behavior_dict_to_vector,
)
from app.persistence.model_store import ModelStore  # noqa: E402
from app.training.behavior_evaluation import (  # noqa: E402
    evaluate_behavior_detector,
    generate_evaluation_dataset,
)
from app.training.behavior_training import (  # noqa: E402
    generate_synthetic_clean_behavior_attributes,
    generate_synthetic_clean_training_set,
)
from app.training.datasets import (  # noqa: E402
    EVAL_KINDS,
    is_clean_kind,
    iter_dataset_features,
)

RESULTS_DIR = AI_SERVICE_ROOT / "benchmarks" / "results"

# -----------------------------------------------------------------------------
# Metrics
# -----------------------------------------------------------------------------

def _average_precision(scores: Sequence[float], labels: Sequence[int]) -> float:
    """PR-AUC as average precision (step-wise precision over recall)."""
    if not scores:
        return 0.0
    order = sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)
    total_pos = sum(1 for y in labels if y == 1)
    if total_pos == 0:
        return 0.0
    tp = 0
    fp = 0
    prev_recall = 0.0
    ap = 0.0
    for idx in order:
        if labels[idx] == 1:
            tp += 1
        else:
            fp += 1
        if labels[idx] == 1:
            recall = tp / total_pos
            precision = tp / (tp + fp)
            ap += (recall - prev_recall) * precision
            prev_recall = recall
    return float(ap)


def _roc_auc(scores: Sequence[float], labels: Sequence[int]) -> float:
    """Rank-based ROC-AUC (ties handled with average ranks)."""
    if not scores:
        return 0.0
    n_pos = sum(1 for y in labels if y == 1)
    n_neg = len(labels) - n_pos
    if n_pos == 0 or n_neg == 0:
        return 0.0
    arr = np.asarray(scores, dtype=float)
    y = np.asarray(labels, dtype=int)
    order = np.argsort(arr, kind="mergesort")
    sorted_scores = arr[order]
    ranks = np.empty(len(arr), dtype=float)
    i = 0
    while i < len(arr):
        j = i
        while j + 1 < len(arr) and sorted_scores[j + 1] == sorted_scores[i]:
            j += 1
        avg_rank = (i + j) / 2.0 + 1.0
        ranks[order[i:j + 1]] = avg_rank
        i = j + 1
    sum_pos_ranks = float(ranks[y == 1].sum())
    return float((sum_pos_ranks - n_pos * (n_pos + 1) / 2.0) / (n_pos * n_neg))


def _binary_metrics(
    scores: Sequence[float],
    labels: Sequence[int],
    threshold: float,
) -> Dict[str, Any]:
    tp = fp = tn = fn = 0
    for score, label in zip(scores, labels):
        pred = 1 if score >= threshold else 0
        if pred == 1 and label == 1:
            tp += 1
        elif pred == 1 and label == 0:
            fp += 1
        elif pred == 0 and label == 0:
            tn += 1
        else:
            fn += 1
    precision = tp / (tp + fp) if (tp + fp) else 0.0
    recall = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
    fpr = fp / (fp + tn) if (fp + tn) else 0.0
    fnr = fn / (fn + tp) if (fn + tp) else 0.0
    accuracy = (tp + tn) / len(labels) if labels else 0.0
    return {
        "threshold": threshold,
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
        "fpr": round(fpr, 4),
        "fnr": round(fnr, 4),
        "accuracy": round(accuracy, 4),
        "confusion_matrix": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
    }


def _score_stats(scores: Sequence[float]) -> Dict[str, float]:
    if not scores:
        return {"n": 0, "mean": 0.0, "median": 0.0, "p95": 0.0, "min": 0.0, "max": 0.0}
    arr = sorted(scores)
    return {
        "n": len(arr),
        "mean": round(statistics.fmean(arr), 4),
        "median": round(statistics.median(arr), 4),
        "p95": round(float(np.percentile(arr, 95)), 4),
        "min": round(arr[0], 4),
        "max": round(arr[-1], 4),
    }


def _latency_stats(values_ms: Sequence[float]) -> Dict[str, float]:
    if not values_ms:
        return {"n": 0}
    arr = sorted(values_ms)
    return {
        "n": len(arr),
        "mean": round(statistics.fmean(arr), 5),
        "p50": round(float(np.percentile(arr, 50)), 5),
        "p95": round(float(np.percentile(arr, 95)), 5),
        "p99": round(float(np.percentile(arr, 99)), 5),
    }


def _full_metrics(
    scores: Sequence[float],
    labels: Sequence[int],
    scenarios: Sequence[str],
    *,
    thresholds: Sequence[float],
) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "ranking": {
            "pr_auc": round(_average_precision(scores, labels), 4),
            "roc_auc": round(_roc_auc(scores, labels), 4),
            "n_samples": len(labels),
            "n_positive": sum(1 for y in labels if y == 1),
            "n_negative": sum(1 for y in labels if y == 0),
        },
        "binary": {},
        "per_scenario": {},
    }
    for threshold in thresholds:
        out["binary"][f"{threshold:.2f}"] = _binary_metrics(scores, labels, threshold)

    by_scenario: Dict[str, List[Tuple[float, int]]] = {}
    for score, label, scenario in zip(scores, labels, scenarios):
        by_scenario.setdefault(scenario, []).append((score, label))
    for scenario, pairs in sorted(by_scenario.items()):
        sc = [s for s, _ in pairs]
        ys = [y for _, y in pairs]
        entry: Dict[str, Any] = {
            "samples": len(pairs),
            "label": "positive" if ys[0] == 1 else "negative",
            "score": _score_stats(sc),
        }
        # Detection rate (positive) / FPR (negative) at the primary threshold
        primary = thresholds[0]
        if ys[0] == 1:
            entry["detection_rate"] = round(
                sum(1 for s in sc if s >= primary) / len(sc), 4
            )
        else:
            entry["false_positive_rate"] = round(
                sum(1 for s in sc if s >= primary) / len(sc), 4
            )
        out["per_scenario"][scenario] = entry

    # Raw per-sample scores so any threshold can be evaluated exactly without
    # re-running training. Aggregates alone cannot answer "what happens at
    # 0.55?" because the score distribution is not recoverable from them.
    out["per_sample"] = [
        {"score": round(float(s), 6), "label": int(y), "scenario": str(sc)}
        for s, y, sc in zip(scores, labels, scenarios)
    ]
    return out


# -----------------------------------------------------------------------------
# Dataset prep (independent train / eval)
# -----------------------------------------------------------------------------

def _strip_internal(features: Dict[str, Any]) -> Dict[str, float]:
    """Drop generator-only keys (e.g. _event_ts) so evaluation matches /analyze."""
    out: Dict[str, float] = {}
    for k, v in features.items():
        if str(k).startswith("_"):
            continue
        try:
            fv = float(v)
        except (TypeError, ValueError):
            continue
        if math.isfinite(fv):
            out[str(k)] = fv
    return out


def build_anomaly_datasets(
    *,
    train_clean: int,
    eval_clean: int,
    eval_attacks: int,
) -> Tuple[List[Dict[str, float]], List[Dict[str, float]], List[int], List[str]]:
    # Training: clean scenarios only, train-only org + seed salt.
    train_feats: List[Dict[str, float]] = []
    n_normal = int(train_clean * 0.62)
    n_mild = int(train_clean * 0.21)
    n_sens_ok = train_clean - n_normal - n_mild
    for kind, feats in iter_dataset_features(
        "bench-anomaly-train",
        n_normal=n_normal,
        n_mild=n_mild,
        n_sensitive_ok=n_sens_ok,
        n_suspicious=0,
        n_sensitive_bad=0,
        seed_salt=7001,
    ):
        if is_clean_kind(kind):
            train_feats.append(_strip_internal(feats))

    # Independent evaluation: different org + seed salt, clean + all eval kinds.
    clean_normal = int(eval_clean * 0.55)
    clean_mild = int(eval_clean * 0.25)
    clean_sens = eval_clean - clean_normal - clean_mild
    eval_feats: List[Dict[str, float]] = []
    eval_labels: List[int] = []
    eval_scenarios: List[str] = []
    for kind, feats in iter_dataset_features(
        "bench-anomaly-eval",
        n_normal=clean_normal,
        n_mild=clean_mild,
        n_sensitive_ok=clean_sens,
        n_suspicious=max(1, int(eval_attacks * 0.22)),
        n_sensitive_bad=max(1, eval_attacks - int(eval_attacks * 0.22)),
        seed_salt=9001,
    ):
        eval_feats.append(_strip_internal(feats))
        eval_labels.append(0 if is_clean_kind(kind) else 1)
        eval_scenarios.append(kind)
    return train_feats, eval_feats, eval_labels, eval_scenarios


def _model_sizes(model: Any) -> Dict[str, int]:
    if hasattr(model, "export_state"):
        tmp = Path(tempfile.mkdtemp(prefix="falvex-bench-size-"))
        try:
            settings = Settings(_env_file=None, model_store_path=str(tmp))
            store = ModelStore(root=tmp, settings=settings)
            payload = store.build_payload(model)
            blob = store.encode_payload(payload)
            raw_state = pickle.dumps(model.export_state(), protocol=pickle.HIGHEST_PROTOCOL)
            return {
                "fvm_blob_bytes": len(blob),
                "raw_state_pickle_bytes": len(raw_state),
            }
        finally:
            import shutil
            shutil.rmtree(tmp, ignore_errors=True)

    # BehaviorDetector persists as joblib(to_dict, compress=3) — measure the
    # same artifact shape in a temp file.
    import joblib
    import shutil

    tmp_dir = Path(tempfile.mkdtemp(prefix="falvex-bench-bsize-"))
    try:
        artifact = tmp_dir / "behavior.joblib"
        state = model.to_dict()
        joblib.dump(state, str(artifact), compress=3)
        return {
            "joblib_blob_bytes": artifact.stat().st_size,
            "raw_state_pickle_bytes": len(
                pickle.dumps(state, protocol=pickle.HIGHEST_PROTOCOL)
            ),
        }
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _approx_ram_kb(builder, model: Any, *, copies: int = 4) -> float:
    """Approximate retained RAM per model via tracemalloc on cloned states."""
    state = model.export_state()
    tracemalloc.start()
    try:
        before = tracemalloc.get_traced_memory()[0]
        clones = []
        for _ in range(copies):
            clone = builder()
            clone.import_state(state)
            clones.append(clone)
        after = tracemalloc.get_traced_memory()[0]
        del clones
    finally:
        tracemalloc.stop()
    return round(max(0.0, (after - before) / copies / 1024.0), 2)


# -----------------------------------------------------------------------------
# Anomaly config benchmark
# -----------------------------------------------------------------------------

ANOMALY_CONFIGS: List[Dict[str, Any]] = [
    {"name": "baseline_30_12_250", "n_trees": 30, "height": 12, "window_size": 250},
    {"name": "24_12_250", "n_trees": 24, "height": 12, "window_size": 250},
    {"name": "20_10_250", "n_trees": 20, "height": 10, "window_size": 250},
    {"name": "16_10_250", "n_trees": 16, "height": 10, "window_size": 250},
    {"name": "12_10_250", "n_trees": 12, "height": 10, "window_size": 250},
    {"name": "10_8_250", "n_trees": 10, "height": 8, "window_size": 250},
    {"name": "16_12_250", "n_trees": 16, "height": 12, "window_size": 250},
    {"name": "20_10_200", "n_trees": 20, "height": 10, "window_size": 200},
]


def benchmark_anomaly(
    train_feats: List[Dict[str, float]],
    eval_feats: List[Dict[str, float]],
    eval_labels: List[int],
    eval_scenarios: List[str],
    *,
    thresholds: Sequence[float] = (0.50, 0.75),
    only_config: str = "",
) -> Dict[str, Any]:
    results: List[Dict[str, Any]] = []
    configs = [
        c for c in ANOMALY_CONFIGS
        if not only_config or c["name"] == only_config
    ]
    for cfg in configs:
        params = {k: cfg[k] for k in ("n_trees", "height", "window_size")}
        model = build_anomaly_detector("bench-anomaly", seed=42, **params)
        t0 = time.perf_counter()
        cpu0 = time.process_time()
        learned = 0
        for feats in train_feats:
            _score, learn = model.score_and_learn(feats)
            if learn.learned:
                learned += 1
        train_ms = (time.perf_counter() - t0) * 1000.0
        train_cpu = time.process_time() - cpu0

        scores: List[float] = []
        latencies: List[float] = []
        for feats in eval_feats:
            t = time.perf_counter()
            res = model.score_one(feats)
            latencies.append((time.perf_counter() - t) * 1000.0)
            scores.append(float(res.score))

        metrics = _full_metrics(
            scores, eval_labels, eval_scenarios, thresholds=thresholds
        )
        sizes = _model_sizes(model)
        ram_kb = _approx_ram_kb(
            lambda p=params: build_anomaly_detector("bench-anomaly", seed=42, **p),
            model,
        )
        entry = {
            "name": cfg["name"],
            "config": dict(params),
            "trained_samples": len(train_feats),
            "learned": learned,
            "training_ms": round(train_ms, 2),
            "training_cpu_ms": round(train_cpu * 1000.0, 2),
            "inference_ms": _latency_stats(latencies),
            "model_size": sizes,
            "approx_ram_kb": ram_kb,
            **metrics,
        }
        results.append(entry)
        primary = metrics["binary"][f"{thresholds[0]:.2f}"]
        print(
            f"[anomaly] {cfg['name']:<20} "
            f"pr_auc={metrics['ranking']['pr_auc']:.4f} "
            f"roc_auc={metrics['ranking']['roc_auc']:.4f} "
            f"prec={primary['precision']:.3f} rec={primary['recall']:.3f} "
            f"f1={primary['f1']:.3f} fpr={primary['fpr']:.3f} fnr={primary['fnr']:.3f} "
            f"blob={sizes['fvm_blob_bytes']}B ram={ram_kb}KB "
            f"train={train_ms:.0f}ms p95={entry['inference_ms']['p95']:.4f}ms",
            flush=True,
        )
    return {
        "dataset": {
            "train_clean": len(train_feats),
            "eval_total": len(eval_feats),
            "eval_positive": sum(1 for y in eval_labels if y == 1),
            "eval_negative": sum(1 for y in eval_labels if y == 0),
            "eval_scenarios": sorted(set(eval_scenarios)),
            "thresholds": list(thresholds),
        },
        "configs": results,
    }


# -----------------------------------------------------------------------------
# Behavior detector config benchmark
# -----------------------------------------------------------------------------

BEHAVIOR_CONFIGS: List[Dict[str, Any]] = [
    {"name": "baseline_15_10_500", "n_trees": 15, "height": 10, "window_size": 500},
    {"name": "15_10_100", "n_trees": 15, "height": 10, "window_size": 100},
    {"name": "15_10_50", "n_trees": 15, "height": 10, "window_size": 50},
    {"name": "10_8_50", "n_trees": 10, "height": 8, "window_size": 50},
    {"name": "20_10_50", "n_trees": 20, "height": 10, "window_size": 50},
    {"name": "15_8_50", "n_trees": 15, "height": 8, "window_size": 50},
]


def benchmark_behavior(*, train_samples: int = 200) -> Dict[str, Any]:
    train_vectors = generate_synthetic_clean_training_set(
        train_samples, seed="behavior-bench-train"
    )
    clean_eval, bot_eval = generate_evaluation_dataset(
        n_clean=100, n_bot=50, seed="behavior-bench-eval"
    )
    results: List[Dict[str, Any]] = []
    for cfg in BEHAVIOR_CONFIGS:
        params = {k: cfg[k] for k in ("n_trees", "height", "window_size")}
        detector = build_behavior_detector("bench-behavior", seed=42, **params)
        t0 = time.perf_counter()
        for vector in train_vectors:
            detector.learn_one(vector)
        train_ms = (time.perf_counter() - t0) * 1000.0
        metrics = evaluate_behavior_detector(
            detector, clean_eval, bot_eval, anomaly_threshold=0.60
        ).to_dict()
        latencies: List[float] = []
        for vector in clean_eval[:50] + bot_eval[:50]:
            t = time.perf_counter()
            detector.score_one(vector)
            latencies.append((time.perf_counter() - t) * 1000.0)
        sizes = _model_sizes(detector)
        entry = {
            "name": cfg["name"],
            "config": dict(params),
            "trained_samples": len(train_vectors),
            "learned": detector.n_learned,
            "ready": detector.is_ready(),
            "training_ms": round(train_ms, 2),
            "inference_ms": _latency_stats(latencies),
            "model_size": sizes,
            "evaluation": metrics,
        }
        results.append(entry)
        print(
            f"[behavior] {cfg['name']:<20} "
            f"fpr={metrics['clean']['fpr']:.3f} "
            f"det={metrics['bot']['detection_rate']:.3f} "
            f"passed={metrics['passed']} "
            f"blob={sizes['joblib_blob_bytes']}B train={train_ms:.0f}ms",
            flush=True,
        )
    return {
        "dataset": {
            "train_clean": len(train_vectors),
            "eval_clean": len(clean_eval),
            "eval_bot": len(bot_eval),
            "threshold": 0.60,
        },
        "configs": results,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="FALVEX model config quality benchmark")
    parser.add_argument("--train-clean", type=int, default=2400)
    parser.add_argument("--eval-clean", type=int, default=430)
    parser.add_argument("--eval-attacks", type=int, default=350)
    parser.add_argument(
        "--output",
        default=str(RESULTS_DIR / "model-quality-phase9.json"),
    )
    parser.add_argument("--skip-anomaly", action="store_true")
    parser.add_argument("--skip-behavior", action="store_true")
    parser.add_argument(
        "--thresholds",
        default="0.50,0.75",
        help="Comma-separated binary decision thresholds to evaluate.",
    )
    parser.add_argument(
        "--only-config",
        default="",
        help="Restrict the anomaly sweep to a single named configuration.",
    )
    args = parser.parse_args()
    thresholds = tuple(float(x) for x in args.thresholds.split(",") if x.strip())

    started = time.time()
    report: Dict[str, Any] = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "methodology": {
            "train_eval_independent": True,
            "train_seed_salt": 7001,
            "eval_seed_salt": 9001,
            "thresholds": list(thresholds),
            "metrics_note": (
                "Ranking metrics (PR-AUC, ROC-AUC) use continuous calibrated scores; "
                "binary metrics use fixed thresholds on the same scores."
            ),
        },
    }

    if not args.skip_anomaly:
        print("Building independent anomaly train/eval datasets...", flush=True)
        train_feats, eval_feats, eval_labels, eval_scenarios = build_anomaly_datasets(
            train_clean=args.train_clean,
            eval_clean=args.eval_clean,
            eval_attacks=args.eval_attacks,
        )
        print(
            f"  train_clean={len(train_feats)} eval={len(eval_feats)} "
            f"(pos={sum(eval_labels)}, neg={len(eval_labels)-sum(eval_labels)})",
            flush=True,
        )
        report["anomaly"] = benchmark_anomaly(
            train_feats, eval_feats, eval_labels, eval_scenarios,
            thresholds=thresholds, only_config=args.only_config,
        )

    if not args.skip_behavior:
        report["behavior"] = benchmark_behavior()

    report["duration_sec"] = round(time.time() - started, 2)
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"Wrote {out_path} ({report['duration_sec']}s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
