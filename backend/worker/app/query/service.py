"""Unified Tier 0 / 1 / 2 Query Execution Service (JSON + Typed SSE)."""

from __future__ import annotations

import re
import time
from typing import Any, AsyncIterator
from uuid import UUID

from app.config import settings
from app.llm.embeddings import generate_embedding
from app.llm.overrides import ai_overrides_scope
from app.llm.providers import llm_gateway
from app.query.agent import run_tier2_agent_loop
from app.query.prompts import build_synthesis_system_prompt, format_evidence_context
from app.query.reranker import rerank_chunks
from app.query.router import match_entities_in_query, route_query, should_escalate_mid_flight
from app.query.sse import format_sse
from app.query.verifier import verify_answer_two_layer
from app.schemas import (
    DoneStatus,
    InternalCitation,
    InternalQueryRequest,
    InternalQueryResponse,
    InternalWarning,
    QueryTier,
    TokenUsage,
)

_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
        "which", "who", "how", "why", "did", "was", "were", "are", "is", "has", "have",
        "had", "its", "does", "do", "into", "after", "before", "about", "between",
    }
)
_WORD_RE = re.compile(r"[a-z0-9_.\-#]+")


def _build_citations(chunks: list[dict[str, Any]], edges: list[dict[str, Any]]) -> list[InternalCitation]:
    citations: list[InternalCitation] = []
    for ch in chunks:
        cid = ch.get("chunk_id") or ch.get("id")
        if not cid:
            continue
        snippet = re.sub(r"^\[Doc:[^\n]*\]\n?", "", str(ch.get("content") or "")).strip()[:280]
        citations.append(
            InternalCitation(
                type="chunk",
                id=UUID(str(cid)),
                verified=True,
                document_id=UUID(str(ch["document_id"])) if ch.get("document_id") else None,
                source_uri=ch.get("source_uri"),
                title=ch.get("title"),
                chunk_index=int(ch.get("chunk_index", 0)),
                snippet=snippet,
            )
        )
    for edge in edges:
        eid = edge.get("edge_id") or edge.get("id")
        if not eid:
            continue
        ev_snip = f"{edge.get('source_entity_name')} {edge.get('relation_type')} {edge.get('target_entity_name')}"
        citations.append(
            InternalCitation(
                type="edge",
                id=UUID(str(eid)),
                verified=True,
                relation_type=edge.get("relation_type"),
                source_entity=edge.get("source_entity_name"),
                target_entity=edge.get("target_entity_name"),
                snippet=ev_snip,
                temporal_confidence=edge.get("temporal_confidence"),
            )
        )
    return citations


def _deterministic_synthesis(
    query: str,
    chunks: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    *,
    degraded_header: bool = False,
) -> str:
    """Grounded excerpt synthesis with exact [chunk:ID]/[edge:ID] citations (used offline or in Level-3 Degraded Mode)."""
    if not chunks and not edges:
        return "INSUFFICIENT_EVIDENCE"

    q_terms = {t for t in _WORD_RE.findall((query or "").lower()) if len(t) > 2 and t not in _STOPWORDS}
    lines: list[str] = []
    if degraded_header:
        lines.append("LLM unavailable — returning verified PostgreSQL RRF evidence excerpts:")

    # Active graph facts first (crucial for as_of temporal answers!)
    for edge in edges[:4]:
        eid = edge.get("edge_id") or edge.get("id")
        s_name = edge.get("source_entity_name")
        t_name = edge.get("target_entity_name")
        rel = edge.get("relation_type")
        lines.append(f"- {s_name} **{rel}** {t_name} [edge:{eid}]")

    # Select best matching sentences/lines from top chunks
    for ch in chunks[:3]:
        cid = ch.get("chunk_id") or ch.get("id")
        body = re.sub(r"^\[Doc:[^\n]*\]\n?", "", str(ch.get("content") or "")).strip()
        raw_lines = [ln.strip() for ln in body.splitlines() if ln.strip() and not ln.strip().startswith("#")]
        if not raw_lines:
            continue
        scored_lines = sorted(
            raw_lines,
            key=lambda ln: sum(1 for t in q_terms if t in ln.lower()),
            reverse=True,
        )
        best = " ".join(scored_lines[:2])[:320]
        lines.append(f"- {best} [chunk:{cid}]")

    return "\n".join(lines).strip() or "INSUFFICIENT_EVIDENCE"


async def execute_query(store: Any, req: InternalQueryRequest) -> InternalQueryResponse:
    """Execute a full adaptive query pipeline and persist its trace."""
    with ai_overrides_scope(req.ai_overrides):
        return await _execute_query_inner(store, req)


async def _execute_query_inner(store: Any, req: InternalQueryRequest) -> InternalQueryResponse:
    """Inner execution body running inside any active ai_overrides ContextVar."""
    started = time.perf_counter()
    entities = await store.list_entities(req.workspace_id)
    decision = route_query(
        req.query,
        as_of=req.as_of,
        tier_override=req.tier_override,
        entities=entities,
    )
    current_tier: QueryTier = decision.tier
    escalated_from: QueryTier | None = None
    steps: list[dict[str, Any]] = [
        {
            "phase": "routing",
            "step": 0,
            "tier": current_tier,
            "message": f"Routed to {current_tier} ({decision.reason})",
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
        }
    ]

    q_vec, _ = await generate_embedding(req.query)
    chunks: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    conflicts: list[dict[str, Any]] = []
    loop_status: DoneStatus = "completed"
    tokens_spent = 0

    if current_tier in {"TIER_0_DIRECT", "TIER_1_RERANKED"}:
        hits = await store.hybrid_search(
            workspace_id=req.workspace_id,
            query_text=req.query,
            query_embedding=q_vec,
            allowed_scopes=req.allowed_scopes,
            limit=12 if current_tier == "TIER_1_RERANKED" else 6,
        )
        chunks = hits
        steps.append(
            {
                "phase": "retrieving",
                "step": 1,
                "tier": current_tier,
                "message": f"Hybrid RRF search returned {len(hits)} active chunks",
                "hits": len(hits),
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
            }
        )

        # Mid-flight auto-escalation check — ONLY consider conflicts touching matched entities
        if not decision.overridden:
            matched_ids = {str(e["id"]) for e in decision.matched_entities}
            conflicts_preview = await store.get_conflicts(workspace_id=req.workspace_id, as_of=req.as_of)
            relevant_conflicts = [
                c
                for c in conflicts_preview
                if matched_ids and str(c.get("source_entity_id")) in matched_ids
            ]
            escalate, next_tier, esc_reason = should_escalate_mid_flight(
                current_tier, hits, conflicts_count=len(relevant_conflicts)
            )
            if escalate:
                escalated_from = current_tier
                current_tier = next_tier
                steps.append(
                    {
                        "phase": "routing",
                        "step": 1,
                        "tier": current_tier,
                        "message": f"Auto-escalated {escalated_from} -> {current_tier} ({esc_reason})",
                        "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
                    }
                )

    if current_tier == "TIER_1_RERANKED":
        chunks = rerank_chunks(req.query, chunks, top_k=6)
    elif current_tier == "TIER_2_AGENTIC":
        matched_ents = decision.matched_entities or match_entities_in_query(req.query, entities)
        agent_res = await run_tier2_agent_loop(
            store,
            workspace_id=req.workspace_id,
            allowed_scopes=req.allowed_scopes,
            query=req.query,
            matched_entities=matched_ents,
            as_of=req.as_of,
            max_steps=req.max_steps,
            timeout_ms=req.timeout_ms,
            seed_chunks=chunks,
        )
        chunks = agent_res.chunks
        edges = agent_res.edges
        conflicts = agent_res.conflicts
        steps.extend(agent_res.steps)
        loop_status = agent_res.status
        tokens_spent += agent_res.tokens_spent

    # Synthesize answer with random XML prompt-injection delimiters + 3-level LLM circuit breaker
    context_xml, xml_tag = format_evidence_context(chunks, edges)
    sys_prompt = build_synthesis_system_prompt(xml_tag, as_of=req.as_of)
    fallback_answer = _deterministic_synthesis(req.query, chunks, edges, degraded_header=False)
    degraded_answer = _deterministic_synthesis(req.query, chunks, edges, degraded_header=True)

    warnings: list[InternalWarning] = []
    prompt_tokens = 0
    completion_tokens = 0
    model_name = llm_gateway.active_model_label()

    if loop_status in {"timeout", "budget_exceeded"}:
        draft_answer = fallback_answer if (chunks or edges) else "INSUFFICIENT_EVIDENCE"
    elif llm_gateway.has_configured_provider() and (chunks or edges):
        llm_res = await llm_gateway.generate(
            f"QUESTION: {req.query}\n\n{context_xml}",
            system_prompt=sys_prompt,
            degraded_text=degraded_answer,
        )
        model_name = llm_res.provider
        if llm_res.value:
            draft_answer = llm_res.value.text or degraded_answer
            prompt_tokens = llm_res.value.prompt_tokens
            completion_tokens = llm_res.value.completion_tokens
        else:
            draft_answer = degraded_answer
        if llm_res.degraded:
            warnings.append(
                InternalWarning(
                    code="DEGRADED_MODE",
                    message="All configured LLM providers failed; returned verified PostgreSQL RRF excerpts.",
                )
            )
    else:
        draft_answer = fallback_answer
        model_name = "offline-deterministic"

    # 2-Layer Citation Auditor & Strict Abstention (Red-Line #7)
    matched_ids_final = {str(e["id"]) for e in decision.matched_entities}
    relevant_conflicts_final = [
        c for c in conflicts if matched_ids_final and str(c.get("source_entity_id")) in matched_ids_final
    ]
    verification = await verify_answer_two_layer(
        query=req.query,
        answer=draft_answer,
        chunks=chunks,
        edges=edges,
        as_of=req.as_of,
        has_conflicts=len(relevant_conflicts_final) > 0,
    )
    for w in verification.warnings:
        warnings.append(InternalWarning(code=w["code"], message=w["message"]))

    steps.append(
        {
            "phase": "verifying",
            "step": min(5, len(steps)),
            "tier": current_tier,
            "message": f"Verifier verdict: {verification.verdict}",
            "citations_valid": verification.citations_valid,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
        }
    )

    final_status: DoneStatus
    if loop_status in {"timeout", "budget_exceeded", "partial_result"}:
        final_status = loop_status
    elif verification.abstained:
        final_status = "insufficient_evidence"
    else:
        final_status = "completed"

    all_citations = [] if verification.abstained else _build_citations(chunks, edges)
    latency_ms = round((time.perf_counter() - started) * 1000, 2)
    token_usage = TokenUsage(
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=prompt_tokens + completion_tokens + tokens_spent,
    )

    response = InternalQueryResponse(
        trace_id=req.trace_id,
        status=final_status,
        answer=verification.sanitized_answer,
        citations=all_citations,
        warnings=warnings,
        tier=current_tier,
        escalated_from_tier=escalated_from,
        citations_valid=verification.citations_valid,
        verification_verdict=verification.verdict,
        steps=steps,
        resolved_entities=[
            {"id": str(e["id"]), "canonical_name": e["canonical_name"], "entity_type": e["entity_type"]}
            for e in decision.matched_entities
        ],
        prompt_version=settings.prompt_version,
        model_name=model_name,
        token_usage=token_usage,
        latency_ms=latency_ms,
    )

    try:
        await store.save_query_trace(
            {
                "trace_id": response.trace_id,
                "request_id": req.request_id,
                "workspace_id": req.workspace_id,
                "case_id": req.case_id,
                "query_text": req.query,
                "tier": response.tier,
                "escalated_from_tier": response.escalated_from_tier,
                "steps": response.steps,
                "citations_valid": response.citations_valid,
                "verification_verdict": response.verification_verdict,
                "prompt_version": response.prompt_version,
                "model_name": response.model_name,
                "token_usage": response.token_usage.model_dump(),
                "latency_ms": response.latency_ms,
                "status": response.status,
                "error_code": None if response.status == "completed" else response.status,
            }
        )
    except Exception:
        pass

    return response


async def stream_query_sse(store: Any, req: InternalQueryRequest) -> AsyncIterator[str]:
    """Emit typed SSE frames strictly matching contracts/sse-events.schema.json."""
    with ai_overrides_scope(req.ai_overrides):
        yield format_sse(
            "status",
            {"phase": "routing", "message": "Analyzing query complexity and temporal constraints", "step": 0},
        )

        response = await execute_query(store, req)

        for step in response.steps:
            phase = step.get("phase")
            if phase in {"retrieving", "graph_hop", "verifying"}:
                yield format_sse(
                    "status",
                    {
                        "phase": phase,
                        "message": str(step.get("message") or phase),
                        "step": min(5, max(0, int(step.get("step", 0)))),
                        "tier": response.tier,
                        "elapsed_ms": float(step.get("elapsed_ms", 0.0)),
                    },
                )

        for warning in response.warnings:
            yield format_sse("warning", warning.model_dump(exclude_none=True))

        # Stream answer in clean word-chunk deltas
        words = response.answer.split(" ")
        chunk_size = 6
        for i in range(0, len(words), chunk_size):
            piece = " ".join(words[i : i + chunk_size])
            if i + chunk_size < len(words):
                piece += " "
            yield format_sse("token", {"delta": piece})

        for cite in response.citations:
            yield format_sse("citation", cite.model_dump(mode="json", exclude_none=True))

        yield format_sse(
            "done",
            {
                "status": response.status,
                "trace_id": str(response.trace_id),
                "latency_ms": response.latency_ms,
                "tier": response.tier,
                "escalated_from_tier": response.escalated_from_tier,
                "citations_valid": response.citations_valid,
                "verification_verdict": response.verification_verdict,
                "answer": response.answer,
                "token_usage": response.token_usage.model_dump(),
            },
        )
