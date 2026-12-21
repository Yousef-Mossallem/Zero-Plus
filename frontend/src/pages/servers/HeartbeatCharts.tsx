// frontend/src/pages/servers/HeartbeatCharts.tsx
// ==================================================================
// رسوم بيانية لسجل نبضات الـ Agent (GUARD فقط)
//   GET /servers/:serverId/heartbeats?limit&from&to&tunnelUpOnly
//   - التاريخ المتاح محدود بـ 14 يومًا، بحد أقصى 500 سجل
//   - القيم الـ null تظل null (connectNulls={false} بدون تحويل إلى 0)
// ==================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Activity, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  EmptyState,
  ErrorState,
  SelectInput,
  Skeleton,
} from "../../components/ui/kit";
import {
  getApiErrorText,
  listHeartbeats,
  type HeartbeatItem,
} from "../../services/serversService";

type RangeOpt = "1h" | "24h" | "7d" | "14d";

function computeFromIso(range: RangeOpt): string {
  const now = Date.now();
  const ms =
    range === "1h"
      ? 3600_000
      : range === "24h"
        ? 86_400_000
        : range === "7d"
          ? 7 * 86_400_000
          : 14 * 86_400_000;
  return new Date(now - ms).toISOString();
}

function fmtTime(iso: string, range: RangeOpt): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return range === "1h" || range === "24h"
    ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
}

export default function HeartbeatCharts({ serverId }: { serverId: string }) {
  const { t } = useTranslation("servers");
  const [range, setRange] = useState<RangeOpt>("24h");
  const [tunnelUpOnly, setTunnelUpOnly] = useState(false);
  const [items, setItems] = useState<HeartbeatItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listHeartbeats(serverId, {
        limit: 200,
        from: computeFromIso(range),
        ...(tunnelUpOnly ? { tunnelUpOnly: true } : {}),
      });
      // الباك يرجع createdAt DESC — نعكسها للعرض الزمني من الأقدم للأحدث
      setItems([...res.items].reverse());
    } catch (err) {
      setError(getApiErrorText(err));
    } finally {
      setLoading(false);
    }
  }, [serverId, range, tunnelUpOnly]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasNetData = useMemo(
    () => items.some((i) => i.netRxBytesPs !== null || i.netTxBytesPs !== null),
    [items],
  );
  const hasOriginOrRps = useMemo(
    () =>
      items.some((i) => i.originLatMs !== null || i.suggestedMaxRps !== null),
    [items],
  );

  return (
    <section className="space-y-4 rounded-2xl border border-white/8 bg-white/2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-cyan-400" />
          <h4 className="text-xs font-semibold uppercase tracking-[0.16em] text-cyan-400/90">
            {t("drawer.heartbeats.title")}
          </h4>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="w-28">
            <SelectInput
              value={range}
              onChange={(e) => setRange(e.target.value as RangeOpt)}
            >
              <option value="1h">1h</option>
              <option value="24h">24h</option>
              <option value="7d">7d</option>
              <option value="14d">14d</option>
            </SelectInput>
          </div>
          <label className="flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/10 bg-white/3 px-2.5 py-1.5 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={tunnelUpOnly}
              onChange={(e) => setTunnelUpOnly(e.target.checked)}
              className="accent-cyan-400"
            />
            {t("drawer.heartbeats.tunnelUpOnly")}
          </label>
          <Button
            size="sm"
            variant="ghost"
            icon={RefreshCw}
            onClick={() => void load()}
            disabled={loading}
          />
        </div>
      </div>

      {loading && items.length === 0 ? (
        <Skeleton className="h-48 w-full rounded-xl" />
      ) : error ? (
        <ErrorState message={error} onRetry={() => void load()} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={Activity}
          title={t("drawer.heartbeats.empty")}
          description={t("drawer.heartbeats.emptyDesc")}
        />
      ) : (
        <div className="space-y-4">
          {/* 1. CPU / RAM / Disk */}
          <div className="rounded-xl border border-white/6 bg-[#0D1013] p-3">
            <p className="mb-2 text-xs font-medium text-slate-300">
              {t("drawer.heartbeats.resourcesTitle")}
            </p>
            <div className="h-44 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart
                  data={items}
                  margin={{ top: 4, right: 8, left: -16, bottom: 0 }}
                >
                  <CartesianGrid
                    stroke="rgba(255,255,255,0.05)"
                    vertical={false}
                  />
                  <XAxis
                    dataKey="createdAt"
                    tickFormatter={(v) => fmtTime(String(v), range)}
                    stroke="#9AA0A6"
                    fontSize={10}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    stroke="#9AA0A6"
                    fontSize={10}
                    tickLine={false}
                    axisLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#0D1013",
                      borderColor: "rgba(255,255,255,0.12)",
                      borderRadius: "10px",
                      fontSize: "11px",
                    }}
                    labelFormatter={(v) => new Date(String(v)).toLocaleString()}
                  />
                  <Line
                    type="monotone"
                    dataKey="cpuPercent"
                    name="CPU %"
                    stroke="#0E7490"
                    strokeWidth={2}
                    dot={false}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="ramPercent"
                    name="RAM %"
                    stroke="#0E7490"
                    strokeWidth={2}
                    dot={false}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="diskPercent"
                    name="Disk %"
                    stroke="#FDE293"
                    strokeWidth={1.5}
                    dot={false}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* 2. Network RX / TX */}
          {hasNetData && (
            <div className="rounded-xl border border-white/6 bg-[#0D1013] p-3">
              <p className="mb-2 text-xs font-medium text-slate-300">
                {t("drawer.heartbeats.networkTitle")}
              </p>
              <div className="h-36 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={items}
                    margin={{ top: 4, right: 8, left: -10, bottom: 0 }}
                  >
                    <CartesianGrid
                      stroke="rgba(255,255,255,0.05)"
                      vertical={false}
                    />
                    <XAxis
                      dataKey="createdAt"
                      tickFormatter={(v) => fmtTime(String(v), range)}
                      stroke="#9AA0A6"
                      fontSize={10}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      stroke="#9AA0A6"
                      fontSize={10}
                      tickLine={false}
                      axisLine={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "#0D1013",
                        borderColor: "rgba(255,255,255,0.12)",
                        borderRadius: "10px",
                        fontSize: "11px",
                      }}
                      labelFormatter={(v) =>
                        new Date(String(v)).toLocaleString()
                      }
                    />
                    <Line
                      type="monotone"
                      dataKey="netRxBytesPs"
                      name="RX B/s"
                      stroke="#0E7490"
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="netTxBytesPs"
                      name="TX B/s"
                      stroke="#818cf8"
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* 3. Suggested Max RPS & Origin Latency */}
          {hasOriginOrRps && (
            <div className="rounded-xl border border-white/6 bg-[#0D1013] p-3">
              <p className="mb-2 text-xs font-medium text-slate-300">
                {t("drawer.heartbeats.capacityLatencyTitle")}
              </p>
              <div className="h-36 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={items}
                    margin={{ top: 4, right: 8, left: -10, bottom: 0 }}
                  >
                    <CartesianGrid
                      stroke="rgba(255,255,255,0.05)"
                      vertical={false}
                    />
                    <XAxis
                      dataKey="createdAt"
                      tickFormatter={(v) => fmtTime(String(v), range)}
                      stroke="#9AA0A6"
                      fontSize={10}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      stroke="#9AA0A6"
                      fontSize={10}
                      tickLine={false}
                      axisLine={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "#0D1013",
                        borderColor: "rgba(255,255,255,0.12)",
                        borderRadius: "10px",
                        fontSize: "11px",
                      }}
                      labelFormatter={(v) =>
                        new Date(String(v)).toLocaleString()
                      }
                    />
                    <Line
                      type="monotone"
                      dataKey="suggestedMaxRps"
                      name="Suggested RPS"
                      stroke="#0E7490"
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="originLatMs"
                      name="Origin Latency (ms)"
                      stroke="#F6AEA9"
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
