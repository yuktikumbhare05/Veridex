"""CI Red-Line #4: Cyclic Graph & Timeout — A->B->A cycle terminates safely in < 2.5s."""

from __future__ import annotations

import time
from datetime import datetime, timezone

from app.memory_store import MemoryStore
from tests.conftest import WS_ID


async def test_cyclic_graph_terminates_under_budget(store: MemoryStore):
    ent_a = await store.upsert_entity(
        workspace_id=WS_ID, canonical_name="ServiceA", entity_type="service", aliases=[], description=None, name_embedding=None
    )
    ent_b = await store.upsert_entity(
        workspace_id=WS_ID, canonical_name="ServiceB", entity_type="service", aliases=[], description=None, name_embedding=None
    )
    now = datetime.now(timezone.utc)
    await store.insert_edge(
        {
            "workspace_id": WS_ID,
            "source_entity_id": ent_a["id"],
            "target_entity_id": ent_b["id"],
            "relation_type": "DEPENDS_ON",
            "cardinality": "MULTI",
            "valid_from": now,
            "invalid_at": None,
            "temporal_confidence": "HIGH",
            "source_kind": "HUMAN_VERIFIED",
            "evidence_chunk_id": None,
            "confidence": 0.95,
        }
    )
    await store.insert_edge(
        {
            "workspace_id": WS_ID,
            "source_entity_id": ent_b["id"],
            "target_entity_id": ent_a["id"],
            "relation_type": "DEPENDS_ON",
            "cardinality": "MULTI",
            "valid_from": now,
            "invalid_at": None,
            "temporal_confidence": "HIGH",
            "source_kind": "HUMAN_VERIFIED",
            "evidence_chunk_id": None,
            "confidence": 0.95,
        }
    )

    started = time.perf_counter()
    rows = await store.traverse_graph(
        workspace_id=WS_ID, start_entity_id=ent_a["id"], as_of=now, max_depth=3, fan_out=10
    )
    elapsed_ms = (time.perf_counter() - started) * 1000.0

    assert elapsed_ms < 2500.0
    assert len(rows) == 1  # A->B only; B->A blocked by visited_path cycle guard
    assert all(r["depth"] <= 3 for r in rows)
