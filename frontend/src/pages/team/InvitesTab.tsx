// frontend/src/pages/team/InvitesTab.tsx
// ==================================================================
// تبويب الدعوات — قائمة + فلترة + إنشاء + إعادة إرسال + إلغاء
//
// عقد الـ Backend (راجع teamService.ts):
//   - GET  /team/invites              → { items: TeamInvite[], page, limit, total }
//   - POST /team/invites              → { invite: InviteSummary, email: InviteEmailResult }
//   - POST /team/invites/:id/resend   → { invite: InviteSummary, email: InviteEmailResult }
//   - POST /team/invites/:id/revoke   → { ok: true }
//
// قواعد الـ Backend اللي الواجهة ملتزمة بيها:
//   - resend مسموح لـ PENDING و EXPIRED (بيرجّعها PENDING بتوكن جديد). ممنوع لـ ACCEPTED/REVOKED.
//   - revoke ممنوع لـ ACCEPTED. الواجهة بتعرضه لـ PENDING بس (المنتهية/الملغاة ملهاش لازمة).
//   - initialGroupIds حد أقصى 20، expiresInHours بين 1 و 720، والدور مش OWNER.
//   - الإيميل ممكن يفشل أو يتعطّل (skipped) والدعوة تتسجّل برضه — لازم نوضّح ده للمستخدم.
//
// كل الـ API Logic في teamService — الـ Component هنا بس state + عرض.
// ==================================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Mail,
  Plus,
  RefreshCw,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";

import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Modal,
  TextInput,
} from "../../components/ui/kit";
import {
  createInvite,
  getTeamErrorMessage,
  listGroups,
  listInvites,
  resendInvite,
  revokeInvite,
  type EditableRole,
  type InviteDeliveryResult,
  type InviteEmailResult,
  type InviteStatus,
  type TeamGroup,
  type TeamInvite,
} from "../../services/teamService";
import useAuthStore, { selectHasPermission } from "../../store/authStore";
import { useNotice } from "./Notice";
import Pager from "./Pager";
import { formatDateTime, formatRole, inviteStatusColor } from "./shared";

// ==================================================================
// Constants (مطابقة لـ team.schema.ts)
// ==================================================================

const LIMIT = 20;
const MAX_INITIAL_GROUPS = 20;
const MAX_EMAIL_LENGTH = 255;
const MIN_TTL_HOURS = 1;
const MAX_TTL_HOURS = 720;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** الدور OWNER ممنوع في الدعوات (الـ Backend بيرفضه) */
const EDITABLE_ROLES: EditableRole[] = ["ADMIN", "ANALYST", "VIEWER"];

const INVITE_STATUS_KEY = {
  PENDING: "status.pending",
  ACCEPTED: "status.accepted",
  EXPIRED: "status.expired",
  REVOKED: "status.revoked",
} as const;

const STATUS_TABS = [
  { label: "invites.tabs.all", value: "" },
  { label: "invites.tabs.pending", value: "PENDING" },
  { label: "invites.tabs.accepted", value: "ACCEPTED" },
  { label: "invites.tabs.expired", value: "EXPIRED" },
  { label: "invites.tabs.revoked", value: "REVOKED" },
] as const satisfies readonly { label: string; value: InviteStatus | "" }[];

const selectCls =
  "w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2.5 text-sm text-white outline-none focus:border-cyan-500/50 disabled:opacity-50 [&>option]:bg-[#0D1013]";

const numberCls =
  "w-full rounded-xl border border-white/10 bg-white/3 px-4 py-2.5 text-sm text-white outline-none focus:border-cyan-500/50 disabled:opacity-50";

/** resend مسموح لـ PENDING و EXPIRED بس (الـ Backend بيرفض ACCEPTED و REVOKED) */
function canResendInvite(status: InviteStatus): boolean {
  return status === "PENDING" || status === "EXPIRED";
}

/** الإلغاء للدعوات المعلّقة بس */
function canRevokeInvite(status: InviteStatus): boolean {
  return status === "PENDING";
}

// ==================================================================
// Expiry (TTL) field — مشترك بين الإنشاء وإعادة الإرسال
// '' = الافتراضي من السيرفر (env) فمبنبعتش expiresInHours أصلًا
// ==================================================================

const TTL_PRESETS = [24, 72, 168, 336, 720] as const;

interface TtlState {
  choice: string; // '' | 'custom' | رقم كنص من TTL_PRESETS
  custom: string;
}

const TTL_DEFAULT: TtlState = { choice: "", custom: "" };

function parseTtl(s: TtlState): { valid: boolean; hours?: number } {
  if (s.choice === "") return { valid: true };
  const raw = (s.choice === "custom" ? s.custom : s.choice).trim();
  const n = Number(raw);
  if (
    raw === "" ||
    !Number.isInteger(n) ||
    n < MIN_TTL_HOURS ||
    n > MAX_TTL_HOURS
  ) {
    return { valid: false };
  }
  return { valid: true, hours: n };
}

function TtlField({
  value,
  onChange,
  disabled,
}: {
  value: TtlState;
  onChange: (v: TtlState) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("team");

  const presetLabel = (h: number) =>
    h >= 48 && h % 24 === 0
      ? t("invites.ttl.days", { count: h / 24 })
      : t("invites.ttl.hours", { count: h });

  return (
    <Field label={t("invites.expiresHours")} hint={t("invites.expiresHint")}>
      <div className="space-y-2">
        <select
          value={value.choice}
          onChange={(e) => onChange({ ...value, choice: e.target.value })}
          disabled={disabled}
          className={selectCls}
        >
          <option value="">{t("invites.ttl.default")}</option>
          {TTL_PRESETS.map((h) => (
            <option key={h} value={String(h)}>
              {presetLabel(h)}
            </option>
          ))}
          <option value="custom">{t("invites.ttl.custom")}</option>
        </select>
        {value.choice === "custom" && (
          <input
            type="number"
            min={MIN_TTL_HOURS}
            max={MAX_TTL_HOURS}
            step={1}
            inputMode="numeric"
            value={value.custom}
            onChange={(e) => onChange({ ...value, custom: e.target.value })}
            disabled={disabled}
            aria-label={t("invites.expiresHours")}
            className={numberCls}
          />
        )}
      </div>
    </Field>
  );
}

// ==================================================================
// Delivery banner — نتيجة create/resend ({ invite, email })
// ==================================================================

type DeliveryTone = "sent" | "skipped" | "failed";

/** skipped الأول: الإيميل متعطّل (dev) — الدعوة اتسجّلت بس محدش اتبعتله حاجة */
function deliveryTone(e: InviteEmailResult): DeliveryTone {
  if (e.skipped) return "skipped";
  return e.ok ? "sent" : "failed";
}

function DeliveryBanner({
  result,
  onClose,
}: {
  result: InviteDeliveryResult;
  onClose: () => void;
}) {
  const { t } = useTranslation("team");
  const [copied, setCopied] = useState<"idle" | "ok" | "fail">("idle");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const tone = deliveryTone(result.email);
  const { acceptUrl, error } = result.email;
  const email = result.invite.email;

  const copyLink = async () => {
    if (!acceptUrl) return;
    try {
      await navigator.clipboard.writeText(acceptUrl);
      setCopied("ok");
    } catch {
      setCopied("fail");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied("idle"), 2500);
  };

  const ok = tone === "sent";
  const Icon = ok ? CheckCircle2 : AlertTriangle;
  const title =
    tone === "sent"
      ? t("invites.delivery.sent", { email })
      : tone === "skipped"
        ? t("invites.delivery.skipped", { email })
        : t("invites.delivery.failed", { email });

  return (
    <div
      role="status"
      className={`rounded-xl border px-4 py-4 text-sm ${
        ok
          ? "border-emerald-400/20 bg-emerald-500/8"
          : "border-amber-400/25 bg-amber-500/8"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-2">
          <p
            dir="auto"
            className={`flex items-start gap-2 font-semibold ${ok ? "text-emerald-300" : "text-amber-300"}`}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{title}</span>
          </p>

          {tone === "skipped" && (
            <p dir="auto" className="text-xs text-slate-400">
              {t("invites.delivery.manualHint")}
            </p>
          )}
          {tone === "failed" && (
            <>
              <p dir="auto" className="text-xs text-slate-400">
                {t("invites.delivery.failedHint")}
              </p>
              {error && (
                <p
                  dir="ltr"
                  className="break-all font-mono text-xs text-slate-500"
                >
                  {t("invites.delivery.reason")}: {error}
                </p>
              )}
            </>
          )}

          {acceptUrl && (
            <div className="space-y-1">
              <p className="text-xs text-slate-400">
                {t("invites.delivery.link")}
              </p>
              <div className="flex items-start gap-2">
                <a
                  href={acceptUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  dir="ltr"
                  className="min-w-0 flex-1 break-all font-mono text-xs text-cyan-400 underline"
                >
                  {acceptUrl}
                </a>
                <button
                  type="button"
                  onClick={() => void copyLink()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 px-2 py-1 text-xs text-slate-300 hover:bg-white/5"
                >
                  {copied === "ok" ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied === "ok"
                    ? t("invites.delivery.copied")
                    : copied === "fail"
                      ? t("invites.delivery.copyFailed")
                      : t("invites.delivery.copy")}
                </button>
              </div>
              <p dir="auto" className="text-xs text-slate-500">
                {t("invites.delivery.linkWarning")}
              </p>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label={t("actions.close")}
          className="shrink-0 text-slate-400 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

// ==================================================================
// Create Invite Modal
// ==================================================================

type GroupsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; items: TeamGroup[] };

function CreateInviteModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (result: InviteDeliveryResult) => void;
}) {
  const { t } = useTranslation("team");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<EditableRole>("VIEWER");
  const [ttl, setTtl] = useState<TtlState>(TTL_DEFAULT);
  const [groups, setGroups] = useState<GroupsState>({ status: "loading" });
  const [groupsNonce, setGroupsNonce] = useState(0);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // المجموعات اختيارية: لو فشل التحميل بنوضّح ده ونسمح بإعادة المحاولة،
  // والدعوة بتشتغل من غيرها.
  useEffect(() => {
    let cancelled = false;
    setGroups({ status: "loading" });
    listGroups({ limit: 100 })
      .then((r) => {
        if (!cancelled) setGroups({ status: "ready", items: r.items });
      })
      .catch((err) => {
        if (cancelled) return;
        console.error(err);
        setGroups({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [groupsNonce]);

  const atGroupLimit = groupIds.length >= MAX_INITIAL_GROUPS;

  const toggleGroup = (id: string) =>
    setGroupIds((ids) => {
      if (ids.includes(id)) return ids.filter((x) => x !== id);
      return ids.length >= MAX_INITIAL_GROUPS ? ids : [...ids, id];
    });

  const handleCreate = async () => {
    if (saving) return;
    const value = email.trim();
    if (!value) return setError(t("invites.emailRequired"));
    if (value.length > MAX_EMAIL_LENGTH)
      return setError(t("invites.emailTooLong"));
    if (!EMAIL_RE.test(value)) return setError(t("invites.emailInvalid"));
    const parsed = parseTtl(ttl);
    if (!parsed.valid) return setError(t("invites.expiresInvalid"));

    setSaving(true);
    setError("");
    try {
      const result = await createInvite({
        email: value,
        role,
        ...(parsed.hours !== undefined ? { expiresInHours: parsed.hours } : {}),
        ...(groupIds.length > 0 ? { initialGroupIds: groupIds } : {}),
      });
      onCreated(result);
    } catch (err) {
      setError(getTeamErrorMessage(err, t("invites.errors.send")));
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={saving ? () => undefined : onClose}
      title={t("invites.newTitle")}
      icon={Mail}
      width="max-w-md"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("actions.cancel")}
          </Button>
          <Button
            variant="primary"
            icon={Mail}
            loading={saving}
            onClick={() => void handleCreate()}
          >
            {t("invites.send")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label={t("invites.email")}>
          <TextInput
            type="email"
            icon={Mail}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreate();
            }}
            disabled={saving}
            placeholder="colleague@company.com"
            dir="ltr"
            autoFocus
          />
        </Field>

        <Field label={t("invites.role")}>
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as EditableRole)}
            disabled={saving}
            className={selectCls}
          >
            {EDITABLE_ROLES.map((r) => (
              <option key={r} value={r}>
                {formatRole(r)}
              </option>
            ))}
          </select>
        </Field>

        <Field
          label={t("invites.initialGroups")}
          hint={t("invites.initialGroupsHint")}
        >
          {groups.status === "loading" ? (
            <div
              className="space-y-1.5 rounded-xl border border-white/8 bg-white/2 p-2"
              aria-busy="true"
            >
              {Array.from({ length: 3 }).map((_, i) => (
                <div
                  key={i}
                  className="h-6 w-full animate-pulse rounded-md bg-white/5"
                />
              ))}
            </div>
          ) : groups.status === "error" ? (
            <ErrorState
              message={t("invites.groupsLoadFailed")}
              onRetry={() => setGroupsNonce((n) => n + 1)}
            />
          ) : groups.items.length === 0 ? (
            <p className="text-xs text-slate-600">{t("invites.noGroups")}</p>
          ) : (
            <>
              <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-xl border border-white/8 bg-white/2 p-1.5">
                {groups.items.map((g) => {
                  const checked = groupIds.includes(g.id);
                  return (
                    <label
                      key={g.id}
                      className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 hover:bg-white/5 ${
                        !checked && atGroupLimit
                          ? "cursor-not-allowed opacity-50"
                          : "cursor-pointer"
                      }`}
                    >
                      <input
                        type="checkbox"
                        disabled={saving || (!checked && atGroupLimit)}
                        checked={checked}
                        onChange={() => toggleGroup(g.id)}
                        className="h-3.5 w-3.5 accent-cyan-400"
                      />
                      <span dir="auto" className="text-sm text-slate-300">
                        {g.name}
                      </span>
                    </label>
                  );
                })}
              </div>
              {atGroupLimit && (
                <p className="mt-1 text-xs text-amber-400/80">
                  {t("invites.groupsLimit", { max: MAX_INITIAL_GROUPS })}
                </p>
              )}
            </>
          )}
        </Field>

        <TtlField value={ttl} onChange={setTtl} disabled={saving} />

        {error && (
          <p dir="auto" role="alert" className="text-xs text-rose-400">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// ==================================================================
// Confirm Modal — resend / revoke (بديل window.confirm)
// ==================================================================

type ConfirmState = { kind: "resend" | "revoke"; invite: TeamInvite };

function ConfirmInviteModal({
  state,
  ttl,
  onTtlChange,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  state: ConfirmState;
  ttl: TtlState;
  onTtlChange: (v: TtlState) => void;
  busy: boolean;
  error: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("team");
  const { kind, invite } = state;
  const isResend = kind === "resend";

  return (
    <Modal
      open
      onClose={busy ? () => undefined : onClose}
      title={
        isResend
          ? t("invites.resendModal.title")
          : t("invites.revokeModal.title")
      }
      icon={isResend ? RotateCcw : XCircle}
      width="max-w-md"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("actions.cancel")}
          </Button>
          <Button
            variant={isResend ? "primary" : "danger"}
            icon={isResend ? RotateCcw : XCircle}
            loading={busy}
            onClick={onConfirm}
          >
            {isResend ? t("invites.resend") : t("invites.revoke")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {isResend ? (
          <>
            <p dir="auto" className="text-sm text-slate-300">
              {t("invites.resendModal.body", { email: invite.email })}
            </p>
            {invite.status === "EXPIRED" && (
              <p dir="auto" className="text-xs text-amber-400/90">
                {t("invites.resendModal.expiredNote")}
              </p>
            )}
            <TtlField value={ttl} onChange={onTtlChange} disabled={busy} />
          </>
        ) : (
          <>
            <p dir="auto" className="text-sm text-slate-300">
              {t("invites.confirmRevoke", { email: invite.email })}
            </p>
            <p dir="auto" className="text-xs text-slate-500">
              {t("invites.revokeModal.hint")}
            </p>
          </>
        )}

        {error && (
          <p dir="auto" role="alert" className="text-xs text-rose-400">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

// ==================================================================
// Invite Row
// ==================================================================

function InviteRow({
  invite,
  canManage,
  onResend,
  onRevoke,
}: {
  invite: TeamInvite;
  canManage: boolean;
  onResend: (inv: TeamInvite) => void;
  onRevoke: (inv: TeamInvite) => void;
}) {
  const { t } = useTranslation("team");
  const sender = invite.invitedBy;
  const senderName = sender ? sender.fullName || sender.email : "—";
  const showResend = canResendInvite(invite.status);
  const showRevoke = canRevokeInvite(invite.status);

  return (
    <tr className="border-b border-white/5">
      <td className="px-4 py-3 font-mono text-sm text-slate-300" dir="ltr">
        {invite.email}
      </td>
      <td className="px-4 py-3">
        <span className="text-xs text-slate-400">
          {formatRole(invite.role)}
        </span>
        {invite.initialGroupIds.length > 0 && (
          <span className="mt-0.5 block text-[11px] text-slate-600">
            {t("invites.groupsCount", { count: invite.initialGroupIds.length })}
          </span>
        )}
      </td>
      <td className="px-4 py-3">
        <span
          className={`inline-flex rounded-md border px-2 py-0.5 text-xs font-medium ${inviteStatusColor(invite.status)}`}
        >
          {t(INVITE_STATUS_KEY[invite.status])}
        </span>
      </td>
      <td className="px-4 py-3 text-xs text-slate-400" title={sender?.email}>
        <span dir="auto">{senderName}</span>
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
        {formatDateTime(invite.createdAt)}
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
        {invite.status === "ACCEPTED" && invite.usedAt
          ? t("invites.acceptedAt", { date: formatDateTime(invite.usedAt) })
          : formatDateTime(invite.expiresAt)}
      </td>
      {canManage && (
        <td className="px-4 py-3 text-end">
          <div className="flex items-center justify-end gap-1">
            {showResend && (
              <button
                type="button"
                title={t("invites.resend")}
                aria-label={t("invites.resend")}
                onClick={() => onResend(invite)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-white/8 hover:text-cyan-400"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
            {showRevoke && (
              <button
                type="button"
                title={t("invites.revoke")}
                aria-label={t("invites.revoke")}
                onClick={() => onRevoke(invite)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-500/10 hover:text-rose-400"
              >
                <XCircle className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </td>
      )}
    </tr>
  );
}

// ==================================================================
// Main: InvitesTab
// ==================================================================

export default function InvitesTab() {
  const { t } = useTranslation("team");
  const canManage = useAuthStore(selectHasPermission("team:manage"));
  const { show, node } = useNotice();

  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [statusFilter, setStatusFilter] = useState<InviteStatus | "">("");

  const [showCreate, setShowCreate] = useState(false);
  const [delivery, setDelivery] = useState<InviteDeliveryResult | null>(null);

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [resendTtl, setResendTtl] = useState<TtlState>(TTL_DEFAULT);
  const [acting, setActing] = useState(false);
  const [confirmError, setConfirmError] = useState("");

  // يمنع ردّ قديم (فلتر/صفحة سابقة) من إنه يكتب فوق نتيجة أحدث
  const requestSeq = useRef(0);

  /**
   * silent = تحديث بعد عملية ناجحة: بنسيب القائمة ظاهرة (من غير Skeleton)
   * وأي فشل بيتعرض Toast بدل ما يمسح الجدول.
   */
  const fetchInvites = useCallback(
    async (opts?: { silent?: boolean }) => {
      const id = ++requestSeq.current;
      const silent = opts?.silent === true;
      if (!silent) {
        setLoading(true);
        setError("");
      }
      try {
        const res = await listInvites({
          status: statusFilter || undefined,
          page,
          limit: LIMIT,
        });
        if (id !== requestSeq.current) return;

        // آخر عنصر في آخر صفحة اتشال (إلغاء/فلتر) → ارجع لآخر صفحة موجودة
        const lastPage = Math.max(1, Math.ceil(res.total / LIMIT));
        if (res.items.length === 0 && res.total > 0 && page > lastPage) {
          setPage(lastPage); // الـ effect هيعمل fetch جديد
          return;
        }

        setInvites(res.items);
        setTotal(res.total);
        setError("");
        setLoading(false);
      } catch (err) {
        if (id !== requestSeq.current) return;
        if (silent) {
          show("error", getTeamErrorMessage(err, t("invites.errors.refresh")));
        } else {
          setError(getTeamErrorMessage(err, t("invites.errors.load")));
        }
        setLoading(false);
      }
    },
    [page, statusFilter, show, t],
  );

  useEffect(() => {
    void fetchInvites();
  }, [fetchInvites]);

  const changeFilter = (value: InviteStatus | "") => {
    setStatusFilter(value);
    setPage(1);
  };

  const openConfirm = (kind: ConfirmState["kind"], invite: TeamInvite) => {
    setConfirmError("");
    setResendTtl(TTL_DEFAULT);
    setConfirm({ kind, invite });
  };

  const closeConfirm = () => {
    if (acting) return;
    setConfirm(null);
    setConfirmError("");
  };

  const runConfirm = async () => {
    if (!confirm || acting) return;
    const { kind, invite } = confirm;
    setActing(true);
    setConfirmError("");
    try {
      if (kind === "resend") {
        const parsed = parseTtl(resendTtl);
        if (!parsed.valid) {
          setConfirmError(t("invites.expiresInvalid"));
          return;
        }
        // resendInvite بيرجّع { invite, email } (InviteDeliveryResult) مش TeamInvite
        const result = await resendInvite(invite.id, parsed.hours);
        setDelivery(result);
        if (deliveryTone(result.email) === "sent") {
          show(
            "success",
            t("invites.notice.resent", { email: result.invite.email }),
          );
        }
      } else {
        await revokeInvite(invite.id);
        // لو البانر كان خاص بنفس الدعوة، رابطها بقى ملوش لازمة
        setDelivery((d) => (d?.invite.id === invite.id ? null : d));
        show("success", t("invites.notice.revoked"));
      }
      setConfirm(null);
      void fetchInvites({ silent: true });
    } catch (err) {
      setConfirmError(
        getTeamErrorMessage(
          err,
          kind === "resend"
            ? t("invites.errors.resend")
            : t("invites.errors.revoke"),
        ),
      );
      // ممكن حالة الدعوة اتغيرت (اتقبلت/اتلغت) — حدّث القائمة عشان تعكس الواقع
      void fetchInvites({ silent: true });
    } finally {
      setActing(false);
    }
  };

  const handleCreated = (result: InviteDeliveryResult) => {
    setShowCreate(false);
    setDelivery(result);
    if (deliveryTone(result.email) === "sent")
      show("success", t("invites.notice.created"));
    // الدعوة الجديدة بتظهر في الأول (ترتيب createdAt desc) — فلترة/صفحة قديمة مش هتعرضها
    if (page !== 1 || (statusFilter !== "" && statusFilter !== "PENDING")) {
      setStatusFilter("");
      setPage(1);
    } else {
      void fetchInvites({ silent: true });
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / LIMIT));
  const colCount = canManage ? 7 : 6;
  const showEmpty = !loading && !error && invites.length === 0;

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3">
        <div
          role="tablist"
          className="flex max-w-full gap-1 overflow-x-auto rounded-xl border border-white/8 bg-white/2 p-1"
        >
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={statusFilter === tab.value}
              onClick={() => changeFilter(tab.value)}
              className={`shrink-0 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                statusFilter === tab.value
                  ? "bg-cyan-500/20 text-cyan-300"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              {t(tab.label)}
            </button>
          ))}
        </div>

        <div className="flex-1" />

        <div className="flex items-center gap-2 text-xs text-slate-500">
          <Clock className="h-4 w-4" />
          <span>{t("invites.count", { count: total })}</span>
        </div>

        <button
          type="button"
          onClick={() => void fetchInvites()}
          disabled={loading}
          aria-label={t("actions.refresh")}
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 text-slate-400 hover:bg-white/5 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>

        {canManage && (
          <Button
            variant="primary"
            icon={Plus}
            size="sm"
            onClick={() => setShowCreate(true)}
          >
            {t("invites.create")}
          </Button>
        )}
      </div>

      {/* Delivery result (create / resend) */}
      {delivery && (
        <DeliveryBanner result={delivery} onClose={() => setDelivery(null)} />
      )}

      {/* Error */}
      {error && (
        <ErrorState message={error} onRetry={() => void fetchInvites()} />
      )}

      {/* Table */}
      {!error && (
        <div className="overflow-x-auto rounded-xl border border-white/8">
          <table className="w-full text-sm" aria-busy={loading}>
            <thead>
              <tr className="border-b border-white/8 text-xs text-slate-500">
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.email")}
                </th>
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.role")}
                </th>
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.status")}
                </th>
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.invitedBy")}
                </th>
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.sentAt")}
                </th>
                <th className="px-4 py-3 text-start font-medium">
                  {t("invites.cols.expiresAt")}
                </th>
                {canManage && (
                  <th className="px-4 py-3 text-end font-medium">
                    {t("invites.cols.actions")}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {loading
                ? Array.from({ length: 5 }).map((_, i) => (
                    <tr key={i} className="border-b border-white/5">
                      {Array.from({ length: colCount }).map((__, j) => (
                        <td key={j} className="px-4 py-3">
                          <div className="h-4 w-full animate-pulse rounded-md bg-white/5" />
                        </td>
                      ))}
                    </tr>
                  ))
                : invites.map((inv) => (
                    <InviteRow
                      key={inv.id}
                      invite={inv}
                      canManage={canManage}
                      onResend={(i) => openConfirm("resend", i)}
                      onRevoke={(i) => openConfirm("revoke", i)}
                    />
                  ))}
              {showEmpty && (
                <tr>
                  <td colSpan={colCount}>
                    <EmptyState
                      icon={Mail}
                      title={
                        statusFilter
                          ? t("invites.emptyFiltered")
                          : t("invites.empty")
                      }
                    />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      {total > 0 && !error && !loading && (
        <div className="flex flex-col items-center justify-between gap-2 text-xs text-slate-500 sm:flex-row">
          <span>
            {t("invites.range", {
              from: (page - 1) * LIMIT + 1,
              to: Math.min(page * LIMIT, total),
              total,
            })}
          </span>
          {totalPages > 1 && (
            <Pager
              page={page}
              totalPages={totalPages}
              onPage={setPage}
              disabled={loading}
            />
          )}
        </div>
      )}

      {/* Create */}
      {showCreate && (
        <CreateInviteModal
          onClose={() => setShowCreate(false)}
          onCreated={handleCreated}
        />
      )}

      {/* Resend / Revoke confirmation */}
      {confirm && (
        <ConfirmInviteModal
          state={confirm}
          ttl={resendTtl}
          onTtlChange={setResendTtl}
          busy={acting}
          error={confirmError}
          onConfirm={() => void runConfirm()}
          onClose={closeConfirm}
        />
      )}

      {node}
    </div>
  );
}
