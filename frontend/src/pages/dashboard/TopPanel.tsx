// frontend/src/pages/dashboard/TopPanel.tsx
// ==================================================================
// أعلى المصادر/المسارات (summary.top أو GET /dashboard/top)
// Tabs: ip | path | country | asn | ipType | stage
// يعرض value + fallback للـ label + total / blocked / avgRiskScore / maxRiskScore
// ==================================================================

import { ListOrdered } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Card, EmptyState, ErrorState, Skeleton } from '../../components/ui/kit'
import DynamicText from '../../components/DynamicText'
import type { TopBy, TopData } from '../../services/dashboardService'
import { cn, formatNumber } from '../../utils/format'
import type { Section } from './useDashboardData'

const TABS_CONFIG: Array<{ by: TopBy; labelKey: string }> = [
  { by: 'ip', labelKey: 'top.tabs.ip' },
  { by: 'path', labelKey: 'top.tabs.path' },
  { by: 'country', labelKey: 'top.tabs.country' },
  { by: 'asn', labelKey: 'top.tabs.asn' },
  { by: 'ipType', labelKey: 'top.tabs.ipType' },
  { by: 'stage', labelKey: 'top.tabs.stage' },
]

export default function TopPanel({
  section,
  by,
  onBy,
  onRetry,
}: {
  section: Section<TopData>
  by: TopBy
  onBy: (by: TopBy) => void
  onRetry: () => void
}) {
  const { t } = useTranslation('dashboard')
  const items = section.data?.items ?? []
  const max = Math.max(1, ...items.map((i) => i.total))

  return (
    <Card accent className="p-5 sm:p-6" delay={150}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-300">
            <ListOrdered className="h-4.5 w-4.5" />
          </div>
          <h3 className="text-sm font-semibold text-white sm:text-base">{t('top.title')}</h3>
        </div>
        <div className="flex flex-wrap gap-1 rounded-xl border border-white/8 bg-white/3 p-1">
          {TABS_CONFIG.map((tab) => (
            <button
              key={tab.by}
              type="button"
              onClick={() => onBy(tab.by)}
              className={cn(
                'rounded-lg px-2.5 py-1 text-xs font-medium transition',
                by === tab.by
                  ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/25'
                  : 'text-slate-400 hover:bg-white/5 hover:text-white',
              )}
            >
              {t(tab.labelKey as never)}
            </button>
          ))}
        </div>
      </div>

      {section.loading && !section.data ? (
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-14 w-full rounded-xl" />
          ))}
        </div>
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : items.length === 0 ? (
        <EmptyState icon={ListOrdered} title={t('top.empty')} description="" />
      ) : (
        <ul className={cn('space-y-2.5 transition-opacity', section.loading && 'opacity-60')}>
          {items.map((item, i) => {
            const width = (item.total / max) * 100
            const blockedW = item.total ? (item.blocked / item.total) * width : 0
            const challengedW = item.total ? (item.challenged / item.total) * width : 0

            return (
              <li
                key={`${item.value}-${i}`}
                className="rounded-xl border border-white/6 bg-white/2 p-3 transition hover:border-white/15 hover:bg-white/4"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-slate-500">#{i + 1}</span>
                      <span dir="ltr" className="truncate font-mono text-sm font-medium text-white">
                        {item.value || '—'}
                      </span>
                      {item.label && (
                        <DynamicText
                          text={item.label}
                          as="span"
                          className="truncate text-xs text-slate-400"
                        />
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-xs tabular-nums">
                    <span className="font-semibold text-white">{formatNumber(item.total)}</span>
                    <span className="text-rose-300">{formatNumber(item.blocked)} blk</span>
                    <span className="text-slate-400">
                      {t('top.avgRisk', { score: item.avgRiskScore.toFixed(1) })}
                    </span>
                    <span className="hidden text-slate-500 sm:inline">
                      {t('top.maxRisk', { score: item.maxRiskScore })}
                    </span>
                  </div>
                </div>

                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/8">
                  <div className="flex h-full">
                    <div className="bg-rose-400" style={{ width: `${blockedW}%` }} />
                    <div className="bg-indigo-400" style={{ width: `${challengedW}%` }} />
                    <div
                      className="bg-cyan-400/70"
                      style={{ width: `${Math.max(0, width - blockedW - challengedW)}%` }}
                    />
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
