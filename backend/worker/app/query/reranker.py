"""Lightweight cross-encoder-style reranker for Tier 1 (zero heavy GPU dependency)."""

from __future__ import annotations

import re
from typing import Any

_TERM_RE = re.compile(r"[a-z0-9_.\-#]+")
_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
        "which", "who", "how", "why", "did", "was", "were", "are", "is", "has", "have",
        "had", "its", "does", "do", "into", "after", "before", "about", "between",
    }
)


def _content_terms(text: str) -> list[str]:
    return [t for t in _TERM_RE.findall((text or "").lower()) if len(t) > 1 and t not in _STOPWORDS]


def rerank_chunks(
    query: str,
    chunks: list[dict[str, Any]],
    *,
    top_k: int = 8,
) -> list[dict[str, Any]]:
    """Score candidate chunks using term coverage, bigram overlap, RRF prior, and doc diversity."""
    if not chunks:
        return []

    q_terms = _content_terms(query)
    q_set = set(q_terms)
    q_bigrams = {f"{q_terms[i]} {q_terms[i+1]}" for i in range(max(0, len(q_terms) - 1))}

    scored: list[tuple[float, dict[str, Any]]] = []
    for ch in chunks:
        text = (ch.get("content") or "").lower()
        title = (ch.get("title") or "").lower()
        c_terms = set(_content_terms(text))

        coverage = len(q_set & c_terms) / max(1, len(q_set))
        title_hit = len(q_set & set(_content_terms(title))) / max(1, len(q_set))
        bigram_hit = sum(1 for bg in q_bigrams if bg in text) / max(1, len(q_bigrams)) if q_bigrams else 0.0
        rrf_prior = float(ch.get("rrf_score") or 0.0) * 10.0
        vec_sim = max(0.0, float(ch.get("vector_similarity") or 0.0))

        final_score = (0.45 * coverage) + (0.15 * title_hit) + (0.15 * bigram_hit) + (0.15 * rrf_prior) + (0.10 * vec_sim)
        enriched = {**ch, "rerank_score": round(final_score, 4)}
        scored.append((final_score, enriched))

    scored.sort(key=lambda pair: (-pair[0], pair[1].get("chunk_index", 0)))

    # Slight diversity pass: prefer distinct documents in the top slots
    selected: list[dict[str, Any]] = []
    doc_counts: dict[str, int] = {}
    deferred: list[dict[str, Any]] = []
    for _, item in scored:
        doc_id = str(item.get("document_id"))
        if doc_counts.get(doc_id, 0) < 2:
            selected.append(item)
            doc_counts[doc_id] = doc_counts.get(doc_id, 0) + 1
        else:
            deferred.append(item)
        if len(selected) >= top_k:
            break

    while len(selected) < top_k and deferred:
        selected.append(deferred.pop(0))

    return selected[:top_k]
