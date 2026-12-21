/**
 * backend/src/lib/permissions.ts
 * ==================================================================
 * كتالوج الصلاحيات + حساب صلاحيات المستخدم
 *
 * المبدأ:
 *   - كل صلاحية = "resource:action"
 *   - الحساب يحصل مرة واحدة وقت إصدار JWT
 *   - jwt.plugin.ts هو المكان الوحيد اللي بيتفحص فيه
 *   - الموديولات الحالية مش محتاجة تتعدّل
 *
 * مصادر الصلاحيات (بالترتيب النهائي):
 *   1) دور النظام (OWNER = كل حاجة)
 *   2) مجموعات PermissionGroup (اتحاد)
 *   3) UserPermissionOverride (grant يضيف / deny يسحب)
 * ==================================================================
 */

import type { UserRole } from "@prisma/client";

// ------------------------------------------------------------------
// 1) كتالوج الصلاحيات الثابت
// ------------------------------------------------------------------

/**
 * كل صلاحية موجودة في النظام.
 * لو ضفت موديول جديد → زوّد هنا فقط.
 */
export const PERMISSION_CATALOG = [
  // Dashboard
  "dashboard:view",

  // Servers
  "servers:view",
  "servers:create",
  "servers:edit",
  "servers:delete",
  "servers:probe", // Origin Probe
  "servers:enable-agent", // تفعيل النفق / Agent

  // Events
  "events:view",
  "events:export",

  // Policies
  "policies:view",
  "policies:edit",

  // Reports
  "reports:view",
  "reports:create",
  "reports:delete",

  // Reputation
  "reputation:view",
  "reputation:ban",
  "reputation:allowlist",
  "reputation:edit",

  // Simulation Lab
  "simulation:view",
  "simulation:run",
  "simulation:stop",

  // Team & Members
  "team:view",
  "team:manage", // دعوات + مجموعات + استثناءات

  // Settings / Organization
  "settings:view",
  "settings:edit",

  // Agents (داخلي / تشغيلي)
  "agents:view",
  "agents:manage",

  // Behavior Tracking
  "behavior:view",
  "behavior:snippet",
  "behavior:manage",

  // AI Assistant (Phase 5)
  "assistant:use",
] as const;

export type Permission = (typeof PERMISSION_CATALOG)[number];

/** للتحقق السريع */
export const PERMISSION_SET = new Set<string>(PERMISSION_CATALOG);

export function isValidPermission(p: string): p is Permission {
  return PERMISSION_SET.has(p);
}

// ------------------------------------------------------------------
// 2) تسميات عربية/إنجليزية (للـ UI)
// ------------------------------------------------------------------

export const PERMISSION_LABELS: Record<Permission, { en: string; ar: string }> =
  {
    "dashboard:view": { en: "View Dashboard", ar: "عرض لوحة التحكم" },

    "servers:view": { en: "View Servers", ar: "عرض السيرفرات" },
    "servers:create": { en: "Add Servers", ar: "إضافة سيرفرات" },
    "servers:edit": { en: "Edit Servers", ar: "تعديل السيرفرات" },
    "servers:delete": { en: "Delete Servers", ar: "حذف السيرفرات" },
    "servers:probe": { en: "Run Origin Probe", ar: "تشغيل فحص الأصل" },
    "servers:enable-agent": {
      en: "Enable Agent / Tunnel",
      ar: "تفعيل الوكيل / النفق",
    },

    "events:view": { en: "View Events", ar: "عرض الأحداث" },
    "events:export": { en: "Export Events", ar: "تصدير الأحداث" },

    "policies:view": { en: "View Policies", ar: "عرض السياسات" },
    "policies:edit": { en: "Edit Policies", ar: "تعديل السياسات" },

    "reports:view": { en: "View Reports", ar: "عرض التقارير" },
    "reports:create": { en: "Create Reports", ar: "إنشاء تقارير" },
    "reports:delete": { en: "Delete Reports", ar: "حذف التقارير" },

    "reputation:view": { en: "View Reputation", ar: "عرض السمعة" },
    "reputation:ban": { en: "Ban / Unban IPs", ar: "حظر / فك حظر عناوين" },
    "reputation:allowlist": {
      en: "Manage Allowlist",
      ar: "إدارة القائمة البيضاء",
    },
    "reputation:edit": {
      en: "Edit Reputation Entries",
      ar: "تعديل سجلات السمعة",
    },

    "simulation:view": { en: "View Simulations", ar: "عرض المحاكاة" },
    "simulation:run": { en: "Start Simulations", ar: "تشغيل المحاكاة" },
    "simulation:stop": { en: "Stop Simulations", ar: "إيقاف المحاكاة" },

    "team:view": { en: "View Team", ar: "عرض الفريق" },
    "team:manage": {
      en: "Manage Team & Groups",
      ar: "إدارة الفريق والمجموعات",
    },

    "settings:view": { en: "View Settings", ar: "عرض الإعدادات" },
    "settings:edit": { en: "Edit Settings", ar: "تعديل الإعدادات" },

    "agents:view": { en: "View Agents", ar: "عرض الوكلاء" },
    "agents:manage": { en: "Manage Agents", ar: "إدارة الوكلاء" },

    "behavior:view": {
      en: "View Behavior Analytics",
      ar: "عرض تحليلات السلوك",
    },
    "behavior:snippet": { en: "View Tracking Snippet", ar: "عرض كود التتبع" },
    "behavior:manage": {
      en: "Manage Behavior Tracking",
      ar: "إدارة تتبع السلوك",
    },

    "assistant:use": {
      en: "Use AI Assistant",
      ar: "استخدام المساعد الذكي",
    },
  };

// ------------------------------------------------------------------
// 3) مجموعات صلاحيات جاهزة (Templates)
// تُستخدم عند إنشاء PermissionGroup افتراضية للمنظمة
// ------------------------------------------------------------------

export const ROLE_DEFAULT_PERMISSIONS: Record<UserRole, Permission[]> = {
  // المالك = كل شيء
  OWNER: [...PERMISSION_CATALOG],

  // أدمن = كل شيء ما عدا بعض إعدادات المنظمة الحساسة (ممكن تضيّق لاحقًا)
  ADMIN: [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "events:view",
    "events:export",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
    "reports:delete",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "team:manage",
    "settings:view",
    "settings:edit",
    "agents:view",
    "agents:manage",
    "behavior:view",
    "behavior:snippet",
    "behavior:manage",
    "assistant:use",
  ],

  // محلل = قراءة + محاكاة + تقارير
  ANALYST: [
    "dashboard:view",
    "servers:view",
    "events:view",
    "events:export",
    "policies:view",
    "reports:view",
    "reports:create",
    "reputation:view",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "agents:view",
    "behavior:view",
    "behavior:snippet",
    "assistant:use",
  ],

  // مشاهد = قراءة فقط
  VIEWER: [
    "dashboard:view",
    "servers:view",
    "events:view",
    "policies:view",
    "reports:view",
    "reputation:view",
    "simulation:view",
    "team:view",
    "agents:view",
    "behavior:view",
    "behavior:snippet",
    "assistant:use",
  ],
};

/** مجموعات نظام جاهزة (isSystem = true) */
export const SYSTEM_GROUP_TEMPLATES: {
  name: string;
  description: string;
  permissions: Permission[];
}[] = [
  {
    name: "Full Access",
    description: "كامل الصلاحيات (مثل المالك)",
    permissions: [...PERMISSION_CATALOG],
  },
  {
    name: "Admin",
    description: "إدارة كاملة تقريبًا",
    permissions: ROLE_DEFAULT_PERMISSIONS.ADMIN,
  },
  {
    name: "Analyst",
    description: "تحليل ومراقبة وتشغيل محاكاة",
    permissions: ROLE_DEFAULT_PERMISSIONS.ANALYST,
  },
  {
    name: "Read Only",
    description: "عرض فقط بدون تعديل",
    permissions: ROLE_DEFAULT_PERMISSIONS.VIEWER,
  },
  {
    name: "Servers Only",
    description: "إدارة السيرفرات فقط",
    permissions: [
      "dashboard:view",
      "servers:view",
      "servers:create",
      "servers:edit",
      "servers:delete",
      "servers:probe",
      "servers:enable-agent",
      "agents:view",
      "agents:manage",
      "assistant:use",
    ],
  },
  {
    name: "Security Ops",
    description: "أحداث + سمعة + سياسات",
    permissions: [
      "dashboard:view",
      "events:view",
      "events:export",
      "reputation:view",
      "reputation:ban",
      "reputation:allowlist",
      "reputation:edit",
      "policies:view",
      "policies:edit",
      "reports:view",
      "reports:create",
      "assistant:use",
    ],
  },
];

// ------------------------------------------------------------------
// 3.1) نسخ قوالب مجموعات النظام + اللقطات التاريخية
//
// كل تغيير على القوالب الافتراضية لازم يرفع SYSTEM_GROUP_TEMPLATE_VERSION
// ويضيف لقطة النسخة القديمة هنا. اللقطات مجمّدة ولا تتعدّل أبدًا —
// هي الدليل الوحيد اللي بيسمح نعرف هل مجموعة نظام قديمة لسه على
// الافتراضي بتاعها ولا الأدمن عدّلها.
// ------------------------------------------------------------------

/** نسخة القوالب الافتراضية الحالية */
export const SYSTEM_GROUP_TEMPLATE_VERSION = 3;

/** القوالب الحالية مفهرسة بالاسم */
export const CURRENT_SYSTEM_GROUP_PERMISSIONS: Record<string, Permission[]> =
  Object.fromEntries(
    SYSTEM_GROUP_TEMPLATES.map((t) => [t.name, [...t.permissions]]),
  );

/**
 * لقطة نسخة 1 — الافتراضيات قبل إضافة behavior:view / behavior:snippet /
 * behavior:manage. المصدر: permissions.ts عند commit 04eb597 (آخر نسخة
 * قبل الـ behavior tracking). القيم دي تاريخية ومجمّدة عمدًا.
 */
export const SYSTEM_GROUP_SNAPSHOT_V1: Record<string, Permission[]> = {
  "Full Access": [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "events:view",
    "events:export",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
    "reports:delete",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "team:manage",
    "settings:view",
    "settings:edit",
    "agents:view",
    "agents:manage",
  ],
  Admin: [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "events:view",
    "events:export",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
    "reports:delete",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "team:manage",
    "settings:view",
    "settings:edit",
    "agents:view",
    "agents:manage",
  ],
  Analyst: [
    "dashboard:view",
    "servers:view",
    "events:view",
    "events:export",
    "policies:view",
    "reports:view",
    "reports:create",
    "reputation:view",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "agents:view",
  ],
  "Read Only": [
    "dashboard:view",
    "servers:view",
    "events:view",
    "policies:view",
    "reports:view",
    "reputation:view",
    "simulation:view",
    "team:view",
    "agents:view",
  ],
  "Servers Only": [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "agents:view",
    "agents:manage",
  ],
  "Security Ops": [
    "dashboard:view",
    "events:view",
    "events:export",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
  ],
};

/**
 * لقطة نسخة 2 — الافتراضيات قبل إضافة assistant:use (Phase 5).
 * القيم دي تاريخية ومجمّدة عمدًا.
 */
export const SYSTEM_GROUP_SNAPSHOT_V2: Record<string, Permission[]> = {
  "Full Access": [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "events:view",
    "events:export",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
    "reports:delete",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "team:manage",
    "settings:view",
    "settings:edit",
    "agents:view",
    "agents:manage",
    "behavior:view",
    "behavior:snippet",
    "behavior:manage",
  ],
  Admin: [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "events:view",
    "events:export",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
    "reports:delete",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "team:manage",
    "settings:view",
    "settings:edit",
    "agents:view",
    "agents:manage",
    "behavior:view",
    "behavior:snippet",
    "behavior:manage",
  ],
  Analyst: [
    "dashboard:view",
    "servers:view",
    "events:view",
    "events:export",
    "policies:view",
    "reports:view",
    "reports:create",
    "reputation:view",
    "simulation:view",
    "simulation:run",
    "simulation:stop",
    "team:view",
    "agents:view",
    "behavior:view",
    "behavior:snippet",
  ],
  "Read Only": [
    "dashboard:view",
    "servers:view",
    "events:view",
    "policies:view",
    "reports:view",
    "reputation:view",
    "simulation:view",
    "team:view",
    "agents:view",
    "behavior:view",
    "behavior:snippet",
  ],
  "Servers Only": [
    "dashboard:view",
    "servers:view",
    "servers:create",
    "servers:edit",
    "servers:delete",
    "servers:probe",
    "servers:enable-agent",
    "agents:view",
    "agents:manage",
  ],
  "Security Ops": [
    "dashboard:view",
    "events:view",
    "events:export",
    "reputation:view",
    "reputation:ban",
    "reputation:allowlist",
    "reputation:edit",
    "policies:view",
    "policies:edit",
    "reports:view",
    "reports:create",
  ],
};

/** كل اللقطات المعروفة — تُستخدم لتصنيف مجموعات النظام القديمة */
export const SYSTEM_GROUP_TEMPLATE_SNAPSHOTS: Record<
  number,
  Record<string, Permission[]>
> = {
  1: SYSTEM_GROUP_SNAPSHOT_V1,
  2: SYSTEM_GROUP_SNAPSHOT_V2,
  [SYSTEM_GROUP_TEMPLATE_VERSION]: CURRENT_SYSTEM_GROUP_PERMISSIONS,
};

/** مقارنة قائمتي صلاحيات كـ مجموعات (الترتيب والتكرار مش مهمين) */
export function samePermissions(
  a: readonly string[],
  b: readonly string[],
): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const p of setA) if (!setB.has(p)) return false;
  return true;
}

// ------------------------------------------------------------------
// 3.2) تصنيف مجموعة نظام قبل المزامنة
//
// القاعدة: ما نلمسش أي مجموعة إلا لو عندنا دليل إيجابي إنها لسه على
// افتراضي معروف. أي حالة غير مؤكدة → needs-review (تتحفظ كما هي).
// ------------------------------------------------------------------

export interface SystemGroupClassificationInput {
  name: string;
  permissions: readonly string[];
  isSystem: boolean;
  permissionsCustomized: boolean;
  systemTemplateVersion: number | null;
}

export type SystemGroupClassification =
  | { action: "skip"; reason: "custom-group" }
  | { action: "skip"; reason: "admin-customized" }
  | { action: "skip"; reason: "up-to-date" }
  | { action: "skip"; reason: "needs-review" }
  | { action: "upgrade"; fromVersion: number };

export function classifySystemGroup(
  group: SystemGroupClassificationInput,
): SystemGroupClassification {
  if (!group.isSystem) return { action: "skip", reason: "custom-group" };
  if (group.permissionsCustomized) {
    return { action: "skip", reason: "admin-customized" };
  }

  const current = CURRENT_SYSTEM_GROUP_PERMISSIONS[group.name];
  // اسم مش موجود في القوالب الحالية → مجموعة نظام قديمة/معدّلة يدويًا
  if (!current) return { action: "skip", reason: "needs-review" };

  const version = group.systemTemplateVersion;

  if (version === SYSTEM_GROUP_TEMPLATE_VERSION) {
    // النسخة الحالية مسجّلة — نتأكد إن الصلاحيات مطابقة فعلًا
    return samePermissions(group.permissions, current)
      ? { action: "skip", reason: "up-to-date" }
      : { action: "skip", reason: "needs-review" };
  }

  if (version !== null) {
    const snapshot = SYSTEM_GROUP_TEMPLATE_SNAPSHOTS[version]?.[group.name];
    // نسخة معروفة + الصلاحيات مطابقة للقطة → ترقية آمنة
    if (snapshot && samePermissions(group.permissions, snapshot)) {
      return { action: "upgrade", fromVersion: version };
    }
    // النسخة مسجّلة لكن الصلاحيات اتغيّرت من غير العلم → تحفّظ
    return { action: "skip", reason: "needs-review" };
  }

  // نسخة غير معروفة (بيانات قديمة): ندوّر على لقطة مطابقة بالظبط
  for (const [key, snapshot] of Object.entries(
    SYSTEM_GROUP_TEMPLATE_SNAPSHOTS,
  )) {
    const candidate = snapshot[group.name];
    if (candidate && samePermissions(group.permissions, candidate)) {
      return { action: "upgrade", fromVersion: Number(key) };
    }
  }

  return { action: "skip", reason: "needs-review" };
}

// ------------------------------------------------------------------
// 4) أنواع مساعدة للحساب
// ------------------------------------------------------------------

export interface PermissionSourceGroup {
  permissions: string[];
}

export interface PermissionOverride {
  permission: string;
  isDeny: boolean;
}

export interface ComputePermissionsInput {
  /** دور المستخدم في المنظمة */
  role: UserRole;
  /** مجموعاته */
  groups?: PermissionSourceGroup[];
  /** استثناءات فردية */
  overrides?: PermissionOverride[];
}

// ------------------------------------------------------------------
// 5) الدالة الأساسية — حساب الصلاحيات النهائية
// ------------------------------------------------------------------

/**
 * يحسب قائمة الصلاحيات النهائية لمستخدم.
 * تُستدعى وقت إصدار JWT فقط.
 */
export function computeUserPermissions(
  input: ComputePermissionsInput,
): Permission[] {
  const { role, groups = [], overrides = [] } = input;

  // 1) OWNER = كل شيء مباشرة
  if (role === "OWNER") {
    return [...PERMISSION_CATALOG];
  }

  const granted = new Set<string>();
  const denied = new Set<string>();

  // 2) صلاحيات الدور الافتراضية (أساس)
  for (const p of ROLE_DEFAULT_PERMISSIONS[role] ?? []) {
    granted.add(p);
  }

  // 3) اتحاد صلاحيات المجموعات
  for (const g of groups) {
    for (const p of g.permissions ?? []) {
      if (isValidPermission(p)) {
        granted.add(p);
      }
    }
  }

  // 4) تطبيق الاستثناءات
  for (const o of overrides) {
    if (!isValidPermission(o.permission)) continue;
    if (o.isDeny) {
      denied.add(o.permission);
      granted.delete(o.permission);
    } else {
      // grant إضافي
      granted.add(o.permission);
      denied.delete(o.permission);
    }
  }

  // 5) النتيجة النهائية (مرتبة حسب الكتالوج)
  return PERMISSION_CATALOG.filter((p) => granted.has(p) && !denied.has(p));
}

/**
 * هل المستخدم يملك صلاحية معينة؟
 * (للاستخدام داخل jwt.plugin أو في الـ service لو احتجت)
 */
export function hasPermission(
  userPermissions: string[] | Set<string> | undefined | null,
  required: Permission | Permission[],
): boolean {
  if (!userPermissions) return false;
  const set =
    userPermissions instanceof Set ? userPermissions : new Set(userPermissions);

  const list = Array.isArray(required) ? required : [required];
  return list.every((p) => set.has(p));
}

/**
 * هل يملك أي صلاحية من القائمة؟ (OR)
 */
export function hasAnyPermission(
  userPermissions: string[] | Set<string> | undefined | null,
  required: Permission[],
): boolean {
  if (!userPermissions || required.length === 0) return false;
  const set =
    userPermissions instanceof Set ? userPermissions : new Set(userPermissions);
  return required.some((p) => set.has(p));
}

// ------------------------------------------------------------------
// 6) خريطة Route → Permission (لـ jwt.plugin.ts)
// ------------------------------------------------------------------

/**
 * شكل مبسّط: method + path pattern → صلاحية مطلوبة
 * jwt.plugin هيستخدمها بعد authenticate.
 *
 * ملاحظات:
 * - أكثر من صلاحية = لازم كلها (AND)
 * - لو المسار مش موجود هنا → مسموح لأي مستخدم موثّق (أو ارفض حسب سياستك)
 */
export type RoutePermissionRule = {
  method: string | string[];
  /** يطابق المسارات المسجلة فعليًا (من غير /api — الفرونت بيناديها مباشرة) */
  path: RegExp;
  permissions: Permission[];
  /** true = يكفي صلاحية واحدة من القائمة */
  anyOf?: boolean;
};

export const ROUTE_PERMISSION_RULES: RoutePermissionRule[] = [
  // Dashboard
  {
    method: "GET",
    path: /^\/dashboard(\/|$)/i,
    permissions: ["dashboard:view"],
  },

  // Servers
  {
    method: "GET",
    path: /^\/servers(\/|$)/i,
    permissions: ["servers:view"],
  },
  {
    method: "POST",
    path: /^\/servers\/?$/i,
    permissions: ["servers:create"],
  },
  {
    method: ["PUT", "PATCH"],
    path: /^\/servers\/[^/]+$/i,
    permissions: ["servers:edit"],
  },
  {
    method: "DELETE",
    path: /^\/servers\/[^/]+$/i,
    permissions: ["servers:delete"],
  },
  {
    method: "POST",
    path: /^\/servers\/[^/]+\/probe/i,
    permissions: ["servers:probe"],
  },
  {
    method: "POST",
    path: /^\/servers\/[^/]+\/enable-agent/i,
    permissions: ["servers:enable-agent"],
  },

  // Events
  {
    method: "GET",
    path: /^\/events(\/|$)/i,
    permissions: ["events:view"],
  },
  {
    method: "GET",
    path: /^\/events\/export/i,
    permissions: ["events:export"],
  },

  // Policies
  {
    method: "GET",
    path: /^\/policies(\/|$)/i,
    permissions: ["policies:view"],
  },
  {
    method: ["PUT", "PATCH"],
    path: /^\/policies(\/|$)/i,
    permissions: ["policies:edit"],
  },

  // Reports
  {
    method: "GET",
    path: /^\/reports(\/|$)/i,
    permissions: ["reports:view"],
  },
  {
    method: "POST",
    path: /^\/reports(\/|$)/i,
    permissions: ["reports:create"],
  },
  {
    method: "DELETE",
    path: /^\/reports\/[^/]+$/i,
    permissions: ["reports:delete"],
  },

  // Reputation
  {
    method: "GET",
    path: /^\/reputation(\/|$)/i,
    permissions: ["reputation:view"],
  },
  {
    method: "POST",
    path: /^\/reputation\/.*ban/i,
    permissions: ["reputation:ban"],
  },
  {
    method: ["POST", "PUT", "PATCH"],
    path: /^\/reputation\/.*allowlist/i,
    permissions: ["reputation:allowlist"],
  },
  {
    method: ["PUT", "PATCH"],
    path: /^\/reputation\/[^/]+$/i,
    permissions: ["reputation:edit"],
  },

  // Simulation
  {
    method: "GET",
    path: /^\/simulations?(\/|$)/i,
    permissions: ["simulation:view"],
  },
  {
    method: "POST",
    path: /^\/simulations?(\/|$)/i,
    permissions: ["simulation:run"],
  },
  {
    method: ["POST", "PUT"],
    path: /^\/simulations?\/[^/]+\/stop/i,
    permissions: ["simulation:stop"],
  },

  // Team
  {
    method: "GET",
    path: /^\/team(\/|$)/i,
    permissions: ["team:view"],
  },
  {
    method: ["POST", "PUT", "PATCH", "DELETE"],
    path: /^\/team(\/|$)/i,
    permissions: ["team:manage"],
  },

  // Settings
  {
    method: "GET",
    path: /^\/settings(\/|$)/i,
    permissions: ["settings:view"],
  },
  {
    method: ["PUT", "PATCH"],
    path: /^\/settings(\/|$)/i,
    permissions: ["settings:edit"],
  },

  // Agents (إدارة من الداشبورد)
  {
    method: "GET",
    path: /^\/agents(\/|$)/i,
    permissions: ["agents:view"],
  },
  {
    method: ["POST", "PUT", "PATCH", "DELETE"],
    path: /^\/agents(\/|$)/i,
    permissions: ["agents:manage"],
  },

  // AI Assistant
  {
    method: ["GET", "POST", "DELETE"],
    path: /^\/assistant(\/|$)/i,
    permissions: ["assistant:use"],
  },
];

/**
 * يرجّع الصلاحيات المطلوبة لمسار معيّن (أو null لو مفيش قاعدة)
 */
export function matchRoutePermissions(
  method: string,
  path: string,
): { permissions: Permission[]; anyOf: boolean } | null {
  const m = method.toUpperCase();
  const cleanPath = path.split("?")[0] || path;

  for (const rule of ROUTE_PERMISSION_RULES) {
    const methods = Array.isArray(rule.method)
      ? rule.method.map((x) => x.toUpperCase())
      : [rule.method.toUpperCase()];

    if (!methods.includes(m)) continue;
    if (!rule.path.test(cleanPath)) continue;

    return {
      permissions: rule.permissions,
      anyOf: rule.anyOf === true,
    };
  }
  return null;
}

// ------------------------------------------------------------------
// 7) تصدير موحّد
// ------------------------------------------------------------------

export default {
  PERMISSION_CATALOG,
  PERMISSION_SET,
  PERMISSION_LABELS,
  ROLE_DEFAULT_PERMISSIONS,
  SYSTEM_GROUP_TEMPLATES,
  SYSTEM_GROUP_TEMPLATE_VERSION,
  SYSTEM_GROUP_TEMPLATE_SNAPSHOTS,
  CURRENT_SYSTEM_GROUP_PERMISSIONS,
  ROUTE_PERMISSION_RULES,
  isValidPermission,
  computeUserPermissions,
  hasPermission,
  hasAnyPermission,
  matchRoutePermissions,
  samePermissions,
  classifySystemGroup,
};
