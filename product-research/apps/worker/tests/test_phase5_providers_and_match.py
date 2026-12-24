"""Offline tests for Phase 5 providers, cache, budget, breaker, and matcher."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from radar.match import (
    DeterministicTestEmbedder,
    ImageEmbedder,
    MatchConfig,
    MatchVerdict,
    MultilingualE5TextEmbedder,
    SiglipImageEmbedder,
    TextEmbedder,
    classify_match,
    evaluate_match_golden,
    match_product,
    merge_search_results,
)
from radar.match.eval_match import main as eval_match_main
from radar.providers import (
    ALFALFA_DETAIL_TOTAL_USD,
    ALFALFA_PROVIDER_NAME,
    ALFALFA_SEARCH_ITEM_USD,
    ZAIQLTD_MIN_CHARGE_USD,
    ZAIQLTD_PROVIDER_NAME,
    AlfalfaProvider,
    AmazonProvider,
    BreakerState,
    BudgetExceededError,
    BudgetGuard,
    CircuitBreaker,
    CircuitOpenError,
    DemandStatus,
    Detail,
    FallbackRouter,
    InMemoryScrapeCache,
    Listing,
    ProviderError,
    ScrapeOutcome,
    ZaiqltdProvider,
    calculate_daily_budget,
    detail_cache_key,
    normalize_attributes,
    normalize_query,
    parse_bought_past_month,
    query_cache_key,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
FIXTURES_DIR = REPO_ROOT / "fixtures" / "phase0"
GOLDEN_MATCH_PATH = REPO_ROOT / "golden" / "products_match.jsonl"
FAKE_TEST_TOKEN = "test-placeholder-token-not-real"


def _load_fixture(name: str) -> Any:
    return json.loads((FIXTURES_DIR / name).read_text(encoding="utf-8"))


def _make_listing(
    asin: str,
    *,
    title: str = "Test Product",
    price: Decimal | None = Decimal("199"),
    currency: str | None = "INR",
    sponsored: bool = False,
    provider: str = ALFALFA_PROVIDER_NAME,
) -> Listing:
    return Listing(
        asin=asin,
        title=title,
        price=price,
        currency=currency,
        sponsored=sponsored,
        demand_status=DemandStatus.NOT_SHOWN,
        provider=provider,
        scraped_at=datetime(2026, 12, 24, 2, 50, 0, tzinfo=UTC),
    )


def _make_detail(asin: str, *, price: Decimal | None = Decimal("179")) -> Detail:
    return Detail(
        asin=asin,
        title=f"Detail {asin}",
        price=price,
        currency="INR" if price is not None else None,
        demand_status=DemandStatus.SHOWN if price is not None else DemandStatus.NOT_SHOWN,
        bought_past_month_min=100 if price is not None else None,
        badge_text="100+ bought in past month" if price is not None else None,
        in_stock=price is not None,
        provider=ALFALFA_PROVIDER_NAME,
        scraped_at=datetime(2026, 12, 24, 2, 50, 0, tzinfo=UTC),
    )


def _assert_bearer_only(request: httpx.Request) -> None:
    assert request.headers.get("Authorization") == f"Bearer {FAKE_TEST_TOKEN}"
    parsed = urlsplit(str(request.url))
    qs = parse_qs(parsed.query)
    assert "token" not in qs, f"Token leaked in query string: {request.url}"
    assert FAKE_TEST_TOKEN not in str(request.url)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("3K+ bought in past month", (3000, "3K+ bought in past month")),
        ("1.5K+ bought in past month", (1500, "1.5K+ bought in past month")),
        ("1M+ bought in past month", (1_000_000, "1M+ bought in past month")),
        ("500+ bought in past month", (500, "500+ bought in past month")),
        ("1,200+ bought in past month", (1200, "1,200+ bought in past month")),
        ("50+ bought in past month", (50, "50+ bought in past month")),
        (None, (None, None)),
        ("", (None, None)),
        ("   ", (None, None)),
        ("Amazon's Choice", (None, None)),
        ("0+ bought in past month", (None, None)),
    ],
)
def test_parse_bought_past_month_never_treats_missing_as_zero(
    raw: str | None,
    expected: tuple[int | None, str | None],
) -> None:
    assert parse_bought_past_month(raw) == expected


@pytest.mark.asyncio
async def test_alfalfa_search_fixture_bearer_cap_and_repoll_billing() -> None:
    search_items = _load_fixture("alfalfa_search.json")
    seen_requests: list[tuple[str, str, dict[str, Any] | None]] = []
    poll_calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal poll_calls
        _assert_bearer_only(request)
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        seen_requests.append((request.method, str(request.url), body))
        if request.method == "POST" and "/v2/acts/alfalfa~amazon-product-scraper/runs" in str(
            request.url
        ):
            qs = parse_qs(urlsplit(str(request.url)).query)
            # 3 keywords * 30 maxItems * 0.00028 = 0.0252
            assert Decimal(qs["maxTotalChargeUsd"][0]) == Decimal("0.0252")
            assert body is not None
            assert body["domain"] == "amazon.in"
            assert body["includeSponsored"] is False
            assert body["scrapeDetails"] is False
            assert body["maxItems"] == 30
            assert len(body["keywords"]) == 3
            return httpx.Response(
                201,
                json={
                    "data": {
                        "id": "8SMdDbpG3S6mgWDXZ",
                        "status": "SUCCEEDED",
                        "defaultDatasetId": "ds-search-1",
                        "usageTotalUsd": 0,  # Initial waitForFinish returns 0 before settling!
                        "finishedAt": "2026-12-24T02:49:43.053Z",
                    }
                },
            )
        if request.method == "GET" and "/v2/actor-runs/8SMdDbpG3S6mgWDXZ" in str(request.url):
            poll_calls += 1
            return httpx.Response(
                200,
                json={
                    "data": {
                        "id": "8SMdDbpG3S6mgWDXZ",
                        "status": "SUCCEEDED",
                        "defaultDatasetId": "ds-search-1",
                        "usageTotalUsd": 0.0252,
                        "finishedAt": "2026-12-24T02:49:43.053Z",
                    }
                },
            )
        if request.method == "GET" and "/v2/datasets/ds-search-1/items" in str(request.url):
            return httpx.Response(200, json=search_items)
        return httpx.Response(404, json={"error": "unexpected"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = AlfalfaProvider(
            FAKE_TEST_TOKEN,
            poll_interval_s=0.0,
            client=client,
        )
        assert isinstance(provider, AmazonProvider)
        listings, outcome = await provider.search_keywords(
            [
                "transforming robot car toy",
                "gift wrapping paper cutter",
                "keyboard fidget keychain",
            ],
            30,
            Decimal("0.05"),
        )

    assert poll_calls == 1
    assert outcome.provider == ALFALFA_PROVIDER_NAME
    assert outcome.external_run_id == "8SMdDbpG3S6mgWDXZ"
    assert outcome.cost_usd == Decimal("0.0252")
    assert outcome.raw_count == 90
    assert len(listings) == 90
    assert all(item.currency == "INR" for item in listings)
    assert all(item.sponsored is False for item in listings)
    shown = [item for item in listings if item.demand_status == DemandStatus.SHOWN]
    not_shown = [item for item in listings if item.demand_status == DemandStatus.NOT_SHOWN]
    assert len(shown) == 35
    assert len(not_shown) == 55
    assert all(item.bought_past_month_min is None for item in not_shown)


@pytest.mark.asyncio
async def test_alfalfa_max_items_per_keyword_budget_guard_blocks_before_http() -> None:
    called = False

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(500)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = AlfalfaProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        # 3 * 30 * 0.00028 = 0.0252 > 0.01
        with pytest.raises(BudgetExceededError):
            await provider.search_keywords(["a", "b", "c"], 30, Decimal("0.01"))
        # 3 * 0.00128 = 0.00384 > 0.003
        with pytest.raises(BudgetExceededError):
            await provider.details(["B0HPGZCSYD", "B0HQ1BM77L", "B0HM9MTP19"], Decimal("0.003"))

    assert called is False
    assert Decimal("0.00028") == ALFALFA_SEARCH_ITEM_USD
    assert Decimal("0.00128") == ALFALFA_DETAIL_TOTAL_USD


@pytest.mark.asyncio
async def test_alfalfa_details_polymorphic_attributes_email_redaction_and_oos() -> None:
    asin_items = _load_fixture("alfalfa_asins.json")
    # Inject a synthetic email to confirm runtime redaction even on unredacted payloads.
    for entry in asin_items:
        if entry["asin"] == "B0HPGZCSYD":
            for attr in entry["attributes"]:
                if attr["key"] == "Importer Contact Information":
                    attr["value"] = "AUREON - importer.test@example.com"
                if attr["key"] == "Packer Contact Information":
                    attr["value"] = "AUREON - packer.test@example.com"

    def handler(request: httpx.Request) -> httpx.Response:
        _assert_bearer_only(request)
        if request.method == "POST":
            qs = parse_qs(urlsplit(str(request.url)).query)
            assert Decimal(qs["maxTotalChargeUsd"][0]) == Decimal("0.00384")
            body = json.loads(request.content.decode("utf-8"))
            assert body["domain"] == "amazon.in"
            assert body["scrapeDetails"] is True
            assert body["includeSponsored"] is False
            return httpx.Response(
                201,
                json={
                    "data": {
                        "id": "siFgzn8iUAJOgulmb",
                        "status": "SUCCEEDED",
                        "defaultDatasetId": "ds-asins-1",
                        "usageTotalUsd": 0,
                        "finishedAt": "2026-12-24T02:49:56.915Z",
                    }
                },
            )
        if "/v2/actor-runs/" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "id": "siFgzn8iUAJOgulmb",
                        "status": "SUCCEEDED",
                        "defaultDatasetId": "ds-asins-1",
                        "usageTotalUsd": 0.00384,
                        "finishedAt": "2026-12-24T02:49:56.915Z",
                    }
                },
            )
        return httpx.Response(200, json=asin_items)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = AlfalfaProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        details, outcome = await provider.details(
            ["B0HPGZCSYD", "B0HQ1BM77L", "B0HM9MTP19"],
            Decimal("0.05"),
        )

    assert outcome.cost_usd == Decimal("0.00384")
    by_asin = {d.asin: d for d in details}

    robot = by_asin["B0HPGZCSYD"]
    assert robot.price == Decimal("349")
    assert robot.currency == "INR"
    assert robot.demand_status == DemandStatus.SHOWN
    assert robot.bought_past_month_min == 100
    assert robot.dimensions == "15 x 10 x 5 Centimeters"
    assert robot.weight == "200 g"
    assert robot.attributes["Importer Contact Information"] == "AUREON - [REDACTED_EMAIL]"
    assert robot.attributes["Packer Contact Information"] == "AUREON - [REDACTED_EMAIL]"
    assert "@" not in json.dumps(robot.model_dump(mode="json"))

    cutter = by_asin["B0HQ1BM77L"]
    assert cutter.price == Decimal("179")
    assert cutter.attributes == {}

    oos = by_asin["B0HM9MTP19"]
    assert oos.price is None
    assert oos.currency is None
    assert oos.in_stock is False
    assert oos.in_stock_text == "Currently unavailable."
    assert oos.bought_past_month_min is None
    assert oos.demand_status == DemandStatus.NOT_SHOWN
    assert oos.attributes == {}

    # Dict and empty-dict shapes are also normalized cleanly.
    assert normalize_attributes({}) == {}
    assert normalize_attributes({"Contact": "ops@example.org"}) == {
        "Contact": "[REDACTED_EMAIL]"
    }
    assert normalize_attributes(None) == {}


@pytest.mark.parametrize(
    "bad_items",
    [
        [],
        [
            {
                "asin": "B000000001",
                "title": "USD Item",
                "price": {"currency": "USD", "value": 12.99},
            }
        ],
        [{"price": {"currency": "INR", "value": 199}}],
    ],
)
@pytest.mark.asyncio
async def test_alfalfa_rejects_empty_non_inr_or_missing_required_fields(
    bad_items: list[dict[str, Any]],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        _assert_bearer_only(request)
        if request.method == "POST":
            return httpx.Response(
                201,
                json={
                    "data": {
                        "id": "run-bad",
                        "status": "SUCCEEDED",
                        "defaultDatasetId": "ds-bad",
                        "usageTotalUsd": 0.00028,
                    }
                },
            )
        return httpx.Response(200, json=bad_items)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = AlfalfaProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        with pytest.raises(ProviderError):
            await provider.search("robot toy", 1, Decimal("0.01"))


@pytest.mark.asyncio
async def test_zaiqltd_min_charge_guard_blocks_under_ten_cents() -> None:
    called = False

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(500)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = ZaiqltdProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        with pytest.raises(BudgetExceededError):
            await provider.search("robot toy", 5, Decimal("0.09"))
    assert called is False
    assert Decimal("0.10") == ZAIQLTD_MIN_CHARGE_USD


@pytest.mark.asyncio
async def test_zaiqltd_succeeded_zero_rows_and_error_summary_raises_provider_error() -> None:
    summary = _load_fixture("zaiqltd_summary.json")
    combined = _load_fixture("zaiqltd_combined.json")
    assert combined == []

    def handler(request: httpx.Request) -> httpx.Response:
        _assert_bearer_only(request)
        if request.method == "POST":
            body = json.loads(request.content.decode("utf-8"))
            assert body["sponsored"] is False
            qs = parse_qs(urlsplit(str(request.url)).query)
            assert Decimal(qs["maxTotalChargeUsd"][0]) >= Decimal("0.10")
            return httpx.Response(
                201,
                json={
                    "data": {
                        "id": "HwOKgLwGTHJ61kNov",
                        "status": "SUCCEEDED",
                        "exitCode": 0,
                        "defaultDatasetId": "ds-z-1",
                        "defaultKeyValueStoreId": "kvs-z-1",
                        "usageTotalUsd": 0,
                    }
                },
            )
        if "/v2/actor-runs/HwOKgLwGTHJ61kNov" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "id": "HwOKgLwGTHJ61kNov",
                        "status": "SUCCEEDED",
                        "exitCode": 0,
                        "defaultDatasetId": "ds-z-1",
                        "defaultKeyValueStoreId": "kvs-z-1",
                        "usageTotalUsd": 0.00005,
                    }
                },
            )
        if "/records/SUMMARY" in str(request.url):
            return httpx.Response(200, json=summary)
        return httpx.Response(200, json=combined)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = ZaiqltdProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        with pytest.raises(ProviderError) as exc_info:
            await provider.search("transforming robot car toy", 5, Decimal("0.10"))

    assert exc_info.value.provider == ZAIQLTD_PROVIDER_NAME
    assert exc_info.value.external_run_id == "HwOKgLwGTHJ61kNov"
    assert exc_info.value.cost_usd == Decimal("0.00005")


@pytest.mark.asyncio
async def test_zaiqltd_rejects_non_empty_rows_if_summary_notes_error_page() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        _assert_bearer_only(request)
        if request.method == "POST":
            return httpx.Response(
                201,
                json={
                    "data": {
                        "id": "run-z-err",
                        "status": "SUCCEEDED",
                        "exitCode": 0,
                        "defaultDatasetId": "ds-z-err",
                        "defaultKeyValueStoreId": "kvs-z-err",
                        "usageTotalUsd": 0.00405,
                    }
                },
            )
        if "/records/SUMMARY" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "rows": 1,
                    "inputs": [
                        {
                            "input": "robot toy",
                            "rows": 1,
                            "notes": ["Amazon showed a error page on page 2."],
                        }
                    ],
                },
            )
        return httpx.Response(
            200,
            json=[
                {
                    "asin": "B0HPGZCSYD",
                    "title": "Robot Car",
                    "price": {"currency": "INR", "value": 349},
                }
            ],
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = ZaiqltdProvider(FAKE_TEST_TOKEN, poll_interval_s=0.0, client=client)
        with pytest.raises(ProviderError, match="SUMMARY error notes"):
            await provider.search("robot toy", 1, Decimal("0.10"))


class _StubProvider:
    def __init__(
        self,
        name: str,
        *,
        listings: list[Listing] | None = None,
        details_list: list[Detail] | None = None,
        fail_with: Exception | None = None,
        cost_usd: Decimal = Decimal("0.005"),
        min_charge_usd: Decimal = Decimal("0"),
    ) -> None:
        self.name = name
        self.min_charge_usd = min_charge_usd
        self._listings = listings or []
        self._details = details_list or []
        self._fail_with = fail_with
        self._cost = cost_usd
        self.search_calls = 0
        self.detail_calls = 0

    async def search(
        self,
        query: str,
        limit: int,
        max_usd: Decimal,
    ) -> tuple[list[Listing], ScrapeOutcome]:
        self.search_calls += 1
        if self._fail_with is not None:
            raise self._fail_with
        return (
            self._listings[:limit],
            ScrapeOutcome(
                provider=self.name,
                scraped_at=datetime(2026, 12, 24, 3, 0, tzinfo=UTC),
                cost_usd=min(self._cost, max_usd),
                external_run_id=f"{self.name}-s-{self.search_calls}",
                raw_count=len(self._listings),
            ),
        )

    async def details(
        self,
        asins: list[str],
        max_usd: Decimal,
    ) -> tuple[list[Detail], ScrapeOutcome]:
        self.detail_calls += 1
        if self._fail_with is not None:
            raise self._fail_with
        return (
            self._details,
            ScrapeOutcome(
                provider=self.name,
                scraped_at=datetime(2026, 12, 24, 3, 0, tzinfo=UTC),
                cost_usd=min(self._cost, max_usd),
                external_run_id=f"{self.name}-d-{self.detail_calls}",
                raw_count=len(self._details),
            ),
        )


@pytest.mark.asyncio
async def test_fallback_router_cache_and_fallback_only_on_primary_failure() -> None:
    cache = InMemoryScrapeCache()
    budget = BudgetGuard(monthly_credit_usd=Decimal("5.00"), days_left=5)
    breaker = CircuitBreaker("primary", failure_threshold=3)
    primary = _StubProvider(
        "primary",
        listings=[_make_listing("B0HPGZCSYD", price=Decimal("349"))],
        details_list=[_make_detail("B0HQ1BM77L")],
        cost_usd=Decimal("0.01"),
    )
    fallback = _StubProvider(
        "fallback",
        listings=[_make_listing("B0HPGZCSYD", price=Decimal("349"), provider="fallback")],
        min_charge_usd=Decimal("0.10"),
        cost_usd=Decimal("0.10"),
    )
    router = FallbackRouter(primary, fallback, cache=cache, budget=budget, breaker=breaker)

    # First call hits primary; fallback is NEVER called to stretch volume.
    res1, out1 = await router.search("Transforming Robot-Car Toy!", 20, Decimal("0.20"))
    assert len(res1) == 1
    assert out1.cache_hit is False
    assert primary.search_calls == 1
    assert fallback.search_calls == 0

    # Second call with normalized equivalent query hits 7d cache with zero second charge.
    res2, out2 = await router.search("  transforming   robot car toy  ", 20, Decimal("0.20"))
    assert len(res2) == 1
    assert out2.cache_hit is True
    assert out2.cost_usd == Decimal("0")
    assert primary.search_calls == 1
    assert fallback.search_calls == 0
    assert budget.spent_usd == Decimal("0.01")

    # Detail cache hit avoids second charge too.
    await router.details(["B0HQ1BM77L"], Decimal("0.05"))
    _, det_cached = await router.details(["B0HQ1BM77L"], Decimal("0.05"))
    assert det_cached.cache_hit is True
    assert primary.detail_calls == 1

    # When primary fails with ProviderError, fallback is invoked and error cost recorded.
    failing_primary = _StubProvider(
        "primary",
        fail_with=ProviderError("boom", provider="primary", cost_usd=Decimal("0.00028")),
    )
    router_fb = FallbackRouter(
        failing_primary,
        fallback,
        cache=InMemoryScrapeCache(),
        budget=budget,
        breaker=breaker,
    )
    res_fb, out_fb = await router_fb.search("gift wrapping paper cutter", 5, Decimal("0.20"))
    assert len(res_fb) == 1
    assert out_fb.provider == "fallback"
    assert fallback.search_calls == 1
    assert budget.spent_usd == Decimal("0.12028")


@pytest.mark.asyncio
async def test_scrape_cache_7d_and_14d_ttls() -> None:
    now = [datetime(2026, 12, 24, 0, 0, tzinfo=UTC)]
    cache = InMemoryScrapeCache(clock=lambda: now[0])
    outcome = ScrapeOutcome(
        provider="alfalfa",
        scraped_at=now[0],
        cost_usd=Decimal("0.001"),
        external_run_id="r1",
        raw_count=1,
    )
    assert normalize_query("  Gift-Wrapping,  Paper Cutter!! ") == "gift wrapping paper cutter"
    q_key = query_cache_key("Gift-Wrapping Paper Cutter")
    d_key = detail_cache_key("b0hq1bm77l")

    await cache.set_search(q_key, [_make_listing("B0HQ1BM77L")], outcome)
    await cache.set_detail(d_key, _make_detail("B0HQ1BM77L"), outcome)

    # Empty search results are never cached.
    await cache.set_search("search:amazon.in:empty", [], outcome)
    assert await cache.get_search("search:amazon.in:empty") is None

    now[0] += timedelta(days=6, hours=23, minutes=59)
    assert await cache.get_search(q_key) is not None
    assert await cache.get_detail(d_key) is not None

    now[0] += timedelta(minutes=2)  # 7d + 1m
    assert await cache.get_search(q_key) is None
    assert await cache.get_detail(d_key) is not None

    now[0] += timedelta(days=7)  # 14d + 1m
    assert await cache.get_detail(d_key) is None


def test_budget_guard_never_exceeded_waiting_jobs_and_80pct_warning() -> None:
    assert calculate_daily_budget(Decimal("5.00"), Decimal("0.50"), 9) == Decimal("0.500000")
    with pytest.raises(TypeError):
        calculate_daily_budget(5.0, Decimal("0"), 10)  # type: ignore[arg-type]

    guard = BudgetGuard(
        monthly_credit_usd=Decimal("5.00"),
        spent_usd=Decimal("0"),
        days_left=10,
    )
    assert guard.daily_budget_usd == Decimal("0.500000")
    assert guard.authorize(Decimal("0.80")) == Decimal("0.500000")
    guard.record_spend(Decimal("0.30"))
    # Remaining today must stay monotonic (0.50 - 0.30 = 0.20, not recalculated upward).
    assert guard.remaining_today_usd == Decimal("0.200000")
    assert guard.authorize(Decimal("0.50")) == Decimal("0.200000")
    guard.record_spend(Decimal("0.20"))

    with pytest.raises(BudgetExceededError):
        guard.authorize(Decimal("0.05"), job_id="job-1")
    with pytest.raises(BudgetExceededError):
        guard.authorize(Decimal("0.05"), job_id="job-1")  # Duplicate job id not double-counted.
    assert guard.waiting_count == 1

    guard.roll_day(9)
    assert guard.is_credit_warning_80pct() is False
    guard.record_spend(Decimal("3.49"))
    assert guard.spent_usd == Decimal("3.99")
    assert guard.is_credit_warning_80pct() is False
    guard.record_spend(Decimal("0.01"))
    assert guard.spent_usd == Decimal("4.00")
    assert guard.is_credit_warning_80pct() is True


def test_circuit_breaker_opens_on_third_consecutive_failure_and_resets() -> None:
    now = [datetime(2026, 12, 24, 0, 0, tzinfo=UTC)]
    alerts: list[tuple[str, str]] = []
    breaker = CircuitBreaker(
        "alfalfa",
        failure_threshold=3,
        cooldown_seconds=600,
        clock=lambda: now[0],
        on_alert=lambda name, err: alerts.append((name, err)),
    )

    assert breaker.record_failure("err1") is False
    assert breaker.state == BreakerState.CLOSED
    assert breaker.record_failure("err2") is False
    assert breaker.state == BreakerState.CLOSED
    assert breaker.record_failure("fail Authorization: Bearer secret-value-999") is True
    assert breaker.state == BreakerState.OPEN
    assert breaker.alert_emitted is True
    assert len(alerts) == 1
    assert "secret-value-999" not in (breaker.last_error or "")
    assert "[REDACTED]" in (breaker.last_error or "")

    with pytest.raises(CircuitOpenError):
        breaker.ensure_closed()

    # Cooldown transitions OPEN -> HALF_OPEN; probe success closes breaker.
    now[0] += timedelta(seconds=601)
    assert breaker.allow_request() is True
    assert breaker.state == BreakerState.HALF_OPEN
    breaker.record_success()
    assert breaker.state == BreakerState.CLOSED
    assert breaker.consecutive_failures == 0
    assert breaker.alert_emitted is False

    # Manual reset clears OPEN state immediately.
    for i in range(3):
        breaker.record_failure(f"e{i}")
    assert breaker.state == BreakerState.OPEN
    breaker.reset()
    assert breaker.state == BreakerState.CLOSED
    assert breaker.last_error is None


def test_embedders_protocols_and_fallback_flag() -> None:
    det = DeterministicTestEmbedder()
    assert det.is_fallback is True
    assert isinstance(det, ImageEmbedder)
    assert isinstance(det, TextEmbedder)
    img_vec = det.embed_image(b"fake-image-bytes")
    txt_vec = det.embed_text("transforming robot car toy")
    assert len(img_vec) == 768
    assert len(txt_vec) == 384
    assert img_vec == det.embed_image(b"fake-image-bytes")
    assert txt_vec == det.embed_text("transforming robot car toy")

    siglip = SiglipImageEmbedder()
    e5 = MultilingualE5TextEmbedder()
    assert siglip.is_fallback is False and siglip.dim == 768
    assert e5.is_fallback is False and e5.dim == 384


def test_matcher_merge_verdicts_median_price_and_unsure_never_recommended() -> None:
    query_a = [
        _make_listing("B0SPONSOR1", price=Decimal("99"), sponsored=True),
        _make_listing("B0EXACT001", price=Decimal("300")),
        _make_listing("B0EXACT002", price=Decimal("350")),
        _make_listing("B0EXACT003", price=None),  # OOS exact duplicate with priced copy in B!
        _make_listing("B0UNSURE01", price=Decimal("9999")),
    ]
    query_b = [
        _make_listing("B0EXACT003", price=Decimal("400")),
        _make_listing("B0SIMILAR1", price=Decimal("250")),
        _make_listing("B0PACK2CON", price=Decimal("600")),
        _make_listing("B0DIFF0001", price=Decimal("50")),
    ]
    merged, dropped_sponsored, dropped_dups = merge_search_results(query_a, query_b)
    assert dropped_sponsored == 1
    assert dropped_dups == 1
    assert len(merged) == 7

    report = match_product(
        query_a,
        query_b,
        candidate_scores={
            "B0EXACT001": (0.95, 0.90),
            "B0EXACT002": (0.92, 0.87),
            "B0EXACT003": (0.91, 0.86),
            "B0SIMILAR1": (0.84, 0.78),
            "B0UNSURE01": (0.86, 0.50),  # Signals disagree -> UNSURE
            "B0PACK2CON": (0.94, 0.91),  # Pack conflict -> DIFFERENT
            "B0DIFF0001": (0.40, 0.45),
        },
        source_attrs={"pack_qty": 1, "material": "ABS Plastic"},
        candidate_attrs_by_asin={"B0PACK2CON": {"pack_qty": 2}},
        source_category="Toys & Games > Toy Vehicles > Cars & Race Cars",
        config=MatchConfig(),
    )
    assert report.price_basis == "exact"
    assert report.market_price_inr == Decimal("350")
    assert "B0UNSURE01" in report.unsure_asins
    assert "B0UNSURE01" not in report.recommended_asins
    assert "B0PACK2CON" not in report.recommended_asins
    assert "B0DIFF0001" not in report.recommended_asins
    assert set(report.recommended_asins) == {"B0EXACT001", "B0EXACT002", "B0EXACT003", "B0SIMILAR1"}

    # When no exact match is priced, median falls back to similar and labels basis clearly.
    sim_report = match_product(
        [
            _make_listing("B0EXACTOOS", price=None),
            _make_listing("B0SIMA", price=Decimal("200")),
            _make_listing("B0SIMB", price=Decimal("300")),
            _make_listing("B0UNSR", price=Decimal("900")),
        ],
        candidate_scores={
            "B0EXACTOOS": (0.95, 0.92),
            "B0SIMA": (0.83, 0.75),
            "B0SIMB": (0.85, 0.79),
            "B0UNSR": (0.60, 0.92),
        },
    )
    assert sim_report.price_basis == "similar"
    assert sim_report.market_price_inr == Decimal("250")
    assert "B0UNSR" not in sim_report.recommended_asins

    # Category conflict with high image similarity -> UNSURE (never recommended).
    verdict, _attrs, cat_conflict, _reasons = classify_match(
        0.92,
        0.88,
        source_category="Toys & Games > Toy Vehicles",
        candidate_category="Office Products > Paper",
    )
    assert verdict == MatchVerdict.UNSURE
    assert cat_conflict is True


def test_eval_match_golden_passes_bar_and_fails_below_90pct(tmp_path: Path) -> None:
    report = evaluate_match_golden(GOLDEN_MATCH_PATH)
    assert report.total == 50
    assert report.synthetic_scores_count == 50
    assert report.exact_match_precision >= 0.90
    assert report.unsure_recommended_count == 0
    assert report.passed_bar is True
    assert eval_match_main(["--path", str(GOLDEN_MATCH_PATH)]) == 0

    # Verify every golden ASIN actually exists in Phase 0 fixtures (zero fabricated market rows).
    search_asins = {r["asin"] for r in _load_fixture("alfalfa_search.json")}
    asin_asins = {r["asin"] for r in _load_fixture("alfalfa_asins.json")}
    all_fixture_asins = search_asins | asin_asins
    for line in GOLDEN_MATCH_PATH.read_text(encoding="utf-8").splitlines():
        row = json.loads(line)
        assert row["candidate_asin"] in all_fixture_asins
        assert row["synthetic_scores"] is True

    # Below 90% precision must return passed_bar=False and CLI exit code 1.
    degraded = tmp_path / "degraded.jsonl"
    bad_rows = [
        {"image_sim": 0.95, "text_sim": 0.90, "expected_verdict": "exact"},
        {"image_sim": 0.95, "text_sim": 0.90, "expected_verdict": "different"},
    ]
    degraded.write_text("\n".join(json.dumps(r) for r in bad_rows) + "\n", encoding="utf-8")
    degraded_report = evaluate_match_golden(degraded)
    assert degraded_report.exact_match_precision == 0.5
    assert degraded_report.passed_bar is False
    assert eval_match_main(["--path", str(degraded)]) == 1
