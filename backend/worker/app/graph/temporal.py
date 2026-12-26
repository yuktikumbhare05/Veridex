"""Cardinality-Aware Bi-Temporal Event-Time Supersession (Red-Line #5).

Rules:
- Compares real-world event time (`valid_from`), NEVER upload/ingestion time!
- SINGLE cardinality (HOSTED_ON, CURRENT_VERSION, HAS_BUDGET, OWNED_BY):
  Only one target value can be active at any instant.
  - Uploading Friday AFTER Monday: closes Monday (`invalid_at = Friday.valid_from`), Friday stays active.
  - Uploading Monday AFTER Friday (out-of-order!): inserts Monday as ALREADY-EXPIRED
    (`invalid_at = Friday.valid_from`) while Friday remains active (`invalid_at = NULL`).
- MULTI cardinality (DEPENDS_ON, MODIFIED_BY, CAUSED):
  Multiple target edges co-exist; never auto-closed by another target.
- OVERRIDE (SUPERSEDES):
  Inserts the SUPERSEDES edge and links `superseded_edge_id` when matching prior edge exists.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from app.schemas import CARDINALITY_MAP


def ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def insert_edge_with_supersession(
    store: Any,
    *,
    workspace_id: str | UUID,
    source_entity_id: str | UUID,
    target_entity_id: str | UUID,
    relation_type: str,
    valid_from: datetime,
    temporal_confidence: str = "LOW",
    evidence_chunk_id: str | UUID | None = None,
    source_kind: str = "DOCUMENT_CHUNK",
    confidence: float = 0.9,
    rationale: str | None = None,
) -> dict[str, Any]:
    """Insert an edge while applying exact event-time SINGLE vs MULTI vs OVERRIDE rules."""
    cardinality = CARDINALITY_MAP[relation_type]
    new_vf = ensure_utc(valid_from)
    new_invalid_at: datetime | None = None
    superseded_edge_id: str | None = None

    if cardinality == "SINGLE":
        existing_edges = await store.get_edges_for_pair(
            workspace_id=workspace_id,
            source_entity_id=source_entity_id,
            relation_type=relation_type,
        )

        # Build sorted timeline of (valid_from, edge)
        prior_edges = [e for e in existing_edges if ensure_utc(e["valid_from"]) < new_vf]
        later_edges = [e for e in existing_edges if ensure_utc(e["valid_from"]) > new_vf]
        same_ts_edges = [
            e
            for e in existing_edges
            if ensure_utc(e["valid_from"]) == new_vf and str(e["target_entity_id"]) == str(target_entity_id)
        ]

        # Idempotent exact duplicate edge at identical timestamp & target
        if same_ts_edges:
            return same_ts_edges[0]

        # Close the most recent prior edge whose validity window extends past new_vf
        for prior in reversed(prior_edges):
            prior_inv = ensure_utc(prior["invalid_at"]) if prior.get("invalid_at") else None
            if prior_inv is None or prior_inv > new_vf:
                await store.update_edge_invalid_at(prior["id"], new_vf)

        # If a LATER event already exists in DB (out-of-order upload!),
        # insert the historical edge as already-expired at the earliest later valid_from.
        if later_edges:
            earliest_later_vf = min(ensure_utc(e["valid_from"]) for e in later_edges)
            new_invalid_at = earliest_later_vf

    elif cardinality == "OVERRIDE":
        # Find prior SUPERSEDES target edge if present
        prior_supersedes = await store.get_edges_for_pair(
            workspace_id=workspace_id,
            source_entity_id=source_entity_id,
            relation_type="SUPERSEDES",
        )
        if prior_supersedes:
            superseded_edge_id = str(prior_supersedes[-1]["id"])

    return await store.insert_edge(
        {
            "workspace_id": workspace_id,
            "source_entity_id": source_entity_id,
            "target_entity_id": target_entity_id,
            "relation_type": relation_type,
            "cardinality": cardinality,
            "valid_from": new_vf,
            "invalid_at": new_invalid_at,
            "temporal_confidence": temporal_confidence,
            "evidence_chunk_id": evidence_chunk_id,
            "source_kind": source_kind,
            "confidence": confidence,
            "rationale": rationale,
            "superseded_edge_id": superseded_edge_id,
        }
    )
