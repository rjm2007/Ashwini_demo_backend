"""Contextual Retrieval — LLM context blurb prepended before embedding."""

import contextvars
import logging


from ..config import settings
from concurrent.futures import ThreadPoolExecutor

from .llm_service import LlmService

logger = logging.getLogger("contextual_retrieval")

CONTEXT_PROMPT = """<document>
{document_text}
</document>

Here is the chunk we want to situate within the whole document:
<chunk>
{chunk_text}
</chunk>

Please give a short succinct context to situate this chunk within the overall document for the purposes of improving search retrieval of the chunk. The context should:
1. Identify which document this is from (manufacturer, model, year if visible)
2. State which section or topic area the chunk belongs to (coverage, exclusions, towing, components list, etc.)
3. Mention key terms, coverage codes, or component names referenced

Answer ONLY with the context (2-3 sentences). No preamble, no markdown."""


class ContextualRetrieval:
    """Prepends a short LLM-written context blurb to each chunk before embedding.

    Calls run in parallel (they are independent), and go through LlmService so
    cost is tracked and reasoning models get low effort. The previous version
    ran one call at a time with a 150-token cap; on reasoning models that cap
    is shared with hidden reasoning tokens, so blurbs often came back empty.
    """

    MAX_WORKERS = 8

    def __init__(self) -> None:
        self.llm = LlmService()

    def generate_context(
        self,
        full_doc_text: str,
        chunk_text: str,
        document_id: str | None = None,
    ) -> str:
        try:
            # The document comes first and is identical for every chunk, so the
            # API's automatic prompt caching applies to it.
            return self.llm.small_model_call(
                CONTEXT_PROMPT.format(document_text=full_doc_text[:6000], chunk_text=chunk_text),
                "You generate short document context for search retrieval. Be concise and factual.",
                stage="contextual_retrieval",
                document_id=document_id,
            ).strip()
        except Exception as error:  # pylint: disable=broad-except
            logger.warning("Context generation failed: %s", error)
            return ""

    def contextualize_chunks(
        self,
        full_doc_text: str,
        chunks: list[dict],
        document_id: str | None = None,
    ) -> list[dict]:
        logger.info("Contextualizing %d chunks with %s", len(chunks), settings.small_model)
        # Run each call in a copy of the caller's context, so per-request cost
        # tracking (a ContextVar) also counts these calls made in pool threads.
        parent = contextvars.copy_context()
        with ThreadPoolExecutor(max_workers=self.MAX_WORKERS) as pool:
            contexts = list(pool.map(
                lambda c: parent.copy().run(self.generate_context, full_doc_text, c["chunkText"], document_id),
                chunks,
            ))
        empty = 0
        for chunk, context in zip(chunks, contexts):
            if context and context != "{}":
                chunk["contextualizedText"] = context + "\n\n" + chunk["chunkText"]
                chunk["contextBlurb"] = context
            else:
                empty += 1
                chunk["contextualizedText"] = chunk["chunkText"]
                chunk["contextBlurb"] = ""
        logger.info("Contextualized %d chunks (%d without context)", len(chunks), empty)
        return chunks
