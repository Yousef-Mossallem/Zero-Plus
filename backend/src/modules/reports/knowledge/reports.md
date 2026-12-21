# Zero Plus — Reports and Security Assistant Knowledge

> **Purpose of this file.** This document is the knowledge-base reference for
> Zero Plus **Reports** (AI-written security reports) and the **Security
> Assistant** chat that shares the Reports module. It tells the AI assistant
> (Gemini) exactly which report types exist, how each one is generated, what
> data it actually contains, how to read it, and what it must never claim.
>
> **This file describes the product, not any organization's runtime data.** It
> contains no customer names and no report contents. Any statement about a
> specific report must come from that organization's own report record.
>
> **Accuracy rule.** Every capability below is labelled **Verified**,
> **Partially Implemented**, **Unavailable**, **Unverified**, or **Planned**.
> No "Planned" item was found in the inspected source for this module.
>
> **Evidence basis.** Full inspection of `backend/src/modules/reports/`
> (`reports.routes.ts`, `reports.schema.ts`, `reports.service.ts`,
> `gemini.client.ts`, excluding `knowledge/`), the `Report` / `ReportType` /
> `ReportStatus` / `AssistantConversation` / `AssistantMessage` / `Policy`
> definitions in `backend/prisma/schema.prisma`, and the Reports frontend
> (`ReportsPage.tsx`, `pages/reports/*`, `services/reportsService.ts` and
> related service calls, `locales/{ar,en,de,zh}/reports.json`). The Zero Plus
> AI Service was **not** inspected and is **not** Gemini.

---

## Critical Clarifications (read before answering any report question)

1. **Three report types are implemented and selectable: `PERIODIC`, `INCIDENT`,
   `ON_DEMAND`.** A fourth value, `MARKETING_ANALYTICS`, exists in the Prisma
   `ReportType` enum but is excluded from the API schema (`REPORT_TYPES`) and
   from the frontend. It is **Unavailable** and must never be offered.
2. **All three implemented types run the same generation flow, the same data
   collection, and the same Gemini prompt.** The type changes the label, the
   default title, and (for `INCIDENT`) the optional `securityEventId` link. It
   does **not** change the prompt, the model, or the report structure. Do not
   tell customers that a "Periodic report" contains different analysis from an
   "Incident report".
3. **Reports are written by Gemini, but Gemini is not the Zero Plus AI Service.**
   Gemini produces natural-language report text and chat replies only. It does
   not make security decisions, does not train models, and cannot execute
   product actions.
4. **`eventCount` and `blockedCount` are sampled counts, not totals.** They
   come from the capped data sample sent to Gemini (Section 6). Never present
   them as the organization's total events or total blocks for the period.
5. **Reports never include behavior analytics or the behavior score.** The
   Reports module has no reference to behavior data; `Report.includesBehaviorData`
   exists in the schema and is never written (always `false`). **Verified.**
6. **Report text is generated in English.** The Gemini system instructions
   hardcode English ("Write a clear, professional report in English"; chat:
   "Answer concisely and clearly in English"). The `Report.language` column
   exists but is never set by the implementation. Default report titles are
   Arabic. **Verified** — and this conflicts with the assistant language-matching
   rule in `rules.md`; the conflict is recorded, not silently resolved.
7. **The assistant chat is stateless.** `AssistantConversation` and
   `AssistantMessage` models and `Policy.assistantEnabled` /
   `assistantDailyMessageLimit` fields exist in the schema, but **no inspected
   code reads or writes them**. Conversation history is sent by the browser on
   each request; nothing is stored server-side. **Verified.**
8. **The assistant cannot perform product actions.** It receives text plus an
   optional 7-day statistics context and returns text. It cannot create reports,
   change policies, block IPs, or start training.

---

## 1. Reports Overview

**What Reports are.** A Report is a stored, asynchronously generated,
natural-language security summary for an organization (optionally for one
server, optionally linked to one security event). The Backend:

1. accepts a request (`POST /reports`) and stores a `Report` row with status
   `PENDING`;
2. immediately returns `201` while generation continues in the background;
3. collects a filtered, capped sample of the organization's security data for
   the requested period;
4. sends that sample to **Google Gemini** with a fixed system prompt;
5. stores the returned text as `content`, extracts an optional `SUMMARY:` line
   into `summary`, and records token counts, model name, and generation
   statistics;
6. marks the report `READY` (or `FAILED` with an error message) and notifies the
   organization.

**Verified** across `reports.routes.ts`, `reports.service.ts`, and
`gemini.client.ts`.

**What Reports are not.** Do not confuse Reports with:

| Concept | Difference |
|---|---|
| Live dashboard statistics | The dashboard aggregates current data on demand. A report is a frozen snapshot generated at one point in time for a fixed period; it does not update. |
| Security events | Events are individual request records (`SecurityEvent`). A report is a narrative summary built from a *sample* of events (and other data). |
| Notifications | Generation completion creates a `SYSTEM` notification ("التقرير جاهز") in the notification center. The notification is not the report. |
| Gemini chat responses | Chat replies are transient text; they are not stored and are not reports. |
| AI security model outputs | The Zero Plus AI Service (anomaly score, recommendations) runs in the Gateway request path. It is a different system from Gemini and its outputs are not reports. |
| Behavior Analytics | The Behavior page shows aggregated interaction counters. Reports do not read them. |

**Intended use.** Reports help an organization's team read a written summary of
a period's security activity (threats, blocked/challenged events, reputation and
bans, challenges, simulations) with prioritized recommendations. **Verified**
from the prompt structure and collected data.

---

## 2. Implemented Report Types

**Verified** from `REPORT_TYPES` in `reports.schema.ts`, `TYPE_META` in
`frontend/src/pages/reports/shared.tsx`, and the `ReportType` enum in
`prisma/schema.prisma`.

### 2.1 Type matrix

| Enum identifier | Customer-facing name (EN / AR) | Implemented | Selectable in UI | Accepted by `POST /reports` |
|---|---|---|---|---|
| `PERIODIC` | Periodic / تقرير دوري | **Verified** | Yes | Yes |
| `INCIDENT` | Incident / تقرير حادثة | **Verified** | Yes | Yes |
| `ON_DEMAND` | On demand / تقرير حسب الطلب | **Verified** | Yes | Yes |
| `MARKETING_ANALYTICS` | — (no label) | **Unavailable** | No | No — rejected by schema (`type` must be one of the three) |

`MARKETING_ANALYTICS` exists only as a database enum value. No API, service
branch, prompt, UI label, or frontend type uses it. **Verified absence in
inspected source.** If a customer asks about a "marketing analytics report",
answer that it is not available in the product.

### 2.2 `PERIODIC`

- **Identifier:** `PERIODIC`.
- **Customer-facing name:** "Periodic" (EN) / "تقرير دوري" (AR).
- **Purpose as implemented:** a report over a chosen period, intended for
  recurring review. There is **no scheduler and no automatic recurring
  generation** — a customer (or an API client) must call `POST /reports` each
  time. **Verified absence of any scheduler/cron in the Reports module.**
- **Who can generate:** any authenticated organization member can call
  `POST /reports` (route uses `authenticate` only — see Section 9). The UI
  "New report" button is not permission-gated.
- **Who can view:** any authenticated member of the organization.
- **Required parameters:** `type`, `periodStart`, `periodEnd` (ISO 8601 UTC).
  Optional: `serverId`, `title`, `securityEventId`.
- **Default title:** `تقرير دوري — {domain} ({start} → {end})` when a server is
  selected, otherwise `تقرير دوري ({start} → {end})`.
- **Data sources:** Section 3.3 (identical for all types).
- **Generated fields:** `content` (Markdown-style text), `summary` (from the
  `SUMMARY:` line), `tokensUsed`, `modelUsed`, `eventCount`, `blockedCount`,
  `metadata` (`stats`, `promptTokens`, `candidatesTokens`, `finishReason`).
- **Gemini involved:** Yes — same prompt as every type.
- **Limitations:** no scheduling; period ≤ 31 days; lookback ≤ 365 days; sampled
  data; English output.

### 2.3 `INCIDENT`

- **Identifier:** `INCIDENT`.
- **Customer-facing name:** "Incident" (EN) / "تقرير حادثة" (AR).
- **Purpose as implemented:** a report intended for a specific incident. It
  accepts an optional `securityEventId` (UUID) that must belong to the caller's
  organization (otherwise **404** `SECURITY_EVENT_NOT_FOUND`).
- **Important verified limitation:** the linked `securityEventId` is **stored on
  the report row but is not used by data collection or the prompt.** The
  incident event is not fetched specially, not highlighted in the prompt, and
  not passed to Gemini. An `INCIDENT` report therefore uses exactly the same
  period sample as any other type. **Verified.**
- **Who can generate / view:** same as `PERIODIC`.
- **Required parameters:** `type`, `periodStart`, `periodEnd`; optional
  `serverId`, `title`, `securityEventId`.
- **Default title:** `تقرير حادثة — {domain} ({start} → {end})` or
  `تقرير حادثة ({start} → {end})`.
- **Data sources / generated fields / Gemini:** identical to `PERIODIC`.
- **Limitations:** as above, plus the incident link is metadata only.

### 2.4 `ON_DEMAND`

- **Identifier:** `ON_DEMAND`.
- **Customer-facing name:** "On demand" (EN) / "تقرير حسب الطلب" (AR).
- **Purpose as implemented:** an ad-hoc report over an arbitrary allowed period.
- **Who can generate / view:** same as `PERIODIC`.
- **Required parameters:** `type`, `periodStart`, `periodEnd`; optional
  `serverId`, `title`, `securityEventId`.
- **Default title:** `تقرير حسب الطلب — {domain} ({start} → {end})` or
  `تقرير حسب الطلب ({start} → {end})`.
- **Data sources / generated fields / Gemini:** identical to `PERIODIC`.
- **Limitations:** as above.

### 2.5 What is identical across all three types (Verified)

| Aspect | Behaviour |
|---|---|
| Prompt | `buildReportSystemInstruction()` and `buildReportUserPrompt()` take no type parameter |
| Gemini model / config | Same `GEMINI_MODEL`, temperature 0.35, topP 0.95, topK 40, maxOutputTokens 8192 |
| Data collection | Same function `collectReportData(organizationId, serverId, periodStart, periodEnd)` |
| Stored sections | Same seven suggested sections (Section 5) |
| Notification | Same `SYSTEM` notification on completion |
| Statuses | Same `PENDING → GENERATING → READY | FAILED` |

---

## 3. How Each Report Is Generated

### 3.1 Request, authorization, and validation

**Verified** from `reports.routes.ts` and `reports.schema.ts`.

1. **Route:** `POST /reports` (prefix `/reports`), `preHandler: authenticate`.
   No role or permission check beyond authentication. `organizationId` is taken
   from the JWT, never from the body.
2. **Body schema (`createReportSchema`, `.strict()` — unknown fields rejected):**

   | Field | Type | Rules |
   |---|---|---|
   | `type` | enum | `PERIODIC` \| `INCIDENT` \| `ON_DEMAND` |
   | `serverId` | UUID or null/absent | Optional; must belong to the organization (else **404** `SERVER_NOT_FOUND`) |
   | `periodStart` | ISO 8601 UTC datetime | Required; must end with `Z` |
   | `periodEnd` | ISO 8601 UTC datetime | Required; must be **after** `periodStart` |
   | `title` | string | Optional; trimmed; 3–200 characters |
   | `securityEventId` | UUID or null/absent | Optional; must belong to the organization (else **404** `SECURITY_EVENT_NOT_FOUND`) |

   Cross-field rules (`refinePeriod`):
   - `periodEnd > periodStart` (equal or earlier is rejected);
   - duration ≤ **31 days** (`MAX_REPORT_PERIOD_DAYS = 31`, enforced in
     milliseconds);
   - `periodStart` cannot be older than **365 days** before now
     (`MAX_LOOKBACK_DAYS = 365`).
3. **Validation failure:** HTTP **400** with `code: "VALIDATION_ERROR"`,
   message "بيانات التقرير غير صالحة", and an `errors` array of Zod issues.
4. **Ownership checks:** `serverId` is looked up with
   `where: { id, organizationId }`; `securityEventId` likewise. A miss returns
   **404** with the corresponding code.
5. **Creation:** a `Report` row is inserted with `status: "PENDING"`, the given
   type, period, optional `serverId` / `securityEventId`, and `title` =
   trimmed input title or the generated Arabic default.
6. **Immediate response:** HTTP **201** with `success: true`, message "تم إنشاء
   التقرير وهو قيد التوليد. ستصلك نتيجة عند الانتهاء.", and `data` containing
   `id`, `title`, `type`, `status`, `periodStart`, `periodEnd`, `serverId`,
   `createdAt`. The report `content` is not returned here.
7. **Background generation:** `generateAsync` is started without awaiting; its
   unhandled errors are logged. There is no job queue, no worker, and no retry
   scheduler — generation runs as an in-process promise.

### 3.2 Real-time status events

**Verified** from `emitReportStatus` in `reports.service.ts` and
`ReportsPage.tsx`.

- Socket.IO event name: **`report:status`** (action values: `created`,
  `status_changed`, `deleted`).
- Payload fields: `id`, `organizationId`, `title`, `type`, `status`, `serverId`,
  `errorMessage`, `action`, `updatedAt`.
- Events emitted: `created` (PENDING) on creation; `status_changed` when
  generation starts (GENERATING), when it succeeds (READY), when it fails
  (FAILED); `deleted` on delete.
- **Verified nuance:** the GENERATING event uses `title: input.title || reportId`.
  If the customer did not supply a title, the GENERATING socket event carries
  the report ID as its title, while the stored report has the Arabic default
  title. The READY event and the final `Report` row carry the stored title.
- The frontend listens for `report:status` and reloads/updates the list; the UI
  also has manual Refresh.

### 3.3 Data collection (`collectReportData`)

**Verified** from `reports.service.ts`. Limits are environment-configurable:
`REPORT_MAX_EVENTS` (default **3000**), `REPORT_MAX_REPUTATIONS` (**500**),
`REPORT_MAX_CHALLENGES` (**500**), `REPORT_MAX_SIMULATIONS` (**50**).

**a) Organization and servers**

- Organization name (fallback `"Organization"` if missing).
- Servers: all organization servers, or only the requested `serverId`. Fields
  sent to Gemini: `domain`, `status`, `mode`, `dnsVerified`,
  `originReachable`, `gatewayReachable`, `maxRequestsPerSecond`,
  `safeRequestsPerSecond`, `probeRecommendation`. **No `originIp`, no
  `originPort`, no `verificationToken`, no secrets.**
- `serverName` in events/challenges/simulations is the server **domain**; a
  missing server row is rendered as "سيرفر محذوف" (deleted server).

**b) Security events** — filtered by `createdAt` between `periodStart` and
`periodEnd` (inclusive) and by server scope. When no server is selected, the
query is restricted to the organization's server IDs; if the organization has no
servers, the event scope is an empty list.

| Decision | Inclusion rule | Fetch order and cap |
|---|---|---|
| `BLOCK` and `CHALLENGE` | All matching events | `createdAt` desc, up to `REPORT_MAX_EVENTS` |
| `RATE_LIMIT` | Every 5th row of the fetched set (`i % 5 === 0`) | `createdAt` desc, fetch up to `min(REPORT_MAX_EVENTS, 5000)`, then sample |
| `ALLOW` | **Only events with `surgeDetected: true`** | `createdAt` desc, up to `min(1000, REPORT_MAX_EVENTS)` |
| `MONITOR` (and any other value) | **Not collected** | — |

- Events are combined in the order **critical (BLOCK/CHALLENGE) → sampled
  RATE_LIMIT → surge ALLOW**, then truncated to `REPORT_MAX_EVENTS` total.
  **Consequence:** if the critical events alone reach the cap, rate-limit and
  surge samples are dropped entirely. **Verified.**
- Per-event fields sent to Gemini: `decision`, `riskScore`, `path`, `method`,
  `countryCode`, `ipType`, `decidedAtStage`, `surgeDetected`, `pathSensitive`,
  `isChallenged`, `challengeType`, `challengePassed`, `reasonSummary`,
  `serverName`, `ipAddress`, `createdAt`.
- **`ipAddress` is masked** before being sent: IPv4 keeps the first three octets
  and replaces the last with `x` (`1.2.3.x`); IPv6 is reduced to the first three
  groups plus `:*`. **Verified** (`maskIp`).
- `reasonDetails` (which may contain AI/behavior detail objects) is **not**
  selected and not sent.

**c) Reputation entries**

- **Organization-wide** (`organizationId` only — **not** filtered by
  `serverId`), where `score >= 5` **or** `banStatus != "NONE"`.
- Ordered by `score` desc, then `lastSeenAt` desc; capped at
  `REPORT_MAX_REPUTATIONS`.
- Fields: `ipAddress` (masked), `score`, `banStatus`, `bannedUntil`,
  `failedChecksCount`, `jsFailCount`, `advancedFailCount`, `isKnownBotnet`,
  `ipType`, `countryCode`, `totalRequests`.

**d) Failed challenges**

- `ChallengeLog` rows where `passed: false`, within the period, filtered by
  server when `serverId` is given. Ordered `createdAt` desc, capped at
  `REPORT_MAX_CHALLENGES`.
- Fields: `challengeType`, `passed`, `durationMs`, `failureReason`,
  `serverName`, `createdAt`.

**e) Simulations**

- `SimulationRun` rows started within the period, filtered by server when
  `serverId` is given. Ordered `startedAt` desc, capped at
  `REPORT_MAX_SIMULATIONS`.
- Fields: `pattern`, `status`, `targetRps`, `totalSent`, `totalAllowed`,
  `totalRateLimited`, `totalChallenged`, `totalBlocked`, `serverName`,
  `startedAt`, `stoppedAt`.

**f) Aggregate statistics object (`stats`)**

| Key | Value |
|---|---|
| `totalEventsSampled` | `events.length` after truncation |
| `blockedCount` | Count of `BLOCK` among the fetched critical events |
| `challengedCount` | Count of `CHALLENGE` among the fetched critical events |
| `rateLimitedSampled` | Number of sampled `RATE_LIMIT` events |
| `allowSurgeCount` | Number of surge `ALLOW` events fetched |
| `highRiskReputations` | `reputations.length` |
| `failedChallenges` | `challenges.length` |

**g) Data explicitly excluded from the AI payload:** behavior analytics,
behavior score, `reasonDetails`, origin IP/port, verification tokens, secrets,
user/password data, full (unmasked) IP addresses.

### 3.4 Gemini processing

**Verified** from `gemini.client.ts`.

**Client configuration:**

| Setting | Value |
|---|---|
| API key | `GEMINI_API_KEY` (missing → `CONFIG_MISSING`, HTTP 500) |
| Base URL | `GEMINI_API_BASE`, default `https://generativelanguage.googleapis.com/v1beta` |
| Model | `GEMINI_MODEL`, default `gemini-2.0-flash` |
| Timeout | `GEMINI_TIMEOUT_MS`, default 120,000 ms (minimum 5,000) |
| Retries | `MAX_RETRIES = 2` with `RETRY_BASE_MS = 1,500` (429 backoff ×2 each attempt; 502/503 backoff ×1; network errors retried; timeouts and 400/404 not retried) |
| Endpoint | `POST {base}/models/{model}:generateContent?key={apiKey}` |

**Report generation request:**

- **System instruction (verbatim key lines):**
  - "You are a cybersecurity analyst at Zero Plus, a platform that protects
    websites from bots and attacks."
  - "Write a clear, professional report in **English** using technical
    terminology where appropriate."
  - "Rely only on the provided data. Do not fabricate numbers or events."
  - "If data is missing or insufficient, state that clearly."
  - "Do not mention internal server IPs or any infrastructure secrets."
  - Suggested structure: 1) Executive Summary, 2) Period Statistics, 3) Key
    Threats and Patterns, 4) Servers and Status, 5) Reputation and Bans,
    6) Challenge and Simulation Results (if available), 7) Actionable
    Recommendations (prioritized).
  - "At the end of the report, write a line starting with: SUMMARY: followed by
    one or two sentences only."
- **User prompt:** an Arabic header (`الفترة: … → …`, `المنظمة: …`,
  `إحصائيات سريعة: {stats JSON}`), an optional note block
  (`ملاحظات إضافية من المستخدم:\n{title}`) filled from the request's `title`
  when supplied, then `--- بيانات الأمان (JSON) ---` followed by a JSON payload
  with `servers`, `events`, `reputations`, `challenges`, `simulations`.
  **The report type is not included anywhere in the prompt.**
- **Generation config:** `temperature 0.35`, `topP 0.95`, `topK 40`,
  `maxOutputTokens 8192`; safety thresholds set to `BLOCK_ONLY_HIGH` for
  harassment, hate speech, sexually explicit, and dangerous content.
- **Result parsing:** the first candidate's text parts are joined and trimmed;
  empty text → `EMPTY_RESPONSE` (HTTP 502). Token counts come from
  `usageMetadata` (`totalTokenCount`, `promptTokenCount`,
  `candidatesTokenCount`), `finishReason` from the candidate.
- **Summary extraction:** the first match of `/SUMMARY:\s*(.+)/i` in the report
  text is trimmed and truncated to **500 characters** and stored in `summary`.
  If no `SUMMARY:` line exists, `summary` stays `null`.
- **Prompt-version / knowledge-base-version:** no prompt version or knowledge
  base version is included in the prompt or stored on the report.

### 3.5 Storage and completion

**Verified** from `generateAsync`.

1. Update the row to `GENERATING`, clear `errorMessage`, emit `report:status`
   (`status_changed`).
2. Collect data (3.3) and call Gemini (3.4).
3. Update the row to `READY` with:
   - `content` = Gemini text;
   - `summary` = extracted summary or `null`;
   - `tokensUsed`, `modelUsed`;
   - `eventCount` = `stats.totalEventsSampled`;
   - `blockedCount` = `stats.blockedCount`;
   - `errorMessage` = `null`;
   - `metadata` = `{ stats, promptTokens, candidatesTokens, finishReason }`.
4. Create a `SYSTEM` notification: title "التقرير جاهز", message
   "التقرير «{title}» أصبح جاهزًا للعرض.", severity `1`, metadata
   `{ reportId, type }`.
5. Emit `report:status` (`status_changed`, READY).
6. On any error: update the row to `FAILED` with `errorMessage` truncated to
   1,000 characters (Gemini client error message when available, otherwise the
   generic message), emit `report:status` (`status_changed`, FAILED). No
   notification is created for failures. **Verified.**

### 3.6 Frontend retrieval and display

**Verified** from `ReportsPage.tsx`, `pages/reports/*`, and `pages.md` (Page 08).

- `GET /reports` returns the list **without `content` and `metadata`**
  (`select` excludes them). `GET /reports/:id` returns the full record including
  `content` and `metadata`.
- The list page shows status tabs with counts from the `summary` object, filters
  (status, type, server, date range on `createdAt`), a search box, cards, and a
  detail drawer.
- The drawer renders `content` as Markdown, shows `summary` ("Executive
  summary") when present, `eventCount`, `blockedCount`, `tokensUsed`, `modelUsed`,
  `createdAt`, `status`, and `errorMessage` when failed.
- `metadata` exists on the record but is **not rendered** by the drawer.
  **Verified** (also recorded in `pages.md`).
- Status behaviour: `PENDING`/`GENERATING` show a waiting state ("Waiting in the
  queue…" / "Generating your report…") that updates via the socket; `FAILED`
  shows "Generation failed" with the error message; `READY` shows the content.
- The UI validates: dates required, end after start, period ≤ 31 days, start not
  older than 365 days, title 3–200 characters, event ID must be a UUID.
  Date presets: Last 24h, Last 7 days, Last 30 days.
- Delete: visible only to `OWNER`/`ADMIN` (see Section 9).

### 3.7 The Security Assistant chat (`POST /reports/chat`)

**Verified** from `reports.routes.ts`, `reports.schema.ts`, `reports.service.ts`,
`gemini.client.ts`, and `ChatPanel.tsx`.

- **Route:** `POST /reports/chat`, `preHandler: authenticate` only (no role or
  permission check; no `assistantEnabled` check).
- **Body schema (`chatSchema`, `.strict()`):**

  | Field | Rules |
  |---|---|
  | `message` | Required, trimmed, 1–4,000 characters |
  | `messages` | Optional history array (default `[]`); each item `{ role: "user" \| "assistant" \| "system", content: 1–4,000 chars }`; at most **40** history messages; total history characters ≤ **48,000** |
  | `includeContext` | Boolean, default **`true`** |
  | `serverId` | Optional UUID or null; scopes the context to one server |

- **Context builder (`buildChatContext`)** — runs only when `includeContext` is
  true. It collects, in parallel:
  - organization `name` and `plan`;
  - server count (filtered by `serverId` when provided);
  - security events in the **last 7 days** (filtered by `serverId` when
    provided);
  - `BLOCK` events in the last 7 days (same filter);
  - count of reputation entries with `banStatus != "NONE"` — **organization-wide,
    not filtered by `serverId`**;
  - up to **25** servers (filtered by `serverId` when provided) with `domain`,
    `status`, `mode`, `safeRequestsPerSecond`, `probeRecommendation`.
  The payload is serialized as JSON with keys: `organization`, `plan`,
  `window: "last_7_days"`, `serversCount`, `eventsLast7d`, `blockedLast7d`,
  `bannedIps`, `servers[]` (`domain`, `status`, `mode`, `safeRps`, `probe`).
  **No IP addresses, no secrets, no event details, no behavior data, no report
  contents.**
- **Messages sent to Gemini:** the client-supplied `messages` array followed by
  the new `message` as `role: "user"`. `assistant` is mapped to Gemini's `model`
  role; `system`-role messages are moved into the system instruction. If the
  first content would be `model`, a dummy user message `"."` is prepended.
- **System instruction:** "You are a security assistant for the Zero Plus
  platform. Answer concisely and clearly in **English**."; "Use the provided
  context only when discussing company-specific data. Do not fabricate
  information."; "Never request, reveal, or expose secrets, keys, or internal
  Origin addresses."; plus `--- سياق الشركة ---` and the context JSON when
  present.
- **Generation config:** `temperature 0.55`, `topP 0.95`, `topK 40`,
  `maxOutputTokens 4096`.
- **Response:** `{ success: true, data: { reply, model, tokensUsed } }`.
- **Errors:** Gemini errors are re-thrown as `ReportServiceError` with the
  Gemini HTTP status (400–599) or 502, preserving `code` and `details`.
- **Persistence:** **none.** No `AssistantConversation` or `AssistantMessage`
  rows are written or read; `Policy.assistantEnabled` (default `false`) and
  `Policy.assistantDailyMessageLimit` (default `50`) are **not referenced by any
  inspected code**. The chat history lives only in the browser component and is
  lost on unmount/reload. **Verified.**
- **Frontend chat limits (client-side):** 4,000-character input, a 40-message
  cap, and a 48,000-character cap on the conversation; streaming display;
  "Use my data" / "Include context" toggle; optional server selector; three
  suggestion chips; Clear button. The footer shows the context chip
  ("{serverDomain} · 7d" or "7d org context"), model name, and token count when
  available.

---

## 4. Report Lifecycle and Statuses

### 4.1 Status values

**Verified** from `ReportStatus` and `REPORT_STATUSES`. Exactly four statuses
exist. There is no "Queued" and no "Completed" status — do not invent them.

| Status | UI label (EN / AR) | Meaning | Set when |
|---|---|---|---|
| `PENDING` | Pending / قيد الانتظار | The request was accepted and the row exists; background generation has not yet marked it started | `POST /reports` insert |
| `GENERATING` | Generating / قيد التوليد | Data collection and/or Gemini generation is in progress | Start of `generateAsync` |
| `READY` | Ready / جاهز | Generation finished; `content` and `summary` are stored | After Gemini returns and the row is updated |
| `FAILED` | Failed / فشل | Generation ended with an error; `errorMessage` is stored | Any error in `generateAsync` |

### 4.2 Supported transitions

```
POST /reports
      │
      ▼
   PENDING ──► GENERATING ──► READY
                   │
                   └────────► FAILED
```

- `PENDING → GENERATING` (start), `GENERATING → READY` (success),
  `GENERATING → FAILED` (error). **Verified.**
- No transition back from `READY` or `FAILED`; there is **no retry endpoint**
  and no regeneration. To retry, create a new report. **Verified.**
- Deleting is allowed in any status (`DELETE /reports/:id` deletes the row; no
  status check). **Verified.**
- **No crash recovery:** if the Backend process stops between `GENERATING` and
  the final update, the row remains `GENERATING` indefinitely (no recovery job
  or timeout was found). **Verified absence in inspected source.**

### 4.3 What each lifecycle moment means for the customer

| Moment | What is true | What is not yet true |
|---|---|---|
| Request accepted (`201`, `PENDING`) | The report row exists; validation passed; ownership of server/event confirmed | Data has not been collected; no Gemini call has been made |
| Generation started (`GENERATING`) | `generateAsync` began; data collection and Gemini call are in progress | Content is not available; the report may still fail |
| Completed (`READY`) | `content`, `summary`, token counts, model name, `eventCount`, `blockedCount`, and `metadata` are stored; a notification was created | The report does not update later; it is a frozen snapshot |
| Failed (`FAILED`) | `errorMessage` explains the failure (truncated to 1,000 characters) | No content, no summary, no notification |

**Never say** a report is "queued" (there is no queue), "in the queue", or
"completed" (the status is `READY`). Never imply a `PENDING` report has started
generating, or that a `GENERATING` report will certainly succeed.

---

## 5. How to Read Each Report Type

### 5.1 Shared structure (all three types)

**Verified.** The Gemini system instruction *suggests* this structure (it is a
suggestion, not enforced; Gemini may omit, merge, or reorder sections):

1. **Executive Summary** — the model's short overview of the period.
2. **Period Statistics** — derived from the `stats` object (sampled counts).
3. **Key Threats and Patterns** — based on the sampled events
   (BLOCK/CHALLENGE, sampled RATE_LIMIT, surge ALLOW).
4. **Servers and Status** — based on the servers array (`status`, `mode`,
   `dnsVerified`, `originReachable`, `gatewayReachable`, capacity fields,
   `probeRecommendation`).
5. **Reputation and Bans** — based on reputation entries with `score >= 5` or a
   non-`NONE` `banStatus`.
6. **Challenge and Simulation Results (if available)** — based on failed
   challenges and simulation runs.
7. **Actionable Recommendations (prioritized)** — model-generated suggestions
   grounded in the supplied data.

- **Summary line:** the model is instructed to end with
  `SUMMARY: <one or two sentences>`; the Backend extracts the first such line
  (max 500 characters) into `summary` and the drawer shows it as "Executive
  summary". The `SUMMARY:` line also remains in `content`. **Verified.**
- **Evidence vs interpretation:** sections 1–6 are the model restating supplied
  data; section 7 is interpretation. Always distinguish them when explaining a
  report.
- **Missing data:** the prompt instructs the model: "If data is missing or
  insufficient, state that clearly." A report can therefore say the sample was
  empty or insufficient; that is a valid outcome, not a generation failure.

### 5.2 `PERIODIC` — how to read it

- **What it is trying to answer:** "What did security activity look like for my
  organization (or one server) during this period, and what should I pay
  attention to?"
- **What the sections mean:** the seven suggested sections applied to the
  requested period. "Period Statistics" reflects **sampled** counts, not totals
  (Section 6).
- **How to interpret values:** read `eventCount` as "events included in the
  sample", `blockedCount` as "BLOCK events in the fetched critical set", and the
  narrative as Gemini's summary of that sample. Compare `periodStart` and
  `periodEnd` before comparing two reports.
- **Conclusions supported:** a readable narrative of the period's sampled
  security events, server status at generation time, high-score/ban
  reputations, failed challenges, and simulations; prioritized suggestions to
  review.
- **Conclusions not supported:** that every event or block in the period is
  represented; that the report is a compliance attestation; that the model's
  recommendations were executed; that the period is "safe" because the report
  is short; that `PERIODIC` reports are generated automatically on a schedule
  (they are not — there is no scheduler).
- **Missing data:** if the organization had no matching events/reputations/
  challenges/simulations, the report will say so or omit detail. A missing
  section is not proof that nothing happened — the collection filters
  (Section 3.3) exclude `MONITOR`, non-surge `ALLOW`, most `RATE_LIMIT`, and
  everything beyond the caps.
- **Time-range limits:** ≤ 31 days per report; start ≤ 365 days ago; timestamps
  are ISO UTC; `createdAt` (when the report was generated) is not the period.
- **Behavior information:** **not included** (Section 7).

### 5.3 `INCIDENT` — how to read it

- **What it is trying to answer:** intended to document a specific security
  incident for a period.
- **What the sections mean:** identical to `PERIODIC`.
- **How to interpret values:** identical to `PERIODIC`. If the customer supplied
  a `securityEventId`, the report row stores it (`securityEventId`), and the UI
  does not render it; the report text does **not** specifically analyse that
  event. Treat the link as bookkeeping metadata, not as evidence that the report
  is about that event.
- **Conclusions supported:** everything supported by `PERIODIC`.
- **Conclusions not supported:** that the report is centred on the linked event;
  that the linked event was verified as an incident; that the report contains
  event-level forensics (only a sample of event fields is sent, and IPs are
  masked).
- **Missing data:** as `PERIODIC`. If the incident's event fell outside the
  requested period, it is not in the sample at all.
- **Time-range limits:** as `PERIODIC`; choose a period that actually contains
  the incident time.
- **Behavior information:** **not included**.

### 5.4 `ON_DEMAND` — how to read it

- **What it is trying to answer:** an ad-hoc question about a chosen period
  ("summarize this week / these 31 days").
- **What the sections mean:** identical to `PERIODIC`.
- **How to interpret values:** identical to `PERIODIC`.
- **Conclusions supported / not supported:** same as `PERIODIC`. Because
  `ON_DEMAND` is often used for short windows, remember that small windows can
  produce very small samples and the model may state that data is insufficient.
- **Missing data:** as `PERIODIC`.
- **Time-range limits:** as `PERIODIC`.
- **Behavior information:** **not included**.

### 5.5 Reading the stored fields (not just the text)

| Field | How to read it |
|---|---|
| `status` | `READY` is required before treating `content` as final (Section 4) |
| `content` | Gemini's Markdown text; may include the `SUMMARY:` line at the end |
| `summary` | Extracted `SUMMARY:` line, ≤ 500 chars, or `null` |
| `errorMessage` | Present only for `FAILED`; truncated to 1,000 chars |
| `eventCount` | `stats.totalEventsSampled` — size of the sampled event array |
| `blockedCount` | BLOCK count among fetched critical events |
| `tokensUsed` / `modelUsed` | Gemini usage total tokens and model identifier |
| `metadata.stats` | The full stats object (`totalEventsSampled`, `blockedCount`, `challengedCount`, `rateLimitedSampled`, `allowSurgeCount`, `highRiskReputations`, `failedChallenges`) |
| `metadata.promptTokens` / `candidatesTokens` / `finishReason` | Gemini usage breakdown and finish reason |
| `periodStart` / `periodEnd` | The analysed period (UTC), not the generation time |
| `createdAt` / `updatedAt` | When the report row was created / last updated |
| `serverId` | `null` means organization-wide data collection (servers = all org servers) |
| `securityEventId` | Stored link for `INCIDENT`; not used in the prompt |

---

## 6. Metrics, Scores, and Evidence

### 6.1 Scores and numbers that appear in reports

**Verified.**

| Value | Range / unit | What it is | What it is **not** |
|---|---|---|---|
| `riskScore` (per event) | 0–100 integer | The Gateway risk score computed for that request (five weighted components plus up to 15 behavior points when behavior tracking is enabled) | Not a probability, not a confidence percentage, not an accuracy figure |
| `score` (reputation entry) | integer (reputation scoring scale) | The reputation score stored for an IP in the organization | Not a probability; only entries with `score >= 5` or a ban are included |
| `failedChecksCount`, `jsFailCount`, `advancedFailCount` | counts | Reputation counters for the IP | Not a count of events in the report period |
| `totalRequests` (reputation) | count | Reputation entry's request count | Not necessarily limited to the report period |
| `durationMs` (challenge) | ms or null | How long the failed challenge took | Not a timeout threshold |
| `targetRps`, `totalSent`, `totalAllowed`, `totalRateLimited`, `totalChallenged`, `totalBlocked` | counts / req/s | Simulation run counters as stored in `SimulationRun` | Not production traffic; simulations are separate test runs |
| `eventCount`, `blockedCount` | counts | **Sampled** counts from the AI payload | **Not totals** for the period |
| `tokensUsed` | tokens or null | Gemini total token count | Not a cost figure |
| `maxRequestsPerSecond`, `safeRequestsPerSecond` | req/s or null | Server capacity fields | Not measured traffic in the report period |

**Do not** interpret a risk score as a probability ("85% likely a bot" is
wrong). **Do not** invent confidence percentages, detection accuracy, or
statistical significance for any report statement.

### 6.2 What counts as evidence in a report

The report's evidence base is exactly the `CollectedReportData` object
(Section 3.3):

1. **Sampled security events** — with decision, risk score, path, method,
   country code, IP type, decision stage, surge flag, path-sensitivity flag,
   challenge fields, reason summary, server domain, **masked** IP, timestamp.
2. **High-risk or banned reputations** — organization-wide.
3. **Failed challenges** — type, duration, failure reason, server, time.
4. **Simulation runs** — pattern, status, counters, server, start/stop times.
5. **Server status snapshot** — status, mode, DNS/origin/gateway reachability,
   capacity, probe recommendation at generation time.
6. **Aggregate stats** — the counts listed in 3.3(f).

**Not evidence in a report:** behavior analytics or behavior score; full IP
addresses; `reasonDetails`; raw request bodies/headers; user identities; policy
configuration; notifications; other organizations' data; data outside the
period; events beyond the caps.

### 6.3 Sampling and truncation caveats (must be stated when relevant)

- BLOCK/CHALLENGE events are fetched newest-first up to 3,000; if they reach the
  cap, RATE_LIMIT and surge ALLOW samples are dropped.
- RATE_LIMIT events are sampled as every 5th row of at most 3,000 fetched rows.
- ALLOW events are included only when `surgeDetected` is true, capped at 1,000.
- Reputations are capped at 500, failed challenges at 500, simulations at 50,
  servers are uncapped (all org servers), and reputation entries are
  organization-wide even when a server is selected.
- Therefore a report is a **sample-based narrative**. It cannot prove
  completeness, cannot be used as an audit log, and cannot prove that "nothing
  else happened".

---

## 7. Behavioral Data in Reports

**Finding: behavior data is not included in reports in any form. Verified.**

| Question from the specification | Verified answer |
|---|---|
| Is behavior inclusion optional? | **No.** There is no option to include or exclude behavior data |
| Actual configuration or request field? | **None.** `POST /reports` accepts only `type`, `serverId`, `periodStart`, `periodEnd`, `title`, `securityEventId`; unknown fields are rejected (`.strict()`) |
| How is the inclusion flag stored? | `Report.includesBehaviorData` exists in the schema (`Boolean @default(false)`) and is **never written** by the Reports module; it remains `false` for every report |
| What behavior data is included? | **None** — no behavior score, no confidence, no evidence codes, no behavior analytics, no page/click/scroll/dwell metrics, no `reasonDetails.behavior` object |
| What happens when Behavior Tracking is unavailable? | Nothing changes: reports do not depend on behavior tracking, so a disabled/unavailable behavior feature has no effect on report generation or content |
| How can customers recognize whether behavior data was included? | There is nothing to recognize: it is never included. `includesBehaviorData` is not rendered in the UI; `metadata` (which is also not rendered) contains only `stats`, `promptTokens`, `candidatesTokens`, and `finishReason` |

**Verified evidence:** a search of the Reports module (`reports.routes.ts`,
`reports.schema.ts`, `reports.service.ts`, `gemini.client.ts`) for
`behavior`, `Behavior`, `reasonDetails`, `behaviorScore` returns **no matches**
except the generic `reasonSummary` field, which is the Gateway's short textual
reason for a decision and is unrelated to behavior analytics. `collectReportData`
does not select `reasonDetails`. The Gemini prompts contain no behavior section
and no behavior data.

**How to answer customers:** "Reports do not include behavior analytics or the
behavior score. If you need behavior statistics, use the Behavior Analytics
page. The report's events may contain the Gateway's short reason summary for a
decision, but not behavior scores or interaction data."

**Do not say** "reports include behavior data when tracking is enabled" or
"the report's behavior section shows…". Neither exists.

---

## 8. Language and Report Metadata

### 8.1 Language handling

**Verified.**

| Item | Actual behaviour |
|---|---|
| Report body language | **English.** The report system instruction says: "Write a clear, professional report in English using technical terminology where appropriate." The user prompt header is Arabic, but the instruction to write in English governs the output |
| Chat reply language | **English.** The chat system instruction says: "Answer concisely and clearly in English." |
| `Report.language` column | Exists in the schema (`String?`), **never set** by the Reports module → always `null` |
| Default report title | **Arabic** (`تقرير دوري…`, `تقرير حادثة…`, `تقرير حسب الطلب…`) when the customer does not supply a title |
| Customer-supplied title | Stored as given (trimmed, 3–200 chars) and passed to Gemini as "ملاحظات إضافية من المستخدم" (additional user notes) |
| `summary` | Extracted from the English report text → English |
| Notifications | Arabic title and message ("التقرير جاهز", "التقرير «…» أصبح جاهزًا للعرض.") |
| UI labels | Localized in `reports.json` for `ar`, `en`, `de`, `zh` (status, types, modal, drawer, chat, validation). Some chat labels are hardcoded (per `pages.md`) |

**Recorded conflict:** the assistant rule "respond in the customer's language"
(see `rules.md`, `LANG-*`) conflicts with the hardcoded English prompts for
report text and chat replies. This document does **not** resolve it silently:
the verified implementation produces English report bodies and chat replies
regardless of the customer's language, while UI chrome is localized. The
assistant should explain this accurately if asked ("report text is generated in
English; the dashboard interface is available in your language"), and must not
claim that reports are generated in Arabic or German.

### 8.2 Metadata fields actually used

**Verified** from the `Report` model, `generateAsync`, and `getReports`.

| Field | Type | Written by | Returned in list | Returned in detail | Rendered in UI |
|---|---|---|---|---|---|
| `id` | UUID | DB | Yes | Yes | Internal |
| `organizationId` | UUID | DB (from JWT) | Yes | Yes | No |
| `title` | string | create (input or default) | Yes | Yes | Yes |
| `type` | `ReportType` | create | Yes | Yes | Yes (badge) |
| `status` | `ReportStatus` | lifecycle | Yes | Yes | Yes (badge/tabs) |
| `periodStart`, `periodEnd` | DateTime | create | Yes | Yes | Yes |
| `content` | string? | READY update | **No** | Yes | Yes (Markdown) |
| `summary` | string? | READY update | Yes | Yes | Yes ("Executive summary") |
| `errorMessage` | string? | FAILED update (≤1000 chars) | Yes | Yes | Yes when failed |
| `eventCount` | int | READY update (`stats.totalEventsSampled`) | Yes | Yes | Yes |
| `blockedCount` | int | READY update (`stats.blockedCount`) | Yes | Yes | Yes |
| `tokensUsed` | int? | READY update | Yes | Yes | Yes |
| `modelUsed` | string? | READY update | Yes | Yes | Yes |
| `metadata` | Json? | READY update: `{stats, promptTokens, candidatesTokens, finishReason}` | **No** | Yes | **No** |
| `language` | string? | **Never written** | — | — | — |
| `promptVersion` | string? | **Never written** | — | — | — |
| `knowledgeBaseVersion` | string? | **Never written** | — | — | — |
| `includesBehaviorData` | boolean (default false) | **Never written** | — | — | — |
| `serverId` | UUID? | create | Yes | Yes | Not shown directly |
| `securityEventId` | UUID? | create | Yes | Yes | Not shown directly |
| `createdAt`, `updatedAt` | DateTime | DB | Yes | Yes | `createdAt` shown ("created {date}") |

### 8.3 Prompt version and knowledge-base version

- **Schema:** `Report.promptVersion` and `Report.knowledgeBaseVersion` exist as
  nullable strings. **Verified.**
- **Runtime:** neither is set anywhere in the Reports module; the prompt contains
  no version marker and no knowledge-base content. **Verified absence.**
- **Classification:** **Unavailable** as customer-visible metadata. Do not tell
  customers that a report records which prompt or knowledge-base version
  produced it, or that reports are grounded in the Zero Plus knowledge base.
  (Reports are grounded only in the collected data and the fixed prompt.)
- The `metadata` JSON is the only extra metadata written, and it is not displayed
  in the UI.

### 8.4 Time, organization, and scope metadata

- `createdAt` = when the report request was stored; `updatedAt` = last status
  update. Both are timestamps, not the analysed period.
- `periodStart` / `periodEnd` = the analysed period, stored exactly as validated
  (ISO UTC with `Z`).
- `organizationId` = always from the JWT; reports are strictly tenant-scoped.
- `serverId = null` means the data collection covered all organization servers
  (events are restricted to the organization's servers; reputations are
  organization-wide; servers list = all org servers).
- `serverId = <uuid>` restricts events, challenges, simulations, and the servers
  list to that server, **but reputations remain organization-wide** and the chat
  context's `bannedIps` count remains organization-wide. **Verified.**

---

## 9. Report Access and Permissions

**Verified** from `reports.routes.ts`, `jwt.plugin.ts`, `lib/permissions.ts`,
`ReportsPage.tsx`, `ReportDrawer.tsx`, and `shared.tsx`.

### 9.1 Route-level enforcement (authoritative)

| Route | Authentication | Role / permission check | Organization scoping |
|---|---|---|---|
| `POST /reports` | `authenticate` (JWT) | **None** — any authenticated member | `organizationId` from JWT |
| `GET /reports` | `authenticate` | **None** — any authenticated member | `where.organizationId`; `summary` counts are organization-wide (all statuses, not filtered by the other query filters) |
| `GET /reports/:id` | `authenticate` | **None** | `findFirst({ id, organizationId })`; other-org ID → **404** `REPORT_NOT_FOUND` |
| `POST /reports/chat` | `authenticate` | **None** — no `assistantEnabled` check, no permission check | context built with the caller's `organizationId` |
| `DELETE /reports/:id` | `authenticate` + `requireRole(["OWNER","ADMIN"])` | **OWNER or ADMIN only**; others → **403** `FORBIDDEN_ROLE` ("ليس لديك صلاحية لتنفيذ هذا الإجراء") | `findFirst({ id, organizationId })`; other-org ID → **404** `REPORT_NOT_FOUND` |

The route file header states this explicitly: "الإنشاء والقراءة والـ chat لأي
مستخدم مصادَق" (creation, reading, and chat for any authenticated user), and
deletion for `OWNER`/`ADMIN` only. **Verified.**

### 9.2 The RBAC catalog defines report permissions, but the routes do not enforce them

**Verified discrepancy.** The permission catalog (`backend/src/lib/permissions.ts`)
defines:

- Permissions: `reports:view` ("View Reports" / "عرض التقارير"),
  `reports:create` ("Create Reports" / "إنشاء تقارير"), `reports:delete`
  ("Delete Reports" / "حذف التقارير").
- Role defaults: `ADMIN` gets all three; `ANALYST` gets `reports:view` and
  `reports:create`; `VIEWER` gets `reports:view` only.
- Route permission rules (`ROUTE_PERMISSION_RULES`): `GET /reports…` →
  `reports:view`; `POST /reports…` → `reports:create`; `DELETE /reports/:id` →
  `reports:delete`.

However, those rules are applied only when a route adds
`fastify.enforceRoutePermissions` to its `preHandler` (or an equivalent global
hook). The Reports routes add only `authenticate` (and `requireRole` for
DELETE); no `enforceRoutePermissions` usage was found in the app or the Reports
routes. **Effective enforcement today:**

- **Create:** any authenticated organization member (even a `VIEWER` without
  `reports:create`) can create reports via the API.
- **Read:** any authenticated organization member can list and read all
  organization reports, including `content`.
- **Delete:** `OWNER`/`ADMIN` only (role check is active).
- **Chat:** any authenticated organization member.

Do **not** tell a customer "you need the `reports:create` permission to create a
report" as a statement of enforced backend behaviour. The accurate statement is:
"Any signed-in member of your organization can create and read reports; only
Owners and Admins can delete them. The permission catalog lists report
permissions, but the report endpoints currently enforce authentication (and
role for delete), not the individual permission names."

### 9.3 Frontend gating

- The Reports page is reachable by signed-in users; the "New report" button and
  the chat panel are **not** role-gated in `ReportsPage.tsx`.
- The **Delete report** button is rendered only when the user's role is in
  `MANAGE_ROLES = ["OWNER","ADMIN"]` (`ReportDrawer.tsx`), matching the backend
  `requireRole` check.
- Frontend visibility is **not** proof of backend authorization; here the
  backend is actually *less* restrictive than the catalog for create/read.

### 9.4 Tenant isolation

- Every query is scoped by `organizationId` taken from the JWT.
- A report, server, or security event that belongs to another organization is
  reported as **404** (`REPORT_NOT_FOUND`, `SERVER_NOT_FOUND`,
  `SECURITY_EVENT_NOT_FOUND`), not 403 — the API does not reveal whether the
  identifier exists in another tenant.
- Chat context is built only from the caller's organization.
- No cross-organization report listing, comparison, or chat context exists.

### 9.5 Assistant-specific access facts

- There is no `assistantEnabled` check on `POST /reports/chat`; the Policy field
  exists in the schema (default `false`) but is never read.
- There is no daily message limit enforcement; `Policy.assistantDailyMessageLimit`
  (default `50`) is never read.
- No conversation is stored, so there is no "my conversations" access model to
  restrict.

---

## 10. Errors and Failure Conditions

### 10.1 HTTP errors from the Reports routes

**Verified** from `reports.routes.ts`, `reports.service.ts`, and
`jwt.plugin.ts`. Error responses use `{ success: false, code, message }`
(plus `errors[]` for validation, `details` when the service supplies them, and a
`Retry-After` header for 429 when `retryAfterSec` is present).

| HTTP | Code | When it occurs |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Body/query/params fail Zod validation (create, list, chat, report ID). Response includes `errors: [{ field, message }]` |
| 400 | `INVALID_REQUEST` | Gemini rejected the request (upstream 400/404) during chat; propagated by the chat route |
| 401 | `UNAUTHORIZED` | Missing/invalid JWT (from `authenticate` / `requireRole` when `request.user` is absent) |
| 403 | `FORBIDDEN_ROLE` | `DELETE /reports/:id` by a role other than `OWNER`/`ADMIN` |
| 404 | `REPORT_NOT_FOUND` | Report ID does not exist or belongs to another organization (`GET /:id`, `DELETE /:id`) |
| 404 | `SERVER_NOT_FOUND` | `serverId` does not belong to the organization (create) |
| 404 | `SECURITY_EVENT_NOT_FOUND` | `securityEventId` does not belong to the organization (create) |
| 429 | `RATE_LIMITED` | Gemini rate limit during chat; `Retry-After` header set if `retryAfterSec` is provided |
| 500 | `CONFIG_MISSING` | `GEMINI_API_KEY` is not set (chat) |
| 500 | `INTERNAL_ERROR` | Unexpected server error; logged; generic message "Internal server error" |
| 502 | `EMPTY_RESPONSE` | Gemini returned no text (chat) |
| 502 | `NETWORK` | Network failure talking to Gemini after retries (chat) |
| 503 | `SERVICE_UNAVAILABLE` | Gemini upstream 502/503 after retries (chat) |
| 504 | `TIMEOUT` | Gemini request exceeded `GEMINI_TIMEOUT_MS` (chat) |

**Note on report generation errors:** once `POST /reports` returns **201**, the
HTTP response is already sent. A later Gemini or collection failure is **not**
an HTTP error to the create call — it is stored on the report as
`status: FAILED` and `errorMessage`, emitted on `report:status`, and shown in
the drawer as "Generation failed".

### 10.2 Generation failure conditions (`FAILED`)

**Verified.**

| Failure | Resulting `errorMessage` source |
|---|---|
| `GEMINI_API_KEY` missing | Gemini client error `CONFIG_MISSING` message |
| Gemini 429 after retries | `RATE_LIMITED` message |
| Gemini 502/503 after retries | `SERVICE_UNAVAILABLE` message |
| Gemini timeout | `TIMEOUT` message |
| Gemini 400/404 | `INVALID_REQUEST` message |
| Gemini empty text | `EMPTY_RESPONSE` message |
| Network failure after retries | `NETWORK` message |
| Other Gemini error | `UNKNOWN` message or upstream status |
| Any non-Gemini error during collection/update | The error's `message`, or "فشل توليد التقرير" if not an `Error` |

`errorMessage` is truncated to **1,000 characters**. The raw Gemini response is
not stored (`raw: undefined` in the client result). No notification is created
for failures. **Verified.**

### 10.3 Failure conditions that are not "errors" but look like them

| Situation | What actually happens |
|---|---|
| Organization has no servers | Event scope becomes an empty list; the report is still generated from servers/reputations/challenges/simulations (which may be empty) |
| Period has no events | Report is generated; Gemini is instructed to state that data is missing/insufficient |
| `SUMMARY:` line absent from Gemini output | Report is `READY`; `summary` is `null`; the drawer shows no "Executive summary" block |
| Backend restarts mid-generation | Row stays `GENERATING` indefinitely; no recovery job exists |
| Chat message over 4,000 chars, history over 40 messages or 48,000 chars | **400** `VALIDATION_ERROR` before any Gemini call |
| Chat with no context and a model-first history | A dummy user message `"."` is prepended automatically; not an error |
| Report with a server deleted later | `Report.serverId` is set to `null` by the foreign key (`onDelete: SetNull`); the report remains readable but its `serverId` no longer identifies the original server. **Verified** in schema |

---

## 11. Report Limitations

### 11.1 Data and sampling limitations (Verified)

1. **Sample-based, not exhaustive.** Caps: 3,000 events total, 500 reputations,
   500 failed challenges, 50 simulations. Critical events are fetched first and
   can crowd out rate-limit and surge samples.
2. **Only certain decisions are represented.** BLOCK and CHALLENGE fully;
   RATE_LIMIT every 5th; ALLOW only when `surgeDetected`; `MONITOR` never.
3. **`eventCount` and `blockedCount` are sampled counts**, not period totals.
4. **Reputations are organization-wide even for a server-scoped report.**
5. **IP addresses are masked** in the AI payload (`a.b.c.x`; IPv6 truncated);
   the report cannot be used to recover full IPs.
6. **No behavior data.** Reports do not include behavior analytics or the
   behavior score (Section 7).
7. **No `reasonDetails`, request bodies, headers, user identities, or policy
   configuration** are sent to Gemini.
8. **No knowledge-base grounding.** The prompt includes only the collected data
   and fixed instructions; `knowledgeBaseVersion` is never set.

### 11.2 Period and timing limitations (Verified)

1. **Period ≤ 31 days**, start ≤ 365 days ago, `periodEnd > periodStart`,
   timestamps ISO UTC with `Z`.
2. **The report is a snapshot at generation time.** Server status and
   reputation values are read when generation runs, not continuously.
3. **No scheduling.** `PERIODIC` reports are not generated automatically.
4. **No regeneration/retry.** A failed report stays failed; create a new one.
5. **No crash recovery.** A row can remain `GENERATING` if the process stops.

### 11.3 Model and language limitations (Verified)

1. **Gemini can omit, merge, or reorder the suggested sections.** The structure
   is a suggestion in the system instruction, not a validated schema.
2. **Report text and chat replies are generated in English** by hardcoded
   instructions; `Report.language` is never set.
3. **Default titles and notifications are Arabic.**
4. **The model can only use the supplied sample.** It cannot query the database,
   fetch events, or see behavior data.
5. **No accuracy or confidence metric is attached to a report.** `tokensUsed`
   and `finishReason` are usage metadata, not quality scores.
6. **`MARKETING_ANALYTICS` is not implemented.**
7. **`INCIDENT` does not analyse the linked event specially.**
8. **`promptVersion`, `knowledgeBaseVersion`, `language`, `includesBehaviorData`
   are never populated.**

### 11.4 Assistant chat limitations (Verified)

1. **Stateless:** no server-side conversation storage; history is resent by the
   browser and lost on unmount/reload.
2. **Context is limited to 7 days** and aggregate counts plus up to 25 servers;
   no event list, no IPs, no report content, no behavior data, no policies.
3. **`serverId` scopes most context but not `bannedIps`** (organization-wide).
4. **`assistantEnabled` and `assistantDailyMessageLimit` are not enforced.**
5. **No product actions:** the assistant cannot create reports, change settings,
   or query arbitrary data.
6. **Hardcoded English replies**, conflicting with the language-matching rule
   (recorded, Section 8.1).
7. **Provider limits apply:** Gemini 429/503/timeouts surface as errors; the
   client retries up to twice for 429/502/503/network errors.

### 11.5 Unverified areas

- Whether the Zero Plus AI Service or any other component reads the unused
  `AssistantConversation` / `AssistantMessage` models or the `assistant*` policy
  fields. No reference was found in the inspected Backend or frontend source;
  the AI Service was not inspected.
- Whether any external scheduler creates `PERIODIC` reports via the API. No
  scheduler exists in the inspected Reports module.
- The exact reputation scoring scale beyond the schema type (`Int`, default 1)
  and the inclusion rule (`score >= 5` or `banStatus != NONE`).
- Gemini model behaviour and output quality (not testable statically).

---

## 12. Customer FAQs

**Q: What report types can I create?**
A: Three: Periodic (`PERIODIC`), Incident (`INCIDENT`), and On demand
(`ON_DEMAND`). A `MARKETING_ANALYTICS` value exists in the database enum but is
not available in the product. **Verified.**

**Q: What is the difference between the three types?**
A: The label, the default title, and (for Incident) the optional link to a
security event ID. The generation flow, data collection, Gemini prompt, and
suggested report sections are identical. **Verified.**

**Q: Are Periodic reports generated automatically?**
A: No. There is no scheduler. You create each report with "New report" (or the
API). **Verified.**

**Q: How long can a report period be?**
A: Up to 31 days, and the start cannot be more than 365 days in the past. The
end must be after the start. Dates are ISO 8601 UTC. **Verified.**

**Q: How long does generation take?**
A: There is no fixed duration. The request returns immediately (`201`,
`PENDING`); the report moves to `GENERATING` and then `READY` or `FAILED`. The
Gemini client has a 120-second timeout (configurable via `GEMINI_TIMEOUT_MS`,
minimum 5 seconds) and retries 429/502/503/network errors up to two times. Do
not promise a completion time. **Verified.**

**Q: Why does my report say "Generation failed"?**
A: The drawer shows the stored `errorMessage`. Verified causes include missing
`GEMINI_API_KEY` (`CONFIG_MISSING`), Gemini rate limiting (`RATE_LIMITED`),
Gemini unavailability (`SERVICE_UNAVAILABLE`), timeout (`TIMEOUT`), invalid
request (`INVALID_REQUEST`), empty response (`EMPTY_RESPONSE`), or a network
error. There is no retry button; create a new report. **Verified.**

**Q: My report is stuck on "Generating". What should I do?**
A: There is no recovery job for a generation interrupted by a backend restart.
The safe next step is to create a new report for the same period. Do not claim
the system will resume it. **Verified.**

**Q: Why are the event and blocked counts lower than the dashboard?**
A: They are sampled counts: up to 3,000 events, RATE_LIMIT sampled every 5th,
ALLOW only when surge was detected, and critical events are fetched first.
`eventCount` and `blockedCount` are not totals. **Verified.**

**Q: Does the report include behavior analytics or the behavior score?**
A: No. Reports never include behavior data, and `includesBehaviorData` is never
set. Use the Behavior Analytics page for behavior statistics. **Verified.**

**Q: Does the report use the Zero Plus AI model?**
A: No. Reports are written by Google Gemini. The Zero Plus AI Service is a
separate security-analysis system used in the Gateway request path. **Verified.**

**Q: What language is the report in?**
A: The report body is generated in English (the prompt instructs English).
Default titles and the completion notification are Arabic. The dashboard
interface is localized. **Verified.**

**Q: Can I choose the report language?**
A: No. There is no language field in the create request; `Report.language` is
never set. **Unavailable.**

**Q: Can I delete a report?**
A: Yes — Owners and Admins can delete from the report drawer after confirmation.
Deleting removes the row permanently; the report ID then returns 404.
**Verified.**

**Q: Can I delete a report while it is still generating?**
A: The API does not check status on delete, so the delete call succeeds if the
caller is an Owner/Admin. The background generation may still attempt to update
the row afterwards (the update would fail and be logged). **Partially
Verified** — the delete path has no status check; the post-delete background
behaviour was not exercised.

**Q: Who can see my reports?**
A: Any authenticated member of your organization can list and read reports;
only Owners and Admins can delete. Other organizations cannot access them
(404). **Verified.**

**Q: Does the chat remember previous conversations?**
A: Only within the open chat panel in the browser. Nothing is stored on the
server; reloading or leaving the page clears the conversation. **Verified.**

**Q: What data does the assistant chat use?**
A: When "Include context" is on (default), it receives 7-day aggregate
statistics: organization name and plan, server count, total events, blocked
events, count of banned IPs, and up to 25 servers with domain, status, mode,
safe RPS, and probe recommendation. It does not receive event details, IP
addresses, report contents, behavior data, or secrets. **Verified.**

**Q: Can the assistant create a report or change my settings?**
A: No. It only receives context and returns text. It cannot execute product
actions. **Verified.**

**Q: Is there a limit on chat messages?**
A: Per request: message ≤ 4,000 characters, history ≤ 40 messages and ≤ 48,000
characters. No daily limit is enforced in the inspected code, even though
`assistantDailyMessageLimit` exists in the schema. **Verified.**

**Q: Why is the "Executive summary" missing?**
A: It comes from a `SUMMARY:` line in the model's output. If the model did not
produce that line, `summary` is `null` and the drawer omits the block. The full
report text is still available. **Verified.**

**Q: Can I edit a report?**
A: No. There is no update endpoint; reports are immutable once stored. Create a
new report instead. **Verified.**

**Q: Does the report include full IP addresses?**
A: No. IPs sent to Gemini are masked (last IPv4 octet replaced with `x`; IPv6
truncated). The report text is generated only from that masked data.
**Verified.**


