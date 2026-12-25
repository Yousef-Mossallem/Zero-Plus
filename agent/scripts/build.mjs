#!/usr/bin/env node
/**
 * scripts/build.mjs
 * ==================================================================
 * Production build & release packager for FALVEX Agent (falvex-agent).
 *
 * Outputs:
 *   - <outDir>/                 TypeScript build (index.js, ...) + bundle.mjs
 *   - <outDir>/release/         Self-contained release staging folder
 *                               (falvex-agent.mjs, configs, manifest + checksums)
 *   - <outDir>/release/<bin>    Optional standalone single binary (--binary)
 *
 * Usage:
 *   node scripts/build.mjs [options]
 * ==================================================================
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

// ------------------------------------------------------------------
// Paths & Constants
// ------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const AGENT_ROOT = path.resolve(__dirname, '..')

const DEFAULT_OUT_DIR = 'dist'
const DEFAULT_NODE_TARGET = 'node20'
const ENTRY_POINT = path.join(AGENT_ROOT, 'src', 'index.ts')

class BuildError extends Error {
  constructor(message, hint = null) {
    super(message)
    this.name = 'BuildError'
    this.hint = hint
  }
}

// ------------------------------------------------------------------
// CLI Parsing & Help
// ------------------------------------------------------------------

function printHelp() {
  console.log(`FALVEX Agent Build Script

Usage:
  node scripts/build.mjs [options]

Options:
  --binary                 Compile standalone single binary into <out-dir>/release/
  --clean                  Clean output directory before building (default)
  --no-clean               Keep existing files in output directory
  --minify                 Minify bundled output with esbuild
  --sourcemap              Generate source maps for the esbuild bundle
  --out-dir <path>         Override output directory (default: dist)
  --target <target>        Binary target (<platform>-<arch>, e.g. linux-x64)
                           or esbuild Node target (e.g. node22)
  --platform <platform>    Target OS for binary naming/compile (linux|win32|darwin)
  --arch <arch>            Target CPU arch for binary (x64|arm64)
  --no-tsc                 Skip TypeScript emit (still bundles with esbuild)
  -h, --help               Show this help message

Examples:
  node scripts/build.mjs
  node scripts/build.mjs --minify --sourcemap
  node scripts/build.mjs --binary --target linux-x64
  node scripts/build.mjs --out-dir dist-prod --no-clean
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
        binary: { type: 'boolean', default: false },
        clean: { type: 'boolean' },
        'no-clean': { type: 'boolean', default: false },
        minify: { type: 'boolean', default: false },
        sourcemap: { type: 'boolean', default: false },
        'out-dir': { type: 'string' },
        target: { type: 'string' },
        platform: { type: 'string' },
        arch: { type: 'string' },
        'no-tsc': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (err) {
    throw new BuildError(`Invalid CLI argument: ${err instanceof Error ? err.message : String(err)}`, 'Run with --help to see supported options.')
  }

  const v = parsed.values
  if (v.clean === true && v['no-clean'] === true) {
    throw new BuildError('Cannot specify both --clean and --no-clean.')
  }

  const clean = v['no-clean'] ? false : (v.clean ?? true)
  const outDirRel = (v['out-dir'] ?? DEFAULT_OUT_DIR).trim()
  if (!outDirRel) {
    throw new BuildError('--out-dir cannot be empty.')
  }

  let nodeTarget = DEFAULT_NODE_TARGET
  let targetPlatform = (v.platform ?? process.platform).trim()
  let targetArch = (v.arch ?? process.arch).trim()

  if (v.target) {
    const t = v.target.trim()
    if (/^node\d+/i.test(t)) {
      nodeTarget = t.toLowerCase()
    } else if (/^[a-z0-9]+-[a-z0-9]+$/i.test(t)) {
      const [plat, arch] = t.toLowerCase().split('-')
      if (!v.platform) targetPlatform = plat === 'windows' ? 'win32' : plat
      if (!v.arch) targetArch = arch === 'amd64' ? 'x64' : arch
    } else {
      throw new BuildError(
        `Unrecognized --target "${t}".`,
        'Use a platform-arch like "linux-x64" or a Node target like "node20".',
      )
    }
  }

  return {
    help: Boolean(v.help),
    binary: Boolean(v.binary),
    clean,
    minify: Boolean(v.minify),
    sourcemap: Boolean(v.sourcemap),
    skipTsc: Boolean(v['no-tsc']),
    outDir: path.resolve(AGENT_ROOT, outDirRel),
    nodeTarget,
    platform: targetPlatform,
    arch: targetArch,
  }
}

// ------------------------------------------------------------------
// Process & Filesystem Helpers
// ------------------------------------------------------------------

function runProcess(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? AGENT_ROOT,
      env: opts.env ?? process.env,
      windowsHide: true,
      stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'],
    })

    let stdout = ''
    let stderr = ''

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })

    child.on('error', (err) => {
      resolve({
        ok: false,
        code: null,
        stdout,
        stderr,
        error: err,
      })
    })

    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        code,
        stdout,
        stderr,
        error: null,
      })
    })
  })
}

async function readJson(filePath) {
  const raw = await readFile(filePath, 'utf8')
  return JSON.parse(raw)
}

async function fileSha256(filePath) {
  const hash = createHash('sha256')
  const data = await readFile(filePath)
  hash.update(data)
  return { sha256: hash.digest('hex'), bytes: data.byteLength }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function findOnPath(names) {
  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const localBin = path.join(AGENT_ROOT, 'node_modules', '.bin')
  const searchDirs = [localBin, ...dirs]

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

// ------------------------------------------------------------------
// Metadata Collection
// ------------------------------------------------------------------

async function readGitCommit() {
  const res = await runProcess('git', ['rev-parse', '--short', 'HEAD'])
  if (!res.ok) return 'dev'
  const sha = res.stdout.trim()
  return sha || 'dev'
}

async function collectBuildMetadata(opts) {
  const pkg = await readJson(path.join(AGENT_ROOT, 'package.json'))
  const tsconfig = await readJson(path.join(AGENT_ROOT, 'tsconfig.json'))

  let product = 'falvex-agent'
  let agentVersion = pkg.version ?? '0.0.0'
  const versionTsPath = path.join(AGENT_ROOT, 'src', 'version.ts')
  if (existsSync(versionTsPath)) {
    const versionSrc = await readFile(versionTsPath, 'utf8')
    const prodMatch = /export const PRODUCT\s*=\s*['"]([^'"]+)['"]/.exec(versionSrc)
    const verMatch = /export const VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionSrc)
    if (prodMatch?.[1]) product = prodMatch[1]
    if (verMatch?.[1]) agentVersion = verMatch[1]
  }

  const commit = await readGitCommit()
  const buildDate = new Date().toISOString()

  return {
    product,
    version: agentVersion,
    packageName: pkg.name ?? 'falvex-agent',
    packageVersion: pkg.version ?? agentVersion,
    commit,
    buildDate,
    tsconfigTarget: tsconfig?.compilerOptions?.target ?? 'ES2022',
    nodeVersion: process.version,
    nodeTarget: opts.nodeTarget,
    platform: opts.platform,
    arch: opts.arch,
  }
}

// ------------------------------------------------------------------
// Clean & TypeScript Step
// ------------------------------------------------------------------

async function cleanOutDir(outDir) {
  const resolved = path.resolve(outDir)
  const parsed = path.parse(resolved)
  if (
    resolved === parsed.root ||
    resolved === AGENT_ROOT ||
    resolved === path.dirname(AGENT_ROOT)
  ) {
    throw new BuildError(
      `Refusing to clean unsafe output path: ${resolved}`,
      'Specify a dedicated subdirectory such as "dist" or "dist/prod".',
    )
  }
  await rm(resolved, { recursive: true, force: true })
}

async function runTypeScriptCompile(outDir) {
  const tscEntry = path.join(AGENT_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!existsSync(tscEntry)) {
    throw new BuildError(
      'TypeScript compiler not found at node_modules/typescript/bin/tsc.',
      'Run "npm install" inside the agent directory first.',
    )
  }

  console.log('[build] running TypeScript compile...')
  const res = await runProcess(process.execPath, [
    tscEntry,
    '--project',
    path.join(AGENT_ROOT, 'tsconfig.json'),
    '--outDir',
    outDir,
  ])

  if (!res.ok) {
    const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
    throw new BuildError(
      `TypeScript compilation failed (exit code ${res.code ?? 'unknown'}):\n${output}`,
    )
  }
}

// ------------------------------------------------------------------
// Esbuild Bundling
// ------------------------------------------------------------------

async function loadEsbuild() {
  const esbuildEntry = path.join(AGENT_ROOT, 'node_modules', 'esbuild', 'lib', 'main.js')
  if (existsSync(esbuildEntry)) {
    return import(pathToFileURL(esbuildEntry).href)
  }
  try {
    return await import('esbuild')
  } catch {
    throw new BuildError(
      'esbuild is not installed in node_modules.',
      'Run "npm install" (or "npm install -D esbuild") inside the agent directory.',
    )
  }
}

function createVersionInjectPlugin(meta) {
  return {
    name: 'falvex-agent-version-metadata',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]version\.ts$/ }, async (args) => {
        let source = await readFile(args.path, 'utf8')
        source = source
          .replace(
            /export const COMMIT\s*=\s*['"][^'"]*['"]/,
            `export const COMMIT = ${JSON.stringify(meta.commit)}`,
          )
          .replace(
            /export const BUILD_DATE\s*=\s*['"][^'"]*['"]/,
            `export const BUILD_DATE = ${JSON.stringify(meta.buildDate)}`,
          )
        return { contents: source, loader: 'ts' }
      })
    },
  }
}

async function bundleWithEsbuild(meta, opts) {
  if (!existsSync(ENTRY_POINT)) {
    throw new BuildError(`Entry point not found: ${ENTRY_POINT}`)
  }

  const esbuild = await loadEsbuild()
  const outfile = path.join(opts.outDir, 'bundle.mjs')
  const pkg = await readJson(path.join(AGENT_ROOT, 'package.json'))

  const bannerLines = [
    `/* ${meta.product} ${meta.version} (commit=${meta.commit}, built=${meta.buildDate}) */`,
    "import { createRequire as __falvexCreateRequire } from 'node:module';",
    'const require = __falvexCreateRequire(import.meta.url);',
  ]

  console.log('[build] bundling with esbuild (ESM)...')
  const result = await esbuild.build({
    entryPoints: [ENTRY_POINT],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: opts.nodeTarget,
    minify: opts.minify,
    sourcemap: opts.sourcemap,
    metafile: true,
    logLevel: 'silent',
    banner: { js: bannerLines.join('\n') },
    plugins: [createVersionInjectPlugin(meta)],
    define: {
      'process.env.FALVEX_BUILD_VERSION': JSON.stringify(meta.version),
      'process.env.FALVEX_BUILD_COMMIT': JSON.stringify(meta.commit),
      'process.env.FALVEX_BUILD_DATE': JSON.stringify(meta.buildDate),
    },
    external: Object.keys(pkg.optionalDependencies ?? {}),
  })

  if (result.warnings?.length) {
    const formatted = await esbuild.formatMessages(result.warnings, {
      kind: 'warning',
      color: process.stdout.isTTY,
    })
    for (const w of formatted) console.warn(w.trimEnd())
  }

  return {
    esbuild,
    outfile,
    sourcemapFile: opts.sourcemap ? `${outfile}.map` : null,
  }
}

// ------------------------------------------------------------------
// Release Staging (dist/release/)
// ------------------------------------------------------------------

async function copyOptionalAsset(srcRel, destDir, destRel) {
  const srcAbs = path.join(AGENT_ROOT, srcRel)
  if (!existsSync(srcAbs)) return null

  const st = await stat(srcAbs)
  if (!st.isFile()) return null
  if (st.size === 0) {
    console.warn(`[build] skipping empty optional asset: ${srcRel}`)
    return null
  }

  const destAbs = path.join(destDir, destRel)
  await mkdir(path.dirname(destAbs), { recursive: true })
  await copyFile(srcAbs, destAbs)
  return { relPath: destRel.replace(/\\/g, '/'), absPath: destAbs }
}

async function stageReleaseDirectory(meta, opts, bundleResult) {
  const releaseDir = path.join(opts.outDir, 'release')
  await mkdir(releaseDir, { recursive: true })

  const stagedFiles = []

  // 1. Self-contained bundled entrypoint
  const releaseEntry = path.join(releaseDir, 'falvex-agent.mjs')
  await copyFile(bundleResult.outfile, releaseEntry)
  stagedFiles.push({ relPath: 'falvex-agent.mjs', absPath: releaseEntry })

  if (bundleResult.sourcemapFile && existsSync(bundleResult.sourcemapFile)) {
    const releaseMap = path.join(releaseDir, 'falvex-agent.mjs.map')
    await copyFile(bundleResult.sourcemapFile, releaseMap)
    stagedFiles.push({ relPath: 'falvex-agent.mjs.map', absPath: releaseMap })
  }

  // 2. Minimal release package.json for standalone execution
  const releasePkgPath = path.join(releaseDir, 'package.json')
  const releasePkg = {
    name: meta.packageName,
    version: meta.version,
    private: true,
    type: 'module',
    main: 'falvex-agent.mjs',
    engines: { node: '>=20.0.0' },
  }
  await writeFile(releasePkgPath, `${JSON.stringify(releasePkg, null, 2)}\n`, 'utf8')
  stagedFiles.push({ relPath: 'package.json', absPath: releasePkgPath })

  // 3. Existing runtime/config/packaging assets (safe when optional files are absent)
  const optionalAssets = [
    ['configs/agent.example.env', 'configs/agent.example.env'],
    ['packaging/linux/falvex-agent.service', 'packaging/linux/falvex-agent.service'],
  ]
  for (const [srcRel, destRel] of optionalAssets) {
    const copied = await copyOptionalAsset(srcRel, releaseDir, destRel)
    if (copied) stagedFiles.push(copied)
  }

  return { releaseDir, stagedFiles }
}

async function writeReleaseManifest(releaseDir, meta, mode, stagedFiles) {
  const artifacts = []
  for (const file of stagedFiles) {
    const { sha256, bytes } = await fileSha256(file.absPath)
    artifacts.push({
      path: file.relPath,
      bytes,
      sha256,
    })
  }

  const manifest = {
    product: meta.product,
    version: meta.version,
    packageVersion: meta.packageVersion,
    commit: meta.commit,
    buildDate: meta.buildDate,
    mode,
    target: {
      platform: meta.platform,
      arch: meta.arch,
      nodeTarget: meta.nodeTarget,
    },
    artifacts,
  }

  const manifestPath = path.join(releaseDir, 'build-manifest.json')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifestPath
}

// ------------------------------------------------------------------
// Standalone Single-Binary Compilation (--binary)
// ------------------------------------------------------------------

function binaryFileName(product, platform, arch) {
  const ext = platform === 'win32' ? '.exe' : ''
  return `${product}-${platform}-${arch}${ext}`
}

function resolveBunTarget(platform, arch) {
  const p = platform === 'win32' ? 'windows' : platform
  const allowedPlatforms = new Set(['linux', 'windows', 'darwin'])
  const allowedArches = new Set(['x64', 'arm64'])
  if (!allowedPlatforms.has(p) || !allowedArches.has(arch)) return null
  return `bun-${p}-${arch}`
}

async function compileWithBun(bunPath, bundlePath, outBinaryPath, opts) {
  const bunTarget = resolveBunTarget(opts.platform, opts.arch)
  if (!bunTarget) {
    throw new BuildError(
      `Unsupported Bun binary target: ${opts.platform}-${opts.arch}`,
      'Supported targets: linux-x64, linux-arm64, darwin-x64, darwin-arm64, win32-x64.',
    )
  }

  console.log(`[build] compiling standalone binary with Bun (${bunTarget})...`)
  const args = ['build', '--compile', `--target=${bunTarget}`, bundlePath, '--outfile', outBinaryPath]
  if (opts.minify) args.push('--minify')

  const res = await runProcess(bunPath, args)
  if (!res.ok) {
    const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
    throw new BuildError(`Bun standalone compilation failed:\n${output}`)
  }
}

async function compileWithNodeSea(esbuild, meta, opts, outBinaryPath) {
  if (opts.platform !== process.platform || opts.arch !== process.arch) {
    return {
      ok: false,
      reason: `Node SEA only targets current host (${process.platform}-${process.arch}), skipped for ${opts.platform}-${opts.arch}`,
    }
  }

  const postjectPath = await findOnPath(
    process.platform === 'win32' ? ['postject.cmd', 'postject.exe', 'postject'] : ['postject'],
  )
  const postjectModule = path.join(AGENT_ROOT, 'node_modules', 'postject', 'dist', 'cli.js')
  if (!postjectPath && !existsSync(postjectModule)) {
    return {
      ok: false,
      reason: 'Node SEA requires "postject" (not installed)',
    }
  }

  console.log('[build] compiling standalone binary with Node SEA...')
  const seaTmpDir = path.join(opts.outDir, '.sea-tmp')
  await mkdir(seaTmpDir, { recursive: true })

  try {
    const cjsBundle = path.join(seaTmpDir, 'sea-bundle.cjs')
    const seaBlob = path.join(seaTmpDir, 'sea-prep.blob')
    const seaConfig = path.join(seaTmpDir, 'sea-config.json')

    await esbuild.build({
      entryPoints: [ENTRY_POINT],
      outfile: cjsBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: opts.nodeTarget,
      minify: opts.minify,
      logLevel: 'silent',
      plugins: [createVersionInjectPlugin(meta)],
    })

    await writeFile(
      seaConfig,
      JSON.stringify(
        {
          main: cjsBundle,
          output: seaBlob,
          disableExperimentalSEAWarning: true,
          useSnapshot: false,
          useCodeCache: false,
        },
        null,
        2,
      ),
      'utf8',
    )

    const blobRes = await runProcess(process.execPath, ['--experimental-sea-config', seaConfig])
    if (!blobRes.ok) {
      throw new BuildError(
        `Node SEA blob generation failed:\n${blobRes.stderr || blobRes.stdout}`,
      )
    }

    await copyFile(process.execPath, outBinaryPath)

    if (process.platform === 'darwin') {
      await runProcess('codesign', ['--remove-signature', outBinaryPath])
    }

    const injectArgs = [
      outBinaryPath,
      'NODE_SEA_BLOB',
      seaBlob,
      '--sentinel-fuse',
      'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ]
    if (process.platform === 'darwin') {
      injectArgs.push('--macho-segment-name', 'NODE_SEA')
    }

    const injectRes = existsSync(postjectModule)
      ? await runProcess(process.execPath, [postjectModule, ...injectArgs])
      : await runProcess(postjectPath, injectArgs)

    if (!injectRes.ok) {
      throw new BuildError(
        `postject failed while injecting Node SEA blob:\n${injectRes.stderr || injectRes.stdout}`,
      )
    }

    if (process.platform === 'darwin') {
      await runProcess('codesign', ['--sign', '-', outBinaryPath])
    }
    if (process.platform !== 'win32') {
      await chmod(outBinaryPath, 0o755)
    }

    return { ok: true }
  } finally {
    await rm(seaTmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function compileBinary(esbuild, meta, opts, bundlePath, releaseDir) {
  const binName = binaryFileName(meta.product, opts.platform, opts.arch)
  const outBinaryPath = path.join(releaseDir, binName)
  const notes = []

  // Strategy 1: Bun (supports native + cross-platform compilation)
  const bunPath = await findOnPath(process.platform === 'win32' ? ['bun.exe', 'bun'] : ['bun'])
  if (bunPath) {
    await compileWithBun(bunPath, bundlePath, outBinaryPath, opts)
    return { relPath: binName, absPath: outBinaryPath, compiler: 'bun' }
  }
  notes.push('bun: not found in PATH')

  // Strategy 2: Node Single Executable Application (host platform/arch + postject)
  const seaRes = await compileWithNodeSea(esbuild, meta, opts, outBinaryPath)
  if (seaRes.ok) {
    return { relPath: binName, absPath: outBinaryPath, compiler: 'node-sea' }
  }
  notes.push(`node-sea: ${seaRes.reason}`)

  // Strategy 3: @yao-pkg/pkg or pkg if installed
  const pkgBin = await findOnPath(
    process.platform === 'win32' ? ['pkg.cmd', 'pkg.exe', 'pkg'] : ['pkg'],
  )
  if (pkgBin) {
    console.log(`[build] compiling standalone binary with pkg (${opts.platform}-${opts.arch})...`)
    const cjsTmp = path.join(opts.outDir, '.pkg-bundle.cjs')
    try {
      await esbuild.build({
        entryPoints: [ENTRY_POINT],
        outfile: cjsTmp,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: opts.nodeTarget,
        minify: opts.minify,
        logLevel: 'silent',
        plugins: [createVersionInjectPlugin(meta)],
      })
      const pkgPlatform = opts.platform === 'win32' ? 'win' : opts.platform === 'darwin' ? 'macos' : 'linux'
      const pkgTarget = `node20-${pkgPlatform}-${opts.arch}`
      const res = await runProcess(pkgBin, [cjsTmp, '--target', pkgTarget, '--output', outBinaryPath])
      if (!res.ok) {
        throw new BuildError(`pkg compilation failed:\n${res.stderr || res.stdout}`)
      }
      return { relPath: binName, absPath: outBinaryPath, compiler: 'pkg' }
    } finally {
      await rm(cjsTmp, { force: true }).catch(() => undefined)
    }
  }
  notes.push('pkg: not found in node_modules/.bin or PATH')

  throw new BuildError(
    `Cannot compile standalone binary for ${opts.platform}-${opts.arch} in this environment.`,
    [
      'Checked toolchains:',
      ...notes.map((n) => `  - ${n}`),
      'Standard bundle artifacts were built cleanly in dist/ and dist/release/.',
      'To build a standalone binary with --binary, install one of:',
      '  - Bun (recommended for Linux/macOS/Windows cross-builds): https://bun.sh',
      '  - postject (for native Node SEA builds on target host): npm install -D postject',
      '  - @yao-pkg/pkg: npm install -D @yao-pkg/pkg',
    ].join('\n'),
  )
}

// ------------------------------------------------------------------
// Reporting
// ------------------------------------------------------------------

async function listArtifactStats(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listArtifactStats(full)))
    } else if (entry.isFile()) {
      const st = await stat(full)
      out.push({ path: full, bytes: st.size })
    }
  }
  return out
}

async function printSummary(meta, opts, releaseDir, binaryInfo, elapsedMs) {
  const relDirFiles = await listArtifactStats(releaseDir)
  const bundleStat = await stat(path.join(opts.outDir, 'bundle.mjs'))

  console.log('')
  console.log(`[build] complete in ${elapsedMs}ms`)
  console.log(
    `[build] ${meta.product} v${meta.version} (pkg=${meta.packageVersion}, commit=${meta.commit}, target=${opts.platform}/${opts.arch})`,
  )
  console.log(`[build] outDir: ${path.relative(AGENT_ROOT, opts.outDir) || '.'}`)
  console.log(`  - ${path.relative(AGENT_ROOT, path.join(opts.outDir, 'bundle.mjs'))} (${formatBytes(bundleStat.size)})`)
  if (!opts.skipTsc && existsSync(path.join(opts.outDir, 'index.js'))) {
    const idxStat = await stat(path.join(opts.outDir, 'index.js'))
    console.log(`  - ${path.relative(AGENT_ROOT, path.join(opts.outDir, 'index.js'))} (${formatBytes(idxStat.size)})`)
  }
  console.log(`[build] release staging: ${path.relative(AGENT_ROOT, releaseDir)}`)
  for (const item of relDirFiles) {
    console.log(`  - ${path.relative(AGENT_ROOT, item.path)} (${formatBytes(item.bytes)})`)
  }
  if (binaryInfo) {
    console.log(`[build] standalone binary (${binaryInfo.compiler}): ${path.relative(AGENT_ROOT, binaryInfo.absPath)}`)
  }
}

// ------------------------------------------------------------------
// Main
// ------------------------------------------------------------------

async function main() {
  const startedAt = Date.now()
  const opts = parseCliArgs(process.argv.slice(2))

  if (opts.help) {
    printHelp()
    return
  }

  const meta = await collectBuildMetadata(opts)

  if (opts.clean) {
    console.log(`[build] cleaning ${path.relative(AGENT_ROOT, opts.outDir) || opts.outDir}...`)
    await cleanOutDir(opts.outDir)
  }
  await mkdir(opts.outDir, { recursive: true })

  if (!opts.skipTsc) {
    await runTypeScriptCompile(opts.outDir)
  }

  const bundleResult = await bundleWithEsbuild(meta, opts)
  const { releaseDir, stagedFiles } = await stageReleaseDirectory(meta, opts, bundleResult)

  let binaryInfo = null
  if (opts.binary) {
    binaryInfo = await compileBinary(
      bundleResult.esbuild,
      meta,
      opts,
      bundleResult.outfile,
      releaseDir,
    )
    stagedFiles.push({ relPath: binaryInfo.relPath, absPath: binaryInfo.absPath })
  }

  await writeReleaseManifest(
    releaseDir,
    meta,
    opts.binary ? 'binary' : 'bundle',
    stagedFiles,
  )

  await printSummary(meta, opts, releaseDir, binaryInfo, Date.now() - startedAt)
}

main().catch((err) => {
  if (err instanceof BuildError) {
    console.error(`[build] error: ${err.message}`)
    if (err.hint) {
      console.error(err.hint)
    }
  } else {
    console.error(`[build] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  }
  process.exit(1)
})
