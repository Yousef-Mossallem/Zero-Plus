/**
 * backend/src/lib/authState.ts
 * ==================================================================
 * حالة التفويض الحالية للمستخدم — مصدر الحقيقة الوحيد هو PostgreSQL
 *
 * مفيش cache في ذاكرة العملية. أي طلب موثّق بيقرا الحالة من الـ DB،
 * فإبطال التوكن بيسري فورًا على كل الـ Backend instances اللي بتشارك
 * نفس القاعدة — من غير Redis ولا أي حالة مشتركة بين العمليات.
 *
 * آلية الإبطال: User.tokenVersion
 *   - كل توكن بيحمل النسخة اللي اتوقّع بيها
 *   - authenticate بيرفض أي توكن نسخته ≠ القيمة الحالية في الـ DB
 *   - أي عملية بتغيّر التفويض بترفع النسخة **جوه نفس الـ transaction**
 *     فمستحيل التغيير يتعمل commit من غير ما التوكنات القديمة تتلغي
 *
 * الرفع بيستخدم increment على مستوى الـ DB (updateMany) — آمن تحت
 * التزامن، ومفيش lost update لو عمليتين غيّروا نفس المستخدم مع بعض.
 * ==================================================================
 */

import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { computeUserPermissions, type Permission } from "./permissions.js";

/** أي عميل Prisma: العادي أو transaction client */
type DbClient = Prisma.TransactionClient;

export interface UserAuthState {
  isActive: boolean;
  role: string;
  email: string;
  organizationId: string;
  organizationActive: boolean;
  permissions: Permission[];
  tokenVersion: number;
}

/**
 * يجيب حالة التفويض الحالية من الـ DB دائمًا (مفيش cache).
 * بيرجع null لو المستخدم مش موجود.
 */
export async function loadUserAuthState(
  fastify: FastifyInstance,
  userId: string,
): Promise<UserAuthState | null> {
  const user = await fastify.prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      email: true,
      organizationId: true,
      isActive: true,
      tokenVersion: true,
      organization: { select: { isActive: true } },
      groupMemberships: {
        select: { group: { select: { permissions: true } } },
      },
      permissionOverrides: {
        select: { permission: true, isDeny: true },
      },
    },
  });

  if (!user) return null;

  return {
    isActive: user.isActive,
    role: user.role,
    email: user.email,
    organizationId: user.organizationId,
    organizationActive: user.organization.isActive,
    permissions: computeUserPermissions({
      role: user.role,
      groups: user.groupMemberships.map((m) => ({
        permissions: m.group.permissions,
      })),
      overrides: user.permissionOverrides,
    }),
    tokenVersion: user.tokenVersion,
  };
}

// ------------------------------------------------------------------
// إبطال التوكنات — لازم يتنادى جوه نفس transaction تغيير التفويض
// ------------------------------------------------------------------

/** يرفع نسخة توكن مستخدم واحد. بيرجع عدد الصفوف المتأثرة (0 أو 1). */
export async function bumpUserTokenVersion(
  tx: DbClient,
  userId: string,
): Promise<number> {
  const res = await tx.user.updateMany({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
  });
  return res.count;
}

/**
 * يرفع نسخة توكن مجموعة مستخدمين في statement واحد.
 * قائمة فاضية = no-op (من غير استعلام).
 */
export async function bumpUsersTokenVersion(
  tx: DbClient,
  userIds: readonly string[],
): Promise<number> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return 0;
  const res = await tx.user.updateMany({
    where: { id: { in: ids } },
    data: { tokenVersion: { increment: 1 } },
  });
  return res.count;
}

/**
 * يرفع نسخة توكن كل أعضاء مجموعة — تغيير صلاحيات مجموعة بيمس
 * كل أعضائها فقط، من غير أي مستخدم في منظمة تانية.
 */
export async function bumpGroupMembersTokenVersion(
  tx: DbClient,
  groupId: string,
): Promise<number> {
  const res = await tx.user.updateMany({
    where: { groupMemberships: { some: { groupId } } },
    data: { tokenVersion: { increment: 1 } },
  });
  return res.count;
}
