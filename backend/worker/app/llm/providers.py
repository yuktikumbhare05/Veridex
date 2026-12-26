"""Multi-provider LLM client (Gemini -> Groq -> Ollama) backed by LLMCircuitBreaker."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

import httpx

from app.config import settings
from app.llm.circuit_breaker import CircuitBreakerResult, LLMCircuitBreaker, RetryableLLMError

_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


@dataclass(frozen=True)
class LLMResponse:
    text: str
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    model_name: str


def _estimate_tokens(text: str) -> int:
    return max(1, (len(text or "") + 3) // 4) if text else 0


def extract_json_object(raw: str) -> dict[str, Any]:
    """Extract and parse a JSON object from raw LLM output (handles Markdown fences)."""
    cleaned = (raw or "").strip()
    fence = _JSON_FENCE_RE.search(cleaned)
    if fence:
        cleaned = fence.group(1).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(cleaned[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("LLM response did not contain a valid JSON object.")


async def _call_gemini(prompt: str, *, system_prompt: str = "", json_mode: bool = False) -> LLMResponse:
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{settings.gemini_model}:generateContent?key={settings.gemini_api_key}"
    )
    body: dict[str, Any] = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.1},
    }
    if system_prompt:
        body["systemInstruction"] = {"parts": [{"text": system_prompt}]}
    if json_mode:
        body["generationConfig"]["responseMimeType"] = "application/json"

    timeout = settings.llm_timeout_ms / 1000.0
    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            resp = await client.post(url, json=body)
        except httpx.RequestError as exc:
            raise RetryableLLMError(f"Gemini connection error: {exc}") from exc

    if resp.status_code == 429 or resp.status_code >= 500:
        raise RetryableLLMError(f"Gemini HTTP {resp.status_code}", status_code=resp.status_code)
    if resp.status_code >= 400:
        raise RuntimeError(f"Gemini HTTP {resp.status_code}: {resp.text[:200]}")

    data = resp.json()
    candidates = data.get("candidates") or []
    parts = (candidates[0].get("content", {}).get("parts") or []) if candidates else []
    text = "".join(str(p.get("text", "")) for p in parts).strip()
    usage = data.get("usageMetadata") or {}
    pt = int(usage.get("promptTokenCount") or _estimate_tokens(system_prompt + prompt))
    ct = int(usage.get("candidatesTokenCount") or _estimate_tokens(text))
    return LLMResponse(
        text=text,
        prompt_tokens=pt,
        completion_tokens=ct,
        total_tokens=int(usage.get("totalTokenCount") or (pt + ct)),
        model_name=f"gemini:{settings.gemini_model}",
    )


async def _call_groq(prompt: str, *, system_prompt: str = "", json_mode: bool = False) -> LLMResponse:
    url = "https://api.groq.com/openai/v1/chat/completions"
    messages: list[dict[str, str]] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": prompt})

    body: dict[str, Any] = {
        "model": settings.groq_model,
        "messages": messages,
        "temperature": 0.1,
    }
    if json_mode:
        body["response_format"] = {"type": "json_object"}

    timeout = settings.llm_timeout_ms / 1000.0
    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            resp = await client.post(
                url,
                headers={"Authorization": f"Bearer {settings.groq_api_key}"},
                json=body,
            )
        except httpx.RequestError as exc:
            raise RetryableLLMError(f"Groq connection error: {exc}") from exc

    if resp.status_code == 429 or resp.status_code >= 500:
        raise RetryableLLMError(f"Groq HTTP {resp.status_code}", status_code=resp.status_code)
    if resp.status_code >= 400:
        raise RuntimeError(f"Groq HTTP {resp.status_code}: {resp.text[:200]}")

    data = resp.json()
    choices = data.get("choices") or []
    text = str((choices[0].get("message") or {}).get("content", "")).strip() if choices else ""
    usage = data.get("usage") or {}
    pt = int(usage.get("prompt_tokens") or _estimate_tokens(system_prompt + prompt))
    ct = int(usage.get("completion_tokens") or _estimate_tokens(text))
    return LLMResponse(
        text=text,
        prompt_tokens=pt,
        completion_tokens=ct,
        total_tokens=int(usage.get("total_tokens") or (pt + ct)),
        model_name=f"groq:{settings.groq_model}",
    )


async def _call_ollama(prompt: str, *, system_prompt: str = "", json_mode: bool = False) -> LLMResponse:
    url = f"{settings.ollama_base_url}/api/chat"
    messages: list[dict[str, str]] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    messages.append({"role": "user", "content": prompt})

    body: dict[str, Any] = {
        "model": settings.ollama_model,
        "messages": messages,
        "stream": False,
    }
    if json_mode:
        body["format"] = "json"

    timeout = settings.llm_timeout_ms / 1000.0
    async with httpx.AsyncClient(timeout=timeout) as client:
        try:
            resp = await client.post(url, json=body)
        except httpx.RequestError as exc:
            raise RetryableLLMError(f"Ollama connection error: {exc}") from exc

    if resp.status_code == 429 or resp.status_code >= 500:
        raise RetryableLLMError(f"Ollama HTTP {resp.status_code}", status_code=resp.status_code)
    if resp.status_code >= 400:
        raise RuntimeError(f"Ollama HTTP {resp.status_code}: {resp.text[:200]}")

    data = resp.json()
    text = str((data.get("message") or {}).get("content", "")).strip()
    pt = int(data.get("prompt_eval_count") or _estimate_tokens(system_prompt + prompt))
    ct = int(data.get("eval_count") or _estimate_tokens(text))
    return LLMResponse(
        text=text,
        prompt_tokens=pt,
        completion_tokens=ct,
        total_tokens=pt + ct,
        model_name=f"ollama:{settings.ollama_model}",
    )


class LLMGateway:
    """Routes calls through Gemini -> Groq -> Ollama with 3-level circuit breaker."""

    def __init__(self, breaker: LLMCircuitBreaker | None = None):
        self.breaker = breaker or LLMCircuitBreaker(
            max_attempts_per_provider=3,
            base_delay_seconds=0.2,
            max_delay_seconds=1.5,
            per_call_timeout_seconds=settings.llm_timeout_ms / 1000.0,
        )

    def has_configured_provider(self) -> bool:
        return settings.has_primary_llm or settings.has_secondary_llm or settings.has_ollama

    async def generate(
        self,
        prompt: str,
        *,
        system_prompt: str = "",
        json_mode: bool = False,
        degraded_text: str | None = None,
    ) -> CircuitBreakerResult[LLMResponse]:
        providers = []
        if settings.has_primary_llm:
            providers.append(
                (f"gemini:{settings.gemini_model}", lambda: _call_gemini(prompt, system_prompt=system_prompt, json_mode=json_mode))
            )
        if settings.has_secondary_llm:
            providers.append(
                (f"groq:{settings.groq_model}", lambda: _call_groq(prompt, system_prompt=system_prompt, json_mode=json_mode))
            )
        if settings.has_ollama:
            providers.append(
                (f"ollama:{settings.ollama_model}", lambda: _call_ollama(prompt, system_prompt=system_prompt, json_mode=json_mode))
            )

        def _fallback() -> LLMResponse:
            return LLMResponse(
                text=degraded_text or "",
                prompt_tokens=0,
                completion_tokens=0,
                total_tokens=0,
                model_name="degraded-raw-search",
            )

        if not providers:
            return CircuitBreakerResult(
                value=_fallback(),
                provider="offline-deterministic",
                degraded=False,
                attempts=0,
                errors=[],
            )

        return await self.breaker.execute(providers, degraded_fallback=_fallback)


llm_gateway = LLMGateway()
