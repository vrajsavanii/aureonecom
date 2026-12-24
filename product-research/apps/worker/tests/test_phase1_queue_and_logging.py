"""Phase 1 tests: config, logging redaction, migration lint, queue, concurrency, scheduler."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
import yaml

from radar.config import RadarSettings, load_settings
from radar.db import AsyncPgPool, resolve_migrations_dir, run_migrations
from radar.jobs.queue import (
    CLAIM_BATCH_SQL,
    ENQUEUE_SQL,
    InMemoryJobStore,
    Job,
    JobStatus,
    PostgresJobQueue,
    compute_backoff_seconds,
    run_worker_loop,
)
from radar.jobs.scheduler import ASIA_KOLKATA, build_scheduler
from radar.logging_utils import (
    REDACTED,
    REDACTED_EMAIL,
    JsonFormatter,
    RedactingFilter,
    SecretRedactor,
    redact_obj,
    redact_string,
)

PRODUCT_RESEARCH_ROOT = Path(__file__).resolve().parents[3]
MIGRATION_0001 = PRODUCT_RESEARCH_ROOT / "supabase" / "migrations" / "0001_init.sql"
COMPOSE_FILE = PRODUCT_RESEARCH_ROOT / "docker-compose.yml"
ENV_EXAMPLE_FILE = PRODUCT_RESEARCH_ROOT / ".env.example"
CI_FILE = PRODUCT_RESEARCH_ROOT / ".github" / "workflows" / "ci.yml"

EXPECTED_TABLES = (
    "channels",
    "messages",
    "media",
    "products",
    "offers",
    "research_runs",
    "scrape_runs",
    "matches",
    "estimates",
    "decisions",
    "jobs",
    "reports",
    "settings",
)

REQUIRED_ENV_KEYS = (
    "DATABASE_URL",
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "TG_API_ID",
    "TG_API_HASH",
    "TG_SESSION_PATH",
    "TG_BOT_TOKEN",
    "OWNER_TELEGRAM_ID",
    "APIFY_TOKEN",
    "APIFY_PRIMARY_ACTOR",
    "APIFY_FALLBACK_ACTOR",
    "MONTHLY_CREDIT_USD",
    "MAX_UNIT_COST",
    "OLLAMA_HOST",
    "OLLAMA_TEXT_MODEL",
    "GEMINI_API_KEY",
    "OWNER_EMAIL",
    "PRODUCT_RADAR_PORT",
    "PRODUCT_RADAR_API_PORT",
    "PRODUCT_RADAR_AUTH_PASSWORD",
    "PRODUCT_RADAR_SESSION_SECRET",
)


# ---------------------------------------------------------------------------
# Queue unit tests (InMemoryJobStore)
# ---------------------------------------------------------------------------


async def test_enqueue_idempotent_with_dedupe_key() -> None:
    queue = InMemoryJobStore()
    first, created_first = await queue.enqueue_with_status(
        "extract_post", {"msg": 1}, dedupe_key="ch1:msg1"
    )
    second, created_second = await queue.enqueue_with_status(
        "extract_post", {"msg": 999}, dedupe_key="ch1:msg1"
    )
    third, created_third = await queue.enqueue_with_status(
        "extract_post", {"msg": 2}, dedupe_key="ch1:msg2"
    )
    no_key_a = await queue.enqueue("extract_post", {"msg": 3})
    no_key_b = await queue.enqueue("extract_post", {"msg": 4})

    assert created_first is True
    assert created_second is False
    assert created_third is True
    assert second.id == first.id
    assert second.payload == {"msg": 1}
    assert third.id != first.id
    assert no_key_a.id != no_key_b.id
    assert await queue.counts_by_status() == {"queued": 4}


async def test_priority_and_run_after_ordering() -> None:
    queue = InMemoryJobStore()
    base = datetime(2026, 12, 24, 9, 0, tzinfo=UTC)

    await queue.enqueue("work", {"name": "low"}, priority=1, run_after=base)
    await queue.enqueue("work", {"name": "high_later"}, priority=10, run_after=base + timedelta(seconds=10))
    await queue.enqueue("work", {"name": "high_first"}, priority=10, run_after=base)
    await queue.enqueue("work", {"name": "future"}, priority=100, run_after=base + timedelta(minutes=5))

    order: list[str] = []
    while True:
        job = await queue.claim_next(now=base + timedelta(seconds=30))
        if job is None:
            break
        order.append(job.payload["name"])

    assert order == ["high_first", "high_later", "low"]
    assert await queue.counts_by_status() == {"running": 3, "queued": 1}


async def test_retry_exponential_backoff_and_dead_letter_with_redaction() -> None:
    queue = InMemoryJobStore()
    base = datetime(2026, 12, 24, 9, 0, tzinfo=UTC)
    await queue.enqueue("scrape", {"asin": "B000000001"}, run_after=base)

    # Attempt 1 -> retry in 30s
    job1 = await queue.claim_next(now=base)
    assert job1 is not None and job1.attempts == 1
    failed1 = await queue.fail(
        job1.id,
        "401 using apify_api_SecretToken12345678",
        max_attempts=3,
        base_backoff_seconds=30,
        max_backoff_seconds=120,
        now=base,
    )
    assert failed1.status == JobStatus.QUEUED
    assert failed1.run_after == base + timedelta(seconds=30)
    assert "apify_api_SecretToken12345678" not in (failed1.last_error or "")
    assert REDACTED in (failed1.last_error or "")
    assert await queue.claim_next(now=base + timedelta(seconds=29)) is None

    # Attempt 2 -> retry in 60s
    job2 = await queue.claim_next(now=base + timedelta(seconds=30))
    assert job2 is not None and job2.attempts == 2
    failed2 = await queue.fail(
        job2.id,
        "Timeout calling https://example.com?token=supersecret",
        max_attempts=3,
        base_backoff_seconds=30,
        max_backoff_seconds=120,
        now=base + timedelta(seconds=30),
    )
    assert failed2.status == JobStatus.QUEUED
    assert failed2.run_after == base + timedelta(seconds=90)
    assert "supersecret" not in (failed2.last_error or "")

    # Attempt 3 -> dead-letter
    job3 = await queue.claim_next(now=base + timedelta(seconds=90))
    assert job3 is not None and job3.attempts == 3
    dead = await queue.fail(
        job3.id,
        "Permanent failure",
        max_attempts=3,
        base_backoff_seconds=30,
        max_backoff_seconds=120,
        now=base + timedelta(seconds=90),
    )
    assert dead.status == JobStatus.DEAD
    assert dead.locked_at is None
    assert await queue.claim_next(now=base + timedelta(hours=2)) is None
    assert await queue.counts_by_status() == {"dead": 1}
    assert compute_backoff_seconds(5, base_seconds=30, max_seconds=120) == 120


async def test_recover_stale_locks() -> None:
    queue = InMemoryJobStore()
    base = datetime(2026, 12, 24, 9, 0, tzinfo=UTC)

    stale_retry = await queue.enqueue("work", {"id": "stale_retry"}, priority=30, run_after=base)
    stale_dead = await queue.enqueue("work", {"id": "stale_dead"}, priority=20, run_after=base)
    fresh = await queue.enqueue(
        "work", {"id": "fresh"}, priority=10, run_after=base + timedelta(seconds=290)
    )

    # Claim stale_retry once at t=0 (attempts=1 < max_attempts=2)
    j_stale_retry = await queue.claim_next(now=base)
    assert j_stale_retry is not None and j_stale_retry.id == stale_retry.id

    # Claim stale_dead twice so it reaches attempts=2 == max_attempts at t=1
    j_dead_1 = await queue.claim_next(now=base)
    assert j_dead_1 is not None and j_dead_1.id == stale_dead.id
    await queue.fail(j_dead_1.id, "boom", max_attempts=2, base_backoff_seconds=1, now=base)
    j_dead_2 = await queue.claim_next(now=base + timedelta(seconds=1))
    assert j_dead_2 is not None and j_dead_2.id == stale_dead.id and j_dead_2.attempts == 2

    # Claim fresh at t=290s (only 15s old when recovery runs at t=305s)
    j_fresh = await queue.claim_next(now=base + timedelta(seconds=290))
    assert j_fresh is not None and j_fresh.id == fresh.id

    recovered = await queue.recover_stale_locks(
        stale_after_seconds=300,
        max_attempts=2,
        now=base + timedelta(seconds=305),
    )
    assert recovered == 2

    assert (await queue.get(stale_retry.id)).status == JobStatus.QUEUED  # type: ignore[union-attr]
    assert (await queue.get(fresh.id)).status == JobStatus.RUNNING  # type: ignore[union-attr]
    assert (await queue.get(stale_dead.id)).status == JobStatus.DEAD  # type: ignore[union-attr]


async def test_two_concurrent_workers_never_claim_same_job() -> None:
    queue = InMemoryJobStore()
    total_jobs = 60
    for idx in range(total_jobs):
        await queue.enqueue("process", {"idx": idx}, dedupe_key=f"job:{idx}", priority=idx % 5)

    claimed_by_worker: dict[str, list[int]] = {"w1": [], "w2": []}
    seen_all: list[int] = []
    stop_event = asyncio.Event()

    def make_handler(worker_name: str):
        async def handle(job: Job) -> None:
            claimed_by_worker[worker_name].append(job.id)
            seen_all.append(job.id)
            await asyncio.sleep(0.002)
            if len(seen_all) >= total_jobs:
                stop_event.set()

        return handle

    results = await asyncio.gather(
        run_worker_loop(
            queue,
            {"process": make_handler("w1")},
            worker_id="w1",
            poll_interval_seconds=0.005,
            stop_event=stop_event,
        ),
        run_worker_loop(
            queue,
            {"process": make_handler("w2")},
            worker_id="w2",
            poll_interval_seconds=0.005,
            stop_event=stop_event,
        ),
    )

    assert sum(results) == total_jobs
    assert len(seen_all) == total_jobs
    assert len(set(seen_all)) == total_jobs
    assert set(claimed_by_worker["w1"]).isdisjoint(set(claimed_by_worker["w2"]))
    assert await queue.counts_by_status() == {"done": total_jobs}


async def test_concurrent_claim_next_gather_has_zero_overlap() -> None:
    queue = InMemoryJobStore()
    for idx in range(20):
        await queue.enqueue("race", {"idx": idx})

    claims = await asyncio.gather(*(queue.claim_next() for _ in range(30)))
    non_null = [job.id for job in claims if job is not None]
    assert len(non_null) == 20
    assert len(set(non_null)) == 20


def test_postgres_queue_sql_contract() -> None:
    claim_sql = " ".join(CLAIM_BATCH_SQL.upper().split())
    enqueue_sql = " ".join(ENQUEUE_SQL.upper().split())
    assert "FOR UPDATE SKIP LOCKED" in claim_sql
    assert "ORDER BY PRIORITY DESC, RUN_AFTER ASC" in claim_sql
    assert "ON CONFLICT (DEDUPE_KEY) DO NOTHING" in enqueue_sql


@pytest.mark.skipif(
    not os.getenv("TEST_DATABASE_URL"),
    reason="TEST_DATABASE_URL not set; skipping live Postgres SKIP LOCKED test",
)
async def test_postgres_live_two_workers_skip_locked() -> None:
    dsn = os.environ["TEST_DATABASE_URL"]
    pool = AsyncPgPool(dsn, min_size=2, max_size=6)
    await pool.open()
    try:
        assert await pool.ping() is True
        await run_migrations(pool, resolve_migrations_dir(PRODUCT_RESEARCH_ROOT / "supabase" / "migrations"))
        queue = PostgresJobQueue(pool)
        run_tag = datetime.now(tz=UTC).strftime("%Y%m%d%H%M%S%f")

        job_a, created_a = await queue.enqueue_with_status("pg_test", {"n": 1}, dedupe_key=f"{run_tag}:1")
        job_b, created_b = await queue.enqueue_with_status("pg_test", {"n": 1}, dedupe_key=f"{run_tag}:1")
        assert created_a is True and created_b is False and job_a.id == job_b.id

        for idx in range(2, 11):
            await queue.enqueue("pg_test", {"n": idx}, dedupe_key=f"{run_tag}:{idx}")

        seen: list[int] = []
        stop = asyncio.Event()

        async def handle(job: Job) -> None:
            seen.append(job.id)
            await asyncio.sleep(0.01)
            if len(seen) >= 10:
                stop.set()

        await asyncio.gather(
            run_worker_loop(queue, {"pg_test": handle}, worker_id="pg-w1", poll_interval_seconds=0.01, stop_event=stop),
            run_worker_loop(queue, {"pg_test": handle}, worker_id="pg-w2", poll_interval_seconds=0.01, stop_event=stop),
        )
        assert len(seen) == len(set(seen)) == 10
    finally:
        await pool.close()


# ---------------------------------------------------------------------------
# SQL migration lint
# ---------------------------------------------------------------------------


def test_migration_0001_schema_rls_and_hnsw() -> None:
    sql = MIGRATION_0001.read_text(encoding="utf-8")
    low = sql.lower()

    assert "create extension if not exists vector;" in low
    assert "embedding vector(768)" in low
    assert "text_embedding vector(384)" in low
    assert "using hnsw (embedding vector_cosine_ops)" in low
    assert "using hnsw (text_embedding vector_cosine_ops)" in low
    assert "create index if not exists idx_jobs_status_priority_run_after" in low
    assert "create index if not exists idx_scrape_runs_cache_key_created_at" in low
    assert "create policy" not in low

    for table in EXPECTED_TABLES:
        assert re.search(rf"create table if not exists\s+{table}\s*\(", low), (
            f"Missing table definition: {table}"
        )
        assert f"alter table {table} enable row level security;" in low, (
            f"Missing RLS enablement for table: {table}"
        )

    assert "price numeric(12,2)" in low
    assert "cost_usd numeric(10,6)" in low
    assert "score numeric(5,2)" in low
    assert "dedupe_key text unique" in low


# ---------------------------------------------------------------------------
# Config tests
# ---------------------------------------------------------------------------


def test_config_loads_defaults_as_decimal_and_redacts_secrets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("APIFY_TOKEN", "apify_api_TestSecretValue123456")
    monkeypatch.setenv("DATABASE_URL", "postgresql://radar:DbPassWord99@localhost:5432/radar")
    monkeypatch.setenv("MONTHLY_CREDIT_USD", "5.00")
    monkeypatch.setenv("MAX_UNIT_COST", "")
    monkeypatch.setenv("TG_API_ID", "")
    monkeypatch.setenv("OWNER_EMAIL", "owner@example.com")

    settings = load_settings(yaml_path=PRODUCT_RESEARCH_ROOT / "config" / "settings.default.yaml")
    defaults = settings.yaml_defaults

    assert isinstance(settings.monthly_credit_usd, Decimal)
    assert settings.monthly_credit_usd == Decimal("5.00")
    assert settings.max_unit_cost is None
    assert settings.tg_api_id is None
    assert isinstance(defaults.dedup.img_dup_cosine, Decimal)
    assert defaults.dedup.phash_max_distance == 6
    assert defaults.dedup.img_dup_cosine == Decimal("0.95")
    assert defaults.dedup.txt_dup_cosine == Decimal("0.92")
    assert defaults.match.exact_img_cosine == Decimal("0.90")
    assert defaults.match.exact_txt_cosine == Decimal("0.85")
    assert defaults.match.similar_img_cosine == Decimal("0.80")
    assert defaults.cache.query_ttl_days == 7
    assert defaults.cache.detail_ttl_days == 14
    assert defaults.reeval.min_age_days == 30
    assert defaults.reeval.min_score == Decimal("60")
    assert defaults.reeval.min_price_move_pct == Decimal("0.10")
    assert defaults.gates.min_margin_pct == Decimal("0.20")
    assert defaults.gates.min_net_inr == Decimal("60")
    assert defaults.report_hour_ist == 9
    assert defaults.report_minute_ist == 0
    assert defaults.scoring_version == "v1.0"
    assert len(defaults.compliance_keywords) >= 20
    assert len(defaults.ip_review_keywords) >= 15
    assert len(defaults.blocked_categories) >= 10

    safe = settings.safe_dict()
    assert safe["apify_token"] == REDACTED
    assert safe["database_url"] == REDACTED
    assert safe["owner_email"] == REDACTED
    assert "apify_api_TestSecretValue123456" not in repr(settings)
    assert "DbPassWord99" not in repr(settings)
    assert "DbPassWord99" in settings.secret_values()


# ---------------------------------------------------------------------------
# Secret redaction tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "secret"),
    [
        ("Token apify_api_ABCdef1234567890xyz leaked", "apify_api_ABCdef1234567890xyz"),
        ("Bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw", "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"),
        ("Authorization: Bearer eyJhbGciOi.payload.sig", "eyJhbGciOi.payload.sig"),
        ("GET https://api.apify.com/v2/acts?token=secretTok99&limit=5", "secretTok99"),
        ("POST https://example.com/run?foo=1&api_key=myApiKey42", "myApiKey42"),
        ("postgresql://radar_user:SuperSecretP@ss1@db.supabase.co:5432/postgres", "SuperSecretP@ss1"),
        ("SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.abcdef12345.xyz987654321", "eyJhbGciOiJIUzI1NiJ9.abcdef12345.xyz987654321"),
        ("TG_API_HASH=0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdef"),
        ("GEMINI_API_KEY=AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5", "AIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5"),
        ("Alert sent to owner.radar@example.org", "owner.radar@example.org"),
    ],
)
def test_redact_string_patterns(raw: str, secret: str) -> None:
    cleaned = redact_string(raw)
    assert secret not in cleaned
    if "@" in secret and "://" not in raw:
        assert REDACTED_EMAIL in cleaned
    else:
        assert REDACTED in cleaned


def test_json_formatter_and_nested_dict_redaction() -> None:
    redactor = SecretRedactor(["custom_literal_secret_value"])
    nested = {
        "apify_token": "apify_api_ShouldNotAppear12345",
        "headers": {"Authorization": "Bearer topsecret_bearer_token"},
        "database_url": "postgresql://admin:MyDbPass42@localhost:5432/radar",
        "note": "contact ops@aureon.test with custom_literal_secret_value",
    }
    sanitized = redact_obj(nested)
    assert sanitized["apify_token"] == REDACTED
    assert sanitized["headers"]["Authorization"] == f"Bearer {REDACTED}"
    assert "MyDbPass42" not in sanitized["database_url"]
    assert "localhost:5432/radar" in sanitized["database_url"]
    assert "ops@aureon.test" not in sanitized["note"]

    formatter = JsonFormatter(redactor=redactor)
    log_filter = RedactingFilter(redactor=redactor)
    record = logging.LogRecord(
        name="radar.test",
        level=logging.ERROR,
        pathname=__file__,
        lineno=1,
        msg="Failed for %s with %s",
        args=("owner@example.com", "custom_literal_secret_value"),
        exc_info=None,
    )
    record.api_key = "should-be-hidden"
    assert log_filter.filter(record) is True
    line = formatter.format(record)
    parsed = json.loads(line)
    assert "owner@example.com" not in line
    assert "custom_literal_secret_value" not in line
    assert parsed["api_key"] == REDACTED


# ---------------------------------------------------------------------------
# Scheduler and infra config tests
# ---------------------------------------------------------------------------


def test_scheduler_wires_ist_jobs() -> None:
    settings = RadarSettings()
    scheduler = build_scheduler(settings)
    assert scheduler.timezone == ASIA_KOLKATA
    job_ids = {job.id for job in scheduler.get_jobs()}
    assert job_ids == {"daily_report", "heartbeat", "credit_check", "reeval_sweep"}
    daily = scheduler.get_job("daily_report")
    assert daily is not None
    assert "hour='9'" in str(daily.trigger)
    assert "minute='0'" in str(daily.trigger)


def test_infra_manifests_valid_and_complete() -> None:
    compose = yaml.safe_load(COMPOSE_FILE.read_text(encoding="utf-8"))
    services = compose["services"]
    assert {"worker", "web", "ollama", "postgres"} <= set(services)
    assert services["postgres"]["image"] == "pgvector/pgvector:pg16"
    assert "postgres" in services["postgres"]["profiles"]
    assert any(
        "127.0.0.1:" in str(port) and str(port).endswith(":4174")
        for port in services["web"]["ports"]
    )
    for name in ("worker", "web", "ollama", "postgres"):
        assert services[name]["restart"] == "unless-stopped"
        assert "healthcheck" in services[name]

    env_lines = [
        line.strip()
        for line in ENV_EXAMPLE_FILE.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    ]
    env_map = dict(line.split("=", 1) for line in env_lines)
    for key in REQUIRED_ENV_KEYS:
        assert key in env_map, f"Missing {key} in .env.example"
    assert env_map["APIFY_PRIMARY_ACTOR"] == "alfalfa/amazon-product-scraper"
    assert env_map["APIFY_FALLBACK_ACTOR"] == "zaiqltd/amazon-india-scraper"
    assert env_map["MONTHLY_CREDIT_USD"] == "5"
    assert env_map["PRODUCT_RADAR_PORT"] == "4174"
    assert env_map["PRODUCT_RADAR_API_PORT"] == "8000"
    assert env_map["PRODUCT_RADAR_AUTH_PASSWORD"] == ""
    assert env_map["PRODUCT_RADAR_SESSION_SECRET"] == ""

    ci = yaml.safe_load(CI_FILE.read_text(encoding="utf-8"))
    assert "worker" in ci["jobs"]
    assert "web" in ci["jobs"]
