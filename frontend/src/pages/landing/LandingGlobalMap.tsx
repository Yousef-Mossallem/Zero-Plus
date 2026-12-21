// frontend/src/pages/landing/LandingGlobalMap.tsx
// ==================================================================
// لوحة الرصد العالمي — مبسّطة
// ست مناطق، حمل حي، رابط للخريطة العامة. بلا مؤشرات إضافية.
// ==================================================================

import { ExternalLink, Globe2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Reveal } from "./LandingShared";
import { AnycastBeacon3D } from "./Floating3DShapes";

const HORIZON_MAP_URL =
  "https://horizon.netscout.com/?mapPosition=22.08~50.36~1.00";

export default function LandingGlobalMap() {
  const { t } = useTranslation("landing");

  return (
    <section className="border-y border-white/[0.06]">
      <div className="mx-auto max-w-6xl px-6 py-20">
        <Reveal>
          <div className="flex flex-wrap items-end justify-between gap-5">
            <div className="max-w-xl">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
                {t("home.globalMap.badge")}
              </p>
              <h2 className="mt-3 font-display text-[28px] font-normal leading-[1.12] tracking-[-0.03em] text-white sm:text-[36px]">
                {t("home.globalMap.title")}
              </h2>
              <p className="mt-3 text-[13px] leading-[1.8] text-slate-400">
                {t("home.globalMap.description")}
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
                {t("home.globalMap.openExternal")}
              </a>
            </div>
          </div>
        </Reveal>

        <Reveal delay={80}>
          <div className="mt-10 overflow-hidden rounded-2xl border border-white/[0.07] bg-ink-850">
            <div className="flex items-center justify-between border-b border-white/[0.06] px-6 py-4">
              <div className="flex items-center gap-2.5">
                <Globe2 className="h-4 w-4 text-slate-500" />
                <span className="text-[12.5px] text-slate-300">
                  {t("home.globalMap.cardTitle")}
                </span>
              </div>
              <span className="flex items-center gap-1.5 font-mono text-[9px] uppercase tracking-[0.14em] text-emerald-400">
                <span className="h-1 w-1 rounded-full bg-emerald-400" />
                {t("home.globalMap.liveBadge")}
              </span>
            </div>

            <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
              <Globe2 className="h-8 w-8 text-signal-300" />
              <p className="max-w-xl text-sm leading-relaxed text-slate-300">
                {t("home.globalMap.description")}
              </p>
              <a
                href={HORIZON_MAP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs font-medium text-signal-300 hover:text-signal-200"
              >
                {t("home.globalMap.fallbackHint")}
              </a>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-6 py-3 text-[10px] text-slate-600">
              <span>{t("home.globalMap.sourceNote")}</span>
              <a
                href={HORIZON_MAP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-signal-300/80 transition-colors hover:text-signal-200"
              >
                {t("home.globalMap.fallbackHint")}
              </a>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
