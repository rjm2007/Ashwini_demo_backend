import logging
from ..config import settings
from .cost_tracker import record_cost
from .openai_client import get_openai_client

logger = logging.getLogger("llm")
logger.setLevel(logging.INFO)


def _is_reasoning_model(model: str) -> bool:
    """gpt-5+/gpt-6/o-series accept only the default temperature but take reasoning_effort."""
    return (model or "").lower().startswith(("gpt-5", "gpt-6", "o1", "o3", "o4"))


# Optional parameters a model may reject; dropped one at a time and retried.
_OPTIONAL_PARAMS = ("temperature", "reasoning_effort", "response_format")


class LlmService:
    """This class centralizes small and large model calls."""

    def __init__(self) -> None:
        self.client = get_openai_client()

    def _chat(
        self,
        model: str,
        prompt: str,
        system_message: str,
        preferred_temperature: float | None,
        stage: str = "llm",
        document_id: str | None = None,
        session_id: str | None = None,
        json_mode: bool = False,
        reasoning_effort: str | None = None,
        timeout: float | None = None,
    ) -> str:
        """Generic chat-completion wrapper that retries without temperature if the model rejects it.

        json_mode asks the API for a guaranteed-parseable JSON object. Callers that
        json.loads() the reply should set it; their prompts must mention JSON.
        """
        messages = [
            {"role": "system", "content": system_message},
            {"role": "user", "content": prompt},
        ]
        kwargs: dict = {"model": model, "messages": messages}
        if preferred_temperature is not None and not _is_reasoning_model(model):
            kwargs["temperature"] = preferred_temperature
        if reasoning_effort and _is_reasoning_model(model):
            kwargs["reasoning_effort"] = reasoning_effort
        if json_mode:
            kwargs["response_format"] = {"type": "json_object"}
        response = self._create_with_fallback(model, kwargs, timeout=timeout)
        content = response.choices[0].message.content or ""
        usage = getattr(response, "usage", None)
        if usage:
            record_cost(
                stage=stage,
                provider="openai",
                model=model,
                document_id=document_id,
                session_id=session_id,
                input_tokens=getattr(usage, "prompt_tokens", None),
                output_tokens=getattr(usage, "completion_tokens", None),
            )
        return content

    def _create_with_fallback(self, model: str, kwargs: dict, timeout: float | None = None):
        """Call the API; if the model rejects an optional parameter, drop it and retry.

        timeout: per-request timeout for short calls, so one hung request is retried after
        `timeout` seconds instead of the client's long default."""
        client = self.client.with_options(timeout=timeout) if timeout else self.client
        while True:
            try:
                return client.chat.completions.create(**kwargs)
            except Exception as error:
                msg = str(error).lower()
                rejected = next((k for k in _OPTIONAL_PARAMS if k in kwargs and k in msg), None)
                if not rejected:
                    logger.exception("LLM call FAILED model=%s error=%s", model, error)
                    raise
                logger.warning("model=%s rejected %s, retrying without it", model, rejected)
                kwargs.pop(rejected)

    def small_model_call(
        self,
        prompt: str,
        system_message: str,
        stage: str = "llm_small",
        document_id: str | None = None,
        json_mode: bool = False,
        timeout: float | None = None,
    ) -> str:
        """This function calls the configured low-cost model for extraction tasks."""
        logger.info("LLM small call model=%s prompt_chars=%d", settings.small_model, len(prompt))
        content = self._chat(
            settings.small_model,
            prompt,
            system_message,
            preferred_temperature=0,
            stage=stage,
            document_id=document_id,
            json_mode=json_mode,
            reasoning_effort=settings.small_reasoning_effort or None,
            timeout=timeout,
        )
        if not content:
            content = "{}"
        logger.info("LLM small call ok response_chars=%d", len(content))
        return content

    def large_model_call(
        self,
        prompt: str,
        system_message: str,
        stage: str = "llm_large",
        document_id: str | None = None,
        session_id: str | None = None,
        json_mode: bool = False,
    ) -> str:
        """This function calls the configured reasoning model for final responses."""
        logger.info("LLM large call model=%s prompt_chars=%d", settings.large_model, len(prompt))
        # gpt-5+/gpt-6 reasoning models only accept the default temperature.
        preferred_temperature = None if settings.large_model.startswith(("gpt-5", "gpt-6", "o")) else 0.1
        content = self._chat(
            settings.large_model,
            prompt,
            system_message,
            preferred_temperature=preferred_temperature,
            stage=stage,
            document_id=document_id,
            session_id=session_id,
            json_mode=json_mode,
            reasoning_effort=settings.large_reasoning_effort or None,
        )
        logger.info("LLM large call ok response_chars=%d", len(content))
        return content
