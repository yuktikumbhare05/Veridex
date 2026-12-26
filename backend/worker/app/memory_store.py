"""In-memory store implementing the PostgresStore contract for offline tests & local smoke runs.

Enabled ONLY when WORKER_STORAGE_MODE=memory (production defaults to WORKER_STORAGE_MODE=postgres).
Implements the exact same invariants:
- Unique (document_id, chunk_index, content_hash)
- is_active zombie filtering & soft delete
- Bi-temporal valid_from / invalid_at filtering
- Cycle-safe traversal (depth <= 3, fan_out <= 10)
- Hybrid RRF (k=60) lexical + cosine search with +/-1 neighbor expansion
- Extraction cache keyed by (content_hash, model_version)
"""

from __future__ import annotations

import math
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from typing import Any
from uuid import UUID, uuid4

from app.config import settings
from app.llm.embeddings import cosine_similarity

_WORD_RE = re.compile(r"[a-z0-9_.\-#]+")


def _ensure_utc(dt: datetime | None) -> datetime:
    if dt is None:
        return datetime.now(timezone.utc)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _trgm_similarity(a: str, b: str) -> float:
    al, bl = a.lower().strip(), b.lower().strip()
    if al == bl:
        return 1.0
    if not al or not bl:
        return 0.0
    def _grams(s: str) -> set[str]:
        padded = f"  {s} "
        return {padded[i : i + 3] for i in range(max(1, len(padded) - 2))}
    ga, gb = _grams(al), _grams(bl)
    jaccard = len(ga & gb) / max(1, len(ga | gb))
    seq = SequenceMatcher(None, al, bl).ratio()
    return max(jaccard, seq)


class MemoryStore:
    """Thread/async-safe in-memory equivalent of the 14-table Veridex PostgreSQL schema."""

    def __init__(self) -> None:
        self.documents: dict[str, dict[str, Any]] = {}
        self.chunks: dict[str, dict[str, Any]] = {}
        self.chunk_unique: set[tuple[str, int, str]] = set()
        self.entities: dict[str, dict[str, Any]] = {}
        self.entity_merges: list[dict[str, Any]] = []
        self.edges: dict[str, dict[str, Any]] = {}
        self.ingestion_jobs: dict[str, dict[str, Any]] = {}
        self.extraction_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self.query_traces: dict[str, dict[str, Any]] = {}
        self.evaluation_runs: dict[str, dict[str, Any]] = {}

    async def connect(self) -> None:
        return None

    async def close(self) -> None:
        return None

    async def health_check(self) -> tuple[bool, int]:
        depth = sum(
            1 for j in self.ingestion_jobs.values() if j["status"] in {"PENDING", "PROCESSING"}
        )
        return True, depth

    async def get_job(self, job_id: str | UUID) -> dict[str, Any] | None:
        job = self.ingestion_jobs.get(str(job_id))
        if not job:
            return None
        doc = self.documents.get(job["document_id"], {})
        return {
            **job,
            "source_uri": doc.get("source_uri"),
            "title": doc.get("title"),
            "content_hash": doc.get("content_hash"),
            "version": doc.get("version", 1),
            "access_scope": doc.get("access_scope", "internal"),
            "event_timestamp": doc.get("event_timestamp"),
            "metadata_json": doc.get("metadata_json", {}),
        }

    async def ensure_document_and_job(
        self,
        *,
        job_id: str | UUID,
        workspace_id: str | UUID,
        document_id: str | UUID,
        source_uri: str,
        title: str | None,
        content_type: str,
        content_hash: str,
        access_scope: str,
        event_timestamp: datetime | None,
        metadata: dict[str, Any],
    ) -> dict[str, Any]:
        doc_id = str(document_id)
        ws_id = str(workspace_id)
        j_id = str(job_id)

        if doc_id not in self.documents:
            # Deactivate prior version chunks for same (workspace_id, source_uri) if content differs
            prior_versions = [
                d for d in self.documents.values() if d["workspace_id"] == ws_id and d["source_uri"] == source_uri
            ]
            max_ver = max((d["version"] for d in prior_versions), default=0)
            if prior_versions:
                for ch in self.chunks.values():
                    if ch["workspace_id"] == ws_id and any(d["id"] == ch["document_id"] for d in prior_versions):
                        ch["is_active"] = False
            self.documents[doc_id] = {
                "id": doc_id,
                "workspace_id": ws_id,
                "source_uri": source_uri,
                "title": title,
                "content_type": content_type,
                "version": max_ver + 1,
                "content_hash": content_hash,
                "event_timestamp": _ensure_utc(event_timestamp) if event_timestamp else None,
                "access_scope": access_scope,
                "status": "PENDING",
                "metadata_json": {**metadata, "content_type": content_type},
            }

        if j_id not in self.ingestion_jobs:
            self.ingestion_jobs[j_id] = {
                "job_id": j_id,
                "workspace_id": ws_id,
                "document_id": doc_id,
                "status": "PENDING",
                "stage": "PENDING",
                "attempts": 0,
                "max_attempts": settings.max_attempts,
                "error_code": None,
                "last_error": None,
                "locked_at": None,
                "started_at": None,
                "completed_at": None,
                "created_at": datetime.now(timezone.utc),
                "updated_at": datetime.now(timezone.utc),
            }
        return dict(self.ingestion_jobs[j_id])

    async def claim_next_pending_job(self) -> dict[str, Any] | None:
        pending = [
            j
            for j in self.ingestion_jobs.values()
            if j["status"] == "PENDING" and j["locked_at"] is None
        ]
        if not pending:
            return None
        pending.sort(key=lambda x: x["created_at"])
        job = pending[0]
        now = datetime.now(timezone.utc)
        job["status"] = "PROCESSING"
        job["locked_at"] = now
        job["started_at"] = job["started_at"] or now
        job["updated_at"] = now
        return await self.get_job(job["job_id"])

    async def mark_job_stage(
        self,
        job_id: str | UUID,
        *,
        stage: str,
        status: str = "PROCESSING",
        error_code: str | None = None,
        last_error: str | None = None,
        release_lock: bool = False,
        completed: bool = False,
        increment_attempt: bool = False,
    ) -> None:
        job = self.ingestion_jobs.get(str(job_id))
        if not job:
            return
        job["stage"] = stage
        job["status"] = status
        if increment_attempt:
            job["attempts"] += 1
        job["error_code"] = error_code
        job["last_error"] = last_error
        if release_lock:
            job["locked_at"] = None
        if completed:
            job["completed_at"] = datetime.now(timezone.utc)
        job["updated_at"] = datetime.now(timezone.utc)

    async def set_document_status(self, document_id: str | UUID, status: str) -> None:
        doc = self.documents.get(str(document_id))
        if doc:
            doc["status"] = status

    async def sweep_stale_jobs(self, *, stale_seconds: int = 120) -> list[dict[str, Any]]:
        cutoff = datetime.now(timezone.utc) - timedelta(seconds=stale_seconds)
        released: list[dict[str, Any]] = []
        for job in self.ingestion_jobs.values():
            if job["status"] == "PROCESSING" and job["locked_at"] is not None and job["locked_at"] < cutoff:
                job["status"] = "PENDING"
                job["locked_at"] = None
                job["updated_at"] = datetime.now(timezone.utc)
                released.append(dict(job))
        return released

    async def soft_delete_document(self, workspace_id: str | UUID, document_id: str | UUID) -> int:
        doc = self.documents.get(str(document_id))
        if not doc or doc["workspace_id"] != str(workspace_id):
            return 0
        doc["status"] = "DELETED"
        count = 0
        for ch in self.chunks.values():
            if ch["document_id"] == str(document_id) and ch["is_active"]:
                ch["is_active"] = False
                count += 1
        return count

    async def upsert_chunks(
        self,
        *,
        workspace_id: str | UUID,
        document_id: str | UUID,
        chunks: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        stored: list[dict[str, Any]] = []
        doc_id = str(document_id)
        ws_id = str(workspace_id)
        for ch in chunks:
            key = (doc_id, int(ch["chunk_index"]), ch["content_hash"])
            if key in self.chunk_unique:
                existing = next(
                    c for c in self.chunks.values()
                    if c["document_id"] == doc_id and c["chunk_index"] == key[1] and c["content_hash"] == key[2]
                )
                stored.append(dict(existing))
                continue
            cid = str(ch.get("id") or uuid4())
            rec = {
                "id": cid,
                "workspace_id": ws_id,
                "document_id": doc_id,
                "chunk_index": int(ch["chunk_index"]),
                "content": ch["content"],
                "content_hash": ch["content_hash"],
                "token_count": int(ch.get("token_count") or 0),
                "is_active": True,
                "embedding": ch.get("embedding"),
                "metadata_json": dict(ch.get("metadata") or {}),
            }
            self.chunks[cid] = rec
            self.chunk_unique.add(key)
            stored.append(dict(rec))
        return stored

    async def get_document_chunks(self, document_id: str | UUID) -> list[dict[str, Any]]:
        items = [
            {**c, "has_embedding": c.get("embedding") is not None}
            for c in self.chunks.values()
            if c["document_id"] == str(document_id) and c["is_active"]
        ]
        items.sort(key=lambda c: c["chunk_index"])
        return items

    async def update_chunk_embedding(self, chunk_id: str | UUID, embedding: list[float]) -> None:
        ch = self.chunks.get(str(chunk_id))
        if ch:
            ch["embedding"] = embedding

    async def get_extraction_cache(self, content_hash: str, model_version: str) -> dict[str, Any] | None:
        entry = self.extraction_cache.get((content_hash, model_version))
        if not entry:
            return None
        entry["hit_count"] += 1
        entry["last_hit_at"] = datetime.now(timezone.utc)
        return dict(entry["payload_json"])

    async def set_extraction_cache(
        self,
        content_hash: str,
        model_version: str,
        payload: dict[str, Any],
        token_savings_estimate: int = 0,
    ) -> None:
        self.extraction_cache[(content_hash, model_version)] = {
            "payload_json": dict(payload),
            "token_savings_estimate": max(0, int(token_savings_estimate)),
            "hit_count": 0,
            "created_at": datetime.now(timezone.utc),
            "last_hit_at": None,
        }

    async def list_entities(self, workspace_id: str | UUID) -> list[dict[str, Any]]:
        return [dict(e) for e in self.entities.values() if e["workspace_id"] == str(workspace_id)]

    async def find_fuzzy_entity_candidates(
        self,
        workspace_id: str | UUID,
        name: str,
        name_embedding: list[float] | None,
        *,
        limit: int = 5,
    ) -> list[dict[str, Any]]:
        candidates: list[dict[str, Any]] = []
        for ent in self.entities.values():
            if ent["workspace_id"] != str(workspace_id):
                continue
            trgm = _trgm_similarity(ent["canonical_name"], name)
            for alias in ent.get("aliases_json") or []:
                trgm = max(trgm, _trgm_similarity(alias, name))
            cos = cosine_similarity(ent.get("name_embedding"), name_embedding) if name_embedding else 0.0
            candidates.append(
                {
                    "id": ent["id"],
                    "canonical_name": ent["canonical_name"],
                    "entity_type": ent["entity_type"],
                    "aliases_json": list(ent.get("aliases_json") or []),
                    "trgm_score": trgm,
                    "cosine_score": cos,
                }
            )
        candidates.sort(key=lambda c: max(c["trgm_score"], c["cosine_score"]), reverse=True)
        return candidates[:limit]

    async def upsert_entity(
        self,
        *,
        workspace_id: str | UUID,
        canonical_name: str,
        entity_type: str,
        aliases: list[str],
        description: str | None,
        name_embedding: list[float] | None,
    ) -> dict[str, Any]:
        eid = str(uuid4())
        rec = {
            "id": eid,
            "workspace_id": str(workspace_id),
            "canonical_name": canonical_name,
            "entity_type": entity_type,
            "aliases_json": list(aliases),
            "description": description,
            "name_embedding": name_embedding,
        }
        self.entities[eid] = rec
        return dict(rec)

    async def add_entity_alias(self, entity_id: str | UUID, alias: str) -> None:
        ent = self.entities.get(str(entity_id))
        if not ent:
            return
        aliases = ent.setdefault("aliases_json", [])
        if alias.lower() not in {a.lower() for a in aliases}:
            aliases.append(alias)

    async def record_entity_merge(
        self,
        *,
        workspace_id: str | UUID,
        merged_alias: str,
        target_entity_id: str | UUID,
        similarity_score: float,
        match_method: str,
        merged_by: str = "system",
    ) -> None:
        self.entity_merges.append(
            {
                "id": str(uuid4()),
                "workspace_id": str(workspace_id),
                "merged_alias": merged_alias,
                "target_entity_id": str(target_entity_id),
                "similarity_score": max(0.0, min(1.0, float(similarity_score))),
                "match_method": match_method,
                "merged_by": merged_by,
                "created_at": datetime.now(timezone.utc),
            }
        )

    async def get_edges_for_pair(
        self,
        *,
        workspace_id: str | UUID,
        source_entity_id: str | UUID,
        relation_type: str,
    ) -> list[dict[str, Any]]:
        rows = [
            dict(e)
            for e in self.edges.values()
            if e["workspace_id"] == str(workspace_id)
            and e["source_entity_id"] == str(source_entity_id)
            and e["relation_type"] == relation_type
            and e.get("expired_at") is None
        ]
        rows.sort(key=lambda e: (_ensure_utc(e["valid_from"]), e["id"]))
        return rows

    async def insert_edge(self, edge: dict[str, Any]) -> dict[str, Any]:
        vf = _ensure_utc(edge["valid_from"])
        ev = str(edge["evidence_chunk_id"]) if edge.get("evidence_chunk_id") else None
        for existing in self.edges.values():
            if (
                existing["workspace_id"] == str(edge["workspace_id"])
                and existing["source_entity_id"] == str(edge["source_entity_id"])
                and existing["target_entity_id"] == str(edge["target_entity_id"])
                and existing["relation_type"] == edge["relation_type"]
                and _ensure_utc(existing["valid_from"]) == vf
                and existing.get("evidence_chunk_id") == ev
            ):
                return dict(existing)

        eid = str(uuid4())
        rec = {
            "id": eid,
            "workspace_id": str(edge["workspace_id"]),
            "source_entity_id": str(edge["source_entity_id"]),
            "target_entity_id": str(edge["target_entity_id"]),
            "relation_type": edge["relation_type"],
            "cardinality": edge["cardinality"],
            "valid_from": vf,
            "invalid_at": _ensure_utc(edge["invalid_at"]) if edge.get("invalid_at") else None,
            "recorded_at": datetime.now(timezone.utc),
            "expired_at": None,
            "temporal_confidence": edge["temporal_confidence"],
            "evidence_chunk_id": ev,
            "source_kind": edge.get("source_kind", "DOCUMENT_CHUNK"),
            "confidence": float(edge.get("confidence", 0.9)),
            "verified_by_human": False,
            "rationale": edge.get("rationale"),
            "superseded_edge_id": str(edge["superseded_edge_id"]) if edge.get("superseded_edge_id") else None,
        }
        self.edges[eid] = rec
        return dict(rec)

    async def update_edge_invalid_at(self, edge_id: str | UUID, invalid_at: datetime) -> None:
        edge = self.edges.get(str(edge_id))
        if edge:
            edge["invalid_at"] = _ensure_utc(invalid_at)

    async def hybrid_search(
        self,
        *,
        workspace_id: str | UUID,
        query_text: str,
        query_embedding: list[float] | None,
        allowed_scopes: list[str],
        limit: int = 10,
    ) -> list[dict[str, Any]]:
        ws_id = str(workspace_id)
        scopes = set(allowed_scopes or [])
        q_tokens = [t for t in _WORD_RE.findall((query_text or "").lower()) if len(t) > 1]
        stopwords = {"the", "and", "for", "what", "when", "where", "which", "who", "how", "why", "did", "was", "are", "with", "from", "that", "this", "its", "does", "into", "after", "before"}
        q_terms = [t for t in q_tokens if t not in stopwords] or q_tokens

        eligible: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for ch in self.chunks.values():
            if ch["workspace_id"] != ws_id or not ch["is_active"]:
                continue
            doc = self.documents.get(ch["document_id"])
            if not doc or doc["status"] != "READY" or doc["access_scope"] not in scopes:
                continue
            eligible.append((ch, doc))

        if not eligible:
            return []

        lex_scored: list[tuple[float, dict[str, Any], dict[str, Any]]] = []
        vec_scored: list[tuple[float, dict[str, Any], dict[str, Any]]] = []
        for ch, doc in eligible:
            content_low = ch["content"].lower()
            if q_terms:
                matches = sum(1 for t in q_terms if t in content_low)
                if matches > 0:
                    tf = sum(content_low.count(t) for t in q_terms)
                    score = (matches / len(q_terms)) + 0.05 * math.log1p(tf)
                    lex_scored.append((score, ch, doc))
            if query_embedding and ch.get("embedding"):
                sim = cosine_similarity(query_embedding, ch["embedding"])
                vec_scored.append((sim, ch, doc))

        lex_scored.sort(key=lambda x: (-x[0], x[1]["chunk_index"], x[1]["id"]))
        vec_scored.sort(key=lambda x: (-x[0], x[1]["chunk_index"], x[1]["id"]))

        rrf_k = settings.rrf_k
        fused: dict[str, dict[str, Any]] = {}
        for rank, (score, ch, doc) in enumerate(lex_scored[: limit * 4], start=1):
            entry = fused.setdefault(
                ch["id"],
                {"ch": ch, "doc": doc, "lex_rank": None, "vec_rank": None, "lex_score": 0.0, "vec_sim": 0.0, "rrf": 0.0},
            )
            entry["lex_rank"] = rank
            entry["lex_score"] = score
            entry["rrf"] += 1.0 / (rrf_k + rank)

        for rank, (sim, ch, doc) in enumerate(vec_scored[: limit * 4], start=1):
            entry = fused.setdefault(
                ch["id"],
                {"ch": ch, "doc": doc, "lex_rank": None, "vec_rank": None, "lex_score": 0.0, "vec_sim": 0.0, "rrf": 0.0},
            )
            entry["vec_rank"] = rank
            entry["vec_sim"] = sim
            entry["rrf"] += 1.0 / (rrf_k + rank)

        ranked = sorted(
            fused.values(),
            key=lambda e: (-e["rrf"], -e["lex_score"], -e["vec_sim"], e["ch"]["chunk_index"]),
        )[: min(max(1, limit), 50)]

        # Index active chunks by (doc_id, chunk_index) for +/-1 neighbor expansion
        by_doc_idx: dict[tuple[str, int], dict[str, Any]] = {
            (ch["document_id"], ch["chunk_index"]): ch for ch, _ in eligible
        }

        results: list[dict[str, Any]] = []
        for e in ranked:
            ch = e["ch"]
            doc = e["doc"]
            prev_c = by_doc_idx.get((ch["document_id"], ch["chunk_index"] - 1))
            next_c = by_doc_idx.get((ch["document_id"], ch["chunk_index"] + 1))
            results.append(
                {
                    "chunk_id": ch["id"],
                    "document_id": ch["document_id"],
                    "source_uri": doc["source_uri"],
                    "title": doc.get("title") or doc["source_uri"],
                    "access_scope": doc["access_scope"],
                    "chunk_index": ch["chunk_index"],
                    "content": ch["content"],
                    "metadata_json": ch.get("metadata_json") or {},
                    "lexical_rank": e["lex_rank"],
                    "vector_rank": e["vec_rank"],
                    "lexical_score": e["lex_score"],
                    "vector_similarity": e["vec_sim"],
                    "rrf_score": e["rrf"],
                    "prev_chunk_id": prev_c["id"] if prev_c else None,
                    "prev_content": prev_c["content"] if prev_c else None,
                    "next_chunk_id": next_c["id"] if next_c else None,
                    "next_content": next_c["content"] if next_c else None,
                }
            )
        return results

    async def traverse_graph(
        self,
        *,
        workspace_id: str | UUID,
        start_entity_id: str | UUID,
        as_of: datetime | None = None,
        max_depth: int = 3,
        fan_out: int = 10,
    ) -> list[dict[str, Any]]:
        ws_id = str(workspace_id)
        start_id = str(start_entity_id)
        ts = _ensure_utc(as_of)
        depth_cap = min(max(1, max_depth), settings.max_graph_depth)
        fan_cap = min(max(1, fan_out), settings.max_graph_fan_out)

        outgoing: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for edge in self.edges.values():
            if edge["workspace_id"] != ws_id:
                continue
            vf = _ensure_utc(edge["valid_from"])
            inv = _ensure_utc(edge["invalid_at"]) if edge.get("invalid_at") else None
            exp = _ensure_utc(edge["expired_at"]) if edge.get("expired_at") else None
            if vf <= ts and (inv is None or inv > ts) and (exp is None or exp > ts):
                outgoing[edge["source_entity_id"]].append(edge)

        for src in outgoing:
            outgoing[src].sort(key=lambda e: (-e["confidence"], -_ensure_utc(e["valid_from"]).timestamp(), e["id"]))
            outgoing[src] = outgoing[src][:fan_cap]

        results: list[dict[str, Any]] = []
        queue: list[tuple[int, str, list[str]]] = [(0, start_id, [start_id])]
        while queue:
            cur_depth, cur_id, path = queue.pop(0)
            if cur_depth >= depth_cap:
                continue
            for edge in outgoing.get(cur_id, []):
                tgt_id = edge["target_entity_id"]
                if tgt_id in path:
                    continue
                se = self.entities.get(edge["source_entity_id"], {})
                te = self.entities.get(tgt_id, {})
                new_path = path + [tgt_id]
                results.append(
                    {
                        "depth": cur_depth + 1,
                        "edge_id": edge["id"],
                        "source_entity_id": edge["source_entity_id"],
                        "source_entity_name": se.get("canonical_name", edge["source_entity_id"]),
                        "source_entity_type": se.get("entity_type", "service"),
                        "target_entity_id": tgt_id,
                        "target_entity_name": te.get("canonical_name", tgt_id),
                        "target_entity_type": te.get("entity_type", "service"),
                        "relation_type": edge["relation_type"],
                        "cardinality": edge["cardinality"],
                        "valid_from": edge["valid_from"],
                        "invalid_at": edge["invalid_at"],
                        "temporal_confidence": edge["temporal_confidence"],
                        "source_kind": edge["source_kind"],
                        "evidence_chunk_id": edge["evidence_chunk_id"],
                        "confidence": edge["confidence"],
                        "verified_by_human": edge["verified_by_human"],
                        "visited_path": new_path,
                    }
                )
                queue.append((cur_depth + 1, tgt_id, new_path))
        results.sort(key=lambda r: (r["depth"], -r["confidence"], r["edge_id"]))
        return results

    async def get_conflicts(
        self,
        *,
        workspace_id: str | UUID,
        as_of: datetime | None = None,
    ) -> list[dict[str, Any]]:
        ws_id = str(workspace_id)
        ts = _ensure_utc(as_of)
        active = [
            e
            for e in self.edges.values()
            if e["workspace_id"] == ws_id
            and _ensure_utc(e["valid_from"]) <= ts
            and (e.get("invalid_at") is None or _ensure_utc(e["invalid_at"]) > ts)
            and (e.get("expired_at") is None or _ensure_utc(e["expired_at"]) > ts)
        ]
        conflicts: list[dict[str, Any]] = []
        singles = [e for e in active if e["cardinality"] == "SINGLE"]
        for i in range(len(singles)):
            for j in range(i + 1, len(singles)):
                a, b = singles[i], singles[j]
                if (
                    a["source_entity_id"] == b["source_entity_id"]
                    and a["relation_type"] == b["relation_type"]
                    and a["target_entity_id"] != b["target_entity_id"]
                ):
                    conflicts.append(
                        {
                            "conflict_kind": "SINGLE_CARDINALITY_CONFLICT",
                            "relation_type": a["relation_type"],
                            "source_entity_id": a["source_entity_id"],
                            "source_entity_name": self.entities.get(a["source_entity_id"], {}).get("canonical_name", ""),
                            "edge_a_id": a["id"],
                            "edge_b_id": b["id"],
                            "edge_a_target": self.entities.get(a["target_entity_id"], {}).get("canonical_name", ""),
                            "edge_b_target": self.entities.get(b["target_entity_id"], {}).get("canonical_name", ""),
                        }
                    )
        return conflicts

    async def save_query_trace(self, trace: dict[str, Any]) -> None:
        self.query_traces[str(trace["trace_id"])] = dict(trace)

    async def create_eval_run(
        self,
        *,
        run_id: str | UUID,
        workspace_id: str | UUID,
        dataset_name: str,
        status: str = "RUNNING",
    ) -> None:
        self.evaluation_runs[str(run_id)] = {
            "id": str(run_id),
            "workspace_id": str(workspace_id),
            "dataset_name": dataset_name,
            "status": status,
            "metrics_json": None,
            "error_code": None,
            "created_at": datetime.now(timezone.utc),
            "completed_at": None,
        }

    async def complete_eval_run(
        self,
        *,
        run_id: str | UUID,
        status: str,
        metrics: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        run = self.evaluation_runs.get(str(run_id))
        if run:
            run["status"] = status
            run["metrics_json"] = metrics
            run["error_code"] = error_code
            run["completed_at"] = datetime.now(timezone.utc)
