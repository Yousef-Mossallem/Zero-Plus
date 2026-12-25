// security-lab/scripts/bootstrap-lab.mjs
// Compatibility wrapper: provisioning now lives in bootstrap-final-e2e.mjs
// (real WebAuthn registration + real server API + baseline policy propagation
// confirmation + AI model provisioning), configured entirely through
// security-lab/.env and the service .env files.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const result = spawnSync(process.execPath, [path.join(__dirname, "bootstrap-final-e2e.mjs")], {
  stdio: "inherit",
  env: process.env,
});
process.exit(result.status ?? 1);
