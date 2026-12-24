"""Local content-addressed media storage, traversal guards, and session permissions."""

from __future__ import annotations

import hashlib
import logging
import os
import re
import stat
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path, PurePosixPath, PureWindowsPath

logger = logging.getLogger(__name__)

_SAFE_STEM_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SAFE_EXT_RE = re.compile(r"^\.[A-Za-z0-9]{1,10}$")
_ALLOWED_IMAGE_EXTS = frozenset({".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".tif", ".tiff"})
_MAX_FILENAME_LEN = 120


@dataclass(frozen=True)
class StoredMedia:
    """Result of storing a media blob on local disk."""

    sha256: str
    path: Path
    size_bytes: int
    extension: str
    deduplicated: bool
    thumbnail_path: Path | None = None


@dataclass(frozen=True)
class SessionPermissionResult:
    """Outcome of checking Telegram session file permissions."""

    path: Path
    mode_octal: str | None
    compliant: bool
    fixed: bool
    note: str


def compute_sha256(data: bytes) -> str:
    """Compute lowercase hexadecimal SHA-256 digest for raw bytes."""
    return hashlib.sha256(data).hexdigest()


def _detect_extension(filename: str | None, default_ext: str = ".bin") -> str:
    ext = default_ext.lower()
    if not _SAFE_EXT_RE.match(ext):
        ext = ".bin"
    if not filename:
        return ext
    if "\x00" in filename:
        raise ValueError("Filename contains null byte")
    # Inspect basename across both POSIX and Windows separators.
    base = PureWindowsPath(PurePosixPath(filename).name).name
    suffix = Path(base).suffix.lower()
    if _SAFE_EXT_RE.match(suffix):
        return suffix
    return ext


def sanitize_filename(name: str, *, default_ext: str = ".bin") -> str:
    """Sanitize an untrusted filename, rejecting traversal attempts.

    Raises ValueError if the name is empty, contains null bytes, drive prefixes,
    directory traversal segments, or path separators.
    """
    if not name or "\x00" in name:
        raise ValueError("Invalid empty or null-containing filename")
    if ".." in name.replace("\\", "/").split("/"):
        raise ValueError("Path traversal segment is not allowed")
    if "/" in name or "\\" in name:
        raise ValueError("Directory separators are not allowed in filenames")
    if re.match(r"^[A-Za-z]:", name):
        raise ValueError("Drive-prefixed filenames are not allowed")
    if name in {".", ".."}:
        raise ValueError("Relative directory names are not allowed")

    cleaned = _SAFE_STEM_RE.sub("_", name).strip("._ ")
    if not cleaned:
        ext = default_ext if _SAFE_EXT_RE.match(default_ext.lower()) else ".bin"
        return f"file{ext.lower()}"

    p = Path(cleaned)
    stem = p.stem[:80] or "file"
    suffix = p.suffix.lower()
    if not _SAFE_EXT_RE.match(suffix):
        suffix = default_ext.lower() if _SAFE_EXT_RE.match(default_ext.lower()) else ".bin"
    candidate = f"{stem}{suffix}"
    return candidate[:_MAX_FILENAME_LEN]


def safe_resolve_path(base_dir: Path, relative_name: str) -> Path:
    """Resolve a relative file name strictly inside base_dir.

    Raises ValueError on any path traversal, absolute path, or escape outside base_dir.
    """
    if not relative_name or "\x00" in relative_name:
        raise ValueError("Invalid empty or null-containing path")
    if relative_name.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", relative_name):
        raise ValueError("Absolute paths are not allowed")
    parts = relative_name.replace("\\", "/").split("/")
    if any(part in {"", ".", ".."} for part in parts):
        raise ValueError("Path traversal or empty segment is not allowed")

    safe_parts = [sanitize_filename(part) if i == len(parts) - 1 else _sanitize_dir_segment(part) for i, part in enumerate(parts)]
    root = base_dir.resolve()
    target = (root.joinpath(*safe_parts)).resolve()
    if target == root or root not in target.parents:
        raise ValueError("Resolved path escapes media root")
    return target


def _sanitize_dir_segment(segment: str) -> str:
    if not segment or segment in {".", ".."} or "\x00" in segment:
        raise ValueError("Invalid directory segment")
    if "/" in segment or "\\" in segment or re.match(r"^[A-Za-z]:", segment):
        raise ValueError("Directory separator or drive prefix not allowed")
    cleaned = _SAFE_STEM_RE.sub("_", segment).strip("._ ")
    if not cleaned:
        raise ValueError("Directory segment sanitized to empty")
    return cleaned


class MediaStore:
    """Stores downloaded supplier media locally under data/media with SHA-256 deduplication."""

    def __init__(
        self,
        base_dir: str | Path = Path("data/media"),
        *,
        thumb_max_size: tuple[int, int] = (256, 256),
        thumb_quality: int = 80,
    ) -> None:
        self.base_dir = Path(base_dir)
        self.thumb_max_size = thumb_max_size
        self.thumb_quality = thumb_quality

    def path_for_sha256(self, digest: str, extension: str = ".bin") -> Path:
        """Return safe content-addressed disk path for a SHA-256 digest."""
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid SHA-256 hex digest")
        ext = _detect_extension(f"item{extension}", default_ext=".bin")
        return safe_resolve_path(self.base_dir, f"{digest[:2]}/{digest}{ext}")

    def thumbnail_path_for_sha256(self, digest: str) -> Path:
        """Return safe thumbnail path for a SHA-256 digest."""
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("Invalid SHA-256 hex digest")
        return safe_resolve_path(self.base_dir, f"thumbs/{digest[:2]}/{digest}.jpg")

    def store_bytes(
        self,
        data: bytes,
        original_name: str | None = None,
        *,
        default_ext: str = ".bin",
        create_thumbnail: bool = False,
    ) -> StoredMedia:
        """Store raw media bytes with SHA-256 deduplication and optional thumbnailing."""
        digest = compute_sha256(data)
        ext = _detect_extension(original_name, default_ext=default_ext)
        target = self.path_for_sha256(digest, ext)
        target.parent.mkdir(parents=True, exist_ok=True)

        deduplicated = target.exists()
        if not deduplicated:
            tmp_path = target.with_suffix(f"{ext}.tmp")
            tmp_path.write_bytes(data)
            os.replace(tmp_path, target)

        thumb_path: Path | None = None
        if create_thumbnail and ext in _ALLOWED_IMAGE_EXTS:
            thumb_path = self.generate_thumbnail(data, digest)

        return StoredMedia(
            sha256=digest,
            path=target,
            size_bytes=len(data),
            extension=ext,
            deduplicated=deduplicated,
            thumbnail_path=thumb_path,
        )

    def save_named_file(self, relative_name: str, data: bytes) -> Path:
        """Save bytes under a validated relative path strictly inside base_dir."""
        target = safe_resolve_path(self.base_dir, relative_name)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        return target

    def generate_thumbnail(self, data: bytes, digest: str) -> Path | None:
        """Generate a small JPEG thumbnail using Pillow when available.

        Returns None and logs a warning if Pillow is absent or image bytes are unreadable.
        """
        try:
            from PIL import Image
        except ImportError:
            logger.warning("Pillow is not installed; skipping thumbnail generation")
            return None

        thumb_target = self.thumbnail_path_for_sha256(digest)
        if thumb_target.exists():
            return thumb_target

        try:
            with Image.open(BytesIO(data)) as img:
                img = img.convert("RGB")
                img.thumbnail(self.thumb_max_size)
                thumb_target.parent.mkdir(parents=True, exist_ok=True)
                tmp_path = thumb_target.with_suffix(".jpg.tmp")
                img.save(tmp_path, format="JPEG", quality=self.thumb_quality, optimize=True)
                os.replace(tmp_path, thumb_target)
            return thumb_target
        except Exception as exc:
            logger.warning("Thumbnail generation failed for %s: %s", digest[:12], exc)
            return None


def ensure_session_permissions(
    session_path: str | Path,
    *,
    fix: bool = False,
    strict: bool = True,
    allow_missing: bool = False,
) -> SessionPermissionResult:
    """Verify (and optionally fix) that a Telegram session file is mode 0600 on POSIX."""
    path = Path(session_path)
    if not path.exists():
        if allow_missing:
            return SessionPermissionResult(
                path=path,
                mode_octal=None,
                compliant=True,
                fixed=False,
                note="session_file_missing_allowed",
            )
        raise FileNotFoundError(f"Telegram session file not found: {path}")

    if os.name != "posix":
        logger.debug("Skipping POSIX 0600 permission check on non-POSIX OS (%s)", os.name)
        return SessionPermissionResult(
            path=path,
            mode_octal=None,
            compliant=True,
            fixed=False,
            note=f"skipped_non_posix_{os.name}",
        )

    mode = stat.S_IMODE(path.stat().st_mode)
    if mode == 0o600:
        return SessionPermissionResult(
            path=path,
            mode_octal="0o600",
            compliant=True,
            fixed=False,
            note="ok",
        )

    fixed = False
    if fix:
        os.chmod(path, 0o600)
        mode = stat.S_IMODE(path.stat().st_mode)
        fixed = mode == 0o600

    compliant = mode == 0o600
    if not compliant and strict:
        raise PermissionError(
            f"Telegram session file {path} has insecure mode {oct(mode)}; expected 0o600"
        )
    if not compliant:
        logger.warning(
            "Telegram session file %s has insecure mode %s; expected 0o600",
            path,
            oct(mode),
        )

    return SessionPermissionResult(
        path=path,
        mode_octal=oct(mode),
        compliant=compliant,
        fixed=fixed,
        note="fixed_to_0600" if fixed else "insecure_mode",
    )
