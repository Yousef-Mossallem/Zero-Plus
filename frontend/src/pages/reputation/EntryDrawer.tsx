// frontend/src/pages/reputation/EntryDrawer.tsx
// ==================================================================
// تفاصيل Reputation Entry الكاملة (Progressive Disclosure)
// - البيانات الأساسية/المجموعات قابلة للطي والفتح
// - كل الحقول الـ37 موجودة كما ترجع من Dashboard APIs (Raw Stored)
// - Challenge History مستقل عبر GET /reputation/:id/challenges
// ==================================================================

import { useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Unlock,
} from "lucide-react";

import DynamicText from "../../components/DynamicText";
import { useToast } from "../../components/ui/Toast";
import {
  Badge,
  Button,
  Drawer,
  KeyValue,
  PaginationBar,
  SelectInput,
  Skeleton,
} from "../../components/ui/kit";
import { parseApiError } from "../../services/apiError";
import {
  listChallenges,
  type ChallengeLogPublic,
  type ReputationEntryPublic,
} from "../../services/reputationService";
import type { Pagination } from "../../services/types";
import {
  cn,
  formatDateTime,
  formatMs,
  timeAgo,
} from "../../utils/format";
import type { ActionKind } from "./ActionModal";
import {
  BAND_META,
  BanBadge,
  ScorePips,
  identityDisplayValue,
  isLegacyEntry,
  isStoredTemporaryBanExpired,
} from "./shared";

export interface DrawerLoadError {
  message: string;
  status?: number;
  code?: string;
}

// ==================================================================
// Value Render Helpers
// ==================================================================

type Translate = (key: string, opts?: Record<string, unknown>) => string;

function CopyButton({
  value,
  label,
  onCopy,
}: {
  value: string;
  label: string;
  onCopy: (text: string, label: string) => void;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  return (
    <button
      type="button"
      onClick={() => onCopy(value, label)}
      className="shrink-0 text-slate-500 transition hover:text-cyan-300"
      aria-label={ts("drawer.values.copy", { label })}
      title={ts("drawer.values.copy", { label })}
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );
}

function FieldValue({
  value,
  mono = false,
}: {
  value: unknown;
  mono?: boolean;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;

  if (value === null || value === undefined) {
    return (
      <span className="text-slate-500">{ts("drawer.values.notAvailable")}</span>
    );
  }
  if (typeof value === "boolean") {
    return (
      <span className={value ? "text-emerald-300" : "text-slate-400"}>
        {value ? ts("drawer.values.yes") : ts("drawer.values.no")}
      </span>
    );
  }
  if (typeof value === "string") {
    if (value === "") {
      return <span className="text-slate-500">{ts("drawer.values.empty")}</span>;
    }
    return (
      <span
        dir={mono ? "ltr" : "auto"}
        className={mono ? "font-mono text-xs" : undefined}
      >
        {value}
      </span>
    );
  }
  if (typeof value === "number") {
    return <span className="tabular-nums">{String(value)}</span>;
  }
  return <span>{String(value)}</span>;
}

/** نص nullable مع تمييز الفارغ من غير المتاح، وقابلية النسخ والطي للطويل */
function StringValue({
  value,
  label,
  onCopy,
  mono = true,
  threshold = 48,
  emptyText,
  copyable = true,
}: {
  value: string | null | undefined;
  label: string;
  onCopy: (text: string, label: string) => void;
  mono?: boolean;
  threshold?: number;
  emptyText?: string;
  copyable?: boolean;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  const [expanded, setExpanded] = useState(false);

  if (value === null || value === undefined) {
    return (
      <span className="text-slate-500">{ts("drawer.values.notAvailable")}</span>
    );
  }
  if (value === "") {
    return (
      <span className="text-slate-500">
        {emptyText ?? ts("drawer.values.empty")}
      </span>
    );
  }

  const long = value.length > threshold;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-col items-end gap-1">
      <span
        dir={mono ? "ltr" : "auto"}
        title={long && !expanded ? value : undefined}
        className={cn(
          "max-w-full break-all",
          mono && "font-mono text-xs",
          long && !expanded && "line-clamp-2",
        )}
      >
        {value}
      </span>
      {(long || copyable) && (
        <span className="inline-flex items-center gap-2">
          {long && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300"
            >
              {expanded ? ts("drawer.values.showLess") : ts("drawer.values.showMore")}
            </button>
          )}
          {copyable && (
            <CopyButton value={value} label={label} onCopy={onCopy} />
          )}
        </span>
      )}
    </span>
  );
}

function TimestampValue({ value }: { value: string | null | undefined }) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;

  if (value === null || value === undefined) {
    return (
      <span className="text-slate-500">{ts("drawer.values.notAvailable")}</span>
    );
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    return <FieldValue value={value} mono />;
  }
  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <span className="text-sm text-slate-200">{formatDateTime(value)}</span>
      <span dir="ltr" className="font-mono text-[10px] text-slate-500">
        {value}
      </span>
    </span>
  );
}

function BoolValue({ value }: { value: boolean }) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  return value ? (
    <span className="text-emerald-300">{ts("drawer.values.yes")}</span>
  ) : (
    <span className="text-slate-400">{ts("drawer.values.no")}</span>
  );
}

/** null ≠ false: نعرض null كغير محسوم/غير متاح */
function AmbiguityValue({ value }: { value: boolean | null }) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;

  if (value === null) {
    return (
      <span className="text-slate-500">{ts("drawer.values.unknown")}</span>
    );
  }
  if (value) {
    return (
      <span className="inline-flex items-center gap-1.5 text-amber-300">
        <AlertTriangle className="h-3.5 w-3.5" />
        {ts("drawer.values.ambiguous")}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-emerald-300">
      <CheckCircle2 className="h-3.5 w-3.5" />
      {ts("drawer.values.notAmbiguous")}
    </span>
  );
}

function CollapsibleSection({
  title,
  defaultOpen = true,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="rounded-xl border border-white/8 bg-white/3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-start"
      >
        <span className="text-xs font-semibold uppercase tracking-[0.16em] text-cyan-400/85">
          {title}
        </span>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-slate-500 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="border-t border-white/6 px-4 py-2">{children}</div>
      )}
    </section>
  );
}

// ==================================================================
// Challenge History (مستقل عن بيانات السجل)
// ==================================================================

function ChallengeHistory({
  entryId,
  onCopy,
}: {
  entryId: string;
  onCopy: (text: string, label: string) => void;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;

  const [page, setPage] = useState(1);
  const [passedFilter, setPassedFilter] = useState<"" | "true" | "false">("");
  const [logs, setLogs] = useState<ChallengeLogPublic[]>([]);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const challengeLimit = 10;

  useEffect(() => {
    if (!entryId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    listChallenges(entryId, {
      page,
      limit: challengeLimit,
      ...(passedFilter !== "" && { passed: passedFilter === "true" }),
    })
      .then((res) => {
        if (cancelled) return;
        setLogs(res.data);
        setPagination(res.pagination);
        if (res.pagination.totalPages > 0 && page > res.pagination.totalPages) {
          setPage(res.pagination.totalPages);
        } else if (res.pagination.total === 0 && page > 1) {
          setPage(1);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setLogs([]);
        setPagination(null);
        setError(parseApiError(err).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [entryId, page, passedFilter, reloadNonce]);

  const challengeTypeLabel = (type: string) =>
    ts(`drawer.challenge.types.${type}`, { defaultValue: type });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <label className="w-44">
          <span className="mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
            {ts("drawer.challenge.filterLabel")}
          </span>
          <SelectInput
            value={passedFilter}
            onChange={(e) => {
              setPassedFilter(e.target.value as "" | "true" | "false");
              setPage(1);
            }}
            className="py-1.5 text-xs"
          >
            <option value="" className="bg-[#0D1013]">
              {ts("drawer.challenge.all")}
            </option>
            <option value="true" className="bg-[#0D1013]">
              {ts("drawer.challenge.passedOnly")}
            </option>
            <option value="false" className="bg-[#0D1013]">
              {ts("drawer.challenge.failedOnly")}
            </option>
          </SelectInput>
        </label>
        {pagination && (
          <span className="text-xs text-slate-500">
            {ts("drawer.challenge.total", { total: pagination.total })}
          </span>
        )}
      </div>

      {loading && (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-16 w-full rounded-xl" />
          <Skeleton className="h-16 w-full rounded-xl" />
        </div>
      )}

      {!loading && error && (
        <div className="rounded-xl border border-rose-500/25 bg-rose-500/8 px-4 py-3.5 text-sm text-rose-200">
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span dir="auto">{error}</span>
          </p>
          <Button
            size="sm"
            icon={RefreshCw}
            className="mt-3"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {ts("drawer.retry")}
          </Button>
        </div>
      )}

      {!loading && !error && logs.length === 0 && (
        <p className="rounded-xl border border-white/6 bg-white/2 px-4 py-4 text-sm text-slate-500">
          {passedFilter === ""
            ? ts("drawer.challenge.empty")
            : ts("drawer.challenge.emptyFiltered")}
        </p>
      )}

      {!loading && !error && logs.length > 0 && (
        <ul className="space-y-2">
          {logs.map((c) => (
            <li
              key={c.id}
              className="rounded-xl border border-white/6 bg-white/2 px-3.5 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={c.passed ? "emerald" : "rose"} dot>
                    {c.passed
                      ? ts("drawer.challenge.passed")
                      : ts("drawer.challenge.failed")}
                  </Badge>
                  <span
                    dir="ltr"
                    className="font-mono text-xs text-slate-200"
                  >
                    {challengeTypeLabel(c.challengeType)}
                  </span>
                  <span className="text-[11px] text-slate-500">
                    {ts("drawer.challenge.duration")}: {formatMs(c.durationMs)}
                  </span>
                </div>
                <span className="text-[11px] text-slate-500">
                  {timeAgo(c.createdAt)}
                </span>
              </div>

              <div className="mt-2 grid gap-1.5 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                    {ts("drawer.challenge.createdAt")}
                  </span>
                  <TimestampValue value={c.createdAt} />
                </div>
                <div className="flex items-start justify-between gap-3">
                  <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                    {ts("drawer.challenge.failureReason")}
                  </span>
                  {c.failureReason ? (
                    <span
                      dir="auto"
                      className="min-w-0 break-words text-end text-rose-300/90"
                    >
                      <DynamicText text={c.failureReason} />
                    </span>
                  ) : (
                    <span className="text-slate-500">
                      {ts("drawer.values.notAvailable")}
                    </span>
                  )}
                </div>
                <div className="flex items-start justify-between gap-3">
                  <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
                    {ts("drawer.challenge.serverId")}
                  </span>
                  <StringValue
                    value={c.serverId}
                    label={ts("drawer.challenge.serverId")}
                    onCopy={onCopy}
                    threshold={40}
                  />
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {pagination && pagination.total > 0 && (
        <PaginationBar
          page={page}
          totalPages={pagination.totalPages}
          total={pagination.total}
          limit={challengeLimit}
          disabled={loading}
          onPage={setPage}
        />
      )}
    </div>
  );
}

// ==================================================================
// Detail Content
// ==================================================================

function EntryDetailContent({
  entry,
  canAct,
  busy,
  onAction,
  onCopy,
}: {
  entry: ReputationEntryPublic;
  canAct: boolean;
  busy: boolean;
  onAction: (kind: ActionKind) => void;
  onCopy: (text: string, label: string) => void;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  const navigate = useNavigate();

  const legacy = isLegacyEntry(entry);
  const bandMeta =
    BAND_META[entry.scoreBand] ?? BAND_META.CLEAN;

  const identityTypeLabel = entry.identityType
    ? ts(`identity.types.${entry.identityType}`, {
        defaultValue: entry.identityType,
      })
    : ts("identity.types.UNKNOWN");
  const identityHint = ts(
    `identity.hints.${entry.identityType ?? "UNKNOWN"}`,
    { defaultValue: "" },
  );
  const identityValue = identityDisplayValue(entry);

  const ipTypeLabel = ts(`ipTypes.${entry.ipType}`, {
    defaultValue: entry.ipType.replace("_", " / "),
  });

  const bannedUntilText = entry.bannedUntil
    ? formatDateTime(entry.bannedUntil)
    : ts("table.tempNoUntil");

  return (
    <div className="space-y-4">
      {/* ---------- Hero ---------- */}
      <div className="rounded-2xl border border-white/8 bg-white/3 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-slate-500">
              {ts("identity.title")}
            </p>
            <p
              dir="ltr"
              className="mt-1 break-all font-mono text-sm text-white"
            >
              {identityValue ?? ts("drawer.values.notAvailable")}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {identityTypeLabel}
              {entry.identityType && (
                <span className="ms-1.5 font-mono text-[10px] text-slate-600">
                  ({entry.identityType})
                </span>
              )}
            </p>
          </div>
          <Badge tone={bandMeta.tone} dot>
            {bandMeta.label}
          </Badge>
        </div>

        <div className="mt-4 flex items-center justify-between gap-3">
          <ScorePips score={entry.score} band={entry.scoreBand} />
          <span className="font-mono text-[10px] text-slate-500">
            {ts("drawer.rawNote")}
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <BanBadge entry={entry} />
          {legacy && (
            <Badge tone="amber">
              {ts("table.legacy")}
            </Badge>
          )}
          {entry.isAllowlisted && (
            <Badge tone="emerald">
              {ts("table.allowlisted")}
            </Badge>
          )}
          {entry.isKnownBotnet && (
            <Badge tone="rose">
              {ts("table.botnet")}
            </Badge>
          )}
          {entry.isManualBan && (
            <Badge tone="amber">
              {ts("table.manualBan")}
            </Badge>
          )}
          {entry.fingerprintAmbiguous === true && (
            <Badge tone="amber">
              {ts("table.ambiguous")}
            </Badge>
          )}
        </div>

        {entry.banStatus === "TEMPORARY" && (
          <p className="mt-3 text-xs text-slate-400">
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
              {ts("drawer.fields.bannedUntil")}:{" "}
            </span>
            {bannedUntilText}
            {isStoredTemporaryBanExpired(entry) && (
              <span className="text-amber-300">
                {" "}
                · {ts("table.tempExpired")}
              </span>
            )}
          </p>
        )}

        {entry.banReason && (
          <p
            dir="auto"
            className="mt-2 text-sm text-slate-400"
          >
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-slate-500">
              {ts("drawer.fields.banReason")}:{" "}
            </span>
            <DynamicText text={entry.banReason} />
          </p>
        )}

        {legacy && (
          <p className="mt-3 flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-500/5 px-3.5 py-2.5 text-xs text-amber-200/90">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{ts("drawer.legacyBanner")}</span>
          </p>
        )}

        {entry.isAllowlisted && (
          <p className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-400/20 bg-emerald-500/5 px-3.5 py-2.5 text-xs text-emerald-200/90">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{ts("drawer.allowlistedBanner")}</span>
          </p>
        )}

        {entry.fingerprintAmbiguous === true && (
          <p className="mt-3 flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-500/5 px-3.5 py-2.5 text-xs text-amber-200/90">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{ts("drawer.ambiguousWarning")}</span>
          </p>
        )}
      </div>

      {/* ---------- Actions ---------- */}
      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-[0.16em] text-cyan-400/85">
          {ts("drawer.actions.title")}
        </h4>
        {canAct ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="danger"
                icon={Ban}
                disabled={busy || legacy || entry.isAllowlisted}
                title={
                  legacy
                    ? ts("drawer.actionUnavailableLegacy")
                    : entry.isAllowlisted
                      ? ts("drawer.actionUnavailableAllowlisted")
                      : undefined
                }
                onClick={() => onAction("ban")}
              >
                {ts("drawer.actions.ban")}
              </Button>
              <Button
                variant="success"
                icon={Unlock}
                disabled={busy}
                onClick={() => onAction("unban")}
              >
                {ts("drawer.actions.unban")}
              </Button>
              <Button
                icon={entry.isAllowlisted ? ShieldOff : ShieldCheck}
                disabled={busy || legacy}
                title={
                  legacy ? ts("drawer.actionUnavailableLegacy") : undefined
                }
                onClick={() => onAction("allowlist")}
              >
                {entry.isAllowlisted
                  ? ts("drawer.actions.disableAllowlist")
                  : ts("drawer.actions.enableAllowlist")}
              </Button>
              <Button
                icon={RotateCcw}
                disabled={busy}
                onClick={() => onAction("reset")}
              >
                {ts("drawer.actions.reset")}
              </Button>
            </div>
            {legacy && (
              <p className="text-xs leading-relaxed text-amber-200/80">
                {ts("drawer.actionUnavailableLegacy")}
              </p>
            )}
            {entry.isAllowlisted && !legacy && (
              <p className="text-xs leading-relaxed text-amber-200/80">
                {ts("drawer.actionUnavailableAllowlisted")}
              </p>
            )}
            <Button
              icon={ExternalLink}
              className="w-full"
              onClick={() =>
                navigate(
                  `/security-events?reputationEntryId=${encodeURIComponent(entry.id)}`,
                )
              }
            >
              {ts("drawer.actions.viewEvents")}
            </Button>
          </>
        ) : (
          <p className="rounded-xl border border-white/8 bg-white/3 px-4 py-3 text-sm text-slate-500">
            <Lock className="me-2 inline h-4 w-4" />
            {ts("drawer.readOnly")}
          </p>
        )}
      </section>

      {/* ---------- A. Identity Information ---------- */}
      <CollapsibleSection title={ts("drawer.sections.identity")}>
        {identityHint && (
          <p className="border-b border-white/5 py-2.5 text-xs text-slate-500">
            {identityHint}
          </p>
        )}
        <KeyValue label={ts("drawer.fields.identityType")}>
          <span className="inline-flex flex-col items-end gap-0.5">
            <span>{identityTypeLabel}</span>
            {entry.identityType && (
              <span dir="ltr" className="font-mono text-[10px] text-slate-500">
                {entry.identityType}
              </span>
            )}
          </span>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.identityHash")} mono>
          <StringValue
            value={entry.identityHash}
            label={ts("drawer.fields.identityHash")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.subjectKey")} mono>
          <StringValue
            value={entry.subjectKey}
            label={ts("drawer.fields.subjectKey")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.deviceId")} mono>
          <StringValue
            value={entry.deviceId}
            label={ts("drawer.fields.deviceId")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.sessionId")} mono>
          <StringValue
            value={entry.sessionId}
            label={ts("drawer.fields.sessionId")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.deviceFingerprint")} mono>
          <StringValue
            value={entry.deviceFingerprint}
            label={ts("drawer.fields.deviceFingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.isLegacyIpOnly")}>
          <BoolValue value={entry.isLegacyIpOnly} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.fingerprintAmbiguous")}>
          <AmbiguityValue value={entry.fingerprintAmbiguous} />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- B. Reputation Overview ---------- */}
      <CollapsibleSection title={ts("drawer.sections.overview")}>
        <p className="border-b border-white/5 py-2.5 text-xs leading-relaxed text-slate-500">
          {ts("drawer.rawNote")}
        </p>
        <KeyValue label={ts("drawer.fields.score")}>
          <span className="font-semibold tabular-nums text-white">
            {entry.score}
          </span>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.scoreBand")}>
          <Badge tone={bandMeta.tone} dot>
            {bandMeta.label}
          </Badge>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.banStatus")}>
          <BanBadge entry={entry} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.bannedUntil")}>
          <TimestampValue value={entry.bannedUntil} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.bannedAt")}>
          <TimestampValue value={entry.bannedAt} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.banReason")}>
          <StringValue
            value={entry.banReason}
            label={ts("drawer.fields.banReason")}
            onCopy={onCopy}
            mono={false}
            threshold={80}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.isManualBan")}>
          <BoolValue value={entry.isManualBan} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.isAllowlisted")}>
          <BoolValue value={entry.isAllowlisted} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.isKnownBotnet")}>
          <BoolValue value={entry.isKnownBotnet} />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- C. Network Information ---------- */}
      <CollapsibleSection title={ts("drawer.sections.network")}>
        <KeyValue label={ts("drawer.fields.ipAddress")} mono>
          <StringValue
            value={entry.ipAddress}
            label={ts("drawer.fields.ipAddress")}
            onCopy={onCopy}
            emptyText={ts("drawer.values.emptyIp")}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.countryCode")}>
          <FieldValue value={entry.countryCode} mono />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.asn")}>
          <FieldValue value={entry.asn} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.asOrg")}>
          <StringValue
            value={entry.asOrg}
            label={ts("drawer.fields.asOrg")}
            onCopy={onCopy}
            mono={false}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.ipType")}>
          <span className="inline-flex flex-col items-end gap-0.5">
            <span>{ipTypeLabel}</span>
            <span dir="ltr" className="font-mono text-[10px] text-slate-500">
              {entry.ipType}
            </span>
          </span>
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- D. TLS Fingerprints ---------- */}
      <CollapsibleSection
        title={ts("drawer.sections.fingerprints")}
        defaultOpen={false}
      >
        <KeyValue label={ts("drawer.fields.ja3Fingerprint")} mono>
          <StringValue
            value={entry.ja3Fingerprint}
            label={ts("drawer.fields.ja3Fingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.ja4Fingerprint")} mono>
          <StringValue
            value={entry.ja4Fingerprint}
            label={ts("drawer.fields.ja4Fingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- E. Activity & Counters ---------- */}
      <CollapsibleSection title={ts("drawer.sections.activity")}>
        <KeyValue label={ts("drawer.fields.failedChecksCount")}>
          <span className="tabular-nums">
            {entry.failedChecksCount.toLocaleString("en-US")}
          </span>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.successfulChecks")}>
          <span className="tabular-nums">
            {entry.successfulChecks.toLocaleString("en-US")}
          </span>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.totalRequests")}>
          <span className="tabular-nums">
            {entry.totalRequests.toLocaleString("en-US")}
          </span>
        </KeyValue>
        <KeyValue label={ts("drawer.fields.avgRequestRate")}>
          {entry.avgRequestRate === null ? (
            <FieldValue value={null} />
          ) : (
            <span className="tabular-nums">{entry.avgRequestRate} /s</span>
          )}
        </KeyValue>
        <KeyValue label={ts("drawer.fields.lastFailedAt")}>
          <TimestampValue value={entry.lastFailedAt} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.lastPath")} mono>
          <StringValue
            value={entry.lastPath}
            label={ts("drawer.fields.lastPath")}
            onCopy={onCopy}
            threshold={56}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.lastUserAgent")} mono>
          <StringValue
            value={entry.lastUserAgent}
            label={ts("drawer.fields.lastUserAgent")}
            onCopy={onCopy}
            threshold={64}
          />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- F. Timeline ---------- */}
      <CollapsibleSection
        title={ts("drawer.sections.timeline")}
        defaultOpen={false}
      >
        <KeyValue label={ts("drawer.fields.firstSeenAt")}>
          <TimestampValue value={entry.firstSeenAt} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.lastSeenAt")}>
          <TimestampValue value={entry.lastSeenAt} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.createdAt")}>
          <TimestampValue value={entry.createdAt} />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.updatedAt")}>
          <TimestampValue value={entry.updatedAt} />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- G. Challenge History ---------- */}
      <CollapsibleSection title={ts("drawer.sections.challenges")}>
        <div className="py-2">
          <ChallengeHistory entryId={entry.id} onCopy={onCopy} />
        </div>
      </CollapsibleSection>

      {/* ---------- H. Technical Metadata / Full Values ---------- */}
      <CollapsibleSection
        title={ts("drawer.sections.technical")}
        defaultOpen={false}
      >
        <KeyValue label={ts("drawer.fields.id")} mono>
          <StringValue
            value={entry.id}
            label={ts("drawer.fields.id")}
            onCopy={onCopy}
            threshold={40}
          />
        </KeyValue>
        <KeyValue label={ts("drawer.fields.organizationId")} mono>
          <StringValue
            value={entry.organizationId}
            label={ts("drawer.fields.organizationId")}
            onCopy={onCopy}
            threshold={40}
          />
        </KeyValue>
      </CollapsibleSection>
    </div>
  );
}

// ==================================================================
// Entry Drawer
// ==================================================================

export function EntryDrawer({
  entryId,
  entry,
  loading,
  error,
  onRetry,
  onClose,
  canAct,
  busy,
  onAction,
}: {
  entryId: string | null;
  entry: ReputationEntryPublic | null;
  loading: boolean;
  error: DrawerLoadError | null;
  onRetry: () => void;
  onClose: () => void;
  canAct: boolean;
  busy: boolean;
  onAction: (kind: ActionKind) => void;
}) {
  const { t } = useTranslation("reputation");
  const ts = t as unknown as Translate;
  const toast = useToast();

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(ts("toast.copied", { label }));
    } catch {
      toast.error(ts("toast.copyFailed"), ts("toast.copyBlocked"));
    }
  };

  const isNotFound =
    error?.status === 404 || error?.code === "REPUTATION_NOT_FOUND";
  const isForbidden = error?.status === 401 || error?.status === 403;
  const errorTitle = isNotFound
    ? ts("errors.notFoundTitle")
    : isForbidden
      ? ts("errors.unauthorizedTitle")
      : ts("errors.title");
  const codeMessage = error?.code
    ? ts(`errors.codes.${error.code}`, { defaultValue: "" })
    : "";
  const errorDescription =
    codeMessage ||
    (isNotFound
      ? ts("errors.notFound")
      : isForbidden
        ? ts("errors.unauthorized")
        : error?.message
          ? error.message
          : ts("toast.loadFailed"));

  const titleIdentityType = entry
    ? entry.identityType
      ? ts(`identity.types.${entry.identityType}`, {
          defaultValue: entry.identityType,
        })
      : ts("identity.types.UNKNOWN")
    : "";
  const title = entry
    ? `${titleIdentityType} · ${
        identityDisplayValue(entry) ?? entry.id.slice(0, 12)
      }`
    : ts("drawer.title");

  return (
    <Drawer
      open={entryId !== null}
      onClose={onClose}
      title={title}
      subtitle={
        entry
          ? ts("drawer.firstSeen", { time: formatDateTime(entry.firstSeenAt) })
          : loading
            ? ts("drawer.loading")
            : undefined
      }
    >
      {loading && !entry && (
        <div className="space-y-4" aria-busy="true">
          <p className="text-sm text-slate-500">{ts("drawer.loading")}</p>
          <Skeleton className="h-32 w-full rounded-2xl" />
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-36 w-full rounded-xl" />
          <Skeleton className="h-28 w-full rounded-xl" />
        </div>
      )}

      {!loading && error && !entry && (
        <div className="flex flex-col items-center justify-center px-4 py-14 text-center">
          <div
            className={cn(
              "flex h-14 w-14 items-center justify-center rounded-2xl ring-1",
              isForbidden
                ? "bg-amber-500/10 text-amber-400 ring-amber-500/20"
                : "bg-rose-500/10 text-rose-400 ring-rose-500/20",
            )}
          >
            <ShieldAlert className="h-7 w-7" />
          </div>
          <p className="mt-4 text-base font-semibold text-white">
            {errorTitle}
          </p>
          <p dir="auto" className="mt-1 max-w-md text-sm text-slate-400">
            {errorDescription}
          </p>
          {entryId && (
            <p
              dir="ltr"
              className="mt-2 max-w-full break-all font-mono text-[11px] text-slate-600"
            >
              {entryId}
            </p>
          )}
          <Button className="mt-5" icon={RefreshCw} onClick={onRetry}>
            {ts("drawer.retry")}
          </Button>
        </div>
      )}

      {entry && (
        <EntryDetailContent
          key={entry.id}
          entry={entry}
          canAct={canAct}
          busy={busy}
          onAction={onAction}
          onCopy={copy}
        />
      )}
    </Drawer>
  );
}
