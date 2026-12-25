// frontend/src/components/ui/AiOrb.tsx
// ==================================================================
// OrbUI-inspired animated AI Assistant Orb
// حالات: idle | thinking | responding
// ==================================================================

import { cn } from "../../utils/format";

export type AiOrbState = "idle" | "thinking" | "responding";

export default function AiOrb({
  state = "idle",
  size = "md",
  className,
}: {
  state?: AiOrbState;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const dim =
    size === "sm" ? "h-8 w-8" : size === "lg" ? "h-16 w-16" : "h-11 w-11";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full",
        dim,
        className,
      )}
    >
      {/* الهالة الخارجية الناعمة */}
      <span
        className={cn(
          "absolute -inset-1 rounded-full blur-md transition-opacity duration-500",
          state === "thinking"
            ? "opacity-80"
            : state === "responding"
              ? "opacity-65"
              : "opacity-40",
        )}
        style={{
          background:
            "conic-gradient(from 0deg, rgba(63,193,209,0.7), rgba(66,133,244,0.7), rgba(129,140,248,0.6), rgba(45,212,191,0.7), rgba(63,193,209,0.7))",
          animation:
            state === "thinking"
              ? "falvex-orb-spin 2.2s linear infinite"
              : state === "responding"
                ? "falvex-orb-spin 4s linear infinite"
                : "falvex-orb-spin 9s linear infinite",
        }}
      />

      {/* الجسم الداخلي الدوّار */}
      <span
        className={cn(
          "relative h-full w-full overflow-hidden rounded-full border border-white/25 shadow-[inset_0_2px_10px_rgba(255,255,255,0.35)]",
          state === "thinking"
            ? "falvex-orb-pulse-fast"
            : state === "responding"
              ? "falvex-orb-pulse-mid"
              : "falvex-orb-pulse-slow",
        )}
        style={{
          background:
            "radial-gradient(circle at 30% 28%, rgba(255,255,255,0.65) 0%, rgba(63,193,209,0.85) 28%, rgba(66,133,244,0.9) 62%, rgba(49,46,129,0.95) 100%)",
        }}
      >
        <span
          className="absolute -inset-2 opacity-70 mix-blend-screen"
          style={{
            background:
              "conic-gradient(from 90deg, transparent 0%, rgba(45,212,191,0.9) 30%, transparent 55%, rgba(165,180,252,0.9) 80%, transparent 100%)",
            animation:
              state === "thinking"
                ? "falvex-orb-spin-rev 1.8s linear infinite"
                : "falvex-orb-spin-rev 7s linear infinite",
          }}
        />
      </span>
    </span>
  );
}
