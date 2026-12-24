"""Provider circuit breaker opening after 3 consecutive failures."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from enum import StrEnum

from radar.logging_utils import get_logger, redact_string
from radar.providers.models import CircuitOpenError

__all__ = [
    "DEFAULT_COOLDOWN_SECONDS",
    "DEFAULT_FAILURE_THRESHOLD",
    "BreakerState",
    "CircuitBreaker",
]

DEFAULT_FAILURE_THRESHOLD = 3
DEFAULT_COOLDOWN_SECONDS = 1800.0

logger = get_logger(__name__)


class BreakerState(StrEnum):
    """Circuit breaker states."""

    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


class CircuitBreaker:
    """Opens after ``failure_threshold`` consecutive failures and emits an alert flag."""

    def __init__(
        self,
        name: str,
        *,
        failure_threshold: int = DEFAULT_FAILURE_THRESHOLD,
        cooldown_seconds: float = DEFAULT_COOLDOWN_SECONDS,
        clock: Callable[[], datetime] | None = None,
        on_alert: Callable[[str, str], None] | None = None,
    ) -> None:
        if failure_threshold < 1:
            raise ValueError("failure_threshold must be >= 1")
        if cooldown_seconds < 0:
            raise ValueError("cooldown_seconds must be >= 0")
        self.name = name
        self.failure_threshold = failure_threshold
        self.cooldown = timedelta(seconds=cooldown_seconds)
        self._clock = clock or (lambda: datetime.now(UTC))
        self._on_alert = on_alert

        self.state: BreakerState = BreakerState.CLOSED
        self.consecutive_failures: int = 0
        self.last_error: str | None = None
        self.opened_at: datetime | None = None
        self.alert_emitted: bool = False

    def allow_request(self) -> bool:
        """Return True if a request may proceed; transitions OPEN -> HALF_OPEN after cooldown."""
        if self.state == BreakerState.CLOSED:
            return True
        if self.state == BreakerState.HALF_OPEN:
            return True
        if self.opened_at is not None and (self._clock() - self.opened_at) >= self.cooldown:
            self.state = BreakerState.HALF_OPEN
            return True
        return False

    def ensure_closed(self) -> None:
        """Raise ``CircuitOpenError`` if requests are currently blocked."""
        if not self.allow_request():
            raise CircuitOpenError(
                f"Circuit breaker '{self.name}' is OPEN after {self.consecutive_failures} "
                f"consecutive failures (last_error={self.last_error!r})"
            )

    def record_success(self) -> None:
        """Reset breaker health after a successful provider call."""
        self.state = BreakerState.CLOSED
        self.consecutive_failures = 0
        self.last_error = None
        self.opened_at = None
        self.alert_emitted = False

    def record_failure(self, error: str | BaseException) -> bool:
        """Record a failure; returns True if this call opened (or re-opened) the breaker."""
        redacted = redact_string(str(error))
        self.consecutive_failures += 1
        self.last_error = redacted
        should_open = (
            self.state == BreakerState.HALF_OPEN
            or self.consecutive_failures >= self.failure_threshold
        )
        if should_open:
            newly_opened = self.state != BreakerState.OPEN
            self.state = BreakerState.OPEN
            self.opened_at = self._clock()
            self.alert_emitted = True
            logger.error(
                "Provider circuit breaker opened",
                extra={
                    "provider": self.name,
                    "consecutive_failures": self.consecutive_failures,
                    "last_error": redacted,
                    "alert_emitted": True,
                },
            )
            if newly_opened and self._on_alert is not None:
                self._on_alert(self.name, redacted)
            return newly_opened
        return False

    def reset(self) -> None:
        """Manually reset the breaker to CLOSED."""
        self.state = BreakerState.CLOSED
        self.consecutive_failures = 0
        self.last_error = None
        self.opened_at = None
        self.alert_emitted = False
