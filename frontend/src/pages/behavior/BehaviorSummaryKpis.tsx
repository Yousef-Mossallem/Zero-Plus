// frontend/src/pages/behavior/BehaviorSummaryKpis.tsx
// ==================================================================
// 8 KPI Cards من GET /behavior/servers/:serverId/summary
//  - يعرض sumOfDailyUniqueVisitors بوضوح كمجموع للزوار الفريدين يومياً
//  - لا يعرض returningVisitorPercent لأن returningVisitorPercentSupported = false
// ==================================================================

import { Clock, Eye, LogOut, Repeat, Timer, Users } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Card, ErrorState, StatCard } from "../../components/ui/kit";
import type { BehaviorSummaryData } from "../../services/behaviorService";
import { formatNumber } from "../../utils/format";
import type { SectionState } from "./useBehaviorData";

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${String(rem).padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${remMin}m`;
}

export default function BehaviorSummaryKpis({
  section,
  onRetry,
}: {
  section: SectionState<BehaviorSummaryData>;
  onRetry: () => void;
}) {
  const { t } = useTranslation("behavior");
  const { data, loading, error } = section;

  if (error && !data) {
    return (
      <Card className="p-5">
        <ErrorState message={error} onRetry={onRetry} />
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      {data && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <span>
            {t("summary.periodLabel", {
              start: data.period.startDate,
              end: data.period.endDate,
              days: data.period.days,
            })}
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label={t("summary.visitCount")}
          value={formatNumber(data?.visitCount)}
          icon={Users}
          tone="cyan"
          loading={loading}
          delay={0}
        />
        <StatCard
          label={t("summary.pageViewCount")}
          value={formatNumber(data?.pageViewCount)}
          icon={Eye}
          tone="emerald"
          loading={loading}
          delay={40}
        />
        <StatCard
          label={t("summary.dailyUniqueSum")}
          value={formatNumber(data?.sumOfDailyUniqueVisitors)}
          hint={t("summary.dailyUniqueHint")}
          icon={Users}
          tone="indigo"
          loading={loading}
          delay={80}
        />
        <StatCard
          label={t("summary.avgSessionDuration")}
          value={data ? formatDurationMs(data.avgSessionDurationMs) : "—"}
          hint={
            data
              ? t("summary.sessionsCount", {
                  count: formatNumber(data.sessionDurationCount),
                })
              : undefined
          }
          icon={Clock}
          tone="cyan"
          loading={loading}
          delay={120}
        />
        <StatCard
          label={t("summary.bounceRate")}
          value={data ? `${data.bounceRatePercent.toFixed(1)}%` : "—"}
          hint={
            data
              ? t("summary.bounceCount", {
                  count: formatNumber(data.bounceCount),
                })
              : undefined
          }
          icon={LogOut}
          tone="amber"
          loading={loading}
          delay={160}
        />
        <StatCard
          label={t("summary.returningVisits")}
          value={formatNumber(data?.returningVisitCount)}
          icon={Repeat}
          tone="emerald"
          loading={loading}
          delay={200}
        />
        <StatCard
          label={t("summary.returningVisitRate")}
          value={data ? `${data.returningVisitPercent.toFixed(1)}%` : "—"}
          icon={Repeat}
          tone="indigo"
          loading={loading}
          delay={240}
        />
        <StatCard
          label={t("summary.totalSessionDuration")}
          value={data ? formatDurationMs(data.totalSessionDurationMs) : "—"}
          icon={Timer}
          tone="slate"
          loading={loading}
          delay={280}
        />
      </div>
    </div>
  );
}
