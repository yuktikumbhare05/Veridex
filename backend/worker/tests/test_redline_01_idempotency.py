"""CI Red-Line #1: Idempotency — 0 duplicate chunks/edges on re-ingest of 10 identical docs."""

from __future__ import annotations

import hashlib
from uuid import uuid4

from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore
from tests.conftest import WS_ID


async def test_idempotent_reingest_ten_times(store: MemoryStore, pipeline: IngestionPipeline):
    doc_id = str(uuid4())
    text = (
        "# Architecture\n"
        "- event_timestamp: 2026-03-01T10:00:00Z\n"
        "- `OrderGateway` DEPENDS_ON `AuthService`.\n"
        "- `AuthService` OWNED_BY `Security Engineering Team`.\n"
    )
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()

    for i in range(10):
        jid = str(uuid4())
        await store.ensure_document_and_job(
            job_id=jid,
            workspace_id=WS_ID,
            document_id=doc_id,
            source_uri="seed://architecture/order_gateway.md",
            title="OrderGateway Architecture",
            content_type="text/markdown",
            content_hash=digest,
            access_scope="internal",
            event_timestamp=None,
            metadata={"iteration": i},
        )
        result = await pipeline.process_job(jid, raw_content=text)
        assert result["stage"] == "READY"

    active_chunks = [c for c in store.chunks.values() if c["is_active"]]
    assert len(active_chunks) == 1
    assert len(store.edges) == 2
