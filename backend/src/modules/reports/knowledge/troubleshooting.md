# Zero Plus — Troubleshooting Knowledge

> **Purpose of this file.** This is the customer-oriented troubleshooting
> reference for the AI assistant (Gemini). It answers real Zero Plus questions
> with causes that are supported by the inspected implementation or the verified
> knowledge documents (`product.md`, `pages.md`, `agent-and-tunnel.md`,
> `behavior.md`, `reports.md`). It must never invent causes, error messages,
> commands, recovery procedures, or response times.
>
> **How to use an entry.** Every entry has six fixed parts: Question / Symptom,
> What It Means, Possible Causes, What to Check, Recommended Next Step, When to
> Contact Support. "Possible Causes" separates **confirmed** causes (supported
> by source or a verified document) from **possible but unverified** causes.
> "What to Check" lists only customer-accessible, safe checks. "Recommended
> Next Step" is the next supported action; if no safe fix is established, the
> entry says so.
>
> **Safety rules for every answer.**
> - Do not recommend deleting data, editing database records, running arbitrary
>   shell commands, changing internal configuration or secrets, or restarting
>   services as a generic fix.
> - Do not recommend disabling security controls (blocking, challenges, rate
>   limits, monitoring) to "test" something.
> - Do not ask the customer to paste tokens, private keys, passwords, or
>   secrets. Tell them to keep tokens out of chat and tickets.
> - Do not promise that a step will fix the issue unless the implementation
>   guarantees it. Do not promise response times or SLAs.
> - Do not invent error messages. Quote only codes and messages verified in the
>   knowledge base.
> - When an issue needs an organization administrator or Zero Plus support, say
>   so explicitly.

---

## 1. Organization and Dashboard

### 1.1 "My dashboard is empty / shows zeros"

**Question / Symptom**
The customer opens the dashboard and sees zero events, empty charts, or no
recent activity.

**What It Means**
The dashboard summarizes stored data for the selected range and filters. Zero
means "no matching records were found for these filters", not necessarily "the
system is broken" and not proof of health.

**Possible Causes**
- Confirmed: no traffic in the selected range; a filter (server, range) excludes
  all data; the organization has no servers configured; data has not yet been
  recorded for a newly created organization.
- Confirmed: a server that should receive traffic is `OFFLINE`/`PENDING`, so
  requests never reach the Gateway (see 2.1–2.4).
- Possible but unverified: a newly created organization's first events have not
  been ingested yet (ingestion timing was not verified).

**What to Check**
- The selected time range and server filter.
- The Events page for the same range: if events exist there but not on the
  dashboard, the dashboard filter is the likely cause.
- Server status in Servers.

**Recommended Next Step**
Reset filters and widen the range. If events exist on the Events page for the
same range and the dashboard stays empty, escalate.

**When to Contact Support**
When events are recorded for the same range and the dashboard still shows zero,
or when multiple dashboard sections are missing.

---

### 1.2 "A dashboard section is unavailable or I can't open it"

**Question / Symptom**
A customer cannot see a dashboard card, page, or section, or gets an access
message.

**What It Means**
Access to pages and actions is controlled by the user's role and permissions in
the organization. A section can also be empty because the organization has no
servers or no data.

**Possible Causes**
- Confirmed: the user's role lacks the required permission (role defaults are
  defined in the RBAC catalog; custom groups may differ).
- Confirmed: the organization has no servers configured.
- Confirmed: the organization is inactive/suspended (features that require an
  active organization return `ORGANIZATION_INACTIVE`).
- Possible but unverified: frontend route-level gating differs from the catalog.

**What to Check**
- The user's role in Team.
- Whether the organization is active.
- Whether the organization has at least one server.

**Recommended Next Step**
Ask an Owner or Admin to review the user's role/permissions, or to add a server
if none exists.

**When to Contact Support**
When the role clearly includes the permission and the section is still
unavailable.

---

### 1.3 "The dashboard says the behavior model failed (`BEHAVIOR_MODEL_FAILED`)"

**Question / Symptom**
An attention warning appears: title "فشل تجهيز موديل السلوك", message "فشلت آخر
محاولة لتجهيز موديل تحليل السلوك. راجع إعدادات المؤسسة.", code
`BEHAVIOR_MODEL_FAILED`.

**What It Means**
The organization's `behaviorModelStatus` is `FAILED`. This is a recorded
model-provisioning failure. It does **not** mean behavior analytics are broken
and it does **not** affect the rule-based behavior score, because the inspected
Behavior page queries and the risk path do not read `behaviorModelStatus`.

**Possible Causes**
- Confirmed: `Organization.behaviorModelStatus = FAILED` (the dashboard raises
  this item only in that state).
- Confirmed: the last error is stored in `behaviorModelLastError`, which is not
  displayed on the Behavior page.
- Unverified: what caused the failure (the AI Service and the model provisioning
  path were not inspected).

**What to Check**
- Organization settings page (AI/behavior model provisioning status, if shown).
- Whether the Behavior Analytics page still shows data (it does not depend on
  this status).

**Recommended Next Step**
Tell the customer the warning is a model-provisioning status, not a data
collection failure, and refer them to their organization administrator to review
organization settings. Do not claim a retry or retraining will happen.

**When to Contact Support**
Whenever the customer needs the failure cause or a recovery path — neither is
established in the inspected product.

---

### 1.4 "The dashboard says the AI model failed (`AI_MODEL_FAILED`)"

**Question / Symptom**
Attention warning: "فشل تجهيز موديل الشذوذ", message "فشلت آخر محاولة لتجهيز
موديل الذكاء الاصطناعي الخاص بالشذوذ. راجع إعدادات المؤسسة.", code
`AI_MODEL_FAILED`.

**What It Means**
`Organization.aiModelStatus = FAILED`. The organization's AI anomaly model
provisioning recorded a failure. Gateway processing is fail-open: when the AI
signal is unavailable, the risk score uses the other components and the request
is not blocked because of the AI failure.

**Possible Causes**
- Confirmed: `aiModelStatus = FAILED`.
- Unverified: the underlying training/serving error.

**What to Check**
- Organization page (AI anomaly-model provisioning status and live updates).
- Whether AI-related recommendations are absent from recent events.

**Recommended Next Step**
Refer to the organization administrator; review organization settings as the
message suggests. Do not promise retraining or a timeline.

**When to Contact Support**
When the customer needs the cause, retraining, or confirmation of recovery.

---

### 1.5 "My organization is inactive / features return `ORGANIZATION_INACTIVE`"

**Question / Symptom**
Operations fail with `403 ORGANIZATION_INACTIVE` (for example Agent heartbeat or
behavior data ingest), or the workspace appears restricted.

**What It Means**
The organization's `isActive` flag is false. Components that check it reject
work with `ORGANIZATION_INACTIVE`.

**Possible Causes**
- Confirmed: organization deactivated/suspended in the platform.
- Unverified: the business reason for deactivation.

**What to Check**
- Organization status shown in the workspace.
- Whether other members see the same restriction.

**Recommended Next Step**
Contact the organization owner or Zero Plus support to resolve the organization
status.

**When to Contact Support**
Always, for an inactive organization — this is not self-serviceable from the
dashboard.

---

### 1.6 "The dashboard warns that servers are in MONITOR_ONLY (`MONITOR_ONLY_SERVERS`)"

**Question / Symptom**
Attention item: "{N} سيرفر يعمل بوضع MONITOR_ONLY (مراقبة بدون حظر)."

**What It Means**
One or more servers are configured in monitor-only mode: the Gateway monitors
and forwards requests without enforcing blocks. This is a deliberate mode, not
a fault.

**Possible Causes**
- Confirmed: server policy/mode set to `MONITOR_ONLY`.
- Confirmed: in `MONITOR_ONLY`, behavior analytics are not collected (analytics
  require final `ALLOW`).

**What to Check**
- Server settings and policy for the affected servers.
- Events page: decisions appear as `MONITOR`.

**Recommended Next Step**
If the customer wants enforcement, an authorized administrator can switch the
server out of monitor-only mode according to the product UI. Do not change it
for them and do not recommend it unless they ask.

**When to Contact Support**
When the customer did not configure monitor-only mode but servers are in it.

---

## 2. Server Setup

### 2.1 "My ORIGIN server is stuck in PENDING"

**Question / Symptom**
A server with setup mode `ORIGIN` shows status `PENDING`.

**What It Means**
For `ORIGIN`, status is computed as: `!gatewayReachable → PENDING`. So the
Gateway has not yet confirmed reachability for this host. It is not a statement
about the origin being down.

**Possible Causes**
- Confirmed: `gatewayReachable = false` (DNS not routed/verified, or the Gateway
  cannot reach the host yet).
- Confirmed: no completed health/probe report has been recorded yet.
- Possible but unverified: DNS propagation delay.

**What to Check**
- Server details: DNS verification state, `gatewayReachable`, `originReachable`,
  `probeRecommendation`.
- DNS records for the domain point to the Zero Plus Gateway.

**Recommended Next Step**
Complete DNS ownership/routing verification and wait for the next health report.
Then re-check status.

**When to Contact Support**
When DNS is verified and routing is correct but `gatewayReachable` stays false.

---

### 2.2 "My ORIGIN server is OFFLINE"

**Question / Symptom**
An `ORIGIN` server shows `OFFLINE`.

**What It Means**
For `ORIGIN`: `gatewayReachable = true` and `originReachable = false`. The
Gateway is reachable, but the origin server did not respond successfully.

**Possible Causes**
- Confirmed: origin service down or not listening on the configured origin port.
- Confirmed: firewall/network blocking the Gateway from reaching the origin.
- Confirmed: origin returns errors/TLS failures that fail the reachability
  probe.
- Possible but unverified: temporary network interruption.

**What to Check**
- `originReachable`, `avgResponseTimeMs`, `probeRecommendation` on the server.
- Whether the origin is reachable from outside the platform.
- Recent events and health/probe history.

**Recommended Next Step**
Restore the origin service or allow the Gateway to reach it; then wait for the
next health report. Do not disable security controls to test.

**When to Contact Support**
When the origin is confirmed reachable publicly but Zero Plus still reports
`originReachable = false`.

---

### 2.3 "My GUARD server is stuck in PENDING"

**Question / Symptom**
A server with setup mode `GUARD` stays `PENDING` even though the Agent was
installed.

**What It Means**
`computeGuardStatus` returns `PENDING` whenever `lastAgentAt` is null. A Hub
peer report alone does not create a heartbeat. So `PENDING` means: no Agent
heartbeat has been accepted yet.

**Possible Causes**
- Confirmed: Agent not installed, not started, or not enrolled (missing token /
  server ID / API base URL).
- Confirmed: Agent cannot reach the Backend (network, TLS, wrong heartbeat
  path).
- Confirmed: Agent stopped after a `401`/`403` heartbeat response.
- Possible but unverified: installer artifacts or URL mismatch (see 3.8).

**What to Check**
- Servers → Agent status: `hasToken`, `lastAgentAt`, `isFresh`.
- Agent service/task is running; Agent logs (without sharing tokens).
- `ZP_HEARTBEAT_PATH` starts with `/`; API URL is reachable.

**Recommended Next Step**
Complete Agent enrollment using the enable/rotate flow, update the Agent
configuration, and start the Agent. If the token is uncertain, rotate it and
reconfigure the Agent.

**When to Contact Support**
When the Agent runs, logs show successful requests, and `lastAgentAt` is still
null.

---

### 2.4 "My GUARD server is OFFLINE"

**Question / Symptom**
A `GUARD` server shows `OFFLINE`.

**What It Means**
For `GUARD`, status is `OFFLINE` when `tunnelUp = false` **or** the heartbeat is
stale (`now − lastAgentAt > GUARD_HEARTBEAT_STALE_SEC`, default 120 s). The
Agent may still be running — see 4.1.

**Possible Causes**
- Confirmed: heartbeat is stale (Agent stopped, crashed, restarting, or blocked
  by network).
- Confirmed: Agent reports `tunnelUp = false` (local WireGuard interface
  down/degraded, or no healthy handshake).
- Confirmed: the Gateway Hub reports a stale handshake
  (`hubLastHandshakeAt` older than `HUB_HANDSHAKE_STALE_SEC`, default 180 s),
  which forces `tunnelUp = false`.
- Confirmed: the stale-Agent sweeper marked the server `OFFLINE` and cleared
  tunnel fields.
- Confirmed: the Agent was disabled (status becomes `OFFLINE` if it had
  heartbeated before, otherwise `PENDING`).

**What to Check**
- `agent-status`: `isFresh`, `lastAgentAt`, `tunnelUp`, `lastHandshakeAgeSec`,
  `tunnelInterface`.
- Agent service/task state and logs.
- Gateway WireGuard status (operator-side) for the peer handshake.

**Recommended Next Step**
Restore the Agent process and tunnel; after fixing the underlying cause, restart
the Agent (verified startup path re-runs tunnel bring-up). Do not restart
repeatedly without fixing a `401`/`403` authentication cause.

**When to Contact Support**
When heartbeats are fresh, the Agent reports the tunnel up, and the server still
shows `OFFLINE` (possible Hub handshake/reporting issue).

---

### 2.5 "My GUARD server is DEGRADED"

**Question / Symptom**
A `GUARD` server is `DEGRADED` although the Agent is online.

**What It Means**
For `GUARD`, `DEGRADED` means the tunnel and heartbeat are present but health or
latency is degraded: stored `avgResponseTimeMs ≥ SERVER_DEGRADED_RESPONSE_MS`
(default 2,000 ms), or the heartbeat reported `originOk = false` while the
computed status was `ONLINE`.

**Possible Causes**
- Confirmed: origin latency at or above the degraded threshold.
- Confirmed: heartbeat reported `originOk = false` (the Agent's optional origin
  health check failed).
- Confirmed: the server is in `MAINTENANCE` (a separate status, not `DEGRADED`).

**What to Check**
- `agentOriginOk`, `agentOriginLatMs`, `agentOriginStatusCode`,
  `agentOriginError`, `avgResponseTimeMs`.
- Origin application performance.

**Recommended Next Step**
Investigate origin latency/health. This is not a tunnel-down condition; do not
tell the customer to reinstall the Agent for `DEGRADED`.

**When to Contact Support**
When origin health is normal but status remains `DEGRADED` with no matching
latency or `originOk=false` evidence.

---

### 2.6 "Enabling the tunnel fails with `409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE`"

**Question / Symptom**
The customer tries to enable the Agent tunnel and receives
`409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE`.

**What It Means**
The server's setup mode is `ORIGIN`. `setupMode` is immutable, and the tunnel /
Agent enablement applies only to `GUARD` servers.

**Possible Causes**
- Confirmed: server is `ORIGIN`.
- Confirmed: setup mode cannot be changed on an existing server.

**What to Check**
- The server's setup mode in Servers.

**Recommended Next Step**
If the customer needs `GUARD`, they must create a new server configured as
`GUARD`; an `ORIGIN` server cannot be converted.

**When to Contact Support**
When the server is already `GUARD` but the API still returns this code.

---

### 2.7 "Enabling the tunnel fails with `409 AGENT_TOKEN_ALREADY_ISSUED`"

**Question / Symptom**
`409 AGENT_TOKEN_ALREADY_ISSUED` when enabling the tunnel.

**What It Means**
An Agent token already exists, `rotateToken` was not requested, and the raw token
is not stored (production default), so the product cannot show the existing
token again.

**Possible Causes**
- Confirmed: token already issued and raw token not stored.

**What to Check**
- Whether the customer already enabled the tunnel before.

**Recommended Next Step**
Use the rotate-agent-token action (or enable with rotation) to issue a new token
and install command. Rotation invalidates the old token.

**When to Contact Support**
If rotation fails with a server error.

---

### 2.8 "Enabling/rotating the Agent returns 500, but logs mention `AGENT_API_BASE_URL_NOT_CONFIGURED`"

**Question / Symptom**
The UI/API shows `500 INTERNAL_ERROR`; logs mention
`AGENT_API_BASE_URL_NOT_CONFIGURED`.

**What It Means**
The Backend is missing `AGENT_API_BASE_URL`, so it cannot build the install
command. The service raises a 503 `AgentServiceError`, but the generic route
handler maps 5xx service errors to `500 INTERNAL_ERROR`. The token state may
already have been updated before the command build failed.

**Possible Causes**
- Confirmed: `AGENT_API_BASE_URL` is not configured.
- Confirmed: route-level mapping of 5xx `AgentServiceError` to 500.

**What to Check**
- Operator/Backend logs for the underlying code.
- Whether a token was already persisted (Agent token state).

**Recommended Next Step**
This requires the operator/deployment administrator to configure
`AGENT_API_BASE_URL`. After it is fixed, retry with rotation if a token was
already persisted. Do not ask the customer to edit environment files themselves
unless they operate the deployment.

**When to Contact Support**
Always for this configuration error.

---

## 3. Agent

### 3.1 "The Agent is installed but sends no heartbeats"

**Question / Symptom**
The Agent service is running, but the server stays `PENDING` and `lastAgentAt`
is null.

**What It Means**
The Backend has not accepted a heartbeat from the Agent. Installation alone does
not enroll the Agent.

**Possible Causes**
- Confirmed: missing or incomplete `apiBaseUrl`, token, or `serverId` in the
  Agent configuration.
- Confirmed: wrong `ZP_HEARTBEAT_PATH` (must start with `/`).
- Confirmed: Backend API not reachable (network, TLS, proxy).
- Confirmed: explicit env file path missing or invalid configuration values.
- Possible but unverified: installer/version mismatch (3.8).

**What to Check**
- Agent service/task status and its log output.
- The Agent env/config file exists and has the expected keys (do **not** paste
  the token into chat).
- The API base URL is reachable from the Agent host.
- `serverId` matches the server.

**Recommended Next Step**
Reissue credentials with token rotation, update the Agent configuration, and
restart the Agent. Then check `lastAgentAt` / `isFresh`.

**When to Contact Support**
When the Agent logs show successful heartbeat responses but the dashboard still
shows no heartbeat.

---

### 3.2 "The Agent stopped heartbeating after a `401` or `403`"

**Question / Symptom**
Heartbeats stop; logs show `401 INVALID_AGENT_TOKEN`, `403 ORGANIZATION_INACTIVE`,
or `403 SERVER_ID_MISMATCH`; on Linux with systemd the service may appear to
restart repeatedly.

**What It Means**
The heartbeat was rejected. Verified Agent behaviour: the heartbeat loop stops
on `401`/`403` and the Agent shuts down (bringing the tunnel down). With
`Restart=always`, systemd restarts the process, which can create a restart loop
without fixing the cause.

**Possible Causes**
- Confirmed: token invalid or revoked (rotation/disable revokes the old token).
- Confirmed: organization inactive (`403 ORGANIZATION_INACTIVE`).
- Confirmed: `serverId` mismatch (`403 SERVER_ID_MISMATCH`).
- Confirmed: the server was deleted.

**What to Check**
- Whether the token was recently rotated or the Agent disabled/re-enabled.
- The server still exists and its ID matches the Agent config.
- Organization active status.

**Recommended Next Step**
Rotate the Agent token, update the Agent configuration with the new token, and
restart the Agent once. Do not loop restarts with an old token.

**When to Contact Support**
If a freshly rotated token still returns `401`, or if the organization is
inactive and should not be.

---

### 3.3 "Linux installation fails"

**Question / Symptom**
The Linux installer exits with an error.

**What It Means**
The installer enforces its prerequisites.

**Possible Causes**
- Confirmed: not running on Linux, not root, `curl` missing, or
  systemd/`systemctl` missing.

**What to Check**
- Operating system, privileges, and presence of `curl` and `systemctl`.

**Recommended Next Step**
Run the installer as root on a supported Linux host with `curl` and systemd
available. Do not bypass the checks.

**When to Contact Support**
When prerequisites are satisfied and installation still fails (include installer
log without secrets).

---

### 3.4 "Bundle-mode installation fails"

**Question / Symptom**
Installation in bundle mode fails.

**What It Means**
Bundle mode requires Node.js 20 or newer on the host.

**Possible Causes**
- Confirmed: Node.js missing or older than 20.

**What to Check**
- Node.js availability and version on the host.

**Recommended Next Step**
Use binary mode if a compatible binary is available, or provide Node.js ≥ 20.
Do not invent package-manager commands; follow the customer's own OS tooling.

**When to Contact Support**
When Node.js ≥ 20 is present and bundle installation still fails.

---

### 3.5 "Windows service installation fails"

**Question / Symptom**
`-UseWindowsService` fails.

**What It Means**
Windows service mode requires the native `.exe` and WireGuard for Windows tools.

**Possible Causes**
- Confirmed: attempted in bundle mode, or `wireguard.exe`/`wg.exe` missing.

**What to Check**
- Install mode (binary vs bundle) and presence of WireGuard for Windows tools.

**Recommended Next Step**
Use binary installation and ensure WireGuard for Windows tools are installed.
Do not recommend disabling the service requirement.

**When to Contact Support**
When binary mode and WireGuard tools are present and the service still fails.

---

### 3.6 "Agent logs `WG_NOT_INSTALLED`, `PERMISSION_DENIED`, `CONFIG_MISSING`, or `PARSE_FAILED`"

**Question / Symptom**
Agent tunnel logs show one of these errors; heartbeats may continue in degraded
mode.

**What It Means**
The Agent cannot bring up WireGuard because the tools, privileges, or config are
not usable.

**Possible Causes**
- Confirmed: WireGuard tools not installed (`WG_NOT_INSTALLED`).
- Confirmed: Agent not running as root/privileged (`PERMISSION_DENIED`).
- Confirmed: tunnel config missing, unreadable, invalid, or path/name mismatch
  (`CONFIG_MISSING`, `PARSE_FAILED`).

**What to Check**
- WireGuard tools are installed on the host.
- The Agent runs as root/privileged service (Linux `0600` config).
- The tunnel interface/config name matches the expected interface.

**Recommended Next Step**
Fix host prerequisites (install WireGuard tools, run the Agent with required
privileges, correct the config), then restart the Agent. Verified: there is no
in-process automatic retry for a failed initial tunnel bring-up.

**When to Contact Support**
When prerequisites are satisfied and the tunnel still fails with these codes.

---

### 3.7 "Agent logs `IDENTITY_INVALID`"

**Question / Symptom**
The Agent logs `IDENTITY_INVALID` and the tunnel does not come up.

**What It Means**
The local tunnel identity file (`<dataDir>/tunnel.key`) is invalid/corrupted and
the Agent refuses to replace it automatically.

**Possible Causes**
- Confirmed: corrupted or invalid local key file.

**What to Check**
- Whether the identity file was modified/corrupted.
- Agent logs around startup.

**Recommended Next Step**
This requires controlled operator intervention on the host's local identity
file. No automatic replacement exists; do not advise deleting arbitrary files.
If the operator decides to remove the invalid identity file, the Agent can
generate/register a new key on restart — treat this as an operator decision with
its own risk, not a routine customer step.

**When to Contact Support**
Always — this is an operator-level recovery.

---

### 3.8 "Installer download fails or checksum verification fails"

**Question / Symptom**
The install script URL returns 404/network error, or checksum verification
fails.

**What It Means**
The installer could not fetch or verify its artifacts.

**Possible Causes**
- Confirmed: the Backend default installer URL/release tag may not match the
  actual published release location; network/proxy blocks; override variables
  unset.
- Confirmed: artifact mismatch, truncated download, or missing `checksums.txt`;
  an explicit checksums URL failure is fatal on Linux.
- Unverified: whether the default release URLs are currently reachable.

**What to Check**
- Installer log and the URL being used.
- Whether `AGENT_INSTALL_SCRIPT_URL` / `AGENT_WINDOWS_INSTALL_SCRIPT_URL` or
  installer `-Repo`/`--repo`/`-Version`/`--version` overrides are needed.
- Checksum file availability.

**Recommended Next Step**
Use the correct release location/version configured by the deployment
administrator and retry. Do not advise skipping checksum verification in
production; if a skip switch is used, treat it as a controlled risk decision.

**When to Contact Support**
When the release location is correct and downloads/checksums still fail.

---

## 4. WireGuard Tunnel and GUARD Mode

**Read this first.** These states are **not equivalent**: Agent process running
≠ Agent heartbeat received ≠ Gateway peer registered ≠ WireGuard handshake
established ≠ origin reachable. Diagnose them in that order.

### 4.1 "The Agent is running and heartbeats are fresh, but the GUARD server is OFFLINE"

**Question / Symptom**
`isFresh = true`, the Agent logs heartbeats, yet the server status is `OFFLINE`.

**What It Means**
The heartbeat is arriving, but `tunnelUp` is false. `OFFLINE` for `GUARD` is
driven by `tunnelUp = false` or a stale heartbeat; since the heartbeat is fresh,
the tunnel is the failing part.

**Possible Causes**
- Confirmed: the Agent reports `tunnelUp = false` (local WireGuard interface down
  or degraded, or no valid handshake within the threshold).
- Confirmed: the Gateway Hub reports a stale handshake
  (`hubLastHandshakeAt` older than `HUB_HANDSHAKE_STALE_SEC`, default 180 s),
  which forces `tunnelUp = false` even if the Agent's local interface is up.
- Confirmed: the stale-Agent sweeper cleared tunnel fields and set `OFFLINE`.
- Confirmed: tunnel bring-up failed at startup and there is no automatic retry.

**What to Check**
- `agent-status`: `tunnelUp`, `lastHandshakeAgeSec`, `tunnelPeerIp`,
  `tunnelInterface`.
- Agent tunnel logs (local WireGuard state).
- Gateway WireGuard monitor/Hub state (operator side).

**Recommended Next Step**
Fix the local tunnel cause (WireGuard tools, privileges, config, handshake
path), then restart the Agent once. If the local tunnel is up but the Hub
handshake stays stale, the operator must check the Gateway WireGuard
monitor/Hub reporting.

**When to Contact Support**
When the Agent reports a healthy local tunnel and the server stays `OFFLINE`
(tunnelUp forced false by the Hub or peer-status reporting).

---

### 4.2 "The Agent tunnel state is `degraded`"

**Question / Symptom**
Agent tunnel logs/status show `degraded`.

**What It Means**
The interface is up but not healthy: no valid handshake within the threshold
(default `DEFAULT_MAX_HANDSHAKE_AGE_SEC = 180`), or tunnel stats are not healthy.

**Possible Causes**
- Confirmed: handshake not established or older than the threshold.
- Confirmed: WireGuard command/stat read issues or interface not fully up.

**What to Check**
- Agent tunnel logs and handshake age.
- Host network path to the Gateway Hub endpoint.

**Recommended Next Step**
Restore connectivity between the Agent host and the Gateway Hub (network/firewall
/UDP), then verify the handshake. Restart the Agent only after the cause is
addressed.

**When to Contact Support**
When the host can reach the Gateway but no handshake is established.

---

### 4.3 "Visitor requests to my GUARD server return 503"

**Question / Symptom**
Visitors receive `503` from the Gateway for a `GUARD` server.

**What It Means**
The Gateway's proxy gate refuses to route to the Guard target. Verified gates:
a GUARD target missing `tunnelPeerIp` returns `503`; a GUARD target with
`tunnelUp = false` returns `503`; server status `OFFLINE` or `MAINTENANCE`
rejects routing; a Backend resolution failure returns `503` "Unable to resolve
protected host".

**Possible Causes**
- Confirmed: `tunnelPeerIp` missing (registration incomplete).
- Confirmed: `tunnelUp = false` (see 4.1).
- Confirmed: server is `OFFLINE` or in `MAINTENANCE`.
- Confirmed: Backend could not resolve the protected host.
- Confirmed: cached GUARD state may lag up to 10 s (GUARD cache TTL), although a
  cached `tunnelUp = false` triggers re-resolution.

**What to Check**
- Server `status`, `tunnelUp`, `tunnelPeerIp`.
- Agent tunnel state (4.1).
- Whether the server is in maintenance.

**Recommended Next Step**
Resolve the tunnel/registration/maintenance cause first; then allow for cache
TTL and re-test.

**When to Contact Support**
When the server is `ONLINE`, `tunnelUp = true`, `tunnelPeerIp` is set, and
visitors still receive `503`.

---

### 4.4 "Visitor requests to my GUARD server return 502 or 504"

**Question / Symptom**
Visitors receive `502` or `504` from the Gateway for a `GUARD` server.

**What It Means**
The request was routed into the tunnel to `tunnelPeerIp:originPort`, but the
upstream connection failed (`502`) or timed out (`504`).

**Possible Causes**
- Confirmed: the target service on the Guard host is not listening on the
  expected `originPort`.
- Confirmed: host firewall or service issue on the Guard host.
- Possible but unverified: origin application overload.

**What to Check**
- The origin service on the Guard host is running and listening on the
  configured port.
- Server-side application logs on the Guard host.

**Recommended Next Step**
Fix the origin service/firewall on the Guard host. This is outside the Agent's
control; reinstalling the Agent will not fix a failing origin application.

**When to Contact Support**
When the origin service is verified healthy on the Guard host and 502/504
persist.

---

### 4.5 "The tunnel disappears during maintenance"

**Question / Symptom**
During a maintenance window the Agent's peer/tunnel is removed or routing stops.

**What It Means**
The Backend's desired peer list excludes servers in `MAINTENANCE`; the Gateway
reconcile removes undesired peers. This is verified behaviour, not a fault.

**Possible Causes**
- Confirmed: server status `MAINTENANCE` → peer removed by reconcile.
- Confirmed: after maintenance ends, re-registration/reconciliation is needed
  before routing resumes.

**What to Check**
- Server maintenance state and status.
- Agent tunnel state after maintenance ends.
- Whether `tunnelPeerIp`/registration fields are still present.

**Recommended Next Step**
After ending maintenance, verify the server returns to `ONLINE` and the peer is
re-registered (Agent restart re-runs provisioning if needed). Plan maintenance
windows with this behaviour in mind.

**When to Contact Support**
When the server is out of maintenance and `ONLINE` but routing/peer state does
not recover.

---

### 4.6 "Gateway WireGuard features are unavailable / Hub not initialized"

**Question / Symptom**
Internal calls return `503 HUB_NOT_INITIALIZED`; tunnel peers are not managed.

**What It Means**
The Gateway WireGuard Hub is disabled or failed to initialize. `WG_ENABLED`
defaults to false; when enabled, Hub initialization failure aborts Gateway
startup. The reconcile/monitor schedulers are enabled by the Gateway server
entrypoint when WG is enabled.

**Possible Causes**
- Confirmed: `WG_ENABLED=false` (default) so the Gateway skips Hub, reconcile,
  and monitor.
- Confirmed: required Hub environment variables missing/invalid, or `wg`/`ip`
  tools or permissions unavailable.

**What to Check**
- Gateway startup logs and WireGuard configuration (operator side).
- Required Hub environment variables and tool availability.

**Recommended Next Step**
This is an operator/deployment task: enable WG, configure Hub variables, ensure
`wg`/`ip` exist and permissions are correct, then restart the Gateway through
its normal service management.

**When to Contact Support**
Always for Hub initialization failures.

---

### 4.7 "Tunnel registration fails (`TUNNEL_HUB_NOT_CONFIGURED`, `RATE_LIMITED`, `GATEWAY_PEER_SYNC_FAILED`)"

**Question / Symptom**
Agent registration returns one of these errors.

**What It Means**
Registration could not complete: Hub configuration missing/invalid, rate limit
exceeded, or Gateway peer sync failed (the Backend rolls the DB back to the
previous key/IP on sync failure).

**Possible Causes**
- Confirmed: missing/invalid Backend Hub settings (`WG_TUNNEL_SUBNET`,
  `WG_HUB_PUBLIC_KEY`, `WG_HUB_ENDPOINT`, `WG_HUB_TUNNEL_IP`); public key must
  be valid 44-char format; subnet must be IPv4 `/16`–`/30`.
- Confirmed: more than 10 register attempts per minute for IP + token hash
  prefix (`429 RATE_LIMITED`, Agent retries within 1–30 s).
- Confirmed: Gateway unavailable, Gateway key mismatch (`401`), Hub not
  initialized, or WireGuard command error.
- Confirmed source gap: `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` can surface as a
  500 when no `GatewayTunnelClient` is wired.

**What to Check**
- Backend/Gateway logs for the specific code.
- Whether registration attempts are being repeated rapidly.
- Whether the Gateway Hub is initialized (4.6).

**Recommended Next Step**
Wait for the rate limit to clear if `RATE_LIMITED`. For configuration/sync
errors, the deployment operator must fix Hub settings/Gateway connectivity and
secret alignment, then let the Agent retry (restart the Agent once if needed).

**When to Contact Support**
For `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED`, `GATEWAY_PEER_SYNC_FAILED`, or any
Hub configuration error.

---

### 4.8 "Backend↔Gateway internal calls return 401/403"

**Question / Symptom**
Gateway peer sync or monitor calls fail with `401`/`403`; logs show
`MISSING_GATEWAY_KEY` or `INVALID_GATEWAY_KEY`.

**What It Means**
The shared internal keys are not aligned.

**Possible Causes**
- Confirmed: Backend incoming expects `GATEWAY_SECRET`; Backend outbound uses
  `GATEWAY_INTERNAL_KEY` or falls back to `GATEWAY_SECRET`; Gateway incoming
  uses `WG_INTERNAL_API_KEY` or falls back to `GATEWAY_INTERNAL_SECRET`
  (minimum 32 characters).
- Confirmed: `FORBIDDEN_SOURCE` occurs when the internal call does not originate
  from an internal address (the route fails closed even with `trustProxy`).

**What to Check**
- Secret alignment and minimum length (operator side; never ask the customer to
  paste secrets into chat).
- Source address of internal calls.

**Recommended Next Step**
Deployment operator aligns the configured secrets and restarts the affected
service through normal service management.

**When to Contact Support**
Always for internal authentication failures.

---

## 5. Behavior Tracking

### 5.1 "Behavior Tracking is enabled, but the page has no data"

**Question / Symptom**
The customer enabled Behavior Tracking but sees "No Data Yet" or empty
analytics.

**What It Means**
No accepted behavior data has reached the Backend. Enabling the policy flag
alone does not produce data; the snippet, routing, sampling, and Gateway switch
must all be in place.

**Possible Causes**
- Confirmed: snippet not installed, installed outside `</head>`, or installed on
  a site not served through the Gateway.
- Confirmed: tracking ID rotated and the installed snippet still uses the old
  ID.
- Confirmed: Gateway operational switch off (`BEHAVIOR_TRACKING_ENABLED` /
  `BEHAVIOR_TRACKING_SECRET` shorter than 32 characters).
- Confirmed: `behaviorSampleRate = 0`, or the visitor is not in the sample.
- Confirmed: the path is in `behaviorExcludedPaths`.
- Confirmed: `behaviorRequireConsent = true` and consent was never signalled.
- Confirmed: visitor browser sends DNT/GPC or blocks the cookie.
- Confirmed: traffic not routed through the Gateway (or `GUARD` tunnel down).
- Confirmed: all traffic was blocked/challenged (analytics accept `ALLOW` only),
  or behavior score ≥ 0.8 (excluded from analytics).
- Confirmed: data not flushed yet (sender every 45 s ± 15 s; last-seen updated at
  most once per 60 s).

**What to Check**
- Tracking Management badge: "Policy: Enabled/Disabled", state "No Data Yet" vs
  "Receiving Data", last-seen time.
- Snippet panel: tracking ID matches the installed snippet; script URL; excluded
  paths; sample rate; require consent.
- Server status and DNS/Gateway routing (and tunnel for `GUARD`).
- Visit the site yourself through the Gateway and wait a few minutes.

**Recommended Next Step**
Fix the missing prerequisite from the list above, starting with policy, snippet,
and routing. Then re-check the Tracking Management panel.

**When to Contact Support**
When the snippet is installed with the current tracking ID, the policy is
enabled, traffic flows through the Gateway, and still no data arrives after a
reasonable wait.

---

### 5.2 "The badge says 'No Data Yet' — is my script not loading?"

**Question / Symptom**
The customer asks whether "No Data Yet" means the script is broken or missing.

**What It Means**
It means no accepted data has arrived. It does **not** distinguish "script not
installed" from "script loaded but sent nothing", because no script-load signal
exists (`scriptLoadSignalSupported: false`; `LOADED_NO_DATA` is currently
unreachable).

**Possible Causes**
- Confirmed: any cause in 5.1.
- Confirmed: absence of a script-load confirmation mechanism.

**What to Check**
- Same checks as 5.1.
- Whether the snippet HTML is present on the live pages.

**Recommended Next Step**
Explain honestly that Zero Plus cannot confirm script load independently and
can only confirm whether data has been received. Help the customer verify the
snippet placement and routing.

**When to Contact Support**
When the customer needs script-load verification that the product does not
provide.

---

### 5.3 "The snippet is unavailable (503)"

**Question / Symptom**
The Tracking Snippet panel shows "Tracking script service is unavailable
(BEHAVIOR_TRACKER_SCRIPT_URL is not configured)" or the snippet request returns
503.

**What It Means**
The Backend has no `BEHAVIOR_TRACKER_SCRIPT_URL` configured, so it cannot
generate the script URL.

**Possible Causes**
- Confirmed: `BEHAVIOR_TRACKER_SCRIPT_URL` unset.
- Confirmed: configured value is invalid (bad URL or non-http(s)) → 500
  `INVALID_TRACKER_SCRIPT_URL`.

**What to Check**
- The error code from the snippet endpoint (503 vs 500).

**Recommended Next Step**
This is a deployment configuration task for the operator: set
`BEHAVIOR_TRACKER_SCRIPT_URL` to the Gateway tracker route (for example
`https://<gateway-host>/_zp/behavior/script/` prefix as configured for the
deployment). Do not guess the URL.

**When to Contact Support**
Always for this error.

---

### 5.4 "Analytics stopped after I rotated the tracking ID"

**Question / Symptom**
After rotating the Tracking ID, no new data appears.

**What It Means**
Rotation immediately invalidates older installed snippets; the Gateway script
route resolves the server by the current tracking ID only.

**Possible Causes**
- Confirmed: the website still has the old snippet.

**What to Check**
- Compare `data-tracking-id` in the installed snippet with the Tracking ID shown
  in Tracking Management.
- Whether the new snippet was pasted and deployed.

**Recommended Next Step**
Copy the new snippet and update the website; then wait for flush and re-check.
There is no grace period for the old tracking ID.

**When to Contact Support**
When the new snippet is deployed and no data arrives (follow 5.1 checks).

---

### 5.5 "Traffic exists, but behavior analytics are zero or low"

**Question / Symptom**
The customer sees traffic in Events but empty or small Behavior Analytics.

**What It Means**
Behavior analytics are not traffic analytics. They include only tracked,
sampled, non-excluded, non-simulation `ALLOW` sessions with a behavior score
below 0.8, and only after aggregation/flush.

**Possible Causes**
- Confirmed: most traffic is `BLOCK`/`CHALLENGE`/`RATE_LIMIT` (excluded).
- Confirmed: visitors are not sampled (`behaviorSampleRate`), or excluded paths
  cover the pages.
- Confirmed: behavior score ≥ 0.8 excluded from analytics.
- Confirmed: server is in `MONITOR_ONLY` (final decision `MONITOR`, analytics
  require `ALLOW`).
- Confirmed: bots that do not execute JavaScript produce no behavior data.
- Confirmed: selected date range or path filter does not cover the data (UTC
  days).

**What to Check**
- Event decisions breakdown for the same period.
- Policy sample rate and excluded paths.
- Date range and path filter.
- Server mode (monitor-only?).

**Recommended Next Step**
Explain the inclusion rules, widen the range/clear the filter, and confirm the
server is not in monitor-only mode if analytics are expected.

**When to Contact Support**
When all inclusion conditions appear satisfied and statistics remain empty
beyond the flush window.

---

### 5.6 "The behavior model failed / is not ready — is that why I have no data?"

**Question / Symptom**
The customer connects a model status warning or "not ready" model with empty
behavior statistics.

**What It Means**
No verified dependency exists between `behaviorModelStatus` and behavior
analytics or the rule-based behavior score. The Behavior page does not display
model status, and the dashboard warning `BEHAVIOR_MODEL_FAILED` is a separate
model-provisioning signal.

**Possible Causes**
- Confirmed: the model warning reflects `Organization.behaviorModelStatus =
  FAILED` (or a non-ready status elsewhere).
- Confirmed: empty statistics are caused by tracking/snippet/sampling/routing
  issues (5.1), not by the model status.

**What to Check**
- Tracking Management panel and the 5.1 checklist.
- The dashboard attention item text.

**Recommended Next Step**
Explain the separation: fix tracking/data flow first; treat the model warning as
a separate item for the organization administrator/support. Do not tell the
customer to wait for training before expecting statistics.

**When to Contact Support**
When the customer needs the model failure cause or recovery.

---

### 5.7 "Most clicks show as 'other'"

**Question / Symptom**
The User Interactions list is dominated by `other`.

**What It Means**
Element labels are restricted to an allowlist of tag categories (`button`, `a`,
`summary`, `label`, `input:submit`, `input:button`, `input:reset`,
`input:checkbox`, `input:radio`, plus `role=` variants). Everything else is
recorded as `"other"` because visible text is never collected.

**Possible Causes**
- Confirmed: clicks on elements outside the allowlist.
- Confirmed: privacy design (no visible text, no aria-label/title).

**What to Check**
- Whether the clicked elements are standard buttons/links with roles.

**Recommended Next Step**
Explain that this is expected privacy behaviour, not a data-quality bug. Do not
promise a setting to collect element text — none exists.

**When to Contact Support**
Not required; this is expected behaviour.

---

### 5.8 "The tracking script returns 404 or does not load"

**Question / Symptom**
The browser gets 404 or the script fails to load.

**What It Means**
The Gateway only serves the script route for a registered server whose
organization policy enables tracking; unregistered `/_zp/` paths return 404.

**Possible Causes**
- Confirmed: wrong script URL or wrong tracking ID in the URL.
- Confirmed: tracking disabled in policy (the route serves the disable script or
  does not resolve the server).
- Confirmed: the request is rate-limited (60 requests/minute) or the visitor's
  IP is blocked (`checkBan` applies to this route).
- Confirmed: `/_zp/` path not handled because the request did not reach the
  Gateway (DNS/routing issue).

**What to Check**
- Script URL in the snippet matches the deployment's tracker route.
- Tracking ID matches the current server ID.
- Policy enabled; DNS points to the Gateway.
- Whether the customer's own IP is blocked.

**Recommended Next Step**
Correct the URL/tracking ID or enable tracking; if the customer's IP was blocked
by their own policy, use a normal test client rather than asking to disable
security.

**When to Contact Support**
When URL, ID, policy, and routing are correct but the script still 404s.

---

## 6. AI Model and Training

### 6.1 "The AI model status stays PENDING or TRAINING"

**Question / Symptom**
The organization's AI model status is `PENDING` or `TRAINING` for a long time.

**What It Means**
`aiModelStatus` is a per-organization lifecycle value in
`NONE`/`PENDING`/`TRAINING`/`READY`/`FAILED`. `PENDING`/`TRAINING` mean a
provisioning/training state is recorded, not that the model is serving. Gateway
processing is fail-open without it.

**Possible Causes**
- Confirmed: the organization's model is still in a provisioning/training state.
- Confirmed: the Backend triggers model preparation in the background on events
  such as server creation, DNS verification, a server becoming healthy, and
  maintenance being disabled (per `product.md`).
- Unverified: training duration, queue position, and whether training actually
  started (AI Service not inspected).

**What to Check**
- Organization page model status (live updates).
- Whether the organization has servers that became healthy (trigger events).

**Recommended Next Step**
Do not promise a completion time. If the state persists, contact support to
investigate the AI Service side.

**When to Contact Support**
When the state has not changed after the triggering events, or the customer
needs a timeline.

---

### 6.2 "The AI model status is FAILED"

**Question / Symptom**
Organization model status is `FAILED`, or the dashboard shows `AI_MODEL_FAILED`.

**What It Means**
The last model-provisioning attempt failed. Security processing continues
fail-open (no AI contribution), and the request is not blocked because of this.

**Possible Causes**
- Confirmed: `aiModelStatus = FAILED`.
- Unverified: the specific training/serving error (AI Service not inspected).

**What to Check**
- Organization page status and any error details shown there.
- Recent events: AI contribution absent / degraded reasons.

**Recommended Next Step**
Refer to the organization administrator and support. Do not claim automatic
retraining.

**When to Contact Support**
Always.

---

### 6.3 "The AI didn't block / challenge a request I expected it to catch"

**Question / Symptom**
The customer expects the AI to have stopped a request, or sees no AI
recommendation on an event.

**What It Means**
The AI contributes an anomaly signal (the largest single weight, 30 of 100) and
its recommendation is merged **escalate-only** — it can make handling stricter,
never more permissive. It runs under a time budget with gating and load
shedding and fails open.

**Possible Causes**
- Confirmed: AI unavailable/timed out/shed (fail-open); the event may record
  degraded reasons such as `ai_timeout` or `ai_shed`.
- Confirmed: the risk score and policy still decide; the AI does not decide
  alone.
- Confirmed: the AI signal was present but below policy thresholds.
- Unverified: model quality on that specific request.

**What to Check**
- The event's risk score, components, `reasonDetails` (AI details if shown),
  and decision.
- Whether the organization's AI model is ready (6.1).

**Recommended Next Step**
Explain the escalate-only role and fail-open design; review policy thresholds
with the administrator if the customer wants stricter handling. Do not promise
detection accuracy.

**When to Contact Support**
When AI details are consistently absent while the model is `READY`, or the
customer suspects a defect.

---

### 6.4 "Is Gemini the same as the Zero Plus AI model?"

**Question / Symptom**
The customer conflates Gemini with the Zero Plus AI Service.

**What It Means**
They are different systems. The Zero Plus AI Service produces the anomaly signal
inside the Gateway request pipeline and has per-organization model lifecycle
status. Gemini is used by the Reports module for report text and the security
assistant chat.

**Possible Causes**
- Confirmed by architecture: separate components, separate responsibilities.

**What to Check**
- What the customer is asking about: request decisions (AI Service) vs report
  text/chat (Gemini).

**Recommended Next Step**
Explain the distinction and state that Gemini never authorizes or decides
`ALLOW`/`BLOCK`/`RATE_LIMIT`/`CHALLENGE` and cannot change configuration.

**When to Contact Support**
Not required unless the customer reports a specific malfunction.

---

### 6.5 "When will the behavior model be trained / why is there no behavior model status in Behavior Analytics?"

**Question / Symptom**
The customer asks about behavior model training or expects a model indicator on
the Behavior page.

**What It Means**
The Behavior Analytics page does not display behavior-model status, and no
training trigger, retry, or continuous-training loop for the behavior model was
found in the inspected Backend or Gateway. The schema fields
(`behaviorModelStatus`, timestamps, attempts, last error) exist, and the
dashboard reads `behaviorModelStatus` for the `BEHAVIOR_MODEL_FAILED` warning.

**Possible Causes**
- Confirmed: behavior model lifecycle is **Partially Implemented**; no writer
  found in inspected sources.
- Unverified: whether the AI Service writes these fields.

**What to Check**
- Organization page / dashboard warnings.
- Whether behavior data is flowing (Tracking Management).

**Recommended Next Step**
Do not promise training or readiness. Explain that behavior analytics and the
rule-based behavior score do not depend on a ready model; escalate model
lifecycle questions to support.

**When to Contact Support**
Whenever the customer needs behavior model provisioning or a failure cause.

---

## 7. Reports

### 7.1 "My report is stuck in PENDING"

**Question / Symptom**
A report stays `PENDING` and never shows content.

**What It Means**
The row was created and `201` returned; `generateAsync` should immediately mark
it `GENERATING`. If it stays `PENDING`, the background task did not run or did
not update the row (for example, the Backend process stopped right after
creation).

**Possible Causes**
- Confirmed: the Backend process restarted/stopped between row creation and the
  first update.
- Confirmed: there is no queue or recovery job that resumes interrupted
  generation.
- Possible but unverified: an unexpected runtime error before the first update
  (logged server-side).

**What to Check**
- Refresh the Reports list; check whether the status changes after a few seconds.
- Whether other reports created at the same time also stayed `PENDING`.

**Recommended Next Step**
Create a new report for the same period. There is no retry/resume action.

**When to Contact Support**
When reports repeatedly stay `PENDING` for all users.

---

### 7.2 "My report is stuck in GENERATING"

**Question / Symptom**
A report stays `GENERATING` for a long time.

**What It Means**
Generation started but never reached `READY` or `FAILED`. Gemini calls have a
120-second default timeout (configurable, minimum 5 s) with up to two retries,
so a normal generation should resolve to `READY` or `FAILED`. A row can remain
`GENERATING` if the Backend process stopped before the final update.

**Possible Causes**
- Confirmed: process restart/interruption during generation; no recovery job
  exists.
- Confirmed: long Gemini retry/timeout sequence (bounded by the timeout and two
  retries).
- Unverified: an unhandled error that prevented the `FAILED` update.

**What to Check**
- Wait for the maximum plausible duration (timeout plus retries) and refresh.
- Whether other reports are also stuck (suggests a Backend issue).

**Recommended Next Step**
Create a new report if it does not resolve. Do not claim it will resume.

**When to Contact Support**
When multiple reports stick in `GENERATING`, or the same issue repeats.

---

### 7.3 "My report says FAILED"

**Question / Symptom**
The report status is `FAILED`; the drawer shows "Generation failed" and an error
message.

**What It Means**
Generation ended with an error; `errorMessage` stores the cause (truncated to
1,000 characters). There is no retry endpoint.

**Possible Causes**
- Confirmed: Gemini configuration missing (`CONFIG_MISSING` — `GEMINI_API_KEY`
  unset).
- Confirmed: Gemini rate limit (`RATE_LIMITED`), unavailability
  (`SERVICE_UNAVAILABLE`), timeout (`TIMEOUT`), invalid request
  (`INVALID_REQUEST`), empty response (`EMPTY_RESPONSE`), or network failure
  (`NETWORK`) after retries.
- Confirmed: a non-Gemini error during data collection or the database update
  (message stored, or "فشل توليد التقرير").

**What to Check**
- The exact `errorMessage` shown in the drawer.
- Whether failures affect all reports (configuration/provider issue) or one
  report (transient).

**Recommended Next Step**
For transient provider errors, create a new report later. For `CONFIG_MISSING`
or repeated failures, escalate to support/operator.

**When to Contact Support**
When `CONFIG_MISSING` appears, or when failures persist across retries.

---

### 7.4 "The report is READY but the Executive summary is missing / sections look incomplete"

**Question / Symptom**
The report is `READY`, but there is no "Executive summary" block, or some of the
seven suggested sections are missing or merged.

**What It Means**
`summary` is extracted from a `SUMMARY:` line in the model output; if the model
did not emit that line, `summary` is `null` and the UI omits the block. The seven
sections are a **suggestion** in the system instruction, not an enforced
schema, so Gemini may omit, merge, or reorder them.

**Possible Causes**
- Confirmed: no `SUMMARY:` line in the output.
- Confirmed: suggested structure is not enforced.
- Confirmed: missing data may cause the model to state that data is
  insufficient.

**What to Check**
- The full `content` text (the summary line may still be present at the end, or
  simply absent).
- `metadata.stats` (via API) to understand sample size.

**Recommended Next Step**
Explain that the report text is complete as generated; the summary block depends
on the model emitting the `SUMMARY:` line. Create a new report if a fresh
generation is desired.

**When to Contact Support**
When content is empty despite `READY`, or reports consistently lack the summary.

---

### 7.5 "My report doesn't include behavior data"

**Question / Symptom**
The customer expects behavior analytics or behavior score in the report.

**What It Means**
Reports never include behavior data. The Reports module has no reference to
behavior data; `Report.includesBehaviorData` exists in the schema and is never
written (always false). There is no request field to opt in.

**Possible Causes**
- Confirmed by design: behavior data is not collected for reports.

**What to Check**
- Nothing to check in the report; direct the customer to Behavior Analytics for
  behavior statistics.

**Recommended Next Step**
Explain the separation. Do not offer a setting to enable behavior data in
reports — none exists.

**When to Contact Support**
Not required; this is expected behaviour.

---

### 7.6 "The report's event/blocked counts are lower than my dashboard"

**Question / Symptom**
`eventCount` or `blockedCount` in the report is much lower than the dashboard's
numbers.

**What It Means**
Reports use a capped, filtered sample: up to 3,000 events total; BLOCK/CHALLENGE
all (newest first); RATE_LIMIT every 5th of up to 3,000 fetched rows; ALLOW only
when `surgeDetected`; `MONITOR` never. `eventCount = totalEventsSampled` and
`blockedCount` is the BLOCK count among fetched critical events. They are not
period totals.

**Possible Causes**
- Confirmed: sampling and caps.
- Confirmed: critical events reaching the cap crowd out rate-limit and surge
  samples.
- Confirmed: the dashboard may use a different range/filter.

**What to Check**
- `periodStart`/`periodEnd` and `serverId` on the report vs the dashboard range.
- `metadata.stats` via the API for the sampled breakdown.

**Recommended Next Step**
Explain sampling. Use the Events page/dashboard for totals; use the report for
the narrative.

**When to Contact Support**
When `eventCount` is 0 while the same period clearly has BLOCK/CHALLENGE events
for the same server scope.

---

### 7.7 "The report is in English although my interface is Arabic"

**Question / Symptom**
The customer expects an Arabic report and receives English text.

**What It Means**
The Gemini report system instruction hardcodes English ("Write a clear,
professional report in English…"). Default titles and the completion
notification are Arabic. `Report.language` exists in the schema but is never
set, and there is no language field in the create request.

**Possible Causes**
- Confirmed: hardcoded English generation instruction; no language parameter.

**What to Check**
- Nothing to change in the UI; there is no language option.

**Recommended Next Step**
Explain the verified behaviour: report text and assistant replies are generated
in English; titles and notifications are Arabic; the interface is localized.
Do not promise Arabic report generation.

**When to Contact Support**
If the customer wants to report this as a product limitation.

---

### 7.8 "I can't delete a report / the delete button is missing"

**Question / Symptom**
No delete button, or `DELETE /reports/:id` returns `403 FORBIDDEN_ROLE`.

**What It Means**
Deletion is restricted to `OWNER` and `ADMIN` both in the UI and by the backend
`requireRole(["OWNER","ADMIN"])`.

**Possible Causes**
- Confirmed: the user's role is not `OWNER` or `ADMIN`.
- Confirmed: the report belongs to another organization → **404**
  `REPORT_NOT_FOUND` (not 403).

**What to Check**
- The user's role in Team.
- Whether the report ID belongs to the current organization.

**Recommended Next Step**
Ask an Owner or Admin to delete the report. Do not suggest changing roles unless
the customer's administrator decides to.

**When to Contact Support**
When the user is `OWNER`/`ADMIN` and deletion still returns 403/404
unexpectedly.

---

### 7.9 "Opening a report returns 404"

**Question / Symptom**
`GET /reports/:id` returns `404 REPORT_NOT_FOUND`.

**What It Means**
The report ID does not exist for the caller's organization (deleted, wrong ID,
or belongs to another organization).

**Possible Causes**
- Confirmed: report deleted.
- Confirmed: ID typo/invalid UUID (invalid UUID → **400** `VALIDATION_ERROR`,
  not 404).
- Confirmed: report belongs to a different organization.

**What to Check**
- The report list for the organization.
- Whether the report was recently deleted (a `deleted` socket event may have been
  sent).

**Recommended Next Step**
Refresh the list and open the report from there.

**When to Contact Support**
When the report appears in the list but its detail returns 404.

---

### 7.10 "I can't find the Marketing Analytics report type"

**Question / Symptom**
The customer asks for a `MARKETING_ANALYTICS` report.

**What It Means**
`MARKETING_ANALYTICS` exists only as a value in the `ReportType` database enum.
It is excluded from `REPORT_TYPES`, rejected by `POST /reports`, and has no UI
label or generation logic.

**Possible Causes**
- Confirmed: not implemented.

**What to Check**
- Nothing; the option does not exist in the product.

**Recommended Next Step**
Explain that only `PERIODIC`, `INCIDENT`, and `ON_DEMAND` are available.

**When to Contact Support**
If the customer needs that capability (product request).

---

### 7.11 "My Incident report doesn't focus on the event I linked"

**Question / Symptom**
The customer supplied `securityEventId` for an `INCIDENT` report but the report
looks like a general period summary.

**What It Means**
The `securityEventId` is validated (must belong to the organization) and stored
on the report row, but it is **not** used in data collection or the prompt. All
three report types share the same generation flow.

**Possible Causes**
- Confirmed: event linkage is metadata only.

**What to Check**
- Whether the event falls within `periodStart`–`periodEnd` (if not, it is not in
  the sample at all).
- Whether the event decision is one of the collected categories (BLOCK,
  CHALLENGE, RATE_LIMIT sampled, ALLOW surge).

**Recommended Next Step**
Choose a period that includes the incident and consider a server-scoped report.
Explain the current limitation honestly.

**When to Contact Support**
If the customer needs event-focused analysis (product limitation).

---

### 7.12 "Creating a report returns 400 VALIDATION_ERROR"

**Question / Symptom**
`POST /reports` returns `400` with `code: VALIDATION_ERROR` and `errors[]`.

**What It Means**
The request body failed validation.

**Possible Causes**
- Confirmed: `periodEnd` is not after `periodStart`.
- Confirmed: the period exceeds 31 days.
- Confirmed: `periodStart` is older than 365 days.
- Confirmed: `title` shorter than 3 or longer than 200 characters.
- Confirmed: `serverId` or `securityEventId` is not a valid UUID.
- Confirmed: an unknown field was sent (schema is strict).
- Confirmed: dates are not ISO 8601 UTC ending with `Z`.

**What to Check**
- The `errors[]` entries (field + message).

**Recommended Next Step**
Correct the specific field and resubmit. Use UTC timestamps ending in `Z`.

**When to Contact Support**
When a valid request is rejected with no clear field error.

---

## 8. Gemini Assistant

### 8.1 "The assistant says it doesn't have enough data / can't see my events"

**Question / Symptom**
The assistant replies that it lacks information about the customer's traffic or
events.

**What It Means**
The assistant only receives what the chat request supplies: the conversation
messages and, when `includeContext` is true (default), a 7-day aggregate context
(organization name and plan, server count, total events, blocked events, banned
IP count, up to 25 servers with domain/status/mode/safe RPS/probe). It does not
receive event lists, report contents, behavior data, policies, or IPs.

**Possible Causes**
- Confirmed: "Include context" is off (`includeContext: false`).
- Confirmed: the question requires event-level detail the context does not
  contain.
- Confirmed: the organization has no events in the last 7 days.
- Confirmed: `serverId` scoping excludes other servers (but `bannedIps` stays
  org-wide).

**What to Check**
- The "Use my data" / "Include context" toggle.
- The context chip in the chat footer ("{serverDomain} · 7d" or "7d org context").
- The server selector in the chat panel.

**Recommended Next Step**
Turn context on, clear the server restriction if appropriate, and ask a question
the context can answer (aggregate counts, server list). For event-level detail,
direct the customer to the Events page or a report.

**When to Contact Support**
When context is on and the assistant still reports no context.

---

### 8.2 "The assistant replies in English when I ask in Arabic"

**Question / Symptom**
The customer writes in Arabic and receives an English reply.

**What It Means**
The verified chat system instruction hardcodes: "Answer concisely and clearly
in English." This is a known conflict between the implementation and the desired
language-matching behaviour (recorded in `reports.md` and `rules.md`).

**Possible Causes**
- Confirmed: hardcoded English instruction in the Gemini chat client.

**What to Check**
- Nothing in the UI changes this; there is no language setting for the chat.

**Recommended Next Step**
Acknowledge the limitation honestly and do not claim the product supports
Arabic replies. Assist in Arabic where the assistant's own operating rules
require it, while noting that the underlying chat integration is instructed to
produce English. (Do not promise a fix or timeline.)

**When to Contact Support**
If the customer wants to report the limitation.

---

### 8.3 "The assistant won't discuss another server/organization or gives a generic answer"

**Question / Symptom**
The customer asks about a server that is not in the context, or about another
organization, and the assistant declines or lacks detail.

**What It Means**
The chat context is built only from the caller's organization and is capped at
25 servers; when `serverId` is provided, servers/events are restricted to it.
Tenant boundaries are enforced by the application context, not by the model.

**Possible Causes**
- Confirmed: more than 25 servers (the context truncates to 25).
- Confirmed: `serverId` scoping.
- Confirmed: the object belongs to another organization.

**What to Check**
- Whether the server appears in the customer's Servers list.
- The chat server selector.

**Recommended Next Step**
Remove the server filter or ask about servers within the first 25 returned. Never
suggest bypassing organization boundaries.

**When to Contact Support**
When a server the customer owns is missing from context due to the 25-server
cap and they need analysis (product limitation).

---

### 8.4 "The assistant won't create a report / change my settings / block an IP"

**Question / Symptom**
The customer asks the assistant to perform an action and it refuses or explains
it cannot.

**What It Means**
The assistant is text-in/text-out. It has no tools, no write endpoints, and no
ability to trigger product operations.

**Possible Causes**
- Confirmed by integration: no action capability exists.

**What to Check**
- Nothing; this is by design.

**Recommended Next Step**
Explain which screen performs the action (Reports page for reports, Policies for
policy, Reputation for bans) and that the customer must perform it there with
the required role.

**When to Contact Support**
Not required.

---

### 8.5 "The assistant chat returns an error (429 / 503 / 504 / 502)"

**Question / Symptom**
Sending a chat message fails with an error toast or HTTP error.

**What It Means**
The Gemini call failed. Error codes: `RATE_LIMITED` (429), `SERVICE_UNAVAILABLE`
(503), `TIMEOUT` (504), `EMPTY_RESPONSE`/`NETWORK` (502), `CONFIG_MISSING` (500),
`INVALID_REQUEST` (400).

**Possible Causes**
- Confirmed: Gemini rate limiting, temporary unavailability, timeout (120 s
  default), empty response, network error, or missing `GEMINI_API_KEY`.
- Confirmed: message/history limits exceeded → 400 `VALIDATION_ERROR`
  (message > 4,000 chars; history > 40 messages or > 48,000 chars).

**What to Check**
- The error message shown in the chat panel.
- Message length and conversation length (use Clear to reset history).

**Recommended Next Step**
For transient errors, retry later or clear the conversation. For
`CONFIG_MISSING`, escalate.

**When to Contact Support**
When `CONFIG_MISSING` appears or errors persist.

---

### 8.6 "My chat history disappeared"

**Question / Symptom**
After reloading or leaving the page, previous chat messages are gone.

**What It Means**
Chat is stateless on the server: no `AssistantConversation` or
`AssistantMessage` rows are written. History is sent by the browser and kept
only in the page component.

**Possible Causes**
- Confirmed: page reload/unmount clears history; no persistence exists.

**What to Check**
- Nothing to recover server-side.

**Recommended Next Step**
Explain that conversations are not saved; suggest copying the reply if needed
(the panel has a Copy button on assistant messages).

**When to Contact Support**
If the customer needs conversation history (product limitation).

---

### 8.7 "Is there a switch or daily limit for the assistant?"

**Question / Symptom**
The customer asks about enabling the assistant or a daily message quota.

**What It Means**
The schema has `Policy.assistantEnabled` (default `false`) and
`Policy.assistantDailyMessageLimit` (default `50`), but no inspected code reads
or enforces them. The chat route is available to any authenticated organization
member.

**Possible Causes**
- Confirmed: fields exist; enforcement not implemented in inspected code.

**What to Check**
- Nothing in the UI exposes these controls.

**Recommended Next Step**
Do not claim there is an enable switch or daily quota in effect. If the customer
needs one, treat it as a product request.

**When to Contact Support**
If the customer needs confirmation for their deployment.

---

## 9. Permissions and Access

### 9.1 "I get `403 FORBIDDEN_ROLE`"

**Question / Symptom**
An action fails with `403` and code `FORBIDDEN_ROLE` ("ليس لديك صلاحية لتنفيذ
هذا الإجراء").

**What It Means**
The user is authenticated but their role is not allowed for that action. In the
inspected code this check is used for report deletion (`OWNER`/`ADMIN`).

**Possible Causes**
- Confirmed: role is `ANALYST`, `VIEWER`, or a custom role without the required
  role.

**What to Check**
- The user's role in Team.

**Recommended Next Step**
Ask an Owner or Admin to perform the action or adjust the user's role/group
according to the organization's policy.

**When to Contact Support**
When the user's role should permit the action but the API still rejects it.

---

### 9.2 "I can't open Behavior Analytics"

**Question / Symptom**
The Behavior page shows "You don't have permission to view Behavior Analytics"
or the API returns a permission error.

**What It Means**
The page requires `behavior:view`. The route enforces permissions through the
permission system (the Behavior routes check `behavior:view`,
`behavior:snippet`, `behavior:manage`).

**Possible Causes**
- Confirmed: the user's role/group lacks `behavior:view`. Role defaults:
  `OWNER` all; `ADMIN` view/snippet/manage; `ANALYST` view/snippet; `VIEWER`
  view/snippet.

**What to Check**
- The user's role/permissions in Team.
- The exact message: the UI tells the user to ask an Owner or Admin for
  `behavior:view`.

**Recommended Next Step**
Ask an Owner or Admin to grant `behavior:view` (or the appropriate role).

**When to Contact Support**
When the permission is present and access is still denied.

---

### 9.3 "I can't see the snippet or the Rotate button"

**Question / Symptom**
The Tracking Management panel does not show the snippet or the rotate action.

**What It Means**
The snippet requires `behavior:snippet`; rotation requires `behavior:manage`.

**Possible Causes**
- Confirmed: role lacks `behavior:snippet` or `behavior:manage`. `ANALYST` and
  `VIEWER` have snippet but not manage; `ADMIN`/`OWNER` have both.

**What to Check**
- The user's permissions.

**Recommended Next Step**
Ask an Owner or Admin for the appropriate permission. Do not suggest sharing an
Owner's session or account.

**When to Contact Support**
When the permission is present but the control is missing.

---

### 9.4 "What is the difference between 401 and 403 here?"

**Question / Symptom**
The customer asks why they get one code and not the other.

**What It Means**
`401` (`UNAUTHORIZED`) means the request is not authenticated (missing, invalid,
or expired session/JWT). `403` means the request is authenticated but not
allowed: `FORBIDDEN_ROLE` (role restriction), `ORGANIZATION_INACTIVE` (inactive
organization), or `SERVER_ID_MISMATCH` (Agent header/body mismatch).

**Possible Causes**
- Confirmed: expired/missing token (401) vs role/organization/server mismatch
  (403).

**What to Check**
- Whether the user is signed in and the session is valid.
- The specific `code` field in the error response.

**Recommended Next Step**
Sign in again for 401. For 403, check role/organization/server identity.

**When to Contact Support**
When a valid session and correct role still produce 401/403.

---

### 9.5 "I don't have `reports:create`, but I could still create a report"

**Question / Symptom**
A customer notices the permission catalog lists `reports:create`, yet a
`VIEWER` can create reports.

**What It Means**
The RBAC catalog defines `reports:view`, `reports:create`, `reports:delete` and
route rules, but the Reports routes do not apply `enforceRoutePermissions`; they
enforce authentication only for create/read/chat, and role (`OWNER`/`ADMIN`) for
delete.

**Possible Causes**
- Confirmed: catalog rules are not applied on the Reports routes.

**What to Check**
- The user's actual role and the endpoint called.

**Recommended Next Step**
Explain the verified enforcement: any authenticated organization member can
create/read reports; only Owners/Admins can delete. Report the gap to support if
the organization requires stricter control.

**When to Contact Support**
If stricter report permissions are required.

---

### 9.6 "The button is visible, but the action fails" / "The button is hidden, is the API blocked?"

**Question / Symptom**
Frontend visibility and backend behaviour disagree.

**What It Means**
Frontend visibility is not proof of backend authorization, and hidden buttons
are not a security boundary. Verified examples: the New report button is not
role-gated (and the API also allows any authenticated member); the Delete button
is role-gated in the UI and the API enforces the same role; Behavior routes
enforce their permission names server-side.

**Possible Causes**
- Confirmed: UI and API enforcement differ by feature.

**What to Check**
- The actual error code from the API call.

**Recommended Next Step**
Rely on the API's error code and the verified enforcement described in
`behavior.md` and `reports.md`, not on whether a control is visible.

**When to Contact Support**
When the API's behaviour contradicts the verified enforcement.

---

## 10. General Product Limitations

### 10.1 "Is this feature unavailable, broken, or just empty?"

**Question / Symptom**
The customer cannot tell why a feature is not showing what they expect.

**What It Means**
Use this five-way distinction:

| Situation | Meaning | Example |
|---|---|---|
| **Unavailable** | The capability does not exist for customers | `MARKETING_ANALYTICS` report type; consent-management UI; behavior shadow mode; report scheduler |
| **Partially Implemented** | Some code/fields exist, full behaviour not wired | Behavior model lifecycle writer; behavior-driven forced challenge; AI behavior-score fusion; Agent tunnel client wiring |
| **Enabled but no data** | Feature works, no qualifying data yet | Behavior analytics empty because no accepted `ALLOW` sessions; dashboard zero because no traffic |
| **Failed** | The operation ran and recorded an error | Report `FAILED` with `errorMessage`; AI model `FAILED`; behavior model `FAILED` |
| **Not visible to the current user** | Role/permission hides it | Delete report button for non-Admin; Behavior page without `behavior:view` |

**Possible Causes**
- Confirmed: one of the five categories above.

**What to Check**
- The feature's status fields (report `status`, model status, tracking state,
  server status).
- The user's role.
- The verified knowledge documents for whether the capability exists.

**Recommended Next Step**
Classify the situation using the table and respond accordingly; never present a
partially implemented or unavailable capability as working.

**When to Contact Support**
When the classification is "Failed" and the customer needs a cause or recovery.

---

### 10.2 "The assistant mentioned a page/feature I can't find"

**Question / Symptom**
The customer cannot find a page, control, or setting that was suggested.

**What It Means**
The assistant must not direct customers to pages, routes, controls, or settings
that are not available in the current dashboard. Some capabilities exist only
in the schema, only in code, or not at all.

**Possible Causes**
- Confirmed: the suggested capability is unavailable or partially implemented
  (10.1).
- Possible: the user lacks permission to see it.

**What to Check**
- The user's role/permissions.
- Whether the capability is listed as available in the verified knowledge base.

**Recommended Next Step**
Correct the guidance and point to an existing screen. If the capability does not
exist, say so plainly.

**When to Contact Support**
If the customer was told about a feature that should exist.

---

### 10.3 "How do I turn on behavior shadow mode?"

**Question / Symptom**
The customer asks for a behavior shadow/active mode.

**What It Means**
There is no behavior-specific Shadow Mode or Active Mode. Tracking is enabled or
disabled. `MONITOR_ONLY` is a separate server mode; in it, behavior analytics are
not collected because analytics require final `ALLOW`.

**Possible Causes**
- Confirmed: no such mode exists in the behavior module.

**What to Check**
- Whether the customer actually means the server's `MONITOR_ONLY` mode.

**Recommended Next Step**
Explain the difference; do not promise a shadow mode.

**When to Contact Support**
Not required.

---

### 10.4 "Why aren't my Periodic reports arriving automatically?"

**Question / Symptom**
The customer expects scheduled periodic reports.

**What It Means**
There is no scheduler in the Reports module. `PERIODIC` is a label/default title
for a report over a chosen period; each report must be created explicitly.

**Possible Causes**
- Confirmed: no scheduler exists.

**What to Check**
- Nothing; there is no schedule setting.

**Recommended Next Step**
Explain that reports are created on demand with the Periodic type.

**When to Contact Support**
If the customer wants scheduling (product request).

---

### 10.5 "Where do I configure consent for behavior tracking?"

**Question / Symptom**
The customer looks for a consent banner, consent records, or a consent API.

**What It Means**
Zero Plus has only a policy flag (`behaviorRequireConsent`) and a client-side
gate (`window.__ZP_BEHAVIOR_CONSENT__` / `cfg.consentGranted`). There is no
consent-management UI, API, or record.

**Possible Causes**
- Confirmed: no consent management exists.

**What to Check**
- Policy → Behavior Tracking → Require Consent setting.
- The website's own consent wiring.

**Recommended Next Step**
Explain that the customer's own website must set the consent signal, and that
Zero Plus does not provide or record consent and does not determine legal
compliance. Label any privacy advice as general guidance.

**When to Contact Support**
If the customer needs integration details for the consent global.

---

### 10.6 "Does the Agent harden my server (firewall/SSH)?"

**Question / Symptom**
The customer expects `ZP_HARDEN` or SSH settings to modify host security.

**What It Means**
The Agent's hardening modules are zero-byte; the flags are parsed but no
implementation exists. Host firewall/SSH must be managed externally.

**Possible Causes**
- Confirmed: not implemented.

**What to Check**
- Nothing in the Agent; use the host's own tooling.

**Recommended Next Step**
Tell the customer hardening is not implemented; they should manage host
firewall/SSH with their own tools. Do not recommend running arbitrary commands.

**When to Contact Support**
If the customer needs host-hardening guidance beyond the product (general
guidance only).

---

### 10.7 "How do I uninstall/decommission the Agent?"

**Question / Symptom**
The customer wants to remove the Agent from a host.

**What It Means**
No dedicated uninstall/decommission script was found in the inspected Agent
installers. The supported product-side path is to disable/delete the Agent or
server from the dashboard (which removes peer state and can revoke the token);
removing the host service/task requires the host's own service tooling.

**Possible Causes**
- Confirmed: no uninstall script in inspected files.

**What to Check**
- Whether the customer wants to keep the server in Zero Plus (disable) or remove
  it entirely (delete).

**Recommended Next Step**
Use the dashboard's disable/delete flow for the Zero Plus side; the customer's
operator removes the local service/task using OS tooling. Do not invent removal
commands.

**When to Contact Support**
If the customer needs confirmation about leftover local files or identity keys.

---

### 10.8 "Do you have an SLA / how fast will support respond?"

**Question / Symptom**
The customer asks for response times or guarantees.

**What It Means**
No support SLA or response time is established in the inspected product or
knowledge base.

**Possible Causes**
- Not a product behaviour; it is a commercial/support policy question.

**What to Check**
- The customer's contract or support agreement.

**Recommended Next Step**
Do not invent response times or SLAs. Direct the customer to their account
manager or support channel for contractual terms.

**When to Contact Support**
Always for SLA questions.


