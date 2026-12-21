// frontend/src/router/paths.ts
// الصفحة الافتراضية جوه التطبيق: الإشعارات، مش اللاندنج ومش السياسات.

export const HOME_PATH = "/notifications";

// true = الصفحات المحمية تتفتح من غير جلسة.
// رجّعه false لما تسجيل الدخول يبقى مطلوب تاني.
export const BYPASS_AUTH = false;

// صفحات اللاندينج بتاخد اللغة في أول الرابط: /ar /en /de
export type LandingPage = "" | "about" | "contact" | "legal";

/** landingPath('de', 'about') → /de/about  |  landingPath('ar') → /ar */
export const landingPath = (lng: string, page: LandingPage = ""): string =>
  `/${lng}${page ? `/${page}` : ""}`;

/** مسار صفحة إضافة جهاز عبر QR (راوت عام) */
export const addDevicePath = (token: string): string => `/add-device/${token}`;

/** مسار صفحة قبول دعوة الفريق (راوت عام) */
export const acceptInvitePath = (token: string): string =>
  `/accept-invite/${token}`;

/** مسار صفحة إدارة الفريق (محمية) */
export const TEAM_PATH = "/team";
