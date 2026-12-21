// frontend/src/components/ui/CursorGlow.tsx
// ==================================================================
// توهج ماوس ناعم ونظيف جداً يعمل في كل صفحات التطبيق (Landing + App)
// بدون أي أشكال مزعجة — فقط هالة ضوئية خفيفة تتبع المؤشر بسلاسة
// ==================================================================

import { useEffect, useRef } from "react";

export default function CursorGlow() {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;

    let tx = -999;
    let ty = -999;
    let cx = -999;
    let cy = -999;
    let visible = false;
    let raf = 0;

    const onMove = (e: MouseEvent) => {
      tx = e.clientX;
      ty = e.clientY;
      if (!visible) {
        cx = tx;
        cy = ty;
        visible = true;
        el.style.opacity = "1";
      }
    };

    const onLeave = () => {
      visible = false;
      el.style.opacity = "0";
    };

    const tick = () => {
      cx += (tx - cx) * 0.42;
      cy += (ty - cy) * 0.42;
      el.style.transform = `translate3d(${(cx - 210).toFixed(1)}px, ${(cy - 210).toFixed(1)}px, 0)`;
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener("mousemove", onMove, { passive: true });
    document.addEventListener("mouseleave", onLeave);
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseleave", onLeave);
    };
  }, []);

  return (
    <div
      ref={ref}
      aria-hidden="true"
      className="pointer-events-none fixed left-0 top-0 z-50 h-[420px] w-[420px] rounded-full opacity-0 transition-opacity duration-150 will-change-transform"
      style={{
        background:
          "radial-gradient(circle, rgba(63,193,209,0.085) 0%, rgba(66,133,244,0.04) 40%, rgba(13,16,19,0) 72%)",
      }}
    />
  );
}
