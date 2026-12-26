"""Tests for Pydantic graph extraction invariants, 3-stage entity canonicalization & extraction_cache."""

from __future__ import annotations

from datetime import datetime, timezone
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.graph.canonicalization import resolve_or_create_entity
from app.graph.extraction import extract_chunk_graph
from app.memory_store import MemoryStore
from app.schemas import ExtractedRelation
from tests.conftest import WS_ID


def test_pydantic_enforces_relation_cardinality_and_evidence_provenance():
    # Wrong cardinality for SINGLE relation HOSTED_ON -> ValidationError
    with pytest.raises(ValidationError):
        ExtractedRelation(
            source_entity_name="PaymentsAPI",
            target_entity_name="eks-us-east-1",
            relation_type="HOSTED_ON",
            cardinality="MULTI",
            valid_from=datetime.now(timezone.utc),
            temporal_confidence="HIGH",
            source_kind="DOCUMENT_CHUNK",
            evidence_chunk_id=uuid4(),
            confidence=0.9,
        )

    # DOCUMENT_CHUNK without evidence_chunk_id -> ValidationError
    with pytest.raises(ValidationError):
        ExtractedRelation(
            source_entity_name="AuthService",
            target_entity_name="RedisPool",
            relation_type="DEPENDS_ON",
            cardinality="MULTI",
            valid_from=datetime.now(timezone.utc),
            temporal_confidence="HIGH",
            source_kind="DOCUMENT_CHUNK",
            evidence_chunk_id=None,
            confidence=0.9,
        )


async def test_three_stage_canonicalization_merges_exact_and_fuzzy(store: MemoryStore):
    e1 = await resolve_or_create_entity(
        store,
        workspace_id=WS_ID,
        canonical_name="PaymentsAPI",
        entity_type="service",
        aliases=["payments-api"],
    )
    # Stage 1: Exact normalized match via alias
    e2 = await resolve_or_create_entity(
        store,
        workspace_id=WS_ID,
        canonical_name="Payments API",
        entity_type="service",
    )
    assert e2["id"] == e1["id"]

    # Stage 2: Fuzzy pg_trgm / cosine match
    e3 = await resolve_or_create_entity(
        store,
        workspace_id=WS_ID,
        canonical_name="PaymentsAPIs",
        entity_type="service",
    )
    assert e3["id"] == e1["id"]
    assert len(store.entity_merges) >= 2


async def test_extraction_cache_hits_on_identical_content_hash(store: MemoryStore):
    cid1, cid2 = uuid4(), uuid4()
    text = "- `AuthService` OWNED_BY `Security Engineering Team`."
    ts = datetime(2026, 3, 6, 16, 30, tzinfo=timezone.utc)

    p1, hit1 = await extract_chunk_graph(
        store,
        chunk_id=cid1,
        content_hash="a" * 64,
        chunk_text=text,
        default_valid_from=ts,
        default_temporal_confidence="HIGH",
    )
    p2, hit2 = await extract_chunk_graph(
        store,
        chunk_id=cid2,
        content_hash="a" * 64,
        chunk_text=text,
        default_valid_from=ts,
        default_temporal_confidence="HIGH",
    )
    assert hit1 is False
    assert hit2 is True
    assert len(p1.relations) == 1
    assert p2.relations[0].evidence_chunk_id == cid2  # Rebound to new chunk UUID
