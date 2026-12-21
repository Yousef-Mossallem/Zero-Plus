// frontend/src/pages/landing/Hero3DScene.tsx
// ==================================================================
// Zero Plus - Real-Time Interactive 3D Hero Scene (Canvas 3D Projection)
// يعرض مجسمًا ثلاثي الأبعاد واضحًا وأنيقًا يمثل درع الحماية الشبكي:
//   1. كرة جغرافية / Fibonacci Sphere ثلاثية الأبعاد تدور بسلاسة
//   2. 3 حلقات دفاع مدارية مائلة مع نبضات بيانات مضيئة
//   3. شبكة أرضية 3D بمنظور عمقي (Perspective Grid)
//   4. تفاعل سلس بالماوس (3D Tilt / Parallax) بدون أي مكتبات ثقيلة
// ==================================================================

import { useEffect, useRef } from "react";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function rotateX(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x, y: v.y * c - v.z * s, z: v.y * s + v.z * c };
}

function rotateY(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x * c + v.z * s, y: v.y, z: -v.x * s + v.z * c };
}

function rotateZ(v: Vec3, a: number): Vec3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c, z: v.z };
}

export default function Hero3DScene({
  fullPage = false,
}: {
  fullPage?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduced = window.matchMedia?.(
      "(prefers-reduced-motion: reduce)",
    ).matches;

    // Generate Fibonacci sphere points (even 3D distribution)
    const numPoints = 150;
    const spherePoints: Vec3[] = [];
    const goldenAngle = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < numPoints; i++) {
      const y = 1 - (i / (numPoints - 1)) * 2;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = goldenAngle * i;
      spherePoints.push({ x: Math.cos(theta) * r, y, z: Math.sin(theta) * r });
    }

    // Build neighbor edges for a clean wireframe mesh
    const edges: Array<[number, number]> = [];
    for (let i = 0; i < numPoints; i++) {
      for (let j = i + 1; j < numPoints; j++) {
        const a = spherePoints[i];
        const b = spherePoints[j];
        const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
        if (d < 0.34) edges.push([i, j]);
      }
    }

    // 3 orbital defense rings
    const rings = [
      {
        radius: 1.32,
        tiltX: 1.05,
        tiltZ: 0.25,
        speed: 0.65,
        color: "rgba(63,193,209,",
        pulses: 3,
      },
      {
        radius: 1.54,
        tiltX: -0.78,
        tiltZ: 0.9,
        speed: -0.48,
        color: "rgba(66,133,244,",
        pulses: 2,
      },
      {
        radius: 1.72,
        tiltX: 0.42,
        tiltZ: -0.65,
        speed: 0.35,
        color: "rgba(0,245,160,",
        pulses: 2,
      },
    ];

    let w = 0;
    let h = 0;
    let raf = 0;
    const targetMouse = { x: 0, y: 0 };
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

    const onMouseMove = (e: MouseEvent) => {
      const nx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      const ny = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
      targetMouse.x = nx;
      targetMouse.y = ny;
    };

    resize();
    const ro = new ResizeObserver(resize);
    if (canvas.parentElement) ro.observe(canvas.parentElement);
    window.addEventListener("mousemove", onMouseMove, { passive: true });

    const project = (v: Vec3, cx: number, cy: number, radiusPx: number) => {
      const fov = 4.2;
      const scale = fov / (fov - v.z);
      return {
        x: cx + v.x * radiusPx * scale,
        y: cy + v.y * radiusPx * scale,
        z: v.z,
        scale,
      };
    };

    const render = (now: number) => {
      const t = reduced ? 0.8 : now * 0.001;
      // Smooth responsive mouse lerp
      mouse.x += (targetMouse.x - mouse.x) * 0.24;
      mouse.y += (targetMouse.y - mouse.y) * 0.24;

      ctx.clearRect(0, 0, w, h);

      const cx = w * 0.5;
      const cy = fullPage ? h * 0.44 : Math.min(h * 0.47, 350);
      const baseRadius = fullPage
        ? Math.min(w * 0.24, h * 0.34, 290)
        : Math.min(w * 0.27, 250);

      // 1. Subtle 3D Perspective Floor Grid
      const horizonY = cy + baseRadius * 0.92;
      const gridRows = 7;
      const gridCols = 14;
      ctx.save();
      for (let r = 0; r <= gridRows; r++) {
        const p = r / gridRows;
        const y = horizonY + p * p * (h - horizonY + 80);
        const alpha = (1 - p) * 0.14;
        ctx.strokeStyle = `rgba(63,193,209,${alpha.toFixed(3)})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }
      for (let c = -gridCols; c <= gridCols; c++) {
        const spread = c / gridCols;
        const topX = cx + spread * w * 0.22 + mouse.x * -18;
        const botX = cx + spread * w * 1.15 + mouse.x * 26;
        ctx.strokeStyle = "rgba(66,133,244,0.09)";
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(topX, horizonY);
        ctx.lineTo(botX, h + 40);
        ctx.stroke();
      }
      ctx.restore();

      // 2. Central glowing core aura
      const coreGrad = ctx.createRadialGradient(
        cx,
        cy,
        baseRadius * 0.08,
        cx,
        cy,
        baseRadius * 1.4,
      );
      coreGrad.addColorStop(0, "rgba(63,193,209,0.22)");
      coreGrad.addColorStop(0.35, "rgba(66,133,244,0.12)");
      coreGrad.addColorStop(0.68, "rgba(0,245,160,0.05)");
      coreGrad.addColorStop(1, "rgba(13,16,19,0)");
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, baseRadius * 1.4, 0, Math.PI * 2);
      ctx.fill();

      // Transform sphere points
      const rotY = t * 0.28 + mouse.x * 0.45;
      const rotX = 0.24 + Math.sin(t * 0.35) * 0.1 + mouse.y * 0.28;
      const projected = spherePoints.map((pt) => {
        const v = rotateX(rotateY(pt, rotY), rotX);
        return project(v, cx, cy, baseRadius);
      });

      // 3. Draw Sphere Wireframe Mesh (depth-faded)
      for (const [i, j] of edges) {
        const a = projected[i];
        const b = projected[j];
        const depth = ((a.z + b.z) * 0.5 + 1) * 0.5; // 0 back -> 1 front
        if (depth < 0.15) continue;
        const alpha = 0.06 + depth * 0.24;
        ctx.strokeStyle =
          depth > 0.65
            ? `rgba(63,193,209,${alpha.toFixed(3)})`
            : `rgba(66,133,244,${(alpha * 0.78).toFixed(3)})`;
        ctx.lineWidth = 0.65 + depth * 0.55;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      // 4. Draw Sphere Nodes (sorted by z for proper 3D occlusion)
      const sorted = projected
        .map((p, i) => ({ p, i }))
        .sort((a, b) => a.p.z - b.p.z);

      for (const { p, i } of sorted) {
        const depth = (p.z + 1) * 0.5;
        const size = (1.1 + depth * 2.1) * p.scale;
        const alpha = 0.14 + depth * 0.78;
        const isMint = i % 9 === 0;
        ctx.fillStyle = isMint
          ? `rgba(0,245,160,${alpha.toFixed(3)})`
          : depth > 0.55
            ? `rgba(103,232,249,${alpha.toFixed(3)})`
            : `rgba(96,165,250,${(alpha * 0.7).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fill();
      }

      // 5. Draw 3D Orbital Defense Rings + Glowing Data Packets
      const segs = 80;
      for (const ring of rings) {
        const pts: ReturnType<typeof project>[] = [];
        for (let s = 0; s <= segs; s++) {
          const ang = (s / segs) * Math.PI * 2;
          let v: Vec3 = {
            x: Math.cos(ang) * ring.radius,
            y: 0,
            z: Math.sin(ang) * ring.radius,
          };
          v = rotateX(v, ring.tiltX + mouse.y * 0.22);
          v = rotateZ(v, ring.tiltZ);
          v = rotateY(v, t * ring.speed * 0.25 + mouse.x * 0.35);
          pts.push(project(v, cx, cy, baseRadius));
        }

        // Draw ring segments with depth opacity
        for (let s = 0; s < segs; s++) {
          const a = pts[s];
          const b = pts[s + 1];
          const depth = ((a.z + b.z) * 0.5 + ring.radius) / (ring.radius * 2);
          const alpha = 0.08 + depth * 0.34;
          ctx.strokeStyle = `${ring.color}${alpha.toFixed(3)})`;
          ctx.lineWidth = 0.8 + depth * 0.9;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }

        // Orbiting luminous packets along the ring
        for (let k = 0; k < ring.pulses; k++) {
          const pAng = t * ring.speed + (k * Math.PI * 2) / ring.pulses;
          let v: Vec3 = {
            x: Math.cos(pAng) * ring.radius,
            y: 0,
            z: Math.sin(pAng) * ring.radius,
          };
          v = rotateX(v, ring.tiltX + mouse.y * 0.22);
          v = rotateZ(v, ring.tiltZ);
          v = rotateY(v, t * ring.speed * 0.25 + mouse.x * 0.35);
          const pr = project(v, cx, cy, baseRadius);
          const depth = (pr.z + ring.radius) / (ring.radius * 2);

          const glow = ctx.createRadialGradient(
            pr.x,
            pr.y,
            0,
            pr.x,
            pr.y,
            12 * pr.scale,
          );
          glow.addColorStop(
            0,
            `${ring.color}${Math.min(1, 0.55 + depth * 0.45).toFixed(2)})`,
          );
          glow.addColorStop(1, `${ring.color}0)`);
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(pr.x, pr.y, 12 * pr.scale, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(pr.x, pr.y, 2.2 * pr.scale, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (!reduced) {
        raf = requestAnimationFrame(render);
      }
    };

    raf = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("mousemove", onMouseMove);
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      className={
        fullPage
          ? "pointer-events-none fixed inset-0 z-0 overflow-hidden"
          : "pointer-events-none absolute inset-x-0 -top-8 h-[740px] overflow-hidden sm:h-[820px]"
      }
    >
      <canvas
        ref={canvasRef}
        className="h-full w-full"
        style={{
          opacity: fullPage ? 0.85 : 1,
          maskImage: fullPage
            ? "radial-gradient(ellipse 95% 90% at 50% 45%, black 35%, transparent 100%)"
            : "radial-gradient(ellipse 88% 82% at 50% 48%, black 42%, transparent 98%)",
          WebkitMaskImage: fullPage
            ? "radial-gradient(ellipse 95% 90% at 50% 45%, black 35%, transparent 100%)"
            : "radial-gradient(ellipse 88% 82% at 50% 48%, black 42%, transparent 98%)",
        }}
      />
    </div>
  );
}
