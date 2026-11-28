// frontend/src/pages/dashboard/GlobalDdosMap.tsx
// ==================================================================
// خريطة هجمات الـ DDoS العالمية المباشرة (NETSCOUT Cyber Threat Horizon)
// تعرض الخريطة التفاعلية داخل إطار مخصص مع دعم التكبير وإعادة التحميل
// وفتح نافذة مستقلة في حال حظر المتصفح للـ iframe عبر X-Frame-Options.
// ==================================================================

import { useState } from 'react'
import { ExternalLink, Globe, Maximize2, Minimize2, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Card, Skeleton } from '../../components/ui/kit'
import { cn } from '../../utils/format'

const HORIZON_MAP_URL = 'https://horizon.netscout.com/?mapPosition=22.08~50.36~1.00'

export default function GlobalDdosMap() {
  const { t } = useTranslation('dashboard')
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const handleReload = () => {
    setLoaded(false)
    setReloadKey((k) => k + 1)
  }

  return (
    <Card accent delay={300} className="overflow-hidden p-5">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-linear-to-br from-rose-500/20 to-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/20">
            <Globe className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-white">{t('globalMap.title')}</h3>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-rose-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-400" />
                {t('globalMap.liveBadge')}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">{t('globalMap.subtitle')}</p>
          </div>
        </div>

        {/* Controls */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReload}
            title={t('globalMap.reload')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/4 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-cyan-400/30 hover:bg-white/8 hover:text-white"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', !loaded && 'animate-spin')} />
            <span className="hidden sm:inline">{t('globalMap.reload')}</span>
          </button>

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? t('globalMap.collapse') : t('globalMap.expand')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/4 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-cyan-400/30 hover:bg-white/8 hover:text-white"
          >
            {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            <span className="hidden sm:inline">
              {expanded ? t('globalMap.collapse') : t('globalMap.expand')}
            </span>
          </button>

          <a
            href={HORIZON_MAP_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/25 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-300 transition hover:bg-cyan-500/20"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>{t('globalMap.openExternal')}</span>
          </a>
        </div>
      </div>

      {/* Map Viewport */}
      <div
        className={cn(
          'relative w-full overflow-hidden rounded-xl border border-white/10 bg-[#04070f] transition-all duration-300',
          expanded ? 'h-[75vh] min-h-[560px]' : 'h-[480px]',
        )}
      >
        {!loaded && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#04070f]">
            <Skeleton className="h-12 w-12 rounded-full" />
            <p className="text-xs text-slate-400">{t('globalMap.loading')}</p>
          </div>
        )}

        <iframe
          key={reloadKey}
          src={HORIZON_MAP_URL}
          title={t('globalMap.title')}
          onLoad={() => setLoaded(true)}
          allow="fullscreen"
          referrerPolicy="no-referrer-when-downgrade"
          className="h-full w-full border-0"
        />
      </div>

      {/* Footer note in case external host blocks iframe via X-Frame-Options / CSP */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <span>{t('globalMap.sourceNote')}</span>
        <a
          href={HORIZON_MAP_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-400 hover:underline"
        >
          {t('globalMap.fallbackHint')}
        </a>
      </div>
    </Card>
  )
}
