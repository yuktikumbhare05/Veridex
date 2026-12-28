"""Tests for per-request BYOK ai_overrides resolution, redaction, and routing."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.config import settings
from app.llm import embeddings, providers
from app.llm.overrides import ai_overrides_scope, resolve_ai_config, sanitize_secret
from app.main import create_app
from app.memory_store import MemoryStore
from app.schemas import AIOverrides
from tests.conftest import WS_ID

HEADERS = {"X-Internal-Service-Token": settings.internal_service_token}
FAKE_GEMINI = "AIzaSyOverrideFakeGeminiKey1234567890"
FAKE_GROQ = "gsk_OverrideFakeGroqKey1234567890abcd"
FAKE_EMBED = "AIzaSyOverrideFakeEmbedKey0987654321"


def test_overrides_schema_redacts_keys_and_validates_models():
    ov = AIOverrides(
        llm_provider="gemini",
        gemini_api_key=f"  {FAKE_GEMINI}  ",
        gemini_model="gemini-2.5-pro",
        groq_api_key=FAKE_GROQ,
        groq_model="llama-3.3-70b-versatile",
        embedding_api_key=FAKE_EMBED,
        embedding_model="gemini-embedding-001",
    )
    assert ov.gemini_api_key == FAKE_GEMINI
    assert FAKE_GEMINI not in repr(ov)
    assert FAKE_GROQ not in repr(ov)
    assert FAKE_EMBED not in repr(ov)
    assert FAKE_GEMINI not in str(ov)

    with pytest.raises(ValidationError):
        AIOverrides(gemini_model="../evil")
    with pytest.raises(ValidationError):
        AIOverrides(groq_model="model?key=bad")


def test_resolve_ai_config_fallbacks_and_scope_nesting():
    default_cfg = resolve_ai_config()
    assert default_cfg.gemini_api_key == settings.gemini_api_key.strip()
    assert default_cfg.embedding_model == settings.gemini_embedding_model.strip()

    ov = AIOverrides(
        llm_provider="groq",
        gemini_api_key=FAKE_GEMINI,
        gemini_model="gemini-2.5-pro",
        groq_api_key=FAKE_GROQ,
        groq_model="llama-3.1-8b-instant",
        embedding_model="gemini-embedding-001",
    )
    with ai_overrides_scope(ov):
        # None scope preserves enclosing context (important for eval_replay -> execute_query)
        with ai_overrides_scope(None):
            cfg = resolve_ai_config()
            assert cfg.llm_provider == "groq"
            assert cfg.gemini_api_key == FAKE_GEMINI
            assert cfg.gemini_model == "gemini-2.5-pro"
            assert cfg.groq_api_key == FAKE_GROQ
            assert cfg.groq_model == "llama-3.1-8b-instant"
            # embedding_api_key falls back to override gemini_api_key when omitted
            assert cfg.embedding_api_key == FAKE_GEMINI
            assert cfg.embedding_model == "gemini-embedding-001"
            assert cfg.llm_mode_label == "groq:llama-3.1-8b-instant"
            assert FAKE_GEMINI not in repr(cfg)
            assert FAKE_GROQ not in repr(cfg)

    after = resolve_ai_config()
    assert after.gemini_api_key == settings.gemini_api_key.strip()


def test_sanitize_secret_scrubs_raw_and_patterned_keys():
    raw = f"error calling ?key={FAKE_GEMINI} with {FAKE_GROQ}"
    scrubbed = sanitize_secret(raw, [FAKE_GEMINI, FAKE_GROQ])
    assert FAKE_GEMINI not in scrubbed
    assert FAKE_GROQ not in scrubbed


@pytest.mark.asyncio
async def test_llm_gateway_routes_per_provider_override_without_url_key():
    captured_gemini = {}
    captured_groq = {}

    class DummyResp:
        def __init__(self, payload):
            self.status_code = 200
            self._payload = payload
            self.text = ""

        def json(self):
            return self._payload

    async def fake_post(self, url, *, headers=None, json=None):
        if "generativelanguage.googleapis.com" in url:
            captured_gemini["url"] = url
            captured_gemini["headers"] = headers or {}
            return DummyResp({"candidates": [{"content": {"parts": [{"text": "gemini-ok"}]}}]})
        if "api.groq.com" in url:
            captured_groq["url"] = url
            captured_groq["headers"] = headers or {}
            captured_groq["json"] = json or {}
            return DummyResp({"choices": [{"message": {"content": "groq-ok"}}]})
        raise AssertionError(f"Unexpected URL: {url}")

    gw = providers.LLMGateway()
    with patch("httpx.AsyncClient.post", new=fake_post):
        with ai_overrides_scope(
            AIOverrides(
                llm_provider="gemini",
                gemini_api_key=FAKE_GEMINI,
                gemini_model="gemini-2.5-pro",
                groq_api_key=FAKE_GROQ,
            )
        ):
            res_g = await gw.generate("hello")
            assert res_g.provider == "gemini:gemini-2.5-pro"
            assert res_g.value.text == "gemini-ok"
            assert "key=" not in captured_gemini["url"]
            assert captured_gemini["headers"]["x-goog-api-key"] == FAKE_GEMINI
            assert not captured_groq

        with ai_overrides_scope(
            AIOverrides(
                llm_provider="groq",
                gemini_api_key=FAKE_GEMINI,
                groq_api_key=FAKE_GROQ,
                groq_model="llama-3.1-8b-instant",
            )
        ):
            res_q = await gw.generate("hello")
            assert res_q.provider == "groq:llama-3.1-8b-instant"
            assert res_q.value.text == "groq-ok"
            assert captured_groq["headers"]["Authorization"] == f"Bearer {FAKE_GROQ}"
            assert captured_groq["json"]["model"] == "llama-3.1-8b-instant"


@pytest.mark.asyncio
async def test_generate_embedding_uses_separate_override_key_and_model():
    captured = {}

    class DummyResp:
        status_code = 200

        def json(self):
            return {"embedding": {"values": [0.1] * settings.embedding_dimensions}}

    async def fake_post(self, url, *, headers=None, json=None):
        captured["url"] = url
        captured["headers"] = headers or {}
        captured["json"] = json or {}
        return DummyResp()

    with patch("httpx.AsyncClient.post", new=fake_post):
        with ai_overrides_scope(
            AIOverrides(
                gemini_api_key=FAKE_GEMINI,
                embedding_api_key=FAKE_EMBED,
                embedding_model="gemini-embedding-001",
            )
        ):
            vec, model = await embeddings.generate_embedding("test text")

    assert len(vec) == settings.embedding_dimensions
    assert model == "gemini-embedding-001"
    assert "gemini-embedding-001:embedContent" in captured["url"]
    assert "key=" not in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == FAKE_EMBED


def test_validation_error_never_echoes_ai_override_keys():
    app = create_app(store=MemoryStore(), poll_enabled=False)
    with TestClient(app) as client:
        res = client.post(
            "/internal/query/execute",
            headers=HEADERS,
            json={
                "trace_id": str(uuid4()),
                "workspace_id": WS_ID,
                "allowed_scopes": ["internal"],
                "query": "test",
                "ai_overrides": {
                    "gemini_api_key": FAKE_GEMINI,
                    "gemini_model": "../invalid-model",
                },
            },
        )
    assert res.status_code == 422
    assert FAKE_GEMINI not in res.text
