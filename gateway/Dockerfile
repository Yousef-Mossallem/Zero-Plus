# ==================================================================
# ZERO PLUS GATEWAY — Production Dockerfile
# Multi-stage build with WireGuard (wg/wg-quick) and iproute2 (ip)
# ==================================================================

FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# Build browser tracking assets
RUN npm run build:browser

# ------------------------------------------------------------------
# Production Runtime
# ------------------------------------------------------------------
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

# WireGuard CLI tools (wg, wg-quick) and Linux networking (ip)
# Requires host Linux kernel WireGuard support + NET_ADMIN + /dev/net/tun
RUN apk add --no-cache wireguard-tools iproute2

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# Copy browser tracking assets (without source maps)
COPY --from=builder /app/dist/public/tracking/*.js ./dist/public/tracking/
COPY --from=builder /app/dist/public/tracking/manifest.json ./dist/public/tracking/

RUN mkdir -p /etc/wireguard && chmod 700 /etc/wireguard

EXPOSE 3000 51820/udp

CMD ["node", "dist/index.js"]
