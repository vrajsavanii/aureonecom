# Aureon Studio Wake Worker (`aureon-studio-wake`)

Auto-wake Cloudflare Worker + SQLite Durable Object (`LightningAuthVault`) for keeping **Aureon Content Studio** running on a free Lightning AI CPU Studio (`cpu-4`, `$0`, no credit card).

## Endpoints
- `GET /` — Checks `APP_URL/api/health`. Returns `302` straight to the app when awake; otherwise prompts for `WAKE_PIN` (30-day HttpOnly cookie), calls `POST /api/wake`, polls `GET /api/status` every 3s, and redirects once ready.
- `GET /api/health` — Public Worker health check (`{ ok: true, worker: "aureon-studio-wake" }`).
- `GET /api/status` — PIN-gated Studio + app health status.
- `POST /api/wake` — PIN-gated `POST /start` with `cpu-4` and `spot: false`.
- `POST /api/admin/seed-login` — `X-Wake-Pin`-gated upload of `~/.lightning/login.json` into `LightningAuthVault`, immediately verifying Studio read access.

## Deploy (once Lightning Studio exists)
1. Replace `APP_URL` in `cloudflare.config.ts` with your permanent Port Viewer HTTPS URL (`https://4173-<STUDIO_ID>-app.studios.litng.ai`).
2. Create a temporary secrets file (never commit it):
   ```
   LIGHTNING_PROJECT_ID=<project_id>
   LIGHTNING_STUDIO_ID=<studio_id>
   WAKE_PIN=<strong_pin>
   ```
3. Deploy via `cf` CLI and delete the temporary file right after:
   ```powershell
   cd wake-worker
   npm install
   try { cf deploy --secrets-file .secrets.tmp } finally { Remove-Item -Force .secrets.tmp -ErrorAction SilentlyContinue }
   ```
4. Seed your personal Lightning OAuth session once (auto-deletes local `login.json` afterward):
   ```powershell
   .\link-lightning.ps1 -WorkerUrl "https://aureon-studio-wake.aureonecom.workers.dev" -WakePin "<WAKE_PIN>"
   ```
