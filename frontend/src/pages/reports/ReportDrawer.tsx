// frontend/src/pages/reports/ReportDrawer.tsx
// ==================================================================
// تفاصيل تقرير واحد → GET /reports/:id  (فيه content / summary / metadata)
//  - PENDING / GENERATING: مفيش محتوى، بنعرض حالة "جاري التوليد" متحركة
//    وبنعيد الجلب أوتوماتيك (Polling) لحد ما التقرير يخلص.
//  - READY: الملخص + المحتوى بـ Markdown آمن + الإحصائيات والـ metadata
//  - FAILED: رسالة الخطأ errorMessage + meta.error (code/retryable/stage)
//  - الحذف: OWNER/ADMIN + reports:delete (DELETE /reports/:id) بتأكيد،
//    ومتاحش أثناء التوليد.
//  - الشات المرتبط بالتقرير: زر يفتح المساعد مع reportId.
// ==================================================================

import { useEffect, useState } from "react";
import {
  CalendarRange,
  Cpu,
  FileCode2,
  FileText,
  Loader2,
  MessageSquareText,
  RefreshCw,
  ShieldAlert,
  Timer,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { useToast } from "../../components/ui/Toast";
import {
  Button,
  Drawer,
  KeyValue,
  Modal,
  Skeleton,
} from "../../components/ui/kit";
import DynamicText from "../../components/DynamicText";
import { parseApiError } from "../../services/apiError";
import {
  deleteReport,
  getReport,
  type Report,
  type ReportMetadata,
} from "../../services/reportsService";
import { formatDateTime, formatMs, formatNumber } from "../../utils/format";
import Markdown from "./Markdown";
import {
  ReportStatusBadge,
  SOURCE_META,
  TYPE_META,
  isInProgress,
} from "./shared";

function hasValue(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}

function MetadataBlock({
  label,
  value,
}: {
  label: string;
  value: unknown;
}) {
  if (!hasValue(value)) return null;
  return (
    <div className="rounded-xl border border-white/8 bg-white/2 p-3">
      <p className="mb-1.5 font-mono text-[10px] uppercase tracking-wider text-slate-500">
        {label}
      </p>
      <pre
        dir="ltr"
        className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-slate-300"
      >
        {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

function valueText(
  v: unknown,
  yes: string,
  no: string,
): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v ? yes : no;
  return String(v);
}

export default function ReportDrawer({
  reportId,
  report,
  canDelete,
  canChat,
  onClose,
  onDeleted,
  onAskAi,
}: {
  /** التقرير المفتوح (قد لا يكون موجودًا في القائمة الحالية) */
  reportId: string | null;
  /** الصف من القائمة إن وجد (حالته تتحدث لحظيًا من السوكيت) */
  report?: Report | null;
  canDelete: boolean;
  canChat: boolean;
  onClose: () => void;
  onDeleted: (id: string) => void;
  onAskAi: (report: Report) => void;
}) {
  const { t } = useTranslation(["reports", "common"]);
  const toast = useToast();
  const [full, setFull] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // بنجيب التفاصيل لما يتغير التقرير أو حالته (مثلاً GENERATING → READY)
  // وبنعمل Polling احتياطي طالما التقرير لسه بيتولد (مش معتمدين على السوكيت لوحده).
  useEffect(() => {
    if (!reportId) {
      setFull(null);
      setError(null);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    setError(null);
    setFull((prev) => (prev?.id === reportId ? prev : null));

    const fetchDetails = async () => {
      try {
        const data = await getReport(reportId);
        if (cancelled) return;
        setFull(data);
        setError(null);
        if (isInProgress(data.status)) {
          timer = window.setTimeout(() => {
            void fetchDetails();
          }, 4000);
        }
      } catch (err) {
        if (cancelled) return;
        const parsed = parseApiError(err);
        setError(
          parsed.status === 404
            ? t("reports:toast.deleted", "This report no longer exists.")
            : parsed.message,
        );
      }
    };

    void fetchDetails();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [reportId, report?.status, reloadKey, t]);

  const hasFull = full !== null && full.id === reportId;
  const current =
    reportId !== null
      ? hasFull
        ? full
        : report && report.id === reportId
          ? report
          : null
      : null;
  const waiting = isInProgress(current?.status);
  // لو منعرضش حالة الانتظار من صف القائمة، نستنى تحميل الـ Detail API
  // (خصوصًا للـ READY عشان المحتوى الحقيقي يظهر من Detail مش من List)
  const showSkeleton =
    reportId !== null && !hasFull && !error && (!current || !waiting);
  const showError = reportId !== null && !hasFull && error !== null;
  const meta: ReportMetadata | null = current?.metadata ?? null;
  const canDeleteNow =
    canDelete && current !== null && !isInProgress(current.status);
  const yes = t("reports:common.yes", "Yes");
  const no = t("reports:common.no", "No");

  const confirmDelete = async () => {
    if (!current || !canDeleteNow) return;
    setDeleting(true);
    try {
      const res = await deleteReport(current.id);
      toast.success(
        res.message || t("reports:toast.deleteSuccess", "Report deleted"),
      );
      onDeleted(current.id);
      setConfirmOpen(false);
      onClose();
    } catch (err) {
      const parsed = parseApiError(err);
      if (parsed.status === 404) {
        toast.info(
          t("reports:toast.deleted", "This report no longer exists."),
        );
        onDeleted(current.id);
        setConfirmOpen(false);
        onClose();
      } else if (parsed.status === 403) {
        toast.error(
          t("reports:toast.deleteFailed", "Could not delete the report"),
          t(
            "reports:errors.forbidden",
            "You do not have permission to perform this action.",
          ),
        );
      } else {
        toast.error(
          t("reports:toast.deleteFailed", "Could not delete the report"),
          parsed.message,
        );
      }
    } finally {
      setDeleting(false);
    }
  };

  const typeLabel = current
    ? (TYPE_META[current.type]?.label ?? current.type)
    : "";

  const scalarRows: {
    label: string;
    value: string | number | undefined;
    mono?: boolean;
  }[] = [];
  if (current) {
    if (hasValue(current.source))
      scalarRows.push({
        label: t("reports:drawer.source", "Source"),
        value:
          (current.source && SOURCE_META[current.source]) ?? current.source,
      });
    if (hasValue(current.language))
      scalarRows.push({
        label: t("reports:drawer.language", "Language"),
        value: String(current.language),
      });
    if (hasValue(current.modelUsed))
      scalarRows.push({
        label: t("reports:drawer.modelUsed", "Model"),
        value: String(current.modelUsed),
        mono: true,
      });
    if (hasValue(current.tokensUsed))
      scalarRows.push({
        label: t("reports:drawer.tokens", "Tokens"),
        value: formatNumber(current.tokensUsed),
        mono: true,
      });
    if (hasValue(meta?.durationMs))
      scalarRows.push({
        label: t("reports:drawer.duration", "Duration"),
        value: formatMs(meta?.durationMs),
        mono: true,
      });
    if (hasValue(meta?.generatedBy))
      scalarRows.push({
        label: t("reports:drawer.generatedBy", "Generated by"),
        value: String(meta?.generatedBy),
        mono: true,
      });
    const promptVersion = current.promptVersion ?? meta?.promptVersion;
    if (hasValue(promptVersion))
      scalarRows.push({
        label: t("reports:drawer.promptVersion", "Prompt version"),
        value: String(promptVersion),
        mono: true,
      });
    const kbVersion =
      current.knowledgeBaseVersion ?? meta?.knowledgeBaseVersion;
    if (hasValue(kbVersion))
      scalarRows.push({
        label: t(
          "reports:drawer.knowledgeBaseVersion",
          "Knowledge base version",
        ),
        value: String(kbVersion),
        mono: true,
      });
    if (hasValue(meta?.contextSchemaVersion))
      scalarRows.push({
        label: t(
          "reports:drawer.contextSchemaVersion",
          "Context schema version",
        ),
        value: String(meta?.contextSchemaVersion),
        mono: true,
      });
    if (hasValue(meta?.contextEstimatedTokens))
      scalarRows.push({
        label: t(
          "reports:drawer.contextEstimatedTokens",
          "Estimated context tokens",
        ),
        value: formatNumber(meta?.contextEstimatedTokens),
        mono: true,
      });
    if (hasValue(meta?.contextMaxTokens))
      scalarRows.push({
        label: t("reports:drawer.contextMaxTokens", "Context max tokens"),
        value: formatNumber(meta?.contextMaxTokens),
        mono: true,
      });
    if (hasValue(meta?.contextWithinBudget))
      scalarRows.push({
        label: t(
          "reports:drawer.contextWithinBudget",
          "Context within budget",
        ),
        value: valueText(meta?.contextWithinBudget, yes, no),
      });
    if (hasValue(meta?.behaviorState))
      scalarRows.push({
        label: t("reports:drawer.behaviorState", "Behavior state"),
        value: String(meta?.behaviorState),
        mono: true,
      });
    const includesBehavior =
      current.includesBehaviorData ?? meta?.includesBehaviorData;
    if (hasValue(includesBehavior))
      scalarRows.push({
        label: t(
          "reports:drawer.includesBehaviorData",
          "Includes behavior data",
        ),
        value: valueText(includesBehavior, yes, no),
      });
    if (hasValue(meta?.cacheMode))
      scalarRows.push({
        label: t("reports:drawer.cacheMode", "Cache mode"),
        value: String(meta?.cacheMode),
        mono: true,
      });
    if (hasValue(meta?.finishReason))
      scalarRows.push({
        label: t("reports:drawer.finishReason", "Finish reason"),
        value: String(meta?.finishReason),
        mono: true,
      });
  }

  return (
    <>
      <Drawer
        open={reportId !== null}
        onClose={onClose}
        title={current?.title ?? t("reports:drawer.title", "Report details")}
        subtitle={
          current
            ? `${typeLabel} · ${t("reports:drawer.created", { date: formatDateTime(current.createdAt) })}`
            : undefined
        }
      >
        {showSkeleton && (
          <div className="space-y-3">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-40 w-full rounded-xl" />
          </div>
        )}

        {showError && (
          <div className="space-y-4">
            <p className="rounded-xl border border-rose-500/20 bg-rose-500/5 px-4 py-3 text-sm text-rose-200">
              {error}
            </p>
            <Button
              icon={RefreshCw}
              onClick={() => setReloadKey((k) => k + 1)}
            >
              {t("common:actions.tryAgain", "Try again")}
            </Button>
          </div>
        )}

        {current && !showSkeleton && !showError && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-3">
              <ReportStatusBadge status={current.status} />
              <span className="flex items-center gap-1.5 text-xs text-slate-500">
                <CalendarRange className="h-3.5 w-3.5" />
                {formatDateTime(current.periodStart)} →{" "}
                {formatDateTime(current.periodEnd)}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              {current.source && (
                <span className="rounded-md border border-white/8 bg-white/3 px-2 py-0.5">
                  {SOURCE_META[current.source] ?? current.source}
                </span>
              )}
              {current.language && (
                <span className="rounded-md border border-white/8 bg-white/3 px-2 py-0.5">
                  {current.language}
                </span>
              )}
              {typeof current.includesBehaviorData === "boolean" && (
                <span className="rounded-md border border-white/8 bg-white/3 px-2 py-0.5">
                  {t("reports:drawer.behaviorLabel", "Behavior data")}:{" "}
                  {current.includesBehaviorData ? yes : no}
                </span>
              )}
            </div>

            {/* ---------- إحصائيات ---------- */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                {
                  label: t("reports:drawer.events", "Events"),
                  value: formatNumber(current.eventCount),
                  icon: ShieldAlert,
                },
                {
                  label: t("reports:drawer.blocked", "Blocked"),
                  value: formatNumber(current.blockedCount),
                  icon: ShieldAlert,
                },
                {
                  label: t("reports:drawer.tokens", "Tokens"),
                  value: formatNumber(current.tokensUsed),
                  icon: Cpu,
                },
                {
                  label: t("reports:drawer.duration", "Duration"),
                  value: formatMs(meta?.durationMs),
                  icon: Timer,
                },
              ].map((s) => (
                <div
                  key={s.label}
                  className="rounded-xl border border-white/8 bg-white/3 p-3.5"
                >
                  <p className="text-[11px] uppercase tracking-wider text-slate-500">
                    {s.label}
                  </p>
                  <p className="mt-1 text-lg font-semibold text-white">
                    {s.value}
                  </p>
                </div>
              ))}
            </div>

            {/* ---------- حسب الحالة ---------- */}
            {waiting ? (
              <div className="flex flex-col items-center rounded-2xl border border-cyan-400/20 bg-cyan-500/5 px-6 py-10 text-center">
                <span className="falvex-anim-pulse-ring flex h-12 w-12 items-center justify-center rounded-2xl bg-cyan-400/15 text-cyan-300">
                  <Loader2 className="h-6 w-6 animate-spin" />
                </span>
                <p className="mt-4 text-sm font-semibold text-white">
                  {current.status === "PENDING"
                    ? t(
                        "reports:drawer.waitingTitlePending",
                        "Waiting in the queue…",
                      )
                    : t(
                        "reports:drawer.waitingTitleGenerating",
                        "Generating your report…",
                      )}
                </p>
                <p className="mt-1 max-w-xs text-xs text-slate-400">
                  {t(
                    "reports:drawer.waitingDesc",
                    "This page updates by itself as soon as the report is ready. You can close it safely.",
                  )}
                </p>
              </div>
            ) : current.status === "FAILED" ? (
              <div className="rounded-2xl border border-rose-500/30 bg-rose-500/8 p-5">
                <p className="text-sm font-semibold text-rose-200">
                  {t("reports:drawer.failedTitle", "Generation failed")}
                </p>
                <p dir="auto" className="mt-1 text-sm text-rose-100/80">
                  {current.errorMessage ? (
                    <DynamicText text={current.errorMessage} />
                  ) : (
                    t(
                      "reports:drawer.failedDesc",
                      "The report could not be generated. Try creating it again.",
                    )
                  )}
                </p>
                {!current.errorMessage && meta?.error?.code && (
                  <p className="mt-1 font-mono text-[11px] text-rose-200/80">
                    {meta.error.code}
                  </p>
                )}
                {meta?.error && (
                  <div className="mt-3 space-y-1 border-t border-rose-500/15 pt-3">
                    {hasValue(meta.error.code) && (
                      <KeyValue label={t("reports:drawer.errorCode", "Error code")} mono>
                        {meta.error.code}
                      </KeyValue>
                    )}
                    {hasValue(meta.error.stage) && (
                      <KeyValue label={t("reports:drawer.errorStage", "Stage")} mono>
                        {meta.error.stage}
                      </KeyValue>
                    )}
                    {hasValue(meta.error.retryable) && (
                      <KeyValue
                        label={t("reports:drawer.errorRetryable", "Retryable")}
                      >
                        {valueText(meta.error.retryable, yes, no)}
                      </KeyValue>
                    )}
                  </div>
                )}
                {meta?.errorDetails !== undefined && (
                  <div className="mt-3">
                    <MetadataBlock
                      label={t("reports:drawer.errorDetails", "Error details")}
                      value={meta.errorDetails}
                    />
                  </div>
                )}
                <p className="mt-3 text-[11px] leading-relaxed text-rose-200/60">
                  {t(
                    "reports:drawer.failedHelp",
                    "There is no automatic retry. You can create a new report when ready.",
                  )}
                </p>
              </div>
            ) : (
              <>
                {current.summary && (
                  <div className="rounded-2xl border border-cyan-400/20 bg-cyan-500/5 p-4">
                    <p className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-cyan-300">
                      <FileText className="h-3.5 w-3.5" />{" "}
                      {t(
                        "reports:drawer.executiveSummary",
                        "Executive summary",
                      )}
                    </p>
                    <p
                      dir="auto"
                      className="text-sm leading-relaxed text-slate-200"
                    >
                      <DynamicText text={current.summary} />
                    </p>
                  </div>
                )}
                {current.content ? (
                  <Markdown source={current.content} />
                ) : (
                  <p className="text-sm text-slate-500">
                    {t(
                      "reports:drawer.noContent",
                      "This report has no content.",
                    )}
                  </p>
                )}
                {canChat &&
                  current.status === "READY" &&
                  Boolean(current.content) && (
                    <Button
                      variant="outline"
                      icon={MessageSquareText}
                      className="w-full"
                      onClick={() => onAskAi(current)}
                    >
                      {t(
                        "reports:drawer.askAi",
                        "Ask the assistant about this report",
                      )}
                    </Button>
                  )}
              </>
            )}

            {/* ---------- التفاصيل التقنية (ديناميكية حسب المتاح) ---------- */}
            <details className="rounded-2xl border border-white/8 bg-white/2 p-4">
              <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-semibold text-slate-300">
                <FileCode2 className="h-4 w-4 text-slate-500" />
                {t("reports:drawer.technicalDetails", "Technical details")}
              </summary>
              <div className="mt-3 space-y-1">
                {scalarRows.map((row) => (
                  <KeyValue
                    key={row.label}
                    label={row.label}
                    mono={row.mono}
                  >
                    {row.value}
                  </KeyValue>
                ))}

                {meta?.sufficiency && (
                  <MetadataBlock
                    label={t("reports:drawer.sufficiency", "Data sufficiency")}
                    value={meta.sufficiency}
                  />
                )}
                {meta?.usage && (
                  <MetadataBlock
                    label={t("reports:drawer.usage", "Token usage")}
                    value={meta.usage}
                  />
                )}
                {meta?.grounding && (
                  <MetadataBlock
                    label={t("reports:drawer.grounding", "Grounding")}
                    value={meta.grounding}
                  />
                )}
                {meta?.dataQuality && (
                  <MetadataBlock
                    label={t("reports:drawer.dataQuality", "Data quality")}
                    value={meta.dataQuality}
                  />
                )}
                {meta?.billing && (
                  <MetadataBlock
                    label={t("reports:drawer.billing", "Billing")}
                    value={meta.billing}
                  />
                )}
                {meta?.weekly && (
                  <MetadataBlock
                    label={t("reports:drawer.weekly", "Weekly schedule")}
                    value={meta.weekly}
                  />
                )}
                {meta?.error && (
                  <MetadataBlock
                    label={t("reports:drawer.errorMetadata", "Error metadata")}
                    value={meta.error}
                  />
                )}
                {meta && (
                  <details className="pt-1">
                    <summary className="cursor-pointer text-[11px] text-slate-500 hover:text-slate-300">
                      {t("reports:drawer.rawMetadata", "Raw metadata")}
                    </summary>
                    <pre
                      dir="ltr"
                      className="mt-2 max-h-72 overflow-auto rounded-xl border border-white/8 bg-black/30 p-3 font-mono text-[10px] leading-relaxed text-slate-400"
                    >
                      {JSON.stringify(meta, null, 2)}
                    </pre>
                  </details>
                )}
                {scalarRows.length === 0 && !meta && (
                  <p className="text-xs text-slate-500">
                    {t(
                      "reports:drawer.noTechnicalDetails",
                      "No additional technical details are available.",
                    )}
                  </p>
                )}
              </div>
            </details>

            {canDelete && (
              <div className="space-y-2">
                <Button
                  variant="danger"
                  icon={Trash2}
                  className="w-full"
                  disabled={!canDeleteNow || deleting}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t("reports:drawer.deleteReport", "Delete report")}
                </Button>
                {!canDeleteNow && (
                  <p className="text-center text-[11px] text-slate-500">
                    {t(
                      "reports:drawer.deleteDisabledGenerating",
                      "Deleting is disabled while the report is being generated.",
                    )}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </Drawer>

      <Modal
        open={confirmOpen}
        onClose={deleting ? () => {} : () => setConfirmOpen(false)}
        title={t("reports:drawer.deleteConfirmTitle", "Delete report?")}
        description={t("reports:drawer.deleteConfirmDesc", {
          title: current?.title ?? "",
        })}
        icon={Trash2}
        tone="rose"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setConfirmOpen(false)}
              disabled={deleting}
            >
              {t("common:actions.cancel", "Cancel")}
            </Button>
            <Button
              variant="danger"
              loading={deleting}
              disabled={!canDeleteNow}
              onClick={() => void confirmDelete()}
            >
              {t("common:actions.delete", "Delete")}
            </Button>
          </>
        }
      />
    </>
  );
}
