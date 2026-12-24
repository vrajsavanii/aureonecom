"""Product matching, deduplication, conflict checks, and market price calculation."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from decimal import Decimal
from enum import StrEnum
from statistics import median
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from radar.dedup.fingerprints import cosine_similarity, detect_attribute_conflict
from radar.providers.models import Listing

__all__ = [
    "MatchCandidateResult",
    "MatchConfig",
    "MatchReport",
    "MatchVerdict",
    "classify_match",
    "compute_market_price",
    "has_category_conflict",
    "match_product",
    "merge_search_results",
    "normalize_category_root",
]

PriceBasis = Literal["exact", "similar"] | None

_CATEGORY_ALIASES: dict[str, str] = {
    "toys & games": "toys",
    "toys": "toys",
    "toy vehicles": "toys",
    "cars & race cars": "toys",
    "kids' play cars & race cars": "toys",
    "home & kitchen": "home_kitchen",
    "craft materials": "crafts_stationery",
    "gift wrapping supplies": "crafts_stationery",
    "gift wrap papers": "crafts_stationery",
    "office products": "crafts_stationery",
    "paper": "crafts_stationery",
    "art blades": "crafts_stationery",
    "bags, wallets and luggage": "bags_accessories",
    "travel accessories": "bags_accessories",
    "keyrings & keychains": "bags_accessories",
    "keyrings": "bags_accessories",
    "keychains": "bags_accessories",
    "electronics": "electronics",
    "beauty": "beauty",
    "kitchen": "home_kitchen",
    "stationery": "crafts_stationery",
}

_SPLIT_CATEGORY_RE = re.compile(r"\s*[>/|]\s*")


class MatchVerdict(StrEnum):
    """Candidate match verdict (CLAUDE.md §9)."""

    EXACT = "exact"
    SIMILAR = "similar"
    UNSURE = "unsure"
    DIFFERENT = "different"


class MatchConfig(BaseModel):
    """Thresholds governing exact / similar / unsure / different verdicts."""

    model_config = ConfigDict(extra="forbid")

    exact_img_min: float = Field(default=0.90, ge=0.0, le=1.0)
    exact_txt_min: float = Field(default=0.85, ge=0.0, le=1.0)
    similar_img_min: float = Field(default=0.80, ge=0.0, le=1.0)
    disagree_txt_low: float = Field(default=0.65, ge=0.0, le=1.0)
    disagree_txt_high: float = Field(default=0.85, ge=0.0, le=1.0)


class MatchCandidateResult(BaseModel):
    """Per-ASIN match evaluation record."""

    model_config = ConfigDict(extra="ignore")

    asin: str
    title: str
    price: Decimal | None = None
    currency: str | None = None
    image_sim: float | None = None
    text_sim: float | None = None
    attribute_conflicts: list[str] = Field(default_factory=list)
    category_conflict: bool = False
    verdict: MatchVerdict
    recommended: bool
    reasons: list[str] = Field(default_factory=list)
    listing: Listing | None = None


class MatchReport(BaseModel):
    """Aggregated match outcome across merged results from two queries."""

    model_config = ConfigDict(extra="ignore")

    merged_count: int = Field(ge=0)
    dropped_sponsored: int = Field(ge=0)
    dropped_duplicates: int = Field(ge=0)
    results: list[MatchCandidateResult] = Field(default_factory=list)
    market_price_inr: Decimal | None = None
    price_basis: PriceBasis = None
    recommended_asins: list[str] = Field(default_factory=list)
    unsure_asins: list[str] = Field(default_factory=list)
    counts_by_verdict: dict[str, int] = Field(default_factory=dict)


def normalize_category_root(category: str | None) -> str | None:
    """Normalize an Amazon breadcrumb or category name to a coarse root family."""
    if not category or not category.strip():
        return None
    parts = [part.strip().casefold() for part in _SPLIT_CATEGORY_RE.split(category) if part.strip()]
    if not parts:
        return None
    # Check most specific leaf first for overlapping cross-department items (e.g. craft tools).
    for candidate in reversed(parts):
        if candidate in _CATEGORY_ALIASES:
            return _CATEGORY_ALIASES[candidate]
    return parts[0]


def has_category_conflict(
    source_category: str | None,
    candidate_category: str | None,
) -> bool:
    """Return True when both categories are known and map to different root families."""
    root_a = normalize_category_root(source_category)
    root_b = normalize_category_root(candidate_category)
    if root_a is None or root_b is None:
        return False
    return root_a != root_b


def merge_search_results(
    query_a: Sequence[Listing],
    query_b: Sequence[Listing] = (),
) -> tuple[list[Listing], int, int]:
    """Merge listings from two queries, dropping sponsored rows and duplicate ASINs.

    Returns ``(merged_listings, dropped_sponsored, dropped_duplicates)``.
    """
    merged: list[Listing] = []
    seen_index: dict[str, int] = {}
    dropped_sponsored = 0
    dropped_duplicates = 0

    for item in (*query_a, *query_b):
        if item.sponsored:
            dropped_sponsored += 1
            continue
        asin = item.asin.strip().upper()
        if not asin:
            continue
        if asin in seen_index:
            dropped_duplicates += 1
            # Prefer a priced copy if the earlier copy had no price.
            existing_idx = seen_index[asin]
            if merged[existing_idx].price is None and item.price is not None:
                merged[existing_idx] = item
            continue
        seen_index[asin] = len(merged)
        merged.append(item)

    return (merged, dropped_sponsored, dropped_duplicates)


def classify_match(
    image_sim: float | None,
    text_sim: float | None,
    *,
    source_attrs: Mapping[str, Any] | None = None,
    candidate_attrs: Mapping[str, Any] | None = None,
    source_category: str | None = None,
    candidate_category: str | None = None,
    config: MatchConfig | None = None,
) -> tuple[MatchVerdict, list[str], bool, list[str]]:
    """Classify a candidate pair into ``exact``, ``similar``, ``unsure``, or ``different``.

    Returns ``(verdict, attribute_conflicts, category_conflict, reasons)``.
    ``unsure`` is NEVER recommended.
    """
    cfg = config or MatchConfig()
    attr_conflicts = detect_attribute_conflict(source_attrs, candidate_attrs)
    cat_conflict = has_category_conflict(source_category, candidate_category)
    reasons: list[str] = []

    if image_sim is None or text_sim is None:
        reasons.append("missing_similarity_signal")
        return (MatchVerdict.UNSURE, attr_conflicts, cat_conflict, reasons)

    if cat_conflict:
        reasons.append(
            f"category_conflict:{normalize_category_root(source_category)}"
            f"!={normalize_category_root(candidate_category)}"
        )
        # Visual match inside a conflicting category means signals disagree -> unsure.
        if image_sim >= cfg.exact_img_min:
            reasons.append("signals_disagree_image_vs_category")
            return (MatchVerdict.UNSURE, attr_conflicts, True, reasons)
        return (MatchVerdict.DIFFERENT, attr_conflicts, True, reasons)

    if attr_conflicts:
        reasons.append("attribute_conflict")
        return (MatchVerdict.DIFFERENT, attr_conflicts, False, reasons)

    if image_sim >= cfg.exact_img_min and text_sim >= cfg.exact_txt_min:
        reasons.append("exact_image_and_text_match")
        return (MatchVerdict.EXACT, [], False, reasons)

    if image_sim >= cfg.similar_img_min and text_sim < cfg.disagree_txt_low:
        reasons.append("signals_disagree_high_image_low_text")
        return (MatchVerdict.UNSURE, [], False, reasons)

    if image_sim < cfg.similar_img_min and text_sim >= cfg.disagree_txt_high:
        reasons.append("signals_disagree_low_image_high_text")
        return (MatchVerdict.UNSURE, [], False, reasons)

    if image_sim >= cfg.similar_img_min:
        reasons.append("similar_image_no_category_conflict")
        return (MatchVerdict.SIMILAR, [], False, reasons)

    reasons.append("below_similarity_thresholds")
    return (MatchVerdict.DIFFERENT, [], False, reasons)


def compute_market_price(
    results: Sequence[MatchCandidateResult],
) -> tuple[Decimal | None, PriceBasis]:
    """Return median INR ``Decimal`` price of ``exact`` matches, else ``similar``."""
    exact_prices = [
        item.price
        for item in results
        if item.verdict == MatchVerdict.EXACT
        and item.price is not None
        and item.price > Decimal("0")
        and (item.currency is None or item.currency.upper() == "INR")
    ]
    if exact_prices:
        return (Decimal(str(median(exact_prices))), "exact")

    similar_prices = [
        item.price
        for item in results
        if item.verdict == MatchVerdict.SIMILAR
        and item.price is not None
        and item.price > Decimal("0")
        and (item.currency is None or item.currency.upper() == "INR")
    ]
    if similar_prices:
        return (Decimal(str(median(similar_prices))), "similar")

    return (None, None)


def match_product(
    query_a: Sequence[Listing],
    query_b: Sequence[Listing] = (),
    *,
    source_image_embedding: Sequence[float] | None = None,
    source_text_embedding: Sequence[float] | None = None,
    candidate_image_embeddings: Mapping[str, Sequence[float]] | None = None,
    candidate_text_embeddings: Mapping[str, Sequence[float]] | None = None,
    candidate_scores: Mapping[str, tuple[float | None, float | None]] | None = None,
    source_attrs: Mapping[str, Any] | None = None,
    candidate_attrs_by_asin: Mapping[str, Mapping[str, Any]] | None = None,
    source_category: str | None = None,
    candidate_category_by_asin: Mapping[str, str] | None = None,
    config: MatchConfig | None = None,
) -> MatchReport:
    """Merge 2 search queries, classify every organic candidate, and price the market."""
    merged, dropped_sponsored, dropped_duplicates = merge_search_results(query_a, query_b)
    cfg = config or MatchConfig()
    results: list[MatchCandidateResult] = []
    counts: dict[str, int] = {v.value: 0 for v in MatchVerdict}

    for listing in merged:
        asin = listing.asin.strip().upper()
        if candidate_scores and asin in candidate_scores:
            img_sim, txt_sim = candidate_scores[asin]
        else:
            cand_img = candidate_image_embeddings.get(asin) if candidate_image_embeddings else None
            cand_txt = candidate_text_embeddings.get(asin) if candidate_text_embeddings else None
            img_sim = cosine_similarity(source_image_embedding, cand_img)
            txt_sim = cosine_similarity(source_text_embedding, cand_txt)

        cand_attrs = candidate_attrs_by_asin.get(asin) if candidate_attrs_by_asin else None
        cand_cat = candidate_category_by_asin.get(asin) if candidate_category_by_asin else None
        verdict, attr_conflicts, cat_conflict, reasons = classify_match(
            img_sim,
            txt_sim,
            source_attrs=source_attrs,
            candidate_attrs=cand_attrs,
            source_category=source_category,
            candidate_category=cand_cat,
            config=cfg,
        )
        # UNSURE and DIFFERENT are NEVER recommended.
        recommended = verdict in (MatchVerdict.EXACT, MatchVerdict.SIMILAR)
        counts[verdict.value] += 1

        results.append(
            MatchCandidateResult(
                asin=asin,
                title=listing.title,
                price=listing.price,
                currency=listing.currency,
                image_sim=img_sim,
                text_sim=txt_sim,
                attribute_conflicts=attr_conflicts,
                category_conflict=cat_conflict,
                verdict=verdict,
                recommended=recommended,
                reasons=reasons,
                listing=listing,
            )
        )

    market_price, price_basis = compute_market_price(results)
    recommended_asins = [r.asin for r in results if r.recommended]
    unsure_asins = [r.asin for r in results if r.verdict == MatchVerdict.UNSURE]

    return MatchReport(
        merged_count=len(merged),
        dropped_sponsored=dropped_sponsored,
        dropped_duplicates=dropped_duplicates,
        results=results,
        market_price_inr=market_price,
        price_basis=price_basis,
        recommended_asins=recommended_asins,
        unsure_asins=unsure_asins,
        counts_by_verdict=counts,
    )
