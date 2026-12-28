"""768-dim embedding generator (Gemini -> Ollama -> deterministic offline hash vector)."""

from __future__ import annotations

import hashlib
import math
import re

import httpx

from app.config import settings
from app.llm.overrides import resolve_ai_config

_TOKEN_RE = re.compile(r"[a-z0-9_.\-/]+")


def deterministic_embedding(text: str, dimensions: int | None = None) -> list[float]:
    """Produce a normalized, deterministic 768-dim bag-of-n-grams embedding for offline mode/tests."""
    dims = dimensions or settings.embedding_dimensions
    vec = [0.0] * dims
    lowered = (text or "").lower()
    tokens = _TOKEN_RE.findall(lowered)
    if not tokens:
        return vec

    for tok in tokens:
        # Word feature + character trigram features give smooth cosine similarity for related terms.
        features = [f"w:{tok}"]
        if len(tok) >= 3:
            for idx in range(len(tok) - 2):
                features.append(f"c:{tok[idx : idx + 3]}")
        for feat in features:
            digest = hashlib.blake2b(feat.encode("utf-8"), digest_size=8).digest()
            idx = int.from_bytes(digest[:4], "big") % dims
            sign = 1.0 if (digest[4] & 1) == 0 else -1.0
            weight = 1.5 if feat.startswith("w:") else 0.4
            vec[idx] += sign * weight

    norm = math.sqrt(sum(v * v for v in vec))
    if norm > 0:
        vec = [v / norm for v in vec]
    return vec


def cosine_similarity(a: list[float] | None, b: list[float] | None) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (na * nb)


async def generate_embedding(text: str, *, ai_overrides=None) -> tuple[list[float], str]:
    """Generate a 768-dim vector using Gemini, Ollama, or deterministic local fallback."""
    dims = settings.embedding_dimensions
    active = resolve_ai_config(ai_overrides)
    if active.has_embedding_key:
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{active.embedding_model}:embedContent"
        )
        payload = {
            "model": f"models/{active.embedding_model}",
            "content": {"parts": [{"text": text[:8000]}]},
            "outputDimensionality": dims,
        }
        try:
            async with httpx.AsyncClient(timeout=settings.llm_timeout_ms / 1000.0) as client:
                resp = await client.post(
                    url,
                    headers={"x-goog-api-key": active.embedding_api_key},
                    json=payload,
                )
                if resp.status_code == 200:
                    values = resp.json().get("embedding", {}).get("values", [])
                    if isinstance(values, list) and len(values) == dims:
                        return [float(v) for v in values], active.embedding_model
        except Exception:
            pass

    if active.has_ollama:
        try:
            async with httpx.AsyncClient(timeout=settings.llm_timeout_ms / 1000.0) as client:
                resp = await client.post(
                    f"{active.ollama_base_url}/api/embeddings",
                    json={"model": active.ollama_embedding_model, "prompt": text[:8000]},
                )
                if resp.status_code == 200:
                    emb = resp.json().get("embedding", [])
                    if isinstance(emb, list) and len(emb) == dims:
                        return [float(v) for v in emb], active.ollama_embedding_model
        except Exception:
            pass

    return deterministic_embedding(text, dims), "deterministic-hash-768"
