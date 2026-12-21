#!/usr/bin/env bash
set -euo pipefail

# One-shot setup for Aureon Content Studio (TypeScript + Bun) on a free Lightning AI CPU Studio (cpu-4).
# Run via: bash setup_lightning.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_PORT="${PORT:-4173}"

echo "==> [1/6] Installing ffmpeg, fonts, and Chromium runtime libs..."
sudo apt-get update -y
sudo apt-get install -y --no-install-recommends \
  curl unzip git ca-certificates ffmpeg xvfb \
  fonts-noto-core fonts-noto-color-emoji fonts-dejavu-core fonts-liberation

echo "==> [2/6] Installing Bun..."
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
bun --version

echo "==> [3/6] Installing workspace packages & Playwright Chromium..."
cd "$SCRIPT_DIR"
bun install
"$BUN_INSTALL/bin/bunx" playwright install chromium
sudo env "PATH=$PATH" "$BUN_INSTALL/bin/bunx" playwright install-deps chromium || true

echo "==> [4/6] Preparing persistent directories & .env template..."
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

echo "==> [5/6] Registering auto-start hook in ~/.lightning_studio/on_start.sh..."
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

echo "==> [6/6] Starting Aureon Content Studio on port $APP_PORT..."
bash "$SCRIPT_DIR/on_start.sh"
