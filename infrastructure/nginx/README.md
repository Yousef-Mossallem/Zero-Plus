# FALVEX Edge (Nginx)

Edge layer in front of the Gateway. All Gateway-owned traffic lives under the
reserved `/_falvex/` namespace; everything else is proxied to the Gateway's visitor
pipeline, which forwards to the customer's origin.

## Layout

| File | Purpose |
|---|---|
| `nginx.conf` | http-level settings: log format, rate-limit zones, header buffers, upstream |
| `conf.d/gateway.conf` | HTTP + HTTPS server blocks and the `/_falvex/` route policy |
| `docker-compose.nginx.yml` | Runs the edge container on the shared `falvex-network` |
| `scripts/entrypoint.sh` | Generates ephemeral dev certs if none are mounted, then `nginx -t` and starts |
| `scripts/generate-dev-certs.sh` | Local self-signed certs for development |

## Route policy

| Route | Body limit | Rate-limit zone | Shared cache |
|---|---|---|---|
| `POST /_falvex/behavior/submit` | `12k` | `falvex_ingest` (2 r/s, burst 20) | never |
| other `/_falvex/*` | inherited (`10m`) | `general` (30 r/s, burst 50) | never |
| everything else | inherited (`10m`) | `general` (30 r/s, burst 50) | n/a |

`12k` is derived from the Gateway's own `bodyLimit` of 8 KiB on the submit route:
it never rejects a payload the Gateway would accept, but drops oversized bodies
at the edge. `2 r/s` sits just above the Gateway's per-IP limit of 100
submissions/minute, so Nginx sheds floods without rejecting legitimate traffic.

Rate-limit zones are keyed on `$binary_remote_addr` — the real client address at
the edge, never a client-supplied forwarding header — so the limit cannot be
bypassed by spoofing `X-Forwarded-For`.

## Future Caddy compatibility

Caddy may be placed in front of the Gateway later for domain and certificate
management. **Caddy has not been installed, configured, or tested.** If it is
introduced, the following constraints must be reproduced, because each one is
load-bearing for the Gateway's security and privacy behavior:

1. **Header size limits.** Allow at least 16 KiB of request headers. The Gateway
   sets `__Host-falvex_did` and `__Host-falvex_sid` (43 chars each), plus the behavior
   tracking cookie, the signed clearance cookie, and the device-fingerprint
   cookie. Caddy's default is more than sufficient, but any explicit limit must
   not be lowered below this.
2. **Request-body limits.** Keep the small limit scoped to
   `POST /_falvex/behavior/submit` only (12 KiB, matching Nginx). Do not apply it to
   every `/_falvex/` route, and do not raise it above the Gateway's own 8 KiB
   `bodyLimit` without also changing the Gateway.
3. **Route-specific rate limiting.** The ingestion endpoint needs its own zone
   (2 r/s, burst 20). Do not reuse the general website zone, and do not apply
   the strict ingestion limit to the tracker script route — the Gateway already
   rate-limits that route itself at 60/min.
4. **No shared caching for tracking or identity routes.** No response from
   `/_falvex/` may be served from a shared cache. Identity and clearance responses
   are per-visitor. The tracker script is intentionally `Cache-Control: public`
   at the application level; that is safe only because no shared cache sits in
   front of it.
5. **Trusted proxy / client IP handling.** The edge is the trust boundary. It
   must overwrite `X-Real-IP` with the real client address, set
   `X-Forwarded-Proto` correctly, and overwrite `X-Edge-Server`, `X-JA4`,
   `X-JA3`, `X-TLS-Version`, and `X-TLS-Cipher` from the real TLS handshake.
   The Gateway treats `X-Edge-Server: falvex-nginx` as proof of a trusted
   edge, so a spoofable value would let a client forge TLS fingerprints.
6. **Cookie and header privacy in logs.** Access logs must never contain
   `$http_cookie`, `Authorization`, device/session identity values, or request
   bodies. Keep operational fields only (client IP, time, method + URI, status,
   bytes, response time, TLS fingerprints, protocol, cipher, forwarded-for).

## Known limitation

The image cannot currently be rebuilt from source: `Dockerfile` clones
`https://github.com/fooinha/nginx-ssl-fingerprint.git`, which now returns 404.
Configuration is therefore mounted read-only in `docker-compose.nginx.yml` so
Nginx changes can be applied without a rebuild. The module provides
`$http_ssl_ja3` / `$http_ssl_ja4` — not `$ssl_ja3` / `$ssl_ja4`.
