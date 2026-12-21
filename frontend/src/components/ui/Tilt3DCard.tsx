// frontend/src/components/ui/Tilt3DCard.tsx
// ==================================================================
// Zero Plus - Smooth 3D Perspective Tilt Card + Specular Glare
// يمنح الكروت عمقاً ثلاثي الأبعاد ناعماً ونظيفاً عند تمرير الماوس
// ==================================================================

import { useRef, useState, type ReactNode } from "react";
import { cn } from "../../utils/format";

export default function Tilt3DCard({
  children,
  className,
  maxTilt = 6,
  glare = true,
}: {
  children: ReactNode;
  className?: string;
  maxTilt?: number;
  glare?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState({
    rx: 0,
    ry: 0,
    gx: 50,
    gy: 50,
    active: false,
  });

  const onMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const rect = el.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    setStyle({
      rx: (0.5 - py) * maxTilt * 2,
      ry: (px - 0.5) * maxTilt * 2,
      gx: px * 100,
      gy: py * 100,
      active: true,
    });
  };

  const onLeave = () => {
    setStyle((s) => ({ ...s, rx: 0, ry: 0, active: false }));
  };

  return (
    <div
      ref={ref}
      onMouseMove={onMove}
      onMouseLeave={onLeave}
      className={cn("relative will-change-transform", className)}
      style={{
        transform: `perspective(1100px) rotateX(${style.rx.toFixed(2)}deg) rotateY(${style.ry.toFixed(2)}deg) translateZ(0)`,
        transition: style.active
          ? "transform 120ms cubic-bezier(0.22, 1, 0.36, 1)"
          : "transform 520ms cubic-bezier(0.22, 1, 0.36, 1)",
        transformStyle: "preserve-3d",
      }}
    >
      {children}
      {glare && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-[inherit] transition-opacity duration-300"
          style={{
            opacity: style.active ? 1 : 0,
            background: `radial-gradient(360px circle at ${style.gx}% ${style.gy}%, rgba(63,193,209,0.12), transparent 60%)`,
          }}
        />
      )}
    </div>
  );
}
