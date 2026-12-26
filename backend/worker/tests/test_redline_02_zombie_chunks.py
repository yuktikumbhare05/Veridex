"""CI Red-Line #2: Zombie Chunk Update/Delete — stale chunks never returned."""

from __future__ import annotations

from app.ingestion.pipeline import IngestionPipeline
from app.llm.embeddings import deterministic_embedding
from app.memory_store import MemoryStore
from tests.conftest import WS_ID, ingest_text


async def test_updated_and_deleted_source_uri_excludes_zombie_chunks(
    store: MemoryStore, pipeline: IngestionPipeline
):
    uri = "seed://runbooks/payments.md"
    v1 = await ingest_text(
        store,
        pipeline,
        source_uri=uri,
        title="Payments Runbook v1",
        content="# Payments\nLegacy token alpha-zombie-v1 timeout is 5000ms.",
    )
    v2 = await ingest_text(
        store,
        pipeline,
        source_uri=uri,
        title="Payments Runbook v2",
        content="# Payments\nFresh rule alpha-zombie-v2 timeout is 2500ms.",
    )
    assert v1["document_id"] != v2["document_id"]

    q_vec = deterministic_embedding("alpha-zombie")
    hits = await store.hybrid_search(
        workspace_id=WS_ID,
        query_text="alpha-zombie",
        query_embedding=q_vec,
        allowed_scopes=["internal"],
        limit=10,
    )
    assert len(hits) == 1
    assert "alpha-zombie-v2" in hits[0]["content"]
    assert all("alpha-zombie-v1" not in h["content"] for h in hits)

    # Soft-delete v2 -> zero chunks returned
    await store.soft_delete_document(WS_ID, v2["document_id"])
    after_del = await store.hybrid_search(
        workspace_id=WS_ID,
        query_text="alpha-zombie",
        query_embedding=q_vec,
        allowed_scopes=["internal"],
        limit=10,
    )
    assert after_del == []
