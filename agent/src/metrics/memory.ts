/**
 * src/metrics/memory.ts
 * ==================================================================
 * قراءة الذاكرة (RAM) فقط
 *
 * المسؤولية الوحيدة:
 *   إجمالي الرام + المستخدم + المتاح + النسبة المئوية
 *
 * المصادر (بالترتيب):
 *   1. systeminformation  — أدق وأشمل (Linux + Windows)
 *   2. /proc/meminfo      — Linux fallback بدون dependency
 *   3. os.totalmem/freemem — Node built-in (آخر ملجأ، بدون cached)
 *
 * المستهلِك: collector.ts فقط
 * ==================================================================
 */

import os from 'os'
import fs from 'fs/promises'
import type { MemoryReading } from './types.js'
import { metricsNowIso } from './types.js'

// ------------------------------------------------------------------
// الدالة الرئيسية — المُصدَّرة للـ collector
// ------------------------------------------------------------------

/**
 * تُعيد لقطة رام واحدة.
 * لا ترمي exception — الأخطاء تُعاد كقيم null مع تسجيل سبب الفشل.
 */
export async function readMemory(): Promise<MemoryReading> {
  // المحاولة 1: systeminformation
  try {
    const si = await import('systeminformation')
    const mem = await si.mem()

    const totalBytes = mem.total ?? null
    const availableBytes = mem.available ?? null
    const usedBytes =
      totalBytes !== null && availableBytes !== null
        ? totalBytes - availableBytes
        : (mem.used ?? null)
    const cachedBytes = mem.cached ?? null
    const usedPercent = calcPercent(usedBytes, totalBytes)

    return {
      totalBytes,
      usedBytes,
      availableBytes,
      cachedBytes,
      usedPercent,
      source: 'systeminformation',
      at: metricsNowIso(),
    }
  } catch {
    // systeminformation غير مثبّت أو فشل → ننزل للـ fallback
  }

  // المحاولة 2: /proc/meminfo (Linux فقط)
  if (process.platform === 'linux') {
    try {
      const reading = await readProcMeminfo()
      if (reading) return reading
    } catch {
      // /proc غير متاح → ننزل للـ os module
    }
  }

  // المحاولة 3: os built-in (بدون cached)
  return readOsMemory()
}

// ------------------------------------------------------------------
// Source 2: /proc/meminfo
// ------------------------------------------------------------------

/**
 * يقرأ /proc/meminfo ويحلّل الحقول المطلوبة.
 * MemAvailable أدق من MemFree لأنها تحسب cache/buffers القابلة للتحرير.
 */
async function readProcMeminfo(): Promise<MemoryReading | null> {
  const raw = await fs.readFile('/proc/meminfo', 'utf8')
  const lines = raw.split('\n')

  const fields: Record<string, number> = {}
  for (const line of lines) {
    // شكل السطر: "MemTotal:       16384000 kB"
    const match = line.match(/^(\w+):\s+(\d+)\s+kB$/)
    if (match) {
      fields[match[1]] = parseInt(match[2], 10) * 1024 // تحويل kB → Bytes
    }
  }

  const totalBytes = fields['MemTotal'] ?? null
  if (totalBytes === null) return null

  // MemAvailable أفضل من MemFree
  const availableBytes = fields['MemAvailable'] ?? fields['MemFree'] ?? null
  const cachedBytes = fields['Cached'] ?? null

  const usedBytes =
    totalBytes !== null && availableBytes !== null
      ? totalBytes - availableBytes
      : null

  const usedPercent = calcPercent(usedBytes, totalBytes)

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    cachedBytes,
    usedPercent,
    source: 'proc',
    at: metricsNowIso(),
  }
}

// ------------------------------------------------------------------
// Source 3: Node os module
// ------------------------------------------------------------------

/**
 * الـ fallback الأخير — متاح دايمًا على Linux وWindows.
 * os.freemem() ≈ MemFree (مش MemAvailable) → أقل دقة على Linux
 * cachedBytes = null لأن os module ما بيوفرهاش
 */
function readOsMemory(): MemoryReading {
  const totalBytes = os.totalmem()
  const availableBytes = os.freemem()
  const usedBytes = totalBytes - availableBytes
  const usedPercent = calcPercent(usedBytes, totalBytes)

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    cachedBytes: null, // os module ما بيديش cached
    usedPercent,
    source: 'os',
    at: metricsNowIso(),
  }
}

// ------------------------------------------------------------------
// مساعد حساب النسبة
// ------------------------------------------------------------------

/**
 * يحسب (used / total) × 100 مقرّبًا لأقرب عدد صحيح.
 * يُعيد null لو أي قيمة مش متاحة أو total = 0.
 */
function calcPercent(
  used: number | null,
  total: number | null,
): number | null {
  if (used === null || total === null || total === 0) return null
  return Math.round((used / total) * 100)
}

// ------------------------------------------------------------------
// مساعد عرض للتشخيص (اختياري — مش للـ collector)
// ------------------------------------------------------------------

/** يحوّل Bytes لـ MB مقرّب */
export function bytesToMb(bytes: number | null): string {
  if (bytes === null) return 'N/A'
  return `${Math.round(bytes / 1024 / 1024)} MB`
}

/** سطر ملخّص للـ log */
export function memSummary(r: MemoryReading): string {
  return (
    `RAM: ${bytesToMb(r.usedBytes)} / ${bytesToMb(r.totalBytes)}` +
    ` (${r.usedPercent ?? '?'}%)` +
    (r.cachedBytes ? ` cached=${bytesToMb(r.cachedBytes)}` : '') +
    ` [${r.source}]`
  )
}