// frontend/src/components/ui/RollingNumber.tsx
// ==================================================================
// Transitions.dev-inspired smooth rolling numeric counter
// يحافظ على تنسيق الأرقام (prefix / suffix / decimals) ويدعم InView
// ==================================================================

import { useEffect, useState } from "react";
import { useInView } from "../../hooks/useInView";

export default function RollingNumber({
  value,
  decimals = 0,
  prefix = "",
  suffix = "",
  durationMs = 950,
  className,
}: {
  value: number;
  decimals?: number;
  prefix?: string;
  suffix?: string;
  durationMs?: number;
  className?: string;
}) {
  const [ref, inView] = useInView<HTMLSpanElement>();
  const [display, setDisplay] = useState(0);

  useEffect(() => {
    if (!inView) return;
    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduced) {
      setDisplay(value);
      return;
    }

    let raf = 0;
    const start = performance.now();
    const from = 0;

    const step = (now: number) => {
      const p = Math.min(1, (now - start) / durationMs);
      // easeOutCubic
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(from + (value - from) * eased);
      if (p < 1) raf = requestAnimationFrame(step);
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [inView, value, durationMs]);

  const formatted =
    decimals > 0
      ? display.toLocaleString("en-US", {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        })
      : Math.round(display).toLocaleString("en-US");

  return (
    <span ref={ref} dir="ltr" className={className}>
      {prefix}
      {formatted}
      {suffix}
    </span>
  );
}
