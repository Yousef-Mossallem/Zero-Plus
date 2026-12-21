import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  createGeminiClient,
  buildStableSystemInstruction,
} from "../../src/modules/reports/gemini.client.js";
import {
  estimateTokens,
  loadKnowledge,
} from "../../src/modules/reports/knowledge.loader.js";
import {
  TEST_API_KEY,
  TEST_MODEL,
  createCaptureLogger,
  createFetchMock,
  jsonResponse,
  makeReportData,
  parseJsonBody,
  reportSuccessResponse,
} from "./gemini.test-helpers.js";

const ENV = {
  GEMINI_API_KEY: TEST_API_KEY,
  GEMINI_MODEL: TEST_MODEL,
};

describe("gemini client — real approved knowledge integration", () => {
  test("builds the stable prefix from the real approved knowledge files only", async () => {
    const bundle = await loadKnowledge({ env: ENV });

    assert.match(bundle.version, /^sha256:[0-9a-f]{64}$/);
    assert.ok(bundle.core.documents.length >= 2);
    assert.ok(bundle.fileSearch.documents.length >= 1);
    assert.equal(bundle.core.documents[0]!.id, "rules");
    assert.equal(bundle.core.documents[1]!.id, "product");

    const client = createGeminiClient({
      env: ENV,
      fetch: async () => {
        throw new Error("no network call expected");
      },
    });

    const version = await client.getKnowledgeVersion();
    const stable = await client.getStableSystemInstruction();

    assert.equal(version, bundle.version);
    assert.equal(stable, buildStableSystemInstruction(bundle));

    const i1 = stable.indexOf("## 1. Assistant Personality");
    const i2 = stable.indexOf("## 2. Global Assistant Rules and Safety Constraints");
    const i3 = stable.indexOf("## 3. Approved Core Product Knowledge");
    assert.ok(i1 >= 0);
    assert.ok(i2 > i1);
    assert.ok(i3 > i2);

    for (const doc of bundle.core.documents) {
      assert.ok(
        stable.includes(doc.content.trim().slice(0, 300)),
        `expected core document ${doc.id} in the stable prefix`,
      );
    }
    for (const doc of bundle.fileSearch.documents) {
      // File Search documents are not duplicated into the stable prefix.
      assert.ok(
        !stable.includes(doc.content.trim()),
        `did not expect file-search document ${doc.id} in the stable prefix`,
      );
    }

    // The real core knowledge is large enough for the default cache minimum.
    assert.ok(estimateTokens(stable) >= bundle.thresholds.cacheMinTokens);
  });

  test("creates an explicit cache from real knowledge and sends dynamic data only in the request", async () => {
    const env = {
      ...ENV,
      GEMINI_EXPLICIT_CACHE_ENABLED: "true",
    };
    const bundle = await loadKnowledge({ env });

    let cacheCreates = 0;
    const { fetch, calls } = createFetchMock((call) => {
      if (call.method === "POST" && call.url.endsWith("/cachedContents")) {
        cacheCreates++;
        return jsonResponse({
          name: "cachedContents/real-cache-1",
          expireTime: new Date(Date.now() + 1_800_000).toISOString(),
          usageMetadata: { totalTokenCount: 55_000 },
        });
      }
      if (call.url.includes(":generateContent")) {
        return reportSuccessResponse("# Real report", "Real summary.");
      }
      throw new Error(`unexpected call ${call.method} ${call.url}`);
    });
    const capture = createCaptureLogger();
    const client = createGeminiClient({
      env,
      fetch,
      logger: capture.logger,
      sleep: async () => {},
    });

    const result = await client.generateReport(
      "REAL-DYNAMIC-MARKER-XYZ",
      makeReportData(),
    );

    assert.equal(result.text, "# Real report");
    assert.equal(result.cacheMode, "EXPLICIT");
    assert.equal(cacheCreates, 1);

    const createCall = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/cachedContents"),
    )!;
    const createBody = parseJsonBody(createCall);
    assert.equal(createBody.model, `models/${TEST_MODEL}`);
    const prefix = (
      createBody.systemInstruction as { parts: Array<{ text: string }> }
    ).parts[0]!.text;
    for (const doc of bundle.core.documents) {
      assert.ok(prefix.includes(doc.content.trim().slice(0, 300)));
    }
    for (const doc of bundle.fileSearch.documents) {
      assert.ok(!prefix.includes(doc.content.trim()));
    }
    assert.ok(!prefix.includes("REAL-DYNAMIC-MARKER-XYZ"));
    assert.ok(!prefix.includes("Test Org"));

    const generateCall = calls.find((c) => c.url.includes(":generateContent"))!;
    const generateBody = parseJsonBody(generateCall);
    assert.equal(generateBody.cachedContent, "cachedContents/real-cache-1");
    assert.equal(generateBody.systemInstruction, undefined);
    assert.ok(generateCall.body!.includes("REAL-DYNAMIC-MARKER-XYZ"));

    const completed = capture.logs.find(
      (entry) => entry.obj.event === "gemini.request.completed",
    );
    assert.ok(completed);
    assert.equal(completed.obj.knowledgeVersion, bundle.version);
    assert.equal(completed.obj.cacheMode, "EXPLICIT");
  });
});
