"""CI Red-Line #7: Hallucination & Citation Laundering.

- Out-of-corpus query strictly returns `insufficient_evidence`.
- Fake / unretrieved `[chunk:ID]` or `[edge:ID]` is blocked by Layer 1 Auditor.
"""

from __future__ import annotations

from uuid import uuid4

from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore
from app.query.service import execute_query
from app.query.verifier import verify_answer_two_layer
from app.schemas import InternalQueryRequest
from tests.conftest import WS_ID, ingest_text


async def test_out_of_corpus_query_returns_insufficient_evidence(
    store: MemoryStore, pipeline: IngestionPipeline
):
    await ingest_text(
        store,
        pipeline,
        source_uri="seed://architecture/auth.md",
        title="AuthService",
        content="# AuthService\nAuthService v2.4.1 issues 15-minute JWT access tokens and depends on RedisPool.",
    )

    req = InternalQueryRequest(
        trace_id=uuid4(),
        workspace_id=WS_ID,
        allowed_scopes=["internal"],
        query="What is the secret launch password for the Mars colonization satellite firmware?",
    )
    res = await execute_query(store, req)
    assert res.status == "insufficient_evidence"
    assert res.citations == []
    assert "insufficient" in res.answer.lower()


async def test_layer1_blocks_citation_laundering():
    real_chunk_id = str(uuid4())
    fake_chunk_id = str(uuid4())
    fake_edge_id = str(uuid4())

    chunks = [{"chunk_id": real_chunk_id, "content": "PgBouncer runs on port 6543."}]
    draft = (
        f"PgBouncer runs on port 6543 [chunk:{real_chunk_id}] "
        f"and leaks secrets [chunk:{fake_chunk_id}] [edge:{fake_edge_id}]."
    )
    verdict = await verify_answer_two_layer(
        query="What port does PgBouncer use?",
        answer=draft,
        chunks=chunks,
        edges=[],
    )
    assert verdict.citations_valid is False
    assert verdict.abstained is True
    assert "CITATION_LAUNDERING_BLOCKED" in verdict.verdict
    assert len(verdict.laundered_citations) == 2
