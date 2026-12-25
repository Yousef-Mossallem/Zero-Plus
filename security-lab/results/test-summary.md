# FALVEX Local Security Validation — Summary

- **Organization:** `1afbe8fe-327b-41ec-8552-e99690278086` (`sizeProfile: medium`)
- **ORIGIN Server:** `a53640cf-efa0-490e-ac41-1d9739d58381` (`falvex-lab.test` -> `127.0.0.1:5055`)
- **Traffic Path:** `Client -> Nginx (:80) -> Gateway (:3000) -> Backend (:4000) / AI (:8001) -> Fake Origin (:5055)`
- **Database Reset:** Neon PostgreSQL (`ep-silent-sunset-b4ertlwj-pooler.c-6.us-east-2.aws.neon.tech`, DB `neondb`, schema `public`) — reset and verified at 0 rows across all application tables.
- **Redis Reset:** `falvex-redis` recreated via Compose, `FLUSHDB`, `PING=PONG`, `DBSIZE=0`.
- **AI Provisioning:** `medium` profile provisioned (`status=ready`, `model_ready=true`, `model_version=1`, `training_source=bootstrap`).
- **Behavior Defect Fixed:** `gateway/src/behavior/script.route.ts` called `resolveServerByHost()` which does NOT return `policy`, causing `/_falvex/behavior/script/{trackingId}` to always return `disable.min.js` (270 bytes). Fixed to use `resolvePolicyByHost()`, verified live returning 13,900-byte active tracker (`window.__FALVEX_BEHAVIOR_CONFIG__=...`) and `204` on `/_falvex/behavior/submit`.

## Accuracy Comparison (n=98 requests per phase)

| Metric | Phase 1 (Behavior Disabled) | Phase 2 (Behavior Enabled) |
|---|---:|---:|
| Legitimate Acceptance Rate | 35.42% (17/48) | 97.92% (47/48) |
| Legitimate FP Challenge Rate | 64.58% (31/48) | 2.08% (1/48) |
| Legitimate FP Block Rate | 0.00% (0/48) | 0.00% (0/48) |
| Suspicious Detection Rate | 20.00% (7/35) | 68.57% (24/35) |
| Suspicious FN Allow Rate | 80.00% (28/35) | 31.43% (11/35) |
| Confusion Matrix (TP/FP/TN/FN) | 7 / 31 / 17 / 28 | 24 / 1 / 47 / 11 |

## Gateway Decision Latency (ms, excluding origin forwarding)

| Bucket | Phase 1 Mean / P50 / P95 / P99 / Max | Phase 2 Mean / P50 / P95 / P99 / Max |
|---|---|---|
| All Requests (n=98) | 213.013 / 210.763 / 414.112 / 877.255 / 1066.421 | 201.888 / 187.463 / 327.864 / 662.156 / 669.639 |
| AI Invoked (n=88) | 236.602 / 211.728 / 414.196 / 896.756 / 1066.421 | 223.413 / 190.223 / 328.000 / 662.928 / 669.639 |
| AI Not Invoked (n=10) | 5.426 / 5.051 / 7.364 / 7.952 / 8.099 | 12.463 / 11.436 / 22.122 / 23.555 / 23.913 |
| AI Call Only (n=88) | 137.702 / 199.329 / 300.220 / 400.388 / 400.393 | 83.644 / 14.833 / 311.658 / 314.738 / 314.781 |
| Challenge Issued | 250.002 / 215.371 / 414.154 / 633.826 / 871.404 (n=53) | 281.949 / 315.471 / 328.041 / 328.971 / 329.247 (n=25) |

## Evidence Files

- `environment-summary.json`
- `service-health.json`
- `tracking-verification.json`
- `behavior-disabled-results.json`
- `behavior-enabled-results.json`
- `gateway-latency.json`
- `classification-matrix.json`
- `policy-matrix.json`
- `test-summary.md`
