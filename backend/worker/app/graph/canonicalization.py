"""3-Stage Entity Canonicalization (PRD v2.3 Section 5.2).

1. Exact normalized match on `canonical_name` and `aliases_json`.
2. Fuzzy match via `pg_trgm` (>= 0.85) or name-embedding cosine similarity (>= 0.90).
3. Borderline LLM confirmation (similarity 0.75 - 0.90).
All merges are recorded reversibly in `entity_merges`.
"""

from __future__ import annotations

import re
from typing import Any
from uuid import UUID

from app.config import settings
from app.llm.embeddings import generate_embedding
from app.llm.providers import extract_json_object, llm_gateway

_NORM_RE = re.compile(r"[^a-z0-9]+")


def normalize_entity_name(name: str) -> str:
    return _NORM_RE.sub("", (name or "").lower()).strip()


async def _confirm_borderline_merge_with_llm(candidate_a: str, candidate_b: str) -> bool:
    """Ask a fast LLM whether two borderline entity strings refer to the exact same entity."""
    if not llm_gateway.has_configured_provider():
        return False
    prompt = (
        f'Do "{candidate_a}" and "{candidate_b}" refer to the exact same engineering entity '
        '(service, package, team, incident, config, or document)? '
        'Reply strictly as JSON: {"same_entity": true} or {"same_entity": false}.'
    )
    res = await llm_gateway.generate(prompt, json_mode=True)
    if res.degraded or not res.value or not res.value.text:
        return False
    try:
        data = extract_json_object(res.value.text)
        return bool(data.get("same_entity") is True)
    except Exception:
        return False


async def resolve_or_create_entity(
    store: Any,
    *,
    workspace_id: str | UUID,
    canonical_name: str,
    entity_type: str,
    aliases: list[str] | None = None,
    description: str | None = None,
) -> dict[str, Any]:
    """Resolve an extracted entity via the 3-stage canonicalization pipeline."""
    cleaned_name = canonical_name.strip()
    target_norm = normalize_entity_name(cleaned_name)
    alias_list = [a.strip() for a in (aliases or []) if a and a.strip()]
    alias_norms = {normalize_entity_name(a) for a in alias_list}

    # Stage 1: Exact normalized match on canonical_name or aliases_json
    existing_entities = await store.list_entities(workspace_id)
    for ent in existing_entities:
        ent_norms = {normalize_entity_name(ent["canonical_name"])}
        for existing_alias in ent.get("aliases_json") or []:
            ent_norms.add(normalize_entity_name(str(existing_alias)))
        if target_norm and (target_norm in ent_norms or (alias_norms & ent_norms)):
            if cleaned_name.lower() != ent["canonical_name"].lower():
                await store.add_entity_alias(ent["id"], cleaned_name)
                await store.record_entity_merge(
                    workspace_id=workspace_id,
                    merged_alias=cleaned_name,
                    target_entity_id=ent["id"],
                    similarity_score=1.0,
                    match_method="exact",
                )
            return ent

    # Stage 2: pg_trgm (>= 0.85) + embedding cosine similarity (>= 0.90)
    name_embedding, _ = await generate_embedding(cleaned_name)
    candidates = await store.find_fuzzy_entity_candidates(
        workspace_id, cleaned_name, name_embedding, limit=5
    )

    trgm_thresh = settings.pg_trgm_threshold  # 0.85
    cos_thresh = settings.cosine_threshold  # 0.90

    for cand in candidates:
        # Never merge incompatible entity types (e.g., team vs service) unless exact match
        if cand.get("entity_type") and cand["entity_type"] != entity_type:
            continue
        trgm = float(cand.get("trgm_score") or 0.0)
        cos = float(cand.get("cosine_score") or 0.0)

        if trgm >= trgm_thresh:
            await store.add_entity_alias(cand["id"], cleaned_name)
            await store.record_entity_merge(
                workspace_id=workspace_id,
                merged_alias=cleaned_name,
                target_entity_id=cand["id"],
                similarity_score=trgm,
                match_method="pg_trgm",
            )
            return cand

        if cos >= cos_thresh:
            await store.add_entity_alias(cand["id"], cleaned_name)
            await store.record_entity_merge(
                workspace_id=workspace_id,
                merged_alias=cleaned_name,
                target_entity_id=cand["id"],
                similarity_score=cos,
                match_method="cosine",
            )
            return cand

        # Stage 3: Borderline LLM confirmation (0.75 <= similarity < threshold)
        best = max(trgm, cos)
        if 0.75 <= best < max(trgm_thresh, cos_thresh):
            confirmed = await _confirm_borderline_merge_with_llm(cleaned_name, cand["canonical_name"])
            if confirmed:
                await store.add_entity_alias(cand["id"], cleaned_name)
                await store.record_entity_merge(
                    workspace_id=workspace_id,
                    merged_alias=cleaned_name,
                    target_entity_id=cand["id"],
                    similarity_score=best,
                    match_method="cosine" if cos >= trgm else "pg_trgm",
                    merged_by="llm_confirmed",
                )
                return cand

    # No match found -> create new canonical entity
    return await store.upsert_entity(
        workspace_id=workspace_id,
        canonical_name=cleaned_name,
        entity_type=entity_type,
        aliases=alias_list,
        description=description,
        name_embedding=name_embedding,
    )
