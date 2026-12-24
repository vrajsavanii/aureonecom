"""Phase 4 deduplication decision engine, re-evaluation rules, and history store."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from radar.dedup.fingerprints import (
    DEFAULT_IMG_COSINE_MIN,
    DEFAULT_PHASH_MAX_DIST,
    DEFAULT_TXT_COSINE_MIN,
    cosine_similarity,
    detect_attribute_conflict,
    message_key,
    phash_hamming_distance,
)

DedupAction = Literal["skip_exact", "merge", "possible_duplicate", "new"]
ExactReason = Literal["same_message", "same_sha256"]
ReevalTrigger = Literal["initial_research", "owner_request", "price_move", "stale_high_score", "none"]


def _to_decimal(value: Decimal | int | str | None, field_name: str) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise TypeError(f"{field_name} cannot be a bool")
    if isinstance(value, float):
        raise TypeError(f"{field_name} must be Decimal, not float")
    if isinstance(value, Decimal):
        return value
    return Decimal(value)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


class DedupConfig(BaseModel):
    """Configurable thresholds for 4-layer deduplication and re-evaluation."""

    model_config = ConfigDict(frozen=True)

    phash_max_dist: int = Field(default=DEFAULT_PHASH_MAX_DIST, ge=0, le=64)
    img_cosine_min: float = Field(default=DEFAULT_IMG_COSINE_MIN, ge=-1.0, le=1.0)
    txt_cosine_min: float = Field(default=DEFAULT_TXT_COSINE_MIN, ge=-1.0, le=1.0)
    price_move_pct: Decimal = Field(default=Decimal("0.10"), ge=Decimal("0"))
    reeval_days: int = Field(default=30, ge=0)
    reeval_min_score: Decimal = Field(default=Decimal("60"), ge=Decimal("0"), le=Decimal("100"))


class DedupItem(BaseModel):
    """Normalized product/post snapshot evaluated by the dedup engine."""

    model_config = ConfigDict(frozen=True)

    product_id: str | None = None
    channel_id: str | int | None = None
    message_id: int | None = None
    media_sha256: str | None = None
    phash: int | str | None = None
    image_embedding: list[float] | None = None
    text_embedding: list[float] | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    cached_search_key: str | None = None
    offer_price: Decimal | None = None
    unit: str | None = None
    moq: int | None = None
    extraction: dict[str, Any] = Field(default_factory=dict)
    observed_at: datetime | None = None
    title: str | None = None


class DedupDecision(BaseModel):
    """Decision output produced by ``evaluate_duplicate``."""

    model_config = ConfigDict(frozen=True)

    action: DedupAction
    matched_product_id: str | None = None
    exact_reason: ExactReason | None = None
    agreeing_layers: list[str] = Field(default_factory=list)
    layer_count: int = 0
    phash_distance: int | None = None
    image_cosine: float | None = None
    text_cosine: float | None = None
    conflicts: list[str] = Field(default_factory=list)
    flags: list[str] = Field(default_factory=list)
    cached_search_key: str | None = None
    record_offer: bool = True
    create_new_product: bool = True
    reason: str


class ReevalDecision(BaseModel):
    """Decision output produced by ``should_research_again``."""

    model_config = ConfigDict(frozen=True)

    should_research: bool
    trigger: ReevalTrigger
    price_move_ratio: Decimal | None = None
    age_days: Decimal | None = None
    reason: str


class StoredProduct(BaseModel):
    """In-memory representation of a ``products`` row."""

    model_config = ConfigDict(frozen=True)

    product_id: str
    title: str
    attributes: dict[str, Any] = Field(default_factory=dict)
    text_embedding: list[float] | None = None
    status: str = "new"
    cached_search_key: str | None = None
    flags: tuple[str, ...] = ()
    created_at: datetime


class StoredOffer(BaseModel):
    """Permanent immutable offer observation (mirrors ``offers`` history)."""

    model_config = ConfigDict(frozen=True)

    offer_id: str
    product_id: str
    message_ref: str | None = None
    channel_id: str | None = None
    message_id: int | None = None
    media_sha256: str | None = None
    phash: int | str | None = None
    image_embedding: list[float] | None = None
    text_embedding: list[float] | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    cached_search_key: str | None = None
    price: Decimal | None = None
    unit: str | None = None
    moq: int | None = None
    extraction: dict[str, Any] = Field(default_factory=dict)
    observed_at: datetime
    dedup_action: DedupAction
    matched_existing_product_id: str | None = None


class StoredResearchRun(BaseModel):
    """In-memory representation of a ``research_runs`` record."""

    model_config = ConfigDict(frozen=True)

    run_id: str
    product_id: str
    trigger: str
    status: str
    scoring_version: str
    score: Decimal | None = None
    created_at: datetime


class IngestResult(BaseModel):
    """Outcome of ingesting one candidate into ``InMemoryProductHistoryStore``."""

    model_config = ConfigDict(frozen=True)

    decision: DedupDecision
    product_id: str | None
    offer: StoredOffer | None
    reeval: ReevalDecision | None


def _norm_sha(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip().lower()
    return cleaned or None


def _evaluate_pair_layers(
    candidate: DedupItem,
    existing: DedupItem,
    config: DedupConfig,
) -> tuple[int | None, float | None, float | None, list[str], list[str]]:
    phash_dist: int | None = None
    agreeing: list[str] = []

    if candidate.phash is not None and existing.phash is not None:
        phash_dist = phash_hamming_distance(candidate.phash, existing.phash)
        if phash_dist <= config.phash_max_dist:
            agreeing.append("phash")

    img_cos = cosine_similarity(candidate.image_embedding, existing.image_embedding)
    if img_cos is not None and img_cos >= config.img_cosine_min:
        agreeing.append("image_cosine")

    txt_cos = cosine_similarity(candidate.text_embedding, existing.text_embedding)
    if txt_cos is not None and txt_cos >= config.txt_cosine_min:
        agreeing.append("text_cosine")

    conflicts = detect_attribute_conflict(candidate.attributes, existing.attributes)
    return (phash_dist, img_cos, txt_cos, agreeing, conflicts)


def _pair_rank_key(
    agreeing_count: int,
    phash_dist: int | None,
    img_cos: float | None,
    txt_cos: float | None,
    has_cache: bool,
) -> tuple[int, int, float, float, float]:
    phash_score = float(64 - phash_dist) / 64.0 if phash_dist is not None else -1.0
    return (
        agreeing_count,
        1 if has_cache else 0,
        img_cos if img_cos is not None else -1.0,
        txt_cos if txt_cos is not None else -1.0,
        phash_score,
    )


def evaluate_duplicate(
    candidate: DedupItem,
    existing_items: Sequence[DedupItem],
    config: DedupConfig | None = None,
) -> DedupDecision:
    """Evaluate a candidate against existing items using the 4-layer dedup policy."""
    cfg = config or DedupConfig()

    cand_msg_key = None
    if candidate.channel_id is not None and candidate.message_id is not None:
        cand_msg_key = message_key(candidate.channel_id, candidate.message_id)
    cand_sha = _norm_sha(candidate.media_sha256)

    # Layer 1a: Exact (channel_id, message_id) match.
    if cand_msg_key is not None:
        for existing in existing_items:
            if existing.channel_id is None or existing.message_id is None:
                continue
            if message_key(existing.channel_id, existing.message_id) == cand_msg_key:
                return DedupDecision(
                    action="skip_exact",
                    matched_product_id=existing.product_id,
                    exact_reason="same_message",
                    record_offer=False,
                    create_new_product=False,
                    reason=(
                        f"Layer 1 exact message match ({cand_msg_key[0]}, {cand_msg_key[1]})"
                    ),
                )

    # Layer 1b: Exact media SHA-256 match.
    if cand_sha is not None:
        for existing in existing_items:
            if _norm_sha(existing.media_sha256) == cand_sha:
                return DedupDecision(
                    action="skip_exact",
                    matched_product_id=existing.product_id,
                    exact_reason="same_sha256",
                    record_offer=False,
                    create_new_product=False,
                    reason=f"Layer 1 exact media SHA-256 match ({cand_sha[:12]}...)",
                )

    # Layers 2-4 with mandatory attribute-conflict blocking.
    best_merge: tuple[tuple[int, int, float, float, float], DedupDecision] | None = None
    best_possible: tuple[tuple[int, int, float, float, float], DedupDecision] | None = None
    best_blocked: tuple[tuple[int, int, float, float, float], DedupDecision] | None = None

    for existing in existing_items:
        phash_dist, img_cos, txt_cos, agreeing, conflicts = _evaluate_pair_layers(
            candidate, existing, cfg
        )
        rank = _pair_rank_key(
            len(agreeing),
            phash_dist,
            img_cos,
            txt_cos,
            bool(existing.cached_search_key),
        )

        if conflicts:
            if agreeing:
                blocked_decision = DedupDecision(
                    action="new",
                    matched_product_id=None,
                    agreeing_layers=agreeing,
                    layer_count=len(agreeing),
                    phash_distance=phash_dist,
                    image_cosine=img_cos,
                    text_cosine=txt_cos,
                    conflicts=conflicts,
                    flags=["attribute_conflict"],
                    record_offer=True,
                    create_new_product=True,
                    reason=(
                        f"Attribute conflict blocked match with product "
                        f"{existing.product_id}: {'; '.join(conflicts)}"
                    ),
                )
                if best_blocked is None or rank > best_blocked[0]:
                    best_blocked = (rank, blocked_decision)
            continue

        if len(agreeing) >= 2:
            merge_decision = DedupDecision(
                action="merge",
                matched_product_id=existing.product_id,
                agreeing_layers=agreeing,
                layer_count=len(agreeing),
                phash_distance=phash_dist,
                image_cosine=img_cos,
                text_cosine=txt_cos,
                cached_search_key=existing.cached_search_key,
                record_offer=True,
                create_new_product=False,
                reason=(
                    f"{len(agreeing)} layers agreed ({', '.join(agreeing)}); "
                    f"auto-merging into {existing.product_id}"
                ),
            )
            if best_merge is None or rank > best_merge[0]:
                best_merge = (rank, merge_decision)
        elif len(agreeing) == 1:
            possible_decision = DedupDecision(
                action="possible_duplicate",
                matched_product_id=existing.product_id,
                agreeing_layers=agreeing,
                layer_count=1,
                phash_distance=phash_dist,
                image_cosine=img_cos,
                text_cosine=txt_cos,
                flags=["possible_duplicate"],
                cached_search_key=existing.cached_search_key,
                record_offer=True,
                create_new_product=True,
                reason=(
                    f"Only 1 layer agreed ({agreeing[0]}); keeping separate product "
                    f"and flagging possible_duplicate"
                ),
            )
            if best_possible is None or rank > best_possible[0]:
                best_possible = (rank, possible_decision)

    if best_merge is not None:
        return best_merge[1]
    if best_possible is not None:
        return best_possible[1]
    if best_blocked is not None:
        return best_blocked[1]

    return DedupDecision(
        action="new",
        record_offer=True,
        create_new_product=True,
        reason="No duplicate layers agreed",
    )


def should_research_again(
    last_offer_price: Decimal | None,
    new_offer_price: Decimal | None,
    last_research_at: datetime | None,
    last_score: Decimal | None,
    now: datetime,
    owner_requested: bool = False,
    config: DedupConfig | None = None,
) -> ReevalDecision:
    """Decide whether a product requires a fresh Amazon research run.

    Uses exact ``Decimal`` arithmetic for all price-movement comparisons.
    """
    cfg = config or DedupConfig()
    last_price = _to_decimal(last_offer_price, "last_offer_price")
    new_price = _to_decimal(new_offer_price, "new_offer_price")
    score = _to_decimal(last_score, "last_score")
    now_utc = _ensure_utc(now)

    price_move_ratio: Decimal | None = None
    if last_price is not None and new_price is not None and last_price > Decimal("0"):
        price_move_ratio = abs(new_price - last_price) / last_price

    age_days: Decimal | None = None
    age_delta: timedelta | None = None
    if last_research_at is not None:
        age_delta = now_utc - _ensure_utc(last_research_at)
        age_days = Decimal(str(age_delta.total_seconds())) / Decimal("86400")

    if owner_requested:
        return ReevalDecision(
            should_research=True,
            trigger="owner_request",
            price_move_ratio=price_move_ratio,
            age_days=age_days,
            reason="Owner explicitly requested re-research",
        )

    if last_research_at is None:
        return ReevalDecision(
            should_research=True,
            trigger="initial_research",
            price_move_ratio=price_move_ratio,
            age_days=age_days,
            reason="Product has never been researched",
        )

    # Exact cross-multiplication avoids repeating-decimal rounding drift.
    if (
        last_price is not None
        and new_price is not None
        and last_price > Decimal("0")
        and abs(new_price - last_price) >= last_price * cfg.price_move_pct
    ):
        pct_str = format((price_move_ratio * Decimal("100")).quantize(Decimal("0.01")), "f")
        return ReevalDecision(
            should_research=True,
            trigger="price_move",
            price_move_ratio=price_move_ratio,
            age_days=age_days,
            reason=(
                f"Supplier cost moved {pct_str}% (>= "
                f"{format(cfg.price_move_pct * Decimal('100'), 'f')}%)"
            ),
        )

    if (
        age_delta is not None
        and age_delta > timedelta(days=cfg.reeval_days)
        and score is not None
        and score >= cfg.reeval_min_score
    ):
        return ReevalDecision(
            should_research=True,
            trigger="stale_high_score",
            price_move_ratio=price_move_ratio,
            age_days=age_days,
            reason=(
                f"Last research is older than {cfg.reeval_days} days and "
                f"last score {score} >= {cfg.reeval_min_score}"
            ),
        )

    return ReevalDecision(
        should_research=False,
        trigger="none",
        price_move_ratio=price_move_ratio,
        age_days=age_days,
        reason="Re-evaluation conditions not met",
    )


class InMemoryProductHistoryStore:
    """Offline store preserving permanent offer history across merges and duplicates."""

    def __init__(self) -> None:
        self._products: dict[str, StoredProduct] = {}
        self._offers: list[StoredOffer] = []
        self._research_runs: list[StoredResearchRun] = []

    def existing_items(self) -> list[DedupItem]:
        """Return snapshots for all previously stored offers/messages."""
        items: list[DedupItem] = []
        for offer in self._offers:
            product = self._products.get(offer.product_id)
            items.append(
                DedupItem(
                    product_id=offer.product_id,
                    channel_id=offer.channel_id,
                    message_id=offer.message_id,
                    media_sha256=offer.media_sha256,
                    phash=offer.phash,
                    image_embedding=offer.image_embedding,
                    text_embedding=offer.text_embedding,
                    attributes=dict(offer.attributes or (product.attributes if product else {})),
                    cached_search_key=offer.cached_search_key
                    or (product.cached_search_key if product else None),
                    offer_price=offer.price,
                    unit=offer.unit,
                    moq=offer.moq,
                    extraction=dict(offer.extraction),
                    observed_at=offer.observed_at,
                    title=product.title if product else None,
                )
            )
        return items

    def _latest_offer_for(self, product_id: str) -> StoredOffer | None:
        for offer in reversed(self._offers):
            if offer.product_id == product_id:
                return offer
        return None

    def _latest_research_for(self, product_id: str) -> StoredResearchRun | None:
        for run in reversed(self._research_runs):
            if run.product_id == product_id:
                return run
        return None

    def ingest(
        self,
        candidate: DedupItem,
        *,
        now: datetime | None = None,
        owner_requested: bool = False,
        config: DedupConfig | None = None,
    ) -> IngestResult:
        """Deduplicate candidate, preserve permanent offer history, and check re-evaluation."""
        cfg = config or DedupConfig()
        observed_at = _ensure_utc(candidate.observed_at or now or datetime.now(UTC))
        decision_now = _ensure_utc(now or observed_at)

        decision = evaluate_duplicate(candidate, self.existing_items(), config=cfg)

        if decision.action == "skip_exact":
            return IngestResult(
                decision=decision,
                product_id=decision.matched_product_id,
                offer=None,
                reeval=None,
            )

        msg_ref: str | None = None
        norm_channel: str | None = None
        if candidate.channel_id is not None and candidate.message_id is not None:
            norm_channel, norm_msg_id = message_key(candidate.channel_id, candidate.message_id)
            msg_ref = f"{norm_channel}:{norm_msg_id}"
        elif candidate.channel_id is not None:
            norm_channel = str(candidate.channel_id).strip()

        if decision.action == "merge" and decision.matched_product_id is not None:
            product_id = decision.matched_product_id
            prev_offer = self._latest_offer_for(product_id)
            prev_run = self._latest_research_for(product_id)
            reeval = should_research_again(
                last_offer_price=prev_offer.price if prev_offer else None,
                new_offer_price=candidate.offer_price,
                last_research_at=prev_run.created_at if prev_run else None,
                last_score=prev_run.score if prev_run else None,
                now=decision_now,
                owner_requested=owner_requested,
                config=cfg,
            )
            offer = StoredOffer(
                offer_id=str(uuid.uuid4()),
                product_id=product_id,
                message_ref=msg_ref,
                channel_id=norm_channel,
                message_id=candidate.message_id,
                media_sha256=_norm_sha(candidate.media_sha256),
                phash=candidate.phash,
                image_embedding=list(candidate.image_embedding)
                if candidate.image_embedding is not None
                else None,
                text_embedding=list(candidate.text_embedding)
                if candidate.text_embedding is not None
                else None,
                attributes=dict(candidate.attributes),
                cached_search_key=candidate.cached_search_key or decision.cached_search_key,
                price=_to_decimal(candidate.offer_price, "offer_price"),
                unit=candidate.unit,
                moq=candidate.moq,
                extraction=dict(candidate.extraction),
                observed_at=observed_at,
                dedup_action=decision.action,
                matched_existing_product_id=decision.matched_product_id,
            )
            self._offers.append(offer)
            return IngestResult(
                decision=decision,
                product_id=product_id,
                offer=offer,
                reeval=reeval,
            )

        # Create a separate product row for both "possible_duplicate" and "new".
        product_id = candidate.product_id or str(uuid.uuid4())
        while product_id in self._products:
            product_id = str(uuid.uuid4())

        product = StoredProduct(
            product_id=product_id,
            title=candidate.title or "Untitled Product",
            attributes=dict(candidate.attributes),
            text_embedding=list(candidate.text_embedding)
            if candidate.text_embedding is not None
            else None,
            status=decision.action,
            cached_search_key=candidate.cached_search_key or decision.cached_search_key,
            flags=tuple(decision.flags),
            created_at=observed_at,
        )
        self._products[product_id] = product

        offer = StoredOffer(
            offer_id=str(uuid.uuid4()),
            product_id=product_id,
            message_ref=msg_ref,
            channel_id=norm_channel,
            message_id=candidate.message_id,
            media_sha256=_norm_sha(candidate.media_sha256),
            phash=candidate.phash,
            image_embedding=list(candidate.image_embedding)
            if candidate.image_embedding is not None
            else None,
            text_embedding=list(candidate.text_embedding)
            if candidate.text_embedding is not None
            else None,
            attributes=dict(candidate.attributes),
            cached_search_key=candidate.cached_search_key or decision.cached_search_key,
            price=_to_decimal(candidate.offer_price, "offer_price"),
            unit=candidate.unit,
            moq=candidate.moq,
            extraction=dict(candidate.extraction),
            observed_at=observed_at,
            dedup_action=decision.action,
            matched_existing_product_id=decision.matched_product_id,
        )
        self._offers.append(offer)

        reeval = should_research_again(
            last_offer_price=None,
            new_offer_price=offer.price,
            last_research_at=None,
            last_score=None,
            now=decision_now,
            owner_requested=owner_requested,
            config=cfg,
        )
        return IngestResult(
            decision=decision,
            product_id=product_id,
            offer=offer,
            reeval=reeval,
        )

    def record_research_run(
        self,
        product_id: str,
        *,
        trigger: str,
        score: Decimal | int | str | None,
        status: str = "completed",
        scoring_version: str = "v1.0",
        created_at: datetime | None = None,
    ) -> StoredResearchRun:
        """Append a completed or queued research run for a stored product."""
        if product_id not in self._products:
            raise KeyError(f"Unknown product_id: {product_id}")
        run = StoredResearchRun(
            run_id=str(uuid.uuid4()),
            product_id=product_id,
            trigger=trigger,
            status=status,
            scoring_version=scoring_version,
            score=_to_decimal(score, "score"),
            created_at=_ensure_utc(created_at or datetime.now(UTC)),
        )
        self._research_runs.append(run)
        return run

    def get_product(self, product_id: str) -> StoredProduct | None:
        """Return stored product record by ID."""
        return self._products.get(product_id)

    def list_products(self) -> list[StoredProduct]:
        """Return all stored products in insertion order."""
        return list(self._products.values())

    def get_offers(self, product_id: str) -> list[StoredOffer]:
        """Return permanent offer history for one product in chronological order."""
        return [offer for offer in self._offers if offer.product_id == product_id]

    def get_all_offers(self) -> list[StoredOffer]:
        """Return all permanent offers across all products."""
        return list(self._offers)

    def get_research_runs(self, product_id: str) -> list[StoredResearchRun]:
        """Return research runs recorded for a product."""
        return [run for run in self._research_runs if run.product_id == product_id]
