"""Threshold calibration CLI and evaluator for ``golden/pairs.jsonl``."""

from __future__ import annotations

import argparse
import itertools
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from radar.dedup.engine import DedupConfig, DedupItem, evaluate_duplicate

PairLabel = Literal["exact", "duplicate", "possible_duplicate", "different"]

DEFAULT_MIN_PRECISION = 0.99
DEFAULT_PHASH_GRID: tuple[int, ...] = (4, 5, 6, 8, 10)
DEFAULT_IMG_COSINE_GRID: tuple[float, ...] = (0.90, 0.93, 0.95, 0.97)
DEFAULT_TXT_COSINE_GRID: tuple[float, ...] = (0.88, 0.90, 0.92, 0.95)


class LabelledPair(BaseModel):
    """Single golden-set product pair for threshold calibration."""

    model_config = ConfigDict(frozen=True)

    id: str
    synthetic: bool
    category: str
    expected_label: PairLabel
    item_a: DedupItem
    item_b: DedupItem
    notes: str | None = None


class ThresholdMetrics(BaseModel):
    """Precision/recall and false-merge metrics for one threshold tuple."""

    model_config = ConfigDict(frozen=True)

    phash_max_dist: int
    img_cosine_min: float
    txt_cosine_min: float
    total_pairs: int
    synthetic_pairs: int
    exact_pairs: int
    exact_skip_correct: int
    non_exact_pairs: int
    true_merges: int
    false_merges: int
    missed_merges: int
    true_non_merges: int
    auto_merge_precision: float | None
    auto_merge_recall: float
    false_merge_rate: float | None
    negative_false_merge_rate: float
    possible_duplicate_pairs: int
    possible_duplicate_correct: int
    possible_duplicate_accuracy: float
    hard_negative_pairs: int
    hard_negatives_blocked: int
    meets_precision_bar: bool
    warning: str | None = None


class CalibrationReport(BaseModel):
    """Full grid-search calibration output."""

    model_config = ConfigDict(frozen=True)

    pairs_path: str
    min_precision_target: float
    default_metrics: ThresholdMetrics
    recommended: ThresholdMetrics
    top_candidates: list[ThresholdMetrics] = Field(default_factory=list)
    meets_precision_bar: bool
    warning: str | None = None


def default_pairs_path() -> Path:
    """Locate ``product-research/golden/pairs.jsonl`` relative to this module."""
    return Path(__file__).resolve().parents[5] / "golden" / "pairs.jsonl"


def load_labelled_pairs(path: Path | str) -> list[LabelledPair]:
    """Load labelled product pairs from a UTF-8 JSONL file."""
    pairs_file = Path(path)
    pairs: list[LabelledPair] = []
    with pairs_file.open("r", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line = raw_line.strip()
            if not line:
                continue
            try:
                payload = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid JSON on line {line_no} of {pairs_file}: {exc}") from exc
            pairs.append(LabelledPair.model_validate(payload))
    if not pairs:
        raise ValueError(f"No labelled pairs found in {pairs_file}")
    return pairs


def evaluate_thresholds(
    pairs: Sequence[LabelledPair],
    config: DedupConfig,
    *,
    min_precision: float = DEFAULT_MIN_PRECISION,
) -> ThresholdMetrics:
    """Evaluate one ``DedupConfig`` against labelled pairs."""
    exact_pairs = 0
    exact_skip_correct = 0
    non_exact_pairs = 0
    true_merges = 0
    false_merges = 0
    missed_merges = 0
    true_non_merges = 0
    possible_pairs = 0
    possible_correct = 0
    hard_neg_pairs = 0
    hard_neg_blocked = 0
    synthetic_pairs = 0

    for pair in pairs:
        if pair.synthetic:
            synthetic_pairs += 1
        decision = evaluate_duplicate(pair.item_b, [pair.item_a], config=config)

        if pair.expected_label == "exact":
            exact_pairs += 1
            if decision.action == "skip_exact":
                exact_skip_correct += 1
            continue

        non_exact_pairs += 1
        predicted_merge = decision.action == "merge"
        actual_duplicate = pair.expected_label == "duplicate"

        if predicted_merge and actual_duplicate:
            true_merges += 1
        elif predicted_merge and not actual_duplicate:
            false_merges += 1
        elif not predicted_merge and actual_duplicate:
            missed_merges += 1
        else:
            true_non_merges += 1

        if pair.expected_label == "possible_duplicate":
            possible_pairs += 1
            if decision.action == "possible_duplicate":
                possible_correct += 1

        if pair.category.startswith("hard_negative"):
            hard_neg_pairs += 1
            if decision.action != "merge":
                hard_neg_blocked += 1

    predicted_total = true_merges + false_merges
    actual_dups = true_merges + missed_merges
    actual_non_dups = false_merges + true_non_merges

    precision = (true_merges / predicted_total) if predicted_total > 0 else None
    recall = (true_merges / actual_dups) if actual_dups > 0 else 0.0
    false_merge_rate = (false_merges / predicted_total) if predicted_total > 0 else None
    neg_false_merge_rate = (false_merges / actual_non_dups) if actual_non_dups > 0 else 0.0
    possible_acc = (possible_correct / possible_pairs) if possible_pairs > 0 else 1.0

    meets_bar = precision is not None and precision >= min_precision
    warning: str | None = None
    if precision is None:
        warning = "BELOW_99PCT_PRECISION_BAR: no auto-merges predicted"
    elif not meets_bar:
        warning = (
            f"BELOW_99PCT_PRECISION_BAR: auto-merge precision {precision:.4f} "
            f"< target {min_precision:.4f} ({false_merges} false merge(s))"
        )

    return ThresholdMetrics(
        phash_max_dist=config.phash_max_dist,
        img_cosine_min=config.img_cosine_min,
        txt_cosine_min=config.txt_cosine_min,
        total_pairs=len(pairs),
        synthetic_pairs=synthetic_pairs,
        exact_pairs=exact_pairs,
        exact_skip_correct=exact_skip_correct,
        non_exact_pairs=non_exact_pairs,
        true_merges=true_merges,
        false_merges=false_merges,
        missed_merges=missed_merges,
        true_non_merges=true_non_merges,
        auto_merge_precision=precision,
        auto_merge_recall=recall,
        false_merge_rate=false_merge_rate,
        negative_false_merge_rate=neg_false_merge_rate,
        possible_duplicate_pairs=possible_pairs,
        possible_duplicate_correct=possible_correct,
        possible_duplicate_accuracy=possible_acc,
        hard_negative_pairs=hard_neg_pairs,
        hard_negatives_blocked=hard_neg_blocked,
        meets_precision_bar=meets_bar,
        warning=warning,
    )


def _rank_metrics(metrics: ThresholdMetrics) -> tuple[int, float, float, float, float]:
    precision = metrics.auto_merge_precision if metrics.auto_merge_precision is not None else -1.0
    closeness_to_default = -(
        abs(metrics.phash_max_dist - 6) * 0.01
        + abs(metrics.img_cosine_min - 0.95)
        + abs(metrics.txt_cosine_min - 0.92)
    )
    if metrics.meets_precision_bar:
        return (
            1,
            metrics.auto_merge_recall,
            metrics.possible_duplicate_accuracy,
            precision,
            closeness_to_default,
        )
    return (
        0,
        precision,
        metrics.auto_merge_recall,
        metrics.possible_duplicate_accuracy,
        closeness_to_default,
    )


def calibrate_thresholds(
    pairs_path: Path | str | None = None,
    *,
    phash_grid: Sequence[int] = DEFAULT_PHASH_GRID,
    img_cosine_grid: Sequence[float] = DEFAULT_IMG_COSINE_GRID,
    txt_cosine_grid: Sequence[float] = DEFAULT_TXT_COSINE_GRID,
    min_precision: float = DEFAULT_MIN_PRECISION,
    top_k: int = 5,
) -> CalibrationReport:
    """Grid-search dedup thresholds over ``golden/pairs.jsonl`` and recommend the best."""
    target_path = Path(pairs_path) if pairs_path is not None else default_pairs_path()
    pairs = load_labelled_pairs(target_path)

    default_metrics = evaluate_thresholds(pairs, DedupConfig(), min_precision=min_precision)

    evaluated: list[ThresholdMetrics] = []
    for phash_max, img_min, txt_min in itertools.product(
        phash_grid, img_cosine_grid, txt_cosine_grid
    ):
        cfg = DedupConfig(
            phash_max_dist=phash_max,
            img_cosine_min=img_min,
            txt_cosine_min=txt_min,
        )
        evaluated.append(evaluate_thresholds(pairs, cfg, min_precision=min_precision))

    if not evaluated:
        raise ValueError("Threshold grid must be non-empty")

    ranked = sorted(evaluated, key=_rank_metrics, reverse=True)
    recommended = ranked[0]
    return CalibrationReport(
        pairs_path=str(target_path),
        min_precision_target=min_precision,
        default_metrics=default_metrics,
        recommended=recommended,
        top_candidates=ranked[: max(1, top_k)],
        meets_precision_bar=recommended.meets_precision_bar,
        warning=recommended.warning,
    )


def _format_pct(value: float | None) -> str:
    if value is None:
        return "N/A"
    return f"{value * 100:.2f}%"


def _print_report(report: CalibrationReport) -> None:
    d = report.default_metrics
    r = report.recommended
    print(f"Golden pairs: {report.pairs_path} ({d.total_pairs} total, {d.synthetic_pairs} synthetic)")
    print(
        f"Default (phash<={d.phash_max_dist}, img>={d.img_cosine_min:.2f}, "
        f"txt>={d.txt_cosine_min:.2f}): "
        f"precision={_format_pct(d.auto_merge_precision)} "
        f"recall={_format_pct(d.auto_merge_recall)} "
        f"false_merges={d.false_merges} "
        f"exact_skip={d.exact_skip_correct}/{d.exact_pairs} "
        f"hard_neg_blocked={d.hard_negatives_blocked}/{d.hard_negative_pairs} "
        f"possible_acc={_format_pct(d.possible_duplicate_accuracy)}"
    )
    print(
        f"Recommended (phash<={r.phash_max_dist}, img>={r.img_cosine_min:.2f}, "
        f"txt>={r.txt_cosine_min:.2f}): "
        f"precision={_format_pct(r.auto_merge_precision)} "
        f"recall={_format_pct(r.auto_merge_recall)} "
        f"false_merges={r.false_merges} "
        f"false_merge_rate={_format_pct(r.false_merge_rate)} "
        f"meets_bar={r.meets_precision_bar}"
    )
    if report.warning:
        print(f"WARNING: {report.warning}")


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point for dedup threshold calibration."""
    parser = argparse.ArgumentParser(description="Calibrate AUREON dedup thresholds.")
    parser.add_argument(
        "--pairs",
        type=Path,
        default=default_pairs_path(),
        help="Path to golden/pairs.jsonl",
    )
    parser.add_argument(
        "--min-precision",
        type=float,
        default=DEFAULT_MIN_PRECISION,
        help="Required auto-merge precision bar (default: 0.99)",
    )
    parser.add_argument(
        "--top-k",
        type=int,
        default=5,
        help="Number of top grid configurations to include (default: 5)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit JSON report to stdout",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    report = calibrate_thresholds(
        args.pairs,
        min_precision=args.min_precision,
        top_k=args.top_k,
    )
    if args.as_json:
        print(json.dumps(report.model_dump(mode="json"), indent=2))
    else:
        _print_report(report)

    return 0 if report.meets_precision_bar else 1


if __name__ == "__main__":
    sys.exit(main())
