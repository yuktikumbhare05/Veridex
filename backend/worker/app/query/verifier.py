"""2-Layer Fast Citation Auditor & Strict Abstention (Red-Line #7).

- Layer 1 (Deterministic Code): verifies EVERY `[chunk:ID]` and `[edge:ID]`
  mentioned in the answer exists in the current run's retrieved evidence set.
  Unretrieved/fake IDs are flagged as citation laundering and blocked!
- Layer 2 (Single-Pass Batch Entailment Critic): verifies claim support,
  `as_of` temporal validity, and active contradictions (LLM when configured,
  deterministic lexical/coverage check offline).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from app.llm.providers import extract_json_object, llm_gateway

_CITATION_TAG_RE = re.compile(r"\[(chunk|edge):([0-9a-fA-F\-]{8,64})\]", re.IGNORECASE)
_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
        "which", "who", "how", "why", "did", "was", "were", "are", "is", "has", "have",
        "had", "its", "does", "do", "into", "after", "before", "about", "between",
        "can", "will", "should", "would", "could", "tell", "give", "show", "list",
    }
)
_WORD_RE = re.compile(r"[a-z0-9_.\-#]+")


@dataclass
class VerificationResult:
    citations_valid: bool
    verdict: str
    abstained: bool
    sanitized_answer: str
    valid_citations: list[tuple[str, str]] = field(default_factory=list)
    laundered_citations: list[tuple[str, str]] = field(default_factory=list)
    warnings: list[dict[str, Any]] = field(default_factory=list)


def extract_inline_citations(answer: str) -> list[tuple[str, str]]:
    return [(m.group(1).lower(), m.group(2).lower()) for m in _CITATION_TAG_RE.finditer(answer or "")]


def _lexical_support_ratio(query: str, chunks: list[dict[str, Any]], edges: list[dict[str, Any]]) -> float:
    q_terms = [t for t in _WORD_RE.findall((query or "").lower()) if len(t) > 2 and t not in _STOPWORDS]
    if not q_terms:
        return 0.0
    corpus = " ".join(
        [str(c.get("content") or "") for c in chunks]
        + [
            f"{e.get('source_entity_name', '')} {e.get('relation_type', '')} {e.get('target_entity_name', '')}"
            for e in edges
        ]
    ).lower()
    matched = 0
    unique_terms = set(q_terms)
    for term in unique_terms:
        if term in corpus:
            matched += 1
        elif len(term) >= 6 and term[:5] in corpus:
            matched += 0.7
    return matched / max(1, len(unique_terms))


def verify_layer1_retrieved_ids(
    answer: str,
    retrieved_chunk_ids: set[str],
    retrieved_edge_ids: set[str],
) -> tuple[bool, list[tuple[str, str]], list[tuple[str, str]]]:
    """Deterministic Layer 1 check: reject any citation ID not in retrieved sets."""
    found = extract_inline_citations(answer)
    valid: list[tuple[str, str]] = []
    laundered: list[tuple[str, str]] = []
    valid_chunks_norm = {cid.lower() for cid in retrieved_chunk_ids}
    valid_edges_norm = {eid.lower() for eid in retrieved_edge_ids}

    for kind, cid in found:
        if kind == "chunk" and cid in valid_chunks_norm:
            valid.append((kind, cid))
        elif kind == "edge" and cid in valid_edges_norm:
            valid.append((kind, cid))
        else:
            laundered.append((kind, cid))

    return len(laundered) == 0, valid, laundered


async def verify_answer_two_layer(
    *,
    query: str,
    answer: str,
    chunks: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    as_of: datetime | None = None,
    has_conflicts: bool = False,
    min_support_ratio: float = 0.28,
) -> VerificationResult:
    """Run Layer 1 (Retrieved-Set ID audit) + Layer 2 (Batch Entailment Critic)."""
    chunk_ids = {str(c.get("chunk_id") or c.get("id")) for c in chunks if c.get("chunk_id") or c.get("id")}
    edge_ids = {str(e.get("edge_id") or e.get("id")) for e in edges if e.get("edge_id") or e.get("id")}
    warnings: list[dict[str, Any]] = []

    if has_conflicts:
        warnings.append(
            {
                "code": "CONFLICTING_EDGE",
                "message": "Active conflicting SINGLE-cardinality edges exist for queried entities.",
            }
        )

    low_temp_edges = [e for e in edges if e.get("temporal_confidence") == "LOW"]
    if low_temp_edges:
        warnings.append(
            {
                "code": "LOW_TEMPORAL_CONFIDENCE",
                "message": "One or more graph facts defaulted to ingestion timestamp (LOW temporal confidence).",
            }
        )

    # Abstain immediately if zero evidence retrieved or model explicitly abstained
    if (not chunk_ids and not edge_ids) or "INSUFFICIENT_EVIDENCE" in (answer or "").upper():
        return VerificationResult(
            citations_valid=True,
            verdict="INSUFFICIENT_EVIDENCE",
            abstained=True,
            sanitized_answer="Insufficient verified evidence in the workspace corpus to answer this question.",
            warnings=warnings,
        )

    # Layer 1: Deterministic Retrieved-Set ID Verification (anti-laundering)
    l1_ok, valid_cites, laundered_cites = verify_layer1_retrieved_ids(answer, chunk_ids, edge_ids)
    if not l1_ok:
        return VerificationResult(
            citations_valid=False,
            verdict=f"CITATION_LAUNDERING_BLOCKED:{len(laundered_cites)}",
            abstained=True,
            sanitized_answer=(
                "Insufficient verified evidence: draft answer referenced unretrieved or fabricated citation IDs "
                "and was blocked by Layer 1 Citation Auditor."
            ),
            valid_citations=valid_cites,
            laundered_citations=laundered_cites,
            warnings=warnings,
        )

    # If evidence does not meaningfully cover the query terms -> strict abstention (out-of-corpus trap)
    support_ratio = _lexical_support_ratio(query, chunks, edges)
    if support_ratio < min_support_ratio:
        return VerificationResult(
            citations_valid=True,
            verdict=f"LOW_SUPPORT_ABSTAIN:{support_ratio:.2f}",
            abstained=True,
            sanitized_answer="Insufficient verified evidence in the workspace corpus to answer this question.",
            valid_citations=valid_cites,
            warnings=warnings,
        )

    # Every non-abstaining answer must carry at least 1 verified inline citation
    if not valid_cites:
        return VerificationResult(
            citations_valid=False,
            verdict="MISSING_CITATIONS",
            abstained=True,
            sanitized_answer="Insufficient verified evidence: answer lacked verifiable inline chunk or edge citations.",
            warnings=warnings,
        )

    # Layer 2: Single-Pass Batch Entailment Critic via LLM when configured
    if llm_gateway.has_configured_provider():
        evidence_summary = "\n".join(
            [f"- [chunk:{c.get('chunk_id') or c.get('id')}] {str(c.get('content') or '')[:350]}" for c in chunks[:8]]
            + [
                f"- [edge:{e.get('edge_id') or e.get('id')}] {e.get('source_entity_name')} "
                f"{e.get('relation_type')} {e.get('target_entity_name')} "
                f"(valid_from={e.get('valid_from')}, invalid_at={e.get('invalid_at')})"
                for e in edges[:8]
            ]
        )
        critic_prompt = (
            "Audit whether the DRAFT ANSWER is fully entailed by the EVIDENCE and respects as_of.\n"
            f"as_of: {as_of.isoformat() if as_of else 'CURRENT'}\n"
            f"QUESTION: {query}\n"
            f"DRAFT ANSWER: {answer}\n"
            f"EVIDENCE:\n{evidence_summary}\n\n"
            'Respond strictly as JSON: {"supported": true|false, "verdict": "ENTAILED"|"UNSUPPORTED"|"TEMPORAL_MISMATCH"|"CONTRADICTION", "reason": "..."}'
        )
        res = await llm_gateway.generate(critic_prompt, json_mode=True)
        if not res.degraded and res.value and res.value.text:
            try:
                parsed = extract_json_object(res.value.text)
                if parsed.get("supported") is False:
                    verdict = str(parsed.get("verdict") or "UNSUPPORTED")
                    return VerificationResult(
                        citations_valid=False,
                        verdict=f"L2_REJECTED:{verdict}",
                        abstained=True,
                        sanitized_answer="Insufficient verified evidence: answer claims were not fully supported by retrieved evidence.",
                        valid_citations=valid_cites,
                        warnings=warnings,
                    )
                return VerificationResult(
                    citations_valid=True,
                    verdict=str(parsed.get("verdict") or "ENTAILED"),
                    abstained=False,
                    sanitized_answer=answer,
                    valid_citations=valid_cites,
                    warnings=warnings,
                )
            except Exception:
                # Fall through to deterministic verdict below on malformed critic JSON
                pass

    return VerificationResult(
        citations_valid=True,
        verdict=f"VERIFIED_L1_DETERMINISTIC:{support_ratio:.2f}",
        abstained=False,
        sanitized_answer=answer,
        valid_citations=valid_cites,
        warnings=warnings,
    )
