// frontend/src/pages/landing/Floating3DShapes.tsx
// ==================================================================
// FALVEX - Clean 3D Geometric Shapes for Landing Pages
// أشكال 3D هندسية نظيفة ومتوافقة مع معنى كل قسم:
//   - DefenseLayers3D : درع طبقات دفاعية 3D (What FALVEX offers)
//   - AnycastBeacon3D : منارة/رادار شبكة عالمية 3D (Global edge load)
//   - PipelineHelix3D : مسار فحص حلزوني 9 مراحل 3D (Detection pipeline)
//   - DnsBridge3D     : جسر ربط مشفّر بين عقدتين 3D (Quick setup / Contact)
//   - Gyro3DRings / Prism3DDiamond
// ==================================================================

import { useEffect, useRef } from "react";
import { cn } from "../../utils/format";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function rotX(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c };
}

function rotY(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

function rotZ(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z };
}

function project3D(v: Vec3, cx: number, cy: number, scalePx: number) {
  const fov = 4.2;
  const s = fov / (fov - v.z);
  return { x: cx + v.x * scalePx * s, y: cy + v.y * scalePx * s, z: v.z, s };
}

function useCanvas3D(
  drawFrame: (
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    t: number,
    mx: number,
    my: number,
  ) => void,
) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const drawRef = useRef(drawFrame);
  drawRef.current = drawFrame;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    let w = 1;
    let h = 1;
    let raf = 0;
    const target = { x: 0, y: 0 };
    const mouse = { x: 0, y: 0 };

    const resize = () => {
      const rect = canvas.parentElement?.getBoundingClientRect();
      if (!rect) return;
      w = Math.max(1, Math.floor(rect.width));
      h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const onMove = (e: MouseEvent) => {
      target.x = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      target.y = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    };

    resize();
    const ro = new ResizeObserver(resize);
    if (canvas.parentElement) ro.observe(canvas.parentElement);
    window.addEventListener("mousemove", onMove, { passive: true });

    const loop = (now: number) => {
      mouse.x += (target.x - mouse.x) * 0.25;
      mouse.y += (target.y - mouse.y) * 0.25;
      ctx.clearRect(0, 0, w, h);
      drawRef.current(ctx, w, h, reduced ? 0.6 : now * 0.001, mouse.x, mouse.y);
      if (!reduced) raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("mousemove", onMove);
    };
  }, []);

  return ref;
}

/**
 * مجسم 3D كبير لطبقات الحماية المتعددة + النواة المركزية (What FALVEX offers)
 * يمثل: Tiered Detection + Strict Isolation + Reputation Core
 */
export function DefenseLayers3D({
  size = 280,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.34;
    const tiltX = 0.58 + my * 0.16;
    const tiltY = t * 0.35 + mx * 0.35;

    // Soft core aura
    const aura = ctx.createRadialGradient(
      cx,
      cy,
      unit * 0.08,
      cx,
      cy,
      unit * 1.45,
    );
    aura.addColorStop(0, "rgba(63,193,209,0.22)");
    aura.addColorStop(0.5, "rgba(66,133,244,0.09)");
    aura.addColorStop(1, "rgba(13,16,19,0)");
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(cx, cy, unit * 1.45, 0, Math.PI * 2);
    ctx.fill();

    // 3 stacked hexagonal defense tiers
    const tiers = [
      { yOff: -0.52, r: 0.96, spin: t * 0.38, color: "rgba(63,193,209," },
      { yOff: 0, r: 1.12, spin: -t * 0.28, color: "rgba(66,133,244," },
      { yOff: 0.52, r: 0.96, spin: t * 0.32, color: "rgba(45,212,191," },
    ];

    const tierCorners: ReturnType<typeof project3D>[][] = [];

    for (const tier of tiers) {
      const pts: ReturnType<typeof project3D>[] = [];
      for (let i = 0; i < 6; i++) {
        const ang = (i / 6) * Math.PI * 2 + tier.spin;
        let v: Vec3 = {
          x: Math.cos(ang) * tier.r,
          y: tier.yOff,
          z: Math.sin(ang) * tier.r,
        };
        v = rotX(rotY(v, mx * 0.35), tiltX);
        pts.push(project3D(v, cx, cy, unit));
      }
      tierCorners.push(pts);

      // Translucent tier fill
      ctx.beginPath();
      pts.forEach((p, idx) =>
        idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.closePath();
      ctx.fillStyle = `${tier.color}0.055)`;
      ctx.fill();

      // Depth-aware edges
      for (let i = 0; i < 6; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % 6];
        const depth = ((a.z + b.z) * 0.5 + 1.2) / 2.4;
        ctx.strokeStyle = `${tier.color}${(0.22 + depth * 0.52).toFixed(3)})`;
        ctx.lineWidth = 1 + depth * 0.8;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      // Corner nodes
      for (const p of pts) {
        const depth = (p.z + 1.2) / 2.4;
        ctx.fillStyle = `${tier.color}${(0.35 + depth * 0.6).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.8 + depth * 1.4, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Vertical isolation pillars connecting top -> bottom tiers
    for (let i = 0; i < 6; i += 2) {
      const top = tierCorners[0][i];
      const bot = tierCorners[2][i];
      ctx.strokeStyle = "rgba(103,232,249,0.16)";
      ctx.lineWidth = 0.8;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(bot.x, bot.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Central rotating 3D Octahedron Core (Reputation & AI verification)
    const octR = 0.42;
    const octVerts: Vec3[] = [
      { x: 0, y: -octR * 1.25, z: 0 },
      { x: octR, y: 0, z: 0 },
      { x: 0, y: 0, z: octR },
      { x: -octR, y: 0, z: 0 },
      { x: 0, y: 0, z: -octR },
      { x: 0, y: octR * 1.25, z: 0 },
    ].map((v) =>
      project3D(rotX(rotY(v, tiltY * 1.4), tiltX * 0.7), cx, cy, unit),
    );

    const octEdges: [number, number][] = [
      [0, 1],
      [0, 2],
      [0, 3],
      [0, 4],
      [5, 1],
      [5, 2],
      [5, 3],
      [5, 4],
      [1, 2],
      [2, 3],
      [3, 4],
      [4, 1],
    ];
    for (const [i, j] of octEdges) {
      const a = octVerts[i];
      const b = octVerts[j];
      ctx.strokeStyle = "rgba(165,243,252,0.72)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // Orbiting telemetry pulse
    const orbAng = t * 1.35;
    const orb = project3D(
      rotX(
        rotY(
          {
            x: Math.cos(orbAng) * 1.15,
            y: Math.sin(orbAng * 2) * 0.24,
            z: Math.sin(orbAng) * 1.15,
          },
          mx * 0.3,
        ),
        tiltX,
      ),
      cx,
      cy,
      unit,
    );
    const og = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, 11);
    og.addColorStop(0, "rgba(0,245,160,0.95)");
    og.addColorStop(1, "rgba(0,245,160,0)");
    ctx.fillStyle = og;
    ctx.beginPath();
    ctx.arc(orb.x, orb.y, 11, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(orb.x, orb.y, 2.2, 0, Math.PI * 2);
    ctx.fill();
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم ثلاثي الأبعاد لتطبيق محمي: واجهة تطبيق داخل منشور زجاجي مع مدار أمني.
 */
export function ApplicationCore3D({
  size = 150,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.34;
    const tiltX = 0.22 + my * 0.18;
    const spin = t * 0.22 + mx * 0.3;
    const transform = (v: Vec3) =>
      project3D(rotX(rotY(v, spin), tiltX), cx, cy, unit);

    const aura = ctx.createRadialGradient(cx, cy, 2, cx, cy, unit * 1.5);
    aura.addColorStop(0, "rgba(63,193,209,0.2)");
    aura.addColorStop(0.55, "rgba(66,133,244,0.07)");
    aura.addColorStop(1, "rgba(13,16,19,0)");
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(cx, cy, unit * 1.5, 0, Math.PI * 2);
    ctx.fill();

    // Cuboid application window
    const front = [
      { x: -0.62, y: -0.48, z: 0.32 },
      { x: 0.62, y: -0.48, z: 0.32 },
      { x: 0.62, y: 0.48, z: 0.32 },
      { x: -0.62, y: 0.48, z: 0.32 },
    ].map(transform);
    const back = [
      { x: -0.62, y: -0.48, z: -0.28 },
      { x: 0.62, y: -0.48, z: -0.28 },
      { x: 0.62, y: 0.48, z: -0.28 },
      { x: -0.62, y: 0.48, z: -0.28 },
    ].map(transform);

    ctx.fillStyle = "rgba(15,35,48,0.4)";
    ctx.beginPath();
    front.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.closePath();
    ctx.fill();

    const strokePath = (
      points: ReturnType<typeof project3D>[],
      color: string,
      width: number,
    ) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      points.forEach((p, i) =>
        i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.closePath();
      ctx.stroke();
    };

    strokePath(front, "rgba(103,232,249,0.82)", 1.35);
    strokePath(back, "rgba(66,133,244,0.36)", 0.9);
    for (let i = 0; i < 4; i++) {
      ctx.strokeStyle = "rgba(63,193,209,0.46)";
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(front[i].x, front[i].y);
      ctx.lineTo(back[i].x, back[i].y);
      ctx.stroke();
    }

    // Application header and content lines on the front face
    const lineRows = [-0.16, 0.04, 0.24];
    for (let i = 0; i < lineRows.length; i++) {
      const y = lineRows[i];
      const a = transform({ x: -0.42, y, z: 0.34 });
      const b = transform({ x: i === 0 ? 0.38 : 0.15, y, z: 0.34 });
      ctx.strokeStyle =
        i === 0 ? "rgba(63,193,209,0.76)" : "rgba(148,205,220,0.32)";
      ctx.lineWidth = i === 0 ? 1.8 : 1.2;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

    // Protective orbit around the application
    const orbit: ReturnType<typeof project3D>[] = [];
    for (let i = 0; i <= 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      orbit.push(
        transform({ x: Math.cos(a) * 1.08, y: Math.sin(a) * 0.72, z: 0.03 }),
      );
    }
    ctx.strokeStyle = "rgba(0,245,160,0.44)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    orbit.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.stroke();

    const pulse = orbit[Math.floor(((t * 0.08) % 1) * (orbit.length - 1))];
    ctx.fillStyle = "#a7f3d0";
    ctx.beginPath();
    ctx.arc(pulse.x, pulse.y, 3.1, 0, Math.PI * 2);
    ctx.fill();
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * إشارات أمنية متعددة تتجمع في نواة تقييم وسياسة واحدة.
 */
export function SignalConvergence3D({
  size = 250,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.35;
    const tilt = 0.26 + my * 0.18;
    const spin = t * 0.18 + mx * 0.2;
    const center = project3D(
      rotX(rotY({ x: 0, y: 0, z: 0.12 }, spin), tilt),
      cx,
      cy,
      unit,
    );

    const aura = ctx.createRadialGradient(
      center.x,
      center.y,
      1,
      center.x,
      center.y,
      unit * 1.3,
    );
    aura.addColorStop(0, "rgba(63,193,209,0.22)");
    aura.addColorStop(0.55, "rgba(66,133,244,0.08)");
    aura.addColorStop(1, "rgba(13,16,19,0)");
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(center.x, center.y, unit * 1.3, 0, Math.PI * 2);
    ctx.fill();

    const signals = Array.from({ length: 7 }, (_, i) => {
      const angle = (i / 7) * Math.PI * 2 + spin;
      const depth = Math.sin(angle * 2 + t * 0.18) * 0.28;
      return project3D(
        rotX(
          rotY(
            { x: Math.cos(angle) * 1.05, y: Math.sin(angle) * 0.86, z: depth },
            spin * 0.28,
          ),
          tilt,
        ),
        cx,
        cy,
        unit,
      );
    });

    signals.forEach((point, i) => {
      ctx.strokeStyle =
        i % 2 === 0 ? "rgba(63,193,209,0.38)" : "rgba(66,133,244,0.32)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(point.x, point.y);
      ctx.lineTo(center.x, center.y);
      ctx.stroke();
      ctx.fillStyle =
        i % 3 === 0 ? "rgba(0,245,160,0.9)" : "rgba(103,232,249,0.82)";
      ctx.beginPath();
      ctx.arc(point.x, point.y, i % 3 === 0 ? 3 : 2.2, 0, Math.PI * 2);
      ctx.fill();
    });

    // A compact rotating decision core
    const radius = 0.26;
    const core = Array.from({ length: 6 }, (_, i) => {
      const angle = (i / 6) * Math.PI * 2 + t * 0.22;
      return project3D(
        rotX(
          rotY(
            {
              x: Math.cos(angle) * radius,
              y: Math.sin(angle) * radius,
              z: 0.1,
            },
            spin,
          ),
          tilt,
        ),
        cx,
        cy,
        unit,
      );
    });
    ctx.fillStyle = "rgba(63,193,209,0.12)";
    ctx.beginPath();
    core.forEach((point, i) =>
      i === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y),
    );
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(165,243,252,0.86)";
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    core.forEach((point, i) =>
      i === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y),
    );
    ctx.closePath();
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(center.x, center.y, 2.3, 0, Math.PI * 2);
    ctx.fill();
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لحلزون مراحل الفحص التسع (Detection Pipeline - 9 stages)
 */
export function PipelineHelix3D({
  size = 132,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.36;
    const stages = 9;
    const activeStage = (t * 2.2) % stages;

    const strandA: ReturnType<typeof project3D>[] = [];
    const strandB: ReturnType<typeof project3D>[] = [];

    for (let i = 0; i < stages; i++) {
      const norm = (i / (stages - 1)) * 2 - 1; // -1 .. 1
      const ang = i * 0.72 + t * 1.15;
      const r = 0.62;
      let va: Vec3 = {
        x: norm * 1.05,
        y: Math.sin(ang) * r,
        z: Math.cos(ang) * r,
      };
      let vb: Vec3 = {
        x: norm * 1.05,
        y: Math.sin(ang + Math.PI) * r,
        z: Math.cos(ang + Math.PI) * r,
      };
      va = rotZ(rotY(rotX(va, 0.28 + my * 0.2), mx * 0.25), -0.18);
      vb = rotZ(rotY(rotX(vb, 0.28 + my * 0.2), mx * 0.25), -0.18);
      strandA.push(project3D(va, cx, cy, unit));
      strandB.push(project3D(vb, cx, cy, unit));
    }

    // Helix rails
    ctx.strokeStyle = "rgba(63,193,209,0.28)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    strandA.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.stroke();

    ctx.strokeStyle = "rgba(66,133,244,0.26)";
    ctx.beginPath();
    strandB.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.stroke();

    // 9 stage rungs + glowing active packet
    for (let i = 0; i < stages; i++) {
      const a = strandA[i];
      const b = strandB[i];
      const distToPulse = Math.abs(i - activeStage);
      const glow = Math.max(0, 1 - distToPulse / 1.6);

      ctx.strokeStyle = `rgba(103,232,249,${(0.18 + glow * 0.65).toFixed(3)})`;
      ctx.lineWidth = 0.9 + glow * 1.1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      for (const p of [a, b]) {
        ctx.fillStyle =
          glow > 0.4 ? "rgba(0,245,160,0.95)" : "rgba(63,193,209,0.75)";
        ctx.beginPath();
        ctx.arc(p.x, p.y, 1.9 + glow * 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لمنارة رصد الشبكة العالمية (Global edge load, live)
 */
export function AnycastBeacon3D({
  size = 112,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.52;
    const unit = Math.min(w, h) * 0.35;
    const spin = t * 0.55 + mx * 0.4;
    const tilt = 0.45 + my * 0.2;

    // Latitude rings
    for (const lat of [-0.55, 0, 0.55]) {
      const r = Math.sqrt(1 - lat * lat);
      const pts: ReturnType<typeof project3D>[] = [];
      for (let i = 0; i <= 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        const v = rotX(
          rotY({ x: Math.cos(a) * r, y: lat, z: Math.sin(a) * r }, spin),
          tilt,
        );
        pts.push(project3D(v, cx, cy, unit));
      }
      ctx.strokeStyle = "rgba(63,193,209,0.28)";
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      pts.forEach((p, idx) =>
        idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.stroke();
    }

    // Longitude meridians
    for (let m = 0; m < 4; m++) {
      const mAng = (m / 4) * Math.PI + spin;
      const pts: ReturnType<typeof project3D>[] = [];
      for (let i = 0; i <= 24; i++) {
        const a = (i / 24) * Math.PI * 2;
        const v = rotX(
          rotY(
            {
              x: Math.cos(a) * Math.cos(mAng),
              y: Math.sin(a),
              z: Math.cos(a) * Math.sin(mAng),
            },
            0,
          ),
          tilt,
        );
        pts.push(project3D(v, cx, cy, unit));
      }
      ctx.strokeStyle = "rgba(66,133,244,0.25)";
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      pts.forEach((p, idx) =>
        idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.stroke();
    }

    // 6 regional beacon nodes
    for (let i = 0; i < 6; i++) {
      const phi = (i / 6) * Math.PI * 2 + spin;
      const theta = i % 2 === 0 ? 0.35 : -0.35;
      const v = rotX(
        {
          x: Math.cos(theta) * Math.cos(phi),
          y: Math.sin(theta),
          z: Math.cos(theta) * Math.sin(phi),
        },
        tilt,
      );
      const p = project3D(v, cx, cy, unit);
      if (p.z < -0.2) continue;
      ctx.fillStyle = i === 0 ? "#fbbf24" : "#00f5a0";
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2.5 * p.s, 0, Math.PI * 2);
      ctx.fill();
    }
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لجسر الربط المشفّر بين عقدتين (Quick Setup / DNS Routing / Contact)
 */
export function DnsBridge3D({
  size = 124,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.54;
    const unit = Math.min(w, h) * 0.34;

    const drawMiniCube = (offsetX: number, color: string, phase: number) => {
      const r = 0.34;
      const verts: Vec3[] = [
        { x: -r, y: -r, z: -r },
        { x: r, y: -r, z: -r },
        { x: r, y: r, z: -r },
        { x: -r, y: r, z: -r },
        { x: -r, y: -r, z: r },
        { x: r, y: -r, z: r },
        { x: r, y: r, z: r },
        { x: -r, y: r, z: r },
      ].map((v) => {
        const spun = rotX(
          rotY(v, t * 0.8 + phase + mx * 0.4),
          0.45 + my * 0.25,
        );
        return project3D(
          { x: spun.x + offsetX, y: spun.y, z: spun.z },
          cx,
          cy,
          unit,
        );
      });
      const edges: [number, number][] = [
        [0, 1],
        [1, 2],
        [2, 3],
        [3, 0],
        [4, 5],
        [5, 6],
        [6, 7],
        [7, 4],
        [0, 4],
        [1, 5],
        [2, 6],
        [3, 7],
      ];
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.15;
      for (const [i, j] of edges) {
        ctx.beginPath();
        ctx.moveTo(verts[i].x, verts[i].y);
        ctx.lineTo(verts[j].x, verts[j].y);
        ctx.stroke();
      }
    };

    drawMiniCube(-0.85, "rgba(66,133,244,0.72)", 0);
    drawMiniCube(0.85, "rgba(63,193,209,0.82)", 1.2);

    // 3D curved data bridge
    const pts: ReturnType<typeof project3D>[] = [];
    for (let i = 0; i <= 24; i++) {
      const u = i / 24;
      const x = -0.85 + u * 1.7;
      const y = -Math.sin(u * Math.PI) * 0.55;
      const z = Math.sin(u * Math.PI) * 0.25;
      pts.push(project3D(rotX({ x, y, z }, my * 0.2), cx, cy, unit));
    }
    ctx.strokeStyle = "rgba(103,232,249,0.4)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    pts.forEach((p, idx) =>
      idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.stroke();

    // Traveling encrypted packet
    const pIdx = Math.floor(((t * 0.7) % 1) * 24);
    const pk = pts[pIdx];
    ctx.fillStyle = "#00f5a0";
    ctx.beginPath();
    ctx.arc(pk.x, pk.y, 2.8, 0, Math.PI * 2);
    ctx.fill();
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لدرع/خزينة الحماية (Landing CTA - Ready to protect your server)
 */
export function ShieldVault3D({
  size = 112,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.36;
    const spin = t * 0.45 + mx * 0.5;
    const tilt = 0.24 + my * 0.28;

    // Shield crest front & back 3D vertices
    const outline2D: Array<[number, number]> = [
      [0, -1.05],
      [0.82, -0.72],
      [0.72, 0.24],
      [0, 1.05],
      [-0.72, 0.24],
      [-0.82, -0.72],
    ];
    const depth = 0.22;
    const front = outline2D.map(([x, y]) =>
      project3D(rotX(rotY({ x, y, z: depth }, spin), tilt), cx, cy, unit),
    );
    const back = outline2D.map(([x, y]) =>
      project3D(rotX(rotY({ x, y, z: -depth }, spin), tilt), cx, cy, unit),
    );

    // Back face
    ctx.strokeStyle = "rgba(66,133,244,0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    back.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.closePath();
    ctx.stroke();

    // Extrusion struts
    ctx.strokeStyle = "rgba(103,232,249,0.28)";
    for (let i = 0; i < front.length; i++) {
      ctx.beginPath();
      ctx.moveTo(front[i].x, front[i].y);
      ctx.lineTo(back[i].x, back[i].y);
      ctx.stroke();
    }

    // Front shield face
    ctx.fillStyle = "rgba(63,193,209,0.08)";
    ctx.strokeStyle = "rgba(63,193,209,0.82)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    front.forEach((p, i) =>
      i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
    );
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Inner core pulse
    const core = project3D(
      rotX(rotY({ x: 0, y: -0.05, z: 0 }, spin), tilt),
      cx,
      cy,
      unit,
    );
    ctx.fillStyle = "#00f5a0";
    ctx.beginPath();
    ctx.arc(core.x, core.y, 3.2, 0, Math.PI * 2);
    ctx.fill();
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لبرج إرسال واستقبال الإشارات (Contact Page)
 */
export function SignalTower3D({
  size = 124,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.56;
    const unit = Math.min(w, h) * 0.34;
    const spin = t * 0.4 + mx * 0.45;
    const tilt = 0.25 + my * 0.2;

    const apex = project3D(
      rotX(rotY({ x: 0, y: -0.95, z: 0 }, spin), tilt),
      cx,
      cy,
      unit,
    );
    const basePts = [0, 1, 2, 3].map((i) => {
      const a = (i / 4) * Math.PI * 2 + spin;
      return project3D(
        rotX({ x: Math.cos(a) * 0.78, y: 0.75, z: Math.sin(a) * 0.78 }, tilt),
        cx,
        cy,
        unit,
      );
    });

    ctx.strokeStyle = "rgba(63,193,209,0.55)";
    ctx.lineWidth = 1.15;
    for (let i = 0; i < 4; i++) {
      const a = basePts[i];
      const b = basePts[(i + 1) % 4];
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(apex.x, apex.y);
      ctx.lineTo(a.x, a.y);
      ctx.stroke();
    }

    // Rising signal wave rings around apex
    for (let r = 0; r < 3; r++) {
      const phase = (t * 0.65 + r * 0.33) % 1;
      const rad = 0.2 + phase * 0.75;
      const alpha = (1 - phase) * 0.65;
      const ringPts: ReturnType<typeof project3D>[] = [];
      for (let s = 0; s <= 24; s++) {
        const a = (s / 24) * Math.PI * 2;
        ringPts.push(
          project3D(
            rotX(
              {
                x: Math.cos(a) * rad,
                y: -0.95 - phase * 0.25,
                z: Math.sin(a) * rad,
              },
              tilt,
            ),
            cx,
            cy,
            unit,
          ),
        );
      }
      ctx.strokeStyle = `rgba(0,245,160,${alpha.toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ringPts.forEach((p, idx) =>
        idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.stroke();
    }
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/**
 * مجسم 3D لختم الامتثال والسياسات (Policies Page)
 */
export function ComplianceSeal3D({
  size = 104,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const ref = useCanvas3D((ctx, w, h, t, mx, my) => {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const unit = Math.min(w, h) * 0.36;
    const tiltX = 0.35 + my * 0.25;
    const tiltY = t * 0.4 + mx * 0.45;

    // Two counter-rotating 12-gon compliance rings
    const drawPolygonRing = (r: number, spin: number, color: string) => {
      const pts: ReturnType<typeof project3D>[] = [];
      for (let i = 0; i <= 12; i++) {
        const a = (i / 12) * Math.PI * 2 + spin;
        pts.push(
          project3D(
            rotX(
              rotY(
                { x: Math.cos(a) * r, y: Math.sin(a) * r, z: 0 },
                tiltY * 0.3,
              ),
              tiltX * 0.4,
            ),
            cx,
            cy,
            unit,
          ),
        );
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      pts.forEach((p, idx) =>
        idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y),
      );
      ctx.stroke();
    };

    drawPolygonRing(1.05, t * 0.35, "rgba(63,193,209,0.6)");
    drawPolygonRing(0.74, -t * 0.5, "rgba(66,133,244,0.55)");

    // Central balanced tetrahedron
    const tetVerts: Vec3[] = [
      { x: 0, y: -0.45, z: 0 },
      { x: 0.42, y: 0.32, z: 0.24 },
      { x: -0.42, y: 0.32, z: 0.24 },
      { x: 0, y: 0.32, z: -0.42 },
    ].map((v) => project3D(rotX(rotY(v, tiltY), tiltX), cx, cy, unit));

    const edges: [number, number][] = [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [2, 3],
      [3, 1],
    ];
    ctx.strokeStyle = "rgba(165,243,252,0.8)";
    ctx.lineWidth = 1.15;
    for (const [i, j] of edges) {
      ctx.beginPath();
      ctx.moveTo(tetVerts[i].x, tetVerts[i].y);
      ctx.lineTo(tetVerts[j].x, tetVerts[j].y);
      ctx.stroke();
    }
  });

  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    >
      <canvas ref={ref} className="h-full w-full" />
    </div>
  );
}

/** حلقات جيروسكوب 3D متداخلة تدور في الفضاء */
export function Gyro3DRings({
  size = 130,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size, perspective: "900px" }}
    >
      <div
        className="absolute inset-3 rounded-full blur-2xl"
        style={{
          background:
            "radial-gradient(circle, rgba(63,193,209,0.22) 0%, rgba(66,133,244,0.08) 60%, transparent 80%)",
        }}
      />
      <div
        className="relative h-full w-full"
        style={{ transformStyle: "preserve-3d" }}
      >
        <div
          className="absolute inset-0 rounded-full border border-cyan-400/35 shadow-[0_0_20px_rgba(63,193,209,0.18)]"
          style={{
            animation: "falvex-orb-spin 11s linear infinite",
            transform: "rotateX(64deg) rotateY(16deg)",
          }}
        />
        <div
          className="absolute inset-2 rounded-full border border-blue-400/35"
          style={{
            animation: "falvex-orb-spin-rev 15s linear infinite",
            transform: "rotateX(-54deg) rotateY(42deg)",
          }}
        />
        <div
          className="absolute inset-5 rounded-full border border-emerald-400/35"
          style={{
            animation: "falvex-orb-spin 9s linear infinite",
            transform: "rotateY(68deg) rotateX(22deg)",
          }}
        />
        {/* نواة مركزية */}
        <div className="absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-cyan-300 shadow-[0_0_22px_rgba(63,193,209,0.9)]" />
      </div>
    </div>
  );
}

/** منشور/ماسة زجاجية 3D طافية */
export function Prism3DDiamond({
  size = 90,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const half = size * 0.42;
  return (
    <div
      aria-hidden="true"
      className={cn(
        "falvex-float-gentle pointer-events-none relative flex items-center justify-center",
        className,
      )}
      style={{ width: size, height: size, perspective: "800px" }}
    >
      <div
        className="falvex-cube-3d relative"
        style={{
          width: half * 1.4,
          height: half * 1.4,
          transformStyle: "preserve-3d",
        }}
      >
        {[0, 90, 180, 270].map((deg) => (
          <div
            key={deg}
            className="absolute inset-0 rounded-xl border border-cyan-300/30 bg-gradient-to-br from-cyan-400/15 via-indigo-500/10 to-transparent"
            style={{
              transform: `rotateY(${deg}deg) rotateX(35deg) translateZ(${half * 0.65}px)`,
            }}
          />
        ))}
      </div>
    </div>
  );
}
