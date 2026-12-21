# Zero Plus — Product Knowledge

> **Purpose of this file.** This document is the product knowledge base used when
> Zero Plus explains itself to customers, and when an AI assistant (Gemini) is
> asked to describe the product, summarize a report, or answer a product
> question. It describes **what the product is and how it actually behaves**,
> based on the implementation that was inspected.
>
> **This file describes the product, not any organization's runtime data.** It
> contains no customer names, no deployment counts, no traffic statistics, no
> accuracy percentages, and no performance numbers. Any statement about a
> specific organization's traffic, blocks, or incidents must come from that
> organization's own security-event and report data — never from this file.
>
> **Accuracy rule.** Every capability below is labelled with a verification
> status (see _Verified Capabilities vs Conditional Capabilities_). A feature
> that is planned, partially wired, or not inspected must never be presented as
> a working feature.

---

## Product Overview

Zero Plus is a **Gateway-based application security and traffic-intelligence
platform**. Customer traffic for a protected domain is routed by DNS to the
Zero Plus Gateway, the Gateway evaluates each request through a security
pipeline, and only then forwards the request to the customer's server (the
"origin") — or rejects it.

Zero Plus is **not "just an AI WAF"**, and it should never be described that
way. The product has six distinct dimensions, and each one is implemented in a
different component:

1. **Application security enforcement** — a request pipeline in the Gateway
   that inspects identity, reputation, rate, fingerprint, history, and AI
   anomaly signals, produces a risk score, applies the organization's policy,
   and enforces a decision (`ALLOW`, `MONITOR`, `RATE_LIMIT`, `CHALLENGE`,
   `BLOCK`).
2. **Deployment and traffic routing** — two server setup modes (`ORIGIN` and
   `GUARD`) that define how traffic reaches the customer's server, including a
   WireGuard tunnel option operated by a customer-installed Agent.
3. **Server and infrastructure monitoring** — origin probing, health reporting,
   Agent-reported host and tunnel metrics, capacity thresholds, and status
   computation (`PENDING`, `ONLINE`, `DEGRADED`, `OFFLINE`, `MAINTENANCE`).
4. **Behavioral intelligence** — an optional, first-party JavaScript tracker and
   a fail-open behavioral analysis pipeline that is **purely observational** and
   never changes a security decision.
5. **AI-assisted analysis** — an AI client inside the Gateway pipeline that
   contributes an anomaly signal and can only _escalate_ the planned handling of
   a request, plus per-organization model lifecycle status
   (`NONE` / `PENDING` / `TRAINING` / `READY` / `FAILED`).
6. **Explanation and reporting** — organization-facing reports and an optional
   AI assistant, backed by a generative model (Gemini), used for
   **natural-language explanation and summarization only**. Gemini does not
   authorize, make, or change security decisions.

The inspected components are: the **Backend** (Node.js/TypeScript, Prisma,
PostgreSQL — organizations, servers, policies, reputation, security events,
reports), the **Gateway** (Fastify — the request pipeline, enforcement, proxy,
internal APIs), and the **Agent** (Node.js — WireGuard tunnel lifecycle on the
customer's server). A separate **AI Service** exists and is referenced by the
Backend and the Gateway, but its internals were **not inspected**; anything
about how models are trained or served is therefore unverified.

---

## Intended Customers

Zero Plus is positioned for **small and medium-sized businesses** that run
their own web applications and want application-layer protection, visibility,
and understandable reporting without operating a full security operations
center.

The product is designed with an **Arabic-first identity** for the
Arabic-speaking / Middle East market: customer-facing explanations, reports,
and assistant answers are expected to be produced in clear Arabic when the
customer's language is Arabic, while technical identifiers remain in their
original technical form.

**Positioning only — no customers are claimed.** Nothing in the inspected
sources establishes existing customers, deployments, testimonials, traffic
volumes, or production statistics. Any explanation generated from this file
must not invent customer names, customer counts, case studies, attack
statistics, uptime figures, or benchmark results. If a customer asks "how many
companies use you?" or "what is your detection accuracy?", the correct answer
is that this knowledge base contains no such data.

Typical intended use cases (positioning, not verified deployments):

- Protecting a public web application or API from automated abuse, credential
  stuffing, scraping, and high-rate request floods.
- Gaining visibility into which requests were allowed, monitored, rate-limited,
  challenged, or blocked, and why.
- Routing traffic to an origin server that the customer does not want to expose
  directly, using the Agent-based tunnel mode.
- Receiving periodic or incident reports that explain security activity in
  business language.

---

## Core Product Capabilities

The capabilities below are stated at the level the implementation supports.

**Domain onboarding and DNS verification.** A server is created for a domain
and a setup mode. The Backend issues a verification token and produces DNS
instructions: a TXT record at the `_zeroplus-verify` label whose value starts
with `zeroplus-verify=` (suggested TTL 300) proves ownership, and a CNAME or A
record routes the domain to the Gateway. Routing verification succeeds **only
when every A record for the domain resolves to Gateway addresses**.

**Request security pipeline.** The Gateway resolves the host to a server and an
organization policy, evaluates risk, applies policy, and enforces a decision.
Details are in _How Zero Plus Processes Traffic_.

**Enforcement actions.** The Gateway can allow a request, record it for
monitoring only, rate-limit it, challenge it, or block it. Challenges include a
silent JavaScript challenge and an advanced fingerprint challenge (TLS
fingerprints such as JA3/JA4 and device fingerprint). Successful challenges
issue clearance/pass cookies so returning legitimate visitors are not
re-challenged on every request.

**Bans.** Identities can be banned temporarily or permanently. Ban scoping is
deliberately narrow: challenge failures and risk-based bans are scoped to the
device identifier, session, or fingerprint; IP scope is used for hard
rate-limit floods; explicit Backend-issued bans use IP plus fingerprint. This
reduces the blast radius of a false ban on shared addresses.

**Rate limiting.** Two layers exist: a per-organization policy rate limit
(requests per window) and a hard per-IP ceiling (`maxRequestsPerIp` /
`maxRequestsWindowSec`, with `banOnMaxRequests`) that can trigger a ban.

**Reputation and history.** The Gateway consults Backend reputation data
(`ReputationEntry`: score, ban status, allowlist flag, known-botnet flag, JA3 /
JA4 fingerprints, failed-check counters) and the visitor's prior history.

**Surge detection.** The organization policy has a surge-detection toggle, the
detection-stage vocabulary includes `SURGE_DETECTED`, and security events carry
a `surgeDetected` flag. The detection algorithm itself was not inspected.

**Security event logging.** The Gateway reports events to the Backend
(individually and in batches). A security event records the risk score, anomaly
score, confidence, the decision, the stage at which the decision was reached,
reason summary and details, surge flag, path-sensitivity flag, challenge
fields, and — for simulated traffic — the simulation run identifier.

**Server monitoring and capacity.** Origin probing (ORIGIN mode), Agent health
reports (GUARD mode), capacity limits (`maxServerRps`, `capacityWarnPercent`),
and status computation.

**Behavioral intelligence (optional).** A first-party tracker and an
observational analysis pipeline, off by default.

**AI anomaly signal.** An AI client in the pipeline contributes an anomaly
score, confidence, recommendation, and path-sensitivity information, subject to
a time budget, priority gating, and shedding, and failing open.

**Reports and assistant.** The Backend has a reports module and a Gemini client,
plus an organization-level assistant switch that is **disabled by default**
(`assistantEnabled = false`, with a daily message limit). Whether report
generation and the assistant are operational in a given deployment was **not
proven** by the inspected files.

---

## How Zero Plus Processes Traffic

The Gateway is the only component that touches customer traffic. The inspected
request path in `gateway/src/app.ts` is an ordered pipeline; the stages below
are the ones present in that file. Stage order and internal details may evolve
between releases, so explanations should describe the _behaviour_, not promise
a fixed internal sequence.

1. **Host resolution.** The requested host is resolved to a protected server and
   its organization policy through the Backend, with a cache, in-flight request
   deduplication, and stale-if-error behaviour so a temporary Backend problem
   does not immediately break traffic.
2. **Simulation authentication.** Simulated/test traffic is authenticated
   separately so it does not pollute production decisions and events.
3. **Challenge-response handling.** Responses to an issued challenge are handled
   before normal evaluation.
4. **Ban check and AI state.** Banned identities are rejected early. AI state is
   consulted in parallel.
5. **Clearance fast path.** Visitors holding a valid clearance/pass cookie from
   an earlier successful challenge can bypass re-evaluation.
6. **Rate limiting.** Policy rate limits and hard per-IP ceilings are applied.
7. **Fast lanes.** A light lane, a `MONITOR_ONLY` shadow path (observe and log
   without enforcing), and a challenge-all fast path exist for specific
   configurations.
8. **Assessment.** IP reputation, Backend reputation, and AI Phase 1 are
   evaluated in parallel.
9. **Risk engine.** Signals are combined into a 0–100 risk score.
10. **Suspicion router.** The score selects a route: silent JS challenge, rate
    limit with challenge, advanced fingerprint check, or ban.
11. **Policy engine.** The organization's policy thresholds are applied and an
    action is produced.
12. **AI merge (escalate only).** The AI result can escalate the planned
    handling; it cannot relax it.
13. **Enforcement.** The decision is carried out: advanced challenge, silent JS
    challenge, rate limit, monitor, or allow.
14. **Proxy forward.** Allowed requests are forwarded to the origin (or, in
    GUARD mode, to the tunnel peer IP).
15. **Event logging.** The decision and its context are recorded and sent to the
    Backend.

**Risk scoring.** The risk engine computes a weighted sum of signals: bad IP
(15), high request rate (25), AI anomaly (30), suspicious fingerprint (10), and
prior history (20) — a total weight of 100. Behavioral intelligence is a
_separate_ component with weight 15, contributing `round(15 × score ×
confidence)`; it is `undefined` when behavior tracking is disabled and `null`
when enabled but unavailable (contributing zero). The score is clamped to an
integer between 0 and 100. A missing or non-numeric AI value contributes zero
rather than failing the request (fail-open). The routing bands are 30 / 60 / 80.

**The risk score is a weighted signal sum, not a probability.** It must never
be described as "an 80% chance the request is an attack". It is an assessment
produced from the signals available at that moment.

**Policy evaluation.** The policy engine produces one of five actions: `allow`,
`challenge`, `rate_limit`, `temporary_ban`, `permanent_ban`, each with an
enumerated reason. Thresholds are applied in a defined priority order
(permanent-ban score → auto-ban after failures → max-requests exceeded →
temporary-ban score → challenge score → allow), and threshold ordering is
enforced. When the organization policy does not supply a value, the Gateway
falls back to its own built-in defaults (`autoBanAfterFails` 5,
`temporaryBanMinutes` 15, `permanentBanScore` 95, `banOnMaxRequests` false,
`challengeScore` 31, `temporaryBanScore` 81). An invalid (non-numeric) score is
treated as the challenge threshold rather than as an allow.

**Recorded decisions.** Events carry exactly five decision values: `ALLOW`,
`MONITOR`, `RATE_LIMIT`, `CHALLENGE`, `BLOCK`. There are no other decision
types; explanations must not invent decision categories.

**Detection stages.** The stage vocabulary recorded with events is: `BAN_LIST`,
`PASS_TOKEN`, `IP_LOOKUP`, `JS_CHALLENGE`, `HISTORY_MATCH`, `DEEP_COMPARISON`,
`TLS_FINGERPRINT`, `AI_ANOMALY`, `HARD_LIMIT`, `POLICY`, `SURGE_DETECTED`,
`CLEARANCE_REVOKED`. These describe _where_ a decision was reached; they are not
attack classifications.

**Challenge lifecycle.** A challenge that is issued and never completed is
swept by an expiry job that claims the entry atomically (Redis), applies a
`BLOCK`, and retries up to three times. Expired or revoked clearance is
reflected in the `CLEARANCE_REVOKED` stage.

**Forwarding.** Before forwarding, the Gateway strips internal and
fingerprint-related headers (internal key, probe marker, organization header,
JA3/JA4 headers, device fingerprint, the real-IP header it received, and
hop-by-hop headers) and adds standard forwarding headers plus
`X-ZeroPlus-Request-ID` and `X-ZeroPlus-Protected: 1`. Behavioural payloads are
stripped before forwarding. The reserved `/_zp` namespace is never forwarded to
the origin, including double-encoded variants.

---

## Deployment Modes

A server is created with a `setupMode` (`ORIGIN` or `GUARD`, default `ORIGIN`).
**The setup mode is immutable after creation** — changing it is rejected with
`SETUP_MODE_IMMUTABLE`. Each mode enables a different feature set
(`SETUP_MODE_FEATURES` in the Backend): ORIGIN supports DNS instructions, DNS
verification, origin probing, and origin fields; GUARD supports the Agent
tunnel, DNS instructions, and DNS verification, but not origin probing or
origin fields.

### ORIGIN Mode

ORIGIN is the classic reverse-proxy deployment.

- **Creation.** The customer supplies `domain`, `originIp`, and optionally
  `originPort` (default 443), `sslEnabled`, and `mode`. The origin IP must be a
  valid IPv4 address; private addresses are accepted only when explicitly
  allowed by configuration or outside production, and a set of origin ports is
  blocked. The Backend also refuses an origin IP that is itself a Gateway
  address.
- **Traffic path.** DNS → Gateway → the origin's public IP and port. The
  Gateway connects to the origin directly; there is no tunnel.
- **No automatic WireGuard.** ORIGIN mode never provisions a tunnel and never
  requires an Agent.
- **DNS.** Ownership is proven with the `_zeroplus-verify` TXT record; routing is
  a CNAME or A record. Routing is considered verified only when all A records
  for the domain point at Gateway addresses.
- **Probing.** The Backend can probe the Gateway and the origin and can run an
  origin probe on request (`POST /servers/:id/probe`, accepted with 202, subject
  to ownership verification and a cooldown). Probe results are stored
  (maximum/safe requests per second, p95 and p99 latency, error rate,
  confidence, recommendation).
- **Status.** Computed from Gateway reachability, origin reachability, and
  average response time (a degraded threshold defaults to 2000 ms).
- **Origin exposure and bypass — stated honestly.** In ORIGIN mode the origin is
  a public IP address. Zero Plus does **not** configure or enforce any firewall
  on the customer's server. The product's own DNS instructions warn the
  customer, in substance: delete any old A/CNAME record before adding the
  routing record, otherwise traffic will keep going straight to the origin
  without protection; and after activation, lock the origin down to the Gateway
  addresses only, because an attacker who knows the origin IP can attack it
  directly and bypass the protection. If the customer does not do this, the
  protection is bypassable.

### GUARD Mode

GUARD routes traffic to the customer's server through a WireGuard tunnel
maintained by a customer-installed Agent.

- **Creation.** The customer supplies `domain` and optionally `mode` with
  `setupMode: "GUARD"`. An origin IP is **not** required and is rejected
  (`ORIGIN_FIELDS_NOT_ALLOWED_FOR_GUARD`); the stored `originIp` is null.
- **Setup sequence.** The Backend's instructions are: enable the tunnel →
  install the Agent (Linux, Windows, or macOS) → wait for the first heartbeat →
  add the TXT ownership record → add the CNAME/A routing record → verify. The
  instructions also warn that the Agent token must be kept secret and rotated if
  it leaks.
- **Agent identity and keys.** The Agent generates an X25519 WireGuard key pair
  locally. The private key is written once, atomically, to `tunnel.key` in the
  Agent data directory with mode `600`; an existing identity is reused and never
  replaced, and a corrupted identity file is refused rather than overwritten
  (manual intervention is required). If a valid existing configuration already
  contains a matching key, the identity is recovered from it. **The private key
  never leaves the device** — not in requests, not in logs, not in error
  messages, and not in returned results. Only the public key is sent.
- **Registration.** The Agent registers with the Backend at
  `POST /internal/agent/tunnel/register`, sending only `{ publicKey }`. The
  response is validated strictly (hub public key format, hub endpoint
  `host:port`, agent and hub tunnel IPs as IPv4 and different from each other)
  before anything is written to disk. Retries happen only for network errors,
  5xx, and 429 (honouring `Retry-After`, capped at 30 s); 401/403 is treated as
  a non-retryable authentication failure.
- **Tunnel configuration.** The Agent builds the configuration from the
  Backend's authoritative response: interface address = the allocated agent
  tunnel IP as `/32`; peer public key = hub public key; `AllowedIPs` = the hub
  tunnel IP as `/32`; `Endpoint` = hub endpoint; `PersistentKeepalive` = 25.
  Full-tunnel routing (`0.0.0.0/0`) is blocked, config hooks
  (`PreUp`/`PostUp`/`PreDown`/`PostDown`) are rejected, the file is validated
  before it is written, written atomically with a `.bak` backup, and set to mode
  `600`.
- **Gateway peer provisioning.** The Backend provisions the peer on the Gateway
  Hub through an internal-only API (`POST /internal/tunnel/peers`, `DELETE
/internal/tunnel/peers/:publicKey`, `GET /internal/tunnel/hub`). That API
  accepts only a public key and a tunnel IP (a `/32` suffix is accepted and
  stripped; any other prefix is rejected), never a private key, endpoint, or hub
  override. It is restricted to internal source addresses and authenticated
  with a timing-safe shared-key header, and every response is marked
  `Cache-Control: no-store`. Removal is idempotent: an already-absent peer is a
  success, so the Backend can retry safely.
- **Traffic path.** DNS → Gateway → the server's `tunnelPeerIp` over the
  tunnel. The visitor's `Host` header is preserved toward the origin.
- **Failure behaviour.** If the tunnel peer IP is not configured, or the tunnel
  is reported as down, the Gateway returns **503** rather than attempting to
  reach the origin. Cached GUARD origin information is revalidated when the
  tunnel is down, and the GUARD cache lifetime is shorter (10 s) than ORIGIN's
  (60 s).
- **Probing.** Origin probing is not available in GUARD mode; a probe request
  returns 409 `PROBE_NOT_AVAILABLE_FOR_GUARD`.
- **Status.** Computed from the last Agent heartbeat, the tunnel-up flag, and
  heartbeat staleness (default 120 s).
- **Deleting a GUARD server.** The Backend attempts to remove the tunnel peer
  from the Gateway and continues if the Gateway is unavailable; reconciliation
  is expected to remove an orphaned peer.
- **What GUARD does not guarantee.** GUARD means "traffic is delivered through
  the tunnel". It does **not** by itself make the origin invisible or
  unreachable. Zero Plus does not configure the customer's firewall, does not
  remove the origin from the public internet, and cannot verify that the origin
  refuses direct connections. Whether the origin can still be reached directly
  depends on the customer's own network and firewall configuration. GUARD must
  never be described as "complete origin hiding".

### ORIGIN vs GUARD

| Aspect                                    | ORIGIN                                                                                                   | GUARD                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Required fields at creation               | `domain` + `originIp` (optional `originPort`, `sslEnabled`, `mode`)                                      | `domain` (+ optional `mode`); `setupMode: "GUARD"`                                                                              |
| Stored origin IP                          | Required, IPv4-validated, must not be a Gateway address                                                  | Null — origin fields are rejected (`ORIGIN_FIELDS_NOT_ALLOWED_FOR_GUARD`)                                                       |
| Agent required                            | No                                                                                                       | Yes — installed on the customer's server (Linux, Windows, macOS)                                                                |
| WireGuard tunnel                          | Not implemented for ORIGIN                                                                               | Required; peer provisioned on the Gateway Hub                                                                                   |
| Gateway → server path                     | Public `originIp:originPort`                                                                             | `tunnelPeerIp` over the tunnel                                                                                                  |
| DNS ownership (TXT)                       | Required                                                                                                 | Required                                                                                                                        |
| DNS routing (CNAME/A)                     | Required; verified only if all A records are Gateway addresses                                           | Required; same rule                                                                                                             |
| Origin probe                              | Available (`POST /:id/probe`, 202)                                                                       | Not available (409 `PROBE_NOT_AVAILABLE_FOR_GUARD`)                                                                             |
| Status basis                              | Gateway reachability, origin reachability, average response time                                         | Last Agent heartbeat, tunnel-up flag, heartbeat staleness                                                                       |
| Setup-mode mutability                     | Immutable after creation                                                                                 | Immutable after creation                                                                                                        |
| Origin cache lifetime                     | 60 s                                                                                                     | 10 s, revalidated when `tunnelUp` is false                                                                                      |
| `Host` header sent upstream               | The origin's configured domain                                                                           | The visitor's `Host` is preserved                                                                                               |
| Behaviour when destination is unavailable | 502 when no origin IP is configured; 504 on timeout; 502 on other upstream errors                        | 503 when the tunnel peer is not configured or the tunnel is down; 503/504/502 for tunnel errors                                 |
| Origin exposure                           | Origin is a public IP; bypass is possible unless the customer locks the origin down to Gateway addresses | Zero Plus does not publish an origin IP, but it does not enforce a firewall either; direct reachability depends on the customer |
| Behavioural tracking                      | Available (policy-gated, server `trackingId`)                                                            | Available (policy-gated, server `trackingId`)                                                                                   |
| Monitoring metrics                        | Probe metrics + health reports                                                                           | Agent-reported host, network, tunnel, and origin-check metrics                                                                  |

---

## Application Security Capabilities

The security capability of Zero Plus is best described as **signal-based,
policy-driven request evaluation at the Gateway**. It is not a signature-based
payload scanner.

**Detection.** Signals come from: the ban list, pass/clearance tokens, IP
lookup and reputation, request rate, TLS fingerprint (JA3/JA4) and device
fingerprint, the visitor's prior history, deep comparison, AI anomaly scoring,
hard limits, surge detection, and clearance revocation. The inspected pipeline
contains **no payload-inspection or vulnerability-signature stage**; the
Gateway does not read and match request bodies against exploit signatures in
the code that was inspected.

**Risk assessment.** Signals are combined into a 0–100 score as described in
_How Zero Plus Processes Traffic_. The score is an assessment, not a
measurement of certainty, and not a probability.

**Policy evaluation.** The organization's policy thresholds decide the action.
Policy values are stored per organization in the Backend and include score
ceilings for allow / rate-limit / challenge, ban thresholds and durations,
rate-limit request and window values, hard per-IP ceilings, challenge toggles
(including challenge-all and pass-token lifetime), AI anomaly and surge
toggles, capacity settings, behaviour-tracking settings, and the assistant
switch. When the Gateway cannot obtain a value, it uses its own built-in
default.

**Enforcement.** The Gateway enforces: allow, monitor (log without enforcing,
used by `MONITOR_ONLY` servers), rate limit, challenge (silent JS or advanced
fingerprint), and block (including temporary and permanent bans).

**Logging.** Each decision is recorded with its risk score, anomaly score,
confidence, decision, deciding stage, and reason details, and is delivered to
the Backend for dashboards, reports, and investigation.

**What "challenge" means.** A challenge is a friction mechanism designed to
separate automated clients from interactive ones and to collect a stronger
fingerprint. It is **not** authentication, **not** identity verification, and
**not** a CAPTCHA in the inspected implementation. The database defines a
`CAPTCHA_FALLBACK` challenge type, but no CAPTCHA implementation was found in
the files inspected — that value must be treated as unverified.

**What "MONITOR_ONLY" means.** A server in `MONITOR_ONLY` mode is observed:
the pipeline runs in a shadow path so events are produced without enforcing
blocks or challenges against real visitors. Monitoring is not protection.

---

## Behavioral Intelligence

Behavioural intelligence is an **optional, first-party, observational**
capability. It is **disabled by default** (`enableBehaviorTracking = false`).

**How it works when enabled.**

- A first-party JavaScript tracker is served by the Gateway at
  `/_zp/behavior/script/{trackingId}` (GET/HEAD) and configured through an
  injected `window.__ZP_BEHAVIOR_CONFIG__` object (enabled flag, tracking ID,
  sample rate, excluded paths, mouse collection, consent requirement, beacon
  usage, submission endpoint).
- The tracker submits behavioural payloads to `/_zp/behavior/submit` (POST,
  `text/plain`, capped at 8 KiB). The endpoint always answers `204` and never
  forwards anything to the origin.
- The script route refuses to serve the tracker — and instead serves a disabling
  asset that clears the behaviour cookie — when the server cannot be resolved,
  when tracking is disabled, when the tracking ID is invalid, or when per-IP
  rate limits are exceeded (60/min for the script, 100/min for submissions).
  The tracking ID is compared in a timing-safe way, responses carry an ETag,
  and no cookie is set by the script route.
- The analysis pipeline has a **15 ms budget** and runs: settings → decoder →
  sanitizer → timeline → features → similarity → signals. Its outcomes are
  `disabled`, `missing`, `rejected`, `timed_out`, or `valid`. It never throws.
- After the decision, the Gateway may commit similarity information (only for a
  valid outcome and an eligible decision, and never for simulated traffic) and
  may submit aggregated analytics (only for `ALLOW` decisions with a finite
  behaviour score, flagged as simulation where applicable).
- Analytics are delivered to the Backend in batches
  (`/internal/gateway/behavior/batch`) with an idempotency key, a 15 s timeout,
  and a circuit breaker that opens after 5 consecutive failures for 30 s.
  What is persisted are **aggregated statistics** (daily, page, transition, and
  click metrics) — not raw behavioural timelines.

**Policy settings.** Retention (default 30 days), sample rate (default 1.0),
excluded paths (default empty), mouse collection (default off), consent
requirement (default off), and beacon usage (default on).

**What it is not.**

- It is **not** a decision input that can change an outcome. The pipeline is
  explicitly observational: it never changes `ALLOW`, `CHALLENGE`,
  `RATE_LIMIT`, or `BLOCK`.
- It does **not** prove that a visitor is human, and it does **not** prove that
  a visitor is malicious. Behavioural similarity is **one signal among many**.
- It does **not** provide anonymity. The visitor identifier is derived from
  organization, IP, and user agent; that is a pseudonymous identifier, not an
  anonymity guarantee.
- It does **not** by itself establish legal or privacy compliance. Consent is
  not required by default, and retention and sampling are customer-configurable;
  compliance obligations remain the customer's responsibility.

**Known gaps that must not be overstated.**

- The tracker route reads behaviour settings from the server payload's policy,
  but the Backend's Gateway server payload does not include a `policy` field.
  Whether behaviour tracking can therefore be activated end-to-end through this
  route is **unverified**.
- The suspicion router contains logic that can force an advanced challenge based
  on behavioural evidence, eligibility, and confidence, but the inspected
  request path never passes those behavioural fields to the router. That
  behaviour-driven escalation is therefore **implemented in the router but not
  exercised by the inspected pipeline**.
- Whether behavioural signals reach the risk calculation depends on a signal
  collector that was not inspected; treat "behaviour contributes to the risk
  score" as **unverified**.

---

## Server and Infrastructure Monitoring

Monitoring is a separate product dimension from application security. It tells
the customer whether their server and the protection path are healthy; it does
**not** detect or stop attacks.

**ORIGIN monitoring.** The Backend can probe the Gateway and the origin, and
can run an on-demand origin probe (ORIGIN only, ownership required, cooldown
enforced). Probe outputs include maximum and safe requests per second, p95 and
p99 latency, error rate, confidence, and a recommendation. Health reports from
the Gateway create probe-run records, and capacity warnings and notifications
can be generated. Server status is computed from Gateway reachability, origin
reachability, and average response time (degraded above a threshold that
defaults to 2000 ms).

**GUARD monitoring.** The Agent reports host and tunnel metrics: CPU, RAM, disk,
load average, network throughput, tunnel RX/TX, handshake age, tunnel
interface, hostname, CPU model, memory and disk totals, and an origin
reachability check with latency and status code. Status is computed from the
last heartbeat, the tunnel-up flag, and heartbeat staleness (default 120 s).
Health reports for GUARD servers are sanitized so origin- and probe-specific
fields are not exposed.

**Capacity.** Organizations can set a maximum server RPS and a capacity warning
percentage (default 80). The policy resolution response carries an effective
maximum server RPS to the Gateway, and the Gateway exposes an internal capacity
endpoint.

**Server modes.** A server runs in `PROTECT` (enforce) or `MONITOR_ONLY`
(observe) mode. Maintenance mode exists and is reported in status.

**What monitoring does not do.** It does not patch, harden, or secure the
customer's operating system, database, or application. It does not measure
attack volume or detection quality. It must never be presented as evidence that
an attack was blocked.

---

## AI Architecture and Responsibilities

Zero Plus uses AI in **two clearly separated roles**. Confusing them is the
single most common source of inaccurate product claims.

**Role 1 — AI inside the Gateway security pipeline (signal generation).**
The Gateway calls an AI client during request assessment (Phase 1). The AI
contributes an anomaly score, a confidence value, a recommendation, possible
future actions, and path-sensitivity information. This happens under a time
budget, with priority gating and load shedding, and it **fails open** — if the
AI is unavailable or slow, the request continues without an AI contribution.
The AI result is merged **escalate-only**: it can make the planned handling of
a request stricter, never more permissive. A post-decision learning step
(Phase 2) runs in the background and does not affect the request that has
already been served. The AI anomaly signal carries the largest single weight in
the risk score (30 of 100).

**Role 2 — Gemini for explanation, reporting, and assistance.**
The Backend has a reports module and a Gemini client. Reports store their
generated content, summary, event and block counts, token usage, the model
used, the language, the prompt version, the knowledge-base version, and whether
behavioural data was included. An organization-level AI assistant exists behind
a switch that is **off by default**, with a daily message limit.

**Gemini does not authorize or decide.** Gemini must never be described as the
component that authorizes or decides `ALLOW`, `BLOCK`, `RATE_LIMIT`, or
`CHALLENGE`. Those decisions are produced by the Gateway's risk, routing,
policy, and enforcement stages, using organization policy. Gemini's role is to
**explain** what the product does and to **summarize** what already happened in
an organization's own data.

**Model lifecycle.** Organizations carry an AI model status and a behaviour
model status, each one of `NONE`, `PENDING`, `TRAINING`, `READY`, `FAILED`. The
Backend triggers model preparation in the background on events such as server
creation, DNS verification, a server becoming healthy, and maintenance being
disabled. Whether a model is `READY` is organization-specific runtime state and
must be read from that organization's data — never assumed.

**Not verified.** The AI Service implementation (training, serving, feature
engineering, model families) was not inspected. Report generation and the
assistant were not proven operational by the inspected files. No accuracy,
precision, recall, or latency claims can be made about any model.

---

## What Zero Plus Protects Against

Stated conservatively, based on the inspected pipeline:

- **Automated and high-rate request abuse** — through rate limiting, hard per-IP
  ceilings, surge detection, and temporary or permanent bans.
- **Known-bad and known-abusive sources** — through ban lists and reputation
  data (including a known-botnet flag and allowlists).
- **Unsophisticated automated clients** — through silent JavaScript challenges
  and advanced fingerprint challenges that raise the cost of automation and
  collect stronger identity signals.
- **Repeat offenders** — through history-based scoring, prior-failure counters,
  and progressively stricter handling.
- **Anonymous, unverified traffic floods** — through challenge-all and
  clearance-based fast paths that let proven visitors through while friction is
  applied to unknown ones.
- **Traffic that never reaches the customer's server** — blocked and challenged
  requests are stopped at the Gateway, before the origin sees them.
- **Direct exposure of the origin, when the customer completes the
  configuration** — in ORIGIN mode by removing old DNS records and locking the
  origin down to Gateway addresses; in GUARD mode by delivering traffic through
  the tunnel instead of to a published origin IP. Both depend on the customer's
  own network configuration.

Each of these is a **capability**, not a guarantee. A capability reduces risk; it
does not eliminate it.

---

## What Zero Plus Does Not Protect Against

This section is intentionally explicit. Zero Plus must never be described as
complete protection.

- **Network-layer (L3/L4) and volumetric DDoS attacks.** The Gateway is an
  application-layer reverse proxy. No network scrubbing, traffic absorption
  capacity, or upstream DDoS mitigation was found in the inspected code. A
  volumetric attack that saturates the network path can make the service
  unavailable regardless of the Gateway's decisions.
- **Vulnerabilities in the customer's application code.** The inspected pipeline
  has no payload-inspection or signature-matching stage. Injection flaws,
  cross-site scripting, insecure deserialization, broken access control, and
  business-logic flaws in the customer's own application are not detected or
  fixed by Zero Plus.
- **Operating system, container, and database security.** Zero Plus does not
  patch, harden, or monitor the customer's host for compromise, and the Agent's
  metrics are telemetry, not host security.
- **Authentication and authorization of the customer's users.** Zero Plus does
  not replace or validate the customer's login, session, or permission model. A
  challenge is friction against automation, not identity verification.
- **Origin bypass.** If an attacker discovers the origin and the origin accepts
  direct traffic, requests bypass the Gateway entirely. Zero Plus does not
  enforce a firewall on the customer's server.
- **Zero-day and novel attacks.** Signals are behavioural, reputational, and
  model-based. A novel attack that looks like normal traffic can pass.
- **False positives and false negatives.** Legitimate visitors can be
  challenged, rate-limited, or banned; malicious requests can be allowed. The
  risk score is a weighted signal sum, not a probability, and no accuracy
  percentage can be claimed.
- **Availability and uptime.** There is no uptime guarantee. If the Gateway
  cannot resolve the server, cannot reach the origin, or the tunnel is down, the
  request fails (502 / 503 / 504). No automatic failover or multi-region
  redundancy was found in the inspected code.
- **Human security operations.** Zero Plus produces events, notifications, and
  reports; it does not staff a security team, investigate incidents, or respond
  on the customer's behalf. Response is the customer's responsibility.
- **Data protection, privacy, and legal compliance.** Behavioural collection is
  configurable and consent is not required by default; retention is
  customer-configurable. Zero Plus does not certify compliance with any
  regulation.
- **Attacks against the Zero Plus control plane itself.** Internal APIs are
  restricted by network and shared-key authentication, but no claim of
  penetration resistance is made.

---

## Security Limitations and Important Assumptions

- **The customer's DNS and firewall configuration is part of the security
  model.** Protection in ORIGIN mode depends on removing old records and
  restricting the origin to Gateway addresses. Zero Plus warns about this; it
  does not enforce it.
- **GUARD is a routing mode, not an invisibility guarantee.** Tunnel
  connectivity must never be inferred from the mode, and origin invisibility must
  never be inferred from the mode.
- **Fail-open by design in several places.** Missing AI results, timeouts, and
  behavioural pipeline failures do not block traffic. Fail-open favours
  availability over strictness.
- **The risk score is not a probability** and must not be presented as one.
- **Policy thresholds are organization-configured.** Two organizations running
  the same product can behave very differently. Never state a threshold as
  universal.
- **Behaviour is one signal among many**, is off by default, is observational,
  and does not change decisions in the inspected pipeline.
- **Agent privilege.** Managing WireGuard requires root on Linux and macOS by
  default; the Agent runs on a production server at the customer's site, so its
  token and key material must be protected. The private key never leaves the
  device, but the configuration file on disk contains it and is protected by
  file permissions (auto-corrected to `600` where possible).
- **Platform maturity.** The Agent's Linux path is described by its own authors
  as tested; the Windows path is implemented but explicitly flagged as needing
  real-world testing; macOS relies on `wg-quick` from `wireguard-tools`. Windows
  support must not be presented as proven.
- **Tunnel reload is Linux-only.** Applying peer changes without dropping the
  tunnel (`wg syncconf`) is supported on Linux only; other platforms require a
  restart, which briefly interrupts traffic.
- **Forced interface removal.** If a normal tunnel shutdown fails on Linux, the
  Agent may delete the interface directly; routes or firewall rules added by
  hooks are not cleaned up in that case.
- **Behavioural activation is unverified end-to-end**, as described in
  _Behavioral Intelligence_.
- **Several Gateway modules were not inspected** (for example the rate limiter,
  ban manager, IP reputation client, event logger, fingerprint authenticator,
  challenge implementations, capacity manager, origin probe, and the WireGuard
  hub and reconciliation modules). Anything specific about their internals is
  unverified and must be described only at the level established here.
- **The Backend-side agent enrollment and tunnel-registration API was not
  inspected** because the expected source files were not present in the
  repository. The Agent's expected contract is a public-key-only registration
  call; the exact Backend-side validation and endpoints beyond that are
  unverified.

---

## Customer-Facing Explanation Guidelines

**Explain in plain language, then give the technical fact.** A customer should
hear what happened and what it means, followed by the exact technical
identifiers so they can verify it themselves.

**Keep technical identifiers in their original form.** Field names, protocol
names, fingerprints, IP addresses, enum values, and endpoint paths must not be
translated or renamed — for example `setupMode`, `tunnelUp`, `tunnelPeerIp`,
`riskScore`, `anomalyScore`, `Decision`, `DetectionStage`, `JA3`, `JA4`,
`WireGuard`, `X-Gateway-Key`. Simplification must never hide or alter a
technical fact.

**Distinguish clearly between:**

- _Detection_ (signals observed), _risk assessment_ (a 0–100 score), _policy
  evaluation_ (the organization's thresholds applied), _enforcement_ (the action
  taken), and _logging_ (what is recorded).
- _Application security_ versus _server monitoring_ — monitoring health is not
  evidence of protection.
- _Behavioural analytics_ versus _proof of malice_ — a behavioural signal is
  never proof.
- _A capability_ versus _a guarantee_.

**Never claim an attack was blocked unless the organization's own security-event
data shows it.** Without that data, describe what the product is able to do,
not what it did.

### Arabic-First Guidance

When the customer's language is Arabic, produce the explanation in clear,
professional Arabic. Keep every technical identifier in its original Latin form
(field names, enum values, protocol names, fingerprints, IPs, endpoint paths).
Do not translate enum values or field names into Arabic, and do not replace a
technical detail with a vague Arabic paraphrase — simplification must never
change the facts. Numbers, scores, and thresholds must be reported exactly as
recorded.

### Gemini Usage Rules

When Gemini is used to explain the product, summarize a report, or answer a
question, it must follow these rules:

1. Explain only capabilities marked **Implemented** or **Conditional** in this
   file. Do not invent WAF features, detection methods, or integrations.
2. Never claim that an attack was blocked, allowed, challenged, or rate-limited
   without actual organization security-event data for that period.
3. Never infer `GUARD` from a mode value, and never infer tunnel connectivity
   from a mode value. Tunnel state is a separate runtime fact.
4. Never confuse server monitoring with application security, and never present
   behavioural analytics as proof of malice.
5. Never describe a risk score as a probability, a likelihood, or a confidence
   percentage. It is a weighted signal sum from 0 to 100.
6. Never claim complete protection, guaranteed detection, or guaranteed
   availability.
7. Never invent organization data — no names, counts, traffic volumes, attack
   statistics, uptime, benchmarks, or accuracy figures.
8. Never replace technical event details with fabrications. If a detail is not
   in the data, say it is not available.
9. Explain limitations honestly, including origin bypass, false positives and
   negatives, the absence of L3/L4 DDoS protection, and the fact that the
   customer's own application, host, and database security remain their
   responsibility.
10. Never state or imply that Gemini authorizes, decides, or changes `ALLOW`,
    `BLOCK`, `RATE_LIMIT`, or `CHALLENGE` outcomes.
11. Distinguish what is implemented from what is conditional, partial, or
    unverified, and say so when asked about a capability that is not verified.
12. Remember that this file explains the product; organization-specific runtime
    facts must come from that organization's data.

---

## Terminology and Definitions

- **Gateway** — the Fastify service that receives customer traffic, runs the
  security pipeline, enforces decisions, and forwards allowed requests.
- **Backend** — the Node.js/TypeScript service (Prisma, PostgreSQL) that owns
  organizations, servers, policies, reputation, security events, and reports.
- **Agent** — the customer-installed Node.js program that manages the WireGuard
  tunnel and reports host and tunnel metrics.
- **Hub** — the Gateway-side WireGuard server that peers with Agents; exposed
  to the Backend through an internal, network-restricted API.
- **Origin** — the customer's actual application server.
- **ORIGIN mode** — deployment where the Gateway forwards to a public origin IP.
- **GUARD mode** — deployment where the Gateway forwards to the server's tunnel
  peer IP over WireGuard.
- **setupMode** — the immutable per-server field (`ORIGIN` or `GUARD`).
- **Server mode** — `PROTECT` (enforce) or `MONITOR_ONLY` (observe only).
- **Decision** — one of `ALLOW`, `MONITOR`, `RATE_LIMIT`, `CHALLENGE`, `BLOCK`.
- **Detection stage** — where a decision was reached (for example `BAN_LIST`,
  `AI_ANOMALY`, `POLICY`, `HARD_LIMIT`).
- **Risk score** — a 0–100 weighted sum of signals; not a probability.
- **Anomaly score / confidence** — AI-contributed values recorded on events.
- **Policy** — the organization's configurable thresholds and toggles.
- **Challenge** — friction applied to a request (silent JS or advanced
  fingerprint); not authentication.
- **Clearance / pass token** — a cookie issued after a successful challenge
  that allows a fast path on later requests.
- **Ban scope** — the identity a ban applies to (device, session, fingerprint,
  IP, or IP plus fingerprint).
- **Behavioural tracking** — the optional first-party tracker and observational
  analysis pipeline.
- **trackingId** — the per-server identifier used by the tracker script route.
- **Visitor identifier** — a pseudonymous identifier derived from organization,
  IP, and user agent; not an anonymity guarantee.
- **Similarity** — a behavioural comparison value produced by the pipeline.
- **Aggregated analytics** — the batched behavioural statistics sent to the
  Backend and persisted; raw timelines are not persisted.
- **AI Phase 1** — the in-request AI assessment inside the pipeline.
- **AI Phase 2** — the post-decision background learning step.
- **AI model status** — `NONE`, `PENDING`, `TRAINING`, `READY`, `FAILED`.
- **Light lane / shadow path** — fast paths for specific configurations,
  including `MONITOR_ONLY` observation.
- **Stale-if-error** — serving cached configuration when the Backend is
  temporarily unavailable.
- **Fail-open** — continuing without blocking when a dependency fails.
- **Dry run** — Agent mode that reports the command it would run without
  executing it.
- **Report** — an organization-facing generated document with a type, status,
  period, content, counts, model metadata, and knowledge-base version.
- **knowledgeBaseVersion** — the version marker recorded on a report to show
  which product knowledge was used to generate it.

---

## Verified Capabilities vs Conditional Capabilities

Status definitions:

- **Implemented** — the behaviour was found in inspected code and is wired into
  the inspected path.
- **Conditional** — implemented, but only active under a specific configuration,
  mode, platform, or dependency.
- **Partial** — some parts exist, but an end-to-end link was not confirmed.
- **Unverified** — not inspected, or not provable from the inspected sources.

| Capability                                                                    | Status          | Notes                                                                                        |
| ----------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------- |
| DNS ownership (TXT) and routing (CNAME/A) verification                        | Implemented     | Routing verified only when all A records are Gateway addresses                               |
| Setup mode immutability                                                       | Implemented     | `SETUP_MODE_IMMUTABLE`                                                                       |
| ORIGIN forwarding to a public origin IP                                       | Implemented     | Requires a valid IPv4 origin IP; blocked ports and private-address rules apply               |
| GUARD forwarding to `tunnelPeerIp`                                            | Implemented     | 503 when the peer is unconfigured or the tunnel is down                                      |
| Agent key generation, local private-key storage, public-key-only registration | Implemented     | Private key never leaves the device; corrupted identity is never replaced                    |
| Gateway Hub peer API with internal-only access and timing-safe key check      | Implemented     | Accepts only public key and tunnel IP; idempotent removal                                    |
| Risk scoring (0–100 weighted signals, bands 30/60/80)                         | Implemented     | Not a probability                                                                            |
| Policy engine actions and threshold ordering                                  | Implemented     | Organization policy takes precedence; Gateway defaults are fallbacks                         |
| Five decision values (`ALLOW`, `MONITOR`, `RATE_LIMIT`, `CHALLENGE`, `BLOCK`) | Implemented     | No other decision types exist                                                                |
| Silent JS and advanced fingerprint challenges                                 | Implemented     | Clearance/pass cookies provide a fast path                                                   |
| Challenge expiry sweeping with block on expiry                                | Implemented     | Atomic claim, bounded retries                                                                |
| Ban scoping by device, session, fingerprint, and IP                           | Implemented     | IP scope reserved for hard rate-limit floods                                                 |
| Rate limiting and hard per-IP ceilings                                        | Implemented     | Limiter internals were not inspected                                                         |
| Reputation lookup from the Backend                                            | Implemented     | `ReputationEntry` fields include allowlist and known-botnet flags                            |
| Security-event logging to the Backend                                         | Implemented     | Single and batch delivery                                                                    |
| `/_zp` namespace never forwarded to the origin                                | Implemented     | Includes double-encoded variants                                                             |
| Origin probe (ORIGIN only)                                                    | Conditional     | Requires ORIGIN mode, ownership verification, and cooldown                                   |
| `MONITOR_ONLY` shadow observation                                             | Conditional     | Active only for servers in `MONITOR_ONLY` mode                                               |
| Challenge-all visitors                                                        | Conditional     | Policy toggle                                                                                |
| AI anomaly signal in the pipeline                                             | Conditional     | Requires the AI to be available; fails open; escalate-only                                   |
| AI model readiness                                                            | Conditional     | Organization-specific `aiModelStatus`; must be read from data                                |
| Behavioural tracking (tracker script, submissions, pipeline)                  | Conditional     | Disabled by default (`enableBehaviorTracking = false`)                                       |
| Behavioural analytics delivery to the Backend                                 | Conditional     | Requires a valid outcome and eligible decisions; circuit-breaker protected                   |
| Behaviour contributing to the risk score                                      | Unverified      | Depends on a signal collector that was not inspected                                         |
| Behaviour-driven forced advanced challenge                                    | Partial         | Logic exists in the router, but the inspected request path does not pass the required fields |
| Behavioural activation end-to-end                                             | Partial         | The tracker route expects policy settings the Backend's Gateway payload does not include     |
| Surge detection                                                               | Partial         | Toggle, stage, and event flag exist; the algorithm was not inspected                         |
| `CAPTCHA_FALLBACK` challenge type                                             | Unverified      | Value exists in the schema; no implementation was found in the inspected files               |
| WireGuard tunnel on Linux                                                     | Conditional     | Described by its authors as tested; requires root by default                                 |
| WireGuard tunnel on macOS                                                     | Conditional     | Relies on `wg-quick` from `wireguard-tools`                                                  |
| WireGuard tunnel on Windows                                                   | Partial         | Implemented but explicitly flagged as needing real-world testing                             |
| Tunnel reload without dropping traffic                                        | Conditional     | Linux only (`wg syncconf`)                                                                   |
| Capacity warnings                                                             | Conditional     | Requires configured `maxServerRps` and warning percentage                                    |
| Reports generation                                                            | Unverified      | Report model and Gemini client exist; operational status not proven                          |
| AI assistant                                                                  | Conditional     | Disabled by default (`assistantEnabled = false`), with a daily message limit                 |
| Backend agent enrollment and tunnel-registration API                          | Unverified      | Expected source files were not present in the repository                                     |
| AI Service internals (training, serving, model behaviour)                     | Unverified      | Not inspected                                                                                |
| TLS termination behaviour at the Gateway                                      | Unverified      | Not established by the inspected files                                                       |
| L3/L4 or volumetric DDoS mitigation                                           | Not implemented | No such capability was found                                                                 |
| Payload/signature-based vulnerability scanning                                | Not implemented | No such stage exists in the inspected pipeline                                               |
| Firewall enforcement on the customer's origin                                 | Not implemented | The product only warns the customer                                                          |
| Automatic failover or multi-region redundancy                                 | Not implemented | No such capability was found                                                                 |
