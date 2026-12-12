/**
 * backend/src/modules/team/team.service.ts
 * ==================================================================
 * Zero Plus - Team & Permissions Service
 *
 * - مجموعات صلاحيات (CRUD + أعضاء)
 * - استثناءات فردية (grant / deny)
 * - دعوات بالإيميل (Resend عبر lib/email)
 * - إدارة الأعضاء (دور / مجموعات / إزالة)
 * - الصلاحيات النهائية تُحسب في auth عند إصدار JWT
 * ==================================================================
 */

import type { FastifyInstance } from 'fastify'
import { randomBytes } from 'crypto'
import type { TeamInviteStatus, UserRole } from '@prisma/client'
import {
  PERMISSION_CATALOG,
  PERMISSION_LABELS,
  SYSTEM_GROUP_TEMPLATES,
  SYSTEM_GROUP_TEMPLATE_VERSION,
  CURRENT_SYSTEM_GROUP_PERMISSIONS,
  computeUserPermissions,
  classifySystemGroup,
  samePermissions,
  type Permission,
} from '../../lib/permissions.js'
import { sendTeamInviteEmail } from '../../lib/email.js'
import {
  bumpUserTokenVersion,
  bumpUsersTokenVersion,
  bumpGroupMembersTokenVersion,
} from '../../lib/authState.js'
import { refreshTokenForUser } from '../auth/auth.service.js'
import type {
  CreateGroupInput,
  UpdateGroupInput,
  AddGroupMembersInput,
  RemoveGroupMembersInput,
  SetUserOverridesInput,
  UpsertUserOverrideInput,
  UpdateMemberRoleInput,
  SetMemberGroupsInput,
  CreateTeamInviteInput,
  ResendTeamInviteInput,
  ListMembersQuery,
  ListGroupsQuery,
  ListInvitesQuery,
} from './team.schema.js'

// ------------------------------------------------------------------
// Config
// ------------------------------------------------------------------

const DEFAULT_INVITE_TTL_HOURS = Number(
  process.env.INVITE_TTL_HOURS ?? process.env.TEAM_INVITE_TTL_HOURS ?? 72,
)

function inviteTtlHours(override?: number): number {
  const h = override ?? DEFAULT_INVITE_TTL_HOURS
  return Math.min(Math.max(1, h), 720)
}

function generateInviteToken(): string {
  return randomBytes(32).toString('base64url')
}

// ------------------------------------------------------------------
// Helpers — منظمة / صلاحيات المستدعي
// ------------------------------------------------------------------

async function getActor(
  fastify: FastifyInstance,
  actorUserId: string,
) {
  const user = await fastify.prisma.user.findUnique({
    where: { id: actorUserId },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      organizationId: true,
      isActive: true,
    },
  })
  if (!user || !user.isActive) {
    throw new Error('USER_NOT_FOUND')
  }
  return user
}

function assertSameOrg(
  actorOrgId: string,
  targetOrgId: string,
): void {
  if (actorOrgId !== targetOrgId) {
    throw new Error('FORBIDDEN_ORG')
  }
}

/** OWNER لا يُمس من غير OWNER آخر — والحماية الأساسية هنا */
function assertCanManageTarget(
  actorRole: UserRole,
  targetRole: UserRole,
  targetUserId: string,
  actorUserId: string,
): void {
  if (targetUserId === actorUserId && targetRole === 'OWNER') {
    // المالك يقدر يعدّل مجموعاته بحذر — الـ routes تمنع حذف نفسه
  }
  if (targetRole === 'OWNER' && actorRole !== 'OWNER') {
    throw new Error('CANNOT_MODIFY_OWNER')
  }
  if (actorRole === 'VIEWER' || actorRole === 'ANALYST') {
    // الفريق يُدار بصلاحية team:manage في الـ plugin؛
    // هنا طبقة إضافية لو اتنادى الخدمة مباشرة
    throw new Error('FORBIDDEN_TEAM_MANAGE')
  }
}

async function getMemberInOrg(
  fastify: FastifyInstance,
  organizationId: string,
  userId: string,
) {
  const user = await fastify.prisma.user.findFirst({
    where: { id: userId, organizationId },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      isActive: true,
      organizationId: true,
      lastLoginAt: true,
      createdAt: true,
      invitedById: true,
    },
  })
  if (!user) throw new Error('MEMBER_NOT_FOUND')
  return user
}

async function getGroupInOrg(
  fastify: FastifyInstance,
  organizationId: string,
  groupId: string,
) {
  const group = await fastify.prisma.permissionGroup.findFirst({
    where: { id: groupId, organizationId },
  })
  if (!group) throw new Error('GROUP_NOT_FOUND')
  return group
}

/** صلاحيات عضو كما ستظهر في JWT */
export async function getMemberEffectivePermissions(
  fastify: FastifyInstance,
  userId: string,
): Promise<Permission[]> {
  const user = await fastify.prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      groupMemberships: {
        select: { group: { select: { permissions: true } } },
      },
      permissionOverrides: {
        select: { permission: true, isDeny: true },
      },
    },
  })
  if (!user) throw new Error('MEMBER_NOT_FOUND')

  return computeUserPermissions({
    role: user.role,
    groups: user.groupMemberships.map((m) => ({
      permissions: m.group.permissions,
    })),
    overrides: user.permissionOverrides,
  })
}

// ==================================================================
// Catalog — للـ UI
// ==================================================================

export function getPermissionsCatalog() {
  return {
    permissions: PERMISSION_CATALOG.map((p) => ({
      id: p,
      ...PERMISSION_LABELS[p],
    })),
    systemGroupTemplates: SYSTEM_GROUP_TEMPLATES,
  }
}

/** نتيجة مزامنة مجموعات النظام لمنظمة واحدة */
export interface SystemGroupSyncResult {
  /** مجموعات نظام جديدة اتعملت */
  created: number
  /** مجموعات نظام صلاحياتها اتغيّرت فعليًا (وأعضاءها اتلغوا توكناتهم) */
  updated: number
  /** مجموعات اتسيبت كما هي (مخصصة / محدّثة / مطابقة بالفعل) */
  skipped: number
  /** مجموعات نظام قديمة حالتها غير معروفة — محتاجة مراجعة أدمن يدوية */
  needsReview: { id: string; name: string }[]
}

/**
 * إنشاء + مزامنة مجموعات النظام الافتراضية لمنظمة.
 *
 * idempotent: تكرارها من غير تغيير جديد ما بيعملش أي تعديل.
 *
 * قواعد الأمان:
 *   - المجموعات المخصصة (isSystem = false) ما تتلمسش أبدًا
 *   - مجموعة نظام الأدمن عدّل صلاحياتها (permissionsCustomized) تتحفظ كما هي
 *   - مجموعة نظام قديمة من غير نسخة معروفة وما بتطابقش أي لقطة تاريخية
 *     → needs-review: تتحفظ كما هي وما تتحدّثش تلقائيًا
 *   - الترقية بتحصل فقط لو فيه دليل إيجابي إن المجموعة لسه على افتراضي معروف
 *
 * كل التغييرات + رفع tokenVersion لأعضاء المجموعات المتأثرة بتحصل
 * جوه نفس الـ transaction — يا إما الكل يتعمل commit يا إما ولا حاجة.
 */
export async function ensureSystemGroups(
  fastify: FastifyInstance,
  organizationId: string,
): Promise<SystemGroupSyncResult> {
  return fastify.prisma.$transaction(async (tx) => {
    const existing = await tx.permissionGroup.findMany({
      where: { organizationId, isSystem: true },
      select: {
        id: true,
        name: true,
        permissions: true,
        permissionsCustomized: true,
        systemTemplateVersion: true,
      },
    })

    // 1) القوالب الناقصة — createMany + skipDuplicates عشان التزامن
    //    على @@unique([organizationId, name]) ما يفشّلش العملية
    const existingNames = new Set(existing.map((g) => g.name))
    const missing = SYSTEM_GROUP_TEMPLATES.filter(
      (t) => !existingNames.has(t.name),
    )

    let created = 0
    if (missing.length > 0) {
      const res = await tx.permissionGroup.createMany({
        data: missing.map((t) => ({
          name: t.name,
          description: t.description,
          permissions: [...t.permissions],
          isSystem: true,
          permissionsCustomized: false,
          systemTemplateVersion: SYSTEM_GROUP_TEMPLATE_VERSION,
          organizationId,
        })),
        skipDuplicates: true,
      })
      created = res.count
    }

    // 2) تصنيف + ترقية مجموعات النظام الموجودة
    let updated = 0
    let skipped = 0
    const needsReview: { id: string; name: string }[] = []

    for (const g of existing) {
      const decision = classifySystemGroup({
        name: g.name,
        permissions: g.permissions,
        isSystem: true,
        permissionsCustomized: g.permissionsCustomized,
        systemTemplateVersion: g.systemTemplateVersion,
      })

      if (decision.action === 'skip') {
        skipped++
        if (decision.reason === 'needs-review') {
          needsReview.push({ id: g.id, name: g.name })
        }
        continue
      }

      const target = CURRENT_SYSTEM_GROUP_PERMISSIONS[g.name]
      if (!target) {
        skipped++
        needsReview.push({ id: g.id, name: g.name })
        continue
      }

      const changed = !samePermissions(g.permissions, target)

      const res = await tx.permissionGroup.updateMany({
        where: { id: g.id, permissionsCustomized: false },
        data: {
          ...(changed ? { permissions: [...target] } : {}),
          systemTemplateVersion: SYSTEM_GROUP_TEMPLATE_VERSION,
        },
      })

      if (res.count === 0) {
        // An admin customized this system group concurrently before our write.
        skipped++
        continue
      }

      if (changed) {
        // صلاحيات المجموعة اتغيّرت → كل أعضائها لازم توكناتهم تتلغي
        await bumpGroupMembersTokenVersion(tx, g.id)
        updated++
      } else {
        // مطابقة بالفعل — بس نسجّل النسخة عشان المزامنة الجاية تتخطّاها
        skipped++
      }
    }

    return { created, updated, skipped, needsReview }
  })
}

// ==================================================================
// Groups CRUD
// ==================================================================

export async function listGroups(
  fastify: FastifyInstance,
  actorUserId: string,
  query: ListGroupsQuery,
) {
  const actor = await getActor(fastify, actorUserId)
  const where = {
    organizationId: actor.organizationId,
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q, mode: 'insensitive' as const } },
            {
              description: {
                contains: query.q,
                mode: 'insensitive' as const,
              },
            },
          ],
        }
      : {}),
  }

  const [total, items] = await Promise.all([
    fastify.prisma.permissionGroup.count({ where }),
    fastify.prisma.permissionGroup.findMany({
      where,
      include: {
        _count: { select: { members: true } },
      },
      orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
  ])

  return {
    items: items.map((g) => ({
      id: g.id,
      name: g.name,
      description: g.description,
      permissions: g.permissions,
      isSystem: g.isSystem,
      membersCount: g._count.members,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    })),
    page: query.page,
    limit: query.limit,
    total,
  }
}

export async function getGroup(
  fastify: FastifyInstance,
  actorUserId: string,
  groupId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const group = await fastify.prisma.permissionGroup.findFirst({
    where: { id: groupId, organizationId: actor.organizationId },
    include: {
      members: {
        include: {
          user: {
            select: {
              id: true,
              email: true,
              fullName: true,
              role: true,
              isActive: true,
            },
          },
        },
      },
    },
  })
  if (!group) throw new Error('GROUP_NOT_FOUND')

  return {
    id: group.id,
    name: group.name,
    description: group.description,
    permissions: group.permissions,
    isSystem: group.isSystem,
    members: group.members.map((m) => m.user),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  }
}

export async function createGroup(
  fastify: FastifyInstance,
  actorUserId: string,
  data: CreateGroupInput,
) {
  const actor = await getActor(fastify, actorUserId)

  const dup = await fastify.prisma.permissionGroup.findFirst({
    where: {
      organizationId: actor.organizationId,
      name: data.name,
    },
  })
  if (dup) throw new Error('GROUP_NAME_EXISTS')

  const group = await fastify.prisma.permissionGroup.create({
    data: {
      name: data.name,
      description: data.description ?? null,
      permissions: data.permissions,
      isSystem: false,
      organizationId: actor.organizationId,
    },
  })

  return group
}

export async function updateGroup(
  fastify: FastifyInstance,
  actorUserId: string,
  groupId: string,
  data: UpdateGroupInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const group = await getGroupInOrg(
    fastify,
    actor.organizationId,
    groupId,
  )

  if (group.isSystem && data.name && data.name !== group.name) {
    throw new Error('CANNOT_RENAME_SYSTEM_GROUP')
  }

  if (data.name && data.name !== group.name) {
    const dup = await fastify.prisma.permissionGroup.findFirst({
      where: {
        organizationId: actor.organizationId,
        name: data.name,
        NOT: { id: groupId },
      },
    })
    if (dup) throw new Error('GROUP_NAME_EXISTS')
  }

  const updated = await fastify.prisma.$transaction(async (tx) => {
    // نقرا الصلاحيات الحالية جوه الـ transaction عشان قرار "اتغيّرت ولا لأ"
    // يتبني على أقرب حالة ممكنة للكتابة
    const current = await tx.permissionGroup.findUniqueOrThrow({
      where: { id: groupId },
      select: { permissions: true, isSystem: true },
    })

    const permissionsChanged =
      data.permissions !== undefined &&
      !samePermissions(current.permissions, data.permissions)

    const row = await tx.permissionGroup.update({
      where: { id: groupId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined
          ? { description: data.description }
          : {}),
        ...(data.permissions !== undefined
          ? { permissions: data.permissions }
          : {}),
        // الأدمن عدّل صلاحيات مجموعة نظام → المزامنة التلقائية ممنوعة عليها
        ...(permissionsChanged && current.isSystem
          ? { permissionsCustomized: true }
          : {}),
      },
    })

    // تغيير صلاحيات المجموعة بيمس كل أعضائها — إلغاء توكناتهم جوه نفس الـ tx
    if (permissionsChanged) {
      await bumpGroupMembersTokenVersion(tx, groupId)
    }

    return row
  })

  return updated
}

export async function deleteGroup(
  fastify: FastifyInstance,
  actorUserId: string,
  groupId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const group = await getGroupInOrg(
    fastify,
    actor.organizationId,
    groupId,
  )

  if (group.isSystem) {
    throw new Error('CANNOT_DELETE_SYSTEM_GROUP')
  }

  await fastify.prisma.$transaction(async (tx) => {
    // لازم نقرا الأعضاء قبل الحذف — الـ cascade بيمسح العضويات
    const members = await tx.groupMembership.findMany({
      where: { groupId },
      select: { userId: true },
    })

    await tx.permissionGroup.delete({ where: { id: groupId } })

    await bumpUsersTokenVersion(
      tx,
      members.map((m) => m.userId),
    )
  })

  return { ok: true }
}

export async function addGroupMembers(
  fastify: FastifyInstance,
  actorUserId: string,
  groupId: string,
  data: AddGroupMembersInput,
) {
  const actor = await getActor(fastify, actorUserId)
  await getGroupInOrg(fastify, actor.organizationId, groupId)

  const users = await fastify.prisma.user.findMany({
    where: {
      id: { in: data.userIds },
      organizationId: actor.organizationId,
    },
    select: { id: true, role: true },
  })

  if (users.length !== data.userIds.length) {
    throw new Error('MEMBER_NOT_FOUND')
  }

  for (const u of users) {
    assertCanManageTarget(actor.role, u.role, u.id, actor.id)
  }

  await fastify.prisma.$transaction(async (tx) => {
    for (const u of users) {
      await tx.groupMembership.upsert({
        where: {
          userId_groupId: { userId: u.id, groupId },
        },
        create: { userId: u.id, groupId },
        update: {},
      })
    }

    await bumpUsersTokenVersion(
      tx,
      users.map((u) => u.id),
    )
  })

  return { ok: true, added: users.length }
}

export async function removeGroupMembers(
  fastify: FastifyInstance,
  actorUserId: string,
  groupId: string,
  data: RemoveGroupMembersInput,
) {
  const actor = await getActor(fastify, actorUserId)
  await getGroupInOrg(fastify, actor.organizationId, groupId)

  // نفس حماية addGroupMembers — من غير اشتراط وجود كل الأعضاء (الحذف idempotent)
  const users = await fastify.prisma.user.findMany({
    where: {
      id: { in: data.userIds },
      organizationId: actor.organizationId,
    },
    select: { id: true, role: true },
  })
  for (const u of users) {
    assertCanManageTarget(actor.role, u.role, u.id, actor.id)
  }

  await fastify.prisma.$transaction(async (tx) => {
    // العضويات اللي هتتشال فعلًا (نفس فلتر الحذف بالظبط)
    const removing = await tx.groupMembership.findMany({
      where: {
        groupId,
        userId: { in: data.userIds },
        user: { organizationId: actor.organizationId },
      },
      select: { userId: true },
    })

    await tx.groupMembership.deleteMany({
      where: {
        groupId,
        userId: { in: data.userIds },
        user: { organizationId: actor.organizationId },
      },
    })

    await bumpUsersTokenVersion(
      tx,
      removing.map((m) => m.userId),
    )
  })

  return { ok: true }
}

// ==================================================================
// Members
// ==================================================================

export async function listMembers(
  fastify: FastifyInstance,
  actorUserId: string,
  query: ListMembersQuery,
) {
  const actor = await getActor(fastify, actorUserId)

  const where = {
    organizationId: actor.organizationId,
    ...(query.role ? { role: query.role } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.q
      ? {
          OR: [
            { email: { contains: query.q, mode: 'insensitive' as const } },
            {
              fullName: { contains: query.q, mode: 'insensitive' as const },
            },
          ],
        }
      : {}),
    ...(query.groupId
      ? {
          groupMemberships: {
            some: { groupId: query.groupId },
          },
        }
      : {}),
  }

  const [total, users] = await Promise.all([
    fastify.prisma.user.count({ where }),
    fastify.prisma.user.findMany({
      where,
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
        invitedById: true,
        groupMemberships: {
          select: {
            group: {
              select: { id: true, name: true, permissions: true },
            },
          },
        },
        permissionOverrides: {
          select: { permission: true, isDeny: true },
        },
      },
      orderBy: [{ role: 'asc' }, { fullName: 'asc' }],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
  ])

  // الصلاحيات بتتحسب من نفس البيانات اللي اتجابت — من غير استعلامات إضافية
  const items = users.map((u) => ({
    id: u.id,
    email: u.email,
    fullName: u.fullName,
    role: u.role,
    isActive: u.isActive,
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt,
    invitedById: u.invitedById,
    groups: u.groupMemberships.map((m) => ({
      id: m.group.id,
      name: m.group.name,
    })),
    overrides: u.permissionOverrides,
    permissions: computeUserPermissions({
      role: u.role,
      groups: u.groupMemberships.map((m) => ({
        permissions: m.group.permissions,
      })),
      overrides: u.permissionOverrides,
    }),
  }))

  return {
    items,
    page: query.page,
    limit: query.limit,
    total,
  }
}

export async function getMember(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const user = await fastify.prisma.user.findFirst({
    where: {
      id: targetUserId,
      organizationId: actor.organizationId,
    },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      isActive: true,
      lastLoginAt: true,
      createdAt: true,
      invitedById: true,
      groupMemberships: {
        select: {
          group: {
            select: {
              id: true,
              name: true,
              permissions: true,
              isSystem: true,
            },
          },
        },
      },
      permissionOverrides: {
        select: {
          id: true,
          permission: true,
          isDeny: true,
          createdAt: true,
        },
      },
    },
  })

  if (!user) throw new Error('MEMBER_NOT_FOUND')

  const permissions = computeUserPermissions({
    role: user.role,
    groups: user.groupMemberships.map((m) => ({
      permissions: m.group.permissions,
    })),
    overrides: user.permissionOverrides,
  })

  return {
    ...user,
    groups: user.groupMemberships.map((m) => m.group),
    // نفس شكل القائمة (overrides)؛ permissionOverrides محفوظ للتوافق مع القديم
    overrides: user.permissionOverrides,
    permissions,
  }
}

export async function updateMemberRole(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
  data: UpdateMemberRoleInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )

  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  if (target.role === 'OWNER') {
    throw new Error('CANNOT_MODIFY_OWNER')
  }
  if (targetUserId === actorUserId && actor.role === 'ADMIN') {
    // أدمن يقدر يغيّر دوره لتحت بمخاطره — نسمح
  }

  await fastify.prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: targetUserId },
      data: { role: data.role },
    })

    if (target.role !== data.role) {
      await bumpUserTokenVersion(tx, targetUserId)
    }
  })

  // Return full member (same shape as getMember) so clients keep groups/overrides/permissions
  return getMember(fastify, actorUserId, targetUserId)
}

export async function setMemberGroups(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
  data: SetMemberGroupsInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  const groups =
    data.groupIds.length === 0
      ? []
      : await fastify.prisma.permissionGroup.findMany({
          where: {
            id: { in: data.groupIds },
            organizationId: actor.organizationId,
          },
          select: { id: true },
        })

  if (groups.length !== data.groupIds.length) {
    throw new Error('GROUP_NOT_FOUND')
  }

  await fastify.prisma.$transaction(async (tx) => {
    await tx.groupMembership.deleteMany({
      where: { userId: targetUserId },
    })
    if (groups.length > 0) {
      await tx.groupMembership.createMany({
        data: groups.map((g) => ({
          userId: targetUserId,
          groupId: g.id,
        })),
      })
    }

    await bumpUserTokenVersion(tx, targetUserId)
  })

  return getMember(fastify, actorUserId, targetUserId)
}

export async function deactivateMember(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )

  if (targetUserId === actorUserId) {
    throw new Error('CANNOT_DEACTIVATE_SELF')
  }
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)
  if (target.role === 'OWNER') {
    throw new Error('CANNOT_MODIFY_OWNER')
  }

  await fastify.prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: targetUserId },
      data: { isActive: false },
    })

    if (target.isActive) {
      await bumpUserTokenVersion(tx, targetUserId)
    }
  })

  return { ok: true }
}

export async function activateMember(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  await fastify.prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: targetUserId },
      data: { isActive: true },
    })

    if (!target.isActive) {
      await bumpUserTokenVersion(tx, targetUserId)
    }
  })

  return { ok: true }
}

// ==================================================================
// Overrides
// ==================================================================

export async function setUserOverrides(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
  data: SetUserOverridesInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  await fastify.prisma.$transaction(async (tx) => {
    await tx.userPermissionOverride.deleteMany({
      where: { userId: targetUserId },
    })
    if (data.overrides.length > 0) {
      await tx.userPermissionOverride.createMany({
        data: data.overrides.map((o) => ({
          userId: targetUserId,
          permission: o.permission,
          isDeny: o.isDeny,
        })),
      })
    }

    await bumpUserTokenVersion(tx, targetUserId)
  })

  return getMember(fastify, actorUserId, targetUserId)
}

export async function upsertUserOverride(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
  data: UpsertUserOverrideInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  await fastify.prisma.$transaction(async (tx) => {
    const existing = await tx.userPermissionOverride.findUnique({
      where: {
        userId_permission: {
          userId: targetUserId,
          permission: data.permission,
        },
      },
      select: { isDeny: true },
    })

    await tx.userPermissionOverride.upsert({
      where: {
        userId_permission: {
          userId: targetUserId,
          permission: data.permission,
        },
      },
      create: {
        userId: targetUserId,
        permission: data.permission,
        isDeny: data.isDeny,
      },
      update: { isDeny: data.isDeny },
    })

    if (!existing || existing.isDeny !== data.isDeny) {
      await bumpUserTokenVersion(tx, targetUserId)
    }
  })

  return getMember(fastify, actorUserId, targetUserId)
}

export async function deleteUserOverride(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
  permission: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)

  await fastify.prisma.$transaction(async (tx) => {
    const removed = await tx.userPermissionOverride.deleteMany({
      where: { userId: targetUserId, permission },
    })

    if (removed.count > 0) {
      await bumpUserTokenVersion(tx, targetUserId)
    }
  })

  return getMember(fastify, actorUserId, targetUserId)
}

// ==================================================================
// Invites
// ==================================================================

export async function listInvites(
  fastify: FastifyInstance,
  actorUserId: string,
  query: ListInvitesQuery,
) {
  const actor = await getActor(fastify, actorUserId)

  // تعليم المنتهي تلقائيًا
  await fastify.prisma.teamInvite.updateMany({
    where: {
      organizationId: actor.organizationId,
      status: 'PENDING',
      expiresAt: { lt: new Date() },
    },
    data: { status: 'EXPIRED' },
  })

  const where = {
    organizationId: actor.organizationId,
    ...(query.status
      ? { status: query.status as TeamInviteStatus }
      : {}),
  }

  const [total, items] = await Promise.all([
    fastify.prisma.teamInvite.count({ where }),
    fastify.prisma.teamInvite.findMany({
      where,
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        expiresAt: true,
        usedAt: true,
        initialGroupIds: true,
        createdAt: true,
        invitedBy: {
          select: { id: true, fullName: true, email: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip: (query.page - 1) * query.limit,
      take: query.limit,
    }),
  ])

  return { items, page: query.page, limit: query.limit, total }
}

export async function createTeamInvite(
  fastify: FastifyInstance,
  actorUserId: string,
  data: CreateTeamInviteInput,
) {
  const actor = await getActor(fastify, actorUserId)
  const org = await fastify.prisma.organization.findUnique({
    where: { id: actor.organizationId },
    select: { id: true, name: true, isActive: true },
  })
  if (!org?.isActive) throw new Error('ORGANIZATION_DISABLED')

  if (data.role === 'OWNER') throw new Error('CANNOT_ASSIGN_OWNER')

  const existingUser = await fastify.prisma.user.findUnique({
    where: { email: data.email },
  })
  if (existingUser) {
    if (existingUser.organizationId === actor.organizationId) {
      throw new Error('USER_ALREADY_IN_ORG')
    }
    throw new Error('EMAIL_ALREADY_EXISTS')
  }

  const pending = await fastify.prisma.teamInvite.findFirst({
    where: {
      organizationId: actor.organizationId,
      email: data.email,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  })
  if (pending) throw new Error('INVITE_ALREADY_PENDING')

  // تحقق المجموعات تابعة لنفس المنظمة
  const groupIds = data.initialGroupIds ?? []
  if (groupIds.length > 0) {
    const count = await fastify.prisma.permissionGroup.count({
      where: {
        id: { in: groupIds },
        organizationId: actor.organizationId,
      },
    })
    if (count !== groupIds.length) throw new Error('GROUP_NOT_FOUND')
  }

  const hours = inviteTtlHours(data.expiresInHours)
  const token = generateInviteToken()
  const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000)

  const invite = await fastify.prisma.teamInvite.create({
    data: {
      email: data.email,
      token,
      role: data.role,
      status: 'PENDING',
      expiresAt,
      initialGroupIds: groupIds,
      organizationId: actor.organizationId,
      invitedById: actor.id,
    },
  })

  const emailResult = await sendTeamInviteEmail({
    to: data.email,
    inviteToken: token,
    organizationName: org.name,
    inviterName: actor.fullName,
    role: data.role,
    expiresInHours: hours,
  })

  return {
    invite: {
      id: invite.id,
      email: invite.email,
      role: invite.role,
      status: invite.status,
      expiresAt: invite.expiresAt,
      initialGroupIds: invite.initialGroupIds,
      createdAt: invite.createdAt,
    },
    email: {
      ok: emailResult.ok,
      skipped: emailResult.skipped ?? false,
      id: emailResult.id,
      acceptUrl: emailResult.acceptUrl,
      error: emailResult.error,
    },
  }
}

export async function resendTeamInvite(
  fastify: FastifyInstance,
  actorUserId: string,
  inviteId: string,
  data: ResendTeamInviteInput = {},
) {
  const actor = await getActor(fastify, actorUserId)
  const invite = await fastify.prisma.teamInvite.findFirst({
    where: {
      id: inviteId,
      organizationId: actor.organizationId,
    },
    include: {
      organization: { select: { name: true, isActive: true } },
    },
  })

  if (!invite) throw new Error('INVITE_NOT_FOUND')
  if (invite.status === 'ACCEPTED') throw new Error('INVITE_ALREADY_USED')
  if (invite.status === 'REVOKED') throw new Error('INVITE_REVOKED')
  if (!invite.organization.isActive) throw new Error('ORGANIZATION_DISABLED')

  const hours = inviteTtlHours(data.expiresInHours)
  const token = generateInviteToken()
  const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000)

  const updated = await fastify.prisma.teamInvite.update({
    where: { id: invite.id },
    data: {
      token,
      status: 'PENDING',
      expiresAt,
      usedAt: null,
    },
  })

  const emailResult = await sendTeamInviteEmail({
    to: updated.email,
    inviteToken: token,
    organizationName: invite.organization.name,
    inviterName: actor.fullName,
    role: updated.role,
    expiresInHours: hours,
  })

  return {
    invite: {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      status: updated.status,
      expiresAt: updated.expiresAt,
    },
    email: {
      ok: emailResult.ok,
      skipped: emailResult.skipped ?? false,
      acceptUrl: emailResult.acceptUrl,
      error: emailResult.error,
    },
  }
}

export async function revokeTeamInvite(
  fastify: FastifyInstance,
  actorUserId: string,
  inviteId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const invite = await fastify.prisma.teamInvite.findFirst({
    where: {
      id: inviteId,
      organizationId: actor.organizationId,
    },
  })

  if (!invite) throw new Error('INVITE_NOT_FOUND')
  if (invite.status === 'ACCEPTED') throw new Error('INVITE_ALREADY_USED')

  await fastify.prisma.teamInvite.update({
    where: { id: invite.id },
    data: { status: 'REVOKED' },
  })

  return { ok: true }
}

// ==================================================================
// اختياري: إعادة إصدار توكن لعضو بعد تغيير صلاحياته
// (الفرونت يعتمد على login من جديد أو X-Access-Token refresh)
// ==================================================================

export async function issueRefreshedTokenForMember(
  fastify: FastifyInstance,
  actorUserId: string,
  targetUserId: string,
) {
  const actor = await getActor(fastify, actorUserId)
  const target = await getMemberInOrg(
    fastify,
    actor.organizationId,
    targetUserId,
  )
  // التوكن اللي بيرجع بصلاحيات العضو المستهدف — لازم نفس حماية باقي عمليات الإدارة
  assertCanManageTarget(actor.role, target.role, target.id, actor.id)
  if (target.role === 'OWNER') {
    throw new Error('CANNOT_MODIFY_OWNER')
  }
  const token = await refreshTokenForUser(fastify, targetUserId)
  return { token }
}

// ------------------------------------------------------------------
// تصدير موحّد
// ------------------------------------------------------------------

export default {
  getPermissionsCatalog,
  ensureSystemGroups,
  listGroups,
  getGroup,
  createGroup,
  updateGroup,
  deleteGroup,
  addGroupMembers,
  removeGroupMembers,
  listMembers,
  getMember,
  updateMemberRole,
  setMemberGroups,
  deactivateMember,
  activateMember,
  setUserOverrides,
  upsertUserOverride,
  deleteUserOverride,
  listInvites,
  createTeamInvite,
  resendTeamInvite,
  revokeTeamInvite,
  getMemberEffectivePermissions,
  issueRefreshedTokenForMember,
}