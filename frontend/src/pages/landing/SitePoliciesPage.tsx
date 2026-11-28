// frontend/src/pages/landing/SitePoliciesPage.tsx
// ==================================================================
// صفحة السياسات (خصوصية / شروط خدمة / سياسة استرجاع) بتبويبات (?tab=...).
// المحتوى كله في legal.json كمصفوفات (sections → heading + body/points)،
// مع جدول محتويات تفاعلي (TOC) وبطاقة تواصل قانوني وشارة Paddle MoR.
// ==================================================================

import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  ShieldCheck,
  FileText,
  RotateCcw,
  CreditCard,
  Mail,
  ExternalLink,
  CheckCircle2,
  Clock,
  BookOpen,
} from 'lucide-react'

import LandingLayout from './LandingLayout'
import { GradientText, PageHero, cardClass } from './LandingShared'

interface PolicySection {
  heading: string
  body?: string
  points?: string[]
}

const POLICIES = [
  { id: 'privacy', icon: ShieldCheck },
  { id: 'terms', icon: FileText },
  { id: 'refund', icon: RotateCcw },
] as const

export default function SitePoliciesPage() {
  const { t } = useTranslation('legal')

  // مفاتيح ديناميكية + returnObjects: بنستخدم نسخة غير مقيّدة بالأنواع هنا فقط
  const tr = t as unknown as (key: string, opts?: object) => unknown

  const [params, setParams] = useSearchParams()
  const tabParam = params.get('tab')
  const active = POLICIES.find((p) => p.id === tabParam) ?? POLICIES[0]
  const ActiveIcon = active.icon

  const intro = tr(`${active.id}.intro`) as string
  const sections = (tr(`${active.id}.sections`, { returnObjects: true }) ?? []) as PolicySection[]

  const scrollToSection = (idx: number) => {
    const el = document.getElementById(`policy-section-${idx}`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  return (
    <LandingLayout>
      <PageHero
        title={
          <>
            {t('hero.titleLine')} <GradientText>{t('hero.titleHighlight')}</GradientText>
          </>
        }
        description={t('hero.description')}
      />

      <section className="mx-auto max-w-6xl px-6 pb-20 pt-2">
        {/* Paddle Merchant of Record Trust Strip */}
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-cyan-500/20 bg-linear-to-r from-cyan-500/8 via-blue-500/6 to-indigo-500/8 px-5 py-3.5 backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 text-cyan-300 ring-1 ring-cyan-400/25">
              <CreditCard className="h-4 w-4" />
            </div>
            <span className="text-sm font-medium text-slate-200">
              {t('paddleBadge')}
            </span>
          </div>
          <a
            href="https://paddle.net"
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3.5 py-1.5 text-xs font-medium text-cyan-300 transition hover:border-cyan-400/35 hover:bg-cyan-500/10"
          >
            <span>paddle.net</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>

        {/* Policy Tabs */}
        <div
          role="tablist"
          className="mb-8 grid grid-cols-1 gap-2 rounded-2xl border border-white/8 bg-white/3 p-2 backdrop-blur-xl sm:grid-cols-3"
        >
          {POLICIES.map(({ id, icon: Icon }) => {
            const isActive = id === active.id
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setParams({ tab: id }, { replace: true })}
                className={`flex items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-semibold transition-all duration-200 ${
                  isActive
                    ? 'bg-linear-to-r from-cyan-500/15 to-blue-500/15 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.3)]'
                    : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                }`}
              >
                <Icon className={`h-4 w-4 ${isActive ? 'text-cyan-300' : 'text-slate-500'}`} />
                <span>{tr(`${id}.label`) as string}</span>
              </button>
            )
          })}
        </div>

        {/* 2-Column Layout: Sticky TOC + Document */}
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[270px_1fr]">
          {/* Sidebar: TOC & Contact */}
          <aside className="space-y-5 lg:sticky lg:top-24">
            <div className={`${cardClass} p-5`}>
              <div className="mb-3.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                <BookOpen className="h-3.5 w-3.5 text-cyan-400" />
                <span>{t('ui.tocTitle')}</span>
              </div>
              <nav className="space-y-1">
                {sections.map((section, idx) => (
                  <button
                    key={section.heading}
                    type="button"
                    onClick={() => scrollToSection(idx)}
                    className="block w-full rounded-lg px-3 py-2 text-start text-xs font-medium text-slate-400 transition hover:bg-white/5 hover:text-cyan-300"
                  >
                    <span className="line-clamp-1">{section.heading}</span>
                  </button>
                ))}
              </nav>
            </div>

            {/* Legal & Billing Contact Card */}
            <div className={`${cardClass} p-5`}>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
                <Mail className="h-4 w-4 text-cyan-400" />
                <span>{t('ui.contactTitle')}</span>
              </div>
              <p className="mb-4 text-xs leading-relaxed text-slate-400">
                {t('ui.contactDesc')}
              </p>
              <div className="space-y-2.5 text-xs">
                <div className="rounded-xl border border-white/6 bg-white/2 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t('ui.privacyLabel')}</div>
                  <a
                    href="mailto:privacy@zeroplus.io"
                    dir="ltr"
                    className="mt-0.5 inline-block font-mono text-cyan-300 hover:underline"
                  >
                    privacy@zeroplus.io
                  </a>
                </div>
                <div className="rounded-xl border border-white/6 bg-white/2 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t('ui.supportLabel')}</div>
                  <a
                    href="mailto:support@zeroplus.io"
                    dir="ltr"
                    className="mt-0.5 inline-block font-mono text-cyan-300 hover:underline"
                  >
                    support@zeroplus.io
                  </a>
                </div>
                <div className="rounded-xl border border-white/6 bg-white/2 px-3 py-2">
                  <div className="text-[11px] text-slate-500">{t('ui.billingLabel')}</div>
                  <a
                    href="https://paddle.net"
                    target="_blank"
                    rel="noopener noreferrer"
                    dir="ltr"
                    className="mt-0.5 inline-flex items-center gap-1 font-mono text-cyan-300 hover:underline"
                  >
                    <span>paddle.net</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </div>
          </aside>

          {/* Main Policy Document */}
          <article className={`${cardClass} relative overflow-hidden p-6 sm:p-10`} role="tabpanel">
            {/* Top Gradient Accent */}
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-cyan-400/60 to-transparent" />

            {/* Document Header */}
            <div className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-white/8 pb-6">
              <div className="flex items-center gap-3.5">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-linear-to-br from-cyan-400/20 to-blue-600/20 text-cyan-300 ring-1 ring-cyan-400/25">
                  <ActiveIcon className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-white sm:text-2xl">
                    {tr(`${active.id}.label`) as string}
                  </h2>
                  <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
                    <Clock className="h-3.5 w-3.5" />
                    <span>{t('updated')}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Intro Callout */}
            <div className="mb-10 rounded-2xl border border-white/8 bg-white/3 p-5 text-sm leading-relaxed text-slate-300 sm:text-base">
              {intro}
            </div>

            {/* Sections */}
            <div className="space-y-8">
              {sections.map((section, idx) => (
                <section
                  key={section.heading}
                  id={`policy-section-${idx}`}
                  className="scroll-mt-28 rounded-2xl border border-white/6 bg-white/1.5 p-5 transition hover:border-white/12 sm:p-6"
                >
                  <h3 className="mb-3 text-base font-semibold text-white sm:text-lg">
                    {section.heading}
                  </h3>

                  {section.body && (
                    <p className="text-sm leading-loose text-slate-300 sm:text-[15px]">
                      {section.body}
                    </p>
                  )}

                  {section.points && (
                    <ul className={`space-y-2.5 ${section.body ? 'mt-4' : ''}`}>
                      {section.points.map((point) => (
                        <li
                          key={point}
                          className="flex items-start gap-3 text-sm leading-relaxed text-slate-300 sm:text-[15px]"
                        >
                          <CheckCircle2 className="mt-1 h-4 w-4 shrink-0 text-cyan-400/80" />
                          <span>{point}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </div>
          </article>
        </div>
      </section>
    </LandingLayout>
  )
}
