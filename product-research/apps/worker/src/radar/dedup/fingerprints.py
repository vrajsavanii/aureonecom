"""Layer 1-4 fingerprint, similarity, and attribute-conflict utilities."""

from __future__ import annotations

import hashlib
import io
import math
import re
import struct
import zlib
from collections.abc import Mapping, Sequence
from decimal import Decimal, InvalidOperation
from typing import Any, NamedTuple

DEFAULT_PHASH_MAX_DIST = 6
DEFAULT_IMG_COSINE_MIN = 0.95
DEFAULT_TXT_COSINE_MIN = 0.92

_UINT64_MAX = (1 << 64) - 1
_BIT64_RE = re.compile(r"^[01]{64}$")
_HEX16_RE = re.compile(r"^(?:0x)?[0-9a-fA-F]{16}$")

_MISSING_SENTINELS = frozenset(
    {"", "none", "null", "unknown", "n/a", "na", "-", "--", "not specified", "unspecified"}
)

# Unit conversion factors to canonical base units (ml, g, mm).
_VOLUME_TO_ML: dict[str, Decimal] = {
    "ml": Decimal("1"),
    "milliliter": Decimal("1"),
    "milliliters": Decimal("1"),
    "millilitre": Decimal("1"),
    "millilitres": Decimal("1"),
    "cc": Decimal("1"),
    "l": Decimal("1000"),
    "lt": Decimal("1000"),
    "ltr": Decimal("1000"),
    "ltrs": Decimal("1000"),
    "liter": Decimal("1000"),
    "liters": Decimal("1000"),
    "litre": Decimal("1000"),
    "litres": Decimal("1000"),
    "floz": Decimal("29.5735"),
}

_WEIGHT_TO_G: dict[str, Decimal] = {
    "mg": Decimal("0.001"),
    "g": Decimal("1"),
    "gm": Decimal("1"),
    "gms": Decimal("1"),
    "gram": Decimal("1"),
    "grams": Decimal("1"),
    "kg": Decimal("1000"),
    "kgs": Decimal("1000"),
    "kilogram": Decimal("1000"),
    "kilograms": Decimal("1000"),
    "oz": Decimal("28.3495"),
    "lb": Decimal("453.592"),
    "lbs": Decimal("453.592"),
}

_LENGTH_TO_MM: dict[str, Decimal] = {
    "mm": Decimal("1"),
    "millimeter": Decimal("1"),
    "millimeters": Decimal("1"),
    "millimetre": Decimal("1"),
    "millimetres": Decimal("1"),
    "cm": Decimal("10"),
    "centimeter": Decimal("10"),
    "centimeters": Decimal("10"),
    "centimetre": Decimal("10"),
    "centimetres": Decimal("10"),
    "m": Decimal("1000"),
    "meter": Decimal("1000"),
    "meters": Decimal("1000"),
    "metre": Decimal("1000"),
    "metres": Decimal("1000"),
    "in": Decimal("25.4"),
    "inch": Decimal("25.4"),
    "inches": Decimal("25.4"),
    "ft": Decimal("304.8"),
    "foot": Decimal("304.8"),
    "feet": Decimal("304.8"),
}

_APPAREL_SIZE_ALIASES: dict[str, str] = {
    "xxs": "xxs",
    "2xs": "xxs",
    "xs": "xs",
    "x-small": "xs",
    "extra small": "xs",
    "s": "s",
    "sm": "s",
    "small": "s",
    "m": "m",
    "md": "m",
    "med": "m",
    "medium": "m",
    "l": "l",
    "lg": "l",
    "large": "l",
    "xl": "xl",
    "x-large": "xl",
    "extra large": "xl",
    "xxl": "2xl",
    "2xl": "2xl",
    "xx-large": "2xl",
    "xxxl": "3xl",
    "3xl": "3xl",
    "4xl": "4xl",
    "free size": "free_size",
    "freesize": "free_size",
    "one size": "free_size",
}

_MATERIAL_EXACT_ALIASES: dict[str, str] = {
    "ss": "stainless_steel",
    "s s": "stainless_steel",
    "stainless steel": "stainless_steel",
    "stainless_steel": "stainless_steel",
    "inox": "stainless_steel",
    "ss 304": "stainless_steel_304",
    "304 ss": "stainless_steel_304",
    "304 stainless steel": "stainless_steel_304",
    "stainless steel 304": "stainless_steel_304",
    "ss304": "stainless_steel_304",
    "ss 201": "stainless_steel_201",
    "201 ss": "stainless_steel_201",
    "201 stainless steel": "stainless_steel_201",
    "stainless steel 201": "stainless_steel_201",
    "ss201": "stainless_steel_201",
    "ss 316": "stainless_steel_316",
    "316 stainless steel": "stainless_steel_316",
    "ss316": "stainless_steel_316",
    "mild steel": "mild_steel",
    "carbon steel": "carbon_steel",
    "steel": "steel",
    "aluminium": "aluminum",
    "aluminum": "aluminum",
    "food grade silicone": "silicone",
    "silicone": "silicone",
    "silicon": "silicone",
    "abs plastic": "abs",
    "abs": "abs",
    "pp plastic": "polypropylene",
    "pp": "polypropylene",
    "polypropylene": "polypropylene",
    "pet plastic": "pet",
    "pet": "pet",
    "pvc": "pvc",
    "hdpe": "hdpe",
    "ldpe": "ldpe",
    "bpa free plastic": "plastic",
    "food grade plastic": "plastic",
    "plastic": "plastic",
    "acrylic": "acrylic",
    "polycarbonate": "polycarbonate",
    "borosilicate glass": "borosilicate_glass",
    "borosilicate": "borosilicate_glass",
    "tempered glass": "tempered_glass",
    "glass": "glass",
    "wooden": "wood",
    "solid wood": "wood",
    "wood": "wood",
    "bamboo": "bamboo",
    "engineered wood": "mdf",
    "mdf": "mdf",
    "pure cotton": "cotton",
    "cotton": "cotton",
    "microfiber": "microfiber",
    "microfibre": "microfiber",
    "polyester": "polyester",
    "nylon": "nylon",
    "silk": "silk",
    "linen": "linen",
    "leather": "leather",
    "pu leather": "pu_leather",
    "faux leather": "pu_leather",
    "ceramic": "ceramic",
    "porcelain": "porcelain",
    "melamine": "melamine",
    "terracotta": "terracotta",
    "brass": "brass",
    "copper": "copper",
    "cast iron": "cast_iron",
    "iron": "iron",
    "rubber": "rubber",
    "eva": "eva",
    "foam": "foam",
    "jute": "jute",
    "canvas": "canvas",
    "non woven": "non_woven",
    "metal": "metal",
}

_MATERIAL_STRIP_PREFIXES = (
    "heavy duty ",
    "premium ",
    "high quality ",
    "food grade ",
    "food-grade ",
    "bpa free ",
    "bpa-free ",
    "eco friendly ",
    "eco-friendly ",
    "rust proof ",
    "rust-proof ",
    "durable ",
)

_PACK_WORD_RE = re.compile(
    r"^(?:(?:pack|set|combo|box|lot|bundle)\s+of\s+)?(\d+)\s*"
    r"(?:pc|pcs|piece|pieces|pack|packs|unit|units|nos|no|item|items|set|sets|qty)?$"
)
_DOZEN_RE = re.compile(r"^(\d+)?\s*(?:dozen|dozens|dz|dzn)$")
_CAPACITY_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*"
    r"(fl\.?\s*oz|millilit(?:er|re)s?|lit(?:er|re)s?|ltrs?|ltr|lt|ml|cc|"
    r"kilograms?|kgs?|kg|grams?|gms?|gm|mg|g|oz|lbs?|lb|l)\b"
)
_DIMENSION_MULTI_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*(?:x|\*|\u00d7)\s*(\d+(?:\.\d+)?)"
    r"(?:\s*(?:x|\*|\u00d7)\s*(\d+(?:\.\d+)?))?\s*"
    r"(millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|"
    r"inches|inch|mm|cm|in|ft|feet|foot|m|\")?"
)
_DIMENSION_SINGLE_RE = re.compile(
    r"^(\d+(?:\.\d+)?)\s*"
    r"(millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|inches|inch|mm|cm|in|ft|feet|foot|m|\")$"
)

_ATTR_KEY_ALIASES: dict[str, tuple[str, ...]] = {
    "pack_qty": (
        "pack_qty",
        "pack_size",
        "qty",
        "quantity",
        "pcs",
        "pieces",
        "count",
        "set_of",
        "pack",
    ),
    "capacity": ("capacity", "volume", "capacity_ml", "volume_ml"),
    "dimensions": ("dimensions", "size", "dimension", "dims", "measurements"),
    "material": ("material", "materials", "body_material", "fabric"),
}

_CROSS_UNIT_REL_TOL = Decimal("0.015")
_EXACT_UNIT_REL_TOL = Decimal("0.001")

MessageKey = tuple[str, int]


class PHash(NamedTuple):
    """64-bit perceptual hash holding integer and Postgres ``bit(64)`` forms."""

    value: int
    bits: str

    @property
    def hex(self) -> str:
        """Return 16-character lowercase hexadecimal digest."""
        return f"{self.value:016x}"


def sha256_bytes(data: bytes) -> str:
    """Return lowercase hex SHA-256 digest for raw bytes."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError("data must be bytes-like")
    return hashlib.sha256(data).hexdigest()


def message_key(channel_id: str | int, message_id: int) -> MessageKey:
    """Return normalized exact ``(channel_id, message_id)`` key."""
    if isinstance(channel_id, bool) or channel_id is None:
        raise ValueError("channel_id must be a non-empty string or integer")
    norm_channel = str(channel_id).strip()
    if not norm_channel:
        raise ValueError("channel_id must not be empty")
    if isinstance(message_id, bool) or not isinstance(message_id, int):
        raise ValueError("message_id must be an integer")
    return (norm_channel, message_id)


def format_phash_bit64(value: int) -> str:
    """Format an unsigned 64-bit integer as a Postgres ``bit(64)`` string."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError("phash value must be an int")
    if value < 0 or value > _UINT64_MAX:
        raise ValueError(f"phash value out of uint64 range: {value}")
    return f"{value:064b}"


def normalize_phash_int(raw: int | str | PHash) -> int:
    """Normalize a pHash represented as ``PHash``, uint64 ``int``, ``bit(64)``, or 16-char hex."""
    if isinstance(raw, PHash):
        return raw.value
    if isinstance(raw, bool):
        raise TypeError("phash cannot be a bool")
    if isinstance(raw, int):
        if raw < 0 or raw > _UINT64_MAX:
            raise ValueError(f"phash int out of uint64 range: {raw}")
        return raw
    if isinstance(raw, str):
        text = raw.strip()
        if _BIT64_RE.fullmatch(text):
            return int(text, 2)
        if _HEX16_RE.fullmatch(text):
            return int(text, 16)
        raise ValueError(f"Invalid pHash string representation: {raw!r}")
    raise TypeError(f"Unsupported pHash type: {type(raw).__name__}")


def _bits_to_phash(bits_64: Sequence[int]) -> PHash:
    if len(bits_64) != 64:
        raise ValueError(f"Expected 64 bits, got {len(bits_64)}")
    bit_str = "".join("1" if b else "0" for b in bits_64)
    return PHash(value=int(bit_str, 2), bits=bit_str)


def _median(values: Sequence[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    mid = n // 2
    if n % 2 == 1:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2.0


def _resize_bilinear(gray: Sequence[Sequence[float]], target_size: int = 32) -> list[list[float]]:
    src_h = len(gray)
    src_w = len(gray[0]) if src_h else 0
    if src_h == 0 or src_w == 0:
        raise ValueError("Image pixel matrix must be non-empty")
    if src_h == target_size and src_w == target_size:
        return [list(row) for row in gray]

    out: list[list[float]] = []
    scale_y = (src_h - 1) / max(target_size - 1, 1)
    scale_x = (src_w - 1) / max(target_size - 1, 1)
    for y in range(target_size):
        sy = y * scale_y
        y0 = math.floor(sy)
        y1 = min(y0 + 1, src_h - 1)
        wy = sy - y0
        row_out: list[float] = []
        for x in range(target_size):
            sx = x * scale_x
            x0 = math.floor(sx)
            x1 = min(x0 + 1, src_w - 1)
            wx = sx - x0
            v00 = gray[y0][x0]
            v01 = gray[y0][x1]
            v10 = gray[y1][x0]
            v11 = gray[y1][x1]
            top = v00 + (v01 - v00) * wx
            bot = v10 + (v11 - v10) * wx
            row_out.append(top + (bot - top) * wy)
        out.append(row_out)
    return out


def compute_phash_from_pixels(gray_pixels: Sequence[Sequence[float]]) -> PHash:
    """Compute a 64-bit DCT perceptual hash in pure Python from grayscale pixel rows."""
    grid = _resize_bilinear(gray_pixels, target_size=32)
    n = 32
    cos_table = [
        [math.cos(((2 * x + 1) * k * math.pi) / (2 * n)) for x in range(n)]
        for k in range(8)
    ]

    # Separable 2D DCT-II for top-left 8x8 low-frequency block.
    row_dct = [
        [math.fsum(grid[y][x] * cos_table[u][x] for x in range(n)) for u in range(8)]
        for y in range(n)
    ]
    dct_low: list[float] = []
    for v in range(8):
        for u in range(8):
            val = math.fsum(row_dct[y][u] * cos_table[v][y] for y in range(n))
            if u == 0 and v == 0:
                continue  # Exclude DC term before computing AC median.
            dct_low.append(val)

    ac_median = _median(dct_low)
    dc_val = math.fsum(row_dct[y][0] * cos_table[0][y] for y in range(n))
    full_8x8 = [dc_val, *dct_low]
    bits = [1 if coeff > ac_median else 0 for coeff in full_8x8]
    return _bits_to_phash(bits)


def _paeth_predictor(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def _decode_png_grayscale(data: bytes) -> list[list[float]]:
    """Minimal pure-Python decoder for 8-bit non-interlaced PNG images."""
    if len(data) < 8 or data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Not a valid PNG byte stream")

    pos = 8
    width = 0
    height = 0
    bit_depth = 0
    color_type = 0
    interlace = 0
    idat_parts: list[bytes] = []

    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        chunk_type = data[pos + 4 : pos + 8]
        chunk_start = pos + 8
        chunk_end = chunk_start + length
        if chunk_end + 4 > len(data):
            raise ValueError("Truncated PNG chunk")
        chunk_data = data[chunk_start:chunk_end]
        pos = chunk_end + 4

        if chunk_type == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", chunk_data
            )
        elif chunk_type == b"IDAT":
            idat_parts.append(chunk_data)
        elif chunk_type == b"IEND":
            break

    if width <= 0 or height <= 0:
        raise ValueError("Invalid PNG dimensions")
    if bit_depth != 8 or interlace != 0:
        raise ValueError("Pure-Python PNG fallback supports 8-bit non-interlaced PNG only")

    channels_map = {0: 1, 2: 3, 4: 2, 6: 4}
    if color_type not in channels_map:
        raise ValueError(f"Unsupported PNG color type for pure-Python fallback: {color_type}")
    bpp = channels_map[color_type]
    stride = width * bpp
    raw = zlib.decompress(b"".join(idat_parts))
    expected = height * (stride + 1)
    if len(raw) < expected:
        raise ValueError("Decompressed PNG payload is shorter than expected")

    prev_row = bytearray(stride)
    rows: list[list[float]] = []
    offset = 0
    for _ in range(height):
        filt = raw[offset]
        offset += 1
        scan = bytearray(raw[offset : offset + stride])
        offset += stride

        if filt == 1:
            for i in range(bpp, stride):
                scan[i] = (scan[i] + scan[i - bpp]) & 0xFF
        elif filt == 2:
            for i in range(stride):
                scan[i] = (scan[i] + prev_row[i]) & 0xFF
        elif filt == 3:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                scan[i] = (scan[i] + ((left + up) >> 1)) & 0xFF
        elif filt == 4:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                ul = prev_row[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + _paeth_predictor(left, up, ul)) & 0xFF
        elif filt != 0:
            raise ValueError(f"Unsupported PNG filter type: {filt}")

        prev_row = scan
        gray_row: list[float] = []
        for x in range(width):
            idx = x * bpp
            if bpp in (1, 2):
                gray_row.append(float(scan[idx]))
            else:
                r, g, b = scan[idx], scan[idx + 1], scan[idx + 2]
                gray_row.append(0.299 * r + 0.587 * g + 0.114 * b)
        rows.append(gray_row)

    return rows


def _decode_bmp_grayscale(data: bytes) -> list[list[float]]:
    """Minimal pure-Python decoder for uncompressed 24-bit/32-bit BMP images."""
    if len(data) < 54 or data[:2] != b"BM":
        raise ValueError("Not a valid BMP byte stream")
    pixel_offset = struct.unpack("<I", data[10:14])[0]
    width, raw_height = struct.unpack("<ii", data[18:26])
    bpp = struct.unpack("<H", data[28:30])[0]
    compression = struct.unpack("<I", data[30:34])[0]
    if compression != 0 or bpp not in (24, 32) or width <= 0 or raw_height == 0:
        raise ValueError("Pure-Python BMP fallback supports uncompressed 24/32-bit BMP only")
    height = abs(raw_height)
    top_down = raw_height < 0
    bytes_per_px = bpp // 8
    row_stride = ((width * bytes_per_px + 3) // 4) * 4
    rows: list[list[float]] = []
    for y in range(height):
        src_y = y if top_down else (height - 1 - y)
        base = pixel_offset + src_y * row_stride
        gray_row: list[float] = []
        for x in range(width):
            px = base + x * bytes_per_px
            b, g, r = data[px], data[px + 1], data[px + 2]
            gray_row.append(0.299 * r + 0.587 * g + 0.114 * b)
        rows.append(gray_row)
    return rows


def compute_phash(image_bytes: bytes) -> PHash:
    """Compute a 64-bit perceptual hash returning ``PHash(value, bits)``.

    Uses Pillow + ``imagehash`` when installed. Falls back cleanly to a pure-Python
    2D DCT-II perceptual hash (supporting PNG/BMP decoding without Pillow).
    """
    if not isinstance(image_bytes, (bytes, bytearray, memoryview)) or len(image_bytes) == 0:
        raise ValueError("image_bytes must be non-empty bytes")
    raw_bytes = bytes(image_bytes)

    try:
        from PIL import Image, ImageOps  # type: ignore[import-not-found]
    except ImportError:
        Image = None  # type: ignore[assignment]
        ImageOps = None  # type: ignore[assignment]

    if Image is not None:
        with Image.open(io.BytesIO(raw_bytes)) as opened:
            img = ImageOps.exif_transpose(opened) if ImageOps is not None else opened
            try:
                import imagehash  # type: ignore[import-not-found]
            except ImportError:
                gray_img = img.convert("L").resize((32, 32))
                pixels = list(gray_img.getdata())
                matrix = [pixels[r * 32 : (r + 1) * 32] for r in range(32)]
                return compute_phash_from_pixels(matrix)

            hashed = imagehash.phash(img, hash_size=8)
            bits = [1 if bool(flag) else 0 for flag in hashed.hash.flatten()]
            return _bits_to_phash(bits)

    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return compute_phash_from_pixels(_decode_png_grayscale(raw_bytes))
    if raw_bytes.startswith(b"BM"):
        return compute_phash_from_pixels(_decode_bmp_grayscale(raw_bytes))

    raise ValueError(
        "Pillow is not installed and image format is not supported by pure-Python "
        "PNG/BMP fallback"
    )


def phash_hamming_distance(a: int | str | PHash, b: int | str | PHash) -> int:
    """Compute Hamming distance (0..64) between two 64-bit pHash representations."""
    int_a = normalize_phash_int(a)
    int_b = normalize_phash_int(b)
    return (int_a ^ int_b).bit_count()


def cosine_similarity(
    vec_a: Sequence[float] | None,
    vec_b: Sequence[float] | None,
) -> float | None:
    """Return cosine similarity in ``[-1.0, 1.0]``, or ``None`` for missing/zero vectors."""
    if vec_a is None or vec_b is None:
        return None
    len_a = len(vec_a)
    len_b = len(vec_b)
    if len_a == 0 or len_b == 0:
        return None
    if len_a != len_b:
        raise ValueError(f"Embedding dimension mismatch: {len_a} != {len_b}")

    vals_a = [float(x) for x in vec_a]
    vals_b = [float(x) for x in vec_b]
    if not all(math.isfinite(x) for x in vals_a) or not all(math.isfinite(x) for x in vals_b):
        return None

    norm_a_sq = math.fsum(x * x for x in vals_a)
    norm_b_sq = math.fsum(y * y for y in vals_b)
    if norm_a_sq <= 0.0 or norm_b_sq <= 0.0:
        return None

    dot = math.fsum(x * y for x, y in zip(vals_a, vals_b, strict=True))
    sim = dot / (math.sqrt(norm_a_sq) * math.sqrt(norm_b_sq))
    return max(-1.0, min(1.0, sim))


def _is_missing_value(value: Any) -> bool:
    if value is None or isinstance(value, bool):
        return True
    return isinstance(value, str) and value.strip().lower() in _MISSING_SENTINELS


def _clean_text(value: Any) -> str:
    text = str(value).strip().lower()
    text = re.sub(r"[,_/()\-]+", " ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def _extract_attr_value(attrs: Mapping[str, Any] | None, canonical_key: str) -> Any:
    if not attrs:
        return None
    aliases = _ATTR_KEY_ALIASES[canonical_key]
    lowered = {str(k).strip().lower(): v for k, v in attrs.items()}
    for alias in aliases:
        if alias in lowered and not _is_missing_value(lowered[alias]):
            return lowered[alias]
    return None


def _to_decimal_safe(text: str) -> Decimal | None:
    try:
        return Decimal(text)
    except InvalidOperation:
        return None


def _decimal_approx_equal(a: Decimal, b: Decimal, rel_tol: Decimal) -> bool:
    scale = max(abs(a), abs(b))
    if scale == 0:
        return True
    return abs(a - b) <= scale * rel_tol


def _normalize_pack_qty(value: Any) -> int | str | None:
    if _is_missing_value(value):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, Decimal):
        return int(value) if value == int(value) and value > 0 else str(value.normalize())
    text = _clean_text(value)
    if text in {"single", "one", "each", "individual"}:
        return 1
    if text in {"pair", "couple"}:
        return 2
    dozen_match = _DOZEN_RE.fullmatch(text)
    if dozen_match:
        count = int(dozen_match.group(1) or "1")
        return count * 12
    pack_match = _PACK_WORD_RE.fullmatch(text)
    if pack_match:
        return int(pack_match.group(1))
    return text


def _normalize_capacity(value: Any) -> tuple[str, Decimal, bool] | str | None:
    """Return ``(family, canonical_decimal, used_imperial)`` or normalized text."""
    if _is_missing_value(value):
        return None
    if isinstance(value, (int, Decimal)):
        return ("numeric", Decimal(str(value)), False)
    text = str(value).strip().lower().replace(",", "")
    match = _CAPACITY_RE.search(text)
    if match:
        amount = _to_decimal_safe(match.group(1))
        unit = re.sub(r"[\s.]", "", match.group(2))
        if amount is not None:
            if unit in _VOLUME_TO_ML:
                return ("ml", amount * _VOLUME_TO_ML[unit], unit == "floz")
            if unit in _WEIGHT_TO_G:
                return ("g", amount * _WEIGHT_TO_G[unit], unit in {"oz", "lb", "lbs"})
    return _clean_text(value)


def _normalize_unit_token(raw_unit: str | None) -> tuple[Decimal, bool] | None:
    if not raw_unit:
        return None
    token = raw_unit.strip().lower()
    if token == '"':
        token = "in"
    if token in _LENGTH_TO_MM:
        return (_LENGTH_TO_MM[token], token in {"in", "inch", "inches", "ft", "foot", "feet"})
    return None


def _normalize_dimensions(
    value: Any,
) -> tuple[str, str] | tuple[str, tuple[Decimal, ...], bool] | str | None:
    if _is_missing_value(value):
        return None
    text = str(value).strip().lower().replace(",", "")
    cleaned = _clean_text(text)
    if cleaned in _APPAREL_SIZE_ALIASES:
        return ("apparel", _APPAREL_SIZE_ALIASES[cleaned])

    multi = _DIMENSION_MULTI_RE.search(text)
    if multi:
        nums_raw = [multi.group(1), multi.group(2)]
        if multi.group(3):
            nums_raw.append(multi.group(3))
        nums = [_to_decimal_safe(n) for n in nums_raw]
        if all(n is not None for n in nums):
            unit_info = _normalize_unit_token(multi.group(4))
            factor = unit_info[0] if unit_info else Decimal("1")
            imperial = unit_info[1] if unit_info else False
            has_unit = unit_info is not None
            converted = tuple(sorted(n * factor for n in nums if n is not None))
            return ("mm" if has_unit else "dims", converted, imperial)

    single = _DIMENSION_SINGLE_RE.fullmatch(text)
    if single:
        num = _to_decimal_safe(single.group(1))
        unit_info = _normalize_unit_token(single.group(2))
        if num is not None and unit_info is not None:
            factor, imperial = unit_info
            return ("mm", (num * factor,), imperial)

    return cleaned


def _normalize_material(value: Any) -> str | None:
    if _is_missing_value(value):
        return None
    text = _clean_text(value)
    if text in _MATERIAL_EXACT_ALIASES:
        return _MATERIAL_EXACT_ALIASES[text]
    for prefix in _MATERIAL_STRIP_PREFIXES:
        prefix_clean = _clean_text(prefix) + " "
        if text.startswith(prefix_clean):
            text = text[len(prefix_clean) :].strip()
    if text in _MATERIAL_EXACT_ALIASES:
        return _MATERIAL_EXACT_ALIASES[text]
    return text.replace(" ", "_")


def _format_capacity_display(norm: tuple[str, Decimal, bool] | str) -> str:
    if isinstance(norm, tuple):
        family, amount, _ = norm
        rendered = format(amount.normalize(), "f")
        return rendered if family == "numeric" else f"{rendered} {family}"
    return norm


def _format_dimensions_display(
    norm: tuple[str, str] | tuple[str, tuple[Decimal, ...], bool] | str,
) -> str:
    if isinstance(norm, tuple):
        if len(norm) == 2:
            return norm[1]
        family, values, _ = norm
        dims = "x".join(format(v.normalize(), "f") for v in values)
        return dims if family == "dims" else f"{dims} {family}"
    return norm


def detect_attribute_conflict(
    attrs_a: Mapping[str, Any] | None,
    attrs_b: Mapping[str, Any] | None,
) -> list[str]:
    """Compare normalized ``pack_qty``, ``capacity``, ``dimensions``, and ``material``.

    Any conflict returns a descriptive conflict list and forces "different product".
    Missing/unknown attributes never trigger false conflicts.
    """
    conflicts: list[str] = []

    # 1. Pack quantity
    pack_a = _normalize_pack_qty(_extract_attr_value(attrs_a, "pack_qty"))
    pack_b = _normalize_pack_qty(_extract_attr_value(attrs_b, "pack_qty"))
    if pack_a is not None and pack_b is not None and pack_a != pack_b:
        conflicts.append(f"pack_qty conflict: {pack_a} vs {pack_b}")

    # 2. Capacity / volume / weight
    cap_a = _normalize_capacity(_extract_attr_value(attrs_a, "capacity"))
    cap_b = _normalize_capacity(_extract_attr_value(attrs_b, "capacity"))
    if cap_a is not None and cap_b is not None:
        if isinstance(cap_a, tuple) and isinstance(cap_b, tuple):
            fam_a, val_a, imp_a = cap_a
            fam_b, val_b, imp_b = cap_b
            tol = _CROSS_UNIT_REL_TOL if (imp_a != imp_b) else _EXACT_UNIT_REL_TOL
            if fam_a != fam_b or not _decimal_approx_equal(val_a, val_b, tol):
                conflicts.append(
                    f"capacity conflict: {_format_capacity_display(cap_a)} vs "
                    f"{_format_capacity_display(cap_b)}"
                )
        elif cap_a != cap_b:
            conflicts.append(
                f"capacity conflict: {_format_capacity_display(cap_a)} vs "
                f"{_format_capacity_display(cap_b)}"
            )

    # 3. Dimensions / size
    dim_a = _normalize_dimensions(_extract_attr_value(attrs_a, "dimensions"))
    dim_b = _normalize_dimensions(_extract_attr_value(attrs_b, "dimensions"))
    if dim_a is not None and dim_b is not None:
        dim_conflict = False
        if isinstance(dim_a, tuple) and isinstance(dim_b, tuple):
            if len(dim_a) == 2 and len(dim_b) == 2:
                dim_conflict = dim_a != dim_b
            elif len(dim_a) == 3 and len(dim_b) == 3:
                fam_a, vals_a, imp_a = dim_a
                fam_b, vals_b, imp_b = dim_b
                if fam_a != fam_b or len(vals_a) != len(vals_b):
                    dim_conflict = True
                else:
                    tol = _CROSS_UNIT_REL_TOL if (imp_a != imp_b) else _EXACT_UNIT_REL_TOL
                    dim_conflict = any(
                        not _decimal_approx_equal(va, vb, tol)
                        for va, vb in zip(vals_a, vals_b, strict=True)
                    )
            else:
                dim_conflict = True
        else:
            dim_conflict = dim_a != dim_b
        if dim_conflict:
            conflicts.append(
                f"dimensions conflict: {_format_dimensions_display(dim_a)} vs "
                f"{_format_dimensions_display(dim_b)}"
            )

    # 4. Material
    mat_a = _normalize_material(_extract_attr_value(attrs_a, "material"))
    mat_b = _normalize_material(_extract_attr_value(attrs_b, "material"))
    if mat_a is not None and mat_b is not None and mat_a != mat_b:
        conflicts.append(f"material conflict: {mat_a} vs {mat_b}")

    return conflicts
