"""Shared fixtures for Veridex AI Worker tests."""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from uuid import uuid4

import pytest

from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore

WS_ID = "11111111-1111-4111-8111-111111111101"


@pytest.fixture
def store() -> MemoryStore:
    return MemoryStore()


@pytest.fixture
def pipeline(store: MemoryStore) -> IngestionPipeline:
    return IngestionPipeline(store)


async def ingest_text(
    store: MemoryStore,
    pipeline: IngestionPipeline,
    *,
    content: str,
    source_uri: str,
    title: str = "Doc",
    workspace_id: str = WS_ID,
    access_scope: str = "internal",
    event_timestamp: datetime | None = None,
    content_type: str = "text/markdown",
    job_id: str | None = None,
    document_id: str | None = None,
    crash_after_stage: str | None = None,
) -> dict:
    jid = job_id or str(uuid4())
    did = document_id or str(uuid4())
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    await store.ensure_document_and_job(
        job_id=jid,
        workspace_id=workspace_id,
        document_id=did,
        source_uri=source_uri,
        title=title,
        content_type=content_type,
        content_hash=digest,
        access_scope=access_scope,
        event_timestamp=event_timestamp,
        metadata={},
    )
    res = await pipeline.process_job(
        jid, raw_content=content, crash_after_stage=crash_after_stage
    )
    return {**res, "document_id": did, "job_id": jid, "content_hash": digest}
