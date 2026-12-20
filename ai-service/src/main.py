import asyncio
from fastapi import FastAPI
from .api.routes import router
from .api.voice_routes import router as voice_router
from .api.call_routes import router as call_router
from .workers.sqs_consumer import start_sqs_consumer_loop
from .logging_config import setup_logging
from .config import settings

setup_logging()

app = FastAPI(title="Warranty AI Service")
app.include_router(router)
app.include_router(voice_router)
app.include_router(call_router)


@app.on_event("startup")
async def on_startup() -> None:
    """Start the SQS consumer only when a queue is configured.

    Without SQS_QUEUE_URL the loop just errored every 5 seconds. Locally the
    backend triggers processing over HTTP instead (AI_SERVICE_URL).
    """
    if settings.sqs_queue_url:
        asyncio.create_task(start_sqs_consumer_loop())
