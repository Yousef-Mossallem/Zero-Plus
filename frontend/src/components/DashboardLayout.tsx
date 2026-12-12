// frontend/src/components/DashboardLayout.tsx
// ==================================================================
// Zero Plus - Dashboard Layout Wrapper
//
// بيلف كل الصفحات المحمية (Protected Pages) فقط.
// بيعرض الـ Navbar (السايد بار) + المحتوى عبر <Outlet />.
//
// الصفحات العامة (Login / Signup / AcceptInvite / AddDevice)
// مش بتستخدمه، فمفيش Navbar بيظهر عليها.
// ==================================================================

import { Outlet } from 'react-router-dom'
import Navbar from './Navbar'

export default function DashboardLayout() {
  return (
    <div className="relative flex min-h-screen w-full text-white">
      {/* توهجات خلفية ثابتة */}
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
        <div className="absolute -start-40 top-1/4 h-105 w-105 rounded-full bg-cyan-500/8 blur-[120px]" />
        <div className="absolute -end-40 bottom-1/4 h-95 w-95 rounded-full bg-indigo-600/10 blur-[110px]" />
      </div>

      {/* السايد بار — بيرجع Fragment: (fixed aside) + (spacer div) + (mobile bar) */}
      <Navbar />

      {/* محتوى الصفحة (flex-1 عشان تاخد المساحة المتبقية بجانب الـ spacer) */}
      <Outlet />
    </div>
  )
}
