// frontend/src/pages/dashboard/TopPanel.tsx
// ==================================================================
// أعلى المصادر/المسارات (summary.top أو GET /dashboard/top)
// Tabs: ip | path | country | asn | ipType | stage
// يعرض value + fallback للـ label + total / blocked / avgRiskScore / maxRiskScore
// ==================================================================

import { ListOrdered } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
} from "../../components/ui/kit";
import DynamicText from "../../components/DynamicText";
import type { TopBy, TopData } from "../../services/dashboardService";
import { cn, formatNumber } from "../../utils/format";
import type { Section } from "./useDashboardData";

const TABS_CONFIG: Array<{ by: TopBy; labelKey: string }> = [
  { by: "ip", labelKey: "top.tabs.ip" },
  { by: "path", labelKey: "top.tabs.path" },
  { by: "country", labelKey: "top.tabs.country" },
  { by: "asn", labelKey: "top.tabs.asn" },
  { by: "ipType", labelKey: "top.tabs.ipType" },
  { by: "stage", labelKey: "top.tabs.stage" },
];

const BAR_LEGEND: Array<{ key: string; label: string; color: string }> = [
  { key: "blocked", label: "Blocked", color: "bg-rose-400" },
  { key: "challenged", label: "Challenged", color: "bg-indigo-400" },
  { key: "other", label: "Other", color: "bg-cyan-400/70" },
];

export default function TopPanel({
  section,
  by,
  onBy,
  onRetry,
}: {
  section: Section<TopData>;
  by: TopBy;
  onBy: (by: TopBy) => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation("dashboard");
  const items = section.data?.items ?? [];
  const max = Math.max(1, ...items.map((i) => i.total));

  return (
    <Card accent className="p-5 sm:p-6" delay={150}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-indigo-400/25 bg-indigo-400/10">
            <ListOrdered className="h-4 w-4 text-indigo-300" />
          </span>
          <h3 className="text-sm font-semibold text-white sm:text-base">
            {t("top.title")}
          </h3>
        </div>

        <div className="-mx-1 max-w-full overflow-x-auto px-1 pb-0.5">
          <div
            role="group"
            className="flex w-max gap-1 rounded-xl border border-white/10 bg-white/3 p-1"
          >
            {TABS_CONFIG.map((tab) => (
              <button
                key={tab.by}
                type="button"
                aria-pressed={by === tab.by}
                onClick={() => onBy(tab.by)}
                className={cn(
                  "whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition",
                  by === tab.by
                    ? "bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/30"
                    : "text-slate-400 hover:bg-white/5 hover:text-white",
                )}
              >
                {t(tab.labelKey as never)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {section.loading && !section.data ? (
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </div>
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState icon={ListOrdered} title={t("top.empty")} description="" />
      ) : (
        <>
          <ul
            className={cn(
              "space-y-2.5 transition-opacity",
              section.loading && "opacity-60",
            )}
          >
            {items.map((item, i) => {
              const width = (item.total / max) * 100;
              const blockedW = item.total
                ? (item.blocked / item.total) * width
                : 0;
              const challengedW = item.total
                ? (item.challenged / item.total) * width
                : 0;
              const otherW = Math.max(0, width - blockedW - challengedW);

              return (
                <li
                  key={`${item.value}-${i}`}
                  className="rounded-xl border border-white/8 bg-white/3 p-3.5 transition hover:border-white/20 hover:bg-white/5"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/6 font-mono text-[11px] font-semibold text-slate-400">
                        {i + 1}
                      </span>
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span
                          dir="ltr"
                          className="truncate font-mono text-sm font-medium text-white"
                        >
                          {item.value || "—"}
                        </span>
                        {item.label && (
                          <DynamicText
                            text={item.label}
                            as="span"
                            className="truncate text-xs text-slate-400"
                          />
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-3 ps-10 text-xs tabular-nums sm:ps-0">
                      <span className="min-w-12 text-sm font-semibold text-white sm:text-end">
                        {formatNumber(item.total)}
                      </span>
                      <span className="rounded-md bg-rose-400/10 px-1.5 py-0.5 text-rose-300">
                        {formatNumber(item.blocked)} blk
                      </span>
                      <span className="text-slate-400">
                        {t("top.avgRisk", {
                          score: item.avgRiskScore.toFixed(1),
                        })}
                      </span>
                      <span className="hidden text-slate-500 sm:inline">
                        {t("top.maxRisk", { score: item.maxRiskScore })}
                      </span>
                    </div>
                  </div>

                  <div className="mt-3 flex h-2 gap-px overflow-hidden rounded-full bg-white/8">
                    {blockedW > 0 && (
                      <div
                        className="h-full bg-rose-400"
                        style={{ width: `${blockedW}%` }}
                      />
                    )}
                    {challengedW > 0 && (
                      <div
                        className="h-full bg-indigo-400"
                        style={{ width: `${challengedW}%` }}
                      />
                    )}
                    {otherW > 0 && (
                      <div
                        className="h-full bg-cyan-400/70"
                        style={{ width: `${otherW}%` }}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-white/8 pt-3.5">
            {BAR_LEGEND.map((l) => (
              <div
                key={l.key}
                className="flex items-center gap-1.5 text-[11px] text-slate-400"
              >
                <span className={cn("h-2 w-2 rounded-full", l.color)} />
                {l.label}
              </div>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}
