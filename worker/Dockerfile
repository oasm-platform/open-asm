# Stage 1: Build — always runs on the native build platform for fast cross-compilation
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS builder

ARG TARGETARCH
# Release tag (e.g. v0.13.0), the same value core-api receives as APP_VERSION.
# Unset builds (nightly, local compose) report "dev".
ARG APP_VERSION=dev

WORKDIR /app

# Install git for go mod download
RUN apk add --no-cache git ca-certificates

# Copy go mod files first (for better layer caching)
COPY go.mod go.sum ./

# Download dependencies
RUN go mod download

# Copy source code
COPY . .

# Cross-compile for the target architecture; CGO_ENABLED=0 makes this dependency-free.
# The version is linked into the binary, so it travels with it even when the
# image's env and labels are not inspected.
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build \
    -ldflags="-w -s -extldflags '-static' -X oasm-worker/internal/buildinfo.Version=${APP_VERSION}" \
    -o oasm-worker ./cmd/app

# Stage 2: Runtime
FROM debian:bookworm-slim

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION

WORKDIR /app

# ca-certificates for TLS, bash and network tools for agent commands, tini to
# reap what those commands leave in the background. No browser: screenshots and
# the agent browser run in the Obscura connector.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    bash \
    curl \
    iputils-ping \
    dnsutils \
    tini \
    && rm -rf /var/lib/apt/lists/*

# tini holds the worker's environment. Without read permission on its binary the
# kernel makes the process non-dumpable, as the worker makes itself.
RUN chmod 0711 /usr/bin/tini

# Create tool directory and persistent state directory (worker token file —
# survives container recreation so the join identity, and therefore orphan
# ownership, stays stable). Owned by the worker user via the chown below.
RUN mkdir -p /app/oasm-tools /app/state

# Copy binary from builder
COPY --from=builder /app/oasm-worker .

# Create non-root user for security
RUN groupadd -g 1000 worker && \
    useradd -u 1000 -g worker -s /bin/bash -m worker

# Change ownership of app directory
RUN chown -R worker:worker /app

USER worker

# Default environment variables (override at runtime with -e)
# Required:
#   WORKER_API_KEY - Your worker authentication key
# Optional:
#   WORKER_MAX_CONCURRENCY - Max concurrent tasks (default: 10)
#   WORKER_GRPC_HOST - gRPC server host (default: localhost)
#   WORKER_GRPC_PORT - gRPC server port (default: 16276)
#   WORKER_TOOL_PATH - Tool path (default: oasm-tools)
ENV WORKER_MAX_CONCURRENCY=10
ENV WORKER_GRPC_HOST=localhost
ENV WORKER_GRPC_PORT=16276
ENV WORKER_TOOL_PATH=oasm-tools

# Metadata
LABEL org.opencontainers.image.title="OASM Worker"
LABEL org.opencontainers.image.description="Attack Surface Management worker agent"
LABEL org.opencontainers.image.vendor="OASM Platform"
LABEL org.opencontainers.image.version=$APP_VERSION

# Entrypoint. tini forwards signals to the worker and exits with its status. It
# is started through env because the runtime still has the capability to read
# every file when it starts PID 1, which would defeat the chmod above.
ENTRYPOINT ["/usr/bin/env", "/usr/bin/tini", "--", "/app/oasm-worker"]
