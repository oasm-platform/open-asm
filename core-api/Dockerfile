FROM node:26-alpine AS base
RUN apk add --no-cache curl
COPY package.json /tmp/pm/package.json
RUN npm install -g corepack && corepack enable \
  && corepack prepare "$(node -p "require('/tmp/pm/package.json').packageManager")" --activate
ENV PNPM_HOME=/root/.local/share/pnpm
ENV PATH=$PNPM_HOME:$PATH

# Build stage — native platform (QEMU-free) for pnpm install + build
FROM --platform=$BUILDPLATFORM node:26-alpine AS builder

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

COPY package.json /tmp/pm/package.json
RUN npm install -g corepack && corepack enable \
  && corepack prepare "$(node -p "require('/tmp/pm/package.json').packageManager")" --activate
ENV PNPM_HOME=/root/.local/share/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /app

# Copy workspace config first for dependency resolution
COPY pnpm-workspace.yaml .npmrc package.json pnpm-lock.yaml ./
COPY core-api/package.json ./core-api/
COPY console/package.json ./console/

RUN pnpm install --frozen-lockfile

# Copy full source
COPY core-api/ ./core-api

RUN pnpm --filter core-api run build && \
  pnpm deploy --legacy --filter core-api --prod /prod/core-api && \
  mkdir -p /prod/core-api/proto && \
  cp -r core-api/src/proto/* /prod/core-api/proto/ 2>/dev/null || true && \
  mkdir -p /prod/core-api/resources && \
  cp -r core-api/resources/* /prod/core-api/resources/ 2>/dev/null || true && \
  rm -rf core-api/node_modules/.cache

# GeoIP databases (DB-IP Lite, CC BY 4.0; SOURCE.json carries the attribution).
# The build fails when they cannot be downloaded. GEOIP_DB_MONTH (YYYY-MM,
# default the current month) also refreshes the cached layer: CI passes it.
FROM --platform=$BUILDPLATFORM node:26-alpine AS geoip
ARG GEOIP_DB_MONTH
COPY core-api/scripts/sync-geoip.mjs /tmp/sync-geoip.mjs
RUN GEOIP_DB_DIR=/geoip node /tmp/sync-geoip.mjs

# Production stage
FROM base

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

WORKDIR /app

# Before the code: a release with the same data reuses this 135 MB layer
COPY --from=geoip /geoip ./.geoip
COPY --from=builder /prod/core-api/package.json ./package.json
COPY --from=builder /prod/core-api/node_modules ./node_modules
COPY --from=builder /prod/core-api/dist ./dist
COPY --from=builder /prod/core-api/public ./public
COPY --from=builder /prod/core-api/proto ./proto
COPY --from=builder /prod/core-api/resources ./resources

EXPOSE 6276

CMD ["node", "dist/main.js"]
