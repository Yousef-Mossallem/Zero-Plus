// frontend/src/components/EventsTable.tsx
// ==================================================================
// FALVEX - Events Table (Compact View)
//
// بيعرض أهم معلومات الحدث فقط:
//   Time • IP (+ Country + IP type) • Request (method + path + reason)
//   Server • Risk • Decision • Challenge
//
// - الترتيب بالضغط على عنوان العمود (الحقول المدعومة فقط في الباك)
// - الضغط على الصف بيفتح التفاصيل الكاملة (GET /events/:id)
// - حالات Loading / Empty منفصلة عن Error (الـ Error بيتعرض في الصفحة)
// ==================================================================

import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  ShieldQuestion,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import RiskGauge from "./RiskGauge";
import { Badge, DecisionBadge, EmptyState, Skeleton } from "./ui/kit";
import DynamicText from "./DynamicText";
import { cn, formatDateTime, timeAgo, truncate } from "../utils/format";
import type { EventSortBy, SecurityEvent } from "../services/eventsService";

interface EventsTableProps {
  events: SecurityEvent[];
  loading: boolean;
  sortBy: EventSortBy;
  sortOrder: "asc" | "desc";
  onSort: (field: EventSortBy) => void;
  onRowClick: (event: SecurityEvent) => void;
  /** بيتعرض لما مفيش نتائج */
  emptyAction?: React.ReactNode;
  /** عنوان/وصف مخصصين لحالة الفاضي (بحث / فلاتر / لا أحداث) */
  emptyTitle?: string;
  emptyDescription?: string;
}

type ColumnKey =
  | "time"
  | "ip"
  | "request"
  | "server"
  | "risk"
  | "decision"
  | "challenge"
  | "";

// الأعمدة اللي ينفع الترتيب بيها (الباك بيدعمها بس)
const SORTABLE: Partial<Record<ColumnKey, EventSortBy>> = {
  time: "createdAt",
  ip: "ipAddress",
  server: "serverId",
  risk: "riskScore",
  decision: "decision",
};

const COLUMNS: ColumnKey[] = [
  "time",
  "ip",
  "request",
  "server",
  "risk",
  "decision",
  "challenge",
  "",
];

const METHOD_TONE: Record<string, string> = {
  GET: "text-emerald-400",
  POST: "text-cyan-400",
  PUT: "text-amber-400",
  PATCH: "text-amber-400",
  DELETE: "text-rose-400",
  OPTIONS: "text-slate-400",
  HEAD: "text-slate-400",
};

function SortIcon({
  active,
  order,
}: {
  active: boolean;
  order: "asc" | "desc";
}) {
  if (!active) return <ArrowUpDown className="h-3 w-3 opacity-40" />;
  return order === "asc" ? (
    <ArrowUp className="h-3 w-3 text-cyan-400" />
  ) : (
    <ArrowDown className="h-3 w-3 text-cyan-400" />
  );
}

function ChallengeCell({ event }: { event: SecurityEvent }) {
  const { t } = useTranslation("events");
  if (!event.isChallenged) {
    return (
      <span className="text-xs text-slate-600">
        {t("table.notChallenged")}
      </span>
    );
  }
  if (event.challengePassed === true)
    return <Badge tone="emerald">{t("table.passed")}</Badge>;
  if (event.challengePassed === false)
    return <Badge tone="rose">{t("table.failed")}</Badge>;
  return <Badge tone="amber">{t("table.pending")}</Badge>;
}

export default function EventsTable({
  events,
  loading,
  sortBy,
  sortOrder,
  onSort,
  onRowClick,
  emptyAction,
  emptyTitle,
  emptyDescription,
}: EventsTableProps) {
  const { t } = useTranslation("events");

  // نوع الـ IP جاي من الباك (قيمة ديناميكية): لو مفيش ترجمة بيتعرض زي ما هو
  const ts = t as unknown as (key: string, opts?: object) => string;
  const ipTypeLabel = (type?: string | null) =>
    type
      ? ts(`ipTypes.${type}`, { defaultValue: type.replace("_", " / ") })
      : null;

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-205 text-start">
        <thead>
          <tr className="border-b border-white/6">
            {COLUMNS.map((col) => {
              const field = SORTABLE[col];
              const label = col ? t(`table.columns.${col}` as never) : "";
              return (
                <th
                  key={col || "actions"}
                  className="px-5 py-3 text-start text-[11px] font-semibold uppercase tracking-wider text-slate-500"
                >
                  {field ? (
                    <button
                      type="button"
                      onClick={() => onSort(field)}
                      className={cn(
                        "inline-flex items-center gap-1.5 hover:text-slate-300",
                        sortBy === field && "text-slate-300",
                      )}
                    >
                      {label}
                      <SortIcon active={sortBy === field} order={sortOrder} />
                    </button>
                  ) : (
                    label
                  )}
                </th>
              );
            })}
          </tr>
        </thead>

        <tbody>
          {/* ---------- Loading skeleton ---------- */}
          {loading &&
            events.length === 0 &&
            Array.from({ length: 8 }).map((_, i) => (
              <tr key={i} className="border-b border-white/4">
                {COLUMNS.map((c, j) => (
                  <td key={`${c}-${j}`} className="px-5 py-4">
                    <Skeleton className="h-4 w-full max-w-30" />
                  </td>
                ))}
              </tr>
            ))}

          {/* ---------- Rows ---------- */}
          {events.map((event, index) => (
            <tr
              key={event.id}
              onClick={() => onRowClick(event)}
              style={{ animationDelay: `${Math.min(index, 12) * 25}ms` }}
              className={cn(
                "falvex-anim-fade-up group cursor-pointer border-b border-white/4 hover:bg-white/3",
                loading && "opacity-60",
              )}
            >
              <td className="px-5 py-3.5">
                <p className="whitespace-nowrap text-sm text-slate-200">
                  {timeAgo(event.createdAt)}
                </p>
                <p className="whitespace-nowrap text-[11px] text-slate-600">
                  {formatDateTime(event.createdAt)}
                </p>
              </td>

              <td className="px-5 py-3.5">
                <p
                  dir="ltr"
                  className="text-start font-mono text-sm text-white"
                >
                  {event.ipAddress}
                </p>
                <p className="text-[11px] text-slate-500">
                  {[event.countryCode, ipTypeLabel(event.ipType)]
                    .filter(Boolean)
                    .join(" · ") || "—"}
                </p>
              </td>

              <td className="max-w-60 px-5 py-3.5">
                {/* الـ method + المسار: تقنيين فبيفضلوا LTR */}
                <p
                  dir="ltr"
                  className="truncate text-start font-mono text-sm text-slate-200"
                  title={event.path}
                >
                  <span
                    className={cn(
                      "me-2 font-semibold",
                      METHOD_TONE[event.method] ?? "text-slate-400",
                    )}
                  >
                    {event.method}
                  </span>
                  {truncate(event.path, 36)}
                </p>
                {event.reasonSummary && (
                  <p
                    dir="auto"
                    className="truncate text-[11px] text-slate-500"
                    title={event.reasonSummary}
                  >
                    <DynamicText text={event.reasonSummary} />
                  </p>
                )}
              </td>

              <td className="px-5 py-3.5">
                <span dir="ltr" className="block text-sm text-slate-400">
                  {event.server?.domain ?? "—"}
                </span>
                <span
                  dir="ltr"
                  title={event.id}
                  className="block max-w-40 truncate font-mono text-[10px] text-slate-600"
                >
                  {truncate(event.id, 14)}
                </span>
              </td>

              <td className="px-5 py-3.5">
                <RiskGauge score={event.riskScore} />
              </td>

              <td className="px-5 py-3.5">
                <DecisionBadge decision={event.decision} />
              </td>

              <td className="px-5 py-3.5">
                <ChallengeCell event={event} />
              </td>

              <td className="px-3 py-3.5 text-slate-600">
                <ChevronRight className="h-4 w-4 transition-transform rtl:rotate-180 group-hover:text-cyan-400 ltr:group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* ---------- Empty ---------- */}
      {!loading && events.length === 0 && (
        <EmptyState
          icon={ShieldQuestion}
          title={emptyTitle ?? t("table.empty.title")}
          description={emptyDescription ?? t("table.empty.description")}
          action={emptyAction}
        />
      )}
    </div>
  );
}
