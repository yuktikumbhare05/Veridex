"""Automated Golden Evaluation Runner & CLI (PRD v2.3 Section 5.5 & 10).

Loads datasets from `evals/datasets/*.json` (44 total questions across
`direct_and_synthesis` and `multi_hop_temporal_traps`), executes each question
through `execute_query`, computes metrics (citation validity >= 98% SLA,
source-URI hit rate, abstention accuracy, forbidden-claim rate, tier accuracy,
warm p95 latency), and persists results into `evaluation_runs`.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from app.config import EVALS_DIR, REPO_ROOT, settings
from app.ingestion.pipeline import IngestionPipeline
from app.memory_store import MemoryStore
from app.query.service import execute_query
from app.schemas import InternalQueryRequest, QueryTier


def load_dataset(dataset_name: str, *, evals_dir: Path | None = None) -> list[dict[str, Any]]:
    base = evals_dir or EVALS_DIR
    if dataset_name == "all":
        questions: list[dict[str, Any]] = []
        for path in sorted(base.glob("*.json")):
            data = json.loads(path.read_text(encoding="utf-8"))
            questions.extend(data.get("questions", []))
        return questions

    path = base / f"{dataset_name}.json"
    if not path.is_file():
        raise FileNotFoundError(f"Evaluation dataset not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    return list(data.get("questions", []))


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 2)


def _has_forbidden_claim(answer_low: str, claim: str) -> bool:
    """Detect forbidden claim while ignoring explicit negations (e.g., 'zero ledger records were duplicated')."""
    needle = claim.lower().strip()
    if not needle:
        return False
    negation_re = re.compile(r"\b(?:zero|no|not|never|without|none)\s+(?:[\w\-]+\s+){0,2}$")
    start = 0
    while True:
        idx = answer_low.find(needle, start)
        if idx == -1:
            return False
        prefix = answer_low[max(0, idx - 32) : idx]
        if not negation_re.search(prefix):
            return True
        start = idx + len(needle)


def _source_uri_match(expected_uri: str, returned_uris: set[str]) -> bool:
    exp = expected_uri.strip().lower()
    exp_tail = exp.rsplit("/", 1)[-1]
    for ret in returned_uris:
        r = ret.strip().lower()
        if r == exp or r.endswith(exp) or exp.endswith(r) or r.endswith(exp_tail):
            return True
    return False


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    s = raw.replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


async def run_evaluation(
    store: Any,
    *,
    workspace_id: str | UUID,
    dataset_name: str = "all",
    limit: int | None = None,
    tier_override: QueryTier | None = None,
    run_id: str | UUID | None = None,
    allowed_scopes: list[str] | None = None,
) -> dict[str, Any]:
    """Execute a golden evaluation dataset and persist metrics to `evaluation_runs`."""
    rid = str(run_id or uuid4())
    ws_id = UUID(str(workspace_id))
    scopes = allowed_scopes or ["public", "internal", "restricted"]

    await store.create_eval_run(run_id=rid, workspace_id=ws_id, dataset_name=dataset_name, status="RUNNING")

    try:
        questions = load_dataset(dataset_name)
        if limit is not None:
            questions = questions[: max(1, limit)]

        cases_out: list[dict[str, Any]] = []
        latencies_t01: list[float] = []
        latencies_t2: list[float] = []
        citations_valid_count = 0
        abstention_expected = 0
        abstention_passed = 0
        source_hits = 0
        source_expected_total = 0
        forbidden_violations = 0
        tier_matches = 0
        passed_count = 0

        for item in questions:
            req = InternalQueryRequest(
                trace_id=uuid4(),
                workspace_id=ws_id,
                allowed_scopes=scopes,  # type: ignore[arg-type]
                query=item["query"],
                as_of=_parse_iso(item.get("as_of")),
                tier_override=tier_override,
            )
            res = await execute_query(store, req)
            if res.citations_valid:
                citations_valid_count += 1

            if res.tier in {"TIER_0_DIRECT", "TIER_1_RERANKED"}:
                latencies_t01.append(res.latency_ms)
            else:
                latencies_t2.append(res.latency_ms)

            expected_status = item.get("expected_status", "completed")
            expected_sources = list(item.get("expected_source_uris") or [])
            returned_sources = {c.source_uri for c in res.citations if c.source_uri}
            answer_low = (res.answer or "").lower()

            # Check forbidden claims (negation-aware so "zero X" isn't flagged as claiming "X")
            violated = any(_has_forbidden_claim(answer_low, claim) for claim in (item.get("forbidden_claims") or []))
            if violated:
                forbidden_violations += 1

            # Check abstention accuracy
            if expected_status == "insufficient_evidence":
                abstention_expected += 1
                case_ok = res.status == "insufficient_evidence" and not violated
                if res.status == "insufficient_evidence":
                    abstention_passed += 1
            else:
                hits = sum(1 for uri in expected_sources if _source_uri_match(uri, returned_sources))
                source_hits += hits
                source_expected_total += len(expected_sources)
                case_ok = (res.status == expected_status) and res.citations_valid and not violated and (
                    not expected_sources or hits >= 1
                )

            if item.get("expected_tier") == res.tier:
                tier_matches += 1
            if case_ok:
                passed_count += 1

            cases_out.append(
                {
                    "id": item["id"],
                    "category": item.get("category"),
                    "expected_status": expected_status,
                    "actual_status": res.status,
                    "expected_tier": item.get("expected_tier"),
                    "actual_tier": res.tier,
                    "citations_valid": res.citations_valid,
                    "verification_verdict": res.verification_verdict,
                    "latency_ms": res.latency_ms,
                    "forbidden_violation": violated,
                    "passed": case_ok,
                    "trace_id": str(res.trace_id),
                }
            )

        total = len(questions)
        citation_validity = round(citations_valid_count / max(1, total), 4)
        source_recall = round(source_hits / max(1, source_expected_total), 4) if source_expected_total else 1.0
        abstention_accuracy = round(abstention_passed / max(1, abstention_expected), 4) if abstention_expected else 1.0
        pass_rate = round(passed_count / max(1, total), 4)
        tier_accuracy = round(tier_matches / max(1, total), 4)

        metrics = {
            "dataset_name": dataset_name,
            "total_cases": total,
            "passed_cases": passed_count,
            "failed_cases": total - passed_count,
            "pass_rate": pass_rate,
            "citation_validity": citation_validity,
            "citation_sla_met": citation_validity >= 0.98,
            "source_recall": source_recall,
            "abstention_accuracy": abstention_accuracy,
            "tier_accuracy": tier_accuracy,
            "forbidden_claim_violations": forbidden_violations,
            "tier_0_1_p95_ms": _percentile(latencies_t01, 95),
            "tier_2_p95_ms": _percentile(latencies_t2, 95),
            "cases": cases_out,
        }
        await store.complete_eval_run(run_id=rid, status="COMPLETED", metrics=metrics)
        return {"run_id": rid, "status": "COMPLETED", "metrics": metrics}

    except Exception as exc:
        await store.complete_eval_run(run_id=rid, status="FAILED", error_code=type(exc).__name__)
        raise


async def seed_memory_corpus(store: MemoryStore, workspace_id: str) -> int:
    """Ingest `database/seeds/sample_corpus/` into MemoryStore for standalone CLI evaluation."""
    corpus_dir = REPO_ROOT / "database" / "seeds" / "sample_corpus"
    pipeline = IngestionPipeline(store)
    count = 0
    for category in ("architecture", "changelogs", "incidents", "policies", "synthetic_traps"):
        sub = corpus_dir / category
        if not sub.is_dir():
            continue
        for fp in sorted(sub.iterdir()):
            if fp.suffix.lower() not in {".md", ".txt", ".json"}:
                continue
            text = fp.read_text(encoding="utf-8")
            doc_id = str(uuid4())
            job_id = str(uuid4())
            scope = "restricted" if category == "synthetic_traps" else "internal"
            import hashlib
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            await store.ensure_document_and_job(
                job_id=job_id,
                workspace_id=workspace_id,
                document_id=doc_id,
                source_uri=f"seed://sample_corpus/{category}/{fp.name}",
                title=fp.stem,
                content_type="application/json" if fp.suffix.lower() == ".json" else "text/markdown",
                content_hash=digest,
                access_scope=scope,
                event_timestamp=None,
                metadata={"category": category},
            )
            await pipeline.process_job(job_id, raw_content=text)
            count += 1
    return count


def main() -> int:
    parser = argparse.ArgumentParser(description="Veridex Golden Evaluation Runner (Member 2)")
    parser.add_argument("--dataset", default="all", help="Dataset name or 'all'")
    parser.add_argument("--limit", type=int, default=None, help="Max questions to run")
    parser.add_argument("--memory", action="store_true", help="Run offline against sample_corpus in MemoryStore")
    parser.add_argument("--workspace-id", default="11111111-1111-4111-8111-111111111101")
    args = parser.parse_args()

    async def _run() -> dict[str, Any]:
        if args.memory or settings.storage_mode == "memory":
            store = MemoryStore()
            ingested = await seed_memory_corpus(store, args.workspace_id)
            print(f"Seeded {ingested} corpus documents into MemoryStore.")
            return await run_evaluation(
                store,
                workspace_id=args.workspace_id,
                dataset_name=args.dataset,
                limit=args.limit,
            )
        from app.db import PostgresStore
        pg = PostgresStore()
        await pg.connect()
        try:
            return await run_evaluation(
                pg,
                workspace_id=args.workspace_id,
                dataset_name=args.dataset,
                limit=args.limit,
            )
        finally:
            await pg.close()

    result = asyncio.run(_run())
    m = result["metrics"]
    print(
        json.dumps(
            {
                "run_id": result["run_id"],
                "dataset_name": m["dataset_name"],
                "total_cases": m["total_cases"],
                "passed_cases": m["passed_cases"],
                "pass_rate": m["pass_rate"],
                "citation_validity": m["citation_validity"],
                "citation_sla_met": m["citation_sla_met"],
                "source_recall": m["source_recall"],
                "abstention_accuracy": m["abstention_accuracy"],
                "tier_accuracy": m["tier_accuracy"],
                "forbidden_claim_violations": m["forbidden_claim_violations"],
                "tier_0_1_p95_ms": m["tier_0_1_p95_ms"],
                "tier_2_p95_ms": m["tier_2_p95_ms"],
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
