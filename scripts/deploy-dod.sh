#!/usr/bin/env bash
# ============================================================
# PullDeck DoD remote deploy script
#   Run on the server (or from your laptop over ssh):
#
#     ./scripts/deploy-dod.sh                 # deploy/update with the compose file
#     ./scripts/deploy-dod.sh --with-caddy    # also enable the Caddy profile
#     PULLDECK_IMAGE=ghcr.io/dogermmc/pulldeck:1.2.3 ./scripts/deploy-dod.sh
#
# What it does:
#   1. verifies docker + compose v2 are available
#   2. pulls the image (or builds it locally with --build)
#   3. creates .env from .env.dod.example on first run (generates secrets)
#   4. `docker compose up -d` with rolling replacement
#   5. waits for the daemon healthcheck and prints the URL
#
# Requirements: docker 20.10+, docker compose v2, curl
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.dod.yml}"
ENV_FILE="${ENV_FILE:-.env}"
WITH_CADDY=0
BUILD=0
NO_WAIT=0

for arg in "$@"; do
  case "$arg" in
    --with-caddy) WITH_CADDY=1 ;;
    --build) BUILD=1 ;;
    --no-wait) NO_WAIT=1 ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

log()  { printf '\033[1;34m[pulldeck]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[pulldeck]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[pulldeck]\033[0m %s\n' "$*" >&2; exit 1; }

# ---------- 1. prerequisites ----------
command -v docker >/dev/null 2>&1 || die "docker not found"
docker info >/dev/null 2>&1 || die "cannot talk to the docker engine (is the daemon running? are you in the docker group?)"
if ! docker compose version >/dev/null 2>&1; then
  die "docker compose v2 is required (plugin 'docker-compose-plugin')"
fi
[ -f "$COMPOSE_FILE" ] || die "$COMPOSE_FILE not found (run from the repo root)"

# ---------- 2. env file ----------
if [ ! -f "$ENV_FILE" ]; then
  [ -f .env.dod.example ] || die ".env.dod.example not found"
  cp .env.dod.example "$ENV_FILE"
  # generate the mandatory secrets
  TOKEN_SECRET="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  ADMIN_PASSWORD="$(openssl rand -base64 18 2>/dev/null | tr -d '/+=' | cut -c1-20 || head -c 16 /dev/urandom | base64 | tr -d '/+=')"
  sed -i "s|^PULLDECK_TOKEN_SECRET=.*|PULLDECK_TOKEN_SECRET=${TOKEN_SECRET}|" "$ENV_FILE"
  sed -i "s|^PULLDECK_ADMIN_PASSWORD=.*|PULLDECK_ADMIN_PASSWORD=${ADMIN_PASSWORD}|" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  warn "created $ENV_FILE with generated secrets — admin password: ${ADMIN_PASSWORD}"
  warn "change PULLDECK_PUBLIC_URL / PULLDECK_ADMIN_PASSWORD before going to production"
fi

# Load env for the health wait
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

# ---------- 3. pull or build ----------
COMPOSE_ARGS=(-f "$COMPOSE_FILE" --env-file "$ENV_FILE")
if [ "$WITH_CADDY" = "1" ]; then COMPOSE_ARGS+=(--profile caddy); fi

if [ "$BUILD" = "1" ]; then
  log "building image locally: ${PULLDECK_IMAGE:-pulldeck:local}"
  docker compose "${COMPOSE_ARGS[@]}" build pulldeck
else
  log "pulling ${PULLDECK_IMAGE:-ghcr.io/dogermmc/pulldeck:latest}"
  docker compose "${COMPOSE_ARGS[@]}" pull pulldeck || warn "pull failed — falling back to the locally cached image"
fi

# ---------- 4. up ----------
log "starting / updating containers"
docker compose "${COMPOSE_ARGS[@]}" up -d --remove-orphans

# ---------- 5. wait for health ----------
if [ "$NO_WAIT" != "1" ]; then
  PORT="${PULLDECK_PORT:-8787}"
  URL="http://127.0.0.1:${PORT}/api/v1/health"
  log "waiting for health: $URL"
  for i in $(seq 1 60); do
    if curl -fsS --max-time 3 "$URL" >/dev/null 2>&1; then
      log "daemon is healthy"
      break
    fi
    if [ "$i" = "60" ]; then
      warn "daemon did not become healthy in 120s — recent logs:"
      docker compose "${COMPOSE_ARGS[@]}" logs --tail 60 pulldeck || true
      exit 1
    fi
    sleep 2
  done
fi

log "deployed."
log "  console : http://127.0.0.1:${PULLDECK_PORT:-8787}  (or ${PULLDECK_PUBLIC_URL:-<PULLDECK_PUBLIC_URL>})"
log "  admin   : ${PULLDECK_ADMIN_USERNAME:-admin} / (see $ENV_FILE)"
log "  health  : curl -s http://127.0.0.1:${PULLDECK_PORT:-8787}/api/v1/health"
log "  logs    : docker compose ${COMPOSE_ARGS[*]} logs -f pulldeck"
