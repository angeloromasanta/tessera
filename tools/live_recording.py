"""State of a class recording, shared by tools/live/record.py (the agent's side),
tools/live/serve.py (the live link, whose page has the microphone) and
scripts/agent-bridge.py (an editor open from disk only shows the state).

Everything is in files beside the deck, in build/recording/<deck name>/:

    now.json        {"id", "owner", "beat"}: written every few seconds by record.py
                    while it runs; a stale beat means no agent is recording
    mic.json        {"page", "beat", "paused"}: the one page that has the microphone
    <id>/clips/     the audio, <ms since epoch>-<slide id>.<ext>
    <id>/transcript.jsonl, transcript.md
"""
from __future__ import annotations

import json
import os
import re
import secrets
import time
from pathlib import Path

ALIVE = 20      # seconds a recorder counts as running after its last beat
GRACE = 120     # clips of a recorder that just stopped (or restarts) are still taken
MIC_LEASE = 90  # a background tab's timers may fire only once a minute
PAGE_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")


def folder(deck: Path) -> Path:
    return deck.parent / "build" / "recording" / deck.stem


def read(path: Path) -> dict:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return d if isinstance(d, dict) else {}


def write(path: Path, data) -> None:
    raw = data if isinstance(data, bytes) else json.dumps(data).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{secrets.token_hex(4)}.tmp")
    tmp.write_bytes(raw)
    for i in range(20):   # Windows refuses the swap while a reader has the file open
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if i == 19:
                tmp.unlink(missing_ok=True)
                raise
            time.sleep(.05)


def current(deck: Path, within: float = ALIVE) -> str | None:
    """The id of the recording an agent is running on this deck, else None."""
    now = read(folder(deck) / "now.json")
    rid = now.get("id")
    if not rid or time.time() - float(now.get("beat") or 0) >= within:
        return None
    if within <= ALIVE and (folder(deck) / rid / "stop").exists():
        return None   # stopped: the page is told at once, its last clip is still taken
    return rid


def mic(deck: Path) -> dict:
    """Who has the microphone: {"page": id or None, "paused": bool}."""
    m = read(folder(deck) / "mic.json")
    if m.get("id") != current(deck) or (not m.get("paused") and time.time() - float(m.get("beat") or 0) > MIC_LEASE):
        return {"page": None, "paused": False}
    return {"page": m.get("page"), "paused": bool(m.get("paused"))}


def set_mic(deck: Path, page: str, action: str) -> bool:
    """claim (only if nobody has it, or to keep it), take (a person's click),
    pause (nobody records until someone clicks) or drop. True if `page` has it."""
    rec, held = current(deck), mic(deck)
    if not rec:
        return False
    mine = held["page"] == page
    if action == "claim" and (held["paused"] or held["page"] not in (None, page)):
        return False
    if action in ("drop", "pause") and not mine:
        return False
    on = action in ("claim", "take")
    write(folder(deck) / "mic.json", {
        "id": rec, "page": None if action == "drop" else page,
        "paused": action == "pause", "beat": time.time()})
    return on


def status(deck: Path) -> dict | None:
    """What a page is told: None, or {"id", "page", "paused"}."""
    rec = current(deck)
    return {"id": rec, **mic(deck)} if rec else None
