# AUREON Product Radar — Phase 9 Operations Runbook

> Scope: self-hosted deployment, security hardening, backups, monitoring, 7-day unattended trial, and risk register for `product-research/`. Keep this system completely isolated from the root Content Studio app and from any Amazon seller or buyer accounts.

---

## 1. Architecture & Hosting Targets

Flow: **Allow-listed Telegram supplier channels (read-only)** → **OCR + price parser + local LLM** → **4-layer dedup** → **pre-filter** → **Apify provider adapter (`alfalfa` primary, `zaiqltd` secondary)** → **image/text matching** → **Decimal fees/profit/gates/score** → **daily `09:00 Asia/Kolkata` owner-only Telegram report + self-hosted dashboard**.

| Target | Specs / Notes | ARM64 Support |
| --- | --- | --- |
| **Oracle Always Free Ampere A1** (recommended) | `linux/arm64`, 4 OCPU / 24 GB RAM; free tier, no card-backed usage needed if staying inside Always Free shapes | `python:3.12-slim`, `node:22-slim`, `ollama/ollama`, `pgvector/pgvector:pg16` publish multi-arch manifests |
| **Always-on local PC / mini-server** | Linux or WSL2 Docker Engine, 8–16 GB RAM recommended for local Ollama | `linux/amd64` supported identically |

> Use a compact quantized Ollama model on CPU-only ARM64 (e.g., `llama3.2:3b` or `qwen2.5:7b-instruct-q4_K_M`).

---

## 2. Owner-Supplied Checklist (Required Before Live Launch)

### 2.1 `.env` Variables (`product-research/.env`, gitignored — NEVER commit)

Create from [`.env.example`](.env.example). One variable per line, no quotes unless required:

| Variable | Required? | Source / Format | Security Rule |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes (prod) | Supabase Free **Session pooler** or direct Postgres URI (`postgresql://...`) | Never log or print; redacted automatically |
| `SUPABASE_URL` | Optional | Supabase project URL (if using Supabase Storage thumbnails) | Public URL, still keep in `.env` |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional | Supabase Settings → API (`service_role` key) | Never expose to browser / `web` container |
| `TG_API_ID` | Yes (live ingest) | `my.telegram.org` API development tools (dedicated number) | Numeric ID |
| `TG_API_HASH` | Yes (live ingest) | `my.telegram.org` API development tools | Secret; never log |
| `TG_SESSION_PATH` | Yes (live ingest) | Path inside container, e.g. `/app/sessions/radar.session` | Host file **`chmod 600`**, never commit |
| `TG_BOT_TOKEN` | Yes (live report) | `@BotFather` dedicated bot token | Secret; never log |
| `OWNER_TELEGRAM_ID` | Yes (live report) | Positive integer Telegram user ID of owner | Bot strictly ignores all other IDs |
| `APIFY_TOKEN` | Yes (live scrape) | Single dedicated Free-plan Apify account token | **Sent in `Authorization: Bearer` header ONLY** (never `?token=`); rotate any key ever pasted in chat |
| `APIFY_PRIMARY_ACTOR` | Default set | `alfalfa/amazon-product-scraper` | Validated in Phase 0 |
| `APIFY_FALLBACK_ACTOR` | Default set | `zaiqltd/amazon-india-scraper` | Soft-blocked in Phase 0 (secondary only) |
| `MONTHLY_CREDIT_USD` | Default `5` | Monthly cap (`Decimal`); do not exceed Free `$5` credit | No multi-account bypass |
| `MAX_UNIT_COST` | Recommended | Max supplier unit cost in INR (e.g. `350`) | Pre-filters expensive items before scraping |
| `OLLAMA_HOST` | Default Compose | `http://ollama:11434` | Internal Docker network |
| `OLLAMA_TEXT_MODEL` | Yes (LLM extract) | Installed model tag (e.g. `llama3.2:3b`) | Local only; no training on supplier data |
| `GEMINI_API_KEY` | Optional | Leave blank unless opting into Gemini free tier | Content may be used by Google — disabled by default |
| `OWNER_EMAIL` | Optional | Owner contact label (redacted in logs) | Never printed in API responses |
| `PRODUCT_RADAR_PORT` | Default `4174` | Dashboard host port bound to `127.0.0.1` | Reach remotely via SSH tunnel only |
| `PRODUCT_RADAR_API_PORT` | Default `8000` | Worker FastAPI internal port | Never bind publicly without TLS + proxy |
| `PRODUCT_RADAR_AUTH_PASSWORD` | **Yes (dashboard)** | Strong random password (24+ chars) | Verified via SHA-256 + `hmac.compare_digest`; API fails closed (`503`) if blank outside `RADAR_DEV_NO_AUTH=1` |
| `PRODUCT_RADAR_SESSION_SECRET` | **Yes (dashboard)** | Random 32+ byte hex secret (`openssl rand -hex 32`) | Signs `HttpOnly; SameSite=Lax` cookies |

### 2.2 `config/rate_card.yaml` Fields Still Missing / Owner-Supplied

Every unverified fee or GST assumption stays `null` (producing `Unknown` profit, never `0` or guessed numbers). Copy once from Amazon.in Seller Central and verify GST with your CA:

- [ ] `effective_date` — date printed on Seller Central fee schedule PDF (`YYYY-MM-DD`; warns after 90 days)
- [ ] `source_url` — exact Seller Central URL copied from browser
- [ ] `fee_gst` — currently `0.18` (commented: confirm on rate card)
- [ ] `zero_referral_below` — currently `1000` (confirm eligibility per category)
- [ ] `zero_referral_categories` — exact eligible category keys (`[]` until filled)
- [ ] `referral_by_category` — flat or tiered decimal rates per category (`{}` until filled)
- [ ] `closing_by_price_band` — closing fee slabs matching **one** fulfillment channel (Easy Ship / FBA / Self-Ship) (`[]` until filled)
- [ ] `weight_handling` — weight-handling slabs (grams) for target zone (`[]` until filled)
- [ ] `pick_pack` — FBA Pick & Pack fee in INR (set to `0` explicitly only for Easy Ship / Self-Ship)
- [ ] `inbound_shipping_default` — supplier-to-prep freight per unit (INR) from invoices
- [ ] `packaging_default` — box/polybag/bubble/tape/label cost per unit (INR) from invoices
- [ ] `assumptions.ads_pct` — target Sponsored Products spend fraction of `P`
- [ ] `assumptions.return_rate` — expected return / RTO fraction
- [ ] `assumptions.loss_per_return` — average unrecovered INR loss per return
- [ ] `assumptions.gst_by_category` — HSN output GST fractions confirmed by your CA (never LLM-inferred)

---

## 3. Supabase Free Setup & RLS Verification

1. Create a **Supabase Free** project (500 MB DB, 1 GB file storage). **Caveat**: Supabase Free pauses automatically after **7 days of inactivity** — active worker heartbeats / daily queries keep it awake, or monitor via `ops/healthcheck.py`.
2. Apply [`supabase/migrations/0001_init.sql`](supabase/migrations/0001_init.sql) via the migration runner or SQL editor.
3. Verify `pgvector`, all **13 tables**, HNSW indexes, and **Row Level Security** enabled with **0 anonymous policies**:

```sql
-- Confirm all 13 tables exist and have RLS enabled
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- Confirm ZERO anonymous/permissive policies exist (expected: 0 rows)
SELECT tablename, policyname, roles, cmd
FROM pg_policies
WHERE schemaname = 'public';

-- Confirm HNSW vector indexes exist
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public' AND indexdef ILIKE '%hnsw%';
```

4. Keep full supplier images on VM disk (`./data/media`), never uploading raw archives to Supabase Free storage (1 GB cap).

---

## 4. Telegram Session (`chmod 600`) & Bot Setup

1. Use a **dedicated Telegram phone number** (separate from personal or business accounts).
2. Create the user session once interactively inside a private shell, store at `./sessions/radar.session`, and lock down permissions immediately:

```sh
chmod 700 ./sessions
chmod 600 ./sessions/radar.session
ls -la ./sessions/radar.session   # must show -rw-------
```

3. Keep ingestion strictly **read-only** on allow-listed channels (zero sends, joins, member scrapes, or read receipts). Obtain each supplier's permission where possible.
4. Create a dedicated Bot via `@BotFather`, put `TG_BOT_TOKEN` and your numeric `OWNER_TELEGRAM_ID` in `.env`, send `/start` once from the owner account, and confirm a non-owner account gets **zero** reply and **zero** callback response.

---

## 5. Docker Compose Deployment

From `product-research/`:

```sh
# Pull images and start worker, web (bound 127.0.0.1:4174), and ollama
docker compose up -d --build

# Pull your selected compact Ollama model (ARM64-friendly example)
docker compose exec ollama ollama pull llama3.2:3b

# Optional local Postgres profile (instead of Supabase Free)
docker compose --profile postgres up -d

# Check container health and non-root UID
docker compose ps
docker compose exec worker id   # must be uid=1000(radar)
```

Verify containers restart cleanly on failure (`restart: unless-stopped`, `no-new-privileges:true`, `cap_drop: ALL`).

---

## 6. Dashboard Access & Root App (`4173`) Mount Option

### 6.1 Recommended: SSH Tunnel to `127.0.0.1:4174`

The dashboard container binds strictly to **`127.0.0.1:4174`** (never `0.0.0.0` publicly). Open an SSH tunnel from your laptop:

```sh
ssh -N -L 4174:127.0.0.1:4174 <user>@<vm-host>
```

Then browse to `http://127.0.0.1:4174` and sign in with `PRODUCT_RADAR_AUTH_PASSWORD`. Cookies are `HttpOnly; SameSite=Lax` (plus `Secure` when served behind HTTPS terminating proxies sending `X-Forwarded-Proto: https`).

### 6.2 Optional: Mounting Under Existing Lightning App (Port `4173`) `/product-research`

If you later want to reach Product Radar under the existing Content Studio app on port `4173` at `/product-research`:

- Do **not** merge databases, `.env` secrets, or Apify accounts between the two apps.
- Place a localhost reverse proxy (e.g., Caddy/Nginx) or explicit Next.js/proxy route forwarding `/product-research/*` → `http://127.0.0.1:4174` and `/api/product-research/*` → `http://127.0.0.1:8000` with `X-Forwarded-Proto` preserved.
- Keep `PRODUCT_RADAR_AUTH_PASSWORD` enforced independently on `/api/product-research/*` (fail-closed) and set `RADAR_CORS_ORIGINS` only to the exact origin if cross-port fetches are used (same-origin proxying requires no CORS wildcard).

---

## 7. Encrypted Backups (`ops/backup.sh`) & Restore Test Drill

### 7.1 Nightly Backup Cron

Choose **one** encryption method (preferred: `age` public key so no decryption key lives on the VM):

- `BACKUP_AGE_RECIPIENT=age1...` (preferred — asymmetric public key only)
- `BACKUP_GPG_PASSPHRASE=...` (passed via fd 3, never argv)
- `BACKUP_PASSPHRASE=...` (`openssl enc -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE`)

Optional off-VM upload: set `BACKUP_RCLONE_REMOTE=remote:bucket/aureon-radar` or `BACKUP_UPLOAD_CMD=/path/to/upload.sh`.

```cron
# Example root/radar crontab (02:30 IST / 21:00 UTC nightly)
0 21 * * * set -a; . /opt/product-research/.env.backup; set +a; /opt/product-research/ops/backup.sh >> /var/log/radar-backup.log 2>&1
```

Validate safely before scheduling:

```sh
DRY_RUN=1 DATABASE_URL="postgresql://dummy" BACKUP_AGE_RECIPIENT="age1..." ./ops/backup.sh
```

`ops/backup.sh` uses `umask 077`, refuses to run if `DATABASE_URL` or encryption keys are missing, never prints DSNs/passphrases, uploads off-VM if configured, and prunes archives older than `BACKUP_RETENTION_DAYS` (default `30`).

### 7.2 Restore Test Steps (Run Before Go-Live & Monthly)

Never trust untested backups. Restore to a **disposable** scratch Postgres container:

```sh
# 1. Decrypt archive (pick matching mode)
age -d -i /offline-safe/backup-key.txt backups/radar_YYYYMMDDTHHMMSSZ.sql.gz.age | gunzip > /tmp/restore.sql
# Or openssl:
# openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in backups/radar_*.sql.gz.enc | gunzip > /tmp/restore.sql

# 2. Spin up disposable pgvector Postgres
docker run --rm -d --name radar-restore-test -e POSTGRES_PASSWORD=tmp_test -p 127.0.0.1:55432:5432 pgvector/pgvector:pg16
sleep 3

# 3. Restore and verify row counts + RLS
psql "postgresql://postgres:tmp_test@127.0.0.1:55432/postgres" -v ON_ERROR_STOP=1 -f /tmp/restore.sql
psql "postgresql://postgres:tmp_test@127.0.0.1:55432/postgres" -c "SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY 1;"
psql "postgresql://postgres:tmp_test@127.0.0.1:55432/postgres" -c "SELECT count(*) FROM products; SELECT count(*) FROM offers; SELECT count(*) FROM scrape_runs;"

# 4. Clean up plaintext dump and scratch container immediately
rm -f /tmp/restore.sql
docker stop radar-restore-test
```

---

## 8. Healthcheck & Alert Thresholds

Run standalone via cron or uptime monitor:

```sh
python3 ops/healthcheck.py --max-heartbeat-age-seconds 1800 --max-dead-jobs 0 --fail-on-circuit-open
```

Exit codes: `0` healthy, `1` unhealthy (DB unreachable, heartbeat missing/stale, dead jobs, or open circuit breaker), `2` config error. Never prints `DATABASE_URL` or passwords.

| Alert Code | Trigger | Default Severity | Cooldown |
| --- | --- | --- | --- |
| `ingestion_stopped` | No new ingest for `> 180 min` (suppressed when `paused=true`) | `warning` | 6 hours |
| `dead_jobs` | Queue has `> 0` jobs in `dead` status | `critical` | 6 hours |
| `circuit_breaker_open` | Primary scraper failed **3× consecutively** | `critical` | 6 hours |
| `credit_80pct` | Monthly Apify spend `>= 80%` (`warning`) or `>= 95%` (`critical`) | `warning` / `critical` | 6 hours |
| `rate_card_stale` | `rate_card.yaml` `effective_date` older than `90` days | `warning` | 6 hours |

Resolved alerts clear their cooldown key so a future recurrence notifies immediately.

---

## 9. Pre-Go-Live Calibration Bars & 7-Day Unattended Trial Checklist

### 9.1 Calibration Bars (`CLAUDE.md` §13)

Re-run evaluators on **100 real supplier posts / 100 labelled pairs / 50 real products** (synthetic golden sets pass today, real supplier posts must still be labelled):

- [ ] Price extraction precision **≥ 98%** with **0** invented numeric values
- [ ] Dedup auto-merge precision **≥ 99%**
- [ ] Exact-match precision **≥ 90%** (and `unsure` never recommended)
- [ ] Full offline test suite passes: `ruff check` + `pytest`

### 9.2 7-Day Unattended Trial Checklist

- [ ] **Day 1**: Verify Telegram session `chmod 600`, `last_message_id` advancing, OCR/LLM latency acceptable, `ops/healthcheck.py` exit `0`.
- [ ] **Day 2**: Confirm `09:00 Asia/Kolkata` Telegram report delivered **once**; restart worker container and confirm **no resend**.
- [ ] **Day 3**: Test owner inline buttons (`Approve`, `Reject`, `Watch`, `Re-research`) + confirm a **non-owner account is silently ignored**.
- [ ] **Day 4**: Verify dashboard at `380 px` mobile width through SSH tunnel; confirm supplier text with `<script>`/`<img>` renders strictly as plain text.
- [ ] **Day 5**: Check Apify billing ledger vs actual Apify dashboard (`~$0.0176`/product on `alfalfa`); confirm cache prevents duplicate scrapes.
- [ ] **Day 6**: Verify nightly `ops/backup.sh` archive created, uploaded off-VM, and run **one full restore test**.
- [ ] **Day 7**: Audit dead jobs (`0`), circuit breaker (`closed`), Supabase DB size (`< 500 MB`), disk usage for `./data/media`, and confirm zero unredacted secrets in logs.

---

## 10. Exact Remaining Risks & Mitigations

| Risk | Status / Evidence | Mitigation |
| --- | --- | --- |
| **Amazon ToS / anti-scraping risk** | Scraping violates Amazon usage conditions | Keep scrapers strictly isolated from seller/buyer accounts, logins, and cookies; read via provider adapter only |
| **Telegram ToS / content-licensing risk** | Telegram restricts automated collection & AI use | Dedicated phone number, allow-listed supplier channels only, obtain supplier consent where possible, read-only client, never train models |
| **`zaiqltd` fallback soft-blocked** | Phase 0 live test: `SUCCEEDED` (`exitCode: 0`) but **0 rows** — Amazon error pages; INR & `boughtPastMonth` unverified | Adapter rejects `SUCCEEDED` + `0` rows as `ProviderError`; keep experimental/secondary only until re-tested or alternate adapter added |
| **Unverified live Amazon fees & GST** | `config/rate_card.yaml` leaves owner fees/assumptions `null` | Worker shows `Unknown` profit (never guesses `0`); owner must copy Seller Central PDF values and confirm HSN GST |
| **Single Apify Free `$5/mo` cap** | Verified `alfalfa` cost `~$0.0176`/product → **`~284` products/mo** (plus minor storage drift) | Strict dedup, pre-filter, 7d/14d cache, daily budget guard, waiting queue; never create extra free accounts |
| **No input tax credit assumption** | Formula assumes no GST ITC (`P/(1+g) - fees - C - ads - returns`) | Have a qualified CA confirm ITC eligibility and HSN slabs before sourcing real inventory |
| **Community actor breakage / repricing** | `alfalfa` & `zaiqltd` are third-party Apify actors | Circuit breaker opens on 3 failures; spend settled by re-polling `GET /v2/actor-runs/{id}`; alerts notify owner |
| **Supabase Free 7-day idle pause & 500 MB cap** | Free tier pauses after 1 week idle | Daily traffic + heartbeat keeps alive; images kept on VM disk; nightly off-VM encrypted backups |
| **Synthetic golden sets ≠ real posts** | Phase 3/4/5 synthetic sets pass 100%, unseen Gujarati/Hindi slang may differ | Label real posts from Week 1 to meet §13 pass bars |
| **Phase 0 plaintext Apify key rotation** | Flagged in `PHASE0_STATUS.md` | Rotate any Apify key previously pasted in chat and update `.env` locally only |

---

## 11. Incident Playbook

- **Circuit breaker open**: Check `/system` (redacted error) and Apify actor status page. Do not mark failed runs as "no competition". Only reset/unpause after confirming `alfalfa` returns valid INR rows.
- **`FloodWaitError`**: Telethon wrapper automatically sleeps `seconds` — do not restart repeatedly in a loop (worsens wait duration).
- **Dead jobs > 0**: Inspect `jobs.last_error` in `/system` (redacted). Fix root cause (e.g., Ollama down, malformed image), then requeue safely with the existing `dedupe_key`.
- **Budget ≥ 80% / exhausted**: Radar holds excess items in waiting state automatically (reported as `Waiting N`). Raise `MAX_UNIT_COST` tightness or pause low-priority channels; never add a second free Apify account.
- **Disk filling (`./data/media`)**: Prune orphaned media older than retention window only after confirming DB references and backups.
- **Secret leaked**: Rotate immediately (Apify, BotFather token, Supabase service key, `PRODUCT_RADAR_AUTH_PASSWORD`, `PRODUCT_RADAR_SESSION_SECRET`), restart containers, and verify `ops/backup.sh` and logs stay redacted.
