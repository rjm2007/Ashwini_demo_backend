"""
pdf_reader.py — Three-tier PDF text extraction with automatic fallback.

Extraction chain (tries in order, falls back on failure):
  1. AWS Textract   — Best quality for scanned docs. Needs AWS creds + S3 bucket.
  2. Docling Docker — Calls the self-hosted docling-service container via REST API.
                      No local install needed. Run: docker compose up docling
  3. OpenAI Vision  — Renders pages to images, sends to GPT-4o-mini vision.
                      Expensive but always available if you have an OpenAI key.

Each tier returns the same format: [{"page": 1, "text": "..."}, ...]

Usage:
    from pdf_reader import PDFReader
    reader = PDFReader(cfg)
    pages = reader.extract("warranty.pdf")
    # pages = [{"page": 1, "text": "..."}, {"page": 2, "text": "..."}, ...]
"""

import base64
import logging
import time
from pathlib import Path

from .ocr_config import OcrConfig
from .openai_compat import chat_create_kwargs

logger = logging.getLogger("pdf_reader")


class PDFReader:
    """
    Smart PDF text extractor with three-tier fallback.

    Tries Textract → Docling (Docker REST) → OpenAI Vision in order.
    You can also force a specific tier via the `method` parameter.
    """

    def __init__(self, cfg: OcrConfig):
        self.cfg = cfg

    def extract(self, pdf_path: str, method: str = "auto", document_id: str | None = None) -> list[dict]:
        """
        Extract per-page text from a PDF.

        Args:
            pdf_path: Local path to PDF file
            method: "auto" (fallback chain), "textract", "docling", "openai_vision"

        Returns:
            [{"page": 1, "text": "..."}, ...]
        """
        pdf_path = str(Path(pdf_path).resolve())
        logger.info("PDFReader.extract(%s, method=%s)", Path(pdf_path).name, method)
        # Which tier produced the pages (cost attribution in the pipeline).
        self.last_tier = method if method != "auto" else None

        if method == "textract":
            return self._try_textract(pdf_path)
        elif method == "docling":
            return self._try_docling(pdf_path)
        elif method == "openai_vision":
            return self._try_openai_vision(pdf_path, document_id=document_id)

        # Auto: try each tier in order
        # ── Tier 1: AWS Textract ────────────────────────────────
        if self.cfg.aws_access_key_id and self.cfg.s3_bucket:
            try:
                pages = self._try_textract(pdf_path)
                if self._has_useful_text(pages):
                    logger.info("Tier 1 (Textract) succeeded: %d pages", len(pages))
                    self.last_tier = "textract"
                    return pages
                logger.warning("Tier 1 (Textract) returned no useful text, trying Tier 2")
            except Exception as e:
                logger.warning("Tier 1 (Textract) failed: %s — trying Tier 2", e)
        else:
            logger.info("Tier 1 (Textract) skipped: no AWS credentials configured")

        # ── Tier 2: Docling Docker REST API ─────────────────────
        try:
            pages = self._try_docling(pdf_path)
            if self._has_useful_text(pages):
                logger.info("Tier 2 (Docling Docker) succeeded: %d pages", len(pages))
                self.last_tier = "docling"
                return pages
            logger.warning("Tier 2 (Docling Docker) returned no useful text, trying Tier 3")
        except Exception as e:
            logger.warning("Tier 2 (Docling Docker) failed: %s — trying Tier 3", e)

        # ── Tier 3: OpenAI Vision ───────────────────────────────
        if self.cfg.openai_api_key:
            try:
                pages = self._try_openai_vision(pdf_path, document_id=document_id)
                if self._has_useful_text(pages):
                    logger.info("Tier 3 (OpenAI Vision) succeeded: %d pages", len(pages))
                    self.last_tier = "openai_vision"
                    return pages
            except Exception as e:
                logger.error("Tier 3 (OpenAI Vision) failed: %s", e)

        logger.error("All extraction tiers failed for %s", pdf_path)
        return []

    # ════════════════════════════════════════════════════════════
    # Tier 1: AWS Textract
    # ════════════════════════════════════════════════════════════

    def _try_textract(self, pdf_path: str) -> list[dict]:
        """Upload to S3, run Textract async, return per-page text."""
        import boto3

        s3 = boto3.client(
            "s3",
            region_name=self.cfg.aws_region,
            aws_access_key_id=self.cfg.aws_access_key_id,
            aws_secret_access_key=self.cfg.aws_secret_access_key,
        )
        textract = boto3.client(
            "textract",
            region_name=self.cfg.aws_region,
            aws_access_key_id=self.cfg.aws_access_key_id,
            aws_secret_access_key=self.cfg.aws_secret_access_key,
        )

        filename = Path(pdf_path).name
        s3_key = f"ocr-temp/{filename}"

        # Upload
        logger.info("  [Textract] Uploading to s3://%s/%s", self.cfg.s3_bucket, s3_key)
        s3.upload_file(pdf_path, self.cfg.s3_bucket, s3_key)

        try:
            # Start async job
            start = textract.start_document_text_detection(
                DocumentLocation={"S3Object": {"Bucket": self.cfg.s3_bucket, "Name": s3_key}}
            )
            job_id = start["JobId"]
            logger.info("  [Textract] Job started: %s", job_id)

            # Poll
            deadline = time.time() + self.cfg.textract_timeout
            blocks: list[dict] = []
            status = "IN_PROGRESS"
            while time.time() < deadline:
                resp = textract.get_document_text_detection(JobId=job_id)
                status = resp.get("JobStatus", "IN_PROGRESS")

                if status == "FAILED":
                    raise RuntimeError(f"Textract FAILED: {resp.get('StatusMessage')}")

                if status == "SUCCEEDED":
                    blocks.extend(resp.get("Blocks", []))
                    next_token = resp.get("NextToken")
                    while next_token:
                        resp = textract.get_document_text_detection(
                            JobId=job_id, NextToken=next_token
                        )
                        blocks.extend(resp.get("Blocks", []))
                        next_token = resp.get("NextToken")
                    break

                time.sleep(self.cfg.textract_poll_interval)

            if status != "SUCCEEDED":
                raise TimeoutError(f"Textract timed out after {self.cfg.textract_timeout}s")

            # Group LINE blocks by page
            pages_dict: dict[int, list[str]] = {}
            for block in blocks:
                if block.get("BlockType") != "LINE":
                    continue
                pg = block.get("Page", 1)
                pages_dict.setdefault(pg, []).append(block.get("Text", ""))

            return [
                {"page": pg, "text": "\n".join(lines)}
                for pg, lines in sorted(pages_dict.items())
            ]

        finally:
            # Cleanup temp S3 file
            try:
                s3.delete_object(Bucket=self.cfg.s3_bucket, Key=s3_key)
            except Exception:
                pass

    # ════════════════════════════════════════════════════════════
    # Tier 2: Docling Docker REST API
    # ════════════════════════════════════════════════════════════

    def _try_docling(self, pdf_path: str) -> list[dict]:
        """OCR through the self-hosted docling-serve container.

        docling-serve exposes POST /v1/convert/file (multipart "files"); the old
        POST /convert path does not exist and always returned 404. This reuses the
        same request and response handling as the main Act 1 parse, including the
        one-conversion-at-a-time lock.
        """
        from .docling_structure_service import convert_pages_text

        t0 = time.time()
        logger.info("  [Docling Docker] /v1/convert/file for %s", Path(pdf_path).name)
        pages = convert_pages_text(Path(pdf_path))
        logger.info(
            "  [Docling Docker] Extracted %d pages, %d chars in %.1fs",
            len(pages), sum(len(p.get("text", "")) for p in pages), time.time() - t0,
        )
        return pages

    # ════════════════════════════════════════════════════════════
    # Tier 3: OpenAI Vision (render pages → GPT-4o-mini vision)
    # ════════════════════════════════════════════════════════════

    def _try_openai_vision(self, pdf_path: str, document_id: str | None = None) -> list[dict]:
        """
        Render PDF pages to images and OCR them with the small OpenAI model.

        The most expensive tier: capped at OCR_VISION_MAX_PAGES pages (default 15),
        a few pages in parallel, and every call is recorded in cost_events
        (stage "ocr_vision") against the document.
        """
        try:
            import fitz  # pymupdf
        except ImportError:
            raise RuntimeError("pymupdf not installed. Run: pip install pymupdf")

        import contextvars
        from concurrent.futures import ThreadPoolExecutor

        from ..config import settings
        from .cost_tracker import record_cost
        from .openai_client import get_openai_client

        client = get_openai_client()
        model = self.cfg.small_model
        doc = fitz.open(pdf_path)
        total_pages = len(doc)
        limit = max(0, int(settings.ocr_vision_max_pages))
        n_pages = min(total_pages, limit)
        if n_pages < total_pages:
            logger.warning(
                "  [OpenAI Vision] %d pages; OCR capped at the first %d (OCR_VISION_MAX_PAGES)",
                total_pages, n_pages,
            )
        logger.info("  [OpenAI Vision] Processing %d pages from %s", n_pages, Path(pdf_path).name)

        images: list[str] = []
        for page_idx in range(n_pages):
            pix = doc[page_idx].get_pixmap(dpi=200)
            images.append(base64.b64encode(pix.tobytes("png")).decode("utf-8"))
        doc.close()

        def ocr_page(page_idx: int) -> dict:
            try:
                resp = client.chat.completions.create(
                    model=model,
                    messages=[
                        {
                            "role": "system",
                            "content": (
                                "You are an OCR engine. Extract ALL text from this document "
                                "page image. Preserve the structure: headings, paragraphs, "
                                "table rows (use | separators for tables), list items. "
                                "Output the raw text only, no commentary."
                            ),
                        },
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "image_url",
                                    "image_url": {
                                        "url": f"data:image/png;base64,{images[page_idx]}",
                                        "detail": "high",
                                    },
                                },
                                {
                                    "type": "text",
                                    "text": "Extract all text from this warranty document page. Preserve tables and structure.",
                                },
                            ],
                        },
                    ],
                    **chat_create_kwargs(model, 4000),
                )
                usage = getattr(resp, "usage", None)
                if usage:
                    record_cost(
                        stage="ocr_vision",
                        provider="openai",
                        model=model,
                        document_id=document_id,
                        input_tokens=getattr(usage, "prompt_tokens", None),
                        output_tokens=getattr(usage, "completion_tokens", None),
                    )
                text = resp.choices[0].message.content or ""
                logger.info("  [OpenAI Vision] Page %d/%d done", page_idx + 1, n_pages)
                return {"page": page_idx + 1, "text": text.strip()}
            except Exception as e:
                logger.warning("  [OpenAI Vision] Page %d failed: %s", page_idx + 1, e)
                return {"page": page_idx + 1, "text": ""}

        workers = max(1, min(int(settings.ocr_vision_workers), n_pages or 1))
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="vision") as pool:
            # copy_context keeps the per-request cost total working inside the threads
            futures = [pool.submit(contextvars.copy_context().run, ocr_page, i) for i in range(n_pages)]
            pages = [f.result() for f in futures]

        total = sum(len(p["text"]) for p in pages)
        logger.info("  [OpenAI Vision] Done: %d pages, %d chars", len(pages), total)
        return pages

    # ════════════════════════════════════════════════════════════
    # Helpers
    # ════════════════════════════════════════════════════════════

    @staticmethod
    def _has_useful_text(pages: list[dict], min_chars: int = 30) -> bool:
        """Check if extracted pages contain enough text to be useful."""
        total = sum(len(p.get("text", "")) for p in pages)
        return total >= min_chars
