"""Read-only Telegram ingestion and local media storage for AUREON Product Radar."""

from .media_store import (
    MediaStore,
    SessionPermissionResult,
    StoredMedia,
    compute_sha256,
    ensure_session_permissions,
    sanitize_filename,
)
from .telegram import (
    AlbumBatch,
    AlbumDebouncer,
    ChannelNotAllowedError,
    FloodWaitBackoffError,
    IngestedMessage,
    InMemoryMessageRepository,
    MessageRepository,
    RawMediaRef,
    TelegramReadOnlyIngestor,
    run_with_flood_wait,
    wrap_untrusted_text,
)

__all__ = [
    "AlbumBatch",
    "AlbumDebouncer",
    "ChannelNotAllowedError",
    "FloodWaitBackoffError",
    "InMemoryMessageRepository",
    "IngestedMessage",
    "MediaStore",
    "MessageRepository",
    "RawMediaRef",
    "SessionPermissionResult",
    "StoredMedia",
    "TelegramReadOnlyIngestor",
    "compute_sha256",
    "ensure_session_permissions",
    "run_with_flood_wait",
    "sanitize_filename",
    "wrap_untrusted_text",
]
