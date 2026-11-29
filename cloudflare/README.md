# 24/7 Auto-DM Cloudflare Worker (`aureon-autodm`)

Runs your Instagram Reel Auto-DM + rotated public comment-reply automation 24/7 on Cloudflare's **Free Plan** (no credit card required, works even when your local PC is turned off).

## Features
- **1-Minute Cron Poller + Real-Time Webhook:** Polls active published Reel rules in bounded round-robin batches (`<= 120` Meta API calls/hr) and accepts instant Meta `comments` webhook pushes (`POST /webhook` with `X-Hub-Signature-256` HMAC verification).
- **Zero-Idle-Write KV Persistence:** Keeps Reel rules, variations, rotated `"check your DM"` comment replies, and 8-day deduplication keys in **Workers KV** (`0` KV writes during idle minutes).
- **Meta App Review Endpoints Built In:** Serves `HTTP 200` `/privacy`, `/terms`, `/data-deletion`, and `/webhook` right from your `https://aureon-autodm.<subdomain>.workers.dev` domain.

## Deploy in 4 Commands

```powershell
cd cloudflare

# 1. Authenticate local cf CLI with your free Cloudflare account (opens browser)
npx cf auth login

# 2. Prepare git-ignored .secrets.json from your root .env token & secrets (already done if present)
npm run sync -- --prepare-secrets

# 3. Deploy Worker + secrets + auto-provisioned Workers KV namespace
npx cf deploy --secrets-file .secrets.json

# 4. Sync your live Reel rules & already-replied IDs from ../out/.auto-dm.json
npm run sync -- https://aureon-autodm.<your-subdomain>.workers.dev
```

Once deployed and synced, any rule edits saved in local Content Studio (`http://127.0.0.1:4173`) auto-sync to your live Worker whenever `CLOUDFLARE_WORKER_URL` and `CLOUDFLARE_WORKER_ADMIN_KEY` exist in root `.env`.
