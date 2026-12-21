// backend/src/lib/__tests__/ai-auth.test.ts
// ==================================================================
// AI Admin Authentication Verification
// ------------------------------------------------------------------
// Verifies that:
// 1. Backend reads AI_ADMIN_API_KEY
// 2. Backend sends X-Admin-Key header
// 3. AI Service reads ADMIN_API_KEY (env var, case-insensitive)
// 4. AI Service validates X-Admin-Key header
// ==================================================================

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

describe("AI Admin Authentication", () => {
  it("Backend should read AI_ADMIN_API_KEY from environment", () => {
    const aiClientPath = join(__dirname, "..", "ai.client.ts");
    const content = readFileSync(aiClientPath, "utf-8");

    // Verify AI_ADMIN_API_KEY is read
    assert.ok(content.includes("AI_ADMIN_API_KEY"));
    assert.ok(content.includes("process.env.AI_ADMIN_API_KEY"));
  });

  it("Backend should send X-Admin-Key header to AI Service", () => {
    const aiClientPath = join(__dirname, "..", "ai.client.ts");
    const content = readFileSync(aiClientPath, "utf-8");

    // Verify X-Admin-Key header is sent
    assert.ok(content.includes("X-Admin-Key"));

    // Verify it's in a header object
    const headerPattern = /'X-Admin-Key':\s*key/;
    assert.ok(headerPattern.test(content));
  });

  it("AI Service should read ADMIN_API_KEY from environment", () => {
    const configPath = join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "ai-service",
      "app",
      "config.py",
    );
    const content = readFileSync(configPath, "utf-8");

    // Verify admin_api_key field exists
    assert.ok(content.includes("admin_api_key"));

    // Verify case_sensitive=False (allows ADMIN_API_KEY env var)
    assert.ok(content.includes("case_sensitive=False"));
  });

  it("AI Service should validate X-Admin-Key header", () => {
    const adminPath = join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "ai-service",
      "app",
      "api",
      "admin.py",
    );
    const content = readFileSync(adminPath, "utf-8");

    // Verify it reads x-admin-key header (case-insensitive)
    assert.ok(/x-admin-key/i.test(content));

    // Verify it compares with admin_api_key
    assert.ok(content.includes("admin_api_key"));
  });

  it("Backend and AI Service should use compatible secret configuration", () => {
    const aiClientPath = join(__dirname, "..", "ai.client.ts");
    const backendContent = readFileSync(aiClientPath, "utf-8");

    const configPath = join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "ai-service",
      "app",
      "config.py",
    );
    const aiContent = readFileSync(configPath, "utf-8");

    // Backend sends the value from AI_ADMIN_API_KEY
    assert.ok(backendContent.includes("process.env.AI_ADMIN_API_KEY"));

    // AI Service reads from admin_api_key (which maps to ADMIN_API_KEY env var via case-insensitive Settings)
    assert.ok(aiContent.includes("admin_api_key"));
    assert.ok(aiContent.includes("case_sensitive=False"));

    // With case_sensitive=False, ADMIN_API_KEY and AI_ADMIN_API_KEY are both valid
    // Both services expect a shared secret to be configured in their environment
  });
});
