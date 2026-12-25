// frontend/src/utils/devAuthBypass.ts
// ==================================================================
// TEMPORARY DEV-ONLY UI AUTH BYPASS
// ==================================================================
//
// الغرض: معاينة صفحات التطبيق بدون تسجيل دخول أثناء التطوير فقط.
//
// الأمان:
//   1) لازم يكون dev server شغال (import.meta.env.DEV === true).
//   2) لازم VITE_BYPASS_AUTH=true في .env.development (أو أي env للتطوير).
//   3) في أي build للإنتاج (vite build) القيمة دي بتتحول لـ false وقت البناء
//      ومفيش أي bypass بيتحقق — الحماية الأصلية شغالة بالكامل.
//   4) الباك إند والـ JWT والصلاحيات الحقيقية متلمسوش خالص.
//
// عشان تلغي الـ bypass مؤقتاً: خلي VITE_BYPASS_AUTH=false أو امسح الملف
// frontend/.env.development.
// ==================================================================

export const DEV_BYPASS_AUTH: boolean =
  import.meta.env.DEV && import.meta.env.VITE_BYPASS_AUTH === "true";
