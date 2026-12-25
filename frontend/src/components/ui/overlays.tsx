// frontend/src/components/ui/overlays.tsx
// Modal (مركزي) و Drawer (جانبي)

import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "../../utils/format";
import { TONE_ICON, type IconType, type Tone } from "./tones";

// ==================================================================
// Modal (مركزي) + Drawer (جانبي)
// بيقفل بـ Escape أو الضغط على الخلفية، وبيمنع سكرول الصفحة وهو مفتوح
// ------------------------------------------------------------------
// التعديل: الـ Modal بقى flex column بارتفاع أقصى = ارتفاع الشاشة،
//   - الهيدر ثابت فوق (shrink-0)
//   - الجسم (children) هو اللي بيعمل scroll (min-h-0 + overflow-y-auto)
//   - الفوتر ثابت تحت (shrink-0)
// فمهما كان المحتوى طويل، الصفحة كلها بتبان ومفيش حاجة بتتقص من فوق.
// ==================================================================

function useOverlayBehavior(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);
}

export function Modal({
  open,
  onClose,
  title,
  description,
  icon: Icon,
  tone = "cyan",
  children,
  footer,
  width = "max-w-lg",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  icon?: IconType;
  tone?: Tone;
  children?: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  const { t, i18n } = useTranslation("common");
  useOverlayBehavior(open, onClose);
  if (!open) return null;
  const contentDir = i18n.dir(i18n.language);

  return createPortal(
    <div
      dir="ltr"
      className="fixed inset-0 z-60 flex items-center justify-center overflow-y-auto p-3 sm:p-4"
    >
      <div
        className="falvex-anim-fade-in absolute inset-0 bg-black/65 backdrop-blur-sm"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        dir={contentDir}
        className={cn(
          "falvex-anim-scale-in falvex-panel relative my-auto flex w-full min-h-0 max-h-[calc(100dvh-1.5rem)] flex-col overflow-hidden rounded-xl bg-ink-850 text-slate-100 shadow-2xl shadow-black/80 ring-1 ring-white/10 sm:max-h-[calc(100dvh-2rem)]",
          width,
        )}
      >
        <div className="absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-signal-400/70 to-transparent" />

        {/* الهيدر: ثابت */}
        <div className="flex shrink-0 items-start gap-3 border-b border-white/10 bg-ink-850 p-5 pb-4 sm:p-6 sm:pb-4">
          {Icon && (
            <div
              className={cn(
                "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
                TONE_ICON[tone],
              )}
            >
              <Icon className="h-5 w-5" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h3 className="text-lg font-semibold text-white">{title}</h3>
            {description && (
              <p dir="auto" className="mt-1 text-sm text-slate-400">
                {description}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-white/5 hover:text-white"
            aria-label={t("actions.close", "Close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* الجسم: هو اللي بيعمل scroll */}
        {children && (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain bg-ink-850 px-5 pb-4 pt-4 sm:px-6">
            {children}
          </div>
        )}

        {/* الفوتر: ثابت */}
        {footer && (
          <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-white/10 bg-ink-900 px-5 py-4 sm:flex-row sm:justify-end sm:px-6">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation("common");
  useOverlayBehavior(open, onClose);
  if (!open) return null;
  // الغلاف ثابت LTR (الدراور ملزوق يمين)، لكن المحتوى بيتبع اتجاه اللغة
  const contentDir = i18n.dir(i18n.language);

  return createPortal(
    <div dir="ltr" className="fixed inset-0 z-60">
      <div
        className="falvex-anim-fade-in absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />
      <aside className="falvex-anim-drawer absolute right-0 top-0 flex h-dvh w-full max-w-xl flex-col border-l border-signal-400/15 bg-ink-900 shadow-2xl shadow-black/70">
        <div
          dir={contentDir}
          className="flex shrink-0 items-start justify-between gap-3 border-b border-white/6 px-5 py-5 sm:px-6"
        >
          <div className="min-w-0">
            <h3 className="truncate text-lg font-semibold text-white">
              {title}
            </h3>
            {subtitle && (
              <div className="mt-1 text-xs text-slate-500">{subtitle}</div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-white/5 hover:text-white"
            aria-label={t("actions.close", "Close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div
          dir={contentDir}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6"
        >
          {children}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
