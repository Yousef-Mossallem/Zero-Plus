// frontend/src/pages/policies/form.ts — بيانات حقول السياسة + Validation + بناء الـ Patch

import i18n from "../../i18n";
import { type PolicyValues } from "../../services/policiesService";

export type NumKey = {
  [K in keyof PolicyValues]: PolicyValues[K] extends number | null ? K : never;
}[keyof PolicyValues];

export type BoolKey = {
  [K in keyof PolicyValues]: PolicyValues[K] extends boolean ? K : never;
}[keyof PolicyValues];

export interface NumMeta {
  label: string;
  hint: string;
  min: number;
  max: number;
  unit?: string;
  nullable?: boolean;
  /** When set, the field accepts decimal numbers with at most this many places. */
  maxDecimals?: number;
}

function field(
  key: NumKey,
  min: number,
  max: number,
  unitKey?: string,
  nullable = false,
  maxDecimals?: number,
): NumMeta {
  return {
    get label() {
      return i18n.t(`fields.${key}.label`, {
        ns: "policies",
        defaultValue: key,
      });
    },
    get hint() {
      return i18n.t(`fields.${key}.hint`, { ns: "policies", defaultValue: "" });
    },
    min,
    max,
    get unit() {
      return unitKey
        ? i18n.t(`units.${unitKey}`, { ns: "policies", defaultValue: unitKey })
        : undefined;
    },
    nullable,
    maxDecimals,
  };
}

export const NUM_META: Record<NumKey, NumMeta> = {
  allowMaxScore: field("allowMaxScore", 0, 99, "pts"),
  rateLimitMaxScore: field("rateLimitMaxScore", 0, 99, "pts"),
  challengeMaxScore: field("challengeMaxScore", 0, 99, "pts"),
  passTokenTtlMinutes: field("passTokenTtlMinutes", 1, 1440, "min"),
  rateLimitRequests: field("rateLimitRequests", 1, 100_000, "req"),
  rateLimitWindowSec: field("rateLimitWindowSec", 1, 3600, "sec"),
  maxRequestsPerIp: field("maxRequestsPerIp", 1, 1_000_000, "req"),
  maxRequestsWindowSec: field("maxRequestsWindowSec", 1, 3600, "sec"),
  maxServerRps: field("maxServerRps", 1, 1_000_000, "rps", true),
  capacityWarnPercent: field("capacityWarnPercent", 1, 100, "percent"),
  autoBanAfterFails: field("autoBanAfterFails", 0, 20, "fails"),
  temporaryBanMinutes: field("temporaryBanMinutes", 1, 10_080, "min"),
  permanentBanScore: field("permanentBanScore", 1, 10, "score"),
  behaviorRetentionDays: field("behaviorRetentionDays", 1, 365, "days"),
  behaviorSampleRate: field("behaviorSampleRate", 0, 100, "percent"),
  aiAdditionalMonthlyBudgetUsd: field(
    "aiAdditionalMonthlyBudgetUsd",
    0,
    1_000_000,
    "usd",
    false,
    4,
  ),
};

export type Draft = { [K in NumKey]: string } & { [K in BoolKey]: boolean } & {
  behaviorExcludedPaths: string[];
};

export const NUM_KEYS = Object.keys(NUM_META) as NumKey[];
export const BOOL_KEYS: BoolKey[] = [
  "enableJsChallenge",
  "challengeAllVisitors",
  "banOnMaxRequests",
  "enableAiAnomaly",
  "enableBehaviorTracking",
  "behaviorCollectMouse",
  "behaviorRequireConsent",
  "behaviorUseBeacon",
];

export function toDraft(values: PolicyValues): Draft {
  const draft = {} as Record<string, string | boolean | string[]>;
  for (const k of NUM_KEYS)
    draft[k] = values[k] === null ? "" : String(values[k]);
  for (const k of BOOL_KEYS) draft[k] = values[k];
  draft.behaviorExcludedPaths = [...(values.behaviorExcludedPaths ?? [])];
  return draft as Draft;
}

export function parseInt10(text: string): number | undefined {
  const t = text.trim();
  return /^-?\d+$/.test(t) ? Number(t) : undefined;
}

export function parseDecimal(text: string): number | undefined {
  const t = text.trim();
  if (!/^-?\d+(\.\d+)?$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

const EXCLUDED_PATH_REGEX = /^\/[^?#\s]*$/;

export function validateExcludedPath(
  raw: string,
  existing: string[],
  translate: (key: string, opts?: Record<string, unknown>) => string,
): string | null {
  const p = raw.trim();
  if (p.length < 1 || p.length > 200) return translate("validation.pathLength");
  if (!p.startsWith("/")) return translate("validation.pathSlash");
  if (!EXCLUDED_PATH_REGEX.test(p)) return translate("validation.pathChars");
  if (existing.includes(p)) return translate("validation.pathDuplicate");
  if (existing.length >= 100) return translate("validation.pathMax");
  return null;
}

export type FormErrors = Partial<
  Record<NumKey | "behaviorExcludedPaths", string>
>;

export function validate(
  draft: Draft,
  t?: (key: string, opts?: Record<string, unknown>) => string,
): FormErrors {
  const translate: (key: string, opts?: Record<string, unknown>) => string =
    t ||
    ((key: string, opts?: Record<string, unknown>): string =>
      String(i18n.t(key as never, { ns: "policies", ...opts } as never)));
  const errors: FormErrors = {};

  const numberLocale = i18n.language.startsWith("ar")
    ? "ar-u-nu-latn"
    : "en-US";

  for (const key of NUM_KEYS) {
    const meta = NUM_META[key];
    const text = draft[key];
    if (meta.nullable && text.trim() === "") continue;

    if (meta.maxDecimals !== undefined) {
      const raw = text.trim();
      const n = parseDecimal(raw);
      if (n === undefined) {
        errors[key] = translate("validation.number");
        continue;
      }
      if (n < meta.min || n > meta.max) {
        errors[key] = translate("validation.betweenDecimal", {
          min: meta.min.toLocaleString(numberLocale),
          max: meta.max.toLocaleString(numberLocale),
        });
        continue;
      }
      const scale = 10 ** meta.maxDecimals;
      if (Math.abs(n * scale - Math.round(n * scale)) >= 1e-6) {
        errors[key] = translate("validation.decimalPlaces", {
          count: meta.maxDecimals,
        });
      }
      continue;
    }

    const n = parseInt10(text);
    if (n === undefined || n < meta.min || n > meta.max) {
      errors[key] = translate("validation.between", {
        min: meta.min.toLocaleString(numberLocale),
        max: meta.max.toLocaleString(numberLocale),
      });
    }
  }

  const allow = parseInt10(draft.allowMaxScore);
  const rate = parseInt10(draft.rateLimitMaxScore);
  const challenge = parseInt10(draft.challengeMaxScore);

  if (!errors.allowMaxScore && !errors.rateLimitMaxScore && allow! > rate!) {
    errors.allowMaxScore = translate("validation.allowLeRate");
  }
  if (
    !errors.rateLimitMaxScore &&
    !errors.challengeMaxScore &&
    rate! > challenge!
  ) {
    errors.rateLimitMaxScore = translate("validation.rateLeChallenge");
  }
  if (
    !errors.allowMaxScore &&
    !errors.challengeMaxScore &&
    allow! > challenge!
  ) {
    errors.allowMaxScore = translate("validation.allowLeChallenge");
  }

  const softReq = parseInt10(draft.rateLimitRequests);
  const softWin = parseInt10(draft.rateLimitWindowSec);
  const hardReq = parseInt10(draft.maxRequestsPerIp);
  const hardWin = parseInt10(draft.maxRequestsWindowSec);
  if (
    !errors.rateLimitRequests &&
    !errors.rateLimitWindowSec &&
    !errors.maxRequestsPerIp &&
    !errors.maxRequestsWindowSec &&
    hardReq! / hardWin! < softReq! / softWin!
  ) {
    errors.maxRequestsPerIp = translate("validation.hardGeSoft");
  }

  if (draft.behaviorExcludedPaths.length > 100) {
    errors.behaviorExcludedPaths = translate("validation.pathMax");
  }

  return errors;
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildPatch(
  draft: Draft,
  saved: PolicyValues,
): Partial<PolicyValues> {
  const patch: Record<string, number | boolean | string[] | null> = {};

  for (const key of NUM_KEYS) {
    const text = draft[key].trim();
    const next = text === "" ? null : Number(text);
    if (next !== saved[key]) patch[key] = next;
  }
  for (const key of BOOL_KEYS) {
    if (draft[key] !== saved[key]) patch[key] = draft[key];
  }
  if (
    !sameStringArray(
      draft.behaviorExcludedPaths,
      saved.behaviorExcludedPaths ?? [],
    )
  ) {
    patch.behaviorExcludedPaths = [...draft.behaviorExcludedPaths];
  }
  return patch as Partial<PolicyValues>;
}
