/**
 * src/index.ts
 * ==================================================================
 * نقطة تشغيل zpagent
 * config + logger + version + identity
 * + tunnel.manager (up/down)
 * + gather (metrics / traffic / origin / capacity / tunnel)
 * + heartbeat loop
 * ==================================================================
 */

import { loadConfig, redactConfig, heartbeatUrl } from './config.js'
import { createLoggerFromConfig, type Logger } from './logger.js'
import {
  agentVersionField,
  isDevBuild,
  versionString,
} from './version.js'
import { buildIdentity, identitySummary } from './identity.js'
import {
  startHeartbeatLoop,
  type HeartbeatLoopHandle,
} from './heartbeat/loop.js'
import { createHeartbeatGather } from './heartbeat/gather.js'
import {
  createTunnelManagerFromAgentConfig,
  TunnelError,
  type TunnelManager,
} from './tunnel/manager.js'

let stopping = false
let loopHandle: HeartbeatLoopHandle | null = null
let tunnelManager: TunnelManager | null = null
let activeLogger: Logger | null = null

async function main(): Promise<void> {
  // للتجربة بدون توكن كامل: true
  // للإنتاج مع باك حقيقي: false
  const config = loadConfig({ allowIncomplete: true })

  const log = createLoggerFromConfig({
    logLevel: config.logLevel,
    logFormat: config.logFormat,
    component: 'main',
  })
  activeLogger = log

  log.info('starting', {
    version: agentVersionField(),
    detail: versionString(),
    devBuild: isDevBuild(),
  })

  log.info('config loaded', redactConfig(config))

  if (config.apiBaseUrl) {
    log.info('heartbeat target', { url: heartbeatUrl(config) })
  } else {
    log.warn('ZP_API_URL missing — set configs/agent.env before heartbeat')
  }

  if (!config.agentToken) {
    log.warn('ZP_AGENT_TOKEN missing — heartbeat will fail auth until set')
  }

  if (config.originHealthUrl) {
    log.info('origin probe enabled', { url: config.originHealthUrl })
  } else {
    log.info('origin probe skipped (ZP_ORIGIN_HEALTH_URL not set)')
  }

  const identity = buildIdentity({
    serverId: config.serverId || undefined,
  })
  log.info('identity', { summary: identitySummary(identity) })

  // ------------------------------------------------------------------
  // Tunnel startup (before heartbeat loop; continue degraded on failure)
  // ------------------------------------------------------------------
  const tunnel = createTunnelManagerFromAgentConfig(config, { logger: log })
  tunnelManager = tunnel

  if (config.tunnelEnabled) {
    try {
      const tunnelStatus = await tunnel.ensureUp()
      log.info('tunnel startup complete', {
        interface: tunnelStatus.tunnelInterface,
        up: tunnelStatus.tunnelUp,
        healthy: tunnelStatus.healthy,
        state: tunnelStatus.state,
        peerIp: tunnelStatus.tunnelPeerIp,
        detail: tunnelStatus.detail,
      })
    } catch (err) {
      const code = err instanceof TunnelError ? err.code : 'UNKNOWN'
      const cause = err instanceof TunnelError ? err.causeMessage : null
      log.warn('tunnel startup failed — continuing in degraded state', {
        interface: tunnel.interfaceName,
        code,
        message: err instanceof Error ? err.message : String(err),
        ...(cause ? { cause } : {}),
      })
    }
  } else {
    const disabledStatus = await tunnel.ensureUp()
    log.info('tunnel disabled in config', {
      state: disabledStatus.state,
    })
  }

  if (stopping) {
    log.info('shutdown requested during startup; skipping heartbeat loop')
    return
  }

  const { gather, reset: resetGather } = createHeartbeatGather({
    logger: log,
    tunnel,
  })

  loopHandle = startHeartbeatLoop({
    config,
    identity,
    logger: log,
    gather: async (ctx) => gather(ctx),
    // لو gather فشل كليًا — رجوع minimal بدل إسقاط العملية
    fallbackToMinimal: true,
    sendRetries: 1,
    onAuthFailure: 'stop',
    onResult: (result) => {
      if (result.ok) {
        log.debug('heartbeat result ok', {
          status: result.status,
          durationMs: result.durationMs,
          nextHeartbeatSec: result.nextHeartbeatSec,
        })
      } else {
        log.warn('heartbeat result failed', {
          code: result.errorCode,
          status: result.status,
          message: result.message,
        })
      }
    },
  })

  log.info('heartbeat loop started', {
    running: loopHandle.running,
    intervalSec: loopHandle.lastIntervalSec,
    gather: true,
  })

  await loopHandle.done

  resetGather()

  if (!stopping) {
    log.warn('heartbeat loop ended without shutdown signal')
    await tunnel.down()
  }
}

function shutdown(signal: string): void {
  if (stopping) return
  stopping = true

  const log = activeLogger ?? createLoggerFromConfig({ component: 'main' })
  log.info('shutdown', { signal })

  try {
    loopHandle?.stop(signal)
  } catch (err) {
    log.warn('error while stopping loop', {
      message: err instanceof Error ? err.message : String(err),
    })
  }

  const force = setTimeout(() => {
    log.warn('forced exit after shutdown timeout')
    process.exit(0)
  }, 8_000)
  force.unref?.()

  const teardownTunnel = async (): Promise<void> => {
    if (!tunnelManager) return
    try {
      const res = await tunnelManager.down()
      if (!res.ok) {
        log.warn('tunnel teardown failed during shutdown', {
          code: res.errorCode,
          message: res.message,
        })
      }
    } catch (err) {
      log.warn('error during tunnel teardown', {
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const loopDone = loopHandle?.done ?? Promise.resolve()
  void Promise.allSettled([loopDone, teardownTunnel()]).finally(() => {
    clearTimeout(force)
    process.exit(0)
  })
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`[main] fatal: ${msg}`)
  if (err instanceof Error && err.stack) {
    console.error(err.stack)
  }
  process.exit(1)
})