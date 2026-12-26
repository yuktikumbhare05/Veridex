"""Strict typed SSE serializer conforming to contracts/sse-events.schema.json."""

from __future__ import annotations

import json
from typing import Any


def format_sse(event: str, data: dict[str, Any], event_id: str | None = None) -> str:
    """Serialize a typed SSE frame (status | token | citation | warning | done)."""
    if event not in {"status", "token", "citation", "warning", "done"}:
        raise ValueError(f"Unsupported SSE event type: {event}")
    lines: list[str] = []
    if event_id is not None:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event}")
    lines.append(f"data: {json.dumps(data, default=str)}")
    return "\n".join(lines) + "\n\n"
