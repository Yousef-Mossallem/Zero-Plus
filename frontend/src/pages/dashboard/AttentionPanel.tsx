// frontend/src/pages/dashboard/AttentionPanel.tsx
// ==================================================================
// قسم "تحتاج انتباهك" (summary.attention)
// يعرض الحالات المكتشفة من الـ Backend مع ربطها بالمسارات الموجودة فقط
// ==================================================================

import { Link } from "react-router-dom";
import {
  AlertOctagon,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Info,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Card, Skeleton } from "../../components/ui/kit";
import DynamicText from "../../components/DynamicText";
import type {
  AttentionItem,
  AttentionSeverity,
} from "../../services/dashboardService";
import { cn, formatNumber } from "../../utils/format";

const SEVERITY_STYLE: Record<
  AttentionSeverity,
  { border: string; iconBg: string; badge: string; Icon: typeof AlertOctagon }
> = {
  critical: {
    border: "border-rose-500/35 bg-rose-500/8",
    iconBg: "bg-rose-500/15 text-rose-300",
    badge: "bg-rose-500/20 text-rose-200 border-rose-500/30",
    Icon: AlertOctagon,
  },
  warning: {
    border: "border-amber-400/30 bg-amber-400/8",
    iconBg: "bg-amber-400/15 text-amber-300",
    badge: "bg-amber-400/20 text-amber-200 border-amber-400/30",
    Icon: AlertTriangle,
  },
  info: {
    border: "border-cyan-400/25 bg-cyan-400/8",
    iconBg: "bg-cyan-400/15 text-cyan-300",
    badge: "bg-cyan-400/20 text-cyan-200 border-cyan-400/30",
    Icon: Info,
  },
};

/** ربط أكواد التنبيه بالمسارات الموجودة فعلاً في التطبيق */
function getActionTarget(
  code: string,
): { to: string; labelKey: string } | null {
  switch (code) {
    case "NO_SERVERS":
    case "SERVERS_OFFLINE":
    case "SERVERS_DEGRADED":
    case "MONITOR_ONLY_SERVERS":
    case "AI_MODEL_FAILED":
    case "BEHAVIOR_MODEL_FAILED":
      return { to: "/servers", labelKey: "attention.actions.servers" };
    case "SURGE_DETECTED":
      return { to: "/policies", labelKey: "attention.actions.policies" };
    default:
      return null;
  }
}

export default function AttentionPanel({
  items,
  loading,
}: {
  items: AttentionItem[] | null;
  loading: boolean;
}) {
  const { t } = useTranslation("dashboard");

  if (loading && !items) {
    return (
      <Card className="p-5">
        <Skeleton className="h-20 w-full rounded-xl" />
      </Card>
    );
  }

  const list = items ?? [];

  return (
    <Card accent className="p-5 sm:p-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          {list.length > 0 ? (
            <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-amber-300" />
          ) : (
            <CheckCircle2 className="h-4.5 w-4.5 shrink-0 text-emerald-300" />
          )}
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t("attention.title")}
            </h3>
            <p className="text-xs text-slate-400">{t("attention.subtitle")}</p>
          </div>
        </div>
        {list.length > 0 && (
          <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-0.5 font-mono text-xs font-semibold text-slate-200">
            {list.length}
          </span>
        )}
      </div>

      {list.length === 0 ? (
        <div className="flex items-center gap-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-200">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>{t("attention.allClear")}</span>
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {list.map((item) => {
            const st = SEVERITY_STYLE[item.severity] ?? SEVERITY_STYLE.info;
            const Icon = st.Icon;
            const action = getActionTarget(item.code);

            return (
              <div
                key={item.code}
                className={cn(
                  "flex flex-col justify-between gap-3 rounded-xl border p-4",
                  st.border,
                )}
              >
                <div className="flex items-start gap-2.5">
                  <Icon
                    className={cn(
                      "mt-0.5 h-4 w-4 shrink-0",
                      item.severity === "critical"
                        ? "text-rose-400"
                        : item.severity === "warning"
                          ? "text-amber-300"
                          : "text-cyan-300",
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <DynamicText
                        text={item.title}
                        as="p"
                        className="text-sm font-semibold text-white"
                      />
                      {typeof item.count === "number" && (
                        <span
                          className={cn(
                            "rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold",
                            st.badge,
                          )}
                        >
                          {formatNumber(item.count)}
                        </span>
                      )}
                    </div>
                    <DynamicText
                      text={item.message}
                      as="p"
                      className="mt-1 text-xs text-slate-300/90"
                    />
                  </div>
                </div>

                {action && (
                  <div className="flex justify-end">
                    <Link
                      to={action.to}
                      className="inline-flex items-center gap-1 text-xs font-medium text-cyan-300 hover:text-cyan-200"
                    >
                      {t(action.labelKey as never)}
                      <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
                    </Link>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
