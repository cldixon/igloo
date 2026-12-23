# syntax=docker/dockerfile:1
# A real AT Protocol PDS with Spaces, for testing a deployed Igloo.
#
#   docker build -f deploy/test-pds/Dockerfile -t igloo-test-pds .
#
# Built from the repo root.

ARG NODE_VERSION=22.22.3

# The full image, because its compilers are the way out if there is no prebuilt
# SQLite for this platform.
FROM node:${NODE_VERSION}-bookworm AS build
WORKDIR /app
COPY deploy/test-pds/package.json deploy/test-pds/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
RUN mkdir /data

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
LABEL org.opencontainers.image.title="Igloo test PDS" \
      org.opencontainers.image.source="https://github.com/cldixon/igloo" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY --from=build /app ./
COPY deploy/test-pds/server.mjs deploy/test-pds/create-account.mjs ./
COPY deploy/entrypoint.sh /usr/local/bin/igloo-entrypoint

ENV NODE_ENV=production \
    PORT=8080 \
    PDS_DATA_DIRECTORY=/data \
    DATA_DIR=/data \
    RUN_AS=node \
    HOME=/home/node
# No VOLUME line: Railway refuses to build a Dockerfile that has one.
# Attach a disk at /data.
COPY --from=build --chown=node:node /data /data

EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --start-interval=2s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/xrpc/_health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Starts as root only to take over a disk that root owns; the server runs as `node`.
ENTRYPOINT ["igloo-entrypoint"]
CMD ["node", "server.mjs"]
