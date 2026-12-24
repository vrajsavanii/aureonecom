"""Phase 4 deduplication, permanent offer history, and calibration package."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from radar.dedup.engine import (
    DedupAction,
    DedupConfig,
    DedupDecision,
    DedupItem,
    IngestResult,
    InMemoryProductHistoryStore,
    ReevalDecision,
    StoredOffer,
    StoredProduct,
    StoredResearchRun,
    evaluate_duplicate,
    should_research_again,
)
from radar.dedup.fingerprints import (
    DEFAULT_IMG_COSINE_MIN,
    DEFAULT_PHASH_MAX_DIST,
    DEFAULT_TXT_COSINE_MIN,
    PHash,
    compute_phash,
    compute_phash_from_pixels,
    cosine_similarity,
    detect_attribute_conflict,
    format_phash_bit64,
    message_key,
    normalize_phash_int,
    phash_hamming_distance,
    sha256_bytes,
)

if TYPE_CHECKING:
    from radar.dedup.calibrate import (
        CalibrationReport,
        LabelledPair,
        ThresholdMetrics,
        calibrate_thresholds,
        evaluate_thresholds,
        load_labelled_pairs,
    )

_CALIBRATE_EXPORTS = frozenset(
    {
        "CalibrationReport",
        "LabelledPair",
        "ThresholdMetrics",
        "calibrate_thresholds",
        "evaluate_thresholds",
        "load_labelled_pairs",
    }
)


def __getattr__(name: str) -> Any:
    """Lazy-load calibration symbols so ``python -m radar.dedup.calibrate`` emits no warning."""
    if name in _CALIBRATE_EXPORTS:
        from radar.dedup import calibrate

        return getattr(calibrate, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "DEFAULT_IMG_COSINE_MIN",
    "DEFAULT_PHASH_MAX_DIST",
    "DEFAULT_TXT_COSINE_MIN",
    "CalibrationReport",
    "DedupAction",
    "DedupConfig",
    "DedupDecision",
    "DedupItem",
    "InMemoryProductHistoryStore",
    "IngestResult",
    "LabelledPair",
    "PHash",
    "ReevalDecision",
    "StoredOffer",
    "StoredProduct",
    "StoredResearchRun",
    "ThresholdMetrics",
    "calibrate_thresholds",
    "compute_phash",
    "compute_phash_from_pixels",
    "cosine_similarity",
    "detect_attribute_conflict",
    "evaluate_duplicate",
    "evaluate_thresholds",
    "format_phash_bit64",
    "load_labelled_pairs",
    "message_key",
    "normalize_phash_int",
    "phash_hamming_distance",
    "sha256_bytes",
    "should_research_again",
]
