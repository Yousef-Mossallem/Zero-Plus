# ======================================================
# Zero Plus Nginx — build with SSL fingerprint (JA3/JA4)
#
# Version pinning (authoritative):
#   • nginx 1.30.0        — matches the deployed runtime image and the
#                           `http2 on;` / upstream `keepalive_timeout`
#                           configuration in nginx.conf.
#   • OpenSSL 3.6.2       — the OpenSSL branch the fingerprint module's
#                           nginx-1.30.0 patch is built and tested against.
#   • nginx-ssl-fingerprint (phuslu) — maintained module that provides
#                           $http_ssl_ja3 / $http_ssl_ja4. The previously
#                           referenced fooinha/nginx-ssl-fingerprint repo no
#                           longer exists (404).
# ======================================================
FROM debian:bookworm-slim AS builder

ENV DEBIAN_FRONTEND=noninteractive \
    NGINX_VERSION=1.30.0 \
    OPENSSL_VERSION=3.6.2 \
    SSL_FINGERPRINT_COMMIT=3c58abe184de0d28b5cec12f3c9dc2280105a20a

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git patch perl \
    libpcre3-dev zlib1g-dev libssl-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

# Sources: OpenSSL, Nginx, and the fingerprint module (pinned commit).
RUN git clone --depth 1 --branch "openssl-${OPENSSL_VERSION}" \
        https://github.com/openssl/openssl.git openssl \
 && git clone --depth 1 --branch "release-${NGINX_VERSION}" \
        https://github.com/nginx/nginx.git nginx \
 && git clone https://github.com/phuslu/nginx-ssl-fingerprint.git nginx-ssl-fingerprint \
 && cd nginx-ssl-fingerprint \
 && git checkout "${SSL_FINGERPRINT_COMMIT}" \
 && cd /build \
 && patch -p1 -d openssl < "nginx-ssl-fingerprint/patches/openssl-${OPENSSL_VERSION}.patch" \
 && patch -p1 -d nginx < "nginx-ssl-fingerprint/patches/release-${NGINX_VERSION}.patch"

WORKDIR /build/nginx

RUN ./auto/configure \
      --prefix=/etc/nginx \
      --sbin-path=/usr/sbin/nginx \
      --modules-path=/usr/lib/nginx/modules \
      --conf-path=/etc/nginx/nginx.conf \
      --error-log-path=/var/log/nginx/error.log \
      --http-log-path=/var/log/nginx/access.log \
      --pid-path=/var/run/nginx.pid \
      --lock-path=/var/run/nginx.lock \
      --http-client-body-temp-path=/var/cache/nginx/client_temp \
      --http-proxy-temp-path=/var/cache/nginx/proxy_temp \
      --with-openssl=/build/openssl \
      --with-http_ssl_module \
      --with-http_v2_module \
      --with-http_realip_module \
      --with-http_stub_status_module \
      --with-http_gzip_static_module \
      --with-threads \
      --with-compat \
      --add-module=/build/nginx-ssl-fingerprint \
 && make -j"$(nproc)" \
 && make install

# ---- runtime ----
FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libssl3 libpcre3 zlib1g openssl curl \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /etc/nginx/ssl

COPY --from=builder /usr/sbin/nginx /usr/sbin/nginx
COPY --from=builder /etc/nginx /etc/nginx

COPY nginx.conf /etc/nginx/nginx.conf
COPY conf.d/ /etc/nginx/conf.d/
COPY scripts/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 80 443

HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD curl -fsS http://127.0.0.1/nginx-health || exit 1

ENTRYPOINT ["/entrypoint.sh"]
