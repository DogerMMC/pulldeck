# syntax=docker/dockerfile:1.7
# PullDeck all-in-one image: daemon + web panel.
# The container mounts the host docker socket (Docker-outside-of-Docker) and
# manages sibling containers on the same machine.

# ---------- stage 1: build ----------
FROM node:20-alpine AS build
WORKDIR /src

# build toolchain for better-sqlite3 (node-gyp) — the native addon is required at runtime
RUN apk add --no-cache python3 make g++ \
 && corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY apps/daemon/package.json apps/daemon/
COPY apps/web/package.json apps/web/
COPY apps/desktop/package.json apps/desktop/
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps/daemon ./apps/daemon
COPY apps/web ./apps/web
COPY fixtures ./fixtures

RUN pnpm --filter @pulldeck/shared build \
 && pnpm --filter @pulldeck/daemon build \
 && pnpm --filter @pulldeck/web build

# Strip dev dependencies in the SAME stage so the runtime image needs no network.
# The pnpm store is already warm, so this only unlinks dev packages.
# better-sqlite3: compile the native addon against the Node headers bundled in the
# base image (npm_config_nodedir) — no network / prebuild download needed.
RUN pnpm install --prod --frozen-lockfile --ignore-scripts --prefer-offline \
 && cd apps/daemon && npm_config_nodedir=/usr/local pnpm rebuild better-sqlite3 \
 && cd /src && node -e "require('./apps/daemon/node_modules/better-sqlite3'); console.log('better-sqlite3 ok')"

# ---------- stage 2: runtime ----------
FROM node:20-alpine AS runtime
WORKDIR /app

# docker CLI: build / push / volume backup helper containers run through it
# git + openssh-client: simple-git ls-remote / clone / fetch (build mode, auto-pull polling)
RUN apk add --no-cache docker-cli docker-cli-buildx tini git openssh-client

ENV NODE_ENV=production \
    PULLDECK_DATA_DIR=/data \
    PULLDECK_HOST=0.0.0.0 \
    PULLDECK_PORT=8787 \
    PULLDECK_DOCKER_MODE=docker \
    PULLDECK_LOG_DIR=/data/logs \
    PULLDECK_WEB_DIST=/app/apps/web/dist

COPY --from=build /src /app
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/pulldeck-entrypoint

RUN node -e "require('/app/apps/daemon/node_modules/better-sqlite3'); console.log('better-sqlite3 ok')" \
 && mkdir -p /data

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PULLDECK_PORT||8787)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/pulldeck-entrypoint"]
CMD ["node", "/app/apps/daemon/dist/index.js"]
