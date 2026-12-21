// frontend/src/pages/BehaviorAnalyticsPage.tsx
// ==================================================================
// Zero Plus - Behavior Analytics Page
// مربوطة بـ backend/src/modules/behavior (8 Dashboard Endpoints):
//   verification • snippet • rotate-tracking-id
//   summary • trend • pages • flows • clicks
// الصلاحيات:
//   - behavior:view    (عرض التحليلات وحالة التتبع)
//   - behavior:snippet (عرض ونسخ السكريبت)
//   - behavior:manage  (تدوير Tracking ID)
// ==================================================================

import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  Calendar,
  Lock,
  RefreshCw,
  RotateCcw,
  Search,
  Server as ServerIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  PageHeader,
  PageShell,
  SelectInput,
  Skeleton,
  TextInput,
  type Tone,
} from "../components/ui/kit";
import { useDebounce } from "../hooks/useDebounce";
import { parseApiError } from "../services/apiError";
import { listServers, type Server } from "../services/serversService";
import { selectHasPermission, useAuthStore } from "../store/authStore";
import { cn } from "../utils/format";
import BehaviorClicksPanel from "./behavior/BehaviorClicksPanel";
import BehaviorFlowsPanel from "./behavior/BehaviorFlowsPanel";
import BehaviorPagesPanel from "./behavior/BehaviorPagesPanel";
import BehaviorSummaryKpis from "./behavior/BehaviorSummaryKpis";
import BehaviorTrendChart from "./behavior/BehaviorTrendChart";
import TrackingManagementPanel from "./behavior/TrackingManagementPanel";
import {
  defaultBehaviorFilters,
  useBehaviorData,
  utcDateOffset,
  type BehaviorFiltersState,
} from "./behavior/useBehaviorData";

type RangePreset = "7d" | "30d" | "90d" | "custom";

const STATUS_TONE: Record<string, Tone> = {
  ONLINE: "emerald",
  DEGRADED: "amber",
  OFFLINE: "rose",
  PENDING: "slate",
  MAINTENANCE: "indigo",
};

function diffDaysUtc(start: string, end: string): number | null {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${end}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e)) return null;
  return Math.round((e - s) / 86_400_000);
}

export default function BehaviorAnalyticsPage() {
  const { t } = useTranslation("behavior");

  const canView = useAuthStore(selectHasPermission("behavior:view"));
  const canSnippet = useAuthStore(selectHasPermission("behavior:snippet"));
  const canManage = useAuthStore(selectHasPermission("behavior:manage"));

  const [servers, setServers] = useState<Server[]>([]);
  const [serversLoading, setServersLoading] = useState(true);
  const [serversError, setServersError] = useState<string | null>(null);
  const [serverId, setServerId] = useState("");

  const [preset, setPreset] = useState<RangePreset>("30d");
  const [filters, setFilters] = useState<BehaviorFiltersState>(
    defaultBehaviorFilters,
  );
  const [pathInput, setPathInput] = useState("");
  const debouncedPath = useDebounce(pathInput, 350);

  // مزامنة path المفلتر بعد الـ debounce
  useEffect(() => {
    setFilters((f) =>
      f.path === debouncedPath ? f : { ...f, path: debouncedPath },
    );
  }, [debouncedPath]);

  useEffect(() => {
    let active = true;
    setServersLoading(true);
    listServers({ limit: 100, sortBy: "domain", sortOrder: "asc" })
      .then((res) => {
        if (!active) return;
        setServers(res.data);
        if (res.data.length > 0) {
          setServerId((prev) => prev || res.data[0].id);
        }
        setServersError(null);
      })
      .catch((err) => {
        if (active) setServersError(parseApiError(err).message);
      })
      .finally(() => {
        if (active) setServersLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const selectedServer = useMemo(
    () => servers.find((s) => s.id === serverId) ?? null,
    [servers, serverId],
  );

  // التحقق من نطاق التواريخ (حتى 90 يوم فرق)
  const dateError = useMemo(() => {
    if (!filters.startDate || !filters.endDate) return null;
    const diff = diffDaysUtc(filters.startDate, filters.endDate);
    if (diff === null) return t("filters.invalidDate");
    if (diff < 0) return t("filters.endBeforeStart");
    if (diff > 90) return t("filters.max90Days");
    return null;
  }, [filters.startDate, filters.endDate, t]);

  const effectiveFilters = useMemo(
    () => (dateError ? { ...filters, startDate: "", endDate: "" } : filters),
    [filters, dateError],
  );

  const behavior = useBehaviorData(serverId, effectiveFilters, {
    canView,
    canSnippet,
  });

  const applyPreset = (next: RangePreset) => {
    setPreset(next);
    if (next === "custom") return;
    const days = next === "7d" ? 6 : next === "30d" ? 29 : 89;
    setFilters((f) => ({
      ...f,
      startDate: utcDateOffset(-days),
      endDate: utcDateOffset(0),
    }));
  };

  const resetFilters = () => {
    setPreset("30d");
    setPathInput("");
    setFilters(defaultBehaviorFilters());
  };

  if (!canView) {
    return (
      <PageShell>
        <PageHeader title={t("page.title")} icon={Activity} />
        <Card className="p-8">
          <EmptyState
            icon={Lock}
            title={t("page.noAccess")}
            description={t("page.noAccessDesc")}
          />
        </Card>
      </PageShell>
    );
  }

  const loadingAny =
    behavior.summary.loading ||
    behavior.trend.loading ||
    behavior.pages.loading ||
    behavior.flows.loading ||
    behavior.clicks.loading;

  return (
    <PageShell>
      <PageHeader
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        icon={Activity}
        actions={
          <>
            {selectedServer && (
              <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/3 px-3 py-1.5 text-xs">
                <span dir="ltr" className="font-mono font-semibold text-white">
                  {selectedServer.domain}
                </span>
                <Badge tone={STATUS_TONE[selectedServer.status] ?? "slate"} dot>
                  {selectedServer.status}
                </Badge>
              </div>
            )}

            <div className="w-52">
              <SelectInput
                value={serverId}
                disabled={serversLoading || servers.length === 0}
                onChange={(e) => setServerId(e.target.value)}
              >
                {servers.length === 0 ? (
                  <option value="">{t("page.noServersOpt")}</option>
                ) : (
                  servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.domain}
                    </option>
                  ))
                )}
              </SelectInput>
            </div>

            <Button
              variant="ghost"
              icon={RefreshCw}
              disabled={!serverId || loadingAny}
              onClick={behavior.reloadAll}
            >
              {t("page.refresh")}
            </Button>
          </>
        }
      />

      {serversLoading ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : serversError ? (
        <Card className="p-6">
          <ErrorState
            message={serversError}
            onRetry={() => window.location.reload()}
          />
        </Card>
      ) : servers.length === 0 ? (
        <Card className="p-8">
          <EmptyState
            icon={ServerIcon}
            title={t("page.noServersTitle")}
            description={t("page.noServersDesc")}
            action={
              <Link to="/servers">
                <Button variant="primary">{t("page.addServerCta")}</Button>
              </Link>
            }
          />
        </Card>
      ) : (
        <>
          {/* شريط الفلاتر المشتركة */}
          <Card className="p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex rounded-xl border border-white/10 bg-[#0D1013]/80 p-1">
                  {(["7d", "30d", "90d", "custom"] as RangePreset[]).map(
                    (p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => applyPreset(p)}
                        className={cn(
                          "rounded-lg px-2.5 py-1 text-xs font-semibold transition",
                          preset === p
                            ? "bg-[#0E7490]/20 text-[#0E7490]"
                            : "text-slate-400 hover:text-white",
                        )}
                      >
                        {t(`filters.presets.${p}` as never)}
                      </button>
                    ),
                  )}
                </div>

                {preset === "custom" && (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5 text-xs text-slate-400">
                      <Calendar className="h-3.5 w-3.5" />
                      <input
                        type="date"
                        value={filters.startDate}
                        onChange={(e) =>
                          setFilters((f) => ({
                            ...f,
                            startDate: e.target.value,
                          }))
                        }
                        className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-white outline-none focus:border-cyan-400/50"
                      />
                      <span>→</span>
                      <input
                        type="date"
                        value={filters.endDate}
                        onChange={(e) =>
                          setFilters((f) => ({ ...f, endDate: e.target.value }))
                        }
                        className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-white outline-none focus:border-cyan-400/50"
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-52">
                  <Search className="pointer-events-none absolute start-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                  <TextInput
                    dir="ltr"
                    value={pathInput}
                    placeholder={t("filters.pathPlaceholder")}
                    onChange={(e) => setPathInput(e.target.value)}
                    className="ps-8"
                  />
                </div>

                <div className="w-28">
                  <SelectInput
                    value={String(filters.limit)}
                    onChange={(e) =>
                      setFilters((f) => ({
                        ...f,
                        limit: Number(e.target.value) || 20,
                      }))
                    }
                  >
                    {[10, 20, 50, 100].map((n) => (
                      <option key={n} value={n} className="bg-[#0D1013]">
                        {t("filters.limitOpt", { n })}
                      </option>
                    ))}
                  </SelectInput>
                </div>

                <Button
                  size="sm"
                  variant="ghost"
                  icon={RotateCcw}
                  onClick={resetFilters}
                >
                  {t("filters.reset")}
                </Button>
              </div>
            </div>

            {dateError && (
              <p className="mt-2 text-xs text-rose-300">{dateError}</p>
            )}
          </Card>

          {/* 1. Tracking Management */}
          <TrackingManagementPanel
            verification={behavior.verification}
            snippet={behavior.snippet}
            canSnippet={canSnippet}
            canManage={canManage}
            onRetryVerification={behavior.reloadAll}
            onRetrySnippet={behavior.retrySnippet}
            onRotate={behavior.rotateTrackingId}
          />

          {/* 2. Summary KPIs */}
          <BehaviorSummaryKpis
            section={behavior.summary}
            onRetry={behavior.reloadAll}
          />

          {/* 3. Traffic Trend */}
          <BehaviorTrendChart
            section={behavior.trend}
            sortOrder={filters.trendSortOrder}
            onToggleSortOrder={() =>
              setFilters((f) => ({
                ...f,
                trendSortOrder: f.trendSortOrder === "asc" ? "desc" : "asc",
              }))
            }
            onRetry={behavior.reloadAll}
          />

          {/* 4. Pages Analytics */}
          <BehaviorPagesPanel
            section={behavior.pages}
            sortBy={filters.pagesSortBy}
            sortOrder={filters.pagesSortOrder}
            onSortBy={(v) => setFilters((f) => ({ ...f, pagesSortBy: v }))}
            onSortOrder={(v) =>
              setFilters((f) => ({ ...f, pagesSortOrder: v }))
            }
            onRetry={behavior.reloadAll}
          />

          {/* 5. User Navigation Flow */}
          <BehaviorFlowsPanel
            section={behavior.flows}
            sortOrder={filters.flowsSortOrder}
            onToggleSortOrder={() =>
              setFilters((f) => ({
                ...f,
                flowsSortOrder: f.flowsSortOrder === "desc" ? "asc" : "desc",
              }))
            }
            onRetry={behavior.reloadAll}
          />

          {/* 6. Click & Rage-Click Analytics */}
          <BehaviorClicksPanel
            section={behavior.clicks}
            sortBy={filters.clicksSortBy}
            sortOrder={filters.clicksSortOrder}
            onSortBy={(v) => setFilters((f) => ({ ...f, clicksSortBy: v }))}
            onSortOrder={(v) =>
              setFilters((f) => ({ ...f, clicksSortOrder: v }))
            }
            onRetry={behavior.reloadAll}
          />
        </>
      )}
    </PageShell>
  );
}
