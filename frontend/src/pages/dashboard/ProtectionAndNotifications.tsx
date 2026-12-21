// frontend/src/pages/dashboard/ProtectionAndNotifications.tsx
// ==================================================================
// كارت حالة الحماية (summary.protection) + معاينة الإشعارات (summary.notifications)
// ==================================================================

import { Link } from "react-router-dom";
import {
  Bell,
  BrainCircuit,
  CheckCircle2,
  Shield,
  TrendingUp,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Badge, Card, EmptyState, Skeleton } from "../../components/ui/kit";
import DynamicText from "../../components/DynamicText";
import type { DashboardSummaryData } from "../../services/dashboardService";
import { cn, formatNumber, timeAgo } from "../../utils/format";

export function ProtectionStatusCard({
  protection,
  loading,
}: {
  protection: DashboardSummaryData["protection"] | null;
  loading: boolean;
}) {
  const { t } = useTranslation("dashboard");

  const items = [
    {
      key: "policy",
      label: t("protection.policyConfigured"),
      enabled: protection?.policyConfigured ?? false,
      Icon: Shield,
    },
    {
      key: "ai",
      label: t("protection.aiAnomaly"),
      enabled: protection?.aiAnomalyEnabled ?? false,
      Icon: BrainCircuit,
    },
    {
      key: "surge",
      label: t("protection.surgeDetection"),
      enabled: protection?.surgeDetectionEnabled ?? false,
      Icon: TrendingUp,
    },
  ];

  return (
    <Card accent className="p-5" delay={150}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
          <Shield className="h-4 w-4 text-emerald-400" />
          {t("protection.title")}
        </h3>
        <Link
          to="/policies"
          className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
        >
          {t("protection.manage")}
        </Link>
      </div>

      {loading && !protection ? (
        <Skeleton className="h-28 w-full rounded-xl" />
      ) : (
        <div className="space-y-2.5">
          {items.map(({ key, label, enabled, Icon }) => (
            <div
              key={key}
              className="flex items-center justify-between rounded-xl border border-white/6 bg-white/2 px-3 py-2.5"
            >
              <span className="flex items-center gap-2 text-xs font-medium text-slate-300">
                <Icon className="h-3.5 w-3.5 text-slate-400" />
                {label}
              </span>
              <Badge tone={enabled ? "emerald" : "slate"}>
                <span className="inline-flex items-center gap-1">
                  {enabled ? (
                    <CheckCircle2 className="h-3 w-3" />
                  ) : (
                    <XCircle className="h-3 w-3" />
                  )}
                  {enabled ? t("protection.enabled") : t("protection.disabled")}
                </span>
              </Badge>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function NotificationsPreviewCard({
  notifications,
  loading,
}: {
  notifications: DashboardSummaryData["notifications"] | null;
  loading: boolean;
}) {
  const { t } = useTranslation("dashboard");
  const latest = notifications?.latest ?? [];
  const unread = notifications?.unread ?? 0;

  return (
    <Card accent className="p-5" delay={200}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
            <Bell className="h-4 w-4 text-cyan-400" />
            {t("notifications.title")}
          </h3>
          <span className="rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[10px] font-medium text-slate-400">
            {t("common.orgWide")}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {unread > 0 && (
            <span className="rounded-full border border-cyan-500/30 bg-cyan-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-cyan-200">
              {formatNumber(unread)}
            </span>
          )}
          <Link
            to="/notifications"
            className="text-xs font-medium text-cyan-300 hover:text-cyan-200"
          >
            {t("notifications.viewAll")}
          </Link>
        </div>
      </div>

      {loading && !notifications ? (
        <Skeleton className="h-28 w-full rounded-xl" />
      ) : latest.length === 0 ? (
        <EmptyState
          icon={Bell}
          title={t("notifications.empty")}
          description=""
        />
      ) : (
        <ul className="space-y-2">
          {latest.map((n) => (
            <li
              key={n.id}
              className="flex items-start justify-between gap-3 rounded-xl border border-white/6 bg-white/2 px-3 py-2.5"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      n.severity >= 3
                        ? "bg-rose-400"
                        : n.severity === 2
                          ? "bg-amber-400"
                          : "bg-cyan-400",
                    )}
                  />
                  <DynamicText
                    text={n.title}
                    as="p"
                    className="truncate text-xs font-medium text-white"
                  />
                </div>
                <p className="mt-0.5 ps-4 font-mono text-[10px] text-slate-500">
                  {n.type}
                </p>
              </div>
              <span className="shrink-0 text-[11px] text-slate-400">
                {timeAgo(n.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
