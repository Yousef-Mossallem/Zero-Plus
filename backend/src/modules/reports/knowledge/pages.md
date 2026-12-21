# Zero Plus Dashboard — Complete Page & Interaction Guide

> **Document type:** Implementation-grounded frontend audit (screenshots + source).
> **Last updated:** 2026-12-17
> **Scope:** The 14 specified dashboard pages only. Landing pages are explicitly excluded.

---

## 1. Documentation Purpose

This file documents the **actual frontend dashboard** of Zero Plus: its page structure, visible sections, controls, buttons, menus, modals, drawers, forms, filters, tabs, navigation destinations, loading/empty/error states, and user-facing behavior.

It is written to be consumed by **Gemini** as a knowledge source when answering real user questions such as:

- "Where do I enable Behavior Tracking?"
- "Where can I see why a request was blocked?"
- "How do I add a new server?"
- "What happens if I click Retrain?"
- "How do I change a policy?"
- "Where can I see a report?"
- "How do I invite a team member?"
- "Where do I change the organization's settings?"

**Rules used in this document:**

- Every statement is grounded in the inspected frontend implementation (`frontend/src/pages/**` and `frontend/src/components/**`) and the directly imported frontend modules (router, services, i18n labels) needed to trace behavior, plus the provided screenshots.
- Nothing has been invented. Where a behavior is not established by the frontend, it is explicitly labeled.
- Confidence labels used:
  - **Verified** — directly established by the frontend implementation.
  - **Partially Verified** — some behavior is established, but part remains unclear.
  - **Visual Only** — visible in the UI/screenshot, but functional behavior is not established.
  - **Conditional** — appears or works only under a specific verified condition.
  - **Unverified** — cannot be established from the permitted source files.
- No backend, database, gateway, AI service, agent, Docker, or infrastructure files were inspected for this document. (See Section 7 of the audit prompt; no Backend service exception was needed.)
- UI labels are given in **English** (from the frontend i18n resources) with the **Arabic** label in parentheses where it differs/is relevant, because the provided screenshots show the Arabic (RTL) interface.

---

## Audit Progress

| #   | Page                                    | Status                                              |
| --- | --------------------------------------- | --------------------------------------------------- |
| 01  | Dashboard / لوحة التحكم                 | Completed                                           |
| 02  | Live Traffic / الترافيك الحي            | Completed (placeholder only — empty file, no route) |
| 03  | Security Events / الأحداث الأمنية       | Completed                                           |
| 04  | Servers / السيرفرات                     | Completed                                           |
| 05  | Policies / السياسات                     | Completed                                           |
| 06  | Reputation / السمعة                     | Completed                                           |
| 07  | Threat Intelligence / معلومات التهديدات | Completed                                           |
| 08  | Reports / التقارير                      | Completed                                           |
| 09  | Simulations / المحاكاة                  | Completed                                           |
| 10  | Team / الفريق                           | Completed                                           |
| 11  | Notifications / الإشعارات               | Completed                                           |
| 12  | Organization / المنظمة                  | Completed                                           |
| 13  | Profile / الملف الشخصي                  | Completed                                           |
| 14  | Behavior / السلوك                       | Completed                                           |

### Current Audit Position

- **Last completed page:** 14 — Behavior (Behavior Analytics)
- **Current page:** 14 — Behavior (completed)
- **Last inspected file:** `frontend/src/locales/ar/behavior.json` (plus `BehaviorAnalyticsPage.tsx`, all `pages/behavior/*` files, `behaviorService.ts`, `policiesService.ts` snippet type, `en behavior.json`)
- **Remaining work for current page:** None
- **Next page:** None — audit complete (14/14 pages)

---

## 2. Dashboard Navigation Map

### 2.1 Shell and Shared Navigation Structure

All protected dashboard pages are rendered inside `frontend/src/components/DashboardLayout.tsx` (verified in `frontend/src/router/AppRouter.tsx`). The layout consists of:

1. A fixed **desktop sidebar** (`frontend/src/components/Navbar.tsx`, hidden below the `lg` breakpoint).
2. A **mobile top bar** with a search button, notification bell, and hamburger menu that opens a slide-in navigation drawer.
3. A route content outlet (`<Outlet />`) wrapped in `ProtectedRoute` (session guard).
4. A global **Command Palette** (`frontend/src/components/CommandPalette.tsx`) opened by `Ctrl+K` / `⌘K` or by the sidebar's "Quick jump" button.

### 2.2 Sidebar Structure (Navbar)

The sidebar is built from `NAV_GROUPS` in `frontend/src/router/navConfig.ts`. Each group has a section title; each item is a `NavLink` that highlights the active route with a cyan bar.

| Group (EN / AR)                 | Nav label (EN / AR)                 | Route              | Visibility condition       |
| ------------------------------- | ----------------------------------- | ------------------ | -------------------------- |
| Overview / نظرة عامة            | Dashboard / لوحة التحكم             | `/dashboard`       | Always                     |
| Security / الأمان               | Security Events / الأحداث الأمنية   | `/security-events` | Always                     |
| Security                        | Reputation / السمعة                 | `/reputation`      | Always                     |
| Security                        | Simulation Lab / معمل المحاكاة      | `/simulation`      | Always                     |
| Security                        | Behavior Analytics / تحليلات السلوك | `/behavior`        | Permission `behavior:view` |
| Infrastructure / البنية التحتية | Servers / السيرفرات                 | `/servers`         | Always                     |
| Infrastructure                  | Policies / السياسات                 | `/policies`        | Always                     |
| Infrastructure                  | Reports / التقارير                  | `/reports`         | Always                     |
| Workspace / مساحة العمل         | Organization / المؤسسة              | `/organizations`   | Always                     |
| Workspace                       | Team / الفريق                       | `/team`            | Permission `team:view`     |
| Workspace                       | Notifications / الإشعارات           | `/notifications`   | Always                     |
| Workspace                       | Profile / الملف الشخصي              | `/profile`         | Always                     |

**Notes (Verified):**

- The **Live Traffic** and **Threat Intelligence** pages exist as source files (`frontend/src/pages/LiveTrafficPage.tsx`, `frontend/src/pages/ThreatIntelligencePage.tsx`) but are **not registered in the router** — their route declarations are commented out in `frontend/src/router/AppRouter.tsx`. They do **not** appear in the sidebar or Command Palette and have no active route.
- `/team` is wrapped in `RequirePermission permission="team:view"` and `/behavior` in `RequirePermission permission="behavior:view"`. A user without the permission is redirected to `/dashboard` before the page loads (`frontend/src/components/RequirePermission.tsx`).
- Unknown paths fall back to `/dashboard`.

### 2.3 Other Sidebar Controls

| Control                       | Location                                       | Behavior (Verified)                                                                                                                                                                                                                              |
| ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **ZeroPlus logo**             | Sidebar top                                    | Brand mark (`ZeroLogo`).                                                                                                                                                                                                                         |
| **Notification bell**         | Sidebar top, next to logo; also mobile top bar | Button with unread badge (max display `99+`) and a live-connection dot (green=connected, amber pulsing=connecting, rose=disconnected/unauthorized, slate=idle). Clicking navigates to `/notifications`. Bell shakes when unread count increases. |
| **Quick jump / انتقال سريع**  | Below logo; also mobile search icon            | Opens the Command Palette (same as `Ctrl+K` / `⌘K`).                                                                                                                                                                                             |
| **Collapse toggle (chevron)** | Sidebar edge, near the top                     | Collapses the desktop sidebar from 268px to 78px (icons only).                                                                                                                                                                                   |
| **Language switcher**         | Sidebar bottom above user card                 | Dropdown (globe icon) to change UI language. Persists in localStorage. On landing-language URLs it rewrites the first path segment; inside the dashboard it only changes the active language.                                                    |
| **User card**                 | Sidebar bottom                                 | Shows initials avatar, full name, organization name (or "Organization"), and role badge (e.g., `OWNER`). Not clickable (no navigation).                                                                                                          |
| **Sign out / تسجيل الخروج**   | Sidebar bottom                                 | Logs out and navigates to `/login`.                                                                                                                                                                                                              |

### 2.4 Command Palette

- Opens with `Ctrl+K` / `⌘K`, from the sidebar "Quick jump" button, or the mobile search icon. Closes with `Escape`, the close button (mobile only), or clicking the backdrop.
- Lists the same navigation items as the sidebar, filtered by permission and by a text query matched against translated label, group name, or path.
- Keyboard: `↑`/`↓` move the active item; `Enter` navigates to the highlighted route.
- Displays each result with its group name and route path.

### 2.5 Page Route Summary

| Page                | Route                                               | Route guard                                             |
| ------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| Dashboard           | `/dashboard`                                        | `ProtectedRoute`                                        |
| Live Traffic        | **No route registered** (declaration commented out) | —                                                       |
| Security Events     | `/security-events`                                  | `ProtectedRoute`                                        |
| Servers             | `/servers`                                          | `ProtectedRoute`                                        |
| Policies            | `/policies`                                         | `ProtectedRoute`                                        |
| Reputation          | `/reputation`                                       | `ProtectedRoute`                                        |
| Threat Intelligence | **No route registered** (declaration commented out) | —                                                       |
| Reports             | `/reports`                                          | `ProtectedRoute`                                        |
| Simulations         | `/simulation`                                       | `ProtectedRoute`                                        |
| Team                | `/team`                                             | `ProtectedRoute` + `RequirePermission("team:view")`     |
| Notifications       | `/notifications`                                    | `ProtectedRoute`                                        |
| Organization        | `/organizations`                                    | `ProtectedRoute`                                        |
| Profile             | `/profile`                                          | `ProtectedRoute`                                        |
| Behavior            | `/behavior`                                         | `ProtectedRoute` + `RequirePermission("behavior:view")` |

### 2.6 Shared UI Primitives (used across pages)

Defined in `frontend/src/components/ui/` and re-exported from `frontend/src/components/ui/kit.tsx`:

- **PageShell** — page padding/max-width wrapper.
- **PageHeader** — title, subtitle, leading icon, and right-side action slot.
- **Card** — panel container with optional top accent line, staggered entrance animation, optional hover lift.
- **StatCard** — KPI card with label, value, icon, optional hint, and skeleton while loading.
- **Badge** — small tone-colored chip (`cyan`, `emerald`, `amber`, `rose`, `slate`, `indigo`), optional dot.
- **EmptyState / ErrorState / Skeleton** — shared empty, error-with-retry, and loading visuals. `ErrorState` shows "Something went wrong" plus the error message and a "Try again" button when a retry callback is provided.
- **PaginationBar** — "Showing X–Y of N", page-size selector (10/20/50/100), previous/next buttons and `Page X / Y`.
- **Button** — variants: primary, outline, ghost, danger, success; sizes `sm`/`md`; `loading` replaces the icon with a spinner and disables the button.
- **SelectInput / TextInput / TextArea / Field / Toggle** — form primitives. `Field` shows a label, an optional hint, or a rose validation error.
- **Modal / Drawer** — portal-rendered overlays, close on `Escape` or backdrop click, lock page scroll, fixed header, scrollable body, optional fixed footer. `Drawer` is right-anchored and max-width `xl`.
- **Toast system** (`frontend/src/components/ui/Toast.tsx`) — `success`/`error`/`warning`/`info` toasts shown top-right; auto-dismiss after 4s (6.5s for errors), max 4 visible.

---

## 3. Page-by-Page Documentation

---

### Page 01 — Dashboard / لوحة التحكم

#### A. Purpose

The Dashboard is the organization-wide operational overview. It aggregates traffic decisions, risk score, challenge results, reputation counts, server health, protection switches, recent security activity, unread notifications, a per-window traffic timeline, "top sources" breakdowns, and a geographic threat distribution for the selected time range and optional server filter.

Users can: switch the time range; filter event-based metrics by server; manually refresh; configure default dashboard settings and widget visibility/order (Owners/Admins); and jump to Servers, Policies, Security Events, and Notifications.

#### B. Page Location

- **Root component:** `frontend/src/pages/DashboardPage.tsx`
- **Dedicated folder:** `frontend/src/pages/dashboard/`
  - `useDashboardData.ts` — data loading, config, polling, top-dimension switching.
  - `AttentionPanel.tsx` — "Attention required" widget.
  - `DashboardSettingsModal.tsx` — settings modal + layout defaults.
  - `OverviewSection.tsx` — `SurgeBanner` (used on page) and an unused `OverviewSection` default export.
  - `TimelineChart.tsx` — traffic area chart widget.
  - `TopPanel.tsx` — top sources widget.
  - `ServersPanel.tsx` — protected servers summary widget.
  - `ThreatMap.tsx` — geographic distribution widget.
  - `RecentActivityPanel.tsx` — latest security events widget.
  - `ProtectionAndNotifications.tsx` — protection status + notifications preview cards.
- **Directly imported frontend modules:** `frontend/src/services/dashboardService.ts`, `frontend/src/services/apiError.ts`, `frontend/src/utils/serverMeta.ts`, `frontend/src/utils/format.ts`, `frontend/src/store/authStore.ts`.
- **Shared components:** `frontend/src/components/ui/kit.tsx` (Card, StatCard, EmptyState, ErrorState, Skeleton, PageHeader, PageShell, SelectInput, Button, Badge), `frontend/src/components/DynamicText.tsx`.
- **Screenshot coverage:** 3 screenshots (header + attention + overview/KPIs; timeline + top sources; recent activity + protection/notifications). Servers and Threat Map widgets exist in the source/default layout but are not visible in the supplied screenshots; they are documented from the implementation.

#### C. Layout and Visual Structure

- **Page header** (top): title "Dashboard / لوحة التحكم" with a grid icon; subtitle shows either the page description or, when data has loaded, **"Updated {time} · refreshes every {sec}s"** (`آخر تحديث {{time}} · تحديث تلقائي كل {{sec}} ثانية`). Action row (in RTL the controls appear on the left):
  1. Segmented time-range buttons: `1h`, `24h`, `7d`, `30d`.
  2. Server selector dropdown (default "All servers / جميع السيرفرات").
  3. **Settings / الإعدادات** button (gear icon).
  4. **Refresh / تحديث** button (refresh icon; icon spins while any of summary/servers/top is loading; button is disabled while loading).
- **Server-filter note banner** (conditional, when a specific server is selected): cyan info banner explaining that the server filter applies only to event-based metrics and that Servers, Reputation, and Notifications remain org-wide.
- **Surge banner** (conditional, when `risk.surgeDetected` is true): amber banner across the page.
- **Widget stack** rendered in the order/visibility defined by the dashboard config (default order below):
  1. Attention required
  2. Traffic, risk & KPIs (overview)
  3. Traffic timeline
  4. Top sources
  5. Protected servers
  6. Geographic distribution (threat map)
  7. Recent security activity
  8. Protection status + Notifications preview (two cards side by side on large screens)

The supplied Arabic (RTL) screenshots show: header with 24h active, "جميع السيرفرات" dropdown; "حالات تحتاج انتباهك" with one item card "سيرفرات غير متصلة" count `1`, message "1 سيرفر في حالة OFFLINE ويحتاج إلى مراجعة." and link "مراجعة السيرفرات ←"; the "إجمالي الطلبات · آخر 24 ساعة" card with `0`, five segment chips, and a "0.0 من 100" ring labeled "متوسط درجة الخطورة"; four KPI cards ("السيرفرات المتصلة 0/3", "نسبة اجتياز التحدي —", "سجلات حرجة 0", "الحظر المؤقت النشط 0"); an empty timeline card with six series chips; an empty Top sources card with six tabs (عناوين IP، المسارات، الدول، شبكات ASN، نوع IP، المرحلة); an empty recent-activity table ("لا توجد أحداث أمنية حديثة في هذه الفترة."); "حالة الحماية" with three Enabled rows and "إدارة ←"; and "الإشعارات غير المقروءة" with "على مستوى المؤسسة" and "عرض الكل ←" and its empty state.

#### D. Sections

##### D.1 Page Header & Controls

Location: top of the page. Contains the title, live subtitle, range selector, server selector, Settings, and Refresh (see Section G).

##### D.2 Server Filter Banner

- Appears only when `serverId !== 'all'`.
- Exact text (EN): "Filtering event-based metrics by selected server. Servers, Reputation and Notifications remain organization-wide."
- Not dismissible; disappears when "All servers" is re-selected.

##### D.3 Surge Banner (`SurgeBanner` in `OverviewSection.tsx`)

- Appears only when `summary.risk.surgeDetected === true`.
- Title: "Traffic surge detected" (`تم رصد ارتفاع غير طبيعي في الحركة (Traffic Surge)`).
- Description uses `risk.surgeCount` and the response's `rangeLabel`, e.g. "N surge signal(s) in {range}. Review the timeline and consider tightening your policies."
- Not a button; purely informational.

##### D.4 Attention Required (`AttentionPanel.tsx`)

- Header: warning icon + "Attention required" + subtitle "Active security and infrastructure conditions"; a count pill when items exist; a green check icon when empty.
- Empty state: green banner "No active issues detected across your organization."
- Each item card shows: severity icon (critical = octagon, warning = triangle, info = info icon), title, optional numeric count badge, message text (title/message rendered through `DynamicText`, which auto-translates dynamic backend text for zh/de and otherwise shows original), and — only for mapped codes — an action link.
- Action link mapping (`getActionTarget`):
  - `NO_SERVERS`, `SERVERS_OFFLINE`, `SERVERS_DEGRADED`, `MONITOR_ONLY_SERVERS`, `AI_MODEL_FAILED`, `BEHAVIOR_MODEL_FAILED` → link **"Review servers / مراجعة السيرفرات"** → `/servers`.
  - `SURGE_DETECTED` → link **"Review policies / مراجعة السياسات"** → `/policies`.
  - Any other code → no link.
- Loading: a single skeleton card on first load.

##### D.5 Overview: Traffic, Risk & KPIs (`OverviewBlock` in `DashboardPage.tsx`)

- Main card:
  - Label: "Total requests · {rangeLabel}" (falls back to the selected range `range` if no data).
  - Top-right (when `notifications.unread > 0`): cyan pill link "{count} unread notification(s) →" → `/notifications`.
  - Big total number (`formatNumber(tr.total)`).
  - Horizontal stacked bar with up to 5 color segments proportional to `count / total`: Allowed (dark cyan `#0E7490`), Monitored (cyan), Challenged (indigo), Rate limited (amber), Blocked (rose). Code comment notes these are relative proportions and are not assumed to sum to total because `challenged` may overlap.
  - Five small segment cards with dot, label, count, and percentage.
  - Risk ring on the side: "Avg risk score / متوسط درجة الخطورة", value `avgScore.toFixed(1)` (clamped 0–100 for the ring) with caption "out of 100 / من 100". Shows "—" when score is null.
- KPI row (4 `StatCard`s):
  1. **Active bans / الحظر المؤقت النشط** — value `reputation.activeBans`; hint "{permanentBans} permanent · Org-wide".
  2. **Critical entries / سجلات حرجة** — value `reputation.criticalEntries`; hint "{newBansInRange} new bans in range · Org-wide".
  3. **Challenge pass rate / نسبة اجتياز التحدي** — value `(passed/total*100).toFixed(1)%`, or "—" when total is 0; hint "{passed} of {total} passed".
  4. **Servers online / السيرفرات المتصلة** — value `ONLINE / (ONLINE+DEGRADED+OFFLINE+PENDING+MAINTENANCE)`; hint "{degraded} degraded · {offline} offline · Org-wide".
- Error: if the summary request failed and there is no data, shows `ErrorState` with "Try again" (calls refresh).

##### D.6 Traffic Timeline (`TimelineChart.tsx`)

- Header: "Traffic timeline / المخطط الزمني للحركة", subtitle "{count} time buckets / {count} فترة زمنية".
- Six toggle chips (series legend): Total, Allowed, Blocked, Challenged, Rate limited, Monitored. Default active: **Total, Blocked, Challenged**; Allowed, Rate limited, Monitored are off. Clicking a chip toggles that series on/off (no API call; purely client-side).
- Chart: Recharts `AreaChart` with gradient fills; X-axis tick format is `HH:mm` for `1h`/`24h` and `dd MMM` for `7d`/`30d`; tooltip shows values per active series and an `Avg risk score` entry (shows "—" when that bucket's total is 0).
- Empty state: "No data points in this time range. / لا توجد نقاط بيانات في هذه الفترة الزمنية." when every bucket has `total === 0`.
- Error: `ErrorState` with retry when the request failed and no points exist.
- Loading: skeleton on first load; content dims while refreshing.

##### D.7 Top Sources (`TopPanel.tsx`)

- Header: "Top sources / أبرز المصادر" with list icon.
- Six tabs (segmented buttons) mapping `TopBy`: IPs (`ip`), Paths (`path`), Countries (`country`), ASN (`asn`), IP type (`ipType`), Stage (`stage`). Default comes from config `defaultTopBy` (default `ip`).
- Clicking a tab triggers an independent request `GET /dashboard/top?by={by}&range={range}&limit=10&serverId={serverId}` without reloading the whole summary. Loading dims the list; failure shows `ErrorState` with "Try again" which re-requests the same dimension.
- Each row: rank number, value (monospace) and optional label (e.g., resolved country/ASN name, via `DynamicText`), total count, `{blocked} blk` chip, "Avg {score}" and "Max {score}"; horizontal bar stacked by blocked (rose), challenged (indigo), other (cyan). A legend at the bottom explains Blocked / Challenged / Other.
- Limit of rows: the summary payload supplies up to the backend's top list (the tab switch requests limit 10). Code renders all items returned.
- Empty state: "No data for this breakdown. / لا توجد بيانات لهذا التصنيف."

##### D.8 Protected Servers (`ServersPanel.tsx`)

- Data source: `GET /dashboard/servers` (org-wide, not affected by the header server filter).
- Header: "Protected servers / السيرفرات المحمية" + "Org-wide / على مستوى المؤسسة" chip; subtitle "{degraded} degraded · {offline} offline"; link "View all servers → / عرض كل السيرفرات ←" → `/servers`.
- Shows at most **6** server rows (`list.slice(0, 6)`).
- Each row is clickable and navigates to `/servers`.
- Row contents:
  - Domain (LTR monospace), line "{mode} · checked {timeAgo(lastHealthCheckAt)}".
  - Badges: `GW` (gatewayReachable, check/X), `Origin` (originReachable, check/X), status badge with dot (`ONLINE` emerald, `DEGRADED` amber, `OFFLINE` rose, `PENDING` slate, `MAINTENANCE` indigo). Status label uses the `servers` namespace `status.*` keys.
  - Four metrics: **Safe capacity** (`safeRequestsPerSecond`, formatted via `formatRps`), **Avg latency** (`avgResponseTimeMs` ms or "—"), **Last hour** (`eventsLastHour` events and `/ {blockedLastHour} blocked`), **Load** (`currentLoadPercent`% with a bar colored emerald <60, amber ≥60, rose ≥85; bar absent when null).
  - Optional quality line: "Quality: {badge}" when `probeRecommendation` exists, using the shared `REC_META` metadata (`frontend/src/utils/serverMeta.ts`).
- States: skeleton rows on first load; empty "No servers added yet. / لم تتم إضافة أي سيرفرات بعد."; error state with retry; dimmed list while refreshing.

##### D.9 Geographic Distribution / Threat Map (`ThreatMap.tsx`)

- Header: "Geographic distribution / التوزيع الجغرافي للتهديدات", subtitle "Requests grouped by originating country".
- Top-right legend chips for threat levels Critical / High / Medium / Low with a count of how many displayed countries fall in each level.
- Country tiles (up to 8 from summary, sorted by total descending): 2-letter country code badge, colored dot, localized country name (via `Intl.DisplayNames`), total requests, block rate % and blocked count with a progress bar; tile colors reflect `threatLevel` (critical rose, high orange, medium amber, low emerald).
- Clicking a tile selects it (ring highlight) and updates the **"Country details / تفاصيل الدولة"** panel: country name + code, threat-level badge, Total requests, Blocked, Challenged, Block rate %. The highest-total country is selected by default; there is no API call on selection.
- Footer chips: "Unknown country: N requests", "Other countries: N requests", and "Showing top N countries".
- Empty state when there are no countries and no unknown/other totals. Error state with retry.

##### D.10 Recent Security Activity (`RecentActivityPanel.tsx`)

- Header: "Recent security activity / أحدث النشاط الأمني", subtitle "Latest 8 recorded security events"; link "View all events → / عرض كل الأحداث ←" → `/security-events`.
- Table columns: Source IP (IP + optional country-code chip), Request (method chip + path, truncated with tooltip), Server (domain), Decision (badge: ALLOW emerald, BLOCK rose, RATE_LIMIT amber, MONITOR cyan, CHALLENGE indigo) plus, when `challenged` is true, a small challenge-result icon: check (challengePassed true), X (false), or `?` (null) with a tooltip "Challenge passed/failed/Challenged"; Risk (numeric score); Reason (backend text via `DynamicText`, or "—"); Time (`timeAgo`).
- Rows are not clickable (no row-level navigation or detail drawer on the Dashboard).
- Empty state "No recent security events in this range. / لا توجد أحداث أمنية حديثة في هذه الفترة."; error state with retry; loading skeleton; dimmed table while refreshing.

##### D.11 Protection Status (`ProtectionStatusCard` in `ProtectionAndNotifications.tsx`)

- Header: "Protection status / حالة الحماية" with shield icon and link **"Manage → / إدارة ←"** → `/policies`.
- Three rows, each showing icon, label, and an Enabled (emerald, check) / Disabled (slate, X) badge:
  1. Security policy / السياسة الأمنية — `protection.policyConfigured`.
  2. AI anomaly detection / كشف الشذوذ بالذكاء الاصطناعي — `protection.aiAnomalyEnabled`.
  3. Surge detection / كشف الارتفاع المفاجئ — `protection.surgeDetectionEnabled`.
- When no protection object is present, all three display "Disabled".

##### D.12 Notifications Preview (`NotificationsPreviewCard` in `ProtectionAndNotifications.tsx`)

- Header: "Unread notifications / الإشعارات غير المقروءة" with bell icon and "Org-wide / على مستوى المؤسسة" chip; unread count pill when > 0; link **"View all → / عرض الكل ←"** → `/notifications`.
- List of latest notifications (`notifications.latest`): severity dot (severity ≥ 3 rose, = 2 amber, else cyan), title (`DynamicText`), monospace notification `type`, and `timeAgo(createdAt)`.
- Empty state: "No unread notifications. / لا توجد إشعارات غير مقروءة."
- Items in this preview are **not clickable** (no navigation or mark-as-read from the Dashboard).

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                                    | Location                                                           | Purpose                              | Behavior                                                                                                                                                                                                                                   | Conditions / States                                                                  |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| 1   | `1h` / `24h` / `7d` / `30d`                                                        | Dashboard header range group                                       | Change time range                    | Sets `range`; triggers refetch of `/dashboard/summary` with the new range and reloads the top list from the summary response. `aria-pressed` reflects active button.                                                                       | Active style ring; no explicit loading lock (request de-duplication via request id). |
| 2   | Server dropdown ("All servers / جميع السيرفرات" + each server domain)              | Header                                                             | Filter event-based metrics by server | Sets `serverId`; triggers summary refetch with `serverId`; shows the cyan explanatory banner when != all. Options come from `GET /dashboard/servers`.                                                                                      | Org-wide widgets (servers, reputation hints, notifications) do not change.           |
| 3   | **Settings / الإعدادات**                                                           | Header                                                             | Open dashboard settings modal        | Opens `DashboardSettingsModal`.                                                                                                                                                                                                            | Always enabled. Inside modal, editing is limited to OWNER/ADMIN.                     |
| 4   | **Refresh / تحديث**                                                                | Header                                                             | Manual refresh                       | Increments the fetch tick (ignored if a request is already in flight); refetches summary + servers; icon spins while loading.                                                                                                              | Disabled while summary, servers, or top is loading.                                  |
| 5   | **×** (close)                                                                      | Settings modal header                                              | Close modal without saving           | Calls `onClose`.                                                                                                                                                                                                                           | Disabled only in the sense that Escape/backdrop close is ignored while `saving`.     |
| 6   | **Move up** (↑) / **Move down** (↓)                                                | Settings modal widget list rows                                    | Reorder widget                       | Moves the widget one position; recomputes `order = index+1`.                                                                                                                                                                               | Disabled when read-only, first row (up) or last row (down).                          |
| 7   | **Show/Hide widget** (eye icon)                                                    | Settings modal widget list rows                                    | Toggle widget visibility             | Flips `visible`; hidden rows dim. Header shows visible/total count.                                                                                                                                                                        | Disabled when read-only.                                                             |
| 8   | **Reset to default / استعادة الافتراضي**                                           | Settings modal footer (left)                                       | Restore server-side default config   | Calls `DELETE /dashboard/config`; replaces config and resets range/topBy/serverId to returned defaults; closes modal.                                                                                                                      | Shown only for OWNER/ADMIN; disabled while saving; errors shown in modal error box.  |
| 9   | **Close / إغلاق**                                                                  | Settings modal footer                                              | Close modal                          | Calls `onClose`.                                                                                                                                                                                                                           | Disabled while saving.                                                               |
| 10  | **Save settings / حفظ الإعدادات**                                                  | Settings modal footer                                              | Persist config                       | Calls `PATCH /dashboard/config` with defaultRange, defaultTopBy, defaultServerId (null if empty), clamped refreshIntervalSec (15–3600, rounded, fallback 45), layout with orders. On success closes modal. On failure shows error message. | Shown only for OWNER/ADMIN; button shows loading spinner while saving.               |
| 11  | Action link **Review servers / مراجعة السيرفرات**                                  | Attention item card                                                | Navigate to Servers page             | `Link` → `/servers`.                                                                                                                                                                                                                       | Only for the listed attention codes.                                                 |
| 12  | Action link **Review policies / مراجعة السياسات**                                  | Attention item card                                                | Navigate to Policies page            | `Link` → `/policies`.                                                                                                                                                                                                                      | Only for `SURGE_DETECTED`.                                                           |
| 13  | Unread pill "{n} unread notifications →"                                           | Overview card top-right                                            | Navigate to Notifications            | `Link` → `/notifications`.                                                                                                                                                                                                                 | Only when unread > 0.                                                                |
| 14  | Series toggle chips (Total, Allowed, Blocked, Challenged, Rate limited, Monitored) | Timeline widget header                                             | Show/hide a chart series             | Toggles client-side series visibility.                                                                                                                                                                                                     | Active chips highlighted; no API call.                                               |
| 15  | Top dimension tabs (IPs, Paths, Countries, ASN, IP type, Stage)                    | Top sources header                                                 | Change ranking dimension             | Sets `topBy` and fetches `/dashboard/top` with the new `by`, current range, limit 10, and server filter.                                                                                                                                   | Old list dims; on error shows retry state.                                           |
| 16  | Top panel **Try again**                                                            | Top panel error state                                              | Retry top request                    | Re-fetches the current dimension (`retryTop`).                                                                                                                                                                                             | Only when error and no data.                                                         |
| 17  | **View all servers →** and each server row                                         | Protected servers widget                                           | Navigate to Servers                  | Link and row click → `/servers`.                                                                                                                                                                                                           | Max 6 rows shown.                                                                    |
| 18  | Country tile buttons                                                               | Threat map grid                                                    | Select a country                     | Sets selected country; detail panel updates.                                                                                                                                                                                               | Highest-total country selected by default.                                           |
| 19  | **View all events →**                                                              | Recent activity header                                             | Navigate to Security Events          | `Link` → `/security-events`.                                                                                                                                                                                                               | Always visible.                                                                      |
| 20  | **Manage →**                                                                       | Protection status header                                           | Navigate to Policies                 | `Link` → `/policies`.                                                                                                                                                                                                                      | Always visible.                                                                      |
| 21  | **View all →**                                                                     | Notifications preview header                                       | Navigate to Notifications            | `Link` → `/notifications`.                                                                                                                                                                                                                 | Always visible.                                                                      |
| 22  | **Try again** in any `ErrorState`                                                  | Overview / Timeline / Top / Servers / Threat map / Recent activity | Retry data fetch                     | Overview/Timeline/Servers/Activity/Threat map call `refresh`; Top calls `retryTop`.                                                                                                                                                        | Only when the relevant request failed and no data is available.                      |

#### F. Forms and Modals

##### F.1 Dashboard Settings Modal (`DashboardSettingsModal.tsx`)

- **Opened from:** Dashboard header → **Settings / الإعدادات**.
- **Presentation:** Portal modal, centered, max width `lg` (~32rem), max height 90dvh, header fixed, body scrollable, footer fixed. Backdrop click and `Escape` close it unless a save/reset is in progress. Body scroll is locked while open.
- **Access:** `canEdit = role === 'OWNER' || role === 'ADMIN'`. Analyzer (`ANALYST`) or other roles see a read-only note and all inputs disabled, with no Save/Reset buttons.
- **Read-only note:** "Read-only: Only Owners and Admins can modify dashboard settings."
- **Error box:** any save/reset error is shown as a rose banner at the top of the modal body with the parsed API error message.
- **Fields:**

| Field (EN / AR)                                                          | Type                          | Default / source                         | Options / constraints                                                     | Behavior                                                                                                                  |
| ------------------------------------------------------------------------ | ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Default time range / الفترة الزمنية الافتراضية                           | Select                        | `config.defaultRange` (initial `24h`)    | `1h`, `24h`, `7d`, `30d`                                                  | Saved as `defaultRange`; applied on next dashboard load (and immediately by reset).                                       |
| Default top dimension / تصنيف أبرز المصادر الافتراضي                     | Select                        | `config.defaultTopBy` (initial `ip`)     | IPs, Paths, Countries, ASN, IP type, Stage                                | Saved as `defaultTopBy`.                                                                                                  |
| Default server / السيرفر الافتراضي                                       | Select                        | `config.defaultServerId ?? ''`           | Empty = "All servers"; otherwise each server domain from the servers list | Saved as `defaultServerId` or `null`.                                                                                     |
| Auto-refresh interval (15–3600s) / فترة التحديث التلقائي (15–3600 ثانية) | Number input                  | `config.refreshIntervalSec` (initial 45) | min 15, max 3600                                                          | On save clamped to 15–3600 and rounded; empty/invalid becomes 45. Actual polling clamps the same way and defaults to 45s. |
| Widgets visibility & order / إظهار وترتيب الأقسام                        | Reorderable list of 8 widgets | `normalizeLayout(config.layout)`         | 8 fixed widget keys                                                       | Per-row number (1-based), up/down buttons, eye show/hide button; header shows visible/total.                              |

- **Widget list labels and keys:**
  1. `attention` — Attention required / حالات تحتاج انتباهك
  2. `overview` — Traffic, risk & KPIs / ملخص الحركة والمؤشرات
  3. `timeline` — Traffic timeline / المخطط الزمني للحركة
  4. `top` — Top sources / أبرز المصادر
  5. `servers` — Protected servers / السيرفرات المحمية
  6. `threat-map` — Geographic threat map / التوزيع الجغرافي للتهديدات
  7. `recent-activity` — Recent security activity / أحدث النشاط الأمني
  8. `notifications` — Protection & notifications / حالة الحماية والإشعارات
- **Layout normalization (`normalizeLayout`):** missing keys are added with `visible: true` and order by default index; the result is sorted by `order` (null/undefined order treated as 999).
- **Save sequence:** click → `saving=true` (spinner) → `PATCH /dashboard/config` → success: config updated in state, modal closes → failure: error banner with parsed message, modal stays open, `saving=false`.
- **Reset sequence:** click → `DELETE /dashboard/config` → success: returned defaults replace config, and range/topBy/serverId are reset to those defaults, modal closes → failure: error banner.
- **Close/Cancel:** footer Close button, header X, backdrop click, or Escape (all ignored while saving).

#### G. Filters, Tabs, Dropdowns, and Controls

| Control                          | Type               | Location               | What it controls                                                 | Details                                                                                                                                                               |
| -------------------------------- | ------------------ | ---------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Time range group                 | Segmented buttons  | Header                 | `range` for summary, timeline, top, and most event-based metrics | Initial value is `config.defaultRange` once config loads; before that `24h`. Changing range refetches summary + servers and resets top from the summary response.     |
| Server filter                    | Select dropdown    | Header                 | `serverId`                                                       | "all" or a server id. Applied to `/dashboard/summary` and `/dashboard/top`. Info banner appears when not "all".                                                       |
| Top dimension tabs               | Tab group          | Top sources widget     | `topBy`                                                          | Independent `/dashboard/top` request.                                                                                                                                 |
| Timeline series chips            | Toggle chips       | Timeline widget header | Visible area series                                              | Client-only.                                                                                                                                                          |
| Country tiles                    | Selectable buttons | Threat map widget      | Selected country detail                                          | Client-only.                                                                                                                                                          |
| Settings widget visibility/order | List controls      | Settings modal         | Dashboard layout                                                 | Saved via PATCH.                                                                                                                                                      |
| Dashboard auto-refresh           | Background timer   | Page-level hook        | Polling                                                          | Polls every `clamp(refreshIntervalSec, 15, 3600)` seconds (default 45s). Pauses when the browser tab is hidden (`document.hidden`) or a request is already in flight. |
| Language switcher                | Select             | Sidebar bottom         | UI language                                                      | Global; persists to localStorage.                                                                                                                                     |

#### H. Navigation and Destinations

| From (Dashboard element)                                                                                                                                            | Destination                                                                                                   | What the user finds there       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Attention item code `NO_SERVERS` / `SERVERS_OFFLINE` / `SERVERS_DEGRADED` / `MONITOR_ONLY_SERVERS` / `AI_MODEL_FAILED` / `BEHAVIOR_MODEL_FAILED` → "Review servers" | `/servers`                                                                                                    | Servers page (page 04).         |
| Attention item code `SURGE_DETECTED` → "Review policies"                                                                                                            | `/policies`                                                                                                   | Policies page (page 05).        |
| Overview unread-notification pill                                                                                                                                   | `/notifications`                                                                                              | Notifications page (page 11).   |
| Protected servers row click and "View all servers →"                                                                                                                | `/servers`                                                                                                    | Servers page (page 04).         |
| Recent activity "View all events →"                                                                                                                                 | `/security-events`                                                                                            | Security Events page (page 03). |
| Protection status "Manage →"                                                                                                                                        | `/policies`                                                                                                   | Policies page (page 05).        |
| Notifications preview "View all →"                                                                                                                                  | `/notifications`                                                                                              | Notifications page (page 11).   |
| Sidebar / Command Palette                                                                                                                                           | Any route in Section 2.2                                                                                      | See corresponding page.         |
| Header Settings button                                                                                                                                              | Modal (not a route)                                                                                           | Dashboard settings modal.       |
| Server row click in Servers widget                                                                                                                                  | `/servers` (no server id or filter is carried over — verified: it calls `navigate('/servers')` with no state) | Servers page.                   |

#### I. Data Displayed

All data comes from the frontend dashboard service (`frontend/src/services/dashboardService.ts`), which calls:

- `GET /dashboard/config` on page open (returns `defaultRange`, `defaultTopBy`, `defaultServerId`, `refreshIntervalSec`, `layout`, `isCustomized`, `updatedAt`).
- `GET /dashboard/summary?range&serverId&topBy` on load/refresh/range/server change (returns the full summary object).
- `GET /dashboard/servers` in parallel (org-wide server list + totals).
- `GET /dashboard/top?by&range&limit=10&serverId` only when the Top dimension is changed or retried.
- `PATCH /dashboard/config` and `DELETE /dashboard/config` from the settings modal.

| Displayed field                                           | Source field (response)                                                                                                                                                                                                                                                                                                           | Meaning per frontend implementation                                                                                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Total requests                                            | `traffic.total`                                                                                                                                                                                                                                                                                                                   | Count of requests in the selected range (and server filter).                                                                                                                                                       |
| Allowed / Monitored / Challenged / Rate limited / Blocked | `traffic.allowed` / `monitored` / `challenged` / `rateLimited` / `blocked`                                                                                                                                                                                                                                                        | Traffic decision buckets; percent = bucket/total (0% if total is 0).                                                                                                                                               |
| Avg risk score                                            | `risk.avgScore`                                                                                                                                                                                                                                                                                                                   | Average risk score, shown "out of 100". Ring clamps to 0–100.                                                                                                                                                      |
| Surge detected / surge count                              | `risk.surgeDetected`, `risk.surgeCount`                                                                                                                                                                                                                                                                                           | Drives the amber surge banner.                                                                                                                                                                                     |
| Active bans                                               | `reputation.activeBans`                                                                                                                                                                                                                                                                                                           | KPI; hint `permanentBans`.                                                                                                                                                                                         |
| Critical entries                                          | `reputation.criticalEntries`                                                                                                                                                                                                                                                                                                      | KPI; hint `newBansInRange`.                                                                                                                                                                                        |
| Challenge pass rate                                       | `challenges.passed`, `challenges.total`, `challenges.failed`                                                                                                                                                                                                                                                                      | KPI percentage and hint; also a progress bar in the unused `OverviewSection` variant.                                                                                                                              |
| Servers online                                            | `servers.ONLINE`, `DEGRADED`, `OFFLINE`, `PENDING`, `MAINTENANCE`                                                                                                                                                                                                                                                                 | KPI `ONLINE/total`.                                                                                                                                                                                                |
| Timeline points                                           | `timeline[]` with `time`, `total`, `allowed`, `blocked`, `challenged`, `rateLimited`, `monitored`, `avgRiskScore`                                                                                                                                                                                                                 | Chart series and tooltip.                                                                                                                                                                                          |
| Top items                                                 | `top[]` with `value`, `label`, `total`, `blocked`, `challenged`, `avgRiskScore`, `maxRiskScore`                                                                                                                                                                                                                                   | Bar list; bar segments blocked/challenged/other.                                                                                                                                                                   |
| Server summary rows                                       | `dashboard/servers` `servers[]` (domain, mode, status, dnsVerified, gatewayReachable, originReachable, avgResponseTimeMs, currentLoadPercent, maxRequestsPerSecond, safeRequestsPerSecond, p95ResponseTimeMs, probeRecommendation, probeConfidence, lastProbeAt, eventsLastHour, blockedLastHour, lastHealthCheckAt, lastEventAt) | The widget displays the subset listed in D.8. `dnsVerified`, `maxRequestsPerSecond`, `p95ResponseTimeMs`, `probeConfidence`, `lastProbeAt`, `lastEventAt` are present in the payload but not shown in this widget. |
| Threat map countries                                      | `threatMap.countries[]` (`code`, `total`, `blocked`, `challenged`, `blockRate`, `threatLevel`), `unknownCountryTotal`, `otherCountryTotal`                                                                                                                                                                                        | Tiles, legend counts, detail panel, footer chips. `threatLevel` is supplied by the backend; the frontend does not compute it.                                                                                      |
| Recent activity                                           | `recentActivity[]` (`id`, `at`, `serverDomain`, `ip`, `path`, `method`, `decision`, `riskScore`, `countryCode`, `challenged`, `challengePassed`, `reason`)                                                                                                                                                                        | Table rows.                                                                                                                                                                                                        |
| Protection                                                | `protection.policyConfigured`, `aiAnomalyEnabled`, `surgeDetectionEnabled`                                                                                                                                                                                                                                                        | Enabled/Disabled rows.                                                                                                                                                                                             |
| Notifications preview                                     | `notifications.unread`, `notifications.latest[]` (`id`, `type`, `title`, `severity`, `createdAt`)                                                                                                                                                                                                                                 | Preview list and unread pill.                                                                                                                                                                                      |
| Attention items                                           | `attention[]` (`code`, `severity`, `title`, `message`, `count?`)                                                                                                                                                                                                                                                                  | Alert cards and optional action link.                                                                                                                                                                              |
| Last updated                                              | `generatedAt`                                                                                                                                                                                                                                                                                                                     | Converted to local time in the header subtitle.                                                                                                                                                                    |

#### J. Settings

| Setting                        | Exact location                                 | How to change                                | Effect                                                                                  |
| ------------------------------ | ---------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------- |
| Default time range             | Dashboard → Settings → first field             | Select `1h`/`24h`/`7d`/`30d` → Save settings | Persisted via `PATCH /dashboard/config`; used as the initial range on subsequent loads. |
| Default top dimension          | Dashboard → Settings → second field            | Select dimension → Save                      | Persisted; used as the initial Top tab (and requested in summary).                      |
| Default server                 | Dashboard → Settings → third field             | Select "All servers" or a server → Save      | Persisted; used as the initial server filter.                                           |
| Auto-refresh interval          | Dashboard → Settings → fourth field            | Enter 15–3600 seconds → Save                 | Persisted; controls the polling interval (clamped 15–3600, default 45s).                |
| Widget visibility & order      | Dashboard → Settings → widget list             | Up/down and eye buttons → Save               | Persisted layout; the page renders only visible widgets in order.                       |
| Reset all dashboard settings   | Dashboard → Settings footer → Reset to default | Click (OWNER/ADMIN)                          | Calls `DELETE /dashboard/config`; all settings and layout return to defaults.           |
| Time range (session filter)    | Dashboard header range group                   | Click a range button                         | Session-only filter; does not change saved default.                                     |
| Server filter (session filter) | Dashboard header server dropdown               | Select a server                              | Session-only filter; does not change saved default.                                     |
| Top dimension (session filter) | Top sources tabs                               | Click a tab                                  | Session-only selection; does not change saved default.                                  |

#### K. Conditional and Hidden Functionality

- **Read-only settings modal:** for any role other than OWNER/ADMIN, an amber read-only note is shown, all inputs/reorder/hide buttons are disabled, and Save/Reset are hidden (Close remains).
- **Server filter banner:** only when a specific server is selected.
- **Unread notification pill:** only when `notifications.unread > 0`.
- **Unread count in notifications preview:** only when > 0.
- **Surge banner:** only when `risk.surgeDetected`.
- **Attention action links:** only for the specific mapped codes listed in D.4.
- **Attention count badge:** only when items exist; count pill hidden when the list is empty (green all-clear shown instead).
- **Challenge pass-rate "—":** when `challenges.total === 0`.
- **Risk ring blank/—:** when score is null or loading.
- **Server widget quality badge:** only when `probeRecommendation` is present.
- **Server widget load bar:** only when `currentLoadPercent !== null`.
- **Country detail panel:** only when there is at least one country; default selection is the highest-total country.
- **Top-limit note:** only when countries exist.
- **Error states:** only when an error exists and no data has been loaded yet for that widget; if stale data exists, the widget keeps showing the stale data and no error banner is shown (the hook stores the error, but the widgets' `ErrorState` branch requires `!data`).
- **Widget visibility:** any widget hidden via settings is not rendered at all.
- **`OverviewSection.tsx` default export:** an older/alternate layout component exists in the folder with hard-coded English labels ("Total requests", "Allowed", etc., plus Servers/Reputation/Challenges cards). It is **not imported or rendered** by `DashboardPage.tsx`; only its named export `SurgeBanner` is used. Do not describe its cards as part of the live Dashboard.

#### L. States

| State                  | Where                 | What it looks like / behavior                                                                                                                                                                                                                                                                                                            |
| ---------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial load           | Whole page            | Config is fetched first; until config resolves no summary/servers fetch runs. Widgets show skeleton placeholders (attention skeleton card; overview skeleton values and ring skeleton; 5 top-row skeletons; timeline skeleton; server skeletons; 8 threat-map tile skeletons; 4 activity skeletons; protection/notifications skeletons). |
| Refreshing with data   | Widgets               | Existing content stays visible at reduced opacity (`loading && data`), KPI/stat cards keep values; Header Refresh icon spins.                                                                                                                                                                                                            |
| Auto-refresh           | Page                  | Every clamped interval seconds when tab is visible and no request is in flight.                                                                                                                                                                                                                                                          |
| Empty (no issues)      | Attention             | Green banner "No active issues detected across your organization."                                                                                                                                                                                                                                                                       |
| Empty traffic timeline | Timeline              | Empty state "No data points in this time range." when all buckets total 0.                                                                                                                                                                                                                                                               |
| Empty top list         | Top                   | "No data for this breakdown."                                                                                                                                                                                                                                                                                                            |
| Empty servers          | Servers widget        | "No servers added yet."                                                                                                                                                                                                                                                                                                                  |
| Empty threat map       | Threat map            | "No geographical data available."                                                                                                                                                                                                                                                                                                        |
| Empty recent activity  | Recent activity       | "No recent security events in this range."                                                                                                                                                                                                                                                                                               |
| Empty notifications    | Notifications preview | "No unread notifications."                                                                                                                                                                                                                                                                                                               |
| Success                | —                     | Data rendered; header subtitle shows "Updated {time} · refreshes every {sec}s".                                                                                                                                                                                                                                                          |
| Error, no data         | Each widget           | `ErrorState` with "Something went wrong", the parsed error message, and "Try again" where wired.                                                                                                                                                                                                                                         |
| Error with stale data  | Widgets               | Stale data remains displayed; no visible error banner in the widget.                                                                                                                                                                                                                                                                     |
| Forbidden (403)        | Whole page            | If `GET /dashboard/config`, `/dashboard/summary`, or `/dashboard/servers` returns 403 (`forbidden`), the page replaces its body with a lock empty state: title "You don't have access to the dashboard", description "The dashboard is available to Owners, Admins and Analysts. Ask an Owner to change your role."                      |
| 404 on summary         | Overview              | Summary data is cleared to null and the error message is shown in the overview's error state (if no data).                                                                                                                                                                                                                               |
| Disabled (Refresh)     | Header                | Refresh button disabled while any of summary/servers/top is loading.                                                                                                                                                                                                                                                                     |
| Saving (settings)      | Modal                 | Save/Reset buttons show loading, Escape/backdrop close ignored until done.                                                                                                                                                                                                                                                               |
| Read-only (settings)   | Modal                 | Inputs disabled; warning note; no Save/Reset.                                                                                                                                                                                                                                                                                            |

#### M. Common Questions (FAQ)

**Q: How do I change the time period shown on the dashboard?**
A: Use the segmented buttons `1h`, `24h`, `7d`, `30d` in the Dashboard header (next to the server dropdown). Clicking one reloads the summary for that range. To change the default range used when you open the Dashboard, go to Dashboard header → **Settings** → **Default time range** → choose → **Save settings** (Owner/Admin only).

**Q: How do I filter the dashboard to one server?**
A: Use the **server dropdown** in the Dashboard header ("All servers" by default) and pick a server domain. A cyan banner will confirm that the filter applies to event-based metrics only; Servers, Reputation, and Notifications remain organization-wide. The list of servers comes from the protected servers data.

**Q: Why can't I edit Dashboard settings?**
A: Only users with the OWNER or ADMIN role can change settings. Other roles (e.g., ANALYST) see a read-only note and disabled inputs, and the Save/Reset buttons are not shown. If `GET /dashboard/config` itself returns 403, the whole page shows the "You don't have access to the dashboard" message.

**Q: How do I hide a dashboard section or change the order of sections?**
A: Dashboard header → **Settings** → **Widgets visibility & order**. Use the up/down arrows to reorder and the eye icon to hide/show a widget, then **Save settings**. Changes persist for the user/organization's dashboard config and take effect immediately after closing the modal.

**Q: What does "Reset to default" do?**
A: It calls the backend reset for the dashboard config (`DELETE /dashboard/config`) and restores default range, default top dimension, default server, refresh interval, and widget layout. It is available only to Owners/Admins in the Settings modal footer.

**Q: How often does the dashboard refresh automatically?**
A: Every `refreshIntervalSec` seconds (default 45s), clamped between 15 and 3600 seconds. Polling pauses when the browser tab is hidden or a request is still in flight. The current interval is shown in the header subtitle.

**Q: Why does the dashboard stop refreshing when I switch tabs?**
A: The polling timer checks `document.hidden` and skips refreshes while the tab is not visible (verified in `useDashboardData.ts`). It resumes when the tab is visible again on the next interval tick.

**Q: What does the "Attention required" card mean, and where do its links go?**
A: It lists active security/infrastructure conditions returned by the backend (`summary.attention`). Only specific codes have action links: server/AI/behavior-model issues link to **Servers** (`/servers`), and `SURGE_DETECTED` links to **Policies** (`/policies`). Other codes show text only.

**Q: Where do I go to fix an offline server shown in "Attention required"?**
A: Click **"Review servers" / "مراجعة السيرفرات"** in the attention item, or navigate to **Servers** from the sidebar, or click any row in the **Protected servers** widget (all navigate to `/servers`).

**Q: What do the five colors in the traffic bar and segment cards mean?**
A: They are the traffic decision buckets: Allowed (dark cyan), Monitored (cyan), Challenged (indigo), Rate limited (amber), Blocked (rose). Each card shows the count and its percentage of total requests.

**Q: Is the "Avg risk score" out of 10 or 100?**
A: Out of 100, as displayed under the ring ("out of 100 / من 100"). It shows one decimal place.

**Q: What does "Org-wide / على مستوى المؤسسة" mean on some cards?**
A: Those cards are not affected by the header server filter. This is shown on the Protected servers widget, notifications preview, and in the KPI hints.

**Q: How do I see the latest security events in detail?**
A: The **Recent security activity** widget shows the latest 8 events with source IP, request, server, decision, risk, reason, and time. Click **"View all events →"** (or use sidebar → Security Events) to open the full Security Events page at `/security-events`. Rows in the dashboard widget are not clickable.

**Q: How do I open notifications from the dashboard?**
A: Click the unread notification pill in the overview card, the **"View all →"** link in the Notifications preview card, or the bell icon in the sidebar (navigates to `/notifications`).

**Q: Where do I enable or disable AI anomaly detection / surge detection?**
A: The Dashboard only **displays** the current state in **Protection status**. Click **"Manage →"** to go to the Policies page (`/policies`), where policies are configured. The Dashboard has no toggles for these.

**Q: What is the difference between "Traffic timeline" and "Top sources"?**
A: The Timeline is a stacked area chart over time buckets with toggleable series (Total, Allowed, Blocked, Challenged, Rate limited, Monitored). Top sources is a ranked bar list for a chosen dimension (IPs, Paths, Countries, ASN, IP type, Stage) with total, blocked, average risk, max risk, and a blocked/challenged/other bar.

**Q: What is the geographic widget showing, and can I click a country?**
A: It shows the top countries by request total with a threat level (Critical/High/Medium/Low supplied by the backend), block rate, and blocked count, plus unknown/other totals. Click any country tile to view its details panel (total, blocked, challenged, block rate). No navigation occurs.

**Q: Why does the Top sources list reload when I click a tab?**
A: Clicking a tab triggers a separate `GET /dashboard/top` request for that dimension (`by`) with the current range, limit 10, and server filter, instead of reloading the whole dashboard summary.

**Q: Why is the Refresh button disabled?**
A: It is disabled while the summary, servers, or top request is in flight.

**Q: Why does a card show "—" instead of a number?**
A: Examples verified in the code: Challenge pass rate shows "—" when there are no challenges (`total === 0`); the risk score shows "—" when no score is available; server latency shows "—" when `avgResponseTimeMs` is null.

**Q: What happens if I select a server and then hide the server banner?**
A: The banner is not dismissible; select **"All servers"** in the dropdown to remove it.

**Q: Where is the settings for how many servers appear in the "Protected servers" widget?**
A: There is no such setting. The widget always limits the list to the first 6 servers and links to the full Servers page.

#### N. Common Errors and Troubleshooting

| Error / situation                 | Cause per frontend code                                                                                                                                      | What the user sees                                                                                                                                                                                                                        | Recovery                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| No access (403)                   | `GET /dashboard/config`, `/dashboard/summary`, or `/dashboard/servers` returned HTTP 403                                                                     | Full-page lock state: "You don't have access to the dashboard" + explanation that the dashboard is available to Owners, Admins and Analysts                                                                                               | Ask an Owner to change the role; the message states this.                                                                   |
| 404 on summary                    | Summary endpoint returned 404                                                                                                                                | Summary data cleared; the overview section shows its ErrorState                                                                                                                                                                           | Use "Try again" (refresh) or check range/server selection.                                                                  |
| Network failure                   | No HTTP response from API                                                                                                                                    | Widget `ErrorState` shows the parsed message "Could not connect to the server, check your connection and try again" (Arabic: "تعذر الاتصال بالسيرفر، تأكد من الاتصال وحاول مرة أخرى") when no data; otherwise stale data is kept silently | Check connection, then use Refresh or "Try again".                                                                          |
| Timeout                           | Request aborted with `ECONNABORTED`                                                                                                                          | Message "Request timed out, the server was slow to respond" (Arabic: "انتهت مهلة الطلب، السيرفر تأخر في الرد")                                                                                                                            | Retry.                                                                                                                      |
| Any other API error               | Backend `message` field in the error payload; fallback "An unexpected error occurred, please try again" (Arabic default: "حدث خطأ غير متوقع، حاول مرة أخرى") | Shown in the widget `ErrorState` or in the Settings modal error box                                                                                                                                                                       | Retry; in settings, correct the input / try again.                                                                          |
| Settings save fails               | `PATCH /dashboard/config` rejects (e.g., validation error or permission)                                                                                     | Red error banner inside the Settings modal with the parsed message; modal remains open                                                                                                                                                    | Adjust values and save again, or Close.                                                                                     |
| Settings reset fails              | `DELETE /dashboard/config` rejects                                                                                                                           | Red error banner inside the modal                                                                                                                                                                                                         | Retry or Close.                                                                                                             |
| Top dimension request fails       | `GET /dashboard/top` rejects                                                                                                                                 | Top panel shows ErrorState with "Try again" (old data cleared? No — top panel displays error only if `!section.data`; otherwise old list is kept dimmed)                                                                                  | Click "Try again" or switch tab.                                                                                            |
| Dashboard config request fails    | `GET /dashboard/config` rejects (non-403)                                                                                                                    | Page still loads with built-in defaults (`24h`, `ip`, all servers, 45s refresh, default widget order/visibility) and no error is displayed for config failure (verified: catch only sets forbidden on 403 and marks configReady)          | Reload later; settings modal receives `config = null` and shows the initial local defaults but Save may still be attempted. |
| Server widget shows fewer servers | Only first 6 rendered                                                                                                                                        | The remaining servers are not shown in the widget                                                                                                                                                                                         | Click "View all servers →" to open `/servers`.                                                                              |

#### O. Related Pages

- **Servers (`/servers`, Page 04)** — linked from Attention server-related items, Protected servers rows, and "View all servers →". The dashboard shows a read-only summary (status, reachability, capacity, latency, load, last-hour events).
- **Policies (`/policies`, Page 05)** — linked from "Manage →" in Protection status and the `SURGE_DETECTED` attention action. The dashboard only shows whether security policy, AI anomaly detection, and surge detection are enabled.
- **Security Events (`/security-events`, Page 03)** — linked from "View all events →" in Recent security activity.
- **Notifications (`/notifications`, Page 11)** — linked from the unread pill, Notifications preview "View all →", and the sidebar bell.
- **Top sources stages** relate conceptually to Security Events' decision stages; the Dashboard itself does not deep-link a top item to filtered events (no row click handler).

#### P. Implementation Notes and Confidence

- **Verified:** Dashboard route `/dashboard`, role behavior (`OWNER`/`ADMIN` edit; others read-only; 403 full-page lock), widget order/visibility config, polling interval, server filter semantics (event-based metrics only), all widget contents and links, all API endpoints called by the frontend, and all labels listed above.
- **Verified discrepancy / dead code:** `OverviewSection.tsx` contains a default-export `OverviewSection` component that is never imported by `DashboardPage.tsx`; only `SurgeBanner` is imported. Its hard-coded English traffic/security cards are not part of the current page. Do not treat them as live UI.
- **Verified empty-state behavior nuance:** when a refresh fails but previous data exists, widgets keep displaying the stale data and do not show an error banner (the error branch requires `!data`).
- **Partially Verified:** the exact backend computation/meaning of `attention[].code` values, `threatLevel` classification, `blockRate`, `safeRequestsPerSecond`, and `probeRecommendation` metadata are not defined in the frontend beyond how they are displayed (the frontend maps codes/levels to styles and links; it does not compute them). This document deliberately does not invent those definitions.
- **Partially Verified:** the dashboard config failure path (`GET /dashboard/config` error other than 403) silently falls back to defaults; whether the Save button can work from the modal in that state is not explicitly handled in the frontend (the modal opens with local defaults; `config` prop is null so the sync effect does not run).
- **Screenshots vs implementation:** the screenshots cover Attention, Overview, Timeline, Top sources, Recent activity, Protection, and Notifications. The **Protected servers** and **Threat map** widgets exist in the default layout/implementation but were not visible in the supplied screenshots; they are documented from source. The default layout places servers and threat-map between Top sources and Recent activity (per `DEFAULT_WIDGET_ORDER`), which is consistent with the screenshots not showing them in the visible viewport portions.
- **Not present on this page:** live traffic table, event detail drawer, report generation, server creation, and policy editing. Only navigation links to those areas exist.

---

### Page 02 — Live Traffic / الترافيك الحي

#### A. Purpose

**No functional Live Traffic page exists in the audited frontend.** The file `frontend/src/pages/LiveTrafficPage.tsx` is a **0-byte empty file**. There is no UI, no route, and no navigation entry for live traffic.

#### B. Page Location

- **Root component:** `frontend/src/pages/LiveTrafficPage.tsx` — exists but is **empty (0 bytes)**.
- **Dedicated folder:** none. There is no `frontend/src/pages/live-traffic/` or `frontend/src/pages/liveTraffic/` folder.
- **Related shared file:** `frontend/src/components/TrafficChart.tsx` — also **0 bytes (empty)**. It is not imported anywhere.
- **Router status:** In `frontend/src/router/AppRouter.tsx`, the import and the route for the Live Traffic page are **commented out**:
  - `// import LiveTrafficPage from '../pages/LiveTrafficPage'`
  - `// <Route path="/live-traffic" element={guard(<LiveTrafficPage />)} />`
- **Sidebar / Command Palette:** no entry (not present in `frontend/src/router/navConfig.ts`).

#### C. Layout and Visual Structure

Not present. No screenshot of a Live Traffic page was supplied, and no component renders one.

#### D. Sections

None implemented. The following requested items are **not present** in the frontend:

- Traffic stream / traffic table — not present.
- Traffic counters — not present.
- Search, filters, time controls, sorting, pagination/infinite loading — not present.
- Row interactions, expandable traffic details, request details — not present.
- Refresh/pause controls — not present.
- Empty/loading/error states — not present.
- Navigation from traffic records — not present.

#### E. Buttons and Actions

None.

#### F. Forms and Modals

None.

#### G. Filters, Tabs, Dropdowns, and Controls

None.

#### H. Navigation and Destinations

No route or link leads to a Live Traffic page. Attempting to open `/live-traffic` manually falls through to the router's catch-all and redirects to `/dashboard` (verified in `AppRouter.tsx`: `<Route path="*" element={<Navigate to="/dashboard" replace />} />`).

#### I. Data Displayed

None. No service module named for live traffic exists in the frontend; `frontend/src/services/eventsService.ts` is consumed by the Security Events page, not by a live-traffic page.

#### J. Settings

None.

#### K. Conditional and Hidden Functionality

None. The only related artifact is the empty placeholder file and the commented-out route/import. The comment in `frontend/src/components/EventsTable.tsx` says the table is "reusable in Dashboard/LiveTraffic later", confirming the page was planned but not implemented.

#### L. States

Not applicable — no component exists.

#### M. Common Questions (FAQ)

**Q: Where is the Live Traffic page?**
A: There is no Live Traffic page in the current dashboard. The placeholder file is empty and no route or sidebar link is registered. To inspect live/recent traffic, use **Security Events** (`/security-events`, Page 03), which lists every inspected request and has an optional **Live** auto-refresh toggle (10 seconds) plus real-time refresh on incoming security-event socket events.

**Q: Why can't I find "Live Traffic" in the sidebar?**
A: It is not listed in `navConfig.ts` and its route is commented out in `AppRouter.tsx`.

**Q: Does `/live-traffic` open anything?**
A: No. The route is not registered; unknown paths redirect to `/dashboard`.

#### N. Common Errors and Troubleshooting

No page-specific error states exist because the page is not implemented. Navigating to `/live-traffic` results in a redirect to `/dashboard` (catch-all route).

#### O. Related Pages

- **Security Events (`/security-events`, Page 03)** — the implemented request-level event log with live refresh. If a user asks "where can I see live traffic / requests in real time", point them to Security Events and its **Live** toggle.

#### P. Implementation Notes and Confidence

- **Verified:** `LiveTrafficPage.tsx` is 0 bytes; `TrafficChart.tsx` is 0 bytes; no folder under `pages/`; no nav entry; route and import commented out in `AppRouter.tsx`; no references to `LiveTraffic` anywhere under `frontend/src/pages/` or `frontend/src/components/` (other than the commented route in the router).
- **Verified:** No screenshot of this page was supplied.
- **Unverified:** any future intended design of the page; it is not implemented and must not be described as working.

---

### Page 03 — Security Events / الأحداث الأمنية

#### A. Purpose

The Security Events page is the request-level security log. It lists every request inspected by the Gateway with its decision, risk score, challenge status, and summary reason. Users can filter by decision, search text, server, HTTP method, IP type, challenge flag, risk range, date range, and (via deep link) a reputation entry; sort and paginate; open an event detail drawer showing technical request/network/detection data, raw signal JSON, and the linked reputation entry; and optionally enable a "Live" mode that polls every 10 seconds and reacts to incoming socket security events.

#### B. Page Location

- **Root component:** `frontend/src/pages/SecurityEventsPage.tsx`
- **Dedicated folder:** `frontend/src/pages/events/`
  - `EventDrawer.tsx` — event details side drawer.
- **Shared components used:**
  - `frontend/src/components/EventsTable.tsx` — event table (columns, sorting, loading skeleton, empty state).
  - `frontend/src/components/RiskGauge.tsx` — risk bar (table) and ring (drawer).
  - `frontend/src/components/DynamicText.tsx` — auto-translated dynamic reason text.
  - `frontend/src/components/ui/kit.tsx` — PageShell, PageHeader, Card, Button, TextInput, SelectInput, Field, Toggle, Badge, DecisionBadge, PaginationBar, EmptyState, ErrorState, Skeleton, KeyValue, Drawer.
  - `frontend/src/components/ui/Toast.tsx` — toast notifications.
- **Directly imported frontend modules:** `frontend/src/services/eventsService.ts`, `frontend/src/services/serversService.ts` (`listServers`), `frontend/src/services/apiError.ts`, `frontend/src/hooks/useDebounce.ts`, `frontend/src/utils/format.ts`.
- **Screenshot:** one Arabic RTL screenshot supplied (shows the stats bar, decision tabs, filter row, empty table, Live toggle off, Refresh).

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — icon `ShieldAlert`; title "Security Events / الأحداث الأمنية"; subtitle "Every request the Gateway inspected, with the decision and the reasons behind it." Action area (left in RTL): a **Live** control (status dot + radio icon + label + toggle switch) and a **Refresh / تحديث** button with refresh icon.
2. **Stats card** (4-column grid on large screens): Total events, Average risk (with colored risk bar), Blocked, Challenged.
3. **Decision tabs**: horizontal pill row — All, Allow, Monitor, Rate limit, Challenge, Block (each with colored dot).
4. **Filter card**: search input (with icon), server dropdown, **More / المزيد** button, and a **Clear / مسح** button that appears when any filter is active. When "More" is toggled, an advanced filter grid expands below.
5. **Events table card**: sortable headers, rows, empty state, pagination bar.
6. **Event details drawer** (hidden until a row is clicked).

The screenshot shows the empty state: stats `0 / 0.0 / 0 / 0`, tabs "الكل، سماح، مراقبة، تقييد المعدل، تحدٍّ، حظر", search placeholder "ابحث في IP أو المسار أو User Agent أو معرّف الطلب أو السبب…", server filter "كل السيرفرات", "المزيد", table headers الوقت، IP، الطلب، السيرفر، الخطورة، القرار، التحدي, empty title "لا توجد أحداث أمنية" and description "لا شيء يطابق الفلاتر الحالية. تظهر الأحداث هنا بمجرد أن تبدأ البوابة بمعالجة الحركة."

#### D. Sections

##### D.1 Page Header Actions

- **Live control**: label "Live / مباشر", status dot (emerald with pulse ring when on, slate when off), radio icon, and a `Toggle`. Label text is "Live" with an accessible label "Auto refresh every 10 seconds". Default: **off**.
- **Refresh button**: calls the non-silent `load()`. Shows spinner when `loading && events.length > 0`.

##### D.2 Stats Bar

Each metric is a `Metric` cell with icon, uppercase label, value, optional hint/bar, and skeleton on first load:

- **Total events / إجمالي الأحداث** — `summary.totalEvents`; hint "All time / كل الفترات" when no filters are active, or "Matching current filters / مطابقة للفلاتر الحالية" when any filter is active.
- **Average risk / متوسط الخطورة** — `summary.averageRiskScore.toFixed(1)` plus a risk bar colored: ≥80 rose, ≥60 orange, ≥31 amber, else emerald.
- **Blocked / المحظور** — `counts.block` (from a separate `GET /events?decision=BLOCK&limit=1` request using the base filters); hint "{pct}% of events" when a count exists, no decision filter is active, and total > 0. Shows a skeleton while the count is `null`; shows `0`-like formatted value once loaded.
- **Challenged / الخاضع للتحدي** — `counts.challenge` (separate `decision=CHALLENGE&limit=1` request); same percentage-hint rule.

##### D.3 Decision Tabs

`DECISION_TABS`: All (`''`), ALLOW, MONITOR, RATE_LIMIT, CHALLENGE, BLOCK. Clicking sets the `decision` filter and resets the page to 1. Active tab is highlighted cyan. All six tabs are rendered, including **Monitor**.

> **Partially Verified / possible backend mismatch:** `frontend/src/services/eventsService.ts` comments state that the backend zod schema does not accept `MONITOR` as a `decision` filter (the TypeScript type is `Exclude<Decision, 'MONITOR'>`), yet the Monitor tab is rendered and sends `decision=MONITOR`. The frontend has no local guard; the resulting behavior depends on the backend response.

##### D.4 Filters Card

- **Search** (`filters.search`): TextInput with search icon; placeholder "Search IP, path, user agent, request ID, reason…". Debounced 400 ms (`useDebounce` default). Any change resets page to 1.
- **Server** (`filters.serverId`): SelectInput with "All servers" plus the server list loaded from `listServers({ limit: 100, sortBy: 'domain', sortOrder: 'asc' })`. If that request fails, the dropdown silently remains "All servers" only (the page still works).
- **More / المزيد** button: toggles the advanced filter grid; button style turns primary when open.
- **Clear / مسح** button: only visible when `hasActiveFilters` (any filter field non-empty); resets all filters, resets page to 1, and clears URL search params.
- **Advanced filters** (visible only when `showAdvanced`):
  - **Method / الطريقة**: select — Any, GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD.
  - **IP type / نوع IP**: select — Any, Residential, Mobile, Datacenter, VPN / Proxy, Tor, Unknown.
  - **Challenge / التحدي**: select — Any, Challenged (`true`), Not challenged (`false`).
  - **Min risk / أدنى خطورة** and **Max risk / أعلى خطورة**: number inputs (0–100), debounced 400 ms. A non-empty value that is not a finite number in 0–100 is flagged invalid and shows the inline error "0–100 / `filters.range`"; invalid values are omitted from the request.
  - **From / من** and **To / إلى**: `datetime-local` inputs, converted to ISO UTC strings via `localInputToIso` and sent as `startDate`/`endDate`.
  - **Reputation filter badge**: shown only when `filters.reputationEntryId` is non-empty — a cyan Badge "Filtered by reputation entry / مفلتر حسب سجل السمعة" with an X button that removes the filter.
- Filters can be pre-populated from URL search params on initial load: `?ip=<text>` fills the search box, `?entry=<reputationEntryId>` sets the reputation filter. (Used by links from other pages, e.g. the Reputation page.)

##### D.5 Events Table (`EventsTable.tsx`)

Columns (8): Time, IP, Request, Server, Risk, Decision, Challenge, and a trailing chevron column.

- **Sortable headers:** Time (`createdAt`), IP (`ipAddress`), Risk (`riskScore`), Decision (`decision`). Clicking the active field toggles asc/desc; clicking a new field sets `ipAddress` → asc, all others → desc; page resets to 1. Non-sortable headers: Request, Server, Challenge.
- **Time cell:** relative time (`timeAgo`) plus absolute date/time (`formatDateTime`) below.
- **IP cell:** IP address (LTR monospace) and a second line `{countryCode} · {ipType label}` or "—".
- **Request cell:** HTTP method color-coded (GET emerald, POST cyan, PUT/PATCH amber, DELETE rose, else slate) + path truncated to 36 chars (full path in tooltip); if `reasonSummary` exists, a second truncated line via `DynamicText` with full text tooltip.
- **Server cell:** `server.domain` or "—".
- **Risk cell:** `RiskGauge` bar — score clamped 0–100 rounded; color thresholds: ≤30 emerald ("Low"), ≤60 amber ("Medium"), ≤80 orange ("High"), >80 rose ("Critical"); numeric value shown at the end.
- **Decision cell:** `DecisionBadge` (`ALLOW` emerald, `MONITOR` cyan, `RATE_LIMIT` amber, `CHALLENGE` indigo, `BLOCK` rose; label from `events.decision.*`).
- **Challenge cell:** "—" if not challenged; **Passed** (emerald) if `challengePassed === true`; **Failed** (rose) if false; **Pending** (amber) if null.
- **Row click:** opens the Event Drawer for that event (cursor pointer, hover highlight, chevron).
- **Loading:** 8 skeleton rows on first load (`loading && events.length === 0`); existing rows dim while loading.
- **Empty state:** icon `ShieldQuestion`, title "No security events found", description "Nothing matches the current filters. Events appear here once the Gateway starts processing traffic." If filters are active, an action button **Clear filters / مسح الفلاتر** is shown.
- **Pagination:** `PaginationBar` rendered when `pagination.total > 0 || loading`. Shows "Showing X–Y of N", page-size select (10/20/50/100, default 20), Previous/Next buttons, "Page X / Y". Disabled while loading. Changing page size resets to page 1.

##### D.6 Event Details Drawer (`EventDrawer.tsx`)

Opened by clicking a table row. Uses the shared `Drawer` (right side, max-w-xl, overlay close via backdrop/Escape/X). Title "Event details / تفاصيل الحدث"; subtitle is the event date/time (`formatDateTime`).

On open, the drawer immediately renders the row's event data while it requests `GET /events/:id` for the complete detail (including `reputationEntry`). If the detail request fails, a toast "Failed to load event details" with the parsed message is shown, and the drawer continues to show the row-level data.

Contents, top to bottom:

1. **Hero card:** `RiskGauge` ring (score + label Low/Medium/High/Critical), `DecisionBadge`, and the `reasonSummary` text via `DynamicText` (if present).
2. **Request section:**
   - IP address (monospace) with a **copy** icon button. Clicking copies to clipboard and shows toast "IP copied / تم نسخ IP"; on failure, toast "Copy failed" / "Your browser blocked clipboard access".
   - Method
   - Path (monospace)
   - Server (domain)
   - Request ID (monospace)
   - Referer
   - User agent (monospace)
   - Empty/missing values render as "—" (KeyValue fallback).
3. **Network section:** Country (`countryCode`), ASN (`asn`), IP type (translated label, e.g. "VPN / Proxy").
4. **Detection section:**
   - Decided at stage (`decidedAtStage` with underscores replaced by spaces)
   - Processing time (`{n} ms`, if not null)
   - AI anomaly score (`anomalyScore` with 2 decimals, if not null)
   - AI confidence (`Math.round(confidence*100)%`, if not null)
   - Challenge: if `isChallenged` is false → "Not challenged / بدون تحدٍّ"; otherwise the challenge type (`challengeType`, underscores replaced by spaces) plus a **Passed** or **Failed** badge when `challengePassed` is true/false.
5. **Signals & reason details:** rendered only when `reasonDetails` exists and has keys — a scrollable monospace `<pre>` block containing the JSON pretty-printed with 2-space indentation (`JSON.stringify(reasonDetails, null, 2)`). This is the technical signal breakdown behind the event.
6. **Device reputation section:**
   - While detail is loading: skeleton.
   - If a reputation entry is linked: card with IP address, line "Score {score}/10 · {ipType label}" plus optional country code, and a ban-status badge — "Not banned" (emerald, when `banStatus === 'NONE'`), "Temporary" (rose), "Permanent" (rose), or the raw status fallback. A full-width button **"Open in Reputation / فتح في السمعة"** navigates to `/reputation?search=<url-encoded ip>` (dashboard stays same SPA; Reputation page reads the search param — see Page 06).
   - If no entry is linked: "No reputation entry linked to this event. / لا يوجد سجل سمعة مرتبط بهذا الحدث."

##### D.7 Live Mode

- Toggle **Live** in the header.
- When **on**: the page registers a `window` listener for `zp:security-event` and sets a 10-second interval, both calling `load(true)` (silent refresh: no skeleton, no repeated error toast when events are already displayed).
- `zp:security-event` is dispatched globally by `frontend/src/hooks/useNotificationsLive.ts` whenever the Socket.IO `SECURITY_EVENT_NEW` event arrives. (The socket listener itself is active app-wide while authenticated; the Live toggle only controls whether this page refreshes in response.)
- When **off**: no polling and no socket-triggered reload; the green pulse dot turns grey and the radio icon turns grey.
- Turning Live on/off does not change the query or reset filters.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                                                                             | Location                      | Purpose                               | What happens on click                                                                         | Conditions / states                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Live toggle ("Live / مباشر")                                                                                                | Page header                   | Enable auto-refresh + socket reaction | Sets `live`; when on, 10s polling and `zp:security-event` listener trigger silent reloads     | Default off; no confirmation                                |
| 2   | **Refresh / تحديث**                                                                                                         | Page header                   | Manual reload of events               | Calls `load()` non-silently; shows spinner if rows exist                                      | Always enabled                                              |
| 3   | Decision tab **All / الكل**                                                                                                 | Decision tab row              | Clear decision filter                 | Sets `decision=''`, page 1, reloads                                                           | Active highlighted                                          |
| 4   | Decision tabs **Allow / سماح**, **Monitor / مراقبة**, **Rate limit / تقييد المعدل**, **Challenge / تحدٍّ**, **Block / حظر** | Decision tab row              | Filter by decision                    | Sets `decision` value, page 1, reloads                                                        | Monitor tab backend acceptance Partially Verified (see D.3) |
| 5   | **More / المزيد**                                                                                                           | Filter bar                    | Show/hide advanced filters            | Toggles `showAdvanced`                                                                        | Button becomes primary when open                            |
| 6   | **Clear / مسح**                                                                                                             | Filter bar                    | Reset all filters                     | Resets filters, page 1, URL params                                                            | Only when any filter is non-empty                           |
| 7   | **Clear filters / مسح الفلاتر**                                                                                             | Empty state (table)           | Reset all filters                     | Same `resetFilters`                                                                           | Shown only in empty state when filters are active           |
| 8   | Sortable headers (Time, IP, Risk, Decision)                                                                                 | Table header                  | Change sort field/order               | `handleSort`: same field toggles asc/desc; new field sets desc except IP asc; page 1; reloads | Arrow icon indicates active field/order                     |
| 9   | Event row                                                                                                                   | Table body                    | Open details                          | Sets `selected` event → opens `EventDrawer`; triggers `GET /events/:id`                       | Every row clickable                                         |
| 10  | Row chevron                                                                                                                 | Table last column             | Visual affordance for row click       | Same as row click (click bubbles to row)                                                      | —                                                           |
| 11  | **Copy IP** icon                                                                                                            | Drawer → Request → IP address | Copy IP to clipboard                  | `navigator.clipboard.writeText(ip)` → toast "IP copied" or error toast                        | Clipboard permission may block                              |
| 12  | **Open in Reputation / فتح في السمعة**                                                                                      | Drawer → Device reputation    | Navigate to Reputation filtered by IP | `navigate('/reputation?search=<ip>')`                                                         | Only when a reputation entry is linked                      |
| 13  | Reputation filter X                                                                                                         | Advanced filters (badge)      | Remove reputation filter              | Sets `reputationEntryId=''`, page 1, reloads                                                  | Only when the filter exists                                 |
| 14  | Drawer **×**, backdrop, Escape                                                                                              | Drawer                        | Close drawer                          | `onClose` sets `selected` null                                                                | —                                                           |
| 15  | Pagination Previous/Next                                                                                                    | Table footer                  | Change page                           | `setPage(page ± 1)`; reloads                                                                  | Disabled at boundaries or while loading                     |
| 16  | Page-size select (10/20/50/100 per page)                                                                                    | Table footer                  | Change rows per page                  | Sets limit and resets page 1                                                                  | Disabled while loading                                      |
| 17  | **Try again** (ErrorState)                                                                                                  | Table card                    | Retry load                            | Calls `load()`                                                                                | Only when error and no events                               |
| 18  | Toast dismiss (×)                                                                                                           | Toast                         | Dismiss toast                         | Closes that toast                                                                             | Auto-dismiss 4s (errors 6.5s)                               |

#### F. Forms and Modals

There are no modals. The only form-like interfaces are the filter controls (Section D.4) and the **Event Details Drawer** (Section D.6). Validation:

- Min/Max risk: non-empty values must be numbers in 0–100; otherwise inline error "0–100" appears under the field (rose border) and the value is not sent.
- Search/min/max risk inputs are debounced by 400 ms before triggering a request.
- Date fields use the browser's `datetime-local` control and are converted from local time to ISO before sending.
- Validation errors on the request (backend 400 etc.) are surfaced through the toast "Failed to load security events" with the parsed message (or the `ErrorState` in the table card when no events are shown).

#### G. Filters, Tabs, Dropdowns, and Controls

| Control          | Type                      | Values                                                        | Behavior                                                            |
| ---------------- | ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| Search           | Text input                | free text                                                     | `search` param; debounced 400ms; resets page                        |
| Server filter    | Select                    | All servers + up to 100 servers sorted by domain              | `serverId` param; resets page                                       |
| Decision tabs    | Segmented pills           | All / ALLOW / MONITOR / RATE_LIMIT / CHALLENGE / BLOCK        | `decision` param; resets page                                       |
| Method           | Select (advanced)         | Any, GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD             | `method` param                                                      |
| IP type          | Select (advanced)         | Any, RESIDENTIAL, MOBILE, DATACENTER, VPN_PROXY, TOR, UNKNOWN | `ipType` param                                                      |
| Challenge        | Select (advanced)         | Any, Challenged (`true`), Not challenged (`false`)            | `isChallenged` param                                                |
| Min/Max risk     | Number inputs (advanced)  | 0–100                                                         | `minRiskScore`/`maxRiskScore`; invalid values error and are omitted |
| From / To        | datetime-local (advanced) | local datetime                                                | `startDate`/`endDate` ISO                                           |
| Reputation entry | URL param / badge         | reputation entry id                                           | `reputationEntryId` param; removable via X                          |
| Sort             | Table header buttons      | Time, IP, Risk, Decision                                      | `sortBy` + `sortOrder`; resets page                                 |
| Pagination       | Footer controls           | page, limit 10/20/50/100                                      | `page`, `limit`                                                     |
| Live             | Toggle                    | on/off                                                        | 10s polling + socket event reload                                   |

#### H. Navigation and Destinations

| From (Security Events element) | Destination                                                                  | What the user finds there                                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Drawer → "Open in Reputation"  | `/reputation?search=<IP>`                                                    | Reputation page (Page 06) with the search box pre-filled via the `search` query parameter.                                          |
| Sidebar / Command Palette      | Other routes                                                                 | Standard navigation.                                                                                                                |
| Deep-link entry to this page   | `/security-events?ip=<text>` or `/security-events?entry=<reputationEntryId>` | Initializes search or reputation filter respectively. (Consumed by this page; links are generated by other pages, e.g. Reputation.) |
| Header Refresh                 | No navigation                                                                | Reloads data.                                                                                                                       |
| "Live" toggle                  | No navigation                                                                | Enables auto refresh.                                                                                                               |

There is no link from an event to a server detail page, policy page, or dashboard; the event drawer only links to the linked Reputation entry.

#### I. Data Displayed

API calls made by the page:

- `GET /events` with query `{page, limit, sortBy, sortOrder, search?, serverId?, decision?, method?, ipType?, minRiskScore?, maxRiskScore?, startDate?, endDate?, isChallenged?, reputationEntryId?}` — returns `{ success, events[], pagination, summary }`.
- Two lightweight counter calls `GET /events` with `{...baseQuery, decision: 'BLOCK', page:1, limit:1}` and `decision: 'CHALLENGE'`, reading only `pagination.total`.
- `GET /events/:id` when opening a drawer — returns the event detail plus `reputationEntry`.
- `GET /servers` equivalent through `listServers({limit:100, sortBy:'domain', sortOrder:'asc'})` to fill the server dropdown (frontend `serversService`).

Summary vs technical details:

- **In the table (summary level):** time, IP, country/IP type, method + path, reason summary (human-readable), server domain, risk score, decision, challenge outcome.
- **In the drawer (technical level):** request identifiers and headers (Request ID, Referer, User Agent), network classification (country, ASN, IP type), detection telemetry (decision stage, processing time, AI anomaly score, AI confidence, challenge type/pass), the raw `reasonDetails` JSON signal object, and the linked reputation record summary (score out of 10, IP type, ban status) with a link to Reputation.

| Field                                              | Source          | Meaning per frontend                                                         |
| -------------------------------------------------- | --------------- | ---------------------------------------------------------------------------- |
| `riskScore`                                        | event           | 0–100 risk gauge; color thresholds 30/60/80.                                 |
| `decision`                                         | event           | Gateway decision: ALLOW/MONITOR/RATE_LIMIT/CHALLENGE/BLOCK.                  |
| `isChallenged`, `challengePassed`, `challengeType` | event           | Challenge status/outcome/type.                                               |
| `anomalyScore`, `confidence`                       | event           | AI detection values (displayed as-is; score 2 decimals, confidence %).       |
| `decidedAtStage`                                   | event           | Stage at which the decision was made (displayed with underscores → spaces).  |
| `processingTimeMs`                                 | event           | Processing duration in ms.                                                   |
| `reasonSummary` vs `reasonDetails`                 | event           | Human-readable summary vs raw JSON signals.                                  |
| `reputationEntry`                                  | detail endpoint | Linked reputation record: IP, score (shown /10), ipType, country, banStatus. |

#### J. Settings

This page has no persisted settings. Session-level controls:

- Filters, sorting, page, page size, and the Live toggle are component state only; they reset on page reload except the `ip` and `entry` URL params which initialize filters on load.
- `resetFilters` and `Clear` also clear the URL search params.

#### K. Conditional and Hidden Functionality

- **Advanced filters** are hidden until **More** is clicked.
- **Clear** button only appears when at least one filter is non-empty.
- **Reputation filter badge** only appears when `reputationEntryId` is set (e.g., arrived via `?entry=`).
- **Reputation link/button** in the drawer only appears when the event has a linked reputation entry.
- **Signals & reason details JSON block** only appears when `reasonDetails` has at least one key.
- **Challenge badges** in the drawer only appear when `isChallenged` is true and `challengePassed` is boolean.
- **Percentage hints** on Blocked/Challenged stats only appear when there is no decision filter and total > 0.
- **Clear filters** button in the empty state only appears when filters are active.
- **Pagination bar** only appears when total > 0 or loading.
- **ErrorState** only replaces the table when an error exists and `events.length === 0`.
- **Live** is off by default and must be manually enabled each visit.

#### L. States

| State                           | Where                     | Behavior                                                                                                                                                           |
| ------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Initial load                    | Stats + table             | Stats skeletons; table shows 8 skeleton rows; `loading=true`; error cleared on success.                                                                            |
| Loading with existing rows      | Table                     | Rows dim (`opacity-60`); Refresh button spinner.                                                                                                                   |
| Silent refresh (Live)           | Page                      | No skeleton; errors suppressed if events already exist.                                                                                                            |
| Empty                           | Table                     | EmptyState "No security events found" + description; optional "Clear filters" action.                                                                              |
| Error (no events)               | Table card                | ErrorState with message and "Try again" button; also a toast "Failed to load security events" was shown.                                                           |
| Error (silent, with events)     | —                         | Ignored visually (no error state, no toast).                                                                                                                       |
| Error (non-silent, with events) | —                         | Toast "Failed to load security events" with parsed message; existing rows remain.                                                                                  |
| Drawer loading                  | Drawer reputation section | Skeleton while `GET /events/:id` in flight; other drawer fields render from the row data.                                                                          |
| Drawer detail error             | Drawer                    | Toast "Failed to load event details" + message; drawer continues with row data; reputation section shows "No reputation entry linked to this event." if no detail. |
| Copy success / failure          | Drawer                    | Toast "IP copied" or "Copy failed" + "Your browser blocked clipboard access".                                                                                      |
| Disabled                        | Pagination                | Prev/Next disabled at boundaries or while loading; page-size disabled while loading.                                                                               |

#### M. Common Questions (FAQ)

**Q: Where can I see why a request was blocked?**
A: Security Events page (`/security-events`) → find the row (filter with the **Block** tab or search the IP/path) → click the row. The **Event details** drawer shows the decision, the reason summary, the full technical request data, the **Signals & reason details** JSON (`reasonDetails`), detection details (AI anomaly/confidence, stage, processing time), and the linked reputation entry.

**Q: How do I search for events from a specific IP?**
A: Type the IP in the search box ("Search IP, path, user agent, request ID, reason…") or open `/security-events?ip=<IP>`. The search is sent as the `search` query parameter after a 400 ms debounce.

**Q: How do I filter only blocked or challenged requests?**
A: Click the **Block** or **Challenge** decision tab above the table. You can also combine it with the **Challenge** advanced filter (Challenged / Not challenged) and the risk range.

**Q: Why does the "Monitor" decision tab possibly fail or behave differently?**
A: The frontend renders a Monitor tab and sends `decision=MONITOR`, but a comment in the frontend events service states the backend schema does not accept `MONITOR` as a decision filter. This is a frontend/backend contract mismatch; the exact error response is **Partially Verified** from the frontend alone.

**Q: What is the difference between the info in the table and in the drawer?**
A: The table shows a summary row: time, IP (+country/IP type), method/path (+reason summary), server, risk bar, decision, challenge outcome. The drawer shows the full technical record: IP with copy button, method, path, server, request ID, referer, user agent, country, ASN, IP type, decision stage, processing time, AI anomaly score and confidence, challenge type/result, the raw signal JSON, and the linked reputation entry with a button to open it in the Reputation page.

**Q: How do I turn on real-time updates?**
A: Toggle **Live / مباشر** in the page header. While on, the list silently reloads every 10 seconds and also on incoming `SECURITY_EVENT_NEW` socket events. The green pulse dot indicates Live is on. It does not persist across page reloads.

**Q: Why did new events not appear immediately?**
A: Live mode may be off. Turn on **Live** or click **Refresh**. In Live mode, updates arrive via the 10-second timer and the Socket.IO `SECURITY_EVENT_NEW` event.

**Q: What is the "Decided at stage" field?**
A: It displays the backend's `decidedAtStage` value with underscores replaced by spaces (e.g., a stage name). The frontend does not define the stage taxonomy; it only displays the value.

**Q: What does "AI confidence 85%" mean?**
A: The frontend displays `Math.round(confidence * 100)` followed by `%` where `confidence` is the backend-provided value. The frontend does not compute or interpret the model's confidence beyond this display.

**Q: How do I open the reputation record for an event's IP?**
A: Open the event row → in the **Device reputation** section click **"Open in Reputation / فتح في السمعة"**. It navigates to `/reputation?search=<IP>` (Reputation page, Page 06). If the event has no linked reputation entry, the section says "No reputation entry linked to this event."

**Q: Why is the reputation section in the drawer sometimes empty?**
A: It shows a skeleton until `GET /events/:id` completes. If that request fails you get a toast and the section may show the "no linked entry" message because detail data was never loaded.

**Q: How do I sort by time or risk?**
A: Click the **Time**, **IP**, **Risk**, or **Decision** column header. Clicking the same header again reverses the direction. A new field defaults to descending, except IP which defaults to ascending. Sorting resets to page 1.

**Q: How do I change page size?**
A: In the pagination footer select 10, 20, 50, or 100 per page. Default is 20.

**Q: How do I clear my deep-linked reputation filter?**
A: Open **More** to see the cyan "Filtered by reputation entry" badge and click its **X**, or use **Clear / مسح**. Clicking **Clear** also removes the `?ip=`/`?entry=` URL parameters.

**Q: Why don't the Blocked/Challenged percentages show when I select a decision tab?**
A: The percentage hint is deliberately hidden whenever a decision filter is active, because the total is then affected by the decision filter (`share()` only returns a value when `!filters.decision`).

**Q: Why is the "Clear" button missing?**
A: It only appears when at least one filter value is non-empty.

**Q: What does the copy button next to the IP do?**
A: It copies the IP address to the clipboard and shows a toast "IP copied". If the browser blocks clipboard access, a toast says "Copy failed" with "Your browser blocked clipboard access".

#### N. Common Errors and Troubleshooting

| Error / situation                          | Cause                                                                                                                          | What the user sees                                                                                                                                                                        | Recovery                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Load failure                               | `GET /events` rejects (network or API error)                                                                                   | If no events: `ErrorState` in the table card + toast "Failed to load security events" with the parsed message. If events exist: toast only (non-silent) or nothing (silent Live refresh). | Click **Try again** or **Refresh**; check connection.                                |
| Network failure message                    | No HTTP response                                                                                                               | "Could not connect to the server, check your connection and try again" / Arabic "تعذر الاتصال بالسيرفر، تأكد من الاتصال وحاول مرة أخرى"                                                   | Check connection and retry.                                                          |
| Timeout message                            | `ECONNABORTED`                                                                                                                 | "Request timed out, the server was slow to respond" / Arabic "انتهت مهلة الطلب، السيرفر تأخر في الرد"                                                                                     | Retry.                                                                               |
| Generic API error                          | Backend `message` field; fallback "An unexpected error occurred, please try again" / Arabic "حدث خطأ غير متوقع، حاول مرة أخرى" | Shown in the ErrorState and/or toast description                                                                                                                                          | Retry or adjust filters.                                                             |
| Invalid min/max risk                       | Non-numeric or outside 0–100                                                                                                   | Inline rose error "0–100" under the field; the invalid risk bound is not sent                                                                                                             | Enter a number between 0 and 100.                                                    |
| Monitor decision tab                       | Frontend sends `decision=MONITOR` although the frontend service comment says the backend rejects MONITOR as a filter           | Possible API error/empty result depending on backend (Partially Verified)                                                                                                                 | Use **All** and rely on other filters, or inspect the error toast.                   |
| Server dropdown empty                      | `listServers` failed (silently ignored)                                                                                        | Only "All servers" appears                                                                                                                                                                | Reload the page; filter by server unavailable until it loads.                        |
| Details failed                             | `GET /events/:id` rejects                                                                                                      | Toast "Failed to load event details" with parsed message; drawer stays open with the row-level data; reputation section shows the "no linked entry" message                               | Close the drawer and reopen the row to retry.                                        |
| Copy failed                                | Clipboard access denied/no secure context                                                                                      | Toast "Copy failed" + "Your browser blocked clipboard access"                                                                                                                             | Copy manually or allow clipboard permission.                                         |
| Drawer shows "Challenged" but no pass/fail | `challengePassed` is null                                                                                                      | Table shows **Pending**; drawer shows the challenge type without a Passed/Failed badge                                                                                                    | Wait for the challenge result to be updated by the backend (frontend has no action). |

#### O. Related Pages

- **Reputation (`/reputation`, Page 06)** — the drawer's "Open in Reputation" button navigates to `/reputation?search=<IP>`. The Reputation page is also the source of `/security-events?entry=<id>` links (the reputation filter badge reflects that).
- **Servers (`/servers`, Page 04)** — the server filter dropdown reuses the servers list (`listServers`).
- **Dashboard (`/dashboard`, Page 01)** — the "Recent security activity" widget shows the latest 8 events and its "View all events →" link opens this page.
- **Behavior (`/behavior`, Page 14)** — behavior analytics is a separate page (not an event list).

#### P. Implementation Notes and Confidence

- **Verified:** the full page implementation, filter query construction, debounce (400ms), sort defaults, pagination defaults (20; options 10/20/50/100), stats/counter requests, Live mode (10s interval + `zp:security-event` window event dispatched from the app-wide socket hook on `SECURITY_EVENT_NEW`), drawer fields and section ordering, copy-to-clipboard behavior, reputation navigation URL, all labels/messages listed above, and API endpoints/query params.
- **Verified discrepancy:** decision tab **Monitor** exists in the frontend while the frontend service's TypeScript type and comment exclude `MONITOR` from the backend-supported filter. No local guard exists. Backend response behavior is **Partially Verified** (not inspected).
- **Partially Verified:** the semantic meaning of individual `decidedAtStage` values, `reasonDetails` keys, `anomalyScore`/`confidence` scales, and `banStatus` values beyond `NONE`/`TEMPORARY`/`PERMANENT` (the drawer falls back to the raw status string for unknown values). The frontend displays them without further interpretation.
- **Verified:** the "Total events" stat reflects the current query's `summary.totalEvents` (including the decision filter if selected); percentage hints are hidden when a decision filter is active.
- **Verified:** In Live mode with existing rows, errors are not shown (`if (!silent || events.length === 0)`).
- **No backend files were inspected.**

---

### Page 04 — Servers / السيرفرات

#### A. Purpose

The Servers page manages the domains protected by the Zero Plus Gateway. It lists each protected server as a card with its status, protection mode, setup type (Origin or Guard/Agent tunnel), capacity measurement (Origin Probe), health, setup checklist, and a live Guard agent status. From this page, Owners and Admins can add, edit, verify DNS ownership/routing, measure or re-measure capacity, toggle maintenance mode, delete a server (typed-domain confirmation), and enable/rotate/disable the Guard agent tunnel. All users can open server details and heartbeat charts.

#### B. Page Location

- **Root component:** `frontend/src/pages/ServersPage.tsx` (route `/servers`; sidebar group Infrastructure — "Servers / السيرفرات").
- **Dedicated folder `frontend/src/pages/servers/`:**
  - `shared.tsx` — `MANAGE_ROLES = ['OWNER','ADMIN']`, `PAGE_SIZE = 9`, status metadata, form validation (`validateServerForm`), `EMPTY_FORM`, `CopyButton`.
  - `ServerCard.tsx` — the server card.
  - `ServerFormModal.tsx` — Add / Edit server modal.
  - `DnsModal.tsx` — DNS setup & verification modal.
  - `DeleteModal.tsx` — delete-confirmation modal.
  - `TunnelModal.tsx` — Guard/Agent tunnel & install command modal.
  - `ServerDetailDrawer.tsx` — server details side drawer (capacity, Guard agent section, health, re-measure action).
  - `HeartbeatCharts.tsx` — Guard heartbeat history charts (Recharts line charts).
  - `useServerSocket.ts` — socket listener helper **not imported anywhere** (the page implements its own inline socket listeners; verified by grep).
- **Directly imported frontend modules:** `frontend/src/services/serversService.ts`, `frontend/src/services/socket.ts` (`getSocket`), `frontend/src/utils/serverMeta.ts` (`REC_META`, `formatRps`, `getConfidenceLabel`, `getGuardAgentState`), `frontend/src/utils/format.ts` (`timeAgo`, `formatDateTime`, `formatMs`), `frontend/src/store/authStore.ts` (`selectUserRole`, `selectHasPermission`), `frontend/src/hooks/useDebounce.ts`.
- **Shared components:** `frontend/src/components/ui/kit.tsx` (PageShell, PageHeader, Card, Button, TextInput, SelectInput, Field, Toggle, Badge, Modal, Drawer, KeyValue, EmptyState, ErrorState, Skeleton, PaginationBar), `frontend/src/components/ui/Toast.tsx`, `frontend/src/components/DynamicText.tsx`.
- **Locales:** `frontend/src/locales/en/servers.json`, `frontend/src/locales/ar/servers.json`.
- **Screenshot:** one Arabic RTL screenshot of the Servers page was supplied (image-10); the descriptions below are from the implementation.

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — server icon, title "Protected Servers / السيرفرات المحمية", subtitle "Domains protected by the Gateway: DNS setup, health and measured capacity." Right-side (left in RTL) actions: **Refresh** (always) and **Add server** (primary, Owners/Admins only).
2. **Attention banner** (conditional) — rose banner when degraded + offline > 0 and no status filter is active; "Show them" button.
3. **Fleet health card** — online summary (`ONLINE / total online`), "Click a status to filter · Updated {time ago}", a segmented status bar, six status filter chips with counts, and three page-level snapshot cells (Safe capacity · this page; Measured · this page; Awaiting ownership · this page) shown only when there is at least one server on the page.
4. **Filter row** — search input, selects for mode, setup type, tunnel state (hidden when setup type = Origin), DNS state, sort; a "Clear" ghost button when any filter is active.
5. **Server grid** — 1/2/3 responsive columns of `ServerCard`, with loading skeletons, empty/error states, and pagination when more than one page exists.
6. **Footer hint** (conditional) — "Protection starts once DNS ownership and routing are verified." when no server is ONLINE yet and at least one is PENDING.
7. **Overlays** — Add/Edit modal, DNS modal, Tunnel modal, Delete modal, and the right-side Server Detail Drawer.

#### D. Sections

##### D.1 Page Header

- Title/subtitle as above.
- **Refresh** button: calls non-silent `load()`, shows spinner when `loading && servers.length > 0`.
- **Add server** button: visible only when `role` is `OWNER` or `ADMIN`; opens the Add form modal (`server: null`).

##### D.2 Attention Banner

- Visible when `summary` exists, `attention = DEGRADED + OFFLINE > 0`, and `status === ''` (no status filter applied).
- Text: "<b>{{count}} server(s)</b> need(s) attention ({{offline}} offline · {{degraded}} degraded)." (Arabic has full plural forms including zero/one/two/few/many/other).
- **Show them** button (small, danger): sets the status filter to `OFFLINE` if any offline exist, otherwise `DEGRADED`, and resets to page 1.

##### D.3 Fleet Health Card

- Eyebrow "Fleet health"; big value `summary.ONLINE` with "/ {total} online" where total = sum of all five statuses. Skeleton until summary loads.
- Top-right text "Click a status to filter · Updated {timeAgo(lastSyncedAt)}" (the updated part appears after the first successful load).
- **Segmented bar:** proportional colored segments (`ONLINE` emerald, `DEGRADED` amber, `OFFLINE` rose, `PENDING` slate, `MAINTENANCE` indigo) with native `title` tooltips "{status}: {n}".
- **Status chips:** `All` + ONLINE, DEGRADED, OFFLINE, PENDING, MAINTENANCE, each with a colored dot and count (`–` while summary is null). Clicking sets `status` and resets page to 1. Active chip is cyan-highlighted.
- **Capacity snapshot (only when `servers.length > 0`):**
  - **Safe capacity · this page** — sum of `safeRequestsPerSecond` for servers on the current page where it is non-null; shows "—" when none measured; suffix `req/s` (integers formatted via `ar-EG`/`de-DE`/`en-US` per UI language).
  - **Measured · this page** — `measuredCount / servers.length`.
  - **Awaiting ownership · this page** — number of non-GUARD servers on the page with `dnsVerified === false`.

##### D.4 Filters Row

- **Search** (`Search by domain…`) — debounced 400 ms; trims before sending; changing resets page 1.
- **Mode select** — All modes (`''`), Protect (`PROTECT`), Monitor only (`MONITOR_ONLY`).
- **Setup type select** — All setup types (`''`), Origin (`ORIGIN`), Guard (`GUARD`). Selecting `ORIGIN` also clears the tunnel filter.
- **Tunnel state select** — Any tunnel state (`''`), Tunnel up (`true`), Tunnel down (`false`). Rendered only while `setupFilter !== 'ORIGIN'`; applies only to Guard servers per the code comment.
- **DNS state select** — Any DNS state (`''`), Ownership verified (`true`), Not verified (`false`).
- **Sort select** (7 options):
  - Newest first → `createdAt desc` (default)
  - Oldest first → `createdAt asc`
  - Recently updated → `updatedAt desc`
  - Domain A → Z → `domain asc`
  - Domain Z → A → `domain desc`
  - Status → `status asc`
  - Last heartbeat → `lastAgentAt desc`
- **Clear** button — visible when any of search/status/mode/dns/setup/tunnel is set; resets all filters and page 1 (does not reset the sort).

##### D.5 Server Card (`ServerCard.tsx`)

Each card shows:

1. **Top status accent line** colored by status.
2. **Header:** server icon (pulse ring when ONLINE), domain (LTR monospace, tooltip full domain), `originIp:originPort` (monospace), and a status `Badge` with dot (tone: ONLINE emerald, PENDING slate, DEGRADED amber, OFFLINE rose, MAINTENANCE indigo; labels from `servers.status.*`).
3. **Tags:**
   - Mode badge: `Protect` (cyan) or `Monitor only` (amber).
   - Setup type: for ORIGIN a "Origin" label with network icon; for GUARD a tunnel badge derived from `getGuardAgentState(server)` (`tunnelUp` + `lastAgentAt` freshness, 120-second window):
     - `connected` — green pulsing badge "Tunnel connected";
     - `unstable` — amber badge "Unstable (stale heartbeat)";
     - `disconnected` — slate badge "Agent disconnected" if `agentToken` exists, otherwise "Tunnel not connected".
   - HTTPS origin (lock) or HTTP origin (open lock, amber).
4. **Guard live metrics** (only GUARD and state not `disconnected`): box "Agent status" with last heartbeat time-ago; CPU % and RAM % bars + numeric (— if null).
5. **Capacity panel** — label "Safe capacity", optional recommendation badge (`rec.*`: Excellent/Good/Fair/Poor/Down with tones from `REC_META`). State machine:
   - `ready` when `hasProbeData(server)` (`lastProbeAt !== null || safeRequestsPerSecond !== null`): big safe RPS (or "—"), "Max {n} req/s" (or —), optional confidence bars + label (High/Medium/Low confidence), three mini stats **p95**, **p99 load**, **Errors** (`probeErrorRate` % with tone emerald/amber/rose thresholds 1%/5%), and "Measured {time ago}".
   - `measuring` when probing (cyan pulsing dot): "Measuring capacity…" / "Results usually arrive within about 2 minutes."
   - `needs-ownership` when not measured and `!dnsVerified`: "Not measured yet" / "Verify domain ownership to start measuring."
   - `not-measured`: "Not measured yet" / "Click “Measure” to run a capacity test." (managers) or "An Owner or Admin can run a capacity test." (others).
6. **Health:** "Current load" bar (percent; emerald <60, amber ≥60, rose ≥85; bar omitted if null), "Avg response {ms}", "Checked {time ago}".
7. **Setup checklist** (ORIGIN only): Ownership (`dnsVerified`), Routing (`gatewayReachable`), Origin (`originReachable`) with check/circle icons.
8. **Details** ghost button with gauge icon → opens the Server Detail Drawer.
9. **Actions row** (bottom):
   - ORIGIN: **Finish setup** (primary) when not fully set up (`!dnsVerified || !gatewayReachable`), otherwise **DNS** (outline) → opens DNS modal.
   - GUARD: **Prove ownership** (primary if not verified, outline if verified) → opens DNS modal (ownership-only verification).
   - GUARD + manager + agent permission: **Enable tunnel** / **Install command** (if `agentToken` exists) / **Tunnel active** (if `tunnelUp`, green outline) → `openTunnel`.
   - Manager only:
     - ORIGIN: **Measure** / **Re-measure** button (gauge icon) — disabled while `busy`, `probing`, or `!dnsVerified`; spinner while probing.
     - **Maintenance** / **End maintenance** toggle button — disabled while `busy`; card dims (`opacity-60`) while busy.
     - **Edit** (pencil icon button; title/aria "Edit server").
     - **Delete** (trash icon button; title/aria "Delete server").

##### D.6 Server Detail Drawer (`ServerDetailDrawer.tsx`)

Opened from **Details**. Shared right-side Drawer; title is the domain (fallback "Server"); subtitle: for GUARD `hostname` (if present) or "Guard" · mode; for ORIGIN `originIp:originPort · mode`.

- Loads `GET /servers/:id` and `GET /servers/:id/setup` in parallel (`Promise.allSettled`); if detail returns 404 → toast "Server not found / It may have been deleted." and closes the drawer. If a full detail is newer than the list item, updates the list.
- For GUARD, polls `GET /servers/:id/agent-status` every 15 s while the drawer is open (errors silently ignored).
- Displays badges: status, setup type (Guard cyan / Origin slate), setup step (amber, e.g., "Step: Install Agent", "Step: Waiting for Heartbeat", "Step: Verify DNS Ownership", "Step: Configure DNS Routing") when not `COMPLETE`, and for ORIGIN: domain verified/not verified and routing OK/pending.
- **Safe capacity card** (shown when `capabilities.ORIGIN_PROBE ?? !isGuard`): while probing spinner + "Measuring… / This takes about two minutes. The result appears here by itself."; skeleton while loading with no full data; otherwise safe RPS (or "Not measured yet" if never measured, "No usable result from the last measurement" otherwise) plus recommendation badge. (For GUARD this whole block is normally hidden because the Guard branch does not show capacity unless capabilities report `ORIGIN_PROBE`.)
- **Measurement section:** Max sustained rate (`formatRps`), Response P95 (idle), Response P99 (under load), Error rate (`probeErrorRate` 1 decimal %), Confidence ("High/Medium/Low confidence" or —), Last measured (time ago · absolute date, or "Not measured yet").
- **HeartbeatCharts** (rendered for both ORIGIN inside the capacity block and GUARD inside the agent block — see D.10).
- **Guard section** ("Tunnel & Agent status", GUARD only):
  - Status label: "Not enabled" when no token; "Online" when `tunnelUp && isFresh`; "Unstable (stale heartbeat)" when `tunnelUp` but stale; "Disconnected" when last heartbeat exists but tunnel down; "Waiting for heartbeat" otherwise.
  - If `hasToken`: key-values Token issued (Yes), Last heartbeat (time ago + date), Agent version, Operating system (`agentOs (arch)`), Hostname, CPU model, CPU usage %, RAM usage % (+ total bytes), Disk % (+ total bytes), Load average (1m), Estimated max throughput req/s, Network traffic (`↓ RX · ↑ TX (interface)`), Tunnel peer IP (interface), Last handshake age (s), Tunnel traffic (`↓ RX · ↑ TX`), Origin health from Agent ("Healthy (ms)" / "Origin not responding (status) — error").
  - If `canAgent` (`servers:enable-agent` permission): buttons **Install command** (opens Tunnel modal) and **Disable Agent** (danger; opens a confirmation modal "Disable the Agent and revoke its token?" with Cancel / Disable Agent; `POST /servers/:id/disable-agent {revokeToken:true}`; success toast "Agent disabled successfully", local status set to no token/tunnel down; error toast "Failed to disable the Agent" + parsed message).
  - If no token: dashed box with "Enable the tunnel to secure the connection through the Zero Plus Guard agent instead of exposing the origin IP." and **Enable Guard now** button when `canAgent`.
- **Health section** (ORIGIN only): Avg response, Current load %, Origin reachable (Yes/No), HTTPS origin (Yes/No), Last health check (time ago).
- **Origin probe controls** (ORIGIN and `capabilities.ORIGIN_PROBE ?? !isGuard`):
  - Amber ownership alert when a probe attempt returned 409 / `OWNERSHIP_REQUIRED`: "Prove you own this domain first / Capacity can only be measured for verified domains." + **Open DNS setup** button (closes drawer, opens DNS modal).
  - Manager: full-width primary button **Re-measure capacity** (states: "Measuring…" while probing; "Try again in {s}s" during 429 cooldown); disabled while `unverified`, `probing`, `cooldown > 0`, or `inMaintenance`. Hints below: "Verify domain ownership to enable measurement." or "Measurement is paused while the server is in maintenance."
  - Non-manager: note "Only Owners and Admins can re-measure capacity."
- **Probe lifecycle in drawer:** calls `POST /servers/:id/probe`; on 202 enters probing (toast "Measurement started" + server message), polls `GET /servers/:id` every 15 s while probing; completes when `lastProbeAt` becomes newer → toast "Capacity measurement finished" + domain; 150 s timeout → toast "Measurement is taking longer than expected / No result yet. Check back in a minute or try again."; errors 409 → ownership alert, 429 → cooldown from `retryAfterSec` (fallback 60 s) + toast, 404 → toast + close, others → error toast.

##### D.7 Add / Edit Server Modal (`ServerFormModal.tsx`)

- Title: "Add protected server" / "Edit server"; description: add "Traffic for this domain will pass through the Zero Plus Gateway."; edit ORIGIN "Changing the domain requires verifying DNS ownership again."; edit GUARD "Edit Guard server settings."
- Fields:
  - **Domain** — required, LTR; hint "e.g. shop.example.com — no http:// and no port".
  - **Setup type** (add only; not editable afterwards): two selectable cards — "Standard Origin" (point DNS directly at the origin, no Agent) and "Guard (Agent / tunnel)" (encrypted tunnel with an Agent installed on your server). GUARD shows cyan notice "In Guard mode you do not need an origin IP. A secure tunnel is created and an install command is generated to run on your server."
  - ORIGIN only: **Origin IP** (IPv4) and **Port** (numeric, default 443; non-digits stripped). On create, the HTTPS toggle auto-follows the port (off when port is `80`) until the user toggles HTTPS manually. For GUARD this section is hidden.
  - **Mode** — two selectable cards: **Protect** ("Block and rate-limit") and **Monitor only** ("Log decisions, enforce nothing"); on create shows tip "Tip: start with Monitor only to review decisions, then switch to Protect."
  - **Origin uses HTTPS** toggle (hidden for GUARD): "Turn off if the origin only speaks plain HTTP."
  - Edit-only notices: amber domain-change notice ("A new verification token will be issued and DNS ownership must be verified again before protection works for the new domain."; ORIGIN edits only), cyan origin-change notice ("Changing the origin resets reachability, response times and capacity numbers. Capacity is measured again for the new origin."), cyan SSL notice ("Changing the HTTPS setting triggers a new measurement.", shown when SSL changes and origin does not).
- Client validation (all messages from `servers.validation.*`): domain required, no protocol, no path/spaces/special chars, needs extension, no wildcard, no port; Origin IP required/valid IPv4/no IPv6; port 1–65535 and not in the reserved non-web port list (22, 23, 25, 110, 143, 465, 587, 993, 995, 1433, 3306, 5432, 6379, 9200, 11211, 27017). Server-side field errors (`{field,message}`, including `(body)` mapped to a form-level error box) are shown under fields or in the rose alert at the top; backend setup-mode errors use `servers.errors.*` text.
- Footer: **Cancel** (disabled while busy) and **Add server** / **Save changes** (loading while busy). Pressing Enter in an input submits. While busy, Escape/backdrop/X closing is disabled.
- **Submit:**
  - Add ORIGIN: `POST /servers {domain, setupMode:'ORIGIN', originIp, originPort, sslEnabled, mode}`; success toast "Server added / Follow the DNS steps to activate protection."; parent receives the server + DNS instructions and opens the DNS modal; modal closes.
  - Add GUARD: `POST /servers {domain, setupMode:'GUARD', mode}`; success toast "Server added / Guard server created. Configure the agent tunnel to activate protection."; immediately calls `enableTunnel(serverId)`; on tunnel success opens the Tunnel modal via `onTunnelCreated`; on failure toast "Server created, but enabling the tunnel failed" + message; parent list refreshed; modal closes.
  - Edit: sends only changed fields (`domain`, and for non-GUARD `originIp`/`originPort`/`sslEnabled`, plus `mode` if changed) via `PATCH /servers/:id`; if changes returned, success toast "Server updated" + domain; ORIGIN domain change returns DNS instructions which reopen the DNS modal; GUARD never opens the origin DNS flow. If nothing changed, closes without a toast.
  - Failure: toast "Could not add server" / "Could not update server" + parsed message; field errors shown.

##### D.8 DNS Setup Modal (`DnsModal.tsx`)

- Width `max-w-2xl`; title "DNS setup", description = server domain.
- Loads DNS instructions from the create/update response (`initialDns`) when available, otherwise `GET /servers/:id/dns`; loading shows three skeletons; load failure shows "Couldn’t load the DNS instructions for this server." + **Try again** (retries fetch) and error toast.
- Content when loaded:
  1. **Progress chips** — Ownership verified/pending; Routing verified/pending.
  2. Green active notice ("Your domain is verified and routed through the Gateway. Capacity measurement runs in the background…") when both verified.
  3. **Step 1 — Prove domain ownership** (badge "Step 1"): instruction text ("Add this TXT record in your DNS provider, wait for it to propagate, then click “Verify ownership”. Keep it in place after verification."); record card with Type, Name, Value, TTL (with `s` suffix); copy buttons on Name and Value; optional note (DynamicText).
  4. **Step 2 — Route your domain to the Gateway** (badge "Step 2"): if no routing records → amber warning "Gateway routing isn’t configured on the platform yet, so there are no routing records to show. Please contact support."; if >1 records → "Choose ONE of the options below (not both). Use CNAME for subdomains and A for root domains." and each record card badged "Option N"; if 1 record → "Add this record, then click “Verify routing”."
  5. **Warnings** (amber list, backend text via DynamicText) if any.
  6. **How it works** numbered backend steps if any.
  7. **Latest check** — after a verify call: ownership result card "Ownership (TXT)" and/or routing result card "Routing (CNAME / A)" with verified/failed icon, timestamp, backend message; when not verified shows "Expected: …" and "Found: …" (or "Nothing found").
  8. Cooldown text "Too many checks. You can verify again in {s}s." when a 429 countdown is active.
  9. Non-manager note "Only Owners and Admins can run verification."
- Footer: **Close**; for managers: **Verify ownership** (shield icon), and for non-GUARD also **Verify routing** (route icon) and **Verify all** (primary). All three are disabled while verifying, during cooldown, or if DNS instructions are missing; the active one shows a loading spinner; cooldown seconds are appended to all three labels as ` (Ns)`.
- Verification calls `POST /servers/:id/verify {step: 'ownership'|'routing'|'all'}`; success updates the drawer/card via `onVerified` and shows toast "Verification complete" (if both verified) or "Verification result" with backend message; 429 starts a countdown from `retryAfterSec` (no countdown if absent) and shows toast "Verification failed" + message. The page additionally shows toast "Capacity measurement started / It runs in the background. The numbers will appear on the server card." and enters probing state when ownership flips from false to true.

##### D.9 Delete Server Modal (`DeleteModal.tsx`)

- Rose-tone modal; title "Delete server"; description "This stops protection for the domain and permanently deletes its security events."
- Shows the domain (and for GUARD the text "Guard", otherwise "Origin {ip}:{port}").
- Amber warning: "If your DNS still points to the Gateway, visitors will stop reaching your site after deletion. Point the domain back to your origin server (or remove the Gateway records) as part of this change."
- Field labeled `Type “{domain}” to confirm`; the **Delete permanently** danger button is disabled until the typed text matches the domain after trim/lowercase/trailing-dot normalization. Enter in the field also submits.
- Calls `DELETE /servers/:id?confirmDomain={domain}`; success toast "Server deleted / {domain} · {N} related events removed" (N localized `en-US`), removes it from the list and closes. A 404 response is treated as already deleted: info toast "Server already deleted" + domain, removes from list and closes. Other failures toast "Could not delete server" + message. While busy, the modal cannot be closed.

##### D.10 Heartbeat History Charts (`HeartbeatCharts.tsx`)

- Section title "Heartbeat history (14d)" with activity icon.
- Controls: range select `1h`, `24h` (default), `7d`, `14d`; checkbox "Tunnel up only"; icon **Refresh** button (disabled while loading).
- Data: `GET /servers/:id/heartbeats` with `limit: 200`, `from` = now minus selected range (ISO), and `tunnelUpOnly: true` when checked; returned newest-first items are reversed for chronological display. Backend documented limit is 14 days / max 500 records (frontend requests 200).
- States: skeleton (loading with no items), ErrorState with retry, EmptyState "No heartbeat history / No heartbeats recorded in the selected range."
- Charts (line charts, null values not connected):
  1. "CPU / RAM / Disk (%)" — `cpuPercent`, `ramPercent`, `diskPercent`; Y axis 0–100.
  2. "Network RX / TX (Bytes/s)" — `netRxBytesPs`, `netTxBytesPs`; rendered only if any item has network data.
  3. "Suggested Max RPS & Origin Latency (ms)" — `suggestedMaxRps`, `originLatMs`; rendered only if any item has either value.
- X axis tick format: `HH:mm` for 1h/24h, `dd MMM` for 7d/14d.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                                                                                      | Location                        | Purpose                                              | Behavior / conditions                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                                                                                                                  | Page header                     | Reload list                                          | Non-silent `load()`; spinner when loading with existing cards.                                                                                                                                                  |
| 2   | **Add server / إضافة سيرفر**                                                                                                         | Page header + empty state       | Open Add modal                                       | OWNER/ADMIN only.                                                                                                                                                                                               |
| 3   | **Show them / عرضها**                                                                                                                | Attention banner                | Filter to problem servers                            | Sets status OFFLINE if any offline else DEGRADED; page 1.                                                                                                                                                       |
| 4   | Status chips (All + 5 statuses)                                                                                                      | Fleet health card               | Filter list by status                                | Sets `status`, resets page 1.                                                                                                                                                                                   |
| 5   | **Clear / مسح**                                                                                                                      | Filter row                      | Reset filters                                        | Appears when any filter is active; resets search/status/mode/dns/setup/tunnel and page 1.                                                                                                                       |
| 6   | **Clear filters / مسح الفلاتر**                                                                                                      | Empty state (filtered)          | Reset filters                                        | Same as Clear.                                                                                                                                                                                                  |
| 7   | **Details / التفاصيل**                                                                                                               | Server card                     | Open detail drawer                                   | Sets the drawer server; triggers GET detail + setup.                                                                                                                                                            |
| 8   | **DNS / Finish setup / إكمال الإعداد**                                                                                               | ORIGIN card                     | Open DNS modal                                       | Label depends on `dnsVerified && gatewayReachable`.                                                                                                                                                             |
| 9   | **Prove ownership / إثبات الملكية**                                                                                                  | GUARD card                      | Open DNS ownership modal                             | Same DNS modal; routing buttons hidden for GUARD.                                                                                                                                                               |
| 10  | **Enable tunnel / تفعيل النفق**, **Install command / أمر التثبيت**, **Tunnel active / النفق مفعّل**                                  | GUARD card                      | Open Guard tunnel modal                              | Requires manager role AND `onTunnel` (page only passes it when user has `servers:enable-agent`). First call is `POST /servers/:id/enable-tunnel`; `AGENT_TOKEN_ALREADY_ISSUED` opens the modal without a token. |
| 11  | **Measure / قياس**, **Re-measure / إعادة القياس**                                                                                    | ORIGIN card                     | Start capacity probe                                 | Managers only; disabled while busy/probing or ownership not verified; calls `handleProbe`.                                                                                                                      |
| 12  | **Maintenance / صيانة**, **End maintenance / إنهاء الصيانة**                                                                         | Card                            | Toggle maintenance mode                              | Managers only; `POST /servers/:id/maintenance {enabled}`; success toast backend message; card busy while in flight.                                                                                             |
| 13  | **Edit** pencil icon                                                                                                                 | Card                            | Open Edit modal                                      | Managers only.                                                                                                                                                                                                  |
| 14  | **Delete** trash icon                                                                                                                | Card                            | Open Delete modal                                    | Managers only.                                                                                                                                                                                                  |
| 15  | Pagination Previous/Next + page selector                                                                                             | Pagination footer               | Change page                                          | Shown when `totalPages > 1`; `PaginationBar` with limit 9 and total.                                                                                                                                            |
| 16  | **Cancel** / **Add server / Save changes**                                                                                           | Form modal footer               | Close / submit form                                  | Busy disables cancel & modal close.                                                                                                                                                                             |
| 17  | **Close / إغلاق**, **Verify ownership / التحقق من الملكية**, **Verify routing / التحقق من التوجيه**, **Verify all / التحقق من الكل** | DNS modal footer                | Close / verify steps                                 | Verify buttons manager-only (for GUARD only Verify ownership); disabled while busy/cooldown/no DNS; cooldown suffix.                                                                                            |
| 18  | **Try again / إعادة المحاولة**                                                                                                       | DNS modal load failure          | Reload DNS instructions                              | Increments reload key.                                                                                                                                                                                          |
| 19  | Copy icon buttons                                                                                                                    | DNS record cards                | Copy Name/Value                                      | Clipboard write → toast "{{label}} copied" or "Copy failed / Your browser blocked clipboard access".                                                                                                            |
| 20  | **Delete permanently / حذف نهائي**                                                                                                   | Delete modal                    | Delete server                                        | Disabled until typed domain matches; 404 treated as success.                                                                                                                                                    |
| 21  | OS buttons Linux/Windows + Architecture select                                                                                       | Tunnel modal                    | Choose install command target                        | Adjusts which command is shown (`windowsCommand` when WINDOWS exists, otherwise `command`).                                                                                                                     |
| 22  | **Enable & Generate / تفعيل وتوليد الأمر**                                                                                           | Tunnel modal (no data)          | Enable tunnel + generate token/command               | `POST /servers/:id/enable-tunnel {tunnelEnabled:true, preferOs, preferArch, originHealthUrl?}`; `AGENT_TOKEN_ALREADY_ISSUED` warning toast.                                                                     |
| 23  | **Copy Command / نسخ الأمر**, token copy, **Reveal/Hide**                                                                            | Tunnel modal                    | Copy command/token; toggle token visibility          | Toast success/failure; "Copied" indicator resets after 2.5 s.                                                                                                                                                   |
| 24  | **Rotate Token / إعادة توليد التوكن** → **Yes, Rotate / نعم، دوّر** + **Cancel**                                                     | Tunnel modal footer             | Rotate agent token                                   | Inline confirmation warning; `POST /servers/:id/rotate-agent-token` (no body); toast rotatedTitle/rotatedDesc.                                                                                                  |
| 25  | **Done / تم**                                                                                                                        | Tunnel modal footer             | Close modal                                          | Always enabled.                                                                                                                                                                                                 |
| 26  | **Install command / أمر التثبيت**, **Disable Agent / إيقاف الـ Agent**                                                               | Drawer Guard section            | Open Tunnel modal / disable agent                    | Both require `canAgent`; Disable opens confirmation modal.                                                                                                                                                      |
| 27  | **Enable Guard now / تفعيل Guard الآن**                                                                                              | Drawer Guard section (no token) | Open Tunnel modal                                    | Requires `canAgent`.                                                                                                                                                                                            |
| 28  | **Disable Agent** confirm button                                                                                                     | Confirm modal                   | `POST /servers/:id/disable-agent {revokeToken:true}` | Success toast; error toast + parsed message.                                                                                                                                                                    |
| 29  | **Open DNS setup / فتح إعداد DNS**                                                                                                   | Drawer ownership alert          | Open DNS modal                                       | Shown after 409 ownership error.                                                                                                                                                                                |
| 30  | **Re-measure capacity / إعادة قياس السعة**                                                                                           | Drawer                          | Start probe                                          | Managers only; label "Measuring…" / "Try again in {s}s" variants; disabled per conditions.                                                                                                                      |
| 31  | Heartbeat range select, "Tunnel up only" checkbox, refresh icon                                                                      | Heartbeat charts                | Filter/reload heartbeat history                      | Reloads heartbeat endpoint on change.                                                                                                                                                                           |
| 32  | **Try again** in error states                                                                                                        | Page grid / heartbeat charts    | Retry load                                           | Page: `load()`; charts: `load()`.                                                                                                                                                                               |

#### F. Forms and Modals

- **Add / Edit Server modal** (D.7) — see fields, validation, notices, submit behavior.
- **DNS Setup modal** (D.8) — read-only DNS record instructions with copy buttons; verification actions in the footer.
- **Delete Server modal** (D.9) — typed-domain confirmation.
- **Tunnel modal** (E/D.6/description below):
  - Title "Enable Guard / Agent Tunnel"; description "{domain} — Install the Zero Plus Guard agent on your server to connect the tunnel directly".
  - Amber warning: title "The token is displayed only once!" and either the backend `tokenHint` or "Copy the full install command and run it on your server now. If you close this modal and lose the token, you will need to rotate and generate a new token."
  - OS selector Linux / Windows; Architecture select amd64 / arm64 / x86_64 / aarch64.
  - When no tunnel data is loaded yet: optional "Origin health URL (optional)" input (hint "HTTP/HTTPS endpoint checked by the Agent", placeholder `https://{domain}/health`) and **Enable & Generate** primary button. Below: dashed box "Token was issued previously and cannot be retrieved for security." (and the Rotate Token button is in the footer).
  - When data is loaded: Install command panel ("Linux Install Command" or "Windows PowerShell Command" depending on OS selection; copy button) + "Agent Token" masked `••••…` with **Reveal/Hide** and copy; optional registration note; heartbeat status box ("Waiting for first Agent heartbeat..." with spinner, or "Agent heartbeat received" with check when `server.lastAgentAt` is set); optional external link "Installation & Troubleshooting Docs" (`docsUrl`).
  - Footer: **Rotate Token** (opens inline confirmation "Rotating the Agent Token will invalidate the previous Agent configuration. You must reinstall or reconfigure the Agent." with **Yes, Rotate** danger and **Cancel**) and **Done**. The token is kept in component state only (not stored in localStorage).
- **Disable Agent confirmation modal** (inside drawer) — see D.6.
- **Note:** No modal in this page is a multi-step wizard; DNS instructions are displayed as a single scrollable modal.

#### G. Filters, Tabs, Dropdowns, and Controls

| Control          | Type             | Values                                               | Scope                                   |
| ---------------- | ---------------- | ---------------------------------------------------- | --------------------------------------- |
| Search           | text input       | free text (domain)                                   | `search` query param; debounced 400 ms  |
| Status           | chips + query    | All, ONLINE, DEGRADED, OFFLINE, PENDING, MAINTENANCE | `status`                                |
| Mode             | select           | All modes, PROTECT, MONITOR_ONLY                     | `mode`                                  |
| Setup type       | select           | All setup types, ORIGIN, GUARD                       | `setupMode`                             |
| Tunnel state     | select           | Any, true, false                                     | `tunnelUp` (hidden when setup = ORIGIN) |
| DNS state        | select           | Any DNS state, verified true/false                   | `dnsVerified`                           |
| Sort             | select           | 7 options listed in D.4                              | `sortBy` + `sortOrder`                  |
| Pagination       | PaginationBar    | page, limit fixed at 9                               | `page`, `limit`                         |
| Heartbeat range  | select           | 1h, 24h, 7d, 14d                                     | HeartbeatCharts only                    |
| Tunnel up only   | checkbox         | checked/unchecked                                    | HeartbeatCharts only                    |
| Tunnel OS / Arch | buttons / select | Linux/Windows; 4 arch values                         | Tunnel modal only                       |

#### H. Navigation and Destinations

This page has no links to other dashboard pages. It opens modals and a drawer in place. All API interactions are with `/servers` endpoints via `serversService` (plus Socket.IO events `server:status` and `server:metrics`). The Tunnel modal's "Installation & Troubleshooting Docs" link opens an external URL from the backend (`data.install.docsUrl`, target `_blank`).

#### I. Data Displayed

Frontend calls (`serversService.ts`):

- `GET /servers` with query `{page, limit:9, sortBy, sortOrder, search?, status?, mode?, setupMode?, dnsVerified?, tunnelUp?}` → `{data: Server[], pagination, summary: Record<ServerStatus, number>}`.
- `POST /servers` (add ORIGIN or GUARD).
- `PATCH /servers/:id` (edit; only changed fields).
- `GET /servers/:id` and `GET /servers/:id/setup` (drawer).
- `GET /servers/:id/dns` (DNS modal when opened without initial instructions).
- `POST /servers/:id/verify` `{step}`.
- `POST /servers/:id/probe` (202; result arrives via socket or polling).
- `POST /servers/:id/maintenance` `{enabled}`.
- `DELETE /servers/:id?confirmDomain=…`.
- `POST /servers/:id/enable-tunnel` (enables tunnel / generates install command & token).
- `POST /servers/:id/rotate-agent-token`.
- `POST /servers/:id/disable-agent` `{revokeToken:true}`.
- `GET /servers/:id/agent-status` (GUARD drawer, polled every 15 s).
- `GET /servers/:id/heartbeats?limit=200&from=…&tunnelUpOnly=?`.

Live updates: Socket.IO `server:status` (actions `created`, `updated`, `status_changed`, `deleted`, `verified`; merges status/capacity fields, removes deleted servers, closes DNS/detail overlays for deleted server, schedules a debounced silent reload 600 ms later for non-`updated` actions) and `server:metrics` (partial merge of heartbeat metrics). Fallback silent polling runs every 45 s when visible, or every 15 s while any probe measurement is pending; polling pauses when the tab is hidden.

Displayed server fields include: domain, originIp, originPort, status, mode, setupMode, dnsVerified, gatewayReachable, originReachable, sslEnabled, avgResponseTimeMs, currentLoadPercent, lastHealthCheckAt, safeRequestsPerSecond, maxRequestsPerSecond, p95ResponseTimeMs, loadLatencyP99Ms, probeErrorRate, probeConfidence, probeRecommendation, lastProbeAt, agent fields (agentToken presence, agentVersion, agentOs, agentArch, hostname, cpuModel, lastAgentAt, CPU/RAM/disk %, load avg, estimatedMaxRps, network RX/TX, tunnel bytes, tunnel peer/interface, handshake age, origin health), heartbeat history, capabilities (`ORIGIN_PROBE`, etc.), and setup `currentStep`.

#### J. Settings

No persisted page-level settings. Filter/search/sort/page state is component state. The Settings live in modals (form values, DNS instructions, tunnel options) and are saved to the backend via the endpoints above. Page size is fixed at 9 (`PAGE_SIZE`). Heartbeat chart range/filter are local to the drawer.

#### K. Conditional and Hidden Functionality

- **Add/Edit/Delete/Maintenance/Measure/Verify** controls are hidden or disabled for non-OWNER/ADMIN users.
- **Guard tunnel actions** (card button + drawer Install command/Disable/Enable) depend on the `servers:enable-agent` permission; the card's tunnel button additionally requires the manager role.
- **Tunnel filter select** hidden when setup type is ORIGIN.
- **Attention banner** hidden when a status filter is active or no degraded/offline servers exist.
- **Fleet capacity snapshot** hidden when the current page has no servers.
- **Pagination** hidden when `totalPages <= 1`.
- **Footer hint** shown only when `ONLINE === 0` and `PENDING > 0`.
- **Card capacity state** varies among ready/measuring/needs-ownership/not-measured; health values show "—" when null.
- **Setup checklist** is ORIGIN-only; Guard live metrics only for GUARD while agent state is not disconnected.
- **Drawer capacity/probe controls** are hidden if capabilities report `ORIGIN_PROBE: false` for a GUARD server; Guard section only for GUARD.
- **DNS routing verify buttons** hidden for GUARD.
- **Domain-change notice** hidden for GUARD edits.
- **Heartbeat network/capacity charts** only render when the data contains respective non-null values.
- **Dead/unused file:** `useServerSocket.ts` is not imported by any page; the same socket behavior is implemented inline in `ServersPage.tsx`.

#### L. States

| State                                     | Where                 | Behavior                                                                                                                                                                                                    |
| ----------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial load                              | Grid                  | 6 large skeleton cards; Fleet health shows skeleton for the online count and "–" counts.                                                                                                                    |
| Refreshing                                | Grid                  | Existing cards fade to `opacity-70`; Refresh spinner when cards exist.                                                                                                                                      |
| Silent background refresh / socket reload | All                   | No loading spinner/error toast; error is ignored in silent mode.                                                                                                                                            |
| Empty (no filters)                        | Grid                  | EmptyState "No protected servers yet" with description for managers ("Add your first domain…") or viewers ("An Owner or Admin needs to add the first server."); managers also get an **Add server** button. |
| Empty (filters active)                    | Grid                  | "No servers match these filters / Try widening the filters." + **Clear filters** button.                                                                                                                    |
| Error, no servers                         | Grid                  | Card with ErrorState (parsed message + **Try again**) and error toast "Failed to load servers".                                                                                                             |
| Probing                                   | Card / Drawer         | Card "Measuring capacity…" state; Drawer "Measuring…"; 150 s watchdog toast; completion toast when `lastProbeAt` advances.                                                                                  |
| 429 cooldown                              | DNS modal / Drawer    | Disabled verify/measure controls with countdown text/`retryIn` label.                                                                                                                                       |
| Delete 404                                | Delete modal          | Treated as already deleted (info toast).                                                                                                                                                                    |
| Form errors                               | Modals                | Inline field errors / top rose form error + error toast.                                                                                                                                                    |
| Busy                                      | Card actions / modals | Card dims; modal close is suppressed while saving/deleting.                                                                                                                                                 |

#### M. Common Questions (FAQ)

**Q: How do I add a new server?**
A: As an Owner or Admin, click **Add server** in the Servers page header (or in the empty state). Enter the domain, choose the setup type — **Standard Origin** (enter Origin IP and port, choose whether the origin uses HTTPS) or **Guard (Agent / tunnel)** (no origin IP needed) — choose the mode (Protect or Monitor only), and click **Add server**. For Origin servers the DNS setup modal opens immediately with the TXT ownership record and routing records. For Guard servers the tunnel modal opens to generate the install command and Agent token.

**Q: What is the difference between Origin and Guard setup types?**
A: Origin points your DNS directly to your origin server IP; you prove DNS ownership via TXT, route DNS to the Gateway, and the Origin Probe measures capacity. Guard installs the Zero Plus Guard agent on your server and connects through an encrypted tunnel without exposing the origin IP; you still prove domain ownership, then use the tunnel modal for the install command and token. Setup type is fixed at creation and cannot be changed by editing.

**Q: How do I complete DNS setup / why is my server still Pending setup?**
A: Click **Finish setup** / **DNS** on the server card (or **Prove ownership** for Guard). In the DNS modal, add the TXT record shown in Step 1 and click **Verify ownership**; for Origin servers also add one of the routing records (CNAME or A) in Step 2 and click **Verify routing** or **Verify all**. The progress chips turn green when verified. The footer hint "Protection starts once DNS ownership and routing are verified." appears while no server is online and some are still pending.

**Q: How do I measure / re-measure server capacity?**
A: Capacity measurement (Origin Probe) is available for Origin servers after DNS ownership is verified. Owners/Admins can click **Measure** (or **Re-measure**) on the server card, or **Re-measure capacity** in the Details drawer. The backend returns immediately; the result normally arrives in about 2 minutes via Socket/polling, and the card switches to "Measuring capacity…" until `lastProbeAt` updates (the UI gives up waiting after 150 seconds with an info toast). If ownership isn't verified you get "Verify domain ownership first" and the DNS modal opens. If you measure too frequently you get a wait message based on `retryAfterSec`. Measurement is paused while the server is in maintenance.

**Q: What does "Maintenance" do?**
A: The **Maintenance** button (Owner/Admin) sends `POST /servers/:id/maintenance {enabled:true}`. The server gets the MAINTENANCE status; while in maintenance the capacity measurement is paused and the drawer button is disabled with the hint "Measurement is paused while the server is in maintenance." Click **End maintenance** to toggle it back.

**Q: How do I delete a server?**
A: Click the trash icon on the card (Owner/Admin), type the exact domain into the confirmation field, and click **Delete permanently**. The description warns this stops protection and permanently deletes its security events, and the warning advises pointing DNS away from the Gateway. The button stays disabled until the typed domain matches.

**Q: How do I enable the Guard agent / where is the install command?**
A: For Guard servers with the agent permission, click **Enable tunnel** (or **Install command** / **Tunnel active**) on the card, or open the Details drawer and use **Enable Guard now** / **Install command**. The Tunnel modal lets you pick Linux or Windows and the architecture, optionally enter an origin health URL, then **Enable & Generate** produces the install command and Agent token. Copy the command and run it with root/sudo on your server. The token is displayed only once per the warning; if lost, use **Rotate Token**.

**Q: How do I rotate the Agent token?**
A: Open the Tunnel modal and click **Rotate Token** in the footer, then confirm **Yes, Rotate** in the inline warning. The previous agent configuration is invalidated and you must reinstall/reconfigure the agent. Alternatively, if a token was already issued, opening the modal via the card shows **Rotate Token** directly.

**Q: How do I disable the Guard agent?**
A: The Details drawer (Guard server, with `servers:enable-agent` permission) shows **Disable Agent**. Click it and confirm in the modal. This calls `disable-agent` with token revocation.

**Q: Where can I see CPU, RAM, network, and heartbeat history for a server?**
A: Open **Details** on the server card. For Guard servers the drawer shows live agent metrics polled every 15 s (CPU, RAM, disk, load, network, tunnel stats, origin health). The **"Heartbeat history (14d)"** section renders line charts for CPU/RAM/Disk, Network RX/TX (when present), and Suggested Max RPS & Origin Latency (when present), filtered by range (1h/24h/7d/14d) and optional "Tunnel up only". Heartbeat charts render for Origin servers too when the capability gate allows (the charts section is rendered in both the Origin capacity block and the Guard agent block).

Wait — correction: In ServerDetailDrawer.tsx, HeartbeatCharts appears at line 426 inside the `(capabilities?.ORIGIN_PROBE ?? !isGuard)` block AND at line 561 inside `isGuard`. So for ORIGIN it renders too. That means heartbeat charts render for ORIGIN (if capabilities allow) and for GUARD. I need to be accurate: HeartbeatCharts renders in both branches. For ORIGIN, `HeartbeatCharts` queries the same endpoint; backend presumably returns heartbeat data or empty. I must fix the FAQ answer and D.6: I said "(rendered for both ORIGIN inside the capacity block and GUARD inside the agent block — see D.10)". So FAQ should say both. I'll write it accurately: "Open Details; the heartbeat history section appears in the drawer (both setups render HeartbeatCharts, though heartbeats are agent-oriented)." Good catch.

**Q: Why can't I see Add server / Edit / Delete / Maintenance / Measure?**
A: Those actions require the OWNER or ADMIN role (`MANAGE_ROLES`). Users with other roles only see read-only controls: Details, DNS setup (read-only), and (for Guard, if permitted) the tunnel/agent controls depending on `servers:enable-agent`.

**Q: What is the "Safe capacity" number and the recommendation badge?**
A: The frontend displays the backend-provided `safeRequestsPerSecond` as the primary capacity number, with `probeRecommendation` (Excellent/Good/Fair/Poor/Down), `probeConfidence` (High/Medium/Low confidence shown as 3/2/1 bars), `maxRequestsPerSecond`, p95, p99 under load, and error rate. It does not compute these values itself.

**Q: Why does the server card show "Not measured yet"?**
A: Either no probe has run yet (`lastProbeAt` and `safeRequestsPerSecond` are null), or the server is still being measured, or ownership is not verified (then it says "Verify domain ownership to start measuring"). If an origin origin/port changes, the backend resets probe fields and the card returns to not measured.

**Q: What happens when I edit the domain or origin of a server?**
A: The modal shows warnings: changing the domain (Origin servers only) issues a new verification token and requires DNS ownership verification again; changing origin IP/port resets reachability, response times and capacity numbers (re-measured); changing HTTPS triggers a new measurement. Only changed fields are sent.

**Q: Why does the page update by itself?**
A: The page listens to Socket.IO `server:status` and `server:metrics` events for live status/capacity/metrics updates and performs a silent polling refresh every 45 seconds (15 seconds while measuring) when the tab is visible. It also reloads the list shortly after socket events that affect counts/filters (600 ms debounce).

**Q: How do I filter servers needing attention?**
A: Click the **Show them** button on the rose attention banner (it filters to OFFLINE if any, otherwise DEGRADED), or click the status chips in the Fleet health card (they show counts per status).

**Q: How many servers per page?**
A: 9 per page (`PAGE_SIZE = 9`), with pagination controls shown when there is more than one page.

**Q: What is the difference between "Tunnel up/down" filter and "Setup type"?**
A: Setup type filters ORIGIN vs GUARD. Tunnel state filters Guard servers by `tunnelUp` (true/false). The tunnel state select is hidden when setup type is set to Origin, and selecting Origin clears it.

**Q: Can I see all servers' capacity on the dashboard?**
A: The Dashboard's Protected servers widget shows up to 6 org-wide servers with status/reachability/safe capacity/latency/load/last-hour events and links to `/servers`; the full cards, actions, and measurements are on this Servers page.

#### N. Common Errors and Troubleshooting

| Error / situation                  | Cause / condition                                                          | What the user sees                                                                                                                                                                                                                              | Recovery                              |
| ---------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Load fails                         | `GET /servers` rejects (non-silent)                                        | ErrorState in grid with parsed message + toast "Failed to load servers"                                                                                                                                                                         | Click Try again / Refresh.            |
| Probe: ownership required          | 409 or `OWNERSHIP_REQUIRED`                                                | Card: opens DNS modal + toast "Verify domain ownership first / Capacity can only be measured for verified domains."; Drawer: ownership alert                                                                                                    | Complete DNS ownership verification.  |
| Probe: too frequent                | 429 or `PROBE_TOO_FREQUENT`                                                | Toast "Please wait {s}s before measuring again" (card, if retryAfterSec) or "Please wait before measuring again"; drawer cooldown countdown                                                                                                     | Wait for cooldown to finish.          |
| Probe: server not found            | 404                                                                        | Toast "Server not found / It may have been deleted." (card includes desc; drawer closes)                                                                                                                                                        | Refresh list.                         |
| Probe: other failure               | Any other error                                                            | Toast "Could not start the measurement" + message                                                                                                                                                                                               | Retry.                                |
| Probe timeout in UI                | No `lastProbeAt` update within 150 s                                       | Info toast "Measurement is taking longer than expected / No result yet. Check back in a minute or try again."                                                                                                                                   | Check back or try again.              |
| DNS load failed                    | `GET /servers/:id/dns` rejects                                             | Modal error "Couldn’t load the DNS instructions for this server." + toast; Try again button                                                                                                                                                     | Click Try again.                      |
| Verify failed                      | `POST /verify` rejects                                                     | Toast "Verification failed" + parsed message; 429 starts cooldown                                                                                                                                                                               | Wait/retry.                           |
| Verify too many checks             | 429 with retryAfterSec                                                     | Buttons show countdown suffix and cooldown text                                                                                                                                                                                                 | Wait.                                 |
| Add/Edit field errors              | Client validation or backend `errors[]`                                    | Red field error text; form-level `(body)` error box; error toast                                                                                                                                                                                | Fix inputs.                           |
| Guard add tunnel failed            | Server created but `enable-tunnel` call failed                             | Toast "Server created, but enabling the tunnel failed" + message; server exists in list                                                                                                                                                         | Open the card's Enable tunnel action. |
| Guard probe requested              | Guard server cannot be probed (`PROBE_NOT_AVAILABLE_FOR_GUARD` map exists) | Card hides Measure for Guard servers; drawer probe controls hidden unless capability allows                                                                                                                                                     | Not available for Guard.              |
| Enable tunnel token already issued | `AGENT_TOKEN_ALREADY_ISSUED`                                               | Opening via card shows modal without token + "Token was issued previously and cannot be retrieved for security."; Tunnel modal's Enable & Generate shows warning toast "Token already issued / Token must be rotated to change command format." | Use Rotate Token.                     |
| Copy failed                        | Clipboard blocked                                                          | Toast "Copy failed / Your browser blocked clipboard access" (CopyButton) or "Failed to copy to clipboard" (Tunnel modal)                                                                                                                        | Copy manually / allow clipboard.      |
| Delete 404                         | Server already deleted elsewhere                                           | Info toast "Server already deleted" + domain; removes from list                                                                                                                                                                                 | —                                     |
| Delete failed                      | Other error                                                                | Toast "Could not delete server" + message                                                                                                                                                                                                       | Retry.                                |
| Disable agent failed               | `disable-agent` rejects                                                    | Toast "Failed to disable the Agent" + parsed message                                                                                                                                                                                            | Retry.                                |
| Detail 404                         | Server not in org / deleted                                                | Toast "Server not found / It may have been deleted." and drawer closes                                                                                                                                                                          | Refresh.                              |
| Heartbeat load fails               | `GET /heartbeats` rejects                                                  | ErrorState with parsed message + retry, inside the heartbeat section                                                                                                                                                                            | Click retry / change range.           |

#### O. Related Pages

- **Dashboard (`/dashboard`, Page 01)** — its Protected servers widget and attention items link here; dashboard shows aggregate server health and top servers summary.
- **Policies (`/policies`, Page 05)** — protection behavior that applies to protected servers; not linked directly from this page.
- **Security Events (`/security-events`, Page 03)** — events are filtered by server in a dropdown populated from this page's server list (`listServers`).
- **Reports / Simulations / Behavior** — may reference servers in their own contexts (documented on their pages).

#### P. Implementation Notes and Confidence

- **Verified:** Full page and all `pages/servers/*` components; role gating (OWNER/ADMIN for management; `servers:enable-agent` for agent actions); all endpoints, query parameters, form validation, delete confirmation normalization, DNS verification flow, Guard tunnel flow, Origin Probe flow with 150-second watchdog and 15-second polling, socket events/merge helpers, fallback polling intervals (45 s idle / 15 s probing), page size 9, and all labels/messages listed above.
- **Verified:** `useServerSocket.ts` is defined but not imported anywhere in `frontend/src`; `ServersPage.tsx` registers its own socket listeners.
- **Verified nuance:** `ServerDetailDrawer` renders `HeartbeatCharts` in both the Origin capacity block (gated by `capabilities?.ORIGIN_PROBE ?? !isGuard`) and the Guard agent block. Heartbeat controls are not hidden for Origin servers when the capability gate passes.
- **Verified nuance:** The Guard card tunnel button requires both manager role (`canManage`) and the page passing `onTunnel` (gated by `servers:enable-agent`). The drawer's Guard agent buttons are gated only by `canAgent`, not `canManage`.
- **Partially Verified:** The backend-defined meaning/thresholds for `probeRecommendation`, `probeConfidence`, `safeRequestsPerSecond`, `currentStep` transitions, heartbeat retention, and setup-mode capability restrictions are displayed but not computed in the frontend. The frontend relies on the backend for these values and for the Socket.IO events. Backend files were not inspected.
- **Screenshot note:** One Arabic RTL Servers screenshot (image-10) was supplied; widget-level visual differences beyond the implementation were not independently verified. No server-side behavior beyond the frontend contract is documented.
- **No backend files were inspected.**

---

### Page 05 — Policies / السياسات

#### A. Purpose

The Policies page ("Protection Policies") is where the organization's 24 policy settings are viewed and edited: risk-score thresholds that map a score (0–100) to Allow / Rate limit / Challenge / Block, challenge behavior, AI anomaly detection, soft/hard rate limits, automatic bans, server capacity overrides, and Behavior Tracking settings (including the legal acknowledgment, excluded paths, and the per-server tracking script snippet). Changes are saved as a single PATCH containing only modified fields, with per-section reset and full reset-to-defaults options.

#### B. Page Location

- **Root component:** `frontend/src/pages/PoliciesPage.tsx` (route `/policies`; sidebar group Infrastructure — "Policies / السياسات").
- **Dedicated folder `frontend/src/pages/policies/`:**
  - `form.ts` — `NUM_META` (numeric field definitions, ranges, units, nullable), `BOOL_KEYS`, `toDraft`, `parseInt10`, `validate`, `validateExcludedPath`, `buildPatch`.
  - `blocks.tsx` — `Section` and `ToggleRow`.
  - `BehaviorTrackingSection.tsx` — Behavior Tracking section, legal warning modal, tracking script snippet UI.
- **Directly imported frontend modules:** `frontend/src/services/policiesService.ts`, `frontend/src/services/serversService.ts` (`listServers`), `frontend/src/services/apiError.ts` (`parseApiError`), `frontend/src/utils/format.ts` (`formatNumber`, `timeAgo`), `frontend/src/store/authStore.ts` (`selectUserRole`).
- **Shared components:** `frontend/src/components/ui/kit.tsx` (PageShell, PageHeader, Card, Button, Field, TextInput, Toggle, Modal, SelectInput, Skeleton, ErrorState), `frontend/src/components/ui/Toast.tsx`.
- **Locales:** `frontend/src/locales/en/policies.json`, `frontend/src/locales/ar/policies.json`.
- **Screenshot:** none of the supplied screenshots depicts the Policies page; documented from source only.

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — sliders icon, title "Protection Policies / سياسات الحماية", subtitle "Tune how the Gateway turns a risk score into a decision for your organization." Actions: **Reload** (refresh icon) and **Reset to defaults** (danger, rotator icon; editors only).
2. **Read-only banner** (conditional) — lock icon + "Your role has read-only access. Ask an Owner, Admin or Analyst to change these settings." when the role cannot edit.
3. **Loading/error** — skeleton layout while loading; ErrorState card with retry when loading failed and no policy exists.
4. **Risk thresholds card** (full width) — zone preview bar + four zone legend items + three numeric inputs with range sliders.
5. **Two-column grid:**
   - Challenges card
   - AI anomaly detection card
   - Rate limiting card
   - Automatic bans card
6. **Server capacity card** (full width).
7. **Behavior tracking card** (full width; contains master toggle, conditional Tracking Script panel, retention/sample rate fields, excluded paths list, three toggles).
8. **Last saved changes card** (conditional; appears after a mutation returned changes) with dismiss X.
9. **"Policy last updated {time ago}"** centered line.
10. **Sticky unsaved-changes bar** (conditional, editors only, fixed bottom center) with change count, hint, **Discard** and **Save**.
11. **Reset confirmation modal** (for full reset or a section reset).
12. **Legal & Privacy Notice modal** (inside Behavior tracking when enabling tracking).

#### D. Sections

##### D.1 Risk Thresholds

- Description: "A request's risk score (0–100) decides what happens to it."
- **Zone preview:** horizontal bar split into 4 colored zones computed live from the draft (falling back to saved policy values when a threshold field has a validation error): Allow (emerald, `0 – allow`), Rate limit (amber, `allow+1 – rate`), Challenge (indigo, `rate+1 – challenge`), Block (rose, `challenge+1 – 100`). Widths are proportional; each segment has a `title` tooltip "{name}: {range}". Legend below shows dot, name, and range for each zone.
- **Three numeric fields with sliders:**
  - **Allow up to** (`allowMaxScore`, 0–99, unit pts)
  - **Rate-limit up to** (`rateLimitMaxScore`, 0–99, pts)
  - **Challenge up to** (`challengeMaxScore`, 0–99, pts)
  - Each field: label, validation error, hint = field hint + "Default: {value} pts" (default value from `GET /policies/defaults`), numeric text input with inline unit, and a range slider `0–99` synced to the input. Modified fields get an amber border.
- Section header action **Reset section** resets the three threshold fields (via confirmation modal).

##### D.2 Challenges

- Description: "Silent verification for visitors the Gateway is unsure about."
- **Silent JS challenge** toggle (`enableJsChallenge`) — "Runs invisibly in the browser to filter simple bots."
- **Challenge all new visitors** toggle (`challengeAllVisitors`) — "Every first-time visitor gets one silent check, then a clearance."
- **Clearance lifetime** (`passTokenTtlMinutes`, 1–1440, unit min) — "How long a visitor who passed the challenge stays cleared."
- Reset section includes these three fields.

##### D.3 AI Anomaly Detection

- Description: "Behavioral model that adds a signal to the risk score."
- **Use AI anomaly score** toggle (`enableAiAnomaly`) — "When off, decisions rely on rules and reputation only."
- Cyan note: "The AI score is only one signal. The final decision always comes from the risk engine and these thresholds."
- Reset section resets `enableAiAnomaly`.

##### D.4 Rate Limiting

- Description: "Per-IP request limits. The soft limit slows traffic, the hard limit caps it."
- Numeric fields (each with hint including default + unit):
  - **Soft limit — requests** (`rateLimitRequests`, 1–100,000, unit req)
  - **Soft limit — window** (`rateLimitWindowSec`, 1–3600, unit sec)
  - **Hard limit — requests** (`maxRequestsPerIp`, 1–1,000,000, unit req)
  - **Hard limit — window** (`maxRequestsWindowSec`, 1–3600, unit sec)
- **Ban on hard limit** toggle (`banOnMaxRequests`) — "Ban the device when it exceeds the hard limit."
- Reset section includes all five fields.

##### D.5 Automatic Bans

- Description: "When repeat offenders are banned, and for how long."
- Numeric fields:
  - **Auto-ban after failures** (`autoBanAfterFails`, 1–20, unit fails) — "Failed advanced checks before a device is banned."
  - **Temporary ban length** (`temporaryBanMinutes`, 1–10,080, unit min) — "Duration of an automatic temporary ban."
  - **Permanent ban score** (`permanentBanScore`, 1–10, unit score) — "Reputation score (1–10) that triggers a permanent ban."
- Reset section includes these three fields.

##### D.6 Server Capacity

- Description: "Used to warn you before an origin server is overwhelmed."
- **Server capacity override** (`maxServerRps`, 1–1,000,000, unit req/s, nullable) — "Leave empty to use the capacity detected for each server." Empty input is allowed and displayed with placeholder "auto" / Arabic "تلقائي"; saved as `null`.
- **Capacity warning at** (`capacityWarnPercent`, 1–100, unit %) — "Notify when server load reaches this percentage."
- Reset section includes both fields.

##### D.7 Behavior Tracking (`BehaviorTrackingSection.tsx`)

- Description: "Configure visitor behavioral data collection and install the tracking script." Section icon Activity; **Reset section** button resets all 7 behavior keys (`enableBehaviorTracking`, `behaviorRetentionDays`, `behaviorSampleRate`, `behaviorExcludedPaths`, `behaviorCollectMouse`, `behaviorRequireConsent`, `behaviorUseBeacon`).
- **Master toggle — Enable behavior tracking** (`enableBehaviorTracking`, bound to the saved `policy.enableBehaviorTracking`, not the draft): hint "Collect visitor behavioral signals according to the settings below. Requires explicit legal acknowledgment."
  - Turning it **on** does not PATCH directly; it opens the **Legal & Privacy Notice** modal (amber tone, warning icon, 6 bullet points, Cancel + **I Understand & Enable Tracking**). Confirming calls `PATCH /policies/me {enableBehaviorTracking: true}`; on success the modal closes, the saved policy updates and the tracking script panel appears/fetches; on failure the modal stays open and an error toast is shown ("You are not allowed to edit policies" for 403, else "Could not save policy").
  - Turning it **off** immediately PATCHes `{enableBehaviorTracking: false}` and hides the tracking script panel after success.
- **Legal & Privacy Notice modal content (English locale):** intro "Before enabling Behavior Tracking, ensure your company has the proper legal basis to collect visitor data…"; bullets: company responsibility for legal compliance; must provide an appropriate Privacy Policy; ensure consent/notice mechanism where required; review Require Visitor Consent setting (disabling is not authorization to bypass consent rules); review Excluded Paths so sensitive pages are not tracked; Zero Plus provides technical tools and does not determine legal compliance. (Note: the Arabic locale's confirm button still reads "I Understand & Enable Tracking" in English.)
- **Tracking Script panel** — rendered only when the **saved** `policy.enableBehaviorTracking` is true:
  - Header "Tracking Script" + "Install this script on your site to send behavioral telemetry."; **Reload script** button; server select (options from `listServers({limit:100})`, first server selected by default; select shown only if servers exist) — changing the server refetches the snippet.
  - Loads `GET /behavior/servers/:serverId/snippet` when the panel opens and when the selected server changes.
  - States: skeleton while servers load; "Add a server first to view its tracking snippet." if none; skeleton while snippet loads; ErrorState with retry on failure (503 shows special text "Tracking script generation is currently unavailable (BEHAVIOR_TRACKER_SCRIPT_URL is not configured).").
  - On success shows: Domain chip, Tracking ID chip (monospace cyan), **Script URL** (LTR monospace, copy button), **HTML Snippet** (scrollable `<pre>`, copy button), **Installation instructions** ordered list (from the backend). Copy buttons show a check + "Copied" for 2 seconds; clipboard errors are silently ignored.
- **Retention period** (`behaviorRetentionDays`, 1–365, unit days) — "Days to retain behavior data before cleanup."
- **Sample rate** (`behaviorSampleRate`, 0–100, unit %) — "Percentage of visits sampled (0 = none, 100 = all)."
- **Excluded paths** (`behaviorExcludedPaths`, string[]):
  - Hint: "Paths starting with / excluded from tracking during ingestion. Changing this does not delete previously stored data."
  - Text input (placeholder `/checkout`, Enter adds) + **Add path** button (disabled when empty or read-only/saving).
  - Validation (per path): 1–200 characters, must start with `/`, no spaces/`?`/`#`, not duplicate, max 100 paths. Errors shown under the field; max-100 error is also tracked against the array.
  - Added paths show as LTR monospace chips with a trash remove button (editors only). Remove is disabled while saving.
- Toggles with "modified" amber dot when changed from saved policy:
  - **Collect mouse behavior** (`behaviorCollectMouse`) — "Optional additional behavioral data; not required for basic tracking."
  - **Require visitor consent** (`behaviorRequireConsent`) — "Wait for visitor consent before collecting data. Setting this to false does not exempt your site from legal consent requirements."
  - **Use sendBeacon** (`behaviorUseBeacon`) — "Send tracking payloads reliably using navigator.sendBeacon when available."

##### D.8 Last Saved Changes Card

- Appears after a successful save, reset, or tracking toggle when the response `changes[]` is non-empty.
- Title "Last saved changes", dismiss X button (aria "Dismiss").
- Each row: field key (monospace), old value, →, new value (emerald). Arrays joined by ", " (empty array `[]`); `null` rendered as "auto".

##### D.9 Sticky Unsaved Changes Bar

- Visible only for editors (`OWNER`/`ADMIN`/`ANALYST`) and when the computed patch has at least one field.
- Text: "{count} unsaved change(s)" and subtext "Review and save to apply" or, when client validation errors exist, "Fix the highlighted fields to save".
- **Discard** (ghost, undo icon) resets the draft to the saved policy and clears server errors (disabled while saving).
- **Save** (primary, save icon) calls `PATCH /policies/me` with the diff-only patch; disabled when client errors exist; spinner while saving.

##### D.10 Reset Confirmation Modal

- Opened from **Reset to defaults** (`fields = null`) or a section's **Reset section** (`fields = [keys...]`).
- Full reset: title "Reset all policies?", description "Every setting returns to its default value. This applies immediately to the Gateway.", danger button **Reset everything**.
- Section reset: title "Reset section settings?", description "Reset the {{count}} settings in this section to their default values.", danger button **Reset section**.
- Cancel closes (disabled while saving; modal close blocked while saving).
- Confirm calls `POST /policies/me/reset {confirm: true, fields?}`; success applies the returned policy/draft/changes and closes; failure toast "Reset failed" + parsed message.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                                   | Location                                              | Purpose                                    | Behavior / conditions                                                                               |
| --- | --------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 1   | **Reload / إعادة تحميل**                                                          | Header                                                | Reload policy + defaults                   | Disabled while loading or saving; discards draft.                                                   |
| 2   | **Reset to defaults / استعادة الافتراضي**                                         | Header                                                | Open full reset modal                      | Editors only; disabled while loading/saving.                                                        |
| 3   | **Reset section / استعادة افتراضي القسم**                                         | Section headers (7 sections)                          | Open reset modal for that section's fields | Editors only; disabled while saving or toggling tracking.                                           |
| 4   | Numeric text inputs + range sliders                                               | Thresholds (3 sliders + inputs), other numeric fields | Edit policy values                         | Disabled for read-only users or while saving. Sliders only for thresholds (0–99).                   |
| 5   | Toggles (challenges, AI, ban-on-hard-limit, behavior collectMouse/consent/beacon) | Sections                                              | Edit boolean policy fields                 | Disabled read-only/saving.                                                                          |
| 6   | **Enable behavior tracking** toggle                                               | Behavior card                                         | Request enabling tracking                  | On → opens Legal & Privacy Notice modal; Off → immediate PATCH. Disabled read-only/saving/toggling. |
| 7   | **Cancel** / **I Understand & Enable Tracking**                                   | Legal modal footer                                    | Decline / confirm enable                   | Confirm shows spinner; Cancel/spinner disables close while pending.                                 |
| 8   | **Reload script**                                                                 | Tracking Script panel                                 | Refetch snippet for selected server        | Disabled while snippet loading.                                                                     |
| 9   | Server select                                                                     | Tracking Script panel                                 | Choose server for snippet                  | Refetches on change; disabled while snippet loading.                                                |
| 10  | Copy buttons (Script URL / HTML Snippet)                                          | Tracking Script panel                                 | Copy text                                  | Shows "Copied" check for 2 s; errors ignored.                                                       |
| 11  | **Add path** + path input (Enter)                                                 | Excluded paths                                        | Add excluded path                          | Validates then appends to draft; disabled empty/read-only/saving.                                   |
| 12  | Trash icon on path chip                                                           | Excluded paths                                        | Remove path                                | Editors only; disabled while saving.                                                                |
| 13  | **Discard / تراجع**                                                               | Sticky bar                                            | Discard all unsaved edits                  | Resets draft to saved policy; disabled while saving.                                                |
| 14  | **Save / حفظ**                                                                    | Sticky bar                                            | Save changed fields                        | PATCH `/policies/me` with diff; disabled on client errors; spinner while saving.                    |
| 15  | **Dismiss (X)**                                                                   | Last saved changes card                               | Hide the change list                       | Clears local `lastChanges`.                                                                         |
| 16  | **Cancel** / **Reset everything** / **Reset section**                             | Reset modal footer                                    | Confirm/cancel reset                       | Confirm spinner while saving.                                                                       |

#### F. Forms and Modals

- **Policy edit form** — the whole page is an edit form. Draft state is initialized from `GET /policies/me`; numeric fields hold strings, booleans hold booleans, excluded paths hold an array.
  - **Numeric validation ranges and units** (`NUM_META` in `form.ts`):

| Field                   | Min | Max       | Unit  | Nullable |
| ----------------------- | --- | --------- | ----- | -------- |
| `allowMaxScore`         | 0   | 99        | pts   | no       |
| `rateLimitMaxScore`     | 0   | 99        | pts   | no       |
| `challengeMaxScore`     | 0   | 99        | pts   | no       |
| `passTokenTtlMinutes`   | 1   | 1440      | min   | no       |
| `rateLimitRequests`     | 1   | 100,000   | req   | no       |
| `rateLimitWindowSec`    | 1   | 3600      | sec   | no       |
| `maxRequestsPerIp`      | 1   | 1,000,000 | req   | no       |
| `maxRequestsWindowSec`  | 1   | 3600      | sec   | no       |
| `maxServerRps`          | 1   | 1,000,000 | req/s | **yes**  |
| `capacityWarnPercent`   | 1   | 100       | %     | no       |
| `autoBanAfterFails`     | 1   | 20        | fails | no       |
| `temporaryBanMinutes`   | 1   | 10,080    | min   | no       |
| `permanentBanScore`     | 1   | 10        | score | no       |
| `behaviorRetentionDays` | 1   | 365       | days  | no       |
| `behaviorSampleRate`    | 0   | 100       | %     | no       |

- **Boolean fields (8):** `enableJsChallenge`, `challengeAllVisitors`, `banOnMaxRequests`, `enableAiAnomaly`, `enableBehaviorTracking`, `behaviorCollectMouse`, `behaviorRequireConsent`, `behaviorUseBeacon`.
- **Cross-field validation:** `allowMaxScore ≤ rateLimitMaxScore` ("Must be ≤ the rate-limit threshold"), `rateLimitMaxScore ≤ challengeMaxScore` ("Must be ≤ the challenge threshold"), hard-limit rate (`maxRequestsPerIp / maxRequestsWindowSec`) must be ≥ soft-limit rate ("Hard limit rate must not be lower than the soft limit rate") — shown on `maxRequestsPerIp`. All numeric fields require a whole number within their min/max ("Whole number between {min} and {max}").
- **Dirty tracking:** `buildPatch` compares each numeric field (empty string → `null`), each boolean, and the excluded paths array (order-sensitive) against the saved policy; only differences are sent. Modified numeric fields get an amber border; modified toggles show an amber dot.
- **Unsaved navigation protection:** when dirty, a `beforeunload` handler calls `preventDefault()` (browser generic leave-site prompt; no custom SPA-route blocker).
- **Server field errors:** if the API returns field errors they are shown under the fields; errors keyed like `behaviorExcludedPaths.N` also surface on the excluded-paths field.
- **Reset modal** (D.10).
- **Legal & Privacy Notice modal** (D.7).

#### G. Filters, Tabs, Dropdowns, and Controls

There are no list filters or tabs. Controls are the policy inputs described above, plus the server-selection dropdown inside the Tracking Script panel. No persisted per-user settings exist on this page other than the policy itself.

#### H. Navigation and Destinations

- No in-page links to other dashboard routes. The tracking snippet includes a Script URL and HTML snippet as copyable text (not rendered as a clickable link).
- Sidebar/Command Palette provide standard navigation. The Dashboard's Protection status "Manage →" link and `SURGE_DETECTED` attention link navigate to `/policies`.

#### I. Data Displayed

API calls (`policiesService.ts`):

- `GET /policies/me` → current policy object (all 24 fields plus `id`, `organizationId`, `createdAt`, `updatedAt`).
- `GET /policies/defaults` → default values for all `PolicyValues` fields.
- `PATCH /policies/me` with diff body → `{message, data: Policy, changes[]}`.
- `POST /policies/me/reset` with `{confirm: true, fields?}` → same mutation shape.
- `GET /behavior/servers/:serverId/snippet` → `{serverId, domain, trackingId, setupMode, enabled, scriptUrl, snippet, config{...}, instructions[]}`.
- `GET /servers?limit=100` (via `listServers`) → server list for the snippet selector.

Displayed values include each field's label, hint, default value, unit, current draft value, validation errors, modified state, the computed risk-zone preview, the full list of last saved changes, and the policy `updatedAt` relative time.

#### J. Settings

Every setting on this page is an organization policy field persisted through `PATCH /policies/me` or reset through `POST /policies/me/reset`. Key settings and where they live:

| Setting                                                                 | Section              | Notes                                                                           |
| ----------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------- |
| Allow/Rate-limit/Challenge thresholds                                   | Risk thresholds      | 0–99, ordered; zone preview updates live.                                       |
| Silent JS challenge / Challenge all new visitors / Clearance lifetime   | Challenges           | Toggles + minutes TTL.                                                          |
| Use AI anomaly score                                                    | AI anomaly detection | Toggle.                                                                         |
| Soft/hard limits + Ban on hard limit                                    | Rate limiting        | Requests/window pairs + toggle.                                                 |
| Auto-ban after failures / Temporary ban length / Permanent ban score    | Automatic bans       | Numbers.                                                                        |
| Server capacity override / Capacity warning at                          | Server capacity      | Override nullable (empty = auto).                                               |
| Enable behavior tracking                                                | Behavior tracking    | Requires legal modal confirmation to turn on; snippet shown when saved enabled. |
| Retention / sample rate / excluded paths / mouse / consent / sendBeacon | Behavior tracking    | Draft changes saved via main Save bar.                                          |

#### K. Conditional and Hidden Functionality

- **Read-only users** (any role other than OWNER/ADMIN/ANALYST): read-only banner, all inputs/sliders/toggles disabled, reset buttons hidden, sticky save bar hidden. They can still view the tracking script panel if tracking is enabled.
- **Sticky bar** only for editors with dirty draft.
- **Last saved changes card** only when the last response returned changes (and until dismissed).
- **Tracking Script panel** only when the saved policy's `enableBehaviorTracking` is true.
- **Server select** in snippet panel only when at least one server exists.
- **Snippet reload** button only when a server is selected.
- **Legal modal** only on enable attempt; not on disable.
- **Edit-only notices:** modified indicators, threshold error-based zone fallback, etc.
- **No custom leave-page confirmation** beyond the native `beforeunload` prompt; navigating within the SPA discards the draft without a custom dialog.

#### L. States

| State                     | Where                | Behavior                                                                                                                               |
| ------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Initial loading           | Page                 | Three skeleton blocks (one tall, two side by side); inputs disabled while loading.                                                     |
| Load failure, no policy   | Page                 | Card with ErrorState (message + Try again) + toast "Failed to load policy".                                                            |
| Save failure              | Sticky bar / fields  | Toast "Could not save policy" (or "You are not allowed to edit policies" on 403) + message; server field errors displayed; draft kept. |
| Save success, no changes  | Toast                | Info toast with backend message (e.g., if nothing actually changed).                                                                   |
| Save success with changes | Toast + card         | Success toast with backend message + "{count} setting(s) updated"; "Last saved changes" card.                                          |
| Reset success             | Toast + card         | Same as save success; modal closes.                                                                                                    |
| Reset failure             | Toast                | "Reset failed" + message; modal stays open.                                                                                            |
| Tracking toggle failure   | Legal modal / toast  | Error toast; modal stays open when enabling failed.                                                                                    |
| Snippet 503               | Snippet panel        | ErrorState with special unavailable message.                                                                                           |
| Snippet error (other)     | Snippet panel        | ErrorState with parsed message + retry.                                                                                                |
| Clipboard failure         | Snippet copy buttons | Silently ignored (no toast).                                                                                                           |
| Policy read-only          | Whole page           | Lock banner; disabled controls; no save bar/reset buttons.                                                                             |
| Dirty                     | Bottom               | Sticky unsaved bar appears; beforeunload guard active.                                                                                 |

#### M. Common Questions (FAQ)

**Q: Where do I enable or disable AI anomaly detection / surge detection?**
A: AI anomaly detection is toggled here on the Policies page → **AI anomaly detection** → **Use AI anomaly score** (then **Save**). Note: this page's field is `enableAiAnomaly`; the Dashboard "Protection status" card reflects this setting. (The Dashboard's separate "Surge detection" indicator is not one of the editable fields on this Policies page implementation — the 24 policy fields listed above do not include a surge-detection toggle.)

**Q: How do I enable Behavior Tracking?**
A: Policies page → **Behavior tracking** card → toggle **Enable behavior tracking** on. A **Legal & Privacy Notice** modal opens; read it and click **I Understand & Enable Tracking** to confirm. Only then does the frontend send `PATCH /policies/me {enableBehaviorTracking: true}`. Once saved, the **Tracking Script** panel appears with the server selector, script URL, HTML snippet, and installation instructions. To turn it off, toggle it off; it applies immediately without a modal.

**Q: Where do I get the tracking script / snippet for my site?**
A: Enable behavior tracking (see above), then in the **Tracking Script** panel choose the server from the dropdown and copy the **Script URL** or **HTML Snippet** with the Copy buttons. If no servers exist it says "Add a server first to view its tracking snippet." If the backend reports 503 it shows "Tracking script generation is currently unavailable (BEHAVIOR_TRACKER_SCRIPT_URL is not configured)." Use **Reload script** to refetch.

**Q: How do I change the risk score thresholds that decide Allow / Rate limit / Challenge / Block?**
A: In **Risk thresholds**, edit **Allow up to**, **Rate-limit up to**, and **Challenge up to** (text or slider). The colored preview bar and zone legend update live. You must keep allow ≤ rate-limit ≤ challenge; above the challenge threshold requests are blocked. Click **Save** in the sticky bar at the bottom.

**Q: How do I save my changes?**
A: When you change any field, a sticky bar appears at the bottom: "{n} unsaved changes" with **Discard** and **Save**. Only changed fields are sent (`PATCH /policies/me`). If there are validation errors the Save button is disabled and the bar tells you to fix highlighted fields. You can also close/refresh the page and the browser will prompt because of unsaved changes (beforeunload).

**Q: How do I reset one section or the whole policy?**
A: Use **Reset section** in the header of a card to reset that card's fields, or **Reset to defaults** at the top right for all policy settings. Both open a confirmation modal (`POST /policies/me/reset` with `confirm: true` and optional `fields`). For a full reset the description warns it applies immediately to the Gateway.

**Q: I edited settings but the Save button is disabled — why?**
A: Client validation failed: a numeric field is missing/out of range, threshold ordering is wrong, hard-limit rate is lower than soft-limit rate, or an excluded path is invalid/duplicated/over 100 entries. Fix the highlighted fields. Also make sure you are not read-only (only OWNER/ADMIN/ANALYST can edit).

**Q: Why can't I edit anything?**
A: Your role is not OWNER, ADMIN or ANALYST. The read-only banner says "Your role has read-only access. Ask an Owner, Admin or Analyst to change these settings." Inputs are disabled and reset/save controls are hidden.

**Q: What does "Server capacity override — Leave empty to use the capacity detected for each server" mean?**
A: `maxServerRps` is nullable. Leave the field empty (placeholder "auto / تلقائي") to use the automatically measured capacity per server; enter a whole number 1–1,000,000 to override it. Empty saves as `null`.

**Q: How do the soft and hard rate limits relate?**
A: Soft limit: requests per window (`rateLimitRequests` / `rateLimitWindowSec`); hard limit: requests per window (`maxRequestsPerIp` / `maxRequestsWindowSec`). Validation requires the hard-limit rate (requests/seconds) to be at least the soft-limit rate. **Ban on hard limit** toggles whether exceeding the hard limit triggers a ban.

**Q: How do I exclude paths from behavior tracking?**
A: In the Behavior tracking card → **Excluded paths**, type a path starting with `/` (e.g., `/checkout`) and press Enter or click **Add path**. Paths must be 1–200 characters, start with `/`, contain no spaces, `?` or `#`, not duplicate an existing entry, and the list can hold at most 100 paths. Remove one by clicking the trash icon on its chip. Remember to click **Save** in the sticky bar. The hint notes changing this does not delete previously stored data.

**Q: What does "I Understand & Enable Tracking" do?**
A: It closes the Legal & Privacy Notice modal only after successfully enabling behavior tracking via PATCH; it is the explicit acknowledgment required by the frontend before sending the enable request.

**Q: Why is the admin/security policy last updated time shown?**
A: At the bottom: "Policy last updated {time ago}" from `policy.updatedAt`. It refreshes after each successful save/reset. Also "Last saved changes" lists the field diffs from the most recent mutation.

**Q: Can I set thresholds out of order (e.g., allow 80, rate-limit 50)?**
A: No. Validation marks "Allow up to" if allow > rate-limit, and "Rate-limit up to" if rate-limit > challenge. The zone preview uses effective values and the Save button is disabled until fixed.

#### N. Common Errors and Troubleshooting

| Error / situation                | Cause                                                                      | What the user sees                                                                                                  | Recovery                                   |
| -------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Load failure                     | `GET /policies/me` or `/policies/defaults` rejects                         | ErrorState card (if no policy) + toast "Failed to load policy" + message                                            | Click Try again / Reload.                  |
| Save rejected (403)              | Role not allowed by backend                                                | Toast title "You are not allowed to edit policies" + message                                                        | Ask an owner/admin; no partial save.       |
| Save rejected (validation/other) | Backend 400 etc.                                                           | Toast "Could not save policy" + message; field errors inline if provided                                            | Correct fields and retry.                  |
| Reset rejected                   | Backend error                                                              | Toast "Reset failed" + message; modal remains open                                                                  | Retry/close.                               |
| Tracking toggle 403/error        | PATCH rejected                                                             | Toast forbidden/saveFailed + message; modal stays open (enable) or toggle stays off                                 | Resolve permissions/errors.                |
| Snippet 503                      | Backend `BEHAVIOR_TRACKER_SCRIPT_URL` not configured (message from locale) | ErrorState in snippet panel with the special unavailable message                                                    | Ask operator to configure; retry.          |
| Snippet load error               | Any other snippet error                                                    | ErrorState with parsed message + retry                                                                              | Click retry / Reload script.               |
| No servers                       | `listServers` returned empty or failed                                     | "Add a server first to view its tracking snippet." (failed list silently treated as empty)                          | Add a server on `/servers`.                |
| Invalid excluded path            | Client validation                                                          | Path error under Excluded paths (`Path must …`, duplicate, max 100)                                                 | Correct the path.                          |
| Invalid numeric / ordering       | Client validation                                                          | "Whole number between {min} and {max}", "Must be ≤ …", "Hard limit rate must not be lower than the soft limit rate" | Fix the highlighted field.                 |
| Clipboard blocked                | Browser denies clipboard                                                   | No feedback (errors ignored for snippet copy)                                                                       | Copy manually.                             |
| Unsaved changes on close         | Dirty state                                                                | Browser's generic beforeunload prompt                                                                               | Stay or leave; draft is lost if you leave. |
| Read-only role                   | Not OWNER/ADMIN/ANALYST                                                    | Lock notice, disabled controls                                                                                      | Ask for role change.                       |

#### O. Related Pages

- **Behavior (`/behavior`, Page 14)** — analytics/visualization of collected behavior data (separate from these settings). Requires `behavior:view`.
- **Dashboard (`/dashboard`, Page 01)** — the Protection status card displays whether a security policy, AI anomaly, and surge detection are enabled and links here with "Manage →".
- **Servers (`/servers`, Page 04)** — the tracking snippet server selector uses the same servers; capacity override relates to server capacity.
- **Security Events (`/security-events`, Page 03)** — decisions (ALLOW / RATE_LIMIT / CHALLENGE / BLOCK) reflect these thresholds.

#### P. Implementation Notes and Confidence

- **Verified:** Full `PoliciesPage.tsx`, `pages/policies/*`, `policiesService.ts`, and English/Arabic locale labels; role gating (`OWNER`/`ADMIN`/`ANALYST` can edit), field metadata/ranges/units, validation rules incl. cross-field ordering and hard/soft rate comparison, diff-only PATCH, `beforeunload` guard, reset modal for all/section fields, behavior legal modal flow (enable requires confirmation; disable immediate), snippet endpoint and states, copy behavior, all API endpoints.
- **Verified discrepancy/note:** The Dashboard's Protection status includes a `surgeDetectionEnabled` indicator, but the Policies page implementation has no surge-detection field; this page's editable policy fields are the 24 listed above.
- **Verified nuance:** The Behavior master toggle is bound to the saved `policy.enableBehaviorTracking`, not the draft; changing it sends its own PATCH immediately (after the legal modal when enabling) rather than using the sticky Save bar.
- **Verified nuance:** The Arabic locale's legal modal confirm label is the English string "I Understand & Enable Tracking" (not translated in `ar/policies.json`).
- **Verified nuance:** Copy errors in the snippet panel are silently ignored (unlike Servers' CopyButton which toasts an error).
- **Partially Verified:** Backend-side semantics of each policy field (how the Gateway enforces them, actual defaults returned by `/policies/defaults`, and exact error payloads) are not defined in the frontend; the frontend displays and validates them as described. Backend files were not inspected.
- **No backend files were inspected.**

---

### Page 06 — Reputation / سمعة الأجهزة

#### A. Purpose

The Reputation page ("Device Reputation") shows every device (IP / fingerprint) the Gateway has seen for the organization, with its trust score (1–10), score band, ban status, failed checks, request count, and last-seen time. Owners, Admins, and Analysts can ban or lift bans, mark/unmark devices as trusted (allowlist), and reset a device's reputation. Every user can open a device's detail drawer to see identity/activity details and recent challenge history, and jump to that device's Security Events. A search parameter `?search=` in the URL pre-fills the search box (used by Security Events' "Open in Reputation").

#### B. Page Location

- **Root component:** `frontend/src/pages/ReputationPage.tsx` (route `/reputation`; sidebar/Command Palette entry "Reputation / السمعة" or "Device Reputation / سمعة الأجهزة" per `reputation.json`; navigation label from `navConfig.ts` is "Reputation / السمعة").
- **Dedicated folder `frontend/src/pages/reputation/`:**
  - `shared.tsx` — `ACTION_ROLES = ['OWNER','ADMIN','ANALYST']`, `IP_TYPES`, `BAND_META` (tones/colors/labels for CLEAN..CRITICAL), `BAND_ORDER`, `BAN_PRESETS` (30 min, 2 h, 24 h, 7 days), `ScorePips`, `BanBadge`, `isCurrentlyBanned`.
  - `EntryDrawer.tsx` — device detail drawer + challenge history (`listChallenges` limit 10).
  - `ActionModal.tsx` — Ban / Lift ban / Reset reputation modal.
- **Directly imported frontend modules:** `frontend/src/services/reputationService.ts`, `frontend/src/services/types.ts` (`BanStatus`, `IpType`), `frontend/src/services/apiError.ts`, `frontend/src/store/authStore.ts`, `frontend/src/utils/format.ts` (`cn`, `formatNumber`, `timeAgo`, `formatDateTime` inside drawer), `frontend/src/hooks/useDebounce.ts` (default 400 ms), `frontend/src/components/DynamicText.tsx`, `frontend/src/components/ui/kit.tsx`, `frontend/src/components/ui/Toast.tsx`.
- **Locales:** `frontend/src/locales/en/reputation.json`, `frontend/src/locales/ar/reputation.json`.
- **Screenshot:** none of the supplied screenshots depicts the Reputation page; documented from source only.

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — fingerprint icon, title "Device Reputation / سمعة الأجهزة", subtitle "Every device the Gateway has seen, with its trust score and ban status.", **Refresh** button (spinner when loading and entries exist).
2. **Stats row** — 4 `StatCard`s (responsive 1/2/4 columns): Tracked devices, Currently banned, High risk, Known botnets.
3. **Score distribution card** — title "Score distribution", subtitle "All tracked devices", horizontal proportional bar segmented by band (CLEAN→CRITICAL) with tooltips and legend of band counts.
4. **Filters card** — search input, selects for ban state, IP type, flag, minimum score, plus **Clear** button when any filter is active.
5. **Table card** — 7 columns (Device, Score, Ban status, Failed, Requests, Last seen, actions), sortable headers, skeleton rows, empty state, error state, pagination.
6. **Overlays** — `EntryDrawer` (row click or selected entry) and `ActionModal` (ban/unban/reset).

#### D. Sections

##### D.1 Page Header

- **Refresh** calls `load()` (list with current query) and `loadStats()` in parallel; shows loading spinner on the button when `loading && entries.length > 0`.

##### D.2 Stats Cards

- **Tracked devices** (`stats.total`, cyan, Users icon) — skeleton until stats load.
- **Currently banned** (`byBanStatus.TEMPORARY + byBanStatus.PERMANENT`, rose, Ban icon), hint "{count} permanent" (Arabic: "{{count}} دائم").
- **High risk** (`byBand.HIGH + byBand.CRITICAL`, amber, Clock icon), hint "Score 7 – 10".
- **Known botnets** (`stats.knownBotnets`, indigo, Bot icon), hint "{count} trusted devices" (`stats.allowlisted`).
- Stats load independently; if `GET /reputation/stats` fails it is silently ignored (cards remain in skeleton/undefined state and the table still works). `stats` is refreshable via the header Refresh and after every action.

##### D.3 Score Distribution

- While `stats` is null: a full-width skeleton bar.
- If `stats.total === 0`: text "No devices tracked yet."
- Otherwise: a single rounded bar with one colored segment per non-zero band proportional to `byBand[band] / total` (band colors: CLEAN #10B981, LOW #0E7490, ELEVATED #FDD663, HIGH/CRITICAL #F28B82), each segment titled "{Band}: {count}". Legend lists all five bands with color dot and count.

##### D.4 Filter Card

- **Search** — placeholder "Search IP, fingerprint, JA3/JA4, country…"; debounced 400 ms; trims; resets page 1 on every change. Initial value reads `?search=` URL param once on mount.
- **Ban state select** — All ban states (`''`), Not banned (`NONE`), Temporary (`TEMPORARY`), Permanent (`PERMANENT`) → `banStatus`.
- **IP type select** — All IP types (`''`) + `RESIDENTIAL`, `MOBILE`, `DATACENTER`, `VPN_PROXY`, `TOR`, `UNKNOWN` (displayed with `_` replaced by `/`, e.g. "VPN / PROXY") → `ipType`.
- **Flag select** — Any flag (`''`), Trusted (`isAllowlisted: true`), Known botnet (`isKnownBotnet: true`), Manual ban (`isManualBan: true`) → one flag at a time.
- **Minimum score select** — Any score (`''`) and Score ≥ 3 / 5 / 7 / 9 → `minScore`.
- **Clear** ghost button (X icon) appears when any of search/banStatus/ipType/flag/minScore is set; resets them and page 1 (keeps sort and limit).

##### D.5 Table

- Columns:
  1. **Device** (not sortable): `ipAddress` monospace; below it `countryCode · ipType` (with `_` → `/`) and badges "Trusted" (emerald) if `isAllowlisted`, "Known botnet" (rose) if `isKnownBotnet`.
  2. **Score** (sort `score`): `ScorePips` — 10 small bars colored by `BAND_META[scoreBand].hex`, first `score` filled, plus numeric score. Sort indicator arrow (cyan).
  3. **Ban status** (sort `bannedUntil`): `BanBadge` — "Permanent" rose dot for PERMANENT; active temporary shows "Temp · {Xh Ym|Xm}" amber dot counting down from `bannedUntil` (computed only if `bannedUntil` is in the future); otherwise "Not banned" emerald badge. Expired TEMPORARY entries display as not banned.
  4. **Failed** (sort `failedChecksCount`): `failedChecksCount`.
  5. **Requests** (sort `totalRequests`): formatted `totalRequests`.
  6. **Last seen** (sort `lastSeenAt`): `timeAgo(lastSeenAt)`.
  7. **Actions column** (unlabeled, stops row-click propagation): visible only when `canAct` (role OWNER/ADMIN/ANALYST):
     - Ban/Lift ban icon button — title "Ban device" or "Lift ban"; opens ActionModal with `kind: banned ? 'unban' : 'ban'` (ban icon rose, lift icon emerald). Disabled while this row is busy.
     - Trust toggle icon button — title "Mark as trusted" / "Remove trust"; immediately calls `setAllowlist(entry.id, !entry.isAllowlisted)` (no modal); icon ShieldCheck (or CheckCircle2 emerald when allowlisted). Disabled while busy.
- **Sorting:** clicking a sortable header: if same field toggles asc/desc; if new field sets it desc. Resets page to 1. Default sort `lastSeenAt desc`. Backend-supported sort fields also include `firstSeenAt` and `createdAt` though no table header invokes them.
- **Row click** opens `EntryDrawer` for that entry. Rows animate in with a small fade-up delay and dim (`opacity-60`) while the table is loading or that row is busy.
- **Pagination:** `PaginationBar` shown when `total > 0 || loading`; shows total, page selector/prev/next (the shared kit defaults apply; initial page size 20, limit change resets page 1).

##### D.6 Entry Drawer (`EntryDrawer.tsx`)

- Opens on row click; title = `entry.ipAddress`, subtitle = "First seen {formatDateTime(firstSeenAt)}".
- **Score & status card:** ScorePips + band Badge (tone/label from BAND_META); badges: BanBadge, Trusted, Known botnet, Manual ban (slate) when applicable; if `banReason` present shows "Ban reason: {DynamicText(banReason)}".
- **Actions grid (2 columns):**
  - If `canAct`: **Lift ban** (success) when banned, else **Ban device** (danger); **Mark trusted** / **Remove trust** (immediate toggle); **Reset score** (opens reset modal). All disabled while `busy`.
  - If not `canAct`: lock notice "Your role has read-only access to reputation."
  - Always: **View events** (ExternalLink icon) → navigates to `/security-events?entry={encodeURIComponent(entry.id)}`.
- **Activity section:** Total requests (formatted), Failed checks, Successful checks, Avg request rate (`toFixed(1) /s` or —), Last seen (date/time), Last failed (date/time), Last path (mono).
- **Identity section:** IP type (with `_`→`/`), Country, ASN, Organization, Device fingerprint, JA3, JA4, User agent (mono).
- **Recent challenges:** loads `GET /reputation/:id/challenges?limit=10` whenever `entry.id` changes; resets list and shows 2 skeletons while loading; errors toast "Failed to load challenge history" + message. Each row shows challenge type (`_` replaced by space), `timeAgo(createdAt)`, optional `· {durationMs} ms`, optional `· {DynamicText(failureReason)}`, and badge Passed (emerald) / Failed (rose). Empty: "No challenges recorded for this device."
- If parent applies an action result (`applyEntry`), the drawer's `entry` prop updates in place (no re-fetch of the list).

##### D.7 Action Modal (`ActionModal.tsx`)

- Reset to defaults each time it opens for a device (`kind`/`entry.id` change): banType TEMPORARY, minutes "120", reason "", resetScore false, confirmed false, errors {}, busy false.
- Description line: `{ipAddress} · {countryCode}` when country code exists.
- **Ban mode** (rose, icon Ban, title "Ban device", CTA "Apply ban" danger):
  - Type selector: two buttons Temporary / Permanent.
  - If Temporary: Duration (minutes) field with preset chips 30 min, 2 hours, 24 hours, 7 days (set minutes to 30/120/1440/10080) and a number input (1–43200).
  - Reason TextArea (required; placeholder "e.g. Repeated credential stuffing on /login"), maxLength 300, hint "Saved in the audit trail".
  - Validation (same as backend schema per comment): reason trimmed length 3–300 (errors "Reason must be at least 3 characters"/"Reason must be at most 300 characters"); temporary minutes must be an integer 1–43,200 ("Enter 1 – 43,200 minutes").
  - Submit calls `banEntry(id, {type:'TEMPORARY', minutes, reason} | {type:'PERMANENT', reason})`.
- **Unban mode** (emerald, icon Unlock, title "Lift ban", CTA "Lift ban" success):
  - Reason (optional) TextArea; if provided must be 3–300 chars.
  - Checkbox "Also reset the reputation score" (hint "Otherwise the device may be re-banned quickly if its score is still high.").
  - Submit calls `unbanEntry(id, {reason?, resetScore})`.
- **Reset mode** (amber, icon RotateCcw, title "Reset reputation", CTA "Reset" danger):
  - Required checkbox "I understand this clears the score and lifts any ban on this device." (error "Please confirm to continue" if unchecked).
  - Reason (optional) TextArea; 3–300 chars if present.
  - Submit calls `resetEntry(id, reason?)` → service sends `{confirm: true, reason?}`.
- Footer: **Cancel** (ghost; disabled while busy) and CTA with loading spinner while busy. Modal close (X/backdrop/Escape) is disabled while busy. On success the modal closes; on failure it stays open.
- Success handling in page: `runAction` sets `busyId`, calls the action; applies the returned `entry` to both table and drawer; if `res.changed === false` shows an **info** toast with backend `message`, otherwise a **success** toast with backend `message`; refreshes stats in background; returns true. Errors: 403 → error toast title "Not allowed" + message; other → "Action failed" + message; returns false.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                  | Location               | Purpose                                       | Behavior / conditions                                                                                                         |
| --- | ---------------------------------------------------------------- | ---------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                                              | Header                 | Reload list + stats                           | Spinner when `loading && entries.length > 0`.                                                                                 |
| 2   | **Clear / مسح**                                                  | Filter card            | Clear all filters                             | Shown when any filter set; resets page 1; leaves sort/limit.                                                                  |
| 3   | **Clear filters / مسح الفلاتر**                                  | Empty state (filtered) | Clear filters                                 | Same as Clear.                                                                                                                |
| 4   | Sortable header buttons                                          | Table header           | Sort list                                     | score, bannedUntil, failedChecksCount, totalRequests, lastSeenAt. Toggle asc/desc on repeat click; default desc on new field. |
| 5   | Row click                                                        | Table row              | Open entry drawer                             | Also opens from any non-actions cell.                                                                                         |
| 6   | Ban / Lift ban icon                                              | Table actions + Drawer | Open ActionModal                              | OWNER/ADMIN/ANALYST only; title switches by current ban status.                                                               |
| 7   | Trust icon / **Mark trusted** / **Remove trust**                 | Table actions + Drawer | Toggle allowlist                              | Immediate POST allowlist (no modal); icon changes when allowlisted.                                                           |
| 8   | **View events / عرض الأحداث**                                    | Drawer                 | Navigate to Security Events filtered by entry | Goes to `/security-events?entry={entry.id}`.                                                                                  |
| 9   | **Reset score / تصفير الدرجة**                                   | Drawer                 | Open reset modal                              | Action role only.                                                                                                             |
| 10  | **Ban device / حظر الجهاز**, **Lift ban / رفع الحظر**            | Drawer                 | Open action modal                             | Switches based on `isCurrentlyBanned`.                                                                                        |
| 11  | Type toggle Temporary/Permanent, duration presets, number input  | Ban modal              | Choose ban length                             | Presets set minutes; temporary only.                                                                                          |
| 12  | **Apply ban / تطبيق الحظر**                                      | Ban modal footer       | Submit ban                                    | Validates; calls `POST /reputation/:id/ban`.                                                                                  |
| 13  | **Apply / Lift ban**, "Also reset the reputation score" checkbox | Unban modal            | Submit unban + optional score reset           | Calls `POST /reputation/:id/unban`.                                                                                           |
| 14  | Reset confirmation checkbox, **Reset / تصفير**                   | Reset modal            | Submit reset                                  | Checkbox required; calls `POST /reputation/:id/reset`.                                                                        |
| 15  | **Cancel / إلغاء**                                               | Action modal footer    | Close modal                                   | Disabled while busy.                                                                                                          |
| 16  | Pagination controls                                              | Table card footer      | Change page / page size                       | `PaginationBar`; disabled while loading.                                                                                      |

#### F. Forms and Modals

- **ActionModal** (D.7) — one component serving three modes (ban/unban/reset) with shared reason field and mode-specific validation.
- **No creation/edit form** exists on this page; devices are created by the Gateway/system, not by users.
- **EntryDrawer** isn't a form, but hosts the quick action buttons.

#### G. Filters, Tabs, Dropdowns, and Controls

| Control           | Type                         | Options / value                                                  | Query param / effect                             |
| ----------------- | ---------------------------- | ---------------------------------------------------------------- | ------------------------------------------------ |
| Search            | text input, debounced 400 ms | free text (IP, fingerprint, JA3/JA4, country)                    | `search`; initial from `?search=`; trims; page 1 |
| Ban state         | select                       | "", NONE, TEMPORARY, PERMANENT                                   | `banStatus`                                      |
| IP type           | select                       | "", RESIDENTIAL, MOBILE, DATACENTER, VPN_PROXY, TOR, UNKNOWN     | `ipType`                                         |
| Flag              | select                       | "", allowlisted, botnet, manual                                  | `isAllowlisted`, `isKnownBotnet`, `isManualBan`  |
| Min score         | select                       | "", 3, 5, 7, 9                                                   | `minScore`                                       |
| Sort              | table headers                | score, bannedUntil, failedChecksCount, totalRequests, lastSeenAt | `sortBy` + `sortOrder`                           |
| Pagination        | PaginationBar                | page / limit (initial 20)                                        | `page`, `limit`                                  |
| Ban type          | modal buttons                | TEMPORARY / PERMANENT                                            | Ban modal only                                   |
| Duration presets  | modal chips                  | 30, 120, 1440, 10080 min                                         | Ban modal only                                   |
| Challenge history | drawer list                  | fixed limit 10                                                   | `GET /:id/challenges`                            |

#### H. Navigation and Destinations

- **View events** in the Entry Drawer navigates to `/security-events?entry={entry.id}` (Security Events page reads the `entry` query parameter and filters the events list — see Page 03).
- The URL query `?search=` is consumed on mount (Security Events "Open in Reputation" links to `/reputation?search=<IP>`).
- Header/sidebar/Command Palette navigate to and from this page via standard shell navigation.

#### I. Data Displayed

API calls (`reputationService.ts`):

- `GET /reputation` with `{page, limit, sortBy, sortOrder, search?, banStatus?, ipType?, minScore?, isAllowlisted?/isKnownBotnet?/isManualBan?}` → `{data: ReputationEntry[], pagination}`. A stale-request guard (`requestId`) ignores out-of-order responses.
- `GET /reputation/stats` → `{total, byBanStatus, byBand, allowlisted, knownBotnets}`.
- `GET /reputation/:id/challenges?limit=10` → `{data: ChallengeLog[], pagination}`.
- `POST /reputation/:id/ban` `{type, minutes?, reason}` (roles OWNER/ADMIN/ANALYST).
- `POST /reputation/:id/unban` `{reason?, resetScore?}`.
- `POST /reputation/:id/allowlist` `{enabled, reason?}` (frontend toggle sends only `enabled`).
- `POST /reputation/:id/reset` `{confirm:true, reason?}`.
- All four action endpoints return `{message, data: ReputationEntry, changed?}`; the page updates the row/drawer from `data` without reloading the table, and re-fetches stats.

Fields displayed per entry: id, ipAddress, countryCode, ipType, score, scoreBand, banStatus, bannedUntil, banReason, isManualBan, isAllowlisted, failedChecksCount, successfulChecks, totalRequests, avgRequestRate, lastFailedAt, lastPath, lastSeenAt, firstSeenAt, deviceFingerprint, ja3Fingerprint, ja4Fingerprint, asn, asOrg, lastUserAgent. Fields present in the type but not rendered on this page include `organizationId`, `bannedAt`, `createdAt`, `updatedAt`, `isKnownBotnet` is rendered as badge, and `failedChecks` etc. as listed.

#### J. Settings

No persisted user/page settings. Filter, sort, pagination, drawer selection, and modal state live in component state (reset on reload). `?search=` is read from the URL once; the page never writes filters back to the URL.

#### K. Conditional and Hidden Functionality

- **Action controls** (ban/lift, trust toggle, reset, drawer action buttons) hidden unless role is OWNER, ADMIN, or ANALYST (`ACTION_ROLES`). Non-action roles see the drawer's read-only notice instead of the action buttons; the "View events" button and the table remain available.
- **Clear** appears only when a filter is active; empty-state action "Clear filters" only in the filtered-empty case.
- **BanBadge** treats an expired TEMPORARY ban as not banned; the action button then shows "Ban device".
- **Stats cards/distribution** stay skeleton if stats fail to load (failure swallowed silently).
- **Table skeleton** rows only when `loading && entries.length === 0`; existing rows dim while loading or busy.
- **Unban "Also reset score" checkbox** and reset confirm checkbox only in their respective modal modes.
- **Pagination** hidden when `total === 0` and not loading.
- **EntryDrawer** content renders only when an entry is selected; challenges reload per selected entry.

#### L. States

| State                                 | Where                   | Behavior                                                                                                       |
| ------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| Initial load                          | Table                   | 8 skeleton rows × 7 cells; stats cards skeleton; distribution bar skeleton.                                    |
| Refreshing                            | Table                   | Existing rows dim (`opacity-60`); header button spinner if entries exist.                                      |
| Error, no entries                     | Table card              | `ErrorState` with parsed message + retry; toast "Failed to load reputation entries".                           |
| Error with existing entries           | Table                   | Error is not surfaced as ErrorState (condition `error && entries.length === 0`); only toast appears.           |
| Empty (no filters)                    | Table                   | EmptyState "No devices tracked yet" / "Devices appear here as soon as the Gateway reports signals about them." |
| Empty (filters active)                | Table                   | "No devices match these filters / Try widening the filters." + Clear filters button.                           |
| Row busy                              | Table row / drawer      | Row dims and its action buttons disabled; `busyId` tracks one action at a time.                                |
| Stats unavailable                     | Stat cards/distribution | Cards stay in loading skeleton; table still renders.                                                           |
| Drawer challenges loading/empty/error | Drawer                  | 2 skeletons; "No challenges recorded for this device."; error toast "Failed to load challenge history".        |
| Action changed=false                  | Toasts                  | Info toast with backend message instead of success.                                                            |
| Action forbidden                      | Toasts                  | Error toast "Not allowed" + message.                                                                           |
| Modal validation errors               | Action modal            | Inline field errors; submission blocked.                                                                       |
| Modal submitting                      | Action modal            | Buttons disabled; close disabled; CTA spinner.                                                                 |

#### M. Common Questions (FAQ)

**Q: What is this page for?**
A: It lists every device the Gateway has seen for your organization with its reputation score (1–10), score band (Clean, Low, Elevated, High, Critical), ban status, failed checks, requests, and last-seen time. You can inspect a device, ban/unban it, trust/untrust it, or reset its reputation.

**Q: How is the score calculated and what do the bands mean?**
A: The backend computes the 1–10 score and assigns `scoreBand` (CLEAN, LOW, ELEVATED, HIGH, CRITICAL); the frontend only displays them (10 pips and a colored band badge). The "High risk" card counts HIGH + CRITICAL (hint "Score 7 – 10").

**Q: How do I ban a device?**
A: If you are an Owner, Admin, or Analyst, click the ban icon in the row's actions column (or open the device drawer and click **Ban device**). Choose Temporary or Permanent. For Temporary choose a preset (30 min, 2 hours, 24 hours, 7 days) or enter 1–43,200 minutes. Enter a reason of 3–300 characters and click **Apply ban**. The reason is saved in the audit trail.

**Q: How do I lift a ban?**
A: Click the unlock icon on a banned row (or **Lift ban** in the drawer). Optionally add a reason, and check "Also reset the reputation score" if you want the score cleared too; otherwise the device may be re-banned quickly if its score is still high. Click **Lift ban**.

**Q: What does "Mark as trusted" do?**
A: It sends `POST /reputation/:id/allowlist {enabled:true}` immediately (no modal) and shows a "Trusted" badge. Clicking it again ("Remove trust") sets `enabled:false`.

**Q: What does "Reset score" do?**
A: It opens a confirmation modal requiring you to tick "I understand this clears the score and lifts any ban on this device." Confirming calls reset with `confirm:true`; optionally add a reason. This clears the score and lifts any ban on the device.

**Q: Why don't I see ban/trust/reset buttons?**
A: Those actions are limited to OWNER, ADMIN, and ANALYST roles. Other users can browse, filter, open the drawer, see challenge history, and click "View events"; the drawer shows "Your role has read-only access to reputation." Requests would also be rejected by the backend with 403.

**Q: Where do I see all security events for one device?**
A: Open the device row → drawer → **View events**. It navigates to Security Events with the `entry` filter set to that device's ID (`/security-events?entry=<id>`).

**Q: How do I find a specific IP or country?**
A: Use the search box ("Search IP, fingerprint, JA3/JA4, country…") — it is debounced 400 ms and resets to page 1. Combine with Ban state, IP type, flag (Trusted / Known botnet / Manual ban), and minimum score filters. **Clear** resets all of them. The `?search=` URL parameter (e.g., from Security Events' "Open in Reputation") pre-fills the search box on load.

**Q: Why does a "Temporary" ban show as not banned?**
A: The UI checks `bannedUntil` against the current time; if the temporary ban has expired it is displayed as "Not banned" and the row action switches to "Ban device", because the backend may keep `banStatus = TEMPORARY` after expiry.

**Q: What is "Score distribution"?**
A: A bar and legend showing how all tracked devices are split across the five bands (Clean, Low, Elevated, High, Critical). It uses org-wide stats, not the filtered list.

**Q: How many devices are shown per page? Can I change the page size?**
A: Initial limit is 20; the shared `PaginationBar` lets you change page and page size (and shows the total). Changing filters resets to page 1.

**Q: What is "Manual ban" badge?**
A: It marks entries with `isManualBan` true (banned manually rather than by policy); it appears in the drawer badges and is one of the Flag filter options.

#### N. Common Errors and Troubleshooting

| Error / situation                   | Cause                                                 | What the user sees                                                                                            | Recovery                                                      |
| ----------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| List load fails                     | `GET /reputation` rejects                             | ErrorState in table card (if no rows) + toast "Failed to load reputation entries" + message                   | Retry / Refresh.                                              |
| Stats fail                          | `GET /reputation/stats` rejects                       | Silently ignored; stat cards stay skeleton                                                                    | Refresh later.                                                |
| Action 403                          | Role not permitted by backend                         | Error toast "Not allowed" + message                                                                           | Ask Owner/Admin; controls hidden for non-action roles anyway. |
| Action fails (other)                | Backend rejects action                                | Error toast "Action failed" + message; modal stays open                                                       | Fix reason/minutes or retry.                                  |
| Ban validation                      | Reason <3 or >300 chars, minutes not integer 1–43,200 | Inline errors "Reason must be at least 3 characters" / "…at most 300 characters" / "Enter 1 – 43,200 minutes" | Correct values.                                               |
| Reset not confirmed                 | Checkbox unchecked                                    | Inline "Please confirm to continue"                                                                           | Tick the checkbox.                                            |
| Unban/reset optional reason invalid | Reason provided but <3 or >300 chars                  | Inline reason error                                                                                           | Shorten/clear.                                                |
| Challenge history fails             | `GET /:id/challenges` rejects                         | Toast "Failed to load challenge history" + message; drawer otherwise usable                                   | Reopen drawer later.                                          |
| Action returns changed=false        | Requested state already existed                       | Info toast with backend message (not success)                                                                 | None needed.                                                  |
| Expired temporary ban               | `bannedUntil` in past                                 | Badge shows "Not banned"; button "Ban device"                                                                 | Re-ban if needed.                                             |
| Search from URL not applied         | Only read on initial mount                            | —                                                                                                             | Type in search box.                                           |

#### O. Related Pages

- **Security Events (`/security-events`, Page 03)** — receives `?entry=<id>` from **View events**; sends `?search=<IP>` here from the event drawer's "Open in Reputation".
- **Policies (`/policies`, Page 05)** — thresholds, challenges, rate limits, and automatic bans determine how risk scores and bans are produced.
- **Dashboard (`/dashboard`, Page 01)** — summarizes risk/ban figures and recent activity.
- **Behavior (`/behavior`, Page 14)** — behavioral data collected for devices with tracking enabled.

#### P. Implementation Notes and Confidence

- **Verified:** Full `ReputationPage.tsx`, `pages/reputation/*` (shared, EntryDrawer, ActionModal), `reputationService.ts`, and `en/ar reputation.json`; all endpoints, filters/query parameters, sorting, pagination behavior, role gating (`ACTION_ROLES`), validation rules, drawer challenge fetch (limit 10), row in-place update from action response, `changed` info-vs-success toast logic, `?search=` initialization, navigation to `/security-events?entry=`, and all labels/messages listed above.
- **Verified nuance:** `loadStats` failures are swallowed silently (stats cards remain skeleton because `loading={!stats}`). If the list fails while rows already exist, no ErrorState is shown (only the toast).
- **Verified nuance:** The page only reads `?search=` on mount; it does not sync filters to the URL or react to later URL changes.
- **Verified nuance:** `setAllowlist` has an optional `reason` argument in the service, but this page never sends one.
- **Partially Verified:** Backend definitions of score, scoreBand thresholds, banStatus transition/expiry handling, `changed` flag semantics, and org scoping are backend-computed and not inspected. No backend files were inspected.
- **Screenshot note:** No screenshot of this page was supplied; visual details beyond source were not independently verified.

---

### Page 07 — Threat Intelligence / استخبارات التهديدات

#### A. Purpose

Page 07 is listed in the audit scope as "Threat Intelligence / استخبارات التهديدات", but in the current frontend implementation it is **not available**: the page component file exists but is completely empty (0 bytes), its import is commented out, its route is commented out, and it has no sidebar or Command Palette entry. No UI, API calls, or interactions exist to document. The only threat-related visualization currently in the product is the **Threat Map** widget on the Dashboard (`dashboard/ThreatMap.tsx`), which is documented on Page 01.

#### B. Page Location

- **Root component file:** `frontend/src/pages/ThreatIntelligencePage.tsx` — **0 bytes (empty file)**; contains no imports, component, or default export.
- **No dedicated folder:** no `frontend/src/pages/threat*` / `pages/threatIntelligence/` folder and no `threat*` service or locale file exists in `frontend/src`.
- **Router (`frontend/src/router/AppRouter.tsx`):**
  - Import is commented out: line 55 `// import ThreatIntelligencePage from '../pages/ThreatIntelligencePage'`.
  - The route is commented out inside the "when pages are ready" block: line 171 `// <Route path="/threat-intelligence" element={guard(<ThreatIntelligencePage />)} />` (preceded by the commented `/live-traffic` route at line 170 and wrapped in `{/* ... */}` at lines 169–172).
- **Navigation:** `frontend/src/router/navConfig.ts` has no Threat Intelligence entry; `frontend/src/components/CommandPalette.tsx` has no Threat Intelligence entry; `frontend/src/router/paths.ts` does not define a threat-intelligence path.
- **Screenshot:** no screenshot of this page was supplied.

#### C. Layout and Visual Structure

None. There is no rendered component.

#### D. Sections

None.

#### E. Buttons and Actions

None.

#### F. Forms and Modals

None.

#### G. Filters, Tabs, Dropdowns, and Controls

None.

#### H. Navigation and Destinations

- `/threat-intelligence` is **not a registered route**. Because the path is not matched by any `<Route>`, it falls through to the catch-all route `path="*"` which renders `<Navigate to="/dashboard" replace />`, so a signed-in user who enters `/threat-intelligence` directly is redirected to `/dashboard`. (Unauthenticated users hitting app-protected routes are handled by `ProtectedRoute`/`LangGate` elsewhere; the catch-all itself simply redirects to `/dashboard`.)
- No in-app link, sidebar item, or Command Palette action leads to this path.
- Related reachable page: the Dashboard's **Threat Map** widget (`/dashboard`, widget key `threat-map`, `GET /dashboard/threat-map`) shows geographic threat distribution.

#### I. Data Displayed

None on this page. The frontend `ThreatIntelligencePage.tsx` file has no code and no service call. No threat-intelligence service exists in `frontend/src/services/` (the only "threat" API is `getThreatMap` in `dashboardService.ts` for the Dashboard widget).

#### J. Settings

None.

#### K. Conditional and Hidden Functionality

- The entire page is effectively hidden/disabled: the only evidence of it is the commented import, the commented route, and the empty file.
- `navConfig.ts` omits it, so it cannot be reached from the UI.
- There is no permission gate for it because there is no route.

#### L. States

None applicable (no component). For a user entering `/threat-intelligence`, the only observable behavior is the catch-all redirect to `/dashboard`.

#### M. Common Questions (FAQ)

**Q: Where is the Threat Intelligence page?**
A: It is not available in the current build. The sidebar and Command Palette have no entry for it, and navigating directly to `/threat-intelligence` redirects you to the Dashboard because no route is registered.

**Q: Why does the route not work even though the file exists?**
A: The file `frontend/src/pages/ThreatIntelligencePage.tsx` is empty (0 bytes, no default export) and both its import and `<Route>` in `AppRouter.tsx` are commented out. Enabling it would require implementing the page and uncommenting the import/route — this is not currently the case.

**Q: Where can I see threat-related information today?**
A: Use the **Threat Map** widget on the Dashboard (`/dashboard`), which shows the geographic distribution of blocked/challenged traffic from `GET /dashboard/threat-map`, and the **Security Events** page (`/security-events`) for individual decision events.

**Q: Is there a permissions issue preventing me from seeing it?**
A: No. It is not route-gated by permission; it simply has no active route, so everyone is redirected to `/dashboard`. If you expected a Threat Intelligence entry in the sidebar, it is absent from `navConfig.ts` for all roles.

#### N. Common Errors and Troubleshooting

| Error / situation                     | Cause                                   | What the user sees                               | Recovery                                             |
| ------------------------------------- | --------------------------------------- | ------------------------------------------------ | ---------------------------------------------------- |
| Visiting `/threat-intelligence`       | Route commented out / not registered    | Redirect to `/dashboard` via catch-all `*` route | Use Dashboard Threat Map / Security Events instead.  |
| Missing sidebar/Command Palette entry | Not in `navConfig.ts` / Command Palette | No entry shown for any role                      | Expected in current implementation.                  |
| Importing the module by another file  | File is empty (no default export)       | Build/runtime error would occur if imported      | Do not import; file is intentionally empty/disabled. |

#### O. Related Pages

- **Dashboard (`/dashboard`, Page 01)** — contains the Threat Map widget (`dashboard/ThreatMap.tsx`) and threat-related overview.
- **Security Events (`/security-events`, Page 03)** — event-level detection data.
- **Reputation (`/reputation`, Page 06)** — device reputation scores and known botnets.
- **Live Traffic (`/live-traffic`, Page 02)** — similarly empty/commented, unreachable (redirects to `/dashboard`).

#### P. Implementation Notes and Confidence

- **Verified:** `frontend/src/pages/ThreatIntelligencePage.tsx` is 0 bytes (read returned 0 lines); the import (`AppRouter.tsx` line 55) and route (line 171) are commented out; the catch-all `*` route redirects to `/dashboard`; no Threat Intelligence entry exists in `navConfig.ts`, `CommandPalette.tsx`, or `paths.ts`; no threat-related service or locale file exists under `frontend/src` (glob for `*threat*` returned no files under `frontend/src`, aside from matches in content).
- **Verified:** No sidebar or Command Palette entry for this page.
- **Not applicable / Unverified:** There is no UI, data, navigation, or error handling to verify because the page does not render. No backend files were inspected.
- **Screenshot note:** No screenshot was supplied for this page.

---

### Page 08 — Reports / التقارير

#### A. Purpose

The Reports page lets users generate AI-written security reports for a chosen period (optionally scoped to one server and, for incident reports, linked to a specific security event), track their generation status live (Pending → Generating → Ready / Failed), read completed report content in a safe Markdown renderer, delete reports (Owners/Admins), and chat with the Gemini-powered **Security assistant** about attacks, blocked IPs, traffic patterns, or policies using optionally included 7-day organization/server statistics.

#### B. Page Location

- **Root component:** `frontend/src/pages/ReportsPage.tsx` (route `/reports`; sidebar group Security/Reports — "Reports / التقارير" per nav locale).
- **Dedicated folder `frontend/src/pages/reports/`:**
  - `shared.tsx` — `MANAGE_ROLES = ['OWNER','ADMIN']`, `STATUS_META`, `TYPE_META`, `TYPE_LABEL`, `ReportStatusBadge`, `periodLabel`, `toLocalInput`, alias `StatusBadge`.
  - `ReportCard.tsx` — report card (status accent line, progress bar for blocked ratio, type badge, age).
  - `CreateReportModal.tsx` — "New report" form.
  - `ReportDrawer.tsx` — report detail drawer + delete confirmation modal.
  - `ChatPanel.tsx` — Security assistant chat panel (includes `AiOrb` from `components/ui/AiOrb`).
  - `Markdown.tsx` — safe Markdown renderer (builds React nodes only; no external library, no `dangerouslySetInnerHTML`; supports headings, lists, quotes, code fences, tables, bold/italic/inline code, and http/https links only).
- **Directly imported frontend modules:** `frontend/src/services/reportsService.ts`, `frontend/src/services/serversService.ts` (`listServers`), `frontend/src/services/socket.ts` (`getSocket`, `SocketEvents.REPORT_STATUS = 'report:status'`), `frontend/src/services/apiError.ts`, `frontend/src/store/authStore.ts` (`selectUserRole`), `frontend/src/utils/format.ts` (`cn`, `formatNumber`, `timeAgo`, `formatDate` in shared, `formatDateTime` in drawer), `frontend/src/components/DynamicText.tsx`, `frontend/src/components/ui/kit.tsx`, `frontend/src/components/ui/Toast.tsx`, `frontend/src/components/ui/AiOrb.tsx`.
- **Locales:** `frontend/src/locales/en/reports.json`, `frontend/src/locales/ar/reports.json`.
- **Screenshot:** none of the supplied screenshots maps directly to the Reports page; documented from source only.

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — file icon, title "Reports / التقارير", subtitle "AI-written security reports for your traffic.", actions **Refresh** (with spinner when loading and reports exist) and **New report** (primary, FilePlus2 icon).
2. **Assistant banner card** — Bot icon, "Security assistant", description "Ask about attacks, blocked IPs or traffic patterns, and get answers from your own data.", and **Start a chat** button (opens a Drawer containing `ChatPanel`).
3. **Status tabs + filters** — pill tabs with counts: All, Ready, Generating, Pending, Failed (each with a colored dot; Generating's dot pulses while its count > 0); below them selects for type and server, **Clear filters** when any filter is active, and the amber note "Reports in progress update live" when any GENERATING/PENDING reports exist.
4. **Reports grid** — responsive 1/2/3-column grid of `ReportCard`, 6 skeletons on first load, ErrorState card, or EmptyState; pagination card below when reports exist.
5. **Overlays** — `CreateReportModal`, `ReportDrawer` (with delete confirmation Modal), and chat `Drawer` (`ChatPanel`).

#### D. Sections

##### D.1 Page Header

- **Refresh** calls non-silent `load()`; loading spinner while `loading && reports.length > 0`.
- **New report** opens `CreateReportModal` (always visible to all roles; creation is not role-gated in the frontend).

##### D.2 Security Assistant Banner and Chat Drawer

- Banner button **Start a chat** opens a right-side `Drawer` titled "Security assistant / المساعد الأمني" with subtitle "Powered by Gemini · your data stays in your organization" (hardcoded English subtitle) containing `ChatPanel`.
- `ChatPanel` (`h-[660px]` card with `zp-beam-line`):
  - **Header:** `AiOrb` (state `thinking` while sending, `responding` while revealing, else `idle`), title "Security assistant", subtitle = rotating thinking step while sending (`Analyzing security context… / Reviewing traffic patterns… / Synthesizing insights…` in English; Arabic equivalents `جاري تحليل السياق الأمني… / مراجعة أنماط حركة المرور… / صياغة الإجابة والتوصيات…` when UI language starts with `ar`) or "Ask about your traffic, attacks and policies".
  - Header controls: server select (All servers + org servers; sent as `serverId`), **Use my data** toggle (`includeContext`, default on; tooltip "Send 7-day statistics to the assistant (no origin IPs or secrets)"), and a **Clear** ghost button (Trash icon) shown only when messages exist (clears messages, streaming state, error).
  - **Empty state:** large idle `AiOrb`, "How can I help?", "Pick a question or write your own.", and three suggestion chips: "Summarize the attacks I faced this week", "Which paths are targeted the most?", "What policy changes do you recommend?"; clicking a chip sends it immediately.
  - **Messages:** user messages right-aligned in indigo bubble with User icon; assistant messages with `AiOrb` and Markdown-rendered content in a bordered bubble. Assistant replies longer than 2600 chars or under `prefers-reduced-motion` are shown instantly; otherwise revealed with a typewriter/streaming effect (~18 ms interval, block step based on length) with a blinking cursor.
  - **Assistant footer metadata:** if context was used, chip "{serverDomain} · 7d" or "7d org context"; model name (mono); `{tokensUsed} tok` when numeric; **Copy / نسخ** button copying raw reply text (check icon + "Copied / تم النسخ" for 1.8 s; errors silently ignored).
  - **Thinking state:** while sending, shows `AiOrb` thinking + shimmer pill with the active thinking step and three bouncing dots; thinking step advances every 1600 ms.
  - **Input:** auto-growing textarea (rows 1, max height 32, maxLength 4000, dir auto), Enter sends, Shift+Enter newline; Send primary button with loading spinner while sending, disabled when input empty; character counter `{len}/4000`; error text above input when a request/message error occurs.
  - **Send behavior:** trims message; ignores if empty or sending; >4000 chars sets validation error "The message is longer than 4000 characters" without sending; clears input and appends user message optimistically; sends `POST /reports/chat {message, messages: trimmed history, includeContext, serverId?}` where history is mapped to `{role, content}` and trimmed to last 40 messages and ≤48,000 total characters; on success appends assistant message with meta; on failure removes the optimistic user message, restores input, sets inline error and toast "The assistant could not answer" + parsed message.
  - Chat state is component-local and lost when the drawer unmounts/panel closes (no persistence).

##### D.3 Status Tabs and Filters

- **Tabs:** All (`''`, count = sum of all statuses in summary, dot cyan), Ready (emerald), Generating (amber, pulses when count>0), Pending (slate), Failed (rose). Active tab styled cyan; clicking sets `status` filter and page 1. Counts show "–" during first load, otherwise formatted numbers.
- **Type select:** All types + PERIODIC ("Periodic / دوري"), INCIDENT ("Incident / حادثة"), ON_DEMAND ("On demand / عند الطلب") from `TYPE_META`.
- **Server select:** All servers + servers loaded via `listServers({limit:100, sortBy:'domain', sortOrder:'asc'})` (failure silently ignored → only All servers).
- **Clear filters** button (X icon, ghost) appears when status/type/serverId is set; clears all three and resets page 1.
- **Hint:** "Reports in progress update live" shown when `summary.GENERATING + summary.PENDING > 0`.
- Default query: `sortBy: 'createdAt'`, `sortOrder: 'desc'`, page 1, limit 10.

##### D.4 Report Cards Grid (`ReportCard.tsx`)

- Each card is a clickable button opening `ReportDrawer` for that report; fade-up animation delayed by index (≤8 × 45 ms).
- Top accent line colored by status (READY emerald, GENERATING amber, FAILED rose, PENDING slate); file icon with status text color; `ReportStatusBadge` (spinner icon for GENERATING, check for READY, X for FAILED, clock for PENDING).
- Title (line-clamped 2 lines, `DynamicText`, dir auto), period `periodLabel` as `formatDate(periodStart) → formatDate(periodEnd)` with calendar icon.
- If FAILED and `errorMessage`: rose error box (2-line clamp, `DynamicText`).
- Block ratio footer: "{eventCount} events" and "{blockedCount} blocked · {pct}%" where pct = `Math.round(min(1, blockedCount/eventCount)*100)`; progress bar width = ratio\*100 (minimum 3% if ratio>0).
- Bottom row: type badge (tone by type) and `timeAgo(createdAt)`.
- Grid dims (`opacity-60`) while reloading with existing cards.

##### D.5 Pagination

- Shown below the grid whenever reports exist: `PaginationBar` with page, totalPages, total, limit (initial 10), disabled during loading; changing limit resets page 1.

##### D.6 Report Detail Drawer (`ReportDrawer.tsx`)

- Opens when a card is clicked (`selectedId`); title = report title (fallback "Report details / تفاصيل التقرير"); subtitle "{Type label} · created {formatDateTime(createdAt)}".
- Fetches `GET /reports/:id` whenever report id **or status** changes (so it refreshes automatically when a socket update flips PENDING/GENERATING to READY/FAILED). 404 sets error "This report no longer exists." (reports:toast.deleted); other errors set parsed message. Stale requests cancelled.
- Header row: `ReportStatusBadge` + period range (`formatDateTime(periodStart) → formatDateTime(periodEnd)`).
- **Three stat tiles:** Events (`eventCount`), Blocked (`blockedCount`), Tokens (`tokensUsed`, "—"/empty if null).
- **By status:**
  - PENDING: cyan box with pulsing loader icon, "Waiting in the queue…" and "This page updates by itself as soon as the report is ready. You can close it safely."
  - GENERATING: same box with "Generating your report…".
  - FAILED: rose box "Generation failed" with `DynamicText(errorMessage)` or fallback "The report could not be generated. Try creating it again."
  - Loading (READY and no full data yet): skeleton lines + skeleton block.
  - Error: rose message box.
  - Otherwise (READY): optional "Executive summary" cyan box (`DynamicText(summary)`), Markdown-rendered `content` (or "This report has no content."), and "Generated by {modelUsed}" when present.
- **Delete report** danger button (full width, Trash icon) shown only when `canDelete` (role OWNER or ADMIN). Clicking opens a rose confirmation Modal: title "Delete report?", description "Are you sure you want to permanently delete \"{title}\"? This action cannot be undone.", footer Cancel + **Delete** (danger, loading while deleting; modal close is disabled while deleting).
- Confirm calls `DELETE /reports/:id`; success toast = backend message or "Report deleted"; parent removes report from list, does silent reload, closes drawer and confirm modal. Failure toast "Could not delete the report" + parsed message (modal stays open).

##### D.7 New Report Modal (`CreateReportModal.tsx`)

- Opens from **New report** (header/empty state). Each open resets form: type ON_DEMAND, server empty, title empty, event ID empty, errors cleared, busy false, dates preset to Last 24h.
- Title "New report / تقرير جديد", description "The report is generated in the background. You'll see its status update live.", cyan tone, width `max-w-xl`.
- **Type** — three buttons PERIODIC / INCIDENT / ON_DEMAND (labels from `TYPE_LABEL`); disabled while busy.
- **Presets** — chips Last 24h, Last 7 days, Last 30 days: set To = now (local datetime input) and From = now minus duration; clears date errors. (Presets are clickable even while busy per code — only the other inputs are disabled.)
- **From / To** — `datetime-local` inputs; disabled while busy; field errors `periodStart` / `periodEnd`.
- **Server (optional)** — select of org servers from page prop; hint "Leave empty for the whole organization"; error from `errors.serverId`.
- **Report title (optional)** — text input maxLength 200, placeholder "e.g. Weekly security audit" (locale "e.g. Weekly Security Audit"); error `errors.title`.
- **Security event ID (optional)** — shown only when type is INCIDENT; placeholder "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" (locale "UUID from the Events table") and hint "Links the report to the specific incident details and suspicious signals."; error `errors.securityEventId`.
- **Client validation** (messages in `reports:validation.*`):
  - From required ("Start date is required"); To required ("End date is required").
  - If both valid: To must be after From ("End must be after start"); span must be ≤ 31 days ("The period cannot exceed 31 days"); From cannot be older than 365 days ("Cannot go back more than 365 days").
  - Title, if non-empty trimmed, must be 3–200 chars ("Title must be 3 – 200 characters").
  - Incident event ID, if non-empty, must match UUID regex `/^[0-9a-f-]{36}$/i` ("Enter a valid event ID (UUID)").
- Footer: **Cancel** (disabled busy) and **Generate** (primary, FilePlus2 icon, loading while busy). Closing via X/backdrop/Escape is blocked while busy.
- Submit: converts local datetimes to ISO UTC; sends `POST /reports` with `{type, periodStart, periodEnd, serverId?, title?, securityEventId?}`; success toast "Report requested" + backend message; calls `onCreated`, closes; parent sets page 1 and does a **silent** reload (the new report's status arrives/updates live via socket/polling). Failure: parsed `fieldErrors` mapped to fields; toast "Could not create the report" + parsed message.

##### D.8 Real-time Updates and Refresh

- `listReports` returns `{data, pagination, summary}` and is called with `page`, `limit`, `sortBy=createdAt`, `sortOrder=desc`, optional `status`, `type`, `serverId`. A stale request guard (`reqId`) discards out-of-order responses.
- Socket listener on `report:status` (validated payload requires string `id`, `status`, `action`):
  - `deleted`: removes report from list; if its drawer is open, shows info toast "This report was deleted" and closes it; triggers silent reload for counts/pages.
  - `status_changed`: optimistically patches that report's `status`, `errorMessage`, `updatedAt` in place, then triggers silent reload (for summary/pagination). The open drawer also re-fetches because its effect depends on report status.
  - `created` or other actions (e.g., READY/FAILED payloads): triggers silent reload.
- Silent reload skips loading skeleton, error state, and toasts.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                       | Location                           | Purpose                            | Behavior / conditions                                                                     |
| --- | ----------------------------------------------------- | ---------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                                   | Header                             | Reload list                        | Non-silent `load()`; spinner when loading with cards.                                     |
| 2   | **New report / تقرير جديد**                           | Header + empty state               | Open create modal                  | All roles.                                                                                |
| 3   | **Start a chat / بدء محادثة**                         | Assistant banner                   | Open chat drawer                   | Opens Drawer with `ChatPanel`.                                                            |
| 4   | Status tabs (All, Ready, Generating, Pending, Failed) | Tabs row                           | Filter by status                   | Sets `status`; resets page 1; counts from summary; `–` on first load.                     |
| 5   | Type select / Server select                           | Filters row                        | Filter reports                     | Reset page 1.                                                                             |
| 6   | **Clear filters / مسح الفلاتر**                       | Filters row + filtered empty state | Reset filters                      | Clears status/type/serverId and page 1.                                                   |
| 7   | Report card click                                     | Cards grid                         | Open detail drawer                 | Sets selected id; drawer loads GET `/reports/:id`.                                        |
| 8   | **Delete report / حذف التقرير**                       | Drawer (OWNER/ADMIN only)          | Open delete confirm                | Danger button.                                                                            |
| 9   | **Delete / حذف**                                      | Confirm modal                      | `DELETE /reports/:id`              | Loading while deleting; success removes + closes; failure toast.                          |
| 10  | **Cancel / إلغاء**                                    | Create modal + delete modal        | Close                              | Disabled while busy.                                                                      |
| 11  | **Generate / توليد**                                  | Create modal                       | `POST /reports`                    | Validates client + maps server fieldErrors; disabled only via loading/busy.               |
| 12  | Type buttons / Preset chips                           | Create modal                       | Select type / date range           | Presets fill From/To and clear date errors.                                               |
| 13  | **Start a chat** suggestion chips                     | Chat empty state                   | Send preset question               | Immediately calls send.                                                                   |
| 14  | **Use my data** toggle                                | Chat header                        | Include context (`includeContext`) | Default true; sent with each request.                                                     |
| 15  | Chat server select                                    | Chat header                        | Scope assistant to one server      | Sent as `serverId`.                                                                       |
| 16  | **Clear / مسح**                                       | Chat header (when messages exist)  | Clear conversation                 | Clears messages/stream/error.                                                             |
| 17  | **Copy / نسخ**                                        | Assistant message footer           | Copy raw reply                     | "Copied / تم النسخ" for 1.8 s; clipboard errors ignored.                                  |
| 18  | **Send / إرسال** + textarea                           | Chat footer                        | Send message                       | Enter sends, Shift+Enter newline; disabled empty; loading while sending; 4000-char limit. |
| 19  | PaginationBar                                         | Below grid                         | Page/limit                         | Disabled while loading.                                                                   |

#### F. Forms and Modals

- **CreateReportModal** (D.7).
- **Delete confirmation Modal** inside `ReportDrawer` (D.6).
- **ReportDrawer** (D.6) — read-only detail view with status-dependent content and Markdown rendering.
- **ChatPanel** (D.2) — inline chat form inside a Drawer (not a modal).

#### G. Filters, Tabs, Dropdowns, and Controls

| Control              | Type           | Options / values                        | Query / effect                  |
| -------------------- | -------------- | --------------------------------------- | ------------------------------- |
| Status tabs          | pills          | All, READY, GENERATING, PENDING, FAILED | `status`; counts from `summary` |
| Type select          | select         | all + PERIODIC, INCIDENT, ON_DEMAND     | `type`                          |
| Server select        | select         | all + org servers (sorted by domain)    | `serverId`                      |
| Pagination           | PaginationBar  | page, limit (initial 10)                | `page`, `limit`                 |
| Create modal type    | 3 buttons      | PERIODIC, INCIDENT, ON_DEMAND           | request `type`                  |
| Create modal presets | chips          | 24h, 7d, 30d                            | sets From/To                    |
| Create modal dates   | datetime-local | user dates                              | converted to ISO UTC            |
| Create modal server  | select         | org servers                             | request `serverId` optional     |
| Chat server          | select         | org servers                             | request `serverId`              |
| Chat context         | toggle         | on/off                                  | `includeContext`                |

#### H. Navigation and Destinations

- No navigation to other dashboard routes from this page. All content is in place (modals/drawers).
- Markdown links inside report content and assistant replies (http/https only) open in a new tab (`target="_blank" rel="noopener noreferrer"`).
- Sidebar/Command Palette handle moving to/from Reports.

#### I. Data Displayed

API calls (`reportsService.ts`):

- `GET /reports` with `{page, limit, sortBy:'createdAt', sortOrder:'desc', status?, type?, serverId?}` → `{data: Report[], pagination, summary: Partial<Record<ReportStatus, number>>}` (list omits `content`).
- `POST /reports` `{type, periodStart, periodEnd, serverId?, title?, securityEventId?}` → `{message, report: CreatedReport}`.
- `GET /reports/:id` → full `Report` including `content`, `summary`, metadata.
- `DELETE /reports/:id` → `{message}` (OWNER/ADMIN).
- `POST /reports/chat` `{message, messages: ChatMessage[], includeContext, serverId?}` → `{reply, model, tokensUsed}`.
- `GET /servers?limit=100&sortBy=domain&sortOrder=asc` (server dropdowns).
- Socket event `report:status` (`created` / `status_changed` / `deleted`).

Displayed report fields: title, type, status, periodStart, periodEnd, summary, errorMessage, eventCount, blockedCount, tokensUsed, modelUsed, serverId (not shown directly on card/drawer), securityEventId (not shown), createdAt, updatedAt, and full `content` in the drawer. `metadata` exists in the type but is not rendered.

#### J. Settings

No persisted page settings. Filters, pagination, modals, drawer selection, and chat state are local component state. Chat state resets when the chat drawer unmounts/panel is re-created.

#### K. Conditional and Hidden Functionality

- **Delete report** button and delete confirm flow only for OWNER/ADMIN (`MANAGE_ROLES`).
- **Status tabs counts** show "–" on first load; **Generating** dot pulses only when count > 0.
- **"Reports in progress update live"** hint only when GENERATING+PENDING > 0.
- **Clear filters** shown only when any filter is set; empty-state action switches between Clear filters (filtered) and New report (no filters).
- **New report / CreateReportModal** is available to all roles in the frontend (no role gate in UI).
- **Incident event ID field** only when type = INCIDENT.
- **Report card FAILED error box** only when `status === 'FAILED' && errorMessage`.
- **Drawer content** branches by status (waiting box for PENDING/GENERATING, failed box, skeleton, error, or READY summary/content).
- **Delete report** button shown in drawer regardless of status (as long as `canDelete`).
- **Chat Clear** only with messages; server selector/toggle always visible; suggestion chips only in empty chat; assistant metadata/copy only on assistant messages after streaming completes.
- **Streaming reveal** disabled for long text (>2600 chars) or reduced-motion preference.
- `StatusBadge` is an alias export for backwards compatibility (unused in these components).

#### L. States

| State                                 | Where               | Behavior                                                                                                      |
| ------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- |
| First load                            | Grid                | 6 skeleton cards; tab counts "–".                                                                             |
| Refreshing / silent reload            | Grid                | Existing cards dim; no skeleton; silent errors ignored.                                                       |
| Non-silent reload with existing cards | Grid                | Cards dim; header Refresh spinner.                                                                            |
| Load error, no reports                | Grid                | ErrorState card with message + retry; toast "Failed to load reports".                                         |
| Load error with existing reports      | Grid                | Toast only (no ErrorState).                                                                                   |
| Empty (no filters)                    | Grid                | EmptyState "No reports found" + description + **New report** button.                                          |
| Empty (filters active)                | Grid                | Same title/description + **Clear filters** button.                                                            |
| Create submitting                     | Modal               | Inputs/buttons disabled per code; close blocked; Generate spinner.                                            |
| Create failure                        | Modal               | Field errors mapped + toast "Could not create the report" + message.                                          |
| PENDING / GENERATING                  | Drawer              | Animated waiting box; auto-refetches when status changes.                                                     |
| FAILED                                | Drawer              | Error box with errorMessage or fallback.                                                                      |
| READY                                 | Drawer              | Executive summary + Markdown content + model footer.                                                          |
| Deleted live                          | List/Drawer         | Row removed; open drawer closes with info toast "This report was deleted".                                    |
| Deleting                              | Confirmation modal  | Delete button spinner; modal cannot close.                                                                    |
| Chat sending                          | Chat drawer         | Thinking orb + rotating step + bouncing dots; input/send disabled; Send spinner.                              |
| Chat streaming                        | Chat bubble         | Typewriter reveal + cursor (skipped for long text/reduced motion).                                            |
| Chat error                            | Chat footer + toast | Error text above input; user message removed; original text restored; toast "The assistant could not answer". |
| Chat too-long input                   | Chat footer         | Inline error "The message is longer than 4000 characters"; not sent.                                          |
| Markdown content                      | Drawer/Chat         | Rendered as React nodes; raw HTML displayed as plain text.                                                    |

#### M. Common Questions (FAQ)

**Q: How do I create a report?**
A: Click **New report** (header or empty state). Choose the type (Periodic, Incident, or On demand), pick the period with a preset (Last 24h / Last 7 days / Last 30 days) or the From/To datetime inputs, optionally choose a server, optionally add a title, and for Incident reports optionally enter a security event UUID. Click **Generate**. You get the toast "Report requested" and the report appears with status Pending/Generating; its status updates live.

**Q: What are the report types?**
A: `PERIODIC` (Periodic / دوري), `INCIDENT` (Incident / حادثة — allows linking a security event ID), and `ON_DEMAND` (On demand / عند الطلب — default).

**Q: What are the date rules?**
A: From and To are required, To must be after From, the period cannot exceed 31 days, and From cannot be more than 365 days in the past. Violations show inline field errors and block submission.

**Q: Why is my report stuck on Pending/Generating?**
A: Reports are generated in the background; the page listens for the `report:status` socket event and refreshes itself. The drawer shows a waiting box with a spinner and automatically re-fetches details as soon as the status changes. It is safe to close the drawer or leave the page and come back.

**Q: Where do I read a finished report?**
A: Click its card. The drawer shows status, period, Events/Blocked/Tokens tiles, executive summary, the Markdown content, and the model used (if any). If generation failed, it shows the error message.

**Q: Why can't I delete a report?**
A: Deletion is shown only to OWNER and ADMIN roles (`MANAGE_ROLES`). Other roles do not see the **Delete report** button. Deleting requires confirmation in the modal and cannot be undone.

**Q: What does the Security Assistant do and what data does it see?**
A: It's a Gemini chat drawer (`POST /reports/chat`). With **Use my data** on (default), the frontend sends `includeContext: true` and a 7-day statistics context (for the selected server if chosen, otherwise the whole organization); the tooltip notes no origin IPs or secrets are sent. You can also select a specific server and ask about traffic, attacks, blocked IPs, or policies.

**Q: How long can my chat message be? What is sent as history?**
A: Messages are capped at 4000 characters (counter shown under input; >4000 shows a validation error). Each request includes the prior conversation trimmed to the last 40 messages and at most 48,000 characters total. Enter sends, Shift+Enter adds a new line.

**Q: Does the assistant remember the conversation?**
A: Only within the current open chat drawer/panel; chat state is in component state. Closing the drawer (unmounting `ChatPanel`) clears it. **Clear** also empties it.

**Q: Why does "This report was deleted" appear while I'm viewing it?**
A: A `report:status` socket event with `action: deleted` arrived for the open report (e.g., deleted by another user or session). The drawer closes and the list reloads.

**Q: Why are filters not in the URL?**
A: Filters, page, and limit are component state only, so reloading resets them to defaults (sort createdAt desc, page 1, limit 10).

#### N. Common Errors and Troubleshooting

| Error / situation                   | Cause                                                                                                  | What the user sees                                                                                               | Recovery                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| List load fails                     | `GET /reports` rejects (non-silent)                                                                    | ErrorState if no reports + toast "Failed to load reports" + message                                              | Retry / Refresh.                |
| Silent reload fails                 | Socket-triggered `load(true)` rejects                                                                  | No error shown (ignored)                                                                                         | Wait for next update / Refresh. |
| Create validation fails client-side | Empty dates, To ≤ From, span > 31 days, From older than 365 days, bad title length, invalid event UUID | Inline field errors under fields                                                                                 | Fix highlighted fields.         |
| Create rejected by backend          | 400 etc.                                                                                               | Parsed field errors mapped to fields + toast "Could not create the report" + message                             | Correct request / retry.        |
| Detail fetch 404                    | Report deleted/not found                                                                               | Drawer error "This report no longer exists."                                                                     | Close drawer; refresh list.     |
| Detail fetch other failure          | `GET /reports/:id` rejects                                                                             | Drawer rose message box with parsed message                                                                      | Close/reopen.                   |
| Delete 403/other                    | Backend rejects `DELETE`                                                                               | Toast "Could not delete the report" + message; confirm modal stays open                                          | Retry or close.                 |
| Delete success message missing      | Backend message empty                                                                                  | Toast falls back to "Report deleted".                                                                            | —                               |
| Server list fails                   | `listServers` rejects                                                                                  | Silently ignored; selects show only "All servers"                                                                | Reload page later.              |
| Chat request fails                  | `POST /reports/chat` rejects                                                                           | Inline error + toast "The assistant could not answer" + message; user message removed and text restored to input | Retry Send.                     |
| Chat message > 4000 chars           | Input limit/client check                                                                               | Inline "The message is longer than 4000 characters"                                                              | Shorten message.                |
| Clipboard copy fails in chat        | Clipboard denied                                                                                       | Silently ignored (no feedback)                                                                                   | Copy manually.                  |
| Report has no content               | `content` null/empty on READY report                                                                   | "This report has no content."                                                                                    | —                               |
| Markdown links not http/https       | Link regex only allows http/https                                                                      | Displayed as plain text                                                                                          | Use full https URL.             |

#### O. Related Pages

- **Security Events (`/security-events`, Page 03)** — source of `securityEventId` values for INCIDENT reports (use the event ID from the events table/drawer).
- **Servers (`/servers`, Page 04)** — server list used for report scoping and assistant context.
- **Policies (`/policies`, Page 05)** — the assistant can answer "What policy changes do you recommend?"; policy fields underlie the data.
- **Dashboard (`/dashboard`, Page 01)** — overview metrics that reports analyze.
- **Notifications (`/notifications`, Page 11)** — may surface report-related notifications (not verified from this page).

#### P. Implementation Notes and Confidence

- **Verified:** Full `ReportsPage.tsx`, all `pages/reports/*` components (shared, ReportCard, ReportDrawer, CreateReportModal, ChatPanel, Markdown), `reportsService.ts`, `en/ar reports.json`, and `SocketEvents.REPORT_STATUS`; all endpoints, query parameters, status transitions, socket handling, delete role gating (OWNER/ADMIN), create-form validation, chat constraints/streaming, Markdown capabilities, and all labels/messages listed above.
- **Verified nuance:** Report creation is available to all roles in the UI (no client-side role gate on the New report button); deletion is restricted to OWNER/ADMIN in the UI.
- **Verified nuance:** Create modal `onCreated` triggers a **silent** reload, so newly created reports rely on socket `report:status` (or a subsequent non-silent refresh) to appear/update promptly. The socket handler processes `created`/`status_changed`/`deleted`; any non-deleted event triggers a silent reload, while `status_changed` also patches the row immediately.
- **Verified nuance:** In the create modal, preset chips are not disabled while `busy` (only inputs/type buttons are), and the server-side field error keys are mapped directly from `parseApiError(err).fieldErrors`.
- **Verified nuance:** Chat "Copy" label is hardcoded as "Copied"/"Copy" in English or "تم النسخ"/"نسخ" in Arabic based on language prefix, not from locale JSON; the chat "thinking" locale key `reports:chat.thinking` is actually unused because the panel rotates `THINKING_STEPS_EN/AR` constants. The chat error text is not cleared until next send/clear.
- **Verified nuance:** Markdown renderer does not support images or arbitrary HTML (built as React nodes); raw HTML is shown as plain text.
- **Verified nuance:** The chat drawer subtitle "Powered by Gemini · your data stays in your organization" is hardcoded English and not localized.
- **Partially Verified:** Backend report generation lifecycle, socket payload emitters, AI/chat backend behavior (how context is built, which model, error formats), and report summary/markdown content are backend-side; not inspected. No backend files were inspected.
- **Screenshot note:** No screenshot was supplied for this page; visual details beyond source were not independently verified.

---

### Page 09 — Simulations / مختبر المحاكاة

#### A. Purpose

The Simulation Lab lets permitted users simulate traffic against a protected (ONLINE) server using configurable traffic patterns/personas, then watch protection decisions in real time: KPI counters, a 5-second decisions timeline, a decision distribution donut, the live Simulation Events table (click a row to open the standard event drawer), and a **Previous runs** history table with filters, pagination, and the ability to view/continue any run. Runs are created, polled, and stopped strictly through the backend API; all run state/results come from the backend (unavailable values show N/A or "—" rather than invented numbers).

#### B. Page Location

- **Root component:** `frontend/src/pages/SimulationPage.tsx` (route `/simulation`; sidebar/Command Palette entry "Simulation Lab / مختبر المحاكاة").
- **Dedicated folder `frontend/src/pages/simulation/`:**
  - `shared.ts` — limits/constants (`MIN_DURATION_SEC = 30`, `MAX_DURATION_SEC = 900`, `MIN_RPS = 1`, `MAX_TARGET_RPS = 200`, `MAX_MAX_RPS = 300`, `MAX_IP_POOL = 500`, `MAX_PATHS = 30`, `MAX_PATH_LEN = 256`, `MAX_PERSONA_WEIGHT = 1000`, `BUCKET_MS = 5000`, `SIM_ROLES = ['OWNER','ADMIN']`), `PATTERNS` (8 main patterns), `ALL_FILTER_PATTERNS` (13 incl. 5 legacy), `PERSONAS` (8), `BEHAVIOR_PERSONAS` (6), `REALISTIC_MIX_WEIGHTS`, `defaultSettings`/`defaultForm`, `durationToSec`, `parsePaths`, `weightsTotal`, `validateForm`, `buildStartPayload`, `mapBackendFieldErrors`, `STATUS_TONE`, `blockedPercent`, `elapsedSec`, `progressPercent`, `formatClock`, `formatDuration`, `shortId`, `completeTotals`, `approxRps`, `buildTimeline`.
  - `SettingsPanel.tsx` — Simulation settings + Advanced options + WeightsEditor.
  - `LiveBar.tsx` — running progress bar/live RPS/stop.
  - `Charts.tsx` — `TimelineChart` (stacked AreaChart) and `DecisionDonut` (PieChart) via Recharts.
  - `RunEventsTable.tsx` — live event table, decision filter, pagination, row click.
  - `RunsHistory.tsx` — previous runs table.
  - `useSimulationRun.ts` — polling hook (`POLL_MS = 3000`, `RETRY_MS = 4000`, `EVENTS_LIMIT = 50`, `MAX_SNAPSHOTS = 600`) + `useNow`.
- **Directly imported frontend modules:** `frontend/src/services/simulationsService.ts`, `frontend/src/services/serversService.ts` (`listServers`), `frontend/src/services/eventsService.ts` (type `SecurityEvent`), `frontend/src/pages/events/EventDrawer.tsx` (shared event drawer), `frontend/src/components/RiskGauge.tsx`, `frontend/src/services/apiError.ts`, `frontend/src/store/authStore.ts` (`selectHasPermission`), `frontend/src/utils/format.ts` (`cn`, `formatMs`, `formatNumber`, `formatPercent`, `formatDateTime`, `truncate`), shared kit components.
- **Locales:** `frontend/src/locales/en/simulation.json`, `frontend/src/locales/ar/simulation.json`.
- **Screenshots:** the supplied Arabic RTL screenshots for the Simulation Lab (including the settings view and results view) are consistent with the structure below; implementation details are documented from source.

#### C. Layout and Visual Structure

Top to bottom:

1. **Page header** — flask icon, title "Simulation Lab / مختبر المحاكاة", subtitle "Simulate traffic against a protected server and watch protection decisions in real time." Right-side controls: current status **Badge** (dot, pulses when RUNNING), conditional **Stop run** (danger; only when `isRunning && canStop`), and **Start simulation** (primary; disabled with a title showing the reason).
2. **Start-disabled amber notice** (conditional) — shows the reason text when start is disabled and not locked/loading.
3. **Simulation settings card** — header with **Custom mix** and **Reset defaults** buttons; optional cyan locked hint while running, rose form error, amber "no servers / no ONLINE server" notice with **Open Servers** link; core grid: target server, traffic pattern, intensity, duration + unit, target RPS, max RPS cap; collapsible **Advanced options** panel with persona weights editor and additional options.
4. **Live bar** (only while run is PENDING/RUNNING) — pulse dot, "Simulation running", short run ID badge, elapsed/total clock, progress bar, live RPS tile, progress % tile, **Stop simulation** button, and optional poll-delay notice.
5. **KPI row** — 7 `StatCard`s: Total sent, Allowed, Challenged, Rate limited, Blocked (hint block rate), Avg latency, Current RPS (value = progress % with status hint).
6. **Charts row** — Decisions timeline (2/3 width) and Decision distribution donut (1/3 width).
7. **Simulation events card** — header with title/subtitle (+ "· N events" when a run is loaded) and a pulsing "Live" badge when running with stop permission; decision filter; events table; empty/error states; pagination.
8. **Previous runs card** — header with filters (status, pattern, server); table of past runs; error/empty states; pagination.
9. **Event details drawer** — shared `EventDrawer` opened by clicking an event row.

#### D. Sections

##### D.1 Header and Run Controls

- **Status badge:** `lastStatus = run?.status ?? history?.items[0]?.status ?? 'IDLE'`; localized via `status.*`; tone from `STATUS_TONE` (IDLE slate, PENDING amber, RUNNING cyan, STOPPED amber, COMPLETED emerald, FAILED rose); RUNNING adds pulse animation.
- **Start simulation** button (`starting` label "Starting…" while busy): disabled when `startDisabledReason` is non-null, with reason precedence:
  1. `!canRun` (no `simulation:run` permission) → "Your role can view simulations but cannot start them."
  2. `serversLoading` → "Loading servers…"
  3. `onlineIds.length === 0` → "No ONLINE server is available."
  4. `locked` (run is PENDING/RUNNING) → "A simulation is already running."
  - The amber reason banner under the header is shown only when `startDisabledReason && !locked && !serversLoading` (so the locked and loading reasons appear only as button title).
- **Stop run** button in header: shown only when a run is active (`PENDING`/`RUNNING`) AND user has `simulation:stop`; label "Stopping…" while busy; in the code its `disabled` is tied to `!canRun` (so a user who has stop but not run would see the button disabled — documented as source behavior).
- Clicking header Start calls `handleStart`; Stop calls `handleStop`.

##### D.2 Simulation Settings (`SettingsPanel.tsx`)

- Card header: "Simulation settings", subtitle "Defaults are ready — you can start without opening Advanced Settings."; buttons **Custom mix** (pattern label for CUSTOM, disabled when locked) and **Reset defaults** (disabled when locked).
- Locked hint (cyan): "Settings are locked while a run is active. Changes only apply to a new run." when `locked` (PENDING/RUNNING).
- **Form error box** (rose, role alert) showing `formError` (client/server start errors).
- **No-server warnings:** when servers finished loading without error and no server is ONLINE:
  - no servers at all → "No servers found. Add and verify a server first, then come back to run a simulation."
  - servers exist but none ONLINE → "No ONLINE server is available, so the simulation cannot start. Wait until a server comes online or check its status."
  - Both end with the link **Open Servers** → navigates to `/servers`.
- **Core fields** (3-column responsive grid; disabled when locked):
  - **Target server** — skeleton while loading; inline rose error box with **Retry** if server load failed; otherwise select: placeholder "Select a server…" or "No servers found…"; each server option `{domain} — {status}`; non-ONLINE options disabled. Default selection: first ONLINE server loaded (keeps user's existing choice if still ONLINE). Under the select, if selected server `mode === 'MONITOR_ONLY'`, shows amber badge "MONITOR_ONLY" and hint "Decisions will be recorded, but traffic will mostly be allowed according to policy." (badge text localized: Arabic "مراقبة فقط").
  - **Traffic pattern** — select of 8 patterns; description shown beneath. Changing pattern resets weights to `REALISTIC_MIX_WEIGHTS` for non-CUSTOM (CUSTOM keeps current weights and opens Advanced; any switch to CUSTOM opens Advanced).
  - **Intensity** — select LOW / MEDIUM / HIGH with hint "Controls the persona weights used in the simulation".
  - **Duration** — number input (min 1) + unit select seconds/minutes; hint "Min {{min}}s · Max {{max}}s (or per plan)" plus live total when valid (e.g. "· = 2m"); validation 30–900 seconds (whole number).
  - **Target RPS** — number input; hint "Average target rate (the worker adds jitter)"; validation integer 1–200.
  - **Max RPS Cap** — number input; hint "Safety ceiling for the request rate"; validation integer 1–300 and must be ≥ Target RPS.
- **Advanced options** collapsible button: icon, "Advanced options", badges "Optional" and (when pattern CUSTOM) "custom"; chevron rotates when open. Default collapsed.
- **Advanced content:**
  - When pattern is not CUSTOM: info note "Weights shown here are the defaults of {{pattern}}. Use Customize to edit them (switches the pattern to custom)."
  - **WeightsEditor** — lists 8 personas (`PERSONAS`) with key (mono), localized description, range slider 0–1000 step 1, number input 0–1000, and computed percentage of total; total displayed at top (rose when ≤ 0). Inputs disabled unless pattern is CUSTOM and not locked; error text if invalid. Weights are clamped 0–100 and rounded on manual edit inside the component (note: slider/number allow up to 1000 in markup but `setWeight` clamps to 100).
  - **Additional options** grid:
    - **IP Pool Size (Legit)** — number, 1–500, hint "IPs used to simulate legitimate visitors".
    - **IP Pool Size (Attack)** — number, 1–500, hint "IPs used to simulate attackers".
    - **Seed** — number min 0, placeholder "Random", hint "Empty = random. Same settings + same seed = same distribution"; integer 0–2,147,483,647 if provided.
    - **AI Anomaly Mode** — select `auto` / `fixed` / `off`.
    - **AI Fixed Score** — number step 0.05, min 0 max 1, hint "0 – 1 · used when AI mode is fixed"; disabled unless mode is `fixed`; required 0–1 when fixed.
    - **Enable JA Headers** — toggle + "Enabled"/"Disabled" text, hint "Send JA3/JA4 when the worker and gateway support it"; default on.
    - **Prefer Paths** — LTR text input, placeholder `/, /login, /api/health`, hint "Comma separated, e.g. /, /login, /api/health (empty = backend defaults)"; validation ≤30 paths, each start with `/`, each length ≤256 (split on comma/newline).
    - **Behavior personas (optional)** — chips for `realistic_human`, `touch_human`, `linear_bot`, `replay_bot`, `unscripted_bot`, `temporal_contradiction_bot`; toggled on/off (active cyan); hint "Attach synthetic behavioral telemetry personas to the simulated requests".
- **Defaults** (`defaultSettings`): pattern `REALISTIC_MIX`, duration `120` sec, targetRps `15`, maxRps `40`, intensity `MEDIUM`, weights = REALISTIC_MIX_WEIGHTS `{legit_ok:45, legit_sensitive:15, rate_soft:10, rate_hard:5, bot_ua:8, fail_js:7, pass_js:5, bad_ip:5}`, ipPoolLegit `40`, ipPoolAttack `100`, enableJaHeaders `true`, aiMode `auto`, aiFixedScore `0.7`, paths empty, seed empty, behaviorPersonas `[]`.
- **Patterns shown in select (`PATTERNS`, 8):** Realistic mix (default), Legitimate only, Login focus, Rate stress, Bot wave, Ban & recovery, Full pipeline, Custom mix. The history filter also includes legacy patterns: NORMAL, SUSPICIOUS_BURST, REPEATED_REQUESTS, UNUSUAL_BEHAVIOR, KNOWN_TEST_SOURCE.
- **Reset defaults** (`handleReset`): clears errors/formError, keeps selected `serverId`, restores `defaultSettings(f.pattern)` and shows info toast with hardcoded English "Settings reset" / "Defaults restored for the selected pattern."

##### D.3 Start Validation and Payload

- `validateForm(form, onlineIds)` (client, mirrors backend Zod per comments):
  - serverId must be selected and ONLINE → "Select a valid ONLINE server".
  - Duration: whole number; must be 30–900 seconds → "Enter a whole number" / "Duration must be between 30 and 900 seconds" (Arabic messages are not localized — they are hardcoded English strings).
  - Target RPS integer 1–200; Max RPS integer 1–300 and ≥ targetRps.
  - CUSTOM weights: each integer 0–1000 and sum > 0.
  - IP pools integer 1–500 each.
  - aiFixedScore when aiMode fixed: 0–1.
  - paths: ≤30, every path starts with `/`, each ≤256 chars.
  - seed if non-empty: integer 0–2,147,483,647.
- On validation failure: errors rendered under fields; if any advanced-field error (weights, pools, aiFixedScore, paths, seed) auto-opens Advanced; warning toast with hardcoded English "Check the highlighted fields" / "Some settings are not valid yet."
- `buildStartPayload(form)`:
  - Always sends `{serverId, pattern, durationSec, targetRps, maxRps, intensity}` (duration converted to seconds).
  - Builds `options` with only values differing from `defaultSettings(pattern === 'CUSTOM' ? 'REALISTIC_MIX' : pattern)`: for CUSTOM sends `personaWeights`; sends `ipPoolLegit`, `ipPoolAttack`, `enableJaHeaders`, `aiMode` only when different from defaults; `aiFixedScore` when aiMode === 'fixed'; `paths` when non-empty; `seed` when non-empty (`Number`); `behaviorPersonas` when non-empty (deduplicated). Omits `options` entirely when empty.

##### D.4 Start and Stop Behavior

- `handleStart`: aborts if disabled; validates; calls `POST /simulations` (`startSimulation`); on success `tracker.track(created, {live:true})`, sets history page 1, silent-reloads history, toast success "Simulation started / The traffic worker is generating requests now."
  - Errors: 400 → maps backend field errors (`mapBackendFieldErrors` maps `durationSec`→`durationValue`, `options.personaWeights*`→`weights`, `options.paths*`→`paths`, etc.) and sets `formError` to parsed message; 404 → `serverId` error "Server not found. Refresh the list and pick another server.", formError "The selected server was not found.", reloads servers; 409 → formError "A simulation is already running for this server or company. Stop it or wait until it finishes, then try again.", silent history reload; other → formError parsed message. Always error toast "Failed to start simulation" + parsed message.
- `handleStop`: guards if no run/not active/stopping; calls `POST /simulations/:id/stop`; merges partial response via `tracker.applyPartial` (status, stoppedAt, totals, avgLatencyMs, errorMessage); info toast "Simulation stopped" with description "Final results are ready." (uses `toast.completedDesc`); silent history reload. Error toast "Failed to stop simulation" + message.
- Polling/tracking details in D.8.

##### D.5 Live Bar (`LiveBar.tsx`)

Shown when `run && isRunning` (PENDING or RUNNING):

- Pulse dot + "Simulation running" + short run ID (first 8 chars, mono slate badge).
- Clock: elapsed `mm:ss` / total duration `mm:ss` (`elapsedSec` from `startedAt` vs `now`, `formatClock`; for non-running with stoppedAt uses stop time; LiveBar only renders while active).
- Progress bar: width `progressPercent(run, now)` (COMPLETED → 100; otherwise elapsed/duration clamped 0–100; null if no duration).
- **Live RPS** tile: `approxRps(snapshots)` — computed from snapshot totals when ≥2 snapshots exist and a reference snapshot within 8 seconds; shows `≈ x.x` or "N/A".
- **Progress** tile: `Math.round(pct)%` or "N/A".
- **Stop simulation** danger button with loading/stopping label; `disabled={!canStop}` where page passes `canStop={canRun}` (so LiveBar Stop depends on `simulation:run`, while the header Stop depends on `simulation:stop` + `!canRun` disabled — verified source quirk).
- **Poll error footer** (amber): "Live updates are delayed — retrying. ({pollError})" when a poll request failed.

##### D.6 KPI Cards

Seven `StatCard`s in a responsive grid (2 / 3 / 4 / 7 columns):

1. **Total sent** — `totals.sent` (cyan, Send icon).
2. **Allowed** — `totals.allowed` (emerald, ShieldCheck).
3. **Challenged** — `totals.challenged` (indigo, ShieldQuestion).
4. **Rate limited** — `totals.rateLimited` (amber, Gauge).
5. **Blocked** — `totals.blocked` (rose, Ban) with hint "Block rate: {formatPercent(blockedPercent)}" when totals exists (blockedPercent = blocked/sent\*100, null if no data).
6. **Avg latency** — `formatMs(run.avgLatencyMs)` or "N/A" (slate, Timer).
7. **Current RPS** (label from `kpis.approxRps`) — value is **progress percent** `Math.round(progress)%` or "N/A" when no run, with hint = run's localized status label (cyan, Percent).

- Loading skeleton (`kpiLoading`) only when a run exists, tracker loading, and `run.totals.sent === undefined`; with no run, values show localized undefined/"—" for numbers and "N/A" for latency/progress (because `formatNumber(undefined)` is used).
- State persists from whichever run is currently tracked (live or a viewed historical run).

##### D.7 Charts (`Charts.tsx`)

- **Timeline chart** (lg 2 cols): header title hardcoded English "Decisions over time"; subtitle hardcoded English based on `timeline.source`:
  - `live`: "Grouped every 5s from live counters"
  - `events`: "Grouped every 5s from the latest loaded events"
  - `none`: "Grouped every 5 seconds"
    Legend: Allowed (#34d399), Challenged (#818cf8), Rate limited (#FDE293), Blocked (#F6AEA9). Body: skeleton h-72 while `loading && points.length === 0`; EmptyState "No data recorded yet"; else stacked `AreaChart` with X labels `bucketLabel` (`m:ss` every 5 seconds from run start), Y integer ticks, tooltip label `t + {label}`. Animation disabled.
  - `buildTimeline`: uses live snapshots if ≥2 snapshots and first snapshot within 10 s of `startedAt` (last snapshot per 5 s bucket, deltas per decision); otherwise builds buckets from loaded events (`createdAt` bucketed every 5 s counting ALLOW/CHALLENGE/RATE_LIMIT/BLOCK; MONITOR not counted in events timeline); if no points → source `none`.
- **Decision donut** (1 col): header hardcoded English "Decision distribution" / "Protection decisions during the run". Loading skeleton (h-72) when loading and sum 0; EmptyState "No data recorded yet" when sum 0; else PieChart donut (inner 64%, outer 90%, padding 3) with center total + "Decisions", tooltip formatted numbers, and breakdown list of the four decisions with counts and percentages.
- Both chart cards receive `loading={Boolean(run) && tracker.loading}`.

##### D.8 Simulation Events Card (`RunEventsTable.tsx`)

- Card header: title "Simulation events", subtitle "Events generated during this simulation run" plus ` · {Math.min(events.length, 50)} events` when a run exists; pulsing cyan Live badge with Radio icon when running and `canStop` (i.e., `simulation:stop`).
- **Decision filter** select (width w-44) shown only when a run is loaded: All decisions (`''`) + ALLOW, MONITOR, RATE_LIMIT, CHALLENGE, BLOCK; changing resets events page 1 and fetches.
- **Columns (9):** Time (`toLocaleTimeString('en-GB')`), IP, Path (method colored by method + truncated path 28 chars, title `METHOD path`), Decision (`DecisionBadge`), Risk (`RiskGauge score`), Stage (`decidedAtStage` with `_`→space, lowercase, or —), Latency (`processingTimeMs ms` or —), Persona (`reasonDetails.persona` string as slate mono badge or —), chevron column.
- Rows show a colored left border and background tint by decision (ALLOW emerald, MONITOR sky, CHALLENGE indigo, RATE_LIMIT amber, BLOCK rose).
- Clicking a row calls `onRowClick` → opens the shared `EventDrawer` for that event (same drawer as Security Events).
- Loading: 6 skeleton rows when a run exists, loading, and no events; error with no events → `ErrorState` with retry; empty states:
  - no run: "No run selected / Start a simulation or open a previous run to see its security events."
  - running: "Waiting for events… / Events appear here as soon as the Gateway starts deciding on simulated requests."
  - finished run: "No events for this run / No security events are linked to this run."
- Pagination: shown only when `pagination.totalPages > 1`; shared `PaginationBar` without page-size control. Events limit fixed at 50.

##### D.9 Previous Runs (`RunsHistory.tsx`)

- Card header: history icon, title "Previous runs", subtitle "Past simulation experiments and results"; filters (right):
  - Status select: All statuses + PENDING, RUNNING, COMPLETED, STOPPED, FAILED (labels raw enum values; changing resets page 1).
  - Pattern select: All patterns + 13 `ALL_FILTER_PATTERNS` (raw enum values; resets page 1).
  - Server select: All servers + servers from `listServers` (resets page 1).
- Table columns (7): Date (`formatDateTime(startedAt)`), Pattern (localized `patterns.<lowercased>.label` fallback raw), Duration (`formatDuration(durationSec)` — `{n}s`, `{m}m`, `{m}m {ss}s`, or "—"), Total Sent (`formatNumber(totals.sent)`), Blocked % (`formatPercent(blockedPercent(totals))`), Status (`Badge` with `STATUS_TONE` + localized status), Actions (**View** button with Eye icon; title "View this run" or locked hint).
- Selected run row is highlighted cyan; rows dim while loading; 4 skeleton rows on initial load; ErrorState with retry when error and no items; EmptyState "No simulation runs recorded yet".
- **View** disabled for other rows while a run is currently active (`lockedRunId && lockedRunId !== run.id`), title "Stop or wait for the current run to finish first". Clicking **View** calls `handleView` → `tracker.track(item, {live:false})` (loads/polls that run's details & events, clears snapshots/decision filter/event page and closes event drawer).
- Pagination shown when `pagination.total > 0`; default limit `HISTORY_DEFAULT_LIMIT = 10`; `PaginationBar` with page/limit controls (changing limit resets page 1). `loadHistory({silent:true})` used after start/stop/finish.

##### D.10 Polling, Resume, and Finish Handling (`useSimulationRun.ts`)

- **No Socket.IO** is used for simulations; tracking is polling-only.
- `track(initial, {live})`: sets run, resets events/pagination/page 1/decision filter/errors/snapshots/pollError, sets loading and event loading, sets runId. `liveHintRef` = passed live flag or status PENDING/RUNNING.
- **Polling effect** runs while runId exists:
  - Immediate `tick()` then every `POLL_MS = 3000` ms; after any failure `RETRY_MS = 4000` ms.
  - Each tick: `GET /simulations/:id` → updates run, loading false, pushes snapshot (if `totals.sent !== undefined`, capped at 600 snapshots), clears pollError; if status becomes RUNNING marks `sawRunning`; if terminal (`STOPPED`/`COMPLETED`/`FAILED`) fetches events once and calls `onFinished(run, sawRunning)` then stops polling; otherwise fetches events for current page/decision (limit 50) and schedules next tick.
  - On error: sets `loading`/`eventsLoading` false, sets `pollError` to parsed message; stops polling immediately on 404 or 403; otherwise retries in 4 s.
- **Events effect:** fetches `GET /simulations/:id/events` whenever runId, eventsPage, or decisionFilter changes.
- **Resume on page refresh:** after the first history load on page 1 (once), if an item is RUNNING or PENDING and no run is tracked, calls `track(active, {live:true})` to resume it. (Because history default sort/order comes from the backend response, it picks the first active item in `history.items`.)
- **Finish callback:** silent history reload; if `liveObserved` (saw RUNNING or was tracked as live): COMPLETED → success toast "Simulation completed / Final results are ready."; FAILED → error toast "Simulation failed" with run.errorMessage. STOPPED does not produce a finish toast here (stop action shows its own info toast).
- Loading a historical run via View with `live:false` still polls once to fetch the full detail and events; `liveObserved` stays false unless it was RUNNING at some poll, so no completion toast for old runs.
- Non-running poll error (e.g., failed to load old run): rose box with `pollError` shown above KPIs.

#### E. Buttons and Actions

| #   | Label (EN / AR)                          | Location             | Purpose                          | Behavior / conditions                                                                                              |
| --- | ---------------------------------------- | -------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1   | **Start simulation / بدء المحاكاة**      | Header               | Start run                        | Disabled unless `simulation:run`, servers loaded, ≥1 ONLINE server, no active run; validates; `POST /simulations`. |
| 2   | **Stop run / إيقاف التشغيل**             | Header               | Stop active run                  | Shown when run active AND `simulation:stop`; disabled if `!canRun` (source quirk); `POST /simulations/:id/stop`.   |
| 3   | **Custom mix / مزيج مخصص**               | Settings header      | Switch to CUSTOM + open Advanced | Disabled while locked; resets nothing, opens advanced.                                                             |
| 4   | **Reset defaults / استعادة الافتراضيات** | Settings header      | Reset form to defaults           | Keeps serverId; info toast hardcoded; disabled locked.                                                             |
| 5   | **Advanced options** toggle              | Settings             | Expand/collapse advanced panel   | Shows Optional/custom badges; chevron rotates.                                                                     |
| 6   | **Open Servers / فتح صفحة السيرفرات**    | No-server warning    | Navigate to `/servers`           | Link inside warning text.                                                                                          |
| 7   | **Retry / إعادة المحاولة**               | Server load error    | Reload servers                   | Calls `loadServers`.                                                                                               |
| 8   | **Stop simulation / إيقاف المحاكاة**     | LiveBar              | Stop active run                  | Disabled if `!canRun`; loading while stopping.                                                                     |
| 9   | Decision filter select                   | Events card          | Filter events                    | ALLOW/MONITOR/RATE_LIMIT/CHALLENGE/BLOCK; resets page 1.                                                           |
| 10  | Event row click                          | Events table         | Open event drawer                | Shared `EventDrawer`.                                                                                              |
| 11  | Events pagination                        | Events card          | Page events                      | Only when totalPages > 1.                                                                                          |
| 12  | History filters (status/pattern/server)  | Previous runs header | Filter history                   | Reset page 1.                                                                                                      |
| 13  | **View / عرض**                           | History row          | Load/view run                    | Disabled for other rows while active run exists; `track(item,{live:false})`.                                       |
| 14  | History pagination                       | Previous runs footer | Page/limit history               | Default limit 10.                                                                                                  |
| 15  | **Retry** in table error states          | Events/History       | Retry fetch                      | `refreshEvents` / `loadHistory`.                                                                                   |
| 16  | Advanced chips/inputs/sliders            | Advanced panel       | Configure weights/options        | Disabled locked; weights only editable when CUSTOM.                                                                |

#### F. Forms and Modals

- The simulation settings are an inline form (not a modal), described in D.2/D.3.
- `EventDrawer` is a slide-over drawer from `pages/events/EventDrawer.tsx` — same as documented on Page 03.
- There is no confirmation modal for Start or Stop; Start validates inline and Stop executes immediately.
- Hardcoded English validation/toast strings (not localized) are listed in P.

#### G. Filters, Tabs, Dropdowns, and Controls

| Control                | Type            | Options / values                     | Effect                                                   |
| ---------------------- | --------------- | ------------------------------------ | -------------------------------------------------------- |
| Target server          | select          | org servers (only ONLINE selectable) | `serverId`; default first ONLINE                         |
| Traffic pattern        | select          | 8 patterns                           | resets weights (unless CUSTOM), opens Advanced on CUSTOM |
| Intensity              | select          | LOW, MEDIUM, HIGH                    | payload `intensity`                                      |
| Duration + unit        | number + select | sec/min, 30–900s total               | payload `durationSec`                                    |
| Target RPS / Max RPS   | number          | 1–200 / 1–300 (≥ target)             | payload                                                  |
| AI Anomaly Mode        | select          | auto, fixed, off                     | `options.aiMode` when non-default; enables fixed score   |
| Enable JA Headers      | toggle          | true/false                           | `options.enableJaHeaders` when non-default               |
| Behavior personas      | toggle chips    | 6 ids                                | `options.behaviorPersonas`                               |
| Events decision filter | select          | all + 5 decisions                    | per-run events query                                     |
| History status         | select          | all + 5 statuses                     | list query status                                        |
| History pattern        | select          | all + 13 patterns                    | list query pattern                                       |
| History server         | select          | all + org servers                    | list query serverId                                      |
| Events pagination      | PaginationBar   | page (limit fixed 50)                | run events query                                         |
| History pagination     | PaginationBar   | page + limit (initial 10)            | list query                                               |

#### H. Navigation and Destinations

- **Open Servers** link in the no-ONLINE-server warning navigates to `/servers`.
- Event rows open the shared EventDrawer (no route change).
- No other in-page navigation to dashboard routes. The page does not use the URL to persist form/run/filter state; refreshing resets form/history filters and attempts to resume an active run from the first page of history.

#### I. Data Displayed

API calls (`simulationsService.ts`):

- `GET /servers?limit=100&sortBy=domain&sortOrder=asc` (target/history server lists).
- `GET /simulations?page&limit&status?&serverId?&pattern?` → `{items: SimulationRun[], pagination}` (normalized: status uppercased, unknown → `FAILED`; totals numeric; pagination fields with fallbacks; limit default in service fallback 20, page uses 10).
- `POST /simulations` `StartSimulationInput` → created `SimulationRun`.
- `GET /simulations/:id` → `SimulationRun` (polled every 3 s while active).
- `POST /simulations/:id/stop` → partial run merged into current run.
- `GET /simulations/:id/events?page&limit=50&decision?` → `{events: SecurityEvent[], pagination}`.

Displayed run fields: status, pattern, durationSec, totals (sent/allowed/challenged/rateLimited/blocked; `failed` exists in totals but is not shown in KPIs), avgLatencyMs, errorMessage (in failed toast), startedAt/stoppedAt (timing/progress), serverId/serverDomain/serverStatus/serverMode (selected server hint), createdAt? not shown, startedBy? not shown, options not shown. History shows date, pattern, duration, totalSent, blocked%, status.

#### J. Settings

- Simulation form settings persist only in component state (no localStorage/DB) and reset on page reload (reload restores defaults for new form).
- No persisted user table preferences; history page/limit/filters are component state (default page 1, limit 10, no filters).
- Advanced defaults are listed in D.2.

#### K. Conditional and Hidden Functionality

- **Start** disabled for users without `simulation:run`, while servers load, when no ONLINE server exists, or while a run is active; reason shown as button title, plus amber banner for permission/no-server reasons when not locked/loading.
- **Header Stop** only when active run AND `simulation:stop`; **LiveBar Stop** only while active (inside LiveBar) with disabled tied to `!canRun`.
- **Settings lock:** all inputs/buttons disabled while PENDING/RUNNING; cyan locked hint shown.
- **Advanced panel** collapsed by default; auto-opens when selecting CUSTOM, clicking Custom mix, or when a client validation error concerns an advanced field.
- **AI Fixed Score** enabled only when AI mode = `fixed`.
- **Weights editor** read-only unless pattern = CUSTOM.
- **Monitor-only warning** under server select only for a selected server with `mode === 'MONITOR_ONLY'`.
- **Live bar** only while run is PENDING/RUNNING; **Live badge** in events header only then and with stop permission.
- **Non-running poll error** rose banner only when a run is loaded, not active, and pollError exists.
- **Decision filter** only when a run exists.
- **History View** disabled for rows other than the active run while a run is active.
- **Pagination** hidden in events unless >1 page; history pagination hidden when total = 0.
- **Timeline source** may show snapshot-based, event-based, or empty state depending on available data.

#### L. States

| State                           | Where                       | Behavior                                                                                                                                               |
| ------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Servers loading                 | Target server field         | Skeleton input.                                                                                                                                        |
| Servers error                   | Target server field         | Rose inline error + Retry button; no-server warning suppressed while loading/error.                                                                    |
| No servers / no ONLINE server   | Settings                    | Amber warning with Open Servers link; Start disabled with reason.                                                                                      |
| Settings locked                 | Settings                    | Inputs disabled; cyan locked hint; Customize/Reset disabled.                                                                                           |
| Validation errors               | Settings                    | Inline errors; advanced auto-open if relevant; warning toast.                                                                                          |
| Starting                        | Header button               | Loading spinner, "Starting…"; validated payload posted.                                                                                                |
| Start failure 400/404/409/other | Settings                    | Field errors mapped where applicable; formError box; toast "Failed to start simulation". 404 reloads servers; 409 reloads history.                     |
| Active run (PENDING/RUNNING)    | Header/LiveBar/events       | Header Stop available per permissions; LiveBar shown; status badge RUNNING pulses; events Live badge; polling every 3 s.                               |
| Poll failure                    | LiveBar or rose banner      | LiveBar amber "Live updates are delayed — retrying. (msg)" while active; rose box if not active; retry every 4 s; stops on 404/403.                    |
| Run finishes                    | Toasts + history            | History silent reload; success toast if COMPLETED and live-observed; error toast if FAILED (with errorMessage); STOPPED no finish toast.               |
| Stopping                        | Header/LiveBar stop buttons | Loading "Stopping…"; on success partial merged, info toast "Simulation stopped / Final results are ready."; failure toast "Failed to stop simulation". |
| Viewed historical run           | Whole page                  | KPI/charts/events populate from that run; events loaded via GET; no live toasts unless it turns RUNNING.                                               |
| No run loaded                   | KPIs/charts/events          | KPIs show numbers undefined/N/A; charts show empty; events EmptyState "No run selected".                                                               |
| Events loading/empty/error      | Events card                 | 6 skeletons; waiting/no run/empty-run messages; ErrorState with retry.                                                                                 |
| History loading/empty/error     | Previous runs               | 4 skeleton rows; empty message; ErrorState with retry.                                                                                                 |
| Dismissed/No data               | Charts                      | Skeleton while loading; EmptyState "No data recorded yet".                                                                                             |
| Idle                            | Header                      | Status badge "Idle" (slate) when no run and no history items.                                                                                          |

#### M. Common Questions (FAQ)

**Q: How do I run a simulation?**
A: Pick an ONLINE target server, choose a traffic pattern (default Realistic mix), adjust intensity, duration (30–900 seconds), Target RPS (1–200) and Max RPS cap (1–300, at least the target), optionally open **Advanced options** for persona weights, IP pools, AI mode/score, JA headers, preferred paths, seed and behavior personas. Click **Start simulation**. The page shows the Live bar, KPIs, charts and events while polling the backend every 3 seconds. When it finishes you get a "Simulation completed" toast.

**Q: Why is Start simulation disabled?**
A: The button title (and the amber notice when applicable) gives the reason: your role lacks `simulation:run`; servers are still loading; there is no ONLINE server (add/verify one on `/servers`); or a simulation is already running (PENDING/RUNNING). Settings are locked while a run is active.

**Q: What is the difference between patterns?**
A: Realistic mix (default: natural traffic + small anomalous share), Legitimate only, Login focus (/login and auth endpoints), Rate stress (high volume for rate limits), Bot wave (scrapers, headless, failed JS), Ban & recovery, Full pipeline (all personas sequentially), and Custom mix (edit persona weights manually). Custom mix opens Advanced options where each of the 8 persona weights can be set (weights are converted to percentages during the run).

**Q: What does intensity do?**
A: The hint says it controls the persona weights used in the simulation; it is sent as `intensity` (`LOW`/`MEDIUM`/`HIGH`). Backend applies it.

**Q: How are the KPIs calculated? Are they live?**
A: Values come from the backend run's `totals` and fields, updated by polling once every 3 seconds while the run is active. Total sent, Allowed, Challenged, Rate limited, Blocked come from `totals`; Block rate is `blocked/sent`; Avg latency from `avgLatencyMs`; the "Current RPS" card actually shows the run's progress percent (elapsed/duration), with the run status as hint. The LiveBar shows an approximate live RPS computed from consecutive polling snapshots (when ≥2 snapshots within 8 s exist), otherwise N/A.

**Q: What are the two charts?**
A: The **Decisions over time** stacked area chart groups decisions every 5 seconds from live snapshots (or from the latest loaded events for historical/viewed runs, or shows "No data recorded yet"). The **Decision distribution** donut shows the share of Allowed, Challenged, Rate limited and Blocked decisions from run totals plus a breakdown list with counts/percentages. Chart titles/subtitles are hardcoded English.

**Q: How do I see the events a simulation generated?**
A: The Simulation events table shows events for the selected run (fetched from `GET /simulations/:id/events`, max 50 per page; filterable by Decision). Click a row to open the same EventDrawer used on Security Events. During a running simulation it updates live and says "Waiting for events…" until events arrive.

**Q: How do I view a previous run?**
A: In **Previous runs**, filter by status, pattern, or server, and click **View** on the row. It loads that run's details, KPIs, charts and events. While another run is actively running, View is disabled for other runs (tooltip "Stop or wait for the current run to finish first") so live tracking isn't interrupted. Pagination defaults to 10 runs per page.

**Q: What happens if I refresh the page while a simulation is running?**
A: On load the page fetches history; if the first page contains a PENDING or RUNNING run and none is tracked, it resumes tracking it automatically and continues polling.

**Q: How do I stop a run?**
A: Use **Stop run** in the header (requires `simulation:stop`) or **Stop simulation** in the Live bar. The backend returns a partial run which is merged in; you get an info toast "Simulation stopped / Final results are ready." and history reloads. Note: in the current frontend the LiveBar Stop button's enabled state is driven by `simulation:run` (page passes `canStop={canRun}`), while the header Stop requires `simulation:stop` and is disabled when `simulation:run` is missing — see P.

**Q: Why do some fields show "N/A" or "—"?**
A: The page only displays backend values. Latency/progress show "N/A" when unavailable; event stage/latency/persona and durations show "—" when null; Live RPS shows "N/A" until two snapshots allow an estimate. This is intentional (no invented numbers).

**Q: Does the simulation call the Gateway directly from my browser?**
A: No. The UI only talks to the backend API; the backend manages the traffic worker and returns run state and events.

**Q: What is the "Monitor only" badge next to the selected server?**
A: If the chosen server's `mode` is `MONITOR_ONLY`, the settings show a warning badge and the hint "Decisions will be recorded, but traffic will mostly be allowed according to policy."

**Q: What are Behavior personas and Prefer Paths?**
A: Advanced options: Behavior personas attach synthetic behavioral telemetry personas (`realistic_human`, `touch_human`, `linear_bot`, `replay_bot`, `unscripted_bot`, `temporal_contradiction_bot`) to simulated requests; Prefer Paths is a comma/newline-separated list of paths (each starting with `/`, up to 30 paths, max 256 chars) sent as `options.paths`; empty uses backend defaults.

**Q: Why didn't my form changes persist after reload?**
A: Form settings, filters, and viewed run are kept only in page state; reload restores defaults. The only persisted artifact is the simulation run history and its events on the backend.

#### N. Common Errors and Troubleshooting

| Error / situation                        | Cause                                                                                                                     | What the user sees                                                                                       | Recovery                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Start disabled                           | No permission, loading servers, no ONLINE server, or active run                                                           | Disabled Start with title reason; amber banner for non-locked reasons                                    | Resolve cause; go to `/servers` via Open Servers if no online server. |
| Client validation failure                | Duration/RPS/pools/paths/seed/weights/score invalid                                                                       | Inline errors; advanced auto-opens when needed; toast "Check the highlighted fields"                     | Fix highlighted fields.                                               |
| Start 400                                | Backend schema validation                                                                                                 | Mapped field errors + rose formError with message + toast "Failed to start simulation"                   | Correct fields.                                                       |
| Start 404                                | Selected server disappeared                                                                                               | serverId error + formError "The selected server was not found."; servers reloaded; toast                 | Pick another server.                                                  |
| Start 409                                | Run already active for server/org                                                                                         | formError conflict message; silent history reload; toast                                                 | Stop/wait for active run.                                             |
| Start other error                        | Network/5xx etc.                                                                                                          | formError parsed message + toast                                                                         | Retry.                                                                |
| Servers load error                       | `GET /servers` fails                                                                                                      | Inline error box with Retry in Target server field; Start disabled with "No ONLINE server is available." | Retry / reload.                                                       |
| Stop failure                             | `POST /:id/stop` rejects                                                                                                  | Toast "Failed to stop simulation" + message                                                              | Retry.                                                                |
| Poll failure while running               | Poll request rejects                                                                                                      | LiveBar amber "Live updates are delayed — retrying. (msg)"; retries every 4 s                            | Wait; if 404/403 polling stops and error remains.                     |
| Poll failure on old run                  | 404/403 or other error for viewed historical run                                                                          | Rose banner above KPIs with message; polling stops on 404/403                                            | View another run / refresh.                                           |
| No history                               | `GET /simulations` empty                                                                                                  | EmptyState "No simulation runs recorded yet"                                                             | Start a simulation.                                                   |
| History load error                       | `GET /simulations` fails                                                                                                  | ErrorState with Retry                                                                                    | Retry.                                                                |
| Run events error                         | `GET /simulations/:id/events` fails                                                                                       | ErrorState in events card with Retry                                                                     | Retry.                                                                |
| View disabled                            | Another run active                                                                                                        | Button disabled with locked hint tooltip                                                                 | Stop or wait for active run.                                          |
| No events yet                            | Run starting or no decisions linked                                                                                       | Waiting / empty-run empty state                                                                          | Wait / check filter.                                                  |
| Run failed                               | Backend status FAILED                                                                                                     | Error toast title "Simulation failed" + run.errorMessage (if live-observed)                              | Review error; start a new run.                                        |
| 404/403 from simulations API normalizers | Unknown/invalid status from API                                                                                           | `normalizeStatus` coerces unknown status to FAILED                                                       | Check backend response.                                               |
| Hardcoded English messages in Arabic UI  | Some errors/presets/toast strings are hardcoded English in `shared.ts`, `SimulationPage.tsx`, `LiveBar.tsx`, `Charts.tsx` | Mixed-language messages                                                                                  | Documented; not a translation bug from backend.                       |

#### O. Related Pages

- **Servers (`/servers`, Page 04)** — ONLINE servers are required targets; "Open Servers" link; server mode PROTECT vs MONITOR_ONLY affects decisions.
- **Security Events (`/security-events`, Page 03)** — the shared `EventDrawer` and `RiskGauge` are reused; simulation events are stored as security events linked to the run.
- **Policies (`/policies`, Page 05)** — protection thresholds, rate limits, challenges, AI anomaly toggle affect simulated decisions.
- **Behavior (`/behavior`, Page 14)** — behavior personas correspond to behavioral telemetry analytics.
- **Reputation (`/reputation`, Page 06)** — simulated bans may affect device reputation entries.

#### P. Implementation Notes and Confidence

- **Verified:** Full `SimulationPage.tsx`, all `pages/simulation/*` modules (`shared.ts`, `SettingsPanel.tsx`, `LiveBar.tsx`, `Charts.tsx`, `RunEventsTable.tsx`, `RunsHistory.tsx`, `useSimulationRun.ts`), `simulationsService.ts`, and `en/ar simulation.json`; permissions (`simulation:run`, `simulation:stop`), validation limits/payload composition, polling constants/terminal handling, stop merge logic, resume behavior, chart/timeline derivation, history and events tables, KPI derivations, and all endpoints/query parameters and labels listed above.
- **Verified nuances / discrepancies:**
  - **Stop permission quirk:** Header **Stop run** renders only with `simulation:stop`, but its `disabled` is `!canRun`; the LiveBar **Stop simulation** receives `canStop={canRun}` (run permission), not stop permission. In practice both work for OWNER/ADMIN with both permissions, but a role with only `simulation:stop` sees the header button disabled and no LiveBar button, while a role with only `simulation:run` sees the LiveBar stop enabled and no header stop.
  - **"Current RPS" KPI** displays run progress percentage (`Math.round(progress)%`), not RPS; the actual approximate RPS is shown in the LiveBar.
  - **Chart titles/subtitles** ("Decisions over time", "Decision distribution", "Grouped every 5s…", "Protection decisions during the run") and several validation/toast strings ("Settings reset", "Defaults restored…", "Check the highlighted fields", "Some settings are not valid yet.", conflict/404 formErrors, "Live updates are delayed — retrying.") are hardcoded English and do not switch with the Arabic UI.
  - **Weight clamping mismatch:** `WeightsEditor` inputs/slider advertise max `MAX_PERSONA_WEIGHT = 1000`, but `setWeight` clamps values to 0–100; validation and backend schema comment say 0–1000. Effectively UI edits stay 0–100.
  - **`buildStartPayload` options:** because `defaultSettings` defaults for non-CUSTOM patterns are all REALISTIC_MIX values, options are only sent when the user changes them from those defaults; `personaWeights` is sent only for CUSTOM; `aiFixedScore` is sent only when aiMode is fixed.
  - **Pattern change weights:** changing to a non-CUSTOM pattern resets weights to `REALISTIC_MIX_WEIGHTS` rather than pattern-specific defaults in the frontend.
  - **Start disabled reason 409/500:** start errors only displayed in the Settings rose box (`formError`) plus toast; not in an amber banner.
  - **`SIM_ROLES`** is exported in `shared.ts` but not used by this page; permissions are enforced via `simulation:run` / `simulation:stop`.
  - **History View with active run:** only the active run row's View is enabled so the tracked run isn't switched; viewing a historical run also polls immediately once.
  - **Time display:** event time uses `toLocaleTimeString('en-GB')`; history dates use `formatDateTime`.
- **Partially Verified:** Backend simulation engine behavior (how patterns/intensity/options/AI modes affect the generated traffic, actual duration limits per plan, how `totals.failed` and `status` transitions are produced, how runs/events are persisted and scoped), and backend sorting/order of `GET /simulations` (frontend does not send sort params). No backend files were inspected.
- **Screenshot note:** Arabic RTL Simulation Lab screenshots were provided; visual layout matches the source structure described. No visual verification beyond those screenshots.

---

### Page 10 — Team / الفريق

#### A. Purpose

The Team page (Team Management) lets users with `team:view` inspect the organization's members, permission groups, and invitations across three URL-persisted tabs. Users with `team:manage` can change member roles, assign groups, add/remove per-member permission overrides, activate/deactivate members, create/edit/delete groups and manage group membership, and create, resend, or revoke invitations. The page itself performs no API calls; each tab owns its loading/error/empty/retry states and fetches fresh data when mounted.

#### B. Page Location

- **Root component:** `frontend/src/pages/TeamPage.tsx` (route `/team`; sidebar/Command Palette entry gated by `team:view`).
- **Dedicated folder `frontend/src/pages/team/`:**
  - `MembersTab.tsx` — member list, filters, mobile cards, member drawer (role/groups/overrides/activate).
  - `GroupsTab.tsx` — group cards, create/edit modal, delete, group details modal with member search/add/remove.
  - `InvitesTab.tsx` — invite list, status tabs, create invite modal, delivery banner, resend/revoke confirm modals.
  - `shared.ts` — `formatRole`, `roleColor`, `statusColor`, `inviteStatusColor`, locale-aware `formatDate`/`formatDateTime` (ar-EG, de-DE, zh-CN, en-US; invalid date → "—").
  - `Notice.tsx` — `useNotice` inline bottom toast (auto-dismiss 4000 ms; success/error styles; `role="status"`).
  - `Pager.tsx` — prev/next pagination with RTL-mirrored chevrons and "{page} / {totalPages}" label.
- **Directly imported frontend modules:** `frontend/src/services/teamService.ts`, `frontend/src/hooks/useDebounce.ts` (350 ms in Members/Groups and member search), `frontend/src/store/authStore.ts` (`selectHasPermission`, `selectIsAuthenticated`), shared kit components (`Modal`, `Field`, `TextInput`, `Button`, `EmptyState`, `ErrorState`), `frontend/src/locales/en/team.json`, `frontend/src/locales/ar/team.json`.
- **Screenshot:** none of the supplied screenshots maps directly to the Team page; documented from source only.

#### C. Layout and Visual Structure

1. **Page header** — Users icon, title "Team Management / إدارة الفريق", subtitle "Members • Groups • Invites & Permissions / الأعضاء • المجموعات • الدعوات والصلاحيات".
2. **Tab bar** (`role="tablist"`, pills in a bordered container): **Members / الأعضاء** (Users icon), **Groups / المجموعات** (Layers icon), **Invites / الدعوات** (Mail icon). Active tab cyan; clicking writes `?tab=<id>` with `replace`; unknown values fall back to `members`. Only the active tab is mounted, so each tab switch refetches fresh data.
3. **Tab panel** — one of `MembersTab`, `GroupsTab`, `InvitesTab` (see D).
4. **Overlays per tab** — Member drawer + native confirms; Group form modal + group details modal; Invite create/resend/revoke modals; inline bottom toast.

#### D. Sections

##### D.1 Access and URL Behavior

- Redirect unauthenticated users is handled by ProtectedRoute; if authenticated without `team:view`, the page renders a centered shield icon + "You do not have permission to view this page / ليس لديك صلاحية لعرض هذه الصفحة".
- `?tab=members|groups|invites` persists the active tab; opening `/team?tab=invites` directly works and reload keeps the tab.
- `team:manage` gates all write actions; read-only viewers with `team:view` still see lists, group details, effective permissions, and invite list (without action column).

##### D.2 Members Tab (`MembersTab.tsx`)

- **Toolbar:** search input ("Search by name or email…", debounced 350 ms, clear X inside field), Role filter (All roles + Owner/Admin/Analyst/Viewer), Status filter (All statuses / Active / Inactive), Group filter (shown only when workspace groups loaded and non-empty; All groups + group names), count "N members" with Users icon, Refresh icon button (spins while loading).
- **Query:** `GET /team/members` with `{page, limit: 20, q?, role?, groupId?, isActive?}`; filters reset page 1. Response items validated (`id` + `groups` array required); malformed payload raises an error shown as load failure/default message.
- **List:** desktop table columns **User** (full name or "—", "(You)" tag for current user, monospace email), **Role** (colored badge: Owner amber, Admin cyan, Analyst indigo, Viewer slate), **Status** (Active emerald / Inactive slate pill), **Last login** (`formatDateTime`), **Groups** (first 2 group chips + "+N"), **Actions** (activate/deactivate icon button). Mobile (<md) renders cards with the same fields and an icon button. Clicking a row or card opens the member drawer after `GET /team/members/:id` succeeds.
- **Row toggle:** visible only when `canManage && member.role !== 'OWNER' && !isSelf`; native `window.confirm` ("Deactivate {name}? They will lose access immediately." / "Activate {name}?"); calls `POST /team/members/:id/deactivate` or `/activate`; success notice then reloads the list. While opening a member or toggling, the action area shows a spinner and is disabled.
- **Pagination:** range "from–to of total"; `Pager` shown when `totalPages > 1`; footer hidden when total = 0.
- **States:** 5 skeleton rows on first load; `ErrorState` with retry on load error; EmptyState "No members found" (or "No results" + **Clear filters** button when any filter/search is set); existing rows dim while reloading.
- **Member drawer (`MemberDrawer`):** right-side overlay (`max-w-md`), closes via X, backdrop, or Escape; locks body scroll. Header shows full name/email. Body shows role/status badges and optional inline error; sections:
  - **Change Role** (only `canEdit = canManage && !isOwner && !isSelf`): select ADMIN/ANALYST/VIEWER + Save; native confirm "Change role to {role}?"; `PATCH /team/members/:id {role}`; disabled while busy or unchanged; success notice "Role updated".
  - **Groups:** editable → checkbox list of up to 100 groups from `GET /team/groups?limit=100` (or "No groups available"), **Save groups** disabled until selection differs, `PUT /team/members/:id/groups {groupIds}` (full replacement); non-editable (or owner/self) → read-only group chips or "No groups".
  - **Effective permissions (N):** monospace permission chips from `member.permissions`; shows first 20 with "Show all" / "Show less" controls and "+N more" when >20.
  - **Individual overrides:** each override row shows permission id and Grant (emerald) / Deny (rose) label; remove trash button (canEdit) with native confirm "Remove the override for {permission}?" → `DELETE /team/members/:id/overrides` body `{permission}`. Add row (canEdit): permission select populated from permissions catalog excluding already-overridden permissions, formatted "{id} — {ar|en label}" per UI language; Grant/Deny select; **Add** button disabled until permission chosen → `PATCH /team/members/:id/overrides {permission, isDeny}`; clears inputs on success. Empty text "No individual overrides".
  - **Footer metadata:** "Last login: …" and "Joined: …" (`formatDateTime`).
  - **Activate/Deactivate** full-width button at drawer footer only when canEdit (danger when active, success when inactive); native confirm; API returns `{ok:true}` so drawer re-fetches member via `GET /team/members/:id`; parent list also refreshes. Success notices: "Member deactivated"/"Member activated".
  - Drawer action runner shows success/error notices (bottom toast) and inline error on failure, using `getTeamErrorMessage(err, localeFallback)`.
- **Background loads:** groups fetched once per tab mount for the filter and drawer (`limit: 100`); failure shows error notice "Failed to load groups" but list still works. Permissions catalog loaded once only when `canManage`; failure notice "Failed to load permissions catalog".

##### D.3 Groups Tab (`GroupsTab.tsx`)

- **Toolbar:** search input "Search groups…" (debounced 350 ms), count "N groups", Refresh button, **Create Group** primary button (canManage only).
- **List:** `GET /team/groups` with `{page, limit: 20, q?}`. If the current page returns empty items while total > 0 and page > 1, it jumps to the last page. Grid 1/2/3 columns of `GroupCard`:
  - Group name button (opens details modal) + amber **SYSTEM** badge when `isSystem`; description clamped to 2 lines.
  - Icon buttons: details/manage members (Users icon; title "Manage members" if canManage else "View details"), Edit (canManage), Delete (canManage and non-system only; spinner while deleting).
  - First 5 permission chips (monospace indigo) + "+N"; footer "N members" and "N permissions".
- **States:** 6 skeleton cards on first load; ErrorState with retry; EmptyState "No groups found" or "No matching groups" when search active; grid dims while loading; pagination centered when totalPages > 1.
- **Permissions catalog:** loaded once on mount from `GET /team/permissions-catalog` (`{permissions:[{id,en,ar}], systemGroupTemplates}`); failure shows error notice and passes `catalogFailed` to the form for retry.
- **Create/Edit Group Modal (`GroupForm`):**
  - Title "Create new group" / "Edit group"; icon Layers. If editing a system group, shows amber lock note "System group — name cannot be changed" and hides the name field.
  - Fields: **Name** (maxLength 80; required; min 2 chars), **Description** (textarea maxLength 500, optional, sent as `null` when blank), **Permissions (N selected)** with `PermissionSelector`: "Select all"/"Clear all" toggle, scrollable checkbox list showing monospace permission id and localized en/ar label; loading spinner while catalog loads, ErrorState + retry if catalog failed.
  - Client validation: name required (non-system) and ≥2 chars; at least one selected permission that exists in the catalog (unknown ids filtered out before submit). Error shown inline.
  - Submit: create `POST /team/groups {name, description|null, permissions}`; edit `PATCH /team/groups/:id {name? (omitted for system), description|null, permissions}`. Saving disables fields, blocks modal close, Cancel disabled. Success notice "Group created"/"Group updated" then list refresh.
- **Group Details Modal (`GroupDetailsModal`):**
  - Title = group name, Users icon; fetches `GET /team/groups/:id` for description, permissions, members; Close button.
  - Shows SYSTEM badge, description, "Permissions (N)" list with permission id + catalog label (or "No permissions").
  - **Add members** (canManage only): search input "Search users to add…" (debounced 350 ms; requires ≥2 characters; calls `GET /team/members?q=…&limit=8&isActive=true`, search failures silently yield no results). Results exclude current members; each has Add button → `POST /team/groups/:id/members {userIds:[memberId]}`; success notice "Member added", reloads group detail and parent list, clears search. Shows "Loading…" or "No results".
  - **Current members (N):** skeleton on first load; ErrorState + retry; empty text "This group has no members"; rows show name, role badge, Inactive badge if applicable, email, and Remove icon (canManage) with native confirm "Remove {name} from this group?" → `DELETE /team/groups/:id/members {userIds:[memberId]}`; success notice "Member removed" + reloads.
- **Delete group:** native confirm `Delete group "{name}"? Members will lose its permissions.` → `DELETE /team/groups/:id`; success notice "Group deleted" + refresh list. System groups have no delete button (UI guard only; backend enforcement not inspected).

##### D.4 Invites Tab (`InvitesTab.tsx`)

- **Toolbar:** status tab pills **All / Pending / Accepted / Expired / Revoked** (`''`, `PENDING`, `ACCEPTED`, `EXPIRED`, `REVOKED`; reset page 1), count "N invites" with Clock icon, Refresh button (disabled + spinner while loading), **Invite Member** primary button (canManage only).
- **List:** `GET /team/invites {status?, page, limit: 20}`; sorted/ordered by backend (new invites assumed first per comment). If current page becomes empty beyond last page it sets page to last valid page. 5 skeleton rows while loading; ErrorState with retry for non-silent failures; silent refresh failures show error notice "Failed to refresh the invites list"; EmptyState in table body: "No invites" or "No invites match this filter".
- **Table columns:** Email (monospace ltr), Role (+ "{n} initial groups" subtext when present), Status badge (Pending amber, Accepted emerald, Expired slate, Revoked rose), Invited by (sender full name or email, hover title email, or "—"), Sent (`formatDateTime(createdAt)`), Expires (`usedAt` as "Accepted {date}" when status ACCEPTED and usedAt exists, otherwise `formatDateTime(expiresAt)`), Actions (only when canManage).
- **Row actions:** **Resend** icon only for PENDING or EXPIRED; **Revoke** icon only for PENDING.
- **Delivery banner** (after create or resend, dismissible X): green when `email.ok && !email.skipped` ("Invitation emailed to {email}"); amber when skipped ("Invite saved for {email}, but email delivery is disabled" + manual-share hint) or failed ("Invite saved for {email}, but the email could not be sent" + hint + optional "Reason: {error}"). If backend returned `acceptUrl`, shows the URL link (opens new tab, `target=_blank rel=noreferrer noopener`), **Copy** button (Copy/Copied/Copy failed feedback, resets after 2.5 s), and warning "Anyone with this link can join the organization — share it only with the invitee."
- **Create Invite Modal:** title "Invite a new member", Mail icon, width max-w-md. Fields:
  - **Email Address** (type email, ltr, autoFocus, placeholder colleague@company.com; Enter in field submits); validation: required, ≤255 chars, simple email regex.
  - **Role:** select ADMIN / ANALYST / VIEWER (default VIEWER; OWNER not offered).
  - **Initial groups** (optional): loads `GET /team/groups?limit=100`; 3 skeleton lines while loading; error state "Failed to load groups" + retry; empty text "No groups available"; scrollable checkboxes; up to 20 selected (`MAX_INITIAL_GROUPS`), unchecked boxes disabled at limit with amber hint "You can select up to 20 groups".
  - **Expires in (hours):** `TtlField`: select "Server default" (field omitted), presets 24h, 72h (3 days), 168h (7 days), 336h (14 days), 720h (30 days), "Custom…" revealing number input 1–720; validation integer 1–720; localized error "Validity must be between 1 and 720 hours".
  - Inline error alert on validation/API error. Footer Cancel (disabled saving) + **Send Invitation** (loading while saving); modal cannot close while saving.
  - Submit: `POST /team/invites {email, role, expiresInHours?, initialGroupIds?}` (optional fields omitted when empty/default). On success closes modal, sets delivery banner, shows success notice "Invite created" only when delivery tone is sent; if page ≠ 1 or current filter is neither All nor Pending, resets filter to All and page 1, otherwise silent refresh.
- **Resend Confirmation Modal:** title "Resend invitation", body "A new invitation link will be generated for {email}. The previous link will stop working."; amber note when invite status EXPIRED ("This invite has expired — resending makes it active again."); includes the same TTL field for the new expiry; footer Cancel + **Resend** (primary, loading). Calls `POST /team/invites/:id/resend` with `{expiresInHours}` only if chosen (empty object otherwise); success sets delivery banner, shows success notice "Invite re-sent to {email}" only if tone sent, closes modal, silent refresh. Invalid TTL shows inline error without calling API; API error shows inline error and triggers silent refresh (status may have changed), modal stays open.
- **Revoke Confirmation Modal:** title "Revoke invitation", body "Revoke the invite for {email}?", hint "The invitation link will stop working immediately."; footer Cancel + **Revoke** (danger, loading). Calls `POST /team/invites/:id/revoke`; success clears delivery banner if it belonged to the same invite, shows notice "Invite revoked", closes, silent refresh; error shows inline error + silent refresh.
- **Confirm modals** cannot close while action is in flight.

##### D.5 Real-time/Refresh Behavior

- No sockets/polling. Data refreshes on tab mount, filter/search/page changes, Refresh buttons, and after successful mutations (usually silent for invites; list reload for members/groups). Date formatting uses i18n language locale.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                                     | Location                       | Purpose                        | Behavior / conditions                                                      |
| --- | ------------------------------------------------------------------- | ------------------------------ | ------------------------------ | -------------------------------------------------------------------------- |
| 1   | Tabs **Members / Groups / Invites** (الأعضاء / المجموعات / الدعوات) | Tab bar                        | Switch tab                     | Updates `?tab=` with replace; mounts only selected tab.                    |
| 2   | **Refresh / تحديث** icon                                            | All tabs toolbar               | Reload current tab             | Spins while loading; invites disables while loading.                       |
| 3   | Search / clear X                                                    | Members, Groups, member-search | Filter by query                | 350 ms debounce; page reset for Members/Groups; clear X empties input.     |
| 4   | Member row/card click                                               | Members list                   | Open member drawer             | Fetches `GET /team/members/:id` first; error toast on failure.             |
| 5   | Activate/Deactivate icon                                            | Members row/card & drawer      | Toggle active status           | canManage, not OWNER, not self; native confirm; POST activate/deactivate.  |
| 6   | **Save** (role)                                                     | Member drawer                  | Change role                    | Editable roles only; native confirm; PATCH role; disabled unchanged/busy.  |
| 7   | **Save groups**                                                     | Member drawer                  | Replace member groups          | Enabled only when selection changed; PUT groups.                           |
| 8   | **Add** override + trash icon                                       | Member drawer                  | Add/remove per-member override | PATCH/DELETE overrides; remove requires native confirm.                    |
| 9   | **Show all / Show less / +N more**                                  | Member drawer permissions      | Expand permission chips        | Client-only toggle when >20 permissions.                                   |
| 10  | **Clear filters / مسح الفلاتر**                                     | Members empty state            | Reset member filters           | Clears q/role/status/group.                                                |
| 11  | **Create Group / إنشاء مجموعة**                                     | Groups toolbar                 | Open create modal              | canManage only.                                                            |
| 12  | Group name / Users icon                                             | Group card                     | Open group details modal       | GET group detail; add/remove members if canManage.                         |
| 13  | Edit pencil / Delete trash                                          | Group card                     | Edit/delete group              | canManage; delete hidden for system groups and requires native confirm.    |
| 14  | **Create / Save changes**                                           | Group form modal               | Create/update group            | Validates name/permissions; POST/PATCH group.                              |
| 15  | **Add** in search results / Remove icon                             | Group details modal            | Add/remove group members       | canManage; POST/DELETE group members; remove confirms natively.            |
| 16  | **Invite Member / دعوة عضو جديد**                                   | Invites toolbar                | Open create invite modal       | canManage only.                                                            |
| 17  | **Send Invitation**                                                 | Create invite modal            | Create invite                  | Validates email/TTL; POST /team/invites; closes and shows delivery banner. |
| 18  | Resend icon / Revoke icon                                           | Invites row                    | Open resend/revoke confirm     | Resend only PENDING/EXPIRED; Revoke only PENDING; canManage only.          |
| 19  | **Resend** / **Revoke**                                             | Confirm modals                 | Execute action                 | Primary/danger with loading; POST resend/revoke; silent refresh.           |
| 20  | **Copy / نسخ**                                                      | Delivery banner                | Copy accept URL                | Clipboard; shows Copied/Copy failed for 2.5 s.                             |
| 21  | Banner X / modal Cancel / Close                                     | Banner, modals, drawer         | Dismiss/close                  | Blocked while saving/acting (modals); drawer Escape/backdrop.              |
| 22  | Pagination prev/next                                                | Members/Groups/Invites         | Change page                    | Disabled at bounds/loading; RTL rotated icons.                             |

#### F. Forms and Modals

- **Member Drawer** (D.2) — inline forms for role/groups/overrides and activate toggle; native `window.confirm` for role/toggle/remove override.
- **GroupForm Modal** (D.3) — create/edit group; name, description, permission checkboxes; system group hides name.
- **GroupDetailsModal** (D.3) — read-only permissions + member search/add + member removal.
- **CreateInviteModal** (D.4) — email, role, initial groups, TTL.
- **ConfirmInviteModal** (D.4) — resend (with TTL field) / revoke.
- **Notice** — bottom toast auto-dismissing after 4 s, not the shared `Toast` provider.

#### G. Filters, Tabs, Dropdowns, and Controls

| Control                      | Type                   | Options / values                                 | Query / effect                             |
| ---------------------------- | ---------------------- | ------------------------------------------------ | ------------------------------------------ |
| Page tabs                    | tabs                   | `members`, `groups`, `invites`                   | URL `?tab=` (replace); default members     |
| Members search               | text                   | free text (debounced 350 ms)                     | `q`; resets page                           |
| Members role filter          | select                 | All roles + OWNER/ADMIN/ANALYST/VIEWER           | `role`; resets page                        |
| Members status filter        | select                 | all, active, inactive                            | `isActive` boolean; resets page            |
| Members group filter         | select                 | hidden until groups exist; all + groups          | `groupId`; resets page                     |
| Members pagination           | Pager                  | limit fixed 20                                   | `page`                                     |
| Groups search                | text                   | free text (debounced 350 ms)                     | `q`; resets page                           |
| Groups pagination            | Pager                  | limit fixed 20                                   | `page`                                     |
| Group permission selector    | checkbox list          | catalog permissions                              | request `permissions`                      |
| Group member search          | text                   | min 2 chars (debounced 350 ms)                   | `listMembers({q, limit:8, isActive:true})` |
| Invite status tabs           | tabs                   | All/PENDING/ACCEPTED/EXPIRED/REVOKED             | `status`; resets page                      |
| Invite pagination            | Pager                  | limit fixed 20                                   | `page`                                     |
| Create invite role           | select                 | ADMIN/ANALYST/VIEWER                             | request `role`                             |
| Create invite initial groups | checkboxes             | up to 20                                         | request `initialGroupIds`                  |
| Create/resend TTL            | select + custom number | server default, 24/72/168/336/720h, custom 1–720 | request `expiresInHours`                   |

#### H. Navigation and Destinations

- Tab switching stays on `/team` with `?tab=...`.
- The invite delivery banner's invitation link (`acceptUrl`) opens in a new browser tab (invitation acceptance is handled outside this page).
- Otherwise the page does not route to other dashboard pages.

#### I. Data Displayed

API calls (`teamService.ts`, all verify `{success:true, data}` envelope and throw `TeamContractError` on unexpected shapes; missing/null arrays normalize to `[]`):

- **Members:** `GET /team/members` (paginated `{items, page, limit, total}`); `GET /team/members/:id`; `PATCH /team/members/:id {role}` → full member; `PUT /team/members/:id/groups {groupIds}` → full member; `PATCH /team/members/:id/overrides {permission, isDeny}` → full member; `DELETE /team/members/:id/overrides` body `{permission}` → full member; `POST /team/members/:id/activate` and `/deactivate` → `{ok:true}`.
- **Groups:** `GET /team/groups` paginated; `GET /team/groups/:id` → group + `members[]` (id, email, fullName, role, isActive; membersCount derived from members.length); `POST /team/groups` (membersCount assumed 0); `PATCH /team/groups/:id` (then re-read via getGroup to obtain real membersCount); `DELETE /team/groups/:id` → `{ok:true}`; `POST /team/groups/:id/members {userIds}` → `{ok:true, added}`; `DELETE /team/groups/:id/members {userIds}` → `{ok:true}`.
- **Invites:** `GET /team/invites` paginated; `POST /team/invites` → `{invite, email}`; `POST /team/invites/:id/resend {expiresInHours?}` → `{invite, email}`; `POST /team/invites/:id/revoke` → `{ok:true}`.
- **Permissions catalog:** `GET /team/permissions-catalog` → `{permissions:[{id,en,ar}], systemGroupTemplates}`; `systemGroupTemplates` is fetched/typed but not rendered anywhere in the UI.
- Member fields shown: fullName, email, role, isActive, lastLoginAt, createdAt, groups (id/name), overrides (permission/isDeny), permissions. Not shown: invitedById, override id/createdAt.
- Group fields shown: name, description, permissions, isSystem, membersCount, createdAt/updatedAt not displayed. Invite fields shown: email, role, status, invitedBy (name/email), createdAt, usedAt, expiresAt, initialGroupIds count.

#### J. Settings

- No persisted page settings. Tab is persisted in URL (`?tab=`); all searches, filters, pages, modals, drawer selection, notices, and delivery banner are component state and reset on tab switch/reload (banner resets when tab unmounts).

#### K. Conditional and Hidden Functionality

- Page-level no-permission shield when authenticated without `team:view`.
- `team:manage` gates: member role/group/override/activate controls, create/edit/delete group buttons and member add/remove, Invite Member + resend/revoke actions (and the Actions column).
- Member row toggle hidden for OWNER and for the current user; drawer editing hidden for OWNER and self; non-managers see read-only role badge/groups/permissions/overrides.
- Group delete button hidden for system groups; system group edit hides name input and shows lock note.
- Member group filter hidden until groups are loaded and non-empty.
- Members tab profile drawer only opens after full member fetch.
- Effective permission "Show all" controls only when >20 permissions.
- Group member search results only render when ≥2 chars; add-member search UI only for canManage.
- Invite resend/revoke icons depend on status (resend PENDING/EXPIRED, revoke PENDING); Invite actions column hidden for non-managers.
- Create invite initial groups max-20 cap disables remaining checkboxes and shows hint; groups loading/error/empty states.
- Delivery banner shows copy/link area only when `acceptUrl` present; skipped/failed hints only for those tones.

#### L. States

| State                       | Where               | Behavior                                                                                                                                                                    |
| --------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No `team:view`              | Page                | Shield icon + no-permission message.                                                                                                                                        |
| Tab loading                 | Each tab            | Members: 5 skeleton rows; Groups: 6 skeleton cards; Invites: 5 skeleton table rows.                                                                                         |
| Existing data refreshing    | Lists               | Members/Groups dim (opacity); spinner on Refresh; Invites skeleton replaces rows on non-silent fetch; silent refresh keeps table.                                           |
| Load error                  | Each tab            | ErrorState with Retry; Members tab non-silent refresh; Invites silent error shows notice.                                                                                   |
| Empty lists                 | Each tab            | Members: "No members found" or "No results" + Clear filters; Groups: "No groups found"/"No matching groups"; Invites: in-table "No invites"/"No invites match this filter". |
| Member opening              | Members row         | Spinner in row action area while `GET /member/:id`; error notice on failure.                                                                                                |
| Drawer save busy            | Member drawer       | All relevant controls disabled; save button loading; inline + toast errors.                                                                                                 |
| Group form saving           | Group modal         | Inputs/buttons disabled; close blocked; errors inline.                                                                                                                      |
| Group deleting              | Group card          | Trash icon spinner; other actions remain.                                                                                                                                   |
| Group details loading/error | Details modal       | Skeleton bar; ErrorState retry; members list dims when reloading.                                                                                                           |
| Invite creating             | Create modal        | Saving spinner; inputs/close blocked; inline error.                                                                                                                         |
| Invite confirm busy         | Resend/revoke modal | Buttons disabled/loading; close blocked; inline error on failure.                                                                                                           |
| Invite delivery             | Invites tab         | Green sent banner or amber skipped/failed banner; optional link + copy; dismissible.                                                                                        |
| Toast/notice                | All tabs            | Fixed bottom-end notice for 4 s with success/error styling.                                                                                                                 |

#### M. Common Questions (FAQ)

**Q: Who can access Team Management?**
A: Users with `team:view`. Without it the page shows "You do not have permission to view this page". Changing anything requires `team:manage`; without it the page is read-only (no create/edit/delete, no activate/deactivate, no role/group/override edits, no invite actions).

**Q: Why does switching tabs reload data?**
A: Only one tab is mounted at a time. Switching unmounts the old tab and mounts the new one, which always fetches fresh data because member groups, group member counts, and invite data affect each other.

**Q: How do I open a member's details?**
A: Click a member row (desktop) or card (mobile). The drawer opens after the full member record loads. You can close it with X, backdrop click, or Escape.

**Q: Why can't I edit an Owner or my own account here?**
A: The UI hides role/group/override/activate editing for `OWNER` members and for the currently signed-in user (`isSelf`). Row-level activate/deactivate is also hidden for Owners and yourself.

**Q: What are individual overrides?**
A: Per-member permission grants or denies. In the member drawer, choose a permission from the catalog (already-overridden permissions are excluded), choose Grant or Deny, click **Add**; remove any override with the trash icon and confirm. The backend enforces the effect.

**Q: How do I create a permission group?**
A: In Groups, click **Create Group** (needs `team:manage`), enter a name (2–80 chars), optional description (≤500), and select at least one permission, then **Create**. System groups cannot be renamed or deleted; editing them still lets you change description and permissions.

**Q: How do I add members to a group?**
A: Click the group name or Users icon, type at least 2 characters in "Search users to add…" (searches active members, max 8 results), and click **Add** on the person. Remove a member with the UserMinus icon and confirm.

**Q: What happens when I invite someone?**
A: In Invites, click **Invite Member**, enter the email, choose ADMIN/ANALYST/VIEWER (default Viewer), optionally pick up to 20 initial groups and an expiry (server default, 24/72/168/336/720 hours, or custom 1–720), then **Send Invitation**. The invite is saved; a delivery banner shows whether email was sent, skipped (email delivery disabled), or failed, and includes a copyable accept link when the backend returns one. Failed/skipped delivery still creates the invite.

**Q: How do I resend or revoke an invitation?**
A: Resend is available for Pending and Expired invites and generates a new link (invalidating the previous one); you can set a new TTL in the resend modal. Revoke is available only for Pending invites and invalidates the link immediately. Both require `team:manage` and are confirmed in a modal.

**Q: Why don't I see an invite that was just created?**
A: The list is filtered/paginated. After creating, if you are not on page 1 or the filter is neither All nor Pending, the page resets to All/page 1; otherwise it silently refreshes.

**Q: Are dates shown in my language?**
A: Team dates use the UI language's locale (ar-EG, de-DE, zh-CN, en-US) and show "—" for missing/invalid dates.

**Q: Is there a delete-member action?**
A: No delete-member UI exists on this page (the service also does not expose a delete member function). You can deactivate a member instead. The service includes unused exports `setMemberOverrides` (PUT all overrides), `refreshMemberToken`, and `ensureSystemGroups` that are not called by the UI.

#### N. Common Errors and Troubleshooting

| Error / situation                   | Cause                                          | What the user sees                                                                                                                                         | Recovery                         |
| ----------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| No permission                       | Authenticated without `team:view`              | Shield + no-permission message                                                                                                                             | Ask an Owner/Admin.              |
| Members load fails                  | `GET /team/members` fails or violates contract | ErrorState with retry; fallback "Failed to load members"                                                                                                   | Retry/Refresh.                   |
| Groups load fails (members tab)     | `listGroups` fails                             | Error notice "Failed to load groups"; group filter hidden                                                                                                  | Reload tab.                      |
| Permissions catalog fails (members) | `getPermissionsCatalog` fails for manager      | Error notice "Failed to load permissions catalog"; override add has no options                                                                             | Reload tab.                      |
| Member detail fails                 | `GET /member/:id` rejects/bad shape            | Error notice "Failed to load member details"; drawer does not open                                                                                         | Retry click.                     |
| Member mutation fails               | Role/groups/override/activate API rejects      | Inline error + error notice (fallback e.g. "Failed to change role"/"Failed to update groups"/"Failed to update override"/"Failed to update member status") | Retry.                           |
| Group list fails                    | `GET /team/groups` fails/bad contract          | ErrorState with retry (fallback "Failed to load groups")                                                                                                   | Retry.                           |
| Create/edit group validation        | Blank/too short name or no permission selected | Inline "Name is required", "Group name must be at least 2 characters", or "Select at least one permission"                                                 | Fix form.                        |
| Group save fails                    | API rejects                                    | Inline error (fallback "Failed to save group")                                                                                                             | Retry.                           |
| Group delete fails                  | API rejects                                    | Error notice (fallback "Failed to delete group")                                                                                                           | Retry.                           |
| Group details members fail          | `GET /team/groups/:id` fails                   | ErrorState with retry inside members section (fallback "Failed to load group members")                                                                     | Retry.                           |
| Add/remove group member fails       | API rejects                                    | Error notice (fallback "Failed to add member"/"Failed to remove member")                                                                                   | Retry.                           |
| Invites load fails                  | `GET /team/invites` fails                      | ErrorState with retry; fallback "Failed to load invites"                                                                                                   | Retry.                           |
| Invite list silent refresh fails    | Post-action refresh fails                      | Error notice "Failed to refresh the invites list"                                                                                                          | Refresh manually.                |
| Create invite validation            | Blank/too long/invalid email or invalid TTL    | Inline "Email is required"/"Email must be 255 characters or fewer"/"Enter a valid email address"/"Validity must be between 1 and 720 hours"                | Fix fields.                      |
| Create invite fails                 | API rejects                                    | Inline error (fallback "Failed to send invite")                                                                                                            | Retry.                           |
| Invite groups load fails in modal   | `listGroups` rejects                           | ErrorState "Failed to load groups" + Retry; invite can still be sent without groups                                                                        | Retry or continue.               |
| Resend/revoke fails                 | API rejects (e.g., status changed)             | Inline error in confirm modal (fallback "Failed to resend invite"/"Failed to revoke invite") + silent list refresh                                         | Close and review updated status. |
| Contract mismatch                   | Unexpected backend payload                     | `TeamContractError` logged to console; user sees fallback message                                                                                          | Check backend/frontend versions. |

#### O. Related Pages

- **Profile (`/profile`, Page 13)** — individual account details for the signed-in user referenced by "(You)" and self-edit restrictions.
- **Organization (`/organization`, Page 12)** — organization-level settings and plan context for team size/roles.
- **Notifications (`/notifications`, Page 11)** — may surface invite/team notifications (not verified from this page).
- **Invitation acceptance** — accept links from Invites open a separate invitation-acceptance flow outside this page (not part of the Team Management page; not inspected here).
- **Role-gated pages generally** — permissions shown in the member drawer/catalog correspond to the permissions enforced across the dashboard (e.g., `simulation:run`, `simulation:stop`, `servers:enable-agent`, `team:view`, `team:manage`).

#### P. Implementation Notes and Confidence

- **Verified:** Full `TeamPage.tsx`, all `pages/team/*` files (`MembersTab.tsx`, `GroupsTab.tsx`, `InvitesTab.tsx`, `Notice.tsx`, `Pager.tsx`, `shared.ts`), `teamService.ts`, and `en/ar team.json`; routes/tab URL behavior, permission gating, all API endpoints/parameters, member/group/invite flows, role exclusions, validation bounds, error fallbacks, and UI labels listed above.
- **Verified nuances / discrepancies:**
  - **Group actions use native `window.confirm`**, as do member role/toggle/override-removal and group member removal; invite resend/revoke use custom Modals. Team tabs use a custom `useNotice` bottom toast instead of the app-wide Toast provider.
  - **Member row `busy`** is true while opening details (`openingId`) as well as toggling; this shows the spinner in the activate/deactivate area while fetching the member even though no toggle is running.
  - **`groups.membersTitle` locale key is unused**; the details modal title is the group name. `groups.confirmDelete`, `groups.empty`, `invites.noInvites`, `invites.sentSuccess`, `invites.sentTo`, `invites.acceptLink`, `invites.expiresIn`, `groups.permissions`, and `groups.systemGroup` are defined but not rendered by these tabs (several legacy keys).
  - **Invite resend success toast condition:** success notice "Invite re-sent to {email}" only appears when delivery tone is `sent`; if skipped/failed, the delivery banner explains the state instead. Same pattern for create ("Invite created" only on sent; the modal's locale key `invites.sentSuccess` is unused).
  - **`InvitesTab` `runConfirm` invalid TTL path** returns early from the try block; `finally` resets `acting`, and the confirm error is shown inline.
  - **GroupsTab loads the permissions catalog even for view-only users** (needed for permission labels in details), whereas MembersTab only loads it when `team:manage`.
  - **Group member search** silently ignores fetch errors and shows "No results" instead.
  - **Unused service functions:** `setMemberOverrides` (PUT all overrides), `refreshMemberToken`, and `ensureSystemGroups`; `systemGroupTemplates` from the catalog and `override.id/createdAt`, `member.invitedById`, group timestamps are not displayed.
  - **`getTeamErrorMessage`** chooses `error.messageAr` when `document.documentElement.lang` starts with `ar`, else `error.message`, falling back to the localized caller fallback; `TeamContractError` is logged and the fallback is shown.
  - **Role labels** are localized via `team:roles.<lowercase>` (Owner/Admin/Analyst/Viewer) and fall back to raw role strings.
  - **No screenshots** were provided for Team, so visual claims are source-derived.
- **Partially Verified:** Backend enforcement of `team:view`/`team:manage`, OWNER/self protections, system-group immutability, invite email delivery, invitation acceptance flow, and actual uniqueness/validation rules beyond frontend checks. No backend files were inspected.

---

### Page 11 — Notifications / الإشعارات

#### A. Purpose

The Notifications page is the full security-alert and activity feed. It reads paginated history from the backend (via the shared Zustand notification store), filters by search text, notification type, minimum severity, and unread-only, groups notifications by day in a vertical timeline, highlights unread/new items, lets users mark one or all as read (optimistically, reverting on failure), shows live Socket.IO connection status, toggles notification sound, and receives new `notification:new` events live at the top of page 1 when filters allow. Notifications and read state are organization-wide (`isRead` is stored per notification, not per user), so marking read affects all members of the company.

#### B. Page Location

- **Root component:** `frontend/src/pages/NotificationsPage.tsx` (route `/notifications`; sidebar/Command Palette entry "Notifications / الإشعارات"; also `HOME_PATH = '/notifications'` in `frontend/src/router/paths.ts`).
- **Dedicated folder `frontend/src/pages/notifications/`:**
  - `NotificationItem.tsx` — single timeline card (type icon node, title/message via `DynamicText`, time, badges, metadata chips, New badge, Mark as read button).
- **Directly imported frontend modules:** `frontend/src/services/notificationsService.ts`, `frontend/src/store/notificationStore.ts`, `frontend/src/utils/notificationMeta.ts` (`NotificationType`, `NOTIFICATION_TYPES`, `TYPE_META`, `SEVERITY_LABELS`, `visualFor`, `metaFor`), `frontend/src/utils/format.ts` (`cn`, `formatDate`, `formatDateTime`, `formatNumber`, `truncate`), `frontend/src/hooks/useDebounce.ts` (default 400 ms), `frontend/src/components/DynamicText.tsx`, `frontend/src/components/ui/Toast.tsx` (`useToast`), shared kit components (`PageHeader`, `PageShell`, `Card`, `Button`, `Badge`, `TextInput`, `Toggle`, `Skeleton`, `EmptyState`, `ErrorState`, `PaginationBar`), `frontend/src/locales/en/notifications.json`, `frontend/src/locales/ar/notifications.json`.
- **Related live wiring (inspected because it feeds this page's store):** `frontend/src/hooks/useNotificationsLive.ts`, `frontend/src/utils/notificationSound.ts`, `frontend/src/services/socket.ts` (`SocketEvents.NOTIFICATION_NEW = 'notification:new'`). The hook is mounted once app-wide (per its header comment) while authenticated.
- **Screenshot:** none of the supplied screenshots maps directly to the Notifications page; documented from source only.

#### C. Layout and Visual Structure

1. **Page header** — Bell icon, title "Notifications / الإشعارات", subtitle "Real-time security alerts and activity feed. / تنبيهات أمنية حية وتحديثات الأنشطة في الوقت الفعلي.", actions **Refresh** (RefreshCw icon; loading spinner when loading with existing items) and **Mark all as read** (primary, CheckCheck icon; disabled when `unreadCount === 0`).
2. **Two-column layout** on large screens (`lg:grid-cols-[18rem_minmax(0,1fr)]`), single column on smaller:
   - **Left sticky aside** (`lg:sticky lg:top-8`): (a) live connection/unread card and (b) filters card.
   - **Right timeline** (`min-w-0 space-y-6`): skeletons/error/empty or day-grouped timeline plus pagination card.
3. **Timeline groups:** uppercase day heading (Today / Yesterday / formatted date), horizontal divider, group item count; vertical rail line; each item has a circular type-icon node on the rail with a small colored accent dot when highlighted, and a rounded glass card.
4. **Global app-level toasts** (`AlertToast`, not rendered by this page) and the app shell notification bell consume the same store; the bell component was not inspected.

#### D. Sections

##### D.1 Header Actions

- **Refresh:** calls `useNotificationStore.getState().fetchList()` with no argument — the store merges `{}` into its last query, so the current store query (filters/page/limit) is re-fetched. Button shows loading only while `loading && items.length > 0` (first-load skeletons handle empty state). On failure, `error` is set; if items exist the list remains with no toast, if none exist ErrorState appears.
- **Mark all as read:** disabled when `unreadCount === 0`; calls store `markAllRead()`; success toast "All notifications marked as read / تم تحديد جميع الإشعارات كمقروءة"; failure toast hardcoded English "Could not mark notifications as read". Optimistic: all loaded items marked read and unreadCount 0 immediately; reverted on API failure.

##### D.2 Live Connection and Unread Card (Left)

- Top row: connection icon (Radio emerald when `connection === 'connected'`, otherwise WifiOff amber) with localized connection state and hint from `notifications:connection.*`:
  - `connected` — "Live / مباشر" + "Real-time updates are on / التحديثات اللحظية مفعلة"
  - `connecting` — "Connecting… / جارٍ الاتصال…" + "Reaching the server / جارٍ الاتصال بالبوابة"
  - `disconnected` — "Offline / غير متصل" + "Retrying automatically / تتم المحاولة تلقائياً"
  - `unauthorized` — "Signed out / جلسة منتهية" + "Session rejected by the socket / تم رفض الجلسة من قبل السوكيت"
  - `idle` — "Idle / خامل" + "Not connected / غير متصل"
- Sound button (ghost icon-only): Volume2 when enabled, VolumeX when muted; `aria-label`/`title` is "Sound muted / الصوت مكتوم" when enabled (action to mute) and "Sound on / الصوت مفعّل" when muted (action to enable). Clicking toggles `setSoundEnabled(!soundEnabled)`; preference persisted in `localStorage` key `zp-notification-sound` (`'on'` / `'off'`; missing/error defaults to enabled).
- Unread block: small uppercase label uses `page.unreadOnly` ("Unread only / غير المقروء فقط") — locale-key reuse; value shows skeleton pill while `!loaded && loading`, otherwise `formatNumber(unreadCount)` in large bold text.
- Right block: label hardcoded English `"Matching"` when any filter/search is active else `"Total"`, value `formatNumber(pagination.total)`.

##### D.3 Filters Card (Left)

- **Search** TextInput with Search icon, placeholder "Search notifications… / ابحث في الإشعارات…"; every keystroke updates `search` and resets page 1; query uses `debouncedSearch.trim()` with `useDebounce` default 400 ms; clear via deleting text (no inline X).
- **Type** (heading hardcoded English "Type"): "All notification types" pill + one pill per `NOTIFICATION_TYPES` (8) with its icon and localized label from `TYPE_META`. Clicking a selected type toggles it back to all. List wraps on small screens, stacks vertically on lg. Selecting resets page 1. Sent to API as `types: [type]`, serialized by the service as `type=<CSV>`.
  - Types & labels (EN/AR): `DDOS_START` — Attack / surge هجوم / ارتفاع مفاجئ (ShieldAlert); `NEW_BLOCK` — New block حظر جديد (Ban); `CRITICAL_REPUTATION` — Critical reputation سمعة حرجة (Fingerprint); `SERVER_CAPACITY_WARNING` — Capacity warning تحذير سعة السيرفر (Gauge); `SERVER_RECOVERY` — Server recovery تعافي السيرفر (CheckCircle2); `POLICY_CHANGED` — Policy changed تغيير في السياسات (SlidersHorizontal); `REPORT_READY` — Report ready التقرير جاهز (FileText); `SYSTEM` — System إشعار نظام (Info).
- **Severity** (heading hardcoded English "Severity"): 2-column grid of pills mapping to `minSeverity`: Any severity (إي شدة) `''`; "Notice+ / ملاحظة وأعلى" value 2; "Important+ / هام وأعلى" value 3; "Critical+ / حرج وأعلى" value 4. Picking one resets page 1. Severity thresholds 1 and 5 are not offered.
- **Unread only toggle:** row label "Unread only / غير المقروء فقط" with `Toggle`; when on adds `unreadOnly: true` (omitted otherwise) and resets page 1.
- **Clear filters:** ghost full-width button with X icon, shown only when `hasFilters` (`search || type || severity || unreadOnly`); clears all four and resets page 1.

##### D.4 Query Construction and Loading

- Query memo: `{page, limit, ...(unreadOnly && {unreadOnly:true}), ...(type && {types:[type]}), ...(severity && {minSeverity:Number(severity)}), ...(debouncedSearch.trim() && {search:debouncedSearch.trim()})}`. Defaults: `page = 1`, `limit = 20`; reset page on search/type/severity/unreadOnly changes; page/limit from PaginationBar.
- A `useEffect` on `query` calls `useNotificationStore.getState().fetchList(query)` (non-silent; sets `loading`, merges query into store).
- `firstLoad = loading && items.length === 0`; error content shown only if `error && items.length === 0`.

##### D.5 Timeline and Day Grouping

- `groupByDay(items, todayLabel, yesterdayLabel)` preserves order and groups by `new Date(createdAt).toDateString()`:
  - same local day as now → "Today / اليوم"
  - same local day as now − 86,400,000 ms → "Yesterday / أمس"
  - otherwise `formatDate(firstItem.createdAt)` (locale date)
  - Group header shows label (uppercase tracking), a flex divider line, and item count; list key combines label + first item id.
- Each group renders a vertical rail line (`absolute bottom-6 start-5 top-6 w-px`) and a list of `NotificationItem`s with fade-up animation delay `Math.min(index, 10) * 40 ms` where index is position in the full loaded `items` array.
- Loading with existing items dims the timeline (`opacity-60`) and keeps data visible; first load shows 4 skeleton timeline rows (circle + tall card).
- Error with no items → Card containing `ErrorState` with message + Retry; retry calls `fetchList()` with no args (uses store's last query).
- Empty → Card with `EmptyState` Bell icon: filtered title "No notifications match these filters / لا توجد إشعارات مطابقة لهذه الفلاتر" + "Try adjusting the filters. / جرب تعديل خيارات التصفية." + **Clear filters** button; unfiltered title "No notifications yet / لا توجد إشعارات بعد" + "Security alerts and system notices will appear here in real time. / ستظهر التنبيهات الأمنية وإشعارات النظام هنا فور وقوعها في الوقت الفعلي."
- Pagination Card below timeline always rendered when items exist: `PaginationBar` with `page`, `totalPages`, `total`, `limit` (initial 20), `disabled={loading}`, `onPage=setPage`, `onLimit` sets limit and resets page 1.

##### D.6 Notification Item (`NotificationItem.tsx`)

- Visual mapping: `metaFor(n.type)` returns type meta or falls back to `SYSTEM` for unknown backend types; `visualFor(type, severity)`:
  - `SERVER_RECOVERY` or `REPORT_READY` → success (emerald tone/ring/icon/accent) regardless of severity.
  - severity ≥ 4 → danger (rose); severity 3 → warning (amber); otherwise → info (cyan).
- `highlighted = fresh || !n.isRead`; if highlighted, icon node gets the visual ring/icon classes and a small accent dot; the card gets a tinted border/shadow and a cyan **New / جديد** Badge. Non-highlighted cards use neutral borders and hover.
- Content: title + message rendered with `DynamicText` (`dir="auto"`); right side time `HH:mm` localized via `toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})` (empty if invalid date), with `title` tooltip `formatDateTime(createdAt)`.
- Badges row: type label badge (slate), severity badge with dot and visual tone using `SEVERITY_LABELS[severity]` (Info معلوماتي / Notice ملاحظة / Important هام / Critical حرج / Emergency طارئ; fallback `Level N`).
- Metadata chips: first up to 4 entries whose value is string/number/boolean, rendered `key: value` with the value truncated to 28 chars (nested objects/arrays ignored; keys not localized).
- **Mark as read** ghost small button with Check icon shown only when `!n.isRead` (aligned end); calls `handleMarkOne(id)` → store `markRead(id)`; no success toast; failure toast hardcoded English "Could not mark the notification as read". Optimistic mark-read removes the unread highlight and decrements unread count, reverting on failure.

##### D.7 Store, Live Updates, and Read-State Semantics

- `notificationStore` (Zustand) holds `items`, `pagination {total,page,limit,totalPages}`, `unreadCount`, `query`, `loading`, `loaded`, `error`, `connection`, `toasts`, `freshIds`, `pageOpen`, `soundEnabled`.
- `fetchList(partial)`: merges partial into current store query; bumps module-level request id (`listRequest`) to discard stale responses; sets loading; calls `listNotifications(query)`; on success sets items/pagination/unreadCount (`summary.unreadCount`) + `loaded` + clears error; on failure sets `error = parseApiError(err).message`; `finally` clears loading only for latest request.
- `fetchUnreadCount`: calls `GET /notifications/unread-count`, silently ignores failures.
- `sync`: on socket reconnect, fetches unread count and, if the list was already loaded, re-fetches with current store query.
- `receive(notification, bumpUnread)`:
  - Deduplicates by id via module-level `seenIds` Set (max 500; oldest evicted).
  - `viewing = state.pageOpen`. If viewing and notification is unread, the item is forced to `isRead: true` and a fire-and-forget `POST /notifications/:id/read` is sent; unread count is not incremented.
  - `counts = bumpUnread && !item.isRead`; `addToList = pagination.page === 1 && matchesQuery(item, query)` where `matchesQuery` rejects when `q.search` exists, when `types` filter does not include the item type, or when `severity < minSeverity` (it does not check `unreadOnly`).
  - Always appends to `toasts` (global alert toast queue, last 5); if `addToList`, prepends the item (deduped), truncates to `pagination.limit`, increments `pagination.total`, and when viewing appends the id to `freshIds`.
  - If `soundEnabled`, plays a synthesized Web Audio beep (severity ≥ 4: 660 Hz, otherwise 520 Hz; 0.4 s exponential fade). Audio context is unlocked on first user pointer/key interaction; failures/autoplay blocks are silent.
- `markRead(id)` and `markAllRead()`: optimistic updates as described; return false and revert on API failure.
- `setSoundEnabled` writes localStorage; `setPageOpen` toggled by this page on mount/unmount; on unmount the page also calls `clearFresh()`; `reset()` clears seen ids and resets list/pagination/unread/loaded/error/toasts/freshIds/query/connection/pageOpen (does not reset `soundEnabled`).
- **Page lifecycle effect:** on mount sets `pageOpen = true`; on unmount sets `pageOpen = false` and clears fresh ids. **Discrepancy:** the file's header comment says first open records unread ids as `freshIds` then marks all read and clears the bell; the actual code does **not** call `markFresh` or `markAllRead` on mount. Unread items stay unread until explicitly marked; only notifications arriving via socket while the page is open are auto-marked read and highlighted as fresh. `markFresh` exists in the store but is unused by this page.
- **Live hook (`useNotificationsLive`, app-wide):** requires token + authenticated status (otherwise resets store); connects socket; sets connection state; fetches unread count; on `connect` marks connected and syncs only when reconnecting (`hadConnection`); on disconnect sets disconnected and reconnects if server-initiated; on connect_error `UNAUTHORIZED` sets `unauthorized` and disconnects, otherwise `disconnected`; reconnect_attempt → `connecting`; listens `notification:new`, validates payload requires string `id`, `type`, `title`, `message`, string `createdAt` and numeric `severity`, strips `bumpUnread` (default true) and calls `receive`; listens `security-event:new` (dispatches window event `zp:security-event` used by Security Events page); listens browser `offline`/`online` to update status/reconnect; cleans up only its own listeners on unmount/logout.

##### D.8 Category/Type Visual Reference

- Badge tone and icons per type: `DDOS_START` ShieldAlert; `NEW_BLOCK` Ban; `CRITICAL_REPUTATION` Fingerprint; `SERVER_CAPACITY_WARNING` Gauge; `SERVER_RECOVERY` CheckCircle2; `POLICY_CHANGED` SlidersHorizontal; `REPORT_READY` FileText; `SYSTEM` Info (also fallback for unknown types).
- Severity labels: 1 Info/معلوماتي, 2 Notice/ملاحظة, 3 Important/هام, 4 Critical/حرج, 5 Emergency/طارئ. Color from severity: ≥4 rose, 3 amber, 1–2 cyan; server recovery and report ready always emerald.

#### E. Buttons and Actions

| #   | Label (EN / AR)                          | Location                            | Purpose                             | Behavior / conditions                                                                             |
| --- | ---------------------------------------- | ----------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                      | Header                              | Reload list with store's last query | Loading spinner when loading && items exist.                                                      |
| 2   | **Mark all as read / تحديد الكل كمقروء** | Header                              | `POST /notifications/read-all`      | Disabled when unreadCount = 0; optimistic all-read; success toast; failure hardcoded error toast. |
| 3   | Sound icon button (Volume2/VolumeX)      | Live status card                    | Toggle sound                        | Persists `zp-notification-sound`; tooltip/aria "Sound muted"/"Sound on" (action label).           |
| 4   | Search input                             | Filters                             | Full-text search                    | Debounced 400 ms; trims; resets page 1; hasFilters uses raw search.                               |
| 5   | Type pills + All types                   | Filters                             | Filter by notification type         | Single-select toggle; resets page 1; `type` query CSV.                                            |
| 6   | Severity pills                           | Filters                             | Filter min severity                 | Any / Notice+ / Important+ / Critical+ → `minSeverity` 2/3/4; resets page 1.                      |
| 7   | Unread only Toggle                       | Filters                             | Show only unread                    | Adds `unreadOnly=true`; resets page 1.                                                            |
| 8   | **Clear filters / مسح الفلاتر**          | Filters card + filtered empty state | Reset all filters                   | Clears search/type/severity/unreadOnly and page 1.                                                |
| 9   | **Mark as read / تحديد كمقروء**          | Item (unread only)                  | `POST /notifications/:id/read`      | Optimistic; failure reverts and shows error toast.                                                |
| 10  | **New / جديد** Badge                     | Item                                | Visual marker                       | Shown when fresh or unread; not clickable.                                                        |
| 11  | PaginationBar                            | Timeline footer card                | Page / page size                    | Disabled during loading; limit change resets page 1.                                              |
| 12  | **Retry**                                | ErrorState (no items)               | Re-fetch last query                 | Calls `fetchList()` store action.                                                                 |

#### F. Forms and Modals

- No modals or drawers. The page contains inline filter controls (search, chips, toggle) and inline card actions. Toasts come from the shared `useToast` provider; live toasts are rendered globally from `notificationStore.toasts` (AlertToast, not part of this page).

#### G. Filters, Tabs, Dropdowns, and Controls

| Control     | Type          | Options / values               | Query / effect                                          |
| ----------- | ------------- | ------------------------------ | ------------------------------------------------------- |
| Search      | text input    | free text; 400 ms debounce     | `search` (trimmed)                                      |
| Type        | pills         | All + 8 NotificationTypes      | `types: [type]` → `?type=`                              |
| Severity    | pills         | Any, ≥2, ≥3, ≥4                | `minSeverity`                                           |
| Unread only | toggle        | on/off                         | `unreadOnly: true` when on                              |
| Pagination  | PaginationBar | page (any), limit (initial 20) | `page`, `limit`; refresh from header reuses store query |
| Sound       | icon toggle   | on/off                         | local preference only                                   |

#### H. Navigation and Destinations

- No in-page navigation to other dashboard routes; notification cards are not links. The route `/notifications` is also defined as `HOME_PATH` in `frontend/src/router/paths.ts`.
- Invitation accept links and other notification payloads are plain text; the page does not parse URLs or navigate on click.
- Related content is contextual only via notification types (see O).

#### I. Data Displayed

API calls (`notificationsService.ts`):

- `GET /notifications` with `cleanParams({page, limit, unreadOnly?, type, minSeverity?, search?})` (types array serialized to comma-separated `type`); response `{data, pagination, summary?}` mapped to `{data, pagination, unreadCount: summary?.unreadCount ?? 0}`.
- `GET /notifications/unread-count` → `{data:{unreadCount}}` (used by live hook and sync; silent failure).
- `POST /notifications/:id/read` with `{}` body → `{data:{id,isRead,changed}}`; service returns `{changed}` (changed flag ignored by store).
- `POST /notifications/read-all` with `{}` body → `{data:{updatedCount}}`; service returns `{updatedCount}` (ignored by store).
- Socket event `notification:new` payload = `AppNotification` + optional `bumpUnread`; validated fields before store.receive.
- `AppNotification` fields: `id`, `type`, `title`, `message`, `severity` (1–5), `isRead`, `metadata` (object|null), `organizationId`, `createdAt`. Displayed: type, title, message, severity, isRead, metadata first 4 primitives, createdAt. Not displayed: organizationId, id.

#### J. Settings

- Sound preference persisted in `localStorage` under `zp-notification-sound` (`'on'`/`'off'`); default on (also when storage unavailable).
- Filters, page, and limit are local component state; not persisted in URL or storage and reset on reload (default page 1, limit 20). The store retains list/query across route changes while logged in (reset on logout via live hook `store.reset()`).
- Fresh highlights are cleared when leaving the page.

#### K. Conditional and Hidden Functionality

- **Mark all as read** disabled when `unreadCount === 0`.
- **Clear filters** appears in the filter card only when any filter/search is set; in empty state only when filters are set (unfiltered empty state has no action button).
- **Mark as read** item button only when `!n.isRead`; "New" badge and highlighted styling when `fresh || !isRead`.
- **Matching vs Total** label depends on active filters (hardcoded English).
- Live socket new notifications are only prepended when on page 1 and `matchesQuery` passes; search filter always prevents live prepend; unread-only filter is not checked by `matchesQuery`.
- While the page is open, arriving unread notifications are automatically marked read via API and are not counted as unread; they still get a fresh highlight while on the page.
- Severity filter never offers 1 or 5; severity colors override to emerald for SERVER_RECOVERY and REPORT_READY.
- Unread status heading reuses the "Unread only" locale label.

#### L. States

| State                                               | Where             | Behavior                                                                                                             |
| --------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| First load                                          | Timeline          | 4 skeleton timeline rows; unread count skeleton until loaded.                                                        |
| Loading with existing items                         | Timeline + header | Items render dimmed (opacity-60); Refresh spinner.                                                                   |
| Error with no items                                 | Timeline          | ErrorState card + Retry (message from parsed API error).                                                             |
| Error with existing items                           | Timeline          | Existing items stay; `error` state not rendered as a block or toast (recover on next fetch/filter change).           |
| Empty no filters                                    | Timeline          | "No notifications yet" + description, no action.                                                                     |
| Empty with filters                                  | Timeline          | "No notifications match these filters" + Clear filters button.                                                       |
| Mark one/all optimistic                             | Store/list        | UI updates immediately; reverts with hardcoded English error toast on failure.                                       |
| Sound muted                                         | Live card         | VolumeX icon; preference stored; live notifications silent.                                                          |
| Socket connected                                    | Live card         | Radio emerald + Live; new events arrive live.                                                                        |
| Socket connecting/disconnected/idle/unauthorized    | Live card         | WifiOff amber + localized status/hint; reconnect handled by live hook.                                               |
| New notification while page open                    | Timeline top      | Auto-marked read; prepended if page 1 and filters match; fresh highlight + New badge; global toast + optional sound. |
| Search active while new socket notification arrives | Timeline          | Not prepended (matchesQuery rejects search queries); still toasted/sounded and counted unread unless page open.      |

#### M. Common Questions (FAQ)

**Q: Are notifications personal or shared across the organization?**
A: Shared at the organization level. The backend stores `isRead` on the notification (no userId); marking a notification — or all notifications — read affects every member of the company who views the list.

**Q: How do I filter the feed?**
A: Use the left card: search text (400 ms debounce), notification type pills (All or any of the 8 types; click again to clear), minimum severity (Any / Notice+ / Important+ / Critical+), and the Unread only toggle. **Clear filters** resets everything and page 1.

**Q: What does the unread count show?**
A: The big number is the organization's unread count from the backend (`summary.unreadCount` / unread-count endpoint). The right number is `Matching` total when any filter/search is active, otherwise `Total`. Note the small heading above the big number reuses the "Unread only" label in the UI.

**Q: What happens when a new notification arrives while I'm on the page?**
A: The socket event `notification:new` is received by the app-wide live hook and passed to the store. If you're on page 1 and the item matches current type/severity filters (and no search is active), it's prepended to the list with a fresh highlight + **New** badge. Because the Notifications page is open, the item is automatically marked read via `POST /notifications/:id/read` and the unread counter is not incremented. A global alert toast and optional sound still fire.

**Q: My unread notifications weren't automatically marked read when I opened the page. Why?**
A: Although the source file header comment describes recording fresh ids and marking all read on first open, the current implementation only sets `pageOpen` on mount. It does not call `markAllRead` on open; you need to click **Mark all as read** or **Mark as read** on each item. Only notifications arriving while the page is open are auto-marked read.

**Q: Why is the "Live" indicator showing Offline/Connecting/Signed out?**
A: It mirrors the Socket.IO connection status maintained by `useNotificationsLive`: connected = live; connecting = reaching the server; disconnected = offline and auto-retrying; unauthorized = socket rejected the session (signed out); idle = not connected. Browser offline/online events and reconnect attempts update it; on reconnect the store syncs unread count and reloads the list if it was loaded.

**Q: How is the sound controlled? Is it saved?**
A: Click the speaker icon in the live status card. It toggles between enabled and muted, stored in `localStorage` key `zp-notification-sound` (default enabled). Sounds are synthesized with the Web Audio API (no audio files); browsers require a first click/keypress before audio can play, so early sounds may be silent. Critical severity ≥4 uses a higher pitch.

**Q: What are the notification types and their colors?**
A: Eight types: Attack / surge, New block, Critical reputation, Capacity warning, Server recovery, Policy changed, Report ready, and System (fallback for unknown types). Colors come from severity: ≥4 rose, 3 amber, 1–2 cyan, except Server recovery and Report ready which are always emerald. Severity labels run Info, Notice, Important, Critical, Emergency.

**Q: What are the extra `key: value` chips on a notification?**
A: `metadata` entries. Only the first four primitive values (string/number/boolean) are shown, each value truncated to 28 characters; nested objects/arrays are not rendered and keys are shown as raw metadata keys.

**Q: Why doesn't my new notification appear when a search is active?**
A: Live prepend deliberately refuses when the store query has a `search` term (`matchesQuery` returns false), and only prepends on page 1. It can still appear in the global toast/sound; clear the search or refresh to see it in the list.

**Q: Are notification cards clickable to open related pages?**
A: No. Cards only expose **Mark as read** (when unread). They are not links and there is no route navigation from this page.

**Q: Why can't I pick severity 1 or 5?**
A: The UI only offers minimum thresholds Any, 2 (Notice+), 3 (Important+), and 4 (Critical+). Exact severity 1/5 filtering isn't available.

#### N. Common Errors and Troubleshooting

| Error / situation                       | Cause                                                                                 | What the user sees                                                                          | Recovery                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| List fetch fails, no items              | `GET /notifications` rejects                                                          | ErrorState card with parsed message + Retry                                                 | Retry (re-fetches store's last query) or wait for reconnect sync.         |
| List fetch fails with items on screen   | `GET /notifications` rejects during refresh/filter                                    | Stale items remain; no error block/toast (error stored only)                                | Change filter or Refresh again.                                           |
| Mark one fails                          | `POST /notifications/:id/read` rejects                                                | Optimistic read reverted; hardcoded English toast "Could not mark the notification as read" | Retry button.                                                             |
| Mark all fails                          | `POST /notifications/read-all` rejects                                                | List/unread reverted; hardcoded English toast "Could not mark notifications as read"        | Retry Mark all as read.                                                   |
| Unread count fetch fails                | `GET /notifications/unread-count` rejects                                             | Silent (bell/live card keep previous count)                                                 | Refresh list or reconnect.                                                |
| Socket unauthorized                     | connect_error UNAUTHORIZED                                                            | Connection card "Signed out / جلسة منتهية" + hint                                           | Sign in again.                                                            |
| Socket disconnected                     | Network/server drop                                                                   | Connection card "Offline / غير متصل" + "Retrying automatically"                             | Auto-retries; browser online triggers reconnect; reconnect triggers sync. |
| Sound doesn't play                      | No user interaction yet / autoplay policy / AudioContext unavailable                  | No error shown; icon still shows enabled                                                    | Click/tap page once to unlock audio.                                      |
| Live item missing                       | Not on page 1, active search, or filter mismatch                                      | No list entry (global toast/sound may still fire)                                           | Go to page 1 / clear filters/search / Refresh.                            |
| Unread-only filter shows read live item | `matchesQuery` ignores `unreadOnly`                                                   | New read item can be prepended when unreadOnly is on                                        | Refresh to reapply server-side unreadOnly filter.                         |
| Untranslated bits                       | "Type", "Severity", "Matching", "Total", mark-read error toasts are hardcoded English | Mixed Arabic/English UI                                                                     | Documented; not backend errors.                                           |
| Invalid/unknown notification type       | Backend sends type not in `TYPE_META`                                                 | Falls back to SYSTEM icon/label; severity fallback "Level N"                                | None needed.                                                              |

#### O. Related Pages

Notifications are generic alerts emitted by other modules; cards themselves do not navigate, but their types correspond to:

- **Security Events (`/security-events`, Page 03)** — `DDOS_START` (Attack/surge), `NEW_BLOCK`; live hook also forwards `security-event:new` as `zp:security-event` for that page.
- **Reputation (`/reputation`, Page 06)** — `CRITICAL_REPUTATION`.
- **Servers (`/servers`, Page 04)** — `SERVER_CAPACITY_WARNING`, `SERVER_RECOVERY`.
- **Policies (`/policies`, Page 05)** — `POLICY_CHANGED`.
- **Reports (`/reports`, Page 08)** — `REPORT_READY`.
- **Dashboard (`/dashboard`, Page 01)** — unread notifications pill/link to `/notifications`.
- **Team (`/team`, Page 10) / Organization (`/organization`, Page 12) / Profile (`/profile`, Page 13)** — may emit `SYSTEM` notifications (not verified from this page).

#### P. Implementation Notes and Confidence

- **Verified:** Full `NotificationsPage.tsx`, `notifications/NotificationItem.tsx`, `notificationsService.ts`, `notificationStore.ts`, `utils/notificationMeta.ts`, `utils/notificationSound.ts`, `hooks/useNotificationsLive.ts`, `hooks/useDebounce.ts`, `services/socket.ts` event name, and `en/ar notifications.json`; all endpoints, query parameters, store transitions, socket payload validation, day grouping, visual mapping, optimistic updates, and labels listed above.
- **Verified nuances / discrepancies:**
  - **Header comment vs implementation:** `NotificationsPage.tsx` describes marking all unread as read on page open and storing freshIds, but no such code exists; only `pageOpen` toggling, socket auto-mark-read while open, and `clearFresh` on unmount are implemented. `markFresh` is unused.
  - **`matchesQuery` ignores `unreadOnly`** and rejects all live prepends whenever a search term is present; live items are only prepended on page 1.
  - **Hardcoded English strings:** "Matching", "Total", "Type", "Severity", and the two mark-read failure toasts are not localized; the unread-counter heading reuses `page.unreadOnly`.
  - **Toast split:** mark-all success uses the shared `useToast`; live notification toasts come from the store's `toasts` array via app-level AlertToast (not inspected).
  - **Error with existing items** is stored but not displayed; ErrorState only renders when `items.length === 0`.
  - **`fetchList()` refresh** merges no new partial args, so it uses the store's last query; the page query effect keeps store query in sync with local state.
  - **`markRead`** returns true without API call if the item is missing or already read; the service's `changed` flag is ignored.
  - **`markAllRead`** optimistically marks only currently loaded items read (unreadCount to 0 globally); failure restores the previous snapshot.
  - **Store `reset()`** resets list/query/pageOpen/connection/seenIds but preserves `soundEnabled` (local preference).
  - **Fresh highlight** applies to fresh ids or any unread item; because opening the page does not auto-read old unread notifications, all unread items also display highlighted with a "New" badge.
- **Partially Verified:** Backend emission rules for notification types/severities/metadata, organization-wide read semantics implementation, socket auth, pagination ordering, and app-shell toast/bell integration (AlertToast/hook mounting in App.tsx not inspected because those files were outside the page's direct imports; the hook's own header comment states it is mounted once in App.tsx). No backend files were inspected.
- **Screenshot note:** No screenshot was supplied for Notifications; visual claims are source-derived.

---

### Page 12 — Organization / المؤسسة

#### A. Purpose

The Organization page shows the signed-in user's company profile and workspace overview: organization name, slug, active/suspended status, team-member and protected-server counts, workspace age, editable company details (name and workspace slug for OWNER/ADMIN), workspace metadata (ID with copy, created/updated timestamps), the AI anomaly-model provisioning/training status (with live Socket.IO updates), and quick links to key dashboard areas.

#### B. Page Location

- **Root component:** `frontend/src/pages/OrganizationsPage.tsx` (route `/organization`; sidebar/Command Palette entry "Organization / المؤسسة").
- **Dedicated folder `frontend/src/pages/organizations/`:**
  - `useOrganizationAISocket.ts` — subscribes to `SocketEvents.AI_MODEL_STATUS = 'ai_model:status'`, validates that payload `organizationId` matches the current organization, forwards updates via ref.
- **Directly imported frontend modules:** `frontend/src/services/organizationsService.ts` (`getMyOrganization`, `updateMyOrganization`, types `Organization`, `AIModelStatus`, `UpdateOrganizationInput`), `frontend/src/services/apiError.ts` (`parseApiError`), `frontend/src/store/authStore.ts` (`selectUserRole`, `useAuthStore`), `frontend/src/services/socket.ts` (`SocketEvents.AI_MODEL_STATUS`, `getSocket`), shared kit (`PageHeader`, `PageShell`, `Card`, `Button`, `Badge`, `Field`, `TextInput`, `KeyValue`, `Skeleton`, `ErrorState`, `type IconType`), `frontend/src/components/ui/Toast.tsx`, `frontend/src/utils/format.ts` (`formatDateTime`, `formatNumber`, `timeAgo`), `frontend/src/locales/en/organization.json`, `frontend/src/locales/ar/organization.json`.
- **Screenshot:** the supplied Arabic RTL Organization screenshot matches the layout described below; behavior is documented from source.

#### C. Layout and Visual Structure

1. **Page header** — Building2 icon, title "Organization / المؤسسة", subtitle "Your company profile and workspace overview. / ملف شركتك ونظرة عامة على مساحة العمل."; action **Refresh** (disabled while loading or saving).
2. **Suspended banner** (only when loaded org exists and `isActive === false`) — rose alert with AlertTriangle: "This organization is suspended. Contact support to restore protection. / هذه المؤسسة معلقة حالياً. اتصل بالدعم الفني لاستعادة الحماية."
3. **Profile card** (accent card, 60 ms delay) — 64 px gradient avatar (Building2 icon while loading/no org, otherwise initials of first two words, fallback "Z"); company name (dir auto) + status badge Active (emerald, dot) / Suspended (rose, dot); `@slug` monospace + **Copy ID** button; below a 3-column divided stats row: Team members, Protected servers, Workspace age (with "Since {date}" hint).
4. **Two-column grid** (`lg:grid-cols-[2fr_1fr]`):
   - **Left:** Company details card with inline edit form.
   - **Right:** stacked Workspace info card, AI Model card, Quick links card.
5. **Load-error state:** if loading fails and no organization has ever been loaded, the whole body is replaced by a Card with `ErrorState` and Retry.

#### D. Sections

##### D.1 Data Loading and Header

- `load()` (on mount and Refresh) calls `GET /organizations/me`, sets `org`, `name`, `slug` from response, clears `error`.
- On failure: sets `error` parsed message and shows error toast with **hardcoded English title** "Failed to load organization" plus parsed message. If `org` is null, body renders ErrorState with Retry; if an org was already loaded, the stale profile remains visible and no inline error block is shown (only the toast). Loading state is cleared in `finally`.
- **Refresh** disabled while `loading || saving`; does not discard local edits silently — it reloads org and overwrites `name`/`slug` inputs with server values on success.

##### D.2 Profile Card

- **Avatar initials:** first character of first two words of `org.name`, uppercased (fallback "Z"); shows Building2 icon while loading/no org.
- **Status badge:** `org.isActive` → "Active / نشط" emerald with dot; otherwise "Suspended / معلق" rose with dot.
- **Copy ID:** `navigator.clipboard.writeText(org.id)`; success toast "Organization ID copied / تم نسخ معرّف المؤسسة"; failure toast error "Copy failed / فشل النسخ" with description "Your browser blocked clipboard access / المتصفح منع الوصول للحافظة". A second copy icon button exists beside Organization ID in Workspace info with the same handler.
- **Stats:** `formatNumber(org?._count?.users)` (Team members / أعضاء الفريق), `formatNumber(org?._count?.servers)` (Protected servers / السيرفرات المحمية), and Workspace age (`timeAgo(org.createdAt)`) with hint "Since {formatDateTime(createdAt)} / منذ {date}". Skeletons while loading. (`formatNumber(undefined)` renders "—"; `timeAgo` fallback shows "—" when org absent.)
- `sizeProfile` exists on the `Organization` type but is not displayed.

##### D.3 Company Details Form (Left Card)

- Header: "Company details / بيانات الشركة", subtitle "The name appears in the sidebar and in reports. The slug is your unique workspace handle. / يظهر الاسم في القائمة الجانبية والتقارير. المعرّف (slug) هو عنوان مساحة العمل الفريد." Amber **Unsaved changes / تغييرات غير محفوظة** badge with dot when `dirty && !loading`.
- **Role gating:** `canEdit = role === 'OWNER' || role === 'ADMIN'` from `selectUserRole`. Non-editors see a Lock notice "Only Owners and Admins can edit organization details. / يمكن للمالكين والمسؤولين فقط تعديل بيانات المؤسسة."; inputs are disabled and Save/Discard/suggested-slug controls are hidden. The file comment notes the backend `PATCH` lacks a permission check, so the frontend restricts editing to OWNER/ADMIN (backend not inspected).
- Loading renders two full-width skeletons instead of fields.
- **Company name:** TextInput with Building2 icon, maxLength 100, disabled when `!canEdit || saving`, invalid style on error. Client rules: trimmed length ≥2 and ≤100 (`validation.nameMin` / `nameMax`).
- **Workspace slug:** TextInput with Hash icon, maxLength 100, autoComplete off, value lowercased on every change, clears `serverErrors.slug` when edited; hint "Lowercase letters, numbers and dashes — e.g. acme-corp / أحرف صغيرة، أرقام وشرطات فقط — مثال: acme-corp". Client rules: length 2–100 and regex `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` (`validation.slugFormat`: "Lowercase letters, numbers and single dashes only / أحرف صغيرة وأرقام وشرطات مفردة فقط").
- **Suggested slug:** visible only when `canEdit && name.trim() && slugify(name) !== slug && SLUG_REGEX.test(slugify(name))`; label `Use "{slug}" from the company name / استخدم «{slug}» المستخرج من اسم الشركة`. Clicking sets slug to the suggestion. `slugify` lowercases, trims, replaces non-alphanumeric runs with `-`, and strips leading/trailing dashes; suggestions are never auto-applied.
- **Dirty patch:** computed diff against loaded `org`: `name` (trimmed) only if it differs from `org.name`, `slug` only if it differs from `org.slug`. `dirty = Object.keys(patch).length > 0`.
- **Footer (canEdit only):** vertical divider, **Discard / تراجع** ghost with Undo2 shown only when dirty (resets name/slug to loaded `org` values and clears server errors; disabled saving), **Save changes / حفظ التغييرات** primary with Save icon, loading while saving, disabled when `!dirty || hasErrors` (also guarded inside `save()`).
- **Save flow:** `PATCH /organizations/me` with the diff only; clears `serverErrors`; on success:
  - Merges response organization with the old `_count` because PATCH does not return counts.
  - Updates `org`, `name`, `slug` from the response.
  - Updates `authStore.organization` name/slug in place when an organization exists in the store (per comment, the Navbar reads from it so the sidebar name changes immediately).
  - Success toast uses backend `res.message` when present, else localized "Organization updated / تم تحديث بيانات المؤسسة".
  - On error: `parseApiError(err)`; if HTTP `409`, sets `serverErrors.slug = parsed.message` (slug conflict with another company); otherwise maps `parsed.fieldErrors` to fields; shows error toast with localized title "Could not update organization / تعذر تحديث بيانات المؤسسة" and parsed message. Saving spinner ends in `finally`.

##### D.4 Workspace Info Card (Right)

- Title "Workspace info / معلومات مساحة العمل". Loading: 3 skeleton lines. Loaded: `KeyValue` rows:
  - **Organization ID / معرّف المؤسسة** — mono value `org.id` + inline copy icon button (`aria-label` "Copy ID / نسخ المعرّف", same copy handler).
  - **Created / تاريخ الإنشاء** — `formatDateTime(org.createdAt)`.
  - **Updated / آخر تحديث** — `formatDateTime(org.updatedAt)`.

##### D.5 AI Model Card (Right)

- Header: Brain icon + "AI Model / نموذج الذكاء الاصطناعي". Loading: 4 skeleton lines. Loaded content combines REST `org.aiModel*` fields and live socket data (`aiSocketData`):
- **Status badge** (`StatusBadge`): badge with dot, icon, and label:
  - `NONE` — slate, Circle icon, "Not provisioned / غير مجهز"
  - `PENDING` — cyan, Brain icon, "Preparing / قيد التجهيز"
  - `TRAINING` — amber, Brain icon, "Training / قيد التدريب" (or "Retraining / إعادة تدريب" when `aiSocketData.retraining` is true)
  - `READY` — emerald, Brain icon, "Ready / جاهز"
  - `FAILED` — rose, AlertTriangle icon, "Failed / فشل"
- **Nested badge pills:** when status is `READY` and `aiSocketData.modelReady` is true, a pulsing green pill "Model ready / النموذج جاهز"; when status is `TRAINING` and `!aiSocketData.retraining` and `!aiSocketData.modelReady`, an amber pill "Model not ready / النموذج غير جاهز".
- **Details grid (2 columns):**
  - "Requested at / طُلب في" — `formatDateTime(org.aiModelRequestedAt)` when present.
  - "Ready at / جهز في" — `formatDateTime(org.aiModelReadyAt)` when present.
  - "Version / الإصدار" — `v{aiSocketData.modelVersion}` when modelVersion is non-null (socket-only).
  - "Last trained / آخر تدريب" — `formatDateTime(aiSocketData.trainedAt)` when present (socket-only).
  - "Attempts / المحاولات" — `org.aiModelAttempts` (always shown).
  - "Training source / مصدر التدريب" — `aiSocketData.trainingSource` spanning both columns when present (socket-only).
- **Last error block (rose):** only when `org.aiModelStatus === 'FAILED' && org.aiModelLastError`; heading AlertTriangle + "Last error / آخر خطأ", monospace error text; if `aiSocketData.error` exists and differs from `org.aiModelLastError`, adds secondary line `"Last error (Socket): {aiSocketData.error}"` (the `(Socket)` label is hardcoded English).
- **Retraining notice (amber):** when `aiSocketData.retraining && org.aiModelStatus === 'TRAINING' && aiSocketData.modelReady` — ArrowUpRight + "Retraining in progress — current model still active / إعادة تدريب جارية — النموذج الحالي ما زال يعمل" and subtext "Current model is active / النموذج الحالي نشط".
- **Model Ready box (emerald):** when `org.aiModelStatus === 'READY'` — Circle icon + "Model ready / النموذج جاهز"; if modelVersion non-null, subtext `"Version v{n}"` plus `" • Last trained {timeAgo(trainedAt)}"` when trainedAt exists.
- **NONE box (slate, centered):** when `org.aiModelStatus === 'NONE'` — large Brain icon + `aiModel.statusLabels.NONE` "AI Model not provisioned / نموذج الذكاء الاصطناعي غير مجهز".
- **Socket live updates (`useOrganizationAISocket`):**
  - Enabled only when `org?.id` exists; subscribes to `getSocket().on('ai_model:status', handler)`; ignores payloads whose `organizationId` does not match the loaded org; callback stored in a ref; unsubscribes on org change/unmount.
  - The hook itself does not emit a room-join event; the file comment says it binds to room `org:{organizationId}`, but the hook code only listens (room membership is handled elsewhere/backend, not inspected).
  - On matching payload `{organizationId,status,retraining,modelReady,modelVersion,trainedAt,trainingSource,error,at}`: updates `org.aiModelStatus = status`, `org.aiModelLastError = error`, and `org.aiModelReadyAt = modelReady ? at : previous aiModelReadyAt`; stores `aiSocketData = {retraining, modelReady, modelVersion, trainedAt, trainingSource, error, at}`.
  - Payload is trusted after org-id check (cast, no field-level validation). Socket data is component-local: it resets on page reload and is not cleared by Refresh. The `at` timestamp is stored but not displayed. The socket update does not refresh `aiModelAttempts` or `aiModelRequestedAt`.
- Unused locale keys in the AI card: `statusLabels.PENDING/TRAINING/READY/FAILED`, `noError`, `initialTraining`, `modelInactive`.

##### D.6 Quick Links Card (Right)

- Uppercase "Quick links / روابط سريعة"; four list buttons with icon, label, hint, and ChevronRight; each calls `navigate(path)`:
  - **Protected servers / السيرفرات المحمية** — hint "Domains, DNS and health / النطاقات، الـ DNS والصحة" → `/servers` (Server icon)
  - **Security policies / سياسات الأمان** — hint "Rules the Gateway enforces / القواعد التي تنفذها البوابة" → `/policies` (SlidersHorizontal icon)
  - **Reports / التقارير** — hint "AI-written security reports / تقارير أمنية مكتوبة بالذكاء الاصطناعي" → `/reports` (FileText icon)
  - **Team / الفريق** — hint "Members, groups and invites / الأعضاء، المجموعات والدعوات" → `/team` (Users icon)
- Links are always rendered regardless of role/permission; e.g., `/team` is still navigable for users without `team:view` (that page then shows its no-permission view).

#### E. Buttons and Actions

| #   | Label (EN / AR)                  | Location                      | Purpose                                   | Behavior / conditions                                                                                          |
| --- | -------------------------------- | ----------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**              | Header                        | Reload org via GET                        | Disabled while loading or saving; on failure error toast (hardcoded title).                                    |
| 2   | **Copy ID / نسخ المعرّف** + icon | Profile card / Workspace info | Copy org id                               | Clipboard write; success toast "Organization ID copied"; error toast "Copy failed" + clipboard blocked hint.   |
| 3   | **Suggested slug** button        | Company details form          | Fill slug from name                       | Shown only when editor, non-empty name, different valid slug; sets slug state; not auto-applied.               |
| 4   | **Discard / تراجع**              | Company details footer        | Revert edits                              | Shown only when dirty (and canEdit); resets name/slug to loaded org and clears server errors; disabled saving. |
| 5   | **Save changes / حفظ التغييرات** | Company details footer        | PATCH changed name/slug                   | canEdit only; disabled unless dirty and no client errors; loading spinner while saving.                        |
| 6   | **Retry**                        | ErrorState (no org)           | Reload org                                | Calls `load()`.                                                                                                |
| 7   | Quick link buttons               | Quick links card              | Navigate to servers/policies/reports/team | `navigate(path)`; always visible.                                                                              |

#### F. Forms and Modals

- No modals or drawers. The page has an inline company-details form (name + slug) with client validation and server field-error mapping; toasts use the shared `useToast` provider.
- Toast messages: load failure title hardcoded English; save success uses backend message or localized fallback; save failure localized title + parsed message.

#### G. Filters, Tabs, Dropdowns, and Controls

No filters, tabs, or dropdowns. Editable controls: Company name text input, Workspace slug text input, suggested-slug button, Discard button, Save changes button; read-only copy buttons; Refresh button.

#### H. Navigation and Destinations

- Quick links navigate to `/servers`, `/policies`, `/reports`, `/team`.
- No URL state; refresh/reload re-fetches `GET /organizations/me`.

#### I. Data Displayed

API calls (`organizationsService.ts`):

- `GET /organizations/me` → `{success, data: Organization}` (unwrap `data.data`).
- `PATCH /organizations/me` body `{name?, slug?}` (changed fields only) → `{message, data: Organization}`.
- Socket event `ai_model:status` (`SocketEvents.AI_MODEL_STATUS`) payload as in D.5.
- `Organization` fields: `id`, `name`, `slug`, `isActive`, `createdAt`, `updatedAt`, `sizeProfile` (not shown), `aiModelStatus`, `aiModelRequestedAt`, `aiModelReadyAt`, `aiModelLastError`, `aiModelAttempts`, `_count? {users, servers}` (GET only; preserved across PATCH).
- Displayed: name, slug, active/suspended status, `_count.users`, `_count.servers`, createdAt (age + since date), updatedAt, id, AI model status/requestedAt/readyAt/lastError/attempts plus socket-only version/trainedAt/trainingSource/retraining/modelReady/error.

#### J. Settings

- No persisted page settings. Form values (`name`, `slug`), dirty state, server errors, and `aiSocketData` are component state; they reset on reload.
- Organization name/slug are also mirrored into `authStore.organization` after a successful save (affects app shell display).
- Copy/save feedback uses app-wide toasts.

#### K. Conditional and Hidden Functionality

- **Non-OWNER/ADMIN:** fields disabled, no Save/Discard/suggested-slug, read-only Lock notice shown.
- **Suspended org:** rose banner shown whenever `isActive === false`; the edit form is not disabled by suspended status in the UI (editing remains available to OWNER/ADMIN).
- **Dirty badge** only when dirty and not loading; **Discard** only when dirty; **Save** only when canEdit and enabled only when dirty && no client errors.
- **Suggested slug** only when editor, name non-empty, suggestion differs from slug, and suggestion matches slug regex.
- **Load error:** full ErrorState only when no `org` loaded; stale org remains shown if refresh fails.
- **AI Model card conditionals:** status-dependent badge/labels/pills; Requested/Ready dates only if non-null; Version/Trained/Training source only from socket data; Last error box only for FAILED + non-empty org error; retraining amber box requires retraining + TRAINING + modelReady; Ready emerald box for READY; NONE box for NONE. No dedicated box for PENDING/TRAINING otherwise beyond the status badge.
- Header Refresh disabled while loading or saving; inputs discarded/disabled while saving.

#### L. States

| State                    | Where                                              | Behavior                                                                                                                                   |
| ------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Initial loading          | Profile card, stats, form, workspace info, AI card | Building2 avatar, skeletons for name/slug/unread stats, two input skeletons, 3 info skeletons, 4 AI skeletons; Refresh disabled.           |
| Load error, no org       | Body                                               | Card with ErrorState + Retry; error toast hardcoded title "Failed to load organization".                                                   |
| Load error, existing org | Body                                               | Stale org displayed; error toast only (no ErrorState).                                                                                     |
| No permission to edit    | Company details                                    | Inputs disabled; Lock read-only notice; no save/discard/suggest.                                                                           |
| Dirty form               | Company details                                    | Amber "Unsaved changes" badge; Discard appears; Save enabled if no client errors.                                                          |
| Client validation errors | Fields                                             | Inline name/slug messages; Save disabled; server slug error cleared on slug edit.                                                          |
| Server 409 slug conflict | Workspace slug field                               | Field error shows backend conflict message (mapped to slug) + error toast.                                                                 |
| Server field errors      | Fields                                             | Mapped from `parsed.fieldErrors` + error toast.                                                                                            |
| Saving                   | Form/header                                        | Save spinner; inputs disabled; Refresh and Discard disabled.                                                                               |
| Save success             | Toast + store                                      | Success toast; org/name/slug updated; `_count` preserved; authStore organization name/slug updated.                                        |
| Suspended org            | Top banner                                         | Rose suspended notice; status badge Suspended.                                                                                             |
| AI socket update         | AI Model card                                      | Status/error/ready date updated from payload; extra socket details (version/trainedAt/trainingSource/retraining/modelReady) rendered live. |
| Copy ID success/failure  | Toast                                              | Success/failure toasts as described.                                                                                                       |
| Quick link click         | Navigation                                         | Navigates to `/servers`, `/policies`, `/reports`, or `/team`.                                                                              |

#### M. Common Questions (FAQ)

**Q: Who can edit the organization name and slug?**
A: Only users with role `OWNER` or `ADMIN` (`canEdit`). Other roles see a read-only notice and disabled fields. The file comment notes the backend PATCH endpoint lacks a role check as currently written, so the UI is the editing gate (backend not inspected).

**Q: What are the rules for the company name and slug?**
A: Company name (trimmed) must be 2–100 characters. Workspace slug must be 2–100 characters, lowercase letters/numbers/single dashes only (`^[a-z0-9]+(?:-[a-z0-9]+)*$`). Inputs are maxLength 100; slug input auto-lowercases. Violations show inline errors and disable **Save changes**.

**Q: What does the suggested-slug button do?**
A: When you type a company name, the page computes a slug suggestion (lowercase, non-alphanumeric runs → `-`, trimmed dashes) and, if valid and different from the current slug, shows a cyan button `Use "{slug}" from the company name`. It only applies when clicked; it never auto-replaces your slug.

**Q: What happens when I save?**
A: Only changed fields are sent via `PATCH /organizations/me`. On success the page updates its data, keeps the previous team/server counts (PATCH omits `_count`), mirrors the new name/slug into `authStore.organization` so the app shell updates immediately, and shows a success toast (backend message or "Organization updated"). Client errors block submission; server errors appear inline and in an error toast. A 409 response is treated as a slug conflict.

**Q: Why can't I click Save changes?**
A: Either nothing changed (no diff from the loaded org), there are client validation errors (name or slug length/format), or you don't have OWNER/ADMIN role (the footer buttons are hidden). During saving the button shows a spinner and the form is disabled.

**Q: What does "Workspace age" show?**
A: A relative age from `org.createdAt` (`timeAgo`), with a hint "Since {createdAt}" formatted with `formatDateTime`.

**Q: What is the AI Model card and why do some fields appear only sometimes?**
A: It shows the organization's AI anomaly-model provisioning/training status from the organization record (`NONE`, `PENDING`, `TRAINING`, `READY`, `FAILED`), plus requested/ready timestamps and attempt count. Fields like Version, Last trained, Training source, retraining/model-ready flags, and the socket-side error come from the `ai_model:status` Socket.IO event and appear only after such an update arrives; they are not persisted in page state across reloads. A FAILED status shows the last error box; TRAINING shows a "Retraining" badge when the socket says retraining; READY shows a Model ready box.

**Q: What does Retraining in progress mean?**
A: When the socket payload reports `retraining: true` while `org.aiModelStatus === 'TRAINING'` and `modelReady: true`, an amber box says "Retraining in progress — current model still active" with "Current model is active". The badge also says "Retraining" instead of "Training".

**Q: Does the page update live?**
A: Only AI model status/details update live via `ai_model:status` events matching this org's id. Name, slug, counts, and status otherwise refresh when you click **Refresh** or reload the page. Socket data is kept in component state only.

**Q: What happens if the organization is suspended?**
A: A rose banner says "This organization is suspended. Contact support to restore protection." and the profile badge shows "Suspended". The UI does not disable the edit form based on suspended status.

**Q: What quick links are available?**
A: Protected servers (`/servers`), Security policies (`/policies`), Reports (`/reports`), and Team (`/team`), each with a short description. They are shown to all users regardless of role; permission-gated pages enforce their own access rules.

**Q: Does the page show the organization ID?**
A: Yes, in the Workspace info card (monospace) with a copy icon; a second **Copy ID** button is next to `@slug` in the profile card. Copying uses the browser clipboard and shows a success or clipboard-blocked toast.

#### N. Common Errors and Troubleshooting

| Error / situation                         | Cause                                                                 | What the user sees                                                                                   | Recovery                                                         |
| ----------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Initial load fails                        | `GET /organizations/me` rejects                                       | ErrorState card + Retry; toast error "Failed to load organization" + parsed message                  | Retry / Refresh.                                                 |
| Refresh fails after load                  | `GET` rejects with existing org                                       | Stale profile remains; error toast; no inline error                                                  | Refresh again.                                                   |
| Name invalid                              | Trimmed name <2 or >100 chars                                         | Inline localized validation message; Save disabled                                                   | Fix name.                                                        |
| Slug invalid                              | Slug <2/>100 or bad pattern                                           | Inline localized validation message; Save disabled                                                   | Use lowercase letters/numbers/single dashes.                     |
| Slug conflict (409)                       | Another organization uses slug                                        | Inline error under slug with backend message; toast "Could not update organization" + message        | Pick another slug; error clears on edit.                         |
| Other save validation/API failure         | Backend 4xx/5xx                                                       | Field errors mapped if present; toast error                                                          | Correct/retry.                                                   |
| Save succeeds without message             | Backend `message` empty                                               | Toast falls back to "Organization updated".                                                          | —                                                                |
| Clipboard denied                          | Browser blocks clipboard                                              | Toast error "Copy failed" + clipboard blocked description                                            | Copy manually.                                                   |
| Read-only user tries to edit              | Role not OWNER/ADMIN                                                  | Disabled inputs + Lock notice                                                                        | Ask Owner/Admin.                                                 |
| AI status not updating                    | Socket disconnected / payload org id mismatch / payload invalid shape | Card keeps REST status; socket-only fields absent                                                    | Check connection/refresh; backend socket emission not inspected. |
| Socket error differs from REST error      | Live payload error differs from org.aiModelLastError                  | Secondary "Last error (Socket): …" line appears when status FAILED and org error exists              | Review backend error.                                            |
| `aiModelStatus` unexpected value          | Backend sends unknown status                                          | StatusBadge has no default branch; no badge label/config rendered for that status (potential UI gap) | Check backend enum.                                              |
| Quick link to Team for non-permitted user | Link always visible                                                   | Navigates to `/team` which shows its own no-permission screen                                        | Expected.                                                        |

#### O. Related Pages

- **Servers (`/servers`, Page 04)** — quick link "Protected servers"; protected server count in profile stats.
- **Policies (`/policies`, Page 05)** — quick link "Security policies".
- **Reports (`/reports`, Page 08)** — quick link "Reports"; subtitle notes organization name appears in reports.
- **Team (`/team`, Page 10)** — quick link "Team"; team-member count in profile stats.
- **Profile (`/profile`, Page 13)** — personal user profile separate from organization profile.
- **Simulation Lab (`/simulation`, Page 09)** — AI anomaly mode/score options may depend on the organization's AI model readiness (not verified on this page).

#### P. Implementation Notes and Confidence

- **Verified:** Full `OrganizationsPage.tsx`, `organizations/useOrganizationAISocket.ts`, `organizationsService.ts`, `socket.ts` `AI_MODEL_STATUS = 'ai_model:status'`, `authStore` role/organization update usage, `format.ts` `formatNumber` (`undefined` → "—"), and `en/ar organization.json`; endpoints, validation, save/error flows, socket handling, AI card conditions, quick links, and labels listed above.
- **Verified nuances / discrepancies:**
  - **Hardcoded English:** load-failure toast title "Failed to load organization"; `(Socket)` suffix in the secondary error line; the `Matching/Total`-style hardcoded strings are not on this page, but `(Socket)` and the `" • Last trained …"` concatenation are mixed into the localized READY box.
  - **Backend permission comment:** source comment states PATCH has no backend permission check and UI limits edits to OWNER/ADMIN; this is a source comment, not independently verified against backend.
  - **Refresh overwrites local edits** because load success sets name/slug from server response; Refresh is allowed even when dirty (not dirty-guarded).
  - **Error state only when `org === null`:** a failed refresh after initial success keeps stale data and only toasts.
  - **`_count` preservation:** PATCH response lacks `_count`; merged from previous org to keep stats.
  - **Slug validation uses non-trimmed slug** while name uses trimmed; input is lowercased on change and capped at 100 via maxLength.
  - **Suggested slug** uses `slugify(name)` and is only shown when valid and different.
  - **AI socket data is socket-only and ephemeral** (version, trainedAt, trainingSource, retraining, modelReady, socket error, `at`); `org.aiModelReadyAt` changes only when socket reports `modelReady` true; socket data survives Refresh but resets on unmount/reload. The hook listens without emitting a room join itself.
  - **Socket payload validation** checks only `organizationId` equality; other fields are cast without runtime shape validation.
  - **Retraining notice** requires `aiSocketData.retraining && status === 'TRAINING' && aiSocketData.modelReady`; if modelReady is false no retraining notice appears even if retraining is true.
  - **StatusBadge has no fallback** for unexpected status values (would render undefined config/label).
  - **Quick links always visible** regardless of permission; Team link still routes for non-permitted users.
  - **Unused locale keys:** `aiModel.statusLabels.*` (except NONE), `noError`, `initialTraining`, `modelInactive`. `Organization.sizeProfile` exists in type but not displayed.
  - **Screenshot:** supplied Arabic RTL Organization screenshot matches profile card + form + right sidebar layout; no interactive states were visually captured beyond source.
- **Partially Verified:** Backend organization update rules, role enforcement, slug uniqueness/409 format, AI model provisioning/training pipeline, socket room membership and event emission, and whether `getMyOrganization` counts/status semantics match comments. No backend files were inspected.

---

### Page 13 — Profile / الملف الشخصي

#### A. Purpose

The Profile page manages the signed-in user's own account: profile overview (name, role, email, organization, last login, member-since date), editing the display name, managing registered biometric Passkey devices (viewing them, adding a new one via a backend-generated QR invitation link and live polling, removing devices except the last one), viewing read-only account/organization metadata, and setting an optional backup password. Sign-in itself is biometric/passkey only; the password is explicitly labeled as a backup credential that does not enable login.

#### B. Page Location

- **Root component:** `frontend/src/pages/ProfilePage.tsx` (route `/profile`; sidebar/Command Palette entry "Profile / الملف الشخصي").
- **No dedicated `pages/profile/` folder:** helper components `ProfileStat` and `PasskeyRow` are declared inside `ProfilePage.tsx`.
- **Directly imported frontend modules:** `frontend/src/services/authService.ts` (`getMe`, `updateProfile`, `listPasskeys`, `createPasskeyInvite`, `revokePasskey`, `setPassword`, types `AuthPasskeySummary`, `PasskeyInviteResult`), `frontend/src/services/apiError.ts` (`parseApiError`), `frontend/src/store/authStore.ts` (`useAuthStore`), `frontend/src/utils/format.ts` (`formatDateTime`, `timeAgo`), `frontend/src/components/ui/Toast.tsx` (`useToast`), shared kit (`Badge`, `Button`, `Card`, `EmptyState`, `ErrorState`, `Field`, `KeyValue`, `Modal`, `PageHeader`, `PageShell`, `Skeleton`, `TextInput`, `IconType`, `Tone`), `react-qr-code` (`QRCode`), `frontend/src/locales/en/profile.json`, `frontend/src/locales/ar/profile.json`, plus `auth:addDevice.*` keys from `frontend/src/locales/en/auth.json` and `frontend/src/locales/ar/auth.json`.
- **Screenshot:** none of the supplied screenshots maps directly to the Profile page; documented from source only.

#### C. Layout and Visual Structure

1. **Page header** — User icon, title "Profile / الملف الشخصي", subtitle "Your account details, devices and security. / تفاصيل حسابك، أجهزتك المسجلة وإعدادات الأمان."; action **Refresh** (RefreshCw icon) disabled while loading, saving name, deleting a device, or generating an invite.
2. **Profile card** (accent): 64 px gradient avatar (User icon while loading, otherwise initials of the first two words of `fullName`, fallback "Z"); full name + role badge; email in monospace; three-column divided stats row: Organization (`organization.name`, hint `@slug`), Last login (relative `timeAgo`, hint exact `formatDateTime`), Member since (`formatDateTime(createdAt)`).
3. **Two-column layout** (`lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]`):
   - **Main column:** Personal details card (name edit form), then Your devices card (Passkeys list).
   - **Sidebar column:** Account info card (read-only key/value rows), then Backup password card.
4. **Modals:** Add device (QR invitation with countdown + instructions) and Confirm delete device.
5. **Load-error state:** if loading fails and `me` is null, the body (everything after the header) is replaced by a Card containing `ErrorState` + Retry.

#### D. Sections

##### D.1 Data Loading and Header

- Single `GET /auth/me` request on mount and Refresh returns the user, `organization`, and embedded `passkeys` array in one call. On success: `me`, `name` (reset to `fullName`), and `passkeys` (default `[]`) are set; `error` cleared.
- On failure: `error` is set from `describePasskeyError(err)` and an error toast is shown with **hardcoded English title** `"Failed to load profile"` + that message. If `me` is null, the ErrorState body appears with Retry (calls `load()`); if `me` was already loaded, the stale profile remains rendered and only the toast reports the failure. Loading is cleared in `finally`.
- **Refresh** calls `load()`; disabled while `loading || savingName || deleting || inviteLoading`. On success it overwrites the name input with the server value (including discarding unsaved name edits).

##### D.2 Error Message Translation (`describePasskeyError`)

- Browser WebAuthn errors map by error `name` to hardcoded English messages: `NotAllowedError` → "The prompt was cancelled or timed out"; `InvalidStateError` → "This device is already registered"; `NotSupportedError` → "Your device does not support Passkeys"; `SecurityError` → "The domain or origin does not match the backend settings"; `AbortError` → "The operation was cancelled".
- Backend message substrings are rewritten to hardcoded English messages: `Challenge expired` → "Time expired, try again"; `Biometric verification failed` → same; `This passkey is already registered` → "This device is already registered"; `Passkey not found` → "The device was already deleted"; `Cannot revoke your last passkey` → "At least one device must remain"; `User not found` → "Account not found or disabled"; `Internal server error` → "A server error occurred, please try again"; `INVITE_EXPIRED`/`Invite expired` → "Invitation expired"; `INVITE_ALREADY_USED`/`Invite already used` → "This invitation was already used"; `INVITE_NOT_FOUND`/`Invite not found` → "Invitation not found".
- If the backend message contains `Validation failed`, all `parsed.fieldErrors` values are joined with `" • "`; otherwise the parsed message is returned unchanged.

##### D.3 Profile Card

- **Avatar:** `initials(fullName)` = first letter of the first two whitespace-separated words, uppercased; fallback "Z". Shows User icon while loading or no data.
- **Name + role:** full name (`dir="auto"`, truncated) and role badge (`ROLE_TONE`: OWNER amber, ADMIN indigo, ANALYST cyan, VIEWER slate, unknown slate) with dot; role text is the raw role string (not localized). Email in monospace below.
- **Stats:** while loading, each stat value is a skeleton; hints are hidden while loading.
  - Organization — `organization?.name ?? '—'`, hint `@{slug}` when organization exists.
  - Last login — `timeAgo(lastLoginAt)` if present else "—", hint `formatDateTime(lastLoginAt)` if present.
  - Member since — `formatDateTime(createdAt)` if present else "—".

##### D.4 Personal Details Card (Name Edit)

- Header: "Personal details / البيانات الشخصية", subtitle "Your name appears in the sidebar and across the workspace. / يظهر اسمك في الشريط الجانبي وفي كافة أنحاء مساحة العمل."; amber "Unsaved changes / تغييرات غير محفوظة" badge with dot when `nameDirty && !loading`.
- Loading: two full-width skeletons instead of fields.
- **Full name:** TextInput with User icon, `dir="auto"`, maxLength 100, autoComplete `name`, disabled while saving. Client validation on trimmed value: `< 2` chars → `validation.nameMin` ("Name must be at least 2 characters / يجب أن يتكون الاسم من حرفين على الأقل"); `> 100` → `validation.nameMax` ("Name is too long / الاسم طويل جداً"). Editing clears `nameServerError`. `nameDirty` compares the **trimmed** value to `me.fullName`.
- **Email:** disabled read-only TextInput with Mail icon and hint "Email can't be changed. / لا يمكن تغيير البريد الإلكتروني."; value `me.email`.
- **Footer:** **Discard / تراجع** ghost button with Undo2 appears only when `nameDirty`; resets `name` to `me.fullName` and clears server error; disabled while saving. **Save changes / حفظ التغييرات** primary button with Save icon, loading state while saving, disabled when `!nameDirty || Boolean(nameError)` (server field error does not disable the button; `saveName` re-guards on `!nameDirty || nameError`).
- **Save flow:** sends `PATCH /auth/profile` with `{ fullName: trimmedName }` only (strict backend schema). On success: updates `me.fullName`, sets `name` to returned `fullName`, updates `useAuthStore.getState().user.fullName` in place so the Navbar/app shell changes immediately, and shows toast "Profile updated / تم تحديث الملف الشخصي". On failure: maps `parsed.fieldErrors.fullName` to inline server error, shows toast error "Could not update profile / تعذر تحديث الملف الشخصي" + `describePasskeyError(err)` description. Saving spinner clears in `finally`.

##### D.5 Your Devices (Passkeys) Card

- Header: "Your devices / أجهزتك", cyan count badge with `passkeys.length` when not loading, subtitle "Devices that can sign in to your account with biometrics. / الأجهزة التي يمكنها تسجيل الدخول إلى حسابك باستخدام القياسات الحيوية (Passkeys)."; **Add device / إضافة جهاز** primary button with QrCode icon (label from `auth:addDevice.button`), disabled while initial loading; clicking opens the QR invitation modal immediately and requests an invite.
- **One-device warning:** when loaded and `passkeys.length === 1`, a Lock note says "At least one device must remain, so you cannot delete the last device. / يجب أن يبقى جهاز واحد على الأقل، لذا لا يمكنك حذف هذا الجهاز الأخير."
- Loading: two 56 px skeleton rows. Empty (`passkeys.length === 0`): `EmptyState` with Fingerprint icon, "No devices yet / لا توجد أجهزة بعد" and "Add a device to sign in with your fingerprint or face. / أضف جهازاً لتسجيل الدخول باستخدام بصمة الإصبع أو الوجه." (no add button inside the empty state; the header Add device button remains).
- **Passkey row (`PasskeyRow`):**
  - Name: `deviceName || 'Passkey'`.
  - Icon: Smartphone if the name matches `/iphone|ipad|android|phone/i` or `transports` includes `'hybrid'`; otherwise Laptop.
  - Meta line: "Last used {timeAgo(lastUsedAt) or '—'}" · "Added {formatDateTime(createdAt)}" (the meta string is built from two locale keys joined by `·`). Note `createdAt` is optional in `AuthPasskeySummary` and is not separately guarded.
  - Transports: each raw transport string (e.g. `internal`, `hybrid`, `usb`, `nfc`, `ble` as returned by backend) rendered as a slate Badge; none if empty/missing.
  - **Remove / حذف** danger small button with Trash2 on the row end; enabled only when `passkeys.length > 1` (`canDelete`); tooltip `title` is "Remove this device / حذف هذا الجهاز" when enabled, otherwise "At least one device must remain / يجب أن يبقى جهاز واحد على الأقل". Clicking clears `deleteError` and sets `deleteTarget` (opens confirm modal).

##### D.6 Add Device Modal (QR Passkey Invitation)

- **Open/request flow (`openAdd`):** resets invite state, opens the modal, sets `inviteLoading`, clears any timer, then calls `POST /auth/passkeys/invite` with `{}`. On success stores `{token, url, expiresAt, expiresInSeconds}` (token/expiresAt are not displayed), initializes `timeLeft = expiresInSeconds`, and starts a 1-second interval decrementing to 0 (stops at 0). On failure sets `inviteError` from `describePasskeyError`; the modal stays open with the error box.
- **Modal content states:**
  - Loading: 48×48 skeleton + **hardcoded English** text `"Generating QR code…"`.
  - Error: rose alert box with AlertTriangle and described error message.
  - Invite: white rounded QR container rendering `<QRCode value={invite.url} size={192} />` (URL always comes from the backend; never constructed locally). Countdown row: Clock icon + "Expires in / تنتهي الصلاحية خلال" + `MM:SS`; turns amber and semibold when fewer than 60 seconds remain. At 0: rose AlertTriangle + "Invitation expired / انتهت صلاحية الدعوة" (QR stays visible).
  - Instructions list (3 numbered steps): "Open the camera on the new device and scan the QR code. / افتح الكاميرا على الجهاز الجديد وامسح رمز QR."; "Follow the on-screen instructions to register your biometrics. / اتبع التعليمات الظاهرة لتسجيل بصمتك."; "Once done, your device list updates automatically. / بعد الانتهاء، ستُحدَّث قائمة أجهزتك تلقائياً."
  - Regenerate button: while `timeLeft > 0`, a ghost small button with RefreshCw labeled "Generate new QR / توليد رمز QR جديد"; when `timeLeft === 0`, a primary small button with QrCode labeled the same. Both call `openAdd()` again (new backend invite, resets countdown, modal stays open).
- **Modal header/footer:** title `auth:addDevice.title` "Add a new device / إضافة جهاز جديد", description "Scan this QR code from the device you want to add, then follow the on-screen instructions. / امسح رمز الاستجابة السريعة (QR) من الجهاز الذي تريد إضافته، ثم اتبع التعليمات.", QrCode icon; footer **Close / إغلاق** ghost button. Closing (`closeAdd`, via footer or modal close) clears the timer and resets invite/error/timeLeft.
- **Automatic registration polling:** while the modal is open and `invite` exists, a `setInterval` every 3,000 ms calls `GET /auth/passkeys` and compares `latest.length` against the `passkeys.length` captured when the effect started. If the list grew (`latest.length > initialCount`), it updates the list, shows toast success with **hardcoded English** message `"New device registered successfully!"`, and closes the modal. Polling errors are ignored silently. Because `passkeys.length` is an effect dependency, the baseline count updates whenever the list changes. Polling continues even after the countdown reaches 0 as long as the modal remains open with the last invite state (no cancellation tied to `timeLeft`).
- **Invite acceptance page:** the new device scans the QR and handles the public invite endpoints (`GET /auth/passkeys/invite/:token`, `POST /auth/passkeys/invite/:token/finish`, present in `authService.ts`); the separate invite-acceptance UI/route was not inspected for this page.

##### D.7 Remove Device Confirmation Modal

- **Trigger:** row Remove button (only enabled when more than one passkey exists).
- **Modal:** rose tone, Trash2 icon, title "Remove this device? / هل تريد حذف هذا الجهاز؟", description "“{name}” will no longer be able to sign in to your account. / لن يتمكن «{{name}}» بعد الآن من تسجيل الدخول إلى حسابك." using `deleteTarget.deviceName || 'Passkey'`. Footer **Cancel / إلغاء** ghost (disabled while deleting) and **Remove device / حذف الجهاز** danger with Trash2 and loading state. `onClose` is ignored while deleting.
- **Confirm flow (`confirmDelete`):** calls `DELETE /auth/passkeys` with JSON body `{ passkeyId: deleteTarget.id }` (the passkey row `id`, not `credentialId`); soft delete per source comments. On success: toast "Device removed / تم حذف الجهاز" with description `deviceName` when present, closes modal, then refreshes the list via `GET /auth/passkeys`. On failure: computes described message; if raw `parseApiError(err).message` includes `"Passkey not found"`, closes the modal, shows error toast, and refreshes the list; otherwise displays the message in an inline rose alert inside the modal and keeps it open. Deleting state clears in `finally`.
- **Refresh passkeys (`refreshPasskeys`):** `GET /auth/passkeys`; replaces `passkeys` on success; on failure shows error toast with **hardcoded English title** `"Could not refresh devices"` + described message and keeps the previous list.

##### D.8 Account Info Card (Read-Only)

- Title "Account info / معلومات الحساب". Loading: 4 skeleton lines. Loaded `KeyValue` rows:
  - Company — `organization?.name`
  - Slug — `organization?.slug` (monospace)
  - Plan — indigo Badge with `organization?.plan ?? '—'` (raw backend value)
  - Size — `organization?.sizeProfile ?? '—'` (raw backend value)
  - Role — `me.role` (raw string)
  - User ID — `me.id` (monospace)

##### D.9 Backup Password Card

- Header: KeyRound icon tile + "Backup password / كلمة مرور احتياطية". Notice box with ShieldCheck: "Backup password only. It does not let anyone in because sign-in is biometric only. / كلمة مرور احتياطية فقط. لا تمكّن أحداً من تسجيل الدخول بمفردها لأن الدخول يعتمد على البصمة حصراً."
- **New password field:** Lock icon TextInput, type toggles between `password` and `text` via an eye button; button has **hardcoded English** `aria-label` "Show password" / "Hide password" (Eye/EyeOff icons). `maxLength 128`, autoComplete `new-password`. Hint: "8–128 characters, with a lowercase letter, an uppercase letter and a number. / 8–128 حرفاً، وتحتوي على حرف صغير، حرف كبير ورقم."
- **Client validation** (only evaluated when `pwd` is non-empty; order matters): length <8 → "Password must be at least 8 characters / يجب أن تتكون كلمة المرور من 8 أحرف على الأقل"; length >128 → "Password is too long / كلمة المرور طويلة جداً"; missing lowercase → "Must contain a lowercase letter / يجب أن تحتوي على حرف صغير واحد على الأقل"; missing uppercase → "Must contain an uppercase letter / يجب أن تحتوي على حرف كبير واحد على الأقل"; missing digit → "Must contain a number / يجب أن تحتوي على رقم واحد على الأقل". Editing clears `pwdServerError`.
- **Save password / حفظ كلمة المرور:** primary full-width button with Save icon, loading while saving, disabled when empty or client error; `savePassword` re-guards on `!pwd || pwdError`. Calls `POST /auth/password` with `{ newPassword }`. On success clears input, resets show-password to false, toast "Backup password saved / تم حفظ كلمة المرور الاحتياطية". On failure maps `parsed.fieldErrors.newPassword` inline and shows toast error "Could not set password / تعذر حفظ كلمة المرور" + `describePasskeyError(err)`.

#### E. Buttons and Actions

| #   | Label (EN / AR)                         | Location                | Purpose                               | Behavior / conditions                                                                                       |
| --- | --------------------------------------- | ----------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                     | Header                  | Reload `/auth/me`                     | Disabled while loading/saving name/deleting/inviting; overwrites name input with server value on success.   |
| 2   | **Discard / تراجع**                     | Personal details footer | Revert name edit                      | Shown only when dirty; clears server error; disabled while saving.                                          |
| 3   | **Save changes / حفظ التغييرات**        | Personal details footer | `PATCH /auth/profile` fullName        | Disabled unless dirty and no client name error; updates auth store name on success.                         |
| 4   | **Add device / إضافة جهاز**             | Devices card header     | Open QR invite modal + request invite | Disabled while initial page load; opens modal and starts countdown/polling.                                 |
| 5   | **Generate new QR / توليد رمز QR جديد** | Add device modal        | Request a fresh invite                | Shown once invite exists; ghost while time remains, primary after expiry; calls openAdd again.              |
| 6   | **Close / إغلاق**                       | Add device modal footer | Close invite modal                    | Clears timer and invite state.                                                                              |
| 7   | **Remove / حذف**                        | Passkey row             | Open delete confirmation              | Disabled when only one passkey (`passkeys.length <= 1`); tooltip explains last-device rule.                 |
| 8   | **Cancel / إلغاء**                      | Delete modal footer     | Close delete modal without deleting   | Disabled while deleting; modal backdrop/close ignored while deleting.                                       |
| 9   | **Remove device / حذف الجهاز**          | Delete modal footer     | `DELETE /auth/passkeys` with row id   | Loading while deleting; success toast + refresh list; error inline or special "Passkey not found" handling. |
| 10  | Eye toggle                              | Password field          | Show/hide password text               | Local state only; English aria-labels.                                                                      |
| 11  | **Save password / حفظ كلمة المرور**     | Backup password card    | `POST /auth/password`                 | Disabled when empty or invalid; clears field and hides text on success.                                     |
| 12  | **Retry**                               | ErrorState (no `me`)    | Reload profile                        | Calls `load()`.                                                                                             |

#### F. Forms and Modals

- **Modals:** (1) Add a new device — QR code, countdown, instructions, regenerate, close; (2) Remove this device? — confirmation with inline error area. Both use the shared kit `Modal` with footer actions.
- **Inline form:** Personal details (full name editable, email read-only). **Card form:** backup password (single field + show/hide). No drawers or URL-driven modals.
- Toasts use the shared `useToast` provider for load/save/name/invite/delete/password success and error feedback.

#### G. Filters, Tabs, Dropdowns, and Controls

No filters, tabs, pagination, or dropdowns. Controls: Refresh; name TextInput (max 100); Discard/Save; Add device; row Remove buttons; password TextInput (max 128) with visibility toggle and Save password.

#### H. Navigation and Destinations

- The page contains no navigation links to other dashboard routes.
- The QR code encodes the backend-provided invitation URL, which is opened on the new device (the invitation acceptance flow is outside this page and was not inspected).
- The sidebar/app shell name updates immediately after saving the name via `authStore`; no route change occurs.

#### I. Data Displayed

API calls (`authService.ts`):

- `GET /auth/me` → `AuthApiResponse<AuthUser & { organization: AuthOrganization; passkeys?: AuthPasskeySummary[] }>`.
- `PATCH /auth/profile` body `{ fullName }` → `AuthApiResponse<AuthUser>`.
- `GET /auth/passkeys` → `AuthApiResponse<AuthPasskeySummary[]>` (comment: ordered by last used; revoked devices excluded).
- `POST /auth/passkeys/invite` body `{}` → `AuthApiResponse<{ token, url, expiresAt, expiresInSeconds }>`.
- `DELETE /auth/passkeys` body `{ passkeyId }` → success envelope (void in service).
- `POST /auth/password` body `{ newPassword }` → success envelope (void in service).
- Related invite endpoints present in service but not used by the Profile page itself: `GET /auth/passkeys/invite/:token`, `POST /auth/passkeys/invite/:token/finish`.
- **Displayed fields:** user `id`, `fullName`, `email`, `role`, `organization.name/slug/plan/sizeProfile`, `lastLoginAt`, `createdAt`; passkey `id` (used for delete, not displayed), `deviceName` (fallback "Passkey"), `transports`, `lastUsedAt`, `createdAt`; invite `url` (QR), `expiresInSeconds` (countdown); token/expiresAt not displayed. Not displayed from `/auth/me`: `permissions`, `organizationId`, `uiPreferences`, slot fields not returned.

#### J. Settings

- No persisted page preferences or URL state. Form state (`name`, `pwd`, `showPwd`), timers, invite, delete target, and modals are local component state and reset on unmount/reload.
- Password input is cleared after successful save; show-password resets to hidden.
- Profile name is mirrored to `authStore.user.fullName` after save (affects app shell display).
- Online presence/polling while the QR modal is open stops when the modal closes or component unmounts.

#### K. Conditional and Hidden Functionality

- **Load error body** only when `error && !me`; stale profile remains if a later Refresh fails.
- **Unsaved changes badge** only when name is dirty and not loading; **Discard** only when dirty; name rule uses trimmed comparison and trimmed validation, while the input enforces maxLength 100.
- **Save changes** disabled when not dirty or client name error exists (role/other users' profiles are not editable here; only self).
- **Email field** always disabled/read-only.
- **One-device warning** appears only when exactly one passkey exists; Remove button disabled whenever `passkeys.length <= 1` (including zero, though zero shows EmptyState).
- **Add device button** disabled during initial loading only (not during Refresh/other operations; the Refresh button itself is disabled during `inviteLoading`).
- **QR modal states** depend on loading/invite/error/timeLeft; regenerate button style switches at expiry; QR remains visible after expiry with expired label.
- **Passkey polling** is active only while modal is open and invite exists; stops on close/unmount; ignores errors; triggers when list length exceeds the baseline captured at effect start.
- **Account info** shows raw plan/size values with fallback `—`; loading skeletons cover the card while initial loading or `me` missing.
- **Password validation** only reports an error when a value is typed; Save disabled when empty. Server error inline + toast; server field error cleared on edit.
- **Role badge colors** for known roles; unknown roles fall back slate.

#### L. States

| State                          | Where                              | Behavior                                                                                                                                                                                                           |
| ------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Initial load                   | Whole page                         | Header Refresh disabled; avatar shows User icon; profile name/email and stats show skeletons; personal fields show 2 skeletons; devices show 2 skeleton rows + count badge hidden; account info shows 4 skeletons. |
| Load error, no data            | Body                               | Card with ErrorState + Retry; toast error with hardcoded title "Failed to load profile" + described message.                                                                                                       |
| Load error, existing data      | Body                               | Existing profile stays visible; error toast only.                                                                                                                                                                  |
| Name dirty                     | Personal details                   | Amber unsaved badge; Discard appears; Save enabled if valid.                                                                                                                                                       |
| Name invalid                   | Name field                         | Inline localized validation error; Save disabled.                                                                                                                                                                  |
| Name saved                     | Profile card + app shell           | Name reflected in card; auth store updated; success toast.                                                                                                                                                         |
| Save name fails                | Name field + toast                 | Inline server field error if present; error toast with localized title + described message.                                                                                                                        |
| Single device                  | Devices card                       | Lock one-device warning; Remove disabled; tooltip explains rule.                                                                                                                                                   |
| No devices                     | Devices card                       | Fingerprint EmptyState with title/description; header Add device still available.                                                                                                                                  |
| Deleting device                | Delete modal                       | Remove device button loading; Cancel disabled; modal cannot be closed.                                                                                                                                             |
| Device not found during delete | Delete modal closes + list refresh | Error toast with described message; list re-fetched.                                                                                                                                                               |
| QR modal loading               | Add device modal                   | Skeleton + hardcoded "Generating QR code…".                                                                                                                                                                        |
| QR invite error                | Add device modal                   | Rose alert with described error; modal remains open; Close available.                                                                                                                                              |
| QR invite active               | Add device modal                   | Backend URL QR, MM:SS countdown (amber under 60 s), 3 instruction steps, ghost Generate new QR; polls list every 3 s.                                                                                              |
| QR expired                     | Add device modal                   | Countdown replaced by "Invitation expired" rose label; primary Generate new QR; QR still rendered; polling continues until closed.                                                                                 |
| New device registered via QR   | Modal closes + list updated        | Toast with hardcoded English "New device registered successfully!"; modal/timer cleared.                                                                                                                           |
| Password empty                 | Password card                      | Save disabled; no validation error shown.                                                                                                                                                                          |
| Password invalid               | Password card                      | Inline localized validation message; Save disabled.                                                                                                                                                                |
| Password saved                 | Password card                      | Field cleared; password hidden; success toast.                                                                                                                                                                     |
| Password save fails            | Password card + toast              | Inline `newPassword` field error if present; localized error toast + described message.                                                                                                                            |

#### M. Common Questions (FAQ)

**Q: How do I change my display name?**
A: Edit the Full name field in Personal details and click **Save changes**. The name is trimmed; it must be 2–100 characters. Saving sends only `fullName` to `PATCH /auth/profile`, updates the page and the app shell name immediately (auth store), and shows "Profile updated". **Discard** appears once you change it and restores the saved name.

**Q: Can I change my email address here?**
A: No. The Email field is disabled/read-only and the hint says "Email can't be changed." There is no email edit UI on this page.

**Q: How do I add another device for passkey sign-in?**
A: Click **Add device** in the Your devices card. The page requests a QR invitation from the backend and shows a QR code encoding the backend-generated URL, with a countdown. Scan it with the new device's camera and follow the three on-screen steps. While the modal is open, the page polls the passkey list every 3 seconds; when a new device appears, it closes the modal, updates the list, and shows a success toast. Use **Generate new QR** to request a fresh invitation (especially after the countdown expires).

**Q: The QR code expired. What now?**
A: When the countdown reaches 00:00, the modal shows "Invitation expired" in rose and the button changes to a primary **Generate new QR**. Clicking it requests a fresh invite and restarts the countdown. The old QR remains displayed until replaced/closed.

**Q: Can I remove a device? What if it's my only device?**
A: Click **Remove** on a device row and confirm in the modal. The request sends the row's passkey ID to `DELETE /auth/passkeys`. You cannot remove the last remaining device: when only one passkey exists, a warning note appears and the Remove button is disabled with the tooltip "At least one device must remain". If the backend reports the device is already gone ("Passkey not found"), the modal closes, an error toast appears, and the list refreshes.

**Q: Which device name and icon are shown?**
A: The `deviceName` from the backend, or "Passkey" if missing. The icon is a phone for names matching iPhone/iPad/Android/phone or credentials with the `hybrid` transport, otherwise a laptop. Transport values returned by the backend are shown as small badges.

**Q: How does the automatic device detection work while the QR modal is open?**
A: Every 3 seconds the page calls `GET /auth/passkeys`. If the count is greater than the count when polling started, it updates the list, shows the success toast, and closes the modal. Polling failures are ignored; polling runs until the modal is closed, even after the countdown reaches zero.

**Q: Is the backup password used to log in?**
A: No, per the page's notice: sign-in is biometric only and the backup password is expressly "only" a backup and "does not let anyone in". It still must meet 8–128 characters with lowercase, uppercase, and numeric characters. Successful save clears the field and shows "Backup password saved". There is no password login route in `authService.ts` (only register/login passkey endpoints plus `POST /auth/password`).

**Q: What does Account info show?**
A: Read-only keys: Company name, Slug, Plan badge, Size (`sizeProfile`), Role, and User ID. Plan and size are raw values from the backend or "—" when absent. Organization details can be edited on the Organization page by Owners/Admins, not here.

**Q: Why do some error messages appear in English even in Arabic?**
A: The WebAuthn/backend error translator (`describePasskeyError`), several toast titles/messages ("Failed to load profile", "Could not refresh devices", "New device registered successfully!", "Generating QR code…"), and the password visibility aria-labels are hardcoded English in the source and do not go through i18next.

**Q: Why did my unsaved name edit disappear when I clicked Refresh?**
A: Refresh calls `GET /auth/me` and overwrites the name input with the server's current `fullName` on success; it is not dirty-guarded in the UI.

**Q: What happens if I have zero devices?**
A: The devices card shows the "No devices yet" EmptyState. The page still lets you click **Add device** to generate a QR invitation; removal is only possible when more than one device exists.

#### N. Common Errors and Troubleshooting

| Error / situation                           | Cause                                                                                                                                            | What the user sees                                                                              | Recovery                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Profile fails to load                       | `GET /auth/me` rejects                                                                                                                           | If no data: ErrorState + Retry; toast "Failed to load profile" + described message              | Retry/Refresh.                                                                                               |
| Refresh fails after load                    | `GET /auth/me` rejects with existing `me`                                                                                                        | Stale page data + toast                                                                         | Refresh again.                                                                                               |
| Name too short/long                         | Trimmed length <2 or >100                                                                                                                        | Localized inline message; Save disabled                                                         | Adjust name.                                                                                                 |
| Name update rejected                        | `PATCH /auth/profile` error                                                                                                                      | Inline `fullName` server error (if field error) + localized error toast with described message  | Fix/retry.                                                                                                   |
| Passkey invite request fails                | `POST /auth/passkeys/invite` rejects                                                                                                             | Rose error box inside Add device modal with described message                                   | Close modal and try Add device again; described errors include expired/invalid/validation etc.               |
| QR not working / expired                    | Countdown reached 0 or invitation invalid                                                                                                        | "Invitation expired" label; QR remains shown                                                    | Click Generate new QR (primary when expired).                                                                |
| New device doesn't appear automatically     | Registration not completed / polling request fails silently / count unchanged                                                                    | Modal remains with QR and countdown                                                             | Complete registration on new device; regenerate QR; close/reopen; poll only detects increased passkey count. |
| Remove last device                          | UI disables Remove (`passkeys.length <= 1`); backend also rejects (mapped "Cannot revoke your last passkey" → "At least one device must remain") | Disabled button + tooltip; if forced, error toast/message                                       | Keep at least one device; add another first.                                                                 |
| Remove fails                                | `DELETE /auth/passkeys` rejects                                                                                                                  | Inline rose alert in delete modal with described error                                          | Retry or Cancel.                                                                                             |
| Device already deleted                      | Backend returns "Passkey not found"                                                                                                              | Modal closes, error toast "The device was already deleted"-style mapped message, list refreshed | None; list updated.                                                                                          |
| Refresh list fails after add/delete         | `GET /auth/passkeys` rejects                                                                                                                     | Toast with hardcoded title "Could not refresh devices" + described message; old list kept       | Reload page/Refresh.                                                                                         |
| Password invalid                            | Missing length/case/number                                                                                                                       | Localized inline validation per first failing rule; Save disabled                               | Meet 8–128 with lower/upper/digit.                                                                           |
| Password save fails                         | `POST /auth/password` rejects                                                                                                                    | Inline `newPassword` error if mapped + localized toast with described message                   | Adjust/retry.                                                                                                |
| Password show/hide toggle labels in English | Hardcoded aria-labels                                                                                                                            | Screen reader reads "Show password"/"Hide password" regardless of locale                        | Documented localization gap.                                                                                 |
| Device name missing                         | Backend omits `deviceName`                                                                                                                       | Row shows "Passkey"                                                                             | Set a device name during registration if backend supports it (not inspected).                                |
| Unknown backend error text                  | `describePasskeyError` only rewrites known substrings and browser names                                                                          | Raw backend message shown (possibly Arabic/other)                                               | Use message to troubleshoot or contact admin.                                                                |

#### O. Related Pages

- **Organization (`/organization`, Page 12)** — displays the company profile, name/slug (editable by OWNER/ADMIN), plan and size that also appear read-only in Profile's stats/Account info.
- **Sign-in / Add-this-device invitation flow** — the QR URL opens the public passkey invitation flow (`GET /auth/passkeys/invite/:token`, `POST /auth/passkeys/invite/:token/finish` exist in `authService.ts`); its UI is separate and was not inspected.
- **Notifications (`/notifications`, Page 11)** — app-wide `SYSTEM` notifications may reference account/device changes (not verified).
- **Team (`/team`, Page 10)** — separate member management; Profile only edits the signed-in user's own name and devices.

#### P. Implementation Notes and Confidence

- **Verified:** Full `ProfilePage.tsx`, relevant parts of `authService.ts` (types and all six functions used by the page plus invite endpoints), `formatDateTime`/`timeAgo` imports, `apiError.parseApiError` usage, `authStore` update of `user.fullName`, and full `en/ar profile.json` plus `auth.addDevice` strings; all endpoints, validation rules, modal flows, polling behavior, error mappings, and labels described above.
- **Verified nuances / discrepancies:**
  - **Hardcoded English strings:** `describePasskeyError` browser/backend mappings; load failure toast title `"Failed to load profile"`; passkey refresh failure title `"Could not refresh devices"`; QR loading text `"Generating QR code…"`; new-device polling success toast `"New device registered successfully!"`; password eye `aria-label` `"Show password"` / `"Hide password"`; device name/description fallback `"Passkey"`.
  - **Single request load:** Profile no longer calls `GET /auth/passkeys` on mount; it relies on `passkeys` embedded in `GET /auth/me`, then uses `GET /auth/passkeys` only after delete or during polling.
  - **Refresh overwrites unsaved name** because `load()` resets `name` to server `fullName` on success.
  - **Name validation is on trimmed value**, but the input maxLength is 100 and `nameDirty` compares trimmed value; adding only spaces is not dirty. Save is disabled by client name error, not server field error; `saveName` guards client error only.
  - **Remove button gating:** disabled when `passkeys.length <= 1`; the one-device warning text displays only when exactly 1.
  - **Delete uses row `id`** in body `{passkeyId}` (not credentialId); `DELETE` is sent with request body via axios `data`.
  - **"Passkey not found" handling checks raw parsed backend message**; if error message is localized or uses a code only, it falls through to inline modal error instead. The mapped display message for other `describePasskeyError` strings may still differ from raw check.
  - **Invite token/expiresAt unused;** only `url` and `expiresInSeconds` are displayed. QR is generated client-side from backend URL by `react-qr-code`.
  - **Polling baseline:** effect depends on `passkeys.length`, `addOpen`, `invite`; baseline resets if passkeys length changes. Polling interval is independent of countdown and keeps running after expiry while modal open.
  - **Countdown timer** decrements locally once per second from backend `expiresInSeconds`; closing modal or unmount clears interval (unmount cleanup for `timerRef` is not separately shown beyond `closeAdd`; effect polling cleanup clears poll interval). Countdown completion does not automatically request a new invite or close modal.
  - **Generate new QR while active** is allowed (ghost style) and calls `openAdd()` (resets invite/ error/ timer; old invite state cleared; polling effect restarts when new invite set).
  - **Password client validation** checks in fixed order (min → max → lowercase → uppercase → number) and reports only the first failing rule; `pwdError` returns undefined for empty string, and Save is disabled when empty.
  - **No password confirmation field**, no current-password field; single value posted to `POST /auth/password`.
  - **Role/plan/size/transports** are rendered as raw backend strings, not localized or prettified.
  - **`createdAt` on passkey** is optional in the type; row calls `formatDateTime` without explicit fallback check (formatter handles null/undefined inputs).
  - **Account info during loading/error:** if no `me`, skeletons only appear while loading; on error with no data the whole body is ErrorState.
- **Partially Verified:** Backend enforcement of invitation expiry/single-use, last-passkey deletion rule, soft-delete behavior, auth/me embedded passkeys ordering and shape, password format rules beyond frontend (backend errors/field mapping), public invite acceptance page behavior, and whether the backend emits notifications on device changes. No backend files were inspected.
- **Screenshot note:** No screenshot was supplied for Profile; layout/visual claims are source-derived from Tailwind classes and kit components.

---

### Page 14 — Behavior / السلوك (Behavior Analytics / تحليلات السلوك)

#### A. Purpose

The Behavior Analytics page shows per-server visitor telemetry collected by the behavior-tracking script: tracking status/verification, the installable script snippet and active policy configuration, summary KPIs, a daily traffic trend chart, page-level analytics (popular, longest dwell, exit pages), user navigation flows (Sankey-style diagram + table), and aggregated click/rage-click analytics. Users can switch server, set a date range/preset, filter by path, limit Top N, sort each dataset, copy the snippet/script URL, and (with `behavior:manage`) rotate the tracking ID. It is gated by permissions: `behavior:view` for the page, `behavior:snippet` for snippet/policy visibility, and `behavior:manage` for tracking-ID rotation.

#### B. Page Location

- **Root component:** `frontend/src/pages/BehaviorAnalyticsPage.tsx` (route `/behavior`; sidebar/Command Palette entry "Behavior / السلوك" shown only to users with access; route wrapped in `RequirePermission` for `behavior:view`).
- **Dedicated folder `frontend/src/pages/behavior/`:**
  - `useBehaviorData.ts` — data hook, filter defaults/UTC date helper, section states, rotate logic.
  - `TrackingManagementPanel.tsx` — verification status, policy badge/banner, snippet/config panel, rotate confirmation modal.
  - `BehaviorSummaryKpis.tsx` — 8 KPI StatCards + `formatDurationMs` helper.
  - `BehaviorTrendChart.tsx` — Recharts AreaChart with metric selector and sort toggle.
  - `BehaviorPagesPanel.tsx` — tabs Popular / Longest Dwell / Exit, tables and horizontal bar charts.
  - `BehaviorFlowsPanel.tsx` — SVG Sankey-style transition diagram + companion table.
  - `BehaviorClicksPanel.tsx` — aggregated click/rage-click bar chart + table.
- **Directly imported frontend modules:** `frontend/src/services/behaviorService.ts` (all eight API calls + types), `frontend/src/services/policiesService.ts` (`BehaviorSnippetData` type re-export), `frontend/src/services/serversService.ts` (`listServers`, `Server`), `frontend/src/services/apiError.ts` (`parseApiError`), `frontend/src/store/authStore.ts` (`selectHasPermission`), `frontend/src/hooks/useDebounce.ts` (called with 350 ms), `frontend/src/utils/format.ts` (`cn`, `formatNumber`, `timeAgo`), `frontend/src/components/ui/Toast.tsx`, shared kit (`Badge`, `Button`, `Card`, `EmptyState`, `ErrorState`, `Modal`, `PageHeader`, `PageShell`, `SelectInput`, `Skeleton`, `StatCard`, `TextInput`), `recharts` (`AreaChart`, `Area`, `BarChart`, `Bar`, `CartesianGrid`, `ResponsiveContainer`, `Tooltip`, `XAxis`, `YAxis`), `frontend/src/locales/en/behavior.json`, `frontend/src/locales/ar/behavior.json`.
- **Screenshots:** supplied screenshots image-8 and image-9 (Arabic RTL) correspond to this page; visual layout matches the source structure below, while interactions/states are documented from source.

#### C. Layout and Visual Structure

1. **Page header** — Activity icon, title "Behavior Analytics / تحليلات السلوك", subtitle "Visitor telemetry, page engagement, navigation flows, and click interactions per server. / تتبع سلوك الزوار، تفاعل الصفحات، مسارات التنقل، والنقرات لكل سيرفر."; actions (right): selected-server chip (domain monospace + status Badge) when selected; server `SelectInput` (width 52); ghost **Refresh** button with RefreshCw.
2. **No-access view:** if `!canView`, only a header (title + Activity icon, no subtitle/actions) and a Card with Lock EmptyState "You don't have permission to view Behavior Analytics / ليس لديك صلاحية لعرض تحليلات السلوك" + "Ask an Owner or Admin to grant the behavior:view permission. / اطلب من المالك أو المدير منحك صلاحية behavior:view."
3. **Server gate states:** while servers load → full-width `h-40` skeleton; servers fetch error → Card with ErrorState; no servers → Card with EmptyState + "Go to Servers / الانتقال إلى السيرفرات" button linking to `/servers`. Only when servers exist does the rest render.
4. **Shared filter bar** (Card p-4):
   - Left: segmented preset buttons (Last 7 Days / Last 30 Days / Last 90 Days / Custom Range); when preset `custom`, two native date inputs (`type="date"`) with Calendar icon and `→` between.
   - Right: path filter TextInput (Search icon, dir ltr, width 52), Top-N limit `SelectInput` (width 28; 10/20/50/100), ghost small **Reset** button (RotateCcw).
   - Date validation error line in rose below the row when present.
5. **Data sections stacked vertically:**
   1. Tracking Management card (accent) — status/policy badges, tracking ID/last-seen, actions, optional disabled-policy banner, collapsible snippet/config area.
   2. KPI grid (2 columns mobile, 4 columns large) with a UTC period line above when data exists.
   3. Traffic Trend card (accent) with metric pills and sort toggle, AreaChart (or skeleton/error/empty).
   4. Pages Analytics card (accent) with three tabs and sort controls, table/charts.
   5. User Navigation Flow card (accent) with sort toggle and 2-column diagram + table.
   6. User Interactions card (accent) with sort selects and 2-column bar chart + table.

#### D. Sections

##### D.1 Permissions and Server Loading

- Permission selectors from `authStore.selectHasPermission`: `canView` (`behavior:view`), `canSnippet` (`behavior:snippet`), `canManage` (`behavior:manage`). `!canView` renders the no-access view described in C.
- Server list fetched once on mount: `listServers({ limit: 100, sortBy: 'domain', sortOrder: 'asc' })` with an `active` guard. On success stores `res.data`, auto-selects the first server if none selected (`setServerId(prev => prev || res.data[0].id)`), clears serversError. On failure stores `parseApiError(err).message` in `serversError`. `finally` clears `serversLoading`.
- Server-fetch ErrorState Retry calls `window.location.reload()` (full page reload), not a targeted refetch.
- Server selector options are server domains (or a single "No servers / لا توجد سيرفرات" option when empty/loading); disabled when `serversLoading || servers.length === 0`. Changing it triggers the data hook to reset all sections to loading and refetch the new server's data.
- Selected-server header chip shows `selectedServer.domain` (dir ltr, monospace) and status badge using `STATUS_TONE`: ONLINE emerald, DEGRADED amber, OFFLINE rose, PENDING slate, MAINTENANCE indigo, unknown slate; status text is the raw enum.
- Header Refresh disabled when `!serverId || loadingAny`; `loadingAny` = loading of summary, trend, pages, flows, or clicks (verification/snippet loading are not included). Clicking calls `reloadAll()` (increments a tick to refetch all sections).

##### D.2 Shared Filters and Date Validation

- Default filter state (`defaultBehaviorFilters()`): `startDate = utcDateOffset(-29)`, `endDate = utcDateOffset(0)`, `path = ''`, `limit = 20`, `pagesSortBy = 'pageViews'`, `pagesSortOrder = 'desc'`, `clicksSortBy = 'clickCount'`, `clicksSortOrder = 'desc'`, `flowsSortOrder = 'desc'`, `trendSortOrder = 'asc'`. Default preset = `30d`.
- `utcDateOffset(n)` builds today's UTC date at midnight plus `n` days and returns `YYYY-MM-DD`.
- Presets:
  - `7d`: start = offset −6, end = offset 0 (7 inclusive UTC days), label "Last 7 Days / آخر 7 أيام".
  - `30d`: offset −29 to 0, "Last 30 Days / آخر 30 يوماً".
  - `90d`: offset −89 to 0, "Last 90 Days / آخر 90 يوماً".
  - `custom` ("Custom Range / فترة مخصصة"): does not change dates; reveals start/end date inputs.
- Date validation (`diffDaysUtc`, parsed as UTC midnight, rounded day difference):
  - If either date is empty → no error (only provided date is sent).
  - Invalid parse → "Invalid UTC date range. / نطاق التاريخ غير صالح."
  - End before start (`diff < 0`) → "End date must be on or after start date. / تاريخ النهاية يجب أن يكون بعد أو يساوي تاريخ البداية."
  - More than 90 days difference (`diff > 90`) → "Maximum allowed range is 90 days difference. / الحد الأقصى للنطاق هو 90 يوماً فرق." (exactly 90 is allowed; the 90d preset is 89 difference).
  - **Important behavior:** when `dateError` exists, `effectiveFilters` blanks both `startDate` and `endDate` before calling `useBehaviorData`; data is still fetched **without** date filters while the error remains visible and the preset/date inputs stay as entered.
- Path filter: local `pathInput` debounced 350 ms (`useDebounce(pathInput, 350)`); effect syncs the debounced value into `filters.path` only when changed. The service trims and omits blank path; every change refetches all 7 endpoints (verification/snippet ignore date/path/limit but are re-requested).
- Limit select: options 10/20/50/100 labeled "Top {{n}} / أعلى {{n}}"; parsing falls back to 20 for invalid/empty values.
- **Reset** sets preset `30d`, clears `pathInput`, and restores `defaultBehaviorFilters()` (dates, path, limit 20, all sort options). It does not change the selected server.
- Every sort control change updates filters and triggers a full refetch of all 7 requests.

##### D.3 Data Hook (`useBehaviorData`)

- Section state shape: `{ data: T | null; loading: boolean; error: string | null; code?: string; status?: number }`; initial states are empty with `loading: false`.
- On mount serverId empty / `!canView`: all sections are reset to empty non-loading and no requests are made.
- When server or filters (dates, path, limit, pages sort, clicks sort, flows sort, trend sort) or `tick` changes:
  - Bumps a request counter (`reqRef`); stale responses are ignored.
  - Immediately resets every section to loading (data cleared) to avoid showing numbers for a previous server/period: verification loading `true`; snippet loading `perms.canSnippet`; summary/trend/pages/flows/clicks loading `true`.
  - Base query: `{ startDate: filters.startDate || undefined, endDate: filters.endDate || undefined, path: filters.path || undefined, limit: filters.limit }`.
  - Fires `Promise.allSettled` with 7 requests:
    1. `GET /behavior/servers/:serverId/verification` (no query params)
    2. `GET /behavior/servers/:serverId/snippet` (only when `canSnippet`; otherwise resolved `null`) (no query params)
    3. `GET /behavior/servers/:serverId/summary` with base
    4. `GET /behavior/servers/:serverId/trend` with base + `sortBy=day` + `trendSortOrder`
    5. `GET /behavior/servers/:serverId/pages` with base + `pagesSortBy` + `pagesSortOrder`
    6. `GET /behavior/servers/:serverId/flows` with base + `sortBy=transitionCount` + `flowsSortOrder`
    7. `GET /behavior/servers/:serverId/clicks` with base + `clicksSortBy` + `clicksSortOrder`
  - Fulfilled sections set `{ data, loading:false, error:null }`; rejected sections set `data:null`, `loading:false`, `error: parsed.message`, plus `code`/`status` from `parseApiError`.
  - Section errors are independent; a failure in one section does not prevent others from displaying.
- `retrySnippet()`: only for `canSnippet` + serverId; sets snippet loading with error cleared and calls snippet endpoint directly; used by the snippet ErrorState Retry.
- `rotateTrackingId()`: throws hardcoded `new Error('No server selected')` if no serverId; calls `POST /behavior/servers/:serverId/rotate-tracking-id`; on success optimistically updates `verification.trackingId` if verification data exists, then refetches verification and (if `canSnippet`) snippet via `Promise.allSettled`. Only fulfilled refreshes update state; refresh failures are silent (stale/optimistic values remain). Returns the rotate result for the toast. If `canSnippet` is false, snippet remains unfetched; if snippet fetch fails, its old data is not updated with the new ID. Does not update summary/trend/pages/flows/clicks.

##### D.4 Tracking Management Panel

- Card accent with Activity icon and title "Tracking Management / إدارة التتبع".
- **Status badges:**
  - Verification state badge when verification data exists: `RECEIVING_DATA` emerald "Receiving Data / يستقبل البيانات"; `LOADED_NO_DATA` amber "Loaded (No Data) / محمّل بدون بيانات"; `NOT_LOADED` slate "No Data Yet / لا توجد بيانات بعد".
  - Policy badge when snippet data exists (`canSnippet` only): enabled → emerald "Policy: Enabled / السياسة: مفعّل"; disabled → amber "Policy: Disabled / السياسة: معطّل".
- **Verification line area:**
  - Loading: skeleton `h-4 w-64`.
  - Error: rose text with verification error message; a small ghost **Retry** button (common `actions.retry`, default "Retry") appears in the action row and calls `onRetryVerification` = `reloadAll()`.
  - Data: "Tracking ID: `v.trackingId`" (cyan monospace, dir ltr) and "Last data received: `timeAgo(behaviorLastSeenAt)`" or "Never / لم يُرصد بعد"; when `v.state === 'NOT_LOADED' && !v.scriptLoadSignalSupported`, an Info note says "No data received yet (script load cannot be independently confirmed). / لم تصل بيانات بعد (لا يتوفر تأكيد مستقل لتحميل السكريبت)."
- **Action buttons:**
  - Retry (only when verification.error) → reloadAll.
  - **Rotate Tracking ID / تدوير Tracking ID** (outline small, RotateCcw) only when `canManage && v`; opens confirmation modal.
  - **Tracking Snippet / Hide Snippet** ("كود التتبع" / "إخفاء الكود", primary small, Code2 + ChevronDown/Up) only when `canSnippet`; toggles the snippet panel locally.
- **Disabled-policy banner** (only when `sn` exists and `!sn.enabled`; therefore only visible to users with `canSnippet`): amber box with ShieldAlert, "Behavior Tracking is currently disabled in your organization Policy. Analytics will remain empty until enabled. / تتبع السلوك معطّل حالياً في سياسات المؤسسة. لن تصل بيانات حتى يتم تفعيله." plus link "Enable in Policies / التفعيل من السياسات →" to `/policies`.
- **Snippet panel** (only rendered when `canSnippet && snippetOpen`):
  - While loading with no data: `h-40` skeleton.
  - Error with no data: `ErrorState`; if `snippet.status === 503`, displays localized "Tracking script service is unavailable (BEHAVIOR_TRACKER_SCRIPT_URL is not configured). / خدمة توليد السكريبت غير متاحة حالياً (BEHAVIOR_TRACKER_SCRIPT_URL غير مضبوط)." else raw error message; Retry calls `retrySnippet`.
  - Data with `enabled === false`: info box "Enable Behavior Tracking in Policies before installing or activating the snippet. / قم بتفعيل تتبع السلوك من صفحة السياسات قبل تثبيت الكود." (no snippet shown).
  - Data with `enabled === true`: grid 3 columns on large screens:
    - Left 2 columns: "HTML Script Snippet / كود HTML للتثبيت" heading + **Copy Snippet / نسخ الكود** outline small button (switches to Check icon + "Copied / تم النسخ" for 2.2 s); `<pre dir="ltr">` with `sn.snippet` in emerald mono; "Script URL / رابط السكريبت" row with truncated monospace `sn.scriptUrl` and an icon copy button (`title` "Copy URL / نسخ الرابط", Check icon for 2.2 s); optional "Installation Instructions / تعليمات التثبيت" ordered list from `sn.instructions` when non-empty.
    - Right column: "Active Policy Config / إعدادات التتبع النشطة" definition list: Setup Mode (`setupMode`, raw), Sample Rate (`{sampleRate}%`), Collect Mouse (Yes/No), Require Consent (Yes/No), Use sendBeacon (Yes/No), Excluded Paths (chips or "—"). `config.trackingId`/`config.domain` are not shown in this card.
  - Copy handler (`copyText`): `navigator.clipboard.writeText(text)`; success sets `copied` to `'snippet'| 'url'` and toasts "Copied to clipboard / تم النسخ إلى الحافظة"; failure toasts "Failed to copy / فشل النسخ"; 2200 ms timeout clears the copied indicator. Only one copied indicator at a time.
- **Rotate modal:** amber tone, AlertTriangle icon, title "Rotate Tracking ID? / تدوير معرف التتبع؟", description "Rotating the Tracking ID will immediately stop older installed snippets from sending accepted telemetry. You will need to update the script on your website. / تدوير Tracking ID سيؤدي فوراً إلى توقف الأكواد القديمة عن إرسال بيانات مقبولة. ستحتاج إلى تحديث الكود في موقعك." Footer **Cancel / إلغاء** ghost (disabled while rotating) and **Rotate Tracking ID** danger (loading while rotating; modal close ignored while rotating). On confirm: sets rotating; calls `onRotate()`; success closes modal, **opens the snippet panel** (`setSnippetOpen(true)`), and toasts success title "Tracking ID rotated / تم تدوير Tracking ID" + description "New Tracking ID: {{id}}. Update the installed script on your site. / المعرف الجديد: {{id}}. يرجى تحديث الكود المثبت في موقعك."; failure toasts error "Failed to rotate Tracking ID / فشل تدوير Tracking ID" + `parseApiError(err).message` and keeps modal open; rotating cleared in `finally`.

##### D.5 Summary KPIs

- If section error with no data → Card containing ErrorState (message + Retry = reloadAll).
- When data exists, a small line above the grid shows "UTC Period: {start} → {end} ({days} days) / الفترة (UTC): ...".
- 8 `StatCard`s in a `grid-cols-2 lg:grid-cols-4` with staggered delays:
  1. **Total Visits / إجمالي الزيارات** — `formatNumber(visitCount)` (Users, cyan).
  2. **Page Views / مشاهدات الصفحات** — `formatNumber(pageViewCount)` (Eye, emerald).
  3. **Daily Unique Visitors Sum / مجموع الزوار الفريدين يومياً** — `formatNumber(sumOfDailyUniqueVisitors)`, hint "Sum of daily unique visitors across days / مجموع الزوار الفريدين لكل يوم على حدة" (Users, indigo). Explicitly displayed as a sum of daily uniques, not a single period deduplicated count.
  4. **Avg Session Duration / متوسط مدة الجلسة** — `formatDurationMs(avgSessionDurationMs)`, hint "{count} timed sessions / {count} جلسة مقاسة" from `sessionDurationCount` (Clock, cyan).
  5. **Bounce Rate / معدل الارتداد** — `bounceRatePercent.toFixed(1)%`, hint "{count} bounced visits / {count} زيارة مرتدة" from `bounceCount` (LogOut, amber).
  6. **Returning Visits / الزيارات العائدة** — `formatNumber(returningVisitCount)` (Repeat, emerald).
  7. **Returning Visit Rate / نسبة الزيارات العائدة** — `returningVisitPercent.toFixed(1)%` (Repeat, indigo).
  8. **Total Session Duration / إجمالي مدة الجلسات** — `formatDurationMs(totalSessionDurationMs)` (Timer, slate).
- Loading is delegated to `StatCard loading` skeletons; null data renders "—" (formatNumber) or "—" for durations/percent. `returningVisitorPercent` (nullable) and `returningVisitorPercentSupported` are present in the response type but intentionally not displayed (file comment).
- `formatDurationMs(ms)`: null/undefined/non-finite → "—"; rounds to seconds; `< 60` → `"Ns"`; `< 60 min` → `"Mm SSs"` (zero-padded seconds); otherwise `"Hh Mm"`.
- `formatNumber` (format.ts): null/undefined → "—"; ≥1,000,000 → one-decimal "M"; ≥1,000 → one-decimal "K"; otherwise locale-formatted integer.

##### D.6 Traffic Trend Card

- Header: TrendingUp icon, title "Traffic Trend / اتجاه الزيارات اليومي", subtitle "Daily visitor and engagement telemetry / مؤشرات الزيارات والتفاعل بمرور الوقت".
- **Metric pills** (local state, default `visitCount`; do not refetch):
  - Visits / الزيارات (`visitCount`, `#0E7490`)
  - Page Views / المشاهدات (`pageViewCount`, `#0E7490`)
  - Unique Visitors / الزوار الفريدون (`uniqueVisitorCount`, `#818cf8`)
  - Bounce Rate % / معدل الارتداد % (`bounceRatePercent`, `#FDE293`)
  - Returning Visits / الزيارات العائدة (`returningVisitCount`, `#0E7490`)
  - Avg Duration / متوسط المدة (`avgSessionDurationMs`, `#F6AEA9`)
- **Sort toggle:** ghost small ArrowDownUp showing the current order: `trendSortOrder === 'asc'` → "Oldest first / الأقدم أولاً", else "Newest first / الأحدث أولاً"; clicking toggles asc/desc and refetches trend (and all sections) with `sortBy=day`. Default asc.
- States (checks `!section.data` before showing error/empty): loading without data → `h-72` skeleton; error without data → ErrorState (Retry = reloadAll); data empty array → EmptyState TrendingUp with "No trend data in this period / لا توجد بيانات اتجاه في هذه الفترة" + "No daily behavior records were received for the selected filters. / لم يتم تسجيل بيانات يومية للفلاتر المحددة."
- Chart: Recharts `AreaChart` height 72 (h-72), data = trend points, x = `day`, area dataKey = selected metric, `type="monotone"`, stroke active color, gradient fill `zp-beh-trend` (0.32 → 0), `isAnimationActive={false}`, horizontal-only grid. Tooltip formatting: bounce rate → 2 decimals + `%`; avg duration → `formatDurationMs`; others → `formatNumber`; label localized metric name.
- Footnote: "Days with no recorded activity are omitted by the backend (not zero-filled). / الأيام التي لا تحتوي على نشاط لا تُرجع من السيرفر (بدون Zero-filling)." Chart plots only returned points.

##### D.7 Pages Analytics Card

- Header: FileText icon, title "Pages Analytics / تحليلات الصفحات", subtitle "Most visited, longest dwell, and top exit pages / الصفحات الأكثر زيارة، الأطول بقاءً، وصفحات الخروج".
- **Tabs** (local state default `popular`): Popular Pages / الأكثر زيارة (FileText); Longest Dwell / الأطول بقاءً (Clock); Exit Pages / صفحات الخروج (LogOut). Switching tabs does not refetch.
- **Sort controls:**
  - Popular tab: sort-by select (width 40) with 7 options `pageViews` → "Sort: Page Views / الترتيب: المشاهدات", `avgDwellMs` "Sort: Avg Dwell / الترتيب: متوسط البقاء", `maxDwellMs` "Sort: Max Dwell / الترتيب: أقصى بقاء", `exitCount` "Sort: Exit Count / الترتيب: عدد الخروج", `exitRate` "Sort: Exit Rate / الترتيب: نسبة الخروج", `avgScrollDepth` "Sort: Scroll Depth / الترتيب: عمق التمرير", `longPauseCount` "Sort: Long Pauses / الترتيب: التوقفات الطويلة"; order select (width 28) "Desc / تنازلي" / "Asc / تصاعدي".
  - Longest Dwell tab: no sort controls; displays note "Sorted by average dwell time (backend default). / مرتبة حسب متوسط وقت البقاء (الافتراضي من السيرفر)." The pages request still sends the current `pagesSortBy`/`pagesSortOrder` filter values.
  - Exit Pages tab: sort-by select (width 40) limited to `exitCount` and `exitRate`; displayed value is `sortBy === 'exitRate' ? 'exitRate' : 'exitCount'`. Nuance: if the current `pagesSortBy` is another option (e.g. from Popular tab), the select displays "exitCount" while the underlying filter state remains e.g. `pageViews` until the user changes it; no automatic state sync occurs on tab switch. There is no order select on Exit tab (uses existing `pagesSortOrder`).
- States: loading without data → `h-72` skeleton; error without data → ErrorState (Retry = reloadAll); otherwise tab content. Each tab's empty list shows EmptyState with the tab's icon, title "No page data in this period / لا توجد بيانات صفحات في هذه الفترة", description empty string.
- **Popular tab:** empty (`popularPages.length === 0`) → EmptyState; else horizontally scrollable table (`min-w-[780px]`) with columns:
  - Page Path (path, dir ltr, mono, truncate, title full)
  - Views (`formatNumber(pageViews)`, cyan)
  - Avg Dwell (`formatDurationMs(avgDwellMs)`)
  - Max Dwell (`formatDurationMs(maxDwellMs)`)
  - Entries (`formatNumber(entryCount)`, emerald)
  - Exits (`formatNumber(exitCount)`, amber)
  - Exit Rate (`exitRatePercent.toFixed(1)%`, white)
  - Scroll Depth (`avgScrollDepth.toFixed(1)%`)
  - Long Pauses (`formatNumber(longPauseCount)`, end-aligned)
  - Rows keyed by path; hover row background.
- **Longest Dwell tab:** empty (`longestDwellPages.length === 0`) → EmptyState; else dwell note + horizontal Recharts `BarChart` (height `h-64`) using `dwell.slice(0, 10)` (top 10 only): x-axis number formatted with `formatDurationMs`; y-axis category `path` width 160; Tooltip formats value via `formatDurationMs` with label Avg Dwell; Bar dataKey `avgDwellMs`, fill `#0E7490`, rounded end, no animation. No table for this tab.
- **Exit Pages tab:** empty (`exitPages.length === 0`) → EmptyState; else 2-column grid:
  - Left: horizontal BarChart (height `h-64`) using `exits.slice(0, 10)`: x-axis number with `%` unit; y-axis category `path` width 150; Tooltip percentage with one decimal + Exit Rate label; Bar dataKey `exitRatePercent`, fill `#F6AEA9`.
  - Right: scrollable table of all exit pages with columns Page Path, Exits, Views, Exit Rate (path dir ltr truncate title; exitCount amber; pageViews slate; exitRatePercent `toFixed(1)%` rose semibold, end-aligned).

##### D.8 User Navigation Flow Card

- Header: GitBranch icon tile, title "User Navigation Flow / مسارات تنقل المستخدمين", subtitle "Page-to-page visitor transitions / حركة الانتقال من صفحة إلى أخرى".
- **Sort toggle:** ghost small ArrowDownUp showing current order: `flowsSortOrder === 'desc'` → "Highest first / الأعلى أولاً", else "Lowest first / الأقل أولاً"; clicking toggles desc/asc and refetches (server query `sortBy=transitionCount` + order). Default desc.
- States: loading without data → `h-64` skeleton; error without data → ErrorState (Retry = reloadAll); empty array → EmptyState GitBranch title "No navigation flows recorded in this period / لا توجد مسارات تنقل مسجلة في هذه الفترة", description empty string.
- Content (2-column grid on large screens):
  - **Sankey-style SVG diagram** (left, dir ltr, dark background, horizontally scrollable, min-width 440 px): column headers Source Page / Destination Page. Uses `items.slice(0, 10)` (top 10 transitions). Unique sources and destinations preserve first-seen order. `maxCount = max(1, transitionCount)`, rows = max(#sources, #dests, 1), SVG height = max(220, rows × 44) with viewBox `0 0 600 height`.
    - Links: cubic Bézier from x=185 source y to x=415 destination y; stroke `#0E7490` (both hover and normal branches are the same color), opacity 0.5 normally / 0.12 for non-hovered when another link is hovered; stroke width `max(2, (transitionCount / maxCount) * 14)`. Mouse enter/leave sets `hoveredIdx`; `<title>` tooltip inside path shows `sourcePath → destinationPath: formatNumber(transitionCount)`.
    - Source/destination nodes: rounded rects 185×28 at x 0 and x 415; labels mono 11 px, truncated to 21 chars + "…" when longer than 22.
  - **Companion table** (right, max-height 80, vertical scroll): all flow items (not just top 10) with columns Source Page, arrow icon, Destination Page, Transitions (`formatNumber(transitionCount)`). Path cells dir ltr mono truncate with title tooltips. Hovering a table row sets `hoveredIdx`; indexes beyond the top-10 diagram slice do not correspond to any rendered path.
  - Hover state is shared between diagram and table; transient local state only.

##### D.9 User Interactions (Clicks) Card

- Header: amber MousePointerClick icon tile, title "User Interactions / تفاعلات المستخدمين", subtitle "Aggregated click and rage-click counts per element / إحصائيات النقرات والنقرات الغاضبة (Rage Clicks) المجمّعة لكل عنصر".
- **Sort controls:** sort-by select (width 40): "Sort: Total Clicks / الترتيب: إجمالي النقرات" (`clickCount`) or "Sort: Rage Clicks / الترتيب: Rage Clicks" (`rageClickCount`); order select (width 28): Desc/Asc. Defaults clickCount/desc; changes refetch with `clicksSortBy`/`clicksSortOrder`.
- States: loading without data → `h-64` skeleton; error without data → ErrorState (Retry = reloadAll); empty array → EmptyState MousePointerClick title "No click interactions recorded in this period / لا توجد تفاعلات نقر مسجلة في هذه الفترة", description empty string.
- Content (2-column grid on large screens):
  - **Bar chart** (left, h-72): data = `items.slice(0, 10)` with an added `displayLabel = "${elementLabel} (${path})"`; however, the chart's YAxis category `dataKey` is actually `elementLabel` (not `displayLabel`) — `displayLabel` is computed but unused. Two vertical-layout bars: `clickCount` (name Clicks / النقرات, fill `#0E7490`) and `rageClickCount` (name Rage Clicks, fill `#F6AEA9`), rounded ends, no animation; default Tooltip (no custom formatter) uses the bar names and raw numeric values.
  - **Table** (right, max-height 72, scroll): all items with columns Element Label (truncate max 160 with title), Page Path (dir ltr mono truncate max 140 with title), Clicks (`formatNumber`, cyan), Rage Clicks (`formatNumber`; when `> 0` shows Flame icon + rose semibold, otherwise slate and no icon, end-aligned).
- Comment notes the page intentionally shows aggregated counts only — no heatmap or session replay.

#### E. Buttons and Actions

| #   | Label (EN / AR)                                | Location                                | Purpose                   | Behavior / conditions                                                                               |
| --- | ---------------------------------------------- | --------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | **Refresh / تحديث**                            | Header                                  | Refetch all sections      | Disabled if no server or any of summary/trend/pages/flows/clicks loading; increments tick.          |
| 2   | Server SelectInput                             | Header                                  | Switch active server      | Disabled while servers load or list empty; auto-selects first server on load; triggers full reload. |
| 3   | Preset buttons (7d/30d/90d/custom)             | Filter bar                              | Set date range            | Fixed presets compute UTC dates relative to today; custom reveals two date inputs.                  |
| 4   | Start/End date inputs                          | Filter bar (custom)                     | Choose custom dates       | Native date inputs; invalid/reversed/>90 diff shows error and suppresses date params from queries.  |
| 5   | Path filter                                    | Filter bar                              | Filter by page path       | 350 ms debounce; sends trimmed path if non-empty; triggers refetch.                                 |
| 6   | Top N select                                   | Filter bar                              | Result limit              | Options Top 10/Top 20/Top 50/Top 100; triggers refetch.                                             |
| 7   | **Reset / إعادة ضبط**                          | Filter bar                              | Restore default filters   | Sets 30d preset, clears path, restores dates/limit 20/all sort defaults; keeps server.              |
| 8   | **Retry / إعادة المحاولة**                     | Verification error row                  | Refetch all sections      | Calls reloadAll; verification error shown as rose text, not ErrorState.                             |
| 9   | **Rotate Tracking ID / تدوير Tracking ID**     | Tracking panel actions                  | Open rotate confirmation  | Visible only with `behavior:manage` and verification data.                                          |
| 10  | Cancel / Confirm Rotate                        | Rotate modal                            | Abort / execute rotation  | Confirm shows loading; success opens snippet panel + toast; failure toast keeps modal.              |
| 11  | Tracking Snippet / Hide Snippet                | Tracking panel actions                  | Toggle snippet panel      | Visible only with `behavior:snippet`; local toggle with chevron.                                    |
| 12  | Copy Snippet / Copied                          | Snippet panel                           | Copy HTML snippet         | Clipboard API; success toast + 2.2 s check state; failure toast.                                    |
| 13  | Copy URL icon                                  | Snippet panel                           | Copy script URL           | Same clipboard flow; title localized; 2.2 s Check icon.                                             |
| 14  | **Enable in Policies / التفعيل من السياسات →** | Disabled-policy banner                  | Navigate to `/policies`   | Shown when snippet data exists and `enabled === false` (requires `behavior:snippet`).               |
| 15  | **Go to Servers / الانتقال إلى السيرفرات**     | No-servers empty state                  | Navigate to `/servers`    | Button inside Link.                                                                                 |
| 16  | Trend metric pills                             | Trend card                              | Switch displayed metric   | Local state only; no refetch.                                                                       |
| 17  | Trend sort toggle                              | Trend card                              | Toggle asc/desc by day    | Label shows current order; refetches with sortBy=day.                                               |
| 18  | Pages tabs                                     | Pages card                              | Switch Popular/Dwell/Exit | Local tab state only; no refetch.                                                                   |
| 19  | Pages sort/order selects                       | Pages card                              | Change pages sorting      | Visible on Popular (7 metrics + order) / Exit (2 metrics); changes trigger refetch.                 |
| 20  | Flows sort toggle                              | Flows card                              | Toggle transition order   | Label shows current order; refetches sortBy=transitionCount.                                        |
| 21  | Clicks sort/order selects                      | Clicks card                             | Sort clicks/rage clicks   | Changes trigger refetch.                                                                            |
| 22  | Section Retry buttons                          | Summary/Trend/Pages/Flows/Clicks errors | Retry failed section      | All call reloadAll (refetch all 7 endpoints); snippet error Retry calls snippet-only retry.         |

#### F. Forms and Modals

- **Filters** are inline controls in the shared filter bar (not a form submit; all changes reactively trigger fetches via state). Date inputs use native browser pickers.
- **One modal:** Rotate Tracking ID confirmation (amber tone, AlertTriangle, cancel + danger confirm, loading state, close blocked while rotating).
- Copy actions use browser clipboard + shared toasts; no other modals/drawers.
- Server selection and per-panel sort selects are inline `SelectInput`s.

#### G. Filters, Tabs, Dropdowns, and Controls

| Control      | Type               | Options / values                                              | Effect                                                                       |
| ------------ | ------------------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Server       | Select             | Server domains (limit 100, sorted by domain asc)              | Selects serverId; refetch all sections; resets previous data immediately.    |
| Date preset  | Segmented buttons  | 7d, 30d, 90d, custom                                          | Sets start/end UTC dates (or reveals custom inputs); triggers refetch.       |
| Custom dates | Native date inputs | Any `YYYY-MM-DD` pair                                         | Sent as startDate/endDate unless validation error; errors blank both params. |
| Path         | Text input         | Free text, dir ltr, debounced 350 ms                          | Sent as trimmed `path`; triggers refetch.                                    |
| Limit        | Select             | Top 10 / 20 / 50 / 100                                        | Sent as `limit`; triggers refetch.                                           |
| Trend metric | Pills              | 6 metrics                                                     | Local chart metric only.                                                     |
| Trend order  | Toggle button      | asc/desc                                                      | Sent as sortOrder with sortBy=day.                                           |
| Pages tab    | Tabs               | popular / dwell / exit                                        | Local view switch only.                                                      |
| Pages sort   | Selects            | Popular: 7 `pagesSortBy` + asc/desc; Exit: exitCount/exitRate | Sent as sortBy/sortOrder on pages endpoint.                                  |
| Flows order  | Toggle button      | desc/asc                                                      | Sent with sortBy=transitionCount.                                            |
| Clicks sort  | Selects            | clickCount/rageClickCount + asc/desc                          | Sent on clicks endpoint.                                                     |

#### H. Navigation and Destinations

- Header/panel links: `/servers` (no-servers "Go to Servers" CTA), `/policies` ("Enable in Policies" link in disabled-policy banner).
- No server ID, filters, tab, or metric are stored in the URL or persisted across reloads.
- Page itself is reached via sidebar/Command Palette `/behavior` when permitted; without `behavior:view` it shows the no-access view (and the route guard also applies).

#### I. Data Displayed

API calls (`behaviorService.ts`), all wrapped as `{ success, data }` and unwrapped via `response.data.data`:

1. `GET /behavior/servers/:serverId/verification` → `BehaviorVerificationData` (`serverId`, `domain`, `trackingId`, `state`, `behaviorLastSeenAt`, `hasBehaviorData`, `scriptLoadSignalSupported`, optional `missingSignal`). Displayed: trackingId, state badge, last-seen time, honest note condition; `domain`/`serverId`/`hasBehaviorData`/`missingSignal` not directly displayed.
2. `GET /behavior/servers/:serverId/snippet` → `BehaviorSnippetData` (`serverId`, `domain`, `trackingId`, `setupMode`, `enabled`, `scriptUrl`, `snippet`, `config {trackingId, domain, sampleRate, excludedPaths, collectMouse, requireConsent, useBeacon}`, `instructions`). Displayed: enabled badge/banner, setupMode, sampleRate, booleans, excludedPaths, snippet, scriptUrl, instructions; `serverId`/`domain`/`trackingId` inside snippet response are not displayed directly (tracking ID comes from verification).
3. `POST /behavior/servers/:serverId/rotate-tracking-id` → `RotateTrackingIdResult` (`serverId`, `domain`, `trackingId`, `rotatedAt`). Uses `trackingId` for optimistic update/toast; `rotatedAt` not displayed.
4. `GET /behavior/servers/:serverId/summary` → `BehaviorSummaryData` (period `{startDate, endDate, days}`, visitCount, pageViewCount, sumOfDailyUniqueVisitors, totalSessionDurationMs, sessionDurationCount, avgSessionDurationMs, bounceCount, bounceRatePercent, returningVisitCount, returningVisitPercent, returningVisitorPercent nullable, returningVisitorPercentSupported). Displayed: all except `returningVisitorPercent` and its supported flag.
5. `GET /behavior/servers/:serverId/trend` → `BehaviorTrendPoint[]` (`day`, visitCount, pageViewCount, uniqueVisitorCount, avgSessionDurationMs, bounceCount, bounceRatePercent, returningVisitCount, returningVisitPercent). Plotted metrics only: selected one at a time; other fields unused in chart.
6. `GET /behavior/servers/:serverId/pages` → `BehaviorPagesData` (`popularPages: BehaviorPageItem[]`, `longestDwellPages: BehaviorPageItem[]`, `exitPages: BehaviorExitPageItem[]`). BehaviorPageItem fields: path, pageViews, totalDwellMs, avgDwellMs, maxDwellMs, entryCount, exitCount, exitRatePercent, avgScrollDepth, scrollSampleCount, longPauseCount. Displayed excludes `totalDwellMs` and `scrollSampleCount`. ExitPageItem: path, exitCount, pageViews, exitRatePercent.
7. `GET /behavior/servers/:serverId/flows` → `BehaviorFlowItem[]` (`sourcePath`, `destinationPath`, `transitionCount`). All displayed in table; top 10 in diagram.
8. `GET /behavior/servers/:serverId/clicks` → `BehaviorClickItem[]` (`path`, `elementLabel`, `clickCount`, `rageClickCount`). All in table; top 10 in chart.

Query building (`buildQuery`): trims startDate/endDate/path, includes limit only if integer 1–100, includes sortBy/sortOrder; cleans empty params. All list endpoint requests get the same base filters; verification/snippet ignore them.

#### J. Settings

- No persisted preferences or URL state. Server selection, preset, filter state, local metric pill, pages tab, snippet open state, copy indicator, hover state, modal state all live in component state and reset on reload.
- Defaults on mount: first server alphabetically, preset `30d` (UTC today −29 through today), limit 20, path empty, pages sort pageViews desc, clicks sort clickCount desc, flows sort desc, trend sort asc, snippet panel closed, trend metric visitCount, pages tab popular.
- Sorting/metric choices are not saved across sessions; browser date inputs control custom range.

#### K. Conditional and Hidden Functionality

- **`behavior:view` denied:** entire body replaced by the no-access EmptyState (header shown without subtitle/actions).
- **Server loading/error/empty:** hides filter bar and all six data panels; errors show full ErrorState with reload-based Retry; empty shows CTA.
- **Server chip** only when selected server is found in loaded list. Refresh disabled unless a server is selected and no core section loading; verification/snippet loading do not disable Refresh.
- **Tracking panel permissions:** policy badge/banner/snippet panel/toggle require `behavior:snippet`; rotate button requires `behavior:manage` plus verification data. When snippet is disabled by policy, the snippet area is replaced by an explanatory note and the amber policy banner + policies link appear.
- **Verification honest note** only when state is `NOT_LOADED` and `scriptLoadSignalSupported` is false.
- **Snippet states:** 503 error uses a special localized explanation; retry is snippet-only; hidden entirely when verification error without data etc. (only rendered while `snippetOpen`).
- **Header summary period** only when summary data exists. KPI cards show skeletons while loading; error replaces entire KPI grid with ErrorState only if no data.
- **Trend/pages/flows/clicks** show skeleton only while loading with no data; error only if no data; empty state on empty arrays. Trend chart tooltip formatting varies by selected metric; metric selection and tab selection are purely client-side and do not refetch. Chart slices cap at Top 10 (dwell, exit, flows diagram, clicks chart) while tables show all items returned.
- **Pages sort controls:** Popular shows full sort list + order; Exit shows only exitCount/exitRate without order; Dwell hides controls. The dropdown displayed value can diverge from underlying state on Exit tab until changed.
- **Flows diagram** only renders top 10 transitions; table includes all; hovering table rows beyond top 10 highlights nothing in diagram. Source/dest labels truncate at 22 chars in SVG.
- **Clicks chart** adds `displayLabel` but does not use it for the Y axis (uses `elementLabel`); flame icon/rose styling only for rage clicks > 0.
- **Summary** intentionally omits `returningVisitorPercent` / support flag.
- **Date validation error** blanks both date params for requests while keeping the error and custom inputs visible.

#### L. States

| State                               | Where                       | Behavior                                                                                                                  |
| ----------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| No `behavior:view`                  | Whole body                  | Header title only + Lock EmptyState explaining to ask Owner/Admin for `behavior:view`.                                    |
| Servers loading                     | Below header                | Single `h-40` skeleton; no filters/panels.                                                                                |
| Servers fetch error                 | Below header                | ErrorState with parsed message; Retry reloads whole page via `window.location.reload()`.                                  |
| No servers                          | Below header                | Server EmptyState + Go to Servers button → `/servers`.                                                                    |
| Initial/server switch/filter change | All sections                | All sections immediately reset to loading (old numbers cleared); skeletons per panel; Refresh disabled for core sections. |
| Verification error                  | Tracking panel              | Rose inline error + Retry in actions; other panels still load independently.                                              |
| Snippet error (non-503)             | Snippet panel               | ErrorState with error message + Retry (snippet-only).                                                                     |
| Snippet 503                         | Snippet panel               | Localized tracker script service unavailable message with env var name + Retry.                                           |
| Policy disabled                     | Tracking panel              | Amber badge + banner with Policies link; snippet panel shows enable-in-policies note instead of code.                     |
| Rotate modal open                   | Modal                       | Cancel ghost; Rotate danger; while rotating modal/close disabled and confirm shows loading.                               |
| Rotate success                      | Modal closes, snippet opens | Toast "Tracking ID rotated" with new ID description; local verification ID updated optimistically and refreshed.          |
| Rotate failure                      | Modal stays                 | Error toast "Failed to rotate Tracking ID" + parsed message.                                                              |
| Copy success                        | Snippet/URL copy button     | Check icon + label "Copied" for 2.2 s + success toast.                                                                    |
| Copy failure                        | Toast                       | "Failed to copy" error toast.                                                                                             |
| Summary loading/error               | KPI grid                    | 8 StatCard skeletons while loading; ErrorState card + Retry if error and no data.                                         |
| Trend loading/error/empty           | Trend card                  | `h-72` skeleton / ErrorState / EmptyState with description.                                                               |
| Pages loading/error/empty           | Pages card                  | `h-72` skeleton / ErrorState / per-tab EmptyState.                                                                        |
| Flows loading/error/empty           | Flows card                  | `h-64` skeleton / ErrorState / EmptyState.                                                                                |
| Clicks loading/error/empty          | Clicks card                 | `h-64` skeleton / ErrorState / EmptyState.                                                                                |
| Date error                          | Filter bar                  | Rose message under filters; data refetched without date boundaries.                                                       |
| No data for selected period         | Sections                    | Independent empty messages ("No ... in this period") and empty charts/tables.                                             |
| Path typing                         | Filter bar                  | 350 ms debounce before updating filters/refetching.                                                                       |
| Hover flow link/row                 | Flows card                  | Other links dim to 0.12 opacity; hovered link stays 0.5; transition title text on SVG path.                               |

#### M. Common Questions (FAQ)

**Q: Why can't I see the Behavior page or why does it say I don't have permission?**
A: The page (and its route) requires `behavior:view`. Without it, the page header plus a Lock card says "You don't have permission to view Behavior Analytics — Ask an Owner or Admin to grant the behavior:view permission." The sidebar/Command Palette entry is also permission-gated.

**Q: I have access but don't see the snippet or Rotate button. Why?**
A: The snippet panel, snippet toggle, policy badge, and disabled-policy banner require `behavior:snippet`. The Rotate Tracking ID button requires `behavior:manage` (and loaded verification data). Users with only `behavior:view` see tracking status but cannot view/copy the snippet or rotate the ID.

**Q: What happens if I have no servers?**
A: Instead of filters and analytics, the page shows "No servers configured" with the description "Add a server first to configure behavior tracking and view analytics." and a **Go to Servers** button linking to `/servers`. If the server fetch fails, the Retry button reloads the entire page.

**Q: How do the date presets work?**
A: Presets use UTC dates ending today: Last 7 Days = today −6 through today; Last 30 Days = today −29 through today; Last 90 Days = today −89 through today (all inclusive). Custom Range reveals two native date inputs. Dates are validated as UTC day differences: invalid range, end before start, or more than 90 days difference shows an error. Note that when a date error exists the requests are sent without date bounds, so charts may show all-time data while the error is displayed.

**Q: How does the path filter work?**
A: The input is debounced 350 ms; its trimmed value is sent as the `path` query parameter to summary/trend/pages/flows/clicks (verification and snippet also refetch but ignore it). Blank input is omitted. Filtering applies to all five analytics sections simultaneously.

**Q: What does the Top N limit do?**
A: It sets the `limit` query parameter (Top 10/20/50/100) sent with the base filters to summary/trend/pages/flows/clicks. Several visualizations further cap to the top 10 rows client-side (dwell chart, exit chart, flow diagram, click chart), while tables show the returned list.

**Q: Why did old numbers disappear immediately when I changed server or filters?**
A: `useBehaviorData` resets all section data to loading whenever the server/filter/tick changes and bumps a request id so slower previous responses are discarded. This intentionally prevents showing telemetry belonging to a previous server/period.

**Q: What do the Tracking Management statuses mean?**
A: Verification returns one of three states: Receiving Data (emerald), Loaded (No Data) (amber), or No Data Yet (slate). When state is No Data Yet and the backend reports `scriptLoadSignalSupported = false`, an Info note clarifies that no data has arrived yet and script load cannot be independently confirmed. The Tracking ID and last data received time (relative time or "Never") are shown from verification.

**Q: Why does the snippet panel say tracking is disabled?**
A: The snippet response includes `enabled` derived from organization policy. If false, the card shows the amber "Policy: Disabled" badge and a banner explaining Behavior Tracking is disabled in the organization Policy; the snippet itself is replaced by a note to enable Behavior Tracking in Policies first, with an **Enable in Policies** link to `/policies`. Users without `behavior:snippet` do not fetch snippet data and therefore do not see the policy badge/banner.

**Q: How do I install the tracking script?**
A: With `behavior:snippet`, click **Tracking Snippet** to open the panel. If enabled, copy the HTML snippet (**Copy Snippet**) or the script URL (copy icon) and follow the listed Installation Instructions. The Active Policy Config box shows Setup Mode, Sample Rate %, Collect Mouse, Require Consent, Use sendBeacon, and Excluded Paths. Copy actions show a toast and a temporary "Copied" state; if clipboard access is blocked you see "Failed to copy".

**Q: What happens when I rotate the Tracking ID?**
A: With `behavior:manage`, click **Rotate Tracking ID**; a warning modal explains older installed snippets will stop sending accepted telemetry. Confirming calls `POST /behavior/servers/:serverId/rotate-tracking-id`, closes the modal, opens the snippet panel, updates the displayed tracking ID optimistically, refetches verification (and snippet if permitted), and toasts the new ID with a reminder to update the installed script. Failure shows an error toast and leaves the modal open. Refetch failures after a successful rotate are silent.

**Q: What does "Daily Unique Visitors Sum" mean?**
A: It is `sumOfDailyUniqueVisitors` — the sum of each day's unique visitor count over the period, not period-wide deduplicated uniques. The card hint states this explicitly. Also note that "Returning Visit Rate" displays `returningVisitPercent`; the separate `returningVisitorPercent` field is intentionally not shown because it is flagged unsupported.

**Q: Why is the Returning Visitor percentage not displayed?**
A: The response type includes `returningVisitorPercent` (nullable) and `returningVisitorPercentSupported`, but the page comment notes it is not displayed because `returningVisitorPercentSupported = false`. The KPI card uses `returningVisitPercent` (Returning Visit Rate) instead.

**Q: What does the Traffic Trend chart show, and why are some days missing?**
A: It plots daily points returned by the backend for the selected metric (Visits, Page Views, Unique Visitors, Bounce Rate %, Returning Visits, or Avg Duration). Metric pills only change the chart locally; the asc/desc button (labeled with the current order: Oldest first / Newest first) refetches with `sortBy=day`. The footnote explains days with no recorded activity are omitted by the backend and not zero-filled. Tooltip shows percentages to 2 decimals, durations formatted, counts compacted (K/M), and an empty period shows an EmptyState.

**Q: What is the difference between the three Pages tabs? How do I sort them?**
A: Popular Pages (default) shows a table of paths with views, avg/max dwell, entries, exits, exit rate, scroll depth, and long pauses; it has a 7-option sort selector plus asc/desc. Longest Dwell shows a horizontal bar chart of the top 10 pages by `avgDwellMs` with the note that the backend sorts by average dwell; it has no sort controls. Exit Pages shows a top-10 exit-rate bar chart and a table of exits; its sort selector only offers Exit Count / Exit Rate (no explicit order selector). Each tab shows "No page data in this period" when its list is empty. Note the request always includes the current `pagesSortBy`/order; switching tabs does not refetch, and the Exit selector may initially display "exitCount" even if the stored sort is another field until changed.

**Q: How is the navigation flow diagram drawn?**
A: The left SVG is a Sankey-style transition diagram built from the top 10 flow items: unique source pages on the left (x=0) and destination pages on the right (x=415), with Bézier links between them. Link thickness scales with `transitionCount` relative to the max count (minimum 2 px, max 14 px); hovering a link or table row dims other links and shows the transition count in an SVG `<title>` tooltip. Labels longer than 22 chars are truncated in the diagram. The right table lists every returned flow with transitions and hover highlighting; it scrolls within a max height. The sort toggle switches between Highest first (desc, default) and Lowest first (asc).

**Q: What does the User Interactions (clicks) card show? Does it include heatmaps or session replay?**
A: No heatmaps or session replay — it shows aggregated counts only. It lists elements with click and rage-click counts; the horizontal bar chart shows the top 10 elements (two bars: Clicks and Rage Clicks) and the table lists all items with element label, path, clicks, and rage clicks (flame icon/rose when rage clicks > 0). You can sort by Total Clicks or Rage Clicks, asc or desc. Note the chart computes a `label (path)` display string but actually uses only the element label on its Y axis.

**Q: Why did Refresh not become disabled when a section was still loading?**
A: Refresh's disabled state uses `loadingAny` covering summary, trend, pages, flows, and clicks — not verification or snippet loading. Those two can still be loading while Refresh is clickable.

**Q: What happens if one section fails while others succeed?**
A: Each of the 7 requests settles independently via `Promise.allSettled`; only the failed section shows its error state, and its Retry calls `reloadAll` (refetch everything). The snippet error Retry inside the snippet panel only retries the snippet. The server list error is separate and its Retry reloads the whole browser page.

#### N. Common Errors and Troubleshooting

| Error / situation                                | Cause                                                                                             | What the user sees                                                                                                                    | Recovery                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| No permission                                    | Missing `behavior:view`                                                                           | Header + Lock EmptyState with permission hint                                                                                         | Ask Owner/Admin for `behavior:view`.                              |
| Servers fetch fails                              | `listServers` rejects                                                                             | ErrorState with parsed message; Retry                                                                                                 | Click Retry (reloads page) or refresh.                            |
| No servers configured                            | Empty server list                                                                                 | EmptyState + Go to Servers button                                                                                                     | Add a server on `/servers`.                                       |
| Date validation error                            | Invalid date, end < start, or diff > 90 days                                                      | Rose message under filter bar; date params dropped from requests                                                                      | Correct dates or use a preset; exactly 90-day difference allowed. |
| Section fetch fails                              | Any behavior endpoint rejects                                                                     | Only that card shows ErrorState with parsed message + Retry                                                                           | Retry (reloads all sections) or Refresh.                          |
| Verification fails                               | verification endpoint error                                                                       | Rose inline error in tracking header + Retry action; no state badge/data                                                              | Retry (reloadAll).                                                |
| Snippet unavailable (503)                        | Backend `BEHAVIOR_TRACKER_SCRIPT_URL` not configured (per locale text)                            | Special localized 503 message in snippet panel ErrorState                                                                             | Retry after backend config; backend not inspected.                |
| Snippet fetch fails                              | Snippet endpoint rejects (non-503)                                                                | ErrorState with parsed message                                                                                                        | Retry (snippet-only).                                             |
| Tracking disabled in policy                      | Snippet `enabled === false`                                                                       | Amber Policy: Disabled badge, banner "Behavior Tracking is currently disabled..." with Policies link; snippet panel shows enable note | Enable behavior tracking in `/policies`.                          |
| Snippet/tracking still empty                     | Script not installed or policy disabled                                                           | Tracking state No Data Yet / Loaded (No Data); honest note when script-load signal unsupported; analytics empty states                | Install snippet, enable policy, send traffic.                     |
| Copy fails                                       | Clipboard API rejects/blocked                                                                     | Error toast "Failed to copy / فشل النسخ"                                                                                              | Copy manually or allow clipboard permission.                      |
| Rotate fails                                     | `rotate-tracking-id` rejects                                                                      | Error toast "Failed to rotate Tracking ID" + parsed message; modal stays open                                                         | Retry or cancel.                                                  |
| Rotate called with no server                     | No serverId in hook                                                                               | Rejected `Error('No server selected')` shown via rotate failure toast                                                                 | Select a server.                                                  |
| Rotate succeeds but refresh fails                | Subsequent verification/snippet GET rejects                                                       | Silent: optimistic tracking ID remains, stale snippet may remain; no error toast for refresh                                          | Click Refresh or reload page.                                     |
| No data in period                                | Empty arrays from backend                                                                         | Per-panel EmptyState messages ("No trend data...", "No page data...", etc.)                                                           | Widen/adjust range or path filter, or check tracking.             |
| Trend chart missing days                         | Backend omits days with no activity                                                               | Footnote explains not zero-filled                                                                                                     | Expected.                                                         |
| Path filter has no effect                        | Typed <350 ms ago / blank                                                                         | Debounced value syncs to filters and refetches after 350 ms; blank omitted                                                            | Wait briefly or adjust text.                                      |
| Pages Exit sort seems wrong after switching tabs | Exit select displays exitCount while stored sort is another field (no sync/refetch on tab change) | Dropdown label may not match requested sort until changed                                                                             | Re-select Exit Count/Exit Rate explicitly.                        |
| Clicks chart labels look duplicate               | Chart uses `elementLabel` only (computed displayLabel with path is unused)                        | Y-axis may show same label for different paths                                                                                        | Read table for path details.                                      |
| Refresh disabled                                 | No server or core sections loading                                                                | Disabled Refresh button                                                                                                               | Wait for load or select server.                                   |
| Old data disappears on server/filter change      | Intentional reset of section data to loading + stale response guard                               | Skeletons immediately; no cross-server stale numbers                                                                                  | Wait for response.                                                |

#### O. Related Pages

- **Servers (`/servers`, Page 04)** — server list source for the selector; no-servers state links here via **Go to Servers**.
- **Policies (`/policies`, Page 05)** — Behavior Tracking enablement, sample rate, excluded paths, mouse collection, consent, sendBeacon, and retention are configured there; the disabled-policy banner links here. The snippet response's Active Policy Config mirrors these policy settings.
- **Security Events / Live Traffic (Pages 03/02)** — related telemetry surfaces; no direct links from this page (Live Traffic is an empty/unrouted placeholder).
- **Dashboard (`/dashboard`, Page 01)** — overall overview; Behavior is a dedicated per-server analytics workspace.
- **Tracking script / tracker** — external website installs the snippet generated by the behavior module; not a dashboard page.

#### P. Implementation Notes and Confidence

- **Verified:** All Page 14 source files (`BehaviorAnalyticsPage.tsx`, every file in `pages/behavior/`, `behaviorService.ts`, `BehaviorSnippetData` definition in `policiesService.ts`, `serversService.listServers` call arguments, `useDebounce`, `authStore.selectHasPermission` usage, `formatNumber`/`timeAgo` usage, `en/ar behavior.json`). All endpoints, permissions, filters, UTC date math, validation, loading/error/empty states, chart data/formatters, table columns, modal flow, copy/toast behaviors, and labels above are taken directly from source.
- **Verified nuances / discrepancies:**
  - **Date error drops date params:** when `dateError` is non-null, `effectiveFilters` blanks `startDate`/`endDate`, so all analytics requests execute without date bounds while the error stays visible. One missing date produces no validation error (only the provided date is sent).
  - **Sort defaults/limits:** default range is 30d = 29-day offset difference; 90d preset = 89 difference; validation permits diff up to 90. All requests send `limit` 10/20/50/100.
  - **Request fan-out:** every filter/sort change (and tick/Refresh) refetches all 7 endpoints, including verification and snippet that ignore those filters; there is no request debounce for selects/date inputs (only path input is debounced 350 ms). Stale responses are discarded via request id.
  - **Pages tab quirks:** request always sends `pagesSortBy`/`pagesSortOrder` regardless of tab; Dwell has no sort UI (note claims backend default by avg dwell); Exit UI constrains options to exitCount/exitRate and omits order control, and its displayed select value falls back visually to exitCount when the stored sort is neither; switching tabs doesn't refetch. Table shows all returned items while dwell/exit charts use top 10.
  - **`displayLabel` unused** in `BehaviorClicksPanel`; YAxis uses `elementLabel`. Clicks Tooltip has no custom formatter (raw numbers, named bars). Flow SVG path stroke ternary returns the same color for hovered and normal; hover only changes opacity via `active`. Diagram uses top 10; table uses all items; hovered index from table rows beyond top 10 highlights no path.
  - **Sort toggle labels show current order**, not the action to perform: Trend asc = "Oldest first", desc = "Newest first"; Flows desc = "Highest first", asc = "Lowest first". Clicking toggles.
  - **Summary omissions:** `returningVisitorPercent` and `returningVisitorPercentSupported` are intentionally not rendered (comment says unsupported = false); `sessionDurationCount` and `bounceCount` only appear as hints.
  - **Retry semantics:** section Retries (summary/trend/pages/flows/clicks and verification Retry) call `reloadAll` (all 7 endpoints); snippet Retry is snippet-only; servers ErrorState Retry is `window.location.reload()` (hard page reload). Refresh disabled state ignores verification/snippet loading.
  - **Rotate behavior:** hook updates verification.trackingId optimistically, refetches verification/snippet in background; refresh failures are silently ignored; does not clear errors; modal success opens snippet panel even if `canSnippet` is false (UI still hidden by `canSnippet`). Error `new Error('No server selected')` is hardcoded English inside the hook.
  - **Hardcoded English:** `'No server selected'` error string in `useBehaviorData`; remove any? Tooltip `title` on flow path is data text; server status is raw enum; setupMode is raw string; common retry/cancel in TrackingManagementPanel use `common` namespace with retry fallback `defaultValue: 'Retry'` (real translation expected in common.json); backend error messages are displayed raw from `parseApiError`.
  - **Tracking permissions coupling:** snippet data is only fetched when `behavior:snippet`; therefore the Policy Enabled/Disabled badge and disabled-policy banner are invisible to users lacking that permission even though tracking status itself (verification) is visible with `behavior:view`.
  - **Verification error rendering:** shows inline rose text + Retry action button rather than the ErrorState card; verification loading skeleton is shown; verification has no separate empty state.
  - **Snippet status 503 detection** relies on `parseApiError` status; only then is the BEHAVIOR_TRACKER_SCRIPT_URL message shown.
  - **Copy indicator** uses a shared `copied` state (`'snippet'|'url'`) so only the last copied target shows check state for 2.2 s; timeout clears only if still same target.
  - **Screenshots:** image-8/image-9 are Arabic RTL views of this page; layout matches cards described above. Interactive details are source-verified.
- **Partially Verified:** Backend permission enforcement and route definitions beyond frontend store/guard usage; server-side definitions of the three tracking states and `scriptLoadSignalSupported`; exact backend sorting for each Pages tab (especially Dwell ignoring/handling `sortBy`); how rotate invalidates old snippets or updates verification/snippet backend-side; snippet URL/service availability config (`BEHAVIOR_TRACKER_SCRIPT_URL` is mentioned only in locale text); telemetry collection semantics (bounce/returning/scroll depth/rage click thresholds). No backend files were inspected.
- **Screenshot note:** supplied screenshots image-8 and image-9 correspond to Behavior Analytics; all source-only claims are grounded in the inspected frontend files.

---

<!-- AUDIT-CONTINUATION-MARKER -->
