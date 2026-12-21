/**
 * src/metrics/disk.ts
 * ==================================================================
 * قراءة مساحة كل الأقراص والـ partitions الحقيقية على السيرفر
 *
 * المسؤولية:
 *   - قراءة كل الـ filesystems المركّبة (mounted) الحقيقية
 *   - فلترة الـ virtual / pseudo / network filesystems
 *   - إزالة التكرار (نفس القرص متركّب في أكتر من مكان: bind mounts / btrfs subvolumes / zfs datasets)
 *   - تحديد القرص الرئيسي (Primary) تلقائياً أو من مسار في الإعدادات
 *   - تجميع إجماليات صحيحة (من الأقراص اللي قراءتها كاملة بس)
 *
 * المصادر (بالترتيب):
 *   1. systeminformation        — كل الأنظمة (+ نوع الهاردوير SSD/HDD/NVMe على Linux)
 *   2. Linux/macOS: df -Pk      — fallback (+ /proc/mounts لنوع الـ filesystem)
 *      Windows: PowerShell Get-CimInstance Win32_LogicalDisk ثم wmic (قديم)
 *
 * المستهلِك: collector.ts فقط
 *
 * ملاحظة عن الأداء: النتيجة بتتخزّن مؤقتاً (cache) ١٥ ثانية، ومعلومات
 * نوع الهاردوير ١٠ دقايق، عشان النبضة كل ٥–١٠ ثواني ما تشغّلش df في كل مرة.
 * ==================================================================
 */

import { execFile } from "child_process";
import { readFile } from "fs/promises";
import { promisify } from "util";
import type { DiskReadOptions, DiskReading, MetricsSource } from "./types.js";
import { metricsNowIso } from "./types.js";

const execFileAsync = promisify(execFile);

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

const SOURCE_TIMEOUT_MS = 8_000;
const DF_TIMEOUT_MS = 6_000;
const POWERSHELL_TIMEOUT_MS = 15_000;
const SNAPSHOT_TTL_MS = 15_000;
const LAYOUT_TTL_MS = 10 * 60_000;

// ------------------------------------------------------------------
// الأنواع
// ------------------------------------------------------------------

/**
 * قراءة قرص واحد + معلومات إضافية داخلية.
 * هي DiskReading كاملة (تنفع تتبعت للـ collector زي ما هي).
 */
export type DiskEntry = DiskReading & {
  /** اسم الجهاز: /dev/sda1 أو C: (null لو غير معروف) */
  device: string | null;
  /** نوع الـ filesystem: ext4 / xfs / ntfs / btrfs … */
  fsType: string | null;
};

export type DiskSnapshot = {
  /** كل الأقراص/الـ partitions الحقيقية (من غير تكرار) */
  disks: DiskEntry[];
  /** القرص الرئيسي للنبضة */
  primary: DiskEntry | null;
  /** مجموع المساحة الكلية للأقراص اللي قراءتها كاملة */
  totalBytes: number | null;
  /** مجموع المستخدم لنفس الأقراص */
  usedBytes: number | null;
  /** مجموع المتاح لنفس الأقراص */
  availableBytes: number | null;
  /** نسبة الاستخدام الكلية 0–100 */
  usedPercent: number | null;
  /** المصدر اللي نجح */
  source: MetricsSource;
  /** وقت القراءة ISO */
  at: string;
  /** أخطاء/تنبيهات جزئية (مش بتوقف القراءة) */
  warnings: string[];
};

// ------------------------------------------------------------------
// تصنيف الـ filesystems
// ------------------------------------------------------------------

/** أنواع وهمية / مؤقتة / للقراءة فقط — مش أقراص حقيقية */
const PSEUDO_FS_TYPES = new Set([
  "tmpfs",
  "devtmpfs",
  "devfs",
  "ramfs",
  "overlay",
  "aufs",
  "squashfs",
  "iso9660",
  "udf",
  "nsfs",
  "cgroup",
  "cgroup2",
  "pstore",
  "securityfs",
  "debugfs",
  "tracefs",
  "bpf",
  "hugetlbfs",
  "mqueue",
  "fusectl",
  "fuse.gvfsd-fuse",
  "rpc_pipefs",
  "sysfs",
  "proc",
  "procfs",
  "udev",
  "run",
  "efivarfs",
  "autofs",
  "configfs",
  "binfmt_misc",
  "selinuxfs",
]);

/** أنظمة ملفات شبكية — ممكن تعلّق القراءة لو الشبكة وقعت، فبنتجاهلها */
const NETWORK_FS_TYPES = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb",
  "smbfs",
  "smb3",
  "afs",
  "ceph",
  "glusterfs",
  "fuse.sshfs",
  "fuse.glusterfs",
  "davfs",
  "9p",
  // تخزين سحابي مركّب كمجلد (أحجامه وهمية وبتبوّظ الإجمالي)
  "fuse.rclone",
  "fuse.s3fs",
  "fuse.gcsfuse",
  "fuse.goofys",
  "fuse.davfs2",
]);

/** مسارات تركيب نتجاهلها (المسار نفسه أو أي حاجة تحته) */
const PSEUDO_MOUNT_PREFIXES = [
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/snap",
  "/var/lib/docker",
  "/var/lib/containers",
  "/var/lib/kubelet",
  // macOS: volumes تقنية بتشارك نفس الـ container
  "/System/Volumes/VM",
  "/System/Volumes/Preboot",
  "/System/Volumes/Update",
  "/System/Volumes/xarts",
  "/System/Volumes/iSCPreboot",
  "/System/Volumes/Hardware",
  "/private/var/vm",
];

/** استثناء: أقراص USB اللي بتتركّب تلقائياً تحت /run/media/<user>/ */
const REMOVABLE_MOUNT_PREFIX = "/run/media/";

function matchesPrefix(mount: string, prefixes: string[]): boolean {
  return prefixes.some((p) => mount === p || mount.startsWith(p + "/"));
}

/**
 * هل ده قرص/partition حقيقي؟
 * استثناء: لو السيرفر شغّال جوّه container، الـ root (/) بيكون overlay
 * وهو القرص الوحيد المفيد — فبنسمح بيه.
 */
function isRealDisk(fsType: string, mount: string): boolean {
  if (!mount) return false;
  const t = fsType.toLowerCase();

  if (PSEUDO_FS_TYPES.has(t)) {
    const containerRoot = mount === "/" && (t === "overlay" || t === "aufs");
    if (!containerRoot) return false;
  }
  if (NETWORK_FS_TYPES.has(t)) return false;

  if (mount.startsWith(REMOVABLE_MOUNT_PREFIX)) return true;
  if (matchesPrefix(mount, PSEUDO_MOUNT_PREFIXES)) return false;
  return true;
}

// ------------------------------------------------------------------
// أدوات صغيرة
// ------------------------------------------------------------------

/** يوحّد شكل نقطة التركيب: "C:\" → "C:" ، "/data/" → "/data" */
function normalizeMount(raw: string): string {
  const s = raw.trim();
  if (/^[a-zA-Z]:[\\/]?$/.test(s)) return s.slice(0, 2).toUpperCase();
  if (s.length > 1) return s.replace(/[\\/]+$/, "");
  return s;
}

/** مقارنة نقطتين تركيب (حروف الدرايف في ويندوز مش حساسة لحالة الحروف) */
function sameMount(a: string, b: string): boolean {
  const drive = /^[a-zA-Z]:$/;
  if (drive.test(a) && drive.test(b))
    return a.toUpperCase() === b.toUpperCase();
  return a === b;
}

/** رقم صالح (غير سالب، منتهي) أو null — يقبل أرقام جاية كنص */
function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/** (used / total) × 100 بمنزلة عشرية واحدة، محصورة بين 0 و 100 */
function calcPercent(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null;
  const p = (used / total) * 100;
  return Math.min(100, Math.max(0, Math.round(p * 10) / 10));
}

/** يلغي الطلب لو اتأخر (مهم لو في mount معلّق) */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** رسالة خطأ نصية آمنة */
function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type SystemInformation = typeof import("systeminformation");

/** تحميل systeminformation بشكل آمن مع CJS/ESM */
async function loadSi(): Promise<SystemInformation> {
  const mod = (await import("systeminformation")) as unknown as {
    default?: SystemInformation;
  } & SystemInformation;
  return mod.default ?? mod;
}

// ------------------------------------------------------------------
// نوع الهاردوير (SSD / HDD / NVMe) — Linux فقط
// ------------------------------------------------------------------

type LayoutLite = { device: string; type: string };

let layoutCache: { ts: number; data: LayoutLite[] } | null = null;

async function getDiskLayouts(
  si: SystemInformation,
  warnings: string[],
): Promise<LayoutLite[]> {
  // على ويندوز diskLayout بطيء وما بيتربطش بحروف الدرايف بسهولة → نتخطاه
  if (process.platform === "win32") return [];
  if (layoutCache && Date.now() - layoutCache.ts < LAYOUT_TTL_MS) {
    return layoutCache.data;
  }
  try {
    const raw = await withTimeout(
      si.diskLayout(),
      SOURCE_TIMEOUT_MS,
      "diskLayout",
    );
    const data: LayoutLite[] = [];
    for (const l of raw) {
      if (!l.device || !l.type) continue;
      data.push({ device: l.device, type: l.type === "HD" ? "HDD" : l.type });
    }
    layoutCache = { ts: Date.now(), data };
    return data;
  } catch (e) {
    warnings.push(`diskLayout failed (non-fatal): ${errMsg(e)}`);
    return [];
  }
}

/**
 * يربط partition (مثل /dev/nvme0n1p2) بالجهاز الفعلي (/dev/nvme0n1)
 * بقاعدة دقيقة: لو اسم الجهاز بينتهي برقم (nvme / mmcblk) اللاحقة لازم تكون p+رقم،
 * وإلا لازم تكون رقم فقط. لو ما اتطابقش (LVM مثلاً) بنرجّع null من غير تخمين.
 */
function matchHardwareType(
  device: string | null,
  layouts: LayoutLite[],
): string | null {
  if (!device) return null;
  for (const l of layouts) {
    if (device === l.device) return l.type;
    if (!device.startsWith(l.device)) continue;
    const rest = device.slice(l.device.length);
    const re = /\d$/.test(l.device) ? /^p\d+$/ : /^\d+$/;
    if (re.test(rest)) return l.type;
  }
  return null;
}

/** يركّب الوصف النهائي: "NVMe (ext4)" أو "ext4" أو null */
function buildTypeLabel(
  hw: string | null,
  fsType: string | null,
): string | null {
  if (hw && fsType) return `${hw} (${fsType})`;
  return hw ?? fsType ?? null;
}

// ------------------------------------------------------------------
// Source 1: systeminformation
// ------------------------------------------------------------------

async function readViaSysinfo(warnings: string[]): Promise<DiskEntry[]> {
  const si = await loadSi();
  const sizes = await withTimeout(si.fsSize(), SOURCE_TIMEOUT_MS, "fsSize");
  const layouts = await getDiskLayouts(si, warnings);
  const at = metricsNowIso();
  const out: DiskEntry[] = [];

  for (const f of sizes) {
    const raw = f as unknown as {
      fs?: string;
      type?: string;
      mount?: string;
      size?: number;
      used?: number;
      available?: number;
    };
    const fsType = (raw.type ?? "").trim();
    const mount = normalizeMount(raw.mount ?? "");
    if (!isRealDisk(fsType, mount)) continue;

    const total = toNum(raw.size);
    if (total === null || total === 0) continue;
    const used = toNum(raw.used);
    const avail =
      toNum(raw.available) ??
      (used !== null ? Math.max(total - used, 0) : null);
    const device = raw.fs?.trim() || null;

    out.push({
      mount,
      type: buildTypeLabel(matchHardwareType(device, layouts), fsType || null),
      totalBytes: total,
      usedBytes: used,
      availableBytes: avail,
      usedPercent: calcPercent(used, total),
      source: "systeminformation",
      at,
      device,
      fsType: fsType || null,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// Source 2a: df -Pk (Linux / macOS)
// ------------------------------------------------------------------

/** يفك الـ escapes في /proc/mounts: "\040" ← مسافة ، "\134" ← \ */
function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  );
}

/** جدول (نقطة التركيب ← نوع الـ filesystem) من /proc/mounts — مرة واحدة مش لكل سطر */
async function loadMountTable(): Promise<Map<string, string>> {
  const table = new Map<string, string>();
  if (process.platform !== "linux") return table;
  try {
    const raw = await readFile("/proc/mounts", "utf8");
    for (const line of raw.split("\n")) {
      const parts = line.split(" ");
      if (parts.length < 3) continue;
      // التركيبة اللي فوق بتغطي اللي تحتها، فآخر سطر هو اللي بيكسب
      table.set(normalizeMount(unescapeMountField(parts[1])), parts[2]);
    }
  } catch {
    // /proc/mounts مش متاح — هنكمل من غير أنواع
  }
  return table;
}

/**
 * شكل سطر df -Pk (POSIX: سطر واحد لكل filesystem):
 *   /dev/sda1  20971520  5242880  15728640  25%  /mnt/My Drive
 * الـ regex بيدعم المسافات في اسم الجهاز وفي المسار.
 */
const DF_LINE = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(\/.*)$/;

async function readViaDf(warnings: string[]): Promise<DiskEntry[]> {
  let stdout = "";
  try {
    const res = await execFileAsync("df", ["-Pk"], {
      timeout: DF_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    });
    stdout = res.stdout;
  } catch (e) {
    // df بيرجّع exit code ≠ 0 لو في mount واحد مش متاح، لكن الخرج غالباً سليم
    const partial = (e as { stdout?: unknown }).stdout;
    if (typeof partial === "string" && partial.trim() !== "") {
      stdout = partial;
      warnings.push(
        `df exited with an error but produced output: ${errMsg(e)}`,
      );
    } else {
      throw e;
    }
  }

  const mounts = await loadMountTable();
  const at = metricsNowIso();
  const source: MetricsSource = process.platform === "linux" ? "proc" : "os";
  const out: DiskEntry[] = [];

  for (const line of stdout.split("\n")) {
    const m = DF_LINE.exec(line.trim());
    if (!m) continue; // الهيدر أو سطر مش مفهوم

    const device = m[1].trim();
    const total = Number(m[2]) * 1024;
    const used = Number(m[3]) * 1024;
    const avail = Number(m[4]) * 1024;
    const mount = normalizeMount(m[5]);
    const fsType = mounts.get(mount) ?? "";

    if (!Number.isFinite(total) || total <= 0) continue;
    if (!isRealDisk(fsType, mount)) continue;

    out.push({
      mount,
      type: fsType || null,
      totalBytes: total,
      usedBytes: used,
      availableBytes: avail,
      usedPercent: calcPercent(used, total),
      source,
      at,
      device,
      fsType: fsType || null,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// Source 2b: PowerShell Get-CimInstance (Windows الحديث)
// ------------------------------------------------------------------

type WinDiskRow = {
  DeviceID?: unknown;
  FileSystem?: unknown;
  Size?: unknown;
  FreeSpace?: unknown;
};

async function readViaPowerShell(): Promise<DiskEntry[]> {
  const script =
    "Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | " +
    "Select-Object DeviceID,FileSystem,Size,FreeSpace | ConvertTo-Json -Compress";

  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script,
    ],
    {
      timeout: POWERSHELL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  );

  const text = stdout.trim();
  if (!text) return [];

  // ConvertTo-Json بيرجّع object واحد لو في قرص واحد، ومصفوفة لو أكتر
  const parsed: unknown = JSON.parse(text);
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as WinDiskRow[];
  const at = metricsNowIso();
  const out: DiskEntry[] = [];

  for (const r of rows) {
    const id = typeof r.DeviceID === "string" ? normalizeMount(r.DeviceID) : "";
    const total = toNum(r.Size);
    const free = toNum(r.FreeSpace);
    if (!id || total === null || total === 0) continue;

    const used = free !== null ? Math.max(total - free, 0) : null;
    const fsType =
      typeof r.FileSystem === "string" && r.FileSystem ? r.FileSystem : null;

    out.push({
      mount: id,
      type: fsType,
      totalBytes: total,
      usedBytes: used,
      availableBytes: free,
      usedPercent: calcPercent(used, total),
      source: "wmi",
      at,
      device: id,
      fsType,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// Source 2c: wmic (قديم — آخر ملجأ على ويندوز)
// ------------------------------------------------------------------

async function readViaWmic(): Promise<DiskEntry[]> {
  const { stdout } = await execFileAsync(
    "wmic",
    [
      "logicaldisk",
      "where",
      "DriveType=3",
      "get",
      "DeviceID,FileSystem,FreeSpace,Size",
      "/format:csv",
    ],
    {
      timeout: SOURCE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  );

  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const headerIdx = lines.findIndex((l) => l.toLowerCase().startsWith("node,"));
  if (headerIdx === -1) return [];

  // ترتيب الأعمدة في wmic أبجدي — بنقرأه من الهيدر بدل ما نفترضه
  const cols = lines[headerIdx].split(",").map((c) => c.trim().toLowerCase());
  const idx = {
    id: cols.indexOf("deviceid"),
    fs: cols.indexOf("filesystem"),
    free: cols.indexOf("freespace"),
    size: cols.indexOf("size"),
  };
  if (idx.id < 0 || idx.size < 0) return [];

  const at = metricsNowIso();
  const out: DiskEntry[] = [];

  for (const line of lines.slice(headerIdx + 1)) {
    const p = line.split(",");
    const id = normalizeMount(p[idx.id] ?? "");
    const total = toNum(p[idx.size]);
    const free = idx.free >= 0 ? toNum(p[idx.free]) : null;
    if (!id || total === null || total === 0) continue;

    const used = free !== null ? Math.max(total - free, 0) : null;
    const fsType = idx.fs >= 0 && p[idx.fs]?.trim() ? p[idx.fs].trim() : null;

    out.push({
      mount: id,
      type: fsType,
      totalBytes: total,
      usedBytes: used,
      availableBytes: free,
      usedPercent: calcPercent(used, total),
      source: "wmi",
      at,
      device: id,
      fsType,
    });
  }
  return out;
}

// ------------------------------------------------------------------
// إزالة التكرار
// ------------------------------------------------------------------

/**
 * مفتاح القرص الحقيقي:
 *   - ZFS: اسم الـ pool (كل الـ datasets بتشارك نفس المساحة)
 *   - جهاز حقيقي (/dev/… أو C:): اسم الجهاز
 *   - غير كده: نقطة التركيب نفسها
 */
function deviceKey(e: DiskEntry): string {
  const dev = e.device ?? "";
  if (e.fsType === "zfs" && dev) return `zfs:${dev.split("/")[0]}`;
  if (
    dev.startsWith("/dev/") ||
    /^[a-zA-Z]:$/.test(dev) ||
    dev.startsWith("\\\\")
  ) {
    return `dev:${dev}`;
  }
  return `mount:${e.mount ?? ""}`;
}

/** نفس القرص متركّب مرتين؟ نحتفظ بأقصر مسار (غالباً "/") */
function dedupe(entries: DiskEntry[]): DiskEntry[] {
  const best = new Map<string, DiskEntry>();
  for (const e of entries) {
    const key = deviceKey(e);
    const cur = best.get(key);
    if (!cur || (e.mount ?? "").length < (cur.mount ?? "").length)
      best.set(key, e);
  }
  return [...best.values()];
}

// ------------------------------------------------------------------
// اختيار القرص الرئيسي
// ------------------------------------------------------------------

/** يلاقي القرص اللي بيحتوي مسار معيّن (تطابق تام، أو أطول mount يغطي المسار) */
function matchMount(disks: DiskEntry[], path: string): DiskEntry | null {
  const want = normalizeMount(path);
  const exact = disks.find((d) => d.mount && sameMount(d.mount, want));
  if (exact) return exact;
  if (!want.startsWith("/")) return null;

  let best: DiskEntry | null = null;
  for (const d of disks) {
    const m = d.mount;
    if (!m || !m.startsWith("/")) continue;
    const covers = m === "/" || want.startsWith(m + "/");
    if (covers && (best === null || m.length > (best.mount ?? "").length))
      best = d;
  }
  return best;
}

function choosePrimary(
  disks: DiskEntry[],
  preferredMount: string | undefined,
  warnings: string[],
): DiskEntry | null {
  if (disks.length === 0) return null;

  if (preferredMount) {
    const hit = matchMount(disks, preferredMount);
    if (hit) return hit;
    warnings.push(
      `configured mount "${preferredMount}" not found — using automatic primary`,
    );
  }

  // Linux/macOS: "/"  ·  Windows: درايف النظام (SystemDrive) مش C: بالتخمين
  const rootMount =
    process.platform === "win32"
      ? normalizeMount(process.env.SystemDrive ?? "C:")
      : "/";
  const root = disks.find((d) => d.mount && sameMount(d.mount, rootMount));
  if (root) return root;

  return disks.reduce(
    (a, b) => ((b.totalBytes ?? 0) > (a.totalBytes ?? 0) ? b : a),
    disks[0],
  );
}

// ------------------------------------------------------------------
// بناء الـ Snapshot
// ------------------------------------------------------------------

function buildSnapshot(
  entries: DiskEntry[],
  source: MetricsSource,
  preferredMount: string | undefined,
  warnings: string[],
): DiskSnapshot {
  const disks = dedupe(entries);
  const primary = choosePrimary(disks, preferredMount, warnings);

  // نجمّع بس الأقراص اللي total و used بتوعها معروفين — عشان النسبة تبقى صحيحة
  let total = 0;
  let used = 0;
  let avail = 0;
  let counted = 0;
  for (const d of disks) {
    if (d.totalBytes === null || d.usedBytes === null) {
      warnings.push(
        `disk ${d.mount ?? "?"} skipped from totals (incomplete reading)`,
      );
      continue;
    }
    total += d.totalBytes;
    used += d.usedBytes;
    avail += d.availableBytes ?? Math.max(d.totalBytes - d.usedBytes, 0);
    counted++;
  }

  return {
    disks,
    primary,
    totalBytes: counted > 0 ? total : null,
    usedBytes: counted > 0 ? used : null,
    availableBytes: counted > 0 ? avail : null,
    usedPercent: counted > 0 ? calcPercent(used, total) : null,
    source,
    at: metricsNowIso(),
    warnings,
  };
}

function emptySnapshot(warnings: string[]): DiskSnapshot {
  return {
    disks: [],
    primary: null,
    totalBytes: null,
    usedBytes: null,
    availableBytes: null,
    usedPercent: null,
    source: "unknown",
    at: metricsNowIso(),
    warnings,
  };
}

// ------------------------------------------------------------------
// الواجهة العامة
// ------------------------------------------------------------------

type SourceStep = {
  label: string;
  source: MetricsSource;
  run: () => Promise<DiskEntry[]>;
};

async function collectDisks(
  preferredMount: string | undefined,
): Promise<DiskSnapshot> {
  const warnings: string[] = [];

  const steps: SourceStep[] = [
    {
      label: "systeminformation",
      source: "systeminformation",
      run: () => readViaSysinfo(warnings),
    },
  ];
  if (process.platform === "win32") {
    steps.push(
      { label: "powershell", source: "wmi", run: () => readViaPowerShell() },
      { label: "wmic", source: "wmi", run: () => readViaWmic() },
    );
  } else {
    steps.push({
      label: "df",
      source: process.platform === "linux" ? "proc" : "os",
      run: () => readViaDf(warnings),
    });
  }

  for (const step of steps) {
    try {
      const entries = await step.run();
      if (entries.length > 0)
        return buildSnapshot(entries, step.source, preferredMount, warnings);
      warnings.push(`${step.label}: no real disks found`);
    } catch (e) {
      warnings.push(`${step.label} failed: ${errMsg(e)}`);
    }
  }

  warnings.push("all disk sources failed — returning empty snapshot");
  return emptySnapshot(warnings);
}

let snapshotCache: { key: string; ts: number; snap: DiskSnapshot } | null =
  null;

/** يمسح الكاش (للاختبار أو لو عايز قراءة طازة فوراً) */
export function clearDiskCache(): void {
  snapshotCache = null;
  layoutCache = null;
}

/**
 * يقرأ كل الأقراص الحقيقية على السيرفر.
 * لا يرمي exception — الأخطاء في snapshot.warnings.
 *
 * options.mount: مسار من الإعدادات (مثل "/var/www" أو "D:") — لو اتحدد، القرص
 * اللي بيحتويه يبقى هو الـ primary بدل الجذر.
 */
export async function readAllDisks(
  options: DiskReadOptions = {},
): Promise<DiskSnapshot> {
  const preferred = options.mount?.trim() ? options.mount.trim() : undefined;
  const key = preferred ? normalizeMount(preferred) : "";

  if (
    snapshotCache &&
    snapshotCache.key === key &&
    Date.now() - snapshotCache.ts < SNAPSHOT_TTL_MS
  ) {
    return snapshotCache.snap;
  }

  const snap = await collectDisks(key || undefined);
  if (snap.disks.length > 0) snapshotCache = { key, ts: Date.now(), snap };
  return snap;
}

/** اختصار للـ collector: القرص الرئيسي بس (DiskReading واحدة) */
export async function readDisk(
  options: DiskReadOptions = {},
): Promise<DiskReading> {
  const snap = await readAllDisks(options);
  if (snap.primary) return snap.primary;
  return {
    mount: null,
    type: null,
    totalBytes: null,
    usedBytes: null,
    availableBytes: null,
    usedPercent: null,
    source: "unknown",
    at: metricsNowIso(),
  };
}

// ------------------------------------------------------------------
// مساعدات عرض للتشخيص (مش للـ collector)
// ------------------------------------------------------------------

export function bytesToGb(bytes: number | null): string {
  if (bytes === null) return "N/A";
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** سطر ملخص لقرص واحد */
export function diskSummary(r: DiskReading): string {
  return (
    `[${r.mount ?? "?"}]` +
    ` ${bytesToGb(r.usedBytes)} / ${bytesToGb(r.totalBytes)}` +
    ` (${r.usedPercent ?? "?"}%)` +
    (r.type ? ` type=${r.type}` : "") +
    ` [${r.source}]`
  );
}

/** ملخص الـ snapshot كله */
export function diskSnapshotSummary(s: DiskSnapshot): string {
  if (s.disks.length === 0) return "Disk: no data";
  const lines = s.disks.map(diskSummary);
  lines.unshift(
    `Disk total: ${bytesToGb(s.totalBytes)} | used: ${bytesToGb(s.usedBytes)} (${s.usedPercent ?? "?"}%)`,
  );
  return lines.join("\n  ");
}
