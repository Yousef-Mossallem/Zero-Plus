# FALVEX — Final Continuation Integration Report

- **Date:** 2026-12-21
- **Run Directory:** `security-lab/results/continuation-20261221-201930/`
- **Repository:** `D:\yprojects\FALVEX`
- **Mode:** Controlled Continuation (all prior work preserved)

---

## 1. Executive Summary

- **All 7 lab services started/verified healthy:** Redis (`PONG`), Neon PostgreSQL (direct TLSv1.3 `authorized: true`), Lab Origin (`:5055`), AI Service (`:8001`), Backend (`:4000`), Gateway (`:3000`), and Nginx (`:80`).
- **Two P0 Gateway tracking defects confirmed and fixed:**
  1. `gateway/src/app.ts:2630` — `onRequest` hook called `applyBehaviorTrackingStrip()` and deleted `__falvex_tid` **in place** before `ensureBehaviorAnalysis` ran.
  2. `gateway/src/app.ts:3562` — clearance fast path forwarded cleared requests without calling `ensureBehaviorAnalysis`.
- **Real browser Behavior event delivery is now PROVEN end-to-end:** Chromium → Nginx → Gateway (clearance fast path, `behaviorOutcome: "valid"`) → Redis → Backend → Neon PostgreSQL `BehaviorIngestBatch` `3298db0c-b8ac-4666-adf1-db9ebf92f4b0` (**1/1 = 100.00%** batch delivery; `daily=1, pages=1, clicks=1`).
- **Stale `rollout_mode` cache defect confirmed and fixed:** `ai-service/app/api/analyze.py:546` now validates cached `resp.behavior.rollout_mode` against the fresh `behavior_state` fetched in the same Redis `MGET` (zero extra round trips). Verified live: `shadow` immediately returns `status: "not_ready", rollout_mode: "shadow"`.
- **Stage B (Behavior ENABLED with real Ready/Active model) remains `BLOCKED`:** No `behavior.joblib` exists for the lab org and only `7` real samples are buffered (`< MIN_REAL_SAMPLES_FOR_READY = 100`).
- **Targeted Gateway test suites:** **50/50 passed** (`0` failed, `0` skipped).

---

## 2. Previous Work Recovered

Recovered from `git status`, `git diff --ignore-cr-at-eol --stat`, `security-lab/results/`, `security-lab/scripts/`, and `.workbuddy-ai/memory/2026-12-20.md`. Existing historical JSON files were preserved untouched; all new artifacts live in `security-lab/results/continuation-20261221-201930/`.

---

## 3. Services Started and Health

| Service | Address / Container | Status | Evidence |
|---|---|---|---|
| Redis | `falvex-redis` (`:6379`) | PASS | Already running, `PING=PONG`, `DBSIZE=38` (no flush executed) |
| Nginx | `falvex-nginx` (`:80/:443`) | PASS | Already running, `GET /nginx-health` → `200 nginx-ok` |
| Lab Origin | `127.0.0.1:5055` | PASS | Started, `GET /health` → `200 ok` |
| AI Service | `127.0.0.1:8001` | PASS | Started (restarted after `analyze.py` fix), `/health` & `/ready` → `200` |
| Backend | `127.0.0.1:4000` | PASS | Started, `GET /health` → `200 ok` |
| Gateway | `127.0.0.1:3000` | PASS | Started (restarted after `app.ts` fix), `/health` & `/ready` → `200` (`redis: connected`) |
| Neon PostgreSQL | `ep-silent-sunset-b4ertlwj-pooler.c-6.us-east-2.aws.neon.tech:5432` | PASS | Connected via Prisma, verified real queries |

Note: `falvex-postgres` (`:5432`) was already running in Docker and was **not** used.

---

## 4. Database and Tunnel Verification

- Direct probe confirmed **TLSv1.3 handshake with full certificate verification (`authorized: true`)** succeeds directly to Neon on this network; proxy port `53649` referenced by `db-tunnel.mjs` is not listening on this host.
- `backend/src/plugins/prisma.plugin.ts` retains the env-gated `DATABASE_TUNNEL_HOST` branch unchanged (with `rejectUnauthorized: true`).
- `policy.mjs`, `reset-test-state.mjs`, and `browser-tracking.mjs` were updated to use `DATABASE_URL` directly when `DATABASE_TUNNEL_HOST` is unset while keeping full tunnel support when set.
- Verified row counts before final report: orgs/servers/policies present; `BehaviorIngestBatch` increased from `0` to **`1`**.

---

## 5. Existing Test Organization and IDs

- **Organization ID:** `1afbe8fe-327b-41ec-8552-e99690278086` (`FALVEX Security Lab`, `sizeProfile: medium`)
- **Server ID:** `a53640cf-efa0-490e-ac41-1d9739d58381` (`falvex-lab.test` → `127.0.0.1:5055`)
- **Tracking ID:** `Edq82-0QGRR7OXMVO-rXFA`

---

## 6. Files Changed and Added

**Modified (minimal, surgical):**
- `gateway/src/app.ts` — non-mutating `hasBehaviorTrackingCookie()` + `behaviorRawCookieHeader` WeakMap in `onRequest`; call `await ensureBehaviorAnalysis(ctx, request, backendPolicy)` in clearance fast path; read preserved cookie header in `ensureBehaviorAnalysis` and `onResponse`.
- `ai-service/app/api/analyze.py` — check cached `resp.behavior.rollout_mode` against prefetched `behavior_state.rollout_mode.value` before serving cache hit.
- `security-lab/scripts/policy.mjs` — fallback to `DATABASE_URL` when `DATABASE_TUNNEL_HOST` is unset.
- `security-lab/scripts/reset-test-state.mjs` — same fallback.
- `security-lab/scripts/browser-tracking.mjs` — same fallback.
- `security-lab/scripts/tracking-delivery.mjs` — replaced Windows-broken `curl -s --noproxy '*'` probe with native `node:http`.

**Added:**
- `security-lab/scripts/run-continuation-matrix.mjs`
- `security-lab/results/continuation-20261221-201930/*` (all 14 artifacts)

---

## 7. Real Browser Tracking Execution

- Executed via Playwright Chromium (`tracking-delivery.mjs`) against `http://falvex-lab.test` (Nginx `:80`).
- Tracker config present (`enabled: true`, `trackingId: Edq82-0QGRR7OXMVO-rXFA`, `sampleRate: 100`), script tag `/_falvex/behavior/script/Edq82-0QGRR7OXMVO-rXFA`, `consoleErrors: []`.
- Real navigation (`/`, `/catalog.html`, `/login.html`, `/checkout.html`, `/`, `/catalog.html`) with mouse movement, wheel scrolling, and clicks.
- All 6 navigations returned HTTP `200`.

---

## 8. Complete Event Delivery Evidence

| Metric | Pre-Fix (`deliv-1797877432932` / historical) | Post-Fix (`deliv-1797877577439`) |
|---|---:|---:|
| Requests carrying `__falvex_tid` | 1 | 1 |
| Gateway `behaviorOutcome` | `missing` (stripped) / `timed_out` (19.78ms > 15ms) | **`valid`** (`behaviorMs: 18.941ms`) |
| Gateway `deliveredBatches` | 0 | **1** |
| Gateway `pendingBatches` | 0 | 0 |
| Gateway `failedRetryableBatches` | 0 | 0 |
| Gateway `droppedInvalidBatches` | 0 | 0 |
| Redis `falvex:behavior:*` keys | 2 (`state`, `samples`) | 2 (`state`, `samples`) |
| Backend `BehaviorIngestBatch` | 0 | **1** (`3298db0c-b8ac-4666-adf1-db9ebf92f4b0`) |
| Backend `daily / pages / clicks / transitions` | 0 / 0 / 0 / 0 | **1 / 1 / 1 / 0** |
| **Batch Delivery Rate** | **0.00% (0/1)** | **100.00% (1/1)** |

Correlation log from Gateway (`task-103.log`):
`correlationId: e1111843-6ead-4631-b60d-7fcc85ea19fe`, `path: /catalog.html`, `decision: ALLOW`, `aiInvoked: false`, `behaviorEnabled: true`, `behaviorOutcome: valid`, `gatewayTotalMs: 27.444`, `behaviorMs: 18.941`.

---

## 9. Gateway Cookie/Headers Findings

- **Root cause (P0-A):** `gateway/src/app.ts:2630` called `applyBehaviorTrackingStrip(request)` inside `onRequest`, mutating `request.headers` and `request.raw.headers` in place and stripping `__falvex_tid` before `ensureBehaviorAnalysis` (line 1599) and `onResponse` (line 2876) read it.
- **Fix:** Switched `onRequest` to non-mutating `hasBehaviorTrackingCookie()` and stored raw `Cookie` header in `behaviorRawCookieHeader` WeakMap. `gateway/src/proxy/forwardToOrigin.ts:221` **still** runs `applyBehaviorTrackingStrip(request)` before copying headers upstream, so origin never observes `__falvex_tid`.
- **Regression verified:** `tests/integration/step51-origin-forwarding-integration.test.ts` (15/15 passed) + `tests/integration/step58-behavior-pre-ai.test.ts` (13/13 passed).

---

## 10. Clearance Fast-Path Findings

- **Root cause (P0-B):** `gateway/src/app.ts:3562-3568` returned and called `forwardToOrigin` on valid clearance without calling `ensureBehaviorAnalysis`. Because `runSilentJs` (line 3640) also grants clearance when `js.phase === "disabled" || js.passed`, browsers entered this fast path permanently after the first request.
- **Fix:** Added `await ensureBehaviorAnalysis(ctx, request, backendPolicy);` inside `if (cleared.valid)` before `emitEvent` and `forwardToOrigin`.
- **Live proof:** `aiInvoked: false` + `behaviorOutcome: "valid"` on `GET /catalog.html`.

---

## 11. P0/P1/P2/P3 Defects

| ID | Severity | Component | Root Cause | Status |
|---|---|---|---|---|
| P0-A | P0 | `gateway/src/app.ts:2630` | `onRequest` stripped `__falvex_tid` in place before behavior pipeline | **FIXED & VERIFIED** |
| P0-B | P0 | `gateway/src/app.ts:3562` | Clearance fast path skipped `ensureBehaviorAnalysis` | **FIXED & VERIFIED** |
| P1-A | P1 | `ai-service/app/api/analyze.py:546` | Cache hit ignored fresh `behavior_state.rollout_mode` | **FIXED & VERIFIED** |
| P1-B | P1 | `gateway/src/behavior/pipeline.ts:76` | `BEHAVIOR_PIPELINE_BUDGET_MS=15` occasionally times out cold/first Docker-Redis runs (`19.78ms`) | **OPEN (documented)** |
| P2-A | P2 | `backend/src/` & `gateway/src/` | No caller of AI `POST /admin/behavior/{org_id}/rollout` exists | **OPEN (architectural gap)** |
| P2-B | P2 | `security-lab/scripts/tracking-delivery.mjs` | `curl -s --noproxy '*'` failed on Windows `cmd.exe` | **FIXED** |

---

## 12. `rollout_mode` Root Cause

- Authoritative source: AI service Redis key `falvex:behavior:state:<org_id>` (default `"disabled"`).
- Zero callers of `/admin/behavior/{org_id}/rollout` exist anywhere in `backend/src/` or `gateway/src/`; Gateway only reads `rollout_mode` from `/analyze` responses for logging (`gateway/src/services/ai.client.ts:450,673`, `event-logger.ts:460`).
- Stale ~10s `rollout_mode` was caused by `ai-service/app/api/analyze.py:546` returning cached `falvex:cache:analyze:...` without comparing against the fresh `behavior_state` returned by the same `MGET`. **Fixed and verified live.**

---

## 13. Behavior Artifact and Model Readiness

Contents of `ai-service/models_store/org_1afbe8fe-327b-41ec-8552-e99690278086/`:
- `anomaly.joblib` (49,723 B) + `anomaly.meta.json`
- `surge.joblib` (3,561 B) + `surge.meta.json`
- `_index.json` (945 B)
- **`behavior.joblib` is MISSING.**

`ai-service/app/models/behavior_lifecycle.py:50` requires `MIN_REAL_SAMPLES_FOR_READY = 100`, `training_status == READY`, `evaluated == True`, and `evaluation_passed == True`. Only `7` real samples are buffered (`insufficient_samples:7`). No fake artifacts or threshold edits were performed.

---

## 14. Lifecycle State Transitions

- `initial-status`: `200`, `training_status: "none"`, `rollout_mode: "disabled"`, `model_ready: false`, `pending_samples: 5`.
- `POST /rollout {disabled}`: `200` → `/analyze` returns `status: "disabled", rollout_mode: "disabled"`.
- `POST /rollout {shadow}`: `200` → `/analyze` (same payload, post-fix) **immediately** returns `status: "not_ready", rollout_mode: "shadow"`, `recommendation: "allow"` (unchanged).
- `POST /rollout {active}`: `409 Conflict` (`Behavior model cannot be activated: training_status=none`).
- `POST /train`: `202 Accepted`, `status: "skipped"`, `reason: "insufficient_samples:7"`.
- Restored to `disabled` (`200`).

---

## 15. Behavior Disabled Results (Stage A)

`behavior-disabled-results.json` (`n=10`, policy `enableJsChallenge=false, enableBehaviorTracking=false, behaviorSampleRate=0`, AI `rollout_mode=disabled`):
- `ALLOW`: **6** (M01, M02, M03, M04, M08, M10)
- `BLOCK`: **1** (M05 `python-requests/2.31.0` → HTTP 403)
- `OTHER`: **3** (M06 `/.env` → 404, M07 `/wp-admin/login.php` → 404, M09 `/api/search?q=test` → 200)
- `CHALLENGE`: **0**, `RATE_LIMIT`: **0**

---

## 16. Behavior Enabled Results (Stage B)

**Status: `BLOCKED`** — see `behavior-enabled-results.json`. Cannot run validly without a real trained `behavior.joblib` (`>= 100` real samples).

---

## 17. Policy Matrix

See `policy-matrix.json` (`n=10` executed, Active scenario blocked by missing model artifact).

---

## 18. AI Integration

- `/health` & `/ready`: `200 ok / ready`.
- Missing-model fallback: **PASS** (`anomalyAvailable: true`, `surgeAvailable: true`, `behaviorStatus: "disabled"`, `recommendation: "allow"`).
- Shadow invariance: **PASS** (`shadowChangesRecommendation: false`).
- Note: `run-continuation-matrix.mjs` probed `/admin/models/{org}/status` which returned `404` (admin route uses `/admin/behavior/{org}/status` and `/admin/provision/{org}/status`). `invalidInputHandling` returned `status: 0` in that script run.

---

## 19. Redis Integration

- `PING` = `PONG`, `DBSIZE` = `38`, no global flush executed.
- Lab-scoped reset cleared stale `172.18.0.1` auto-ban (`failedChecksCount: 2, banStatus: "TEMPORARY"` → `0, "NONE"`) while preserving `falvex:prov:*`, `falvex:train:*`, `falvex:behavior:state:*`, `falvex:ban:sync*`.
- TTLs verified: `falvex:behavior:state:*` ≈ `2,591,963s` (30d), `falvex:behavior:samples:*` ≈ `2,591,957s` (30d), `falvex:prov:state:*` = `-1` (persistent).

---

## 20. Nginx End-to-End Integration

- `GET /nginx-health` → `200 nginx-ok`.
- Full route `Browser/Client → Nginx (:80) → Gateway (:3000) → Origin (:5055)` returned HTTP `200` on all sample requests.
- Real browser tracking through Nginx delivered `1/1` batch to Backend.

---

## 21. Performance and Latency Metrics

Measured separately (`concurrency=1`, exact scopes):

| Scope | n | Warmup | Mean (ms) | P50 (ms) | P95 (ms) | P99 (ms) | Min / Max (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Direct AI HTTP `POST /analyze` (`:8001`) | 30 | 5 | 21.887 | 21.302 | 27.020 | 46.839 | 16.875 / 54.592 |
| Direct Gateway HTTP `GET /catalog.html` (`:3000`) | 15 | 2 | 209.950 | 196.491 | 251.895 | 298.554 | 186.991 / 310.219 |
| Full Nginx HTTP `GET /catalog.html` (`:80`) | 15 | 2 | 494.822 | 356.904 | 1072.946 | 1419.126 | 206.048 / 1505.671 |

(AI self-reported internal ms field was not present at `timing.total_ms` / `latency_ms` in the response payload, so `n=0` is recorded rather than estimated.)

---

## 22. Classification Metrics

- Valid labeled ground-truth evaluation for Behavior Active is **unavailable** because Stage B is `BLOCKED` (no trained `behavior.joblib`). Historical Phase 1/2 synthetic-replay metrics remain preserved untouched in `security-lab/results/classification-matrix.json`.

---

## 23. Test Pass/Fail/Skip Counts

- **Gateway Vitest (targeted):** **50 passed, 0 failed, 0 skipped**
  - `tests/behavior/backend-delivery.test.ts`: 22 passed
  - `tests/integration/step51-origin-forwarding-integration.test.ts`: 15 passed
  - `tests/integration/step58-behavior-pre-ai.test.ts`: 13 passed (run with `--hookTimeout=30000` after cold dynamic-import hit default 10s hook timeout)
- **Live E2E validations:** **4 passed, 2 blocked, 0 failed**

---

## 24. Old Results vs New Results

- **Tracking delivery:** `0/1 (0.00%)` → **`1/1 (100.00%)`** persisted in Neon (`BehaviorIngestBatch`).
- **Clearance fast path:** bypassed `ensureBehaviorAnalysis` → now executes (`behaviorOutcome: "valid"`).
- **AI `rollout_mode` after `shadow`:** stale `"disabled"` → immediately `"shadow"` (`status: "not_ready"`).
- **Stage B (Behavior Active):** remains `BLOCKED` (`pending_samples=7 < 100`).

---

## 25. Remaining Issues

1. **Stage B blocked:** Need ≥100 genuine behavior samples to train and evaluate `behavior.joblib`.
2. **No Backend→AI rollout caller:** Architectural gap in `backend/src/` and `gateway/src/`.
3. **15ms pipeline budget:** Cold/first Redis round trips on Docker Desktop/WSL2 can hit `18.9–19.8ms` (`timed_out` observed once before warm run succeeded).
4. **Lab IP auto-ban:** `172.18.0.1` still accumulates `failedChecksCount` on challenge failures (managed by `reset-test-state.mjs`).

---

## 26. Final Readiness Assessment

- **Tracking pipeline (Browser → Nginx → Gateway → Redis → Backend → Neon):** **READY / PROVEN** (after P0-A + P0-B fixes).
- **AI Anomaly/Surge & Rollout Cache:** **READY / PROVEN** (after P1-A fix).
- **Behavior ML Active Enforcement (Stage B):** **NOT READY / BLOCKED** pending real training data (`>= 100` samples), validated `behavior.joblib`, and a Backend→AI rollout propagation API caller.
