"""Adaptive 3-Tier Query Router with Anti-Shortcut Rules & Mid-Flight Auto-Escalation."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from app.schemas import QueryTier

_CAUSAL_TEMPORAL_RE = re.compile(
    r"\b(why|caused?|root\s+cause|changed?|timeline|history|historical|as[_\s]of|"
    r"supersed(?:e|ed|es|ing)|blast[\s\-]?radius|what\s+if|depend(?:s|ency|encies)?\s+path|"
    r"trace|propagate[sd]?|before\s+and\s+after|on\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|"
    r"\d{4}-\d{2}-\d{2})\b",
    re.IGNORECASE,
)

_SYNTHESIS_RE = re.compile(
    r"\b(compare|summarize|summarise|explain|difference|align|across|both|all\s+services|"
    r"which\s+services|connection\s+between|how\s+did|lead\s+to|conflict(?:s|ing)?)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class RoutingDecision:
    tier: QueryTier
    reason: str
    matched_entities: list[dict[str, Any]]
    overridden: bool = False


def match_entities_in_query(query: str, entities: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Find workspace entities whose canonical name or alias appears in the query."""
    q_low = (query or "").lower()
    matched: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for ent in entities:
        eid = str(ent["id"])
        if eid in seen_ids:
            continue
        names = [str(ent.get("canonical_name", ""))] + [str(a) for a in (ent.get("aliases_json") or [])]
        for name in names:
            n_low = name.strip().lower()
            if len(n_low) < 2:
                continue
            if re.search(rf"(?<![a-z0-9]){re.escape(n_low)}(?![a-z0-9])", q_low):
                matched.append(ent)
                seen_ids.add(eid)
                break
    return matched


def route_query(
    query: str,
    *,
    as_of: datetime | None = None,
    tier_override: QueryTier | None = None,
    entities: list[dict[str, Any]] | None = None,
) -> RoutingDecision:
    """Deterministic anti-shortcut router matching PRD v2.3 Section 5.3."""
    matched = match_entities_in_query(query, entities or [])

    if tier_override is not None:
        return RoutingDecision(
            tier=tier_override,
            reason=f"manual_override:{tier_override}",
            matched_entities=matched,
            overridden=True,
        )

    # Anti-shortcut rule 1: explicit as_of date -> TIER_2_AGENTIC
    if as_of is not None:
        return RoutingDecision("TIER_2_AGENTIC", "explicit_as_of_temporal_query", matched)

    # Anti-shortcut rule 2: causal / temporal / blast-radius keywords -> TIER_2_AGENTIC
    if _CAUSAL_TEMPORAL_RE.search(query or ""):
        return RoutingDecision("TIER_2_AGENTIC", "causal_or_temporal_keywords", matched)

    # Anti-shortcut rule 3: 2+ matched entities -> TIER_2_AGENTIC
    if len(matched) >= 2:
        return RoutingDecision("TIER_2_AGENTIC", f"multi_entity_match:{len(matched)}", matched)

    # Multi-paragraph synthesis -> TIER_1_RERANKED
    if _SYNTHESIS_RE.search(query or ""):
        return RoutingDecision("TIER_1_RERANKED", "multi_doc_synthesis_keywords", matched)

    return RoutingDecision("TIER_0_DIRECT", "single_fact_direct_lookup", matched)


def should_escalate_mid_flight(
    current_tier: QueryTier,
    chunks: list[dict[str, Any]],
    *,
    conflicts_count: int = 0,
    min_rrf_score: float = 0.014,
) -> tuple[bool, QueryTier, str]:
    """Detect weak Tier 0 retrieval or active conflicts on queried entities and auto-escalate."""
    if current_tier == "TIER_2_AGENTIC":
        return False, current_tier, ""

    if conflicts_count > 0:
        return True, "TIER_2_AGENTIC", "active_graph_conflicts_detected"

    if not chunks:
        if current_tier == "TIER_0_DIRECT":
            return True, "TIER_2_AGENTIC", "zero_tier0_hits"
        return False, current_tier, ""

    top_rrf = max(float(c.get("rrf_score") or 0.0) for c in chunks)
    # Only count strong lexical+vector hits for multi-doc spread so direct lookups stay fast at Tier 0
    strong_docs = {
        str(c.get("document_id"))
        for c in chunks
        if float(c.get("rrf_score") or 0.0) >= 0.025 and float(c.get("lexical_score") or 0.0) >= 0.35
    }

    if current_tier == "TIER_0_DIRECT":
        if top_rrf < min_rrf_score:
            return True, "TIER_2_AGENTIC", f"weak_rrf_score:{top_rrf:.4f}"
        if len(strong_docs) >= 3:
            return True, "TIER_1_RERANKED", f"multi_doc_evidence_spread:{len(strong_docs)}"

    if current_tier == "TIER_1_RERANKED" and top_rrf < min_rrf_score * 0.8:
        return True, "TIER_2_AGENTIC", f"weak_tier1_rrf:{top_rrf:.4f}"

    return False, current_tier, ""
