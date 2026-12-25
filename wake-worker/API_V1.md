# Aureon Content Studio — Unified Mobile Control API (`v1`)

Drop-in `/api/v1/*` contract matching `lavari-wake` so one minimal mobile control app can manage both automations identically.

- **Live Base URL:** `https://aureon-studio-wake.aureon-ecom.workers.dev/api/v1`
- **Automation ID:** `aureon-studio` *(aliases accepted: `aureon`, `aureon-content-studio`, `ecom`)*
- **Auth Header (either one, constant-time verified against `HUB_API_KEY`):**
  - `Authorization: Bearer <HUB_API_KEY>`
  - `X-Hub-Api-Key: <HUB_API_KEY>`
  - Missing/invalid returns **`401 Unauthorized`**.
- **CORS:** All `/api/v1/*` routes allow `GET, POST, OPTIONS`, `Access-Control-Allow-Origin: *`, headers `Authorization, Content-Type, X-Hub-Api-Key`, `Cache-Control: no-store`. `OPTIONS` returns **`204`**.
- **Retention:** Rolling **last 7 days (IST, UTC+5:30)** auto-deleted from Durable Object SQLite (`v1_alerts`, `v1_reports`). Status and analytics snapshots are cached in SQLite so read endpoints respond instantly when Lightning Studio is sleeping.

## Required Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/hub` | Single boot payload: `server`, `automations[]`, `totals`, latest 30 `alerts` |
| `GET` | `/api/v1/status` | Fast polling (2–3s while active): `appReady`, `studioState`, `startupPercentage`, `nextSlotLabel`, `jobs` |
| `GET` | `/api/v1/reports?days=7&app=all\|aureon-studio&sync=0\|1` | Rolling 1–7 day (IST) execution/publish reports |
| `GET` | `/api/v1/analytics?days=7&app=all\|aureon-studio&sync=0\|1` | Real Meta Graph API 7-day analytics (`totals`, `daily[]`, `topPosts[]`, `byAutomation[]`) for `@aureonvendor` |
| `GET` | `/api/v1/alerts?limit=50&app=all\|<source>` | Unified chronological alerts feed (7-day auto-delete) |
| `POST` | `/api/v1/alerts/ingest` | Ingest `{ source, kind, title, body, url?, yt_url?, ig_url?, send_push? }` and trigger Web Push |
| `POST` | `/api/v1/automations/aureon-studio/toggle` | `{ "enabled": true \| false }` |
| `POST` | `/api/v1/automations/aureon-studio/settings` | Save optional overrides (`dailyPrepIst`, `maxReelsPerSlot`, `maxCarouselsPerSlot`, `allowPartial`, `pendingAsins`, `enabled`) |
| `POST` | `/api/v1/automations/aureon-studio/post-now` *(or `/run-now`)* | Wake Lightning if sleeping and trigger 1 slot (`{ slotId?, allowPartial? }`) |
| `POST` | `/api/v1/server/wake` | Wake Lightning Studio (`cpu-4`) |
| `GET` | `/api/v1/push/vapid-key` | Return ES256 VAPID public key |
| `POST` | `/api/v1/push/subscribe` | Save browser/PWA Web Push subscription |
| `POST` | `/api/v1/push/test` | Send test Web Push notification |

## Extra Aureon Actions

| Method | Path | Body / Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/automations/aureon-studio/queue` | Queue `{ asins: [...], accountsText? }` for tomorrow without posting now |
| `POST` | `/api/v1/automations/aureon-studio/clear-queue` | Clear pending ASINs and queued Pixii accounts |
| `POST` | `/api/v1/server/reset` | Wipe rolling reports, alerts, history & queues while keeping Lightning OAuth, VAPID keys & push subs |

## Central Alert Forwarding (`lavari-wake`)
When the Worker secret `CENTRAL_HUB_KEY` is configured (no key is hardcoded), every Aureon alert/post/limit event also fires a non-blocking `POST` to:
- `CENTRAL_HUB_URL` (default: `https://lavari-wake.aureonecom.workers.dev/api/v1/alerts/ingest`)
- Header: `Authorization: Bearer <CENTRAL_HUB_KEY>`
- Body: `{ "source": "aureon-studio", "kind": "posted|error|limit|info", "title", "body", "url", "ig_url", "send_push": true }`

## Existing Secrets Used (Never Committed)
- `HUB_API_KEY` — Bearer / `X-Hub-Api-Key` secret for `/api/v1/*` (falls back to `WAKE_PIN` only if `HUB_API_KEY` is unset)
- `META_ACCESS_TOKEN` — live Instagram Graph API analytics (works even while Lightning sleeps)
- `CENTRAL_HUB_KEY` — optional secret to forward alerts to `lavari-wake`
