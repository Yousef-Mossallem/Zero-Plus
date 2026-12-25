// security-lab/scripts/verify-challenge-lifecycle.mjs
// Compatibility wrapper for the focused challenge-lifecycle check.
// The authoritative runner now verifies the JS challenge lifecycle, the
// advanced-fingerprint challenge, policy propagation and destructive
// rate-limit/IP-protection subphases in Phase 08 with real evidence.
// This wrapper delegates to that runner instead of duplicating the workflow.
process.env.E2E_PHASES = process.env.E2E_PHASES || "01,02,08";

const { runFullE2E } = await import("./e2e/runner.mjs");
const exitCode = await runFullE2E({ argv: process.argv.slice(2) });
process.exit(exitCode || 0);
