"""Tests for persistent local SQLite (WAL) storage replacing cloud Postgres/Supabase."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from radar.api import ChannelCreateRequest, ChannelPatchRequest, SettingsPatchRequest, create_app
from radar.config import RadarSettings, load_yaml_defaults
from radar.sqlite_store import (
    SqliteJobQueue,
    SqliteMessageRepository,
    SqliteRadarDatabase,
    SqliteRadarState,
    SqliteReportRepository,
    SqliteScrapeCache,
    cosine_sim_blob,
    encode_embedding,
)


def _settings() -> RadarSettings:
    return RadarSettings(
        PRODUCT_RADAR_AUTH_PASSWORD="test-password-sqlite",
        PRODUCT_RADAR_SESSION_SECRET="test-session-secret-sqlite-1234",
        MONTHLY_CREDIT_USD=Decimal("5.00"),
        MAX_UNIT_COST=Decimal("300"),
        yaml_defaults=load_yaml_defaults(),
    )


def test_sqlite_schema_persistence_across_reopen(tmp_path: Path) -> None:
    db_file = tmp_path / "radar.db"
    db = SqliteRadarDatabase(db_file)
    tables = set(db.list_tables())
    expected = {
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
    }
    assert expected.issubset(tables)
    assert db.ping() is True

    state = SqliteRadarState(db, settings=_settings(), seed_demo=True)
    created = asyncio.run(
        state.create_channel(
            ChannelCreateRequest(
                tg_chat_id=-1001234567890,
                name="Surat Wholesale",
                active=True,
                consent_note="Owner approved",
            )
        )
    )
    asyncio.run(
        state.update_channel(
            created["id"], ChannelPatchRequest(active=False, consent_note="Paused for test")
        )
    )
    asyncio.run(
        state.update_settings(
            SettingsPatchRequest(paused=True, min_margin_pct="0.25"),
            rate_card={"effective_date": None, "max_age_days": 90, "missing_fields": ["x"]},
        )
    )
    dec = asyncio.run(state.record_decision("demo-prod-1", "re_research", "Check price again"))
    assert dec is not None
    assert dec["queued_job_id"] is not None
    db.close()

    # Reopen from disk to prove zero data loss across Lightning auto-sleeps!
    db2 = SqliteRadarDatabase(db_file)
    state2 = SqliteRadarState(db2, settings=_settings(), seed_demo=False)
    channels = asyncio.run(state2.list_channels())
    assert any(c["tg_chat_id"] == -1001234567890 and c["active"] is False for c in channels)
    settings_after = asyncio.run(
        state2.get_settings({"effective_date": None, "max_age_days": 90, "missing_fields": []})
    )
    assert settings_after["paused"] is True
    assert settings_after["thresholds"]["min_margin_pct"] == "0.25"
    detail = asyncio.run(state2.get_product_detail("demo-prod-1"))
    assert detail is not None
    assert detail["product"]["latest_decision"] == "re_research"
    assert state2.jobs.counts_by_status()["queued"] == 1
    db2.close()


@pytest.mark.asyncio
async def test_sqlite_two_workers_never_claim_same_job(tmp_path: Path) -> None:
    db = SqliteRadarDatabase(tmp_path / "queue.db")
    queue = SqliteJobQueue(db)
    for i in range(12):
        queue.enqueue("extract_post", {"idx": i}, dedupe_key=f"post:{i}", priority=i % 3)
    # Duplicate dedupe_key must be ignored
    assert queue.enqueue("extract_post", {"idx": 999}, dedupe_key="post:0", priority=10) is None

    claimed: list[int] = []

    async def worker() -> None:
        while True:
            job = await queue.claim_next_async()
            if job is None:
                return
            claimed.append(job["id"])
            await asyncio.sleep(0.002)
            queue.complete(job["id"])

    await asyncio.gather(worker(), worker())
    assert len(claimed) == 12
    assert len(set(claimed)) == 12
    assert queue.counts_by_status()["done"] == 12
    db.close()


def test_sqlite_cache_reports_messages_and_embeddings(tmp_path: Path) -> None:
    db = SqliteRadarDatabase(tmp_path / "features.db")
    cache = SqliteScrapeCache(db)
    now = datetime.now(tz=UTC)
    cache.put(
        provider="alfalfa/amazon-product-scraper",
        kind="search",
        cache_key="q:robot car",
        status="succeeded",
        cost_usd=Decimal("0.0056"),
        result={"items": [{"asin": "B0HPGZCSYD"}]},
        created_at=now - timedelta(days=2),
    )
    assert cache.get("q:robot car", ttl_days=7, now=now) is not None
    assert cache.get("q:robot car", ttl_days=1, now=now) is None

    reps = SqliteReportRepository(db)
    assert reps.has_sent("2026-12-26") is False
    assert reps.save_if_absent("2026-12-26", {"top": []}) is True
    assert reps.save_if_absent("2026-12-26", {"top": ["dup"]}) is False
    reps.mark_sent("2026-12-26", now)
    assert reps.has_sent("2026-12-26") is True

    ch_id = "ch-test-1"
    db.execute(
        "INSERT INTO channels (id, tg_chat_id, name, active, last_message_id, updated_at) VALUES (?, 123, 'Test', 1, 0, ?)",
        (ch_id, now.isoformat()),
    )
    msgs = SqliteMessageRepository(db)
    _, inserted1 = msgs.upsert_message(channel_id=ch_id, message_id=42, text="Rs 99/pc", posted_at=now)
    _, inserted2 = msgs.upsert_message(
        channel_id=ch_id, message_id=42, text="Rs 105/pc", posted_at=now, edited_at=now
    )
    assert inserted1 is True
    assert inserted2 is False
    assert msgs.get_last_message_id(123) == 42

    b1 = encode_embedding([1.0, 0.0, 0.0])
    b2 = encode_embedding([1.0, 0.0, 0.0])
    b3 = encode_embedding([0.0, 1.0, 0.0])
    assert pytest.approx(cosine_sim_blob(b1, b2), abs=1e-5) == 1.0
    assert pytest.approx(cosine_sim_blob(b1, b3), abs=1e-5) == 0.0
    db.close()


def test_fastapi_defaults_to_sqlite_when_no_database_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db_file = tmp_path / "app.db"
    monkeypatch.setenv("RADAR_SQLITE_PATH", str(db_file))
    monkeypatch.delenv("RADAR_STORAGE", raising=False)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("RADAR_DEV_NO_AUTH", raising=False)

    app = create_app(settings=_settings())
    with TestClient(app) as client:
        res = client.get("/api/product-research/health")
        assert res.status_code == 200
        assert res.json() == {
            "ok": True,
            "service": "aureon-product-radar",
            "storage": "sqlite",
        }
        assert client.get("/api/product-research/overview").status_code == 401
        login = client.post(
            "/api/product-research/auth/login",
            json={"password": "test-password-sqlite"},
        )
        assert login.status_code == 200
        assert client.get("/api/product-research/overview").json()["storage"] == "sqlite"
    assert db_file.exists()
