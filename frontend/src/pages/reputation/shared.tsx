// frontend/src/pages/reputation/shared.tsx
// ثوابت وعناصر عرض مشتركة لموديول السمعة (Progressive Disclosure).

import { useTranslation } from "react-i18next";
import i18n from "../../i18n";
import { Badge, type Tone } from "../../components/ui/kit";
import {
  type ReputationEntryPublic,
  type ScoreBand,
} from "../../services/reputationService";
import type { IpType } from "../../services/types";

export const ACTION_ROLES = ["OWNER", "ADMIN", "ANALYST"] as const;

export const IP_TYPES: IpType[] = [
  "RESIDENTIAL",
  "MOBILE",
  "DATACENTER",
  "VPN_PROXY",
  "TOR",
  "UNKNOWN",
];

function band(
  tone: Tone,
  hex: string,
  key: ScoreBand,
): { tone: Tone; hex: string; label: string } {
  return {
    tone,
    hex,
    get label() {
      return i18n.t(`bands.${key}`, { ns: "reputation", defaultValue: key });
    },
  };
}

export const BAND_META: Record<
  ScoreBand,
  { tone: Tone; hex: string; label: string }
> = {
  CLEAN: band("emerald", "#10B981", "CLEAN"),
  LOW: band("cyan", "#0E7490", "LOW"),
  ELEVATED: band("amber", "#FDD663", "ELEVATED"),
  HIGH: band("rose", "#F28B82", "HIGH"),
  CRITICAL: band("rose", "#F28B82", "CRITICAL"),
};

export const BAND_ORDER: ScoreBand[] = [
  "CLEAN",
  "LOW",
  "ELEVATED",
  "HIGH",
  "CRITICAL",
];

export const BAN_PRESETS = [
  {
    get label() {
      return i18n.t("modal.presets.p30", {
        ns: "reputation",
        defaultValue: "30 min",
      });
    },
    minutes: 30,
  },
  {
    get label() {
      return i18n.t("modal.presets.p120", {
        ns: "reputation",
        defaultValue: "2 hours",
      });
    },
    minutes: 120,
  },
  {
    get label() {
      return i18n.t("modal.presets.p1440", {
        ns: "reputation",
        defaultValue: "24 hours",
      });
    },
    minutes: 1440,
  },
  {
    get label() {
      return i18n.t("modal.presets.p10080", {
        ns: "reputation",
        defaultValue: "7 days",
      });
    },
    minutes: 10_080,
  },
];

/** هل السجل Legacy IP-only؟ (لا يُعامل كـDevice Identity مكتملة) */
export function isLegacyEntry(
  entry: Pick<ReputationEntryPublic, "isLegacyIpOnly" | "identityType">,
): boolean {
  return entry.isLegacyIpOnly || entry.identityType === "LEGACY_IP";
}

/**
 * قيمة الهوية المناسبة لنوعها. لا تُستخدم ipAddress أبدًا كبديل عن الهوية.
 */
export function identityDisplayValue(
  entry: Pick<
    ReputationEntryPublic,
    | "identityType"
    | "identityHash"
    | "deviceId"
    | "sessionId"
    | "deviceFingerprint"
  >,
): string | null {
  switch (entry.identityType) {
    case "DEVICE_ID":
      return entry.deviceId ?? entry.identityHash;
    case "DEVICE_FINGERPRINT":
      return entry.identityHash ?? entry.deviceFingerprint;
    case "SESSION_ID":
      return entry.identityHash ?? entry.sessionId;
    default:
      return entry.identityHash;
  }
}

/** Ban Status الخام المخزن في الباك (مش Effective Ban) */
export function hasStoredBan(
  entry: Pick<ReputationEntryPublic, "banStatus">,
): boolean {
  return entry.banStatus !== "NONE";
}

/** فقط للعرض التوضيحي: هل انتهى وقت الحظر المؤقت المخزن؟ */
export function isStoredTemporaryBanExpired(
  entry: Pick<ReputationEntryPublic, "banStatus" | "bannedUntil">,
): boolean {
  if (entry.banStatus !== "TEMPORARY") return false;
  if (!entry.bannedUntil) return false;
  const ts = new Date(entry.bannedUntil).getTime();
  return Number.isNaN(ts) || ts <= Date.now();
}

/** 10 مربعات صغيرة بتتلون حسب الدرجة (1-10) */
export function ScorePips({
  score,
  band: scoreBand,
}: {
  score: number;
  band: ScoreBand;
}) {
  const color = BAND_META[scoreBand]?.hex ?? "#94A3B8";
  return (
    <div className="flex items-center gap-2.5">
      <div className="flex gap-0.5">
        {Array.from({ length: 10 }).map((_, i) => (
          <span
            key={i}
            className="h-3.5 w-1.5 rounded-xs"
            style={{
              backgroundColor: i < score ? color : "rgba(255,255,255,0.08)",
            }}
          />
        ))}
      </div>
      <span className="text-sm font-semibold tabular-nums text-white">
        {score}
      </span>
    </div>
  );
}

/** عرض Ban Status الخام كما رجع من الـAPI بدون تحويله لـEffective State */
export function BanBadge({
  entry,
}: {
  entry: Pick<ReputationEntryPublic, "banStatus">;
}) {
  const { t } = useTranslation("reputation");
  if (entry.banStatus === "PERMANENT") {
    return (
      <Badge tone="rose" dot>
        {t("banStatus.PERMANENT")}
      </Badge>
    );
  }
  if (entry.banStatus === "TEMPORARY") {
    return (
      <Badge tone="amber" dot>
        {t("banStatus.TEMPORARY")}
      </Badge>
    );
  }
  return <Badge tone="emerald">{t("banStatus.NONE")}</Badge>;
}
