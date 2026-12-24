"""Apify adapter for alfalfa/amazon-product-scraper (amazon.in primary).

Built strictly from verified Phase 0 fixtures:
- product-research/fixtures/phase0/alfalfa_search.json (90 INR rows)
- product-research/fixtures/phase0/alfalfa_asins.json (3 detail rows, incl. OOS)
- product-research/fixtures/phase0/alfalfa_run_meta.json (billing & schema)
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx

from radar.logging_utils import get_logger, redact_string
from radar.providers.models import (
    BudgetExceededError,
    DemandStatus,
    Detail,
    Listing,
    ProviderError,
    ScrapeOutcome,
    parse_bought_past_month,
    redact_emails,
    redact_payload_emails,
)

__all__ = [
    "ALFALFA_ACTOR_SLUG",
    "ALFALFA_DETAIL_ADDON_USD",
    "ALFALFA_DETAIL_TOTAL_USD",
    "ALFALFA_PROVIDER_NAME",
    "ALFALFA_SEARCH_ITEM_USD",
    "AlfalfaProvider",
    "estimate_details_cost",
    "estimate_search_cost",
    "normalize_attributes",
]

ALFALFA_PROVIDER_NAME = "alfalfa/amazon-product-scraper"
ALFALFA_ACTOR_SLUG = "alfalfa~amazon-product-scraper"
ALFALFA_BASE_URL = "https://api.apify.com"
ALFALFA_SEARCH_ITEM_USD = Decimal("0.00028")
ALFALFA_DETAIL_ADDON_USD = Decimal("0.001")
ALFALFA_DETAIL_TOTAL_USD = ALFALFA_SEARCH_ITEM_USD + ALFALFA_DETAIL_ADDON_USD

_TERMINAL_STATUSES = frozenset({"SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"})
_ZERO = Decimal("0")
_DIMENSIONS_KEYS = (
    "item dimensions",
    "product dimensions",
    "dimensions",
    "package dimensions",
)
_WEIGHT_KEYS = (
    "item weight",
    "weight",
    "package weight",
)

logger = get_logger(__name__)


def _format_usd_param(value: Decimal) -> str:
    text = format(value.normalize(), "f")
    return "0" if text in {"-0", ""} else text


def _to_decimal(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return parsed if parsed.is_finite() else None


def _parse_iso_datetime(value: Any) -> datetime:
    if isinstance(value, str) and value.strip():
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = f"{normalized[:-1]}+00:00"
        try:
            dt = datetime.fromisoformat(normalized)
            return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
        except ValueError:
            pass
    return datetime.now(UTC)


def _extract_price(raw_price: Any) -> tuple[Decimal | None, str | None, bool]:
    """Return ``(value, currency, has_price_payload)``."""
    if raw_price is None:
        return (None, None, False)
    if isinstance(raw_price, Mapping):
        amount = _to_decimal(raw_price.get("value"))
        currency_raw = raw_price.get("currency")
        currency = str(currency_raw).strip().upper() if currency_raw else None
        if amount is None and currency is None:
            return (None, None, False)
        return (amount, currency, True)
    amount = _to_decimal(raw_price)
    if amount is None:
        return (None, None, False)
    return (amount, None, True)


def normalize_attributes(raw_attributes: Any) -> dict[str, str]:
    """Normalize polymorphic ``attributes`` and redact embedded emails.

    Phase 0 observed ``attributes`` as:
    - a 32-element ``list[{"key": ..., "value": ...}]`` on ``B0HPGZCSYD``
    - ``{}`` or absent on ``B0HQ1BM77L`` / ``B0HM9MTP19``
    """
    normalized: dict[str, str] = {}
    if raw_attributes is None:
        return normalized
    if isinstance(raw_attributes, Mapping):
        for key, value in raw_attributes.items():
            clean_key = redact_emails(str(key).strip())
            if not clean_key or value is None:
                continue
            normalized[clean_key] = redact_emails(str(value).strip())
        return normalized
    if isinstance(raw_attributes, list):
        for entry in raw_attributes:
            if not isinstance(entry, Mapping):
                continue
            raw_key = entry.get("key") or entry.get("name")
            raw_val = entry.get("value")
            if raw_key is None or raw_val is None:
                continue
            clean_key = redact_emails(str(raw_key).strip())
            if not clean_key:
                continue
            normalized[clean_key] = redact_emails(str(raw_val).strip())
        return normalized
    return normalized


def _lookup_attr(attrs: Mapping[str, str], keys: tuple[str, ...]) -> str | None:
    lowered = {k.casefold(): v for k, v in attrs.items()}
    for key in keys:
        if lowered.get(key):
            return lowered[key]
    return None


def estimate_search_cost(keywords: Sequence[str], max_items_per_keyword: int) -> Decimal:
    """Estimate maximum ``alfalfa`` search cost (``maxItems`` is per-keyword)."""
    if not keywords:
        raise ValueError("keywords must be non-empty")
    if isinstance(max_items_per_keyword, bool) or max_items_per_keyword < 1:
        raise ValueError("max_items_per_keyword must be >= 1")
    return Decimal(len(keywords)) * Decimal(max_items_per_keyword) * ALFALFA_SEARCH_ITEM_USD


def estimate_details_cost(asins: Sequence[str]) -> Decimal:
    """Estimate maximum ``alfalfa`` ASIN details cost (item + product-details)."""
    if not asins:
        raise ValueError("asins must be non-empty")
    return Decimal(len(asins)) * ALFALFA_DETAIL_TOTAL_USD


def _extract_run_data(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        raise ProviderError("Invalid Apify run payload (expected JSON object)")
    data = payload.get("data")
    if isinstance(data, Mapping):
        return dict(data)
    return dict(payload)


def _validate_rows(
    raw_items: Any,
    *,
    provider: str,
    run_id: str,
    cost_usd: Decimal,
) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list) or len(raw_items) == 0:
        raise ProviderError(
            f"{provider} returned an unexpected empty dataset (run={run_id})",
            provider=provider,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    dict_rows = [dict(row) for row in raw_items if isinstance(row, Mapping)]
    if not dict_rows:
        raise ProviderError(
            f"{provider} returned no valid row objects (run={run_id})",
            provider=provider,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    valid_identity_rows = 0
    priced_rows = 0
    inr_priced_rows = 0
    for row in dict_rows:
        asin = row.get("asin")
        title = row.get("title")
        if isinstance(asin, str) and asin.strip() and isinstance(title, str) and title.strip():
            valid_identity_rows += 1
        _amount, currency, has_price = _extract_price(row.get("price"))
        if has_price:
            priced_rows += 1
            if currency == "INR":
                inr_priced_rows += 1

    if valid_identity_rows == 0:
        raise ProviderError(
            f"{provider} rows missing required fields (asin, title) across all rows (run={run_id})",
            provider=provider,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    if priced_rows > 0 and inr_priced_rows == 0:
        raise ProviderError(
            f"{provider} returned non-INR prices across all priced rows (run={run_id})",
            provider=provider,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    return dict_rows


def _map_listing(row: Mapping[str, Any], *, provider: str, fallback_scraped_at: datetime) -> Listing:
    asin = str(row.get("asin") or "").strip().upper()
    title = redact_emails(str(row.get("title") or "").strip())
    price_val, currency, _has_price = _extract_price(row.get("price"))
    list_price_val, _list_currency, _has_list = _extract_price(row.get("listPrice"))
    bought_min, badge_text = parse_bought_past_month(row.get("monthlyPurchaseVolume"))
    demand_status = DemandStatus.SHOWN if bought_min is not None else DemandStatus.NOT_SHOWN
    badges_raw = row.get("badges")
    badges = [redact_emails(str(b)) for b in badges_raw] if isinstance(badges_raw, list) else []
    stars_raw = row.get("stars")
    rating = float(stars_raw) if isinstance(stars_raw, (int, float)) and not isinstance(stars_raw, bool) else None
    reviews_raw = row.get("reviewsCount")
    review_count = (
        int(reviews_raw) if isinstance(reviews_raw, int) and not isinstance(reviews_raw, bool) else None
    )
    position_raw = row.get("position")
    position = (
        int(position_raw) if isinstance(position_raw, int) and not isinstance(position_raw, bool) else None
    )
    page_raw = row.get("page")
    page = int(page_raw) if isinstance(page_raw, int) and not isinstance(page_raw, bool) else None
    in_stock = row.get("inStock") if isinstance(row.get("inStock"), bool) else None
    scraped_at = _parse_iso_datetime(row.get("scrapedAt")) if row.get("scrapedAt") else fallback_scraped_at

    return Listing(
        asin=asin,
        title=title,
        price=price_val,
        currency=currency,
        list_price=list_price_val,
        rating=rating,
        review_count=review_count,
        bought_past_month_min=bought_min,
        badge_text=badge_text,
        demand_status=demand_status,
        badges=badges,
        sponsored=bool(row.get("isSponsored", False)),
        image_url=str(row["thumbnailImage"]) if row.get("thumbnailImage") else None,
        position=position,
        page=page,
        url=str(row["url"]) if row.get("url") else None,
        query_input=str(row["input"]) if row.get("input") else None,
        in_stock=in_stock,
        is_amazon_choice=bool(row.get("isAmazonChoice", False)),
        is_best_seller=bool(row.get("isBestSeller", False)),
        provider=provider,
        scraped_at=scraped_at,
    )


def _map_detail(row: Mapping[str, Any], *, provider: str, fallback_scraped_at: datetime) -> Detail:
    base = _map_listing(row, provider=provider, fallback_scraped_at=fallback_scraped_at)
    attrs = normalize_attributes(row.get("attributes"))
    overview = normalize_attributes(row.get("productOverview"))
    # Merge productOverview values only when absent from attributes so primary metadata wins.
    merged_lookup = {**overview, **attrs}
    dimensions = _lookup_attr(merged_lookup, _DIMENSIONS_KEYS)
    weight = _lookup_attr(merged_lookup, _WEIGHT_KEYS)

    categories_raw = row.get("categories")
    categories = (
        [redact_emails(str(c).strip()) for c in categories_raw if str(c).strip()]
        if isinstance(categories_raw, list)
        else []
    )
    bread_crumbs = row.get("breadCrumbs")
    category_path = (
        redact_emails(bread_crumbs.strip())
        if isinstance(bread_crumbs, str) and bread_crumbs.strip()
        else (" > ".join(categories) if categories else None)
    )
    bsr_raw = row.get("bestsellerRanks")
    bsr = redact_payload_emails(bsr_raw) if isinstance(bsr_raw, list) else []
    seller_raw = row.get("seller")
    seller: dict[str, Any] | str | None = (
        redact_payload_emails(seller_raw) if isinstance(seller_raw, (dict, str)) else None
    )

    return Detail(
        **base.model_dump(),
        brand=redact_emails(str(row["brand"]).strip()) if row.get("brand") else None,
        category_path=category_path,
        categories=categories,
        bsr=bsr,
        dimensions=dimensions,
        weight=weight,
        seller=seller,
        ships_from=redact_emails(str(row["shipsFrom"]).strip()) if row.get("shipsFrom") else None,
        in_stock_text=redact_emails(str(row["inStockText"]).strip()) if row.get("inStockText") else None,
        details_complete=row.get("detailsComplete") if isinstance(row.get("detailsComplete"), bool) else None,
        attributes=attrs,
    )


class AlfalfaProvider:
    """Async Apify REST adapter for ``alfalfa/amazon-product-scraper``."""

    name = ALFALFA_PROVIDER_NAME
    min_charge_usd = _ZERO

    def __init__(
        self,
        token: str,
        *,
        actor_slug: str = ALFALFA_ACTOR_SLUG,
        base_url: str = ALFALFA_BASE_URL,
        domain: str = "amazon.in",
        wait_for_finish_s: int = 60,
        poll_attempts: int = 5,
        poll_interval_s: float = 0.5,
        timeout_s: float = 90.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not token or not token.strip():
            raise ValueError("APIFY_TOKEN must be non-empty for AlfalfaProvider")
        self._token = token.strip()
        self.actor_slug = actor_slug.replace("/", "~")
        self.base_url = base_url.rstrip("/")
        self.domain = domain
        self.wait_for_finish_s = wait_for_finish_s
        self.poll_attempts = max(1, poll_attempts)
        self.poll_interval_s = max(0.0, poll_interval_s)
        self.timeout_s = timeout_s
        self._client = client

    def _auth_headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

    def _client_ctx(self) -> httpx.AsyncClient:
        if self._client is not None:
            return self._client
        return httpx.AsyncClient(timeout=self.timeout_s)

    async def _poll_settled_run(
        self,
        client: httpx.AsyncClient,
        initial_run: dict[str, Any],
    ) -> dict[str, Any]:
        run_data = initial_run
        run_id = str(run_data.get("id") or "")
        if not run_id:
            raise ProviderError(
                f"{self.name} run response missing run id",
                provider=self.name,
            )

        url = f"{self.base_url}/v2/actor-runs/{run_id}"
        for attempt in range(self.poll_attempts):
            status = str(run_data.get("status") or "").upper()
            usage = _to_decimal(run_data.get("usageTotalUsd"))
            # Initial waitForFinish can report usageTotalUsd == 0 before billing settles.
            if status in _TERMINAL_STATUSES and status != "SUCCEEDED":
                return run_data
            if status == "SUCCEEDED" and usage is not None and usage > _ZERO:
                return run_data
            if attempt > 0 and self.poll_interval_s > 0:
                await asyncio.sleep(self.poll_interval_s)
            response = await client.get(url, headers=self._auth_headers())
            if response.status_code >= 400:
                raise ProviderError(
                    f"{self.name} run poll failed (HTTP {response.status_code}): "
                    f"{redact_string(response.text[:200])}",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=usage,
                )
            run_data = _extract_run_data(response.json())
        return run_data

    async def _run_actor(
        self,
        actor_input: dict[str, Any],
        effective_cap: Decimal,
    ) -> tuple[dict[str, Any], list[Any], Decimal, str]:
        cap_param = _format_usd_param(effective_cap)
        run_url = f"{self.base_url}/v2/acts/{self.actor_slug}/runs"
        params = {
            "maxTotalChargeUsd": cap_param,
            "waitForFinish": str(self.wait_for_finish_s),
        }
        owns_client = self._client is None
        client = self._client_ctx()
        try:
            response = await client.post(
                run_url,
                params=params,
                headers=self._auth_headers(),
                json=actor_input,
            )
            if response.status_code >= 400:
                raise ProviderError(
                    f"{self.name} actor launch failed (HTTP {response.status_code}): "
                    f"{redact_string(response.text[:200])}",
                    provider=self.name,
                )
            initial_run = _extract_run_data(response.json())
            settled_run = await self._poll_settled_run(client, initial_run)
            run_id = str(settled_run.get("id") or "")
            status = str(settled_run.get("status") or "").upper()
            cost_usd = _to_decimal(settled_run.get("usageTotalUsd")) or _ZERO
            if status != "SUCCEEDED":
                raise ProviderError(
                    f"{self.name} run ended with status={status} (run={run_id})",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=cost_usd,
                )
            dataset_id = str(settled_run.get("defaultDatasetId") or "")
            if not dataset_id:
                raise ProviderError(
                    f"{self.name} run missing defaultDatasetId (run={run_id})",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=cost_usd,
                )
            items_url = f"{self.base_url}/v2/datasets/{dataset_id}/items"
            items_resp = await client.get(
                items_url,
                params={"format": "json", "clean": "true"},
                headers=self._auth_headers(),
            )
            if items_resp.status_code >= 400:
                raise ProviderError(
                    f"{self.name} dataset fetch failed (HTTP {items_resp.status_code}): "
                    f"{redact_string(items_resp.text[:200])}",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=cost_usd,
                )
            raw_items = items_resp.json()
            return (settled_run, raw_items, cost_usd, run_id)
        except (httpx.HTTPError, ValueError) as exc:
            raise ProviderError(
                f"{self.name} HTTP/JSON failure: {redact_string(str(exc))}",
                provider=self.name,
            ) from exc
        finally:
            if owns_client:
                await client.aclose()

    def _compute_search_cap(
        self,
        keywords: Sequence[str],
        max_items_per_keyword: int,
        max_usd: Decimal,
    ) -> Decimal:
        if max_usd <= _ZERO:
            raise BudgetExceededError("max_usd must be positive")
        estimated = estimate_search_cost(keywords, max_items_per_keyword)
        if estimated > max_usd:
            raise BudgetExceededError(
                f"{self.name} estimated search cost ${estimated} "
                f"({len(keywords)} keywords x {max_items_per_keyword} maxItems x "
                f"${ALFALFA_SEARCH_ITEM_USD}) exceeds cap ${max_usd}"
            )
        return estimated

    def _compute_details_cap(self, asins: Sequence[str], max_usd: Decimal) -> Decimal:
        if max_usd <= _ZERO:
            raise BudgetExceededError("max_usd must be positive")
        estimated = estimate_details_cost(asins)
        if estimated > max_usd:
            raise BudgetExceededError(
                f"{self.name} estimated details cost ${estimated} "
                f"({len(asins)} asins x ${ALFALFA_DETAIL_TOTAL_USD}) exceeds cap ${max_usd}"
            )
        return estimated

    async def search_keywords(
        self,
        keywords: list[str],
        max_items_per_keyword: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]:
        """Run a multi-keyword search charging ``len(keywords) * maxItems * $0.00028``."""
        clean_keywords = [kw.strip() for kw in keywords if kw and kw.strip()]
        effective_cap = self._compute_search_cap(clean_keywords, max_items_per_keyword, max_usd)
        actor_input = {
            "keywords": clean_keywords,
            "domain": self.domain,
            "maxItems": max_items_per_keyword,
            "scrapeDetails": False,
            "includeSponsored": False,
        }
        logger.debug(
            "Launching alfalfa search run",
            extra={
                "keyword_count": len(clean_keywords),
                "max_items_per_keyword": max_items_per_keyword,
                "effective_cap_usd": _format_usd_param(effective_cap),
            },
        )
        settled_run, raw_items, cost_usd, run_id = await self._run_actor(actor_input, effective_cap)
        dict_rows = _validate_rows(
            raw_items,
            provider=self.name,
            run_id=run_id,
            cost_usd=cost_usd,
        )
        scraped_at = _parse_iso_datetime(settled_run.get("finishedAt"))
        listings = [
            _map_listing(row, provider=self.name, fallback_scraped_at=scraped_at)
            for row in dict_rows
            if isinstance(row.get("asin"), str)
            and row["asin"].strip()
            and isinstance(row.get("title"), str)
            and row["title"].strip()
        ]
        outcome = ScrapeOutcome(
            provider=self.name,
            scraped_at=scraped_at,
            cost_usd=cost_usd,
            external_run_id=run_id,
            raw_count=len(raw_items),
        )
        return (listings, outcome)

    async def search(
        self,
        query: str,
        limit: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]:
        """Run a single-keyword search conforming to ``AmazonProvider``."""
        return await self.search_keywords([query], limit, max_usd)

    async def details(
        self,
        asins: list[str],
        max_usd: Decimal,
    ) -> tuple[list[Detail], ScrapeOutcome]:
        """Fetch product details for ASINs (billed item + product-details per ASIN)."""
        clean_asins = list(
            dict.fromkeys(asin.strip().upper() for asin in asins if asin and asin.strip())
        )
        effective_cap = self._compute_details_cap(clean_asins, max_usd)
        actor_input = {
            "asins": clean_asins,
            "domain": self.domain,
            "scrapeDetails": True,
            "includeSponsored": False,
        }
        settled_run, raw_items, cost_usd, run_id = await self._run_actor(actor_input, effective_cap)
        dict_rows = _validate_rows(
            raw_items,
            provider=self.name,
            run_id=run_id,
            cost_usd=cost_usd,
        )
        scraped_at = _parse_iso_datetime(settled_run.get("finishedAt"))
        details = [
            _map_detail(row, provider=self.name, fallback_scraped_at=scraped_at)
            for row in dict_rows
            if isinstance(row.get("asin"), str)
            and row["asin"].strip()
            and isinstance(row.get("title"), str)
            and row["title"].strip()
        ]
        outcome = ScrapeOutcome(
            provider=self.name,
            scraped_at=scraped_at,
            cost_usd=cost_usd,
            external_run_id=run_id,
            raw_count=len(raw_items),
        )
        return (details, outcome)
