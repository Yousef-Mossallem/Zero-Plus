// frontend/src/pages/behavior/TrackingManagementPanel.tsx
// ==================================================================
// إدارة التتبع:
//   - GET  /behavior/servers/:serverId/verification       (behavior:view)
//   - GET  /behavior/servers/:serverId/snippet            (behavior:snippet)
//   - POST /behavior/servers/:serverId/rotate-tracking-id (behavior:manage)
//   - يحترم enabled من snippet ولا يدّعي وجود تأكيد تحميل مستقل للسكريبت
// ==================================================================

import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Info,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Badge,
  Button,
  Card,
  ErrorState,
  Modal,
  Skeleton,
  type Tone,
} from "../../components/ui/kit";
import { useToast } from "../../components/ui/Toast";
import { parseApiError } from "../../services/apiError";
import type {
  BehaviorSnippetData,
  BehaviorVerificationData,
  RotateTrackingIdResult,
  TrackingState,
} from "../../services/behaviorService";
import { timeAgo } from "../../utils/format";
import type { SectionState } from "./useBehaviorData";

const STATE_TONE: Record<TrackingState, Tone> = {
  RECEIVING_DATA: "emerald",
  LOADED_NO_DATA: "amber",
  NOT_LOADED: "slate",
};

export default function TrackingManagementPanel({
  verification,
  snippet,
  canSnippet,
  canManage,
  onRetryVerification,
  onRetrySnippet,
  onRotate,
}: {
  verification: SectionState<BehaviorVerificationData>;
  snippet: SectionState<BehaviorSnippetData>;
  canSnippet: boolean;
  canManage: boolean;
  onRetryVerification: () => void;
  onRetrySnippet: () => void;
  onRotate: () => Promise<RotateTrackingIdResult>;
}) {
  const { t } = useTranslation(["behavior", "common"]);
  const toast = useToast();

  const [snippetOpen, setSnippetOpen] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [copied, setCopied] = useState<"snippet" | "url" | null>(null);

  const copyText = async (text: string, which: "snippet" | "url") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      toast.success(t("tracking.copiedTitle"));
      setTimeout(() => setCopied((c) => (c === which ? null : c)), 2200);
    } catch {
      toast.error(t("tracking.copyFailed"));
    }
  };

  const handleConfirmRotate = async () => {
    setRotating(true);
    try {
      const res = await onRotate();
      setRotateOpen(false);
      setSnippetOpen(true);
      toast.success(
        t("tracking.rotatedTitle"),
        t("tracking.rotatedDesc", { id: res.trackingId }),
      );
    } catch (err) {
      toast.error(t("tracking.rotateFailed"), parseApiError(err).message);
    } finally {
      setRotating(false);
    }
  };

  const v = verification.data;
  const sn = snippet.data;

  return (
    <>
      <Card accent className="p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Activity className="mt-1 h-5 w-5 shrink-0 text-cyan-300" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-white">
                  {t("tracking.title")}
                </h2>
                {v && (
                  <Badge tone={STATE_TONE[v.state]} dot>
                    {t(`tracking.states.${v.state}` as never)}
                  </Badge>
                )}
                {sn && (
                  <Badge tone={sn.enabled ? "emerald" : "amber"}>
                    {sn.enabled
                      ? t("tracking.policyEnabled")
                      : t("tracking.policyDisabled")}
                  </Badge>
                )}
              </div>

              {verification.loading ? (
                <Skeleton className="mt-1.5 h-4 w-64" />
              ) : verification.error ? (
                <p className="mt-1 text-xs text-rose-300">
                  {verification.error}
                </p>
              ) : v ? (
                <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                  <span>
                    {t("tracking.trackingId")}:{" "}
                    <code dir="ltr" className="font-mono text-cyan-300">
                      {v.trackingId}
                    </code>
                  </span>
                  <span>
                    {t("tracking.lastSeen")}:{" "}
                    <strong className="font-medium text-slate-200">
                      {v.behaviorLastSeenAt
                        ? timeAgo(v.behaviorLastSeenAt)
                        : t("tracking.never")}
                    </strong>
                  </span>
                  {v.state === "NOT_LOADED" && !v.scriptLoadSignalSupported && (
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Info className="h-3.5 w-3.5 text-cyan-400" />
                      {t("tracking.notLoadedHonestNote")}
                    </span>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {verification.error && (
              <Button size="sm" variant="ghost" onClick={onRetryVerification}>
                {t("actions.retry", { ns: "common", defaultValue: "Retry" })}
              </Button>
            )}
            {canManage && v && (
              <Button
                size="sm"
                variant="outline"
                icon={RotateCcw}
                onClick={() => setRotateOpen(true)}
              >
                {t("tracking.rotateBtn")}
              </Button>
            )}
            {canSnippet && (
              <Button
                size="sm"
                variant="primary"
                icon={Code2}
                onClick={() => setSnippetOpen((o) => !o)}
              >
                {snippetOpen
                  ? t("tracking.hideSnippet")
                  : t("tracking.showSnippet")}
                {snippetOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </Button>
            )}
          </div>
        </div>

        {/* تنبيه واضح لو التتبع معطل في Policy */}
        {sn && !sn.enabled && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/25 bg-amber-400/8 px-4 py-3 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
              <span>{t("tracking.disabledBanner")}</span>
            </div>
            <Link
              to="/policies"
              className="font-semibold text-cyan-300 hover:text-cyan-200"
            >
              {t("tracking.goToPolicies")} →
            </Link>
          </div>
        )}

        {/* قسم الـ Snippet */}
        {canSnippet && snippetOpen && (
          <div className="mt-5 border-t border-white/8 pt-5">
            {snippet.loading && !sn ? (
              <Skeleton className="h-40 w-full rounded-xl" />
            ) : snippet.error && !sn ? (
              <ErrorState
                message={
                  snippet.status === 503
                    ? t("tracking.snippetUnavailable503")
                    : snippet.error
                }
                onRetry={onRetrySnippet}
              />
            ) : sn ? (
              !sn.enabled ? (
                <div className="rounded-xl border border-white/8 bg-white/3 p-4 text-xs text-slate-300">
                  {t("tracking.disabledSnippetNote")}
                </div>
              ) : (
                <div className="grid gap-5 lg:grid-cols-3">
                  <div className="space-y-3 lg:col-span-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-slate-300">
                        {t("tracking.snippetLabel")}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        icon={copied === "snippet" ? Check : Copy}
                        onClick={() => void copyText(sn.snippet, "snippet")}
                      >
                        {copied === "snippet"
                          ? t("tracking.copied")
                          : t("tracking.copySnippet")}
                      </Button>
                    </div>
                    <pre
                      dir="ltr"
                      className="overflow-x-auto rounded-xl border border-white/10 bg-[#0D1013] p-3.5 font-mono text-xs text-emerald-300"
                    >
                      {sn.snippet}
                    </pre>

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/8 bg-white/3 px-3.5 py-2.5 text-xs">
                      <span className="text-slate-400">
                        {t("tracking.scriptUrl")}:
                      </span>
                      <div className="flex min-w-0 items-center gap-2">
                        <code
                          dir="ltr"
                          className="truncate font-mono text-cyan-300"
                        >
                          {sn.scriptUrl}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyText(sn.scriptUrl, "url")}
                          className="shrink-0 text-slate-400 hover:text-white"
                          title={t("tracking.copyUrl")}
                        >
                          {copied === "url" ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {sn.instructions.length > 0 && (
                      <div className="rounded-xl border border-white/8 bg-white/2 p-3.5">
                        <p className="mb-1.5 text-xs font-semibold text-white">
                          {t("tracking.instructions")}
                        </p>
                        <ol className="list-inside list-decimal space-y-1 text-xs text-slate-300">
                          {sn.instructions.map((step, idx) => (
                            <li key={idx}>{step}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                  </div>

                  {/* إعدادات السكريبت من Policy */}
                  <div className="space-y-2.5 rounded-xl border border-white/8 bg-white/3 p-4 text-xs">
                    <p className="font-semibold text-white">
                      {t("tracking.activeConfig")}
                    </p>
                    <dl className="space-y-2 pt-1">
                      <div className="flex justify-between">
                        <dt className="text-slate-400">
                          {t("tracking.setupMode")}
                        </dt>
                        <dd className="font-mono text-white">{sn.setupMode}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-400">
                          {t("tracking.sampleRate")}
                        </dt>
                        <dd className="font-mono text-white">
                          {sn.config.sampleRate}%
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-400">
                          {t("tracking.collectMouse")}
                        </dt>
                        <dd className="text-white">
                          {sn.config.collectMouse
                            ? t("common.yes")
                            : t("common.no")}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-400">
                          {t("tracking.requireConsent")}
                        </dt>
                        <dd className="text-white">
                          {sn.config.requireConsent
                            ? t("common.yes")
                            : t("common.no")}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-slate-400">
                          {t("tracking.useBeacon")}
                        </dt>
                        <dd className="text-white">
                          {sn.config.useBeacon
                            ? t("common.yes")
                            : t("common.no")}
                        </dd>
                      </div>
                      <div>
                        <dt className="mb-1 text-slate-400">
                          {t("tracking.excludedPaths")}
                        </dt>
                        <dd className="flex flex-wrap gap-1">
                          {sn.config.excludedPaths.length === 0 ? (
                            <span className="text-slate-500">—</span>
                          ) : (
                            sn.config.excludedPaths.map((p) => (
                              <span
                                key={p}
                                dir="ltr"
                                className="rounded bg-white/6 px-1.5 py-0.5 font-mono text-[11px] text-slate-200"
                              >
                                {p}
                              </span>
                            ))
                          )}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>
              )
            ) : null}
          </div>
        )}
      </Card>

      {/* Rotate Tracking ID Confirmation Modal */}
      <Modal
        open={rotateOpen}
        onClose={() => !rotating && setRotateOpen(false)}
        title={t("tracking.rotateModal.title")}
        description={t("tracking.rotateModal.desc")}
        icon={AlertTriangle}
        tone="amber"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setRotateOpen(false)}
              disabled={rotating}
            >
              {t("actions.cancel", { ns: "common" })}
            </Button>
            <Button
              variant="danger"
              loading={rotating}
              onClick={() => void handleConfirmRotate()}
            >
              {t("tracking.rotateModal.confirm")}
            </Button>
          </>
        }
      />
    </>
  );
}
