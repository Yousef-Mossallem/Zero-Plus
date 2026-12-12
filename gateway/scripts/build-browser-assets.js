#!/usr/bin/env node
// ==================================================================
// Zero Plus Gateway - Browser Asset Build Script (Step 49)
// ------------------------------------------------------------------
// Builds and minifies browser tracking scripts with size enforcement
// ==================================================================

const { build } = require('esbuild');
const { readFileSync, writeFileSync, mkdirSync, statSync } = require('fs');
const { join, dirname } = require('path');
const { createHash } = require('crypto');
const { gzipSync } = require('zlib');

const ROOT = join(__dirname, '..');
const SOURCE_DIR = join(ROOT, 'src/behavior/client');
const OUTPUT_DIR = join(ROOT, 'dist/public/tracking');

// Size limits (compressed, in bytes)
const MAX_ACTIVE_SCRIPT_SIZE = 15 * 1024; // 15 KiB
const MAX_DISABLE_SCRIPT_SIZE = 2 * 1024; // 2 KiB

// Shared contract constants
const CONTRACT_PATH = join(ROOT, 'src/behavior/contract.ts');

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
}

function hashFile(content) {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function getCompressedSize(content) {
  const compressed = gzipSync(content);
  return compressed.length;
}

function checkSize(label, content, maxSize) {
  const size = Buffer.byteLength(content, 'utf8');
  const compressedSize = getCompressedSize(content);
  
  console.log(`${label}:`);
  console.log(`  Raw size: ${size} bytes`);
  console.log(`  Compressed size: ${compressedSize} bytes`);
  console.log(`  Limit: ${maxSize} bytes`);
  
  if (compressedSize > maxSize) {
    console.error(`\n❌ ${label} exceeds size limit!`);
    console.error(`   Compressed: ${compressedSize} bytes`);
    console.error(`   Limit: ${maxSize} bytes`);
    console.error(`   Excess: ${compressedSize - maxSize} bytes`);
    return false;
  }
  
  console.log(`  ✓ Within limit\n`);
  return true;
}

async function buildScript(entryPoint, outputName) {
  const outputPath = join(OUTPUT_DIR, outputName);
  
  await build({
    entryPoints: [entryPoint],
    bundle: true,
    minify: true,
    target: ['es2020', 'chrome80', 'firefox78', 'safari14', 'edge80'],
    format: 'iife',
    outfile: outputPath,
    platform: 'browser',
    sourcemap: false,
    treeShaking: true,
    legalComments: 'none',
    logLevel: 'info',
  });
  
  return readFileSync(outputPath, 'utf8');
}

async function main() {
  console.log('Building browser tracking assets...\n');
  
  ensureDir(OUTPUT_DIR);
  
  // Build active tracking script
  console.log('Building active tracker...');
  const activeScript = await buildScript(
    join(SOURCE_DIR, 'tracker.source.js'),
    'tracker.min.js'
  );
  
  if (!checkSize('Active tracker', activeScript, MAX_ACTIVE_SCRIPT_SIZE)) {
    process.exit(1);
  }
  
  // Create disable/cleanup script (simple inline script)
  console.log('Creating disable script...');
  const disableScript = `(function(){try{var c='__zp_tid';document.cookie=c+'=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/;SameSite=Lax';try{localStorage.removeItem('zp_session')}catch(e){}try{sessionStorage.removeItem('zp_batch')}catch(e){}console.log('[ZP] Tracking disabled')}catch(e){}})();`;
  
  writeFileSync(join(OUTPUT_DIR, 'disable.min.js'), disableScript, 'utf8');
  
  if (!checkSize('Disable script', disableScript, MAX_DISABLE_SCRIPT_SIZE)) {
    process.exit(1);
  }
  
  // Generate manifest
  console.log('Generating manifest...');
  const manifest = {
    version: '1.0.0',
    buildTime: new Date().toISOString(),
    files: {
      tracker: {
        name: 'tracker.min.js',
        hash: hashFile(activeScript),
        size: Buffer.byteLength(activeScript, 'utf8'),
        compressedSize: getCompressedSize(activeScript),
      },
      disable: {
        name: 'disable.min.js',
        hash: hashFile(disableScript),
        size: Buffer.byteLength(disableScript, 'utf8'),
        compressedSize: getCompressedSize(disableScript),
      },
    },
  };
  
  writeFileSync(
    join(OUTPUT_DIR, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );
  
  console.log('Manifest:');
  console.log(JSON.stringify(manifest, null, 2));
  console.log('\n✓ Browser assets built successfully');
}

main().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
