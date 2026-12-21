/**
 * src/heartbeat/payload.ts
 * ==================================================================
 * بناء جسم نبضة الـ Agent ليطابق عقد Backend:
 *   POST /internal/agent/heartbeat
 *
 * يجمع:
 *   - هوية الجهاز / الإصدار
 *   - مواصفات عتاد (CPU/RAM/Disk) عند توفرها
 *   - استخدام حي (حمل السيرفر)
 *   - شبكة (معدل bytes/s)
 *   - صحة الأصل المحلي
 *   - حالة نفق WireGuard
 *   - تقدير سعة حذر suggestedMaxRps
 *
 * لا يرسل التوكن داخل الـ body (التوكن في الهيدر فقط)
 * ==================================================================
 */

import type { AgentIdentity } from "../identity.js";
import { identityForPayload } from "../identity.js";
import { agentVersionField } from "../version.js";

// ------------------------------------------------------------------
// أنواع الإدخال (من باقي موديولات الـ Agent)
// ------------------------------------------------------------------

/** مواصفات شبه ثابتة — تُحدَّث قليلًا */
export type HardwareSnapshot = {
  cpuModel?: string | null;
  cpuCores?: number | null;
  /** MHz أساسي أو متوسط إن وُجد */
  cpuSpeedMHz?: number | null;
  memTotalBytes?: number | null;
  diskTotalBytes?: number | null;
  /** نقطة التركيب المقاسة، مثل / */
  diskMount?: string | null;
};

/** استخدام حي للجهاز */
export type UtilizationSnapshot = {
  cpuPercent?: number | null;
  ramPercent?: number | null;
  ramUsedBytes?: number | null;
  ramAvailableBytes?: number | null;
  diskPercent?: number | null;
  diskUsedBytes?: number | null;
  loadAvg1m?: number | null;
  loadAvg5m?: number | null;
  loadAvg15m?: number | null;
};

/** معدل شبكة بين نبضتين */
export type TrafficSnapshot = {
  netTxBytesPs?: number | null;
  netRxBytesPs?: number | null;
  /** اسم الواجهة إن عُرف */
  netInterface?: string | null;
};

/** فحص الأصل المحلي */
export type OriginSnapshot = {
  originOk?: boolean | null;
  originLatMs?: number | null;
  originStatusCode?: number | null;
  originError?: string | null;
};

/** حالة WireGuard / النفق */
export type TunnelSnapshot = {
  tunnelUp?: boolean | null;
  lastHandshakeAgeSec?: number | null;
  tunnelTxBytes?: number | string | null;
  tunnelRxBytes?: number | string | null;
  /** اسم الواجهة wg0 */
  tunnelInterface?: string | null;
};

export type BuildHeartbeatInput = {
  identity: AgentIdentity;
  /** وقت بناء النبضة — افتراضي الآن */
  at?: Date;
  hardware?: HardwareSnapshot | null;
  utilization?: UtilizationSnapshot | null;
  traffic?: TrafficSnapshot | null;
  origin?: OriginSnapshot | null;
  tunnel?: TunnelSnapshot | null;
  /** من capacity/estimator */
  suggestedMaxRps?: number | null;
  /**
   * حقول إضافية خاصة بالباك دون كسر الأنواع
   * (تجنّب التضارب مع المفاتيح المعروفة)
   */
  extra?: Record<string, unknown> | null;
};

/**
 * الشكل النهائي المرسل JSON
 * الحقول الاختيارية تُحذف إن كانت null/undefined حسب الخيار
 */
export type HeartbeatPayload = {
  // meta
  sentAt: string;
  agentVersion: string;
  hostname: string;
  os: string;
  arch: string;
  cpuCount?: number;
  serverId?: string;

  // hardware (optional block flattened — شائع في schemas بسيطة)
  cpuModel?: string;
  cpuCores?: number;
  cpuSpeedMHz?: number;
  memTotalBytes?: number | string;
  diskTotalBytes?: number | string;
  diskMount?: string;

  // utilization
  cpuPercent?: number;
  ramPercent?: number;
  ramUsedBytes?: number | string;
  ramAvailableBytes?: number | string;
  diskPercent?: number;
  diskUsedBytes?: number | string;
  loadAvg1m?: number;
  loadAvg5m?: number;
  loadAvg15m?: number;

  // traffic
  netTxBytesPs?: number;
  netRxBytesPs?: number;
  netInterface?: string;

  // origin
  originOk?: boolean;
  originLatMs?: number;
  originStatusCode?: number;
  originError?: string;

  // tunnel
  tunnelUp?: boolean;
  lastHandshakeAgeSec?: number;
  tunnelTxBytes?: number | string;
  tunnelRxBytes?: number | string;
  tunnelInterface?: string;

  // capacity
  suggestedMaxRps?: number;
} & Record<string, unknown>;

export type BuildHeartbeatOptions = {
  /**
   * إن true (افتراضي): لا تُرسل مفاتيح قيمتها null/undefined
   * أنظف للـ Zod .strict() أحيانًا
   */
  omitNullish?: boolean;
  /**
   * الأرقام الكبيرة جدًا تتحول string لتجنّب فقدان دقة JSON
   * (مفيد لـ tunnel bytes / memTotal على أنظمة كبيرة)
   */
  bigNumbersAsString?: boolean;
  /** حد أقصى لـ suggestedMaxRps بعد التقريب */
  maxSuggestedRps?: number;
};

const DEFAULT_OPTS: Required<BuildHeartbeatOptions> = {
  omitNullish: true,
  bigNumbersAsString: true,
  maxSuggestedRps: 1_000_000,
};

// ------------------------------------------------------------------
// Helpers — clamp / normalize
// ------------------------------------------------------------------

function clampPercent(n: number | null | undefined): number | undefined {
  if (n === null || n === undefined) return undefined;
  if (!Number.isFinite(n)) return undefined;
  const v = Math.round(n * 100) / 100;
  return Math.min(100, Math.max(0, v));
}

function finiteNumber(n: number | null | undefined): number | undefined {
  if (n === null || n === undefined) return undefined;
  if (!Number.isFinite(n)) return undefined;
  return n;
}

function nonNegInt(n: number | null | undefined): number | undefined {
  const v = finiteNumber(n);
  if (v === undefined) return undefined;
  return Math.max(0, Math.round(v));
}

function nonNegNumber(n: number | null | undefined): number | undefined {
  const v = finiteNumber(n);
  if (v === undefined) return undefined;
  return Math.max(0, v);
}

/** JSON-safe integer-ish: number أو string إن تجاوز SAFE_INTEGER */
function quantizeBytes(
  n: number | string | null | undefined,
  asString: boolean,
): number | string | undefined {
  if (n === null || n === undefined) return undefined;
  if (typeof n === "string") {
    const t = n.trim();
    if (!t || !/^\d+$/.test(t)) return undefined;
    return asString ? t : Number(t);
  }
  if (!Number.isFinite(n) || n < 0) return undefined;
  const rounded = Math.floor(n);
  if (asString && rounded > Number.MAX_SAFE_INTEGER) {
    return String(rounded);
  }
  if (asString && rounded > 1e15) {
    return String(rounded);
  }
  return rounded;
}

function cleanString(
  s: string | null | undefined,
  maxLen = 256,
): string | undefined {
  if (s === null || s === undefined) return undefined;
  const t = s.trim();
  if (!t) return undefined;
  return t.length > maxLen ? t.slice(0, maxLen) : t;
}

function clampSuggestedRps(
  n: number | null | undefined,
  max: number,
): number | undefined {
  const v = finiteNumber(n);
  if (v === undefined) return undefined;
  const r = Math.round(Math.max(0, v));
  return Math.min(max, r);
}

function put(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
  omitNullish: boolean,
): void {
  if (omitNullish && (value === null || value === undefined)) return;
  if (value === undefined) return;
  out[key] = value;
}

// ------------------------------------------------------------------
// Builder
// ------------------------------------------------------------------

/**
 * يبني payload جاهز لـ JSON.stringify وإرساله في POST
 */
export function buildHeartbeatPayload(
  input: BuildHeartbeatInput,
  options: BuildHeartbeatOptions = {},
): HeartbeatPayload {
  const opts = { ...DEFAULT_OPTS, ...options };
  const at = input.at ?? new Date();
  const idPayload = identityForPayload(input.identity);

  const out: Record<string, unknown> = {};

  // —— meta / identity ——
  put(out, "sentAt", at.toISOString(), opts.omitNullish);
  put(
    out,
    "agentVersion",
    cleanString(input.identity.agentVersion) || agentVersionField(),
    opts.omitNullish,
  );
  put(
    out,
    "hostname",
    cleanString(String(idPayload.hostname ?? "")),
    opts.omitNullish,
  );
  put(out, "os", cleanString(String(idPayload.os ?? "")), opts.omitNullish);
  put(out, "arch", cleanString(String(idPayload.arch ?? "")), opts.omitNullish);
  put(out, "cpuCount", nonNegInt(input.identity.cpuCount), opts.omitNullish);
  if (idPayload.serverId) {
    put(
      out,
      "serverId",
      cleanString(String(idPayload.serverId)),
      opts.omitNullish,
    );
  }

  // —— hardware ——
  const hw = input.hardware;
  if (hw) {
    put(
      out,
      "cpuModel",
      cleanString(hw.cpuModel ?? undefined, 128),
      opts.omitNullish,
    );
    put(out, "cpuCores", nonNegInt(hw.cpuCores ?? undefined), opts.omitNullish);
    put(
      out,
      "cpuSpeedMHz",
      nonNegNumber(hw.cpuSpeedMHz ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "memTotalBytes",
      quantizeBytes(hw.memTotalBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "diskTotalBytes",
      quantizeBytes(hw.diskTotalBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "diskMount",
      cleanString(hw.diskMount ?? undefined, 64),
      opts.omitNullish,
    );
  }

  // —— utilization (حمل السيرفر الحالي) ——
  const u = input.utilization;
  if (u) {
    put(out, "cpuPercent", clampPercent(u.cpuPercent), opts.omitNullish);
    put(out, "ramPercent", clampPercent(u.ramPercent), opts.omitNullish);
    put(
      out,
      "ramUsedBytes",
      quantizeBytes(u.ramUsedBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "ramAvailableBytes",
      quantizeBytes(u.ramAvailableBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(out, "diskPercent", clampPercent(u.diskPercent), opts.omitNullish);
    put(
      out,
      "diskUsedBytes",
      quantizeBytes(u.diskUsedBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "loadAvg1m",
      finiteNumber(u.loadAvg1m ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "loadAvg5m",
      finiteNumber(u.loadAvg5m ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "loadAvg15m",
      finiteNumber(u.loadAvg15m ?? undefined),
      opts.omitNullish,
    );
  }

  // —— traffic rates ——
  const tr = input.traffic;
  if (tr) {
    put(out, "netTxBytesPs", nonNegNumber(tr.netTxBytesPs), opts.omitNullish);
    put(out, "netRxBytesPs", nonNegNumber(tr.netRxBytesPs), opts.omitNullish);
    put(
      out,
      "netInterface",
      cleanString(tr.netInterface ?? undefined, 32),
      opts.omitNullish,
    );
  }

  // —— origin health ——
  const or = input.origin;
  if (or) {
    if (or.originOk !== null && or.originOk !== undefined) {
      put(out, "originOk", Boolean(or.originOk), opts.omitNullish);
    }
    put(
      out,
      "originLatMs",
      nonNegInt(or.originLatMs ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "originStatusCode",
      nonNegInt(or.originStatusCode ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "originError",
      cleanString(or.originError ?? undefined, 200),
      opts.omitNullish,
    );
  }

  // —— tunnel / WireGuard ——
  const tn = input.tunnel;
  if (tn) {
    if (tn.tunnelUp !== null && tn.tunnelUp !== undefined) {
      put(out, "tunnelUp", Boolean(tn.tunnelUp), opts.omitNullish);
    }
    put(
      out,
      "lastHandshakeAgeSec",
      nonNegInt(tn.lastHandshakeAgeSec ?? undefined),
      opts.omitNullish,
    );
    put(
      out,
      "tunnelTxBytes",
      quantizeBytes(tn.tunnelTxBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "tunnelRxBytes",
      quantizeBytes(tn.tunnelRxBytes ?? undefined, opts.bigNumbersAsString),
      opts.omitNullish,
    );
    put(
      out,
      "tunnelInterface",
      cleanString(tn.tunnelInterface ?? undefined, 16),
      opts.omitNullish,
    );
  }

  // —— capacity ——
  put(
    out,
    "suggestedMaxRps",
    clampSuggestedRps(input.suggestedMaxRps, opts.maxSuggestedRps),
    opts.omitNullish,
  );

  // —— extra (مفاتيح غير متعارضة) ——
  if (input.extra) {
    const reserved = new Set(Object.keys(out));
    for (const [k, v] of Object.entries(input.extra)) {
      if (reserved.has(k)) continue;
      if (opts.omitNullish && (v === null || v === undefined)) continue;
      out[k] = v;
    }
  }

  return out as HeartbeatPayload;
}

/**
 * نبضة minimal للاختبار قبل اكتمال metrics/tunnel
 * tunnelUp: false + أصفار منطقية حسب ما تمرّر
 */
export function buildMinimalHeartbeatPayload(
  identity: AgentIdentity,
  overrides: Partial<BuildHeartbeatInput> = {},
): HeartbeatPayload {
  return buildHeartbeatPayload({
    utilization: {
      cpuPercent: 0,
      ramPercent: 0,
      diskPercent: 0,
      loadAvg1m: 0,
      ...(overrides.utilization || {}),
    },
    tunnel: {
      tunnelUp: false,
      ...(overrides.tunnel || {}),
    },
    origin: {
      originOk: false,
      ...(overrides.origin || {}),
    },
    ...overrides,
    identity,
  });
}

/**
 * تحقق خفيف قبل الإرسال (مش بديل عن Zod الباك)
 */
export function assertHeartbeatPayload(payload: HeartbeatPayload): void {
  if (!payload.agentVersion) {
    throw new Error("heartbeat payload: agentVersion missing");
  }
  if (!payload.hostname) {
    throw new Error("heartbeat payload: hostname missing");
  }
  if (payload.cpuPercent !== undefined) {
    if (payload.cpuPercent < 0 || payload.cpuPercent > 100) {
      throw new Error("heartbeat payload: cpuPercent out of range");
    }
  }
}

export default {
  buildHeartbeatPayload,
  buildMinimalHeartbeatPayload,
  assertHeartbeatPayload,
};
