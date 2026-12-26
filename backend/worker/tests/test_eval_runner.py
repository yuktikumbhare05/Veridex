"""Tests the Golden Evaluation Runner over all 44 questions against sample_corpus."""

from __future__ import annotations

from app.evals.runner import load_dataset, run_evaluation, seed_memory_corpus
from app.memory_store import MemoryStore
from tests.conftest import WS_ID


async def test_golden_datasets_count_in_prd_range():
    all_q = load_dataset("all")
    assert 30 <= len(all_q) <= 50
    assert len(all_q) == 44


async def test_eval_runner_meets_citation_validity_and_abstention_slas(store: MemoryStore):
    seeded = await seed_memory_corpus(store, WS_ID)
    assert seeded >= 20

    res = await run_evaluation(store, workspace_id=WS_ID, dataset_name="all")
    assert res["status"] == "COMPLETED"
    m = res["metrics"]
    assert m["total_cases"] == 44
    assert m["citation_validity"] >= 0.98
    assert m["citation_sla_met"] is True
    assert m["abstention_accuracy"] == 1.0
    assert m["forbidden_claim_violations"] == 0
    assert m["tier_0_1_p95_ms"] < 1500
    assert m["tier_2_p95_ms"] < 8000
