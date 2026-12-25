// frontend/src/components/ui/feedback.tsx
// حالات التحميل والفاضي والخطأ + الـ Pagination

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Inbox,
  RefreshCw,
} from "lucide-react";

import { cn } from "../../utils/format";
import { Button } from "./controls";
import type { IconType } from "./tones";

// ==================================================================
// Skeleton / Empty / Error states
// ==================================================================

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("falvex-skeleton rounded-md", className)} />;
}

export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
}: {
  icon?: IconType;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="falvex-anim-fade-in flex flex-col items-center justify-center px-6 py-16 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white/4 text-slate-500 ring-1 ring-white/8">
        <Icon className="h-7 w-7" />
      </div>
      <p className="mt-4 text-base font-semibold text-white">{title}</p>
      {description && (
        <p className="mt-1 max-w-sm text-sm text-slate-500">{description}</p>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function ErrorState({
  title,
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  const { t } = useTranslation("common");
  return (
    <div className="falvex-anim-fade-in flex flex-col items-center justify-center px-6 py-16 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-500/10 text-rose-400 ring-1 ring-rose-500/20">
        <AlertCircle className="h-7 w-7" />
      </div>
      <p className="mt-4 text-base font-semibold text-white">
        {title ?? t("ui.somethingWrong", "Something went wrong")}
      </p>
      <p dir="auto" className="mt-1 max-w-md text-sm text-slate-400">
        {message}
      </p>
      {onRetry && (
        <Button className="mt-5" icon={RefreshCw} onClick={onRetry}>
          {t("actions.tryAgain", "Try again")}
        </Button>
      )}
    </div>
  );
}

// ==================================================================
// Pagination
// ==================================================================

export function PaginationBar({
  page,
  totalPages,
  total,
  limit,
  onPage,
  onLimit,
  disabled = false,
}: {
  page: number;
  totalPages: number;
  total: number;
  limit: number;
  onPage: (page: number) => void;
  onLimit?: (limit: number) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("common");
  const from = total === 0 ? 0 : (page - 1) * limit + 1;
  const to = Math.min(page * limit, total);

  return (
    <div className="flex flex-col items-center justify-between gap-3 border-t border-white/6 px-5 py-3.5 sm:flex-row">
      <p className="text-xs text-slate-500">
        {t("ui.showing", "Showing")}{" "}
        <span className="text-slate-300">
          {from}–{to}
        </span>{" "}
        {t("ui.of", "of")}{" "}
        <span className="text-slate-300">{total.toLocaleString("en-US")}</span>
      </p>

      <div className="flex items-center gap-3">
        {onLimit && (
          <select
            value={limit}
            disabled={disabled}
            onChange={(e) => onLimit(Number(e.target.value))}
            className="rounded-lg border border-white/10 bg-white/3 px-2 py-1 text-xs text-slate-300 outline-none"
          >
            {[10, 20, 50, 100].map((n) => (
              <option key={n} value={n} className="bg-[#0D1013]">
                {n} / {t("ui.perPage", "page")}
              </option>
            ))}
          </select>
        )}

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled || page <= 1}
            onClick={() => onPage(page - 1)}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/3 text-slate-400 transition hover:border-white/20 hover:bg-white/8 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            aria-label={t("ui.prevPage", "Previous page")}
          >
            <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
          </button>
          <span className="min-w-20 rounded-lg border border-white/6 bg-white/2 px-2.5 py-1 text-center text-xs text-slate-400 tabular-nums">
            {t("ui.page", "Page")}{" "}
            <span className="font-semibold text-white">{page}</span> /{" "}
            {Math.max(1, totalPages)}
          </span>
          <button
            type="button"
            disabled={disabled || page >= totalPages}
            onClick={() => onPage(page + 1)}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/3 text-slate-400 transition hover:border-white/20 hover:bg-white/8 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            aria-label={t("ui.nextPage", "Next page")}
          >
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </button>
        </div>
      </div>
    </div>
  );
}
