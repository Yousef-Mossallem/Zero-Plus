// frontend/src/pages/behavior/BehaviorFlowsPanel.tsx
// ==================================================================
// مسارات تنقل المستخدمين (GET /behavior/servers/:serverId/flows)
//  - رسم Sankey-style SVG يربط Source Path → Destination Path بسُمك نسبي
//  - جدول بديل واضح مع إمكانية الترتيب (asc / desc حسب transitionCount)
// ==================================================================

import { useMemo, useState } from "react";
import { ArrowDownUp, ArrowRight, GitBranch } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
} from "../../components/ui/kit";
import type {
  BehaviorFlowItem,
  SortOrder,
} from "../../services/behaviorService";
import { formatNumber } from "../../utils/format";
import type { SectionState } from "./useBehaviorData";

export default function BehaviorFlowsPanel({
  section,
  sortOrder,
  onToggleSortOrder,
  onRetry,
}: {
  section: SectionState<BehaviorFlowItem[]>;
  sortOrder: SortOrder;
  onToggleSortOrder: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation("behavior");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const items = section.data ?? [];

  // نرسم أعلى 10 انتقالات في المخطط البصري ليبقى واضحاً ومقروءاً
  const diagram = useMemo(() => {
    const top = items.slice(0, 10);
    const sources = Array.from(new Set(top.map((i) => i.sourcePath)));
    const dests = Array.from(new Set(top.map((i) => i.destinationPath)));
    const maxCount = Math.max(1, ...top.map((i) => i.transitionCount));
    const rows = Math.max(sources.length, dests.length, 1);
    const height = Math.max(220, rows * 44);
    return { top, sources, dests, maxCount, height };
  }, [items]);

  return (
    <Card accent className="p-5 sm:p-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/20 bg-emerald-500/10 text-emerald-300">
            <GitBranch className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("flows.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("flows.subtitle")}
            </p>
          </div>
        </div>

        <Button
          size="sm"
          variant="ghost"
          icon={ArrowDownUp}
          onClick={onToggleSortOrder}
        >
          {sortOrder === "desc"
            ? t("flows.highestFirst")
            : t("flows.lowestFirst")}
        </Button>
      </div>

      {section.loading && !section.data ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState icon={GitBranch} title={t("flows.empty")} description="" />
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Flow Diagram (Sankey-style SVG) */}
          <div
            dir="ltr"
            className="overflow-x-auto rounded-2xl border border-white/8 bg-[#0D1013] p-4"
          >
            <div className="mb-2 flex justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <span>{t("flows.sourceCol")}</span>
              <span>{t("flows.destCol")}</span>
            </div>
            <svg
              viewBox={`0 0 600 ${diagram.height}`}
              className="w-full min-w-[440px]"
            >
              {/* Links */}
              {diagram.top.map((flow, idx) => {
                const sIdx = diagram.sources.indexOf(flow.sourcePath);
                const dIdx = diagram.dests.indexOf(flow.destinationPath);
                const sy =
                  ((sIdx + 0.5) / diagram.sources.length) * diagram.height;
                const dy =
                  ((dIdx + 0.5) / diagram.dests.length) * diagram.height;
                const strokeW = Math.max(
                  2,
                  (flow.transitionCount / diagram.maxCount) * 14,
                );
                const active = hoveredIdx === null || hoveredIdx === idx;
                return (
                  <path
                    key={`${flow.sourcePath}->${flow.destinationPath}-${idx}`}
                    d={`M 185 ${sy} C 300 ${sy}, 300 ${dy}, 415 ${dy}`}
                    fill="none"
                    stroke={hoveredIdx === idx ? "#0E7490" : "#0E7490"}
                    strokeOpacity={active ? 0.5 : 0.12}
                    strokeWidth={strokeW}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    className="cursor-pointer transition-opacity"
                  >
                    <title>{`${flow.sourcePath} → ${flow.destinationPath}: ${formatNumber(flow.transitionCount)}`}</title>
                  </path>
                );
              })}

              {/* Source Nodes */}
              {diagram.sources.map((src, idx) => {
                const y =
                  ((idx + 0.5) / diagram.sources.length) * diagram.height;
                return (
                  <g key={`src-${src}`} transform={`translate(0, ${y - 14})`}>
                    <rect
                      width="185"
                      height="28"
                      rx="8"
                      fill="rgba(14,116,144,0.12)"
                      stroke="rgba(14,116,144,0.35)"
                    />
                    <text
                      x="10"
                      y="18"
                      fill="#E8EAED"
                      fontSize="11"
                      fontFamily="monospace"
                    >
                      {src.length > 22 ? `${src.slice(0, 21)}…` : src}
                    </text>
                  </g>
                );
              })}

              {/* Destination Nodes */}
              {diagram.dests.map((dst, idx) => {
                const y = ((idx + 0.5) / diagram.dests.length) * diagram.height;
                return (
                  <g key={`dst-${dst}`} transform={`translate(415, ${y - 14})`}>
                    <rect
                      width="185"
                      height="28"
                      rx="8"
                      fill="rgba(14,116,144,0.1)"
                      stroke="rgba(14,116,144,0.35)"
                    />
                    <text
                      x="10"
                      y="18"
                      fill="#E8EAED"
                      fontSize="11"
                      fontFamily="monospace"
                    >
                      {dst.length > 22 ? `${dst.slice(0, 21)}…` : dst}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Companion Table */}
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-start text-xs">
              <thead>
                <tr className="border-b border-white/8 text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("flows.sourceCol")}
                  </th>
                  <th className="pb-2.5 pe-2 font-medium" />
                  <th className="pb-2.5 pe-3 font-medium">
                    {t("flows.destCol")}
                  </th>
                  <th className="pb-2.5 text-end font-medium">
                    {t("flows.transitionsCol")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {items.map((f, idx) => (
                  <tr
                    key={`${f.sourcePath}-${f.destinationPath}-${idx}`}
                    onMouseEnter={() => setHoveredIdx(idx)}
                    onMouseLeave={() => setHoveredIdx(null)}
                    className="hover:bg-white/3"
                  >
                    <td
                      dir="ltr"
                      className="max-w-[150px] truncate py-2.5 pe-2 font-mono text-slate-200"
                      title={f.sourcePath}
                    >
                      {f.sourcePath}
                    </td>
                    <td className="py-2.5 pe-2 text-slate-500">
                      <ArrowRight className="h-3.5 w-3.5" />
                    </td>
                    <td
                      dir="ltr"
                      className="max-w-[150px] truncate py-2.5 pe-3 font-mono text-cyan-300"
                      title={f.destinationPath}
                    >
                      {f.destinationPath}
                    </td>
                    <td className="py-2.5 text-end font-mono font-semibold text-white">
                      {formatNumber(f.transitionCount)}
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
