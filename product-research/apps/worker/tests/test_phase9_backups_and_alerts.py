"""Phase 9 tests: alerts + cooldown dedup, backup.sh safety, healthcheck.py, and RUNBOOK.md."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest

from radar.alerts import (
    AlertDispatcher,
    AlertThresholds,
    HeartbeatRecord,
    SystemSnapshot,
    evaluate_alerts,
    is_heartbeat_stale,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
BACKUP_SH = REPO_ROOT / "ops" / "backup.sh"
HEALTHCHECK_PY = REPO_ROOT / "ops" / "healthcheck.py"
RUNBOOK_MD = REPO_ROOT / "RUNBOOK.md"


class RecordingSender:
    def __init__(self) -> None:
        self.sent: list[str] = []

    async def send_message(self, chat_id: int, text: str, **kwargs: object) -> dict[str, object]:
        self.sent.append(text)
        return {"message_id": len(self.sent)}


def _load_healthcheck_module():
    spec = importlib.util.spec_from_file_location("radar_ops_healthcheck", HEALTHCHECK_PY)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_all_5_alert_rules_and_healthy_snapshot() -> None:
    now = datetime.now(tz=UTC)

    healthy = SystemSnapshot(
        now=now,
        last_ingest_at=now - timedelta(minutes=30),
        dead_jobs_count=0,
        circuit_breaker_open=False,
        monthly_credit_usd=Decimal("5.00"),
        monthly_spent_usd=Decimal("1.00"),
        rate_card_effective_date=date(2026, 12, 1),
        paused=False,
    )
    assert evaluate_alerts(healthy) == []

    failing = SystemSnapshot(
        now=now,
        last_ingest_at=now - timedelta(hours=5),
        dead_jobs_count=2,
        circuit_breaker_open=True,
        circuit_breaker_provider="alfalfa",
        circuit_breaker_error="token apify_api_SECRET999999999 failed",
        monthly_credit_usd=Decimal("5.00"),
        monthly_spent_usd=Decimal("4.10"),
        rate_card_effective_date=date(2026, 9, 1),
        paused=False,
    )
    alerts = evaluate_alerts(failing, thresholds=AlertThresholds())
    codes = {a.code for a in alerts}
    assert codes == {
        "ingestion_stopped",
        "dead_jobs",
        "circuit_breaker_open",
        "credit_80pct",
        "rate_card_stale",
    }
    cb_alert = next(a for a in alerts if a.code == "circuit_breaker_open")
    assert "SECRET999999999" not in cb_alert.message
    assert "[REDACTED]" in cb_alert.message

    # Critical credit threshold >= 95%.
    critical_credit = evaluate_alerts(
        SystemSnapshot(
            now=now,
            last_ingest_at=now,
            monthly_credit_usd=Decimal("5.00"),
            monthly_spent_usd=Decimal("4.80"),
            rate_card_effective_date=date(2026, 12, 1),
        )
    )
    assert critical_credit[0].severity == "critical"

    # Paused suppresses ingestion_stopped.
    paused_alerts = evaluate_alerts(
        SystemSnapshot(
            now=now,
            last_ingest_at=None,
            monthly_credit_usd=Decimal("5.00"),
            monthly_spent_usd=Decimal("0"),
            rate_card_effective_date=date(2026, 12, 1),
            paused=True,
        )
    )
    assert paused_alerts == []


@pytest.mark.asyncio
async def test_alert_cooldown_deduplication_and_recovery() -> None:
    sender = RecordingSender()
    dispatcher = AlertDispatcher(
        cooldown_seconds=3600,
        sender=sender,
        owner_telegram_id=12345,
    )
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=UTC)
    snap = SystemSnapshot(
        now=t0,
        last_ingest_at=t0,
        dead_jobs_count=1,
        rate_card_effective_date=date(2026, 12, 1),
    )

    first = await dispatcher.dispatch(evaluate_alerts(snap), now=t0)
    assert len(first) == 1
    assert len(sender.sent) == 1

    # Suppressed during cooldown.
    second = await dispatcher.dispatch(evaluate_alerts(snap), now=t0 + timedelta(minutes=30))
    assert second == []
    assert len(sender.sent) == 1

    # Re-fires after cooldown expires.
    third = await dispatcher.dispatch(evaluate_alerts(snap), now=t0 + timedelta(seconds=3601))
    assert len(third) == 1
    assert len(sender.sent) == 2

    # Clears when resolved, then fires immediately on recurrence.
    await dispatcher.dispatch([], now=t0 + timedelta(seconds=3605))
    fourth = await dispatcher.dispatch(evaluate_alerts(snap), now=t0 + timedelta(seconds=3610))
    assert len(fourth) == 1
    assert len(sender.sent) == 3

    # Heartbeat freshness check.
    hb = HeartbeatRecord(worker_id="w1", last_seen_at=t0)
    assert is_heartbeat_stale(hb, now=t0 + timedelta(minutes=5), max_age_seconds=1800) is False
    assert is_heartbeat_stale(hb, now=t0 + timedelta(minutes=45), max_age_seconds=1800) is True
    assert is_heartbeat_stale(None, now=t0) is True


def test_backup_script_lf_syntax_and_env_refusal(tmp_path: Path) -> None:
    raw = BACKUP_SH.read_bytes()
    assert b"\r\n" not in raw
    content = raw.decode("utf-8")
    assert "pg_dump" in content
    assert "umask 077" in content
    assert "BACKUP_RETENTION_DAYS" in content

    git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
    if git_bash.exists():
        bash_bin = str(git_bash)
        script_arg = str(BACKUP_SH)
        tmp_dir_arg = str(tmp_path / "bkp")
    else:
        bash_bin = shutil.which("bash") or shutil.which("sh")
        if bash_bin is None:
            pytest.skip("No POSIX shell available")
        script_arg = str(BACKUP_SH)
        tmp_dir_arg = str(tmp_path / "bkp")
        if os.name == "nt" and "system32" in bash_bin.lower():
            # WSL bash requires /mnt/<drive>/... paths.
            drive = BACKUP_SH.drive[0].lower()
            script_arg = f"/mnt/{drive}{BACKUP_SH.as_posix()[2:]}"
            tdrive = tmp_path.drive[0].lower()
            tmp_dir_arg = f"/mnt/{tdrive}{(tmp_path / 'bkp').as_posix()[2:]}"

    syntax = subprocess.run([bash_bin, "-n", script_arg], capture_output=True, text=True)
    if "Windows Subsystem for Linux" in (syntax.stdout + syntax.stderr) or (
        syntax.returncode == 1 and "execvpe" in syntax.stderr
    ):
        pytest.skip("bash.exe is an unconfigured WSL stub")
    if "cannot find" in syntax.stderr.lower() or "no such file" in syntax.stderr.lower():
        pytest.skip("POSIX shell cannot resolve Windows path")

    assert syntax.returncode == 0, syntax.stderr

    # Refuses missing DATABASE_URL.
    env_no_db = {k: v for k, v in os.environ.items() if k not in {"DATABASE_URL", "BACKUP_PASSPHRASE", "BACKUP_AGE_RECIPIENT", "BACKUP_GPG_PASSPHRASE"}}
    r1 = subprocess.run([bash_bin, script_arg], env=env_no_db, capture_output=True, text=True)
    assert r1.returncode != 0
    assert "DATABASE_URL" in r1.stderr

    # Refuses missing encryption key and never prints DSN password.
    secret_dsn = "postgresql://radar:TOP_SECRET_DB_PW@db.example.com:5432/radar"
    r2 = subprocess.run(
        [bash_bin, script_arg],
        env={**env_no_db, "DATABASE_URL": secret_dsn},
        capture_output=True,
        text=True,
    )
    assert r2.returncode != 0
    assert "TOP_SECRET_DB_PW" not in (r2.stdout + r2.stderr)

    # Dry-run succeeds with passphrase without printing secrets.
    r3 = subprocess.run(
        [bash_bin, script_arg],
        env={
            **env_no_db,
            "DATABASE_URL": secret_dsn,
            "BACKUP_PASSPHRASE": "TOP_SECRET_BACKUP_PW",
            "BACKUP_DIR": tmp_dir_arg,
            "DRY_RUN": "1",
        },
        capture_output=True,
        text=True,
    )
    assert r3.returncode == 0, r3.stderr
    assert "TOP_SECRET_DB_PW" not in (r3.stdout + r3.stderr)
    assert "TOP_SECRET_BACKUP_PW" not in (r3.stdout + r3.stderr)


def test_healthcheck_cli_pass_and_fail_cases(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    hc = _load_healthcheck_module()
    now = datetime.now(tz=UTC)

    ok_file = tmp_path / "ok.json"
    ok_file.write_text(
        json.dumps(
            {
                "db_ok": True,
                "last_heartbeat_at": (datetime.now(tz=UTC) - timedelta(minutes=2)).isoformat(),
                "dead_jobs": 0,
                "circuit_breaker_open": False,
            }
        ),
        encoding="utf-8",
    )
    assert hc.main(["--state-json", str(ok_file)]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True

    bad_file = tmp_path / "bad.json"
    bad_file.write_text(
        json.dumps(
            {
                "db_ok": False,
                "last_heartbeat_at": (now - timedelta(hours=4)).isoformat(),
                "dead_jobs": 3,
                "circuit_breaker_open": True,
            }
        ),
        encoding="utf-8",
    )
    assert hc.main(["--state-json", str(bad_file), "--fail-on-circuit-open"]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is False
    assert "db_unreachable" in out["issues"]
    assert any("heartbeat_stale" in i for i in out["issues"])
    assert any("dead_jobs" in i for i in out["issues"])
    assert "circuit_breaker_open" in out["issues"]

    assert hc.main(["--state-json", str(tmp_path / "missing.json")]) == 2
    assert "TOP_SECRET" not in hc._redact("postgresql://u:TOP_SECRET@host:5432/db")


def test_runbook_completeness() -> None:
    assert RUNBOOK_MD.exists()
    raw = RUNBOOK_MD.read_bytes()
    assert b"\r\n" not in raw
    text = raw.decode("utf-8")
    for required in (
        "Oracle Always Free",
        "Docker Compose",
        "Supabase Free",
        "row level security",
        "SSH tunnel",
        "4173",
        "/product-research",
        "chmod 600",
        "backup.sh",
        "restore",
        "7-day",
        "Amazon ToS",
        "Telegram ToS",
        "zaiqltd",
        "$5",
        "input tax credit",
        "rate_card.yaml",
        "DATABASE_URL",
        "APIFY_TOKEN",
        "OWNER_TELEGRAM_ID",
        "PRODUCT_RADAR_AUTH_PASSWORD",
    ):
        assert required.lower() in text.lower(), f"Missing RUNBOOK topic: {required}"
