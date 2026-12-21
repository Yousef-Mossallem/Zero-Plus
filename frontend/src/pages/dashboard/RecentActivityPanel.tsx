// frontend/src/pages/dashboard/RecentActivityPanel.tsx
// ==================================================================
// آخر الأحداث الأمنية (summary.recentActivity — آخر 8 أحداث)
// يتعامل مع القيم الاختيارية (countryCode, challengePassed, reason) بأمان
// ==================================================================

import { Link } from "react-router-dom";
import { Activity, Check, ShieldAlert, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Badge,
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
  type Tone,
} from "../../components/ui/kit";
import DynamicText from "../../components/DynamicText";
import type { RecentActivityItem } from "../../services/dashboardService";
import { cn, timeAgo } from "../../utils/format";

const DECISION_TONE: Record<string, Tone> = {
  ALLOW: "emerald",
  BLOCK: "rose",
  RATE_LIMIT: "amber",
  MONITOR: "cyan",
  CHALLENGE: "indigo",
};

export default function RecentActivityPanel({
  items,
  loading,
  error,
  onRetry,
}: {
  items: RecentActivityItem[] | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const list = items ?? [];

  return (
    <Card accent className="p-5 sm:p-6" delay={200}>
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Activity className="h-4.5 w-4.5 shrink-0 text-cyan-300" />
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("recentActivity.title")}
            </h3>
            <p className="text-xs text-slate-400">
              {t("recentActivity.subtitle")}
            </p>
          </div>
        </div>
        <Link
          to="/security-events"
          className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
        >
          {t("recentActivity.viewAll")}
        </Link>
      </div>

      {loading && !items ? (
        <div className="space-y-2.5">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full rounded-xl" />
          ))}
        </div>
      ) : error && !items ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : list.length === 0 ? (
        <EmptyState
          icon={ShieldAlert}
          title={t("recentActivity.empty")}
          description=""
        />
      ) : (
        <div
          className={cn(
            "overflow-x-auto transition-opacity",
            loading && "opacity-60",
          )}
        >
          <table className="w-full min-w-[680px] text-start text-xs">
            <thead>
              <tr className="border-b border-white/8 text-[11px] uppercase tracking-wider text-slate-500">
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.source")}
                </th>
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.request")}
                </th>
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.server")}
                </th>
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.decision")}
                </th>
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.risk")}
                </th>
                <th className="pb-2.5 pe-3 font-medium">
                  {t("recentActivity.cols.reason")}
                </th>
                <th className="pb-2.5 text-end font-medium">
                  {t("recentActivity.cols.time")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {list.map((ev) => (
                <tr key={ev.id} className="hover:bg-white/2">
                  <td className="py-2.5 pe-3">
                    <div className="flex items-center gap-2">
                      <span
                        dir="ltr"
                        className="font-mono font-medium text-white"
                      >
                        {ev.ip}
                      </span>
                      {ev.countryCode && (
                        <span
                          dir="ltr"
                          className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                        >
                          {ev.countryCode}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="max-w-[200px] py-2.5 pe-3">
                    <div
                      dir="ltr"
                      className="flex items-center gap-1.5 truncate font-mono"
                    >
                      <span className="rounded bg-white/6 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-300">
                        {ev.method}
                      </span>
                      <span className="truncate text-slate-300" title={ev.path}>
                        {ev.path}
                      </span>
                    </div>
                  </td>
                  <td className="py-2.5 pe-3">
                    <span dir="ltr" className="font-mono text-slate-300">
                      {ev.serverDomain}
                    </span>
                  </td>
                  <td className="py-2.5 pe-3">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={DECISION_TONE[ev.decision] ?? "slate"}>
                        {ev.decision}
                      </Badge>
                      {ev.challenged && (
                        <span
                          title={
                            ev.challengePassed === true
                              ? t("recentActivity.challengePassed")
                              : ev.challengePassed === false
                                ? t("recentActivity.challengeFailed")
                                : t("recentActivity.challenged")
                          }
                          className={cn(
                            "inline-flex h-5 w-5 items-center justify-center rounded-full border",
                            ev.challengePassed === true
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : ev.challengePassed === false
                                ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                                : "border-indigo-500/30 bg-indigo-500/10 text-indigo-300",
                          )}
                        >
                          {ev.challengePassed === true ? (
                            <Check className="h-3 w-3" />
                          ) : ev.challengePassed === false ? (
                            <X className="h-3 w-3" />
                          ) : (
                            "?"
                          )}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-2.5 pe-3 font-mono font-semibold tabular-nums text-white">
                    {ev.riskScore}
                  </td>
                  <td className="max-w-[180px] py-2.5 pe-3 text-slate-400">
                    {ev.reason ? (
                      <DynamicText
                        text={ev.reason}
                        as="span"
                        className="block truncate"
                      />
                    ) : (
                      <span className="text-slate-600">—</span>
                    )}
                  </td>
                  <td className="py-2.5 text-end whitespace-nowrap text-slate-400">
                    {timeAgo(ev.at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
