/**
 * src/heartbeat/gather.ts
 * ==================================================================
 * تجميع لقطة النبضة: metrics + traffic + origin + capacity
 * يُمرَّر إلى startHeartbeatLoop({ gather })
 * ==================================================================
 */

import type { AgentConfig } from '../config.js'
import type { AgentIdentity } from '../identity.js'
import type { Logger } from '../logger.js'
import {
  collect,
  snapshotHardwareFields,
  snapshotNetForSampler,
  snapshotSummary,
  snapshotTunnelFields,
  snapshotUtilizationFields,
  toNetBaselines,
} from '../metrics/collector.js'
import {
  createTrafficSampler,
  trafficSampleToPayloadFields,
  type TrafficSample,
} from '../traffic/sampler.js'
import {
  originToPayloadFields,
  probeOrigin,
  type OriginProbeResult,
} from '../health/origin.js'
import {
  estimateCapacity,
  type CapacityEstimate,
} from '../capacity/estimator.js'
import type { HeartbeatGatherResult } from './loop.js'
import type { NetCounterBaseline } from '../metrics/types.js'
import type { NetFallback } from '../tunnel/stats.js'
import {
  TunnelManager,
  type TunnelManagerStatus,
} from '../tunnel/manager.js'
import {
  tunnelDisabledStatus,
  tunnelStatusToPayloadFields,
  type TunnelPayloadFields,
} from '../tunnel/types.js'

export type GatherContext = {
  config: AgentConfig
  identity: AgentIdentity
  signal: AbortSignal
  tick: number
}

export type GatherDeps = {
  logger?: Logger
  tunnel?: TunnelManager
}

/**
 * حالة بين النبضات: sampler الشبكة + آخر suggestedMaxRps
 */
export function createHeartbeatGather(deps: GatherDeps = {}) {
  const log = deps.logger?.withComponent?.('heartbeat.gather') ?? deps.logger

  const trafficSampler = createTrafficSampler({
    zeroOnReset: false,
  })

  let previousNetBaselines: NetCounterBaseline[] = []
  let previousSuggestedRps: number | null = null
  let lastOrigin: OriginProbeResult | null = null
  let lastCapacity: CapacityEstimate | null = null
  let lastTraffic: TrafficSample | null = null
  let lastTunnel: TunnelManagerStatus | null = null

  async function gather(ctx: GatherContext): Promise<HeartbeatGatherResult> {
    const { config, identity, signal, tick } = ctx

    // 1) مقاييس الجهاز
    const snap = await collect({
      net: {
        previous: previousNetBaselines,
        tunnelInterface: config.wgInterface || 'wg0',
      },
    })

    if (signal.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }

    if (snap.warnings.length > 0 && log) {
      log.debug('metrics warnings', {
        tick,
        warnings: snap.warnings.slice(0, 8),
        count: snap.warnings.length,
      })
    }
    log?.debug?.(snapshotSummary(snap), { tick })

    // 2) معدل الشبكة من عدادات raw
    const netReading = snapshotNetForSampler(snap)
    let trafficFields: {
      netTxBytesPs: number | null
      netRxBytesPs: number | null
      netInterface: string | null
    } = {
      netTxBytesPs: null,
      netRxBytesPs: null,
      netInterface: null,
    }

    if (netReading) {
      const sample = trafficSampler.push(netReading)
      lastTraffic = sample
      trafficFields = trafficSampleToPayloadFields(sample)
      if (sample.invalid && sample.invalidReason !== 'missing_previous') {
        log?.debug?.('traffic sample invalid', {
          reason: sample.invalidReason,
          iface: sample.netInterface,
        })
      }
    }

    // خط أساس للنبضة الجاية (counterReset في net.ts)
    previousNetBaselines = toNetBaselines(snap)

    // 3) فحص الأصل إن مضبوط
    let originResult: OriginProbeResult | null = null
    if (config.originHealthUrl) {
      originResult = await probeOrigin(config, { signal, logger: log as Logger })
      lastOrigin = originResult
    }

    if (signal.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }

    // 4) تقدير السعة
    const capacity = estimateCapacity({
      utilization: snap.utilization,
      hardware: snap.hardware,
      cpuCores: snap.hardware.cpuCores ?? identity.cpuCount,
      origin: originResult
        ? {
            originOk: originResult.originOk,
            originLatMs: originResult.originLatMs,
            skipped: originResult.skipped,
          }
        : null,
      previousSuggestedRps,
    })
    previousSuggestedRps = capacity.suggestedMaxRps
    lastCapacity = capacity

    // 5) حالة النفق عبر TunnelManager (مع net_counters كاحتياط)
    const tunnelBytes = snapshotTunnelFields(snap)
    const tunnelIface = config.wgInterface || 'wg0'
    const tunnelUpHint =
      snap.net?.tunnel != null
        ? snap.net.tunnel.operState === 'up' ||
          (snap.net.tunnel.rxBytes != null && snap.net.tunnel.rxBytes > 0)
        : false

    const netFallback: NetFallback | undefined =
      snap.net?.tunnel != null ||
      tunnelBytes.tunnelRxBytes != null ||
      tunnelBytes.tunnelTxBytes != null
        ? {
            interfaceName: tunnelIface,
            rxBytes: tunnelBytes.tunnelRxBytes ?? null,
            txBytes: tunnelBytes.tunnelTxBytes ?? null,
            operUp: snap.net?.tunnel != null ? tunnelUpHint : null,
            peerIp: config.tunnelPeerIp ?? null,
          }
        : undefined

    let tunnelFields: TunnelPayloadFields
    if (deps.tunnel) {
      try {
        const tunnelStatus = await deps.tunnel.status({ fallback: netFallback })
        lastTunnel = tunnelStatus
        tunnelFields = tunnelStatusToPayloadFields(tunnelStatus)
        if (tunnelStatus.lastError) {
          log?.debug?.('tunnel status degraded/error', {
            tick,
            state: tunnelStatus.state,
            code: tunnelStatus.lastError.code,
            detail: tunnelStatus.detail,
          })
        }
      } catch (err) {
        log?.warn?.('tunnel.status failed unexpectedly', {
          tick,
          message: err instanceof Error ? err.message : String(err),
        })
        tunnelFields = {
          tunnelUp: false,
          tunnelRxBytes: tunnelBytes.tunnelRxBytes,
          tunnelTxBytes: tunnelBytes.tunnelTxBytes,
          tunnelInterface: config.tunnelEnabled ? tunnelIface : null,
          lastHandshakeAgeSec: null,
          tunnelPeerIp: config.tunnelPeerIp ?? null,
        }
      }
    } else if (!config.tunnelEnabled) {
      tunnelFields = tunnelStatusToPayloadFields(tunnelDisabledStatus(null))
    } else {
      tunnelFields = {
        tunnelUp: tunnelUpHint,
        tunnelRxBytes: tunnelBytes.tunnelRxBytes,
        tunnelTxBytes: tunnelBytes.tunnelTxBytes,
        tunnelInterface: tunnelIface,
        lastHandshakeAgeSec: null,
        tunnelPeerIp: config.tunnelPeerIp ?? null,
      }
    }

    if (signal.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    }

    const hardware = snapshotHardwareFields(snap)
    const utilization = snapshotUtilizationFields(snap)
    const originFields = originResult
      ? originToPayloadFields(originResult)
      : undefined

    return {
      hardware,
      utilization,
      traffic: {
        netTxBytesPs: trafficFields.netTxBytesPs,
        netRxBytesPs: trafficFields.netRxBytesPs,
        netInterface: trafficFields.netInterface,
      },
      origin: originFields
        ? {
            originOk: originFields.originOk,
            originLatMs: originFields.originLatMs ?? null,
            originStatusCode: originFields.originStatusCode ?? null,
            originError: originFields.originError ?? null,
          }
        : undefined,
      tunnel: tunnelFields,
      suggestedMaxRps: capacity.suggestedMaxRps,
      extra: {
        metricsWarnings: snap.warnings.slice(0, 5),
        collectDurationMs: snap.collectDurationMs,
        capacityConstraint: capacity.bindingConstraint,
        trafficInvalid: lastTraffic?.invalid ?? null,
      },
    }
  }

  function reset(): void {
    trafficSampler.reset()
    previousNetBaselines = []
    previousSuggestedRps = null
    lastOrigin = null
    lastCapacity = null
    lastTraffic = null
    lastTunnel = null
  }

  function debugState() {
    return {
      previousSuggestedRps,
      lastCapacity,
      lastOrigin,
      lastTraffic,
      lastTunnel,
      trafficSampler: trafficSampler.snapshot(),
    }
  }

  return { gather, reset, debugState }
}

export type HeartbeatGather = ReturnType<typeof createHeartbeatGather>