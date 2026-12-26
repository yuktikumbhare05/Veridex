"""Constant-time X-Internal-Service-Token guard for all /internal/* endpoints."""

from __future__ import annotations

import hmac
import uuid

from fastapi import Header, HTTPException, Request

from app.config import settings


def verify_internal_token(
    request: Request,
    x_internal_service_token: str | None = Header(default=None, alias="X-Internal-Service-Token"),
) -> str:
    expected = getattr(request.app.state, "internal_service_token", None) or settings.internal_service_token
    if not x_internal_service_token or not hmac.compare_digest(x_internal_service_token, expected):
        request_id = getattr(request.state, "request_id", None) or str(uuid.uuid4())
        raise HTTPException(
            status_code=401,
            detail={
                "error": {
                    "code": "INVALID_INTERNAL_TOKEN",
                    "message": "Missing or invalid X-Internal-Service-Token header.",
                    "request_id": request_id,
                }
            },
        )
    return x_internal_service_token
