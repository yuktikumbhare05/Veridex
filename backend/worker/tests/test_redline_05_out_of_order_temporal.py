"""CI Red-Line #5: Out-of-Order Temporal Supersession.

Ingesting Friday's rule BEFORE Monday's rule MUST return:
- Friday's fact (`Security Engineering Team`) for as_of=today (after Friday)
- Monday's fact (`Identity Team`) for as_of=Tuesday (between Monday and Friday)
"""

from __future__ import annotations

from datetime import datetime, timezone

from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore
from tests.conftest import WS_ID, ingest_text


async def test_out_of_order_upload_preserves_event_time_truth(
    store: MemoryStore, pipeline: IngestionPipeline
):
    friday_ts = datetime(2026, 3, 6, 16, 30, tzinfo=timezone.utc)
    monday_ts = datetime(2026, 3, 2, 9, 0, tzinfo=timezone.utc)
    tuesday_ts = datetime(2026, 3, 3, 12, 0, tzinfo=timezone.utc)
    today_ts = datetime(2026, 3, 10, 12, 0, tzinfo=timezone.utc)

    # 1. Ingest FRIDAY first!
    await ingest_text(
        store,
        pipeline,
        source_uri="seed://policies/friday.md",
        title="Friday Policy",
        event_timestamp=friday_ts,
        content="# Friday Update\n- `AuthService` OWNED_BY `Security Engineering Team`.\n",
    )

    # 2. Ingest MONDAY AFTER Friday (out-of-order upload!)
    await ingest_text(
        store,
        pipeline,
        source_uri="seed://policies/monday.md",
        title="Monday Policy",
        event_timestamp=monday_ts,
        content="# Monday Draft\n- `AuthService` OWNED_BY `Identity Team`.\n",
    )

    auth_ent = next(e for e in store.entities.values() if e["canonical_name"] == "AuthService")

    # Query as_of=today -> MUST return Security Engineering Team (Friday)
    today_edges = await store.traverse_graph(
        workspace_id=WS_ID, start_entity_id=auth_ent["id"], as_of=today_ts
    )
    today_owners = [e["target_entity_name"] for e in today_edges if e["relation_type"] == "OWNED_BY"]
    assert today_owners == ["Security Engineering Team"]

    # Query as_of=Tuesday -> MUST return Identity Team (Monday)
    tuesday_edges = await store.traverse_graph(
        workspace_id=WS_ID, start_entity_id=auth_ent["id"], as_of=tuesday_ts
    )
    tuesday_owners = [e["target_entity_name"] for e in tuesday_edges if e["relation_type"] == "OWNED_BY"]
    assert tuesday_owners == ["Identity Team"]

    # Verify ZERO active SINGLE-cardinality conflict exists at today_ts
    conflicts = await store.get_conflicts(workspace_id=WS_ID, as_of=today_ts)
    assert conflicts == []
