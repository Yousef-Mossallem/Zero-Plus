// frontend/src/pages/reputation/ActionModal.tsx
// مودال الإجراءات اليدوية للسمعة: Ban / Unban / Allowlist / Reset.

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  Unlock,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  Button,
  Field,
  Modal,
  TextArea,
  TextInput,
  type Tone,
} from "../../components/ui/kit";
import {
  type AllowlistInput,
  type BanInput,
  type ReputationEntryPublic,
  type ResetInput,
  type UnbanInput,
} from "../../services/reputationService";
import { cn } from "../../utils/format";
import { BAN_PRESETS, identityDisplayValue } from "./shared";

// ==================================================================
// Types
// ==================================================================

export type ActionKind = "ban" | "unban" | "allowlist" | "reset";

export interface ActionSubmitResult {
  ok: boolean;
  fieldErrors?: Record<string, string>;
  message?: string;
}

// ==================================================================
// Action Modal
// ==================================================================

export function ActionModal({
  kind,
  entry,
  onClose,
  onBan,
  onUnban,
  onAllowlist,
  onReset,
}: {
  kind: ActionKind | null;
  entry: ReputationEntryPublic | null;
  onClose: () => void;
  onBan: (input: BanInput) => Promise<ActionSubmitResult>;
  onUnban: (input: UnbanInput) => Promise<ActionSubmitResult>;
  onAllowlist: (input: AllowlistInput) => Promise<ActionSubmitResult>;
  onReset: (input: ResetInput) => Promise<ActionSubmitResult>;
}) {
  const { t } = useTranslation(["reputation", "common"]);
  const ts = t as unknown as (key: string, opts?: object) => string;

  const [banType, setBanType] = useState<"TEMPORARY" | "PERMANENT">(
    "TEMPORARY",
  );
  const [minutes, setMinutes] = useState("120");
  const [reason, setReason] = useState("");
  const [resetScore, setResetScore] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);

  // كل ما المودال يتفتح من جديد نرجّع الفورم لحالته الأولى
  useEffect(() => {
    if (kind) {
      setBanType("TEMPORARY");
      setMinutes("120");
      setReason("");
      setResetScore(false);
      setConfirmed(false);
      setErrors({});
      setServerError(null);
      setBusy(false);
    }
  }, [kind, entry?.id]);

  if (!kind || !entry) return null;

  const allowlistWillEnable = !entry.isAllowlisted;

  const submit = async () => {
    const next: Record<string, string> = {};
    const trimmed = reason.trim();

    if (kind === "ban") {
      if (trimmed.length === 0) next.reason = ts("modal.errReasonRequired");
      else if (trimmed.length < 3) next.reason = ts("modal.errReasonMin");
      else if (trimmed.length > 300) next.reason = ts("modal.errReasonMax");

      if (banType === "TEMPORARY") {
        const m = Number(minutes);
        if (!Number.isInteger(m) || m < 1 || m > 43_200) {
          next.minutes = ts("modal.errMinutes");
        }
      }
    } else if (trimmed && (trimmed.length < 3 || trimmed.length > 300)) {
      next.reason = ts("modal.errReason");
    }

    if (kind === "reset" && !confirmed) {
      next.confirm = ts("modal.errConfirm");
    }

    setErrors(next);
    setServerError(null);
    if (Object.keys(next).length > 0) return;

    setBusy(true);
    let result: ActionSubmitResult;
    if (kind === "ban") {
      result = await onBan(
        banType === "PERMANENT"
          ? { type: "PERMANENT", reason: trimmed }
          : { type: "TEMPORARY", minutes: Number(minutes), reason: trimmed },
      );
    } else if (kind === "unban") {
      result = await onUnban({
        ...(trimmed && { reason: trimmed }),
        resetScore,
      });
    } else if (kind === "allowlist") {
      result = await onAllowlist({
        enabled: allowlistWillEnable,
        ...(trimmed && { reason: trimmed }),
      });
    } else {
      result = await onReset({ ...(trimmed && { reason: trimmed }) });
    }
    setBusy(false);

    if (result.ok) {
      onClose();
      return;
    }

    const remoteErrors: Record<string, string> = {};
    const fields = result.fieldErrors ?? {};
    if (fields.reason) remoteErrors.reason = fields.reason;
    if (fields.minutes) remoteErrors.minutes = fields.minutes;
    if (fields.confirm) remoteErrors.confirm = fields.confirm;
    if (fields.enabled) remoteErrors.enabled = fields.enabled;
    setErrors(remoteErrors);
    if (Object.keys(remoteErrors).length === 0 && result.message) {
      setServerError(result.message);
    }
  };

  const meta = (() => {
    if (kind === "ban") {
      return {
        title: ts("modal.banTitle"),
        icon: Ban,
        tone: "rose" as Tone,
        cta: ts("modal.banCta"),
        variant: "danger" as const,
      };
    }
    if (kind === "unban") {
      return {
        title: ts("modal.unbanTitle"),
        icon: Unlock,
        tone: "emerald" as Tone,
        cta: ts("modal.unbanCta"),
        variant: "success" as const,
      };
    }
    if (kind === "allowlist") {
      return allowlistWillEnable
        ? {
            title: ts("modal.allowlistEnableTitle"),
            icon: ShieldCheck,
            tone: "cyan" as Tone,
            cta: ts("modal.allowlistEnableCta"),
            variant: "primary" as const,
          }
        : {
            title: ts("modal.allowlistDisableTitle"),
            icon: ShieldOff,
            tone: "amber" as Tone,
            cta: ts("modal.allowlistDisableCta"),
            variant: "outline" as const,
          };
    }
    return {
      title: ts("modal.resetTitle"),
      icon: RotateCcw,
      tone: "amber" as Tone,
      cta: ts("modal.resetCta"),
      variant: "danger" as const,
    };
  })();

  const reasonRequired = kind === "ban";
  const reasonLabel = reasonRequired
    ? ts("modal.reason")
    : ts("modal.reasonOptional");
  const reasonHint = reasonRequired
    ? ts("modal.reasonHintBan")
    : ts("modal.reasonHintOptional");

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      title={meta.title}
      icon={meta.icon}
      tone={meta.tone}
      description={ts("modal.target", {
        type: entry.identityType ?? "—",
        value:
          identityDisplayValue(entry) ??
          entry.deviceId ??
          entry.sessionId ??
          entry.id.slice(0, 12),
      })}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={busy}
          >
            {ts("modal.cancel")}
          </Button>
          <Button
            variant={meta.variant}
            loading={busy}
            onClick={() => void submit()}
          >
            {meta.cta}
          </Button>
        </>
      }
    >
      {/* ---------------- Server / general error ---------------- */}
      {serverError && (
        <div
          dir="auto"
          className="flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/8 px-3.5 py-2.5 text-sm text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{serverError}</span>
        </div>
      )}

      {/* ======================================================
          BAN
      ====================================================== */}
      {kind === "ban" && (
        <>
          <div className="grid grid-cols-2 gap-2">
            {(["TEMPORARY", "PERMANENT"] as const).map((typ) => (
              <button
                key={typ}
                type="button"
                onClick={() => setBanType(typ)}
                className={cn(
                  "rounded-xl border px-4 py-3 text-sm font-medium transition",
                  banType === typ
                    ? "border-rose-400/40 bg-rose-500/10 text-rose-200"
                    : "border-white/10 bg-white/3 text-slate-400 hover:border-white/20",
                )}
              >
                {typ === "TEMPORARY" ? ts("modal.temp") : ts("modal.perm")}
              </button>
            ))}
          </div>

          {banType === "TEMPORARY" && (
            <Field
              label={ts("modal.duration")}
              error={errors.minutes}
              hint={ts("modal.durationHint")}
            >
              <div className="mb-2 flex flex-wrap gap-2">
                {BAN_PRESETS.map((p) => (
                  <button
                    key={p.minutes}
                    type="button"
                    onClick={() => setMinutes(String(p.minutes))}
                    className={cn(
                      "rounded-lg border px-2.5 py-1 text-xs",
                      Number(minutes) === p.minutes
                        ? "border-cyan-400/40 bg-cyan-500/10 text-cyan-300"
                        : "border-white/10 text-slate-400 hover:border-white/20",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <TextInput
                type="number"
                min={1}
                max={43200}
                step={1}
                value={minutes}
                invalid={Boolean(errors.minutes)}
                onChange={(e) => setMinutes(e.target.value)}
              />
            </Field>
          )}

          <div className="rounded-xl border border-white/8 bg-white/3 p-3.5 text-sm text-slate-300">
            <p className="font-medium text-white">{ts("modal.summaryTitle")}</p>
            <p className="mt-1">
              {banType === "TEMPORARY"
                ? ts("modal.banSummaryTemp", {
                    minutes: Number.isInteger(Number(minutes))
                      ? Number(minutes)
                      : minutes,
                  })
                : ts("modal.banSummaryPerm")}
            </p>
            {banType === "PERMANENT" && (
              <p className="mt-1 text-xs text-amber-300/90">
                {ts("modal.permanentScoreWarning")}
              </p>
            )}
          </div>
        </>
      )}

      {/* ======================================================
          UNBAN
      ====================================================== */}
      {kind === "unban" && (
        <>
          <div className="space-y-2">
            <p className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-slate-400">
              {ts("modal.unbanChoiceLabel")}
            </p>
            <label
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-xl border p-3.5",
                !resetScore
                  ? "border-cyan-400/35 bg-cyan-500/8"
                  : "border-white/8 bg-white/3",
              )}
            >
              <input
                type="radio"
                name="unban-mode"
                checked={!resetScore}
                onChange={() => setResetScore(false)}
                className="mt-0.5 h-4 w-4 accent-cyan-400"
              />
              <span className="text-sm text-slate-200">
                {ts("modal.unbanLiftOnly")}
                <span className="mt-1 block text-xs leading-relaxed text-slate-500">
                  {ts("modal.unbanLiftOnlyHint")}
                </span>
              </span>
            </label>
            <label
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-xl border p-3.5",
                resetScore
                  ? "border-cyan-400/35 bg-cyan-500/8"
                  : "border-white/8 bg-white/3",
              )}
            >
              <input
                type="radio"
                name="unban-mode"
                checked={resetScore}
                onChange={() => setResetScore(true)}
                className="mt-0.5 h-4 w-4 accent-cyan-400"
              />
              <span className="text-sm text-slate-200">
                {ts("modal.unbanResetScore")}
                <span className="mt-1 block text-xs leading-relaxed text-slate-500">
                  {ts("modal.unbanResetScoreHint")}
                </span>
              </span>
            </label>
          </div>

          {entry.banStatus === "NONE" && !resetScore && (
            <p className="rounded-xl border border-amber-400/20 bg-amber-500/5 px-3.5 py-2.5 text-xs text-amber-200/90">
              {ts("modal.unbanNoStoredBan")}
            </p>
          )}
        </>
      )}

      {/* ======================================================
          ALLOWLIST
      ====================================================== */}
      {kind === "allowlist" && (
        <div className="rounded-xl border border-white/8 bg-white/3 p-3.5 text-sm text-slate-300">
          <p className="font-medium text-white">
            {allowlistWillEnable
              ? ts("modal.allowlistEnableTitle")
              : ts("modal.allowlistDisableTitle")}
          </p>
          <p className="mt-1 leading-relaxed">
            {allowlistWillEnable
              ? ts("modal.allowlistEnableBody")
              : ts("modal.allowlistDisableBody")}
          </p>
          {errors.enabled && (
            <p className="mt-1.5 text-xs text-rose-400">{errors.enabled}</p>
          )}
        </div>
      )}

      {/* ======================================================
          RESET
      ====================================================== */}
      {kind === "reset" && (
        <>
          <div className="rounded-xl border border-amber-400/25 bg-amber-500/5 p-4 text-sm text-slate-300">
            <p className="flex items-center gap-2 font-medium text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {ts("modal.resetBody")}
            </p>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <div>
                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-400">
                  {ts("modal.resetChangesTitle")}
                </p>
                <ul className="space-y-1 text-xs text-slate-300">
                  {(
                    [
                      "modal.resetChangeScore",
                      "modal.resetChangeFailed",
                      "modal.resetChangeBan",
                      "modal.resetChangeBotnet",
                    ] as const
                  ).map((key) => (
                    <li key={key} className="flex items-start gap-1.5">
                      <RotateCcw className="mt-0.5 h-3 w-3 shrink-0 text-amber-300" />
                      <span>{ts(key)}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-slate-400">
                  {ts("modal.resetPreservedTitle")}
                </p>
                <ul className="space-y-1 text-xs text-slate-300">
                  {(
                    [
                      "modal.resetPreserveAllowlist",
                      "modal.resetPreserveActivity",
                    ] as const
                  ).map((key) => (
                    <li key={key} className="flex items-start gap-1.5">
                      <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0 text-emerald-300" />
                      <span>{ts(key)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>

          <div>
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-amber-400/20 bg-amber-500/5 p-3.5">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-amber-400"
              />
              <span className="text-sm text-slate-300">
                {ts("modal.resetConfirm")}
              </span>
            </label>
            {errors.confirm && (
              <p className="mt-1.5 text-xs text-rose-400">{errors.confirm}</p>
            )}
          </div>
        </>
      )}

      {/* ---------------- Reason (كل الأنواع) ---------------- */}
      <Field
        label={reasonLabel}
        error={errors.reason}
        hint={reasonHint}
      >
        <TextArea
          rows={3}
          maxLength={300}
          value={reason}
          invalid={Boolean(errors.reason)}
          onChange={(e) => setReason(e.target.value)}
          placeholder={
            reasonRequired
              ? ts("modal.reasonPlaceholderBan")
              : ts("modal.reasonPlaceholderNote")
          }
        />
      </Field>
    </Modal>
  );
}
