"""Phase 8 tests: FastAPI dashboard backend security/contracts and offline E2E pipeline."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from radar.api import (
    SESSION_COOKIE_NAME,
    InMemoryRadarState,
    _verify_password_constant_time,
    create_app,
)
from radar.config import RadarSettings, load_yaml_defaults
from radar.jobs.queue import InMemoryJobStore, run_worker_loop
from radar.orchestrator import (
    BudgetExhaustedError,
    IncomingPost,
    MatchSummary,
    ProfitScoreSummary,
    RadarOrchestrator,
    ScraperUnavailableError,
    build_job_handlers,
)
from radar.report import InMemoryReportRepository, OwnerTelegramBot


class FakeSender:
    def __init__(self) -> None:
        self.messages: list[dict[str, object]] = []

    async def send_message(self, chat_id: int, text: str, **kwargs: object) -> dict[str, object]:
        self.messages.append({"chat_id": chat_id, "text": text, **kwargs})
        return {"message_id": len(self.messages)}

    async def answer_callback_query(self, callback_query_id: str, text: str, **kwargs: object) -> None:
        return None


def _make_settings(password: str | None = "correct-horse-battery-staple") -> RadarSettings:
    return RadarSettings(
        PRODUCT_RADAR_AUTH_PASSWORD=password,
        PRODUCT_RADAR_SESSION_SECRET="unit-test-session-secret-key-value",
        MONTHLY_CREDIT_USD=Decimal("5.00"),
        MAX_UNIT_COST=Decimal("300"),
        yaml_defaults=load_yaml_defaults(),
    )


def _write_minimal_rate_card(tmp_path: Path) -> Path:
    rc = tmp_path / "rate_card.yaml"
    rc.write_text(
        "\n".join(
            [
                "effective_date: null",
                "source_url: null",
                "fee_gst: 0.18",
                "zero_referral_below: 1000",
                "zero_referral_categories: []",
                "referral_by_category: {}",
                "closing_by_price_band: []",
                "weight_handling: []",
                "pick_pack: null",
                "assumptions:",
                "  ads_pct: null",
                "  return_rate: null",
                "  loss_per_return: null",
                "  gst_by_category: {}",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    return rc


def test_api_health_open_and_auth_fail_closed(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.delenv("RADAR_DEV_NO_AUTH", raising=False)
    rc = _write_minimal_rate_card(tmp_path)

    app_unconfigured = create_app(
        state=InMemoryRadarState(settings=_make_settings(password=None)),
        settings=_make_settings(password=None),
        rate_card_path=rc,
    )
    with TestClient(app_unconfigured) as client:
        health = client.get("/api/product-research/health")
        assert health.status_code == 200
        assert health.json() == {
            "ok": True,
            "service": "aureon-product-radar",
            "storage": "memory",
        }
        assert health.headers["x-content-type-options"] == "nosniff"
        assert health.headers["x-frame-options"] == "DENY"
        assert health.headers["cache-control"] == "no-store"

        # Fail closed when unconfigured outside dev mode.
        assert client.post("/api/product-research/auth/login", json={"password": "x"}).status_code == 503
        assert client.get("/api/product-research/overview").status_code == 401
        assert client.get("/api/product-research/auth/me").status_code == 401


def test_api_auth_login_cookie_logout_and_constant_time(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("RADAR_DEV_NO_AUTH", raising=False)
    settings = _make_settings()
    rc = _write_minimal_rate_card(tmp_path)
    app = create_app(
        state=InMemoryRadarState(settings=settings),
        settings=settings,
        rate_card_path=rc,
    )

    assert _verify_password_constant_time("abc", "abc") is True
    assert _verify_password_constant_time("abc", "defg") is False

    with TestClient(app) as client:
        # Protected endpoints require cookie.
        for path in (
            "/api/product-research/overview",
            "/api/product-research/opportunities",
            "/api/product-research/products/p1",
            "/api/product-research/held",
            "/api/product-research/channels",
            "/api/product-research/settings",
            "/api/product-research/system",
        ):
            assert client.get(path).status_code == 401

        assert (
            client.post("/api/product-research/auth/login", json={"password": "wrong"}).status_code
            == 401
        )

        # HTTPS forwarded header enforces Secure attribute (plain http TestClient won't resend Secure cookies).
        login_https = client.post(
            "/api/product-research/auth/login",
            json={"password": "correct-horse-battery-staple"},
            headers={"x-forwarded-proto": "https"},
        )
        assert login_https.status_code == 200
        set_cookie = login_https.headers["set-cookie"].lower()
        assert "httponly" in set_cookie
        assert "samesite=lax" in set_cookie
        assert "secure" in set_cookie

        # Plain HTTP local login sets HttpOnly SameSite=Lax cookie and authenticates /auth/me.
        login = client.post(
            "/api/product-research/auth/login",
            json={"password": "correct-horse-battery-staple"},
        )
        assert login.status_code == 200
        assert client.get("/api/product-research/auth/me").status_code == 200

        # Tampered cookie fails closed.
        client.cookies.set(SESSION_COOKIE_NAME, "tampered.signature")
        assert client.get("/api/product-research/auth/me").status_code == 401

        # Fresh login + logout clears access.
        client.post(
            "/api/product-research/auth/login",
            json={"password": "correct-horse-battery-staple"},
        )
        assert client.post("/api/product-research/auth/logout").status_code == 200
        assert client.get("/api/product-research/auth/me").status_code == 401


def test_api_all_endpoints_xss_raw_json_and_redaction(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("RADAR_DEV_NO_AUTH", raising=False)
    settings = _make_settings()
    rc = _write_minimal_rate_card(tmp_path)
    state = InMemoryRadarState(settings=settings, seed_demo=False)

    # Empty by default (zero fake market data!).
    xss_text = "<img src=x onerror=alert(1)> wholesale Rs 140/pc"
    state.add_product(
        {
            "id": "p-101",
            "title": "Steel Organizer",
            "status": "qualified",
            "score": 82.0,
            "data_completeness": 0.85,
            "cost_inr": "140.00",
            "market_price_inr": None,
            "price_basis": "exact",
            "net_profit_inr": None,
            "margin_pct": None,
            "roi_pct": None,
            "demand_status": "NOT_SHOWN",
            "demand_text": None,
            "flags": ["compliance_review"],
            "latest_decision": None,
            "created_at": datetime.now(tz=UTC).isoformat(),
            "synthetic": False,
            "supplier_posts": [{"text": xss_text, "channel_name": "Test Ch", "message_id": 7}],
            "price_history": [{"price": "140.00", "unit": "per_piece"}],
            "matches": [],
            "estimate": {"status": "unknown", "inputs": {}, "outputs": {}},
            "research_runs": [],
            "decisions": [],
        }
    )
    state.add_held(
        {
            "id": "h-1",
            "reason": "unclear_price",
            "text": "Rate 90/110 per pc",
            "channel_name": "Test Ch",
            "message_id": 8,
        }
    )
    state.record_error(
        "apify",
        "Failed with apify_api_SECRETTOKEN12345678 and postgresql://radar:supersecret@db.host/radar",
    )

    app = create_app(state=state, settings=settings, rate_card_path=rc)
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/product-research/auth/login",
                json={"password": "correct-horse-battery-staple"},
            ).status_code
            == 200
        )

        # Overview
        ov = client.get("/api/product-research/overview")
        assert ov.status_code == 200
        ov_data = ov.json()
        assert ov_data["kpis"]["qualified_count"] == 1
        assert ov_data["kpis"]["held_count"] == 1
        assert ov_data["demo_mode"] is False
        assert ov_data["paused"] is False
        assert ov_data["rate_card_stale"] is True

        # Opportunities (Unknown nulls preserved!)
        opps = client.get("/api/product-research/opportunities?flag=compliance_review&min_score=80")
        assert opps.status_code == 200
        item = opps.json()["items"][0]
        assert item["market_price_inr"] is None
        assert item["market_price_display"] == "Unknown"
        assert item["net_profit_display"] == "Unknown"
        assert "not zero sales" in item["demand_display"].lower()

        # Product detail preserves raw XSS text as unexecuted JSON string.
        detail = client.get("/api/product-research/products/p-101")
        assert detail.status_code == 200
        assert detail.headers["content-type"].startswith("application/json")
        assert detail.json()["supplier_posts"][0]["text"] == xss_text
        assert client.get("/api/product-research/products/missing").status_code == 404

        # Decisions
        assert (
            client.post("/api/product-research/products/p-101/decision", json={"decision": "bogus"}).status_code
            == 422
        )
        assert (
            client.post("/api/product-research/products/missing/decision", json={"decision": "approve"}).status_code
            == 404
        )
        dec = client.post(
            "/api/product-research/products/p-101/decision",
            json={"decision": "re_research", "note": "check new batch"},
        )
        assert dec.status_code == 200
        assert dec.json()["decision"] == "re_research"
        assert dec.json()["queued_job_id"] == 1

        # Held
        held = client.get("/api/product-research/held?reason=unclear_price")
        assert held.status_code == 200
        assert held.json()["counts"]["unclear_price"] == 1
        assert len(held.json()["items"]) == 1

        # Channels CRUD
        ch = client.post(
            "/api/product-research/channels",
            json={"tg_chat_id": -10012345, "name": "Supplier A", "active": True, "consent_note": "OK"},
        )
        assert ch.status_code == 201
        ch_id = ch.json()["id"]
        assert (
            client.post("/api/product-research/channels", json={"tg_chat_id": -10012345}).status_code
            == 409
        )
        patched_ch = client.patch(f"/api/product-research/channels/{ch_id}", json={"active": False})
        assert patched_ch.status_code == 200
        assert patched_ch.json()["active"] is False
        assert client.patch("/api/product-research/channels/nonexistent", json={"active": True}).status_code == 404
        assert len(client.get("/api/product-research/channels").json()["items"]) == 1

        # Settings & missing rate card fields
        st = client.get("/api/product-research/settings").json()
        assert "effective_date" in st["rate_card"]["missing_fields"]
        assert "assumptions.ads_pct" in st["rate_card"]["missing_fields"]
        assert "pick_pack" in st["rate_card"]["missing_fields"]
        assert st["rate_card"]["effective_date"] is None
        assert st["rate_card"]["is_stale"] is True
        assert "rate_card_undated" in st["rate_card"]["staleness_warning"]
        updated_st = client.patch(
            "/api/product-research/settings",
            json={"paused": True, "min_net_inr": "80", "monthly_credit_usd": "4.50"},
        )
        assert updated_st.status_code == 200
        assert updated_st.json()["paused"] is True
        assert updated_st.json()["thresholds"]["min_net_inr"] == "80"
        assert updated_st.json()["budget"]["monthly_credit_usd"] == "4.50"
        assert (
            client.patch("/api/product-research/settings", json={"monthly_credit_usd": "-1"}).status_code
            == 422
        )

        # System errors must be redacted.
        sys_data = client.get("/api/product-research/system").json()
        assert sys_data["paused"] is True
        assert sys_data["jobs_by_status"]["queued"] == 1
        err_msg = sys_data["recent_errors"][0]["message"]
        assert "SECRETTOKEN12345678" not in err_msg
        assert "supersecret" not in err_msg
        assert "[REDACTED]" in err_msg


def test_api_default_empty_vs_explicit_seed_demo(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.delenv("RADAR_DEV_NO_AUTH", raising=False)
    monkeypatch.setenv("RADAR_DEV_NO_AUTH", "1")
    rc = _write_minimal_rate_card(tmp_path)

    monkeypatch.delenv("RADAR_SEED_DEMO", raising=False)
    monkeypatch.setenv("RADAR_SQLITE_PATH", str(tmp_path / "empty.db"))
    with TestClient(create_app(settings=_make_settings(), rate_card_path=rc)) as client:
        assert client.get("/api/product-research/opportunities").json()["total"] == 0

    monkeypatch.setenv("RADAR_SEED_DEMO", "1")
    monkeypatch.setenv("RADAR_SQLITE_PATH", str(tmp_path / "demo.db"))
    with TestClient(create_app(settings=_make_settings(), rate_card_path=rc)) as client:
        opps = client.get("/api/product-research/opportunities").json()
        assert opps["demo_mode"] is True
        assert opps["total"] >= 1
        assert all(item["synthetic"] is True for item in opps["items"])


@pytest.mark.asyncio
async def test_offline_e2e_synthetic_pipeline_and_job_handlers() -> None:
    class StubResearchAdapter:
        def __init__(self) -> None:
            self.calls: list[str] = []
            self.mode: str = "ok"

        async def research(
            self,
            *,
            product_id: str,
            title: str,
            queries: Sequence[str],
            cached_search_key: str | None,
            now: datetime,
        ) -> MatchSummary:
            self.calls.append(product_id)
            if self.mode == "budget":
                raise BudgetExhaustedError("daily budget exhausted")
            if self.mode == "fail":
                raise ScraperUnavailableError("apify 503 error")
            if self.mode == "unsure":
                return MatchSummary(
                    market_price_inr=Decimal("499"),
                    price_basis="similar",
                    best_verdict="unsure",
                    top_asin="B0HPGZCSYD",
                    demand_status="NOT_SHOWN",
                )
            return MatchSummary(
                market_price_inr=Decimal("499"),
                price_basis="exact",
                best_verdict="exact",
                top_asin="B0HPGZCSYD",
                amazon_url="https://www.amazon.in/dp/B0HPGZCSYD",
                demand_text="100+ bought in past month",
                demand_status="SHOWN",
                close_matches=3,
                median_reviews=85,
                scraped_at=now,
                cost_usd=Decimal("0.0176"),
            )

    class StubProfitScorer:
        def evaluate(
            self,
            *,
            title: str,
            supplier_price_inr: Decimal | None,
            pack_qty: int,
            extraction_confidence: Decimal,
            match: MatchSummary,
        ) -> ProfitScoreSummary:
            if match.best_verdict == "unsure":
                return ProfitScoreSummary(
                    net_profit_inr=None,
                    margin_pct=None,
                    roi_pct=None,
                    score=None,
                    data_completeness=Decimal("0.40"),
                    flags=("unsure_match",),
                    qualifies=False,
                    status="unsure",
                )
            return ProfitScoreSummary(
                net_profit_inr=Decimal("112.60"),
                margin_pct=Decimal("0.226"),
                roi_pct=Decimal("0.751"),
                score=Decimal("78"),
                data_completeness=Decimal("0.92"),
                flags=(),
                qualifies=True,
                status="ok",
            )

    adapter = StubResearchAdapter()
    queue = InMemoryJobStore()
    repo = InMemoryReportRepository()
    sender = FakeSender()
    bot = OwnerTelegramBot(owner_telegram_id=10101, sender=sender, report_repo=repo, queue=queue)
    orch = RadarOrchestrator(
        settings=_make_settings(),
        research_adapter=adapter,
        profit_scorer=StubProfitScorer(),
        queue=queue,
        bot=bot,
    )
    now = datetime(2026, 12, 24, 4, 0, tzinfo=UTC)

    # 1. Qualified product flows end-to-end.
    r1 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=1, text="Stainless desk organizer Rs 150/pc MOQ 10", posted_at=now),
        now=now,
    )
    assert r1.status == "qualified"
    assert r1.opportunity is not None
    assert r1.opportunity.score == Decimal("78")

    # 2. Exact duplicate is skipped without a second scrape charge.
    r2 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=1, text="Stainless desk organizer Rs 150/pc MOQ 10", posted_at=now),
        now=now,
    )
    assert r2.status == "skipped_duplicate"
    assert len(adapter.calls) == 1

    # 3. Pre-filter MAX_UNIT_COST skips scraping.
    r3 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=2, text="Heavy mixer grinder Rs 950/pc", posted_at=now),
        now=now,
    )
    assert r3.status == "filtered_max_unit_cost"
    assert len(adapter.calls) == 1

    # 4. Pre-filter blocked category skips scraping.
    r4 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=3, text="Fireworks Diwali pack Rs 120/pc", posted_at=now),
        now=now,
    )
    assert r4.status == "filtered_blocked_category"

    # 5. Unclear/conflicting price and missing price are held before scraping.
    r5 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=4, text="Cotton pouch Rs 80/pc Rs 120/pc MOQ 10", posted_at=now),
        now=now,
    )
    assert r5.status == "held"
    assert r5.reason == "unclear_price"

    r5b = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=40, text="Cotton pouch DM for price MOQ 10", posted_at=now),
        now=now,
    )
    assert r5b.status == "held"
    assert r5b.reason == "missing_price"

    # 6. Budget exhausted leaves item waiting (never fails or spends).
    adapter.mode = "budget"
    r6 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=5, text="Silicone mat Rs 95/pc", posted_at=now),
        now=now,
    )
    assert r6.status == "waiting_budget"

    # 7. Provider failure never reads as zero competition.
    adapter.mode = "fail"
    r7 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=6, text="Bamboo tray Rs 110/pc", posted_at=now),
        now=now,
    )
    assert r7.status == "provider_failed"
    assert r7.opportunity is None

    # 8. Unsure match is never recommended.
    adapter.mode = "unsure"
    r8 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=7, text="Ceramic coaster Rs 75/pc", posted_at=now),
        now=now,
    )
    assert r8.status == "unsure_match"
    assert r8.opportunity is not None and r8.opportunity.qualifies is False

    # 9. Pause stops scraping.
    orch.set_paused(True)
    r9 = await orch.process_post(
        IncomingPost(channel_id="ch1", message_id=8, text="Glass jar Rs 65/pc", posted_at=now),
        now=now,
    )
    assert r9.status == "paused"

    # 10. Report sends once via registered job handler.
    handlers = build_job_handlers(orch)
    await queue.enqueue("send_daily_report", {"report_date": date(2026, 12, 24).isoformat()}, dedupe_key="rep-1")
    processed = await run_worker_loop(queue, handlers, max_jobs=1, poll_interval_seconds=0.01)
    assert processed == 1
    assert len(sender.messages) == 1
    assert "Stainless desk organizer" in str(sender.messages[0]["text"])
    assert "Ceramic coaster" not in str(sender.messages[0]["text"])
    assert "Credit left $4.98" in str(sender.messages[0]["text"])
