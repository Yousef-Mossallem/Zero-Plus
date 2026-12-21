// backend/src/modules/behavior/behavior.schema.ts
// ==================================================================
// Zero Plus - Behavior Analytics Validation Schemas
// ------------------------------------------------------------------
// Aggregated Behavior Analytics contracts aligned with:
//   - model Server (trackingId, behaviorLastSeenAt)
//   - model BehaviorDailyStat / BehaviorPageStat /
//     BehaviorTransitionStat / BehaviorClickStat / BehaviorIngestBatch
//   - model Policy (behavior* settings)
//
// Privacy rule: Only aggregated behavioral counters and safe page paths
// (no query strings, fragments, passwords, form values, or PII) are
// accepted.
// ==================================================================

import { z } from "zod";

// ==================================================================
// 1) Explicit Limits & Constants
// ==================================================================

export const BEHAVIOR_TRACKING_ID_MIN_LENGTH = 1;
export const BEHAVIOR_TRACKING_ID_MAX_LENGTH = 64;

export const BEHAVIOR_IDEMPOTENCY_KEY_MIN_LENGTH = 1;
export const BEHAVIOR_IDEMPOTENCY_KEY_MAX_LENGTH = 128;

export const BEHAVIOR_MAX_PAGES_PER_BATCH = 200;
export const BEHAVIOR_MAX_TRANSITIONS_PER_BATCH = 500;
export const BEHAVIOR_MAX_CLICKS_PER_BATCH = 500;

export const BEHAVIOR_MAX_PATH_LENGTH = 512;
export const BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH = 200;

export const BEHAVIOR_MAX_COUNTER_VALUE = 1_000_000;
export const BEHAVIOR_MAX_SINGLE_DWELL_MS = 86_400_000; // 24 hours
export const BEHAVIOR_MAX_DWELL_MS_PER_BATCH = 10_000_000_000;
export const BEHAVIOR_MAX_SESSION_DURATION_MS_PER_BATCH = 10_000_000_000;
export const BEHAVIOR_MAX_SCROLL_DEPTH = 100;

export const BEHAVIOR_MAX_DATE_RANGE_DAYS = 90;
export const BEHAVIOR_DEFAULT_RANGE_DAYS = 30;
export const BEHAVIOR_DEFAULT_LIMIT = 20;
export const BEHAVIOR_MAX_LIMIT = 100;

export const BEHAVIOR_SORT_FIELDS = [
  "pageViews",
  "avgDwellMs",
  "maxDwellMs",
  "exitCount",
  "exitRate",
  "avgScrollDepth",
  "longPauseCount",
  "clickCount",
  "rageClickCount",
  "transitionCount",
  "day",
] as const;

export const BEHAVIOR_SORT_ORDERS = ["asc", "desc"] as const;

// ==================================================================
// 2) Date / Path / Primitive Helpers
// ==================================================================

const MS_PER_DAY = 86_400_000;
const CALENDAR_DAY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_PREFIX_REGEX = /^\d{4}-\d{2}-\d{2}T/;
const TRACKING_ID_REGEX = /^[A-Za-z0-9_-]+$/;
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]+$/;
// Literal path starting with /, no whitespace, no query string (?) or fragment (#)
const SAFE_PATH_REGEX = /^\/[^\s?#]*$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

/**
 * Parses a strict YYYY-MM-DD calendar day into UTC midnight Date.
 * Returns null for invalid calendar dates (e.g. 2026-02-30).
 */
export function parseCalendarDay(raw: string): Date | null {
  if (!CALENDAR_DAY_REGEX.test(raw)) return null;
  const [year, month, day] = raw.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Parses either YYYY-MM-DD or an ISO-8601 datetime string into a UTC calendar day.
 */
export function parseQueryDay(raw: string): Date | null {
  const trimmed = raw.trim();
  if (CALENDAR_DAY_REGEX.test(trimmed)) {
    return parseCalendarDay(trimmed);
  }
  if (!ISO_DATETIME_PREFIX_REGEX.test(trimmed)) {
    return null;
  }
  const datePart = trimmed.slice(0, 10);
  const dayCheck = parseCalendarDay(datePart);
  if (!dayCheck) return null;

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;

  return new Date(
    Date.UTC(
      parsed.getUTCFullYear(),
      parsed.getUTCMonth(),
      parsed.getUTCDate(),
    ),
  );
}

export function toUtcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function resolveBehaviorDateRange(
  startDate?: Date,
  endDate?: Date,
  now: Date = new Date(),
): { startDay: Date; endDay: Date; days: number } {
  const todayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  const endDay = endDate ?? todayUtc;
  const startDay =
    startDate ??
    new Date(endDay.getTime() - (BEHAVIOR_DEFAULT_RANGE_DAYS - 1) * MS_PER_DAY);

  const diffDays = Math.round(
    (endDay.getTime() - startDay.getTime()) / MS_PER_DAY,
  );
  return {
    startDay,
    endDay,
    days: diffDays + 1,
  };
}

function nonNegIntField(name: string, max: number) {
  return z
    .number({ message: `${name} must be a number` })
    .int(`${name} must be an integer`)
    .min(0, `${name} cannot be negative`)
    .max(max, `${name} exceeds maximum allowed value (${max})`);
}

const trackingIdField = z
  .string({ message: "trackingId is required" })
  .trim()
  .min(BEHAVIOR_TRACKING_ID_MIN_LENGTH, "trackingId is required")
  .max(
    BEHAVIOR_TRACKING_ID_MAX_LENGTH,
    `trackingId cannot exceed ${BEHAVIOR_TRACKING_ID_MAX_LENGTH} characters`,
  )
  .regex(TRACKING_ID_REGEX, "trackingId contains invalid characters");

const idempotencyKeyField = z
  .string({ message: "idempotencyKey is required" })
  .trim()
  .min(BEHAVIOR_IDEMPOTENCY_KEY_MIN_LENGTH, "idempotencyKey is required")
  .max(
    BEHAVIOR_IDEMPOTENCY_KEY_MAX_LENGTH,
    `idempotencyKey cannot exceed ${BEHAVIOR_IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
  )
  .regex(IDEMPOTENCY_KEY_REGEX, "idempotencyKey contains invalid characters");

const calendarDayField = z
  .string({ message: "day is required" })
  .trim()
  .refine((val) => parseCalendarDay(val) !== null, {
    message: "day must be a valid YYYY-MM-DD calendar date",
  });

const pathField = z
  .string({ message: "path is required" })
  .trim()
  .min(1, "path cannot be empty")
  .max(
    BEHAVIOR_MAX_PATH_LENGTH,
    `path cannot exceed ${BEHAVIOR_MAX_PATH_LENGTH} characters`,
  )
  .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
    message: "path cannot contain control characters",
  })
  .regex(
    SAFE_PATH_REGEX,
    "path must start with / and must not contain whitespace, query strings, or fragments",
  );

const elementLabelField = z
  .string({ message: "elementLabel is required" })
  .trim()
  .min(1, "elementLabel cannot be empty")
  .max(
    BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH,
    `elementLabel cannot exceed ${BEHAVIOR_MAX_ELEMENT_LABEL_LENGTH} characters`,
  )
  .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
    message: "elementLabel cannot contain control characters",
  });

// ==================================================================
// 3) Ingestion Batch Schema (Gateway -> Backend)
// ==================================================================

export const behaviorDailyBatchInputSchema = z
  .object({
    visitCount: nonNegIntField(
      "visitCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    pageViewCount: nonNegIntField(
      "pageViewCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    uniqueVisitorCount: nonNegIntField(
      "uniqueVisitorCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    totalSessionDurationMs: nonNegIntField(
      "totalSessionDurationMs",
      BEHAVIOR_MAX_SESSION_DURATION_MS_PER_BATCH,
    ).default(0),
    sessionDurationCount: nonNegIntField(
      "sessionDurationCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    bounceCount: nonNegIntField(
      "bounceCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    returningVisitCount: nonNegIntField(
      "returningVisitCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
  })
  .strict()
  .refine(
    (d) => !(d.totalSessionDurationMs > 0 && d.sessionDurationCount === 0),
    {
      message:
        "sessionDurationCount must be greater than 0 when totalSessionDurationMs is positive",
      path: ["sessionDurationCount"],
    },
  );

export const behaviorPageBatchItemSchema = z
  .object({
    path: pathField,
    pageViews: nonNegIntField("pageViews", BEHAVIOR_MAX_COUNTER_VALUE).default(
      0,
    ),
    totalDwellMs: nonNegIntField(
      "totalDwellMs",
      BEHAVIOR_MAX_DWELL_MS_PER_BATCH,
    ).default(0),
    maxDwellMs: nonNegIntField(
      "maxDwellMs",
      BEHAVIOR_MAX_SINGLE_DWELL_MS,
    ).default(0),
    entryCount: nonNegIntField(
      "entryCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    exitCount: nonNegIntField("exitCount", BEHAVIOR_MAX_COUNTER_VALUE).default(
      0,
    ),
    totalScrollDepth: z
      .number({ message: "totalScrollDepth must be a number" })
      .finite("totalScrollDepth must be finite")
      .min(0, "totalScrollDepth cannot be negative")
      .max(
        BEHAVIOR_MAX_COUNTER_VALUE * BEHAVIOR_MAX_SCROLL_DEPTH,
        "totalScrollDepth exceeds maximum allowed value",
      )
      .default(0),
    scrollSampleCount: nonNegIntField(
      "scrollSampleCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
    longPauseCount: nonNegIntField(
      "longPauseCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
  })
  .strict()
  .refine((p) => !(p.totalScrollDepth > 0 && p.scrollSampleCount === 0), {
    message:
      "scrollSampleCount must be greater than 0 when totalScrollDepth is positive",
    path: ["scrollSampleCount"],
  })
  .refine(
    (p) =>
      p.totalScrollDepth <= p.scrollSampleCount * BEHAVIOR_MAX_SCROLL_DEPTH,
    {
      message: "totalScrollDepth cannot exceed scrollSampleCount * 100",
      path: ["totalScrollDepth"],
    },
  );

export const behaviorTransitionBatchItemSchema = z
  .object({
    sourcePath: pathField,
    destinationPath: pathField,
    transitionCount: z
      .number({ message: "transitionCount must be a number" })
      .int("transitionCount must be an integer")
      .min(1, "transitionCount must be at least 1")
      .max(
        BEHAVIOR_MAX_COUNTER_VALUE,
        `transitionCount exceeds maximum allowed value (${BEHAVIOR_MAX_COUNTER_VALUE})`,
      ),
  })
  .strict();

export const behaviorClickBatchItemSchema = z
  .object({
    path: pathField,
    elementLabel: elementLabelField,
    clickCount: nonNegIntField("clickCount", BEHAVIOR_MAX_COUNTER_VALUE),
    rageClickCount: nonNegIntField(
      "rageClickCount",
      BEHAVIOR_MAX_COUNTER_VALUE,
    ).default(0),
  })
  .strict();

export const behaviorIngestBatchSchema = z
  .object({
    trackingId: trackingIdField,
    idempotencyKey: idempotencyKeyField,
    day: calendarDayField,
    daily: behaviorDailyBatchInputSchema.optional(),
    pages: z
      .array(behaviorPageBatchItemSchema)
      .max(
        BEHAVIOR_MAX_PAGES_PER_BATCH,
        `pages cannot exceed ${BEHAVIOR_MAX_PAGES_PER_BATCH} entries per batch`,
      )
      .default([]),
    transitions: z
      .array(behaviorTransitionBatchItemSchema)
      .max(
        BEHAVIOR_MAX_TRANSITIONS_PER_BATCH,
        `transitions cannot exceed ${BEHAVIOR_MAX_TRANSITIONS_PER_BATCH} entries per batch`,
      )
      .default([]),
    clicks: z
      .array(behaviorClickBatchItemSchema)
      .max(
        BEHAVIOR_MAX_CLICKS_PER_BATCH,
        `clicks cannot exceed ${BEHAVIOR_MAX_CLICKS_PER_BATCH} entries per batch`,
      )
      .default([]),
  })
  .strict()
  .refine(
    (batch) =>
      batch.daily !== undefined ||
      batch.pages.length > 0 ||
      batch.transitions.length > 0 ||
      batch.clicks.length > 0,
    {
      message:
        "Batch must include daily metrics or at least one page, transition, or click entry",
    },
  );

// ==================================================================
// 4) Dashboard Query & Params Schemas
// ==================================================================

export const behaviorServerParamsSchema = z
  .object({
    serverId: z
      .string({ message: "serverId is required" })
      .uuid("serverId must be a valid UUID"),
  })
  .strict();

const queryLimitField = z
  .union([z.string(), z.number()])
  .optional()
  .default(BEHAVIOR_DEFAULT_LIMIT)
  .transform((val) => Number(val))
  .pipe(
    z
      .number({ message: "limit must be a number" })
      .int("limit must be an integer")
      .min(1, "limit must be at least 1")
      .max(BEHAVIOR_MAX_LIMIT, `limit cannot exceed ${BEHAVIOR_MAX_LIMIT}`),
  );

const queryDateField = (name: string) =>
  z
    .string()
    .trim()
    .min(1, `${name} cannot be empty`)
    .refine((val) => parseQueryDay(val) !== null, {
      message: `${name} must be a valid YYYY-MM-DD or ISO-8601 date`,
    })
    .optional();

export const behaviorAnalyticsQuerySchema = z
  .object({
    serverId: z.string().uuid("serverId must be a valid UUID").optional(),
    startDate: queryDateField("startDate"),
    endDate: queryDateField("endDate"),
    path: z
      .string()
      .trim()
      .min(1, "path filter cannot be empty")
      .max(
        BEHAVIOR_MAX_PATH_LENGTH,
        `path filter cannot exceed ${BEHAVIOR_MAX_PATH_LENGTH} characters`,
      )
      .refine((val) => !CONTROL_CHAR_REGEX.test(val), {
        message: "path filter cannot contain control characters",
      })
      .optional(),
    limit: queryLimitField,
    sortBy: z.enum(BEHAVIOR_SORT_FIELDS).default("pageViews"),
    sortOrder: z.enum(BEHAVIOR_SORT_ORDERS).default("desc"),
  })
  .strict()
  .superRefine((data, ctx) => {
    const start = data.startDate ? parseQueryDay(data.startDate) : undefined;
    const end = data.endDate ? parseQueryDay(data.endDate) : undefined;

    if (data.startDate && !start) {
      ctx.addIssue({
        code: "custom",
        message: "startDate is invalid",
        path: ["startDate"],
      });
      return;
    }
    if (data.endDate && !end) {
      ctx.addIssue({
        code: "custom",
        message: "endDate is invalid",
        path: ["endDate"],
      });
      return;
    }

    const range = resolveBehaviorDateRange(
      start ?? undefined,
      end ?? undefined,
    );

    if (range.startDay.getTime() > range.endDay.getTime()) {
      ctx.addIssue({
        code: "custom",
        message: "startDate cannot be after endDate",
        path: ["startDate"],
      });
      return;
    }

    const diffDays = Math.round(
      (range.endDay.getTime() - range.startDay.getTime()) / MS_PER_DAY,
    );
    if (diffDays > BEHAVIOR_MAX_DATE_RANGE_DAYS) {
      ctx.addIssue({
        code: "custom",
        message: `Date range cannot exceed ${BEHAVIOR_MAX_DATE_RANGE_DAYS} days`,
        path: ["startDate"],
      });
    }
  });

// ==================================================================
// 5) Exported Types
// ==================================================================

export type BehaviorSortField = (typeof BEHAVIOR_SORT_FIELDS)[number];
export type BehaviorSortOrder = (typeof BEHAVIOR_SORT_ORDERS)[number];

export type BehaviorDailyBatchInput = z.infer<
  typeof behaviorDailyBatchInputSchema
>;
export type BehaviorPageBatchItemInput = z.infer<
  typeof behaviorPageBatchItemSchema
>;
export type BehaviorTransitionBatchItemInput = z.infer<
  typeof behaviorTransitionBatchItemSchema
>;
export type BehaviorClickBatchItemInput = z.infer<
  typeof behaviorClickBatchItemSchema
>;
export type BehaviorIngestBatchInput = z.infer<
  typeof behaviorIngestBatchSchema
>;

export type BehaviorServerParams = z.infer<typeof behaviorServerParamsSchema>;
export type BehaviorAnalyticsQuery = z.infer<
  typeof behaviorAnalyticsQuerySchema
>;
