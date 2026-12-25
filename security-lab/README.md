# FALVEX — Isolated Local Security Lab

Local end-to-end validation lab for the request path
**Nginx (TLS) → Gateway → Backend / AI Service → Fake Origin**, plus a
synthetic local storefront used to exercise browser tracking and real user
interactions.

Everything here is test-only infrastructure. Nothing in `security-lab/` is part
of a deployed service, and the lab only targets loopback endpoints and local
`.test` hostnames.

## E2E suite — purpose and architecture

The single authoritative full-system E2E entrypoint is
`security-lab/scripts/e2e/runner.mjs` (`npm run e2e`). It drives the real local
stack (Nginx → Gateway → Backend / AI Service → fake Origin) and the synthetic
storefront, and it is the only workflow allowed to produce E2E verdicts. There
is no second runner and no second scenario catalog.

| Module | Responsibility |
| --- | --- |
| `scripts/e2e/runner.mjs` | Authoritative orchestrator: CLI, phases `00`–`10`, scenario execution, evidence matching, report persistence |
| `scripts/e2e/profiles.mjs` | Bounded `smoke` / `standard` / `comprehensive` profiles and deterministic scenario selection |
| `scripts/e2e/matrix.mjs` | Single authoritative scenario catalog (legitimate, inert malicious tiers, policy variants, rate-limit, IP-ban, identity probes, origin probes) |
| `scripts/e2e/statuses.mjs` | Explicit scenario/phase/overall status model, expectation matching, verdict computation |
| `scripts/e2e/env.mjs` | Environment/config resolution, profile budgets, safety validation |
| `scripts/e2e/helpers.mjs` | HTTP clients, request ledger and traffic classes, benchmark correlation, policy propagation confirmation, scoped Redis/DB cleanup, browser instrumentation |
| `scripts/e2e/clearance-processes.mjs` | Isolated runner-owned Gateway processes for Clearance ON/OFF verification |
| `scripts/e2e/layers.mjs` | Layer 1 targeted permanent component tests and Layer 2 service-integration probes |
| `scripts/e2e/validation.mjs` | Layer 0 static validation (CLI parsing, syntax, imports, catalog/profile/status invariants, report schema self-check) |
| `scripts/e2e/report.mjs` | Report package generation (`summary.json`, `metrics.json`, `request-ledger.jsonl`, `report.md`, …) and metrics/accounting |
| `origin/` | Fake storefront fixture (pages, APIs, tracking loader, runtime config endpoint) |

## Execution profiles

`npm run e2e` runs the **standard** profile by default. Profiles select coverage
depth and request budgets from the single catalog in `matrix.mjs`; they never
change scenario assertions or define competing scenario definitions.

| Profile | Controlled-request range | Budget | Expected controlled requests | Selection |
| --- | --- | --- | --- | --- |
| `smoke` | 30–40 | 40 | 37 | 6 baseline + 6 behavior shadow + 7 clearance + 5 identity + 5 policy/challenge (strict only) + 4 rate limit + 0 IP ban + 4 origin |
| `standard` (default) | 100–140 | 140 | 114 | 22 baseline + 22 behavior shadow + 7 clearance + 18 identity + 13 policy/challenge (strict + permissive) + 10 rate limit + 14 IP ban + 8 origin |
| `comprehensive` | 180–240 | 240 | 200 | 47 baseline + 47 behavior shadow + 7 clearance + 22 identity + 25 policy/challenge + 16 rate limit + 28 IP ban + 8 origin |

Selection is deterministic and derived from the profile, not from labels:

- Baseline and behavior-shadow batches take fixed per-level counts from
  `LEGIT_SCENARIOS` / malicious tiers (smoke 4/2/0/0, standard 12/6/4/0,
  comprehensive 17/10/10/10); the behavior batch uses the same subset so
  shadow invariance compares identical scenarios 1:1.
- Policy variants: smoke runs `strict` only; standard and comprehensive run
  `strict` and `permissive` with profile-specific legitimate/malicious levels.
- Identity subphases: smoke uses 1 browser context × 2 requests, 3 raw probes,
  no temporary identity ban, no cross-org isolation check; standard uses
  2 × 2, 8 raw probes, 4 ban probes, 2 cross-org probes; comprehensive uses
  2 × 3, 10 raw probes, 4 ban probes, 2 cross-org probes.
- Rate limit / IP ban: smoke 4/0, standard 10/14, comprehensive 16/28 probes
  with hard limits 2/0, 6/10, 10/14 respectively.
- Origin scenarios: smoke 3, standard 7, comprehensive 7, plus the blocked
  probe in all profiles.

## Execution layers

| Layer | Command | Scope |
| --- | --- | --- |
| Layer 0 — static validation | `npm run e2e:validate`, `node scripts/e2e/runner.mjs --validate-config`, `--layer 0` | Zero product traffic. Checks CLI parsing, syntax of 13 modules, imports of 8 modules, profile definitions, config profiles/safety, catalog invariants, status state machine, ledger traffic classes, report schema/metrics self-test. |
| Layer 1 — component tests | `npm run e2e:layer1`, `--layer 1` | Targeted permanent tests only: Gateway vitest (6 files), Backend `node:test` (4 files), AI pytest (5 files). Missing test files yield `BLOCKED`; each suite has a 300 s timeout and only its own process tree is terminated. Report: `results/layer1-<runId>/layer1-component-tests.json`. |
| Layer 2 — integration probes | `npm run e2e:layer2`, `--layer 2` | Real local-service probes: Backend↔PostgreSQL, AI↔Redis/auth, Gateway↔Backend policy resolve, Gateway↔AI analyze pipeline, tracking→Backend persistence, Gateway→Origin forwarding. Requires local services running. Report: `results/layer2-<runId>/layer2-integration.json`. |
| Layer 3 — full E2E | `npm run e2e`, `--layer e2e` | Real traffic through Nginx → Gateway → Backend/AI → Origin, plus isolated Clearance Gateway processes and the synthetic storefront. Phases `00`–`10`. |
| Combined | `--layer all` | Layer 0 + Layer 1 + Layer 2 (Layer 1/2 reports written under `results/layer{1,2}-<runId>/`). |

## Commands

```bash
cd security-lab
npm run e2e                     # standard profile (default)
npm run e2e:smoke               # bounded smoke profile
npm run e2e:standard            # explicit standard profile
npm run e2e:comprehensive       # comprehensive profile
npm run e2e:validate            # Layer 0 static validation only (no product traffic)
npm run e2e:layer1              # Layer 1 targeted permanent component tests
npm run e2e:layer2              # Layer 2 service-integration probes (services must be running)
node scripts/e2e/runner.mjs --help
node scripts/e2e/runner.mjs --profile smoke --layer e2e
```

CLI arguments (unknown arguments or invalid values fail fast):

- `--profile <smoke|standard|comprehensive>` or `--profile=<name>` — selects
  the execution profile (overrides `E2E_PROFILE`; default `standard`).
- `--validate-config` — Layer 0 static validation only, zero product traffic.
- `--layer <0|1|2|all|e2e>` or `--layer=<value>` — selects the execution layer.
- `--help` / `-h` — prints usage and exits.

## Configuration

Configuration is environment-driven. Copy the template and edit as needed:

```bash
cp security-lab/.env.example security-lab/.env
```

Resolution order: `security-lab/.env` < process environment. Service secrets
(Gateway internal key, AI admin key, DB/Redis URLs, JWT secret) are read from
`backend/.env`, `gateway/.env` and `ai-service/.env` unless explicitly
overridden. Secrets are never printed or written to results.

Key variables (see `.env.example` for most comments; `E2E_PROFILE` is set via
environment or `--profile`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `E2E_PROFILE` | `standard` | `smoke | standard | comprehensive`; same as `--profile` |
| `E2E_RUN_ID` | auto `YYYYMMDDHHMMSS-<hex>` | Results directory name; allowed `A-Z a-z 0-9 . _ -` |
| `E2E_TENANT_MODE` | `create` | `create` provisions a fresh org + server; `reuse` requires explicit IDs |
| `E2E_ORG_ID` / `E2E_SERVER_ID` | — | Required / optional in `reuse` mode; never guessed or hardcoded |
| `E2E_SERVER_DOMAIN` | `falvex-lab.test` | Public lab hostname (`.test/.localhost/.invalid` or `localhost`) |
| `E2E_AI_PROFILE` | `medium` | `small | medium | large`; `small` has no `behavior.joblib` |
| `E2E_CLEARANCE_MODES` | `both` (profile modes) | `enabled | disabled | both`; each mode runs on its own isolated runner-owned Gateway process (no Gateway restart required) |
| `E2E_BEHAVIOR_MODE` | `shadow` | `disabled | shadow | active | both` (`active` only when model is ready) |
| `E2E_ORG_ISOLATION_CHECK` | profile value (`false` smoke, `true` standard/comprehensive) | Enables the cross-org isolation subphase in phase 07 |
| `E2E_DB_EVIDENCE` | `true` | Collect DB evidence (ingest batches, counts) when DB access is configured |
| `E2E_BACKEND_URL` / `E2E_GATEWAY_URL` / `E2E_AI_URL` / `E2E_NGINX_URL` / `E2E_ORIGIN_URL` | loopback defaults | Must resolve to `127.0.0.1`/`localhost`/`::1`; external targets are rejected |
| `E2E_ORIGIN_IP` / `E2E_ORIGIN_PORT` | `127.0.0.1` / `5055` | Origin fixture bind address |
| `E2E_PUBLIC_BASE_URL` | `<nginx scheme>://<domain>` | Host must equal `E2E_SERVER_DOMAIN` |
| `E2E_POLICY_PROPAGATION_TIMEOUT_MS` | `30000` | Bound for policy propagation confirmation |
| `E2E_GATEWAY_POLICY_CACHE_TTL_MS` | `GATEWAY_POLICY_CACHE_TTL_MS` or `10000` | Gateway policy cache wait used after backend confirmation |
| `E2E_HTTP_TIMEOUT_MS` | `15000` | Per-request HTTP timeout |
| `E2E_BEHAVIOR_TRAINING_TIMEOUT_MS` | `15000` | Bound for behavior model training in phase 05 |
| `E2E_AI_PROVISION_TIMEOUT_MS` | `180000` | Bound for AI model provisioning in phase 02 |
| `E2E_REQUEST_BUDGET` | profile budget (`40` / `140` / `240`) | Maximum controlled requests; cannot exceed the profile's `maxControlledRequests`; only `controlled` traffic spends budget |
| `E2E_PHASES` | all | Optional comma-separated phase subset, e.g. `01,02,08`; excluded phases are reported `NOT_RUN` |
| `E2E_REDIS_CONTAINER` | `falvex-redis` | Redis container used for read-only key snapshots and scoped cleanup |
| `E2E_CLEANUP_TEST_STATE` | `false` | Delete only exact run-created temporary Redis keys |
| `E2E_CLEANUP_CREATED_TENANT` | `false` | Remove only the run-created tenant's generated model directory |
| `E2E_RETAIN_RESULTS` / `E2E_RETAIN_STATE` | `true` | Keep the run package / private run state file |

Invalid configuration fails fast in phase `00` with explicit errors. The actual
resolved configuration (without secrets) is stored in `run-manifest.json`.

## Phases

| Phase | What is verified |
| --- | --- |
| `00` | Configuration validation and empty results directory (`RESULTS_DIR_ALREADY_EXISTS` if non-empty) |
| `01` | Service/topology health: Backend `/health`, Gateway `/health` + `/ready` + internal status + benchmark mode, AI `/health` + `/ready`, Origin `/health`, Nginx `/health`, optional DB `SELECT 1`, critical topology (`TOPOLOGY_UNHEALTHY` → `BLOCKED`), Redis snapshot if cleanup is enabled |
| `02` | Dynamic organization/server provisioning (or explicit reuse), dynamic trackingId, server belongs to org, AI model provisioning; captures the pre-mutation original policy (`GET /policies/me`) for later restoration; optional second isolated organization for the org-isolation check |
| `03` | Local storefront + browser tracking journey: loader, script delivery for the current trackingId, DID/SID cookies, telemetry generation, Gateway submit, backend `BehaviorIngestBatch` persistence verified by count delta (`backendPersistedVerified`); journeys cover catalog navigation/filter/search, product, cart, login, checkout and support form with loading/error/success states |
| `04` | Clean baseline traffic with behavior tracking disabled: profile-selected legitimate + inert malicious scenarios, unique request IDs, Gateway benchmark correlation |
| `05` | Behavior tracking/AI: model readiness, shadow rollout, bounded training, shadow invariance (behavior must not change ALLOW/BLOCK/CHALLENGE outcomes for identical scenarios), never claims detection when the model is unavailable; `NOT_RUN` when `E2E_BEHAVIOR_MODE=disabled` |
| `06` | Clearance ON/OFF on two independent runner-owned Gateway processes (`enabled` and `disabled`), each started on a free loopback port with explicit `CLEARANCE_ENABLED` and verified effective config handshake; enabled path checks issuance, valid token cookie + `x-falvex-clearance` header fast path, tampered token; disabled path checks no cookie issuance, no bypass from a token issued by the enabled process, no `clearedFastPath` increment; cross-process token replay probes; profile-excluded modes are `SKIPPED` |
| `07` | Identity-based reputation: DID/SID stability across browser contexts, fingerprint only as unambiguous fallback, TLS-only/missing-identity handling, no IP-as-device attribution, temporary identity ban (profile-gated), org isolation (profile-gated) with captured/restored isolation policy and scoped Redis cleanup in `finally` |
| `08` | Policy strict/permissive matrix (profile-gated), JS challenge lifecycle (profile-gated), advanced fingerprint/automation challenge, then (after phase `09`) the destructive subphases: rate limiting on synthetic client IP `192.0.2.10` and IP-level protection on `198.51.100.20` with a fresh-identity shared-IP probe and scoped Redis cleanup; excluded variants/subphases are `SKIPPED` |
| `09` | Nginx/Origin forwarding integrity: public host routing, original context, forwarded headers (`forwardedHeadersPresent`), status codes, correlation, observational blocked probe |
| `10` | Restore captured original policy and verify field-by-field via resolve, events/metrics accounting, DB evidence, scoped cleanup, report package generation and schema validation |

Destructive shared-IP scenarios (rate limiting, IP ban) run **after** all
clean-IP phases so they cannot contaminate earlier results. They use direct
loopback requests to the Gateway with reserved documentation-range synthetic
client IPs and clean only the Redis keys created for those synthetic IPs and
probe identities.

## Policy propagation (why there is no fixed sleep)

The Gateway caches policies per host for `GATEWAY_POLICY_CACHE_TTL_MS`
(default 10 s) and exposes no cache-invalidation endpoint. Before traffic is
sent for a policy change, the runner:

1. Reads the currently resolved policy through the Backend resolve endpoint.
2. Applies the patch through `PATCH /policies/me` when needed.
3. Polls the resolve endpoint (bounded by `E2E_POLICY_PROPAGATION_TIMEOUT_MS`)
   until the expected values and a new `policyVersion` are observed.
4. Waits out the remaining Gateway cache TTL plus a small margin, bounded by
   the same timeout.
5. Records version/hash and timing evidence. If confirmation fails, the phase
   is marked `BLOCKED` (`POLICY_NOT_CONFIRMED`) and no phase traffic is sent.

## Safety and isolation boundaries

- **No global reset:** no `FLUSHALL` / `FLUSHDB`, no DB-wide reset, no
  migrations, no unrestricted org/reputation/ban cleanup. The runner never
  imports or invokes `reset-lab-environment.mjs` (destructive legacy utility)
  or `reset-test-state.mjs`.
- **Dedicated test tenant:** `create` mode provisions a fresh organization and
  server per run; `reuse` mode requires explicit IDs and never deletes the
  pre-existing organization/server. Standard and comprehensive profiles also
  provision a second isolated organization for cross-org probes (smoke skips
  this subphase and reports it `SKIPPED`).
- **Policy capture and restoration:** phase `02` captures the original policy
  before any mutation (`GET /policies/me`); phase `10` restores it through
  `PATCH /policies/me` + resolve confirmation and compares editable fields. A
  top-level `finally` fallback restores the captured policy if phase `10` did
  not complete. The isolation organization's policy is captured and restored
  in its own `finally` block.
- **Process ownership:** Clearance ON/OFF Gateways are spawned by the runner
  with free loopback ports and explicit environment (`CLEARANCE_ENABLED`,
  `GATEWAY_BENCHMARK_MODE`, `HOST=127.0.0.1`), never by modifying `.env`.
  The runner stops only the exact child PID it spawned (SIGTERM then tree kill
  on Windows) and verifies the port is closed. It never restarts, stops or
  kills Nginx, Redis, the shared Gateway/Backend/AI/Origin services, or any
  user process, and never kills by port lookup.
- **Scoped cleanup:** when `E2E_CLEANUP_TEST_STATE=true`, cleanup deletes only
  exact run-created temporary Redis keys/prefixes containing the run's org id;
  it preserves `falvex:ban:index:<orgId>` and removes deleted ban keys from the
  index. Synthetic-IP rate-limit/IP-ban keys and probe-identity keys are
  cleaned in `finally`. Generated per-org model directories under
  `ai-service/models_store/org_<id>` are removed only for tenants created by
  the current run when `E2E_CLEANUP_CREATED_TENANT=true`; `_base_models/` is
  never touched. Historical result directories are never deleted.
- **No service restarts:** Nginx and Redis are never restarted by the runner;
  Clearance mode switching uses isolated Gateway processes instead of
  restarting the shared Gateway.
- **Secrets:** never printed, never written into result artifacts; ledger and
  benchmark records are sanitized before disk persistence.

## Results and artifacts

Every full E2E run writes to `security-lab/results/<RUN_ID>/`:

- Core report: `summary.json`, `phases.json`, `metrics.json`, `metrics.csv`,
  `request-ledger.jsonl`, `issues.md`, `scenarios.json`, `run-manifest.json`,
  `report.md`, `full-e2e-report.md`
- Environment and topology: `environment-summary.json`, `service-health.json`,
  `organization-server.json`
- Phase evidence: `tracking-verification.json`, `behavior-results.json`,
  `clearance-results.json`, `identity-reputation-results.json`,
  `policy-results.json`, `challenge-results.json`, `origin-validation.json`,
  `policy-restoration.json`
- Accounting and metrics: `request-ledger.json`, `request-accounting.json`,
  `latency-metrics.json`, `security-accuracy.json`, `enforcement-results.json`,
  `ai-accounting.json`, `events-metrics.json`, `errors-and-limitations.json`

Verdict and status model:

- **Overall verdict:** `PASS | PARTIAL | FAIL | BLOCKED`. A skipped critical
  phase, a planned-but-not-dispatched scenario, a missing critical layer, or a
  non-PASS planned phase prevents `PASS`. `PARTIAL` is never reported as `PASS`.
- **Phase status:** `PASS | PARTIAL | FAIL | BLOCKED | SKIPPED | NOT_RUN`.
- **Scenario status:** `PASS | FAIL | BLOCKED | SKIPPED | INVALID | NOT_RUN`,
  with failure classifications such as `product_defect`, `harness_defect`,
  `incorrect_expectation`, `configuration`, `infrastructure`, `stale_state`,
  `missing_evidence`, `invalid_measurement`.

Metrics separation:

- Detection confusion matrix (TP/FP/TN/FN, accuracy, legitimate pass rate,
  detection rate, false-positive rate) is computed only from valid, matched,
  accuracy-eligible controlled detection scenarios; unmatched or invalid
  evidence is excluded and never counted as success.
- Rate limiting, IP ban and identity ban enforcement results are reported
  separately in `enforcement-results.json` and are not part of the detection
  confusion matrix.
- AI accounting (`ai-accounting.json`) separates expected invocation, actual
  invocation, success, failure, timeout, shed/skipped and final Gateway
  decision; invocation is never equated with detection.
- Latency percentiles cover only valid matched controlled benchmark requests
  (assets, browser auxiliary traffic, health checks and warm-up are excluded).
- Zero denominators serialize as `null` in JSON and `N/A` in CSV/Markdown,
  never as fake zero.
- Request accounting classifies traffic into seven disjoint classes
  (`controlled`, `browser_nav`, `asset`, `tracking`, `health`,
  `service_internal`, `unmatched`); only `controlled` spends the profile
  budget; unmatched Gateway benchmark records are visible and classified, and
  duplicates do not inflate totals.

## Storefront fixture (`origin/`)

`origin/server.js` serves the synthetic storefront and API used by the lab:

- Pages: `/` (home), `/catalog.html`, `/product.html?id=...`, `/login.html`,
  `/checkout.html`, `/support.html` — fully local, no external scripts/CDNs,
  no real accounts, payments or customer data.
- APIs: `/api/products`, `/api/search`, `/api/login`, `/api/checkout`,
  `/api/support`, `/api/echo-headers`, `/health`. `/api/echo-headers` returns
  nested `forwardedHeadersPresent: { xFalvexProtected, xFalvexRequestId,
  xForwardedFor }` (plus flat keys). `/api/support` validates JSON, name,
  email and message (`INVALID_JSON`, `NAME_REQUIRED`, `INVALID_EMAIL`,
  `MESSAGE_REQUIRED` → 400) and returns a simulated ticket
  (`LAB-SUPPORT-0001`). `/api/login` and `/api/checkout` are simulated and
  return no real session or payment.
- Storefront behavior: catalog category filter and sort, catalog search,
  product detail with quantity and add-to-cart (localStorage cart), cart
  summary, login form, checkout button, support form; status elements expose
  `data-state="loading|success|error"`; primary controls carry stable
  `data-testid` attributes and IDs used by the runner journeys.
- Lab-only control endpoint: `POST /__lab/runtime-config` with header
  `X-Lab-Control: falvex-e2e` sets the active trackingId at runtime so no
  historical tracking id is ever baked into the pages.
- `public/falvex-tracker-loader.js` reads `<meta name="falvex-tracking-id">`, injects at
  most one tracker script, supports an optional configured public endpoint via
  `<meta name="falvex-tracker-base">` / `window.FALVEX_TRACKER_BASE`, never assumes
  same-domain or localhost, and reports script-load failures non-fatally.

Run it locally with:

```bash
node security-lab/origin/server.js
```

## Legacy scripts (non-authoritative)

- `scripts/run-final-e2e.mjs`, `scripts/rerun-policy-and-identity.mjs`,
  `scripts/verify-challenge-lifecycle.mjs` and `scripts/bootstrap-lab.mjs`
  delegate to the shared runner (`runFullE2E`) and never maintain a second
  workflow.
- `scripts/run-scenarios.mjs` (`npm run scenarios`) and
  `config/scenarios.json` are a legacy probe client and legacy JSON export.
  They are not used by the authoritative runner; `matrix.mjs` is the single
  scenario catalog. Do not treat their output as E2E evidence.
- `scripts/browser-tracking.mjs` (`npm run browser-tracking`) is a standalone
  legacy tracking check superseded by phase `03`.
- `scripts/reset-test-state.mjs` is a legacy scoped reset utility and is not
  called by the runner.
- `scripts/reset-lab-environment.mjs` is a destructive legacy utility. It is
  never part of the normal runner and must not be invoked.

## Current verification state

This repository state has been verified by **file implementation and static
inspection only**:

- `node --check` syntax parsing on all E2E modules and origin JavaScript files.
- JSON parsing of `package.json` and `config/scenarios.json`.
- Static import/export resolution across E2E modules and package-script
  entrypoint checks.
- Scoped whitespace check (`git diff --check` on E2E scope).

**Runtime execution is pending.** No E2E profile (`smoke`, `standard`,
`comprehensive`), no Layer 1/2/3 run, no live traffic, no benchmarks, no
browser journey, and no service, database or Redis operation was executed for
this verification state. Do not claim that any E2E profile passed until an
actual run produces its result artifacts and `summary.json` verdict.
