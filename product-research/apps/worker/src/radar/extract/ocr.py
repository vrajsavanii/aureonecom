"""Tesseract eng+hin+guj OCR wrapper that fails gracefully when binary is absent."""

from __future__ import annotations

import logging
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

DEFAULT_OCR_LANG = "eng+hin+guj"


@dataclass(frozen=True)
class OCRResult:
    """Result of running OCR on an image. Missing text is always None, never fabricated."""

    text: str | None
    lang: str
    warning: str | None = None
    engine: str | None = None


class TesseractOCR:
    """Subprocess/pytesseract wrapper for multilingual supplier image OCR."""

    def __init__(
        self,
        *,
        tesseract_cmd: str | None = None,
        default_lang: str = DEFAULT_OCR_LANG,
        timeout_seconds: float = 30.0,
    ) -> None:
        self._explicit_cmd = tesseract_cmd
        self.default_lang = default_lang
        self.timeout_seconds = timeout_seconds
        self._available_langs_cache: frozenset[str] | None = None

    def resolve_binary(self) -> str | None:
        """Locate the tesseract executable without raising."""
        if self._explicit_cmd:
            found = shutil.which(self._explicit_cmd)
            if found:
                return found
            candidate = Path(self._explicit_cmd)
            return str(candidate) if candidate.is_file() else None
        return shutil.which("tesseract")

    def _get_available_langs(self, binary: str) -> frozenset[str] | None:
        if self._available_langs_cache is not None:
            return self._available_langs_cache
        try:
            proc = subprocess.run(
                [binary, "--list-langs"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10.0,
                check=False,
            )
            if proc.returncode != 0:
                return None
            langs = frozenset(
                line.strip()
                for line in proc.stdout.splitlines()
                if line.strip() and not line.lower().startswith("list of available languages")
            )
            self._available_langs_cache = langs
            return langs
        except (OSError, subprocess.SubprocessError):
            return None

    def _select_lang(self, binary: str, requested_lang: str) -> tuple[str, str | None]:
        available = self._get_available_langs(binary)
        if not available:
            return requested_lang, None
        parts = [p.strip() for p in requested_lang.split("+") if p.strip()]
        present = [p for p in parts if p in available]
        missing = [p for p in parts if p not in available]
        if not present:
            return "", f"tesseract_langs_missing:{','.join(missing)}"
        warning = f"tesseract_langs_partial_missing:{','.join(missing)}" if missing else None
        return "+".join(present), warning

    def extract_text_from_path(
        self,
        image_path: str | Path,
        *,
        lang: str | None = None,
    ) -> OCRResult:
        """Extract OCR text from an image file path, returning None with warning on failure."""
        target_lang = lang or self.default_lang
        path = Path(image_path)
        if not path.is_file():
            warning = f"ocr_image_missing:{path.name}"
            logger.warning("OCR skipped because image does not exist: %s", path)
            return OCRResult(text=None, lang=target_lang, warning=warning, engine=None)

        binary = self.resolve_binary()
        if binary is None:
            logger.warning(
                "Tesseract binary not found on host; returning None for OCR on %s",
                path.name,
            )
            return OCRResult(
                text=None,
                lang=target_lang,
                warning="tesseract_binary_missing",
                engine=None,
            )

        effective_lang, lang_warning = self._select_lang(binary, target_lang)
        if not effective_lang:
            logger.warning("No requested Tesseract languages available: %s", lang_warning)
            return OCRResult(
                text=None,
                lang=target_lang,
                warning=lang_warning,
                engine="tesseract",
            )

        if lang_warning:
            logger.warning("Proceeding with partial OCR languages (%s): %s", effective_lang, lang_warning)

        # Prefer pytesseract when installed and image can be opened, else subprocess directly.
        try:
            import pytesseract
            from PIL import Image

            pytesseract.pytesseract.tesseract_cmd = binary
            with Image.open(path) as img:
                raw_text = pytesseract.image_to_string(img, lang=effective_lang, timeout=self.timeout_seconds)
            cleaned = raw_text.strip() or None
            return OCRResult(text=cleaned, lang=effective_lang, warning=lang_warning, engine="pytesseract")
        except ImportError:
            pass
        except FileNotFoundError:
            logger.warning("Tesseract binary disappeared while invoking pytesseract")
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning="tesseract_binary_missing",
                engine="pytesseract",
            )
        except Exception as exc:
            if type(exc).__name__ == "TesseractNotFoundError":
                logger.warning("Tesseract binary not found via pytesseract")
                return OCRResult(
                    text=None,
                    lang=effective_lang,
                    warning="tesseract_binary_missing",
                    engine="pytesseract",
                )
            logger.warning("pytesseract OCR failed for %s: %s", path.name, exc)
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning=f"ocr_failed:{type(exc).__name__}",
                engine="pytesseract",
            )

        try:
            proc = subprocess.run(
                [binary, str(path), "stdout", "-l", effective_lang],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=self.timeout_seconds,
                check=False,
            )
        except FileNotFoundError:
            logger.warning("Tesseract binary not found when launching subprocess")
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning="tesseract_binary_missing",
                engine="subprocess",
            )
        except subprocess.TimeoutExpired:
            logger.warning("Tesseract OCR timed out after %.1fs for %s", self.timeout_seconds, path.name)
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning="ocr_timeout",
                engine="subprocess",
            )
        except OSError as exc:
            logger.warning("Tesseract subprocess error for %s: %s", path.name, exc)
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning=f"ocr_os_error:{exc.errno}",
                engine="subprocess",
            )

        if proc.returncode != 0:
            err = (proc.stderr or "").strip()[:160]
            logger.warning("Tesseract returned exit %d for %s: %s", proc.returncode, path.name, err)
            return OCRResult(
                text=None,
                lang=effective_lang,
                warning=f"ocr_exit_{proc.returncode}",
                engine="subprocess",
            )

        cleaned = proc.stdout.strip() or None
        return OCRResult(text=cleaned, lang=effective_lang, warning=lang_warning, engine="subprocess")

    def extract_text_from_bytes(
        self,
        image_bytes: bytes,
        *,
        suffix: str = ".png",
        lang: str | None = None,
    ) -> OCRResult:
        """Write bytes to a short-lived temp file and run OCR."""
        target_lang = lang or self.default_lang
        if not image_bytes:
            return OCRResult(text=None, lang=target_lang, warning="ocr_empty_bytes", engine=None)
        if self.resolve_binary() is None:
            logger.warning("Tesseract binary not found on host; returning None for OCR bytes")
            return OCRResult(
                text=None,
                lang=target_lang,
                warning="tesseract_binary_missing",
                engine=None,
            )

        safe_suffix = suffix if suffix.startswith(".") and suffix[1:].isalnum() else ".png"
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=safe_suffix, delete=False) as fh:
                fh.write(image_bytes)
                tmp_path = Path(fh.name)
            return self.extract_text_from_path(tmp_path, lang=target_lang)
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
