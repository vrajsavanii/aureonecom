"""Pluggable image/text embedders with offline deterministic test fallback."""

from __future__ import annotations

import hashlib
import io
import math
import re
from collections.abc import Sequence
from typing import Any, Protocol, runtime_checkable

__all__ = [
    "E5_MODEL_NAME",
    "E5_TEXT_DIM",
    "SIGLIP_IMAGE_DIM",
    "SIGLIP_MODEL_NAME",
    "DeterministicTestEmbedder",
    "ImageEmbedder",
    "MultilingualE5TextEmbedder",
    "SiglipImageEmbedder",
    "TextEmbedder",
]

SIGLIP_MODEL_NAME = "google/siglip-base-patch16-224"
SIGLIP_IMAGE_DIM = 768
E5_MODEL_NAME = "intfloat/multilingual-e5-small"
E5_TEXT_DIM = 384

_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(math.fsum(v * v for v in vec))
    if norm <= 0.0:
        return vec
    return [v / norm for v in vec]


def _hashed_projection(tokens: Sequence[str], dim: int) -> list[float]:
    """Deterministic L2-normalized bag-of-features projection for offline CI."""
    if not tokens:
        return [0.0] * dim
    vec = [0.0] * dim
    for token in tokens:
        digest = hashlib.sha256(token.encode("utf-8")).digest()
        # Spread each feature across 4 signed buckets for stable cosine separation.
        for offset in range(0, 16, 4):
            bucket = int.from_bytes(digest[offset : offset + 2], "big") % dim
            sign = 1.0 if (digest[offset + 2] & 1) == 0 else -1.0
            weight = 1.0 + (digest[offset + 3] / 255.0) * 0.25
            vec[bucket] += sign * weight
    return _l2_normalize(vec)


@runtime_checkable
class ImageEmbedder(Protocol):
    """Protocol for 768-d image embedding backends."""

    dim: int
    is_fallback: bool
    model_name: str

    def embed_image(self, image_bytes: bytes) -> list[float]: ...

    def embed_images(self, images: Sequence[bytes]) -> list[list[float]]: ...


@runtime_checkable
class TextEmbedder(Protocol):
    """Protocol for 384-d multilingual text embedding backends."""

    dim: int
    is_fallback: bool
    model_name: str

    def embed_text(self, text: str) -> list[float]: ...

    def embed_texts(self, texts: Sequence[str]) -> list[list[float]]: ...


class SiglipImageEmbedder:
    """Lazy-loading ``google/siglip-base-patch16-224`` (768-d) image embedder.

    Requires optional ``radar[ml]`` dependencies (``torch``, ``transformers``,
    ``pillow``). Offline CI uses ``DeterministicTestEmbedder`` instead.
    """

    dim = SIGLIP_IMAGE_DIM
    is_fallback = False
    model_name = SIGLIP_MODEL_NAME

    def __init__(self, *, device: str = "cpu") -> None:
        self.device = device
        self._model: Any = None
        self._processor: Any = None

    def _load(self) -> tuple[Any, Any, Any, Any]:
        if self._model is not None and self._processor is not None:
            import torch  # type: ignore[import-not-found]
            from PIL import Image  # type: ignore[import-not-found]

            return (self._model, self._processor, torch, Image)
        try:
            import torch  # type: ignore[import-not-found]
            from PIL import Image  # type: ignore[import-not-found]
            from transformers import AutoModel, AutoProcessor  # type: ignore[import-not-found]
        except ImportError as exc:
            raise RuntimeError(
                "SiglipImageEmbedder requires optional dependencies: install 'radar[ml]'"
            ) from exc

        self._processor = AutoProcessor.from_pretrained(self.model_name)
        self._model = AutoModel.from_pretrained(self.model_name).to(self.device)
        self._model.eval()
        return (self._model, self._processor, torch, Image)

    def embed_images(self, images: Sequence[bytes]) -> list[list[float]]:
        if not images:
            return []
        model, processor, torch, image_cls = self._load()
        pil_images = [image_cls.open(io.BytesIO(raw)).convert("RGB") for raw in images]
        inputs = processor(images=pil_images, return_tensors="pt").to(self.device)
        with torch.no_grad():
            features = model.get_image_features(**inputs)
            features = features / features.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        return [[float(x) for x in row] for row in features.cpu().tolist()]

    def embed_image(self, image_bytes: bytes) -> list[float]:
        return self.embed_images([image_bytes])[0]


class MultilingualE5TextEmbedder:
    """Lazy-loading ``intfloat/multilingual-e5-small`` (384-d) text embedder.

    Requires optional ``radar[ml]`` dependency ``sentence-transformers``.
    """

    dim = E5_TEXT_DIM
    is_fallback = False
    model_name = E5_MODEL_NAME

    def __init__(self, *, device: str = "cpu", prefix: str = "passage: ") -> None:
        self.device = device
        self.prefix = prefix
        self._model: Any = None

    def _load(self) -> Any:
        if self._model is not None:
            return self._model
        try:
            from sentence_transformers import (
                SentenceTransformer,  # type: ignore[import-not-found]
            )
        except ImportError as exc:
            raise RuntimeError(
                "MultilingualE5TextEmbedder requires optional dependencies: install 'radar[ml]'"
            ) from exc
        self._model = SentenceTransformer(self.model_name, device=self.device)
        return self._model

    def embed_texts(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        model = self._load()
        prefixed = [f"{self.prefix}{text.strip()}" for text in texts]
        vectors = model.encode(prefixed, normalize_embeddings=True)
        return [[float(x) for x in row] for row in vectors.tolist()]

    def embed_text(self, text: str) -> list[float]:
        return self.embed_texts([text])[0]


class DeterministicTestEmbedder:
    """Offline deterministic embedder for CI tests without PyTorch weights.

    Clearly flagged with ``is_fallback = True``; NEVER used as a substitute for
    production SigLIP/E5 semantics when reporting live match quality.
    """

    is_fallback = True
    model_name = "deterministic-test-fallback"

    def __init__(
        self,
        *,
        image_dim: int = SIGLIP_IMAGE_DIM,
        text_dim: int = E5_TEXT_DIM,
    ) -> None:
        self.image_dim = image_dim
        self.text_dim = text_dim
        # Satisfy both ImageEmbedder and TextEmbedder protocols.
        self.dim = image_dim

    def embed_image(self, image_bytes: bytes) -> list[float]:
        digest = hashlib.sha256(image_bytes).hexdigest()
        tokens = [f"img:{digest[i : i + 4]}" for i in range(0, len(digest), 4)]
        return _hashed_projection(tokens, self.image_dim)

    def embed_images(self, images: Sequence[bytes]) -> list[list[float]]:
        return [self.embed_image(raw) for raw in images]

    def embed_text(self, text: str) -> list[float]:
        words = _TOKEN_RE.findall(text.casefold())
        # Combine unigrams and character 3-grams for stable partial-overlap similarity.
        features = [f"w:{w}" for w in words]
        joined = " ".join(words)
        features.extend(f"g:{joined[i : i + 3]}" for i in range(max(0, len(joined) - 2)))
        return _hashed_projection(features, self.text_dim)

    def embed_texts(self, texts: Sequence[str]) -> list[list[float]]:
        return [self.embed_text(text) for text in texts]
