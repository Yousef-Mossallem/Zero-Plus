// ==================================================================
// Zero Plus - Simulations Personas
// ------------------------------------------------------------------
// بناء طلب محاكاة واحد: IP / UA / JA / path / Sim-JS / Sim-AI / device
// + برك IP تدعم Geo lookup حقيقي (ليس TEST-NET فقط)
// متوافق مع: simulations.schema · service.options · worker · الفرونت
// ==================================================================

import { randomBytes, createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { SimulationPersona } from './simulations.schema.js'
import type { PersonaWeights } from './simulations.schema.js'

// ------------------------------------------------------------------
// أنواع
// ------------------------------------------------------------------

export interface PersonaIpEntry {
  ip: string
  /** إن وُجد يُستخدم كتلميح؛ الـ Gateway يقدر يعتمد lookup الحقيقي */
  countryCode?: string
  label?: string
}

export interface PersonaRequestPlan {
  persona: SimulationPersona
  method: string
  path: string
  ip: string
  countryCode?: string
  userAgent: string
  deviceFingerprint: string
  ja4?: string
  ja3?: string
  /** pass | fail | skip — يُحترم في Gateway مع توكن المحاكاة فقط */
  simJs?: 'pass' | 'fail' | 'skip'
  /** 0..1 يمر كـ X-ZP-Sim-AI */
  aiScore: number
  headers: Record<string, string>
}

export interface BuildPersonaRequestInput {
  persona: SimulationPersona
  domain: string
  runId: string
  tokenHeader: string
  paths: string[]
  enableJaHeaders?: boolean
  aiMode?: 'auto' | 'fixed' | 'off'
  aiFixedScore?: number
  /** 0..1 تقدم الـ Run لتعديل بسيط */
  progress?: number
  sessionKey?: string
  rand?: () => number
  edgeToken?: string
}

// ------------------------------------------------------------------
// برك IP — عناوين عامة شائعة (lookup غالبًا ينجح)
// شرعي ≈ مزودي DNS/CDN معروفين · هجوم ≈ نطاقات سحابية شائعة
// يمكن توسيعها لاحقًا من ملف JSON
// ------------------------------------------------------------------

/** زوار “سكني/شرعي” تقريبي للديمو */
export const LEGIT_IP_POOL: PersonaIpEntry[] = [
  { ip: '1.1.1.1', countryCode: 'AU', label: 'cloudflare-dns' },
  { ip: '1.0.0.1', countryCode: 'AU', label: 'cloudflare-dns' },
  { ip: '8.8.8.8', countryCode: 'US', label: 'google-dns' },
  { ip: '8.8.4.4', countryCode: 'US', label: 'google-dns' },
  { ip: '9.9.9.9', countryCode: 'US', label: 'quad9' },
  { ip: '208.67.222.222', countryCode: 'US', label: 'opendns' },
  { ip: '208.67.220.220', countryCode: 'US', label: 'opendns' },
  { ip: '64.233.187.99', countryCode: 'US', label: 'google' },
  { ip: '142.250.185.78', countryCode: 'US', label: 'google' },
  { ip: '151.101.1.69', countryCode: 'US', label: 'fastly' },
  { ip: '104.16.132.229', countryCode: 'US', label: 'cloudflare' },
  { ip: '13.32.0.1', countryCode: 'US', label: 'amazon' },
  { ip: '20.54.0.1', countryCode: 'NL', label: 'azure' },
  { ip: '185.199.108.153', countryCode: 'US', label: 'github' },
  { ip: '140.82.121.4', countryCode: 'US', label: 'github' },
  { ip: '199.232.69.194', countryCode: 'US', label: 'fastly' },
  { ip: '41.128.0.1', countryCode: 'EG', label: 'eg-sample' },
  { ip: '156.208.0.1', countryCode: 'EG', label: 'eg-sample' },
  { ip: '197.135.0.1', countryCode: 'EG', label: 'eg-sample' },
  { ip: '102.41.0.1', countryCode: 'EG', label: 'eg-sample' },
  { ip: '5.10.0.1', countryCode: 'GB', label: 'ripee' },
  { ip: '81.2.69.144', countryCode: 'GB', label: 'uk' },
  { ip: '2.16.0.1', countryCode: 'IE', label: 'akamai' },
  { ip: '23.3.0.1', countryCode: 'US', label: 'akamai' },
  { ip: '31.13.64.1', countryCode: 'US', label: 'meta' },
  { ip: '157.240.0.1', countryCode: 'US', label: 'meta' },
  { ip: '17.253.0.1', countryCode: 'US', label: 'apple' },
  { ip: '36.3.0.1', countryCode: 'JP', label: 'jp' },
  { ip: '1.33.0.1', countryCode: 'JP', label: 'jp' },
  { ip: '101.44.0.1', countryCode: 'CN', label: 'cn' },
  { ip: '103.21.244.1', countryCode: 'AU', label: 'cf' },
  { ip: '188.114.96.1', countryCode: 'US', label: 'cf' },
  { ip: '216.58.211.14', countryCode: 'US', label: 'google' },
  { ip: '172.217.19.14', countryCode: 'US', label: 'google' },
  { ip: '104.244.42.1', countryCode: 'US', label: 'twitter' },
  { ip: '52.94.0.1', countryCode: 'US', label: 'aws' },
  { ip: '3.5.0.1', countryCode: 'US', label: 'aws' },
  { ip: '35.186.0.1', countryCode: 'US', label: 'gcp' },
  { ip: '34.64.0.1', countryCode: 'US', label: 'gcp' },
  { ip: '40.112.0.1', countryCode: 'IE', label: 'azure' },
]

/** مصادر “هجوم / سحابة / مركز بيانات” للديمو */
export const ATTACK_IP_POOL: PersonaIpEntry[] = [
  { ip: '45.33.32.1', countryCode: 'US', label: 'linode' },
  { ip: '45.79.0.1', countryCode: 'US', label: 'linode' },
  { ip: '139.162.0.1', countryCode: 'JP', label: 'linode' },
  { ip: '172.104.0.1', countryCode: 'US', label: 'linode' },
  { ip: '139.59.0.1', countryCode: 'IN', label: 'digitalocean' },
  { ip: '159.89.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '167.99.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '206.189.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '51.15.0.1', countryCode: 'FR', label: 'scaleway' },
  { ip: '163.172.0.1', countryCode: 'FR', label: 'scaleway' },
  { ip: '5.104.0.1', countryCode: 'DE', label: 'hetzner' },
  { ip: '78.46.0.1', countryCode: 'DE', label: 'hetzner' },
  { ip: '95.216.0.1', countryCode: 'FI', label: 'hetzner' },
  { ip: '135.181.0.1', countryCode: 'FI', label: 'hetzner' },
  { ip: '194.163.0.1', countryCode: 'DE', label: 'contabo' },
  { ip: '173.249.0.1', countryCode: 'DE', label: 'contabo' },
  { ip: '104.248.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '68.183.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '157.245.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '161.35.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '143.110.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '134.209.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '165.227.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '188.166.0.1', countryCode: 'NL', label: 'digitalocean' },
  { ip: '46.101.0.1', countryCode: 'GB', label: 'digitalocean' },
  { ip: '178.62.0.1', countryCode: 'GB', label: 'digitalocean' },
  { ip: '64.227.0.1', countryCode: 'IN', label: 'digitalocean' },
  { ip: '3.120.0.1', countryCode: 'DE', label: 'aws' },
  { ip: '18.184.0.1', countryCode: 'DE', label: 'aws' },
  { ip: '52.28.0.1', countryCode: 'DE', label: 'aws' },
  { ip: '35.156.0.1', countryCode: 'DE', label: 'aws' },
  { ip: '54.93.0.1', countryCode: 'DE', label: 'aws' },
  { ip: '13.48.0.1', countryCode: 'SE', label: 'aws' },
  { ip: '15.228.0.1', countryCode: 'BR', label: 'aws' },
  { ip: '43.205.0.1', countryCode: 'IN', label: 'aws' },
  { ip: '65.1.0.1', countryCode: 'IN', label: 'aws' },
  { ip: '34.93.0.1', countryCode: 'IN', label: 'gcp' },
  { ip: '35.244.0.1', countryCode: 'IN', label: 'gcp' },
  { ip: '47.88.0.1', countryCode: 'US', label: 'alibaba' },
  { ip: '47.74.0.1', countryCode: 'SG', label: 'alibaba' },
  { ip: '119.8.0.1', countryCode: 'HK', label: 'huawei' },
  { ip: '114.119.0.1', countryCode: 'SG', label: 'huawei' },
  { ip: '185.220.101.1', countryCode: 'DE', label: 'tor-like' },
  { ip: '185.220.102.1', countryCode: 'DE', label: 'tor-like' },
  { ip: '198.98.51.1', countryCode: 'US', label: 'vps' },
  { ip: '205.185.115.1', countryCode: 'US', label: 'vps' },
  { ip: '91.219.237.1', countryCode: 'NL', label: 'vps' },
  { ip: '45.9.148.1', countryCode: 'NL', label: 'vps' },
  { ip: '193.29.13.1', countryCode: 'RU', label: 'ru-vps' },
  { ip: '45.142.122.1', countryCode: 'RU', label: 'ru-vps' },
  { ip: '194.87.0.1', countryCode: 'RU', label: 'ru-vps' },
  { ip: '31.184.0.1', countryCode: 'RU', label: 'ru' },
  { ip: '103.149.0.1', countryCode: 'ID', label: 'id' },
  { ip: '103.75.0.1', countryCode: 'VN', label: 'vn' },
  { ip: '36.91.0.1', countryCode: 'ID', label: 'id' },
  { ip: '14.0.0.1', countryCode: 'HK', label: 'hk' },
  { ip: '112.133.0.1', countryCode: 'IN', label: 'in' },
  { ip: '27.0.0.1', countryCode: 'IN', label: 'in' },
  { ip: '223.27.0.1', countryCode: 'ID', label: 'id' },
  { ip: '118.99.0.1', countryCode: 'ID', label: 'id' },
  { ip: '103.10.0.1', countryCode: 'SG', label: 'sg' },
  { ip: '128.199.0.1', countryCode: 'SG', label: 'digitalocean' },
  { ip: '178.128.0.1', countryCode: 'SG', label: 'digitalocean' },
  { ip: '209.97.0.1', countryCode: 'SG', label: 'digitalocean' },
  { ip: '159.65.0.1', countryCode: 'SG', label: 'digitalocean' },
  { ip: '147.182.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '164.90.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '137.184.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '143.198.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '174.138.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '192.241.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '107.170.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '162.243.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '198.199.0.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '192.34.56.1', countryCode: 'US', label: 'digitalocean' },
  { ip: '37.139.0.1', countryCode: 'NL', label: 'digitalocean' },
  { ip: '5.189.0.1', countryCode: 'DE', label: 'contabo' },
  { ip: '213.136.0.1', countryCode: 'DE', label: 'contabo' },
  { ip: '80.241.0.1', countryCode: 'DE', label: 'contabo' },
  { ip: '185.2.0.1', countryCode: 'NL', label: 'vps' },
  { ip: '89.36.0.1', countryCode: 'RO', label: 'ro' },
  { ip: '94.177.0.1', countryCode: 'IT', label: 'it' },
  { ip: '185.125.0.1', countryCode: 'GB', label: 'canonical' },
  { ip: '91.189.0.1', countryCode: 'GB', label: 'canonical' },
]

const UA_BROWSER = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
]

const UA_BOT = [
  'curl/8.5.0',
  'python-requests/2.31.0',
  'Go-http-client/2.0',
  'Wget/1.21.4',
  'Java/17.0.9',
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
]

const JA4_OK = [
  't13d1516h2_8daaf6152771_e5627efa2ab1',
  't13d1517h2_8daaf6152771_b6f405a00624',
  't12d3107h2_e5627efa2ab1_8daaf6152771',
]

const JA3_OK = [
  '579ccef312d18482fc42e2b822ca2430',
  '773906b0efdefa24a7f2b8bb6749ae5c',
  '849d908c90ce395474bbb0bde9b1f4bc',
]

// ------------------------------------------------------------------
// Utils
// ------------------------------------------------------------------

function defaultRand(): number {
  return Math.random()
}

function pick<T>(arr: T[], rand: () => number): T {
  return arr[Math.floor(rand() * arr.length) % arr.length]!
}

function stableFp(key: string): string {
  return `fp_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

function randomFp(): string {
  return `fp_${randomBytes(8).toString('hex')}`
}

export function takeIpPool(
  kind: 'legit' | 'attack',
  size: number,
): PersonaIpEntry[] {
  const src = kind === 'legit' ? LEGIT_IP_POOL : ATTACK_IP_POOL
  if (size >= src.length) return [...src]
  return src.slice(0, Math.max(1, size))
}

export function selectPersonaByWeight(
  weights: PersonaWeights,
  rand: () => number = defaultRand,
): SimulationPersona {
  const entries = Object.entries(weights) as [SimulationPersona, number][]
  const total = entries.reduce((s, [, v]) => s + Math.max(0, v), 0)
  if (total <= 0) return 'legit_ok'
  let r = rand() * total
  for (const [k, v] of entries) {
    r -= Math.max(0, v)
    if (r <= 0) return k
  }
  return 'legit_ok'
}

// ------------------------------------------------------------------
// بناء خطة طلب كاملة
// ------------------------------------------------------------------

export function buildPersonaRequest(
  input: BuildPersonaRequestInput,
): PersonaRequestPlan {
  const rand = input.rand ?? defaultRand
  const paths =
    input.paths?.length > 0 ? input.paths : ['/', '/login', '/api/health']
  const sensitive = paths.filter(
    (p) =>
      /login|admin|signup|auth|checkout|password/i.test(p),
  )
  const aiMode = input.aiMode ?? 'auto'
  const fixed = input.aiFixedScore ?? 0.35

  const legit = LEGIT_IP_POOL
  const attack = ATTACK_IP_POOL

  let method = 'GET'
  let path = pick(paths, rand)
  let entry = pick(legit, rand)
  let userAgent = pick(UA_BROWSER, rand)
  let simJs: 'pass' | 'fail' | 'skip' | undefined = 'pass'
  let aiScore = 0.05 + rand() * 0.15
  let deviceFingerprint = input.sessionKey
    ? stableFp(input.sessionKey)
    : stableFp(`legit:${entry.ip}`)
  let ja4: string | undefined = pick(JA4_OK, rand)
  let ja3: string | undefined = pick(JA3_OK, rand)

  switch (input.persona) {
    case 'legit_ok':
      break
    case 'legit_sensitive':
      path = sensitive.length ? pick(sensitive, rand) : '/login'
      method = /login|signup|auth|password/i.test(path) ? 'POST' : 'GET'
      aiScore = 0.12 + rand() * 0.2
      break
    case 'rate_soft':
      entry = legit[0] ?? entry
      deviceFingerprint = stableFp(`rate-soft:${entry.ip}`)
      simJs = 'pass'
      break
    case 'rate_hard':
      entry = legit[0] ?? entry
      deviceFingerprint = stableFp(`rate-hard:${entry.ip}`)
      simJs = 'skip'
      aiScore = 0.35 + rand() * 0.25
      break
    case 'bot_ua':
      entry = pick(attack, rand)
      userAgent = pick(UA_BOT, rand)
      deviceFingerprint = randomFp()
      ja4 = undefined
      ja3 = undefined
      simJs = 'fail'
      aiScore = 0.55 + rand() * 0.35
      break
    case 'fail_js':
      entry = pick(attack, rand)
      simJs = 'fail'
      aiScore = 0.4 + rand() * 0.35
      deviceFingerprint = randomFp()
      break
    case 'pass_js':
      simJs = 'pass'
      path = pick(paths, rand)
      break
    case 'bad_ip':
      entry = pick(attack, rand)
      userAgent = pick(UA_BOT, rand)
      simJs = 'fail'
      aiScore = 0.65 + rand() * 0.3
      ja4 = 't13d0000h0_deadbeef0001_badc0ffee000'
      ja3 = undefined
      deviceFingerprint = randomFp()
      break
    default:
      break
  }

  if (aiMode === 'off') aiScore = 0
  else if (aiMode === 'fixed') aiScore = fixed
  aiScore = Math.min(1, Math.max(0, Number(aiScore.toFixed(3))))

  const headers: Record<string, string> = {
    Host: input.domain,
    'User-Agent': userAgent,
    Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    'X-Real-IP': entry.ip,
    'X-Forwarded-For': entry.ip,
    'X-ZP-Simulation': input.tokenHeader,
    'X-ZP-Sim-Run': input.runId,
    'X-ZP-Sim-Persona': input.persona,
    'X-ZP-Sim-AI': String(aiScore),
    'X-Device-Fingerprint': deviceFingerprint,
  }

  if (simJs) headers['X-ZP-Sim-JS'] = simJs

  // تلميح Geo اختياري — Gateway يقدر يقرأه فقط مع توكن محاكاة صالح
  if (entry.countryCode) {
    headers['X-ZP-Sim-Country'] = entry.countryCode
  }

  if (input.enableJaHeaders !== false && ja4) {
    headers['X-JA4'] = ja4
    if (ja3) headers['X-JA3'] = ja3
    headers['X-Edge-Server'] =
      input.edgeToken || process.env.ZP_EDGE_TOKEN || 'zeroplus-edge'
  }

  return {
    persona: input.persona,
    method,
    path,
    ip: entry.ip,
    countryCode: entry.countryCode,
    userAgent,
    deviceFingerprint,
    ja4,
    ja3,
    simJs,
    aiScore,
    headers,
  }
}

/**
 * عدد التكرارات لنفس الشخصية في دفعة (rate stress)
 */
export function personaRepeatCount(
  persona: SimulationPersona,
  rand: () => number = defaultRand,
): number {
  if (persona === 'rate_hard') return 3 + Math.floor(rand() * 5)
  if (persona === 'rate_soft') return 2 + Math.floor(rand() * 2)
  return 1
}

// ==================================================================
// Step 78 — Behavior personas (deterministic, synthetic)
// ------------------------------------------------------------------
// The Gateway Behavior protocol is gzip + unpadded base64url of a JSON
// envelope (gateway/src/behavior/contract.ts + decoder.ts). The wire
// format carries NO encryption, nonce, or authentication tag; this
// module mirrors that exact format and never invents a different one.
// The encoder lives here on purpose — the Gateway must never import it.
//
// Every session is generated from a deterministic seed with a bounded
// event count. Only synthetic data is produced; no real customer
// session is ever copied or replayed.
// ==================================================================

/**
 * Contract limits mirrored from gateway/src/behavior/contract.ts.
 * Kept as a local copy so the Backend never imports Gateway source.
 */
export const SIM_BEHAVIOR_CONTRACT = Object.freeze({
  cookieName: '__zp_tid',
  protocolVersion: 1,
  maxPayloadBytes: 64 * 1024,
  maxEventsPerBatch: 100,
  maxPathLength: 512,
  maxElementLabelLength: 200,
  maxTrackingIdLength: 64,
  maxSessionIdLength: 128,
  maxDwellMs: 86_400_000,
  maxScrollDepth: 100,
  minSeq: 1,
  maxEventAgeMs: 5 * 60 * 1000,
  maxFutureSkewMs: 60 * 1000,
  maxDistinctPages: 50,
  maxPathSegments: 20,
})

export const SIM_BEHAVIOR_EVENT_TYPES = [
  'page_view',
  'transition',
  'click',
  'scroll',
  'session_heartbeat',
] as const
export type SimBehaviorEventType = (typeof SIM_BEHAVIOR_EVENT_TYPES)[number]

export const SIM_BEHAVIOR_MODALITIES = [
  'unknown',
  'mouse',
  'touch',
  'keyboard',
] as const
export type SimBehaviorModality = (typeof SIM_BEHAVIOR_MODALITIES)[number]

export const SIM_BEHAVIOR_PERSONA_IDS = [
  'realistic_human',
  'linear_bot',
  'replay_bot',
  'unscripted_bot',
  'temporal_contradiction_bot',
  'touch_human',
] as const
export type SimBehaviorPersonaId = (typeof SIM_BEHAVIOR_PERSONA_IDS)[number]

export interface SimBehaviorEventData {
  path: string
  referrerPath?: string
  elementLabel?: string
  dwellMs?: number
  scrollDepth?: number
  rageClick?: boolean
  isEntry?: boolean
  isExit?: boolean
  longPause?: boolean
}

export interface SimBehaviorEvent {
  type: SimBehaviorEventType
  timestamp: string
  data: SimBehaviorEventData
}

/** Envelope accepted verbatim by the Gateway decoder. */
export interface SimBehaviorBatch {
  version: number
  trackingId: string
  sessionId: string
  seq: number
  modality: SimBehaviorModality
  sentAt: string
  events: SimBehaviorEvent[]
}

export interface SimBehaviorSession {
  persona: SimBehaviorPersonaId
  seed: number
  sessionIndex: number
  sessionId: string
  trackingId: string
  modality: SimBehaviorModality
  /** Ascending gateway page-request timestamps for the whole session. */
  pageRequestTimestampsMs: number[]
  batches: SimBehaviorBatch[]
  /** Human-readable description of the generated behaviour. */
  description: string
}

export interface GenerateBehaviorSessionOptions {
  persona: SimBehaviorPersonaId
  /** Deterministic seed; the same seed always yields the same session. */
  seed: number
  /** Distinguishes sessions produced from the same seed. */
  sessionIndex?: number
  /** Reference instant; all events are placed at or before it. */
  nowMs?: number
  batchesPerSession?: number
  batchSize?: number
}

export const SIM_BEHAVIOR_LIMITS = Object.freeze({
  minBatchesPerSession: 1,
  maxBatchesPerSession: 5,
  maxBatchSize: SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch,
  maxSessionSpanMs: 4 * 60 * 1000,
  minPageRequestsPerSession: 4,
})

// ------------------------------------------------------------------
// Deterministic random source
// ------------------------------------------------------------------

/** mulberry32 — small, fast, fully reproducible from a 32-bit seed. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Stable 32-bit seed derived from arbitrary parts. */
export function deriveBehaviorSeed(...parts: Array<string | number>): number {
  const digest = createHash('sha256').update(parts.join('|')).digest()
  return digest.readUInt32BE(0)
}

function intBetween(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1))
}

function rangeBetween(rand: () => number, min: number, max: number): number {
  return min + rand() * (max - min)
}

function isoAt(ms: number): string {
  return new Date(Math.round(ms)).toISOString()
}

const SIM_BEHAVIOR_PATHS = [
  '/',
  '/pricing',
  '/docs',
  '/blog',
  '/signup',
  '/checkout',
  '/account',
  '/search',
] as const

/** Plausible successor graph so human navigation stays coherent. */
const SIM_BEHAVIOR_SUCCESSORS: Record<string, readonly string[]> = {
  '/': ['/pricing', '/docs', '/blog', '/signup'],
  '/pricing': ['/signup', '/checkout', '/'],
  '/docs': ['/blog', '/pricing', '/'],
  '/blog': ['/docs', '/signup', '/'],
  '/signup': ['/checkout', '/account', '/'],
  '/checkout': ['/account', '/'],
  '/account': ['/', '/search'],
  '/search': ['/docs', '/blog', '/pricing'],
}

/** Element labels already inside the Gateway sanitizer allowlist. */
const SIM_BEHAVIOR_LABELS = [
  'button',
  'a',
  'summary',
  'label',
  'input:submit',
  'other',
] as const

interface PlannedVisit {
  path: string
  referrerPath?: string
  startMs: number
  dwellMs: number
  isEntry: boolean
  isExit: boolean
  longPause: boolean
  clicks: Array<{ offsetMs: number; label: string; rage: boolean }>
  scrolls: Array<{ offsetMs: number; depth: number }>
}

interface PlannedBatch {
  events: SimBehaviorEvent[]
  pageStartsMs: number[]
}

function nextHumanPath(rand: () => number, current: string): string {
  const successors = SIM_BEHAVIOR_SUCCESSORS[current]
  if (!successors || successors.length === 0) {
    return SIM_BEHAVIOR_PATHS[intBetween(rand, 0, SIM_BEHAVIOR_PATHS.length - 1)] ?? '/'
  }
  return successors[intBetween(rand, 0, successors.length - 1)] ?? '/'
}

function emitVisitEvents(visit: PlannedVisit): SimBehaviorEvent[] {
  const events: SimBehaviorEvent[] = []

  if (visit.referrerPath) {
    events.push({
      type: 'transition',
      timestamp: isoAt(visit.startMs),
      data: { path: visit.path, referrerPath: visit.referrerPath },
    })
  }

  const pageViewData: SimBehaviorEventData = { path: visit.path }
  if (visit.isEntry) pageViewData.isEntry = true
  events.push({
    type: 'page_view',
    timestamp: isoAt(visit.startMs),
    data: pageViewData,
  })

  for (const click of visit.clicks) {
    const data: SimBehaviorEventData = {
      path: visit.path,
      elementLabel: click.label,
    }
    if (click.rage) data.rageClick = true
    events.push({
      type: 'click',
      timestamp: isoAt(visit.startMs + click.offsetMs),
      data,
    })
  }

  for (const scroll of visit.scrolls) {
    events.push({
      type: 'scroll',
      timestamp: isoAt(visit.startMs + scroll.offsetMs),
      data: { path: visit.path, scrollDepth: scroll.depth },
    })
  }

  const heartbeatData: SimBehaviorEventData = {
    path: visit.path,
    dwellMs: visit.dwellMs,
  }
  if (visit.isExit) heartbeatData.isExit = true
  if (visit.longPause) heartbeatData.longPause = true
  events.push({
    type: 'session_heartbeat',
    timestamp: isoAt(visit.startMs + visit.dwellMs),
    data: heartbeatData,
  })

  return events
}

function sortEventsByTimestamp(events: SimBehaviorEvent[]): SimBehaviorEvent[] {
  return events
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const delta =
        Date.parse(a.event.timestamp) - Date.parse(b.event.timestamp)
      return delta !== 0 ? delta : a.index - b.index
    })
    .map((entry) => entry.event)
}

function toPlannedBatch(visits: PlannedVisit[]): PlannedBatch {
  const events: SimBehaviorEvent[] = []
  const pageStartsMs: number[] = []
  for (const visit of visits) {
    pageStartsMs.push(visit.startMs)
    events.push(...emitVisitEvents(visit))
  }
  return { events, pageStartsMs }
}

/**
 * The real tracker emits `scrollDepth` as a monotonic maximum per path.
 * Generated batches follow the same rule so the Gateway never sees a
 * depth that goes backwards.
 */
function enforceMonotonicScrollDepth(
  events: SimBehaviorEvent[],
): SimBehaviorEvent[] {
  const maxByPath = new Map<string, number>()
  return events.map((event) => {
    if (event.type !== 'scroll' || event.data.scrollDepth === undefined) {
      return event
    }
    const previous = maxByPath.get(event.data.path) ?? 0
    const depth = Math.max(previous, event.data.scrollDepth)
    maxByPath.set(event.data.path, depth)
    return { ...event, data: { ...event.data, scrollDepth: depth } }
  })
}

// ------------------------------------------------------------------
// Persona 1 & 6 — human-shaped navigation (mouse / touch)
// ------------------------------------------------------------------

interface HumanProfile {
  modality: SimBehaviorModality
  minGapMs: number
  maxGapMs: number
  readingGapMinMs: number
  readingGapMaxMs: number
  maxClicksPerVisit: number
  clickGapMinMs: number
  clickGapMaxMs: number
  minScrollDepth: number
  maxScrollDepth: number
  maxEventsPerBatch: number
  readingVisitsPerSession: number
}

const REALISTIC_HUMAN_PROFILE: HumanProfile = {
  modality: 'mouse',
  minGapMs: 5_000,
  maxGapMs: 22_000,
  readingGapMinMs: 31_000,
  readingGapMaxMs: 45_000,
  maxClicksPerVisit: 3,
  clickGapMinMs: 900,
  clickGapMaxMs: 3_200,
  minScrollDepth: 25,
  maxScrollDepth: 90,
  maxEventsPerBatch: 40,
  readingVisitsPerSession: 2,
}

const TOUCH_HUMAN_PROFILE: HumanProfile = {
  modality: 'touch',
  minGapMs: 4_000,
  maxGapMs: 20_000,
  readingGapMinMs: 31_000,
  readingGapMaxMs: 42_000,
  maxClicksPerVisit: 2,
  clickGapMinMs: 700,
  clickGapMaxMs: 2_800,
  minScrollDepth: 35,
  maxScrollDepth: 100,
  maxEventsPerBatch: 40,
  readingVisitsPerSession: 2,
}

const HUMAN_VISITS_PER_BATCH = 3

function buildHumanSession(
  rand: () => number,
  profile: HumanProfile,
  batchesPerSession: number,
): PlannedBatch[] {
  const visits: PlannedVisit[] = []
  let cursorMs = 0
  let currentPath = rand() < 0.3 ? '/search' : '/'
  let readingBudget = profile.readingVisitsPerSession
  const spanCapMs = SIM_BEHAVIOR_LIMITS.maxSessionSpanMs - 45_000
  const maxVisits = batchesPerSession * HUMAN_VISITS_PER_BATCH

  while (visits.length < maxVisits && cursorMs < spanCapMs) {
    const isReading = readingBudget > 0 && visits.length > 0 && rand() < 0.45
    if (isReading) readingBudget -= 1

    const gapMs = isReading
      ? intBetween(rand, profile.readingGapMinMs, profile.readingGapMaxMs)
      : intBetween(rand, profile.minGapMs, profile.maxGapMs)

    if (visits.length > 0 && cursorMs + gapMs > spanCapMs) break

    // Dwell always stays below the inter-page gap so no timeline
    // contradiction is produced by human-shaped traffic.
    const dwellCeiling = Math.max(2_200, Math.min(28_000, gapMs - 400))
    const dwellMs = Math.max(
      2_200,
      Math.min(gapMs - 400, intBetween(rand, 2_200, dwellCeiling)),
    )

    const clickCount = intBetween(rand, 0, profile.maxClicksPerVisit)
    const clicks: PlannedVisit['clicks'] = []
    let clickOffset = Math.round(rangeBetween(rand, 0.15, 0.35) * dwellMs)
    for (let i = 0; i < clickCount; i += 1) {
      if (clickOffset >= dwellMs - 200) break
      clicks.push({
        offsetMs: clickOffset,
        label:
          SIM_BEHAVIOR_LABELS[
            intBetween(rand, 0, SIM_BEHAVIOR_LABELS.length - 1)
          ] ?? 'other',
        rage: false,
      })
      clickOffset += intBetween(rand, profile.clickGapMinMs, profile.clickGapMaxMs)
    }

    const finalDepth = intBetween(
      rand,
      profile.minScrollDepth,
      profile.maxScrollDepth,
    )
    const scrollSamples = intBetween(rand, 1, 4)
    const scrolls: PlannedVisit['scrolls'] = []
    for (let i = 0; i < scrollSamples; i += 1) {
      const ratio = (i + 1) / scrollSamples
      scrolls.push({
        offsetMs: Math.round(rangeBetween(rand, 0.05, 0.9) * dwellMs),
        depth: Math.max(
          1,
          Math.min(
            SIM_BEHAVIOR_CONTRACT.maxScrollDepth,
            Math.round(finalDepth * ratio),
          ),
        ),
      })
    }
    scrolls.sort((a, b) => a.depth - b.depth)

    const previous = visits[visits.length - 1]
    const visit: PlannedVisit = {
      path: currentPath,
      referrerPath:
        previous && previous.path !== currentPath ? previous.path : undefined,
      startMs: cursorMs,
      dwellMs,
      isEntry: false,
      isExit: false,
      longPause: isReading,
      clicks,
      scrolls,
    }

    visits.push(visit)
    cursorMs += gapMs
    currentPath = nextHumanPath(rand, currentPath)
  }

  // Guarantee the minimum number of page requests for evaluation.
  while (visits.length < SIM_BEHAVIOR_LIMITS.minPageRequestsPerSession) {
    const previous = visits[visits.length - 1]
    const path = previous ? nextHumanPath(rand, previous.path) : '/'
    visits.push({
      path,
      referrerPath: previous?.path,
      startMs: cursorMs,
      dwellMs: 2_200,
      isEntry: false,
      isExit: false,
      longPause: false,
      clicks: [],
      scrolls: [{ offsetMs: 400, depth: 30 }],
    })
    cursorMs += 5_000
  }

  if (visits.length > 0) {
    visits[0]!.isEntry = true
    visits[visits.length - 1]!.isExit = true
  }

  const perBatch = Math.max(1, Math.ceil(visits.length / batchesPerSession))
  const batches: PlannedBatch[] = []
  for (let b = 0; b < batchesPerSession; b += 1) {
    const slice = visits.slice(b * perBatch, (b + 1) * perBatch)
    if (slice.length === 0) break
    const batch = toPlannedBatch(slice)
    batch.events = sortEventsByTimestamp(batch.events)
    if (batch.events.length > profile.maxEventsPerBatch) {
      batch.events = batch.events.slice(0, profile.maxEventsPerBatch)
    }
    batches.push(batch)
  }

  return batches
}

// ------------------------------------------------------------------
// Persona 2 — Linear Bot: fixed cadence, mechanical navigation
// ------------------------------------------------------------------

const BOT_LOOP_PATHS = ['/', '/pricing', '/signup', '/checkout', '/account'] as const

interface BotProfile {
  visitsPerBatch: number
  pageGapMs: number
  dwellMs: number
  clickCadenceMs: number
  scrollDepth: number
  /** Number of heartbeats claiming an impossible dwell. */
  impossibleDwellCount: number
  /** Number of adjacent event pairs deliberately emitted out of order. */
  reorderPairs: number
}

function buildBotBatch(
  rand: () => number,
  profile: BotProfile,
  batchSize: number,
  startMs: number,
  pathOffset: number,
  isFirstBatch: boolean,
  isLastBatch: boolean,
): PlannedBatch {
  const events: SimBehaviorEvent[] = []
  const pageStartsMs: number[] = []

  // A visit emits at most four events, so the visit count must shrink
  // when a smaller batch size is requested.
  const maxVisits = Math.max(1, Math.floor((batchSize - 1) / 4))
  const visitsPerBatch = Math.min(profile.visitsPerBatch, maxVisits)

  for (let i = 0; i < visitsPerBatch; i += 1) {
    const path = BOT_LOOP_PATHS[(i + pathOffset) % BOT_LOOP_PATHS.length] ?? '/'
    const visitStart = startMs + i * profile.pageGapMs
    pageStartsMs.push(visitStart)

    if (i === 0 && isFirstBatch) {
      events.push({
        type: 'page_view',
        timestamp: isoAt(visitStart),
        data: { path, isEntry: true },
      })
    } else {
      const previousPath =
        BOT_LOOP_PATHS[(i + pathOffset - 1 + BOT_LOOP_PATHS.length) % BOT_LOOP_PATHS.length] ?? '/'
      events.push({
        type: 'transition',
        timestamp: isoAt(visitStart),
        data: { path, referrerPath: previousPath },
      })
      events.push({
        type: 'page_view',
        timestamp: isoAt(visitStart),
        data: { path },
      })
    }

    events.push({
      type: 'scroll',
      timestamp: isoAt(visitStart + 20),
      data: { path, scrollDepth: profile.scrollDepth },
    })

    const dwellMs =
      i < profile.impossibleDwellCount
        ? Math.round(profile.dwellMs * 4.4)
        : profile.dwellMs

    const heartbeatData: SimBehaviorEventData = { path, dwellMs }
    if (isLastBatch && i === visitsPerBatch - 1) {
      heartbeatData.isExit = true
    }
    events.push({
      type: 'session_heartbeat',
      timestamp: isoAt(visitStart + Math.min(dwellMs, profile.pageGapMs * 2)),
      data: heartbeatData,
    })
  }

  // Fill the remainder of the batch with machine-cadence clicks.
  const clickCount = Math.max(0, batchSize - events.length)
  for (let k = 0; k < clickCount; k += 1) {
    const ts = startMs + k * profile.clickCadenceMs
    let activePath: string = BOT_LOOP_PATHS[pathOffset % BOT_LOOP_PATHS.length] ?? '/'
    for (let i = 0; i < pageStartsMs.length; i += 1) {
      const visitStart = pageStartsMs[i]!
      if (visitStart <= ts) {
        activePath = BOT_LOOP_PATHS[(i + pathOffset) % BOT_LOOP_PATHS.length] ?? '/'
      } else {
        break
      }
    }
    events.push({
      type: 'click',
      timestamp: isoAt(ts),
      data: {
        path: activePath,
        elementLabel: SIM_BEHAVIOR_LABELS[k % SIM_BEHAVIOR_LABELS.length] ?? 'other',
      },
    })
  }

  // Machine cadence, but the contradictory persona keeps its disorder.
  const ordered = sortEventsByTimestamp(events)
  if (profile.reorderPairs > 0) {
    for (let p = 0; p < profile.reorderPairs; p += 1) {
      const at = intBetween(rand, 1, Math.max(1, ordered.length - 3))
      const a = ordered[at]
      const b = ordered[at + 1]
      if (a && b) {
        ordered[at] = b
        ordered[at + 1] = a
      }
    }
  }

  return { events: ordered, pageStartsMs }
}

const LINEAR_BOT_PROFILE: BotProfile = {
  visitsPerBatch: 14,
  pageGapMs: 150,
  dwellMs: 300,
  clickCadenceMs: 60,
  scrollDepth: 1,
  impossibleDwellCount: 0,
  reorderPairs: 0,
}

const REPLAY_BOT_PROFILE: BotProfile = {
  visitsPerBatch: 14,
  pageGapMs: 160,
  dwellMs: 380,
  clickCadenceMs: 60,
  scrollDepth: 1,
  impossibleDwellCount: 0,
  reorderPairs: 0,
}

const TEMPORAL_CONTRADICTION_PROFILE: BotProfile = {
  visitsPerBatch: 14,
  pageGapMs: 160,
  dwellMs: 300,
  clickCadenceMs: 60,
  scrollDepth: 1,
  impossibleDwellCount: 2,
  reorderPairs: 3,
}

// ------------------------------------------------------------------
// Persona 4 — Unscripted Bot: variable but machine-generated
// ------------------------------------------------------------------

function buildUnscriptedSession(
  rand: () => number,
  batchesPerSession: number,
): PlannedBatch[] {
  const batches: PlannedBatch[] = []
  let cursorMs = 0

  for (let b = 0; b < batchesPerSession; b += 1) {
    const events: SimBehaviorEvent[] = []
    const pageStartsMs: number[] = []
    const visitCount = intBetween(rand, 5, 9)
    let currentPath: string =
      BOT_LOOP_PATHS[intBetween(rand, 0, BOT_LOOP_PATHS.length - 1)] ?? '/'

    for (let i = 0; i < visitCount; i += 1) {
      const gapMs = intBetween(rand, 250, 2_200)
      const visitStart = cursorMs + gapMs
      const dwellMs = intBetween(rand, 400, 2_600)
      pageStartsMs.push(visitStart)

      const previousPath = currentPath
      currentPath =
        SIM_BEHAVIOR_PATHS[intBetween(rand, 0, SIM_BEHAVIOR_PATHS.length - 1)] ?? '/'

      const pageViewData: SimBehaviorEventData = { path: currentPath }
      if (b === 0 && i === 0) pageViewData.isEntry = true
      events.push({
        type: 'transition',
        timestamp: isoAt(visitStart),
        data: { path: currentPath, referrerPath: previousPath },
      })
      events.push({
        type: 'page_view',
        timestamp: isoAt(visitStart),
        data: pageViewData,
      })

      const clickCount = intBetween(rand, 0, 3)
      let clickOffset = intBetween(rand, 60, 400)
      for (let c = 0; c < clickCount; c += 1) {
        if (clickOffset >= dwellMs) break
        events.push({
          type: 'click',
          timestamp: isoAt(visitStart + clickOffset),
          data: {
            path: currentPath,
            elementLabel:
              SIM_BEHAVIOR_LABELS[
                intBetween(rand, 0, SIM_BEHAVIOR_LABELS.length - 1)
              ] ?? 'other',
          },
        })
        clickOffset += intBetween(rand, 120, 900)
      }

      const scrollSamples = intBetween(rand, 1, 3)
      const finalDepth = intBetween(rand, 0, 35)
      for (let s = 0; s < scrollSamples; s += 1) {
        const ratio = (s + 1) / scrollSamples
        events.push({
          type: 'scroll',
          timestamp: isoAt(visitStart + intBetween(rand, 40, Math.max(60, dwellMs))),
          data: {
            path: currentPath,
            scrollDepth: Math.max(0, Math.round(finalDepth * ratio)),
          },
        })
      }

      const heartbeatData: SimBehaviorEventData = {
        path: currentPath,
        dwellMs,
      }
      if (b === batchesPerSession - 1 && i === visitCount - 1) {
        heartbeatData.isExit = true
      }
      events.push({
        type: 'session_heartbeat',
        timestamp: isoAt(visitStart + dwellMs),
        data: heartbeatData,
      })

      cursorMs = visitStart + dwellMs + intBetween(rand, 50, 600)
    }

    batches.push({ events: sortEventsByTimestamp(events), pageStartsMs })
  }

  return batches
}

// ------------------------------------------------------------------
// Public generator
// ------------------------------------------------------------------

const PERSONA_DESCRIPTIONS: Record<SimBehaviorPersonaId, string> = {
  realistic_human:
    'Plausible navigation, natural timing variation, coherent progression, single consistent mouse device.',
  linear_bot:
    'Highly repetitive sequence with a fixed cadence and mechanical navigation.',
  replay_bot:
    'One recorded synthetic batch replayed verbatim for every batch of the session.',
  unscripted_bot:
    'Variable but machine-generated interactions with no fixed script.',
  temporal_contradiction_bot:
    'Machine cadence plus deliberately contradictory event timing and progression.',
  touch_human:
    'Touch-oriented human navigation with coherent mobile device characteristics.',
}

function clampBatchesPerSession(value: number | undefined): number {
  const raw = value ?? 3
  if (!Number.isFinite(raw)) return 3
  return Math.min(
    SIM_BEHAVIOR_LIMITS.maxBatchesPerSession,
    Math.max(SIM_BEHAVIOR_LIMITS.minBatchesPerSession, Math.floor(raw)),
  )
}

function clampBatchSize(value: number | undefined): number {
  const raw = value ?? SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch
  if (!Number.isFinite(raw)) return SIM_BEHAVIOR_CONTRACT.maxEventsPerBatch
  return Math.min(
    SIM_BEHAVIOR_LIMITS.maxBatchSize,
    Math.max(10, Math.floor(raw)),
  )
}

/**
 * Generates one complete synthetic behavior session for a persona.
 * The result is fully deterministic for a given (persona, seed,
 * sessionIndex, batchesPerSession, batchSize) tuple.
 */
export function generateBehaviorSession(
  options: GenerateBehaviorSessionOptions,
): SimBehaviorSession {
  const persona = options.persona
  if (!SIM_BEHAVIOR_PERSONA_IDS.includes(persona)) {
    throw new Error(`Unsupported behavior persona: ${String(persona)}`)
  }

  const sessionIndex = Math.max(0, Math.floor(options.sessionIndex ?? 0))
  const batchesPerSession = clampBatchesPerSession(options.batchesPerSession)
  const batchSize = clampBatchSize(options.batchSize)
  const sessionSeed = deriveBehaviorSeed(
    persona,
    options.seed,
    sessionIndex,
    batchesPerSession,
    batchSize,
  )
  const rand = mulberry32(sessionSeed)

  let planned: PlannedBatch[]
  let modality: SimBehaviorModality = 'unknown'

  switch (persona) {
    case 'realistic_human':
      modality = REALISTIC_HUMAN_PROFILE.modality
      planned = buildHumanSession(rand, REALISTIC_HUMAN_PROFILE, batchesPerSession)
      break
    case 'touch_human':
      modality = TOUCH_HUMAN_PROFILE.modality
      planned = buildHumanSession(rand, TOUCH_HUMAN_PROFILE, batchesPerSession)
      break
    case 'linear_bot':
      planned = Array.from({ length: batchesPerSession }, (_, b) =>
        buildBotBatch(
          rand,
          LINEAR_BOT_PROFILE,
          batchSize,
          b * LINEAR_BOT_PROFILE.visitsPerBatch * LINEAR_BOT_PROFILE.pageGapMs,
          0,
          b === 0,
          b === batchesPerSession - 1,
        ),
      )
      break
    case 'replay_bot': {
      // A single recording replayed verbatim — never a real session.
      const recording = buildBotBatch(
        rand,
        REPLAY_BOT_PROFILE,
        batchSize,
        0,
        0,
        true,
        true,
      )
      planned = Array.from({ length: batchesPerSession }, () => ({
        events: recording.events.map((event) => ({
          type: event.type,
          timestamp: event.timestamp,
          data: { ...event.data },
        })),
        pageStartsMs: [...recording.pageStartsMs],
      }))
      break
    }
    case 'temporal_contradiction_bot':
      planned = Array.from({ length: batchesPerSession }, (_, b) =>
        buildBotBatch(
          rand,
          TEMPORAL_CONTRADICTION_PROFILE,
          batchSize,
          b *
            TEMPORAL_CONTRADICTION_PROFILE.visitsPerBatch *
            TEMPORAL_CONTRADICTION_PROFILE.pageGapMs,
          0,
          b === 0,
          b === batchesPerSession - 1,
        ),
      )
      break
    case 'unscripted_bot':
      planned = buildUnscriptedSession(rand, batchesPerSession)
      break
    default:
      throw new Error(`Unsupported behavior persona: ${String(persona)}`)
  }

  // Anchor the session so every event sits inside the accepted window.
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now()
  let maxTs = 0
  for (const batch of planned) {
    for (const event of batch.events) {
      const ts = Date.parse(event.timestamp)
      if (Number.isFinite(ts) && ts > maxTs) maxTs = ts
    }
  }
  const offsetMs = Math.max(0, nowMs - 1_000 - maxTs)

  const sessionId = `sims_${createHash('sha256')
    .update(`${sessionSeed}|session`)
    .digest('hex')
    .slice(0, 24)}`
  const trackingId = `simt_${createHash('sha256')
    .update(`${sessionSeed}|tracking`)
    .digest('hex')
    .slice(0, 24)}`

  const batches: SimBehaviorBatch[] = planned.map((batch, index) => {
    const shifted = enforceMonotonicScrollDepth(
      batch.events.map((event) => ({
        type: event.type,
        timestamp: isoAt(Date.parse(event.timestamp) + offsetMs),
        data: { ...event.data },
      })),
    )
    const sentAtMs =
      shifted.length > 0
        ? Date.parse(shifted[shifted.length - 1]!.timestamp)
        : nowMs - 1_000
    return {
      version: SIM_BEHAVIOR_CONTRACT.protocolVersion,
      trackingId,
      sessionId,
      seq: index + SIM_BEHAVIOR_CONTRACT.minSeq,
      modality,
      sentAt: isoAt(Math.max(sentAtMs, nowMs - SIM_BEHAVIOR_CONTRACT.maxEventAgeMs + 1_000)),
      events: shifted,
    }
  })

  const pageRequestTimestampsMs = planned
    .flatMap((batch) => batch.pageStartsMs)
    .map((ts) => ts + offsetMs)
    .sort((a, b) => a - b)

  return {
    persona,
    seed: options.seed,
    sessionIndex,
    sessionId,
    trackingId,
    modality,
    pageRequestTimestampsMs,
    batches,
    description: PERSONA_DESCRIPTIONS[persona],
  }
}

// ------------------------------------------------------------------
// Wire encoder — mirrors gateway/src/behavior/decoder.ts exactly
// ------------------------------------------------------------------

/**
 * Encodes one batch with the exact wire format the Gateway decoder
 * accepts: gzip-compressed JSON, unpadded base64url.
 */
export function encodeBehaviorBatch(batch: SimBehaviorBatch): string {
  const json = JSON.stringify(batch)
  return gzipSync(Buffer.from(json, 'utf8')).toString('base64url')
}

/** Builds the Cookie header the Gateway reads the batch from. */
export function buildBehaviorCookieHeader(encoded: string): string {
  return `${SIM_BEHAVIOR_CONTRACT.cookieName}=${encoded}`
}

/**
 * Validates a generated batch against the mirrored contract rules.
 * Returns the list of violations (empty when the batch is valid).
 */
export function validateBehaviorBatch(
  batch: SimBehaviorBatch,
  nowMs: number = Date.now(),
): string[] {
  const issues: string[] = []
  const c = SIM_BEHAVIOR_CONTRACT

  if (batch.version !== c.protocolVersion) issues.push('unsupported version')
  if (batch.trackingId.length === 0 || batch.trackingId.length > c.maxTrackingIdLength) {
    issues.push('invalid trackingId length')
  }
  if (!/^[A-Za-z0-9_-]+$/.test(batch.trackingId)) issues.push('invalid trackingId charset')
  if (batch.sessionId.length === 0 || batch.sessionId.length > c.maxSessionIdLength) {
    issues.push('invalid sessionId length')
  }
  if (!Number.isInteger(batch.seq) || batch.seq < c.minSeq) issues.push('invalid seq')
  if (!SIM_BEHAVIOR_MODALITIES.includes(batch.modality)) issues.push('invalid modality')

  const sentAt = Date.parse(batch.sentAt)
  if (!Number.isFinite(sentAt)) issues.push('invalid sentAt')
  else if (sentAt > nowMs + c.maxFutureSkewMs) issues.push('sentAt in the future')

  if (batch.events.length === 0) issues.push('empty batch')
  if (batch.events.length > c.maxEventsPerBatch) issues.push('too many events')

  const distinctPages = new Set<string>()
  for (const event of batch.events) {
    if (!SIM_BEHAVIOR_EVENT_TYPES.includes(event.type)) {
      issues.push(`invalid event type ${event.type}`)
      continue
    }
    const ts = Date.parse(event.timestamp)
    if (!Number.isFinite(ts)) {
      issues.push('invalid event timestamp')
      continue
    }
    if (ts > nowMs + c.maxFutureSkewMs) issues.push('event timestamp in the future')
    if (ts < nowMs - c.maxEventAgeMs) issues.push('event too old')

    const { path } = event.data
    if (typeof path !== 'string' || !path.startsWith('/')) {
      issues.push('invalid path')
      continue
    }
    if (path.length > c.maxPathLength) issues.push('path too long')
    if (path.split('/').length - 1 > c.maxPathSegments) issues.push('too many path segments')
    distinctPages.add(path)

    if (event.data.elementLabel !== undefined) {
      if (event.data.elementLabel.length > c.maxElementLabelLength) {
        issues.push('elementLabel too long')
      }
    }
    if (event.data.dwellMs !== undefined) {
      if (
        !Number.isFinite(event.data.dwellMs) ||
        event.data.dwellMs < 0 ||
        event.data.dwellMs > c.maxDwellMs
      ) {
        issues.push('invalid dwellMs')
      }
    }
    if (event.data.scrollDepth !== undefined) {
      if (
        !Number.isFinite(event.data.scrollDepth) ||
        event.data.scrollDepth < 0 ||
        event.data.scrollDepth > c.maxScrollDepth
      ) {
        issues.push('invalid scrollDepth')
      }
    }
  }

  if (distinctPages.size > c.maxDistinctPages) issues.push('too many distinct pages')

  const encoded = encodeBehaviorBatch(batch)
  if (Buffer.byteLength(encoded, 'utf8') > c.maxPayloadBytes) {
    issues.push('encoded payload too large')
  }

  return issues
}

export default {
  LEGIT_IP_POOL,
  ATTACK_IP_POOL,
  takeIpPool,
  selectPersonaByWeight,
  buildPersonaRequest,
  personaRepeatCount,
  SIM_BEHAVIOR_CONTRACT,
  SIM_BEHAVIOR_EVENT_TYPES,
  SIM_BEHAVIOR_MODALITIES,
  SIM_BEHAVIOR_PERSONA_IDS,
  SIM_BEHAVIOR_LIMITS,
  mulberry32,
  deriveBehaviorSeed,
  generateBehaviorSession,
  encodeBehaviorBatch,
  buildBehaviorCookieHeader,
  validateBehaviorBatch,
}