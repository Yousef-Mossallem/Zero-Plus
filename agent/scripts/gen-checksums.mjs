#!/usr/bin/env node
/**
 * scripts/gen-checksums.mjs
 * ==================================================================
 * Generates and verifies SHA-256 checksums (sha256sum-compatible) for
 * FALVEX Agent release artifacts in dist/release/ (bundles,
 * standalone binaries, config templates, and packaging assets).
 *
 * Usage:
 *   node scripts/gen-checksums.mjs [options]
 * ==================================================================
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// ------------------------------------------------------------------
// Constants & Errors
// ------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const AGENT_ROOT = path.resolve(__dirname, '..')

const DEFAULT_RELEASE_DIR = path.join('dist', 'release')
const DEFAULT_CHECKSUMS_FILE = 'checksums.txt'
const MANIFEST_FILE = 'build-manifest.json'

class ChecksumError extends Error {
  constructor(message, hint = null) {
    super(message)
    this.name = 'ChecksumError'
    this.hint = hint
  }
}

// ------------------------------------------------------------------
// CLI
// ------------------------------------------------------------------

function printHelp() {
  console.log(`FALVEX Agent Release Checksum Tool

Usage:
  node scripts/gen-checksums.mjs [options]

Options:
  --dir <path>             Release directory to scan (default: dist/release)
  --out-dir <path>         Alias for --dir
  --output <path>          Output checksums file path (default: <dir>/checksums.txt)
  -i, --include <path>     Additional file to include in checksums (repeatable)
  --include-manifest       Include build-manifest.json in checksums.txt
  --verify                 Verify existing checksums.txt against files on disk
  -q, --quiet              Minimal output
  -h, --help               Show this help message

Examples:
  node scripts/gen-checksums.mjs
  node scripts/gen-checksums.mjs --dir dist/release
  node scripts/gen-checksums.mjs --include webinstall/install.sh
  node scripts/gen-checksums.mjs --verify
`)
}

function parseCliArgs(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        dir: { type: 'string' },
        'out-dir': { type: 'string' },
        output: { type: 'string' },
        include: { type: 'string', short: 'i', multiple: true },
        'include-manifest': { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        quiet: { type: 'boolean', short: 'q', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (err) {
    throw new ChecksumError(
      `Invalid CLI argument: ${err instanceof Error ? err.message : String(err)}`,
      'Run with --help to see supported options.',
    )
  }

  const v = parsed.values
  if (v.dir && v['out-dir'] && path.resolve(AGENT_ROOT, v.dir) !== path.resolve(AGENT_ROOT, v['out-dir'])) {
    throw new ChecksumError('Conflicting --dir and --out-dir values specified.')
  }

  const rawDir = (v.dir ?? v['out-dir'] ?? DEFAULT_RELEASE_DIR).trim()
  if (!rawDir) {
    throw new ChecksumError('--dir cannot be empty.')
  }

  const releaseDir = path.resolve(AGENT_ROOT, rawDir)
  const outputPath = v.output
    ? path.resolve(AGENT_ROOT, v.output.trim())
    : path.join(releaseDir, DEFAULT_CHECKSUMS_FILE)

  return {
    help: Boolean(v.help),
    releaseDir,
    outputPath,
    includes: v.include ?? [],
    includeManifest: Boolean(v['include-manifest']),
    verify: Boolean(v.verify),
    quiet: Boolean(v.quiet),
  }
}

// ------------------------------------------------------------------
// Hashing & Discovery
// ------------------------------------------------------------------

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    let bytes = 0
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => {
      bytes += chunk.length
      hash.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }))
  })
}

async function ensureReleaseDir(releaseDir) {
  if (!existsSync(releaseDir)) {
    throw new ChecksumError(
      `Release directory does not exist: ${releaseDir}`,
      'Run "node scripts/build.mjs" first to generate release artifacts.',
    )
  }
  const st = await stat(releaseDir)
  if (!st.isDirectory()) {
    throw new ChecksumError(`Release path is not a directory: ${releaseDir}`)
  }
}

function isIgnoredArtifact(relPosix, absPath, opts) {
  if (path.resolve(absPath) === path.resolve(opts.outputPath)) return true
  const base = path.posix.basename(relPosix)
  if (!opts.includeManifest && relPosix === MANIFEST_FILE) return true
  if (base === DEFAULT_CHECKSUMS_FILE) return true
  if (base === '.DS_Store' || base.endsWith('.tmp')) return true
  return false
}

async function collectReleaseFiles(rootDir, opts, currentDir = rootDir) {
  const entries = await readdir(currentDir, { withFileTypes: true })
  const files = []

  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectReleaseFiles(rootDir, opts, absPath)))
      continue
    }
    if (!entry.isFile()) continue

    const relPosix = toPosix(path.relative(rootDir, absPath))
    if (isIgnoredArtifact(relPosix, absPath, opts)) continue
    files.push({ relPath: relPosix, absPath })
  }

  return files
}

async function resolveIncludedFiles(includes, releaseDir) {
  const extra = []
  for (const raw of includes) {
    const trimmed = raw.trim()
    if (!trimmed) continue

    const candidates = [
      path.resolve(releaseDir, trimmed),
      path.resolve(process.cwd(), trimmed),
      path.resolve(AGENT_ROOT, trimmed),
    ]
    const found = candidates.find((p) => existsSync(p))
    if (!found) {
      throw new ChecksumError(`Included file not found: ${trimmed}`)
    }
    const st = await stat(found)
    if (!st.isFile()) {
      throw new ChecksumError(`Included path is not a file: ${found}`)
    }

    const relFromRelease = path.relative(releaseDir, found)
    const insideRelease =
      relFromRelease !== '' &&
      !relFromRelease.startsWith('..') &&
      !path.isAbsolute(relFromRelease)

    const relPath = insideRelease
      ? toPosix(relFromRelease)
      : path.basename(found)

    extra.push({ relPath, absPath: found })
  }
  return extra
}

function sortTargets(targets) {
  const priority = (rel) => {
    if (/^falvex-agent(?:-[a-z0-9_-]+)?(?:\.exe)?$/i.test(rel)) return 0
    if (rel === 'falvex-agent.mjs' || rel === 'falvex-agent.mjs.map') return 1
    if (rel === 'install.sh' || rel === 'install.ps1') return 2
    return 3
  }
  return [...targets].sort((a, b) => {
    const pa = priority(a.relPath)
    const pb = priority(b.relPath)
    if (pa !== pb) return pa - pb
    return a.relPath.localeCompare(b.relPath)
  })
}

async function crossCheckManifest(releaseDir, hashedEntries, quiet) {
  const manifestPath = path.join(releaseDir, MANIFEST_FILE)
  if (!existsSync(manifestPath)) return

  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (err) {
    console.warn(
      `[checksums] warning: could not parse ${MANIFEST_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }

  if (!Array.isArray(manifest?.artifacts)) return

  const byPath = new Map(hashedEntries.map((e) => [e.relPath, e]))
  let mismatches = 0
  for (const item of manifest.artifacts) {
    if (!item?.path || !item?.sha256) continue
    const entry = byPath.get(item.path)
    if (!entry) continue
    if (entry.sha256 !== item.sha256) {
      mismatches += 1
      console.warn(
        `[checksums] warning: ${item.path} hash differs from ${MANIFEST_FILE} (file modified after build?)`,
      )
    }
  }

  if (!quiet && mismatches === 0) {
    console.log(`[checksums] cross-checked against ${MANIFEST_FILE} (ok)`)
  }
}

// ------------------------------------------------------------------
// Generate & Verify Modes
// ------------------------------------------------------------------

async function runGenerate(opts) {
  await ensureReleaseDir(opts.releaseDir)

  const discovered = await collectReleaseFiles(opts.releaseDir, opts)
  const extra = await resolveIncludedFiles(opts.includes, opts.releaseDir)

  const deduped = new Map()
  for (const item of [...discovered, ...extra]) {
    deduped.set(item.relPath, item)
  }

  const targets = sortTargets(Array.from(deduped.values()))
  if (targets.length === 0) {
    throw new ChecksumError(
      `No hashable release files found in ${opts.releaseDir}.`,
      'Run "node scripts/build.mjs" first to build release artifacts.',
    )
  }

  const results = []
  for (const target of targets) {
    const { sha256, bytes } = await sha256File(target.absPath)
    results.push({ ...target, sha256, bytes })
  }

  // Always write LF line endings + two-space separator for Linux sha256sum -c compatibility
  const content = `${results.map((r) => `${r.sha256}  ${r.relPath}`).join('\n')}\n`
  await writeFile(opts.outputPath, content, 'utf8')

  await crossCheckManifest(opts.releaseDir, results, opts.quiet)

  if (!opts.quiet) {
    console.log(`[checksums] wrote ${results.length} SHA-256 entries to ${path.relative(AGENT_ROOT, opts.outputPath) || opts.outputPath}`)
    for (const r of results) {
      console.log(`  ${r.sha256}  ${r.relPath}`)
    }
  }
}

async function runVerify(opts) {
  await ensureReleaseDir(opts.releaseDir)

  if (!existsSync(opts.outputPath)) {
    throw new ChecksumError(
      `Checksums file not found: ${opts.outputPath}`,
      'Run "node scripts/gen-checksums.mjs" first to generate checksums.txt.',
    )
  }

  const raw = await readFile(opts.outputPath, 'utf8')
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'))

  if (lines.length === 0) {
    throw new ChecksumError(`Checksums file is empty: ${opts.outputPath}`)
  }

  const baseDir = path.dirname(opts.outputPath)
  let failures = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const match = /^([a-fA-F0-9]{64}) [ *](.+)$/.exec(line)
    if (!match) {
      failures += 1
      console.error(`[checksums] INVALID line ${i + 1}: ${line}`)
      continue
    }

    const expected = match[1].toLowerCase()
    const relPath = match[2]
    const targetPath = path.resolve(baseDir, relPath)
    const relCheck = path.relative(baseDir, targetPath)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      failures += 1
      console.error(`[checksums] UNSAFE path in checksums.txt: ${relPath}`)
      continue
    }

    if (!existsSync(targetPath)) {
      failures += 1
      console.error(`[checksums] MISSING  ${relPath}`)
      continue
    }

    const { sha256 } = await sha256File(targetPath)
    if (sha256 !== expected) {
      failures += 1
      console.error(`[checksums] MISMATCH ${relPath} (expected ${expected}, got ${sha256})`)
      continue
    }

    if (!opts.quiet) {
      console.log(`[checksums] OK       ${relPath}`)
    }
  }

  if (failures > 0) {
    throw new ChecksumError(`Checksum verification failed (${failures} of ${lines.length} entries failed).`)
  }

  if (!opts.quiet) {
    console.log(`[checksums] verified ${lines.length} artifact(s) successfully`)
  }
}

// ------------------------------------------------------------------
// Main
// ------------------------------------------------------------------

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  if (opts.verify) {
    await runVerify(opts)
  } else {
    await runGenerate(opts)
  }
}

main().catch((err) => {
  if (err instanceof ChecksumError) {
    console.error(`[checksums] error: ${err.message}`)
    if (err.hint) {
      console.error(err.hint)
    }
  } else {
    console.error(`[checksums] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  }
  process.exit(1)
})
