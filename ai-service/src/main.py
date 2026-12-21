import asyncio
from fastapi import FastAPI
from .api.routes import router
from .api.voice_routes import router as voice_router
from .workers.sqs_consumer import start_sqs_consumer_loop
from .workers.startup_sweeper import run_startup_sweeper
from .logging_config import setup_logging
from .config import settings

setup_logging()

app = FastAPI(title="Warranty AI Service")
app.include_router(router)
app.include_router(voice_router)


@app.on_event("startup")
async def on_startup() -> None:
    """Start the SQS consumer only when a queue is configured.

    Without SQS_QUEUE_URL the loop just errored every 5 seconds. Locally the
    backend triggers processing over HTTP instead (AI_SERVICE_URL).
    """
    if settings.sqs_queue_url:
        asyncio.create_task(start_sqs_consumer_loop())
    # Re-queue documents a previous process left half-processed (in-memory queue).
    app.state.startup_sweeper = asyncio.create_task(run_startup_sweeper())
