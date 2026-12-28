"""Per-request AI provider/key/model override resolution using contextvars.

Keys passed via `ai_overrides` remain strictly in memory for the lifetime of the
request or background job, are redacted from __repr__, and never hit logs or DB.
"""

from __future__ import annotations

import re
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Iterable, Iterator

from app.config import settings

_SECRET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"AIza[0-9A-Za-z_\-]{20,}"),
    re.compile(r"gsk_[0-9A-Za-z_\-]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]+", re.IGNORECASE),
    re.compile(r"([?&]key=)[^&\s'\"]+", re.IGNORECASE),
)

_active_overrides: ContextVar[Any | None] = ContextVar("veridex_ai_overrides", default=None)


def _clean(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip()


@dataclass(frozen=True)
class ResolvedAIConfig:
    llm_provider: str
    gemini_api_key: str
    gemini_model: str
    groq_api_key: str
    groq_model: str
    embedding_api_key: str
    embedding_model: str
    ollama_base_url: str
    ollama_model: str
    ollama_embedding_model: str

    def __repr__(self) -> str:
        return (
            "ResolvedAIConfig("
            f"llm_provider={self.llm_provider!r}, "
            f"gemini_model={self.gemini_model!r}, "
            f"gemini_key_set={bool(self.gemini_api_key)}, "
            f"groq_model={self.groq_model!r}, "
            f"groq_key_set={bool(self.groq_api_key)}, "
            f"embedding_model={self.embedding_model!r}, "
            f"embedding_key_set={bool(self.embedding_api_key)})"
        )

    @property
    def has_gemini(self) -> bool:
        return bool(self.gemini_api_key)

    @property
    def has_groq(self) -> bool:
        return bool(self.groq_api_key)

    @property
    def has_embedding_key(self) -> bool:
        return bool(self.embedding_api_key)

    @property
    def has_ollama(self) -> bool:
        return bool(self.ollama_base_url)

    @property
    def has_configured_llm(self) -> bool:
        if self.llm_provider == "gemini":
            return self.has_gemini or self.has_ollama
        if self.llm_provider == "groq":
            return self.has_groq or self.has_ollama
        return self.has_gemini or self.has_groq or self.has_ollama

    @property
    def llm_mode_label(self) -> str:
        if self.llm_provider == "gemini":
            if self.has_gemini:
                return f"gemini:{self.gemini_model}"
            if self.has_ollama:
                return f"ollama:{self.ollama_model}"
            return "offline-deterministic"
        if self.llm_provider == "groq":
            if self.has_groq:
                return f"groq:{self.groq_model}"
            if self.has_ollama:
                return f"ollama:{self.ollama_model}"
            return "offline-deterministic"
        if self.has_gemini:
            return f"gemini:{self.gemini_model}"
        if self.has_groq:
            return f"groq:{self.groq_model}"
        if self.has_ollama:
            return f"ollama:{self.ollama_model}"
        return "offline-deterministic"

    @property
    def known_secrets(self) -> tuple[str, ...]:
        return tuple(
            s
            for s in (self.gemini_api_key, self.groq_api_key, self.embedding_api_key)
            if s and len(s) >= 4
        )


def get_active_ai_overrides() -> Any | None:
    return _active_overrides.get()


@contextmanager
def ai_overrides_scope(overrides: Any | None) -> Iterator[None]:
    """Bind per-request AI overrides to the current async context.

    When `overrides` is None, leaves any enclosing scope untouched so callers
    like evaluation replays propagate their override down into `execute_query`.
    """
    if overrides is None:
        yield
        return
    token = _active_overrides.set(overrides)
    try:
        yield
    finally:
        _active_overrides.reset(token)


def _attr(obj: Any, key: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)


def resolve_ai_config(overrides: Any | None = None) -> ResolvedAIConfig:
    """Merge optional per-request overrides with Worker env defaults."""
    active = overrides if overrides is not None else _active_overrides.get()

    raw_provider = _clean(_attr(active, "llm_provider")).lower()
    llm_provider = raw_provider if raw_provider in {"auto", "gemini", "groq"} else "auto"

    override_gemini_key = _clean(_attr(active, "gemini_api_key"))
    override_gemini_model = _clean(_attr(active, "gemini_model"))
    override_groq_key = _clean(_attr(active, "groq_api_key"))
    override_groq_model = _clean(_attr(active, "groq_model"))
    override_embedding_key = _clean(_attr(active, "embedding_api_key"))
    override_embedding_model = _clean(_attr(active, "embedding_model"))

    gemini_api_key = override_gemini_key or settings.gemini_api_key.strip()
    gemini_model = override_gemini_model or settings.gemini_model.strip()
    groq_api_key = override_groq_key or settings.groq_api_key.strip()
    groq_model = override_groq_model or settings.groq_model.strip()

    # embedding_api_key falls back to override gemini_api_key, then server GEMINI_API_KEY
    embedding_api_key = (
        override_embedding_key or override_gemini_key or settings.gemini_api_key.strip()
    )
    embedding_model = override_embedding_model or settings.gemini_embedding_model.strip()

    return ResolvedAIConfig(
        llm_provider=llm_provider,
        gemini_api_key=gemini_api_key,
        gemini_model=gemini_model,
        groq_api_key=groq_api_key,
        groq_model=groq_model,
        embedding_api_key=embedding_api_key,
        embedding_model=embedding_model,
        ollama_base_url=settings.ollama_base_url.strip().rstrip("/"),
        ollama_model=settings.ollama_model.strip(),
        ollama_embedding_model=settings.ollama_embedding_model.strip(),
    )


def sanitize_secret(text: Any, secrets: Iterable[str] = ()) -> str:
    """Redact API keys and common credential formats from logs or error messages."""
    output = str(text if text is not None else "")
    cfg = resolve_ai_config()
    all_secrets = list(cfg.known_secrets) + [s for s in secrets if s]
    for secret in all_secrets:
        cleaned = str(secret).strip()
        if len(cleaned) >= 4:
            output = output.replace(cleaned, "[REDACTED]")
    for pattern in _SECRET_PATTERNS:
        def _repl(match: re.Match[str]) -> str:
            if match.lastindex:
                return f"{match.group(1)}[REDACTED]"
            return "[REDACTED]"
        output = pattern.sub(_repl, output)
    return output
