/**
 * src/tunnel/provision.ts
 * ==================================================================
 * تجهيز نفق WireGuard للـ Agent عند أول إقلاع (provisioning)
 *
 * التسلسل:
 *   1) هوية محلية: مفتاح خاص/عام في FALVEX_DATA_DIR (ملف tunnel.key بصلاحية 600)
 *   2) لو فيه conf سليم ومطابق للهوية → إعادة استخدام من غير أي طلب للباك
 *   3) لو ناقص → POST /internal/agent/tunnel/register بالمفتاح العام فقط
 *   4) بناء conf من رد الباك بعد التحقق من كل قيمة (buildConfig)
 *   5) كتابة ذرية بصلاحيات 600 (writeConfigFile)
 *   6) رفع الواجهة عبر wireguard.ts (من غير تكرار منطق الأوامر)
 *
 * قاعدة أمان صارمة: المفتاح الخاص يتولّد محلياً ولا يغادر الجهاز أبداً —
 * لا في الطلبات، ولا في اللوج، ولا في رسائل الأخطاء، ولا في النتيجة المرجعة.
 *
 * المستهلك المتوقع: src/index.ts (لاحقاً) — الدالة مستقلة وقابلة للاختبار.
 * ==================================================================
 */

import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isIPv4 } from "node:net";
import path from "node:path";
import { defaultDataDir, type AgentConfig } from "../config.js";
import {
  buildAuthHeaders,
  buildIdentity,
  type AgentIdentity,
} from "../identity.js";
import { createLogger, type LogFields, type Logger } from "../logger.js";
import { DEFAULT_WG_INTERFACE, resolveTunnelConfig } from "./types.js";
import {
  buildConfig,
  createWireGuardController,
  derivePublicKey,
  generateKeyPair,
  redactSecrets,
  validateConfigText,
  writeConfigFile,
  type WireGuardActionResult,
  type WireGuardController,
  type WireGuardLogger,
  type WireGuardOptions,
} from "./wireguard.js";

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type ProvisionErrorCode =
  | "CONFIG_MISSING"
  | "IDENTITY_INVALID"
  | "FS_ERROR"
  | "BACKEND_AUTH"
  | "BACKEND_RATE_LIMITED"
  | "BACKEND_REJECTED"
  | "BACKEND_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "WG_START_FAILED"
  | "ABORTED"
  | "UNKNOWN";

/** نتيجة التجهيز — لا تحتوي أبداً على المفتاح الخاص */
export type ProvisionResult = {
  ok: boolean;
  /** true = هوية موجودة أُعيد استخدامها (لم يُولَّد مفتاح جديد) */
  reusedIdentity: boolean;
  /** true = تم إرسال طلب تسجيل للباك في هذه المحاولة */
  registered: boolean;
  /** مسار ملف الـ conf داخل FALVEX_DATA_DIR */
  configPath: string | null;
  /** المفتاح العام فقط (آمن للإرسال/اللوج) */
  publicKey: string | null;
  /** عنوان النفق المخصص للـ Agent (IPv4 مجرد) */
  tunnelIp: string | null;
  hubEndpoint: string | null;
  /** نتيجة رفع الواجهة من wireguard.ts إن وصلت المرحلة دي */
  up: WireGuardActionResult | null;
  errorCode: ProvisionErrorCode | null;
  message: string;
  durationMs: number;
  at: string;
};

export type ProvisionOptions = {
  config: AgentConfig;
  /** هوية الجهاز لهيدرز الطلب — تُبنى تلقائياً لو غايبة */
  identity?: AgentIdentity;
  logger?: Logger;
  /** تجاوز FALVEX_DATA_DIR (للاختبار) */
  dataDir?: string;
  /** يُمرَّر لـ wireguard.ts: لا ينفّذ أوامر النظام (التسجيل والكتابة يتمّان عادي) */
  dryRun?: boolean;
  wireguard?: Omit<WireGuardOptions, "dryRun" | "logger">;
  /** حقن متحكم بديل للاختبار — الافتراضي من wireguard.ts */
  controller?: Pick<WireGuardController, "up">;
  /** حقن fetch للاختبار */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** محاولات إضافية لأخطاء الشبكة/5xx/429 فقط (افتراضي 2) */
  retries?: number;
  retryDelayMs?: number;
  /** تخطي رفع الواجهة داخل provisionTunnel (عند استدعائها من TunnelManager.ensureUp) */
  skipUp?: boolean;
};

/** يطابق عقد الباك: tunnelRegisterResponseSchema في agents.schema.ts */
type TunnelRegisterData = {
  hubPublicKey: string;
  hubEndpoint: string;
  agentTunnelIp: string;
  hubTunnelIp: string;
};

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

const REGISTER_PATH = "/internal/agent/tunnel/register";
const KEY_FILENAME = "tunnel.key";
const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const IFACE_RE = /^[A-Za-z0-9_=+.-]{1,15}$/;
const ENDPOINT_RE = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/;
const MAX_ERROR_BODY_CHARS = 500;

/** طلبات متطابقة متزامنة على نفس الـ conf تتشارك نفس الوعد */
const inflight = new Map<string, Promise<ProvisionResult>>();

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------

const nowIso = (): string => new Date().toISOString();
const errMsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const t = setTimeout(resolve, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { name?: string }).name === "AbortError"
  );
}

function toWireGuardLogger(log: Logger): WireGuardLogger {
  const toFields = (meta: unknown): LogFields | undefined => {
    if (meta === undefined || meta === null) return undefined;
    if (typeof meta === "object" && !Array.isArray(meta))
      return meta as LogFields;
    return { detail: redactSecrets(String(meta)) };
  };
  return {
    debug: (msg, meta) => log.debug(redactSecrets(msg), toFields(meta)),
    info: (msg, meta) => log.info(redactSecrets(msg), toFields(meta)),
    warn: (msg, meta) => log.warn(redactSecrets(msg), toFields(meta)),
    error: (msg, meta) => log.error(redactSecrets(msg), toFields(meta)),
  };
}

async function readTextOrNull(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function extractPrivateKey(confText: string): string | null {
  const m = /^\s*PrivateKey\s*=\s*(\S+)\s*$/im.exec(confText);
  return m && KEY_RE.test(m[1]) ? m[1] : null;
}

function endpointPort(endpoint: string): number | null {
  const m = ENDPOINT_RE.exec(endpoint);
  if (!m) return null;
  const port = Number(m[1]);
  return port >= 1 && port <= 65535 ? port : null;
}

// ------------------------------------------------------------------
// Identity persistence (create-only, atomic, 0600)
// ------------------------------------------------------------------

type IdentityState =
  | { status: "ok"; privateKey: string }
  | { status: "missing" }
  | { status: "invalid" };

async function readIdentity(keyPath: string): Promise<IdentityState> {
  const text = await readTextOrNull(keyPath);
  if (text === null) return { status: "missing" };
  const key = text.trim();
  return KEY_RE.test(key)
    ? { status: "ok", privateKey: key }
    : { status: "invalid" };
}

/**
 * إنشاء ملف المفتاح مرة واحدة فقط: كتابة ذرية (tmp ثم rename) بصلاحية 600،
 * ولو الملف ظهر في نفس اللحظة (سباق) نقرأ الموجود ولا نستبدله أبداً.
 */
async function createIdentityFile(
  keyPath: string,
  privateKey: string,
): Promise<void> {
  const tmp = `${keyPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, `${privateKey}\n`, { mode: 0o600, flag: "wx" });
    try {
      await rename(tmp, keyPath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // ويندوز: rename فوق ملف موجود يفشل — الملف الموجود هو الهوية الفعلية
      if (code === "EEXIST" || code === "EPERM" || code === "ENOTEMPTY") {
        await unlink(tmp).catch(() => undefined);
        const existing = await readIdentity(keyPath);
        if (existing.status === "ok") return;
        throw new Error(
          "identity file appeared concurrently but is not readable/valid",
        );
      }
      throw e;
    }
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

async function fixKeyPermissions(keyPath: string, log: Logger): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const st = await stat(keyPath);
    if ((st.mode & 0o077) !== 0) {
      await chmod(keyPath, 0o600);
      log.warn("identity file permissions were too open — fixed to 600", {
        path: keyPath,
      });
    }
  } catch {
    // best effort — الـ up هيحاول يصلّح صلاحيات الـ conf لاحقاً
  }
}

// ------------------------------------------------------------------
// Backend registration (public key ONLY)
// ------------------------------------------------------------------

type RegisterAttempt =
  | { ok: true; data: TunnelRegisterData }
  | {
      ok: false;
      errorCode: ProvisionErrorCode;
      message: string;
      retryable: boolean;
      retryAfterSec?: number;
    };

/** تحقق صارم من رد الباك — لا نثق بأي قيمة قبل الفحص */
function parseRegisterData(body: unknown): TunnelRegisterData | null {
  if (!body || typeof body !== "object") return null;
  const outer = body as { success?: unknown; data?: unknown };
  if (outer.success !== true || !outer.data || typeof outer.data !== "object")
    return null;
  const d = outer.data as Record<string, unknown>;
  if (typeof d.hubPublicKey !== "string" || !KEY_RE.test(d.hubPublicKey))
    return null;
  if (typeof d.hubEndpoint !== "string" || endpointPort(d.hubEndpoint) === null)
    return null;
  if (typeof d.agentTunnelIp !== "string" || !isIPv4(d.agentTunnelIp))
    return null;
  if (typeof d.hubTunnelIp !== "string" || !isIPv4(d.hubTunnelIp)) return null;
  if (d.agentTunnelIp === d.hubTunnelIp) return null;
  return {
    hubPublicKey: d.hubPublicKey,
    hubEndpoint: d.hubEndpoint,
    agentTunnelIp: d.agentTunnelIp,
    hubTunnelIp: d.hubTunnelIp,
  };
}

async function getFetchDispatcher(
  tlsInsecure: boolean,
): Promise<unknown | undefined> {
  if (!tlsInsecure) return undefined;
  try {
    const undici = (await import("node:module").then((m) =>
      m.createRequire(import.meta.url)("undici"),
    )) as {
      Agent: new (opts: {
        connect: { rejectUnauthorized: boolean };
      }) => unknown;
    };
    return new undici.Agent({ connect: { rejectUnauthorized: false } });
  } catch {
    return undefined;
  }
}

async function registerOnce(opts: {
  url: string;
  headers: Record<string, string>;
  publicKey: string;
  timeoutMs: number;
  tlsInsecure: boolean;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<RegisterAttempt> {
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      return {
        ok: false,
        errorCode: "ABORTED",
        message: "provisioning aborted before send",
        retryable: false,
      };
    }
    opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);

  try {
    // الجسم يحتوي المفتاح العام فقط — عقد الباك strict ويرفض أي حقل إضافي
    const body = JSON.stringify({ publicKey: opts.publicKey });
    const init: RequestInit = {
      method: "POST",
      headers: opts.headers,
      body,
      signal: controller.signal,
    };
    if (opts.fetchImpl === fetch) {
      const dispatcher = await getFetchDispatcher(opts.tlsInsecure);
      if (dispatcher) Object.assign(init, { dispatcher });
    }

    const res = await opts.fetchImpl(opts.url, init);
    const text = await res.text().catch(() => "");

    if (!res.ok) {
      const safeBody = redactSecrets(text).slice(0, MAX_ERROR_BODY_CHARS);
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          errorCode: "BACKEND_AUTH",
          message: `tunnel register rejected: HTTP ${res.status} (invalid/forbidden agent token)`,
          retryable: false,
        };
      }
      if (res.status === 429) {
        const retryAfterSec =
          Number(res.headers.get("Retry-After")) || undefined;
        return {
          ok: false,
          errorCode: "BACKEND_RATE_LIMITED",
          message: "tunnel register rate limited (429)",
          retryable: true,
          retryAfterSec,
        };
      }
      if (res.status >= 500) {
        return {
          ok: false,
          errorCode: "BACKEND_UNAVAILABLE",
          message: `tunnel register HTTP ${res.status}: ${safeBody}`,
          retryable: true,
        };
      }
      return {
        ok: false,
        errorCode: "BACKEND_REJECTED",
        message: `tunnel register HTTP ${res.status}: ${safeBody}`,
        retryable: false,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const data = parseRegisterData(parsed);
    if (!data) {
      return {
        ok: false,
        errorCode: "INVALID_RESPONSE",
        message:
          "tunnel register response failed validation (expected success + hubPublicKey/hubEndpoint/agentTunnelIp/hubTunnelIp)",
        retryable: false,
      };
    }
    return { ok: true, data };
  } catch (err) {
    if (isAbortError(err)) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          errorCode: "ABORTED",
          message: "provisioning aborted",
          retryable: false,
        };
      }
      return {
        ok: false,
        errorCode: "BACKEND_UNAVAILABLE",
        message: `tunnel register timed out after ${opts.timeoutMs}ms`,
        retryable: true,
      };
    }
    return {
      ok: false,
      errorCode: "BACKEND_UNAVAILABLE",
      message: `tunnel register network error: ${redactSecrets(errMsg(err))}`,
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function registerWithRetries(opts: {
  config: AgentConfig;
  identity: AgentIdentity;
  publicKey: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  retries: number;
  retryDelayMs: number;
  log: Logger;
}): Promise<RegisterAttempt> {
  const url = `${opts.config.apiBaseUrl.replace(/\/+$/, "")}${REGISTER_PATH}`;
  const headers = buildAuthHeaders(
    opts.config.agentToken,
    opts.identity,
  ) as unknown as Record<string, string>;
  const timeoutMs = Math.max(2000, (opts.config.httpTimeoutSec || 15) * 1000);

  let last: RegisterAttempt = {
    ok: false,
    errorCode: "BACKEND_UNAVAILABLE",
    message: "tunnel register not attempted",
    retryable: false,
  };

  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    if (opts.signal?.aborted) {
      return {
        ok: false,
        errorCode: "ABORTED",
        message: "provisioning aborted",
        retryable: false,
      };
    }
    last = await registerOnce({
      url,
      headers,
      publicKey: opts.publicKey,
      timeoutMs,
      tlsInsecure: opts.config.tlsInsecure,
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
    });
    if (last.ok || !last.retryable || attempt === opts.retries) return last;

    const delayMs = last.retryAfterSec
      ? Math.min(30_000, Math.max(1000, last.retryAfterSec * 1000))
      : opts.retryDelayMs * (attempt + 1);
    opts.log.warn("tunnel register failed — retrying", {
      code: last.errorCode,
      attempt: attempt + 1,
      delayMs,
    });
    try {
      await sleep(delayMs, opts.signal);
    } catch {
      return {
        ok: false,
        errorCode: "ABORTED",
        message: "provisioning aborted during retry wait",
        retryable: false,
      };
    }
  }
  return last;
}

// ------------------------------------------------------------------
// Result helpers
// ------------------------------------------------------------------

type ResultInit = Partial<
  Omit<ProvisionResult, "ok" | "message" | "durationMs" | "at">
>;

function makeResult(
  ok: boolean,
  message: string,
  t0: number,
  init: ResultInit = {},
): ProvisionResult {
  return {
    ok,
    reusedIdentity: init.reusedIdentity ?? false,
    registered: init.registered ?? false,
    configPath: init.configPath ?? null,
    publicKey: init.publicKey ?? null,
    tunnelIp: init.tunnelIp ?? null,
    hubEndpoint: init.hubEndpoint ?? null,
    up: init.up ?? null,
    errorCode: init.errorCode ?? null,
    message,
    durationMs: Date.now() - t0,
    at: nowIso(),
  };
}

// ------------------------------------------------------------------
// Core flow
// ------------------------------------------------------------------

async function doProvision(
  options: ProvisionOptions,
  dataDir: string,
  iface: string,
): Promise<ProvisionResult> {
  const t0 = Date.now();
  const log = (
    options.logger ?? createLogger("tunnel.provision")
  ).withComponent("tunnel.provision");
  const { config } = options;
  const confPath =
    !options.dataDir && config.wgConfigPath
      ? path.resolve(config.wgConfigPath)
      : path.join(dataDir, `${iface}.conf`);
  const keyPath =
    !options.dataDir && config.wgPrivateKeyPath
      ? path.resolve(config.wgPrivateKeyPath)
      : path.join(dataDir, KEY_FILENAME);

  if (!config.tunnelEnabled) {
    return makeResult(
      true,
      "tunnel disabled in config — provisioning skipped",
      t0,
    );
  }
  if (!IFACE_RE.test(iface)) {
    return makeResult(
      false,
      `invalid WireGuard interface name "${iface}"`,
      t0,
      {
        errorCode: "CONFIG_MISSING",
      },
    );
  }

  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
  } catch (e) {
    return makeResult(
      false,
      `cannot create data directory: ${redactSecrets(errMsg(e))}`,
      t0,
      {
        errorCode: "FS_ERROR",
      },
    );
  }

  // ----------------------------------------------------------------
  // 1) الهوية المحلية
  // ----------------------------------------------------------------
  let privateKey: string;
  let reusedIdentity = false;
  try {
    const identityState = await readIdentity(keyPath);
    if (identityState.status === "invalid") {
      // لا نستبدل هوية حالتها غير مؤكدة أبداً — تدخل يدوي مطلوب
      return makeResult(
        false,
        `local identity file is corrupted: ${keyPath} (refusing to replace it)`,
        t0,
        {
          errorCode: "IDENTITY_INVALID",
          configPath: confPath,
        },
      );
    }
    if (identityState.status === "ok") {
      privateKey = identityState.privateKey;
      reusedIdentity = true;
      await fixKeyPermissions(keyPath, log);
    } else {
      // مفتاح خاص مفقود: لو الـ conf سليم وفيه مفتاح مطابق نسترجعه بدل التوليد
      const confText = await readTextOrNull(confPath);
      const recovered = confText !== null ? extractPrivateKey(confText) : null;
      const confValid =
        confText !== null &&
        validateConfigText(confText, { blockHooks: true }).ok;
      if (recovered && confValid) {
        privateKey = recovered;
        reusedIdentity = true;
        await createIdentityFile(keyPath, privateKey);
        log.info("identity recovered from existing config", {
          configPath: confPath,
        });
      } else {
        const pair = generateKeyPair();
        privateKey = pair.privateKey;
        await createIdentityFile(keyPath, privateKey);
        log.info("generated new WireGuard identity", { keyPath });
      }
    }
  } catch (e) {
    return makeResult(
      false,
      `identity persistence failed: ${redactSecrets(errMsg(e))}`,
      t0,
      {
        errorCode: "FS_ERROR",
        configPath: confPath,
      },
    );
  }

  // المفتاح العام هو الوحيد المسموح بخروجه من الجهاز
  const publicKey = derivePublicKey(privateKey);

  // ----------------------------------------------------------------
  // 2) قراءة الـ conf الحالي للمقارنة فقط (لا نثق به كبديل عن الباك)
  // ----------------------------------------------------------------
  let existingConfText: string | null = null;
  let existingConfMatchesKey = false;
  try {
    const confText = await readTextOrNull(confPath);
    if (confText !== null) {
      const v = validateConfigText(confText, { blockHooks: true });
      const confKey = extractPrivateKey(confText);
      if (v.ok && confKey === privateKey) {
        existingConfText = confText;
        existingConfMatchesKey = true;
      } else {
        log.warn(
          "existing config is invalid or does not match local identity — will reconcile from backend",
          {
            configPath: confPath,
          },
        );
      }
    }
  } catch (e) {
    return makeResult(
      false,
      `cannot read existing config: ${redactSecrets(errMsg(e))}`,
      t0,
      {
        errorCode: "FS_ERROR",
        configPath: confPath,
        publicKey,
        reusedIdentity,
      },
    );
  }

  // ----------------------------------------------------------------
  // 3) التسجيل المعتمد لدى الباك (المفتاح العام فقط) ومطابقة الـ conf
  // ----------------------------------------------------------------
  if (!config.apiBaseUrl || !config.agentToken?.trim()) {
    return makeResult(
      false,
      "FALVEX_API_URL / FALVEX_AGENT_TOKEN missing — cannot register tunnel (identity preserved)",
      t0,
      {
        errorCode: "CONFIG_MISSING",
        configPath: confPath,
        publicKey,
        reusedIdentity,
      },
    );
  }

  const identity =
    options.identity ??
    buildIdentity({ serverId: config.serverId || undefined });
  const reg = await registerWithRetries({
    config,
    identity,
    publicKey,
    fetchImpl: options.fetchImpl ?? fetch,
    signal: options.signal,
    retries: Math.max(0, options.retries ?? 2),
    retryDelayMs: Math.max(0, options.retryDelayMs ?? 1000),
    log,
  });
  if (!reg.ok) {
    return makeResult(false, reg.message, t0, {
      errorCode: reg.errorCode,
      configPath: confPath,
      publicKey,
      reusedIdentity,
    });
  }

  const data = reg.data;
  try {
    // buildConfig بيتحقق من كل قيمة (مفاتيح/CIDR/endpoint/منع full-tunnel)
    const content = buildConfig({
      privateKey,
      addresses: [`${data.agentTunnelIp}/32`],
      peer: {
        publicKey: data.hubPublicKey,
        allowedIps: [`${data.hubTunnelIp}/32`],
        endpoint: data.hubEndpoint,
        persistentKeepaliveSec: 25,
      },
    });

    if (
      existingConfMatchesKey &&
      existingConfText !== null &&
      existingConfText.trim() === content.trim()
    ) {
      log.info(
        "existing tunnel config matches authoritative backend response — keeping file unchanged",
        {
          configPath: confPath,
          tunnelIp: data.agentTunnelIp,
          hubEndpoint: data.hubEndpoint,
        },
      );
    } else {
      await writeConfigFile(confPath, content, { blockHooks: true });
      log.info(
        existingConfMatchesKey
          ? "reconciled outdated tunnel config with authoritative backend response"
          : "tunnel registered with backend and config written",
        {
          configPath: confPath,
          tunnelIp: data.agentTunnelIp,
          hubEndpoint: data.hubEndpoint,
          reusedIdentity,
        },
      );
    }
  } catch (e) {
    const code = (e as { code?: string }).code;
    return makeResult(
      false,
      `failed to build/write tunnel config: ${redactSecrets(errMsg(e))}`,
      t0,
      {
        errorCode: code === "PARSE_FAILED" ? "INVALID_RESPONSE" : "FS_ERROR",
        configPath: confPath,
        publicKey,
        reusedIdentity,
      },
    );
  }

  const tunnelIp = data.agentTunnelIp;
  const hubEndpoint = data.hubEndpoint;

  // ----------------------------------------------------------------
  // 4) رفع النفق عبر wireguard.ts (إلا لو skipUp=true من TunnelManager)
  // ----------------------------------------------------------------
  const registered = true;
  if (options.skipUp) {
    return makeResult(true, "tunnel provisioned successfully", t0, {
      configPath: confPath,
      publicKey,
      tunnelIp,
      hubEndpoint,
      reusedIdentity,
      registered,
    });
  }

  const port = hubEndpoint ? endpointPort(hubEndpoint) : null;
  const tunnelConfig = resolveTunnelConfig({
    enabled: true,
    interfaceName: iface,
    configPath: confPath,
    peerIp: tunnelIp,
    endpointHost:
      hubEndpoint && port !== null ? hubEndpoint.replace(/:\d+$/, "") : null,
    endpointPort: port,
  });
  const controller =
    options.controller ??
    createWireGuardController(tunnelConfig, {
      ...options.wireguard,
      dryRun: options.dryRun === true,
      logger: toWireGuardLogger(log),
    });

  const up = await controller.up();

  if (!up.ok) {
    // الهوية والـ conf محفوظين — المحاولة الجاية تعيد الاستخدام من غير توليد جديد
    return makeResult(
      false,
      `tunnel provisioned but interface failed to start: ${up.message}`,
      t0,
      {
        errorCode: "WG_START_FAILED",
        configPath: confPath,
        publicKey,
        tunnelIp,
        hubEndpoint,
        reusedIdentity,
        registered,
        up,
      },
    );
  }

  return makeResult(true, up.message, t0, {
    configPath: confPath,
    publicKey,
    tunnelIp,
    hubEndpoint,
    reusedIdentity,
    registered,
    up,
  });
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

/**
 * يجهّز نفق WireGuard: هوية محلية دائمة + تسجيل لدى الباك + conf + رفع الواجهة.
 * لا يرمي استثناءات — يرجّع ProvisionResult (من غير المفتاح الخاص أبداً).
 * الطلبات المتزامنة لنفس الـ conf تتشارك نفس المحاولة (منع تسجيل مكرر).
 */
export function provisionTunnel(
  options: ProvisionOptions,
): Promise<ProvisionResult> {
  const iface = options.config.wgInterface?.trim() || DEFAULT_WG_INTERFACE;
  const dataDir = path.resolve(
    options.dataDir?.trim() ||
      options.config.dataDir?.trim() ||
      defaultDataDir(),
  );
  const key = path.join(dataDir, `${iface}.conf`);

  const existing = inflight.get(key);
  if (existing) return existing;

  const run = doProvision(options, dataDir, iface).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, run);
  return run;
}

export default { provisionTunnel };
