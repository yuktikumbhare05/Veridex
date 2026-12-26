#!/usr/bin/env bash
set -euo pipefail

# Veridex — Local Development Database Reset Script
# Safety guard: refuses to run unless DATABASE_URL targets localhost, 127.0.0.1, or postgres.
# Drops the 14 Veridex tables & 4 PL/pgSQL functions, re-applies migrations 001..008,
# and seeds sample_workspaces.sql.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATE_SCRIPT="${SCRIPT_DIR}/migrate.sh"
SEED_SQL="${SCRIPT_DIR}/../seeds/sample_workspaces.sql"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql CLI not found in PATH." >&2
  exit 1
fi

# Extract host portion from postgresql://[user[:pass]@]host[:port][/db][?query]
DB_AUTHORITY="${DATABASE_URL#*://}"
DB_AUTHORITY="${DB_AUTHORITY%%/*}"
DB_AUTHORITY="${DB_AUTHORITY%%\?*}"
DB_HOSTPORT="${DB_AUTHORITY##*@}"
if [[ "${DB_HOSTPORT}" == \[*\]* ]]; then
  DB_HOST="${DB_HOSTPORT%%]*}"
  DB_HOST="${DB_HOST#\[}"
else
  DB_HOST="${DB_HOSTPORT%%:*}"
fi

DB_HOST_LOWER="$(printf '%s' "${DB_HOST}" | tr '[:upper:]' '[:lower:]')"

case "${DB_HOST_LOWER}" in
  localhost|127.0.0.1|postgres)
    ;;
  *)
    echo "REFUSED: reset_dev_db.sh only permits local/dev hosts (localhost, 127.0.0.1, postgres)." >&2
    echo "Detected host: '${DB_HOST_LOWER:-<empty>}'" >&2
    exit 1
    ;;
esac

if [[ ! -f "${MIGRATE_SCRIPT}" ]]; then
  echo "ERROR: migrate.sh not found at ${MIGRATE_SCRIPT}" >&2
  exit 1
fi

if [[ ! -f "${SEED_SQL}" ]]; then
  echo "ERROR: sample_workspaces.sql not found at ${SEED_SQL}" >&2
  exit 1
fi

echo "Resetting local Veridex dev database on host '${DB_HOST_LOWER}'..."

psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X <<'SQL'
DROP FUNCTION IF EXISTS find_graph_conflicts(UUID, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS compute_blast_radius(UUID, UUID, TIMESTAMPTZ, INT, INT);
DROP FUNCTION IF EXISTS traverse_temporal_graph(UUID, UUID, TIMESTAMPTZ, INT, INT);
DROP FUNCTION IF EXISTS hybrid_rrf_search(UUID, TEXT, vector, TEXT[], INT, INT);

DROP TABLE IF EXISTS
  extraction_cache,
  evaluation_runs,
  query_traces,
  case_messages,
  case_pins,
  cases,
  ingestion_jobs,
  edges,
  entity_merges,
  entities,
  chunks,
  documents,
  api_keys,
  workspaces
CASCADE;
SQL

bash "${MIGRATE_SCRIPT}"

echo "-> Seeding $(basename "${SEED_SQL}")"
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X -f "${SEED_SQL}"

echo "Local Veridex dev database reset and seeded successfully."
