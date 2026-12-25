# E2E Rebuild Status

## Current Stage
- Stage 1 / Phase A — complete.
- Stage 2 / Phase B — complete; production contracts, permanent-test expectations, persistence models, and environment presence verified.
- Stage 3 / Phase C — IN PROGRESS: continuing gap-only architecture and core infrastructure implementation from verified repository state.
- Repository state check on takeover (2026-12-24 ~01:20 local): the handoff claim "only progress file changed" is **no longer exact**. After `E2E-REBUILD-STATUS.md` was last written (mtime 00:40:53), an interrupted session created `scripts/e2e/profiles.mjs` (00:45:10) and edited `scripts/e2e/env.mjs` (00:46:11) and `scripts/e2e/helpers.mjs` (00:47:35), wiring partial profile/request-budget/trafficClass fields into `env.mjs` and `helpers.mjs`. `runner.mjs` (12-23 22:24), `matrix.mjs` (12-23 20:47), `report.mjs` (12-23 20:48), and `package.json` (12-23 20:55) were **not** updated to consume those partial additions.
- No production code modified by this takeover session so far; all pre-existing modifications/deletions/untracked files preserved.

## Reading Progress
- Fully reviewed (re-read in takeover session to verify current state): `security-lab/scripts/e2e/{env,helpers,matrix,report,runner,profiles}.mjs` (helpers 1529 lines, runner 3238 lines, report 900 lines read in full; env 518, matrix 353, profiles 104).
- Fully read in takeover session: `security-lab/scripts/bootstrap-final-e2e.mjs`, `gateway/src/logging/decision-benchmark.ts`, `gateway/tests/challenge/clearance-kill-switch.test.ts`.
- Read relevant sections in takeover session: `security-lab/origin/server.js`, `security-lab/origin/public/{checkout.html,app.js}` + HTML nav/ID inventory, `gateway/src/{config,server,app}.ts` (clearance fast path, rate limit/ban scope, `/health`, `/internal/*`, `extractRealIp`, `startServer`/`listen`), `gateway/src/detection/{ban.manager,rate-limiter}.ts`, `infrastructure/nginx/{nginx.conf,conf.d/gateway.conf}`, `security-lab/config/{docker-compose.nginx-lab.yml,scenarios.json}` (partial), `security-lab/{package.json,README.md,.env.example}`, root `package.json`, lab PowerShell `start-lab.ps1`.
- Fully reviewed (prior session): `security-lab/scripts/e2e/{env,helpers,matrix,report,runner}.mjs`.
- Fully reviewed: `bootstrap-final-e2e.mjs`, compatibility wrappers, `policy.mjs`, `browser-tracking.mjs`, `run-scenarios.mjs`, `collect-health.mjs`, `inspect-state.mjs`, `provision-org-model.mjs`, reset/tunnel scripts, and lab PowerShell service scripts.
- Fully reviewed: all files under `security-lab/origin/`, `security-lab/package.json`, root `package.json`, `security-lab/README.md`, `security-lab/.env.example`, `security-lab/config/scenarios.json`, and `security-lab/config/docker-compose.nginx-lab.yml`.
- Inventoried permanent Gateway, Backend, and AI tests; inspected test-case contracts for Clearance, identity/reputation, behavior shadow mode, tracking HTTP routes, lifecycle, policies, and AI request/behavior pipelines.
- Reviewed project work logs for 2026-12-22 and 2026-12-23.
- Completed the relevant production flows and permanent tests corresponding to planned changes, including Gateway Shadow invariance, AI request/Behavior pipelines, and all Behavior persistence/idempotency models.

## Architecture Findings
- Dependency map: `runner.mjs` → `env.mjs`, `helpers.mjs`, `matrix.mjs`, `report.mjs`, `bootstrap-final-e2e.mjs`; bootstrap → env/helpers + Playwright + Backend Prisma; legacy focused scripts → `policy.mjs` → env/helpers. Origin is dependency-free Node HTTP + local static assets.
- Execution: config 00 → health/topology 01 → create/reuse tenant 02 → tracking 03 → baseline 04 → behavior 05 → Clearance 06 → identity 07 → policies/challenges 08 → origin/Nginx 09 → destructive rate-limit/IP-ban 08 → events/cleanup/report 10.
- Provisioning uses real WebAuthn/server/policy/AI APIs, plus direct DB updates only for reserved-domain verification flags and AI readiness.
- Requests use browser fetch or raw HTTPS through Nginx; decisions come from Gateway benchmark records, with correlation/scenario/path-time matching.
- One shared runner exists, but `runner.mjs` is 3,238 lines and has no smoke/standard/comprehensive profile selection.
- Default run is the full matrix with an 800-request budget; no bounded 30–40 / 100–140 / 180–240 controlled-request profiles exist.
- Clearance verifies only the already-running Gateway mode; `both` cannot complete without external restart and therefore defaults to PARTIAL.
- Benchmark correlation, safe HTTP clients, dynamic provisioning, and policy propagation helpers are useful existing capabilities and should be retained.
- `matrix.mjs` and `config/scenarios.json` are competing scenario sources; the runner uses the former, while legacy `run-scenarios.mjs` uses the latter.
- Legacy `run-scenarios.mjs` infers decisions from HTTP status, uses plain HTTP, writes fixed result files, and duplicates metrics/reporting; it is not authoritative-quality evidence.
- Legacy `browser-tracking.mjs` uses plain HTTP and separate fixed reporting; Secure `__Host-` identity cookies require HTTPS through Nginx.
- `reset-lab-environment.mjs` is destructive and must never be invoked by this task or the E2E runner.
- Origin already provides polished responsive home/catalog/product/login/checkout flows, local assets, search/filter/sort/cart, simulated forms, tracking injection, and stable IDs. Missing dedicated support/contact interaction and some explicit test identifiers.
- Prior run evidence (2026-12-23): overall PARTIAL; phases 00–06 and 10 passed, 08/09 partial, 07 failed. Historical evidence only, not current verification.
- Existing detection uses risk/AI/behavior signals rather than a signature WAF; inert payload canaries must not automatically be expected to mitigate.
- Backend registration creates Organization, OWNER User, Passkey, and default Policy transactionally; server creation generates the tracking ID and returns before asynchronous Origin probing and AI provisioning finish.
- Dashboard policy writes use JWT organization/role authorization; Gateway resolution uses the internal Gateway key. `policyVersion` is the persisted `Policy.updatedAt` ISO value, so every mutation and restoration must be confirmed through Gateway resolution after cache expiry.
- Behavior ingestion is server/tracking-ID scoped, honors active organization/tracking/excluded-path settings, uses `BehaviorIngestBatch` idempotency, and atomically updates daily/page/transition/click aggregates. HTTP 204 alone is not persistence evidence.
- Canonical reputation identity is DEVICE_ID, then unambiguous DEVICE_FINGERPRINT, then SESSION_ID. IP/JA3/JA4 are supporting network evidence only; legacy IP-only reputation rows are not identity bans.
- AI `/analyze` and `/admin/*` use separate credentials. Missing models return neutral `not_ready` results rather than transport failures; Behavior scoring may still occur on that path.
- Behavior samples are validated 31-dimensional, organization-scoped Redis observations. Only clean, real, eligible ALLOW observations qualify for training; simulation/replay/non-ALLOW data must not qualify.
- Behavior publication requires training readiness, completed passing evaluation, at least 100 real samples, and a valid persisted artifact. SHADOW scores without changing decisions; ACTIVE cannot weaken an existing escalation or block solely from Behavior.
- Gateway Shadow permanent tests require identical final ALLOW/BLOCK outcomes across low/high/null/invalid scores, timeout, and malformed responses, while preserving complete trusted organization/feature contracts.

## Implemented Changes
- Prior session: created this progress file only.
- Partial pre-existing edits found on takeover (NOT made by takeover session, preserved and being completed): `scripts/e2e/profiles.mjs` created (bounded profile definitions and selectors, not yet imported by runner); `env.mjs` extended with `E2E_PROFILE` (default `standard`), profile requestBudget cap validation, `clearanceModes` default from profile; `helpers.mjs` `createLedger` extended with `trafficClass` (`controlled` vs `asset`/`browser`/`tracking`), `scenarioStatus`, `expectedAiInvocation`, `enforcementType` fields (not yet populated/enforced consistently by runner/report).

## Phase C Implementation Plan (takeover session)
1. Complete `profiles.mjs` + `env.mjs` so profiles `smoke` (30–40), `standard` (100–140, default), `comprehensive` (180–240) select scenario subsets and per-phase scenario counts from the single catalog `matrix.mjs` (no duplicated scenario definitions, no second runner). Default `npm run e2e` = standard; add `e2e:smoke`, `e2e:standard`, `e2e:comprehensive` scripts to `security-lab/package.json` and root `package.json`. Keep `phases` selecting all phases by profile with scenario-count depth differences (and `E2E_PHASES` explicit overrides reported honestly).
2. Layer 0 static validation (`--validate-config` / `npm run e2e:validate` and `--layer0`): syntax (`node --check` on E2E modules and origin JS), imports (dynamic `import()` of modules), config (`createConfig`), scenario catalog invariants (unique IDs, required fields, allowed expectedDecision/classes, accuracy flags exclude rate-limit/IP-ban/origin-enforcement), profile definitions and expected controlled-request budget estimates within `[min,max]` bounds, runner CLI argument parsing (`--profile`, `--validate-config`, `--layer`, `--help`), report schema validator self-check (including zero-denominator `N/A` behavior). Zero product traffic and zero writes to product services.
3. Explicit scenario statuses (`PASS`, `FAIL`, `BLOCKED`, `SKIPPED`, `INVALID`, `NOT_RUN`) tracked in a scenario registry on `ctx.scenarios` (and per ledger entry `scenarioStatus`/`scenarioStatusReason`), distinguishing product assertion failure (`FAIL` with `classification: product_defect|harness_defect|incorrect_expectation|...`) from harness/infra/setup block (`BLOCKED`) and invalid measurement (`INVALID`). Phase statuses extended to include `SKIPPED` and `INVALID` (phases use `PASS | FAIL | PARTIAL | BLOCKED | SKIPPED | INVALID | NOT_RUN`), and overall verdict restricted to `PASS | PARTIAL | FAIL | BLOCKED` with critical skipped/invalid/not-run/unverified preventing `PASS`.
4. Bounded request accounting and ledger (`request-ledger.jsonl` + reconciliation):
   - Seven disjoint traffic categories: `controlled`, `browser_nav`, `asset`, `tracking`, `health`, `service_internal`, `unmatched`.
   - Only deliberate controlled benchmark/security probes spend `budgetUsed` (bounded by profile `requestBudget`), and controlled benchmark count must fall within profile target `[min,max]` when all selected phases execute.
   - Unmatched Gateway benchmark records remaining after correlation matching are explicitly collected and classified (`unmatched_request`, `browser_auxiliary`, `service_internal`, `timing_issue`, `duplicate_accounting`, `missing_evidence`, `harness_defect`, `product_defect`, `unknown`) instead of silently dropped; cross-layer counts (client ledger, Nginx reachability, Gateway benchmark/runtime counters, AI invocation records vs counters, Origin-served evidence, DB events) reported with discrepancy classes.
5. Metrics & performance truthfulness (`metrics.json`, `metrics.csv`, `phases.json`, `summary.json`, `issues.md`, `report.md`, `environment-summary.json`, `organization-server.json`):
   - Rate limit, IP ban, and challenge-lifecycle enforcement results excluded from general detection confusion matrix and reported in separate `enforcement` section.
   - Detection metrics computed only from valid matched (`PASS`/`FAIL` scenario status, benchmark-matched, non-contaminated, accuracy-eligible) controlled detection scenarios. TP/FN/TN/FP, Accuracy, Precision, Recall, F1, FPR, FNR, Legitimate Pass Rate — zero denominator → `null` (serialized as `null` in JSON and `N/A` in CSV/Markdown, never fake 0).
   - AI accounting separates expected invocation, actual invocation, success (`aiStatus === "ok"`), error (`failed`), timeout (`timeout`), shed/skipped/not_invoked, AI latency (`aiMs`), and final Gateway decision. Invocation is never equated with detection.
   - Performance percentiles only over valid matched controlled benchmark requests (excluding assets, browser navigations/aux, warm-up, health checks), reporting mean/min/max/p50/p95/p99 + error and timeout rates.
6. Policy restoration: capture actual original policy via `GET /policies/me` (and `resolvePolicy` snapshot/version) in Phase 02 after auth is established (reuse AND create mode), persist in `ctx.originalPolicy`, restore in `finally`/Phase 10 through `patchPolicyAndConfirm`, and verify restoration; Phase 10 restoration failure marks cleanup/restoration issue and prevents PASS. Also restore after isolated Clearance runs and after each policy-mutating phase group on failure.
7. Clearance independent Gateway processes (focused module `scripts/e2e/clearance-processes.mjs` + optional Layer 2 integration runner support):
   - Spawn runner-owned Gateway processes via `node --import tsx --input-type=module -e <bootstrap>` with `cwd = gateway/`, explicit `PORT` (free loopback ports discovered dynamically, never user ports), `HOST=127.0.0.1`, `CLEARANCE_ENABLED=true` / `false`, `GATEWAY_BENCHMARK_MODE=true`. Never touch `.env`, never restart Nginx/Redis/user processes, never kill by port lookup — only the exact `ChildProcess` handle spawned by us (and verify PID exited + port closed).
   - Verify explicit effective `config.clearance.enabled` from the spawned process itself (startup JSON handshake importing `gateway/src/config.ts` `config.clearance.enabled`, port, PID) + `/health` liveness + behavior.
   - Run enabled checks on isolated ON process (issuance, valid token cookie + `x-falvex-clearance` header fast path, tampered token rejection, challenge lifecycle) and disabled checks on isolated OFF process (no cookie issuance, no bypass from token issued by the ON process, cookie/header bypass rejected, `clearedFastPath` counter stays 0, requests still inspected/challenged per policy). Stop processes in `finally`. Safety: direct loopback HTTP to isolated ports with `Host: <domain>` (Nginx upstream is fixed to `gateway:3000` and is not restarted).
   - If spawning is unsafe/impossible (missing deps, port conflict, startup failure), report Clearance independent verification as `BLOCKED` with evidence — never claim both modes passed on one process.
8. Origin contract + storefront confirmed gaps + safe IP/rate-limit isolation:
   - Fix `/api/echo-headers` contract mismatch on the Origin side by adding `forwardedHeadersPresent` (matching `/api/products` existing contract and runner assertion) while retaining existing flat keys.
   - Add missing `support.html` + `POST /api/support` simulated endpoint (with validation error on empty message → exercises loading/error states) + Support nav/footer links + `data-testid` attributes on primary controls + `app.js` support handler.
   - Isolate rate-limit and IP-ban probes from shared loopback/NAT IP using unique reserved documentation-range synthetic client IPs (`192.0.2.0/24` / `198.51.100.0/24` / `203.0.113.0/24`) via direct loopback Gateway requests (`X-Real-IP` + `X-Forwarded-For`), unique per subphase/run, with exact scoped cleanup of only run-created Redis ban/rate keys for those synthetic IPs in `finally`. Correct rate-limit expected boundaries below/at/above limit with `banOnMaxRequests=false` verified, and IP-ban last with `banOnMaxRequests=true` + fresh-identity sharing same IP probe (`expectedDecision` aligned to verified `NETWORK_ABUSE_BAN_SCOPE` behavior).
   - Fix `matrix.mjs` policy scenario ID collision (`P08-L01` used for both strict and permissive while report filtered `P08-C1-`/`P08-C2-` which never existed); use explicit variant-prefixed scenario IDs and matching report filters.
   - Reduce competing scenario source drift: make `config/scenarios.json` explicitly documented as a non-authoritative legacy export and have Layer 0 check `matrix.mjs` as the single authoritative catalog; convert legacy `run-scenarios.mjs` / `browser-tracking.mjs` to thin delegating wrappers (or explicit legacy deprecation delegation) so they cannot silently overwrite fixed result files or report HTTP status as decisions. (Verify before replacing: keep safe exports if external callers import them.)
9. Layered execution (`--layer` / npm scripts): Layer 0 static (no traffic), Layer 1 targeted permanent component tests only (Gateway vitest clearance/identity/behavior-shadow/tracking/policy targeted files; Backend node:test targeted unit files `reputation-identity.test.ts`, policies/ai client targeted unit tests; AI pytest targeted `test_request_pipeline.py`, `test_behavior_production.py`/`test_behavior_detector.py` etc.), Layer 2 service integration checks (Gateway↔Backend resolve, Gateway↔AI analyze/admin auth & not_ready, Backend↔PostgreSQL, AI↔Redis status, Tracking→Backend persistence, Gateway↔Origin direct forwarding via isolated Gateway), Layer 3 real E2E through Nginx→Gateway→Backend/AI→Origin. Reports clearly separate `layerResults` (`LAYER_0`, `LAYER_1`, `LAYER_2`, `LAYER_3`).

## Verification
- `git status --short`: extensive pre-existing modifications, deletions, and untracked E2E/component-test files. All preserved.
- Inspected relevant diff statistics; no existing change was discarded or overwritten.
- Secret-safe environment audit passed: Backend, Gateway, and AI env files exist; required DB, Redis, JWT, Gateway, Clearance, Behavior, AI internal, and AI admin settings are present; `createConfig()` returned no errors or warnings.
- `CLEARANCE_ENABLED` is absent from `gateway/.env`, so the verified process default is enabled. AI `REDIS_PASSWORD` and `BACKEND_INTERNAL_TOKEN` are empty; no owner token is configured, which is valid for default create-tenant mode.
- No credentials were printed, no env files were modified, and no test command or product traffic has executed yet in this session.

## Remaining Work
- Define and implement the smallest gap-only architecture and profiles.
- Complete component/integration/security/Clearance/Behavior coverage and storefront gaps.
- Run layered verification, reconcile evidence, and generate truthful final artifacts.

## Known Problems
- Required `security-lab/docker-compose.nginx-lab.yml` path is absent; actual file is `security-lab/config/docker-compose.nginx-lab.yml`.
- Only Backend and Security Lab `.env.example` files exist; no root/Gateway/AI examples were found.
- Current artifacts do not match required names/formats exactly (`request-ledger.jsonl`, `summary.json`, `phases.json`, `metrics.json`, `metrics.csv`, `issues.md`, `report.md`).
- Current ledger mixes controlled and browser requests in one budget and lacks complete cross-log reconciliation and unmatched-product-record classification.
- Rate-limit and IP-ban entries currently contribute to detection confusion-matrix metrics instead of being reported only as separate enforcement metrics.
- Accuracy and legitimate pass rate are incomplete; performance percentiles include browser auxiliary traffic.
- Current runner does not start/stop isolated Gateway processes for Clearance ON/OFF.
- Existing policy restoration targets `BASELINE_POLICY`, not a captured original policy in reuse mode.
- Scenario execution has phase statuses but not the required per-scenario PASS/FAIL/BLOCKED/SKIPPED/INVALID/NOT_RUN status model.
- Origin `/api/echo-headers` response shape does not match the runner's `forwardedHeadersPresent` assertion, creating a known harness/origin contract mismatch.

## Exact Files Requiring Changes (confirmed gaps)
- `security-lab/scripts/e2e/{env,matrix,helpers,report,runner}.mjs`; likely extract focused modules from `runner.mjs` rather than add another runner.
- `security-lab/package.json`, `security-lab/.env.example`, `security-lab/README.md`.
- `security-lab/origin/server.js` and local public assets only for confirmed storefront/assertion gaps.
- Legacy focused scripts only where needed to delegate to the authoritative runner and remove competing behavior.
- Production files only after a separate evidence-based defect classification; none authorized for edit yet.

## Live Environment Observations (takeover session, 2026-12-24 ~01:25)
- Docker running: `falvex-nginx` (healthy, ports 80/443) and `falvex-redis` (healthy, port 6379) up ~5h. Postgres listening on host port 5432 (PID 8488).
- Nginx effective upstream: `falvex_gateway { server gateway:3000; }` with compose `extra_hosts: gateway:host-gateway` → Nginx sends traffic to host port **3000**. Nginx sets `X-Real-IP $remote_addr` and `X-Forwarded-For $proxy_add_x_forwarded_for` (so via Nginx all requests share Docker bridge source IP).
- **Not currently running on host:** Gateway (`:3000` not listening), Backend (`:4000` not listening), AI service (`:8001` not listening), Origin (`:5055` not listening). The only `node.exe` processes on the machine belong to WorkBuddy itself — none are user product servers. Never kill them.
- Verified production IP/rate-limit contracts from code:
  - `gateway/src/app.ts:3820` `rlEarly.shouldBanOnHard` (`rate-limiter.ts:300` = `hardExceeded && (banOnHardLimit ?? banOnMaxRequests)`) calls `applyBan` with `scope: NETWORK_ABUSE_BAN_SCOPE` (`["ip"]`, `reason: "hard_rate_limit"`, Redis key `falvex:ban:ip:<orgId>:<ip>` with TTL `temporaryBanMinutes*60`) and returns HTTP 403 with benchmark decision `BLOCK`. Without `banOnMaxRequests`, hard limit returns HTTP 429 decision `RATE_LIMIT` (line 3841).
  - `policy.engine` `max_requests_ban` temporary_ban path (`app.ts:4031`) uses `scope: DEVICE_INCIDENT_BAN_SCOPE` (`device_id`, `session`, `fingerprint` — **never IP**; comment at lines 273–281: IP is not visitor identity). Therefore device-bans do NOT ban fresh identities on the same IP, while `shouldBanOnHard` DOES write a real IP-scoped Redis ban that affects a fresh DEVICE_ID on the same IP.
  - Gateway `extractRealIp` (`app.ts:4215`) prefers `x-real-ip` then first `x-forwarded-for` then `request.ip`. Direct loopback requests to Gateway can supply unique RFC 5737 TEST-NET IPs to isolate rate-limit and IP-ban phases without touching shared loopback/NAT IPs.
  - Gateway `/health` and `/internal/status` do not expose `clearance.enabled`; explicit effective config for isolated processes will be verified via process-entry import of `config.clearance.enabled` emitted before `startServer()` plus behavioral assertions on that exact PID/port.

## Next Action
- Execute Phase C Implementation Plan item 1–5 (profiles/matrix cleanup, `env.mjs` profile wiring, Layer 0 static validator module, explicit scenario registry/statuses, ledger categories + bounded accounting, and `report.mjs` artifact/metrics overhaul), then item 6–8 (policy capture/restore, `clearance-processes.mjs`, origin/support contract gaps), wire `runner.mjs`, and run Layer 0 static validation + targeted Layer 1 permanent tests.

---

## Session 2026-12-24 — Phase C Continuation (Recovery Checkpoint A)

### 1. Completed
- Repository recovery performed without modifying code or discarding any existing change.
- Confirmed pre-existing working tree changes (modified/deleted files across `ai-service/`, `backend/`, `frontend/`, `gateway/`, `infrastructure/`, `security-lab/`; untracked `security-lab/scripts/e2e/`, `gateway/tests/challenge/`, `backend/tests/unit/reputation-identity.test.ts`, `security-lab/scripts/reset-lab-environment.mjs`, etc.) are all preserved.
- Confirmed the previous session's Phase C module files exist and pass `node --check`:
  - `security-lab/scripts/e2e/profiles.mjs` (246 lines)
  - `security-lab/scripts/e2e/statuses.mjs` (417 lines)
  - `security-lab/scripts/e2e/validation.mjs` (632 lines)
  - `security-lab/scripts/e2e/report.mjs` (1378 lines, rewritten)
  - `security-lab/scripts/e2e/clearance-processes.mjs` (959 lines)
  - `security-lab/scripts/e2e/layers.mjs` (494 lines)
  - `security-lab/scripts/e2e/env.mjs` (538 lines, profile wiring added)
  - `security-lab/scripts/e2e/helpers.mjs` (1819 lines, traffic classes / ledger / rawGatewayRequest / scoped cleanup added)
  - `security-lab/scripts/e2e/matrix.mjs` (426 lines, variant-qualified policy IDs + rate-limit/IP-ban scenarios)
  - `security-lab/scripts/e2e/runner.mjs` (3238 lines) — **NOT YET MODIFIED**; still the pre-Phase-C runner (last modified 2026-12-23 22:24).
- Recovered exact stopping point: previous session was verifying production Redis key templates and helper signatures immediately before wiring `runner.mjs`.

### 2. Files Read
- `security-lab/E2E-REBUILD-STATUS.md`
- `security-lab/scripts/e2e/{profiles,statuses,runner,matrix,report,validation,clearance-processes,layers,env,helpers}.mjs`
- `gateway/src/app.ts` (clearance issuance points, `forwardWith`/`grantAfterJsStage`, `planGatewayPath`, `isJsChallengeEnabled`, `shouldChallengeAllVisitors`, `extractRealIp`, final path switch)
- `gateway/src/detection/suspicion-router.ts` (low-risk default route `silent_js_challenge`)
- `gateway/src/detection/rate-limiter.ts` (key templates `falvex:rl:soft:ip|dev:<orgId>:<id>`, `falvex:rl:hard:ip|dev:<orgId>:<id>`)
- `gateway/src/detection/ban.manager.ts` (key templates `falvex:ban:ip|dev|device|session:<orgId>:<...>`, `falvex:ban:index:<orgId>`, `falvex:id:fp:<orgId>:<fp>`)
- `gateway/src/challenge/js-challenge.ts` (challenge script does `fetch POST` with credentials, no reload; challenge HTML has no store content)

### 3. Files Modified
- `security-lab/E2E-REBUILD-STATUS.md` (this recovery checkpoint only).

### 4. Verification
- `git status --short` / `git diff --stat` / `git diff --cached --stat`: staged diff empty; extensive pre-existing working-tree modifications/deletions/untracked files confirmed preserved.
- `node --check` on all 10 modules under `security-lab/scripts/e2e/`: **PASS** (syntax only; does not prove runtime integration).
- Verified production contracts relevant to remaining wiring:
  - `isJsChallengeEnabled(policy)` is true unless `enableJsChallenge === false`; low-risk route defaults to `silent_js_challenge`; with `challengeAllVisitors: false` a fresh browser solving JS receives `__falvex_clearance` directly (`app.ts:3553`) when `CLEARANCE_ENABLED=true`, and no clearance cookie when disabled. This matches `clearance-processes.mjs` policy (`enableJsChallenge: true, challengeAllVisitors: false`) and its `navigateUntilAllowed` browser flow.
  - `rawGatewayRequest` in `helpers.mjs` sets `X-Real-IP`/`X-Forwarded-For` from `sourceIp`; Gateway `extractRealIp` prefers `x-real-ip`, so synthetic RFC 5737 IP isolation is valid.
  - `cleanupScopedRedisKeys(container, { orgId, exactKeys, prefixes })` never deletes `falvex:ban:index:<orgId>` and runs `SREM` for deleted `falvex:ban:*` keys.

### 5. Remaining Work
- Wire `runner.mjs` to the completed modules (imports, profile selectors, policy capture/restoration, planned scenario registry, stateless raw HTTPS scenario batches, isolated clearance phase, synthetic-IP rate-limit/IP-ban subphases, layered CLI flags, overall verdict + report validation).
- Run focused static verification (Layer 0) and fix integration defects within repair budget.
- Do NOT run the full E2E matrix in this continuation.

### 6. Next Action
- Edit `security-lab/scripts/e2e/runner.mjs` to integrate `profiles.mjs`, `statuses.mjs`, `validation.mjs`, `layers.mjs`, and `clearance-processes.mjs` (imports + helpers first, then phase updates), then run `node --check` and Layer 0 validation.

---

## Session 2026-12-24 — Phase C Continuation (Checkpoints B–E: Interface Verification, Module Completion, Runner Integration, Static Verification)

### Checkpoint B — Interface Verification (production contracts before wiring)
- **Completed**
  - Verified Gateway hard-fail path (`gateway/src/app.ts:3493-3530`): `handleJsHardFail` → `maybeBanAfterChallengeFail` → `emitEvent(ctx, "BLOCK", …)` → HTTP 403 with `{ failCount, banned }`; `emitEvent` sets `ctx.finalDecision` and calls `emitBenchmarkDecision({ decision: "BLOCK", … })`, so identity-ban probes F1/F2 legitimately match a Gateway benchmark decision of `BLOCK`.
  - Verified `POST /.well-known/falvex/challenge/js` handling (`app.ts:3533-3587`): `isJsChallengeResponse(request)` routes to `handleJsChallenge`; `js.passed` issues `__falvex_clearance` only when `!config.clearance.enabled` guard allows and `challengeAll && !monitorOnly` is false (`setJsPassCookie` otherwise).
  - Verified `matchBenchmarkRecords` skips already-matched entries (idempotent across repeated `matchPhase` calls) and requires `correlationId` pass, scenario-header pass, or bounded method+path+time fallback.
  - Verified `patchPolicyAndConfirm` return shape (`confirmed`, `alreadyEffective`, `reason`, `policyVersionBefore/After`, `observed`, `resolvedPolicySnapshot`) and `backend.getPolicy()` (`GET /policies/me`).
  - Verified `rawGatewayRequest` sets `X-Real-IP` + `X-Forwarded-For` from `sourceIp` and `X-FALVEX-Correlation-Id` from `entry.requestId`; `rawLabRequest` uses `entry.method` and optional `body`.
  - Verified `safeBodyFields` allowlist includes `failCount` and `banned` (identity-ban evidence) and `forwardedHeadersPresent` (origin echo evidence).
- **Files Read**: `gateway/src/app.ts` (1780–1870, 3493–3600), `security-lab/scripts/e2e/helpers.mjs` (345–372, 468–640, 684–712, 966–1036, 1369–1492), `security-lab/scripts/e2e/statuses.mjs` (1–417), `security-lab/scripts/e2e/report.mjs` (53–55, 1155–1185), `security-lab/scripts/e2e/profiles.mjs` (1–246), `security-lab/scripts/e2e/matrix.mjs` (137–426), `security-lab/scripts/e2e/layers.mjs` (170–494), `security-lab/scripts/e2e/validation.mjs` (50–632).
- **Files Modified**: none (verification only).
- **Verification**: Contracts confirmed against source; no assumptions left unverified for the wired interfaces.
- **Remaining Work**: module fixes discovered during verification (see Checkpoint C).
- **Next Action**: Fix confirmed module defects found by static validation.

### Checkpoint C — Module Completion (defects found and fixed)
- **Completed**
  - `env.mjs`: fixed invalid-profile negative case — `createConfig({ profile: "not-a-profile" })` previously called `getProfile(null)` which defaulted back to `standard` via `parseProfileName(null)` and returned `validation.ok === true`. Now `const profile = profileName ? getProfile(profileName) : null;` so unknown profiles are rejected as required by Layer 0.
  - `validation.mjs`: added missing `stateFile`, `resultsDir`, `runDir`, `retainState`, `retainResults`, `cleanupTestState`, `cleanupCreatedTenant`, `dbEvidence`, `orgIsolationCheck` to the report self-test `fakeCtx.config` so `sanitizeConfig(config)` (called by `buildReportArtifacts`) can compute `path.relative` without throwing.
  - `report.mjs`, `clearance-processes.mjs`, `layers.mjs`, `statuses.mjs`, `profiles.mjs`, `helpers.mjs`, `matrix.mjs` re-verified by import + Layer 0 checks; no further changes required.
- **Files Modified**: `security-lab/scripts/e2e/env.mjs`, `security-lab/scripts/e2e/validation.mjs`.
- **Verification**: Layer 0 static validation `PASS 10/10` after fixes.
- **Remaining Work**: runner integration (Checkpoint D).
- **Next Action**: complete `runner.mjs` phase wiring.

### Checkpoint D — Runner Integration (`security-lab/scripts/e2e/runner.mjs`)
- **Completed**
  - Imports wired: `profiles.mjs` selectors (`selectBaselineScenarios`, `selectIpBanScenarios`, `selectOriginScenarios`, `selectPolicyVariant`, `selectRateLimitScenarios`), `statuses.mjs` (`applyScenarioEvaluation`, `computeOverallVerdict`, `normalizePhaseStatus`), `validation.mjs` (`parseRunnerArgs`, `runLayer0Validation`, `runnerHelpText`, `validateReportDirectory`), `layers.mjs` (`runLayer1Tests`, `runLayer2Integration`), `clearance-processes.mjs` (`runIsolatedClearancePhase`), helpers (`cleanupScopedRedisKeys`, `rawGatewayRequest`, `redisCli`, `sha256Hex`). Removed local `VALID_STATUSES`/`normalizeStatus`.
  - Added helpers: `POLICY_EDITABLE_FIELDS` (25 fields mirrored from `policies.schema.ts`), `projectPolicyPatch`, `policyEditableEquals`, `phaseStatusFromEntries`, `countScenarioStatuses`, `registerPlanned`, `sendDirectGatewayProbe`.
  - `matchPhase(ctx, phase, { includeDirect })`: filters controlled entries, excludes direct-to-Gateway entries unless `includeDirect` (used only by main-Gateway destructive subphases), protects all ledger request IDs from fallback matching, and records unclaimed benchmark records using claimed record references + correlation IDs + request IDs.
  - `runBrowserScenarioSet`: stateless Node HTTPS through Nginx with fresh `__Host-falvex_did`/`__Host-falvex_sid` per batch and no `__falvex_clearance`; records `clientType: "node_https"`, measures `clearedFastPath` delta per batch, registers planned scenarios, returns `{ results, budgetExhausted, match, clearedFastPathDelta }`.
  - `phase02`: captures pre-mutation policy into `ctx.originalPolicyPatch`/`ctx.policyCapture` in both reuse (`GET /policies/me` before any mutation) and create (post-provisioning `GET /policies/me`, fallback to `BASELINE_POLICY` with limitation) modes.
  - `phase03`: added `support-page` journey step (`/support.html`, `#support-form`, `#support-name`, `#support-email`, `#support-message`, `#support-status[data-state]` error→success) and `telemetryStates.backendPersistedVerified` from `behaviorIngestBatch` count delta.
  - `phase04`: profile-selected baseline scenarios, stateless batch, `phaseStatusFromEntries`, classification.
  - `phase05`: profile-selected behavior scenarios, stateless batch, expanded shadow diff records (scenario/request/correlation IDs), scenario-status-aware overall status.
  - `phase06`: replaced with `runIsolatedClearancePhase(ctx, { createInstrumentedContext, navigateUntilAllowed, prerequisiteBlocked, safePatch, registerPlanned })`; legacy single-process helpers remain unreferenced.
  - `phase07`: profile-bounded browser contexts/requests/raw probes (`plan.identityRawKeys` slice, `identityBanScenarios` gating, `orgIsolationCheck`/`crossOrgProbes` gating); identity-ban probes now send `method`, `headers` (`x-falvex-challenge: js`), `body`, `expectedDecision`/`assertionMode` and record `failCount`/`banned`; scoped Redis cleanup in `finally` (`falvex:chal:fail:*`, `falvex:ban:device|session|dev:*` exact/prefix, index preserved); isolation org policy captured before patch and restored/verified in `finally`; reuses primary-org banned DEVICE_ID for cross-org probe when available; smoke profile no longer penalized for profile-skipped subphases.
  - `phase08`: policy variants selected by profile (`policyVariants`, `policyVariantLevels`), stateless batches, subphase status from scenario statuses, profile-excluded variants `SKIPPED`; challenge lifecycle gated by `profileDef.challengeLifecycle`; `P08-ADV-FINGERPRINT` registered planned with explicit expectations; overall status ignores `SKIPPED`.
  - `phase09`: profile-selected origin scenarios (`selectOriginScenarios`), stateless batch, `forwardedHeadersPresent` accepts nested or flat origin shape, `P09-BLOCKED-PROBE` registered planned (observational, excluded from accuracy), correlation counts controlled scenario entries.
  - `phase08Destructive`: rate-limit and IP-ban rewritten — profile counts/limits (`rateLimitScenarios`/`rateLimitHardLimit`, `ipBanScenarios`/`ipBanHardLimit`), policy `rateLimitRequests = maxRequestsPerIp = hardLimit`, `banOnMaxRequests` false/true respectively, direct loopback `rawGatewayRequest` with synthetic RFC 5737 IPs (`192.0.2.10`, `198.51.100.20`), `eligibleForAccuracy: false`, `enforcementType`/`intendedMechanism`, `registerPlanned`, `checksResult`-free decision assertions, `finally` scoped Redis cleanup of synthetic-IP + probe-identity keys, profile-excluded subphases `SKIPPED`, overall status ignores `SKIPPED`.
  - `phase10`: restores `ctx.originalPolicyPatch` (captured original) via `safePatch`, verifies with `resolvePolicy` + `policyEditableEquals`, records `ctx.policyRestoration`.
  - `computeOverallStatus`: delegates to `computeOverallVerdict(ctx, { phaseOrder, phaseStatus, plannedScenarios })`, stores `ctx.overallVerdict`, `ctx.scenarioRollup`, `ctx.overallClassification`.
  - `runPhase`: uses `normalizePhaseStatus`.
  - `runFullE2E`: `parseRunnerArgs`; `--help` prints `runnerHelpText()`; `--validate-config`/`--layer 0` run `runLayer0Validation` (zero traffic); `--layer 1|2|all` run `runLayer1Tests`/`runLayer2Integration` with result folders; default/`--layer e2e` runs full E2E with `createConfig({ profile })`; new `ctx` fields (`plannedScenarios`, `unmatchedBenchmarkRecords`, `originalPolicyPatch`, `policyCapture`, `policyRestoration`, `layer0Result`, `layerEvidenceDetails`, `overallClassification`, `overallVerdict`, `scenarioRollup`); top-level `finally` fallback restores captured original policy if phase 10 did not; report directory validated with `validateReportDirectory` after write; summary includes profile/classification/scenario counts.
- **Files Modified**: `security-lab/scripts/e2e/runner.mjs`.
- **Verification**: `node --check security-lab/scripts/e2e/runner.mjs` PASS; no stale `normalizeStatus`/`page` references remain in `runBrowserScenarioSet` call sites.
- **Remaining Work**: storefront gaps, package scripts, gitignore, Checkpoint E static verification, Checkpoint F final handoff.
- **Next Action**: implement confirmed storefront gaps and run Layer 0.

### Checkpoint E — Static Verification & Storefront Contract Gaps
- **Completed**
  - `security-lab/origin/server.js`: `/api/echo-headers` now returns nested `forwardedHeadersPresent: { xFalvexProtected, xFalvexRequestId, xForwardedFor }` while preserving existing flat fields; added `POST /api/support` with JSON validation (`INVALID_JSON`, `NAME_REQUIRED`, `INVALID_EMAIL`, `MESSAGE_REQUIRED`) and success `{ ok: true, simulated: true, ticketId: "LAB-SUPPORT-0001", topic, message }`.
  - Added `security-lab/origin/public/support.html` (`#support-form`, `#support-name`, `#support-email`, `#support-topic`, `#support-message`, `#support-status[data-state]`, submit button, tracker meta/script like other pages); added Support nav link to all storefront pages.
  - `security-lab/origin/public/app.js`: support form handler with client validation and `data-state` transitions `loading` → `success` / `error`; login and checkout statuses now set `data-state` (`loading`/`success`/`error`); generated product cards/buttons include `data-testid` attributes.
  - `security-lab/origin/public/styles.css`: `.field select/textarea` styling and `.feedback[data-state=loading|error|success]` colors.
  - `security-lab/origin/public/{index,catalog,product,login,checkout}.html`: `data-testid` attributes on primary interactive controls (search forms/inputs, grids, filters, sort, load buttons, product name/meta, qty, add-to-cart, cart feedback, login form/fields/status, cart summary, checkout button/status, cart count).
  - `security-lab/package.json`: added `e2e:smoke`, `e2e:standard`, `e2e:comprehensive`, `e2e:layer1`, `e2e:layer2` scripts (default `e2e` remains `node scripts/e2e/runner.mjs` → standard profile default).
  - `security-lab/.gitignore`: added `results/*` + `!results/.gitkeep` (placeholder preserved).
- **Files Modified**: `security-lab/origin/server.js`, `security-lab/origin/public/{support.html (new),app.js,styles.css,index.html,catalog.html,product.html,login.html,checkout.html}`, `security-lab/package.json`, `security-lab/.gitignore`, `security-lab/scripts/e2e/{runner.mjs,env.mjs,validation.mjs}`.
- **Verification**
  - `node --check security-lab/scripts/e2e/runner.mjs` → PASS.
  - `node --check security-lab/origin/server.js` and `node --check security-lab/origin/public/app.js` → PASS.
  - `cd security-lab && node scripts/e2e/runner.mjs --validate-config` → **STATUS=PASS, 10/10 static checks passed, exit code 0, `productTrafficSent: false`** (checks: `args.parser`, `args.invocation`, `syntax.modules`, `imports.modules`, `profiles.definitions`, `config.profiles_and_safety`, `matrix.catalog_invariants`, `statuses.state_machine`, `ledger.traffic_classes`, `report.schema_and_metrics_selftest`).
  - No product traffic, no full E2E matrix, no benchmarks, no full test suites, no service restarts, no Redis/DB destructive commands were run in this continuation.
- **Remaining Work**
  - Checkpoint F final handoff and final repo-state confirmation.
  - Live Layer 3 E2E execution (`npm run e2e:smoke`, then standard/comprehensive) remains intentionally NOT RUN in this continuation per test-budget discipline; requires running Gateway/Backend/AI/Origin services and will exercise real traffic.
  - Layer 1/2 execution (`--layer 1`, `--layer 2`) was not run in this continuation; Layer 0 verified only static/schema/syntax contracts.
  - `security-lab/README.md` may still describe older runner flags/artifact layout; not modified in this continuation.
  - `report.mjs`/`clearance-processes.mjs`/`layers.mjs` runtime behavior against live services is not yet proven by execution (only static/import/schema checks).
- **Next Action**
  - Write Checkpoint F final handoff, verify `git status --short` matches the file list above, and report final state with the exact next live command (`cd security-lab && npm run e2e:smoke` after services are running).

---

## Session 2026-12-24 — Phase C Continuation (Checkpoint F: Final Handoff)

### 1. Completed
- Phase C module completion and `runner.mjs` integration completed; Layer 0 static validation passes 10/10 with zero product traffic.
- Confirmed no forbidden operations were used: no `git reset --hard`, no `git clean`, no `git checkout` discarding work, no `reset-lab-environment.mjs`, no DB resets/migrations, no Redis `FLUSHALL`/`FLUSHDB`, no process kills/restarts, no port-based kills.
- Preserved all pre-existing working tree modifications/deletions/untracked files.

### 2. Files Read
- `security-lab/E2E-REBUILD-STATUS.md`, `security-lab/scripts/e2e/*.mjs`, `gateway/src/app.ts`, `gateway/src/detection/{rate-limiter,ban.manager}.ts`, `gateway/src/challenge/js-challenge.ts`, `security-lab/origin/server.js`, `security-lab/origin/public/*`, `security-lab/package.json`, `security-lab/.gitignore`.

### 3. Files Modified (this session, 2026-12-24)
- `security-lab/scripts/e2e/runner.mjs` — full Phase C integration (imports/helpers, phases 02–10, overall verdict, layered CLI, policy capture/restore, report validation).
- `security-lab/scripts/e2e/env.mjs` — invalid profile rejection fix.
- `security-lab/scripts/e2e/validation.mjs` — report self-test fixture paths.
- `security-lab/origin/server.js` — `/api/echo-headers` `forwardedHeadersPresent`; `POST /api/support`.
- `security-lab/origin/public/support.html` — new support page.
- `security-lab/origin/public/app.js` — support handler, loading/error/success states, test IDs on generated elements.
- `security-lab/origin/public/styles.css` — textarea/select and feedback state styles.
- `security-lab/origin/public/{index,catalog,product,login,checkout}.html` — Support nav links + `data-testid` attributes.
- `security-lab/package.json` — profile/layer npm scripts.
- `security-lab/.gitignore` — ignore `results/*` except `.gitkeep`.
- `security-lab/E2E-REBUILD-STATUS.md` — Checkpoints A–F.

### 4. Verification
- `node --check` PASS on `runner.mjs`, `env.mjs`, `validation.mjs`, `origin/server.js`, `origin/public/app.js` (and Layer 0 checks 13 modules with `node --check`).
- Layer 0 `--validate-config`: **PASS 10/10** (exit 0, `productTrafficSent: false`).
- `git status --short`: all pre-existing changes preserved; new untracked files include `security-lab/origin/public/support.html` and the Phase C modules.

### 5. Remaining Work
- Live Layer 3 execution (`e2e:smoke` → `e2e:standard` → `e2e:comprehensive`) requires services up; not run here per budget discipline.
- Layer 1/2 focused runs not executed here.
- `security-lab/README.md` update not performed.

### 6. Next Action
- With Gateway/Backend/AI/Origin services running, run `cd security-lab && npm run e2e:smoke` as the first bounded live validation, then inspect `security-lab/results/<runId>/` artifacts and `summary.json` verdict.

---

# FINAL FILE IMPLEMENTATION COMPLETION

Phase: **Final E2E Test Suite Completion — File Completion Only | No Test Execution | No Runtime Validation**
Date: 2026-12-24 (local). Scope: allowed E2E paths only (`security-lab/scripts/e2e/`, `security-lab/config/`, `security-lab/origin/`, `security-lab/package.json`, `security-lab/.gitignore`, `security-lab/README.md`, `security-lab/E2E-REBUILD-STATUS.md`). No production code, schema, dependency, or environment file was modified. All pre-existing working-tree changes were preserved.

## A. Final verdict

**COMPLETE** — file implementation and static verification are complete within the allowed scope. The single authoritative runner, single scenario catalog, profiles, statuses, layers, isolated Clearance processes, storefront fixture, package scripts, README, and this completion record are all in place and statically consistent.

This verdict is **not a runtime pass**. Runtime execution (any E2E profile, Layer 1/2/3, live traffic, browser journeys, services, DB/Redis operations, benchmarks) was explicitly out of scope for this phase and remains pending. Out-of-scope residual documentation/legacy items are listed in section H; no confirmed missing E2E implementation remains within the allowed scope.

## B. Final file inventory

| File | Responsibility | Final state |
| --- | --- | --- |
| `security-lab/scripts/e2e/runner.mjs` | Authoritative orchestrator: CLI, phases `00`–`10`, scenario execution, correlation, report persistence | COMPLETE — created/wired in prior session; inspected-unchanged this phase (4,040 lines, syntax OK) |
| `security-lab/scripts/e2e/profiles.mjs` | `smoke`/`standard`/`comprehensive` definitions, budgets, deterministic selectors | COMPLETE — inspected-unchanged (246 lines) |
| `security-lab/scripts/e2e/matrix.mjs` | Single scenario catalog (baseline, policy variants, rate-limit, IP-ban, origin, identity probes) | COMPLETE — inspected-unchanged (426 lines) |
| `security-lab/scripts/e2e/statuses.mjs` | Scenario/phase/overall status model, expectation matching, verdict rules | COMPLETE — inspected-unchanged (417 lines) |
| `security-lab/scripts/e2e/validation.mjs` | Layer 0 static validation, CLI parser, report schema validator, help text | COMPLETE — inspected-unchanged (635 lines) |
| `security-lab/scripts/e2e/env.mjs` | Config resolution, profile budgets, safety validation, `E2E_PROFILE` | COMPLETE — inspected-unchanged (538 lines) |
| `security-lab/scripts/e2e/helpers.mjs` | HTTP clients, ledger/traffic classes, correlation, policy propagation, scoped cleanup, browser instrumentation | COMPLETE — inspected-unchanged (1,819 lines) |
| `security-lab/scripts/e2e/layers.mjs` | Layer 1 targeted permanent tests, Layer 2 service-integration probes | COMPLETE — inspected-unchanged (494 lines) |
| `security-lab/scripts/e2e/clearance-processes.mjs` | Isolated runner-owned Gateway ON/OFF processes, handshake, probes, stop | COMPLETE — inspected-unchanged (959 lines) |
| `security-lab/scripts/e2e/report.mjs` | Report package, metrics/accounting, verdict markdown | COMPLETE — inspected-unchanged (1,378 lines) |
| `security-lab/origin/server.js` | Fake origin pages/APIs (`/api/support`, `/api/echo-headers` `forwardedHeadersPresent`, runtime config) | COMPLETE — created/modified prior session; inspected-unchanged |
| `security-lab/origin/public/index.html` | Storefront home, search, test IDs | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/catalog.html` | Catalog with filters/sort/search, test IDs | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/product.html` | Product detail, qty, add-to-cart, test IDs | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/login.html` | Simulated login form, test IDs | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/checkout.html` | Simulated cart/checkout, test IDs | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/support.html` | Support/contact form, loading/error/success states | COMPLETE — previously created; inspected-unchanged |
| `security-lab/origin/public/app.js` | Storefront logic, cart, forms, support handler, `data-state`, `data-testid` | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/styles.css` | Storefront styles incl. feedback states | COMPLETE — inspected-unchanged |
| `security-lab/origin/public/falvex-tracker-loader.js` | Tracker loader (single injection, configurable base, non-fatal failure) | COMPLETE — inspected-unchanged |
| `security-lab/origin/package.json` | Origin fixture package metadata | COMPLETE — inspected-unchanged |
| `security-lab/package.json` | E2E scripts (`e2e`, profiles, validate, layers, legacy) | COMPLETE — profile/layer scripts added prior session; inspected-unchanged this phase |
| `security-lab/.gitignore` | Ignore `results/*` except `.gitkeep` | COMPLETE — inspected-unchanged |
| `security-lab/config/docker-compose.nginx-lab.yml` | Lab Nginx container config | COMPLETE — inspected-unchanged |
| `security-lab/config/.gitignore` | Ignore run-state files carrying tokens | COMPLETE — inspected-unchanged |
| `security-lab/config/scenarios.json` | Legacy scenario JSON export (non-authoritative) | OBSOLETE/LEGACY — retained, documented as non-authoritative |
| `security-lab/scripts/bootstrap-final-e2e.mjs` | `BASELINE_POLICY`, `provisionEnvironment` used by runner | COMPLETE — inspected-unchanged |
| `security-lab/scripts/run-final-e2e.mjs` | Delegating wrapper → `runFullE2E` | COMPLETE — inspected-unchanged |
| `security-lab/scripts/rerun-policy-and-identity.mjs` | Delegating wrapper (phase subset) | COMPLETE — inspected-unchanged |
| `security-lab/scripts/verify-challenge-lifecycle.mjs` | Delegating wrapper (phase subset) | COMPLETE — inspected-unchanged |
| `security-lab/scripts/bootstrap-lab.mjs` | Delegating wrapper → bootstrap | COMPLETE — inspected-unchanged |
| `security-lab/scripts/run-scenarios.mjs` | Legacy probe client reading `config/scenarios.json` | OBSOLETE/LEGACY — non-authoritative; outside allowed scope; documented |
| `security-lab/scripts/browser-tracking.mjs` | Standalone legacy tracking check | OBSOLETE/LEGACY — superseded by phase 03; outside allowed scope; documented |
| `security-lab/scripts/reset-test-state.mjs` | Legacy scoped reset utility | LEGACY — never invoked by runner; outside allowed scope; documented |
| `security-lab/scripts/reset-lab-environment.mjs` | Destructive legacy reset utility | OBSOLETE/DESTRUCTIVE — never part of normal runner; outside allowed scope; documented |
| `security-lab/scripts/policy.mjs`, `collect-health.mjs`, `inspect-state.mjs`, `provision-org-model.mjs`, `db-tunnel.mjs` | Legacy support scripts | LEGACY — inspected-unchanged; not imported by runner |
| `security-lab/README.md` | E2E documentation (architecture, profiles, layers, phases, commands, safety, artifacts, verification state) | **UPDATED this phase** — rewritten for current implementation |
| `security-lab/E2E-REBUILD-STATUS.md` | Progress and completion record | **UPDATED this phase** — this section appended |
| `security-lab/.env.example` | Env template | NEEDS UPDATE — outside allowed scope; missing `E2E_PROFILE`, stale `E2E_CLEARANCE_MODES`/`E2E_REQUEST_BUDGET` comments |
| Permanent Layer 1 test files (15 files under `gateway/tests/`, `backend/tests/`, `backend/src/lib/__tests__/`, `ai-service/tests/`) | Targeted component test evidence referenced by `layers.mjs` | COMPLETE — verified present; unchanged |
| `security-lab/scripts/{start-lab,stop-lab,health-check,restore-env}.ps1` | Lab service helper scripts | LEGACY — inspected-unchanged; not invoked by runner |

Newly created files in this final phase: **none**. Files modified in this final phase: `security-lab/README.md`, `security-lab/E2E-REBUILD-STATUS.md` (documentation only). All E2E implementation files listed above were created or completed in the prior session and were inspected unchanged in this phase.

## C. Requirement-to-file coverage matrix

| Requirement | Implementing file(s) | Coverage state | Remaining gap |
| --- | --- | --- | --- |
| One authoritative runner; one scenario catalog; no duplicate workflow | `runner.mjs`, `matrix.mjs`, delegating legacy wrappers | Implemented (file-level) | None in scope |
| Profiles `smoke` 30–40, `standard` 100–140 (default), `comprehensive` 180–240; selection/budgets not labels | `profiles.mjs`, `env.mjs`, `package.json`, `runner.mjs` | Implemented; expected 37/114/200 within budgets 40/140/240 | Runtime pending |
| Predictable statuses `PASS/FAIL/BLOCKED/SKIPPED/INVALID/NOT_RUN`; overall `PASS/PARTIAL/FAIL/BLOCKED` | `statuses.mjs`, `runner.mjs`, `report.mjs` | Implemented; planned-not-dispatched → `NOT_RUN`; skipped critical phase blocks `PASS` | Runtime pending |
| Request generation/accounting: `runId/phaseId/scenarioId/requestId`, planned-before-sent, 7 traffic classes, budget only controlled, browser assets not benchmark, health/internal separated, tracking classified | `helpers.mjs` (`createLedger`, `TRAFFIC_CLASSES`, `classifyAuxTrafficClass`), `runner.mjs` (`registerPlanned`, `matchPhase`), `report.mjs` (`computeRequestAccounting`) | Implemented | Runtime pending |
| Correlation/evidence matching; unmatched visible; missing evidence not success; duplicates not inflating | `helpers.mjs` (`matchBenchmarkRecords`, `finalizeUnmatchedEntries`), `runner.mjs` (`recordUnmatchedBenchmarkRecords`), `report.mjs` | Implemented | Runtime pending |
| Core Gateway behavior (legitimate allow, inert malicious tiers, policy variants) | `matrix.mjs` (`buildBaselineScenarios`, `buildPolicyScenarios`), `runner.mjs` phases 04/08, `report.mjs` | Implemented | Runtime pending |
| Backend integration: org/server registration, reuse, ownership/auth, policy get/patch/restore, association | `bootstrap-final-e2e.mjs`, `helpers.mjs` (`createBackendClient`, `patchPolicyAndConfirm`), `runner.mjs` phases 02/07/10 | Implemented | Runtime pending |
| AI integration: contracts, readiness, missing model/neutral fallback, invalid responses, timeout/failure, invocation vs decision, behavior score | `runner.mjs` phase 05, `helpers.mjs` (`createAiClient`), `layers.mjs` (Layer 1 Gateway/Backend/AI tests + Layer 2 AI probes), `report.mjs` (`ai-accounting.json`) | Implemented via E2E + permanent tests + Layer 2 probes | Runtime pending |
| Behavior & tracking: script delivery, browser journey, DID/SID, ingestion, exclusions/scoping, duplicate ingestion, persistence (`HTTP 204` ≠ persisted), eligible/ineligible samples, shadow/active, readiness/publication, shadow invariance, no escalation weakening | `runner.mjs` phases 03/05, `origin/` fixture, `layers.mjs` (shadow-invariance, behavior-detector/features/model-store, policies-budget tests), `helpers.mjs` (`createDbClient`, `collectDbEvidence`) | Implemented | Runtime pending |
| Identity/reputation: DID/SID stability, fingerprint fallback ambiguity, TLS-only/missing identity, reputation lookup/updates, identity-based enforcement, IP supporting only, scoped identity ban, device vs IP separation | `runner.mjs` phase 07, `matrix.mjs` (`buildIdentityProbeDefinitions`, `buildIdentityBanScenarios`), `helpers.mjs` (`cleanupScopedRedisKeys`), `layers.mjs` (identity/reputation permanent tests) | Implemented | Runtime pending |
| Challenges & advanced fingerprinting: issuance, lifecycle, completion, invalid/expired, advanced path, forwarded headers, outcome verification, accounting | `runner.mjs` phase 08, `matrix.mjs`, `report.mjs` (`challenge-results.json`, enforcement split) | Implemented | Runtime pending |
| Rate limiting & IP bans: activation, enforcement, IP ban, scoped state, expiration/restoration, isolation; separate from confusion matrix | `runner.mjs` `phase08Destructive`, `matrix.mjs` (`buildRateLimitScenarios`, `buildIpBanScenarios`), `helpers.mjs` (`rawGatewayRequest`, `cleanupScopedRedisKeys`), `report.mjs` (`computeEnforcementResults`) | Implemented with synthetic RFC 5737 IPs and `eligibleForAccuracy:false` | Runtime pending |
| Clearance ON/OFF: isolated processes, env isolation, effective config handshake, start/stop boundaries, report attribution | `clearance-processes.mjs`, `runner.mjs` phase 06, `layers.mjs` (clearance-kill-switch test), `report.mjs` (`clearance-results.json`) | Implemented; no shared Gateway restart | Runtime pending |
| Origin/Nginx: client→Nginx→Gateway→Origin, headers, responses, failure, static asset vs benchmark separation, attribution | `runner.mjs` phase 09, `matrix.mjs` (`buildOriginValidationScenarios`), `origin/server.js` + public assets, `layers.mjs` Layer 2 origin probe | Implemented; origin scenarios excluded from detection accuracy | Runtime pending |
| Metrics: TP/FP/TN/FN, accuracy, legitimate pass rate, detection rate, FPR, totals, enforcement, AI invocation, latency percentiles, zero-denominator `N/A` | `report.mjs` (`metricsFromCounts`, `computeSecurityAccuracy`, `computeEnforcementResults`, `buildLatencyMetrics`), `matrix.mjs` flags | Implemented | Runtime pending |
| State isolation & cleanup: dedicated org/server, no global DB reset/Redis flush, unique IDs, restore captured original policy, cleanup only own state, stop only own processes, preserve user services, destructive legacy reset never used | `runner.mjs` phases 02/10/finally, `helpers.mjs` (`cleanupExactRunKeys`, `cleanupScopedRedisKeys`, `removeRunModelDir`), `env.mjs` | Implemented; `reset-lab-environment.mjs` never imported/invoked | Runtime pending |
| Reports/artifacts: `summary.json`, `phases.json`, `metrics.json`, `metrics.csv`, `request-ledger.jsonl`, `issues.md`, `environment-summary.json`, `organization-server.json`, phase reports/logs, `report.md`; overall verdict; no empty placeholders | `report.mjs` (`buildReportArtifacts`, `writeReportPackage`), `validation.mjs` (`validateReportDirectory`), `runner.mjs` | Implemented; missing-phase artifacts carry explicit `NOT_RUN`/unavailable reasons | Runtime pending |
| Fake storefront completeness: home, catalog, product, search, categories/filters, sorting, cart, simulated checkout, login/forms, support/contact, navigation, tracking, stable selectors, loading/success/error states; no real payments/external deps | `origin/server.js`, `origin/public/{index,catalog,product,login,checkout,support}.html`, `app.js`, `styles.css`, `falvex-tracker-loader.js` | Implemented | Runtime pending |
| Static validation Layer 0: args, syntax, imports, profiles, config safety, catalog invariants, statuses, traffic classes, report self-test | `validation.mjs`, `runner.mjs` CLI | Implemented (not executed this phase) | Runtime pending |
| Layered execution Layer 1/2/3 + `--layer` CLI | `layers.mjs`, `validation.mjs`, `runner.mjs`, `package.json` | Implemented; 15 permanent test files verified present | Runtime pending |
| Documentation: README E2E sections; status completion record | `security-lab/README.md`, `security-lab/E2E-REBUILD-STATUS.md` | Updated this phase | `.env.example` stale comments outside scope (section H) |
| Legacy isolation: no legacy script accidentally authoritative | `package.json`, README legacy section, status doc | Documented; legacy scripts outside allowed scope not rewritten | Legacy `run-scenarios.mjs`/`browser-tracking.mjs` remain standalone (documented) |

## D. Changes made in this phase

| File | Change | Responsibility | Necessity |
| --- | --- | --- | --- |
| `security-lab/README.md` | Full E2E documentation rewrite (architecture, profiles/budgets, layers, phases, commands/CLI args, config table, safety/isolation, artifacts/verdicts/statuses/metrics distinction, storefront fixture, legacy scripts, current verification state) | User-facing E2E documentation | Required by handoff section 8; prior README documented obsolete statuses, 800 default budget, single-process phase 06, and missing artifacts |
| `security-lab/E2E-REBUILD-STATUS.md` | Appended this `FINAL FILE IMPLEMENTATION COMPLETION` section (A–H) | Completion record and runtime handoff | Required by handoff section 12 |

No E2E source, config, origin fixture, package, or gitignore file was modified in this phase. No files were created. No production files were touched. Earlier session changes (runner integration, modules, origin support page/API, package scripts, `.gitignore`) were preserved unchanged.

## E. Static verification results

- **Syntax parsing (`node --check`) — PASS (17/17 files):**
  - `security-lab/scripts/e2e/{clearance-processes,env,helpers,layers,matrix,profiles,report,runner,statuses,validation}.mjs`
  - `security-lab/scripts/{bootstrap-final-e2e,run-final-e2e,rerun-policy-and-identity,verify-challenge-lifecycle}.mjs`
  - `security-lab/origin/server.js`, `security-lab/origin/public/app.js`, `security-lab/origin/public/falvex-tracker-loader.js`
- **JSON parsing — PASS (3/3):** `security-lab/package.json`, `security-lab/config/scenarios.json`, root `package.json`.
- **Static import/export resolution — PASS:** all relative imports across E2E modules and wrappers resolve to existing files; every named import is exported by its target module (`STATIC_IMPORTS_OK`). No module execution was performed for this check.
- **Package script entrypoints — PASS:** all 11 scripts (`e2e`, `e2e:smoke`, `e2e:standard`, `e2e:comprehensive`, `e2e:validate`, `e2e:layer1`, `e2e:layer2`, `inspect`, `provision`, `browser-tracking`, `scenarios`) reference existing files (`PACKAGE_SCRIPTS_OK`).
- **Scoped whitespace check — PASS:** `git diff --check` on allowed E2E scope clean. Repo-wide `git diff --check` reports pre-existing trailing whitespace in production `ai-service/app/models/anomaly_detector.py` (outside allowed scope; not modified).
- **Type-checking:** none configured for `security-lab` (plain `.mjs`, no `tsconfig`/typecheck script); no type-check executed.
- **Layer 0 self-test:** not executed in this phase (execution of `runner.mjs --validate-config` is forbidden by the phase restriction). Prior-session Layer 0 result is historical only.
- **Structural issues found and fixed this phase:** none requiring code changes. Non-blocking observations left unchanged: `runner.mjs` imports `redisCli` without using it (harmless); `matrix.mjs` exports `loadScenariosConfig` used only by legacy tooling; `.env.example` is stale (outside scope).
- **Forbidden operations check:** no `runner.mjs` invocation (any mode), no `--validate-config`, no tests (unit/integration/E2E/browser), no Playwright, no network/API/Gateway/Backend/AI/DB/Redis/Nginx/Origin connectivity, no benchmarks, no service start/stop/restart/kill, no env-file changes, no `git reset`/`git clean`/destructive checkout.

## F. Execution statement

**NO TESTS WERE EXECUTED DURING THIS PHASE.**

Specifically: no E2E profile (`smoke`, `standard`, `comprehensive`), no unit tests, no integration tests, no browser tests, no service connectivity, no database or Redis operations, no live network traffic, and no benchmarks were executed. Only static syntax parsing (`node --check`), JSON parsing, static import/export resolution, package-script entrypoint checks, and scoped whitespace checks were performed.

## G. Runtime phase handoff (documentation only — not executed)

Recommended runtime verification order once local services (Nginx container, Redis container, Backend, Gateway, AI service, Origin fixture) are confirmed running and `security-lab/.env` is configured:

1. `cd security-lab && npm run e2e:validate` — optional pre-flight Layer 0 static validation (zero product traffic; exit 0 expected).
2. `npm run e2e:smoke` — bounded smoke profile (expected ~37 controlled requests, budget 40). Inspect `security-lab/results/<runId>/summary.json`, `phases.json`, `issues.md`, `request-accounting.json`, `security-accuracy.json`, `enforcement-results.json`, and `policy-restoration.json`.
3. If smoke is `PASS` (or all failures are understood and classified), run `npm run e2e:standard` (default profile; expected ~114 controlled requests, budget 140).
4. If standard is `PASS`, run `npm run e2e:comprehensive` (expected ~200 controlled requests, budget 240).
5. Optional component/integration layers with services running: `npm run e2e:layer1` (targeted permanent tests), `npm run e2e:layer2` (service-integration probes); reports land in `security-lab/results/layer{1,2}-<runId>/`.
6. Record actual verdicts from the generated artifacts. Do not treat static inspection or earlier sessions as a runtime pass, and do not edit artifacts to claim success.

## H. Final outstanding gaps

- **Runtime validation pending (by design):** no E2E profile, Layer 1/2/3, live traffic, browser journey, service, DB/Redis operation, or benchmark has been run against this implementation. Runtime behavior of the runner and modules is not yet proven by execution.
- **`security-lab/.env.example` stale (outside allowed scope):** it does not document `E2E_PROFILE` and still contains outdated comments (`E2E_CLEARANCE_MODES` "requires a Gateway restart to switch"; `E2E_REQUEST_BUDGET=800` default). Current behavior is documented in `security-lab/README.md`. Recommend updating `.env.example` in a follow-up if scope permits.
- **Legacy scripts outside allowed scope:** `scripts/run-scenarios.mjs` (`npm run scenarios`), `scripts/browser-tracking.mjs`, and `config/scenarios.json` remain as legacy non-authoritative tooling; they are documented as such in README/status and are not used by the authoritative runner. Converting them to thin delegating wrappers would require editing `security-lab/scripts/` outside the allowed `scripts/e2e/` scope.
- **Minor non-blocking observation:** `runner.mjs` has an unused `redisCli` import; left unchanged to avoid non-essential edits in this final file-only phase.
- **No confirmed missing E2E implementation within allowed scope.**
