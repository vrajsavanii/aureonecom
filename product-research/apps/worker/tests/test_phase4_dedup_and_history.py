"""Phase 4 tests for deduplication layers, attribute conflicts, history, and calibration."""

from __future__ import annotations

import builtins
import io
import json
import struct
import zlib
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from radar.dedup import (
    DedupConfig,
    DedupItem,
    InMemoryProductHistoryStore,
    PHash,
    calibrate_thresholds,
    compute_phash,
    compute_phash_from_pixels,
    cosine_similarity,
    detect_attribute_conflict,
    evaluate_duplicate,
    format_phash_bit64,
    load_labelled_pairs,
    message_key,
    normalize_phash_int,
    phash_hamming_distance,
    sha256_bytes,
    should_research_again,
)
from radar.dedup.calibrate import default_pairs_path
from radar.dedup.calibrate import main as calibrate_main


def _make_png_bytes(width: int, height: int, rgb_fn: Any) -> bytes:
    """Build a valid 8-bit RGB PNG using stdlib only (no Pillow dependency)."""
    raw_rows = bytearray()
    for y in range(height):
        raw_rows.append(0)  # Filter type 0 (None)
        for x in range(width):
            r, g, b = rgb_fn(x, y)
            raw_rows.extend((r & 0xFF, g & 0xFF, b & 0xFF))

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _pattern_a(x: int, y: int) -> tuple[int, int, int]:
    v = int((x * 7 + y * 5 + ((x ^ y) % 16) * 4) % 256)
    return (v, (v + 30) % 256, (255 - v) % 256)


def _pattern_a_slight_shift(x: int, y: int) -> tuple[int, int, int]:
    r, g, b = _pattern_a(x, y)
    return (min(255, r + 4), max(0, g - 3), min(255, b + 2))


def _pattern_distinct(x: int, y: int) -> tuple[int, int, int]:
    band = 240 if (x // 8 + y // 8) % 2 == 0 else 15
    return (band, 255 - band, (x * y) % 256)


# ---------------------------------------------------------------------------
# Layer 1: SHA-256 & exact message key
# ---------------------------------------------------------------------------


def test_layer1_sha256_and_message_key() -> None:
    digest = sha256_bytes(b"aureon-sample-bytes")
    assert len(digest) == 64
    assert digest == digest.lower()
    assert digest == sha256_bytes(b"aureon-sample-bytes")
    assert digest != sha256_bytes(b"aureon-other-bytes")

    assert message_key("ch-101", 42) == ("ch-101", 42)
    assert message_key(101, 42) == ("101", 42)
    with pytest.raises(ValueError):
        message_key("", 1)
    with pytest.raises(ValueError):
        message_key("ch-1", True)  # type: ignore[arg-type]


def test_layer1_exact_skip_message_and_sha256() -> None:
    existing = DedupItem(
        product_id="prod-1",
        channel_id="ch-1",
        message_id=100,
        media_sha256=sha256_bytes(b"img-1"),
        offer_price=Decimal("85.00"),
    )

    same_msg = DedupItem(
        channel_id="ch-1",
        message_id=100,
        media_sha256=sha256_bytes(b"different-img"),
        offer_price=Decimal("90.00"),
    )
    dec_msg = evaluate_duplicate(same_msg, [existing])
    assert dec_msg.action == "skip_exact"
    assert dec_msg.exact_reason == "same_message"
    assert dec_msg.matched_product_id == "prod-1"
    assert dec_msg.record_offer is False
    assert dec_msg.create_new_product is False

    same_sha = DedupItem(
        channel_id="ch-2",
        message_id=999,
        media_sha256=sha256_bytes(b"img-1").upper(),
        offer_price=Decimal("90.00"),
    )
    dec_sha = evaluate_duplicate(same_sha, [existing])
    assert dec_sha.action == "skip_exact"
    assert dec_sha.exact_reason == "same_sha256"
    assert dec_sha.matched_product_id == "prod-1"
    assert dec_sha.record_offer is False


# ---------------------------------------------------------------------------
# Layer 2: pHash + bit(64) + Hamming distance + pure-Python fallback
# ---------------------------------------------------------------------------


def test_layer2_phash_and_bit64_roundtrip() -> None:
    png_a = _make_png_bytes(64, 64, _pattern_a)
    png_a_shifted = _make_png_bytes(64, 64, _pattern_a_slight_shift)
    png_b = _make_png_bytes(64, 64, _pattern_distinct)

    h_a = compute_phash(png_a)
    h_a_shift = compute_phash(png_a_shifted)
    h_b = compute_phash(png_b)

    assert isinstance(h_a, PHash)
    assert 0 <= h_a.value < (1 << 64)
    assert len(h_a.bits) == 64
    assert set(h_a.bits).issubset({"0", "1"})
    assert format_phash_bit64(h_a.value) == h_a.bits
    assert normalize_phash_int(h_a.bits) == h_a.value
    assert normalize_phash_int(h_a.hex) == h_a.value

    assert phash_hamming_distance(h_a, h_a) == 0
    assert phash_hamming_distance(h_a.value, h_a.bits) == 0
    assert phash_hamming_distance(h_a, h_a_shift) <= 6
    assert phash_hamming_distance(h_a, h_b) > 6


def test_layer2_pure_python_fallback_without_pillow(monkeypatch: pytest.MonkeyPatch) -> None:
    png_a = _make_png_bytes(64, 64, _pattern_a)
    png_a_shifted = _make_png_bytes(64, 64, _pattern_a_slight_shift)

    real_import = builtins.__import__

    def fake_import(name: str, *args: Any, **kwargs: Any) -> Any:
        if name in {"PIL", "imagehash"} or name.startswith("PIL."):
            raise ImportError(f"Simulated missing dependency: {name}")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)

    h_a = compute_phash(png_a)
    h_a_shift = compute_phash(png_a_shifted)
    assert len(h_a.bits) == 64
    assert phash_hamming_distance(h_a, h_a_shift) <= 6

    matrix = [[float((x * 3 + y * 5) % 256) for x in range(32)] for y in range(32)]
    direct = compute_phash_from_pixels(matrix)
    assert len(direct.bits) == 64
    assert phash_hamming_distance(direct, direct.value ^ 0b111) == 3

    with pytest.raises(ValueError, match="Pillow is not installed"):
        compute_phash(b"\xff\xd8\xff\xe0fake-jpeg")


def test_layer2_recompressed_jpeg_when_pillow_available() -> None:
    pil_image = pytest.importorskip("PIL.Image")
    img = pil_image.new("RGB", (128, 128))
    pixels = img.load()
    for y in range(128):
        for x in range(128):
            pixels[x, y] = _pattern_a(x % 64, y % 64)

    buf_hi = io.BytesIO()
    img.save(buf_hi, format="JPEG", quality=95)
    buf_lo = io.BytesIO()
    img.save(buf_lo, format="JPEG", quality=45)

    assert sha256_bytes(buf_hi.getvalue()) != sha256_bytes(buf_lo.getvalue())
    h_hi = compute_phash(buf_hi.getvalue())
    h_lo = compute_phash(buf_lo.getvalue())
    assert phash_hamming_distance(h_hi, h_lo) <= 6


# ---------------------------------------------------------------------------
# Layers 3 & 4: cosine similarity
# ---------------------------------------------------------------------------


def test_layers3_4_cosine_similarity_edge_cases() -> None:
    assert cosine_similarity([1.0, 2.0, 3.0], [1.0, 2.0, 3.0]) == pytest.approx(1.0)
    assert cosine_similarity([1.0, 0.0], [0.0, 1.0]) == pytest.approx(0.0)
    assert cosine_similarity([1.0, 0.0], [-1.0, 0.0]) == pytest.approx(-1.0)

    assert cosine_similarity(None, [1.0, 2.0]) is None
    assert cosine_similarity([1.0, 2.0], None) is None
    assert cosine_similarity([], []) is None
    assert cosine_similarity([0.0, 0.0], [1.0, 2.0]) is None
    assert cosine_similarity([1.0, float("nan")], [1.0, 2.0]) is None

    with pytest.raises(ValueError, match="mismatch"):
        cosine_similarity([1.0, 2.0], [1.0, 2.0, 3.0])


# ---------------------------------------------------------------------------
# Attribute conflicts (MUST block auto-merge)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("attrs_a", "attrs_b", "expected_fragment"),
    [
        ({"pack_qty": 1}, {"pack_qty": 2}, "pack_qty conflict"),
        ({"pack_qty": "pack of 6"}, {"pack_size": "12 pcs"}, "pack_qty conflict"),
        ({"pack_qty": "1 dozen"}, {"qty": 6}, "pack_qty conflict"),
        ({"capacity": "500 ml"}, {"capacity": "1 L"}, "capacity conflict"),
        ({"volume": "350ml"}, {"capacity": "500 ml"}, "capacity conflict"),
        ({"capacity": "500 g"}, {"capacity": "1 kg"}, "capacity conflict"),
        ({"dimensions": "10x5x2 cm"}, {"dimensions": "15x8x3 cm"}, "dimensions conflict"),
        ({"size": "M"}, {"size": "XL"}, "dimensions conflict"),
        ({"dimensions": "12 inch"}, {"dimensions": "16 inch"}, "dimensions conflict"),
        ({"material": "stainless steel"}, {"material": "plastic"}, "material conflict"),
        ({"material": "glass"}, {"material": "plastic"}, "material conflict"),
        ({"material": "ss 304"}, {"material": "ss 201"}, "material conflict"),
    ],
)
def test_attribute_conflict_detection_blocks(
    attrs_a: dict[str, Any],
    attrs_b: dict[str, Any],
    expected_fragment: str,
) -> None:
    conflicts = detect_attribute_conflict(attrs_a, attrs_b)
    assert conflicts
    assert any(expected_fragment in msg for msg in conflicts)

    # Even with identical pHash + image + text embeddings, conflict forces "new".
    existing = DedupItem(
        product_id="existing-1",
        channel_id="ch-1",
        message_id=1,
        phash=0x123456789ABCDEF0,
        image_embedding=[1.0, 0.0, 0.0],
        text_embedding=[1.0, 0.0, 0.0],
        attributes=attrs_a,
    )
    candidate = DedupItem(
        channel_id="ch-2",
        message_id=2,
        phash=0x123456789ABCDEF0,
        image_embedding=[1.0, 0.0, 0.0],
        text_embedding=[1.0, 0.0, 0.0],
        attributes=attrs_b,
    )
    decision = evaluate_duplicate(candidate, [existing])
    assert decision.action == "new"
    assert decision.create_new_product is True
    assert decision.record_offer is True
    assert decision.matched_product_id is None
    assert "attribute_conflict" in decision.flags
    assert any(expected_fragment in msg for msg in decision.conflicts)


def test_attribute_equivalences_do_not_conflict() -> None:
    assert detect_attribute_conflict({"capacity": "500 ml"}, {"volume": "0.5 L"}) == []
    assert detect_attribute_conflict({"dimensions": "10x5x2 cm"}, {"size": "100x50x20 mm"}) == []
    assert detect_attribute_conflict({"dimensions": "20x10 cm"}, {"dimensions": "10x20 cm"}) == []
    assert detect_attribute_conflict({"material": "SS"}, {"material": "stainless steel"}) == []
    assert detect_attribute_conflict({"material": "SS 304"}, {"material": "304 stainless steel"}) == []
    assert detect_attribute_conflict({"pack_qty": "pack of 2"}, {"pcs": 2}) == []
    assert detect_attribute_conflict({"pack_qty": "1 dozen"}, {"pack_qty": 12}) == []
    assert detect_attribute_conflict({"material": None, "capacity": "unknown"}, {"material": "glass"}) == []


# ---------------------------------------------------------------------------
# 2-layer merge, 1-layer possible_duplicate, 0-layer new + permanent history
# ---------------------------------------------------------------------------


def _vec_with_cos(target_cos: float) -> list[float]:
    import math

    return [target_cos, math.sqrt(max(0.0, 1.0 - target_cos * target_cos))]


def test_two_layer_auto_merge_and_permanent_history() -> None:
    store = InMemoryProductHistoryStore()
    t0 = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)

    first = DedupItem(
        product_id="prod-bottle",
        channel_id="ch-a",
        message_id=10,
        media_sha256=sha256_bytes(b"bottle-v1"),
        phash=0,
        image_embedding=[1.0, 0.0],
        text_embedding=[1.0, 0.0],
        attributes={"capacity": "500 ml", "material": "stainless steel"},
        cached_search_key="q:steel-bottle-500ml",
        offer_price=Decimal("100.00"),
        unit="per_piece",
        moq=20,
        observed_at=t0,
        title="Steel Bottle 500ml",
    )
    res1 = store.ingest(first, now=t0)
    assert res1.decision.action == "new"
    assert res1.product_id == "prod-bottle"
    assert res1.reeval is not None and res1.reeval.trigger == "initial_research"

    store.record_research_run(
        "prod-bottle",
        trigger="initial_research",
        score=Decimal("72"),
        created_at=t0,
    )

    # 2 layers agree (pHash dist 4 + image cosine 0.96); text cosine below 0.92.
    second = DedupItem(
        channel_id="ch-b",
        message_id=20,
        media_sha256=sha256_bytes(b"bottle-v2-recompressed"),
        phash=0b1111,  # Hamming distance 4 from 0
        image_embedding=_vec_with_cos(0.96),
        text_embedding=_vec_with_cos(0.85),
        attributes={"capacity": "0.5 L", "material": "SS"},
        offer_price=Decimal("105.00"),  # +5% (< 10%)
        unit="per_piece",
        moq=25,
        observed_at=t0 + timedelta(days=5),
        title="SS Water Bottle 0.5L",
    )
    res2 = store.ingest(second, now=t0 + timedelta(days=5))
    assert res2.decision.action == "merge"
    assert res2.decision.agreeing_layers == ["phash", "image_cosine"]
    assert res2.decision.create_new_product is False
    assert res2.decision.record_offer is True
    assert res2.product_id == "prod-bottle"
    assert res2.reeval is not None and res2.reeval.should_research is False

    # 3rd offer moves +14.29% from ₹105 -> ₹120: merges AND triggers price_move re-research!
    third = DedupItem(
        channel_id="ch-c",
        message_id=30,
        media_sha256=sha256_bytes(b"bottle-v3"),
        phash=0xFFFF,  # distance 16 (no pHash match)
        image_embedding=_vec_with_cos(0.97),
        text_embedding=_vec_with_cos(0.94),
        attributes={"capacity": "500 ml", "material": "stainless steel"},
        offer_price=Decimal("120.00"),
        observed_at=t0 + timedelta(days=10),
        title="Insulated Bottle 500 ml",
    )
    res3 = store.ingest(third, now=t0 + timedelta(days=10))
    assert res3.decision.action == "merge"
    assert res3.decision.agreeing_layers == ["image_cosine", "text_cosine"]
    assert res3.product_id == "prod-bottle"
    assert res3.reeval is not None and res3.reeval.trigger == "price_move"

    # Permanent price history preserves all 3 offers without overwriting!
    assert len(store.list_products()) == 1
    offers = store.get_offers("prod-bottle")
    assert [o.price for o in offers] == [Decimal("100.00"), Decimal("105.00"), Decimal("120.00")]

    # Re-posting merged offer's SHA-256 hits Layer 1 skip_exact and adds NO 4th offer.
    replay = DedupItem(
        channel_id="ch-d",
        message_id=40,
        media_sha256=sha256_bytes(b"bottle-v2-recompressed"),
        offer_price=Decimal("999.00"),
        observed_at=t0 + timedelta(days=11),
    )
    res_replay = store.ingest(replay, now=t0 + timedelta(days=11))
    assert res_replay.decision.action == "skip_exact"
    assert res_replay.decision.exact_reason == "same_sha256"
    assert res_replay.offer is None
    assert len(store.get_offers("prod-bottle")) == 3


def test_one_layer_possible_duplicate_keeps_separate_and_reuses_cache() -> None:
    store = InMemoryProductHistoryStore()
    t0 = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)

    base = DedupItem(
        product_id="prod-lamp",
        channel_id="ch-a",
        message_id=1,
        media_sha256=sha256_bytes(b"lamp-a"),
        phash=0,
        image_embedding=[1.0, 0.0],
        text_embedding=[1.0, 0.0],
        attributes={"material": "abs"},
        cached_search_key="q:led-touch-lamp",
        offer_price=Decimal("120.00"),
        observed_at=t0,
        title="LED Touch Lamp",
    )
    store.ingest(base, now=t0)

    # Only text_cosine agrees (>= 0.92); pHash > 6 and image_cosine < 0.95.
    ambig = DedupItem(
        channel_id="ch-b",
        message_id=2,
        media_sha256=sha256_bytes(b"lamp-b"),
        phash=0xFFF,  # Hamming distance 12
        image_embedding=_vec_with_cos(0.84),
        text_embedding=_vec_with_cos(0.95),
        attributes={"material": "abs"},
        offer_price=Decimal("125.00"),
        observed_at=t0 + timedelta(days=1),
        title="Touch LED Night Lamp",
    )
    res = store.ingest(ambig, now=t0 + timedelta(days=1))
    assert res.decision.action == "possible_duplicate"
    assert res.decision.agreeing_layers == ["text_cosine"]
    assert res.decision.create_new_product is True
    assert res.decision.record_offer is True
    assert "possible_duplicate" in res.decision.flags
    assert res.decision.cached_search_key == "q:led-touch-lamp"
    assert res.product_id is not None and res.product_id != "prod-lamp"

    assert len(store.list_products()) == 2
    new_prod = store.get_product(res.product_id)
    assert new_prod is not None
    assert "possible_duplicate" in new_prod.flags
    assert new_prod.cached_search_key == "q:led-touch-lamp"
    assert len(store.get_all_offers()) == 2


# ---------------------------------------------------------------------------
# Re-evaluation rules (exact Decimal arithmetic + boundaries)
# ---------------------------------------------------------------------------


def test_should_research_again_exact_boundaries() -> None:
    now = datetime(2026, 12, 24, 9, 0, tzinfo=UTC)
    cfg = DedupConfig()

    # Never researched
    d_init = should_research_again(None, Decimal("100"), None, None, now, config=cfg)
    assert d_init.should_research is True
    assert d_init.trigger == "initial_research"

    # Owner request overrides all thresholds
    d_owner = should_research_again(
        Decimal("100.00"),
        Decimal("100.00"),
        now - timedelta(days=1),
        Decimal("10"),
        now,
        owner_requested=True,
        config=cfg,
    )
    assert d_owner.should_research is True
    assert d_owner.trigger == "owner_request"

    # Price move 9.9% (up and down) -> False
    d_99_up = should_research_again(
        Decimal("100.00"), Decimal("109.90"), now - timedelta(days=1), Decimal("80"), now, config=cfg
    )
    assert d_99_up.should_research is False
    d_99_dn = should_research_again(
        Decimal("100.00"), Decimal("90.10"), now - timedelta(days=1), Decimal("80"), now, config=cfg
    )
    assert d_99_dn.should_research is False

    # Price move 10.0% (up and down) -> True
    d_100_up = should_research_again(
        Decimal("100.00"), Decimal("110.00"), now - timedelta(days=1), Decimal("20"), now, config=cfg
    )
    assert d_100_up.should_research is True
    assert d_100_up.trigger == "price_move"
    d_100_dn = should_research_again(
        Decimal("100.00"), Decimal("90.00"), now - timedelta(days=1), Decimal("20"), now, config=cfg
    )
    assert d_100_dn.should_research is True
    assert d_100_dn.trigger == "price_move"

    # Binary float trap: 199 -> 218.90 is EXACT 10% in Decimal (0.09999999999999999 in float!).
    d_exact_trap = should_research_again(
        Decimal("199"), Decimal("218.90"), now - timedelta(days=2), Decimal("40"), now, config=cfg
    )
    assert d_exact_trap.should_research is True
    assert d_exact_trap.trigger == "price_move"

    # Passing float raises TypeError to prevent float drift.
    with pytest.raises(TypeError, match="Decimal"):
        should_research_again(100.0, Decimal("110"), now, Decimal("70"), now)  # type: ignore[arg-type]

    # Age 29d and exact 30d with score 80 -> False
    assert (
        should_research_again(
            Decimal("100"), Decimal("100"), now - timedelta(days=29), Decimal("80"), now, config=cfg
        ).should_research
        is False
    )
    assert (
        should_research_again(
            Decimal("100"), Decimal("100"), now - timedelta(days=30), Decimal("80"), now, config=cfg
        ).should_research
        is False
    )

    # Age 31d with score 59 -> False; score 60 -> True; score None -> False
    assert (
        should_research_again(
            Decimal("100"), Decimal("100"), now - timedelta(days=31), Decimal("59"), now, config=cfg
        ).should_research
        is False
    )
    d_31_60 = should_research_again(
        Decimal("100"), Decimal("100"), now - timedelta(days=31), Decimal("60"), now, config=cfg
    )
    assert d_31_60.should_research is True
    assert d_31_60.trigger == "stale_high_score"
    assert (
        should_research_again(
            Decimal("100"), Decimal("100"), now - timedelta(days=31), None, now, config=cfg
        ).should_research
        is False
    )


# ---------------------------------------------------------------------------
# Golden set (100 synthetic pairs) & calibration precision bar (>= 99%)
# ---------------------------------------------------------------------------


def test_golden_pairs_and_calibration_precision_bar(capsys: pytest.CaptureFixture[str]) -> None:
    pairs_file = default_pairs_path()
    assert pairs_file.exists(), f"Missing golden pairs file: {pairs_file}"

    pairs = load_labelled_pairs(pairs_file)
    assert len(pairs) == 100
    assert all(p.synthetic is True for p in pairs)

    report = calibrate_thresholds(pairs_file, min_precision=0.99)
    assert report.meets_precision_bar is True
    assert report.warning is None
    assert report.default_metrics.auto_merge_precision is not None
    assert report.default_metrics.auto_merge_precision >= 0.99
    assert report.default_metrics.false_merges == 0
    assert report.default_metrics.hard_negatives_blocked == report.default_metrics.hard_negative_pairs
    assert report.default_metrics.exact_skip_correct == report.default_metrics.exact_pairs
    assert report.recommended.auto_merge_precision is not None
    assert report.recommended.auto_merge_precision >= 0.99
    assert report.recommended.auto_merge_recall >= report.default_metrics.auto_merge_recall

    exit_code = calibrate_main(["--pairs", str(pairs_file), "--json"])
    assert exit_code == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["meets_precision_bar"] is True


def test_calibration_flags_below_99pct_precision(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    bad_file = tmp_path / "bad_pairs.jsonl"
    bad_rows = [
        {
            "id": "bad-1",
            "synthetic": True,
            "category": "true_dup",
            "expected_label": "duplicate",
            "item_a": {
                "product_id": "a1",
                "phash": "0" * 64,
                "image_embedding": [1.0, 0.0],
                "text_embedding": [1.0, 0.0],
            },
            "item_b": {
                "phash": "0" * 64,
                "image_embedding": [1.0, 0.0],
                "text_embedding": [1.0, 0.0],
            },
        },
        {
            "id": "bad-2",
            "synthetic": True,
            "category": "mislabelled_negative",
            "expected_label": "different",
            "item_a": {
                "product_id": "a2",
                "phash": "0" * 64,
                "image_embedding": [1.0, 0.0],
                "text_embedding": [1.0, 0.0],
            },
            "item_b": {
                "phash": "0" * 64,
                "image_embedding": [1.0, 0.0],
                "text_embedding": [1.0, 0.0],
            },
        },
    ]
    bad_file.write_text("\n".join(json.dumps(r) for r in bad_rows) + "\n", encoding="utf-8")

    exit_code = calibrate_main(["--pairs", str(bad_file), "--json"])
    assert exit_code == 1
    payload = json.loads(capsys.readouterr().out)
    assert payload["meets_precision_bar"] is False
    assert "BELOW_99PCT_PRECISION_BAR" in payload["warning"]
