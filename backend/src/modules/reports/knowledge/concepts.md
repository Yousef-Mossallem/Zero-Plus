# Zero Plus — Security Concepts Reference

> **Audit status:** Complete.
> **Last completed section:** 15. Source Traceability.
> **Remaining sections:** None.
> **Next action:** None. Document is complete and verified against the permitted sources.

---

## 1. Purpose and Scope

### 1.1 What this document covers

This document explains the **security concepts** Zero Plus uses to decide what happens to an incoming request: the risk score, the thresholds and bands, the five decisions, reputation, challenges, fingerprints, and behavioral signals.

It answers three kinds of question:

1. **What does each concept mean?** — the definition actually implemented, not a marketing description.
2. **How does each concept influence the outcome?** — the exact inputs, weights, thresholds, and comparison operators.
3. **What does each concept NOT establish?** — the limits of what the implementation can be said to prove.

This document is the companion to `policies.md`. `policies.md` documents the **Policy** record — the fields an organization can configure, their validation, and their defaults. This document documents what the Gateway **does** with those values at request time.

### 1.2 Source boundaries used

| Source | What it provided |
|---|---|
| `backend/prisma/schema.prisma` | `Policy`, `SecurityEvent`, `ReputationEntry`, `ChallengeLog`, and the enums `Decision`, `DetectionStage`, `ChallengeType`, `BanStatus`, `IpType` |
| `backend/src/modules/policies/` (reused from the policy audit) | The exact field names and the exact payload the Gateway receives |
| `backend/src/modules/reputation/` | The reputation signal catalog, scoring, bands, ban triggers, and the Gateway lookup/apply contract |
| `backend/src/modules/events/` | The security-event write contract and the accepted decision values |
| `backend/src/modules/behavior/` | The Gateway-facing behavior ingest contract |
| Gateway mandatory files | `app.ts`, `core/risk.engine.ts`, `core/policy.engine.ts`, `detection/suspicion-router.ts`, `behavior/pipeline.ts` |
| Gateway implementation files | 15 additional files, listed in Section 15 |

### 1.3 What this document deliberately does NOT establish

- **Frontend behavior.** No Frontend file was inspected.
- **AI Service internals.** The Gateway's AI client was inspected; the AI Service itself was not. Statements about the AI are limited to the Gateway's contract with it and to how the Gateway treats its responses.
- **Nginx behavior.** The Gateway consumes headers asserted to come from a trusted Nginx edge. How Nginx produces those headers was not inspected.
- **Deployment and infrastructure configuration.** Environment files, Docker files, and deployment configuration were not inspected. Environment variable names appear only where the inspected Gateway source reads them directly.

### 1.4 Confidence labels used throughout

| Label | Meaning |
|---|---|
| **Verified** | Directly established by an inspected source file |
| **Partially Verified** | Some parts established; other parts remain unclear |
| **Conditional** | Applies only under a verified condition |
| **Recommendation** | A proposed explanation or practice — **not** an existing implementation default |
| **Unverified** | Cannot be established within the permitted inspection scope |
| **Not Implemented** | The inspected source establishes the feature is not implemented in that path |

---

## 2. Security Processing Overview

### 2.1 The two systems

Zero Plus security processing involves two services:

- **Backend** — owns the database (Prisma/PostgreSQL), the `Policy` record, the `ReputationEntry` records, and the `SecurityEvent` log.
- **Gateway** — the request-time enforcement point. It receives each visitor request, evaluates it, and either forwards it to the origin or responds itself.

The Gateway holds no policy of its own. It resolves the organization's `Policy` from the Backend, and falls back to its own built-in defaults when a value is missing or malformed.

### 2.2 Request-time stages

For a visitor request, the Gateway performs these stages in order. Every stage below is **Verified** from `gateway/src/app.ts`.

| # | Stage | What it does |
|---|---|---|
| 1 | Server resolution | Resolves the host to an organization and server. A failure produces `502`. A server in `MAINTENANCE` produces `503`. |
| 2 | Identity | Reads first-party identity cookies (`__Host-zp_did`, `__Host-zp_sid`) and issues them when absent. |
| 3 | Ban check | Reads Redis ban records for the device, session, fingerprint, and IP layers. |
| 4 | Clearance check | Verifies the `zp_clearance` cookie if present. |
| 5 | JS challenge response | If the request is a challenge answer (`POST /.well-known/zeroplus/challenge/js`), it is verified here. |
| 6 | Rate limiting | Counts the request against the soft and hard limits and applies rate-limit headers. |
| 7 | Light lane | Static-asset and health requests are forwarded immediately after bans and rate limiting. |
| 8 | `MONITOR_ONLY` | The request is forwarded immediately; analysis runs in the background and is recorded on the event. |
| 9 | Challenge-all fast path | When `challengeAllVisitors` is active, a silent JS challenge is issued before any risk analysis. |
| 10 | Assessment | IP reputation, Backend reputation, and the AI Phase 1 call run; then risk → route → policy → AI merge. |
| 11 | Execution | The final path is executed: forward, rate-limit, challenge, or block. |

### 2.3 Lanes

The Gateway distinguishes two lanes. **Verified.**

- **Light lane** — enabled by `GATEWAY_LIGHT_LANE` (default `true`). Light-lane requests receive **ban checks and rate limiting only**. They do not receive a JS challenge, AI analysis, or IP-reputation analysis. They are forwarded with decision `ALLOW`, or `MONITOR` when the server is in `MONITOR_ONLY` mode.
- **Full lane** — everything in Section 2.2.

### 2.4 The single-challenge rule

The Gateway enforces **one challenge per request**. **Verified.** When the AI recommends an advanced fingerprint check and the Gateway had already planned a JS challenge, the Gateway upgrades the existing challenge path to the advanced one rather than running both. This is stated explicitly in `mergeAiWithGatewayPlan` in `gateway/src/services/ai.client.ts`.

---

## 3. Risk Score

### 3.1 What the risk score is

The risk score is an **integer from 0 to 100** that summarizes how many risk signals were present on a request. It is produced by `calculateRisk` in `gateway/src/core/risk.engine.ts`. **Verified.**

**The risk score is not a probability.** It is not the probability that a visitor is malicious, not a percentage of certainty, and not a calibrated likelihood. A score of 60 does not mean "60% likely to be an attacker". It means the weighted sum of the present signals reached 60 on a 0–100 scale. **Verified** — the engine performs weighted addition and clamping only; no probabilistic model is involved.

### 3.2 The five weighted components

`RISK_WEIGHTS` in `gateway/src/core/risk.engine.ts`. **Verified.**

| Component | Weight | What feeds it |
|---|---|---|
| `badIp` | **15** | IP reputation and network classification |
| `highRequestRate` | **25** | Rate-limit level |
| `aiAnomaly` | **30** | The AI Service anomaly score |
| `suspiciousFingerprint` | **10** | TLS and device fingerprint quality |
| `priorHistory` | **20** | Backend reputation and ban history |
| **Sum of the five** | **100** | |

The engine verifies at load time that these five weights sum to 100 and logs a warning if they do not. **Verified.**

### 3.3 The behavior component — the sixth weight

`BEHAVIOR_WEIGHT = 15` is defined as a **separate constant**, outside `RISK_WEIGHTS`. It is not part of the 100-point sum and is not covered by the load-time check. **Verified.**

**The intended design total is therefore 115 raw points.** The five components total 100; the behavior component adds up to 15 more. This is intentional. It is not a mathematical error, the weights are not meant to be normalized to 100, and the design is not incorrect because the raw weights total 115.

The reason it does not distort the scale is the clamp described in Section 3.5.

### 3.4 How each component contributes

For each of the five components:

```
contribution = Math.round(weight × ratio)      // ratio clamped to [0, 1]
triggered    = contribution > 0
```

**Verified.** Rounding is applied **per component**, not once at the end. The final total is the sum of the already-rounded component contributions, not `Math.round(weight × ratio)` applied to a summed value.

A component with a non-zero ratio below the rounding threshold (for example a ratio of `0.01` on the weight-10 fingerprint component) contributes `0` and is reported as **not triggered**. **Verified.**

### 3.5 The clamp

```
score = Math.min(100, Math.max(0, total))
```

**Verified.** `MAX_RISK_SCORE = 100`. Because of this clamp, the 115 raw maximum can never produce a score above 100. A request that saturates every component — including behavior — produces exactly 100.

The engine also reports `rawWeightedTotal`, the unrounded weighted sum of the five components, separately from the score. **Verified.**

### 3.6 The behavior component's three states

The behavior input is three-state, and the three states behave differently. **Verified.**

| Input | Component present? | Contribution | Added to total? |
|---|---|---|---|
| `undefined` | No | — | No |
| `null` | Yes, marked `unavailable: true` | `0` | **No** |
| `{ score, confidence }` | Yes | `Math.round(15 × score × confidence)` | **Yes** |

A `null` behavior signal means "behavior tracking was in play but produced no usable signal". It is reported in the result as an unavailable component so that the absence is visible, but it adds nothing to the score.

### 3.7 When the AI is unavailable

If the AI anomaly score is missing, non-numeric, or non-finite, the `aiAnomaly` component contributes **0** and the result is flagged `aiUnavailable: true`. **Verified.**

**A missing AI signal lowers the score; it does not raise it.** A request that would have scored 30 from the AI component scores 0 from that component when the AI is unreachable. The Gateway does not substitute a default suspicion value for a missing AI score.

### 3.8 Where each signal comes from

All five derivations below are **Verified** from `gateway/src/risk/signalsCollector.ts` and `gateway/src/core/risk.engine.ts`.

#### `badIp` (weight 15)

Derived by `riskSignalsFromIpReputation`. The boolean is `true` when **any** of these hold:

- the IP reputation layer flagged the address as bad;
- the Backend reputation reports the source as currently banned;
- the Backend reputation reports the source as a known botnet;
- the network risk score is `>= 0.55`.

The ratio is the network risk score clamped to `[0, 1]`.

If the Backend reports the source as **allowlisted**, the component is forced to `badIp: false` with ratio `0` — no matter what the network classification says.

#### `highRequestRate` (weight 25)

Derived by `deriveRateLevel` from the rate-limit result:

| Rate-limit level | Ratio |
|---|---|
| `hard` exceeded | `1` |
| `soft` exceeded | `0.5` |
| neither | `0` |

#### `aiAnomaly` (weight 30)

The AI Service anomaly score, clamped to `[0, 1]`. See Section 3.7 for the unavailable case.

#### `suspiciousFingerprint` (weight 10)

Derived by `deriveSuspiciousFingerprint`. If an explicit suspicion score is supplied it is used directly. Otherwise a **soft heuristic** accumulates points:

| Condition | Added |
|---|---|
| Neither JA4 nor JA3 present | `+0.15` |
| The edge-server token check failed | `+0.35` |
| JA4 or JA3 has an invalid format | `+0.40` |
| Device fingerprint missing while JA3 or JA4 is present | `+0.10` |

The boolean becomes `true` only when the accumulated soft score reaches **`>= 0.35`**. The ratio is the accumulated score, capped at 1.

This is deliberately a **weak-signal** component: a request with no TLS fingerprints at all (`0.15`) does not trigger it.

#### `priorHistory` (weight 20)

Derived by `derivePriorHistory` from the Backend reputation and ban snapshot. If an explicit prior-history score is supplied it is used directly. Otherwise the score is the **maximum** of the following that apply:

| Condition | Score |
|---|---|
| Blacklisted or currently banned | `1.00` |
| Known botnet | `0.95` |
| Ban status is not `NONE` | `0.85` |
| Reputation score `>= 8` | `0.90` |
| Reputation score `>= 5` | `0.55` |
| Reputation score `>= 3` | `0.30` |
| Prior failures `n > 0` | `min(1, 0.25 × n)` |

If the source is allowlisted, the component is forced to `false` with ratio `0`.

#### Allowlist short-circuit

`collectRiskSignals` forces **both** `badIp` and `priorHistory` to zero when the source is allowlisted. **Verified.** Allowlisting does not affect `highRequestRate`, `aiAnomaly`, `suspiciousFingerprint`, or the behavior component.

---

## 4. Risk Thresholds and Bands

### 4.1 The three band boundaries

`RISK_BANDS` in `gateway/src/core/risk.engine.ts` and `ROUTE_BOUNDARIES` in `gateway/src/detection/suspicion-router.ts`. **Verified.**

| Boundary | Value | Meaning |
|---|---|---|
| `silentMax` | **30** | Upper edge of the low band |
| `throttleMax` | **60** | Upper edge of the medium band |
| `advancedMax` | **80** | Upper edge of the high band |

These three values are **hardcoded constants in Gateway source**. They are not Policy fields, they cannot be configured per organization, and they do not vary by server. **Verified.** `assertDefaultBoundaries()` in the suspicion router exists to confirm the router's boundaries still match 30/60/80.

### 4.2 Band assignment — comparison operator

`bandForScore` uses **`<=` (less than or equal to)**. **Verified.**

| Condition | Band |
|---|---|
| `score <= 30` | low |
| `30 < score <= 60` | medium |
| `60 < score <= 80` | high |
| `score > 80` | critical |

**Boundary behavior:** a score of exactly `30` is **low**. Exactly `60` is **medium**. Exactly `80` is **high**. The first critical score is `81`.

### 4.3 Route assignment — same values, same operator

`routeSuspicion` applies the same three boundaries with the same inclusive `<=` operator. **Verified.**

| Condition | Inspection route |
|---|---|
| `score <= 30` | `silent_js_challenge` |
| `30 < score <= 60` | `rate_limit_with_challenge` |
| `60 < score <= 80` | `advanced_fingerprint_check` |
| `score > 80` | `ban` |

**Boundary behavior:** exactly `30` → silent JS challenge. Exactly `60` → rate limit with challenge. Exactly `80` → advanced fingerprint check. `81` and above → ban.

### 4.4 Routes that override the bands

The router checks conditions in a fixed order **before** reaching the band table. **Verified.**

| Order | Condition | Result |
|---|---|---|
| 1 | The source is blacklisted | `ban`, reason `blacklisted` |
| 2 | Behavior strong evidence is present | `advanced_fingerprint_check`, reason `behavior_strong_evidence` |
| 3 | A route was explicitly forced | The forced route, reason `forced_route` |
| 4 | The score is not a finite number | `advanced_fingerprint_check`, reason `invalid_score` |
| 5 | — | The band table in Section 4.3 |

A blacklisted source is banned regardless of score. A **corrupt score is treated as a high-suspicion request, not as a safe one** — the router sends it to the advanced fingerprint check rather than allowing it.

### 4.5 Policy thresholds — a separate, configurable set

The Policy record contributes its own three thresholds, which the Gateway maps onto a `CompanyPolicy`. These are **not** the band boundaries of Section 4.1. **Verified** from `mapBackendPolicyToCompany` in `gateway/src/app.ts`.

| Gateway threshold | Source Policy field | Fallback when missing |
|---|---|---|
| `challengeScore` | `challengeMaxScore` | `31` |
| `temporaryBanScore` | `rateLimitMaxScore` | `81` |
| `permanentBanScore` | `permanentBanScore` | `95` |

The mapping applies two adjustments:

1. `temporaryBanScore = clamp(max(challengeScore + 1, rateLimitMaxScore))`. If the result is not strictly above `challengeScore`, it is set to `min(100, challengeScore + 20)`.
2. `permanentBanScore = clamp(permanentBanScore)`. If it is below `temporaryBanScore`, it is raised to `min(100, temporaryBanScore + 10)`.

**`allowMaxScore` is never read by the Gateway.** **Verified.** It is validated and stored by the Backend, and it is delivered in the Gateway policy payload, but no inspected Gateway code path uses it. A Policy that sets `allowMaxScore` has no observed effect on request-time enforcement.

### 4.6 A verified semantic mismatch

`permanentBanScore` is used at **two different scales** by two different services. **Verified.**

- **Backend** (`reputation.service.ts`): compares it against `ReputationEntry.score`, a **1–10** reputation scale. The default is `9`.
- **Gateway** (`policy.engine.ts`): compares it against the **0–100** risk score. The default fallback is `95`.

The Backend default of `9` is therefore, in the Gateway, a risk score of 9 — which is below every threshold and never triggers a permanent ban. Organizations relying on the default should be aware of this. This document records the behavior; it does not propose a fix.

### 4.7 The Gateway's fallback policy

When no policy is available, `DEFAULT_POLICY` in `gateway/src/core/policy.engine.ts` is frozen and used. **Verified.**

| Field | Fallback value |
|---|---|
| `autoBanAfterFails` | `5` |
| `temporaryBanMinutes` | `15` |
| `permanentBanScore` | `95` |
| `banOnMaxRequests` | `false` |
| `challengeScore` | `31` |
| `temporaryBanScore` | `81` |

`resolvePolicy` validates each field independently: a malformed field falls back to its own default without invalidating the valid fields. It also enforces the ordering `challengeScore <= temporaryBanScore <= permanentBanScore`; if the ordering is violated, **all three** are reset to the defaults. **Verified.**

These fallback values differ from the Backend's Policy defaults. See `policies.md` Section 6.

---

## 5. Security Decisions

### 5.1 The five decisions

Zero Plus defines exactly five decisions. **Verified** from `enum Decision` in `backend/prisma/schema.prisma` and from the internal event route in `backend/src/modules/events/events.internal.routes.ts`.

| Product name | Arabic | Technical value |
|---|---|---|
| Allow | سماح | `ALLOW` |
| Monitor | مراقبة | `MONITOR` |
| Restrict | تقييد | `RATE_LIMIT` |
| Challenge | تحدي | `CHALLENGE` |
| Block | حظر | `BLOCK` |

All five are accepted by the Gateway-to-Backend event endpoint. **Verified.**

### 5.2 What each decision actually does

| Decision | Visitor-visible effect | Verified? |
|---|---|---|
| `ALLOW` | The request is forwarded to the origin. | **Verified** |
| `MONITOR` | The request is forwarded to the origin. An event is recorded. | **Verified** |
| `RATE_LIMIT` | The Gateway responds `429 Too Many Requests` with a `Retry-After` header. The origin is not reached. | **Verified** |
| `CHALLENGE` | The Gateway responds with a challenge. The origin is not reached until the challenge is passed. | **Verified** |
| `BLOCK` | The Gateway responds `403` with `Access Denied`. The origin is not reached. | **Verified** |

### 5.3 MONITOR is not ALLOW

`MONITOR` and `ALLOW` both forward the request. They are **not** the same decision. **Verified.**

The differences that are established by the inspected source:

- `MONITOR` is emitted when the server is in `MONITOR_ONLY` mode, when the AI recommends monitoring, or when a rate-limit path is reached without an actual rate-limit condition (see Section 6.5).
- In `MONITOR_ONLY` mode, the Gateway forwards immediately and runs a **shadow analysis** in the background. The shadow analysis records what the Gateway *would have done* in the event details as `wouldDo`. **Verified.**
- In `MONITOR_ONLY` mode, the Gateway **does not** apply bans, **does not** issue challenges, and **does not** rate-limit. **Verified** — the ban and hard-rate-limit branches are explicitly gated on `!monitorOnly`.

**`MONITOR_ONLY` is a server mode, not a Policy setting.** It comes from `Server.mode`. It cannot be enabled through any Policy field. See `policies.md` Section 9.4.

### 5.4 MONITOR is not BLOCK, and RATE_LIMIT is not BLOCK

These are three distinct outcomes with three distinct visitor-visible results. **Verified.**

| | Origin reached? | HTTP status | Ban written? |
|---|---|---|---|
| `MONITOR` | Yes | Origin's own | No |
| `RATE_LIMIT` | No | `429` | No |
| `BLOCK` | No | `403` | Depends on the trigger — see Section 5.6 |

A `RATE_LIMIT` decision does not ban. A `MONITOR` decision does not restrict. Neither is equivalent to `BLOCK`.

### 5.5 Challenge selection is not challenge completion

The Gateway distinguishes between **issuing** a challenge and **the visitor passing** it. **Verified** from `resolveChallengePassed` in `gateway/src/logging/event-logger.ts`.

- When a challenge is only issued, `challengePassed` is recorded as **undefined** — not `false`.
- When the JS challenge is disabled, `challengePassed` is **undefined**.
- When the advanced challenge has already sent a response, `challengePassed` is **undefined**.
- Only when a challenge actually ran to a result is `challengePassed` recorded as `true` or `false`.

The same distinction applies to `challengeType`. A `challengeType` can be recorded based on the planned route or final path even when no challenge was actually issued. **Verified** — `mapChallengeType` falls back to `finalPath` and then to `routeDecision.route`.

**A challenge does not always block.** A challenge is a request for proof. A visitor that passes the challenge continues; a visitor that fails receives `403`. See Section 8.

### 5.6 When BLOCK writes a ban

A `BLOCK` response does not always write a ban record. The ban scope depends on the trigger. **Verified** from the ban scope constants in `gateway/src/app.ts`.

| Trigger | Ban scope written | Rationale in the source |
|---|---|---|
| Blacklist hit, route `ban`, or policy ban | `device_id`, `session`, `fingerprint` | An automatic risk decision is treated as a device incident, not a network incident |
| JS or advanced challenge failure | `device_id`, `session`, `fingerprint` | A challenge failure is a device incident |
| Hard rate limit exceeded with `banOnMaxRequests` | `ip` | Flooding is treated as network-level abuse |
| Backend reputation ban | `ip`, `fingerprint` | An explicit organization decision keeps the legacy scope |
| AI stored-future `block` with `GATEWAY_AI_FUTURE_BLOCK=ban` | `device_id`, `session`, `fingerprint` | Same as an automatic decision |

**An automatic risk-based ban never bans an IP address.** The source states the reason: a network address is not a visitor identity, and banning it because of one device punishes everyone sharing that address (CGNAT, shared Wi-Fi).

### 5.7 A verified gap in the public event API

The **internal** Gateway event route accepts all five decisions. The **public** `POST /api/events` route accepts only four. **Verified.**

| Route | Accepted `decision` values |
|---|---|
| `POST /internal/gateway/events` | `ALLOW`, `MONITOR`, `RATE_LIMIT`, `CHALLENGE`, `BLOCK` |
| `POST /api/events` | `ALLOW`, `RATE_LIMIT`, `CHALLENGE`, `BLOCK` |

`MONITOR` is absent from the public schema. This document records the difference; it does not propose a fix.

---

## 6. Decision Selection Flow

### 6.1 The three layers

For a full-lane request, the Gateway produces an outcome through three sequential layers, then a fourth merge step. **Verified.**

```
risk score  →  suspicion route  →  policy action  →  planned path  →  AI merge  →  final path
```

| Layer | File | Input | Output |
|---|---|---|---|
| Risk | `core/risk.engine.ts` | Risk signals | Score 0–100 |
| Route | `detection/suspicion-router.ts` | Score, blacklist, behavior, forced route | Inspection route |
| Policy | `core/policy.engine.ts` | Score, failed challenges, max-requests flag, company policy | Policy action |
| Plan | `app.ts` (`planGatewayPath`) | Route, policy action, rate-limit state, JS state | Planned path |
| Merge | `ai.client.ts` + `app.ts` | Planned path, AI result, stored future action | Final path |

### 6.2 The policy engine's priority order

`decidePolicy` evaluates conditions in this exact order and returns the first that matches. **Verified.**

| # | Condition | Action | Reason code |
|---|---|---|---|
| 1 | `score >= permanentBanScore` | `permanent_ban` | `permanent_ban_score` |
| 2 | `autoBanAfterFails > 0` and `failedChallenges >= autoBanAfterFails` | `temporary_ban` | `auto_ban_after_fails` |
| 3 | Hard request limit exceeded | `temporary_ban` if `banOnMaxRequests`, else `rate_limit` | `max_requests_ban` / `max_requests_rate_limit` |
| 4 | `score >= temporaryBanScore` | `temporary_ban` | `temporary_ban_score` |
| 5 | `score >= challengeScore` | `challenge` | `challenge_score` |
| 6 | Otherwise | `allow` | `below_threshold` |

All comparisons use **`>=` (greater than or equal to)**. **Verified.**

Setting `autoBanAfterFails` to `0` disables the automatic ban after challenge failures. **Verified.**

**A non-finite score is not treated as safe and not treated as ban-worthy.** It is replaced with `policy.challengeScore` — the lowest score that requires a challenge — before the comparisons run. **Verified.**

### 6.3 From route and policy to a planned path

`planGatewayPath` in `gateway/src/app.ts`. **Verified.**

1. If a ban is already in effect, or the policy action is a ban, or the route is `ban` → planned path **`ban`**.
2. Otherwise the route decides:
   - `advanced_fingerprint_check` → **`advanced_fingerprint_check`**
   - `rate_limit_with_challenge`:
     - if the visitor already passed the challenge-all JS stage: `rate_limit` when the soft limit is exceeded, otherwise fall through;
     - otherwise, if JS is enabled and (soft limit exceeded **or** `riskScore > 30`) → **`silent_js_challenge`**; otherwise fall through.
   - `silent_js_challenge`: if JS is enabled → **`silent_js_challenge`**; otherwise fall through.
3. If the policy action is `rate_limit` → **`rate_limit`**.
4. Otherwise → **`allow`**.

Note the boundary at step 2: this comparison uses **`>` (strictly greater than)** against `30`, unlike the band table's `<=`. A score of exactly 30 on a `rate_limit_with_challenge` route does not by itself trigger a JS challenge here.

**The planned path can only be `allow`, `rate_limit`, `silent_js_challenge`, `advanced_fingerprint_check`, or `ban`.** It is never `monitor` at this stage. **Verified.**

### 6.4 The AI merge — escalation only

The AI merge can raise the path but never lower it. **Verified** from `combineWithAi` and `PATH_SEVERITY` in `gateway/src/app.ts`.

| Path | Severity |
|---|---|
| `allow` | 0 |
| `monitor` | 1 |
| `rate_limit` | 2 |
| `silent_js_challenge` | 3 |
| `revoke_clearance` | 3 |
| `advanced_fingerprint_check` | 4 |
| `ban` | 5 |

The merge rules, in order:

1. **A stored future action** from a previous request is applied first, and only if its severity is **strictly higher** than the current path. A future action that is equal or lower is recorded as "covered" and ignored.
2. **The current AI recommendation** is merged by `mergeAiWithGatewayPlan`:
   - AI unavailable or no recommendation → the Gateway path stands unchanged.
   - `revoke_clearance` → clearance must be revoked; the path becomes `silent_js_challenge` unless it was already `ban`.
   - `javascript_challenge` or `strict` over `allow`/`monitor` → `silent_js_challenge`.
   - `advanced_fingerprint` over `allow`/`monitor`/`silent_js_challenge` → `advanced_fingerprint_check`.
   - `rate_limit` over `allow`/`monitor` → `rate_limit`.
   - `monitor` over `allow` → `monitor`.
   - Gateway `ban` → **stays `ban`**. The AI cannot lift it.
   - AI `block` while on a challenge path → the challenge path is kept. The source comment states the intent: do not jump straight to a hard block from the AI on the same request when a challenge is already in progress.
3. **Escalation is enforced again** after the merge: the merged path is adopted only if its severity is `>=` the pre-merge path's severity.
4. **A high-confidence AI block** on a JS challenge path escalates to `advanced_fingerprint_check` when AI confidence is `>= 0.85`. **Verified** — `AI_BLOCK_ESCALATE_CONFIDENCE = 0.85`.

### 6.5 Executing the final path

**Verified** from the final switch in `gateway/src/app.ts`.

| Final path | Behavior |
|---|---|
| `ban` | Ban written at the device scope; `403 Access Denied`; decision `BLOCK`. |
| `advanced_fingerprint_check` | Advanced challenge issued. Pass → clearance cookie + forward + `ALLOW`. Proof required → `401` with a challenge token. Fail → `403` + `BLOCK`, and the challenge-failure counter increments. |
| `silent_js_challenge` | JS challenge issued. `Retry-After` added when the route was `rate_limit_with_challenge`. |
| `rate_limit` | `429` in three cases: after a passed challenge with the soft limit exceeded; a policy `rate_limit` action; or an AI rate-limit recommendation while the visitor is actually near the limit. **If none of those hold, the request is forwarded as `MONITOR`.** |
| `monitor` | Forwarded; decision `MONITOR`. |
| `allow` | Forwarded; decision `ALLOW`. |

The last row of `rate_limit` matters: an AI `rate_limit` recommendation on a visitor who is **not** actually near the limit results in a `MONITOR` forward, not a `429`. **Verified.**

### 6.6 Pre-emption before assessment

Two conditions are handled **before** the risk/route/policy layers run. **Verified.**

- **Hard rate limit exceeded** — if `banOnMaxRequests` is on and the server is not in `MONITOR_ONLY`, an IP-scoped temporary ban is written and `403` is returned. Otherwise `429` is returned with decision `RATE_LIMIT`.
- **Backend reputation ban** — if the Backend reputation reports an active ban, a ban is written at the `ip` + `fingerprint` scope and `403` is returned with reason `reputation_banned`.

### 6.7 Stored future actions

The AI can return a `future` action that the Gateway persists in Redis and applies to a **later** request from the same visitor. **Verified.**

| Future action | Path it produces |
|---|---|
| `allow_normal` | none |
| `revalidate_clearance` | `revoke_clearance` (clearance revoked; path raised to at least a JS challenge) |
| `javascript_challenge` | `silent_js_challenge` |
| `advanced_fingerprint_check` | `advanced_fingerprint_check` |
| `rate_limit` | `rate_limit` |
| `monitor` | `monitor` |
| `block` | `advanced_fingerprint_check` by default; `ban` only when `GATEWAY_AI_FUTURE_BLOCK=ban` |

The default for `GATEWAY_AI_FUTURE_BLOCK` is `challenge`, not `ban`. **Verified.** A stored AI `block` therefore normally escalates to the strongest challenge rather than to an immediate ban.

---

## 7. Reputation

### 7.1 Two reputation systems

Zero Plus has **two distinct reputation mechanisms** that must not be conflated. **Verified.**

| | Backend reputation | Gateway IP reputation |
|---|---|---|
| Record | `ReputationEntry` in PostgreSQL | In-memory L1 cache + Redis L2 cache |
| Keyed by | Organization + IP address (unique); device fingerprint as a secondary lookup | IP address |
| Scale | Integer **1–10** | `networkRiskScore` **0.0–1.0** |
| Purpose | Long-term, organization-specific history of a source | Short-term network classification of an address |
| Written by | The Backend, from evidence the Gateway reports | The Gateway, from network classification |

### 7.2 The Backend reputation record

`model ReputationEntry` in `backend/prisma/schema.prisma`. **Verified.** The fields that matter for decisions:

| Field | Meaning |
|---|---|
| `score` | Reputation on a **1–10** scale; 1 is clean |
| `banStatus` | `NONE`, `TEMPORARY`, or `PERMANENT` |
| `bannedUntil` | Expiry for a temporary ban |
| `isManualBan` | The ban was applied by a person, not automatically |
| `isAllowlisted` | The source is explicitly trusted |
| `isKnownBotnet` | The source is flagged as a known botnet |
| `failedChecksCount` | Count of failed checks; drives the automatic ban |
| `successfulChecks` | Count of passed checks |
| `totalRequests` | Requests observed from this source |

### 7.3 The reputation score bands

`getScoreBand` in `backend/src/modules/reputation/reputation.schema.ts`. **Verified.**

| Condition | Band | Risk points contributed |
|---|---|---|
| `score <= 1` | `CLEAN` | `0` |
| `score <= 3` | `LOW` | `3` |
| `score <= 6` | `ELEVATED` | `10` |
| `score <= 8` | `HIGH` | `20` |
| `score > 8` | `CRITICAL` | `30` |

All comparisons use **`<=`**. A score of exactly `8` is `HIGH`; `9` is the first `CRITICAL`.

The risk points are returned to the Gateway as `reputationRiskPoints`. **Verified.** For an allowlisted entry, the points are forced to `0`.

### 7.4 Evidence signals

The Backend maintains a fixed catalog of evidence types. **Verified** from `SIGNAL_CATALOG` in `reputation.schema.ts`. Each signal has a base weight on the 1–10 scale, a flag for whether it counts as a failed check, and a de-duplication window.

| Signal | Category | Weight | Counts as failed check | Dedupe window |
|---|---|---|---|---|
| `CHALLENGE_FAILED` | CHALLENGE | `+2` | Yes | none |
| `CHALLENGE_PASSED` | CHALLENGE | `-1` | No | 60 s |
| `CHALLENGE_TOO_FAST` | CHALLENGE | `+2` | No | 300 s |
| `DATACENTER_IP` | NETWORK | `+1` | No | 3600 s |
| `VPN_PROXY_IP` | NETWORK | `+1` | No | 3600 s |
| `TOR_EXIT_NODE` | NETWORK | `+2` | No | 3600 s |
| `BOT_USER_AGENT` | BEHAVIOR | `+2` | No | 600 s |
| `MISSING_BROWSER_HEADERS` | BEHAVIOR | `+1` | No | 600 s |
| `RATE_LIMIT_EXCEEDED` | BEHAVIOR | `+1` | No | 60 s |
| `HARD_LIMIT_EXCEEDED` | BEHAVIOR | `+3` | No | 60 s |
| `BRUTE_FORCE_PATTERN` | BEHAVIOR | `+3` | No | 300 s |
| `PATH_SCANNING` | BEHAVIOR | `+3` | No | 300 s |
| `TLS_FINGERPRINT_BAD` | FINGERPRINT | `+3` | Yes | 3600 s |
| `TLS_FINGERPRINT_MISMATCH` | FINGERPRINT | `+3` | Yes | 3600 s |
| `FINGERPRINT_ROTATION` | FINGERPRINT | `+3` | No | 600 s |
| `IP_ROTATION` | FINGERPRINT | `+3` | No | 600 s |
| `AI_ANOMALY` | AI | `+3` | No | 120 s |
| `KNOWN_BOTNET` | THREAT_INTEL | `+5` | No | 3600 s |

`CHALLENGE_FAILED` and `CHALLENGE_PASSED` are generated **by the Backend itself** from the challenge result; the Gateway is not permitted to send them. **Verified.**

**`BLOCKED_BY_POLICY` deliberately does not exist.** The source states the reason: a block is a *consequence* of risk, and letting it raise reputation would create a loop where a banned source's reputation rises because it was banned, causing more bans. **Verified.**

### 7.5 How points are computed

`computeSignalPoints` and `pointsFromSignals` in `reputation.schema.ts`. **Verified.**

```
points = baseWeight × severityMultiplier × confidence × repeatFactor(count)
```

- **Severity multiplier:** `LOW 0.5`, `MEDIUM 1`, `HIGH 1.5`, `CRITICAL 2`.
- **Confidence:** clamped to `[0, 1]`, default `1`. For `AI_ANOMALY`, confidence is multiplied by the anomaly score.
- **Repeat factor:** `min(2, 1 + 0.25 × log2(count))` — logarithmic, capped at `2`.
- **Negative signals** (good behavior) are returned unchanged; they are not multiplied by severity or repetition.
- **Per-report cap:** a single report can add at most `+5` and subtract at most `-2`.
- Rounding is applied **once** to the report total, so light signals accumulate within a report.

Two further multipliers apply in the service:

- **Repeat-offender factor:** `1.5` at 5+ prior failed checks, `1.25` at 3+, otherwise `1`.
- **Decay:** after 24 hours without negative evidence, the score decreases by 1 step. Decay is **suspended** for allowlisted entries, manual bans, known botnets, permanent bans, and active temporary bans. **Verified.**

### 7.6 Reputation-driven bans

`applyInTransaction` in `backend/src/modules/reputation/reputation.service.ts`. **Verified.**

| Trigger | Result |
|---|---|
| `scoreAfter >= permanentBanScore` (Policy field, 1–10 scale, default 9) | `PERMANENT` ban |
| Failed checks reach `autoBanAfterFails` (default 2) | `TEMPORARY` ban for `temporaryBanMinutes` (default 120) |
| `HARD_LIMIT_EXCEEDED` evidence and `banOnMaxRequests` is true | `TEMPORARY` ban for `temporaryBanMinutes` |

A permanent ban takes precedence and is never downgraded by later evidence. A manual ban is never replaced by an automatic one.

At most **2** failed checks can be added by a single report. **Verified.**

### 7.7 What reputation does not establish

**Reputation does not prove malicious intent.** **Verified by design.** The catalog records *evidence categories* — a datacenter IP, a bot user agent, a failed challenge. None of these establishes intent. A legitimate service running from a datacenter, or a privacy-conscious visitor on a VPN, accumulates the same signals as an attacker doing the same things.

An `isAllowlisted` entry is exempt: its score does not change from evidence, it cannot be banned automatically, and its risk points are forced to zero. **Verified.**

### 7.8 The Gateway's IP reputation

`gateway/src/detection/ip-reputation.ts`. **Verified.**

The Gateway derives a `networkRiskScore` in `[0, 1]` from the network classification:

| Classification | Base score |
|---|---|
| `TOR` | `0.93` |
| `VPN_PROXY` | `0.74` |
| `DATACENTER` | `0.66` |
| `UNKNOWN` | `0.38` |
| `MOBILE` | `0.11` |
| `RESIDENTIAL` | `0.07` |
| Unrecognized value | `0.32` |

Adjustments:

- Low classification confidence (`< 0.7`) pulls the score toward `0.38`.
- Backend-allowlisted sources are capped at `0.05`.
- Known botnet: at least `0.92`. Currently banned: at least `0.96`.
- Backend reputation risk points `>= 15` add `0.2`; `>= 8` add `0.12`.
- Backend reputation score `>= 8` adds `0.12`; `>= 5` adds `0.06`.
- CGNAT adds `0.03`.

Special cases: an **invalid IP address** yields `0.4`; a **private or loopback address** yields `0`.

**Caching:** only the network profile is cached (L1 in memory, L2 in Redis). **The Backend reputation is always fetched fresh.** **Verified.**

### 7.9 The lookup contract

`GET /internal/gateway/reputation/lookup` — `organizationId`, `ipAddress`, and optionally `deviceFingerprint`, `ja3Fingerprint`, `ja4Fingerprint`. **Verified.**

Matching order:

1. Look up by IP.
2. If no IP entry exists, look up by device fingerprint.
3. If both exist, prefer the IP entry **unless** the device entry is currently banned and the IP entry is not.

The response reports `matchedBy` as `IP`, `DEVICE_FINGERPRINT`, `JA3`, or `JA4`.

**When no entry exists**, the effective values are a clean slate: score `1`, band `CLEAN`, no ban, `0` risk points. **Verified.**

### 7.10 Allowlist and manual actions

`POST /reputation/:id/ban`, `/unban`, `/allowlist`, `/reset` — restricted to `OWNER`, `ADMIN`, `ANALYST`. **Verified.**

- **Allowlisting** lifts any current ban and prevents future automatic bans. **Verified.**
- **Reset** clears the reputation and lifts the ban; it requires `confirm: true`.
- Both are recorded as audit actions.

---

## 8. Challenges

### 8.1 What a challenge is

A challenge is a request for proof that the client can perform a task. **A challenge does not always block.** It changes the path of the request:

- A visitor that **passes** continues to the origin.
- A visitor that **fails** receives `403` and the decision `BLOCK`.
- A visitor that **never answers** has the challenge expire, which counts as a failure.

**Verified** from `handleJsHardFail` and `runAdvanced` in `gateway/src/app.ts`.

### 8.2 The two implemented challenges

Only two challenge types have an issuing path in the inspected Gateway files. **Verified.**

| Challenge | Endpoint | Issued for |
|---|---|---|
| Silent JS challenge | `/.well-known/zeroplus/challenge/js` | Route `silent_js_challenge`; the challenge-all fast path; an advanced challenge that requires client proof |
| Advanced fingerprint challenge | `/.well-known/zeroplus/challenge/advanced` | Route `advanced_fingerprint_check` |

### 8.3 Challenge types present in enums but without an issuing path

Two sets of names exist that must not be described as available challenges. **Verified.**

| Name | Where it exists | Issuing path found? |
|---|---|---|
| `CAPTCHA_FALLBACK` | `enum ChallengeType` in Prisma; `ChallengeTypeValue` in `backend.client.ts`; `'captcha'` in `ChallengeKind` | **Not established by the inspected Gateway files.** No code path issues a CAPTCHA challenge. |
| `RATE_LIMIT_SOFT` | `enum ChallengeType` in Prisma; assigned by the event logger for the `rate_limit_with_challenge` route | This is a **label on a route**, not a challenge with a solving step. |

**Do not tell a user that Zero Plus offers a CAPTCHA challenge.** The inspected Gateway source does not establish one.

### 8.4 The silent JS challenge

`gateway/src/challenge/js-challenge.ts`. **Verified.**

**Mechanism.** A proof-of-work task. The number of rounds is `400 + random(0..199)`, giving **400–599 rounds**. The client must compute a proof and POST it back to the expected endpoint.

**Timing constraints.**

| Constant | Value | Meaning |
|---|---|---|
| `MIN_SOLVE_MS` | `80` | A solve faster than this is rejected as non-human |
| `MAX_SOLVE_MS` | `90 000` | A solve slower than this is rejected |
| `REISSUE_COOLDOWN_MS` | `1500` (env `JS_CHALLENGE_REISSUE_MS`) | Minimum gap between issuing a new challenge to the same visitor |

**Time to live.** `resolveChallengeTtlSec` clamps the TTL to **`[30, 600]` seconds**, defaulting to `120`. The source explicitly states that this is **not** `passTokenTtlMinutes` — the challenge TTL is independent of the clearance TTL and is controlled by `JS_CHALLENGE_TTL_SEC` only. **Verified.**

**Phases.** A JS challenge result carries one of: `issue`, `passed`, `failed`, `expired`, `disabled`, `skipped`, `error`.

- `skipped` means **no challenge ran** — neither success nor failure, and no clearance is granted. The source describes it as a trusted simulation outcome.
- `isJsChallengeHardFailure` returns `true` only for `failed`, `expired`, and `error`. `issue`, `disabled`, `passed`, and `skipped` are not failures. **Verified.**

**Expiry.** Open challenges are tracked in Redis (`zp:chal:open:`) and indexed in a sorted set by expiry. An expired open challenge produces phase `expired` with fail reason `challenge_timeout`, suspicion hint `no_solve_within_ttl`, and local suspicion score `0.7`. A sweeper claims expired challenges atomically via a Lua script so an expiry is processed **once**. A late answer arriving after the sweeper already recorded the expiry is reported as `late_after_expiry_reported` and does **not** produce a second failure. **Verified.**

**Browser probe.** The challenge collects browser signals: navigation data, screen, WebGL, canvas hash, audio hash, performance data, and behavior data. These are telemetry for the AI and the event log. **Verified.**

### 8.5 The advanced fingerprint challenge

`gateway/src/challenge/advanced-fingerprint-challenge.ts`. **Verified.**

**Mechanism.** Layered evaluation of TLS fingerprints, user agent, session stability, and device fingerprint, producing a `localSuspicionScore` in `[0, 1]`.

| Layer | Weight | What it checks |
|---|---|---|
| `L1_trusted_edge` | 0.25 | Whether the TLS headers came from a trusted edge |
| `L2_ja_presence` | 0.20 | Presence and format of JA4 and JA3 |
| `L3_ua_tls` | 0.20 | Whether the user agent is consistent with the TLS fingerprint |
| `L4_threat_patterns` | 0.25 | Known-bad user-agent and JA4 patterns (capped at 0.7) |
| `L5_session_stability` | 0.20 | Whether JA4 or the user-agent family changed within the session window |
| `L6_device_fp` | 0.10 | Presence of a device fingerprint |

**Verdict thresholds.**

| Condition | Verdict | Passed |
|---|---|---|
| `localSuspicionScore >= 0.72` | `fail` | No |
| `0.42 <= localSuspicionScore < 0.72` | `need_client_proof` | No — a challenge token is issued |
| `localSuspicionScore < 0.42` | `pass` | Yes |

Additionally, if the request did **not** come from a trusted edge **and** has no JA4, the verdict is forced to `fail`. **Verified.**

**The proof step.** When `need_client_proof` applies, the Gateway responds `401` with a challenge token in `x-zp-challenge-token` and instructs the client to POST to `/.well-known/zeroplus/challenge/advanced`. When the client returns a **valid** token, the request is re-evaluated; a `need_client_proof` result on re-evaluation is upgraded to `pass_with_review` and the request passes. **Verified.**

**Session tracking.** The advanced challenge keeps a Redis session snapshot (`zp:advfp:sess:`) with a 1-hour TTL, keyed by organization, IP, and device fingerprint. A change of JA4 or user-agent family within that window is treated as instability. **Verified.**

### 8.6 Challenge tokens

`gateway/src/challenge/challenge-token.ts`. **Verified.**

- Format: `base64url(payload).signature`, signed with HMAC.
- Payload carries version, a unique token id (`jti`), kind, organization, IP, device, host, path, issued-at, expiry, nonce, and request id.
- State is stored in Redis (`zp:chtok:`), with a separate used-marker key (`zp:chtok:used:`).
- Default TTL is `120` seconds, clamped to **`[30, 900]`**.
- Verification **consumes** the token by default: the state key is deleted and a used-marker is written for the remaining lifetime plus 60 seconds. **Replay is detected** and rejected with reason `already_used`.
- Verification can be bound to IP, device, and host. The advanced challenge binds the **device** but explicitly does **not** bind the IP — the source notes this is more appropriate for CGNAT and mobile networks.
- Failure reasons include `missing`, `malformed`, `bad_version`, `bad_signature`, `expired`, `not_found`, `already_used`, `org_mismatch`, `kind_mismatch`, `ip_mismatch`, `device_mismatch`, `host_mismatch`, `bind_mismatch`, `store_error`.

### 8.7 Clearance — the pass token

`gateway/src/challenge/clearance.ts`. **Verified.**

Passing a challenge issues a **clearance cookie** (`zp_clearance`), signed with HMAC-SHA256.

- Payload: version, organization, IP, device, issued-at, expiry, nonce.
- TTL comes from the Policy field **`passTokenTtlMinutes`**, clamped to **`[1, 10080]` minutes**, default `60`.
- Verification fails with a specific reason: `missing`, `malformed`, `bad_signature`, `expired`, `org_mismatch`, `ip_mismatch`, `device_mismatch`.

**Clearance is bound to the organization, the IP, and the device fingerprint.** A visitor whose IP changes loses clearance and must re-challenge. **Verified.**

**Revocation.** The AI can request `revoke_clearance`. The Gateway deletes the cookie and treats the visitor as new. **Verified.**

### 8.8 The challenge-all flow

When `challengeAllVisitors` is `true` **and** `enableJsChallenge` is not `false`, every visitor receives a silent JS challenge before any risk analysis. **Verified** from `shouldChallengeAllVisitors` in `gateway/src/app.ts`.

- `enableJsChallenge: false` disables this flow entirely, because the two conditions are combined with `AND`.
- If no policy is available at all, `isJsChallengeEnabled` returns `true` but `shouldChallengeAllVisitors` returns `false` — so the challenge-all fast path requires an explicit policy value. **Verified.**

**A two-stage pass.** In challenge-all mode, passing the JS challenge does **not** grant clearance. It sets a short-lived **JS-pass marker cookie** (`zp_jspass`, fixed **2-minute** TTL). The request then continues through risk, route, and policy evaluation. Clearance is granted only when the request is finally forwarded. **Verified.**

### 8.9 Challenge failure and banning

`maybeBanAfterChallengeFail` in `gateway/src/app.ts`. **Verified.**

- Failures are counted in Redis (`zp:chal:fail:`) with a **24-hour TTL**.
- When the count reaches `autoBanAfterFails`, a ban is written at the **device** scope (`device_id`, `session`, `fingerprint`) — never at the IP scope.
- For an advanced challenge failure, the ban duration uses `advancedBanMinutesFromPolicy`.
- In `MONITOR_ONLY` mode, the counter is tracked but **no ban is applied**.
- A successful challenge **resets** the failure counter. **Verified.**

---

## 9. Fingerprints

### 9.1 What a fingerprint is — and is not

A fingerprint is a **technical signature of a client**, derived from how the connection and browser present themselves. **Verified.**

**A fingerprint does not uniquely identify a person.** Multiple people can share a fingerprint (same browser version, same OS, same TLS stack). One person can have many fingerprints (different devices, different browsers, a VPN). A fingerprint identifies a *client configuration*, not an individual. The Gateway source itself treats a fingerprint as one of several identity layers, alongside device-id and session-id cookies, and explicitly refuses to treat a network address as a visitor identity.

### 9.2 The three fingerprint sources

`gateway/src/detection/fingerprint-authenticator.ts`. **Verified.**

| Source | Header / cookie | Trust rule |
|---|---|---|
| JA4 | `x-ja4` | **Accepted only from a trusted edge** |
| JA3 | `x-ja3` | **Accepted only from a trusted edge** |
| Device fingerprint | `x-device-fingerprint` header or `zp_fp` cookie | Sanitized, not edge-gated |

### 9.3 The trusted-edge rule

The Gateway accepts JA3 and JA4 **only** when the request also carries `x-edge-server: zero-plus-nginx`. If that header is absent or different, the JA headers are **ignored** and a note `ignored_untrusted_ja_headers` is recorded. **Verified.**

This means a client **cannot** supply its own JA3 or JA4 value. A visitor that sends `x-ja4` directly to the Gateway without the trusted edge header has that value discarded.

**Consequence:** if the Gateway is deployed without the Nginx edge in front of it, JA3 and JA4 are always absent, which reduces the fingerprint signal to the soft heuristic in Section 3.8 and affects the advanced fingerprint challenge.

### 9.4 Sanitization

| Value | Length | Allowed characters |
|---|---|---|
| TLS fingerprint (JA3/JA4) | 4–256 | `a-z A-Z 0-9 _ , . = : -` |
| Device fingerprint | 8–128 | `a-z A-Z 0-9 _ - : . =` |

Values outside these bounds are rejected. **Verified.**

### 9.5 Fingerprint ban keys

`buildFingerprintBanKey` produces `ban:dev:{org}:{fp}` when a device fingerprint exists, and `ban:ip:{org}:{ip}` otherwise. **Verified.** These are the legacy keys used by the ban manager's fingerprint and IP layers.

### 9.6 Identity cookies — a separate, stronger layer

`gateway/src/detection/identity.ts`. **Verified.**

| Cookie | Lifetime | Purpose |
|---|---|---|
| `__Host-zp_did` | 90 days | Persistent device identity |
| `__Host-zp_sid` | Browser session | Session identity |

Rules:

- The value is **32 random bytes (256 bits)**, base64url-encoded to exactly 43 characters.
- It is **not derived from the IP or from the browser fingerprint**. It is purely random.
- Identity is **never accepted from a client-supplied header** — only from the first-party cookie.
- Redis stores only a **SHA-256 digest** of the token, never the raw token.
- The raw token is never logged.
- Cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, with no `Domain` attribute (required by the `__Host-` prefix).
- A **duplicate cookie is rejected** rather than guessed at.
- A missing or malformed cookie is **never treated as malicious** — the Gateway issues a fresh identifier instead.

### 9.7 What fingerprints do not establish

- They do not identify a person.
- They do not survive a browser reinstall (the device-id cookie is cleared) or a change of IP for the clearance cookie.
- A fingerprint that matches a known tool's pattern is **evidence**, not proof — the reputation system records it as `TLS_FINGERPRINT_BAD` with a weight, alongside other evidence.

---

## 10. Behavioral Signals

### 10.1 What behavior tracking is

Behavior tracking collects **interaction signals** — how a visitor moves, clicks, scrolls, and navigates — and assesses whether they are consistent with a human. **Verified.**

**It is opt-in.** `enableBehaviorTracking` defaults to `false` in the Policy, and the Gateway's own default is also `false`. **Verified.**

A global operational switch (`config.tracking.operational`) can also disable the entire module. **Verified.**

**A type-level gap worth knowing.** The Gateway resolves behavior settings from the policy payload the Backend delivers. That payload carries all 24 editable Policy fields, including the seven behavior fields — **Verified** from `toPolicyValues()` in `backend/src/modules/policies/policies.service.ts`. However, the Gateway's TypeScript interface `OrgPolicyFromBackend` in `gateway/src/services/backend.client.ts` declares only 17 of those 24 fields and **none of the behavior fields**. The Gateway compensates with an explicit cast to `Record<string, unknown>` before calling `resolveBehaviorSettings`, so the fields **are** read at runtime. **Verified.** The interface is narrower than the payload; the runtime behavior is correct.

### 10.2 The pipeline

`gateway/src/behavior/pipeline.ts`. **Verified.** Seven stages, run in order:

1. Settings resolution
2. Payload decoding (from body, or from cookie)
3. Privacy sanitization
4. Timeline recording and reading
5. Feature extraction
6. Similarity assessment
7. Signal calculation

**Architectural guarantees stated in the source and verified by the code:**

- The pipeline **never changes** the security decision. It is purely observational.
- Total budget: **15 ms**. Exceeding it produces a `timed_out` outcome and aborts remaining stages.
- **Fail-open**: every stage is wrapped in try/catch. An error degrades gracefully.
- The pipeline **never throws**; it always returns a discriminated outcome.
- A catch-all returns `disabled` rather than breaking the request lifecycle.

**Outcomes:** `disabled`, `missing`, `rejected`, `timed_out`, `valid`.

### 10.3 Settings normalization

`gateway/src/behavior/settings.ts`. **Verified.**

| Setting | Gateway default | Accepted range |
|---|---|---|
| `enableBehaviorTracking` | `false` | boolean |
| `behaviorRetentionDays` | `30` | integer `1`–`365` |
| `behaviorSampleRate` | **`0`** | finite number `0`–`100` |
| `behaviorExcludedPaths` | `[]` | up to 100 literal paths, each ≤ 200 characters |
| `behaviorCollectMouse` | `false` | boolean |
| `behaviorRequireConsent` | `false` | boolean |
| `behaviorUseBeacon` | `true` | boolean |

Each field is validated **independently**: one malformed field falls back to its own default without invalidating the valid ones. Enablement is **fail-closed** — a missing or malformed flag keeps tracking disabled.

The settings source is the policy payload the Backend delivers. That payload carries all 24 editable Policy fields, including the seven behavior fields. **Verified** from `toPolicyValues()`.

**Two verified inconsistencies:**

1. The Gateway's default `behaviorSampleRate` is **`0`**, while the Backend's Prisma default is **`1.0`** and the Backend's application default is `1`. With a Backend-created default policy the Gateway samples 1%; with no policy at all it samples 0%.
2. The Gateway accepts **any finite number** in `0`–`100`, while the Backend validates the field as an **integer**. A fractional value is rejected by the Backend API but would be accepted by the Gateway if it ever arrived.

### 10.4 Excluded paths

An excluded path must be a **literal path**: it must start with `/`, contain no whitespace, no query string (`?`), and no fragment (`#`). **Verified.**

**Matching is exact, not prefix-based.** Excluding `/admin` does not exclude `/admin/users`. **Verified.**

Duplicates and invalid entries are dropped and flagged as a fallback. At most 100 entries are kept; at most 1000 raw entries are scanned.

### 10.5 Sampling

`collectBehaviorSignal` in `gateway/src/risk/signalsCollector.ts`. **Verified.** Behavior analysis requires **all** of:

- `behaviorEnabled === true`
- `behaviorSampleIncluded !== false`
- the request path is not excluded

Sampling uses a **session hash**, so a sampled visitor stays sampled for the session rather than flickering between requests. **Verified** from `ensureBehaviorAnalysis` in `gateway/src/app.ts`:

```
included = rate >= 100
        || (rate > 0 && parseInt(sessionId.slice(0, 8), 16) % 100 < rate)
```

A rate of `100` includes everyone. A rate of `0` includes no one. In between, the first 8 characters of the session identifier are read as a hexadecimal number and taken modulo 100.

### 10.6 The behavior score

The behavior signal has two parts: a **score** in `[0, 1]` and a **confidence** in `[0, 1]`. The risk contribution is:

```
contribution = Math.round(15 × score × confidence)
```

**Verified.** A high score with low confidence contributes little.

`fuseBehaviorScore` combines rule-based and AI assessments as **60% rules + 40% AI**. **Verified.**

### 10.7 Confidence thresholds

`gateway/src/behavior/thresholds.ts`. **Verified.**

| Threshold | Value | Meaning |
|---|---|---|
| `minimumForEvaluation` | `0.5` | Below this, no behavior conclusion may be drawn |
| `minimumToFlagSuspicious` | `0.65` | At or above this, a session may be flagged |
| `minimumToEscalate` | `0.8` | At or above this, escalation to a stronger check is permitted |
| `minimumForDecisiveAction` | `0.9` | At or above this, decisive evidence may be declared |
| `maximum` | `1` | Confidence ceiling |

**Every value in this file is explicitly marked provisional.** The source states that real collected data does not exist yet and that the values must be recalibrated once a representative corpus of human and automated sessions has been gathered. **Verified.** They should not be described as tuned or validated.

### 10.8 Decisive evidence

Decisive evidence requires **all** of the following. **Verified.**

| Condition | Value |
|---|---|
| Independent groups that must agree | `3` |
| Share of its own weight each agreeing group must reach | `0.8` |
| Observed events required | `25` |
| Observed page requests required | `5` |
| Confidence required | `0.9` |
| No contradicting strong human signal | required |
| The lowest-weight group must participate | required |

The source states these values deliberately favour **false negatives**. **Verified.**

### 10.9 Group weights and metric bands

Group weights sum to exactly 100. **Verified.**

| Group | Weight |
|---|---|
| `navigationTiming` | 35 |
| `interaction` | 30 |
| `scrollProgression` | 25 |
| `sessionConsistency` | 10 |

Human and automated bands are defined per metric (dwell, page-view interval, click interval, scroll depth, clicks per page, rage clicks, long pauses, events per batch). **Ranges may overlap, and the source requires consumers to treat an overlap as inconclusive rather than resolving it.** **Verified.**

### 10.10 Behavior escalation to a challenge

`isBehaviorChallengeEligible` in `gateway/src/detection/suspicion-router.ts`. **Verified.** Escalation to the advanced fingerprint check requires **all** of:

- behavior tracking is enabled;
- the source is not allowlisted;
- the source is not blacklisted;
- the visitor has not recently passed a challenge;
- behavior strong evidence is present;
- behavior confidence is `>= 0.8` (`minimumToEscalate`).

When all hold, the route is forced to `advanced_fingerprint_check` **regardless of the risk score**. **Verified.**

### 10.11 The AI behavior payload

`buildBehaviorDataForAi` in `signalsCollector.ts` and `BEHAVIOR_FEATURE_ORDER` in `ai.client.ts`. **Verified.**

The Gateway sends **31 features** in a fixed order defined by the AI Service. Missing features are filled with neutral values. If **zero** observations exist, the payload is `null` rather than a set of neutral values. **Verified.**

The AI behavior score is rejected if it is not a finite number in `[0, 1]`; the Gateway records that it had to reject an AI-supplied score. **Verified.**

### 10.12 Post-decision behavior operations

Two operations run **after** the security decision and can never change it. **Verified.**

- **Similarity commit** — trains the historical profile. Only for eligible decisions.
- **Analytics submission** — only for `ALLOW` decisions, and only when a behavior score exists.

---

## 11. How the Concepts Work Together

### 11.1 The full path of one request

```
Request
  │
  ├─ Identity cookies read (device / session)
  ├─ Ban check (device → session → fingerprint → IP)
  ├─ Clearance cookie verified
  ├─ Rate limit counted (soft / hard)
  │      └─ hard + banOnMaxRequests → IP ban + 403
  │      └─ hard, no ban → 429 RATE_LIMIT
  │
  ├─ Light lane?  → forward (ALLOW / MONITOR)
  ├─ MONITOR_ONLY? → forward + background shadow analysis
  ├─ challengeAll?  → silent JS challenge first
  │
  ├─ Behavior analysis (never reached — see Section 10.3)
  ├─ IP reputation ∥ Backend reputation ∥ AI Phase 1
  │
  ├─ Risk score (5 components + behavior, clamped 0–100)
  ├─ Suspicion route (30 / 60 / 80)
  ├─ Policy action (company policy thresholds)
  ├─ Planned path
  ├─ AI merge (escalation only)
  │
  └─ Final path → ALLOW / MONITOR / RATE_LIMIT / CHALLENGE / BLOCK
```

### 11.2 How each concept feeds the risk score

| Concept | Risk component | Weight |
|---|---|---|
| IP reputation + Backend reputation | `badIp` | 15 |
| Rate limiting | `highRequestRate` | 25 |
| AI anomaly | `aiAnomaly` | 30 |
| TLS / device fingerprints | `suspiciousFingerprint` | 10 |
| Backend reputation + ban history | `priorHistory` | 20 |
| Behavior tracking | `behavior` (separate) | 15 |

### 11.3 Reputation's two routes into a decision

Backend reputation influences a decision **twice**, through two different paths. **Verified.**

1. **As a risk signal** — through `badIp` and `priorHistory`, contributing up to 35 points to the risk score.
2. **As a direct ban** — if the Backend reports an active ban, the request is blocked before the risk/route/policy layers run at all (Section 6.6).

### 11.4 How a challenge feeds back

A challenge outcome feeds back into reputation and into the failure counter. **Verified.**

- A passed challenge → `CHALLENGE_PASSED` evidence (weight `-1`, 60 s dedupe), a successful-check increment, and a reset of the Gateway failure counter.
- A failed challenge → `CHALLENGE_FAILED` evidence (weight `+2`, counts as a failed check), and an increment of the Gateway failure counter.
- Enough failures → an automatic device-scoped ban.

### 11.5 The order that matters

Two orderings are worth stating explicitly because they are easy to get wrong.

1. **Bans and rate limits run before risk analysis.** A banned source is blocked without ever being scored. A flood is limited without ever being scored.
2. **The AI can only escalate.** A Gateway `ban` cannot be lifted by the AI. An AI recommendation can raise a path but never lower it.

---

## 12. What the Concepts Do Not Guarantee

This section exists so that no answer overstates the product.

| Claim | Status |
|---|---|
| "The risk score tells you the probability a visitor is an attacker." | **False.** It is a weighted sum clamped to 0–100. |
| "A bad reputation proves the visitor is malicious." | **False.** Reputation accumulates evidence categories; none establishes intent. |
| "A fingerprint uniquely identifies a person." | **False.** It identifies a client configuration. |
| "A challenge always blocks." | **False.** A challenge is a request for proof; passing it continues the request. |
| "MONITOR is the same as BLOCK." | **False.** MONITOR forwards; BLOCK does not. |
| "RATE_LIMIT is the same as BLOCK." | **False.** RATE_LIMIT returns `429` and does not ban; BLOCK returns `403` and may ban. |
| "Zero Plus prevents every attack." | **False.** No inspected source establishes this. |
| "Zero Plus provides complete DDoS protection." | **Not established.** The inspected Gateway provides rate limiting and banning. Nothing inspected establishes volumetric DDoS absorption. |
| "A CAPTCHA challenge is available." | **Not established by the inspected Gateway files.** `CAPTCHA_FALLBACK` exists as an enum value; no issuing path was found. |
| "Setting `allowMaxScore` changes enforcement." | **False, as far as the inspected Gateway shows.** No Gateway code path reads it. |
| "Enabling `enableBehaviorTracking` turns on behavior analysis." | **Not established.** The behavior fields are not delivered to the Gateway, so its fail-closed normalization keeps tracking disabled. See Section 10.3. |
| "The behavior thresholds are tuned." | **False.** The source marks them provisional and states they require recalibration. |
| "The AI will always be consulted." | **False.** The AI can be disabled, skipped, time out, or fail; the Gateway continues without it. |
| "A blocked request is always banned." | **False.** Ban scope and whether a ban is written depend on the trigger. |

### 12.1 What happens when an upstream service is unavailable

| Service | Behavior | Verified? |
|---|---|---|
| AI Service | The Gateway continues. `aiAnomaly` contributes `0`, the result is flagged `aiUnavailable`, and the AI merge is skipped. The Gateway path stands unchanged. | **Verified** |
| Backend policy resolution | The Gateway responds `502` to the visitor. | **Verified** |
| Redis | Individual components fail open or degrade: the behavior pipeline returns `disabled` on an unexpected error, the similarity assessment returns `unavailable`, and the event logger's socket broadcast is wrapped in try/catch. | **Verified** for the specific paths inspected |
| Origin | Not inspected. | **Unverified** |

---

## 13. Common Questions

**Q: What is the maximum possible risk score?**
100. The raw weights total 115 (100 across five components, plus a separate 15 for behavior), but the final score is clamped to `[0, 100]`. **Verified.**

**Q: Why do the weights add up to 115 instead of 100?**
Because the behavior component is deliberately a separate weight outside the five-component sum. The five sum to exactly 100 and are checked at load time; the behavior weight of 15 is added on top. The clamp keeps the output on the 0–100 scale. This is intentional design, not an error. **Verified.**

**Q: Is a risk score of 60 "60% likely malicious"?**
No. The score is a weighted sum, not a probability. **Verified.**

**Q: What score triggers a ban?**
The inspection route sends scores **above 80** to `ban`. Separately, the policy engine bans at `score >= temporaryBanScore` and permanently at `score >= permanentBanScore`, which are derived from Policy fields. **Verified.**

**Q: Is a score of exactly 30 treated as low or medium?**
Low. All band and route comparisons use `<=`. Exactly 30 is low; exactly 60 is medium; exactly 80 is high; 81 is the first critical. **Verified.**

**Q: Can I change the 30 / 60 / 80 boundaries?**
Not through a Policy field. They are hardcoded constants in the Gateway. **Verified.**

**Q: What does MONITOR do that ALLOW does not?**
Both forward the request. MONITOR is emitted in `MONITOR_ONLY` mode, on an AI monitor recommendation, or when a rate-limit path is reached without an actual rate-limit condition. In `MONITOR_ONLY` mode, the Gateway records what it *would have done* in the event details. **Verified.**

**Q: Does MONITOR_ONLY still block anything?**
No. In `MONITOR_ONLY` mode the Gateway does not apply bans, does not issue challenges, and does not rate-limit. It forwards and records. **Verified.**

**Q: What is the difference between RATE_LIMIT and BLOCK?**
RATE_LIMIT returns `429` with `Retry-After` and does not ban. BLOCK returns `403` and may write a ban record depending on the trigger. **Verified.**

**Q: Does a rate-limited visitor get banned?**
Not from the rate limit alone. A ban is written only when the **hard** limit is exceeded **and** `banOnMaxRequests` is enabled — and that ban is IP-scoped. **Verified.**

**Q: What is the difference between a soft and a hard limit?**
Soft is `rateLimitRequests` / `rateLimitWindowSec` (defaults 30 / 60). Hard is `maxRequestsPerIp` / `maxRequestsWindowSec` (defaults 300 / 60). The hard limit is forced to be at least the soft limit. **Verified.**

**Q: Can a visitor supply their own JA3 or JA4?**
No. Those headers are accepted only when the request also carries `x-edge-server: zero-plus-nginx`. Otherwise they are ignored. **Verified.**

**Q: Does a fingerprint identify a person?**
No. It identifies a client configuration. Multiple people can share one; one person can have many. **Verified.**

**Q: How long does a clearance cookie last?**
`passTokenTtlMinutes` from the Policy, clamped to 1–10080 minutes, default 60. It is bound to the organization, the IP, and the device fingerprint. **Verified.**

**Q: How long does a JS challenge last?**
30–600 seconds, default 120, controlled by `JS_CHALLENGE_TTL_SEC`. This is **not** `passTokenTtlMinutes`. **Verified.**

**Q: What happens if a visitor never answers a challenge?**
The challenge expires. Expiry counts as a failure: `403`, decision `BLOCK`, and the failure counter increments. **Verified.**

**Q: How many challenge failures before a ban?**
`autoBanAfterFails` from the Policy. The counter lives in Redis with a 24-hour TTL and resets on a successful challenge. The ban is written at the device scope, never at the IP scope. **Verified.**

**Q: Does Zero Plus offer a CAPTCHA?**
Not established by the inspected Gateway files. `CAPTCHA_FALLBACK` exists as an enum value, but no code path issues a CAPTCHA challenge. **Verified absence of an issuing path.**

**Q: Does behavior tracking run by default?**
No. It is disabled by default in both the Backend Policy and the Gateway. **Verified.**

**Q: If I enable `enableBehaviorTracking` in the Policy, will behavior tracking start working?**
Yes, subject to three gates: the policy value must reach the Gateway, the path must not be excluded, and the request must fall inside the sample rate. The Backend delivers all seven behavior fields, and the Gateway reads them. **Verified.**

**Q: Are the behavior thresholds reliable?**
No. The source explicitly marks every value provisional and states they must be recalibrated once real data exists. **Verified.**

**Q: What does allowlisting do?**
It forces `badIp` and `priorHistory` to zero, caps the network risk score at 0.05, sets reputation risk points to 0, suspends reputation decay, and prevents automatic bans. It does **not** affect the rate-limit, AI, fingerprint, or behavior components. **Verified.**

**Q: Can the AI override a Gateway ban?**
No. A Gateway `ban` always stays `ban`. The AI can only escalate. **Verified.**

**Q: Can the AI block a visitor directly?**
Only through a **stored future action**, and only as a ban when `GATEWAY_AI_FUTURE_BLOCK=ban`. The default is `challenge`, which escalates to the advanced fingerprint check instead. On the same request, an AI `block` recommendation while a challenge is in progress keeps the challenge. **Verified.**

**Q: Does `permanentBanScore` mean the same thing everywhere?**
No. The Backend compares it to a 1–10 reputation score; the Gateway compares it to the 0–100 risk score. The Backend default of 9 becomes a risk threshold of 9 in the Gateway, which never triggers. **Verified inconsistency.**

**Q: What does `allowMaxScore` do?**
Nothing observable. It is stored, validated, and delivered, but no inspected Gateway code path reads it. **Verified.**

**Q: What is recorded when a request is processed?**
A `SecurityEvent` with the decision, risk score, detection stage, challenge type and outcome, network data, and reason details. It is also broadcast in real time to the organization's dashboard. **Verified.**

---

## 14. Unverified or Partially Implemented Areas

### 14.1 Not established by the inspected sources

| Question | Status |
|---|---|
| How Nginx produces the JA3/JA4 and edge headers | **Unverified** — no Nginx file was inspected |
| The AI Service's internal model, features, and training | **Unverified** — only the Gateway's contract with it was inspected |
| Whether the AI's `behavior_score` is calibrated | **Unverified** |
| What the Frontend displays or allows | **Unverified** — no Frontend file was inspected |
| Origin behavior when the Gateway forwards | **Unverified** |
| Redis availability and failover behavior in production | **Unverified** — only per-call error handling was inspected |
| Whether `capacityWarnPercent` is evaluated anywhere | **Unverified** — no inspected Gateway path reads it |
| Whether `advancedBanMinutes` reaches the Gateway | **Verified: it does not.** The Gateway reads it through a cast — `advancedBanMinutesFromPolicy` in `gateway/src/app.ts` accesses `policy.advancedBanMinutes` on an object typed as `OrgPolicyFromBackend`, which does not declare that field — and the Backend does not include it in the delivered payload. The cast therefore always yields `undefined`, and the Gateway always uses its own fallback duration. The field is stored and validated nowhere reachable. |
| Whether `enableSurgeDetection` is consumed anywhere | **Unverified** — it is not in the Gateway policy payload and no inspected Gateway path reads it |
| What `behaviorUseBeacon` and `behaviorRequireConsent` change in practice | **Unverified** — the Gateway normalizes them, but no inspected path acts on the normalized values |
| Whether `behaviorRetentionDays` is enforced by any process | **Unverified** — the Backend has a behavior sweeper, but its retention logic was not inspected |
| The exact set of paths that qualify for the light lane | **Partially Verified** — the lane exists and is gated on `GATEWAY_LIGHT_LANE`; the full path list was not exhaustively traced |
| Whether the event `wouldDo` field is surfaced anywhere | **Unverified** |
| Multi-instance Gateway behavior (Redis-shared counters and bans) | **Partially Verified** — counters and bans are Redis-backed, but instance-level coordination was not inspected |

### 14.2 Verified inconsistencies

1. **`permanentBanScore` is used at two different scales.** Backend: 1–10 reputation. Gateway: 0–100 risk. The Backend default of 9 is inert in the Gateway. **Verified.**

2. **`allowMaxScore` has no observed consumer.** Stored, validated, delivered — never read by the Gateway. **Verified.**

3. **`behaviorSampleRate` defaults and types disagree across three places.** Prisma: `Float @default(1.0)`. Backend API: integer `0`–`100`. Gateway: any finite number `0`–`100`, default `0`. **Verified.**

4. **The Gateway's policy interface under-declares the delivered payload.** `toPolicyValues()` delivers all 24 editable Policy fields, but `OrgPolicyFromBackend` declares only 17 of them. The seven behavior fields are absent from the interface and are read at runtime only because `ensureBehaviorAnalysis` casts the payload to `Record<string, unknown>`. **Verified.** The runtime behavior is correct; the type contract is not a complete description of the payload.

5. **The public event API omits `MONITOR`.** `POST /api/events` accepts four decisions; the internal Gateway route accepts all five. **Verified.**

6. **`CAPTCHA_FALLBACK` exists as a name with no issuing path.** **Verified absence of an issuing path in the inspected Gateway files.**

7. **The Gateway and Backend fallbacks differ.** The Gateway's frozen `DEFAULT_POLICY` (`autoBanAfterFails 5`, `temporaryBanMinutes 15`, `banOnMaxRequests false`) does not match the Backend's Policy defaults (`2`, `120`, `true`). A Gateway without a policy behaves more permissively than a Backend-created default policy. **Verified.**

8. **`RATE_LIMIT_SOFT` is a route label, not a challenge.** The event logger assigns it for the `rate_limit_with_challenge` route, but no solving step exists. **Verified.**

9. **The route-to-challenge threshold at `riskScore > 30` uses `>`, while the band table uses `<=`.** A score of exactly 30 is low in the band table but does not trigger a JS challenge in `planGatewayPath`. **Verified.**

10. **`advancedBanMinutes` is read through a cast that can never succeed.** The Gateway reads `policy.advancedBanMinutes` off an object typed as `OrgPolicyFromBackend`, which does not declare the field, and the Backend never delivers it. The advanced-challenge ban therefore always uses the Gateway's fallback duration, not the Policy value. **Verified.**

### 14.3 Scope confirmation

No Frontend file, no AI Service file, no Agent file, no Nginx configuration, no Docker file, no environment file, no Prisma migration, no seed file, and no database content was inspected. No repository-wide search for security terms was performed. The Gateway inspection was limited to the five mandatory starting files plus fifteen additional implementation files, listed in Section 15.

`backend/src/modules/reports/knowledge/pages.md` and `backend/src/modules/reports/knowledge/product.md` were not opened, read, or modified.

---

## 15. Source Traceability

### 15.1 Backend — Prisma schema

| Section | Why it was needed |
|---|---|
| `enum Decision` | The five decision values |
| `enum DetectionStage` | The stages recorded on security events |
| `enum ChallengeType` | The challenge type names, including `CAPTCHA_FALLBACK` |
| `enum BanStatus`, `enum IpType` | Ban and network classification values |
| `model Policy` | Field names consumed by the Gateway |
| `model SecurityEvent` | The event record |
| `model ReputationEntry` | The reputation record and its 1–10 scale |
| `model ChallengeLog` | The challenge record |

### 15.2 Backend — module files

| File | What it provided |
|---|---|
| `backend/src/modules/policies/policies.schema.ts` | `POLICY_EDITABLE_FIELDS`, `POLICY_DEFAULTS`, `GatewayPolicyPayload` (reused from the policy audit) |
| `backend/src/modules/policies/policies.service.ts` | `toPolicyValues()` — exactly what the Gateway receives |
| `backend/src/modules/reputation/reputation.schema.ts` | `SIGNAL_CATALOG`, `REPUTATION_TUNING`, `SEVERITY_MULTIPLIER`, `computeSignalPoints`, `pointsFromSignals`, `repeatFactor`, `repeatOffenderFactor`, `getScoreBand`, `REPUTATION_RISK_POINTS`, `resolveEffectiveBan`, `lookupReputationQuerySchema`, `applyReputationBodySchema`, `LookupReputationResult`, `ApplyReputationResult`, `GatewayBanItem` |
| `backend/src/modules/reputation/reputation.service.ts` | `DEFAULT_POLICY`, `computeDecay`, `lookup()`, `applyInTransaction()` (ban triggers, dedupe, allowlist exemption, decay suspension), `listBansForGateway()` |
| `backend/src/modules/reputation/reputation.routes.ts` | Dashboard and internal endpoints, `REPUTATION_ACTION_ROLES` |
| `backend/src/modules/events/events.schema.ts` | The public event schema and its four-value decision enum |
| `backend/src/modules/events/events.internal.routes.ts` | The internal event schema, five-value decision enum, challenge and stage enums |
| `backend/src/modules/events/events.service.ts` | `createEvent`, `createGatewayEvent`, `HIGHLIGHT_DECISIONS`, real-time broadcast |
| `backend/src/modules/behavior/behavior.schema.ts` | Behavior ingest limits and constants |
| `backend/src/modules/behavior/behavior.internal.routes.ts` | The Gateway-facing behavior ingest contract |

### 15.3 Gateway — the five mandatory starting files

| File | What it provided |
|---|---|
| `gateway/src/app.ts` | The full visitor pipeline, `mapBackendPolicyToCompany`, `planGatewayPath`, `PATH_SEVERITY`, `combineWithAi`, `futureToPath`, ban scope constants, light lane, `MONITOR_ONLY` shadow analysis, challenge-all fast path, final-path execution |
| `gateway/src/core/risk.engine.ts` | `RISK_WEIGHTS`, `BEHAVIOR_WEIGHT`, `MAX_RISK_SCORE`, `RISK_BANDS`, `buildComponent`, `calculateRisk`, `bandForScore`, `riskSignalsFromIpReputation`, `riskSignalsFromAi` |
| `gateway/src/core/policy.engine.ts` | `DEFAULT_POLICY`, `VALIDATORS`, `resolvePolicy`, `resolveBan`, `decidePolicy` |
| `gateway/src/detection/suspicion-router.ts` | `ROUTE_BOUNDARIES`, `routeSuspicion`, `isBehaviorChallengeEligible`, `assertDefaultBoundaries` |
| `gateway/src/behavior/pipeline.ts` | The seven-stage pipeline, the 15 ms budget, fail-open guarantees, outcomes, post-decision operations |

### 15.4 Gateway — the fifteen additional implementation files

| # | File | What it provided |
|---|---|---|
| 1 | `gateway/src/services/backend.client.ts` | `OrgPolicyFromBackend`, `ReputationEffective`, `EventDecision`, `ChallengeTypeValue`, `DetectionStageValue`, `GatewaySecurityEvent`, `lookupReputation`, `applyReputation`, `syncBans`, `sendSecurityEvent` |
| 2 | `gateway/src/risk/signalsCollector.ts` | `deriveRateLevel`, `derivePriorHistory`, `deriveSuspiciousFingerprint`, `collectRiskSignals`, `collectBehaviorSignal`, `buildBehaviorDataForAi` |
| 3 | `gateway/src/detection/fingerprint-authenticator.ts` | Trusted-edge rule, header and cookie sources, sanitization, `buildFingerprintBanKey` |
| 4 | `gateway/src/detection/ip-reputation.ts` | `networkRiskForKind`, `computeBadIp`, `classifyKind`, `inspectIpReputation`, caching layers |
| 5 | `gateway/src/challenge/clearance.ts` | The `zp_clearance` cookie, TTL clamping, verification failure reasons, the `zp_jspass` marker |
| 6 | `gateway/src/challenge/js-challenge.ts` | Proof-of-work rounds, solve-time bounds, phases, open-challenge tracking, expiry, `isJsChallengeHardFailure`, browser probe |
| 7 | `gateway/src/behavior/thresholds.ts` | `BEHAVIOR_CONFIDENCE_THRESHOLDS`, group weights, metric bands, decisive-evidence conditions, provisional markers |
| 8 | `gateway/src/behavior/settings.ts` | `DEFAULT_BEHAVIOR_SETTINGS`, `resolveBehaviorSettings`, per-field validation, excluded-path rules |
| 9 | `gateway/src/challenge/advanced-fingerprint-challenge.ts` | Layers L1–L7, `FAIL_SCORE_THRESHOLD`, `REVIEW_SCORE_THRESHOLD`, verdicts, session stability, proof handling |
| 10 | `gateway/src/challenge/challenge-token.ts` | Token format, TTL clamping, binding, single-use consumption, replay detection, failure reasons |
| 11 | `gateway/src/detection/rate-limiter.ts` | `RATE_LIMIT_DEFAULTS`, `resolveRateLimitPolicy`, `checkRateLimit`, soft/hard evaluation, response headers |
| 12 | `gateway/src/detection/identity.ts` | `__Host-zp_did` and `__Host-zp_sid`, entropy, digest storage, cookie rejection rules |
| 13 | `gateway/src/services/ai.client.ts` | `AiRecommendation`, `FutureAction`, `GatewayPlannedPath`, `mergeAiWithGatewayPlan`, `analyzeWithAi`, fail-open behavior, the 31-feature behavior contract |
| 14 | `gateway/src/detection/ban.manager.ts` | `BanKind`, `BanScope`, `BanRecord`, `checkBan` layer order, `applyBan` scope handling |
| 15 | `gateway/src/logging/event-logger.ts` | `mapStage`, `mapChallengeType`, `resolveChallengePassed` — the selection-versus-completion distinction |

### 15.5 Files explicitly **not** inspected

`backend/src/modules/reports/knowledge/pages.md`, `backend/src/modules/reports/knowledge/product.md`, every Frontend file, every AI Service file, every Agent file, Nginx configuration, Docker configuration, deployment configuration, environment files, Prisma migrations, seed files, database contents, and every Backend module other than `policies`, `reputation`, `events`, and `behavior`.

---

*This document describes implemented behavior as established by the Prisma schema, the named Backend modules, and twenty Gateway source files. Recommendations are labeled as such and are not product defaults. Policy field definitions, validation, and defaults are documented in `policies.md`.*
