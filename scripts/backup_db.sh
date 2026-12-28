#!/usr/bin/env bash
set -euo pipefail
umask 077

if [ -z "${DATABASE_URL:-}" ]; then
  echo "Error: DATABASE_URL environment variable is required." >&2
  exit 1
fi

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "Error: pg_dump is not installed or not in PATH." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p -m 0700 "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

TIMESTAMP="$(date -u +"%Y%m%dT%H%M%SZ")"
OUT_FILE="${BACKUP_DIR}/campus_copilot_${TIMESTAMP}.dump"
TEMP_FILE="${OUT_FILE}.tmp"

cleanup_temp() {
  rm -f "$TEMP_FILE"
}
trap cleanup_temp EXIT

echo "Starting PostgreSQL backup to ${OUT_FILE}..."
pg_dump -Fc --no-owner --no-acl "$DATABASE_URL" -f "$TEMP_FILE"

if [ ! -s "$TEMP_FILE" ]; then
  echo "Error: Backup file is missing or empty." >&2
  exit 1
fi

if command -v pg_restore >/dev/null 2>&1; then
  if ! pg_restore --list "$TEMP_FILE" >/dev/null; then
    echo "Error: pg_restore --list verification failed for backup." >&2
    exit 1
  fi
else
  echo "Warning: pg_restore not found; skipping archive list verification." >&2
fi

chmod 0600 "$TEMP_FILE"
mv -f "$TEMP_FILE" "$OUT_FILE"
trap - EXIT

echo "Backup completed and verified: ${OUT_FILE}"

if [ -n "${BACKUP_RETENTION_DAYS:-}" ]; then
  if [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
    echo "Pruning backups matching campus_copilot_*.dump older than ${BACKUP_RETENTION_DAYS} day(s)..."
    find "$BACKUP_DIR" -maxdepth 1 -type f -name 'campus_copilot_*.dump' -mtime +"$BACKUP_RETENTION_DAYS" -delete
  else
    echo "Warning: BACKUP_RETENTION_DAYS must be a non-negative integer; skipping cleanup." >&2
  fi
fi
