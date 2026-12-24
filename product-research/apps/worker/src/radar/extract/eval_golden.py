"""Golden-set evaluator for Phase 3 extraction precision, zero invented values, and latency."""

from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

from .evidence import _number_appears_in_evidence
from .llm import LLMExtractor
from .pipeline import ExtractionPipeline


@dataclass
class GoldenEvalReport:
    """Aggregate evaluation metrics over golden/posts.jsonl."""

    total_posts: int
    synthetic_count: int
    price_correct: int
    price_total_predicted: int
    price_expected_non_null: int
    price_precision_pct: float
    price_recall_pct: float
    price_exact_match_pct: float
    invented_values_count: int
    conflict_hold_correct: int
    conflict_hold_total: int
    conflict_hold_accuracy_pct: float
    non_product_correct: int
    non_product_total: int
    non_product_accuracy_pct: float
    moq_exact_match_pct: float
    mean_seconds_per_post: float
    passed_bars: bool
    failures: list[dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "total_posts": self.total_posts,
            "synthetic_count": self.synthetic_count,
            "price_correct": self.price_correct,
            "price_total_predicted": self.price_total_predicted,
            "price_expected_non_null": self.price_expected_non_null,
            "price_precision_pct": self.price_precision_pct,
            "price_recall_pct": self.price_recall_pct,
            "price_exact_match_pct": self.price_exact_match_pct,
            "invented_values_count": self.invented_values_count,
            "conflict_hold_correct": self.conflict_hold_correct,
            "conflict_hold_total": self.conflict_hold_total,
            "conflict_hold_accuracy_pct": self.conflict_hold_accuracy_pct,
            "non_product_correct": self.non_product_correct,
            "non_product_total": self.non_product_total,
            "non_product_accuracy_pct": self.non_product_accuracy_pct,
            "moq_exact_match_pct": self.moq_exact_match_pct,
            "mean_seconds_per_post": self.mean_seconds_per_post,
            "passed_bars": self.passed_bars,
            "failure_count": len(self.failures),
            "failures": self.failures[:20],
        }


def _default_golden_path() -> Path:
    # product-research/apps/worker/src/radar/extract/eval_golden.py -> product-research/golden/posts.jsonl
    return Path(__file__).resolve().parents[5] / "golden" / "posts.jsonl"


def _dec_or_none(value: Any) -> Decimal | None:
    if value is None:
        return None
    return Decimal(str(value))


async def evaluate_golden_async(
    golden_path: str | Path | None = None,
    *,
    llm_extractor: LLMExtractor | None = None,
) -> GoldenEvalReport:
    """Evaluate ExtractionPipeline against golden/posts.jsonl asynchronously."""
    path = Path(golden_path) if golden_path else _default_golden_path()
    pipeline = ExtractionPipeline(llm_extractor=llm_extractor)

    rows = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]

    total = len(rows)
    synthetic_count = sum(1 for r in rows if r.get("synthetic") is True)
    price_correct = 0
    price_total_predicted = 0
    price_expected_non_null = 0
    price_exact_all = 0
    invented = 0
    conflict_total = 0
    conflict_correct = 0
    non_product_total = 0
    non_product_correct = 0
    moq_exact = 0
    total_latency = 0.0
    failures: list[dict[str, Any]] = []

    for row in rows:
        post_id = row.get("id", "unknown")
        text = row.get("text", "")
        ocr_text = row.get("ocr_text")
        expected_price = _dec_or_none(row.get("price"))
        expected_moq = row.get("moq")
        expected_is_product = bool(row.get("is_product", True))
        expected_hold = bool(row.get("should_hold", False))
        expected_hold_reason = row.get("hold_reason")

        out = await pipeline.run(text, ocr_text=ocr_text)
        total_latency += out.latency_seconds

        got_price = out.extraction.price.value
        got_moq = out.extraction.moq.value
        got_is_product = out.extraction.is_product
        got_hold = out.status == "held"

        if expected_price is not None:
            price_expected_non_null += 1
        if got_price is not None:
            price_total_predicted += 1
            if not _number_appears_in_evidence(got_price, out.extraction.price.evidence):
                invented += 1
                failures.append({"id": post_id, "reason": "price_not_in_evidence", "got": str(got_price)})
            elif expected_price is None:
                invented += 1
                failures.append({"id": post_id, "reason": "price_predicted_when_expected_null", "got": str(got_price)})
            elif got_price == expected_price:
                price_correct += 1
            else:
                failures.append(
                    {"id": post_id, "reason": "price_mismatch", "expected": str(expected_price), "got": str(got_price)}
                )
        elif expected_price is not None:
            failures.append({"id": post_id, "reason": "price_missed", "expected": str(expected_price), "got": None})

        if got_price == expected_price:
            price_exact_all += 1

        if got_moq is not None and not _number_appears_in_evidence(got_moq, out.extraction.moq.evidence):
            invented += 1
            failures.append({"id": post_id, "reason": "moq_not_in_evidence", "got": got_moq})
        elif got_moq == expected_moq:
            moq_exact += 1
        else:
            failures.append({"id": post_id, "reason": "moq_mismatch", "expected": expected_moq, "got": got_moq})

        if not expected_is_product:
            non_product_total += 1
            if not got_is_product and out.status == "ignored_non_product":
                non_product_correct += 1
            else:
                failures.append({"id": post_id, "reason": "non_product_misclassified", "status": out.status})

        if expected_hold and expected_hold_reason == "unclear_price":
            conflict_total += 1
            if got_hold and out.hold_reason == "unclear_price" and got_price is None:
                conflict_correct += 1
            else:
                failures.append(
                    {
                        "id": post_id,
                        "reason": "conflict_not_held",
                        "status": out.status,
                        "hold_reason": out.hold_reason,
                        "got_price": str(got_price) if got_price is not None else None,
                    }
                )
        elif expected_hold and not got_hold:
            failures.append({"id": post_id, "reason": "expected_hold_missed", "status": out.status})

    price_precision = (
        round(100.0 * price_correct / price_total_predicted, 2) if price_total_predicted else 100.0
    )
    price_recall = (
        round(100.0 * price_correct / price_expected_non_null, 2) if price_expected_non_null else 100.0
    )
    price_exact_pct = round(100.0 * price_exact_all / total, 2) if total else 100.0
    conflict_acc = round(100.0 * conflict_correct / conflict_total, 2) if conflict_total else 100.0
    non_prod_acc = round(100.0 * non_product_correct / non_product_total, 2) if non_product_total else 100.0
    moq_acc = round(100.0 * moq_exact / total, 2) if total else 100.0
    mean_latency = round(total_latency / total, 6) if total else 0.0

    passed = price_precision >= 98.0 and invented == 0 and conflict_acc == 100.0 and price_recall >= 98.0

    return GoldenEvalReport(
        total_posts=total,
        synthetic_count=synthetic_count,
        price_correct=price_correct,
        price_total_predicted=price_total_predicted,
        price_expected_non_null=price_expected_non_null,
        price_precision_pct=price_precision,
        price_recall_pct=price_recall,
        price_exact_match_pct=price_exact_pct,
        invented_values_count=invented,
        conflict_hold_correct=conflict_correct,
        conflict_hold_total=conflict_total,
        conflict_hold_accuracy_pct=conflict_acc,
        non_product_correct=non_product_correct,
        non_product_total=non_product_total,
        non_product_accuracy_pct=non_prod_acc,
        moq_exact_match_pct=moq_acc,
        mean_seconds_per_post=mean_latency,
        passed_bars=passed,
        failures=failures,
    )


def evaluate_golden(
    golden_path: str | Path | None = None,
    *,
    llm_extractor: LLMExtractor | None = None,
) -> GoldenEvalReport:
    """Synchronous convenience wrapper for evaluate_golden_async."""
    return asyncio.run(evaluate_golden_async(golden_path, llm_extractor=llm_extractor))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate Phase 3 extraction against golden/posts.jsonl")
    parser.add_argument(
        "--path",
        type=Path,
        default=_default_golden_path(),
        help="Path to golden posts JSONL file",
    )
    args = parser.parse_args(argv)
    report = evaluate_golden(args.path)
    print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
    return 0 if report.passed_bars else 1


if __name__ == "__main__":
    raise SystemExit(main())
