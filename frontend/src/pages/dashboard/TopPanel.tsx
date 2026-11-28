// frontend/src/pages/dashboard/TopPanel.tsx
// ==================================================================
// أعلى المصادر/المسارات من GET /dashboard/top?by=...&limit=10
// Tabs: ip | path | country | asn | ipType | stage
// كل صف: القيمة + شريط نسبي (total) مقسّم blocked/challenged + متوسط الخطورة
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

function riskColor(score: number): string {
  if (score >= 80) return 'text-rose-300'
  if (score >= 60) return 'text-orange-300'
  if (score >= 31) return 'text-amber-300'
  return 'text-emerald-300'
}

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
                style={{ animationDelay: `${i * 40}ms` }}
                className="zp-anim-fade-up rounded-xl border border-white/6 bg-white/2 p-3 transition hover:border-white/12 hover:bg-white/4"
              >
                <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
                  <span className="flex min-w-0 items-center gap-2 truncate font-mono text-slate-200" title={item.label ?? item.value}>
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-white/6 font-sans text-[11px] font-bold text-slate-400">
                      {i + 1}
                    </span>
                    <span className="truncate">
                      <DynamicText text={item.label || item.value} />
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2.5 text-xs">
                    <span className="font-medium text-slate-300 tabular-nums">{formatNumber(item.total)} req</span>
                    <span className={cn('rounded-md bg-white/5 px-1.5 py-0.5 font-semibold tabular-nums', riskColor(item.avgRiskScore))}>
                      {t('top.avgRisk', { score: item.avgRiskScore.toFixed(0) })}
                    </span>
                  </span>
                </div>
                <div className="relative h-1.5 overflow-hidden rounded-full bg-white/6">
                  <div className="zp-anim-bar absolute inset-y-0 start-0 rounded-full bg-cyan-400/60" style={{ width: `${width}%` }} />
                  <div className="zp-anim-bar absolute inset-y-0 start-0 rounded-full bg-indigo-400" style={{ width: `${blockedW + challengedW}%` }} />
                  <div className="zp-anim-bar absolute inset-y-0 start-0 rounded-full bg-rose-500" style={{ width: `${blockedW}%` }} />
                </div>
                <p className="mt-1.5 text-[11px] text-slate-500">
                  {formatNumber(item.blocked)} blocked · {formatNumber(item.challenged)} challenged
                </p>
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}
