"""Config-driven model pricing (USD)."""

from __future__ import annotations

# USD per 1M tokens (standard tier, uncached input). The single source of truth
# for cost tracking: both cost_events rows and per-request totals use it.
# Update when OpenAI changes prices or when SMALL_MODEL / LARGE_MODEL change.
# Rates as published Oct-Dec 2026 (third-party listings; verify on openai.com/api/pricing).
_MODEL_RATES: dict[str, dict[str, float]] = {
    "gpt-6.3-astra": {"input": 8.00, "output": 40.00},
    "gpt-6.2-sol": {"input": 2.00, "output": 10.00},
    "gpt-6.1-terra": {"input": 1.00, "output": 5.00},
    "gpt-6-luna": {"input": 0.10, "output": 0.50},
    "gpt-5.5": {"input": 5.00, "output": 30.00},
    "gpt-5.4-mini": {"input": 0.75, "output": 4.50},
    "gpt-5.4-nano": {"input": 0.20, "output": 1.25},
    "gpt-4o-mini": {"input": 0.15, "output": 0.60},
    "gpt-4o": {"input": 2.50, "output": 10.00},
    "text-embedding-3-small": {"input": 0.02, "output": 0.0},
    "text-embedding-3-large": {"input": 0.13, "output": 0.0},
}
# Unknown models are priced high on purpose so a missing entry is noticed, not hidden.
_UNKNOWN_RATES = {"input": 10.00, "output": 40.00}


def model_rates(model: str) -> dict[str, float]:
    """Exact match, else the longest known prefix (handles dated ids like gpt-5.4-mini-2026-03-17)."""
    m = (model or "").lower()
    if m in _MODEL_RATES:
        return _MODEL_RATES[m]
    prefixes = [k for k in _MODEL_RATES if m.startswith(k)]
    return _MODEL_RATES[max(prefixes, key=len)] if prefixes else _UNKNOWN_RATES


# AWS Textract DetectDocumentText: $1.50 per 1,000 pages.
_OCR_PAGE_RATE = 0.0015
# Self-hosted providers have no per-page bill (the server cost is infrastructure).
_FREE_PROVIDERS = {"docling"}


def estimate_cost_usd(
    *,
    provider: str,
    model: str,
    input_tokens: int | None = None,
    output_tokens: int | None = None,
    units: float | None = None,
    unit_kind: str | None = None,
) -> float:
    if (provider or "").lower() in _FREE_PROVIDERS:
        return 0.0
    if unit_kind == "page" and units:
        return round(float(units) * _OCR_PAGE_RATE, 6)
    rates = model_rates(model)
    cost = 0.0
    if input_tokens:
        cost += (input_tokens / 1_000_000) * rates["input"]
    if output_tokens:
        cost += (output_tokens / 1_000_000) * rates["output"]
    return round(cost, 6)
