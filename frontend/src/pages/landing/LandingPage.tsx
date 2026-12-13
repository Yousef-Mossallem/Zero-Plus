// frontend/src/pages/landing/LandingPage.tsx
// ==================================================================
// الصفحة الرئيسية — نسخة "Atlas" المبسّطة
// مساحة أكبر، عناصر أقل، ونصوص في أماكن جديدة. لا رسوم زائدة.
// ==================================================================

import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight,
  ArrowUpRight,
  Activity,
  Ban,
  Brain,
  Bot,
  Check,
  Eye,
  Fingerprint,
  LockKeyhole,
  Route,
  Server,
  ShieldCheck,
  Users,
} from 'lucide-react'

import { toSupported } from '../../i18n/languages'
import { landingPath } from '../../router/paths'
import { useAuthStore, selectIsAuthenticated } from '../../store/authStore'
import LandingLayout from './LandingLayout'
import { GradientText, Reveal } from './LandingShared'
import { useInView } from '../../hooks/useInView'
import GeminiAura from './GeminiAura'
import Hero3DScene from './Hero3DScene'
import { DefenseLayers3D, DnsBridge3D, PipelineHelix3D, ShieldVault3D } from './Floating3DShapes'
import Tilt3DCard from '../../components/ui/Tilt3DCard'
import MagneticWrapper from '../../components/ui/MagneticButton'

// ============================================================
// Content keys — all customer-facing copy is localized.
// ============================================================
const VALUE_PROPS = [
  { key: 'layer7', icon: ShieldCheck },
  { key: 'adaptiveAI', icon: Brain },
  { key: 'behavior', icon: Activity },
  { key: 'origin', icon: Route },
  { key: 'visibility', icon: Eye },
  { key: 'access', icon: Users },
] as const

const PROBLEMS = [
  'applicationAttacks',
  'rigidRules',
  'blindDecisions',
  'ipLimitations',
  'exposedOrigin',
  'fragmentedTools',
] as const

const FEATURES = [
  { key: 'applicationSecurity', icon: ShieldCheck },
  { key: 'adaptiveAI', icon: Brain },
  { key: 'behavioralIntelligence', icon: Activity },
  { key: 'deviceReputation', icon: Fingerprint },
  { key: 'privateOrigin', icon: Route },
  { key: 'infrastructure', icon: Server },
  { key: 'teamAccess', icon: LockKeyhole },
  { key: 'assistant', icon: Bot },
] as const

const PIPELINE = [
  'visitorRequest',
  'networkEdge',
  'nginxFiltering',
  'fastChecks',
  'parallelDetection',
  'aiAnalysis',
  'behaviorAnalysis',
  'riskEvaluation',
  'policyEnforcement',
  'originForwarding',
  'auditVisibility',
] as const

const STEPS = ['create', 'addServer', 'dns', 'verify', 'live'] as const

const DEMO_ROWS = [
  { key: 'legitimate', action: 'allow' },
  { key: 'unusualRate', action: 'rateLimit' },
  { key: 'suspicious', action: 'block' },
] as const

// ============================================================
// Product frame — one calm screenshot, nothing floating
// ============================================================
function ProductFrame() {
  const { t } = useTranslation('landing')

  return (
    <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-ink-900 shadow-[0_60px_140px_-80px_rgba(0,0,0,1)]">
      <div className="flex h-11 items-center justify-between border-b border-white/[0.06] px-5">
        <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-slate-400">
          {t('home.preview.title')}
        </span>
        <span className="rounded-full border border-white/10 px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.12em] text-slate-400">
          {t('home.preview.label')}
        </span>
      </div>

      <div className="grid lg:grid-cols-[1.35fr_1fr]">
        {/* illustrative activity chart; no live metrics are implied */}
        <div className="p-6 sm:p-8">
          <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-slate-400">
            {t('home.preview.activity')}
          </p>
          <p className="mt-2 font-display text-[34px] font-normal leading-none tracking-[-0.03em] text-white sm:text-[42px]" dir="ltr">
            —
          </p>

          <svg viewBox="0 0 360 90" className="mt-8 h-24 w-full" preserveAspectRatio="none" aria-hidden="true">
            <defs>
              <linearGradient id="pf-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#0E7490" stopOpacity="0.26" />
                <stop offset="100%" stopColor="#0E7490" stopOpacity="0" />
              </linearGradient>
              <linearGradient id="pf-line" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#155E75" />
                <stop offset="55%" stopColor="#3FC1D1" />
                <stop offset="100%" stopColor="#4285F4" />
              </linearGradient>
            </defs>
            <path
              d="M0 66 L24 60 L48 63 L72 50 L96 55 L120 42 L144 48 L168 33 L192 40 L216 27 L240 34 L264 22 L288 30 L312 17 L336 24 L360 14 L360 90 L0 90 Z"
              fill="url(#pf-fill)"
            />
            <path
              d="M0 66 L24 60 L48 63 L72 50 L96 55 L120 42 L144 48 L168 33 L192 40 L216 27 L240 34 L264 22 L288 30 L312 17 L336 24 L360 14"
              fill="none"
              stroke="url(#pf-line)"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>

        {/* decisions */}
        <div className="border-t border-white/[0.06] p-6 sm:p-8 lg:border-s lg:border-t-0">
          <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-slate-400">
            {t('home.preview.decisions')}
          </p>
          <ul className="mt-4 space-y-3">
            {DEMO_ROWS.map((row) => (
              <li key={row.key} className="flex items-center justify-between gap-3">
                <span className="truncate text-[12px] text-slate-300">
                  {t(`home.demo.rows.${row.key}` as never)}
                </span>
                <span
                  className={`flex shrink-0 items-center gap-1 font-mono text-[9px] font-semibold uppercase ${
                    row.action === 'allow' ? 'text-emerald-400' : row.action === 'rateLimit' ? 'text-amber-300' : 'text-rose-400'
                  }`}
                >
                  {row.action === 'allow' ? <Check className="h-3 w-3" /> : row.action === 'rateLimit' ? <Activity className="h-3 w-3" /> : <Ban className="h-3 w-3" />}
                  {t(`home.demo.${row.action}` as never)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-6 text-[10px] leading-relaxed text-slate-400">
            {t('home.preview.disclaimer')}
          </p>
        </div>
      </div>
    </div>
  )
}

// ============================================================
// Main page
// ============================================================
export default function LandingPage() {
  const { t, i18n } = useTranslation('landing')
  const isAuthenticated = useAuthStore(selectIsAuthenticated)
  const [featureHeading, featureInView] = useInView<HTMLDivElement>({ threshold: 0.1 })

  const lng = toSupported(i18n.resolvedLanguage ?? i18n.language)
  const ctaTo = isAuthenticated ? '/dashboard' : '/signup'
  const ctaLabel = isAuthenticated ? t('home.hero.ctaDashboard') : t('home.hero.ctaStart')

  return (
    <LandingLayout>
      {/* ============ HERO — full-width 3D globe pinned at top ============ */}
      <section className="relative w-full overflow-x-clip pb-20 pt-20 sm:pt-28">
        <Hero3DScene />
        <GeminiAura />
        <div className="relative z-10 mx-auto max-w-6xl px-6">
          <div className="mx-auto max-w-3xl text-center">
          <p className="zp-hero-rise inline-flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-signal-300" />
            {t('home.hero.eyebrow')}
          </p>

          <h1 className="zp-hero-rise zp-stagger-1 mt-6 font-display text-[40px] font-normal leading-[1.06] tracking-[-0.04em] text-white sm:text-[56px] xl:text-[64px]">
            {t('home.hero.titleLine')}{' '}
            <GradientText>{t('home.hero.titleHighlight')}</GradientText>
          </h1>

          <p className="zp-hero-rise zp-stagger-2 mx-auto mt-6 max-w-xl text-[14px] leading-[1.8] text-slate-400">
            {t('home.hero.description')}
          </p>

          <div className="zp-hero-rise zp-stagger-3 mt-9 flex flex-wrap items-center justify-center gap-3">
            <MagneticWrapper>
              <Link
                to={ctaTo}
                className="group flex items-center gap-2 rounded-lg bg-signal-400 px-6 py-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-signal-500"
              >
                {ctaLabel}
                <ArrowRight className="h-4 w-4 transition-transform rtl:rotate-180 ltr:group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" />
              </Link>
            </MagneticWrapper>
            <Link
              to={`${landingPath(lng)}#platform`}
              className="group flex items-center gap-2 rounded-lg border border-white/[0.1] px-6 py-3.5 text-[12.5px] font-medium text-slate-200 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
            >
              {t('home.hero.learnMore')}
              <ArrowUpRight className="h-4 w-4 text-slate-500 transition-colors group-hover:text-signal-300" />
            </Link>
          </div>
        </div>

          <Reveal className="relative z-10 mx-auto mt-16 max-w-5xl">
            <Tilt3DCard maxTilt={5} className="rounded-2xl">
              <ProductFrame />
            </Tilt3DCard>
          </Reveal>
        </div>
      </section>

      {/* ============ VALUE PROPOSITIONS ============ */}
      <section className="border-y border-white/[0.06]">
        <div className="mx-auto max-w-6xl px-6 py-16">
          <Reveal>
            <div className="mb-8 max-w-2xl">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                {t('home.valueProps.eyebrow')}
              </p>
              <h2 className="mt-3 font-display text-[28px] font-normal leading-[1.12] text-white sm:text-[34px]">
                {t('home.valueProps.title')}
              </h2>
              <p className="mt-3 text-[13px] leading-[1.8] text-slate-400">
                {t('home.valueProps.description')}
              </p>
            </div>
          </Reveal>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {VALUE_PROPS.map(({ key, icon: Icon }, i) => (
              <Reveal key={key} delay={i * 45}>
                <div className="flex h-full items-start gap-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-4">
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-signal-300" />
                  <p className="text-[12.5px] leading-relaxed text-slate-300">
                    {t(`home.valueProps.items.${key}` as never)}
                  </p>
                </div>
              </Reveal>
            ))}
          </div>
        </div>
      </section>

      {/* ============ PLATFORM CAPABILITIES ============ */}
      <section id="platform" className="mx-auto max-w-6xl px-6 py-24">
        <div className="grid gap-14 lg:grid-cols-[0.82fr_1.18fr] lg:gap-20">
          <div
            ref={featureHeading}
            className={`self-start transition-[opacity,transform,filter] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] lg:sticky lg:top-28 ${
              featureInView ? 'translate-y-0 opacity-100 blur-0' : 'translate-y-2 opacity-0 blur-[4px]'
            }`}
          >
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
              {t('home.features.eyebrow')}
            </p>
            <h2 className="mt-4 font-display text-[32px] font-normal leading-[1.1] tracking-[-0.03em] text-white sm:text-[42px]">
              {t('home.features.title')}
            </h2>
            <p className="mt-4 max-w-sm text-[13px] leading-[1.8] text-slate-400">
              {t('home.features.description')}
            </p>
            <div className="mt-8 flex justify-center lg:justify-start">
              <DefenseLayers3D size={280} />
            </div>
          </div>

          <ul className="divide-y divide-white/[0.07] border-t border-white/[0.07]">
            {FEATURES.map(({ key, icon: Icon }, i) => (
              <li key={key} className="group">
                <Reveal delay={i * 50}>
                  <div className="grid grid-cols-[auto_1fr] gap-4 py-6 sm:gap-5">
                    <Icon className="mt-1 h-4 w-4 text-signal-300/80 transition-colors group-hover:text-signal-300" />
                    <div>
                      <h3 className="font-display text-[16px] font-normal text-white">
                        {t(`home.features.items.${key}.title` as never)}
                      </h3>
                      <p className="mt-1.5 max-w-xl text-[12.5px] leading-relaxed text-slate-400">
                        {t(`home.features.items.${key}.desc` as never)}
                      </p>
                    </div>
                  </div>
                </Reveal>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* ============ PROBLEMS WE SOLVE ============ */}
      <section className="border-y border-white/[0.06] bg-white/[0.01]">
        <div className="mx-auto max-w-6xl px-6 py-20">
          <Reveal>
            <div className="max-w-2xl">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                {t('home.problem.eyebrow')}
              </p>
              <h2 className="mt-3 font-display text-[28px] font-normal leading-[1.12] text-white sm:text-[36px]">
                {t('home.problem.title')}
              </h2>
              <p className="mt-4 text-[13px] leading-[1.8] text-slate-400">
                {t('home.problem.description')}
              </p>
            </div>
          </Reveal>
          <ul className="mt-10 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {PROBLEMS.map((key, i) => (
              <Reveal key={key} delay={(i % 3) * 55}>
                <li className="h-full rounded-xl border border-white/[0.07] bg-ink-900/80 p-5">
                  <h3 className="text-[14px] font-semibold text-white">
                    {t(`home.problem.items.${key}.title` as never)}
                  </h3>
                  <p className="mt-2 text-[12px] leading-relaxed text-slate-400">
                    {t(`home.problem.items.${key}.description` as never)}
                  </p>
                </li>
              </Reveal>
            ))}
          </ul>
        </div>
      </section>

      {/* ============ DECISIONS — one wide panel ============ */}
      <section className="mx-auto max-w-6xl px-6 py-24">
        <Reveal>
          <div className="overflow-hidden rounded-2xl border border-white/[0.07] bg-ink-850">
            <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/[0.06] px-6 py-6 sm:px-8">
              <div>
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                  {t('home.demo.eyebrow')}
                </p>
                <h2 className="mt-3 font-display text-[26px] font-normal leading-tight text-white sm:text-[32px]">
                  {t('home.demo.title')}
                </h2>
              </div>
              <span className="rounded-full border border-white/10 px-2.5 py-1 font-mono text-[9px] uppercase tracking-[0.14em] text-slate-400">
                {t('home.demo.exampleOnly')}
              </span>
            </div>

            <ul className="divide-y divide-white/[0.06]">
              {DEMO_ROWS.map((row) => (
                <li
                  key={row.key}
                  className="flex items-center justify-between gap-4 px-6 py-4 sm:px-8"
                >
                  <span className="truncate text-[13px] text-slate-300">
                    {t(`home.demo.rows.${row.key}` as never)}
                  </span>
                  <span
                    className={`flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-semibold uppercase ${
                      row.action === 'allow' ? 'text-emerald-400' : row.action === 'rateLimit' ? 'text-amber-300' : 'text-rose-400'
                    }`}
                  >
                    {row.action === 'allow' ? <Check className="h-3.5 w-3.5" /> : row.action === 'rateLimit' ? <Activity className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
                    {t(`home.demo.${row.action}` as never)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </Reveal>
      </section>

      {/* ============ PIPELINE — text + 9-stage 3D helix ============ */}
      <section className="mx-auto max-w-6xl px-6 pb-24">
        <Reveal>
          <div className="flex flex-wrap items-center justify-between gap-6">
            <div className="max-w-2xl">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                {t('home.pipeline.eyebrow')}
              </p>
              <h2 className="mt-3 font-display text-[30px] font-normal leading-[1.1] tracking-[-0.03em] text-white sm:text-[38px]">
                {t('home.pipeline.title')}
              </h2>
              <p className="mt-4 text-[13px] leading-[1.8] text-slate-400">
                {t('home.pipeline.description')}
              </p>
            </div>
            <PipelineHelix3D size={136} className="hidden sm:flex" />
          </div>
        </Reveal>

        <ol className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
          {PIPELINE.map((key, i) => (
            <Reveal key={key} delay={(i % 3) * 60}>
              <li className="list-none">
                <Tilt3DCard maxTilt={4} className="h-full rounded-xl">
                  <div className="zp-card-interactive group h-full rounded-xl border border-white/[0.07] bg-white/[0.015] p-5 hover:bg-white/[0.035]">
                    <span className="font-mono text-[10px] tabular-nums text-signal-300/75">
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <h3 className="mt-2 font-display text-[14px] font-normal text-white">
                      {t(`home.pipeline.stages.${key}.title` as never)}
                    </h3>
                    <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-400">
                      {t(`home.pipeline.stages.${key}.description` as never)}
                    </p>
                  </div>
                </Tilt3DCard>
              </li>
            </Reveal>
          ))}
        </ol>
      </section>

      {/* ============ SETUP — plain five steps ============ */}
      <section className="border-y border-white/[0.06]">
        <div className="mx-auto max-w-6xl px-6 py-20">
          <Reveal>
            <div className="flex flex-wrap items-center justify-between gap-6">
              <div className="max-w-xl">
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                  {t('home.steps.eyebrow')}
                </p>
                <h2 className="mt-3 font-display text-[28px] font-normal leading-[1.12] tracking-[-0.03em] text-white sm:text-[34px]">
                  {t('home.steps.title')}
                </h2>
              </div>
              <DnsBridge3D size={126} className="hidden sm:flex" />
            </div>
          </Reveal>

          <ol className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-5">
            {STEPS.map((key, i) => (
              <Reveal key={key} delay={i * 55}>
                <li className="list-none">
                  <Tilt3DCard maxTilt={5} className="h-full rounded-xl">
                    <div className="zp-card-interactive h-full rounded-xl border border-white/[0.07] bg-white/[0.015] p-4">
                      <span className="font-mono text-[10px] tabular-nums text-signal-300/75">
                        {String(i + 1).padStart(2, '0')}
                      </span>
                      <h3 className="mt-2 font-display text-[14px] font-normal text-white">
                        {t(`home.steps.items.${key}.title` as never)}
                      </h3>
                      <p className="mt-1.5 text-[11.5px] leading-relaxed text-slate-400">
                        {t(`home.steps.items.${key}.desc` as never)}
                      </p>
                    </div>
                  </Tilt3DCard>
                </li>
              </Reveal>
            ))}
          </ol>
        </div>
      </section>

      {/* ============ CTA ============ */}
      <section className="mx-auto max-w-4xl px-6 py-24 text-center">
        <Reveal>
          <div className="mx-auto mb-6 flex justify-center">
            <ShieldVault3D size={114} />
          </div>
          <h2 className="font-display text-[32px] font-normal leading-[1.1] tracking-[-0.03em] text-white sm:text-[44px]">
            {t('home.cta.title')}
          </h2>
          <p className="mx-auto mt-4 max-w-lg text-[13px] leading-[1.8] text-slate-400">
            {t('home.cta.description')}
          </p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <MagneticWrapper>
              <Link
                to={ctaTo}
                className="group flex items-center gap-2 rounded-lg bg-signal-400 px-6 py-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-signal-500"
              >
                {ctaLabel}
                <ArrowRight className="h-4 w-4 transition-transform rtl:rotate-180 ltr:group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" />
              </Link>
            </MagneticWrapper>
            <Link
              to={landingPath(lng, 'contact')}
              className="rounded-lg border border-white/[0.12] px-6 py-3.5 text-[12.5px] font-medium text-slate-200 transition-colors hover:border-white/20 hover:bg-white/[0.04]"
            >
              {t('home.cta.contact')}
            </Link>
          </div>
        </Reveal>
      </section>
    </LandingLayout>
  )
}
