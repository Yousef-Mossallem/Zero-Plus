// frontend/src/pages/landing/Floating3DCube.tsx
// ==================================================================
// FALVEX - Pure CSS 3D Glass Hypercube / Shield Node
// مجسم مكعب زجاجي ثلاثي الأبعاد يدور بهدوء بأطراف مضيئة ناعمة
// نظيف جداً وفخم ويعبر عن طبقة العزل الأمني (Isolation Layer)
// ==================================================================

import { cn } from "../../utils/format";

export default function Floating3DCube({
  size = 112,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const half = size / 2;
  const faceStyle =
    "absolute inset-0 rounded-2xl border border-cyan-300/25 bg-gradient-to-br from-cyan-400/10 via-blue-500/5 to-transparent backdrop-blur-[2px] shadow-[inset_0_0_24px_rgba(63,193,209,0.08)]";

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size * 1.4, height: size * 1.4, perspective: "900px" }}
    >
      {/* هالة خفيفة أسفل المكعب */}
      <div
        className="absolute inset-2 rounded-full blur-2xl"
        style={{
          background:
            "radial-gradient(circle, rgba(63,193,209,0.2) 0%, rgba(66,133,244,0.08) 55%, transparent 78%)",
        }}
      />

      {/* المكعب الـ 3D الدوار */}
      <div
        className="falvex-cube-3d relative"
        style={{
          width: size,
          height: size,
          transformStyle: "preserve-3d",
        }}
      >
        <div
          className={faceStyle}
          style={{ transform: `translateZ(${half}px)` }}
        />
        <div
          className={faceStyle}
          style={{ transform: `rotateY(180deg) translateZ(${half}px)` }}
        />
        <div
          className={faceStyle}
          style={{ transform: `rotateY(90deg) translateZ(${half}px)` }}
        />
        <div
          className={faceStyle}
          style={{ transform: `rotateY(-90deg) translateZ(${half}px)` }}
        />
        <div
          className={faceStyle}
          style={{ transform: `rotateX(90deg) translateZ(${half}px)` }}
        />
        <div
          className={faceStyle}
          style={{ transform: `rotateX(-90deg) translateZ(${half}px)` }}
        />

        {/* نواة مضيئة داخل المكعب */}
        <div
          className="absolute left-1/2 top-1/2 h-8 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full blur-md"
          style={{
            background:
              "radial-gradient(circle, rgba(0,245,160,0.85) 0%, rgba(63,193,209,0.25) 65%, transparent 100%)",
            transform: "translate(-50%, -50%) translateZ(0px)",
          }}
        />
      </div>
    </div>
  );
}
