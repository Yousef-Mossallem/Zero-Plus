// frontend/src/pages/ReportsPage.tsx
// ==================================================================
// Zero Plus - Reports Page (التقارير + شات المساعد)
// مربوطة بـ backend/modules/reports:
//   GET /reports (فلاتر + pagination + summary) • POST /reports • GET /reports/:id
//   DELETE /reports/:id (OWNER/ADMIN + reports:delete) • POST /reports/chat
// الحالات: PENDING → GENERATING → READY | FAILED
// اللحظي: حدث السوكيت report:status + Polling احتياطي أثناء التوليد
// الفورم/الـ Drawer/الشات/Markdown في فولدر reports/
// ==================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  FilePlus2,
  FileText,
  MessageSquareText,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { useToast } from "../components/ui/Toast";
import {
  Button,
  Card,
  Drawer,
  EmptyState,
  ErrorState,
  PageHeader,
  PageShell,
  PaginationBar,
  SelectInput,
  Skeleton,
  TextInput,
} from "../components/ui/kit";
import { parseApiError } from "../services/apiError";
import {
  listReports,
  type CreatedReport,
  type Report,
  type ReportSocketPayload,
  type ReportStatus,
  type ReportTypeInput,
  type ReportsQuery,
} from "../services/reportsService";
import { listServers, type Server } from "../services/serversService";
import { SocketEvents, getSocket } from "../services/socket";
import {
  selectHasPermission,
  selectUserRole,
  useAuthStore,
} from "../store/authStore";
import { cn, formatNumber, localInputToIso } from "../utils/format";
import ChatPanel from "./reports/ChatPanel";
import CreateReportModal from "./reports/CreateReportModal";
import ReportDrawer from "./reports/ReportDrawer";
import ReportCard from "./reports/ReportCard";
import {
  FILTER_REPORT_TYPES,
  MANAGE_ROLES,
  TYPE_META,
  isInProgress,
} from "./reports/shared";

type Summary = Partial<Record<ReportStatus, number>>;

/** حماية: payload السوكيت جاي من الشبكة */
function isReportPayload(v: unknown): v is ReportSocketPayload {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.status === "string" &&
    typeof o.action === "string"
  );
}

export default function ReportsPage() {
  const { t } = useTranslation(["reports", "common"]);
  const toast = useToast();
  const role = useAuthStore(selectUserRole);
  const canView = useAuthStore(selectHasPermission("reports:view"));
  const canCreate = useAuthStore(selectHasPermission("reports:create"));
  const canDeletePermission = useAuthStore(
    selectHasPermission("reports:delete"),
  );
  const canViewBehavior = useAuthStore(
    selectHasPermission("behavior:view"),
  );
  const canDelete =
    canDeletePermission &&
    role !== null &&
    MANAGE_ROLES.includes(role);

  // ---------------- filters / paging / sorting ----------------
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [serverId, setServerId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [sortBy, setSortBy] = useState<NonNullable<ReportsQuery["sortBy"]>>(
    "createdAt",
  );
  const [sortOrder, setSortOrder] = useState<
    NonNullable<ReportsQuery["sortOrder"]>
  >("desc");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(10);

  // ---------------- data ----------------
  const [reports, setReports] = useState<Report[]>([]);
  const [pagination, setPagination] = useState({ total: 0, totalPages: 1 });
  const [summary, setSummary] = useState<Summary>({});
  const [servers, setServers] = useState<Server[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // ---------------- UI ----------------
  const [creating, setCreating] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatReport, setChatReport] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const reqId = useRef(0);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const startIso = localInputToIso(startDate);
  const endIso = localInputToIso(endDate);
  const dateRangeInvalid = Boolean(
    startIso &&
      endIso &&
      new Date(startIso).getTime() > new Date(endIso).getTime(),
  );

  const query = useMemo<ReportsQuery>(
    () => ({
      page,
      limit,
      sortBy,
      sortOrder,
      ...(status && { status: status as ReportStatus }),
      ...(type && { type: type as ReportTypeInput }),
      ...(serverId && { serverId }),
      ...(!dateRangeInvalid && startIso && { startDate: startIso }),
      ...(!dateRangeInvalid && endIso && { endDate: endIso }),
    }),
    [
      page,
      limit,
      status,
      type,
      serverId,
      sortBy,
      sortOrder,
      startIso,
      endIso,
      dateRangeInvalid,
    ],
  );

  /** silent=true للتحديثات اللحظية/Polling: من غير skeleton ولا توست */
  const load = useCallback(
    async (silent = false) => {
      const id = ++reqId.current;
      if (!silent) setLoading(true);
      try {
        const res = await listReports(query);
        if (id !== reqId.current) return;
        setReports(res.data);
        setPagination({
          total: res.pagination.total,
          totalPages: res.pagination.totalPages,
        });
        setSummary(res.summary);
        setError(null);
        // لو الصفحة الحالية فضيت بعد حذف/فلتر، ارجع لآخر صفحة متاحة
        if (
          res.data.length === 0 &&
          res.pagination.total > 0 &&
          page > res.pagination.totalPages
        ) {
          setPage(res.pagination.totalPages);
        }
      } catch (err) {
        if (id !== reqId.current) return;
        const { message } = parseApiError(err);
        if (!silent) {
          setError(message);
          toast.error(
            t("reports:toast.loadFailed", "Failed to load reports"),
            message,
          );
        }
      } finally {
        if (id === reqId.current && !silent) setLoading(false);
      }
    },
    [query, page, toast, t],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    listServers({ limit: 100, sortBy: "domain", sortOrder: "asc" })
      .then((res) => setServers(res.data))
      .catch(() => {});
  }, []);

  // ---------------- Socket: report:status ----------------
  // نحتفظ بآخر load في ref عشان المستمع مايتسجلش من جديد مع كل تغيير فلتر
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const socket = getSocket();
    const onStatus = (payload: unknown) => {
      if (!isReportPayload(payload)) return;

      if (payload.action === "deleted") {
        setReports((prev) => prev.filter((r) => r.id !== payload.id));
        if (selectedIdRef.current === payload.id) {
          setSelectedId(null);
          toast.info(t("reports:toast.deleted", "This report was deleted"));
        }
        void loadRef.current(true); // الأعداد والصفحات
        return;
      }

      if (payload.action === "status_changed") {
        // تحديث فوري للصف (الحالة + رسالة الخطأ) قبل ما نجيب الملخص من الباك
        setReports((prev) =>
          prev.map((r) =>
            r.id === payload.id
              ? {
                  ...r,
                  status: payload.status,
                  errorMessage: payload.errorMessage,
                  updatedAt: payload.updatedAt,
                }
              : r,
          ),
        );
      }
      // created / READY / FAILED: نجيب القايمة والأعداد والملخص من الباك
      void loadRef.current(true);
    };

    socket.on(SocketEvents.REPORT_STATUS, onStatus);
    return () => {
      socket.off(SocketEvents.REPORT_STATUS, onStatus);
    };
  }, [toast, t]);

  // ---------------- Polling fallback ----------------
  // لو السوكيت مش متاح/متأخر، بنتابع القائمة أثناء وجود تقارير قيد التوليد.
  const hasInProgress =
    reports.some((r) => isInProgress(r.status)) ||
    (summary.PENDING ?? 0) + (summary.GENERATING ?? 0) > 0;

  useEffect(() => {
    if (!hasInProgress) return;
    const id = window.setInterval(() => {
      void loadRef.current(true);
    }, 4000);
    return () => window.clearInterval(id);
  }, [hasInProgress]);

  // ---------------- helpers ----------------
  const hasFilters = Boolean(
    status || type || serverId || startDate || endDate,
  );
  const clearFilters = () => {
    setStatus("");
    setType("");
    setServerId("");
    setStartDate("");
    setEndDate("");
    setPage(1);
  };
  const selectedFromList = selectedId
    ? (reports.find((r) => r.id === selectedId) ?? null)
    : null;
  const total = Object.values(summary).reduce((n, v) => n + (v ?? 0), 0);

  const tabs: { value: string; label: string; count: number; dot: string }[] = [
    {
      value: "",
      label: t("reports:page.all", "All"),
      count: total,
      dot: "bg-cyan-400",
    },
    {
      value: "READY",
      label: t("reports:status.READY", "Ready"),
      count: summary.READY ?? 0,
      dot: "bg-emerald-400",
    },
    {
      value: "GENERATING",
      label: t("reports:status.GENERATING", "Generating"),
      count: summary.GENERATING ?? 0,
      dot: "bg-amber-400",
    },
    {
      value: "PENDING",
      label: t("reports:status.PENDING", "Pending"),
      count: summary.PENDING ?? 0,
      dot: "bg-slate-400",
    },
    {
      value: "FAILED",
      label: t("reports:status.FAILED", "Failed"),
      count: summary.FAILED ?? 0,
      dot: "bg-rose-400",
    },
  ];
  const firstLoad = loading && reports.length === 0;

  const handleCreated = (created: CreatedReport) => {
    setSelectedId(created.id);
    const filtersActive = Boolean(
      status || type || serverId || startDate || endDate || page !== 1,
    );
    // نخلي التقرير الجديد ظاهر في القائمة، ونحدّثها
    setStatus("");
    setType("");
    setServerId("");
    setStartDate("");
    setEndDate("");
    setPage(1);
    if (!filtersActive) void load(true);
  };

  const openGeneralChat = () => {
    setChatReport(null);
    setChatOpen(true);
  };

  const openReportChat = (report: Report) => {
    setSelectedId(null);
    setChatReport({ id: report.id, title: report.title });
    setChatOpen(true);
  };

  return (
    <PageShell>
      <PageHeader
        icon={FileText}
        title={t("reports:page.title", "Reports")}
        subtitle={t(
          "reports:page.subtitle",
          "AI-written security reports for your traffic.",
        )}
        actions={
          <>
            <Button
              icon={RefreshCw}
              loading={loading && reports.length > 0}
              onClick={() => void load()}
            >
              {t("common:actions.refresh", "Refresh")}
            </Button>
            {canCreate && (
              <Button
                variant="primary"
                icon={FilePlus2}
                onClick={() => setCreating(true)}
              >
                {t("reports:page.newReport", "New report")}
              </Button>
            )}
          </>
        }
      />

      {/* ---------- Assistant banner ---------- */}
      <Card
        accent
        className="bg-linear-to-r from-cyan-500/10 via-transparent to-indigo-500/10"
      >
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3.5">
            <Bot className="h-6 w-6 shrink-0 text-cyan-300" />
            <div>
              <p className="text-sm font-semibold text-white">
                {t("reports:page.assistantTitle", "Security assistant")}
              </p>
              <p className="mt-0.5 text-xs text-slate-400">
                {t(
                  "reports:page.assistantDesc",
                  "Ask about attacks, blocked IPs or traffic patterns, and get answers from your own data.",
                )}
              </p>
            </div>
          </div>
          <Button icon={MessageSquareText} onClick={openGeneralChat}>
            {t("reports:page.startChat", "Start a chat")}
          </Button>
        </div>
      </Card>

      {/* ---------- Status tabs + secondary filters ---------- */}
      <div className="space-y-3">
        <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
          {tabs.map((tItem) => {
            const active = status === tItem.value;
            return (
              <button
                key={tItem.label}
                type="button"
                onClick={() => {
                  setStatus(tItem.value);
                  setPage(1);
                }}
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium transition",
                  active
                    ? "border-cyan-400/40 bg-cyan-500/15 text-white shadow-lg shadow-cyan-500/10"
                    : "border-white/10 bg-white/3 text-slate-400 hover:border-white/20 hover:text-white",
                )}
              >
                <span
                  className={cn(
                    "h-2 w-2 rounded-full",
                    tItem.dot,
                    tItem.value === "GENERATING" &&
                      tItem.count > 0 &&
                      "animate-pulse",
                  )}
                />
                {tItem.label}
                <span
                  className={cn(
                    "rounded-md px-1.5 text-xs",
                    active
                      ? "bg-white/15 text-white"
                      : "bg-white/5 text-slate-500",
                  )}
                >
                  {firstLoad ? "–" : formatNumber(tItem.count)}
                </span>
              </button>
            );
          })}
        </div>

        <div className="space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <SelectInput
              className="sm:w-44"
              value={type}
              onChange={(e) => {
                setType(e.target.value);
                setPage(1);
              }}
            >
              <option value="">
                {t("reports:page.allTypes", "All types")}
              </option>
              {FILTER_REPORT_TYPES.map((item) => (
                <option
                  key={item.value}
                  value={item.value}
                  className="bg-[#0D1013]"
                >
                  {TYPE_META[item.metaType].label}
                </option>
              ))}
            </SelectInput>
            <SelectInput
              className="sm:w-56"
              value={serverId}
              onChange={(e) => {
                setServerId(e.target.value);
                setPage(1);
              }}
            >
              <option value="">
                {t("reports:page.allServers", "All servers")}
              </option>
              {servers.map((s) => (
                <option key={s.id} value={s.id} className="bg-[#0D1013]">
                  {s.domain}
                </option>
              ))}
            </SelectInput>

            <SelectInput
              className="sm:w-44"
              value={sortBy}
              onChange={(e) => {
                setSortBy(
                  e.target.value as NonNullable<ReportsQuery["sortBy"]>,
                );
                setPage(1);
              }}
            >
              <option value="createdAt">
                {t("reports:page.sort.createdAt", "Sort: Created")}
              </option>
              <option value="updatedAt">
                {t("reports:page.sort.updatedAt", "Sort: Updated")}
              </option>
              <option value="periodStart">
                {t("reports:page.sort.periodStart", "Sort: Period start")}
              </option>
              <option value="status">
                {t("reports:page.sort.status", "Sort: Status")}
              </option>
              <option value="type">
                {t("reports:page.sort.type", "Sort: Type")}
              </option>
            </SelectInput>
            <SelectInput
              className="sm:w-36"
              value={sortOrder}
              onChange={(e) => {
                setSortOrder(
                  e.target.value === "asc" ? "asc" : "desc",
                );
                setPage(1);
              }}
            >
              <option value="desc">
                {t("reports:page.sort.desc", "Newest first")}
              </option>
              <option value="asc">
                {t("reports:page.sort.asc", "Oldest first")}
              </option>
            </SelectInput>

            {hasFilters && (
              <Button icon={X} variant="ghost" onClick={clearFilters}>
                {t("reports:page.clearFilters", "Clear filters")}
              </Button>
            )}
            {hasInProgress && (
              <span className="text-xs text-amber-300/80 sm:ml-auto">
                {t(
                  "reports:page.inProgressHint",
                  "Reports in progress update automatically",
                )}
              </span>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:max-w-xl">
            <label className="space-y-1.5">
              <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
                {t("reports:page.createdFrom", "Created from")}
              </span>
              <TextInput
                type="datetime-local"
                value={startDate}
                invalid={dateRangeInvalid}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>
            <label className="space-y-1.5">
              <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
                {t("reports:page.createdTo", "Created to")}
              </span>
              <TextInput
                type="datetime-local"
                value={endDate}
                invalid={dateRangeInvalid}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>
          </div>
          {dateRangeInvalid && (
            <p dir="auto" className="text-xs text-rose-400">
              {t(
                "reports:validation.dateRangeInvalid",
                "The start date must be before the end date.",
              )}
            </p>
          )}
        </div>
      </div>

      {/* ---------- Cards grid ---------- */}
      {error && reports.length === 0 ? (
        <Card>
          <ErrorState message={error} onRetry={() => void load()} />
        </Card>
      ) : firstLoad ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-52 w-full rounded-2xl" />
          ))}
        </div>
      ) : reports.length === 0 ? (
        <Card>
          <EmptyState
            icon={FileText}
            title={t("reports:page.empty.title", "No reports found")}
            description={t(
              "reports:page.empty.description",
              "Create your first report to get an AI analysis of your traffic.",
            )}
            action={
              hasFilters ? (
                <Button icon={X} onClick={clearFilters}>
                  {t("reports:page.clearFilters", "Clear filters")}
                </Button>
              ) : canCreate ? (
                <Button
                  variant="primary"
                  icon={FilePlus2}
                  onClick={() => setCreating(true)}
                >
                  {t("reports:page.newReport", "New report")}
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          <div
            className={cn(
              "grid gap-4 sm:grid-cols-2 xl:grid-cols-3",
              loading && "opacity-60",
            )}
          >
            {reports.map((r, i) => (
              <ReportCard
                key={r.id}
                report={r}
                index={i}
                onOpen={() => setSelectedId(r.id)}
              />
            ))}
          </div>
          <Card>
            <PaginationBar
              page={page}
              totalPages={pagination.totalPages}
              total={pagination.total}
              limit={limit}
              disabled={loading}
              onPage={setPage}
              onLimit={(n) => {
                setLimit(n);
                setPage(1);
              }}
            />
          </Card>
        </>
      )}

      {/* ---------- Modals / Drawers ---------- */}
      {canCreate && (
        <CreateReportModal
          open={creating}
          servers={servers}
          canIncludeBehavior={canViewBehavior}
          onClose={() => setCreating(false)}
          onCreated={handleCreated}
        />
      )}

      <ReportDrawer
        reportId={selectedId}
        report={selectedFromList}
        canDelete={canDelete}
        canChat={canView}
        onClose={() => setSelectedId(null)}
        onDeleted={(id) => {
          setReports((prev) => prev.filter((r) => r.id !== id));
          setSelectedId(null);
          void load(true);
        }}
        onAskAi={openReportChat}
      />

      <Drawer
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        title={
          chatReport
            ? t("reports:chat.reportChatTitle", "Ask about this report")
            : t("reports:chat.title", "Security assistant")
        }
        subtitle={
          chatReport
            ? chatReport.title
            : t(
                "reports:chat.drawerSubtitle",
                "Powered by Gemini · your data stays in your organization",
              )
        }
      >
        <ChatPanel
          key={chatReport?.id ?? "general"}
          servers={servers}
          reportId={chatReport?.id ?? null}
          reportTitle={chatReport?.title ?? null}
        />
      </Drawer>
    </PageShell>
  );
}
