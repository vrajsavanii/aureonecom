#!/usr/bin/env bash
set -euo pipefail

# Starts Aureon Content Studio (:4173) + isolated AUREON Product Radar API (:8000) & Web (:4174)
# in the background on Lightning AI (idempotent; skips any service already healthy).
# Note: Lightning terminal defaults to zsh — invoke with: bash on_start.sh
# To restart cleanly, find real PIDs via /proc (never use pkill -f inside bash -c):
#   for p in /proc/[0-9]*; do tr '\0' ' ' <"$p/cmdline" 2>/dev/null | grep -Eq 'src/server\.ts|radar\.api:app|standalone/server\.js' && echo "${p##*/} $(tr '\0' ' ' <"$p/cmdline" 2>/dev/null)"; done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

export PORT="${PORT:-4173}"
export HOST="${HOST:-0.0.0.0}"
export INSTAFORGE_AUTO_TUNNEL=0
export INSTAFORGE_NO_BROWSER=1
export DISABLE_TUNNEL=1
export PIXII_HEADLESS=1
export HEADLESS=1
export AUREON_PRUNE_CACHE=1
export PRODUCT_RADAR_API_URL="${PRODUCT_RADAR_API_URL:-http://127.0.0.1:8000}"
export PRODUCT_RADAR_WEB_URL="${PRODUCT_RADAR_WEB_URL:-http://127.0.0.1:4174}"

# Source Content Studio .env (root only; Product Radar .env stays isolated in subshells below).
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
export PRODUCT_RADAR_API_URL="${PRODUCT_RADAR_API_URL:-http://127.0.0.1:8000}"
export PRODUCT_RADAR_WEB_URL="${PRODUCT_RADAR_WEB_URL:-http://127.0.0.1:4174}"

mkdir -p "$SCRIPT_DIR/out/scrape" "$SCRIPT_DIR/.browser-profiles"

# 1) Aureon Content Studio (:4173)
if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  echo "Aureon Content Studio already listening on port ${PORT} — skipping start."
else
  PID_FILE="$SCRIPT_DIR/.lightning-studio.pid"
  LOG_FILE="$SCRIPT_DIR/.lightning-studio.log"
  nohup bun run src/server.ts > "$LOG_FILE" 2>&1 < /dev/null &
  SERVER_PID=$!
  echo "$SERVER_PID" > "$PID_FILE"
  echo "Started Aureon Content Studio (PID ${SERVER_PID}) on port ${PORT}. Log: ${LOG_FILE}"
fi

# 2) Isolated AUREON Product Radar API (127.0.0.1:8000)
RADAR_DIR="$SCRIPT_DIR/product-research"
RADAR_WORKER_DIR="$RADAR_DIR/apps/worker"
RADAR_UVICORN="$RADAR_WORKER_DIR/.venv/bin/uvicorn"
RADAR_API_PORT="${PRODUCT_RADAR_API_PORT:-8000}"

if [ -x "$RADAR_UVICORN" ]; then
  if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:${RADAR_API_PORT}/api/product-research/health" >/dev/null 2>&1; then
    echo "Product Radar API already listening on 127.0.0.1:${RADAR_API_PORT} — skipping start."
  else
    (
      cd "$RADAR_WORKER_DIR"
      if [ -f "$RADAR_DIR/.env" ]; then
        set -a
        # Strip optional UTF-8 BOM / CRLF if uploaded from Windows.
        # shellcheck disable=SC1090
        source <(sed '1s/^\xEF\xBB\xBF//; s/\r$//' "$RADAR_DIR/.env")
        set +a
      fi
      export RADAR_RATE_CARD_PATH="${RADAR_RATE_CARD_PATH:-$RADAR_DIR/config/rate_card.yaml}"
      export RADAR_SETTINGS_PATH="${RADAR_SETTINGS_PATH:-$RADAR_DIR/config/settings.default.yaml}"
      export RADAR_STORAGE="${RADAR_STORAGE:-sqlite}"
      export RADAR_SQLITE_PATH="${RADAR_SQLITE_PATH:-$RADAR_DIR/data/radar.db}"
      export RADAR_SEED_DEMO="${RADAR_SEED_DEMO:-0}"
      mkdir -p "$RADAR_DIR/data/media" "$RADAR_DIR/sessions"
      chmod 700 "$RADAR_DIR/data" "$RADAR_DIR/sessions" 2>/dev/null || true
      nohup "$RADAR_UVICORN" radar.api:app --host 127.0.0.1 --port "$RADAR_API_PORT" > "$SCRIPT_DIR/.radar-api.log" 2>&1 < /dev/null &
      echo "$!" > "$SCRIPT_DIR/.radar-api.pid"
      echo "Started Product Radar API (PID $!) on 127.0.0.1:${RADAR_API_PORT}. Log: $SCRIPT_DIR/.radar-api.log"
    ) || echo "WARN: Product Radar API failed to start — Content Studio unaffected."
  fi
else
  echo "SKIP: Product Radar venv not installed ($RADAR_UVICORN missing)."
fi

# 3) Isolated AUREON Product Radar Web Dashboard (127.0.0.1:4174, basePath /product-research)
RADAR_WEB_DIR="$RADAR_DIR/apps/web"
RADAR_WEB_PORT="${PRODUCT_RADAR_PORT:-4174}"
RADAR_STANDALONE="$RADAR_WEB_DIR/.next/standalone/server.js"

if [ -f "$RADAR_STANDALONE" ] || [ -d "$RADAR_WEB_DIR/.next" ]; then
  if command -v curl >/dev/null 2>&1 && curl -fsS --max-time 2 "http://127.0.0.1:${RADAR_WEB_PORT}/product-research/login" >/dev/null 2>&1; then
    echo "Product Radar Web already listening on 127.0.0.1:${RADAR_WEB_PORT} — skipping start."
  else
    (
      export HOSTNAME="127.0.0.1"
      export PORT="$RADAR_WEB_PORT"
      export NODE_ENV="production"
      export PRODUCT_RADAR_API_URL="http://127.0.0.1:${RADAR_API_PORT}"
      if [ -f "$RADAR_STANDALONE" ] && command -v node >/dev/null 2>&1; then
        cd "$RADAR_WEB_DIR/.next/standalone"
        nohup node server.js > "$SCRIPT_DIR/.radar-web.log" 2>&1 < /dev/null &
      else
        cd "$RADAR_WEB_DIR"
        nohup npm run start > "$SCRIPT_DIR/.radar-web.log" 2>&1 < /dev/null &
      fi
      echo "$!" > "$SCRIPT_DIR/.radar-web.pid"
      echo "Started Product Radar Web (PID $!) on 127.0.0.1:${RADAR_WEB_PORT}. Log: $SCRIPT_DIR/.radar-web.log"
    ) || echo "WARN: Product Radar Web failed to start — Content Studio unaffected."
  fi
else
  echo "SKIP: Product Radar Web build not found ($RADAR_WEB_DIR/.next missing)."
fi
