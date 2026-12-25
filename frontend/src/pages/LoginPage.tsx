// frontend/src/pages/LoginPage.tsx
// ==================================================================
// FALVEX - Login Page (WebAuthn / Passkeys)
// Professional • Modern • Strong Visual Identity
// ==================================================================
//
// التدفق:
//   1) المستخدم يكتب الإيميل
//   2) login({ email }) → login/start → نافذة البصمة → login/finish
//   3) نجاح → /dashboard
//
// ملاحظة: مفيش باسورد في الدخول الأساسي.
// i18n: كل النصوص جاية من locales (قسم auth + errors)، وفيه زر اختيار لغة.
// ==================================================================

import { useState, useEffect, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Mail,
  ArrowRight,
  AlertCircle,
  Loader2,
  Zap,
  Activity,
  LockKeyhole,
  Fingerprint,
  Info,
} from "lucide-react";
import { useAuthStore } from "../store/authStore";
import type { LoginRequest } from "../services/authService";
import LanguageSwitcher from "../components/LanguageSwitcher";
import { FalvexLogo } from "../components/FalvexLogo";
import GeminiAura from "./landing/GeminiAura";

// ==================================================================
// Constants & Helpers
// ==================================================================

/** نفس قيود emailSchema في الباك */
const EMAIL_MIN_LENGTH = 5;
const EMAIL_MAX_LENGTH = 255;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** أكواد أخطاء التحقق: بتتترجم وقت العرض من errors.json → validation.email.* */
type EmailErrorCode = "required" | "tooShort" | "tooLong" | "invalid";

/**
 * هل المتصفح يدعم WebAuthn؟
 * لو لأ، مش هنقدر نعمل login أصلًا.
 */
function isPasskeySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials !== "undefined"
  );
}

// ==================================================================
// Component
// ==================================================================

export default function LoginPage() {
  const navigate = useNavigate();

  // الأقسام: auth للصفحة، errors لرسائل التحقق
  const { t } = useTranslation(["auth", "errors"]);

  const login = useAuthStore((s) => s.login);
  const status = useAuthStore((s) => s.status);
  const error = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);
  const isAuthenticated = useAuthStore((s) => s.status === "authenticated");

  const isLoading = status === "loading";

  // ----------------------------------------------------------------
  // Form State
  // ----------------------------------------------------------------

  const [email, setEmail] = useState("");
  // بنخزن الكود مش الجملة، عشان لو اللغة اتغيرت الرسالة تتترجم فوراً
  const [emailError, setEmailError] = useState<EmailErrorCode | undefined>();
  const [emailTouched, setEmailTouched] = useState(false);
  const [passkeySupported] = useState(isPasskeySupported);

  // ----------------------------------------------------------------
  // Redirect if already authenticated
  // ----------------------------------------------------------------

  useEffect(() => {
    if (isAuthenticated) {
      navigate("/dashboard", { replace: true });
    }
  }, [isAuthenticated, navigate]);

  // مسح الخطأ العام عند الخروج من الصفحة
  useEffect(() => {
    return () => clearError();
  }, [clearError]);

  // ----------------------------------------------------------------
  // Validation
  // ----------------------------------------------------------------

  const validateEmail = (value: string): EmailErrorCode | undefined => {
    const trimmed = value.trim();

    if (!trimmed) return "required";
    if (trimmed.length < EMAIL_MIN_LENGTH) return "tooShort";
    if (trimmed.length > EMAIL_MAX_LENGTH) return "tooLong";
    if (!EMAIL_REGEX.test(trimmed)) return "invalid";

    return undefined;
  };

  // ----------------------------------------------------------------
  // Handlers
  // ----------------------------------------------------------------

  const handleEmailChange = (value: string) => {
    setEmail(value);

    // لو كان فيه خطأ تحقق، نمسحه أول ما المستخدم يبدأ يكتب
    if (emailError) setEmailError(undefined);
    if (error) clearError();
  };

  const handleEmailBlur = () => {
    setEmailTouched(true);
    setEmailError(validateEmail(email));
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (isLoading) return;

    setEmailTouched(true);

    const validationError = validateEmail(email);
    setEmailError(validationError);

    if (validationError) return;

    const payload: LoginRequest = {
      email: email.trim().toLowerCase(),
    };

    const result = await login(payload);

    if (result.success) {
      navigate("/dashboard", { replace: true });
    }
    // لو فشل: الـ error في الـ store بيتعرض تلقائيًا في الكارد
    // والزرار بيفضل شغال عشان المستخدم يعيد المحاولة
  };

  const showEmailError = emailTouched && !!emailError;

  // مميزات الهيرو: المفتاح بيوصف الوظيفة، والنص بييجي من الترجمة
  const features = [
    { icon: Activity, key: "liveTraffic" },
    { icon: LockKeyhole, key: "sessionSecured" },
    { icon: Zap, key: "instantDecisions" },
  ] as const;

  // ----------------------------------------------------------------
  // Render
  // ----------------------------------------------------------------

  return (
    <div className="relative min-h-screen w-full overflow-hidden bg-ink-950 text-white">
      {/* Language Switcher */}
      <LanguageSwitcher className="absolute end-4 top-4 z-30" />

      {/* Background layers */}
      <GeminiAura subtle />
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_60%_50%_at_12%_0%,rgba(14,116,144,0.10),transparent_65%),radial-gradient(ellipse_50%_50%_at_95%_100%,rgba(66,133,244,0.07),transparent_70%)]" />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_0%,rgba(155,114,203,0.10),transparent_55%)]" />
        <div className="absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-signal-400/35 to-transparent" />
      </div>

      <div className="relative z-10 grid min-h-screen lg:grid-cols-[1.08fr_0.92fr]">
        {/* ---------------------------------------------------------- */}
        {/* Branding panel                                            */}
        {/* ---------------------------------------------------------- */}
        <div className="hidden flex-col justify-between border-e border-white/8 p-10 lg:flex xl:p-14">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <FalvexLogo size={36} glow />
              <div>
                <span
                  className="text-lg font-bold tracking-tight text-white"
                  dir="ltr"
                >
                  FAL<span className="text-signal-400">VEX</span>
                </span>
                <p className="font-mono text-[9px] uppercase tracking-[0.24em] text-slate-500">
                  {t("brand.tagline")}
                </p>
              </div>
            </div>
            <span className="flex items-center gap-2 font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
              <span className="h-1.5 w-1.5 bg-signal-400 falvex-signal-blink" />
              secure channel
            </span>
          </div>

          <div className="max-w-xl py-16">
            <div className="mb-7 flex items-center gap-3">
              <span className="flex items-center gap-2 rounded-full border border-signal-400/25 bg-signal-400/[0.08] px-3 py-1">
                <Fingerprint className="h-3.5 w-3.5 text-signal-300" />
                <span className="text-[11px] font-medium text-signal-200">
                  Passwordless access
                </span>
              </span>
            </div>

            <h1 className="text-[46px] font-semibold leading-[1.02] tracking-tight text-white xl:text-[62px]">
              {t("login.hero.titleLine")}
              <span className="mt-2 block bg-linear-to-r from-signal-300 via-signal-400 to-emerald-300 bg-clip-text text-transparent">
                {t("login.hero.titleHighlight")}
              </span>
            </h1>

            <p className="mt-6 max-w-md text-[14px] leading-relaxed text-slate-400">
              {t("login.hero.description")}
            </p>

            <div className="mt-10 border-y border-white/8">
              {features.map(({ icon: Icon, key }, index) => (
                <div
                  key={key}
                  className="flex items-center gap-4 border-b border-white/6 py-3.5 last:border-0"
                >
                  <span className="font-mono text-[9px] text-slate-700">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <Icon className="h-4 w-4 shrink-0 text-signal-400" />
                  <span className="text-[12.5px] text-slate-300">
                    {t(`login.hero.features.${key}`)}
                  </span>
                  <span className="ms-auto font-mono text-[9px] uppercase tracking-[0.14em] text-emerald-400/70">
                    active
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between font-mono text-[9px] uppercase tracking-[0.16em] text-slate-600">
            <span>{t("login.hero.footer")}</span>
            <span className="flex items-center gap-2">
              <span className="h-1 w-1 bg-emerald-400" />
              passkey ready
            </span>
          </div>
        </div>

        {/* ---------------------------------------------------------- */}
        {/* Form panel                                                */}
        {/* ---------------------------------------------------------- */}
        <div className="flex min-h-screen items-center justify-center p-5 sm:p-8">
          <div className="w-full max-w-[430px]">
            {/* Mobile brand */}
            <div className="mb-8 flex items-center justify-between lg:hidden">
              <div className="flex items-center gap-2.5">
                <FalvexLogo size={30} />
                <span className="text-lg font-bold text-white" dir="ltr">
                  FAL<span className="text-signal-400">VEX</span>
                </span>
              </div>
              <span className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
                access terminal
              </span>
            </div>

            <div className="falvex-panel relative overflow-hidden">
              <div className="absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-signal-400/80 to-transparent" />

              {/* Terminal header */}
              <div className="flex items-center justify-between border-b border-white/8 px-6 py-3">
                <span className="flex items-center gap-2 font-mono text-[9px] uppercase tracking-[0.18em] text-slate-500">
                  <span className="h-1.5 w-1.5 bg-signal-400 falvex-signal-blink" />
                  falvex / auth
                </span>
                <span className="font-mono text-[9px] uppercase tracking-[0.18em] text-slate-600">
                  tls 1.3
                </span>
              </div>

              <div className="p-6 sm:p-8">
                <div className="mb-7">
                  <h2 className="text-[26px] font-semibold tracking-tight text-white">
                    {t("login.title")}
                  </h2>
                  <p className="mt-1.5 text-[12.5px] text-slate-400">
                    {t("login.subtitle")}
                  </p>
                </div>

                {/* Unsupported browser */}
                {!passkeySupported && (
                  <div className="mb-6 flex items-start gap-3 border border-amber-500/25 bg-amber-500/[0.08] px-4 py-3 text-[12px] text-amber-300">
                    <Info className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{t("login.unsupported")}</span>
                  </div>
                )}

                {/* Global error */}
                {error && (
                  <div
                    role="alert"
                    className="mb-6 flex items-start gap-3 border border-rose-500/25 bg-rose-500/[0.08] px-4 py-3 text-[12px] text-rose-300"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span dir="auto">{error}</span>
                  </div>
                )}

                <form
                  onSubmit={handleSubmit}
                  className="space-y-5"
                  noValidate
                  aria-busy={isLoading}
                >
                  <div className="space-y-2">
                    <label
                      htmlFor="login-email"
                      className="font-mono text-[10px] font-medium uppercase tracking-[0.16em] text-slate-400"
                    >
                      {t("login.emailLabel")}
                    </label>

                    <div className="relative">
                      <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                      <input
                        id="login-email"
                        type="email"
                        dir="ltr"
                        value={email}
                        onChange={(e) => handleEmailChange(e.target.value)}
                        onBlur={handleEmailBlur}
                        placeholder={t("login.emailPlaceholder")}
                        disabled={isLoading}
                        autoComplete="username webauthn"
                        autoFocus
                        aria-invalid={showEmailError}
                        aria-describedby={
                          showEmailError ? "login-email-error" : undefined
                        }
                        className={`
                          w-full rounded-xl border bg-ink-800 py-3 pl-11 pr-4
                          font-mono text-[12.5px] text-white placeholder:font-sans placeholder:text-slate-600
                          outline-none transition-all duration-200
                          focus:border-signal-400/55 focus:bg-ink-900 focus:ring-1 focus:ring-signal-400/25
                          disabled:opacity-50
                          ${
                            showEmailError
                              ? "border-rose-500/55"
                              : "border-white/10 hover:border-white/20"
                          }
                        `}
                      />
                      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-[9px] uppercase tracking-[0.14em] text-slate-600">
                        @
                      </span>
                    </div>

                    {showEmailError && emailError && (
                      <p
                        id="login-email-error"
                        className="text-[11px] text-rose-400"
                      >
                        {t(`validation.email.${emailError}`, { ns: "errors" })}
                      </p>
                    )}
                  </div>

                  <div className="flex items-start gap-3 border border-white/8 bg-white/[0.02] px-4 py-3">
                    <Fingerprint className="mt-0.5 h-4 w-4 shrink-0 text-signal-400" />
                    <p className="text-[11.5px] leading-relaxed text-slate-400">
                      {t("login.passkeyHint")}
                    </p>
                  </div>

                  <button
                    type="submit"
                    disabled={isLoading || !passkeySupported}
                    className="
                      group relative mt-1 flex w-full items-center justify-center gap-2
                      overflow-hidden rounded-full bg-signal-400 px-6 py-3.5 text-[13px] font-bold text-white
                      shadow-[0_14px_34px_-16px_rgba(14,116,144,0.85)]
                      transition-all duration-300 hover:bg-signal-500
                      active:translate-y-px
                      disabled:cursor-not-allowed disabled:opacity-55
                    "
                  >
                    {isLoading ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t("login.submit.waiting")}
                      </>
                    ) : (
                      <>
                        <Fingerprint className="h-4 w-4" />
                        {t("login.submit.continue")}
                        <ArrowRight className="h-4 w-4 transition-transform duration-300 rtl:rotate-180 ltr:group-hover:translate-x-1 rtl:group-hover:-translate-x-1" />
                      </>
                    )}
                  </button>
                </form>

                <div className="mt-7 border-t border-white/8 pt-5 text-center text-[12px] text-slate-500">
                  <p>
                    {t("login.noAccount")}{" "}
                    <Link
                      to="/signup"
                      className="font-semibold text-signal-400 transition hover:text-signal-300"
                    >
                      {t("login.createOne")}
                    </Link>
                  </p>
                  <p className="mt-2 font-mono text-[9px] uppercase tracking-[0.12em] text-slate-700">
                    {t("login.lostAccess")}
                  </p>
                </div>
              </div>
            </div>

            <p className="mt-5 text-center font-mono text-[9px] uppercase tracking-[0.14em] text-slate-700">
              {t("login.trustNote")}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
