// frontend/src/pages/OrganizationsPage.tsx
// ==================================================================
// FALVEX - Organization Page
// بيانات الشركة (مربوطة بـ backend/modules/organizations)
//
//   GET   /organizations/me → بيانات الشركة + _count (users, servers)
//   PATCH /organizations/me → { name?, slug? } (بنبعت الحقل اللي اتغير بس)
//
// ملاحظات:
//   - الباك مفيهوش فحص صلاحيات على PATCH، فالواجهة بتسمح بالتعديل لـ
//     OWNER/ADMIN بس (والأفضل إضافة requireRole في الباك لاحقًا).
//   - بعد الحفظ بنحدّث اسم الشركة في authStore عشان الـ Navbar يتغير فورًا.
//   - الـ slug: حروف صغيرة وأرقام وشرطات بس (نفس regex الباك)
//     والباك بيرجع 409 لو مستخدم عند شركة تانية.
//
// التصميم: كارت بروفايل (أفتار + اسم + @slug + أرقام) → [فورم التعديل | معلومات + روابط سريعة]
// ==================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowUpRight,
  Brain,
  Building2,
  CalendarDays,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  Hash,
  Lock,
  RefreshCw,
  Save,
  Server,
  SlidersHorizontal,
  Undo2,
  Users,
} from "lucide-react";

import { useToast } from "../components/ui/Toast";
import {
  Badge,
  Button,
  Card,
  ErrorState,
  Field,
  KeyValue,
  PageHeader,
  PageShell,
  Skeleton,
  TextInput,
  type IconType,
} from "../components/ui/kit";
import { parseApiError } from "../services/apiError";
import {
  getMyOrganization,
  updateMyOrganization,
  type AIModelStatus,
  type Organization,
  type UpdateOrganizationInput,
} from "../services/organizationsService";
import { selectUserRole, useAuthStore } from "../store/authStore";
import { formatDateTime, formatNumber, timeAgo } from "../utils/format";
import { useOrganizationAISocket } from "./organizations/useOrganizationAISocket";

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** اقتراح slug من الاسم (بيتعرض كزرار، مش بيتطبق لوحده) */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** حروف الأفتار: أول حرف من أول كلمتين */
function initials(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join("");
  return letters || "Z";
}

// ==================================================================
// AI Model Status Badge
// ==================================================================

interface StatusBadgeProps {
  status: AIModelStatus;
  retraining: boolean;
  modelReady: boolean;
}

function StatusBadge({ status, retraining, modelReady }: StatusBadgeProps) {
  const { t } = useTranslation("organization");

  const getStatusLabel = (): string => {
    switch (status) {
      case "NONE":
        return t("aiModel.status.NONE");
      case "PENDING":
        return t("aiModel.status.PENDING");
      case "TRAINING":
        return retraining
          ? t("aiModel.retraining")
          : t("aiModel.status.TRAINING");
      case "READY":
        return t("aiModel.status.READY");
      case "FAILED":
        return t("aiModel.status.FAILED");
    }
  };

  const getStatusConfig = (): {
    tone: "emerald" | "cyan" | "amber" | "rose" | "slate";
    icon: IconType;
  } => {
    switch (status) {
      case "NONE":
        return { tone: "slate", icon: Circle };
      case "PENDING":
        return { tone: "cyan", icon: Brain };
      case "TRAINING":
        return { tone: "amber", icon: Brain };
      case "READY":
        return { tone: "emerald", icon: Brain };
      case "FAILED":
        return { tone: "rose", icon: AlertTriangle };
    }
  };

  const { tone, icon: Icon } = getStatusConfig();
  const label = getStatusLabel();

  return (
    <Badge tone={tone} dot>
      <Icon className="h-3.5 w-3.5" />
      {label}
      {status === "READY" && modelReady && (
        <span className="ml-1.5 inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
          {t("aiModel.modelReady")}
        </span>
      )}
      {status === "TRAINING" && !retraining && !modelReady && (
        <span className="ml-1.5 inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
          {t("aiModel.modelNotReady")}
        </span>
      )}
    </Badge>
  );
}

// ==================================================================
// خلية رقم في كارت البروفايل
// ==================================================================

function ProfileStat({
  icon: Icon,
  label,
  value,
  hint,
  loading,
}: {
  icon: IconType;
  label: string;
  value: string;
  hint?: string;
  loading: boolean;
}) {
  return (
    <div className="min-w-0 px-5 py-4">
      <p className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
        <Icon className="h-3.5 w-3.5 text-cyan-400" />
        {label}
      </p>
      {loading ? (
        <Skeleton className="mt-2 h-7 w-16 rounded-md" />
      ) : (
        <p className="mt-1 truncate text-2xl font-bold tracking-tight tabular-nums text-white">
          {value}
        </p>
      )}
      {hint && !loading && (
        <p className="mt-0.5 truncate text-xs text-slate-500">{hint}</p>
      )}
    </div>
  );
}

// ==================================================================
// Page
// ==================================================================

export default function OrganizationsPage() {
  const { t } = useTranslation("organization");
  const toast = useToast();
  const navigate = useNavigate();
  const role = useAuthStore(selectUserRole);
  const canEdit = role === "OWNER" || role === "ADMIN";

  const [org, setOrg] = useState<Organization | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});

  // AI Model Socket State
  const [aiSocketData, setAiSocketData] = useState<{
    retraining: boolean;
    modelReady: boolean;
    modelVersion: number | null;
    trainedAt: string | null;
    trainingSource: string | null;
    error: string | null;
    at: string;
  } | null>(null);

  // Socket.IO listener for AI Model status
  useOrganizationAISocket({
    organizationId: org?.id ?? null,
    enabled: !!org?.id,
    onStatusUpdate: (payload) => {
      // Update AI model status from socket
      setOrg((prev) =>
        prev
          ? {
              ...prev,
              aiModelStatus: payload.status,
              aiModelLastError: payload.error,
              aiModelReadyAt: payload.modelReady
                ? payload.at
                : prev.aiModelReadyAt,
            }
          : null,
      );
      // Store additional socket data
      setAiSocketData({
        retraining: payload.retraining,
        modelReady: payload.modelReady,
        modelVersion: payload.modelVersion,
        trainedAt: payload.trainedAt,
        trainingSource: payload.trainingSource,
        error: payload.error,
        at: payload.at,
      });
    },
  });

  // ---------------- Load ----------------
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getMyOrganization();
      setOrg(data);
      setName(data.name);
      setSlug(data.slug);
      setError(null);
    } catch (err) {
      const { message } = parseApiError(err);
      setError(message);
      toast.error("Failed to load organization", message);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  // ---------------- Validation (نفس قواعد organizations.schema.ts) ----------------
  const errors = useMemo(() => {
    const e: Record<string, string> = {};
    const n = name.trim();
    if (n.length < 2) e.name = t("validation.nameMin");
    else if (n.length > 100) e.name = t("validation.nameMax");
    if (slug.length < 2) e.slug = t("validation.slugMin");
    else if (slug.length > 100) e.slug = t("validation.slugMax");
    else if (!SLUG_REGEX.test(slug)) e.slug = t("validation.slugFormat");
    return e;
  }, [name, slug, t]);

  const patch = useMemo<UpdateOrganizationInput>(() => {
    if (!org) return {};
    return {
      ...(name.trim() !== org.name && { name: name.trim() }),
      ...(slug !== org.slug && { slug }),
    };
  }, [org, name, slug]);

  const dirty = Object.keys(patch).length > 0;
  const hasErrors = Object.keys(errors).length > 0;

  // ---------------- Save ----------------
  const save = async () => {
    if (!dirty || hasErrors) return;
    setSaving(true);
    setServerErrors({});
    try {
      const res = await updateMyOrganization(patch);
      // PATCH مبيرجعش _count فنحافظ على القديم
      const merged: Organization = {
        ...res.organization,
        ...(org?._count && { _count: org._count }),
      };
      setOrg(merged);
      setName(merged.name);
      setSlug(merged.slug);

      // تحديث اسم الشركة في الـ store (الـ Navbar بيقرأ منه)
      const current = useAuthStore.getState().organization;
      if (current) {
        useAuthStore.setState({
          organization: { ...current, name: merged.name, slug: merged.slug },
        });
      }
      toast.success(res.message || t("details.updated"));
    } catch (err) {
      const parsed = parseApiError(err);
      // 409 = الـ slug مستخدم عند شركة تانية
      if (parsed.status === 409) setServerErrors({ slug: parsed.message });
      else setServerErrors(parsed.fieldErrors);
      toast.error(t("details.updateFailed"), parsed.message);
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    if (!org) return;
    setName(org.name);
    setSlug(org.slug);
    setServerErrors({});
  };

  const copyId = async () => {
    if (!org) return;
    try {
      await navigator.clipboard.writeText(org.id);
      toast.success(t("idCopied"));
    } catch {
      toast.error(t("copyFailed"), t("clipboardBlocked"));
    }
  };

  const quickLinks: {
    label: string;
    hint: string;
    path: string;
    icon: IconType;
  }[] = [
    {
      label: t("sidebar.links.servers"),
      hint: t("sidebar.links.serversHint"),
      path: "/servers",
      icon: Server,
    },
    {
      label: t("sidebar.links.policies"),
      hint: t("sidebar.links.policiesHint"),
      path: "/policies",
      icon: SlidersHorizontal,
    },
    {
      label: t("sidebar.links.reports"),
      hint: t("sidebar.links.reportsHint"),
      path: "/reports",
      icon: FileText,
    },
    {
      label: t("sidebar.links.team"),
      hint: t("sidebar.links.teamHint"),
      path: "/team",
      icon: Users,
    },
  ];

  // ==================================================================
  // Render
  // ==================================================================

  return (
    <PageShell>
      <PageHeader
        icon={Building2}
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <Button
            icon={RefreshCw}
            onClick={() => void load()}
            disabled={loading || saving}
          >
            {t("refresh")}
          </Button>
        }
      />

      {error && !org ? (
        <Card>
          <ErrorState message={error} onRetry={() => void load()} />
        </Card>
      ) : (
        <>
          {/* ---------- تنبيه الإيقاف ---------- */}
          {org && !org.isActive && (
            <div className="falvex-anim-fade-up flex items-center gap-3 rounded-2xl border border-rose-500/25 bg-rose-500/6 px-5 py-4 text-sm text-rose-200">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              {t("suspendedNotice")}
            </div>
          )}

          {/* ---------- كارت البروفايل ---------- */}
          <Card accent delay={60}>
            <div className="flex flex-col gap-5 p-6 sm:flex-row sm:items-center">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-linear-to-br from-cyan-400/25 to-blue-600/25 text-2xl font-bold text-cyan-200 shadow-lg shadow-cyan-500/10 ring-1 ring-cyan-400/25">
                {loading || !org ? (
                  <Building2 className="h-7 w-7" />
                ) : (
                  initials(org.name)
                )}
              </div>

              <div className="min-w-0 flex-1">
                {loading || !org ? (
                  <>
                    <Skeleton className="h-7 w-48 rounded-md" />
                    <Skeleton className="mt-2 h-4 w-32 rounded-md" />
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-3">
                      <h2
                        dir="auto"
                        className="truncate text-2xl font-bold tracking-tight text-white"
                      >
                        {org.name}
                      </h2>
                      <Badge tone={org.isActive ? "emerald" : "rose"} dot>
                        {org.isActive
                          ? t("status.active")
                          : t("status.suspended")}
                      </Badge>
                    </div>
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-sm text-slate-400">
                      <span>@{org.slug}</span>
                      <button
                        type="button"
                        onClick={() => void copyId()}
                        className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-slate-500 hover:bg-white/5 hover:text-cyan-300"
                      >
                        <Copy className="h-3 w-3" />
                        {t("copyId")}
                      </button>
                    </p>
                  </>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 divide-white/6 border-t border-white/6 sm:grid-cols-3 sm:divide-x">
              <ProfileStat
                icon={Users}
                label={t("stats.teamMembers")}
                value={formatNumber(org?._count?.users)}
                loading={loading}
              />
              <ProfileStat
                icon={Server}
                label={t("stats.protectedServers")}
                value={formatNumber(org?._count?.servers)}
                loading={loading}
              />
              <ProfileStat
                icon={CalendarDays}
                label={t("stats.workspaceAge")}
                value={org ? timeAgo(org.createdAt) : "—"}
                hint={
                  org
                    ? t("stats.since", { date: formatDateTime(org.createdAt) })
                    : undefined
                }
                loading={loading}
              />
            </div>
          </Card>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            {/* ---------- Edit form ---------- */}
            <Card className="p-6" delay={150}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    {t("details.title")}
                  </h2>
                  <p className="mt-1 text-sm text-slate-500">
                    {t("details.subtitle")}
                  </p>
                </div>
                {dirty && !loading && (
                  <Badge tone="amber" dot>
                    {t("details.unsavedChanges")}
                  </Badge>
                )}
              </div>

              {!canEdit && !loading && (
                <div className="mt-4 flex items-center gap-3 rounded-xl border border-white/8 bg-white/3 px-4 py-3 text-sm text-slate-400">
                  <Lock className="h-4 w-4 shrink-0 text-slate-500" />
                  {t("details.readOnlyNotice")}
                </div>
              )}

              {loading ? (
                <div className="mt-6 space-y-5">
                  <Skeleton className="h-11 w-full rounded-xl" />
                  <Skeleton className="h-11 w-full rounded-xl" />
                </div>
              ) : (
                <div className="mt-6 space-y-5">
                  <Field
                    label={t("details.companyName")}
                    error={errors.name ?? serverErrors.name}
                  >
                    <TextInput
                      icon={Building2}
                      value={name}
                      disabled={!canEdit || saving}
                      invalid={Boolean(errors.name ?? serverErrors.name)}
                      onChange={(e) => setName(e.target.value)}
                      maxLength={100}
                    />
                  </Field>

                  <Field
                    label={t("details.workspaceSlug")}
                    error={errors.slug ?? serverErrors.slug}
                    hint={t("details.slugHint")}
                  >
                    <TextInput
                      icon={Hash}
                      value={slug}
                      disabled={!canEdit || saving}
                      invalid={Boolean(errors.slug ?? serverErrors.slug)}
                      onChange={(e) => {
                        setSlug(e.target.value.toLowerCase());
                        setServerErrors((s) => ({ ...s, slug: "" }));
                      }}
                      maxLength={100}
                      autoComplete="off"
                    />
                  </Field>

                  {canEdit &&
                    name.trim() &&
                    slugify(name) !== slug &&
                    SLUG_REGEX.test(slugify(name)) && (
                      <button
                        type="button"
                        onClick={() => setSlug(slugify(name))}
                        className="text-xs text-cyan-400/80 hover:text-cyan-300"
                      >
                        {t("details.useSuggestedSlug", { slug: slugify(name) })}
                      </button>
                    )}

                  {canEdit && (
                    <div className="flex items-center justify-end gap-2 border-t border-white/6 pt-5">
                      {dirty && (
                        <Button
                          variant="ghost"
                          icon={Undo2}
                          onClick={discard}
                          disabled={saving}
                        >
                          {t("details.discard")}
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        icon={Save}
                        loading={saving}
                        disabled={!dirty || hasErrors}
                        onClick={() => void save()}
                      >
                        {t("details.saveChanges")}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </Card>

            {/* ---------- العمود الجانبي ---------- */}
            <div className="space-y-6">
              <Card className="p-6" delay={210}>
                <h2 className="mb-2 text-base font-semibold text-white">
                  {t("sidebar.infoTitle")}
                </h2>
                {loading || !org ? (
                  <div className="space-y-3 pt-2">
                    {[0, 1, 2].map((i) => (
                      <Skeleton key={i} className="h-5 w-full" />
                    ))}
                  </div>
                ) : (
                  <>
                    <KeyValue label={t("sidebar.orgId")} mono>
                      <span className="inline-flex items-center gap-2">
                        {org.id}
                        <button
                          type="button"
                          aria-label={t("copyId")}
                          className="text-slate-500 hover:text-cyan-300"
                          onClick={() => void copyId()}
                        >
                          <Copy className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </KeyValue>
                    <KeyValue label={t("sidebar.created")}>
                      {formatDateTime(org.createdAt)}
                    </KeyValue>
                    <KeyValue label={t("sidebar.updated")}>
                      {formatDateTime(org.updatedAt)}
                    </KeyValue>
                  </>
                )}
              </Card>

              {/* ---------- AI Model Status ---------- */}
              <Card className="p-6" delay={240}>
                <h2 className="mb-4 text-base font-semibold text-white flex items-center gap-2">
                  <Brain className="h-4 w-4 text-cyan-400" />
                  {t("aiModel.title")}
                </h2>
                {loading || !org ? (
                  <div className="space-y-3">
                    {[0, 1, 2, 3].map((i) => (
                      <Skeleton key={i} className="h-5 w-full" />
                    ))}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {/* Status Badge */}
                    <div className="flex items-center gap-3">
                      <StatusBadge
                        status={org.aiModelStatus}
                        retraining={aiSocketData?.retraining ?? false}
                        modelReady={aiSocketData?.modelReady ?? false}
                      />
                    </div>

                    {/* Details Grid */}
                    <div className="grid grid-cols-2 gap-3 text-sm">
                      {org.aiModelRequestedAt && (
                        <div className="rounded-lg bg-white/3 p-3">
                          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            {t("aiModel.requestedAt")}
                          </p>
                          <p className="mt-0.5 font-mono text-slate-200">
                            {formatDateTime(org.aiModelRequestedAt)}
                          </p>
                        </div>
                      )}
                      {org.aiModelReadyAt && (
                        <div className="rounded-lg bg-white/3 p-3">
                          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            {t("aiModel.readyAt")}
                          </p>
                          <p className="mt-0.5 font-mono text-slate-200">
                            {formatDateTime(org.aiModelReadyAt)}
                          </p>
                        </div>
                      )}
                      {aiSocketData?.modelVersion !== null &&
                        aiSocketData?.modelVersion !== undefined && (
                          <div className="rounded-lg bg-white/3 p-3">
                            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                              {t("aiModel.version")}
                            </p>
                            <p className="mt-0.5 font-mono text-slate-200">
                              v{aiSocketData.modelVersion}
                            </p>
                          </div>
                        )}
                      {aiSocketData?.trainedAt && (
                        <div className="rounded-lg bg-white/3 p-3">
                          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            {t("aiModel.trainedAt")}
                          </p>
                          <p className="mt-0.5 font-mono text-slate-200">
                            {formatDateTime(aiSocketData.trainedAt)}
                          </p>
                        </div>
                      )}
                      <div className="rounded-lg bg-white/3 p-3">
                        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                          {t("aiModel.attempts")}
                        </p>
                        <p className="mt-0.5 font-mono text-slate-200">
                          {org.aiModelAttempts}
                        </p>
                      </div>
                      {aiSocketData?.trainingSource && (
                        <div className="rounded-lg bg-white/3 p-3 col-span-2">
                          <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                            {t("aiModel.trainingSource")}
                          </p>
                          <p className="mt-0.5 font-mono text-slate-200 truncate">
                            {aiSocketData.trainingSource}
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Last Error */}
                    {org.aiModelStatus === "FAILED" && org.aiModelLastError && (
                      <div className="rounded-xl border border-rose-500/25 bg-rose-500/5 p-4">
                        <div className="flex items-center gap-2 text-sm font-medium text-rose-300">
                          <AlertTriangle className="h-4 w-4" />
                          {t("aiModel.lastError")}
                        </div>
                        <p className="mt-2 text-xs text-slate-300 font-mono break-all">
                          {org.aiModelLastError}
                        </p>
                        {aiSocketData?.error &&
                          aiSocketData.error !== org.aiModelLastError && (
                            <p className="mt-1 text-xs text-slate-500">
                              <span className="font-medium">
                                {t("aiModel.lastError")} (Socket):
                              </span>{" "}
                              {aiSocketData.error}
                            </p>
                          )}
                      </div>
                    )}

                    {/* Retraining Notice */}
                    {aiSocketData?.retraining &&
                      org.aiModelStatus === "TRAINING" &&
                      aiSocketData?.modelReady && (
                        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-4">
                          <div className="flex items-center gap-2 text-sm font-medium text-amber-300">
                            <ArrowUpRight className="h-4 w-4" />
                            {t("aiModel.retrainingInProgress")}
                          </div>
                          <p className="mt-1 text-xs text-slate-400">
                            {t("aiModel.modelActive")}
                          </p>
                        </div>
                      )}

                    {/* Model Ready State */}
                    {org.aiModelStatus === "READY" && (
                      <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4">
                        <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
                          <Circle className="h-4 w-4" />
                          {t("aiModel.modelReady")}
                        </div>
                        {aiSocketData?.modelVersion !== null &&
                          aiSocketData?.modelVersion !== undefined && (
                            <p className="mt-1 text-xs text-slate-400">
                              {t("aiModel.version")} v
                              {aiSocketData.modelVersion}
                              {aiSocketData?.trainedAt &&
                                ` • ${t("aiModel.trainedAt")} ${timeAgo(aiSocketData.trainedAt)}`}
                            </p>
                          )}
                      </div>
                    )}

                    {/* NONE State */}
                    {org.aiModelStatus === "NONE" && (
                      <div className="rounded-xl border border-slate-500/20 bg-slate-500/5 p-4 text-center">
                        <Brain className="mx-auto h-8 w-8 text-slate-500" />
                        <p className="mt-2 text-sm text-slate-400">
                          {t("aiModel.statusLabels.NONE")}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </Card>

              <Card className="p-3" delay={270}>
                <p className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  {t("sidebar.quickLinks")}
                </p>
                <ul>
                  {quickLinks.map((l) => (
                    <li key={l.path}>
                      <button
                        type="button"
                        onClick={() => navigate(l.path)}
                        className="group flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition hover:bg-white/5"
                      >
                        <l.icon className="h-4 w-4 shrink-0 text-cyan-300" />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-white">
                            {l.label}
                          </span>
                          <span className="block truncate text-xs text-slate-500">
                            {l.hint}
                          </span>
                        </span>
                        <ChevronRight className="h-4 w-4 text-slate-600 transition group-hover:translate-x-0.5 group-hover:text-cyan-300" />
                      </button>
                    </li>
                  ))}
                </ul>
              </Card>
            </div>
          </div>
        </>
      )}
    </PageShell>
  );
}
