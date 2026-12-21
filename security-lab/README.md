# Zero Plus — Isolated Local Security Lab

Reusable local end-to-end validation lab covering **Nginx → Gateway → Backend → AI Service → Fake Origin**.

- **Reserved test domain:** `zero-plus-lab.test` (no public DNS changes)
- **Fake origin:** `http://127.0.0.1:5055` (private loopback only, never publicly exposed)
- **Gateway:** `http://127.0.0.1:3000` (with `GATEWAY_BENCHMARK_MODE=true`)
- **Nginx:** `http://127.0.0.1:80` / `https://127.0.0.1:443`
- **Backend:** `http://127.0.0.1:4000`
- **AI Service:** `http://127.0.0.1:8001`
- **Redis:** `127.0.0.1:6379` (DB 0)

## Quick commands (PowerShell)

```powershell
# 1. Start Redis + Nginx lab container
.\security-lab\scripts\start-lab.ps1

# 2. Check health of all services
.\security-lab\scripts\health-check.ps1

# 3. Bootstrap org, ORIGIN server, and AI model (medium profile)
node .\security-lab\scripts\bootstrap-lab.mjs

# 4. Run Phase 1 baseline (Behavior DISABLED)
.\security-lab\scripts\run-baseline.ps1 5

# 5. Run Phase 2 comparison (Behavior ENABLED)
.\security-lab\scripts\run-behavior.ps1 5

# 6. Restore original .env backups
.\security-lab\scripts\restore-env.ps1

# 7. Stop lab Nginx container
.\security-lab\scripts\stop-lab.ps1
```

## Results

All JSON evidence and markdown summaries are saved under `security-lab/results/`.
Secrets are never written to results files.
