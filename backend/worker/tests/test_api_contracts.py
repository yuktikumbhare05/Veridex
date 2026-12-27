"""Contract tests for all 5 /internal/* FastAPI endpoints & SSE event framing."""

from __future__ import annotations

import hashlib
import json
from uuid import uuid4

from fastapi.testclient import TestClient

from app.config import settings
from app.main import create_app
from app.memory_store import MemoryStore
from tests.conftest import WS_ID

HEADERS = {"X-Internal-Service-Token": settings.internal_service_token}


def test_internal_auth_rejects_missing_or_wrong_token():
    app = create_app(store=MemoryStore(), poll_enabled=False)
    with TestClient(app) as client:
        root = client.get("/")
        assert root.status_code == 200
        assert root.json()["service"] == "veridex-worker"
        assert client.get("/internal/health").status_code == 401
        assert client.get("/internal/health", headers={"X-Internal-Service-Token": "wrong"}).status_code == 401


def test_all_five_internal_endpoints_match_contract():
    mem = MemoryStore()
    app = create_app(store=mem, poll_enabled=False)
    with TestClient(app) as client:
        # 1. Health
        h = client.get("/internal/health", headers=HEADERS)
        assert h.status_code == 200
        h_body = h.json()
        assert h_body["worker"] == "ok"
        assert h_body["database"] == "ok"

        # 2. Enqueue ingest
        content = "# PgBouncer Topology\nPgBouncer exposes port 6543 with default_pool_size = 20."
        jid = str(uuid4())
        did = str(uuid4())
        enq = client.post(
            "/internal/ingest/enqueue",
            headers=HEADERS,
            json={
                "job_id": jid,
                "workspace_id": WS_ID,
                "document_id": did,
                "source_uri": "seed://arch/pgbouncer.md",
                "title": "PgBouncer Topology",
                "content_type": "text/markdown",
                "content_hash": hashlib.sha256(content.encode("utf-8")).hexdigest(),
                "access_scope": "internal",
                "raw_content": content,
            },
        )
        assert enq.status_code == 202
        assert enq.json()["job_id"] == jid

        # 3. Query JSON
        q_json = client.post(
            "/internal/query/execute",
            headers=HEADERS,
            json={
                "trace_id": str(uuid4()),
                "workspace_id": WS_ID,
                "allowed_scopes": ["internal"],
                "query": "What port does PgBouncer expose?",
            },
        )
        assert q_json.status_code == 200
        body = q_json.json()
        assert body["status"] == "completed"
        assert body["citations_valid"] is True
        assert "6543" in body["answer"]

        # 4. Query SSE stream
        q_sse = client.post(
            "/internal/query/execute",
            headers={**HEADERS, "Accept": "text/event-stream"},
            json={
                "trace_id": str(uuid4()),
                "workspace_id": WS_ID,
                "allowed_scopes": ["internal"],
                "query": "What port does PgBouncer expose?",
                "stream": True,
            },
        )
        assert q_sse.status_code == 200
        assert "text/event-stream" in q_sse.headers["content-type"]
        assert q_sse.headers["x-accel-buffering"] == "no"
        events = []
        for block in q_sse.text.strip().split("\n\n"):
            evt = None
            data = None
            for line in block.splitlines():
                if line.startswith("event:"):
                    evt = line.split(":", 1)[1].strip()
                elif line.startswith("data:"):
                    data = json.loads(line.split(":", 1)[1].strip())
            if evt:
                events.append((evt, data))
        names = {e[0] for e in events}
        assert {"status", "token", "citation", "done"}.issubset(names)
        done_evt = next(d for n, d in events if n == "done")
        assert done_evt["status"] == "completed"

        # 5. Eval replay
        ev = client.post(
            "/internal/eval/replay",
            headers=HEADERS,
            json={"workspace_id": WS_ID, "dataset_name": "direct_and_synthesis", "limit": 2},
        )
        assert ev.status_code == 202
        assert ev.json()["dataset_name"] == "direct_and_synthesis"
