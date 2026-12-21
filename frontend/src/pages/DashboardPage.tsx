// frontend/src/pages/DashboardPage.tsx
// ==================================================================
// Zero Plus - Dashboard Page
// المصدر الأساسي: GET /dashboard/summary (+ /dashboard/servers, /dashboard/top, /dashboard/config)
// الأدوار: OWNER / ADMIN / ANALYST (VIEWER ← 403)
// تعديل الإعدادات: OWNER / ADMIN فقط
// ==================================================================

import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Ban,
  Fingerprint,
  Info,
  LayoutDashboard,
  Lock,
  RefreshCw,
  Server as ServerIcon,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  PageShell,
  SelectInput,
  Skeleton,
  StatCard,
} from "../components/ui/kit";
import type {
  DashboardRange,
  DashboardSummaryData,
} from "../services/dashboardService";
import useAuthStore from "../store/authStore";
import { cn, formatNumber } from "../utils/format";
import AttentionPanel from "./dashboard/AttentionPanel";
import DashboardSettingsModal, {
  normalizeLayout,
} from "./dashboard/DashboardSettingsModal";
import { SurgeBanner } from "./dashboard/OverviewSection";
import {
  NotificationsPreviewCard,
  ProtectionStatusCard,
} from "./dashboard/ProtectionAndNotifications";
import RecentActivityPanel from "./dashboard/RecentActivityPanel";
import ServersPanel from "./dashboard/ServersPanel";
import ThreatMap from "./dashboard/ThreatMap";
import TimelineChart from "./dashboard/TimelineChart";
import TopPanel from "./dashboard/TopPanel";
import { useDashboardData, type Section } from "./dashboard/useDashboardData";

const RANGES: Array<{ value: DashboardRange; label: string }> = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

type SegmentKey =
  "allowed" | "monitored" | "challenged" | "rateLimited" | "blocked";

const SEGMENTS_CONFIG: Array<{ key: SegmentKey; bar: string }> = [
  { key: "allowed", bar: "bg-[#0E7490]" },
  { key: "monitored", bar: "bg-cyan-400" },
  { key: "challenged", bar: "bg-indigo-400" },
  { key: "rateLimited", bar: "bg-amber-400" },
  { key: "blocked", bar: "bg-rose-400" },
];

function pct(part: number, total: number): string {
  return total > 0 ? `${((part / total) * 100).toFixed(1)}%` : "0%";
}

// دايرة متوسط الخطورة (بدون اختراع تصنيفات Low/Medium/High غير موجودة في الباك إند)
function RiskRing({
  score,
  loading,
}: {
  score: number | null;
  loading: boolean;
}) {
  const { t } = useTranslation("dashboard");
  const r = 52;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(100, score ?? 0));

  return (
    <div className="flex flex-col items-center gap-3">
      <div className="relative h-36 w-36">
        <div className="pointer-events-none absolute inset-3 rounded-full bg-[#0E7490]/25 blur-2xl" />
        <svg
          viewBox="0 0 120 120"
          className="relative h-full w-full -rotate-90"
        >
          <circle
            cx="60"
            cy="60"
            r={r}
            fill="none"
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="11"
          />
          {score !== null && !loading && (
            <circle
              cx="60"
              cy="60"
              r={r}
              fill="none"
              stroke="#0E7490"
              strokeWidth="11"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={c * (1 - v / 100)}
              className="transition-all duration-700"
            />
          )}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          {loading ? (
            <Skeleton className="h-8 w-14" />
          ) : (
            <>
              <span className="text-3xl font-bold tabular-nums text-white">
                {score !== null ? score.toFixed(1) : "—"}
              </span>
              <span className="text-[11px] text-slate-400">
                {t("overview.outOf")}
              </span>
            </>
          )}
        </div>
      </div>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
        {t("overview.avgRisk")}
      </p>
    </div>
  );
}

function OverviewBlock({
  section,
  range,
  onRetry,
}: {
  section: Section<DashboardSummaryData>;
  range: DashboardRange;
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const { data, loading, error } = section;
  const first = loading && !data;

  const segments = useMemo(
    () =>
      SEGMENTS_CONFIG.map((s) => ({
        ...s,
        label: t(`overview.segments.${s.key}` as never),
      })),
    [t],
  );

  if (error && !data) return <ErrorState message={error} onRetry={onRetry} />;

  const tr = data?.traffic;
  const ch = data?.challenges;
  const rep = data?.reputation;
  const srv = data?.servers;

  const srvTotal = srv
    ? srv.ONLINE + srv.DEGRADED + srv.OFFLINE + srv.PENDING + srv.MAINTENANCE
    : 0;
  const passRate =
    ch && ch.total > 0 ? `${((ch.passed / ch.total) * 100).toFixed(1)}%` : "—";

  return (
    <div className="space-y-4">
      <Card accent className="p-6 sm:p-7">
        <div className="grid items-center gap-8 lg:grid-cols-[1fr_auto]">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                {t("overview.totalRequests", {
                  range: data?.rangeLabel ?? range,
                })}
              </p>
              {data && data.notifications.unread > 0 && (
                <Link
                  to="/notifications"
                  className="rounded-full border border-cyan-400/25 bg-cyan-400/10 px-2.5 py-0.5 text-xs font-medium text-cyan-300 transition hover:bg-cyan-400/15 hover:text-cyan-200"
                >
                  {t("overview.unread", { count: data.notifications.unread })}
                </Link>
              )}
            </div>

            {first ? (
              <Skeleton className="mt-3 h-11 w-48" />
            ) : (
              <p className="mt-2 font-mono text-4xl font-bold tracking-tight tabular-nums text-white sm:text-5xl">
                {formatNumber(tr?.total)}
              </p>
            )}

            {/* تنبيه: النسب للعرض النسبي ولا يُفترض أن مجموعها = total لتداخل challenged */}
            <div className="mt-5 flex h-3 gap-0.5 overflow-hidden rounded-full bg-white/8">
              {tr &&
                tr.total > 0 &&
                segments.map(({ key, bar }) =>
                  tr[key] > 0 ? (
                    <div
                      key={key}
                      className={cn(
                        "h-full min-w-0.5 transition-all duration-700",
                        bar,
                      )}
                      style={{ width: `${(tr[key] / tr.total) * 100}%` }}
                    />
                  ) : null,
                )}
            </div>

            <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-5">
              {segments.map(({ key, label, bar }) => (
                <div
                  key={key}
                  className="rounded-xl border border-white/8 bg-white/3 px-3 py-2.5"
                >
                  <div className="flex items-center gap-2 text-[11px] text-slate-400">
                    <span
                      className={cn("h-2 w-2 shrink-0 rounded-full", bar)}
                    />
                    <span className="truncate">{label}</span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-1.5">
                    <span className="text-sm font-semibold tabular-nums text-white">
                      {tr ? formatNumber(tr[key]) : "—"}
                    </span>
                    {tr && (
                      <span className="text-[11px] text-slate-500">
                        {pct(tr[key], tr.total)}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex justify-center border-t border-white/8 pt-6 lg:border-s lg:border-t-0 lg:ps-8 lg:pt-0">
            <RiskRing
              score={data ? data.risk.avgScore : null}
              loading={first}
            />
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label={t("kpi.activeBans")}
          value={formatNumber(rep?.activeBans)}
          hint={
            rep
              ? `${t("kpi.permanent", { count: rep.permanentBans })} · ${t("common.orgWide")}`
              : undefined
          }
          icon={Ban}
          tone="rose"
          loading={first}
          delay={50}
        />
        <StatCard
          label={t("kpi.criticalEntries")}
          value={formatNumber(rep?.criticalEntries)}
          hint={
            rep
              ? `${t("kpi.newBans", { count: rep.newBansInRange })} · ${t("common.orgWide")}`
              : undefined
          }
          icon={Fingerprint}
          tone="amber"
          loading={first}
          delay={100}
        />
        <StatCard
          label={t("kpi.challengePass")}
          value={passRate}
          hint={
            ch
              ? t("kpi.passedOf", {
                  passed: formatNumber(ch.passed),
                  total: formatNumber(ch.total),
                })
              : undefined
          }
          icon={ShieldCheck}
          tone="indigo"
          loading={first}
          delay={150}
        />
        <StatCard
          label={t("kpi.serversOnline")}
          value={srv ? `${srv.ONLINE}/${srvTotal}` : "—"}
          hint={
            srv
              ? `${t("kpi.serverHealth", { degraded: srv.DEGRADED, offline: srv.OFFLINE })} · ${t("common.orgWide")}`
              : undefined
          }
          icon={ServerIcon}
          tone="emerald"
          loading={first}
          delay={200}
        />
      </div>
    </div>
  );
}

export default function DashboardPage() {
  const { t } = useTranslation("dashboard");
  const userRole = useAuthStore((s) => s.user?.role);
  const canEditConfig = userRole === "OWNER" || userRole === "ADMIN";

  const {
    config,
    range,
    setRange,
    serverId,
    setServerId,
    topBy,
    setTopBy,
    summary,
    servers,
    top,
    forbidden,
    updatedAt,
    refresh,
    retryTop,
    saveConfig,
    resetConfig,
  } = useDashboardData();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const serverList = servers.data?.servers ?? [];

  const orderedWidgets = useMemo(
    () => normalizeLayout(config?.layout).filter((w) => w.visible),
    [config?.layout],
  );

  if (forbidden) {
    return (
      <PageShell>
        <PageHeader title={t("page.title")} icon={LayoutDashboard} />
        <Card className="p-8">
          <EmptyState
            icon={Lock}
            title={t("page.noAccess")}
            description={t("page.noAccessDesc")}
          />
        </Card>
      </PageShell>
    );
  }

  const loadingAny = summary.loading || servers.loading || top.loading;
  const refreshSec = config?.refreshIntervalSec ?? 45;

  const renderWidget = (key: string) => {
    switch (key) {
      case "attention":
        return (
          <AttentionPanel
            key={key}
            items={summary.data?.attention ?? null}
            loading={summary.loading}
          />
        );
      case "overview":
        return (
          <OverviewBlock
            key={key}
            section={summary}
            range={range}
            onRetry={refresh}
          />
        );
      case "timeline":
        return (
          <TimelineChart
            key={key}
            points={summary.data?.timeline ?? null}
            loading={summary.loading}
            error={summary.error}
            range={range}
            onRetry={refresh}
          />
        );
      case "top":
        return (
          <TopPanel
            key={key}
            section={top}
            by={topBy}
            onBy={setTopBy}
            onRetry={retryTop}
          />
        );
      case "servers":
        return <ServersPanel key={key} section={servers} onRetry={refresh} />;
      case "threat-map":
        return (
          <ThreatMap
            key={key}
            threatMap={summary.data?.threatMap ?? null}
            loading={summary.loading}
            error={summary.error}
            onRetry={refresh}
          />
        );
      case "recent-activity":
        return (
          <RecentActivityPanel
            key={key}
            items={summary.data?.recentActivity ?? null}
            loading={summary.loading}
            error={summary.error}
            onRetry={refresh}
          />
        );
      case "notifications":
        return (
          <div key={key} className="grid gap-4 lg:grid-cols-2">
            <ProtectionStatusCard
              protection={summary.data?.protection ?? null}
              loading={summary.loading}
            />
            <NotificationsPreviewCard
              notifications={summary.data?.notifications ?? null}
              loading={summary.loading}
            />
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <PageShell>
      <PageHeader
        title={t("page.title")}
        subtitle={
          updatedAt
            ? t("page.updatedAt", {
                time: updatedAt.toLocaleTimeString(),
                sec: refreshSec,
              })
            : t("page.subtitle")
        }
        icon={LayoutDashboard}
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            <div
              role="group"
              className="flex h-10 items-center rounded-xl border border-white/10 bg-[#0D1013]/80 p-1"
            >
              {RANGES.map((r) => (
                <button
                  key={r.value}
                  type="button"
                  aria-pressed={range === r.value}
                  onClick={() => setRange(r.value)}
                  className={cn(
                    "h-full rounded-lg px-3 text-xs font-semibold transition",
                    range === r.value
                      ? "bg-[#0E7490]/20 text-cyan-300 ring-1 ring-[#0E7490]/40"
                      : "text-slate-400 hover:bg-white/5 hover:text-white",
                  )}
                >
                  {r.label}
                </button>
              ))}
            </div>

            <div className="w-full sm:w-48">
              <SelectInput
                value={serverId}
                onChange={(e) => setServerId(e.target.value)}
              >
                <option value="all">{t("page.allServers")}</option>
                {serverList.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.domain}
                  </option>
                ))}
              </SelectInput>
            </div>

            <Button variant="ghost" onClick={() => setSettingsOpen(true)}>
              <Settings2 className="h-4 w-4" />
              {t("page.settings")}
            </Button>

            <Button variant="ghost" onClick={refresh} disabled={loadingAny}>
              <RefreshCw
                className={cn("h-4 w-4", loadingAny && "animate-spin")}
              />
              {t("page.refresh")}
            </Button>
          </div>
        }
      />

      {serverId !== "all" && (
        <div className="flex items-center gap-2.5 rounded-xl border border-cyan-500/20 bg-cyan-500/5 px-4 py-3 text-xs text-cyan-200/90">
          <Info className="h-4 w-4 shrink-0 text-cyan-400" />
          <span>{t("page.serverFilterNote")}</span>
        </div>
      )}

      <SurgeBanner data={summary.data} />

      <div className="space-y-6">
        {orderedWidgets.map((w) => renderWidget(w.key))}
      </div>

      <DashboardSettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={config}
        servers={serverList}
        canEdit={canEditConfig}
        onSave={saveConfig}
        onReset={resetConfig}
      />
    </PageShell>
  );
}
