// frontend/src/pages/events/EventDrawer.tsx — تفاصيل الحدث الكاملة (Drawer جانبي)
// ==================================================================
// يعتمد على GET /events/:id للحصول على التفاصيل الكاملة (بما فيها
// server و reputationEntry). بيانات صف الجدول (List) مختصرة ومش بديل
// عن التفاصيل، لذلك لا نفترض وجود أي Relation قبل وصول التفاصيل.
//
// تنظيم العرض (Progressive Disclosure):
//   Hero مختصر (Decision + Risk + Reason)
//   ثم أقسام قابلة للطي/الفتح:
//     Event Overview • Request Details • Risk & Detection
//     Network Intelligence • Challenge • Device & Identity
//     Reputation Details • Raw Reason Details (JSON ديناميكي)
//
// ملاحظات بيانات:
//   - null = "غير متوفر" (مش false ومش صفر).
//   - القيم الرقمية/النصوص/التواريخ الأصلية محفوظة ولا تُستبدل بتصنيفات.
//   - حقول Reputation مش بنفترض لها Enum/Type، بنعرض القيمة كما جاءت.
// ==================================================================

import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  Copy,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";

import DynamicText from "../../components/DynamicText";
import { useToast } from "../../components/ui/Toast";
import {
  Button,
  DecisionBadge,
  Drawer,
  KeyValue,
  Skeleton,
} from "../../components/ui/kit";
import { parseApiError } from "../../services/apiError";
import {
  getEventById,
  type EventReputationEntry,
  type SecurityEvent,
  type SecurityEventDetail,
} from "../../services/eventsService";
import { cn, formatDateTime } from "../../utils/format";

// ==================================================================
// Helpers
// ==================================================================

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDate(value: string): boolean {
  const d = new Date(value);
  return !Number.isNaN(d.getTime());
}

/** عرض قيمة مع الحفاظ على معنى null/boolean/number/string */
function FieldValue({
  value,
  mono = false,
}: {
  value: unknown;
  mono?: boolean;
}) {
  const { t } = useTranslation("events");

  if (value === null || value === undefined) {
    return <span className="text-slate-600">{t("drawer.notAvailable")}</span>;
  }

  if (typeof value === "boolean") {
    return (
      <span>{value ? t("drawer.yes") : t("drawer.no")}</span>
    );
  }

  if (typeof value === "string") {
    if (value === "") {
      return (
        <span className="text-slate-500">{t("drawer.emptyValue")}</span>
      );
    }
    return (
      <span dir={mono ? "ltr" : "auto"} className={mono ? "font-mono" : undefined}>
        {value}
      </span>
    );
  }

  if (typeof value === "number") {
    return <span className="tabular-nums">{String(value)}</span>;
  }

  return <span>{String(value)}</span>;
}

/** تاريخ مقروء مع إبقاء ISO الأصلي متاحًا (ما نفقدش القيمة الأصلية) */
function TimestampValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <FieldValue value={value} />;
  if (typeof value !== "string") return <FieldValue value={value} />;
  if (!isValidDate(value)) return <FieldValue value={value} mono />;
  return (
    <span className="inline-flex flex-col items-end gap-0.5">
      <span>{formatDateTime(value)}</span>
      <span dir="ltr" className="font-mono text-[10px] text-slate-500">
        {value}
      </span>
    </span>
  );
}

function IpTypeValue({ value }: { value: unknown }) {
  const { t } = useTranslation("events");
  const ts = t as unknown as (key: string, opts?: object) => string;
  if (value === null || value === undefined) {
    return <FieldValue value={value} />;
  }
  if (typeof value === "string" && value !== "") {
    const label = ts(`ipTypes.${value}`, {
      defaultValue: value.replace("_", " / "),
    });
    return (
      <span dir="ltr" title={value}>
        {label}
      </span>
    );
  }
  return <FieldValue value={value} />;
}

function CopyButton({
  value,
  label,
  onCopy,
}: {
  value: string;
  label: string;
  onCopy: (text: string, label: string) => void;
}) {
  const { t } = useTranslation("events");
  return (
    <button
      type="button"
      onClick={() => onCopy(value, label)}
      className="text-slate-500 hover:text-cyan-300"
      aria-label={t("drawer.copyLabel", { label })}
      title={t("drawer.copyLabel", { label })}
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );
}

/** القيمة + زر نسخ لو موجودة */
function CopyableValue({
  value,
  label,
  onCopy,
  mono = true,
}: {
  value: string | null | undefined;
  label: string;
  onCopy: (text: string, label: string) => void;
  mono?: boolean;
}) {
  if (value === null || value === undefined || value === "") {
    return <FieldValue value={value} mono={mono} />;
  }
  return (
    <span className="inline-flex items-center gap-2">
      <span dir={mono ? "ltr" : "auto"} className={mono ? "font-mono" : undefined}>
        {value}
      </span>
      <CopyButton value={value} label={label} onCopy={onCopy} />
    </span>
  );
}

/**
 * قيمة طويلة (User-Agent / Path / Fingerprint) — قابلة للطي مع زر نسخ.
 * القص في العرض فقط؛ النص الأصلي كامل عند التوسيع/النسخ.
 */
function LongValue({
  value,
  label,
  onCopy,
  mono = true,
  threshold = 64,
}: {
  value: string | null | undefined;
  label: string;
  onCopy: (text: string, label: string) => void;
  mono?: boolean;
  threshold?: number;
}) {
  const { t } = useTranslation("events");
  const [expanded, setExpanded] = useState(false);

  if (value === null || value === undefined || value === "") {
    return <FieldValue value={value} mono={mono} />;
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
      <span className="inline-flex items-center gap-2">
        {long && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300"
          >
            {expanded ? t("drawer.showLess") : t("drawer.showMore")}
          </button>
        )}
        <CopyButton value={value} label={label} onCopy={onCopy} />
      </span>
    </span>
  );
}

/** نص طويل قابل للطي (Reason Summary / Recommendation) */
function ExpandableText({
  text,
  threshold = 160,
  className,
  dynamic = false,
}: {
  text: string;
  threshold?: number;
  className?: string;
  dynamic?: boolean;
}) {
  const { t } = useTranslation("events");
  const [expanded, setExpanded] = useState(false);
  const long = text.length > threshold;

  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full flex-col gap-1",
        className,
      )}
    >
      <span
        dir="auto"
        className={cn(
          "whitespace-pre-wrap break-words",
          long && !expanded && "line-clamp-3",
        )}
      >
        {dynamic ? <DynamicText text={text} /> : text}
      </span>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="self-start text-[11px] font-medium text-cyan-400 hover:text-cyan-300"
        >
          {expanded ? t("drawer.showLess") : t("drawer.showMore")}
        </button>
      )}
    </span>
  );
}

// ==================================================================
// Expandable section
// ==================================================================

function CollapsibleSection({
  title,
  defaultOpen = true,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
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
// Dynamic JSON viewer (reasonDetails مفتوح المفاتيح)
// ==================================================================

function JsonString({ value }: { value: string }) {
  const { t } = useTranslation("events");
  const [expanded, setExpanded] = useState(false);
  const long = value.length > 120;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-col items-start gap-1">
      <span
        dir="ltr"
        title={long && !expanded ? value : undefined}
        className={cn(
          "whitespace-pre-wrap break-all font-mono text-xs text-slate-200",
          long && !expanded && "line-clamp-3",
        )}
      >
        {JSON.stringify(value)}
      </span>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300"
        >
          {expanded ? t("drawer.showLess") : t("drawer.showMore")}
        </button>
      )}
    </span>
  );
}

function JsonPrimitive({ value }: { value: unknown }) {
  if (value === null) {
    return <span className="font-mono text-xs text-slate-500">null</span>;
  }
  if (typeof value === "string") {
    return <JsonString value={value} />;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return (
      <span dir="ltr" className="font-mono text-xs text-cyan-200">
        {String(value)}
      </span>
    );
  }
  if (value === undefined) {
    return <span className="font-mono text-xs text-slate-500">undefined</span>;
  }
  return (
    <span dir="ltr" className="font-mono text-xs text-slate-300">
      {String(value)}
    </span>
  );
}

function JsonNode({ value, depth = 0 }: { value: unknown; depth?: number }) {
  const { t } = useTranslation("events");

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <span className="font-mono text-xs text-slate-500">[]</span>;
    }
    return (
      <div className="space-y-1">
        {value.map((item, index) => (
          <div key={index} className="flex gap-2">
            <span className="shrink-0 pt-0.5 font-mono text-[10px] text-slate-500">
              {index}
            </span>
            <div className="min-w-0 flex-1">
              <JsonNode value={item} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return (
        <span className="font-mono text-xs text-slate-500" title={t("drawer.reason.emptyObject")}>
          {"{}"}
        </span>
      );
    }
    return (
      <div
        className={cn(
          "space-y-1.5",
          depth > 0 && "border-s border-white/8 ps-3",
        )}
      >
        {entries.map(([key, child]) => (
          <div key={key} className="grid gap-1 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)] sm:gap-3">
            <span
              dir="ltr"
              className="break-all font-mono text-[11px] leading-5 text-slate-400"
            >
              {key}
            </span>
            <div className="min-w-0">
              <JsonNode value={child} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return <JsonPrimitive value={value} />;
}

// ==================================================================
// Reputation details (كل الحقول الـ15 كما جاءت من الباك)
// ==================================================================

function ReputationContent({
  rep,
  onCopy,
  onOpen,
}: {
  rep: EventReputationEntry;
  onCopy: (text: string, label: string) => void;
  onOpen: () => void;
}) {
  const { t } = useTranslation("events");

  return (
    <>
      <KeyValue label={t("drawer.fields.rep.id")}>
        <CopyableValue value={rep.id} label={t("drawer.fields.rep.id")} onCopy={onCopy} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.ipAddress")} mono>
        <CopyableValue
          value={rep.ipAddress}
          label={t("drawer.fields.rep.ipAddress")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.score")}>
        <FieldValue value={rep.score} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.banStatus")}>
        <FieldValue value={rep.banStatus} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.ipType")}>
        <IpTypeValue value={rep.ipType} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.countryCode")}>
        <FieldValue value={rep.countryCode} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.asn")}>
        <FieldValue value={rep.asn} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.identityType")}>
        <FieldValue value={rep.identityType} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.identityHash")} mono>
        <LongValue
          value={rep.identityHash}
          label={t("drawer.fields.rep.identityHash")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.subjectKey")} mono>
        <LongValue
          value={rep.subjectKey}
          label={t("drawer.fields.rep.subjectKey")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.deviceId")} mono>
        <LongValue
          value={rep.deviceId}
          label={t("drawer.fields.rep.deviceId")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.sessionId")} mono>
        <LongValue
          value={rep.sessionId}
          label={t("drawer.fields.rep.sessionId")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.deviceFingerprint")} mono>
        <LongValue
          value={rep.deviceFingerprint}
          label={t("drawer.fields.rep.deviceFingerprint")}
          onCopy={onCopy}
        />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.isManualBan")}>
        <FieldValue value={rep.isManualBan} />
      </KeyValue>
      <KeyValue label={t("drawer.fields.rep.bannedUntil")}>
        <TimestampValue value={rep.bannedUntil} />
      </KeyValue>

      {rep.ipAddress ? (
        <Button
          className="mt-3 w-full"
          size="sm"
          icon={ExternalLink}
          onClick={onOpen}
        >
          {t("drawer.rep.open")}
        </Button>
      ) : null}
    </>
  );
}

// ==================================================================
// Detail content
// ==================================================================

function EventDetailContent({
  detail,
  onCopy,
}: {
  detail: SecurityEventDetail;
  onCopy: (text: string, label: string) => void;
}) {
  const { t } = useTranslation("events");
  const navigate = useNavigate();
  const rep = detail.reputationEntry;

  return (
    <div className="space-y-4">
      {/* ---------- Hero ---------- */}
      <div className="flex items-center gap-5 rounded-2xl border border-white/8 bg-white/3 p-5">
        <div className="flex h-24 w-24 shrink-0 flex-col items-center justify-center rounded-2xl border border-white/10 bg-black/20">
          <span className="text-3xl font-bold tabular-nums text-white">
            {detail.riskScore !== null && detail.riskScore !== undefined
              ? String(detail.riskScore)
              : "—"}
          </span>
          <span className="mt-0.5 text-center text-[9px] uppercase tracking-wider text-slate-500">
            {t("drawer.fields.riskScore")}
          </span>
        </div>
        <div className="min-w-0 space-y-2">
          <DecisionBadge decision={detail.decision} />
          {detail.reasonSummary ? (
            <ExpandableText
              text={detail.reasonSummary}
              dynamic
              threshold={140}
              className="text-sm leading-relaxed text-slate-300"
            />
          ) : (
            <p className="text-sm text-slate-600">{t("drawer.notAvailable")}</p>
          )}
        </div>
      </div>

      {/* ---------- A. Event Overview ---------- */}
      <CollapsibleSection title={t("drawer.sections.overview")}>
        <KeyValue label={t("drawer.fields.id")}>
          <CopyableValue
            value={detail.id}
            label={t("drawer.fields.id")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.decision")}>
          <DecisionBadge decision={detail.decision} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.riskScore")}>
          <FieldValue value={detail.riskScore} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.createdAt")}>
          <TimestampValue value={detail.createdAt} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.organizationId")}>
          <CopyableValue
            value={detail.organizationId}
            label={t("drawer.fields.organizationId")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.serverId")}>
          <CopyableValue
            value={detail.serverId}
            label={t("drawer.fields.serverId")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.serverDomain")}>
          <FieldValue value={detail.server?.domain} mono />
        </KeyValue>
        <KeyValue label={t("drawer.fields.requestId")} mono>
          <LongValue
            value={detail.requestId}
            label={t("drawer.fields.requestId")}
            onCopy={onCopy}
            threshold={48}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.reasonSummary")}>
          {detail.reasonSummary ? (
            <ExpandableText text={detail.reasonSummary} dynamic />
          ) : (
            <FieldValue value={null} />
          )}
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- B. Request Details ---------- */}
      <CollapsibleSection title={t("drawer.sections.request")}>
        <KeyValue label={t("drawer.fields.ipAddress")} mono>
          <CopyableValue
            value={detail.ipAddress}
            label={t("drawer.fields.ipAddress")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.host")} mono>
          <LongValue
            value={detail.host}
            label={t("drawer.fields.host")}
            onCopy={onCopy}
            threshold={48}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.path")} mono>
          <LongValue
            value={detail.path}
            label={t("drawer.fields.path")}
            onCopy={onCopy}
            threshold={56}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.method")}>
          <FieldValue value={detail.method} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.userAgent")} mono>
          <LongValue
            value={detail.userAgent}
            label={t("drawer.fields.userAgent")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.referer")} mono>
          <LongValue
            value={detail.referer}
            label={t("drawer.fields.referer")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.requestId")} mono>
          <LongValue
            value={detail.requestId}
            label={t("drawer.fields.requestId")}
            onCopy={onCopy}
            threshold={48}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.processingTimeMs")}>
          {detail.processingTimeMs === null ||
          detail.processingTimeMs === undefined ? (
            <FieldValue value={null} />
          ) : (
            <span className="tabular-nums">
              {String(detail.processingTimeMs)} ms
            </span>
          )}
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- C. Risk & Detection ---------- */}
      <CollapsibleSection title={t("drawer.sections.risk")}>
        <KeyValue label={t("drawer.fields.riskScore")}>
          <FieldValue value={detail.riskScore} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.anomalyScore")}>
          <FieldValue value={detail.anomalyScore} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.confidence")}>
          <FieldValue value={detail.confidence} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.decision")}>
          <DecisionBadge decision={detail.decision} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.decidedAtStage")} mono>
          <FieldValue value={detail.decidedAtStage} mono />
        </KeyValue>
        <KeyValue label={t("drawer.fields.surgeDetected")}>
          <FieldValue value={detail.surgeDetected} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.pathSensitive")}>
          <FieldValue value={detail.pathSensitive} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.reasonSummary")}>
          {detail.reasonSummary ? (
            <ExpandableText text={detail.reasonSummary} dynamic />
          ) : (
            <FieldValue value={null} />
          )}
        </KeyValue>
        <KeyValue label={t("drawer.fields.reasonDetails")}>
          {detail.reasonDetails === null ||
          detail.reasonDetails === undefined ? (
            <FieldValue value={null} />
          ) : (
            <span className="text-slate-400">
              {t("drawer.reason.inBelow")}
            </span>
          )}
        </KeyValue>
        <KeyValue label={t("drawer.fields.recommendation")}>
          {detail.recommendation ? (
            <ExpandableText text={detail.recommendation} threshold={140} />
          ) : (
            <FieldValue value={null} />
          )}
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- D. Network Intelligence ---------- */}
      <CollapsibleSection title={t("drawer.sections.network")}>
        <KeyValue label={t("drawer.fields.ipAddress")} mono>
          <CopyableValue
            value={detail.ipAddress}
            label={t("drawer.fields.ipAddress")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.countryCode")}>
          <FieldValue value={detail.countryCode} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.asn")}>
          <FieldValue value={detail.asn} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.ipType")}>
          <IpTypeValue value={detail.ipType} />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- E. Challenge Details ---------- */}
      <CollapsibleSection title={t("drawer.sections.challenge")}>
        <KeyValue label={t("drawer.fields.isChallenged")}>
          <FieldValue value={detail.isChallenged} />
        </KeyValue>
        <KeyValue label={t("drawer.fields.challengeType")} mono>
          <FieldValue value={detail.challengeType} mono />
        </KeyValue>
        <KeyValue label={t("drawer.fields.challengePassed")}>
          <FieldValue value={detail.challengePassed} />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- F. Device & Identity ---------- */}
      <CollapsibleSection
        title={t("drawer.sections.identity")}
        defaultOpen={false}
      >
        <KeyValue label={t("drawer.fields.deviceId")} mono>
          <LongValue
            value={detail.deviceId}
            label={t("drawer.fields.deviceId")}
            onCopy={onCopy}
            threshold={48}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.sessionId")} mono>
          <LongValue
            value={detail.sessionId}
            label={t("drawer.fields.sessionId")}
            onCopy={onCopy}
            threshold={48}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.deviceFingerprint")} mono>
          <LongValue
            value={detail.deviceFingerprint}
            label={t("drawer.fields.deviceFingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.ja3Fingerprint")} mono>
          <LongValue
            value={detail.ja3Fingerprint}
            label={t("drawer.fields.ja3Fingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
        <KeyValue label={t("drawer.fields.ja4Fingerprint")} mono>
          <LongValue
            value={detail.ja4Fingerprint}
            label={t("drawer.fields.ja4Fingerprint")}
            onCopy={onCopy}
          />
        </KeyValue>
      </CollapsibleSection>

      {/* ---------- G. Reputation Details ---------- */}
      <CollapsibleSection title={t("drawer.sections.reputation")}>
        <KeyValue label={t("drawer.fields.reputationEntryId")} mono>
          <CopyableValue
            value={detail.reputationEntryId}
            label={t("drawer.fields.reputationEntryId")}
            onCopy={onCopy}
          />
        </KeyValue>
        {rep ? (
          <ReputationContent
            rep={rep}
            onCopy={onCopy}
            onOpen={() =>
              navigate(
                `/reputation?search=${encodeURIComponent(rep.ipAddress ?? "")}`,
              )
            }
          />
        ) : (
          <p className="py-3 text-sm text-slate-500">
            {t("drawer.rep.none")}
          </p>
        )}
      </CollapsibleSection>

      {/* ---------- H. Raw Reason Details (dynamic JSON) ---------- */}
      <CollapsibleSection
        title={t("drawer.sections.reasonDetails")}
        defaultOpen={false}
      >
        {detail.reasonDetails === null ||
        detail.reasonDetails === undefined ? (
          <p className="py-3 text-sm text-slate-500">
            {t("drawer.notAvailable")}
          </p>
        ) : (
          <>
            <div className="flex items-center justify-end py-1">
              <Button
                size="sm"
                variant="ghost"
                icon={Copy}
                onClick={() =>
                  onCopy(
                    JSON.stringify(detail.reasonDetails, null, 2),
                    t("drawer.fields.reasonDetails"),
                  )
                }
              >
                {t("drawer.reason.copyJson")}
              </Button>
            </div>
            <div className="pb-2">
              <JsonNode value={detail.reasonDetails} />
            </div>
          </>
        )}
      </CollapsibleSection>
    </div>
  );
}

// ==================================================================
// Event Details Drawer
// ==================================================================

export function EventDrawer({
  event,
  onClose,
}: {
  event: SecurityEvent | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const { t } = useTranslation("events");

  const eventId = event?.id;
  const [detail, setDetail] = useState<SecurityEventDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ status?: number; message: string } | null>(
    null,
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  // نجيب التفاصيل الكاملة كل ما يتغير الحدث المختار (أو عند Retry)
  useEffect(() => {
    if (!eventId) {
      setDetail(null);
      setError(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setDetail(null);
    setError(null);
    setLoading(true);

    getEventById(eventId)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch((err) => {
        if (cancelled) return;
        const parsed = parseApiError(err);
        setError({ status: parsed.status, message: parsed.message });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [eventId, reloadNonce]);

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("toast.copied", { label }));
    } catch {
      toast.error(t("toast.copyFailed"), t("toast.copyBlocked"));
    }
  };

  const isNotFound = error?.status === 404;
  const isForbidden = error?.status === 403;
  const errorTitle = isNotFound
    ? t("drawer.errors.notFoundTitle")
    : isForbidden
      ? t("drawer.errors.unauthorizedTitle")
      : t("drawer.errors.loadTitle");
  const errorDescription = isNotFound
    ? t("drawer.errors.notFound")
    : isForbidden
      ? t("drawer.errors.unauthorized")
      : error?.message;

  return (
    <Drawer
      open={event !== null}
      onClose={onClose}
      title={t("drawer.title")}
      subtitle={event ? formatDateTime(event.createdAt) : undefined}
    >
      {loading && (
        <div className="space-y-4" aria-busy="true">
          <p className="text-sm text-slate-500">{t("drawer.loading")}</p>
          <Skeleton className="h-28 w-full rounded-2xl" />
          <Skeleton className="h-36 w-full rounded-xl" />
          <Skeleton className="h-36 w-full rounded-xl" />
          <Skeleton className="h-28 w-full rounded-xl" />
        </div>
      )}

      {!loading && error && (
        <div className="flex flex-col items-center justify-center px-4 py-14 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-500/10 text-rose-400 ring-1 ring-rose-500/20">
            <ShieldAlert className="h-7 w-7" />
          </div>
          <p className="mt-4 text-base font-semibold text-white">
            {errorTitle}
          </p>
          <p dir="auto" className="mt-1 max-w-md text-sm text-slate-400">
            {errorDescription}
          </p>
          {eventId && (
            <p
              dir="ltr"
              className="mt-2 max-w-full break-all font-mono text-[11px] text-slate-600"
            >
              {eventId}
            </p>
          )}
          <Button
            className="mt-5"
            icon={RefreshCw}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {t("drawer.errors.retry")}
          </Button>
        </div>
      )}

      {!loading && !error && detail && (
        <EventDetailContent key={detail.id} detail={detail} onCopy={copy} />
      )}
    </Drawer>
  );
}
