/**
 * src/logger.ts
 * ==================================================================
 * لوج بسيط وسريع للـ Agent — من غير مكتبات خارجية
 * مستويات: debug | info | warn | error
 * صيغة: text أو json (من config / env)
 * ==================================================================
 */

export type LogLevelName = 'debug' | 'info' | 'warn' | 'error'
export type LogFormat = 'text' | 'json'
export type LogFields = Record<string, unknown>

const LEVEL_RANK: Record<LogLevelName, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

export type LoggerOptions = {
  level?: LogLevelName
  format?: LogFormat
  /** حقول ثابتة على كل سطر (component, serverId, …) */
  base?: LogFields
}

export type Logger = {
  level: LogLevelName
  format: LogFormat
  debug: (msg: string, fields?: LogFields) => void
  info: (msg: string, fields?: LogFields) => void
  warn: (msg: string, fields?: LogFields) => void
  error: (msg: string, fields?: LogFields) => void
  child: (base: LogFields) => Logger
  withComponent: (name: string) => Logger
  setLevel: (level: LogLevelName) => void
}

function parseLevel(raw: string | undefined | null): LogLevelName {
  const v = (raw || 'info').toLowerCase().trim()
  if (v === 'debug' || v === 'dbg' || v === 'trace') return 'debug'
  if (v === 'warn' || v === 'warning') return 'warn'
  if (v === 'error' || v === 'err' || v === 'fatal') return 'error'
  return 'info'
}

function parseFormat(raw: string | undefined | null): LogFormat {
  const v = (raw || 'text').toLowerCase().trim()
  return v === 'json' || v === 'structured' ? 'json' : 'text'
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return '"[unserializable]"'
  }
}

function formatTextValue(value: unknown): string {
  if (value === null || value === undefined) return String(value)
  if (typeof value === 'string') {
    return /[\s="]/.test(value) ? JSON.stringify(value) : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Error) return JSON.stringify(value.message)
  return safeJson(value)
}

function writeLine(
  level: LogLevelName,
  format: LogFormat,
  msg: string,
  fields: LogFields | undefined,
  base: LogFields,
): void {
  const ts = new Date().toISOString()
  const merged: LogFields = { ...base, ...(fields || {}) }

  let line: string
  if (format === 'json') {
    line = safeJson({
      ts,
      level,
      msg,
      ...merged,
    })
  } else {
    const parts = [`${ts} ${level.toUpperCase()} ${msg}`]
    for (const [k, v] of Object.entries(merged)) {
      parts.push(`${k}=${formatTextValue(v)}`)
    }
    line = parts.join(' ')
  }

  if (level === 'error') {
    console.error(line)
  } else if (level === 'warn') {
    console.warn(line)
  } else if (level === 'debug') {
    console.debug(line)
  } else {
    console.info(line)
  }
}

/**
 * إنشاء logger
 * createLogger('main')
 * createLogger({ level: 'debug', format: 'json', base: { component: 'heartbeat' } })
 */
export function createLogger(
  componentOrOpts?: string | LoggerOptions,
  maybeOpts?: LoggerOptions,
): Logger {
  let opts: LoggerOptions = {}
  let component: string | undefined

  if (typeof componentOrOpts === 'string') {
    component = componentOrOpts
    opts = maybeOpts || {}
  } else if (componentOrOpts && typeof componentOrOpts === 'object') {
    opts = componentOrOpts
  }

  const state = {
    level: opts.level || parseLevel(process.env.ZP_LOG_LEVEL || process.env.LOG_LEVEL),
    format: opts.format || parseFormat(process.env.ZP_LOG_FORMAT || process.env.LOG_FORMAT),
    base: {
      ...(component ? { component } : {}),
      ...(opts.base || {}),
    } as LogFields,
  }

  const shouldLog = (level: LogLevelName) =>
    LEVEL_RANK[level] >= LEVEL_RANK[state.level]

  const log = (level: LogLevelName, msg: string, fields?: LogFields) => {
    if (!shouldLog(level)) return
    writeLine(level, state.format, msg, fields, state.base)
  }

  const api: Logger = {
    get level() {
      return state.level
    },
    get format() {
      return state.format
    },
    debug: (msg, fields) => log('debug', msg, fields),
    info: (msg, fields) => log('info', msg, fields),
    warn: (msg, fields) => log('warn', msg, fields),
    error: (msg, fields) => log('error', msg, fields),
    child: (base) =>
      createLogger({
        level: state.level,
        format: state.format,
        base: { ...state.base, ...base },
      }),
    withComponent: (name) =>
      createLogger({
        level: state.level,
        format: state.format,
        base: { ...state.base, component: name },
      }),
    setLevel: (level) => {
      state.level = level
    },
  }

  return api
}

/** من قيم config بعد ما تتحمّل */
export function createLoggerFromConfig(cfg: {
  logLevel?: string
  logFormat?: string
  component?: string
}): Logger {
  return createLogger({
    level: parseLevel(cfg.logLevel),
    format: parseFormat(cfg.logFormat),
    base: cfg.component ? { component: cfg.component } : undefined,
  })
}

export default {
  createLogger,
  createLoggerFromConfig,
  parseLevel,
  parseFormat,
}