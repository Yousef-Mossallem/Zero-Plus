// frontend/src/pages/landing/AboutPage.tsx
// ==================================================================
// صفحة "من نحن". النصوص من قسم landing.about، والرابط بياخد اللغة.
// ==================================================================

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Eye,
  Target,
  Scale,
  Scan,
  Users,
  EyeOff,
  Cpu,
  MessageSquareText,
} from "lucide-react";

import { toSupported } from "../../i18n/languages";
import { landingPath } from "../../router/paths";
import LandingLayout from "./LandingLayout";
import {
  GradientText,
  PageHero,
  Reveal,
  SectionHeading,
  cardClass,
} from "./LandingShared";
import Floating3DCube from "./Floating3DCube";
import { Gyro3DRings, Prism3DDiamond } from "./Floating3DShapes";
import Tilt3DCard from "../../components/ui/Tilt3DCard";
import MagneticWrapper from "../../components/ui/MagneticButton";

const PRINCIPLES = [
  { key: "clear", icon: EyeOff },
  { key: "fair", icon: Scale },
  { key: "heavy", icon: Scan },
  { key: "privacy", icon: Users },
] as const;

// أسماء التقنيات بتفضل بالإنجليزي (LTR). وصف الـ IoT بس هو اللي بيتترجم.
const STACK = [
  {
    layer: "Frontend",
    items: "React, TypeScript, Vite, Tailwind CSS, Zustand, Recharts",
  },
  { layer: "Backend", items: "Node.js, Express, TypeScript, Socket.io, Zod" },
  { layer: "Infrastructure", items: "Docker, Nginx, PostgreSQL, Redis" },
  { layer: "IoT Simulation", items: null },
] as const;

export default function AboutPage() {
  const { t, i18n } = useTranslation("landing");
  const lng = toSupported(i18n.resolvedLanguage ?? i18n.language);

  return (
    <LandingLayout>
      <PageHero
        title={
          <>
            {t("about.hero.titleLine")}{" "}
            <GradientText>{t("about.hero.titleHighlight")}</GradientText>
          </>
        }
        description={t("about.hero.description")}
      />

      <div className="falvex-float-gentle mx-auto -mt-4 mb-2 flex justify-center">
        <Floating3DCube size={84} />
      </div>

      <section className="mx-auto grid max-w-5xl gap-5 px-6 py-8 md:grid-cols-2">
        <Reveal>
          <Tilt3DCard maxTilt={5} className="h-full rounded-2xl">
            <div
              className={`${cardClass} relative h-full overflow-hidden p-7 transition-all duration-300 hover:border-cyan-400/30`}
            >
              <Eye className="mb-3 h-5 w-5 text-signal-300" />
              <h2 className="mb-3 text-xl font-bold text-white">
                {t("about.vision.title")}
              </h2>
              <p className="leading-relaxed text-slate-400">
                {t("about.vision.text")}
              </p>
            </div>
          </Tilt3DCard>
        </Reveal>

        <Reveal delay={100}>
          <Tilt3DCard maxTilt={5} className="h-full rounded-2xl">
            <div
              className={`${cardClass} relative h-full overflow-hidden p-7 transition-all duration-300 hover:border-cyan-400/30`}
            >
              <Target className="mb-3 h-5 w-5 text-signal-300" />
              <h2 className="mb-3 text-xl font-bold text-white">
                {t("about.mission.title")}
              </h2>
              <p className="leading-relaxed text-slate-400">
                {t("about.mission.text")}
              </p>
            </div>
          </Tilt3DCard>
        </Reveal>
      </section>

      <section className="mx-auto max-w-4xl px-6 py-16">
        <SectionHeading title={t("about.why.title")} />

        <Reveal>
          <div
            className={`${cardClass} relative space-y-5 overflow-hidden p-8 leading-loose text-slate-300`}
          >
            <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-signal-500" />
            <p>{t("about.why.p1")}</p>
            <p>{t("about.why.p2")}</p>
            <p>{t("about.why.p3")}</p>
          </div>
        </Reveal>
      </section>

      <section className="mx-auto max-w-6xl px-6 py-16">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <SectionHeading title={t("about.principles.title")} />
          <Gyro3DRings size={110} className="hidden sm:flex" />
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          {PRINCIPLES.map(({ icon: Icon, key }, idx) => (
            <Reveal key={key} delay={idx * 70}>
              <Tilt3DCard maxTilt={5} className="h-full rounded-2xl">
                <div
                  className={`${cardClass} falvex-card-interactive flex h-full items-start gap-4 p-6`}
                >
                  <Icon className="mt-1 h-5 w-5 shrink-0 text-signal-300" />
                  <div>
                    <h3 className="mb-1.5 font-semibold text-white">
                      {t(`about.principles.items.${key}.title`)}
                    </h3>
                    <p className="text-sm leading-relaxed text-slate-400">
                      {t(`about.principles.items.${key}.desc`)}
                    </p>
                  </div>
                </div>
              </Tilt3DCard>
            </Reveal>
          ))}
        </div>
      </section>

      <section className="mx-auto max-w-5xl px-6 py-16">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <SectionHeading
            title={t("about.deciders.title")}
            description={t("about.deciders.description")}
          />
          <Prism3DDiamond size={84} className="hidden sm:flex" />
        </div>
        <div className="grid gap-5 md:grid-cols-2">
          <Reveal>
            <Tilt3DCard maxTilt={5} className="h-full rounded-2xl">
              <div
                className={`${cardClass} relative h-full overflow-hidden border-white/15 p-7 transition-all duration-300 hover:border-cyan-400/30`}
              >
                <div className="mb-4 flex items-center gap-3">
                  <Cpu className="h-5 w-5 text-signal-300" />
                  <h3 className="font-semibold text-white">
                    {t("about.deciders.engine.title")}
                  </h3>
                </div>
                <p className="text-sm leading-relaxed text-slate-400">
                  {t("about.deciders.engine.desc")}
                </p>
              </div>
            </Tilt3DCard>
          </Reveal>

          <Reveal delay={100}>
            <Tilt3DCard maxTilt={5} className="h-full rounded-2xl">
              <div
                className={`${cardClass} relative h-full overflow-hidden p-7 transition-all duration-300 hover:border-cyan-400/30`}
              >
                <div className="mb-4 flex items-center gap-3">
                  <MessageSquareText className="h-5 w-5 text-slate-300" />
                  <h3 className="font-semibold text-white">
                    {t("about.deciders.gemini.title")}
                  </h3>
                </div>
                <p className="text-sm leading-relaxed text-slate-400">
                  {t("about.deciders.gemini.desc")}
                </p>
              </div>
            </Tilt3DCard>
          </Reveal>
        </div>
      </section>

      <section className="mx-auto max-w-4xl px-6 py-16">
        <SectionHeading title={t("about.stack.title")} />
        <Reveal>
          <div
            className={`${cardClass} divide-y divide-white/8 overflow-hidden`}
          >
            {STACK.map((s) => (
              <div
                key={s.layer}
                className="flex flex-col gap-1 px-6 py-4 transition-colors hover:bg-white/[0.035] sm:flex-row sm:items-center sm:gap-6"
              >
                <span
                  className="w-40 shrink-0 font-semibold text-signal-300"
                  dir="ltr"
                >
                  {s.layer}
                </span>
                {/* التقنيات LTR، ووصف الـ IoT مترجم (dir=auto) */}
                <span dir="auto" className="text-sm text-slate-400">
                  {s.items ?? t("about.stack.iot")}
                </span>
              </div>
            ))}
          </div>
        </Reveal>
      </section>

      <section className="mx-auto max-w-3xl px-6 pt-8 text-center">
        <p className="text-slate-400">{t("about.cta.question")}</p>
        <div className="mt-5">
          <MagneticWrapper>
            <Link
              to={landingPath(lng, "contact")}
              className="inline-block rounded-full bg-signal-400 px-7 py-3.5 text-[13px] font-semibold text-white shadow-[0_16px_40px_-16px_rgba(14,116,144,0.8)] transition hover:bg-signal-500"
            >
              {t("about.cta.contact")}
            </Link>
          </MagneticWrapper>
        </div>
      </section>
    </LandingLayout>
  );
}
