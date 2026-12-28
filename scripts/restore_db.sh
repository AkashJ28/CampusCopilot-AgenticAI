#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF' >&2
Usage: restore_db.sh <dump-file> --confirm-restore [--i-understand-production]

Requires:
  - DATABASE_URL environment variable (never hardcoded or printed)
  - Explicit --confirm-restore flag
  - Explicit --i-understand-production flag when NODE_ENV=production
EOF
}

DUMP_FILE=""
CONFIRM_RESTORE=0
UNDERSTAND_PRODUCTION=0

for arg in "$@"; do
  case "$arg" in
    --confirm-restore)
      CONFIRM_RESTORE=1
      ;;
    --i-understand-production)
      UNDERSTAND_PRODUCTION=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Error: Unknown option: $arg" >&2
      usage
      exit 1
      ;;
    *)
      if [ -n "$DUMP_FILE" ]; then
        echo "Error: Unexpected extra argument: $arg" >&2
        usage
        exit 1
      fi
      DUMP_FILE="$arg"
      ;;
  esac
done

if [ -z "$DUMP_FILE" ]; then
  echo "Error: Missing <dump-file> argument." >&2
  usage
  exit 1
fi

if [ "$CONFIRM_RESTORE" -ne 1 ]; then
  echo "Error: Refusing to restore without explicit --confirm-restore flag." >&2
  usage
  exit 1
fi

NODE_ENV_LOWER="$(printf '%s' "${NODE_ENV:-}" | tr '[:upper:]' '[:lower:]')"
if [ "$NODE_ENV_LOWER" = "production" ] && [ "$UNDERSTAND_PRODUCTION" -ne 1 ]; then
  echo "WARNING: NODE_ENV is set to production. This operation will DROP and recreate database objects." >&2
  echo "Error: Refusing production restore without explicit --i-understand-production flag." >&2
  exit 1
fi

if [ -z "${DATABASE_URL:-}" ]; then
  echo "Error: DATABASE_URL environment variable is required." >&2
  exit 1
fi

if [ ! -f "$DUMP_FILE" ] || [ ! -r "$DUMP_FILE" ] || [ ! -s "$DUMP_FILE" ]; then
  echo "Error: Dump file does not exist, is unreadable, or is empty: ${DUMP_FILE}" >&2
  exit 1
fi

if ! command -v pg_restore >/dev/null 2>&1; then
  echo "Error: pg_restore is not installed or not in PATH." >&2
  exit 1
fi

echo "Verifying dump archive readability..."
pg_restore --list "$DUMP_FILE" >/dev/null

echo "WARNING: Restoring ${DUMP_FILE} into the target DATABASE_URL with --clean --if-exists --single-transaction." >&2
pg_restore --clean --if-exists --no-owner --no-acl --single-transaction -d "$DATABASE_URL" "$DUMP_FILE"
echo "Database restore completed successfully."
