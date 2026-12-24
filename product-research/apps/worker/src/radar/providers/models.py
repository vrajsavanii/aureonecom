"""Data models, exceptions, and demand-badge parsing for Amazon providers."""

from __future__ import annotations

import re
from datetime import datetime
from decimal import Decimal
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from radar.logging_utils import REDACTED_EMAIL

__all__ = [
    "BudgetExceededError",
    "CircuitOpenError",
    "DemandStatus",
    "Detail",
    "Listing",
    "ProviderError",
    "ScrapeOutcome",
    "parse_bought_past_month",
    "redact_emails",
    "redact_payload_emails",
]

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_BOUGHT_PAST_MONTH_RE = re.compile(
    r"(?i)\b(\d+(?:,\d{3})*(?:\.\d+)?)\s*([KMB])?\+?\s+bought\s+in\s+past\s+month\b"
)
_SUFFIX_MULTIPLIERS: dict[str, Decimal] = {
    "K": Decimal("1000"),
    "M": Decimal("1000000"),
    "B": Decimal("1000000000"),
}


class DemandStatus(StrEnum):
    """Demand badge observation status (CLAUDE.md §8).

    ``NOT_SHOWN`` NEVER means zero sales.
    """

    SHOWN = "SHOWN"
    NOT_SHOWN = "NOT_SHOWN"
    NOT_CHECKED = "NOT_CHECKED"


class ProviderError(RuntimeError):
    """Raised when a scraper provider run fails or returns invalid data.

    Optional ``cost_usd`` and ``external_run_id`` carry settled Apify billing
    even on soft-failed runs (e.g. ``zaiqltd`` ``$0.00005`` actor-start charge).
    """

    def __init__(
        self,
        message: str,
        *,
        provider: str | None = None,
        external_run_id: str | None = None,
        cost_usd: Decimal | None = None,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.external_run_id = external_run_id
        self.cost_usd = cost_usd


class BudgetExceededError(RuntimeError):
    """Raised before launching a provider run that would exceed budget limits."""


class CircuitOpenError(RuntimeError):
    """Raised when a provider circuit breaker is open after repeated failures."""


def redact_emails(text: str) -> str:
    """Replace embedded email addresses with ``[REDACTED_EMAIL]``."""
    return _EMAIL_RE.sub(REDACTED_EMAIL, text)


def redact_payload_emails(value: Any) -> Any:
    """Recursively redact embedded email addresses inside JSON-like payloads."""
    if isinstance(value, str):
        return redact_emails(value)
    if isinstance(value, list):
        return [redact_payload_emails(item) for item in value]
    if isinstance(value, tuple):
        return [redact_payload_emails(item) for item in value]
    if isinstance(value, dict):
        return {k: redact_payload_emails(v) for k, v in value.items()}
    return value


def parse_bought_past_month(text: str | None) -> tuple[int | None, str | None]:
    """Parse Amazon's bought-in-past-month badge into ``(min_count, raw_text)``.

    Examples:
        - ``"3K+ bought in past month"`` -> ``(3000, "3K+ bought in past month")``
        - ``"1.5K+ bought in past month"`` -> ``(1500, "1.5K+ bought in past month")``
        - ``"500+ bought in past month"`` -> ``(500, "500+ bought in past month")``
        - ``None`` -> ``(None, None)``

    Never returns ``0`` for missing or unrecognized text.
    """
    if not text or not isinstance(text, str):
        return (None, None)
    cleaned = " ".join(text.split())
    if not cleaned:
        return (None, None)
    match = _BOUGHT_PAST_MONTH_RE.search(cleaned)
    if not match:
        return (None, None)

    num_token = match.group(1).replace(",", "")
    suffix = match.group(2).upper() if match.group(2) else None
    base = Decimal(num_token)
    multiplier = _SUFFIX_MULTIPLIERS[suffix] if suffix else Decimal("1")
    value = int(base * multiplier)
    if value <= 0:
        return (None, None)
    return (value, cleaned)


class Listing(BaseModel):
    """Normalized Amazon.in search listing (CLAUDE.md §8)."""

    model_config = ConfigDict(extra="ignore")

    asin: str
    title: str
    price: Decimal | None = None
    currency: str | None = None
    list_price: Decimal | None = None
    rating: float | None = None
    review_count: int | None = None
    bought_past_month_min: int | None = None
    badge_text: str | None = None
    demand_status: DemandStatus = DemandStatus.NOT_CHECKED
    badges: list[str] = Field(default_factory=list)
    sponsored: bool = False
    image_url: str | None = None
    position: int | None = None
    page: int | None = None
    url: str | None = None
    query_input: str | None = None
    in_stock: bool | None = None
    is_amazon_choice: bool = False
    is_best_seller: bool = False
    provider: str
    scraped_at: datetime


class Detail(Listing):
    """Normalized Amazon.in product detail record extending ``Listing``."""

    brand: str | None = None
    category_path: str | None = None
    categories: list[str] = Field(default_factory=list)
    bsr: list[dict[str, Any]] = Field(default_factory=list)
    dimensions: str | None = None
    weight: str | None = None
    seller: dict[str, Any] | str | None = None
    ships_from: str | None = None
    in_stock_text: str | None = None
    details_complete: bool | None = None
    attributes: dict[str, str] = Field(default_factory=dict)


class ScrapeOutcome(BaseModel):
    """Provenance and settled billing record for a single provider scrape run."""

    model_config = ConfigDict(extra="forbid")

    provider: str
    scraped_at: datetime
    cost_usd: Decimal
    external_run_id: str
    raw_count: int = Field(ge=0)
    cache_hit: bool = False
