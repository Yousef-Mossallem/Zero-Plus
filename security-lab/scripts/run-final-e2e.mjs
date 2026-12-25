// security-lab/scripts/run-final-e2e.mjs
// ==================================================================
// Legacy entrypoint retained for compatibility.
// The authoritative full-system E2E workflow lives in scripts/e2e/runner.mjs
// (npm run e2e). This wrapper forwards all arguments to that runner so there
// is only one orchestration implementation and one result format.
// ==================================================================
import { runFullE2E } from "./e2e/runner.mjs";

const exitCode = await runFullE2E({ argv: process.argv.slice(2) });
process.exit(exitCode || 0);
