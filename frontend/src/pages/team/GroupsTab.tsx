// frontend/src/pages/team/GroupsTab.tsx
// ==================================================================
// تبويب مجموعات الصلاحيات — عرض / تفاصيل / إنشاء / تعديل / حذف / إدارة الأعضاء
// كل الإجراءات مربوطة بـ teamService (API حقيقي)، والتحقق من شكل الردود بيتم هناك.
//
// عقد الـ Backend (راجع team.service.ts):
//   GET    /team/groups            → { items: [{ …group, membersCount }], page, limit, total }
//   GET    /team/groups/:id        → { …group, members: [{ id, email, fullName, role, isActive }] }  (بدون membersCount)
//   POST   /team/groups            → صف المجموعة (membersCount = 0)
//   PATCH  /team/groups/:id        → المجموعة بعد التحديث (الـ Service بيعيد قراءتها)
//   DELETE /team/groups/:id        → { ok: true }
//   POST   /team/groups/:id/members   { userIds } → { ok, added }
//   DELETE /team/groups/:id/members   { userIds } → { ok }
// ==================================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Layers,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Modal,
  TextInput,
} from "../../components/ui/kit";
import { useDebounce } from "../../hooks/useDebounce";
import {
  addGroupMembers,
  createGroup,
  deleteGroup,
  getGroup,
  getPermissionsCatalog,
  getTeamErrorMessage,
  listGroups,
  listMembers,
  removeGroupMembers,
  updateGroup,
  type GroupMemberUser,
  type PermissionsCatalog,
  type TeamGroup,
  type TeamGroupDetail,
  type TeamMember,
} from "../../services/teamService";
import useAuthStore, { selectHasPermission } from "../../store/authStore";
import { useNotice } from "./Notice";
import Pager from "./Pager";
import { formatRole, roleColor } from "./shared";

const LIMIT = 20;
// الـ Backend (createGroupSchema): الاسم 2–80 حرف، الوصف حتى 500
const NAME_MIN = 2;
const NAME_MAX = 80;
const DESC_MAX = 500;

type Notify = (type: "success" | "error", text: string) => void;

// ==================================================================
// Permission multi-select (label حسب لغة الواجهة)
// ==================================================================

function PermissionSelector({
  catalog,
  selected,
  onChange,
  disabled,
}: {
  catalog: PermissionsCatalog;
  selected: string[];
  onChange: (perms: string[]) => void;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation("team");
  const isAr = i18n.language?.startsWith("ar");
  const selectedSet = new Set(selected);

  const toggle = (perm: string) =>
    onChange(
      selectedSet.has(perm)
        ? selected.filter((p) => p !== perm)
        : [...selected, perm],
    );

  const allIds = catalog.permissions.map((p) => p.id);
  const allSelected =
    allIds.length > 0 && allIds.every((id) => selectedSet.has(id));

  return (
    <div className="space-y-1.5">
      <div className="flex justify-end">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange(allSelected ? [] : allIds)}
          className="text-xs text-cyan-400 hover:text-cyan-300 disabled:opacity-50"
        >
          {allSelected ? t("groups.clearAll") : t("groups.selectAll")}
        </button>
      </div>
      <div className="max-h-56 space-y-1 overflow-y-auto rounded-xl border border-white/8 bg-white/2 p-2">
        {catalog.permissions.map((p) => (
          <label
            key={p.id}
            className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 transition-colors ${
              disabled ? "opacity-50" : "hover:bg-white/5"
            } ${selectedSet.has(p.id) ? "bg-cyan-500/8" : ""}`}
          >
            <input
              type="checkbox"
              checked={selectedSet.has(p.id)}
              onChange={() => toggle(p.id)}
              disabled={disabled}
              className="h-3.5 w-3.5 rounded border-white/20 accent-cyan-400"
            />
            <div className="min-w-0">
              <p className="font-mono text-xs text-slate-300" dir="ltr">
                {p.id}
              </p>
              <p className="text-[11px] text-slate-500">{isAr ? p.ar : p.en}</p>
            </div>
          </label>
        ))}
      </div>
    </div>
  );
}

// ==================================================================
// Group Form (Create / Edit)
// ==================================================================

function GroupForm({
  group,
  catalog,
  catalogFailed,
  onRetryCatalog,
  onClose,
  onSaved,
}: {
  group: TeamGroup | null;
  catalog: PermissionsCatalog | null;
  catalogFailed: boolean;
  onRetryCatalog: () => void;
  onClose: () => void;
  onSaved: (isEdit: boolean) => void;
}) {
  const { t } = useTranslation("team");
  const isEdit = group !== null;
  const isSystem = group?.isSystem ?? false;

  const [name, setName] = useState(group?.name ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [permissions, setPermissions] = useState<string[]>(
    group?.permissions ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const handleSave = async () => {
    if (!catalog) return;
    const trimmed = name.trim();
    if (!isSystem) {
      if (!trimmed) return setError(t("groups.nameRequired"));
      if (trimmed.length < NAME_MIN)
        return setError(t("groups.nameTooShort", { min: NAME_MIN }));
    }
    // الـ Backend بيرفض أي صلاحية خارج الكتالوج → نبعت المعروف بس
    const known = new Set(catalog.permissions.map((p) => p.id));
    const perms = permissions.filter((p) => known.has(p));
    if (perms.length === 0) return setError(t("groups.permsRequired"));

    setSaving(true);
    setError("");
    try {
      if (group) {
        await updateGroup(group.id, {
          ...(isSystem ? {} : { name: trimmed }),
          description: description.trim() || null,
          permissions: perms,
        });
      } else {
        await createGroup({
          name: trimmed,
          description: description.trim() || null,
          permissions: perms,
        });
      }
      onSaved(isEdit);
    } catch (err) {
      setError(getTeamErrorMessage(err, t("groups.errors.save")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={saving ? () => undefined : onClose}
      title={isEdit ? t("groups.editTitle") : t("groups.createTitle")}
      icon={Layers}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("actions.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!catalog}
            onClick={() => void handleSave()}
          >
            {isEdit ? t("groups.saveChanges") : t("groups.createBtn")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {isSystem ? (
          <div className="flex items-center gap-2 rounded-xl border border-amber-400/20 bg-amber-500/6 px-4 py-3 text-xs text-amber-300">
            <Lock className="h-4 w-4 shrink-0" />
            <span>{t("groups.systemNote")}</span>
          </div>
        ) : (
          <Field label={t("groups.name")}>
            <TextInput
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={saving}
              placeholder={t("groups.namePlaceholder")}
              maxLength={NAME_MAX}
            />
          </Field>
        )}

        <Field label={t("groups.description")}>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            disabled={saving}
            rows={2}
            maxLength={DESC_MAX}
            placeholder={t("groups.descriptionPlaceholder")}
            className="w-full rounded-xl border border-white/10 bg-white/3 px-4 py-2.5 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-500/50 disabled:opacity-50"
          />
        </Field>

        <Field
          label={t("groups.permissionsSelected", { count: permissions.length })}
        >
          {catalog ? (
            <PermissionSelector
              catalog={catalog}
              selected={permissions}
              onChange={setPermissions}
              disabled={saving}
            />
          ) : catalogFailed ? (
            <ErrorState
              message={t("groups.errors.catalog")}
              onRetry={onRetryCatalog}
            />
          ) : (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> {t("loading")}
            </div>
          )}
        </Field>

        {error && (
          <p dir="auto" className="text-xs text-rose-400">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// ==================================================================
// Group Details modal — الوصف + كل الصلاحيات + الأعضاء (إضافة / إزالة)
// ==================================================================

function GroupDetailsModal({
  group,
  catalog,
  canManage,
  onClose,
  onChanged,
  notify,
}: {
  group: TeamGroup;
  catalog: PermissionsCatalog | null;
  canManage: boolean;
  onClose: () => void;
  onChanged: () => void;
  notify: Notify;
}) {
  const { t, i18n } = useTranslation("team");
  const isAr = i18n.language?.startsWith("ar");
  const tRef = useRef(t);
  tRef.current = t;

  const [detail, setDetail] = useState<TeamGroupDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const dq = useDebounce(q.trim(), 350);
  const [results, setResults] = useState<TeamMember[]>([]);
  const [searching, setSearching] = useState(false);
  const loadReq = useRef(0);

  const load = useCallback(async () => {
    const id = ++loadReq.current;
    setLoading(true);
    setError("");
    try {
      const g = await getGroup(group.id);
      if (id === loadReq.current) setDetail(g);
    } catch (err) {
      if (id === loadReq.current)
        setError(
          getTeamErrorMessage(err, tRef.current("groups.errors.members")),
        );
    } finally {
      if (id === loadReq.current) setLoading(false);
    }
  }, [group.id]);

  useEffect(() => {
    void load();
    return () => {
      loadReq.current++;
    };
  }, [load]);

  // بحث عن مستخدمين للإضافة
  useEffect(() => {
    if (!canManage || dq.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    listMembers({ q: dq, limit: 8, isActive: true })
      .then((res) => {
        if (!cancelled) setResults(res.items);
      })
      .catch(() => {
        if (!cancelled) setResults([]);
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dq, canManage]);

  const members: GroupMemberUser[] = detail?.members ?? [];
  const permissions = detail?.permissions ?? group.permissions;
  const description = detail ? detail.description : group.description;
  const memberIds = new Set(members.map((m) => m.id));
  const addable = results.filter((r) => !memberIds.has(r.id));
  const labelById = new Map(
    (catalog?.permissions ?? []).map((p) => [p.id, isAr ? p.ar : p.en]),
  );

  const add = async (m: TeamMember) => {
    setBusyId(m.id);
    try {
      await addGroupMembers(group.id, [m.id]);
      notify("success", t("groups.notice.memberAdded"));
      setQ("");
      await load();
      onChanged();
    } catch (err) {
      notify("error", getTeamErrorMessage(err, t("groups.errors.addMember")));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (m: GroupMemberUser) => {
    if (
      !window.confirm(
        t("groups.confirmRemoveMember", { name: m.fullName || m.email }),
      )
    )
      return;
    setBusyId(m.id);
    try {
      await removeGroupMembers(group.id, [m.id]);
      notify("success", t("groups.notice.memberRemoved"));
      await load();
      onChanged();
    } catch (err) {
      notify(
        "error",
        getTeamErrorMessage(err, t("groups.errors.removeMember")),
      );
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={group.name}
      icon={Users}
      footer={
        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            {t("actions.close")}
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {group.isSystem && (
          <span className="inline-flex rounded-md border border-amber-400/20 bg-amber-500/8 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
            {t("groups.systemBadge")}
          </span>
        )}
        {description && (
          <p dir="auto" className="text-sm text-slate-400">
            {description}
          </p>
        )}

        {/* Permissions */}
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-400">
            {t("groups.permissionsTitle", { count: permissions.length })}
          </p>
          {permissions.length === 0 ? (
            <p className="text-xs text-slate-600">
              {t("groups.noPermissions")}
            </p>
          ) : (
            <div className="max-h-44 space-y-0.5 overflow-y-auto rounded-xl border border-white/8 bg-white/2 p-1.5">
              {permissions.map((p) => (
                <div
                  key={p}
                  className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-1.5"
                >
                  <span className="font-mono text-xs text-indigo-300" dir="ltr">
                    {p}
                  </span>
                  {labelById.get(p) && (
                    <span className="truncate text-[11px] text-slate-500">
                      {labelById.get(p)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Add members */}
        {canManage && (
          <div className="space-y-2">
            <div className="relative">
              <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder={t("groups.searchUsers")}
                className="w-full rounded-xl border border-white/10 bg-white/3 py-2 ps-10 pe-4 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-500/40"
              />
            </div>
            {dq.length >= 2 && (
              <div className="rounded-xl border border-white/8 bg-white/2">
                {searching ? (
                  <p className="px-3 py-3 text-xs text-slate-500">
                    {t("loading")}
                  </p>
                ) : addable.length === 0 ? (
                  <p className="px-3 py-3 text-xs text-slate-500">
                    {t("members.noResults")}
                  </p>
                ) : (
                  addable.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm text-white">
                          {m.fullName || "—"}
                        </p>
                        <p
                          className="truncate font-mono text-xs text-slate-500"
                          dir="ltr"
                        >
                          {m.email}
                        </p>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        icon={UserPlus}
                        loading={busyId === m.id}
                        disabled={busyId !== null}
                        onClick={() => void add(m)}
                      >
                        {t("groups.addMember")}
                      </Button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {/* Current members */}
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-400">
            {t("groups.currentMembers", { count: members.length })}
          </p>
          {error ? (
            <ErrorState message={error} onRetry={() => void load()} />
          ) : loading && !detail ? (
            <div className="h-16 animate-pulse rounded-xl bg-white/3" />
          ) : members.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">
              {t("groups.noMembers")}
            </p>
          ) : (
            <div
              className={`divide-y divide-white/5 rounded-xl border border-white/8 ${loading ? "opacity-60" : ""}`}
            >
              {members.map((m) => (
                <div
                  key={m.id}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm text-white">
                        {m.fullName || "—"}
                      </p>
                      <span
                        className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${roleColor(m.role)}`}
                      >
                        {formatRole(m.role)}
                      </span>
                      {!m.isActive && (
                        <span className="rounded-full bg-slate-500/10 px-1.5 py-0.5 text-[10px] text-slate-400">
                          {t("status.inactive")}
                        </span>
                      )}
                    </div>
                    <p
                      className="truncate font-mono text-xs text-slate-500"
                      dir="ltr"
                    >
                      {m.email}
                    </p>
                  </div>
                  {canManage && (
                    <button
                      type="button"
                      title={t("groups.removeMember")}
                      aria-label={t("groups.removeMember")}
                      disabled={busyId !== null}
                      onClick={() => void remove(m)}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-500/10 hover:text-rose-400 disabled:opacity-40"
                    >
                      {busyId === m.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <UserMinus className="h-4 w-4" />
                      )}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ==================================================================
// Group Card
// ==================================================================

function GroupCard({
  group,
  canManage,
  deleting,
  onEdit,
  onDelete,
  onDetails,
}: {
  group: TeamGroup;
  canManage: boolean;
  deleting: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onDetails: () => void;
}) {
  const { t } = useTranslation("team");
  const perms = group.permissions;
  const iconBtn =
    "flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/8 hover:text-white";

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-white/8 bg-white/2 p-4 transition-colors hover:border-white/12 hover:bg-white/4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onDetails}
              title={t("groups.viewDetails")}
              className="truncate text-start font-medium text-white hover:text-cyan-300"
            >
              {group.name}
            </button>
            {group.isSystem && (
              <span className="rounded-md border border-amber-400/20 bg-amber-500/8 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                {t("groups.systemBadge")}
              </span>
            )}
          </div>
          {group.description && (
            <p
              dir="auto"
              className="mt-0.5 line-clamp-2 text-xs text-slate-500"
            >
              {group.description}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={onDetails}
            className={iconBtn}
            title={
              canManage ? t("groups.manageMembers") : t("groups.viewDetails")
            }
            aria-label={
              canManage ? t("groups.manageMembers") : t("groups.viewDetails")
            }
          >
            <Users className="h-3.5 w-3.5" />
          </button>
          {canManage && (
            <>
              <button
                type="button"
                onClick={onEdit}
                className={iconBtn}
                title={t("groups.edit")}
                aria-label={t("groups.edit")}
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              {!group.isSystem && (
                <button
                  type="button"
                  disabled={deleting}
                  onClick={onDelete}
                  title={t("groups.delete")}
                  aria-label={t("groups.delete")}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-500/10 hover:text-rose-400 disabled:opacity-50"
                >
                  {deleting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-1" dir="ltr">
        {perms.slice(0, 5).map((p) => (
          <span
            key={p}
            className="rounded-md bg-indigo-500/8 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300"
          >
            {p}
          </span>
        ))}
        {perms.length > 5 && (
          <span className="text-[10px] text-slate-500">
            +{perms.length - 5}
          </span>
        )}
      </div>

      <div className="flex items-center justify-between text-xs text-slate-500">
        <span>{t("groups.memberCount", { count: group.membersCount })}</span>
        <span>{t("groups.permCount", { count: perms.length })}</span>
      </div>
    </div>
  );
}

// ==================================================================
// Main: GroupsTab
// ==================================================================

export default function GroupsTab() {
  const { t } = useTranslation("team");
  const tRef = useRef(t);
  tRef.current = t;
  const canManage = useAuthStore(selectHasPermission("team:manage"));
  const { show, node } = useNotice();

  const [groups, setGroups] = useState<TeamGroup[]>([]);
  const [catalog, setCatalog] = useState<PermissionsCatalog | null>(null);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const dq = useDebounce(q.trim(), 350);
  const [formGroup, setFormGroup] = useState<TeamGroup | null | undefined>(
    undefined,
  ); // undefined = مقفول، null = إنشاء
  const [detailsGroup, setDetailsGroup] = useState<TeamGroup | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const listReq = useRef(0);

  const fetchGroups = useCallback(async () => {
    const id = ++listReq.current;
    setLoading(true);
    setError("");
    try {
      const res = await listGroups({ page, limit: LIMIT, q: dq || undefined });
      if (id !== listReq.current) return;
      // الصفحة الحالية بقت فاضية (بعد حذف آخر عنصر مثلاً) → ارجع لآخر صفحة موجودة
      if (res.items.length === 0 && res.total > 0 && page > 1) {
        setPage(Math.max(1, Math.ceil(res.total / LIMIT)));
        return;
      }
      setGroups(res.items);
      setTotal(res.total);
    } catch (err) {
      if (id === listReq.current)
        setError(getTeamErrorMessage(err, tRef.current("groups.errors.load")));
    } finally {
      if (id === listReq.current) setLoading(false);
    }
  }, [page, dq]);

  useEffect(() => {
    void fetchGroups();
  }, [fetchGroups]);

  useEffect(() => {
    setPage(1);
  }, [dq]);

  // الكتالوج بيتحمل مرة واحدة (مش مع كل بحث) — مع إمكانية إعادة المحاولة
  const loadCatalog = useCallback(() => {
    setCatalogFailed(false);
    getPermissionsCatalog()
      .then(setCatalog)
      .catch((err) => {
        setCatalogFailed(true);
        show(
          "error",
          getTeamErrorMessage(err, tRef.current("groups.errors.catalog")),
        );
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  const handleDelete = async (g: TeamGroup) => {
    if (!window.confirm(t("groups.confirmDeleteNamed", { name: g.name })))
      return;
    setDeletingId(g.id);
    try {
      await deleteGroup(g.id);
      show("success", t("groups.notice.deleted"));
      await fetchGroups();
    } catch (err) {
      show("error", getTeamErrorMessage(err, t("groups.errors.delete")));
    } finally {
      setDeletingId(null);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / LIMIT));

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-50 flex-1">
          <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("groups.search")}
            className="w-full rounded-xl border border-white/10 bg-white/3 py-2 ps-10 pe-9 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-500/40"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ("")}
              aria-label={t("actions.clear")}
              className="absolute end-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        <div className="flex items-center gap-2 text-xs text-slate-500">
          <Layers className="h-4 w-4" />
          <span>{t("groups.count", { count: total })}</span>
        </div>
        <button
          type="button"
          onClick={() => void fetchGroups()}
          aria-label={t("actions.refresh")}
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 text-slate-400 hover:bg-white/5 hover:text-white"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
        {canManage && (
          <Button
            variant="primary"
            icon={Plus}
            size="sm"
            onClick={() => setFormGroup(null)}
          >
            {t("groups.create")}
          </Button>
        )}
      </div>

      {/* Body */}
      {error ? (
        <ErrorState message={error} onRetry={() => void fetchGroups()} />
      ) : loading && groups.length === 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-32 animate-pulse rounded-xl bg-white/3" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <EmptyState
          icon={Layers}
          title={dq ? t("groups.noResults") : t("groups.noGroups")}
        />
      ) : (
        <div
          className={`grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 ${loading ? "opacity-60" : ""}`}
        >
          {groups.map((g) => (
            <GroupCard
              key={g.id}
              group={g}
              canManage={canManage}
              deleting={deletingId === g.id}
              onEdit={() => setFormGroup(g)}
              onDelete={() => void handleDelete(g)}
              onDetails={() => setDetailsGroup(g)}
            />
          ))}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex justify-center">
          <Pager
            page={page}
            totalPages={totalPages}
            onPage={setPage}
            disabled={loading}
          />
        </div>
      )}

      {formGroup !== undefined && (
        <GroupForm
          key={formGroup?.id ?? "new"}
          group={formGroup}
          catalog={catalog}
          catalogFailed={catalogFailed}
          onRetryCatalog={loadCatalog}
          onClose={() => setFormGroup(undefined)}
          onSaved={(isEdit) => {
            setFormGroup(undefined);
            show(
              "success",
              t(isEdit ? "groups.notice.updated" : "groups.notice.created"),
            );
            void fetchGroups();
          }}
        />
      )}

      {detailsGroup && (
        <GroupDetailsModal
          key={detailsGroup.id}
          group={detailsGroup}
          catalog={catalog}
          canManage={canManage}
          onClose={() => setDetailsGroup(null)}
          onChanged={() => void fetchGroups()}
          notify={show}
        />
      )}

      {node}
    </div>
  );
}
