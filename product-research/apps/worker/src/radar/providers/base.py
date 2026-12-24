"""Provider Protocol and FallbackRouter for Amazon.in scraping."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Protocol, runtime_checkable

from radar.logging_utils import get_logger, redact_string
from radar.providers.budget import BudgetGuard
from radar.providers.cache import ScrapeCache, detail_cache_key, query_cache_key
from radar.providers.circuit_breaker import CircuitBreaker
from radar.providers.models import (
    BudgetExceededError,
    CircuitOpenError,
    Detail,
    Listing,
    ProviderError,
    ScrapeOutcome,
)

__all__ = [
    "AmazonProvider",
    "FallbackRouter",
]

logger = get_logger(__name__)


@runtime_checkable
class AmazonProvider(Protocol):
    """Adapter contract for Amazon.in scraper providers (CLAUDE.md §8)."""

    async def search(
        self,
        query: str,
        limit: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]: ...

    async def details(
        self,
        asins: list[str],
        max_usd: Decimal,
    ) -> tuple[list[Detail], ScrapeOutcome]: ...


def _provider_name(provider: AmazonProvider) -> str:
    return str(getattr(provider, "name", provider.__class__.__name__))


def _min_charge_for(provider: AmazonProvider) -> Decimal:
    raw = getattr(provider, "min_charge_usd", Decimal("0"))
    return raw if isinstance(raw, Decimal) else Decimal(str(raw))


class FallbackRouter:
    """Route scrape calls through cache, budget guard, breaker, and fallback.

    The fallback provider is invoked ONLY when the primary fails (or its circuit
    breaker is open) — never to stretch volume.
    """

    def __init__(
        self,
        primary: AmazonProvider,
        fallback: AmazonProvider | None = None,
        *,
        cache: ScrapeCache | None = None,
        budget: BudgetGuard | None = None,
        breaker: CircuitBreaker | None = None,
        fallback_breaker: CircuitBreaker | None = None,
        domain: str = "amazon.in",
    ) -> None:
        self.primary = primary
        self.fallback = fallback
        self.cache = cache
        self.budget = budget
        self.breaker = breaker
        self.fallback_breaker = fallback_breaker
        self.domain = domain

    def _record_error_cost(self, exc: ProviderError) -> None:
        if self.budget is not None and exc.cost_usd is not None and exc.cost_usd > Decimal("0"):
            self.budget.record_spend(exc.cost_usd)

    def _authorize_for(self, provider: AmazonProvider, requested_max_usd: Decimal) -> Decimal:
        if self.budget is None:
            return requested_max_usd
        min_charge = _min_charge_for(provider)
        return self.budget.authorize(requested_max_usd, min_required_usd=min_charge)

    async def search(
        self,
        query: str,
        limit: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]:
        cache_key = query_cache_key(query, domain=self.domain)
        if self.cache is not None:
            cached = await self.cache.get_search(cache_key)
            if cached is not None:
                return (
                    cached[:limit],
                    ScrapeOutcome(
                        provider="cache",
                        scraped_at=datetime.now(UTC),
                        cost_usd=Decimal("0"),
                        external_run_id=f"cache:{cache_key}",
                        raw_count=len(cached),
                        cache_hit=True,
                    ),
                )

        primary_err: Exception | None = None
        if self.breaker is None or self.breaker.allow_request():
            try:
                allowed = self._authorize_for(self.primary, max_usd)
                listings, outcome = await self.primary.search(query, limit, allowed)
                if self.breaker is not None:
                    self.breaker.record_success()
                if self.budget is not None:
                    self.budget.record_spend(outcome.cost_usd)
                if self.cache is not None:
                    await self.cache.set_search(cache_key, listings, outcome)
                return (listings, outcome)
            except BudgetExceededError:
                raise
            except ProviderError as exc:
                primary_err = exc
                self._record_error_cost(exc)
                if self.breaker is not None:
                    self.breaker.record_failure(exc)
                logger.warning(
                    "Primary provider search failed; evaluating fallback",
                    extra={
                        "provider": _provider_name(self.primary),
                        "error": redact_string(str(exc)),
                        "fallback_configured": self.fallback is not None,
                    },
                )
        else:
            primary_err = CircuitOpenError(
                f"Circuit breaker open for {_provider_name(self.primary)}"
            )

        if self.fallback is None:
            if isinstance(primary_err, CircuitOpenError):
                raise primary_err
            raise ProviderError(
                f"Primary provider failed and no fallback is configured: {primary_err}"
            ) from primary_err

        if self.fallback_breaker is not None and not self.fallback_breaker.allow_request():
            raise CircuitOpenError(
                f"Circuit breaker open for fallback {_provider_name(self.fallback)}"
            ) from primary_err

        try:
            fb_allowed = self._authorize_for(self.fallback, max_usd)
            listings, outcome = await self.fallback.search(query, limit, fb_allowed)
            if self.fallback_breaker is not None:
                self.fallback_breaker.record_success()
            if self.budget is not None:
                self.budget.record_spend(outcome.cost_usd)
            if self.cache is not None:
                await self.cache.set_search(cache_key, listings, outcome)
            return (listings, outcome)
        except ProviderError as exc:
            self._record_error_cost(exc)
            if self.fallback_breaker is not None:
                self.fallback_breaker.record_failure(exc)
            raise

    async def details(
        self,
        asins: list[str],
        max_usd: Decimal,
    ) -> tuple[list[Detail], ScrapeOutcome]:
        normalized_asins = list(
            dict.fromkeys(asin.strip().upper() for asin in asins if asin and asin.strip())
        )
        if not normalized_asins:
            raise ValueError("asins must contain at least one ASIN")

        cached_map: dict[str, Detail] = {}
        missing_asins: list[str] = []
        if self.cache is not None:
            for asin in normalized_asins:
                key = detail_cache_key(asin, domain=self.domain)
                hit = await self.cache.get_detail(key)
                if hit is not None:
                    cached_map[asin] = hit
                else:
                    missing_asins.append(asin)
        else:
            missing_asins = list(normalized_asins)

        if not missing_asins:
            ordered = [cached_map[a] for a in normalized_asins if a in cached_map]
            return (
                ordered,
                ScrapeOutcome(
                    provider="cache",
                    scraped_at=datetime.now(UTC),
                    cost_usd=Decimal("0"),
                    external_run_id=f"cache:details:{len(ordered)}",
                    raw_count=len(ordered),
                    cache_hit=True,
                ),
            )

        primary_err: Exception | None = None
        fetched: list[Detail] | None = None
        outcome: ScrapeOutcome | None = None

        if self.breaker is None or self.breaker.allow_request():
            try:
                allowed = self._authorize_for(self.primary, max_usd)
                fetched, outcome = await self.primary.details(missing_asins, allowed)
                if self.breaker is not None:
                    self.breaker.record_success()
                if self.budget is not None:
                    self.budget.record_spend(outcome.cost_usd)
            except BudgetExceededError:
                raise
            except ProviderError as exc:
                primary_err = exc
                self._record_error_cost(exc)
                if self.breaker is not None:
                    self.breaker.record_failure(exc)
                logger.warning(
                    "Primary provider details failed; evaluating fallback",
                    extra={
                        "provider": _provider_name(self.primary),
                        "error": redact_string(str(exc)),
                        "fallback_configured": self.fallback is not None,
                    },
                )
        else:
            primary_err = CircuitOpenError(
                f"Circuit breaker open for {_provider_name(self.primary)}"
            )

        if fetched is None or outcome is None:
            if self.fallback is None:
                if isinstance(primary_err, CircuitOpenError):
                    raise primary_err
                raise ProviderError(
                    f"Primary provider failed and no fallback is configured: {primary_err}"
                ) from primary_err
            if self.fallback_breaker is not None and not self.fallback_breaker.allow_request():
                raise CircuitOpenError(
                    f"Circuit breaker open for fallback {_provider_name(self.fallback)}"
                ) from primary_err
            try:
                fb_allowed = self._authorize_for(self.fallback, max_usd)
                fetched, outcome = await self.fallback.details(missing_asins, fb_allowed)
                if self.fallback_breaker is not None:
                    self.fallback_breaker.record_success()
                if self.budget is not None:
                    self.budget.record_spend(outcome.cost_usd)
            except ProviderError as exc:
                self._record_error_cost(exc)
                if self.fallback_breaker is not None:
                    self.fallback_breaker.record_failure(exc)
                raise

        if self.cache is not None:
            for item in fetched:
                await self.cache.set_detail(
                    detail_cache_key(item.asin, domain=self.domain),
                    item,
                    outcome,
                )
        for item in fetched:
            cached_map[item.asin.strip().upper()] = item

        ordered = [cached_map[a] for a in normalized_asins if a in cached_map]
        return (ordered, outcome)
