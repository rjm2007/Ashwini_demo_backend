"""Production retrieval orchestration: hybrid search + quality + parent expansion."""

from __future__ import annotations

import logging
import os
from typing import Any

from qdrant_client.models import FieldCondition, Filter, MatchAny, MatchValue

from .openai_client import get_openai_client
from ..config import settings
from ..query.metadata_filter import qdrant_filters_from_metadata
from .coverage_row_parser import parse_chunk_structured_meta
from .qdrant_service import QdrantService
from .reranker_service import boost_table_chunks, is_list_or_filter_question, rerank_points
from .retrieval_utils import (
    dedupe_search_results,
    expand_parents_for_reasoning,
    rerank_with_lexical_boost,
    wrap_scored_point,
)
from .sparse_encoder import BM25SparseEncoder
from .structured_query_engine import apply_structured_filters, is_structured_query, is_simple_retrieval_query, parse_structured_constraints
from .warranty_code_utils import enrich_metadata_with_codes, extract_warranty_codes

logger = logging.getLogger("retrieval_pipeline")

# When retrieval is pinned to ONE document the candidate pool is small (one PDF), and hybrid
# RRF + the lexical boost already order it well; the LLM reranker then mostly adds 2-4 s.
# Env override: SKIP_RERANK_WHEN_PINNED=0 turns the LLM reranker back on for pinned searches.
SKIP_RERANK_WHEN_PINNED = os.environ.get("SKIP_RERANK_WHEN_PINNED", "1").strip().lower() not in ("0", "false", "no", "off")


def _sparse_query_text(question: str, metadata: dict) -> str:
    parts = [
        question,
        metadata.get("rewritten_query") or "",
        metadata.get("component") or "",
        " ".join(metadata.get("component_synonyms") or []),
        " ".join(metadata.get("semantic_keywords") or []),
        metadata.get("defect_or_symptom") or "",
    ]
    return " ".join(p for p in parts if p).strip()


def _apply_score_threshold(points: list, threshold: float) -> tuple[list, list]:
    kept, rejected = [], []
    for pt in points:
        score = float(getattr(pt, "score", 0) or 0)
        if score < threshold:
            rejected.append(pt)
        else:
            kept.append(pt)
    if rejected:
        logger.info("Score threshold %.4f rejected %d chunks", threshold, len(rejected))
    return kept if kept else points


def _code_fast_path_lookup(
    qdrant: QdrantService,
    codes: list[str],
    filters: dict,
    limit: int = 15,
) -> list:
    """Certified chunks whose coverageCodes payload contains one of the codes.

    Filtered server-side on the indexed coverageCodes field. The old version
    scrolled the first 200 points and matched in Python, so with a larger
    corpus it silently missed codes beyond point 200.
    """
    if not codes:
        return []
    code_set = sorted({c.upper() for c in codes})
    base_filter = qdrant._build_filter(filters)
    code_filter = Filter(
        must=list(base_filter.must or [])
        + [FieldCondition(key="coverageCodes", match=MatchAny(any=code_set))]
    )
    try:
        points, _ = qdrant.client.scroll(
            collection_name=qdrant.collection,
            scroll_filter=code_filter,
            limit=max(limit, 50),
            with_payload=True,
        )
    except Exception as exc:
        logger.warning("Code fast-path scroll failed: %s", exc)
        return []
    wanted = set(code_set)
    hits = []
    for pt in points:
        payload_codes = {str(c).upper() for c in (pt.payload or {}).get("coverageCodes") or []}
        hits.append(wrap_scored_point(pt, 10.0 + len(payload_codes & wanted)))
    hits.sort(key=lambda p: float(getattr(p, "score", 0) or 0), reverse=True)
    logger.info("Code fast-path found %d hits for codes=%s", len(hits[:limit]), code_set[:5])
    return hits[:limit]


def _hybrid_fetch(
    question: str,
    metadata: dict,
    filters: dict,
    fetch_k: int,
    sparse_heavy: bool = False,
) -> list:
    qdrant = QdrantService()
    dense_query = (metadata.get("rewritten_query") or question).strip()
    client = get_openai_client()
    emb_resp = client.embeddings.create(
        model="text-embedding-3-small",
        input=[dense_query],
    )
    embedding = emb_resp.data[0].embedding
    _record_query_embedding_cost(emb_resp)

    sparse_text = _sparse_query_text(question, metadata)
    if sparse_heavy:
        sparse_text = f"{sparse_text} {question} {' '.join(metadata.get('warranty_codes') or [])}"

    if qdrant.hybrid:
        sparse_enc = BM25SparseEncoder(vocab_size=settings.bm25_vocab_size)
        sparse_vec = sparse_enc.encode(sparse_text)
        return qdrant.hybrid_search(
            dense_vector=embedding,
            sparse_vector=sparse_vec,
            filters=filters,
            top_k=fetch_k,
            prefetch_limit=fetch_k,
        )
    return qdrant.legacy_search(embedding, filters, fetch_k)


def _record_query_embedding_cost(resp) -> None:
    """Query embeddings were never in cost_events; record them (tagged with the request's session/defect)."""
    try:
        from .cost_tracker import record_cost
        usage = getattr(resp, "usage", None)
        tokens = getattr(usage, "prompt_tokens", None) or getattr(usage, "total_tokens", None)
        if tokens:
            record_cost(stage="query_embedding", provider="openai",
                        model="text-embedding-3-small", input_tokens=int(tokens), output_tokens=0)
    except Exception as exc:  # cost tracking must never break retrieval
        logger.warning("query embedding cost not recorded: %s", exc)


def _point_key(pt) -> str:
    """Stable identity for a chunk across searches (object identity is not)."""
    p = getattr(pt, "payload", None) or {}
    return str(getattr(pt, "id", None) or p.get("chunkId") or p.get("chunk_id") or id(pt))


def _table_neighbor_expansion(points: list, qdrant: QdrantService, filters: dict) -> list:
    """Pull the other rows of the same table (same section, or same page) as table hits."""
    if not settings.enable_retrieval_quality:
        return points
    sections: set[str] = set()
    pages: set[tuple] = set()
    for pt in points:
        p = pt.payload or {}
        if p.get("chunkType") == "coverage_table":
            if p.get("sectionId"):
                sections.add(p["sectionId"])
            if p.get("documentId") and p.get("pageNumber") is not None:
                pages.add((p["documentId"], p["pageNumber"]))
    if not sections and not pages:
        return points
    neighbour_conditions: list = []
    if sections:
        neighbour_conditions.append(FieldCondition(key="sectionId", match=MatchAny(any=sorted(sections))))
    for doc_id, page in pages:
        neighbour_conditions.append(Filter(must=[
            FieldCondition(key="documentId", match=MatchValue(value=doc_id)),
            FieldCondition(key="pageNumber", match=MatchValue(value=page)),
            FieldCondition(key="chunkType", match=MatchValue(value="coverage_table")),
        ]))
    base = qdrant._build_filter(filters)
    try:
        neighbours, _ = qdrant.client.scroll(
            collection_name=qdrant.collection,
            scroll_filter=Filter(must=list(base.must or []), should=neighbour_conditions),
            limit=250,
            with_payload=True,
        )
    except Exception as exc:
        logger.warning("Table expansion scroll failed: %s", exc)
        return points
    existing = {_point_key(pt) for pt in points}
    extra = [wrap_scored_point(pt, 0.0) for pt in neighbours if _point_key(pt) not in existing]
    if extra:
        logger.info("Table expansion added %d neighbouring rows", len(extra))
    # Neighbours go after the real hits; the reranker decides their final order.
    return list(points) + extra


def _merge_point_lists(primary: list, secondary: list) -> list:
    seen: set[str] = set()
    out: list = []
    for pt in primary + secondary:
        pid = _point_key(pt)
        if pid in seen:
            continue
        seen.add(pid)
        out.append(pt)
    return out


def retrieve_with_pipeline(
    question: str,
    metadata: dict | None = None,
    top_k: int = 10,
    list_mode: bool | None = None,
    subqueries: list[str] | None = None,
) -> tuple[list[dict], dict[str, Any]]:
    """
    Full retrieval pipeline. Returns (chunks for reasoning, debug trace).
    """
    trace: dict[str, Any] = {"steps": []}
    metadata = enrich_metadata_with_codes(metadata or {}, question)
    list_mode = is_list_or_filter_question(question) if list_mode is None else list_mode
    filters = qdrant_filters_from_metadata(metadata)
    qdrant = QdrantService()

    fetch_k = min(max(top_k * 5, 30), settings.retrieval_retry_top_k)
    if list_mode:
        fetch_k = max(fetch_k, 100)

    # Phase 3: coverage-code fast path
    codes = metadata.get("warranty_codes") or extract_warranty_codes(question)
    fast_hits: list = []
    if settings.enable_retrieval_quality and codes:
        fast_hits = _code_fast_path_lookup(qdrant, codes, filters, limit=fetch_k)
        trace["steps"].append({"fast_path_codes": codes, "hits": len(fast_hits)})

    queries = subqueries or [question]
    all_points: list = list(fast_hits)
    for qi, q in enumerate(queries):
        meta_q = enrich_metadata_with_codes(dict(metadata), q)
        pts = _hybrid_fetch(q, meta_q, filters, fetch_k, sparse_heavy=False)
        trace["steps"].append({"hybrid_query": q[:80], "hits": len(pts)})
        all_points = _merge_point_lists(all_points, pts)

    # Retry: sparse-heavy if too few points
    if settings.enable_retrieval_quality and len(all_points) < settings.retrieval_min_chunks:
        retry_pts = _hybrid_fetch(question, metadata, filters, fetch_k, sparse_heavy=True)
        trace["steps"].append({"retry_sparse_heavy": len(retry_pts)})
        all_points = _merge_point_lists(all_points, retry_pts)

    if settings.enable_retrieval_quality:
        all_points = _apply_score_threshold(all_points, settings.retrieval_score_threshold)
        all_points = _table_neighbor_expansion(all_points, qdrant, filters)

    all_points = rerank_with_lexical_boost(all_points, question, metadata)
    if SKIP_RERANK_WHEN_PINNED and filters.get("documentId"):
        all_points = boost_table_chunks(all_points, list_mode)
        trace["steps"].append({"llm_rerank": "skipped (pinned to one document)"})
    else:
        all_points = rerank_points(question, all_points, metadata, list_mode=list_mode)
    if list_mode:
        # Enumeration questions need every row of a coverage table, not top-k.
        all_points = dedupe_search_results(all_points, max(top_k, 40), max_per_doc_page=40)
    else:
        # Pinned to one document: allow more rows from the same page (a coverage
        # table page can hold 20+ codes). Global search keeps diversity across docs.
        per_page = 6 if filters.get("documentId") else 2
        all_points = dedupe_search_results(all_points, top_k, max_per_doc_page=per_page)

    chunks = [{"score": item.score, "payload": item.payload} for item in all_points]

    # Legacy structured meta backfill for old chunks
    for item in chunks:
        payload = item["payload"]
        if not payload.get("structuredMeta"):
            payload["structuredMeta"] = parse_chunk_structured_meta(payload)

    # Gate structured filtering: skip for simple coverage lookups ("is X covered?")
    # to let the reasoner evaluate date/mileage eligibility from evidence.
    if (settings.enable_structured_reasoning
            and is_structured_query(question)
            and not is_simple_retrieval_query(question)):
        constraints = parse_structured_constraints(question)
        filtered = apply_structured_filters(chunks, constraints)
        trace["structured_constraints"] = constraints
        trace["structured_kept"] = len(filtered)
        chunks = filtered

    chunks = expand_parents_for_reasoning(chunks)
    trace["final_chunks"] = len(chunks)

    logger.info(
        "Retrieval complete: %d chunks | filters=%s | question=%.80s",
        len(chunks), filters, question,
    )
    return chunks, trace
