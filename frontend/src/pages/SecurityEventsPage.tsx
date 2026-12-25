// frontend/src/pages/SecurityEventsPage.tsx
// ==================================================================
// FALVEX - Security Events Page
// مربوط بـ backend/modules/events (events.routes.ts)
//
// اللي بتعمله الصفحة:
//   1) GET /events مع كل الفلاتر المدعومة فعليًا (بدون فلاتر وهمية)
//   2) Summary من الباك: totalEvents + averageRiskScore (لكل المطابق، مش الصفحة)
//   3) فتح تفاصيل الحدث عبر GET /events/:id في Drawer جانبي
//   4) Pagination وSorting بالقيم الفعلية من الباك
//   5) تحديث silent في وضع Live عند أحداث Socket (بدون اعتبار payload حدثًا كاملًا)
//   6) حالات Loading / Empty (بحث/فلاتر/لا أحداث) / Error / Unauthorized
//
// ملاحظات عقود مهمة:
//   - MONITOR يظهر في قائمة الأحداث والتفاصيل، لكن فلتر decision لا يقبله
//     الباك (يرجع 400) — فمش موجود في تابات الفلتر.
//   - isChallenged و challengePassed قيمهم "true"/"false" حرفيًا،
//     و false قيمة صالحة ومش "غياب للفلتر".
//   - ipAddress و path في الفلترة Substring case-insensitive مش Exact.
//   - لا نستدعي Internal Gateway APIs من المتصفح.
// ==================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Activity,
  AlertCircle,
  Gauge,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from "lucide-react";

import EventsTable from "../components/EventsTable";
import { useToast } from "../components/ui/Toast";
import { TONE_TEXT } from "../components/ui/tones";
import {
  Button,
  Card,
  ErrorState,
  Field,
  PageHeader,
  PageShell,
  PaginationBar,
  SelectInput,
  Skeleton,
  TextInput,
  Toggle,
  type IconType,
  type Tone,
} from "../components/ui/kit";
import { useDebounce } from "../hooks/useDebounce";
import { SECURITY_EVENT_WINDOW_EVENT } from "../hooks/useNotificationsLive";
import { parseApiError } from "../services/apiError";
import {
  EVENT_DECISION_FILTERS,
  EVENT_SORT_FIELDS,
  HTTP_METHODS,
  getEvents,
  isSecurityEventRealtimePayload,
  type EventDecisionFilter,
  type EventSortBy,
  type EventSortOrder,
  type EventsQuery,
  type HttpMethod,
  type SecurityEvent,
} from "../services/eventsService";
import { listServers, type Server } from "../services/serversService";
import type { IpType, Pagination } from "../services/types";
import { useAuthStore } from "../store/authStore";
import { cn, formatNumber, localInputToIso } from "../utils/format";
import { EventDrawer } from "./events/EventDrawer";

/** التحديث التلقائي في وضع Live */
const AUTO_REFRESH_MS = 10_000;

const IP_TYPES: IpType[] = [
  "RESIDENTIAL",
  "MOBILE",
  "DATACENTER",
  "VPN_PROXY",
  "TOR",
  "UNKNOWN",
];

// ==================================================================
// Filters helpers & URL parsing
// ==================================================================

type Filters = {
  search: string;
  decision: string;
  serverId: string;
  minRisk: string;
  maxRisk: string;
  startDate: string;
  endDate: string;
  ipAddress: string;
  countryCode: string;
  ipType: string;
  method: string;
  path: string;
  isChallenged: string;
  challengePassed: string;
  reputationEntryId: string;
};

const EMPTY_FILTERS: Filters = {
  search: "",
  decision: "",
  serverId: "",
  minRisk: "",
  maxRisk: "",
  startDate: "",
  endDate: "",
  ipAddress: "",
  countryCode: "",
  ipType: "",
  method: "",
  path: "",
  isChallenged: "",
  challengePassed: "",
  reputationEntryId: "",
};

type RiskParseResult = {
  value?: number;
  error?: "number" | "integer" | "range";
};

/** Risk score لازم Integer من 0 إلى 100 (نفس شرط الباك) */
function parseRiskValue(raw: string): RiskParseResult {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { error: "number" };
  if (!Number.isInteger(n)) return { error: "integer" };
  if (n < 0 || n > 100) return { error: "range" };
  return { value: n };
}

function isoToLocalInput(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseInitialFilters(params: URLSearchParams): Filters {
  const decision = params.get("decision") ?? "";
  const ipType = params.get("ipType") ?? "";
  const method = params.get("method") ?? "";
  const isChallenged = params.get("isChallenged") ?? "";
  const challengePassed = params.get("challengePassed") ?? "";

  return {
    search: (params.get("search") ?? "").slice(0, 200),
    decision: (EVENT_DECISION_FILTERS as string[]).includes(decision)
      ? decision
      : "",
    serverId: params.get("serverId") ?? "",
    minRisk: params.get("minRiskScore") ?? "",
    maxRisk: params.get("maxRiskScore") ?? "",
    startDate: isoToLocalInput(params.get("startDate")),
    endDate: isoToLocalInput(params.get("endDate")),
    // دعم الروابط القديمة ?ip= و ?entry=
    ipAddress: (params.get("ipAddress") ?? params.get("ip") ?? "").trim(),
    countryCode: (params.get("countryCode") ?? "").trim().toUpperCase(),
    ipType: (IP_TYPES as string[]).includes(ipType) ? ipType : "",
    method: (HTTP_METHODS as string[]).includes(method) ? method : "",
    path: params.get("path") ?? "",
    isChallenged:
      isChallenged === "true" || isChallenged === "false" ? isChallenged : "",
    challengePassed:
      challengePassed === "true" || challengePassed === "false"
        ? challengePassed
        : "",
    reputationEntryId: (
      params.get("reputationEntryId") ??
      params.get("entry") ??
      ""
    ).trim(),
  };
}

function hasAdvancedFilter(f: Filters): boolean {
  return Boolean(
    f.ipAddress ||
      f.countryCode ||
      f.ipType ||
      f.method ||
      f.path ||
      f.isChallenged ||
      f.challengePassed ||
      f.reputationEntryId,
  );
}

function parsePage(value: string | null): number {
  if (!value) return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return 1;
  return n;
}

function parseLimit(value: string | null): number {
  if (!value) return 20;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) return 20;
  return n;
}

function parseSortBy(value: string | null): EventSortBy {
  if (value && (EVENT_SORT_FIELDS as string[]).includes(value)) {
    return value as EventSortBy;
  }
  return "createdAt";
}

function parseSortOrder(value: string | null): EventSortOrder {
  return value === "asc" ? "asc" : "desc";
}

// تابات القرار: MONITOR مش موجودة عمدًا لأن الباك بيرفضها كفلتر (400)
const DECISION_TABS: Array<{
  value: "" | EventDecisionFilter;
  key: string;
  dot: string;
}> = [
  { value: "", key: "all", dot: "bg-cyan-400" },
  { value: "ALLOW", key: "ALLOW", dot: "bg-emerald-400" },
  { value: "RATE_LIMIT", key: "RATE_LIMIT", dot: "bg-amber-400" },
  { value: "CHALLENGE", key: "CHALLENGE", dot: "bg-indigo-400" },
  { value: "BLOCK", key: "BLOCK", dot: "bg-rose-400" },
];

// ==================================================================
// Metric cell
// ==================================================================

function Metric({
  label,
  value,
  icon: Icon,
  tone,
  hint,
  loading,
  children,
}: {
  label: string;
  value: string;
  icon: IconType;
  tone: Tone;
  hint?: string;
  loading: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="min-w-0 p-5">
      <div className="flex items-center gap-2">
        <Icon className={cn("h-4 w-4 shrink-0", TONE_TEXT[tone])} />
        <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          {label}
        </p>
      </div>
      {loading ? (
        <Skeleton className="mt-3 h-8 w-20 rounded-md" />
      ) : (
        <p className="mt-2 truncate text-3xl font-bold tracking-tight tabular-nums text-white">
          {value}
        </p>
      )}
      {children}
      {hint && !loading && (
        <p className="mt-1 text-xs leading-relaxed text-slate-500">{hint}</p>
      )}
    </div>
  );
}

// ==================================================================
// Page
// ==================================================================

export default function SecurityEventsPage() {
  const toast = useToast();
  const { t } = useTranslation("events");
  const [searchParams, setSearchParams] = useSearchParams();
  const currentOrgId = useAuthStore(
    (s) => s.organization?.id ?? s.user?.organizationId ?? null,
  );

  // نسخة ثابتة من t لاستخدامها جوه load من غير ما تتسبب في إعادة التحميل
  const tRef = useRef(t);
  tRef.current = t;

  // مفاتيح ديناميكية (نوع IP) فبنستخدم نسخة غير مقيّدة بالأنواع
  const ts = t as unknown as (key: string, opts?: object) => string;

  // ---------------- Filters / paging / sorting ----------------
  const [filters, setFilters] = useState<Filters>(() =>
    parseInitialFilters(searchParams),
  );
  const [showAdvanced, setShowAdvanced] = useState<boolean>(() =>
    hasAdvancedFilter(parseInitialFilters(searchParams)),
  );
  const [page, setPage] = useState<number>(() =>
    parsePage(searchParams.get("page")),
  );
  const [limit, setLimit] = useState<number>(() =>
    parseLimit(searchParams.get("limit")),
  );
  const [sortBy, setSortBy] = useState<EventSortBy>(() =>
    parseSortBy(searchParams.get("sortBy")),
  );
  const [sortOrder, setSortOrder] = useState<EventSortOrder>(() =>
    parseSortOrder(searchParams.get("sortOrder")),
  );

  // الحقول اللي بيكتب فيها المستخدم بتتأخر شوية قبل ما نبعت request
  const debouncedSearch = useDebounce(filters.search);
  const debouncedIp = useDebounce(filters.ipAddress);
  const debouncedCountry = useDebounce(filters.countryCode);
  const debouncedPath = useDebounce(filters.path);
  const debouncedRep = useDebounce(filters.reputationEntryId);
  const debouncedMin = useDebounce(filters.minRisk);
  const debouncedMax = useDebounce(filters.maxRisk);

  // ---------------- Validation (للواجهة) ----------------
  const rawMin = useMemo(
    () => parseRiskValue(filters.minRisk),
    [filters.minRisk],
  );
  const rawMax = useMemo(
    () => parseRiskValue(filters.maxRisk),
    [filters.maxRisk],
  );
  const riskOrderInvalid =
    rawMin.value !== undefined &&
    rawMax.value !== undefined &&
    rawMin.value > rawMax.value;

  const riskRangeText = t("filters.errors.riskRange");
  const minError = rawMin.error
    ? riskRangeText
    : riskOrderInvalid
      ? t("filters.errors.riskOrder")
      : undefined;
  const maxError = rawMax.error
    ? riskRangeText
    : riskOrderInvalid
      ? t("filters.errors.riskOrder")
      : undefined;

  const countryTrimmed = filters.countryCode.trim();
  const countryError =
    countryTrimmed.length > 0 && countryTrimmed.length !== 2
      ? t("filters.errors.country")
      : undefined;

  const startIso = localInputToIso(filters.startDate);
  const endIso = localInputToIso(filters.endDate);
  const dateOrderInvalid = Boolean(
    startIso && endIso && new Date(startIso).getTime() > new Date(endIso).getTime(),
  );
  const dateError = dateOrderInvalid ? t("filters.errors.dateOrder") : undefined;

  // ---------------- Build query ----------------
  const baseQuery = useMemo<EventsQuery>(() => {
    const minParsed = parseRiskValue(debouncedMin);
    const maxParsed = parseRiskValue(debouncedMax);
    const riskInvalid =
      minParsed.value !== undefined &&
      maxParsed.value !== undefined &&
      minParsed.value > maxParsed.value;
    const effectiveMin = riskInvalid ? undefined : minParsed.value;
    const effectiveMax = riskInvalid ? undefined : maxParsed.value;

    const country = debouncedCountry.trim();
    const effectiveCountry =
      country.length === 2 ? country.toUpperCase() : undefined;

    const start = localInputToIso(filters.startDate);
    const end = localInputToIso(filters.endDate);
    const datesInvalid = Boolean(
      start && end && new Date(start).getTime() > new Date(end).getTime(),
    );
    const effectiveStart = datesInvalid ? undefined : start;
    const effectiveEnd = datesInvalid ? undefined : end;

    const decision = (EVENT_DECISION_FILTERS as string[]).includes(
      filters.decision,
    )
      ? (filters.decision as EventDecisionFilter)
      : undefined;

    const trimmedSearch = debouncedSearch.trim().slice(0, 200);
    const trimmedRep = debouncedRep.trim();

    return {
      ...(trimmedSearch && { search: trimmedSearch }),
      ...(decision && { decision }),
      ...(filters.serverId && { serverId: filters.serverId }),
      ...(debouncedIp.trim() && { ipAddress: debouncedIp.trim() }),
      ...(effectiveCountry && { countryCode: effectiveCountry }),
      ...(filters.ipType && { ipType: filters.ipType as IpType }),
      ...(filters.method && { method: filters.method as HttpMethod }),
      ...(debouncedPath.trim() && { path: debouncedPath.trim() }),
      ...(effectiveMin !== undefined && { minRiskScore: effectiveMin }),
      ...(effectiveMax !== undefined && { maxRiskScore: effectiveMax }),
      ...(filters.isChallenged !== "" && {
        isChallenged: filters.isChallenged === "true",
      }),
      ...(filters.challengePassed !== "" && {
        challengePassed: filters.challengePassed === "true",
      }),
      ...(trimmedRep && { reputationEntryId: trimmedRep }),
      ...(effectiveStart && { startDate: effectiveStart }),
      ...(effectiveEnd && { endDate: effectiveEnd }),
    };
  }, [
    debouncedSearch,
    filters.decision,
    filters.serverId,
    debouncedIp,
    debouncedCountry,
    filters.ipType,
    filters.method,
    debouncedPath,
    debouncedMin,
    debouncedMax,
    filters.isChallenged,
    filters.challengePassed,
    debouncedRep,
    filters.startDate,
    filters.endDate,
  ]);

  const query = useMemo<EventsQuery>(
    () => ({
      ...baseQuery,
      page,
      limit,
      sortBy,
      sortOrder,
    }),
    [baseQuery, page, limit, sortBy, sortOrder],
  );

  // ---------------- Persist state in URL ----------------
  const lastUrlRef = useRef<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams();
    if (filters.search.trim()) {
      p.set("search", filters.search.trim().slice(0, 200));
    }
    if (filters.decision) p.set("decision", filters.decision);
    if (filters.serverId) p.set("serverId", filters.serverId);
    if (filters.ipAddress.trim()) {
      p.set("ipAddress", filters.ipAddress.trim());
    }
    if (filters.countryCode.trim().length === 2) {
      p.set("countryCode", filters.countryCode.trim().toUpperCase());
    }
    if (filters.ipType) p.set("ipType", filters.ipType);
    if (filters.method) p.set("method", filters.method);
    if (filters.path.trim()) p.set("path", filters.path.trim());

    const min = parseRiskValue(filters.minRisk).value;
    const max = parseRiskValue(filters.maxRisk).value;
    const invalidRisk =
      min !== undefined && max !== undefined && min > max;
    if (!invalidRisk) {
      if (min !== undefined) p.set("minRiskScore", String(min));
      if (max !== undefined) p.set("maxRiskScore", String(max));
    }

    if (filters.isChallenged !== "") {
      p.set("isChallenged", filters.isChallenged);
    }
    if (filters.challengePassed !== "") {
      p.set("challengePassed", filters.challengePassed);
    }
    if (filters.reputationEntryId.trim()) {
      p.set("reputationEntryId", filters.reputationEntryId.trim());
    }

    const start = localInputToIso(filters.startDate);
    const end = localInputToIso(filters.endDate);
    const invalidDates = Boolean(
      start && end && new Date(start).getTime() > new Date(end).getTime(),
    );
    if (!invalidDates) {
      if (start) p.set("startDate", start);
      if (end) p.set("endDate", end);
    }

    if (page > 1) p.set("page", String(page));
    if (limit !== 20) p.set("limit", String(limit));
    if (sortBy !== "createdAt") p.set("sortBy", sortBy);
    if (sortOrder !== "desc") p.set("sortOrder", sortOrder);

    const qs = p.toString();
    if (lastUrlRef.current === qs) return;
    lastUrlRef.current = qs;
    setSearchParams(p, { replace: true });
  }, [filters, page, limit, sortBy, sortOrder, setSearchParams]);

  // ---------------- Data ----------------
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    total: 0,
    page: 1,
    limit: 20,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  const [summary, setSummary] = useState({
    totalEvents: 0,
    averageRiskScore: 0,
  });
  const [servers, setServers] = useState<Server[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{
    message: string;
    status?: number;
  } | null>(null);
  const [live, setLive] = useState(false);
  const [selected, setSelected] = useState<SecurityEvent | null>(null);

  // بيمنع رد قديم (متأخر) إنه يكتب فوق رد أحدث
  const requestSeq = useRef(0);
  // يمنع silent refresh أثناء وجود request شغّال (تجنب سباق يخلي الداتا قديمة)
  const inFlightRef = useRef(false);

  // ---------------- Load events ----------------
  // silent=true للتحديث التلقائي/Live: مفيش skeleton ولا توست متكرر
  const load = useCallback(
    async (silent = false) => {
      if (silent && inFlightRef.current) return;
      const id = ++requestSeq.current;
      inFlightRef.current = true;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await getEvents(query);
        if (id !== requestSeq.current) return;
        setEvents(res.events);
        setPagination(res.pagination);
        setSummary(res.summary);
        setError(null);
        // لو الرابط فيه صفحة خارج النطاق (بعد حذف/تغيير فلاتر) نرجع لصفحة صحيحة
        if (res.pagination.totalPages > 0) {
          if (res.pagination.page > res.pagination.totalPages) {
            setPage(res.pagination.totalPages);
          }
        } else if (res.pagination.page > 1) {
          setPage(1);
        }
      } catch (err) {
        if (id !== requestSeq.current) return;
        if (silent) return;
        const parsed = parseApiError(err);
        setError({ message: parsed.message, status: parsed.status });
        toast.error(tRef.current("toast.loadFailed"), parsed.message);
      } finally {
        if (id === requestSeq.current) {
          inFlightRef.current = false;
          setLoading(false);
        }
      }
    },
    [query, toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // ---------------- Servers dropdown ----------------
  useEffect(() => {
    listServers({ limit: 100, sortBy: "domain", sortOrder: "asc" })
      .then((res) => setServers(res.data))
      .catch(() => {
        /* الفلتر اختياري، الصفحة تشتغل من غيره */
      });
  }, []);

  // ---------------- Live: Socket + periodic silent refresh ----------------
  useEffect(() => {
    if (!live) return;

    let socketTimer: ReturnType<typeof setTimeout> | undefined;

    const onSecurityEvent = (rawEvent: Event) => {
      const payload = (rawEvent as CustomEvent<unknown>).detail;
      // الـ Socket payload إشارة وصول حدث جديد، مش Full Event.
      // نتأكد من شكله ومن المؤسسة (لو متاحة من الـ auth store) قبل التحديث.
      if (!isSecurityEventRealtimePayload(payload)) return;
      if (currentOrgId && payload.organizationId !== currentOrgId) return;

      // نجمع الأحداث المتتابعة في reload واحد ونعتمد على الـ API للقائمة الكاملة
      // (وده بيمنع أي تكرار أو كائنات ناقصة من الـ Socket payload).
      if (socketTimer) clearTimeout(socketTimer);
      socketTimer = setTimeout(() => {
        void load(true);
      }, 400);
    };

    window.addEventListener(SECURITY_EVENT_WINDOW_EVENT, onSecurityEvent);
    const timer = setInterval(() => {
      if (!document.hidden) void load(true);
    }, AUTO_REFRESH_MS);

    return () => {
      window.removeEventListener(SECURITY_EVENT_WINDOW_EVENT, onSecurityEvent);
      if (socketTimer) clearTimeout(socketTimer);
      clearInterval(timer);
    };
  }, [live, load, currentOrgId]);

  // ---------------- Handlers ----------------
  const updateFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setPage(1); // أي فلتر جديد يرجعنا لأول صفحة
  };

  const resetFilters = () => {
    setFilters(EMPTY_FILTERS);
    setPage(1);
  };

  const handleSort = (field: EventSortBy) => {
    if (field === sortBy) {
      setSortOrder((o) => (o === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(field);
      setSortOrder(field === "ipAddress" ? "asc" : "desc");
    }
    setPage(1);
  };

  const hasActiveFilters = Object.values(filters).some(
    (v) => v.trim() !== "",
  );
  const hasSearch = filters.search.trim() !== "";
  const minInvalid = Boolean(minError);
  const maxInvalid = Boolean(maxError);
  const firstLoad = loading && events.length === 0 && !error;

  const emptyTitle = hasActiveFilters
    ? hasSearch
      ? t("table.empty.search.title")
      : t("table.empty.filters.title")
    : t("table.empty.title");
  const emptyDescription = hasActiveFilters
    ? hasSearch
      ? t("table.empty.search.description")
      : t("table.empty.filters.description")
    : t("table.empty.description");

  // ==================================================================
  // Render
  // ==================================================================

  return (
    <PageShell>
      <PageHeader
        icon={ShieldAlert}
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        actions={
          <>
            <label className="flex items-center gap-2.5 rounded-xl border border-white/10 bg-white/3 px-3.5 py-2 text-sm text-slate-300">
              <span className="relative flex h-2.5 w-2.5">
                {live && (
                  <span className="falvex-anim-pulse-ring absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                )}
                <span
                  className={cn(
                    "relative inline-flex h-2.5 w-2.5 rounded-full",
                    live ? "bg-emerald-400" : "bg-slate-600",
                  )}
                />
              </span>
              <Radio
                className={cn(
                  "h-4 w-4",
                  live ? "text-emerald-400" : "text-slate-500",
                )}
              />
              {t("page.live")}
              <Toggle
                checked={live}
                onChange={setLive}
                label={t("page.liveLabel")}
              />
            </label>
            <Button
              icon={RefreshCw}
              loading={loading && events.length > 0}
              onClick={() => void load()}
            >
              {t("page.refresh")}
            </Button>
          </>
        }
      />

      {/* ---------- Summary (من الباك: every matching event, not just page) ---------- */}
      <Card accent delay={60}>
        <div className="grid grid-cols-1 divide-y divide-white/6 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
          <Metric
            label={t("stats.total")}
            value={formatNumber(summary.totalEvents)}
            icon={Activity}
            tone="cyan"
            hint={hasActiveFilters ? t("stats.matching") : t("stats.allTime")}
            loading={firstLoad}
          />
          <Metric
            label={t("stats.avgRisk")}
            value={summary.averageRiskScore.toFixed(2)}
            icon={Gauge}
            tone="amber"
            hint={t("stats.avgRiskHint")}
            loading={firstLoad}
          >
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/8">
              <div
                className="falvex-anim-bar h-full rounded-full bg-cyan-400"
                style={{
                  width: `${Math.min(100, Math.max(0, summary.averageRiskScore))}%`,
                }}
              />
            </div>
          </Metric>
        </div>
      </Card>

      {/* ---------- Decision tabs (no MONITOR: backend filter rejects it) ---------- */}
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        {DECISION_TABS.map((tab) => {
          const active = filters.decision === tab.value;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => updateFilter("decision", tab.value)}
              className={cn(
                "flex shrink-0 items-center gap-2 rounded-full border px-4 py-2 text-sm font-medium transition",
                active
                  ? "border-cyan-400/40 bg-cyan-500/15 text-white shadow-lg shadow-cyan-500/10"
                  : "border-white/10 bg-white/3 text-slate-400 hover:border-white/20 hover:text-white",
              )}
            >
              <span className={cn("h-2 w-2 rounded-full", tab.dot)} />
              {ts(`decision.${tab.key}`)}
            </button>
          );
        })}
      </div>

      {/* ---------- Filters ---------- */}
      <Card className="p-5" delay={120}>
        {/* Basic row: Search • Server • More/Clear */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex-1">
            <TextInput
              icon={Search}
              value={filters.search}
              maxLength={200}
              onChange={(e) => updateFilter("search", e.target.value)}
              placeholder={t("filters.search")}
            />
          </div>

          <SelectInput
            value={filters.serverId}
            onChange={(e) => updateFilter("serverId", e.target.value)}
            className="lg:w-56"
          >
            <option value="">{t("filters.allServers")}</option>
            {filters.serverId &&
              !servers.some((s) => s.id === filters.serverId) && (
                <option value={filters.serverId} className="bg-[#0D1013]">
                  {filters.serverId}
                </option>
              )}
            {servers.map((s) => (
              <option key={s.id} value={s.id} className="bg-[#0D1013]">
                {s.domain}
              </option>
            ))}
          </SelectInput>

          <div className="flex gap-2">
            <Button
              icon={SlidersHorizontal}
              variant={showAdvanced ? "primary" : "outline"}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {t("filters.more")}
            </Button>
            {hasActiveFilters && (
              <Button icon={X} variant="ghost" onClick={resetFilters}>
                {t("filters.clear")}
              </Button>
            )}
          </div>
        </div>

        {/* Basic filters: Risk Score + Date Range */}
        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-white/6 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("filters.minRisk")} error={minError}>
            <TextInput
              type="number"
              min={0}
              max={100}
              step={1}
              value={filters.minRisk}
              invalid={minInvalid}
              onChange={(e) => updateFilter("minRisk", e.target.value)}
              placeholder="0"
            />
          </Field>
          <Field label={t("filters.maxRisk")} error={maxError}>
            <TextInput
              type="number"
              min={0}
              max={100}
              step={1}
              value={filters.maxRisk}
              invalid={maxInvalid}
              onChange={(e) => updateFilter("maxRisk", e.target.value)}
              placeholder="100"
            />
          </Field>
          <Field label={t("filters.from")} error={dateError}>
            <TextInput
              type="datetime-local"
              value={filters.startDate}
              invalid={Boolean(dateError)}
              onChange={(e) => updateFilter("startDate", e.target.value)}
            />
          </Field>
          <Field label={t("filters.to")} error={dateError}>
            <TextInput
              type="datetime-local"
              value={filters.endDate}
              invalid={Boolean(dateError)}
              onChange={(e) => updateFilter("endDate", e.target.value)}
            />
          </Field>
        </div>

        {/* Advanced filters */}
        {showAdvanced && (
          <div className="falvex-anim-fade-in mt-4 grid grid-cols-1 gap-4 border-t border-white/6 pt-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={t("filters.ipAddress")}>
              <TextInput
                value={filters.ipAddress}
                onChange={(e) => updateFilter("ipAddress", e.target.value)}
                placeholder={t("filters.ipAddressPlaceholder")}
              />
            </Field>

            <Field label={t("filters.country")} error={countryError}>
              <TextInput
                value={filters.countryCode}
                maxLength={2}
                invalid={Boolean(countryError)}
                onChange={(e) =>
                  updateFilter("countryCode", e.target.value.toUpperCase())
                }
                placeholder={t("filters.countryPlaceholder")}
              />
            </Field>

            <Field label={t("filters.ipType")}>
              <SelectInput
                value={filters.ipType}
                onChange={(e) => updateFilter("ipType", e.target.value)}
              >
                <option value="">{t("filters.any")}</option>
                {IP_TYPES.map((ip) => (
                  <option key={ip} value={ip} className="bg-[#0D1013]">
                    {ts(`ipTypes.${ip}`)}
                  </option>
                ))}
              </SelectInput>
            </Field>

            <Field label={t("filters.method")}>
              <SelectInput
                value={filters.method}
                onChange={(e) => updateFilter("method", e.target.value)}
              >
                <option value="">{t("filters.any")}</option>
                {HTTP_METHODS.map((m) => (
                  <option key={m} value={m} className="bg-[#0D1013]">
                    {m}
                  </option>
                ))}
              </SelectInput>
            </Field>

            <Field label={t("filters.path")}>
              <TextInput
                value={filters.path}
                onChange={(e) => updateFilter("path", e.target.value)}
                placeholder={t("filters.pathPlaceholder")}
              />
            </Field>

            <Field label={t("filters.isChallenged")}>
              <SelectInput
                value={filters.isChallenged}
                onChange={(e) =>
                  updateFilter("isChallenged", e.target.value)
                }
              >
                <option value="">{t("filters.any")}</option>
                <option value="true" className="bg-[#0D1013]">
                  {t("filters.yes")}
                </option>
                <option value="false" className="bg-[#0D1013]">
                  {t("filters.no")}
                </option>
              </SelectInput>
            </Field>

            <Field label={t("filters.challengePassed")}>
              <SelectInput
                value={filters.challengePassed}
                onChange={(e) =>
                  updateFilter("challengePassed", e.target.value)
                }
              >
                <option value="">{t("filters.any")}</option>
                <option value="true" className="bg-[#0D1013]">
                  {t("filters.passed")}
                </option>
                <option value="false" className="bg-[#0D1013]">
                  {t("filters.failed")}
                </option>
              </SelectInput>
            </Field>

            <Field label={t("filters.reputationEntryId")}>
              <TextInput
                value={filters.reputationEntryId}
                onChange={(e) =>
                  updateFilter("reputationEntryId", e.target.value)
                }
                placeholder={t("filters.reputationEntryPlaceholder")}
              />
            </Field>

            <Field label={t("filters.sortBy")}>
              <SelectInput
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as EventSortBy);
                  setPage(1);
                }}
              >
                {EVENT_SORT_FIELDS.map((field) => (
                  <option key={field} value={field} className="bg-[#0D1013]">
                    {ts(`sort.fields.${field}`)}
                  </option>
                ))}
              </SelectInput>
            </Field>

            <Field label={t("filters.sortOrder")}>
              <SelectInput
                value={sortOrder}
                onChange={(e) => {
                  setSortOrder(e.target.value as EventSortOrder);
                  setPage(1);
                }}
              >
                <option value="desc" className="bg-[#0D1013]">
                  {t("sort.orders.desc")}
                </option>
                <option value="asc" className="bg-[#0D1013]">
                  {t("sort.orders.asc")}
                </option>
              </SelectInput>
            </Field>
          </div>
        )}
      </Card>

      {/* ---------- Table ---------- */}
      <Card delay={200}>
        {error && events.length > 0 && (
          <div className="flex flex-col gap-2 border-b border-rose-500/20 bg-rose-500/5 px-5 py-3 text-sm text-rose-200 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span dir="auto">{error.message}</span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={RefreshCw}
              onClick={() => void load()}
            >
              {t("page.retry")}
            </Button>
          </div>
        )}
        {error && events.length === 0 ? (
          <ErrorState
            title={
              error.status === 401 || error.status === 403
                ? t("errors.unauthorizedTitle")
                : undefined
            }
            message={error.message}
            onRetry={() => void load()}
          />
        ) : (
          <>
            <EventsTable
              events={events}
              loading={loading}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSort={handleSort}
              onRowClick={setSelected}
              emptyTitle={emptyTitle}
              emptyDescription={emptyDescription}
              emptyAction={
                hasActiveFilters ? (
                  <Button icon={X} onClick={resetFilters}>
                    {t("filters.clearFilters")}
                  </Button>
                ) : undefined
              }
            />

            {(pagination.total > 0 || loading) && (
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
            )}
          </>
        )}
      </Card>

      <EventDrawer event={selected} onClose={() => setSelected(null)} />
    </PageShell>
  );
}
