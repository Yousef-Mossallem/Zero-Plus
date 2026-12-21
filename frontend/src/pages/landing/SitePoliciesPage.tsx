// frontend/src/pages/landing/SitePoliciesPage.tsx
// ==================================================================
// صفحة السياسات (خصوصية / شروط خدمة / سياسة استرجاع) بتبويبات (?tab=...).
// المحتوى كله في legal.json كمصفوفات (sections → heading + body/points)،
// مع جدول محتويات تفاعلي (TOC) وبطاقة تواصل قانوني وشارة Paddle MoR.
// ==================================================================

import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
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
  ArrowUp,
} from "lucide-react";

import LandingLayout from "./LandingLayout";
import { GradientText, PageHero, cardClass } from "./LandingShared";
import { ComplianceSeal3D } from "./Floating3DShapes";

interface PolicySection {
  heading: string;
  body?: string;
  points?: string[];
}

const POLICIES = [
  { id: "privacy", icon: ShieldCheck },
  { id: "terms", icon: FileText },
  { id: "refund", icon: RotateCcw },
] as const;

export default function SitePoliciesPage() {
  const { t } = useTranslation("legal");

  // مفاتيح ديناميكية + returnObjects: بنستخدم نسخة غير مقيّدة بالأنواع هنا فقط
  const tr = t as unknown as (key: string, opts?: object) => unknown;

  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab");
  const active = POLICIES.find((p) => p.id === tabParam) ?? POLICIES[0];
  const ActiveIcon = active.icon;

  const intro = tr(`${active.id}.intro`) as string;
  const sections = (tr(`${active.id}.sections`, { returnObjects: true }) ??
    []) as PolicySection[];

  const scrollToSection = (idx: number) => {
    const el = document.getElementById(`policy-section-${idx}`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  return (
    <LandingLayout>
      <PageHero
        title={
          <>
            {t("hero.titleLine")}{" "}
            <GradientText>{t("hero.titleHighlight")}</GradientText>
          </>
        }
        description={t("hero.description")}
      />

      <div className="mx-auto -mt-4 mb-4 flex justify-center">
        <ComplianceSeal3D size={108} />
      </div>

      <section className="mx-auto max-w-6xl px-6 pb-20 pt-2">
        {/* Paddle Merchant of Record Trust Strip */}
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.025] px-5 py-3.5 backdrop-blur-xl">
          <div className="flex items-center gap-3">
            <CreditCard className="h-4 w-4 shrink-0 text-signal-300" />
            <span className="text-sm font-medium text-white">
              {t("paddleBadge")}
            </span>
          </div>
          <a
            href="https://paddle.net"
            target="_blank"
            rel="noopener noreferrer"
            dir="ltr"
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/12 bg-white/[0.04] px-3.5 py-1.5 text-xs font-medium text-signal-300 transition hover:border-white/25 hover:bg-signal-400/10"
          >
            <span>paddle.net</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>

        {/* Policy Tabs */}
        <div
          role="tablist"
          className="mb-8 grid grid-cols-1 gap-2 rounded-2xl border border-white/10 bg-white/[0.03] p-2 backdrop-blur-xl sm:grid-cols-3"
        >
          {POLICIES.map(({ id, icon: Icon }) => {
            const isActive = id === active.id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => setParams({ tab: id }, { replace: true })}
                className={`flex items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-semibold transition-all duration-200 ${
                  isActive
                    ? "bg-linear-to-r from-signal-500/[0.1] to-transparent text-signal-300 shadow-[inset_0_0_0_1px_rgba(14,116,144,0.35)]"
                    : "text-slate-400 hover:bg-white/[0.04] hover:text-white"
                }`}
              >
                <Icon
                  className={`h-4 w-4 ${isActive ? "text-signal-300" : "text-slate-500"}`}
                />
                <span>{tr(`${id}.label`) as string}</span>
              </button>
            );
          })}
        </div>

        {/* 2-Column Layout: Sticky TOC + Document */}
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[270px_1fr]">
          {/* Sidebar: TOC & Contact */}
          <aside className="space-y-5 lg:sticky lg:top-24">
            <div className={`${cardClass} p-5`}>
              <div className="mb-3.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
                <BookOpen className="h-3.5 w-3.5 text-signal-600" />
                <span>{t("ui.tocTitle")}</span>
              </div>
              <nav className="space-y-1">
                {sections.map((section, idx) => (
                  <button
                    key={section.heading}
                    type="button"
                    onClick={() => scrollToSection(idx)}
                    className="block w-full rounded-lg px-3 py-2 text-start text-xs font-medium text-slate-400 transition hover:bg-white/[0.04] hover:text-signal-300"
                  >
                    <span className="line-clamp-1">{section.heading}</span>
                  </button>
                ))}
              </nav>
            </div>

            {/* Legal & Billing Contact Card */}
            <div className={`${cardClass} p-5`}>
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-white">
                <Mail className="h-4 w-4 text-signal-600" />
                <span>{t("ui.contactTitle")}</span>
              </div>
              <p className="mb-4 text-xs leading-relaxed text-slate-400">
                {t("ui.contactDesc")}
              </p>
              <div className="space-y-2.5 text-xs">
                <div className="rounded-xl border border-white/8 bg-white/[0.02] px-3 py-2">
                  <div className="text-[11px] text-slate-500">
                    {t("ui.privacyLabel")}
                  </div>
                  <a
                    href="mailto:privacy@zeroplus.io"
                    dir="ltr"
                    className="mt-0.5 inline-block font-mono text-signal-300 hover:underline"
                  >
                    privacy@zeroplus.io
                  </a>
                </div>
                <div className="rounded-xl border border-white/8 bg-white/[0.02] px-3 py-2">
                  <div className="text-[11px] text-slate-500">
                    {t("ui.supportLabel")}
                  </div>
                  <a
                    href="mailto:support@zeroplus.io"
                    dir="ltr"
                    className="mt-0.5 inline-block font-mono text-signal-300 hover:underline"
                  >
                    support@zeroplus.io
                  </a>
                </div>
                <div className="rounded-xl border border-white/8 bg-white/[0.02] px-3 py-2">
                  <div className="text-[11px] text-slate-500">
                    {t("ui.billingLabel")}
                  </div>
                  <a
                    href="https://paddle.net"
                    target="_blank"
                    rel="noopener noreferrer"
                    dir="ltr"
                    className="mt-0.5 inline-flex items-center gap-1 font-mono text-signal-300 hover:underline"
                  >
                    <span>paddle.net</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            </div>
          </aside>

          {/* Main Policy Document */}
          <article
            className={`${cardClass} relative overflow-hidden p-6 sm:p-10`}
            role="tabpanel"
          >
            {/* Top Gradient Accent */}
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-signal-500" />

            {/* Document Header */}
            <div className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-6">
              <div className="flex items-center gap-3.5">
                <ActiveIcon className="h-5 w-5 shrink-0 text-signal-300" />
                <div>
                  <h2 className="text-xl font-bold text-white sm:text-2xl">
                    {tr(`${active.id}.label`) as string}
                  </h2>
                  <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-500">
                    <Clock className="h-3.5 w-3.5" />
                    <span>{t("updated")}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Intro Callout */}
            <div className="mb-10 rounded-2xl border border-white/10 bg-white/[0.03] p-5 text-sm leading-relaxed text-slate-300 sm:text-base">
              {intro}
            </div>

            {/* Sections */}
            <div className="divide-y divide-white/[0.06]">
              {sections.map((section, idx) => (
                <section
                  key={section.heading}
                  id={`policy-section-${idx}`}
                  className="scroll-mt-28 py-7 first:pt-0 last:pb-2"
                >
                  <div className="mb-3 flex items-baseline gap-3">
                    <span className="font-mono text-[11px] tabular-nums text-signal-300/75">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <h3 className="text-base font-semibold text-white sm:text-lg">
                      {section.heading}
                    </h3>
                  </div>

                  {section.body && (
                    <p className="text-sm leading-loose text-slate-300 sm:text-[15px]">
                      {section.body}
                    </p>
                  )}

                  {section.points && (
                    <ul className={`space-y-2.5 ${section.body ? "mt-4" : ""}`}>
                      {section.points.map((point) => (
                        <li
                          key={point}
                          className="flex items-start gap-3 text-sm leading-relaxed text-slate-300 sm:text-[15px]"
                        >
                          <CheckCircle2 className="mt-1 h-4 w-4 shrink-0 text-signal-400/80" />
                          <span>{point}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </div>

            {/* Clean Document Footer */}
            <div className="mt-8 flex flex-wrap items-center justify-between gap-4 border-t border-white/[0.08] pt-6 text-xs text-slate-500">
              <div className="flex items-center gap-2">
                <Clock className="h-3.5 w-3.5 text-slate-500" />
                <span>{t("updated")}</span>
              </div>
              <div className="flex items-center gap-4">
                <a
                  href="mailto:privacy@zeroplus.io"
                  dir="ltr"
                  className="font-mono text-signal-300 transition hover:text-signal-200 hover:underline"
                >
                  privacy@zeroplus.io
                </a>
                <button
                  type="button"
                  onClick={() =>
                    window.scrollTo({ top: 0, behavior: "smooth" })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-white/25 hover:text-white"
                >
                  <ArrowUp className="h-3 w-3" />
                  <span>Top</span>
                </button>
              </div>
            </div>
          </article>
        </div>
      </section>
    </LandingLayout>
  );
}
