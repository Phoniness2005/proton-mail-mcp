#!/usr/bin/env bash
# MCP stdio launcher for Proton Mail. stdout is reserved for JSON-RPC.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/.env"
CTL="$SCRIPT_DIR/bridge-ctl.sh"
DIR="$SCRIPT_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "proton-mail-mcp: missing $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

IMAP_HOST="${PROTON_BRIDGE_IMAP_HOST:-127.0.0.1}"
IMAP_PORT="${PROTON_BRIDGE_IMAP_PORT:-1143}"

bridge_listening() {
  timeout 2 bash -c "exec 3<>/dev/tcp/${IMAP_HOST}/${IMAP_PORT}" 2>/dev/null
}

if ! bridge_listening; then
  # Never write Bridge startup text to stdout.
  "$CTL" start >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    bridge_listening && break
    sleep 1
  done
fi

# Ports can listen before the signed-in account is unlocked.
node "$DIR/wait-bridge.mjs" >/dev/null 2>&1 || true

exec node "$DIR/src/server.mjs"
