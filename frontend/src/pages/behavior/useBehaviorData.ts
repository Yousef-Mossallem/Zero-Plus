// frontend/src/pages/behavior/useBehaviorData.ts
// ==================================================================
// Hook إدارة بيانات Behavior Analytics للسيرفر المختار
//  - كل Endpoint له حالة loading/error مستقلة (Promise.allSettled)
//  - يمنع عرض أرقام قديمة عند تبديل السيرفر أو الفترة الزمنية
//  - يحترم الصلاحيات (behavior:view / behavior:snippet / behavior:manage)
// ==================================================================

import { useCallback, useEffect, useRef, useState } from "react";

import { parseApiError } from "../../services/apiError";
import {
  getBehaviorClicks,
  getBehaviorFlows,
  getBehaviorPages,
  getBehaviorSnippet,
  getBehaviorSummary,
  getBehaviorTrend,
  getBehaviorVerification,
  rotateTrackingId,
  type BehaviorClickItem,
  type BehaviorFlowItem,
  type BehaviorPagesData,
  type BehaviorSnippetData,
  type BehaviorSortBy,
  type BehaviorSummaryData,
  type BehaviorTrendPoint,
  type BehaviorVerificationData,
  type SortOrder,
} from "../../services/behaviorService";

export interface SectionState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  code?: string;
  status?: number;
}

function emptySection<T>(loading = true): SectionState<T> {
  return { data: null, loading, error: null };
}

export interface BehaviorFiltersState {
  startDate: string;
  endDate: string;
  path: string;
  limit: number;
  pagesSortBy: Extract<
    BehaviorSortBy,
    | "pageViews"
    | "avgDwellMs"
    | "maxDwellMs"
    | "exitCount"
    | "exitRate"
    | "avgScrollDepth"
    | "longPauseCount"
  >;
  pagesSortOrder: SortOrder;
  clicksSortBy: Extract<BehaviorSortBy, "clickCount" | "rageClickCount">;
  clicksSortOrder: SortOrder;
  flowsSortOrder: SortOrder;
  trendSortOrder: SortOrder;
}

export function utcDateOffset(daysOffset: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + daysOffset);
  return d.toISOString().slice(0, 10);
}

export function defaultBehaviorFilters(): BehaviorFiltersState {
  return {
    startDate: utcDateOffset(-29),
    endDate: utcDateOffset(0),
    path: "",
    limit: 20,
    pagesSortBy: "pageViews",
    pagesSortOrder: "desc",
    clicksSortBy: "clickCount",
    clicksSortOrder: "desc",
    flowsSortOrder: "desc",
    trendSortOrder: "asc",
  };
}

export function useBehaviorData(
  serverId: string,
  filters: BehaviorFiltersState,
  perms: { canView: boolean; canSnippet: boolean },
) {
  const [verification, setVerification] = useState<
    SectionState<BehaviorVerificationData>
  >(() => emptySection(false));
  const [snippet, setSnippet] = useState<SectionState<BehaviorSnippetData>>(
    () => emptySection(false),
  );
  const [summary, setSummary] = useState<SectionState<BehaviorSummaryData>>(
    () => emptySection(false),
  );
  const [trend, setTrend] = useState<SectionState<BehaviorTrendPoint[]>>(() =>
    emptySection(false),
  );
  const [pages, setPages] = useState<SectionState<BehaviorPagesData>>(() =>
    emptySection(false),
  );
  const [flows, setFlows] = useState<SectionState<BehaviorFlowItem[]>>(() =>
    emptySection(false),
  );
  const [clicks, setClicks] = useState<SectionState<BehaviorClickItem[]>>(() =>
    emptySection(false),
  );
  const [tick, setTick] = useState(0);

  const reqRef = useRef(0);

  const reloadAll = useCallback(() => setTick((n) => n + 1), []);

  // جلب البيانات الأساسية عند تغيير السيرفر أو الفلاتر
  useEffect(() => {
    if (!serverId || !perms.canView) {
      setVerification(emptySection(false));
      setSnippet(emptySection(false));
      setSummary(emptySection(false));
      setTrend(emptySection(false));
      setPages(emptySection(false));
      setFlows(emptySection(false));
      setClicks(emptySection(false));
      return;
    }

    const id = ++reqRef.current;
    // تصفير البيانات القديمة فورًا عند تغيير السيرفر/الفترة لمنع عرض أرقام لا تخص الاختيار الجديد
    setVerification(emptySection(true));
    setSnippet(emptySection(perms.canSnippet));
    setSummary(emptySection(true));
    setTrend(emptySection(true));
    setPages(emptySection(true));
    setFlows(emptySection(true));
    setClicks(emptySection(true));

    const base = {
      startDate: filters.startDate || undefined,
      endDate: filters.endDate || undefined,
      path: filters.path || undefined,
      limit: filters.limit,
    };

    function settle<T>(
      res: PromiseSettledResult<T>,
      set: (s: SectionState<T>) => void,
    ) {
      if (res.status === "fulfilled") {
        set({ data: res.value, loading: false, error: null });
        return;
      }
      const parsed = parseApiError(res.reason);
      set({
        data: null,
        loading: false,
        error: parsed.message,
        code: parsed.code,
        status: parsed.status,
      });
    }

    void Promise.allSettled([
      getBehaviorVerification(serverId),
      perms.canSnippet
        ? getBehaviorSnippet(serverId)
        : Promise.resolve(null as unknown as BehaviorSnippetData),
      getBehaviorSummary(serverId, base),
      getBehaviorTrend(serverId, {
        ...base,
        sortBy: "day",
        sortOrder: filters.trendSortOrder,
      }),
      getBehaviorPages(serverId, {
        ...base,
        sortBy: filters.pagesSortBy,
        sortOrder: filters.pagesSortOrder,
      }),
      getBehaviorFlows(serverId, {
        ...base,
        sortBy: "transitionCount",
        sortOrder: filters.flowsSortOrder,
      }),
      getBehaviorClicks(serverId, {
        ...base,
        sortBy: filters.clicksSortBy,
        sortOrder: filters.clicksSortOrder,
      }),
    ]).then(([verRes, snipRes, sumRes, trRes, pgRes, flRes, clRes]) => {
      if (id !== reqRef.current) return;
      settle(verRes, setVerification);
      if (perms.canSnippet) settle(snipRes, setSnippet);
      settle(sumRes, setSummary);
      settle(trRes, setTrend);
      settle(pgRes, setPages);
      settle(flRes, setFlows);
      settle(clRes, setClicks);
    });
  }, [
    serverId,
    perms.canView,
    perms.canSnippet,
    filters.startDate,
    filters.endDate,
    filters.path,
    filters.limit,
    filters.pagesSortBy,
    filters.pagesSortOrder,
    filters.clicksSortBy,
    filters.clicksSortOrder,
    filters.flowsSortOrder,
    filters.trendSortOrder,
    tick,
  ]);

  const retrySnippet = useCallback(async () => {
    if (!serverId || !perms.canSnippet) return;
    setSnippet((s) => ({ ...s, loading: true, error: null }));
    try {
      const data = await getBehaviorSnippet(serverId);
      setSnippet({ data, loading: false, error: null });
    } catch (err) {
      const parsed = parseApiError(err);
      setSnippet({
        data: null,
        loading: false,
        error: parsed.message,
        code: parsed.code,
        status: parsed.status,
      });
    }
  }, [serverId, perms.canSnippet]);

  const handleRotateTrackingId = useCallback(async () => {
    if (!serverId) throw new Error("No server selected");
    const res = await rotateTrackingId(serverId);
    // تحديث فوري لـ trackingId ثم إعادة جلب verification و snippet
    setVerification((prev) =>
      prev.data
        ? { ...prev, data: { ...prev.data, trackingId: res.trackingId } }
        : prev,
    );
    void Promise.allSettled([
      getBehaviorVerification(serverId),
      perms.canSnippet ? getBehaviorSnippet(serverId) : Promise.resolve(null),
    ]).then(([vRes, sRes]) => {
      if (vRes.status === "fulfilled")
        setVerification({ data: vRes.value, loading: false, error: null });
      if (perms.canSnippet && sRes.status === "fulfilled" && sRes.value) {
        setSnippet({ data: sRes.value, loading: false, error: null });
      }
    });
    return res;
  }, [serverId, perms.canSnippet]);

  return {
    verification,
    snippet,
    summary,
    trend,
    pages,
    flows,
    clicks,
    reloadAll,
    retrySnippet,
    rotateTrackingId: handleRotateTrackingId,
  };
}
