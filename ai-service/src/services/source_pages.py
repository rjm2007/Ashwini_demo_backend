"""Correct the page number of each extracted coverage row.

The LLM extractor's page numbers are often off by one or two (it sees merged text).
The row's own words are in the PDF, so find them and use the page they are on.
Rows with a Docling bbox already have an exact page and are left alone.
"""
from __future__ import annotations

import re

_NON_WORD = re.compile(r"[^a-z0-9]+")


def _norm(text: str) -> str:
    return _NON_WORD.sub(" ", (text or "").lower()).strip()


def _best_page(quote: str, pages: dict[int, str], cited: int | None) -> int | None:
    words = _norm(quote).split()[:60]
    if len(words) < 3:
        return None
    order = sorted(pages, key=lambda p: (abs(p - cited) if cited else 0, p))
    for n in range(min(len(words), 24), 2, -1):
        for i in range(0, len(words) - n + 1):
            phrase = " ".join(words[i:i + n])
            for p in order:
                if phrase in pages[p]:
                    return p
    return None


def correct_source_pages(rows: list[dict], pages_text: list[dict] | None) -> int:
    """Fix source_reference.page in place. Returns how many rows changed."""
    pages = {int(p.get("page") or i + 1): _norm(p.get("text") or "") for i, p in enumerate(pages_text or []) if isinstance(p, dict)}
    if not pages:
        return 0
    fixed = 0
    for row in rows or []:
        ref = row.get("source_reference")
        if not isinstance(ref, dict) or ref.get("bbox"):
            continue
        quote = ref.get("text_reference") or row.get("coverage_name_raw") or ""
        cited = ref.get("page") if isinstance(ref.get("page"), int) else None
        page = _best_page(quote, pages, cited)
        if page and page != cited:
            ref["page"] = page
            fixed += 1
    return fixed
