from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from .config import settings


def _sqlalchemy_url(url: str) -> str:
    """Pin the psycopg2 driver (the one installed). SQLAlchemy 2.1 made a bare
    postgresql:// URL default to psycopg 3, which crashed the service on rebuild."""
    if url.startswith("postgresql://"):
        return "postgresql+psycopg2://" + url[len("postgresql://"):]
    if url.startswith("postgres://"):
        return "postgresql+psycopg2://" + url[len("postgres://"):]
    return url


# This engine is used by workers and API handlers to update document states.
# pool_pre_ping drops connections Postgres closed while idle instead of failing a request.
engine = create_engine(_sqlalchemy_url(settings.database_url), future=True, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
