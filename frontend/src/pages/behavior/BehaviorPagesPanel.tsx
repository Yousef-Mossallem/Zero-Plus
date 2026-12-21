// frontend/src/pages/behavior/BehaviorPagesPanel.tsx
// ==================================================================
// تحليلات الصفحات (GET /behavior/servers/:serverId/pages)
//   - 3 قوائم مستقلة: popularPages / longestDwellPages / exitPages
//   - خيارات الفرز تتوافق مع سلوك الـ Backend الفعلي لكل قائمة
// ==================================================================

import { useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Clock, FileText, LogOut } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  EmptyState,
  ErrorState,
  SelectInput,
  Skeleton,
} from "../../components/ui/kit";
import type {
  BehaviorPagesData,
  SortOrder,
} from "../../services/behaviorService";
import { cn, formatNumber } from "../../utils/format";
import { formatDurationMs } from "./BehaviorSummaryKpis";
import type { BehaviorFiltersState, SectionState } from "./useBehaviorData";

type PageTab = "popular" | "dwell" | "exit";

const POPULAR_SORT_OPTIONS: Array<BehaviorFiltersState["pagesSortBy"]> = [
  "pageViews",
  "avgDwellMs",
  "maxDwellMs",
  "exitCount",
  "exitRate",
  "avgScrollDepth",
  "longPauseCount",
];

export default function BehaviorPagesPanel({
  section,
  sortBy,
  sortOrder,
  onSortBy,
  onSortOrder,
  onRetry,
}: {
  section: SectionState<BehaviorPagesData>;
  sortBy: BehaviorFiltersState["pagesSortBy"];
  sortOrder: SortOrder;
  onSortBy: (v: BehaviorFiltersState["pagesSortBy"]) => void;
  onSortOrder: (v: SortOrder) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation("behavior");
  const [tab, setTab] = useState<PageTab>("popular");

  const popular = section.data?.popularPages ?? [];
  const dwell = section.data?.longestDwellPages ?? [];
  const exits = section.data?.exitPages ?? [];

  return (
    <Card accent className="p-5 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <FileText className="h-5 w-5 shrink-0 text-indigo-300" />
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("pages.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("pages.subtitle")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl border border-white/10 bg-white/3 p-1">
            {(
              [
                {
                  id: "popular",
                  label: t("pages.tabs.popular"),
                  Icon: FileText,
                },
                { id: "dwell", label: t("pages.tabs.dwell"), Icon: Clock },
                { id: "exit", label: t("pages.tabs.exit"), Icon: LogOut },
              ] as const
            ).map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setTab(id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition",
                  tab === id
                    ? "bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/30"
                    : "text-slate-400 hover:text-white",
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </div>

          {tab === "popular" && (
            <>
              <div className="w-40">
                <SelectInput
                  value={sortBy}
                  onChange={(e) =>
                    onSortBy(
                      e.target.value as BehaviorFiltersState["pagesSortBy"],
                    )
                  }
                >
                  {POPULAR_SORT_OPTIONS.map((opt) => (
                    <option key={opt} value={opt} className="bg-[#0D1013]">
                      {t(`pages.sort.${opt}` as never)}
                    </option>
                  ))}
                </SelectInput>
              </div>
              <div className="w-28">
                <SelectInput
                  value={sortOrder}
                  onChange={(e) => onSortOrder(e.target.value as SortOrder)}
                >
                  <option value="desc" className="bg-[#0D1013]">
                    {t("common.desc")}
                  </option>
                  <option value="asc" className="bg-[#0D1013]">
                    {t("common.asc")}
                  </option>
                </SelectInput>
              </div>
            </>
          )}

          {tab === "exit" && (
            <div className="w-40">
              <SelectInput
                value={sortBy === "exitRate" ? "exitRate" : "exitCount"}
                onChange={(e) =>
                  onSortBy(
                    e.target.value as BehaviorFiltersState["pagesSortBy"],
                  )
                }
              >
                <option value="exitCount" className="bg-[#0D1013]">
                  {t("pages.sort.exitCount")}
                </option>
                <option value="exitRate" className="bg-[#0D1013]">
                  {t("pages.sort.exitRate")}
                </option>
              </SelectInput>
            </div>
          )}
        </div>
      </div>

      {section.loading && !section.data ? (
        <Skeleton className="h-72 w-full rounded-xl" />
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : tab === "popular" ? (
        popular.length === 0 ? (
          <EmptyState icon={FileText} title={t("pages.empty")} description="" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-start text-xs">
              <thead>
                <tr className="border-b border-white/8 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.path")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.views")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.avgDwell")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.maxDwell")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.entries")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.exits")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.exitRate")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.scrollDepth")}
                  </th>
                  <th className="pb-2.5 text-end font-medium">
                    {t("pages.cols.longPauses")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {popular.map((p) => (
                  <tr key={p.path} className="hover:bg-white/2">
                    <td
                      dir="ltr"
                      className="max-w-[220px] truncate py-2.5 pe-3 font-mono font-medium text-white"
                      title={p.path}
                    >
                      {p.path}
                    </td>
                    <td className="py-2.5 pe-3 font-mono font-semibold text-cyan-300">
                      {formatNumber(p.pageViews)}
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-slate-200">
                      {formatDurationMs(p.avgDwellMs)}
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-slate-400">
                      {formatDurationMs(p.maxDwellMs)}
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-emerald-300">
                      {formatNumber(p.entryCount)}
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-amber-300">
                      {formatNumber(p.exitCount)}
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-white">
                      {p.exitRatePercent.toFixed(1)}%
                    </td>
                    <td className="py-2.5 pe-3 font-mono text-slate-200">
                      {p.avgScrollDepth.toFixed(1)}%
                    </td>
                    <td className="py-2.5 text-end font-mono text-slate-300">
                      {formatNumber(p.longPauseCount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : tab === "dwell" ? (
        dwell.length === 0 ? (
          <EmptyState icon={Clock} title={t("pages.empty")} description="" />
        ) : (
          <div className="space-y-4">
            <p className="text-xs text-slate-400">{t("pages.dwellNote")}</p>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={dwell.slice(0, 10)}
                  layout="vertical"
                  margin={{ top: 4, right: 20, left: 10, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="rgba(255,255,255,0.05)"
                    horizontal={false}
                  />
                  <XAxis
                    type="number"
                    stroke="#9AA0A6"
                    fontSize={11}
                    tickFormatter={(v) => formatDurationMs(Number(v))}
                  />
                  <YAxis
                    type="category"
                    dataKey="path"
                    width={160}
                    stroke="#9AA0A6"
                    fontSize={11}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#0D1013",
                      borderColor: "rgba(255,255,255,0.12)",
                      borderRadius: "10px",
                      fontSize: "12px",
                    }}
                    formatter={(v) => [
                      formatDurationMs(Number(v ?? 0)),
                      t("pages.cols.avgDwell"),
                    ]}
                  />
                  <Bar
                    dataKey="avgDwellMs"
                    fill="#0E7490"
                    radius={[0, 6, 6, 0]}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        )
      ) : exits.length === 0 ? (
        <EmptyState icon={LogOut} title={t("pages.empty")} description="" />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={exits.slice(0, 10)}
                layout="vertical"
                margin={{ top: 4, right: 20, left: 10, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="rgba(255,255,255,0.05)"
                  horizontal={false}
                />
                <XAxis type="number" stroke="#9AA0A6" fontSize={11} unit="%" />
                <YAxis
                  type="category"
                  dataKey="path"
                  width={150}
                  stroke="#9AA0A6"
                  fontSize={11}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "#0D1013",
                    borderColor: "rgba(255,255,255,0.12)",
                    borderRadius: "10px",
                    fontSize: "12px",
                  }}
                  formatter={(v) => [
                    `${Number(v ?? 0).toFixed(1)}%`,
                    t("pages.cols.exitRate"),
                  ]}
                />
                <Bar
                  dataKey="exitRatePercent"
                  fill="#F6AEA9"
                  radius={[0, 6, 6, 0]}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-start text-xs">
              <thead>
                <tr className="border-b border-white/8 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.path")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.exits")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("pages.cols.views")}
                  </th>
                  <th className="pb-2.5 text-end font-medium">
                    {t("pages.cols.exitRate")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {exits.map((p) => (
                  <tr key={p.path} className="hover:bg-white/2">
                    <td
                      dir="ltr"
                      className="max-w-[180px] truncate py-2 pe-3 font-mono text-white"
                      title={p.path}
                    >
                      {p.path}
                    </td>
                    <td className="py-2 pe-3 font-mono text-amber-300">
                      {formatNumber(p.exitCount)}
                    </td>
                    <td className="py-2 pe-3 font-mono text-slate-300">
                      {formatNumber(p.pageViews)}
                    </td>
                    <td className="py-2 text-end font-mono font-semibold text-rose-300">
                      {p.exitRatePercent.toFixed(1)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}
