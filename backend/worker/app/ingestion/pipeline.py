"""Crash-Proof Durable Ingestion Pipeline (Red-Line #1, #3, #5, #6).

Checkpoints every stage strictly in order:
  PENDING -> PARSED -> CHUNKED -> EMBEDDED -> GRAPH_EXTRACTED -> READY
Failures increment `attempts`; once `attempts >= max_attempts` (3), the job moves
to DEAD_LETTER for 1-click UI retry. A startup sweeper unlocks stale PROCESSING
jobs left behind by a crashed worker so they resume cleanly from their last
safe stage with zero duplicate chunks or edges.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from app.config import settings
from app.graph.canonicalization import resolve_or_create_entity
from app.graph.extraction import extract_chunk_graph
from app.graph.temporal import insert_edge_with_supersession
from app.ingestion.chunker import chunk_document, extract_event_timestamp
from app.ingestion.pdf_extractor import extract_pdf_text
from app.ingestion.secret_scrubber import scrub_secrets
from app.ingestion.signal_triage import triage_signal
from app.llm.embeddings import generate_embedding
from app.llm.overrides import ai_overrides_scope, sanitize_secret
from app.schemas import STAGE_ORDER

logger = logging.getLogger(__name__)


def _stage_index(stage: str) -> int:
    try:
        return STAGE_ORDER.index(stage)  # type: ignore[arg-type]
    except ValueError:
        return 0


class IngestionPipeline:
    """Executes staged, idempotent, crash-recoverable ingestion jobs."""

    def __init__(self, store: Any):
        self.store = store
        # In-process raw content cache for freshly enqueued jobs (DB does not persist raw un-scrubbed text)
        self._pending_raw: dict[str, str] = {}
        # In-process BYOK overrides cache (NEVER persisted to DB or logged)
        self._pending_ai_overrides: dict[str, Any] = {}

    def register_raw_content(self, job_id: str | UUID, raw_content: str) -> None:
        self._pending_raw[str(job_id)] = raw_content

    def register_ai_overrides(self, job_id: str | UUID, ai_overrides: Any | None) -> None:
        if ai_overrides is not None:
            self._pending_ai_overrides[str(job_id)] = ai_overrides

    async def sweep_and_recover(self) -> list[dict[str, Any]]:
        """Release stale PROCESSING locks so jobs resume from their last checkpoint."""
        return await self.store.sweep_stale_jobs(stale_seconds=settings.stale_lock_seconds)

    async def process_job(
        self,
        job_id: str | UUID,
        *,
        raw_content: str | None = None,
        force_from_stage: str | None = None,
        crash_after_stage: str | None = None,
        ai_overrides: Any | None = None,
    ) -> dict[str, Any]:
        """Run a job from its last persisted checkpoint through READY.

        `crash_after_stage` is used ONLY by Red-Line #3 crash-recovery tests to
        simulate an abrupt worker termination mid-pipeline.
        """
        jid = str(job_id)
        active_overrides = ai_overrides if ai_overrides is not None else self._pending_ai_overrides.get(jid)
        with ai_overrides_scope(active_overrides):
            return await self._process_job_inner(
                jid,
                raw_content=raw_content,
                force_from_stage=force_from_stage,
                crash_after_stage=crash_after_stage,
            )

    async def _process_job_inner(
        self,
        jid: str,
        *,
        raw_content: str | None = None,
        force_from_stage: str | None = None,
        crash_after_stage: str | None = None,
    ) -> dict[str, Any]:
        job = await self.store.get_job(jid)
        if not job:
            raise KeyError(f"Ingestion job '{jid}' not found.")

        workspace_id = job["workspace_id"]
        document_id = job["document_id"]
        source_uri = job.get("source_uri") or f"job://{jid}"
        title = job.get("title")
        event_ts = job.get("event_timestamp")
        content_type = (job.get("metadata_json") or {}).get("content_type", "text/markdown")

        current_stage = force_from_stage or job.get("stage") or "PENDING"
        if current_stage == "DEAD_LETTER":
            current_stage = "PENDING"
        stage_pos = _stage_index(current_stage)

        payload_text = raw_content if raw_content is not None else self._pending_raw.get(jid)

        try:
            await self.store.set_document_status(document_id, "PROCESSING")

            # Stage 1: PENDING -> PARSED (Signal Triage + Secret Scrubber + optional PDF extraction)
            scrubbed_text = ""
            redactions_count = 0
            if stage_pos < _stage_index("PARSED"):
                if payload_text is None:
                    # Try resuming from persisted chunks if already chunked
                    existing_chunks = await self.store.get_document_chunks(document_id)
                    if existing_chunks:
                        stage_pos = _stage_index("CHUNKED")
                    else:
                        raise RuntimeError("Missing raw_content to parse job from PENDING.")
                else:
                    if content_type == "application/pdf":
                        extracted, _pages = extract_pdf_text(payload_text)
                        candidate_text = extracted
                    else:
                        candidate_text = payload_text

                    triage = triage_signal(candidate_text)
                    if triage.dropped:
                        # Cleanly close noise-only documents as READY with 0 chunks
                        await self.store.mark_job_stage(
                            jid,
                            stage="READY",
                            status="READY",
                            error_code=triage.reason,
                            release_lock=True,
                            completed=True,
                        )
                        await self.store.set_document_status(document_id, "READY")
                        self._pending_raw.pop(jid, None)
                        self._pending_ai_overrides.pop(jid, None)
                        return {
                            "job_id": jid,
                            "status": "READY",
                            "stage": "READY",
                            "dropped": True,
                            "reason": triage.reason,
                            "chunk_count": 0,
                            "edge_count": 0,
                            "redactions_count": 0,
                        }

                    scrub = scrub_secrets(triage.cleaned_text)
                    scrubbed_text = scrub.text
                    redactions_count = scrub.redactions_count

                    await self.store.mark_job_stage(jid, stage="PARSED", status="PROCESSING")
                    stage_pos = _stage_index("PARSED")
                    if crash_after_stage == "PARSED":
                        raise RuntimeError("SIMULATED_CRASH_AFTER_PARSED")

            # Stage 2: PARSED -> CHUNKED (Contextual chunking + UTC relative-date anchoring)
            stored_chunks: list[dict[str, Any]] = []
            if stage_pos < _stage_index("CHUNKED"):
                if not scrubbed_text and payload_text is not None:
                    triage = triage_signal(payload_text)
                    scrubbed_text = scrub_secrets(triage.cleaned_text if not triage.dropped else payload_text).text

                records = chunk_document(
                    scrubbed_text,
                    source_uri=source_uri,
                    title=title,
                    event_timestamp=event_ts,
                )
                chunk_dicts = [
                    {
                        "chunk_index": rec.chunk_index,
                        "content": rec.content,
                        "content_hash": rec.content_hash,
                        "token_count": rec.token_count,
                        "metadata": {**rec.metadata, "redactions_count": redactions_count},
                    }
                    for rec in records
                ]
                stored_chunks = await self.store.upsert_chunks(
                    workspace_id=workspace_id,
                    document_id=document_id,
                    chunks=chunk_dicts,
                )
                await self.store.mark_job_stage(jid, stage="CHUNKED", status="PROCESSING")
                stage_pos = _stage_index("CHUNKED")
                if crash_after_stage == "CHUNKED":
                    raise RuntimeError("SIMULATED_CRASH_AFTER_CHUNKED")
            else:
                stored_chunks = await self.store.get_document_chunks(document_id)

            # Stage 3: CHUNKED -> EMBEDDED (768-dim vectors)
            if stage_pos < _stage_index("EMBEDDED"):
                if not stored_chunks:
                    stored_chunks = await self.store.get_document_chunks(document_id)
                for ch in stored_chunks:
                    if not ch.get("has_embedding") and ch.get("embedding") is None:
                        vec, _model = await generate_embedding(ch["content"])
                        await self.store.update_chunk_embedding(ch["id"], vec)
                await self.store.mark_job_stage(jid, stage="EMBEDDED", status="PROCESSING")
                stage_pos = _stage_index("EMBEDDED")
                if crash_after_stage == "EMBEDDED":
                    raise RuntimeError("SIMULATED_CRASH_AFTER_EMBEDDED")

            # Stage 4: EMBEDDED -> GRAPH_EXTRACTED (Pydantic extraction + cache + 3-stage canon + bi-temporal supersession)
            edge_count = 0
            cache_hits = 0
            if stage_pos < _stage_index("GRAPH_EXTRACTED"):
                if not stored_chunks:
                    stored_chunks = await self.store.get_document_chunks(document_id)

                for ch in stored_chunks:
                    meta = ch.get("metadata_json") or {}
                    default_ts, temp_conf = extract_event_timestamp(
                        ch["content"],
                        explicit_ts=event_ts,
                    )
                    if meta.get("temporal_confidence") in {"HIGH", "MEDIUM", "LOW"} and event_ts is None:
                        temp_conf = meta["temporal_confidence"]
                    if meta.get("event_timestamp") and event_ts is None:
                        try:
                            raw_et = str(meta["event_timestamp"]).replace("Z", "+00:00")
                            parsed_et = datetime.fromisoformat(raw_et)
                            default_ts = parsed_et if parsed_et.tzinfo else parsed_et.replace(tzinfo=timezone.utc)
                        except ValueError:
                            pass

                    extraction, was_hit = await extract_chunk_graph(
                        self.store,
                        chunk_id=UUID(str(ch["id"])),
                        content_hash=ch["content_hash"],
                        chunk_text=ch["content"],
                        default_valid_from=default_ts,
                        default_temporal_confidence=temp_conf,
                    )
                    if was_hit:
                        cache_hits += 1

                    # Resolve entities via 3-stage canonicalization
                    entity_id_map: dict[str, str] = {}
                    for ent in extraction.entities:
                        resolved = await resolve_or_create_entity(
                            self.store,
                            workspace_id=workspace_id,
                            canonical_name=ent.canonical_name,
                            entity_type=ent.entity_type,
                            aliases=ent.aliases,
                            description=ent.description,
                        )
                        entity_id_map[ent.canonical_name.lower()] = str(resolved["id"])

                    # Insert relations with cardinality-aware event-time supersession
                    for rel in extraction.relations:
                        src_id = entity_id_map.get(rel.source_entity_name.lower())
                        if not src_id:
                            src_ent = await resolve_or_create_entity(
                                self.store,
                                workspace_id=workspace_id,
                                canonical_name=rel.source_entity_name,
                                entity_type="service",
                            )
                            src_id = str(src_ent["id"])
                            entity_id_map[rel.source_entity_name.lower()] = src_id

                        tgt_id = entity_id_map.get(rel.target_entity_name.lower())
                        if not tgt_id:
                            tgt_ent = await resolve_or_create_entity(
                                self.store,
                                workspace_id=workspace_id,
                                canonical_name=rel.target_entity_name,
                                entity_type="document_concept",
                            )
                            tgt_id = str(tgt_ent["id"])
                            entity_id_map[rel.target_entity_name.lower()] = tgt_id

                        await insert_edge_with_supersession(
                            self.store,
                            workspace_id=workspace_id,
                            source_entity_id=src_id,
                            target_entity_id=tgt_id,
                            relation_type=rel.relation_type,
                            valid_from=rel.valid_from,
                            temporal_confidence=rel.temporal_confidence,
                            evidence_chunk_id=ch["id"],
                            source_kind=rel.source_kind,
                            confidence=rel.confidence,
                            rationale=rel.rationale,
                        )
                        edge_count += 1

                await self.store.mark_job_stage(jid, stage="GRAPH_EXTRACTED", status="PROCESSING")
                stage_pos = _stage_index("GRAPH_EXTRACTED")
                if crash_after_stage == "GRAPH_EXTRACTED":
                    raise RuntimeError("SIMULATED_CRASH_AFTER_GRAPH_EXTRACTED")

            # Stage 5: GRAPH_EXTRACTED -> READY
            await self.store.mark_job_stage(
                jid,
                stage="READY",
                status="READY",
                error_code=None,
                last_error=None,
                release_lock=True,
                completed=True,
            )
            await self.store.set_document_status(document_id, "READY")
            self._pending_raw.pop(jid, None)
            self._pending_ai_overrides.pop(jid, None)

            return {
                "job_id": jid,
                "status": "READY",
                "stage": "READY",
                "dropped": False,
                "chunk_count": len(stored_chunks),
                "edge_count": edge_count,
                "cache_hits": cache_hits,
                "redactions_count": redactions_count,
            }

        except Exception as exc:
            err_msg = sanitize_secret(str(exc))[:500]
            # Simulated crash keeps the job locked at its current checkpoint stage
            if err_msg.startswith("SIMULATED_CRASH_"):
                logger.warning("Simulated crash during job %s: %s", jid, err_msg)
                raise

            updated_job = await self.store.get_job(jid)
            attempts = int((updated_job or job).get("attempts", 0)) + 1
            max_attempts = int((updated_job or job).get("max_attempts", settings.max_attempts))
            exhausted = attempts >= max_attempts
            if exhausted:
                self._pending_ai_overrides.pop(jid, None)

            await self.store.mark_job_stage(
                jid,
                stage="DEAD_LETTER" if exhausted else (updated_job or job).get("stage", "PENDING"),
                status="DEAD_LETTER" if exhausted else "FAILED",
                error_code="INGEST_DEAD_LETTER" if exhausted else "INGEST_STAGE_ERROR",
                last_error=err_msg,
                release_lock=True,
                increment_attempt=True,
            )
            await self.store.set_document_status(document_id, "DEAD_LETTER" if exhausted else "FAILED")
            raise
