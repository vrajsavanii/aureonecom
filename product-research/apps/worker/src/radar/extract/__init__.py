"""OCR, deterministic price parsing, schema-only LLM extraction, and evidence validation."""

from typing import TYPE_CHECKING

from .evidence import ValidatedExtraction, validate_extraction
from .llm import (
    EvidencedInt,
    EvidencedPrice,
    EvidencedStr,
    ExtractionLLMError,
    ExtractionResult,
    GeminiFallbackExtractor,
    LLMExtractor,
    OllamaExtractor,
    ProductAttributes,
)
from .ocr import OCRResult, TesseractOCR
from .pipeline import ExtractionPipeline, PipelineOutput
from .price_parser import (
    ParsedAttribute,
    ParsedMOQ,
    ParsedPriceCandidate,
    PriceParseResult,
    parse_supplier_text,
)

if TYPE_CHECKING:
    from .eval_golden import GoldenEvalReport, evaluate_golden

__all__ = [
    "EvidencedInt",
    "EvidencedPrice",
    "EvidencedStr",
    "ExtractionLLMError",
    "ExtractionPipeline",
    "ExtractionResult",
    "GeminiFallbackExtractor",
    "GoldenEvalReport",
    "LLMExtractor",
    "OCRResult",
    "OllamaExtractor",
    "ParsedAttribute",
    "ParsedMOQ",
    "ParsedPriceCandidate",
    "PipelineOutput",
    "PriceParseResult",
    "ProductAttributes",
    "TesseractOCR",
    "ValidatedExtraction",
    "evaluate_golden",
    "parse_supplier_text",
    "validate_extraction",
]


def __getattr__(name: str) -> object:
    if name in {"GoldenEvalReport", "evaluate_golden"}:
        from . import eval_golden

        return getattr(eval_golden, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
