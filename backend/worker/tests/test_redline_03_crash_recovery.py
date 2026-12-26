"""CI Red-Line #3: Crash-Recovery — worker kill + restart resumes checkpoint to READY."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore
from tests.conftest import ingest_text


async def test_crash_after_chunked_recovers_via_sweeper_with_zero_duplicates(
    store: MemoryStore, pipeline: IngestionPipeline
):
    content = (
        "# Recovery Test\n"
        "- event_timestamp: 2026-03-05T12:00:00Z\n"
        "- `PaymentsAPI` DEPENDS_ON `PgBouncer`.\n"
        "- `PaymentsAPI` HAS_BUDGET `$55,000/month`.\n"
    )
    import hashlib
    from uuid import uuid4
    from tests.conftest import WS_ID

    jid = str(uuid4())
    did = str(uuid4())
    await store.ensure_document_and_job(
        job_id=jid,
        workspace_id=WS_ID,
        document_id=did,
        source_uri="seed://crash/recovery.md",
        title="Crash Recovery Doc",
        content_type="text/markdown",
        content_hash=hashlib.sha256(content.encode("utf-8")).hexdigest(),
        access_scope="internal",
        event_timestamp=None,
        metadata={},
    )

    with pytest.raises(RuntimeError, match="SIMULATED_CRASH_AFTER_CHUNKED"):
        await pipeline.process_job(jid, raw_content=content, crash_after_stage="CHUNKED")

    job_mid = await store.get_job(jid)
    assert job_mid["stage"] == "CHUNKED"
    assert job_mid["status"] == "PROCESSING"
    chunk_count_before = len(store.chunks)
    assert chunk_count_before >= 1

    # Simulate stale lock age > 120s left by killed worker
    store.ingestion_jobs[jid]["locked_at"] = datetime.now(timezone.utc) - timedelta(seconds=300)

    # Restarted worker runs startup sweeper
    recovered = await pipeline.sweep_and_recover()
    assert len(recovered) == 1
    assert recovered[0]["job_id"] == jid
    assert recovered[0]["stage"] == "CHUNKED"

    # Resume from CHUNKED -> EMBEDDED -> GRAPH_EXTRACTED -> READY (even without raw_content!)
    done = await pipeline.process_job(jid)
    assert done["status"] == "READY"
    assert done["stage"] == "READY"
    assert len(store.chunks) == chunk_count_before  # Zero duplicate chunks
    assert len(store.edges) == 2
