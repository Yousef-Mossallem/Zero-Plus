// frontend/src/pages/dashboard/TimelineChart.tsx
// ==================================================================
// الرسم الزمني (Area Chart) من summary.timeline
//  - يحافظ على كل الـ Buckets الصفرية (zero-filled) بدون حذف
//  - السلاسل: total / allowed / blocked / challenged / rateLimited / monitored
//  - Tooltip يعرض تفاصيل كل سلسلة + avgRiskScore (مع التنويه لو total = 0)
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
import { BarChart3 } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
} from "../../components/ui/kit";
import type {
  DashboardRange,
  TimelinePoint,
} from "../../services/dashboardService";
import { cn, formatNumber } from "../../utils/format";

type SeriesKey =
  "total" | "allowed" | "blocked" | "challenged" | "rateLimited" | "monitored";

const SERIES_CONFIG: Array<{ key: SeriesKey; color: string }> = [
  { key: "total", color: "#0E7490" },
  { key: "allowed", color: "#0E7490" },
  { key: "blocked", color: "#F6AEA9" },
  { key: "challenged", color: "#818cf8" },
  { key: "rateLimited", color: "#FDE293" },
  { key: "monitored", color: "#0E7490" },
];

function formatTick(iso: string, range: DashboardRange): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return range === "1h" || range === "24h"
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
}

export default function TimelineChart({
  points,
  loading,
  error,
  range,
  onRetry,
}: {
  points: TimelinePoint[] | null;
  loading: boolean;
  error: string | null;
  range: DashboardRange;
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const [active, setActive] = useState<Record<SeriesKey, boolean>>({
    total: true,
    allowed: false,
    blocked: true,
    challenged: true,
    rateLimited: false,
    monitored: false,
  });

  const series = useMemo(
    () =>
      SERIES_CONFIG.map((s) => ({
        ...s,
        label: t(`timeline.series.${s.key}` as never),
      })),
    [t],
  );

  const list = points ?? [];
  const hasData = useMemo(() => list.some((p) => p.total > 0), [list]);

  return (
    <Card accent className="p-5 sm:p-6" delay={100}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <BarChart3 className="h-5 w-5 shrink-0 text-cyan-300" />
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("timeline.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("timeline.subtitle", { count: list.length })}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {series.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => setActive((a) => ({ ...a, [s.key]: !a[s.key] }))}
              aria-pressed={active[s.key]}
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition",
                active[s.key]
                  ? "border-white/20 bg-white/8 text-white shadow-sm"
                  : "border-white/6 bg-white/2 text-slate-500 hover:border-white/12 hover:text-slate-300",
              )}
            >
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: active[s.key] ? s.color : "#5F6368" }}
              />
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {loading && !points ? (
        <Skeleton className="h-72 w-full rounded-xl" />
      ) : error && !points ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : !hasData ? (
        <EmptyState
          icon={BarChart3}
          title={t("timeline.noData")}
          description=""
        />
      ) : (
        <div
          className={cn(
            "h-72 w-full transition-opacity",
            loading && "opacity-60",
          )}
        >
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart
              data={list}
              margin={{ top: 8, right: 8, left: -12, bottom: 0 }}
            >
              <defs>
                {series.map((s) => (
                  <linearGradient
                    key={s.key}
                    id={`falvex-grad-${s.key}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.3} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid stroke="rgba(255,255,255,0.05)" vertical={false} />
              <XAxis
                dataKey="time"
                tickFormatter={(v) => formatTick(String(v), range)}
                stroke="#9AA0A6"
                fontSize={11}
                tickLine={false}
                axisLine={false}
                minTickGap={24}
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
                labelFormatter={(v) => {
                  const d = new Date(String(v));
                  return Number.isNaN(d.getTime())
                    ? String(v)
                    : d.toLocaleString();
                }}
                formatter={(value, name, item) => {
                  const pt = item?.payload as TimelinePoint | undefined;
                  if (name === "avgRiskScore") {
                    return pt && pt.total === 0
                      ? ["—", t("overview.avgRisk")]
                      : [Number(value).toFixed(1), t("overview.avgRisk")];
                  }
                  return [formatNumber(Number(value ?? 0)), String(name)];
                }}
              />
              {series
                .filter((s) => active[s.key])
                .map((s) => (
                  <Area
                    key={s.key}
                    type="monotone"
                    dataKey={s.key}
                    name={s.label}
                    stroke={s.color}
                    strokeWidth={2}
                    fill={`url(#falvex-grad-${s.key})`}
                    isAnimationActive={false}
                  />
                ))}
            </AreaChart>
          </ResponsiveContainer>
        </div>
      )}
    </Card>
  );
}
