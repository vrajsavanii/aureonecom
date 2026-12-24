"""APScheduler setup in Asia/Kolkata for periodic AUREON Product Radar tasks."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from zoneinfo import ZoneInfo

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger

from radar.config import RadarSettings, load_settings
from radar.logging_utils import configure_logging, get_logger

logger = get_logger(__name__)

ASIA_KOLKATA = ZoneInfo("Asia/Kolkata")
AsyncJobFunc = Callable[[], Awaitable[None]]


async def _default_daily_report() -> None:
    logger.info("Scheduled daily_report tick (no handler wired yet)")


async def _default_heartbeat() -> None:
    logger.info("Scheduled heartbeat tick")


async def _default_credit_check() -> None:
    logger.info("Scheduled credit_check tick (80% threshold check not wired yet)")


async def _default_reeval_sweep() -> None:
    logger.info("Scheduled reeval_sweep tick (not wired yet)")


def build_scheduler(
    settings: RadarSettings,
    *,
    daily_report_job: AsyncJobFunc | None = None,
    heartbeat_job: AsyncJobFunc | None = None,
    credit_check_job: AsyncJobFunc | None = None,
    reeval_sweep_job: AsyncJobFunc | None = None,
) -> AsyncIOScheduler:
    """Build an AsyncIOScheduler pinned to Asia/Kolkata without starting it."""
    cfg = settings.yaml_defaults
    queue_cfg = cfg.queue
    tz = ZoneInfo(cfg.timezone)

    scheduler = AsyncIOScheduler(timezone=tz)

    scheduler.add_job(
        daily_report_job or _default_daily_report,
        trigger=CronTrigger(
            hour=cfg.report_hour_ist,
            minute=cfg.report_minute_ist,
            timezone=tz,
        ),
        id="daily_report",
        name="Daily 09:00 IST Telegram Report",
        replace_existing=True,
        coalesce=True,
        misfire_grace_time=3600,
    )

    scheduler.add_job(
        heartbeat_job or _default_heartbeat,
        trigger=IntervalTrigger(
            minutes=queue_cfg.heartbeat_interval_minutes,
            timezone=tz,
        ),
        id="heartbeat",
        name="Worker Heartbeat",
        replace_existing=True,
        coalesce=True,
        misfire_grace_time=300,
    )

    scheduler.add_job(
        credit_check_job or _default_credit_check,
        trigger=IntervalTrigger(
            minutes=queue_cfg.credit_check_interval_minutes,
            timezone=tz,
        ),
        id="credit_check",
        name="Apify Credit 80% Check",
        replace_existing=True,
        coalesce=True,
        misfire_grace_time=600,
    )

    scheduler.add_job(
        reeval_sweep_job or _default_reeval_sweep,
        trigger=CronTrigger(
            hour=queue_cfg.reeval_sweep_hour_ist,
            minute=0,
            timezone=tz,
        ),
        id="reeval_sweep",
        name="30-Day Re-Evaluation Sweep",
        replace_existing=True,
        coalesce=True,
        misfire_grace_time=3600,
    )

    return scheduler


async def run_scheduler_forever(settings: RadarSettings | None = None) -> None:
    """Start the scheduler and idle until cancelled."""
    resolved = settings or load_settings()
    configure_logging(settings=resolved)
    scheduler = build_scheduler(resolved)
    scheduler.start()
    logger.info(
        "Scheduler started",
        extra={
            "timezone": resolved.yaml_defaults.timezone,
            "report_time": (
                f"{resolved.yaml_defaults.report_hour_ist:02d}:"
                f"{resolved.yaml_defaults.report_minute_ist:02d}"
            ),
            "jobs": [job.id for job in scheduler.get_jobs()],
        },
    )
    stop_event = asyncio.Event()
    try:
        await stop_event.wait()
    finally:
        scheduler.shutdown(wait=False)


if __name__ == "__main__":
    asyncio.run(run_scheduler_forever())
