// frontend/src/components/CommandPalette.tsx
// ==================================================================
// FALVEX - Command Palette (⌘K / Ctrl+K)
// تنقل سريع بين كل وحدات المنصة من غير ما تسيب الكيبورد.
// كل الروابط بتعدي على نفس الـ ProtectedRoute والصلاحيات.
// ==================================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { CornerDownLeft, Search, X } from "lucide-react";

import { COMMAND_EVENT, NAV_GROUPS, type NavItem } from "../router/navConfig";
import { useAuthStore, selectHasPermission } from "../store/authStore";
import { cn } from "../utils/format";

type PaletteItem = NavItem & { groupKey: string };

export default function CommandPalette() {
  const navigate = useNavigate();
  const { t } = useTranslation("nav");

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const canBehavior = useAuthStore(selectHasPermission("behavior:view"));
  const canTeam = useAuthStore(selectHasPermission("team:view"));
  const canReports = useAuthStore(selectHasPermission("reports:view"));

  const items = useMemo<PaletteItem[]>(
    () =>
      NAV_GROUPS.flatMap((group) =>
        group.items
          .filter((item) => {
            if (item.permission === "behavior:view") return canBehavior;
            if (item.permission === "team:view") return canTeam;
            if (item.permission === "reports:view") return canReports;
            return true;
          })
          .map((item) => ({ ...item, groupKey: group.titleKey })),
      ),
    [canBehavior, canTeam, canReports],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const label = String(t(`items.${item.labelKey}` as never)).toLowerCase();
      const group = String(t(`groups.${item.groupKey}` as never)).toLowerCase();
      return label.includes(q) || group.includes(q) || item.path.includes(q);
    });
  }, [items, query, t]);

  // ---- open / close -------------------------------------------------
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((v) => !v);
      }
      if (event.key === "Escape") setOpen(false);
    };
    const onOpenEvent = () => setOpen(true);

    window.addEventListener("keydown", onKey);
    window.addEventListener(COMMAND_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(COMMAND_EVENT, onOpenEvent);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      // التركيز بعد ما العنصر يترسم
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  if (!open) return null;

  const go = (item: PaletteItem) => {
    setOpen(false);
    navigate(item.path);
  };

  const onInputKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((i) =>
        filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
      );
    }
    if (event.key === "Enter" && filtered[active]) {
      event.preventDefault();
      go(filtered[active]);
    }
  };

  return (
    <div
      dir="ltr"
      className="fixed inset-0 z-90 flex items-start justify-center px-4 pt-[12vh] sm:pt-[16vh]"
    >
      <div
        className="falvex-anim-fade-in absolute inset-0 bg-black/75 backdrop-blur-md"
        onClick={() => setOpen(false)}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("command.open")}
        className="falvex-anim-scale-in falvex-panel relative w-full max-w-2xl overflow-hidden rounded-xl"
      >
        <div className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-blue-500 via-indigo-500 to-signal-400" />

        {/* Search */}
        <div className="flex items-center gap-3 border-b border-white/8 px-4 py-3.5">
          <Search className="h-4 w-4 shrink-0 text-signal-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKey}
            placeholder={t("command.placeholder")}
            className="h-7 min-w-0 flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 outline-none"
          />
          <kbd className="hidden rounded-sm border border-white/10 bg-white/4 px-1.5 py-0.5 font-mono text-[10px] text-slate-400 sm:block">
            ESC
          </kbd>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-sm p-1 text-slate-500 transition hover:bg-white/5 hover:text-white sm:hidden"
            aria-label={t("command.close")}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Results */}
        <div className="max-h-[52vh] overflow-y-auto p-2 scrollbar-thin">
          {filtered.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <p className="font-mono text-xs uppercase tracking-[0.18em] text-slate-500">
                {t("command.empty")}
              </p>
              <p className="mt-2 text-xs text-slate-600">“{query}”</p>
            </div>
          ) : (
            <ul className="space-y-0.5">
              {filtered.map((item, index) => {
                const Icon = item.icon;
                const isActive = index === active;
                return (
                  <li key={item.path}>
                    <button
                      type="button"
                      onMouseEnter={() => setActive(index)}
                      onClick={() => go(item)}
                      className={cn(
                        "group flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-start transition-colors",
                        isActive
                          ? "bg-signal-400/[0.12] text-white"
                          : "text-slate-300 hover:bg-white/[0.05]",
                      )}
                    >
                      <span
                        className={cn(
                          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
                          isActive
                            ? "border-signal-400/30 bg-signal-400/10 text-signal-300"
                            : "border-white/10 bg-white/[0.04] text-slate-500",
                        )}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </span>

                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">
                          {String(t(`items.${item.labelKey}` as never))}
                        </span>
                        <span className="block truncate font-mono text-[10px] uppercase tracking-[0.14em] text-slate-600">
                          {String(t(`groups.${item.groupKey}` as never))} ·{" "}
                          {item.path}
                        </span>
                      </span>

                      {isActive && (
                        <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-signal-400" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Legend */}
        <div className="flex items-center justify-between border-t border-white/8 bg-black/25 px-4 py-2.5">
          <div className="flex items-center gap-4 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-600">
            <span className="flex items-center gap-1.5">
              <kbd className="rounded-sm border border-white/10 px-1 py-0.5">
                ↑↓
              </kbd>
              {t("command.navigate")}
            </span>
            <span className="flex items-center gap-1.5">
              <kbd className="rounded-sm border border-white/10 px-1 py-0.5">
                ↵
              </kbd>
              {t("command.open")}
            </span>
          </div>
          <span className="font-mono text-[10px] tracking-[0.16em] text-signal-400/60">
            FALVEX // COMMAND
          </span>
        </div>
      </div>
    </div>
  );
}
