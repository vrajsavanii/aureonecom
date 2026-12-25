# Aureon Unified Hub API (`hub-v1`)

Single REST API endpoint for wiring **Aureon Content Studio** (Cloudflare Worker + Lightning AI) into your own separate mobile app.

- **Base URL:** `https://aureon-studio-wake.aureon-ecom.workers.dev/api/hub`
- **Auth (pick any one header):**
  - `Authorization: Bearer <HUB_API_KEY>` *(recommended for your separate app)*
  - `X-Hub-Key: <HUB_API_KEY>`
  - `X-Wake-Pin: 1306` *(also works for quick testing)*
- **CORS:** Enabled (`OPTIONS` → `204`, works from React Native, Flutter, Expo, or web apps).
- **Retention:** `alerts`, `reports`, and `schedule.history` keep **only the last 7 days** and auto-delete older entries inside the Worker's SQLite Durable Object.

## Endpoints

| Method | Path | What It Returns |
| --- | --- | --- |
| `GET` | `/api/hub` *(or `/api/hub/summary`)* | **One-call dashboard snapshot:** `automation`, `studio` (awake/sleeping/phase), `schedule` (3 peak IST slots + 9 PM IST prompt + queue + 7-day history), `analytics` (all connected IG pages, 15-min cache), `alerts` (last 7 days), `reports` (last 7 days), `notifications` (push device count + webhook status). |
| `GET` | `/api/hub/analytics` | IG insights across all pages (`followers`, `follows`, `mediaCount`, `reachDay`, `profileViewsDay`, `accountsEngagedDay`). Add `?refresh=1` to bypass the 15-min cache. |
| `GET` | `/api/hub/alerts?since=<ms>&limit=50` | Real-time incremental alerts feed (pass `cursorTs` from previous response as `since`). Auto-pruned to 7 days. |
| `GET` | `/api/hub/reports` | Last 7 days of daily IST reports (`reportDateIst`, `slotsRun`, `published`, `failed`, `prepReminders`, `alertsCount`, `links`, `analyticsTotals`). |
| `POST` | `/api/hub/action` | Execute any control action (see table below). |

## Control Actions (`POST /api/hub/action`)

```json
{ "action": "wake" }
{ "action": "toggle", "enabled": true }
{ "action": "run_now", "slotId": "evening", "allowPartial": false }
{ "action": "queue", "asins": ["B0HPGZCSYD", "B0HQ1BM77L"], "accountsText": "" }
{ "action": "restock", "accountsText": "u1@domain.com:pass", "asinsText": "B0HPGZCSYD", "postPartialNow": false }
{ "action": "clear_queue" }
{ "action": "reset" }
{ "action": "test_alert" }
{ "action": "refresh_analytics" }
{ "action": "set_webhook", "url": "https://your-app-backend/hooks/hub", "secret": "optional-shared-secret" }
```

## Real-Time Push to Your Separate App
- **Option 1 — Webhook Push (instant):** Call `POST /api/hub/action` with `set_webhook`. Every `alert` (including the 9:00 PM IST ASIN prompt and low-Pixii alerts) and `slot_finished` event immediately POSTs JSON to your webhook with header `x-hub-secret`.
- **Option 2 — Incremental Poll:** Call `GET /api/hub/alerts?since=<cursorTs>` while the app is open.
- **Option 3 — Native Web Push:** Reuse `GET /api/push/vapid-key` and `POST /api/push/subscribe`.

## Reusing This Contract for Lavari, Rankbot & Future Automations
Add the exact same 5 routes (`/api/hub`, `/analytics`, `/alerts`, `/reports`, `/action`) returning `schemaVersion: "hub-v1"` on each future Worker (`lavari-wake`, `rankbot-wake`, etc.). Your mobile app just stores a list of `{ name, baseUrl, apiKey }` entries — zero app rebuilds when you add new automations.
