// frontend/src/pages/PoliciesPage.tsx
// ==================================================================
// FALVEX - Policies Page (Policy Fields + Additional AI Budget + Behavior Tracking Toggle/Snippet)
// مربوطة بـ backend/modules/policies & backend/modules/behavior
//   GET   /policies/me                       → الإعدادات الحالية
//   GET   /policies/defaults                 → القيم الافتراضية
//   PATCH /policies/me                       → إرسال الحقول المتغيرة فقط
//   POST  /policies/me/reset                 → { confirm: true, fields? }
//   GET   /behavior/servers/:serverId/snippet → داخل BehaviorTrackingSection
// ==================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bot,
  Coins,
  Gauge,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
  Undo2,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useToast } from "../components/ui/Toast";
import {
  Button,
  Card,
  ErrorState,
  Field,
  Modal,
  PageHeader,
  PageShell,
  Skeleton,
  TextInput,
} from "../components/ui/kit";
import { parseApiError } from "../services/apiError";
import {
  getMyPolicy,
  getPolicyDefaults,
  resetMyPolicy,
  updateMyPolicy,
  type Policy,
  type PolicyChange,
  type PolicyFieldKey,
  type PolicyValues,
} from "../services/policiesService";
import { selectUserRole, useAuthStore } from "../store/authStore";
import { cn, formatNumber, timeAgo } from "../utils/format";
import BehaviorTrackingSection from "./policies/BehaviorTrackingSection";
import { Section, ToggleRow } from "./policies/blocks";
import {
  BOOL_KEYS,
  NUM_META,
  buildPatch,
  parseDecimal,
  parseInt10,
  toDraft,
  validate,
  type BoolKey,
  type Draft,
  type NumKey,
} from "./policies/form";

function formatChangeVal(
  val: number | boolean | string[] | null,
  autoLabel: string,
): string {
  if (val === null) return autoLabel;
  if (Array.isArray(val)) return val.length === 0 ? "[]" : val.join(", ");
  return String(val);
}

function formatUsd(value: number, language: string | undefined): string {
  const lang = language ?? "en";
  const locale = lang.startsWith("ar")
    ? "ar-u-nu-latn"
    : lang.startsWith("de")
      ? "de-DE"
      : lang.startsWith("zh")
        ? "zh-CN"
        : "en-US";
  const safe = Number.isFinite(value) ? value : 0;
  return `$${safe.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })}`;
}

export default function PoliciesPage() {
  const { t, i18n } = useTranslation(["policies", "common"]);
  const toast = useToast();
  const role = useAuthStore(selectUserRole);
  const canEdit = role !== null && ["OWNER", "ADMIN", "ANALYST"].includes(role);

  const [policy, setPolicy] = useState<Policy | null>(null);
  const [defaults, setDefaults] = useState<PolicyValues | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingTracking, setTogglingTracking] = useState(false);
  const [resetFields, setResetFields] = useState<
    PolicyFieldKey[] | null | undefined
  >(undefined);
  const [lastChanges, setLastChanges] = useState<PolicyChange[]>([]);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});

  // ---------------- Load ----------------
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [p, d] = await Promise.all([getMyPolicy(), getPolicyDefaults()]);
      setPolicy(p);
      setDefaults(d);
      setDraft(toDraft(p));
      setServerErrors({});
      setError(null);
    } catch (err) {
      const { message } = parseApiError(err);
      setError(message);
      toast.error(t("toast.loadFailed"), message);
    } finally {
      setLoading(false);
    }
  }, [t, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  // ---------------- Derived ----------------
  const clientErrors = useMemo(
    () =>
      draft
        ? validate(draft, (k, opts) =>
            String(t(k as never, (opts || {}) as never)),
          )
        : {},
    [draft, t],
  );
  const errors = useMemo(() => {
    const merged: Record<string, string> = { ...serverErrors };
    for (const [k, v] of Object.entries(clientErrors)) {
      if (v) merged[k] = v;
    }
    // ربط أخطاء عناصر array مثل behaviorExcludedPaths.3
    for (const [k, v] of Object.entries(serverErrors)) {
      if (
        k.startsWith("behaviorExcludedPaths.") &&
        !merged.behaviorExcludedPaths
      ) {
        merged.behaviorExcludedPaths = v;
      }
    }
    return merged;
  }, [clientErrors, serverErrors]);

  const hasClientErrors = Object.keys(clientErrors).length > 0;
  const patch = useMemo(
    () => (draft && policy ? buildPatch(draft, policy) : {}),
    [draft, policy],
  );
  const dirtyCount = Object.keys(patch).length;
  const dirty = dirtyCount > 0;

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // ---------------- Handlers ----------------
  const clearServerErr = (key: string) => {
    setServerErrors((prev) => {
      if (!prev[key] && !Object.keys(prev).some((k) => k.startsWith(`${key}.`)))
        return prev;
      const next = { ...prev };
      delete next[key];
      for (const k of Object.keys(next)) {
        if (k.startsWith(`${key}.`)) delete next[k];
      }
      return next;
    });
  };

  const setNum = (key: NumKey, value: string) => {
    clearServerErr(key);
    setDraft((d) => (d ? { ...d, [key]: value } : d));
  };
  const setBool = (key: BoolKey, value: boolean) => {
    clearServerErr(key);
    setDraft((d) => (d ? { ...d, [key]: value } : d));
  };
  const setExcludedPaths = (paths: string[]) => {
    clearServerErr("behaviorExcludedPaths");
    setDraft((d) => (d ? { ...d, behaviorExcludedPaths: paths } : d));
  };

  const isModified = (key: NumKey | BoolKey) => {
    if (!draft || !policy) return false;
    if ((BOOL_KEYS as string[]).includes(key))
      return draft[key as BoolKey] !== policy[key as BoolKey];
    const numKey = key as NumKey;
    const meta = NUM_META[numKey];
    const saved = policy[numKey] as number | null;
    const raw = draft[numKey].trim();
    if (meta.maxDecimals !== undefined) {
      if (saved === null) return raw !== "";
      const parsed = parseDecimal(raw);
      return parsed === undefined || parsed !== saved;
    }
    return raw !== (saved === null ? "" : String(saved));
  };

  const applyMutationResult = (res: {
    message: string;
    policy: Policy;
    changes: PolicyChange[];
  }) => {
    setPolicy(res.policy);
    setDraft(toDraft(res.policy));
    setLastChanges(res.changes);
    setServerErrors({});
    if (res.changes.length === 0) {
      toast.info(res.message);
    } else {
      toast.success(
        res.message,
        t("toast.updated", { count: res.changes.length }),
      );
    }
  };

  const save = async () => {
    if (!dirty || hasClientErrors) return;
    setSaving(true);
    setServerErrors({});
    try {
      const res = await updateMyPolicy(patch);
      applyMutationResult(res);
    } catch (err) {
      const parsed = parseApiError(err);
      if (Object.keys(parsed.fieldErrors).length > 0) {
        setServerErrors(parsed.fieldErrors);
      }
      toast.error(
        parsed.status === 403 ? t("toast.forbidden") : t("toast.saveFailed"),
        parsed.message,
      );
    } finally {
      setSaving(false);
    }
  };

  // تفعيل/إيقاف Behavior Tracking مباشرة بعد موافقة المستخدم الصريحة
  const handleToggleTracking = async (enable: boolean): Promise<boolean> => {
    setTogglingTracking(true);
    try {
      const res = await updateMyPolicy({ enableBehaviorTracking: enable });
      setPolicy(res.policy);
      setDraft((d) =>
        d
          ? { ...d, enableBehaviorTracking: res.policy.enableBehaviorTracking }
          : toDraft(res.policy),
      );
      setLastChanges(res.changes);
      if (res.changes.length === 0) {
        toast.info(res.message);
      } else {
        toast.success(
          res.message,
          t("toast.updated", { count: res.changes.length }),
        );
      }
      return res.policy.enableBehaviorTracking === enable;
    } catch (err) {
      const parsed = parseApiError(err);
      toast.error(
        parsed.status === 403 ? t("toast.forbidden") : t("toast.saveFailed"),
        parsed.message,
      );
      return false;
    } finally {
      setTogglingTracking(false);
    }
  };

  const confirmReset = async () => {
    if (resetFields === undefined) return;
    setSaving(true);
    try {
      const res = await resetMyPolicy(resetFields ?? undefined);
      applyMutationResult(res);
      setResetFields(undefined);
    } catch (err) {
      const parsed = parseApiError(err);
      if (Object.keys(parsed.fieldErrors).length > 0) {
        setServerErrors(parsed.fieldErrors);
      }
      toast.error(t("toast.resetFailed"), parsed.message);
    } finally {
      setSaving(false);
    }
  };

  // ---------------- Zone preview ----------------
  const zones = useMemo(() => {
    const read = (key: NumKey) => {
      const n = draft && !errors[key] ? parseInt10(draft[key]) : undefined;
      return n ?? (policy ? (policy[key] as number) : 0);
    };
    const allow = read("allowMaxScore");
    const rate = Math.max(allow, read("rateLimitMaxScore"));
    const challenge = Math.max(rate, read("challengeMaxScore"));
    return [
      {
        name: t("zones.allow"),
        range: `0 – ${allow}`,
        width: allow + 1,
        cls: "bg-emerald-400",
      },
      {
        name: t("zones.rateLimit"),
        range: `${allow + 1} – ${rate}`,
        width: rate - allow,
        cls: "bg-amber-400",
      },
      {
        name: t("zones.challenge"),
        range: `${rate + 1} – ${challenge}`,
        width: challenge - rate,
        cls: "bg-indigo-400",
      },
      {
        name: t("zones.block"),
        range: `${challenge + 1} – 100`,
        width: 100 - challenge,
        cls: "bg-rose-500",
      },
    ];
  }, [draft, errors, policy, t]);

  // ---------------- Numeric field renderer ----------------
  const num = (key: NumKey) => {
    if (!draft || !defaults) return null;
    const meta = NUM_META[key];
    const def = defaults[key];
    const defStr = def === null ? t("auto") : formatNumber(def);
    const hintText = `${t(`fields.${key}.hint` as never)} ${t("defaultSuffix", { val: defStr })}${meta.unit && def !== null ? ` ${meta.unit}` : ""}`;

    return (
      <Field
        key={key}
        label={t(`fields.${key}.label` as never) || meta.label}
        error={errors[key]}
        hint={hintText}
      >
        <div className="relative">
          <TextInput
            inputMode={meta.maxDecimals !== undefined ? "decimal" : "numeric"}
            value={draft[key]}
            disabled={!canEdit || saving}
            invalid={Boolean(errors[key])}
            placeholder={meta.nullable ? t("auto") : undefined}
            onChange={(e) => setNum(key, e.target.value)}
            className={cn(
              isModified(key) && "border-amber-400/40",
              meta.unit && "pe-16",
            )}
          />
          {meta.unit && (
            <span className="pointer-events-none absolute end-3.5 top-1/2 -translate-y-1/2 text-xs text-slate-500">
              {meta.unit}
            </span>
          )}
        </div>
      </Field>
    );
  };

  const resetBtn = (fields: PolicyFieldKey[]) =>
    canEdit ? (
      <Button
        variant="ghost"
        size="sm"
        icon={RotateCcw}
        disabled={saving || togglingTracking}
        onClick={() => setResetFields(fields)}
      >
        {t("sections.resetSection")}
      </Button>
    ) : undefined;

  return (
    <PageShell>
      <PageHeader
        icon={SlidersHorizontal}
        title={t("page.title")}
        subtitle={t("page.subtitle")}
        actions={
          <>
            <Button
              icon={RefreshCw}
              onClick={() => void load()}
              disabled={loading || saving}
            >
              {t("page.reload")}
            </Button>
            {canEdit && (
              <Button
                icon={RotateCcw}
                variant="danger"
                onClick={() => setResetFields(null)}
                disabled={loading || saving}
              >
                {t("page.reset")}
              </Button>
            )}
          </>
        }
      />

      {!canEdit && !loading && (
        <div className="falvex-anim-fade-up flex items-center gap-3 rounded-xl border border-white/8 bg-white/3 px-4 py-3 text-sm text-slate-400">
          <Lock className="h-4 w-4 shrink-0 text-slate-500" />
          {t("page.readOnly")}
        </div>
      )}

      {error && !policy ? (
        <Card>
          <ErrorState message={error} onRetry={() => void load()} />
        </Card>
      ) : loading || !draft || !defaults || !policy ? (
        <div className="space-y-6">
          <Skeleton className="h-52 w-full rounded-2xl" />
          <div className="grid gap-6 lg:grid-cols-2">
            <Skeleton className="h-72 w-full rounded-2xl" />
            <Skeleton className="h-72 w-full rounded-2xl" />
          </div>
        </div>
      ) : (
        <>
          {/* ============ Risk thresholds ============ */}
          <Section
            icon={Gauge}
            title={t("sections.thresholds.title")}
            description={t("sections.thresholds.desc")}
            delay={0}
            action={resetBtn([
              "allowMaxScore",
              "rateLimitMaxScore",
              "challengeMaxScore",
            ])}
          >
            <div>
              <div className="flex h-4 w-full overflow-hidden rounded-full bg-white/6">
                {zones.map((z) => (
                  <div
                    key={z.name}
                    className={cn(
                      "h-full transition-all duration-500 ease-out",
                      z.cls,
                    )}
                    style={{ width: `${z.width}%` }}
                    title={`${z.name}: ${z.range}`}
                  />
                ))}
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {zones.map((z) => (
                  <div
                    key={z.name}
                    className="flex items-center gap-2.5 text-xs"
                  >
                    <span className={cn("h-2.5 w-2.5 rounded-full", z.cls)} />
                    <span className="text-slate-300">{z.name}</span>
                    <span className="text-slate-500">{z.range}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid gap-5 border-t border-white/6 pt-5 sm:grid-cols-3">
              {(
                [
                  "allowMaxScore",
                  "rateLimitMaxScore",
                  "challengeMaxScore",
                ] as const
              ).map((key) => (
                <div key={key} className="space-y-3">
                  {num(key)}
                  <input
                    type="range"
                    min={0}
                    max={99}
                    disabled={!canEdit || saving}
                    value={Math.min(
                      99,
                      Math.max(0, parseInt10(draft[key]) ?? 0),
                    )}
                    onChange={(e) => setNum(key, e.target.value)}
                    className="h-1.5 w-full cursor-pointer accent-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
                    aria-label={
                      t(`fields.${key}.label` as never) || NUM_META[key].label
                    }
                  />
                </div>
              ))}
            </div>
          </Section>

          <div className="grid gap-6 lg:grid-cols-2">
            {/* ============ Challenges ============ */}
            <Section
              icon={ShieldCheck}
              title={t("sections.challenges.title")}
              description={t("sections.challenges.desc")}
              delay={60}
              action={resetBtn([
                "enableJsChallenge",
                "challengeAllVisitors",
                "passTokenTtlMinutes",
              ])}
            >
              <ToggleRow
                label={t("sections.challenges.silentJs")}
                hint={t("sections.challenges.silentJsHint")}
                checked={draft.enableJsChallenge}
                modified={isModified("enableJsChallenge")}
                disabled={!canEdit || saving}
                onChange={(v) => setBool("enableJsChallenge", v)}
              />
              <ToggleRow
                label={t("sections.challenges.challengeAll")}
                hint={t("sections.challenges.challengeAllHint")}
                checked={draft.challengeAllVisitors}
                modified={isModified("challengeAllVisitors")}
                disabled={!canEdit || saving}
                onChange={(v) => setBool("challengeAllVisitors", v)}
              />
              {num("passTokenTtlMinutes")}
            </Section>

            {/* ============ AI ============ */}
            <Section
              icon={Bot}
              title={t("sections.ai.title")}
              description={t("sections.ai.desc")}
              delay={120}
              action={resetBtn(["enableAiAnomaly"])}
            >
              <ToggleRow
                label={t("sections.ai.useAi")}
                hint={t("sections.ai.useAiHint")}
                checked={draft.enableAiAnomaly}
                modified={isModified("enableAiAnomaly")}
                disabled={!canEdit || saving}
                onChange={(v) => setBool("enableAiAnomaly", v)}
              />
              <p className="rounded-xl border border-cyan-400/15 bg-cyan-500/5 px-4 py-3 text-xs leading-relaxed text-slate-400">
                {t("sections.ai.note")}
              </p>
            </Section>

            {/* ============ Rate limiting ============ */}
            <Section
              icon={Timer}
              title={t("sections.rateLimiting.title")}
              description={t("sections.rateLimiting.desc")}
              delay={180}
              action={resetBtn([
                "rateLimitRequests",
                "rateLimitWindowSec",
                "maxRequestsPerIp",
                "maxRequestsWindowSec",
                "banOnMaxRequests",
              ])}
            >
              <div className="grid gap-5 sm:grid-cols-2">
                {num("rateLimitRequests")}
                {num("rateLimitWindowSec")}
                {num("maxRequestsPerIp")}
                {num("maxRequestsWindowSec")}
              </div>
              <ToggleRow
                label={t("sections.rateLimiting.banOnHard")}
                hint={t("sections.rateLimiting.banOnHardHint")}
                checked={draft.banOnMaxRequests}
                modified={isModified("banOnMaxRequests")}
                disabled={!canEdit || saving}
                onChange={(v) => setBool("banOnMaxRequests", v)}
              />
            </Section>

            {/* ============ Automatic bans ============ */}
            <Section
              icon={ShieldAlert}
              title={t("sections.autoBans.title")}
              description={t("sections.autoBans.desc")}
              delay={240}
              action={resetBtn([
                "autoBanAfterFails",
                "temporaryBanMinutes",
                "permanentBanScore",
              ])}
            >
              <div className="grid gap-5 sm:grid-cols-2">
                {num("autoBanAfterFails")}
                {num("temporaryBanMinutes")}
              </div>
              {num("permanentBanScore")}
            </Section>
          </div>

          {/* ============ Additional AI Budget ============ */}
          <Section
            icon={Coins}
            title={t("sections.aiBudget.title")}
            description={t("sections.aiBudget.desc")}
            delay={270}
            action={resetBtn(["aiAdditionalMonthlyBudgetUsd"])}
          >
            <div className="grid gap-5 lg:grid-cols-2 lg:items-start">
              <div className="rounded-xl border border-cyan-400/20 bg-cyan-500/5 px-4 py-3.5">
                <p className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
                  {t("sections.aiBudget.currentLabel")}
                </p>
                <p
                  className="mt-1.5 font-display text-3xl font-normal leading-none tracking-[-0.02em] text-white tabular-nums"
                  data-testid="additional-ai-budget-current"
                >
                  {formatUsd(
                    policy.aiAdditionalMonthlyBudgetUsd,
                    i18n.resolvedLanguage ?? i18n.language,
                  )}
                </p>
                <p className="mt-2 text-xs leading-relaxed text-slate-500">
                  {policy.aiAdditionalMonthlyBudgetUsd > 0
                    ? t("sections.aiBudget.currentActive")
                    : t("sections.aiBudget.currentZero")}
                </p>
              </div>
              {num("aiAdditionalMonthlyBudgetUsd")}
            </div>
            <p className="rounded-xl border border-cyan-400/15 bg-cyan-500/5 px-4 py-3 text-xs leading-relaxed text-slate-400">
              {t("sections.aiBudget.note")}
            </p>
          </Section>

          {/* ============ Server capacity ============ */}
          <Section
            icon={Server}
            title={t("sections.capacity.title")}
            description={t("sections.capacity.desc")}
            delay={300}
            action={resetBtn(["maxServerRps", "capacityWarnPercent"])}
          >
            <div className="grid gap-5 sm:grid-cols-2">
              {num("maxServerRps")}
              {num("capacityWarnPercent")}
            </div>
          </Section>

          {/* ============ Behavior Tracking Settings & Snippet ============ */}
          <BehaviorTrackingSection
            policy={policy}
            draft={draft}
            canEdit={canEdit}
            saving={saving}
            togglingTracking={togglingTracking}
            excludedPathsError={errors.behaviorExcludedPaths}
            renderNumField={(k) => num(k)}
            onToggleTracking={handleToggleTracking}
            onSetBool={setBool}
            onSetExcludedPaths={setExcludedPaths}
            onResetSection={() =>
              setResetFields([
                "enableBehaviorTracking",
                "behaviorRetentionDays",
                "behaviorSampleRate",
                "behaviorExcludedPaths",
                "behaviorCollectMouse",
                "behaviorRequireConsent",
                "behaviorUseBeacon",
              ])
            }
            isModified={(k) => isModified(k)}
          />

          {/* ============ آخر تعديل اتحفظ ============ */}
          {lastChanges.length > 0 && (
            <Card className="p-5" accent>
              <div className="mb-3 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">
                  {t("lastChanges.title")}
                </h3>
                <button
                  type="button"
                  onClick={() => setLastChanges([])}
                  className="text-slate-500 hover:text-white"
                  aria-label={t("lastChanges.dismiss")}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <ul className="space-y-1.5">
                {lastChanges.map((c) => (
                  <li
                    key={c.field}
                    className="flex flex-wrap items-center gap-2 text-sm"
                  >
                    <span className="font-mono text-xs text-slate-300">
                      {c.field}
                    </span>
                    <span className="text-slate-600">
                      {formatChangeVal(c.from, t("auto"))}
                    </span>
                    <span className="text-slate-600">→</span>
                    <span className="text-emerald-300">
                      {formatChangeVal(c.to, t("auto"))}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <p className="text-center text-xs text-slate-600">
            {t("updatedAt", { time: timeAgo(policy.updatedAt) })}
          </p>

          {/* ============ شريط الحفظ ============ */}
          {canEdit && dirty && (
            <div className="sticky bottom-4 z-30 flex justify-center">
              <div className="falvex-anim-scale-in flex w-full max-w-xl items-center justify-between gap-4 rounded-2xl border border-amber-400/25 bg-[#0D1013]/95 px-5 py-3.5 shadow-2xl shadow-black/60 backdrop-blur-xl">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white">
                    {t("bar.unsaved", { count: dirtyCount })}
                  </p>
                  <p className="truncate text-xs text-slate-500">
                    {hasClientErrors ? t("bar.fixErrors") : t("bar.review")}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    variant="ghost"
                    icon={Undo2}
                    disabled={saving}
                    onClick={() => {
                      if (policy) setDraft(toDraft(policy));
                      setServerErrors({});
                    }}
                  >
                    {t("bar.discard")}
                  </Button>
                  <Button
                    variant="primary"
                    icon={Save}
                    loading={saving}
                    disabled={hasClientErrors}
                    onClick={() => void save()}
                  >
                    {t("bar.save")}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ============ Reset confirm (All or Selected Fields) ============ */}
      <Modal
        open={resetFields !== undefined}
        onClose={() => !saving && setResetFields(undefined)}
        title={
          resetFields === null
            ? t("resetModal.title")
            : t("resetModal.sectionTitle")
        }
        description={
          resetFields === null
            ? t("resetModal.description")
            : t("resetModal.sectionDesc", { count: resetFields?.length ?? 0 })
        }
        icon={RotateCcw}
        tone="amber"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setResetFields(undefined)}
              disabled={saving}
            >
              {t("actions.cancel", { ns: "common" })}
            </Button>
            <Button
              variant="danger"
              loading={saving}
              onClick={() => void confirmReset()}
            >
              {resetFields === null
                ? t("resetModal.confirm")
                : t("resetModal.confirmSection")}
            </Button>
          </>
        }
      />
    </PageShell>
  );
}
