// frontend/src/services/teamService.ts
// ==================================================================
// Zero Plus - Team Management Service
// مطابق لـ backend/src/modules/team (team.routes.ts / team.service.ts / team.schema.ts)
//
// عقد الـ Backend (كل الردود): { success: true, data: ... }
//   - قوائم (members / groups / invites): data = { items, page, limit, total }
//   - عضو (GET/PATCH role/PUT groups/overrides): data = عضو كامل
//       { id, email, fullName, role, isActive, lastLoginAt, createdAt, invitedById,
//         groups[], overrides[], permissions[] }   (+ حقول Prisma الخام الزيادة بنتجاهلها)
//   - activate / deactivate / deleteGroup / removeGroupMembers / revokeInvite: data = { ok: true }
//   - addGroupMembers: data = { ok: true, added }
//   - createGroup / updateGroup: data = صف Prisma خام (بدون membersCount)
//   - getGroup: data = مجموعة + members[] (بيانات مستخدم مختصرة بس)
//   - createInvite / resendInvite: data = { invite, email }
//   - الأخطاء: { success: false, error: { code, message, messageAr, details? } }
//
// كل unwrap والتحقق من الشكل بيحصل هنا فقط. لو الرد مش مطابق للعقد بنرمي
// TeamContractError بدل ما نخمّن قيم (مثلاً ما نفترضش role = VIEWER).
// الاستثناء الوحيد: المصفوفات (groups / overrides / permissions / items الداخلية)
// لو جت null أو غايبة بتتحوّل لـ [].
// ==================================================================

import api from "./api";
import { cleanParams } from "./types";

// ==================================================================
// Envelope + contract helpers
// ==================================================================

export interface PaginatedResponse<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

/** الرد من الـ Backend مش مطابق للعقد (شكل غير متوقع) — خطأ برمجي/نشر، مش خطأ مستخدم */
export class TeamContractError extends Error {
  readonly endpoint: string;
  constructor(endpoint: string, detail: string) {
    super(`[team] ${endpoint}: ${detail}`);
    this.name = "TeamContractError";
    this.endpoint = endpoint;
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** يفكّ { success, data } ويتأكد إن الغلاف سليم */
function unwrap(
  res: { data?: unknown } | undefined,
  endpoint: string,
): unknown {
  const body = res?.data;
  if (
    !isObj(body) ||
    body.success !== true ||
    !("data" in body) ||
    body.data == null
  ) {
    throw new TeamContractError(
      endpoint,
      "expected { success: true, data } envelope",
    );
  }
  return body.data;
}

function obj(v: unknown, endpoint: string, what: string): Obj {
  if (!isObj(v))
    throw new TeamContractError(endpoint, `${what} is not an object`);
  return v;
}

function str(o: Obj, key: string, endpoint: string): string {
  const v = o[key];
  if (typeof v !== "string")
    throw new TeamContractError(endpoint, `field "${key}" must be a string`);
  return v;
}

function strOrNull(o: Obj, key: string, endpoint: string): string | null {
  const v = o[key];
  if (v == null) return null;
  if (typeof v !== "string")
    throw new TeamContractError(
      endpoint,
      `field "${key}" must be a string or null`,
    );
  return v;
}

function bool(o: Obj, key: string, endpoint: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean")
    throw new TeamContractError(endpoint, `field "${key}" must be a boolean`);
  return v;
}

function num(o: Obj, key: string, endpoint: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TeamContractError(endpoint, `field "${key}" must be a number`);
  }
  return v;
}

/** null/undefined → []، أي نوع تاني غير Array → خطأ عقد */
function list(o: Obj, key: string, endpoint: string): unknown[] {
  const v = o[key];
  if (v == null) return [];
  if (!Array.isArray(v))
    throw new TeamContractError(endpoint, `field "${key}" must be an array`);
  return v;
}

function strList(o: Obj, key: string, endpoint: string): string[] {
  return list(o, key, endpoint).map((x) => {
    if (typeof x !== "string")
      throw new TeamContractError(
        endpoint,
        `"${key}" must contain strings only`,
      );
    return x;
  });
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  key: string,
  endpoint: string,
): T {
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  ) {
    throw new TeamContractError(
      endpoint,
      `field "${key}" has unexpected value`,
    );
  }
  return value as T;
}

function normalizePage<T>(
  data: unknown,
  endpoint: string,
  mapItem: (raw: unknown) => T,
): PaginatedResponse<T> {
  const o = obj(data, endpoint, "data");
  if (!Array.isArray(o.items))
    throw new TeamContractError(endpoint, 'field "items" must be an array');
  return {
    items: o.items.map(mapItem),
    page: num(o, "page", endpoint),
    limit: num(o, "limit", endpoint),
    total: num(o, "total", endpoint),
  };
}

/** { ok: true } */
function expectOk(data: unknown, endpoint: string): void {
  if (!isObj(data) || data.ok !== true)
    throw new TeamContractError(endpoint, "expected { ok: true }");
}

// ==================================================================
// Types — Members
// ==================================================================

export type TeamRole = "OWNER" | "ADMIN" | "ANALYST" | "VIEWER";
export type EditableRole = "ADMIN" | "ANALYST" | "VIEWER";

const TEAM_ROLES: readonly TeamRole[] = ["OWNER", "ADMIN", "ANALYST", "VIEWER"];

export interface GroupSummary {
  id: string;
  name: string;
  /** GET /members/:id فقط */
  permissions?: string[];
  /** GET /members/:id فقط */
  isSystem?: boolean;
}

export interface Override {
  permission: string;
  isDeny: boolean;
  /** GET /members/:id فقط */
  id?: string;
  createdAt?: string;
}

export interface TeamMember {
  id: string;
  email: string;
  fullName: string;
  role: TeamRole;
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  invitedById: string | null;
  groups: GroupSummary[];
  overrides: Override[];
  permissions: string[];
}

export interface ListMembersParams {
  q?: string;
  role?: TeamRole;
  groupId?: string;
  isActive?: boolean;
  page?: number;
  limit?: number;
}

// ==================================================================
// Types — Groups
// ==================================================================

export interface TeamGroup {
  id: string;
  name: string;
  description: string | null;
  permissions: string[];
  isSystem: boolean;
  membersCount: number;
  createdAt: string;
  updatedAt: string;
}

/** مستخدم داخل GET /groups/:id — بيانات مختصرة فقط (مفيش groups/overrides/permissions) */
export interface GroupMemberUser {
  id: string;
  email: string;
  fullName: string;
  role: TeamRole;
  isActive: boolean;
}

export interface TeamGroupDetail extends TeamGroup {
  members: GroupMemberUser[];
}

export interface ListGroupsParams {
  q?: string;
  page?: number;
  limit?: number;
}

export interface CreateGroupBody {
  name: string;
  description?: string | null;
  permissions: string[];
}

export interface UpdateGroupBody {
  name?: string;
  description?: string | null;
  permissions?: string[];
}

// ==================================================================
// Types — Invites
// ==================================================================

export type InviteStatus = "PENDING" | "ACCEPTED" | "EXPIRED" | "REVOKED";

const INVITE_STATUSES: readonly InviteStatus[] = [
  "PENDING",
  "ACCEPTED",
  "EXPIRED",
  "REVOKED",
];

export interface InviteSender {
  id: string;
  fullName: string;
  email: string;
}

/** عنصر في GET /team/invites */
export interface TeamInvite {
  id: string;
  email: string;
  role: TeamRole;
  status: InviteStatus;
  expiresAt: string;
  createdAt: string;
  usedAt: string | null;
  initialGroupIds: string[];
  invitedBy: InviteSender | null;
}

/** الدعوة داخل رد create/resend (حقول أقل من القائمة) */
export interface InviteSummary {
  id: string;
  email: string;
  role: TeamRole;
  status: InviteStatus;
  expiresAt: string;
  /** create فقط */
  createdAt?: string;
  /** create فقط */
  initialGroupIds?: string[];
}

export interface InviteEmailResult {
  ok: boolean;
  skipped: boolean;
  /** create فقط */
  id?: string;
  /** بتظهر لما الإيميل متعطّل (dev) */
  acceptUrl?: string;
  error?: string;
}

/** رد createInvite و resendInvite */
export interface InviteDeliveryResult {
  invite: InviteSummary;
  email: InviteEmailResult;
}

/** @deprecated استخدم InviteDeliveryResult */
export type CreateInviteResult = InviteDeliveryResult;

export interface ListInvitesParams {
  status?: InviteStatus;
  page?: number;
  limit?: number;
}

export interface CreateInviteBody {
  email: string;
  role?: EditableRole;
  initialGroupIds?: string[];
  expiresInHours?: number;
}

// ==================================================================
// Types — Permissions Catalog
// ==================================================================

export interface PermissionEntry {
  id: string;
  en: string;
  ar: string;
}

export interface SystemGroupTemplate {
  name: string;
  description: string;
  permissions: string[];
}

export interface PermissionsCatalog {
  permissions: PermissionEntry[];
  systemGroupTemplates: SystemGroupTemplate[];
}

// ==================================================================
// Normalizers
// ==================================================================

function normalizeGroupSummary(raw: unknown, ep: string): GroupSummary {
  const g = obj(raw, ep, "group");
  const out: GroupSummary = { id: str(g, "id", ep), name: str(g, "name", ep) };
  if (g.permissions != null) out.permissions = strList(g, "permissions", ep);
  if (typeof g.isSystem === "boolean") out.isSystem = g.isSystem;
  return out;
}

function normalizeOverride(raw: unknown, ep: string): Override {
  const o = obj(raw, ep, "override");
  const out: Override = {
    permission: str(o, "permission", ep),
    isDeny: bool(o, "isDeny", ep),
  };
  if (typeof o.id === "string") out.id = o.id;
  if (typeof o.createdAt === "string") out.createdAt = o.createdAt;
  return out;
}

function normalizeMember(raw: unknown, ep: string): TeamMember {
  const m = obj(raw, ep, "member");
  return {
    id: str(m, "id", ep),
    email: str(m, "email", ep),
    fullName: strOrNull(m, "fullName", ep) ?? "",
    role: oneOf(m.role, TEAM_ROLES, "role", ep),
    isActive: bool(m, "isActive", ep),
    lastLoginAt: strOrNull(m, "lastLoginAt", ep),
    createdAt: str(m, "createdAt", ep),
    invitedById: strOrNull(m, "invitedById", ep),
    groups: list(m, "groups", ep).map((g) => normalizeGroupSummary(g, ep)),
    overrides: list(m, "overrides", ep).map((o) => normalizeOverride(o, ep)),
    permissions: strList(m, "permissions", ep),
  };
}

function normalizeGroup(
  raw: unknown,
  ep: string,
  membersCount: number,
): TeamGroup {
  const g = obj(raw, ep, "group");
  return {
    id: str(g, "id", ep),
    name: str(g, "name", ep),
    description: strOrNull(g, "description", ep),
    permissions: strList(g, "permissions", ep),
    isSystem: bool(g, "isSystem", ep),
    membersCount,
    createdAt: str(g, "createdAt", ep),
    updatedAt: str(g, "updatedAt", ep),
  };
}

function normalizeGroupListItem(raw: unknown, ep: string): TeamGroup {
  const g = obj(raw, ep, "group");
  return normalizeGroup(g, ep, num(g, "membersCount", ep));
}

function normalizeGroupMemberUser(raw: unknown, ep: string): GroupMemberUser {
  const u = obj(raw, ep, "group member");
  return {
    id: str(u, "id", ep),
    email: str(u, "email", ep),
    fullName: strOrNull(u, "fullName", ep) ?? "",
    role: oneOf(u.role, TEAM_ROLES, "role", ep),
    isActive: bool(u, "isActive", ep),
  };
}

function normalizeGroupDetail(raw: unknown, ep: string): TeamGroupDetail {
  const g = obj(raw, ep, "group");
  const members = list(g, "members", ep).map((u) =>
    normalizeGroupMemberUser(u, ep),
  );
  return { ...normalizeGroup(g, ep, members.length), members };
}

function normalizeInviteSummary(raw: unknown, ep: string): InviteSummary {
  const i = obj(raw, ep, "invite");
  const out: InviteSummary = {
    id: str(i, "id", ep),
    email: str(i, "email", ep),
    role: oneOf(i.role, TEAM_ROLES, "role", ep),
    status: oneOf(i.status, INVITE_STATUSES, "status", ep),
    expiresAt: str(i, "expiresAt", ep),
  };
  if (typeof i.createdAt === "string") out.createdAt = i.createdAt;
  if (Array.isArray(i.initialGroupIds))
    out.initialGroupIds = strList(i, "initialGroupIds", ep);
  return out;
}

function normalizeInvite(raw: unknown, ep: string): TeamInvite {
  const i = obj(raw, ep, "invite");
  let invitedBy: InviteSender | null = null;
  if (i.invitedBy != null) {
    const s = obj(i.invitedBy, ep, "invitedBy");
    invitedBy = {
      id: str(s, "id", ep),
      fullName: strOrNull(s, "fullName", ep) ?? "",
      email: str(s, "email", ep),
    };
  }
  return {
    ...normalizeInviteSummary(i, ep),
    createdAt: str(i, "createdAt", ep),
    usedAt: strOrNull(i, "usedAt", ep),
    initialGroupIds: strList(i, "initialGroupIds", ep),
    invitedBy,
  };
}

function normalizeDelivery(raw: unknown, ep: string): InviteDeliveryResult {
  const d = obj(raw, ep, "data");
  const e = obj(d.email, ep, "email");
  const email: InviteEmailResult = {
    ok: bool(e, "ok", ep),
    skipped: e.skipped === true,
  };
  if (typeof e.id === "string") email.id = e.id;
  if (typeof e.acceptUrl === "string") email.acceptUrl = e.acceptUrl;
  if (typeof e.error === "string") email.error = e.error;
  return { invite: normalizeInviteSummary(d.invite, ep), email };
}

// ==================================================================
// Members API
// ==================================================================

export async function listMembers(
  params: ListMembersParams = {},
): Promise<PaginatedResponse<TeamMember>> {
  const ep = "GET /team/members";
  const res = await api.get("/team/members", { params: cleanParams(params) });
  return normalizePage(unwrap(res, ep), ep, (x) => normalizeMember(x, ep));
}

export async function getMember(userId: string): Promise<TeamMember> {
  const ep = "GET /team/members/:userId";
  const res = await api.get(`/team/members/${userId}`);
  return normalizeMember(unwrap(res, ep), ep);
}

/** الـ Backend بيرجّع العضو كامل (getMember) بعد التحديث */
export async function updateMemberRole(
  userId: string,
  role: EditableRole,
): Promise<TeamMember> {
  const ep = "PATCH /team/members/:userId";
  const res = await api.patch(`/team/members/${userId}`, { role });
  return normalizeMember(unwrap(res, ep), ep);
}

export async function setMemberGroups(
  userId: string,
  groupIds: string[],
): Promise<TeamMember> {
  const ep = "PUT /team/members/:userId/groups";
  const res = await api.put(`/team/members/${userId}/groups`, { groupIds });
  return normalizeMember(unwrap(res, ep), ep);
}

/** رد الـ Backend: { ok: true } — مش عضو. حدّث العضو بـ getMember(). */
export async function deactivateMember(userId: string): Promise<{ ok: true }> {
  const ep = "POST /team/members/:userId/deactivate";
  const res = await api.post(`/team/members/${userId}/deactivate`);
  expectOk(unwrap(res, ep), ep);
  return { ok: true };
}

/** رد الـ Backend: { ok: true } — مش عضو. حدّث العضو بـ getMember(). */
export async function activateMember(userId: string): Promise<{ ok: true }> {
  const ep = "POST /team/members/:userId/activate";
  const res = await api.post(`/team/members/${userId}/activate`);
  expectOk(unwrap(res, ep), ep);
  return { ok: true };
}

/** استبدال كامل للـ overrides */
export async function setMemberOverrides(
  userId: string,
  overrides: Override[],
): Promise<TeamMember> {
  const ep = "PUT /team/members/:userId/overrides";
  const body = {
    overrides: overrides.map(({ permission, isDeny }) => ({
      permission,
      isDeny,
    })),
  };
  const res = await api.put(`/team/members/${userId}/overrides`, body);
  return normalizeMember(unwrap(res, ep), ep);
}

/** إضافة/تعديل استثناء واحد */
export async function patchMemberOverride(
  userId: string,
  override: Override,
): Promise<TeamMember> {
  const ep = "PATCH /team/members/:userId/overrides";
  const res = await api.patch(`/team/members/${userId}/overrides`, {
    permission: override.permission,
    isDeny: override.isDeny,
  });
  return normalizeMember(unwrap(res, ep), ep);
}

/** حذف استثناء واحد */
export async function deleteMemberOverride(
  userId: string,
  permission: string,
): Promise<TeamMember> {
  const ep = "DELETE /team/members/:userId/overrides";
  const res = await api.delete(`/team/members/${userId}/overrides`, {
    data: { permission },
  });
  return normalizeMember(unwrap(res, ep), ep);
}

/** تجديد توكن عضو بعد تغيير صلاحياته */
export async function refreshMemberToken(
  userId: string,
): Promise<{ token: string }> {
  const ep = "POST /team/members/:userId/refresh-token";
  const res = await api.post(`/team/members/${userId}/refresh-token`);
  const d = obj(unwrap(res, ep), ep, "data");
  return { token: str(d, "token", ep) };
}

// ==================================================================
// Groups API
// ==================================================================

/** دايمًا { items: TeamGroup[], page, limit, total } — أو TeamContractError لو الرد مش مطابق */
export async function listGroups(
  params: ListGroupsParams = {},
): Promise<PaginatedResponse<TeamGroup>> {
  const ep = "GET /team/groups";
  const res = await api.get("/team/groups", { params: cleanParams(params) });
  return normalizePage(unwrap(res, ep), ep, (x) =>
    normalizeGroupListItem(x, ep),
  );
}

export async function getGroup(groupId: string): Promise<TeamGroupDetail> {
  const ep = "GET /team/groups/:groupId";
  const res = await api.get(`/team/groups/${groupId}`);
  return normalizeGroupDetail(unwrap(res, ep), ep);
}

/** الـ Backend بيرجّع صف المجموعة بدون membersCount — مجموعة جديدة = 0 أعضاء */
export async function createGroup(body: CreateGroupBody): Promise<TeamGroup> {
  const ep = "POST /team/groups";
  const res = await api.post("/team/groups", body);
  return normalizeGroup(unwrap(res, ep), ep, 0);
}

/**
 * الـ Backend بيرجّع صف المجموعة بدون membersCount، فبنقرأ المجموعة تاني
 * عشان العدد يطلع صح بدل ما نفترضه.
 */
export async function updateGroup(
  groupId: string,
  body: UpdateGroupBody,
): Promise<TeamGroup> {
  const ep = "PATCH /team/groups/:groupId";
  const res = await api.patch(`/team/groups/${groupId}`, body);
  unwrap(res, ep);
  const { members: _members, ...group } = await getGroup(groupId);
  return group;
}

export async function deleteGroup(groupId: string): Promise<{ ok: true }> {
  const ep = "DELETE /team/groups/:groupId";
  const res = await api.delete(`/team/groups/${groupId}`);
  expectOk(unwrap(res, ep), ep);
  return { ok: true };
}

export async function addGroupMembers(
  groupId: string,
  userIds: string[],
): Promise<{ added: number }> {
  const ep = "POST /team/groups/:groupId/members";
  const res = await api.post(`/team/groups/${groupId}/members`, { userIds });
  const d = obj(unwrap(res, ep), ep, "data");
  expectOk(d, ep);
  return { added: num(d, "added", ep) };
}

export async function removeGroupMembers(
  groupId: string,
  userIds: string[],
): Promise<{ ok: true }> {
  const ep = "DELETE /team/groups/:groupId/members";
  const res = await api.delete(`/team/groups/${groupId}/members`, {
    data: { userIds },
  });
  expectOk(unwrap(res, ep), ep);
  return { ok: true };
}

// ==================================================================
// Invites API
// ==================================================================

export async function listInvites(
  params: ListInvitesParams = {},
): Promise<PaginatedResponse<TeamInvite>> {
  const ep = "GET /team/invites";
  const res = await api.get("/team/invites", { params: cleanParams(params) });
  return normalizePage(unwrap(res, ep), ep, (x) => normalizeInvite(x, ep));
}

export async function createInvite(
  body: CreateInviteBody,
): Promise<InviteDeliveryResult> {
  const ep = "POST /team/invites";
  const res = await api.post("/team/invites", body);
  return normalizeDelivery(unwrap(res, ep), ep);
}

/** الـ Backend بيرجّع { invite, email } (مش TeamInvite) */
export async function resendInvite(
  inviteId: string,
  expiresInHours?: number,
): Promise<InviteDeliveryResult> {
  const ep = "POST /team/invites/:inviteId/resend";
  const res = await api.post(
    `/team/invites/${inviteId}/resend`,
    expiresInHours !== undefined ? { expiresInHours } : {},
  );
  return normalizeDelivery(unwrap(res, ep), ep);
}

export async function revokeInvite(inviteId: string): Promise<{ ok: true }> {
  const ep = "POST /team/invites/:inviteId/revoke";
  const res = await api.post(`/team/invites/${inviteId}/revoke`);
  expectOk(unwrap(res, ep), ep);
  return { ok: true };
}

// ==================================================================
// Permissions Catalog & System Groups
// ==================================================================

export async function getPermissionsCatalog(): Promise<PermissionsCatalog> {
  const ep = "GET /team/permissions-catalog";
  const res = await api.get("/team/permissions-catalog");
  const d = obj(unwrap(res, ep), ep, "data");
  return {
    permissions: list(d, "permissions", ep).map((raw) => {
      const p = obj(raw, ep, "permission");
      return {
        id: str(p, "id", ep),
        en: str(p, "en", ep),
        ar: str(p, "ar", ep),
      };
    }),
    systemGroupTemplates: list(d, "systemGroupTemplates", ep).map((raw) => {
      const t = obj(raw, ep, "template");
      return {
        name: str(t, "name", ep),
        description: strOrNull(t, "description", ep) ?? "",
        permissions: strList(t, "permissions", ep),
      };
    }),
  };
}

export async function ensureSystemGroups(): Promise<{ created: number }> {
  const ep = "POST /team/ensure-system-groups";
  const res = await api.post("/team/ensure-system-groups");
  const d = obj(unwrap(res, ep), ep, "data");
  return { created: num(d, "created", ep) };
}

// ==================================================================
// Error helper
// الـ Backend: { success:false, error:{ code, message, messageAr, details? } }
// ==================================================================

export type TeamErrorLang = "ar" | "en";

function currentLang(): TeamErrorLang {
  if (typeof document !== "undefined") {
    const l = document.documentElement.lang?.toLowerCase();
    if (l) return l.startsWith("ar") ? "ar" : "en";
  }
  return "ar";
}

/** كود الخطأ من الـ Backend (مثلاً GROUP_NAME_EXISTS) لو موجود */
export function getTeamErrorCode(error: unknown): string | null {
  const code = (
    error as { response?: { data?: { error?: { code?: unknown } } } }
  )?.response?.data?.error?.code;
  return typeof code === "string" ? code : null;
}

/**
 * يرجّع messageAr لو اللغة عربي (وإلا message). بدون رسالة من الـ Backend
 * بيرجّع fallback اللي بعته الـ caller (المفروض مترجم بـ i18n).
 * TeamContractError ما بيتعرضش للمستخدم — بيتسجل في الـ Console ويرجع fallback.
 */
export function getTeamErrorMessage(
  error: unknown,
  fallback?: string,
  lang: TeamErrorLang = currentLang(),
): string {
  const defaultMsg =
    fallback ?? (lang === "ar" ? "حدث خطأ" : "Something went wrong");

  if (error instanceof TeamContractError) {
    console.error(error);
    return defaultMsg;
  }

  if (isObj(error)) {
    const e = error as {
      response?: {
        data?: {
          error?: { messageAr?: string; message?: string };
          message?: string;
        };
      };
      message?: string;
    };
    const be = e.response?.data?.error;
    const picked =
      lang === "ar"
        ? (be?.messageAr ?? be?.message)
        : (be?.message ?? be?.messageAr);
    if (picked) return picked;
    const generic = e.response?.data?.message ?? e.message;
    if (generic) return generic;
  }
  return defaultMsg;
}

// ==================================================================
// Default export
// ==================================================================

const teamService = {
  listMembers,
  getMember,
  updateMemberRole,
  setMemberGroups,
  deactivateMember,
  activateMember,
  setMemberOverrides,
  patchMemberOverride,
  deleteMemberOverride,
  refreshMemberToken,
  listGroups,
  getGroup,
  createGroup,
  updateGroup,
  deleteGroup,
  addGroupMembers,
  removeGroupMembers,
  listInvites,
  createInvite,
  resendInvite,
  revokeInvite,
  getPermissionsCatalog,
  ensureSystemGroups,
  getTeamErrorMessage,
  getTeamErrorCode,
};

export default teamService;
