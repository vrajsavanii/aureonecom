#!/usr/bin/env python3
"""Standalone CLI heartbeat checker for AUREON Product Radar.

Exits 0 when healthy, 1 when unhealthy (stale heartbeat, dead jobs, DB error,
or open circuit breaker when requested), and 2 on invalid configuration.
Never prints DATABASE_URL or secrets.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

_URI_PASS_RE = re.compile(
    r"(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@]+:)([^/\s]+)(@[^/\s:@]+(?::\d+)?(?:/|\b|$))"
)


def _redact(text: str) -> str:
    return _URI_PASS_RE.sub(r"\1[REDACTED]\3", text)


def _parse_iso(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        dt = datetime.fromisoformat(raw)
        return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return None


def evaluate_health_state(
    state: Mapping[str, Any],
    *,
    now: datetime | None = None,
    max_heartbeat_age_seconds: int = 1800,
    max_dead_jobs: int = 0,
    fail_on_circuit_open: bool = False,
) -> dict[str, Any]:
    """Evaluate a health dictionary and return structured verdict."""
    ts = now if now is not None else datetime.now(tz=UTC)
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=UTC)
    issues: list[str] = []

    if not state.get("db_ok", True):
        issues.append("db_unreachable")

    last_seen = _parse_iso(state.get("last_heartbeat_at"))
    heartbeat_age_seconds: float | None = None
    if last_seen is None:
        issues.append("heartbeat_missing")
    else:
        heartbeat_age_seconds = (ts - last_seen).total_seconds()
        if (ts - last_seen) > timedelta(seconds=max_heartbeat_age_seconds):
            issues.append(
                f"heartbeat_stale ({int(heartbeat_age_seconds)}s > {max_heartbeat_age_seconds}s)"
            )

    dead_jobs = int(state.get("dead_jobs", 0) or 0)
    if dead_jobs > max_dead_jobs:
        issues.append(f"dead_jobs ({dead_jobs} > {max_dead_jobs})")

    circuit_open = bool(state.get("circuit_breaker_open", False))
    if fail_on_circuit_open and circuit_open:
        issues.append("circuit_breaker_open")

    return {
        "ok": len(issues) == 0,
        "checked_at": ts.isoformat(),
        "heartbeat_age_seconds": heartbeat_age_seconds,
        "dead_jobs": dead_jobs,
        "circuit_breaker_open": circuit_open,
        "issues": issues,
    }


def _fetch_postgres_state(database_url: str) -> dict[str, Any]:
    try:
        import psycopg
    except ImportError as exc:
        raise RuntimeError("psycopg is required for live Postgres healthchecks") from exc

    with psycopg.connect(database_url, connect_timeout=5) as conn, conn.cursor() as cur:
        cur.execute("SELECT 1")
        row = cur.fetchone()
        db_ok = bool(row and row[0] == 1)

        cur.execute("SELECT value FROM settings WHERE key = 'worker_heartbeat'")
        hb_row = cur.fetchone()
        last_heartbeat_at = None
        if hb_row and isinstance(hb_row[0], dict):
            last_heartbeat_at = hb_row[0].get("last_seen_at")

        cur.execute("SELECT COUNT(*) FROM jobs WHERE status = 'dead'")
        dead_row = cur.fetchone()
        dead_jobs = int(dead_row[0]) if dead_row else 0

        cur.execute("SELECT value FROM settings WHERE key = 'circuit_breaker'")
        cb_row = cur.fetchone()
        cb_open = bool(cb_row and isinstance(cb_row[0], dict) and cb_row[0].get("open"))

    return {
        "db_ok": db_ok,
        "last_heartbeat_at": last_heartbeat_at,
        "dead_jobs": dead_jobs,
        "circuit_breaker_open": cb_open,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AUREON Product Radar heartbeat checker")
    parser.add_argument(
        "--state-json",
        type=Path,
        default=None,
        help="Optional JSON file with health state for offline checks",
    )
    parser.add_argument(
        "--max-heartbeat-age-seconds",
        type=int,
        default=1800,
        help="Maximum allowed age for worker heartbeat in seconds (default: 1800)",
    )
    parser.add_argument(
        "--max-dead-jobs",
        type=int,
        default=0,
        help="Maximum allowed dead jobs before failing (default: 0)",
    )
    parser.add_argument(
        "--fail-on-circuit-open",
        action="store_true",
        help="Exit non-zero if scraper circuit breaker is open",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.state_json is not None:
        if not args.state_json.exists():
            print(json.dumps({"ok": False, "error": "state_json file not found"}))
            return 2
        try:
            state = json.loads(args.state_json.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            print(json.dumps({"ok": False, "error": _redact(str(exc))}))
            return 2
    else:
        database_url = os.getenv("DATABASE_URL", "").strip()
        if not database_url:
            print(json.dumps({"ok": False, "error": "DATABASE_URL is not configured"}))
            return 2
        try:
            state = _fetch_postgres_state(database_url)
        except Exception as exc:
            print(
                json.dumps(
                    {
                        "ok": False,
                        "issues": ["db_unreachable"],
                        "error": _redact(str(exc)),
                    }
                )
            )
            return 1

    result = evaluate_health_state(
        state,
        max_heartbeat_age_seconds=args.max_heartbeat_age_seconds,
        max_dead_jobs=args.max_dead_jobs,
        fail_on_circuit_open=args.fail_on_circuit_open,
    )
    print(json.dumps(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
