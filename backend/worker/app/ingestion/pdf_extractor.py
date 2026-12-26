"""Optional PyMuPDF PDF extraction (PRD P2, max 50 pages)."""

from __future__ import annotations

import base64

MAX_PDF_PAGES = 50


def extract_pdf_text(raw_content: str | bytes) -> tuple[str, int]:
    """Extract plain text from a PDF payload (bytes or base64 string).

    Returns (text, page_count). Raises RuntimeError if PyMuPDF is unavailable.
    """
    try:
        import fitz  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "PDF extraction requires optional dependency 'pymupdf' (pip install pymupdf)."
        ) from exc

    if isinstance(raw_content, str):
        # Support either base64-encoded PDF or already-decoded text fallback
        if raw_content.startswith("%PDF-"):
            pdf_bytes = raw_content.encode("latin-1", errors="ignore")
        else:
            try:
                pdf_bytes = base64.b64decode(raw_content, validate=True)
            except Exception:
                return raw_content, 1
    else:
        pdf_bytes = raw_content

    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        page_count = min(len(doc), MAX_PDF_PAGES)
        pages: list[str] = []
        for idx in range(page_count):
            page_text = doc[idx].get_text("text").strip()
            if page_text:
                pages.append(f"## Page {idx + 1}\n{page_text}")
        return "\n\n".join(pages), page_count
