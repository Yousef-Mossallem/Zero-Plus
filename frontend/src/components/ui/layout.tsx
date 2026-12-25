// frontend/src/components/ui/layout.tsx
// الهيكل العام والكروت والـ Badges — "Signal Room" edition
// نفس الـ API بالظبط: أي صفحة بتستخدم Card/StatCard/Badge هتاخد الشكل الجديد

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { cn } from "../../utils/format";
import type { Decision } from "../../services/types";
import { TONE_BADGE, TONE_TEXT, type IconType, type Tone } from "./tones";

// ==================================================================
// PageShell
// ==================================================================

export function PageShell({ children }: { children: ReactNode }) {
  return (
    <main className="relative z-10 min-w-0 flex-1 px-4 pb-14 pt-20 sm:px-6 lg:px-10 lg:pt-8">
      <div className="falvex-page-enter mx-auto w-full max-w-[1480px] space-y-5">
        {children}
      </div>
    </main>
  );
}

// ==================================================================
// PageHeader — oversized editorial title + instrument index
// ==================================================================

export function PageHeader({
  icon: Icon,
  title,
  subtitle,
  actions,
}: {
  icon: IconType;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="falvex-anim-fade-up flex flex-col gap-5 border-b border-white/[0.07] pb-5 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <Icon className="h-5 w-5 shrink-0 text-signal-300" />
        <div className="min-w-0">
          <h1 className="truncate font-display text-[24px] font-normal leading-tight tracking-[-0.03em] text-white sm:text-[30px]">
            {title}
          </h1>
          {subtitle && (
            <p className="mt-1.5 max-w-2xl text-[12px] leading-relaxed text-slate-400">
              {subtitle}
            </p>
          )}
        </div>
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  );
}

// ==================================================================
// Card — the instrument panel
// ==================================================================

export function Card({
  children,
  className,
  delay = 0,
  accent = false,
  hover = false,
}: {
  children: ReactNode;
  className?: string;
  /** تأخير الانيميشن بالـ ms (للظهور المتتابع) */
  delay?: number;
  /** خط لامع أعلى الكارت */
  accent?: boolean;
  /** حركة رفع خفيفة عند الهوفر */
  hover?: boolean;
}) {
  return (
    <div
      style={{ animationDelay: `${delay}ms` }}
      className={cn(
        "falvex-anim-fade-up falvex-panel relative overflow-hidden",
        hover && "falvex-panel-hover",
        className,
      )}
    >
      {accent && (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-signal-400/80 via-blue-500/60 to-indigo-500/60" />
      )}
      {children}
    </div>
  );
}

// ==================================================================
// StatCard — telemetry readout
// ==================================================================

export function StatCard({
  label,
  value,
  icon: Icon,
  tone = "cyan",
  hint,
  loading = false,
  delay = 0,
}: {
  label: string;
  value: ReactNode;
  icon: IconType;
  tone?: Tone;
  hint?: string;
  loading?: boolean;
  delay?: number;
}) {
  return (
    <Card delay={delay} hover className="group relative p-5">
      {/* index */}
      <span className="pointer-events-none absolute end-3 top-3 font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
        /
      </span>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-mono text-[9px] font-medium uppercase tracking-[0.18em] text-slate-500">
            {label}
          </p>
          {loading ? (
            <div className="falvex-skeleton mt-3 h-9 w-24 rounded-sm" />
          ) : (
            <p className="mt-2.5 truncate font-display text-[28px] font-normal leading-none tracking-[-0.02em] text-white tabular-nums">
              {value}
            </p>
          )}
          {hint && (
            <p className="mt-2.5 truncate text-[11px] leading-relaxed text-slate-500">
              {hint}
            </p>
          )}
        </div>
        <Icon
          className={cn(
            "mt-0.5 h-5 w-5 shrink-0 transition-transform duration-300 group-hover:-translate-y-0.5",
            TONE_TEXT[tone],
          )}
        />
      </div>

      {/* signal underline grows on hover */}
      <div className="absolute inset-x-0 bottom-0 h-px w-0 bg-gradient-to-r from-signal-400 to-transparent transition-all duration-500 group-hover:w-full" />
    </Card>
  );
}

// ==================================================================
// Badge — clipped chip
// ==================================================================

export function Badge({
  tone = "slate",
  children,
  dot = false,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[9.5px] font-medium uppercase tracking-[0.1em]",
        TONE_BADGE[tone],
        className,
      )}
    >
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

/** Badge جاهز لقرار الـ Gateway */
const DECISION_TONE: Record<Decision, Tone> = {
  ALLOW: "emerald",
  MONITOR: "cyan",
  RATE_LIMIT: "amber",
  CHALLENGE: "indigo",
  BLOCK: "rose",
};

export function DecisionBadge({ decision }: { decision: Decision }) {
  const { t } = useTranslation("events");
  return (
    <Badge tone={DECISION_TONE[decision] ?? "slate"} dot>
      {t(`decision.${decision}`, { defaultValue: decision.replace("_", " ") })}
    </Badge>
  );
}

// ==================================================================
// KeyValue row
// ==================================================================

export function KeyValue({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-white/5 py-2.5 last:border-0">
      <span className="shrink-0 font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-slate-500">
        {label}
      </span>
      <span
        dir="auto"
        className={cn(
          "min-w-0 break-all text-end text-sm text-slate-200",
          mono && "font-mono text-xs",
        )}
      >
        {children ?? "—"}
      </span>
    </div>
  );
}

// ==================================================================
// SignalRule — a tiny divider with a live dot, used by sections
// ==================================================================

export function SignalRule({ label }: { label?: string }) {
  return (
    <div className="flex items-center gap-3">
      <span className="h-1.5 w-1.5 rounded-full bg-signal-400" />
      {label && (
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-slate-500">
          {label}
        </span>
      )}
      <span className="h-px flex-1 bg-linear-to-r from-white/10 to-transparent" />
    </div>
  );
}
