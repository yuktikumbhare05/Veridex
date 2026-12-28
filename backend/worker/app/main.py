"""Veridex FastAPI AI Worker (Member 2) implementing contracts/internal-api.yaml.

Endpoints (all protected by X-Internal-Service-Token):
- POST /internal/ingest/enqueue
- POST /internal/ingest/retry/{jobId}
- POST /internal/query/execute   (application/json OR text/event-stream SSE)
- POST /internal/eval/replay
- GET  /internal/health
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse

from app.auth import verify_internal_token
from app.config import settings
from app.db import PostgresStore
from app.evals.runner import run_evaluation
from app.ingestion.pipeline import IngestionPipeline
from app.llm.overrides import ai_overrides_scope, sanitize_secret
from app.memory_store import MemoryStore
from app.query.service import execute_query, stream_query_sse
from app.schemas import (
    EnqueueIngestRequest,
    EnqueueIngestResponse,
    EvalReplayRequest,
    EvalReplayResponse,
    InternalHealthResponse,
    InternalQueryRequest,
    InternalQueryResponse,
    RetryIngestRequest,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("veridex.worker")


def _build_store() -> Any:
    if settings.storage_mode == "memory":
        logger.info("Worker running in MEMORY storage mode (offline/local dev only).")
        return MemoryStore()
    return PostgresStore()


async def _background_poll_loop(app: FastAPI, stop_event: asyncio.Event) -> None:
    """Poll PostgreSQL `ingestion_jobs` for stranded PENDING jobs without blocking HTTP."""
    pipeline: IngestionPipeline = app.state.pipeline
    store: Any = app.state.store
    while not stop_event.is_set():
        try:
            if getattr(store, "pool", "ok") is None:
                await store.connect()
            job = await store.claim_next_pending_job()
            if job:
                jid = job["job_id"]
                logger.info("Poller claimed pending job %s (stage=%s)", jid, job.get("stage"))
                await pipeline.process_job(jid)
                continue
        except Exception as exc:
            logger.warning("Poller cycle warning: %s", exc)
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=settings.poll_interval_seconds)
        except asyncio.TimeoutError:
            pass


def create_app(*, store: Any | None = None, poll_enabled: bool | None = None) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.started_at = time.monotonic()
        app.state.internal_service_token = settings.internal_service_token
        app.state.store = store if store is not None else _build_store()
        app.state.pipeline = IngestionPipeline(app.state.store)
        app.state.background_tasks = set()

        try:
            await app.state.store.connect()
            # Startup crash-recovery sweeper (Red-Line #3)
            try:
                recovered = await app.state.pipeline.sweep_and_recover()
                if recovered:
                    logger.info("Startup sweeper recovered %d stale ingestion job(s).", len(recovered))
            except Exception as exc:
                logger.warning("Startup sweeper skipped: %s", exc)
        except Exception as exc:
            logger.error(
                "Initial database connection failed (worker running in degraded DB state until DB is reachable): %s",
                exc,
            )

        stop_event = asyncio.Event()
        should_poll = settings.poll_enabled if poll_enabled is None else poll_enabled
        poll_task = None
        if should_poll and settings.storage_mode == "postgres":
            poll_task = asyncio.create_task(_background_poll_loop(app, stop_event))

        yield

        # Graceful shutdown (SIGTERM): stop poller & wait briefly for in-flight tasks to checkpoint
        stop_event.set()
        if poll_task is not None:
            poll_task.cancel()
            try:
                await poll_task
            except asyncio.CancelledError:
                pass
        if app.state.background_tasks:
            await asyncio.gather(*list(app.state.background_tasks), return_exceptions=True)
        await app.state.store.close()

    app = FastAPI(
        title="Veridex Internal AI Worker",
        version="3.1.0",
        docs_url="/internal/docs",
        openapi_url="/internal/openapi.json",
        lifespan=lifespan,
    )

    def _spawn(coro: Any) -> asyncio.Task[Any]:
        task = asyncio.create_task(coro)
        app.state.background_tasks.add(task)
        task.add_done_callback(app.state.background_tasks.discard)
        return task

    @app.middleware("http")
    async def attach_request_id(request: Request, call_next: Any):
        req_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
        request.state.request_id = req_id
        response = await call_next(request)
        response.headers["X-Request-Id"] = req_id
        return response

    @app.exception_handler(HTTPException)
    async def http_exception_handler(request: Request, exc: HTTPException):
        if isinstance(exc.detail, dict) and "error" in exc.detail:
            return JSONResponse(status_code=exc.status_code, content=exc.detail)
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "error": {
                    "code": f"HTTP_{exc.status_code}",
                    "message": str(exc.detail),
                    "request_id": getattr(request.state, "request_id", str(uuid.uuid4())),
                }
            },
        )

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError):
        sanitized_errors = []
        for err in exc.errors():
            loc = err.get("loc") or ()
            is_sensitive = any(
                "ai_overrides" in str(part) or "api_key" in str(part).lower() for part in loc
            )
            cleaned_err: dict[str, Any] = {
                "type": str(err.get("type", "validation_error")),
                "loc": list(loc),
                "msg": sanitize_secret(str(err.get("msg", "Invalid value"))),
            }
            if not is_sensitive and "input" in err:
                cleaned_err["input"] = (
                    sanitize_secret(err["input"])[:120]
                    if isinstance(err["input"], str)
                    else "[omitted]"
                )
            sanitized_errors.append(cleaned_err)
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "Request payload failed contract validation.",
                    "request_id": getattr(request.state, "request_id", str(uuid.uuid4())),
                    "details": {"errors": sanitized_errors},
                }
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception):
        logger.exception("Unhandled worker exception: %s", type(exc).__name__)
        return JSONResponse(
            status_code=500,
            content={
                "error": {
                    "code": "INTERNAL_WORKER_ERROR",
                    "message": "Unexpected worker error.",
                    "request_id": getattr(request.state, "request_id", str(uuid.uuid4())),
                }
            },
        )

    # ------------------------------------------------------------------
    # 0. GET / (Render / load-balancer unauthenticated readiness probe)
    # ------------------------------------------------------------------
    @app.get("/")
    async def root_status():
        return {
            "service": "veridex-worker",
            "status": "ok",
            "health": "/internal/health",
        }

    # ------------------------------------------------------------------
    # 1. POST /internal/ingest/enqueue
    # ------------------------------------------------------------------
    @app.post(
        "/internal/ingest/enqueue",
        status_code=202,
        response_model=EnqueueIngestResponse,
        dependencies=[Depends(verify_internal_token)],
    )
    async def enqueue_ingest(payload: EnqueueIngestRequest, request: Request):
        store_inst = request.app.state.store
        pipeline: IngestionPipeline = request.app.state.pipeline

        await store_inst.ensure_document_and_job(
            job_id=payload.job_id,
            workspace_id=payload.workspace_id,
            document_id=payload.document_id,
            source_uri=payload.source_uri,
            title=payload.title,
            content_type=payload.content_type,
            content_hash=payload.content_hash,
            access_scope=payload.access_scope,
            event_timestamp=payload.event_timestamp,
            metadata=payload.metadata,
        )
        pipeline.register_raw_content(payload.job_id, payload.raw_content)
        pipeline.register_ai_overrides(payload.job_id, payload.ai_overrides)

        async def _run_job() -> None:
            try:
                await pipeline.process_job(
                    payload.job_id,
                    raw_content=payload.raw_content,
                    ai_overrides=payload.ai_overrides,
                )
            except Exception as exc:
                logger.warning("Background ingest job %s failed: %s", payload.job_id, sanitize_secret(exc))

        _spawn(_run_job())

        return EnqueueIngestResponse(
            job_id=payload.job_id,
            status="PENDING",
            stage="PENDING",
            accepted_at=datetime.now(timezone.utc),
        )

    # ------------------------------------------------------------------
    # 2. POST /internal/ingest/retry/{jobId}
    # ------------------------------------------------------------------
    @app.post(
        "/internal/ingest/retry/{job_id}",
        status_code=202,
        response_model=EnqueueIngestResponse,
        dependencies=[Depends(verify_internal_token)],
    )
    async def retry_ingest(
        job_id: UUID,
        request: Request,
        payload: RetryIngestRequest | None = None,
    ):
        store_inst = request.app.state.store
        pipeline: IngestionPipeline = request.app.state.pipeline

        job = await store_inst.get_job(job_id)
        if not job:
            raise HTTPException(
                status_code=404,
                detail={
                    "error": {
                        "code": "JOB_NOT_FOUND",
                        "message": "Ingestion job not found.",
                        "request_id": request.state.request_id,
                    }
                },
            )
        if job.get("status") not in {"PENDING", "FAILED", "DEAD_LETTER"} and job.get("stage") != "DEAD_LETTER":
            raise HTTPException(
                status_code=409,
                detail={
                    "error": {
                        "code": "JOB_NOT_RETRYABLE",
                        "message": f"Job in status '{job.get('status')}' cannot be retried.",
                        "request_id": request.state.request_id,
                    }
                },
            )

        force_stage = payload.force_from_stage if payload else None
        retry_overrides = payload.ai_overrides if payload else None
        target_stage = force_stage or (job.get("stage") if job.get("stage") != "DEAD_LETTER" else "PENDING")

        await store_inst.mark_job_stage(
            job_id,
            stage=target_stage,
            status="PENDING",
            error_code=None,
            last_error=None,
            release_lock=True,
        )
        pipeline.register_ai_overrides(job_id, retry_overrides)

        async def _run_retry() -> None:
            try:
                await pipeline.process_job(
                    job_id,
                    force_from_stage=force_stage,
                    ai_overrides=retry_overrides,
                )
            except Exception as exc:
                logger.warning("Background retry job %s failed: %s", job_id, sanitize_secret(exc))

        _spawn(_run_retry())

        return EnqueueIngestResponse(
            job_id=job_id,
            status="PENDING",
            stage=target_stage,
            accepted_at=datetime.now(timezone.utc),
        )

    # ------------------------------------------------------------------
    # 3. POST /internal/query/execute (JSON or typed SSE)
    # ------------------------------------------------------------------
    @app.post(
        "/internal/query/execute",
        response_model=InternalQueryResponse,
        dependencies=[Depends(verify_internal_token)],
    )
    async def query_execute(payload: InternalQueryRequest, request: Request):
        store_inst = request.app.state.store
        accept = (request.headers.get("accept") or "").lower()
        wants_stream = payload.stream or "text/event-stream" in accept

        if wants_stream:
            return StreamingResponse(
                stream_query_sse(store_inst, payload),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "X-Accel-Buffering": "no",
                    "Connection": "keep-alive",
                },
            )

        return await execute_query(store_inst, payload)

    # ------------------------------------------------------------------
    # 4. POST /internal/eval/replay
    # ------------------------------------------------------------------
    @app.post(
        "/internal/eval/replay",
        status_code=202,
        response_model=EvalReplayResponse,
        dependencies=[Depends(verify_internal_token)],
    )
    async def eval_replay(payload: EvalReplayRequest, request: Request):
        store_inst = request.app.state.store
        run_id = uuid.uuid4()
        await store_inst.create_eval_run(
            run_id=run_id,
            workspace_id=payload.workspace_id,
            dataset_name=payload.dataset_name,
            status="PENDING",
        )

        async def _run_eval() -> None:
            try:
                with ai_overrides_scope(payload.ai_overrides):
                    await run_evaluation(
                        store_inst,
                        workspace_id=payload.workspace_id,
                        dataset_name=payload.dataset_name,
                        limit=payload.limit,
                        tier_override=payload.tier_override,
                        run_id=run_id,
                    )
            except Exception as exc:
                logger.warning("Background eval run %s failed: %s", run_id, sanitize_secret(exc))

        _spawn(_run_eval())

        return EvalReplayResponse(
            run_id=run_id,
            status="PENDING",
            dataset_name=payload.dataset_name,
            started_at=datetime.now(timezone.utc),
        )

    # ------------------------------------------------------------------
    # 5. GET /internal/health
    # ------------------------------------------------------------------
    @app.get(
        "/internal/health",
        response_model=InternalHealthResponse,
        dependencies=[Depends(verify_internal_token)],
    )
    async def internal_health(request: Request):
        store_inst = request.app.state.store
        db_ok = True
        queue_depth = 0
        try:
            db_ok, queue_depth = await store_inst.health_check()
        except Exception:
            db_ok = False

        llm_status = "ok" if (settings.has_primary_llm or settings.has_secondary_llm or settings.has_ollama) else "degraded"
        overall = "ok" if (db_ok and llm_status == "ok") else ("degraded" if db_ok else "error")

        body = InternalHealthResponse(
            status=overall,
            worker="ok" if db_ok else "degraded",
            database="ok" if db_ok else "error",
            llm=llm_status,  # type: ignore[arg-type]
            embedding_model=settings.embedding_model_label,
            queue_depth=queue_depth,
            uptime_seconds=round(time.monotonic() - getattr(request.app.state, "started_at", time.monotonic()), 2),
        )
        return JSONResponse(status_code=200 if db_ok else 503, content=body.model_dump())

    return app


app = create_app()
