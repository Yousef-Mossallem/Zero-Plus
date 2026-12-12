// frontend/src/pages/landing/LandingGlobalMap.tsx
// ==================================================================
// خريطة هجمات الـ DDoS العالمية المباشرة — العنصر الرئيسي (Centerpiece)
// في صفحة الـ Landing: حجم أكبر، توهج متوازن مريح للعين، وظهور بارز
// مباشرة بعد قسم الـ Hero مع الحفاظ على أنيميشن الصفحة.
// ==================================================================

import { useState } from 'react'
import { ExternalLink, Globe2, Maximize2, Minimize2, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Reveal, SectionHeading, cardClass } from './LandingShared'

const HORIZON_MAP_URL = 'https://horizon.netscout.com/?mapPosition=22.08~50.36~1.00'

export default function LandingGlobalMap() {
  const { t } = useTranslation('landing')
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const handleReload = () => {
    setLoaded(false)
    setReloadKey((k) => k + 1)
  }

  return (
    <section className="relative mx-auto max-w-[1400px] px-4 pb-24 pt-6 sm:px-6">
      {/* Spotlight ambient glow — هادئ ومريح للعين */}
      <div className="pointer-events-none absolute left-1/2 top-1/2 -z-10 h-[520px] w-[900px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-linear-to-r from-cyan-500/8 via-blue-500/8 to-indigo-500/8 blur-[140px]" />

      <SectionHeading
        badge={t('home.globalMap.badge')}
        title={t('home.globalMap.title')}
        description={t('home.globalMap.description')}
      />

      <Reveal>
        <div
          className={`${cardClass} group relative overflow-hidden border-cyan-500/20 bg-[#070b15]/85 p-3 shadow-[0_24px_80px_-20px_rgba(6,182,212,0.18)] ring-1 ring-cyan-400/15 transition-all duration-500 hover:border-cyan-400/35 sm:p-5`}
        >
          {/* Top glowing gradient line */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-cyan-400/75 to-transparent" />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-linear-to-r from-transparent via-indigo-400/40 to-transparent" />

          {/* Top Bar */}
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 px-1">
            <div className="flex items-center gap-3.5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-cyan-400/25 bg-linear-to-br from-cyan-500/20 to-blue-600/20 text-cyan-300 shadow-lg shadow-cyan-500/10">
                <Globe2 className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="text-base font-bold text-white sm:text-lg">
                    {t('home.globalMap.cardTitle')}
                  </h3>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                    <span className="relative flex h-2 w-2">
                      <span className="absolute inset-0 h-2 w-2 animate-ping rounded-full bg-emerald-400 opacity-70" />
                      <span className="relative block h-2 w-2 rounded-full bg-emerald-400" />
                    </span>
                    {t('home.globalMap.liveBadge')}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-400 sm:text-sm">
                  {t('home.globalMap.cardSubtitle')}
                </p>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleReload}
                title={t('home.globalMap.reload')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${!loaded ? 'animate-spin text-cyan-400' : ''}`} />
                <span className="hidden sm:inline">{t('home.globalMap.reload')}</span>
              </button>

              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                title={expanded ? t('home.globalMap.collapse') : t('home.globalMap.expand')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs font-medium text-slate-300 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
              >
                {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
                <span className="hidden sm:inline">
                  {expanded ? t('home.globalMap.collapse') : t('home.globalMap.expand')}
                </span>
              </button>

              <a
                href={HORIZON_MAP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-4 py-2 text-xs font-semibold text-cyan-200 shadow-sm shadow-cyan-500/15 transition hover:border-cyan-300/50 hover:bg-cyan-500/25"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{t('home.globalMap.openExternal')}</span>
              </a>
            </div>
          </div>

          {/* Centerpiece Map Viewport */}
          <div
            className={`relative w-full overflow-hidden rounded-2xl border border-white/10 bg-[#050811] transition-all duration-500 ease-out ${
              expanded ? 'h-[82vh] min-h-[620px]' : 'h-[540px] sm:h-[640px]'
            }`}
          >
            {/* Loading placeholder */}
            {!loaded && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-[#050811]">
                <div className="relative flex h-16 w-16 items-center justify-center rounded-full border border-cyan-500/30 bg-cyan-500/10 text-cyan-300">
                  <div className="absolute inset-0 animate-ping rounded-full bg-cyan-400/15" />
                  <Globe2 className="h-7 w-7 animate-pulse" />
                </div>
                <p className="text-sm font-medium text-slate-400">
                  {t('home.globalMap.loading')}
                </p>
              </div>
            )}

            <iframe
              key={reloadKey}
              src={HORIZON_MAP_URL}
              title={t('home.globalMap.cardTitle')}
              onLoad={() => setLoaded(true)}
              allow="fullscreen"
              referrerPolicy="no-referrer-when-downgrade"
              className="h-full w-full border-0 transition-opacity duration-500"
            />

            {/* Soft edge vignette for eye comfort */}
            <div className="pointer-events-none absolute inset-0 rounded-2xl shadow-[inset_0_0_48px_rgba(5,7,15,0.6)]" />
          </div>

          {/* Calm Footer */}
          <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-slate-500">
            <span>{t('home.globalMap.sourceNote')}</span>
            <a
              href={HORIZON_MAP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-cyan-400/90 transition hover:text-cyan-300 hover:underline"
            >
              {t('home.globalMap.fallbackHint')}
            </a>
          </div>
        </div>
      </Reveal>
    </section>
  )
}
