"""Pure Decimal profit calculator matching CLAUDE.md section 10."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

from radar.profit.rate_card import DEFAULT_MAX_AGE_DAYS, RateCard

_ONE = Decimal("1")
_HUNDRED = Decimal("100")
_TWO_DP = Decimal("0.01")
_ONE_DP = Decimal("0.1")


def ensure_decimal(value: Decimal | int | None, field_name: str = "value") -> Decimal | None:
    """Validate that value is Decimal, int, or None; strictly reject float and bool."""
    if value is None:
        return None
    if isinstance(value, (bool, float)):
        raise TypeError(f"{field_name} must be Decimal or int, got {type(value).__name__}")
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise ValueError(f"{field_name} must be finite")
        return value
    if isinstance(value, int):
        return Decimal(value)
    raise TypeError(f"{field_name} must be Decimal or int, got {type(value).__name__}")


@dataclass(frozen=True)
class ProfitInputs:
    """Explicit inputs for pure section-10 profit calculation (no implicit defaults to 0)."""

    selling_price: Decimal | int | None = None
    supplier_price: Decimal | int | None = None
    pack_qty: Decimal | int | None = Decimal("1")
    inbound_shipping: Decimal | int | None = None
    packaging: Decimal | int | None = None
    landed_cost_override: Decimal | int | None = None
    gst_rate: Decimal | int | None = None
    referral_fee: Decimal | int | None = None
    closing_fee: Decimal | int | None = None
    weight_handling_fee: Decimal | int | None = None
    pick_pack_fee: Decimal | int | None = None
    fee_gst: Decimal | int | None = None
    ads_pct: Decimal | int | None = None
    return_rate: Decimal | int | None = None
    loss_per_return: Decimal | int | None = None


@dataclass(frozen=True)
class ProfitEstimate:
    """Result of pure section-10 profit calculation. Missing inputs yield status='unknown'."""

    status: Literal["ok", "unknown"]
    net: Decimal | None
    margin: Decimal | None
    roi: Decimal | None
    missing_fields: tuple[str, ...] = ()
    net_raw: Decimal | None = None
    margin_pct: Decimal | None = None
    roi_pct: Decimal | None = None
    landed_cost: Decimal | None = None
    revenue_ex_gst: Decimal | None = None
    fee_subtotal: Decimal | None = None
    fee_gst_amount: Decimal | None = None
    total_fees: Decimal | None = None
    ads_cost: Decimal | None = None
    expected_return_loss: Decimal | None = None
    warnings: tuple[str, ...] = ()
    assumes_no_itc: bool = True

    @property
    def display_net(self) -> str:
        """Render net INR value or 'Unknown' when missing."""
        return "Unknown" if self.net is None else f"₹{self.net:.2f}"

    @property
    def display_margin(self) -> str:
        """Render margin percentage or 'Unknown' when missing."""
        return "Unknown" if self.margin_pct is None else f"{self.margin_pct:.1f}%"

    @property
    def display_roi(self) -> str:
        """Render ROI percentage or 'Unknown' when missing."""
        return "Unknown" if self.roi_pct is None else f"{self.roi_pct:.1f}%"


def _check_non_negative(value: Decimal | None, field_name: str) -> None:
    if value is not None and value < Decimal("0"):
        raise ValueError(f"{field_name} cannot be negative")


def _check_ratio(value: Decimal | None, field_name: str) -> None:
    if value is not None and not (Decimal("0") <= value <= _ONE):
        raise ValueError(f"{field_name} must be between 0 and 1")


def calculate_profit(
    inputs: ProfitInputs,
    *,
    extra_missing: tuple[str, ...] = (),
    warnings: tuple[str, ...] = (),
) -> ProfitEstimate:
    """Compute section-10 profit using pure Decimal math.

    Formulas (assuming no input tax credit; confirm with CA):
      C = supplier_price * pack_qty + inbound_shipping + packaging
      fees = (referral + closing + weight_handling + pick_pack) * (1 + fee_gst)
      net = P / (1 + g) - fees - C - ads_pct * P - return_rate * loss_per_return
      margin = net / P
      roi = net / C

    If ANY required input/fee/assumption is None, returns status='unknown' with
    net=None, margin=None, roi=None, and missing_fields listing every missing item.
    """
    # Validate all field types first so float/bool ALWAYS raise TypeError even if another field is None.
    selling_price = ensure_decimal(inputs.selling_price, "selling_price")
    supplier_price = ensure_decimal(inputs.supplier_price, "supplier_price")
    pack_qty = ensure_decimal(inputs.pack_qty, "pack_qty")
    inbound_shipping = ensure_decimal(inputs.inbound_shipping, "inbound_shipping")
    packaging = ensure_decimal(inputs.packaging, "packaging")
    landed_override = ensure_decimal(inputs.landed_cost_override, "landed_cost_override")
    gst_rate = ensure_decimal(inputs.gst_rate, "gst_rate")
    referral_fee = ensure_decimal(inputs.referral_fee, "referral_fee")
    closing_fee = ensure_decimal(inputs.closing_fee, "closing_fee")
    weight_handling_fee = ensure_decimal(inputs.weight_handling_fee, "weight_handling_fee")
    pick_pack_fee = ensure_decimal(inputs.pick_pack_fee, "pick_pack_fee")
    fee_gst = ensure_decimal(inputs.fee_gst, "fee_gst")
    ads_pct = ensure_decimal(inputs.ads_pct, "ads_pct")
    return_rate = ensure_decimal(inputs.return_rate, "return_rate")
    loss_per_return = ensure_decimal(inputs.loss_per_return, "loss_per_return")

    # Domain checks for provided values.
    if selling_price is not None and selling_price <= Decimal("0"):
        raise ValueError("selling_price must be > 0")
    if pack_qty is not None and pack_qty <= Decimal("0"):
        raise ValueError("pack_qty must be > 0")
    _check_non_negative(supplier_price, "supplier_price")
    _check_non_negative(inbound_shipping, "inbound_shipping")
    _check_non_negative(packaging, "packaging")
    _check_non_negative(landed_override, "landed_cost_override")
    _check_non_negative(referral_fee, "referral_fee")
    _check_non_negative(closing_fee, "closing_fee")
    _check_non_negative(weight_handling_fee, "weight_handling_fee")
    _check_non_negative(pick_pack_fee, "pick_pack_fee")
    _check_non_negative(loss_per_return, "loss_per_return")
    _check_ratio(gst_rate, "gst_rate")
    _check_ratio(fee_gst, "fee_gst")
    _check_ratio(ads_pct, "ads_pct")
    _check_ratio(return_rate, "return_rate")

    missing: list[str] = list(extra_missing)

    def _need(value: Decimal | None, name: str) -> None:
        if value is None and name not in missing:
            missing.append(name)

    _need(selling_price, "selling_price")
    if landed_override is None:
        _need(supplier_price, "supplier_price")
        _need(pack_qty, "pack_qty")
        _need(inbound_shipping, "inbound_shipping")
        _need(packaging, "packaging")
    _need(gst_rate, "gst_rate")
    _need(referral_fee, "referral_fee")
    _need(closing_fee, "closing_fee")
    _need(weight_handling_fee, "weight_handling_fee")
    _need(pick_pack_fee, "pick_pack_fee")
    _need(fee_gst, "fee_gst")
    _need(ads_pct, "ads_pct")
    _need(return_rate, "return_rate")
    _need(loss_per_return, "loss_per_return")

    if missing:
        return ProfitEstimate(
            status="unknown",
            net=None,
            margin=None,
            roi=None,
            missing_fields=tuple(missing),
            warnings=warnings,
        )

    assert selling_price is not None
    assert gst_rate is not None
    assert referral_fee is not None
    assert closing_fee is not None
    assert weight_handling_fee is not None
    assert pick_pack_fee is not None
    assert fee_gst is not None
    assert ads_pct is not None
    assert return_rate is not None
    assert loss_per_return is not None

    if landed_override is not None:
        landed_cost = landed_override
    else:
        assert supplier_price is not None
        assert pack_qty is not None
        assert inbound_shipping is not None
        assert packaging is not None
        landed_cost = supplier_price * pack_qty + inbound_shipping + packaging

    revenue_ex_gst = selling_price / (_ONE + gst_rate)
    fee_subtotal = referral_fee + closing_fee + weight_handling_fee + pick_pack_fee
    fee_gst_amount = fee_subtotal * fee_gst
    total_fees = fee_subtotal * (_ONE + fee_gst)
    ads_cost = ads_pct * selling_price
    expected_return_loss = return_rate * loss_per_return
    net_raw = revenue_ex_gst - total_fees - landed_cost - ads_cost - expected_return_loss
    net = net_raw.quantize(_TWO_DP, rounding=ROUND_HALF_UP)
    margin = net_raw / selling_price
    margin_pct = (margin * _HUNDRED).quantize(_ONE_DP, rounding=ROUND_HALF_UP)

    out_warnings = list(warnings)
    if landed_cost > Decimal("0"):
        roi: Decimal | None = net_raw / landed_cost
        roi_pct: Decimal | None = (roi * _HUNDRED).quantize(_ONE_DP, rounding=ROUND_HALF_UP)
    else:
        roi = None
        roi_pct = None
        out_warnings.append("zero_landed_cost_roi_undefined")

    return ProfitEstimate(
        status="ok",
        net=net,
        margin=margin,
        roi=roi,
        missing_fields=(),
        net_raw=net_raw,
        margin_pct=margin_pct,
        roi_pct=roi_pct,
        landed_cost=landed_cost,
        revenue_ex_gst=revenue_ex_gst,
        fee_subtotal=fee_subtotal,
        fee_gst_amount=fee_gst_amount,
        total_fees=total_fees,
        ads_cost=ads_cost,
        expected_return_loss=expected_return_loss,
        warnings=tuple(out_warnings),
    )


def estimate_profit_from_rate_card(
    rate_card: RateCard,
    *,
    selling_price: Decimal | int | None,
    supplier_price: Decimal | int | None,
    category: str | None = None,
    pack_qty: Decimal | int | None = Decimal("1"),
    weight_g: Decimal | int | None = None,
    inbound_shipping: Decimal | int | None = None,
    packaging: Decimal | int | None = None,
    today: date | None = None,
    max_age_days: int = DEFAULT_MAX_AGE_DAYS,
) -> ProfitEstimate:
    """Resolve fees and assumptions strictly from rate_card and calculate section-10 profit."""
    price = ensure_decimal(selling_price, "selling_price")
    sup_price = ensure_decimal(supplier_price, "supplier_price")
    qty = ensure_decimal(pack_qty, "pack_qty")
    grams = ensure_decimal(weight_g, "weight_g")
    inbound = ensure_decimal(inbound_shipping, "inbound_shipping")
    pack = ensure_decimal(packaging, "packaging")

    if inbound is None:
        inbound = rate_card.inbound_shipping_default
    if pack is None:
        pack = rate_card.packaging_default

    referral_fee = (
        rate_card.lookup_referral(category, price) if price is not None and price > 0 else None
    )
    closing_fee = rate_card.lookup_closing(price) if price is not None and price > 0 else None
    weight_handling_fee = (
        rate_card.lookup_weight_handling(grams) if grams is not None and grams >= 0 else None
    )
    gst_rate = rate_card.lookup_gst(category)

    extra_missing: list[str] = []
    if not category or not category.strip():
        extra_missing.append("category")
    if grams is None:
        extra_missing.append("weight_g")

    warnings: list[str] = []
    stale_msg = rate_card.staleness_warning(today=today, max_age_days=max_age_days)
    if stale_msg is not None:
        warnings.append(stale_msg)

    inputs = ProfitInputs(
        selling_price=price,
        supplier_price=sup_price,
        pack_qty=qty,
        inbound_shipping=inbound,
        packaging=pack,
        gst_rate=gst_rate,
        referral_fee=referral_fee,
        closing_fee=closing_fee,
        weight_handling_fee=weight_handling_fee,
        pick_pack_fee=rate_card.pick_pack,
        fee_gst=rate_card.fee_gst,
        ads_pct=rate_card.assumptions.ads_pct,
        return_rate=rate_card.assumptions.return_rate,
        loss_per_return=rate_card.assumptions.loss_per_return,
    )
    return calculate_profit(
        inputs,
        extra_missing=tuple(extra_missing),
        warnings=tuple(warnings),
    )
