"""Experimental fallback adapter for zaiqltd/amazon-india-scraper.

Phase 0 observed ``zaiqltd`` exiting ``SUCCEEDED`` (``exitCode: 0``) while KVS
``SUMMARY`` reported Amazon error pages and ``0`` rows returned (``$0.00005``
actor-start fee). This adapter strictly inspects KVS ``SUMMARY`` and raises
``ProviderError`` on ``itemCount == 0`` or error-page notes so soft-blocks never
read as "no competition".
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx

from radar.logging_utils import get_logger, redact_string
from radar.providers.alfalfa import normalize_attributes
from radar.providers.models import (
    BudgetExceededError,
    DemandStatus,
    Detail,
    Listing,
    ProviderError,
    ScrapeOutcome,
    parse_bought_past_month,
    redact_emails,
)

__all__ = [
    "ZAIQLTD_ACTOR_SLUG",
    "ZAIQLTD_MIN_CHARGE_USD",
    "ZAIQLTD_PROVIDER_NAME",
    "ZaiqltdProvider",
    "summary_has_error_notes",
]

ZAIQLTD_PROVIDER_NAME = "zaiqltd/amazon-india-scraper"
ZAIQLTD_ACTOR_SLUG = "zaiqltd~amazon-india-scraper"
ZAIQLTD_BASE_URL = "https://api.apify.com"
ZAIQLTD_MIN_CHARGE_USD = Decimal("0.10")

_TERMINAL_STATUSES = frozenset({"SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"})
_ZERO = Decimal("0")
_ERROR_NOTE_TOKENS = (
    "error page",
    "blocked",
    "captcha",
    "not read",
    "failed",
    "denied",
    "robot check",
)

logger = get_logger(__name__)


def _to_decimal(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        cleaned = str(value).replace(",", "").replace("₹", "").strip()
        parsed = Decimal(cleaned)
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


def _extract_run_data(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        raise ProviderError("Invalid Apify run payload (expected JSON object)")
    data = payload.get("data")
    if isinstance(data, Mapping):
        return dict(data)
    return dict(payload)


def summary_has_error_notes(summary: Mapping[str, Any] | None) -> list[str]:
    """Return error-page notes found in ``zaiqltd`` KVS ``SUMMARY``."""
    if not isinstance(summary, Mapping):
        return ["missing or invalid SUMMARY record"]
    found: list[str] = []
    inputs = summary.get("inputs")
    if isinstance(inputs, list):
        for entry in inputs:
            if not isinstance(entry, Mapping):
                continue
            notes = entry.get("notes")
            if not isinstance(notes, list):
                continue
            for note in notes:
                note_text = str(note).strip()
                lowered = note_text.casefold()
                if any(token in lowered for token in _ERROR_NOTE_TOKENS):
                    found.append(redact_string(note_text))
    return found


def _parse_zaiqltd_price(row: Mapping[str, Any]) -> tuple[Decimal | None, str | None, bool]:
    raw_price = row.get("price")
    if raw_price is None:
        return (None, None, False)
    if isinstance(raw_price, Mapping):
        amount = _to_decimal(raw_price.get("value"))
        currency = str(raw_price["currency"]).strip().upper() if raw_price.get("currency") else None
        return (amount, currency, amount is not None or currency is not None)
    text = str(raw_price).strip()
    currency_field = row.get("currency")
    currency: str | None = str(currency_field).strip().upper() if currency_field else None
    if currency is None and ("₹" in text or "INR" in text.upper() or "RS" in text.upper()):
        currency = "INR"
    amount = _to_decimal(text)
    return (amount, currency, amount is not None or currency is not None)


def _validate_zaiqltd_result(
    summary: Mapping[str, Any] | None,
    raw_items: Any,
    *,
    run_id: str,
    cost_usd: Decimal,
) -> list[dict[str, Any]]:
    error_notes = summary_has_error_notes(summary)
    summary_rows = summary.get("rows") if isinstance(summary, Mapping) else None
    item_count = len(raw_items) if isinstance(raw_items, list) else 0

    if error_notes:
        raise ProviderError(
            f"{ZAIQLTD_PROVIDER_NAME} soft-failed with SUMMARY error notes "
            f"(run={run_id}, rows={item_count}): {error_notes[0]}",
            provider=ZAIQLTD_PROVIDER_NAME,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    if item_count == 0 or summary_rows == 0:
        raise ProviderError(
            f"{ZAIQLTD_PROVIDER_NAME} returned 0 rows despite SUCCEEDED status (run={run_id})",
            provider=ZAIQLTD_PROVIDER_NAME,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    dict_rows = [dict(row) for row in raw_items if isinstance(row, Mapping)]
    if not dict_rows:
        raise ProviderError(
            f"{ZAIQLTD_PROVIDER_NAME} returned no valid row objects (run={run_id})",
            provider=ZAIQLTD_PROVIDER_NAME,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )

    valid_identity = 0
    priced_rows = 0
    inr_rows = 0
    for row in dict_rows:
        asin = row.get("asin")
        title = row.get("title")
        if isinstance(asin, str) and asin.strip() and isinstance(title, str) and title.strip():
            valid_identity += 1
        _val, currency, has_price = _parse_zaiqltd_price(row)
        if has_price:
            priced_rows += 1
            if currency == "INR":
                inr_rows += 1

    if valid_identity == 0:
        raise ProviderError(
            f"{ZAIQLTD_PROVIDER_NAME} missing required fields (asin, title) across all rows (run={run_id})",
            provider=ZAIQLTD_PROVIDER_NAME,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )
    if priced_rows > 0 and inr_rows == 0:
        raise ProviderError(
            f"{ZAIQLTD_PROVIDER_NAME} returned non-INR prices across all priced rows (run={run_id})",
            provider=ZAIQLTD_PROVIDER_NAME,
            external_run_id=run_id,
            cost_usd=cost_usd,
        )
    return dict_rows


def _map_zaiqltd_listing(
    row: Mapping[str, Any],
    *,
    fallback_scraped_at: datetime,
) -> Listing:
    price_val, currency, _has_price = _parse_zaiqltd_price(row)
    bought_raw = row.get("boughtPastMonth") or row.get("monthlyPurchaseVolume")
    bought_min, badge_text = parse_bought_past_month(bought_raw if isinstance(bought_raw, str) else None)
    demand_status = DemandStatus.SHOWN if bought_min is not None else DemandStatus.NOT_SHOWN
    rating_raw = row.get("rating", row.get("stars"))
    rating = (
        float(rating_raw)
        if isinstance(rating_raw, (int, float)) and not isinstance(rating_raw, bool)
        else None
    )
    reviews_raw = row.get("reviewsCount", row.get("reviewCount"))
    review_count = (
        int(reviews_raw) if isinstance(reviews_raw, int) and not isinstance(reviews_raw, bool) else None
    )
    position_raw = row.get("position")
    position = (
        int(position_raw) if isinstance(position_raw, int) and not isinstance(position_raw, bool) else None
    )
    scraped_at = _parse_iso_datetime(row.get("scrapedAt")) if row.get("scrapedAt") else fallback_scraped_at

    img_raw = row.get("image") or row.get("thumbnailImage")
    return Listing(
        asin=str(row.get("asin") or "").strip().upper(),
        title=redact_emails(str(row.get("title") or "").strip()),
        price=price_val,
        currency=currency,
        rating=rating,
        review_count=review_count,
        bought_past_month_min=bought_min,
        badge_text=badge_text,
        demand_status=demand_status,
        sponsored=bool(row.get("sponsored", row.get("isSponsored", False))),
        image_url=str(img_raw) if img_raw else None,
        position=position,
        url=str(row["url"]) if row.get("url") else None,
        provider=ZAIQLTD_PROVIDER_NAME,
        scraped_at=scraped_at,
    )


class ZaiqltdProvider:
    """Experimental fallback Apify adapter for ``zaiqltd/amazon-india-scraper``."""

    name = ZAIQLTD_PROVIDER_NAME
    min_charge_usd = ZAIQLTD_MIN_CHARGE_USD

    def __init__(
        self,
        token: str,
        *,
        actor_slug: str = ZAIQLTD_ACTOR_SLUG,
        base_url: str = ZAIQLTD_BASE_URL,
        wait_for_finish_s: int = 60,
        poll_attempts: int = 5,
        poll_interval_s: float = 0.5,
        timeout_s: float = 90.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not token or not token.strip():
            raise ValueError("APIFY_TOKEN must be non-empty for ZaiqltdProvider")
        self._token = token.strip()
        self.actor_slug = actor_slug.replace("/", "~")
        self.base_url = base_url.rstrip("/")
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

    def _ensure_min_charge(self, max_usd: Decimal) -> Decimal:
        if max_usd < ZAIQLTD_MIN_CHARGE_USD:
            raise BudgetExceededError(
                f"{self.name} requires minimalMaxTotalChargeUsd >= ${ZAIQLTD_MIN_CHARGE_USD}, "
                f"got ${max_usd}"
            )
        return max_usd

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
            if status in _TERMINAL_STATUSES and status != "SUCCEEDED":
                return run_data
            if status == "SUCCEEDED" and usage is not None and usage > _ZERO:
                return run_data
            if attempt > 0 and self.poll_interval_s > 0:
                await asyncio.sleep(self.poll_interval_s)
            resp = await client.get(url, headers=self._auth_headers())
            if resp.status_code >= 400:
                raise ProviderError(
                    f"{self.name} run poll failed (HTTP {resp.status_code}): "
                    f"{redact_string(resp.text[:200])}",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=usage,
                )
            run_data = _extract_run_data(resp.json())
        return run_data

    async def _run_actor(
        self,
        actor_input: dict[str, Any],
        max_usd: Decimal,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], Decimal, str, int]:
        cap = self._ensure_min_charge(max_usd)
        run_url = f"{self.base_url}/v2/acts/{self.actor_slug}/runs"
        params = {
            "maxTotalChargeUsd": format(cap.normalize(), "f"),
            "waitForFinish": str(self.wait_for_finish_s),
        }
        owns_client = self._client is None
        client = self._client if self._client is not None else httpx.AsyncClient(timeout=self.timeout_s)
        try:
            resp = await client.post(
                run_url,
                params=params,
                headers=self._auth_headers(),
                json=actor_input,
            )
            if resp.status_code >= 400:
                raise ProviderError(
                    f"{self.name} actor launch failed (HTTP {resp.status_code}): "
                    f"{redact_string(resp.text[:200])}",
                    provider=self.name,
                )
            initial_run = _extract_run_data(resp.json())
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

            kvs_id = str(settled_run.get("defaultKeyValueStoreId") or "")
            if not kvs_id:
                raise ProviderError(
                    f"{self.name} run missing defaultKeyValueStoreId (run={run_id})",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=cost_usd,
                )
            summary_url = f"{self.base_url}/v2/key-value-stores/{kvs_id}/records/SUMMARY"
            summary_resp = await client.get(summary_url, headers=self._auth_headers())
            summary_data: Mapping[str, Any] | None = None
            if summary_resp.status_code == 200:
                parsed_summary = summary_resp.json()
                if isinstance(parsed_summary, Mapping):
                    summary_data = parsed_summary
            else:
                raise ProviderError(
                    f"{self.name} KVS SUMMARY fetch failed (HTTP {summary_resp.status_code}, run={run_id})",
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
                    f"{self.name} dataset fetch failed (HTTP {items_resp.status_code}, run={run_id})",
                    provider=self.name,
                    external_run_id=run_id,
                    cost_usd=cost_usd,
                )
            raw_items = items_resp.json()
            raw_count = len(raw_items) if isinstance(raw_items, list) else 0
            dict_rows = _validate_zaiqltd_result(
                summary_data,
                raw_items,
                run_id=run_id,
                cost_usd=cost_usd,
            )
            return (settled_run, dict_rows, cost_usd, run_id, raw_count)
        except (httpx.HTTPError, ValueError) as exc:
            raise ProviderError(
                f"{self.name} HTTP/JSON failure: {redact_string(str(exc))}",
                provider=self.name,
            ) from exc
        finally:
            if owns_client:
                await client.aclose()

    async def search(
        self,
        query: str,
        limit: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]:
        """Run fallback search on ``zaiqltd`` with explicit ``sponsored: false``."""
        clean_query = query.strip()
        if not clean_query:
            raise ValueError("query must be non-empty")
        if isinstance(limit, bool) or limit < 1:
            raise ValueError("limit must be >= 1")
        actor_input = {
            "searches": [clean_query],
            "products": [],
            "maxResultsPerSearch": limit,
            "sponsored": False,
        }
        settled_run, dict_rows, cost_usd, run_id, raw_count = await self._run_actor(
            actor_input, max_usd
        )
        scraped_at = _parse_iso_datetime(settled_run.get("finishedAt"))
        listings = [
            _map_zaiqltd_listing(row, fallback_scraped_at=scraped_at)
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
            raw_count=raw_count,
        )
        return (listings, outcome)

    async def details(
        self,
        asins: list[str],
        max_usd: Decimal,
    ) -> tuple[list[Detail], ScrapeOutcome]:
        """Run fallback ASIN details lookup on ``zaiqltd`` with explicit ``sponsored: false``."""
        clean_asins = list(
            dict.fromkeys(asin.strip().upper() for asin in asins if asin and asin.strip())
        )
        if not clean_asins:
            raise ValueError("asins must be non-empty")
        actor_input = {
            "searches": [],
            "products": clean_asins,
            "maxResultsPerSearch": 1,
            "sponsored": False,
        }
        settled_run, dict_rows, cost_usd, run_id, raw_count = await self._run_actor(
            actor_input, max_usd
        )
        scraped_at = _parse_iso_datetime(settled_run.get("finishedAt"))
        details: list[Detail] = []
        for row in dict_rows:
            if not (
                isinstance(row.get("asin"), str)
                and row["asin"].strip()
                and isinstance(row.get("title"), str)
                and row["title"].strip()
            ):
                continue
            base = _map_zaiqltd_listing(row, fallback_scraped_at=scraped_at)
            attrs = normalize_attributes(row.get("attributes"))
            details.append(
                Detail(
                    **base.model_dump(),
                    brand=redact_emails(str(row["brand"]).strip()) if row.get("brand") else None,
                    category_path=redact_emails(str(row["category"]).strip())
                    if row.get("category")
                    else None,
                    attributes=attrs,
                )
            )
        outcome = ScrapeOutcome(
            provider=self.name,
            scraped_at=scraped_at,
            cost_usd=cost_usd,
            external_run_id=run_id,
            raw_count=raw_count,
        )
        return (details, outcome)
