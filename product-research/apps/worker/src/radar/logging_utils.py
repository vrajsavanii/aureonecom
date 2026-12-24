"""Structured JSON logging with comprehensive secret redaction."""

from __future__ import annotations

import json
import logging
import re
import threading
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from radar.config import RadarSettings

REDACTED = "[REDACTED]"
REDACTED_EMAIL = "[REDACTED_EMAIL]"

_STANDARD_RECORD_ATTRS = frozenset(
    {
        "args",
        "asctime",
        "created",
        "exc_info",
        "exc_text",
        "filename",
        "funcName",
        "levelname",
        "levelno",
        "lineno",
        "module",
        "msecs",
        "message",
        "msg",
        "name",
        "pathname",
        "process",
        "processName",
        "relativeCreated",
        "stack_info",
        "taskName",
        "thread",
        "threadName",
    }
)

_SENSITIVE_KEY_EXACT = frozenset(
    {
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "api_key",
        "apikey",
        "api_hash",
        "service_role",
        "service_role_key",
        "supabase_service_role_key",
        "authorization",
        "proxy_authorization",
        "cookie",
        "set_cookie",
        "session_secret",
        "product_radar_session_secret",
        "auth_password",
        "product_radar_auth_password",
        "apify_token",
        "tg_bot_token",
        "tg_api_hash",
        "gemini_api_key",
        "owner_email",
        "email",
    }
)

_SENSITIVE_KEY_SUBSTRINGS = (
    "password",
    "passwd",
    "secret",
    "service_role",
    "api_key",
    "apikey",
    "api_hash",
    "auth_token",
    "access_token",
    "refresh_token",
    "bot_token",
    "apify_token",
)

_DSN_KEY_NAMES = frozenset({"database_url", "dsn", "db_url", "connection_string", "postgres_url"})

_REGEX_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    # Apify API tokens
    (re.compile(r"\bapify_api_[A-Za-z0-9_-]{8,}"), REDACTED),
    # Telegram bot tokens: <bot_id>:<secret>
    (re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{30,}\b"), REDACTED),
    # Google / Gemini API keys
    (re.compile(r"\bAIza[0-9A-Za-z_-]{25,}\b"), REDACTED),
    # JWT / Supabase service-role style tokens
    (
        re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
        REDACTED,
    ),
    # Bearer tokens in headers or text
    (re.compile(r"(?i)(\bBearer\s+)[^\s,;\"']+"), rf"\1{REDACTED}"),
    # Query string secrets (?token=..., &api_key=..., etc.)
    (
        re.compile(
            r"(?i)([?&](?:token|api_?key|key|access_token|auth_token|apify_token|bot_token|secret|password|sig|signature)=)[^&\s#\"']+"
        ),
        rf"\1{REDACTED}",
    ),
    # URI / DATABASE_URL passwords (preserves scheme, username, host, port, db)
    (
        re.compile(
            r"(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@]+:)([^/\s]+)(@[^/\s:@]+(?::\d+)?(?:/|\b|$))"
        ),
        rf"\1{REDACTED}\3",
    ),
    # Explicit env-style key=value or key: value for known secret variable names
    (
        re.compile(
            r"(?i)\b(SUPABASE_SERVICE_ROLE_KEY|TG_API_HASH|TG_BOT_TOKEN|APIFY_TOKEN|GEMINI_API_KEY|PRODUCT_RADAR_AUTH_PASSWORD|PRODUCT_RADAR_SESSION_SECRET)(\s*[=:]\s*)([^\s,;\"']+)"
        ),
        rf"\1\2{REDACTED}",
    ),
    # Raw email addresses
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), REDACTED_EMAIL),
)


class SecretRedactor:
    """Thread-safe redactor applying registered literals, key rules, and regexes."""

    def __init__(self, initial_secrets: Iterable[str] = ()) -> None:
        self._lock = threading.Lock()
        self._literals: set[str] = set()
        for value in initial_secrets:
            self.register_secret(value)

    def register_secret(self, value: str | None) -> None:
        if not value:
            return
        cleaned = value.strip()
        # Avoid matching tiny common tokens such as "5" or "on".
        if len(cleaned) < 6:
            return
        with self._lock:
            self._literals.add(cleaned)

    def clear_literals(self) -> None:
        with self._lock:
            self._literals.clear()

    def redact_string(self, text: str) -> str:
        result = text
        with self._lock:
            literals = sorted(self._literals, key=len, reverse=True)
        for secret in literals:
            if secret in result:
                result = result.replace(secret, REDACTED)
        for pattern, replacement in _REGEX_RULES:
            result = pattern.sub(replacement, result)
        return result

    def redact_value(self, value: Any, *, key: str | None = None) -> Any:
        if key is not None:
            normalized = key.strip().lower().replace("-", "_")
            if normalized in _DSN_KEY_NAMES:
                return self.redact_string(str(value)) if value is not None else None
            if normalized in _SENSITIVE_KEY_EXACT or any(
                part in normalized for part in _SENSITIVE_KEY_SUBSTRINGS
            ):
                if (
                    normalized == "authorization"
                    and isinstance(value, str)
                    and value.lower().startswith("bearer ")
                ):
                    return f"Bearer {REDACTED}"
                return REDACTED if value is not None else None

        if isinstance(value, str):
            return self.redact_string(value)
        if isinstance(value, Mapping):
            return {
                str(k): self.redact_value(v, key=str(k))
                for k, v in value.items()
            }
        if isinstance(value, list):
            return [self.redact_value(item) for item in value]
        if isinstance(value, tuple):
            return [self.redact_value(item) for item in value]
        return value


_GLOBAL_REDACTOR = SecretRedactor()


def register_secret(value: str | None) -> None:
    """Register an exact secret literal with the process-wide redactor."""
    _GLOBAL_REDACTOR.register_secret(value)


def register_settings_secrets(settings: RadarSettings) -> None:
    """Register all non-empty secret values from RadarSettings."""
    for value in settings.secret_values():
        _GLOBAL_REDACTOR.register_secret(value)


def redact_string(text: str) -> str:
    """Scrub tokens, headers, URL passwords, query secrets, and emails from text."""
    return _GLOBAL_REDACTOR.redact_string(text)


def redact_obj(obj: Any) -> Any:
    """Recursively redact sensitive keys and string patterns in structured data."""
    return _GLOBAL_REDACTOR.redact_value(obj)


class RedactingFilter(logging.Filter):
    """Logging filter that scrubs formatted message and exception text."""

    def __init__(self, redactor: SecretRedactor | None = None) -> None:
        super().__init__()
        self._redactor = redactor or _GLOBAL_REDACTOR

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except Exception:
            rendered = str(record.msg)
        record.msg = self._redactor.redact_string(rendered)
        record.args = ()
        if record.exc_text:
            record.exc_text = self._redactor.redact_string(record.exc_text)
        return True


class JsonFormatter(logging.Formatter):
    """Format log records as single-line UTF-8 JSON with secret redaction."""

    def __init__(self, redactor: SecretRedactor | None = None) -> None:
        super().__init__()
        self._redactor = redactor or _GLOBAL_REDACTOR

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": self._redactor.redact_string(record.getMessage()),
        }
        extras = {
            key: value
            for key, value in record.__dict__.items()
            if key not in _STANDARD_RECORD_ATTRS and not key.startswith("_")
        }
        if extras:
            sanitized_extras = self._redactor.redact_value(extras)
            if isinstance(sanitized_extras, dict):
                payload.update(sanitized_extras)
        if record.exc_info:
            payload["exception"] = self._redactor.redact_string(
                self.formatException(record.exc_info)
            )
        if record.stack_info:
            payload["stack"] = self._redactor.redact_string(
                self.formatStack(record.stack_info)
            )
        return json.dumps(payload, default=str, ensure_ascii=False)


def configure_logging(
    level: str | int = logging.INFO,
    *,
    settings: RadarSettings | None = None,
) -> None:
    """Configure root JSON logger with redaction filter."""
    if settings is not None:
        register_settings_secrets(settings)
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handler.addFilter(RedactingFilter())

    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(level)


def get_logger(name: str) -> logging.Logger:
    """Return a named logger."""
    return logging.getLogger(name)
