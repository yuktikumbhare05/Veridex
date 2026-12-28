"""Pydantic-validated Entity & Bi-Temporal Relation Extraction with Gleaning & Cache.

Features:
- Content-addressed `extraction_cache` keyed by (content_hash, model_version)
- Single cheap missed-entity gleaning pass (from LightRAG pattern)
- Strict Pydantic validation against `contracts/graph-extraction.schema.json`
- Safe offline deterministic extractor covering the Veridex corpus patterns
  (`OWNED_BY`, `HOSTED_ON`, `CURRENT_VERSION`, `HAS_BUDGET`, `DEPENDS_ON`,
  `MODIFIED_BY`, `CAUSED`, `SUPERSEDES`) when LLM API keys are unset.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from pydantic import ValidationError

from app.config import settings
from app.llm.providers import extract_json_object, llm_gateway
from app.schemas import CARDINALITY_MAP, ExtractedEntity, ExtractedRelation, GraphExtractionPayload

# Known entity-type heuristics for deterministic extraction
_SERVICE_HINT_RE = re.compile(r"(?:Service|API|Gateway|Pool|Store|Worker|Flags|PgBouncer|Router)$")
_TEAM_HINT_RE = re.compile(r"(?:Team|Engineering|Operations|Ops|Reliability)$")
_INCIDENT_RE = re.compile(r"\b(INC-\d{4}-\d{3,4})\b")
_PR_RE = re.compile(r"\b(PR\s*#\d+)\b", re.IGNORECASE)
_RFC_RE = re.compile(r"\b(RFC-\d{3}(?:\s+v\d+)?)\b", re.IGNORECASE)

# Explicit structured relation patterns (handles backticks and plain prose)
_EXPLICIT_REL_RE = re.compile(
    r"`?([A-Za-z][A-Za-z0-9_.\-#\s]{1,48}?)`?\s+"
    r"(HOSTED_ON|CURRENT_VERSION|HAS_BUDGET|OWNED_BY|DEPENDS_ON|MODIFIED_BY|CAUSED|SUPERSEDES)\s+"
    r"`?([A-Za-z0-9$][A-Za-z0-9_.\-#$,/\s]{0,60}?)`?"
    r"(?=[.;,\n(]|$)"
)

# Effective date extraction inside text (e.g., effective 2026-03-06T16:30:00Z or 2026-01-01)
_EFFECTIVE_TS_RE = re.compile(
    r"(?:effective|event_timestamp|since)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)",
    re.IGNORECASE,
)


def _infer_entity_type(name: str) -> str:
    stripped = name.strip()
    if _INCIDENT_RE.fullmatch(stripped):
        return "incident"
    if _PR_RE.fullmatch(stripped) or "veridex-" in stripped.lower():
        return "package"
    if _TEAM_HINT_RE.search(stripped):
        return "person_team"
    if _RFC_RE.search(stripped) or stripped.lower().startswith("policy"):
        return "document_concept"
    if stripped.startswith("$") or re.fullmatch(r"v?\d+\.\d+(?:\.\d+)?", stripped):
        return "configuration"
    if _SERVICE_HINT_RE.search(stripped):
        return "service"
    if any(k in stripped.lower() for k in ("eks-", "gcp-", "us-east", "us-west", "us-central")):
        return "configuration"
    return "service"


def _parse_ts(raw: str) -> datetime | None:
    candidate = raw.strip().replace(" ", "T")
    if candidate.endswith("Z"):
        candidate = candidate[:-1] + "+00:00"
    if len(candidate) == 10:
        candidate += "T00:00:00+00:00"
    try:
        dt = datetime.fromisoformat(candidate)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _clean_entity_name(raw: str) -> str:
    cleaned = re.sub(r"\s+", " ", raw.strip(" `'\".,:;"))
    return cleaned[:200]


def _deterministic_extract(
    chunk_text: str,
    *,
    chunk_id: UUID,
    default_valid_from: datetime,
    default_temporal_confidence: str,
) -> GraphExtractionPayload:
    """Extract entities & bi-temporal relations deterministically from chunk text."""
    entities_by_key: dict[str, ExtractedEntity] = {}
    relations: list[ExtractedRelation] = []
    seen_rels: set[tuple[str, str, str]] = set()

    def _add_entity(name: str, entity_type: str | None = None, confidence: float = 0.85) -> str:
        clean = _clean_entity_name(name)
        if not clean:
            return ""
        key = clean.lower()
        if key not in entities_by_key:
            entities_by_key[key] = ExtractedEntity(
                canonical_name=clean,
                entity_type=entity_type or _infer_entity_type(clean),  # type: ignore[arg-type]
                aliases=[],
                confidence=confidence,
            )
        return entities_by_key[key].canonical_name

    # Strip the contextual header prefix before scanning for relations so filenames don't leak as entities
    body = re.sub(r"^\[Doc:[^\n]*\]\n?", "", chunk_text.strip())

    # 1. Explicit relation triples (e.g., `AuthService` OWNED_BY `Security Engineering Team`)
    for match in _EXPLICIT_REL_RE.finditer(body):
        raw_src, rel_type, raw_tgt = match.group(1), match.group(2), match.group(3)
        src_name = _clean_entity_name(raw_src)
        tgt_name = _clean_entity_name(raw_tgt)
        # Skip boilerplate markdown prose like "This document SUPERSEDES ..." when noisy
        if len(src_name) < 2 or len(tgt_name) < 2:
            continue
        # Remove leading bullet markers or common determiners
        src_name = re.sub(r"^(?:[-*•]\s+|this\s+)", "", src_name, flags=re.IGNORECASE).strip()
        if src_name.lower() in {"document", "policy", "it", "this", "note", "claim"}:
            continue

        # Check line-local effective timestamp
        line_start = body.rfind("\n", 0, match.start()) + 1
        line_end = body.find("\n", match.end())
        line = body[line_start : len(body) if line_end == -1 else line_end]
        ts_match = _EFFECTIVE_TS_RE.search(line)
        valid_from = _parse_ts(ts_match.group(1)) if ts_match else None
        temp_conf = "HIGH" if valid_from else default_temporal_confidence
        effective_ts = valid_from or default_valid_from

        src_canon = _add_entity(src_name, confidence=0.92)
        tgt_canon = _add_entity(tgt_name, confidence=0.90)
        if not src_canon or not tgt_canon:
            continue

        key = (src_canon.lower(), rel_type, tgt_canon.lower())
        if key in seen_rels:
            continue
        seen_rels.add(key)

        relations.append(
            ExtractedRelation(
                source_entity_name=src_canon,
                target_entity_name=tgt_canon,
                relation_type=rel_type,  # type: ignore[arg-type]
                cardinality=CARDINALITY_MAP[rel_type],
                valid_from=effective_ts,
                invalid_at=None,
                temporal_confidence=temp_conf,  # type: ignore[arg-type]
                source_kind="DOCUMENT_CHUNK",
                evidence_chunk_id=chunk_id,
                confidence=0.92,
                rationale=line.strip()[:300],
            )
        )

    # 2. Gleaning pass for notable standalone entities (services, incidents, PRs, RFCs)
    for m in re.finditer(
        r"\b(AuthService|PaymentsAPI|OrderGateway|RedisPool|PgBouncer|SessionStore|LedgerWorker|FeatureFlags)\b",
        body,
    ):
        _add_entity(m.group(1), "service", confidence=0.88)
    for m in _INCIDENT_RE.finditer(body):
        _add_entity(m.group(1), "incident", confidence=0.90)
    for m in _PR_RE.finditer(body):
        _add_entity(re.sub(r"\s+", " ", m.group(1).upper()), "package", confidence=0.85)
    for m in _RFC_RE.finditer(body):
        _add_entity(re.sub(r"\s+", " ", m.group(1)), "document_concept", confidence=0.85)

    return GraphExtractionPayload(
        entities=list(entities_by_key.values()),
        relations=relations,
        extracted_at=datetime.now(timezone.utc),
        model_version="deterministic-v3.1",
    )


def _extraction_system_prompt() -> str:
    return (
        "You are a strict bi-temporal knowledge graph extractor. "
        "Output ONLY valid JSON matching keys: entities[], relations[]. "
        "Allowed entity_type: service, package, person_team, configuration, incident, document_concept. "
        "Allowed relation_type (and fixed cardinality): "
        "HOSTED_ON(SINGLE), CURRENT_VERSION(SINGLE), HAS_BUDGET(SINGLE), OWNED_BY(SINGLE), "
        "DEPENDS_ON(MULTI), MODIFIED_BY(MULTI), CAUSED(MULTI), SUPERSEDES(OVERRIDE). "
        "Never invent entities or relations not explicitly supported by the chunk."
    )


def _parse_llm_payload(
    raw_json: dict[str, Any],
    *,
    chunk_id: UUID,
    default_valid_from: datetime,
    default_temporal_confidence: str,
    model_version: str,
) -> GraphExtractionPayload:
    entities: list[ExtractedEntity] = []
    for item in raw_json.get("entities") or []:
        try:
            entities.append(
                ExtractedEntity(
                    canonical_name=str(item.get("canonical_name", "")).strip(),
                    entity_type=item.get("entity_type", "document_concept"),
                    aliases=list(item.get("aliases") or []),
                    description=item.get("description"),
                    confidence=float(item.get("confidence", 0.8)),
                )
            )
        except (ValidationError, ValueError, TypeError):
            continue

    relations: list[ExtractedRelation] = []
    for item in raw_json.get("relations") or []:
        rel_type = str(item.get("relation_type", "")).upper().strip()
        if rel_type not in CARDINALITY_MAP:
            continue
        vf_raw = item.get("valid_from")
        parsed_vf = _parse_ts(str(vf_raw)) if vf_raw else None
        valid_from = parsed_vf or default_valid_from
        temp_conf = item.get("temporal_confidence") or ("HIGH" if parsed_vf else default_temporal_confidence)
        if temp_conf not in {"HIGH", "MEDIUM", "LOW"}:
            temp_conf = default_temporal_confidence
        inv_raw = item.get("invalid_at")
        invalid_at = _parse_ts(str(inv_raw)) if inv_raw else None
        if invalid_at is not None and invalid_at < valid_from:
            invalid_at = None

        try:
            relations.append(
                ExtractedRelation(
                    source_entity_name=str(item.get("source_entity_name", "")).strip(),
                    target_entity_name=str(item.get("target_entity_name", "")).strip(),
                    relation_type=rel_type,  # type: ignore[arg-type]
                    cardinality=CARDINALITY_MAP[rel_type],
                    valid_from=valid_from,
                    invalid_at=invalid_at,
                    temporal_confidence=temp_conf,  # type: ignore[arg-type]
                    source_kind="DOCUMENT_CHUNK",
                    evidence_chunk_id=chunk_id,
                    confidence=max(0.0, min(1.0, float(item.get("confidence", 0.8)))),
                    rationale=(str(item["rationale"])[:1000] if item.get("rationale") else None),
                )
            )
        except (ValidationError, ValueError, TypeError):
            continue

    return GraphExtractionPayload(
        entities=entities,
        relations=relations,
        extracted_at=datetime.now(timezone.utc),
        model_version=model_version,
    )


async def extract_chunk_graph(
    store: Any,
    *,
    chunk_id: UUID,
    content_hash: str,
    chunk_text: str,
    default_valid_from: datetime,
    default_temporal_confidence: str = "LOW",
    enable_gleaning: bool = True,
) -> tuple[GraphExtractionPayload, bool]:
    """Extract validated entities & relations for a chunk using cache + single gleaning pass.

    Returns (GraphExtractionPayload, cache_hit).
    """
    model_version = llm_gateway.active_model_label() if llm_gateway.has_configured_provider() else "deterministic-v3.1"

    cached = await store.get_extraction_cache(content_hash, model_version)
    if cached is not None:
        try:
            # Rebind evidence_chunk_id to the current chunk UUID (cached JSON may reference an older chunk)
            rebound = {
                **cached,
                "relations": [
                    {**rel, "evidence_chunk_id": str(chunk_id)}
                    for rel in cached.get("relations", [])
                ],
            }
            return GraphExtractionPayload.model_validate(rebound), True
        except ValidationError:
            pass

    if not llm_gateway.has_configured_provider():
        payload = _deterministic_extract(
            chunk_text,
            chunk_id=chunk_id,
            default_valid_from=default_valid_from,
            default_temporal_confidence=default_temporal_confidence,
        )
        await store.set_extraction_cache(
            content_hash,
            model_version,
            payload.model_dump(mode="json"),
            token_savings_estimate=max(200, len(chunk_text) // 4),
        )
        return payload, False

    prompt = (
        f"Extract all entities and bi-temporal relations from the following text.\n"
        f"Default event valid_from if absent: {default_valid_from.isoformat()}.\n\n"
        f"TEXT:\n{chunk_text[:6000]}"
    )
    res = await llm_gateway.generate(prompt, system_prompt=_extraction_system_prompt(), json_mode=True)
    if res.degraded or not res.value or not res.value.text:
        payload = _deterministic_extract(
            chunk_text,
            chunk_id=chunk_id,
            default_valid_from=default_valid_from,
            default_temporal_confidence=default_temporal_confidence,
        )
    else:
        try:
            raw_obj = extract_json_object(res.value.text)
            payload = _parse_llm_payload(
                raw_obj,
                chunk_id=chunk_id,
                default_valid_from=default_valid_from,
                default_temporal_confidence=default_temporal_confidence,
                model_version=res.provider,
            )
            # Single cheap missed-entity gleaning pass (LightRAG pattern)
            if enable_gleaning:
                already = [e.canonical_name for e in payload.entities]
                glean_prompt = (
                    "Check whether any important entities or explicit relations were missed.\n"
                    f"Already extracted entities: {json.dumps(already)}.\n"
                    "Return ONLY newly discovered items as JSON {\"entities\":[], \"relations\":[]}.\n\n"
                    f"TEXT:\n{chunk_text[:6000]}"
                )
                glean_res = await llm_gateway.generate(
                    glean_prompt, system_prompt=_extraction_system_prompt(), json_mode=True
                )
                if not glean_res.degraded and glean_res.value and glean_res.value.text:
                    try:
                        glean_obj = extract_json_object(glean_res.value.text)
                        extra = _parse_llm_payload(
                            glean_obj,
                            chunk_id=chunk_id,
                            default_valid_from=default_valid_from,
                            default_temporal_confidence=default_temporal_confidence,
                            model_version=res.provider,
                        )
                        existing_names = {e.canonical_name.lower() for e in payload.entities}
                        for ent in extra.entities:
                            if ent.canonical_name.lower() not in existing_names:
                                payload.entities.append(ent)
                                existing_names.add(ent.canonical_name.lower())
                        existing_rels = {
                            (r.source_entity_name.lower(), r.relation_type, r.target_entity_name.lower())
                            for r in payload.relations
                        }
                        for rel in extra.relations:
                            rkey = (rel.source_entity_name.lower(), rel.relation_type, rel.target_entity_name.lower())
                            if rkey not in existing_rels:
                                payload.relations.append(rel)
                                existing_rels.add(rkey)
                    except (ValueError, ValidationError):
                        pass
        except (ValueError, ValidationError):
            payload = _deterministic_extract(
                chunk_text,
                chunk_id=chunk_id,
                default_valid_from=default_valid_from,
                default_temporal_confidence=default_temporal_confidence,
            )

    await store.set_extraction_cache(
        content_hash,
        model_version,
        payload.model_dump(mode="json"),
        token_savings_estimate=max(300, len(chunk_text) // 2),
    )
    return payload, False
