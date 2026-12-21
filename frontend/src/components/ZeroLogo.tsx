// frontend/src/components/ZeroLogo.tsx
// ==================================================================
// ZeroPlus — الشعار الرسمي (Simple, Geometric, Enterprise-Grade)
// تصميم هندسي نظيف: حرف "0" مقطوع بدقة عند الزاوية العلوية مع علامة "+"
// بدون تعقيد أو فلاتر ضبابية — واضح ومقروء في كل المقاسات من 16px إلى 72px.
// ==================================================================

import { useId } from "react";

export interface ZeroLogoProps {
  size?: number;
  className?: string;
  glow?: boolean;
  variant?: "gradient" | "white" | "mono";
  animated?: boolean;
}

export function ZeroLogo({
  size = 34,
  className = "",
  variant = "gradient",
}: ZeroLogoProps) {
  const rawId = useId();
  const uid = rawId.replace(/:/g, "");
  const gradId = `zp-brand-${uid}`;

  const primaryFill =
    variant === "gradient"
      ? `url(#${gradId})`
      : variant === "white"
        ? "#FFFFFF"
        : "#9AA0A6";

  const plusFill =
    variant === "gradient"
      ? "#E8EAED"
      : variant === "white"
        ? "#FFFFFF"
        : "#C4C7C5";

  return (
    <svg
      viewBox="0 0 36 36"
      width={size}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={`shrink-0 select-none ${className}`}
    >
      <defs>
        <linearGradient
          id={gradId}
          x1="4"
          y1="32"
          x2="30"
          y2="6"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#0E7490" />
          <stop offset="100%" stopColor="#1967D2" />
        </linearGradient>
      </defs>

      {/* Clean notched "0" ring (enterprise geometric monogram) */}
      <path
        d="M27.5 18.5C27.5 23.7467 23.2467 28 18 28C12.7533 28 8.5 23.7467 8.5 18.5C8.5 13.2533 12.7533 9 18 9C19.6 9 21.1 9.4 22.4 10.1"
        stroke={primaryFill}
        strokeWidth="4.2"
        strokeLinecap="round"
      />

      {/* Crisp "+" mark interlocked at top-right */}
      <path
        d="M27 5.5V13.5M23 9.5H31"
        stroke={plusFill}
        strokeWidth="3.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
