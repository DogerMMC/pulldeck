#!/usr/bin/env bash
# ============================================================
# PullDeck remote deploy helper (run from your workstation)
#
#   ./scripts/deploy-remote.sh user@host
#   ./scripts/deploy-remote.sh user@host --with-caddy --port 8787
#   ./scripts/deploy-remote.sh user@host --image ghcr.io/dogermmc/pulldeck:1.2.3
#
# It rsyncs the DoD compose bundle (compose file, env template, deploy script)
# to /opt/pulldeck on the server and runs scripts/deploy-dod.sh there over ssh.
#
# Prerequisites on the server: docker + compose v2, rsync, curl, openssl.
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET="${1:-}"
shift || true

REMOTE_DIR="${REMOTE_DIR:-/opt/pulldeck}"
IMAGE=""
WITH_CADDY=0
BUILD=0
SSH_OPTS=(-o StrictHostKeyChecking=accept-new)

while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --remote-dir) REMOTE_DIR="$2"; shift 2 ;;
    --with-caddy) WITH_CADDY=1; shift ;;
    --build) BUILD=1; shift ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[ -n "$TARGET" ] || { echo "usage: $0 user@host [--image ref] [--with-caddy] [--remote-dir /opt/pulldeck]" >&2; exit 2; }

log() { printf '\033[1;34m[pulldeck]\033[0m %s\n' "$*"; }

log "syncing DoD bundle to $TARGET:$REMOTE_DIR"
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p '$REMOTE_DIR/scripts'"
rsync -az --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --include='docker-compose.dod.yml' \
  --include='.env.dod.example' \
  --include='Dockerfile' \
  --include='docker/' \
  --include='docker/**' \
  --include='scripts/deploy-dod.sh' \
  --include='fixtures/' \
  --include='fixtures/**' \
  --include='apps/' \
  --include='apps/daemon/package.json' \
  --include='apps/web/package.json' \
  --include='apps/desktop/package.json' \
  --include='packages/' \
  --include='packages/shared/package.json' \
  --include='package.json' \
  --include='pnpm-workspace.yaml' \
  --include='pnpm-lock.yaml' \
  --include='tsconfig.base.json' \
  --include='.npmrc' \
  --include='.dockerignore' \
  --exclude='*' \
  "$ROOT_DIR/" "$TARGET:$REMOTE_DIR/"

ARGS=()
if [ "$WITH_CADDY" = "1" ]; then ARGS+=(--with-caddy); fi
if [ "$BUILD" = "1" ]; then ARGS+=(--build); fi
if [ -n "$IMAGE" ]; then
  ssh "${SSH_OPTS[@]}" "$TARGET" "sed -i 's|^PULLDECK_IMAGE=.*|PULLDECK_IMAGE=${IMAGE}|' '$REMOTE_DIR/.env' 2>/dev/null || true"
fi

log "running deploy on $TARGET"
ssh "${SSH_OPTS[@]}" -t "$TARGET" "cd '$REMOTE_DIR' && chmod +x scripts/deploy-dod.sh && ./scripts/deploy-dod.sh ${ARGS[*]:-}"
