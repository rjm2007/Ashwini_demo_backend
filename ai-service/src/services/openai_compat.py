"""OpenAI Chat Completions kwargs for GPT-4 vs GPT-5 model families."""


def chat_create_kwargs(model: str, limit: int) -> dict:
    kw = completion_limit_kw(model, limit)
    if _supports_custom_temperature(model):
        kw["temperature"] = 0
    return kw


# Reasoning-model families: no custom temperature, and max_completion_tokens instead
# of max_tokens. Keep in step with llm_service._is_reasoning_model.
_REASONING_PREFIXES = ("gpt-5", "gpt-6", "gpt-7", "o1", "o3", "o4")


def _supports_custom_temperature(model: str) -> bool:
    m = (model or "").lower()
    return not m.startswith(_REASONING_PREFIXES)


def completion_limit_kw(model: str, limit: int) -> dict:
    m = (model or "").lower()
    if m.startswith(_REASONING_PREFIXES):
        return {"max_completion_tokens": limit}
    return {"max_tokens": limit}
