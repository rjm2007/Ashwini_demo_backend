"""Call docling-serve and return structured document data for the pipeline."""

from __future__ import annotations

import json
import logging
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import requests

from ..config import settings

logger = logging.getLogger("docling_structure")

# One Docling conversion at a time for the whole process. Docling holds 2-3 GB while
# converting; two parallel conversions (2 ingest workers) can exhaust a 4 GB host.
_CONVERT_LOCK = threading.BoundedSemaphore(1)

_HEADING_LABELS = frozenset({
    "title", "section_header", "page_header", "caption", "footnote",
})


def parse_structured(pdf_bytes: bytes) -> dict[str, Any]:
    """Send PDF bytes to docling-serve; return pages_text, tree, md, etc.

    Short PDFs: one full-OCR call (unchanged). Long PDFs: page batches (see
    plan_batches) merged back into one Docling document, so Docling's memory
    does not grow with the page count.
    """
    with tempfile.NamedTemporaryFile(delete=False, suffix=".pdf") as tmp:
        tmp.write(pdf_bytes)
        tmp_path = Path(tmp.name)

    try:
        plan = plan_batches(pdf_bytes)
        if len(plan) == 1 and plan[0]["full"]:
            raw = _convert_with_retry(tmp_path)
        else:
            raws = []
            for b in plan:
                logger.info("[docling] batch pages %s-%s (%s)", b["start"], b["end"], "ocr" if b["ocr"] else "text layer")
                raws.append(_convert_with_retry(tmp_path, page_range=(b["start"], b["end"]), force_ocr=b["ocr"]))
            raw = _merge_raw(raws)
            raws.clear()
        structured = _extract_structure(raw)
        readable = _extract_readable_text(raw)
        return {
            **structured,
            "pages_text": _build_pages_text_with_tables(raw),
            "tables_by_page": _extract_tables_by_page(raw),
            "readable_text": readable,
            "plain_text": readable or _extract_plain_text(raw),
            "md_content": _extract_markdown(raw),
            "full_texts": _extract_full_texts(raw),
            "docling_batches": [{k: b[k] for k in ("start", "end", "ocr")} for b in plan],
        }
    finally:
        tmp_path.unlink(missing_ok=True)
        _release_docling_models()


def _release_docling_models() -> None:
    """Ask docling-serve to drop its loaded converters after each document.

    Docling keeps ~0.3-0.6 GB of per-run state after a conversion; on a 4 GB host
    that headroom matters to the other containers. The models reload on the next
    document (a few seconds). Best effort: a failure here never fails a parse.
    """
    try:
        url = f"{settings.docling_serve_url.rstrip('/')}/v1/clear/converters"
        requests.get(url, timeout=30)
    except Exception as exc:  # pylint: disable=broad-except
        logger.info("[docling] clear converters skipped: %s", exc)


def _wait_healthy(max_wait_s: float = 240.0) -> bool:
    deadline = time.monotonic() + max_wait_s
    while time.monotonic() < deadline:
        if check_health().get("ok"):
            return True
        time.sleep(5)
    return False


def _convert_with_retry(pdf_path: Path, **kwargs) -> dict:
    """One retry when docling-serve dropped the connection (crash/restart):
    wait until it is healthy again, then resend the same pages."""
    try:
        return _convert_pdf(pdf_path, **kwargs)
    except requests.ConnectionError as exc:
        logger.warning("[docling] connection lost (%s); waiting for docling to come back", exc)
        if not _wait_healthy():
            raise
        return _convert_pdf(pdf_path, **kwargs)


def _page_text_chars(pdf_bytes: bytes) -> list[int]:
    """Characters in each page's own text layer (0 for scanned pages)."""
    import pymupdf

    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        out = []
        for page in doc:
            t = page.get_text("text") or ""
            # A broken text layer (replacement chars / control bytes) counts as no text.
            bad = sum(1 for c in t if c == "\ufffd" or (ord(c) < 32 and c not in "\n\r\t"))
            out.append(0 if bad > max(5, len(t) // 20) else len(t.strip()))
        return out
    finally:
        doc.close()


def plan_batches(pdf_bytes: bytes) -> list[dict]:
    """Split a PDF into Docling calls.

    <= docling_single_call_max_pages: one call over the whole file with force_ocr
    (the behaviour every short warranty was validated with). Longer: consecutive
    pages with a usable text layer are converted from that layer without OCR
    (docling_batch_pages_text per call); pages without one are OCR'd
    (docling_batch_pages_ocr per call).
    """
    try:
        chars = _page_text_chars(pdf_bytes)
    except Exception as exc:  # pylint: disable=broad-except
        logger.warning("[docling] page text probe failed (%s); single call", exc)
        return [{"start": 1, "end": 0, "ocr": True, "full": True}]
    n = len(chars)
    if n <= settings.docling_single_call_max_pages:
        return [{"start": 1, "end": n, "ocr": True, "full": True}]
    plan: list[dict] = []
    for i, c in enumerate(chars, start=1):
        ocr = c < settings.docling_text_layer_min_chars
        limit = settings.docling_batch_pages_ocr if ocr else settings.docling_batch_pages_text
        last = plan[-1] if plan else None
        if last and last["ocr"] == ocr and last["end"] - last["start"] + 1 < limit:
            last["end"] = i
        else:
            plan.append({"start": i, "end": i, "ocr": ocr, "full": False})
    return plan


_REF_RE = re.compile(r'"#/(texts|tables|pictures|groups|key_value_items|form_items)/(\d+)"')
_MERGE_KINDS = ("texts", "tables", "pictures", "groups", "key_value_items", "form_items")


def _merge_raw(raws: list[dict]) -> dict:
    """Merge per-batch docling-serve responses into one response-shaped dict.

    Item lists are concatenated and every "#/<kind>/<n>" reference is shifted by
    the items already merged, so self_refs, parents and body children stay valid.
    Page numbers are absolute in page_range output, so they are kept as they are.
    """
    merged: dict = {k: [] for k in _MERGE_KINDS}
    merged["body"] = {"self_ref": "#/body", "children": [], "label": "unspecified", "name": "_root_"}
    merged["pages"] = {}
    mds, txts, secs = [], [], 0.0
    schema_name = None
    for raw in raws:
        doc = _unwrap_document(raw)
        schema_name = schema_name or doc.get("schema_name")
        offsets = {k: len(merged[k]) for k in _MERGE_KINDS}

        def shift(m: re.Match) -> str:
            return f'"#/{m.group(1)}/{int(m.group(2)) + offsets[m.group(1)]}"'

        part = json.loads(_REF_RE.sub(shift, json.dumps({k: doc.get(k) or [] for k in _MERGE_KINDS}
                                                         | {"body": doc.get("body") or {}})))
        for k in _MERGE_KINDS:
            merged[k].extend(part[k])
        merged["body"]["children"].extend((part["body"] or {}).get("children") or [])
        if isinstance(doc.get("pages"), dict):
            merged["pages"].update(doc["pages"])
        d = raw.get("document") if isinstance(raw.get("document"), dict) else {}
        mds.append(d.get("md_content") or "")
        txts.append(d.get("text_content") or "")
        secs += float(raw.get("processing_time") or 0)
    merged["schema_name"] = schema_name
    return {
        "document": {"json_content": merged, "md_content": "\n\n".join(m for m in mds if m),
                     "text_content": "\n\n".join(t for t in txts if t)},
        "status": "success" if all((r.get("status") or "success") == "success" for r in raws) else "partial_success",
        "processing_time": secs,
    }


def check_health() -> dict:
    base = settings.docling_serve_url.rstrip("/")
    with httpx.Client(timeout=10.0) as client:
        for path in ("/health", "/v1/health", "/"):
            try:
                r = client.get(f"{base}{path}")
                if r.status_code == 200:
                    return {"ok": True, "path": path}
            except httpx.HTTPError:
                continue
    return {"ok": False, "error": f"Not reachable at {base}"}


def convert_pages_text(pdf_path: Path) -> list[dict]:
    """Per-page text ([{page, text}]) from docling-serve /v1/convert/file (OCR tier)."""
    return _build_pages_text_with_tables(_convert_pdf(pdf_path))


def _convert_pdf(pdf_path: Path, page_range: tuple[int, int] | None = None, force_ocr: bool = True) -> dict:
    url = f"{settings.docling_serve_url.rstrip('/')}/v1/convert/file"
    logger.info("[docling] Sending %s to %s pages=%s force_ocr=%s", pdf_path.name, url, page_range or "all", force_ocr)
    form = [
        ("from_formats", "pdf"),
        ("to_formats", "json"),
        ("to_formats", "md"),
        ("to_formats", "text"),
        # Text-layer batches skip OCR entirely; OCR batches OCR the whole page.
        ("do_ocr", "true" if force_ocr else "false"),
        ("force_ocr", "true" if force_ocr else "false"),
        ("table_mode", "fast"),
        ("do_table_structure", "true"),
        ("pdf_backend", "docling_parse"),
        ("abort_on_error", "false"),
        # Picture crops are never used downstream (markdown uses placeholders);
        # generating them costs memory on picture-heavy manuals.
        ("include_images", "false"),
        ("image_export_mode", "placeholder"),
    ]
    if page_range:
        form += [("page_range", str(page_range[0])), ("page_range", str(page_range[1]))]
    with _CONVERT_LOCK, pdf_path.open("rb") as f:
        r = requests.post(
            url,
            files=[("files", (pdf_path.name, f, "application/pdf"))],
            data=form,
            timeout=600.0,
        )
    if r.status_code != 200:
        raise RuntimeError(f"Docling HTTP {r.status_code}: {r.text[:500]}")
    return r.json()


def _unwrap_document(api_response: dict) -> dict:
    if "document" in api_response:
        doc = api_response["document"]
        if isinstance(doc, dict):
            jc = doc.get("json_content")
            if isinstance(jc, dict) and jc:
                return jc
            if doc.get("texts") or doc.get("body"):
                return doc
    if api_response.get("json_content"):
        return api_response["json_content"]
    return api_response


def _page_no(item: dict) -> int | None:
    prov = item.get("prov") or []
    if prov and isinstance(prov[0], dict):
        return prov[0].get("page_no")
    return None


def _extract_structure(api_response: dict) -> dict:
    doc = _unwrap_document(api_response)
    texts = doc.get("texts") or []
    tables = doc.get("tables") or []
    body = doc.get("body") or {}

    headings, sections, paragraphs = [], [], []
    for i, t in enumerate(texts):
        if not isinstance(t, dict):
            continue
        label = (t.get("label") or t.get("type") or "text").lower()
        text = (t.get("text") or t.get("orig") or "").strip()
        if not text:
            continue
        entry = {"index": i, "label": label, "page": _page_no(t), "text_preview": text[:300]}
        if label in _HEADING_LABELS or label.endswith("header"):
            headings.append(entry)
            sections.append({**entry, "role": "heading"})
        else:
            paragraphs.append(entry)

    table_summaries = []
    for j, tbl in enumerate(tables):
        if not isinstance(tbl, dict):
            continue
        data = tbl.get("data") or {}
        cells = (data.get("table_cells") or []) if isinstance(data, dict) else []
        table_summaries.append({
            "index": j,
            "page": _page_no(tbl),
            "label": tbl.get("label", "table"),
            "cell_count": len(cells),
            "num_rows": tbl.get("num_rows"),
            "num_cols": tbl.get("num_cols"),
        })

    hierarchy = _build_hierarchy(body, texts)
    pages = {h.get("page") for h in headings if h.get("page")} | {p.get("page") for p in paragraphs if p.get("page")}

    return {
        "schema_name": doc.get("schema_name"),
        "page_count": len(pages) or None,
        "text_item_count": len(texts),
        "table_count": len(tables),
        "headings": headings,
        "sections": sections,
        "paragraph_count": len(paragraphs),
        "paragraph_samples": paragraphs[:20],
        "tables": table_summaries,
        "structured_tables": [tbl for tbl in tables if isinstance(tbl, dict)],
        "tables_text": _format_tables_text(tables),
        "hierarchy": hierarchy,
        "status": api_response.get("status"),
        "processing_time": api_response.get("processing_time"),
    }


def _format_tables_text(tables: list) -> str:
    """Serialize Docling table cells as pipe-separated rows for schema extraction."""
    blocks: list[str] = []
    for j, tbl in enumerate(tables):
        if not isinstance(tbl, dict):
            continue
        data = tbl.get("data") or {}
        cells = (data.get("table_cells") or []) if isinstance(data, dict) else []
        if not cells:
            continue
        grid: dict[int, dict[int, str]] = {}
        for cell in cells:
            if not isinstance(cell, dict):
                continue
            text = (cell.get("text") or "").strip()
            if not text:
                continue
            row = int(cell.get("start_row_offset_idx", 0))
            col = int(cell.get("start_col_offset_idx", 0))
            grid.setdefault(row, {})[col] = text
        if not grid:
            continue
        page = _page_no(tbl)
        header = f"=== TABLE {j + 1}"
        if page:
            header += f" (page {page})"
        header += " ==="
        lines = [header]
        for row_idx in sorted(grid):
            cols = grid[row_idx]
            lines.append(" | ".join(cols[c] for c in sorted(cols)))
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


def _extract_tables_by_page(api_response: dict) -> dict[int, str]:
    """Serialize Docling table rows by page so chunking sees coverage rows."""
    doc = _unwrap_document(api_response)
    out: dict[int, list[str]] = {}
    for tbl in doc.get("tables") or []:
        if not isinstance(tbl, dict):
            continue
        page = _page_no(tbl) or 1
        data = tbl.get("data") or {}
        cells = (data.get("table_cells") or []) if isinstance(data, dict) else []
        grid: dict[int, dict[int, str]] = {}
        for cell in cells:
            if not isinstance(cell, dict):
                continue
            text = (cell.get("text") or "").strip()
            if not text:
                continue
            row = int(cell.get("start_row_offset_idx", 0))
            col = int(cell.get("start_col_offset_idx", 0))
            grid.setdefault(row, {})[col] = text
        for row_idx in sorted(grid):
            cols = grid[row_idx]
            row_text = " | ".join(cols[col] for col in sorted(cols))
            out.setdefault(page, []).append(row_text)
    return {page: "\n".join(rows) for page, rows in out.items()}


def _build_pages_text_with_tables(api_response: dict) -> list[dict]:
    """Merge texts[] and tables[] into pages_text for downstream chunking."""
    text_pages = {page["page"]: page["text"] for page in _extract_pages_text(api_response)}
    table_pages = _extract_tables_by_page(api_response)
    pages = sorted(set(text_pages) | set(table_pages))
    merged: list[dict] = []
    for page in pages:
        parts = []
        if text_pages.get(page):
            parts.append(text_pages[page])
        if table_pages.get(page):
            parts.append(table_pages[page])
        merged.append({"page": page, "text": "\n".join(parts)})
    return merged


def _ref_index(ref: str) -> int | None:
    if not ref or "/" not in ref:
        return None
    try:
        return int(ref.rsplit("/", 1)[-1])
    except ValueError:
        return None


def _build_hierarchy(body: dict, texts: list) -> list[dict]:
    ref_map = {t.get("self_ref"): (i, t) for i, t in enumerate(texts) if isinstance(t, dict)}
    nodes = []
    for child in body.get("children") or []:
        ref = child.get("$ref") or child.get("ref") or ""
        idx, item = ref_map.get(ref, (None, {}))
        label = (item.get("label") or "text").lower() if item else ""
        preview = (item.get("text") or item.get("orig") or "")[:120] if item else ""
        nodes.append({
            "ref": ref,
            "index": idx,
            "kind": label or "text",
            "label": label,
            "page": _page_no(item) if item else None,
            "depth": 0,
            "preview": preview,
        })
    return nodes


def _extract_full_texts(api_response: dict) -> list[dict]:
    """Return every text item with its full text + index + label + page."""
    doc = _unwrap_document(api_response)
    out = []
    for i, t in enumerate(doc.get("texts") or []):
        if not isinstance(t, dict):
            continue
        out.append({
            "index": i,
            "label": (t.get("label") or "text").lower(),
            "page": _page_no(t),
            "text": (t.get("text") or t.get("orig") or "").strip(),
        })
    return out


def _extract_pages_text(api_response: dict) -> list[dict]:
    doc = _unwrap_document(api_response)
    pages: dict[int, list[str]] = {}
    for t in doc.get("texts") or []:
        if not isinstance(t, dict):
            continue
        text = (t.get("text") or t.get("orig") or "").strip()
        if not text:
            continue
        pg = _page_no(t) or 1
        pages.setdefault(pg, []).append(text)
    return [{"page": pg, "text": "\n".join(lines)} for pg, lines in sorted(pages.items())]


def _extract_readable_text(api_response: dict) -> str:
    """OCR/layout text items only — excludes md_content base64 image blobs."""
    doc = _unwrap_document(api_response)
    lines: list[str] = []
    for t in doc.get("texts") or []:
        if not isinstance(t, dict):
            continue
        text = (t.get("text") or t.get("orig") or "").strip()
        if text:
            lines.append(text)
    return "\n".join(lines)


def _extract_plain_text(api_response: dict) -> str:
    readable = _extract_readable_text(api_response)
    if readable:
        return readable
    if isinstance(api_response.get("document"), dict):
        tc = api_response["document"].get("text_content") or ""
        if tc and "data:image" not in tc[:5000]:
            return tc
    return readable


def _extract_markdown(api_response: dict) -> str:
    if isinstance(api_response.get("document"), dict):
        return api_response["document"].get("md_content") or ""
    return ""
