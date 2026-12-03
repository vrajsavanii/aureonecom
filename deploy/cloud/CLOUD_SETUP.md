# Run Aureon Studio 24/7 on a Free Cloud Linux VM (No Home PC Required)

Keep your existing **Cloudflare Free Worker** (`aureon-autodm.aureonecom.workers.dev`) for 24/7 Auto-DM + mobile routing, and run the **Content Studio backend** (Playwright + Chromium + FFmpeg + Mobile API) on a free always-on Linux VM instead of your home PC.

---

## Step 1: Create a Free Linux VM (\$0/month)

Recommended: **Oracle Cloud Always Free** (gives up to **4 ARM Ampere OCPUs + 24 GB RAM + 200 GB disk for free** — plenty for 3–5 parallel Pixii headless browsers + FFmpeg):
1. Sign up at [cloud.oracle.com](https://www.oracle.com/cloud/free/) -> **Compute -> Instances -> Create Instance**.
2. Choose **Ubuntu 24.04 Minimal / Standard** (Ampere ARM `VM.Standard.A1.Flex` or AMD `VM.Standard.E2.1.Micro`).
3. Download the SSH private key (`ssh-key-*.key`) when prompted.
4. *(Optional if not using Cloudflare Tunnel)* Open TCP port `4173` in **Networking -> Virtual Cloud Networks -> Security Lists -> Ingress Rules**. *(Not required when using the built-in Cloudflare Tunnel + Cloudflare Bridge!)*

---

## Step 2: One-Command Install on the VM

SSH into your VM and run:

```bash
curl -fsSL https://raw.githubusercontent.com/vrajsavanii/aureonecom/main/deploy/cloud/setup-vm.sh | bash
```

This installs **FFmpeg**, **Bun**, **`cloudflared`**, **Playwright Chromium**, and configures **`aureon-studio.service`** (`systemd`) so Content Studio starts automatically on boot and stays running 24/7.

---

## Step 3: Copy Your Secrets & Sessions From Home PC

From your Windows project folder (`ECOM FREEBUFF`), run:

```powershell
.\deploy\cloud\sync-to-vm.ps1 -VmHost "ubuntu@<YOUR_VM_PUBLIC_IP>" -KeyPath "C:\path\to\ssh-key.key"
```

This securely copies `.env`, `accounts.local.json`, `ig-accounts.local.json`, saved Pixii `.browser-profiles`, and `out/` media/rules to the VM and restarts `aureon-studio`.

*(Alternatively, with Docker / any container host, run `docker compose up -d` using the root `Dockerfile` and `docker-compose.yml`.)*

---

## Step 4: Turn Off Your Home PC Forever

- Your VM pushes its Cloudflare Tunnel URL + status to `aureon-autodm.aureonecom.workers.dev` every 45 seconds.
- Open **Aureon Studio** on your phone (already paired with the same `CLOUDFLARE_WORKER_ADMIN_KEY` from `.env`) -> tap Sync -> everything now executes on your 24/7 Cloud VM instead of your home PC.

### Useful VM Commands
- Live logs: `sudo journalctl -u aureon-studio -f`
- Update code on VM: `cd ~/aureonecom && git pull && bun install && sudo systemctl restart aureon-studio`
- Optional fixed custom domain: set `CLOUDFLARED_TUNNEL_TOKEN` and `PUBLIC_STUDIO_URL=https://studio.yourdomain.com` in `~/aureonecom/.env` and restart the service.
