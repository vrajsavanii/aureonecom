"""Phase 7 tests: daily Telegram report formatter, plain-text safety, and owner-only bot."""

from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import httpx
import pytest

from radar.jobs.queue import InMemoryJobStore
from radar.report import (
    DailyReportData,
    HeldSummary,
    HttpxTelegramSender,
    InMemoryReportRepository,
    OpportunityCard,
    OwnerTelegramBot,
    build_inline_keyboard,
    format_daily_report,
    parse_callback_data,
    sanitize_plain_text,
    validate_amazon_url,
)


class FakeTelegramSender:
    """In-memory Telegram sender recording every outbound API call."""

    def __init__(self) -> None:
        self.sent_messages: list[dict[str, Any]] = []
        self.callback_answers: list[dict[str, Any]] = []

    async def send_message(
        self,
        chat_id: int,
        text: str,
        *,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str | None = None,
    ) -> dict[str, Any]:
        msg_id = len(self.sent_messages) + 1
        self.sent_messages.append(
            {
                "chat_id": chat_id,
                "text": text,
                "reply_markup": reply_markup,
                "parse_mode": parse_mode,
                "message_id": msg_id,
            }
        )
        return {"message_id": msg_id}

    async def answer_callback_query(
        self,
        callback_query_id: str,
        text: str,
        *,
        show_alert: bool = False,
    ) -> None:
        self.callback_answers.append(
            {
                "callback_query_id": callback_query_id,
                "text": text,
                "show_alert": show_alert,
            }
        )


def _sample_card(
    idx: int,
    *,
    score: Decimal | None = Decimal("78"),
    qualifies: bool = True,
    title: str | None = None,
    demand_text: str | None = "100+ bought in past month",
    demand_status: str | None = "SHOWN",
) -> OpportunityCard:
    return OpportunityCard(
        product_id=f"prod-{idx}",
        title=title or f"Sample Item {idx}",
        score=score,
        cost_inr=Decimal("150"),
        market_price_inr=Decimal("499"),
        price_basis="exact",
        net_profit_inr=Decimal("112.60"),
        margin_pct=Decimal("0.226"),
        demand_text=demand_text,
        demand_status=demand_status,
        asin=f"B00000000{idx}",
        amazon_url=f"https://www.amazon.in/dp/B00000000{idx}",
        scraped_at=date(2026, 12, 24),
        close_matches=3,
        median_reviews=120,
        flags=("ip_review",) if idx % 2 == 0 else (),
        data_completeness=Decimal("0.90"),
        qualifies=qualifies,
    )


def test_format_daily_report_exact_section_11_layout() -> None:
    data = DailyReportData(
        report_date=date(2026, 12, 24),
        new_count=12,
        duplicate_count=4,
        scraped_count=6,
        waiting_count=2,
        credit_left_usd=Decimal("4.97"),
        opportunities=(_sample_card(1, score=Decimal("78")),),
        held=HeldSummary(unclear_price=3, possible_duplicate=1),
    )

    formatted = format_daily_report(data)
    text = formatted.text

    assert formatted.parse_mode is None
    assert "AUREON Radar | 2026-12-24" in text
    assert "New 12 | Duplicates 4 | Scraped 6 | Waiting 2 | Credit left $4.97" in text
    assert "1. Sample Item 1" in text
    assert "Score 78 | Completeness 90%" in text
    assert "Cost ₹150 | Market ₹499 (exact) | Net ₹112.60 (22.6%)" in text
    assert "Demand: 100+ bought in past month (B000000001, scraped 2026-12-24)" in text
    assert "Competition: 3 close matches, median 120 reviews" in text
    assert "Flags: none" in text
    assert "Held: unclear price 3, possible duplicate 1" in text
    assert "ranking aid" in text.lower()

    kb = formatted.inline_keyboards["prod-1"]["inline_keyboard"]
    flat_buttons = [btn for row in kb for btn in row]
    labels = [btn["text"] for btn in flat_buttons]
    assert labels == ["Amazon link", "Approve", "Reject", "Watch", "Re-research"]
    assert flat_buttons[0]["url"] == "https://www.amazon.in/dp/B000000001"
    assert [btn["callback_data"] for btn in flat_buttons[1:]] == [
        "approve:prod-1",
        "reject:prod-1",
        "watch:prod-1",
        "reresearch:prod-1",
    ]


def test_format_daily_report_top_5_cap_and_ordering() -> None:
    cards = tuple(_sample_card(i, score=Decimal(str(50 + i * 5))) for i in range(1, 9))
    excluded = _sample_card(9, score=Decimal("99"), qualifies=False)
    data = DailyReportData(
        report_date=date(2026, 12, 24),
        opportunities=(*cards, excluded),
    )

    formatted = format_daily_report(data)
    assert formatted.top_product_ids == ("prod-8", "prod-7", "prod-6", "prod-5", "prod-4")
    assert "Sample Item 9" not in formatted.text
    assert "6. " not in formatted.text


def test_format_daily_report_empty_day_message() -> None:
    data = DailyReportData(
        report_date=date(2026, 12, 25),
        new_count=0,
        duplicate_count=1,
        scraped_count=0,
        waiting_count=0,
        credit_left_usd=Decimal("4.97"),
        opportunities=(),
        held=HeldSummary(unclear_price=2, possible_duplicate=0, missing_price=1),
    )

    formatted = format_daily_report(data)
    assert "No qualifying opportunities today." in formatted.text
    assert formatted.reply_markup is None
    assert "Held: unclear price 2, possible duplicate 0, missing price 1" in formatted.text


def test_format_daily_report_unknown_nulls_and_plain_text_safety() -> None:
    hostile_title = "Widget\n<script>alert(1)</script> *bold* _x_\x00\x07"
    card = OpportunityCard(
        product_id="safe-1",
        title=hostile_title,
        score=None,
        cost_inr=None,
        market_price_inr=None,
        price_basis=None,
        net_profit_inr=None,
        margin_pct=None,
        demand_text=None,
        demand_status="NOT_SHOWN",
        asin="B0TEST1234",
        amazon_url="javascript:alert(1)",
        scraped_at=None,
        close_matches=None,
        median_reviews=None,
        flags=("ip_review\nfake",),
        data_completeness=None,
        qualifies=True,
    )
    data = DailyReportData(
        report_date=date(2026, 12, 24),
        credit_left_usd=None,
        opportunities=(card,),
    )

    formatted = format_daily_report(data)
    assert formatted.parse_mode is None
    assert "Credit left Unknown" in formatted.text
    assert "Score Unknown | Completeness Unknown" in formatted.text
    assert "Cost Unknown | Market Unknown (Unknown) | Net Unknown (Unknown)" in formatted.text
    assert "Demand: Unknown (badge not shown; not zero sales) (B0TEST1234, scraped Unknown)" in formatted.text
    assert "0 sales" not in formatted.text.lower()
    assert "Competition: Unknown close matches, median Unknown reviews" in formatted.text
    assert "\x00" not in formatted.text
    assert "\x07" not in formatted.text
    assert "1. Widget <script>alert(1)</script> *bold* _x_" in formatted.text

    # Unsafe javascript: URL is rejected and falls back cleanly to verified amazon.in DP link.
    kb = build_inline_keyboard(card)["inline_keyboard"]
    assert kb[0][0]["url"] == "https://www.amazon.in/dp/B0TEST1234"
    assert validate_amazon_url("https://evil.example/dp/B0TEST1234") is None
    assert sanitize_plain_text("  \n\t  ") == "Unknown"


@pytest.mark.asyncio
async def test_idempotent_daily_report_no_resend_after_restart() -> None:
    repo = InMemoryReportRepository()
    sender = FakeTelegramSender()
    bot_instance_1 = OwnerTelegramBot(owner_telegram_id=123456, sender=sender, report_repo=repo)
    data = DailyReportData(
        report_date=date(2026, 12, 24),
        new_count=3,
        credit_left_usd=Decimal("4.90"),
        opportunities=(_sample_card(1),),
    )

    first = await bot_instance_1.send_daily_report(data, now=datetime(2026, 12, 24, 3, 30, tzinfo=UTC))
    assert first.sent is True
    assert first.reason == "sent"
    assert len(sender.sent_messages) == 1
    assert sender.sent_messages[0]["parse_mode"] is None

    # Simulate process restart with a brand new bot instance sharing the persisted repo.
    bot_instance_2 = OwnerTelegramBot(owner_telegram_id=123456, sender=sender, report_repo=repo)
    second = await bot_instance_2.send_daily_report(data, now=datetime(2026, 12, 24, 4, 0, tzinfo=UTC))
    assert second.sent is False
    assert second.reason == "already_sent"
    assert len(sender.sent_messages) == 1

    # Next day sends normally.
    next_day = DailyReportData(report_date=date(2026, 12, 25), opportunities=())
    third = await bot_instance_2.send_daily_report(next_day, now=datetime(2026, 12, 25, 3, 30, tzinfo=UTC))
    assert third.sent is True
    assert len(sender.sent_messages) == 2


@pytest.mark.asyncio
async def test_non_owner_strictly_ignored_on_messages_and_callbacks() -> None:
    repo = InMemoryReportRepository()
    queue = InMemoryJobStore()
    sender = FakeTelegramSender()
    bot = OwnerTelegramBot(
        owner_telegram_id=999001,
        sender=sender,
        report_repo=repo,
        queue=queue,
    )

    for bad_from in ({"id": 999002}, {"id": True}, {}, None):
        msg_payload: dict[str, Any] = {"text": "/status"}
        cb_payload: dict[str, Any] = {"id": "cb-x", "data": "approve:prod-1"}
        if bad_from is not None:
            msg_payload["from"] = bad_from
            cb_payload["from"] = bad_from

        msg_res = await bot.handle_message(msg_payload)
        cb_res = await bot.handle_callback_query(cb_payload)
        assert msg_res.handled is False
        assert msg_res.ignored_reason == "unauthorized_user"
        assert cb_res.handled is False
        assert cb_res.ignored_reason == "unauthorized_user"

    assert sender.sent_messages == []
    assert sender.callback_answers == []
    assert repo.list_decisions() == []
    assert (await queue.counts_by_status()) == {}

    with pytest.raises(ValueError):
        OwnerTelegramBot(owner_telegram_id=0, sender=sender, report_repo=repo)


@pytest.mark.asyncio
async def test_owner_button_decisions_and_reresearch_enqueue() -> None:
    repo = InMemoryReportRepository()
    queue = InMemoryJobStore()
    sender = FakeTelegramSender()
    bot = OwnerTelegramBot(
        owner_telegram_id=555777,
        sender=sender,
        report_repo=repo,
        queue=queue,
    )
    now = datetime(2026, 12, 24, 5, 0, tzinfo=UTC)

    assert parse_callback_data("bad:prod-1") is None
    assert parse_callback_data("approve:../etc/passwd") is None

    for idx, (action, expected_decision) in enumerate(
        [
            ("approve", "approve"),
            ("reject", "reject"),
            ("watch", "watch"),
            ("reresearch", "re_research"),
        ],
        start=1,
    ):
        res = await bot.handle_update(
            {
                "callback_query": {
                    "id": f"cb-{idx}",
                    "from": {"id": 555777},
                    "data": f"{action}:prod-42",
                }
            },
            now=now,
        )
        assert res.handled is True
        assert res.decision == expected_decision
        assert res.product_id == "prod-42"

    decisions = repo.list_decisions("prod-42")
    assert [d["decision"] for d in decisions] == ["approve", "reject", "watch", "re_research"]
    assert len(sender.callback_answers) == 4
    counts = await queue.counts_by_status()
    assert counts.get("queued") == 1

    # Duplicate re-research click in same hour dedupes cleanly.
    dup_res = await bot.handle_callback_query(
        {"id": "cb-dup", "from": {"id": 555777}, "data": "reresearch:prod-42"},
        now=now,
    )
    assert dup_res.handled is True
    assert (await queue.counts_by_status()).get("queued") == 1

    # Owner /status works cleanly.
    status_res = await bot.handle_message(
        {"from": {"id": 555777}, "text": "/status"},
        status_text="All healthy | Credit $4.97",
    )
    assert status_res.handled is True
    assert sender.sent_messages[-1]["text"] == "All healthy | Credit $4.97"


@pytest.mark.asyncio
async def test_httpx_telegram_sender_redacts_token_on_error() -> None:
    fake_token = "123456789:AAFAKE_SECRET_TOKEN_FOR_TEST_ONLY_XYZ123"

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"ok": False, "description": f"boom {fake_token}"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        sender = HttpxTelegramSender(fake_token, client=client)
        with pytest.raises(RuntimeError) as exc_info:
            await sender.send_message(123, "hello")
        assert fake_token not in str(exc_info.value)
        assert "[REDACTED]" in str(exc_info.value)
