#!/bin/sh
# Nightly encrypted pg_dump for AUREON Product Radar (POSIX sh, LF).
#
# Required env:
#   DATABASE_URL                 Postgres / Supabase DSN (NEVER printed)
# Encryption (choose ONE; refuses to run if none is set):
#   BACKUP_AGE_RECIPIENT         Preferred: age public key (no private key on VM)
#   BACKUP_GPG_PASSPHRASE        gpg symmetric AES-256 (read via fd 3, never argv)
#   BACKUP_PASSPHRASE            openssl aes-256-cbc -pbkdf2 (read via env, never argv)
# Optional env:
#   BACKUP_DIR                   Destination directory (default: ./backups)
#   BACKUP_RETENTION_DAYS        Delete backups older than N days (default: 30)
#   BACKUP_UPLOAD_CMD            Optional shell hook called with encrypted file path as $1
#   BACKUP_RCLONE_REMOTE         Optional rclone destination (e.g. remote:bucket/radar)
#   DRY_RUN                      Set to 1 to validate config without calling pg_dump

set -eu
umask 077

die() {
    printf '%s\n' "ERROR: $1" >&2
    exit 1
}

if [ -z "${DATABASE_URL:-}" ]; then
    die "DATABASE_URL is required (refusing to run backup)."
fi

ENC_MODE=""
EXT=""
if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    ENC_MODE="age"
    EXT="age"
elif [ -n "${BACKUP_GPG_PASSPHRASE:-}" ]; then
    ENC_MODE="gpg"
    EXT="gpg"
elif [ -n "${BACKUP_PASSPHRASE:-}" ]; then
    ENC_MODE="openssl"
    EXT="enc"
else
    die "Encryption key required: set BACKUP_AGE_RECIPIENT, BACKUP_GPG_PASSPHRASE, or BACKUP_PASSPHRASE."
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"

case "$BACKUP_RETENTION_DAYS" in
    ''|*[!0-9]*)
        die "BACKUP_RETENTION_DAYS must be a positive integer."
        ;;
esac
if [ "$BACKUP_RETENTION_DAYS" -lt 1 ]; then
    die "BACKUP_RETENTION_DAYS must be >= 1."
fi

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/radar_${TIMESTAMP}.sql.gz.${EXT}"
TMP_FILE="${OUT_FILE}.tmp.$$"

cleanup() {
    rm -f "$TMP_FILE"
}
trap cleanup EXIT INT TERM

if [ "${DRY_RUN:-0}" = "1" ]; then
    printf '%s\n' "DRY_RUN ok: mode=${ENC_MODE} target=${OUT_FILE} retention_days=${BACKUP_RETENTION_DAYS}"
    exit 0
fi

command -v pg_dump >/dev/null 2>&1 || die "pg_dump not found in PATH."
command -v gzip >/dev/null 2>&1 || die "gzip not found in PATH."

case "$ENC_MODE" in
    age)
        command -v age >/dev/null 2>&1 || die "age binary not found in PATH."
        pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip -9 | age -r "$BACKUP_AGE_RECIPIENT" > "$TMP_FILE"
        ;;
    gpg)
        command -v gpg >/dev/null 2>&1 || die "gpg binary not found in PATH."
        # Pass passphrase on fd 3 so it never appears in process args or logs.
        exec 3<<EOF
${BACKUP_GPG_PASSPHRASE}
EOF
        pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip -9 | \
            gpg --batch --yes --symmetric --cipher-algo AES256 --pinentry-mode loopback --passphrase-fd 3 -o "$TMP_FILE"
        exec 3<&-
        ;;
    openssl)
        command -v openssl >/dev/null 2>&1 || die "openssl binary not found in PATH."
        export BACKUP_PASSPHRASE
        pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip -9 | \
            openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:BACKUP_PASSPHRASE -out "$TMP_FILE"
        ;;
esac

if [ ! -s "$TMP_FILE" ]; then
    die "Encrypted backup file is empty; aborting."
fi

mv "$TMP_FILE" "$OUT_FILE"
chmod 600 "$OUT_FILE"
printf '%s\n' "Backup created: ${OUT_FILE}"

if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
    command -v rclone >/dev/null 2>&1 || die "rclone not found in PATH for off-VM upload."
    rclone copy "$OUT_FILE" "$BACKUP_RCLONE_REMOTE"
    printf '%s\n' "Backup uploaded via rclone."
fi

if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
    sh -c "$BACKUP_UPLOAD_CMD" _ "$OUT_FILE"
    printf '%s\n' "Backup upload hook completed."
fi

# Retention pruning for encrypted radar backups only.
find "$BACKUP_DIR" -maxdepth 1 -type f \
    \( -name 'radar_*.sql.gz.age' -o -name 'radar_*.sql.gz.gpg' -o -name 'radar_*.sql.gz.enc' \) \
    -mtime "+${BACKUP_RETENTION_DAYS}" -delete

printf '%s\n' "Retention pruning completed (>${BACKUP_RETENTION_DAYS} days)."
