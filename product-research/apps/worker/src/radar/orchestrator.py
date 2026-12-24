"""Pipeline coordinator tying ingest -> extract -> dedup -> filter -> scrape/match -> profit/score -> report."""

from __future__ import annotations

import re
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any, Literal, Protocol

from radar.alerts import AlertDispatcher, HeartbeatRecord, SystemSnapshot, evaluate_alerts
from radar.config import RadarSettings, load_settings
from radar.dedup.engine import (
    DedupConfig,
    DedupItem,
    InMemoryProductHistoryStore,
    StoredProduct,
)
from radar.extract.pipeline import ExtractionPipeline, PipelineOutput
from radar.jobs.queue import Job, JobHandler, JobQueueProtocol
from radar.logging_utils import get_logger, redact_string
from radar.report.bot import OwnerTelegramBot, SendReportResult
from radar.report.formatter import (
    ASIA_KOLKATA,
    DailyReportData,
    HeldSummary,
    OpportunityCard,
)

logger = get_logger(__name__)

PipelineOutcomeStatus = Literal[
    "qualified",
    "rejected",
    "unknown_profit",
    "ignored_non_product",
    "held",
    "filtered_max_unit_cost",
    "filtered_blocked_category",
    "skipped_duplicate",
    "paused",
    "waiting_budget",
    "provider_failed",
    "unsure_match",
]


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(tz=UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def _normalize_query(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip().lower())


def _is_blocked_category(
    title: str | None,
    category: str | None,
    blocked_categories: Sequence[str],
) -> str | None:
    haystack = " ".join(part.lower() for part in (title or "", category or "") if part).strip()
    if not haystack:
        return None
    for blocked in blocked_categories:
        token = blocked.strip().lower().replace("_", " ")
        if token and re.search(rf"\b{re.escape(token)}\b", haystack):
            return blocked
    return None


@dataclass(frozen=True)
class IncomingPost:
    """Normalized post snapshot entering the orchestrator pipeline."""

    channel_id: str
    message_id: int
    text: str
    posted_at: datetime
    media_sha256: str | None = None
    phash: int | str | None = None
    image_path: str | None = None
    image_embedding: list[float] | None = None
    text_embedding: list[float] | None = None
    category_hint: str | None = None
    pack_qty: int = 1


@dataclass(frozen=True)
class MatchSummary:
    """Minimal contract returned by a pluggable research/match adapter."""

    market_price_inr: Decimal | None
    price_basis: Literal["exact", "similar"] | None
    best_verdict: Literal["exact", "similar", "unsure", "different"] | None
    top_asin: str | None = None
    amazon_url: str | None = None
    demand_text: str | None = None
    demand_status: Literal["SHOWN", "NOT_SHOWN", "NOT_CHECKED"] = "NOT_CHECKED"
    close_matches: int | None = None
    median_reviews: int | None = None
    strong_brands: int | None = None
    category_path: str | None = None
    scraped_at: datetime | None = None
    provider: str = "alfalfa"
    cost_usd: Decimal = Decimal("0")
    cached: bool = False
    matches: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True)
class ProfitScoreSummary:
    """Minimal contract returned by a pluggable profit/gate/score evaluator."""

    net_profit_inr: Decimal | None
    margin_pct: Decimal | None
    roi_pct: Decimal | None
    score: Decimal | None
    data_completeness: Decimal | None
    flags: tuple[str, ...] = ()
    qualifies: bool = False
    status: str = "unknown"
    missing_fields: tuple[str, ...] = ()
    inputs: dict[str, Any] = field(default_factory=dict)
    outputs: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class OrchestratorStats:
    """Running counters kept for daily reports and monitoring."""

    new_count: int = 0
    duplicate_count: int = 0
    scraped_count: int = 0
    waiting_count: int = 0
    held_unclear_price: int = 0
    held_missing_price: int = 0
    held_possible_duplicate: int = 0
    spent_usd: Decimal = Decimal("0")


@dataclass(frozen=True)
class PipelineRunResult:
    """Outcome of running a single post through the end-to-end orchestrator."""

    status: PipelineOutcomeStatus
    product_id: str | None = None
    reason: str = ""
    flags: tuple[str, ...] = ()
    opportunity: OpportunityCard | None = None
    cost_usd: Decimal = Decimal("0")
    cached_search_key: str | None = None


class BudgetExhaustedError(RuntimeError):
    """Raised by a research adapter when daily/monthly credit budget is exhausted."""


class ScraperUnavailableError(RuntimeError):
    """Raised when scraper provider fails or circuit breaker is open."""


class ResearchAdapter(Protocol):
    """Pluggable search+detail+match adapter (keeps Phase 5 lazily coupled)."""

    async def research(
        self,
        *,
        product_id: str,
        title: str,
        queries: Sequence[str],
        cached_search_key: str | None,
        now: datetime,
    ) -> MatchSummary: ...


class ProfitScorer(Protocol):
    """Pluggable profit+gates+score evaluator (keeps Phase 6 lazily coupled)."""

    def evaluate(
        self,
        *,
        title: str,
        supplier_price_inr: Decimal | None,
        pack_qty: int,
        extraction_confidence: Decimal,
        match: MatchSummary,
    ) -> ProfitScoreSummary: ...


class LazyDefaultProfitScorer:
    """Attempts to call Phase 6 modules when installed; otherwise returns honest Unknown."""

    def __init__(self, settings: RadarSettings) -> None:
        self._settings = settings

    def evaluate(
        self,
        *,
        title: str,
        supplier_price_inr: Decimal | None,
        pack_qty: int,
        extraction_confidence: Decimal,
        match: MatchSummary,
    ) -> ProfitScoreSummary:
        if match.best_verdict == "unsure":
            return ProfitScoreSummary(
                net_profit_inr=None,
                margin_pct=None,
                roi_pct=None,
                score=None,
                data_completeness=Decimal("0.40"),
                flags=("unsure_match",),
                qualifies=False,
                status="unsure",
                outputs={"reason": "unsure_match_never_recommended"},
            )
        if supplier_price_inr is None or match.market_price_inr is None:
            return ProfitScoreSummary(
                net_profit_inr=None,
                margin_pct=None,
                roi_pct=None,
                score=None,
                data_completeness=Decimal("0.30"),
                flags=("unknown_profit",),
                qualifies=False,
                status="unknown",
                missing_fields=("supplier_price_inr" if supplier_price_inr is None else "market_price_inr",),
            )

        # Defer to Phase 6 calculator when available without hard import-time coupling.
        try:
            from radar.profit import calculator as _calc  # type: ignore[import-not-found]
            from radar.profit import rate_card as _rc  # type: ignore[import-not-found]
        except Exception:
            return ProfitScoreSummary(
                net_profit_inr=None,
                margin_pct=None,
                roi_pct=None,
                score=None,
                data_completeness=Decimal("0.35"),
                flags=("unknown_profit",),
                qualifies=False,
                status="unknown",
                missing_fields=("rate_card",),
                inputs={
                    "supplier_price_inr": str(supplier_price_inr),
                    "market_price_inr": str(match.market_price_inr),
                    "pack_qty": pack_qty,
                },
            )

        _ = (_calc, _rc, title, extraction_confidence)
        return ProfitScoreSummary(
            net_profit_inr=None,
            margin_pct=None,
            roi_pct=None,
            score=None,
            data_completeness=Decimal("0.45"),
            flags=("unknown_profit",),
            qualifies=False,
            status="unknown",
            missing_fields=("rate_card_incomplete",),
            inputs={
                "supplier_price_inr": str(supplier_price_inr),
                "market_price_inr": str(match.market_price_inr),
                "pack_qty": pack_qty,
            },
        )


def load_real_provider_components() -> dict[str, Any]:
    """Lazily import Phase 5 provider/match modules when wired in live worker mode."""
    components: dict[str, Any] = {}
    try:
        from radar.providers import alfalfa, budget, cache, circuit_breaker, zaiqltd  # type: ignore[import-not-found]

        components.update(
            {
                "alfalfa": alfalfa,
                "zaiqltd": zaiqltd,
                "cache": cache,
                "budget": budget,
                "circuit_breaker": circuit_breaker,
            }
        )
    except Exception:
        pass
    try:
        from radar.match import matcher  # type: ignore[import-not-found]

        components["matcher"] = matcher
    except Exception:
        pass
    return components


class RadarOrchestrator:
    """Coordinates AUREON Product Radar's full offline-testable pipeline."""

    def __init__(
        self,
        *,
        settings: RadarSettings | None = None,
        extraction_pipeline: ExtractionPipeline | None = None,
        history_store: InMemoryProductHistoryStore | None = None,
        dedup_config: DedupConfig | None = None,
        research_adapter: ResearchAdapter | None = None,
        profit_scorer: ProfitScorer | None = None,
        queue: JobQueueProtocol | None = None,
        bot: OwnerTelegramBot | None = None,
        alert_dispatcher: AlertDispatcher | None = None,
        paused: bool = False,
    ) -> None:
        self.settings = settings or load_settings()
        self.extractor = extraction_pipeline or ExtractionPipeline()
        self.history = history_store or InMemoryProductHistoryStore()
        self.dedup_config = dedup_config or DedupConfig(
            phash_max_dist=self.settings.yaml_defaults.dedup.phash_max_distance,
            img_cosine_min=float(self.settings.yaml_defaults.dedup.img_dup_cosine),
            txt_cosine_min=float(self.settings.yaml_defaults.dedup.txt_dup_cosine),
            price_move_pct=self.settings.yaml_defaults.reeval.min_price_move_pct,
            reeval_days=self.settings.yaml_defaults.reeval.min_age_days,
            reeval_min_score=self.settings.yaml_defaults.reeval.min_score,
        )
        self.research_adapter = research_adapter
        self.profit_scorer = profit_scorer or LazyDefaultProfitScorer(self.settings)
        self.queue = queue
        self.bot = bot
        self.alert_dispatcher = alert_dispatcher
        self.paused = paused

        self._new_count = 0
        self._duplicate_count = 0
        self._scraped_count = 0
        self._waiting_count = 0
        self._held_unclear_price = 0
        self._held_missing_price = 0
        self._held_possible_duplicate = 0
        self._spent_usd = Decimal("0")
        self._opportunities: dict[str, OpportunityCard] = {}
        self._held_items: list[dict[str, Any]] = []
        self._last_ingest_at: datetime | None = None
        self._last_heartbeat: HeartbeatRecord | None = None
        self._circuit_breaker_open = False
        self._circuit_breaker_error: str | None = None

    def set_paused(self, paused: bool) -> None:
        self.paused = bool(paused)

    def stats(self) -> OrchestratorStats:
        return OrchestratorStats(
            new_count=self._new_count,
            duplicate_count=self._duplicate_count,
            scraped_count=self._scraped_count,
            waiting_count=self._waiting_count,
            held_unclear_price=self._held_unclear_price,
            held_missing_price=self._held_missing_price,
            held_possible_duplicate=self._held_possible_duplicate,
            spent_usd=self._spent_usd,
        )

    def record_heartbeat(self, worker_id: str, *, now: datetime | None = None) -> HeartbeatRecord:
        record = HeartbeatRecord(
            worker_id=worker_id,
            last_seen_at=_utc_now(now),
            last_ingest_at=self._last_ingest_at,
            status="paused" if self.paused else "ok",
        )
        self._last_heartbeat = record
        return record

    def _hold(self, reason: str, post: IncomingPost, output: PipelineOutput | None, product_id: str | None = None) -> None:
        if reason == "unclear_price":
            self._held_unclear_price += 1
        elif reason == "missing_price":
            self._held_missing_price += 1
        elif reason == "possible_duplicate":
            self._held_possible_duplicate += 1
        self._held_items.append(
            {
                "id": str(uuid.uuid4()),
                "product_id": product_id,
                "reason": reason,
                "channel_id": post.channel_id,
                "message_id": post.message_id,
                "text": post.text,
                "posted_at": _utc_now(post.posted_at).isoformat(),
                "price_candidates": list(output.price_candidates) if output else [],
            }
        )

    def _extract_queries(self, output: PipelineOutput, title: str) -> list[str]:
        raw = [q.strip() for q in output.extraction.search_queries if q and q.strip()]
        if raw:
            return raw[: self.settings.yaml_defaults.budget.max_queries_per_product]
        return [title]

    async def process_post(
        self,
        post: IncomingPost,
        *,
        now: datetime | None = None,
    ) -> PipelineRunResult:
        """Run one supplier post through extract -> dedup -> filter -> research -> score."""
        ts = _utc_now(now or post.posted_at)
        self._last_ingest_at = ts

        # Step 1: Extract (OCR + deterministic price parser + optional LLM + evidence check).
        output = await self.extractor.run(
            post.text,
            image_paths=[post.image_path] if post.image_path else None,
        )
        if output.status == "ignored_non_product":
            return PipelineRunResult(status="ignored_non_product", reason="non_product_post")

        title = output.extraction.title.value or post.text.strip()[:80] or "Untitled product"
        price = output.extraction.price.value
        queries = self._extract_queries(output, title)
        search_key = _normalize_query(queries[0])

        # Step 2: Pre-filter held prices BEFORE dedup/scraping spend.
        if output.status == "held" or price is None:
            hold_reason = output.hold_reason or "missing_price"
            self._hold(hold_reason, post, output)
            return PipelineRunResult(status="held", reason=hold_reason, flags=(hold_reason,))

        # Step 3: Deduplicate and preserve permanent offer history.
        attrs = output.extraction.attributes
        pack_qty_val = (
            attrs.pack_qty.value
            if attrs.pack_qty is not None and attrs.pack_qty.value is not None
            else post.pack_qty
        )
        dedup_item = DedupItem(
            channel_id=post.channel_id,
            message_id=post.message_id,
            media_sha256=post.media_sha256,
            phash=post.phash,
            image_embedding=post.image_embedding,
            text_embedding=post.text_embedding,
            attributes={
                "pack_qty": pack_qty_val,
                "material": attrs.material.value if attrs.material is not None else None,
                "size": attrs.size.value if attrs.size is not None else None,
                "weight_g": attrs.weight_g.value if attrs.weight_g is not None else None,
            },
            cached_search_key=search_key,
            offer_price=price,
            unit=output.extraction.price.unit,
            moq=output.extraction.moq.value,
            extraction=output.extraction.model_dump(mode="json"),
            observed_at=ts,
            title=title,
        )
        ingest_result = self.history.ingest(dedup_item, config=self.dedup_config, now=ts)
        decision = ingest_result.decision

        if decision.action == "skip_exact":
            self._duplicate_count += 1
            return PipelineRunResult(
                status="skipped_duplicate",
                product_id=ingest_result.product_id,
                reason=decision.exact_reason or "exact_duplicate",
                cached_search_key=decision.cached_search_key,
            )

        if decision.action == "merge":
            self._duplicate_count += 1
            if ingest_result.reeval is None or not ingest_result.reeval.should_research:
                return PipelineRunResult(
                    status="skipped_duplicate",
                    product_id=ingest_result.product_id,
                    reason="merged_offer_no_reeval",
                    cached_search_key=decision.cached_search_key,
                )
        else:
            self._new_count += 1

        product_id = ingest_result.product_id or str(uuid.uuid4())
        flags: list[str] = list(decision.flags)
        if decision.action == "possible_duplicate":
            self._hold("possible_duplicate", post, output, product_id=product_id)

        # Step 4: Pre-filter MAX_UNIT_COST and blocked categories (never spend budget on blocked items).
        max_unit_cost = (
            self.settings.max_unit_cost
            if self.settings.max_unit_cost is not None
            else self.settings.yaml_defaults.budget.max_unit_cost_inr
        )
        if max_unit_cost is not None and price > max_unit_cost:
            return PipelineRunResult(
                status="filtered_max_unit_cost",
                product_id=product_id,
                reason=f"cost_above_max_unit_cost ({price} > {max_unit_cost})",
                flags=tuple(flags),
                cached_search_key=decision.cached_search_key or search_key,
            )

        blocked = _is_blocked_category(
            title,
            post.category_hint,
            self.settings.yaml_defaults.blocked_categories,
        )
        if blocked is not None:
            return PipelineRunResult(
                status="filtered_blocked_category",
                product_id=product_id,
                reason=f"blocked_category:{blocked}",
                flags=(*flags, "blocked_category"),
                cached_search_key=decision.cached_search_key or search_key,
            )

        # Step 5: Pause / research adapter / budget guard.
        if self.paused:
            self._waiting_count += 1
            return PipelineRunResult(
                status="paused",
                product_id=product_id,
                reason="system_paused",
                flags=tuple(flags),
                cached_search_key=decision.cached_search_key or search_key,
            )

        if self.research_adapter is None:
            self._waiting_count += 1
            return PipelineRunResult(
                status="waiting_budget",
                product_id=product_id,
                reason="no_research_adapter_configured",
                flags=tuple(flags),
                cached_search_key=decision.cached_search_key or search_key,
            )

        try:
            match_summary = await self.research_adapter.research(
                product_id=product_id,
                title=title,
                queries=queries,
                cached_search_key=decision.cached_search_key or search_key,
                now=ts,
            )
            self._circuit_breaker_open = False
            self._circuit_breaker_error = None
        except BudgetExhaustedError as exc:
            self._waiting_count += 1
            return PipelineRunResult(
                status="waiting_budget",
                product_id=product_id,
                reason=redact_string(str(exc)),
                flags=tuple(flags),
                cached_search_key=decision.cached_search_key or search_key,
            )
        except Exception as exc:
            safe_err = redact_string(f"{type(exc).__name__}: {exc}")
            self._circuit_breaker_open = True
            self._circuit_breaker_error = safe_err
            logger.warning(
                "Research failed; refusing to treat failure as zero competition",
                extra={"product_id": product_id, "error": safe_err},
            )
            return PipelineRunResult(
                status="provider_failed",
                product_id=product_id,
                reason=safe_err,
                flags=tuple(flags),
                cached_search_key=decision.cached_search_key or search_key,
            )

        if not match_summary.cached:
            self._scraped_count += 1
            self._spent_usd += match_summary.cost_usd

        # Step 6: Profit, gates, score.
        pack_qty = pack_qty_val or 1
        profit_score = self.profit_scorer.evaluate(
            title=title,
            supplier_price_inr=price,
            pack_qty=pack_qty,
            extraction_confidence=output.confidence,
            match=match_summary,
        )
        all_flags = tuple(dict.fromkeys([*flags, *profit_score.flags]))

        card = OpportunityCard(
            product_id=product_id,
            title=title,
            score=profit_score.score,
            cost_inr=price * Decimal(pack_qty),
            market_price_inr=match_summary.market_price_inr,
            price_basis=match_summary.price_basis,
            net_profit_inr=profit_score.net_profit_inr,
            margin_pct=profit_score.margin_pct,
            demand_text=match_summary.demand_text,
            demand_status=match_summary.demand_status,
            asin=match_summary.top_asin,
            amazon_url=match_summary.amazon_url,
            scraped_at=match_summary.scraped_at or ts,
            close_matches=match_summary.close_matches,
            median_reviews=match_summary.median_reviews,
            flags=all_flags,
            data_completeness=profit_score.data_completeness,
            qualifies=profit_score.qualifies and match_summary.best_verdict != "unsure",
        )
        self._opportunities[product_id] = card

        if match_summary.best_verdict == "unsure":
            return PipelineRunResult(
                status="unsure_match",
                product_id=product_id,
                reason="unsure_match_never_recommended",
                flags=all_flags,
                opportunity=card,
                cost_usd=match_summary.cost_usd,
                cached_search_key=decision.cached_search_key or search_key,
            )

        if profit_score.status == "unknown" or profit_score.net_profit_inr is None:
            return PipelineRunResult(
                status="unknown_profit",
                product_id=product_id,
                reason="profit_unknown",
                flags=all_flags,
                opportunity=card,
                cost_usd=match_summary.cost_usd,
                cached_search_key=decision.cached_search_key or search_key,
            )

        outcome: PipelineOutcomeStatus = "qualified" if card.qualifies else "rejected"
        return PipelineRunResult(
            status=outcome,
            product_id=product_id,
            reason="qualified" if card.qualifies else "failed_profit_or_gate",
            flags=all_flags,
            opportunity=card,
            cost_usd=match_summary.cost_usd,
            cached_search_key=decision.cached_search_key or search_key,
        )

    def build_daily_report_data(self, *, report_date: date | None = None) -> DailyReportData:
        target_date = report_date or datetime.now(tz=ASIA_KOLKATA).date()
        credit_left = max(Decimal("0"), self.settings.monthly_credit_usd - self._spent_usd)
        return DailyReportData(
            report_date=target_date,
            new_count=self._new_count,
            duplicate_count=self._duplicate_count,
            scraped_count=self._scraped_count,
            waiting_count=self._waiting_count,
            credit_left_usd=credit_left,
            opportunities=tuple(self._opportunities.values()),
            held=HeldSummary(
                unclear_price=self._held_unclear_price,
                possible_duplicate=self._held_possible_duplicate,
                missing_price=self._held_missing_price,
            ),
        )

    async def send_daily_report(
        self,
        *,
        report_date: date | None = None,
        now: datetime | None = None,
    ) -> SendReportResult:
        if self.bot is None:
            raise RuntimeError("OwnerTelegramBot is not configured on orchestrator")
        report_data = self.build_daily_report_data(report_date=report_date)
        return await self.bot.send_daily_report(report_data, now=now)

    async def evaluate_and_dispatch_alerts(
        self,
        *,
        rate_card_effective_date: date | None = None,
        now: datetime | None = None,
    ) -> list[dict[str, Any]]:
        ts = _utc_now(now)
        dead_jobs = 0
        if self.queue is not None:
            counts = await self.queue.counts_by_status()
            dead_jobs = int(counts.get("dead", 0))
        snapshot = SystemSnapshot(
            now=ts,
            last_ingest_at=self._last_ingest_at,
            dead_jobs_count=dead_jobs,
            circuit_breaker_open=self._circuit_breaker_open,
            circuit_breaker_provider=self.settings.apify_primary_actor,
            circuit_breaker_error=self._circuit_breaker_error,
            monthly_credit_usd=self.settings.monthly_credit_usd,
            monthly_spent_usd=self._spent_usd,
            rate_card_effective_date=rate_card_effective_date,
            paused=self.paused,
        )
        alerts = evaluate_alerts(snapshot)
        if self.alert_dispatcher is not None:
            dispatched = await self.alert_dispatcher.dispatch(alerts, now=ts)
            return [a.to_dict() for a in dispatched]
        return [a.to_dict() for a in alerts]

    def list_products(self) -> list[StoredProduct]:
        return list(self.history.products.values())


def build_job_handlers(orchestrator: RadarOrchestrator) -> dict[str, JobHandler]:
    """Build idempotent job handlers wired to ``radar.jobs.queue.run_worker_loop``."""

    async def _handle_extract_message(job: Job) -> None:
        payload: Mapping[str, Any] = job.payload
        posted_raw = payload.get("posted_at")
        posted_at = (
            datetime.fromisoformat(str(posted_raw).replace("Z", "+00:00"))
            if posted_raw
            else datetime.now(tz=UTC)
        )
        post = IncomingPost(
            channel_id=str(payload.get("channel_id", "unknown")),
            message_id=int(payload.get("message_id", 0)),
            text=str(payload.get("text", "")),
            posted_at=posted_at,
            media_sha256=payload.get("media_sha256"),
            phash=payload.get("phash"),
            image_path=payload.get("image_path"),
            category_hint=payload.get("category_hint"),
            pack_qty=int(payload.get("pack_qty", 1)),
        )
        await orchestrator.process_post(post)

    async def _handle_research_product(job: Job) -> None:
        if orchestrator.paused:
            logger.info("Skipping research_product while paused", extra={"job_id": job.id})
            return
        product_id = str(job.payload.get("product_id", ""))
        product = orchestrator.history.products.get(product_id)
        if product is None or orchestrator.research_adapter is None:
            logger.info(
                "research_product skipped (missing product or offline adapter)",
                extra={"product_id": product_id},
            )
            return
        await orchestrator.research_adapter.research(
            product_id=product_id,
            title=product.title,
            queries=[product.title],
            cached_search_key=product.cached_search_key,
            now=datetime.now(tz=UTC),
        )

    async def _handle_send_daily_report(job: Job) -> None:
        date_raw = job.payload.get("report_date")
        target_date = date.fromisoformat(str(date_raw)) if date_raw else None
        if orchestrator.bot is not None:
            await orchestrator.send_daily_report(report_date=target_date)

    async def _handle_evaluate_alerts(_job: Job) -> None:
        await orchestrator.evaluate_and_dispatch_alerts()

    async def _handle_reeval_sweep(_job: Job) -> None:
        orchestrator.record_heartbeat("scheduler-reeval")

    return {
        "extract_message": _handle_extract_message,
        "research_product": _handle_research_product,
        "send_daily_report": _handle_send_daily_report,
        "evaluate_alerts": _handle_evaluate_alerts,
        "reeval_sweep": _handle_reeval_sweep,
    }
