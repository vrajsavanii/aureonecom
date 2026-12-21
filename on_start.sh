#!/usr/bin/env bash
set -euo pipefail

# Starts Aureon Content Studio in the background on Lightning AI (idempotent; skips if port is listening).
# Note: Lightning terminal defaults to zsh — invoke with: bash on_start.sh
# To restart cleanly, find the real bun server PID via /proc (never use pkill -f inside bash -c):
#   for p in /proc/[0-9]*; do tr '\0' ' ' <"$p/cmdline" 2>/dev/null | grep -q 'src/server.ts' && echo "${p##*/}"; done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

export PORT="${PORT:-4173}"
export HOST="${HOST:-0.0.0.0}"
export INSTAFORGE_AUTO_TUNNEL=0
export INSTAFORGE_NO_BROWSER=1
export DISABLE_TUNNEL=1
export PIXII_HEADLESS=1
export HEADLESS=1
export AUREON_PRUNE_CACHE=1

if [ -f "$SCRIPT_DIR/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

# Re-assert cloud safety flags after sourcing .env
export PORT="${PORT:-4173}"
export HOST="${HOST:-0.0.0.0}"
export INSTAFORGE_AUTO_TUNNEL=0
export INSTAFORGE_NO_BROWSER=1
export DISABLE_TUNNEL=1
export PIXII_HEADLESS=1
export HEADLESS=1
export AUREON_PRUNE_CACHE=1

# Skip startup if the port is already accepting connections.
if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "Aureon Content Studio already listening on port ${PORT} — skipping start."
  exit 0
fi

PID_FILE="$SCRIPT_DIR/.lightning-studio.pid"
LOG_FILE="$SCRIPT_DIR/.lightning-studio.log"

mkdir -p "$SCRIPT_DIR/out/scrape" "$SCRIPT_DIR/.browser-profiles"

nohup bun run src/server.ts > "$LOG_FILE" 2>&1 < /dev/null &
SERVER_PID=$!
echo "$SERVER_PID" > "$PID_FILE"
echo "Started Aureon Content Studio (PID ${SERVER_PID}) on port ${PORT}. Log: ${LOG_FILE}"
