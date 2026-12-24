"""Strict Decimal YAML rate card loader and lookup helpers (CLAUDE.md section 10)."""

from __future__ import annotations

import os
import re
from datetime import date, datetime
from decimal import ROUND_CEILING, Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

DEFAULT_MAX_AGE_DAYS = 90
_NORMALIZE_RE = re.compile(r"[^a-z0-9]+")


class _DecimalSafeLoader(yaml.SafeLoader):
    """SafeLoader subclass parsing YAML float/int scalars directly as Decimal."""


def _construct_yaml_decimal(loader: _DecimalSafeLoader, node: yaml.ScalarNode) -> Decimal:
    raw = node.value.replace("_", "").strip()
    try:
        dec = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError(f"Invalid numeric value in rate card YAML: {node.value!r}") from exc
    if not dec.is_finite():
        raise ValueError(f"Non-finite numeric value in rate card YAML: {node.value!r}")
    return dec


_DecimalSafeLoader.add_constructor("tag:yaml.org,2002:float", _construct_yaml_decimal)
_DecimalSafeLoader.add_constructor("tag:yaml.org,2002:int", _construct_yaml_decimal)


def _coerce_yaml_decimal(value: Any, *, field_name: str = "value") -> Decimal | None:
    """Convert YAML/mapping numeric scalars to exact Decimal via str() — never float math."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise TypeError(f"{field_name} cannot be bool")
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError(f"{field_name} must be finite")
        return value
    if isinstance(value, (int, float, str)):
        if isinstance(value, str) and not value.strip():
            return None
        try:
            dec = Decimal(str(value).strip())
        except InvalidOperation as exc:
            raise ValueError(f"Invalid Decimal for {field_name}: {value!r}") from exc
        if not dec.is_finite():
            raise ValueError(f"{field_name} must be finite")
        return dec
    raise TypeError(f"{field_name} must be Decimal, int, str, or None; got {type(value).__name__}")


def _strict_lookup_decimal(value: Any, *, field_name: str) -> Decimal:
    """Reject float/bool strictly on lookup calls to guarantee pure Decimal math."""
    if isinstance(value, (bool, float)):
        raise TypeError(f"{field_name} must be Decimal or int, got {type(value).__name__}")
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError(f"{field_name} must be finite")
        return value
    if isinstance(value, int):
        return Decimal(value)
    raise TypeError(f"{field_name} must be Decimal or int, got {type(value).__name__}")


def _normalize_key(category: str) -> str:
    return category.strip().lower()


def _slug_key(category: str) -> str:
    return _NORMALIZE_RE.sub("_", category.strip().lower()).strip("_")


def _lookup_category_value[T](mapping: dict[str, T], category: str | None) -> tuple[bool, T | None]:
    if not category or not category.strip():
        return False, None
    exact = _normalize_key(category)
    slug = _slug_key(category)
    for key, val in mapping.items():
        if _normalize_key(key) == exact:
            return True, val
    for key, val in mapping.items():
        if _slug_key(key) == slug:
            return True, val
    return False, None


class ReferralTier(BaseModel):
    """Price-banded referral fee rate (decimal fraction, e.g. 0.08 = 8%)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    min_price: Decimal | None = None
    max_price: Decimal | None = None
    rate: Decimal

    @field_validator("min_price", "max_price", "rate", mode="before")
    @classmethod
    def _parse_dec(cls, value: Any) -> Decimal | None:
        return _coerce_yaml_decimal(value, field_name="referral_tier")

    @model_validator(mode="after")
    def _check_bounds(self) -> ReferralTier:
        if self.min_price is not None and self.min_price < Decimal("0"):
            raise ValueError("ReferralTier.min_price cannot be negative")
        if self.max_price is not None and self.max_price < Decimal("0"):
            raise ValueError("ReferralTier.max_price cannot be negative")
        if (
            self.min_price is not None
            and self.max_price is not None
            and self.min_price > self.max_price
        ):
            raise ValueError("ReferralTier.min_price cannot exceed max_price")
        if not (Decimal("0") <= self.rate <= Decimal("1")):
            raise ValueError("ReferralTier.rate must be between 0 and 1")
        return self

    def matches(self, price: Decimal) -> bool:
        if self.min_price is not None and price < self.min_price:
            return False
        return not (self.max_price is not None and price > self.max_price)


class PriceBand(BaseModel):
    """Closing fee slab keyed by selling price in INR."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    min_price: Decimal | None = None
    max_price: Decimal | None = None
    fee: Decimal

    @field_validator("min_price", "max_price", "fee", mode="before")
    @classmethod
    def _parse_dec(cls, value: Any) -> Decimal | None:
        return _coerce_yaml_decimal(value, field_name="price_band")

    @model_validator(mode="after")
    def _check_bounds(self) -> PriceBand:
        if self.min_price is not None and self.min_price < Decimal("0"):
            raise ValueError("PriceBand.min_price cannot be negative")
        if self.max_price is not None and self.max_price < Decimal("0"):
            raise ValueError("PriceBand.max_price cannot be negative")
        if (
            self.min_price is not None
            and self.max_price is not None
            and self.min_price > self.max_price
        ):
            raise ValueError("PriceBand.min_price cannot exceed max_price")
        if self.fee < Decimal("0"):
            raise ValueError("PriceBand.fee cannot be negative")
        return self

    def matches(self, price: Decimal) -> bool:
        if self.min_price is not None and price < self.min_price:
            return False
        return not (self.max_price is not None and price > self.max_price)


class WeightSlab(BaseModel):
    """Weight handling fee slab in grams, with optional incremental step fee."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    min_weight_g: Decimal | None = None
    max_weight_g: Decimal | None = None
    fee: Decimal
    step_g: Decimal | None = None
    extra_fee_per_step: Decimal | None = None

    @field_validator(
        "min_weight_g",
        "max_weight_g",
        "fee",
        "step_g",
        "extra_fee_per_step",
        mode="before",
    )
    @classmethod
    def _parse_dec(cls, value: Any) -> Decimal | None:
        return _coerce_yaml_decimal(value, field_name="weight_slab")

    @model_validator(mode="after")
    def _check_bounds(self) -> WeightSlab:
        if self.min_weight_g is not None and self.min_weight_g < Decimal("0"):
            raise ValueError("WeightSlab.min_weight_g cannot be negative")
        if self.max_weight_g is not None and self.max_weight_g < Decimal("0"):
            raise ValueError("WeightSlab.max_weight_g cannot be negative")
        if (
            self.min_weight_g is not None
            and self.max_weight_g is not None
            and self.min_weight_g > self.max_weight_g
        ):
            raise ValueError("WeightSlab.min_weight_g cannot exceed max_weight_g")
        if self.fee < Decimal("0"):
            raise ValueError("WeightSlab.fee cannot be negative")
        has_step = self.step_g is not None
        has_extra = self.extra_fee_per_step is not None
        if has_step != has_extra:
            raise ValueError("WeightSlab.step_g and extra_fee_per_step must both be set or omitted")
        if self.step_g is not None and self.step_g <= Decimal("0"):
            raise ValueError("WeightSlab.step_g must be > 0")
        if self.extra_fee_per_step is not None and self.extra_fee_per_step < Decimal("0"):
            raise ValueError("WeightSlab.extra_fee_per_step cannot be negative")
        if has_step and self.min_weight_g is None:
            raise ValueError("WeightSlab.min_weight_g is required when step_g is set")
        return self

    def matches(self, weight_g: Decimal) -> bool:
        if self.min_weight_g is not None and weight_g < self.min_weight_g:
            return False
        return not (self.max_weight_g is not None and weight_g > self.max_weight_g)

    def fee_for(self, weight_g: Decimal) -> Decimal:
        if self.step_g is None or self.extra_fee_per_step is None or self.min_weight_g is None:
            return self.fee
        excess = weight_g - self.min_weight_g
        if excess <= Decimal("0"):
            return self.fee
        steps = (excess / self.step_g).to_integral_value(rounding=ROUND_CEILING)
        return self.fee + steps * self.extra_fee_per_step


class RateCardAssumptions(BaseModel):
    """Owner-confirmed business assumptions required for profit estimation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    ads_pct: Decimal | None = None
    return_rate: Decimal | None = None
    loss_per_return: Decimal | None = None
    gst_by_category: dict[str, Decimal | None] = Field(default_factory=dict)

    @field_validator("ads_pct", "return_rate", "loss_per_return", mode="before")
    @classmethod
    def _parse_dec(cls, value: Any) -> Decimal | None:
        return _coerce_yaml_decimal(value, field_name="assumptions")

    @field_validator("gst_by_category", mode="before")
    @classmethod
    def _parse_gst_map(cls, value: Any) -> dict[str, Decimal | None]:
        if value is None:
            return {}
        if not isinstance(value, dict):
            raise ValueError("assumptions.gst_by_category must be a mapping")
        parsed: dict[str, Decimal | None] = {}
        for key, raw_rate in value.items():
            if not isinstance(key, str) or not key.strip():
                raise ValueError("assumptions.gst_by_category keys must be non-empty strings")
            parsed[key] = _coerce_yaml_decimal(
                raw_rate, field_name=f"assumptions.gst_by_category.{key}"
            )
        return parsed

    @model_validator(mode="after")
    def _check_ranges(self) -> RateCardAssumptions:
        if self.ads_pct is not None and not (Decimal("0") <= self.ads_pct <= Decimal("1")):
            raise ValueError("assumptions.ads_pct must be between 0 and 1")
        if self.return_rate is not None and not (Decimal("0") <= self.return_rate <= Decimal("1")):
            raise ValueError("assumptions.return_rate must be between 0 and 1")
        if self.loss_per_return is not None and self.loss_per_return < Decimal("0"):
            raise ValueError("assumptions.loss_per_return cannot be negative")
        for key, rate in self.gst_by_category.items():
            if rate is not None and not (Decimal("0") <= rate <= Decimal("1")):
                raise ValueError(f"assumptions.gst_by_category.{key} must be between 0 and 1")
        return self


class RateCard(BaseModel):
    """Amazon.in Seller Central rate card copied once by the owner and dated."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    effective_date: date | None = None
    source_url: str | None = None
    fee_gst: Decimal | None = None
    zero_referral_below: Decimal | None = None
    zero_referral_categories: tuple[str, ...] = ()
    referral_by_category: dict[str, Decimal | tuple[ReferralTier, ...] | None] = Field(
        default_factory=dict
    )
    closing_by_price_band: tuple[PriceBand, ...] = ()
    weight_handling: tuple[WeightSlab, ...] = ()
    pick_pack: Decimal | None = None
    inbound_shipping_default: Decimal | None = None
    packaging_default: Decimal | None = None
    assumptions: RateCardAssumptions = Field(default_factory=RateCardAssumptions)

    @field_validator("effective_date", mode="before")
    @classmethod
    def _parse_date(cls, value: Any) -> date | None:
        if value is None:
            return None
        if isinstance(value, datetime):
            raise ValueError("effective_date must be a YYYY-MM-DD date, not datetime")
        if isinstance(value, date):
            return value
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped:
                return None
            return date.fromisoformat(stripped)
        raise TypeError(f"effective_date must be date or ISO string; got {type(value).__name__}")

    @field_validator("source_url", mode="before")
    @classmethod
    def _normalize_url(cls, value: Any) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise TypeError(f"source_url must be str or None; got {type(value).__name__}")
        stripped = value.strip()
        return stripped or None

    @field_validator(
        "fee_gst",
        "zero_referral_below",
        "pick_pack",
        "inbound_shipping_default",
        "packaging_default",
        mode="before",
    )
    @classmethod
    def _parse_dec(cls, value: Any) -> Decimal | None:
        return _coerce_yaml_decimal(value, field_name="rate_card")

    @field_validator("zero_referral_categories", mode="before")
    @classmethod
    def _parse_zero_cats(cls, value: Any) -> tuple[str, ...]:
        if value is None:
            return ()
        if not isinstance(value, (list, tuple)):
            raise ValueError("zero_referral_categories must be a list of category strings")
        out: list[str] = []
        for item in value:
            if not isinstance(item, str) or not item.strip():
                raise ValueError("zero_referral_categories entries must be non-empty strings")
            out.append(item.strip())
        return tuple(out)

    @field_validator("referral_by_category", mode="before")
    @classmethod
    def _parse_referrals(cls, value: Any) -> dict[str, Decimal | tuple[ReferralTier, ...] | None]:
        if value is None:
            return {}
        if not isinstance(value, dict):
            raise ValueError("referral_by_category must be a mapping")
        parsed: dict[str, Decimal | tuple[ReferralTier, ...] | None] = {}
        for key, raw_entry in value.items():
            if not isinstance(key, str) or not key.strip():
                raise ValueError("referral_by_category keys must be non-empty strings")
            if raw_entry is None:
                parsed[key] = None
            elif isinstance(raw_entry, (list, tuple)):
                tiers = tuple(ReferralTier.model_validate(item) for item in raw_entry)
                parsed[key] = tiers
            else:
                dec = _coerce_yaml_decimal(raw_entry, field_name=f"referral_by_category.{key}")
                if dec is not None and not (Decimal("0") <= dec <= Decimal("1")):
                    raise ValueError(f"referral_by_category.{key} must be between 0 and 1")
                parsed[key] = dec
        return parsed

    @field_validator("assumptions", mode="before")
    @classmethod
    def _parse_assumptions(cls, value: Any) -> Any:
        if value is None:
            return RateCardAssumptions()
        return value

    @model_validator(mode="after")
    def _check_ranges(self) -> RateCard:
        if self.fee_gst is not None and not (Decimal("0") <= self.fee_gst <= Decimal("1")):
            raise ValueError("fee_gst must be between 0 and 1")
        for attr in (
            "zero_referral_below",
            "pick_pack",
            "inbound_shipping_default",
            "packaging_default",
        ):
            val = getattr(self, attr)
            if val is not None and val < Decimal("0"):
                raise ValueError(f"{attr} cannot be negative")
        return self

    def age_days(self, today: date | None = None) -> int | None:
        """Return age of effective_date in days, or None when undated."""
        if self.effective_date is None:
            return None
        ref = today or date.today()
        return (ref - self.effective_date).days

    def is_stale(self, today: date | None = None, max_age_days: int = DEFAULT_MAX_AGE_DAYS) -> bool:
        """Return True if the rate card is undated or older than max_age_days."""
        if max_age_days < 0:
            raise ValueError("max_age_days cannot be negative")
        age = self.age_days(today)
        if age is None:
            return True
        return age > max_age_days

    def staleness_warning(
        self, today: date | None = None, max_age_days: int = DEFAULT_MAX_AGE_DAYS
    ) -> str | None:
        """Return a human-readable warning string if undated or stale, else None."""
        age = self.age_days(today)
        if age is None:
            return "rate_card_undated: effective_date is null; confirm fees on Seller Central"
        if age > max_age_days:
            return (
                f"rate_card_stale: effective_date {self.effective_date.isoformat()} "
                f"is {age} days old (limit {max_age_days} days)"
            )
        return None

    def _is_zero_referral_category(self, category: str | None) -> bool:
        if not category or not category.strip():
            return False
        exact = _normalize_key(category)
        slug = _slug_key(category)
        return any(
            _normalize_key(item) == exact or _slug_key(item) == slug
            for item in self.zero_referral_categories
        )

    def lookup_referral_rate(
        self, category: str | None, selling_price: Decimal | int
    ) -> Decimal | None:
        """Look up referral fee rate fraction, returning None if absent or unmatched."""
        price = _strict_lookup_decimal(selling_price, field_name="selling_price")
        if price < Decimal("0"):
            raise ValueError("selling_price cannot be negative")
        if (
            self._is_zero_referral_category(category)
            and self.zero_referral_below is not None
            and price < self.zero_referral_below
        ):
            return Decimal("0")
        found, entry = _lookup_category_value(self.referral_by_category, category)
        if not found or entry is None:
            return None
        if isinstance(entry, Decimal):
            return entry
        for tier in entry:
            if tier.matches(price):
                return tier.rate
        return None

    def lookup_referral(
        self, category: str | None, selling_price: Decimal | int
    ) -> Decimal | None:
        """Look up referral fee amount in INR, returning None if absent or unmatched."""
        price = _strict_lookup_decimal(selling_price, field_name="selling_price")
        rate = self.lookup_referral_rate(category, price)
        if rate is None:
            return None
        return rate * price

    def lookup_closing(self, selling_price: Decimal | int) -> Decimal | None:
        """Look up closing fee in INR for selling_price, or None if unmatched."""
        price = _strict_lookup_decimal(selling_price, field_name="selling_price")
        if price < Decimal("0"):
            raise ValueError("selling_price cannot be negative")
        for band in self.closing_by_price_band:
            if band.matches(price):
                return band.fee
        return None

    def lookup_weight_handling(self, weight_g: Decimal | int) -> Decimal | None:
        """Look up weight handling fee in INR for weight_g, or None if unmatched."""
        grams = _strict_lookup_decimal(weight_g, field_name="weight_g")
        if grams < Decimal("0"):
            raise ValueError("weight_g cannot be negative")
        for slab in self.weight_handling:
            if slab.matches(grams):
                return slab.fee_for(grams)
        return None

    def lookup_gst(self, category: str | None) -> Decimal | None:
        """Look up GST rate fraction for category, returning None if absent."""
        found, rate = _lookup_category_value(self.assumptions.gst_by_category, category)
        if not found:
            return None
        return rate

    def missing_fields(self, category: str | None = None) -> list[str]:
        """List every null/empty rate card field the owner still needs to fill."""
        missing: list[str] = []
        if self.effective_date is None:
            missing.append("effective_date")
        if not self.source_url:
            missing.append("source_url")
        if self.fee_gst is None:
            missing.append("fee_gst")
        if self.zero_referral_below is None:
            missing.append("zero_referral_below")

        cat_label = _slug_key(category) if category and category.strip() else None
        if cat_label is None:
            if not self.zero_referral_categories:
                missing.append("zero_referral_categories")
            if not self.referral_by_category:
                missing.append("referral_by_category")
            else:
                for key, entry in self.referral_by_category.items():
                    if entry is None:
                        missing.append(f"referral_by_category.{key}")
        else:
            found_ref, ref_entry = _lookup_category_value(self.referral_by_category, category)
            is_zero_cat = self._is_zero_referral_category(category)
            if not is_zero_cat and (not found_ref or ref_entry is None):
                missing.append(f"referral_by_category.{cat_label}")

        if not self.closing_by_price_band:
            missing.append("closing_by_price_band")
        if not self.weight_handling:
            missing.append("weight_handling")
        if self.pick_pack is None:
            missing.append("pick_pack")
        if self.inbound_shipping_default is None:
            missing.append("inbound_shipping_default")
        if self.packaging_default is None:
            missing.append("packaging_default")
        if self.assumptions.ads_pct is None:
            missing.append("assumptions.ads_pct")
        if self.assumptions.return_rate is None:
            missing.append("assumptions.return_rate")
        if self.assumptions.loss_per_return is None:
            missing.append("assumptions.loss_per_return")

        if cat_label is None:
            if not self.assumptions.gst_by_category:
                missing.append("assumptions.gst_by_category")
            else:
                for key, rate in self.assumptions.gst_by_category.items():
                    if rate is None:
                        missing.append(f"assumptions.gst_by_category.{key}")
        elif self.lookup_gst(category) is None:
            missing.append(f"assumptions.gst_by_category.{cat_label}")

        return missing


def default_rate_card_path() -> Path:
    """Locate product-research/config/rate_card.yaml safely."""
    env_override = os.getenv("RADAR_RATE_CARD_PATH")
    if env_override:
        return Path(env_override)
    # src/radar/profit/rate_card.py -> apps/worker/src/radar/profit -> product-research
    return Path(__file__).resolve().parents[5] / "config" / "rate_card.yaml"


def parse_rate_card_yaml(text: str) -> RateCard:
    """Parse rate card YAML text using exact Decimal constructors (no float math)."""
    raw = yaml.load(text, Loader=_DecimalSafeLoader)
    if raw is None:
        return RateCard()
    if not isinstance(raw, dict):
        raise ValueError("Rate card YAML root must be a mapping")
    return RateCard.model_validate(raw)


def load_rate_card(path: Path | str | None = None) -> RateCard:
    """Load config/rate_card.yaml with strict Decimal parsing."""
    target = Path(path) if path is not None else default_rate_card_path()
    if not target.exists():
        raise FileNotFoundError(f"Rate card YAML not found: {target}")
    return parse_rate_card_yaml(target.read_text(encoding="utf-8"))
