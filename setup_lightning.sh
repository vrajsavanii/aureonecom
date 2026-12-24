#!/usr/bin/env bash
set -euo pipefail

# One-shot setup for Aureon Content Studio (Bun/TS) + isolated AUREON Product Radar (Python/Next.js)
# on a free Lightning AI CPU Studio (cpu-4: 4 vCPU / 16 GB RAM / 10 GB persistent disk).
# Run via: bash setup_lightning.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_PORT="${PORT:-4173}"
RADAR_DIR="$SCRIPT_DIR/product-research"
RADAR_WORKER_DIR="$RADAR_DIR/apps/worker"
RADAR_WEB_DIR="$RADAR_DIR/apps/web"

echo "==> [1/7] Installing ffmpeg, fonts, Chromium runtime libs & Tesseract OCR (eng+hin+guj)..."
sudo apt-get update -y
sudo apt-get install -y --no-install-recommends \
  curl unzip git ca-certificates ffmpeg xvfb \
  fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core fonts-liberation \
  tesseract-ocr tesseract-ocr-eng python3-venv
# Hindi & Gujarati OCR packs (optional fallback warning if missing in apt mirror)
sudo apt-get install -y --no-install-recommends tesseract-ocr-hin tesseract-ocr-guj \
  || echo "WARN: tesseract-ocr-hin/guj not available in apt mirror — OCR will fall back gracefully."

echo "==> [2/7] Installing Bun..."
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$HOME/.local/bin:$PATH"
bun --version

echo "==> [3/7] Installing Content Studio packages & Playwright Chromium..."
cd "$SCRIPT_DIR"
bun install
"$BUN_INSTALL/bin/bunx" playwright install chromium
sudo env "PATH=$PATH" "$BUN_INSTALL/bin/bunx" playwright install-deps chromium || true

echo "==> [4/7] Setting up isolated Product Radar Python 3.12 venv (lean runtime, no [ml] bloat)..."
if [ -d "$RADAR_WORKER_DIR" ]; then
  if ! command -v uv >/dev/null 2>&1; then
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="$HOME/.local/bin:$PATH"
  fi
  cd "$RADAR_WORKER_DIR"
  uv python install 3.12
  uv venv --clear --python 3.12 "$RADAR_WORKER_DIR/.venv"
  uv pip install --python "$RADAR_WORKER_DIR/.venv/bin/python" --link-mode=copy -e "$RADAR_WORKER_DIR"
  uv cache clean || true
  cd "$SCRIPT_DIR"
else
  echo "SKIP: $RADAR_WORKER_DIR not found."
fi

echo "==> [5/7] Building isolated Product Radar Next.js standalone dashboard (/product-research)..."
if [ -d "$RADAR_WEB_DIR" ]; then
  NEED_NODE=0
  if ! command -v node >/dev/null 2>&1; then
    NEED_NODE=1
  else
    NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "${NODE_MAJOR:-0}" -lt 20 ]; then
      NEED_NODE=1
    fi
  fi
  if [ "$NEED_NODE" -eq 1 ]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y --no-install-recommends nodejs
  fi
  node --version
  npm --version
  cd "$RADAR_WEB_DIR"
  npm ci --no-audit --no-fund
  npm run build
  if [ -f "$RADAR_WEB_DIR/.next/standalone/server.js" ]; then
    mkdir -p "$RADAR_WEB_DIR/.next/standalone/.next"
    rm -rf "$RADAR_WEB_DIR/.next/standalone/.next/static"
    cp -r "$RADAR_WEB_DIR/.next/static" "$RADAR_WEB_DIR/.next/standalone/.next/static"
    if [ -d "$RADAR_WEB_DIR/public" ]; then
      rm -rf "$RADAR_WEB_DIR/.next/standalone/public"
      cp -r "$RADAR_WEB_DIR/public" "$RADAR_WEB_DIR/.next/standalone/public"
    fi
    # Keep Lightning's 10 GB persistent disk lean after standalone trace is assembled.
    if [ "${RADAR_PRUNE_NODE_MODULES:-1}" = "1" ]; then
      rm -rf "$RADAR_WEB_DIR/node_modules"
    fi
  fi
  npm cache clean --force || true
  cd "$SCRIPT_DIR"
else
  echo "SKIP: $RADAR_WEB_DIR not found."
fi

echo "==> [6/7] Preparing persistent directories & .env templates..."
mkdir -p "$SCRIPT_DIR/out/scrape" "$SCRIPT_DIR/.browser-profiles" "$SCRIPT_DIR/out/.cache"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
  if [ -f "$SCRIPT_DIR/.env.example" ]; then
    cp "$SCRIPT_DIR/.env.example" "$SCRIPT_DIR/.env"
  else
    : > "$SCRIPT_DIR/.env"
  fi
  chmod 600 "$SCRIPT_DIR/.env"
  echo "Created $SCRIPT_DIR/.env template — upload secrets or edit before exposing publicly."
fi

if [ -d "$RADAR_DIR" ]; then
  mkdir -p "$RADAR_DIR/data/media" "$RADAR_DIR/sessions"
  chmod 700 "$RADAR_DIR/sessions"
  if [ ! -f "$RADAR_DIR/.env" ] && [ -f "$RADAR_DIR/.env.example" ]; then
    cp "$RADAR_DIR/.env.example" "$RADAR_DIR/.env"
    chmod 600 "$RADAR_DIR/.env"
    echo "Created $RADAR_DIR/.env template — set PRODUCT_RADAR_AUTH_PASSWORD + secrets before live use."
  fi
fi

echo "==> [7/7] Registering auto-start hook in ~/.lightning_studio/on_start.sh..."
mkdir -p "$HOME/.lightning_studio"
HOOK_FILE="$HOME/.lightning_studio/on_start.sh"
if [ ! -f "$HOOK_FILE" ]; then
  printf '#!/usr/bin/env bash\n' > "$HOOK_FILE"
fi
HOOK_LINE="bash \"$SCRIPT_DIR/on_start.sh\""
if ! grep -Fq "$HOOK_LINE" "$HOOK_FILE"; then
  printf '\n%s\n' "$HOOK_LINE" >> "$HOOK_FILE"
fi
chmod +x "$HOOK_FILE" "$SCRIPT_DIR/on_start.sh" "$SCRIPT_DIR/setup_lightning.sh"

echo "==> Starting Aureon Content Studio (:$APP_PORT) + Product Radar (/product-research)..."
bash "$SCRIPT_DIR/on_start.sh"

echo "==> Disk usage check (keep under 10 GB on Lightning free tier):"
df -h "$HOME" || true
du -sh "$SCRIPT_DIR" "$RADAR_DIR" 2>/dev/null || true
