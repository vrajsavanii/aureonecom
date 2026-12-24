"""Postgres FOR UPDATE SKIP LOCKED job queue and offline InMemoryJobStore."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Any, Protocol

from pydantic import BaseModel, Field

from radar.db import DatabaseBackend
from radar.logging_utils import get_logger, redact_string

logger = get_logger(__name__)


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    DONE = "done"
    FAILED = "failed"
    DEAD = "dead"
    CANCELLED = "cancelled"


class Job(BaseModel):
    id: int
    kind: str
    payload: dict[str, Any] = Field(default_factory=dict)
    dedupe_key: str | None = None
    priority: int = 0
    status: JobStatus = JobStatus.QUEUED
    attempts: int = 0
    run_after: datetime
    locked_at: datetime | None = None
    last_error: str | None = None


JobHandler = Callable[[Job], Awaitable[None]]

# SQL statements exported for contract verification and reuse.
ENQUEUE_SQL = """
INSERT INTO jobs (kind, payload, dedupe_key, priority, status, attempts, run_after)
VALUES (%s, %s::jsonb, %s, %s, 'queued', 0, %s)
ON CONFLICT (dedupe_key) DO NOTHING
RETURNING id, kind, payload, dedupe_key, priority, status, attempts, run_after, locked_at, last_error;
"""

FETCH_BY_DEDUPE_KEY_SQL = """
SELECT id, kind, payload, dedupe_key, priority, status, attempts, run_after, locked_at, last_error
FROM jobs
WHERE dedupe_key = %s;
"""

FETCH_BY_ID_SQL = """
SELECT id, kind, payload, dedupe_key, priority, status, attempts, run_after, locked_at, last_error
FROM jobs
WHERE id = %s;
"""

CLAIM_BATCH_SQL = """
WITH candidate AS (
    SELECT id
    FROM jobs
    WHERE status = 'queued'
      AND run_after <= %s
    ORDER BY priority DESC, run_after ASC, id ASC
    FOR UPDATE SKIP LOCKED
    LIMIT %s
)
UPDATE jobs j
SET status = 'running',
    attempts = j.attempts + 1,
    locked_at = %s
FROM candidate c
WHERE j.id = c.id
RETURNING j.id, j.kind, j.payload, j.dedupe_key, j.priority,
          j.status, j.attempts, j.run_after, j.locked_at, j.last_error;
"""

COMPLETE_SQL = """
UPDATE jobs
SET status = 'done',
    locked_at = NULL,
    last_error = NULL
WHERE id = %s
  AND status = 'running';
"""

FAIL_RETRY_SQL = """
UPDATE jobs
SET status = 'queued',
    locked_at = NULL,
    run_after = %s,
    last_error = %s
WHERE id = %s
  AND attempts < %s
RETURNING id, kind, payload, dedupe_key, priority, status, attempts, run_after, locked_at, last_error;
"""

FAIL_DEAD_SQL = """
UPDATE jobs
SET status = 'dead',
    locked_at = NULL,
    last_error = %s
WHERE id = %s
RETURNING id, kind, payload, dedupe_key, priority, status, attempts, run_after, locked_at, last_error;
"""

RECOVER_STALE_RETRY_SQL = """
UPDATE jobs
SET status = 'queued',
    locked_at = NULL,
    run_after = %s,
    last_error = COALESCE(last_error, 'stale_lock_recovered')
WHERE status = 'running'
  AND locked_at < %s
  AND attempts < %s;
"""

RECOVER_STALE_DEAD_SQL = """
UPDATE jobs
SET status = 'dead',
    locked_at = NULL,
    last_error = COALESCE(last_error, 'stale_lock_max_attempts')
WHERE status = 'running'
  AND locked_at < %s
  AND attempts >= %s;
"""

COUNTS_BY_STATUS_SQL = """
SELECT status, COUNT(*)
FROM jobs
GROUP BY status;
"""


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(tz=UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def compute_backoff_seconds(
    attempts: int,
    *,
    base_seconds: int = 30,
    max_seconds: int = 3600,
) -> int:
    """Compute bounded exponential retry delay in seconds."""
    exponent = max(0, attempts - 1)
    delay = base_seconds * (2**exponent)
    return int(min(max_seconds, delay))


def _row_to_job(row: tuple[Any, ...]) -> Job:
    payload = row[2]
    if isinstance(payload, str):
        payload = json.loads(payload)
    return Job(
        id=int(row[0]),
        kind=str(row[1]),
        payload=dict(payload or {}),
        dedupe_key=row[3],
        priority=int(row[4]),
        status=JobStatus(str(row[5])),
        attempts=int(row[6]),
        run_after=_utc_now(row[7]),
        locked_at=_utc_now(row[8]) if row[8] is not None else None,
        last_error=row[9],
    )


class JobQueueProtocol(Protocol):
    async def enqueue(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> Job: ...

    async def enqueue_with_status(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> tuple[Job, bool]: ...

    async def claim_next(self, *, now: datetime | None = None) -> Job | None: ...

    async def claim_batch(
        self,
        limit: int = 10,
        *,
        now: datetime | None = None,
    ) -> list[Job]: ...

    async def complete(self, job_id: int) -> bool: ...

    async def fail(
        self,
        job_id: int,
        error: str,
        *,
        max_attempts: int = 5,
        base_backoff_seconds: int = 30,
        max_backoff_seconds: int = 3600,
        now: datetime | None = None,
    ) -> Job: ...

    async def recover_stale_locks(
        self,
        stale_after_seconds: int = 300,
        *,
        max_attempts: int = 5,
        now: datetime | None = None,
    ) -> int: ...

    async def counts_by_status(self) -> dict[str, int]: ...

    async def get(self, job_id: int) -> Job | None: ...


class PostgresJobQueue:
    """Durable Postgres queue using FOR UPDATE SKIP LOCKED semantics."""

    def __init__(self, pool: DatabaseBackend) -> None:
        self._pool = pool

    async def enqueue(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> Job:
        job, _ = await self.enqueue_with_status(
            kind,
            payload,
            dedupe_key=dedupe_key,
            priority=priority,
            run_after=run_after,
        )
        return job

    async def enqueue_with_status(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> tuple[Job, bool]:
        scheduled_at = _utc_now(run_after)
        serialized = json.dumps(dict(payload), default=str)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(
                ENQUEUE_SQL,
                (kind, serialized, dedupe_key, priority, scheduled_at),
            )
            inserted = await cur.fetchone()
            if inserted is not None:
                return _row_to_job(inserted), True
            if dedupe_key is None:
                raise RuntimeError("Job insert returned no row without a dedupe_key")
            await cur.execute(FETCH_BY_DEDUPE_KEY_SQL, (dedupe_key,))
            existing = await cur.fetchone()
            if existing is None:
                raise RuntimeError(f"Job conflict on dedupe_key={dedupe_key!r} but row not found")
            return _row_to_job(existing), False

    async def claim_next(self, *, now: datetime | None = None) -> Job | None:
        batch = await self.claim_batch(limit=1, now=now)
        return batch[0] if batch else None

    async def claim_batch(
        self,
        limit: int = 10,
        *,
        now: datetime | None = None,
    ) -> list[Job]:
        if limit < 1:
            return []
        ts = _utc_now(now)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(CLAIM_BATCH_SQL, (ts, limit, ts))
            rows = await cur.fetchall()
        jobs = [_row_to_job(row) for row in rows]
        jobs.sort(key=lambda item: (-item.priority, item.run_after, item.id))
        return jobs

    async def complete(self, job_id: int) -> bool:
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(COMPLETE_SQL, (job_id,))
            return bool(cur.rowcount == 1)

    async def fail(
        self,
        job_id: int,
        error: str,
        *,
        max_attempts: int = 5,
        base_backoff_seconds: int = 30,
        max_backoff_seconds: int = 3600,
        now: datetime | None = None,
    ) -> Job:
        ts = _utc_now(now)
        safe_error = redact_string(str(error))[:2000]
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(FETCH_BY_ID_SQL, (job_id,))
            current_row = await cur.fetchone()
            if current_row is None:
                raise KeyError(f"Job {job_id} not found")
            current = _row_to_job(current_row)
            if current.attempts < max_attempts:
                delay = compute_backoff_seconds(
                    current.attempts,
                    base_seconds=base_backoff_seconds,
                    max_seconds=max_backoff_seconds,
                )
                retry_at = ts + timedelta(seconds=delay)
                await cur.execute(FAIL_RETRY_SQL, (retry_at, safe_error, job_id, max_attempts))
                row = await cur.fetchone()
                if row is not None:
                    return _row_to_job(row)
            await cur.execute(FAIL_DEAD_SQL, (safe_error, job_id))
            dead_row = await cur.fetchone()
            if dead_row is None:
                raise KeyError(f"Job {job_id} disappeared during fail transition")
            return _row_to_job(dead_row)

    async def recover_stale_locks(
        self,
        stale_after_seconds: int = 300,
        *,
        max_attempts: int = 5,
        now: datetime | None = None,
    ) -> int:
        ts = _utc_now(now)
        cutoff = ts - timedelta(seconds=stale_after_seconds)
        async with self._pool.connection() as conn, conn.transaction(), conn.cursor() as cur:
            await cur.execute(RECOVER_STALE_RETRY_SQL, (ts, cutoff, max_attempts))
            retried = int(cur.rowcount or 0)
            await cur.execute(RECOVER_STALE_DEAD_SQL, (cutoff, max_attempts))
            dead = int(cur.rowcount or 0)
            return retried + dead

    async def counts_by_status(self) -> dict[str, int]:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(COUNTS_BY_STATUS_SQL)
            rows = await cur.fetchall()
        return {str(status): int(count) for status, count in rows}

    async def get(self, job_id: int) -> Job | None:
        async with self._pool.connection() as conn, conn.cursor() as cur:
            await cur.execute(FETCH_BY_ID_SQL, (job_id,))
            row = await cur.fetchone()
        return _row_to_job(row) if row is not None else None


class InMemoryJobStore:
    """Thread-safe offline test double mirroring Postgres SKIP LOCKED semantics.

    Strictly for offline unit tests when no Postgres daemon is available.
    """

    backend_name = "in_memory_test_store"

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._next_id = 1
        self._jobs: dict[int, Job] = {}
        self._dedupe_index: dict[str, int] = {}
        logger.warning(
            "Using InMemoryJobStore (offline test backend; NOT Postgres)",
            extra={"backend": self.backend_name},
        )

    async def enqueue(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> Job:
        job, _ = await self.enqueue_with_status(
            kind,
            payload,
            dedupe_key=dedupe_key,
            priority=priority,
            run_after=run_after,
        )
        return job

    async def enqueue_with_status(
        self,
        kind: str,
        payload: Mapping[str, Any],
        *,
        dedupe_key: str | None = None,
        priority: int = 0,
        run_after: datetime | None = None,
    ) -> tuple[Job, bool]:
        scheduled_at = _utc_now(run_after)
        with self._lock:
            if dedupe_key is not None and dedupe_key in self._dedupe_index:
                existing = self._jobs[self._dedupe_index[dedupe_key]]
                return existing.model_copy(deep=True), False
            job_id = self._next_id
            self._next_id += 1
            job = Job(
                id=job_id,
                kind=kind,
                payload=json.loads(json.dumps(dict(payload), default=str)),
                dedupe_key=dedupe_key,
                priority=priority,
                status=JobStatus.QUEUED,
                attempts=0,
                run_after=scheduled_at,
                locked_at=None,
                last_error=None,
            )
            self._jobs[job_id] = job
            if dedupe_key is not None:
                self._dedupe_index[dedupe_key] = job_id
            return job.model_copy(deep=True), True

    async def claim_next(self, *, now: datetime | None = None) -> Job | None:
        batch = await self.claim_batch(limit=1, now=now)
        return batch[0] if batch else None

    async def claim_batch(
        self,
        limit: int = 10,
        *,
        now: datetime | None = None,
    ) -> list[Job]:
        if limit < 1:
            return []
        ts = _utc_now(now)
        with self._lock:
            eligible = [
                job
                for job in self._jobs.values()
                if job.status == JobStatus.QUEUED and job.run_after <= ts
            ]
            eligible.sort(key=lambda item: (-item.priority, item.run_after, item.id))
            claimed: list[Job] = []
            for job in eligible[:limit]:
                updated = job.model_copy(
                    update={
                        "status": JobStatus.RUNNING,
                        "attempts": job.attempts + 1,
                        "locked_at": ts,
                    }
                )
                self._jobs[job.id] = updated
                claimed.append(updated.model_copy(deep=True))
            return claimed

    async def complete(self, job_id: int) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.status != JobStatus.RUNNING:
                return False
            self._jobs[job_id] = job.model_copy(
                update={
                    "status": JobStatus.DONE,
                    "locked_at": None,
                    "last_error": None,
                }
            )
            return True

    async def fail(
        self,
        job_id: int,
        error: str,
        *,
        max_attempts: int = 5,
        base_backoff_seconds: int = 30,
        max_backoff_seconds: int = 3600,
        now: datetime | None = None,
    ) -> Job:
        ts = _utc_now(now)
        safe_error = redact_string(str(error))[:2000]
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise KeyError(f"Job {job_id} not found")
            if job.attempts < max_attempts:
                delay = compute_backoff_seconds(
                    job.attempts,
                    base_seconds=base_backoff_seconds,
                    max_seconds=max_backoff_seconds,
                )
                updated = job.model_copy(
                    update={
                        "status": JobStatus.QUEUED,
                        "locked_at": None,
                        "run_after": ts + timedelta(seconds=delay),
                        "last_error": safe_error,
                    }
                )
            else:
                updated = job.model_copy(
                    update={
                        "status": JobStatus.DEAD,
                        "locked_at": None,
                        "last_error": safe_error,
                    }
                )
            self._jobs[job_id] = updated
            return updated.model_copy(deep=True)

    async def recover_stale_locks(
        self,
        stale_after_seconds: int = 300,
        *,
        max_attempts: int = 5,
        now: datetime | None = None,
    ) -> int:
        ts = _utc_now(now)
        cutoff = ts - timedelta(seconds=stale_after_seconds)
        recovered = 0
        with self._lock:
            for job_id, job in list(self._jobs.items()):
                if (
                    job.status != JobStatus.RUNNING
                    or job.locked_at is None
                    or job.locked_at >= cutoff
                ):
                    continue
                if job.attempts < max_attempts:
                    self._jobs[job_id] = job.model_copy(
                        update={
                            "status": JobStatus.QUEUED,
                            "locked_at": None,
                            "run_after": ts,
                            "last_error": job.last_error or "stale_lock_recovered",
                        }
                    )
                else:
                    self._jobs[job_id] = job.model_copy(
                        update={
                            "status": JobStatus.DEAD,
                            "locked_at": None,
                            "last_error": job.last_error or "stale_lock_max_attempts",
                        }
                    )
                recovered += 1
        return recovered

    async def counts_by_status(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        with self._lock:
            for job in self._jobs.values():
                key = job.status.value
                counts[key] = counts.get(key, 0) + 1
        return counts

    async def get(self, job_id: int) -> Job | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.model_copy(deep=True) if job is not None else None


async def run_worker_loop(
    queue: JobQueueProtocol,
    handlers: Mapping[str, JobHandler],
    *,
    worker_id: str = "worker",
    poll_interval_seconds: float = 0.5,
    max_attempts: int = 5,
    base_backoff_seconds: int = 30,
    max_backoff_seconds: int = 3600,
    stop_event: asyncio.Event | None = None,
    max_jobs: int | None = None,
) -> int:
    """Continuously claim and execute jobs until stopped or max_jobs reached."""
    processed = 0
    while True:
        if stop_event is not None and stop_event.is_set():
            break
        if max_jobs is not None and processed >= max_jobs:
            break

        job = await queue.claim_next()
        if job is None:
            if stop_event is not None:
                try:
                    await asyncio.wait_for(stop_event.wait(), timeout=poll_interval_seconds)
                except TimeoutError:
                    continue
                break
            await asyncio.sleep(poll_interval_seconds)
            continue

        handler = handlers.get(job.kind)
        if handler is None:
            await queue.fail(
                job.id,
                f"No handler registered for job kind={job.kind}",
                max_attempts=max_attempts,
                base_backoff_seconds=base_backoff_seconds,
                max_backoff_seconds=max_backoff_seconds,
            )
            processed += 1
            continue

        try:
            await handler(job)
        except Exception as exc:
            safe_msg = redact_string(f"{type(exc).__name__}: {exc}")
            logger.warning(
                "Job failed",
                extra={
                    "worker_id": worker_id,
                    "job_id": job.id,
                    "job_kind": job.kind,
                    "attempts": job.attempts,
                    "error": safe_msg,
                },
            )
            await queue.fail(
                job.id,
                safe_msg,
                max_attempts=max_attempts,
                base_backoff_seconds=base_backoff_seconds,
                max_backoff_seconds=max_backoff_seconds,
            )
        else:
            await queue.complete(job.id)
        processed += 1

    return processed
