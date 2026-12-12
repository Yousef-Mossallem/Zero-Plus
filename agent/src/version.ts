/**
 * src/version.ts
 * ==================================================================
 * هوية إصدار zpagent (تُحقن لاحقًا من build إن لزم)
 * الإصدار الحالي: 0.6.0 — مسار TypeScript/Node
 * ==================================================================
 */

/** اسم المنتج في اللوج والـ payload */
export const PRODUCT = 'zpagent'

/**
 * semver بدون v
 * 0.6.x = Agent TS قيد التثبيت مع أول عملاء
 * 1.0.0 = استقرار معلن على نفس المسار
 * 2.x   = مسار تنفيذ جديد (مثلًا Go) إن حصل
 */
export const VERSION = '0.6.0'

/** git commit قصير — يُستبدل وقت البناء إن حابب */
export const COMMIT = 'dev'

/** تاريخ بناء ISO — يُستبدل وقت الـ Release */
export const BUILD_DATE = 'unknown'

export type VersionInfo = {
  product: string
  version: string
  commit: string
  buildDate: string
  node: string
  platform: string
  arch: string
}

export function getVersionInfo(): VersionInfo {
  return {
    product: PRODUCT,
    version: cleanVersion(VERSION),
    commit: COMMIT || 'dev',
    buildDate: BUILD_DATE || 'unknown',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  }
}

/** zpagent 0.6.0 (commit=dev node=v22 …) */
export function versionString(): string {
  const i = getVersionInfo()
  return `${i.product} ${i.version} (commit=${i.commit} node=${i.node} ${i.platform}/${i.arch})`
}

/** zpagent/0.6.0 */
export function shortVersion(): string {
  return `${PRODUCT}/${cleanVersion(VERSION)}`
}

/**
 * القيمة المخزّنة في النبضة / Server.agentVersion
 * مثال: 0.6.0 أو 0.6.0+abc1234
 */
export function agentVersionField(): string {
  const v = cleanVersion(VERSION)
  const c = (COMMIT || '').trim()
  if (c && c !== 'dev' && c !== 'unknown') {
    return `${v}+${c.slice(0, 7)}`
  }
  return v
}

export function isDevBuild(): boolean {
  const v = cleanVersion(VERSION)
  return (
    v.startsWith('0.') ||
    v.includes('dev') ||
    COMMIT === 'dev' ||
    BUILD_DATE === 'unknown'
  )
}

function cleanVersion(v: string): string {
  const s = (v || '').trim()
  if (!s) return '0.0.0-dev'
  return s.startsWith('v') ? s.slice(1) : s
}

export default {
  PRODUCT,
  VERSION,
  COMMIT,
  BUILD_DATE,
  getVersionInfo,
  versionString,
  shortVersion,
  agentVersionField,
  isDevBuild,
}