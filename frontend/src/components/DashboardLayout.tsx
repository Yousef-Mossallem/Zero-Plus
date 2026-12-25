// frontend/src/components/DashboardLayout.tsx
// ==================================================================
// FALVEX - Dashboard Layout Wrapper
// بيلف كل الصفحات المحمية فقط: Command Rail + المحتوى + لوحة الأوامر.
// ==================================================================

import { Outlet, useLocation } from "react-router-dom";
import Navbar from "./Navbar";
import CommandPalette from "./CommandPalette";
import AssistantWidget from "./AssistantWidget";
import GeminiAura from "../pages/landing/GeminiAura";

export default function DashboardLayout() {
  const { pathname } = useLocation();

  return (
    <div className="relative flex min-h-screen w-full text-white">
      {/* خلفية Gemini خفيفة ونظيفة لبقية صفحات التطبيق */}
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden opacity-75">
        <GeminiAura subtle />
      </div>

      {/* السايد بار */}
      <Navbar />

      {/* محتوى الصفحة — يظهر بحركة خفيفة عند تغيير المسار */}
      <div key={pathname} className="falvex-anim-fade-in min-w-0 flex-1">
        <Outlet />
      </div>

      {/* ⌘K — تنقل سريع */}
      <CommandPalette />

      {/* المساعد الذكي العام — متاح في كل صفحات الداشبورد حسب الصلاحية */}
      <AssistantWidget />
    </div>
  );
}
