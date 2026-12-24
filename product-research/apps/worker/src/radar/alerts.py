"""Worker heartbeat tracking and cooldown-deduplicated operational alerts."""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Literal, Protocol

from radar.logging_utils import get_logger, redact_string

logger = get_logger(__name__)

AlertSeverity = Literal["warning", "critical"]


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(tz=UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


@dataclass(frozen=True)
class AlertThresholds:
    """Configurable thresholds for the 5 operational alert rules."""

    max_ingest_age_minutes: int = 180
    max_dead_jobs: int = 0
    credit_warning_pct: Decimal = Decimal("0.80")
    credit_critical_pct: Decimal = Decimal("0.95")
    rate_card_max_age_days: int = 90
    cooldown_seconds: int = 6 * 3600


@dataclass(frozen=True)
class HeartbeatRecord:
    """Snapshot recorded periodically by the worker process."""

    worker_id: str
    last_seen_at: datetime
    last_ingest_at: datetime | None = None
    status: str = "ok"
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SystemSnapshot:
    """Inputs evaluated by ``evaluate_alerts``."""

    now: datetime
    last_ingest_at: datetime | None = None
    dead_jobs_count: int = 0
    circuit_breaker_open: bool = False
    circuit_breaker_provider: str | None = None
    circuit_breaker_error: str | None = None
    monthly_credit_usd: Decimal = Decimal("5.00")
    monthly_spent_usd: Decimal = Decimal("0.00")
    rate_card_effective_date: date | None = None
    paused: bool = False


@dataclass(frozen=True)
class AlertEvent:
    """Single active alert produced by the evaluator."""

    code: str
    severity: AlertSeverity
    title: str
    message: str
    dedupe_key: str
    detected_at: datetime

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "severity": self.severity,
            "title": self.title,
            "message": redact_string(self.message),
            "dedupe_key": self.dedupe_key,
            "detected_at": _utc_now(self.detected_at).isoformat(),
        }


class AlertSender(Protocol):
    async def send_message(
        self,
        chat_id: int,
        text: str,
        *,
        reply_markup: dict[str, Any] | None = None,
        parse_mode: str | None = None,
    ) -> dict[str, Any]: ...


class InMemoryHeartbeatStore:
    """Offline heartbeat store mirroring ``settings['worker_heartbeat']``."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._record: HeartbeatRecord | None = None

    def record(self, heartbeat: HeartbeatRecord) -> None:
        with self._lock:
            self._record = heartbeat

    def get(self) -> HeartbeatRecord | None:
        with self._lock:
            return self._record


def is_heartbeat_stale(
    heartbeat: HeartbeatRecord | None,
    *,
    now: datetime | None = None,
    max_age_seconds: int = 1800,
) -> bool:
    """Return True when heartbeat is missing or older than ``max_age_seconds``."""
    if heartbeat is None:
        return True
    ts = _utc_now(now)
    last_seen = _utc_now(heartbeat.last_seen_at)
    return (ts - last_seen) > timedelta(seconds=max_age_seconds)


def evaluate_alerts(
    snapshot: SystemSnapshot,
    *,
    thresholds: AlertThresholds | None = None,
) -> list[AlertEvent]:
    """Evaluate all 5 operational alert rules cleanly with Decimal budget math."""
    cfg = thresholds or AlertThresholds()
    now = _utc_now(snapshot.now)
    alerts: list[AlertEvent] = []

    # 1. Stopped ingestion (suppressed only when intentionally paused by owner).
    if not snapshot.paused:
        if snapshot.last_ingest_at is None:
            alerts.append(
                AlertEvent(
                    code="ingestion_stopped",
                    severity="warning",
                    title="Ingestion has not recorded a message yet",
                    message="No ingested Telegram message timestamp is recorded while radar is active.",
                    dedupe_key="ingestion_stopped:global",
                    detected_at=now,
                )
            )
        else:
            last_ingest = _utc_now(snapshot.last_ingest_at)
            age_minutes = (now - last_ingest).total_seconds() / 60.0
            if age_minutes > cfg.max_ingest_age_minutes:
                alerts.append(
                    AlertEvent(
                        code="ingestion_stopped",
                        severity="warning",
                        title="Telegram ingestion stopped",
                        message=(
                            f"No new ingest activity for {int(age_minutes)} min "
                            f"(limit {cfg.max_ingest_age_minutes} min)."
                        ),
                        dedupe_key="ingestion_stopped:global",
                        detected_at=now,
                    )
                )

    # 2. Dead jobs in queue.
    if snapshot.dead_jobs_count > cfg.max_dead_jobs:
        alerts.append(
            AlertEvent(
                code="dead_jobs",
                severity="critical",
                title="Dead jobs detected",
                message=(
                    f"{snapshot.dead_jobs_count} job(s) reached dead status "
                    f"(allowed max {cfg.max_dead_jobs})."
                ),
                dedupe_key="dead_jobs:global",
                detected_at=now,
            )
        )

    # 3. Provider circuit breaker open.
    if snapshot.circuit_breaker_open:
        provider = snapshot.circuit_breaker_provider or "unknown"
        err = redact_string(snapshot.circuit_breaker_error or "no error detail")
        alerts.append(
            AlertEvent(
                code="circuit_breaker_open",
                severity="critical",
                title="Scraper circuit breaker open",
                message=f"Provider {provider} circuit breaker is open. Last error: {err}",
                dedupe_key=f"circuit_breaker_open:{provider}",
                detected_at=now,
            )
        )

    # 4. Monthly credit >= 80% used (exact Decimal ratio).
    limit = snapshot.monthly_credit_usd
    spent = snapshot.monthly_spent_usd
    if isinstance(limit, float) or isinstance(spent, float):
        raise TypeError("Budget values must be Decimal, not float")
    if limit > Decimal("0"):
        used_ratio = spent / limit
        if used_ratio >= cfg.credit_warning_pct:
            pct_display = (used_ratio * Decimal("100")).quantize(
                Decimal("0.1"), rounding=ROUND_HALF_UP
            )
            severity: AlertSeverity = (
                "critical" if used_ratio >= cfg.credit_critical_pct else "warning"
            )
            alerts.append(
                AlertEvent(
                    code="credit_80pct",
                    severity=severity,
                    title=f"Monthly Apify credit at {pct_display}%",
                    message=(
                        f"Spent ${spent.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)} "
                        f"of ${limit.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)} "
                        f"({pct_display}%). Remaining jobs will queue once exhausted."
                    ),
                    dedupe_key="credit_80pct:global",
                    detected_at=now,
                )
            )

    # 5. Rate card > 90 days stale.
    if snapshot.rate_card_effective_date is not None:
        age_days = (now.date() - snapshot.rate_card_effective_date).days
        if age_days > cfg.rate_card_max_age_days:
            alerts.append(
                AlertEvent(
                    code="rate_card_stale",
                    severity="warning",
                    title="Rate card is stale",
                    message=(
                        f"rate_card.yaml effective_date "
                        f"{snapshot.rate_card_effective_date.isoformat()} is {age_days} days old "
                        f"(limit {cfg.rate_card_max_age_days} days). Re-verify Seller Central fees."
                    ),
                    dedupe_key="rate_card_stale:global",
                    detected_at=now,
                )
            )

    return alerts


class AlertDispatcher:
    """Cooldown-deduplicating dispatcher that sends redacted owner alerts."""

    def __init__(
        self,
        *,
        cooldown_seconds: int = 6 * 3600,
        sender: AlertSender | None = None,
        owner_telegram_id: int | None = None,
    ) -> None:
        if cooldown_seconds < 0:
            raise ValueError("cooldown_seconds must be >= 0")
        self._cooldown = timedelta(seconds=cooldown_seconds)
        self._sender = sender
        self._owner_telegram_id = owner_telegram_id
        self._lock = threading.Lock()
        self._last_sent: dict[str, datetime] = {}

    def filter_for_dispatch(
        self,
        alerts: list[AlertEvent],
        *,
        now: datetime | None = None,
    ) -> list[AlertEvent]:
        """Return only alerts outside cooldown; clears resolved alerts so recurrence fires."""
        ts = _utc_now(now)
        active_keys = {alert.dedupe_key for alert in alerts}
        to_send: list[AlertEvent] = []
        with self._lock:
            # Drop resolved keys so a future recurrence triggers immediately.
            for key in list(self._last_sent):
                if key not in active_keys:
                    del self._last_sent[key]
            for alert in alerts:
                previous = self._last_sent.get(alert.dedupe_key)
                if previous is None or (ts - previous) >= self._cooldown:
                    to_send.append(alert)
                    self._last_sent[alert.dedupe_key] = ts
        return to_send

    async def dispatch(
        self,
        alerts: list[AlertEvent],
        *,
        now: datetime | None = None,
    ) -> list[AlertEvent]:
        """Filter alerts by cooldown and send owner-only plain-text notifications."""
        due = self.filter_for_dispatch(alerts, now=now)
        if not due or self._sender is None or not self._owner_telegram_id:
            return due

        for alert in due:
            text = redact_string(
                f"[AUREON ALERT | {alert.severity.upper()}] {alert.title}\n{alert.message}"
            )
            await self._sender.send_message(
                self._owner_telegram_id,
                text,
                parse_mode=None,
            )
            logger.warning(
                "Dispatched owner alert",
                extra={"alert_code": alert.code, "severity": alert.severity},
            )
        return due
