"""Strict Pydantic v2 schemas mirroring Veridex frozen contracts v3.1."""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_SAFE_MODEL_RE = re.compile(r"^[a-zA-Z0-9._:/-]+$")


class AIOverrides(BaseModel):
    """Per-request BYOK provider/key/model overrides sent by the Express Gateway."""

    model_config = ConfigDict(extra="forbid")

    llm_provider: Literal["auto", "gemini", "groq"] | None = None
    gemini_api_key: str | None = Field(default=None, max_length=512, repr=False)
    gemini_model: str | None = Field(default=None, max_length=120)
    groq_api_key: str | None = Field(default=None, max_length=512, repr=False)
    groq_model: str | None = Field(default=None, max_length=120)
    embedding_api_key: str | None = Field(default=None, max_length=512, repr=False)
    embedding_model: str | None = Field(default=None, max_length=120)

    @field_validator("gemini_model", "groq_model", "embedding_model")
    @classmethod
    def validate_model_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if ".." in cleaned or not _SAFE_MODEL_RE.fullmatch(cleaned):
            raise ValueError("Model name contains invalid characters.")
        return cleaned

    @field_validator("gemini_api_key", "groq_api_key", "embedding_api_key")
    @classmethod
    def strip_optional_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    def __repr__(self) -> str:
        return (
            "AIOverrides("
            f"llm_provider={self.llm_provider!r}, "
            f"gemini_model={self.gemini_model!r}, "
            f"gemini_key_set={bool(self.gemini_api_key)}, "
            f"groq_model={self.groq_model!r}, "
            f"groq_key_set={bool(self.groq_api_key)}, "
            f"embedding_model={self.embedding_model!r}, "
            f"embedding_key_set={bool(self.embedding_api_key)})"
        )

    def __str__(self) -> str:
        return repr(self)

AccessScope = Literal["public", "internal", "restricted"]
QueryTier = Literal["TIER_0_DIRECT", "TIER_1_RERANKED", "TIER_2_AGENTIC"]
DoneStatus = Literal[
    "completed",
    "insufficient_evidence",
    "partial_result",
    "timeout",
    "budget_exceeded",
]
IngestStage = Literal[
    "PENDING",
    "PARSED",
    "CHUNKED",
    "EMBEDDED",
    "GRAPH_EXTRACTED",
    "READY",
    "DEAD_LETTER",
]
EntityType = Literal[
    "service",
    "package",
    "person_team",
    "configuration",
    "incident",
    "document_concept",
]
RelationType = Literal[
    "HOSTED_ON",
    "CURRENT_VERSION",
    "HAS_BUDGET",
    "OWNED_BY",
    "DEPENDS_ON",
    "MODIFIED_BY",
    "CAUSED",
    "SUPERSEDES",
]
Cardinality = Literal["SINGLE", "MULTI", "OVERRIDE"]
SourceKind = Literal["DOCUMENT_CHUNK", "HUMAN_VERIFIED"]
TemporalConfidence = Literal["HIGH", "MEDIUM", "LOW"]
WarningCode = Literal["CONFLICTING_EDGE", "DEGRADED_MODE", "LOW_TEMPORAL_CONFIDENCE"]
StatusPhase = Literal["routing", "retrieving", "graph_hop", "verifying"]

CARDINALITY_MAP: dict[str, Cardinality] = {
    "HOSTED_ON": "SINGLE",
    "CURRENT_VERSION": "SINGLE",
    "HAS_BUDGET": "SINGLE",
    "OWNED_BY": "SINGLE",
    "DEPENDS_ON": "MULTI",
    "MODIFIED_BY": "MULTI",
    "CAUSED": "MULTI",
    "SUPERSEDES": "OVERRIDE",
}

STAGE_ORDER: tuple[IngestStage, ...] = (
    "PENDING",
    "PARSED",
    "CHUNKED",
    "EMBEDDED",
    "GRAPH_EXTRACTED",
    "READY",
)


# ---------------------------------------------------------------------------
# Graph Extraction Contract (contracts/graph-extraction.schema.json)
# ---------------------------------------------------------------------------


class ExtractedEntity(BaseModel):
    model_config = ConfigDict(extra="forbid")

    canonical_name: str = Field(min_length=1, max_length=200)
    entity_type: EntityType
    aliases: list[str] = Field(default_factory=list)
    description: str | None = Field(default=None, max_length=1000)
    confidence: float = Field(ge=0.0, le=1.0)

    @model_validator(mode="after")
    def deduplicate_aliases(self) -> "ExtractedEntity":
        seen: set[str] = set()
        deduped: list[str] = []
        for alias in self.aliases:
            cleaned = alias.strip()
            if cleaned and len(cleaned) <= 200 and cleaned.lower() not in seen:
                seen.add(cleaned.lower())
                deduped.append(cleaned)
        self.aliases = deduped
        return self


class ExtractedRelation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_entity_name: str = Field(min_length=1, max_length=200)
    target_entity_name: str = Field(min_length=1, max_length=200)
    relation_type: RelationType
    cardinality: Cardinality
    valid_from: datetime
    invalid_at: datetime | None = None
    temporal_confidence: TemporalConfidence
    source_kind: SourceKind
    evidence_chunk_id: UUID | None = None
    confidence: float = Field(ge=0.0, le=1.0)
    rationale: str | None = Field(default=None, max_length=1000)
    superseded_edge_id: UUID | None = None
    properties: dict[str, Any] | None = None

    @model_validator(mode="after")
    def enforce_contract_invariants(self) -> "ExtractedRelation":
        expected = CARDINALITY_MAP[self.relation_type]
        if self.cardinality != expected:
            raise ValueError(
                f"relation_type '{self.relation_type}' requires cardinality '{expected}', got '{self.cardinality}'."
            )
        if self.source_kind == "DOCUMENT_CHUNK" and self.evidence_chunk_id is None:
            raise ValueError("evidence_chunk_id is required when source_kind is 'DOCUMENT_CHUNK'.")
        if self.invalid_at is not None and self.invalid_at < self.valid_from:
            raise ValueError("invalid_at must be >= valid_from.")
        return self


class GraphExtractionPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    entities: list[ExtractedEntity] = Field(default_factory=list)
    relations: list[ExtractedRelation] = Field(default_factory=list)
    extracted_at: datetime | None = None
    model_version: str | None = Field(default=None, min_length=1)


# ---------------------------------------------------------------------------
# Internal API Contract (contracts/internal-api.yaml)
# ---------------------------------------------------------------------------


class EnqueueIngestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: UUID
    workspace_id: UUID
    document_id: UUID
    source_uri: str = Field(min_length=1)
    title: str | None = None
    content_type: str = "text/markdown"
    content_hash: str = Field(min_length=64, max_length=64)
    access_scope: AccessScope
    event_timestamp: datetime | None = None
    raw_content: str = Field(min_length=1)
    metadata: dict[str, Any] = Field(default_factory=dict)
    request_id: str | None = None
    ai_overrides: AIOverrides | None = Field(default=None, repr=False)


class RetryIngestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workspace_id: UUID | None = None
    force_from_stage: Literal["PENDING", "PARSED", "CHUNKED", "EMBEDDED", "GRAPH_EXTRACTED"] | None = None
    request_id: str | None = None
    ai_overrides: AIOverrides | None = Field(default=None, repr=False)


class EnqueueIngestResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: UUID
    status: str
    stage: IngestStage
    accepted_at: datetime | None = None


class InternalQueryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    trace_id: UUID
    request_id: str | None = None
    workspace_id: UUID
    allowed_scopes: list[AccessScope] = Field(min_length=1)
    query: str = Field(min_length=1, max_length=4000)
    case_id: UUID | None = None
    as_of: datetime | None = None
    tier_override: QueryTier | None = None
    stream: bool = False
    max_steps: int = Field(default=5, ge=1, le=5)
    timeout_ms: int = Field(default=20000, ge=1000, le=20000)
    ai_overrides: AIOverrides | None = Field(default=None, repr=False)


class InternalCitation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["chunk", "edge"]
    id: UUID
    verified: bool
    document_id: UUID | None = None
    source_uri: str | None = None
    title: str | None = None
    chunk_index: int | None = Field(default=None, ge=0)
    relation_type: str | None = None
    source_entity: str | None = None
    target_entity: str | None = None
    snippet: str | None = None
    temporal_confidence: TemporalConfidence | None = None


class InternalWarning(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: WarningCode
    message: str
    details: dict[str, Any] | None = None


class TokenUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    prompt_tokens: int = Field(ge=0, default=0)
    completion_tokens: int = Field(ge=0, default=0)
    total_tokens: int = Field(ge=0, default=0)


class InternalQueryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    trace_id: UUID
    status: DoneStatus
    answer: str
    citations: list[InternalCitation] = Field(default_factory=list)
    warnings: list[InternalWarning] = Field(default_factory=list)
    tier: QueryTier
    escalated_from_tier: QueryTier | None = None
    citations_valid: bool = True
    verification_verdict: str | None = None
    steps: list[dict[str, Any]] = Field(default_factory=list)
    resolved_entities: list[dict[str, Any]] = Field(default_factory=list)
    prompt_version: str = "v3.1.0"
    model_name: str = "offline-deterministic"
    token_usage: TokenUsage = Field(default_factory=TokenUsage)
    latency_ms: float = Field(ge=0.0, default=0.0)


class EvalReplayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workspace_id: UUID
    dataset_name: str = Field(min_length=1)
    limit: int | None = Field(default=None, ge=1, le=100)
    tier_override: QueryTier | None = None
    request_id: str | None = None
    ai_overrides: AIOverrides | None = Field(default=None, repr=False)


class EvalReplayResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    run_id: UUID
    status: Literal["PENDING", "RUNNING", "COMPLETED", "FAILED"]
    dataset_name: str
    started_at: datetime | None = None


class InternalHealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["ok", "degraded", "error"]
    worker: Literal["ok", "degraded", "error"]
    database: Literal["ok", "degraded", "error"]
    llm: Literal["ok", "degraded", "unavailable"]
    embedding_model: str
    queue_depth: int = Field(ge=0, default=0)
    uptime_seconds: float = Field(ge=0.0, default=0.0)
