#!/usr/bin/env bash
set -euo pipefail

# Veridex — Idempotent PostgreSQL 16+ Migration Runner
# Applies migrations 001..008 in strict lexicographical order using
# pure IF NOT EXISTS / CREATE OR REPLACE idempotency.
# Zero extra migration tracking table (strictly preserves 14 tables).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATIONS_DIR="${SCRIPT_DIR}/../migrations"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql CLI not found in PATH." >&2
  exit 1
fi

if [[ ! -d "${MIGRATIONS_DIR}" ]]; then
  echo "ERROR: Migrations directory not found: ${MIGRATIONS_DIR}" >&2
  exit 1
fi

mapfile -t MIGRATION_FILES < <(find "${MIGRATIONS_DIR}" -maxdepth 1 -type f -name '*.sql' | LC_ALL=C sort)

if [[ "${#MIGRATION_FILES[@]}" -eq 0 ]]; then
  echo "ERROR: No .sql migration files found in ${MIGRATIONS_DIR}" >&2
  exit 1
fi

echo "Applying ${#MIGRATION_FILES[@]} Veridex migrations in lexicographical order..."

for migration_file in "${MIGRATION_FILES[@]}"; do
  echo "-> $(basename "${migration_file}")"
  psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X -f "${migration_file}"
done

echo "All ${#MIGRATION_FILES[@]} migrations applied successfully."
