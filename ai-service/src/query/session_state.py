"""Session-scoped eligibility cache (B10).

In-memory, per process. BRK-7: entries expire after a TTL, the store is capped (oldest
evicted first), and only the two known eligibility keys are kept, with size limits.
"""

from __future__ import annotations

import os
import re
import threading
import time
from collections import OrderedDict

_LOCK = threading.Lock()
_TTL = float(os.environ.get("CHAT_SESSION_TTL_SECONDS", 6 * 3600))
_MAX_SESSIONS = int(os.environ.get("CHAT_SESSION_MAX_ENTRIES", 5000))
_SWEEP_EVERY = 60.0
_STORE: "OrderedDict[str, dict]" = OrderedDict()
_last_sweep = 0.0

_DATE_RE = re.compile(r"^[0-9]{1,4}[-/.][0-9]{1,2}[-/.][0-9]{1,4}$")


def sanitize_eligibility(values) -> dict:
    """Keep purchase_date (short date-like string) and current_mileage (non-negative number)."""
    out: dict = {}
    if not isinstance(values, dict):
        return out
    pd = values.get("purchase_date")
    if isinstance(pd, str):
        pd = pd.strip()[:32]
        if _DATE_RE.match(pd):
            out["purchase_date"] = pd
    cm = values.get("current_mileage")
    if cm is not None and not isinstance(cm, bool):
        try:
            num = float(str(cm).replace(",", "").strip()[:16])
            if 0 <= num <= 10_000_000:
                out["current_mileage"] = int(num)
        except (TypeError, ValueError):
            pass
    return out


def _sweep_locked(now: float) -> None:
    global _last_sweep
    if now - _last_sweep >= _SWEEP_EVERY:
        _last_sweep = now
        for sid in [k for k, rec in _STORE.items() if now - rec["ts"] > _TTL]:
            _STORE.pop(sid, None)
    while len(_STORE) > _MAX_SESSIONS:
        _STORE.popitem(last=False)


def get_eligibility(session_id: str | None) -> dict:
    if not session_id:
        return {}
    with _LOCK:
        record = _STORE.get(session_id)
        if not record:
            return {}
        if time.time() - record["ts"] > _TTL:
            _STORE.pop(session_id, None)
            return {}
        return dict(record["eligibility"])


def merge_eligibility(session_id: str | None, values: dict | None) -> dict:
    clean = sanitize_eligibility(values)
    if not session_id:
        return dict(clean)
    session_id = str(session_id)[:64]
    now = time.time()
    with _LOCK:
        record = _STORE.pop(session_id, None)
        if not record or now - record["ts"] > _TTL:
            record = {"eligibility": {}, "ts": now}
        record["eligibility"].update(clean)
        record["ts"] = now
        _STORE[session_id] = record  # re-insert: most recently used goes last
        _sweep_locked(now)
        return dict(record["eligibility"])


def clear_session(session_id: str | None) -> None:
    if session_id:
        with _LOCK:
            _STORE.pop(session_id, None)
