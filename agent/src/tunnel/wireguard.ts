/**
 * src/tunnel/wireguard.ts
 * ==================================================================
 * تشغيل وإيقاف واجهة WireGuard فعلياً على سيرفر العميل
 *
 * المسؤولية:
 *   - up / down / restart / reload / status للواجهة
 *   - التحقق قبل التنفيذ: الأدوات موجودة؟ الصلاحيات؟ ملف الـ conf سليم؟
 *   - تنفيذ الأمر بأمان (من غير shell) مع timeout وإعادة محاولة
 *   - إرجاع نتيجة واضحة: نجاح/فشل + رسالة + كود خطأ مصنّف + تلميح للحل
 *
 * مش مسؤول عن:
 *   - قراءة handshake والإحصائيات بالتفصيل  → tunnel/stats.ts
 *   - إرسال النبضة                           → heartbeat/*
 *   - قفل البورتات                           → hardening/firewall.ts و ports.ts
 *
 * الأنظمة:
 *   Linux   : wg-quick up/down + wg  (مختبَر)
 *   macOS   : wg-quick (من wireguard-tools)
 *   Windows : wireguard.exe /installtunnelservice  (مكتوب بحذر — يحتاج تجربة)
 *
 * مميزات الأمان (مهمة لأن الـ Agent شغّال على سيرفر إنتاج عند العميل):
 *   - مفيش shell أبداً (execFile/spawn بدون shell) → مفيش command injection
 *   - اسم الواجهة مفحوص (حد Linux ١٥ حرف)
 *   - منع "full tunnel" (AllowedIPs = 0.0.0.0/0) لأنه بيحوّل كل ترافيك
 *     السيرفر داخل النفق وممكن يقطع الوصول عن العميل نفسه
 *   - تحذير/منع أوامر PreUp/PostUp (بتتنفّذ كـ root)
 *   - إصلاح صلاحيات ملف الـ conf تلقائياً (600) لأنه فيه المفتاح الخاص
 *   - إخفاء أي مفاتيح من الرسائل واللوج
 *   - المفتاح الخاص ما بيتبعتش للسحابة ولا بيتسجّل
 *
 * المستهلِك: tunnel/manager.ts
 * ==================================================================
 */

import { spawn } from "child_process";
import crypto from "crypto";
import { constants as fsConstants } from "fs";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "fs/promises";
import path from "path";
import type {
  TunnelActionResult,
  TunnelConfig,
  TunnelErrorCode,
} from "./types.js";
import { DEFAULT_WG_INTERFACE, TunnelError } from "./types.js";

// ------------------------------------------------------------------
// الأنواع
// ------------------------------------------------------------------

export type InterfaceState = "up" | "down" | "conflict" | "unknown";

export type WireGuardLogger = {
  debug?: (msg: string, meta?: unknown) => void;
  info: (msg: string, meta?: unknown) => void;
  warn: (msg: string, meta?: unknown) => void;
  error: (msg: string, meta?: unknown) => void;
};

export type WireGuardOptions = {
  /** ما تنفّذش أي أمر — يرجّع اللي كان هيتنفّذ */
  dryRun?: boolean;
  /** مهلة كل أمر بالمللي ثانية (افتراضي ٢٠٠٠٠) */
  commandTimeoutMs?: number;
  /** عدد إعادات المحاولة لـ up عند فشل مؤقت (افتراضي ١) */
  upRetries?: number;
  /** التأخير الأساسي بين المحاولات (افتراضي ١٥٠٠ms × رقم المحاولة) */
  retryDelayMs?: number;
  /** تصحيح صلاحيات ملف الـ conf إلى 600 (افتراضي true) */
  autoFixPermissions?: boolean;
  /** السماح بـ AllowedIPs = 0.0.0.0/0 (افتراضي false — خطر) */
  allowFullTunnel?: boolean;
  /** رفض أي ملف فيه PreUp/PostUp/PreDown/PostDown (افتراضي false: تحذير بس) */
  blockHooks?: boolean;
  /** لو down فشل: امسح الواجهة بـ ip link delete (افتراضي true) */
  forceDownFallback?: boolean;
  /** اشتراط تشغيل الـ Agent كـ root على Linux/macOS (افتراضي true) */
  requireRoot?: boolean;
  /** مسار wg يدوي (بدل الكشف التلقائي) */
  wgPath?: string | null;
  /** مسار wg-quick يدوي */
  wgQuickPath?: string | null;
  /** استبدال طريقة فحص حالة الواجهة (للاختبار أو بيئات خاصة) */
  stateProvider?: () => Promise<InterfaceState>;
  logger?: WireGuardLogger;
};

/** نتيجة عملية = TunnelActionResult + تفاصيل زيادة (تنفع مكانه عادي) */
export type WireGuardActionResult = TunnelActionResult & {
  errorCode: TunnelErrorCode | null;
  /** اقتراح للحل (null لو مفيش) */
  hint: string | null;
  /** الأمر اللي اتنفّذ (من غير أسرار) */
  command: string | null;
  attempts: number;
  /** true = الواجهة كانت أصلاً في الحالة المطلوبة (مفيش شغل اتعمل) */
  alreadyInState: boolean;
  dryRun: boolean;
  /** خرج الأمر مختصر ومنقّح من المفاتيح */
  output: string | null;
  warnings: string[];
  /** حالة الواجهة وقت انتهاء العملية إن عُرفت */
  interfaceState: InterfaceState | null;
};

export type ConfigIssue = {
  level: "error" | "warning";
  message: string;
  line?: number;
};

export type ConfigValidation = {
  ok: boolean;
  issues: ConfigIssue[];
  summary: {
    interfaceSections: number;
    peers: number;
    addresses: string[];
    allowedIps: string[];
    endpoints: string[];
    hasPrivateKey: boolean;
    hasHooks: boolean;
    hasDns: boolean;
    fullTunnel: boolean;
  };
};

export type ValidateOptions = {
  allowFullTunnel?: boolean;
  blockHooks?: boolean;
};

export type WireGuardDiagnosis = {
  at: string;
  ok: boolean;
  platform: NodeJS.Platform;
  privileged: boolean | null;
  tools: {
    wg: string | null;
    wgQuick: string | null;
    ip: string | null;
    wireguardExe: string | null;
    wgVersion: string | null;
  };
  config: {
    path: string | null;
    exists: boolean;
    mode: string | null;
    issues: ConfigIssue[];
  };
  interface: { name: string; state: InterfaceState };
  /** null = غير معروف (مش Linux) */
  kernelModule: boolean | null;
  problems: string[];
  hints: string[];
};

export type PeerParams = {
  publicKey: string;
  allowedIps: string[];
  endpoint?: string | null;
  presharedKey?: string | null;
  persistentKeepaliveSec?: number | null;
};

export type BuildConfigParams = {
  privateKey: string;
  addresses: string[];
  listenPort?: number | null;
  mtu?: number | null;
  peer: PeerParams;
  allowFullTunnel?: boolean;
};

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

const IFACE_RE = /^[A-Za-z0-9_=+.-]{1,15}$/;
const KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const MAX_CONF_BYTES = 64 * 1024;
const MAX_CAPTURE_CHARS = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 2_000;
const STATE_POLL_STEP_MS = 250;
const STATE_POLL_TOTAL_MS = 3_000;

const EXTRA_BIN_DIRS = [
  "/usr/bin",
  "/usr/local/bin",
  "/usr/sbin",
  "/sbin",
  "/bin",
  "/usr/local/sbin",
  "/opt/homebrew/bin",
];

const NOOP_LOGGER: WireGuardLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

// ------------------------------------------------------------------
// أدوات صغيرة
// ------------------------------------------------------------------

const nowIso = (): string => new Date().toISOString();
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const errMsg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** يخفي المفاتيح (PrivateKey/PresharedKey وأي سلسلة base64 بطول مفتاح WireGuard) */
export function redactSecrets(text: string): string {
  return text
    .replace(/(PrivateKey|PresharedKey)\s*[=:]\s*\S+/gi, "$1 = [redacted]")
    .replace(/\b[A-Za-z0-9+/]{43}=/g, "[redacted-key]");
}

/** يقصّ الخرج الطويل بعد إخفاء الأسرار */
function cleanOutput(text: string, max = 1500): string | null {
  const t = redactSecrets(text).trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function tryRead(p: string): Promise<string | null> {
  try {
    return await readFile(p, "utf8");
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------
// تنفيذ الأوامر (من غير shell)
// ------------------------------------------------------------------

type CommandResult = {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null;
  spawnErrorCode: string | null;
  durationMs: number;
};

function buildEnv(): NodeJS.ProcessEnv {
  const sep = path.delimiter;
  const current = (process.env.PATH ?? "").split(sep).filter(Boolean);
  const merged = [
    ...new Set([
      ...current,
      ...(process.platform === "win32" ? [] : EXTRA_BIN_DIRS),
    ]),
  ];
  return { ...process.env, LC_ALL: "C", PATH: merged.join(sep) };
}

function runCommand(
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; input?: string },
): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let spawnError: string | null = null;
    let spawnErrorCode: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        ok: exitCode === 0 && !timedOut && spawnError === null,
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
        spawnError,
        spawnErrorCode,
        durationMs: Date.now() - started,
      });
    };

    const child = spawn(cmd, args, {
      env: buildEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, opts.timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE_CHARS) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE_CHARS) stderr += d.toString("utf8");
    });
    child.stdin.on("error", () => undefined); // EPIPE لو العملية خلصت قبل الكتابة
    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = e.message;
      spawnErrorCode = e.code ?? null;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));

    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

// ------------------------------------------------------------------
// البحث عن الأدوات
// ------------------------------------------------------------------

async function findExecutable(
  names: string[],
  extraDirs: string[] = [],
): Promise<string | null> {
  const dirs = [
    ...new Set([
      ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
      ...extraDirs,
    ]),
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // جرّب اللي بعده
      }
    }
  }
  return null;
}

type Tools = {
  wg: string | null;
  wgQuick: string | null;
  ip: string | null;
  wireguardExe: string | null;
};

/** اقتراح أمر التثبيت حسب التوزيعة (بيتعرض بس — مش بيتنفّذ) */
export async function getInstallHint(): Promise<string> {
  if (process.platform === "win32") {
    return "Install WireGuard for Windows from https://www.wireguard.com/install/";
  }
  if (process.platform === "darwin")
    return "Install with: brew install wireguard-tools";
  const osRelease = (await tryRead("/etc/os-release")) ?? "";
  const id = /^ID=("?)([^"\n]+)\1$/m.exec(osRelease)?.[2]?.toLowerCase() ?? "";
  const like =
    /^ID_LIKE=("?)([^"\n]+)\1$/m.exec(osRelease)?.[2]?.toLowerCase() ?? "";
  const fam = `${id} ${like}`;
  if (/debian|ubuntu/.test(fam))
    return "Install with: apt install wireguard wireguard-tools";
  if (/fedora|rhel|centos|rocky|almalinux/.test(fam))
    return "Install with: dnf install wireguard-tools";
  if (/alpine/.test(fam)) return "Install with: apk add wireguard-tools";
  if (/arch/.test(fam)) return "Install with: pacman -S wireguard-tools";
  if (/suse/.test(fam)) return "Install with: zypper install wireguard-tools";
  return 'Install the "wireguard-tools" package from your distribution';
}

// ------------------------------------------------------------------
// تصنيف الأخطاء
// ------------------------------------------------------------------

export function classifyFailure(
  text: string,
  opts: { timedOut?: boolean; spawnErrorCode?: string | null } = {},
): { code: TunnelErrorCode; hint: string | null } {
  if (opts.timedOut) {
    return {
      code: "TIMEOUT",
      hint: "The command hung — check DNS/resolvconf and network state, then retry.",
    };
  }
  if (opts.spawnErrorCode === "ENOENT")
    return { code: "WG_NOT_INSTALLED", hint: null };
  if (opts.spawnErrorCode === "EACCES") {
    return {
      code: "PERMISSION_DENIED",
      hint: "The WireGuard tool is not executable by this user.",
    };
  }
  const t = text.toLowerCase();
  if (
    /permission denied|operation not permitted|must be run as root|access is denied|requires elevation/.test(
      t,
    )
  ) {
    return {
      code: "PERMISSION_DENIED",
      hint: "Run the Agent as root (systemd service) or grant CAP_NET_ADMIN.",
    };
  }
  if (/command not found|wg-quick: not found|wg: not found/.test(t)) {
    return { code: "WG_NOT_INSTALLED", hint: null };
  }
  if (
    /protocol not supported|unknown device type|operation not supported|module wireguard not found/.test(
      t,
    )
  ) {
    return {
      code: "COMMAND_FAILED",
      hint: "WireGuard kernel support is missing — install the wireguard kernel module/dkms or wireguard-go.",
    };
  }
  if (/resolvconf|resolvectl/.test(t)) {
    return {
      code: "COMMAND_FAILED",
      hint: "The config sets DNS but resolvconf/resolvectl is missing — install it or remove the DNS line.",
    };
  }
  if (
    /configuration parsing error|line unrecognized|invalid key|key is not the correct length|parse error/.test(
      t,
    )
  ) {
    return {
      code: "PARSE_FAILED",
      hint: "The WireGuard config file is malformed.",
    };
  }
  if (
    /does not exist|no such device|cannot find device|not a wireguard interface|unable to access interface/.test(
      t,
    )
  ) {
    return { code: "INTERFACE_MISSING", hint: null };
  }
  return { code: "COMMAND_FAILED", hint: null };
}

const RETRYABLE: ReadonlySet<TunnelErrorCode> = new Set<TunnelErrorCode>([
  "COMMAND_FAILED",
  "TIMEOUT",
  "UNKNOWN",
]);

// ------------------------------------------------------------------
// فحص ملف الـ conf (من غير تسريب أي قيمة سرية)
// ------------------------------------------------------------------

const INTERFACE_KEYS = new Set([
  "privatekey",
  "address",
  "listenport",
  "dns",
  "mtu",
  "table",
  "preup",
  "postup",
  "predown",
  "postdown",
  "saveconfig",
  "fwmark",
]);
const PEER_KEYS = new Set([
  "publickey",
  "presharedkey",
  "allowedips",
  "endpoint",
  "persistentkeepalive",
]);
const HOOK_KEYS = new Set(["preup", "postup", "predown", "postdown"]);

function isDefaultRoute(cidr: string): boolean {
  return /\/0$/.test(cidr.trim());
}

function prefixLength(cidr: string): number | null {
  const m = /\/(\d{1,3})$/.exec(cidr.trim());
  return m ? Number(m[1]) : null;
}

export function validateConfigText(
  text: string,
  opts: ValidateOptions = {},
): ConfigValidation {
  const issues: ConfigIssue[] = [];
  const summary: ConfigValidation["summary"] = {
    interfaceSections: 0,
    peers: 0,
    addresses: [],
    allowedIps: [],
    endpoints: [],
    hasPrivateKey: false,
    hasHooks: false,
    hasDns: false,
    fullTunnel: false,
  };
  const err = (message: string, line?: number): void => {
    issues.push({ level: "error", message, line });
  };
  const warn = (message: string, line?: number): void => {
    issues.push({ level: "warning", message, line });
  };

  let section: "interface" | "peer" | null = null;
  let peerHasPublicKey = false;
  const closePeer = (): void => {
    if (section === "peer" && !peerHasPublicKey)
      err("a [Peer] section has no PublicKey");
  };

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const line = lines[i].replace(/\s*#.*$/, "").trim();
    if (!line) continue;

    const sec = /^\[(\w+)\]$/.exec(line);
    if (sec) {
      closePeer();
      const name = sec[1].toLowerCase();
      if (name === "interface") {
        section = "interface";
        summary.interfaceSections++;
      } else if (name === "peer") {
        section = "peer";
        summary.peers++;
        peerHasPublicKey = false;
      } else {
        section = null;
        err(`unknown section [${sec[1]}]`, n);
      }
      continue;
    }

    const kv = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) {
      err("line not understood", n);
      continue;
    }
    if (section === null) {
      err("setting found outside any section", n);
      continue;
    }
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();

    if (section === "interface") {
      if (!INTERFACE_KEYS.has(key)) {
        err(`unknown [Interface] key "${kv[1]}"`, n);
        continue;
      }
      if (key === "privatekey") {
        summary.hasPrivateKey = true;
        if (!KEY_RE.test(value))
          err("PrivateKey is not a valid WireGuard key", n);
      } else if (key === "address") {
        summary.addresses.push(
          ...value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        );
      } else if (key === "dns") {
        summary.hasDns = true;
        warn(
          "DNS is set — wg-quick will change this server's resolver while the tunnel is up",
          n,
        );
      } else if (HOOK_KEYS.has(key)) {
        summary.hasHooks = true;
        if (opts.blockHooks)
          err(
            `${kv[1]} hooks are not allowed (they run shell commands as root)`,
            n,
          );
        else warn(`${kv[1]} runs shell commands as root`, n);
      }
    } else {
      if (!PEER_KEYS.has(key)) {
        err(`unknown [Peer] key "${kv[1]}"`, n);
        continue;
      }
      if (key === "publickey") {
        peerHasPublicKey = true;
        if (!KEY_RE.test(value))
          err("PublicKey is not a valid WireGuard key", n);
      } else if (key === "presharedkey") {
        if (!KEY_RE.test(value))
          err("PresharedKey is not a valid WireGuard key", n);
      } else if (key === "allowedips") {
        for (const ip of value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)) {
          summary.allowedIps.push(ip);
          if (isDefaultRoute(ip)) {
            summary.fullTunnel = true;
            if (!opts.allowFullTunnel) {
              err(
                `AllowedIPs contains the default route (${ip}) — it would send ALL server traffic through the tunnel`,
                n,
              );
            }
          } else {
            const p = prefixLength(ip);
            if (p !== null && !ip.includes(":") && p < 16)
              warn(`AllowedIPs ${ip} is a very broad range`, n);
          }
        }
      } else if (key === "endpoint") {
        summary.endpoints.push(value);
        if (!/^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$/.test(value))
          err("Endpoint must look like host:port", n);
      } else if (key === "persistentkeepalive") {
        const v = Number(value);
        if (!Number.isInteger(v) || v < 0 || v > 65535)
          err("PersistentKeepalive must be 0–65535", n);
      }
    }
  }
  closePeer();

  if (summary.interfaceSections !== 1)
    err(
      `expected exactly one [Interface] section (found ${summary.interfaceSections})`,
    );
  if (summary.interfaceSections >= 1 && !summary.hasPrivateKey)
    err("[Interface] has no PrivateKey");
  if (summary.peers === 0) err("no [Peer] section found");
  if (summary.interfaceSections >= 1 && summary.addresses.length === 0)
    warn("[Interface] has no Address");

  return { ok: !issues.some((x) => x.level === "error"), issues, summary };
}

// ------------------------------------------------------------------
// المفاتيح وبناء ملف الـ conf (من غير الحاجة لتثبيت wg)
// ------------------------------------------------------------------

const PKCS8_X25519_PREFIX = Buffer.from(
  "302e020100300506032b656e04220420",
  "hex",
);

/** يولّد مفتاح خاص/عام WireGuard (X25519) — المفتاح الخاص يفضل في الذاكرة محلياً */
export function generateKeyPair(): { privateKey: string; publicKey: string } {
  const { privateKey } = crypto.generateKeyPairSync("x25519");
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  const raw = Buffer.from(der.subarray(der.length - 32));
  raw[0] &= 248;
  raw[31] &= 127;
  raw[31] |= 64;
  const priv = raw.toString("base64");
  return { privateKey: priv, publicKey: derivePublicKey(priv) };
}

/** يشتق المفتاح العام من المفتاح الخاص */
export function derivePublicKey(privateKeyB64: string): string {
  if (!KEY_RE.test(privateKeyB64))
    throw new TunnelError(
      "PARSE_FAILED",
      "invalid WireGuard private key format",
    );
  const raw = Buffer.from(privateKeyB64, "base64");
  const key = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
  const spki = crypto
    .createPublicKey(key)
    .export({ type: "spki", format: "der" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

/** مفتاح مشترك مسبقاً (PresharedKey) اختياري */
export function generatePresharedKey(): string {
  return crypto.randomBytes(32).toString("base64");
}

function isCidr(v: string): boolean {
  const s = v.trim();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(s);
  if (v4) {
    return (
      [v4[1], v4[2], v4[3], v4[4]].every((o) => Number(o) <= 255) &&
      Number(v4[5]) <= 32
    );
  }
  const v6 = /^[0-9a-fA-F:]+\/(\d{1,3})$/.exec(s);
  return !!v6 && s.includes(":") && Number(v6[1]) <= 128;
}

/** يبني نص ملف conf سليم من بيانات جاية من الباك (كل قيمة بتتفحص — مفيش حقن أسطر) */
export function buildConfig(p: BuildConfigParams): string {
  const bad = (m: string): never => {
    throw new TunnelError("PARSE_FAILED", `buildConfig: ${m}`);
  };

  if (!KEY_RE.test(p.privateKey)) bad("invalid private key");
  if (!p.addresses.length || !p.addresses.every(isCidr))
    bad("addresses must be CIDR values (e.g. 10.8.0.2/32)");
  if (!KEY_RE.test(p.peer.publicKey)) bad("invalid peer public key");
  if (p.peer.presharedKey && !KEY_RE.test(p.peer.presharedKey))
    bad("invalid preshared key");
  if (!p.peer.allowedIps.length || !p.peer.allowedIps.every(isCidr))
    bad("peer allowedIps must be CIDR values");
  if (!p.allowFullTunnel && p.peer.allowedIps.some(isDefaultRoute)) {
    bad("default route in allowedIps is blocked (allowFullTunnel=false)");
  }
  if (p.peer.endpoint) {
    const m = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(
      p.peer.endpoint,
    );
    if (!m || Number(m[1]) > 65535) bad("endpoint must be host:port");
  }
  if (
    p.listenPort != null &&
    (!Number.isInteger(p.listenPort) ||
      p.listenPort < 1 ||
      p.listenPort > 65535)
  ) {
    bad("listenPort must be 1–65535");
  }
  if (
    p.mtu != null &&
    (!Number.isInteger(p.mtu) || p.mtu < 576 || p.mtu > 9000)
  )
    bad("mtu must be 576–9000");
  const keepalive = p.peer.persistentKeepaliveSec ?? 25;
  if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535)
    bad("keepalive must be 0–65535");

  const out: string[] = [
    "[Interface]",
    `PrivateKey = ${p.privateKey}`,
    `Address = ${p.addresses.join(", ")}`,
  ];
  if (p.listenPort != null) out.push(`ListenPort = ${p.listenPort}`);
  if (p.mtu != null) out.push(`MTU = ${p.mtu}`);
  out.push("", "[Peer]", `PublicKey = ${p.peer.publicKey}`);
  if (p.peer.presharedKey) out.push(`PresharedKey = ${p.peer.presharedKey}`);
  out.push(`AllowedIPs = ${p.peer.allowedIps.join(", ")}`);
  if (p.peer.endpoint) out.push(`Endpoint = ${p.peer.endpoint}`);
  out.push(`PersistentKeepalive = ${keepalive}`, "");
  return out.join("\n");
}

/**
 * يكتب ملف الـ conf بشكل ذري (temp ثم rename) بصلاحيات 600،
 * مع نسخة احتياطية للقديم (.bak). يرفض أي محتوى غير سليم.
 */
export async function writeConfigFile(
  confPath: string,
  content: string,
  opts: ValidateOptions = {},
): Promise<{ path: string; backedUp: boolean; issues: ConfigIssue[] }> {
  const v = validateConfigText(content, opts);
  if (!v.ok) {
    const first = v.issues.find((x) => x.level === "error");
    throw new TunnelError(
      "PARSE_FAILED",
      `refusing to write invalid config: ${first?.message ?? "unknown error"}`,
    );
  }
  const abs = path.resolve(confPath);
  await mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });

  let backedUp = false;
  if (await pathExists(abs)) {
    await copyFile(abs, `${abs}.bak`);
    await chmod(`${abs}.bak`, 0o600).catch(() => undefined);
    backedUp = true;
  }

  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
    await rename(tmp, abs);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw new TunnelError(
      "COMMAND_FAILED",
      `failed to write config: ${errMsg(e)}`,
    );
  }
  return { path: abs, backedUp, issues: v.issues };
}

// ------------------------------------------------------------------
// المتحكم الرئيسي
// ------------------------------------------------------------------

export class WireGuardController {
  private readonly cfg: TunnelConfig;
  private readonly dryRun: boolean;
  private readonly timeoutMs: number;
  private readonly upRetries: number;
  private readonly retryDelayMs: number;
  private readonly autoFixPermissions: boolean;
  private readonly allowFullTunnel: boolean;
  private readonly blockHooks: boolean;
  private readonly forceDownFallback: boolean;
  private readonly requireRoot: boolean;
  private readonly wgPathOverride: string | null;
  private readonly wgQuickOverride: string | null;
  private readonly stateProvider: (() => Promise<InterfaceState>) | null;
  private readonly log: WireGuardLogger;
  private tools: Tools | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(config: TunnelConfig, options: WireGuardOptions = {}) {
    this.cfg = config;
    this.dryRun = options.dryRun === true;
    this.timeoutMs = options.commandTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.upRetries = Math.max(0, options.upRetries ?? 1);
    this.retryDelayMs = options.retryDelayMs ?? 1_500;
    this.autoFixPermissions = options.autoFixPermissions !== false;
    this.allowFullTunnel = options.allowFullTunnel === true;
    this.blockHooks = options.blockHooks === true;
    this.forceDownFallback = options.forceDownFallback !== false;
    this.requireRoot = options.requireRoot !== false;
    this.wgPathOverride = options.wgPath ?? null;
    this.wgQuickOverride = options.wgQuickPath ?? null;
    this.stateProvider = options.stateProvider ?? null;
    this.log = options.logger ?? NOOP_LOGGER;
  }

  // ----------------------------------------------------------------
  // الواجهة العامة (كلها بترجّع نتيجة ولا ترمي exception)
  // ----------------------------------------------------------------

  /** يرفع الواجهة (idempotent: لو شغالة بترجّع نجاح من غير ما تعمل حاجة) */
  up(): Promise<WireGuardActionResult> {
    return this.enqueue(() => this.doUp());
  }

  /** يوقف الواجهة (idempotent) */
  down(): Promise<WireGuardActionResult> {
    return this.enqueue(() => this.doDown());
  }

  /** إيقاف ثم تشغيل — يقطع الاتصال لحظياً */
  restart(): Promise<WireGuardActionResult> {
    return this.enqueue(() => this.doRestart());
  }

  /**
   * يطبّق تغييرات الـ peers من الملف من غير ما يقطع النفق (wg syncconf) — Linux فقط.
   * ما بيغيّرش Address/Routes: لو اتغيّروا استخدم restart().
   */
  reload(
    opts: { fallbackToRestart?: boolean } = {},
  ): Promise<WireGuardActionResult> {
    return this.enqueue(() => this.doReload(opts.fallbackToRestart === true));
  }

  /** فحص سريع لحالة الواجهة */
  status(): Promise<WireGuardActionResult> {
    return this.enqueue(() => this.doStatus());
  }

  /** هل الواجهة شغالة؟ */
  async isUp(): Promise<boolean> {
    return (await this.interfaceState(await this.resolveTools())) === "up";
  }

  /** تقرير تشخيص شامل — مفيد لما النفق ما يشتغلش */
  diagnose(): Promise<WireGuardDiagnosis> {
    return this.enqueue(() => this.doDiagnose());
  }

  /** يعيد البحث عن الأدوات (بعد تثبيت WireGuard مثلاً) */
  refreshTools(): Promise<void> {
    this.tools = null;
    return this.resolveTools().then(() => undefined);
  }

  /** مسار ملف الـ conf الفعلي المستخدم */
  getConfigPath(): string {
    return this.resolveConfPath();
  }

  // ----------------------------------------------------------------
  // الطابور (عملية واحدة في المرة)
  // ----------------------------------------------------------------

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  // ----------------------------------------------------------------
  // العمليات الداخلية
  // ----------------------------------------------------------------

  private async doUp(): Promise<WireGuardActionResult> {
    const t0 = Date.now();
    const warnings: string[] = [];
    try {
      if (!this.cfg.enabled)
        throw new TunnelError("DISABLED", "tunnel is disabled in config");
      const tools = await this.resolveTools();
      const confPath = this.resolveConfPath();
      const [cmd, args] = await this.upCommand(tools, confPath);
      await this.checkConfigFile(confPath, warnings);
      this.assertPrivileged();

      const state = await this.interfaceState(tools);
      if (state === "up") {
        return this.result(
          "up",
          true,
          `interface ${this.iface} is already up`,
          t0,
          { alreadyInState: true, warnings, interfaceState: state },
        );
      }
      if (state === "conflict") {
        throw new TunnelError(
          "UNKNOWN",
          `an interface named ${this.iface} already exists and is not WireGuard`,
        );
      }

      const shown = `${path.basename(cmd)} ${args.join(" ")}`;
      if (this.dryRun) {
        return this.result("up", true, `[dry-run] would run: ${shown}`, t0, {
          command: shown,
          dryRun: true,
          warnings,
          interfaceState: state,
        });
      }

      const maxAttempts = 1 + this.upRetries;
      let last: CommandResult | null = null;
      let cls: { code: TunnelErrorCode; hint: string | null } = {
        code: "COMMAND_FAILED",
        hint: null,
      };
      let attempts = 0;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;
        this.log.info(
          `wireguard up: ${shown} (attempt ${attempt}/${maxAttempts})`,
        );
        last = await runCommand(cmd, args, { timeoutMs: this.timeoutMs });
        const text = `${last.stderr}\n${last.stdout}\n${last.spawnError ?? ""}`;

        if (last.ok) {
          if (await this.waitForState(tools, "up")) {
            return this.result(
              "up",
              true,
              `interface ${this.iface} is up`,
              t0,
              {
                command: shown,
                attempts,
                exitCode: last.exitCode,
                output: cleanOutput(text),
                warnings,
                interfaceState: "up",
              },
            );
          }
          cls = {
            code: "COMMAND_FAILED",
            hint: "The command succeeded but the interface is not visible — check the system log.",
          };
        } else {
          // "already exists" مع واجهة شغالة فعلاً = نجاح
          if (
            /already exists/i.test(text) &&
            (await this.interfaceState(tools)) === "up"
          ) {
            return this.result(
              "up",
              true,
              `interface ${this.iface} is already up`,
              t0,
              {
                command: shown,
                attempts,
                alreadyInState: true,
                warnings,
                interfaceState: "up",
              },
            );
          }
          cls = classifyFailure(text, {
            timedOut: last.timedOut,
            spawnErrorCode: last.spawnErrorCode,
          });
        }

        if (!RETRYABLE.has(cls.code) || attempt === maxAttempts) break;
        this.log.warn(
          `wireguard up failed (${cls.code}) — cleaning up and retrying`,
        );
        await this.cleanupHalfUp(tools, confPath);
        await sleep(this.retryDelayMs * attempt);
      }

      const text = last
        ? `${last.stderr}\n${last.stdout}\n${last.spawnError ?? ""}`
        : "";
      const hint =
        cls.code === "WG_NOT_INSTALLED" ? await getInstallHint() : cls.hint;
      this.log.error(`wireguard up failed: ${cls.code}`);
      return this.result(
        "up",
        false,
        `failed to bring up ${this.iface}: ${cls.code}`,
        t0,
        {
          errorCode: cls.code,
          hint,
          command: shown,
          attempts,
          exitCode: last?.exitCode ?? null,
          output: cleanOutput(text),
          warnings,
          interfaceState: await this.interfaceState(tools),
        },
      );
    } catch (e) {
      return this.fromError("up", e, t0, warnings);
    }
  }

  private async doDown(): Promise<WireGuardActionResult> {
    const t0 = Date.now();
    const warnings: string[] = [];
    try {
      const tools = await this.resolveTools();
      this.assertPrivileged();

      const state = await this.interfaceState(tools);
      if (state === "down") {
        return this.result(
          "down",
          true,
          `interface ${this.iface} is already down`,
          t0,
          { alreadyInState: true, interfaceState: state },
        );
      }
      if (state === "conflict") {
        throw new TunnelError(
          "UNKNOWN",
          `an interface named ${this.iface} exists but is not WireGuard — refusing to touch it`,
        );
      }

      let confPath: string | null = null;
      try {
        confPath = this.resolveConfPath();
        if (!(await pathExists(confPath))) confPath = null;
      } catch {
        confPath = null;
      }

      let shown: string | null = null;
      let last: CommandResult | null = null;

      if (confPath) {
        const [cmd, args] = await this.downCommand(tools, confPath);
        shown = `${path.basename(cmd)} ${args.join(" ")}`;
        if (this.dryRun) {
          return this.result(
            "down",
            true,
            `[dry-run] would run: ${shown}`,
            t0,
            { command: shown, dryRun: true, interfaceState: state },
          );
        }
        this.log.info(`wireguard down: ${shown}`);
        last = await runCommand(cmd, args, { timeoutMs: this.timeoutMs });
        if (await this.waitForState(tools, "down")) {
          return this.result(
            "down",
            true,
            `interface ${this.iface} is down`,
            t0,
            {
              command: shown,
              exitCode: last.exitCode,
              output: cleanOutput(`${last.stderr}\n${last.stdout}`),
              warnings,
              interfaceState: "down",
            },
          );
        }
      } else {
        warnings.push("config file not found — cannot use wg-quick down");
        if (this.dryRun) {
          return this.result(
            "down",
            true,
            "[dry-run] would delete the interface directly",
            t0,
            { dryRun: true, warnings, interfaceState: state },
          );
        }
      }

      // خطة بديلة: مسح الواجهة مباشرة (Linux)
      if (this.forceDownFallback && process.platform === "linux" && tools.ip) {
        const args = ["link", "delete", "dev", this.iface];
        const fb = await runCommand(tools.ip, args, {
          timeoutMs: this.timeoutMs,
        });
        if (fb.ok && (await this.waitForState(tools, "down"))) {
          warnings.push(
            'used "ip link delete" fallback — routes/firewall rules added by hooks were NOT cleaned up',
          );
          return this.result(
            "down",
            true,
            `interface ${this.iface} removed (fallback)`,
            t0,
            {
              command: `ip ${args.join(" ")}`,
              exitCode: fb.exitCode,
              warnings,
              interfaceState: "down",
            },
          );
        }
        last = fb;
        shown = `ip ${args.join(" ")}`;
      }

      const text = last
        ? `${last.stderr}\n${last.stdout}\n${last.spawnError ?? ""}`
        : "";
      const cls = classifyFailure(text, {
        timedOut: last?.timedOut,
        spawnErrorCode: last?.spawnErrorCode,
      });
      return this.result(
        "down",
        false,
        `failed to bring down ${this.iface}: ${cls.code}`,
        t0,
        {
          errorCode: cls.code,
          hint: cls.hint,
          command: shown,
          exitCode: last?.exitCode ?? null,
          output: cleanOutput(text),
          warnings,
          interfaceState: await this.interfaceState(tools),
        },
      );
    } catch (e) {
      return this.fromError("down", e, t0, warnings);
    }
  }

  private async doRestart(): Promise<WireGuardActionResult> {
    const t0 = Date.now();
    const down = await this.doDown();
    if (!down.ok)
      return {
        ...down,
        action: "reload",
        message: `restart aborted: ${down.message}`,
      };
    const up = await this.doUp();
    return {
      ...up,
      action: "reload",
      message: up.ok
        ? `interface ${this.iface} restarted`
        : `restart failed at up: ${up.message}`,
      durationMs: Date.now() - t0,
      warnings: [...down.warnings, ...up.warnings],
    };
  }

  private async doReload(
    fallbackToRestart: boolean,
  ): Promise<WireGuardActionResult> {
    const t0 = Date.now();
    const warnings: string[] = [];
    try {
      if (!this.cfg.enabled)
        throw new TunnelError("DISABLED", "tunnel is disabled in config");
      if (process.platform !== "linux") {
        throw new TunnelError(
          "COMMAND_FAILED",
          "reload (syncconf) is supported on Linux only — use restart()",
        );
      }
      const tools = await this.resolveTools();
      if (!tools.wg || !tools.wgQuick)
        throw new TunnelError("WG_NOT_INSTALLED", "wg / wg-quick not found");
      const confPath = this.resolveConfPath();
      await this.checkConfigFile(confPath, warnings);
      this.assertPrivileged();

      const state = await this.interfaceState(tools);
      if (state !== "up") {
        warnings.push(
          "interface was not up — starting it instead of reloading",
        );
        const up = await this.doUp();
        return {
          ...up,
          action: "reload",
          warnings: [...warnings, ...up.warnings],
        };
      }
      if (this.dryRun) {
        return this.result(
          "reload",
          true,
          "[dry-run] would run: wg-quick strip | wg syncconf",
          t0,
          { dryRun: true, warnings, interfaceState: state },
        );
      }

      const strip = await runCommand(tools.wgQuick, ["strip", confPath], {
        timeoutMs: this.timeoutMs,
      });
      if (!strip.ok || !strip.stdout.trim()) {
        const cls = classifyFailure(
          `${strip.stderr}\n${strip.spawnError ?? ""}`,
          { timedOut: strip.timedOut, spawnErrorCode: strip.spawnErrorCode },
        );
        return this.reloadFailed(
          cls,
          "wg-quick strip",
          strip,
          warnings,
          t0,
          fallbackToRestart,
        );
      }
      const sync = await runCommand(
        tools.wg,
        ["syncconf", this.iface, "/dev/stdin"],
        {
          timeoutMs: this.timeoutMs,
          input: strip.stdout,
        },
      );
      if (sync.ok) {
        return this.result(
          "reload",
          true,
          `config re-applied to ${this.iface} without dropping the tunnel`,
          t0,
          {
            command: `wg syncconf ${this.iface}`,
            exitCode: sync.exitCode,
            warnings,
            interfaceState: "up",
          },
        );
      }
      const cls = classifyFailure(`${sync.stderr}\n${sync.spawnError ?? ""}`, {
        timedOut: sync.timedOut,
        spawnErrorCode: sync.spawnErrorCode,
      });
      return this.reloadFailed(
        cls,
        `wg syncconf ${this.iface}`,
        sync,
        warnings,
        t0,
        fallbackToRestart,
      );
    } catch (e) {
      return this.fromError("reload", e, t0, warnings);
    }
  }

  private async reloadFailed(
    cls: { code: TunnelErrorCode; hint: string | null },
    shown: string,
    cmd: CommandResult,
    warnings: string[],
    t0: number,
    fallbackToRestart: boolean,
  ): Promise<WireGuardActionResult> {
    if (fallbackToRestart) {
      warnings.push(`reload failed (${cls.code}) — falling back to restart`);
      const r = await this.doRestart();
      return { ...r, warnings: [...warnings, ...r.warnings] };
    }
    return this.result("reload", false, `reload failed: ${cls.code}`, t0, {
      errorCode: cls.code,
      hint: cls.hint,
      command: shown,
      exitCode: cmd.exitCode,
      output: cleanOutput(cmd.stderr),
      warnings,
    });
  }

  private async doStatus(): Promise<WireGuardActionResult> {
    const t0 = Date.now();
    try {
      const tools = await this.resolveTools(true);
      const state = await this.interfaceState(tools);
      const msg: Record<InterfaceState, string> = {
        up: `interface ${this.iface} is up`,
        down: `interface ${this.iface} is down`,
        conflict: `an interface named ${this.iface} exists but is not WireGuard`,
        unknown: `could not determine the state of ${this.iface}`,
      };
      return this.result("status", state === "up", msg[state], t0, {
        errorCode: state === "up" || state === "down" ? null : "UNKNOWN",
        alreadyInState: state === "up",
        interfaceState: state,
      });
    } catch (e) {
      return this.fromError("status", e, t0, []);
    }
  }

  private async doDiagnose(): Promise<WireGuardDiagnosis> {
    const problems: string[] = [];
    const hints: string[] = [];
    const tools = await this.resolveTools(true);
    const isWin = process.platform === "win32";

    let wgVersion: string | null = null;
    if (tools.wg) {
      const v = await runCommand(tools.wg, ["--version"], { timeoutMs: 5_000 });
      if (v.ok) wgVersion = v.stdout.trim().split("\n")[0] ?? null;
    }
    if (isWin ? !tools.wireguardExe : !tools.wg || !tools.wgQuick) {
      problems.push("WireGuard tools are not installed");
      hints.push(await getInstallHint());
    }

    const privileged = this.isPrivileged();
    if (privileged === false) {
      problems.push("Agent is not running as root");
      hints.push("Run the Agent as a systemd service under root.");
    }

    let confPath: string | null = null;
    let exists = false;
    let mode: string | null = null;
    let issues: ConfigIssue[] = [];
    try {
      confPath = this.resolveConfPath();
      exists = await pathExists(confPath);
      if (exists) {
        const st = await stat(confPath);
        mode = (st.mode & 0o777).toString(8).padStart(3, "0");
        const text = await tryRead(confPath);
        if (text !== null) {
          issues = validateConfigText(text, {
            allowFullTunnel: this.allowFullTunnel,
            blockHooks: this.blockHooks,
          }).issues;
          for (const i of issues)
            if (i.level === "error") problems.push(`config: ${i.message}`);
        }
      } else {
        problems.push(`config file not found: ${confPath}`);
      }
    } catch (e) {
      problems.push(`config: ${errMsg(e)}`);
    }

    const state = await this.interfaceState(tools);
    if (state === "conflict")
      problems.push(`interface ${this.iface} exists but is not WireGuard`);

    let kernelModule: boolean | null = null;
    if (process.platform === "linux") {
      kernelModule = await pathExists("/sys/module/wireguard");
      if (
        !kernelModule &&
        !(await findExecutable(
          ["wireguard-go", "boringtun-cli"],
          EXTRA_BIN_DIRS,
        ))
      ) {
        problems.push(
          "no WireGuard kernel module and no userspace implementation found",
        );
        hints.push(
          "Install the wireguard kernel module/dkms, or wireguard-go.",
        );
      }
    }

    return {
      at: nowIso(),
      ok: problems.length === 0,
      platform: process.platform,
      privileged,
      tools: { ...tools, wgVersion },
      config: { path: confPath, exists, mode, issues },
      interface: { name: this.iface, state },
      kernelModule,
      problems,
      hints,
    };
  }

  // ----------------------------------------------------------------
  // أدوات داخلية
  // ----------------------------------------------------------------

  private get iface(): string {
    return this.cfg.interfaceName;
  }

  private result(
    action: TunnelActionResult["action"],
    ok: boolean,
    message: string,
    t0: number,
    extra: Partial<Omit<WireGuardActionResult, keyof TunnelActionResult>> & {
      exitCode?: number | null;
    } = {},
  ): WireGuardActionResult {
    return {
      ok,
      action,
      message,
      exitCode: extra.exitCode ?? null,
      durationMs: Date.now() - t0,
      at: nowIso(),
      errorCode: extra.errorCode ?? null,
      hint: extra.hint ?? null,
      command: extra.command ?? null,
      attempts: extra.attempts ?? 1,
      alreadyInState: extra.alreadyInState ?? false,
      dryRun: extra.dryRun ?? false,
      output: extra.output ?? null,
      warnings: extra.warnings ?? [],
      interfaceState: extra.interfaceState ?? null,
    };
  }

  private async fromError(
    action: TunnelActionResult["action"],
    e: unknown,
    t0: number,
    warnings: string[],
  ): Promise<WireGuardActionResult> {
    const code: TunnelErrorCode = e instanceof TunnelError ? e.code : "UNKNOWN";
    const message =
      e instanceof TunnelError
        ? e.message
        : `unexpected error: ${redactSecrets(errMsg(e))}`;
    let hint: string | null = null;
    if (code === "WG_NOT_INSTALLED") hint = await getInstallHint();
    else if (code === "PERMISSION_DENIED")
      hint = "Run the Agent as root (systemd service) or grant CAP_NET_ADMIN.";
    else if (code === "CONFIG_MISSING")
      hint = "Check the tunnel config path and interface name.";
    this.log.error(`wireguard ${action} failed: ${code} — ${message}`);
    return this.result(action, false, message, t0, {
      errorCode: code,
      hint,
      warnings,
    });
  }

  private isPrivileged(): boolean | null {
    if (process.platform === "win32") return null;
    return typeof process.getuid === "function" ? process.getuid() === 0 : null;
  }

  private assertPrivileged(): void {
    if (!this.requireRoot || this.dryRun) return;
    if (this.isPrivileged() === false) {
      throw new TunnelError(
        "PERMISSION_DENIED",
        "managing WireGuard requires root privileges",
      );
    }
  }

  private async resolveTools(refresh = false): Promise<Tools> {
    if (this.tools && !refresh) return this.tools;
    const isWin = process.platform === "win32";
    const winDir = path.join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "WireGuard",
    );
    const extra = isWin ? [winDir] : EXTRA_BIN_DIRS;

    const pick = async (
      override: string | null,
      names: string[],
    ): Promise<string | null> => {
      if (override) return (await pathExists(override)) ? override : null;
      return findExecutable(names, extra);
    };

    this.tools = {
      wg: await pick(this.wgPathOverride, isWin ? ["wg.exe"] : ["wg"]),
      wgQuick: isWin ? null : await pick(this.wgQuickOverride, ["wg-quick"]),
      ip: isWin ? null : await findExecutable(["ip"], extra),
      wireguardExe: isWin
        ? await findExecutable(["wireguard.exe"], extra)
        : null,
    };
    return this.tools;
  }

  /** مسار ملف الـ conf الفعلي، مع التأكد إن اسمه مطابق لاسم الواجهة */
  private resolveConfPath(): string {
    const iface = this.iface || DEFAULT_WG_INTERFACE;
    if (!IFACE_RE.test(iface)) {
      throw new TunnelError(
        "CONFIG_MISSING",
        `invalid interface name "${iface}" (max 15 chars: letters, digits, _ = + . -)`,
      );
    }
    let p = this.cfg.configPath;
    if (!p) {
      if (process.platform === "win32") {
        p = path.join(
          process.env.ProgramData ?? "C:\\ProgramData",
          "ZeroPlus",
          `${iface}.conf`,
        );
      } else if (process.platform === "darwin") {
        p = `/usr/local/etc/wireguard/${iface}.conf`;
      } else {
        p = `/etc/wireguard/${iface}.conf`;
      }
    }
    if (p.includes("\0"))
      throw new TunnelError(
        "CONFIG_MISSING",
        "config path contains an invalid character",
      );
    const abs = path.resolve(p);
    if (!abs.endsWith(".conf"))
      throw new TunnelError(
        "CONFIG_MISSING",
        "config file name must end with .conf",
      );
    // wg-quick بيستنتج اسم الواجهة من اسم الملف
    if (path.basename(abs, ".conf") !== iface) {
      throw new TunnelError(
        "CONFIG_MISSING",
        `config file name "${path.basename(abs)}" must match the interface name "${iface}.conf"`,
      );
    }
    return abs;
  }

  /** فحص الملف: موجود؟ قابل للقراءة؟ سليم؟ صلاحياته؟ */
  private async checkConfigFile(
    confPath: string,
    warnings: string[],
  ): Promise<void> {
    let st;
    try {
      st = await stat(confPath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EACCES")
        throw new TunnelError(
          "PERMISSION_DENIED",
          `cannot access config file: ${confPath}`,
        );
      throw new TunnelError(
        "CONFIG_MISSING",
        `config file not found: ${confPath}`,
      );
    }
    if (!st.isFile())
      throw new TunnelError(
        "CONFIG_MISSING",
        `config path is not a file: ${confPath}`,
      );
    if (st.size > MAX_CONF_BYTES)
      throw new TunnelError(
        "PARSE_FAILED",
        "config file is unexpectedly large",
      );

    // الملف فيه المفتاح الخاص → لازم يكون 600 (مش على ويندوز)
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      if (this.autoFixPermissions && !this.dryRun) {
        try {
          await chmod(confPath, 0o600);
          warnings.push(
            `config permissions were ${(st.mode & 0o777).toString(8)} — fixed to 600`,
          );
        } catch {
          warnings.push(
            `config is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}) and could not be fixed`,
          );
        }
      } else {
        warnings.push(
          `config is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}) — should be 600`,
        );
      }
    }

    let text: string;
    try {
      text = await readFile(confPath, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new TunnelError(
        code === "EACCES" ? "PERMISSION_DENIED" : "CONFIG_MISSING",
        `cannot read config file: ${confPath}`,
      );
    }
    const v = validateConfigText(text, {
      allowFullTunnel: this.allowFullTunnel,
      blockHooks: this.blockHooks,
    });
    for (const i of v.issues)
      if (i.level === "warning")
        warnings.push(
          `config: ${i.message}${i.line ? ` (line ${i.line})` : ""}`,
        );
    const firstError = v.issues.find((i) => i.level === "error");
    if (firstError) {
      throw new TunnelError(
        "PARSE_FAILED",
        `invalid config: ${firstError.message}${firstError.line ? ` (line ${firstError.line})` : ""}`,
      );
    }
  }

  private async upCommand(
    tools: Tools,
    confPath: string,
  ): Promise<[string, string[]]> {
    if (process.platform === "win32") {
      if (!tools.wireguardExe)
        throw new TunnelError("WG_NOT_INSTALLED", "wireguard.exe not found");
      return [tools.wireguardExe, ["/installtunnelservice", confPath]];
    }
    if (!tools.wgQuick)
      throw new TunnelError("WG_NOT_INSTALLED", "wg-quick not found");
    return [tools.wgQuick, ["up", confPath]];
  }

  private async downCommand(
    tools: Tools,
    confPath: string,
  ): Promise<[string, string[]]> {
    if (process.platform === "win32") {
      if (!tools.wireguardExe)
        throw new TunnelError("WG_NOT_INSTALLED", "wireguard.exe not found");
      return [tools.wireguardExe, ["/uninstalltunnelservice", this.iface]];
    }
    if (!tools.wgQuick)
      throw new TunnelError("WG_NOT_INSTALLED", "wg-quick not found");
    return [tools.wgQuick, ["down", confPath]];
  }

  /** تنظيف محاولة up فاشلة قبل إعادة المحاولة */
  private async cleanupHalfUp(tools: Tools, confPath: string): Promise<void> {
    try {
      if ((await this.interfaceState(tools)) === "down") return;
      const [cmd, args] = await this.downCommand(tools, confPath);
      await runCommand(cmd, args, { timeoutMs: this.timeoutMs });
    } catch {
      // best effort
    }
  }

  /** ينتظر الواجهة توصل لحالة معيّنة (ثواني قليلة) */
  private async waitForState(
    tools: Tools,
    wanted: "up" | "down",
  ): Promise<boolean> {
    const deadline = Date.now() + STATE_POLL_TOTAL_MS;
    for (;;) {
      if ((await this.interfaceState(tools)) === wanted) return true;
      if (Date.now() >= deadline) return false;
      await sleep(STATE_POLL_STEP_MS);
    }
  }

  /** قائمة واجهات WireGuard الشغالة (wg show interfaces) أو null لو مقدرناش نقرأها */
  private async listWgInterfaces(tools: Tools): Promise<string[] | null> {
    if (!tools.wg) return null;
    const r = await runCommand(tools.wg, ["show", "interfaces"], {
      timeoutMs: 5_000,
    });
    if (!r.ok) return null;
    return r.stdout.split(/\s+/).filter(Boolean);
  }

  private async interfaceState(tools: Tools): Promise<InterfaceState> {
    if (this.stateProvider) return this.stateProvider();
    const iface = this.iface;

    if (process.platform === "win32") {
      const r = await runCommand("sc", ["query", `WireGuardTunnel$${iface}`], {
        timeoutMs: 5_000,
      });
      if (/RUNNING/.test(r.stdout)) return "up";
      if (/1060|does not exist/i.test(`${r.stdout}${r.stderr}`)) return "down";
      return r.ok ? "down" : "unknown";
    }

    if (process.platform === "linux") {
      const base = `/sys/class/net/${iface}`;
      if (!(await pathExists(base))) return "down";
      const uevent = await tryRead(`${base}/uevent`);
      if (uevent && /DEVTYPE=wireguard/.test(uevent)) return "up";
      // wireguard-go (userspace) بيظهر كـ tun عادي
      const listed = await this.listWgInterfaces(tools);
      if (listed === null) return "unknown";
      return listed.includes(iface) ? "up" : "conflict";
    }

    const listed = await this.listWgInterfaces(tools);
    if (listed === null) return "unknown";
    return listed.includes(iface) ? "up" : "down";
  }
}

/** اختصار لإنشاء المتحكم */
export function createWireGuardController(
  config: TunnelConfig,
  options: WireGuardOptions = {},
): WireGuardController {
  return new WireGuardController(config, options);
}

export default WireGuardController;
