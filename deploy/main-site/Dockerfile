# syntax=docker/dockerfile:1
# Igloo's main site: the index, search, pages and public API, in one container.
#
#   docker build -f deploy/main-site/Dockerfile -t igloo-main-site .
#
# Built from the repo root. The build is one bundle that needs no node_modules, so
# the final image is Bun plus about 3 MB.

ARG BUN_VERSION=1.4.5

# The output is the same on every platform, so it is built once, on the builder's
# own. Building for arm64 needs no emulation.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /app
# Every workspace's package.json: the frozen lockfile covers them all.
COPY package.json bun.lock bunfig.toml ./
COPY instance/package.json instance/
COPY instance/web/package.json instance/web/
COPY appview/package.json appview/
COPY appview/web/package.json appview/web/
COPY packages/lexicon/package.json packages/lexicon/
COPY packages/platform/package.json packages/platform/
COPY packages/query/package.json packages/query/
COPY packages/spaces/package.json packages/spaces/
COPY packages/storage/package.json packages/storage/
COPY packages/ui/package.json packages/ui/
RUN bun install --frozen-lockfile --filter @igloo/appview --filter @igloo/appview-web
COPY tsconfig.base.json ./
COPY packages packages
COPY appview appview
RUN bun run --cwd appview build && mkdir /data

FROM oven/bun:${BUN_VERSION}-slim AS runtime
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Igloo main site" \
      org.opencontainers.image.description="Igloo's index of public datasets: search, pages, API and MCP" \
      org.opencontainers.image.source="https://github.com/cldixon/igloo" \
      org.opencontainers.image.documentation="https://github.com/cldixon/igloo/blob/main/docs/main-site.md" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

WORKDIR /app
# Owned by root, so the server can't change its own code.
COPY --from=build /app/appview/dist ./
COPY LICENSE ./
COPY deploy/entrypoint.sh /usr/local/bin/igloo-entrypoint

ENV NODE_ENV=production \
    PORT=8080 \
    IGLOO_DATA_DIR=/data \
    DATA_DIR=/data \
    RUN_AS=bun \
    HOME=/home/bun \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
# No VOLUME line: Railway refuses to build a Dockerfile that has one.
# Attach a disk at /data.
COPY --from=build --chown=bun:bun /data /data

EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --start-interval=2s \
  CMD ["bun", "-e", "process.exit((await fetch(`http://127.0.0.1:${process.env.PORT}/healthz`)).ok ? 0 : 1)"]

# Starts as root only to take over a disk that root owns; the server runs as `bun`.
ENTRYPOINT ["igloo-entrypoint"]
CMD ["bun", "server.js"]
