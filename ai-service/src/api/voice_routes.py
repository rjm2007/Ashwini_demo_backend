"""Voice-to-English-text endpoint for the defect intake form.

Accepts a short audio clip in ANY spoken language, base64-encoded inside a
JSON body, and returns the English translation as plain text using OpenAI's
audio translations endpoint (Whisper).

NOTE: This is deliberately a JSON body, not multipart/form-data. The NestJS
caller sends it this way to avoid a Node.js fetch()+FormData+Blob
compatibility issue that caused outgoing multipart uploads to fail silently
before ever reaching this service. Do not change this endpoint back to
UploadFile/File(...) without first confirming the Node-side issue is
actually resolved.
"""

import base64
import logging
import os
import tempfile

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services.openai_client import get_openai_client

logger = logging.getLogger("voice_routes")
router = APIRouter()

# OpenAI's audio endpoint accepts at most 25 MB per file.
MAX_AUDIO_BYTES = 25 * 1024 * 1024
# base64 is ~4/3 of the bytes; refuse oversized bodies before decoding them.
MAX_AUDIO_BASE64_CHARS = (MAX_AUDIO_BYTES * 4) // 3 + 8


class VoiceTranslateRequest(BaseModel):
    audioBase64: str
    filename: str = "audio.webm"
    mimeType: str = "audio/webm"


@router.post("/voice/translate")
def translate_voice_to_english(payload: VoiceTranslateRequest):
    """Translate a spoken defect description (any language) into English text.

    Plain def: FastAPI runs it in the threadpool, so the blocking OpenAI call no longer
    freezes the event loop (BE-8). Uses the shared client (project timeout and retries)."""
    if len(payload.audioBase64 or "") > MAX_AUDIO_BASE64_CHARS:
        raise HTTPException(status_code=413, detail="Audio file too large (max 25MB)")
    try:
        audio_bytes = base64.b64decode(payload.audioBase64)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 audio data")

    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio file")
    if len(audio_bytes) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="Audio file too large (max 25MB)")

    suffix = os.path.splitext(os.path.basename(payload.filename or ""))[1][:10] or ".webm"
    if not suffix.replace(".", "").isalnum():
        suffix = ".webm"
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp.write(audio_bytes)
            tmp_path = tmp.name

        with open(tmp_path, "rb") as audio_file:
            result = get_openai_client().audio.translations.create(
                model="whisper-1",
                file=audio_file,
            )
        text = (result.text or "").strip()
        logger.info("voice/translate ok chars=%d", len(text))
        return {"text": text}
    except Exception as exc:
        logger.error("voice/translate failed: %s", exc, exc_info=True)
        raise HTTPException(status_code=502, detail="Could not transcribe/translate audio. Please try again.")
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.remove(tmp_path)
