// frontend/src/pages/dashboard/ThreatMap.tsx
// ==================================================================
// توزيع التهديدات حسب الدولة من summary.threatMap
//  - يعرض الدول (حتى 8 في summary) + unknownCountryTotal + otherCountryTotal
//  - يستخدم threatLevel و blockRate القادمين مباشرة من الـ Backend
//  - اختيار دولة يعرض تفاصيلها في لوحة جانبية/مختصرة
// ==================================================================

import { useMemo, useState } from "react";
import { Globe2, HelpCircle, Layers, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Card,
  EmptyState,
  ErrorState,
  Skeleton,
} from "../../components/ui/kit";
import type {
  DashboardSummaryData,
  ThreatCountry,
  ThreatLevel,
} from "../../services/dashboardService";
import { cn, formatNumber } from "../../utils/format";

const LEVEL_STYLES: Record<
  ThreatLevel,
  { tile: string; dot: string; bar: string; badge: string; text: string }
> = {
  critical: {
    tile: "border-rose-500/35 bg-linear-to-br from-rose-500/12 via-rose-500/5 to-transparent hover:border-rose-400/55",
    dot: "bg-rose-500",
    bar: "bg-rose-400",
    badge: "bg-rose-500/15 text-rose-300 border-rose-500/25",
    text: "text-rose-300",
  },
  high: {
    tile: "border-orange-400/30 bg-linear-to-br from-orange-400/10 via-orange-400/4 to-transparent hover:border-orange-400/50",
    dot: "bg-orange-400",
    bar: "bg-orange-400",
    badge: "bg-orange-400/15 text-orange-300 border-orange-400/25",
    text: "text-orange-300",
  },
  medium: {
    tile: "border-amber-300/25 bg-linear-to-br from-amber-300/8 via-amber-300/3 to-transparent hover:border-amber-300/45",
    dot: "bg-amber-300",
    bar: "bg-amber-300",
    badge: "bg-amber-300/15 text-amber-200 border-amber-300/25",
    text: "text-amber-200",
  },
  low: {
    tile: "border-emerald-400/20 bg-linear-to-br from-emerald-400/8 via-emerald-400/3 to-transparent hover:border-emerald-400/40",
    dot: "bg-emerald-400",
    bar: "bg-emerald-400",
    badge: "bg-emerald-400/15 text-emerald-300 border-emerald-400/25",
    text: "text-emerald-300",
  },
};

const ORDER: ThreatLevel[] = ["critical", "high", "medium", "low"];

function getCountryName(code: string, lang = "en"): string {
  try {
    return (
      new Intl.DisplayNames([lang], { type: "region" }).of(
        code.toUpperCase(),
      ) ?? code
    );
  } catch {
    return code;
  }
}

export default function ThreatMap({
  threatMap,
  loading,
  error,
  onRetry,
}: {
  threatMap: DashboardSummaryData["threatMap"] | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const { t, i18n } = useTranslation("dashboard");
  const lang = i18n.language?.startsWith("ar") ? "ar" : "en";
  const [selectedCode, setSelectedCode] = useState<string | null>(null);

  const countries = useMemo(
    () => [...(threatMap?.countries ?? [])].sort((a, b) => b.total - a.total),
    [threatMap],
  );

  const selected: ThreatCountry | null = useMemo(() => {
    if (!countries.length) return null;
    return countries.find((c) => c.code === selectedCode) ?? countries[0];
  }, [countries, selectedCode]);

  const counts = useMemo(() => {
    const map: Record<ThreatLevel, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
    };
    for (const c of countries) {
      if (map[c.threatLevel] !== undefined) map[c.threatLevel] += 1;
    }
    return map;
  }, [countries]);

  const unknownTotal = threatMap?.unknownCountryTotal ?? 0;
  const otherTotal = threatMap?.otherCountryTotal ?? 0;
  const hasAny = countries.length > 0 || unknownTotal > 0 || otherTotal > 0;

  return (
    <Card accent className="p-5 sm:p-6" delay={200}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Globe2 className="h-5 w-5 shrink-0 text-cyan-300" />
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("threatMap.title")}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {t("threatMap.subtitle")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {ORDER.map((lvl) => {
            const s = LEVEL_STYLES[lvl];
            return (
              <span
                key={lvl}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium",
                  s.badge,
                )}
              >
                <span className={cn("h-1.5 w-1.5 rounded-full", s.dot)} />
                {t(`threatMap.levels.${lvl}` as never)}
                <span className="font-mono text-[11px] opacity-80">
                  ({counts[lvl]})
                </span>
              </span>
            );
          })}
        </div>
      </div>

      {loading && !threatMap ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
      ) : error && !threatMap ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : !hasAny ? (
        <EmptyState icon={Globe2} title={t("threatMap.empty")} description="" />
      ) : (
        <div
          className={cn(
            "space-y-4 transition-opacity",
            loading && "opacity-60",
          )}
        >
          {countries.length > 0 && (
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:col-span-2">
                {countries.map((c) => {
                  const l = LEVEL_STYLES[c.threatLevel] ?? LEVEL_STYLES.low;
                  const name = getCountryName(c.code, lang);
                  const blockedPct = Math.max(
                    0,
                    Math.min(100, c.blockRate * 100),
                  );
                  const isActive = selected?.code === c.code;
                  return (
                    <button
                      key={c.code}
                      type="button"
                      onClick={() => setSelectedCode(c.code)}
                      className={cn(
                        "flex flex-col justify-between rounded-2xl border p-3.5 text-start transition-all",
                        l.tile,
                        isActive && "ring-2 ring-cyan-400/50",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          dir="ltr"
                          className="inline-flex items-center rounded-md border border-white/10 bg-white/5 px-2 py-0.5 font-mono text-xs font-bold text-white"
                        >
                          {c.code.toUpperCase()}
                        </span>
                        <span className={cn("h-2 w-2 rounded-full", l.dot)} />
                      </div>
                      <p className="mt-2 truncate text-xs font-medium text-slate-200">
                        {name}
                      </p>
                      <p className="mt-0.5 font-mono text-base font-bold tabular-nums text-white">
                        {formatNumber(c.total)}
                      </p>
                      <div className="mt-2">
                        <div className="mb-1 flex items-center justify-between text-[11px]">
                          <span className={l.text}>
                            {blockedPct.toFixed(1)}%
                          </span>
                          <span className="text-slate-500">
                            {formatNumber(c.blocked)}
                          </span>
                        </div>
                        <div className="h-1.5 overflow-hidden rounded-full bg-white/8">
                          <div
                            className={cn("h-full rounded-full", l.bar)}
                            style={{ width: `${blockedPct}%` }}
                          />
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* لوحة تفاصيل الدولة المختارة */}
              {selected && (
                <div className="flex flex-col justify-between rounded-2xl border border-white/10 bg-white/3 p-4">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
                        {t("threatMap.selectedCountry")}
                      </span>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] font-medium",
                          (
                            LEVEL_STYLES[selected.threatLevel] ??
                            LEVEL_STYLES.low
                          ).badge,
                        )}
                      >
                        {t(`threatMap.levels.${selected.threatLevel}` as never)}
                      </span>
                    </div>
                    <h4 className="mt-2 text-lg font-bold text-white">
                      {getCountryName(selected.code, lang)}{" "}
                      <span
                        dir="ltr"
                        className="font-mono text-xs text-slate-400"
                      >
                        ({selected.code.toUpperCase()})
                      </span>
                    </h4>
                  </div>

                  <dl className="mt-4 space-y-2.5 border-t border-white/8 pt-3 text-xs">
                    <div className="flex justify-between">
                      <dt className="text-slate-400">
                        {t("threatMap.details.total")}
                      </dt>
                      <dd className="font-mono font-semibold text-white">
                        {formatNumber(selected.total)}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">
                        {t("threatMap.details.blocked")}
                      </dt>
                      <dd className="font-mono font-semibold text-rose-300">
                        {formatNumber(selected.blocked)}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">
                        {t("threatMap.details.challenged")}
                      </dt>
                      <dd className="font-mono font-semibold text-indigo-300">
                        {formatNumber(selected.challenged)}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">
                        {t("threatMap.details.blockRate")}
                      </dt>
                      <dd className="font-mono font-semibold text-white">
                        {(selected.blockRate * 100).toFixed(1)}%
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          )}

          {/* Unknown & Other Countries Totals */}
          <div className="flex flex-wrap items-center gap-3 border-t border-white/8 pt-3 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/3 px-3 py-1.5">
              <HelpCircle className="h-3.5 w-3.5 text-slate-400" />
              {t("threatMap.unknown", { count: formatNumber(unknownTotal) })}
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-white/8 bg-white/3 px-3 py-1.5">
              <Layers className="h-3.5 w-3.5 text-cyan-400" />
              {t("threatMap.other", { count: formatNumber(otherTotal) })}
            </span>
            {countries.length > 0 && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                <ShieldAlert className="h-3.5 w-3.5" />
                {t("threatMap.topLimitNote", { count: countries.length })}
              </span>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
