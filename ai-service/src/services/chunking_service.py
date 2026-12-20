"""Warranty-aware chunking (strategic tiktoken). Replaces legacy word-based splitting."""

from .strategic_chunker import TiktokenChunker

_chunker = TiktokenChunker()


def chunk_pages_flat(pages: list[dict]) -> list[dict]:
    """Chunk OCR pages without parent-child wrapping."""
    return _chunker.chunk_pages(pages)


def chunk_text(text: str) -> list[dict]:
    """Fallback when only a single text blob is available."""
    if not (text or "").strip():
        return []
    return _chunker.chunk_pages([{"page": 1, "text": text}])
