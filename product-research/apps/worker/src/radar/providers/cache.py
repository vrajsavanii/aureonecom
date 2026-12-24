"""7-day normalized search query cache and 14-day ASIN detail cache."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Protocol, runtime_checkable

from radar.providers.models import Detail, Listing, ScrapeOutcome

__all__ = [
    "DEFAULT_DETAIL_TTL_DAYS",
    "DEFAULT_QUERY_TTL_DAYS",
    "InMemoryScrapeCache",
    "ScrapeCache",
    "detail_cache_key",
    "normalize_query",
    "query_cache_key",
]

DEFAULT_QUERY_TTL_DAYS = 7
DEFAULT_DETAIL_TTL_DAYS = 14

_NON_ALNUM_RE = re.compile(r"[^\w\s]+", re.UNICODE)
_WHITESPACE_RE = re.compile(r"\s+")


def normalize_query(query: str) -> str:
    """Normalize search queries so punctuation/casing variants share cache entries."""
    text = unicodedata.normalize("NFKC", query).casefold().strip()
    text = _NON_ALNUM_RE.sub(" ", text)
    return _WHITESPACE_RE.sub(" ", text).strip()


def query_cache_key(query: str, *, domain: str = "amazon.in") -> str:
    """Return canonical cache key for a normalized Amazon search query."""
    norm = normalize_query(query)
    if not norm:
        raise ValueError("Search query must not be empty after normalization")
    return f"search:{domain.strip().lower()}:{norm}"


def detail_cache_key(asin: str, *, domain: str = "amazon.in") -> str:
    """Return canonical cache key for an Amazon ASIN detail lookup."""
    norm_asin = asin.strip().upper()
    if not norm_asin:
        raise ValueError("ASIN must not be empty")
    return f"detail:{domain.strip().lower()}:{norm_asin}"


@runtime_checkable
class ScrapeCache(Protocol):
    """Cache protocol implemented by InMemoryScrapeCache and Postgres backends.

    Postgres implementations map entries to ``scrape_runs`` rows keyed by
    ``(cache_key, created_at desc)`` per ``CLAUDE.md`` §12.
    """

    async def get_search(self, cache_key: str) -> list[Listing] | None: ...

    async def set_search(
        self,
        cache_key: str,
        listings: list[Listing],
        outcome: ScrapeOutcome,
    ) -> None: ...

    async def get_detail(self, cache_key: str) -> Detail | None: ...

    async def set_detail(
        self,
        cache_key: str,
        detail: Detail,
        outcome: ScrapeOutcome,
    ) -> None: ...


class _CacheEntry[T]:
    __slots__ = ("created_at", "outcome", "value")

    def __init__(self, value: T, outcome: ScrapeOutcome, created_at: datetime) -> None:
        self.value = value
        self.outcome = outcome
        self.created_at = created_at


class InMemoryScrapeCache:
    """Deterministic in-memory 7-day query / 14-day ASIN detail cache."""

    def __init__(
        self,
        *,
        query_ttl_days: int = DEFAULT_QUERY_TTL_DAYS,
        detail_ttl_days: int = DEFAULT_DETAIL_TTL_DAYS,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        if query_ttl_days < 1 or detail_ttl_days < 1:
            raise ValueError("Cache TTL days must be >= 1")
        self._query_ttl = timedelta(days=query_ttl_days)
        self._detail_ttl = timedelta(days=detail_ttl_days)
        self._clock = clock or (lambda: datetime.now(UTC))
        self._searches: dict[str, _CacheEntry[list[Listing]]] = {}
        self._details: dict[str, _CacheEntry[Detail]] = {}

    def _is_fresh(self, created_at: datetime, ttl: timedelta) -> bool:
        return (self._clock() - created_at) < ttl

    async def get_search(self, cache_key: str) -> list[Listing] | None:
        entry = self._searches.get(cache_key)
        if entry is None:
            return None
        if not self._is_fresh(entry.created_at, self._query_ttl):
            del self._searches[cache_key]
            return None
        return [item.model_copy(deep=True) for item in entry.value]

    async def set_search(
        self,
        cache_key: str,
        listings: list[Listing],
        outcome: ScrapeOutcome,
    ) -> None:
        if not listings:
            # Never cache empty/failed results as valid hits.
            return
        copied = [item.model_copy(deep=True) for item in listings]
        self._searches[cache_key] = _CacheEntry(copied, outcome.model_copy(), self._clock())

    async def get_detail(self, cache_key: str) -> Detail | None:
        entry = self._details.get(cache_key)
        if entry is None:
            return None
        if not self._is_fresh(entry.created_at, self._detail_ttl):
            del self._details[cache_key]
            return None
        return entry.value.model_copy(deep=True)

    async def set_detail(
        self,
        cache_key: str,
        detail: Detail,
        outcome: ScrapeOutcome,
    ) -> None:
        self._details[cache_key] = _CacheEntry(
            detail.model_copy(deep=True), outcome.model_copy(), self._clock()
        )
