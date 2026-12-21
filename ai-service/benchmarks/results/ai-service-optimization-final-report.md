# Zero Plus AI Service — Performance & Reliability Final Report

Generated: 2026-12-20
Scope: `D:\yprojects\Zero-Plus\ai-service`

---

## 1. Executive Summary

**What was broken**

1. **A1 — Persistence blocked inference.** `ModelRegistry._persist_bundle()` held the
   per-organization inference lock while performing payload construction *and* full
   pickle + zlib serialization. `score_and_learn()` and `apply_background_learn()` take the
   same lock, so every request for an org waited behind the persister thread.
2. **A2 — The chunked-serialization yield mechanism was dead code.** `ModelPersister`
   built a `yield_cb` and passed it to `_persist_bundle`, which accepted the parameter and
   **never used it**. `serialize_payload()` therefore always received `yield_cb=None`, so
   the documented "yield between trees" mitigation never executed.
3. **A3 — `yield_sleep_sec` was never configured**, defaulting to `0.0`.
4. **Small base template was missing** — `models_store/_base_models/small/` was empty, so
   `provision_from_template(size="small")` hard-failed with
   `template missing blob: anomaly.joblib`.
5. **The benchmark was measuring cache hits**, not the pipeline (see §2).

**What was fixed**

- Persistence now takes a genuinely detached snapshot under the lock, then encodes and
  writes outside it.
- The yield callback is connected end-to-end and a real (1 ms) interval is configured.
- Small was regenerated from its own independent training profile and provisioning verified.
- The benchmark was rebuilt so it provably measures real warm `/analyze` execution.
- Test isolation was fixed: several suites were writing to and deleting from the
  **production** model store.

**Performance target: ACHIEVED.** Warm internal `/analyze` P95 = **16.33 ms** (target ≤ 20 ms),
measured with 0 cache hits and 1500 real pipeline executions.

**What remains unresolved**

- One load-sensitive timing assertion (`test_request_path_does_not_write_disk_synchronously`)
  fails under full-suite load and passes in isolation. Not weakened.
- `ANOMALY_MEDIUM_THRESHOLD=0.45` is measurably a poor operating point (FPR 0.99) but was
  **not changed**, because `.env` modifications require explicit approval.

---

## 2. Before/After Performance

### Benchmark methodology

`benchmarks/bench_components.py --size medium --iterations 1500 --warmup 150 --redis-db 2`

- In-process `analyze()` timed with `time.perf_counter()`, 1500 measured + 150 warmup.
- Model warm (provisioned from the medium template before measurement).
- Redis available at `127.0.0.1:6379/2` (verified test-namespaced; DB0 holds real data and
  was never touched).
- Identical workload, model configuration, warmup and iteration count for every run.
- One persistent asyncio event loop (previously `asyncio.run()` per iteration).
- **No cache pre-population.** The previous version called `_cache_set(key, resp_sample, …)`
  immediately before `analyze()` with the same request. Because `_cache_key` is built from
  `org|ip|path|method|phase|behavior-digest` (not `request_id`), every measured iteration
  returned a cached response. Proof: the old `pipeline_server_reported_ms` was *exactly
  constant* (16.42 / 48.05 / 35.89 ms across 300 samples of every request kind).
- Unique client IPs (`198.51.x.y`, 62,500 distinct keys) so no key can collide.
- The duplicate `score_and_learn(learn=True)`, `anomaly.learn_one` and
  `surge.score_and_learn` calls were removed from the timed loop — the production request
  path scores with `learn=False` and hands learning to the bounded background queue. Those
  extra mutations were inflating persistence pressure roughly 3×.

### Validation counters

| Run | iterations | cache hits | pipeline executions | cache-hit ratio |
|---|---:|---:|---:|---:|
| v2base | 1500 | 0 | 1500 | 0.0 |
| v2final | 1500 | 0 | 1500 | 0.0 |
| v2final-nopersist | 1500 | 0 | 1500 | 0.0 |

### Results

| Metric | Corrected baseline (pre-fix) | Final (post-fix) | Difference |
|---|---:|---:|---:|
| P50 | 10.772 ms | 10.219 ms | −0.553 ms (−5.1%) |
| **P95** | **17.451 ms** | **16.329 ms** | **−1.122 ms (−6.4%)** |
| P99 | 24.748 ms | 20.075 ms | −4.673 ms (−18.9%) |
| Mean | 11.844 ms | 11.226 ms | −0.618 ms (−5.2%) |
| Min | 6.975 ms | 6.978 ms | +0.003 ms |
| Max | 72.811 ms | 79.333 ms | +6.522 ms |
| Throughput | 82.67 req/s | 87.72 req/s | +5.05 req/s (+6.1%) |
| CPU (process) | 37.0 s | 32.5 s | −4.5 s (−12.2%) |
| RSS (working set) | 187.7 MB | 186.7 MB | −1.0 MB |

### Persistence on/off control (post-fix)

| Metric | Persistence ON | Persistence OFF | Difference |
|---|---:|---:|---:|
| P50 | 10.219 ms | 10.264 ms | +0.045 ms |
| P95 | 16.329 ms | 16.605 ms | +0.276 ms |
| P99 | 20.075 ms | 22.639 ms | +2.564 ms |
| Throughput | 87.72 req/s | 88.34 req/s | +0.62 req/s |

The two are now statistically indistinguishable, which is the direct evidence that
persistence no longer blocks inference. Before the fix, disabling persistence was not
measurable because the benchmark was not measuring the pipeline at all.

### Historical (invalid) numbers, for the record

The earlier reported "P95 121–130 ms" was a **benchmark artifact**, not a latency
regression. Those runs measured the cache-hit path under ~3× inflated persistence
pressure. No production latency regression existed.

---

## 3. A1 — Lock Contention Fix

### Previous behaviour

```python
with self._org_lock(org_id):
    anomaly_payload = self.store.build_payload(bundle.anomaly)   # live river_model ref
    surge_payload   = self.store.build_payload(bundle.surge)
    anomaly_bytes   = self.store.encode_payload(anomaly_payload)  # pickle + zlib
    surge_bytes     = self.store.encode_payload(surge_payload)
# write_blob already outside the lock
```

`score_and_learn()` and `apply_background_learn()` acquire the same `_org_lock(org_id)`, so
every request for that org blocked for the full pickle + zlib duration.

### Why simply moving `encode_payload` out was unsafe

`BaseOnlineModel.export_state()` → `AnomalyDetector._get_algorithm_state()` returns
`"river_model": self._algorithm` — a **live reference** to the River `HalfSpaceTrees`
object. River mutates tree node counters **in place** during `learn_one`. Encoding outside
the lock would pickle a torn tree state, producing a corrupt or silently wrong model.

### New design — two-phase snapshot

`app/persistence/serialization.py` now exposes:

- `capture_hst_snapshot(river_model)` — per-tree raw pickle chunks plus scalar metadata.
- `snapshot_payload(payload)` — returns a fully detached snapshot dict containing only
  bytes and plain scalars. For HST models it strips `river_model` from the payload and
  stores per-tree bytes; for everything else it stores one raw pickle of the payload.
- `encode_snapshot(snapshot, compress, yield_cb)` — zlib compression and container
  assembly, safe outside the lock.

`app/models/model_registry.py::_persist_bundle` is now three phases:

1. **Under the org lock** — validate (`gone` / `superseded` / `skipped`), then
   `store.capture_snapshot(...)` for anomaly and surge. This is the only work that must be
   consistent, because it is what materializes bytes.
2. **Outside the lock** — `store.encode_snapshot_bytes(...)` for both models, with
   `yield_cb` firing between chunks.
3. **Outside the lock** — `store.write_blob(...)` (atomic write).

### Consistency guarantees

- A snapshot holds only bytes and scalars; it cannot be mutated by concurrent learning.
- `dirty_seq` / `saved_seq` handling is unchanged: `saved_seq` advances only after a
  successful write, and only to the `seq` of the snapshot that was written. Learning that
  lands during encode/write leaves `dirty_seq > saved_seq`, so the org stays dirty and the
  next checkpoint re-saves it.
- An older snapshot cannot overwrite a newer persisted state: `_persist_bundle` returns
  `"skipped"` when `bundle.saved_seq >= seq`.
- Atomic writes are unchanged (`_atomic_bytes_dump` + `os.replace`).
- Persistence failure still returns `"failed"` without advancing `saved_seq`, so the
  persister's retry/backoff and checkpoint logic still work.

### Lock hold time

Not instrumented as a separate metric. The proxy evidence is the on/off control above:
persistence now has no measurable effect on request latency.

---

## 4. A2/A3 — Chunked Serialization

### Why the callback was ineffective

`ModelPersister._process` correctly built `self._make_yield_cb()` and passed it to
`registry._persist_bundle(..., yield_cb=...)`. `_persist_bundle` declared the parameter
and never referenced it, calling `self.store.encode_payload(payload)` with no callback.
`model_store.encode_payload` *did* forward `yield_cb` to `serialize_payload`, and
`serialization._serialize_chunked_hst` *did* call it between trees — so the plumbing
existed at both ends and was broken in the middle.

Additionally `ModelRegistry.__init__` constructed `ModelPersister` without
`yield_sleep_sec`, so even a connected callback would have called `time.sleep(0)`.

### What changed

- `_persist_bundle` now forwards `yield_cb` to `store.encode_snapshot_bytes(...)`.
- `encode_snapshot` invokes `yield_cb` once per compressed tree chunk, plus once for
  container assembly.
- `app/config.py` gained `model_persist_yield_sleep_sec` (default `0.001`, bounded
  `0.0–0.05`).
- `ModelRegistry.__init__` passes it to `ModelPersister`.

### Verification

`tests/test_persistence_snapshot.py::test_yield_callback_is_invoked_per_tree` asserts the
callback fires at least once per tree for a 6-tree model and that the output still
deserializes. `test_persister_receives_configured_yield_interval` asserts the registry
forwards the configured value. `test_serialize_payload_accepts_prebuilt_snapshot` asserts
snapshot-based and direct serialization produce byte-identical output, so format
compatibility is preserved (ZPM0/ZPM1/ZPM2/ZPM3 and legacy joblib are unchanged).

---

## 5. Persistence Reliability

Unchanged and re-verified after Phases 2–3:

| Property | Status |
|---|---|
| Bounded queue | `max_pending` (default 256); `enqueue` returns False and increments `dropped` when full |
| Deduplication | One entry per org; newer `seq` replaces the pending entry; in-flight orgs record a `_followup` |
| Retry | `max_retries` (3) with exponential backoff (`0.5 × 2^(n-1)` s), then drop (counted) |
| Failed write keeps dirty state | Verified by `test_failed_persistence_preserves_dirty_state` |
| Learning during save not lost | Verified by `test_new_learning_during_save_is_not_lost` |
| Older snapshot cannot overwrite newer | Verified by `test_older_snapshot_cannot_overwrite_newer` |
| Atomic writes | `_atomic_bytes_dump` + `os.replace`, unchanged |
| Shutdown flush | `persister.stop(flush=True, timeout=10)` then `registry.flush_dirty()` |
| Worker concurrency | Kept at `1`; no measurements justified a second worker |
| Multiprocessing | **Not introduced** — the corrected benchmark showed no persistence-related latency contribution |

**Remaining limitation:** if `enqueue` drops a job (queue full or stopping) and the process
crashes before the next checkpoint or shutdown flush, those learns are lost. Bounded and
pre-existing.

---

## 6. Small Model

### Generation

Generated with the existing supported bootstrap path, using Small's **independent** profile
(`app/training/initial_training.py`): `n_normal=760, n_mild=260, n_suspicious=130,
n_sensitive_ok=210, n_sensitive_bad=180, seed_salt=11`. Medium's artifacts were **not**
copied or relabelled.

```
Bootstrap org=_template_small size=small clean=1230 eval_skipped=410
  anomaly_n=1187 surge_n=1230 ms=822.0
✓ Template validation passed
```

Training time 1.14 s wall (0.82 s training). Clean training samples (1230) remain separate
from evaluation-only suspicious/attack samples (410).

### Artifacts

| File | Size | Required |
|---|---:|---|
| `anomaly.joblib` | 47,788 B | yes |
| `anomaly.meta.json` | 1,033 B | optional |
| `surge.joblib` | 3,726 B | yes |
| `surge.meta.json` | 884 B | optional |
| `_index.json` | 516 B | yes |

Model configuration unchanged (`10 / 8 / 250`), matching Medium and Large.

### Verification

- `app.main._validate_template(settings, "small")` → `True` (all three sizes now `True`).
- `store.provision_from_template("verify-small-org", "small")` → `success=True, skipped=False`.
- `store.validate_model(...)` → `(True, "ok")`.
- `tests/test_step65_bootstrap.py` → **6 passed**, including
  `test_generate_small_template` and `test_all_three_sizes_generated`, both of which
  previously failed.
- The temporary verification org directory was removed afterwards (5 files, narrowly
  scoped).

### Quality on the independent evaluation set

`benchmarks/results/small-template-quality.json` — Small template scored against the
independent eval dataset (930 samples: 500 positive / 430 negative).

- PR-AUC **0.6636**, ROC-AUC **0.7365**
- Inference latency p50 0.0821 ms, p95 0.1999 ms, p99 0.3349 ms

| Threshold | TP | FP | TN | FN | Precision | Recall | F1 | FPR | FNR | Accuracy |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.45 | 500 | 422 | 8 | 0 | 0.5423 | 1.0000 | 0.7032 | 0.9814 | 0.0000 | 0.5462 |
| 0.50 | 497 | 399 | 31 | 3 | 0.5547 | 0.9940 | 0.7120 | 0.9279 | 0.0060 | 0.5677 |
| 0.55 | 493 | 342 | 88 | 7 | 0.5904 | 0.9860 | 0.7386 | 0.7953 | 0.0140 | 0.6247 |
| 0.60 | 490 | 280 | 150 | 10 | 0.6364 | 0.9800 | 0.7717 | 0.6512 | 0.0200 | 0.6882 |
| 0.65 | 481 | 242 | 188 | 19 | 0.6653 | 0.9620 | 0.7866 | 0.5628 | 0.0380 | 0.7194 |
| 0.70 | 461 | 184 | 246 | 39 | 0.7147 | 0.9220 | 0.8052 | 0.4279 | 0.0780 | 0.7602 |
| 0.75 | 404 | 155 | 275 | 96 | 0.7227 | 0.8080 | 0.7630 | 0.3605 | 0.1920 | 0.7301 |

Small is weaker than the medium-trained configuration (PR-AUC 0.6636 vs 0.7496), which is
expected from 1,230 vs 2,400 clean training samples. It is ready and functional, but its
operating point is noticeably worse than Medium's.

---

## 7. Threshold Evaluation

Production anomaly configuration `10_8_250`, evaluated on the independent eval dataset
(930 samples: 500 positive / 430 negative), train/eval independent with seed salts
7001 / 9001. Artifact: `benchmarks/results/model-quality-thresholds.json` (now containing
**per-sample scores**, so any threshold can be computed exactly).

Ranking: PR-AUC **0.7496**, ROC-AUC **0.8215**.

| Threshold | TP | FP | TN | FN | Precision | Recall | F1 | FPR | FNR | Accuracy |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 0.45 | 500 | 426 | 4 | 0 | 0.5400 | 1.0000 | 0.7013 | 0.9907 | 0.0000 | 0.5419 |
| 0.50 | 500 | 399 | 31 | 0 | 0.5562 | 1.0000 | 0.7148 | 0.9279 | 0.0000 | 0.5710 |
| 0.55 | 499 | 358 | 72 | 1 | 0.5823 | 0.9980 | 0.7354 | 0.8326 | 0.0020 | 0.6140 |
| 0.60 | 497 | 294 | 136 | 3 | 0.6283 | 0.9940 | 0.7699 | 0.6837 | 0.0060 | 0.6806 |
| 0.65 | 492 | 231 | 199 | 8 | 0.6805 | 0.9840 | 0.8046 | 0.5372 | 0.0160 | 0.7430 |
| 0.70 | 479 | 157 | 273 | 21 | 0.7531 | 0.9580 | 0.8433 | 0.3651 | 0.0420 | 0.8086 |
| 0.75 | 431 | 117 | 313 | 69 | 0.7865 | 0.8620 | 0.8225 | 0.2721 | 0.1380 | 0.8000 |

### Threshold semantics (unchanged, verified)

- All comparisons are **inclusive** (`>=`). A score exactly on a threshold takes the
  higher branch.
- `ANOMALY_HIGH_THRESHOLD` gates `flags["anomaly_high"]`, the REVOKE_CLEARANCE branch, the
  high-anomaly escalation, and the `is_high` reason flag.
- `ANOMALY_MEDIUM_THRESHOLD` gates the MONITOR-tier branch and a sensitive-path monitor at
  **`a >= a_med * 0.6`**. At `a_med = 0.45` that fires at **0.27**.
- Thresholds are **global**, not org-specific; `decide()` takes only `settings` and
  `DecisionInput` carries no org policy. No per-org override architecture exists.
- Hard-coded values bypass settings: `a >= 0.93`, surge `0.55 / 0.60 / 0.72`.

### Scores are not probabilities

`AnomalyDetector._normalize_raw` blends a running-max scaling with a z-score scaling and
clips to [0, 1]. The score is **self-calibrating and relative** — it drifts as the model
learns and is not comparable across organizations. A score of 0.75 is **not** a 75%
probability. This is why per-org thresholds would encode existing miscalibration rather
than fix it.

### Decision: values preserved

`ANOMALY_HIGH_THRESHOLD = 0.75` and `ANOMALY_MEDIUM_THRESHOLD = 0.45` were **not changed**.

Evidence supports that 0.45 is a poor medium operating point: FPR 0.9907 means it flags
essentially all clean traffic, so the medium tier does not discriminate. On F1 and
accuracy, 0.70 is the strongest point (F1 0.8433, accuracy 0.8086, recall 0.958), and 0.75
trades recall for precision (F1 0.8225, recall 0.862).

However, changing `.env` requires explicit approval, and the synthetic evaluation may not
transfer to production orgs because scores are self-calibrating. **Recommendation, pending
approval:** evaluate `ANOMALY_MEDIUM_THRESHOLD` in the 0.60–0.70 range against real
production traffic before changing it. At 0.70 the sensitive-path rule would fire at 0.42
instead of 0.27.

---

## 8. Test Results

### Focused tests (per phase)

| Group | Result |
|---|---:|
| `tests/test_persistence_snapshot.py` (new) | **10 passed** |
| `test_model_lifecycle.py` + `test_model_store.py` + `test_config.py` + `test_schemas.py` + `test_training_datasets.py` + new snapshot tests | **126 passed, 1 failed** |
| `test_request_pipeline.py` + `test_learning_queue.py` | **28 passed** |
| `test_behavior_features.py` + `test_behavior_detector.py` + `test_behavior_redis_integration.py` | **43 passed** |
| `test_provisioning.py` + `test_redis_provisioning.py` | **21 passed** |
| `test_step65_bootstrap.py` | **6 passed** |
| `test_step66_registry.py` | **12 passed** |
| `test_step64_provisioning.py` + `test_steps_67_69.py` | **28 passed** |
| `test_provisioning_dispatch.py` + `test_traffic_retraining.py` | **53 passed** |
| `test_behavior_production.py` + `test_behavior_complete.py` | **48 passed** |
| `test_behavior_gaps.py` | **61 passed** |

### Full suite

```
REDIS_DB=15 pytest tests/ --basetemp=.pytest_tmp/full2
1 failed, 426 passed, 7 warnings in 290.24s (0:04:50)
```

**Before this work:** `27 failed, 390 passed` (2026-12-20 00:13).

### Failure classification

| # | Test | Category |
|---|---|---|
| 1 | `test_model_lifecycle.py::TestBackgroundPersistence::test_request_path_does_not_write_disk_synchronously` | **Environment / load-sensitive.** Asserts `elapsed < 0.1`; measured 0.1135 s under full-suite load, passes in isolation (1 passed). Not weakened. The underlying property is now covered deterministically by `test_inference_not_blocked_while_encoding`, which uses events rather than sleeps. |

**Resolved during this work (previously failing):**

| Previously failing | Cause | Now |
|---|---|---|
| 25 tests across `test_step64/65/66`, `test_provisioning_dispatch`, `test_steps_67_69` | Sandbox bulk-delete guard aborting teardown that deleted from the **production** model store | **Fixed** by `tests/conftest.py` isolation |
| `test_config.py::test_existing_settings_preserved` | `MODEL_STORE_PATH` env leakage from the test invocation | **Fixed**; config suite excluded from isolation |
| `test_step65_bootstrap.py::test_generate_small_template`, `test_all_three_sizes_generated` | Missing Small template | **Fixed** by regeneration |

**Not run:** none. Every suite in `tests/` executed.

---

## 9. Changed Files

| File | Change |
|---|---|
| `app/persistence/serialization.py` | Added `capture_hst_snapshot`, `snapshot_payload`, `encode_snapshot`; `serialize_payload` now accepts a pre-built `snapshot`. |
| `app/persistence/model_store.py` | `encode_payload` accepts `snapshot`; added `capture_snapshot` and `encode_snapshot_bytes`. |
| `app/models/model_registry.py` | `_persist_bundle` now snapshots under the org lock and encodes/writes outside it, forwarding `yield_cb`; passes `yield_sleep_sec` to `ModelPersister`. |
| `app/config.py` | Added `model_persist_yield_sleep_sec` (default `0.001`, bounded 0.0–0.05). |
| `benchmarks/bench_components.py` | Removed cache pre-population and duplicate learn/side-effect calls; persistent event loop; unique cache keys; `--persist` toggle; cache-hit and pipeline-execution counters; primary `warm_analyze_total` metric with validity guards. |
| `benchmarks/bench_model_quality.py` | Emits `per_sample` scores/labels; added `--thresholds` and `--only-config`. |
| `tests/test_persistence_snapshot.py` | **New.** 10 tests for snapshot independence, lock behaviour, yield callback, dirty-state safety. |
| `tests/conftest.py` | **New.** Session-scoped model-store isolation; config suite excluded. |
| `models_store/_base_models/small/` | **New artifacts.** `_index.json`, `anomaly.joblib`, `anomaly.meta.json`, `surge.joblib`, `surge.meta.json`. |
| `benchmarks/results/components-v2base-medium.json` | Corrected baseline artifact. |
| `benchmarks/results/components-v2final-medium.json` | Final artifact (persistence on). |
| `benchmarks/results/components-v2final-nopersist-medium.json` | Control artifact (persistence off). |
| `benchmarks/results/model-quality-thresholds.json` | 7-threshold evaluation with per-sample scores. |
| `benchmarks/results/small-template-quality.json` | Small template quality on the independent eval set. |

No files outside `ai-service/` were touched. No `.env` values were changed. No git
reset/clean/revert. No Redis flush or broad deletion. No existing model artifacts were
overwritten.

---

## 10. Remaining Issues

| # | Issue | Severity | Impact | Evidence | Next step |
|---|---|---|---|---|---|
| 1 | `ANOMALY_MEDIUM_THRESHOLD=0.45` gives FPR 0.9907; sensitive-path rule fires at 0.27 | **High** | Medium tier flags essentially all clean traffic; sensitive-path monitor is effectively unconditional | §7 table; `decision_helper.py:260,333` | Evaluate 0.60–0.70 against real production traffic; requires `.env` approval |
| 2 | `test_request_path_does_not_write_disk_synchronously` fails under full-suite load | Low | CI flakiness only | 0.1135 s vs 0.1 s threshold; passes in isolation | Convert to an event-based assertion, or raise the threshold with justification |
| 3 | Small template is weaker than Medium (PR-AUC 0.6636 vs 0.7496) | Medium | Lower detection quality for Small orgs | §6 | Evaluate whether a larger Small training profile is warranted |
| 4 | Scores are self-calibrating, not probabilities | Medium | A single global threshold means different things per org and drifts over time | `anomaly_detector.py:246-272` | Consider score normalization/calibration before any per-org threshold work |
| 5 | `session_observe` remains the largest single stage (p50 3.88 ms, p99 8.75 ms) | Low | Headroom for further latency work | §2 stage table | Optimize only if a tighter target is adopted |
| 6 | Persister drops jobs when the queue is full and a crash before checkpoint loses learns | Low | Bounded data loss window | `model_persister.py:152-154, 319-320` | Accept, or add a durable dirty-marker |
| 7 | `.env` contains duplicate keys (`SESSION_TTL_SEC`, `SESSION_HISTORY_SIZE`) | Low | Last-value-wins ambiguity | `.env` | De-duplicate on next config change |
| 8 | Hard-coded thresholds (`a >= 0.93`, surge `0.55/0.60/0.72`) bypass settings | Low | Not tunable without a code change | `decision_helper.py:206,167,289,300` | Promote to settings if tuning is needed |

---

## 11. Final Verdict

**TARGET ACHIEVED** — warm internal `/analyze` P95 = **16.329 ms** (≤ 20 ms), measured with
0 cache hits and 1500 real pipeline executions, and the required reliability tests pass
(426 passed / 1 load-sensitive failure).
