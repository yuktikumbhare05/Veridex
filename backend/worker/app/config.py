"""Configuration loader for Veridex AI Worker, grounded in contracts/constants.json."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

try:
    from dotenv import load_dotenv

    load_dotenv(Path(__file__).resolve().parent.parent / ".env", override=False)
except ImportError:
    pass


def _find_repo_root() -> Path:
    here = Path(__file__).resolve()
    for candidate in (here.parent.parent, here.parent.parent.parent.parent, Path.cwd()):
        if (candidate / "contracts" / "constants.json").is_file():
            return candidate
    return here.parent.parent.parent.parent


REPO_ROOT: Path = _find_repo_root()
CONTRACTS_DIR: Path = REPO_ROOT / "contracts"
EVALS_DIR: Path = REPO_ROOT / "evals" / "datasets"


@lru_cache(maxsize=1)
def load_constants() -> dict[str, Any]:
    path = CONTRACTS_DIR / "constants.json"
    if path.is_file():
        return json.loads(path.read_text(encoding="utf-8"))
    return {}


def _bool_env(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int_env(name: str, default: int, *, min_value: int | None = None, max_value: int | None = None) -> int:
    raw = os.environ.get(name)
    try:
        value = int(raw.strip()) if raw is not None and raw.strip() != "" else default
    except ValueError:
        value = default
    if min_value is not None:
        value = max(min_value, value)
    if max_value is not None:
        value = min(max_value, value)
    return value


def _float_env(name: str, default: float, *, min_value: float | None = None) -> float:
    raw = os.environ.get(name)
    try:
        value = float(raw.strip()) if raw is not None and raw.strip() != "" else default
    except ValueError:
        value = default
    if min_value is not None:
        value = max(min_value, value)
    return value


@dataclass(frozen=True)
class WorkerSettings:
    env: str
    port: int
    internal_service_token: str
    storage_mode: str
    database_url: str
    db_ssl: bool
    db_pool_min: int
    db_pool_max: int
    db_statement_timeout_ms: int
    gemini_api_key: str
    gemini_model: str
    gemini_embedding_model: str
    groq_api_key: str
    groq_model: str
    ollama_base_url: str
    ollama_model: str
    ollama_embedding_model: str
    worker_timeout_ms: int
    llm_timeout_ms: int
    max_steps: int
    max_request_tokens: int
    max_graph_depth: int
    max_graph_fan_out: int
    chunk_size_tokens: int
    chunk_overlap_tokens: int
    max_chunks_per_document: int
    embedding_dimensions: int
    rrf_k: int
    pg_trgm_threshold: float
    cosine_threshold: float
    poll_enabled: bool
    poll_interval_seconds: float
    max_attempts: int
    stale_lock_seconds: int
    prompt_version: str = "v3.1.0"

    @property
    def has_primary_llm(self) -> bool:
        return bool(self.gemini_api_key.strip())

    @property
    def has_secondary_llm(self) -> bool:
        return bool(self.groq_api_key.strip())

    @property
    def has_ollama(self) -> bool:
        return bool(self.ollama_base_url.strip())

    @property
    def llm_mode_label(self) -> str:
        if self.has_primary_llm:
            return f"gemini:{self.gemini_model}"
        if self.has_secondary_llm:
            return f"groq:{self.groq_model}"
        if self.has_ollama:
            return f"ollama:{self.ollama_model}"
        return "offline-deterministic"

    @property
    def embedding_model_label(self) -> str:
        if self.has_primary_llm:
            return self.gemini_embedding_model
        if self.has_ollama:
            return self.ollama_embedding_model
        return "deterministic-hash-768"


def load_settings() -> WorkerSettings:
    constants = load_constants()
    chunking = constants.get("chunking", {})
    embeddings = constants.get("embeddings", {})
    retrieval = constants.get("retrieval", {})
    entity_res = constants.get("entity_resolution", {})
    graph_agent = constants.get("graph_and_agent", {})
    timeouts = constants.get("timeouts_ms", {})
    ingestion = constants.get("ingestion", {})

    storage_mode = os.environ.get("WORKER_STORAGE_MODE", "postgres").strip().lower()
    if storage_mode not in {"postgres", "memory"}:
        storage_mode = "postgres"

    return WorkerSettings(
        env=os.environ.get("WORKER_ENV", "development").strip().lower(),
        port=_int_env("WORKER_PORT", 8000, min_value=1, max_value=65535),
        internal_service_token=os.environ.get("INTERNAL_SERVICE_TOKEN", "dev-internal-service-token").strip(),
        storage_mode=storage_mode,
        database_url=os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/veridex").strip(),
        db_ssl=_bool_env("DB_SSL", False),
        db_pool_min=_int_env("DB_POOL_MIN", 1, min_value=1, max_value=5),
        db_pool_max=_int_env("DB_POOL_MAX", 5, min_value=1, max_value=5),
        db_statement_timeout_ms=_int_env(
            "DB_STATEMENT_TIMEOUT_MS", int(timeouts.get("db", 2500)), min_value=100, max_value=2500
        ),
        gemini_api_key=os.environ.get("GEMINI_API_KEY", "").strip(),
        gemini_model=os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip(),
        gemini_embedding_model=os.environ.get(
            "GEMINI_EMBEDDING_MODEL", str(embeddings.get("primary_model", "text-embedding-004"))
        ).strip(),
        groq_api_key=os.environ.get("GROQ_API_KEY", "").strip(),
        groq_model=os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile").strip(),
        ollama_base_url=os.environ.get("OLLAMA_BASE_URL", "").strip().rstrip("/"),
        ollama_model=os.environ.get("OLLAMA_MODEL", "llama3.1").strip(),
        ollama_embedding_model=os.environ.get(
            "OLLAMA_EMBEDDING_MODEL", str(embeddings.get("local_fallback_model", "nomic-embed-text"))
        ).strip(),
        worker_timeout_ms=_int_env(
            "WORKER_TIMEOUT_MS", int(timeouts.get("worker", 20000)), min_value=1000, max_value=20000
        ),
        llm_timeout_ms=_int_env(
            "LLM_TIMEOUT_MS", int(timeouts.get("llm", 10000)), min_value=500, max_value=10000
        ),
        max_steps=_int_env("MAX_STEPS", int(graph_agent.get("max_steps", 5)), min_value=1, max_value=5),
        max_request_tokens=_int_env("MAX_REQUEST_TOKENS", 16000, min_value=500, max_value=100000),
        max_graph_depth=_int_env("MAX_GRAPH_DEPTH", int(graph_agent.get("max_depth", 3)), min_value=1, max_value=3),
        max_graph_fan_out=_int_env(
            "MAX_GRAPH_FAN_OUT", int(graph_agent.get("max_fan_out", 10)), min_value=1, max_value=10
        ),
        chunk_size_tokens=int(chunking.get("chunk_size_tokens", 500)),
        chunk_overlap_tokens=int(chunking.get("chunk_overlap_tokens", 50)),
        max_chunks_per_document=int(chunking.get("max_chunks_per_document", 300)),
        embedding_dimensions=int(embeddings.get("dimensions", 768)),
        rrf_k=int(retrieval.get("rrf_k", 60)),
        pg_trgm_threshold=float(entity_res.get("pg_trgm_threshold", 0.85)),
        cosine_threshold=float(entity_res.get("cosine_threshold", 0.90)),
        poll_enabled=_bool_env("WORKER_POLL_ENABLED", True),
        poll_interval_seconds=_float_env("WORKER_POLL_INTERVAL_SECONDS", 2.0, min_value=0.1),
        max_attempts=_int_env("WORKER_MAX_ATTEMPTS", int(ingestion.get("max_attempts", 3)), min_value=1, max_value=10),
        stale_lock_seconds=_int_env("WORKER_STALE_LOCK_SECONDS", 120, min_value=5, max_value=3600),
    )


settings: WorkerSettings = load_settings()
