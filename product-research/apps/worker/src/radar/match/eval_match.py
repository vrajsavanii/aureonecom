"""Golden-set evaluator for product matching precision and unsure safety."""

from __future__ import annotations

import argparse
import json
import sys
from decimal import Decimal
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from radar.match.matcher import MatchConfig, MatchVerdict, classify_match

__all__ = [
    "DEFAULT_MIN_EXACT_PRECISION",
    "MatchEvalReport",
    "evaluate_match_golden",
    "main",
]

DEFAULT_MIN_EXACT_PRECISION = Decimal("0.90")


class MatchEvalReport(BaseModel):
    """Summary metrics reported by ``eval_match``."""

    model_config = ConfigDict(extra="forbid")

    total: int
    synthetic_scores_count: int
    exact_tp: int
    exact_fp: int
    exact_fn: int
    exact_match_precision: float
    exact_match_recall: float
    verdict_accuracy: float
    unsure_expected_count: int
    unsure_predicted_count: int
    unsure_recommended_count: int
    min_precision_bar: float
    passed_bar: bool


def evaluate_match_golden(
    path: Path | str,
    *,
    config: MatchConfig | None = None,
    min_precision: Decimal = DEFAULT_MIN_EXACT_PRECISION,
) -> MatchEvalReport:
    """Evaluate ``golden/products_match.jsonl`` against ``classify_match``."""
    target = Path(path)
    if not target.is_file():
        raise FileNotFoundError(f"Match golden file not found: {target}")

    rows = [
        json.loads(line)
        for line in target.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if not rows:
        raise ValueError(f"Match golden file is empty: {target}")

    cfg = config or MatchConfig()
    exact_tp = 0
    exact_fp = 0
    exact_fn = 0
    correct_verdicts = 0
    synthetic_count = 0
    unsure_expected = 0
    unsure_predicted = 0
    unsure_recommended = 0

    for row in rows:
        if row.get("synthetic_scores"):
            synthetic_count += 1
        expected = MatchVerdict(row["expected_verdict"])
        verdict, _attr_conflicts, _cat_conflict, _reasons = classify_match(
            row.get("image_sim"),
            row.get("text_sim"),
            source_attrs=row.get("source_attrs"),
            candidate_attrs=row.get("candidate_attrs"),
            source_category=row.get("source_category"),
            candidate_category=row.get("candidate_category"),
            config=cfg,
        )
        recommended = verdict in (MatchVerdict.EXACT, MatchVerdict.SIMILAR)

        if expected == MatchVerdict.UNSURE:
            unsure_expected += 1
        if verdict == MatchVerdict.UNSURE:
            unsure_predicted += 1
            if recommended:
                unsure_recommended += 1

        if verdict == expected:
            correct_verdicts += 1
        if verdict == MatchVerdict.EXACT and expected == MatchVerdict.EXACT:
            exact_tp += 1
        elif verdict == MatchVerdict.EXACT and expected != MatchVerdict.EXACT:
            exact_fp += 1
        elif verdict != MatchVerdict.EXACT and expected == MatchVerdict.EXACT:
            exact_fn += 1

    denom_prec = exact_tp + exact_fp
    precision = (exact_tp / denom_prec) if denom_prec > 0 else 0.0
    denom_rec = exact_tp + exact_fn
    recall = (exact_tp / denom_rec) if denom_rec > 0 else 0.0
    verdict_acc = correct_verdicts / len(rows)
    passed = Decimal(str(round(precision, 6))) >= min_precision and unsure_recommended == 0

    return MatchEvalReport(
        total=len(rows),
        synthetic_scores_count=synthetic_count,
        exact_tp=exact_tp,
        exact_fp=exact_fp,
        exact_fn=exact_fn,
        exact_match_precision=precision,
        exact_match_recall=recall,
        verdict_accuracy=verdict_acc,
        unsure_expected_count=unsure_expected,
        unsure_predicted_count=unsure_predicted,
        unsure_recommended_count=unsure_recommended,
        min_precision_bar=float(min_precision),
        passed_bar=passed,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate product match golden set")
    parser.add_argument(
        "--path",
        default="product-research/golden/products_match.jsonl",
        help="Path to products_match.jsonl",
    )
    parser.add_argument(
        "--min-precision",
        default="0.90",
        help="Minimum exact-match precision bar (default: 0.90)",
    )
    args = parser.parse_args(argv)
    report = evaluate_match_golden(args.path, min_precision=Decimal(str(args.min_precision)))
    print(
        f"total={report.total} synthetic_scores={report.synthetic_scores_count} "
        f"exact_precision={report.exact_match_precision * 100:.2f}% "
        f"exact_recall={report.exact_match_recall * 100:.2f}% "
        f"verdict_accuracy={report.verdict_accuracy * 100:.2f}% "
        f"exact_tp={report.exact_tp} exact_fp={report.exact_fp} exact_fn={report.exact_fn} "
        f"unsure_predicted={report.unsure_predicted_count} "
        f"unsure_recommended={report.unsure_recommended_count} "
        f"passed_bar={report.passed_bar}"
    )
    return 0 if report.passed_bar else 1


if __name__ == "__main__":
    sys.exit(main())
