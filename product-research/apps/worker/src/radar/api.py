"""FastAPI dashboard backend serving /api/product-research/* (fail-closed auth)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any, Literal, Protocol

import yaml
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

from radar.alerts import AlertThresholds, SystemSnapshot, evaluate_alerts
from radar.config import RadarSettings, load_settings
from radar.db import AsyncPgPool
from radar.logging_utils import get_logger, redact_string

logger = get_logger(__name__)

SERVICE_NAME = "aureon-product-radar"
API_PREFIX = "/api/product-research"
SESSION_COOKIE_NAME = "aureon_radar_session"
SESSION_TTL_SECONDS = 7 * 24 * 3600

DecisionValue = Literal["approve", "reject", "watch", "re_research"]
ALLOWED_DECISIONS: dict[str, DecisionValue] = {
    "approve": "approve",
    "reject": "reject",
    "watch": "watch",
    "re_research": "re_research",
    "reresearch": "re_research",
}


def _utc_now() -> datetime:
    return datetime.now(tz=UTC)


def _display_inr(value: str | Decimal | None) -> str:
    if value is None:
        return "Unknown"
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    q = dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return f"₹{int(q)}" if q == q.to_integral_value() else f"₹{q}"


def _display_pct(value: str | Decimal | None) -> str:
    if value is None:
        return "Unknown"
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    pct = (dec * Decimal("100")).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    return f"{pct}%"


def _display_num(value: Any) -> str:
    return "Unknown" if value is None else str(value)


def _default_rate_card_path() -> Path:
    env_path = os.getenv("RADAR_RATE_CARD_PATH")
    if env_path:
        return Path(env_path)
    return Path(__file__).resolve().parents[4] / "config" / "rate_card.yaml"


def load_rate_card_status(path: Path | None = None, *, max_age_days: int = 90) -> dict[str, Any]:
    """Read rate_card.yaml status lazily (never fabricates missing fees/GST)."""
    target = path or _default_rate_card_path()
    if not target.exists():
        return {
            "loaded": False,
            "path": target.name,
            "effective_date": None,
            "source_url": None,
            "is_stale": True,
            "staleness_warning": (
                "rate_card_missing: rate_card.yaml not found; confirm fees on Seller Central"
            ),
            "age_days": None,
            "max_age_days": max_age_days,
            "missing_fields": ["rate_card.yaml"],
            "values": {},
        }

    raw = yaml.safe_load(target.read_text(encoding="utf-8")) or {}
    if not isinstance(raw, dict):
        raw = {}

    missing: list[str] = []
    for key in (
        "effective_date",
        "source_url",
        "fee_gst",
        "zero_referral_below",
        "pick_pack",
        "inbound_shipping_default",
        "packaging_default",
    ):
        if (key in raw and raw.get(key) is None) or (
            key not in raw and key not in {"inbound_shipping_default", "packaging_default"}
        ):
            missing.append(key)

    for list_key in ("closing_by_price_band", "weight_handling", "zero_referral_categories"):
        if not raw.get(list_key):
            missing.append(list_key)

    if not raw.get("referral_by_category"):
        missing.append("referral_by_category")

    assumptions = raw.get("assumptions")
    if isinstance(assumptions, dict):
        for key in ("ads_pct", "return_rate", "loss_per_return"):
            if assumptions.get(key) is None:
                missing.append(f"assumptions.{key}")
        if not assumptions.get("gst_by_category"):
            missing.append("assumptions.gst_by_category")
    else:
        missing.extend(
            [
                "assumptions.ads_pct",
                "assumptions.return_rate",
                "assumptions.loss_per_return",
                "assumptions.gst_by_category",
            ]
        )

    eff_raw = raw.get("effective_date")
    eff_date: date | None = None
    age_days: int | None = None
    if isinstance(eff_raw, date):
        eff_date = eff_raw
    elif isinstance(eff_raw, str) and eff_raw.strip():
        eff_date = date.fromisoformat(eff_raw.strip())
    elif eff_raw:
        eff_date = date.fromisoformat(str(eff_raw).strip())

    if eff_date is None:
        is_stale = True
        staleness_warning: str | None = (
            "rate_card_undated: effective_date is null; confirm fees on Seller Central"
        )
    else:
        age_days = (_utc_now().date() - eff_date).days
        is_stale = age_days > max_age_days
        staleness_warning = (
            f"rate_card_stale: effective_date {eff_date.isoformat()} "
            f"is {age_days} days old (limit {max_age_days} days)"
            if is_stale
            else None
        )

    return {
        "loaded": True,
        "path": target.name,
        "effective_date": eff_date.isoformat() if eff_date else None,
        "source_url": raw.get("source_url"),
        "is_stale": is_stale,
        "staleness_warning": staleness_warning,
        "age_days": age_days,
        "max_age_days": max_age_days,
        "missing_fields": missing,
        "values": raw,
    }


def _sha256_bytes(value: str) -> bytes:
    return hashlib.sha256(value.encode("utf-8")).digest()


def _verify_password_constant_time(supplied: str, expected: str) -> bool:
    return hmac.compare_digest(_sha256_bytes(supplied), _sha256_bytes(expected))


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    pad = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + pad)


def _derive_session_secret(password: str | None, configured_secret: str | None) -> bytes:
    if configured_secret and configured_secret.strip():
        return configured_secret.strip().encode("utf-8")
    if password and password.strip():
        return hmac.new(_sha256_bytes(password), b"aureon-radar-session-v1", hashlib.sha256).digest()
    return secrets.token_bytes(32)


def create_session_token(secret: bytes, *, ttl_seconds: int = SESSION_TTL_SECONDS) -> str:
    now_ts = int(time.time())
    payload = {
        "sub": "owner",
        "iat": now_ts,
        "exp": now_ts + ttl_seconds,
        "nonce": secrets.token_hex(8),
    }
    encoded = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64url_encode(hmac.new(secret, encoded.encode("ascii"), hashlib.sha256).digest())
    return f"{encoded}.{sig}"


def verify_session_token(token: str | None, secret: bytes) -> dict[str, Any] | None:
    if not token or "." not in token:
        return None
    parts = token.split(".")
    if len(parts) != 2:
        return None
    encoded, supplied_sig = parts
    expected_sig = _b64url_encode(hmac.new(secret, encoded.encode("ascii"), hashlib.sha256).digest())
    if not hmac.compare_digest(supplied_sig, expected_sig):
        return None
    try:
        payload = json.loads(_b64url_decode(encoded).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    exp = payload.get("exp")
    if not isinstance(exp, int) or exp <= int(time.time()):
        return None
    if payload.get("sub") != "owner":
        return None
    return payload


def _is_https_request(request: Request) -> bool:
    if os.getenv("RADAR_COOKIE_SECURE") == "1":
        return True
    if request.url.scheme == "https":
        return True
    forwarded = request.headers.get("x-forwarded-proto", "")
    return forwarded.split(",", 1)[0].strip().lower() == "https"


def _dev_no_auth_enabled() -> bool:
    return os.getenv("RADAR_DEV_NO_AUTH") == "1"


def _decimal_or_none(value: Any, field_name: str) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f"{field_name} cannot be a boolean")
    dec = Decimal(str(value))
    if not dec.is_finite():
        raise ValueError(f"{field_name} must be finite")
    if dec < Decimal("0"):
        raise ValueError(f"{field_name} cannot be negative")
    return dec


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    password: str = Field(min_length=1, max_length=512)


class DecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    decision: str = Field(min_length=1, max_length=32)
    note: str | None = Field(default=None, max_length=500)


class ChannelCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tg_chat_id: int
    name: str | None = Field(default=None, max_length=200)
    active: bool = True
    consent_note: str | None = Field(default=None, max_length=500)


class ChannelPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=200)
    active: bool | None = None
    consent_note: str | None = Field(default=None, max_length=500)


class SettingsPatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    paused: bool | None = None
    min_margin_pct: str | int | float | None = None
    min_net_inr: str | int | float | None = None
    max_unit_cost_inr: str | int | float | None = None
    reeval_min_score: str | int | float | None = None
    reeval_days: int | None = Field(default=None, ge=1, le=365)
    reeval_price_move_pct: str | int | float | None = None
    monthly_credit_usd: str | int | float | None = None
    alert_threshold_pct: str | int | float | None = None


class RadarStateProtocol(Protocol):
    storage_name: str
    demo_mode: bool

    async def get_overview(self, rate_card: dict[str, Any]) -> dict[str, Any]: ...

    async def list_opportunities(
        self,
        *,
        search: str | None = None,
        min_score: Decimal | None = None,
        flag: str | None = None,
        status_filter: str | None = None,
        decision: str | None = None,
        sort: str = "score_desc",
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]: ...

    async def get_product_detail(self, product_id: str) -> dict[str, Any] | None: ...

    async def record_decision(
        self, product_id: str, decision: DecisionValue, note: str | None
    ) -> dict[str, Any] | None: ...

    async def list_held(self, *, reason: str | None = None) -> dict[str, Any]: ...

    async def list_channels(self) -> list[dict[str, Any]]: ...

    async def create_channel(self, payload: ChannelCreateRequest) -> dict[str, Any]: ...

    async def update_channel(
        self, channel_id: str, payload: ChannelPatchRequest
    ) -> dict[str, Any] | None: ...

    async def get_settings(self, rate_card: dict[str, Any]) -> dict[str, Any]: ...

    async def update_settings(
        self, payload: SettingsPatchRequest, rate_card: dict[str, Any]
    ) -> dict[str, Any]: ...

    async def get_system(self, rate_card: dict[str, Any]) -> dict[str, Any]: ...


def _format_opportunity_item(raw: dict[str, Any]) -> dict[str, Any]:
    """Ensure null numeric values remain null while exposing explicit 'Unknown' labels."""
    return {
        **raw,
        "cost_display": _display_inr(raw.get("cost_inr")),
        "market_price_display": _display_inr(raw.get("market_price_inr")),
        "net_profit_display": _display_inr(raw.get("net_profit_inr")),
        "margin_pct_display": _display_pct(raw.get("margin_pct")),
        "roi_pct_display": _display_pct(raw.get("roi_pct")),
        "score_display": _display_num(raw.get("score")),
        "demand_display": (
            raw.get("demand_text")
            if raw.get("demand_text")
            else (
                "Unknown (badge not shown; not zero sales)"
                if raw.get("demand_status") == "NOT_SHOWN"
                else "Unknown"
            )
        ),
        "close_matches_display": _display_num(raw.get("close_matches")),
        "median_reviews_display": _display_num(raw.get("median_reviews")),
        "flags": list(raw.get("flags") or []),
        "synthetic": bool(raw.get("synthetic", False)),
    }


def _build_synthetic_demo_rows() -> tuple[
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
]:
    """Synthetic placeholder rows ONLY loaded when RADAR_SEED_DEMO=1 (never live claims)."""
    now_iso = _utc_now().isoformat()
    products = [
        {
            "id": "demo-prod-1",
            "title": "[SYNTHETIC DEMO] Stainless Steel Desk Organizer",
            "status": "qualified",
            "score": 76.0,
            "data_completeness": 0.85,
            "cost_inr": "140.00",
            "market_price_inr": "499.00",
            "price_basis": "exact",
            "net_profit_inr": "112.60",
            "margin_pct": "0.226",
            "roi_pct": "0.751",
            "demand_status": "NOT_CHECKED",
            "demand_text": None,
            "asin": None,
            "amazon_url": None,
            "scraped_at": None,
            "close_matches": None,
            "median_reviews": None,
            "flags": ["synthetic_demo"],
            "latest_decision": None,
            "created_at": now_iso,
            "synthetic": True,
            "supplier_posts": [
                {
                    "channel_name": "SYNTHETIC DEMO CHANNEL",
                    "message_id": 1001,
                    "posted_at": now_iso,
                    "text": "[SYNTHETIC DEMO] Steel desk organizer rate Rs 140/pc MOQ 10",
                }
            ],
            "price_history": [{"price": "140.00", "unit": "per_piece", "observed_at": now_iso}],
            "matches": [],
            "estimate": {
                "status": "synthetic_demo",
                "inputs": {"P": "499", "C": "150", "note": "CLAUDE.md section 10 synthetic example"},
                "outputs": {"net": "112.60", "margin": "0.226", "roi": "0.751"},
            },
            "research_runs": [],
            "decisions": [],
        }
    ]
    held = [
        {
            "id": "demo-held-1",
            "product_id": None,
            "reason": "unclear_price",
            "channel_name": "SYNTHETIC DEMO CHANNEL",
            "message_id": 1002,
            "text": "[SYNTHETIC DEMO] Rate 90/110 per pc depending on colour",
            "posted_at": now_iso,
            "price_candidates": ["90", "110"],
            "synthetic": True,
        }
    ]
    channels = [
        {
            "id": "demo-ch-1",
            "tg_chat_id": -1000000000001,
            "name": "[SYNTHETIC DEMO] Sample Supplier Feed",
            "active": False,
            "consent_note": "Synthetic demo entry — inactive",
            "last_message_id": 0,
            "updated_at": now_iso,
            "synthetic": True,
        }
    ]
    spend: list[dict[str, Any]] = []
    return products, held, channels, spend


class InMemoryRadarState:
    """Offline in-memory state backend (empty by default; zero fake market claims)."""

    storage_name = "memory"

    def __init__(
        self,
        *,
        settings: RadarSettings | None = None,
        seed_demo: bool = False,
    ) -> None:
        self._lock = threading.Lock()
        self._settings = settings or load_settings()
        self.demo_mode = bool(seed_demo)
        self._paused = False
        self._thresholds = {
            "min_margin_pct": str(self._settings.yaml_defaults.gates.min_margin_pct),
            "min_net_inr": str(self._settings.yaml_defaults.gates.min_net_inr),
            "max_unit_cost_inr": (
                str(self._settings.max_unit_cost)
                if self._settings.max_unit_cost is not None
                else (
                    str(self._settings.yaml_defaults.budget.max_unit_cost_inr)
                    if self._settings.yaml_defaults.budget.max_unit_cost_inr is not None
                    else None
                )
            ),
            "reeval_min_score": str(self._settings.yaml_defaults.reeval.min_score),
            "reeval_days": self._settings.yaml_defaults.reeval.min_age_days,
            "reeval_price_move_pct": str(self._settings.yaml_defaults.reeval.min_price_move_pct),
        }
        self._budget = {
            "monthly_credit_usd": str(self._settings.monthly_credit_usd),
            "alert_threshold_pct": str(self._settings.yaml_defaults.budget.alert_threshold_pct),
        }
        self._products: dict[str, dict[str, Any]] = {}
        self._held: list[dict[str, Any]] = []
        self._channels: dict[str, dict[str, Any]] = {}
        self._spend_ledger: list[dict[str, Any]] = []
        self._recent_errors: list[dict[str, Any]] = []
        self._jobs_by_status: dict[str, int] = {
            "queued": 0,
            "running": 0,
            "done": 0,
            "failed": 0,
            "dead": 0,
        }
        self._queued_jobs: list[dict[str, Any]] = []
        self._circuit_breaker: dict[str, Any] = {
            "state": "closed",
            "open": False,
            "consecutive_failures": 0,
            "threshold": self._settings.yaml_defaults.provider.circuit_breaker_failures,
            "provider": self._settings.apify_primary_actor,
            "last_error": None,
            "opened_at": None,
        }
        self._last_heartbeat_at: str | None = _utc_now().isoformat()
        self._last_ingest_at: str | None = _utc_now().isoformat()
        self._last_report_date: str | None = None
        self._new_count = 0
        self._duplicate_count = 0
        self._scraped_count = 0
        self._waiting_count = 0

        if seed_demo:
            products, held, channels, spend = _build_synthetic_demo_rows()
            for row in products:
                self._products[row["id"]] = row
            self._held.extend(held)
            for ch in channels:
                self._channels[ch["id"]] = ch
            self._spend_ledger.extend(spend)

    def add_product(self, product: dict[str, Any]) -> None:
        with self._lock:
            self._products[product["id"]] = dict(product)

    def add_held(self, item: dict[str, Any]) -> None:
        with self._lock:
            self._held.append(dict(item))

    def record_error(self, source: str, message: str) -> None:
        with self._lock:
            self._recent_errors.insert(
                0,
                {
                    "at": _utc_now().isoformat(),
                    "source": source,
                    "message": redact_string(message),
                },
            )
            self._recent_errors = self._recent_errors[:50]

    def _compute_spent_locked(self) -> Decimal:
        total = Decimal("0")
        for entry in self._spend_ledger:
            val = entry.get("cost_usd")
            if val is not None:
                total += Decimal(str(val))
        return total

    def _build_alerts_locked(self, rate_card: dict[str, Any]) -> list[dict[str, Any]]:
        eff_raw = rate_card.get("effective_date")
        eff_date = date.fromisoformat(eff_raw) if eff_raw else None
        last_ingest = (
            datetime.fromisoformat(self._last_ingest_at) if self._last_ingest_at else None
        )
        spent = self._compute_spent_locked()
        limit = Decimal(self._budget["monthly_credit_usd"])
        alert_pct = Decimal(self._budget["alert_threshold_pct"])
        snapshot = SystemSnapshot(
            now=_utc_now(),
            last_ingest_at=last_ingest,
            dead_jobs_count=int(self._jobs_by_status.get("dead", 0)),
            circuit_breaker_open=bool(self._circuit_breaker.get("open", False)),
            circuit_breaker_provider=self._circuit_breaker.get("provider"),
            circuit_breaker_error=self._circuit_breaker.get("last_error"),
            monthly_credit_usd=limit,
            monthly_spent_usd=spent,
            rate_card_effective_date=eff_date,
            paused=self._paused,
        )
        events = evaluate_alerts(
            snapshot,
            thresholds=AlertThresholds(
                credit_warning_pct=alert_pct,
                rate_card_max_age_days=int(rate_card.get("max_age_days", 90)),
            ),
        )
        return [ev.to_dict() for ev in events]

    def _credit_summary_locked(self) -> dict[str, Any]:
        limit = Decimal(self._budget["monthly_credit_usd"])
        spent = self._compute_spent_locked()
        remaining = max(Decimal("0"), limit - spent)
        used_pct = (spent / limit) if limit > Decimal("0") else Decimal("0")
        alert_pct = Decimal(self._budget["alert_threshold_pct"])
        return {
            "monthly_limit_usd": str(limit.quantize(Decimal("0.01"))),
            "spent_usd": str(spent.quantize(Decimal("0.0001"))),
            "remaining_usd": str(remaining.quantize(Decimal("0.01"))),
            "used_pct": float(used_pct.quantize(Decimal("0.0001"))),
            "warning_80pct": used_pct >= alert_pct,
        }

    async def get_overview(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            items = [_format_opportunity_item(row) for row in self._products.values()]
            qualifying = [row for row in items if row.get("status") == "qualified"]
            qualifying.sort(key=lambda r: (r.get("score") is not None, r.get("score") or -1), reverse=True)
            approved_count = sum(1 for row in items if row.get("latest_decision") == "approve")
            alerts = self._build_alerts_locked(rate_card)
            return {
                "storage": self.storage_name,
                "demo_mode": self.demo_mode,
                "paused": self._paused,
                "kpis": {
                    "new_count": self._new_count,
                    "duplicate_count": self._duplicate_count,
                    "scraped_count": self._scraped_count,
                    "waiting_count": self._waiting_count,
                    "held_count": len(self._held),
                    "qualified_count": len(qualifying),
                    "approved_count": approved_count,
                    "total_products": len(self._products),
                },
                "top_opportunities": qualifying[:5],
                "credit": self._credit_summary_locked(),
                "waiting_count": self._waiting_count,
                "active_alerts": alerts,
                "last_report_date": self._last_report_date,
                "last_heartbeat_at": self._last_heartbeat_at,
                "rate_card_missing_count": len(rate_card.get("missing_fields") or []),
                "rate_card_stale": bool(rate_card.get("is_stale", False)),
            }

    async def list_opportunities(
        self,
        *,
        search: str | None = None,
        min_score: Decimal | None = None,
        flag: str | None = None,
        status_filter: str | None = None,
        decision: str | None = None,
        sort: str = "score_desc",
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        with self._lock:
            rows = [_format_opportunity_item(row) for row in self._products.values()]

        if search:
            needle = search.strip().lower()
            rows = [r for r in rows if needle in str(r.get("title", "")).lower()]
        if min_score is not None:
            rows = [
                r
                for r in rows
                if r.get("score") is not None and Decimal(str(r["score"])) >= min_score
            ]
        if flag:
            rows = [r for r in rows if flag in (r.get("flags") or [])]
        if status_filter:
            rows = [r for r in rows if r.get("status") == status_filter]
        if decision:
            rows = [r for r in rows if r.get("latest_decision") == decision]

        if sort == "net_desc":
            rows.sort(
                key=lambda r: (
                    r.get("net_profit_inr") is not None,
                    Decimal(str(r["net_profit_inr"])) if r.get("net_profit_inr") is not None else Decimal("-999999"),
                ),
                reverse=True,
            )
        elif sort == "margin_desc":
            rows.sort(
                key=lambda r: (
                    r.get("margin_pct") is not None,
                    Decimal(str(r["margin_pct"])) if r.get("margin_pct") is not None else Decimal("-999"),
                ),
                reverse=True,
            )
        elif sort == "newest":
            rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
        else:
            rows.sort(
                key=lambda r: (
                    r.get("score") is not None,
                    Decimal(str(r["score"])) if r.get("score") is not None else Decimal("-1"),
                ),
                reverse=True,
            )

        total = len(rows)
        page = rows[offset : offset + limit]
        return {
            "items": page,
            "total": total,
            "limit": limit,
            "offset": offset,
            "demo_mode": self.demo_mode,
            "scoring_version": self._settings.yaml_defaults.scoring_version,
        }

    async def get_product_detail(self, product_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._products.get(product_id)
            if row is None:
                return None
            formatted = _format_opportunity_item(row)
            return {
                "product": {
                    "id": formatted["id"],
                    "title": formatted["title"],
                    "status": formatted["status"],
                    "score": formatted.get("score"),
                    "score_display": formatted["score_display"],
                    "data_completeness": formatted.get("data_completeness"),
                    "cost_inr": formatted.get("cost_inr"),
                    "cost_display": formatted["cost_display"],
                    "market_price_inr": formatted.get("market_price_inr"),
                    "market_price_display": formatted["market_price_display"],
                    "price_basis": formatted.get("price_basis"),
                    "net_profit_inr": formatted.get("net_profit_inr"),
                    "net_profit_display": formatted["net_profit_display"],
                    "margin_pct": formatted.get("margin_pct"),
                    "margin_pct_display": formatted["margin_pct_display"],
                    "roi_pct": formatted.get("roi_pct"),
                    "roi_pct_display": formatted["roi_pct_display"],
                    "demand_status": formatted.get("demand_status"),
                    "demand_display": formatted["demand_display"],
                    "flags": formatted["flags"],
                    "latest_decision": formatted.get("latest_decision"),
                    "created_at": formatted.get("created_at"),
                    "synthetic": formatted["synthetic"],
                },
                # Raw unexecuted JSON strings; frontend renders as plain text only.
                "supplier_posts": list(row.get("supplier_posts") or []),
                "price_history": list(row.get("price_history") or []),
                "matches": list(row.get("matches") or []),
                "estimate": dict(row.get("estimate") or {"status": "unknown", "inputs": {}, "outputs": {}}),
                "research_runs": list(row.get("research_runs") or []),
                "decisions": list(row.get("decisions") or []),
                "flags": formatted["flags"],
                "synthetic": formatted["synthetic"],
            }

    async def record_decision(
        self,
        product_id: str,
        decision: DecisionValue,
        note: str | None,
    ) -> dict[str, Any] | None:
        ts = _utc_now().isoformat()
        with self._lock:
            row = self._products.get(product_id)
            if row is None:
                return None
            record = {"decision": decision, "note": note, "created_at": ts}
            decisions = list(row.get("decisions") or [])
            decisions.insert(0, record)
            row["decisions"] = decisions
            row["latest_decision"] = decision
            if decision in {"approve", "reject", "watch"}:
                row["status"] = decision
            queued_job_id: int | None = None
            if decision == "re_research":
                queued_job_id = len(self._queued_jobs) + 1
                self._queued_jobs.append(
                    {
                        "id": queued_job_id,
                        "kind": "research_product",
                        "product_id": product_id,
                        "trigger": "owner_request",
                        "created_at": ts,
                    }
                )
                self._jobs_by_status["queued"] = self._jobs_by_status.get("queued", 0) + 1
            return {
                "ok": True,
                "product_id": product_id,
                "decision": decision,
                "queued_job_id": queued_job_id,
                "recorded_at": ts,
            }

    async def list_held(self, *, reason: str | None = None) -> dict[str, Any]:
        with self._lock:
            all_items = [dict(item) for item in self._held]
        counts = {
            "unclear_price": sum(1 for x in all_items if x.get("reason") == "unclear_price"),
            "missing_price": sum(1 for x in all_items if x.get("reason") == "missing_price"),
            "possible_duplicate": sum(1 for x in all_items if x.get("reason") == "possible_duplicate"),
            "total": len(all_items),
        }
        items = [x for x in all_items if x.get("reason") == reason] if reason else all_items
        return {"items": items, "counts": counts}

    async def list_channels(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(ch) for ch in self._channels.values()]

    async def create_channel(self, payload: ChannelCreateRequest) -> dict[str, Any]:
        ts = _utc_now().isoformat()
        with self._lock:
            for existing in self._channels.values():
                if existing["tg_chat_id"] == payload.tg_chat_id:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Channel with this tg_chat_id already exists",
                    )
            channel_id = str(uuid.uuid4())
            record = {
                "id": channel_id,
                "tg_chat_id": payload.tg_chat_id,
                "name": payload.name,
                "active": payload.active,
                "consent_note": payload.consent_note,
                "last_message_id": 0,
                "updated_at": ts,
            }
            self._channels[channel_id] = record
            return dict(record)

    async def update_channel(
        self, channel_id: str, payload: ChannelPatchRequest
    ) -> dict[str, Any] | None:
        with self._lock:
            record = self._channels.get(channel_id)
            if record is None:
                return None
            if payload.name is not None:
                record["name"] = payload.name
            if payload.active is not None:
                record["active"] = payload.active
            if payload.consent_note is not None:
                record["consent_note"] = payload.consent_note
            record["updated_at"] = _utc_now().isoformat()
            return dict(record)

    async def get_settings(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            return {
                "storage": self.storage_name,
                "paused": self._paused,
                "thresholds": dict(self._thresholds),
                "budget": {
                    **self._budget,
                    **self._credit_summary_locked(),
                },
                "rate_card": rate_card,
            }

    async def update_settings(
        self, payload: SettingsPatchRequest, rate_card: dict[str, Any]
    ) -> dict[str, Any]:
        with self._lock:
            if payload.paused is not None:
                self._paused = bool(payload.paused)
            for field_name in (
                "min_margin_pct",
                "min_net_inr",
                "max_unit_cost_inr",
                "reeval_min_score",
                "reeval_price_move_pct",
            ):
                raw_val = getattr(payload, field_name)
                if raw_val is not None:
                    dec = _decimal_or_none(raw_val, field_name)
                    self._thresholds[field_name] = str(dec)
            if payload.reeval_days is not None:
                self._thresholds["reeval_days"] = payload.reeval_days
            if payload.monthly_credit_usd is not None:
                self._budget["monthly_credit_usd"] = str(
                    _decimal_or_none(payload.monthly_credit_usd, "monthly_credit_usd")
                )
            if payload.alert_threshold_pct is not None:
                pct = _decimal_or_none(payload.alert_threshold_pct, "alert_threshold_pct")
                if pct is not None and pct > Decimal("1"):
                    raise ValueError("alert_threshold_pct must be between 0 and 1")
                self._budget["alert_threshold_pct"] = str(pct)
        return await self.get_settings(rate_card)

    async def get_system(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            cb = {
                **self._circuit_breaker,
                "last_error": (
                    redact_string(self._circuit_breaker["last_error"])
                    if self._circuit_breaker.get("last_error")
                    else None
                ),
            }
            errors = [
                {**err, "message": redact_string(str(err.get("message", "")))}
                for err in self._recent_errors
            ]
            return {
                "storage": self.storage_name,
                "paused": self._paused,
                "jobs_by_status": dict(self._jobs_by_status),
                "recent_errors": errors,
                "spend_ledger": {
                    **self._credit_summary_locked(),
                    "entries": list(self._spend_ledger[:100]),
                },
                "circuit_breaker": cb,
                "heartbeat": {
                    "last_heartbeat_at": self._last_heartbeat_at,
                    "last_ingest_at": self._last_ingest_at,
                },
                "alerts": self._build_alerts_locked(rate_card),
            }


class PostgresRadarState:
    """Live Postgres state backend backed by CLAUDE.md section 12 tables."""

    storage_name = "postgres"
    demo_mode = False

    def __init__(self, pool: AsyncPgPool, *, settings: RadarSettings | None = None) -> None:
        self._pool = pool
        self._settings = settings or load_settings()

    async def _get_setting(self, key: str, default: Any = None) -> Any:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute("SELECT value FROM settings WHERE key = %s", (key,))
            row = await cur.fetchone()
        return row[0] if row is not None else default

    async def _set_setting(self, key: str, value: Any) -> None:
        serialized = json.dumps(value, default=str)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                """
                INSERT INTO settings (key, value)
                VALUES (%s, %s::jsonb)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
                """,
                (key, serialized),
            )

    async def get_overview(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        paused = bool(await self._get_setting("paused", False))
        opps = await self.list_opportunities(limit=5, status_filter="qualified")
        sys_info = await self.get_system(rate_card)
        held = await self.list_held()
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute("SELECT COUNT(*) FROM products")
            total_products = int((await cur.fetchone())[0])
            await cur.execute("SELECT COUNT(*) FROM scrape_runs WHERE status = 'succeeded'")
            scraped_count = int((await cur.fetchone())[0])
            await cur.execute("SELECT MAX(report_date) FROM reports WHERE sent_at IS NOT NULL")
            rep_row = await cur.fetchone()
            last_report_date = rep_row[0].isoformat() if rep_row and rep_row[0] else None
        return {
            "storage": self.storage_name,
            "demo_mode": False,
            "paused": paused,
            "kpis": {
                "new_count": total_products,
                "duplicate_count": 0,
                "scraped_count": scraped_count,
                "waiting_count": int(sys_info["jobs_by_status"].get("queued", 0)),
                "held_count": held["counts"]["total"],
                "qualified_count": opps["total"],
                "approved_count": 0,
                "total_products": total_products,
            },
            "top_opportunities": opps["items"],
            "credit": {
                k: sys_info["spend_ledger"][k]
                for k in ("monthly_limit_usd", "spent_usd", "remaining_usd", "used_pct", "warning_80pct")
            },
            "waiting_count": int(sys_info["jobs_by_status"].get("queued", 0)),
            "active_alerts": sys_info["alerts"],
            "last_report_date": last_report_date,
            "last_heartbeat_at": sys_info["heartbeat"]["last_heartbeat_at"],
            "rate_card_missing_count": len(rate_card.get("missing_fields") or []),
            "rate_card_stale": bool(rate_card.get("is_stale", False)),
        }

    async def list_opportunities(
        self,
        *,
        search: str | None = None,
        min_score: Decimal | None = None,
        flag: str | None = None,
        status_filter: str | None = None,
        decision: str | None = None,
        sort: str = "score_desc",
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(
                """
                SELECT p.id, p.title, p.status, p.created_at,
                       e.score, e.inputs, e.outputs, e.flags,
                       (SELECT d.decision FROM decisions d WHERE d.product_id = p.id ORDER BY d.created_at DESC LIMIT 1) AS latest_decision
                FROM products p
                LEFT JOIN LATERAL (
                    SELECT rr.id AS run_id FROM research_runs rr
                    WHERE rr.product_id = p.id ORDER BY rr.created_at DESC LIMIT 1
                ) lr ON TRUE
                LEFT JOIN estimates e ON e.run_id = lr.run_id
                ORDER BY p.created_at DESC
                """
            )
            rows = await cur.fetchall()
        items: list[dict[str, Any]] = []
        for row in rows:
            outputs = row[6] if isinstance(row[6], dict) else {}
            inputs = row[5] if isinstance(row[5], dict) else {}
            item = _format_opportunity_item(
                {
                    "id": str(row[0]),
                    "title": str(row[1]),
                    "status": str(row[2]),
                    "created_at": row[3].isoformat() if row[3] else None,
                    "score": float(row[4]) if row[4] is not None else None,
                    "data_completeness": outputs.get("data_completeness"),
                    "cost_inr": inputs.get("cost_inr"),
                    "market_price_inr": inputs.get("market_price_inr"),
                    "price_basis": outputs.get("price_basis"),
                    "net_profit_inr": outputs.get("net_profit_inr"),
                    "margin_pct": outputs.get("margin_pct"),
                    "roi_pct": outputs.get("roi_pct"),
                    "demand_status": outputs.get("demand_status"),
                    "demand_text": outputs.get("demand_text"),
                    "flags": list(row[7] or []),
                    "latest_decision": row[8],
                    "synthetic": False,
                }
            )
            items.append(item)
        if search:
            needle = search.strip().lower()
            items = [r for r in items if needle in r["title"].lower()]
        if min_score is not None:
            items = [r for r in items if r["score"] is not None and Decimal(str(r["score"])) >= min_score]
        if flag:
            items = [r for r in items if flag in r["flags"]]
        if status_filter:
            items = [r for r in items if r["status"] == status_filter]
        if decision:
            items = [r for r in items if r["latest_decision"] == decision]
        if sort != "newest":
            items.sort(key=lambda r: (r["score"] is not None, r["score"] or -1), reverse=True)
        return {
            "items": items[offset : offset + limit],
            "total": len(items),
            "limit": limit,
            "offset": offset,
            "demo_mode": False,
            "scoring_version": self._settings.yaml_defaults.scoring_version,
        }

    async def get_product_detail(self, product_id: str) -> dict[str, Any] | None:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(
                "SELECT id, title, status, attributes, created_at FROM products WHERE id = %s",
                (product_id,),
            )
            prod = await cur.fetchone()
            if prod is None:
                return None
            await cur.execute(
                """
                SELECT m.message_id, m.posted_at, m.text, c.name, o.price, o.unit, o.observed_at
                FROM offers o
                JOIN messages m ON m.id = o.message_ref
                JOIN channels c ON c.id = m.channel_id
                WHERE o.product_id = %s
                ORDER BY o.observed_at DESC
                """,
                (product_id,),
            )
            offer_rows = await cur.fetchall()
            await cur.execute(
                "SELECT decision, created_at FROM decisions WHERE product_id = %s ORDER BY created_at DESC",
                (product_id,),
            )
            decision_rows = await cur.fetchall()
        return {
            "product": {
                "id": str(prod[0]),
                "title": str(prod[1]),
                "status": str(prod[2]),
                "attributes": dict(prod[3] or {}),
                "created_at": prod[4].isoformat() if prod[4] else None,
                "synthetic": False,
            },
            "supplier_posts": [
                {
                    "channel_name": r[3],
                    "message_id": r[0],
                    "posted_at": r[1].isoformat() if r[1] else None,
                    "text": r[2],
                }
                for r in offer_rows
            ],
            "price_history": [
                {
                    "price": str(r[4]) if r[4] is not None else None,
                    "unit": r[5],
                    "observed_at": r[6].isoformat() if r[6] else None,
                }
                for r in offer_rows
            ],
            "matches": [],
            "estimate": {"status": "unknown", "inputs": {}, "outputs": {}},
            "research_runs": [],
            "decisions": [
                {"decision": r[0], "created_at": r[1].isoformat() if r[1] else None}
                for r in decision_rows
            ],
            "flags": [],
            "synthetic": False,
        }

    async def record_decision(
        self, product_id: str, decision: DecisionValue, note: str | None
    ) -> dict[str, Any] | None:
        ts = _utc_now()
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute("SELECT id FROM products WHERE id = %s", (product_id,))
            if await cur.fetchone() is None:
                return None
            await cur.execute(
                "INSERT INTO decisions (product_id, decision, created_at) VALUES (%s, %s, %s)",
                (product_id, decision, ts),
            )
            queued_job_id: int | None = None
            if decision == "re_research":
                await cur.execute(
                    """
                    INSERT INTO jobs (kind, payload, dedupe_key, priority, status)
                    VALUES ('research_product', %s::jsonb, %s, 10, 'queued')
                    ON CONFLICT (dedupe_key) DO UPDATE SET priority = GREATEST(jobs.priority, 10)
                    RETURNING id
                    """,
                    (
                        json.dumps({"product_id": product_id, "trigger": "owner_request", "note": note}),
                        f"owner_reresearch:{product_id}:{ts.strftime('%Y%m%d%H')}",
                    ),
                )
                row = await cur.fetchone()
                queued_job_id = int(row[0]) if row else None
        return {
            "ok": True,
            "product_id": product_id,
            "decision": decision,
            "queued_job_id": queued_job_id,
            "recorded_at": ts.isoformat(),
        }

    async def list_held(self, *, reason: str | None = None) -> dict[str, Any]:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(
                """
                SELECT m.id, m.message_id, m.posted_at, m.text, m.status, c.name
                FROM messages m
                JOIN channels c ON c.id = m.channel_id
                WHERE m.status IN ('unclear_price', 'missing_price', 'possible_duplicate', 'held')
                ORDER BY m.posted_at DESC
                LIMIT 200
                """
            )
            rows = await cur.fetchall()
        all_items = [
            {
                "id": str(r[0]),
                "message_id": r[1],
                "posted_at": r[2].isoformat() if r[2] else None,
                "text": r[3],
                "reason": r[4],
                "channel_name": r[5],
            }
            for r in rows
        ]
        counts = {
            "unclear_price": sum(1 for x in all_items if x["reason"] == "unclear_price"),
            "missing_price": sum(1 for x in all_items if x["reason"] == "missing_price"),
            "possible_duplicate": sum(1 for x in all_items if x["reason"] == "possible_duplicate"),
            "total": len(all_items),
        }
        items = [x for x in all_items if x["reason"] == reason] if reason else all_items
        return {"items": items, "counts": counts}

    async def list_channels(self) -> list[dict[str, Any]]:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(
                "SELECT id, tg_chat_id, name, active, consent_note, last_message_id, updated_at FROM channels ORDER BY name NULLS LAST"
            )
            rows = await cur.fetchall()
        return [
            {
                "id": str(r[0]),
                "tg_chat_id": int(r[1]),
                "name": r[2],
                "active": bool(r[3]),
                "consent_note": r[4],
                "last_message_id": int(r[5] or 0),
                "updated_at": r[6].isoformat() if r[6] else None,
            }
            for r in rows
        ]

    async def create_channel(self, payload: ChannelCreateRequest) -> dict[str, Any]:
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                """
                INSERT INTO channels (tg_chat_id, name, active, consent_note)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (tg_chat_id) DO NOTHING
                RETURNING id, tg_chat_id, name, active, consent_note, last_message_id, updated_at
                """,
                (payload.tg_chat_id, payload.name, payload.active, payload.consent_note),
            )
            row = await cur.fetchone()
        if row is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Channel with this tg_chat_id already exists",
            )
        return {
            "id": str(row[0]),
            "tg_chat_id": int(row[1]),
            "name": row[2],
            "active": bool(row[3]),
            "consent_note": row[4],
            "last_message_id": int(row[5] or 0),
            "updated_at": row[6].isoformat() if row[6] else None,
        }

    async def update_channel(
        self, channel_id: str, payload: ChannelPatchRequest
    ) -> dict[str, Any] | None:
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                """
                UPDATE channels
                SET name = COALESCE(%s, name),
                    active = COALESCE(%s, active),
                    consent_note = COALESCE(%s, consent_note)
                WHERE id = %s
                RETURNING id, tg_chat_id, name, active, consent_note, last_message_id, updated_at
                """,
                (payload.name, payload.active, payload.consent_note, channel_id),
            )
            row = await cur.fetchone()
        if row is None:
            return None
        return {
            "id": str(row[0]),
            "tg_chat_id": int(row[1]),
            "name": row[2],
            "active": bool(row[3]),
            "consent_note": row[4],
            "last_message_id": int(row[5] or 0),
            "updated_at": row[6].isoformat() if row[6] else None,
        }

    async def get_settings(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        paused = bool(await self._get_setting("paused", False))
        thresholds = await self._get_setting(
            "thresholds",
            {
                "min_margin_pct": str(self._settings.yaml_defaults.gates.min_margin_pct),
                "min_net_inr": str(self._settings.yaml_defaults.gates.min_net_inr),
                "max_unit_cost_inr": (
                    str(self._settings.max_unit_cost)
                    if self._settings.max_unit_cost is not None
                    else None
                ),
                "reeval_min_score": str(self._settings.yaml_defaults.reeval.min_score),
                "reeval_days": self._settings.yaml_defaults.reeval.min_age_days,
                "reeval_price_move_pct": str(self._settings.yaml_defaults.reeval.min_price_move_pct),
            },
        )
        budget = await self._get_setting(
            "budget",
            {
                "monthly_credit_usd": str(self._settings.monthly_credit_usd),
                "alert_threshold_pct": str(self._settings.yaml_defaults.budget.alert_threshold_pct),
            },
        )
        return {
            "storage": self.storage_name,
            "paused": paused,
            "thresholds": thresholds,
            "budget": budget,
            "rate_card": rate_card,
        }

    async def update_settings(
        self, payload: SettingsPatchRequest, rate_card: dict[str, Any]
    ) -> dict[str, Any]:
        current = await self.get_settings(rate_card)
        if payload.paused is not None:
            await self._set_setting("paused", bool(payload.paused))
        thresholds = dict(current["thresholds"])
        for field_name in (
            "min_margin_pct",
            "min_net_inr",
            "max_unit_cost_inr",
            "reeval_min_score",
            "reeval_price_move_pct",
        ):
            raw_val = getattr(payload, field_name)
            if raw_val is not None:
                thresholds[field_name] = str(_decimal_or_none(raw_val, field_name))
        if payload.reeval_days is not None:
            thresholds["reeval_days"] = payload.reeval_days
        await self._set_setting("thresholds", thresholds)
        budget = dict(current["budget"])
        if payload.monthly_credit_usd is not None:
            budget["monthly_credit_usd"] = str(
                _decimal_or_none(payload.monthly_credit_usd, "monthly_credit_usd")
            )
        if payload.alert_threshold_pct is not None:
            pct = _decimal_or_none(payload.alert_threshold_pct, "alert_threshold_pct")
            if pct is not None and pct > Decimal("1"):
                raise ValueError("alert_threshold_pct must be between 0 and 1")
            budget["alert_threshold_pct"] = str(pct)
        await self._set_setting("budget", budget)
        return await self.get_settings(rate_card)

    async def get_system(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute("SELECT status, COUNT(*) FROM jobs GROUP BY status")
            jobs_by_status = {str(s): int(c) for s, c in await cur.fetchall()}
            await cur.execute(
                "SELECT id, kind, last_error, locked_at FROM jobs WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 25"
            )
            err_rows = await cur.fetchall()
            await cur.execute(
                "SELECT provider, kind, status, cost_usd, external_run_id, created_at FROM scrape_runs ORDER BY created_at DESC LIMIT 100"
            )
            spend_rows = await cur.fetchall()
            await cur.execute("SELECT COALESCE(SUM(cost_usd), 0) FROM scrape_runs")
            spent_val = Decimal(str((await cur.fetchone())[0] or 0))
        hb = await self._get_setting("worker_heartbeat", {}) or {}
        cb = await self._get_setting("circuit_breaker", {"state": "closed", "open": False}) or {}
        paused = bool(await self._get_setting("paused", False))
        limit = Decimal(str(self._settings.monthly_credit_usd))
        remaining = max(Decimal("0"), limit - spent_val)
        used_pct = (spent_val / limit) if limit > Decimal("0") else Decimal("0")
        eff_raw = rate_card.get("effective_date")
        alerts = [
            a.to_dict()
            for a in evaluate_alerts(
                SystemSnapshot(
                    now=_utc_now(),
                    last_ingest_at=(
                        datetime.fromisoformat(hb["last_ingest_at"])
                        if isinstance(hb, dict) and hb.get("last_ingest_at")
                        else None
                    ),
                    dead_jobs_count=int(jobs_by_status.get("dead", 0)),
                    circuit_breaker_open=bool(cb.get("open", False)) if isinstance(cb, dict) else False,
                    circuit_breaker_provider=cb.get("provider") if isinstance(cb, dict) else None,
                    circuit_breaker_error=cb.get("last_error") if isinstance(cb, dict) else None,
                    monthly_credit_usd=limit,
                    monthly_spent_usd=spent_val,
                    rate_card_effective_date=date.fromisoformat(eff_raw) if eff_raw else None,
                    paused=paused,
                )
            )
        ]
        return {
            "storage": self.storage_name,
            "paused": paused,
            "jobs_by_status": jobs_by_status,
            "recent_errors": [
                {
                    "job_id": int(r[0]),
                    "source": str(r[1]),
                    "message": redact_string(str(r[2])),
                    "at": r[3].isoformat() if r[3] else None,
                }
                for r in err_rows
            ],
            "spend_ledger": {
                "monthly_limit_usd": str(limit.quantize(Decimal("0.01"))),
                "spent_usd": str(spent_val.quantize(Decimal("0.0001"))),
                "remaining_usd": str(remaining.quantize(Decimal("0.01"))),
                "used_pct": float(used_pct.quantize(Decimal("0.0001"))),
                "warning_80pct": used_pct >= Decimal("0.80"),
                "entries": [
                    {
                        "provider": r[0],
                        "kind": r[1],
                        "status": r[2],
                        "cost_usd": str(r[3]) if r[3] is not None else None,
                        "external_run_id": r[4],
                        "created_at": r[5].isoformat() if r[5] else None,
                    }
                    for r in spend_rows
                ],
            },
            "circuit_breaker": {
                **(cb if isinstance(cb, dict) else {}),
                "last_error": (
                    redact_string(str(cb["last_error"]))
                    if isinstance(cb, dict) and cb.get("last_error")
                    else None
                ),
            },
            "heartbeat": {
                "last_heartbeat_at": hb.get("last_seen_at") if isinstance(hb, dict) else None,
                "last_ingest_at": hb.get("last_ingest_at") if isinstance(hb, dict) else None,
            },
            "alerts": alerts,
        }


def create_app(
    *,
    state: RadarStateProtocol | None = None,
    settings: RadarSettings | None = None,
    rate_card_path: Path | None = None,
    cors_origins: list[str] | None = None,
) -> FastAPI:
    """Create the FastAPI app serving /api/product-research/*."""
    resolved_settings = settings or load_settings()
    pool: AsyncPgPool | None = None
    sqlite_db: Any = None
    active_state: RadarStateProtocol

    storage_mode = os.getenv("RADAR_STORAGE", "").strip().lower()
    if state is not None:
        active_state = state
    elif resolved_settings.database_url and storage_mode != "sqlite":
        pool = AsyncPgPool(resolved_settings.database_url)
        active_state = PostgresRadarState(pool, settings=resolved_settings)
    elif storage_mode == "memory":
        active_state = InMemoryRadarState(
            settings=resolved_settings,
            seed_demo=(os.getenv("RADAR_SEED_DEMO") == "1"),
        )
    else:
        from radar.sqlite_store import SqliteRadarDatabase, SqliteRadarState

        sqlite_db = SqliteRadarDatabase()
        active_state = SqliteRadarState(
            sqlite_db,
            settings=resolved_settings,
            seed_demo=(os.getenv("RADAR_SEED_DEMO") == "1"),
        )

    session_secret = _derive_session_secret(
        resolved_settings.product_radar_auth_password,
        resolved_settings.product_radar_session_secret,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if pool is not None:
            await pool.open()
        try:
            yield
        finally:
            if pool is not None:
                await pool.close()
            if sqlite_db is not None:
                sqlite_db.close()

    app = FastAPI(
        title="AUREON Product Radar API",
        version="0.1.0",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    raw_origins = (
        cors_origins
        if cors_origins is not None
        else [
            origin.strip()
            for origin in os.getenv("RADAR_CORS_ORIGINS", "").split(",")
            if origin.strip()
        ]
    )
    if raw_origins:
        # Strict CORS: explicit origin list only, never wildcard with credentials.
        safe_origins = [o for o in raw_origins if o != "*"]
        if safe_origins:
            app.add_middleware(
                CORSMiddleware,
                allow_origins=safe_origins,
                allow_credentials=True,
                allow_methods=["GET", "POST", "PATCH", "OPTIONS"],
                allow_headers=["Content-Type"],
            )

    @app.middleware("http")
    async def _security_headers(request: Request, call_next: Any) -> Response:
        response: Response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        if request.url.path.startswith(API_PREFIX):
            response.headers["Cache-Control"] = "no-store"
        return response

    def _current_password() -> str | None:
        val = resolved_settings.product_radar_auth_password
        return val if val and val.strip() else None

    def _require_owner(request: Request) -> dict[str, Any]:
        if _dev_no_auth_enabled():
            return {"sub": "owner", "mode": "dev_no_auth"}
        token = request.cookies.get(SESSION_COOKIE_NAME)
        payload = verify_session_token(token, session_secret)
        if payload is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required",
            )
        return payload

    def _rate_card() -> dict[str, Any]:
        return load_rate_card_status(
            rate_card_path,
            max_age_days=resolved_settings.yaml_defaults.rate_card_max_age_days,
        )

    @app.get(f"{API_PREFIX}/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "service": SERVICE_NAME,
            "storage": active_state.storage_name,
        }

    @app.post(f"{API_PREFIX}/auth/login")
    async def login(body: LoginRequest, request: Request, response: Response) -> dict[str, Any]:
        if _dev_no_auth_enabled():
            token = create_session_token(session_secret)
            response.set_cookie(
                key=SESSION_COOKIE_NAME,
                value=token,
                httponly=True,
                samesite="lax",
                secure=_is_https_request(request),
                max_age=SESSION_TTL_SECONDS,
                path="/",
            )
            return {"authenticated": True, "user": "owner", "mode": "dev_no_auth"}

        expected = _current_password()
        if expected is None:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Dashboard authentication is not configured",
            )
        if not _verify_password_constant_time(body.password, expected):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid credentials",
            )
        token = create_session_token(session_secret)
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=token,
            httponly=True,
            samesite="lax",
            secure=_is_https_request(request),
            max_age=SESSION_TTL_SECONDS,
            path="/",
        )
        return {"authenticated": True, "user": "owner"}

    @app.post(f"{API_PREFIX}/auth/logout")
    async def logout(response: Response) -> dict[str, Any]:
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", samesite="lax", httponly=True)
        return {"authenticated": False}

    @app.get(f"{API_PREFIX}/auth/me")
    async def auth_me(session: dict[str, Any] = Depends(_require_owner)) -> dict[str, Any]:  # noqa: B008
        return {
            "authenticated": True,
            "user": "owner",
            "mode": session.get("mode", "cookie"),
        }

    @app.get(f"{API_PREFIX}/overview")
    async def overview(_session: dict[str, Any] = Depends(_require_owner)) -> dict[str, Any]:  # noqa: B008
        return await active_state.get_overview(_rate_card())

    @app.get(f"{API_PREFIX}/opportunities")
    async def opportunities(
        search: str | None = Query(default=None, max_length=120),
        min_score: Decimal | None = Query(default=None, ge=0, le=100),  # noqa: B008
        flag: str | None = Query(default=None, max_length=40),
        status_filter: str | None = Query(default=None, alias="status", max_length=40),
        decision: str | None = Query(default=None, max_length=32),
        sort: Literal["score_desc", "net_desc", "margin_desc", "newest"] = Query(default="score_desc"),
        limit: int = Query(default=50, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        return await active_state.list_opportunities(
            search=search,
            min_score=min_score,
            flag=flag,
            status_filter=status_filter,
            decision=decision,
            sort=sort,
            limit=limit,
            offset=offset,
        )

    @app.get(f"{API_PREFIX}/products/{{product_id}}")
    async def product_detail(
        product_id: str,
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        detail = await active_state.get_product_detail(product_id)
        if detail is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")
        return detail

    @app.post(f"{API_PREFIX}/products/{{product_id}}/decision")
    async def post_decision(
        product_id: str,
        body: DecisionRequest,
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        normalized = ALLOWED_DECISIONS.get(body.decision.strip().lower())
        if normalized is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="decision must be approve, reject, watch, or re_research",
            )
        result = await active_state.record_decision(product_id, normalized, body.note)
        if result is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")
        return result

    @app.get(f"{API_PREFIX}/held")
    async def held(
        reason: Literal["unclear_price", "missing_price", "possible_duplicate"] | None = Query(default=None),
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        return await active_state.list_held(reason=reason)

    @app.get(f"{API_PREFIX}/channels")
    async def list_channels(_session: dict[str, Any] = Depends(_require_owner)) -> dict[str, Any]:  # noqa: B008
        return {"items": await active_state.list_channels()}

    @app.post(f"{API_PREFIX}/channels", status_code=status.HTTP_201_CREATED)
    async def create_channel(
        body: ChannelCreateRequest,
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        return await active_state.create_channel(body)

    @app.patch(f"{API_PREFIX}/channels/{{channel_id}}")
    async def patch_channel(
        channel_id: str,
        body: ChannelPatchRequest,
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        updated = await active_state.update_channel(channel_id, body)
        if updated is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")
        return updated

    @app.get(f"{API_PREFIX}/settings")
    async def get_settings(_session: dict[str, Any] = Depends(_require_owner)) -> dict[str, Any]:  # noqa: B008
        return await active_state.get_settings(_rate_card())

    @app.patch(f"{API_PREFIX}/settings")
    async def patch_settings(
        body: SettingsPatchRequest,
        _session: dict[str, Any] = Depends(_require_owner),  # noqa: B008
    ) -> dict[str, Any]:
        try:
            return await active_state.update_settings(body, _rate_card())
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail=str(exc),
            ) from exc

    @app.get(f"{API_PREFIX}/system")
    async def system_status(_session: dict[str, Any] = Depends(_require_owner)) -> dict[str, Any]:  # noqa: B008
        return await active_state.get_system(_rate_card())

    return app


app = create_app()
