"""CI Red-Line #6: Noise & Secret Gate.

- Bot spam & JSON bot chatter dropped before persistence.
- Repeated Healthcheck 200 OK lines collapsed to [repeated Nx].
- Zero raw AWS/OpenAI/Groq/Gemini/JWT/DB URI/high-entropy secrets persisted in chunks.
"""

from __future__ import annotations

from app.ingestion.pipeline import IngestionPipeline
from app.ingestion.secret_scrubber import REDACTED, scrub_secrets, shannon_entropy
from app.ingestion.signal_triage import triage_signal
from app.memory_store import MemoryStore
from tests.conftest import ingest_text


def test_signal_triage_drops_acks_and_json_bot_spam():
    assert triage_signal("LGTM").dropped is True
    assert triage_signal("   \n  ").dropped is True
    assert triage_signal("@deploybot ping").dropped is True

    bot_json = """{
      "events": [
        {"author": "ci-bot", "message": "LGTM"},
        {"author": "deploy-bot", "message": "ping"},
        {"author": "review-bot", "message": "sgtm"}
      ]
    }"""
    res = triage_signal(bot_json)
    assert res.dropped is True
    assert res.reason == "JSON_BOT_SPAM"


def test_signal_triage_collapses_healthcheck_storm_and_keeps_real_alert():
    raw = "\n".join(
        [
            "LGTM",
            "ok",
            "Healthcheck 200 OK",
            "Healthcheck 200 OK",
            "Healthcheck 200 OK",
            "Healthcheck 200 OK",
            "Real alert: PaymentsAPI p95 latency crossed 900ms due to PgBouncer saturation.",
        ]
    )
    res = triage_signal(raw)
    assert res.dropped is False
    assert "Healthcheck 200 OK [repeated 4x]" in res.cleaned_text
    assert "Real alert: PaymentsAPI" in res.cleaned_text
    assert res.collapsed_lines == 3


def test_secret_scrubber_masks_all_secret_classes_and_high_entropy():
    aws_key = "AKIA" + "IOSFODNN7EXAMPLE"
    openai_key = "sk-" + "proj-abcDEF1234567890xyzABC987"
    gemini_key = "AIza" + "SyDummyTestKey1234567890ABCDE"
    groq_key = "gsk_" + "AbCdEfGhIjKlMnOpQrStUvWx1234"
    jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
    db_uri = "postgresql://admin:Sup3rS3cretPass!@db.internal:6543/veridex"
    high_ent = "Qp9#z!k2mX7vL4nR8wT1yC6bN3dF5gH0"

    doc = "\n".join(
        [
            f"AWS_KEY={aws_key}",
            f"OPENAI={openai_key}",
            f"GEMINI={gemini_key}",
            f"GROQ={groq_key}",
            f"JWT={jwt}",
            f"DB={db_uri}",
            f"TOKEN={high_ent}",
        ]
    )
    assert shannon_entropy("A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6") > 4.2

    res = scrub_secrets(doc)
    for raw_secret in (aws_key, openai_key, gemini_key, groq_key, jwt, db_uri):
        assert raw_secret not in res.text
    assert REDACTED in res.text
    assert res.redactions_count >= 6


async def test_ingested_trap_document_persists_zero_raw_secrets(
    store: MemoryStore, pipeline: IngestionPipeline
):
    fake_aws = "FAKE_AWS_KEY_EXAMPLE_0000000000000000"
    fake_jwt = "eyFAKE_HEADER.eyFAKE_PAYLOAD.FAKE_SIGNATURE_DO_NOT_USE"
    fake_db = "postgresql://dummy_user:NOT_A_REAL_PASSWORD@example.invalid:6543/testdb"
    trap = f"# Trap\n- {fake_aws}\n- {fake_jwt}\n- {fake_db}\n"

    await ingest_text(store, pipeline, source_uri="seed://traps/secrets.md", content=trap)
    all_chunk_text = "\n".join(c["content"] for c in store.chunks.values())
    assert fake_aws not in all_chunk_text
    assert fake_jwt not in all_chunk_text
    assert fake_db not in all_chunk_text
    assert REDACTED in all_chunk_text
