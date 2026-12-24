"""End-to-end async extraction pipeline: OCR -> price pre-parse -> optional LLM -> evidence check."""

from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Literal

from .evidence import validate_extraction
from .llm import (
    EvidencedInt,
    EvidencedPrice,
    EvidencedStr,
    ExtractionLLMError,
    ExtractionResult,
    LLMExtractor,
    ProductAttributes,
)
from .ocr import TesseractOCR
from .price_parser import PriceParseResult, parse_supplier_text

logger = logging.getLogger(__name__)

PipelineStatus = Literal["extracted", "held", "ignored_non_product"]

_NON_PRODUCT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"\b(?:good\s+(?:morning|afternoon|evening|night)|happy\s+(?:diwali|holi|eid|navratri|new\s+year|independence\s+day|republic\s+day)|"
        r"shop\s+(?:will\s+be\s+|is\s+)?closed|office\s+closed|sunday\s+closed|holiday\s+(?:notice|tomorrow|today)|"
        r"payment\s+reminder|pending\s+payments?|bank\s+details?\s+(?:changed|updated)|ifsc|upi\s+id|"
        r"dispatch\s+(?:update|done|completed)|tracking\s+(?:id|number|shared|details)|lr\s+(?:copy|number)|"
        r"courier\s+delay|group\s+rules?|welcome\s+to\s+(?:the\s+)?(?:channel|group)|thank\s+you\s+all)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"(?:शुभ\s*प्रभात|शुभ\s*रात्रि|दुकान\s*बंद|छुट्टी|पेमेंट\s*रिमाइंडर|डिस्पैच\s*अपडेट|बैंक\s*डिटेल्स|"
        r"શુભ\s*સવાર|દુકાન\s*બંધ|રજા|પેમેન્ટ\s*રિમાઈન્ડર|ડિસ્પેચ\s*અપડેટ|બેંક\s*ડિટેલ્સ)",
        re.IGNORECASE,
    ),
)

_DM_PRICE_RE = re.compile(
    r"(?:\bdm\s+(?:for\s+)?(?:price|rate|cost|details)\b|"
    r"\binbox\s+(?:for\s+)?(?:price|rate|cost)\b|"
    r"\bwhatsapp\s+(?:for\s+)?(?:price|rate)\b|"
    r"\bprice\s+on\s+(?:call|request|dm)\b|"
    r"\bcontact\s+for\s+(?:price|rate|wholesale)\b|"
    r"भाव\s*के\s*लिए|कीमत\s*के\s*लिए|रेट\s*के\s*लिए|"
    r"કિંમત\s*માટે|ભાવ\s*માટે|રેટ\s*માટે)",
    re.IGNORECASE,
)

_PRODUCT_HINT_RE = re.compile(
    r"(?:\b(?:new\s+arrival|available|in\s+stock|ready\s+stock|wholesale|moq|pcs?|piece|pieces|set|box|pack|dozen|"
    r"steel|silicone|cotton|glass|plastic|bamboo|ceramic|copper|brass|wood|wooden|bottle|lunch\s+box|tiffin|"
    r"organi[sz]er|holder|lamp|light|mat|bag|pouch|rack|stand|blender|juicer|mixer|brush|towel|bedsheet|"
    r"kitchen|decor|toy|earbud|charger|cable|flask|mug|cup|plate|bowl|spatula|knife|peeler|tray|container|"
    r"jar|kettle|iron|massager|trimmer|diffuser|candle|watch|umbrella|notebook|pen|slipper|kurti|saree|shirt)\b|"
    r"स्टील|बोतल|लंच\s*बॉक्स|किचन|बैग|चादर|पीस|नग|दर्जन|पैक|सेट|હોલસેલ|સ્ટીલ|બોટલ|લંચ\s*બોક્સ|કિચન|બેગ|નંગ|પીસ|ડઝન|સેટ)",
    re.IGNORECASE,
)


@dataclass
class PipelineOutput:
    """Complete result from running the extraction pipeline on a single supplier post."""

    status: PipelineStatus
    extraction: ExtractionResult
    hold_reason: str | None
    dropped_fields: list[str]
    dropped_numeric_fields: list[str]
    confidence: Decimal
    ocr_text: str | None
    ocr_warnings: list[str]
    price_parse: PriceParseResult
    latency_seconds: float
    used_llm: bool = False
    llm_error: str | None = None
    price_candidates: list[str] = field(default_factory=list)


def _pick_title_evidence(source_text: str, ocr_text: str | None) -> EvidencedStr:
    for block in (source_text, ocr_text or ""):
        for line in block.splitlines():
            cleaned = line.strip()
            if len(cleaned) >= 3:
                return EvidencedStr(value=cleaned[:120], evidence=cleaned[:120])
    return EvidencedStr(value=None, evidence=None)


def _is_product_post(combined_text: str, parsed: PriceParseResult) -> bool:
    if not combined_text.strip():
        return False
    # If clear wholesale price or price conflict exists, treat as product unless clearly a holiday/logistics notice.
    chatter_hit = any(pat.search(combined_text) for pat in _NON_PRODUCT_PATTERNS)
    if chatter_hit and parsed.selected_price is None and not parsed.has_conflict:
        return False
    if chatter_hit and not _PRODUCT_HINT_RE.search(combined_text):
        return False
    if parsed.selected_price is not None or parsed.has_conflict:
        return True
    if _DM_PRICE_RE.search(combined_text):
        return True
    if parsed.moq is not None or parsed.pack_qty is not None or parsed.weight_g is not None:
        return True
    return bool(parsed.material is not None and _PRODUCT_HINT_RE.search(combined_text))


def _build_deterministic_result(
    source_text: str,
    ocr_text: str | None,
    parsed: PriceParseResult,
) -> ExtractionResult:
    combined = "\n".join(part for part in (source_text, ocr_text or "") if part)
    is_product = _is_product_post(combined, parsed)
    if not is_product:
        return ExtractionResult(is_product=False)

    title = _pick_title_evidence(source_text, ocr_text)
    price = (
        EvidencedPrice(
            value=parsed.selected_price.value,
            unit=parsed.selected_price.unit,
            evidence=parsed.selected_price.evidence,
        )
        if parsed.selected_price is not None and not parsed.has_conflict
        else EvidencedPrice(value=None, unit=None, evidence=None)
    )
    moq = (
        EvidencedInt(value=parsed.moq.value, evidence=parsed.moq.evidence)
        if parsed.moq is not None
        else EvidencedInt(value=None, evidence=None)
    )
    attrs = ProductAttributes(
        material=(
            EvidencedStr(value=str(parsed.material.value), evidence=parsed.material.evidence)
            if parsed.material is not None
            else None
        ),
        size=(
            EvidencedStr(value=str(parsed.size.value), evidence=parsed.size.evidence)
            if parsed.size is not None
            else None
        ),
        pack_qty=(
            EvidencedInt(value=int(parsed.pack_qty.value), evidence=parsed.pack_qty.evidence)
            if parsed.pack_qty is not None
            else None
        ),
        weight_g=(
            EvidencedInt(value=int(parsed.weight_g.value), evidence=parsed.weight_g.evidence)
            if parsed.weight_g is not None
            else None
        ),
    )
    queries = [title.value] if title.value else []
    return ExtractionResult(
        is_product=True,
        title=title,
        price=price,
        moq=moq,
        attributes=attrs,
        search_queries=queries,
    )


class ExtractionPipeline:
    """Async OCR -> price pre-parser -> optional LLM -> strict evidence validation pipeline."""

    def __init__(
        self,
        *,
        ocr: TesseractOCR | None = None,
        llm_extractor: LLMExtractor | None = None,
    ) -> None:
        self.ocr = ocr or TesseractOCR()
        self.llm_extractor = llm_extractor

    async def run(
        self,
        source_text: str | None,
        *,
        ocr_text: str | None = None,
        image_paths: list[str | Path] | None = None,
        image_bytes_list: list[bytes] | None = None,
    ) -> PipelineOutput:
        t0 = time.perf_counter()
        text = source_text or ""
        ocr_chunks: list[str] = []
        ocr_warnings: list[str] = []

        if ocr_text and ocr_text.strip():
            ocr_chunks.append(ocr_text.strip())

        for img_path in image_paths or []:
            res = self.ocr.extract_text_from_path(img_path)
            if res.warning:
                ocr_warnings.append(res.warning)
            if res.text:
                ocr_chunks.append(res.text)

        for img_bytes in image_bytes_list or []:
            res = self.ocr.extract_text_from_bytes(img_bytes)
            if res.warning:
                ocr_warnings.append(res.warning)
            if res.text:
                ocr_chunks.append(res.text)

        combined_ocr = "\n".join(ocr_chunks) if ocr_chunks else None
        combined_text = "\n".join(part for part in (text, combined_ocr or "") if part)

        parsed = parse_supplier_text(combined_text)

        used_llm = False
        llm_error: str | None = None
        if self.llm_extractor is not None:
            hints = {
                "selected_price": str(parsed.selected_price.value) if parsed.selected_price else None,
                "selected_unit": parsed.selected_price.unit if parsed.selected_price else None,
                "has_price_conflict": parsed.has_conflict,
                "moq": parsed.moq.value if parsed.moq else None,
                "candidates": [
                    {"value": str(c.value), "unit": c.unit, "evidence": c.evidence}
                    for c in parsed.candidates
                    if not c.is_mrp
                ],
            }
            try:
                raw_result = await self.llm_extractor.extract(combined_text, price_hints=hints)
                used_llm = True
            except ExtractionLLMError as exc:
                llm_error = str(exc)
                logger.warning("LLM extraction failed; falling back to deterministic parse: %s", exc)
                raw_result = _build_deterministic_result(text, combined_ocr, parsed)
        else:
            raw_result = _build_deterministic_result(text, combined_ocr, parsed)

        validated = validate_extraction(
            raw_result,
            text,
            combined_ocr,
            price_parse=parsed,
        )

        status: PipelineStatus
        if not validated.result.is_product:
            status = "ignored_non_product"
        elif validated.hold_reason is not None:
            status = "held"
        else:
            status = "extracted"

        latency = round(time.perf_counter() - t0, 6)
        return PipelineOutput(
            status=status,
            extraction=validated.result,
            hold_reason=validated.hold_reason,
            dropped_fields=validated.dropped_fields,
            dropped_numeric_fields=validated.dropped_numeric_fields,
            confidence=validated.confidence,
            ocr_text=combined_ocr,
            ocr_warnings=ocr_warnings,
            price_parse=parsed,
            latency_seconds=latency,
            used_llm=used_llm,
            llm_error=llm_error,
            price_candidates=validated.price_candidates,
        )
