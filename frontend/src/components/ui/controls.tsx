// frontend/src/components/ui/controls.tsx
// الأزرار وحقول الإدخال — "Signal Room" edition

import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from "react";
import { Loader2 } from "lucide-react";

import { cn } from "../../utils/format";
import type { IconType } from "./tones";

// ==================================================================
// Button
// ==================================================================

type ButtonVariant = "primary" | "outline" | "ghost" | "danger" | "success";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "border border-signal-400/40 bg-signal-400 text-white shadow-[0_8px_24px_-14px_rgba(14,116,144,0.9)] hover:border-signal-400 hover:bg-signal-500",
  outline:
    "border border-white/15 bg-white/[0.03] text-slate-200 hover:border-white/25 hover:bg-white/[0.07] hover:text-white",
  ghost: "text-slate-400 hover:bg-white/[0.05] hover:text-white",
  danger:
    "border border-rose-500/35 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20 hover:text-rose-200",
  success:
    "border border-emerald-400/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 hover:text-emerald-200",
};

export function Button({
  variant = "outline",
  size = "md",
  loading = false,
  icon: Icon,
  children,
  className,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: "sm" | "md";
  loading?: boolean;
  icon?: IconType;
}) {
  return (
    <button
      type="button"
      disabled={disabled || loading}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-full font-semibold tracking-tight transition-all duration-200 active:translate-y-px",
        "disabled:cursor-not-allowed disabled:opacity-45",
        size === "sm" ? "px-3 py-1.5 text-[11px]" : "px-4 py-2.5 text-[13px]",
        BUTTON_VARIANTS[variant],
        className,
      )}
      {...rest}
    >
      {loading ? (
        <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        Icon && <Icon className={size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4"} />
      )}
      {children}
    </button>
  );
}

// ==================================================================
// Form controls
// ==================================================================

const CONTROL_BASE =
  "w-full rounded-xl border bg-ink-800 text-sm text-white placeholder:text-slate-500 outline-none " +
  "focus:border-signal-400/70 focus:ring-2 focus:ring-signal-400/20 disabled:opacity-50";

function controlBorder(hasError: boolean) {
  return hasError
    ? "border-rose-500/60"
    : "border-white/10 hover:border-white/20";
}

export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string | undefined;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
        {label}
      </label>
      {children}
      {error ? (
        <p dir="auto" className="text-xs text-rose-400">
          {error}
        </p>
      ) : (
        hint && <p className="text-[11px] text-slate-600">{hint}</p>
      )}
    </div>
  );
}

export function TextInput({
  icon: Icon,
  invalid = false,
  className,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & {
  icon?: IconType;
  invalid?: boolean;
}) {
  return (
    <div className="relative">
      {Icon && (
        <Icon className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
      )}
      <input
        className={cn(
          CONTROL_BASE,
          controlBorder(invalid),
          "py-2.5 pe-4",
          Icon ? "ps-10" : "ps-4",
          className,
        )}
        {...rest}
      />
    </div>
  );
}

export function SelectInput({
  invalid = false,
  className,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { invalid?: boolean }) {
  return (
    <select
      className={cn(
        CONTROL_BASE,
        controlBorder(invalid),
        "cursor-pointer px-3.5 py-2.5",
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function TextArea({
  invalid = false,
  className,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }) {
  return (
    <textarea
      className={cn(
        CONTROL_BASE,
        controlBorder(invalid),
        "resize-none px-4 py-2.5",
        className,
      )}
      {...rest}
    />
  );
}

export function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-6 w-11 shrink-0 rounded-full border disabled:cursor-not-allowed disabled:opacity-50",
        checked
          ? "border-signal-400 bg-signal-400"
          : "border-white/20 bg-transparent",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 h-4.5 w-4.5 rounded-full transition-all duration-200",
          checked ? "start-[22px] bg-ink-950" : "start-0.5 bg-slate-500",
        )}
      />
    </button>
  );
}
