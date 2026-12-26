#!/usr/bin/env bash
# ============================================================
# PullDeck non-Docker install/update on a server (systemd + Node 20).
#   curl -fsSL https://raw.githubusercontent.com/DogerMMC/pulldeck/main/scripts/install-systemd.sh | sudo bash
#
# Installs to /opt/pulldeck, config at /etc/pulldeck/pulldeck.env, data at
# /var/lib/pulldeck, logs at /var/log/pulldeck, unit pulldeck.service.
# ============================================================
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/DogerMMC/pulldeck.git}"
BRANCH="${BRANCH:-main}"
APP_DIR=/opt/pulldeck
DATA_DIR=/var/lib/pulldeck
LOG_DIR=/var/log/pulldeck
ENV_DIR=/etc/pulldeck
SERVICE_USER=pulldeck

[ "$(id -u)" = "0" ] || { echo "run as root" >&2; exit 1; }

command -v node >/dev/null 2>&1 || { echo "node 20+ is required" >&2; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || { echo "node 20+ is required (found $(node -v))" >&2; exit 1; }
command -v pnpm >/dev/null 2>&1 || corepack enable || npm i -g pnpm@10
command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }

id "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
getent group docker >/dev/null && usermod -aG docker "$SERVICE_USER" || true

mkdir -p "$APP_DIR" "$DATA_DIR" "$LOG_DIR" "$ENV_DIR"

if [ -d "$APP_DIR/.git" ]; then
  echo "[pulldeck] updating source in $APP_DIR"
  git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  git -C "$APP_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
  git -C "$APP_DIR" reset --hard "origin/$BRANCH"
else
  echo "[pulldeck] cloning $REPO_URL"
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"
echo "[pulldeck] installing dependencies"
pnpm install --frozen-lockfile --prod=false
echo "[pulldeck] building shared + daemon + web"
pnpm --filter @pulldeck/shared build
pnpm --filter @pulldeck/daemon build
pnpm --filter @pulldeck/web build

if [ ! -f "$ENV_DIR/pulldeck.env" ]; then
  echo "[pulldeck] creating $ENV_DIR/pulldeck.env"
  cat > "$ENV_DIR/pulldeck.env" <<EOF
PULLDECK_DATA_DIR=$DATA_DIR
PULLDECK_HOST=0.0.0.0
PULLDECK_PORT=8787
PULLDECK_PUBLIC_URL=http://$(hostname -I | awk '{print $1}'):8787
PULLDECK_TOKEN_SECRET=$(openssl rand -hex 32)
PULLDECK_ADMIN_USERNAME=admin
PULLDECK_ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
PULLDECK_LOG_LEVEL=info
PULLDECK_LOG_DIR=$LOG_DIR
PULLDECK_DOCKER_MODE=docker
PULLDECK_DOCKER_HOST=unix:///var/run/docker.sock
PULLDECK_PROBE_HOST=127.0.0.1
CADDY_ADMIN_URL=http://127.0.0.1:2019
EOF
  chmod 600 "$ENV_DIR/pulldeck.env"
  echo "[pulldeck] generated admin password: $(grep '^PULLDECK_ADMIN_PASSWORD=' "$ENV_DIR/pulldeck.env" | cut -d= -f2-)"
fi

chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR" "$LOG_DIR"
chown root:"$SERVICE_USER" "$ENV_DIR/pulldeck.env"
chmod 640 "$ENV_DIR/pulldeck.env"

install -m 644 "$APP_DIR/deploy/systemd/pulldeck.service" /etc/systemd/system/pulldeck.service
systemctl daemon-reload
systemctl enable pulldeck.service
systemctl restart pulldeck.service

sleep 2
systemctl --no-pager --lines=10 status pulldeck.service || true
echo "[pulldeck] installed. Console: http://$(hostname -I | awk '{print $1}'):8787"
