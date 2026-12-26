#!/bin/sh
# PullDeck container entrypoint.
# The daemon itself is started with `node /app/dist/index.js` (see Dockerfile CMD).
# This wrapper only prepares the data dir and prints a few useful diagnostics.
set -eu

DATA_DIR="${PULLDECK_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" "$DATA_DIR/logs" "$DATA_DIR/caddy" "$DATA_DIR/repos" "$DATA_DIR/backups"

if [ ! -S /var/run/docker.sock ] && [ -z "${PULLDECK_DOCKER_HOST:-}" ]; then
  echo "[pulldeck] WARNING: /var/run/docker.sock is not mounted and PULLDECK_DOCKER_HOST is not set." >&2
  echo "[pulldeck] Mount it with:  -v /var/run/docker.sock:/var/run/docker.sock" >&2
fi

if [ ! -f "$DATA_DIR/master.key" ] && [ -z "${PULLDECK_MASTER_KEY:-}" ]; then
  echo "[pulldeck] master.key will be generated at $DATA_DIR/master.key (back it up separately from the DB)" >&2
fi

exec "$@"
