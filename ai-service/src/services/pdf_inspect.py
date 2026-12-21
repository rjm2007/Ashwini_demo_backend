"""Cheap PDF sanity checks run before a PDF is stored (backend) and at Act 1 start.

Uses pypdf (already installed) and falls back to PyMuPDF for files pypdf cannot read.
Nothing here renders pages, so a 300-page PDF is checked in milliseconds.
"""

from __future__ import annotations

import io
import logging

from ..config import settings

logger = logging.getLogger("pdf_inspect")

NOT_READABLE = "This file is not a readable PDF"
PASSWORD_PROTECTED = "This PDF is password-protected"


def too_many_pages_reason(limit: int) -> str:
    return f"This PDF has more than {limit} pages"


def _inspect_pypdf(data: bytes) -> dict:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data), strict=False)
    encrypted = bool(reader.is_encrypted)
    if encrypted:
        # Owner-password-only PDFs (print/copy restrictions) open with an empty
        # password and are fine. Only a PDF that needs a password to open is refused.
        try:
            opened = reader.decrypt("")
        except Exception:  # pylint: disable=broad-except
            opened = 0
        if not opened:
            return {"pages": None, "encrypted": True, "needs_password": True}
    return {"pages": len(reader.pages), "encrypted": encrypted, "needs_password": False}


def _inspect_pymupdf(data: bytes) -> dict:
    import pymupdf

    doc = pymupdf.open(stream=data, filetype="pdf")
    try:
        needs_password = bool(doc.needs_pass)
        return {
            "pages": None if needs_password else doc.page_count,
            "encrypted": bool(doc.is_encrypted) or needs_password,
            "needs_password": needs_password,
        }
    finally:
        doc.close()


def inspect_pdf_bytes(data: bytes, max_pages: int | None = None) -> dict:
    """Return {ok, pages, encrypted, reason}. reason is user-readable when ok is false."""
    limit = int(max_pages or settings.max_pdf_pages)
    if not data or b"%PDF" not in data[:1024]:
        return {"ok": False, "pages": None, "encrypted": False, "reason": NOT_READABLE}

    info: dict | None = None
    for fn in (_inspect_pypdf, _inspect_pymupdf):
        try:
            info = fn(data)
            break
        except Exception as exc:  # pylint: disable=broad-except
            logger.info("pdf inspect via %s failed: %s", fn.__name__, exc)
    if info is None:
        return {"ok": False, "pages": None, "encrypted": False, "reason": NOT_READABLE}

    if info["needs_password"]:
        return {"ok": False, "pages": None, "encrypted": True, "reason": PASSWORD_PROTECTED}
    pages = info["pages"]
    if not pages:
        return {"ok": False, "pages": 0, "encrypted": info["encrypted"], "reason": NOT_READABLE}
    if pages > limit:
        return {"ok": False, "pages": pages, "encrypted": info["encrypted"], "reason": too_many_pages_reason(limit)}
    return {"ok": True, "pages": pages, "encrypted": info["encrypted"], "reason": None}
