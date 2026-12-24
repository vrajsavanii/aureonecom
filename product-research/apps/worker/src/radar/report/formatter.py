"""Exact CLAUDE.md section 11 daily Telegram report formatter (plain-text safe)."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

ASIA_KOLKATA = ZoneInfo("Asia/Kolkata")
DEFAULT_MAX_REPORT_ITEMS = 5
TELEGRAM_MAX_MESSAGE_LENGTH = 4096

DemandStatusLiteral = Literal["SHOWN", "NOT_SHOWN", "NOT_CHECKED"]
PriceBasisLiteral = Literal["exact", "similar"]

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_WHITESPACE_RE = re.compile(r"\s+")
_ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
_SAFE_PRODUCT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,50}$")
_ALLOWED_AMAZON_HOSTS = frozenset({"amazon.in", "www.amazon.in"})


def sanitize_plain_text(value: str | None, *, max_length: int = 160) -> str:
    """Strip control chars and collapse whitespace for safe plain-text Telegram output."""
    if value is None:
        return "Unknown"
    cleaned = _CONTROL_CHAR_RE.sub("", str(value))
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    if not cleaned:
        return "Unknown"
    if len(cleaned) > max_length:
        return cleaned[: max(1, max_length - 1)].rstrip() + "…"
    return cleaned


def _format_decimal_money(value: Decimal | None, *, prefix: str, places: str = "0.01") -> str:
    if value is None:
        return "Unknown"
    if isinstance(value, (bool, float)):
        raise TypeError("Money values must be Decimal, not float or bool")
    quantized = value.quantize(Decimal(places), rounding=ROUND_HALF_UP)
    if places == "0.01" and quantized == quantized.to_integral_value():
        return f"{prefix}{int(quantized)}"
    return f"{prefix}{quantized}"


def _format_inr(value: Decimal | None) -> str:
    if value is None:
        return "Unknown"
    return _format_decimal_money(value, prefix="₹", places="0.01")


def _format_usd(value: Decimal | None) -> str:
    if value is None:
        return "Unknown"
    return _format_decimal_money(value, prefix="$", places="0.01")


def _format_margin_pct(value: Decimal | None) -> str:
    if value is None:
        return "Unknown"
    if isinstance(value, (bool, float)):
        raise TypeError("Margin values must be Decimal, not float or bool")
    pct = (value * Decimal("100")).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    return f"{pct}%"


def _format_score(value: Decimal | None) -> str:
    if value is None:
        return "Unknown"
    if isinstance(value, (bool, float)):
        raise TypeError("Score values must be Decimal, not float or bool")
    rounded = value.quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    if value == rounded:
        return str(int(rounded))
    return str(value.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP))


def _format_completeness(value: Decimal | float | None) -> str:
    if value is None:
        return "Unknown"
    if isinstance(value, bool):
        raise TypeError("Completeness cannot be a bool")
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    pct = (dec * Decimal("100")).quantize(Decimal("1"), rounding=ROUND_HALF_UP)
    return f"{int(pct)}%"


def _format_scraped_date(value: date | datetime | str | None) -> str:
    if value is None:
        return "Unknown"
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.date().isoformat()
        return value.astimezone(ASIA_KOLKATA).date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return sanitize_plain_text(str(value), max_length=32)


def validate_amazon_url(url: str | None, asin: str | None = None) -> str | None:
    """Return a verified https://www.amazon.in URL or None (blocks non-Amazon/JS schemes)."""
    if url:
        candidate = url.strip()
        parsed = urlsplit(candidate)
        if (
            parsed.scheme == "https"
            and parsed.hostname is not None
            and parsed.hostname.lower() in _ALLOWED_AMAZON_HOSTS
            and not parsed.username
            and not parsed.password
        ):
            return candidate
    if asin:
        normalized_asin = asin.strip().upper()
        if _ASIN_RE.match(normalized_asin):
            return f"https://www.amazon.in/dp/{normalized_asin}"
    return None


@dataclass(frozen=True)
class OpportunityCard:
    """Single ranked opportunity rendered in the daily Telegram report."""

    product_id: str
    title: str
    score: Decimal | None = None
    cost_inr: Decimal | None = None
    market_price_inr: Decimal | None = None
    price_basis: PriceBasisLiteral | str | None = None
    net_profit_inr: Decimal | None = None
    margin_pct: Decimal | None = None
    demand_text: str | None = None
    demand_status: DemandStatusLiteral | str | None = None
    asin: str | None = None
    amazon_url: str | None = None
    scraped_at: date | datetime | str | None = None
    close_matches: int | None = None
    median_reviews: int | None = None
    flags: tuple[str, ...] = ()
    data_completeness: Decimal | float | None = None
    qualifies: bool = True


@dataclass(frozen=True)
class HeldSummary:
    """Summary counts for held posts shown at the bottom of the daily report."""

    unclear_price: int = 0
    possible_duplicate: int = 0
    missing_price: int = 0


@dataclass(frozen=True)
class DailyReportData:
    """Inputs required to render the 09:00 Asia/Kolkata Telegram digest."""

    report_date: date
    new_count: int = 0
    duplicate_count: int = 0
    scraped_count: int = 0
    waiting_count: int = 0
    credit_left_usd: Decimal | None = None
    opportunities: tuple[OpportunityCard, ...] = ()
    held: HeldSummary = field(default_factory=HeldSummary)


@dataclass(frozen=True)
class FormattedReport:
    """Rendered plain-text Telegram message plus inline keyboard specs."""

    report_date: date
    text: str
    parse_mode: None
    top_product_ids: tuple[str, ...]
    inline_keyboards: dict[str, dict[str, list[list[dict[str, str]]]]]
    reply_markup: dict[str, list[list[dict[str, str]]]] | None
    truncated: bool = False


def build_inline_keyboard(item: OpportunityCard) -> dict[str, list[list[dict[str, str]]]]:
    """Build Telegram Bot API inline keyboard JSON spec for one opportunity.

    Buttons match CLAUDE.md section 11:
    [Amazon link] [Approve] [Reject] [Watch] [Re-research]
    """
    product_id = item.product_id.strip()
    if not _SAFE_PRODUCT_ID_RE.match(product_id):
        raise ValueError(f"Unsafe product_id for callback_data: {product_id!r}")

    safe_url = validate_amazon_url(item.amazon_url, item.asin)
    row_top: list[dict[str, str]] = []
    if safe_url is not None:
        row_top.append({"text": "Amazon link", "url": safe_url})
    row_top.append({"text": "Approve", "callback_data": f"approve:{product_id}"})
    row_top.append({"text": "Reject", "callback_data": f"reject:{product_id}"})

    row_bottom: list[dict[str, str]] = [
        {"text": "Watch", "callback_data": f"watch:{product_id}"},
        {"text": "Re-research", "callback_data": f"reresearch:{product_id}"},
    ]

    for row in (row_top, row_bottom):
        for btn in row:
            cb = btn.get("callback_data")
            if cb is not None and len(cb.encode("utf-8")) > 64:
                raise ValueError(f"Telegram callback_data exceeds 64 bytes: {cb!r}")

    return {"inline_keyboard": [row_top, row_bottom]}


def _format_demand_line(item: OpportunityCard) -> str:
    asin_display = sanitize_plain_text(item.asin, max_length=20) if item.asin else "Unknown"
    scraped_display = _format_scraped_date(item.scraped_at)
    status = (item.demand_status or "").upper() if item.demand_status else None

    if item.demand_text:
        badge = sanitize_plain_text(item.demand_text, max_length=80)
    elif status == "NOT_SHOWN":
        badge = "Unknown (badge not shown; not zero sales)"
    elif status == "NOT_CHECKED":
        badge = "Unknown (not checked)"
    else:
        badge = "Unknown"

    return f"Demand: {badge} ({asin_display}, scraped {scraped_display})"


def _format_competition_line(item: OpportunityCard) -> str:
    close = "Unknown" if item.close_matches is None else str(item.close_matches)
    reviews = "Unknown" if item.median_reviews is None else str(item.median_reviews)
    return f"Competition: {close} close matches, median {reviews} reviews"


def _format_opportunity_block(rank: int, item: OpportunityCard) -> list[str]:
    title = sanitize_plain_text(item.title, max_length=120)
    score_str = _format_score(item.score)
    completeness_str = _format_completeness(item.data_completeness)
    cost_str = _format_inr(item.cost_inr)
    market_str = _format_inr(item.market_price_inr)
    basis_str = sanitize_plain_text(item.price_basis, max_length=24) if item.price_basis else "Unknown"
    net_str = _format_inr(item.net_profit_inr)
    margin_str = _format_margin_pct(item.margin_pct)
    flags_clean = [sanitize_plain_text(f, max_length=40) for f in item.flags if f and f.strip()]
    flags_str = ", ".join(flags_clean) if flags_clean else "none"

    score_line = f"Score {score_str}"
    if item.data_completeness is not None:
        score_line = f"{score_line} | Completeness {completeness_str}"
    else:
        score_line = f"{score_line} | Completeness Unknown"

    return [
        f"{rank}. {title}",
        score_line,
        f"Cost {cost_str} | Market {market_str} ({basis_str}) | Net {net_str} ({margin_str})",
        _format_demand_line(item),
        _format_competition_line(item),
        f"Flags: {flags_str}",
    ]


def _select_top_opportunities(
    opportunities: Sequence[OpportunityCard],
    *,
    max_items: int,
) -> list[OpportunityCard]:
    qualifying = [item for item in opportunities if item.qualifies]
    qualifying.sort(
        key=lambda item: (
            item.score is not None,
            item.score if item.score is not None else Decimal("-1"),
            item.net_profit_inr if item.net_profit_inr is not None else Decimal("-1"),
        ),
        reverse=True,
    )
    return qualifying[:max_items]


def _format_held_line(held: HeldSummary) -> str:
    base = f"Held: unclear price {held.unclear_price}, possible duplicate {held.possible_duplicate}"
    if held.missing_price > 0:
        return f"{base}, missing price {held.missing_price}"
    return base


def format_daily_report(
    data: DailyReportData,
    *,
    max_items: int = DEFAULT_MAX_REPORT_ITEMS,
    max_length: int = TELEGRAM_MAX_MESSAGE_LENGTH,
) -> FormattedReport:
    """Render the exact CLAUDE.md section 11 report in safe plain text (parse_mode=None)."""
    if max_items < 1:
        raise ValueError("max_items must be >= 1")

    top_items = _select_top_opportunities(data.opportunities, max_items=max_items)
    header = f"AUREON Radar | {data.report_date.isoformat()}"
    credit_str = _format_usd(data.credit_left_usd)
    counters = (
        f"New {data.new_count} | Duplicates {data.duplicate_count} | "
        f"Scraped {data.scraped_count} | Waiting {data.waiting_count} | "
        f"Credit left {credit_str}"
    )
    held_line = _format_held_line(data.held)
    disclaimer = "Note: Score is a ranking aid, not a sales forecast."

    blocks: list[str] = [header, counters, ""]
    keyboards: dict[str, dict[str, list[list[dict[str, str]]]]] = {}

    if not top_items:
        blocks.append("No qualifying opportunities today.")
        blocks.append("")
    else:
        for rank, item in enumerate(top_items, start=1):
            block_lines = _format_opportunity_block(rank, item)
            blocks.append("\n".join(block_lines))
            blocks.append("")
            keyboards[item.product_id] = build_inline_keyboard(item)

    blocks.append(held_line)
    blocks.append(disclaimer)
    text = "\n".join(blocks).strip()

    truncated = False
    if len(text) > max_length:
        truncated = True
        suffix = f"\n…\n{held_line}"
        keep = max(0, max_length - len(suffix))
        text = text[:keep].rstrip() + suffix

    reply_markup: dict[str, list[list[dict[str, str]]]] | None = None
    if len(top_items) == 1:
        reply_markup = keyboards[top_items[0].product_id]
    elif top_items:
        # Combined compact keyboard attaches buttons per ranked product in order.
        combined_rows: list[list[dict[str, str]]] = []
        for rank, item in enumerate(top_items, start=1):
            kb = keyboards[item.product_id]["inline_keyboard"]
            for row_idx, row in enumerate(kb):
                if row_idx == 0:
                    prefixed = [
                        {**btn, "text": f"#{rank} {btn['text']}"}
                        if btn.get("text") == "Amazon link"
                        else btn
                        for btn in row
                    ]
                    combined_rows.append(prefixed)
                else:
                    combined_rows.append(row)
        reply_markup = {"inline_keyboard": combined_rows}

    return FormattedReport(
        report_date=data.report_date,
        text=text,
        parse_mode=None,
        top_product_ids=tuple(item.product_id for item in top_items),
        inline_keyboards=keyboards,
        reply_markup=reply_markup,
        truncated=truncated,
    )
