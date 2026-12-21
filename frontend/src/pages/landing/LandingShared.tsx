// frontend/src/pages/landing/LandingShared.tsx
// ==================================================================
// Zero Plus — landing primitives
// One motion language: a short blur-settle. No ripples, no floats.
// ==================================================================

import type { ReactNode } from "react";
import { useInView } from "../../hooks/useInView";

export const cardClass =
  "relative rounded-2xl border border-white/[0.07] bg-ink-850 transition-colors duration-300 hover:border-white/[0.13]";

export const plateClass =
  "relative overflow-hidden rounded-2xl border border-white/[0.07] bg-ink-900";

export function GradientText({ children }: { children: ReactNode }) {
  return (
    <span className="bg-gradient-to-r from-signal-200 via-signal-300 to-blue-400 bg-clip-text text-transparent">
      {children}
    </span>
  );
}

// ==================================================================
// Section heading — quiet label, one sentence, no ornament
// ==================================================================

interface SectionHeadingProps {
  title: ReactNode;
  description?: string;
  badge?: string;
  index?: string;
  align?: "start" | "center";
}

export function SectionHeading({
  title,
  description,
  badge,
  align = "start",
}: SectionHeadingProps) {
  const [ref, inView] = useInView<HTMLDivElement>();

  return (
    <div
      ref={ref}
      className={`transition-[opacity,transform,filter] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
        inView
          ? "translate-y-0 scale-100 opacity-100 blur-0"
          : "translate-y-2 scale-[0.99] opacity-0 blur-[4px]"
      } ${align === "center" ? "mx-auto max-w-2xl text-center" : "max-w-2xl"}`}
    >
      {badge && (
        <p className="mb-4 font-mono text-[10px] uppercase tracking-[0.18em] text-signal-300">
          {badge}
        </p>
      )}
      <h2 className="font-display text-[30px] font-normal leading-[1.12] tracking-[-0.03em] text-white sm:text-[40px]">
        {title}
      </h2>
      {description && (
        <p className="mt-4 text-[13.5px] leading-[1.8] text-slate-400">
          {description}
        </p>
      )}
    </div>
  );
}

// ==================================================================
// Page hero
// ==================================================================

interface PageHeroProps {
  title: ReactNode;
  description: string;
  eyebrow?: string;
}

export function PageHero({
  title,
  description,
  eyebrow = "Zero Plus",
}: PageHeroProps) {
  return (
    <section className="mx-auto max-w-5xl px-6 pb-10 pt-16 sm:pt-24">
      <p className="mb-6 font-mono text-[10px] uppercase tracking-[0.2em] text-signal-300">
        {eyebrow}
      </p>
      <h1 className="max-w-4xl font-display text-[36px] font-normal leading-[1.05] tracking-[-0.035em] text-white sm:text-[56px]">
        {title}
      </h1>
      <p className="mt-6 max-w-2xl text-[14.5px] leading-[1.8] text-slate-400">
        {description}
      </p>
    </section>
  );
}

// ==================================================================
// Reveal — blur-settle, the single animation used on the landing
// ==================================================================

interface RevealProps {
  children: ReactNode;
  delay?: number;
  className?: string;
}

export function Reveal({ children, delay = 0, className = "" }: RevealProps) {
  const [ref, inView] = useInView<HTMLDivElement>({
    threshold: 0.1,
    rootMargin: "0px 0px -60px 0px",
  });

  return (
    <div
      ref={ref}
      style={{ transitionDelay: `${delay}ms` }}
      className={`transition-[opacity,transform,filter] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        inView
          ? "translate-y-0 scale-100 opacity-100 blur-0"
          : "translate-y-2 scale-[0.99] opacity-0 blur-[4px]"
      } ${className}`}
    >
      {children}
    </div>
  );
}
