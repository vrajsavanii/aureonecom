"""Decimal budget guard enforcing daily/monthly Apify spending limits."""

from __future__ import annotations

from decimal import ROUND_DOWN, Decimal

from radar.providers.models import BudgetExceededError

__all__ = [
    "BudgetGuard",
    "calculate_daily_budget",
]

_USD_QUANT = Decimal("0.000001")
_ZERO = Decimal("0")


def _require_decimal(value: Decimal, field_name: str) -> Decimal:
    if isinstance(value, bool) or not isinstance(value, Decimal):
        raise TypeError(f"{field_name} must be a Decimal, got {type(value).__name__}")
    return value


def calculate_daily_budget(
    monthly_credit_usd: Decimal,
    spent_usd: Decimal,
    days_left: int,
) -> Decimal:
    """Compute ``(monthly_credit - spent) / days_left`` rounded down to micro-USD."""
    credit = _require_decimal(monthly_credit_usd, "monthly_credit_usd")
    spent = _require_decimal(spent_usd, "spent_usd")
    if credit < _ZERO:
        raise ValueError("monthly_credit_usd cannot be negative")
    if spent < _ZERO:
        raise ValueError("spent_usd cannot be negative")
    if isinstance(days_left, bool) or not isinstance(days_left, int) or days_left <= 0:
        raise ValueError("days_left must be a positive integer")
    remaining = max(_ZERO, credit - spent)
    return (remaining / Decimal(days_left)).quantize(_USD_QUANT, rounding=ROUND_DOWN)


class BudgetGuard:
    """Prevents overspending monthly and daily Apify credit budgets."""

    def __init__(
        self,
        *,
        monthly_credit_usd: Decimal = Decimal("5.00"),
        spent_usd: Decimal = Decimal("0"),
        spent_today_usd: Decimal = Decimal("0"),
        days_left: int = 1,
        warning_threshold_pct: Decimal = Decimal("0.80"),
    ) -> None:
        credit = _require_decimal(monthly_credit_usd, "monthly_credit_usd")
        spent = _require_decimal(spent_usd, "spent_usd")
        spent_today = _require_decimal(spent_today_usd, "spent_today_usd")
        warn_pct = _require_decimal(warning_threshold_pct, "warning_threshold_pct")
        if credit < _ZERO or spent < _ZERO or spent_today < _ZERO:
            raise ValueError("Budget amounts cannot be negative")
        if spent_today > spent:
            raise ValueError("spent_today_usd cannot exceed total spent_usd")
        if warn_pct <= _ZERO or warn_pct > Decimal("1"):
            raise ValueError("warning_threshold_pct must be in (0, 1]")
        if isinstance(days_left, bool) or not isinstance(days_left, int) or days_left <= 0:
            raise ValueError("days_left must be a positive integer")

        self.monthly_credit_usd = credit
        self._spent_before_today = spent - spent_today
        self.spent_today_usd = spent_today
        self.days_left = days_left
        self.warning_threshold_pct = warn_pct
        self._waiting_job_ids: set[str] = set()
        self._waiting_anonymous: int = 0

    @property
    def spent_usd(self) -> Decimal:
        """Total monthly spend including today's settled charges."""
        return self._spent_before_today + self.spent_today_usd

    @property
    def remaining_monthly_usd(self) -> Decimal:
        """Unspent monthly credit."""
        return max(_ZERO, self.monthly_credit_usd - self.spent_usd)

    @property
    def daily_budget_usd(self) -> Decimal:
        """Fixed daily allowance computed at start of day from prior monthly spend."""
        return calculate_daily_budget(
            self.monthly_credit_usd,
            self._spent_before_today,
            self.days_left,
        )

    @property
    def remaining_today_usd(self) -> Decimal:
        """Remaining budget allowed today, bounded by remaining monthly credit."""
        daily_left = max(_ZERO, self.daily_budget_usd - self.spent_today_usd)
        return min(daily_left, self.remaining_monthly_usd)

    @property
    def waiting_count(self) -> int:
        """Number of jobs currently waiting for budget headroom."""
        return len(self._waiting_job_ids) + self._waiting_anonymous

    def cap_max_usd(self, requested_max_usd: Decimal) -> Decimal:
        """Return ``min(requested_max_usd, remaining_today, remaining_monthly)``."""
        requested = _require_decimal(requested_max_usd, "requested_max_usd")
        if requested <= _ZERO:
            return _ZERO
        return min(requested, self.remaining_today_usd, self.remaining_monthly_usd).quantize(
            _USD_QUANT, rounding=ROUND_DOWN
        )

    def authorize(
        self,
        requested_max_usd: Decimal,
        *,
        min_required_usd: Decimal = _ZERO,
        job_id: str | None = None,
    ) -> Decimal:
        """Cap ``requested_max_usd`` to remaining budget or raise ``BudgetExceededError``."""
        requested = _require_decimal(requested_max_usd, "requested_max_usd")
        min_req = _require_decimal(min_required_usd, "min_required_usd")
        if requested <= _ZERO:
            raise BudgetExceededError("requested_max_usd must be positive")
        if min_req < _ZERO:
            raise ValueError("min_required_usd cannot be negative")

        allowed = self.cap_max_usd(requested)
        if allowed <= _ZERO or allowed < min_req:
            if job_id is not None:
                self.mark_waiting(job_id)
            raise BudgetExceededError(
                f"Insufficient budget: allowed=${allowed}, required>=${min_req}, "
                f"remaining_today=${self.remaining_today_usd}, "
                f"remaining_monthly=${self.remaining_monthly_usd}"
            )
        if job_id is not None:
            self.clear_waiting(job_id)
        return allowed

    def record_spend(self, cost_usd: Decimal) -> None:
        """Add settled run charge to daily and monthly totals."""
        cost = _require_decimal(cost_usd, "cost_usd")
        if cost < _ZERO:
            raise ValueError("cost_usd cannot be negative")
        self.spent_today_usd += cost

    def mark_waiting(self, job_id: str | None = None) -> int:
        """Track a job deferred because budget headroom is exhausted."""
        if job_id is not None:
            self._waiting_job_ids.add(job_id)
        else:
            self._waiting_anonymous += 1
        return self.waiting_count

    def clear_waiting(self, job_id: str | None = None) -> int:
        """Clear a deferred job once it proceeds or is cancelled."""
        if job_id is not None:
            self._waiting_job_ids.discard(job_id)
        elif self._waiting_anonymous > 0:
            self._waiting_anonymous -= 1
        return self.waiting_count

    def roll_day(self, new_days_left: int) -> None:
        """Advance to the next day, folding today's spend into prior spend."""
        if isinstance(new_days_left, bool) or not isinstance(new_days_left, int) or new_days_left <= 0:
            raise ValueError("new_days_left must be a positive integer")
        self._spent_before_today = self.spent_usd
        self.spent_today_usd = _ZERO
        self.days_left = new_days_left

    def is_credit_warning_80pct(self) -> bool:
        """Return True when monthly spend reaches or exceeds the warning threshold."""
        if self.monthly_credit_usd <= _ZERO:
            return True
        return self.spent_usd >= (self.monthly_credit_usd * self.warning_threshold_pct)
