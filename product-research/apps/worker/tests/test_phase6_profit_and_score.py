"""Phase 6 exhaustive table tests: rate card, pure Decimal profit, gates, and scoring."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

from radar.config import load_yaml_defaults
from radar.profit import (
    COMPLIANCE_CLASSES,
    GateConfig,
    PriceBand,
    ProfitEstimate,
    ProfitInputs,
    RateCard,
    RateCardAssumptions,
    ReferralTier,
    WeightSlab,
    calculate_profit,
    default_rate_card_path,
    estimate_profit_from_rate_card,
    evaluate_gates,
    load_rate_card,
    parse_rate_card_yaml,
)
from radar.score import (
    SCORING_DISCLAIMER,
    SCORING_VERSION,
    CompetitionCutoffsSpec,
    DemandObservation,
    ScoreConfig,
    ScoreInputs,
    score_product,
)

EXPECTED_DEFAULT_MISSING_FIELDS = [
    "effective_date",
    "source_url",
    "zero_referral_categories",
    "referral_by_category",
    "closing_by_price_band",
    "weight_handling",
    "pick_pack",
    "inbound_shipping_default",
    "packaging_default",
    "assumptions.ads_pct",
    "assumptions.return_rate",
    "assumptions.loss_per_return",
    "assumptions.gst_by_category",
]


def _complete_synthetic_rate_card(*, effective_date: date = date(2026, 12, 1)) -> RateCard:
    """Synthetic fixture rate card for unit tests only (NOT real Amazon fees)."""
    return RateCard(
        effective_date=effective_date,
        source_url="https://example.invalid/synthetic-rate-card",
        fee_gst=Decimal("0.18"),
        zero_referral_below=Decimal("1000"),
        zero_referral_categories=("home_kitchen",),
        referral_by_category={
            "home_kitchen": Decimal("0.08"),
            "tiered_cat": (
                ReferralTier(min_price=Decimal("0"), max_price=Decimal("500"), rate=Decimal("0.05")),
                ReferralTier(min_price=Decimal("501"), max_price=None, rate=Decimal("0.12")),
            ),
            "unfilled_cat": None,
        },
        closing_by_price_band=(
            PriceBand(min_price=Decimal("0"), max_price=Decimal("500"), fee=Decimal("26")),
            PriceBand(min_price=Decimal("501"), max_price=Decimal("1000"), fee=Decimal("51")),
        ),
        weight_handling=(
            WeightSlab(min_weight_g=Decimal("0"), max_weight_g=Decimal("500"), fee=Decimal("65")),
            WeightSlab(
                min_weight_g=Decimal("501"),
                max_weight_g=None,
                fee=Decimal("65"),
                step_g=Decimal("500"),
                extra_fee_per_step=Decimal("20"),
            ),
        ),
        pick_pack=Decimal("0"),
        inbound_shipping_default=Decimal("20"),
        packaging_default=Decimal("10"),
        assumptions=RateCardAssumptions(
            ads_pct=Decimal("0.10"),
            return_rate=Decimal("0.05"),
            loss_per_return=Decimal("60"),
            gst_by_category={
                "home_kitchen": Decimal("0.18"),
                "tiered_cat": Decimal("0.12"),
                "unfilled_cat": None,
            },
        ),
    )


def _section10_inputs(**overrides: object) -> ProfitInputs:
    base: dict[str, object] = {
        "selling_price": Decimal("499"),
        "landed_cost_override": Decimal("150"),
        "gst_rate": Decimal("0.18"),
        "referral_fee": Decimal("0"),
        "closing_fee": Decimal("26"),
        "weight_handling_fee": Decimal("65"),
        "pick_pack_fee": Decimal("0"),
        "fee_gst": Decimal("0.18"),
        "ads_pct": Decimal("0.10"),
        "return_rate": Decimal("0.05"),
        "loss_per_return": Decimal("60"),
    }
    base.update(overrides)
    return ProfitInputs(**base)  # type: ignore[arg-type]


def _section10_component_inputs(**overrides: object) -> ProfitInputs:
    base: dict[str, object] = {
        "selling_price": Decimal("499"),
        "supplier_price": Decimal("60"),
        "pack_qty": 2,
        "inbound_shipping": Decimal("20"),
        "packaging": Decimal("10"),
        "gst_rate": Decimal("0.18"),
        "referral_fee": Decimal("0"),
        "closing_fee": Decimal("26"),
        "weight_handling_fee": Decimal("65"),
        "pick_pack_fee": Decimal("0"),
        "fee_gst": Decimal("0.18"),
        "ads_pct": Decimal("0.10"),
        "return_rate": Decimal("0.05"),
        "loss_per_return": Decimal("60"),
    }
    base.update(overrides)
    return ProfitInputs(**base)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Rate card loading, staleness, missing fields, and fee lookups
# ---------------------------------------------------------------------------


def test_default_rate_card_leaves_owner_fields_null_and_reports_missing() -> None:
    path = default_rate_card_path()
    assert path.exists()
    card = load_rate_card(path)

    assert card.effective_date is None
    assert card.source_url is None
    assert card.fee_gst == Decimal("0.18")
    assert card.zero_referral_below == Decimal("1000")
    assert card.zero_referral_categories == ()
    assert card.referral_by_category == {}
    assert card.closing_by_price_band == ()
    assert card.weight_handling == ()
    assert card.pick_pack is None
    assert card.inbound_shipping_default is None
    assert card.packaging_default is None
    assert card.assumptions.ads_pct is None
    assert card.assumptions.return_rate is None
    assert card.assumptions.loss_per_return is None
    assert card.assumptions.gst_by_category == {}

    assert card.is_stale(today=date(2026, 12, 24)) is True
    assert "undated" in (card.staleness_warning(today=date(2026, 12, 24)) or "")
    assert card.missing_fields() == EXPECTED_DEFAULT_MISSING_FIELDS

    # Category-scoped missing fields
    cat_missing = card.missing_fields(category="Home & Kitchen")
    assert "referral_by_category.home_kitchen" in cat_missing
    assert "assumptions.gst_by_category.home_kitchen" in cat_missing

    # Profit estimate on owner-unfilled rate card MUST be unknown (never 0)
    est = estimate_profit_from_rate_card(
        card,
        selling_price=Decimal("499"),
        supplier_price=Decimal("60"),
        pack_qty=2,
        category="home_kitchen",
        weight_g=300,
        today=date(2026, 12, 24),
    )
    assert est.status == "unknown"
    assert est.net is None
    assert est.margin is None
    assert est.roi is None
    assert est.display_net == "Unknown"
    assert est.display_margin == "Unknown"
    assert est.display_roi == "Unknown"
    assert set(est.missing_fields) == {
        "inbound_shipping",
        "packaging",
        "gst_rate",
        "referral_fee",
        "closing_fee",
        "weight_handling_fee",
        "pick_pack_fee",
        "ads_pct",
        "return_rate",
        "loss_per_return",
    }


def test_yaml_decimal_loader_preserves_exact_scalars_without_float_math(tmp_path: Path) -> None:
    yaml_text = """
effective_date: 2026-12-01
source_url: "https://example.invalid/card"
fee_gst: 0.18
zero_referral_below: 1000
zero_referral_categories: ["home_kitchen"]
referral_by_category:
  other: 0.10
closing_by_price_band:
  - max_price: 500
    fee: 26.50
weight_handling:
  - max_weight_g: 500
    fee: 65.10
pick_pack: 0.20
inbound_shipping_default: 15.30
packaging_default: 10.00
assumptions:
  ads_pct: 0.10
  return_rate: 0.05
  loss_per_return: 60.00
  gst_by_category:
    home_kitchen: 0.18
"""
    file_path = tmp_path / "rate_card.yaml"
    file_path.write_text(yaml_text, encoding="utf-8")
    card = load_rate_card(file_path)

    assert isinstance(card.fee_gst, Decimal)
    assert isinstance(card.pick_pack, Decimal)
    assert card.weight_handling[0].fee + card.pick_pack == Decimal("65.30")
    assert card.weight_handling[0].fee == Decimal("65.10")
    assert card.assumptions.ads_pct == Decimal("0.10")
    assert card.missing_fields() == []
    assert card.is_stale(today=date(2026, 12, 24)) is False


@pytest.mark.parametrize(
    ("eff_date", "today", "max_age", "expected_stale"),
    [
        (None, date(2026, 12, 24), 90, True),
        (date(2026, 12, 24), date(2026, 12, 24), 90, False),
        (date(2026, 9, 25), date(2026, 12, 24), 90, False),  # exactly 90 days
        (date(2026, 9, 24), date(2026, 12, 24), 90, True),  # 91 days -> stale
        (date(2026, 11, 24), date(2026, 12, 24), 30, False),  # exactly 30 days
        (date(2026, 11, 23), date(2026, 12, 24), 30, True),  # 31 days -> stale
    ],
)
def test_rate_card_staleness_boundaries(
    eff_date: date | None, today: date, max_age: int, expected_stale: bool
) -> None:
    card = RateCard(effective_date=eff_date)
    assert card.is_stale(today=today, max_age_days=max_age) is expected_stale
    warn = card.staleness_warning(today=today, max_age_days=max_age)
    assert (warn is not None) is expected_stale


def test_rate_card_lookups_return_none_when_absent_or_unmatched() -> None:
    card = _complete_synthetic_rate_card()

    # Zero referral strictly below 1000 for eligible category
    assert card.lookup_referral("Home & Kitchen", Decimal("499")) == Decimal("0")
    assert card.lookup_referral("home_kitchen", Decimal("999.99")) == Decimal("0")
    # At 1000 falls through to referral_by_category (0.08 * 1000 = 80)
    assert card.lookup_referral("home_kitchen", Decimal("1000")) == Decimal("80.00")
    # Tiered category
    assert card.lookup_referral("tiered_cat", Decimal("400")) == Decimal("20.00")
    assert card.lookup_referral("tiered_cat", Decimal("600")) == Decimal("72.00")
    # Absent / null entries NEVER default to 0
    assert card.lookup_referral("unknown_cat", Decimal("499")) is None
    assert card.lookup_referral("unfilled_cat", Decimal("499")) is None
    assert card.lookup_referral(None, Decimal("499")) is None

    # Closing bands
    assert card.lookup_closing(Decimal("499")) == Decimal("26")
    assert card.lookup_closing(Decimal("500")) == Decimal("26")
    assert card.lookup_closing(Decimal("501")) == Decimal("51")
    assert card.lookup_closing(Decimal("1500")) is None

    # Weight slabs including incremental steps (ceil((1200 - 501) / 500) = 2 -> 65 + 40 = 105)
    assert card.lookup_weight_handling(Decimal("300")) == Decimal("65")
    assert card.lookup_weight_handling(Decimal("500")) == Decimal("65")
    assert card.lookup_weight_handling(Decimal("501")) == Decimal("65")
    assert card.lookup_weight_handling(Decimal("750")) == Decimal("85")
    assert card.lookup_weight_handling(Decimal("1200")) == Decimal("105")
    assert card.lookup_weight_handling(Decimal("1600")) == Decimal("125")

    # GST lookup
    assert card.lookup_gst("home_kitchen") == Decimal("0.18")
    assert card.lookup_gst("Home & Kitchen") == Decimal("0.18")
    assert card.lookup_gst("tiered_cat") == Decimal("0.12")
    assert card.lookup_gst("unfilled_cat") is None
    assert card.lookup_gst("missing_cat") is None
    assert card.lookup_gst(None) is None

    # Missing fields catches null dict values explicitly
    assert "referral_by_category.unfilled_cat" in card.missing_fields()
    assert "assumptions.gst_by_category.unfilled_cat" in card.missing_fields()
    assert "assumptions.gst_by_category.missing_cat" in card.missing_fields(category="missing_cat")


def test_parse_rate_card_rejects_bad_yaml_root_and_bool() -> None:
    with pytest.raises(ValueError, match="mapping"):
        parse_rate_card_yaml("- item1\n- item2\n")
    with pytest.raises(TypeError, match="bool"):
        parse_rate_card_yaml("fee_gst: true\n")


# ---------------------------------------------------------------------------
# Section 10 pure Decimal profit calculator
# ---------------------------------------------------------------------------


def test_section10_exact_profit_fixture_override_and_components() -> None:
    for est in (
        calculate_profit(_section10_inputs()),
        calculate_profit(_section10_component_inputs()),
    ):
        assert est.status == "ok"
        assert est.missing_fields == ()
        assert est.assumes_no_itc is True
        assert est.landed_cost == Decimal("150")
        assert est.fee_subtotal == Decimal("91")
        assert est.fee_gst_amount == Decimal("16.38")
        assert est.total_fees == Decimal("107.38")
        assert est.ads_cost == Decimal("49.90")
        assert est.expected_return_loss == Decimal("3.00")
        assert est.net == Decimal("112.60")
        assert est.margin_pct == Decimal("22.6")
        assert est.roi_pct == Decimal("75.1")
        assert est.display_net == "₹112.60"
        assert est.display_margin == "22.6%"
        assert est.display_roi == "75.1%"
        assert est.margin is not None
        assert Decimal("0.2256") < est.margin < Decimal("0.2257")
        assert est.roi is not None
        assert Decimal("0.7506") < est.roi < Decimal("0.7507")


def test_estimate_profit_from_rate_card_matches_section10_fixture_and_warns_stale() -> None:
    stale_card = _complete_synthetic_rate_card(effective_date=date(2026, 9, 1))
    est = estimate_profit_from_rate_card(
        stale_card,
        selling_price=Decimal("499"),
        supplier_price=Decimal("60"),
        pack_qty=2,
        category="home_kitchen",
        weight_g=300,
        today=date(2026, 12, 24),
    )
    assert est.status == "ok"
    assert est.net == Decimal("112.60")
    assert est.margin_pct == Decimal("22.6")
    assert est.roi_pct == Decimal("75.1")
    assert any("rate_card_stale" in w for w in est.warnings)


@pytest.mark.parametrize(
    "missing_field",
    [
        "selling_price",
        "supplier_price",
        "pack_qty",
        "inbound_shipping",
        "packaging",
        "gst_rate",
        "referral_fee",
        "closing_fee",
        "weight_handling_fee",
        "pick_pack_fee",
        "fee_gst",
        "ads_pct",
        "return_rate",
        "loss_per_return",
    ],
)
def test_every_null_profit_input_returns_unknown_never_zero(missing_field: str) -> None:
    est = calculate_profit(_section10_component_inputs(**{missing_field: None}))
    assert est.status == "unknown"
    assert est.net is None
    assert est.margin is None
    assert est.roi is None
    assert missing_field in est.missing_fields


def test_zero_landed_cost_does_not_divide_by_zero() -> None:
    est = calculate_profit(_section10_inputs(landed_cost_override=Decimal("0")))
    assert est.status == "ok"
    assert est.roi is None
    assert est.display_roi == "Unknown"
    assert "zero_landed_cost_roi_undefined" in est.warnings


# ---------------------------------------------------------------------------
# Gates: margin, net, unknown profit, unsure match, IP, 8 compliance classes
# ---------------------------------------------------------------------------


def _good_profit(net: str = "112.60", margin: str = "0.226") -> ProfitEstimate:
    return ProfitEstimate(
        status="ok",
        net=Decimal(net),
        margin=Decimal(margin),
        roi=Decimal("0.751"),
        margin_pct=Decimal(margin) * Decimal("100"),
    )


@pytest.mark.parametrize(
    ("profit", "match_verdict", "expected_decision", "expected_rec", "expected_flag"),
    [
        (_good_profit("112.60", "0.226"), "exact", "pass", True, None),
        (_good_profit("60.00", "0.20"), "similar", "pass", True, None),
        (_good_profit("100.00", "0.1999"), "exact", "reject", False, "low_margin"),
        (_good_profit("59.99", "0.30"), "exact", "reject", False, "low_net"),
        (_good_profit("40.00", "0.15"), "exact", "reject", False, "reject"),
        (None, "exact", "hold", False, "unknown_profit"),
        (
            ProfitEstimate(status="unknown", net=None, margin=None, roi=None, missing_fields=("fee_gst",)),
            "exact",
            "hold",
            False,
            "unknown_profit",
        ),
        (_good_profit("112.60", "0.226"), "unsure", "hold", False, "unsure_match"),
        (_good_profit("112.60", "0.226"), "different", "hold", False, "different_match"),
    ],
)
def test_profit_and_match_gates(
    profit: ProfitEstimate | None,
    match_verdict: str,
    expected_decision: str,
    expected_rec: bool,
    expected_flag: str | None,
) -> None:
    result = evaluate_gates(
        profit,
        title="Plain bamboo desk organizer",
        match_verdict=match_verdict,
    )
    assert result.decision == expected_decision
    assert result.recommended is expected_rec
    if expected_flag is not None:
        assert expected_flag in result.flags


def test_configurable_gate_thresholds_from_yaml_defaults() -> None:
    cfg = GateConfig.from_yaml_defaults(load_yaml_defaults())
    assert cfg.min_margin_pct == Decimal("0.20")
    assert cfg.min_net_inr == Decimal("60")

    strict_cfg = GateConfig(min_margin_pct=Decimal("0.30"), min_net_inr=Decimal("100"))
    res = evaluate_gates(_good_profit("112.60", "0.25"), title="Plain jute basket", config=strict_cfg)
    assert res.decision == "reject"
    assert "low_margin" in res.flags


@pytest.mark.parametrize(
    ("title", "expected_match"),
    [
        ("Wireless earbuds first copy 1:1", "first copy"),
        ("Replica handbag luxury logo", "replica"),
        ("Nike running shoes surplus", "nike"),
        ("Milton thermos flask", "milton"),
    ],
)
def test_ip_review_gate(title: str, expected_match: str) -> None:
    res = evaluate_gates(_good_profit(), title=title, match_verdict="exact")
    assert "ip_review" in res.flags
    assert res.needs_review is True
    assert expected_match in res.ip_matches


@pytest.mark.parametrize(
    ("expected_class", "title"),
    [
        ("toys", "Wooden baby kids toy puzzle"),
        ("electricals", "Fast USB cable charger adapter 20W"),
        ("cosmetics", "Vitamin C facial skincare serum"),
        ("food_contact", "Stainless steel insulated lunch box"),
        ("medical", "Digital infrared thermometer"),
        ("liquids", "Lavender room spray essential oil"),
        ("batteries", "Rechargeable lithium power bank"),
        ("sharp", "Chef stainless kitchen knife blade"),
    ],
)
def test_all_eight_compliance_classes(expected_class: str, title: str) -> None:
    assert expected_class in COMPLIANCE_CLASSES
    res = evaluate_gates(_good_profit(), title=title, match_verdict="exact")
    assert "compliance_review" in res.flags
    assert expected_class in res.compliance_classes
    assert res.needs_review is True


@pytest.mark.parametrize(
    "clean_title",
    [
        "Steam press ironing cloth cover",  # must not match "tea"
        "Excellent angel wall frame decor",  # must not match "cell" or "gel"
        "Shoulderblade posture canvas chart",  # must not match "blade"
        "Unplug reminder desk sign",  # must not match "plug"
    ],
)
def test_compliance_word_boundaries_avoid_false_positives(clean_title: str) -> None:
    res = evaluate_gates(_good_profit(), title=clean_title, match_verdict="exact")
    assert "compliance_review" not in res.flags
    assert "ip_review" not in res.flags
    assert res.needs_review is False


# ---------------------------------------------------------------------------
# Section 10 pure Decimal scorer
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("margin", "expected_pts"),
    [
        (None, Decimal("0.00")),
        (Decimal("0.19"), Decimal("0.00")),
        (Decimal("0.20"), Decimal("0.00")),
        (Decimal("0.225"), Decimal("3.00")),
        (Decimal("0.325"), Decimal("15.00")),
        (Decimal("0.45"), Decimal("30.00")),
        (Decimal("0.60"), Decimal("30.00")),
    ],
)
def test_scorer_margin_curve(margin: Decimal | None, expected_pts: Decimal) -> None:
    out = score_product(ScoreInputs(margin=margin))
    assert out.margin_points == expected_pts
    assert out.scoring_version == SCORING_VERSION == "v1.0"
    assert out.disclaimer == SCORING_DISCLAIMER == "Ranking aid, not a sales forecast."


@pytest.mark.parametrize(
    ("badge", "status", "expected_pts", "expected_known"),
    [
        (None, "NOT_SHOWN", Decimal("0.00"), False),
        (None, "NOT_CHECKED", Decimal("0.00"), False),
        (49, "SHOWN", Decimal("0.00"), True),
        (50, "SHOWN", Decimal("15.00"), True),
        (100, "SHOWN", Decimal("22.00"), True),
        (300, "SHOWN", Decimal("27.00"), True),
        (500, "SHOWN", Decimal("31.00"), True),
        (1000, "SHOWN", Decimal("35.00"), True),
        (3000, "SHOWN", Decimal("35.00"), True),
    ],
)
def test_scorer_demand_bands_and_not_shown_safety(
    badge: int | None,
    status: str,
    expected_pts: Decimal,
    expected_known: bool,
) -> None:
    out = score_product(
        ScoreInputs(
            best_demand_badge=badge,
            demand_status=status,  # type: ignore[arg-type]
        )
    )
    assert out.demand_points == expected_pts
    assert out.demand_known is expected_known
    if status == "NOT_SHOWN":
        assert "demand_not_shown_never_zero" in out.warnings
        assert "demand_badge" in out.missing_signals


def test_scorer_demand_uses_best_exact_or_similar_and_ignores_unsure_different() -> None:
    obs = (
        DemandObservation(match_verdict="unsure", bought_past_month_min=3000, demand_status="SHOWN"),
        DemandObservation(match_verdict="different", bought_past_month_min=5000, demand_status="SHOWN"),
        DemandObservation(match_verdict="similar", bought_past_month_min=100, demand_status="SHOWN"),
        DemandObservation(match_verdict="exact", bought_past_month_min=300, demand_status="SHOWN"),
    )
    out = score_product(ScoreInputs(demand_observations=obs))
    assert out.best_demand_badge == 300
    assert out.demand_points == Decimal("27.00")
    assert out.demand_status == "SHOWN"

    only_unsure = (
        DemandObservation(match_verdict="unsure", bought_past_month_min=1000, demand_status="SHOWN"),
    )
    out_unsure = score_product(ScoreInputs(demand_observations=only_unsure))
    assert out_unsure.best_demand_badge is None
    assert out_unsure.demand_known is False
    assert out_unsure.demand_points == Decimal("0.00")


@pytest.mark.parametrize(
    ("median_reviews", "close_matches", "strong_brands", "exp_rev", "exp_close", "exp_brand"),
    [
        (0, 0, 0, Decimal("10.00"), Decimal("8.00"), Decimal("7.00")),
        (100, 3, 1, Decimal("10.00"), Decimal("8.00"), Decimal("7.00")),
        (101, 4, 2, Decimal("6.00"), Decimal("5.00"), Decimal("4.00")),
        (500, 7, 3, Decimal("6.00"), Decimal("5.00"), Decimal("4.00")),
        (501, 8, 4, Decimal("3.00"), Decimal("2.00"), Decimal("0.00")),
        (1500, 12, 5, Decimal("3.00"), Decimal("2.00"), Decimal("0.00")),
        (1501, 13, 6, Decimal("0.00"), Decimal("0.00"), Decimal("0.00")),
        (None, None, None, Decimal("0.00"), Decimal("0.00"), Decimal("0.00")),
    ],
)
def test_scorer_competition_cutoffs(
    median_reviews: int | None,
    close_matches: int | None,
    strong_brands: int | None,
    exp_rev: Decimal,
    exp_close: Decimal,
    exp_brand: Decimal,
) -> None:
    cfg = ScoreConfig.from_yaml_defaults(load_yaml_defaults())
    out = score_product(
        ScoreInputs(
            median_reviews=median_reviews,
            close_matches=close_matches,
            strong_brands=strong_brands,
        ),
        config=cfg,
    )
    assert out.median_reviews_points == exp_rev
    assert out.close_matches_points == exp_close
    assert out.strong_brands_points == exp_brand
    assert out.competition_points == exp_rev + exp_close + exp_brand


def test_scorer_data_quality_and_completeness_full_and_partial() -> None:
    full = score_product(
        ScoreInputs(
            margin=Decimal("0.45"),
            demand_observations=(
                DemandObservation(match_verdict="exact", bought_past_month_min=1000, demand_status="SHOWN"),
            ),
            median_reviews=50,
            close_matches=2,
            strong_brands=1,
            extraction_confidence=Decimal("1.0"),
            match_verdict="exact",
        )
    )
    assert full.total == Decimal("100.00")
    assert full.data_quality_points == Decimal("10.00")
    assert full.data_completeness == Decimal("1.00")
    assert full.missing_signals == ()

    similar_no_margin = score_product(
        ScoreInputs(
            margin=None,
            best_demand_badge=100,
            demand_status="SHOWN",
            median_reviews=50,
            close_matches=2,
            strong_brands=1,
            extraction_confidence=Decimal("0.8"),
            match_verdict="similar",
        )
    )
    assert similar_no_margin.extraction_quality_points == Decimal("4.00")
    assert similar_no_margin.match_quality_points == Decimal("3.00")
    assert similar_no_margin.data_completeness == Decimal("0.70")
    assert similar_no_margin.missing_signals == ("margin",)

    empty = score_product(ScoreInputs(demand_status="NOT_SHOWN"))
    assert empty.total == Decimal("0.00")
    assert empty.data_completeness == Decimal("0.00")
    assert "demand_not_shown_never_zero" in empty.warnings

    custom_cfg = ScoreConfig(
        competition_cutoffs=CompetitionCutoffsSpec(
            median_reviews_low_max=200,
            median_reviews_medium_max=800,
            median_reviews_high_max=2000,
        )
    )
    assert score_product(ScoreInputs(median_reviews=180), config=custom_cfg).median_reviews_points == Decimal("10.00")


# ---------------------------------------------------------------------------
# Pure-Decimal float / bool rejection
# ---------------------------------------------------------------------------


def test_pure_decimal_rejects_float_and_bool_everywhere() -> None:
    card = _complete_synthetic_rate_card()

    with pytest.raises(TypeError):
        calculate_profit(_section10_inputs(selling_price=499.0))  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        # Must reject float even when another required field is None
        calculate_profit(_section10_component_inputs(supplier_price=None, ads_pct=0.1))  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        calculate_profit(_section10_inputs(pick_pack_fee=True))  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        estimate_profit_from_rate_card(card, selling_price=499.0, supplier_price=60)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        card.lookup_referral("home_kitchen", 499.0)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        card.lookup_closing(499.0)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        card.lookup_weight_handling(250.5)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        GateConfig(min_margin_pct=0.2)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        GateConfig(min_net_inr=False)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        ScoreConfig(margin_zero_pct=0.2)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        score_product(ScoreInputs(margin=0.25))  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        score_product(ScoreInputs(extraction_confidence=0.9))  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        score_product(ScoreInputs(best_demand_badge=True))  # type: ignore[arg-type]
