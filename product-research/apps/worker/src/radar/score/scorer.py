"""Pure Decimal scoring engine matching CLAUDE.md section 10."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

from radar.config import YamlDefaults
from radar.profit.calculator import ensure_decimal

SCORING_VERSION = "v1.0"
SCORING_DISCLAIMER = "Ranking aid, not a sales forecast."

_ZERO = Decimal("0")
_ONE = Decimal("1")
_TWO_DP = Decimal("0.01")
_HUNDRED = Decimal("100")

DemandStatusLiteral = Literal["SHOWN", "NOT_SHOWN", "NOT_CHECKED"]

DEFAULT_DEMAND_BANDS: tuple[tuple[int, int], ...] = (
    (1000, 35),
    (500, 31),
    (300, 27),
    (100, 22),
    (50, 15),
)

# Completeness weights match section-10 point contributions (sum == 1.00).
_WEIGHT_MARGIN = Decimal("0.30")
_WEIGHT_DEMAND = Decimal("0.35")
_WEIGHT_MEDIAN_REVIEWS = Decimal("0.10")
_WEIGHT_CLOSE_MATCHES = Decimal("0.08")
_WEIGHT_STRONG_BRANDS = Decimal("0.07")
_WEIGHT_EXTRACTION_CONF = Decimal("0.05")
_WEIGHT_MATCH_VERDICT = Decimal("0.05")


@dataclass(frozen=True)
class CompetitionCutoffsSpec:
    """Configurable competition cut-offs mirroring config/settings.default.yaml."""

    median_reviews_max_points: int = 10
    median_reviews_low_max: int = 100
    median_reviews_medium_max: int = 500
    median_reviews_high_max: int = 1500
    close_matches_max_points: int = 8
    close_matches_few_max: int = 3
    close_matches_moderate_max: int = 7
    close_matches_crowded_max: int = 12
    strong_brands_max_points: int = 7
    strong_brands_few_max: int = 1
    strong_brands_moderate_max: int = 3

    def __post_init__(self) -> None:
        if not (
            0
            <= self.median_reviews_low_max
            <= self.median_reviews_medium_max
            <= self.median_reviews_high_max
        ):
            raise ValueError("median_reviews cut-offs must be non-negative and ascending")
        if not (
            0
            <= self.close_matches_few_max
            <= self.close_matches_moderate_max
            <= self.close_matches_crowded_max
        ):
            raise ValueError("close_matches cut-offs must be non-negative and ascending")
        if not (0 <= self.strong_brands_few_max <= self.strong_brands_moderate_max):
            raise ValueError("strong_brands cut-offs must be non-negative and ascending")
        for attr in (
            "median_reviews_max_points",
            "close_matches_max_points",
            "strong_brands_max_points",
        ):
            if getattr(self, attr) < 0:
                raise ValueError(f"{attr} cannot be negative")


@dataclass(frozen=True)
class ScoreConfig:
    """Configurable section-10 scoring weights and thresholds."""

    scoring_version: str = SCORING_VERSION
    disclaimer: str = SCORING_DISCLAIMER
    margin_zero_pct: Decimal | int = Decimal("0.20")
    margin_full_pct: Decimal | int = Decimal("0.45")
    margin_max_points: int = 30
    demand_max_points: int = 35
    demand_bands: tuple[tuple[int, int], ...] = DEFAULT_DEMAND_BANDS
    competition_cutoffs: CompetitionCutoffsSpec = field(default_factory=CompetitionCutoffsSpec)
    data_quality_max_points: int = 10

    def __post_init__(self) -> None:
        zero_pct = ensure_decimal(self.margin_zero_pct, "margin_zero_pct")
        full_pct = ensure_decimal(self.margin_full_pct, "margin_full_pct")
        assert zero_pct is not None and full_pct is not None
        if full_pct <= zero_pct:
            raise ValueError("margin_full_pct must be strictly greater than margin_zero_pct")
        if self.margin_max_points < 0 or self.demand_max_points < 0 or self.data_quality_max_points < 0:
            raise ValueError("max_points cannot be negative")
        sorted_bands = tuple(sorted(self.demand_bands, key=lambda item: item[0], reverse=True))
        for min_bought, pts in sorted_bands:
            if min_bought < 0 or pts < 0 or pts > self.demand_max_points:
                raise ValueError(f"Invalid demand band: ({min_bought}, {pts})")
        object.__setattr__(self, "margin_zero_pct", zero_pct)
        object.__setattr__(self, "margin_full_pct", full_pct)
        object.__setattr__(self, "demand_bands", sorted_bands)

    @classmethod
    def from_yaml_defaults(cls, defaults: YamlDefaults) -> ScoreConfig:
        """Build ScoreConfig directly from loaded config/settings.default.yaml."""
        sc = defaults.scoring
        cc = sc.competition_cutoffs
        bands = (
            tuple((b.min_bought, b.points) for b in sc.demand_bands)
            if sc.demand_bands
            else DEFAULT_DEMAND_BANDS
        )
        return cls(
            scoring_version=defaults.scoring_version,
            margin_zero_pct=sc.margin_zero_pct,
            margin_full_pct=sc.margin_full_pct,
            margin_max_points=sc.margin_max_points,
            demand_max_points=sc.demand_max_points,
            demand_bands=bands,
            competition_cutoffs=CompetitionCutoffsSpec(
                median_reviews_max_points=cc.median_reviews_max_points,
                median_reviews_low_max=cc.median_reviews_low_max,
                median_reviews_medium_max=cc.median_reviews_medium_max,
                median_reviews_high_max=cc.median_reviews_high_max,
                close_matches_max_points=cc.close_matches_max_points,
                close_matches_few_max=cc.close_matches_few_max,
                close_matches_moderate_max=cc.close_matches_moderate_max,
                close_matches_crowded_max=cc.close_matches_crowded_max,
                strong_brands_max_points=cc.strong_brands_max_points,
                strong_brands_few_max=cc.strong_brands_few_max,
                strong_brands_moderate_max=cc.strong_brands_moderate_max,
            ),
            data_quality_max_points=sc.data_quality_max_points,
        )


@dataclass(frozen=True)
class DemandObservation:
    """Demand badge observation for a single matched listing."""

    match_verdict: Literal["exact", "similar", "unsure", "different"]
    bought_past_month_min: int | None
    demand_status: DemandStatusLiteral = "NOT_CHECKED"


@dataclass(frozen=True)
class ScoreInputs:
    """Inputs for pure section-10 product scoring."""

    margin: Decimal | int | None = None
    demand_observations: Sequence[DemandObservation] = ()
    best_demand_badge: int | None = None
    demand_status: DemandStatusLiteral | None = None
    median_reviews: Decimal | int | None = None
    close_matches: int | None = None
    strong_brands: int | None = None
    extraction_confidence: Decimal | int | None = None
    match_verdict: Literal["exact", "similar", "unsure", "different"] | None = None


@dataclass(frozen=True)
class ScoreBreakdown:
    """Scored result with sub-component points, completeness, version, and disclaimer."""

    total: Decimal
    margin_points: Decimal
    demand_points: Decimal
    competition_points: Decimal
    data_quality_points: Decimal
    median_reviews_points: Decimal
    close_matches_points: Decimal
    strong_brands_points: Decimal
    extraction_quality_points: Decimal
    match_quality_points: Decimal
    best_demand_badge: int | None
    demand_status: DemandStatusLiteral
    demand_known: bool
    data_completeness: Decimal
    missing_signals: tuple[str, ...]
    warnings: tuple[str, ...] = ()
    scoring_version: str = SCORING_VERSION
    disclaimer: str = SCORING_DISCLAIMER


def _quant2(value: Decimal) -> Decimal:
    return value.quantize(_TWO_DP, rounding=ROUND_HALF_UP)


def _score_margin(margin: Decimal | None, cfg: ScoreConfig) -> Decimal:
    if margin is None:
        return _ZERO
    zero_pct = cfg.margin_zero_pct
    full_pct = cfg.margin_full_pct
    assert isinstance(zero_pct, Decimal) and isinstance(full_pct, Decimal)
    max_pts = Decimal(cfg.margin_max_points)
    if margin <= zero_pct:
        return _ZERO
    if margin >= full_pct:
        return max_pts
    return _quant2(((margin - zero_pct) / (full_pct - zero_pct)) * max_pts)


def _resolve_demand(inputs: ScoreInputs) -> tuple[int | None, DemandStatusLiteral, bool]:
    """Select best demand badge strictly from exact/similar matches; never treat NOT_SHOWN as zero."""
    if inputs.demand_observations:
        qualified = [
            obs for obs in inputs.demand_observations if obs.match_verdict in ("exact", "similar")
        ]
        shown = [
            obs.bought_past_month_min
            for obs in qualified
            if obs.demand_status == "SHOWN" and obs.bought_past_month_min is not None
        ]
        if shown:
            return max(shown), "SHOWN", True
        if any(obs.demand_status == "NOT_SHOWN" for obs in qualified):
            return None, "NOT_SHOWN", False
        return None, "NOT_CHECKED", False

    if inputs.best_demand_badge is not None:
        if isinstance(inputs.best_demand_badge, bool) or not isinstance(
            inputs.best_demand_badge, int
        ):
            raise TypeError("best_demand_badge must be int or None")
        if inputs.best_demand_badge < 0:
            raise ValueError("best_demand_badge cannot be negative")
        status: DemandStatusLiteral = inputs.demand_status or "SHOWN"
        if status == "SHOWN":
            return inputs.best_demand_badge, "SHOWN", True
        return None, status, False

    return None, inputs.demand_status or "NOT_CHECKED", False


def _score_demand(badge: int | None, demand_known: bool, cfg: ScoreConfig) -> Decimal:
    if not demand_known or badge is None:
        return _ZERO
    for min_bought, points in cfg.demand_bands:
        if badge >= min_bought:
            return Decimal(points)
    return _ZERO


def _score_median_reviews(
    median_reviews: Decimal | None, cc: CompetitionCutoffsSpec
) -> Decimal:
    if median_reviews is None:
        return _ZERO
    max_pts = Decimal(cc.median_reviews_max_points)
    if median_reviews <= Decimal(cc.median_reviews_low_max):
        return max_pts
    if median_reviews <= Decimal(cc.median_reviews_medium_max):
        return _quant2(max_pts * Decimal("0.6"))
    if median_reviews <= Decimal(cc.median_reviews_high_max):
        return _quant2(max_pts * Decimal("0.3"))
    return _ZERO


def _score_close_matches(close_matches: int | None, cc: CompetitionCutoffsSpec) -> Decimal:
    if close_matches is None:
        return _ZERO
    max_pts = Decimal(cc.close_matches_max_points)
    if close_matches <= cc.close_matches_few_max:
        return max_pts
    if close_matches <= cc.close_matches_moderate_max:
        return _quant2(max_pts * Decimal("0.625"))
    if close_matches <= cc.close_matches_crowded_max:
        return _quant2(max_pts * Decimal("0.25"))
    return _ZERO


def _score_strong_brands(strong_brands: int | None, cc: CompetitionCutoffsSpec) -> Decimal:
    if strong_brands is None:
        return _ZERO
    max_pts = Decimal(cc.strong_brands_max_points)
    if strong_brands <= cc.strong_brands_few_max:
        return max_pts
    if strong_brands <= cc.strong_brands_moderate_max:
        return _quant2(max_pts * Decimal("4") / Decimal("7"))
    return _ZERO


def _validate_non_negative_int(value: int | None, field_name: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{field_name} must be int or None, got {type(value).__name__}")
    if value < 0:
        raise ValueError(f"{field_name} cannot be negative")
    return value


def score_product(inputs: ScoreInputs, *, config: ScoreConfig | None = None) -> ScoreBreakdown:
    """Compute section-10 ranking score (0-100) using pure Decimal arithmetic."""
    cfg = config or ScoreConfig()

    margin = ensure_decimal(inputs.margin, "margin")
    median_reviews = ensure_decimal(inputs.median_reviews, "median_reviews")
    extraction_confidence = ensure_decimal(inputs.extraction_confidence, "extraction_confidence")
    close_matches = _validate_non_negative_int(inputs.close_matches, "close_matches")
    strong_brands = _validate_non_negative_int(inputs.strong_brands, "strong_brands")

    if median_reviews is not None and median_reviews < _ZERO:
        raise ValueError("median_reviews cannot be negative")
    if extraction_confidence is not None and not (_ZERO <= extraction_confidence <= _ONE):
        raise ValueError("extraction_confidence must be between 0 and 1")

    for obs in inputs.demand_observations:
        if obs.bought_past_month_min is not None:
            _validate_non_negative_int(obs.bought_past_month_min, "bought_past_month_min")

    missing: list[str] = []
    warnings: list[str] = []
    completeness = _ZERO

    # 1. Margin (30 pts)
    margin_pts = _score_margin(margin, cfg)
    if margin is not None:
        completeness += _WEIGHT_MARGIN
    else:
        missing.append("margin")

    # 2. Demand (35 pts)
    best_badge, demand_status, demand_known = _resolve_demand(inputs)
    demand_pts = _score_demand(best_badge, demand_known, cfg)
    if demand_known:
        completeness += _WEIGHT_DEMAND
    else:
        missing.append("demand_badge")
        if demand_status == "NOT_SHOWN":
            warnings.append("demand_not_shown_never_zero")

    # 3. Competition (25 pts)
    cc = cfg.competition_cutoffs
    med_pts = _score_median_reviews(median_reviews, cc)
    close_pts = _score_close_matches(close_matches, cc)
    brand_pts = _score_strong_brands(strong_brands, cc)
    if median_reviews is not None:
        completeness += _WEIGHT_MEDIAN_REVIEWS
    else:
        missing.append("median_reviews")
    if close_matches is not None:
        completeness += _WEIGHT_CLOSE_MATCHES
    else:
        missing.append("close_matches")
    if strong_brands is not None:
        completeness += _WEIGHT_STRONG_BRANDS
    else:
        missing.append("strong_brands")
    competition_pts = _quant2(med_pts + close_pts + brand_pts)

    # 4. Data quality (10 pts: half extraction confidence, half match strength)
    half_dq = Decimal(cfg.data_quality_max_points) / Decimal("2")
    if extraction_confidence is not None:
        extraction_pts = _quant2(extraction_confidence * half_dq)
        completeness += _WEIGHT_EXTRACTION_CONF
    else:
        extraction_pts = _ZERO
        missing.append("extraction_confidence")

    verdict_norm = inputs.match_verdict.strip().lower() if inputs.match_verdict else None
    if verdict_norm is not None:
        completeness += _WEIGHT_MATCH_VERDICT
        if verdict_norm == "exact":
            match_pts = _quant2(half_dq)
        elif verdict_norm == "similar":
            match_pts = _quant2(half_dq * Decimal("0.6"))
        else:
            match_pts = _ZERO
    else:
        match_pts = _ZERO
        missing.append("match_verdict")

    data_quality_pts = _quant2(extraction_pts + match_pts)
    total = _quant2(margin_pts + demand_pts + competition_pts + data_quality_pts)
    if total > _HUNDRED:
        total = _HUNDRED
    elif total < _ZERO:
        total = _ZERO

    return ScoreBreakdown(
        total=total,
        margin_points=_quant2(margin_pts),
        demand_points=_quant2(demand_pts),
        competition_points=competition_pts,
        data_quality_points=data_quality_pts,
        median_reviews_points=_quant2(med_pts),
        close_matches_points=_quant2(close_pts),
        strong_brands_points=_quant2(brand_pts),
        extraction_quality_points=extraction_pts,
        match_quality_points=match_pts,
        best_demand_badge=best_badge,
        demand_status=demand_status,
        demand_known=demand_known,
        data_completeness=_quant2(completeness),
        missing_signals=tuple(missing),
        warnings=tuple(warnings),
        scoring_version=cfg.scoring_version,
        disclaimer=cfg.disclaimer,
    )
