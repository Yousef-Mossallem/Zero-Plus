# Zero Plus — Behavioral Intelligence Knowledge

> **Purpose of this file.** This document is the knowledge-base reference for Zero
> Plus **Behavioral Intelligence**: the optional browser-side tracker, the
> Gateway behavior pipeline, the Behavior Analytics dashboard, and the
> relationship between behavior data and security decisions. It is written for
> the AI assistant (Gemini) so it can explain the feature accurately and never
> infer data collection or enforcement effects from feature names.
>
> **This file describes the product, not any organization's runtime data.** It
> contains no customer names, no traffic statistics, and no accuracy
> percentages. Any statement about a specific organization's behavior data must
> come from that organization's own Behavior Analytics responses.
>
> **Accuracy rule.** Every capability below is labelled with a verification
> status: **Verified** (confirmed directly in inspected source),
> **Partially Implemented** (some parts exist, full expected behavior is not
> established), **Unavailable** (not available to customers in the current
> product), **Unverified** (inspected evidence is insufficient), **Planned**
> (only when an authoritative source documents a plan — no such source was found
> for this document).
>
> **Evidence basis.** Static inspection of the Behavior frontend page and its
> directly imported components and services, the Gateway behavior modules and
> their integration points, the Backend behavior module, the Reports module (to
> confirm what reports do *not* consume), and the relevant Prisma models and
> enums. No runtime execution, no database inspection, and no AI Service
> behavior-model source was inspected. See Section 12 for what remains
> unverified.

---

## Critical Clarifications (read before answering any behavior question)

1. **The behavior pipeline never changes a security decision, but the behavior
   score *does* contribute to the risk score.** `runBehaviorPipeline` is
   observational and fail-open, and never returns ALLOW/CHALLENGE/BLOCK.
   However, the Gateway extracts a behavior signal from a `valid` pipeline
   outcome and `calculateRisk` adds a separate behavior component of up to
   **15 points** (`BEHAVIOR_WEIGHT = 15`), which feeds the normal risk → route →
   policy path. **Verified.** (See Section 9.)
2. **The Behavior page is analytics, not enforcement.** Its eight endpoints read
   aggregated counters (visits, page views, dwell, scroll, transitions, clicks).
   None of those endpoints influences a security decision. **Verified.**
3. **Installing the snippet is not enough.** Tracking requires the organization
   Policy field `enableBehaviorTracking = true` (default `false`), the Gateway
   operational switch, and a working tracking ID. **Verified.**
4. **Zero Plus does not provide a consent-management interface.** A client-side
   consent gate exists (`behaviorRequireConsent` + `window.__ZP_BEHAVIOR_CONSENT__`),
   but there is no consent API, consent record, or consent UI in the inspected
   product. **Unavailable** as a Zero Plus feature; the gate itself is
   **Verified.** (See Section 5.)
5. **The shipped browser tracker does not POST to the Gateway `/submit`
   endpoint.** It stores batches in a first-party cookie (`__zp_tid`) that the
   Gateway reads on subsequent same-origin requests. The `/_zp/behavior/submit`
   route exists and is validated, but the inspected tracker never calls it.
   **Partially Implemented / unexercised.** (See Sections 2 and 6.)
6. **Reports do not include behavior data.** The Reports module contains no
   reference to behavior data, behavior score, or behavior tables; the
   `Report.includesBehaviorData` column exists but is never written. **Verified.**
   (See Section 12 and `reports.md`.)
7. **The Behavior model lifecycle is not wired end-to-end.** The schema has
   `Organization.behaviorModelStatus` and related fields, and the dashboard
   summary reads them, but no writer was found in the inspected Backend or
   Gateway. **Partially Implemented.** (See Section 7.)
8. **Behavior-driven forced escalation to an advanced challenge exists in code
   and unit tests but is not wired into the live request path.** The two runtime
   `routeSuspicion` call sites in `gateway/src/app.ts` do not pass the behavior
   fields the eligibility check requires. **Partially Implemented.** (See
   Section 9.)

---

## 1. Behavioral Intelligence Overview

**What it is.** Behavioral Intelligence is an optional, opt-in feature that
collects **interaction signals** from a customer's website through a first-party
JavaScript tracker, evaluates whether those signals look human or automated, and
presents aggregated visitor-engagement statistics in the dashboard.
**Verified.**

**Its three separate outputs:**

| Output | Where it lives | What it does | Status |
|---|---|---|---|
| Rule-based behavior signal (`score` 0–1, `confidence` 0–1) | Gateway pipeline → risk engine | Adds up to 15 points to the risk score (`Math.round(15 × score × confidence)`) | **Verified** |
| Behavior feature payload for the AI Service | Gateway `collectAiBuild` → `behaviorData` | 31-feature vector sent with the AI analysis request | **Verified** (Gateway side); AI Service consumption **Unverified** |
| Aggregated behavior analytics | Redis → Backend `Behavior*` tables → Behavior Analytics page | Visits, page views, dwell, scroll depth, transitions, clicks, rage clicks | **Verified** |

**What it is not.** Behavioral Intelligence must not be confused with:

- **Traditional request-based detection.** IP reputation, rate limiting,
  JA3/JA4 and device fingerprinting, challenge history, and the AI anomaly score
  operate on HTTP request properties and Gateway-observed state. Behavior
  analysis operates on browser-side interaction data delivered through a
  first-party cookie, plus Gateway-observed page-request timing. **Verified.**
- **Traffic analytics in the dashboard.** The Behavior Analytics page is a
  separate dashboard area (`/behavior`) with its own permissions
  (`behavior:view`, `behavior:snippet`, `behavior:manage`) and its own daily
  aggregate tables. **Verified.**
- **Organization policy.** The Policy carries seven behavior configuration
  fields (`enableBehaviorTracking`, `behaviorRetentionDays`,
  `behaviorSampleRate`, `behaviorExcludedPaths`, `behaviorCollectMouse`,
  `behaviorRequireConsent`, `behaviorUseBeacon`). Policy *configures* collection;
  it does not itself analyze anything. **Verified.**
- **AI-generated explanations (Gemini).** Gemini is used by the Reports module
  for report text and the security assistant chat. The Reports module does not
  read behavior tables or behavior scores, so Gemini never explains behavior
  telemetry from reports. **Verified.**
- **The Zero Plus AI Service.** The AI Service is the separate security
  analysis/online-learning service called by the Gateway. Behavior features are
  sent to it as part of the AI analysis request; the AI Service internals were
  not inspected. **Unverified** beyond the request contract.

**Intended use.** Customers enable behavior tracking to (a) add a behavioral
evidence layer to risk scoring for visitors whose requests reach the Gateway
through their site, and (b) understand how visitors use their pages (popular
pages, dwell time, scroll depth, navigation flows, click and rage-click
patterns). **Verified** from the feature surface and pipeline purpose.

**Boundaries stated in source.** The Gateway integration comment states that
behavior is *probabilistic evidence only: it feeds the risk score and the AI, and
creates no identity and no ban* ("دليل احتمالي فقط: يُغذّي الـ risk والـ AI، ولا
يُنشئ هوية ولا حظرًا"). **Verified** (source comment in `gateway/src/app.ts`).

---

## 2. How Behavior Tracking Works

The verified flow, in the order the implementation actually executes it.
**Verified** unless a step is marked otherwise.

### 2.1 Step-by-step flow

1. **Policy enables tracking.** The organization Policy sets
   `enableBehaviorTracking = true` (default `false`). The Gateway resolves all
   seven behavior fields from the policy payload with `resolveBehaviorSettings`.
   Enablement is fail-closed: a missing or malformed flag keeps tracking
   disabled.
2. **Gateway operational switch must be on.** `config.tracking.operational` is
   true only when `BEHAVIOR_TRACKING_ENABLED` is enabled **and**
   `BEHAVIOR_TRACKING_SECRET` is at least 32 characters. If not, the Gateway
   skips the entire behavior module for every request. The Backend also needs
   `BEHAVIOR_TRACKER_SCRIPT_URL` to generate the snippet (see 2.2).
3. **Customer installs the snippet.** The Behavior page (permission
   `behavior:snippet`) shows an HTML snippet built by the Backend. The customer
   pastes it before `</head>` of the site that is served through the Zero Plus
   Gateway. The snippet sets `window.__ZP_BEHAVIOR_CONFIG__` and loads the
   Gateway tracker script with `defer`.
4. **Browser loads the tracker from the Gateway.** The script URL is normally
   `https://<gateway-host>/_zp/behavior/script/{trackingId}`. The Gateway serves
   `tracker.min.js` (or a fallback `disable.min.js` that only deletes the
   cookie) from `dist/public/tracking/`. The route resolves the server by
   `trackingId` **only if the organization policy enables tracking**, applies a
   60 requests/minute rate limit, sets an ETag (SHA-256), and does **not** set
   cookies or forward to the origin. A separate IP blocklist check (`checkBan`)
   applies even though the route skips the risk engine.
5. **Tracker collects and stores batches locally.** The tracker records
   interaction events (Section 3), batches up to 100 events or 64 KB, compresses
   and encodes the batch, and writes it into the first-party cookie `__zp_tid`
   (maximum 3,800 bytes of cookie value, 300-second cookie age). It also injects
   an `x-zp-tracking-id` header into same-origin `fetch`/XHR requests. It
   respects Do Not Track / Global Privacy Control, the consent gate, local
   sampling, and a session stop flag (Section 5).
6. **Gateway reads the payload on a later request.** On a same-origin request
   that carries the cookie (or a body on `/_zp/behavior/submit`), the Gateway
   decoder extracts, decompresses, and validates the batch.
7. **Gateway runs the behavior pipeline once per request.**
   `ensureBehaviorAnalysis` runs after ban/rate checks and the light lane, and
   **before** the AI request is built and the risk is calculated (live path step
   10 and the shadow path). It applies the operational switch, policy settings,
   exact-path exclusion, and session-hash sampling, then calls
   `runBehaviorPipeline` with a 15 ms internal budget and a 15 + 60 ms outer
   timeout.
8. **Pipeline produces a signal.** Seven stages run in order: settings →
   decoder → sanitizer → timeline → features → similarity → signals. A `valid`
   outcome carries `signals.score`, `signals.confidence`, evidence codes, group
   breakdown, and `sanitizedBatch.seq` (batch number).
9. **Risk score uses the signal.** `collectBehaviorSignal` extracts the signal
   (three-state: `undefined` = ineligible/disabled, `null` = eligible but no
   usable data, object = valid). `calculateRisk` adds the behavior component.
10. **AI request carries behavior features.** `collectAiBuild` attaches
    `behaviorData` (31 features in the AI Service's fixed order, plus
    confidence, batch number, feature version, device type; `null` when nothing
    was observed).
11. **After the response decision, two post-decision operations run** in the
    Gateway `onResponse` hook: similarity commit (historical profile training
    for eligible decisions) and analytics submission (only final `ALLOW`,
    non-simulation, finite score, and not excluded as decisive).
12. **Analytics travel to the Backend.** The Gateway aggregator writes counters
    to Redis; the sender ships batches to the Backend internal ingest
    (`POST /internal/gateway/behavior` and `/batch`, authenticated with
    `X-Gateway-Key`, 1 MiB body limit). The Backend ingests idempotently into
    `BehaviorDailyStat`, `BehaviorPageStat`, `BehaviorTransitionStat`,
    `BehaviorClickStat`, and `BehaviorIngestBatch`.
13. **Dashboard reads the aggregates.** The Behavior page calls eight Backend
    endpoints (Section 8) and renders KPIs, trend, pages, flows, clicks, and the
    Tracking Management panel.

### 2.2 The tracking snippet

**Verified** from `getTrackingSnippet` in `backend/src/modules/behavior/behavior.service.ts`
and `TrackingManagementPanel.tsx`.

- **Snippet shape:**
  - `<script>window.__ZP_BEHAVIOR_CONFIG__ = { ... };</script>`
  - `<script defer src="{scriptUrl}" data-tracking-id="{trackingId}" data-domain="{domain}"></script>`
- **Config object fields:** `trackingId`, `domain`, `sampleRate`,
  `excludedPaths`, `collectMouse`, `requireConsent`, `useBeacon`.
- **Defaults when the policy row is missing:** `sampleRate` 1,
  `excludedPaths` `[]`, `collectMouse` false, `requireConsent` false,
  `useBeacon` true.
- **Script URL source:** `options.scriptUrl` or the Backend environment variable
  `BEHAVIOR_TRACKER_SCRIPT_URL`. If neither is set, the endpoint returns
  **503** with code `TRACKER_SCRIPT_URL_NOT_CONFIGURED`. A malformed URL or a
  non-http(s) protocol returns **500** `INVALID_TRACKER_SCRIPT_URL`.
- **Escaping:** the JSON is escaped for inline-script safety (`<`, `>`, `&`,
  U+2028, U+2029) and the attributes are HTML-escaped.
- **Setup-mode instructions:** the response includes a three-step instruction
  list that differs for `GUARD` (paste before `</head>` of the application
  served through the Guard tunnel; ensure the Agent tunnel is connected and DNS
  is routed through the Gateway) and for `ORIGIN` (paste before `</head>` of the
  origin website; ensure DNS ownership and Gateway routing verification are
  complete). Both versions end with "Enable Behavior Tracking in your
  organization Policy if it is currently disabled."
- **The snippet endpoint does not require tracking to be enabled** — it returns
  the snippet with `enabled: false` and the UI shows a disabled notice instead
  of the code. **Verified.**
- **`useBeacon` is present in the config** but the inspected tracker contains no
  `sendBeacon` call; its runtime effect is **Unverified**.

### 2.3 The Gateway script route (`/_zp/behavior/script/{trackingId}` and `/_zp/behavior/submit`)

**Verified** from `gateway/src/behavior/script.route.ts`.

- **Routes:** `GET /_zp/behavior/script/{trackingId}` serves the script;
  `POST /_zp/behavior/submit` accepts a payload body (maximum 8 KiB) and
  answers **204**. Other methods on these paths are not behavior routes.
- **Rate limits:** 60 requests/minute for the script route, 100 requests/minute
  for submit.
- **Server resolution:** `resolveServerForTracking` requires the `trackingId` to
  match a server **and** the organization policy to enable tracking. Tracking
  IDs are compared in constant time.
- **No cookies are set by the script route** and no request is forwarded to the
  origin. When the resolved policy disables tracking, the Gateway `onSend` hook
  deletes the `__zp_tid` cookie (in addition to the disable script).
- **Unregistered `/_zp/` paths** are rejected with **404** by the `onRequest`
  strip hook. `applyBehaviorTrackingStrip` also strips behavior payloads from
  being processed as normal traffic.
- **Submit endpoint:** validates the body, resolves the server by the tracking
  ID (header or body), and returns 204 on acceptance. **The shipped tracker
  never calls it** (no `sendBeacon`/`fetch` sender exists in
  `tracker.source.js`), so in practice data reaches the Gateway through the
  `__zp_tid` cookie. **Partially Implemented / unexercised.**

### 2.4 The browser tracker

**Verified** from `gateway/src/behavior/client/tracker.source.js` (the source of
`tracker.min.js`).

- **Protocol version 1**; cookie name `__zp_tid`; header `x-zp-tracking-id`.
- **Limits:** up to 100 events per batch, 64 KB encoded payload, cookie value
  capped at 3,800 bytes, cookie considered stale after 300 seconds, flush
  interval 5,000 ms.
- **Event types emitted:** `page_view`, `transition`, `click`, `scroll`,
  `session_heartbeat`.
- **SPA support:** wraps `history.pushState`, `replaceState`, and `popstate` to
  emit page views/transitions on client-side navigation.
- **Mouse:** only when `collectMouse` is true; throttled to 250 ms, maximum 50
  samples per page.
- **Scroll:** throttled to 200 ms; scroll depth as a percentage (0–100).
- **Inactivity:** 30 seconds without activity emits `session_heartbeat` with
  `longPause: true`.
- **Rage clicks:** 3 clicks within 1,000 ms on the same element.
- **Lifecycle:** `visibilitychange` and `pagehide` emit heartbeats.
- **Gates (fail-closed):** Do Not Track or Global Privacy Control disables the
  tracker; `requireConsent` blocks collection unless consent is granted via
  `cfg.consentGranted` or `window.__ZP_BEHAVIOR_CONSENT__`; sampling is decided
  once per visitor and persisted in `localStorage`; a stop flag in
  `sessionStorage` halts the tracker.
- **Privacy guarantees stated in the tracker header and confirmed in code:** it
  never reads input values, visible text, `aria-label`, `title`, `placeholder`,
  keyboard keys, query strings, or fragments.

### 2.5 The Gateway pipeline (seven stages)

**Verified** from `gateway/src/behavior/pipeline.ts`.

| Stage | What it does |
|---|---|
| 1. Settings | Resolves/normalizes the seven behavior settings (fail-closed enablement) |
| 2. Decoder | Reads the payload from the body or the `__zp_tid` cookie; bounded gunzip; validates shape, version, fields, timestamps |
| 3. Sanitizer | Replaces PII-like path segments, strips query/fragment, applies excluded paths, normalizes element labels |
| 4. Timeline | Records and reads Gateway-observed page-request timing for the session (30-minute window) |
| 5. Features | Extracts the 31-feature vector |
| 6. Similarity | Compares against the session's historical profile |
| 7. Signals | Computes the behavior score, confidence, evidence codes, and group breakdown |

- **Budget:** 15 ms total (`BEHAVIOR_PIPELINE_BUDGET_MS`). Exceeding it yields
  `timed_out` and aborts remaining stages.
- **Outcomes:** `disabled`, `missing`, `rejected`, `timed_out`, `valid`.
- **Fail-open:** every stage is wrapped; the pipeline never throws and never
  blocks the request. A catch-all returns `disabled`.
- **Decision passed in:** the pipeline receives the request's current
  `finalDecision` if already set, otherwise `ALLOW` (at the live step-10 call
  site the final decision has not been made yet).

### 2.6 Role of each component

| Component | Role in Behavioral Intelligence | Status |
|---|---|---|
| Customer website | Hosts the snippet; same-origin requests carry the `__zp_tid` cookie to the Gateway | **Verified** |
| Browser tracker | Collects interaction events, batches them, writes the cookie, injects the tracking header | **Verified** |
| Gateway | Serves the script, decodes/sanitizes/scores the payload, feeds risk and AI, aggregates analytics, ships batches | **Verified** |
| Backend | Generates the snippet, ingests batches idempotently, stores daily aggregates, serves the eight dashboard endpoints, rotates tracking IDs, sweeps expired data | **Verified** |
| AI Service | Receives the 31-feature `behaviorData` payload; whether it returns a behavior score that is used is not established | **Unverified** (Gateway send side **Verified**) |
| Organization behavior model | `Organization.behaviorModelStatus` fields exist; no writer found in inspected Backend/Gateway | **Partially Implemented** (Section 7) |

---

## 3. What Is Collected

This section separates **browser interaction data** (generated in the browser by
the tracker) from **Gateway-derived data** (computed by the Gateway from the
payload and observed page requests) and from **ordinary request telemetry**
(which exists for every request regardless of behavior tracking).

### 3.1 Browser-side interaction data (tracker)

**Verified** from `tracker.source.js`, `contract.ts`/`decoder.ts`, and the
sanitizer. The tracker emits batches containing:

| Category | Fields (as validated by the Gateway) | Why it is collected | Where processed |
|---|---|---|---|
| Batch identity | `v` (protocol version 1), `seq` (batch sequence number), timestamps | Ordering, replay/sequence integrity, staleness checks | Gateway decoder → timeline → signals |
| Page views | Page `path` (no query string, no fragment), `dwellMs`, `scrollDepth` (0–100), `entry`/`exit` flags, page index | Navigation timing, dwell, scroll progression | Gateway features/signals; Backend aggregates |
| Transitions | `sourcePath`, `destinationPath` | Page-to-page navigation flow | Gateway features; Backend `BehaviorTransitionStat` |
| Clicks | `path`, `elementLabel` (allowlisted label or `"other"`), click counts, rage-click counts | Interaction density and rage-click detection | Gateway features; Backend `BehaviorClickStat` |
| Session heartbeats | `session_heartbeat` events, `longPause` flag | Inactivity/long-pause consistency | Gateway features/signals |
| Mouse samples | Mouse sample counts/summaries, only when `collectMouse` is true (throttled 250 ms, 50/page) | Pointer-movement evidence | Gateway features |
| Scroll samples | Throttled scroll-depth samples (200 ms) | Scroll progression | Gateway features; Backend `BehaviorScrollDepth` aggregates |

**Important distinctions:**

- The tracker sends **aggregated per-page and per-element counters**, not a raw
  event stream. The Backend stores only aggregated daily counters
  (`Behavior*Stat` rows) and an idempotency record per batch
  (`BehaviorIngestBatch`); no raw events table exists. **Verified.**
- Paths are stored **without query strings or fragments**. **Verified** in the
  sanitizer (query/fragment stripped) and in the Backend `SAFE_PATH_REGEX`
  (`/^\/[^\s?#]*$/`). **Verified.**
- Element labels are reduced to an allowlist: `button`, `a`, `summary`,
  `label`, `input:submit`, `input:button`, `input:reset`, `input:checkbox`,
  `input:radio`, `other` (plus `role=` variants); anything else becomes
  `"other"`. Visible text is never read. **Verified.**

### 3.2 Gateway-derived data

**Verified** from `decoder.ts`, `sanitizer.ts`, `timeline.ts`, `signals.ts`,
`pipeline.ts`.

- **PII-like path segments are replaced** before storage/scoring with tokens:
  `:uuid`, `:date`, `:email`, `:id`, `:token`. Paths with too many segments
  collapse to `/overflow`. **Verified.**
- **Gateway-observed page-request timeline:** the Gateway records the timing of
  page requests for the session (30-minute window, bounded entry count) and uses
  intervals between requests for navigation-timing evidence. This is ordinary
  Gateway request telemetry, reused by the behavior pipeline. **Verified.**
- **Batch sequence and similarity state:** batch sequence numbers and a
  per-session historical profile are kept in Redis to detect sequence reuse,
  regression, exact replay, and sparse/rich historical matches. **Verified**
  (evidence codes in `signals.ts`).
- **31-feature vector** for the AI Service: `BEHAVIOR_FEATURE_ORDER` (31 IDs),
  filled with neutral values for missing features; `null` when zero observations
  exist. Also includes `confidence`, `batchNumber`, `featureVersion` (schema
  version 1), and `deviceType`. **Verified** on the Gateway side.

### 3.3 Ordinary request telemetry (not created by behavior tracking)

Every request through the Gateway already has IP address, path, method, user
agent, JA3/JA4, device fingerprint, rate state, and challenge history. Behavior
tracking **adds** a bounded `behavior` object to the security event's
`reasonDetails` when tracking is enabled and behavior data exists: `state`,
`score`, `confidence`, `batchNumber`, `contribution`, `evidenceCodes`, and group
breakdown. Raw behavior payloads are never logged. **Verified** from
`gateway/src/logging/event-logger.ts` (`buildBehaviorDetails`).

**What this means for the customer.** Behavior data is interaction-level
telemetry (timing, counts, paths, coarse element labels) that is reduced to
aggregates for the dashboard and to scores for risk. It is not a recording of
what visitors type or read. It is still data about visitors' sessions, so it is
not "anonymous" in an absolute sense — see Section 4.

---

## 4. What Is Not Collected

The spec requires separating **explicitly excluded data**, **data removed during
processing**, and **data not established by the inspected source**. This section
follows that split. Zero Plus does **not** claim the feature is completely
anonymous or that no personal information can ever be involved.

### 4.1 Explicitly excluded by the tracker (never read)

**Verified** in the tracker header and code (`tracker.source.js`):

- Input field values (passwords, forms, search boxes).
- Visible page text content.
- `aria-label`, `title`, and `placeholder` attributes.
- Keyboard keys or key sequences (no keylogging).
- URL query strings and fragments.
- Cross-origin request bodies.

The tracker only reads event metadata (event type, timing, element tag/label
category, page path, scroll percentage, pointer sample summaries).

### 4.2 Removed or redacted during Gateway processing

**Verified** in `decoder.ts` and `sanitizer.ts`:

- **Query strings and fragments** are stripped from every path.
- **PII-like path segments** are replaced with tokens (`:uuid`, `:date`,
  `:email`, `:id`, `:token`); overflowing paths collapse to `/overflow`.
- **Element labels** are restricted to the allowlist; unknown labels become
  `"other"`.
- **Excluded paths** are dropped from pages, transitions, and clicks before
  scoring (Gateway: exact match; Backend ingest: prefix match — see Section 12).
- **Dangerous keys** (`__proto__` and similar) are rejected by the decoder.
- **Oversized or invalid payloads** are rejected, not truncated silently:
  rejection reasons are `OVERSIZED_PAYLOAD`, `INVALID_ENCODING`,
  `DECOMPRESSION_FAILED`, `INVALID_SHAPE`, `UNSUPPORTED_VERSION`,
  `INVALID_FIELD`, `INVALID_TIMESTAMP`.
- **Timestamps** outside allowed age/skew bounds are rejected.
- **Mouse collection** is skipped entirely unless `behaviorCollectMouse = true`.
  (The sanitizer's `applyMouseCollectionPolicy` is currently a no-op; the
  collection gate is enforced by the tracker and by settings. **Verified.**)

### 4.3 Not established by the inspected source

These are **not** claimed to be excluded; the inspected code simply does not
establish them either way:

- **IP addresses in behavior analytics tables.** The `Behavior*` aggregate
  tables have no IP column. The Gateway pipeline receives a trusted IP and user
  agent as inputs; whether they are used only for session identity was not fully
  traced. The security event itself (separate from behavior analytics) records
  IP address and user agent as part of normal event logging.
- **AI Service-side processing of the 31 features.** Not inspected.
- **Whether `deviceType` in the AI payload is derived from the user agent or
  from the batch.** Not established.
- **Retention of raw batches in Redis.** Redis aggregation keys expire
  (`dedup TTL = max(7 days, retention)` per the aggregator constants), but the
  exact lifetime of every intermediate key was not traced exhaustively.

**Do not tell customers** that "no personal data is collected", that the feature
is "fully anonymous", or that it "guarantees GDPR compliance". None of those
claims is supported by the inspected implementation.

---

## 5. Consent, Activation, and Customer Responsibilities

### 5.1 Activation checklist (all required for data to appear)

**Verified.** Every item below is necessary; none is sufficient on its own.

| # | Requirement | Where it is set | What happens if missing |
|---|---|---|---|
| 1 | `enableBehaviorTracking = true` in the organization Policy (default `false`) | Policies page (`OWNER`/`ADMIN` edit policy) or policy API | Gateway skips the pipeline; script route returns the disable script; Backend ingest rejects batches with **403** `BEHAVIOR_TRACKING_DISABLED` |
| 2 | Gateway operational switch: `BEHAVIOR_TRACKING_ENABLED` true and `BEHAVIOR_TRACKING_SECRET` ≥ 32 characters | Gateway environment | Gateway skips the whole module (`config.tracking.operational = false`) |
| 3 | Tracking script URL configured on the Backend: `BEHAVIOR_TRACKER_SCRIPT_URL` | Backend environment | Snippet endpoint returns **503** `TRACKER_SCRIPT_URL_NOT_CONFIGURED`; the UI shows "Tracking script service is unavailable" |
| 4 | Snippet installed before `</head>` of the site served through the Gateway | Customer website | No cookie, no behavior data |
| 5 | Traffic actually routed through the Gateway (DNS/Gateway routing verified; for `GUARD`, Agent tunnel connected) | Servers / Agent setup | The tracker script and cookie requests never reach the Gateway |
| 6 | `behaviorSampleRate > 0` (Backend default `1.0`; Gateway default `0` when no policy payload exists) | Policy | Sampled-out visitors are never analyzed |
| 7 | The visitor's path is not excluded by `behaviorExcludedPaths` | Policy | Excluded paths are skipped by the Gateway and dropped at ingest |

**Permission note.** Viewing analytics requires `behavior:view`; viewing the
snippet requires `behavior:snippet`; rotating the tracking ID requires
`behavior:manage`. **Verified** from `behavior.routes.ts` and the role catalog
(`OWNER`: all; `ADMIN`: view/snippet/manage; `ANALYST`: view/snippet;
`VIEWER`: view/snippet).

### 5.2 Consent: what actually exists

**What exists (Verified):**

- A policy boolean `behaviorRequireConsent` (default `false`). When true, the
  **browser tracker** refuses to initialize unless consent is granted in one of
  two ways: `cfg.consentGranted` (a value in `window.__ZP_BEHAVIOR_CONFIG__`) or
  a global `window.__ZP_BEHAVIOR_CONSENT__` truthy value. The gate is
  **fail-closed**: without a grant, no listeners are attached and no cookie is
  written. **Verified** in `tracker.source.js` and covered by tracker tests.
- The tracker always honors Do Not Track and Global Privacy Control regardless
  of the consent setting. **Verified.**
- The snippet endpoint returns the `requireConsent` flag in its `config`
  object, and the Tracking Management panel displays "Require Consent: Yes/No".
  **Verified.**

**What does not exist (Unavailable):**

- There is **no consent API, no consent record, no consent table, no consent
  banner, and no consent-management screen** in the inspected Backend, Gateway,
  or Behavior frontend. A code-wide search for `consent` found only the policy
  flag, the tracker gate, the snippet config, and tests. **Verified absence in
  inspected sources.**
- Zero Plus does **not** obtain consent on the customer's behalf, does not
  verify consent, and does not store proof of consent. **Verified absence.**
- The `window.__ZP_BEHAVIOR_CONSENT__` global must be set by the customer's own
  website (for example by the customer's consent banner). Zero Plus does not
  provide that banner. **Verified.**

**How to phrase this to customers.** Say: "Zero Plus can be configured to
require consent before the tracker starts, and it honors Do Not Track / Global
Privacy Control. Zero Plus does not provide a consent banner, does not record
consent, and does not determine whether your legal consent obligations are met.
Those remain your responsibility." Do **not** say Zero Plus "collects consent",
"ensures compliance", or "is GDPR compliant".

### 5.3 Disabling tracking

**Verified.**

- Setting `enableBehaviorTracking = false` stops the Gateway pipeline for all
  requests, makes the script route serve the disable script, causes the Gateway
  `onSend` hook to delete the `__zp_tid` cookie, and makes Backend ingest reject
  batches with **403** `BEHAVIOR_TRACKING_DISABLED`.
- Already-stored aggregates are **not** deleted by disabling. They remain until
  the retention sweeper removes rows older than `behaviorRetentionDays`
  (default 30 days). **Verified** from the sweeper implementation.
- Removing the snippet from the website is a customer action; Zero Plus cannot
  remove it.

### 5.4 Rotating the tracking ID

**Verified.**

- `POST /behavior/servers/:serverId/rotate-tracking-id` (permission
  `behavior:manage`) generates a new tracking ID and stores it on the server.
  The UI warns: "Rotating the Tracking ID will immediately stop older installed
  snippets from sending accepted telemetry. You will need to update the script
  on your website."
- After rotation, the old tracking ID no longer resolves a server at the Gateway
  script route, so old snippets stop receiving accepted telemetry. The customer
  must paste the new snippet. The UI automatically re-opens the snippet panel
  after a successful rotation and shows the new ID.
- Rotation returns **404** `SERVER_NOT_FOUND` if the server is not in the
  caller's organization, and **500** `TRACKING_ID_ROTATION_FAILED` if a unique
  collision cannot be resolved after the configured attempts.

### 5.5 Customer responsibilities

**Product-supported responsibilities (Verified):**

1. Enable tracking in the Policy before installing the snippet (the UI blocks
   the snippet view and states this).
2. Keep the installed snippet in sync with the current tracking ID (after
   rotation) and with the current script URL.
3. Keep DNS/Gateway routing working (and, in `GUARD` mode, the Agent tunnel
   connected) so the script and cookie requests reach the Gateway.
4. Choose `behaviorExcludedPaths` for pages that must not be measured. **Note:**
   the Gateway matches excluded paths **exactly**, while the Backend ingest
   drops them by **prefix** (`/admin` excludes `/admin` and `/admin/...` at
   ingest, but the Gateway only excludes the literal `/admin`). **Verified
   discrepancy** — see Section 12.
5. Choose `behaviorRetentionDays` according to the organization's data-retention
   needs (default 30; the Gateway accepts 1–365).
6. Decide whether `behaviorRequireConsent` should be enabled and, if so, wire
   the consent signal on the website.

**General guidance (not a built-in Zero Plus capability — label it as advice):**
Privacy and consent laws vary by jurisdiction; the customer should confirm with
their own legal/compliance advisor whether their tracking configuration and
consent flow meet their obligations. This is general guidance, not a product
guarantee.

---

## 6. Data Flow and Processing

### 6.1 Gateway-side processing details

**Decoder (`gateway/src/behavior/decoder.ts`) — Verified.**

- Extracts the payload from the request body (submit route) or from the
  `__zp_tid` cookie (last occurrence wins).
- Gunzip is bounded; oversized payloads are rejected.
- Validates protocol version, required fields, field types, and timestamps
  (maximum age and future clock skew are enforced).
- Rejects dangerous keys (`__proto__` etc.).
- Rejection reasons: `OVERSIZED_PAYLOAD`, `INVALID_ENCODING`,
  `DECOMPRESSION_FAILED`, `INVALID_SHAPE`, `UNSUPPORTED_VERSION`,
  `INVALID_FIELD`, `INVALID_TIMESTAMP`.

**Sanitizer (`gateway/src/behavior/sanitizer.ts`) — Verified.**

- Strips query strings and fragments from paths.
- Replaces PII-like segments with `:uuid`, `:date`, `:email`, `:id`, `:token`;
  collapses overflow paths to `/overflow`.
- Applies excluded paths (exact match at the Gateway).
- Maps element labels to the allowlist or `"other"`.
- `applyMouseCollectionPolicy` is currently a no-op (mouse collection is gated
  earlier by settings and the tracker).

**Timeline (`gateway/src/behavior/timeline.ts`) — Verified.**

- Keeps a bounded, 30-minute window of Gateway-observed page requests per
  session (Redis-backed), used for navigation-timing intervals and timeline
  contradiction evidence.

**Signals (`gateway/src/behavior/signals.ts`) — Verified.**

- 31 feature IDs (`BEHAVIOR_FEATURE_IDS`), schema version 1, scoring version 1.
- Group roles: `interaction` (movement/clicks/scroll), `navigationTiming`
  (dwell and timeline), `scrollProgression` (historical similarity),
  `sessionConsistency` (consistency and integrity).
- Group weights (provisional): `navigationTiming` 35, `interaction` 30,
  `scrollProgression` 25, `sessionConsistency` 10 (sum 100).
- Group score = equal-weighted mean of scorable metrics, with weight
  redistribution for unscorable metrics.
- Confidence: `calculateConfidence` caps the first batch at
  `minimumForEvaluation`, applies an event ceiling and a coverage cap (0.5).
- Evidence codes include `BATCH_SEQUENCE_REUSE`, `BATCH_SEQUENCE_REGRESSION`,
  `BATCH_EXACT_REPLAY`, `HISTORICAL_EXACT_MATCH_SPARSE`,
  `HISTORICAL_EXACT_MATCH_RICH`, `TIMELINE_CONTRADICTION`,
  `TIMELINE_CONTRADICTION_REPEATED`, `TIMELINE_CONTRADICTION_IMPOSSIBLE`.
- Non-applicability reasons: `protocol_unsupported`, `not_applicable`,
  `insufficient_data`, `configuration_ambiguous`.
- **Decisive evidence** requires: at least 3 independent groups agreeing, each
  at ≥ 0.8 of its own weight, ≥ 25 observed events, ≥ 5 observed page requests,
  confidence ≥ 0.9, no contradicting strong human signal, and participation of
  the lowest-weight group. `integrity.summaryVerificationAvailable` is `false`.
  All threshold values in `thresholds.ts` are explicitly marked **provisional**
  (calibration step 61) — they must not be described as tuned or validated.
  **Verified.**

**Similarity (`gateway/src/behavior/similarity.ts`) — Verified (behavioural
summary).** Compares the current batch against a per-session historical profile
and produces the historical-match evidence codes. The detailed similarity
formula was not reproduced here; treat exact similarity math as **Unverified**
in this document.

### 6.2 Post-decision operations and analytics aggregation

**Verified** from `gateway/src/behavior/pipeline.ts` and `aggregator.ts`.

Two operations run in `onResponse`, after the decision:

1. **Similarity commit** (`commitPipelineSimilarityWithContext`) — updates the
   historical profile for eligible decisions.
2. **Analytics submission** (`submitPipelineAnalyticsWithContext`) — only when
   **all** of the following hold:
   - the final decision is `ALLOW`;
   - the request is not a simulation;
   - the pipeline outcome is `valid` with a finite `behaviorScore`;
   - `decisiveExclusion` is false (the request was not excluded as decisive
     evidence).

**Aggregation rules (Redis) — Verified:**

- Visitor identity is a **visitor digest**, not the raw IP.
- Session timeout: 30 minutes.
- Per-session caps: 50 pages, 200 distinct paths, 500 transitions, 500 clicks,
  1,000 in-flight batches.
- Maximum dynamic keys: 10,000; overflow paths collapse to `/other`.
- Deduplication TTL: `max(7 days, retention)`.
- Behavior score threshold for analytics inclusion: default **0.8**
  (`BEHAVIOR_ANALYTICS_DEFAULT_EXCLUSION_SCORE`); sessions at or above it are
  excluded from analytics.

### 6.3 Sender and Backend ingest

**Sender (`gateway/src/behavior/sender.ts`) — Verified.**

- Ships pending aggregates every **45 s ± 15 s jitter**, with a 20 s distributed
  lock TTL, a pending threshold of 50, an idle sweep of 60 s, a 5 s shutdown
  flush, recovery threshold 100, and backlog cap 1,000.
- A circuit breaker protects the Backend; failed deliveries stay queued up to
  the backlog cap.
- Servers without a `trackingId` are skipped. Tracking IDs must match
  `/^[A-Za-z0-9_-]{1,64}$/`.
- Delivery uses `X-Gateway-Key` against the Backend internal routes.

**Backend ingest (`behavior.internal.routes.ts`, `behavior.service.ts`) —
Verified.**

- Routes: `POST /internal/gateway/behavior` and
  `POST /internal/gateway/behavior/batch`; body limit 1 MiB.
- Authentication: `X-Gateway-Key` (`fastify.authenticateGateway`).
- An invalid batch returns **200** with `INVALID_BEHAVIOR_BATCH` and is ignored
  (so the Gateway does not retry a permanently bad batch).
- Response shape: `success`, `accepted`, `ignored`, `duplicate`, and
  `data: { serverId, day, lastSeenUpdated }`.
- Ingest errors: **404** `SERVER_NOT_FOUND` (unknown tracking ID), **403**
  `ORGANIZATION_INACTIVE`, **403** `BEHAVIOR_TRACKING_DISABLED`, **400**
  `INVALID_DAY`.
- **Idempotency:** the batch's `idempotencyKey` is inserted first inside the
  transaction into `BehaviorIngestBatch` (unique `(serverId, idempotencyKey)`);
  a duplicate rolls back before any counter is incremented and is reported as
  `duplicate`.
- **Merging within a batch:** pages merge by `path` (counters summed, max dwell
  kept), transitions by `(sourcePath, destinationPath)`, clicks by
  `(path, elementLabel)`. Excluded paths are dropped by **prefix** match at
  ingest.
- **Storage:** additive upserts into `BehaviorDailyStat`,
  `BehaviorPageStat`, `BehaviorTransitionStat`, `BehaviorClickStat`. Daily
  unique visitors are **incremented per batch** (`uniqueVisitorCount` is a
  counter, not a distinct-count set). `behaviorLastSeenAt` on `Server` is
  updated at most once per 60 seconds.
- **Validation limits** (`behavior.schema.ts`): tracking ID 1–64 chars
  `[A-Za-z0-9_-]+`; idempotency key 1–128; pages ≤ 200; transitions ≤ 500;
  clicks ≤ 500; path ≤ 512 chars and must match `/^\/[^\s?#]*$/`; element label
  ≤ 200; any single counter ≤ 1,000,000; single dwell ≤ 86,400,000 ms; scroll
  depth 0–100; batch cross-field sanity checks.

### 6.4 Retention

**Verified** from `behavior.sweeper.ts` and the Prisma schema.

- `Policy.behaviorRetentionDays` defaults to **30**. The Gateway accepts
  1–365.
- A daily sweeper deletes behavior rows older than the retention window in
  batches of 500.
- Disabling tracking does not delete existing rows; retention removes them.
- The exact Backend validation bounds for `behaviorRetentionDays` were not
  re-inspected in this pass; the Policy page/policy schema is the authoritative
  place to confirm the accepted range (**Partially Verified**).

### 6.5 Failure handling

**Verified.**

- Pipeline: fail-open, never throws, 15 ms budget, `timed_out` outcome on
  overrun; any error leaves the request untouched.
- Risk: behavior `null` (eligible, no usable data) creates a zero-contribution,
  `unavailable: true` component; it never adds points and never blocks.
- Aggregation/sender: failures leave data queued (bounded) or drop analytics;
  neither affects request handling.
- Backend ingest: permanent batch errors are acknowledged as ignored; transient
  errors are retried by the sender under its circuit breaker.

---

## 7. Behavior Model Lifecycle

This section is deliberately conservative: the inspected evidence establishes
the **state fields** but not the **transitions**.

### 7.1 What exists (Verified)

`Organization` in `backend/prisma/schema.prisma`:

| Field | Type | Default | Meaning (as named) |
|---|---|---|---|
| `behaviorModelStatus` | `AIModelStatus` | `NONE` | Provisioning/training status of the organization's behavior model |
| `behaviorModelRequestedAt` | `DateTime?` | — | When training was requested |
| `behaviorModelReadyAt` | `DateTime?` | — | When the model became ready |
| `behaviorModelLastError` | `String?` | — | Last provisioning error |
| `behaviorModelAttempts` | `Int` | `0` | Number of provisioning attempts |

`AIModelStatus` values: **`NONE`, `PENDING`, `TRAINING`, `READY`, `FAILED`**.

These fields are **independent** of `Organization.aiModelStatus` and its
companion fields (the AI anomaly model). **Verified** in the schema.

**Only verified consumer:** `dashboard.service.ts` (`GET /dashboard/summary`)
selects `behaviorModelStatus` and, when it is `FAILED`, adds an attention item
with code `BEHAVIOR_MODEL_FAILED`, severity `warning`, title
"فشل تجهيز موديل السلوك", and message "فشلت آخر محاولة لتجهيز موديل تحليل
السلوك. راجع إعدادات المؤسسة." **Verified.**

### 7.2 What is not established (Partially Implemented / Unverified)

- **No writer found.** A search of the inspected Backend and Gateway source
  found no code that sets `behaviorModelStatus` to `PENDING`, `TRAINING`,
  `READY`, or `FAILED`, and none that updates the timestamps, attempts, or last
  error. Whether the AI Service or another component writes them was **not
  verified** (AI Service not inspected).
- **No initial-training trigger, retry/recovery path, continuous-training loop,
  or manual-training endpoint** was found in the inspected Backend or Gateway.
  **Unverified** whether any exists elsewhere.
- **The Behavior Analytics page does not display behavior-model status.** Its
  eight endpoints return statistics, snippet, verification, and rotation data
  only. **Verified.**
- **The behavior score does not read `behaviorModelStatus`.** The risk
  contribution comes from the rule-based pipeline signal; the AI-supplied
  behavior block is parsed but not consumed (Section 9). Therefore a
  `behaviorModelStatus` of `NONE` or `FAILED` is **not** a verified cause of
  missing behavior analytics or of a zero behavior score.

### 7.3 How to answer "What do the behavior model statuses mean?"

Use the enum meanings and state the boundary explicitly:

| Status | Literal meaning | What can be concluded | What cannot be concluded |
|---|---|---|---|
| `NONE` | No behavior model provisioning recorded | Nothing about model readiness | Does **not** by itself mean tracking is broken |
| `PENDING` | A request is recorded as pending | Provisioning was requested (field exists) | Does **not** prove training started or that tracking is affected |
| `TRAINING` | Training in progress (as named) | A training state is recorded | Does **not** prove when it will finish |
| `READY` | Model recorded as ready | The field says ready | Does **not** prove behavior analytics are populated or that the model is used in risk |
| `FAILED` | Last attempt failed | The dashboard shows `BEHAVIOR_MODEL_FAILED` | The exact cause is only available from `behaviorModelLastError` (not exposed on the Behavior page); do not invent a cause |

**Never say** "the model is training because tracking is enabled", "training
usually takes X minutes", or "the model retrains automatically". None of these
is established by the inspected source.

---

## 8. Reading Behavior Statistics

### 8.1 Where the numbers come from

**Verified.**

- Every number on the Behavior Analytics page is computed by the Backend from
  the daily aggregate tables `BehaviorDailyStat`, `BehaviorPageStat`,
  `BehaviorTransitionStat`, and `BehaviorClickStat`, filtered by `serverId` and
  a UTC day range.
- Rows exist only for days that received accepted batches. **Days with no data
  are not zero-filled**; trend rows are returned only for days that exist in
  the table (the UI states this: "Days with no recorded activity are omitted by
  the backend (not zero-filled)").
- Aggregates come only from sessions that the Gateway considered eligible:
  tracking enabled, path not excluded, visitor sampled in, final decision
  `ALLOW`, not a simulation, finite behavior score, and behavior score below the
  analytics exclusion threshold (default 0.8). Blocked, challenged, rate-limited,
  and simulation traffic therefore does **not** appear in these statistics.
  **Verified.**
- Data arrives with delay: the Gateway flushes every 45 s (±15 s jitter), and
  the Backend updates `behaviorLastSeenAt` at most once per 60 s. Expect
  minutes of delay, not real-time numbers. **Verified** (no fixed "refresh
  interval" exists for the page itself; the page loads on mount and on
  Refresh/filter changes).
- The Behavior page has translations only in the `ar` and `en` locale files;
  `de` and `zh` locale folders contain `reports.json` but **no
  `behavior.json`**. **Verified.**

### 8.2 Range, filters, and limits

**Verified** from `BehaviorAnalyticsPage.tsx`, `useBehaviorData.ts`,
`behaviorService.ts`, and `behavior.schema.ts`.

| Control | Values | Notes |
|---|---|---|
| Date presets | Last 7 Days, Last 30 Days, Last 90 Days, Custom Range | Default range is the last 30 days ending today (UTC) |
| Custom range | `startDate`, `endDate` (UTC days) | Start must not be after end; range difference cannot exceed **90 days** (`BEHAVIOR_MAX_DATE_RANGE_DAYS = 90`); errors: `INVALID_DATE_RANGE`, `DATE_RANGE_TOO_LARGE` |
| Path filter | Free text (e.g. `/products`) | Case-insensitive **substring** match (`ILIKE %value%`); applies to page path, click path, and either source or destination path for flows; UI debounces 350 ms |
| Top N limit | 10, 20, 50, 100 | Default **20**, maximum **100**; applies to pages, flows, and clicks lists |
| Pages sort | Page Views, Avg Dwell, Max Dwell, Exit Count, Exit Rate, Scroll Depth, Long Pauses; asc/desc | Applies to the Popular Pages tab only; Longest Dwell is always sorted by average dwell; Exit Pages has its own sort (exit count or exit rate) |
| Flows sort | Highest first / Lowest first | By transition count |
| Clicks sort | Total Clicks / Rage Clicks | asc/desc |
| Trend sort | Oldest first / Newest first | By day |
| Server selector | One server at a time | No cross-server aggregate; requires `behavior:view` |

**Period label.** The KPI area shows "UTC Period: {start} → {end} ({days}
days)". All days are UTC calendar days. **Verified.**

### 8.3 Summary KPIs (`GET /behavior/servers/:serverId/summary`)

Eight KPI cards. **All formulas Verified** from `querySummary` and
`toPageMetric`/`queryDailyTrend` in `behavior.service.ts`.

| UI label | Field | Unit | Formula / source | High value means | Low / zero means | Interpretation limits |
|---|---|---|---|---|---|---|
| Total Visits | `visitCount` | count | Sum of daily `visitCount` | More tracked sessions | No tracked sessions in range | Counts **tracked, sampled, ALLOW** sessions only; bots that do not execute JavaScript contribute nothing |
| Page Views | `pageViewCount` | count | Sum of daily `pageViewCount` | More pages viewed per session or more traffic | No page views recorded | Includes SPA route views emitted by the tracker |
| Daily Unique Visitors Sum | `sumOfDailyUniqueVisitors` | count | Sum of daily `uniqueVisitorCount` | More daily unique visitors across days | No tracked visitors | **This is a sum of per-day unique counts, not a distinct count for the period.** A visitor returning on 3 days counts 3 times. The UI hint says exactly this ("Sum of daily unique visitors across days") |
| Avg Session Duration | `avgSessionDurationMs` | milliseconds | `round(totalSessionDurationMs / sessionDurationCount)`, `0` if no timed sessions | Longer sessions | No timed sessions | Only sessions that reported a duration count; the card hint shows "{N} timed sessions" |
| Bounce Rate | `bounceRatePercent` | % (1 decimal in UI) | `round2(bounceCount / visitCount × 100)`, `0` if no visits | More single-page/quick-exit sessions | No bounced visits recorded | Depends on how the tracker classifies a bounce; only tracked sessions |
| Returning Visits | `returningVisitCount` | count | Sum of daily `returningVisitCount` | More visits from returning visitors | No returning visits recorded | Tracker-side classification; not a distinct-visitor count |
| Returning Visit Rate | `returningVisitPercent` | % (1 decimal in UI) | `round2(returningVisitCount / visitCount × 100)`, `0` if no visits | Higher share of returning visits | None recorded | — |
| Total Session Duration | `totalSessionDurationMs` | milliseconds (formatted as s / m s / h m) | Sum of daily `totalSessionDurationMs` | More total engaged time | No timed sessions | — |

**Not displayed.** The API also returns `returningVisitorPercent: null` and
`returningVisitorPercentSupported: false`. The UI deliberately does **not**
display a returning-visitor percentage. **Verified** (the component header
states it). Do not invent a "returning visitor rate" from this field.

**Not displayed.** The summary API does not return a "unique visitors for the
period" metric. If a customer asks for total unique visitors, explain that the
product shows the **Daily Unique Visitors Sum** and explain its limitation.

### 8.4 Traffic Trend (`GET /behavior/servers/:serverId/trend`)

**Verified.**

- One row per day that has a `BehaviorDailyStat` row, ordered by day (asc or
  desc). Maximum 91 rows (`BEHAVIOR_MAX_DATE_RANGE_DAYS + 1`).
- The chart lets the user switch between six metrics **without changing the
  request**: Visits (`visitCount`), Page Views (`pageViewCount`), Unique
  Visitors (`uniqueVisitorCount` — the per-day value), Bounce Rate %
  (`bounceRatePercent`), Returning Visits (`returningVisitCount`), Avg Duration
  (`avgSessionDurationMs`).
- Per-day formulas are identical to the summary formulas applied to a single
  day: `avgSessionDurationMs = round(totalSessionDurationMs /
  sessionDurationCount)`, `bounceRatePercent = round2(bounceCount / visitCount ×
  100)`, `returningVisitPercent = round2(returningVisitCount / visitCount ×
  100)`.
- Missing days are omitted, not zero-filled. A gap in the chart means "no row
  received for that day", which may mean no traffic, tracking disabled, or
  excluded paths — not necessarily zero visitors.

### 8.5 Pages Analytics (`GET /behavior/servers/:serverId/pages`)

Three independent lists returned in one response: `popularPages`,
`longestDwellPages`, `exitPages`. **Verified.**

**Per-page metric fields (shared shape):**

| Field | Unit | Formula | Notes |
|---|---|---|---|
| `path` | string | Sanitized path | No query string/fragment; PII-like segments replaced with `:uuid`, `:date`, `:email`, `:id`, `:token`; overflow `/overflow` |
| `pageViews` | count | Sum of `pageViews` | — |
| `totalDwellMs` | ms | Sum of `totalDwellMs` | Not shown as a column; used for averages |
| `avgDwellMs` | ms | `round(totalDwellMs / pageViews)`, `0` if no views | Shown as "Avg Dwell" |
| `maxDwellMs` | ms | Maximum of `maxDwellMs` | Shown as "Max Dwell" |
| `entryCount` | count | Sum of `entryCount` | Shown as "Entries" |
| `exitCount` | count | Sum of `exitCount` | Shown as "Exits" |
| `exitRatePercent` | % | `round2(exitCount / pageViews × 100)`, `0` if no views | Shown as "Exit Rate" |
| `avgScrollDepth` | % (0–100) | `round2(totalScrollDepth / scrollSampleCount)`, `0` if no samples | Shown as "Scroll Depth" |
| `scrollSampleCount` | count | Sum of scroll samples | Not shown as a column |
| `longPauseCount` | count | Sum of long pauses | Shown as "Long Pauses" |

**List behavior:**

- **Popular Pages** — grouped by path across the range, ordered by the selected
  sort (default `pageViews` desc). Sort options: `pageViews`, `avgDwellMs`,
  `maxDwellMs`, `exitCount`, `exitRate`, `avgScrollDepth`, `longPauseCount`.
- **Longest Dwell** — ordered by average dwell time descending (backend
  default), restricted to paths with `pageViews > 0`. The UI note says "Sorted
  by average dwell time (backend default)".
- **Exit Pages** — only paths with `exitCount > 0`. Default sort is exit count
  descending; the API also supports sorting by `exitRate`.
- **Limit** applies to each list (default 20, max 100).

**Interpretation cautions:**

- "Exit rate" here is `exits ÷ page views` for that page — it is **not** the
  bounce rate of the whole site and not a probability that a visitor leaves.
- "Scroll Depth" is the average of reported scroll percentages, which is
  sampled (200 ms throttle) and only present for tracked sessions.
- "Long Pauses" counts inactivity pauses (30 s without activity produces a
  heartbeat with `longPause: true`). A high value is not by itself evidence of a
  bot.
- Entries and exits are per-page counters; they do not have to sum to the visit
  count.

### 8.6 User Navigation Flow (`GET /behavior/servers/:serverId/flows`)

**Verified.**

- Grouped by `(sourcePath, destinationPath)`; `transitionCount` is the sum of
  transitions in the range; ordered by count (highest or lowest first); limit
  applies (default 20, max 100).
- The path filter matches **either** the source or the destination path.
- A transition is recorded when the visitor moves from one page to another
  within the session (including SPA navigations). Direct visits without a
  previous page do not create a transition row.

### 8.7 User Interactions (`GET /behavior/servers/:serverId/clicks`)

**Verified.**

- Grouped by `(path, elementLabel)`; fields `clickCount` and `rageClickCount`;
  ordered by total clicks (default) or rage clicks; limit applies (default 20,
  max 100).
- `elementLabel` is restricted to the allowlist (`button`, `a`, `summary`,
  `label`, `input:submit`, `input:button`, `input:reset`, `input:checkbox`,
  `input:radio`, `other`, plus `role=` variants). Most clicks may therefore
  appear as `"other"`; that is expected, not a bug.
- Rage clicks are counted by the tracker (3 clicks within 1,000 ms on the same
  element). A high rage-click count means repeated rapid clicking — it is a
  usability signal, and only weak behavioral evidence on its own.

### 8.8 Tracking Management panel

**Verified** from `TrackingManagementPanel.tsx` and `behaviorService.ts`.

| UI element | Meaning | Source |
|---|---|---|
| Status badge | `Receiving Data`, `Loaded (No Data)`, or `No Data Yet` | `GET …/verification` → `state` |
| Policy badge | `Policy: Enabled` / `Policy: Disabled` | `GET …/snippet` → `enabled` |
| Tracking ID | Current server tracking ID | verification/snippet response |
| Last data received | Relative time of `behaviorLastSeenAt`, or "Never" | verification response |
| Honest note | Shown when state is `NOT_LOADED`: "No data received yet (script load cannot be independently confirmed)." | verification response `scriptLoadSignalSupported: false` |
| Tracking Snippet | Expandable panel with the HTML snippet, script URL, copy buttons, install instructions, and active policy config (Setup Mode, Sample Rate %, Collect Mouse, Require Consent, Use sendBeacon, Excluded Paths) | snippet response |
| Rotate Tracking ID | Confirmation modal; on success re-opens the snippet panel | `POST …/rotate-tracking-id` |
| Disabled banner | "Behavior Tracking is currently disabled in your organization Policy. Analytics will remain empty until enabled." with a link to Policies | snippet `enabled: false` |

**Verification state semantics (Verified):**

- `RECEIVING_DATA` — `behaviorLastSeenAt` is set **or** any `BehaviorDailyStat`
  row exists for the server.
- `LOADED_NO_DATA` — **currently unreachable.** The resolver supports it only
  when a script-load timestamp is provided, but the Backend passes
  `scriptLoadedAt: null` and returns `scriptLoadSignalSupported: false` with the
  message "No script-loaded confirmation field or Gateway ping endpoint exists
  yet; LOADED_NO_DATA cannot be distinguished from NOT_LOADED without adding a
  script-load signal."
- `NOT_LOADED` — no last-seen time and no behavior rows.

So in the current product, the badge is effectively either **Receiving Data**
or **No Data Yet**. If a customer asks whether the script loaded on their site,
the honest answer is: Zero Plus cannot confirm script load independently; it can
only confirm whether accepted data has arrived.

### 8.9 What the numbers can and cannot tell you

**Supported conclusions:**

- How many tracked, allowed sessions and page views were recorded in the range,
  per server and per UTC day.
- Which paths were most viewed, where visitors dwell longest, which paths had
  the most exits, and how visitors moved between paths.
- Average dwell, average scroll depth, click and rage-click counts per path and
  coarse element label.
- Whether accepted data has reached the Backend (tracking state, last-seen
  time).

**Not supported conclusions:**

- **Not total website traffic.** Only sessions that run the tracker, pass the
  sampling gate, are not excluded, and end in `ALLOW` are counted. Blocked or
  challenged bots, API traffic, and JavaScript-disabled clients are absent.
- **Not a security decision or a threat verdict.** Analytics counters do not
  appear in any enforcement path.
- **Not distinct visitors for the period.** `sumOfDailyUniqueVisitors` is a sum
  of daily counts.
- **Not real-time.** Expect aggregation and flush delays.
- **Not comparable across different ranges** as if they were equivalent; always
  state the range (UTC start → end, number of days).
- **Not proof of health when zero.** Zero may mean no traffic, tracking
  disabled, sampling 0, excluded paths, snippet missing, or Gateway routing
  broken (Section 11).

---

## 9. Behavior Score and Security Decisions

This section traces the score through the **complete** path, as required, and
records every point where source paths disagree. The effective end-to-end
classification is summarised in 9.3.

### 9.1 What the behavior score is

**Verified.**

- The pipeline produces `signals.score` ∈ [0, 1] and `signals.confidence` ∈
  [0, 1], plus `strongEvidence`, `routerEligibleEvidence`, evidence codes, and a
  group breakdown.
- The score is a **rules-based** assessment built from four groups with
  provisional weights: `navigationTiming` 35, `interaction` 30,
  `scrollProgression` 25, `sessionConsistency` 10. Each group's score is the
  equal-weighted mean of its scorable metrics with weight redistribution.
- Confidence thresholds (`thresholds.ts`, all marked **provisional**):
  `minimumForEvaluation` 0.5, `minimumToFlagSuspicious` 0.65,
  `minimumToEscalate` 0.8, `minimumForDecisiveAction` 0.9, `maximum` 1.
- **Decisive evidence** requires ≥ 3 independent groups at ≥ 0.8 of their own
  weight, ≥ 25 observed events, ≥ 5 observed page requests, confidence ≥ 0.9,
  no contradicting strong human signal, and participation of the lowest-weight
  group.
- A score is **not** a probability that the visitor is a bot, and it is not an
  accuracy percentage. It is a bounded heuristic score; confidence expresses how
  much evidence was available, not the probability of correctness.

### 9.2 End-to-end trace through the request path

**Verified** step by step in `gateway/src/app.ts`, `gateway/src/risk/signalsCollector.ts`,
and `gateway/src/core/risk.engine.ts` unless noted.

1. **Before risk calculation.** In the live path (step 10), `await
   ensureBehaviorAnalysis(ctx, request, backendPolicy)` runs immediately before
   `assessRequest`. In the `MONITOR_ONLY` shadow path it runs inside the
   background task before the shadow `assessRequest`. The same function is
   therefore executed once per request, before the AI request is built and
   before the risk score is computed.
2. **Eligibility.** `ensureBehaviorAnalysis` returns early unless:
   `config.tracking.operational` is true; the server id and organization id are
   known; the resolved policy enables tracking; the path is **not** excluded
   (exact match); and the session is included by sampling. Sampling uses the
   session hash: `rate >= 100` includes everyone, `rate > 0` includes the
   visitor when `parseInt(sessionId.slice(0, 8), 16) % 100 < rate`, otherwise
   excluded.
3. **Pipeline.** `runBehaviorPipeline` runs with a 15 ms budget (outer timeout
   15 + 60 ms). It stores its outcome in `ctx.behaviorPipelineResult`. It never
   throws; failures become `null`.
4. **Collector.** Inside `assessRequest`, `collectRiskSignals(toCollectorContext(ctx, request))`
   calls `collectBehaviorSignal(ctx)`. The collector is a pure reader: it never
   triggers the pipeline.
   - If behavior is not eligible: `signal: undefined` (no behavior component at
     all).
   - If eligible but the outcome is not `valid`, or score/confidence is not
     finite: `signal: null` (eligible, no usable data).
   - If valid: `signal: { score, confidence }`, each clamped to [0, 1].
5. **Risk engine.** `calculateRisk` first computes the original five components
   with weights that sum to 100: `badIp` 15, `highRequestRate` 25, `aiAnomaly`
   30, `suspiciousFingerprint` 10, `priorHistory` 20. Then:
   - `signals.behavior === undefined` → **no behavior component**; the five
     components stand alone.
   - `signals.behavior === null` → a behavior component with `weight: 15`,
     `contribution: 0`, `triggered: false`, `unavailable: true`.
   - object → `contribution = Math.round(15 × score × confidence)`; the
     component is `triggered` when contribution > 0; the contribution is added
     to the total.
   - Final score: `Math.min(100, Math.max(0, total))`. **Maximum behavior
     contribution: 15 points.**
6. **Route and policy.** The risk score then flows through the normal path:
   `routeSuspicion({ riskScore, isBlacklisted, policy })` selects a route using
   `RISK_BANDS` (`silentMax` 30, `throttleMax` 60, `advancedMax` 80), and the
   policy engine applies organization thresholds. **The behavior score has no
   direct route parameter and never sets a decision by itself**; it acts only
   through the risk score.
7. **AI request.** `collectAiBuild` attaches `behaviorData` produced by
   `buildBehaviorDataForAi`: 31 features in `BEHAVIOR_FEATURE_ORDER` order,
   neutral fill for missing features, `null` when zero observations exist, plus
   `confidence`, `batchNumber` (from `sanitizedBatch.seq`), `featureVersion`
   (schema version 1), and `deviceType`.
8. **AI response handling — parsed but not applied.** The Gateway parses an
   optional AI `behavior` block (`score`, `available`, `feature_version`,
   `status`) into `AiAnalyzeResult.behaviorScore` and `AiAnalyzeResult.behavior`.
   A score is treated as unusable when it is non-finite, out of [0, 1],
   explicitly `available: false`, or its `feature_version` differs from schema
   version 1. **However, no runtime consumer of `result.behaviorScore` was found
   in the inspected Gateway, and `fuseBehaviorScore` (60% rules + 40% AI) is
   defined and exported in `risk.engine.ts` with no runtime caller** (only its
   definition and export appear; unit tests exercise it). Effective behaviour:
   the AI-supplied behavior score is **not** merged into the risk score in the
   inspected code. **Partially Implemented.**
9. **Forced advanced challenge — defined but not wired.** `routeSuspicion`
   contains a step (2) that calls `isBehaviorChallengeEligible(input)` after the
   blacklist check and before `forceRoute`. The eligibility function requires:
   `behaviorTrackingEnabled === true`, not allowlisted, not blacklisted, no
   recent successful challenge, `behaviorStrongEvidence === true`, and a finite
   `behaviorConfidence ≥ 0.8`. If all hold, it forces the route
   `advanced_fingerprint_check` with reason `behavior_strong_evidence`
   regardless of the risk score. **Both runtime call sites in `app.ts` pass only
   `{ riskScore, isBlacklisted, policy }`** — none of the behavior fields is
   supplied. Consequently `isBehaviorChallengeEligible` always returns false at
   runtime, and this escalation path is currently inert. **Partially
   Implemented** (logic + unit tests exist; live wiring absent).
10. **Post-decision.** In `onResponse`, similarity commit and analytics
    submission run (analytics only for final `ALLOW`, non-simulation, finite
    score, not decisive-excluded). Neither can change the decision.
11. **Event log.** When tracking is enabled and behavior data exists,
    `buildBehaviorDetails` adds a bounded `behavior` object to
    `SecurityEvent.reasonDetails`: `state`, `score`, `confidence`,
    `batchNumber`, `contribution`, `evidenceCodes` (bounded), and group
    breakdown. Raw behavior payloads are never logged. **Verified.**

### 9.3 Effective end-to-end classification

| Path | Effective status | Evidence |
|---|---|---|
| Behavior analytics (dashboard counters) | **Verified** | Aggregation → ingest → eight endpoints → UI |
| Behavior score contributes to risk | **Verified** | `collectBehaviorSignal` → `buildRiskSignals` → `calculateRisk` behavior component (max 15) |
| Behavior influence on final decision | **Verified, indirect** | Only through the risk score → `routeSuspicion` bands → policy thresholds; never a direct decision |
| Behavior score changes the pipeline decision | **Not implemented** | The pipeline is observational and returns no decision; `runBehaviorPipeline` never alters ALLOW/CHALLENGE/RATE_LIMIT/BLOCK |
| Behavior creates identity or ban | **Not implemented** | Source comment and code: behavior creates no identity and no ban |
| Behavior strong evidence → forced advanced challenge | **Partially Implemented** | Function and router branch exist and are unit-tested; no runtime caller supplies the required fields |
| AI behavior score fused into risk (60/40) | **Partially Implemented** | `fuseBehaviorScore` exists; AI behavior block is parsed; no runtime consumer found |
| Behavior data sent to AI Service | **Verified** (Gateway send) | `collectAiBuild` → `behaviorData` |
| Behavior data in reports | **Unavailable** | No reference in the Reports module; `includesBehaviorData` never written |

### 9.4 Recorded discrepancies (do not silently resolve)

1. **`product.md` states that behavioral intelligence is "purely observational
   and never changes a security decision".** The inspected implementation
   confirms the *pipeline* is observational, but the extracted signal adds up to
   15 risk points, so it **can** influence a decision indirectly through the
   risk score. Effective description for customers: "Behavior analysis never
   blocks or challenges a visitor by itself; it can contribute up to 15 points
   to the risk score, which the normal policy then evaluates." This document
   records the tension rather than overriding `product.md`.
2. **`concepts.md` §10.10 presents behavior-driven escalation to an advanced
   challenge as verified behaviour.** The function and router branch exist and
   are unit-tested, but the live call sites do not pass the behavior fields, so
   the branch cannot fire in the inspected runtime. Classify as **Partially
   Implemented** until wiring is confirmed.
3. **`concepts.md` §10.6 states `fuseBehaviorScore` combines rules 60% + AI
   40%.** The helper exists, but no runtime caller was found. The effective
   behavior contribution uses the rule-based pipeline score only.
4. **Excluded-path matching differs by layer.** Gateway:
   `isBehaviorPathExcluded` uses **exact string equality**. Backend ingest:
   `isPathExcluded` uses **prefix** matching (`/admin` excludes `/admin` and
   `/admin/...`). `concepts.md` §10.4 describes the Gateway behaviour (exact).
   Effect: for an excluded `/admin`, the Gateway still runs the pipeline on
   `/admin/users`, while the Backend drops that path's rows at ingest. The
   customer-visible outcome is consistent for stored analytics, but the pipeline
   still processes the path. **Verified discrepancy.**

### 9.5 How to explain the score to customers

- "The behavior score is a 0–1 heuristic that summarises how human-like the
  visitor's interaction pattern looks. It is not a probability and not an
  accuracy figure."
- "Confidence says how much evidence was available. A high score with low
  confidence contributes very little to risk."
- "When tracking is enabled and a valid signal exists, the score can add up to
  15 points to the request's risk score (out of 100). The organization's policy
  then decides what that risk score means."
- "Behavior analysis does not block, challenge, or ban anyone by itself."
- "The forced advanced-challenge path for strong behavior evidence exists in the
  code but is not currently wired into the live request path, so do not tell
  customers it is active."

---

## 10. Shadow Mode and Active Mode

**Finding: the behavior implementation has no behavior-specific "Shadow Mode" or
"Active Mode".** No such mode flag, setting, API, or UI control exists in the
inspected behavior modules, Behavior page, Policy fields, or Prisma models.
**Verified absence in inspected sources.** Do not tell customers that behavior
tracking can be run "in shadow mode" or switched between "shadow" and "active"
modes.

The nearest real concepts, and why they are **not** behavior modes:

| Concept | What it actually is | Why it is not a behavior mode |
|---|---|---|
| `enableBehaviorTracking` (Policy) | On/off switch for collection and analysis | There is only enabled/disabled, not shadow vs active |
| Gateway `config.tracking.operational` | Global operational kill switch (env) | Infrastructure switch, not a per-customer mode |
| Server `MONITOR_ONLY` mode | Gateway monitors and forwards without blocking; assessment runs in a background shadow task that logs `MONITOR` events with `shadow: true` and `wouldDo` details | It is a Gateway/policy enforcement mode for the whole server. Behavior analysis runs in that shadow task, but the behavior module itself has no mode. In `MONITOR_ONLY`, the final decision is `MONITOR`, so behavior **analytics** are not submitted (analytics require final `ALLOW`) |
| Behavior pipeline "observational" design | The pipeline never changes a decision | This is always true; it is not a selectable mode |
| `behaviorModelStatus` | Model provisioning/training state | Lifecycle status, not an activation mode; not displayed on the Behavior page |
| Simulation runs | Simulation traffic can pass through the Gateway | Simulation submissions are explicitly excluded from behavior analytics (`simulation` flag) |

**If a customer asks "Can I enable behavior tracking in shadow mode first?"**
Answer: there is no behavior-specific shadow mode. Tracking is either enabled
or disabled. If they want to observe without enforcement, that is a property of
their server's `MONITOR_ONLY` setting (a separate Gateway mode documented in
`product.md` and `pages.md`), not of behavior tracking; and in `MONITOR_ONLY`
mode the Behavior Analytics page will not receive analytics for those requests
because analytics require final `ALLOW`.

---

## 11. Empty, Missing, or Delayed Statistics

**Verified causes** (each is supported by inspected code; none is invented).
When a customer reports empty or zero behavior data, check in this order.

### 11.1 Nothing has ever arrived (state `NOT_LOADED`, "No Data Yet")

| # | Possible cause | Evidence | What to check |
|---|---|---|---|
| 1 | Tracking disabled in the organization Policy | `enableBehaviorTracking` default `false`; Gateway skips; Backend ingest returns 403 | Tracking Management badge "Policy: Disabled" and the amber banner with the link to Policies |
| 2 | Gateway operational switch off | `BEHAVIOR_TRACKING_ENABLED` false or `BEHAVIOR_TRACKING_SECRET` shorter than 32 chars → `config.tracking.operational = false` | Requires operator verification; not visible in the dashboard |
| 3 | Snippet not installed, or installed outside `</head>`, or on a site not served through the Gateway | Tracker only runs where the snippet is loaded and only sends via same-origin requests to the Gateway | Customer confirms the snippet is on the live pages and DNS points to the Gateway |
| 4 | Script URL not configured on the Backend | Snippet endpoint returns **503** `TRACKER_SCRIPT_URL_NOT_CONFIGURED` | UI shows "Tracking script service is unavailable (BEHAVIOR_TRACKER_SCRIPT_URL is not configured)" |
| 5 | Tracking ID rotated and snippet not updated | Script route resolves server by current `trackingId` only | Compare the `data-tracking-id` in the installed snippet with the Tracking ID shown in the panel |
| 6 | Sampling excludes all visitors | `behaviorSampleRate = 0` (Gateway default when no policy payload exists) or visitor not in sample | Check Policy sample rate; the UI shows Sample Rate % |
| 7 | Path excluded | `behaviorExcludedPaths` exact match at Gateway | Check the Excluded Paths list in the snippet panel |
| 8 | Consent required but never granted | `behaviorRequireConsent = true` and neither `cfg.consentGranted` nor `window.__ZP_BEHAVIOR_CONSENT__` is set | Check Policy and the website's consent wiring |
| 9 | Browser blocks tracking | Do Not Track or Global Privacy Control enabled in the visitor's browser | Expected privacy behaviour, not a fault |
| 10 | Cookie not persisted | First-party cookies blocked or cleared; tracker cookie exceeds 3,800 bytes and is dropped | Check browser settings; test with a normal browser profile |
| 11 | Gateway routing / Agent tunnel broken | Script and cookie requests never reach the Gateway | Check server status, DNS, and (for `GUARD`) tunnel state |
| 12 | Script route rate-limited or IP blocked | Script route 60/min; `checkBan` applies | Check event logs for blocks affecting the customer's own test IP |
| 13 | No valid traffic yet | No visits since enabling | Visit the site yourself through the Gateway and wait a few minutes |

### 11.2 Data exists but a chart or list is empty

| Possible cause | Evidence | What to check |
|---|---|---|
| Date range or UTC day boundary | Ranges are UTC calendar days; default last 30 days | Widen the range (max 90 days); remember UTC midnight boundaries |
| Path filter excludes everything | Case-insensitive substring match on path (or source/destination for flows) | Clear the path filter |
| All traffic was not `ALLOW` | Analytics accept final `ALLOW` only | Compare with the Security Events page; blocked/challenged traffic is intentionally absent |
| Behavior score at or above 0.8 | Sessions at or above the analytics exclusion threshold (default 0.8) are excluded | This is expected; do not describe it as a bug |
| Server in `MONITOR_ONLY` | Final decision `MONITOR`, analytics require `ALLOW` | Explain the mode; not a behavior fault |
| Selected tab has no qualifying rows | Longest Dwell requires `pageViews > 0`; Exit Pages requires `exitCount > 0`; Clicks require clicks; Flows require a transition | Switch tabs / check other panels |
| Server has no data for the chosen limit/sort | Top N limit (10/20/50/100) truncates the list | Increase the limit |

### 11.3 Data arrives late

- The Gateway sender flushes every **45 s ± 15 s jitter**; the Backend updates
  `behaviorLastSeenAt` at most once per **60 s**. The page does not poll; it
  loads on mount and on Refresh/filter changes. **Verified.**
- No fixed "data refresh interval" or "pipeline latency" guarantee exists beyond
  these constants. Do not promise a specific number of seconds.

### 11.4 States that are not what they seem

- **`LOADED_NO_DATA`** is defined but **unreachable** today: no script-load
  signal exists (`scriptLoadSignalSupported: false`). A customer whose script
  loads but sends nothing will see **No Data Yet**, not "Loaded (No Data)".
  **Verified.**
- **Model status is not a cause.** `behaviorModelStatus` (`NONE`/`PENDING`/
  `TRAINING`/`READY`/`FAILED`) is not read by the analytics queries and is not
  displayed on the Behavior page. "Pending/Training/Failed model" must not be
  given as the reason for empty statistics; the dashboard's attention item
  `BEHAVIOR_MODEL_FAILED` is a separate warning. **Verified.**
- **"Unavailable model"** as a behavior-analytics state does not exist in the
  inspected Behavior page. **Unavailable** as a customer-visible state.
- **Zero values are not proof of health.** Zero can mean any cause in 11.1 or
  11.2.

---

## 12. Limitations and Important Notes

### 12.1 Confirmed limitations (Verified)

1. **Analytics cover only `ALLOW` sessions** that were tracked, sampled, not
   excluded, not simulated, and whose behavior score is below 0.8. Blocked and
   challenged traffic is absent by design.
2. **No period-level unique visitor metric.** `sumOfDailyUniqueVisitors` is a
   sum of daily uniques; `returningVisitorPercent` is `null` and not displayed.
3. **No cross-server aggregation.** Every endpoint is per `serverId`.
4. **Maximum range 90 days** (`BEHAVIOR_MAX_DATE_RANGE_DAYS`), default 30 days;
   trend returns at most 91 rows; list limits default 20, max 100.
5. **Missing days are omitted, not zero-filled.**
6. **Element labels are coarse.** Only allowlisted tag categories or `"other"`;
   visible text is never collected.
7. **Paths are sanitized.** Query strings/fragments removed; PII-like segments
   tokenized; overflow to `/overflow` (Gateway) or `/other` (aggregation).
8. **Script-load confirmation does not exist.** `LOADED_NO_DATA` is unreachable;
   `scriptLoadSignalSupported: false`.
9. **No consent-management feature.** Only a fail-closed client-side gate; no
   consent API, record, or UI.
10. **The shipped tracker does not use `/_zp/behavior/submit` or `sendBeacon`.**
    Delivery is via the `__zp_tid` cookie; `behaviorUseBeacon` has no verified
    runtime effect.
11. **Behavior thresholds are provisional** (calibration step 61). Do not
    describe them as tuned or validated.
12. **The behavior model lifecycle is not wired end-to-end.** No writer for
    `behaviorModelStatus` was found in the inspected Backend/Gateway; the
    Behavior page does not display it.
13. **Behavior-driven forced escalation is not wired** into the runtime
    `routeSuspicion` call sites.
14. **AI behavior score fusion is not wired** (`fuseBehaviorScore` has no
    runtime caller).
15. **Reports do not include behavior data.**
16. **Behavior page translations exist only for Arabic and English** (`ar`,
    `en`); `de` and `zh` locale folders have no `behavior.json`.
17. **Excluded-path matching differs between Gateway (exact) and Backend ingest
    (prefix).**
18. **Sample-rate defaults differ:** Gateway default `0` when no policy payload
    exists; Backend/Prisma default `1.0` (displayed as "1%" in the snippet
    config). With a Backend-created default policy, the effective sample rate is
    1%. **Verified** (schema + gateway settings; also recorded in
    `concepts.md` §10.3).
19. **Tracking ID rotation invalidates old snippets immediately.** No grace
    period exists.
20. **Retention default 30 days**, daily sweeper, batch size 500; disabling
    tracking does not delete existing rows.

### 12.2 Unverified areas (do not present as facts)

- **AI Service behavior model**: how features are used, whether an AI behavior
  score is produced, whether the organization behavior model is trained or
  served, and who writes `behaviorModelStatus`. (AI Service was not inspected.)
- **Exact similarity computation** in `similarity.ts` (evidence codes were
  verified; the similarity formula was not reproduced).
- **Retention bounds enforced by the Backend Policy API** (Gateway bounds
  1–365 were verified).
- **Backend validation of `behaviorSampleRate`** (integer vs fractional) — the
  Gateway accepts any finite number 0–100; `concepts.md` §10.3 records that the
  Backend validates it as an integer.
- **Whether any other component consumes `AiAnalyzeResult.behaviorScore`**
  outside the inspected Gateway files.
- **How the `x-zp-tracking-id` header is consumed** by the Gateway beyond the
  submit route (the tracker injects it; the exact server-side read was not
  fully traced).
- **The precise lifetime of every Redis aggregation key** beyond the documented
  dedup TTL (`max(7 days, retention)`).
- **Whether `deviceType` in the AI payload is derived from the user agent** or
  from the batch.

### 12.3 Important wording rules

- Never say "Zero Plus records mouse movements, keystrokes, or what visitors
  type." Mouse sampling exists only when `behaviorCollectMouse = true` and is
  throttled summary data; keystrokes and input values are never read.
- Never say "behavior tracking blocks bots." The pipeline never decides; the
  score contributes to risk.
- Never say "the behavior model is ready/training" unless the organization's
  actual `behaviorModelStatus` was read from an authoritative source, and even
  then do not claim it changes analytics or risk.
- Never promise "real-time" statistics; state the flush window.
- Never claim legal compliance or automatic consent.

---

## 13. Customer FAQs

**Q: What does Behavior Tracking do?**
A: It adds an optional first-party script to your site. The script records
interaction summaries (page views, transitions, clicks, scroll depth, dwell
time, pauses), the Zero Plus Gateway evaluates whether they look human, the
result can add up to 15 points to the request's risk score, and aggregated
statistics appear on the Behavior Analytics page. **Verified.**

**Q: Does it require a tracking script?**
A: Yes. Tracking requires the snippet from the Behavior page (permission
`behavior:snippet`) to be installed before `</head>` on the site served through
the Gateway, plus `enableBehaviorTracking = true` in the Policy. **Verified.**

**Q: What information does it collect?**
A: Page paths (without query strings or fragments), dwell time, scroll
percentage, page transitions, click counts per allowlisted element category,
rage-click counts, inactivity pauses, and optional throttled mouse-movement
samples when `behaviorCollectMouse` is enabled. The Gateway also uses its own
page-request timing for the session. **Verified.**

**Q: Does it collect what visitors type, passwords, or page text?**
A: No. The tracker never reads input values, visible text, `aria-label`,
`title`, `placeholder`, or keyboard keys. **Verified.**

**Q: Is it anonymous?**
A: It avoids reading content and strips query strings and PII-like path
segments, but it is still session-level telemetry about visitors, and it uses a
first-party cookie. Do not call it "completely anonymous". **Verified.**

**Q: How do I turn it on?**
A: (1) Enable Behavior Tracking in Policies; (2) make sure the Backend has
`BEHAVIOR_TRACKER_SCRIPT_URL` configured and the Gateway operational switch is
on; (3) copy the snippet from Behavior → Tracking Management and paste it before
`</head>`; (4) confirm traffic flows through the Gateway (and, for `GUARD`, that
the Agent tunnel is connected). **Verified.**

**Q: How do I turn it off?**
A: Set `enableBehaviorTracking = false` in the Policy. The Gateway stops
processing behavior, deletes the `__zp_tid` cookie on responses, and the Backend
rejects new batches. Existing aggregates remain until retention removes them.
Remove the snippet from your site if you no longer want the script loaded.
**Verified.**

**Q: Does it require consent?**
A: There is a Policy flag `behaviorRequireConsent` (default off). When on, the
tracker stays off until your site signals consent through
`window.__ZP_BEHAVIOR_CONSENT__` (or the config flag). Zero Plus does not provide
a consent banner, does not record consent, and does not determine whether your
legal obligations are met. **Verified.**

**Q: Why is my Behavior page empty even though tracking is enabled?**
A: Common verified causes: snippet not installed or wrong tracking ID after a
rotation; site not routed through the Gateway; sampling rate 0 or visitor not
sampled; excluded path; consent required but not granted; DNT/GPC; all traffic
blocked or challenged (analytics only include `ALLOW`); behavior score ≥ 0.8;
or data simply not flushed yet (sender flushes every 45 s ± 15 s, and the
Backend updates last-seen at most once per minute). See Section 11.

**Q: Why does "Daily Unique Visitors Sum" look higher than my visitor count?**
A: It is the sum of each day's unique visitors, not a distinct count over the
period. A visitor who returns on three days is counted three times. The UI hint
says this. **Verified.**

**Q: What does "No Data Yet" mean? Does it mean the script is not installed?**
A: It means no accepted data has arrived. It does not distinguish "script not
installed" from "script loaded but sent nothing", because no script-load signal
exists. **Verified.**

**Q: Can I see if the script loaded?**
A: Not independently today. The product can only confirm whether data has been
received (`Receiving Data`) or not (`No Data Yet`). **Verified.**

**Q: What happens if I rotate the Tracking ID?**
A: The old snippet immediately stops sending accepted telemetry. Copy the new
snippet and update your site. **Verified.**

**Q: Does behavior analysis block or challenge visitors?**
A: No. The pipeline never changes a decision. When tracking is enabled and a
valid signal exists, the behavior score can add up to 15 points to the risk
score; the normal policy then decides. A forced advanced-challenge path for
strong behavior evidence exists in code but is not currently wired into the live
request path. **Verified.**

**Q: Is there a "shadow mode" for behavior tracking?**
A: No. Behavior tracking is enabled or disabled; there is no behavior-specific
shadow/active mode. `MONITOR_ONLY` is a separate server mode, and in that mode
behavior analytics are not collected because analytics require an `ALLOW`
decision. **Verified.**

**Q: Do reports include behavior data?**
A: No. The Reports module does not read behavior tables or behavior scores, and
`Report.includesBehaviorData` is never set. A report will not contain behavior
analytics or the behavior score. **Verified.**

**Q: How long is behavior data kept?**
A: `Policy.behaviorRetentionDays`, default 30 days. A daily sweeper deletes rows
older than the window in batches of 500. **Verified.**

**Q: Why is my click list mostly "other"?**
A: Element labels are restricted to an allowlist of tag categories (`button`,
`a`, `summary`, `label`, input types, plus `role=` variants); anything else is
recorded as `"other"` on purpose, because visible text is never collected.
**Verified.**

**Q: Does the behavior model need to be "READY" for the dashboard to work?**
A: No verified dependency exists. The dashboard queries do not read
`behaviorModelStatus`; the risk contribution uses the rule-based pipeline score;
the AI behavior block is parsed but not applied. Do not tell customers to wait
for model training before expecting statistics. **Verified.**




