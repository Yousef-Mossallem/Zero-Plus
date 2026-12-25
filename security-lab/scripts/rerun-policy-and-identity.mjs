// security-lab/scripts/rerun-policy-and-identity.mjs
// Compatibility wrapper for the focused policy/identity/challenge rerun.
// The authoritative runner now covers these checks with confirmed policy
// propagation (no fixed sleep, no stale-cache assumptions), isolated
// identities, benchmark-record correlation and non-contaminating phase order.
// This wrapper delegates to that runner instead of duplicating the workflow.
process.env.E2E_PHASES = process.env.E2E_PHASES || "01,02,07,08";

const { runFullE2E } = await import("./e2e/runner.mjs");
const exitCode = await runFullE2E({ argv: process.argv.slice(2) });
process.exit(exitCode || 0);
