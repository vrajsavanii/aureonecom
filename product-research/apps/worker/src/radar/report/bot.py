"""Owner-only Telegram bot handler with idempotent daily report sending."""

from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Protocol

import httpx

from radar.db import DatabaseBackend
from radar.jobs.queue import JobQueueProtocol
from radar.logging_utils import get_logger, redact_string
from radar.report.formatter import (
    ASIA_KOLKATA,
    DEFAULT_MAX_REPORT_ITEMS,
    DailyReportData,
    FormattedReport,
    format_daily_report,
    sanitize_plain_text,
)

logger = get_logger(__name__)

_CALLBACK_RE = re.compile(r"^(approve|reject|watch|reresearch):([A-Za-z0-9_-]{1,50})$")
_ACTION_TO_DECISION = {
    "approve": "approve",
    "reject": "reject",
    "watch": "watch",
    "reresearch": "re_research",
}


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(tz=UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def parse_callback_data(data: str | None) -> tuple[str, str] | None:
    """Parse validated callback_data like ``approve:<product_id>``."""
    if not data:
        return None
    match = _CALLBACK_RE.match(data.strip())
    if not match:
        return None
    return match.group(1), match.group(2)


class TelegramSender(Protocol):
    """Minimal outbound Telegram Bot API interface (plain text by default)."""

    async def send_message(
        self,
        chat_id: int,
        text: str,
        *,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str | None = None,
    ) -> dict[str, Any]: ...

    async def answer_callback_query(
        self,
        callback_query_id: str,
        text: str,
        *,
        show_alert: bool = False,
    ) -> None: ...


class HttpxTelegramSender:
    """Async Telegram Bot API sender using httpx (never logs bot token)."""

    def __init__(
        self,
        bot_token: str,
        *,
        client: httpx.AsyncClient | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        if not bot_token or not bot_token.strip():
            raise ValueError("TG_BOT_TOKEN must be non-empty")
        self._bot_token = bot_token.strip()
        self._client = client
        self._timeout = timeout_seconds

    def _endpoint(self, method: str) -> str:
        return f"https://api.telegram.org/bot{self._bot_token}/{method}"

    def _scrub_token(self, text: str) -> str:
        scrubbed = text.replace(self._bot_token, "[REDACTED]")
        scrubbed = re.sub(r"/bot[^/\s]+/", "/bot[REDACTED]/", scrubbed)
        return redact_string(scrubbed)

    async def _post(self, method: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = self._endpoint(method)
        try:
            if self._client is not None:
                resp = await self._client.post(url, json=payload, timeout=self._timeout)
            else:
                async with httpx.AsyncClient(timeout=self._timeout) as client:
                    resp = await client.post(url, json=payload)
            resp.raise_for_status()
            data = resp.json()
        except Exception as exc:
            raise RuntimeError(self._scrub_token(f"Telegram API {method} failed: {exc}")) from None
        if not isinstance(data, dict) or not data.get("ok"):
            desc = data.get("description") if isinstance(data, dict) else "unexpected response"
            raise RuntimeError(self._scrub_token(f"Telegram API {method} rejected: {desc}"))
        result = data.get("result")
        return result if isinstance(result, dict) else {}

    async def send_message(
        self,
        chat_id: int,
        text: str,
        *,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "chat_id": chat_id,
            "text": text,
            "disable_web_page_preview": True,
        }
        if parse_mode is not None:
            payload["parse_mode"] = parse_mode
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        return await self._post("sendMessage", payload)

    async def answer_callback_query(
        self,
        callback_query_id: str,
        text: str,
        *,
        show_alert: bool = False,
    ) -> None:
        await self._post(
            "answerCallbackQuery",
            {
                "callback_query_id": callback_query_id,
                "text": text[:200],
                "show_alert": show_alert,
            },
        )


class ReportRepository(Protocol):
    """Persistence contract for reports(report_date) idempotency and decisions."""

    async def get_report(self, report_date: date) -> dict[str, Any] | None: ...

    async def save_report_if_absent(self, report_date: date, body: dict[str, Any]) -> bool: ...

    async def mark_report_sent(self, report_date: date, sent_at: datetime) -> None: ...

    async def record_decision(
        self,
        product_id: str,
        decision: str,
        created_at: datetime,
    ) -> dict[str, Any]: ...


class InMemoryReportRepository:
    """Thread-safe offline repository mirroring ``reports`` and ``decisions`` tables."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._reports: dict[date, dict[str, Any]] = {}
        self._decisions: list[dict[str, Any]] = []

    async def get_report(self, report_date: date) -> dict[str, Any] | None:
        with self._lock:
            row = self._reports.get(report_date)
            return dict(row) if row is not None else None

    async def save_report_if_absent(self, report_date: date, body: dict[str, Any]) -> bool:
        with self._lock:
            if report_date in self._reports:
                return False
            self._reports[report_date] = {
                "report_date": report_date.isoformat(),
                "body": json.loads(json.dumps(body, default=str)),
                "sent_at": None,
            }
            return True

    async def mark_report_sent(self, report_date: date, sent_at: datetime) -> None:
        ts = _utc_now(sent_at)
        with self._lock:
            if report_date not in self._reports:
                raise KeyError(f"Report for {report_date.isoformat()} not found")
            self._reports[report_date]["sent_at"] = ts.isoformat()

    async def record_decision(
        self,
        product_id: str,
        decision: str,
        created_at: datetime,
    ) -> dict[str, Any]:
        ts = _utc_now(created_at)
        record = {
            "product_id": product_id,
            "decision": decision,
            "created_at": ts.isoformat(),
        }
        with self._lock:
            self._decisions.append(record)
        return dict(record)

    def list_decisions(self, product_id: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            if product_id is None:
                return [dict(row) for row in self._decisions]
            return [dict(row) for row in self._decisions if row["product_id"] == product_id]

    def list_reports(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(row) for row in self._reports.values()]


class PostgresReportRepository:
    """Postgres repository backed by ``reports`` and ``decisions`` tables."""

    def __init__(self, pool: DatabaseBackend) -> None:
        self._pool = pool

    async def get_report(self, report_date: date) -> dict[str, Any] | None:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(
                "SELECT report_date, body, sent_at FROM reports WHERE report_date = %s",
                (report_date,),
            )
            row = await cur.fetchone()
        if row is None:
            return None
        return {
            "report_date": row[0].isoformat() if isinstance(row[0], date) else str(row[0]),
            "body": dict(row[1]) if isinstance(row[1], dict) else row[1],
            "sent_at": row[2].isoformat() if row[2] is not None else None,
        }

    async def save_report_if_absent(self, report_date: date, body: dict[str, Any]) -> bool:
        serialized = json.dumps(body, default=str)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                """
                INSERT INTO reports (report_date, body, sent_at)
                VALUES (%s, %s::jsonb, NULL)
                ON CONFLICT (report_date) DO NOTHING
                RETURNING report_date
                """,
                (report_date, serialized),
            )
            return await cur.fetchone() is not None

    async def mark_report_sent(self, report_date: date, sent_at: datetime) -> None:
        ts = _utc_now(sent_at)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                "UPDATE reports SET sent_at = %s WHERE report_date = %s",
                (ts, report_date),
            )

    async def record_decision(
        self,
        product_id: str,
        decision: str,
        created_at: datetime,
    ) -> dict[str, Any]:
        ts = _utc_now(created_at)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                """
                INSERT INTO decisions (product_id, decision, created_at)
                VALUES (%s, %s, %s)
                RETURNING id, product_id, decision, created_at
                """,
                (product_id, decision, ts),
            )
            row = await cur.fetchone()
        return {
            "id": str(row[0]),
            "product_id": str(row[1]),
            "decision": str(row[2]),
            "created_at": _utc_now(row[3]).isoformat(),
        }


@dataclass(frozen=True)
class SendReportResult:
    """Outcome of attempting to send the idempotent daily report."""

    sent: bool
    report_date: date
    reason: str
    formatted: FormattedReport | None = None
    message_id: int | None = None


@dataclass(frozen=True)
class BotActionResult:
    """Outcome of handling an incoming Telegram message or callback query."""

    handled: bool
    ignored_reason: str | None = None
    action: str | None = None
    product_id: str | None = None
    decision: str | None = None
    queued_job_id: int | None = None
    reply_text: str | None = None


def _extract_from_user_id(payload: dict[str, Any]) -> int | None:
    user = payload.get("from")
    if not isinstance(user, dict):
        return None
    uid = user.get("id")
    if isinstance(uid, bool) or not isinstance(uid, int):
        return None
    return uid


class OwnerTelegramBot:
    """Owner-only Telegram bot for reports, alerts, and decision callbacks.

    SECURITY: Every incoming message and callback query checks
    ``from.id == owner_telegram_id``. Non-owner events are silently ignored
    with zero replies, zero DB writes, and zero queued jobs.
    """

    def __init__(
        self,
        *,
        owner_telegram_id: int,
        sender: TelegramSender,
        report_repo: ReportRepository,
        queue: JobQueueProtocol | None = None,
        max_report_items: int = DEFAULT_MAX_REPORT_ITEMS,
    ) -> None:
        if isinstance(owner_telegram_id, bool) or not isinstance(owner_telegram_id, int):
            raise ValueError("owner_telegram_id must be an integer")
        if owner_telegram_id <= 0:
            raise ValueError("owner_telegram_id must be a positive Telegram user ID")
        self.owner_telegram_id = owner_telegram_id
        self._sender = sender
        self._repo = report_repo
        self._queue = queue
        self._max_report_items = max_report_items

    def is_owner(self, user_id: int | None) -> bool:
        return (
            not isinstance(user_id, bool)
            and isinstance(user_id, int)
            and user_id == self.owner_telegram_id
        )

    async def send_daily_report(
        self,
        data: DailyReportData,
        *,
        now: datetime | None = None,
    ) -> SendReportResult:
        """Send today's report once; never resend after restart once ``sent_at`` is set."""
        existing = await self._repo.get_report(data.report_date)
        if existing is not None and existing.get("sent_at") is not None:
            return SendReportResult(
                sent=False,
                report_date=data.report_date,
                reason="already_sent",
            )

        formatted = format_daily_report(data, max_items=self._max_report_items)
        body = {
            "report_date": data.report_date.isoformat(),
            "text": formatted.text,
            "top_product_ids": list(formatted.top_product_ids),
            "new_count": data.new_count,
            "duplicate_count": data.duplicate_count,
            "scraped_count": data.scraped_count,
            "waiting_count": data.waiting_count,
            "credit_left_usd": str(data.credit_left_usd) if data.credit_left_usd is not None else None,
            "held": {
                "unclear_price": data.held.unclear_price,
                "possible_duplicate": data.held.possible_duplicate,
                "missing_price": data.held.missing_price,
            },
        }

        if existing is None:
            inserted = await self._repo.save_report_if_absent(data.report_date, body)
            if not inserted:
                rechecked = await self._repo.get_report(data.report_date)
                if rechecked is not None and rechecked.get("sent_at") is not None:
                    return SendReportResult(
                        sent=False,
                        report_date=data.report_date,
                        reason="already_sent",
                    )

        response = await self._sender.send_message(
            self.owner_telegram_id,
            formatted.text,
            reply_markup=formatted.reply_markup,
            parse_mode=formatted.parse_mode,
        )
        sent_at = _utc_now(now)
        await self._repo.mark_report_sent(data.report_date, sent_at)
        message_id = response.get("message_id") if isinstance(response, dict) else None
        return SendReportResult(
            sent=True,
            report_date=data.report_date,
            reason="sent",
            formatted=formatted,
            message_id=int(message_id) if isinstance(message_id, int) else None,
        )

    async def handle_callback_query(
        self,
        callback_query: dict[str, Any],
        *,
        now: datetime | None = None,
    ) -> BotActionResult:
        """Handle inline decision buttons; strictly ignore non-owners."""
        user_id = _extract_from_user_id(callback_query)
        if not self.is_owner(user_id):
            logger.warning("Ignored Telegram callback from non-owner")
            return BotActionResult(handled=False, ignored_reason="unauthorized_user")

        cb_id = str(callback_query.get("id") or "")
        raw_data = callback_query.get("data")
        parsed = parse_callback_data(raw_data if isinstance(raw_data, str) else None)
        if parsed is None:
            if cb_id:
                await self._sender.answer_callback_query(
                    cb_id,
                    "Unknown action.",
                    show_alert=True,
                )
            return BotActionResult(handled=False, ignored_reason="invalid_callback_data")

        action, product_id = parsed
        decision = _ACTION_TO_DECISION[action]
        ts = _utc_now(now)
        await self._repo.record_decision(product_id, decision, ts)

        queued_job_id: int | None = None
        if action == "reresearch":
            if self._queue is None:
                reply = f"Recorded re-research request for {product_id} (queue offline)."
            else:
                hour_bucket = ts.astimezone(ASIA_KOLKATA).strftime("%Y%m%d%H")
                dedupe_key = f"owner_reresearch:{product_id}:{hour_bucket}"
                job = await self._queue.enqueue(
                    "research_product",
                    {"product_id": product_id, "trigger": "owner_request"},
                    dedupe_key=dedupe_key,
                    priority=10,
                    run_after=ts,
                )
                queued_job_id = job.id
                reply = f"Queued re-research for {product_id} (job #{job.id})."
        elif action == "approve":
            reply = f"Approved {product_id}."
        elif action == "reject":
            reply = f"Rejected {product_id}."
        else:
            reply = f"Watching {product_id}."

        if cb_id:
            await self._sender.answer_callback_query(cb_id, reply)

        return BotActionResult(
            handled=True,
            action=action,
            product_id=product_id,
            decision=decision,
            queued_job_id=queued_job_id,
            reply_text=reply,
        )

    async def handle_message(
        self,
        message: dict[str, Any],
        *,
        status_text: str | None = None,
    ) -> BotActionResult:
        """Handle incoming owner text commands; strictly ignore non-owners."""
        user_id = _extract_from_user_id(message)
        if not self.is_owner(user_id):
            logger.warning("Ignored Telegram message from non-owner")
            return BotActionResult(handled=False, ignored_reason="unauthorized_user")

        raw_text = message.get("text")
        command = sanitize_plain_text(raw_text if isinstance(raw_text, str) else "", max_length=64)
        cmd_token = command.split(" ", 1)[0].lower()

        if cmd_token == "/status":
            reply = sanitize_plain_text(
                status_text or "AUREON Radar online. Open dashboard for details.",
                max_length=500,
            )
        elif cmd_token in {"/help", "/start"}:
            reply = "Commands: /status — show radar health summary. Use report buttons to decide."
        else:
            reply = "Owner command not recognized. Send /status or /help."

        await self._sender.send_message(
            self.owner_telegram_id,
            reply,
            parse_mode=None,
        )
        return BotActionResult(handled=True, action=cmd_token, reply_text=reply)

    async def handle_update(
        self,
        update: dict[str, Any],
        *,
        now: datetime | None = None,
        status_text: str | None = None,
    ) -> BotActionResult:
        """Dispatch a Telegram Update dict safely (owner-only)."""
        if "callback_query" in update and isinstance(update["callback_query"], dict):
            return await self.handle_callback_query(update["callback_query"], now=now)
        if "message" in update and isinstance(update["message"], dict):
            return await self.handle_message(update["message"], status_text=status_text)
        return BotActionResult(handled=False, ignored_reason="unsupported_update")
