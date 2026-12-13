// frontend/src/pages/landing/LandingLayout.tsx
// ==================================================================
// هيكل صفحات الموقع التعريفي — "Atlas" edition
// Calm dark canvas, hairline chrome, turquoise signal, no gimmicks.
// ==================================================================

import { useEffect, useState, type ReactNode } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Menu, X, Mail, Phone, MapPin } from 'lucide-react'

import { ZeroLogo } from '../../components/ZeroLogo'
import LanguageSwitcher from '../../components/LanguageSwitcher'
import { toSupported } from '../../i18n/languages'
import { landingPath, type LandingPage } from '../../router/paths'
import { useAuthStore, selectIsAuthenticated } from '../../store/authStore'
import GeminiAura from './GeminiAura'

const NAV_LINKS: { key: 'home' | 'about' | 'contact' | 'policies'; page: LandingPage }[] = [
  { key: 'home', page: '' },
  { key: 'about', page: 'about' },
  { key: 'contact', page: 'contact' },
  { key: 'policies', page: 'legal' },
]

const LEGAL_LINKS = ['privacy', 'terms', 'refund'] as const

// ============================================================
// Ambient canvas
// ============================================================
function Scene() {
  return (
    <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-ink-950">
      <div
        className="absolute inset-0"
        style={{
          background: `
            radial-gradient(760px 420px at 12% -12%, rgba(14, 116, 144, 0.16), transparent 66%),
            radial-gradient(680px 380px at 92% -8%, rgba(66, 133, 244, 0.09), transparent 70%)
          `,
        }}
      />
      <div
        className="absolute inset-0 opacity-[0.22]"
        style={{
          backgroundImage: 'radial-gradient(rgba(255,255,255,0.16) 1px, transparent 1px)',
          backgroundSize: '26px 26px',
          maskImage: 'radial-gradient(ellipse 70% 45% at 50% 0%, #000 0%, transparent 80%)',
          WebkitMaskImage: 'radial-gradient(ellipse 70% 45% at 50% 0%, #000 0%, transparent 80%)',
        }}
      />
      <GeminiAura subtle />
    </div>
  )
}

// ============================================================
// Wordmark
// ============================================================
function Logo({ to, large = false }: { to: string; large?: boolean }) {
  return (
    <Link to={to} className="group flex items-center gap-2.5" aria-label="Zero Plus">
      <ZeroLogo size={large ? 34 : 28} className="transition-transform duration-500 group-hover:rotate-[8deg]" />
      <span
        className={`font-display font-medium tracking-[-0.03em] text-white ${
          large ? 'text-[21px]' : 'text-[17px]'
        }`}
        dir="ltr"
      >
        Zero<span className="text-signal-300">Plus</span>
      </span>
    </Link>
  )
}

// ============================================================
// Layout
// ============================================================
export default function LandingLayout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const { t, i18n } = useTranslation('nav')
  const isAuthenticated = useAuthStore(selectIsAuthenticated)
  const [menuOpen, setMenuOpen] = useState(false)
  const [scrolled, setScrolled] = useState(false)

  const lng = toSupported(i18n.resolvedLanguage ?? i18n.language)
  const homePath = landingPath(lng)

  useEffect(() => {
    window.scrollTo(0, 0)
    setMenuOpen(false)
  }, [pathname])

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <div className="relative min-h-screen w-full overflow-x-hidden bg-ink-950 text-white">
      <Scene />

      {/* Header */}
      <header
        className={`sticky top-0 z-40 border-b transition-colors duration-300 ${
          scrolled
            ? 'border-white/[0.07] bg-ink-950/85 backdrop-blur-xl'
            : 'border-transparent bg-transparent'
        }`}
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4 sm:px-6">
          <Logo to={homePath} />

          <nav className="hidden items-center gap-7 lg:flex">
            {NAV_LINKS.map((l) => (
              <NavLink
                key={l.key}
                to={landingPath(lng, l.page)}
                end
                className={({ isActive }) =>
                  `relative py-2 text-[12.5px] font-medium transition-colors ${
                    isActive ? 'text-white' : 'text-slate-400 hover:text-white'
                  }`
                }
              >
                {({ isActive }) => (
                  <>
                    {t(`landing.links.${l.key}`)}
                    <span
                      className={`absolute inset-x-0 -bottom-px h-px transition-opacity ${
                        isActive ? 'bg-signal-400 opacity-100' : 'opacity-0'
                      }`}
                    />
                  </>
                )}
              </NavLink>
            ))}
          </nav>

          <div className="hidden shrink-0 items-center gap-2 lg:flex">
            <LanguageSwitcher />
            {isAuthenticated ? (
              <Link
                to="/dashboard"
                className="group flex items-center gap-1.5 rounded-lg bg-signal-500 px-4 py-2 text-[12px] font-semibold text-white transition-colors hover:bg-signal-400"
              >
                {t('landing.auth.dashboard')}
                <ArrowUpRight className="h-3.5 w-3.5 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
              </Link>
            ) : (
              <>
                <Link
                  to="/login"
                  className="rounded-lg px-3.5 py-2 text-[12px] font-medium text-slate-300 transition-colors hover:bg-white/[0.05] hover:text-white"
                >
                  {t('landing.auth.login')}
                </Link>
                <Link
                  to="/signup"
                  className="group flex items-center gap-1.5 rounded-lg bg-signal-500 px-4 py-2 text-[12px] font-semibold text-white transition-colors hover:bg-signal-400"
                >
                  {t('landing.auth.signup')}
                  <ArrowUpRight className="h-3.5 w-3.5 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
                </Link>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={t('landing.menu')}
            aria-expanded={menuOpen}
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 text-slate-300 transition-colors hover:border-white/20 hover:text-white lg:hidden"
          >
            {menuOpen ? <X className="h-4.5 w-4.5" /> : <Menu className="h-4.5 w-4.5" />}
          </button>
        </div>

        {menuOpen && (
          <div className="border-t border-white/[0.07] bg-ink-950/95 px-4 pb-6 pt-3 backdrop-blur-xl lg:hidden">
            <nav className="flex flex-col">
              {NAV_LINKS.map((l) => (
                <NavLink
                  key={l.key}
                  to={landingPath(lng, l.page)}
                  end
                  className={({ isActive }) =>
                    `flex items-center justify-between border-b border-white/[0.06] py-3.5 text-[15px] ${
                      isActive ? 'text-white' : 'text-slate-400'
                    }`
                  }
                >
                  {t(`landing.links.${l.key}`)}
                  <ArrowUpRight className="h-4 w-4 text-slate-600" />
                </NavLink>
              ))}
            </nav>
            <LanguageSwitcher className="mt-4 w-full" />
            <div className="mt-4 flex gap-2">
              {isAuthenticated ? (
                <Link
                  to="/dashboard"
                  className="flex-1 rounded-lg bg-signal-500 py-3 text-center text-[12px] font-semibold text-white"
                >
                  {t('landing.auth.dashboard')}
                </Link>
              ) : (
                <>
                  <Link
                    to="/login"
                    className="flex-1 rounded-lg border border-white/10 py-3 text-center text-[12px] font-medium text-slate-200"
                  >
                    {t('landing.auth.login')}
                  </Link>
                  <Link
                    to="/signup"
                    className="flex-1 rounded-lg bg-signal-500 py-3 text-center text-[12px] font-semibold text-white"
                  >
                    {t('landing.auth.signup')}
                  </Link>
                </>
              )}
            </div>
          </div>
        )}
      </header>

      <main className="relative z-10">{children}</main>

      {/* Footer */}
      <footer className="relative z-10 mt-12 border-t border-white/[0.07]">
        <div className="mx-auto max-w-7xl px-6 pb-8 pt-14">
          <div className="grid gap-10 pb-12 sm:grid-cols-2 lg:grid-cols-[1.6fr_1fr_1fr_1.2fr]">
            <div className="space-y-4">
              <Logo to={homePath} large />
              <p className="max-w-xs text-[12.5px] leading-relaxed text-slate-500">
                {t('landing.footer.tagline')}
              </p>
              <div className="inline-flex items-center gap-2 text-[10px] uppercase tracking-[0.14em] text-slate-500">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400/80" />
                All systems operational
              </div>
            </div>

            <div>
              <h3 className="mb-4 font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-slate-500">
                {t('landing.footer.pages')}
              </h3>
              <ul className="space-y-2.5 text-[12.5px] text-slate-400">
                {NAV_LINKS.map((l) => (
                  <li key={l.key}>
                    <Link
                      to={landingPath(lng, l.page)}
                      className="transition-colors hover:text-signal-300"
                    >
                      {t(`landing.links.${l.key}`)}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="mb-4 font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-slate-500">
                {t('landing.footer.legal')}
              </h3>
              <ul className="space-y-2.5 text-[12.5px] text-slate-400">
                {LEGAL_LINKS.map((tab) => (
                  <li key={tab}>
                    <Link
                      to={`${landingPath(lng, 'legal')}?tab=${tab}`}
                      className="transition-colors hover:text-signal-300"
                    >
                      {t(`landing.footer.legalLinks.${tab}`)}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="mb-4 font-mono text-[10px] font-medium uppercase tracking-[0.18em] text-slate-500">
                {t('landing.footer.contact')}
              </h3>
              <ul className="space-y-3 text-[12.5px] text-slate-400">
                <li className="flex items-center gap-3">
                  <Mail className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  <span dir="ltr">example@example.com</span>
                </li>
                <li className="flex items-center gap-3">
                  <Phone className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  <span dir="ltr">+20 000 000 0000</span>
                </li>
                <li className="flex items-center gap-3">
                  <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  <span>{t('landing.footer.address')}</span>
                </li>
              </ul>
            </div>
          </div>

          <div className="flex flex-col items-center justify-between gap-3 border-t border-white/[0.06] pt-6 sm:flex-row">
            <p className="text-[10.5px] tracking-[0.04em] text-slate-600">
              {t('landing.footer.rights', { year: new Date().getFullYear() })}
            </p>
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-slate-600">
              Built for the edge · <span className="text-signal-400">ZP/OS 2.6</span>
            </p>
          </div>
        </div>
      </footer>
    </div>
  )
}
