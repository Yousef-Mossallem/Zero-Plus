// backend/src/modules/reports/knowledge.loader.ts
// ==================================================================
// Zero Plus - Reports / Assistant Knowledge Loader (Step 85)
// ------------------------------------------------------------------
// Loads the approved Markdown knowledge documents from an explicit,
// deterministic manifest. It is independent from Reports/Chat
// business logic and from Gemini networking.
//
// Guarantees:
//   - Explicit, platform-independent document order (manifest order).
//   - Deterministic content hash (`sha256:<hex>`) covering order,
//     identifiers, classification and content.
//   - Explicit separation between stable core knowledge (sent in the
//     stable system-instruction prefix) and File Search documents
//     (only sent through optional File Search retrieval).
//   - Conservative, clearly-labelled token ESTIMATES (never exact).
//   - Configurable size threshold warnings (never fatal).
//   - Runtime-safe path resolution for tsx (src) and compiled (dist).
//   - Never enumerates directories or reads arbitrary files.
// ==================================================================

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ==================================================================
// Manifest (explicit + deterministic)
// ==================================================================

export type KnowledgeClassification =
  | "core-rules"
  | "core-knowledge"
  | "file-search";

export type KnowledgeGroup = "core" | "fileSearch";

export interface KnowledgeManifestEntry {
  readonly id: string;
  readonly file: string;
  readonly classification: KnowledgeClassification;
}

/**
 * Approved knowledge manifest.
 *
 * Order is the single source of truth and MUST NOT depend on the
 * filesystem, locale, or `readdir()` ordering.
 *
 * - `rules`  : approved global assistant rulebook (stable prefix).
 * - `product`: approved core product knowledge (stable prefix).
 * - remaining: larger/operational references exposed only through
 *   optional File Search retrieval (never duplicated in the prefix).
 */
export const KNOWLEDGE_MANIFEST: readonly KnowledgeManifestEntry[] =
  Object.freeze([
    Object.freeze({
      id: "rules",
      file: "rules.md",
      classification: "core-rules" as const,
    }),
    Object.freeze({
      id: "product",
      file: "product.md",
      classification: "core-knowledge" as const,
    }),
    Object.freeze({
      id: "pages",
      file: "pages.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "agent-and-tunnel",
      file: "agent-and-tunnel.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "behavior",
      file: "behavior.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "reports",
      file: "reports.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "concepts",
      file: "concepts.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "policies",
      file: "policies.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "glossary",
      file: "glossary.md",
      classification: "file-search" as const,
    }),
    Object.freeze({
      id: "troubleshooting",
      file: "troubleshooting.md",
      classification: "file-search" as const,
    }),
  ]);

const MANIFEST_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]*\.md$/;
const MANIFEST_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const DOCUMENT_SEPARATOR = "\n\n---\n\n";

// ==================================================================
// Errors
// ==================================================================

export type KnowledgeLoaderErrorCode =
  | "KNOWLEDGE_DIR_NOT_FOUND"
  | "KNOWLEDGE_INVALID_MANIFEST"
  | "KNOWLEDGE_FILE_MISSING"
  | "KNOWLEDGE_FILE_EMPTY"
  | "KNOWLEDGE_FILE_UNREADABLE"
  | "KNOWLEDGE_INVALID_ENCODING";

export class KnowledgeLoaderError extends Error {
  public readonly code: KnowledgeLoaderErrorCode;
  public readonly file?: string;

  constructor(
    message: string,
    code: KnowledgeLoaderErrorCode,
    options?: { file?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "KnowledgeLoaderError";
    this.code = code;
    this.file = options?.file;
  }
}

// ==================================================================
// Thresholds
// ==================================================================

export interface KnowledgeThresholds {
  /** Estimated token ceiling for stable core knowledge. */
  coreMaxTokens: number;
  /** Estimated token ceiling for the whole knowledge set. */
  totalMaxTokens: number;
  /**
   * Conservative explicit-context-cache minimum (estimated tokens).
   * Not a claim about a specific platform limit; configurable.
   */
  cacheMinTokens: number;
}

export const DEFAULT_KNOWLEDGE_THRESHOLDS: Readonly<KnowledgeThresholds> =
  Object.freeze({
    coreMaxTokens: 60_000,
    // Above the current approved knowledge set (~525K conservative
    // estimate) so fresh deployments do not warn on approved content.
    totalMaxTokens: 600_000,
    cacheMinTokens: 4_096,
  });

function envPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function readKnowledgeThresholds(
  env: NodeJS.ProcessEnv = process.env,
): KnowledgeThresholds {
  return {
    coreMaxTokens: envPositiveInt(
      env,
      "GEMINI_KNOWLEDGE_CORE_MAX_TOKENS",
      DEFAULT_KNOWLEDGE_THRESHOLDS.coreMaxTokens,
    ),
    totalMaxTokens: envPositiveInt(
      env,
      "GEMINI_KNOWLEDGE_TOTAL_MAX_TOKENS",
      DEFAULT_KNOWLEDGE_THRESHOLDS.totalMaxTokens,
    ),
    cacheMinTokens: envPositiveInt(
      env,
      "GEMINI_CACHE_MIN_TOKENS",
      DEFAULT_KNOWLEDGE_THRESHOLDS.cacheMinTokens,
    ),
  };
}

// ==================================================================
// Token estimation (conservative, deterministic, clearly an estimate)
// ==================================================================

export const TOKEN_ESTIMATE_METHOD = "conservative_chars_div_3" as const;
export const TOKEN_ESTIMATE_NOTE =
  "Estimated tokens = ceil(characters / 3). This is a conservative local estimate, not an exact Gemini tokenizer count. Provider usageMetadata is authoritative for real requests.";

/**
 * Deterministic local token estimate. Never performs network I/O and
 * never claims to be an exact Gemini token count.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3);
}

// ==================================================================
// Result types
// ==================================================================

export interface KnowledgeDocument {
  readonly id: string;
  readonly file: string;
  readonly classification: KnowledgeClassification;
  readonly group: KnowledgeGroup;
  readonly content: string;
  readonly bytes: number;
  readonly chars: number;
  readonly estimatedTokens: number;
  readonly sha256: string;
}

export interface KnowledgeGroupSummary {
  readonly documents: readonly KnowledgeDocument[];
  readonly content: string;
  readonly chars: number;
  readonly estimatedTokens: number;
}

export type KnowledgeWarningCode =
  | "CORE_TOKENS_EXCEEDED"
  | "TOTAL_TOKENS_EXCEEDED"
  | "CACHE_MIN_TOKENS_NOT_MET";

export interface KnowledgeWarning {
  readonly code: KnowledgeWarningCode;
  readonly group: "core" | "fileSearch" | "total";
  readonly value: number;
  readonly threshold: number;
  readonly message: string;
}

export interface KnowledgeBundle {
  /** Stable format: `sha256:<64 lowercase hex>`. */
  readonly version: string;
  readonly core: KnowledgeGroupSummary;
  readonly fileSearch: KnowledgeGroupSummary;
  readonly totalBytes: number;
  readonly totalChars: number;
  readonly totalEstimatedTokens: number;
  readonly tokenEstimate: {
    readonly method: typeof TOKEN_ESTIMATE_METHOD;
    readonly note: string;
  };
  readonly thresholds: KnowledgeThresholds;
  readonly warnings: readonly KnowledgeWarning[];
}

// ==================================================================
// Logging (safe, metadata only - never knowledge contents)
// ==================================================================

export interface KnowledgeLogger {
  warn?(obj: Record<string, unknown>, msg?: string): void;
}

// ==================================================================
// Path resolution
// ==================================================================

export interface KnowledgePathOptions {
  /** Directory containing knowledge.loader(.js|.ts). Defaults to this module's dir. */
  moduleDir?: string;
  /** Working directory fallback. Defaults to process.cwd(). */
  cwd?: string;
}

function isDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves the knowledge directory for both runtime layouts:
 *   1. Sibling `knowledge/` next to this module.
 *      - tsx: `src/modules/reports/knowledge`
 *      - compiled: `dist/modules/reports/knowledge` (build copies files)
 *   2. Repo layout fallback: `<backend>/src/modules/reports/knowledge`
 *      from `dist/modules/reports`.
 *   3. Working-directory fallbacks (backend dir or repo root).
 *
 * The first existing candidate directory wins; missing individual
 * files are then reported as typed loader errors (never silently
 * skipped).
 */
export function resolveKnowledgeDir(options: KnowledgePathOptions = {}): string {
  const moduleDir =
    options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const cwd = options.cwd ?? process.cwd();

  const candidates = [
    path.join(moduleDir, "knowledge"),
    path.resolve(
      moduleDir,
      "..",
      "..",
      "..",
      "src",
      "modules",
      "reports",
      "knowledge",
    ),
    path.resolve(cwd, "src", "modules", "reports", "knowledge"),
    path.resolve(cwd, "backend", "src", "modules", "reports", "knowledge"),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isDirectory(normalized)) return normalized;
  }

  throw new KnowledgeLoaderError(
    "Knowledge directory not found in any supported runtime location",
    "KNOWLEDGE_DIR_NOT_FOUND",
  );
}

// ==================================================================
// Manifest validation + reading
// ==================================================================

function validateManifest(manifest: readonly KnowledgeManifestEntry[]): void {
  if (!manifest.length) {
    throw new KnowledgeLoaderError(
      "Knowledge manifest must not be empty",
      "KNOWLEDGE_INVALID_MANIFEST",
    );
  }

  const ids = new Set<string>();
  const files = new Set<string>();

  for (const entry of manifest) {
    if (
      typeof entry.id !== "string" ||
      !MANIFEST_ID_PATTERN.test(entry.id) ||
      ids.has(entry.id)
    ) {
      throw new KnowledgeLoaderError(
        `Invalid or duplicate knowledge id: ${String(entry.id)}`,
        "KNOWLEDGE_INVALID_MANIFEST",
        { file: entry.file },
      );
    }
    if (
      typeof entry.file !== "string" ||
      !MANIFEST_FILE_PATTERN.test(entry.file) ||
      entry.file.includes("..") ||
      files.has(entry.file)
    ) {
      throw new KnowledgeLoaderError(
        `Invalid or duplicate knowledge filename: ${String(entry.file)}`,
        "KNOWLEDGE_INVALID_MANIFEST",
        { file: entry.file },
      );
    }
    if (
      entry.classification !== "core-rules" &&
      entry.classification !== "core-knowledge" &&
      entry.classification !== "file-search"
    ) {
      throw new KnowledgeLoaderError(
        `Invalid knowledge classification for ${entry.file}`,
        "KNOWLEDGE_INVALID_MANIFEST",
        { file: entry.file },
      );
    }
    ids.add(entry.id);
    files.add(entry.file);
  }
}

function classificationToGroup(
  classification: KnowledgeClassification,
): KnowledgeGroup {
  return classification === "file-search" ? "fileSearch" : "core";
}

function normalizeText(raw: string): string {
  // Strip UTF-8 BOM, normalize line endings for cross-platform
  // deterministic hashing (Windows/Linux/Docker checkouts).
  return raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function resolveDocumentPath(knowledgeDir: string, file: string): string {
  const root = path.resolve(knowledgeDir);
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    throw new KnowledgeLoaderError(
      `Refusing to read a knowledge file outside the knowledge directory: ${file}`,
      "KNOWLEDGE_INVALID_MANIFEST",
      { file },
    );
  }
  return full;
}

async function readManifestDocument(
  knowledgeDir: string,
  entry: KnowledgeManifestEntry,
): Promise<KnowledgeDocument> {
  const fullPath = resolveDocumentPath(knowledgeDir, entry.file);

  let buffer: Buffer;
  try {
    buffer = await readFile(fullPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new KnowledgeLoaderError(
        `Required knowledge file is missing: ${entry.file}`,
        "KNOWLEDGE_FILE_MISSING",
        { file: entry.file, cause: err },
      );
    }
    throw new KnowledgeLoaderError(
      `Unable to read knowledge file: ${entry.file}`,
      "KNOWLEDGE_FILE_UNREADABLE",
      { file: entry.file, cause: err },
    );
  }

  if (buffer.length === 0) {
    throw new KnowledgeLoaderError(
      `Required knowledge file is empty: ${entry.file}`,
      "KNOWLEDGE_FILE_EMPTY",
      { file: entry.file },
    );
  }

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch (err) {
    throw new KnowledgeLoaderError(
      `Knowledge file is not valid UTF-8: ${entry.file}`,
      "KNOWLEDGE_INVALID_ENCODING",
      { file: entry.file, cause: err },
    );
  }

  const content = normalizeText(decoded);
  if (!content.trim()) {
    throw new KnowledgeLoaderError(
      `Required knowledge file is empty: ${entry.file}`,
      "KNOWLEDGE_FILE_EMPTY",
      { file: entry.file },
    );
  }

  return {
    id: entry.id,
    file: entry.file,
    classification: entry.classification,
    group: classificationToGroup(entry.classification),
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    chars: content.length,
    estimatedTokens: estimateTokens(content),
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
  };
}

// ==================================================================
// Deterministic version hash
// ==================================================================

/**
 * Length-prefixed serialization: order, id, file, classification and
 * content are all hashed with unambiguous boundaries.
 * Format: `sha256:<64 lowercase hex>`.
 */
function computeKnowledgeVersion(
  documents: readonly KnowledgeDocument[],
): string {
  const hash = createHash("sha256");
  hash.update("zero-plus-knowledge-v1\0");

  for (const doc of documents) {
    hash.update(`id:${Buffer.byteLength(doc.id, "utf8")}:${doc.id}\0`);
    hash.update(`file:${Buffer.byteLength(doc.file, "utf8")}:${doc.file}\0`);
    hash.update(
      `classification:${Buffer.byteLength(doc.classification, "utf8")}:${doc.classification}\0`,
    );
    hash.update(`content:${Buffer.byteLength(doc.content, "utf8")}:`);
    hash.update(doc.content, "utf8");
    hash.update("\0");
  }

  return `sha256:${hash.digest("hex")}`;
}

// ==================================================================
// Loader options + in-memory cache
// ==================================================================

export interface KnowledgeLoadOptions extends KnowledgePathOptions {
  /** Explicit knowledge directory (skips runtime path resolution). */
  knowledgeDir?: string;
  /** Manifest override (primarily for deterministic tests). */
  manifest?: readonly KnowledgeManifestEntry[];
  /** Threshold overrides. */
  thresholds?: Partial<KnowledgeThresholds>;
  /** Environment source for default thresholds. */
  env?: NodeJS.ProcessEnv;
  logger?: KnowledgeLogger;
  /** Set false to bypass the in-memory cache. */
  useCache?: boolean;
}

interface CacheEntry {
  readonly key: string;
  readonly promise: Promise<KnowledgeBundle>;
}

const bundleCache = new Map<string, CacheEntry>();

export function clearKnowledgeCache(): void {
  bundleCache.clear();
}

function buildCacheKey(
  dir: string,
  manifest: readonly KnowledgeManifestEntry[],
  thresholds: KnowledgeThresholds,
): string {
  return JSON.stringify({
    dir: path.resolve(dir),
    manifest: manifest.map((m) => [m.id, m.file, m.classification]),
    thresholds,
  });
}

function buildWarnings(
  coreTokens: number,
  totalTokens: number,
  thresholds: KnowledgeThresholds,
): KnowledgeWarning[] {
  const warnings: KnowledgeWarning[] = [];

  if (coreTokens > thresholds.coreMaxTokens) {
    warnings.push({
      code: "CORE_TOKENS_EXCEEDED",
      group: "core",
      value: coreTokens,
      threshold: thresholds.coreMaxTokens,
      message: `Stable core knowledge estimated tokens (${coreTokens}) exceed configured threshold (${thresholds.coreMaxTokens})`,
    });
  }

  if (totalTokens > thresholds.totalMaxTokens) {
    warnings.push({
      code: "TOTAL_TOKENS_EXCEEDED",
      group: "total",
      value: totalTokens,
      threshold: thresholds.totalMaxTokens,
      message: `Total knowledge estimated tokens (${totalTokens}) exceed configured threshold (${thresholds.totalMaxTokens})`,
    });
  }

  if (coreTokens < thresholds.cacheMinTokens) {
    warnings.push({
      code: "CACHE_MIN_TOKENS_NOT_MET",
      group: "core",
      value: coreTokens,
      threshold: thresholds.cacheMinTokens,
      message: `Stable core knowledge estimated tokens (${coreTokens}) are below the configured explicit-cache minimum (${thresholds.cacheMinTokens}); explicit caching may be skipped`,
    });
  }

  return warnings;
}

async function loadKnowledgeUncached(
  options: KnowledgeLoadOptions,
): Promise<KnowledgeBundle> {
  const manifest = options.manifest ?? KNOWLEDGE_MANIFEST;
  validateManifest(manifest);

  const env = options.env ?? process.env;
  const thresholds: KnowledgeThresholds = {
    ...readKnowledgeThresholds(env),
    ...options.thresholds,
  };

  const knowledgeDir =
    options.knowledgeDir ??
    resolveKnowledgeDir({
      moduleDir: options.moduleDir,
      cwd: options.cwd,
    });

  // Deterministic: iterate the manifest only; never readdir().
  const documents: KnowledgeDocument[] = [];
  for (const entry of manifest) {
    documents.push(await readManifestDocument(knowledgeDir, entry));
  }

  const coreDocs = documents.filter((d) => d.group === "core");
  const fileSearchDocs = documents.filter((d) => d.group === "fileSearch");

  const coreContent = coreDocs.map((d) => d.content).join(DOCUMENT_SEPARATOR);
  const fileSearchContent = fileSearchDocs
    .map((d) => d.content)
    .join(DOCUMENT_SEPARATOR);
  const combinedContent = documents.map((d) => d.content).join(DOCUMENT_SEPARATOR);

  const core: KnowledgeGroupSummary = {
    documents: coreDocs,
    content: coreContent,
    chars: coreContent.length,
    estimatedTokens: estimateTokens(coreContent),
  };
  const fileSearch: KnowledgeGroupSummary = {
    documents: fileSearchDocs,
    content: fileSearchContent,
    chars: fileSearchContent.length,
    estimatedTokens: estimateTokens(fileSearchContent),
  };

  const totalEstimatedTokens = estimateTokens(combinedContent);
  const version = computeKnowledgeVersion(documents);
  const warnings = buildWarnings(
    core.estimatedTokens,
    totalEstimatedTokens,
    thresholds,
  );

  for (const warning of warnings) {
    options.logger?.warn?.(
      {
        event: "gemini.knowledge.warning",
        knowledgeVersion: version,
        code: warning.code,
        group: warning.group,
        estimatedTokens: warning.value,
        threshold: warning.threshold,
      },
      warning.message,
    );
  }

  return {
    version,
    core,
    fileSearch,
    totalBytes: documents.reduce((sum, d) => sum + d.bytes, 0),
    totalChars: documents.reduce((sum, d) => sum + d.chars, 0),
    totalEstimatedTokens,
    tokenEstimate: {
      method: TOKEN_ESTIMATE_METHOD,
      note: TOKEN_ESTIMATE_NOTE,
    },
    thresholds,
    warnings,
  };
}

/**
 * Loads and validates the approved knowledge set.
 * Results are cached in memory per (directory, manifest, thresholds).
 */
export function loadKnowledge(
  options: KnowledgeLoadOptions = {},
): Promise<KnowledgeBundle> {
  const manifest = options.manifest ?? KNOWLEDGE_MANIFEST;
  const env = options.env ?? process.env;
  const thresholds: KnowledgeThresholds = {
    ...readKnowledgeThresholds(env),
    ...options.thresholds,
  };

  let knowledgeDir: string;
  try {
    validateManifest(manifest);
    knowledgeDir =
      options.knowledgeDir ??
      resolveKnowledgeDir({
        moduleDir: options.moduleDir,
        cwd: options.cwd,
      });
  } catch (err) {
    return Promise.reject(err);
  }

  if (options.useCache === false) {
    return loadKnowledgeUncached(options);
  }

  const key = buildCacheKey(knowledgeDir, manifest, thresholds);
  const existing = bundleCache.get(key);
  if (existing) return existing.promise;

  const entry: CacheEntry = {
    key,
    promise: loadKnowledgeUncached(options),
  };
  bundleCache.set(key, entry);

  // Do not keep a rejected load cached forever.
  entry.promise.catch(() => {
    if (bundleCache.get(key) === entry) bundleCache.delete(key);
  });

  return entry.promise;
}

export default {
  KNOWLEDGE_MANIFEST,
  DEFAULT_KNOWLEDGE_THRESHOLDS,
  TOKEN_ESTIMATE_METHOD,
  estimateTokens,
  readKnowledgeThresholds,
  resolveKnowledgeDir,
  loadKnowledge,
  clearKnowledgeCache,
  KnowledgeLoaderError,
};
