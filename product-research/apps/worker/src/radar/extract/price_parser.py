"""Deterministic multilingual supplier price, MOQ, and attribute parser.

Supports English, Hinglish, Hindi Devanagari, and Gujarati script using Decimal
arithmetic and exact verbatim evidence substrings sliced from the input text.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation

_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")
_GUJARATI_DIGITS = str.maketrans("૦૧૨૩૪૫૬૭૮૯", "0123456789")

_CURRENCY_PREFIX = (
    r"(?:₹|"
    r"(?<![A-Za-z])(?:Rs\.?|INR|Rupees?)(?![A-Za-z])|"
    r"रुपये|रुपए|रुपया|रु\.?|"
    r"રૂપિયા|રૂપિયો|રૂ\.?)"
)

_CURRENCY_SUFFIX = (
    r"(?:/-|"
    r"₹|"
    r"(?<![A-Za-z])(?:Rs\.?|INR|Rupees?)(?![A-Za-z])|"
    r"रुपये|रुपए|रुपया|रु\.?|"
    r"રૂપિયા|રૂપિયો|રૂ\.?)"
)

_PRICE_KEYWORD = (
    r"(?:(?<![A-Za-z])(?:wholesale(?:\s+(?:price|rate))?|w/s(?:\s+(?:price|rate))?|"
    r"rate|price|cost|offer\s+price|landing\s+cost|net\s+rate)(?![A-Za-z])|"
    r"होलसेल(?:\s+(?:रेट|कीमत|भाव|दाम))?|कीमत|दाम|रेट|भाव|"
    r"હોલસેલ(?:\s+(?:રેટ|કિંમત|ભાવ))?|કિંમત|ભાવ|રેટ)"
)

_UNIT_TOKENS = (
    r"(?:per\s+|/\s*|each\s+|प्रति\s+|દીઠ\s*)?"
    r"(?P<unit>"
    r"pcs?|pieces?|pce|units?|sets?|box(?:es)?|packs?|pkts?|packets?|dozen|doz|dz|pairs?|kgs?|kilo|"
    r"पीस|नग|सेट|बॉक्स|पैकेट|पैक|दर्जन|जोड़ी|किलो|"
    r"નંગ|પીસ|સેટ|બોક્સ|પેકેટ|પેક|ડઝન|જોડી|કિલો"
    r")"
)

_UNIT_MAP: dict[str, str] = {
    "pc": "per_piece",
    "pcs": "per_piece",
    "piece": "per_piece",
    "pieces": "per_piece",
    "pce": "per_piece",
    "unit": "per_piece",
    "units": "per_piece",
    "पीस": "per_piece",
    "नग": "per_piece",
    "પીસ": "per_piece",
    "નંગ": "per_piece",
    "set": "per_set",
    "sets": "per_set",
    "सेट": "per_set",
    "સેટ": "per_set",
    "box": "per_box",
    "boxes": "per_box",
    "बॉक्स": "per_box",
    "બોક્સ": "per_box",
    "pack": "per_pack",
    "packs": "per_pack",
    "pkt": "per_pack",
    "pkts": "per_pack",
    "packet": "per_pack",
    "packets": "per_pack",
    "पैक": "per_pack",
    "पैकेट": "per_pack",
    "પેક": "per_pack",
    "પેકેટ": "per_pack",
    "dozen": "per_dozen",
    "doz": "per_dozen",
    "dz": "per_dozen",
    "दर्जन": "per_dozen",
    "ડઝન": "per_dozen",
    "pair": "per_pair",
    "pairs": "per_pair",
    "जोड़ी": "per_pair",
    "જોડી": "per_pair",
    "kg": "per_kg",
    "kgs": "per_kg",
    "kilo": "per_kg",
    "किलो": "per_kg",
    "કિલો": "per_kg",
}

_NUM = r"[0-9][0-9,]*(?:\.[0-9]{1,2})?"

# Patterns masked before wholesale unit-price matching (same-length spaces keep offsets exact).
_PHONE_RE = re.compile(r"(?:\+91[ \t\-]?)?[6-9][0-9]{9}(?![0-9])")
_MOV_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:min(?:imum)?\.?[ \t]*(?:order[ \t]*value|billing|bill|order)|mov)(?![A-Za-z])|"
    r"कम[ \t]*से[ \t]*कम[ \t]*ऑर्डर|न्यूनतम[ \t]*ऑर्डर|"
    r"ઓછામાં[ \t]*ઓછો[ \t]*ઓર્ડર|ન્યૂનતમ[ \t]*ઓર્ડર)"
    r"[ \t]*(?:[:=\-]|of|is)?[ \t]*"
    + _CURRENCY_PREFIX
    + r"[ \t]*"
    + _NUM
    + r"(?:[ \t]*/-)?",
    re.IGNORECASE,
)
_SHIPPING_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:shipping|delivery|courier|freight|transport|packaging|packing|postal)"
    r"(?:[ \t]+(?:charges?|cost|extra|fee|fees))?(?![A-Za-z])|"
    r"शिपिंग(?:[ \t]*चार्ज)?|डिलीवरी(?:[ \t]*चार्ज)?|कोरियर|"
    r"શિપિંગ(?:[ \t]*ચાર્જ)?|ડિલિવરી(?:[ \t]*ચાર્જ)?|કુરિયર)"
    r"[ \t]*(?:[:=\-+]|extra|approx)?[ \t]*"
    + _CURRENCY_PREFIX
    + r"?[ \t]*"
    + _NUM
    + r"[ \t]*(?:/-|(?<![A-Za-z])(?:Rs\.?|INR)(?![A-Za-z])|₹|रुपये|रु\.?|રૂ\.?|રૂપિયા)?",
    re.IGNORECASE,
)
_SHIPPING_POST_RE = re.compile(
    r"(?:\+[ \t]*)?"
    + _CURRENCY_PREFIX
    + r"[ \t]*"
    + _NUM
    + r"[ \t]*(?:/-)?[ \t]*(?:extra[ \t]+)?(?:for[ \t]+)?(?:shipping|delivery|courier|freight|packing|gst|tax)",
    re.IGNORECASE,
)
_DISCOUNT_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:save|discount|off|flat[ \t]+off)(?![A-Za-z]))[ \t]*(?:of|up[ \t]*to|[:=\-])?[ \t]*"
    + _CURRENCY_PREFIX
    + r"[ \t]*"
    + _NUM,
    re.IGNORECASE,
)
_MRP_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:m\.?r\.?p\.?|retail(?:[ \t]+price)?|market(?:[ \t]+price)?|"
    r"amazon(?:[ \t]+price)?|selling(?:[ \t]+price)?|online(?:[ \t]+price)?)(?![A-Za-z])|"
    r"एम\.?आर\.?पी\.?|बाजार[ \t]*भाव|रिटेल(?:[ \t]*कीमत|[ \t]*भाव)?|"
    r"એમ\.?આર\.?પી\.?|બજાર[ \t]*ભાવ|રિટેલ(?:[ \t]*કિંમત|[ \t]*ભાવ)?)"
    r"[ \t]*(?:[:=\-]|is|hai|है|છે)?[ \t]*"
    + _CURRENCY_PREFIX
    + r"?[ \t]*(?P<num>"
    + _NUM
    + r")[ \t]*(?:/-|रुपये|रु\.?|રૂ\.?|રૂપિયા)?",
    re.IGNORECASE,
)

# Range detection (e.g., Rs 85-95/pc, ₹120 to ₹140, ₹85 से ₹95, ₹85 થી ₹95)
_PRICE_RANGE_RE = re.compile(
    r"(?:"
    + _CURRENCY_PREFIX
    + r"[ \t]*(?P<low1>"
    + _NUM
    + r")[ \t]*(?:/-)?[ \t]*(?:[-\u2013\u2014]|to|से|થી)[ \t]*(?:"
    + _CURRENCY_PREFIX
    + r"[ \t]*)?(?P<high1>"
    + _NUM
    + r")[ \t]*(?:/-)?"
    + r"|"
    + _PRICE_KEYWORD
    + r"[ \t]*(?:[:=\-@]|is|hai|है|છે)?[ \t]*(?:"
    + _CURRENCY_PREFIX
    + r"[ \t]*)?(?P<low2>"
    + _NUM
    + r")[ \t]*(?:/-)?[ \t]*(?:[-\u2013\u2014]|to|से|થી)[ \t]*(?:"
    + _CURRENCY_PREFIX
    + r"[ \t]*)?(?P<high2>"
    + _NUM
    + r")[ \t]*(?:/-)?"
    + r"|"
    + r"(?<![0-9.])(?P<low3>"
    + _NUM
    + r")[ \t]*(?:[-\u2013\u2014]|to)[ \t]*(?P<high3>"
    + _NUM
    + r")[ \t]*/-"
    + r")(?:"
    + r"[ \t]*"
    + _UNIT_TOKENS
    + r")?",
    re.IGNORECASE,
)

# Wholesale unit price patterns
_PREFIX_CURRENCY_PRICE_RE = re.compile(
    _CURRENCY_PREFIX
    + r"[ \t]*(?P<num>"
    + _NUM
    + r")(?:[ \t]*/-)?(?:[ \t]*(?:only|मात्र|ફક્ત))?(?:[ \t]*"
    + _UNIT_TOKENS
    + r"(?:[ \t]+દીઠ|[ \t]+का)?)?",
    re.IGNORECASE,
)

_SUFFIX_CURRENCY_PRICE_RE = re.compile(
    r"(?<![0-9A-Za-z.])(?P<num>"
    + _NUM
    + r")[ \t]*"
    + _CURRENCY_SUFFIX
    + r"(?:[ \t]*(?:only|मात्र|ફક્ત))?(?:[ \t]*"
    + _UNIT_TOKENS
    + r"(?:[ \t]+દીઠ|[ \t]+का)?)?",
    re.IGNORECASE,
)

_KEYWORD_PRICE_RE = re.compile(
    _PRICE_KEYWORD
    + r"[ \t]*(?:[:=\-@]|is|hai|chhe|है|છે)[ \t]*(?P<num>"
    + _NUM
    + r")(?![0-9%])(?:[ \t]*(?:only|मात्र|ફક્ત))?(?:[ \t]*(?:per[ \t]+|/[ \t]*|each[ \t]+|प्रति[ \t]+|દીઠ[ \t]*)?(?P<unit>"
    r"pcs?|pieces?|pce|units?|sets?|box(?:es)?|packs?|pkts?|packets?|dozen|doz|dz|pairs?|kgs?|kilo|"
    r"पीस|नग|सेट|बॉक्स|पैकेट|पैक|दर्जन|जोड़ी|किलो|"
    r"નંગ|પીસ|સેટ|બોક્સ|પેકેટ|પેક|ડઝન|જોડી|કિલો"
    r"))?",
    re.IGNORECASE,
)

_KEYWORD_SPACE_PRICE_RE = re.compile(
    _PRICE_KEYWORD
    + r"[ \t]+(?P<num>"
    + _NUM
    + r")(?:[ \t]*(?:only|मात्र|ફક્ત))?[ \t]*(?:per[ \t]+|/[ \t]*|each[ \t]+|प्रति[ \t]+|દીઠ[ \t]*)(?P<unit>"
    r"pcs?|pieces?|pce|units?|sets?|box(?:es)?|packs?|pkts?|packets?|dozen|doz|dz|pairs?|kgs?|kilo|"
    r"पीस|नग|सेट|बॉक्स|पैकेट|पैक|दर्जन|जोड़ी|किलो|"
    r"નંગ|પીસ|સેટ|બોક્સ|પેકેટ|પેક|ડઝન|જોડી|કિલો"
    r")",
    re.IGNORECASE,
)

_MOQ_PREFIX_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:moq|min(?:imum)?\.?[ \t]*(?:order[ \t]*(?:qty|quantity)?|qty|quantity)|at[ \t]+least)(?![A-Za-z])|"
    r"कम[ \t]*से[ \t]*कम(?:[ \t]*ऑर्डर)?|न्यूनतम(?:[ \t]*(?:ऑर्डर|मात्रा|खरीद))?|मिनिमम(?:[ \t]*ऑर्डर)?|"
    r"ઓછામાં[ \t]*ઓછા?(?:[ \t]*ઓર્ડર)?|ન્યૂનતમ(?:[ \t]*(?:ઓર્ડર|જથ્થો))?|મિનિમમ(?:[ \t]*ઓર્ડર)?)"
    r"[ \t]*(?:[:=\-]|is|hai|है|છે)?[ \t]*(?P<num>[0-9][0-9,]*)(?![0-9.])"
    r"(?:[ \t]*(?:pcs?|pieces?|sets?|box(?:es)?|packs?|pkts?|dozen|doz|dz|units?|"
    r"नग|पीस|सेट|दर्जन|बॉक्स|पैक|નંગ|પીસ|સેટ|ડઝન|બોક્સ|પેક))?",
    re.IGNORECASE,
)

_MOQ_POSTFIX_RE = re.compile(
    r"(?<![0-9.])(?P<num>[0-9][0-9,]*)[ \t]*"
    r"(?:pcs?|pieces?|sets?|box(?:es)?|packs?|pkts?|dozen|doz|dz|units?|"
    r"नग|पीस|सेट|दर्जन|बॉक्स|पैक|નંગ|પીસ|સેટ|ડઝન|બોક્સ|પેક)[ \t]+"
    r"(?:moq|min(?:imum)?(?:[ \t]*order)?)(?![A-Za-z])",
    re.IGNORECASE,
)

_PACK_QTY_RE = re.compile(
    r"(?:(?<![A-Za-z])(?:pack|set|box|combo)\s+of\s+(?P<n1>[0-9]{1,4})(?![0-9])|"
    r"(?<![0-9])(?P<n2>[0-9]{1,4})\s*(?:pcs?|pieces?|નંગ|पीस|नग)\s*(?:pack|set|box|पैक|सेट|पैकेट|પેક|સેટ)|"
    r"(?<![0-9])(?P<n3>[0-9]{1,4})\s*(?:का\s*(?:पैक|सेट|कॉम्बो)|નંગનો\s*(?:સેટ|પેક|કોમ્બો)))",
    re.IGNORECASE,
)

_WEIGHT_G_RE = re.compile(
    r"(?<![0-9.])(?P<num>[0-9]{1,5})\s*(?:gm|gms|gram|grams|g)(?![A-Za-z])",
    re.IGNORECASE,
)

_SIZE_RE = re.compile(
    r"(?<![0-9A-Za-z])(?:"
    r"[0-9]+(?:\.[0-9]+)?\s*[x\u00d7]\s*[0-9]+(?:\.[0-9]+)?(?:\s*[x\u00d7]\s*[0-9]+(?:\.[0-9]+)?)?\s*(?:cm|mm|inch|in|ft|m)\b|"
    r"[0-9]+(?:\.[0-9]+)?\s*(?:ml|ltr|litre|liter|l|cm|mm|inch|inches|ft)\b|"
    r"(?:free\s*size|xxxl|xxl|xl|xs|small|medium|large)"
    r")(?![A-Za-z])",
    re.IGNORECASE,
)

_MATERIALS: tuple[str, ...] = (
    "stainless steel",
    "borosilicate glass",
    "microfiber",
    "aluminium",
    "aluminum",
    "silicone",
    "bamboo",
    "ceramic",
    "melamine",
    "acrylic",
    "wooden",
    "cotton",
    "copper",
    "brass",
    "steel",
    "glass",
    "plastic",
    "leather",
    "marble",
    "jute",
    "wood",
    "iron",
    "linen",
    "velvet",
    "canvas",
    "स्टील",
    "तांबा",
    "पीतल",
    "कॉटन",
    "लकड़ी",
    "कांच",
    "प्लास्टिक",
    "सिलिकॉन",
    "સ્ટીલ",
    "તાંબુ",
    "પિત્તળ",
    "કોટન",
    "લાકડું",
    "કાચ",
    "પ્લાસ્ટિક",
    "સિલિકોન",
)


@dataclass(frozen=True)
class ParsedPriceCandidate:
    """A single price match with exact verbatim evidence."""

    value: Decimal
    unit: str
    evidence: str
    start: int
    end: int
    is_mrp: bool = False
    is_range: bool = False


@dataclass(frozen=True)
class ParsedMOQ:
    """An extracted minimum order quantity with exact verbatim evidence."""

    value: int
    evidence: str
    start: int
    end: int


@dataclass(frozen=True)
class ParsedAttribute:
    """A deterministic attribute match with exact verbatim evidence."""

    value: str | int
    evidence: str


@dataclass
class PriceParseResult:
    """Aggregate result of deterministic multilingual supplier text parsing."""

    selected_price: ParsedPriceCandidate | None = None
    candidates: list[ParsedPriceCandidate] = field(default_factory=list)
    mrp_candidates: list[ParsedPriceCandidate] = field(default_factory=list)
    range_evidence: list[str] = field(default_factory=list)
    has_conflict: bool = False
    conflict_reason: str | None = None
    moq: ParsedMOQ | None = None
    material: ParsedAttribute | None = None
    size: ParsedAttribute | None = None
    pack_qty: ParsedAttribute | None = None
    weight_g: ParsedAttribute | None = None


def normalize_digits_keep_length(text: str) -> str:
    """Convert Devanagari and Gujarati digits to ASCII 0-9 without shifting character indices."""
    return text.translate(_DEVANAGARI_DIGITS).translate(_GUJARATI_DIGITS)


def _to_decimal(num_str: str) -> Decimal | None:
    cleaned = num_str.replace(",", "").strip()
    if not cleaned:
        return None
    try:
        value = Decimal(cleaned)
    except InvalidOperation:
        return None
    if value <= 0:
        return None
    return value


def _normalize_unit(raw_unit: str | None) -> str:
    if not raw_unit:
        return "unknown"
    key = raw_unit.strip().lower()
    return _UNIT_MAP.get(key, "unknown")


def _mask_span(chars: list[str], start: int, end: int) -> None:
    for idx in range(max(0, start), min(len(chars), end)):
        if chars[idx] != "\n":
            chars[idx] = " "


def _overlaps(span: tuple[int, int], existing: list[ParsedPriceCandidate]) -> bool:
    s1, e1 = span
    return any(not (e1 <= c.start or s1 >= c.end) for c in existing)


def _has_adjacent_unit_suffix(norm_text: str, end: int) -> bool:
    """Return True if a non-price unit like ml/gm/cm/% immediately follows a keyword match."""
    tail = norm_text[end : end + 10].lstrip()
    return bool(re.match(r"^(?:%|ml|ltr|litre|liter|gm|gms|grams?|cm|mm|inch|inches|ft|days?|hrs?|hours?|stars?)\b", tail, re.IGNORECASE))


def _is_currency_prefixed_number(norm_text: str, num_start: int) -> bool:
    prefix = norm_text[max(0, num_start - 10) : num_start]
    return bool(re.search(_CURRENCY_PREFIX + r"\s*$", prefix, re.IGNORECASE))


def _dedupe_overlapping_candidates(candidates: list[ParsedPriceCandidate]) -> list[ParsedPriceCandidate]:
    """Keep the longest match whenever two patterns overlap the same text region."""
    ordered = sorted(
        candidates,
        key=lambda c: (-(c.end - c.start), 0 if c.unit != "unknown" else 1, c.start),
    )
    kept: list[ParsedPriceCandidate] = []
    for cand in ordered:
        if not _overlaps((cand.start, cand.end), kept):
            kept.append(cand)
    kept.sort(key=lambda c: c.start)
    return kept


def parse_supplier_text(text: str | None) -> PriceParseResult:
    """Parse prices, conflicts, MOQ, and simple attributes from supplier text/OCR."""
    if not text or not text.strip():
        return PriceParseResult()

    norm_full = normalize_digits_keep_length(text)
    masked = list(norm_full)
    result = PriceParseResult()

    # 1. Capture MRP values separately so they never conflict with wholesale prices.
    for match in _MRP_RE.finditer(norm_full):
        val = _to_decimal(match.group("num"))
        if val is not None:
            result.mrp_candidates.append(
                ParsedPriceCandidate(
                    value=val,
                    unit="mrp",
                    evidence=text[match.start() : match.end()].strip(),
                    start=match.start(),
                    end=match.end(),
                    is_mrp=True,
                )
            )
        _mask_span(masked, match.start(), match.end())

    # 2. Mask phone numbers, MOV, shipping/delivery/GST, and discount mentions.
    for pattern in (_PHONE_RE, _MOV_RE, _SHIPPING_RE, _SHIPPING_POST_RE, _DISCOUNT_RE):
        for match in pattern.finditer("".join(masked)):
            _mask_span(masked, match.start(), match.end())

    work = "".join(masked)

    # 3. Detect price ranges (always held as unclear_price when low != high).
    for match in _PRICE_RANGE_RE.finditer(work):
        low_raw = match.group("low1") or match.group("low2") or match.group("low3")
        high_raw = match.group("high1") or match.group("high2") or match.group("high3")
        low_val = _to_decimal(low_raw or "")
        high_val = _to_decimal(high_raw or "")
        if low_val is not None and high_val is not None:
            evidence = text[match.start() : match.end()].strip()
            if low_val != high_val:
                result.range_evidence.append(evidence)
                result.has_conflict = True
                result.conflict_reason = "unclear_price"
                result.candidates.append(
                    ParsedPriceCandidate(
                        value=low_val,
                        unit=_normalize_unit(match.group("unit")),
                        evidence=evidence,
                        start=match.start(),
                        end=match.end(),
                        is_range=True,
                    )
                )
            else:
                result.candidates.append(
                    ParsedPriceCandidate(
                        value=low_val,
                        unit=_normalize_unit(match.group("unit")),
                        evidence=evidence,
                        start=match.start(),
                        end=match.end(),
                    )
                )
            _mask_span(masked, match.start(), match.end())

    work = "".join(masked)

    # 4. Extract wholesale price candidates.
    raw_candidates: list[ParsedPriceCandidate] = []
    for pattern, check_unit_tail in (
        (_PREFIX_CURRENCY_PRICE_RE, False),
        (_SUFFIX_CURRENCY_PRICE_RE, False),
        (_KEYWORD_SPACE_PRICE_RE, False),
        (_KEYWORD_PRICE_RE, True),
    ):
        for match in pattern.finditer(work):
            val = _to_decimal(match.group("num"))
            if val is None:
                continue
            if check_unit_tail and _has_adjacent_unit_suffix(norm_full, match.end("num")):
                continue
            # Guard against matching a standalone 10-digit phone or unrealistic year/model code.
            if val >= Decimal("1000000"):
                continue
            raw_unit = match.groupdict().get("unit")
            ev = text[match.start() : match.end()].strip()
            # Keep span indices aligned with stripped substring when possible.
            raw_candidates.append(
                ParsedPriceCandidate(
                    value=val,
                    unit=_normalize_unit(raw_unit),
                    evidence=ev,
                    start=match.start(),
                    end=match.end(),
                )
            )

    deduped = _dedupe_overlapping_candidates(raw_candidates)
    result.candidates.extend(deduped)

    non_range = [c for c in result.candidates if not c.is_range and not c.is_mrp]
    distinct_values = {c.value.normalize() for c in non_range}

    if result.range_evidence or len(distinct_values) > 1:
        result.has_conflict = True
        result.conflict_reason = "unclear_price"
        result.selected_price = None
    elif non_range:
        # Prefer the candidate carrying an explicit unit (and longer verbatim context).
        best = sorted(
            non_range,
            key=lambda c: (0 if c.unit != "unknown" else 1, -len(c.evidence), c.start),
        )[0]
        result.selected_price = best

    # 5. Parse MOQ quantity (never confusing currency MOV amounts with piece qty).
    for pattern in (_MOQ_PREFIX_RE, _MOQ_POSTFIX_RE):
        for match in pattern.finditer(norm_full):
            num_start = match.start("num")
            if _is_currency_prefixed_number(norm_full, num_start):
                continue
            num_str = match.group("num").replace(",", "")
            if not num_str.isdigit():
                continue
            val = int(num_str)
            if 1 <= val <= 100000:
                result.moq = ParsedMOQ(
                    value=val,
                    evidence=text[match.start() : match.end()].strip(),
                    start=match.start(),
                    end=match.end(),
                )
                break
        if result.moq is not None:
            break

    # 6. Deterministic lightweight attributes (pack_qty, weight_g, size, material).
    pack_match = _PACK_QTY_RE.search(norm_full)
    if pack_match:
        pnum = pack_match.group("n1") or pack_match.group("n2") or pack_match.group("n3")
        if pnum and pnum.isdigit() and int(pnum) > 0:
            result.pack_qty = ParsedAttribute(
                value=int(pnum),
                evidence=text[pack_match.start() : pack_match.end()].strip(),
            )

    weight_match = _WEIGHT_G_RE.search(norm_full)
    if weight_match:
        wnum = weight_match.group("num")
        if wnum.isdigit() and int(wnum) > 0:
            result.weight_g = ParsedAttribute(
                value=int(wnum),
                evidence=text[weight_match.start() : weight_match.end()].strip(),
            )

    size_match = _SIZE_RE.search(norm_full)
    if size_match:
        ev = text[size_match.start() : size_match.end()].strip()
        result.size = ParsedAttribute(value=ev, evidence=ev)

    lowered = text.casefold()
    for material in _MATERIALS:
        idx = lowered.find(material.casefold())
        if idx != -1:
            # Ensure ASCII material keywords match whole words to avoid e.g. "iron" inside "environment".
            if material.isascii():
                before_ok = idx == 0 or not lowered[idx - 1].isalpha()
                after_idx = idx + len(material)
                after_ok = after_idx >= len(lowered) or not lowered[after_idx].isalpha()
                if not (before_ok and after_ok):
                    continue
            ev = text[idx : idx + len(material)]
            result.material = ParsedAttribute(value=ev, evidence=ev)
            break

    return result
