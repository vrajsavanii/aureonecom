# AUREON Product Radar — Phase 0 Status

## Current Status: COMPLETE (`alfalfa` validated; `zaiqltd` soft-blocked returning 0 rows — INR & `boughtPastMonth` unverified for `zaiqltd`)

Live Phase 0 actor runs completed on `2026-12-24` using the dedicated Apify account configured in `product-research/.env`.

- **`alfalfa/amazon-product-scraper`** (`yXsjBfM1dQOkdtlwy`, build `0.0.30`): **VALIDATED** — returned `90` `amazon.in` search listings (all INR, `35/90` with `monthlyPurchaseVolume`) and `3` complete ASIN detail records (2 in-stock INR with `100+ bought in past month`, 1 out-of-stock with `null` price/badge).
- **`zaiqltd/amazon-india-scraper`** (`x37XcvyrTwW78flna`, build `0.1.5`): **SOFT-BLOCKED (`0` rows)** — exited `SUCCEEDED` (`exitCode: 0`), but KVS `SUMMARY` reported Amazon error pages on every input tried. Live INR prices, `boughtPastMonth`, and sponsored-filtering behavior remain **unverified** for `zaiqltd`.
- **Total Phase 0 run spend**: **`$0.02909`** (`$0.02904` `alfalfa` + `$0.00005` `zaiqltd`, well within the `$0.10`/actor cap).

## Account & Budget Summary

| Field | Value |
| --- | --- |
| Account label | `savanivraj2007` (dedicated Product Radar Free account; credentials in gitignored `product-research/.env`, never stored here) |
| Plan / limit | Apify `FREE`, `$5.00` monthly credit (`dataRetentionDays: 7`) |
| Billing cycle | `2026-12-15` → `2027-01-14` |
| Pre-Phase-0 baseline | `0` current-cycle runs (10 older runs from `2026-11-01`/`11-03` from `shu8hvrXbJbY3Eb9W`); daily usage `2026-12-15`–`12-23` summed to `$0.00006047` |
| Phase 0 run spend | **`$0.02909`** (`PAID_ACTORS_PER_EVENT`: `$0.02904` `alfalfa` + `$0.00005` `zaiqltd`; cap `$0.10`/actor, `$0.20` combined) |
| Total monthly usage | **`$0.029204`** (`currentMonthlyUsageUsd: 0.02920371`; daily sum `$0.02921549` including live storage drift) |
| Remaining credit | **`$4.9708`** |

> Superseded pre-run block: An earlier read-only check on the shared Content Studio account hit `$5.100363 / $5.00` (cycle `2026-11-28` → `2026-12-27`, driven by YouTube/TikTok scrapers and lingering KVS storage). Switching Product Radar to the dedicated `savanivraj2007` account unblocked Phase 0 with zero changes to the root Content Studio app.

## Live Phase 0 Runs (`2026-12-24`, Bearer auth only, 0 retries)

| Run ID | Actor (ID) | Build | Status | Duration | Cap | Items | `usageTotalUsd` | `chargedEventCounts` |
| --- | --- | --- | --- | --- | --- | ---: | ---: | --- |
| `8SMdDbpG3S6mgWDXZ` | `alfalfa/amazon-product-scraper` (`yXsjBfM1dQOkdtlwy`) | `0.0.30` | `SUCCEEDED` (`exitCode: 0`) | `5s` (`02:49:37.021Z` → `02:49:43.053Z`) | `$0.05` | `90` | `$0.0252` (`0.025199999999999997`) | `{"apify-default-dataset-item": 90, "product-details": 0}` |
| `siFgzn8iUAJOgulmb` | `alfalfa/amazon-product-scraper` (`yXsjBfM1dQOkdtlwy`) | `0.0.30` | `SUCCEEDED` (`exitCode: 0`) | `12s` (`02:49:43.719Z` → `02:49:56.915Z`) | `$0.05` | `3` | `$0.00384` | `{"apify-default-dataset-item": 3, "product-details": 3}` |
| `HwOKgLwGTHJ61kNov` | `zaiqltd/amazon-india-scraper` (`x37XcvyrTwW78flna`) | `0.1.5` | `SUCCEEDED` (`exitCode: 0`, soft-blocked) | `25.7s` (`02:49:39.847Z` → `02:50:05.503Z`) | `$0.10` | `0` | `$0.00005` (`5e-05`) | `{"search-result": 0, "product": 0, "browser-page": 0, "apify-actor-start": 1}` |

- **`alfalfa` subtotal**: `$0.02904` (≤ `$0.10` cap). Note: initial `waitForFinish` returned `0` usage; settled charges above were captured by re-polling `GET /v2/actor-runs/{id}`.
- **`zaiqltd` subtotal**: `$0.00005` (≤ `$0.10` cap). `statusMessage`: `"Done: 0 rows. Notes per input: key-value store record SUMMARY."` `browser-page` did not fire (`0` events); `stoppedAtSpendingLimit: false`; `trafficKb: 0`.
- **Combined subtotal**: `$0.02909` (≤ `$0.20`).
- **Free-plan behavior**: `alfalfa` ran cleanly on the Free plan with no sub-`$5` cap encountered (`30/30` items returned per keyword across 3 keywords). `zaiqltd` was soft-blocked by Amazon error pages rather than a spending/plan limit.

## Field, Badge, INR & Sponsored Verification Matrix

| Target | Items | Inputs Used | Output Keys | INR Price | Monthly-Bought Badge | Sponsored |
| --- | ---: | --- | --- | --- | --- | --- |
| `alfalfa` search | `90` (30/query, 90 unique ASINs, `page: 1`, 100% `amazon.in` URLs) | `keywords`, `domain` (`"amazon.in"`), `maxItems` (`30`), `scrapeDetails` (`false`), `includeSponsored` (`false`) | `22` (`price`, `listPrice`, `monthlyPurchaseVolume`, `badges`, `isSponsored`, …) | `90/90` INR (`₹58`–`₹6034`; `listPrice` `89/90` INR) | `monthlyPurchaseVolume` **`35/90`**: fidget `18/30`, robot `9/30`, cutter `8/30` (`50+`–`800+ bought in past month`); `badges` `13/90` | `0/90` true (`90/90` false) |
| `alfalfa` ASINs | `3` (all `detailsComplete: true`) | `asins`, `domain` (`"amazon.in"`), `scrapeDetails` (`true`), `includeSponsored` (`false`) | `36` (adds `attributes`, `bestsellerRanks`, `categories`, `inStock`, `productPageReviews`, `seller`, …) | `2/3` INR (`B0HQ1BM77L` `₹179`/`₹399`, `B0HPGZCSYD` `₹349`/`₹1000`); `B0HM9MTP19` `null` (OOS) | `2/3` (`100+ bought in past month` each, matching Dec 12–13 caches); `B0HM9MTP19` `null` (OOS, `"Currently unavailable."`; was `₹169` in stock Dec 13) | `isSponsored` key absent |
| `zaiqltd` combined | `0` (`[]`) | `searches`, `products`, `maxResultsPerSearch` (`1`), `sponsored` (`false`) | `0` (KVS `SUMMARY` HTTP `200`, `stoppedAtSpendingLimit: false`, `trafficKb: 0`) | Unverified (`0` rows) | Unverified (`0` rows) | Unverified (`0` rows) |

### Exact Observed `alfalfa` Output Keys

- **Search (22)**: `asin`, `badges`, `bestSellerText`, `coupon`, `delivery`, `domain`, `input`, `isAmazonChoice`, `isBestSeller`, `isSponsored`, `listPrice`, `monthlyPurchaseVolume`, `page`, `position`, `price`, `reviewsCount`, `scrapedAt`, `stars`, `thumbnailImage`, `title`, `unitPrice`, `url`
- **ASINs (36)**: `asin`, `attributes`, `bestsellerRanks`, `brand`, `breadCrumbs`, `categories`, `condition`, `coupon`, `delivery`, `detailsComplete`, `discountPercent`, `domain`, `features`, `galleryThumbnails`, `highResolutionImages`, `inStock`, `inStockText`, `input`, `isAmazonChoice`, `isBestSeller`, `listPrice`, `locationText`, `monthlyPurchaseVolume`, `price`, `productOverview`, `productPageReviews`, `reviewsCount`, `scrapedAt`, `seller`, `shipsFrom`, `stars`, `starsBreakdown`, `thumbnailImage`, `title`, `url`, `videosCount`
- **Price object shape**: `{currency: "INR", value: number}` (or `null` when out of stock).
- **Actor echo**: `alfalfa` echoes the query string or ASIN in output field `input`.

### `zaiqltd` KVS `SUMMARY` Error Notes

All 4 entries returned `rows: 0`, `charged: {}`, `trafficKb: 0`:
- Each of the 3 searches (`transforming robot car toy`, `gift wrapping paper cutter`, `keyboard fidget keychain`): `"Amazon showed a error page to every address tried. Nothing was charged."`
- `products 1-3` (`www.amazon.in/dp/B0HPGZCSYD and 2 more`): `"Amazon showed a error page to every address tried. Products not read were not charged."`

## Saved Sanitised Fixtures

All 6 fixtures under `product-research/fixtures/phase0/` are verified valid JSON, UTF-8 without BOM, LF-only, with 0 token/secret/unredacted PII leaks:

| Path | Size | Notes |
| --- | ---: | --- |
| `product-research/fixtures/phase0/alfalfa_search.json` | `70,251` B | `2,117` lines, `90` search items (30/keyword) |
| `product-research/fixtures/phase0/alfalfa_asins.json` | `19,130` B | `506` lines, `3` ASIN detail items; 2 embedded Legal Metrology email addresses in `B0HPGZCSYD` `attributes` (`Importer Contact Information` and `Packer Contact Information`) redacted to `[REDACTED_EMAIL]` |
| `product-research/fixtures/phase0/alfalfa_run_meta.json` | `18,295` B | `651` lines; run metadata, keys, billing, and redaction metadata |
| `product-research/fixtures/phase0/zaiqltd_combined.json` | `3` B | Empty array `[]` (`0` items returned) |
| `product-research/fixtures/phase0/zaiqltd_summary.json` | `1,216` B | KVS `SUMMARY` record (HTTP `200`) showing per-input error-page notes |
| `product-research/fixtures/phase0/zaiqltd_run_meta.json` | `1,857` B | Run metadata, billing, and schema audit (`"userId"` appears only as a key-name string in `runDataTopLevelKeysPresent`, no value) |

## Design & Budget Updates Required Before Phase 1 / Phase 5

1. **`alfalfa` `maxItems` is per-keyword**: `maxItems: 30` × `3` keywords returned `90` items (`$0.0252`). Budget guards must multiply `keywords.length × maxItems` (or batch 1 keyword per run) before computing `maxTotalChargeUsd`.
2. **`zaiqltd` soft-failed with `SUCCEEDED` (`exitCode: 0`)**: KVS `SUMMARY` showed Amazon served error pages to every address tried (only `$0.00005` actor-start fee billed; `browser-page` did not fire). Keep `zaiqltd` secondary/experimental only, and never treat `status === "SUCCEEDED"` as success without verifying `itemCount > 0` and checking `SUMMARY` (plus INR prices and required fields per `CLAUDE.md` Section 8). Live INR and `boughtPastMonth` output for `zaiqltd` remain unverified.
3. **Re-poll `GET /v2/actor-runs/{id}` to settle charges**: The initial `waitForFinish` response reported `0` usage before re-polling settled the true billed charges. The Phase 1/5 spend ledger must re-poll `GET /v2/actor-runs/{id}` after run completion before recording spend or updating budget headroom.
4. **Normalize polymorphic `attributes` and OOS `null` values**: `alfalfa` returned `attributes` as a 32-element array on `B0HPGZCSYD` vs `{}` on `B0HQ1BM77L` and `B0HM9MTP19`, and returned `null` for `price` and `monthlyPurchaseVolume` when `inStock: false` (`B0HM9MTP19`). Normalize both `attributes` shapes in the adapter and never fabricate zero sales for `null` badges (`NOT_SHOWN`).
5. **Redact Legal Metrology emails before persisting/logging**: `alfalfa` ASIN detail records can contain seller/importer/packer contact emails inside `attributes` (`Importer Contact Information`, `Packer Contact Information`). Scrub/redact emails to `[REDACTED_EMAIL]` before saving fixtures, storing raw payloads, or writing logs.

## Real Unit Economics (Verified vs `CLAUDE.md` Section 3)

`alfalfa` bills **both** `apify-default-dataset-item` (`$0.00028`) **and** `product-details` (`$0.001`) on ASIN detail runs:

- **Observed search item cost**: `$0.00028` / item (`90 × $0.00028 = $0.0252`)
- **Observed ASIN detail cost**: `$0.00128` / item (`3 × $0.00028 + 3 × $0.001 = $0.00384`)
- **Projected per-product cost** (40 search items from 2 searches × 20 + 5 ASIN detail calls):
  - Search: `40 × $0.00028 = $0.0112`
  - Details: `5 × $0.00128 = $0.0064`
  - Total: **`~$0.0176` / product** (vs Prompt Bible `CLAUDE.md` Section 3 estimate of **`$0.0162`**, `+$0.0014` / `+8.6%`)
- **Monthly throughput on `$5.00` Free credit**: **`~284` products / month** (vs Prompt Bible's `~300`), or standalone `~17,800` search items or `~3,900` ASIN details, before minor storage overhead.
- **`zaiqltd` unit economics**: Unchanged pricing tier (`$0.004`/search, `$0.03`/product, `$0.08`/browser-page, `$0.00005` start, `$0.10` min charge floor), but unusable as a primary fallback until soft-blocking behavior is re-tested or another provider adapter is added.

## Security & Operational Reminders

- **Rotate plaintext Apify keys pasted in chat** immediately and update `product-research/.env` locally only.
- **Keep strictly 1 dedicated Apify account** for Product Radar — never rotate across multiple free accounts to bypass monthly limits (`CLAUDE.md` Section 1).
- Authenticate exclusively via `Authorization: Bearer` header (never `?token=` query params) and never share Amazon seller/buyer logins or cookies with any scraper.

## Isolation Verification ("Build nothing else")

- `git status --short` shows only `?? product-research/` (zero modifications to root Content Studio files).
- `git check-ignore -v .env` confirms `.env` is ignored via `.gitignore:13:.env` (covering `product-research/.env`).
- Directory contents: only `product-research/.env`, `product-research/CLAUDE.md`, `product-research/PHASE0_STATUS.md`, and `product-research/fixtures/phase0/*.json` — zero application code, Dockerfiles, migrations, or `package.json` created.

## Test Inputs & Cached Reference (`out/scrape/`, Read-Only)

Selected 1-per-category across the 3 distinct top-level categories in `out/scrape/` (existing Content Studio caches, not Phase 0 actor outputs):

| ASIN | Search Query | Category | Dec 12–13 Cached Price (List) | Dec 12–13 Cached Badge | Phase 0 `alfalfa` Result (Dec 24) |
| --- | --- | --- | --- | --- | --- |
| `B0HPGZCSYD` | `transforming robot car toy` | `Toys & Games > Toy Vehicles > Cars & Race Cars` | `₹349` (`₹1000`) | `100+ bought in past month` | `₹349` (`₹1000`), `100+ bought in past month` |
| `B0HQ1BM77L` | `gift wrapping paper cutter` | `Home & Kitchen > Craft Materials > Gift Wrapping Supplies > Gift Wrap Papers` | `₹179` (`₹399`) | `100+ bought in past month` | `₹179` (`₹399`), `100+ bought in past month` |
| `B0HM9MTP19` | `keyboard fidget keychain` | `Bags, Wallets and Luggage > Travel Accessories > Keyrings & Keychains` | `₹169` (`₹999`) | `null` | `null` price/badge (`inStock: false`, `"Currently unavailable."`) |

## Phase 0 Deliverables Checklist

Per `product-research/CLAUDE.md` Section 14 (Phase 0):

- [x] Run `alfalfa/amazon-product-scraper` on the 3 `amazon.in` searches + 3 ASINs with max charge `$0.10` (`$0.05` search + `$0.05` ASINs = `$0.02904` actual)
- [x] Run `zaiqltd/amazon-india-scraper` on the 3 `amazon.in` searches + 3 ASINs with max charge `$0.10` (`$0.00005` actual; soft-blocked returning `0` rows)
- [x] Save sanitised raw actor outputs as fixtures under `product-research/fixtures/phase0/` (no tokens, cookies, or unredacted emails)
- [x] Record exact verified input field names for both actors
- [x] Record exact observed output fields for `alfalfa` (`22` search / `36` ASIN keys) and note `0` rows for `zaiqltd`
- [x] Verify `bought in past month` badge on `amazon.in` (`alfalfa` validated: `35/90` search, `2/3` ASINs; `zaiqltd` unverified due to `0` rows)
- [x] Verify INR prices on `amazon.in` (`alfalfa` validated: `90/90` search, `2/3` in-stock ASINs; `zaiqltd` unverified due to `0` rows)
- [x] Record real USD cost per run and per item/result, and reconcile against `CLAUDE.md` Section 3 (`~$0.0176` vs `$0.0162`/product)
- [x] Verify Free-plan execution behavior (`alfalfa` ran without sub-`$5` cap; `zaiqltd` soft-blocked with `stoppedAtSpendingLimit: false`)
- [x] Document all 5 design/budget adjustments needed before Phase 1/5
