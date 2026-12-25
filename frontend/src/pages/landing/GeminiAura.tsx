// frontend/src/pages/landing/GeminiAura.tsx
// ==================================================================
// FALVEX - Legendary Clean Ambient Background Animation
// يجمع بين:
//   1. هالة Aurora متدرجة هادئة (مستوحاة من Gemini) مريحة للعين
//   2. شبكة جسيمات تفاعلية خفيفة على Canvas تمثل Edge Network (تتفاعل بهدوء مع الماوس)
//   3. شبكة منظور خفيفة جدًا + Mask ناعم يحافظ على نظافة الصفحة ووضوح النص
//   4. نجوم رباعية دقيقة تومض ببطء
//   5. يحترم prefers-reduced-motion تلقائيًا
// ==================================================================

import { useEffect, useRef } from "react";

const SPARKLES = [
  { top: "12%", left: "12%", size: 15, delay: "0s", color: "#3FC1D1" },
  { top: "20%", right: "14%", size: 19, delay: "1.3s", color: "#4285F4" },
  { top: "46%", left: "7%", size: 11, delay: "2.5s", color: "#2dd4bf" },
  { top: "40%", right: "9%", size: 13, delay: "0.7s", color: "#818cf8" },
  { top: "8%", left: "54%", size: 11, delay: "2.0s", color: "#67e8f9" },
] as const;

interface Node {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  hue: string;
  phase: number;
}

function EdgeNetworkCanvas({ subtle }: { subtle: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduced) return;

    let width = 0;
    let height = 0;
    let raf = 0;
    const pointer = { x: -9999, y: -9999, active: false };

    const palette = [
      "rgba(63,193,209,",
      "rgba(66,133,244,",
      "rgba(45,212,191,",
      "rgba(129,140,248,",
    ];
    const count = subtle ? 22 : 42;
    const maxDist = subtle ? 130 : 155;
    let nodes: Node[] = [];

    const init = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const rect = parent.getBoundingClientRect();
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      nodes = Array.from({ length: count }, (_, i) => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.28,
        vy: (Math.random() - 0.5) * 0.22,
        r: Math.random() * 1.4 + 0.9,
        hue: palette[i % palette.length],
        phase: Math.random() * Math.PI * 2,
      }));
    };

    const onMove = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = e.clientX - rect.left;
      pointer.y = e.clientY - rect.top;
      pointer.active =
        pointer.x >= 0 &&
        pointer.x <= width &&
        pointer.y >= 0 &&
        pointer.y <= height;
    };
    const onLeave = () => {
      pointer.active = false;
    };

    init();
    const ro = new ResizeObserver(init);
    if (canvas.parentElement) ro.observe(canvas.parentElement);
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("mouseleave", onLeave);

    const draw = (t: number) => {
      ctx.clearRect(0, 0, width, height);
      const time = t * 0.001;

      // Soft cursor aura
      if (pointer.active && !subtle) {
        const g = ctx.createRadialGradient(
          pointer.x,
          pointer.y,
          0,
          pointer.x,
          pointer.y,
          220,
        );
        g.addColorStop(0, "rgba(63,193,209,0.09)");
        g.addColorStop(0.55, "rgba(66,133,244,0.04)");
        g.addColorStop(1, "rgba(13,16,19,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, 220, 0, Math.PI * 2);
        ctx.fill();
      }

      // Move nodes
      for (const n of nodes) {
        n.x += n.vx;
        n.y += n.vy;
        if (n.x < -20) n.x = width + 20;
        if (n.x > width + 20) n.x = -20;
        if (n.y < -20) n.y = height + 20;
        if (n.y > height + 20) n.y = -20;

        // Gentle pointer attraction
        if (pointer.active) {
          const dx = pointer.x - n.x;
          const dy = pointer.y - n.y;
          const d = Math.hypot(dx, dy);
          if (d < 190 && d > 18) {
            n.x += (dx / d) * 0.14;
            n.y += (dy / d) * 0.14;
          }
        }
      }

      // Connecting lines
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          if (dist < maxDist) {
            const alpha = (1 - dist / maxDist) * (subtle ? 0.08 : 0.15);
            ctx.strokeStyle = `rgba(99,179,237,${alpha.toFixed(3)})`;
            ctx.lineWidth = 0.7;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }

      // Draw glowing nodes
      for (const n of nodes) {
        const pulse = 0.55 + 0.45 * Math.sin(time * 1.4 + n.phase);
        const baseAlpha = (subtle ? 0.22 : 0.36) * pulse;
        ctx.fillStyle = `${n.hue}${baseAlpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fill();
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseleave", onLeave);
    };
  }, [subtle]);

  return (
    <canvas
      ref={ref}
      className="absolute inset-0 h-full w-full"
      style={{
        maskImage: subtle
          ? "radial-gradient(ellipse 80% 60% at 50% 20%, black 20%, transparent 100%)"
          : "radial-gradient(ellipse 88% 72% at 50% 30%, black 35%, transparent 96%)",
        WebkitMaskImage: subtle
          ? "radial-gradient(ellipse 80% 60% at 50% 20%, black 20%, transparent 100%)"
          : "radial-gradient(ellipse 88% 72% at 50% 30%, black 35%, transparent 96%)",
      }}
    />
  );
}

export default function GeminiAura({ subtle = false }: { subtle?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={
        subtle
          ? "pointer-events-none fixed inset-0 z-0 overflow-hidden opacity-75"
          : "pointer-events-none absolute inset-x-0 top-0 bottom-0 overflow-hidden"
      }
    >
      {/* شبكة دقيقة ناعمة تتلاشى عند الأطراف */}
      <div
        className="absolute inset-0"
        style={{
          backgroundImage:
            "linear-gradient(to right, rgba(255,255,255,0.03) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.03) 1px, transparent 1px)",
          backgroundSize: "56px 56px",
          maskImage:
            "radial-gradient(ellipse 75% 65% at 50% 22%, black 10%, transparent 80%)",
          WebkitMaskImage:
            "radial-gradient(ellipse 75% 65% at 50% 22%, black 10%, transparent 80%)",
        }}
      />

      {/* هالة Gemini المركزية الهادئة */}
      <div
        className="absolute left-1/2 top-[10%] h-[460px] w-[780px] -translate-x-1/2 rounded-full blur-[120px]"
        style={{
          background: subtle
            ? "radial-gradient(ellipse at center, rgba(63,193,209,0.09) 0%, rgba(66,133,244,0.06) 45%, rgba(13,16,19,0) 76%)"
            : "radial-gradient(ellipse at center, rgba(63,193,209,0.18) 0%, rgba(66,133,244,0.12) 44%, rgba(13,16,19,0) 76%)",
        }}
      />

      {/* كرات Aurora تتحرك ببطء وسلاسة */}
      <div
        className="falvex-aura-orb-1 absolute left-[16%] top-[6%] h-[360px] w-[360px] rounded-full blur-[105px]"
        style={{
          background: subtle
            ? "radial-gradient(circle, rgba(63,193,209,0.11) 0%, rgba(14,116,144,0) 72%)"
            : "radial-gradient(circle, rgba(63,193,209,0.24) 0%, rgba(14,116,144,0) 72%)",
        }}
      />
      <div
        className="falvex-aura-orb-2 absolute right-[14%] top-[8%] h-[380px] w-[380px] rounded-full blur-[110px]"
        style={{
          background: subtle
            ? "radial-gradient(circle, rgba(66,133,244,0.1) 0%, rgba(99,102,241,0) 72%)"
            : "radial-gradient(circle, rgba(66,133,244,0.22) 0%, rgba(99,102,241,0) 72%)",
        }}
      />
      <div
        className="falvex-aura-orb-3 absolute left-[38%] top-[26%] h-[320px] w-[320px] rounded-full blur-[115px]"
        style={{
          background: subtle
            ? "radial-gradient(circle, rgba(45,212,191,0.08) 0%, rgba(13,16,19,0) 74%)"
            : "radial-gradient(circle, rgba(45,212,191,0.16) 0%, rgba(13,16,19,0) 74%)",
        }}
      />

      {/* شبكة جسيمات تفاعلية خفيفة (Edge Network) */}
      <EdgeNetworkCanvas subtle={subtle} />

      {/* نجوم رباعية دقيقة على الصفحة الرئيسية */}
      {!subtle &&
        SPARKLES.map((s, idx) => (
          <svg
            key={idx}
            viewBox="0 0 24 24"
            width={s.size}
            height={s.size}
            className="falvex-aura-sparkle absolute"
            style={{
              top: s.top,
              left: "left" in s ? s.left : undefined,
              right: "right" in s ? s.right : undefined,
              animationDelay: s.delay,
              filter: `drop-shadow(0 0 8px ${s.color})`,
            }}
          >
            <path
              d="M12 1C12.4 7.4 16.6 11.6 23 12C16.6 12.4 12.4 16.6 12 23C11.6 16.6 7.4 12.4 1 12C7.4 11.6 11.6 7.4 12 1Z"
              fill={s.color}
              fillOpacity="0.8"
            />
          </svg>
        ))}
    </div>
  );
}
