#!/usr/bin/env python3
"""Veridex — Throttled Sample Corpus Seed Runner.

Walks database/seeds/sample_corpus/ (architecture, changelogs, incidents,
policies, synthetic_traps) and submits documents to the Express Gateway via
POST /api/v1/ingest/paste using strictly standard-library Python.

Features:
- Batch throttling aligned with PRD v3.1 (default batch size: 5 items/batch)
- Configurable per-batch delay (--delay-seconds)
- Dry-run mode (--dry-run) for CI/static validation without a live server
- Workspace & API key resolved cleanly from env var (never hardcoded secrets)
- Idempotent ingestion summary reporting
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_CORPUS_DIR = Path(__file__).resolve().parent / "sample_corpus"
ALLOWED_EXTENSIONS = {".md", ".txt", ".json"}
CATEGORY_ORDER = (
    "architecture",
    "changelogs",
    "incidents",
    "policies",
    "synthetic_traps",
)
DEFAULT_BATCH_SIZE = 5
EVENT_TS_RE = re.compile(r"event_timestamp:\s*([0-9T:\-\.\+Z]+)", re.IGNORECASE)
SCOPE_RE = re.compile(r"access_scope:\s*(public|internal|restricted)", re.IGNORECASE)
TITLE_RE = re.compile(r"^#\s+(.+)$", re.MULTILINE)


@dataclass(frozen=True)
class SeedDocument:
    path: Path
    category: str
    source_uri: str
    title: str
    content: str
    content_hash: str
    access_scope: str
    event_timestamp: str | None
    estimated_chunks: int


def estimate_chunks(text: str, chunk_chars: int = 2000, overlap_chars: int = 200) -> int:
    if not text:
        return 0
    if len(text) <= chunk_chars:
        return 1
    step = max(chunk_chars - overlap_chars, 1)
    return 1 + ((len(text) - chunk_chars + step - 1) // step)


def parse_document_metadata(path: Path, category: str, text: str) -> SeedDocument:
    rel_posix = f"{category}/{path.name}"
    source_uri = f"seed://sample_corpus/{rel_posix}"
    title = path.stem.replace("_", " ").replace("-", " ").title()
    access_scope = "restricted" if category == "synthetic_traps" else "internal"
    event_timestamp: str | None = None

    if path.suffix.lower() == ".json":
        try:
            payload = json.loads(text)
            if isinstance(payload, dict):
                title = str(payload.get("title") or title)
                event_timestamp = payload.get("event_timestamp") or payload.get("timestamp")
                if payload.get("access_scope") in {"public", "internal", "restricted"}:
                    access_scope = payload["access_scope"]
        except json.JSONDecodeError:
            pass
    else:
        head = "\n".join(text.splitlines()[:20])
        title_match = TITLE_RE.search(head)
        if title_match:
            title = title_match.group(1).strip()
        ts_match = EVENT_TS_RE.search(head)
        if ts_match:
            event_timestamp = ts_match.group(1).strip()
        scope_match = SCOPE_RE.search(head)
        if scope_match:
            access_scope = scope_match.group(1).lower()

    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return SeedDocument(
        path=path,
        category=category,
        source_uri=source_uri,
        title=title[:250],
        content=text,
        content_hash=digest,
        access_scope=access_scope,
        event_timestamp=event_timestamp,
        estimated_chunks=estimate_chunks(text),
    )


def discover_documents(corpus_dir: Path) -> list[SeedDocument]:
    if not corpus_dir.is_dir():
        raise FileNotFoundError(f"Corpus directory not found: {corpus_dir}")

    docs: list[SeedDocument] = []
    for category in CATEGORY_ORDER:
        sub_dir = corpus_dir / category
        if not sub_dir.is_dir():
            continue
        for file_path in sorted(sub_dir.iterdir()):
            if not file_path.is_file():
                continue
            if file_path.suffix.lower() not in ALLOWED_EXTENSIONS:
                continue
            text = file_path.read_text(encoding="utf-8")
            if not text.strip():
                continue
            docs.append(parse_document_metadata(file_path, category, text))
    return docs


def post_json(url: str, payload: dict[str, Any], api_key: str, timeout: float = 25.0) -> tuple[int, dict[str, Any]]:
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-API-Key": api_key,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {"error": raw[:300]}
        return exc.code, parsed


def chunk_batches(items: list[SeedDocument], max_chunks_per_batch: int) -> list[list[SeedDocument]]:
    batches: list[list[SeedDocument]] = []
    current: list[SeedDocument] = []
    current_chunks = 0
    for doc in items:
        if current and current_chunks + doc.estimated_chunks > max_chunks_per_batch:
            batches.append(current)
            current = []
            current_chunks = 0
        current.append(doc)
        current_chunks += doc.estimated_chunks
    if current:
        batches.append(current)
    return batches


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Veridex throttled corpus seed runner")
    parser.add_argument(
        "--corpus-dir",
        type=Path,
        default=DEFAULT_CORPUS_DIR,
        help="Path to sample_corpus directory",
    )
    parser.add_argument(
        "--gateway-url",
        default=os.environ.get("VERIDEX_GATEWAY_URL", "http://localhost:4000"),
        help="Express Gateway base URL",
    )
    parser.add_argument(
        "--api-key-env",
        default="VERIDEX_API_KEY",
        help="Environment variable holding the workspace API key",
    )
    parser.add_argument(
        "--workspace",
        default="prod-core",
        help="Target workspace name tag (sent in metadata for observability)",
    )
    parser.add_argument(
        "--workspace-id",
        default=os.environ.get("VERIDEX_WORKSPACE_ID", ""),
        help="Optional target workspace UUID",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help="Maximum estimated chunks per throttled batch (PRD v3.1 default: 5)",
    )
    parser.add_argument(
        "--delay-seconds",
        type=float,
        default=2.0,
        help="Sleep delay in seconds between throttled batches",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Discover and validate corpus without sending HTTP requests",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.batch_size < 1:
        print("ERROR: --batch-size must be >= 1", file=sys.stderr)
        return 2
    if args.delay_seconds < 0:
        print("ERROR: --delay-seconds must be >= 0", file=sys.stderr)
        return 2

    docs = discover_documents(args.corpus_dir)
    if not docs:
        print(f"ERROR: No seed documents discovered in {args.corpus_dir}", file=sys.stderr)
        return 1

    counts: dict[str, int] = {cat: 0 for cat in CATEGORY_ORDER}
    total_chunks = 0
    for doc in docs:
        counts[doc.category] = counts.get(doc.category, 0) + 1
        total_chunks += doc.estimated_chunks

    batches = chunk_batches(docs, args.batch_size)
    print(f"Discovered {len(docs)} documents (~{total_chunks} est. chunks) across {len(batches)} throttled batches:")
    for cat in CATEGORY_ORDER:
        print(f"  - {cat}: {counts.get(cat, 0)}")

    if args.dry_run:
        print("Dry-run mode enabled: no HTTP requests sent.")
        return 0

    api_key = os.environ.get(args.api_key_env, "").strip()
    if not api_key:
        print(f"ERROR: Environment variable '{args.api_key_env}' is empty or unset.", file=sys.stderr)
        return 2

    endpoint = f"{args.gateway_url.rstrip('/')}/api/v1/ingest/paste"
    accepted = 0
    dropped = 0
    failed = 0

    for idx, batch in enumerate(batches, start=1):
        print(f"[Batch {idx}/{len(batches)}] Submitting {len(batch)} document(s)...")
        for doc in batch:
            payload: dict[str, Any] = {
                "title": doc.title,
                "source_uri": doc.source_uri,
                "content": doc.content,
                "access_scope": doc.access_scope,
                "metadata": {
                    "category": doc.category,
                    "workspace_name": args.workspace,
                    "seed_hash": doc.content_hash[:16],
                },
            }
            if args.workspace_id:
                payload["workspace_id"] = args.workspace_id
            if doc.event_timestamp:
                payload["event_timestamp"] = doc.event_timestamp

            status, body = post_json(endpoint, payload, api_key)
            if status in (200, 202):
                if body.get("dropped"):
                    dropped += 1
                    print(f"  DROP {status} {doc.source_uri} ({body.get('reason', 'noise')})")
                else:
                    accepted += 1
                    print(f"  OK   {status} {doc.source_uri} job_id={body.get('job_id', 'n/a')}")
            else:
                failed += 1
                print(f"  FAIL {status} {doc.source_uri} {body.get('error', body)}", file=sys.stderr)

        if idx < len(batches) and args.delay_seconds > 0:
            time.sleep(args.delay_seconds)

    print(f"Summary: accepted={accepted} dropped={dropped} failed={failed} total={len(docs)}")
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
