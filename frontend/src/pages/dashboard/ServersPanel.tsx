// frontend/src/pages/dashboard/ServersPanel.tsx
// ==================================================================
// ملخص سيرفرات الشركة (Organization-wide) من GET /dashboard/servers
// يعرض: الحالة • Mode • Gateway/Origin Reachability • Latency • Load • أحداث آخر ساعة
// ==================================================================

import { Link, useNavigate } from "react-router-dom";
import {
  Activity,
  CheckCircle2,
  Gauge,
  Server as ServerIcon,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Badge,
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
  type Tone,
} from "../../components/ui/kit";
import type {
  ServerSummaryItem,
  ServersSummaryData,
} from "../../services/dashboardService";
import { REC_META, formatRps } from "../../utils/serverMeta";
import { cn, formatNumber, timeAgo } from "../../utils/format";
import type { Section } from "./useDashboardData";

const STATUS_TONE: Record<string, Tone> = {
  ONLINE: "emerald",
  DEGRADED: "amber",
  OFFLINE: "rose",
  PENDING: "slate",
  MAINTENANCE: "indigo",
};

function ReachBadge({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]",
        ok
          ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-300"
          : "border-rose-500/20 bg-rose-500/10 text-rose-300",
      )}
    >
      {ok ? (
        <CheckCircle2 className="h-3 w-3" />
      ) : (
        <XCircle className="h-3 w-3" />
      )}
      {label}
    </span>
  );
}

function ServerRow({ s, i }: { s: ServerSummaryItem; i: number }) {
  const { t } = useTranslation(["dashboard", "servers"]);
  const navigate = useNavigate();
  const rec = s.probeRecommendation
    ? REC_META[s.probeRecommendation]
    : undefined;
  const load = s.currentLoadPercent;
  const loadColor =
    load === null
      ? ""
      : load >= 85
        ? "bg-rose-500"
        : load >= 60
          ? "bg-amber-400"
          : "bg-emerald-400";

  return (
    <li
      onClick={() => navigate("/servers")}
      style={{ animationDelay: `${i * 40}ms` }}
      className="cursor-pointer rounded-xl border border-white/6 bg-white/2 p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-cyan-400/30 hover:bg-white/4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/5 text-cyan-300">
            <ServerIcon className="h-4.5 w-4.5" />
          </span>
          <div className="min-w-0">
            <p dir="ltr" className="truncate text-sm font-semibold text-white">
              {s.domain}
            </p>
            <p className="text-[11px] text-slate-500">
              {s.mode} ·{" "}
              {t("servers.checked", { time: timeAgo(s.lastHealthCheckAt) })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ReachBadge ok={s.gatewayReachable} label="GW" />
          <ReachBadge ok={s.originReachable} label="Origin" />
          <Badge tone={STATUS_TONE[s.status] ?? "slate"} dot>
            {t(`servers:status.${s.status}` as never) || s.status}
          </Badge>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
        <div>
          <p className="text-slate-500">{t("servers.safeCapacity")}</p>
          <p className="mt-0.5 flex items-center gap-1 font-semibold text-white">
            <Gauge className="h-3.5 w-3.5 text-cyan-400" />
            {formatRps(s.safeRequestsPerSecond)}
          </p>
        </div>
        <div>
          <p className="text-slate-500">{t("servers.latency")}</p>
          <p className="mt-0.5 flex items-center gap-1 font-mono font-semibold text-white">
            <Activity className="h-3.5 w-3.5 text-indigo-400" />
            {s.avgResponseTimeMs !== null ? `${s.avgResponseTimeMs} ms` : "—"}
          </p>
        </div>
        <div>
          <p className="text-slate-500">{t("servers.lastHour")}</p>
          <p className="mt-0.5 font-semibold text-white">
            {formatNumber(s.eventsLastHour)}{" "}
            <span className="font-normal text-rose-300">
              {t("servers.blocked", { count: formatNumber(s.blockedLastHour) })}
            </span>
          </p>
        </div>
        <div>
          <p className="text-slate-500">
            {t("servers.load")} {load !== null ? `(${load}%)` : ""}
          </p>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/8">
            {load !== null && (
              <div
                className={cn("h-full rounded-full", loadColor)}
                style={{ width: `${Math.min(100, load)}%` }}
              />
            )}
          </div>
        </div>
      </div>

      {rec && (
        <div className="mt-2.5 flex items-center gap-2 text-[11px] text-slate-400">
          <span>{t("servers.quality")}:</span>
          <Badge tone={rec.tone}>{rec.label}</Badge>
        </div>
      )}
    </li>
  );
}

export default function ServersPanel({
  section,
  onRetry,
}: {
  section: Section<ServersSummaryData>;
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const list = section.data?.servers ?? [];

  return (
    <Card accent className="p-5 sm:p-6" delay={200}>
      <div className="mb-4 flex items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("servers.title")}
            </h3>
            <span className="rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-medium text-slate-400">
              {t("common.orgWide")}
            </span>
          </div>
          {section.data && (
            <p className="mt-0.5 text-xs text-slate-400">
              {t("kpi.serverHealth", {
                degraded: section.data.totals.degraded,
                offline: section.data.totals.offline,
              })}
            </p>
          )}
        </div>
        <Link
          to="/servers"
          className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
        >
          {t("servers.allServers")}
        </Link>
      </div>

      {section.loading && !section.data ? (
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : list.length === 0 ? (
        <EmptyState
          icon={ServerIcon}
          title={t("servers.empty")}
          description=""
        />
      ) : (
        <ul
          className={cn(
            "space-y-3 transition-opacity",
            section.loading && "opacity-60",
          )}
        >
          {list.slice(0, 6).map((s, i) => (
            <ServerRow key={s.id} s={s} i={i} />
          ))}
        </ul>
      )}
    </Card>
  );
}
