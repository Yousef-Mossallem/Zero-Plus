import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  KNOWLEDGE_MANIFEST,
  KnowledgeLoaderError,
  clearKnowledgeCache,
  estimateTokens,
  loadKnowledge,
  readKnowledgeThresholds,
  resolveKnowledgeDir,
  type KnowledgeLoadOptions,
  type KnowledgeManifestEntry,
  type KnowledgeWarning,
} from "../../src/modules/reports/knowledge.loader.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "zp-knowledge-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const FIXTURE_MANIFEST: readonly KnowledgeManifestEntry[] = [
  { id: "rules", file: "rules.md", classification: "core-rules" },
  { id: "product", file: "product.md", classification: "core-knowledge" },
  { id: "pages", file: "pages.md", classification: "file-search" },
];

async function writeFixture(
  dir: string,
  files: Record<string, string | Buffer>,
): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), content);
  }
}

async function makeFixtureKnowledge(
  overrides: Record<string, string | Buffer> = {},
): Promise<string> {
  const dir = await makeTempDir();
  await writeFixture(dir, {
    "rules.md": "# Rules\nAlways be accurate.\n",
    "product.md": "# Product\nZero Plus protects websites.\n",
    "pages.md": "# Pages\nDashboard page guide.\n",
    ...overrides,
  });
  return dir;
}

function loadFixture(
  knowledgeDir: string,
  extra: Partial<KnowledgeLoadOptions> = {},
) {
  return loadKnowledge({
    knowledgeDir,
    manifest: FIXTURE_MANIFEST,
    useCache: false,
    ...extra,
  });
}

beforeEach(() => {
  clearKnowledgeCache();
});

afterEach(async () => {
  clearKnowledgeCache();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("knowledge loader — approved documents", () => {
  test("loads the approved knowledge files from the repository", async () => {
    const bundle = await loadKnowledge({ useCache: false });

    const ids = [
      ...bundle.core.documents.map((d) => d.id),
      ...bundle.fileSearch.documents.map((d) => d.id),
    ];
    assert.deepEqual(
      ids,
      KNOWLEDGE_MANIFEST.map((m) => m.id),
    );
    assert.match(bundle.version, /^sha256:[0-9a-f]{64}$/);
    assert.ok(bundle.core.documents.length >= 2);
    assert.ok(bundle.fileSearch.documents.length >= 1);

    for (const doc of [...bundle.core.documents, ...bundle.fileSearch.documents]) {
      assert.ok(doc.content.length > 0);
      assert.equal(doc.estimatedTokens, estimateTokens(doc.content));
      assert.match(doc.sha256, /^[0-9a-f]{64}$/);
    }
  });

  test("separates stable core knowledge from File Search documents", async () => {
    const bundle = await loadKnowledge({ useCache: false });

    assert.deepEqual(
      bundle.core.documents.map((d) => d.file),
      ["rules.md", "product.md"],
    );
    assert.deepEqual(
      bundle.fileSearch.documents.map((d) => d.file),
      [
        "pages.md",
        "agent-and-tunnel.md",
        "behavior.md",
        "reports.md",
        "concepts.md",
        "policies.md",
        "glossary.md",
        "troubleshooting.md",
      ],
    );
    for (const doc of bundle.core.documents) {
      assert.equal(doc.group, "core");
      assert.ok(doc.classification !== "file-search");
    }
    for (const doc of bundle.fileSearch.documents) {
      assert.equal(doc.group, "fileSearch");
      assert.equal(doc.classification, "file-search");
    }
    assert.ok(bundle.core.content.includes("# Zero Plus — Assistant Rules"));
    assert.ok(!bundle.fileSearch.content.includes("# Zero Plus — Assistant Rules"));
  });

  test("preserves the exact explicit manifest order", async () => {
    const dir = await makeFixtureKnowledge();
    const reversed: KnowledgeManifestEntry[] = [
      FIXTURE_MANIFEST[2]!,
      FIXTURE_MANIFEST[1]!,
      FIXTURE_MANIFEST[0]!,
    ];

    const bundle = await loadKnowledge({
      knowledgeDir: dir,
      manifest: reversed,
      useCache: false,
    });

    const orderedIds = [
      ...bundle.core.documents.map((d) => d.id),
      ...bundle.fileSearch.documents.map((d) => d.id),
    ];
    assert.deepEqual(orderedIds, ["product", "rules", "pages"]);
  });
});

describe("knowledge loader — deterministic version hash", () => {
  test("produces the same version for identical content and order", async () => {
    const dirA = await makeFixtureKnowledge();
    const dirB = await makeFixtureKnowledge();

    const a = await loadFixture(dirA);
    const b = await loadFixture(dirB);

    assert.equal(a.version, b.version);
    assert.equal(a.core.content, b.core.content);
  });

  test("produces a different version when content changes", async () => {
    const dir = await makeFixtureKnowledge();
    const before = await loadFixture(dir);

    await writeFile(
      path.join(dir, "product.md"),
      "# Product\nZero Plus protects websites and APIs.\n",
    );
    const after = await loadFixture(dir);

    assert.notEqual(before.version, after.version);
  });

  test("produces a different version when file order changes", async () => {
    const dir = await makeFixtureKnowledge();
    const original = await loadFixture(dir);

    const reordered = await loadKnowledge({
      knowledgeDir: dir,
      manifest: [FIXTURE_MANIFEST[1]!, FIXTURE_MANIFEST[0]!, FIXTURE_MANIFEST[2]!],
      useCache: false,
    });

    assert.notEqual(original.version, reordered.version);
  });

  test("produces a different version when classification changes", async () => {
    const dir = await makeFixtureKnowledge();
    const original = await loadFixture(dir);

    const reclassified = await loadKnowledge({
      knowledgeDir: dir,
      manifest: [
        FIXTURE_MANIFEST[0]!,
        { ...FIXTURE_MANIFEST[1]!, classification: "file-search" },
        FIXTURE_MANIFEST[2]!,
      ],
      useCache: false,
    });

    assert.notEqual(original.version, reclassified.version);
    assert.equal(reclassified.core.documents.length, 1);
    assert.equal(reclassified.fileSearch.documents.length, 2);
  });

  test("is insensitive to CRLF vs LF and a UTF-8 BOM", async () => {
    const lfDir = await makeFixtureKnowledge();
    const lf = await loadFixture(lfDir);

    const crlfDir = await makeFixtureKnowledge({
      "rules.md": "\uFEFF# Rules\r\nAlways be accurate.\r\n",
      "product.md": "# Product\r\nZero Plus protects websites.\r\n",
      "pages.md": "# Pages\r\nDashboard page guide.\r\n",
    });
    const crlf = await loadFixture(crlfDir);

    assert.equal(lf.version, crlf.version);
  });

  test("ignores unapproved extra files in the knowledge directory", async () => {
    const dir = await makeFixtureKnowledge();
    const before = await loadFixture(dir);

    await writeFile(path.join(dir, "unapproved.md"), "# Secret\nDo not load\n");
    const after = await loadFixture(dir);

    assert.equal(before.version, after.version);
    const allDocs = [
      ...after.core.documents,
      ...after.fileSearch.documents,
    ];
    assert.ok(!allDocs.some((d) => d.file === "unapproved.md"));
  });
});

describe("knowledge loader — token estimates and thresholds", () => {
  test("estimates token counts deterministically", async () => {
    const dir = await makeFixtureKnowledge();
    const bundle = await loadFixture(dir);

    assert.equal(bundle.tokenEstimate.method, "conservative_chars_div_3");
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abc"), 1);
    assert.equal(estimateTokens("abcd"), 2);
    assert.equal(bundle.core.estimatedTokens, estimateTokens(bundle.core.content));
    assert.equal(
      bundle.fileSearch.estimatedTokens,
      estimateTokens(bundle.fileSearch.content),
    );
    assert.ok(bundle.totalEstimatedTokens > 0);

    const again = await loadFixture(dir);
    assert.deepEqual(again, bundle);
  });

  test("emits warnings when configured thresholds are exceeded", async () => {
    const dir = await makeFixtureKnowledge();
    const logged: Array<{ obj: Record<string, unknown>; msg?: string }> = [];

    const bundle = await loadFixture(dir, {
      thresholds: { coreMaxTokens: 1, totalMaxTokens: 1 },
      logger: {
        warn(obj, msg) {
          logged.push({ obj, msg });
        },
      },
    });

    const codes = bundle.warnings.map((w) => w.code);
    assert.ok(codes.includes("CORE_TOKENS_EXCEEDED"));
    assert.ok(codes.includes("TOTAL_TOKENS_EXCEEDED"));
    assert.ok(codes.includes("CACHE_MIN_TOKENS_NOT_MET"));

    const coreWarning = bundle.warnings.find(
      (w) => w.code === "CORE_TOKENS_EXCEEDED",
    )!;
    assert.equal(coreWarning.group, "core");
    assert.equal(coreWarning.value, bundle.core.estimatedTokens);
    assert.equal(coreWarning.threshold, 1);

    const totalWarning = bundle.warnings.find(
      (w) => w.code === "TOTAL_TOKENS_EXCEEDED",
    )!;
    assert.equal(totalWarning.group, "total");
    assert.equal(totalWarning.value, bundle.totalEstimatedTokens);

    assert.equal(logged.length, bundle.warnings.length);
    for (const entry of logged) {
      assert.equal(entry.obj.event, "gemini.knowledge.warning");
      assert.equal(entry.obj.knowledgeVersion, bundle.version);
      // Must never log document content.
      assert.ok(!JSON.stringify(entry).includes("Always be accurate"));
    }
  });

  test("does not warn with generous thresholds", async () => {
    const dir = await makeFixtureKnowledge();
    const bundle = await loadFixture(dir, {
      thresholds: {
        coreMaxTokens: 1_000_000,
        totalMaxTokens: 1_000_000,
        cacheMinTokens: 1,
      },
    });
    assert.deepEqual(bundle.warnings, []);
  });

  test("reads threshold configuration from environment", () => {
    const thresholds = readKnowledgeThresholds({
      GEMINI_KNOWLEDGE_CORE_MAX_TOKENS: "1234",
      GEMINI_KNOWLEDGE_TOTAL_MAX_TOKENS: "5678",
      GEMINI_CACHE_MIN_TOKENS: "900",
    });
    assert.deepEqual(thresholds, {
      coreMaxTokens: 1234,
      totalMaxTokens: 5678,
      cacheMinTokens: 900,
    });

    const fallback = readKnowledgeThresholds({
      GEMINI_KNOWLEDGE_CORE_MAX_TOKENS: "not-a-number",
      GEMINI_KNOWLEDGE_TOTAL_MAX_TOKENS: "-5",
    });
    assert.ok(fallback.coreMaxTokens > 0);
    assert.ok(fallback.totalMaxTokens > 0);
    assert.ok(fallback.cacheMinTokens > 0);
  });
});

describe("knowledge loader — filesystem safety", () => {
  test("fails with a typed error when a required file is missing", async () => {
    const dir = await makeTempDir();
    await writeFixture(dir, { "rules.md": "# Rules\n" });

    await assert.rejects(
      () => loadFixture(dir),
      (err: unknown) => {
        assert.ok(err instanceof KnowledgeLoaderError);
        assert.equal(err.code, "KNOWLEDGE_FILE_MISSING");
        assert.equal(err.file, "product.md");
        return true;
      },
    );
  });

  test("fails with a typed error on empty or whitespace-only files", async () => {
    const emptyDir = await makeFixtureKnowledge({ "product.md": "" });
    await assert.rejects(
      () => loadFixture(emptyDir),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_FILE_EMPTY",
    );

    const whitespaceDir = await makeFixtureKnowledge({
      "product.md": "  \n\t\n",
    });
    await assert.rejects(
      () => loadFixture(whitespaceDir),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_FILE_EMPTY",
    );
  });

  test("fails with a typed error on invalid UTF-8", async () => {
    const dir = await makeFixtureKnowledge({
      "product.md": Buffer.from([0xff, 0xfe, 0xfd, 0x00]),
    });
    await assert.rejects(
      () => loadFixture(dir),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_INVALID_ENCODING",
    );
  });

  test("fails with a typed error when the directory is missing", async () => {
    const missing = path.join(tmpdir(), `zp-missing-${Date.now()}`);
    await assert.rejects(
      () => loadFixture(missing),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_FILE_MISSING",
    );
  });

  test("rejects manifest entries that escape the knowledge directory", async () => {
    const dir = await makeFixtureKnowledge();
    const unsafe: KnowledgeManifestEntry[] = [
      { id: "rules", file: "../rules.md", classification: "core-rules" },
    ];
    await assert.rejects(
      () =>
        loadKnowledge({
          knowledgeDir: dir,
          manifest: unsafe,
          useCache: false,
        }),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_INVALID_MANIFEST",
    );
  });

  test("rejects duplicate manifest ids or files", async () => {
    const dir = await makeFixtureKnowledge();
    await assert.rejects(
      () =>
        loadKnowledge({
          knowledgeDir: dir,
          manifest: [
            { id: "a", file: "rules.md", classification: "core-rules" },
            { id: "a", file: "product.md", classification: "core-knowledge" },
          ],
          useCache: false,
        }),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_INVALID_MANIFEST",
    );
  });

  test("does not depend on filesystem enumeration order", async () => {
    const dirA = await makeTempDir();
    await writeFixture(dirA, {
      "pages.md": "# Pages\nDashboard page guide.\n",
      "rules.md": "# Rules\nAlways be accurate.\n",
      "product.md": "# Product\nZero Plus protects websites.\n",
    });

    const dirB = await makeTempDir();
    await writeFixture(dirB, {
      "rules.md": "# Rules\nAlways be accurate.\n",
      "pages.md": "# Pages\nDashboard page guide.\n",
      "product.md": "# Product\nZero Plus protects websites.\n",
    });

    const a = await loadFixture(dirA);
    const b = await loadFixture(dirB);
    assert.equal(a.version, b.version);
    assert.deepEqual(
      a.core.documents.map((d) => d.file),
      b.core.documents.map((d) => d.file),
    );
  });
});

describe("knowledge loader — runtime path resolution", () => {
  test("prefers the sibling knowledge directory (tsx or copied dist layout)", async () => {
    const root = await makeTempDir();
    const moduleDir = path.join(root, "dist", "modules", "reports");
    const knowledgeDir = path.join(moduleDir, "knowledge");
    await mkdir(knowledgeDir, { recursive: true });
    await writeFixture(knowledgeDir, {
      "rules.md": "# Rules\n",
      "product.md": "# Product\n",
      "pages.md": "# Pages\n",
    });

    const resolved = resolveKnowledgeDir({ moduleDir, cwd: root });
    assert.equal(resolved, knowledgeDir);

    const bundle = await loadKnowledge({
      manifest: FIXTURE_MANIFEST,
      moduleDir,
      cwd: root,
      useCache: false,
    });
    assert.equal(bundle.core.documents.length, 2);
  });

  test("falls back to backend/src layout when running compiled without copied files", async () => {
    const root = await makeTempDir();
    const backendRoot = path.join(root, "backend");
    const moduleDir = path.join(backendRoot, "dist", "modules", "reports");
    const sourceKnowledge = path.join(
      backendRoot,
      "src",
      "modules",
      "reports",
      "knowledge",
    );
    await mkdir(moduleDir, { recursive: true });
    await mkdir(sourceKnowledge, { recursive: true });
    await writeFixture(sourceKnowledge, {
      "rules.md": "# Rules\n",
      "product.md": "# Product\n",
      "pages.md": "# Pages\n",
    });

    const resolved = resolveKnowledgeDir({ moduleDir, cwd: root });
    assert.equal(resolved, sourceKnowledge);

    const bundle = await loadKnowledge({
      manifest: FIXTURE_MANIFEST,
      moduleDir,
      cwd: root,
      useCache: false,
    });
    assert.equal(bundle.version.startsWith("sha256:"), true);
  });

  test("falls back to cwd-based resolution", async () => {
    const root = await makeTempDir();
    const backendRoot = path.join(root, "backend");
    const sourceKnowledge = path.join(
      backendRoot,
      "src",
      "modules",
      "reports",
      "knowledge",
    );
    const emptyModuleDir = path.join(root, "elsewhere");
    await mkdir(emptyModuleDir, { recursive: true });
    await mkdir(sourceKnowledge, { recursive: true });
    await writeFixture(sourceKnowledge, {
      "rules.md": "# Rules\n",
      "product.md": "# Product\n",
      "pages.md": "# Pages\n",
    });

    const resolved = resolveKnowledgeDir({
      moduleDir: emptyModuleDir,
      cwd: backendRoot,
    });
    assert.equal(resolved, sourceKnowledge);
  });

  test("throws a typed error when no runtime directory exists", async () => {
    const root = await makeTempDir();
    const moduleDir = path.join(root, "dist", "modules", "reports");
    await mkdir(moduleDir, { recursive: true });
    assert.throws(
      () => resolveKnowledgeDir({ moduleDir, cwd: path.join(root, "empty") }),
      (err: unknown) =>
        err instanceof KnowledgeLoaderError &&
        err.code === "KNOWLEDGE_DIR_NOT_FOUND",
    );
  });
});

describe("knowledge loader — in-memory caching", () => {
  test("returns the cached bundle for identical inputs", async () => {
    const dir = await makeFixtureKnowledge();
    const opts: KnowledgeLoadOptions = {
      knowledgeDir: dir,
      manifest: FIXTURE_MANIFEST,
    };

    const [a, b] = await Promise.all([loadKnowledge(opts), loadKnowledge(opts)]);
    assert.equal(a, b);
    assert.equal(a.version, b.version);
  });

  test("reloads after the cache is cleared", async () => {
    const dir = await makeFixtureKnowledge();
    const opts: KnowledgeLoadOptions = {
      knowledgeDir: dir,
      manifest: FIXTURE_MANIFEST,
    };

    const a = await loadKnowledge(opts);
    await writeFile(path.join(dir, "pages.md"), "# Pages\nUpdated guide.\n");
    clearKnowledgeCache();
    const b = await loadKnowledge(opts);
    assert.notEqual(a.version, b.version);
  });

  test("does not cache a rejected load permanently", async () => {
    const dir = await makeFixtureKnowledge({ "product.md": "" });
    const opts: KnowledgeLoadOptions = {
      knowledgeDir: dir,
      manifest: FIXTURE_MANIFEST,
    };

    await assert.rejects(() => loadKnowledge(opts));
    await writeFile(path.join(dir, "product.md"), "# Product\nRestored.\n");
    const bundle = await loadKnowledge(opts);
    assert.equal(bundle.core.documents.length, 2);
  });
});

// Keep type import referenced for strict unused checks.
export type _Warning = KnowledgeWarning;
