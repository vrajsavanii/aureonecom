"""Rate card loading, pure Decimal profit math, and launch gates (Phase 6)."""

from radar.profit.calculator import (
    ProfitEstimate,
    ProfitInputs,
    calculate_profit,
    ensure_decimal,
    estimate_profit_from_rate_card,
)
from radar.profit.gates import (
    COMPLIANCE_CLASSES,
    DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS,
    DEFAULT_IP_REVIEW_KEYWORDS,
    GateConfig,
    GateResult,
    evaluate_gates,
)
from radar.profit.rate_card import (
    PriceBand,
    RateCard,
    RateCardAssumptions,
    ReferralTier,
    WeightSlab,
    default_rate_card_path,
    load_rate_card,
    parse_rate_card_yaml,
)

__all__ = [
    "COMPLIANCE_CLASSES",
    "DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS",
    "DEFAULT_IP_REVIEW_KEYWORDS",
    "GateConfig",
    "GateResult",
    "PriceBand",
    "ProfitEstimate",
    "ProfitInputs",
    "RateCard",
    "RateCardAssumptions",
    "ReferralTier",
    "WeightSlab",
    "calculate_profit",
    "default_rate_card_path",
    "ensure_decimal",
    "estimate_profit_from_rate_card",
    "evaluate_gates",
    "load_rate_card",
    "parse_rate_card_yaml",
]
