/**
 * src/tunnel/stats.ts
 * ==================================================================
 * قراءة حالة نفق الـ Agent (WireGuard) الحية — بعد ما الواجهة تبقى موجودة
 *
 * المسؤولية الوحيدة:
 *   تحويل خرج `wg show <iface> dump` (+ سيسفس الواجهة كاحتياط) إلى
 *   TunnelStatus واحدة: tunnelUp / handshake / peers / rx-tx bytes / healthy.
 *
 * مش مسؤوليته:
 *   - تشغيل/إيقاف النفق (ده wireguard.ts)
 *   - قرار إعادة المحاولة أو القرارات التشغيلية الأعلى (ده manager.ts)
 *   - حساب bytes/sec (لو حد عايزها يحسبها من فرق قراءتين بره الملف ده)
 *
 * المصادر (بالترتيب):
 *   1. `wg show <iface> dump`      — المصدر الرئيسي: handshake دقيق + peers + bytes
 *      (machine-readable، تحتاج فقط قراءة kernel state؛ على أغلب التوزيعات
 *      الحديثة (kernel ≥ 5.6) بتتقرا من غير root)
 *   2. /sys/class/net/<iface>/flags  — احتياط/تأكيد لحالة IFF_UP (Linux فقط).
 *      ملاحظة مهمة: واجهات WireGuard عادةً operstate="unknown" حتى وهي شغالة
 *      فعلاً (مفيش carrier detection حقيقي لواجهة point-to-point)، فبنعتمد على
 *      bit IFF_UP في flags مش على operstate.
 *   3. net_counters (اختياري، يُمرَّر من الطالب) — لو `wg` مش موجود/مرفوض
 *      الصلاحية، ونفضّل نرجّع حاجة بدل status فاضية تمامًا.
 *
 * التوافق مع المنصات:
 *   Linux   : المسار الكامل أعلاه.
 *   Windows : مفيش `wg show` عادةً إلا لو WSL/chocolatey مركّب wg.exe —
 *             بنحاول بمهلة قصيرة وبنرجع حالة آمنة (tunnelUp=false, source='unknown')
 *             لو فشلت، من غير ما نعلّق النبضة.
 *   macOS   : زي Windows تقريبًا — wg show ممكن يشتغل لو مركّب عبر brew، لا يوجد sysfs.
 *
 * لا يرمي exception أبداً من readTunnelStats() — أي فشل يترجم لـ TunnelStatus
 * آمنة (tunnelUp=false, healthy=false) مع detail يشرح السبب. الاستثناءات
 * المصنَّفة (TunnelError) متاحة فقط لمن يريد تدفق تحكم صارم (انظر assertTunnelHealthy).
 *
 * المستهلِك: manager.ts، و gather (بدل استدلال net الضعيف tunnelStatusFromNetCounters).
 * ==================================================================
 */

import { execFile } from 'child_process'
import { readFile } from 'fs/promises'
import { promisify } from 'util'
import {
  DEFAULT_MAX_HANDSHAKE_AGE_SEC,
  DEFAULT_WG_INTERFACE,
  TunnelError,
  tunnelStatusFromNetCounters,
  type TunnelErrorCode,
  type TunnelPeerInfo,
  type TunnelStatsOptions,
  type TunnelStatsSource,
  type TunnelStatus,
} from './types.js'

const execFileAsync = promisify(execFile)

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

/** مهلة تنفيذ `wg show ... dump` */
const WG_SHOW_TIMEOUT_MS = 4_000

/** كاش قصير جداً — يمنع تكرار exec لو اتنادت الدالة أكتر من مرة في نفس اللحظة */
const RESULT_CACHE_TTL_MS = 2_000

/** لو `wg` مش متاح (ENOENT) ما نحاولش تاني قبل مرور الوقت ده */
const NOT_INSTALLED_BACKOFF_MS = 5 * 60_000

/** لو اتردّ الإذن (permission denied) ما نحاولش تاني قبل مرور الوقت ده */
const PERMISSION_DENIED_BACKOFF_MS = 60_000

/** IFF_UP = bit 0 في /sys/class/net/<iface>/flags (راجع include/uapi/linux/if.h) */
const IFF_UP = 0x1

// ------------------------------------------------------------------
// أدوات صغيرة مشتركة (نفس أسلوب باقي الملفات في المشروع)
// ------------------------------------------------------------------

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function nowIso(): string {
  return new Date().toISOString()
}

/** اسم واجهة يصلح يتلزق في مسار /sys من غير ما يطلع برّه المجلد (نفس net.ts) */
function isSafeIfaceName(name: string): boolean {
  return /^[A-Za-z0-9._:-]{1,64}$/.test(name)
}

async function tryRead(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    )
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

/** رقم صحيح غير سالب من نص، أو null */
function toNonNegInt(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const n = Number(raw.trim())
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
}

// ------------------------------------------------------------------
// تصنيف أخطاء exec إلى TunnelErrorCode
// ------------------------------------------------------------------

type ExecFailure = { code: TunnelErrorCode; message: string }

function classifyExecError(e: unknown): ExecFailure {
  const err = e as NodeJS.ErrnoException & { stderr?: unknown; code?: unknown }
  const stderr = typeof err.stderr === 'string' ? err.stderr : ''
  const message = errMsg(e)
  const combined = `${message} ${stderr}`.toLowerCase()

  if (err.code === 'ENOENT') {
    return { code: 'WG_NOT_INSTALLED', message: 'wg binary not found in PATH' }
  }
  if (/timed out/i.test(message)) {
    return { code: 'TIMEOUT', message }
  }
  if (
    /unable to find device|no such device|does not exist/.test(combined)
  ) {
    return { code: 'INTERFACE_MISSING', message: message || stderr || 'interface missing' }
  }
  if (
    err.code === 'EACCES' ||
    /operation not permitted|permission denied/.test(combined)
  ) {
    return { code: 'PERMISSION_DENIED', message: message || stderr || 'permission denied' }
  }
  return { code: 'COMMAND_FAILED', message: stderr.trim() || message }
}

// ------------------------------------------------------------------
// تنفيذ `wg show <iface> dump`
// ------------------------------------------------------------------

async function execWgDump(iface: string): Promise<string> {
  const { stdout } = await withTimeout(
    execFileAsync('wg', ['show', iface, 'dump'], {
      timeout: WG_SHOW_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    }),
    WG_SHOW_TIMEOUT_MS,
    'wg show dump',
  )
  return stdout
}

/**
 * اكتشاف كل واجهات WireGuard المعروفة للنواة (مفيد لو ما اتحددش اسم واجهة
 * من الإعدادات وعايز تتأكد قبل ما تفترض DEFAULT_WG_INTERFACE).
 */
export async function listWgInterfaces(): Promise<string[]> {
  try {
    const { stdout } = await withTimeout(
      execFileAsync('wg', ['show', 'interfaces'], {
        timeout: WG_SHOW_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C' },
      }),
      WG_SHOW_TIMEOUT_MS,
      'wg show interfaces',
    )
    return stdout.trim().split(/\s+/).filter(Boolean)
  } catch {
    return []
  }
}

// ------------------------------------------------------------------
// تحليل خرج dump
// ------------------------------------------------------------------

type ParsedDump = {
  /** اسم الواجهة كما طلبناه (dump ما بيرجّعوش) */
  interfaceName: string
  listenPort: number | null
  peers: TunnelPeerInfo[]
}

/**
 * شكل `wg show <iface> dump` (مفصول Tab):
 *   سطر الواجهة (مرة واحدة أول سطر):
 *     private-key  public-key  listen-port  fwmark
 *   سطر لكل peer:
 *     public-key  preshared-key  endpoint  allowed-ips  latest-handshake
 *     transfer-rx  transfer-tx  persistent-keepalive
 *
 * "(none)" تعني قيمة غير موجودة. "0" في latest-handshake تعني «لسه ما حصلش».
 * "off" في persistent-keepalive تعني معطّل.
 */
function parseWgDump(text: string, at: string): ParsedDump {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  if (lines.length === 0) {
    throw new TunnelError('PARSE_FAILED', 'wg show dump returned empty output')
  }

  const ifaceFields = lines[0].split('\t')
  const listenPort = ifaceFields.length >= 3 ? toNonNegInt(ifaceFields[2]) : null

  const peers: TunnelPeerInfo[] = []
  for (const line of lines.slice(1)) {
    const f = line.split('\t')
    if (f.length < 8) continue // سطر غير متوقَّع — نتجاهله بدل ما نكسر القراءة كلها

    const [
      publicKey,
      ,
      endpointRaw,
      allowedIpsRaw,
      handshakeRaw,
      rxRaw,
      txRaw,
      keepaliveRaw,
    ] = f

    const endpoint = endpointRaw && endpointRaw !== '(none)' ? endpointRaw : null
    const allowedIps = allowedIpsRaw && allowedIpsRaw !== '(none)' ? allowedIpsRaw : null

    const handshakeEpoch = Number(handshakeRaw)
    let lastHandshakeAt: Date | null = null
    let lastHandshakeAgeSec: number | null = null
    if (Number.isFinite(handshakeEpoch) && handshakeEpoch > 0) {
      lastHandshakeAt = new Date(handshakeEpoch * 1000)
      const ageMs = Date.parse(at) - lastHandshakeAt.getTime()
      lastHandshakeAgeSec = Math.max(0, Math.round(ageMs / 1000))
    }

    const persistentKeepaliveSec =
      keepaliveRaw === 'off' ? null : toNonNegInt(keepaliveRaw)

    peers.push({
      publicKey: publicKey && publicKey !== '(none)' ? publicKey : null,
      endpoint,
      allowedIps,
      lastHandshakeAt,
      lastHandshakeAgeSec,
      rxBytes: toNonNegInt(rxRaw),
      txBytes: toNonNegInt(txRaw),
      persistentKeepaliveSec,
    })
  }

  return { interfaceName: '', listenPort, peers }
}

// ------------------------------------------------------------------
// حالة الواجهة عبر sysfs (احتياط/تأكيد — Linux فقط)
// ------------------------------------------------------------------

/**
 * true/false = حالة IFF_UP الحقيقية، null = مش متاح (منصة غير Linux، أو
 * الملف مش موجود — يبقى الواجهة أصلاً مش موجودة أو صلاحيات ناقصة).
 */
async function sysfsIfaceUp(iface: string): Promise<boolean | null> {
  if (process.platform !== 'linux') return null
  const text = await tryRead(`/sys/class/net/${iface}/flags`)
  if (text === null) return null
  const flags = Number.parseInt(text.trim(), 16)
  if (!Number.isFinite(flags)) return null
  return (flags & IFF_UP) === IFF_UP
}

async function sysfsIfaceExists(iface: string): Promise<boolean | null> {
  if (process.platform !== 'linux') return null
  const text = await tryRead(`/sys/class/net/${iface}/operstate`)
  return text === null ? false : true
}

// ------------------------------------------------------------------
// استخلاص عنوان الـ peer داخل النفق (مش الـ endpoint العام)
// ------------------------------------------------------------------

/** "10.0.0.2/32,fd00::2/128" → "10.0.0.2" (أول عنوان، من غير الـ CIDR) */
function firstAllowedIpAddress(allowedIps: string | null): string | null {
  if (!allowedIps) return null
  const first = allowedIps.split(',')[0]?.trim()
  if (!first) return null
  const [addr] = first.split('/')
  return addr || null
}

/** "203.0.113.5:51820" → "203.0.113.5" (يدعم [IPv6]:port كمان) */
function endpointHost(endpoint: string | null): string | null {
  if (!endpoint) return null
  const m = /^\[([^\]]+)]:\d+$/.exec(endpoint) ?? /^([^:]+):\d+$/.exec(endpoint)
  return m ? m[1] : endpoint
}

// ------------------------------------------------------------------
// اختيار الـ peer الأساسي + الصحة
// ------------------------------------------------------------------

/** لو فيه أكتر من peer (غير معتاد للـ Agent)، الأحدث handshake هو الأساسي */
function choosePrimaryPeer(peers: TunnelPeerInfo[]): TunnelPeerInfo | null {
  if (peers.length === 0) return null
  if (peers.length === 1) return peers[0]
  return peers.reduce((best, p) => {
    const bestAge = best.lastHandshakeAgeSec
    const curAge = p.lastHandshakeAgeSec
    if (curAge === null) return best
    if (bestAge === null) return p
    return curAge < bestAge ? p : best
  }, peers[0])
}

function sumBytes(peers: TunnelPeerInfo[], key: 'rxBytes' | 'txBytes'): number | null {
  let total = 0
  let any = false
  for (const p of peers) {
    const v = p[key]
    if (v === null) continue
    any = true
    total += v
  }
  return any ? total : null
}

type HealthResult = { healthy: boolean; detail: string }

function evaluateHealth(
  ifaceUp: boolean,
  peers: TunnelPeerInfo[],
  primary: TunnelPeerInfo | null,
  maxAgeSec: number,
  allowUpWithoutHandshake: boolean,
): HealthResult {
  if (!ifaceUp) {
    return { healthy: false, detail: 'interface is not up' }
  }
  if (peers.length === 0) {
    return { healthy: false, detail: 'interface up — no peers configured' }
  }
  if (!primary || primary.lastHandshakeAgeSec === null) {
    return allowUpWithoutHandshake
      ? { healthy: true, detail: 'interface up — handshake not established yet (allowed)' }
      : { healthy: false, detail: 'interface up — no handshake yet' }
  }
  if (primary.lastHandshakeAgeSec <= maxAgeSec) {
    return {
      healthy: true,
      detail: `handshake ${primary.lastHandshakeAgeSec}s ago (≤ ${maxAgeSec}s threshold)`,
    }
  }
  return {
    healthy: false,
    detail: `stale handshake: ${primary.lastHandshakeAgeSec}s ago (> ${maxAgeSec}s threshold)`,
  }
}

// ------------------------------------------------------------------
// حالة النفق الكاملة لو الـ wg غير متاح/مرفوض (fallback)
// ------------------------------------------------------------------

/** خط أساس بيانات للرجوع إليها لو wg show فشل تمامًا ومفيش بديل أفضل */
export type NetFallback = {
  interfaceName: string | null
  rxBytes: number | null
  txBytes: number | null
  operUp?: boolean | null
  peerIp?: string | null
}

function unavailableStatus(
  iface: string,
  source: TunnelStatsSource,
  detail: string,
  fallback?: NetFallback,
): TunnelStatus {
  if (fallback) {
    const base = tunnelStatusFromNetCounters(fallback)
    return { ...base, tunnelInterface: iface, detail: `${detail} — ${base.detail}` }
  }
  return {
    tunnelUp: false,
    tunnelInterface: iface,
    tunnelPeerIp: null,
    lastHandshakeAgeSec: null,
    lastHandshakeAt: null,
    tunnelRxBytes: null,
    tunnelTxBytes: null,
    healthy: false,
    detail,
    peers: [],
    source,
    collectedAt: nowIso(),
  }
}

// ------------------------------------------------------------------
// كاش قصير + Overlap Guard لكل واجهة (نفس روح collector.ts)
// ------------------------------------------------------------------

type CacheEntry = { ts: number; status: TunnelStatus }

const resultCache = new Map<string, CacheEntry>()
const inflightByIface = new Map<string, Promise<TunnelStatus>>()

let notInstalledUntil = 0
let permissionDeniedUntil = 0

function cacheKey(iface: string, opts: TunnelStatsOptions): string {
  return `${iface}|${opts.maxHandshakeAgeSec ?? ''}|${opts.allowUpWithoutHandshake ? 1 : 0}`
}

/** يمسح كل الكاش/الـ backoff الداخلي — مفيد للاختبار أو بعد إعادة تشغيل النفق يدويًا */
export function resetTunnelStatsState(): void {
  resultCache.clear()
  inflightByIface.clear()
  notInstalledUntil = 0
  permissionDeniedUntil = 0
}

/** يمسح كاش النتائج بس (بيحتفظ بـ backoff التثبيت/الصلاحيات) */
export function clearTunnelStatsCache(): void {
  resultCache.clear()
}

// ------------------------------------------------------------------
// الدالة الأساسية (مرة واحدة فعلية، من غير كاش/overlap)
// ------------------------------------------------------------------

async function readTunnelStatsOnce(
  iface: string,
  options: TunnelStatsOptions,
  fallback?: NetFallback,
): Promise<TunnelStatus> {
  const maxAgeSec =
    options.maxHandshakeAgeSec !== undefined && Number.isFinite(options.maxHandshakeAgeSec)
      ? Math.max(1, Math.round(options.maxHandshakeAgeSec))
      : DEFAULT_MAX_HANDSHAKE_AGE_SEC
  const allowUpWithoutHandshake = options.allowUpWithoutHandshake === true

  if (!isSafeIfaceName(iface)) {
    return unavailableStatus(iface, 'unknown', `invalid interface name "${iface}"`, fallback)
  }

  const now = Date.now()

  // ---- backoff: wg مش مثبّت ----
  if (now < notInstalledUntil) {
    return unavailableStatus(
      iface,
      'unknown',
      'wg command not installed (cached result — retry later)',
      fallback,
    )
  }
  // ---- backoff: اتردّ الإذن قبل كده ----
  if (now < permissionDeniedUntil) {
    return unavailableStatus(
      iface,
      'unknown',
      'wg show permission denied (cached result — retry later)',
      fallback,
    )
  }

  let dumpText: string
  try {
    dumpText = await execWgDump(iface)
  } catch (e) {
    const fail = classifyExecError(e)

    if (fail.code === 'WG_NOT_INSTALLED') {
      notInstalledUntil = now + NOT_INSTALLED_BACKOFF_MS
      return unavailableStatus(iface, 'unknown', 'wg binary not found in PATH', fallback)
    }
    if (fail.code === 'PERMISSION_DENIED') {
      permissionDeniedUntil = now + PERMISSION_DENIED_BACKOFF_MS
      return unavailableStatus(
        iface,
        'unknown',
        `permission denied reading wg state (${fail.message})`,
        fallback,
      )
    }
    if (fail.code === 'INTERFACE_MISSING') {
      // حالة طبيعية (النفق لسه ما اتفتحش) — مفيش backoff، نجرّب تاني فورًا النبضة الجاية
      return unavailableStatus(
        iface,
        'wg_show',
        `tunnel interface "${iface}" does not exist yet`,
      )
    }
    if (fail.code === 'TIMEOUT') {
      return unavailableStatus(iface, 'unknown', `wg show timed out: ${fail.message}`, fallback)
    }
    return unavailableStatus(iface, 'unknown', `wg show failed: ${fail.message}`, fallback)
  }

  const at = nowIso()
  let parsed: ParsedDump
  try {
    parsed = parseWgDump(dumpText, at)
  } catch (e) {
    return unavailableStatus(
      iface,
      'unknown',
      `failed to parse wg show output: ${errMsg(e)}`,
      fallback,
    )
  }

  // wg show نجح ⇒ الكيرنل عارف الواجهة. حالة IFF_UP الحقيقية من sysfs لو متاحة،
  // وإلا نثق إن نجاح الأمر نفسه معناه إنها شغّالة (مفيش طريقة أدق على منصات تانية).
  const flagsUp = await sysfsIfaceUp(iface)
  const ifaceUp = flagsUp ?? true

  const primary = choosePrimaryPeer(parsed.peers)
  const { healthy, detail } = evaluateHealth(
    ifaceUp,
    parsed.peers,
    primary,
    maxAgeSec,
    allowUpWithoutHandshake,
  )

  const peerIp =
    firstAllowedIpAddress(primary?.allowedIps ?? null) ?? endpointHost(primary?.endpoint ?? null)

  return {
    tunnelUp: ifaceUp,
    tunnelInterface: iface,
    tunnelPeerIp: peerIp,
    lastHandshakeAgeSec: primary?.lastHandshakeAgeSec ?? null,
    lastHandshakeAt: primary?.lastHandshakeAt ? primary.lastHandshakeAt.toISOString() : null,
    tunnelRxBytes: sumBytes(parsed.peers, 'rxBytes'),
    tunnelTxBytes: sumBytes(parsed.peers, 'txBytes'),
    healthy,
    detail,
    peers: parsed.peers,
    source: 'wg_show',
    collectedAt: at,
  }
}

// ------------------------------------------------------------------
// الواجهة العامة
// ------------------------------------------------------------------

/**
 * يقرأ حالة نفق الـ Agent الحية. لا يرمي exception أبداً.
 *
 * @param options  اسم الواجهة (افتراضي wg0)، عتبة صحة الـ handshake، وهل نسمح
 *                 بـ healthy=true قبل أول handshake.
 * @param fallback بيانات net_counters احتياطية (من net.ts/collector.ts) تُستخدم
 *                 بس لو `wg show` فشل تمامًا (مش مثبّت/مرفوض) — بدل ما نرجّع
 *                 status فاضية تمامًا. اختياري.
 *
 * فيه كاش داخلي قصير (٢ث) و overlap guard لكل واجهة: نداءين متتاليين بسرعة
 * (مثلاً من gather ومن مسار تشخيص في نفس اللحظة) بيشاركوا نفس القراءة بدل ما
 * يشغّلوا `wg show` مرتين.
 */
export async function readTunnelStats(
  options: TunnelStatsOptions = {},
  fallback?: NetFallback,
): Promise<TunnelStatus> {
  const iface = options.interfaceName?.trim() || DEFAULT_WG_INTERFACE
  const key = cacheKey(iface, options)

  const cached = resultCache.get(key)
  if (cached && Date.now() - cached.ts < RESULT_CACHE_TTL_MS) {
    return cached.status
  }

  const existing = inflightByIface.get(key)
  if (existing) return existing

  const run = readTunnelStatsOnce(iface, options, fallback).then((status) => {
    resultCache.set(key, { ts: Date.now(), status })
    return status
  })
  inflightByIface.set(key, run)
  try {
    return await run
  } finally {
    if (inflightByIface.get(key) === run) inflightByIface.delete(key)
  }
}

/**
 * نسخة صارمة: بترمي TunnelError بدل ما ترجّع status "down" بهدوء.
 * مفيدة لمسارات تحكم في manager.ts عايزة تفرّق بين "النفق فعلاً نايم"
 * و"فشل تقني في قراءة حالته" (مثلاً أثناء إعادة محاولة اتصال صارمة).
 */
export async function readTunnelStatsOrThrow(
  options: TunnelStatsOptions = {},
): Promise<TunnelStatus> {
  const iface = options.interfaceName?.trim() || DEFAULT_WG_INTERFACE
  if (!isSafeIfaceName(iface)) {
    throw new TunnelError('CONFIG_MISSING', `invalid interface name "${iface}"`)
  }
  const now = Date.now()
  if (now < notInstalledUntil) {
    throw new TunnelError('WG_NOT_INSTALLED', 'wg binary not found in PATH (cached)')
  }
  if (now < permissionDeniedUntil) {
    throw new TunnelError('PERMISSION_DENIED', 'wg show permission denied (cached)')
  }

  let dumpText: string
  try {
    dumpText = await execWgDump(iface)
  } catch (e) {
    const fail = classifyExecError(e)
    if (fail.code === 'WG_NOT_INSTALLED') notInstalledUntil = now + NOT_INSTALLED_BACKOFF_MS
    if (fail.code === 'PERMISSION_DENIED') permissionDeniedUntil = now + PERMISSION_DENIED_BACKOFF_MS
    throw new TunnelError(fail.code, fail.message, errMsg(e))
  }

  const at = nowIso()
  let parsed: ParsedDump
  try {
    parsed = parseWgDump(dumpText, at)
  } catch (e) {
    if (e instanceof TunnelError) throw e
    throw new TunnelError('PARSE_FAILED', `failed to parse wg show output: ${errMsg(e)}`)
  }

  const maxAgeSec =
    options.maxHandshakeAgeSec !== undefined && Number.isFinite(options.maxHandshakeAgeSec)
      ? Math.max(1, Math.round(options.maxHandshakeAgeSec))
      : DEFAULT_MAX_HANDSHAKE_AGE_SEC
  const flagsUp = await sysfsIfaceUp(iface)
  const ifaceUp = flagsUp ?? true
  const primary = choosePrimaryPeer(parsed.peers)
  const { healthy, detail } = evaluateHealth(
    ifaceUp,
    parsed.peers,
    primary,
    maxAgeSec,
    options.allowUpWithoutHandshake === true,
  )
  const peerIp =
    firstAllowedIpAddress(primary?.allowedIps ?? null) ?? endpointHost(primary?.endpoint ?? null)

  return {
    tunnelUp: ifaceUp,
    tunnelInterface: iface,
    tunnelPeerIp: peerIp,
    lastHandshakeAgeSec: primary?.lastHandshakeAgeSec ?? null,
    lastHandshakeAt: primary?.lastHandshakeAt ? primary.lastHandshakeAt.toISOString() : null,
    tunnelRxBytes: sumBytes(parsed.peers, 'rxBytes'),
    tunnelTxBytes: sumBytes(parsed.peers, 'txBytes'),
    healthy,
    detail,
    peers: parsed.peers,
    source: 'wg_show',
    collectedAt: at,
  }
}

/**
 * تأكيد سريع إن النفق healthy، وإلا رمي TunnelError بسبب واضح.
 * مفيد في نقاط تفتيش manager.ts (health check endpoint مثلاً).
 */
export async function assertTunnelHealthy(options: TunnelStatsOptions = {}): Promise<TunnelStatus> {
  const status = await readTunnelStatsOrThrow(options)
  if (!status.healthy) {
    throw new TunnelError('COMMAND_FAILED', status.detail ?? 'tunnel is not healthy')
  }
  return status
}

/** هل الواجهة موجودة فعلاً في النظام الآن (بدون استنتاج من wg)؟ Linux فقط — غيره null */
export async function tunnelInterfaceExists(
  interfaceName: string = DEFAULT_WG_INTERFACE,
): Promise<boolean | null> {
  if (!isSafeIfaceName(interfaceName)) return null
  return sysfsIfaceExists(interfaceName)
}

// ------------------------------------------------------------------
// مساعدات عرض للتشخيص (مش للـ manager/gather)
// ------------------------------------------------------------------

function shortKey(k: string | null): string {
  if (!k) return '?'
  return k.length > 10 ? `${k.slice(0, 6)}…${k.slice(-4)}` : k
}

/** سطر ملخّص لـ peer واحد */
export function peerSummary(p: TunnelPeerInfo): string {
  const age = p.lastHandshakeAgeSec === null ? 'never' : `${p.lastHandshakeAgeSec}s ago`
  return (
    `peer=${shortKey(p.publicKey)}` +
    ` endpoint=${p.endpoint ?? '?'}` +
    ` allowed=${p.allowedIps ?? '?'}` +
    ` handshake=${age}` +
    ` rx=${p.rxBytes ?? '?'} tx=${p.txBytes ?? '?'}` +
    (p.persistentKeepaliveSec ? ` keepalive=${p.persistentKeepaliveSec}s` : '')
  )
}

/** سطر ملخّص للـ log */
export function tunnelSummary(s: TunnelStatus): string {
  const head =
    `Tunnel[${s.tunnelInterface ?? '?'}]: ` +
    `${s.tunnelUp ? 'UP' : 'DOWN'} ` +
    `${s.healthy ? 'healthy' : 'unhealthy'}` +
    ` (${s.detail ?? '-'})` +
    ` rx=${s.tunnelRxBytes ?? '?'} tx=${s.tunnelTxBytes ?? '?'}` +
    ` [${s.source}]`
  if (s.peers.length === 0) return head
  return `${head}\n  ${s.peers.map(peerSummary).join('\n  ')}`
}

/** دوال داخلية متاحة للاختبار فقط */
export const _internal = {
  parseWgDump,
  classifyExecError,
  evaluateHealth,
  choosePrimaryPeer,
  firstAllowedIpAddress,
  endpointHost,
  sysfsIfaceUp,
}

export default {
  readTunnelStats,
  readTunnelStatsOrThrow,
  assertTunnelHealthy,
  tunnelInterfaceExists,
  listWgInterfaces,
  resetTunnelStatsState,
  clearTunnelStatsCache,
  tunnelSummary,
  peerSummary,
}