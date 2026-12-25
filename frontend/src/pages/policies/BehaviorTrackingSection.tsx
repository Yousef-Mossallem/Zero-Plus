// frontend/src/pages/policies/BehaviorTrackingSection.tsx
// ==================================================================
// قسم إعدادات Behavior Tracking داخل صفحة Policies + طلب الـ Tracking Snippet
//  - لا يحتوي على أي Analytics أو Charts أو Verification أو Rotation
//  - التفعيل يتطلب موافقة صريحة على التحذير القانوني قبل إرسال PATCH
//  - الـ Snippet يُطلب فقط من GET /behavior/servers/:serverId/snippet بعد نجاح التفعيل
// ==================================================================

import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  ErrorState,
  Field,
  Modal,
  SelectInput,
  Skeleton,
  TextInput,
} from "../../components/ui/kit";
import { parseApiError } from "../../services/apiError";
import {
  getBehaviorSnippet,
  type BehaviorSnippetData,
  type Policy,
} from "../../services/policiesService";
import { listServers, type Server } from "../../services/serversService";
import { Section, ToggleRow } from "./blocks";
import { validateExcludedPath, type BoolKey, type Draft } from "./form";

export default function BehaviorTrackingSection({
  policy,
  draft,
  canEdit,
  saving,
  togglingTracking,
  excludedPathsError,
  renderNumField,
  onToggleTracking,
  onSetBool,
  onSetExcludedPaths,
  onResetSection,
  isModified,
}: {
  policy: Policy;
  draft: Draft;
  canEdit: boolean;
  saving: boolean;
  togglingTracking: boolean;
  excludedPathsError?: string;
  renderNumField: (
    key: "behaviorRetentionDays" | "behaviorSampleRate",
  ) => ReactNode;
  onToggleTracking: (enable: boolean) => Promise<boolean>;
  onSetBool: (key: BoolKey, value: boolean) => void;
  onSetExcludedPaths: (paths: string[]) => void;
  onResetSection: () => void;
  isModified: (key: BoolKey) => boolean;
}) {
  const { t } = useTranslation(["policies", "common"]);

  const [warningOpen, setWarningOpen] = useState(false);
  const [pathInput, setPathInput] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);

  const [servers, setServers] = useState<Server[]>([]);
  const [serversLoaded, setServersLoaded] = useState(false);
  const [selectedServerId, setSelectedServerId] = useState<string>("");

  const [snippet, setSnippet] = useState<BehaviorSnippetData | null>(null);
  const [snippetLoading, setSnippetLoading] = useState(false);
  const [snippetError, setSnippetError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"snippet" | "url" | null>(
    null,
  );

  // تحميل السيرفرات لاختيار السيرفر عند عرض الـ Snippet
  useEffect(() => {
    let active = true;
    listServers({ limit: 100 })
      .then((res) => {
        if (!active) return;
        setServers(res.data);
        if (res.data.length > 0) {
          setSelectedServerId((prev) => prev || res.data[0].id);
        }
        setServersLoaded(true);
      })
      .catch(() => {
        if (active) setServersLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const fetchSnippet = useCallback(
    async (srvId: string) => {
      if (!srvId) return;
      setSnippetLoading(true);
      setSnippetError(null);
      try {
        const data = await getBehaviorSnippet(srvId);
        setSnippet(data);
      } catch (err) {
        const parsed = parseApiError(err);
        if (parsed.status === 503) {
          setSnippetError(t("behavior.snippetUnavailable503"));
        } else {
          setSnippetError(parsed.message);
        }
        setSnippet(null);
      } finally {
        setSnippetLoading(false);
      }
    },
    [t],
  );

  // عند فتح الصفحة والتتبع مفعّل بالفعل، أو عند تغيير السيرفر والتتبع مفعّل
  useEffect(() => {
    if (!policy.enableBehaviorTracking) {
      setSnippet(null);
      setSnippetError(null);
      return;
    }
    if (selectedServerId) {
      void fetchSnippet(selectedServerId);
    }
  }, [policy.enableBehaviorTracking, selectedServerId, fetchSnippet]);

  const handleMasterToggle = async (next: boolean) => {
    if (!canEdit || saving || togglingTracking) return;
    if (next) {
      // لا ترسل PATCH مباشرة — افتح التحذير القانوني أولاً
      setWarningOpen(true);
      return;
    }
    // إيقاف التتبع: أرسل PATCH وبعد نجاحه يختفي السكريبت تلقائياً لأن policy.enableBehaviorTracking تصبح false
    await onToggleTracking(false);
  };

  const handleConfirmEnable = async () => {
    const ok = await onToggleTracking(true);
    if (ok) {
      // The effect above fetches the snippet when policy.enableBehaviorTracking becomes true.
      setWarningOpen(false);
    }
  };

  const handleAddPath = () => {
    const trimmed = pathInput.trim();
    const err = validateExcludedPath(
      trimmed,
      draft.behaviorExcludedPaths,
      (k, opts) => String(t(k as never, (opts || {}) as never)),
    );
    if (err) {
      setPathError(err);
      return;
    }
    setPathError(null);
    onSetExcludedPaths([...draft.behaviorExcludedPaths, trimmed]);
    setPathInput("");
  };

  const handleRemovePath = (path: string) => {
    onSetExcludedPaths(draft.behaviorExcludedPaths.filter((p) => p !== path));
  };

  const copyText = async (text: string, which: "snippet" | "url") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(which);
      setTimeout(
        () => setCopiedField((cur) => (cur === which ? null : cur)),
        2000,
      );
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <>
      <Section
        icon={Activity}
        title={t("sections.behavior.title")}
        description={t("sections.behavior.desc")}
        delay={320}
        action={
          canEdit ? (
            <Button
              variant="ghost"
              size="sm"
              icon={RotateCcw}
              disabled={saving || togglingTracking}
              onClick={onResetSection}
            >
              {t("sections.resetSection")}
            </Button>
          ) : undefined
        }
      >
        {/* Master Toggle */}
        <ToggleRow
          label={t("behavior.masterToggle")}
          hint={t("behavior.masterToggleHint")}
          checked={policy.enableBehaviorTracking}
          modified={false}
          disabled={!canEdit || saving || togglingTracking}
          onChange={(v) => void handleMasterToggle(v)}
        />

        {/* Tracking Script — يظهر فقط عندما enableBehaviorTracking === true في الـ Policy المحفوظة */}
        {policy.enableBehaviorTracking && (
          <div className="space-y-4 rounded-2xl border border-cyan-500/20 bg-cyan-500/5 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Code2 className="h-4.5 w-4.5 text-cyan-300" />
                <div>
                  <h3 className="text-sm font-semibold text-white">
                    {t("behavior.snippetTitle")}
                  </h3>
                  <p className="text-xs text-slate-400">
                    {t("behavior.snippetDesc")}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {servers.length > 0 && (
                  <div className="w-48">
                    <SelectInput
                      value={selectedServerId}
                      onChange={(e) => setSelectedServerId(e.target.value)}
                      disabled={snippetLoading}
                    >
                      {servers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.domain}
                        </option>
                      ))}
                    </SelectInput>
                  </div>
                )}
                {selectedServerId && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={RefreshCw}
                    disabled={snippetLoading}
                    onClick={() => void fetchSnippet(selectedServerId)}
                  >
                    {t("behavior.reloadSnippet")}
                  </Button>
                )}
              </div>
            </div>

            {!serversLoaded ? (
              <Skeleton className="h-24 w-full rounded-xl" />
            ) : servers.length === 0 ? (
              <p className="text-xs text-slate-400">
                {t("behavior.noServersForSnippet")}
              </p>
            ) : snippetLoading ? (
              <Skeleton className="h-36 w-full rounded-xl" />
            ) : snippetError ? (
              <ErrorState
                message={snippetError}
                onRetry={() => void fetchSnippet(selectedServerId)}
              />
            ) : snippet ? (
              <div className="space-y-3">
                <div className="flex flex-wrap gap-3 text-xs text-slate-300">
                  <span className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1">
                    {t("behavior.domainLabel")}:{" "}
                    <strong dir="ltr" className="font-mono text-white">
                      {snippet.domain}
                    </strong>
                  </span>
                  <span className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1">
                    {t("behavior.trackingIdLabel")}:{" "}
                    <strong dir="ltr" className="font-mono text-cyan-300">
                      {snippet.trackingId}
                    </strong>
                  </span>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-300">
                      {t("behavior.scriptUrlLabel")}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText(snippet.scriptUrl, "url")}
                      className="inline-flex items-center gap-1 text-xs text-cyan-300 hover:text-cyan-200"
                    >
                      {copiedField === "url" ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedField === "url"
                        ? t("behavior.copied")
                        : t("behavior.copy")}
                    </button>
                  </div>
                  <div
                    dir="ltr"
                    className="truncate rounded-xl border border-white/10 bg-[#0D1013] px-3 py-2 font-mono text-xs text-slate-300"
                  >
                    {snippet.scriptUrl}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-300">
                      {t("behavior.snippetCodeLabel")}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText(snippet.snippet, "snippet")}
                      className="inline-flex items-center gap-1 text-xs text-cyan-300 hover:text-cyan-200"
                    >
                      {copiedField === "snippet" ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedField === "snippet"
                        ? t("behavior.copied")
                        : t("behavior.copy")}
                    </button>
                  </div>
                  <pre
                    dir="ltr"
                    className="overflow-x-auto rounded-xl border border-white/10 bg-[#0D1013] p-3 font-mono text-xs text-emerald-300"
                  >
                    {snippet.snippet}
                  </pre>
                </div>

                {snippet.instructions.length > 0 && (
                  <div className="rounded-xl border border-white/8 bg-white/3 p-3">
                    <p className="mb-1.5 text-xs font-semibold text-white">
                      {t("behavior.instructionsTitle")}
                    </p>
                    <ol className="list-inside list-decimal space-y-1 text-xs text-slate-300">
                      {snippet.instructions.map((step, i) => (
                        <li key={i}>{step}</li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        {/* باقي إعدادات الـ Policy الخاصة بـ Behavior */}
        <div className="grid gap-5 sm:grid-cols-2">
          {renderNumField("behaviorRetentionDays")}
          {renderNumField("behaviorSampleRate")}
        </div>

        {/* Excluded Paths */}
        <Field
          label={t("fields.behaviorExcludedPaths.label")}
          hint={t("fields.behaviorExcludedPaths.hint")}
          error={pathError ?? excludedPathsError}
        >
          <div className="space-y-2.5">
            <div className="flex gap-2">
              <TextInput
                dir="ltr"
                value={pathInput}
                disabled={!canEdit || saving}
                placeholder="/checkout"
                onChange={(e) => {
                  setPathInput(e.target.value);
                  if (pathError) setPathError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddPath();
                  }
                }}
              />
              <Button
                type="button"
                variant="ghost"
                icon={Plus}
                disabled={!canEdit || saving || !pathInput.trim()}
                onClick={handleAddPath}
              >
                {t("behavior.addPath")}
              </Button>
            </div>

            {draft.behaviorExcludedPaths.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {draft.behaviorExcludedPaths.map((p) => (
                  <span
                    key={p}
                    dir="ltr"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-xs text-slate-200"
                  >
                    {p}
                    {canEdit && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleRemovePath(p)}
                        className="text-slate-400 hover:text-rose-400"
                        aria-label={`Remove ${p}`}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        </Field>

        <ToggleRow
          label={t("behavior.collectMouse")}
          hint={t("behavior.collectMouseHint")}
          checked={draft.behaviorCollectMouse}
          modified={isModified("behaviorCollectMouse")}
          disabled={!canEdit || saving}
          onChange={(v) => onSetBool("behaviorCollectMouse", v)}
        />

        <ToggleRow
          label={t("behavior.requireConsent")}
          hint={t("behavior.requireConsentHint")}
          checked={draft.behaviorRequireConsent}
          modified={isModified("behaviorRequireConsent")}
          disabled={!canEdit || saving}
          onChange={(v) => onSetBool("behaviorRequireConsent", v)}
        />

        <ToggleRow
          label={t("behavior.useBeacon")}
          hint={t("behavior.useBeaconHint")}
          checked={draft.behaviorUseBeacon}
          modified={isModified("behaviorUseBeacon")}
          disabled={!canEdit || saving}
          onChange={(v) => onSetBool("behaviorUseBeacon", v)}
        />
      </Section>

      {/* Legal & Privacy Warning Modal */}
      <Modal
        open={warningOpen}
        onClose={() => !togglingTracking && setWarningOpen(false)}
        title={t("behavior.legalModal.title")}
        description={t("behavior.legalModal.intro")}
        icon={AlertTriangle}
        tone="amber"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setWarningOpen(false)}
              disabled={togglingTracking}
            >
              {t("actions.cancel", { ns: "common" })}
            </Button>
            <Button
              variant="primary"
              loading={togglingTracking}
              onClick={() => void handleConfirmEnable()}
            >
              {t("behavior.legalModal.confirm")}
            </Button>
          </>
        }
      >
        <ul className="list-inside list-disc space-y-1.5 text-xs leading-relaxed text-slate-300">
          <li>{t("behavior.legalModal.p1")}</li>
          <li>{t("behavior.legalModal.p2")}</li>
          <li>{t("behavior.legalModal.p3")}</li>
          <li>{t("behavior.legalModal.p4")}</li>
          <li>{t("behavior.legalModal.p5")}</li>
          <li>{t("behavior.legalModal.p6")}</li>
        </ul>
      </Modal>
    </>
  );
}
