/**
 * src/config.ts
 * ==================================================================
 * تحميل إعدادات zpagent من:
 *   1) متغيرات البيئة الحقيقية (أعلى أولوية)
 *   2) ملف env اختياري (configs/agent.env أو مسار ZP_ENV_FILE)
 *   3) قيم افتراضية
 *
 * لا يعتمد على dotenv — قراءة يدوية KEY=VAL
 * ==================================================================
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export type AgentConfig = {
  /** أصل الـ API بدون / أخير — مثال https://api.example.com */
  apiBaseUrl: string
  agentToken: string
  serverId: string
  /** مسار نسبي يبدأ بـ / */
  heartbeatPath: string
  heartbeatIntervalSec: number
  httpTimeoutSec: number

  originHealthUrl: string | null
  originTimeoutSec: number

  tunnelEnabled: boolean
  wgInterface: string
  wgConfigPath: string | null
  wgPrivateKeyPath: string
  tunnelPeerIp: string | null

  harden: boolean
  hardenAllowSsh: boolean
  sshPort: number

  logLevel: string
  logFormat: string
  logFile: string | null
  dataDir: string

  /** true في التطوير فقط */
  tlsInsecure: boolean

  /** مسار ملف env الذي تحمّل (إن وُجد) */
  envFileLoaded: string | null
}

export type LoadConfigOptions = {
  /** مسار صريح لملف env؛ فاضي = بحث تلقائي */
  envFile?: string
  /** لا ترمِ خطأ إن نقص التوكن — للتطوير المبكر فقط */
  allowIncomplete?: boolean
}

// ------------------------------------------------------------------
// Defaults
// ------------------------------------------------------------------

const DEFAULTS = {
  heartbeatPath: '/internal/agent/heartbeat',
  heartbeatIntervalSec: 30,
  httpTimeoutSec: 15,
  originTimeoutSec: 5,
  tunnelEnabled: true,
  wgInterface: 'wg0',
  harden: false,
  hardenAllowSsh: true,
  sshPort: 22,
  logLevel: 'info',
  logFormat: 'text',
} as const

// ------------------------------------------------------------------
// Env file parse
// ------------------------------------------------------------------

function parseEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = fs.readFileSync(filePath, 'utf8')
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ')) line = line.slice(7).trim()
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (key) out[key] = val
  }
  return out
}

function resolveEnvFilePath(explicit?: string): string | null {
  const fromOpt = explicit?.trim()
  if (fromOpt) return path.resolve(fromOpt)

  const fromEnv =
    process.env.ZP_ENV_FILE?.trim() || process.env.AGENT_ENV_FILE?.trim()
  if (fromEnv) return path.resolve(fromEnv)

  const candidates = [
    path.resolve(process.cwd(), 'configs', 'agent.env'),
    path.resolve(process.cwd(), 'agent.env'),
    '/etc/zeroplus/agent.env',
  ]
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p
    } catch {
      // ignore
    }
  }
  return null
}

// ------------------------------------------------------------------
// Read helpers (process env wins over file)
// ------------------------------------------------------------------

type Getter = (keys: string[], fallback?: string) => string

function makeGetter(fileVals: Record<string, string>): Getter {
  return (keys, fallback = '') => {
    for (const k of keys) {
      const v = process.env[k]
      if (v !== undefined && String(v).trim() !== '') return String(v).trim()
    }
    for (const k of keys) {
      const v = fileVals[k]
      if (v !== undefined && String(v).trim() !== '') return String(v).trim()
    }
    return fallback
  }
}

function asBool(raw: string, defaultValue: boolean): boolean {
  const v = raw.trim().toLowerCase()
  if (!v) return defaultValue
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false
  return defaultValue
}

function asInt(raw: string, defaultValue: number): number {
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : defaultValue
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function defaultDataDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ZeroPlus', 'agent')
  }
  return path.join(os.homedir(), '.zeroplus')
}

function resolveDataDir(raw: string): string {
  const trimmed = raw.trim()
  return path.resolve(trimmed || defaultDataDir())
}

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

export function loadConfig(opts: LoadConfigOptions = {}): AgentConfig {
  let fileVals: Record<string, string> = {}
  let envFileLoaded: string | null = null

  const filePath = resolveEnvFilePath(opts.envFile)
  if (filePath) {
    try {
      fileVals = parseEnvFile(filePath)
      envFileLoaded = filePath
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // مسار صريح أو ZP_ENV_FILE → فشل صريح
      if (opts.envFile || process.env.ZP_ENV_FILE || process.env.AGENT_ENV_FILE) {
        throw new Error(`config: failed to read env file ${filePath}: ${msg}`)
      }
    }
  }

  const get = makeGetter(fileVals)

  const apiBaseUrl = stripTrailingSlash(
    get(['ZP_API_URL', 'API_BASE_URL', 'API_URL'], ''),
  )
  const agentToken = get(['ZP_AGENT_TOKEN', 'AGENT_TOKEN'], '')
  const serverId = get(['ZP_SERVER_ID', 'SERVER_ID'], '')
  let heartbeatPath = get(
    ['ZP_HEARTBEAT_PATH', 'HEARTBEAT_PATH'],
    DEFAULTS.heartbeatPath,
  )
  if (heartbeatPath && !heartbeatPath.startsWith('/')) {
    heartbeatPath = `/${heartbeatPath}`
  }

  const dataDir = resolveDataDir(get(['ZP_DATA_DIR', 'DATA_DIR'], ''))
  const wgInterface = get(['ZP_WG_INTERFACE', 'WG_INTERFACE'], DEFAULTS.wgInterface)
  const wgConfigPath =
    get(['ZP_WG_CONFIG', 'WG_CONFIG', 'WIREGUARD_CONFIG_PATH'], '') ||
    path.join(dataDir, `${wgInterface}.conf`)
  const wgPrivateKeyPath = path.join(dataDir, 'tunnel.key')

  const cfg: AgentConfig = {
    apiBaseUrl,
    agentToken,
    serverId,
    heartbeatPath,
    heartbeatIntervalSec: asInt(
      get(['ZP_HEARTBEAT_INTERVAL_SEC', 'HEARTBEAT_INTERVAL_SEC'], ''),
      DEFAULTS.heartbeatIntervalSec,
    ),
    httpTimeoutSec: asInt(
      get(['ZP_HTTP_TIMEOUT_SEC', 'HTTP_TIMEOUT_SEC'], ''),
      DEFAULTS.httpTimeoutSec,
    ),
    originHealthUrl:
      get(['ZP_ORIGIN_HEALTH_URL', 'ORIGIN_HEALTH_URL'], '') || null,
    originTimeoutSec: asInt(
      get(['ZP_ORIGIN_TIMEOUT_SEC', 'ORIGIN_TIMEOUT_SEC'], ''),
      DEFAULTS.originTimeoutSec,
    ),
    tunnelEnabled: asBool(
      get(['ZP_TUNNEL_ENABLED', 'TUNNEL_ENABLED'], ''),
      DEFAULTS.tunnelEnabled,
    ),
    wgInterface,
    wgConfigPath,
    wgPrivateKeyPath,
    tunnelPeerIp: get(['ZP_TUNNEL_PEER_IP', 'TUNNEL_PEER_IP'], '') || null,
    harden: asBool(get(['ZP_HARDEN', 'HARDEN_FIREWALL', 'HARDEN'], ''), DEFAULTS.harden),
    hardenAllowSsh: asBool(
      get(['ZP_HARDEN_ALLOW_SSH', 'HARDEN_ALLOW_SSH'], ''),
      DEFAULTS.hardenAllowSsh,
    ),
    sshPort: asInt(get(['ZP_SSH_PORT', 'SSH_PORT'], ''), DEFAULTS.sshPort),
    logLevel: get(['ZP_LOG_LEVEL', 'LOG_LEVEL'], DEFAULTS.logLevel),
    logFormat: get(['ZP_LOG_FORMAT', 'LOG_FORMAT'], DEFAULTS.logFormat),
    logFile: get(['ZP_LOG_FILE', 'LOG_FILE'], '') || null,
    dataDir,
    tlsInsecure: asBool(
      get(['ZP_TLS_INSECURE', 'TLS_INSECURE_SKIP_VERIFY'], ''),
      false,
    ),
    envFileLoaded,
  }

  validateConfig(cfg, { allowIncomplete: opts.allowIncomplete === true })
  return cfg
}

export function validateConfig(
  cfg: AgentConfig,
  opts: { allowIncomplete?: boolean } = {},
): void {
  const errors: string[] = []

  if (!opts.allowIncomplete) {
    if (!cfg.apiBaseUrl) errors.push('ZP_API_URL is required')
    if (!cfg.agentToken) errors.push('ZP_AGENT_TOKEN is required')
  }

  if (cfg.apiBaseUrl) {
    try {
      // eslint-disable-next-line no-new
      new URL(cfg.apiBaseUrl)
    } catch {
      errors.push('ZP_API_URL is not a valid URL')
    }
  }

  if (cfg.heartbeatPath && !cfg.heartbeatPath.startsWith('/')) {
    errors.push('ZP_HEARTBEAT_PATH must start with /')
  }
  if (cfg.heartbeatIntervalSec < 5) {
    errors.push('heartbeat interval must be >= 5 seconds')
  }
  if (cfg.httpTimeoutSec < 2) {
    errors.push('HTTP timeout must be >= 2 seconds')
  }
  if (cfg.originHealthUrl) {
    try {
      // eslint-disable-next-line no-new
      new URL(cfg.originHealthUrl)
    } catch {
      errors.push('ZP_ORIGIN_HEALTH_URL is not a valid URL')
    }
  }

  if (!cfg.dataDir || cfg.dataDir.includes('\0')) {
    errors.push('ZP_DATA_DIR is invalid')
  }

  if (errors.length) {
    throw new Error(`config: ${errors.join('; ')}`)
  }
}

/** URL كامل للنبضة */
export function heartbeatUrl(cfg: AgentConfig): string {
  return `${stripTrailingSlash(cfg.apiBaseUrl)}${cfg.heartbeatPath}`
}

/** نسخة آمنة للوج (التوكن مُقنَّع) */
export function redactConfig(cfg: AgentConfig): Record<string, unknown> {
  const mask = (tok: string) => {
    const t = tok.trim()
    if (!t) return ''
    if (t.length <= 8) return '***'
    return `${t.slice(0, 4)}…${t.slice(-4)}`
  }
  return {
    apiBaseUrl: cfg.apiBaseUrl,
    heartbeatUrl: cfg.apiBaseUrl ? heartbeatUrl(cfg) : null,
    serverId: cfg.serverId || null,
    agentToken: mask(cfg.agentToken),
    heartbeatIntervalSec: cfg.heartbeatIntervalSec,
    httpTimeoutSec: cfg.httpTimeoutSec,
    originHealthUrl: cfg.originHealthUrl,
    tunnelEnabled: cfg.tunnelEnabled,
    wgInterface: cfg.wgInterface,
    wgConfigPath: cfg.wgConfigPath,
    wgPrivateKeyPath: cfg.wgPrivateKeyPath,
    dataDir: cfg.dataDir,
    harden: cfg.harden,
    logLevel: cfg.logLevel,
    logFormat: cfg.logFormat,
    envFileLoaded: cfg.envFileLoaded,
    tlsInsecure: cfg.tlsInsecure,
  }
}

export default {
  loadConfig,
  validateConfig,
  heartbeatUrl,
  redactConfig,
}