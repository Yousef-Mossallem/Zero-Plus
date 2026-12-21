// frontend/src/pages/reports/CreateReportModal.tsx
// ==================================================================
// فورم إنشاء تقرير → POST /reports
// الحقول: type • periodStart/periodEnd • serverId (اختياري) • title (اختياري)
//         • securityEventId (لتقارير INCIDENT) • language • includeBehavior
// قيود الباك (بنتحقق منها هنا للراحة، والباك هو الحكم النهائي):
//   periodEnd بعد periodStart • الفترة ≤ 31 يوم • مش أقدم من 365 يوم
// أخطاء الباك (400 VALIDATION_ERROR) بتتعرض جنب الحقل المعني.
// ==================================================================

import { useEffect, useState } from "react";
import { FilePlus2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  Field,
  Modal,
  SelectInput,
  TextInput,
  Toggle,
} from "../../components/ui/kit";
import { parseApiError } from "../../services/apiError";
import {
  createReport,
  type CreatedReport,
  type ReportLanguage,
  type ReportTypeInput,
} from "../../services/reportsService";
import type { Server } from "../../services/serversService";
import { useToast } from "../../components/ui/Toast";
import { cn } from "../../utils/format";
import { CREATE_REPORT_TYPES, TYPE_META, toLocalInput } from "./shared";

const DAY = 24 * 60 * 60 * 1000;

function errorDetails(err: unknown): Record<string, unknown> | null {
  if (typeof err !== "object" || err === null) return null;
  const response = (err as { response?: unknown }).response;
  if (typeof response !== "object" || response === null) return null;
  const data = (response as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return null;
  const details = (data as { details?: unknown }).details;
  return typeof details === "object" && details !== null
    ? (details as Record<string, unknown>)
    : null;
}

export default function CreateReportModal({
  open,
  servers,
  canIncludeBehavior,
  onClose,
  onCreated,
}: {
  open: boolean;
  servers: Server[];
  /** صلاحية behavior:view — لو مش متاحة نخفي خيار تضمين بيانات السلوك */
  canIncludeBehavior: boolean;
  onClose: () => void;
  onCreated: (report: CreatedReport) => void;
}) {
  const { t, i18n } = useTranslation(["reports", "common"]);
  const toast = useToast();

  const defaultLanguage: ReportLanguage = i18n.language?.startsWith("ar")
    ? "ar"
    : "en";
  const PRESETS = [
    { label: t("reports:modal.presets.h24", "Last 24h"), ms: DAY },
    { label: t("reports:modal.presets.d7", "Last 7 days"), ms: 7 * DAY },
    { label: t("reports:modal.presets.d30", "Last 30 days"), ms: 30 * DAY },
  ];
  const [type, setType] = useState<ReportTypeInput>("ON_DEMAND");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [serverId, setServerId] = useState("");
  const [title, setTitle] = useState("");
  const [eventId, setEventId] = useState("");
  const [language, setLanguage] = useState<ReportLanguage>(defaultLanguage);
  const [includeBehavior, setIncludeBehavior] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const applyPreset = (ms: number) => {
    const now = new Date();
    setEnd(toLocalInput(now));
    setStart(toLocalInput(new Date(now.getTime() - ms)));
    setErrors((e) => ({ ...e, periodStart: "", periodEnd: "" }));
  };

  // كل فتح جديد = فورم نضيف وافتراضي آخر 24 ساعة
  useEffect(() => {
    if (!open) return;
    setType("ON_DEMAND");
    setServerId("");
    setTitle("");
    setEventId("");
    setLanguage(
      i18n.language?.startsWith("ar") ? "ar" : "en",
    );
    setIncludeBehavior(false);
    setErrors({});
    setFormError(null);
    setBusy(false);
    applyPreset(DAY);
    // نعيد التهيئة فقط عند فتح المودال
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    const s = new Date(start).getTime();
    const en = new Date(end).getTime();
    if (!start || Number.isNaN(s))
      e.periodStart = t(
        "reports:validation.startRequired",
        "Start date is required",
      );
    if (!end || Number.isNaN(en))
      e.periodEnd = t("reports:validation.endRequired", "End date is required");
    if (!e.periodStart && !e.periodEnd) {
      if (en <= s)
        e.periodEnd = t(
          "reports:validation.endAfterStart",
          "End must be after start",
        );
      else if (en - s > 31 * DAY)
        e.periodEnd = t(
          "reports:validation.maxDays",
          "The period cannot exceed 31 days",
        );
      if (s < Date.now() - 365 * DAY)
        e.periodStart = t(
          "reports:validation.maxPast",
          "Cannot go back more than 365 days",
        );
    }
    if (
      title.trim() &&
      (title.trim().length < 3 || title.trim().length > 200)
    ) {
      e.title = t(
        "reports:validation.titleLength",
        "Title must be 3 – 200 characters",
      );
    }
    if (
      type === "INCIDENT" &&
      eventId.trim() &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        eventId.trim(),
      )
    ) {
      e.securityEventId = t(
        "reports:validation.eventIdInvalid",
        "Enter a valid event ID (UUID)",
      );
    }
    return e;
  };

  const submit = async () => {
    const found = validate();
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    try {
      const res = await createReport({
        type,
        periodStart: new Date(start).toISOString(),
        periodEnd: new Date(end).toISOString(),
        ...(serverId && { serverId }),
        ...(title.trim() && { title: title.trim() }),
        ...(type === "INCIDENT" &&
          eventId.trim() && { securityEventId: eventId.trim() }),
        language,
        includeBehavior: canIncludeBehavior ? includeBehavior : false,
      });
      toast.success(
        t("reports:toast.requested", "Report requested"),
        res.message,
      );
      onCreated(res.report);
      onClose();
    } catch (err) {
      const parsed = parseApiError(err);
      setErrors(parsed.fieldErrors);
      const code = parsed.code;
      let message = parsed.message;
      if (code === "REPORT_CONCURRENCY_LIMIT") {
        message = t(
          "reports:errors.concurrencyLimit",
          "The maximum number of reports generating at the same time has been reached. Try again shortly.",
        );
      } else if (code === "AI_MONTHLY_BUDGET_EXCEEDED") {
        const d = errorDetails(err);
        const parts = [
          t(
            "reports:errors.budgetExceeded",
            "The available monthly AI budget is not enough to generate this report.",
          ),
        ];
        if (typeof d?.remainingUsd === "number")
          parts.push(
            t("reports:errors.budgetRemaining", {
              amount: d.remainingUsd,
              defaultValue: "Remaining: ${{amount}}",
            }),
          );
        if (typeof d?.requiredUsd === "number")
          parts.push(
            t("reports:errors.budgetRequired", {
              amount: d.requiredUsd,
              defaultValue: "Required: ${{amount}}",
            }),
          );
        message = parts.join(" ");
      } else if (code === "FORBIDDEN_PERMISSION") {
        message = t(
          "reports:errors.forbidden",
          "You do not have permission to perform this action.",
        );
      }
      setFormError(message);
      toast.error(
        t("reports:toast.createFailed", "Could not create the report"),
        message,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title={t("reports:modal.title", "New report")}
      description={t(
        "reports:modal.description",
        "The report is generated in the background. You'll see its status update live.",
      )}
      icon={FilePlus2}
      tone="cyan"
      width="max-w-xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("reports:modal.cancel", "Cancel")}
          </Button>
          <Button
            variant="primary"
            icon={FilePlus2}
            loading={busy}
            onClick={() => void submit()}
          >
            {t("reports:modal.generate", "Generate")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {formError && (
          <p
            dir="auto"
            role="alert"
            className="rounded-xl border border-rose-500/25 bg-rose-500/8 px-3.5 py-2.5 text-xs text-rose-200"
          >
            {formError}
          </p>
        )}

        <Field label={t("reports:modal.type", "Type")} error={errors.type}>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {CREATE_REPORT_TYPES.map((opt) => (
              <button
                key={opt.value}
                type="button"
                disabled={busy}
                onClick={() => setType(opt.value)}
                className={cn(
                  "rounded-xl border px-3 py-2.5 text-sm font-medium",
                  type === opt.value
                    ? "border-cyan-400/40 bg-cyan-500/10 text-cyan-200"
                    : "border-white/10 bg-white/3 text-slate-400 hover:border-white/20",
                )}
              >
                {TYPE_META[opt.metaType].label}
              </button>
            ))}
          </div>
        </Field>

        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => applyPreset(p.ms)}
              className="rounded-lg border border-white/10 px-2.5 py-1 text-xs text-slate-400 hover:border-cyan-400/30 hover:text-cyan-200"
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={t("reports:modal.from", "From")}
            error={errors.periodStart}
          >
            <TextInput
              type="datetime-local"
              value={start}
              invalid={Boolean(errors.periodStart)}
              disabled={busy}
              onChange={(e) => setStart(e.target.value)}
            />
          </Field>
          <Field label={t("reports:modal.to", "To")} error={errors.periodEnd}>
            <TextInput
              type="datetime-local"
              value={end}
              invalid={Boolean(errors.periodEnd)}
              disabled={busy}
              onChange={(e) => setEnd(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={`${t("reports:modal.server", "Server")} (${t("reports:modal.optional", "optional")})`}
            error={errors.serverId}
            hint={t(
              "reports:modal.serverHint",
              "Leave empty for the whole organization",
            )}
          >
            <SelectInput
              value={serverId}
              disabled={busy}
              onChange={(e) => setServerId(e.target.value)}
            >
              <option value="">
                {t("reports:modal.allOrganization", "Whole organization")}
              </option>
              {servers.map((s) => (
                <option key={s.id} value={s.id} className="bg-[#0D1013]">
                  {s.domain}
                </option>
              ))}
            </SelectInput>
          </Field>

          <Field
            label={t("reports:modal.language", "Report language")}
            error={errors.language}
          >
            <SelectInput
              value={language}
              disabled={busy}
              onChange={(e) =>
                setLanguage(e.target.value === "ar" ? "ar" : "en")
              }
            >
              <option value="ar" className="bg-[#0D1013]">
                {t("reports:modal.languages.ar", "Arabic")}
              </option>
              <option value="en" className="bg-[#0D1013]">
                {t("reports:modal.languages.en", "English")}
              </option>
            </SelectInput>
          </Field>
        </div>

        <Field
          label={`${t("reports:modal.reportTitle", "Report title")} (${t("reports:modal.optional", "optional")})`}
          error={errors.title}
        >
          <TextInput
            value={title}
            invalid={Boolean(errors.title)}
            disabled={busy}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t(
              "reports:modal.reportTitlePlaceholder",
              "e.g. Weekly security summary",
            )}
          />
        </Field>

        {type === "INCIDENT" && (
          <Field
            label={`${t("reports:modal.eventId", "Security event ID")} (${t("reports:modal.optional", "optional")})`}
            error={errors.securityEventId}
            hint={t(
              "reports:modal.eventIdHint",
              "Link the report to a specific event",
            )}
          >
            <TextInput
              value={eventId}
              invalid={Boolean(errors.securityEventId)}
              disabled={busy}
              onChange={(e) => setEventId(e.target.value)}
              placeholder={t(
                "reports:modal.eventIdPlaceholder",
                "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
              )}
            />
          </Field>
        )}

        {canIncludeBehavior && (
          <Field
            label={t("reports:modal.includeBehavior", "Include behavior data")}
            hint={t(
              "reports:modal.includeBehaviorHint",
              "Adds aggregated behavior analytics when tracking is available. Requires behavior:view.",
            )}
          >
            <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/3 px-3.5 py-3">
              <Toggle
                checked={includeBehavior}
                onChange={setIncludeBehavior}
                disabled={busy}
                label={t(
                  "reports:modal.includeBehavior",
                  "Include behavior data",
                )}
              />
              <span className="text-xs text-slate-400">
                {includeBehavior
                  ? t("reports:modal.behaviorOn", "Behavior data requested")
                  : t("reports:modal.behaviorOff", "Behavior data not requested")}
              </span>
            </div>
          </Field>
        )}
      </div>
    </Modal>
  );
}
