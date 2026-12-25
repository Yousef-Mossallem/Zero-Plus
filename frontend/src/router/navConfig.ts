// frontend/src/router/navConfig.ts
// مصدر واحد لقائمة التنقل — بيستخدمها السايد بار ولوحة الأوامر (⌘K)

import {
  Activity,
  Bell,
  Building2,
  FileText,
  Fingerprint,
  FlaskConical,
  LayoutDashboard,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";

export type NavItem = {
  labelKey: string;
  path: string;
  icon: LucideIcon;
  /** لو موجودة، الرابط يظهر بس لو المستخدم عنده الصلاحية */
  permission?: string;
};

export type NavGroup = {
  titleKey: string;
  items: NavItem[];
};

export const NAV_GROUPS: NavGroup[] = [
  {
    titleKey: "overview",
    items: [
      { labelKey: "dashboard", path: "/dashboard", icon: LayoutDashboard },
    ],
  },
  {
    titleKey: "security",
    items: [
      {
        labelKey: "securityEvents",
        path: "/security-events",
        icon: ShieldAlert,
      },
      { labelKey: "reputation", path: "/reputation", icon: Fingerprint },
      { labelKey: "simulation", path: "/simulation", icon: FlaskConical },
      {
        labelKey: "behavior",
        path: "/behavior",
        icon: Activity,
        permission: "behavior:view",
      },
    ],
  },
  {
    titleKey: "infrastructure",
    items: [
      { labelKey: "servers", path: "/servers", icon: Server },
      { labelKey: "policies", path: "/policies", icon: SlidersHorizontal },
      {
        labelKey: "reports",
        path: "/reports",
        icon: FileText,
        permission: "reports:view",
      },
    ],
  },
  {
    titleKey: "workspace",
    items: [
      { labelKey: "organization", path: "/organizations", icon: Building2 },
      { labelKey: "team", path: "/team", icon: Users, permission: "team:view" },
      { labelKey: "notifications", path: "/notifications", icon: Bell },
      { labelKey: "profile", path: "/profile", icon: UserRound },
    ],
  },
];

/** حدث عام لفتح لوحة الأوامر من أي مكان (السايد بار / اختصار الكيبورد) */
export const COMMAND_EVENT = "falvex:command-open";

export function openCommandPalette() {
  window.dispatchEvent(new CustomEvent(COMMAND_EVENT));
}
