# Veridex FastAPI AI Worker (Member 2)

Python 3.11+ FastAPI AI Worker implementing the frozen `contracts/internal-api.yaml` v3.1 contract, ChronoMesh PRD v2.3 Member 2 subsystems, and all 7 CI Red-Line tests.

## Subsystems Implemented

- **Hygiene & Durable Ingestion (`app/ingestion/`)**
  - `signal_triage.py` — Noise gate (drops `LGTM`/acks, `<20` char bot pings, JSON bot-spam payloads, collapses repeated timestamped log lines to `[repeated Nx]`).
  - `secret_scrubber.py` — Regex + Shannon entropy scrubber masking AWS keys, OpenAI/Groq/Gemini/GitHub/Slack tokens, JWTs, DB URIs, PEM keys, and high-entropy secrets to `[REDACTED_SECRET]`.
  - `chunker.py` — Structure-aware contextual chunking (`500` tokens, `50` overlap, max `300` chunks/doc) + UTC relative-date anchoring (`yesterday`, `last Monday`, etc.).
  - `pipeline.py` — Crash-proof checkpoint state machine (`PENDING -> PARSED -> CHUNKED -> EMBEDDED -> GRAPH_EXTRACTED -> READY | DEAD_LETTER`) + startup stale-lock sweeper.
- **Bi-Temporal Graph (`app/graph/`)**
  - `extraction.py` — Pydantic-validated entity/edge extraction (closed enums & cardinality rules) + single gleaning pass + content-addressed `extraction_cache`.
  - `canonicalization.py` — 3-stage entity canonicalization (exact → `pg_trgm >= 0.85` / cosine `>= 0.90` → borderline LLM `0.75–0.90`) with reversible `entity_merges` audit trail.
  - `temporal.py` — Event-time (`valid_from`) cardinality-aware supersession (`SINGLE` vs `MULTI` vs `OVERRIDE`); out-of-order uploads never overwrite newer truth.
- **Adaptive Query, Agent, Verifier & Circuit Breaker (`app/query/`, `app/llm/`)**
  - `router.py` — Anti-shortcut 3-tier router (`as_of`, causal keywords, 2+ entities → `TIER_2_AGENTIC`) + mid-flight auto-escalation.
  - `reranker.py` — Lightweight lexical/coverage/diversity reranker for Tier 1.
  - `prompts.py` — Random per-request XML evidence delimiters (`<evidence_block_XXXX>`) for prompt-injection isolation.
  - `agent.py` — Bounded Tier 2 hypothesis loop (`MAX_STEPS=5`, `20s` timeout, token budget, cycle-safe traversal `depth<=3`, `fan_out<=10`).
  - `verifier.py` — 2-Layer Citation Auditor (Layer 1 retrieved-set ID check + Layer 2 batch entailment critic + strict `insufficient_evidence` abstention).
  - `circuit_breaker.py` — 3-level LLM failover (`Retry w/ backoff+jitter -> Gemini -> Groq/Ollama -> Degraded Raw-Search`).
- **Golden Evaluations (`app/evals/runner.py`)**
  - Automated CLI & API runner over **44 golden questions** (`evals/datasets/direct_and_synthesis.json` + `evals/datasets/multi_hop_temporal_traps.json`).

## Local Setup

```bash
cd backend/worker
python -m venv .venv
source .venv/bin/activate  # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

## Offline Smoke / Eval Run (No Postgres Required)

```bash
WORKER_STORAGE_MODE=memory uvicorn app.main:app --host 0.0.0.0 --port 8000
python -m app.evals.runner --memory --dataset all
```

## Run Tests (Includes All 7 CI Red-Line Tests)

```bash
pytest -v
```
