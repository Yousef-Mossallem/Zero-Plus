// frontend/src/pages/behavior/BehaviorTrendChart.tsx
// ==================================================================
// الاتجاه اليومي للزيارات (GET /behavior/servers/:serverId/trend)
//  - اختيار الـ Metric المعروضة داخل نفس الرسم بدون ازدحام
//  - ترتيب حسب اليوم (asc / desc) فقط كما يدعم الباك إند
//  - لا يفترض Zero-filling للأيام الغائبة
// ==================================================================

import { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ArrowDownUp, TrendingUp } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
} from "../../components/ui/kit";
import type {
  BehaviorTrendPoint,
  SortOrder,
} from "../../services/behaviorService";
import { cn, formatNumber } from "../../utils/format";
import { formatDurationMs } from "./BehaviorSummaryKpis";
import type { SectionState } from "./useBehaviorData";

type MetricKey =
  | "visitCount"
  | "pageViewCount"
  | "uniqueVisitorCount"
  | "bounceRatePercent"
  | "returningVisitCount"
  | "avgSessionDurationMs";

const METRICS: Array<{ key: MetricKey; color: string }> = [
  { key: "visitCount", color: "#0E7490" },
  { key: "pageViewCount", color: "#0E7490" },
  { key: "uniqueVisitorCount", color: "#818cf8" },
  { key: "bounceRatePercent", color: "#FDE293" },
  { key: "returningVisitCount", color: "#0E7490" },
  { key: "avgSessionDurationMs", color: "#F6AEA9" },
];

export default function BehaviorTrendChart({
  section,
  sortOrder,
  onToggleSortOrder,
  onRetry,
}: {
  section: SectionState<BehaviorTrendPoint[]>;
  sortOrder: SortOrder;
  onToggleSortOrder: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation("behavior");
  const [metric, setMetric] = useState<MetricKey>("visitCount");

  const activeMeta = useMemo(
    () => METRICS.find((m) => m.key === metric) ?? METRICS[0],
    [metric],
  );

  const points = section.data ?? [];

  return (
    <Card accent className="p-5 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <TrendingUp className="h-5 w-5 shrink-0 text-cyan-300" />
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("trend.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("trend.subtitle")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1.5">
            {METRICS.map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={() => setMetric(m.key)}
                className={cn(
                  "flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition",
                  metric === m.key
                    ? "border-white/20 bg-white/8 text-white"
                    : "border-white/6 bg-white/2 text-slate-400 hover:border-white/15 hover:text-white",
                )}
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: m.color }}
                />
                {t(`trend.metrics.${m.key}` as never)}
              </button>
            ))}
          </div>

          <Button
            size="sm"
            variant="ghost"
            icon={ArrowDownUp}
            onClick={onToggleSortOrder}
          >
            {sortOrder === "asc"
              ? t("common.oldestFirst")
              : t("common.newestFirst")}
          </Button>
        </div>
      </div>

      {section.loading && !section.data ? (
        <Skeleton className="h-72 w-full rounded-xl" />
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : points.length === 0 ? (
        <EmptyState
          icon={TrendingUp}
          title={t("trend.empty")}
          description={t("trend.emptyDesc")}
        />
      ) : (
        <div className="space-y-2">
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={points}
                margin={{ top: 8, right: 12, left: -8, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="falvex-beh-trend" x1="0" y1="0" x2="0" y2="1">
                    <stop
                      offset="0%"
                      stopColor={activeMeta.color}
                      stopOpacity={0.32}
                    />
                    <stop
                      offset="100%"
                      stopColor={activeMeta.color}
                      stopOpacity={0}
                    />
                  </linearGradient>
                </defs>
                <CartesianGrid
                  stroke="rgba(255,255,255,0.05)"
                  vertical={false}
                />
                <XAxis
                  dataKey="day"
                  stroke="#9AA0A6"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  stroke="#9AA0A6"
                  fontSize={11}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0D1013",
                    borderColor: "rgba(255,255,255,0.12)",
                    borderRadius: "12px",
                    fontSize: "12px",
                  }}
                  formatter={(value) => {
                    const num = Number(value ?? 0);
                    if (metric === "bounceRatePercent")
                      return [
                        `${num.toFixed(2)}%`,
                        t(`trend.metrics.${metric}` as never),
                      ];
                    if (metric === "avgSessionDurationMs")
                      return [
                        formatDurationMs(num),
                        t(`trend.metrics.${metric}` as never),
                      ];
                    return [
                      formatNumber(num),
                      t(`trend.metrics.${metric}` as never),
                    ];
                  }}
                />
                <Area
                  type="monotone"
                  dataKey={metric}
                  stroke={activeMeta.color}
                  strokeWidth={2}
                  fill="url(#falvex-beh-trend)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <p className="text-[11px] text-slate-500">
            {t("trend.missingDaysNote")}
          </p>
        </div>
      )}
    </Card>
  );
}
