// frontend/src/pages/dashboard/DashboardSettingsModal.tsx
// ==================================================================
// نافذة إعدادات الداشبورد (GET/PATCH/DELETE /dashboard/config)
//  - OWNER / ADMIN: تعديل وحفظ وإعادة ضبط
//  - ANALYST: عرض فقط (Read-only)
// ==================================================================

import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Eye, EyeOff, RotateCcw, Save, Settings2, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, SelectInput } from '../../components/ui/kit'
import type {
  DashboardConfig,
  DashboardLayoutItem,
  DashboardRange,
  DashboardWidgetKey,
  ServerSummaryItem,
  TopBy,
  UpdateDashboardConfigInput,
} from '../../services/dashboardService'
import { parseApiError } from '../../services/apiError'

export const DEFAULT_WIDGET_ORDER: DashboardWidgetKey[] = [
  'attention',
  'overview',
  'timeline',
  'top',
  'servers',
  'threat-map',
  'recent-activity',
  'notifications',
]

export function normalizeLayout(layout: DashboardLayoutItem[] | null | undefined): DashboardLayoutItem[] {
  const byKey = new Map<string, DashboardLayoutItem>()
  for (const item of layout ?? []) {
    byKey.set(item.key, item)
  }

  const merged: DashboardLayoutItem[] = DEFAULT_WIDGET_ORDER.map((key, idx) => {
    const saved = byKey.get(key)
    return {
      key,
      visible: saved ? saved.visible : true,
      order: saved?.order ?? idx + 1,
    }
  })

  return merged.sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
}

export default function DashboardSettingsModal({
  open,
  onClose,
  config,
  servers,
  canEdit,
  onSave,
  onReset,
}: {
  open: boolean
  onClose: () => void
  config: DashboardConfig | null
  servers: ServerSummaryItem[]
  canEdit: boolean
  onSave: (input: UpdateDashboardConfigInput) => Promise<DashboardConfig>
  onReset: () => Promise<DashboardConfig>
}) {
  const { t } = useTranslation('dashboard')

  const [defaultRange, setDefaultRange] = useState<DashboardRange>('24h')
  const [defaultTopBy, setDefaultTopBy] = useState<TopBy>('ip')
  const [defaultServerId, setDefaultServerId] = useState<string>('')
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<number>(45)
  const [layout, setLayout] = useState<DashboardLayoutItem[]>(() => normalizeLayout(null))

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !config) return
    setDefaultRange(config.defaultRange)
    setDefaultTopBy(config.defaultTopBy)
    setDefaultServerId(config.defaultServerId ?? '')
    setRefreshIntervalSec(config.refreshIntervalSec)
    setLayout(normalizeLayout(config.layout))
    setError(null)
  }, [open, config])

  if (!open) return null

  const move = (idx: number, dir: -1 | 1) => {
    const target = idx + dir
    if (target < 0 || target >= layout.length) return
    const next = [...layout]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item)
    setLayout(next.map((w, i) => ({ ...w, order: i + 1 })))
  }

  const toggleVisible = (key: string) => {
    setLayout((prev) => prev.map((w) => (w.key === key ? { ...w, visible: !w.visible } : w)))
  }

  const handleSave = async () => {
    if (!canEdit) return
    const clampedRefresh = Math.min(3600, Math.max(15, Math.round(Number(refreshIntervalSec) || 45)))
    setSaving(true)
    setError(null)
    try {
      await onSave({
        defaultRange,
        defaultTopBy,
        defaultServerId: defaultServerId || null,
        refreshIntervalSec: clampedRefresh,
        layout: layout.map((w, i) => ({ key: w.key, visible: w.visible, order: i + 1 })),
      })
      onClose()
    } catch (err) {
      setError(parseApiError(err).message)
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (!canEdit) return
    setSaving(true)
    setError(null)
    try {
      await onReset()
      onClose()
    } catch (err) {
      setError(parseApiError(err).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-lg rounded-2xl border border-white/12 bg-[#0D1013] p-5 shadow-2xl sm:p-6"
      >
        <div className="mb-4 flex items-center justify-between gap-3 border-b border-white/8 pb-3">
          <div className="flex items-center gap-2.5">
            <Settings2 className="h-5 w-5 text-cyan-400" />
            <h2 className="text-base font-semibold text-white">{t('settings.title')}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-white"
            aria-label={t('settings.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!canEdit && (
          <div className="mb-4 rounded-xl border border-amber-400/25 bg-amber-400/8 px-3.5 py-2.5 text-xs text-amber-200">
            {t('settings.readOnlyNote')}
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                {t('settings.defaultRange')}
              </label>
              <SelectInput
                value={defaultRange}
                disabled={!canEdit}
                onChange={(e) => setDefaultRange(e.target.value as DashboardRange)}
              >
                <option value="1h">1h</option>
                <option value="24h">24h</option>
                <option value="7d">7d</option>
                <option value="30d">30d</option>
              </SelectInput>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                {t('settings.defaultTopBy')}
              </label>
              <SelectInput
                value={defaultTopBy}
                disabled={!canEdit}
                onChange={(e) => setDefaultTopBy(e.target.value as TopBy)}
              >
                <option value="ip">{t('top.tabs.ip')}</option>
                <option value="path">{t('top.tabs.path')}</option>
                <option value="country">{t('top.tabs.country')}</option>
                <option value="asn">{t('top.tabs.asn')}</option>
                <option value="ipType">{t('top.tabs.ipType')}</option>
                <option value="stage">{t('top.tabs.stage')}</option>
              </SelectInput>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                {t('settings.defaultServer')}
              </label>
              <SelectInput
                value={defaultServerId}
                disabled={!canEdit}
                onChange={(e) => setDefaultServerId(e.target.value)}
              >
                <option value="">{t('page.allServers')}</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.domain}
                  </option>
                ))}
              </SelectInput>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                {t('settings.refreshInterval')}
              </label>
              <input
                type="number"
                min={15}
                max={3600}
                disabled={!canEdit}
                value={refreshIntervalSec}
                onChange={(e) => setRefreshIntervalSec(Number(e.target.value))}
                className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm text-white outline-none focus:border-cyan-400/50 disabled:opacity-50"
              />
            </div>
          </div>

          <div>
            <p className="mb-2 text-xs font-medium text-slate-300">{t('settings.widgetsLayout')}</p>
            <ul className="max-h-52 space-y-1.5 overflow-y-auto pe-1">
              {layout.map((w, idx) => (
                <li
                  key={w.key}
                  className="flex items-center justify-between rounded-xl border border-white/8 bg-white/3 px-3 py-2 text-xs"
                >
                  <span className="font-medium text-slate-200">{t(`settings.widgets.${w.key}` as never)}</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={!canEdit || idx === 0}
                      onClick={() => move(idx, -1)}
                      className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-white disabled:opacity-30"
                      title={t('settings.moveUp')}
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={!canEdit || idx === layout.length - 1}
                      onClick={() => move(idx, 1)}
                      className="rounded p-1 text-slate-400 hover:bg-white/5 hover:text-white disabled:opacity-30"
                      title={t('settings.moveDown')}
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={!canEdit}
                      onClick={() => toggleVisible(w.key)}
                      className="rounded p-1 text-slate-300 hover:bg-white/5 hover:text-white disabled:opacity-30"
                      title={w.visible ? t('settings.hide') : t('settings.show')}
                    >
                      {w.visible ? <Eye className="h-3.5 w-3.5 text-emerald-400" /> : <EyeOff className="h-3.5 w-3.5 text-slate-500" />}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-white/8 pt-4">
          {canEdit ? (
            <Button variant="ghost" onClick={handleReset} disabled={saving}>
              <RotateCcw className="h-4 w-4" />
              {t('settings.reset')}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t('settings.close')}
            </Button>
            {canEdit && (
              <Button variant="primary" onClick={handleSave} loading={saving}>
                <Save className="h-4 w-4" />
                {t('settings.save')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
