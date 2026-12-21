// frontend/src/pages/dashboard/useDashboardData.ts
// ==================================================================
// Hook تحميل بيانات الداشبورد من backend/modules/dashboard
//  - يقرأ الإعدادات أولاً من GET /dashboard/config ويطبّق الافتراضيات
//  - المصدر الأساسي: GET /dashboard/summary?range&serverId&topBy
//  - تفاصيل السيرفرات: GET /dashboard/servers (بالتوازي مع summary)
//  - تبديل Top Dimension: GET /dashboard/top مستقل بدون إعادة تحميل summary بالكامل
//  - تحديث تلقائي حسب refreshIntervalSec (يوقف عند إخفاء التاب أو وجود طلب جاري)
//  - 403 (VIEWER) → forbidden = true
// ==================================================================

import { useCallback, useEffect, useRef, useState } from "react";

import { parseApiError } from "../../services/apiError";
import {
  getDashboardConfig,
  getServersSummary,
  getSummary,
  getTop,
  resetDashboardConfig,
  updateDashboardConfig,
  type DashboardConfig,
  type DashboardRange,
  type DashboardSummaryData,
  type ServersSummaryData,
  type TopBy,
  type TopData,
  type UpdateDashboardConfigInput,
} from "../../services/dashboardService";

export interface Section<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

function initial<T>(): Section<T> {
  return { data: null, loading: true, error: null };
}

const DEFAULT_REFRESH_SEC = 45;

export function useDashboardData() {
  const [config, setConfig] = useState<DashboardConfig | null>(null);
  const [configReady, setConfigReady] = useState(false);

  const [range, setRange] = useState<DashboardRange>("24h");
  const [serverId, setServerId] = useState<string>("all");
  const [topBy, setTopBy] = useState<TopBy>("ip");

  const [summary, setSummary] =
    useState<Section<DashboardSummaryData>>(initial);
  const [servers, setServers] = useState<Section<ServersSummaryData>>(initial);
  const [top, setTop] = useState<Section<TopData>>(initial);

  const [forbidden, setForbidden] = useState(false);
  const [tick, setTick] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

  const reqId = useRef(0);
  const topReq = useRef(0);
  const inFlight = useRef(false);
  const topByRef = useRef<TopBy>(topBy);
  topByRef.current = topBy;

  const refresh = useCallback(() => {
    if (!inFlight.current) setTick((n) => n + 1);
  }, []);

  // 1. تحميل إعدادات الداشبورد عند الفتح
  useEffect(() => {
    let active = true;
    getDashboardConfig()
      .then((cfg) => {
        if (!active) return;
        setConfig(cfg);
        setRange(cfg.defaultRange);
        setTopBy(cfg.defaultTopBy);
        setServerId(cfg.defaultServerId ?? "all");
        setConfigReady(true);
      })
      .catch((err) => {
        if (!active) return;
        const parsed = parseApiError(err);
        if (parsed.status === 403) setForbidden(true);
        setConfigReady(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // 2. تحديث تلقائي حسب refreshIntervalSec من الإعدادات
  const refreshIntervalMs =
    Math.min(
      3600,
      Math.max(15, config?.refreshIntervalSec ?? DEFAULT_REFRESH_SEC),
    ) * 1000;

  useEffect(() => {
    if (!configReady || forbidden) return;
    const timer = setInterval(() => {
      if (!document.hidden && !inFlight.current) {
        setTick((n) => n + 1);
      }
    }, refreshIntervalMs);
    return () => clearInterval(timer);
  }, [configReady, forbidden, refreshIntervalMs]);

  // 3. تحميل /dashboard/summary + /dashboard/servers
  useEffect(() => {
    if (!configReady || forbidden) return;

    const id = ++reqId.current;
    inFlight.current = true;

    const busy = <T>(s: Section<T>): Section<T> => ({
      ...s,
      loading: true,
      error: null,
    });
    setSummary(busy);
    setServers(busy);

    const currentTopBy = topByRef.current;

    void Promise.allSettled([
      getSummary({ range, serverId: serverId || "all", topBy: currentTopBy }),
      getServersSummary(),
    ])
      .then(([sumRes, srvRes]) => {
        if (id !== reqId.current) return;

        if (sumRes.status === "fulfilled") {
          setForbidden(false);
          setSummary({ data: sumRes.value, loading: false, error: null });
          setTop({
            data: {
              by: sumRes.value.topBy,
              range: sumRes.value.range,
              limit: sumRes.value.top.length,
              serverId: sumRes.value.serverId,
              items: sumRes.value.top,
              generatedAt: sumRes.value.generatedAt,
            },
            loading: false,
            error: null,
          });
          setUpdatedAt(new Date(sumRes.value.generatedAt));
        } else {
          const parsed = parseApiError(sumRes.reason);
          if (parsed.status === 403) setForbidden(true);
          setSummary((prev) => ({
            data: parsed.status === 404 ? null : prev.data,
            loading: false,
            error: parsed.message,
          }));
        }

        if (srvRes.status === "fulfilled") {
          setServers({ data: srvRes.value, loading: false, error: null });
        } else {
          const parsed = parseApiError(srvRes.reason);
          if (parsed.status === 403) setForbidden(true);
          setServers((prev) => ({
            ...prev,
            loading: false,
            error: parsed.message,
          }));
        }
      })
      .finally(() => {
        if (id === reqId.current) inFlight.current = false;
      });
  }, [configReady, forbidden, range, serverId, tick]);

  // 4. تبديل Top Dimension بشكل مستقل via GET /dashboard/top
  const handleTopByChange = useCallback(
    (nextBy: TopBy) => {
      setTopBy(nextBy);
      if (!configReady || forbidden) return;
      const id = ++topReq.current;
      setTop((s) => ({ ...s, loading: true, error: null }));
      getTop(
        nextBy,
        range,
        10,
        serverId && serverId !== "all" ? serverId : undefined,
      )
        .then((data) => {
          if (id === topReq.current)
            setTop({ data, loading: false, error: null });
        })
        .catch((err) => {
          if (id === topReq.current) {
            const parsed = parseApiError(err);
            setTop((s) => ({ ...s, loading: false, error: parsed.message }));
          }
        });
    },
    [configReady, forbidden, range, serverId],
  );

  const retryTop = useCallback(() => {
    handleTopByChange(topByRef.current);
  }, [handleTopByChange]);

  // 5. حفظ / إعادة ضبط إعدادات الداشبورد (OWNER / ADMIN)
  const saveConfig = useCallback(async (input: UpdateDashboardConfigInput) => {
    const updated = await updateDashboardConfig(input);
    setConfig(updated);
    return updated;
  }, []);

  const resetConfig = useCallback(async () => {
    const defaults = await resetDashboardConfig();
    setConfig(defaults);
    setRange(defaults.defaultRange);
    setTopBy(defaults.defaultTopBy);
    setServerId(defaults.defaultServerId ?? "all");
    return defaults;
  }, []);

  return {
    config,
    configReady,
    range,
    setRange,
    serverId,
    setServerId,
    topBy,
    setTopBy: handleTopByChange,
    summary,
    servers,
    top,
    forbidden,
    updatedAt,
    refresh,
    retryTop,
    saveConfig,
    resetConfig,
  };
}
