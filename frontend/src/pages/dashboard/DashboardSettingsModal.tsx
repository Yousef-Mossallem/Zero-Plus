// frontend/src/pages/dashboard/DashboardSettingsModal.tsx
// ==================================================================
// نافذة إعدادات الداشبورد (GET/PATCH/DELETE /dashboard/config)
//  - OWNER / ADMIN: تعديل وحفظ وإعادة ضبط
//  - ANALYST: عرض فقط (Read-only)
//  - بتتعرض عبر Portal في document.body علشان تظهر في الشاشة الظاهرة
//    دايمًا مهما كان سكرول الصفحة أو الـ transform بتاع الأب
// ==================================================================

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  RotateCcw,
  Save,
  Settings2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button, SelectInput } from "../../components/ui/kit";
import type {
  DashboardConfig,
  DashboardLayoutItem,
  DashboardRange,
  DashboardWidgetKey,
  ServerSummaryItem,
  TopBy,
  UpdateDashboardConfigInput,
} from "../../services/dashboardService";
import { parseApiError } from "../../services/apiError";

export const DEFAULT_WIDGET_ORDER: DashboardWidgetKey[] = [
  "attention",
  "overview",
  "timeline",
  "top",
  "servers",
  "threat-map",
  "recent-activity",
  "notifications",
];

export function normalizeLayout(
  layout: DashboardLayoutItem[] | null | undefined,
): DashboardLayoutItem[] {
  const byKey = new Map<string, DashboardLayoutItem>();
  for (const item of layout ?? []) {
    byKey.set(item.key, item);
  }

  const merged: DashboardLayoutItem[] = DEFAULT_WIDGET_ORDER.map((key, idx) => {
    const saved = byKey.get(key);
    return {
      key,
      visible: saved ? saved.visible : true,
      order: saved?.order ?? idx + 1,
    };
  });

  return merged.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}

const fieldLabelCls = "mb-1.5 block text-xs font-medium text-slate-300";

export default function DashboardSettingsModal({
  open,
  onClose,
  config,
  servers,
  canEdit,
  onSave,
  onReset,
}: {
  open: boolean;
  onClose: () => void;
  config: DashboardConfig | null;
  servers: ServerSummaryItem[];
  canEdit: boolean;
  onSave: (input: UpdateDashboardConfigInput) => Promise<DashboardConfig>;
  onReset: () => Promise<DashboardConfig>;
}) {
  const { t } = useTranslation("dashboard");

  const [defaultRange, setDefaultRange] = useState<DashboardRange>("24h");
  const [defaultTopBy, setDefaultTopBy] = useState<TopBy>("ip");
  const [defaultServerId, setDefaultServerId] = useState<string>("");
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<number>(45);
  const [layout, setLayout] = useState<DashboardLayoutItem[]>(() =>
    normalizeLayout(null),
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !config) return;
    setDefaultRange(config.defaultRange);
    setDefaultTopBy(config.defaultTopBy);
    setDefaultServerId(config.defaultServerId ?? "");
    setRefreshIntervalSec(config.refreshIntervalSec);
    setLayout(normalizeLayout(config.layout));
    setError(null);
  }, [open, config]);

  // قفل سكرول الصفحة اللي ورا النافذة + إغلاق بزر Escape
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, saving, onClose]);

  if (!open) return null;

  const move = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= layout.length) return;
    const next = [...layout];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item);
    setLayout(next.map((w, i) => ({ ...w, order: i + 1 })));
  };

  const toggleVisible = (key: string) => {
    setLayout((prev) =>
      prev.map((w) => (w.key === key ? { ...w, visible: !w.visible } : w)),
    );
  };

  const handleSave = async () => {
    if (!canEdit) return;
    const clampedRefresh = Math.min(
      3600,
      Math.max(15, Math.round(Number(refreshIntervalSec) || 45)),
    );
    setSaving(true);
    setError(null);
    try {
      await onSave({
        defaultRange,
        defaultTopBy,
        defaultServerId: defaultServerId || null,
        refreshIntervalSec: clampedRefresh,
        layout: layout.map((w, i) => ({
          key: w.key,
          visible: w.visible,
          order: i + 1,
        })),
      });
      onClose();
    } catch (err) {
      setError(parseApiError(err).message);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    if (!canEdit) return;
    setSaving(true);
    setError(null);
    try {
      await onReset();
      onClose();
    } catch (err) {
      setError(parseApiError(err).message);
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/12 bg-[#0D1013] shadow-2xl shadow-black/60"
      >
        {/* ===== الهيدر (ثابت فوق) ===== */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/8 bg-linear-to-b from-white/4 to-transparent px-5 py-4 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-cyan-400/25 bg-cyan-400/10">
              <Settings2 className="h-[18px] w-[18px] text-cyan-400" />
            </span>
            <h2 className="text-base font-semibold text-white">
              {t("settings.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-white/5 hover:text-white"
            aria-label={t("settings.close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* ===== المحتوى (هو اللي بيتسكرول) ===== */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
          {!canEdit && (
            <div className="mb-4 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3.5 py-2.5 text-xs text-amber-200">
              {t("settings.readOnlyNote")}
            </div>
          )}

          {error && (
            <div className="mb-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          <div className="space-y-6">
            {/* الإعدادات العامة */}
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={fieldLabelCls}>
                  {t("settings.defaultRange")}
                </label>
                <SelectInput
                  value={defaultRange}
                  disabled={!canEdit}
                  onChange={(e) =>
                    setDefaultRange(e.target.value as DashboardRange)
                  }
                >
                  <option value="1h">1h</option>
                  <option value="24h">24h</option>
                  <option value="7d">7d</option>
                  <option value="30d">30d</option>
                </SelectInput>
              </div>

              <div>
                <label className={fieldLabelCls}>
                  {t("settings.defaultTopBy")}
                </label>
                <SelectInput
                  value={defaultTopBy}
                  disabled={!canEdit}
                  onChange={(e) => setDefaultTopBy(e.target.value as TopBy)}
                >
                  <option value="ip">{t("top.tabs.ip")}</option>
                  <option value="path">{t("top.tabs.path")}</option>
                  <option value="country">{t("top.tabs.country")}</option>
                  <option value="asn">{t("top.tabs.asn")}</option>
                  <option value="ipType">{t("top.tabs.ipType")}</option>
                  <option value="stage">{t("top.tabs.stage")}</option>
                </SelectInput>
              </div>

              <div>
                <label className={fieldLabelCls}>
                  {t("settings.defaultServer")}
                </label>
                <SelectInput
                  value={defaultServerId}
                  disabled={!canEdit}
                  onChange={(e) => setDefaultServerId(e.target.value)}
                >
                  <option value="">{t("page.allServers")}</option>
                  {servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.domain}
                    </option>
                  ))}
                </SelectInput>
              </div>

              <div>
                <label className={fieldLabelCls}>
                  {t("settings.refreshInterval")}
                </label>
                <input
                  type="number"
                  min={15}
                  max={3600}
                  disabled={!canEdit}
                  value={refreshIntervalSec}
                  onChange={(e) =>
                    setRefreshIntervalSec(Number(e.target.value))
                  }
                  className="h-10 w-full rounded-xl border border-white/10 bg-white/5 px-3 text-sm text-white outline-none transition focus:border-cyan-400/50 focus:bg-white/7 disabled:cursor-not-allowed disabled:opacity-50"
                />
              </div>
            </div>

            {/* ترتيب الودجتس */}
            <div>
              <div className="mb-2.5 flex items-center justify-between">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                  {t("settings.widgetsLayout")}
                </p>
                <span className="text-[11px] text-slate-500">
                  {layout.filter((w) => w.visible).length}/{layout.length}
                </span>
              </div>

              <ul className="space-y-1.5">
                {layout.map((w, idx) => (
                  <li
                    key={w.key}
                    className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-xs transition ${
                      w.visible
                        ? "border-white/10 bg-white/4"
                        : "border-white/6 bg-white/2 opacity-60"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/6 text-[11px] font-semibold text-slate-400">
                        {idx + 1}
                      </span>
                      <span className="truncate font-medium text-slate-200">
                        {t(`settings.widgets.${w.key}` as never)}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={!canEdit || idx === 0}
                        onClick={() => move(idx, -1)}
                        className="rounded-md p-1.5 text-slate-400 transition hover:bg-white/8 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
                        title={t("settings.moveUp")}
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={!canEdit || idx === layout.length - 1}
                        onClick={() => move(idx, 1)}
                        className="rounded-md p-1.5 text-slate-400 transition hover:bg-white/8 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
                        title={t("settings.moveDown")}
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={!canEdit}
                        onClick={() => toggleVisible(w.key)}
                        className="rounded-md p-1.5 text-slate-300 transition hover:bg-white/8 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent"
                        title={
                          w.visible ? t("settings.hide") : t("settings.show")
                        }
                      >
                        {w.visible ? (
                          <Eye className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <EyeOff className="h-3.5 w-3.5 text-slate-500" />
                        )}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>

        {/* ===== الفوتر (ثابت تحت، الأزرار دايمًا ظاهرة) ===== */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-white/8 bg-[#0D1013] px-5 py-4 sm:px-6">
          {canEdit ? (
            <Button variant="ghost" onClick={handleReset} disabled={saving}>
              <RotateCcw className="h-4 w-4" />
              {t("settings.reset")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t("settings.close")}
            </Button>
            {canEdit && (
              <Button variant="primary" onClick={handleSave} loading={saving}>
                <Save className="h-4 w-4" />
                {t("settings.save")}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
