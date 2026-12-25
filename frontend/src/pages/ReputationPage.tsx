// frontend/src/pages/ReputationPage.tsx
// ==================================================================
// FALVEX - Reputation Page
// صفحة سمعة الأجهزة (مربوطة بـ backend/modules/reputation)
//
//   القراءة (أي مستخدم):
//     GET /reputation • GET /reputation/stats
//     GET /reputation/:id (في الـ Drawer) • GET /reputation/:id/challenges
//   الإجراءات (OWNER / ADMIN / ANALYST فقط):
//     POST /reputation/:id/ban • /unban • /allowlist • /reset
//
// قواعد العقد:
//   - كل القيم المعروضة Raw Stored من الباك (مفيش Decay أو حساب درجات هنا)
//   - الـ Realtime payload (20 حقل) إشارة فقط، مش سجل كامل:
//       ندمج الحقول الآمنة مع الصف الموجود ثم نعمل silent REST refresh.
//   - الفلاتر المنطقية الحقيقية فقط، وfalse قيمة صالحة ومش "غياب فلتر".
//   - Legacy IP-only: للقراءة + Unban/Reset فقط (ممنوع Ban/Allowlist).
//   - Allowlisted: ممنوع Ban (الباك هو الحكم النهائي).
//   - كل الإجراءات بتمر عبر Modal تأكيد.
// ==================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Ban,
  Bot,
  Clock,
  Fingerprint,
  RefreshCw,
  Search,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Unlock,
  Users,
  X,
} from "lucide-react";

import { useToast } from "../components/ui/Toast";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  PageHeader,
  PageShell,
  PaginationBar,
  SelectInput,
  Skeleton,
  StatCard,
  TextInput,
} from "../components/ui/kit";
import { useDebounce } from "../hooks/useDebounce";
import { REPUTATION_UPDATE_WINDOW_EVENT } from "../hooks/useNotificationsLive";
import { parseApiError } from "../services/apiError";
import {
  REPUTATION_SORT_FIELDS,
  banEntry,
  getReputationById,
  getReputationStats,
  isReputationRealtimePayload,
  listReputation,
  resetEntry,
  setAllowlist,
  unbanEntry,
  type ActionResult,
  type ReputationEntryPublic,
  type ReputationQuery,
  type ReputationRealtimePayload,
  type ReputationSortBy,
  type ReputationSortOrder,
  type ReputationStats,
} from "../services/reputationService";
import type {
  BanStatus,
  IpType,
  Pagination,
} from "../services/types";
import { selectOrganizationId, selectUserRole, useAuthStore } from "../store/authStore";
import {
  cn,
  formatDateTime,
  formatNumber,
  localInputToIso,
  timeAgo,
} from "../utils/format";
import { ActionModal, type ActionKind, type ActionSubmitResult } from "./reputation/ActionModal";
import { EntryDrawer, type DrawerLoadError } from "./reputation/EntryDrawer";
import {
  ACTION_ROLES,
  BAND_META,
  BAND_ORDER,
  BanBadge,
  IP_TYPES,
  ScorePips,
  identityDisplayValue,
  isLegacyEntry,
  isStoredTemporaryBanExpired,
} from "./reputation/shared";

type Translate = (key: string, opts?: Record<string, unknown>) => string;

// ==================================================================
// Filters / URL parsing
// ==================================================================

type Filters = {
  search: string;
  banStatus: string;
  ipType: string;
  countryCode: string;
  asn: string;
  minScore: string;
  maxScore: string;
  isAllowlisted: string;
  isManualBan: string;
  isKnownBotnet: string;
  lastSeenAfter: string;
  lastSeenBefore: string;
  sortBy: ReputationSortBy;
  sortOrder: ReputationSortOrder;
};

const EMPTY_FILTERS: Filters = {
  search: "",
  banStatus: "",
  ipType: "",
  countryCode: "",
  asn: "",
  minScore: "",
  maxScore: "",
  isAllowlisted: "",
  isManualBan: "",
  isKnownBotnet: "",
  lastSeenAfter: "",
  lastSeenBefore: "",
  sortBy: "lastSeenAt",
  sortOrder: "desc",
};

function isoToLocalInput(value: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

function parseBoolFilter(value: string | null): string {
  return value === "true" || value === "false" ? value : "";
}

function parseInitialFilters(params: URLSearchParams): Filters {
  const banStatus = params.get("banStatus") ?? "";
  const ipType = params.get("ipType") ?? "";
  const sortByRaw = params.get("sortBy") ?? "";

  return {
    search: (params.get("search") ?? "").slice(0, 64),
    banStatus: (["NONE", "TEMPORARY", "PERMANENT"] as string[]).includes(
      banStatus,
    )
      ? banStatus
      : "",
    ipType: (IP_TYPES as string[]).includes(ipType) ? ipType : "",
    countryCode: (params.get("countryCode") ?? "").trim().toUpperCase(),
    asn: params.get("asn") ?? "",
    minScore: params.get("minScore") ?? "",
    maxScore: params.get("maxScore") ?? "",
    isAllowlisted: parseBoolFilter(params.get("isAllowlisted")),
    isManualBan: parseBoolFilter(params.get("isManualBan")),
    isKnownBotnet: parseBoolFilter(params.get("isKnownBotnet")),
    lastSeenAfter: isoToLocalInput(params.get("lastSeenAfter")),
    lastSeenBefore: isoToLocalInput(params.get("lastSeenBefore")),
    sortBy: (REPUTATION_SORT_FIELDS as string[]).includes(sortByRaw)
      ? (sortByRaw as ReputationSortBy)
      : "lastSeenAt",
    sortOrder: params.get("sortOrder") === "asc" ? "asc" : "desc",
  };
}

function hasAdvancedFilter(f: Filters): boolean {
  return Boolean(
    f.countryCode.trim() ||
      f.asn.trim() ||
      f.isAllowlisted ||
      f.isManualBan ||
      f.isKnownBotnet,
  );
}

function hasActiveFilter(f: Filters): boolean {
  return Boolean(
    f.search.trim() ||
      f.banStatus ||
      f.ipType ||
      f.countryCode.trim() ||
      f.asn.trim() ||
      f.minScore.trim() ||
      f.maxScore.trim() ||
      f.isAllowlisted ||
      f.isManualBan ||
      f.isKnownBotnet ||
      f.lastSeenAfter ||
      f.lastSeenBefore,
  );
}

// ==================================================================
// Value parsers (لنفس قيود الباك)
// ==================================================================

function parseScoreValue(raw: string): { value?: number; error?: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 10) {
    return { error: true };
  }
  return { value: n };
}

function parseAsnValue(raw: string): { value?: number; error?: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const n = Number(trimmed);
  if (
    !Number.isFinite(n) ||
    !Number.isInteger(n) ||
    n < 1 ||
    n > 4_294_967_295
  ) {
    return { error: true };
  }
  return { value: n };
}

// ==================================================================
// Realtime payload merge (signal only — never a full entry)
// ==================================================================

function mergeRealtimePayload(
  entry: ReputationEntryPublic,
  payload: ReputationRealtimePayload,
): ReputationEntryPublic {
  return {
    ...entry,
    id: payload.id,
    organizationId: payload.organizationId,
    ipAddress: payload.ipAddress,
    identityType: payload.identityType,
    identityHash: payload.identityHash,
    subjectKey: payload.subjectKey,
    deviceId: payload.deviceId,
    sessionId: payload.sessionId,
    deviceFingerprint: payload.deviceFingerprint,
    isLegacyIpOnly: payload.isLegacyIpOnly,
    score: payload.score,
    scoreBand: payload.scoreBand,
    banStatus: payload.banStatus,
    bannedUntil: payload.bannedUntil,
    isAllowlisted: payload.isAllowlisted,
    isManualBan: payload.isManualBan,
    isKnownBotnet: payload.isKnownBotnet,
    failedChecksCount: payload.failedChecksCount,
    updatedAt: payload.updatedAt,
  };
}

// ==================================================================
// Error text (backend codes → localized message, fallback to backend)
// ==================================================================

function actionErrorMessage(
  parsed: { code?: string; message: string; status?: number },
  ts: Translate,
): string {
  if (parsed.code) {
    const translated = ts(`errors.codes.${parsed.code}`, {
      defaultValue: "",
    });
    if (translated) return translated;
  }
  if (parsed.status === 403) {
    const forbidden = ts("errors.codes.FORBIDDEN", { defaultValue: "" });
    if (forbidden) return forbidden;
  }
  return parsed.message;
}

// ==================================================================
// Page
// ==================================================================

export default function ReputationPage() {
  const toast = useToast();
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  const tRef = useRef(t);
  tRef.current = t;

  const [searchParams, setSearchParams] = useSearchParams();
  const role = useAuthStore(selectUserRole);
  const currentOrgId = useAuthStore(selectOrganizationId);
  const canAct =
    role !== null && (ACTION_ROLES as readonly string[]).includes(role);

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

  const debouncedSearch = useDebounce(filters.search);
  const debouncedCountry = useDebounce(filters.countryCode);
  const debouncedAsn = useDebounce(filters.asn);
  const debouncedMinScore = useDebounce(filters.minScore);
  const debouncedMaxScore = useDebounce(filters.maxScore);

  // ---------------- Validation (عرض فوري تحت الحقول) ----------------
  const rawMinScore = useMemo(
    () => parseScoreValue(filters.minScore),
    [filters.minScore],
  );
  const rawMaxScore = useMemo(
    () => parseScoreValue(filters.maxScore),
    [filters.maxScore],
  );
  const scoreOrderInvalid =
    rawMinScore.value !== undefined &&
    rawMaxScore.value !== undefined &&
    rawMinScore.value > rawMaxScore.value;
  const minScoreError = rawMinScore.error
    ? t("filters.errors.scoreRange")
    : scoreOrderInvalid
      ? t("filters.errors.scoreOrder")
      : undefined;
  const maxScoreError = rawMaxScore.error
    ? t("filters.errors.scoreRange")
    : scoreOrderInvalid
      ? t("filters.errors.scoreOrder")
      : undefined;

  const asnValue = useMemo(() => parseAsnValue(filters.asn), [filters.asn]);
  const asnError = asnValue.error ? t("filters.errors.asn") : undefined;

  const countryTrimmed = filters.countryCode.trim().toUpperCase();
  const countryError =
    countryTrimmed.length > 0 && !/^[A-Z]{2}$/.test(countryTrimmed)
      ? t("filters.errors.country")
      : undefined;

  const afterIso = localInputToIso(filters.lastSeenAfter);
  const beforeIso = localInputToIso(filters.lastSeenBefore);
  const dateOrderInvalid = Boolean(
    afterIso && beforeIso && new Date(afterIso).getTime() > new Date(beforeIso).getTime(),
  );
  const dateError = dateOrderInvalid
    ? t("filters.errors.dateOrder")
    : undefined;

  // ---------------- Build query ----------------
  const query = useMemo<ReputationQuery>(() => {
    const minParsed = parseScoreValue(debouncedMinScore);
    const maxParsed = parseScoreValue(debouncedMaxScore);
    const scoresInvalid =
      minParsed.value !== undefined &&
      maxParsed.value !== undefined &&
      minParsed.value > maxParsed.value;
    const min = scoresInvalid ? undefined : minParsed.value;
    const max = scoresInvalid ? undefined : maxParsed.value;

    const asnParsed = parseAsnValue(debouncedAsn);
    const country = debouncedCountry.trim().toUpperCase();
    const validCountry = /^[A-Z]{2}$/.test(country) ? country : undefined;

    const start = localInputToIso(filters.lastSeenAfter);
    const end = localInputToIso(filters.lastSeenBefore);
    const datesInvalid = Boolean(
      start && end && new Date(start).getTime() > new Date(end).getTime(),
    );

    const search = debouncedSearch.trim().slice(0, 64);

    return {
      page,
      limit,
      sortBy: filters.sortBy,
      sortOrder: filters.sortOrder,
      ...(search && { search }),
      ...(filters.banStatus && { banStatus: filters.banStatus as BanStatus }),
      ...(filters.ipType && { ipType: filters.ipType as IpType }),
      ...(validCountry && { countryCode: validCountry }),
      ...(asnParsed.value !== undefined && { asn: asnParsed.value }),
      ...(min !== undefined && { minScore: min }),
      ...(max !== undefined && { maxScore: max }),
      ...(filters.isAllowlisted !== "" && {
        isAllowlisted: filters.isAllowlisted === "true",
      }),
      ...(filters.isManualBan !== "" && {
        isManualBan: filters.isManualBan === "true",
      }),
      ...(filters.isKnownBotnet !== "" && {
        isKnownBotnet: filters.isKnownBotnet === "true",
      }),
      ...(!datesInvalid && start && { lastSeenAfter: start }),
      ...(!datesInvalid && end && { lastSeenBefore: end }),
    };
  }, [
    page,
    limit,
    filters.sortBy,
    filters.sortOrder,
    filters.banStatus,
    filters.ipType,
    filters.isAllowlisted,
    filters.isManualBan,
    filters.isKnownBotnet,
    filters.lastSeenAfter,
    filters.lastSeenBefore,
    debouncedSearch,
    debouncedCountry,
    debouncedAsn,
    debouncedMinScore,
    debouncedMaxScore,
  ]);

  // ---------------- Persist state in URL ----------------
  const lastUrlRef = useRef<string | null>(null);
  useEffect(() => {
    const p = new URLSearchParams();
    if (filters.search.trim()) {
      p.set("search", filters.search.trim().slice(0, 64));
    }
    if (filters.banStatus) p.set("banStatus", filters.banStatus);
    if (filters.ipType) p.set("ipType", filters.ipType);

    if (/^[A-Z]{2}$/.test(filters.countryCode.trim().toUpperCase())) {
      p.set("countryCode", filters.countryCode.trim().toUpperCase());
    }

    const asn = parseAsnValue(filters.asn).value;
    if (asn !== undefined) p.set("asn", String(asn));

    const min = parseScoreValue(filters.minScore).value;
    const max = parseScoreValue(filters.maxScore).value;
    const invalidScores = min !== undefined && max !== undefined && min > max;
    if (!invalidScores) {
      if (min !== undefined) p.set("minScore", String(min));
      if (max !== undefined) p.set("maxScore", String(max));
    }

    if (filters.isAllowlisted) {
      p.set("isAllowlisted", filters.isAllowlisted);
    }
    if (filters.isManualBan) p.set("isManualBan", filters.isManualBan);
    if (filters.isKnownBotnet) {
      p.set("isKnownBotnet", filters.isKnownBotnet);
    }

    const start = localInputToIso(filters.lastSeenAfter);
    const end = localInputToIso(filters.lastSeenBefore);
    const invalidDates = Boolean(
      start && end && new Date(start).getTime() > new Date(end).getTime(),
    );
    if (!invalidDates) {
      if (start) p.set("lastSeenAfter", start);
      if (end) p.set("lastSeenBefore", end);
    }

    if (page > 1) p.set("page", String(page));
    if (limit !== 20) p.set("limit", String(limit));
    if (filters.sortBy !== "lastSeenAt") p.set("sortBy", filters.sortBy);
    if (filters.sortOrder !== "desc") p.set("sortOrder", filters.sortOrder);

    const qs = p.toString();
    if (lastUrlRef.current === qs) return;
    lastUrlRef.current = qs;
    setSearchParams(p, { replace: true });
  }, [filters, page, limit, setSearchParams]);

  // ---------------- Data ----------------
  const [entries, setEntries] = useState<ReputationEntryPublic[]>([]);
  const [pagination, setPagination] = useState<Pagination>({
    total: 0,
    page: 1,
    limit: 20,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  const [stats, setStats] = useState<ReputationStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{
    message: string;
    status?: number;
  } | null>(null);

  // ---------------- Drawer / Modal state ----------------
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEntry, setSelectedEntry] =
    useState<ReputationEntryPublic | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<DrawerLoadError | null>(null);
  const [modal, setModal] = useState<{
    kind: ActionKind;
    entry: ReputationEntryPublic;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const requestSeq = useRef(0);
  const inFlightRef = useRef(false);
  const detailSeq = useRef(0);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  // ---------------- Load list ----------------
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
        const res = await listReputation(query);
        if (id !== requestSeq.current) return;
        setEntries(res.data);
        setPagination(res.pagination);
        setError(null);
        if (res.pagination.totalPages > 0) {
          if (res.pagination.page > res.pagination.totalPages) {
            setPage(res.pagination.totalPages);
          }
        } else if (page > 1) {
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
    [query, toast, page],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // ---------------- Load stats ----------------
  const loadStats = useCallback(async () => {
    try {
      setStats(await getReputationStats());
    } catch {
      /* الكروت مساندة: فشلها لا يعطّل الصفحة */
    } finally {
      setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  // ---------------- Load detail (GET /reputation/:id) ----------------
  const loadDetail = useCallback(async (id: string, silent = false) => {
    const seq = ++detailSeq.current;
    if (!silent) {
      setDetailLoading(true);
      setDetailError(null);
    }
    try {
      const entry = await getReputationById(id);
      if (seq !== detailSeq.current) return;
      if (selectedIdRef.current !== id) return;
      setSelectedEntry(entry);
      setDetailError(null);
      setEntries((prev) =>
        prev.map((e) => (e.id === id ? entry : e)),
      );
    } catch (err) {
      if (seq !== detailSeq.current) return;
      if (selectedIdRef.current !== id) return;
      if (silent) return;
      const parsed = parseApiError(err);
      setDetailError({
        message: parsed.message,
        status: parsed.status,
        code: parsed.code,
      });
    } finally {
      if (seq === detailSeq.current && selectedIdRef.current === id) {
        setDetailLoading(false);
      }
    }
  }, []);

  const openDrawer = (entry: ReputationEntryPublic) => {
    selectedIdRef.current = entry.id;
    setSelectedId(entry.id);
    setSelectedEntry(null);
    setDetailError(null);
    void loadDetail(entry.id);
  };

  const closeDrawer = () => {
    detailSeq.current++;
    selectedIdRef.current = null;
    setSelectedId(null);
    setSelectedEntry(null);
    setDetailError(null);
    setDetailLoading(false);
  };

  // ---------------- Realtime bridge (reputation:update) ----------------
  useEffect(() => {
    if (!currentOrgId) return;
    let socketTimer: ReturnType<typeof setTimeout> | undefined;

    const onReputationUpdate = (event: Event) => {
      const payload = (event as CustomEvent<unknown>).detail;
      if (!isReputationRealtimePayload(payload)) return;
      if (payload.organizationId !== currentOrgId) return;

      // الـ payload إشارة (20 حقلًا) وليس السجل الكامل:
      // ندمج الحقول المشتركة مؤقتًا، ثم نعمل silent REST refresh للمزامنة.
      setEntries((prev) =>
        prev.map((e) =>
          e.id === payload.id ? mergeRealtimePayload(e, payload) : e,
        ),
      );
      setSelectedEntry((prev) =>
        prev && prev.id === payload.id
          ? mergeRealtimePayload(prev, payload)
          : prev,
      );
      setModal((prev) =>
        prev && prev.entry.id === payload.id
          ? { ...prev, entry: mergeRealtimePayload(prev.entry, payload) }
          : prev,
      );

      if (socketTimer) clearTimeout(socketTimer);
      socketTimer = setTimeout(() => {
        void load(true);
        void loadStats();
        if (selectedIdRef.current === payload.id) {
          void loadDetail(payload.id, true);
        }
      }, 350);
    };

    window.addEventListener(REPUTATION_UPDATE_WINDOW_EVENT, onReputationUpdate);
    return () => {
      window.removeEventListener(
        REPUTATION_UPDATE_WINDOW_EVENT,
        onReputationUpdate,
      );
      if (socketTimer) clearTimeout(socketTimer);
    };
  }, [currentOrgId, load, loadStats, loadDetail]);

  // ---------------- Handlers ----------------
  const updateFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
    setPage(1);
  };

  const resetFilters = () => {
    setFilters((prev) => ({
      ...EMPTY_FILTERS,
      sortBy: prev.sortBy,
      sortOrder: prev.sortOrder,
    }));
    setPage(1);
  };

  const handleSort = (field: ReputationSortBy) => {
    setFilters((prev) =>
      prev.sortBy === field
        ? {
            ...prev,
            sortOrder: prev.sortOrder === "asc" ? "desc" : "asc",
          }
        : { ...prev, sortBy: field, sortOrder: "desc" },
    );
    setPage(1);
  };

  const applyEntry = (updated: ReputationEntryPublic) => {
    setEntries((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
    setSelectedEntry((prev) =>
      prev && prev.id === updated.id ? updated : prev,
    );
    setModal((prev) =>
      prev && prev.entry.id === updated.id
        ? { ...prev, entry: updated }
        : prev,
    );
  };

  const runAction = async (
    entry: ReputationEntryPublic,
    fn: () => Promise<ActionResult>,
  ): Promise<ActionSubmitResult> => {
    setBusyId(entry.id);
    try {
      const res = await fn();
      applyEntry(res.entry);
      // changed === false → الحالة المطلوبة موجودة بالفعل (no-op)
      if (res.changed === false) {
        toast.info(t("toast.noChange"), res.message);
      } else {
        toast.success(t("toast.actionDone"), res.message);
      }
      void loadStats();
      // الحالة/الترتيب/الفلاتر قد تتغير بعد الإجراء: silent reconcile
      void load(true);
      return { ok: true };
    } catch (err) {
      const parsed = parseApiError(err);
      const message = actionErrorMessage(parsed, ts);
      toast.error(
        parsed.status === 403 ? t("toast.notAllowed") : t("toast.actionFailed"),
        message,
      );
      return {
        ok: false,
        fieldErrors: parsed.fieldErrors,
        message,
      };
    } finally {
      setBusyId(null);
    }
  };

  const openActionModal = (kind: ActionKind, entry: ReputationEntryPublic) => {
    const legacy = isLegacyEntry(entry);
    if (kind === "ban" && (legacy || entry.isAllowlisted)) return;
    if (kind === "allowlist" && legacy) return;
    setModal({ kind, entry });
  };

  // ---------------- Derived stats (من الباك، مش من الصفحة) ----------------
  const bannedCount = stats
    ? stats.byBanStatus.TEMPORARY + stats.byBanStatus.PERMANENT
    : null;
  const riskyCount = stats
    ? stats.byBand.HIGH + stats.byBand.CRITICAL
    : null;

  const hasFilters = hasActiveFilter(filters);
  const firstLoad = loading && entries.length === 0 && !error;

  // ==================================================================
  // Render
  // ==================================================================

  return (
    <PageShell>
      <PageHeader
        icon={Fingerprint}
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        actions={
          <Button
            icon={RefreshCw}
            loading={loading && entries.length > 0}
            onClick={() => {
              void load();
              void loadStats();
            }}
          >
            {t("page.refresh")}
          </Button>
        }
      />

      {/* ---------- Stats (من الباك لكل السجلات المطابقة) ---------- */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={t("stats.tracked")}
          value={formatNumber(stats?.total)}
          icon={Users}
          tone="cyan"
          loading={statsLoading}
          delay={0}
        />
        <StatCard
          label={t("stats.banned")}
          value={formatNumber(bannedCount)}
          icon={Ban}
          tone="rose"
          loading={statsLoading}
          delay={60}
          hint={
            stats
              ? t("stats.permanent", { count: stats.byBanStatus.PERMANENT })
              : undefined
          }
        />
        <StatCard
          label={t("stats.highRisk")}
          value={formatNumber(riskyCount)}
          icon={Clock}
          tone="amber"
          loading={statsLoading}
          delay={120}
          hint={t("stats.highRiskHint")}
        />
        <StatCard
          label={t("stats.botnets")}
          value={formatNumber(stats?.knownBotnets)}
          icon={Bot}
          tone="indigo"
          loading={statsLoading}
          delay={180}
          hint={
            stats
              ? t("stats.trustedHint", { count: stats.allowlisted })
              : undefined
          }
        />
      </div>

      {/* ---------- Score distribution ---------- */}
      <Card className="p-5" delay={150}>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">
            {t("distribution.title")}
          </h3>
          <span className="text-xs text-slate-500">
            {t("distribution.subtitle")}
          </span>
        </div>
        {statsLoading ? (
          <Skeleton className="h-3 w-full rounded-full" />
        ) : !stats || stats.total === 0 ? (
          <p className="text-sm text-slate-600">{t("distribution.empty")}</p>
        ) : (
          <>
            <div className="flex h-3 w-full overflow-hidden rounded-full bg-white/6">
              {BAND_ORDER.map((band) => {
                const count = stats.byBand[band];
                if (!count) return null;
                return (
                  <div
                    key={band}
                    title={`${BAND_META[band].label}: ${count}`}
                    className="falvex-anim-bar h-full"
                    style={{
                      width: `${(count / stats.total) * 100}%`,
                      backgroundColor: BAND_META[band].hex,
                    }}
                  />
                );
              })}
            </div>
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
              {BAND_ORDER.map((band) => (
                <span
                  key={band}
                  className="flex items-center gap-2 text-xs text-slate-400"
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: BAND_META[band].hex }}
                  />
                  {BAND_META[band].label}
                  <span className="text-slate-200">{stats.byBand[band]}</span>
                </span>
              ))}
            </div>
          </>
        )}
      </Card>

      {/* ---------- Filters ---------- */}
      <Card className="p-5" delay={200} accent>
        {/* Basic row: Search + ban + ipType + More/Clear */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex-1">
            <TextInput
              icon={Search}
              value={filters.search}
              maxLength={64}
              onChange={(e) => updateFilter("search", e.target.value)}
              placeholder={t("filters.search")}
            />
          </div>
          <SelectInput
            value={filters.banStatus}
            onChange={(e) => updateFilter("banStatus", e.target.value)}
            className="lg:w-44"
          >
            <option value="">{t("filters.allBans")}</option>
            <option value="NONE" className="bg-[#0D1013]">
              {t("filters.notBanned")}
            </option>
            <option value="TEMPORARY" className="bg-[#0D1013]">
              {t("filters.temp")}
            </option>
            <option value="PERMANENT" className="bg-[#0D1013]">
              {t("filters.perm")}
            </option>
          </SelectInput>
          <SelectInput
            value={filters.ipType}
            onChange={(e) => updateFilter("ipType", e.target.value)}
            className="lg:w-44"
          >
            <option value="">{t("filters.allIpTypes")}</option>
            {IP_TYPES.map((ip) => (
              <option key={ip} value={ip} className="bg-[#0D1013]">
                {ts(`ipTypes.${ip}`)}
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
            {hasFilters && (
              <Button icon={X} variant="ghost" onClick={resetFilters}>
                {t("filters.clear")}
              </Button>
            )}
          </div>
        </div>

        {/* Basic grid: Score range + seen date range */}
        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-white/6 pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("filters.minScore")} error={minScoreError}>
            <TextInput
              type="number"
              min={1}
              max={10}
              step={1}
              value={filters.minScore}
              invalid={Boolean(minScoreError)}
              onChange={(e) => updateFilter("minScore", e.target.value)}
              placeholder="1"
            />
          </Field>
          <Field label={t("filters.maxScore")} error={maxScoreError}>
            <TextInput
              type="number"
              min={1}
              max={10}
              step={1}
              value={filters.maxScore}
              invalid={Boolean(maxScoreError)}
              onChange={(e) => updateFilter("maxScore", e.target.value)}
              placeholder="10"
            />
          </Field>
          <Field label={t("filters.lastSeenAfter")} error={dateError}>
            <TextInput
              type="datetime-local"
              value={filters.lastSeenAfter}
              invalid={Boolean(dateError)}
              onChange={(e) =>
                updateFilter("lastSeenAfter", e.target.value)
              }
            />
          </Field>
          <Field label={t("filters.lastSeenBefore")} error={dateError}>
            <TextInput
              type="datetime-local"
              value={filters.lastSeenBefore}
              invalid={Boolean(dateError)}
              onChange={(e) =>
                updateFilter("lastSeenBefore", e.target.value)
              }
            />
          </Field>
        </div>

        {/* Advanced filters */}
        {showAdvanced && (
          <div className="falvex-anim-fade-in mt-4 grid grid-cols-1 gap-4 border-t border-white/6 pt-4 sm:grid-cols-2 lg:grid-cols-4">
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
            <Field label={t("filters.asn")} error={asnError}>
              <TextInput
                type="number"
                min={1}
                max={4_294_967_295}
                step={1}
                value={filters.asn}
                invalid={Boolean(asnError)}
                onChange={(e) => updateFilter("asn", e.target.value)}
                placeholder={t("filters.asnPlaceholder")}
              />
            </Field>
            <Field label={t("filters.isAllowlisted")}>
              <SelectInput
                value={filters.isAllowlisted}
                onChange={(e) =>
                  updateFilter("isAllowlisted", e.target.value)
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
            <Field label={t("filters.isManualBan")}>
              <SelectInput
                value={filters.isManualBan}
                onChange={(e) => updateFilter("isManualBan", e.target.value)}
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
            <Field label={t("filters.isKnownBotnet")}>
              <SelectInput
                value={filters.isKnownBotnet}
                onChange={(e) =>
                  updateFilter("isKnownBotnet", e.target.value)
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
            <Field label={t("filters.sortBy")}>
              <SelectInput
                value={filters.sortBy}
                onChange={(e) =>
                  updateFilter("sortBy", e.target.value as ReputationSortBy)
                }
              >
                {REPUTATION_SORT_FIELDS.map((field) => (
                  <option key={field} value={field} className="bg-[#0D1013]">
                    {ts(`sort.fields.${field}`)}
                  </option>
                ))}
              </SelectInput>
            </Field>
            <Field label={t("filters.sortOrder")}>
              <SelectInput
                value={filters.sortOrder}
                onChange={(e) =>
                  updateFilter(
                    "sortOrder",
                    e.target.value as ReputationSortOrder,
                  )
                }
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
      <Card delay={250}>
        {error && entries.length > 0 && (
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
              {t("page.refresh")}
            </Button>
          </div>
        )}
        {error && entries.length === 0 ? (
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
            <div className="overflow-x-auto">
              <table className="w-full min-w-225 text-left">
                <thead>
                  <tr className="border-b border-white/6">
                    {(
                      [
                        { label: t("table.identity"), sort: null },
                        { label: t("table.score"), sort: "score" as const },
                        {
                          label: t("table.banStatus"),
                          sort: "bannedUntil" as const,
                        },
                        {
                          label: t("table.failed"),
                          sort: "failedChecksCount" as const,
                        },
                        {
                          label: t("table.requests"),
                          sort: "totalRequests" as const,
                        },
                        {
                          label: t("table.lastSeen"),
                          sort: "lastSeenAt" as const,
                        },
                        { label: "", sort: null },
                      ] as Array<{
                        label: string;
                        sort: ReputationSortBy | null;
                      }>
                    ).map((col, index) => (
                      <th
                        key={col.sort ?? `plain-${index}`}
                        className="px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500"
                      >
                        {col.sort ? (
                          <button
                            type="button"
                            onClick={() => handleSort(col.sort!)}
                            className={cn(
                              "inline-flex items-center gap-1.5 hover:text-slate-300",
                              filters.sortBy === col.sort && "text-slate-300",
                            )}
                          >
                            {col.label}
                            {filters.sortBy === col.sort &&
                              (filters.sortOrder === "asc" ? (
                                <ArrowUp className="h-3 w-3 text-cyan-400" />
                              ) : (
                                <ArrowDown className="h-3 w-3 text-cyan-400" />
                              ))}
                          </button>
                        ) : (
                          col.label
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {firstLoad &&
                    Array.from({ length: 8 }).map((_, i) => (
                      <tr key={i} className="border-b border-white/4">
                        {Array.from({ length: 7 }).map((__, j) => (
                          <td key={j} className="px-5 py-4">
                            <Skeleton className="h-4 w-full max-w-28" />
                          </td>
                        ))}
                      </tr>
                    ))}

                  {entries.map((entry, index) => {
                    const busy = busyId === entry.id;
                    const legacy = isLegacyEntry(entry);
                    const identityValue = identityDisplayValue(entry);
                    const identityTypeLabel = entry.identityType
                      ? ts(`identity.types.${entry.identityType}`, {
                          defaultValue: entry.identityType,
                        })
                      : ts("identity.types.UNKNOWN");
                    const needUnban = entry.banStatus !== "NONE";
                    const banDisabledReason = legacy
                      ? t("table.banDisabledLegacy")
                      : entry.isAllowlisted
                        ? t("table.banDisabledAllowlisted")
                        : undefined;
                    const allowDisabledReason = legacy
                      ? t("table.allowlistDisabledLegacy")
                      : undefined;

                    return (
                      <tr
                        key={entry.id}
                        onClick={() => openDrawer(entry)}
                        style={{
                          animationDelay: `${Math.min(index, 12) * 25}ms`,
                        }}
                        className={cn(
                          "falvex-anim-fade-up cursor-pointer border-b border-white/4 hover:bg-white/3",
                          (loading || busy) && "opacity-60",
                        )}
                      >
                        <td className="px-5 py-3.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={legacy ? "amber" : "slate"}>
                              {identityTypeLabel}
                            </Badge>
                            {legacy && (
                              <Badge tone="amber">{t("table.legacy")}</Badge>
                            )}
                            {entry.isAllowlisted && (
                              <Badge tone="emerald">
                                {t("table.allowlisted")}
                              </Badge>
                            )}
                            {entry.isKnownBotnet && (
                              <Badge tone="rose">{t("table.botnet")}</Badge>
                            )}
                            {entry.isManualBan && (
                              <Badge tone="amber">
                                {t("table.manualBan")}
                              </Badge>
                            )}
                            {entry.fingerprintAmbiguous === true && (
                              <Badge tone="amber">
                                {t("table.ambiguous")}
                              </Badge>
                            )}
                          </div>
                          <p
                            dir="ltr"
                            className="mt-1.5 break-all font-mono text-sm text-white"
                          >
                            {identityValue ?? (
                              <span className="text-slate-500">
                                {t("drawer.values.notAvailable")}
                              </span>
                            )}
                          </p>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                            <span dir="ltr" className="font-mono">
                              {entry.ipAddress || t("table.noIpMetadata")}
                            </span>
                            {entry.countryCode && (
                              <span>{entry.countryCode}</span>
                            )}
                            <span>{ts(`ipTypes.${entry.ipType}`)}</span>
                          </div>
                        </td>
                        <td className="px-5 py-3.5">
                          <ScorePips
                            score={entry.score}
                            band={entry.scoreBand}
                          />
                          <div className="mt-1.5">
                            <Badge tone={BAND_META[entry.scoreBand].tone} dot>
                              {BAND_META[entry.scoreBand].label}
                            </Badge>
                          </div>
                        </td>
                        <td className="px-5 py-3.5">
                          <BanBadge entry={entry} />
                          {entry.banStatus === "TEMPORARY" && (
                            <p className="mt-1 text-[10px] text-slate-500">
                              {entry.bannedUntil
                                ? formatDateTime(entry.bannedUntil)
                                : t("table.tempNoUntil")}
                              {isStoredTemporaryBanExpired(entry) && (
                                <span className="text-amber-300">
                                  {" "}
                                  · {t("table.tempExpired")}
                                </span>
                              )}
                            </p>
                          )}
                        </td>
                        <td className="px-5 py-3.5 text-sm tabular-nums text-slate-300">
                          {entry.failedChecksCount.toLocaleString("en-US")}
                        </td>
                        <td className="px-5 py-3.5 text-sm tabular-nums text-slate-300">
                          {formatNumber(entry.totalRequests)}
                        </td>
                        <td
                          className="px-5 py-3.5 text-sm text-slate-400"
                          title={formatDateTime(entry.lastSeenAt)}
                        >
                          {timeAgo(entry.lastSeenAt)}
                        </td>
                        <td
                          className="px-4 py-3.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {canAct && (
                            <div className="flex items-center justify-end gap-1">
                              {needUnban ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  title={t("table.liftBan")}
                                  aria-label={t("table.liftBan")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openActionModal("unban", entry);
                                  }}
                                  className="rounded-lg p-2 text-emerald-400 hover:bg-emerald-500/10 disabled:opacity-40"
                                >
                                  <Unlock className="h-4 w-4" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busy || Boolean(banDisabledReason)}
                                  title={
                                    banDisabledReason ?? t("table.banDevice")
                                  }
                                  aria-label={t("table.banDevice")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openActionModal("ban", entry);
                                  }}
                                  className="rounded-lg p-2 text-rose-400 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                  <Ban className="h-4 w-4" />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={
                                  busy || Boolean(allowDisabledReason)
                                }
                                title={
                                  allowDisabledReason ??
                                  (entry.isAllowlisted
                                    ? t("table.removeTrust")
                                    : t("table.markTrusted"))
                                }
                                aria-label={
                                  entry.isAllowlisted
                                    ? t("table.removeTrust")
                                    : t("table.markTrusted")
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openActionModal("allowlist", entry);
                                }}
                                className={cn(
                                  "rounded-lg p-2 hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-40",
                                  entry.isAllowlisted
                                    ? "text-emerald-400"
                                    : "text-slate-400 hover:text-cyan-300",
                                )}
                              >
                                {entry.isAllowlisted ? (
                                  <ShieldOff className="h-4 w-4" />
                                ) : (
                                  <ShieldCheck className="h-4 w-4" />
                                )}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              {!loading && entries.length === 0 && (
                <EmptyState
                  icon={SlidersHorizontal}
                  title={
                    hasFilters
                      ? t("table.emptyTitle")
                      : t("table.emptyTitleNone")
                  }
                  description={
                    hasFilters ? t("table.emptyDesc") : t("table.emptyDescNone")
                  }
                  action={
                    hasFilters ? (
                      <Button icon={X} onClick={resetFilters}>
                        {t("filters.clearFilters")}
                      </Button>
                    ) : undefined
                  }
                />
              )}
            </div>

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

      <EntryDrawer
        entryId={selectedId}
        entry={selectedEntry}
        loading={detailLoading}
        error={detailError}
        onRetry={() => {
          if (selectedId) void loadDetail(selectedId);
        }}
        onClose={closeDrawer}
        canAct={canAct}
        busy={selectedId !== null && busyId === selectedId}
        onAction={(kind) => {
          if (selectedEntry) openActionModal(kind, selectedEntry);
        }}
      />

      <ActionModal
        kind={modal?.kind ?? null}
        entry={modal?.entry ?? null}
        onClose={() => setModal(null)}
        onBan={(input) => {
          const entry = modal?.entry;
          return entry
            ? runAction(entry, () => banEntry(entry.id, input))
            : Promise.resolve({ ok: false });
        }}
        onUnban={(input) => {
          const entry = modal?.entry;
          return entry
            ? runAction(entry, () => unbanEntry(entry.id, input))
            : Promise.resolve({ ok: false });
        }}
        onAllowlist={(input) => {
          const entry = modal?.entry;
          return entry
            ? runAction(entry, () => setAllowlist(entry.id, input))
            : Promise.resolve({ ok: false });
        }}
        onReset={(input) => {
          const entry = modal?.entry;
          return entry
            ? runAction(entry, () => resetEntry(entry.id, input))
            : Promise.resolve({ ok: false });
        }}
      />
    </PageShell>
  );
}
