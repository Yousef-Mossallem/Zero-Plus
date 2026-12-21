# Zero Plus — Agent & Tunnel Operations Guide

> **Document type:** Implementation-grounded customer and operator knowledge document  
> **Scope:** Zero Plus Agent, Backend Agent services, Gateway WireGuard Hub/routing, and related Prisma persistence  
> **Audit date:** 2026-12-17  
> **Evidence basis:** Static inspection of the inspected Backend, Gateway, Agent, installer, and release-metadata files listed in Section 22. No application binaries, installers, scripts, database migrations, Docker images, or WireGuard interfaces were executed or modified during the audit.

**Confidence Labels**

This document uses the following labels throughout:

- **Verified** — Directly confirmed in inspected source code, validation schema, installer script, configuration template, or inspected release metadata.
- **Partially Verified** — Implementation or artifact evidence exists, but one or more runtime/deployment aspects were not exercised or are incomplete in inspected scope.
- **Conditional** — Behavior depends on environment variables, external wiring, host tools, platform, or deployment configuration.
- **General Diagnostic Guidance** — Operational troubleshooting advice derived from verified behavior; it is not itself a coded recovery action.
- **Unverified** — Not confirmed from the inspected files/runtime; do not treat as a supported capability.
- **Not Implemented** — Code/configuration in the inspected scope explicitly lacks the capability (including zero-byte stub files).

**In-Document Progress Tracker**

| Phase | Sections | Status |
|---|---|---|
| Phase A | 1–6 | Complete |
| Phase B | 7–12 | Complete |
| Phase C | 13–18 | Complete |
| Phase D | 19–23 and final verification | Complete |

- **Last completed phase/file:** Phase D — Sections 19–23 and final audit checks completed for `backend/src/modules/reports/knowledge/agent-and-tunnel.md`.
- **Unfinished work:** None for the requested static knowledge document.
- **Next action:** None — document complete; remaining runtime/live-URL checks are outside this static audit scope (Sections 21 and 23).

---

## 1. Purpose and Scope

This guide explains how Zero Plus Agent and WireGuard tunnel operations actually work across the inspected components, so customers and operators can install, enroll, monitor, and troubleshoot the feature without relying on undocumented assumptions.

### In scope

- Backend Agent module: `backend/src/modules/agents/` (all four files).
- Agent-related Backend server services and Gateway-facing server routes.
- Backend shared Gateway HTTP client and Gateway authentication plugin.
- Relevant Prisma models and enums (`Server`, `AgentHeartbeat`, `ServerSetupMode`, `ServerStatus`, `AgentOs`).
- All inspected Agent installers, packaging/config files, build/checksum scripts, release metadata, and Agent runtime source modules.
- Inspected Gateway WireGuard Hub, peer management, monitor/reconcile, internal peer API, proxy routing, startup/config, and internal Gateway route handling.
- Download/install artifacts present in the repository and generated installation commands.

### Out of scope and inspection boundaries

- Dashboard frontend/UI behavior was not inspected; Backend routes and payload contracts are documented instead.
- Production hosting, DNS records, firewall rules, reverse proxies, TLS certificates, container orchestration, and live secret values were not inspected or tested.
- Only 13 Gateway files were inspected: the three starting files (`wireguard/peers.routes.ts`, `app.ts`, `services/backend.client.ts`) plus 10 additional files. Other Gateway modules (including the full capacity manager implementation and policy engine internals) are outside the verified scope.
- No commands or recovery actions are invented. Where a fix depends on deployment behavior, it is labeled **General Diagnostic Guidance** or **Conditional**.

### Evidence method and safety

- All findings come from static inspection and the confidence labels above.
- No real token, private key, or server ID is reproduced. `agent/configs/agent.env` exists in the repository, but only its existence was checked; values are treated as secrets.
- The audit did not execute the Agent, installers, scripts, Backend, Gateway, Prisma migrations, database operations, or WireGuard commands.

---

## 2. Agent Overview

**Verified:** Zero Plus Agent is the on-host component used by servers in `GUARD` setup mode. It is a Node.js/TypeScript program whose product name is `zpagent`. Its implemented runtime responsibilities are:

1. Load configuration from process environment, an environment file, and defaults.
2. Build host/version identity and authenticate to Backend with an Agent token and server ID.
3. Manage a local WireGuard identity key and register its WireGuard public key with Backend (`POST /internal/agent/tunnel/register`).
4. Fetch tunnel coordinates from Backend, write/reconcile a WireGuard configuration file, and bring up the local WireGuard interface.
5. Read local tunnel statistics (`wg show <iface> dump` with fallbacks) and report tunnel state in heartbeats.
6. Collect host metrics, optional local service health (`ZP_ORIGIN_HEALTH_URL`), traffic rates, and a conservative `suggestedMaxRps` estimate.
7. Send periodic heartbeats (`POST /internal/agent/heartbeat`) and stop the heartbeat loop on authentication failures (`401`/`403`).
8. Stop the heartbeat loop and bring the tunnel down on `SIGINT`/`SIGTERM`.

### Startup behavior

**Verified** from `agent/src/index.ts`:

- Configuration is loaded with `allowIncomplete: true`; missing API URL or token does not abort startup at this stage, although requests later fail until valid values are present.
- `TunnelManager` is created. When tunnel is enabled, `ensureUp()` runs **before** the heartbeat loop starts.
- If initial tunnel bring-up fails, the Agent logs a warning and continues running in a degraded state; the heartbeat loop still starts.
- The heartbeat loop starts with `fallbackToMinimal: true`, `sendRetries: 1`, and `onAuthFailure: 'stop'`.
- A fatal startup exception exits the process with code `1`.
- In inspected source, there is no separate periodic loop that retries a failed initial `ensureUp()` (see Sections 9 and 21).

### Packaging/version metadata observed

| Source | Version/identity evidence | Confidence |
|---|---|---|
| `agent/src/version.ts` | `PRODUCT = zpagent`, `VERSION = 0.6.0`, `COMMIT = dev`, `BUILD_DATE = unknown` | **Verified** |
| `agent/package.json` | `name = zero-plus-agent`, `version = 1.0.0`, `main = dist/index.js`, dependency `systeminformation` | **Verified** |
| `agent/dist/release/package.json` | `name = zero-plus-agent`, `version = 0.6.0`, ESM, `engines.node >=20.0.0` | **Verified** |
| `agent/dist/release/build-manifest.json` | `product = zpagent`, `version = 0.6.0`, `packageVersion = 1.0.0`, `commit = 3fe9f9d`, `buildDate = 2026-12-03T22:57:45.404Z`, `mode = bundle`, target `win32/x64/node20`; artifacts include `zpagent.mjs` (947329 bytes), `package.json` (161 bytes), `configs/agent.example.env` (616 bytes), `packaging/linux/zpagent.service` (1597 bytes) | **Verified** |
| Backend default installer constants | Default script URLs target `zero-plus-hq/zero-plus-agent` tag `v0.1.0` | **Verified** (constant in Backend source; live URL availability **Unverified**) |
| Agent installers | Default release repo `Zero-Plus/agent`, version `latest` | **Verified** |

**Verified discrepancy:** version identifiers are not aligned across `src/version.ts` (`0.6.0`), `package.json` (`1.0.0`), the release manifest (`version 0.6.0` / `packageVersion 1.0.0`), and Backend installer template defaults (`v0.1.0`). Operators should not infer a published release tag from these values without checking the actual release store.

### Implemented vs. not implemented

- **Verified:** hostname/OS/architecture/version identity, heartbeat loop, tunnel provisioning/config/control, WireGuard stats, optional origin health probe, capacity estimate, Linux/Windows installers, Linux systemd unit, checksum/build scripts.
- **Not Implemented:** `agent/src/hardening/firewall.ts` and `agent/src/hardening/ports.ts` are zero-byte files. Hardening flags (`ZP_HARDEN`, `ZP_HARDEN_ALLOW_SSH`, `ZP_SSH_PORT`) are parsed in configuration, but no firewall or SSH-port hardening logic exists in inspected source.
- **Verified:** `agent/README.md` is zero bytes (no usage documentation in that file).
- **Partially Verified:** Windows WireGuard control code exists (`wireguard.exe /installtunnelservice` / `/uninstalltunnelservice`), but source comments describe it cautiously and it was not runtime-tested in this audit.
- **Partially Verified / not packaged:** macOS is mapped in identity/platform handling and `wg-quick` branches exist, but no macOS installer or packaging files were found in the inspected Agent folder.

---

## 3. Component Architecture

### Component responsibility matrix

| Component | Verified responsibilities | Key auth/contract | Confidence |
|---|---|---|---|
| Agent (`agent/`) | Provision/register WireGuard key, write config, bring interface up/down, collect metrics, send heartbeats, optional origin health probe, capacity hint | Agent token in `X-Agent-Token` and/or `Authorization: Bearer`; `X-Server-Id` optional header; User-Agent and identity headers | **Verified** |
| Backend Agent module (`backend/src/modules/agents/`) | Issue/rotate/revoke Agent tokens, generate install commands, validate heartbeats, compute GUARD status, allocate tunnel IP, register/remove peers, accept Hub peer-status reports, stale-agent sweeper | Dashboard JWT + permissions under `/servers`; Agent token under `/internal/agent`; `X-Gateway-Key` under `/internal/gateway` | **Verified** |
| Backend Server services (`backend/src/modules/servers/`) | Own `setupMode`, ORIGIN/GUARD status computation, Gateway server payload, health reporting, maintenance, server deletion cleanup | JWT dashboard routes; Gateway-authenticated resolve/health routes | **Verified** |
| Gateway WireGuard Hub (`gateway/src/wireguard/`) | Maintain persistent Hub key/interface, configure peers with `/32` AllowedIPs, reconcile desired peer list, monitor handshakes and report peer status | Internal peer API protected by internal-source check and Gateway key; monitor uses Backend Gateway key | **Verified** |
| Gateway proxy (`gateway/src/proxy/`) | Resolve target server from Backend, route ORIGIN directly or GUARD via tunnel peer IP, enforce `tunnelUp`/`dnsVerified`/status gates, report ORIGIN health failures | Backend resolution through Gateway-authenticated Backend endpoint | **Verified** |
| Backend Gateway client (`backend/src/lib/gateway.client.ts`) | Send peer add/remove/hub-info calls to Gateway with `X-Gateway-Key` and retry/timeout/error mapping | `GATEWAY_INTERNAL_KEY` fallback `GATEWAY_SECRET`; Gateway expects matching `GATEWAY_INTERNAL_SECRET`/`WG_INTERNAL_API_KEY` | **Verified** |
| Prisma persistence | Store setup mode, server status, Agent token hash, tunnel peer state, Agent snapshot, heartbeat history | Prisma `Server` / `AgentHeartbeat` | **Verified** |

### High-level interaction flow

```text
Dashboard/Operator
  └─ POST /servers/:serverId/enable-tunnel (JWT + servers:enable-agent)
       └─ Backend agents.service: issues Agent token, builds install command

Agent host (GUARD server)
  ├─ Installer installs Agent + config + OS service/task
  ├─ Agent loads config and local tunnel identity key
  ├─ POST /internal/agent/tunnel/register (Agent token)
  │    └─ Backend validates GUARD + Hub config + GatewayTunnelClient
  │         ├─ allocates tunnel IP in WG_TUNNEL_SUBNET
  │         ├─ calls GatewayTunnelClient.addOrUpdatePeer(...)
  │         └─ returns hub public key, endpoint, agent/hub tunnel IPs
  ├─ Agent writes WireGuard config, starts interface, reads stats
  └─ POST /internal/agent/heartbeat (Agent token, periodic)
       └─ Backend persists Server snapshot + AgentHeartbeat, updates GUARD status

Gateway (if WG_ENABLED=true)
  ├─ Initializes Hub interface/key
  ├─ Reconcile: GET /internal/gateway/peers from Backend, syncs wg peers
  ├─ Monitor: reads wg dump, POST /internal/gateway/peer-status to Backend
  └─ Visitor proxy: resolves target from Backend:
       ├─ ORIGIN → originIp:originPort
       └─ GUARD  → tunnelPeerIp:originPort (requires tunnelUp=true)
```

### Critical architecture/wiring findings

1. **Verified — injectable tunnel client has no default runtime wiring in inspected Backend source:** `agents.service.ts` defines `GatewayTunnelClient` and exports `setGatewayTunnelClient(client)`, but no call site exists in the inspected Backend source. Without external wiring, `registerTunnelPeer` throws `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` (`503`). Removal without a client logs a warning and clears database peer state only (unless strict mode).
2. **Verified — method-name/interface mismatch:** the service contract expects `addOrUpdatePeer({ serverId, publicKey, allowedIp })`, while the inspected `GatewayClient` class exposes `addPeer({ publicKey, allowedIp, serverId? })` and `removePeer(publicKey)`, not `addOrUpdatePeer`. Its singleton was not injected in the inspected Backend wiring.
3. **Verified — Registration route contract compatibility:** `GatewayClient.addPeer` sends `POST /internal/tunnel/peers` with `{ publicKey, allowedIp, serverId? }`, which matches the Gateway peer route body shape. However, the default Backend-to-Gateway registration path is blocked by finding (1).
4. **Verified — Gateway has a separate internal Agent heartbeat ingestion route:** under Gateway's `/internal` plugin (protected by `X-Gateway-Key`), `POST /internal/agent/heartbeat` feeds Gateway `CapacityManager.receiveAgentMetrics`. The Agent's default heartbeat configuration points to Backend `/internal/agent/heartbeat` using an Agent token, not `X-Gateway-Key`. Direct Agent calls to Gateway's `/internal/agent/heartbeat` would lack the Gateway key header required by that plugin.
5. **Verified — secrets alignment requirement:** Backend `gateway-auth.plugin.ts` validates incoming `X-Gateway-Key` against `GATEWAY_SECRET` (minimum 32 chars at registration/startup). `GatewayClient` sends `GATEWAY_INTERNAL_KEY` or falls back to `GATEWAY_SECRET`. Gateway validates incoming internal keys against `WG_INTERNAL_API_KEY` or `GATEWAY_INTERNAL_SECRET` (minimum 32 chars). Deployments must configure matching values.

---

## 4. ORIGIN vs GUARD

### Definition and immutability

**Verified** from Prisma and server schema/service:

- `ServerSetupMode` has two values: `ORIGIN` and `GUARD`.
- `setupMode` is immutable after server creation; attempts to change it are rejected with `SETUP_MODE_IMMUTABLE` (`400`).
- Feature matrix in `servers.schema.ts`:
  - `ORIGIN`: `DNS_INSTRUCTIONS`, `DNS_VERIFY`, `ORIGIN_PROBE`, `ORIGIN_FIELDS`.
  - `GUARD`: `AGENT_TUNNEL`, `DNS_INSTRUCTIONS`, `DNS_VERIFY`.

### Behavior comparison

| Concern | ORIGIN | GUARD | Confidence |
|---|---|---|---|
| Primary traffic path | Gateway routes directly to `originIp:originPort` | Gateway routes to `tunnelPeerIp:originPort` over WireGuard tunnel | **Verified** |
| Agent tunnel enable/rotate | Rejected: `409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE` | Allowed for GUARD | **Verified** |
| Agent heartbeat endpoint | Accepted for authentication/telemetry compatibility; does **not** update `status` or `safeRequestsPerSecond` | Accepted; updates telemetry, GUARD `status`, and `safeRequestsPerSecond` from positive `suggestedMaxRps` | **Verified** |
| Heartbeat `estimatedMaxRps` field | Written to the Agent snapshot from `suggestedMaxRps` (telemetry), despite comments describing ORIGIN as not writing capacity fields; `safeRequestsPerSecond` remains GUARD-only | Written along with `safeRequestsPerSecond` for GUARD | **Verified** (actual code behavior) |
| Status source | DNS/Origin Probe/Gateway health path: `gatewayReachable`, `originReachable`, `avgResponseTimeMs` | Tunnel + fresh Agent heartbeat + response time/origin health signal | **Verified** |
| Gateway DNS verification gate | Rejected by target resolution when `!dnsVerified` | Not required by `forwardToOrigin` for GUARD path | **Verified** |
| Gateway status gate | Rejected when status is `OFFLINE` or `MAINTENANCE` | Rejected when status is `OFFLINE` or `MAINTENANCE` | **Verified** |
| Gateway route prerequisites | `originIp` required (else `502`); DNS verified | `tunnelPeerIp` and `tunnelUp=true` required (else `503`) | **Verified** |
| Agent disable/status/history routes | Available (can clean up legacy Agent token) | Available | **Verified** |
| Server deletion | Deletes DB record after confirmation | Best-effort/strict tunnel peer cleanup before DB delete; see Section 13 | **Verified** |

### Naming caution: two different “origin” concepts for GUARD

**Verified:** For `GUARD`, “origin” in Agent heartbeat fields refers to the optional local health endpoint configured by `ZP_ORIGIN_HEALTH_URL` (`agent/src/health/origin.ts`), or to response-time/origin-app health supplied to status calculation. It is distinct from the `ORIGIN` `setupMode`. A GUARD server still has an `originPort` used by Gateway as the destination port on the tunnel peer (`tunnelPeerIp:originPort`), but GUARD status is not driven by the ORIGIN DNS/probe status model.

### Gateway routing details (`gateway/src/proxy/forwardToOrigin.ts`)

**Verified:**

- Target resolution caches Backend results in Redis: ORIGIN TTL 60 seconds, GUARD TTL 10 seconds. A cached GUARD entry with `tunnelUp=false` triggers re-resolution from Backend instead of using the cached result.
- Backend resolution calls `/internal/gateway/servers/resolve?host=...`.
- For non-GUARD (ORIGIN), missing `dnsVerified` rejects routing. Both modes reject server status `OFFLINE` or `MAINTENANCE`.
- GUARD requires `tunnelUp=true` and `tunnelPeerIp` (missing tunnel IP or down tunnel returns `503` with JSON error).
- ORIGIN requires `originIp` (missing returns `502`).
- Forwarding uses `originPort` in both modes; request timeout is derived from `ORIGIN_HEALTH_TIMEOUT_MS * 3` (default 9000 ms when default 3000 ms is used).
- Proxy strips/injects forwarding headers as implemented in `forwardToOrigin.ts`; timeout maps to `504`, connection/upstream failures map to `502`, routing/unavailable gates map to `503`.
- Background `reportServerHealth` is only invoked for ORIGIN failures, not for GUARD tunnel failures.
- HTTPS upstream verification sets `rejectUnauthorized: false` only outside production.

---

## 5. Prerequisites

### Backend prerequisites and environment

| Setting | Verified behavior/default | Confidence |
|---|---|---|
| `AGENT_API_BASE_URL` | Required to build install commands; absent/blank throws `503 AGENT_API_BASE_URL_NOT_CONFIGURED` (no localhost fallback in service). Source comments in `app.ts` mention a localhost fallback warning, creating a documentation/implementation inconsistency. Trailing slash is trimmed. | **Verified** (discrepancy noted) |
| `AGENT_INSTALL_SCRIPT_URL` | Optional override for Linux install script URL; default `https://raw.githubusercontent.com/zero-plus-hq/zero-plus-agent/v0.1.0/webinstall/install.sh` | **Verified** constant; URL availability **Unverified** |
| `AGENT_WINDOWS_INSTALL_SCRIPT_URL` | Optional override for Windows script URL; default `https://raw.githubusercontent.com/zero-plus-hq/zero-plus-agent/v0.1.0/webinstall/install.ps1` | **Verified** constant; URL availability **Unverified** |
| `AGENT_HEARTBEAT_PATH` | Optional path returned in install payload; default `/internal/agent/heartbeat` | **Verified** |
| `AGENT_TUNNEL_REGISTER_PATH` | Optional path returned in install payload/config template; default `/internal/agent/tunnel/register`. Agent does not read this env value (hardcoded registration path). | **Verified** |
| `AGENT_DOCS_URL` | Optional docs URL included in install response payload | **Verified** |
| `AGENT_TOKEN_BYTES` | Token byte length before base64url; default 32, minimum 16 | **Verified** |
| `AGENT_STORE_RAW_TOKEN` | `1` or `true` stores raw `agentToken` in DB for development; otherwise only `sha256` hash is stored | **Verified** |
| `AGENT_FRESH_WINDOW_SEC` | Agent freshness window; default 120 s | **Verified** |
| `AGENT_HEARTBEAT_INTERVAL_SEC` | Interval hint returned as `nextHeartbeatSec`; default 30 s, minimum 5 s | **Verified** |
| `AGENT_HEARTBEAT_RETENTION_DAYS` | Heartbeat retention; default 14 days; `0` disables pruning | **Verified** |
| `AGENT_SWEEP_INTERVAL_SEC` | Sweeper interval; default 30 s; `0` disables | **Verified** |
| `AGENT_SWEEPER_ENABLED` | In `app.ts`, `0` or `false` prevents starting sweeper and logs info | **Verified** |
| `HUB_HANDSHAKE_STALE_SEC` | Hub handshake freshness threshold used by Backend heartbeat/sweeper; default falls back to `AGENT_FRESH_WINDOW_SEC`, minimum 30 s | **Verified** |
| `WG_TUNNEL_SUBNET` | Required for tunnel registration; IPv4 CIDR validated `/16` through `/30` during allocation | **Verified** |
| `WG_HUB_PUBLIC_KEY` | Required for registration; must match `/^[A-Za-z0-9+/]{43}=$/` | **Verified** |
| `WG_HUB_ENDPOINT` | Required for registration; returned to Agent; Agent strict validation expects `host:port` | **Verified** |
| `WG_HUB_TUNNEL_IP` | Required for registration; must be IPv4 for subnet exclusion/allocation; Agent also validates distinct valid IPv4s | **Verified** |
| `GATEWAY_SECRET` | Required by Backend Gateway authentication plugin; minimum 32 characters at startup/registration, timing-safe compare against `X-Gateway-Key` | **Verified** |
| `GATEWAY_INTERNAL_URL` | Gateway URL for `GatewayClient`; in production default `http://gateway:3000`, otherwise `http://localhost:3000` | **Verified** |
| `GATEWAY_INTERNAL_KEY` / `GATEWAY_SECRET` | Outbound Gateway key; `GatewayClient` reads `GATEWAY_INTERNAL_KEY` and falls back to `GATEWAY_SECRET` | **Verified** |
| `GATEWAY_TUNNEL_CLIENT` wiring | No default `setGatewayTunnelClient(...)` call site in inspected Backend source; must be externally wired for registration/peer removal sync | **Conditional / Verified gap** |

### Gateway prerequisites and environment

| Setting | Verified behavior/default | Confidence |
|---|---|---|
| `WG_ENABLED` | Default `false`. When false, `server.ts` skips Hub initialization/reconcile/monitor. | **Verified** |
| `WG_INTERFACE` | Default `wg0` | **Verified** |
| `WG_LISTEN_PORT` | Default `51820`; must be integer 1–65535 | **Verified** |
| `WG_PRIVATE_KEY_PATH` | Default `/etc/wireguard/wg0.key`; persistent Hub private key file | **Verified** |
| `WG_TUNNEL_SUBNET` | Required when `WG_ENABLED=true`; also needed for reconciliation validation | **Verified** |
| `WG_HUB_TUNNEL_IP` | Required when `WG_ENABLED=true` | **Verified** |
| `WG_HUB_ENDPOINT` | Required when `WG_ENABLED=true` | **Verified** |
| `WG_INTERNAL_API_KEY` | Gateway incoming internal WireGuard API key; falls back to `GATEWAY_INTERNAL_SECRET`; config requires strong secret (min 32) | **Verified** |
| `GATEWAY_INTERNAL_SECRET` | Gateway internal shared secret (min 32 chars); used for internal route key and as fallback internal API key; must match Backend's outbound key | **Verified** |
| `WG_STALE_HANDSHAKE_SEC` | Monitor peer freshness threshold; default 180 s | **Verified** |
| `WG_RECONCILE_INTERVAL_MS` | Reconcile interval; default 60000 ms (min 1000 ms in scheduler) | **Verified** |
| `WG_MONITOR_INTERVAL_MS` | Monitor interval; default 30000 ms (min 1000 ms in scheduler) | **Verified** |
| `WG_RECONCILE_ENABLED` / `WG_MONITOR_ENABLED` | Scheduler functions default to `false` when called without options and read these env flags; however Gateway `server.ts` passes `{ enabled: true, immediate: true }` when `WG_ENABLED=true` | **Verified** |
| Host tools | Gateway Hub requires `wg` and `ip`; Linux network capabilities/root-equivalent privileges are required to manage the WireGuard interface. Hub initialization failure aborts Gateway startup. | **Verified** |
| `WG_BACKEND_URL` / `WG_BACKEND_SECRET` | Reconcile connection overrides; else Backend URL/internal secret from Gateway config (`config.backend.baseUrl` / `internalSecret`) | **Verified** |

### Agent host prerequisites

| Platform | Verified requirements | Confidence |
|---|---|---|
| Linux | Linux OS, `bash`, root privileges (installer requires root), `curl`, systemd (`systemctl`). Binary mode avoids Node requirement; bundle mode requires Node.js >=20 on PATH or `/usr/local/bin/node` / `/usr/bin/node`. Runtime tunnel management requires `wg-quick` and `wg`; `ip` used for Linux fallback; root privileges required for interface management. WireGuard tools are **not installed by the Agent installer**; they must already exist. | **Verified** |
| Windows | PowerShell 5.1+ or PowerShell 7+, Administrator privileges. Binary mode avoids Node requirement; bundle mode requires Node.js >=20. Tunnel control requires `wireguard.exe` (searched under `%ProgramFiles%\WireGuard` and PATH) and `wg.exe`; `-UseWindowsService` requires a native `.exe` (not bundle mode). WireGuard and Node are **not installed by the installer**. | **Verified** for scripts/source; Windows tunnel runtime **Partially Verified** |
| macOS | Agent source maps `darwin` and uses `wg-quick`; no macOS installer/packaging was found in the inspected Agent folder. | **Partially Verified / Not packaged** |

### Configuration alignment checklist

1. **Verified:** Backend `AGENT_API_BASE_URL` must be reachable by the Agent over HTTP/HTTPS and point to Backend (where `/internal/agent/tunnel/register` and `/internal/agent/heartbeat` are served).
2. **Verified:** Backend/Gateway shared secret values must align: Backend `GATEWAY_SECRET` for authenticating incoming Gateway calls; Backend `GATEWAY_INTERNAL_KEY` (or fallback `GATEWAY_SECRET`) must equal Gateway `WG_INTERNAL_API_KEY` or `GATEWAY_INTERNAL_SECRET`.
3. **Verified:** Backend and Gateway must agree on `WG_TUNNEL_SUBNET`, Hub tunnel IP, Hub public key/endpoint derivation, and Hub listener reachability on `WG_HUB_ENDPOINT` (typically UDP `WG_LISTEN_PORT`).
4. **Verified:** Agent configuration defaults to tunnel enabled (`ZP_TUNNEL_ENABLED=true`) and heartbeat path `/internal/agent/heartbeat`; if tunnel behavior is not required in a test deployment, it can be disabled explicitly, but GUARD status then remains `OFFLINE` after heartbeats because `tunnelUp=false`.
5. **General Diagnostic Guidance:** Ensure host firewall/cloud security groups allow the WireGuard endpoint UDP port and the protected service port on the GUARD host; these rules are not automated by the Agent (hardening modules are empty).

---

## 6. Agent Downloads and Installation Artifacts

### Backend-generated installation commands

**Verified** from `buildInstallCommand()` in `agents.service.ts`. The exact command templates use placeholders below (no real token, server ID, or live URL example is reproduced):

```bash
curl -fsSL "<LINUX_INSTALL_SCRIPT_URL>" | sudo \
  ZP_TUNNEL_ENABLED="<true|false>" \
  ZP_TUNNEL_REGISTER_PATH="<BACKEND_TUNNEL_REGISTER_PATH>" \
  bash -s -- \
  --api-url "<AGENT_API_BASE_URL>" \
  --token "<AGENT_TOKEN>" \
  --server-id "<SERVER_ID>"
```

Optional environment prefix: `ZP_ORIGIN_HEALTH_URL="<ORIGIN_HEALTH_URL>"` when provided to the enable call.

Run the Windows template in PowerShell as Administrator (include the optional `ZP_ORIGIN_HEALTH_URL` assignment before the invocation when supplied):

```powershell
$env:ZP_TUNNEL_ENABLED='<true|false>'
$env:ZP_TUNNEL_REGISTER_PATH='<BACKEND_TUNNEL_REGISTER_PATH>'
& ([scriptblock]::Create((irm '<WINDOWS_INSTALL_SCRIPT_URL>'))) `
  -ApiUrl '<AGENT_API_BASE_URL>' -Token '<AGENT_TOKEN>' -ServerId '<SERVER_ID>'
```

**Verified behavior of the install payload:**

- `token` is returned only when newly issued (enable without existing token, or rotate); token is stored hashed unless development raw-token mode is enabled.
- `preferOs` and `preferArch` inputs are echoed as hints in the response; the generated command still uses the configured Linux/Windows script URL and API URL.
- Response includes `serverId`, `domain`, `apiUrl`, `heartbeatPath`, `tunnelRegisterPath`, `registrationRequired: true`, `ipAllocationMode: 'backend_on_register'`, `tunnelEnabled`, `originHealthUrl`, and optional `docsUrl`.
- The generated command passes `ZP_TUNNEL_REGISTER_PATH`, but the Agent hardcodes `/internal/agent/tunnel/register` (`provision.ts` line 115). Custom register paths will not be honored by the Agent (**Verified**).

### Release source and artifact names

**Verified** from `agent/webinstall/install.sh` and `install.ps1`:

- Default repository: `Zero-Plus/agent` (override via `--repo` / `ZP_REPO` on Linux or `-Repo` on Windows).
- Default version: `latest` (override via `--version` / `ZP_VERSION` or `-Version`).
- Default release base URL:
  - `version=latest`: `https://github.com/<repo>/releases/latest/download`
  - tagged version: `https://github.com/<repo>/releases/download/<version>`
- Override base URL: `--base-url` / `ZP_RELEASE_BASE_URL` (Linux), `-BaseUrl` / `ZP_RELEASE_BASE_URL` (Windows).
- Override checksums URL: `--checksums-url` / `ZP_CHECKSUMS_URL` (Linux), `-ChecksumsUrl` / `ZP_CHECKSUMS_URL` (Windows).
- Mode: `auto` (default), `binary`, or `bundle` via `--mode` / `ZP_MODE` or `-Mode`/`ZP_MODE`.

| Platform/Architecture | Binary candidate names (in installer try order) | Bundle artifacts | Confidence |
|---|---|---|---|
| Linux x86_64/amd64 | `zpagent-linux-amd64`, `zpagent-linux-x64`, `zpagent` | `zpagent.mjs` (+ optional `package.json`) | **Verified** |
| Linux arm64/aarch64 | `zpagent-linux-arm64`, `zpagent-linux-aarch64` | `zpagent.mjs` (+ optional `package.json`) | **Verified** |
| Windows ARM64 | `zpagent-win32-arm64.exe`, `zpagent-windows-arm64.exe`, `zpagent.exe` | `zpagent.mjs` (+ optional `package.json`) | **Verified** |
| Windows x64/other | `zpagent-win32-x64.exe`, `zpagent-windows-amd64.exe`, `zpagent.exe` | `zpagent.mjs` (+ optional `package.json`) | **Verified** |
| Checksums | `checksums.txt` | — | **Verified** |

**Mode behavior:**

- `auto`: try binary candidates first; if binary install fails/missing, fall back to bundle mode (bundle requires Node >=20).
- `binary`: require a matching standalone binary; fail if unavailable.
- `bundle`: require Node >=20; install bundle artifacts.

### Installer options and arguments observed

| Installer | Verified options/env |
|---|---|
| Linux `install.sh` | Required: API URL (`ZP_API_URL`/`API_BASE_URL`/`API_URL` or `--api-url`), Agent token (`ZP_AGENT_TOKEN`/`AGENT_TOKEN` or `--token`), Server ID (`ZP_SERVER_ID`/`SERVER_ID` or `--server-id`). Options: `--version`, `--repo`, `--base-url`, `--checksums-url`, `--mode <auto|binary|bundle>`, `--skip-checksum` / `ZP_SKIP_CHECKSUM`, `--no-start` / `ZP_NO_START`, `--help`. API URL must be HTTP(S) and values reject newlines. |
| Windows `install.ps1` | Parameters: `-Token` (env `ZP_AGENT_TOKEN`/`AGENT_TOKEN`), `-ApiUrl` (env `ZP_API_URL`/`API_BASE_URL`/`API_URL`), `-ServerId` (env `ZP_SERVER_ID`/`SERVER_ID`), `-Version`, `-Repo`, `-BaseUrl`, `-ChecksumsUrl`, `-Mode <auto|binary|bundle>`, `-SkipChecksum`, `-UseScheduledTask`, `-UseWindowsService`, `-NoStart`, `-Help`. Validates absolute HTTP(S) URL and rejects using both `-UseScheduledTask` and `-UseWindowsService` together. Configures TLS 1.2/1.3. |

### Checksum verification

**Verified:**

- Both installers support SHA-256 verification against `checksums.txt` and support skipping checksum verification (`--skip-checksum`/`ZP_SKIP_CHECKSUM` or `-SkipChecksum`/`ZP_SKIP_CHECKSUM`).
- Linux behavior: if default `checksums.txt` is missing, installer warns and skips verification; if an explicit checksums URL is supplied and cannot be fetched, installer fails. SHA-256 verified via `sha256sum` or `shasum`.
- Windows installer downloads `checksums.txt` unless skipped; explicit `-ChecksumsUrl`/`ZP_CHECKSUMS_URL` overrides URL. (Check installer implementation lines 139–170 for exact failure behavior in deployment.)
- Confidence: **Verified** for availability of checksum/skip paths; file availability at release URLs is **Unverified**.

### Installed files and permissions

| Platform/mode | Verified installed locations and settings | Confidence |
|---|---|---|
| Linux binary | `/usr/local/bin/zpagent` mode `0755`, root ownership | **Verified** |
| Linux bundle | `/opt/zeroplus/agent/zpagent.mjs` (and optional `package.json`) plus shell wrapper `/usr/local/bin/zpagent` | **Verified** |
| Linux config | `/etc/zeroplus/agent.env` mode `0600` root:root; directory `/etc/zeroplus` mode `0750` | **Verified** |
| Linux systemd | `/etc/systemd/system/zpagent.service`; unit installed, daemon-reloaded, enabled, and restarted/started unless `--no-start`/`ZP_NO_START` | **Verified** |
| Windows binary | `%ProgramFiles%\ZeroPlus\Agent\zpagent.exe` | **Verified** |
| Windows bundle | `%ProgramFiles%\ZeroPlus\Agent\zpagent.mjs` (+ optional `package.json`) | **Verified** |
| Windows config | `%ProgramData%\ZeroPlus\agent.env`, UTF-8 without BOM; ACL restricted with `icacls` inheritance removal granting Full Control to SYSTEM and Builtin Administrators | **Verified** |
| Windows runner | `%ProgramFiles%\ZeroPlus\Agent\zpagent-run.cmd`, sets `ZP_ENV_FILE` and runs binary or Node bundle | **Verified** |
| Windows default service | Scheduled Task named `ZeroPlusAgent`, AtStartup, SYSTEM, highest privileges, battery allowed, no execution limit, restart count 999/interval 1 minute; starts unless `-NoStart` | **Verified** |
| Windows optional service | `-UseWindowsService`: requires native binary; sets machine env `ZP_ENV_FILE`; creates Automatic service named `zpagent` with failure restart actions; starts unless `-NoStart` | **Verified** |

### Configuration file defaults written by installers

**Verified** defaults in generated Agent env files (both platforms):

- `ZP_HEARTBEAT_PATH=/internal/agent/heartbeat`
- `ZP_HEARTBEAT_INTERVAL_SEC=30`
- `ZP_HTTP_TIMEOUT_SEC=15`
- `ZP_TUNNEL_ENABLED=true`
- `ZP_HARDEN=false`
- `ZP_HARDEN_ALLOW_SSH=true`
- `ZP_LOG_LEVEL=info`
- `ZP_LOG_FORMAT=text`
- Supplied API URL, Agent token, Server ID, optional `ZP_ORIGIN_HEALTH_URL`, and `ZP_TUNNEL_REGISTER_PATH` (though Agent ignores register-path env).
- Linux installer preserves additional non-installer `ZP_*` values (values with newlines rejected; quoting/escaping applied when values contain whitespace, `#`, or quotes).
- `ZP_DATA_DIR` and tunnel hub coordinates are not set by installers; the Agent obtains Hub coordinates at registration and uses its default data directory unless configured.

### Linux systemd unit details

**Verified** from `agent/packaging/linux/zpagent.service` and `install.sh`:

- `After=network-online.target`, `Wants=network-online.target`
- `StartLimitIntervalSec=60`, `StartLimitBurst=10`
- `Type=simple`
- `Environment=NODE_ENV=production`
- `Environment=ZP_ENV_FILE=/etc/zeroplus/agent.env`
- `EnvironmentFile=/etc/zeroplus/agent.env`
- `ExecStart=/usr/local/bin/zpagent`
- `Restart=always`, `RestartSec=5`
- `KillSignal=SIGTERM`, `KillMode=mixed`, `TimeoutStopSec=15`
- Journald logging (`StandardOutput=journal`, `StandardError=journal`, `SyslogIdentifier=zpagent`)
- `StateDirectory=zeroplus`, `StateDirectoryMode=0750`, `LimitNOFILE=65536`
- Isolation directives: `PrivateTmp=true`, `ProtectHome=true`, `ProtectKernelLogs=true`, `RestrictRealtime=true`, `LockPersonality=true`
- `WantedBy=multi-user.target`

### Repository release metadata and build scripts inspected

**Verified** static metadata (not executed):

- `agent/scripts/build.mjs` and `agent/scripts/gen-checksums.mjs` exist; `package.json` scripts include `tsc`/`esbuild` build (`dist/bundle.mjs`) and typecheck/dev/start scripts.
- `agent/dist/release/build-manifest.json` identifies a Node bundle build for target `win32/x64/node20` at commit `3fe9f9d`.
- `agent/dist/release/checksums.txt` contains SHA-256 entries for `zpagent.mjs`, `configs/agent.example.env`, `package.json`, and `packaging/linux/zpagent.service`.
- `agent/dist/release/zpagent.mjs` header was inspected only for artifact identification; it was not executed.
- **Unverified:** whether these artifacts are published under the Backend default URLs, whether binary releases exist for Linux/Windows, and whether live download endpoints return expected files.

### Installer/repository inconsistencies to account for

1. **Verified:** Backend default script URL repository/tag (`zero-plus-hq/zero-plus-agent`, `v0.1.0`) differs from installer default repo/version (`Zero-Plus/agent`, `latest`). The actual supported release location must be confirmed from deployment configuration/release publishing.
2. **Verified:** Installer examples in script headers use `raw.githubusercontent.com/Zero-Plus/agent/main/...`, which is another source-level URL variant; these were not network-verified.
3. **Verified:** `dist/release/build-manifest.json` describes a bundle build for Windows x64, while installers default to `auto` binary-first; binary availability is **Unverified**.
4. **Verified:** Agent/Backend version strings differ as described in Section 2.

---

## 7. Platform-Specific Installation Guides

### 7.1 Linux (implemented)

**Verified** installer entry point: `agent/webinstall/install.sh`.

#### Before installation

1. Confirm the target server is configured as `GUARD` in Zero Plus (Setup mode is immutable).
2. Confirm Backend has a valid install script source and `AGENT_API_BASE_URL` configured.
3. On the Linux host, ensure:
   - Bash and `curl` are available.
   - `systemd`/`systemctl` is available (the installer checks this).
   - You can run as root (the dashboard command uses `sudo`).
   - WireGuard tools `wg-quick` and `wg` are installed if the tunnel will be enabled; optionally `ip` is available for Linux fallback cleanup/state handling.
   - If using bundle mode, Node.js >=20 is available.
4. Obtain the command/token from the Backend dashboard flow or an authorized API call. Treat the token as a one-time secret.

#### Installation flow (verified from script)

Using the Backend-generated template with placeholders from Section 6, the installer:

1. Validates it is running on Linux as root, with required commands.
2. Validates required API URL, Agent token, Server ID, API URL scheme (`http://` or `https://`), and rejects newlines.
3. Resolves release base URL from `Version`, `Repo`, `BaseUrl`, or defaults.
4. Optionally downloads and verifies SHA-256 checksums (`checksums.txt`).
5. Selects binary or bundle mode based on `--mode`/`ZP_MODE` and architecture.
6. Installs either:
   - binary at `/usr/local/bin/zpagent` (`0755`), or
   - Node bundle at `/opt/zeroplus/agent/zpagent.mjs` plus shell wrapper `/usr/local/bin/zpagent` (requires Node.js >=20).
7. Creates `/etc/zeroplus` (`0750`) and writes `/etc/zeroplus/agent.env` (`0600`, root-owned), preserving extra non-installer `ZP_*` variables.
8. Installs the systemd unit:
   - tries downloaded `packaging/linux/zpagent.service`, then `zpagent.service`, then uses the embedded template;
   - writes `/etc/systemd/system/zpagent.service`;
   - runs daemon-reload, enables the service, and restarts/starts it unless `--no-start`/`ZP_NO_START` was supplied.
9. `ExecStart=/usr/local/bin/zpagent`; the unit loads `/etc/zeroplus/agent.env` and sets `ZP_ENV_FILE` to the same path.

#### Expected behavior after install

- The systemd service runs the Agent as the host service account selected by systemd (root in standard unit context).
- On startup, the Agent reads `/etc/zeroplus/agent.env`, ensures the configured tunnel is up (when enabled), then starts heartbeats to Backend.
- A successful enrollment requires the Agent to register its WireGuard public key and receive Hub coordinates from Backend. If registration fails, startup continues heartbeats in degraded state (Section 9).
- Service supervision: `Restart=always`, `RestartSec=5`; shutdown sends `SIGTERM` with `TimeoutStopSec=15`.
- **General Diagnostic Guidance:** Use the host's systemd service status and journald logs for unit `zpagent` (journald identifier `zpagent`) to diagnose startup failures. No specific diagnostic commands are prescribed in inspected Agent docs.

#### Linux caveats

- **Verified:** The installer does not install WireGuard or Node.js; missing runtime dependencies cause bundle/tunnel failures.
- **Verified:** `ZP_TUNNEL_REGISTER_PATH` passed by Backend is written into the config file, but Agent ignores it and calls `/internal/agent/tunnel/register`.
- **Verified:** Hardening flags in `/etc/zeroplus/agent.env` have no effect because hardening modules are empty.

### 7.2 Windows (implemented installer; Windows tunnel runtime partially verified)

**Verified** installer entry point: `agent/webinstall/install.ps1`.

#### Before installation

1. Run PowerShell 5.1+ or PowerShell 7+ **as Administrator**.
2. Ensure the target server is `GUARD` and Backend has `AGENT_API_BASE_URL` configured.
3. Ensure:
   - TLS 1.2/1.3 is enabled (installer configures this).
   - For tunnel control: WireGuard for Windows is installed and `wireguard.exe` is available under `%ProgramFiles%\WireGuard` or PATH; `wg.exe` is available.
   - For `-UseWindowsService`: you must install a native binary (`-Mode binary`/available binary artifact), not bundle mode.
   - For bundle mode: Node.js >=20 is available.
4. Obtain the PowerShell installation instruction from Backend/dashboard (Section 6 template).

#### Installation flow (verified from script)

1. Validates Administrator privileges and Windows/PowerShell environment.
2. Validates required `Token`, `ApiUrl`, `ServerId`, absolute HTTP(S) URL, and rejects simultaneous `-UseScheduledTask` and `-UseWindowsService`.
3. Resolves release base URL from parameters/env/defaults.
4. Checks checksums unless `-SkipChecksum`/`ZP_SKIP_CHECKSUM` is set.
5. Selects binary vs bundle per `-Mode`/`ZP_MODE` and architecture.
6. Installs into `%ProgramFiles%\ZeroPlus\Agent\`:
   - native binary as `zpagent.exe`, or
   - bundle files `zpagent.mjs` (+ optional `package.json`).
7. Writes `%ProgramData%\ZeroPlus\agent.env` (UTF-8, no BOM) and restricts ACL to SYSTEM and Administrators.
8. Writes `%ProgramFiles%\ZeroPlus\Agent\zpagent-run.cmd`, which sets `ZP_ENV_FILE` and runs the binary or Node bundle.
9. Registers and starts the Agent:
   - **Default/Scheduled Task:** creates Scheduled Task `ZeroPlusAgent` (AtStartup, SYSTEM, highest privileges, battery allowed, no execution limit, restart 999 times at 1-minute interval) and starts it unless `-NoStart`.
   - **Windows Service (`-UseWindowsService`):** requires binary; sets machine-level `ZP_ENV_FILE`; creates Automatic service `zpagent` with restart failure actions; starts unless `-NoStart`.
   - `-UseScheduledTask` explicitly selects the default task path.

#### Windows caveats

- **Verified:** Bundle mode cannot be registered as a Windows Service; use Scheduled Task (default) or install a native binary for service mode.
- **Verified:** Scheduled Task runs as SYSTEM, while the Windows Service runs under the service account configured by Windows; both need privileges to manage WireGuard.
- **Partially Verified:** Source `wireguard.ts` contains Windows control via `wireguard.exe /installtunnelservice <conf>` and `/uninstalltunnelservice <iface>`, and locates `wg.exe` under `%ProgramFiles%\WireGuard`, with a source comment that the Windows path is written cautiously and needs testing. Runtime Windows tunnel bring-up was not validated in this audit.
- **General Diagnostic Guidance:** Use Windows Task Scheduler history, the Windows Services console/tooling, and the Agent's configured log to distinguish task-start failures from tunnel/registration failures. No specific diagnostic commands are invented here.

### 7.3 macOS (not packaged in inspected scope)

**Partially Verified / Not packaged:**

- `agent/src/identity.ts` maps `darwin`, and `agent/src/tunnel/wireguard.ts` includes macOS `wg-quick` handling and paths such as `/usr/local/etc/wireguard/<iface>.conf`.
- No macOS installer script or macOS packaging directory was found in the inspected Agent files.
- No supported macOS installation procedure can be stated from inspected evidence.

---

## 8. Enrollment and Registration

### 8.1 Dashboard-side enrollment (Backend API)

All `/servers/:serverId/...` Agent routes are registered under prefix `/servers`, use JWT authentication, and require permissions (**Verified**):

| Method and path | Permission | Service behavior | Confidence |
|---|---|---|---|
| `POST /servers/:serverId/enable-tunnel` | `servers:enable-agent` | GUARD only. Generates token if none exists or `rotateToken: true`; returns install command payload. If token already exists without rotation and raw token is not stored, returns `409 AGENT_TOKEN_ALREADY_ISSUED`. | **Verified** |
| `POST /servers/:serverId/rotate-agent-token` | `servers:enable-agent` | Calls `enableTunnel` with `rotateToken: true`, `tunnelEnabled: true`; issues new token and install command. | **Verified** |
| `POST /servers/:serverId/disable-agent` | `servers:enable-agent` | Default `revokeToken: true`; removes tunnel peer state non-strict, clears token/tunnel association; does not delete server. | **Verified** |
| `GET /servers/:serverId/agent-status` | `servers:view` | Returns Agent snapshot from `Server` record plus `isFresh` based on `AGENT_FRESH_WINDOW_SEC`. | **Verified** |
| `GET /servers/:serverId/heartbeats` | `servers:view` | Lists heartbeat history newest first. Query: `limit` 1–500 default 50, ISO `from`/`to`, `tunnelUpOnly=true/false`. | **Verified** |

#### Token issuance and rotation details

**Verified** in `enableTunnel()`:

- `assertAgentTunnelAllowed` rejects non-GUARD servers with intended `AgentServiceError('FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE', 409)`.
- Token generation: `randomBytes(TOKEN_BYTES).toString('base64url')`, with `TOKEN_BYTES = max(16, floor(Number(AGENT_TOKEN_BYTES || 32)))`.
- Stored value: `agentTokenHash = sha256(token)` hex. Raw `agentToken` is stored only when `AGENT_STORE_RAW_TOKEN` equals `1` or `true`.
- If a token already exists:
  - `rotateToken: true` generates a new token and replaces the hash.
  - `rotateToken` not true and `AGENT_STORE_RAW_TOKEN` is enabled with stored raw token: returns the existing raw token.
  - Otherwise: intended `409 AGENT_TOKEN_ALREADY_ISSUED`.
- When rotating:
  - Calls `removeTunnelPeer(..., { strictGatewaySync: false })`.
  - Clears `tunnelUp=false`, `lastAgentAt=null`, `tunnelPublicKey=null`, `tunnelPeerIp=null`, `tunnelRegisteredAt=null`, `hubLastHandshakeAt=null`.
  - Sets status to `PENDING` unless status is `MAINTENANCE`.
- Token/DB state update happens before `buildInstallCommand()`. **Important conditional:** `buildInstallCommand()` calls `getAgentApiBaseUrl()`, which throws intended `503 AGENT_API_BASE_URL_NOT_CONFIGURED` when `AGENT_API_BASE_URL` is blank/missing. Configure `AGENT_API_BASE_URL` before enabling/rotating.
- Route error mapping caveat (**Verified** in `agents.routes.ts` `handleError`):
  - `ERROR_MAP` explicitly maps `SERVER_NOT_FOUND`, `USER_NOT_FOUND`, `INVALID_AGENT_TOKEN`, `AGENT_TOKEN_ALREADY_ISSUED`, `FORBIDDEN_ORG`, `AGENT_SERVER_MISMATCH`, `ORGANIZATION_INACTIVE`.
  - Generic `AgentServiceError` status/code is preserved only when `statusCode` is 400–499.
  - Service errors carrying 5xx statuses (for example intended `503 AGENT_API_BASE_URL_NOT_CONFIGURED`, `503 TUNNEL_HUB_NOT_CONFIGURED`, `503 GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED`, `502 GATEWAY_PEER_SYNC_FAILED`) are logged as unhandled and returned by these routes as HTTP `500` with `INTERNAL_ERROR`. `agents.gateway.ts` has a separate handler that does preserve `AgentServiceError.statusCode`.
  - Confidence: **Verified** from route source behavior; not runtime-tested.

### 8.2 Agent-side tunnel registration (`POST /internal/agent/tunnel/register`)

**Verified** from `agents.routes.ts`, `agents.schema.ts`, `agents.service.ts`, and `agent/src/tunnel/provision.ts`:

1. **Authentication:** Agent extracts token from `X-Agent-Token` (preferred if present) or `Authorization: Bearer <token>`. Missing token returns `401 INVALID_AGENT_TOKEN` (missing-token error shape).
2. **Rate limiting:** Applied before body parsing/service call, keyed by `${request.ip}:${sha256(token).slice(0,16)}`; window 60,000 ms, max 10 requests. Over limit returns `429 RATE_LIMITED` with `Retry-After` seconds header.
3. **Body validation:** strict JSON `{ "publicKey": "<WireGuard public key>" }`; public key must match `/^[A-Za-z0-9+/]{43}=$/`.
4. **Token resolution:** finds `Server` by `agentTokenHash` (or raw token only when `AGENT_STORE_RAW_TOKEN` enabled). Invalid token → `401 INVALID_AGENT_TOKEN`; inactive organization → `403 ORGANIZATION_INACTIVE`.
5. **Mode check:** GUARD required (`FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE`, intended `409`); an old Agent token on an ORIGIN server cannot register a tunnel.
6. **Hub configuration check:** Backend env `WG_TUNNEL_SUBNET`, `WG_HUB_PUBLIC_KEY`, `WG_HUB_ENDPOINT`, `WG_HUB_TUNNEL_IP` must be set (`TUNNEL_HUB_NOT_CONFIGURED`, intended `503`); Hub public key must match key regex (`TUNNEL_HUB_CONFIG_INVALID`, intended `503`). Subnet is parsed as IPv4 `/16`–`/30` during allocation (`TUNNEL_HUB_CONFIG_INVALID` if invalid).
7. **Gateway tunnel client check:** `getGatewayTunnelClient()` requires `setGatewayTunnelClient()` injection; absent injection throws `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` (intended `503`; route caveat above may surface as `500`).
8. **Idempotent path:** if same `publicKey` is already stored and `tunnelPeerIp` exists, calls `gatewayClient.addOrUpdatePeer({ serverId, publicKey, allowedIp: tunnelPeerIp })` and returns the same Hub coordinates.
9. **IP allocation:** inside Prisma transaction:
   - reuses existing `tunnelPeerIp` if valid IPv4 inside subnet and not Hub IP;
   - otherwise scans subnet host range excluding used `tunnelPeerIp` values and Hub IP; if exhausted → `TUNNEL_SUBNET_EXHAUSTED` (intended `503`);
   - saves `tunnelPublicKey`, `tunnelPeerIp`, `tunnelRegisteredAt = now`;
   - retries transaction up to 5 times on Prisma unique violation `P2002`; failure to obtain IP → `TUNNEL_IP_ALLOCATION_FAILED` (intended `503`).
10. **Gateway sync:** calls `gatewayClient.addOrUpdatePeer(...)`. On failure, rolls DB back to previous public key/IP/registration timestamp and throws `GATEWAY_PEER_SYNC_FAILED` (intended `502`). Rollback failure is logged.
11. **Old key cleanup:** if previous public key differs, best-effort `gatewayClient.removePeer(previousPublicKey)`; failure only logs warning.
12. **Response:** HTTP 200 `{ success: true, data: { hubPublicKey, hubEndpoint, agentTunnelIp, hubTunnelIp } }`.
13. **State effect:** registration writes key/IP/registration time but **does not set `tunnelUp=true`** or update server status. Tunnel up is established later by local Agent interface state/heartbeat or Gateway monitor reports.

#### Agent registration client behavior

**Verified** in `agent/src/tunnel/provision.ts`:

- Registration path is hardcoded constant `/internal/agent/tunnel/register`; `ZP_TUNNEL_REGISTER_PATH` is not read.
- Sends `POST` to `${apiBaseUrl normalized}${REGISTER_PATH}` with Agent auth headers and body `{ publicKey }`.
- HTTP timeout is at least 2000 ms; retries default 2 (up to 3 total attempts) for network errors/timeouts/`429`/5xx. `429 Retry-After` is clamped to 1–30 seconds; default retry delay `1000 * (attempt + 1)` ms. `401`/`403` are not retried.
- Validates response strictly: `{ success: true, data: { hubPublicKey, hubEndpoint, agentTunnelIp, hubTunnelIp } }`; Hub public key key-format; endpoint `host:port`; agent/Hub tunnel IPs valid IPv4 and distinct.
- Each call to `provisionTunnel` contacts Backend for fresh Hub coordinates even if an existing valid local config matches the key; `TunnelManager.provisioned` prevents repeated provisioning within the same Agent process.

#### Registration error quick reference

| Intended/service code | Intended status | Where raised | Notes / actual route caveat | Confidence |
|---|---|---|---|---|
| `INVALID_AGENT_TOKEN` | 401 | Route/service | Missing/invalid token; explicit route response | **Verified** |
| `ORGANIZATION_INACTIVE` | 403 | Service | Organization inactive | **Verified** |
| `FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE` | 409 | Service | Non-GUARD server; route preserves 4xx `AgentServiceError` | **Verified** |
| `RATE_LIMITED` | 429 | Route | 10/min per IP + token hash prefix; `Retry-After` header | **Verified** |
| `TUNNEL_HUB_NOT_CONFIGURED` / `TUNNEL_HUB_CONFIG_INVALID` / `TUNNEL_SUBNET_EXHAUSTED` / `TUNNEL_IP_ALLOCATION_FAILED` / `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` | Intended 503 | Service | `agents.routes.ts` generic handler returns HTTP 500 `INTERNAL_ERROR` for 5xx `AgentServiceError` | **Verified source behavior** |
| `GATEWAY_PEER_SYNC_FAILED` | Intended 502 | Service | DB rollback performed; route caveat returns 500 unless handler changes | **Verified source behavior** |
| `VALIDATION_ERROR` | 400 | Route Zod handler | Invalid public key/body shape | **Verified** |

### 8.3 Gateway-facing enrollment data (`/internal/gateway`)

**Verified** in `agents.gateway.ts`:

- All routes under `/internal/gateway` use `fastify.authenticateGateway` (`X-Gateway-Key` validated against Backend `GATEWAY_SECRET`) and set `Cache-Control: no-store`.
- `GET /internal/gateway/peers` returns GUARD servers where:
  - `tunnelPublicKey` is not null,
  - `tunnelPeerIp` is not null,
  - `agentTokenHash` is not null,
  - `status != MAINTENANCE`,
  - organization `isActive = true`.
  - Sorted by `createdAt asc`.
  - Response items: `{ serverId, domain, publicKey, tunnelPeerIp, registeredAt }` plus `count`.
- `POST /internal/gateway/peer-status` accepts strict Hub peer-status reports (`publicKey` required; optional UUID `serverId`; required `tunnelUp`; optional non-negative `lastHandshakeAgeSec`, ISO `lastHandshakeAt`, `tunnelRxBytes`, `tunnelTxBytes`). On success calls `reportHubPeerStatus` and returns `{ success: true, data: { ok, serverId, tunnelUp, status } }`.
- `reportHubPeerStatus`:
  - resolves server by `tunnelPublicKey` (not found → `404 PEER_NOT_FOUND`);
  - if `serverId` supplied and mismatches → `403 SERVER_ID_MISMATCH`;
  - derives `hubLastHandshakeAt` from supplied `lastHandshakeAt` or `now - lastHandshakeAgeSec`;
  - updates `tunnelUp`, handshake metrics, and bytes;
  - recomputes GUARD status from `input.tunnelUp`, stored `lastAgentAt`, stored `avgResponseTimeMs` unless status is `MAINTENANCE`;
  - emits status updates, notifications, and AI model provisioning on GUARD transition to `ONLINE`.
- **Error handling note:** `agents.gateway.ts` maps `AgentServiceError` directly using its `statusCode` and `code`; unlike `agents.routes.ts`, 5xx service errors keep their intended status here.

---

## 9. Agent Lifecycle

### Configuration loading and precedence

**Verified** in `agent/src/config.ts`:

1. Real process environment variables have highest precedence.
2. An env file can be selected by `--env-file`, `ZP_ENV_FILE`, or `AGENT_ENV_FILE`; otherwise search order is:
   - `configs/agent.env` relative to current working directory,
   - `agent.env` relative to current working directory,
   - `/etc/zeroplus/agent.env`.
3. A missing **explicit** env file is fatal. The parser is a custom `KEY=VALUE` parser (not dotenv).
4. Built-in defaults apply when a setting is absent.

Key defaults and validation (**Verified**):

| Setting | Default / validation | Confidence |
|---|---|---|
| `apiBaseUrl` | Required for actual requests; validated as URL when present; startup allows incomplete config | **Verified** |
| `agentToken`, `serverId` | Required for authenticated calls; startup allows incomplete config | **Verified** |
| `ZP_HEARTBEAT_PATH` | Default `/internal/agent/heartbeat`; must start with `/` | **Verified** |
| `ZP_HEARTBEAT_INTERVAL_SEC` | Default 30 s; minimum 5 s | **Verified** |
| `ZP_HTTP_TIMEOUT_SEC` | Default 15 s; minimum 2 s | **Verified** |
| `ZP_ORIGIN_TIMEOUT_SEC` | Default 5 s | **Verified** |
| `ZP_TUNNEL_ENABLED` | Default true when full config is parsed | **Verified** |
| `ZP_WG_INTERFACE` | Default `wg0`; validated as interface name (max 15 chars, allowed characters) | **Verified** |
| `ZP_WG_CONFIG` / tunnel config path | Default `<dataDir>/<wgInterface>.conf`; `.conf` filename must match interface name | **Verified** |
| `ZP_DATA_DIR` | Default `%ProgramData%\ZeroPlus\agent` on `win32`, otherwise `~/.zeroplus` | **Verified** |
| Local private key path | Default `<dataDir>/tunnel.key` | **Verified** |
| `ZP_HARDEN`, `ZP_HARDEN_ALLOW_SSH`, `ZP_SSH_PORT` | Parsed; defaults `false`, `true`, `22`; **no hardening implementation** | **Verified / Not Implemented** |
| `ZP_LOG_LEVEL`, `ZP_LOG_FORMAT` | Defaults `info`, `text` | **Verified** |
| `ZP_TLS_INSECURE` | Default `false`; enables TLS verification bypass for heartbeat client when undici agent is available | **Verified** |

### Startup sequence

**Verified** in `agent/src/index.ts`:

1. Load configuration, logger, identity, and `TunnelManager`.
2. If tunnel is enabled: call `tunnel.ensureUp()` before starting heartbeats.
   - Provisioning (`provisionTunnel`, `skipUp: true`) occurs first: local key handling, Backend registration, config write/reconcile.
   - `WireGuardController.up()` then brings the interface up.
   - Initial tunnel stats are read; state becomes `up`/`degraded` based on stats/health.
   - Any failure is logged; startup continues into degraded mode.
3. Construct heartbeat gatherer and start heartbeat loop with immediate first tick, minimal-payload fallback, 1 send retry, and stop-on-auth-failure.
4. Await heartbeat loop completion.
5. On `SIGINT`/`SIGTERM`: stop loop, call `tunnel.down()` (bounded), force process exit after 8 seconds.
6. Fatal startup errors exit with code `1`.

**Verified limitation:** There is no periodic re-run of initial `ensureUp()` in `index.ts`. If the tunnel fails to come up at startup, the Agent does not automatically retry provisioning/up in the background during the same process lifetime; heartbeats continue reporting the actual local tunnel state.

### TunnelManager lifecycle

**Verified** in `agent/src/tunnel/manager.ts`:

- Lifecycle states: `disabled`, `down`, `bringing_up`, `up`, `degraded`, `bringing_down`, `error`.
- `ensureUp()`:
  - returns disabled status when tunnel disabled;
  - moves to `bringing_up`;
  - on first call with Agent config, invokes `provisionTunnel({ ..., skipUp: true })`; sets `provisioned=true` after success and adopts returned config path/tunnel IP;
  - calls WireGuard `up()`;
  - clears stats cache and reads fresh stats; sets state to `up` when `tunnelUp && healthy`, otherwise `degraded` (including interface up awaiting handshake).
- `down()`:
  - coalesces/bounds shutdown (default 5 s), safe/idempotent, does not throw to caller.
- `status()`:
  - safe heartbeat read; may wait for an in-progress mutation up to 3 s;
  - prefers `wg show` tunnel stats and falls back to network counters;
  - never throws into the heartbeat path.
- `reload()` exists (Linux `syncconf` path) but is not invoked by `index.ts`.
- `getState()` / `diagnose()` exist on manager but are not used by `index.ts`.
- `dryRun` option is supported by tunnel/provision code.

### Heartbeat loop lifecycle

**Verified** in `agent/src/heartbeat/loop.ts` and `client.ts`:

- Runs an immediate first tick.
- Collection failures fall back to minimal heartbeat payload (`buildMinimalHeartbeatPayload`: zero CPU/RAM/disk/load, `tunnelUp=false`, `originOk=false`).
- Validates payload before sending (requires `agentVersion`).
- On `401`/`403`, heartbeat loop treats authentication as fatal and stops (`onAuthFailure: 'stop'`). The process then reaches shutdown path and brings tunnel down.
- Retries only for network/timeout-class failures; production startup passes `sendRetries: 1`. `401`/`403`/abort are not retried.
- If response supplies `nextHeartbeatSec`, it is clamped to 5–3600 seconds; otherwise configured interval is used. Non-fatal failures keep normal interval. Sleep subtracts elapsed tick duration.
- Client behavior: timeout derived from `httpTimeoutSec` with minimum 2000 ms; non-JSON 2xx accepted; status mapping `401→UNAUTHORIZED`, `403→FORBIDDEN`, other non-OK→`HTTP_ERROR`; token appears only in headers, never body; `ZP_TLS_INSECURE` can disable TLS verification for the heartbeat client (undici agent when available).

### Dashboard disable/rotate lifecycle effects

**Verified**:

- **Rotate (`POST /servers/:serverId/rotate-agent-token` or enable-tunnel with `rotateToken: true`):**
  - removes peer via Gateway client non-strict;
  - clears tunnel key/IP/registration/handshake/up state and `lastAgentAt`;
  - sets GUARD status `PENDING` unless `MAINTENANCE`;
  - issues a new Agent token; old token no longer authenticates.
- **Disable (`POST /servers/:serverId/disable-agent`):**
  - removes peer non-strict;
  - sets `tunnelUp=false`, clears `tunnelPublicKey`, `tunnelPeerIp`, `tunnelRegisteredAt`, `hubLastHandshakeAt`, `lastHandshakeAgeSec`;
  - by default (`revokeToken` true or omitted) clears `agentToken` and `agentTokenHash`;
  - recomputes GUARD status from `tunnelUp=false`, stored `lastAgentAt`, stored `avgResponseTimeMs` unless `MAINTENANCE` (yields `OFFLINE` if `lastAgentAt` exists, otherwise `PENDING`);
  - does **not** clear `lastAgentAt`, `tunnelInterface`, `tunnelRxBytes`, or `tunnelTxBytes`; does not delete the server; does not start an ORIGIN probe;
  - if `revokeToken: false`, the existing token remains valid and a still-running Agent heartbeat can set `tunnelUp=true` again.
- **Server deletion (`servers.service.ts`):**
  - requires domain confirmation;
  - for GUARD with `tunnelPublicKey`, calls `removeTunnelPeer(..., { strictGatewaySync: true })`;
  - peer-already-absent and Gateway-unavailable cleanup errors are tolerated (logs info/warn; deletion continues, orphaned peer expected to be cleaned by reconciliation);
  - other cleanup errors abort deletion.
- **Enable without rotation on an already-tokenized server:** returns existing command only when raw token is stored in development; no peer/state reset occurs in that branch.

### Agent process supervision behavior

- **Linux:** systemd `Restart=always`, `RestartSec=5`; stops with `SIGTERM` and 15 s stop timeout.
- **Windows default:** Scheduled Task at startup with restart count 999/interval 1 minute; runs as SYSTEM.
- **Windows service mode:** Automatic service with restart failure actions (5 s, 5 s, 10 s; reset period 86400 s).
- **Verified:** restarting the Agent process re-runs startup `ensureUp()` and therefore re-attempts provisioning/registration (subject to Backend/Gateway availability).

---

## 10. Key Generation and Security

### WireGuard identity key generation (Agent)

**Verified** in `agent/src/tunnel/wireguard.ts` and `provision.ts`:

- Keys are generated in-process with Node `crypto.generateKeyPairSync('x25519')`, exported as PKCS#8 DER, taking the final 32 bytes and clamping X25519 bits (`raw[0] &= 248`, `raw[31] &= 127`, `raw[31] |= 64`), then base64-encoding to the 44-character WireGuard key string.
- Public key is derived from the private key via X25519 public-key derivation (`derivePublicKey`).
- Local key file is `<dataDir>/tunnel.key`, created with mode `0600` in a data directory created mode `0700`. On non-Windows platforms, permissions on an existing key file are checked/fixed to `0600`.
- Agent validates key format with the same 43 Base64 chars + `=` format used by Backend.
- If an existing key file is corrupted/invalid, provisioning returns `IDENTITY_INVALID` and refuses to replace it automatically (**Verified**).
- If the key file is missing but an existing valid WireGuard config contains a matching `PrivateKey`, provisioning can recover the private key into `tunnel.key`; otherwise it generates a new identity key and registers it (**Verified**).
- Generated config file is written with ownership/permission checks (`0600` enforced on non-Windows; auto-fix enabled by default unless dry-run/disabled).

### WireGuard configuration safety controls

**Verified** in `agent/src/tunnel/provision.ts` and `wireguard.ts`:

- Interface name validation: max 15 characters, allowed `[A-Za-z0-9_=+.-]`.
- Config path must be absolute-resolved, end in `.conf`, and filename must match the interface name.
- Agent blocks full-tunnel `AllowedIPs = 0.0.0.0/0` by default (`allowFullTunnel` option must be explicitly enabled; not enabled by production manager).
- Agent blocks dangerous WireGuard hooks (`PreUp`, `PostUp`, `PreDown`, `PostDown`) via `blockHooks: true` in production provisioning.
- Commands run via `spawn`/`execFile` argument arrays without a shell, reducing command-injection risk.
- Config validation enforces required sections/fields, Peer public key, Endpoint, and `/32` tunnel route pattern generated by the Agent.

### Agent token handling and authentication

**Verified**:

- Token is high-entropy random base64url (`randomBytes`, default 32 bytes, minimum 16).
- Backend stores SHA-256 hash (`agentTokenHash`); raw `agentToken` only when `AGENT_STORE_RAW_TOKEN=1|true` (development mode). Raw token is returned to caller only when issued/rotated (or reused in development raw-token mode).
- Agent attaches token to requests in headers only: both `Authorization: Bearer <token>` and `X-Agent-Token: <token>` are produced by identity/auth header builder; Backend accepts either, preferring `X-Agent-Token` during extraction.
- Agent sends identity headers (`User-Agent`, `X-Agent-Version`, `X-Agent-OS`, `X-Agent-Arch`, optional `X-Server-Id`) and includes `serverId` in heartbeat payload when configured.
- Backend verifies token hash against a server and requires active organization. Server ID mismatch:
  - heartbeat payload/header check in service is intended to return `403 SERVER_ID_MISMATCH`;
  - **Nuance (Verified):** the registered `/internal/agent/heartbeat` route calls `processHeartbeat(fastify, token, body)` without passing the `X-Server-Id` header into the service's `headerServerId` argument. Body `serverId` mismatch is still checked and Agent sends body `serverId`.
- Token rotation invalidates the old token immediately by replacing the hash; disable with default `revokeToken: true` clears both hash and raw token.
- Backend `ERROR_MAP` and Agent logs redact/avoid printing tokens; Agent identity builder keeps tokens out of heartbeat body.

### Shared-secret and internal API security

**Verified**:

- Backend `gateway-auth.plugin.ts` requires `GATEWAY_SECRET` length ≥32 at registration; missing `X-Gateway-Key` → `401`, invalid key → `403`, comparison is timing-safe.
- Backend `GatewayClient` uses timeout 10 s, up to 2 retries (max 5), linear retry delay 250 ms; 401/403 are not retried; 429/5xx/network/timeout are retry candidates. Error codes: `GATEWAY_CONFIG_ERROR`, `GATEWAY_CONNECTION_ERROR`, `GATEWAY_TIMEOUT`, `GATEWAY_AUTH_ERROR`, `GATEWAY_INVALID_RESPONSE`, `GATEWAY_CLIENT_ERROR`, `GATEWAY_SERVER_ERROR`.
- Gateway internal WireGuard routes:
  - restrict source by checking both the underlying socket remote address and `request.ip` are internal (loopback/private/unique-local) — fails closed even with `trustProxy: true`; non-internal returns `403 FORBIDDEN_SOURCE`;
  - validate `X-Gateway-Key` with timing-safe comparison; missing → `401 MISSING_GATEWAY_KEY`, invalid → `401 INVALID_GATEWAY_KEY`;
  - respond with `Cache-Control: no-store`;
  - API key resolves from `WG_INTERNAL_API_KEY` or Gateway `GATEWAY_INTERNAL_SECRET`; keys shorter than 32 chars are rejected.
- Gateway `/internal` plugin (including `/internal/agent/heartbeat`, `/internal/probe`, `/internal/status`) uses simple `x-gateway-key` equality against `config.backend.internalSecret`; missing key → `401`, invalid → `403`.
- **Conditional deployment requirement:** Backend `GATEWAY_SECRET` (for incoming Gateway calls), Backend outbound key (`GATEWAY_INTERNAL_KEY`/`GATEWAY_SECRET`), and Gateway `WG_INTERNAL_API_KEY`/`GATEWAY_INTERNAL_SECRET` must be kept consistent.

### TLS and transport security

- **Verified:** `ZP_TLS_INSECURE=true` disables TLS certificate verification for Agent heartbeat HTTP requests when undici is resolvable (otherwise native fetch behavior). This weakens transport security and should not be used in production without explicit risk acceptance; default is `false`.
- **Verified:** Gateway proxy sets HTTPS upstream `rejectUnauthorized: false` only when not in production.
- WireGuard provides tunnel encryption between Agent/Guard host and Gateway Hub; all tunnel traffic remains inside WireGuard peer AllowedIPs `/32` routes.
- **Verified:** Hub private key persistence uses file path `WG_PRIVATE_KEY_PATH` default `/etc/wireguard/wg0.key`, generated via `wg genkey`, written atomically with mode `0600`, public key derived via `wg pubkey`. Gateway verifies Hub public key via `wg show public-key`.

### Operational security notes

- **Verified:** Agent needs root/Administrator privileges to manage WireGuard interfaces; plan host access controls accordingly.
- **Verified:** Backend `/internal/agent/*` routes use Agent token only (no JWT, no IP allowlist observed); registration is rate-limited per IP+token, while heartbeat route has no application-level rate limiter observed in routes. Expose Backend only through intended ingress controls.
- **Verified:** `ZP_HARDEN*` settings have no effect (empty hardening modules); they must not be treated as firewall management.
- **Not Implemented / Unverified:** No automatic secret rotation schedule, no encrypted-at-rest local key store beyond OS file permissions, and no uninstaller/secure erasure workflow found in inspected Agent files.

---

## 11. Heartbeats and Monitoring

### Heartbeat request contract

**Verified**:

- **Endpoint:** `POST <apiBaseUrl>/internal/agent/heartbeat` (Agent default path; install template can pass `ZP_HEARTBEAT_PATH`, but Agent honors `ZP_HEARTBEAT_PATH`/`heartbeatPath`, not tunnel register path override).
- **Authentication:** Agent token via `X-Agent-Token` or `Authorization: Bearer`; no JWT/permission preHandler.
- **Headers:** identity headers including `User-Agent: ZeroPlus-Agent/<version> (<platform>; <archLabel>; host=<host>)`, `X-Agent-Version`, `X-Agent-OS`, `X-Agent-Arch`, optional `X-Server-Id`.
- **Body schema (`agentHeartbeatBodySchema`)**:
  - identity: `sentAt`, `agentVersion`, `os`/`agentOs` (normalized to `agentOs`), `arch`/`agentArch`, `hostname`, `cpuCount`, optional `serverId`;
  - hardware: `cpuModel`, `cpuCores`, `cpuSpeedMHz`, `memTotalBytes`, `diskTotalBytes`, `diskMount`;
  - tunnel: `tunnelUp` default false, `lastHandshakeAgeSec`, `tunnelTxBytes`, `tunnelRxBytes`, `tunnelInterface`;
  - metrics: `cpuPercent`, `ramPercent`, `ramUsedBytes`, `ramAvailableBytes`, `diskPercent`, `diskUsedBytes`, `loadAvg1m/5m/15m`, `netTxBytesPs`, `netRxBytesPs`, `netInterface`;
  - origin health: `originOk`, `originLatMs`, `originStatusCode`, `originError`;
  - capacity: `suggestedMaxRps`;
  - diagnostics/meta: `metricsWarnings` (max 50), `collectDurationMs`, `capacityConstraint`, `trafficInvalid`, `meta`.
  - `tunnelPeerIp` is intentionally not accepted from Agent heartbeat input; it is Backend-assigned during registration.
- **Agent payload builder behavior:** omits null/undefined values; clamps percentages; serializes large byte values as strings when above safe integer/large threshold; clamps `suggestedMaxRps` maximum 1,000,000; minimal fallback payload uses zeros, `tunnelUp=false`, `originOk=false`.

### Collection and payload contents

**Verified** in `agent/src/heartbeat/gather.ts`, `metrics/collector.ts`, `traffic/sampler.ts`, `capacity/estimator.ts`, `health/origin.ts`:

- Host metrics collected from parallel sources with per-source timeout default 2000 ms; hardware info cached hourly; source errors isolated; collector never throws.
- Traffic sampler derives bytes/sec from network interface counter deltas with protections for counter reset/invalid elapsed time.
- Tunnel status comes from `TunnelManager.status()` with network-counter fallback.
- Origin health probe runs only when `ZP_ORIGIN_HEALTH_URL` is configured; it performs GET (default) with configured timeout and records `ok`, latency, status code, error, checkedAt; if URL is unset it is skipped; normal probe errors do not throw. Origin block is omitted from heartbeat if not probed.
- `suggestedMaxRps` is a conservative heuristic from CPU/RAM/load/cores/origin health; Backend treats it as advisory (`estimatedMaxRps` snapshot and GUARD `safeRequestsPerSecond` when positive), not as final Gateway traffic policy.
- `extra` diagnostic fields may include `metricsWarnings`, `collectDurationMs`, `capacityConstraint`, `trafficInvalid`.

### Backend heartbeat processing

**Verified** in `processHeartbeat()` / `resolveServerByAgentToken()`:

1. Validate token exists (route handles missing token before body parse with `401`).
2. Resolve server by SHA-256 token hash (plus raw token only in dev raw mode); reject inactive org (`403 ORGANIZATION_INACTIVE`).
3. Check server ID mismatches (body and optionally header argument) → `403 SERVER_ID_MISMATCH`.
4. Determine `isGuard = setupMode === 'GUARD'`.
5. Hub handshake authority:
   - if `server.hubLastHandshakeAt !== null`, compute freshness against `HUB_HANDSHAKE_STALE_SEC`;
   - if stale (`false`), force `tunnelUp=false` regardless of Agent-reported value;
   - if `hubLastHandshakeAt` is `null`, use Agent-reported `body.tunnelUp`.
6. For GUARD (unless status is `MAINTENANCE`):
   - call `computeGuardStatus({ tunnelUp, lastAgentAt: now, avgResponseTimeMs: server.avgResponseTimeMs ?? body.originLatMs ?? null })`;
   - if computed status is `ONLINE` and `body.originOk === false`, downgrade to `DEGRADED`.
7. Persist in one Prisma transaction:
   - update `Server` snapshot:
     - `lastAgentAt=now`, `tunnelUp`;
     - if `tunnelUp`: update `tunnelInterface`, `lastHandshakeAgeSec`, `tunnelRxBytes`, `tunnelTxBytes`; if false: clear those four fields;
     - never overwrite `tunnelPeerIp` from heartbeat;
     - identity/hardware/metrics/origin fields; percentages clamped 0–100; `estimatedMaxRps` from `suggestedMaxRps` (both modes);
     - GUARD only: `status` (if computed and not maintenance), `safeRequestsPerSecond` from positive integer `suggestedMaxRps` (rounded).
   - insert `AgentHeartbeat` row with snapshot fields; origin error/status cleared when `originOk===true` or all origin fields omitted.
8. Emit realtime server status when status or tunnel state changed; emit Agent metrics event each heartbeat.
9. GUARD-only transitions: notifications and AI model provisioning (see Section 16).
10. Background heartbeat pruning: per server at most once per hour; deletes rows older than `AGENT_HEARTBEAT_RETENTION_DAYS` (default 14; disabled when ≤0); map cleaned if >5000 entries.
11. Response: `{ success: true, ok: true, nextHeartbeatSec, data: { ok, serverId, domain, setupMode, status, tunnelUp, lastAgentAt, heartbeatId, nextHeartbeatSec } }`.

#### Heartbeat behavior on ORIGIN vs GUARD

- **GUARD:** heartbeat is the primary Agent liveness signal for status; `lastAgentAt=now` makes heartbeat fresh for that transaction. Status still depends on `tunnelUp`.
- **ORIGIN:** heartbeat accepted, updates Agent snapshot fields and inserts history; it does **not** update `status` or `safeRequestsPerSecond`. It still writes `estimatedMaxRps` telemetry from `suggestedMaxRps` as observed in code. ORIGIN status remains governed by `computeOriginStatus`/health reporting.

### Monitoring and liveness windows

**Verified**:

- **Agent freshness for dashboard snapshot:** `getAgentStatus` computes `isFresh = (now - lastAgentAt) <= AGENT_FRESH_WINDOW_SEC` (default 120 s). Reading status does not itself mutate server status.
- **GUARD status freshness (`servers.service.ts`):** `GUARD_HEARTBEAT_STALE_SEC` default 120 s, used by `computeGuardStatus`.
- **Sweeper (`sweepStaleAgents` / `startAgentSweeper`):**
  - interval `AGENT_SWEEP_INTERVAL_SEC` default 30 s; `0` disables; `AGENT_SWEEPER_ENABLED=0|false` disables startup in `app.ts`.
  - batch size 200 per run; overlapping runs prevented by `running` flag; timer unref'd.
  - selects GUARD servers where (`lastAgentAt < cutoff` OR `hubLastHandshakeAt < handshakeCutoff`) AND (`tunnelUp=true` OR `status IN [ONLINE, DEGRADED]`).
  - conditional update `where id + setupMode=GUARD + stale condition` prevents overwriting a heartbeat that arrived in between; clears `tunnelUp=false`, `tunnelInterface=null`, `lastHandshakeAgeSec=null`, `tunnelRxBytes=null`, `tunnelTxBytes=null`, sets status `OFFLINE` unless `MAINTENANCE`.
  - emits status event and notifications on transition.
- **Heartbeat history:** `GET /servers/:serverId/heartbeats` returns `{ serverId, items, limit }` newest-first; bytes serialized as strings when non-null; latest 500 max.
- **Gateway monitor:** reports Hub-observed peer connectivity to Backend `/internal/gateway/peer-status`; see Section 12.

### Notifications and AI model trigger (GUARD transitions)

**Verified**:

- Heartbeat and Hub peer-status processing call `notifyGuardTransition` when GUARD status changes, and sweeper calls it for stale transitions.
- Transition mapping implemented in service:
  - `ONLINE` or `DEGRADED` → `OFFLINE`: notification type `SYSTEM`, severity `4`, title `السيرفر لا يستجيب` ("server is not responding").
  - `OFFLINE` → `ONLINE` or `DEGRADED`: notification type `SERVER_RECOVERY`, severity `1`, title `السيرفر رجع يعمل` ("server is working again").
  - `PENDING` → `ONLINE` or `DEGRADED`: notification type `SYSTEM`, severity `1`, title `تم تفعيل الـ Guard` ("Guard activated").
- When a GUARD server transitions from a non-`ONLINE` state to `ONLINE` (heartbeat, Hub peer-status, maintenance release), Backend requests organization AI model provisioning via `requestOrganizationAIModel` / `ensureOrganizationAIModel` dependency. Exact AI model side effects are outside inspected scope.
- Maintenance (`MAINTENANCE`) is never overwritten by heartbeat, Hub peer-status, sweeper, or disable recomputation.

---

## 12. WireGuard Tunnel Architecture

### Topology and addressing

**Verified** from Agent provisioning, Backend allocation, and Gateway Hub:

- Hub is Gateway-side WireGuard interface named by `WG_INTERFACE` (default `wg0`), listening on UDP `WG_LISTEN_PORT` (default `51820`).
- Hub endpoint advertised to Agents is `WG_HUB_ENDPOINT`; Hub tunnel IP is `WG_HUB_TUNNEL_IP`; overall tunnel address pool is `WG_TUNNEL_SUBNET` (Backend enforces `/16`–`/30`).
- Each registered GUARD Agent gets one unique IPv4 host IP in `WG_TUNNEL_SUBNET`, excluding Hub IP and already allocated `tunnelPeerIp` values.
- Agent tunnel interface config generated after registration contains:
  - `[Interface]` `Address = <agentTunnelIp>/32`, `PrivateKey = <agent private key>`;
  - `[Peer]` `PublicKey = <hubPublicKey>`, `AllowedIPs = <hubTunnelIp>/32`, `Endpoint = <hubEndpoint>`, `PersistentKeepalive = 25`.
- Gateway enforces per-peer AllowedIPs `/32` isolation (`<tunnelPeerIp>/32`), never full subnet routing. Backend's peer sync may send bare host IP or `/32`; Gateway normalizes/validates to host route.
- Gateway proxy forwards GUARD traffic to `<tunnelPeerIp>:<originPort>`; Agent/Guard host must route/deliver the service on that port through the tunnel.

### Hub key and interface management

**Verified** in `gateway/src/wireguard/hub.ts`:

- Hub settings resolve from options/env: `WG_ENABLED`, `WG_INTERFACE`, `WG_LISTEN_PORT`, `WG_TUNNEL_SUBNET`, `WG_HUB_TUNNEL_IP`, `WG_HUB_ENDPOINT`, `WG_PRIVATE_KEY_PATH`.
- Hub requires `wg` and `ip` executables; failure to initialize Hub is fatal to Gateway startup when WireGuard is enabled.
- Private key persistence:
  - loads existing key from `WG_PRIVATE_KEY_PATH` if present;
  - otherwise generates via `wg genkey`, writes atomically with mode `0600`;
  - derives public key via `wg pubkey` from stdin.
- Interface lifecycle:
  - creates/configures interface/address/listen port/private key (sensitive material sent via stdin where supported);
  - brings interface up;
  - verifies public key via `wg show public-key`;
  - returns Hub info including enabled state, interface, public key, endpoint/listen port, tunnel IP/subnet (and marks initialized when ready).
- Hub interface and key are intentionally preserved across Gateway restarts; `server.ts` has no Hub shutdown routine (`hub.ts` has no stop lifecycle).
- `GET /internal/tunnel/hub` returns public Hub info when enabled and initialized, else `503 HUB_NOT_INITIALIZED`. `initializeWireGuardHub` caches info for read-only route access.

### Gateway startup, reconciliation, and monitoring

**Verified** in `gateway/src/server.ts`:

- If `config.wireguard.enabled` is false: logs WireGuard disabled and skips Hub initialization, reconciliation, and monitoring.
- If enabled:
  1. Initializes WireGuard Hub; if `hubInfo.initialized` is false, throws and aborts startup.
  2. Starts peer reconciliation with `{ enabled: true, immediate: true }`.
  3. Starts peer monitoring with `{ enabled: true, immediate: true }`.
- Shutdown stops monitor and reconciliation handles, then closes app/Redis with 15-second force timeout. Hub is not brought down.
- Hub init failure during startup triggers cleanup of any started monitor/reconcile handles and exits with failure.

#### Peer reconciliation (`gateway/src/wireguard/reconcile.ts`)

**Verified**:

- Default interval 60,000 ms (`WG_RECONCILE_INTERVAL_MS`, minimum 1,000 ms in scheduler); standalone scheduler default disabled via `WG_RECONCILE_ENABLED`, but `server.ts` enables it when WG enabled.
- Fetch desired peers from Backend `GET /internal/gateway/peers` using Gateway key auth and URL/secret resolution (`WG_BACKEND_URL`/`WG_BACKEND_SECRET` or Gateway backend config).
- Validates entire Backend response (strict peer shape, WireGuard key regex, unique public keys, valid tunnel peer IPs, unique IP ownership) **before** destructive operations.
- Takes one `wg show` dump per cycle; determines missing peers and mismatched AllowedIPs.
- Adds missing peers / repairs mismatched AllowedIPs via Gateway peer manager (`wg set <iface> peer <key> allowed-ips <ip>/32`).
- If any add/repair fails, **skips removals** to avoid destructive convergence from a partial failure (verified).
- Removes WireGuard peers not present in validated desired list (orphan cleanup), unless errors prevent safe removal.
- Errors are described/redacted; reconcile state exposed through result summary/logging.

#### Peer monitoring (`gateway/src/wireguard/monitor.ts`)

**Verified**:

- Default interval 30,000 ms (`WG_MONITOR_INTERVAL_MS`, minimum 1,000 ms); standalone default disabled via `WG_MONITOR_ENABLED`, enabled by `server.ts` when WG enabled.
- Reads one `wg show <iface> dump` per cycle.
- Peer classification:
  - `never_connected` if no handshake timestamp;
  - `connected` if latest handshake age ≤ stale threshold (`WG_STALE_HANDSHAKE_SEC`, default 180 s);
  - `stale` otherwise.
- Reports `tunnelUp = (connectionState === 'connected')` only; never treats stale/never-connected as up.
- Reports peers sequentially to Backend `POST /internal/gateway/peer-status` with `publicKey`, `tunnelUp`, `lastHandshakeAgeSec`, `lastHandshakeAt`, and byte counts. Report body does not include `serverId`; Backend matches by public key.
- Monitor errors (`WG_STATE_UNREADABLE`, report failures, etc.) are captured per peer/cycle; one failed report does not label peer healthy.
- Confidence: **Verified** for scheduler/monitor/peer-report code; live timing behavior not runtime-tested.

### Gateway peer manager operations

**Verified** in `gateway/src/wireguard/peers.ts`:

- Validates WireGuard public key format and peer input; normalizes bare IP or `/32` to host tunnel IP and rejects invalid/non-host routes.
- Rejects assigning one tunnel IP to a different public key (`Tunnel IP ... is already assigned to another peer`).
- Idempotent if same peer already has exact single AllowedIP `/32`; otherwise updates peer with `wg set <iface> peer <publicKey> allowed-ips <allowedIp>`.
- Removal runs `wg set <iface> peer <publicKey> remove` (idempotent semantics at route level).
- Reads peer status from `wg show <iface> dump`; computes handshake age, state (`never_connected`/`connected`/`stale`).
- Uses timeout bounds around commands (default 10,000 ms for peer ops) and classifies errors including `WG_NOT_INSTALLED`, `WG_STATE_UNREADABLE`, etc.
- Gateway internal peer routes:
  - `POST /internal/tunnel/peers`: requires internal source + Gateway key; accepts `{ publicKey, allowedIp, serverId? }`; accepts bare host IP or `/32`; returns `201` when added, `200` when already up to date/idempotent; maps validation/conflict/WG errors to HTTP statuses.
  - `DELETE /internal/tunnel/peers/:publicKey`: requires internal source + Gateway key; idempotent `200` even if peer absent.
  - `GET /internal/tunnel/hub`: requires internal source + Gateway key; returns public Hub info or `503 HUB_NOT_INITIALIZED`.
  - Internal source restriction checks socket address and `request.ip`; key errors return `401 MISSING_GATEWAY_KEY` (missing) or `401 INVALID_GATEWAY_KEY` (invalid).

### Agent-side WireGuard control and stats

**Verified** in `agent/src/tunnel/wireguard.ts`, `stats.ts`, `types.ts`:

- Platform commands:
  - Linux: `wg-quick up <conf>` / `wg-quick down <conf>`; interface state via `wg show`/`ip link`; Linux reload via `wg syncconf`; Linux fallback cleanup can use `ip` link deletion when enabled.
  - macOS: `wg-quick` branches and `/usr/local/etc/wireguard/<iface>.conf` default; not packaged.
  - Windows: `wireguard.exe /installtunnelservice <conf>` / `/uninstalltunnelservice <iface>`; `wg.exe` under `%ProgramFiles%\WireGuard` or PATH; requires WireGuard for Windows; runtime **Partially Verified**.
- Commands invoked without shell, with timeout default 20,000 ms, bounded retries for retryable errors, and secret redaction in result/log messages.
- Privilege check on non-Windows requires root (`PERMISSION_DENIED` if not root); Windows returns `null` (no Unix uid check).
- Config safety: requires file exists, readable, size-bounded, valid sections/keys, interface filename matches, non-Windows mode `0600` (auto-fixes or warns), blocks hooks/full tunnel by default.
- Preflight errors include `WG_NOT_INSTALLED`, `PERMISSION_DENIED`, `CONFIG_MISSING`, `PARSE_FAILED`, `TIMEOUT`, `COMMAND_FAILED`.
- Stats reading (`readTunnelStats`):
  - primary source: `wg show <iface> dump` (handshake time, peers, rx/tx bytes);
  - Linux interface-up aid: sysfs `/sys/class/net/<iface>/flags` IFF_UP bit (not operstate, because WireGuard point-to-point interfaces may report `unknown`);
  - fallback source: network counters when `wg` output is unavailable/error;
  - health/up logic requires a handshake within max age unless `allowUpWithoutHandshake` is explicitly enabled; default max handshake age constant is 180 seconds;
  - never throws to caller; logs/returns descriptive status with cached failure conditions where applicable.
- `TunnelManager.status()` may wait up to 3 s for a concurrent mutation and then returns safe status; heartbeat uses this.

### Tunnel readiness summary

A GUARD tunnel is usable for Gateway routing only when all verified conditions align:

1. Agent registration stored `tunnelPublicKey`, `tunnelPeerIp`, and registration timestamp in Backend.
2. Gateway Hub is initialized (if `WG_ENABLED=true`) and has the peer configured with `/32` AllowedIPs (via direct sync and/or reconcile).
3. Agent local WireGuard interface is up and has a recent handshake; Agent heartbeat reports `tunnelUp=true` (with `hubLastHandshakeAt` not stale).
4. Gateway monitor may independently update `tunnelUp` from Hub handshake state via peer-status reports.
5. Backend GUARD server status is not `OFFLINE`/`MAINTENANCE` and `tunnelUp=true` with `tunnelPeerIp` present at Gateway resolution time.
6. Service on `<tunnelPeerIp>:<originPort>` is reachable through the tunnel.

Missing any condition results in Gateway returning `503` (GUARD route unavailable) or `502`/`504` from upstream failure handling, depending on the failure point.

---

## 13. Tunnel Provisioning and Lifecycle

### 13.1 End-to-end tunnel lifecycle

| Stage | Actor | Verified actions / state changes | Confidence |
|---|---|---|---|
| 1. Enable Agent | Dashboard/API → Backend | GUARD-only token issuance/rotation, install command generation. Rotation clears tunnel/Agent binding and returns status `PENDING` unless maintenance. | **Verified** |
| 2. Install Agent | Operator → OS installer | Installs binary/bundle, env file, OS service/task; starts unless suppressed. | **Verified** |
| 3. Agent startup | Agent | Loads config, prepares local key, calls provisioning before heartbeats; errors degrade but do not initially abort process. | **Verified** |
| 4. Key registration | Agent → Backend | `POST /internal/agent/tunnel/register`; Backend allocates IP, saves key/IP/registeredAt, syncs peer via `GatewayTunnelClient`, returns Hub coordinates. Does not set `tunnelUp`. | **Verified** |
| 5. Local config + interface | Agent | Writes/reconciles config (`0600`), calls `wg-quick`/`wireguard.exe` up, reads stats; state `up`/`degraded` based on stats/health. | **Verified** (Windows runtime partial) |
| 6. Peer activation | Backend → Gateway; Gateway reconcile | Gateway peer configured via `POST /internal/tunnel/peers` or reconcile from `/internal/gateway/peers`; `/32` AllowedIPs isolation; Hub interface must be initialized. | **Verified** |
| 7. Heartbeat + Hub monitor | Agent → Backend; Gateway → Backend | Agent reports local tunnel state metrics; Gateway monitor reports Hub-observed peer state; Backend updates `tunnelUp`, handshake metrics, GUARD status. | **Verified** |
| 8. Traffic routing | Gateway proxy | Resolves GUARD server; routes to `tunnelPeerIp:originPort` only when `tunnelUp=true` and status not `OFFLINE`/`MAINTENANCE`. | **Verified** |
| 9. Convergence | Gateway reconcile/monitor | Reconcile adds/repairs missing peers and removes peers no longer in Backend desired list; monitor refreshes peer status. | **Verified** |
| 10. Rotation/disable/delete | Dashboard/API → Backend (+ Gateway client) | Removes/clears peer state, token state, status as described below; Gateway peer removal may be best-effort/non-strict; orphan cleanup via reconcile. | **Verified** |

### 13.2 Agent local provisioning sequence

**Verified** in `agent/src/tunnel/provision.ts`:

1. If tunnel disabled in config, provisioning returns skipped/success without contacting Backend.
2. Validate interface name (`[A-Za-z0-9_=+.-]{1,15}`) and create data directory (`0700`) as needed.
3. Local identity preparation (`<dataDir>/tunnel.key`):
   - if key file exists and matches WireGuard key format: reuse it; fix non-Windows mode to `0600`;
   - if key file exists but is invalid: fail with `IDENTITY_INVALID` — never silently replace corrupted identity;
   - if key file missing: attempt to recover `PrivateKey` from an existing valid config file; otherwise generate X25519 keypair and atomically create-only `tunnel.key` (`0600`).
4. Call Backend registration with public key and auth headers (timeout/retry policy in Section 8.2).
5. Validate returned Hub coordinates strictly.
6. Build config with:
   - `Address = <agentTunnelIp>/32`
   - peer `PublicKey = <hubPublicKey>`
   - `AllowedIPs = <hubTunnelIp>/32`
   - `Endpoint = <hubEndpoint>`
   - `PersistentKeepalive = 25`
   - hooks blocked (`blockHooks: true`) and full tunnel blocked.
7. Reconcile/write config file if content differs; enforce config path/interface naming and permissions.
8. Return config path/tunnel IP; `skipUp: true` means provisioning itself does not bring interface up; `TunnelManager` then calls WireGuard `up()`.

**Conditional/Verified:** When `ZP_WG_CONFIG` is not set, Agent's default tunnel config path is derived from data directory and interface name; the inspectable code also has a deeper fallback path of `/etc/wireguard/<iface>.conf` on Linux or `%ProgramData%\ZeroPlus\<iface>.conf` on Windows in `wireguard.ts` when config path is absent.

### 13.3 Backend provisioning and Gateway synchronization

**Verified** in `agents.service.ts` and `gateway.client.ts`:

- Registration requires a `GatewayTunnelClient` implementation injected via `setGatewayTunnelClient`.
  - **Default runtime gap:** no call site exists in inspected Backend source; absent external wiring, registration fails before allocation with intended `503 GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` (surfaced through `agents.routes.ts` as described in Section 8.1).
- `GatewayTunnelClient.addOrUpdatePeer` contract expects `{ serverId, publicKey, allowedIp }`.
- Inspected `GatewayClient` exposes `addPeer({ publicKey, allowedIp, serverId? })`, `removePeer(publicKey)`, and `getHubInfo()`, not `addOrUpdatePeer`; its singleton was not injected in inspected Backend wiring.
- Transport endpoints used by `GatewayClient`:
  - `POST /internal/tunnel/peers` with `{ publicKey, allowedIp, serverId? }`;
  - `DELETE /internal/tunnel/peers/:encodedKey`;
  - `GET /internal/tunnel/hub`.
- Backend `removeTunnelPeer` behavior:
  - looks up server by ID; if no server or no `tunnelPublicKey`, returns `{ removed: false }`;
  - if a registered client exists, calls `removePeer(publicKey)`; on failure logs error, and throws `GATEWAY_PEER_REMOVE_FAILED` (intended `502`) only when `strictGatewaySync: true`;
  - if no client is configured: logs warning "GatewayTunnelClient not configured; clearing DB peer state only"; throws `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` (intended `503`) only in strict mode;
  - updates DB conditional on matching `id` + `tunnelPublicKey`: clears `tunnelPublicKey`, `tunnelPeerIp`, `tunnelRegisteredAt`, `hubLastHandshakeAt`, sets `tunnelUp=false`, clears `lastHandshakeAgeSec`; does not clear `tunnelInterface`, `tunnelRxBytes`, or `tunnelTxBytes` here.
- Server deletion calls `removeTunnelPeer` with `strictGatewaySync: true` for GUARD servers with a key; tolerates peer-already-absent and Gateway-unavailable cleanup failures and continues deleting DB row; other cleanup errors abort deletion.

### 13.4 Gateway desired-state and reconciliation lifecycle

**Verified** in `agents.gateway.ts` (`GET /internal/gateway/peers`) and `gateway/src/wireguard/reconcile.ts`:

- Desired GUARD peers are only those with:
  - `setupMode = GUARD`;
  - `tunnelPublicKey != null`;
  - `tunnelPeerIp != null`;
  - `agentTokenHash != null`;
  - `status != MAINTENANCE`;
  - active organization.
- **Verified operational consequence:** a server in `MAINTENANCE`, an inactive organization, or a server with its token/peer fields cleared is omitted from the desired list. Reconciliation treats omitted peers as removals (when validation/removal safety checks allow), so Hub peer configuration does not persist through reconcile for omitted servers. When maintenance ends, the server is included again only if its token/key/IP fields still meet filters; otherwise re-enrollment may be required.
- Reconcile validates the full Backend response before mutations:
  - validates key format, IP format, uniqueness of public keys and tunnel IPs, and subnet membership;
  - if validation fails, reconciliation aborts without destructive edits.
- Mutation ordering:
  1. read current WireGuard peers in one dump;
  2. add/repair peers missing or with mismatched AllowedIPs;
  3. if any add/repair fails, do not remove peers in that cycle;
  4. remove peers no longer desired.
- Scheduler: interval default 60 s, immediate run at Gateway startup when WG enabled; overlap protected by running flag; errors described/redacted.
- Even if Backend is down during disable/delete, DB state is cleared and Gateway reconciliation will remove the orphaned Hub peer once Backend desired list is reachable and excludes it.

### 13.5 Gateway monitoring and Backend status propagation

**Verified** in `gateway/src/wireguard/monitor.ts` and `agents.service.ts`:

- Monitor runs at startup immediately and every 30 s default while WG enabled.
- A peer is connected only when its latest handshake exists and handshake age ≤ `WG_STALE_HANDSHAKE_SEC` (default 180 s); stale/never-connected map `tunnelUp=false`.
- Per peer, monitor POSTs `/internal/gateway/peer-status` with key/Gateway auth. Backend:
  - locates server by public key; rejects unknown key `404 PEER_NOT_FOUND` and mismatched optional `serverId` `403 SERVER_ID_MISMATCH`;
  - computes `hubLastHandshakeAt` from supplied timestamp or handshake age;
  - writes `tunnelUp`, `lastHandshakeAgeSec`, `hubLastHandshakeAt`, optional rx/tx bytes;
  - recomputes GUARD status via `computeGuardStatus({ tunnelUp: report.tunnelUp, lastAgentAt: stored, avgResponseTimeMs: stored })` unless `MAINTENANCE`;
  - emits status/tunnel changes; sends transition notifications; triggers AI model provisioning on GUARD → `ONLINE`;
  - does not update `lastAgentAt`.
- Heartbeat interaction: when `hubLastHandshakeAt` exists and is older than `HUB_HANDSHAKE_STALE_SEC`, Backend forces heartbeat `tunnelUp=false`. If no Hub handshake has ever been reported (`null`), Agent-reported tunnelUp is accepted. Thus Hub monitoring can override an optimistic Agent report.
- Monitor report does not include `serverId`; Backend lookup is solely by `tunnelPublicKey` (schema allows optional serverId).

### 13.6 Rotation, disable, and deletion lifecycle details

#### Token/key rotation

**Verified:**

- `rotateAgentToken` delegates to `enableTunnel` with rotation enabled.
- Sequence: generate new token, remove peer with non-strict Gateway sync, clear tunnel fields + `lastAgentAt`, set status `PENDING` unless `MAINTENANCE`, persist token/hash and cleared state, then generate install command (requires `AGENT_API_BASE_URL`).
- Old Agent token becomes invalid immediately. Old Agent heartbeat gets `401`, stops heartbeat loop, and triggers Agent shutdown path (tunnel down). Re-enrollment requires updating Agent config/install command with new token and restarting/reinstalling Agent.
- If old peer removal failed at Gateway (non-strict), Backend DB is still cleared; Gateway reconciliation will remove the orphan once desired list no longer includes it. If old Agent brings an interface up with old key in the interim, Hub no longer has an allowed peer after removal/reconcile.

#### Disable Agent

**Verified:**

- Removes peer (non-strict), clears tunnel association fields and by default token/hash.
- Does not delete server, does not start probe, does not clear `lastAgentAt`, `tunnelInterface`, `tunnelRxBytes`, `tunnelTxBytes`.
- Status recomputed for GUARD unless maintenance: `tunnelUp=false` plus stored `lastAgentAt` gives `OFFLINE` if any heartbeat existed, otherwise `PENDING`.
- If `revokeToken=false`, token remains usable; a still-running Agent can heartbeat again and set `tunnelUp` based on its running local tunnel (which would trigger status update); this is verified in service comments/behavior.

#### Server deletion

**Verified** in `servers.service.ts`:

- Requires exact domain confirmation (`CONFIRMATION_MISMATCH` 400 otherwise).
- For GUARD with `tunnelPublicKey`, attempts strict peer removal before DB delete.
- Tolerates peer-already-absent (logs info) and Gateway-unavailable cleanup errors (logs warning and continues deletion; reconciliation expected to remove orphan).
- Other peer-removal errors abort deletion.
- Deletes DB row, clears verification cooldown, sends deletion notification, emits realtime `deleted` event.

### 13.7 Restart behavior

**Agent restart:**

- Startup re-runs provisioning/registration and `ensureUp()` (when tunnel enabled), reuses valid local key file, contacts Backend for fresh Hub coordinates even when local config matches key, and restarts heartbeat loop.
- Service restart policy guarantees a fresh process attempt after crash/ordinary exit.

**Gateway restart:**

- With `WG_ENABLED=true`, Gateway re-initializes Hub, then immediately starts reconcile and monitor. Hub interface and persistent private key are intentionally preserved across restart (no Hub shutdown on Gateway exit).
- During Gateway downtime longer than `HUB_HANDSHAKE_STALE_SEC`, Backend heartbeat processing will force `tunnelUp=false` based on stale `hubLastHandshakeAt` until a fresh handshake is observed/reported.
- If Hub initialization fails on restart, startup aborts (Gateway cannot silently run WG-enabled with uninitialized Hub).

---

## 14. Agent Status Reference

### 14.1 Status dimensions

Zero Plus exposes several distinct status surfaces; they should not be conflated:

| Surface | Values / fields | Owner | Confidence |
|---|---|---|---|
| Server status (`ServerStatus` enum) | `PENDING`, `ONLINE`, `DEGRADED`, `OFFLINE`, `MAINTENANCE` | Backend server service/Agent service | **Verified** |
| Agent snapshot (`GET /servers/:serverId/agent-status`) | Telemetry snapshot + `hasToken`, `tunnelUp`, `lastAgentAt`, `isFresh` | Backend Agent service | **Verified** |
| Agent local tunnel lifecycle state | `disabled`, `down`, `bringing_up`, `up`, `degraded`, `bringing_down`, `error` | Agent `TunnelManager` (local, not persisted directly as ServerStatus) | **Verified** |
| Gateway peer connection state | `never_connected`, `connected`, `stale` | Gateway `peers.ts`/monitor | **Verified** |
| Gateway proxy target gate | Route allowed vs `502`/`503`/`504` outcomes | Gateway `forwardToOrigin.ts` | **Verified** |

### 14.2 Server status enum (`ServerStatus`)

**Verified** from Prisma enum and `servers.service.ts`:

| Status | Meaning in inspected implementation | Confidence |
|---|---|---|
| `PENDING` | No completed health/liveness signal yet: GUARD has no `lastAgentAt`; ORIGIN is `!gatewayReachable`; token rotation returns GUARD to `PENDING` unless maintenance | **Verified** |
| `ONLINE` | GUARD: `lastAgentAt` exists, heartbeat fresh, `tunnelUp=true`, response time under degraded threshold, and `originOk` not `false`; ORIGIN: `gatewayReachable=true`, `originReachable=true`, latency below degraded threshold | **Verified** |
| `DEGRADED` | Signal exists and tunnel/origin is reachable but performance/health is degraded: GUARD `avgResponseTimeMs >= SERVER_DEGRADED_RESPONSE_MS` (default 2000 ms) or heartbeat `originOk=false` while otherwise ONLINE; ORIGIN `avgResponseTimeMs >= threshold` | **Verified** |
| `OFFLINE` | GUARD: `tunnelUp=false` or stale heartbeat (when computed); ORIGIN: `originReachable=false` | **Verified** |
| `MAINTENANCE` | Manual maintenance state; overrides automatic status writes from heartbeat, hub peer reports, sweeper, and disable recomputation | **Verified** |

### 14.3 GUARD status calculation (`computeGuardStatus`)

**Verified** from `servers.service.ts`:

```text
if lastAgentAt is null:                 return PENDING
heartbeatFresh = now - lastAgentAt <= GUARD_HEARTBEAT_STALE_SEC * 1000
if !tunnelUp || !heartbeatFresh:        return OFFLINE
if avgResponseTimeMs != null
   && avgResponseTimeMs >= DEGRADED_RESPONSE_MS: return DEGRADED
return ONLINE
```

- Defaults: `GUARD_HEARTBEAT_STALE_SEC=120`; `SERVER_DEGRADED_RESPONSE_MS=2000`.
- Heartbeat processing adds one extra rule: when computed status is `ONLINE` and heartbeat reports `originOk=false`, final status becomes `DEGRADED`.
- `avgResponseTimeMs` used during heartbeat computation is stored `server.avgResponseTimeMs` if non-null, otherwise `body.originLatMs`, otherwise `null`.
- GUARD computation ignores `originReachable` and `gatewayReachable`.
- GUARD status is also recomputed:
  - on Hub peer-status reports using stored `lastAgentAt` and stored `avgResponseTimeMs`;
  - on disable using `tunnelUp=false`, stored `lastAgentAt`, stored `avgResponseTimeMs`;
  - when leaving maintenance via `computeServerStatus(server)`.
- Stale Agent sweeper sets status to `OFFLINE` (unless maintenance) and clears tunnel fields even if Hub report had not yet updated status.

### 14.4 ORIGIN status calculation (`computeOriginStatus`)

**Verified** from `servers.service.ts`:

```text
if !gatewayReachable:                   return PENDING
if !originReachable:                    return OFFLINE
if avgResponseTimeMs != null
   && avgResponseTimeMs >= DEGRADED_RESPONSE_MS: return DEGRADED
return ONLINE
```

- Agent heartbeat does not alter ORIGIN status or `safeRequestsPerSecond`; status is driven by health reports/DNS/probe flow.
- `reportHealth` persists health fields and recomputes status; `MAINTENANCE` remains preserved in health status logic (`server.status === "MAINTENANCE" ? "MAINTENANCE" : ...`, verified from relevant code section).
- Disabling Agent on ORIGIN does not start a probe or modify ORIGIN status fields.

### 14.5 Agent status snapshot (`GET /servers/:serverId/agent-status`)

**Verified** returned fields (`AgentStatusSnapshot`):

- `serverId`
- `hasToken` (true if `agentTokenHash` or raw `agentToken` exists)
- `tunnelUp`
- `lastAgentAt` (ISO string or null)
- `agentVersion`, `agentOs`, `agentArch`, `hostname`, `cpuModel`
- `memTotalBytes`, `diskTotalBytes` (strings when non-null)
- `agentCpuPercent`, `agentRamPercent`, `agentDiskPercent`, `agentLoadAvg1m`
- `estimatedMaxRps`
- `agentOriginOk`, `agentOriginLatMs`, `agentOriginStatusCode`, `agentOriginError`
- `tunnelPeerIp`, `tunnelInterface`, `lastHandshakeAgeSec`
- `tunnelRxBytes`, `tunnelTxBytes` (strings when non-null)
- `netRxBytesPs`, `netTxBytesPs`, `netInterface`
- `isFresh`: `true` when `(Date.now() - lastAgentAt) <= AGENT_FRESH_WINDOW_SEC * 1000` (default 120 s); `false` when no `lastAgentAt` or older.

**Verified nuance:** `isFresh` is a read-time calculation only; calling `agent-status` does not transition `Server.status`. The periodic sweeper/heartbeat/Hub reports drive status transitions.

### 14.6 Agent heartbeat acceptance/error responses

| Condition | Result | Confidence |
|---|---|---|
| Missing token header | `401 INVALID_AGENT_TOKEN` (route-level response with `error` object) | **Verified** |
| Invalid token / no server | `401 INVALID_AGENT_TOKEN` | **Verified** |
| Inactive organization | `403 ORGANIZATION_INACTIVE` | **Verified** |
| Body/header `serverId` mismatch (body checked in registered route; header argument supported by service) | `403 SERVER_ID_MISMATCH` | **Verified** |
| Zod body validation failure | `400 VALIDATION_ERROR` with issue details | **Verified** |
| Success | `200 { success: true, ok: true, nextHeartbeatSec, data: {...} }` | **Verified** |
| 5xx `AgentServiceError` | Logged unhandled and returned `500 INTERNAL_ERROR` by `agents.routes.ts` generic handler (verified route caveat; not runtime-tested) | **Verified source behavior** |

### 14.7 Agent local identity/status information

**Verified** in `identity.ts` and `version.ts`:

- OS mapping: `linux → LINUX`, `win32 → WINDOWS`, `darwin → DARWIN`; other platforms map to `UNKNOWN`.
- Architecture label: `x64 → amd64`; other architectures use platform arch string.
- Identity fields: hostname, OS platform/release, architecture, CPU count, agent version, product version (`zpagent/<version>`), optional server ID, optional tunnel interface/peer IP.
- User-Agent format: `ZeroPlus-Agent/<version> (<platform>; <archLabel>; host=<host>)`.

---

## 15. Tunnel Status Reference

### 15.1 Backend tunnel fields on `Server`

**Verified** from Prisma and `agents.service.ts`:

| Field | Meaning | Written by | Cleared/behavior | Confidence |
|---|---|---|---|---|
| `tunnelPublicKey` | Registered Agent WireGuard public key | `registerTunnelPeer` | Cleared by token rotation, disable, `removeTunnelPeer`; matched in Hub peer-status lookup | **Verified** |
| `tunnelPeerIp` | Backend-assigned unique IPv4 in `WG_TUNNEL_SUBNET` | `registerTunnelPeer` | Never overwritten by heartbeat; cleared by rotation/disable/remove | **Verified** |
| `tunnelRegisteredAt` | Registration timestamp | `registerTunnelPeer` | Cleared by rotation/disable/remove | **Verified** |
| `tunnelUp` | Effective tunnel up boolean | Registration does **not** set true; heartbeat and Hub peer-status write it; disable/remove/sweeper force false | Hub stale handshake can force heartbeat to false; sweeper clears | **Verified** |
| `hubLastHandshakeAt` | Last handshake timestamp reported by Hub | `reportHubPeerStatus` | Used as authority for stale handshake override; cleared by rotation/disable/remove | **Verified** |
| `lastHandshakeAgeSec` | Agent/Hub reported handshake age | Heartbeat/Hub report | Cleared when heartbeat tunnelUp false or remove/sweeper/disable | **Verified** |
| `tunnelInterface` | Local interface name reported by Agent | Heartbeat (snapshot and history) | Cleared when heartbeat tunnelUp false and by sweeper; **not** cleared by disable/remove (observed) | **Verified** |
| `tunnelRxBytes`, `tunnelTxBytes` | Cumulative tunnel byte counters | Heartbeat/Hub report | Cleared when heartbeat tunnelUp false and by sweeper; **not** cleared by disable/remove (observed) | **Verified** |

### 15.2 Agent `TunnelManager` states

**Verified** from `agent/src/tunnel/manager.ts`:

| State | Meaning | Confidence |
|---|---|---|
| `disabled` | Tunnel disabled by configuration (`ZP_TUNNEL_ENABLED=false`) | **Verified** |
| `down` | Enabled but not up yet / torn down | **Verified** |
| `bringing_up` | Provisioning and WireGuard `up()` in progress | **Verified** |
| `up` | Interface up and tunnel stats healthy (`tunnelUp && healthy`) | **Verified** |
| `degraded` | Interface up but awaiting healthy handshake, or stats not healthy; also runtime degraded states | **Verified** |
| `bringing_down` | Tunnel teardown in progress | **Verified** |
| `error` | Provisioning or interface operation failed | **Verified** |

- `TunnelManager.status()` returns `TunnelStatus` sourced from `wireguard/stats.ts` (with configured peer IP enrichment and manager metadata).
- `status()` waits up to 3 s for an in-progress mutation; never throws into heartbeat.
- Dry-run mode reports a status but keeps `tunnelUp=false` during simulated up (verified code sets `tunnelUp: false`, state transition `up` with `dryRun` detail).

### 15.3 Agent tunnel stats (`readTunnelStats`)

**Verified** from `agent/src/tunnel/stats.ts` and `types.ts`:

| Field/behavior | Verified detail | Confidence |
|---|---|---|
| Primary source | `wg show <iface> dump` gives latest handshake, peers, rx/tx bytes | **Verified** |
| Linux interface check | Reads `/sys/class/net/<iface>/flags` IFF_UP bit; does not rely on `operstate` (WireGuard interfaces may report `unknown`) | **Verified** |
| Fallback source | `net_counters` fallback when `wg` dump unavailable or errors; result includes source indicator | **Verified** |
| Handshake age threshold | Default `DEFAULT_MAX_HANDSHAKE_AGE_SEC = 180`; `allowUpWithoutHandshake` option can allow up without a handshake (default false) | **Verified** |
| Health | Healthy/up requires valid handshake within threshold unless explicitly allowed; otherwise degraded/down semantics | **Verified** |
| Error safety | Function catches internal errors and returns a status; uses cached failure info for missing `wg`/permission denied | **Verified** |
| Output fields used in heartbeat | `tunnelUp`, interface name, `lastHandshakeAgeSec`, `tunnelRxBytes`, `tunnelTxBytes`; Manager enriches with configured peer IP | **Verified** |

### 15.4 Gateway peer connection states

**Verified** from `gateway/src/wireguard/peers.ts` and `monitor.ts`:

| Gateway state | Definition | Monitor `tunnelUp` | Confidence |
|---|---|---|---|
| `never_connected` | No handshake timestamp exists | `false` | **Verified** |
| `connected` | Latest handshake age ≤ stale threshold (default `WG_STALE_HANDSHAKE_SEC=180`, monitor default constant 180) | `true` | **Verified** |
| `stale` | Latest handshake exists but age > threshold | `false` | **Verified** |

- Monitor's report to Backend uses `tunnelUp = (connectionState === 'connected')`.
- Peer manager default stale threshold constant is also 180 seconds.
- `GET /internal/tunnel/hub` returns Hub info when enabled and initialized; otherwise `503 HUB_NOT_INITIALIZED`.

### 15.5 Tunnel-related error codes

| Code | Source | Meaning / trigger | Confidence |
|---|---|---|---|
| `TUNNEL_HUB_NOT_CONFIGURED` | Backend service | Required Hub env vars missing | **Verified** |
| `TUNNEL_HUB_CONFIG_INVALID` | Backend service | Hub public key invalid or subnet CIDR invalid | **Verified** |
| `TUNNEL_SUBNET_EXHAUSTED` / `TUNNEL_IP_ALLOCATION_FAILED` | Backend service | No free tunnel IP / allocation retry failure | **Verified** |
| `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` | Backend service | No `GatewayTunnelClient` injected | **Verified** |
| `GATEWAY_PEER_SYNC_FAILED` / `GATEWAY_PEER_REMOVE_FAILED` | Backend service | Gateway peer sync/remove failure (rollback/log behavior varies) | **Verified** |
| `PEER_NOT_FOUND` / `SERVER_ID_MISMATCH` | Backend Gateway peer-status | Unknown public key / mismatched optional serverId | **Verified** |
| `RATE_LIMITED` | Backend Agent register route | >10 register requests/min per IP + token-hash prefix | **Verified** |
| `IDENTITY_INVALID` | Agent provision | Local tunnel key file invalid/corrupted; refuses replacement | **Verified** |
| `WG_NOT_INSTALLED` | Agent/Gateway WireGuard modules | Required `wg`/`wg-quick`/`wireguard.exe` not found | **Verified** |
| `PERMISSION_DENIED` | Agent WireGuard module | Non-root on Unix or access denied to config/command | **Verified** |
| `CONFIG_MISSING` / `PARSE_FAILED` | Agent WireGuard module | Missing/read/parse/validation failure of tunnel config | **Verified** |
| `TIMEOUT` / `COMMAND_FAILED` | Agent WireGuard module | Command timeout or non-zero exit | **Verified** |
| `HUB_NOT_INITIALIZED` | Gateway Hub route | Hub disabled/not enabled/not initialized | **Verified** |
| `FORBIDDEN_SOURCE` / `MISSING_GATEWAY_KEY` / `INVALID_GATEWAY_KEY` | Gateway internal WireGuard routes | Source not internal / missing key / invalid key | **Verified** |
| `WG_STATE_UNREADABLE` | Gateway monitor/reconcile | Could not read WireGuard state (`wg show dump`) | **Verified** |

### 15.6 Gateway proxy tunnel gating

**Verified** in `forwardToOrigin.ts`:

- GUARD cached entry with `tunnelUp=false` causes Backend re-resolution rather than trusting cache.
- A GUARD target missing `tunnelPeerIp` returns `503` JSON error.
- A GUARD target with `tunnelUp=false` returns `503` JSON error (status message indicates GUARD WireGuard tunnel unavailable).
- Server status `OFFLINE` or `MAINTENANCE` rejects routing before target selection.
- Backend resolution failure returns `503` "Unable to resolve protected host".
- Request timeout/upstream failures map `504`/`502`; ORIGIN health failures are asynchronously reported to Backend; GUARD failures do not trigger that ORIGIN health report in inspected code.
- Realtime cache TTL: ORIGIN 60 s, GUARD 10 s; route eligibility may lag Backend state up to cache TTL or until re-resolution.

---

## 16. Status Transitions and State Relationships

### 16.1 GUARD state transition drivers

**Verified** from `agents.service.ts` and `servers.service.ts`:

| Trigger | Inputs/writes | Resulting status behavior | Confidence |
|---|---|---|---|
| Server created as GUARD / no heartbeat yet | `lastAgentAt = null` | `computeGuardStatus` yields `PENDING`; `agent-status.isFresh=false` | **Verified** |
| First GUARD heartbeat with `tunnelUp=true` and fresh `lastAgentAt=now` | Heartbeat transaction writes Agent fields and computes status | `ONLINE` unless `avgResponseTimeMs >= 2000` → `DEGRADED`, or `originOk=false` → `DEGRADED` | **Verified** |
| GUARD heartbeat with `tunnelUp=false` (Agent report, or forced false by stale Hub handshake) | `tunnelUp=false`, `lastAgentAt=now`, tunnel metric fields cleared | `OFFLINE` (average/origin checks skipped because offline precedes them) | **Verified** |
| GUARD heartbeat with `tunnelUp=true`, `originOk=false` | Computed `ONLINE` downgraded to `DEGRADED` | `DEGRADED` | **Verified** |
| GUARD heartbeat with slow average response ≥ `SERVER_DEGRADED_RESPONSE_MS` | `computeGuardStatus` returns `DEGRADED` | `DEGRADED` | **Verified** |
| Hub peer-status report `tunnelUp=true`/`false` | Updates tunnelUp/handshake; recomputes status from stored `lastAgentAt` and `avgResponseTimeMs` | If no `lastAgentAt` → remains `PENDING`; if stale heartbeat or `tunnelUp=false` → `OFFLINE`; else `ONLINE`/`DEGRADED` by latency | **Verified** |
| Hub peer-status report causes status change | Same as above | Emits status event, sends transition notification, AI model provisioning on to `ONLINE` | **Verified** |
| Stale Agent sweeper run | Last heartbeat older than fresh window OR Hub handshake stale; row status/tunnel up older state | Clears tunnel fields, sets `tunnelUp=false`, status `OFFLINE` unless maintenance; conditional update guards against race with new heartbeat | **Verified** |
| Token rotation | Removes peer non-strict, clears `lastAgentAt` and tunnel fields | Status `PENDING` unless maintenance | **Verified** |
| Disable Agent | Removes peer non-strict, `tunnelUp=false`, clears key/IP/handshake fields (token revoked unless `revokeToken:false`) | Recompute: `OFFLINE` if `lastAgentAt` exists, `PENDING` if never heartbeated; maintenance preserved | **Verified** |
| Maintenance enabled | `setMaintenance(enabled=true)` | Status `MAINTENANCE`; heartbeat/hub/sweeper/disable skip automatic status writes | **Verified** |
| Maintenance disabled | `setMaintenance(enabled=false)` recomputes with `computeServerStatus(server)` | Immediately recomputed from current fields (e.g., could be `OFFLINE` if `tunnelUp=false` or stale `lastAgentAt`) | **Verified** |
| Transfer/update to maintenance state | Maintenance precedence | Events broadcast on changes | **Verified** |

### 16.2 Transition notification matrix (GUARD)

**Verified** mapping in `notifyGuardTransition`:

| From | To | Notification type | Severity | Title (source string) | Confidence |
|---|---|---|---|---|---|
| `ONLINE` or `DEGRADED` | `OFFLINE` | `SYSTEM` | 4 | `السيرفر لا يستجيب` | **Verified** |
| `OFFLINE` | `ONLINE` or `DEGRADED` | `SERVER_RECOVERY` | 1 | `السيرفر رجع يعمل` | **Verified** |
| `PENDING` | `ONLINE` or `DEGRADED` | `SYSTEM` | 1 | `تم تفعيل الـ Guard` | **Verified** |
| Any GUARD non-ONLINE | `ONLINE` | AI model provisioning request (heartbeat, hub peer-status, maintenance disable) | — | No separate notification title in inspected path | **Verified** |

- Transitions to `MAINTENANCE` are handled through server maintenance flow and realtime events; not through `notifyGuardTransition`.
- Socket/realtime events: emitted when status or `tunnelUp` changes; heartbeat also emits Agent metrics event every tick.

### 16.3 ORIGIN state transitions

**Verified**:

| Trigger | Result | Confidence |
|---|---|---|
| `!gatewayReachable` | `PENDING` | **Verified** |
| `gatewayReachable=true`, `!originReachable` | `OFFLINE` | **Verified** |
| `originReachable=true`, `avgResponseTimeMs >= 2000` (default) | `DEGRADED` | **Verified** |
| `originReachable=true`, latency below threshold or null | `ONLINE` | **Verified** |
| `MAINTENANCE` set | `MAINTENANCE`; health reports preserve maintenance; unset recomputes `computeServerStatus` | **Verified** |
| Agent heartbeat on ORIGIN | Does not change ORIGIN status/`safeRequestsPerSecond`; telemetry snapshot/history still updated | **Verified** |

### 16.4 Relationship between `isFresh`, `tunnelUp`, and `status`

- **Verified:** `isFresh` (dashboard snapshot) uses `AGENT_FRESH_WINDOW_SEC`; GUARD status computation uses `GUARD_HEARTBEAT_STALE_SEC`; sweeper uses both heartbeat age (`AGENT_FRESH_WINDOW_SEC`) and Hub handshake age (`HUB_HANDSHAKE_STALE_SEC`); heartbeat stale-Hub override uses `HUB_HANDSHAKE_STALE_SEC`. These defaults are 120 s, 120 s, and 120 s respectively (Hub stale min 30 s when configured), but they are separate settings and can diverge if operators change them.
- **Verified:** `tunnelUp` is a Boolean stored on `Server`, not an enum; it can be true while `status` is `PENDING` (Hub report arrived before any heartbeat) or `MAINTENANCE` (maintenance invariant), and false while Agent snapshot telemetry is `isFresh=true`.
- **Verified:** Registration sets key/IP/registeredAt but not `tunnelUp=true`; first heartbeat after interface up drives initial tunnelUp (unless Hub override forces false).
- **Verified:** Hub report can flip `tunnelUp`/status even without a fresh Agent heartbeat, but `computeGuardStatus` prevents `ONLINE` without a stored `lastAgentAt`.
- **Verified:** If Agent stops heartbeating but Hub reports remain fresh/up, `computeGuardStatus` sees stale stored `lastAgentAt` (older than threshold) and returns `OFFLINE` on the next Hub report; sweeper also sets OFFLINE.
- **Verified:** Gateway routing also checks Backend `status` (`OFFLINE`/`MAINTENANCE`) and `tunnelUp`/`tunnelPeerIp`; GUARD cache TTL 10 s means brief inconsistency is possible after state transitions.

### 16.5 Lifecycle state diagram (textual)

```text
GUARD provisioning:
  (no token) -> enable-tunnel -> token issued, install command returned
  -> install Agent -> Agent startup -> local key -> register -> IP + peer saved
  -> Agent config/up -> heartbeat(tunnelUp=true) -> ONLINE/DEGRADED
     (or Hub peer-status report updates status after a heartbeat exists)
  -> heartbeat(tunnelUp=false) / Hub stale handshake / stale sweeper / disable
     -> OFFLINE
  -> token rotate -> PENDING (unless MAINTENANCE)
  -> maintenance on -> MAINTENANCE; maintenance off -> recomputed status
```

---

## 17. Common Problems and Troubleshooting

The table below distinguishes source-verified failures from general diagnostic guidance. It intentionally avoids inventing shell commands or recovery endpoints not present in inspected source. Use the host's service manager/logging (systemd journal on Linux; Task Scheduler/Windows service tooling on Windows) and Backend/Gateway logs as diagnostic channels (**General Diagnostic Guidance**).

| Symptom / error | Verified likely cause | Diagnostic evidence / guidance | Confidence |
|---|---|---|---|
| `enable-tunnel`/rotate fails with `409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE` | Server is `ORIGIN`; `setupMode` immutable | Verify server setupMode; GUARD servers only support Agent tunnel enable/rotate | **Verified** |
| `enable-tunnel` returns `409 AGENT_TOKEN_ALREADY_ISSUED` | Token already exists, `rotateToken` not true, and raw token not stored | Use `rotate-agent-token` (or enable with rotation) to issue a new token/command; old token invalidated on rotation; token is one-time visible by design | **Verified** |
| Enable/rotate returns `500 INTERNAL_ERROR` despite logs showing `AGENT_API_BASE_URL_NOT_CONFIGURED` | Missing `AGENT_API_BASE_URL`; service throws 503 but `agents.routes.ts` generic handler maps 5xx `AgentServiceError` to 500. Token update may already have occurred before command build | Configure `AGENT_API_BASE_URL` before enabling/rotating; after fixing, retry with rotation if token was already persisted | **Verified source behavior / General Diagnostic Guidance** |
| Install script URL returns missing/404/network error | Backend default URL (`zero-plus-hq/zero-plus-agent`, `v0.1.0`) may differ from actual release repo/tag; network/proxy blocked; overrides unset | Confirm actual release location; configure `AGENT_INSTALL_SCRIPT_URL`/`AGENT_WINDOWS_INSTALL_SCRIPT_URL` or installer `-Repo`/`--repo`/`-Version`/`--version` as appropriate; URL availability is **Unverified** | **Conditional** |
| Checksum verification fails or checksums unavailable | Artifact mismatch, network truncation, or missing `checksums.txt`; explicit checksums URL failure is fatal on Linux | Inspect installer log; verify artifact/checksum source; skip switches exist but reduce integrity assurance (use only with controlled risk) | **Verified installer behavior / General Diagnostic Guidance** |
| Bundle mode fails | Node.js <20 or missing on PATH | Installer requires Node >=20 for bundle; use binary mode if compatible binary is available or provide Node >=20 | **Verified** |
| Windows `-UseWindowsService` fails | Attempted in bundle mode, or WireGuard tools missing | Service mode requires native `.exe`; ensure binary install and WireGuard for Windows tools (`wireguard.exe`, `wg.exe`) | **Verified** |
| Linux install fails prerequisites | Not Linux/root, `curl` missing, or systemd/systemctl missing | Installer enforces Linux, root, `curl`, `systemctl`; satisfy prerequisites and rerun installer | **Verified** |
| Agent process starts but no heartbeats / server stays `PENDING` | Missing/incomplete `apiBaseUrl`, token, serverId; wrong heartbeat path; network/TLS failure; explicit env file missing; invalid config values | Inspect Agent logger output from service/task; check env file path/values (never print token); confirm `ZP_HEARTBEAT_PATH` starts with `/` and API URL reachable; validate token/serverId from fresh enable/rotate | **Verified / General Diagnostic Guidance** |
| Heartbeat returns `401`/`403`; Agent stops heartbeating | Token invalid/revoked, organization inactive (`403`), serverId mismatch (`403`), or deleted server | Agent stops heartbeat loop on 401/403 and enters shutdown; on systemd `Restart=always` this can produce restart loops. Reissue token via rotation and update Agent config/restart | **Verified** |
| Heartbeat route returns `500 INTERNAL_ERROR` on service error | 5xx `AgentServiceError` or unexpected error; route generic handler logs unhandled | Check Backend logs for underlying code; if DB/validation cause, fix backend/input | **Verified source behavior** |
| Tunnel register returns 500/logs `GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` | No `setGatewayTunnelClient` default wiring in inspected Backend source | This is a source-level wiring gap; external composition must inject a client implementing `addOrUpdatePeer`/`removePeer`. Also `GatewayClient` exposes `addPeer` not `addOrUpdatePeer` | **Verified (code gap)** |
| Register returns `TUNNEL_HUB_NOT_CONFIGURED` / `TUNNEL_HUB_CONFIG_INVALID` | Missing/invalid Backend `WG_TUNNEL_SUBNET`, `WG_HUB_PUBLIC_KEY`, `WG_HUB_ENDPOINT`, `WG_HUB_TUNNEL_IP`; bad key/subnet format | Configure required Backend Hub env; public key must match 44-char key format; subnet must be IPv4 `/16`–`/30` | **Verified** |
| Register returns `RATE_LIMITED` (429) | More than 10 attempts/minute for IP + token hash prefix | Wait for `Retry-After`; Agent retries 429 with bounded Retry-After up to 1–30 s; avoid repeated manual loops | **Verified** |
| Register fails `GATEWAY_PEER_SYNC_FAILED` (or 500) | Gateway peer add failed: Gateway unavailable, Gateway key mismatch (`401`), Hub not initialized, WG command error | DB is rolled back to previous key/IP; check Backend/Gateway connectivity, shared secret alignment, `WG_ENABLED`/Hub initialization, Gateway peer API logs. `agents.routes.ts` may surface 500 | **Verified / Conditional** |
| Agent logs `IDENTITY_INVALID` | Local `<dataDir>/tunnel.key` is corrupted/invalid; Agent refuses to replace it | No automatic replacement exists. Operator must resolve local key file issue with controlled manual intervention; then Agent restart can generate/register a new key if no valid key is present | **Verified source behavior / General Diagnostic Guidance** |
| Agent tunnel errors `WG_NOT_INSTALLED` / `PERMISSION_DENIED` / `CONFIG_MISSING` / `PARSE_FAILED` | Missing WireGuard tools, non-root process, bad config path/name, invalid config syntax/hooks/full tunnel | Agent source hints: install wireguard-tools on host; run Agent as root/privileged service; verify configured path filename matches interface and file passes validation with mode 0600 on Unix. Agent heartbeat continues in degraded mode | **Verified / General Diagnostic Guidance** |
| Tunnel fails at Agent startup and never recovers automatically | Initial `ensureUp()` failure is logged; no background `ensureUp` retry loop exists in `index.ts` | After fixing host/tool/Backend/Gateway cause, restart the Agent process/service (verified startup will re-run provisioning/ensureUp). Heartbeats before restart report `tunnelUp=false` | **Verified limitation / General Diagnostic Guidance** |
| Server status stays `OFFLINE` while Agent is running | Heartbeat `tunnelUp=false`: local interface down/degraded; or Hub `hubLastHandshakeAt` older than `HUB_HANDSHAKE_STALE_SEC` forces false; or sweeper marked stale; or disabled | Inspect Agent tunnel logs/stats (via Agent logging) and Backend `agent-status` tunnel fields; check Gateway monitor/peer config and Hub handshakes; verify latest heartbeat arrival. Note `originOk=false` yields `DEGRADED`, not `OFFLINE`, when tunnel is otherwise online | **Verified / General Diagnostic Guidance** |
| Status remains `PENDING` even though Hub reports peer up | `computeGuardStatus` returns `PENDING` whenever `lastAgentAt` is null; Hub report alone does not create heartbeat | Verify Agent heartbeat reaches Backend with valid token/serverId; check API URL/path/network | **Verified** |
| Hub peer status update produces `DEGRADED` unexpectedly | Stored `avgResponseTimeMs >= SERVER_DEGRADED_RESPONSE_MS` (default 2000 ms) or heartbeat `originOk=false` downgrade | Inspect stored latency or optional `ZP_ORIGIN_HEALTH_URL` probe result/`agentOriginOk`; tune threshold only with operational justification | **Verified** |
| GUARD visitor requests return `503` | Gateway resolution gate: `tunnelPeerIp` missing, `tunnelUp=false`, server status `OFFLINE`/`MAINTENANCE`, or Backend resolve unavailable; cache TTL for GUARD 10 s (cached false re-resolves) | Check Backend server `status`, `tunnelUp`, `tunnelPeerIp`, Gateway resolution logs; verify tunnel monitor/reconcile and Hub peer configuration. Wait/observe beyond cache TTL after state change | **Verified / General Diagnostic Guidance** |
| Visitor request returns `502`/`504` for GUARD | Upstream connection failure (`502`) or timeout (`504`) after routing to `tunnelPeerIp:originPort` | Confirm target service listens on expected `originPort` on Guard host and route through tunnel works; service/firewall/host issues are outside Agent control | **Verified mapping / General Diagnostic Guidance** |
| Tunnel disappears during `MAINTENANCE` | Backend desired peer endpoint excludes `status = MAINTENANCE`; Gateway reconcile removes undesired peers | Expect Hub peer removal during maintenance; after maintenance ends, verify server still has token/key/IP and re-registration if needed; plan maintenance windows accordingly | **Verified** |
| Gateway WireGuard features unavailable / Hub not initialized | `WG_ENABLED=false` (default) so Gateway skips Hub, reconcile, monitor; or Hub init/required env/commands failed | Check Gateway config validation/logs; required `WG_TUNNEL_SUBNET`, `WG_HUB_TUNNEL_IP`, `WG_HUB_ENDPOINT`; verify `wg`/`ip` exist and interface/key permissions; startup aborts on Hub init failure when WG enabled | **Verified** |
| Standalone reconcile/monitor not running | Scheduler helper defaults to disabled via `WG_RECONCILE_ENABLED`/`WG_MONITOR_ENABLED` unless called with options; Gateway `server.ts` explicitly enables both when WG enabled | Run Gateway via its server entrypoint or set enable flags/options as deployment requires | **Verified** |
| Backend↔Gateway `401`/`403` internal auth errors | Secret mismatch: Backend incoming expects `GATEWAY_SECRET`; Backend outbound uses `GATEWAY_INTERNAL_KEY` fallback `GATEWAY_SECRET`; Gateway expects `WG_INTERNAL_API_KEY` fallback `GATEWAY_INTERNAL_SECRET`, minimum 32 chars | Align configured secrets; verify Gateway startup config validation; check `MISSING_GATEWAY_KEY` vs `INVALID_GATEWAY_KEY` logs | **Verified** |
| Gateway WireGuard internal API returns `FORBIDDEN_SOURCE` | Caller source address or `request.ip` is not loopback/private/unique-local; route fails closed even with `trustProxy: true` | Ensure internal calls originate from internal network addresses; do not rely on spoofed forwarding headers | **Verified** |
| Custom tunnel register path configured but Agent ignores it | Backend/installer pass `ZP_TUNNEL_REGISTER_PATH`, but Agent hardcodes `/internal/agent/tunnel/register` | Use the default backend route contract; changing path requires code change not present in inspected Agent source | **Verified limitation** |
| ORIGIN Agent heartbeat does not change server status/capacity | Expected separation: ORIGIN status is driven by DNS/probe/health; heartbeat only updates Agent snapshot/history and `estimatedMaxRps` telemetry | Not a defect for ORIGIN; for GUARD, heartbeat drives status/safeRequestsPerSecond | **Verified** |
| `ZP_HARDEN=true` makes no visible firewall/SSH changes | Hardening modules are zero-byte; flags parsed but no implementation | Manage host firewall/SSH controls externally; do not rely on Agent hardening flags | **Not Implemented** |
| Agent config contains `ZP_TUNNEL_REGISTER_PATH` but logs still show default path | Same hardcoded Agent path issue; install payload/config writes path but Agent ignores it | See above | **Verified limitation** |
| Heartbeat X-Server-Id header mismatch not rejected while body mismatch is | `agents.routes.ts` calls `processHeartbeat(fastify, token, body)` without passing header serverId; service checks body serverId | Ensure body `serverId` matches server; Agent sends both header and body by default | **Verified nuance** |

---

## 18. Recovery and Reinstallation

### 18.1 Recovering Agent authentication/enrollment

**Verified recovery paths:**

1. **Issue new token and install command:**
   - `POST /servers/:serverId/rotate-agent-token` (or enable-tunnel with `rotateToken: true`) while server is GUARD.
   - Requires `AGENT_API_BASE_URL` configured (otherwise command build fails; token state may already be updated).
   - Rotation removes peer non-strict, clears tunnel/Agent binding, resets status to `PENDING` unless `MAINTENANCE`, and invalidates old token.
   - Update the Agent's configured token (or reinstall using the new command) and restart the Agent service/task/process.
   - Result: Agent authenticates with new token, runs provisioning/registration, and heartbeats again.
2. **Development-only raw-token reuse:** only if `AGENT_STORE_RAW_TOKEN=1|true` and raw token was stored; re-calling enable-tunnel without rotate returns existing raw token. Production default does not store raw token, so rotation is required.
3. **Disable then re-enable:**
   - `disable-agent` default revokes token and removes peer state; `enable-tunnel` then issues a fresh token and install command.
   - If `disable-agent` was called with `revokeToken: false`, token remains valid; re-enable without rotate may return 409 unless raw token stored; use rotation if a new command is needed.

### 18.2 Recovering tunnel registration/key state

**Verified behavior and constraints:**

- **Idempotent re-registration:** if Agent still has the same WireGuard public key and Backend still has `tunnelPeerIp`, registration calls `addOrUpdatePeer` with the same key/IP and returns existing Hub coordinates. This is the normal recovery path after Gateway peer loss or Agent restart.
- **Key rotation on Agent side:**
  - valid existing `<dataDir>/tunnel.key` is reused;
  - if key file is missing and no valid key can be recovered from config, Agent generates a new keypair and registers it;
  - Backend allocates/reuses IP as described, syncs new peer, rolls back on Gateway sync failure, and best-effort removes old peer key after successful sync;
  - if `tunnel.key` exists but is invalid, Agent returns `IDENTITY_INVALID` and refuses automatic replacement. Recovery requires operator intervention on the local identity file; no automated recovery is implemented.
- **Gateway peer loss recovery:** Gateway reconciliation runs immediately at startup and every 60 s default while WG enabled; it re-adds peers present in Backend desired list and repairs AllowedIPs mismatches. If Backend desired list excludes the server (e.g., `MAINTENANCE`, missing tokenHash/key/IP), reconciliation removes it instead; ensure enrollment fields are valid before relying on reconcile.
- **Gateway sync failure during registration:** Backend rolls DB back to previous key/IP/registration timestamp and returns intended `GATEWAY_PEER_SYNC_FAILED` (route caveat may return 500). Fix Gateway/secret/Hub connectivity, then re-run Agent provisioning/restart so registration retries.
- **Gateway unavailable during disable/rotate/delete:** non-strict/tolerant cleanup paths clear or allow deletion; Gateway reconciliation later removes orphaned peers when Backend desired list is available. If registration failed before Gateway sync, DB rollback keeps previous state rather than split-brain.

### 18.3 Recovering tunnel connectivity

**Verified mechanisms:**

- **Agent process restart:** startup `ensureUp()` re-runs provisioning/registration and WireGuard `up()`. There is no in-process automatic retry loop for a failed initial `ensureUp()`, so restart is the verified runtime recovery trigger after fixing the underlying cause (tools/permissions/network/Backend/Gateway).
- **Linux service supervision:** systemd `Restart=always`, `RestartSec=5`; if process exits (including heartbeat loop stop after 401/403 or fatal startup error), systemd restarts it. With invalid token, restart alone will not fix authentication and can loop; re-enroll first.
- **Windows supervision:** Scheduled Task restart count 999/interval 1 minute; Windows Service failure actions restart after 5 s/5 s/10 s with 86400 s reset period.
- **Gateway restart:** persistent Hub key/interface preserved; with WG enabled Gateway re-initializes Hub and immediately starts reconcile/monitor. After Gateway downtime, stale Hub handshake can force `tunnelUp=false` on heartbeats until fresh Hub handshake/report.
- **Heartbeat authentication failure (`401`/`403`):** heartbeat loop stops automatically; Agent shutdown path brings tunnel down. Reissue/reconfigure credentials and restart Agent. Do not expect automatic token refresh; none is implemented.
- **Hub handshake stale override:** if `hubLastHandshakeAt` is older than `HUB_HANDSHAKE_STALE_SEC`, heartbeat tunnelUp is forced false even if the local Agent reports up. Restoring Gateway monitor/reporting with fresh handshake is required for up status to propagate again.
- **No automatic local interface re-up loop after failed startup:** verified limitation; restart is required after remediation.

### 18.4 Reinstallation and reconfiguration

**Verified installer behavior on rerun:**

- Running the Linux installer again with desired arguments/paths updates binary/bundle, rewrites `/etc/zeroplus/agent.env` (preserving extra non-installer `ZP_*` variables per script rules), installs/updates `/etc/systemd/system/zpagent.service`, reloads/enables systemd unit, and restarts/starts it unless `--no-start`/`ZP_NO_START`.
- Running the Windows installer again updates files under `%ProgramFiles%\ZeroPlus\Agent\`, rewrites `%ProgramData%\ZeroPlus\agent.env` and restricted ACL, updates `zpagent-run.cmd`, and registers/starts the Scheduled Task or Windows Service unless `-NoStart`.
- **Verified:** Installers do not remove the Agent's data directory or local tunnel identity file (`tunnel.key`) as part of normal installation steps; a reinstall/restart can reuse a valid existing identity key and re-register idempotently. Inspected installers do not set `ZP_DATA_DIR`; the Agent's default data directory applies unless explicitly configured.
- **Verified:** To switch enrollment token/server identity, use Backend rotation/disable + new install command and update Agent configuration/service; old token stops authenticating once rotated/revoked.
- **Verified limitation:** No dedicated uninstall/decommission script was found in inspected Agent installers/files. Decommissioning should combine Backend disable/delete flows with host service/task removal using OS tooling; exact cleanup outside inspected scope is **Unverified**.
- **General Diagnostic Guidance:** Preserve configuration/environment files and secrets during backup, never paste real tokens/private keys into tickets or documentation, and validate service/task identity and privileges after reinstall.

---

## 19. Security and Operational Considerations

### 19.1 Deployment security checklist

1. **Configure Backend before enabling Agents (Verified requirement):** set `AGENT_API_BASE_URL`; set Hub coordinates `WG_TUNNEL_SUBNET`, `WG_HUB_PUBLIC_KEY`, `WG_HUB_ENDPOINT`, `WG_HUB_TUNNEL_IP`; set `GATEWAY_SECRET` (≥32 chars). Missing `AGENT_API_BASE_URL` still breaks install-command generation after token state persistence.
2. **Close the GatewayTunnelClient wiring gap (Verified gap):** ensure an injected `GatewayTunnelClient` implements `addOrUpdatePeer`/`removePeer`; inspected Backend source has no default injection and `GatewayClient` exposes `addPeer`, not `addOrUpdatePeer`. Without external wiring, tunnel registration cannot complete.
3. **Align shared secrets (Verified requirement):** Backend incoming Gateway key uses `GATEWAY_SECRET`; Backend outbound uses `GATEWAY_INTERNAL_KEY` or fallback `GATEWAY_SECRET`; Gateway incoming uses `WG_INTERNAL_API_KEY` or fallback `GATEWAY_INTERNAL_SECRET` (≥32 chars). Mismatches produce 401/403 sync and monitor failures.
4. **Enable Gateway WireGuard explicitly (Conditional):** `WG_ENABLED=true` plus required Hub env/commands; otherwise Gateway skips Hub/reconcile/monitor and tunnel peer API cannot report an initialized Hub.
5. **Pin and verify release artifacts (Conditional):** reconcile Backend default script URLs/tag (`v0.1.0`, `zero-plus-hq/zero-plus-agent`) with actual published installer/agent artifacts; prefer checksum verification; keep installer repo/version/env overrides consistent. Live URLs are **Unverified** in this audit.
6. **Protect Agent credentials and config files (Verified operational controls):** Linux env/config `0600` root-owned; Windows ACL restricted to SYSTEM/Administrators; avoid `AGENT_STORE_RAW_TOKEN` and `ZP_TLS_INSECURE` in production without explicit risk acceptance; rotate tokens through Backend rather than sharing them.
7. **Restrict Backend `/internal/agent/*` exposure (General Diagnostic Guidance):** routes rely on Agent token authentication; registration has rate limiting (10/min per IP + token hash prefix) while heartbeat has no observed application-level rate limiter. Use network ingress controls and TLS termination appropriate to your deployment.
8. **Ensure host prerequisites and least privilege (Verified requirement):** Agent needs root/Administrator (or equivalent privileges) to manage WireGuard; install `wireguard-tools`/WireGuard for Windows and Node >=20 (bundle mode) separately.
9. **Do not rely on Agent hardening (Not Implemented):** `ZP_HARDEN` and SSH-port settings are parsed but hardening modules are zero-byte. Manage host firewall, SSH access, and network policies outside the Agent.
10. **Plan maintenance windows with tunnel behavior in mind (Verified behavior):** Backend `/internal/gateway/peers` excludes `MAINTENANCE` servers; Gateway reconcile can remove their peer configuration. After maintenance, verify peer re-registration/reconciliation before expecting routing.
11. **Monitor both Agent and Hub signals (Verified design):** Agent heartbeats provide host/application telemetry; Hub monitor/peer-status provides authoritative handshake connectivity; `hubLastHandshakeAt` staleness can force heartbeat `tunnelUp=false`; lease/tunnel freshness defaults are 120 s for Agent heartbeat/fresh window and 180 s for Gateway handshake staleness.
12. **Back up and protect local tunnel identity (Verified):** `<dataDir>/tunnel.key` is private key material; corrupted identity is not auto-replaced (`IDENTITY_INVALID`). Protect config files/permissions and avoid exposing them in support bundles.

### 19.2 Capacity and traffic-control notes

- **Verified:** Agent sends a conservative `suggestedMaxRps`; Backend saves it as `estimatedMaxRps` on the snapshot and, for GUARD, updates `safeRequestsPerSecond` when positive. Gateway receives capacity data through its own `/internal/agent/heartbeat` ingestion path (`receiveAgentMetrics`) protected by `X-Gateway-Key`; the full Gateway capacity algorithm/policy mapping was not inspected (outside 13-file budget).
- **Verified:** Gateway proxy target resolution uses Backend `/internal/gateway/servers/resolve?host=...`; Gateway heartbeat handler separately calls `CapacityManager.receiveAgentMetrics` with clamped `cpuPercent`, `ramPercent`, `cpuCores`, `ramTotalMb`, `connections`, `agentRps`, `latencyMs`, and `tunnelUp` boolean. How `CapacityManager` uses these values was not inspected; do not assume specific throttling behavior from this document.
- **Verified:** `server.maxRequestsPerSecond`/`safeRequestsPerSecond` are included in Backend Gateway server payload (`toGatewayPayload`), but Gateway policy application internals were not fully inspected.

### 19.3 Operational monitoring recommendations

**General Diagnostic Guidance** grounded in verified fields:

- Watch GUARD servers for `lastAgentAt` freshness (`isFresh`), `tunnelUp`, `lastHandshakeAgeSec`, `hubLastHandshakeAt`, and `status` transitions.
- Watch registration failures and Gateway peer status failures; distinguish Backend service-level codes from route-level HTTP mapping (5xx `AgentServiceError` may appear as `500 INTERNAL_ERROR` in `agents.routes.ts`).
- Watch Gateway startup logs for WireGuard config errors/Hub initialization failures; with `WG_ENABLED=true` failure is fatal.
- Periodically validate host WireGuard interface/handshake state and service health on Guard hosts; remember Agent has no in-process retry for failed initial tunnel startup.
- Alert on repeated Agent restarts after 401/403 authentication failures, as old tokens cannot self-heal.

---

## 20. Frequently Asked Questions

**Q1. Which setup mode uses the Zero Plus Agent tunnel?**  
**Verified:** `GUARD`. `ORIGIN` servers use direct Gateway-to-origin routing and reject Agent tunnel enable/rotate with `409 FEATURE_NOT_AVAILABLE_FOR_SETUP_MODE`. Setup mode is immutable after creation.

**Q2. Where do I get the Agent install command and token?**  
**Verified:** From the dashboard/Backend Agent routes (`POST /servers/:serverId/enable-tunnel` or `rotate-agent-token`), requiring JWT with `servers:enable-agent`. The token is returned only when issued/rotated (unless development `AGENT_STORE_RAW_TOKEN` stores raw tokens). Backend must have `AGENT_API_BASE_URL` configured.

**Q3. Does installing the Agent automatically make a server ONLINE?**  
**Verified:** No. The Agent must register its tunnel key, bring the local WireGuard interface up, and send a heartbeat with effective `tunnelUp=true` (or have a Hub peer-status report update it after a heartbeat exists). Registration itself does not set `tunnelUp=true`; Hub reports without any heartbeat keep status `PENDING`.

**Q4. Why does my GUARD server stay `PENDING`?**  
**Verified:** `computeGuardStatus` returns `PENDING` whenever `lastAgentAt` is null (no heartbeat processed yet). Hub peer-status reports can set tunnel fields but do not create `lastAgentAt`; verify Agent heartbeat connectivity/auth/config.

**Q5. Why is my GUARD server `OFFLINE` when the Agent process is running?**  
**Verified causes:** local tunnel not up (`tunnelUp=false` in heartbeat); Hub handshake stale (`hubLastHandshakeAt` older than `HUB_HANDSHAKE_STALE_SEC` forces heartbeat tunnelUp false); sweeper detected stale heartbeat/Hub handshake; or Agent disabled/rotated. `originOk=false` alone downgrades to `DEGRADED`, not `OFFLINE`, when tunnel is otherwise online.

**Q6. What does `tunnelUp` mean—Agent opinion or Hub truth?**  
**Verified:** Both influence it. Heartbeat writes Agent-reported `tunnelUp` unless Backend has a non-null `hubLastHandshakeAt` that is stale, in which case it forces `false`. Hub monitor reports update `tunnelUp` from `wg show` handshake state (`connected` only if handshake within stale threshold). Sweeper/disable/remove clear it to false.

**Q7. Why does tunnel registration fail in a default Backend deployment?**  
**Verified gap:** `registerTunnelPeer` requires `setGatewayTunnelClient` injection; no default call site exists in inspected Backend source, so it throws intended `503 GATEWAY_TUNNEL_CLIENT_NOT_CONFIGURED` (surfaced as 500 by `agents.routes.ts` generic handler). Additionally, inspected `GatewayClient` exposes `addPeer` rather than contract method `addOrUpdatePeer` and its singleton was not injected. External wiring is required.

**Q8. Can I configure a custom tunnel registration path?**  
**Verified limitation:** Backend/installer pass `ZP_TUNNEL_REGISTER_PATH`, but Agent hardcodes `/internal/agent/tunnel/register` in `provision.ts`; custom paths are ignored by the Agent. Heartbeat path (`ZP_HEARTBEAT_PATH`) is honored.

**Q9. Why does `ZP_HARDEN=true` not change firewall/SSH settings?**  
**Not Implemented:** `agent/src/hardening/firewall.ts` and `ports.ts` are zero-byte files. Flags are parsed but no hardening behavior exists in inspected source.

**Q10. Which platforms are supported?**  
**Verified:** Linux (`install.sh` + systemd unit) and Windows (`install.ps1` + Scheduled Task default or Windows Service with native binary). Windows WireGuard control source exists but is marked cautious/needs testing and was not runtime-tested here (**Partially Verified**). macOS has source branches but no installer/packaging in inspected files (**Partially Verified / Not packaged**).

**Q11. Do installers install WireGuard or Node.js?**  
**Verified:** No. Installers require host `wg`/`wg-quick`/`wireguard.exe` for tunnel operation; bundle mode requires Node.js >=20 on host. Binary mode avoids Node but requires matching binary releases.

**Q12. Does ORIGIN heartbeat change ORIGIN server status or capacity?**  
**Verified:** No—ORIGIN heartbeat is accepted and updates Agent telemetry snapshot/history (including `estimatedMaxRps` from `suggestedMaxRps`) but does not write `status` or `safeRequestsPerSecond`. ORIGIN status remains governed by `computeOriginStatus`/probe/health paths.

**Q13. What happens to the tunnel when I put a GUARD server in maintenance?**  
**Verified:** Backend desired-peer endpoint excludes `status=MAINTENANCE`; Gateway reconciliation can remove the peer from the Hub. Maintenance also blocks automatic status writes. After leaving maintenance, verify the server still meets peer-list filters and re-registers/reconciles as needed.

**Q14. What happens if the Agent tunnel fails at startup?**  
**Verified:** Initial `ensureUp()` failure is logged; Agent continues to heartbeat with actual tunnel state (`tunnelUp=false`). No background ensureUp retry loop exists in `index.ts`, so fix the underlying issue and restart Agent. Agent's local stats/status and startup logs should be used for diagnosis.

**Q15. How do I rotate credentials or recover a broken enrollment?**  
**Verified:** Use Backend `rotate-agent-token` (or enable-tunnel with rotation) for new token + install command; rotation clears Agent/tunnel binding and peer. Update/reinstall Agent configuration and restart. For broken local tunnel identity, valid key is reused; missing key can regenerate/recover from config; corrupted key returns `IDENTITY_INVALID` and refuses auto-replacement.

**Q16. Does disabling the Agent delete the server?**  
**Verified:** No. It removes peer (non-strict), clears tunnel association and by default revokes token, recomputes GUARD status unless maintenance, and leaves server record, `lastAgentAt`, and some cached tunnel metric fields (`tunnelInterface`, rx/tx) intact.

**Q17. Why did a visitor request get 503 for GUARD?**  
**Verified:** Gateway resolution rejects GUARD unless `tunnelPeerIp` exists, `tunnelUp=true`, and server status is not `OFFLINE`/`MAINTENANCE`. Backend resolution failure also returns 503. Check Backend server state and Gateway cache (GUARD TTL 10 s).

**Q18. Does Gateway keep WireGuard running across restarts?**  
**Verified:** Yes—Hub interface and persistent key are intentionally preserved; there is no Hub stop on Gateway shutdown. When `WG_ENABLED=true`, Gateway initializes Hub and immediately starts reconcile/monitor on restart; Hub init failure aborts startup. `WG_ENABLED` defaults to false.

**Q19. Is there an uninstaller?**  
**Unverified / not found in inspected scope:** No dedicated uninstall script was found in inspected Agent installer files. Use Backend disable/delete flows plus OS service/task management; exact uninstall behavior outside inspected files is unverified.

**Q20. Are live release URLs and binaries verified by this guide?**  
**Unverified:** Release URLs in source/metadata were not fetched, and binaries/installers were not executed. Persisted metadata indicates bundle build artifacts and checksums exist in the repository, but publication, architecture availability, and runtime behavior must be validated in the target deployment.

---

## 21. Limitations and Unverified Behavior

| ID | Limitation / unverified item | Evidence and impact | Confidence |
|---|---|---|---|
| L1 | No default `GatewayTunnelClient` injection in inspected Backend source | `setGatewayTunnelClient` exported but no call site; `registerTunnelPeer` fails without external wiring. Removal without client clears DB state only (except strict mode). | **Verified gap** |
| L2 | Contract/client mismatch for Gateway tunnel client | Service expects `addOrUpdatePeer`; `GatewayClient` exposes `addPeer`, `removePeer`, `getHubInfo`, and its singleton was not injected. | **Verified** |
| L3 | Agent ignores `ZP_TUNNEL_REGISTER_PATH` | `provision.ts` hardcodes `/internal/agent/tunnel/register`; Backend/installers pass env value that Agent does not consume. | **Verified** |
| L4 | Backend route error mapping loses 5xx `AgentServiceError` statuses | `agents.routes.ts` generic handler preserves service `statusCode` only for 400–499; intended 502/503 codes become HTTP 500 `INTERNAL_ERROR` on `/servers` and `/internal/agent` routes. `agents.gateway.ts` preserves them. Source behavior; not runtime-tested. | **Verified source behavior** |
| L5 | `AGENT_API_BASE_URL` missing behavior inconsistent | Service throws intended 503 `AGENT_API_BASE_URL_NOT_CONFIGURED` (no localhost fallback) and `app.ts` has startup warning suggesting fallback; token DB update occurs before command build failure. | **Verified source discrepancy** |
| L6 | Installer/repository URL & tag mismatch | Backend defaults target `zero-plus-hq/zero-plus-agent/v0.1.0`; installers default `Zero-Plus/agent/latest`; script header examples use `Zero-Plus/agent/main`. Live reachability unverified. | **Verified constants / Unverified availability** |
| L7 | Version metadata not aligned | `src/version.ts` `0.6.0`, `package.json` `1.0.0`, release manifest `version 0.6.0`/`packageVersion 1.0.0`, Backend installer URL `v0.1.0`. | **Verified** |
| L8 | Agent hardening not implemented | `src/hardening/firewall.ts`, `src/hardening/ports.ts` are 0 bytes; config flags only parsed. | **Not Implemented** |
| L9 | `agent/README.md` empty | 0-byte file; no in-repo Agent usage docs in that path. | **Verified** |
| L10 | No automatic retry of failed initial tunnel startup | `index.ts` runs `ensureUp()` once before heartbeat loop; errors logged and process continues degraded; no periodic ensureUp loop observed. | **Verified** |
| L11 | Corrupted local tunnel key not auto-replaced | Provisioning returns `IDENTITY_INVALID` and refuses replacement; manual operator intervention required. | **Verified** |
| L12 | Heartbeat `X-Server-Id` header not forwarded to service | Route calls `processHeartbeat(fastify, token, body)` without header argument; body `serverId` still validated. | **Verified nuance** |
| L13 | ORIGIN heartbeat still writes `estimatedMaxRps` telemetry | Comments say ORIGIN writes no capacity fields, but code writes `estimatedMaxRps` from `suggestedMaxRps` unconditionally; `status` and `safeRequestsPerSecond` remain GUARD-only. | **Verified actual code behavior** |
| L14 | Maintenance removes peer from desired list | `/internal/gateway/peers` excludes `MAINTENANCE`; Gateway reconcile can remove peer during maintenance. After maintenance, server may need re-enrollment/reconciliation. | **Verified** |
| L15 | Windows tunnel runtime not tested | Source contains Windows `wireguard.exe` commands with cautious comment; identity/installer supports Windows, but runtime behavior unverified. | **Partially Verified** |
| L16 | macOS not packaged | Source platform branches exist; no macOS installer/packaging in inspected Agent folder. | **Partially Verified / Not packaged** |
| L17 | Installer `ZP_DATA_DIR`/systemd state directory mismatch potential | Installers do not set `ZP_DATA_DIR`; systemd unit declares `StateDirectory=zeroplus`; Agent default data dir is `~/.zeroplus` (non-Windows). Actual running directory under systemd not runtime-verified. | **Conditional / Unverified runtime path** |
| L18 | Gateway `/internal/agent/heartbeat` capacity effects not fully verified | Handler calls `getCapacityManager().receiveAgentMetrics` with clamped fields; capacity manager implementation was not among inspected Gateway files (13-file budget exhausted). | **Partially Verified** |
| L19 | Other Gateway and Backend modules not inspected | Only 13 Gateway files and 13 Backend/Prisma files inspected; policy engine, auth/RBAC internals, notifications implementation, dashboard UI, DNS/probe flows, DB migrations/deployment configs not audited. | **Unverified outside scope** |
| L20 | No dedicated uninstaller verified | No uninstall script found in inspected Agent files; cleanup/decommission outside Backend disable/delete not verified. | **Unverified / not found** |
| L21 | No binary/script/service execution performed | All runtime timing, OS integration, URL reachability, and Windows/Linux tunnel behavior are static-inspection conclusions only. | **Verified limitation of audit** |
| L22 | Route `AGENT_TOKEN_ALREADY_ISSUED` and raw-token behavior | In production without `AGENT_STORE_RAW_TOKEN`, re-calling enable without rotation cannot return token; rotate required. | **Verified** |
| L23 | Disable does not clear all tunnel metrics fields | `lastAgentAt`, `tunnelInterface`, `tunnelRxBytes`, `tunnelTxBytes` remain after disable (tunnelUp/key/IP/handshake age cleared). Dashboards/clients must not treat lingering metrics as active tunnel. | **Verified** |
| L24 | Gateway monitor/reconcile standalone defaults disabled | Helper options default `WG_RECONCILE_ENABLED`/`WG_MONITOR_ENABLED` false; Gateway `server.ts` enables both when WG enabled. Alternative launcher behavior may differ. | **Verified** |
| L25 | `agents.service.ts` Hub report/monitor lack `serverId` | Gateway monitor report has no `serverId`; Backend relies on `tunnelPublicKey` match. Key rotation windows can produce 404 PEER_NOT_FOUND for old key reports. | **Verified code shape; runtime timing unverified** |

---

## 22. Source Traceability

### 22.1 Backend files inspected (13)

| File | Inspected purpose / evidence | Confidence basis |
|---|---|---|
| `backend/src/modules/agents/agents.routes.ts` | Dashboard `/servers` Agent routes (permissions, validation, error map lines 62–170), internal `/internal/agent` routes (`/tunnel/register` lines 446–499 with rate limiter lines 398–440; `/heartbeat` lines 502–541), route error mapping caveat | **Verified** |
| `backend/src/modules/agents/agents.schema.ts` | Agent OS schema, enable-tunnel body, heartbeat body schema (lines 249–329), heartbeat list query, disable/rotate body, WireGuard key regex and tunnel/hub schemas (lines 414–464), response types | **Verified** |
| `backend/src/modules/agents/agents.service.ts` | Env/config constants, install command builder (550–608), token generation/hash (289–295), `enableTunnel` (624–702), heartbeat/token resolution (712–1022), status/history (1028–1152), rotate/disable (1161–1241), tunnel peer registration/removal/hub status (1247–1617), sweeper (1635–1753) | **Verified** |
| `backend/src/modules/agents/agents.gateway.ts` | `/internal/gateway/peers` and `/peer-status` routes, Gateway auth preHandler, no-store header, error handling (lines 55–128) | **Verified** |
| `backend/src/app.ts` | Plugin registration under `/servers`, `/internal/agent`, `/internal/gateway`; sweeper startup flag (`AGENT_SWEEPER_ENABLED`); Gateway secret/startup warnings; no `setGatewayTunnelClient` call found | **Verified** |
| `backend/src/server.ts` | Backend bootstrap/shutdown wiring; no tunnel client injection found | **Verified** |
| `backend/src/lib/gateway.client.ts` | `GatewayClient` config, headers, retries/timeouts, error codes, `addPeer`/`removePeer`/`getHubInfo` endpoints, contract mismatch evidence | **Verified** |
| `backend/src/plugins/gateway-auth.plugin.ts` | Gateway `X-Gateway-Key` authentication against `GATEWAY_SECRET`, min length 32, timing-safe compare | **Verified** |
| `backend/src/modules/servers/servers.gateway.ts` | Gateway-facing server endpoints (`/servers`, `/resolve?host=`, health report) and response contracts used by Gateway proxy | **Verified** |
| `backend/src/modules/servers/servers.routes.ts` | Dashboard server routes, setup mode creation/immutability handling, health/maintenance/delete route wiring (inspected lines 1–260 and targeted ranges) | **Verified** |
| `backend/src/modules/servers/servers.service.ts` | `computeOriginStatus`/`computeGuardStatus` (375–413), `toGatewayPayload` (420–449), delete cleanup (1163–1242), maintenance (1248–1280), health report/status behavior (relevant ranges around 1571+) | **Verified** |
| `backend/src/modules/servers/servers.schema.ts` | Setup mode feature matrix (`ORIGIN` vs `GUARD` capabilities), setup mode validation, server schema rules (lines 1–260) | **Verified** |
| `backend/prisma/schema.prisma` | `ServerSetupMode` (lines 28–31), `ServerStatus` (lines 33–39), `AgentOs` (lines 183–188), `Server` model (from line 492), `AgentHeartbeat` model fields | **Verified** |

### 22.2 Gateway files inspected (13 total: 3 starting + 10 additional)

| File | Inspected purpose / evidence |
|---|---|
| `gateway/src/wireguard/peers.routes.ts` (starting file) | Internal-source check (lines 49–111), internal key auth (118–350), `POST/DELETE/GET` peer/Hub routes (352–490), error codes (`MISSING_GATEWAY_KEY`, `INVALID_GATEWAY_KEY`, `FORBIDDEN_SOURCE`, `HUB_NOT_INITIALIZED`) |
| `gateway/src/app.ts` (starting file; targeted ranges) | Internal `/internal` plugin `X-Gateway-Key` hook (2931–2945), `/internal/agent/heartbeat` handler (3026–3061), registration of `wireGuardPeersRoutes` (3094–3095), proxy/route integration references |
| `gateway/src/services/backend.client.ts` (starting file; targeted) | Backend client configuration/auth contracts supporting Gateway resolution/health interactions |
| `gateway/src/wireguard/hub.ts` | Hub config resolution/defaults (89–165), persistent key handling, interface setup/verification, Hub info |
| `gateway/src/wireguard/peers.ts` | Peer validation, `/32` AllowedIPs enforcement, duplicate IP checks, `wg set peer` add/remove, `wg show dump` status parsing, connection classification, timeouts/errors |
| `gateway/src/wireguard/monitor.ts` | Stale threshold default 180 (124), report shape and `/internal/gateway/peer-status` POST (174–250), status/timing (255–335), scheduler defaults/env (379–435) |
| `gateway/src/wireguard/reconcile.ts` | Backend URL/secret resolution (124–155), desired peer validation, single dump cycle, add/repair/removal safety ordering (455–625), scheduler defaults/env (671–730) |
| `gateway/src/proxy/forwardToOrigin.ts` | Redis target cache/TTLs (61–150), ORIGIN/GUARD gates and 503/502 routing (138–200), forwarding/error mapping (209–450+) |
| `gateway/src/proxy/proxy.ts` | Proxy integration/wiring used by Gateway request pipeline |
| `gateway/src/index.ts` | Gateway entry wiring |
| `gateway/src/config.ts` | Validated env config: gateway internal secret (86, 201–208), WireGuard config block (271–282), min secret validation (323), WG enabled requirements (353–359), exported config (390–418) |
| `gateway/src/server.ts` | WireGuard startup phases (Hub init, reconcile/monitor start, WG disabled skip) (198–263), shutdown stopping monitor/reconcile and preserving Hub (107–135) |
| `gateway/src/types/index.ts` | Gateway shared types referenced by inspected modules |

**Inspection budget note:** Starting files were `wireguard/peers.routes.ts`, `app.ts`, and `services/backend.client.ts`. Exactly 10 additional Gateway files were opened, bringing total to 13. No further Gateway files were inspected.

### 22.3 Agent folder files inspected (36 distinct)

#### Installation, packaging, build, release metadata, and configuration (16)

1. `agent/webinstall/install.sh` (full, 597 lines)
2. `agent/webinstall/install.ps1` (full, 490 lines)
3. `agent/packaging/linux/zpagent.service` (full)
4. `agent/configs/agent.example.env` (full)
5. `agent/configs/agent.env` (**existence/redacted check only; values not reproduced**)
6. `agent/package.json` (full)
7. `agent/package-lock.json` (header excerpt only)
8. `agent/scripts/build.mjs`
9. `agent/scripts/gen-checksums.mjs`
10. `agent/dist/release/build-manifest.json`
11. `agent/dist/release/checksums.txt`
12. `agent/dist/release/package.json`
13. `agent/dist/release/zpagent.mjs` (**header excerpt only; not executed**)
14. `agent/README.md` (0 bytes)
15. `agent/tsconfig.json`
16. `agent/.gitignore`

#### Runtime and source files (20)

17. `agent/src/index.ts`
18. `agent/src/config.ts`
19. `agent/src/identity.ts`
20. `agent/src/version.ts`
21. `agent/src/logger.ts`
22. `agent/src/heartbeat/client.ts`
23. `agent/src/heartbeat/loop.ts`
24. `agent/src/heartbeat/gather.ts`
25. `agent/src/heartbeat/payload.ts`
26. `agent/src/tunnel/types.ts`
27. `agent/src/tunnel/provision.ts`
28. `agent/src/tunnel/manager.ts`
29. `agent/src/tunnel/wireguard.ts`
30. `agent/src/tunnel/stats.ts`
31. `agent/src/health/origin.ts`
32. `agent/src/capacity/estimator.ts`
33. `agent/src/traffic/sampler.ts`
34. `agent/src/metrics/collector.ts`
35. `agent/src/hardening/firewall.ts` (0 bytes)
36. `agent/src/hardening/ports.ts` (0 bytes)

### 22.4 Download/install artifacts specifically inspected

- Linux installer: `agent/webinstall/install.sh`
- Windows installer: `agent/webinstall/install.ps1`
- Linux service unit: `agent/packaging/linux/zpagent.service`
- Example config: `agent/configs/agent.example.env`
- Release manifest: `agent/dist/release/build-manifest.json`
- Release checksums: `agent/dist/release/checksums.txt`
- Release package metadata: `agent/dist/release/package.json`
- Bundled artifact header: `agent/dist/release/zpagent.mjs` (excerpt only)
- Build/checksum scripts: `agent/scripts/build.mjs`, `agent/scripts/gen-checksums.mjs`
- Package metadata: `agent/package.json`, `agent/package-lock.json` (excerpt only)

No real token, server ID, or tunnel private key value is included in this traceability list or anywhere in this document.

---

## 23. Audit Completion Status

### Completion summary

- **Static documentation status:** Complete for the requested 23-section document based on the inspected files and confidence labels in this guide.
- **Runtime validation status:** Not performed by design — no binaries/installers/scripts executed, no database/service/WireGuard modifications made.
- **Final verification:** Required headings, counts, secret-redaction check, and working-tree scope are verified after document authoring (see checklist below).

### Required confirmation matrix

| Requirement | Status found in inspected scope | Confidence |
|---|---|---|
| Exact output path | `backend/src/modules/reports/knowledge/agent-and-tunnel.md` | **Verified** |
| Actual Backend Agent module location | `backend/src/modules/agents/` (4 files), not inside `servers`; dashboard routes mounted under `/servers`, internal Agent routes under `/internal/agent`, Gateway-facing routes under `/internal/gateway` | **Verified** |
| Number of Backend files inspected | 13 (4 `modules/agents` files + `app.ts`, `server.ts`, `lib/gateway.client.ts`, `plugins/gateway-auth.plugin.ts`, 4 `modules/servers` files, `prisma/schema.prisma`) | **Verified** |
| Number of Agent-folder files inspected | 36 distinct files (16 install/package/build/config/metadata/path-check files + 20 runtime/source files, including zero-byte hardening/README files and redacted `configs/agent.env` existence check) | **Verified** |
| Download/install artifacts inspected | `install.sh`, `install.ps1`, `packaging/linux/zpagent.service`, `configs/agent.example.env`, `dist/release/build-manifest.json`, `dist/release/checksums.txt`, `dist/release/package.json`, `dist/release/zpagent.mjs` (header excerpt), `scripts/build.mjs`, `scripts/gen-checksums.mjs`, plus package metadata (`package.json`, `package-lock.json` excerpt) | **Verified** |
| Verified platforms | Linux (installer/systemd/service) and Windows (PowerShell installer/Scheduled Task/Windows Service) implemented; Windows WireGuard runtime code exists but not runtime-tested; macOS source branches exist but no packaging found | **Verified Linux / Partially Verified Windows / Partially Verified or Not Packaged macOS** |
| Gateway files inspected | 13 total: 3 starting files (`wireguard/peers.routes.ts`, `app.ts`, `services/backend.client.ts`) + 10 additional files; budget exactly met | **Verified** |
| Enrollment/heartbeat behavior verified | Token issuance/hash/rotation/disable, install command generation, registration body/auth/rate limit/IP allocation/Gateway sync gap, heartbeat schema/payload/processing/status computation/Hub handshake stale override/retention/sweeper/notifications | **Verified** |
| Tunnel lifecycle/status behavior verified | Agent key/config/provision/up/down/stats, local tunnel states, Backend tunnel fields, Gateway Hub init/persistence, peer `/32` operations, internal peer API, reconcile add/repair/removal safety, monitor handshake classification/reporting, proxy ORIGIN/GUARD routing gates | **Verified** |
| Limitations/unverified areas | GatewayTunnelClient no default injection & method mismatch; `ZP_TUNNEL_REGISTER_PATH` ignored; route 5xx error mapping; installer URL/tag conflicts; version metadata conflicts; hardening not implemented; no startup tunnel retry; corrupted key no auto-replace; Windows runtime untested; macOS not packaged; maintenance peer removal; Gateway capacity manager/uninspected modules; live URLs/binaries/runtime unverified; no uninstaller found | **Documented in Section 21** |
| Binaries executed? | No binaries, scripts, installers, migrations, or WireGuard commands were executed during this task | **Confirmed** |
| Code/config/install files modified? | No source, config, script, schema, migration, Docker, artifact, or install files modified | **Confirmed** |
| Other knowledge docs untouched? | `pages.md`, `product.md`, `concepts.md`, and `policies.md` in `backend/src/modules/reports/knowledge/` were not opened, read, modified, overwritten, or depended upon during this task | **Confirmed** |
| Only requested Markdown changed? | Only `backend/src/modules/reports/knowledge/agent-and-tunnel.md` was created/modified by this task; any pre-existing unrelated repository changes were left untouched | **Confirmed** |

### Remaining validation outside this audit scope

1. Runtime execution of Linux/Windows installers and Agent tunnel bring-up on real hosts.
2. Live end-to-end Backend↔Gateway peer registration after explicit `GatewayTunnelClient` wiring and secret alignment.
3. Actual availability/checksums of release artifacts at the intended public/internal URLs.
4. Live Gateway capacity manager behavior after `/internal/agent/heartbeat` ingestion.
5. Dashboard UI rendering of Agent status/heartbeat screens and operator permission enforcement outside inspected route preHandlers.
6. Real Linux systemd data-directory behavior (`ZP_DATA_DIR` unset + `StateDirectory=zeroplus`) and Windows Scheduled Task/Windows Service lifecycle.
7. Any Gateway/Backend modules outside the 13 + 13 inspected file sets and any knowledge docs explicitly excluded from this task.



