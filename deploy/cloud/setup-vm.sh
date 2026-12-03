#!/usr/bin/env bash
set -euo pipefail

# One-shot installer for Ubuntu/Debian Cloud VMs (Oracle Cloud Always Free ARM64/AMD64, GCP, AWS, etc.)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/vrajsavanii/aureonecom/main/deploy/cloud/setup-vm.sh | bash

REPO_URL="${AUREON_REPO_URL:-https://github.com/vrajsavanii/aureonecom.git}"
APP_DIR="${AUREON_APP_DIR:-$HOME/aureonecom}"
SERVICE_USER="${USER:-$(whoami)}"

echo "==> [1/6] Installing system tools & FFmpeg..."
sudo apt-get update -y
sudo apt-get install -y curl unzip git ffmpeg ca-certificates

# Add 2GB swap on small <=3GB VMs so Playwright Chromium never OOMs
TOTAL_MEM_MB=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)
if [ "$TOTAL_MEM_MB" -le 3500 ] && [ ! -f /swapfile ]; then
  echo "==> Low RAM (${TOTAL_MEM_MB}MB) detected — creating 2GB swapfile..."
  sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "==> [2/6] Installing Bun..."
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
sudo ln -sf "$BUN_INSTALL/bin/bun" /usr/local/bin/bun
bun --version

echo "==> [3/6] Installing cloudflared..."
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) CF_ARCH="amd64" ;;
  aarch64|arm64) CF_ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
esac
sudo curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}" -o /usr/local/bin/cloudflared
sudo chmod +x /usr/local/bin/cloudflared
cloudflared --version

echo "==> [4/6] Fetching repository into ${APP_DIR}..."
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only origin main
else
  git clone "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"

echo "==> [5/6] Installing npm packages & Playwright Chromium..."
bun install
sudo env "PATH=$PATH" "$BUN_INSTALL/bin/bunx" playwright install chromium --with-deps

if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  echo "Created $APP_DIR/.env from .env.example — fill secrets or run sync-to-vm.ps1 from your PC."
fi

# Open UFW port 4173 if UFW firewall is enabled
if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then
  sudo ufw allow 4173/tcp || true
fi

echo "==> [6/6] Installing 24/7 systemd service (aureon-studio)..."
sudo tee /etc/systemd/system/aureon-studio.service >/dev/null <<EOF
[Unit]
Description=Aureon Content Studio + Cloudflare Tunnel Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
WorkingDirectory=${APP_DIR}
Environment=HEADLESS=1
Environment=HOST=0.0.0.0
Environment=PORT=4173
Environment=HOME=${HOME}
Environment=PATH=${BUN_INSTALL}/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${BUN_INSTALL}/bin/bun run src/server.ts
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable aureon-studio
sudo systemctl restart aureon-studio
sleep 3
sudo systemctl status aureon-studio --no-pager -l || true

echo ""
echo "Done! Aureon Content Studio is now running 24/7 on this Cloud VM."
echo "View logs:  sudo journalctl -u aureon-studio -f"
echo "Health URL: curl -s http://127.0.0.1:4173/api/health"
