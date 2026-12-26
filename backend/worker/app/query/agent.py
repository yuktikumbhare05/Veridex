"""Bounded Tier 2 Agentic Hypothesis Loop (PRD v2.3 Section 5.3).

Hard limits:
- MAX_STEPS = 5
- Wall-clock timeout <= 20s (configurable per request)
- Per-request token budget cap
- Cycle-safe recursive traversal (depth <= 3, fan_out <= 10)
- Exact terminal outcomes: completed, insufficient_evidence, timeout, budget_exceeded, partial_result
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from uuid import UUID

from app.config import settings
from app.llm.embeddings import generate_embedding
from app.query.reranker import rerank_chunks
from app.schemas import DoneStatus


@dataclass
class AgentLoopResult:
    status: DoneStatus
    chunks: list[dict[str, Any]] = field(default_factory=list)
    edges: list[dict[str, Any]] = field(default_factory=list)
    conflicts: list[dict[str, Any]] = field(default_factory=list)
    steps: list[dict[str, Any]] = field(default_factory=list)
    tokens_spent: int = 0
    elapsed_ms: float = 0.0
    timed_out: bool = False
    budget_exceeded: bool = False


def _decompose_sub_queries(query: str, matched_entities: list[dict[str, Any]]) -> list[str]:
    """Generate compact atomic sub-queries for targeted hypothesis verification."""
    subs: list[str] = [query]
    for ent in matched_entities[:2]:
        name = ent.get("canonical_name", "")
        if name and name.lower() not in query.lower():
            subs.append(f"{name} {query}")
        elif name:
            subs.append(f"{name} dependencies changes incidents policy")
    # Deduplicate preserving order
    seen: set[str] = set()
    out: list[str] = []
    for s in subs:
        key = s.strip().lower()
        if key and key not in seen:
            seen.add(key)
            out.append(s.strip())
    return out[:3]


async def run_tier2_agent_loop(
    store: Any,
    *,
    workspace_id: str | UUID,
    allowed_scopes: list[str],
    query: str,
    matched_entities: list[dict[str, Any]],
    as_of: datetime | None = None,
    max_steps: int | None = None,
    timeout_ms: int | None = None,
    max_tokens: int | None = None,
    seed_chunks: list[dict[str, Any]] | None = None,
) -> AgentLoopResult:
    """Execute bounded hypothesis -> hybrid + temporal CTE -> gap check loop."""
    started = time.perf_counter()
    step_cap = min(max(1, max_steps or settings.max_steps), 5)
    timeout_budget_s = min(max(1000, timeout_ms or settings.worker_timeout_ms), 20000) / 1000.0
    token_budget = max_tokens or settings.max_request_tokens

    chunks_by_id: dict[str, dict[str, Any]] = {}
    for ch in seed_chunks or []:
        cid = str(ch.get("chunk_id") or ch.get("id"))
        if cid:
            chunks_by_id[cid] = ch

    edges_by_id: dict[str, dict[str, Any]] = {}
    steps: list[dict[str, Any]] = []
    tokens_spent = 0
    step_idx = 0

    def _elapsed_s() -> float:
        return time.perf_counter() - started

    def _check_limits() -> DoneStatus | None:
        if _elapsed_s() >= timeout_budget_s:
            return "timeout"
        if tokens_spent >= token_budget:
            return "budget_exceeded"
        return None

    # Step 1: Compact investigation plan + atomic sub-queries
    sub_queries = _decompose_sub_queries(query, matched_entities)
    step_idx += 1
    tokens_spent += max(40, len(query) // 4)
    steps.append(
        {
            "phase": "routing",
            "step": step_idx,
            "message": f"Planned {len(sub_queries)} sub-queries across {len(matched_entities)} entities",
            "sub_queries": sub_queries,
            "elapsed_ms": round(_elapsed_s() * 1000, 2),
        }
    )

    # Step 2: Hybrid RRF retrieval across atomic sub-queries
    for sub_q in sub_queries:
        limit_hit = _check_limits()
        if limit_hit:
            return AgentLoopResult(
                status="partial_result" if (chunks_by_id or edges_by_id) else limit_hit,
                chunks=list(chunks_by_id.values()),
                edges=list(edges_by_id.values()),
                steps=steps,
                tokens_spent=tokens_spent,
                elapsed_ms=round(_elapsed_s() * 1000, 2),
                timed_out=limit_hit == "timeout",
                budget_exceeded=limit_hit == "budget_exceeded",
            )
        if step_idx >= step_cap:
            break

        step_idx += 1
        q_vec, _ = await generate_embedding(sub_q)
        hits = await store.hybrid_search(
            workspace_id=workspace_id,
            query_text=sub_q,
            query_embedding=q_vec,
            allowed_scopes=allowed_scopes,
            limit=8,
        )
        for ch in hits:
            chunks_by_id[str(ch["chunk_id"])] = ch
        tokens_spent += sum(max(20, len(str(h.get("content") or "")) // 8) for h in hits[:4])
        steps.append(
            {
                "phase": "retrieving",
                "step": step_idx,
                "message": f"Hybrid RRF search returned {len(hits)} hits",
                "query": sub_q,
                "hits": len(hits),
                "elapsed_ms": round(_elapsed_s() * 1000, 2),
            }
        )

    # Step 3: Cycle-safe bounded bi-temporal graph traversal (depth <= 3, fan_out <= 10)
    limit_hit = _check_limits()
    if limit_hit:
        return AgentLoopResult(
            status="partial_result" if chunks_by_id else limit_hit,
            chunks=list(chunks_by_id.values()),
            edges=list(edges_by_id.values()),
            steps=steps,
            tokens_spent=tokens_spent,
            elapsed_ms=round(_elapsed_s() * 1000, 2),
            timed_out=limit_hit == "timeout",
            budget_exceeded=limit_hit == "budget_exceeded",
        )

    if step_idx < step_cap and matched_entities:
        step_idx += 1
        traversed_total = 0
        for ent in matched_entities[:3]:
            rows = await store.traverse_graph(
                workspace_id=workspace_id,
                start_entity_id=ent["id"],
                as_of=as_of,
                max_depth=settings.max_graph_depth,
                fan_out=settings.max_graph_fan_out,
            )
            for row in rows:
                edges_by_id[str(row["edge_id"])] = row
                traversed_total += 1
        tokens_spent += traversed_total * 20
        steps.append(
            {
                "phase": "graph_hop",
                "step": step_idx,
                "message": f"Traversed {traversed_total} active bi-temporal edges (depth<={settings.max_graph_depth})",
                "edge_count": len(edges_by_id),
                "elapsed_ms": round(_elapsed_s() * 1000, 2),
            }
        )

    # Step 4: Conflict detection & reranking
    conflicts = await store.get_conflicts(workspace_id=workspace_id, as_of=as_of)
    ranked_chunks = rerank_chunks(query, list(chunks_by_id.values()), top_k=8)
    ranked_edges = list(edges_by_id.values())[:12]

    status: DoneStatus = "completed" if (ranked_chunks or ranked_edges) else "insufficient_evidence"
    if _elapsed_s() >= timeout_budget_s:
        status = "partial_result" if (ranked_chunks or ranked_edges) else "timeout"
    elif tokens_spent >= token_budget:
        status = "partial_result" if (ranked_chunks or ranked_edges) else "budget_exceeded"

    return AgentLoopResult(
        status=status,
        chunks=ranked_chunks,
        edges=ranked_edges,
        conflicts=conflicts,
        steps=steps,
        tokens_spent=tokens_spent,
        elapsed_ms=round(_elapsed_s() * 1000, 2),
        timed_out=status == "timeout",
        budget_exceeded=status == "budget_exceeded",
    )
