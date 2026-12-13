// frontend/src/pages/landing/LandingGlobalMap.tsx
// ==================================================================
// لوحة الرصد العالمي — مبسّطة
// ست مناطق، حمل حي، رابط للخريطة العامة. بلا مؤشرات إضافية.
// ==================================================================

import { ExternalLink, Globe2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Reveal } from './LandingShared'
import { AnycastBeacon3D } from './Floating3DShapes'

const HORIZON_MAP_URL = 'https://horizon.netscout.com/?mapPosition=22.08~50.36~1.00'

const REGIONS = [
  { code: 'FRA', city: 'Frankfurt', load: 92, volume: '8.4 Tbps' },
  { code: 'IAD', city: 'Virginia', load: 78, volume: '6.1 Tbps' },
  { code: 'SIN', city: 'Singapore', load: 64, volume: '4.8 Tbps' },
  { code: 'AMS', city: 'Amsterdam', load: 51, volume: '3.2 Tbps' },
  { code: 'GRU', city: 'São Paulo', load: 38, volume: '2.1 Tbps' },
  { code: 'DXB', city: 'Dubai', load: 24, volume: '1.4 Tbps' },
]

export default function LandingGlobalMap() {
  const { t } = useTranslation('landing')

  return (
    <section className="border-y border-white/[0.06]">
      <div className="mx-auto max-w-6xl px-6 py-20">
        <Reveal>
          <div className="flex flex-wrap items-end justify-between gap-5">
            <div className="max-w-xl">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                {t('home.globalMap.badge')}
              </p>
              <h2 className="mt-3 font-display text-[28px] font-normal leading-[1.12] tracking-[-0.03em] text-white sm:text-[36px]">
                {t('home.globalMap.title')}
              </h2>
              <p className="mt-3 text-[13px] leading-[1.8] text-slate-400">
                {t('home.globalMap.description')}
              </p>
            </div>

            <div className="flex items-center gap-4">
              <AnycastBeacon3D size={104} className="hidden sm:flex" />
              <a
                href={HORIZON_MAP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-lg border border-white/[0.1] px-3.5 py-2 text-[11px] font-medium text-slate-300 transition-colors hover:border-white/20 hover:text-white"
              >
                <ExternalLink className="h-3 w-3" />
                {t('home.globalMap.openExternal')}
              </a>
            </div>
          </div>
        </Reveal>

        <Reveal delay={80}>
          <div className="mt-10 overflow-hidden rounded-2xl border border-white/[0.07] bg-ink-850">
            <div className="flex items-center justify-between border-b border-white/[0.06] px-6 py-4">
              <div className="flex items-center gap-2.5">
                <Globe2 className="h-4 w-4 text-slate-500" />
                <span className="text-[12.5px] text-slate-300">{t('home.globalMap.cardTitle')}</span>
              </div>
              <span className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.14em] text-emerald-400">
                <span className="h-1 w-1 rounded-full bg-emerald-400" />
                {t('home.globalMap.liveBadge')}
              </span>
            </div>

            <ul className="divide-y divide-white/[0.05] px-6">
              {REGIONS.map((r) => (
                <li key={r.code} className="grid grid-cols-[1fr_auto] items-center gap-6 py-3.5">
                  <div className="min-w-0">
                    <div className="flex items-baseline gap-2.5">
                      <span className="w-8 shrink-0 font-mono text-[9px] text-slate-600">{r.code}</span>
                      <span className="truncate text-[12.5px] text-slate-300">{r.city}</span>
                      <span className="ms-auto font-mono text-[9.5px] tabular-nums text-slate-500">
                        {r.load}%
                      </span>
                    </div>
                    <div className="mt-2 h-0.5 w-full bg-white/[0.05]">
                      <div
                        className={`h-full ${
                          r.load > 80
                            ? 'bg-gradient-to-r from-amber-400/60 to-amber-300'
                            : 'bg-gradient-to-r from-signal-500 to-signal-300'
                        }`}
                        style={{ width: `${r.load}%` }}
                      />
                    </div>
                  </div>
                  <span className="font-mono text-[10.5px] tabular-nums text-slate-400" dir="ltr">
                    {r.volume}
                  </span>
                </li>
              ))}
            </ul>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-6 py-3 text-[10px] text-slate-600">
              <span>{t('home.globalMap.sourceNote')}</span>
              <a
                href={HORIZON_MAP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-signal-300/80 transition-colors hover:text-signal-200"
              >
                {t('home.globalMap.fallbackHint')}
              </a>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  )
}
