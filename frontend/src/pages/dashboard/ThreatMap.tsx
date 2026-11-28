// frontend/src/pages/dashboard/ThreatMap.tsx
// ==================================================================
// توزيع التهديدات حسب الدولة من GET /dashboard/threat-map
// بطاقات تفاعلية محسّنة تعرض مستوى الخطورة، إجمالي الطلبات، ونسبة الحظر
// ==================================================================

import { Globe2, ShieldAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Card, EmptyState, ErrorState, Skeleton } from '../../components/ui/kit'
import type { ThreatCountry, ThreatLevel, ThreatMapData } from '../../services/dashboardService'
import { cn, formatNumber } from '../../utils/format'
import type { Section } from './useDashboardData'

const LEVEL_STYLES: Record<
  ThreatLevel,
  { tile: string; dot: string; bar: string; badge: string; text: string }
> = {
  critical: {
    tile: 'border-rose-500/35 bg-linear-to-br from-rose-500/12 via-rose-500/5 to-transparent hover:border-rose-400/55 hover:shadow-rose-500/10',
    dot: 'bg-rose-500',
    bar: 'bg-rose-400',
    badge: 'bg-rose-500/15 text-rose-300 border-rose-500/25',
    text: 'text-rose-300',
  },
  high: {
    tile: 'border-orange-400/30 bg-linear-to-br from-orange-400/10 via-orange-400/4 to-transparent hover:border-orange-400/50 hover:shadow-orange-500/10',
    dot: 'bg-orange-400',
    bar: 'bg-orange-400',
    badge: 'bg-orange-400/15 text-orange-300 border-orange-400/25',
    text: 'text-orange-300',
  },
  medium: {
    tile: 'border-amber-300/25 bg-linear-to-br from-amber-300/8 via-amber-300/3 to-transparent hover:border-amber-300/45 hover:shadow-amber-500/10',
    dot: 'bg-amber-300',
    bar: 'bg-amber-300',
    badge: 'bg-amber-300/15 text-amber-200 border-amber-300/25',
    text: 'text-amber-200',
  },
  low: {
    tile: 'border-emerald-400/20 bg-linear-to-br from-emerald-400/8 via-emerald-400/3 to-transparent hover:border-emerald-400/40 hover:shadow-emerald-500/10',
    dot: 'bg-emerald-400',
    bar: 'bg-emerald-400',
    badge: 'bg-emerald-400/15 text-emerald-300 border-emerald-400/25',
    text: 'text-emerald-300',
  },
}

const ORDER: ThreatLevel[] = ['critical', 'high', 'medium', 'low']

/** اسم الدولة من كودها (Intl مدمج في المتصفح بحسب اللغة الحالية) */
function getCountryName(code: string, lang = 'en'): string {
  try {
    return new Intl.DisplayNames([lang], { type: 'region' }).of(code.toUpperCase()) ?? code
  } catch {
    return code
  }
}

function Tile({ c, i, lang }: { c: ThreatCountry; i: number; lang: string }) {
  const { t } = useTranslation('dashboard')
  const l = LEVEL_STYLES[c.threatLevel] ?? LEVEL_STYLES.low
  const name = getCountryName(c.code, lang)
  const blockedPct = Math.max(0, Math.min(100, c.blockRate * 100))

  return (
    <div
      style={{ animationDelay: `${Math.min(i, 20) * 25}ms` }}
      title={`${name} — ${formatNumber(c.total)} requests, ${blockedPct.toFixed(1)}% blocked`}
      className={cn(
        'zp-anim-scale-in group relative flex flex-col justify-between rounded-2xl border p-3.5 transition-all duration-300 hover:-translate-y-0.5 hover:shadow-lg',
        l.tile,
      )}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <span
            dir="ltr"
            className="inline-flex items-center rounded-md border border-white/10 bg-white/5 px-2 py-0.5 font-mono text-xs font-bold tracking-wider text-white"
          >
            {c.code.toUpperCase()}
          </span>

          <span className="relative flex h-2.5 w-2.5 items-center justify-center">
            {(c.threatLevel === 'critical' || c.threatLevel === 'high') && (
              <span className={cn('absolute inset-0 animate-ping rounded-full opacity-50', l.dot)} />
            )}
            <span className={cn('relative h-2 w-2 rounded-full', l.dot)} />
          </span>
        </div>

        <p className="mt-2 truncate text-xs font-medium text-slate-300" title={name}>
          {name}
        </p>
      </div>

      <div className="mt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-base font-bold tabular-nums text-white">
            {formatNumber(c.total)}
          </span>
          <span className={cn('text-[11px] font-semibold tabular-nums', l.text)}>
            {t('threatMap.blockedPct', { pct: blockedPct.toFixed(0) })}
          </span>
        </div>

        {/* شريط نسبة الحظر */}
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/8">
          <div
            className={cn('h-full rounded-full transition-all duration-500', l.bar)}
            style={{ width: `${blockedPct}%` }}
          />
        </div>
      </div>
    </div>
  )
}

export default function ThreatMap({
  section,
  onRetry,
}: {
  section: Section<ThreatMapData>
  onRetry: () => void
}) {
  const { t, i18n } = useTranslation('dashboard')
  const countries = section.data?.countries ?? []
  const sorted = [...countries].sort(
    (a, b) => ORDER.indexOf(a.threatLevel) - ORDER.indexOf(b.threatLevel) || b.total - a.total,
  )

  const countsByLevel = ORDER.reduce<Record<ThreatLevel, number>>(
    (acc, lvl) => {
      acc[lvl] = countries.filter((c) => c.threatLevel === lvl).length
      return acc
    },
    { critical: 0, high: 0, medium: 0, low: 0 },
  )

  return (
    <Card accent className="p-5 sm:p-6" delay={250}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-cyan-500/20 bg-cyan-500/10 text-cyan-300">
            <Globe2 className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white sm:text-base">
              {t('threatMap.title')}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">{t('threatMap.subtitle')}</p>
          </div>
        </div>

        {/* Legend pills مع عداد كل مستوى */}
        <div className="flex flex-wrap items-center gap-2">
          {ORDER.map((k) => (
            <span
              key={k}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium',
                LEVEL_STYLES[k].badge,
              )}
            >
              <span className={cn('h-1.5 w-1.5 rounded-full', LEVEL_STYLES[k].dot)} />
              <span>{t(`threatMap.levels.${k}` as never)}</span>
              {countries.length > 0 && (
                <span className="font-mono text-[10px] opacity-80">
                  {countsByLevel[k]}
                </span>
              )}
            </span>
          ))}
        </div>
      </div>

      {section.loading && !section.data ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
          {Array.from({ length: 12 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full rounded-2xl" />
          ))}
        </div>
      ) : section.error && !section.data ? (
        <ErrorState message={section.error} onRetry={onRetry} />
      ) : sorted.length === 0 ? (
        <EmptyState icon={Globe2} title={t('threatMap.empty')} description="" />
      ) : (
        <>
          <div
            className={cn(
              'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6',
              section.loading && 'opacity-60 transition-opacity',
            )}
          >
            {sorted.map((c, i) => (
              <Tile key={c.code} c={c} i={i} lang={i18n.language} />
            ))}
          </div>

          {(section.data?.unknownCountryTotal ?? 0) > 0 && (
            <div className="mt-4 inline-flex items-center gap-2 rounded-xl border border-white/8 bg-white/3 px-3 py-1.5 text-xs text-slate-400">
              <ShieldAlert className="h-3.5 w-3.5 text-slate-500" />
              <span>
                {t('threatMap.unknown', { count: formatNumber(section.data?.unknownCountryTotal) })}
              </span>
            </div>
          )}
        </>
      )}
    </Card>
  )
}
