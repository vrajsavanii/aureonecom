"""Persistent local SQLite (WAL mode) storage backend for single-node Lightning AI deploys.

Zero cloud database required: stores all 13 CLAUDE.md section 12 entities in a single file
under product-research/data/radar.db on Lightning's 10 GB persistent disk.
"""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import threading
import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from typing import Any, Literal

import numpy as np

from radar.alerts import AlertThresholds, SystemSnapshot, evaluate_alerts
from radar.config import RadarSettings, load_settings
from radar.logging_utils import redact_string

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    tg_chat_id INTEGER UNIQUE NOT NULL,
    name TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    consent_note TEXT,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    grouped_id INTEGER,
    posted_at TEXT NOT NULL,
    edited_at TEXT,
    text TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    meta_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE (channel_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages (status, posted_at DESC);

CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    message_ref TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    phash TEXT,
    path TEXT NOT NULL,
    ocr_text TEXT,
    embedding_f32 BLOB,
    UNIQUE (message_ref, sha256)
);
CREATE INDEX IF NOT EXISTS idx_media_sha256 ON media (sha256);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    attributes_json TEXT NOT NULL DEFAULT '{}',
    text_embedding_f32 BLOB,
    status TEXT NOT NULL DEFAULT 'new',
    next_review_at TEXT,
    synthetic INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_products_status ON products (status, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    message_ref TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    price TEXT,
    unit TEXT,
    moq INTEGER,
    extraction_json TEXT NOT NULL DEFAULT '{}',
    observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_offers_product ON offers (product_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS research_runs (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    scoring_version TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_research_runs_product ON research_runs (product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scrape_runs (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    kind TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    external_run_id TEXT,
    status TEXT NOT NULL,
    cost_usd TEXT,
    result_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scrape_runs_cache ON scrape_runs (cache_key, created_at DESC);

CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
    asin TEXT NOT NULL,
    listing_json TEXT NOT NULL,
    detail_json TEXT,
    image_sim REAL,
    text_sim REAL,
    verdict TEXT NOT NULL,
    UNIQUE (run_id, asin)
);

CREATE TABLE IF NOT EXISTS estimates (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
    inputs_json TEXT NOT NULL,
    outputs_json TEXT NOT NULL,
    score REAL,
    flags_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_estimates_run ON estimates (run_id);

CREATE TABLE IF NOT EXISTS decisions (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    decision TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_product ON decisions (product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    dedupe_key TEXT UNIQUE,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    run_after TEXT NOT NULL,
    locked_at TEXT,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs (status, priority DESC, run_after ASC);

CREATE TABLE IF NOT EXISTS reports (
    report_date TEXT PRIMARY KEY,
    body_json TEXT NOT NULL,
    sent_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"""


def _utc_now() -> datetime:
    return datetime.now(tz=UTC)


def _utc_iso(dt: datetime | None = None) -> str:
    val = dt or _utc_now()
    if val.tzinfo is None:
        val = val.replace(tzinfo=UTC)
    return val.astimezone(UTC).isoformat()


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
    except ValueError:
        return None


def _display_inr(value: str | Decimal | None) -> str:
    if value is None:
        return "Unknown"
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    q = dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return f"\u20b9{int(q)}" if q == q.to_integral_value() else f"\u20b9{q}"


def _display_pct(value: str | Decimal | None) -> str:
    if value is None:
        return "Unknown"
    dec = value if isinstance(value, Decimal) else Decimal(str(value))
    pct = (dec * Decimal("100")).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    return f"{pct}%"


def _display_num(value: Any) -> str:
    return "Unknown" if value is None else str(value)


def default_sqlite_path() -> Path:
    """Resolve persistent SQLite path on Lightning's 10 GB disk."""
    env_override = os.getenv("RADAR_SQLITE_PATH", "").strip()
    if env_override:
        return Path(env_override)
    # src/radar/sqlite_store.py -> apps/worker/src/radar -> product-research/data/radar.db
    return Path(__file__).resolve().parents[4] / "data" / "radar.db"


def encode_embedding(vec: list[float] | np.ndarray | None) -> bytes | None:
    """Encode an embedding vector as compact little-endian float32 bytes."""
    if vec is None:
        return None
    arr = np.asarray(vec, dtype=np.float32)
    if arr.ndim != 1 or arr.size == 0:
        return None
    return arr.tobytes()


def decode_embedding(blob: bytes | None) -> np.ndarray | None:
    """Decode compact float32 bytes back to a 1D numpy vector."""
    if not blob:
        return None
    return np.frombuffer(blob, dtype=np.float32)


def cosine_sim_blob(blob_a: bytes | None, blob_b: bytes | None) -> float | None:
    """Compute exact cosine similarity between two BLOB-encoded float32 vectors."""
    a = decode_embedding(blob_a)
    b = decode_embedding(blob_b)
    if a is None or b is None or a.size != b.size or a.size == 0:
        return None
    norm_a = float(np.linalg.norm(a))
    norm_b = float(np.linalg.norm(b))
    if norm_a == 0.0 or norm_b == 0.0:
        return None
    return float(np.dot(a, b) / (norm_a * norm_b))


def _decimal_or_none(value: Any, field_name: str) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f"{field_name} cannot be a boolean")
    dec = Decimal(str(value))
    if not dec.is_finite():
        raise ValueError(f"{field_name} must be finite")
    if dec < Decimal("0"):
        raise ValueError(f"{field_name} cannot be negative")
    return dec


def _format_opp(raw: dict[str, Any]) -> dict[str, Any]:
    return {
        **raw,
        "cost_display": _display_inr(raw.get("cost_inr")),
        "market_price_display": _display_inr(raw.get("market_price_inr")),
        "net_profit_display": _display_inr(raw.get("net_profit_inr")),
        "margin_pct_display": _display_pct(raw.get("margin_pct")),
        "roi_pct_display": _display_pct(raw.get("roi_pct")),
        "score_display": _display_num(raw.get("score")),
        "demand_display": (
            raw.get("demand_text")
            if raw.get("demand_text")
            else (
                "Unknown (badge not shown; not zero sales)"
                if raw.get("demand_status") == "NOT_SHOWN"
                else "Unknown"
            )
        ),
        "close_matches_display": _display_num(raw.get("close_matches")),
        "median_reviews_display": _display_num(raw.get("median_reviews")),
        "flags": list(raw.get("flags") or []),
        "synthetic": bool(raw.get("synthetic", False)),
    }


class SqliteRadarDatabase:
    """Thread-safe WAL-mode SQLite connection manager with automatic schema init."""

    def __init__(self, db_path: Path | str | None = None) -> None:
        self.path = Path(db_path) if db_path is not None else default_sqlite_path()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(
            str(self.path),
            timeout=10.0,
            isolation_level=None,
            check_same_thread=False,
        )
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL;")
            self._conn.execute("PRAGMA synchronous=NORMAL;")
            self._conn.execute("PRAGMA foreign_keys=ON;")
            self._conn.execute("PRAGMA busy_timeout=5000;")
            self._conn.executescript(SCHEMA_SQL)

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def ping(self) -> bool:
        with self._lock:
            row = self._conn.execute("SELECT 1").fetchone()
            return bool(row and row[0] == 1)

    def list_tables(self) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
            return [str(r[0]) for r in rows]

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> sqlite3.Cursor:
        with self._lock:
            return self._conn.execute(sql, params)

    def executemany(self, sql: str, seq: list[tuple[Any, ...]]) -> sqlite3.Cursor:
        with self._lock:
            return self._conn.executemany(sql, seq)

    def fetchone(self, sql: str, params: tuple[Any, ...] = ()) -> sqlite3.Row | None:
        with self._lock:
            return self._conn.execute(sql, params).fetchone()

    def fetchall(self, sql: str, params: tuple[Any, ...] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self._conn.execute(sql, params).fetchall()

    def transaction(self, mode: Literal["IMMEDIATE", "DEFERRED"] = "IMMEDIATE") -> _SqliteTx:
        return _SqliteTx(self._conn, self._lock, mode)


class _SqliteTx:
    def __init__(
        self,
        conn: sqlite3.Connection,
        lock: threading.RLock,
        mode: Literal["IMMEDIATE", "DEFERRED"],
    ) -> None:
        self._conn = conn
        self._lock = lock
        self._mode = mode

    def __enter__(self) -> sqlite3.Connection:
        self._lock.acquire()
        try:
            self._conn.execute(f"BEGIN {self._mode}")
        except Exception:
            self._lock.release()
            raise
        return self._conn

    def __exit__(self, exc_type: Any, _exc: Any, _tb: Any) -> None:
        try:
            if exc_type is None:
                self._conn.execute("COMMIT")
            else:
                self._conn.execute("ROLLBACK")
        finally:
            self._lock.release()


class SqliteJobQueue:
    """Atomic single-node SQLite job queue (BEGIN IMMEDIATE mirrors SKIP LOCKED semantics)."""

    def __init__(self, db: SqliteRadarDatabase) -> None:
        self._db = db

    def enqueue(
        self,
        kind: str,
        payload: dict[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> int | None:
        run_after_iso = _utc_iso(run_after)
        payload_json = json.dumps(payload, default=str)
        with self._db.transaction("IMMEDIATE") as conn:
            if dedupe_key is not None:
                cur = conn.execute(
                    """
                    INSERT OR IGNORE INTO jobs (kind, payload_json, dedupe_key, priority, status, attempts, run_after)
                    VALUES (?, ?, ?, ?, 'queued', 0, ?)
                    """,
                    (kind, payload_json, dedupe_key, priority, run_after_iso),
                )
                return int(cur.lastrowid) if cur.rowcount == 1 else None
            cur = conn.execute(
                """
                INSERT INTO jobs (kind, payload_json, dedupe_key, priority, status, attempts, run_after)
                VALUES (?, ?, NULL, ?, 'queued', 0, ?)
                """,
                (kind, payload_json, priority, run_after_iso),
            )
            return int(cur.lastrowid)

    def claim_next(self, *, now: datetime | None = None) -> dict[str, Any] | None:
        now_iso = _utc_iso(now)
        with self._db.transaction("IMMEDIATE") as conn:
            row = conn.execute(
                """
                SELECT id, kind, payload_json, dedupe_key, priority, attempts
                FROM jobs
                WHERE status = 'queued' AND run_after <= ?
                ORDER BY priority DESC, run_after ASC, id ASC
                LIMIT 1
                """,
                (now_iso,),
            ).fetchone()
            if row is None:
                return None
            new_attempts = int(row["attempts"]) + 1
            conn.execute(
                """
                UPDATE jobs
                SET status = 'running', attempts = ?, locked_at = ?
                WHERE id = ?
                """,
                (new_attempts, now_iso, int(row["id"])),
            )
            return {
                "id": int(row["id"]),
                "kind": str(row["kind"]),
                "payload": json.loads(row["payload_json"]),
                "dedupe_key": row["dedupe_key"],
                "priority": int(row["priority"]),
                "attempts": new_attempts,
            }

    async def claim_next_async(self, *, now: datetime | None = None) -> dict[str, Any] | None:
        return await asyncio.to_thread(self.claim_next, now=now)

    def complete(self, job_id: int) -> None:
        with self._db.transaction("IMMEDIATE") as conn:
            conn.execute(
                "UPDATE jobs SET status = 'done', locked_at = NULL, last_error = NULL WHERE id = ?",
                (job_id,),
            )

    def fail(
        self,
        job_id: int,
        error: str,
        *,
        max_attempts: int = 5,
        base_backoff_seconds: int = 30,
        now: datetime | None = None,
    ) -> str:
        ref = now or _utc_now()
        safe_err = redact_string(error)[:1000]
        with self._db.transaction("IMMEDIATE") as conn:
            row = conn.execute("SELECT attempts FROM jobs WHERE id = ?", (job_id,)).fetchone()
            attempts = int(row["attempts"]) if row else max_attempts
            if attempts >= max_attempts:
                conn.execute(
                    "UPDATE jobs SET status = 'dead', locked_at = NULL, last_error = ? WHERE id = ?",
                    (safe_err, job_id),
                )
                return "dead"
            delay = min(3600, base_backoff_seconds * (2 ** max(0, attempts - 1)))
            run_after_iso = _utc_iso(ref + timedelta(seconds=delay))
            conn.execute(
                """
                UPDATE jobs
                SET status = 'queued', locked_at = NULL, run_after = ?, last_error = ?
                WHERE id = ?
                """,
                (run_after_iso, safe_err, job_id),
            )
            return "queued"

    def recover_stale_locks(
        self, *, stale_after_seconds: int = 300, now: datetime | None = None
    ) -> int:
        ref = now or _utc_now()
        cutoff_iso = _utc_iso(ref - timedelta(seconds=stale_after_seconds))
        with self._db.transaction("IMMEDIATE") as conn:
            cur = conn.execute(
                """
                UPDATE jobs
                SET status = 'queued', locked_at = NULL
                WHERE status = 'running' AND locked_at IS NOT NULL AND locked_at <= ?
                """,
                (cutoff_iso,),
            )
            return int(cur.rowcount)

    def counts_by_status(self) -> dict[str, int]:
        counts = {"queued": 0, "running": 0, "done": 0, "failed": 0, "dead": 0}
        for row in self._db.fetchall("SELECT status, COUNT(*) AS cnt FROM jobs GROUP BY status"):
            counts[str(row["status"])] = int(row["cnt"])
        return counts


class SqliteScrapeCache:
    """Persistent 7-day query / 14-day ASIN detail cache backed by scrape_runs."""

    def __init__(self, db: SqliteRadarDatabase) -> None:
        self._db = db

    def get(
        self, cache_key: str, *, ttl_days: int, now: datetime | None = None
    ) -> dict[str, Any] | None:
        ref = now or _utc_now()
        cutoff = _utc_iso(ref - timedelta(days=ttl_days))
        row = self._db.fetchone(
            """
            SELECT result_json, created_at, provider
            FROM scrape_runs
            WHERE cache_key = ? AND status = 'succeeded' AND created_at >= ?
            ORDER BY created_at DESC
            LIMIT 1
            """,
            (cache_key, cutoff),
        )
        if row is None or not row["result_json"]:
            return None
        return {
            "provider": str(row["provider"]),
            "created_at": str(row["created_at"]),
            "result": json.loads(row["result_json"]),
        }

    def put(
        self,
        *,
        provider: str,
        kind: str,
        cache_key: str,
        status: str,
        cost_usd: Decimal | None,
        result: Any = None,
        external_run_id: str | None = None,
        created_at: datetime | None = None,
    ) -> str:
        run_id = str(uuid.uuid4())
        with self._db.transaction("IMMEDIATE") as conn:
            conn.execute(
                """
                INSERT INTO scrape_runs (id, provider, kind, cache_key, external_run_id, status, cost_usd, result_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    provider,
                    kind,
                    cache_key,
                    external_run_id,
                    status,
                    str(cost_usd) if cost_usd is not None else None,
                    json.dumps(result, default=str) if result is not None else None,
                    _utc_iso(created_at),
                ),
            )
        return run_id


class SqliteReportRepository:
    """Idempotent daily report store preventing resends after Lightning restarts."""

    def __init__(self, db: SqliteRadarDatabase) -> None:
        self._db = db

    def has_sent(self, report_date: date | str) -> bool:
        key = report_date.isoformat() if isinstance(report_date, date) else str(report_date)
        row = self._db.fetchone(
            "SELECT sent_at FROM reports WHERE report_date = ?", (key,)
        )
        return bool(row and row["sent_at"])

    def save_if_absent(self, report_date: date | str, body: dict[str, Any]) -> bool:
        key = report_date.isoformat() if isinstance(report_date, date) else str(report_date)
        with self._db.transaction("IMMEDIATE") as conn:
            cur = conn.execute(
                "INSERT OR IGNORE INTO reports (report_date, body_json, sent_at) VALUES (?, ?, NULL)",
                (key, json.dumps(body, default=str)),
            )
            return cur.rowcount == 1

    def mark_sent(self, report_date: date | str, sent_at: datetime | None = None) -> None:
        key = report_date.isoformat() if isinstance(report_date, date) else str(report_date)
        with self._db.transaction("IMMEDIATE") as conn:
            conn.execute(
                "UPDATE reports SET sent_at = ? WHERE report_date = ?",
                (_utc_iso(sent_at), key),
            )


class SqliteMessageRepository:
    """Persistent read-only Telegram message store tracking edits and last_message_id."""

    def __init__(self, db: SqliteRadarDatabase) -> None:
        self._db = db

    def get_last_message_id(self, tg_chat_id: int) -> int:
        row = self._db.fetchone(
            "SELECT last_message_id FROM channels WHERE tg_chat_id = ?", (tg_chat_id,)
        )
        return int(row["last_message_id"]) if row else 0

    def upsert_message(
        self,
        *,
        channel_id: str,
        message_id: int,
        text: str | None,
        posted_at: datetime,
        grouped_id: int | None = None,
        edited_at: datetime | None = None,
        status: str = "new",
    ) -> tuple[str, bool]:
        msg_uuid = str(uuid.uuid4())
        with self._db.transaction("IMMEDIATE") as conn:
            existing = conn.execute(
                "SELECT id FROM messages WHERE channel_id = ? AND message_id = ?",
                (channel_id, message_id),
            ).fetchone()
            if existing is not None:
                conn.execute(
                    """
                    UPDATE messages
                    SET text = COALESCE(?, text),
                        edited_at = COALESCE(?, edited_at),
                        grouped_id = COALESCE(?, grouped_id)
                    WHERE id = ?
                    """,
                    (
                        text,
                        _utc_iso(edited_at) if edited_at is not None else None,
                        grouped_id,
                        str(existing["id"]),
                    ),
                )
                return str(existing["id"]), False
            conn.execute(
                """
                INSERT INTO messages (id, channel_id, message_id, grouped_id, posted_at, edited_at, text, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    msg_uuid,
                    channel_id,
                    message_id,
                    grouped_id,
                    _utc_iso(posted_at),
                    _utc_iso(edited_at) if edited_at is not None else None,
                    text,
                    status,
                ),
            )
            conn.execute(
                """
                UPDATE channels
                SET last_message_id = MAX(last_message_id, ?),
                    updated_at = ?
                WHERE id = ?
                """,
                (message_id, _utc_iso(), channel_id),
            )
            return msg_uuid, True


class SqliteRadarState:
    """Persistent RadarStateProtocol implementation backed by local SQLite (WAL)."""

    storage_name = "sqlite"

    def __init__(
        self,
        db: SqliteRadarDatabase,
        *,
        settings: RadarSettings | None = None,
        seed_demo: bool = False,
    ) -> None:
        self._db = db
        self._settings = settings or load_settings()
        self.jobs = SqliteJobQueue(db)
        self.cache = SqliteScrapeCache(db)
        self.reports = SqliteReportRepository(db)
        self.messages = SqliteMessageRepository(db)
        self.demo_mode = bool(seed_demo)
        self._ensure_defaults()
        if seed_demo:
            self._seed_demo_if_empty()

    def _ensure_defaults(self) -> None:
        now_iso = _utc_iso()
        if self._get_setting("paused") is None:
            self._set_setting("paused", False)
        if self._get_setting("thresholds") is None:
            self._set_setting(
                "thresholds",
                {
                    "min_margin_pct": str(self._settings.yaml_defaults.gates.min_margin_pct),
                    "min_net_inr": str(self._settings.yaml_defaults.gates.min_net_inr),
                    "max_unit_cost_inr": (
                        str(self._settings.max_unit_cost)
                        if self._settings.max_unit_cost is not None
                        else (
                            str(self._settings.yaml_defaults.budget.max_unit_cost_inr)
                            if self._settings.yaml_defaults.budget.max_unit_cost_inr is not None
                            else None
                        )
                    ),
                    "reeval_min_score": str(self._settings.yaml_defaults.reeval.min_score),
                    "reeval_days": self._settings.yaml_defaults.reeval.min_age_days,
                    "reeval_price_move_pct": str(
                        self._settings.yaml_defaults.reeval.min_price_move_pct
                    ),
                },
            )
        if self._get_setting("budget") is None:
            self._set_setting(
                "budget",
                {
                    "monthly_credit_usd": str(self._settings.monthly_credit_usd),
                    "alert_threshold_pct": str(
                        self._settings.yaml_defaults.budget.alert_threshold_pct
                    ),
                },
            )
        if self._get_setting("worker_heartbeat") is None:
            self._set_setting(
                "worker_heartbeat",
                {"last_seen_at": now_iso, "last_ingest_at": now_iso},
            )
        if self._get_setting("circuit_breaker") is None:
            self._set_setting(
                "circuit_breaker",
                {
                    "state": "closed",
                    "open": False,
                    "consecutive_failures": 0,
                    "threshold": self._settings.yaml_defaults.provider.circuit_breaker_failures,
                    "provider": self._settings.apify_primary_actor,
                    "last_error": None,
                    "opened_at": None,
                },
            )

    def _seed_demo_if_empty(self) -> None:
        row = self._db.fetchone("SELECT COUNT(*) AS cnt FROM products")
        if row and int(row["cnt"]) > 0:
            return
        now_iso = _utc_iso()
        with self._db.transaction("IMMEDIATE") as conn:
            ch_id = "demo-ch-1"
            conn.execute(
                """
                INSERT OR IGNORE INTO channels (id, tg_chat_id, name, active, consent_note, last_message_id, updated_at)
                VALUES (?, ?, ?, 0, ?, 0, ?)
                """,
                (
                    ch_id,
                    -1000000000001,
                    "[SYNTHETIC DEMO] Sample Supplier Feed",
                    "Synthetic demo entry \u2014 inactive",
                    now_iso,
                ),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO products (id, title, attributes_json, status, synthetic, created_at)
                VALUES (?, ?, '{}', 'qualified', 1, ?)
                """,
                ("demo-prod-1", "[SYNTHETIC DEMO] Stainless Steel Desk Organizer", now_iso),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO messages (id, channel_id, message_id, posted_at, text, status)
                VALUES (?, ?, 1001, ?, ?, 'extracted')
                """,
                (
                    "demo-msg-1",
                    ch_id,
                    now_iso,
                    "[SYNTHETIC DEMO] Steel desk organizer rate Rs 140/pc MOQ 10",
                ),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO offers (id, product_id, message_ref, price, unit, moq, extraction_json, observed_at)
                VALUES (?, ?, ?, '140.00', 'per_piece', 10, '{}', ?)
                """,
                ("demo-off-1", "demo-prod-1", "demo-msg-1", now_iso),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO research_runs (id, product_id, trigger, status, scoring_version, created_at)
                VALUES (?, ?, 'synthetic_demo', 'done', 'v1.0', ?)
                """,
                ("demo-run-1", "demo-prod-1", now_iso),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO estimates (id, run_id, inputs_json, outputs_json, score, flags_json)
                VALUES (?, ?, ?, ?, 76.0, '["synthetic_demo"]')
                """,
                (
                    "demo-est-1",
                    "demo-run-1",
                    json.dumps(
                        {
                            "cost_inr": "140.00",
                            "market_price_inr": "499.00",
                            "note": "CLAUDE.md section 10 synthetic example",
                        }
                    ),
                    json.dumps(
                        {
                            "status": "synthetic_demo",
                            "price_basis": "exact",
                            "net_profit_inr": "112.60",
                            "margin_pct": "0.226",
                            "roi_pct": "0.751",
                            "data_completeness": 0.85,
                            "demand_status": "NOT_CHECKED",
                        }
                    ),
                ),
            )
            conn.execute(
                """
                INSERT OR IGNORE INTO messages (id, channel_id, message_id, posted_at, text, status)
                VALUES (?, ?, 1002, ?, ?, 'unclear_price')
                """,
                (
                    "demo-held-1",
                    ch_id,
                    now_iso,
                    "[SYNTHETIC DEMO] Rate 90/110 per pc depending on colour",
                ),
            )

    def _get_setting(self, key: str, default: Any = None) -> Any:
        row = self._db.fetchone("SELECT value_json FROM settings WHERE key = ?", (key,))
        if row is None:
            return default
        try:
            return json.loads(row["value_json"])
        except Exception:
            return default

    def _set_setting(self, key: str, value: Any) -> None:
        serialized = json.dumps(value, default=str)
        with self._db.transaction("IMMEDIATE") as conn:
            conn.execute(
                """
                INSERT INTO settings (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
                """,
                (key, serialized, _utc_iso()),
            )

    def _credit_summary(self) -> dict[str, Any]:
        budget = self._get_setting("budget", {}) or {}
        limit = Decimal(str(budget.get("monthly_credit_usd") or self._settings.monthly_credit_usd))
        alert_pct = Decimal(
            str(
                budget.get("alert_threshold_pct")
                or self._settings.yaml_defaults.budget.alert_threshold_pct
            )
        )
        rows = self._db.fetchall("SELECT cost_usd FROM scrape_runs WHERE cost_usd IS NOT NULL")
        spent = sum((Decimal(str(r["cost_usd"])) for r in rows), Decimal("0"))
        remaining = max(Decimal("0"), limit - spent)
        used_pct = (spent / limit) if limit > Decimal("0") else Decimal("0")
        return {
            "monthly_limit_usd": str(limit.quantize(Decimal("0.01"))),
            "spent_usd": str(spent.quantize(Decimal("0.0001"))),
            "remaining_usd": str(remaining.quantize(Decimal("0.01"))),
            "used_pct": float(used_pct.quantize(Decimal("0.0001"))),
            "warning_80pct": used_pct >= alert_pct,
        }

    def _build_alerts(self, rate_card: dict[str, Any]) -> list[dict[str, Any]]:
        hb = self._get_setting("worker_heartbeat", {}) or {}
        cb = self._get_setting("circuit_breaker", {}) or {}
        paused = bool(self._get_setting("paused", False))
        counts = self.jobs.counts_by_status()
        credit = self._credit_summary()
        budget = self._get_setting("budget", {}) or {}
        alert_pct = Decimal(
            str(
                budget.get("alert_threshold_pct")
                or self._settings.yaml_defaults.budget.alert_threshold_pct
            )
        )
        eff_raw = rate_card.get("effective_date")
        events = evaluate_alerts(
            SystemSnapshot(
                now=_utc_now(),
                last_ingest_at=_parse_iso(hb.get("last_ingest_at") if isinstance(hb, dict) else None),
                dead_jobs_count=int(counts.get("dead", 0)),
                circuit_breaker_open=bool(cb.get("open", False)) if isinstance(cb, dict) else False,
                circuit_breaker_provider=cb.get("provider") if isinstance(cb, dict) else None,
                circuit_breaker_error=cb.get("last_error") if isinstance(cb, dict) else None,
                monthly_credit_usd=Decimal(credit["monthly_limit_usd"]),
                monthly_spent_usd=Decimal(credit["spent_usd"]),
                rate_card_effective_date=date.fromisoformat(eff_raw) if eff_raw else None,
                paused=paused,
            ),
            thresholds=AlertThresholds(
                credit_warning_pct=alert_pct,
                rate_card_max_age_days=int(rate_card.get("max_age_days", 90)),
            ),
        )
        return [ev.to_dict() for ev in events]

    def _load_all_opportunity_rows(self) -> list[dict[str, Any]]:
        rows = self._db.fetchall(
            """
            SELECT p.id, p.title, p.status, p.synthetic, p.created_at
            FROM products p
            ORDER BY p.created_at DESC
            """
        )
        out: list[dict[str, Any]] = []
        for row in rows:
            pid = str(row["id"])
            lr = self._db.fetchone(
                "SELECT id FROM research_runs WHERE product_id = ? ORDER BY created_at DESC LIMIT 1",
                (pid,),
            )
            est = (
                self._db.fetchone(
                    "SELECT inputs_json, outputs_json, score, flags_json FROM estimates WHERE run_id = ? LIMIT 1",
                    (str(lr["id"]),),
                )
                if lr is not None
                else None
            )
            dec = self._db.fetchone(
                "SELECT decision FROM decisions WHERE product_id = ? ORDER BY created_at DESC LIMIT 1",
                (pid,),
            )
            inputs = json.loads(est["inputs_json"]) if est and est["inputs_json"] else {}
            outputs = json.loads(est["outputs_json"]) if est and est["outputs_json"] else {}
            flags = json.loads(est["flags_json"]) if est and est["flags_json"] else []
            out.append(
                _format_opp(
                    {
                        "id": pid,
                        "title": str(row["title"]),
                        "status": str(row["status"]),
                        "created_at": str(row["created_at"]),
                        "score": float(est["score"]) if est and est["score"] is not None else None,
                        "data_completeness": outputs.get("data_completeness"),
                        "cost_inr": inputs.get("cost_inr"),
                        "market_price_inr": inputs.get("market_price_inr"),
                        "price_basis": outputs.get("price_basis"),
                        "net_profit_inr": outputs.get("net_profit_inr"),
                        "margin_pct": outputs.get("margin_pct"),
                        "roi_pct": outputs.get("roi_pct"),
                        "demand_status": outputs.get("demand_status"),
                        "demand_text": outputs.get("demand_text"),
                        "asin": outputs.get("asin"),
                        "amazon_url": outputs.get("amazon_url"),
                        "scraped_at": outputs.get("scraped_at"),
                        "close_matches": outputs.get("close_matches"),
                        "median_reviews": outputs.get("median_reviews"),
                        "flags": list(flags),
                        "latest_decision": str(dec["decision"]) if dec else None,
                        "synthetic": bool(row["synthetic"]),
                    }
                )
            )
        return out

    async def get_overview(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        paused = bool(self._get_setting("paused", False))
        items = self._load_all_opportunity_rows()
        qualifying = [r for r in items if r.get("status") == "qualified"]
        qualifying.sort(
            key=lambda r: (r.get("score") is not None, r.get("score") or -1), reverse=True
        )
        approved_count = sum(1 for r in items if r.get("latest_decision") == "approve")
        scraped_row = self._db.fetchone(
            "SELECT COUNT(*) AS cnt FROM scrape_runs WHERE status = 'succeeded'"
        )
        rep_row = self._db.fetchone(
            "SELECT MAX(report_date) AS dt FROM reports WHERE sent_at IS NOT NULL"
        )
        counts = self.jobs.counts_by_status()
        held = await self.list_held()
        hb = self._get_setting("worker_heartbeat", {}) or {}
        return {
            "storage": self.storage_name,
            "demo_mode": self.demo_mode,
            "paused": paused,
            "kpis": {
                "new_count": len(items),
                "duplicate_count": 0,
                "scraped_count": int(scraped_row["cnt"]) if scraped_row else 0,
                "waiting_count": int(counts.get("queued", 0)),
                "held_count": held["counts"]["total"],
                "qualified_count": len(qualifying),
                "approved_count": approved_count,
                "total_products": len(items),
            },
            "top_opportunities": qualifying[:5],
            "credit": self._credit_summary(),
            "waiting_count": int(counts.get("queued", 0)),
            "active_alerts": self._build_alerts(rate_card),
            "last_report_date": str(rep_row["dt"]) if rep_row and rep_row["dt"] else None,
            "last_heartbeat_at": hb.get("last_seen_at") if isinstance(hb, dict) else None,
            "rate_card_missing_count": len(rate_card.get("missing_fields") or []),
            "rate_card_stale": bool(rate_card.get("is_stale", False)),
        }

    async def list_opportunities(
        self,
        *,
        search: str | None = None,
        min_score: Decimal | None = None,
        flag: str | None = None,
        status_filter: str | None = None,
        decision: str | None = None,
        sort: str = "score_desc",
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        rows = self._load_all_opportunity_rows()
        if search:
            needle = search.strip().lower()
            rows = [r for r in rows if needle in str(r.get("title", "")).lower()]
        if min_score is not None:
            rows = [
                r
                for r in rows
                if r.get("score") is not None and Decimal(str(r["score"])) >= min_score
            ]
        if flag:
            rows = [r for r in rows if flag in (r.get("flags") or [])]
        if status_filter:
            rows = [r for r in rows if r.get("status") == status_filter]
        if decision:
            rows = [r for r in rows if r.get("latest_decision") == decision]

        if sort == "net_desc":
            rows.sort(
                key=lambda r: (
                    r.get("net_profit_inr") is not None,
                    Decimal(str(r["net_profit_inr"]))
                    if r.get("net_profit_inr") is not None
                    else Decimal("-999999"),
                ),
                reverse=True,
            )
        elif sort == "margin_desc":
            rows.sort(
                key=lambda r: (
                    r.get("margin_pct") is not None,
                    Decimal(str(r["margin_pct"]))
                    if r.get("margin_pct") is not None
                    else Decimal("-999"),
                ),
                reverse=True,
            )
        elif sort == "newest":
            rows.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
        else:
            rows.sort(
                key=lambda r: (
                    r.get("score") is not None,
                    Decimal(str(r["score"])) if r.get("score") is not None else Decimal("-1"),
                ),
                reverse=True,
            )
        total = len(rows)
        return {
            "items": rows[offset : offset + limit],
            "total": total,
            "limit": limit,
            "offset": offset,
            "demo_mode": self.demo_mode,
            "scoring_version": self._settings.yaml_defaults.scoring_version,
        }

    async def get_product_detail(self, product_id: str) -> dict[str, Any] | None:
        prod = self._db.fetchone(
            "SELECT id, title, status, attributes_json, synthetic, created_at FROM products WHERE id = ?",
            (product_id,),
        )
        if prod is None:
            return None
        items = [r for r in self._load_all_opportunity_rows() if r["id"] == product_id]
        formatted = items[0]
        offer_rows = self._db.fetchall(
            """
            SELECT m.message_id, m.posted_at, m.text, c.name, o.price, o.unit, o.observed_at
            FROM offers o
            JOIN messages m ON m.id = o.message_ref
            JOIN channels c ON c.id = m.channel_id
            WHERE o.product_id = ?
            ORDER BY o.observed_at DESC
            """,
            (product_id,),
        )
        runs = self._db.fetchall(
            "SELECT id, trigger, status, scoring_version, created_at FROM research_runs WHERE product_id = ? ORDER BY created_at DESC",
            (product_id,),
        )
        latest_run_id = str(runs[0]["id"]) if runs else None
        match_rows = (
            self._db.fetchall(
                "SELECT asin, listing_json, detail_json, image_sim, text_sim, verdict FROM matches WHERE run_id = ?",
                (latest_run_id,),
            )
            if latest_run_id
            else []
        )
        est_row = (
            self._db.fetchone(
                "SELECT inputs_json, outputs_json, score, flags_json FROM estimates WHERE run_id = ? LIMIT 1",
                (latest_run_id,),
            )
            if latest_run_id
            else None
        )
        dec_rows = self._db.fetchall(
            "SELECT decision, note, created_at FROM decisions WHERE product_id = ? ORDER BY created_at DESC",
            (product_id,),
        )
        return {
            "product": {
                **{
                    k: formatted.get(k)
                    for k in (
                        "id",
                        "title",
                        "status",
                        "score",
                        "score_display",
                        "data_completeness",
                        "cost_inr",
                        "cost_display",
                        "market_price_inr",
                        "market_price_display",
                        "price_basis",
                        "net_profit_inr",
                        "net_profit_display",
                        "margin_pct",
                        "margin_pct_display",
                        "roi_pct",
                        "roi_pct_display",
                        "demand_status",
                        "demand_display",
                        "flags",
                        "latest_decision",
                        "created_at",
                        "synthetic",
                    )
                },
                "attributes": json.loads(prod["attributes_json"] or "{}"),
            },
            "supplier_posts": [
                {
                    "channel_name": r["name"],
                    "message_id": int(r["message_id"]),
                    "posted_at": str(r["posted_at"]),
                    "text": r["text"],
                }
                for r in offer_rows
            ],
            "price_history": [
                {
                    "price": r["price"],
                    "unit": r["unit"],
                    "observed_at": str(r["observed_at"]),
                }
                for r in offer_rows
            ],
            "matches": [
                {
                    "asin": str(r["asin"]),
                    "listing": json.loads(r["listing_json"]),
                    "detail": json.loads(r["detail_json"]) if r["detail_json"] else None,
                    "image_sim": r["image_sim"],
                    "text_sim": r["text_sim"],
                    "verdict": str(r["verdict"]),
                }
                for r in match_rows
            ],
            "estimate": (
                {
                    "status": json.loads(est_row["outputs_json"]).get("status", "unknown"),
                    "inputs": json.loads(est_row["inputs_json"]),
                    "outputs": json.loads(est_row["outputs_json"]),
                }
                if est_row
                else {"status": "unknown", "inputs": {}, "outputs": {}}
            ),
            "research_runs": [
                {
                    "id": str(r["id"]),
                    "trigger": str(r["trigger"]),
                    "status": str(r["status"]),
                    "scoring_version": str(r["scoring_version"]),
                    "created_at": str(r["created_at"]),
                }
                for r in runs
            ],
            "decisions": [
                {
                    "decision": str(r["decision"]),
                    "note": r["note"],
                    "created_at": str(r["created_at"]),
                }
                for r in dec_rows
            ],
            "flags": formatted["flags"],
            "synthetic": formatted["synthetic"],
        }

    async def record_decision(
        self, product_id: str, decision: str, note: str | None
    ) -> dict[str, Any] | None:
        ts = _utc_now()
        ts_iso = _utc_iso(ts)
        with self._db.transaction("IMMEDIATE") as conn:
            row = conn.execute("SELECT id FROM products WHERE id = ?", (product_id,)).fetchone()
            if row is None:
                return None
            conn.execute(
                "INSERT INTO decisions (id, product_id, decision, note, created_at) VALUES (?, ?, ?, ?, ?)",
                (str(uuid.uuid4()), product_id, decision, note, ts_iso),
            )
            if decision in {"approve", "reject", "watch"}:
                conn.execute("UPDATE products SET status = ? WHERE id = ?", (decision, product_id))
        queued_job_id: int | None = None
        if decision == "re_research":
            queued_job_id = self.jobs.enqueue(
                "research_product",
                {"product_id": product_id, "trigger": "owner_request", "note": note},
                dedupe_key=f"owner_reresearch:{product_id}:{ts.strftime('%Y%m%d%H')}",
                priority=10,
            )
        return {
            "ok": True,
            "product_id": product_id,
            "decision": decision,
            "queued_job_id": queued_job_id,
            "recorded_at": ts_iso,
        }

    async def list_held(self, *, reason: str | None = None) -> dict[str, Any]:
        rows = self._db.fetchall(
            """
            SELECT m.id, m.message_id, m.posted_at, m.text, m.status, c.name
            FROM messages m
            JOIN channels c ON c.id = m.channel_id
            WHERE m.status IN ('unclear_price', 'missing_price', 'possible_duplicate', 'held')
            ORDER BY m.posted_at DESC
            LIMIT 200
            """
        )
        all_items = [
            {
                "id": str(r["id"]),
                "message_id": int(r["message_id"]),
                "posted_at": str(r["posted_at"]),
                "text": r["text"],
                "reason": str(r["status"]),
                "channel_name": r["name"],
            }
            for r in rows
        ]
        counts = {
            "unclear_price": sum(1 for x in all_items if x["reason"] == "unclear_price"),
            "missing_price": sum(1 for x in all_items if x["reason"] == "missing_price"),
            "possible_duplicate": sum(1 for x in all_items if x["reason"] == "possible_duplicate"),
            "total": len(all_items),
        }
        items = [x for x in all_items if x["reason"] == reason] if reason else all_items
        return {"items": items, "counts": counts}

    async def list_channels(self) -> list[dict[str, Any]]:
        rows = self._db.fetchall(
            "SELECT id, tg_chat_id, name, active, consent_note, last_message_id, updated_at FROM channels ORDER BY name ASC"
        )
        return [
            {
                "id": str(r["id"]),
                "tg_chat_id": int(r["tg_chat_id"]),
                "name": r["name"],
                "active": bool(r["active"]),
                "consent_note": r["consent_note"],
                "last_message_id": int(r["last_message_id"] or 0),
                "updated_at": str(r["updated_at"]),
            }
            for r in rows
        ]

    async def create_channel(self, payload: Any) -> dict[str, Any]:
        from fastapi import HTTPException, status

        ch_id = str(uuid.uuid4())
        now_iso = _utc_iso()
        try:
            with self._db.transaction("IMMEDIATE") as conn:
                conn.execute(
                    """
                    INSERT INTO channels (id, tg_chat_id, name, active, consent_note, last_message_id, updated_at)
                    VALUES (?, ?, ?, ?, ?, 0, ?)
                    """,
                    (
                        ch_id,
                        int(payload.tg_chat_id),
                        payload.name,
                        1 if payload.active else 0,
                        payload.consent_note,
                        now_iso,
                    ),
                )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Channel with this tg_chat_id already exists",
            ) from exc
        return {
            "id": ch_id,
            "tg_chat_id": int(payload.tg_chat_id),
            "name": payload.name,
            "active": bool(payload.active),
            "consent_note": payload.consent_note,
            "last_message_id": 0,
            "updated_at": now_iso,
        }

    async def update_channel(self, channel_id: str, payload: Any) -> dict[str, Any] | None:
        now_iso = _utc_iso()
        with self._db.transaction("IMMEDIATE") as conn:
            existing = conn.execute(
                "SELECT id, tg_chat_id, name, active, consent_note, last_message_id FROM channels WHERE id = ?",
                (channel_id,),
            ).fetchone()
            if existing is None:
                return None
            new_name = payload.name if payload.name is not None else existing["name"]
            new_active = (1 if payload.active else 0) if payload.active is not None else int(existing["active"])
            new_note = payload.consent_note if payload.consent_note is not None else existing["consent_note"]
            conn.execute(
                "UPDATE channels SET name = ?, active = ?, consent_note = ?, updated_at = ? WHERE id = ?",
                (new_name, new_active, new_note, now_iso, channel_id),
            )
            return {
                "id": str(existing["id"]),
                "tg_chat_id": int(existing["tg_chat_id"]),
                "name": new_name,
                "active": bool(new_active),
                "consent_note": new_note,
                "last_message_id": int(existing["last_message_id"] or 0),
                "updated_at": now_iso,
            }

    async def get_settings(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        paused = bool(self._get_setting("paused", False))
        thresholds = self._get_setting("thresholds", {}) or {}
        budget = self._get_setting("budget", {}) or {}
        return {
            "storage": self.storage_name,
            "db_path": str(self._db.path.name),
            "paused": paused,
            "thresholds": thresholds,
            "budget": {**budget, **self._credit_summary()},
            "rate_card": rate_card,
        }

    async def update_settings(self, payload: Any, rate_card: dict[str, Any]) -> dict[str, Any]:
        current = await self.get_settings(rate_card)
        if payload.paused is not None:
            self._set_setting("paused", bool(payload.paused))
        thresholds = dict(current["thresholds"])
        for field_name in (
            "min_margin_pct",
            "min_net_inr",
            "max_unit_cost_inr",
            "reeval_min_score",
            "reeval_price_move_pct",
        ):
            raw_val = getattr(payload, field_name)
            if raw_val is not None:
                thresholds[field_name] = str(_decimal_or_none(raw_val, field_name))
        if payload.reeval_days is not None:
            thresholds["reeval_days"] = payload.reeval_days
        self._set_setting("thresholds", thresholds)
        budget = dict(self._get_setting("budget", {}) or {})
        if payload.monthly_credit_usd is not None:
            budget["monthly_credit_usd"] = str(
                _decimal_or_none(payload.monthly_credit_usd, "monthly_credit_usd")
            )
        if payload.alert_threshold_pct is not None:
            pct = _decimal_or_none(payload.alert_threshold_pct, "alert_threshold_pct")
            if pct is not None and pct > Decimal("1"):
                raise ValueError("alert_threshold_pct must be between 0 and 1")
            budget["alert_threshold_pct"] = str(pct)
        self._set_setting("budget", budget)
        return await self.get_settings(rate_card)

    async def get_system(self, rate_card: dict[str, Any]) -> dict[str, Any]:
        err_rows = self._db.fetchall(
            "SELECT id, kind, last_error, locked_at FROM jobs WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 25"
        )
        spend_rows = self._db.fetchall(
            "SELECT provider, kind, status, cost_usd, external_run_id, created_at FROM scrape_runs ORDER BY created_at DESC LIMIT 100"
        )
        hb = self._get_setting("worker_heartbeat", {}) or {}
        cb = self._get_setting("circuit_breaker", {"state": "closed", "open": False}) or {}
        paused = bool(self._get_setting("paused", False))
        return {
            "storage": self.storage_name,
            "db_path": str(self._db.path.name),
            "paused": paused,
            "jobs_by_status": self.jobs.counts_by_status(),
            "recent_errors": [
                {
                    "job_id": int(r["id"]),
                    "source": str(r["kind"]),
                    "message": redact_string(str(r["last_error"])),
                    "at": r["locked_at"],
                }
                for r in err_rows
            ],
            "spend_ledger": {
                **self._credit_summary(),
                "entries": [
                    {
                        "provider": str(r["provider"]),
                        "kind": str(r["kind"]),
                        "status": str(r["status"]),
                        "cost_usd": r["cost_usd"],
                        "external_run_id": r["external_run_id"],
                        "created_at": str(r["created_at"]),
                    }
                    for r in spend_rows
                ],
            },
            "circuit_breaker": {
                **(cb if isinstance(cb, dict) else {}),
                "last_error": (
                    redact_string(str(cb["last_error"]))
                    if isinstance(cb, dict) and cb.get("last_error")
                    else None
                ),
            },
            "heartbeat": {
                "last_heartbeat_at": hb.get("last_seen_at") if isinstance(hb, dict) else None,
                "last_ingest_at": hb.get("last_ingest_at") if isinstance(hb, dict) else None,
            },
            "alerts": self._build_alerts(rate_card),
        }
