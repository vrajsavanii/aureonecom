"""Phase 3 tests: multilingual price parser, OCR fallback, no-tools Ollama, evidence validator, eval_golden."""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path

import httpx
import pytest

from radar.extract import (
    EvidencedInt,
    EvidencedPrice,
    EvidencedStr,
    ExtractionLLMError,
    ExtractionPipeline,
    ExtractionResult,
    GeminiFallbackExtractor,
    OllamaExtractor,
    ProductAttributes,
    TesseractOCR,
    evaluate_golden,
    parse_supplier_text,
    validate_extraction,
)


@pytest.mark.parametrize(
    ("text", "expected_price", "expected_moq"),
    [
        ("Steel Bottle 500ml\nPrice: ₹185/pc\nMOQ: 12 pcs", Decimal("185"), 12),
        ("Silicone Spatula Set\nRate Rs. 1,250.50/set\nMin order 10 sets", Decimal("1250.50"), 10),
        ("Bhai log new stock\nWholesale rate 95/- only\n15 pcs MOQ", Decimal("95"), 15),
        ("MRP ₹499, Wholesale ₹140/pc\nGST 18% extra\nShipping ₹60", Decimal("140"), None),
        ("स्टील लंच बॉक्स\nकीमत ₹190/पीस\nकम से कम 12 पीस", Decimal("190"), 12),
        ("किचन टॉवल कॉटन\nकीमत: ₹१५०/दर्जन\nकम से कम १२ दर्जन", Decimal("150"), 12),
        ("કાચની બોટલ\nરેટ રૂ. 142/પીસ\nન્યૂનતમ ઓર્ડર 24 પીસ", Decimal("142"), 24),
        ("લાકડાનું ચોપિંગ બોર્ડ\nકિંમત: રૂ. ૨૧૫/નંગ\nઓછામાં ઓછા ૧૫ નંગ", Decimal("215"), 15),
        ("Rate 120 INR per piece\nMin order Rs 5000", Decimal("120"), None),
    ],
)
def test_multilingual_price_and_moq_parsing(
    text: str,
    expected_price: Decimal,
    expected_moq: int | None,
) -> None:
    parsed = parse_supplier_text(text)
    assert parsed.has_conflict is False
    assert parsed.selected_price is not None
    assert parsed.selected_price.value == expected_price
    assert parsed.selected_price.evidence in text
    if expected_moq is None:
        assert parsed.moq is None
    else:
        assert parsed.moq is not None
        assert parsed.moq.value == expected_moq
        assert parsed.moq.evidence in text


@pytest.mark.parametrize(
    "text",
    [
        "Glass Jar\nRate Rs 120/pc\nBulk price Rs 145/pc",
        "Cotton Bag\nPrice ₹85-95/pc\nMOQ 20 pcs",
        "सिलिकॉन मैट\nरेट ₹110 से ₹135/पीस",
        "પ્લાસ્ટિક બોક્સ\nકિંમત રૂ 90/નંગ અથવા રૂ 115/નંગ",
    ],
)
def test_conflicting_or_range_price_triggers_hold(text: str) -> None:
    parsed = parse_supplier_text(text)
    assert parsed.has_conflict is True
    assert parsed.conflict_reason == "unclear_price"
    assert parsed.selected_price is None

    raw = ExtractionResult(
        is_product=True,
        title=EvidencedStr(value=text.splitlines()[0], evidence=text.splitlines()[0]),
        price=EvidencedPrice(value=Decimal("120"), unit="per_piece", evidence="Rs 120/pc"),
    )
    validated = validate_extraction(raw, text, price_parse=parsed)
    assert validated.hold_reason == "unclear_price"
    assert validated.result.price.value is None
    assert validated.result.price.evidence is None


def test_hallucinated_number_and_non_substring_evidence_are_forced_null() -> None:
    source = "Stainless Steel Mug 350ml\nRate Rs 85/pc\nMOQ 12 pcs"
    hallucinated = ExtractionResult(
        is_product=True,
        title=EvidencedStr(value="Steel Mug", evidence="Fabricated Title Not In Post"),
        # 99 does NOT appear in evidence "Rate Rs 85/pc"!
        price=EvidencedPrice(value=Decimal("99"), unit="per_piece", evidence="Rate Rs 85/pc"),
        # 85 is NOT inside "850" — verify exact token match blocks partial digit match too!
        moq=EvidencedInt(value=1, evidence="MOQ 12 pcs"),
        attributes=ProductAttributes(
            material=EvidencedStr(value="Copper", evidence="Copper body"),
            pack_qty=EvidencedInt(value=6, evidence="Rate Rs 85/pc"),
            weight_g=EvidencedInt(value=350, evidence="350ml"),  # appears as 350 -> keep
        ),
    )
    validated = validate_extraction(hallucinated, source)
    assert validated.result.title.value is None
    assert validated.result.price.value is None
    assert validated.result.moq.value is None
    assert validated.result.attributes.material is None
    assert validated.result.attributes.pack_qty is None
    assert validated.result.attributes.weight_g is not None
    assert validated.result.attributes.weight_g.value == 350
    assert set(validated.dropped_numeric_fields) == {"price", "moq", "attributes.pack_qty"}
    assert validated.hold_reason == "missing_price"


def test_ocr_missing_binary_returns_none_without_fabricating(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    img = tmp_path / "sample.png"
    img.write_bytes(b"not-a-real-image")
    monkeypatch.setattr("radar.extract.ocr.shutil.which", lambda _: None)

    ocr = TesseractOCR()
    res = ocr.extract_text_from_path(img)
    assert res.text is None
    assert res.warning == "tesseract_binary_missing"

    res_bytes = ocr.extract_text_from_bytes(b"bytes")
    assert res_bytes.text is None
    assert res_bytes.warning == "tesseract_binary_missing"


@pytest.mark.asyncio
async def test_ollama_mocked_http_sends_zero_tools_and_untrusted_wrapper() -> None:
    captured_payload: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/chat"
        captured_payload.update(json.loads(request.content.decode("utf-8")))
        model_json = {
            "is_product": True,
            "title": {"value": "Steel Bottle 1L", "evidence": "Steel Bottle 1L"},
            "price": {"value": 180, "unit": "per_piece", "evidence": "Rs 180/pc"},
            "moq": {"value": 12, "evidence": "MOQ 12 pcs"},
            "attributes": {"material": None, "size": None, "pack_qty": None, "weight_g": None},
            "search_queries": ["steel bottle 1 litre", "steel bottle wholesale"],
        }
        return httpx.Response(200, json={"message": {"content": json.dumps(model_json)}})

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        extractor = OllamaExtractor(host="http://ollama.local:11434", model="qwen2.5:7b", client=client)
        pipeline = ExtractionPipeline(llm_extractor=extractor)
        out = await pipeline.run("Steel Bottle 1L\nRs 180/pc\nMOQ 12 pcs")

    assert "tools" not in captured_payload
    assert captured_payload.get("format") == "json"
    assert captured_payload.get("options") == {"temperature": 0}
    messages = captured_payload.get("messages")
    assert isinstance(messages, list)
    assert "<<<UNTRUSTED_SUPPLIER_DATA>>>" in messages[1]["content"]
    assert out.used_llm is True
    assert out.status == "extracted"
    assert out.extraction.price.value == Decimal("180")
    assert out.extraction.moq.value == 12


@pytest.mark.asyncio
async def test_gemini_fallback_disabled_by_default() -> None:
    extractor = GeminiFallbackExtractor(api_key="dummy-test-key", use_gemini_fallback=False)
    with pytest.raises(ExtractionLLMError, match="disabled"):
        await extractor.extract("Steel cup Rs 50/pc")


def test_eval_golden_passes_accuracy_and_zero_invented_values() -> None:
    golden_path = Path(__file__).resolve().parents[3] / "golden" / "posts.jsonl"
    assert golden_path.is_file()
    report = evaluate_golden(golden_path)
    assert report.total_posts == 100
    assert report.synthetic_count == 100
    assert report.price_precision_pct >= 98.0
    assert report.price_recall_pct >= 98.0
    assert report.invented_values_count == 0
    assert report.conflict_hold_accuracy_pct == 100.0
    assert report.non_product_accuracy_pct == 100.0
    assert report.passed_bars is True
