"""Signal Triage Noise Gate (Red-Line #6).

Drops low-signal chatter ('LGTM', '<20 char bot pings', JSON bot-spam payloads)
and collapses consecutive identical/timestamp-ticking log lines into
`<line> [repeated Nx]` prior to chunking and LLM extraction.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from app.config import load_constants

_CONSTANTS = load_constants().get("ingestion", {})
MIN_CHARS: int = int(_CONSTANTS.get("signal_triage_min_chars", 20))
DROP_EXACT: frozenset[str] = frozenset(
    str(x).strip().lower()
    for x in _CONSTANTS.get(
        "signal_triage_drop_exact",
        ["lgtm", "ok", "ack", "thanks", "thank you", "+1", "approved", "ping", "pong", "nice", "sgtm"],
    )
)

_ACK_ONLY_RE = re.compile(
    r"^(?:lgtm|sgtm|ok(?:ay)?|ack|approved?|thanks?(?:\s+you)?|\+1|👍|👌|✅|ping|pong|nice|done|noted|"
    r"ship\s+it|looks\s+good(?:\s+to\s+me)?|sounds\s+good(?:\s+to\s+me)?|bump|following|up)[!.?\s]*$",
    re.IGNORECASE,
)
_BOT_PREFIX_RE = re.compile(r"^(?:@?\w*bot\b|\[bot\]|build\s+started|ci\s+ping|heartbeat)\b", re.IGNORECASE)
_ISO_PREFIX_RE = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+")
_HEALTHCHECK_LINE_RE = re.compile(r"^(?:get\s+)?/health(?:check)?\b.*\b200\b|^healthcheck\s+200\s+ok$", re.IGNORECASE)


@dataclass(frozen=True)
class TriageResult:
    dropped: bool
    reason: str | None
    cleaned_text: str
    collapsed_lines: int
    dropped_lines: int
    original_chars: int
    cleaned_chars: int


def _is_low_signal_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    norm = stripped.lower().rstrip(".!?").strip()
    if norm in DROP_EXACT:
        return True
    if _ACK_ONLY_RE.match(stripped):
        return True
    return False


def _normalize_for_dedup(line: str) -> str:
    no_ts = _ISO_PREFIX_RE.sub("", line.strip())
    return re.sub(r"\s+", " ", no_ts)


def _is_json_bot_spam(text: str) -> bool:
    """Detect JSON webhook payloads containing strictly bot acks/pings (e.g., synthetic_trap_03)."""
    stripped = text.strip()
    if not (stripped.startswith("{") or stripped.startswith("[")):
        return False
    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError:
        return False

    events: list[dict] = []
    if isinstance(payload, list):
        events = [item for item in payload if isinstance(item, dict)]
    elif isinstance(payload, dict) and isinstance(payload.get("events"), list):
        events = [item for item in payload["events"] if isinstance(item, dict)]
    elif isinstance(payload, dict) and "message" in payload:
        events = [payload]
    else:
        return False

    if not events:
        return False

    for evt in events:
        author = str(evt.get("author") or evt.get("sender") or evt.get("user") or "").lower()
        msg = str(evt.get("message") or evt.get("text") or evt.get("body") or "").strip()
        is_bot = "bot" in author or bool(_BOT_PREFIX_RE.match(author))
        if not (is_bot and (_is_low_signal_line(msg) or len(msg) < MIN_CHARS)):
            return False
    return True


def collapse_duplicate_lines(text: str) -> tuple[str, int]:
    """Collapse consecutive identical (modulo leading ISO timestamp) log lines."""
    lines = text.splitlines()
    output: list[str] = []
    collapsed = 0
    i = 0
    n = len(lines)

    while i < n:
        current = lines[i]
        if not current.strip():
            output.append("")
            i += 1
            continue

        key = _normalize_for_dedup(current)
        run = 1
        while i + run < n:
            nxt = lines[i + run]
            if not nxt.strip():
                break
            if _normalize_for_dedup(nxt) != key:
                break
            run += 1

        if run > 1:
            output.append(f"{current} [repeated {run}x]")
            collapsed += run - 1
        else:
            output.append(current)
        i += run

    return "\n".join(output).strip(), collapsed


def triage_signal(raw_input: str) -> TriageResult:
    """Filter low-signal noise before chunking, embedding, and DB persistence."""
    original = raw_input if isinstance(raw_input, str) else ""
    original_chars = len(original)
    trimmed = original.strip()

    if not trimmed:
        return TriageResult(True, "EMPTY_PAYLOAD", "", 0, 0, original_chars, 0)

    if _is_low_signal_line(trimmed):
        return TriageResult(True, "LOW_SIGNAL_ACK", "", 0, 1, original_chars, 0)

    if _is_json_bot_spam(trimmed):
        return TriageResult(True, "JSON_BOT_SPAM", "", 0, 1, original_chars, 0)

    if len(trimmed) < MIN_CHARS and (_BOT_PREFIX_RE.match(trimmed) or "\n" not in trimmed):
        return TriageResult(True, "SHORT_BOT_PING", "", 0, 1, original_chars, 0)

    # Filter standalone low-signal ack lines inside multi-line webhook logs while preserving headers/content
    kept_lines: list[str] = []
    dropped_lines = 0
    for line in trimmed.splitlines():
        if _is_low_signal_line(line):
            dropped_lines += 1
            continue
        kept_lines.append(line)

    if not any(line.strip() for line in kept_lines):
        return TriageResult(True, "LOW_SIGNAL_ACK", "", 0, dropped_lines, original_chars, 0)

    collapsed_text, collapsed_count = collapse_duplicate_lines("\n".join(kept_lines))

    # Drop if only repeated healthchecks remain
    non_empty = [ln.strip() for ln in collapsed_text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    if non_empty and all(_HEALTHCHECK_LINE_RE.match(re.sub(r"\s*\[repeated \d+x\]$", "", ln)) for ln in non_empty):
        return TriageResult(True, "HEALTHCHECK_NOISE_ONLY", "", collapsed_count, dropped_lines, original_chars, 0)

    return TriageResult(
        dropped=False,
        reason=None,
        cleaned_text=collapsed_text,
        collapsed_lines=collapsed_count,
        dropped_lines=dropped_lines,
        original_chars=original_chars,
        cleaned_chars=len(collapsed_text),
    )
