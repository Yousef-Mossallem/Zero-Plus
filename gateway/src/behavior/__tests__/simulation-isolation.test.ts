// gateway/src/behavior/__tests__/simulation-isolation.test.ts
// ==================================================================
// Focused verification: Simulation traffic isolation
// ------------------------------------------------------------------
// Source code verification that simulation traffic guards exist for:
// 1. Similarity commit (via !ctx.isSimulation in app.ts)
// 2. Reputation mirroring (via input.isSimulation in event-logger.ts)
// ==================================================================

import { describe, it, expect } from "vitest";
import { BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS } from "../similarity.js";

describe("Simulation Isolation - Similarity", () => {
  it("should only allow ALLOW and RATE_LIMIT decisions to commit", () => {
    // Verify the contract: only ALLOW and RATE_LIMIT can train the profile
    expect(BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("ALLOW")).toBe(
      true,
    );
    expect(
      BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("RATE_LIMIT"),
    ).toBe(true);
    expect(BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("BLOCK")).toBe(
      false,
    );
    expect(BEHAVIOR_SIMILARITY_COMMIT_ELIGIBLE_DECISIONS.has("CHALLENGE")).toBe(
      false,
    );
  });

  it("should guard similarity commit with !ctx.isSimulation in app.ts", async () => {
    const { readFileSync } = await import("fs");
    const appPath = new URL("../../app.ts", import.meta.url).pathname.slice(1);
    const content = readFileSync(appPath, "utf-8");

    // Find the commitPipelineSimilarityWithContext call
    const commitCallIndex = content.indexOf(
      "await commitPipelineSimilarityWithContext",
    );
    expect(commitCallIndex).toBeGreaterThan(-1);

    // Find the guard before the call (search backwards)
    const guardSearchStart = Math.max(0, commitCallIndex - 500);
    const guardSearchRegion = content.slice(guardSearchStart, commitCallIndex);

    expect(guardSearchRegion).toContain("if (!ctx.isSimulation)");
  });
});

describe("Simulation Isolation - Reputation", () => {
  it("should guard reputation mirroring with isSimulation check", async () => {
    // This is a source code verification test
    const { readFileSync } = await import("fs");
    const eventLoggerPath = new URL(
      "../../logging/event-logger.ts",
      import.meta.url,
    ).pathname.slice(1); // Remove leading slash on Windows

    const content = readFileSync(eventLoggerPath, "utf-8");

    // Verify the guard exists
    expect(content).toContain("if (input.isSimulation === true) return");

    // Verify it's in the maybeMirrorReputation function
    const maybeMirrorStart = content.indexOf(
      "async function maybeMirrorReputation",
    );
    const nextFunctionStart = content.indexOf(
      "async function",
      maybeMirrorStart + 1,
    );
    const functionBody = content.slice(maybeMirrorStart, nextFunctionStart);

    expect(functionBody).toContain("if (input.isSimulation === true) return");
  });

  it("should pass isSimulation from ctx to event logger", async () => {
    const { readFileSync } = await import("fs");
    const appPath = new URL("../../app.ts", import.meta.url).pathname.slice(1);
    const content = readFileSync(appPath, "utf-8");

    // Verify isSimulation is passed to logFromGatewayContext
    expect(content).toContain("isSimulation: ctx.isSimulation");
  });
});
