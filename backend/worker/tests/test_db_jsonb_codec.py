"""Tests for asyncpg JSON/JSONB codec registration and defensive decoding in db.py."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock, MagicMock, patch

from app.db import PostgresStore, _decode_jsonb, _encode_jsonb, _init_connection


def test_encode_jsonb_does_not_double_encode_pre_serialized_strings():
    payload = {"content_type": "text/markdown", "temporal_confidence": "HIGH"}
    assert _encode_jsonb(payload) == json.dumps(payload)
    assert _encode_jsonb(json.dumps(payload)) == json.dumps(payload)


def test_decode_jsonb_handles_str_dict_and_none():
    assert _decode_jsonb('{"a": 1}', {}) == {"a": 1}
    assert _decode_jsonb({"a": 2}, {}) == {"a": 2}
    assert _decode_jsonb(None, {}) == {}
    assert _decode_jsonb("invalid-json", {}) == {}


async def test_init_connection_registers_jsonb_and_json_codecs():
    conn = MagicMock()
    conn.set_type_codec = AsyncMock()
    conn.execute = AsyncMock()

    await _init_connection(conn)

    assert conn.set_type_codec.await_count == 2
    conn.execute.assert_awaited_once()
    calls = {call.args[0]: call.kwargs for call in conn.set_type_codec.await_args_list}
    assert "jsonb" in calls
    assert "json" in calls
    assert calls["jsonb"]["schema"] == "pg_catalog"
    assert calls["jsonb"]["decoder"] is json.loads
    assert calls["jsonb"]["encoder"] is _encode_jsonb


async def test_postgres_store_connect_wires_init_codec():
    fake_pool = MagicMock()
    with patch("app.db.asyncpg.create_pool", new=AsyncMock(return_value=fake_pool)) as create_pool_mock:
        store = PostgresStore("postgresql://postgres:postgres@localhost:5432/veridex", use_ssl=False)
        await store.connect()

        create_pool_mock.assert_awaited_once()
        kwargs = create_pool_mock.await_args.kwargs
        assert kwargs["init"] is _init_connection


def test_app_boots_gracefully_when_initial_db_connect_fails():
    from fastapi.testclient import TestClient
    from app.config import settings
    from app.main import create_app

    broken_store = PostgresStore("postgresql://postgres:postgres@127.0.0.1:1/veridex", use_ssl=False)
    with patch.object(broken_store, "connect", new=AsyncMock(side_effect=ConnectionRefusedError("db down"))):
        app = create_app(store=broken_store, poll_enabled=False)
        with TestClient(app) as client:
            assert client.get("/").status_code == 200
            health = client.get("/internal/health", headers={"X-Internal-Service-Token": settings.internal_service_token})
            assert health.status_code == 503
            assert health.json()["database"] == "error"
