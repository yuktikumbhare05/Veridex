#!/usr/bin/env python3
"""Veridex — Throttled Sample Corpus Seed Runner.

Walks database/seeds/sample_corpus/ (architecture, changelogs, incidents,
policies, synthetic_traps) and ingests documents into Veridex either via:
  - HTTP mode (default): POST /api/v1/ingest/paste on the Express Gateway
    (strictly standard-library Python, zero third-party deps)
  - Direct-DB mode (--mode direct-db): runs the Veridex ingestion pipeline
    directly against PostgreSQL / Supabase (SSL + pooler :6543/:5432 safe,
    never modifies or duplicates existing workspaces or api_keys).

Features:
- Batch throttling aligned with PRD v3.1 (default batch size: 5 est. chunks/batch)
- Configurable per-batch delay (--delay-seconds)
- Dry-run mode (--dry-run) for CI/static validation without a live server or DB
- Windows-safe POSIX source_uri generation, UTF-8-SIG decoding & safe console output
- Safe /api/v1 base URL normalization (prevents /api/v1/api/v1 duplicate prefixes)
- Idempotent ingestion summary reporting & secret-free logging
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CORPUS_DIR = Path(__file__).resolve().parent / "sample_corpus"
DEFAULT_ENV_CANDIDATES = (
    REPO_ROOT / "backend" / "gateway" / ".env",
    REPO_ROOT / "backend" / "worker" / ".env",
)
ALLOWED_EXTENSIONS = {".md", ".txt", ".json"}
CONTENT_TYPE_MAP = {
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
}
CATEGORY_ORDER = (
    "architecture",
    "changelogs",
    "incidents",
    "policies",
    "synthetic_traps",
)
DEFAULT_BATCH_SIZE = 5
EVENT_TS_RE = re.compile(r"event_timestamp:\s*([0-9T:\-\.\+Z]+)", re.IGNORECASE)
SCOPE_RE = re.compile(r"access_scope:\s*(public|internal|restricted)", re.IGNORECASE)
TITLE_RE = re.compile(r"^#\s+(.+)$", re.MULTILINE)
HEADING_RE = re.compile(r"^#{1,6}\s+.+$", re.MULTILINE)
SUMMARY_TABLES = (
    "workspaces",
    "api_keys",
    "documents",
    "chunks",
    "entities",
    "edges",
    "ingestion_jobs",
)


def _configure_stdio_utf8() -> None:
    """Avoid UnicodeEncodeError on Windows cp1252 terminals."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


@dataclass(frozen=True)
class SeedDocument:
    path: Path
    category: str
    source_uri: str
    title: str
    content: str
    content_type: str
    content_hash: str
    access_scope: str
    event_timestamp: str | None
    estimated_chunks: int


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return max(len(text.split()), (len(text) + 3) // 4)


def estimate_chunks(text: str, chunk_size_tokens: int = 500, overlap_tokens: int = 50) -> int:
    """Heading-aware chunk estimator matching the worker's Markdown section chunker."""
    if not text or not text.strip():
        return 0

    sections: list[str] = []
    current: list[str] = []
    for line in text.splitlines():
        if HEADING_RE.match(line) and current:
            body = "\n".join(current).strip()
            if body:
                sections.append(body)
            current = [line]
        else:
            current.append(line)
    if current:
        body = "\n".join(current).strip()
        if body:
            sections.append(body)

    if not sections:
        sections = [text.strip()]

    step = max(chunk_size_tokens - overlap_tokens, 1)
    total = 0
    for section in sections:
        tokens = estimate_tokens(section)
        if tokens <= chunk_size_tokens:
            total += 1
        else:
            total += 1 + ((tokens - chunk_size_tokens + step - 1) // step)
    return max(1, total)


def build_ingest_endpoint(gateway_url: str) -> str:
    """Normalize Gateway base URL so trailing /api/v1 is never duplicated."""
    base = gateway_url.strip().rstrip("/")
    if base.lower().endswith("/api/v1"):
        base = base[: -len("/api/v1")].rstrip("/")
    return f"{base}/api/v1/ingest/paste"


def load_env_file(env_path: Path) -> dict[str, str]:
    """Parse KEY=VALUE entries from a .env file using stdlib only (never logs values)."""
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not key:
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
            val = val[1:-1]
        values[key] = val
    return values


def normalize_database_url(database_url: str) -> str:
    cleaned = database_url.strip()
    if cleaned.startswith("postgres://"):
        cleaned = "postgresql://" + cleaned[len("postgres://") :]
    return cleaned


def resolve_db_ssl(database_url: str, db_ssl_env: str | None = None) -> bool:
    """Determine TLS requirement for PostgreSQL / Supabase pooler connections."""
    parsed = urlparse(database_url)
    query = parse_qs(parsed.query)
    sslmode_vals = [v.lower() for v in query.get("sslmode", [])]
    if "disable" in sslmode_vals:
        return False
    if any(m in {"require", "verify-ca", "verify-full"} for m in sslmode_vals):
        return True

    if db_ssl_env is not None and db_ssl_env.strip() != "":
        norm = db_ssl_env.strip().lower()
        if norm in {"1", "true", "yes", "on", "require"}:
            return True
        if norm in {"0", "false", "no", "off", "disable"}:
            return False

    host = (parsed.hostname or "").lower()
    if host.endswith(".supabase.com") or host.endswith(".supabase.co") or parsed.port == 6543:
        return True
    return False


def parse_iso_timestamp(raw: str | None) -> datetime | None:
    if not raw:
        return None
    candidate = raw.strip().replace(" ", "T")
    if candidate.endswith("Z"):
        candidate = candidate[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(candidate)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def parse_document_metadata(
    path: Path,
    category: str,
    text: str,
    corpus_dir: Path | None = None,
) -> SeedDocument:
    if corpus_dir is not None:
        try:
            rel_posix = path.resolve().relative_to(corpus_dir.resolve()).as_posix()
        except ValueError:
            rel_posix = f"{category}/{path.name}"
    else:
        rel_posix = f"{category}/{path.name}"

    source_uri = f"seed://sample_corpus/{rel_posix}"
    title = path.stem.replace("_", " ").replace("-", " ").title()
    suffix = path.suffix.lower()
    content_type = CONTENT_TYPE_MAP.get(suffix, "text/plain")
    access_scope = "restricted" if category == "synthetic_traps" else "internal"
    event_timestamp: str | None = None

    if suffix == ".json":
        try:
            payload = json.loads(text)
            if isinstance(payload, dict):
                title = str(payload.get("title") or title)
                event_timestamp = payload.get("event_timestamp") or payload.get("timestamp")
                if payload.get("access_scope") in {"public", "internal", "restricted"}:
                    access_scope = payload["access_scope"]
        except json.JSONDecodeError:
            pass
    else:
        head = "\n".join(text.splitlines()[:20])
        title_match = TITLE_RE.search(head)
        if title_match:
            title = title_match.group(1).strip()
        ts_match = EVENT_TS_RE.search(head)
        if ts_match:
            event_timestamp = ts_match.group(1).strip()
        scope_match = SCOPE_RE.search(head)
        if scope_match:
            access_scope = scope_match.group(1).lower()

    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return SeedDocument(
        path=path,
        category=category,
        source_uri=source_uri,
        title=title[:250],
        content=text,
        content_type=content_type,
        content_hash=digest,
        access_scope=access_scope,
        event_timestamp=event_timestamp,
        estimated_chunks=estimate_chunks(text),
    )


def discover_documents(corpus_dir: Path) -> list[SeedDocument]:
    if not corpus_dir.is_dir():
        raise FileNotFoundError(f"Corpus directory not found: {corpus_dir}")

    docs: list[SeedDocument] = []
    for category in CATEGORY_ORDER:
        sub_dir = corpus_dir / category
        if not sub_dir.is_dir():
            continue
        for file_path in sorted(sub_dir.iterdir()):
            if not file_path.is_file():
                continue
            if file_path.suffix.lower() not in ALLOWED_EXTENSIONS:
                continue
            # utf-8-sig handles Windows UTF-8 BOM; universal newlines normalize CRLF -> LF.
            text = file_path.read_text(encoding="utf-8-sig")
            if not text.strip():
                continue
            docs.append(parse_document_metadata(file_path, category, text, corpus_dir=corpus_dir))
    return docs


def post_json(url: str, payload: dict[str, Any], api_key: str, timeout: float = 25.0) -> tuple[int, dict[str, Any]]:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-API-Key": api_key,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {"error": raw[:300]}
        return exc.code, parsed


def chunk_batches(items: list[SeedDocument], max_chunks_per_batch: int) -> list[list[SeedDocument]]:
    batches: list[list[SeedDocument]] = []
    current: list[SeedDocument] = []
    current_chunks = 0
    for doc in items:
        if current and current_chunks + doc.estimated_chunks > max_chunks_per_batch:
            batches.append(current)
            current = []
            current_chunks = 0
        current.append(doc)
        current_chunks += doc.estimated_chunks
    if current:
        batches.append(current)
    return batches


def _resolve_db_config(env_file: Path | None) -> tuple[str, bool, Path | None]:
    """Resolve DATABASE_URL and DB_SSL from environment or .env without printing secrets."""
    loaded_from: Path | None = None
    file_env: dict[str, str] = {}

    if env_file is not None:
        if not env_file.is_file():
            raise FileNotFoundError(f"Env file not found: {env_file}")
        file_env = load_env_file(env_file)
        loaded_from = env_file
    elif not os.environ.get("DATABASE_URL", "").strip():
        for candidate in DEFAULT_ENV_CANDIDATES:
            if candidate.is_file():
                parsed = load_env_file(candidate)
                if parsed.get("DATABASE_URL", "").strip():
                    file_env = parsed
                    loaded_from = candidate
                    break

    raw_url = os.environ.get("DATABASE_URL", "").strip() or file_env.get("DATABASE_URL", "").strip()
    if not raw_url:
        raise RuntimeError(
            "DATABASE_URL is unset. Set DATABASE_URL in the environment or pass --env-file."
        )

    db_url = normalize_database_url(raw_url)
    raw_ssl = os.environ.get("DB_SSL")
    if raw_ssl is None or raw_ssl.strip() == "":
        raw_ssl = file_env.get("DB_SSL")
    use_ssl = resolve_db_ssl(db_url, raw_ssl)
    return db_url, use_ssl, loaded_from


def _decode_json_fields(row: dict[str, Any] | None, fields: tuple[str, ...]) -> dict[str, Any] | None:
    if row is None:
        return None
    for field in fields:
        val = row.get(field)
        if isinstance(val, str):
            try:
                row[field] = json.loads(val)
            except json.JSONDecodeError:
                row[field] = {} if field.endswith("json") and field != "aliases_json" else []
    return row


class _JsonDecodingStoreProxy:
    """Wraps PostgresStore so JSONB columns returned as raw strings by asyncpg are decoded.

    Also caches list_entities per workspace across a single seed run and invalidates on
    upsert_entity / add_entity_alias to avoid redundant round-trips over remote poolers.
    """

    def __init__(self, inner: Any):
        self._inner = inner
        self._entities_cache: dict[str, list[dict[str, Any]]] = {}

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def get_job(self, job_id: Any) -> dict[str, Any] | None:
        return _decode_json_fields(await self._inner.get_job(job_id), ("metadata_json",))

    async def upsert_chunks(self, **kwargs: Any) -> list[dict[str, Any]]:
        rows = await self._inner.upsert_chunks(**kwargs)
        return [_decode_json_fields(dict(r), ("metadata_json",)) or {} for r in rows]

    async def get_document_chunks(self, document_id: Any) -> list[dict[str, Any]]:
        rows = await self._inner.get_document_chunks(document_id)
        return [_decode_json_fields(dict(r), ("metadata_json",)) or {} for r in rows]

    async def list_entities(self, workspace_id: Any) -> list[dict[str, Any]]:
        key = str(workspace_id)
        if key not in self._entities_cache:
            rows = await self._inner.list_entities(workspace_id)
            self._entities_cache[key] = [
                _decode_json_fields(dict(r), ("aliases_json",)) or {} for r in rows
            ]
        return [dict(r) for r in self._entities_cache[key]]

    async def find_fuzzy_entity_candidates(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        rows = await self._inner.find_fuzzy_entity_candidates(*args, **kwargs)
        return [_decode_json_fields(dict(r), ("aliases_json",)) or {} for r in rows]

    async def upsert_entity(self, **kwargs: Any) -> dict[str, Any]:
        ent = _decode_json_fields(await self._inner.upsert_entity(**kwargs), ("aliases_json",)) or {}
        self._entities_cache.pop(str(kwargs.get("workspace_id", "")), None)
        return ent

    async def add_entity_alias(self, entity_id: Any, alias: str) -> None:
        await self._inner.add_entity_alias(entity_id, alias)
        self._entities_cache.clear()


async def _query_table_counts(pool: Any) -> dict[str, int]:
    counts: dict[str, int] = {}
    async with pool.acquire() as conn:
        for table in SUMMARY_TABLES:
            val = await conn.fetchval(f"SELECT COUNT(*)::int FROM {table}")
            counts[table] = int(val or 0)
    return counts


async def run_direct_db_seed(
    docs: list[SeedDocument],
    batches: list[list[SeedDocument]],
    *,
    workspace_name: str,
    workspace_id_arg: str,
    delay_seconds: float,
    env_file: Path | None,
) -> int:
    db_url, use_ssl, loaded_from = _resolve_db_config(env_file)

    # Ensure worker config picks up the selected DB URL/SSL without modifying backend/worker/.
    os.environ["DATABASE_URL"] = db_url
    os.environ["DB_SSL"] = "true" if use_ssl else "false"

    worker_root = REPO_ROOT / "backend" / "worker"
    if not worker_root.is_dir():
        print(f"ERROR: Worker directory not found at {worker_root}", file=sys.stderr)
        return 2
    if str(worker_root) not in sys.path:
        sys.path.insert(0, str(worker_root))

    try:
        from app.config import settings  # type: ignore[import-not-found]
        from app.db import PostgresStore  # type: ignore[import-not-found]
        from app.ingestion.pipeline import IngestionPipeline  # type: ignore[import-not-found]
        from app.ingestion.signal_triage import triage_signal  # type: ignore[import-not-found]
    except ImportError as exc:
        print(
            "ERROR: --mode direct-db requires the worker Python environment "
            "(e.g. backend/worker/.venv/Scripts/python.exe) with asyncpg installed. "
            f"Import error: {exc}",
            file=sys.stderr,
        )
        return 2

    parsed_url = urlparse(db_url)
    print(
        f"Direct-DB mode: host={parsed_url.hostname or 'unknown'} port={parsed_url.port or 5432} "
        f"ssl={use_ssl} env_source={loaded_from.name if loaded_from else 'os.environ'}"
    )
    print(
        f"Pipeline models: llm={settings.llm_mode_label} embeddings={settings.embedding_model_label}"
    )

    base_store = PostgresStore(database_url=db_url, use_ssl=use_ssl)
    await base_store.connect()
    try:
        pool = base_store._require_pool()
        async with pool.acquire() as conn:
            if workspace_id_arg:
                ws_row = await conn.fetchrow(
                    "SELECT id, name FROM workspaces WHERE id = $1::uuid",
                    workspace_id_arg,
                )
            else:
                ws_row = await conn.fetchrow(
                    "SELECT id, name FROM workspaces WHERE name = $1",
                    workspace_name,
                )

        if not ws_row:
            target = workspace_id_arg or workspace_name
            print(
                f"ERROR: Existing workspace '{target}' not found. "
                "Refusing to create or duplicate workspaces.",
                file=sys.stderr,
            )
            return 2

        workspace_id = str(ws_row["id"])
        print(f"Target existing workspace: {ws_row['name']} ({workspace_id})")

        store = _JsonDecodingStoreProxy(base_store)
        pipeline = IngestionPipeline(store)

        seeded = 0
        skipped = 0
        dropped = 0
        failed = 0

        for idx, batch in enumerate(batches, start=1):
            est_batch_chunks = sum(d.estimated_chunks for d in batch)
            print(
                f"[Batch {idx}/{len(batches)}] Processing {len(batch)} document(s) "
                f"(~{est_batch_chunks} est. chunks)...",
                flush=True,
            )
            for doc in batch:
                triage = triage_signal(doc.content)
                if triage.dropped:
                    dropped += 1
                    print(f"  DROP {doc.source_uri} ({triage.reason})", flush=True)
                    continue

                async with pool.acquire() as conn:
                    existing = await conn.fetchrow(
                        """
                        SELECT d.id AS document_id, d.status AS doc_status,
                               j.job_id, j.status AS job_status, j.stage
                        FROM documents d
                        LEFT JOIN LATERAL (
                            SELECT job_id, status, stage
                            FROM ingestion_jobs
                            WHERE document_id = d.id AND workspace_id = $1::uuid
                            ORDER BY started_at DESC NULLS LAST, created_at DESC
                            LIMIT 1
                        ) j ON TRUE
                        WHERE d.workspace_id = $1::uuid
                          AND d.source_uri = $2
                          AND d.content_hash = $3
                          AND d.status <> 'DELETED'
                        ORDER BY d.version DESC
                        LIMIT 1
                        """,
                        workspace_id,
                        doc.source_uri,
                        doc.content_hash,
                    )

                if existing and existing["doc_status"] == "READY" and existing["job_status"] == "READY":
                    skipped += 1
                    print(f"  SKIP {doc.source_uri} (already READY, job_id={existing['job_id']})", flush=True)
                    continue

                doc_id = str(existing["document_id"]) if existing else str(uuid4())
                job_id = str(existing["job_id"]) if existing and existing["job_id"] else str(uuid4())

                await base_store.ensure_document_and_job(
                    job_id=job_id,
                    workspace_id=workspace_id,
                    document_id=doc_id,
                    source_uri=doc.source_uri,
                    title=doc.title,
                    content_type=doc.content_type,
                    content_hash=doc.content_hash,
                    access_scope=doc.access_scope,
                    event_timestamp=parse_iso_timestamp(doc.event_timestamp),
                    metadata={
                        "category": doc.category,
                        "workspace_name": str(ws_row["name"]),
                        "seed_hash": doc.content_hash[:16],
                        "ingest_mode": "direct_db_seed",
                    },
                )

                try:
                    result = await pipeline.process_job(job_id, raw_content=doc.content)
                    if result.get("dropped"):
                        dropped += 1
                        print(f"  DROP {doc.source_uri} ({result.get('reason', 'noise')})", flush=True)
                    else:
                        seeded += 1
                        print(
                            f"  OK   {doc.source_uri} chunks={result.get('chunk_count', 0)} "
                            f"edges={result.get('edge_count', 0)} "
                            f"cache_hits={result.get('cache_hits', 0)} "
                            f"redactions={result.get('redactions_count', 0)}",
                            flush=True,
                        )
                except Exception as exc:
                    failed += 1
                    print(f"  FAIL {doc.source_uri} error={exc}", file=sys.stderr, flush=True)

            if idx < len(batches) and delay_seconds > 0:
                await asyncio.sleep(delay_seconds)

        print(
            f"Summary: seeded={seeded} skipped={skipped} dropped={dropped} "
            f"failed={failed} total={len(docs)}"
        )
        counts = await _query_table_counts(pool)
        print("Live database row counts:")
        for table in SUMMARY_TABLES:
            print(f"  - {table}: {counts[table]}")

        return 1 if failed > 0 else 0
    finally:
        await base_store.close()


def run_http_seed(
    docs: list[SeedDocument],
    batches: list[list[SeedDocument]],
    *,
    gateway_url: str,
    api_key_env: str,
    workspace: str,
    workspace_id: str,
    delay_seconds: float,
) -> int:
    api_key = os.environ.get(api_key_env, "").strip()
    if not api_key:
        print(f"ERROR: Environment variable '{api_key_env}' is empty or unset.", file=sys.stderr)
        return 2

    endpoint = build_ingest_endpoint(gateway_url)
    accepted = 0
    dropped = 0
    failed = 0

    for idx, batch in enumerate(batches, start=1):
        est_batch_chunks = sum(d.estimated_chunks for d in batch)
        print(
            f"[Batch {idx}/{len(batches)}] Submitting {len(batch)} document(s) "
            f"(~{est_batch_chunks} est. chunks) to {endpoint}..."
        )
        for doc in batch:
            payload: dict[str, Any] = {
                "title": doc.title,
                "source_uri": doc.source_uri,
                "content": doc.content,
                "content_type": doc.content_type,
                "access_scope": doc.access_scope,
                "metadata": {
                    "category": doc.category,
                    "workspace_name": workspace,
                    "seed_hash": doc.content_hash[:16],
                },
            }
            if workspace_id:
                payload["workspace_id"] = workspace_id
            if doc.event_timestamp:
                payload["event_timestamp"] = doc.event_timestamp

            status, body = post_json(endpoint, payload, api_key)
            if status in (200, 202):
                if body.get("dropped"):
                    dropped += 1
                    print(f"  DROP {status} {doc.source_uri} ({body.get('reason', 'noise')})")
                else:
                    accepted += 1
                    reused_tag = " reused=true" if body.get("reused") else ""
                    print(
                        f"  OK   {status} {doc.source_uri} "
                        f"job_id={body.get('job_id', 'n/a')}{reused_tag}"
                    )
            else:
                failed += 1
                print(f"  FAIL {status} {doc.source_uri} {body.get('error', body)}", file=sys.stderr)

        if idx < len(batches) and delay_seconds > 0:
            time.sleep(delay_seconds)

    print(f"Summary: accepted={accepted} dropped={dropped} failed={failed} total={len(docs)}")
    return 1 if failed > 0 else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Veridex throttled corpus seed runner")
    parser.add_argument(
        "--mode",
        choices=("http", "direct-db"),
        default="http",
        help="Ingestion mode: 'http' (Gateway API, default) or 'direct-db' (PostgreSQL/Supabase via worker pipeline)",
    )
    parser.add_argument(
        "--corpus-dir",
        type=Path,
        default=DEFAULT_CORPUS_DIR,
        help="Path to sample_corpus directory",
    )
    parser.add_argument(
        "--gateway-url",
        default=os.environ.get("VERIDEX_GATEWAY_URL", "http://localhost:4000"),
        help="Express Gateway base URL (with or without trailing /api/v1)",
    )
    parser.add_argument(
        "--api-key-env",
        default="VERIDEX_API_KEY",
        help="Environment variable holding the workspace API key (HTTP mode)",
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=None,
        help="Optional .env file for DATABASE_URL / DB_SSL in direct-db mode",
    )
    parser.add_argument(
        "--workspace",
        default="prod-core",
        help="Target workspace name (must already exist in direct-db mode)",
    )
    parser.add_argument(
        "--workspace-id",
        default=os.environ.get("VERIDEX_WORKSPACE_ID", ""),
        help="Optional target workspace UUID",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help="Maximum estimated chunks per throttled batch (PRD v3.1 default: 5)",
    )
    parser.add_argument(
        "--delay-seconds",
        type=float,
        default=2.0,
        help="Sleep delay in seconds between throttled batches",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Discover and validate corpus without sending HTTP requests or writing to DB",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_stdio_utf8()
    args = build_parser().parse_args(argv)
    if args.batch_size < 1:
        print("ERROR: --batch-size must be >= 1", file=sys.stderr)
        return 2
    if args.delay_seconds < 0:
        print("ERROR: --delay-seconds must be >= 0", file=sys.stderr)
        return 2

    docs = discover_documents(args.corpus_dir)
    if not docs:
        print(f"ERROR: No seed documents discovered in {args.corpus_dir}", file=sys.stderr)
        return 1

    counts: dict[str, int] = {cat: 0 for cat in CATEGORY_ORDER}
    total_chunks = 0
    for doc in docs:
        counts[doc.category] = counts.get(doc.category, 0) + 1
        total_chunks += doc.estimated_chunks

    batches = chunk_batches(docs, args.batch_size)
    print(f"Discovered {len(docs)} documents (~{total_chunks} est. chunks) across {len(batches)} throttled batches:")
    for cat in CATEGORY_ORDER:
        print(f"  - {cat}: {counts.get(cat, 0)}")

    if args.dry_run:
        print(f"Dry-run mode enabled (mode={args.mode}): no HTTP requests sent and no DB writes made.")
        return 0

    if args.mode == "direct-db":
        return asyncio.run(
            run_direct_db_seed(
                docs,
                batches,
                workspace_name=args.workspace,
                workspace_id_arg=args.workspace_id.strip(),
                delay_seconds=args.delay_seconds,
                env_file=args.env_file,
            )
        )

    return run_http_seed(
        docs,
        batches,
        gateway_url=args.gateway_url,
        api_key_env=args.api_key_env,
        workspace=args.workspace,
        workspace_id=args.workspace_id.strip(),
        delay_seconds=args.delay_seconds,
    )


if __name__ == "__main__":
    raise SystemExit(main())
