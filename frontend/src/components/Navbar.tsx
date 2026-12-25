// frontend/src/components/Navbar.tsx
// ==================================================================
// FALVEX - Navigation (Command Rail)
// Signal Room edition: numbered sections, hairline rail, live status,
// keyboard-first command palette. All routes/permissions unchanged.
// ==================================================================

import { useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ChevronLeft,
  ChevronRight,
  LogOut,
  Menu,
  Search,
  X,
} from "lucide-react";

import { FalvexLogo } from "./FalvexLogo";
import NotificationBell from "./NotificationBell";
import LanguageSwitcher from "./LanguageSwitcher";
import { NAV_GROUPS, openCommandPalette } from "../router/navConfig";
import {
  useAuthStore,
  selectCurrentUser,
  selectCurrentOrganization,
  selectHasPermission,
} from "../store/authStore";
import { cn } from "../utils/format";

// ==================================================================
// Component
// ==================================================================

export default function Navbar() {
  const navigate = useNavigate();
  const { t } = useTranslation("nav");

  const user = useAuthStore(selectCurrentUser);
  const organization = useAuthStore(selectCurrentOrganization);
  const logout = useAuthStore((s) => s.logout);
  const canViewTeam = useAuthStore(selectHasPermission("team:view"));
  const canViewBehavior = useAuthStore(selectHasPermission("behavior:view"));
  const canViewReports = useAuthStore(selectHasPermission("reports:view"));

  const userName = user?.fullName ?? t("user.fallback");
  const profileInitials = (user?.fullName ?? "User")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const handleLogout = () => {
    logout();
    navigate("/login", { replace: true });
  };

  const sidebarWidth = collapsed ? "w-[78px]" : "w-[268px]";

  const canSee = (permission?: string) => {
    if (permission === "behavior:view") return canViewBehavior;
    if (permission === "team:view") return canViewTeam;
    if (permission === "reports:view") return canViewReports;
    return true;
  };

  // ----------------------------------------------------------------
  // Shared nav list
  // ----------------------------------------------------------------

  const NavContent = ({ onNavigate }: { onNavigate?: () => void }) => (
    <div className="flex h-full flex-col">
      {/* Logo + live status */}
      <div
        className={cn(
          "relative flex h-[76px] shrink-0 items-center border-b border-white/8",
          collapsed ? "justify-center px-2" : "gap-3 px-5",
        )}
      >
        <FalvexLogo size={collapsed ? 28 : 30} />
        {!collapsed && (
          <div className="min-w-0 flex-1">
            <p
              className="truncate font-display text-[18px] font-medium tracking-tight text-white"
              dir="ltr"
            >
              FAL<span className="text-signal-400">VEX</span>
            </p>
          </div>
        )}
        <NotificationBell
          className={collapsed ? "absolute end-1 top-1" : "ms-auto"}
        />
      </div>

      {/* Command trigger */}
      <div
        className={cn(
          "shrink-0 border-b border-white/6",
          collapsed ? "p-2" : "p-3",
        )}
      >
        <button
          type="button"
          onClick={() => {
            onNavigate?.();
            openCommandPalette();
          }}
          title={t("command.open")}
          className={cn(
            "group flex w-full items-center rounded-xl border border-white/10 bg-white/[0.03] text-slate-400 transition hover:border-white/20 hover:bg-white/[0.06] hover:text-white",
            collapsed ? "h-9 justify-center" : "gap-2.5 px-3 py-2.5",
          )}
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-signal-400/80" />
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1 truncate text-start text-[12px]">
                {t("command.open")}
              </span>
              <kbd className="rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9px] text-slate-400">
                ⌘K
              </kbd>
            </>
          )}
        </button>
      </div>

      {/* Groups */}
      <nav className="flex-1 overflow-y-auto px-2.5 py-4 scrollbar-thin">
        <div className="space-y-5">
          {NAV_GROUPS.map((group) => {
            const visibleItems = group.items.filter((item) =>
              canSee(item.permission),
            );
            if (visibleItems.length === 0) return null;

            return (
              <div key={group.titleKey}>
                {!collapsed ? (
                  <p className="mb-2 px-3 font-mono text-[9px] font-medium uppercase tracking-[0.18em] text-slate-600">
                    {String(t(`groups.${group.titleKey}` as never))}
                  </p>
                ) : (
                  <div className="mx-auto mb-2 h-px w-6 bg-white/8" />
                )}

                <ul className="space-y-0.5">
                  {visibleItems.map((item) => {
                    const Icon = item.icon;
                    const label = String(
                      t(`items.${item.labelKey}` as never, item.labelKey),
                    );
                    return (
                      <li key={item.path}>
                        <NavLink
                          to={item.path}
                          onClick={onNavigate}
                          title={collapsed ? label : undefined}
                          className={({ isActive }) =>
                            cn(
                              "group relative flex items-center gap-3 rounded-xl py-2 text-[12.5px] font-medium transition-all duration-200",
                              collapsed ? "justify-center px-2" : "px-3",
                              isActive
                                ? "bg-signal-500/[0.14] text-white"
                                : "text-slate-400 hover:bg-white/[0.05] hover:text-white",
                            )
                          }
                        >
                          {({ isActive }) => (
                            <>
                              {isActive && (
                                <span className="absolute start-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full bg-signal-400" />
                              )}
                              <Icon
                                className={cn(
                                  "h-4 w-4 shrink-0 transition-colors",
                                  isActive
                                    ? "text-signal-300"
                                    : "text-slate-500 group-hover:text-slate-200",
                                )}
                              />
                              {!collapsed && (
                                <span className="truncate">{label}</span>
                              )}
                            </>
                          )}
                        </NavLink>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      </nav>

      {/* User + Logout */}
      <div className="shrink-0 border-t border-white/8 p-3">
        {!collapsed && <LanguageSwitcher className="mb-2 w-full" />}

        <div
          className={cn(
            "mb-2 flex items-center rounded-xl border border-white/10 bg-white/[0.03] py-2",
            collapsed ? "justify-center px-1" : "gap-2.5 px-2.5",
          )}
          title={collapsed ? userName : undefined}
        >
          <div className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/15 bg-white/[0.05] font-mono text-[11px] font-semibold text-signal-300">
            {profileInitials || "U"}
            <span className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full border-2 border-ink-950 bg-emerald-400" />
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <p
                dir="auto"
                className="truncate text-[12px] font-semibold text-white"
              >
                {userName}
              </p>
              <p dir="auto" className="truncate text-[10px] text-slate-500">
                {organization?.name ?? t("user.organizationFallback")}
              </p>
            </div>
          )}
          {!collapsed && user?.role && (
            <span className="shrink-0 rounded-full border border-white/12 px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-wider text-slate-400">
              {user.role}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={handleLogout}
          title={collapsed ? t("signOut") : undefined}
          className={cn(
            "flex w-full items-center gap-3 rounded-xl py-2 text-[12px] font-medium text-slate-500 transition-all duration-200 hover:bg-rose-500/15 hover:text-rose-300",
            collapsed ? "justify-center px-2" : "px-3",
          )}
        >
          <LogOut className="h-4 w-4 shrink-0 rtl:rotate-180" />
          {!collapsed && <span>{t("signOut")}</span>}
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* ============================================================ */}
      {/* Desktop Sidebar                                              */}
      {/* ============================================================ */}
      <aside
        className={cn(
          "fixed start-0 top-0 z-40 hidden h-screen border-e border-white/8 bg-ink-950/95 backdrop-blur-xl transition-all duration-300 ease-out lg:flex lg:flex-col",
          sidebarWidth,
        )}
      >
        <NavContent />

        {/* Collapse toggle */}
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="absolute -end-3 top-[88px] z-50 flex h-6 w-6 items-center justify-center rounded-full border border-white/15 bg-ink-800 text-slate-400 shadow-lg transition hover:border-signal-400/60 hover:text-signal-300"
        >
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" />
          ) : (
            <ChevronLeft className="h-3.5 w-3.5 rtl:rotate-180" />
          )}
        </button>
      </aside>

      {/* Spacer for desktop content */}
      <div
        className={cn(
          "hidden shrink-0 transition-all duration-300 lg:block",
          sidebarWidth,
        )}
      />

      {/* ============================================================ */}
      {/* Mobile Top Bar                                               */}
      {/* ============================================================ */}
      <div className="fixed inset-x-0 top-0 z-40 flex h-14 items-center justify-between border-b border-white/8 bg-ink-950/95 px-4 backdrop-blur-xl lg:hidden">
        <div className="flex items-center gap-2.5">
          <FalvexLogo size={26} />
          <span className="text-sm font-bold text-white" dir="ltr">
            FAL<span className="text-signal-400">VEX</span>
          </span>
          <span className="ms-1 hidden items-center gap-1 font-mono text-[8px] uppercase tracking-widest text-slate-600 sm:flex">
            <span className="h-1 w-1 rounded-full bg-signal-400" />
            ops
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={openCommandPalette}
            aria-label={t("command.open")}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-white/12 text-slate-300 transition hover:border-signal-400/50 hover:bg-signal-400/[0.1] hover:text-signal-200"
          >
            <Search className="h-4 w-4" />
          </button>
          <NotificationBell />
          <button
            type="button"
            onClick={() => setMobileOpen(true)}
            aria-label={t("landing.menu")}
            className="flex h-9 w-9 items-center justify-center rounded-full border border-white/12 text-slate-300 transition hover:bg-white/5"
          >
            <Menu className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 bg-black/70 backdrop-blur-sm"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="absolute start-0 top-0 flex h-full w-[286px] flex-col border-e border-white/8 bg-ink-950 shadow-2xl">
            <div className="flex h-14 items-center justify-between border-b border-white/8 px-4">
              <div className="flex items-center gap-2.5">
                <FalvexLogo size={26} />
                <span className="text-sm font-bold text-white" dir="ltr">
                  FAL<span className="text-signal-400">VEX</span>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileOpen(false)}
                className="flex h-8 w-8 items-center justify-center text-slate-400 hover:bg-white/5 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              <NavContent onNavigate={() => setMobileOpen(false)} />
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
