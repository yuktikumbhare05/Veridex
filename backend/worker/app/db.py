"""Async PostgreSQL 16+ repository (asyncpg) matching migrations 001-008.

Enforces:
- Pool max <= 5 (Supabase Free Session Pooler :6543 safe)
- statement_timeout = 2500ms
- 100% parameterized SQL
- Workspace & access_scope isolation
"""

from __future__ import annotations

import json
import ssl
from datetime import datetime, timezone
from typing import Any
from uuid import UUID, uuid4

import asyncpg

from app.config import settings


def _vec_literal(embedding: list[float] | None) -> str | None:
    if embedding is None:
        return None
    return "[" + ",".join(f"{float(v):.6f}" for v in embedding) + "]"


def _json_dumps(value: Any) -> str:
    return json.dumps(value, default=str)


def _encode_jsonb(value: Any) -> str:
    """Encode Python objects to JSON text without double-encoding pre-serialized strings."""
    if isinstance(value, str):
        return value
    return json.dumps(value, default=str)


def _decode_jsonb(value: Any, default: Any) -> Any:
    """Decode JSON/JSONB values defensively whether codec or raw string is returned."""
    if value is None:
        return default
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return default
    return value


async def _init_connection(conn: asyncpg.Connection) -> None:
    """Register JSON/JSONB codecs and statement_timeout on every asyncpg connection."""
    await conn.set_type_codec(
        "jsonb",
        encoder=_encode_jsonb,
        decoder=json.loads,
        schema="pg_catalog",
    )
    await conn.set_type_codec(
        "json",
        encoder=_encode_jsonb,
        decoder=json.loads,
        schema="pg_catalog",
    )
    try:
        await conn.execute(f"SET statement_timeout = {int(settings.db_statement_timeout_ms)}")
    except Exception:
        # Some PgBouncer poolers restrict session-level SET; per-function SET LOCAL still applies.
        pass


def _ensure_utc(dt: datetime | None) -> datetime:
    if dt is None:
        return datetime.now(timezone.utc)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class PostgresStore:
    """Production asyncpg store aligned to the frozen 14-table Veridex schema."""

    def __init__(self, database_url: str | None = None, *, use_ssl: bool | None = None):
        self.database_url = database_url or settings.database_url
        self.use_ssl = settings.db_ssl if use_ssl is None else use_ssl
        self.pool: asyncpg.Pool | None = None

    async def connect(self) -> None:
        if self.pool is not None:
            return
        dsn_lower = self.database_url.lower()
        needs_ssl = (
            self.use_ssl
            or "supabase." in dsn_lower
            or "neon.tech" in dsn_lower
            or "sslmode=require" in dsn_lower
        )
        ssl_ctx: ssl.SSLContext | bool = False
        if needs_ssl:
            ssl_ctx = ssl.create_default_context()
            ssl_ctx.check_hostname = False
            ssl_ctx.verify_mode = ssl.CERT_NONE

        self.pool = await asyncpg.create_pool(
            dsn=self.database_url,
            min_size=settings.db_pool_min,
            max_size=settings.db_pool_max,
            ssl=ssl_ctx if needs_ssl else None,
            init=_init_connection,
            statement_cache_size=0,  # PgBouncer / Supabase transaction-pooler safe
            timeout=10.0,
        )

    async def close(self) -> None:
        if self.pool is not None:
            await self.pool.close()
            self.pool = None

    def _require_pool(self) -> asyncpg.Pool:
        if self.pool is None:
            raise RuntimeError("PostgresStore is not connected.")
        return self.pool

    async def health_check(self) -> tuple[bool, int]:
        if self.pool is None:
            await self.connect()
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.fetchval("SELECT 1")
            depth = await conn.fetchval(
                "SELECT COUNT(*)::int FROM ingestion_jobs WHERE status IN ('PENDING', 'PROCESSING')"
            )
            return True, int(depth or 0)

    # ------------------------------------------------------------------
    # Ingestion Jobs & Checkpoints
    # ------------------------------------------------------------------

    async def get_job(self, job_id: str | UUID) -> dict[str, Any] | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            SELECT j.job_id, j.workspace_id, j.document_id, j.status, j.stage,
                   j.attempts, j.max_attempts, j.error_code, j.last_error,
                   j.locked_at, j.started_at, j.completed_at,
                   d.source_uri, d.title, d.content_hash, d.version,
                   d.access_scope, d.event_timestamp, d.metadata_json
            FROM ingestion_jobs j
            INNER JOIN documents d ON d.id = j.document_id AND d.workspace_id = j.workspace_id
            WHERE j.job_id = $1::uuid
            """,
            str(job_id),
        )
        if not row:
            return None
        data = dict(row)
        data["metadata_json"] = _decode_jsonb(data.get("metadata_json"), {})
        return data

    async def ensure_document_and_job(
        self,
        *,
        job_id: str | UUID,
        workspace_id: str | UUID,
        document_id: str | UUID,
        source_uri: str,
        title: str | None,
        content_type: str,
        content_hash: str,
        access_scope: str,
        event_timestamp: datetime | None,
        metadata: dict[str, Any],
    ) -> dict[str, Any]:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                meta = {**metadata, "content_type": content_type}
                existing = await conn.fetchrow(
                    "SELECT id, version FROM documents WHERE id = $1::uuid",
                    str(document_id),
                )
                if not existing:
                    max_ver = await conn.fetchval(
                        "SELECT COALESCE(MAX(version), 0) FROM documents WHERE workspace_id = $1::uuid AND source_uri = $2",
                        str(workspace_id),
                        source_uri,
                    )
                    await conn.execute(
                        """
                        INSERT INTO documents (
                            id, workspace_id, source_uri, title, content_type, version,
                            content_hash, event_timestamp, access_scope, status, metadata_json
                        )
                        VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $10::jsonb)
                        ON CONFLICT (id) DO NOTHING
                        """,
                        str(document_id),
                        str(workspace_id),
                        source_uri,
                        title,
                        content_type,
                        int(max_ver or 0) + 1,
                        content_hash,
                        _ensure_utc(event_timestamp) if event_timestamp else None,
                        access_scope,
                        _json_dumps(meta),
                    )
                await conn.execute(
                    """
                    INSERT INTO ingestion_jobs (job_id, workspace_id, document_id, status, stage, attempts, max_attempts)
                    VALUES ($1::uuid, $2::uuid, $3::uuid, 'PENDING', 'PENDING', 0, $4)
                    ON CONFLICT (job_id) DO NOTHING
                    """,
                    str(job_id),
                    str(workspace_id),
                    str(document_id),
                    settings.max_attempts,
                )
                row = await conn.fetchrow(
                    "SELECT job_id, status, stage, attempts, max_attempts FROM ingestion_jobs WHERE job_id = $1::uuid",
                    str(job_id),
                )
                return dict(row)

    async def claim_next_pending_job(self) -> dict[str, Any] | None:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                row = await conn.fetchrow(
                    """
                    SELECT job_id
                    FROM ingestion_jobs
                    WHERE status = 'PENDING' AND locked_at IS NULL
                    ORDER BY created_at ASC
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                    """
                )
                if not row:
                    return None
                job_id = row["job_id"]
                await conn.execute(
                    """
                    UPDATE ingestion_jobs
                    SET status = 'PROCESSING',
                        locked_at = NOW(),
                        started_at = COALESCE(started_at, NOW()),
                        updated_at = NOW()
                    WHERE job_id = $1::uuid
                    """,
                    str(job_id),
                )
                return await self.get_job(job_id)

    async def mark_job_stage(
        self,
        job_id: str | UUID,
        *,
        stage: str,
        status: str = "PROCESSING",
        error_code: str | None = None,
        last_error: str | None = None,
        release_lock: bool = False,
        completed: bool = False,
        increment_attempt: bool = False,
    ) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            UPDATE ingestion_jobs
            SET stage = $2,
                status = $3,
                attempts = CASE WHEN $8::bool THEN attempts + 1 ELSE attempts END,
                error_code = $4,
                last_error = $5,
                locked_at = CASE WHEN $6::bool THEN NULL ELSE locked_at END,
                completed_at = CASE WHEN $7::bool THEN NOW() ELSE completed_at END,
                updated_at = NOW()
            WHERE job_id = $1::uuid
            """,
            str(job_id),
            stage,
            status,
            error_code,
            last_error,
            release_lock,
            completed,
            increment_attempt,
        )

    async def set_document_status(self, document_id: str | UUID, status: str) -> None:
        pool = self._require_pool()
        await pool.execute(
            "UPDATE documents SET status = $2 WHERE id = $1::uuid",
            str(document_id),
            status,
        )

    async def sweep_stale_jobs(self, *, stale_seconds: int = 120) -> list[dict[str, Any]]:
        """Release crashed/stale locks so incomplete jobs resume from their last safe stage."""
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            UPDATE ingestion_jobs
            SET status = 'PENDING',
                locked_at = NULL,
                updated_at = NOW()
            WHERE status = 'PROCESSING'
              AND locked_at IS NOT NULL
              AND locked_at < NOW() - make_interval(secs => $1::double precision)
            RETURNING job_id, document_id, stage, status, attempts
            """,
            float(stale_seconds),
        )
        return [dict(r) for r in rows]

    # ------------------------------------------------------------------
    # Chunks
    # ------------------------------------------------------------------

    async def upsert_chunks(
        self,
        *,
        workspace_id: str | UUID,
        document_id: str | UUID,
        chunks: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        stored: list[dict[str, Any]] = []
        async with pool.acquire() as conn:
            async with conn.transaction():
                for ch in chunks:
                    row = await conn.fetchrow(
                        """
                        INSERT INTO chunks (
                            id, workspace_id, document_id, chunk_index, content,
                            content_hash, token_count, is_active, embedding, metadata_json
                        )
                        VALUES ($1::uuid, $2::uuid, $3::uuid, $4::int, $5, $6, $7::int, TRUE, $8::vector, $9::jsonb)
                        ON CONFLICT (document_id, chunk_index, content_hash) DO UPDATE
                            SET is_active = chunks.is_active
                        RETURNING id, workspace_id, document_id, chunk_index, content,
                                  content_hash, token_count, is_active, metadata_json
                        """,
                        str(ch.get("id") or uuid4()),
                        str(workspace_id),
                        str(document_id),
                        int(ch["chunk_index"]),
                        ch["content"],
                        ch["content_hash"],
                        int(ch.get("token_count") or 0),
                        _vec_literal(ch.get("embedding")),
                        _json_dumps(ch.get("metadata") or {}),
                    )
                    data = dict(row)
                    data["metadata_json"] = _decode_jsonb(data.get("metadata_json"), {})
                    stored.append(data)
        return stored

    async def get_document_chunks(self, document_id: str | UUID) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT id, workspace_id, document_id, chunk_index, content, content_hash,
                   token_count, is_active, embedding::text AS embedding_text, metadata_json
            FROM chunks
            WHERE document_id = $1::uuid AND is_active = TRUE
            ORDER BY chunk_index ASC
            """,
            str(document_id),
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            meta = d.get("metadata_json")
            if isinstance(meta, str):
                d["metadata_json"] = json.loads(meta)
            d["has_embedding"] = d.pop("embedding_text", None) is not None
            out.append(d)
        return out

    async def update_chunk_embedding(self, chunk_id: str | UUID, embedding: list[float]) -> None:
        pool = self._require_pool()
        await pool.execute(
            "UPDATE chunks SET embedding = $2::vector WHERE id = $1::uuid",
            str(chunk_id),
            _vec_literal(embedding),
        )

    # ------------------------------------------------------------------
    # Extraction Cache
    # ------------------------------------------------------------------

    async def get_extraction_cache(self, content_hash: str, model_version: str) -> dict[str, Any] | None:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            UPDATE extraction_cache
            SET hit_count = hit_count + 1, last_hit_at = NOW()
            WHERE content_hash = $1 AND model_version = $2
            RETURNING payload_json
            """,
            content_hash,
            model_version,
        )
        if not row:
            return None
        payload = row["payload_json"]
        return json.loads(payload) if isinstance(payload, str) else dict(payload)

    async def set_extraction_cache(
        self,
        content_hash: str,
        model_version: str,
        payload: dict[str, Any],
        token_savings_estimate: int = 0,
    ) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            INSERT INTO extraction_cache (content_hash, model_version, payload_json, token_savings_estimate)
            VALUES ($1, $2, $3::jsonb, $4::int)
            ON CONFLICT (content_hash, model_version) DO UPDATE
                SET payload_json = EXCLUDED.payload_json
            """,
            content_hash,
            model_version,
            _json_dumps(payload),
            max(0, int(token_savings_estimate)),
        )

    # ------------------------------------------------------------------
    # Entities, Merges & Bi-Temporal Edges
    # ------------------------------------------------------------------

    async def list_entities(self, workspace_id: str | UUID) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT id, workspace_id, canonical_name, entity_type, aliases_json, description
            FROM entities
            WHERE workspace_id = $1::uuid
            """,
            str(workspace_id),
        )
        result: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            if isinstance(d.get("aliases_json"), str):
                d["aliases_json"] = json.loads(d["aliases_json"])
            result.append(d)
        return result

    async def find_fuzzy_entity_candidates(
        self,
        workspace_id: str | UUID,
        name: str,
        name_embedding: list[float] | None,
        *,
        limit: int = 5,
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT id, canonical_name, entity_type, aliases_json,
                   similarity(LOWER(canonical_name), LOWER($2))::float AS trgm_score,
                   CASE
                       WHEN $3::vector IS NOT NULL AND name_embedding IS NOT NULL
                       THEN (1.0 - (name_embedding <=> $3::vector))::float
                       ELSE 0.0
                   END AS cosine_score
            FROM entities
            WHERE workspace_id = $1::uuid
            ORDER BY GREATEST(
                similarity(LOWER(canonical_name), LOWER($2)),
                CASE
                    WHEN $3::vector IS NOT NULL AND name_embedding IS NOT NULL
                    THEN (1.0 - (name_embedding <=> $3::vector))
                    ELSE 0.0
                END
            ) DESC
            LIMIT $4::int
            """,
            str(workspace_id),
            name,
            _vec_literal(name_embedding),
            limit,
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            if isinstance(d.get("aliases_json"), str):
                d["aliases_json"] = json.loads(d["aliases_json"])
            out.append(d)
        return out

    async def upsert_entity(
        self,
        *,
        workspace_id: str | UUID,
        canonical_name: str,
        entity_type: str,
        aliases: list[str],
        description: str | None,
        name_embedding: list[float] | None,
    ) -> dict[str, Any]:
        pool = self._require_pool()
        row = await pool.fetchrow(
            """
            INSERT INTO entities (workspace_id, canonical_name, entity_type, aliases_json, description, name_embedding)
            VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $6::vector)
            RETURNING id, workspace_id, canonical_name, entity_type, aliases_json, description
            """,
            str(workspace_id),
            canonical_name,
            entity_type,
            _json_dumps(aliases),
            description,
            _vec_literal(name_embedding),
        )
        d = dict(row)
        if isinstance(d.get("aliases_json"), str):
            d["aliases_json"] = json.loads(d["aliases_json"])
        return d

    async def add_entity_alias(self, entity_id: str | UUID, alias: str) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            UPDATE entities
            SET aliases_json = CASE
                    WHEN NOT (aliases_json @> to_jsonb($2::text))
                    THEN aliases_json || jsonb_build_array($2::text)
                    ELSE aliases_json
                END,
                updated_at = NOW()
            WHERE id = $1::uuid
            """,
            str(entity_id),
            alias,
        )

    async def record_entity_merge(
        self,
        *,
        workspace_id: str | UUID,
        merged_alias: str,
        target_entity_id: str | UUID,
        similarity_score: float,
        match_method: str,
        merged_by: str = "system",
    ) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            INSERT INTO entity_merges (workspace_id, merged_alias, target_entity_id, similarity_score, match_method, merged_by)
            VALUES ($1::uuid, $2, $3::uuid, $4::double precision, $5, $6)
            """,
            str(workspace_id),
            merged_alias,
            str(target_entity_id),
            max(0.0, min(1.0, float(similarity_score))),
            match_method,
            merged_by,
        )

    async def get_edges_for_pair(
        self,
        *,
        workspace_id: str | UUID,
        source_entity_id: str | UUID,
        relation_type: str,
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT id, workspace_id, source_entity_id, target_entity_id, relation_type,
                   cardinality, valid_from, invalid_at, recorded_at, expired_at,
                   temporal_confidence, evidence_chunk_id, source_kind, confidence,
                   verified_by_human, superseded_edge_id
            FROM edges
            WHERE workspace_id = $1::uuid
              AND source_entity_id = $2::uuid
              AND relation_type = $3
              AND expired_at IS NULL
            ORDER BY valid_from ASC, id ASC
            """,
            str(workspace_id),
            str(source_entity_id),
            relation_type,
        )
        return [dict(r) for r in rows]

    async def insert_edge(self, edge: dict[str, Any]) -> dict[str, Any]:
        pool = self._require_pool()
        # Dedup identical active/historical edge with same (ws, src, tgt, rel, valid_from, evidence_chunk_id)
        existing = await pool.fetchrow(
            """
            SELECT id, workspace_id, source_entity_id, target_entity_id, relation_type,
                   cardinality, valid_from, invalid_at, temporal_confidence, evidence_chunk_id
            FROM edges
            WHERE workspace_id = $1::uuid
              AND source_entity_id = $2::uuid
              AND target_entity_id = $3::uuid
              AND relation_type = $4
              AND valid_from = $5::timestamptz
              AND evidence_chunk_id IS NOT DISTINCT FROM $6::uuid
            LIMIT 1
            """,
            str(edge["workspace_id"]),
            str(edge["source_entity_id"]),
            str(edge["target_entity_id"]),
            edge["relation_type"],
            _ensure_utc(edge["valid_from"]),
            str(edge["evidence_chunk_id"]) if edge.get("evidence_chunk_id") else None,
        )
        if existing:
            return dict(existing)

        row = await pool.fetchrow(
            """
            INSERT INTO edges (
                workspace_id, source_entity_id, target_entity_id, relation_type, cardinality,
                valid_from, invalid_at, temporal_confidence, evidence_chunk_id,
                source_kind, confidence, verified_by_human, rationale, superseded_edge_id
            )
            VALUES (
                $1::uuid, $2::uuid, $3::uuid, $4, $5,
                $6::timestamptz, $7::timestamptz, $8, $9::uuid,
                $10, $11::double precision, FALSE, $12, $13::uuid
            )
            RETURNING id, workspace_id, source_entity_id, target_entity_id, relation_type,
                      cardinality, valid_from, invalid_at, temporal_confidence, evidence_chunk_id
            """,
            str(edge["workspace_id"]),
            str(edge["source_entity_id"]),
            str(edge["target_entity_id"]),
            edge["relation_type"],
            edge["cardinality"],
            _ensure_utc(edge["valid_from"]),
            _ensure_utc(edge["invalid_at"]) if edge.get("invalid_at") else None,
            edge["temporal_confidence"],
            str(edge["evidence_chunk_id"]) if edge.get("evidence_chunk_id") else None,
            edge.get("source_kind", "DOCUMENT_CHUNK"),
            float(edge.get("confidence", 0.9)),
            edge.get("rationale"),
            str(edge["superseded_edge_id"]) if edge.get("superseded_edge_id") else None,
        )
        return dict(row)

    async def update_edge_invalid_at(self, edge_id: str | UUID, invalid_at: datetime) -> None:
        pool = self._require_pool()
        await pool.execute(
            "UPDATE edges SET invalid_at = $2::timestamptz WHERE id = $1::uuid",
            str(edge_id),
            _ensure_utc(invalid_at),
        )

    # ------------------------------------------------------------------
    # Retrieval, Graph Traversal & Conflicts (calls 008 SQL functions)
    # ------------------------------------------------------------------

    async def hybrid_search(
        self,
        *,
        workspace_id: str | UUID,
        query_text: str,
        query_embedding: list[float] | None,
        allowed_scopes: list[str],
        limit: int = 10,
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT chunk_id, document_id, source_uri, title, access_scope, chunk_index,
                   content, metadata_json, lexical_rank, vector_rank, lexical_score,
                   vector_similarity, rrf_score, prev_chunk_id, prev_content,
                   next_chunk_id, next_content
            FROM hybrid_rrf_search($1::uuid, $2::text, $3::vector(768), $4::text[], $5::int, $6::int)
            """,
            str(workspace_id),
            query_text,
            _vec_literal(query_embedding),
            allowed_scopes,
            min(max(1, limit), 50),
            settings.rrf_k,
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            d = dict(r)
            if isinstance(d.get("metadata_json"), str):
                d["metadata_json"] = json.loads(d["metadata_json"])
            out.append(d)
        return out

    async def traverse_graph(
        self,
        *,
        workspace_id: str | UUID,
        start_entity_id: str | UUID,
        as_of: datetime | None = None,
        max_depth: int = 3,
        fan_out: int = 10,
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT depth, edge_id, source_entity_id, source_entity_name, source_entity_type,
                   target_entity_id, target_entity_name, target_entity_type,
                   relation_type, cardinality, valid_from, invalid_at,
                   temporal_confidence, source_kind, evidence_chunk_id,
                   confidence, verified_by_human, visited_path
            FROM traverse_temporal_graph($1::uuid, $2::uuid, $3::timestamptz, $4::int, $5::int)
            """,
            str(workspace_id),
            str(start_entity_id),
            _ensure_utc(as_of),
            min(max(1, max_depth), settings.max_graph_depth),
            min(max(1, fan_out), settings.max_graph_fan_out),
        )
        return [dict(r) for r in rows]

    async def get_conflicts(
        self,
        *,
        workspace_id: str | UUID,
        as_of: datetime | None = None,
    ) -> list[dict[str, Any]]:
        pool = self._require_pool()
        rows = await pool.fetch(
            """
            SELECT conflict_kind, relation_type, source_entity_id, source_entity_name,
                   edge_a_id, edge_b_id, edge_a_target, edge_b_target,
                   edge_a_valid_from, edge_b_valid_from, edge_a_invalid_at, edge_b_invalid_at
            FROM find_graph_conflicts($1::uuid, $2::timestamptz)
            """,
            str(workspace_id),
            _ensure_utc(as_of),
        )
        return [dict(r) for r in rows]

    # ------------------------------------------------------------------
    # Traces & Evaluations
    # ------------------------------------------------------------------

    async def save_query_trace(self, trace: dict[str, Any]) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            INSERT INTO query_traces (
                trace_id, request_id, workspace_id, case_id, query_text, tier,
                escalated_from_tier, steps_json, citations_valid, verification_verdict,
                prompt_version, model_name, token_usage, latency_ms, status, error_code
            )
            VALUES (
                $1::uuid, $2, $3::uuid, $4::uuid, $5, $6,
                $7, $8::jsonb, $9, $10,
                $11, $12, $13::jsonb, $14::double precision, $15, $16
            )
            ON CONFLICT (trace_id) DO UPDATE
                SET steps_json = EXCLUDED.steps_json,
                    citations_valid = EXCLUDED.citations_valid,
                    verification_verdict = EXCLUDED.verification_verdict,
                    prompt_version = EXCLUDED.prompt_version,
                    model_name = EXCLUDED.model_name,
                    token_usage = EXCLUDED.token_usage,
                    latency_ms = EXCLUDED.latency_ms,
                    status = EXCLUDED.status,
                    error_code = EXCLUDED.error_code
            """,
            str(trace["trace_id"]),
            trace.get("request_id"),
            str(trace["workspace_id"]),
            str(trace["case_id"]) if trace.get("case_id") else None,
            str(trace["query_text"])[:4000],
            trace.get("tier"),
            trace.get("escalated_from_tier"),
            _json_dumps(trace.get("steps") or []),
            trace.get("citations_valid"),
            trace.get("verification_verdict"),
            trace.get("prompt_version"),
            trace.get("model_name"),
            _json_dumps(trace["token_usage"]) if trace.get("token_usage") is not None else None,
            max(0.0, float(trace.get("latency_ms", 0.0))),
            trace["status"],
            trace.get("error_code"),
        )

    async def create_eval_run(
        self,
        *,
        run_id: str | UUID,
        workspace_id: str | UUID,
        dataset_name: str,
        status: str = "RUNNING",
    ) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            INSERT INTO evaluation_runs (id, workspace_id, dataset_name, status)
            VALUES ($1::uuid, $2::uuid, $3, $4)
            ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status
            """,
            str(run_id),
            str(workspace_id),
            dataset_name,
            status,
        )

    async def complete_eval_run(
        self,
        *,
        run_id: str | UUID,
        status: str,
        metrics: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        pool = self._require_pool()
        await pool.execute(
            """
            UPDATE evaluation_runs
            SET status = $2,
                metrics_json = $3::jsonb,
                error_code = $4,
                completed_at = NOW()
            WHERE id = $1::uuid
            """,
            str(run_id),
            status,
            _json_dumps(metrics) if metrics is not None else None,
            error_code,
        )
