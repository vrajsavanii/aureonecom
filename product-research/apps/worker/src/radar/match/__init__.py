"""Product matching, pluggable embedders, and golden-set evaluation."""

from typing import TYPE_CHECKING, Any

from radar.match.embedders import (
    E5_MODEL_NAME,
    E5_TEXT_DIM,
    SIGLIP_IMAGE_DIM,
    SIGLIP_MODEL_NAME,
    DeterministicTestEmbedder,
    ImageEmbedder,
    MultilingualE5TextEmbedder,
    SiglipImageEmbedder,
    TextEmbedder,
)
from radar.match.matcher import (
    MatchCandidateResult,
    MatchConfig,
    MatchReport,
    MatchVerdict,
    classify_match,
    compute_market_price,
    has_category_conflict,
    match_product,
    merge_search_results,
    normalize_category_root,
)

if TYPE_CHECKING:
    from radar.match.eval_match import (
        DEFAULT_MIN_EXACT_PRECISION,
        MatchEvalReport,
        evaluate_match_golden,
    )

__all__ = [
    "DEFAULT_MIN_EXACT_PRECISION",
    "E5_MODEL_NAME",
    "E5_TEXT_DIM",
    "SIGLIP_IMAGE_DIM",
    "SIGLIP_MODEL_NAME",
    "DeterministicTestEmbedder",
    "ImageEmbedder",
    "MatchCandidateResult",
    "MatchConfig",
    "MatchEvalReport",
    "MatchReport",
    "MatchVerdict",
    "MultilingualE5TextEmbedder",
    "SiglipImageEmbedder",
    "TextEmbedder",
    "classify_match",
    "compute_market_price",
    "evaluate_match_golden",
    "has_category_conflict",
    "match_product",
    "merge_search_results",
    "normalize_category_root",
]

_LAZY_EXPORTS = frozenset(
    {"DEFAULT_MIN_EXACT_PRECISION", "MatchEvalReport", "evaluate_match_golden"}
)


def __getattr__(name: str) -> Any:
    if name in _LAZY_EXPORTS:
        from radar.match import eval_match

        return getattr(eval_match, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
