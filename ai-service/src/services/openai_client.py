"""One shared OpenAI client per process.

Creating a client per call throws away the HTTP connection pool, so every
request paid a fresh TLS handshake. The client is thread-safe.
"""
from functools import lru_cache

from openai import OpenAI

from ..config import settings


@lru_cache(maxsize=1)
def get_openai_client() -> OpenAI:
    return OpenAI(
        api_key=settings.openai_api_key,
        timeout=settings.openai_timeout_seconds,
        max_retries=2,
    )
