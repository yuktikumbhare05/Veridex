"""Structure-aware contextual chunker with UTC relative-date anchoring.

Aligns to contracts/constants.json:
- chunk_size_tokens = 500
- chunk_overlap_tokens = 50
- max_chunks_per_document = 300
- Prepends `[Doc: file | EventTime: UTC | Section: heading]` to every chunk.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from app.config import settings

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
_EVENT_TS_META_RE = re.compile(r"event_timestamp:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9:\.\+\-Z]+)", re.IGNORECASE)
_RELATIVE_DATE_RE = re.compile(
    r"\b(yesterday|today|tomorrow|last\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|"
    r"last\s+week|next\s+week)\b",
    re.IGNORECASE,
)
_WEEKDAYS = {
    "monday": 0,
    "tuesday": 1,
    "wednesday": 2,
    "thursday": 3,
    "friday": 4,
    "saturday": 5,
    "sunday": 6,
}


@dataclass(frozen=True)
class ChunkRecord:
    chunk_index: int
    content: str
    raw_content: str
    content_hash: str
    token_count: int
    section_heading: str
    metadata: dict[str, Any]


def estimate_tokens(text: str) -> int:
    """Fast deterministic token approximation (~4 chars per token / whitespace split)."""
    if not text:
        return 0
    return max(len(text.split()), (len(text) + 3) // 4)


def ensure_utc(dt: datetime | None) -> datetime:
    if dt is None:
        return datetime.now(timezone.utc)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def extract_event_timestamp(text: str, explicit_ts: datetime | None = None) -> tuple[datetime, str]:
    """Return (UTC event timestamp, temporal_confidence)."""
    if explicit_ts is not None:
        return ensure_utc(explicit_ts), "HIGH"

    head = "\n".join(text.splitlines()[:25])
    match = _EVENT_TS_META_RE.search(head)
    if match:
        raw = match.group(1).strip().replace(" ", "T")
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            return ensure_utc(datetime.fromisoformat(raw)), "HIGH"
        except ValueError:
            pass

    return datetime.now(timezone.utc), "LOW"


def anchor_relative_dates(text: str, reference_utc: datetime) -> str:
    """Annotate relative dates ('yesterday', 'last Monday', etc.) with UTC ISO dates."""
    ref = ensure_utc(reference_utc).date()

    def _replace(match: re.Match[str]) -> str:
        phrase = match.group(0)
        low = re.sub(r"\s+", " ", phrase.lower())
        resolved = None
        if low == "today":
            resolved = ref
        elif low == "yesterday":
            resolved = ref - timedelta(days=1)
        elif low == "tomorrow":
            resolved = ref + timedelta(days=1)
        elif low == "last week":
            resolved = ref - timedelta(days=7)
        elif low == "next week":
            resolved = ref + timedelta(days=7)
        elif low.startswith("last "):
            day_name = low.split(" ", 1)[1]
            target_wd = _WEEKDAYS.get(day_name)
            if target_wd is not None:
                delta = (ref.weekday() - target_wd) % 7
                if delta == 0:
                    delta = 7
                resolved = ref - timedelta(days=delta)

        if resolved is None:
            return phrase
        return f"{phrase} [UTC: {resolved.isoformat()}]"

    return _RELATIVE_DATE_RE.sub(_replace, text)


def _split_by_headings(text: str, default_heading: str = "Document") -> list[tuple[str, str]]:
    """Split Markdown/plain text into (section_heading, body_text) pairs."""
    sections: list[tuple[str, str]] = []
    heading_stack: list[tuple[int, str]] = []
    buffer: list[str] = []

    def _flush() -> None:
        body = "\n".join(buffer).strip()
        if body:
            label = " > ".join(h for _, h in heading_stack) if heading_stack else default_heading
            sections.append((label, body))
        buffer.clear()

    for line in text.splitlines():
        match = _HEADING_RE.match(line)
        if match:
            _flush()
            level = len(match.group(1))
            title = match.group(2).strip()
            while heading_stack and heading_stack[-1][0] >= level:
                heading_stack.pop()
            heading_stack.append((level, title))
            buffer.append(line)
        else:
            buffer.append(line)

    _flush()
    if not sections and text.strip():
        sections.append((default_heading, text.strip()))
    return sections


def _split_section_with_overlap(text: str, chunk_size_tokens: int, overlap_tokens: int) -> list[str]:
    """Split a section into token-bounded chunks preserving paragraph boundaries and overlap."""
    if estimate_tokens(text) <= chunk_size_tokens:
        return [text.strip()]

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    units: list[str] = []
    for para in paragraphs:
        if estimate_tokens(para) <= chunk_size_tokens:
            units.append(para)
        else:
            # Break oversized paragraph by words
            words = para.split()
            max_words = max(1, chunk_size_tokens)
            for idx in range(0, len(words), max_words):
                units.append(" ".join(words[idx : idx + max_words]))

    chunks: list[str] = []
    current_parts: list[str] = []
    current_tokens = 0

    for unit in units:
        unit_tokens = estimate_tokens(unit)
        if current_parts and current_tokens + unit_tokens > chunk_size_tokens:
            chunk_text = "\n\n".join(current_parts).strip()
            chunks.append(chunk_text)
            # Carry trailing overlap words into next chunk
            if overlap_tokens > 0:
                tail_words = chunk_text.split()[-overlap_tokens:]
                overlap_text = " ".join(tail_words)
                current_parts = [overlap_text] if overlap_text else []
                current_tokens = estimate_tokens(overlap_text)
            else:
                current_parts = []
                current_tokens = 0
        current_parts.append(unit)
        current_tokens += unit_tokens

    if current_parts:
        chunks.append("\n\n".join(current_parts).strip())
    return [c for c in chunks if c]


def chunk_document(
    text: str,
    *,
    source_uri: str,
    title: str | None = None,
    event_timestamp: datetime | None = None,
    chunk_size_tokens: int | None = None,
    chunk_overlap_tokens: int | None = None,
    max_chunks: int | None = None,
    anchor_dates: bool = True,
) -> list[ChunkRecord]:
    """Produce contextual, deterministically hashed chunks (<= max_chunks)."""
    size = chunk_size_tokens or settings.chunk_size_tokens
    overlap = chunk_overlap_tokens if chunk_overlap_tokens is not None else settings.chunk_overlap_tokens
    cap = max_chunks or settings.max_chunks_per_document

    event_utc, temporal_conf = extract_event_timestamp(text, event_timestamp)
    event_iso = event_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    doc_label = (title or source_uri.rsplit("/", 1)[-1] or source_uri).strip()

    processed = anchor_relative_dates(text, event_utc) if anchor_dates else text
    sections = _split_by_headings(processed, default_heading=doc_label)

    records: list[ChunkRecord] = []
    for section_heading, body in sections:
        parts = _split_section_with_overlap(body, size, overlap)
        for part in parts:
            if len(records) >= cap:
                return records
            contextual_header = f"[Doc: {doc_label} | EventTime: {event_iso} | Section: {section_heading}]"
            contextual_text = f"{contextual_header}\n{part}"
            digest = hashlib.sha256(contextual_text.encode("utf-8")).hexdigest()
            records.append(
                ChunkRecord(
                    chunk_index=len(records),
                    content=contextual_text,
                    raw_content=part,
                    content_hash=digest,
                    token_count=estimate_tokens(contextual_text),
                    section_heading=section_heading,
                    metadata={
                        "source_uri": source_uri,
                        "title": doc_label,
                        "section_heading": section_heading,
                        "event_timestamp": event_iso,
                        "temporal_confidence": temporal_conf,
                    },
                )
            )

    return records
