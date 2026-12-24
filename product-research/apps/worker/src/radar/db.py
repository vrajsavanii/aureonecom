"""Async Postgres pool wrapper, migration runner, and offline DB protocols."""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Protocol

from pgvector.psycopg import register_vector_async
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from radar.logging_utils import get_logger, redact_string

logger = get_logger(__name__)

SCHEMA_MIGRATIONS_SQL = """
create table if not exists schema_migrations (
    filename text primary key,
    applied_at timestamptz not null default now()
);
alter table schema_migrations enable row level security;
"""


def resolve_migrations_dir(override: Path | str | None = None) -> Path:
    """Locate product-research/supabase/migrations."""
    if override is not None:
        return Path(override)
    env_override = os.getenv("RADAR_MIGRATIONS_DIR")
    if env_override:
        return Path(env_override)
    return Path(__file__).resolve().parents[4] / "supabase" / "migrations"


def redact_dsn(dsn: str) -> str:
    """Return a DSN with password replaced by [REDACTED]."""
    return redact_string(dsn)


class DatabaseBackend(Protocol):
    """Protocol implemented by AsyncPgPool and offline test doubles."""

    async def open(self) -> None: ...

    async def close(self) -> None: ...

    async def ping(self) -> bool: ...

    def connection(self) -> AsyncIterator[Any]: ...


class AsyncPgPool:
    """Async psycopg connection pool wrapper with safe DSN logging."""

    def __init__(
        self,
        dsn: str,
        *,
        min_size: int = 1,
        max_size: int = 8,
        register_pgvector: bool = True,
    ) -> None:
        if not dsn or not dsn.strip():
            raise ValueError("DATABASE_URL must be non-empty for AsyncPgPool")
        self._dsn = dsn
        self._register_pgvector = register_pgvector
        self._pool: AsyncConnectionPool[AsyncConnection[Any]] = AsyncConnectionPool(
            conninfo=dsn,
            min_size=min_size,
            max_size=max_size,
            open=False,
            configure=self._configure_connection if register_pgvector else None,
        )

    async def _configure_connection(self, conn: AsyncConnection[Any]) -> None:
        try:
            await register_vector_async(conn)
        except Exception:
            # Before 0001_init.sql runs, the vector extension may not exist yet.
            logger.debug(
                "pgvector type registration skipped until vector extension is created",
                extra={"dsn": redact_dsn(self._dsn)},
            )

    async def open(self) -> None:
        logger.info(
            "Opening Postgres connection pool",
            extra={"dsn": redact_dsn(self._dsn)},
        )
        await self._pool.open(wait=True)

    async def close(self) -> None:
        await self._pool.close()

    @asynccontextmanager
    async def connection(self) -> AsyncIterator[AsyncConnection[Any]]:
        async with self._pool.connection() as conn:
            yield conn

    async def ping(self) -> bool:
        try:
            async with self.connection() as conn, conn.cursor() as cur:
                await cur.execute("SELECT 1")
                row = await cur.fetchone()
                return bool(row and row[0] == 1)
        except Exception as exc:
            logger.warning(
                "Postgres ping failed",
                extra={"error": redact_string(str(exc)), "dsn": redact_dsn(self._dsn)},
            )
            return False


async def run_migrations(
    pool: DatabaseBackend,
    migrations_dir: Path | str | None = None,
) -> list[str]:
    """Apply pending *.sql migration files in lexical order inside transactions."""
    target = resolve_migrations_dir(migrations_dir)
    if not target.is_dir():
        raise FileNotFoundError(f"Migrations directory not found: {target}")
    sql_files = sorted(path for path in target.iterdir() if path.is_file() and path.suffix == ".sql")
    applied: list[str] = []

    async with pool.connection() as conn:
        async with conn.transaction(), conn.cursor() as cur:
            await cur.execute(SCHEMA_MIGRATIONS_SQL)
            await cur.execute("SELECT filename FROM schema_migrations")
            existing = {row[0] for row in await cur.fetchall()}

        for sql_file in sql_files:
            if sql_file.name in existing:
                continue
            sql_text = sql_file.read_text(encoding="utf-8")
            logger.info("Applying migration", extra={"migration": sql_file.name})
            async with conn.transaction(), conn.cursor() as cur:
                await cur.execute(sql_text)
                await cur.execute(
                    "INSERT INTO schema_migrations (filename) VALUES (%s)",
                    (sql_file.name,),
                )
            applied.append(sql_file.name)

    return applied
