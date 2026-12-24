AUREON Product Radar: Prompt Bible
Flow: Telegram supplier posts → AI extraction → duplicate check → Amazon.in data through scraper API providers → matching → demand, competition, profit → ranked report on Telegram + Next.js dashboard.
No SP-API and no official Amazon APIs. Free tiers and open-source tools only. Fully automatic: the owner only reads results and decides what to source.
How to use: put this file in an empty repository as CLAUDE.md, then paste the phase prompts from section 14 one at a time.
1. Rules for the coding agent
Never fabricate data. Missing means null, shown as "Unknown".
Every extracted value carries evidence (source substring). Every market value carries provider and scraped_at.
Get Amazon data only through the provider adapter. Never pass Amazon seller or buyer logins or cookies to any scraper.
Never spend past the budget guard. Never create extra accounts to get around free limits.
Never add a paid service or card-backed billing without written approval.
Never train models on Telegram or Amazon data.
Never commit secrets or Telegram session files.
Money uses Decimal / numeric. All jobs are idempotent.
Verify every library, actor input and output against current docs or a real test run before coding against it.
One phase at a time, with tests run and results shown.
2. Verified facts (checked 24 December 2026)
Fact
Source type
Apify Free plan gives $5 of usage a month, no card, no rollover
Third-party reports
alfalfa/amazon-product-scraper: supports amazon.in; Free plan $0.28 per 1,000 listing results, $1.00 per 1,000 product details; documents monthlyPurchaseVolume
[Actor page](https://apify.com/alfalfa/amazon-product-scraper)
zaiqltd/amazon-india-scraper: amazon.in only; $0.004 per search result, $0.03 per product page; returns boughtPastMonth
[Actor page](https://apify.com/zaiqltd/amazon-india-scraper)
Some actors cap Free-plan use far below $5
[Example](https://apify.com/cheapapi/amazon-product-scraper)
Zero referral fee under ₹1,000 in 1,800+ categories since 16 March 2026; closing and shipping fees still apply
[Amazon India](https://sell.amazon.in/seller-blog/reduce-your-amazon-selling-costs--complete-guide-to-seller-fee-change-2026)
Telegram terms restrict automated collection and AI use of platform data
[Licensing terms](https://telegram.org/tos/content-licensing)
Supabase Free: 500 MB database, 1 GB files, pauses after a week idle
[Pricing](https://supabase.com/pricing)
Not yet verified (Phase 0 tests these): the alfalfa actor actually returns the demand badge for amazon.in; exact input field names; that it runs fully on the Free plan; current closing and weight-handling fees.
Accepted risks: scraping goes against Amazon's usage conditions, and automated Telegram processing may breach Telegram's terms. Keep scrapers separate from the seller account, use a dedicated Telegram number, read only chosen supplier channels, and get each supplier's OK where possible. Actors are community-run and can break or change price.
3. Scraping budget (the main constraint)
Assumption: per new product, 2 searches × 20 listing results, then details for the best 5.
Provider
Cost per product
Products per $5
alfalfa (primary)
40 × $0.00028 + 5 × $0.001 = $0.0162
about 300 a month (10 a day)
zaiqltd (fallback)
40 × $0.004 + 5 × $0.03 = $0.31
about 16 a month
So the system must spend carefully:
Deduplicate before scraping.
Pre-filter: skip posts with no clear price, cost above MAX_UNIT_COST, or a blocked category.
Cache each normalised query for 7 days and each ASIN's details for 14 days.
Fetch details only for candidates that pass the image match and a preliminary margin check.
daily_budget = (monthly_credit - spent) / days_left. Set a maximum charge on every run.
When the budget is gone, jobs wait in priority order. The report says how many are waiting.
Use the fallback only when the primary fails, never to stretch volume.
4. Architecture
flowchart LR T[Telegram channels] --> I[Ingest] I --> E[OCR + local LLM] E --> D[Dedup] D --> F[Pre-filter] F --> P[Provider adapter] P --> M[Image + attribute match] M --> S[Fees, profit, score] S --> R[Telegram report] S --> W[Dashboard]
Layer
Choice
Worker
Python 3.12, asyncio, Telethon, Pydantic, httpx, apify-client, APScheduler
Queue
Postgres FOR UPDATE SKIP LOCKED
Database
Supabase Free + pgvector
OCR
Tesseract eng+hin+guj
Text extraction
Ollama (OLLAMA_TEXT_MODEL); optional Gemini free tier (content may be used by Google)
Embeddings
google/siglip-base-patch16-224 (images), intfloat/multilingual-e5-small (text)
Web
Next.js, TypeScript, Tailwind, shadcn/ui; colour #7F77DD
Deploy
Docker Compose on an Oracle Always Free VM or an always-on PC
The dashboard is self-hosted because Vercel Hobby is for non-commercial use.
apps/worker/src/radar/{ingest,extract,dedup,providers,match,profit,score,report,jobs}/ apps/web/ supabase/migrations/ golden/ config/rate_card.yaml
5. Telegram ingestion
Telethon (maintained on Codeberg; pin the version) with a user session for allow-listed channels only.
Read only: never send, join, scrape members or mark as read.
Store (channel_id, message_id), text, images, post time, edits. Group albums by grouped_id with a short debounce.
On restart, continue from last_message_id. Obey FloodWaitError.seconds.
Treat post text as untrusted data: the model gets no tools and its output must match a schema.
6. Extraction
OCR each image, pre-parse prices (₹, Rs, /-, rate, MOQ, Hindi and Gujarati forms), then ask the model for:
{"is_product": true, "title": {"value": "...", "evidence": "..."}, "price": {"value": 85, "unit": "per_piece", "evidence": "Rs 85/pc"}, "moq": {"value": null, "evidence": null}, "attributes": {"material": null, "size": null, "pack_qty": null, "weight_g": null}, "search_queries": ["english query", "hinglish query"]}
Non-null attributes also need evidence. A number not present in its evidence becomes null. Several conflicting prices: do not guess; hold the post and list it in the report.
7. Duplicates, history, re-evaluation
Layer
Test
1
Same message or file SHA-256: skip
2
pHash Hamming distance ≤ 6
3
Image cosine ≥ 0.95
4
Text cosine ≥ 0.92
Conflicting pack size, capacity, dimensions or material means a different product. Merge automatically when two layers agree. With only one, keep it separate, reuse any cached search, and flag "possible duplicate". Thresholds are starting values; calibrate on 100 labelled pairs.
History is permanent. Research again only if: supplier cost moves ≥ 10%; research is over 30 days old and score was ≥ 60; or the owner asks. Duplicates still record the new price.
8. Provider adapter
class AmazonProvider(Protocol): async def search(self, query: str, limit: int, max_usd: Decimal) -> list[Listing]: ... async def details(self, asins: list[str], max_usd: Decimal) -> list[Detail]: ...
Listing: asin, title, price, currency, rating, review_count, bought_past_month_min, badge_text, sponsored, image_url, position, url, provider, scraped_at. Detail adds: brand, category_path, bsr, dimensions, weight, seller.
Map each actor's fields into these models:
alfalfa: keywords, asins, domain: "amazon.in", maxItems, scrapeDetails; sponsored results off. ASIN runs are billed with details.
zaiqltd: searches, products, maxResultsPerSearch.
Other providers (ScraperAPI, Scrapingdog and similar) may be added as adapters after checking their free tiers.
Parse "3K+ bought in past month" → 3000, keeping the raw text. Demand status is SHOWN, NOT_SHOWN or NOT_CHECKED. NOT_SHOWN never means zero sales.
Reject a run as failed (not as "no competition") if it returns nothing unexpectedly, prices are not INR, or required fields are missing across all rows. Three failures in a row opens a circuit breaker and alerts the owner.
9. Matching
Merge results from both queries; drop sponsored and repeated ASINs.
Embed candidate thumbnails locally; compare image and title; check attributes.
exact: image ≥ 0.90, text ≥ 0.85, no conflict. similar: image ≥ 0.80, no category conflict. unsure: signals disagree. Else different.
Market price = median price of exact matches, else of similar, labelled as such.
unsure items are never recommended. A match is market evidence, not permission to sell on that listing.
10. Profit and score
Without SP-API, fees come from config/rate_card.yaml, copied by the owner once from the Seller Central rate card and dated:
effective_date: null source_url: null fee_gst: 0.18 # confirm on the rate card zero_referral_below: 1000 zero_referral_categories: [] referral_by_category: {} closing_by_price_band: [] weight_handling: [] pick_pack: null assumptions: {ads_pct: null, return_rate: null, loss_per_return: null, gst_by_category: {}}
A needed value that is null makes profit Unknown. Warn when the card is over 90 days old. Never infer GST or fees with the LLM.
C = supplier price × pack_qty + inbound shipping + packaging fees = (referral + closing + weight_handling + pick_pack) × (1 + fee_gst) net = P/(1+g) - fees - C - ads_pct×P - return_rate×loss_per_return margin = net/P roi = net/C
This assumes no input tax credit; a CA should confirm it.
Test fixture (made up): P=499, g=0.18, referral=0, closing=26, weight=65, pick_pack=0, fee_gst=0.18, C=150, ads=0.10, returns=0.05, loss=60 → net 112.60, margin 22.6%, ROI 75.1%.
Gates: reject if margin < 20% or net < ₹60 (configurable). Flag brand or copy risk (ip_review) and toys, electricals, cosmetics, food contact, medical, liquids, batteries or sharp items (compliance_review).
Score part
Points
Rule
Margin
30
0 at 20%, full at 45%
Demand
35
best badge among exact/similar: 50+ 15, 100+ 22, 300+ 27, 500+ 31, 1K+ 35; none 0
Competition
25
10 for low median reviews, 8 for few close matches, 7 for few strong brands
Data quality
10
extraction confidence and match strength
Define competition cut-offs in settings. Show data completeness beside the score. It is a ranking aid, not a sales forecast.
11. Report and dashboard
Daily 09:00 Asia/Kolkata, owner only:
AUREON Radar | <date> New N | Duplicates N | Scraped N | Waiting N | Credit left $X 1. <title> Score 78 Cost ₹C | Market ₹P (exact) | Net ₹X (M%) Demand: 100+ bought in past month (ASIN, scraped <date>) Competition: n close matches, median n reviews Flags: ... [Amazon link] [Approve] [Reject] [Watch] [Re-research] Held: unclear price n, possible duplicate n
Top 5; if none qualify, say so. Never resend after a restart.
Dashboard routes: / overview, /opportunities, /products/[id] (supplier posts, price history, matches, calculation, runs), /held, /channels, /settings (rate card, thresholds, budget, pause), /system (jobs, errors, spend). Single allow-listed login, mobile first, supplier text rendered as plain text.
12. Database
create extension if not exists vector; create table channels (id uuid primary key default gen_random_uuid(), tg_chat_id bigint unique not null, name text, active boolean default true, consent_note text, last_message_id bigint default 0); create table messages (id uuid primary key default gen_random_uuid(), channel_id uuid not null references channels, message_id bigint not null, grouped_id bigint, posted_at timestamptz not null, edited_at timestamptz, text text, status text not null default 'new', unique (channel_id, message_id)); create table media (id uuid primary key default gen_random_uuid(), message_ref uuid not null references messages on delete cascade, sha256 text not null, phash bit(64), path text not null, ocr_text text, embedding vector(768), unique (message_ref, sha256)); create table products (id uuid primary key default gen_random_uuid(), title text not null, attributes jsonb default '{}', text_embedding vector(384), status text not null default 'new', next_review_at timestamptz, created_at timestamptz default now()); create table offers (id uuid primary key default gen_random_uuid(), product_id uuid references products, message_ref uuid not null references messages, price numeric(12,2), unit text, moq int, extraction jsonb not null, observed_at timestamptz not null); create table research_runs (id uuid primary key default gen_random_uuid(), product_id uuid not null references products, trigger text not null, status text not null, scoring_version text not null, created_at timestamptz default now()); create table scrape_runs (id uuid primary key default gen_random_uuid(), provider text not null, kind text not null, cache_key text not null, external_run_id text, status text not null, cost_usd numeric(10,6), result jsonb, created_at timestamptz default now()); create table matches (id uuid primary key default gen_random_uuid(), run_id uuid not null references research_runs, asin text not null, listing jsonb not null, detail jsonb, image_sim numeric(5,4), text_sim numeric(5,4), verdict text not null, unique (run_id, asin)); create table estimates (id uuid primary key default gen_random_uuid(), run_id uuid not null references research_runs, inputs jsonb not null, outputs jsonb not null, score numeric(5,2), flags text[] default '{}'); create table decisions (id uuid primary key default gen_random_uuid(), product_id uuid not null references products, decision text not null, created_at timestamptz default now()); create table jobs (id bigserial primary key, kind text not null, payload jsonb not null, dedupe_key text unique, priority int default 0, status text not null default 'queued', attempts int default 0, run_after timestamptz default now(), locked_at timestamptz, last_error text); create table reports (report_date date primary key, body jsonb not null, sent_at timestamptz); create table settings (key text primary key, value jsonb not null); create index on jobs (status, priority desc, run_after); create index on scrape_runs (cache_key, created_at desc); create index on media using hnsw (embedding vector_cosine_ops); create index on products using hnsw (text_embedding vector_cosine_ops);
Enable row level security on all tables with no anonymous policies. Keep images on the VM disk, only small thumbnails in Supabase.
13. Security, deployment, testing
DATABASE_URL= SUPABASE_URL= SUPABASE_SERVICE_ROLE_KEY= TG_API_ID= TG_API_HASH= TG_SESSION_PATH= TG_BOT_TOKEN= OWNER_TELEGRAM_ID= APIFY_TOKEN= APIFY_PRIMARY_ACTOR=alfalfa/amazon-product-scraper APIFY_FALLBACK_ACTOR=zaiqltd/amazon-india-scraper MONTHLY_CREDIT_USD=5 MAX_UNIT_COST= OLLAMA_HOST= OLLAMA_TEXT_MODEL= GEMINI_API_KEY= OWNER_EMAIL=
(One variable per line in the real .env.)
Session file mode 600; redact tokens from logs (send the Apify token in a header, not the URL); non-root containers; dashboard on localhost, reached by SSH tunnel; bot ignores non-owners.
Services worker, web, ollama with healthchecks and restart policy. Check ARM support.
Nightly encrypted pg_dump off the VM. Heartbeat and alerts for stopped ingestion, dead jobs, scraper breakage, 80% credit used.
Tests use recorded fixtures, never live scraping in CI.
Pass bars: price precision ≥ 98% with zero invented values (100 posts); auto-merge precision ≥ 99% (100 pairs); exact-match precision ≥ 90% (50 products).
Must test: re-run creates no duplicate or second charge; budget never exceeded; scraper failure never reads as zero competition; null fee gives Unknown; profit fixture matches.
14. Build phases (paste one at a time)
Phase 0
Read CLAUDE.md. Run alfalfa and zaiqltd on 3 amazon.in searches and 3 ASINs with a maximum charge of $0.10 per actor. Save sanitised outputs as fixtures. Report input names, fields present, whether the bought-in-past-month badge appears, prices in INR, and real cost. Tell me if the design or budget needs to change. Build nothing else.
Phase 1
Build repo layout, Docker Compose, config, migrations, job queue with retries and priority, redacted logging and CI. Show that two workers never take the same job.
Phase 2
Build Telegram ingestion (section 5) with albums, edits and restart catch-up. Test that restart loses and duplicates nothing.
Phase 3
Build OCR, price parser, Ollama extraction and evidence validator (section 6). Create a golden-set evaluator and report accuracy and seconds per post.
Phase 4
Build deduplication, history and re-evaluation (section 7) with a threshold calibration script.
Phase 5
Build the provider adapter, cache, budget guard, circuit breaker and matcher (sections 3, 8, 9) from the Phase 0 fixtures.
Phase 6
Build the rate card loader, profit, gates and score (section 10) as pure functions with table tests. List every rate card value I still need to fill.
Phase 7
Build the owner-only bot, daily report and buttons (section 11).
Phase 8
Build the dashboard (section 11) and verify it at 380 px width.
Phase 9
Deploy, add backups and alerts, run all tests and a 7-day unattended trial. Deliver a runbook and remaining risks.
Resume prompt
Read CLAUDE.md and the git log, run tests, state the current phase and what is incomplete, then continue only that phase.
