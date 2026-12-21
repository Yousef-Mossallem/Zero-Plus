# Continuation Checkpoint — Zero Plus Integration Testing

- **Timestamp:** 2026-12-21T20:28+02:00
- **Repository:** `D:\yprojects\Zero-Plus`
- **Results Dir:** `security-lab/results/continuation-20261221-201930/`
- **Org ID:** `1afbe8fe-327b-41ec-8552-e99690278086` (`medium`)
- **Server ID:** `a53640cf-efa0-490e-ac41-1d9739d58381` (`zero-plus-lab.test` -> `127.0.0.1:5055`)
- **Tracking ID:** `Edq82-0QGRR7OXMVO-rXFA`

## Recovered State
- Docker already running: `zeroplus-redis` (healthy, `:6379`, PING=PONG), `zero-plus-nginx` (healthy, `:80/:443`), `zeroplus-postgres` (healthy, `:5432`, unused — Neon used).
- Direct TLS v1.3 (`authorized: true`) to Neon PostgreSQL pooler succeeded on this host; `DATABASE_TUNNEL_HOST` fallback preserved in `prisma.plugin.ts` and lab scripts.
- Started missing services in order: Origin (`:5055`), AI (`:8001`), Backend (`:4000`), Gateway (`:3000`).

## Confirmed & Fixed Defects
1. **P0-A (`gateway/src/app.ts:2630`)**: `onRequest` hook called `applyBehaviorTrackingStrip(request)`, mutating `request.headers` & `request.raw.headers` in place and deleting `__zp_tid` before `ensureBehaviorAnalysis` ran. **Fixed** by switching `onRequest` to non-mutating `hasBehaviorTrackingCookie()` and saving the raw cookie string in `behaviorRawCookieHeader` WeakMap. `forwardToOrigin.ts:221` continues stripping `__zp_tid` and the tracking header before upstream forwarding.
2. **P0-B (`gateway/src/app.ts:3562`)**: Clearance fast path returned and forwarded to origin without calling `ensureBehaviorAnalysis`. **Fixed** by adding `await ensureBehaviorAnalysis(ctx, request, backendPolicy)` inside `if (cleared.valid)`.
3. **P1 (`ai-service/app/api/analyze.py:546`)**: `/analyze` Redis response cache returned stale `rollout_mode` even though the fresh `behavior_state` was already fetched in the same MGET. **Fixed** by comparing cached `resp.behavior.rollout_mode` against `behavior_state.rollout_mode.value` before serving a cache hit.
4. **Lab script fix (`security-lab/scripts/tracking-delivery.mjs`)**: Replaced Windows-broken `curl -s --noproxy '*'` policy-propagation probe with native `node:http`.
5. **Lab script fix (`security-lab/scripts/policy.mjs`, `reset-test-state.mjs`, `browser-tracking.mjs`)**: Use `DATABASE_URL` directly with full TLS verification when `DATABASE_TUNNEL_HOST` is unset (retaining tunnel path when set).

## Verified End-to-End Milestones
- Real Chromium browser -> Nginx -> Gateway (clearance fast path, `aiInvoked: false`) -> `behaviorOutcome: "valid"` -> Redis -> Backend -> Neon `BehaviorIngestBatch` (`3298db0c-b8ac-4666-adf1-db9ebf92f4b0`), `daily=1`, `pages=1`, `clicks=1`, `deliveredBatches=1` (100% batch delivery).
- Gateway targeted Vitest suites: 50/50 passed (`backend-delivery` 22/22, `step51-origin-forwarding-integration` 15/15, `step58-behavior-pre-ai` 13/13).
- AI rollout cache invalidation verified live: `shadow` immediately returns `status: "not_ready", rollout_mode: "shadow"` (was stale `"disabled"`).

## Remaining Blockers
- Stage B (`behavior-enabled-results.json`): **BLOCKED** — no `behavior.joblib` artifact and `pending_samples=7 < MIN_REAL_SAMPLES_FOR_READY=100`.
- Architectural gap: no Backend/Gateway caller exists for AI `POST /admin/behavior/{org_id}/rollout`.
