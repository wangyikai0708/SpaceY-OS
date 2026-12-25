# syntax=docker/dockerfile:1
# Multi-arch (linux/amd64 & linux/arm64) lightweight image for SpaceY-OS VPS Edge Spooler
# Target footprint on 1C2G VPS: < 50 MB RSS, zero production npm dependencies (uses Node 24 built-in node:sqlite)

FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
WORKDIR /build

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts

COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=64 --no-warnings=ExperimentalWarning" \
    INGEST_HOST=0.0.0.0 \
    INGEST_PORT=8085 \
    ADMIN_HOST=0.0.0.0 \
    ADMIN_PORT=8086 \
    SPOOL_DATA_DIR=/var/lib/spacey-edge-spooler

RUN addgroup -S -g 10001 spooler \
    && adduser -S -u 10001 -G spooler -H spooler \
    && mkdir -p /var/lib/spacey-edge-spooler/blobs \
    && chown -R spooler:spooler /var/lib/spacey-edge-spooler /app \
    && chmod 700 /var/lib/spacey-edge-spooler

COPY --from=builder --chown=spooler:spooler /build/package.json ./package.json
COPY --from=builder --chown=spooler:spooler /build/dist ./dist

USER spooler

EXPOSE 8085 8086
VOLUME ["/var/lib/spacey-edge-spooler"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.INGEST_PORT || 8085) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/src/index.js"]
