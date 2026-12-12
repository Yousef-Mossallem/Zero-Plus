/**
 * src/metrics/net.ts
 * ==================================================================
 * عدادات الشبكة الخام فقط — من غير حساب سرعة
 *
 * المسؤولية:
 *   - قراءة rx/tx bytes + packets + errors + dropped لكل واجهة حقيقية
 *   - حالة الرابط (up/down) وسرعة الكارت (Mbps) لو متاحة
 *   - استبعاد الواجهات الوهمية (lo / docker / veth / bridges …)
 *   - اختيار الواجهة العامّة من جدول التوجيه (default route) مش أول اسم
 *   - قراءة واجهة نفق الـ Agent (wg0 أو ZP_WG_INTERFACE) لوحدها
 *   - تعليم counterReset لو عداد رجع أقل من القراءة السابقة
 *
 * مش مسؤوليته:
 *   - bytes/sec أو نسبة استغلال الخط — دي بتاعة traffic/sampler
 *     باستخدام فرق قراءتين + linkSpeedMbps
 *
 * المصادر (بالترتيب):
 *   Linux:  /proc/net/dev + /sys/class/net + /proc/net/route
 *           ثم `ip route` لو مفيش default، ثم systeminformation
 *   Windows (أو غياب /proc): systeminformation
 *           (networkInterfaces + networkStats + networkGatewayDefault)
 *           ثم PowerShell Get-NetAdapter* لو المكتبة فشلت أو من غير packets
 *
 * المستهلِك المتوقع: collector.ts → traffic/sampler + heartbeat (tunnel bytes)
 * لا يرمي exception — أي فشل جزئي في snapshot.warnings.
 * ==================================================================
 */

import { execFile } from 'child_process'
import { readFile } from 'fs/promises'
import { promisify } from 'util'
import type {
  MetricsSource,
  NetCounterBaseline,
  NetCountersReading,
  NetOperState,
  NetReadOptions,
} from './types.js'
import { metricsNowIso } from './types.js'

const execFileAsync = promisify(execFile)

// ------------------------------------------------------------------
// ثوابت
// ------------------------------------------------------------------

/** نفس الافتراضي في config.ts → DEFAULTS.wgInterface / ZP_WG_INTERFACE */
const DEFAULT_TUNNEL_INTERFACE = 'wg0'

const SOURCE_TIMEOUT_MS = 8_000
const IP_TIMEOUT_MS = 4_000
const POWERSHELL_TIMEOUT_MS = 15_000

/** سرعة أعلى من كده غالبًا قيمة sysfs المجهولة (زي 4294967295) */
const MAX_SANE_SPEED_MBPS = 1_000_000

// ------------------------------------------------------------------
// الأنواع
// ------------------------------------------------------------------

/**
 * واجهة واحدة بعد التصفية.
 * NetCountersReading كاملة عشان تتنقل للـ collector / sampler زي ما هي.
 */
export type NetIfaceReading = NetCountersReading & {
  /** ifindex من النواة أو ويندوز؛ null لو المصدر ما رجّعهوش */
  ifindex: number | null
}

export type NetSnapshot = {
  /** الواجهات الحقيقية بعد استبعاد الوهمي والنفق — للتشخيص */
  interfaces: NetIfaceReading[]
  /** واجهة الخروج العامّة (عضو من interfaces، نفس الكائن) */
  primary: NetIfaceReading | null
  /** واجهة نفق الـ Agent فقط، حتى لو اسمها يتصنَّف وهميًا (wg0 / tun0) */
  tunnel: NetIfaceReading | null
  /** اختصار لـ heartbeat tunnelRxBytes — عداد خام مش معدل */
  tunnelRxBytes: number | null
  /** اختصار لـ heartbeat tunnelTxBytes */
  tunnelTxBytes: number | null
  source: MetricsSource
  at: string
  warnings: string[]
}

type RouteCand = {
  iface: string
  metric: number
  family: 4 | 6
}

type RawIface = {
  name: string
  ifindex: number | null
  rxBytes: number | null
  txBytes: number | null
  rxPackets: number | null
  txPackets: number | null
  rxErrors: number | null
  txErrors: number | null
  rxDropped: number | null
  txDropped: number | null
  operState: NetOperState
  linkSpeedMbps: number | null
  /** true من systeminformation (virtual/internal) — مش حكم الاسم */
  virtualHint: boolean
}

type StoredBaseline = NetCounterBaseline & { ifindex: number | null }

// ------------------------------------------------------------------
// ذاكرة القراءة السابقة — لكشف counterReset فقط، مش لحساب السرعة
// ------------------------------------------------------------------

const previousByIface = new Map<string, StoredBaseline>()

/** يمسح خط الأساس الداخلي (اختبار، أو بعد إعادة تشغيل منطقية للـ Agent) */
export function clearNetHistory(): void {
  previousByIface.clear()
}

// ------------------------------------------------------------------
// أدوات صغيرة
// ------------------------------------------------------------------

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  return null
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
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

function namesEqual(a: string, b: string): boolean {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

function historyKey(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

/** اسم واجهة يصلح يتلزق في مسار /sys من غير ما يطلع برّه المجلد */
function isSafeIfaceName(name: string): boolean {
  return /^[A-Za-z0-9._:-]{1,64}$/.test(name)
}

function mapOperState(raw: unknown): NetOperState {
  if (typeof raw !== 'string') return 'unknown'
  const s = raw.trim().toLowerCase()
  if (s === 'up' || s === 'connected' || s === 'running') return 'up'
  if (
    s === 'down' ||
    s === 'disconnected' ||
    s === 'disabled' ||
    s === 'notpresent' ||
    s === 'not present' ||
    s === 'lowerlayerdown'
  ) {
    return 'down'
  }
  return 'unknown'
}

function sanitizeSpeed(mbps: number | null): number | null {
  if (mbps === null || mbps <= 0 || mbps > MAX_SANE_SPEED_MBPS) return null
  return Math.round(mbps * 10) / 10
}

/** "1 Gbps" / "100 Mbps" / "2.5 Gbps" → Mbps */
function parseLinkSpeedText(raw: string): number | null {
  const m = /([\d.]+)\s*(gbps|mbps|kbps|bps)/i.exec(raw.trim())
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 0) return null
  const unit = m[2].toLowerCase()
  const mbps =
    unit === 'gbps' ? n * 1000 : unit === 'mbps' ? n : unit === 'kbps' ? n / 1000 : n / 1_000_000
  return sanitizeSpeed(mbps)
}

function sumKnown(parts: Array<number | null>): number | null {
  let total = 0
  let any = false
  for (const p of parts) {
    if (p === null) continue
    any = true
    total += p
  }
  return any ? total : null
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (v && typeof v === 'object') return [v]
  return []
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

type SystemInformation = {
  networkInterfaces: () => Promise<SiIface[]>
  networkStats: (iface?: string) => Promise<SiStat[]>
  networkGatewayDefault: () => Promise<{
    gateway?: string | null
    interface?: string | null
  }>
}

type SiIface = {
  iface?: string
  operstate?: string
  speed?: number | null
  virtual?: boolean
  internal?: boolean
  default?: boolean
}

type SiStat = {
  iface?: string
  operstate?: string
  rx_bytes?: number
  tx_bytes?: number
  rx_dropped?: number
  tx_dropped?: number
  rx_errors?: number
  tx_errors?: number
  rx_packets?: number
  tx_packets?: number
}

/** تحميل systeminformation بشكل آمن مع CJS/ESM — نفس أسلوب disk.ts */
async function loadSi(): Promise<SystemInformation> {
  const mod = (await import('systeminformation')) as unknown as {
    default?: SystemInformation
  } & SystemInformation
  return mod.default ?? mod
}

// ------------------------------------------------------------------
// استبعاد الواجهات الوهمية
// ------------------------------------------------------------------

/**
 * أنماط تُشوّه قياس الخط الفعلي.
 * النفق المضبوط (wg0 / tun0 الخاص بالـ Agent) يتشال قبل هذا الاختبار
 * ويتتحط في snapshot.tunnel مش هنا.
 *
 * bond / team / vlan / eth / enp / ens متعمّدين برّه القائمة: دول روابط حقيقية.
 */
const VIRTUAL_NAME = [
  /^lo\d*$/,
  /^loopback/,
  /^docker\d*$/,
  /^veth/i,
  /^br$/,
  /^br-.+/,
  /^br\d+/,
  /^virbr/,
  /^virbr\d*/,
  /^tun/,
  /^tap/,
  /^sit\d*$/,
  /^dummy/,
  /^ifb/,
  /^kube/,
  /^cni/,
  /^flannel/,
  /^cali/,
  /^lxc/,
  /^vxlan/,
  /^geneve/,
  /^gretap/,
  /^gre\d*$/,
  /^ip6tnl/,
  /^ip6gre/,
  /^vti/,
  /^wg\d*$/,
  /^tailscale/,
  /^zt[a-z0-9]/,
  /^zerotier/,
  /^vboxnet/,
  /^vmnet/,
  /^vethernet/,
  /^bluetooth/,
  /^awdl/,
  /^llw/,
  /^utun/,
  /^gif\d*$/,
  /^stf\d*$/,
  /^macvlan/,
  /^ipvlan/,
  /^bridge\d*$/,
  /loopback/,
  /isatap/,
  /teredo/,
  /6to4/,
  /vmware/,
  /virtualbox/,
  /hyper-v/,
  /miniport/,
  /pseudo/,
  /npcap/,
  /\bwsl\b/,
]

function nameIsVirtual(name: string): boolean {
  const n = name.trim().toLowerCase()
  if (!n) return true
  return VIRTUAL_NAME.some((re) => re.test(n))
}

// ------------------------------------------------------------------
// counterReset
// ------------------------------------------------------------------

function countersDecreased(prev: NetCounterBaseline, cur: NetCounterBaseline): boolean {
  const pairs: Array<[number | null | undefined, number | null]> = [
    [prev.rxBytes, cur.rxBytes],
    [prev.txBytes, cur.txBytes],
    [prev.rxPackets, cur.rxPackets],
    [prev.txPackets, cur.txPackets],
  ]
  return pairs.some(([p, c]) => p != null && c != null && c < p)
}

/**
 * يعيد true لو العداد نقص، أو لو ifindex اتغيّر لنفس الاسم
 * (الواجهة اتعملت من جديد والعدادات ممكن تبقى أصغر أو حتى أكبر بالصدفة).
 */
function isCounterReset(prev: StoredBaseline | undefined, cur: NetIfaceReading): boolean {
  if (!prev) return false
  if (prev.ifindex != null && cur.ifindex != null && prev.ifindex !== cur.ifindex) {
    return true
  }
  return countersDecreased(prev, cur)
}

function toStored(r: NetIfaceReading): StoredBaseline {
  return {
    interfaceName: r.interfaceName,
    ifindex: r.ifindex,
    rxBytes: r.rxBytes,
    txBytes: r.txBytes,
    rxPackets: r.rxPackets,
    txPackets: r.txPackets,
  }
}

/**
 * previous الممرَّر من الـ sampler له الأولوية (هو مالك الخط الزمني).
 * من غيره نستخدم آخر قراءة شافها هذا الملف.
 * بعد المقارنة نحدّث الذاكرة الداخلية عشان النبضة الجاية.
 */
function applyCounterResets(
  readings: NetIfaceReading[],
  previous: readonly NetCounterBaseline[] | null | undefined,
): void {
  const external = previous != null
  const fromCaller = new Map<string, StoredBaseline>()
  if (external) {
    for (const b of previous) {
      if (!b.interfaceName) continue
      fromCaller.set(historyKey(b.interfaceName), {
        interfaceName: b.interfaceName,
        ifindex: b.ifindex ?? null,
        rxBytes: b.rxBytes,
        txBytes: b.txBytes,
        rxPackets: b.rxPackets,
        txPackets: b.txPackets,
      })
    }
  }

  for (const r of readings) {
    const name = r.interfaceName
    if (!name) {
      r.counterReset = false
      continue
    }
    const key = historyKey(name)
    const prev = external ? fromCaller.get(key) : previousByIface.get(key)
    r.counterReset = isCounterReset(prev, r)
  }

  for (const r of readings) {
    if (!r.interfaceName) continue
    previousByIface.set(historyKey(r.interfaceName), toStored(r))
  }
}

// ------------------------------------------------------------------
// Linux: /proc/net/dev + sysfs
// ------------------------------------------------------------------

/**
 * سطر /proc/net/dev بعد الـ ":" :
 *   rx bytes, packets, errs, drop, fifo, frame, compressed, multicast,
 *   tx bytes, packets, errs, drop, ...
 */
function parseProcNetDev(text: string): RawIface[] {
  const out: RawIface[] = []
  const lines = text.split('\n')
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const name = line.slice(0, colon).trim()
    if (!name || name.includes('|')) continue
    const parts = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
    if (parts.length < 12) continue
    out.push({
      name,
      ifindex: null,
      rxBytes: toNum(parts[0]),
      rxPackets: toNum(parts[1]),
      rxErrors: toNum(parts[2]),
      rxDropped: toNum(parts[3]),
      txBytes: toNum(parts[8]),
      txPackets: toNum(parts[9]),
      txErrors: toNum(parts[10]),
      txDropped: toNum(parts[11]),
      operState: 'unknown',
      linkSpeedMbps: null,
      virtualHint: false,
    })
  }
  return out
}

async function enrichFromSysfs(iface: RawIface): Promise<void> {
  if (!isSafeIfaceName(iface.name)) return
  const base = `/sys/class/net/${iface.name}`

  const oper = await readText(`${base}/operstate`)
  const carrier = await readText(`${base}/carrier`)
  if (oper) iface.operState = mapOperState(oper)
  if (iface.operState === 'unknown' && carrier) {
    const c = carrier.trim()
    if (c === '1') iface.operState = 'up'
    else if (c === '0') iface.operState = 'down'
  }

  const speed = await readText(`${base}/speed`)
  if (speed) iface.linkSpeedMbps = sanitizeSpeed(toNum(speed.trim()))

  const ifindex = await readText(`${base}/ifindex`)
  if (ifindex) iface.ifindex = toNum(ifindex.trim())
}

async function readProcCounters(): Promise<RawIface[] | null> {
  const text = await readText('/proc/net/dev')
  if (text === null) return null
  const rows = parseProcNetDev(text)
  if (rows.length === 0) return null
  await Promise.all(rows.map((row) => enrichFromSysfs(row)))
  return rows
}

// ------------------------------------------------------------------
// Linux: default route
// ------------------------------------------------------------------

/** /proc/net/route — Destination 00000000 = default. Metric عمود عشري. */
function parseProcIpv4Routes(text: string): RouteCand[] {
  const out: RouteCand[] = []
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 7) continue
    if (cols[0].toLowerCase() === 'iface') continue
    if (cols[1].toLowerCase() !== '00000000') continue
    const flags = Number.parseInt(cols[3], 16)
    // RTF_UP = 0x1 — سطر من غير العلم مش مسار شغّال
    if (Number.isFinite(flags) && (flags & 0x1) === 0) continue
    const metric = toNum(cols[6]) ?? 0
    if (!cols[0]) continue
    out.push({ iface: cols[0], metric, family: 4 })
  }
  return out
}

/**
 * /proc/net/ipv6_route:
 *   dest destPlen src srcPlen gateway metric refcnt use flags iface
 *   dest كله أصفار و destPlen = 0 → default
 */
function parseProcIpv6Routes(text: string): RouteCand[] {
  const out: RouteCand[] = []
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 10) continue
    const dest = cols[0].toLowerCase()
    const plen = Number.parseInt(cols[1], 16)
    if (!/^0+$/.test(dest) || plen !== 0) continue
    const metric = Number.parseInt(cols[5], 16)
    const iface = cols[9]
    if (!iface) continue
    out.push({
      iface,
      metric: Number.isFinite(metric) ? metric : 0,
      family: 6,
    })
  }
  return out
}

function parseIpDefaultLines(text: string, family: 4 | 6): RouteCand[] {
  const out: RouteCand[] = []
  for (const line of text.split('\n')) {
    if (!/^\s*default\b/.test(line)) continue
    const dev = /\bdev\s+(\S+)/.exec(line)
    if (!dev) continue
    const metric = /\bmetric\s+(\d+)/.exec(line)
    out.push({
      iface: dev[1],
      metric: metric ? Number(metric[1]) : 0,
      family,
    })
  }
  return out
}

function parseIpRouteGetDev(text: string, family: 4 | 6): RouteCand[] {
  const dev = /\bdev\s+(\S+)/.exec(text)
  if (!dev) return []
  return [{ iface: dev[1], metric: 0, family }]
}

async function execIp(args: string[]): Promise<string | null> {
  try {
    const res = await execFileAsync('ip', args, {
      timeout: IP_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    })
    return res.stdout
  } catch (e) {
    const partial = (e as { stdout?: unknown }).stdout
    if (typeof partial === 'string' && partial.trim() !== '') return partial
    return null
  }
}

/** يُستدعى فقط لما /proc ما فيهوش default — عشان ما نشغّلش ip كل نبضة */
async function readIpDefaultRoutes(warnings: string[]): Promise<RouteCand[]> {
  const routes: RouteCand[] = []
  const v4 = await execIp(['-4', 'route', 'show', 'default'])
  const v6 = await execIp(['-6', 'route', 'show', 'default'])
  if (v4 === null && v6 === null) {
    warnings.push('ip route unavailable and /proc has no default route')
  }
  if (v4) routes.push(...parseIpDefaultLines(v4, 4))
  if (v6) routes.push(...parseIpDefaultLines(v6, 6))
  if (routes.length > 0) return routes

  // lookup محلي في جدول التوجيه — مش بيبعث باكتات
  const get4 = await execIp(['route', 'get', '1.1.1.1'])
  const get6 = await execIp(['-6', 'route', 'get', '2606:4700:4700::1111'])
  if (get4) routes.push(...parseIpRouteGetDev(get4, 4))
  if (get6) routes.push(...parseIpRouteGetDev(get6, 6))
  return routes
}

async function readLinuxDefaultRoutes(warnings: string[]): Promise<RouteCand[]> {
  const routes: RouteCand[] = []
  const v4text = await readText('/proc/net/route')
  const v6text = await readText('/proc/net/ipv6_route')
  if (v4text === null && v6text === null) {
    warnings.push('/proc/net/route and /proc/net/ipv6_route unreadable')
  }
  if (v4text) routes.push(...parseProcIpv4Routes(v4text))
  if (v6text) routes.push(...parseProcIpv6Routes(v6text))
  if (routes.length > 0) return routes
  return readIpDefaultRoutes(warnings)
}

// ------------------------------------------------------------------
// systeminformation — Windows، و fallback لباقي الأنظمة
// ------------------------------------------------------------------

function siStatToPartial(stat: SiStat): Partial<RawIface> & { name: string } | null {
  const name = stat.iface?.trim()
  if (!name) return null
  return {
    name,
    rxBytes: toNum(stat.rx_bytes),
    txBytes: toNum(stat.tx_bytes),
    rxPackets: toNum(stat.rx_packets),
    txPackets: toNum(stat.tx_packets),
    rxErrors: toNum(stat.rx_errors),
    txErrors: toNum(stat.tx_errors),
    rxDropped: toNum(stat.rx_dropped),
    txDropped: toNum(stat.tx_dropped),
    operState: mapOperState(stat.operstate),
  }
}

function emptyRaw(name: string): RawIface {
  return {
    name,
    ifindex: null,
    rxBytes: null,
    txBytes: null,
    rxPackets: null,
    txPackets: null,
    rxErrors: null,
    txErrors: null,
    rxDropped: null,
    txDropped: null,
    operState: 'unknown',
    linkSpeedMbps: null,
    virtualHint: false,
  }
}

async function readViaSysinfo(
  warnings: string[],
): Promise<{ ifaces: RawIface[]; hintedDefault: string | null } | null> {
  let si: SystemInformation
  try {
    si = await loadSi()
  } catch (e) {
    warnings.push(`systeminformation import failed: ${errMsg(e)}`)
    return null
  }

  let listed: SiIface[] = []
  try {
    listed = await withTimeout(si.networkInterfaces(), SOURCE_TIMEOUT_MS, 'networkInterfaces')
  } catch (e) {
    warnings.push(`networkInterfaces failed: ${errMsg(e)}`)
  }

  let stats: SiStat[] = []
  try {
    stats = await withTimeout(si.networkStats(), SOURCE_TIMEOUT_MS, 'networkStats')
  } catch (e) {
    warnings.push(`networkStats failed: ${errMsg(e)}`)
  }

  let hintedDefault: string | null = null
  try {
    const gw = await withTimeout(
      si.networkGatewayDefault(),
      SOURCE_TIMEOUT_MS,
      'networkGatewayDefault',
    )
    const name = gw?.interface?.trim()
    if (name) hintedDefault = name
  } catch (e) {
    warnings.push(`networkGatewayDefault failed (non-fatal): ${errMsg(e)}`)
  }

  const byName = new Map<string, RawIface>()
  for (const row of listed) {
    const name = row.iface?.trim()
    if (!name) continue
    const cur = byName.get(historyKey(name)) ?? emptyRaw(name)
    cur.operState = mapOperState(row.operstate)
    cur.linkSpeedMbps = sanitizeSpeed(toNum(row.speed))
    cur.virtualHint = row.virtual === true || row.internal === true
    byName.set(historyKey(name), cur)
    if (!hintedDefault && row.default === true) hintedDefault = name
  }

  for (const stat of stats) {
    const part = siStatToPartial(stat)
    if (!part) continue
    const cur = byName.get(historyKey(part.name)) ?? emptyRaw(part.name)
    cur.rxBytes = part.rxBytes ?? cur.rxBytes
    cur.txBytes = part.txBytes ?? cur.txBytes
    cur.rxPackets = part.rxPackets ?? cur.rxPackets
    cur.txPackets = part.txPackets ?? cur.txPackets
    cur.rxErrors = part.rxErrors ?? cur.rxErrors
    cur.txErrors = part.txErrors ?? cur.txErrors
    cur.rxDropped = part.rxDropped ?? cur.rxDropped
    cur.txDropped = part.txDropped ?? cur.txDropped
    if (cur.operState === 'unknown' && part.operState) cur.operState = part.operState
    byName.set(historyKey(part.name), cur)
  }

  const ifaces = [...byName.values()]
  if (ifaces.length === 0) return null
  return { ifaces, hintedDefault }
}

function packetsMissing(ifaces: RawIface[]): boolean {
  return ifaces.every((i) => i.rxPackets === null && i.txPackets === null)
}

// ------------------------------------------------------------------
// Windows fallback: Get-NetAdapter + Statistics + Route
// ------------------------------------------------------------------

type PsAdapter = {
  Name?: unknown
  Status?: unknown
  LinkSpeed?: unknown
  ifIndex?: unknown
  Virtual?: unknown
  HardwareInterface?: unknown
}

type PsStat = {
  Name?: unknown
  ReceivedBytes?: unknown
  SentBytes?: unknown
  ReceivedUnicastPackets?: unknown
  ReceivedMulticastPackets?: unknown
  ReceivedBroadcastPackets?: unknown
  SentUnicastPackets?: unknown
  SentMulticastPackets?: unknown
  SentBroadcastPackets?: unknown
  ReceivedPacketErrors?: unknown
  OutboundPacketErrors?: unknown
  ReceivedDiscardedPackets?: unknown
  OutboundDiscardedPackets?: unknown
}

type PsRoute = {
  InterfaceAlias?: unknown
  RouteMetric?: unknown
}

async function readViaPowerShell(): Promise<{ ifaces: RawIface[]; routes: RouteCand[] }> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Select-Object Name,Status,LinkSpeed,ifIndex,Virtual,HardwareInterface)',
    '$stats = @(Get-NetAdapterStatistics -ErrorAction SilentlyContinue | Select-Object Name,ReceivedBytes,SentBytes,ReceivedUnicastPackets,ReceivedMulticastPackets,ReceivedBroadcastPackets,SentUnicastPackets,SentMulticastPackets,SentBroadcastPackets,ReceivedPacketErrors,OutboundPacketErrors,ReceivedDiscardedPackets,OutboundDiscardedPackets)',
    "$v4 = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object InterfaceAlias,RouteMetric)",
    "$v6 = @(Get-NetRoute -AddressFamily IPv6 -DestinationPrefix '::/0' -ErrorAction SilentlyContinue | Select-Object InterfaceAlias,RouteMetric)",
    '[PSCustomObject]@{ adapters = $adapters; stats = $stats; routes4 = $v4; routes6 = $v6 } | ConvertTo-Json -Compress -Depth 5',
  ].join('; ')

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  )

  const text = stdout.trim().replace(/^\uFEFF/, '')
  if (!text) return { ifaces: [], routes: [] }
  const parsed = JSON.parse(text) as {
    adapters?: unknown
    stats?: unknown
    routes4?: unknown
    routes6?: unknown
  }

  const byName = new Map<string, RawIface>()
  for (const row of asArray(parsed.adapters) as PsAdapter[]) {
    const name = typeof row.Name === 'string' ? row.Name.trim() : ''
    if (!name) continue
    const cur = emptyRaw(name)
    cur.operState = mapOperState(row.Status)
    cur.ifindex = toNum(row.ifIndex)
    cur.linkSpeedMbps =
      typeof row.LinkSpeed === 'string' ? parseLinkSpeedText(row.LinkSpeed) : null
    cur.virtualHint = row.Virtual === true
    byName.set(historyKey(name), cur)
  }

  for (const row of asArray(parsed.stats) as PsStat[]) {
    const name = typeof row.Name === 'string' ? row.Name.trim() : ''
    if (!name) continue
    const cur = byName.get(historyKey(name)) ?? emptyRaw(name)
    cur.rxBytes = toNum(row.ReceivedBytes)
    cur.txBytes = toNum(row.SentBytes)
    cur.rxPackets = sumKnown([
      toNum(row.ReceivedUnicastPackets),
      toNum(row.ReceivedMulticastPackets),
      toNum(row.ReceivedBroadcastPackets),
    ])
    cur.txPackets = sumKnown([
      toNum(row.SentUnicastPackets),
      toNum(row.SentMulticastPackets),
      toNum(row.SentBroadcastPackets),
    ])
    cur.rxErrors = toNum(row.ReceivedPacketErrors)
    cur.txErrors = toNum(row.OutboundPacketErrors)
    cur.rxDropped = toNum(row.ReceivedDiscardedPackets)
    cur.txDropped = toNum(row.OutboundDiscardedPackets)
    byName.set(historyKey(name), cur)
  }

  const routes: RouteCand[] = []
  const pushRoutes = (rows: unknown, family: 4 | 6) => {
    for (const row of asArray(rows) as PsRoute[]) {
      const iface = typeof row.InterfaceAlias === 'string' ? row.InterfaceAlias.trim() : ''
      if (!iface) continue
      routes.push({ iface, metric: toNum(row.RouteMetric) ?? 0, family })
    }
  }
  pushRoutes(parsed.routes4, 4)
  pushRoutes(parsed.routes6, 6)

  return { ifaces: [...byName.values()], routes }
}

/** يكمّل packets/errors/dropped الناقصة من غير ما يمسح عدادات البايت الموجودة */
function mergePacketGaps(target: RawIface[], extra: RawIface[]): boolean {
  const byName = new Map(extra.map((i) => [historyKey(i.name), i]))
  let filled = false
  for (const iface of target) {
    const src = byName.get(historyKey(iface.name))
    if (!src) continue
    const fill = <K extends keyof RawIface>(key: K) => {
      if (iface[key] == null && src[key] != null) {
        iface[key] = src[key]
        filled = true
      }
    }
    fill('rxPackets')
    fill('txPackets')
    fill('rxErrors')
    fill('txErrors')
    fill('rxDropped')
    fill('txDropped')
    fill('rxBytes')
    fill('txBytes')
    if (iface.operState === 'unknown' && src.operState !== 'unknown') iface.operState = src.operState
    if (iface.linkSpeedMbps === null && src.linkSpeedMbps !== null) {
      iface.linkSpeedMbps = src.linkSpeedMbps
    }
    if (iface.ifindex === null && src.ifindex !== null) iface.ifindex = src.ifindex
  }
  return filled
}

// ------------------------------------------------------------------
// تجميع / اختيار الواجهة العامّة
// ------------------------------------------------------------------

function dedupeRaw(list: RawIface[], warnings: string[]): RawIface[] {
  const best = new Map<string, RawIface>()
  for (const item of list) {
    const key = historyKey(item.name)
    const cur = best.get(key)
    if (!cur) {
      best.set(key, item)
      continue
    }
    warnings.push(`duplicate interface "${item.name}" — kept the reading with higher counters`)
    const score = (r: RawIface) => (r.rxBytes ?? 0) + (r.txBytes ?? 0)
    if (score(item) >= score(cur)) best.set(key, item)
  }
  return [...best.values()]
}

function toReading(raw: RawIface, source: MetricsSource, at: string): NetIfaceReading {
  return {
    interfaceName: raw.name,
    ifindex: raw.ifindex,
    rxBytes: raw.rxBytes,
    txBytes: raw.txBytes,
    rxPackets: raw.rxPackets,
    txPackets: raw.txPackets,
    rxErrors: raw.rxErrors,
    txErrors: raw.txErrors,
    rxDropped: raw.rxDropped,
    txDropped: raw.txDropped,
    operState: raw.operState,
    linkSpeedMbps: raw.linkSpeedMbps,
    counterReset: false,
    source,
    at,
  }
}

function splitRealAndTunnel(
  raws: RawIface[],
  tunnelName: string,
  source: MetricsSource,
  at: string,
  routeNames: readonly string[],
  warnings: string[],
): { interfaces: NetIfaceReading[]; tunnel: NetIfaceReading | null } {
  const interfaces: NetIfaceReading[] = []
  const hintOnly: NetIfaceReading[] = []
  let tunnel: NetIfaceReading | null = null
  // كارت الـ default route يتساب حتى لو النظام علّمه virtual (Hyper-V / بعض الـ VPS)
  const routed = new Set(routeNames.map((n) => historyKey(n)))

  for (const raw of raws) {
    if (namesEqual(raw.name, tunnelName)) {
      tunnel = toReading(raw, source, at)
      continue
    }
    const byName = nameIsVirtual(raw.name)
    const reading = toReading(raw, source, at)
    if (byName) continue
    if (!raw.virtualHint || routed.has(historyKey(raw.name))) interfaces.push(reading)
    else hintOnly.push(reading)
  }

  // VPS على Hyper-V أحيانًا يعلّم الكارت الوحيد virtual. منرميهوش لو مفيش غيره.
  if (interfaces.length === 0 && hintOnly.length > 0) {
    warnings.push(
      'every interface was flagged virtual by the OS — keeping non-matching names as a fallback',
    )
    interfaces.push(...hintOnly)
  }

  interfaces.sort((a, b) => (a.interfaceName ?? '').localeCompare(b.interfaceName ?? ''))
  return { interfaces, tunnel }
}

function findIface(list: NetIfaceReading[], name: string): NetIfaceReading | null {
  return list.find((i) => i.interfaceName != null && namesEqual(i.interfaceName, name)) ?? null
}

/**
 * الأقل metric يكسّب. تعادل → IPv4 قبل IPv6.
 * مسار النفق (wg0) بيتجاهل حتى لو هو الـ default: باكتاته ماشية فوق الكارت الحقيقي.
 */
function choosePrimary(
  interfaces: NetIfaceReading[],
  routes: RouteCand[],
  hintedDefault: string | null,
  preferred: string | undefined,
  tunnelName: string,
  warnings: string[],
): NetIfaceReading | null {
  if (interfaces.length === 0) return null

  if (preferred) {
    if (namesEqual(preferred, tunnelName)) {
      warnings.push(
        `interfaceName "${preferred}" is the agent tunnel — choosing the public interface instead`,
      )
    } else {
      const hit = findIface(interfaces, preferred)
      if (hit) return hit
      warnings.push(
        `interfaceName "${preferred}" not found among real interfaces — using the default route`,
      )
    }
  }

  const ordered = [...routes].sort((a, b) => a.metric - b.metric || a.family - b.family)
  for (const route of ordered) {
    if (namesEqual(route.iface, tunnelName) || nameIsVirtual(route.iface)) continue
    const hit = findIface(interfaces, route.iface)
    if (hit) return hit
  }

  if (hintedDefault && !namesEqual(hintedDefault, tunnelName) && !nameIsVirtual(hintedDefault)) {
    const hit = findIface(interfaces, hintedDefault)
    if (hit) return hit
  }

  warnings.push(
    'no usable default route — primary is the up interface with the highest raw counters',
  )
  return fallbackPrimary(interfaces)
}

/** up أولًا، ثم أكبر عداد تراكمي، ثم أعلى سرعة رابط. مش أول عنصر في القائمة. */
function fallbackPrimary(interfaces: NetIfaceReading[]): NetIfaceReading {
  const rank = (i: NetIfaceReading): number => {
    if (i.operState === 'up') return 2
    if (i.operState === 'unknown') return 1
    return 0
  }
  return [...interfaces].sort((a, b) => {
    const byState = rank(b) - rank(a)
    if (byState !== 0) return byState
    const bytesA = (a.rxBytes ?? 0) + (a.txBytes ?? 0)
    const bytesB = (b.rxBytes ?? 0) + (b.txBytes ?? 0)
    if (bytesB !== bytesA) return bytesB - bytesA
    return (b.linkSpeedMbps ?? -1) - (a.linkSpeedMbps ?? -1)
  })[0]
}

function emptyReading(at: string): NetCountersReading {
  return {
    interfaceName: null,
    rxBytes: null,
    txBytes: null,
    rxPackets: null,
    txPackets: null,
    rxErrors: null,
    txErrors: null,
    rxDropped: null,
    txDropped: null,
    operState: 'unknown',
    linkSpeedMbps: null,
    counterReset: false,
    source: 'unknown',
    at,
  }
}

function emptySnapshot(warnings: string[], at: string): NetSnapshot {
  return {
    interfaces: [],
    primary: null,
    tunnel: null,
    tunnelRxBytes: null,
    tunnelTxBytes: null,
    source: 'unknown',
    at,
    warnings,
  }
}

// ------------------------------------------------------------------
// بناء اللقطة
// ------------------------------------------------------------------

type Collected = {
  ifaces: RawIface[]
  source: MetricsSource
  routes: RouteCand[]
  hintedDefault: string | null
}

async function collectRaw(warnings: string[]): Promise<Collected | null> {
  if (process.platform === 'linux') {
    try {
      const proc = await readProcCounters()
      if (proc && proc.length > 0) {
        const routes = await readLinuxDefaultRoutes(warnings)
        return { ifaces: proc, source: 'proc', routes, hintedDefault: null }
      }
      warnings.push('/proc/net/dev missing or empty — falling back')
    } catch (e) {
      warnings.push(`/proc/net/dev failed: ${errMsg(e)}`)
    }
  }

  const si = await readViaSysinfo(warnings)
  if (si && si.ifaces.length > 0) {
    const collected: Collected = {
      ifaces: si.ifaces,
      source: 'systeminformation',
      routes: [],
      hintedDefault: si.hintedDefault,
    }

    // على ويندوز networkStats غالبًا من غير packets — نكمّل من Get-NetAdapterStatistics
    if (process.platform === 'win32' && packetsMissing(si.ifaces)) {
      try {
        const ps = await readViaPowerShell()
        if (ps.routes.length > 0) collected.routes = ps.routes
        const filled = mergePacketGaps(si.ifaces, ps.ifaces)
        if (filled) warnings.push('packet counters filled from Get-NetAdapterStatistics')
        else warnings.push('packet counters unavailable on this Windows reading')
      } catch (e) {
        warnings.push(`powershell packet fallback failed: ${errMsg(e)}`)
      }
    }
    return collected
  }

  if (process.platform === 'win32') {
    try {
      const ps = await readViaPowerShell()
      if (ps.ifaces.length > 0) {
        return {
          ifaces: ps.ifaces,
          source: 'wmi',
          routes: ps.routes,
          hintedDefault: null,
        }
      }
      warnings.push('powershell: no adapters returned')
    } catch (e) {
      warnings.push(`powershell failed: ${errMsg(e)}`)
    }
  }

  return null
}

function buildSnapshot(
  collected: Collected,
  options: NetReadOptions,
  warnings: string[],
  at: string,
): NetSnapshot {
  const tunnelName = options.tunnelInterface?.trim() || DEFAULT_TUNNEL_INTERFACE
  const preferred = options.interfaceName?.trim() || undefined
  const raws = dedupeRaw(collected.ifaces, warnings)
  const routeNames = [
    ...collected.routes.map((r) => r.iface),
    ...(collected.hintedDefault ? [collected.hintedDefault] : []),
  ]
  const { interfaces, tunnel } = splitRealAndTunnel(
    raws,
    tunnelName,
    collected.source,
    at,
    routeNames,
    warnings,
  )

  if (!tunnel) {
    warnings.push(`tunnel interface "${tunnelName}" not found`)
  } else if (tunnel.interfaceName && !nameIsVirtual(tunnel.interfaceName)) {
    warnings.push(
      `tunnel interface "${tunnelName}" does not look like a tunnel NIC — check ZP_WG_INTERFACE`,
    )
  }

  const primary = choosePrimary(
    interfaces,
    collected.routes,
    collected.hintedDefault,
    preferred,
    tunnelName,
    warnings,
  )

  applyCounterResets(tunnel ? [...interfaces, tunnel] : interfaces, options.previous)

  return {
    interfaces,
    primary,
    tunnel,
    tunnelRxBytes: tunnel?.rxBytes ?? null,
    tunnelTxBytes: tunnel?.txBytes ?? null,
    source: collected.source,
    at,
    warnings,
  }
}

// ------------------------------------------------------------------
// الواجهة العامة
// ------------------------------------------------------------------

/**
 * لقطة كاملة: كل الواجهات الحقيقية + الأساسية + النفق.
 * لا ترمي exception. لا تحسب bytes/sec.
 *
 * options.interfaceName: إجبار الواجهة العامّة (لو موجودة ومش النفق).
 * options.tunnelInterface: اسم نفق الـ Agent؛ الافتراضي wg0.
 * options.previous: خط أساس الـ sampler لكشف counterReset.
 */
export async function readAllNet(options: NetReadOptions = {}): Promise<NetSnapshot> {
  const warnings: string[] = []
  const at = metricsNowIso()
  try {
    const collected = await collectRaw(warnings)
    if (!collected) {
      warnings.push('all network sources failed — returning empty snapshot')
      return emptySnapshot(warnings, at)
    }
    return buildSnapshot(collected, options, warnings, at)
  } catch (e) {
    warnings.push(`network collect failed: ${errMsg(e)}`)
    return emptySnapshot(warnings, at)
  }
}

/**
 * اختصار للـ collector: عدادات الواجهة العامّة بالشكل المخزَّن في MetricsSnapshot.net.
 * لو مفيش واجهة، القراءة فاضية (nulls) ومش exception.
 * counterReset موجود على القراءة عشان الـ sampler ما يطلّعش معدل سالب.
 */
export async function readNet(options: NetReadOptions = {}): Promise<NetCountersReading> {
  const snap = await readAllNet(options)
  if (snap.primary) return snap.primary
  return emptyReading(snap.at)
}

export default {
  readAllNet,
  readNet,
  clearNetHistory,
}
