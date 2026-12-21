// frontend/src/pages/behavior/BehaviorClicksPanel.tsx
// ==================================================================
// تفاعلات المستخدمين المجمعة (GET /behavior/servers/:serverId/clicks)
//  - يعرض Top Clicked Elements و Most Rage-Clicked Elements
//  - فرز حسب clickCount أو rageClickCount
//  - لا يدّعي وجود Heatmap أو Session Replay (بيانات مجمّعة فقط)
// ==================================================================

import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Flame, MousePointerClick } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  EmptyState,
  ErrorState,
  SelectInput,
  Skeleton,
} from "../../components/ui/kit";
import type {
  BehaviorClickItem,
  SortOrder,
} from "../../services/behaviorService";
import { formatNumber } from "../../utils/format";
import type { BehaviorFiltersState, SectionState } from "./useBehaviorData";

export default function BehaviorClicksPanel({
  section,
  sortBy,
  sortOrder,
  onSortBy,
  onSortOrder,
  onRetry,
}: {
  section: SectionState<BehaviorClickItem[]>;
  sortBy: BehaviorFiltersState["clicksSortBy"];
  sortOrder: SortOrder;
  onSortBy: (v: BehaviorFiltersState["clicksSortBy"]) => void;
  onSortOrder: (v: SortOrder) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation("behavior");
  const items = section.data ?? [];

  const chartData = items.slice(0, 10).map((c) => ({
    ...c,
    displayLabel: `${c.elementLabel} (${c.path})`,
  }));

  return (
    <Card accent className="p-5 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-500/20 bg-amber-500/10 text-amber-300">
            <MousePointerClick className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("clicks.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("clicks.subtitle")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-40">
            <SelectInput
              value={sortBy}
              onChange={(e) =>
                onSortBy(e.target.value as BehaviorFiltersState["clicksSortBy"])
              }
            >
              <option value="clickCount" className="bg-[#0D1013]">
                {t("clicks.sort.clickCount")}
              </option>
              <option value="rageClickCount" className="bg-[#0D1013]">
                {t("clicks.sort.rageClickCount")}
              </option>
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
        </div>
      </div>

      {section.loading && !section.data ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={MousePointerClick}
          title={t("clicks.empty")}
          description=""
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                layout="vertical"
                margin={{ top: 4, right: 20, left: 10, bottom: 0 }}
              >
                <CartesianGrid
                  stroke="rgba(255,255,255,0.05)"
                  horizontal={false}
                />
                <XAxis type="number" stroke="#9AA0A6" fontSize={11} />
                <YAxis
                  type="category"
                  dataKey="elementLabel"
                  width={130}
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
                />
                <Bar
                  dataKey="clickCount"
                  name={t("clicks.cols.clicks")}
                  fill="#0E7490"
                  radius={[0, 6, 6, 0]}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="rageClickCount"
                  name={t("clicks.cols.rageClicks")}
                  fill="#F6AEA9"
                  radius={[0, 6, 6, 0]}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>

          <div className="max-h-72 overflow-auto">
            <table className="w-full text-start text-xs">
              <thead>
                <tr className="border-b border-white/8 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("clicks.cols.element")}
                  </th>
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("clicks.cols.path")}
                  </th>
                  <th className="pb-2.5 pe-3 text-end font-medium">
                    {t("clicks.cols.clicks")}
                  </th>
                  <th className="pb-2.5 text-end font-medium">
                    {t("clicks.cols.rageClicks")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {items.map((c, idx) => (
                  <tr
                    key={`${c.path}-${c.elementLabel}-${idx}`}
                    className="hover:bg-white/2"
                  >
                    <td
                      className="max-w-[160px] truncate py-2.5 pe-3 font-medium text-white"
                      title={c.elementLabel}
                    >
                      {c.elementLabel}
                    </td>
                    <td
                      dir="ltr"
                      className="max-w-[140px] truncate py-2.5 pe-3 font-mono text-slate-400"
                      title={c.path}
                    >
                      {c.path}
                    </td>
                    <td className="py-2.5 pe-3 text-end font-mono font-semibold text-cyan-300">
                      {formatNumber(c.clickCount)}
                    </td>
                    <td className="py-2.5 text-end font-mono">
                      <span
                        className={
                          c.rageClickCount > 0
                            ? "inline-flex items-center gap-1 font-semibold text-rose-300"
                            : "text-slate-500"
                        }
                      >
                        {c.rageClickCount > 0 && <Flame className="h-3 w-3" />}
                        {formatNumber(c.rageClickCount)}
                      </span>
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
