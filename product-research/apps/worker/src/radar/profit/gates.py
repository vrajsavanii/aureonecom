"""Configurable profit, match-safety, IP, and compliance gates (CLAUDE.md section 10)."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Literal

from radar.config import YamlDefaults
from radar.profit.calculator import ProfitEstimate, ensure_decimal

COMPLIANCE_CLASSES: tuple[str, ...] = (
    "toys",
    "electricals",
    "cosmetics",
    "food_contact",
    "medical",
    "liquids",
    "batteries",
    "sharp",
)

# Mirrors product-research/config/settings.default.yaml grouped into the 8 section-10 classes.
DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS: dict[str, tuple[str, ...]] = {
    "toys": (
        "toy",
        "toys",
        "kids toy",
        "baby",
        "infant",
        "teether",
        "pacifier",
        "plush",
        "puzzle",
    ),
    "electricals": (
        "electric",
        "electrical",
        "charger",
        "adapter",
        "plug",
        "voltage",
        "watt",
        "led lamp",
        "heater",
        "kettle",
        "trimmer",
        "massager",
        "usb cable",
    ),
    "cosmetics": (
        "cosmetic",
        "cosmetics",
        "serum",
        "cream",
        "lotion",
        "shampoo",
        "perfume",
        "lipstick",
        "foundation",
        "skincare",
        "sunscreen",
        "hair oil",
    ),
    "food_contact": (
        "food contact",
        "lunch box",
        "tiffin",
        "water bottle",
        "sipper",
        "cookware",
        "cutlery",
        "kitchenware",
        "supplement",
        "edible",
        "tea",
        "coffee",
    ),
    "medical": (
        "medical",
        "thermometer",
        "oximeter",
        "bp monitor",
        "bandage",
        "syringe",
        "orthopedic",
        "nebulizer",
    ),
    "liquids": (
        "liquid",
        "liquids",
        "spray",
        "aerosol",
        "gel",
        "essential oil",
        "detergent",
        "cleaner",
        "sanitizer",
    ),
    "batteries": (
        "battery",
        "batteries",
        "lithium",
        "li-ion",
        "power bank",
        "rechargeable",
        "cell",
    ),
    "sharp": (
        "knife",
        "knives",
        "blade",
        "razor",
        "scissor",
        "scissors",
        "cutter",
        "needle",
        "chisel",
    ),
}

DEFAULT_IP_REVIEW_KEYWORDS: tuple[str, ...] = (
    "first copy",
    "1st copy",
    "master copy",
    "replica",
    "duplicate",
    "knockoff",
    "inspired by",
    "lookalike",
    "same as",
    "1:1",
    "oem copy",
    "branded",
    "branded surplus",
    "surplus",
    "logo",
    "apple",
    "iphone",
    "airpods",
    "samsung",
    "oneplus",
    "sony",
    "jbl",
    "boat",
    "nike",
    "adidas",
    "puma",
    "reebok",
    "gucci",
    "louis vuitton",
    "dyson",
    "philips",
    "lego",
    "barbie",
    "disney",
    "marvel",
    "pokemon",
    "sanrio",
    "hello kitty",
    "milton",
    "cello",
    "prestige",
)

_KEYWORD_TO_CLASS: dict[str, str] = {
    kw.lower(): cls_name
    for cls_name, keywords in DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS.items()
    for kw in keywords
}


def _compile_keyword_pattern(keyword: str) -> re.Pattern[str]:
    escaped = re.escape(keyword.strip().lower())
    return re.compile(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])", re.IGNORECASE)


def _match_keywords(text: str, keywords: Sequence[str]) -> list[str]:
    matched: list[str] = []
    seen: set[str] = set()
    for kw in keywords:
        cleaned = kw.strip()
        if not cleaned:
            continue
        low = cleaned.lower()
        if low in seen:
            continue
        if _compile_keyword_pattern(cleaned).search(text):
            matched.append(low)
            seen.add(low)
    return matched


@dataclass(frozen=True)
class GateConfig:
    """Configurable profitability, IP review, and compliance gate settings."""

    min_margin_pct: Decimal | int = Decimal("0.20")
    min_net_inr: Decimal | int = Decimal("60")
    compliance_keywords_by_class: Mapping[str, Sequence[str]] = field(
        default_factory=lambda: DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS
    )
    extra_compliance_keywords: Sequence[str] = ()
    ip_review_keywords: Sequence[str] = DEFAULT_IP_REVIEW_KEYWORDS

    def __post_init__(self) -> None:
        min_margin = ensure_decimal(self.min_margin_pct, "min_margin_pct")
        min_net = ensure_decimal(self.min_net_inr, "min_net_inr")
        assert min_margin is not None and min_net is not None
        if not (Decimal("0") <= min_margin <= Decimal("1")):
            raise ValueError("min_margin_pct must be between 0 and 1")
        if min_net < Decimal("0"):
            raise ValueError("min_net_inr cannot be negative")
        object.__setattr__(self, "min_margin_pct", min_margin)
        object.__setattr__(self, "min_net_inr", min_net)

    @classmethod
    def from_yaml_defaults(cls, defaults: YamlDefaults) -> GateConfig:
        """Build GateConfig directly from loaded config/settings.default.yaml."""
        by_class: dict[str, list[str]] = {k: list(v) for k, v in DEFAULT_COMPLIANCE_KEYWORDS_BY_CLASS.items()}
        extra: list[str] = []
        for kw in defaults.compliance_keywords:
            low = kw.strip().lower()
            if not low:
                continue
            cls_name = _KEYWORD_TO_CLASS.get(low)
            if cls_name is not None:
                if low not in by_class[cls_name]:
                    by_class[cls_name].append(low)
            elif low not in extra:
                extra.append(low)
        return cls(
            min_margin_pct=defaults.gates.min_margin_pct,
            min_net_inr=defaults.gates.min_net_inr,
            compliance_keywords_by_class={k: tuple(v) for k, v in by_class.items()},
            extra_compliance_keywords=tuple(extra),
            ip_review_keywords=tuple(defaults.ip_review_keywords)
            if defaults.ip_review_keywords
            else DEFAULT_IP_REVIEW_KEYWORDS,
        )


@dataclass(frozen=True)
class GateResult:
    """Gate evaluation outcome with explicit flags, reasons, and recommendation safety."""

    decision: Literal["pass", "hold", "reject"]
    recommended: bool
    needs_review: bool
    flags: tuple[str, ...] = ()
    reasons: tuple[str, ...] = ()
    ip_matches: tuple[str, ...] = ()
    compliance_classes: tuple[str, ...] = ()
    compliance_matches: tuple[str, ...] = ()


def evaluate_gates(
    profit: ProfitEstimate | None,
    *,
    title: str = "",
    description: str = "",
    category: str = "",
    brand: str | None = None,
    match_verdict: str | None = None,
    config: GateConfig | None = None,
) -> GateResult:
    """Apply profitability, unknown-profit, match-verdict, IP, and compliance gates.

    - Rejects when margin < min_margin_pct or net < min_net_inr.
    - Holds with 'unknown_profit' when profit is None or incomplete (status != 'ok').
    - Blocks recommendation when match_verdict is 'unsure' or 'different'.
    - Flags 'ip_review' on brand/copy risk keywords.
    - Flags 'compliance_review' across toys, electricals, cosmetics, food_contact,
      medical, liquids, batteries, and sharp items.
    """
    cfg = config or GateConfig()
    min_margin = cfg.min_margin_pct
    min_net = cfg.min_net_inr
    assert isinstance(min_margin, Decimal) and isinstance(min_net, Decimal)

    flags: list[str] = []
    reasons: list[str] = []
    rejected = False
    held = False

    def _add_flag(flag: str) -> None:
        if flag not in flags:
            flags.append(flag)

    # 1. Profit gate.
    if (
        profit is None
        or profit.status != "ok"
        or profit.net is None
        or profit.margin is None
    ):
        held = True
        _add_flag("unknown_profit")
        missing = list(profit.missing_fields) if profit is not None else ["profit"]
        reasons.append(f"profit unknown (missing: {', '.join(missing) or 'unspecified'})")
    else:
        if profit.margin < min_margin:
            rejected = True
            _add_flag("low_margin")
            reasons.append(
                f"margin {profit.margin * Decimal('100'):.1f}% < {min_margin * Decimal('100'):.1f}%"
            )
        if profit.net < min_net:
            rejected = True
            _add_flag("low_net")
            reasons.append(f"net ₹{profit.net:.2f} < ₹{min_net:.2f}")

    # 2. Match safety gate (CLAUDE.md section 9: unsure is never recommended).
    verdict_norm = match_verdict.strip().lower() if isinstance(match_verdict, str) else None
    if verdict_norm == "unsure":
        held = True
        _add_flag("unsure_match")
        reasons.append("match verdict is unsure; never recommended")
    elif verdict_norm == "different":
        held = True
        _add_flag("different_match")
        reasons.append("match verdict is different; cannot recommend")

    # 3. IP & compliance keyword scanning across title, description, category, and brand.
    haystack = " ".join(part for part in (title, description, category, brand or "") if part)

    ip_matches = tuple(_match_keywords(haystack, cfg.ip_review_keywords))
    if ip_matches:
        _add_flag("ip_review")
        reasons.append(f"ip_review keywords: {', '.join(ip_matches)}")

    comp_classes: list[str] = []
    comp_matches: list[str] = []
    seen_comp_match: set[str] = set()
    for cls_name, keywords in cfg.compliance_keywords_by_class.items():
        hits = _match_keywords(haystack, keywords)
        if hits:
            if cls_name not in comp_classes:
                comp_classes.append(cls_name)
            for hit in hits:
                if hit not in seen_comp_match:
                    comp_matches.append(hit)
                    seen_comp_match.add(hit)
    if cfg.extra_compliance_keywords:
        extra_hits = _match_keywords(haystack, cfg.extra_compliance_keywords)
        if extra_hits:
            if "custom" not in comp_classes:
                comp_classes.append("custom")
            for hit in extra_hits:
                if hit not in seen_comp_match:
                    comp_matches.append(hit)
                    seen_comp_match.add(hit)
    if comp_matches:
        _add_flag("compliance_review")
        reasons.append(
            f"compliance_review ({', '.join(comp_classes)}): {', '.join(comp_matches)}"
        )

    if rejected:
        _add_flag("reject")
        decision: Literal["pass", "hold", "reject"] = "reject"
    elif held:
        decision = "hold"
    else:
        decision = "pass"

    needs_review = bool(ip_matches or comp_matches)
    return GateResult(
        decision=decision,
        recommended=decision == "pass",
        needs_review=needs_review,
        flags=tuple(flags),
        reasons=tuple(reasons),
        ip_matches=ip_matches,
        compliance_classes=tuple(comp_classes),
        compliance_matches=tuple(comp_matches),
    )
