"""Strict CLAUDE.md §6 evidence validator preventing fabricated extraction values."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation

from .llm import EvidencedInt, EvidencedPrice, EvidencedStr, ExtractionResult, ProductAttributes
from .price_parser import PriceParseResult, normalize_digits_keep_length

_NUMBER_TOKEN_RE = re.compile(r"(?<![0-9.])[0-9][0-9,]*(?:\.[0-9]+)?(?![0-9])")


@dataclass
class ValidatedExtraction:
    """Extraction output after strict verbatim evidence and conflict checks."""

    result: ExtractionResult
    hold_reason: str | None = None
    dropped_fields: list[str] = field(default_factory=list)
    dropped_numeric_fields: list[str] = field(default_factory=list)
    confidence: Decimal = Decimal("0.0000")
    price_candidates: list[str] = field(default_factory=list)


def _is_exact_ci_substring(evidence: str | None, combined_lower: str) -> bool:
    if evidence is None:
        return False
    stripped = evidence.strip()
    if not stripped:
        return False
    return stripped.casefold() in combined_lower


def _number_appears_in_evidence(target: Decimal | int, evidence: str | None) -> bool:
    if not evidence:
        return False
    try:
        target_dec = Decimal(str(target))
    except InvalidOperation:
        return False

    normalized = normalize_digits_keep_length(evidence)
    for match in _NUMBER_TOKEN_RE.finditer(normalized):
        token = match.group(0).replace(",", "")
        try:
            if Decimal(token) == target_dec:
                return True
        except InvalidOperation:
            continue
    return False


def _validate_str_field(
    field_name: str,
    item: EvidencedStr | None,
    combined_lower: str,
    dropped: list[str],
) -> tuple[EvidencedStr | None, bool, bool]:
    """Return (validated_field, was_present_valid, was_dropped)."""
    if item is None or item.value is None:
        return item, False, False
    if not item.value.strip() or not _is_exact_ci_substring(item.evidence, combined_lower):
        dropped.append(field_name)
        return EvidencedStr(value=None, evidence=None), False, True
    return EvidencedStr(value=item.value.strip(), evidence=item.evidence.strip() if item.evidence else None), True, False


def _validate_int_field(
    field_name: str,
    item: EvidencedInt | None,
    combined_lower: str,
    dropped: list[str],
    dropped_numeric: list[str],
) -> tuple[EvidencedInt | None, bool, bool]:
    if item is None or item.value is None:
        return item, False, False
    if (
        not _is_exact_ci_substring(item.evidence, combined_lower)
        or not _number_appears_in_evidence(item.value, item.evidence)
    ):
        dropped.append(field_name)
        dropped_numeric.append(field_name)
        return EvidencedInt(value=None, evidence=None), False, True
    return EvidencedInt(value=item.value, evidence=item.evidence.strip() if item.evidence else None), True, False


def validate_extraction(
    extraction: ExtractionResult,
    source_text: str,
    ocr_text: str | None = None,
    *,
    price_parse: PriceParseResult | None = None,
) -> ValidatedExtraction:
    """Validate every non-null field against combined source + OCR text verbatim.

    Rules enforced:
    1. Every non-null field's evidence must be a case-insensitive exact substring of source+OCR.
    2. Any numeric field whose value does not appear as a numeric token in its evidence is null.
    3. Conflicting prices or price ranges force price.value=None and hold_reason="unclear_price".
    """
    combined = "\n".join(part for part in (source_text or "", ocr_text or "") if part)
    combined_lower = combined.casefold()

    dropped: list[str] = []
    dropped_numeric: list[str] = []
    valid_count = 0
    total_attempted = 0

    def _tally(valid: bool, was_dropped: bool) -> None:
        nonlocal valid_count, total_attempted
        if valid:
            valid_count += 1
            total_attempted += 1
        elif was_dropped:
            total_attempted += 1

    # Title
    v_title, ok, drp = _validate_str_field("title", extraction.title, combined_lower, dropped)
    _tally(ok, drp)

    # Price
    price_candidates: list[str] = []
    hold_reason: str | None = None
    if price_parse is not None:
        price_candidates = [c.evidence for c in price_parse.candidates if not c.is_mrp]

    v_price = extraction.price
    if price_parse is not None and price_parse.has_conflict:
        if v_price.value is not None:
            dropped.append("price:conflict")
        v_price = EvidencedPrice(value=None, unit=None, evidence=None)
        hold_reason = "unclear_price"
    elif v_price.value is not None:
        if (
            v_price.value <= 0
            or not _is_exact_ci_substring(v_price.evidence, combined_lower)
            or not _number_appears_in_evidence(v_price.value, v_price.evidence)
        ):
            dropped.append("price")
            dropped_numeric.append("price")
            v_price = EvidencedPrice(value=None, unit=None, evidence=None)
            _tally(False, True)
        else:
            v_price = EvidencedPrice(
                value=v_price.value,
                unit=v_price.unit,
                evidence=v_price.evidence.strip() if v_price.evidence else None,
            )
            _tally(True, False)
    else:
        v_price = EvidencedPrice(value=None, unit=None, evidence=None)

    # MOQ
    v_moq_opt, ok, drp = _validate_int_field("moq", extraction.moq, combined_lower, dropped, dropped_numeric)
    v_moq = v_moq_opt if v_moq_opt is not None else EvidencedInt(value=None, evidence=None)
    _tally(ok, drp)

    # Attributes
    attrs = extraction.attributes
    v_material, ok, drp = _validate_str_field("attributes.material", attrs.material, combined_lower, dropped)
    _tally(ok, drp)
    v_size, ok, drp = _validate_str_field("attributes.size", attrs.size, combined_lower, dropped)
    _tally(ok, drp)
    v_pack_qty, ok, drp = _validate_int_field(
        "attributes.pack_qty",
        attrs.pack_qty,
        combined_lower,
        dropped,
        dropped_numeric,
    )
    _tally(ok, drp)
    v_weight_g, ok, drp = _validate_int_field(
        "attributes.weight_g",
        attrs.weight_g,
        combined_lower,
        dropped,
        dropped_numeric,
    )
    _tally(ok, drp)

    if extraction.is_product and hold_reason is None and v_price.value is None:
        hold_reason = "missing_price"

    cleaned_queries = [q.strip() for q in extraction.search_queries if isinstance(q, str) and q.strip()][:5]
    validated_result = ExtractionResult(
        is_product=extraction.is_product,
        title=v_title or EvidencedStr(value=None, evidence=None),
        price=v_price,
        moq=v_moq,
        attributes=ProductAttributes(
            material=v_material if v_material and v_material.value is not None else None,
            size=v_size if v_size and v_size.value is not None else None,
            pack_qty=v_pack_qty if v_pack_qty and v_pack_qty.value is not None else None,
            weight_g=v_weight_g if v_weight_g and v_weight_g.value is not None else None,
        ),
        search_queries=cleaned_queries,
    )

    if not extraction.is_product:
        confidence = Decimal("0.9000") if not dropped else Decimal("0.5000")
    elif hold_reason == "unclear_price":
        confidence = Decimal("0.2000")
    elif total_attempted == 0:
        confidence = Decimal("0.0000")
    else:
        ratio = Decimal(valid_count) / Decimal(total_attempted)
        penalty = Decimal("0.15") * Decimal(len(dropped_numeric))
        score = max(Decimal("0.0000"), min(Decimal("1.0000"), ratio - penalty))
        confidence = score.quantize(Decimal("0.0001"))

    return ValidatedExtraction(
        result=validated_result,
        hold_reason=hold_reason,
        dropped_fields=dropped,
        dropped_numeric_fields=dropped_numeric,
        confidence=confidence,
        price_candidates=price_candidates,
    )
