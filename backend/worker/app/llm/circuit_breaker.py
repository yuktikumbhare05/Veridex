"""3-Level Multi-Provider LLM Circuit Breaker (PRD v2.3 Section 5.3).

- Level 1: Exponential backoff + jitter (max 3 attempts on 429/5xx/timeouts).
- Level 2: Automatic failover Primary (Gemini) -> Secondary (Groq/Ollama).
- Level 3: Graceful Degraded Mode returning verified PostgreSQL RRF excerpts
  with a DEGRADED_MODE warning banner (never crashes).
"""

from __future__ import annotations

import asyncio
import random
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Generic, TypeVar

from app.llm.overrides import sanitize_secret

T = TypeVar("T")


class RetryableLLMError(RuntimeError):
    """Raised on HTTP 429, 5xx, connection reset, or LLM timeout."""

    def __init__(self, message: str, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


@dataclass
class CircuitBreakerResult(Generic[T]):
    value: T | None
    provider: str
    degraded: bool = False
    attempts: int = 0
    errors: list[str] = field(default_factory=list)


class LLMCircuitBreaker:
    """Executes async LLM calls across ordered providers with retry + failover + degraded mode."""

    def __init__(
        self,
        *,
        max_attempts_per_provider: int = 3,
        base_delay_seconds: float = 0.25,
        max_delay_seconds: float = 2.0,
        per_call_timeout_seconds: float = 10.0,
        rng: random.Random | None = None,
    ):
        self.max_attempts_per_provider = max(1, max_attempts_per_provider)
        self.base_delay_seconds = base_delay_seconds
        self.max_delay_seconds = max_delay_seconds
        self.per_call_timeout_seconds = per_call_timeout_seconds
        self._rng = rng or random.Random()

    async def execute(
        self,
        providers: list[tuple[str, Callable[[], Awaitable[T]]]],
        *,
        degraded_fallback: Callable[[], T] | None = None,
    ) -> CircuitBreakerResult[T]:
        errors: list[str] = []
        total_attempts = 0

        for provider_name, call_fn in providers:
            for attempt in range(1, self.max_attempts_per_provider + 1):
                total_attempts += 1
                try:
                    value = await asyncio.wait_for(call_fn(), timeout=self.per_call_timeout_seconds)
                    return CircuitBreakerResult(
                        value=value,
                        provider=provider_name,
                        degraded=False,
                        attempts=total_attempts,
                        errors=errors,
                    )
                except asyncio.TimeoutError:
                    errors.append(f"{provider_name}[attempt {attempt}]: timeout")
                except RetryableLLMError as exc:
                    errors.append(f"{provider_name}[attempt {attempt}]: {sanitize_secret(exc)}")
                except Exception as exc:
                    # Non-retryable client/schema errors fail over directly to the next provider.
                    errors.append(
                        f"{provider_name}[attempt {attempt}]: {type(exc).__name__}: {sanitize_secret(exc)}"
                    )
                    break

                if attempt < self.max_attempts_per_provider:
                    exp_delay = min(self.max_delay_seconds, self.base_delay_seconds * (2 ** (attempt - 1)))
                    jitter = self._rng.uniform(0.0, exp_delay * 0.5)
                    await asyncio.sleep(exp_delay + jitter)

        fallback_value = degraded_fallback() if degraded_fallback is not None else None
        return CircuitBreakerResult(
            value=fallback_value,
            provider="degraded-raw-search",
            degraded=True,
            attempts=total_attempts,
            errors=errors,
        )
