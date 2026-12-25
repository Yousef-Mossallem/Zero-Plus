// frontend/src/components/ProtectedRoute.tsx
// ==================================================================
// FALVEX - Protected Route
// بيحمي أي صفحة محتاجة تسجيل دخول
//
// BYPASS_AUTH:
//   - من .env: VITE_BYPASS_AUTH=true  → تخطي تسجيل الدخول (تطوير فقط)
//   - غير مضبوط أو false             → الحماية الأصلية
// ==================================================================

import { useEffect } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Loader2, Shield } from "lucide-react";

import {
  useAuthStore,
  selectIsAuthenticated,
  selectIsInitialized,
  selectIsLoading,
} from "../store/authStore";
import { DEV_BYPASS_AUTH } from "../utils/devAuthBypass";

// ==================================================================
// وضع التطوير — لا تفعّله في الإنتاج
// (import.meta.env.DEV = false في أي build، فالـ bypass بيتشال وقت البناء)
// ==================================================================

const BYPASS_AUTH = DEV_BYPASS_AUTH;

// ==================================================================
// Props
// ==================================================================

interface ProtectedRouteProps {
  children: React.ReactNode;
}

// ==================================================================
// Component
// ==================================================================

export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const location = useLocation();

  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const isInitialized = useAuthStore(selectIsInitialized);
  const isLoading = useAuthStore(selectIsLoading);
  const initializeAuth = useAuthStore((s) => s.initializeAuth);

  // ----------------------------------------------------------------
  // تأكد إن الـ Session اتحقق منها مرة على الأقل
  // ----------------------------------------------------------------

  useEffect(() => {
    if (!isInitialized) {
      initializeAuth();
    }
  }, [isInitialized, initializeAuth]);

  // ----------------------------------------------------------------
  // لسه بيتحقق من الـ Token
  // ----------------------------------------------------------------

  if (!BYPASS_AUTH && (!isInitialized || isLoading)) {
    return (
      <div className="relative flex min-h-screen w-full items-center justify-center overflow-hidden bg-[#0D1013]">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,var(--tw-gradient-stops))] from-[#0D1013] via-[#0D1013] to-[#040705]" />
        <div className="pointer-events-none absolute -left-40 top-1/4 h-80 w-[320px] rounded-full bg-cyan-500/10 blur-[100px]" />
        <div className="pointer-events-none absolute -right-40 bottom-1/4 h-70 w-70 rounded-full bg-indigo-600/10 blur-[90px]" />

        <div className="relative z-10 flex flex-col items-center gap-5">
          <div className="flex h-14 w-14 items-center justify-center border border-signal-400/30 bg-signal-400/[0.08] shadow-[0_0_30px_-10px_rgba(14,116,144,0.5)]">
            <Shield className="h-7 w-7 text-signal-300" strokeWidth={2.2} />
          </div>

          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-5 w-5 animate-spin text-signal-400" />
            <p className="text-sm text-slate-400">Verifying session...</p>
          </div>
        </div>
      </div>
    );
  }

  // ----------------------------------------------------------------
  // مش مسجل دخول → Login
  // (BYPASS_AUTH=true يتخطى الخطوة دي)
  // ----------------------------------------------------------------

  if (!BYPASS_AUTH && !isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }

  // ----------------------------------------------------------------
  // مسجل دخول (أو bypass) → الصفحة المطلوبة
  // ----------------------------------------------------------------

  return <>{children}</>;
}
