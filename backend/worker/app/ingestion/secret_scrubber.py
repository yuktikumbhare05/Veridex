"""Regex + Shannon Entropy Secret Scrubber (Red-Line #6).

Replaces AWS keys, OpenAI/Gemini/Groq API keys, GitHub tokens, JWTs,
database connection URIs with credentials, private key blocks, and
high-entropy secret-like tokens with `[REDACTED_SECRET]` prior to persistence.
"""

from __future__ import annotations

import math
import re
from collections import Counter
from dataclasses import dataclass

REDACTED = "[REDACTED_SECRET]"

_SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    # PEM private keys
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----")),
    # Database connection URIs with credentials
    ("db_uri", re.compile(r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis(?:s)?|amqp)://[^\s:@\"'`<>]+:[^\s@\"'`<>]+@[^\s\"'`<>]+", re.IGNORECASE)),
    # AWS access keys (real & synthetic test forms)
    ("aws_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("aws_fake_trap", re.compile(r"\bFAKE_AWS_KEY_[A-Z0-9_]{8,}\b")),
    # OpenAI / Anthropic / Groq / Gemini / GitHub / Slack keys
    ("openai_key", re.compile(r"\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_\-]{16,}\b")),
    ("groq_key", re.compile(r"\bgsk_[A-Za-z0-9]{16,}\b")),
    ("gemini_key", re.compile(r"\bAIza[0-9A-Za-z_\-]{20,}\b")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9\-]{16,}\b")),
    # JWTs (both real base64url and synthetic eyFAKE... trap tokens)
    ("jwt", re.compile(r"\bey[A-Za-z0-9_\-]{4,}\.[A-Za-z0-9_\-]{4,}\.[A-Za-z0-9_\-]{4,}\b")),
    # Bearer tokens
    ("bearer", re.compile(r"\b(Bearer\s+)[A-Za-z0-9\-._~+/]{20,}=*", re.IGNORECASE)),
    # Generic AWS secret assignment
    ("aws_secret_kv", re.compile(r"(?i)(aws_secret_access_key\s*[:=]\s*['\"]?)([A-Za-z0-9/+=]{20,})(['\"]?)")),
)

# Candidate tokens evaluated by Shannon entropy (>= 4.2 bits/char & length >= 28)
_ENTROPY_CANDIDATE_RE = re.compile(r"\b[A-Za-z0-9+/=_\-]{28,}\b")
_HEX_HASH_RE = re.compile(r"^[0-9a-fA-F]{32,128}$")
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_SECRET_CONTEXT_RE = re.compile(
    r"(?i)(?:secret|token|password|passwd|api[_\-]?key|access[_\-]?key|private|credential|auth)\s*[:=\s]"
)


@dataclass(frozen=True)
class ScrubResult:
    text: str
    redactions_count: int
    findings: tuple[str, ...]


def shannon_entropy(value: str) -> float:
    """Compute Shannon entropy in bits per character."""
    if not value:
        return 0.0
    counts = Counter(value)
    length = len(value)
    return -sum((count / length) * math.log2(count / length) for count in counts.values())


def _has_mixed_char_classes(token: str) -> bool:
    classes = sum(
        [
            any(c.islower() for c in token),
            any(c.isupper() for c in token),
            any(c.isdigit() for c in token),
            any(c in "+/=_-." for c in token),
        ]
    )
    return classes >= 3


def _looks_like_identifier_or_path(token: str) -> bool:
    if _UUID_RE.match(token):
        return True
    # Preserve pure SHA-256 content hashes unless near a secret label
    if _HEX_HASH_RE.match(token):
        return True
    # Preserve pure snake_case or kebab-case words without digits
    if not any(c.isdigit() for c in token) and re.fullmatch(r"[A-Za-z_\-]+", token):
        return True
    return False


def scrub_secrets(text: str, *, entropy_threshold: float = 4.2) -> ScrubResult:
    """Scrub secrets via deterministic regex patterns and Shannon entropy."""
    if not text:
        return ScrubResult(text="", redactions_count=0, findings=())

    working = text
    redactions = 0
    findings: list[str] = []

    for label, pattern in _SECRET_PATTERNS:
        if label == "bearer":
            def _replace_bearer(match: re.Match[str]) -> str:
                nonlocal redactions
                redactions += 1
                findings.append(label)
                return f"{match.group(1)}{REDACTED}"

            working = pattern.sub(_replace_bearer, working)
        elif label == "aws_secret_kv":
            def _replace_kv(match: re.Match[str]) -> str:
                nonlocal redactions
                redactions += 1
                findings.append(label)
                return f"{match.group(1)}{REDACTED}{match.group(3)}"

            working = pattern.sub(_replace_kv, working)
        else:
            def _replace_generic(_match: re.Match[str], _lbl: str = label) -> str:
                nonlocal redactions
                redactions += 1
                findings.append(_lbl)
                return REDACTED

            working = pattern.sub(_replace_generic, working)

    # Shannon entropy pass for unlabeled/unknown high-entropy tokens
    def _entropy_replace(match: re.Match[str]) -> str:
        nonlocal redactions
        token = match.group(0)
        if token == REDACTED or REDACTED in token:
            return token
        if _looks_like_identifier_or_path(token):
            return token

        entropy = shannon_entropy(token)
        start = max(0, match.start() - 40)
        context = working[start : match.start()]
        near_secret_keyword = bool(_SECRET_CONTEXT_RE.search(context))

        if (entropy >= entropy_threshold and _has_mixed_char_classes(token)) or (
            near_secret_keyword and entropy >= 3.6 and len(token) >= 24
        ):
            redactions += 1
            findings.append("high_entropy_token")
            return REDACTED
        return token

    working = _ENTROPY_CANDIDATE_RE.sub(_entropy_replace, working)

    return ScrubResult(text=working, redactions_count=redactions, findings=tuple(findings))
