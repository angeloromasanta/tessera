"""Record a class on a deck's live link, for the agent that runs this.

    python tools/live/record.py DECK.html          put the deck on its live link and record
    python tools/live/record.py DECK.html --stop   end the recording (from another shell)

The page at the live link has the microphone. While this command runs, the page
shows "Recording" where it said "Agent listening", cuts the sound into clips of
about 20 s and at each slide change, and sends them here. Each clip is
transcribed and printed as one line, so an agent reading this output hears the
class as it happens:

    HEARD 10:42 [slide-id] what was said

Run it again within 10 minutes and the same recording goes on. If the command
dies, the page stops recording within half a minute.

Transcription: TESSERA_TRANSCRIBE_URL, any service that takes a POST with the
audio file as its body and answers JSON with a "text" (a local Whisper server).
Files: build/recording/<deck>/<date-time>/ beside the deck: transcript.md,
transcript.jsonl and clips/. Tell the room it is being recorded; never commit
or publish the folder.
"""
from __future__ import annotations

import argparse
import json
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import config  # noqa: E402
import live_recording as rec  # noqa: E402

RESUME = 600        # a recording is picked up again within this many seconds
TAIL = 20           # after --stop, wait this long for the page's last clip
SMALL = 2000        # bytes: a clip this small holds no speech


def say(*a):
    print(*a, flush=True)


def transcribe(url: str, audio: bytes) -> str:
    req = urllib.request.Request(url, data=audio, headers={"Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return " ".join(str(json.loads(r.read().decode("utf-8")).get("text") or "").split())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("deck")
    ap.add_argument("--stop", action="store_true", help="end the recording that is running")
    ap.add_argument("--discard-audio", action="store_true", help="delete each clip once it is transcribed")
    ap.add_argument("--no-publish", action="store_true", help="the deck is on its live link already")
    a = ap.parse_args()
    deck = Path(a.deck).resolve()
    if deck.suffix.lower() != ".html" or not deck.is_file():
        raise SystemExit(f"no deck {deck}")
    home = rec.folder(deck)
    if a.stop:
        rid = rec.current(deck, RESUME)
        if not rid:
            raise SystemExit("nothing is being recorded")
        (home / rid / "stop").touch()
        say(f"stopping; transcript: {home / rid / 'transcript.md'}")
        return
    url = config.get("TESSERA_TRANSCRIBE_URL")
    if not url:
        raise SystemExit("set TESSERA_TRANSCRIBE_URL in .env (see --help)")
    try:   # any HTTP answer means the service is up
        urllib.request.urlopen(url, timeout=5).close()
    except urllib.error.HTTPError:
        pass
    except OSError as e:
        raise SystemExit(f"the transcription service does not answer ({e}): start it first")
    if not a.no_publish:
        r = subprocess.run([sys.executable, str(HERE.parent / "publish.py"), "live", str(deck)],
                           capture_output=True, text=True, encoding="utf-8")
        if r.returncode:
            raise SystemExit((r.stderr or r.stdout).strip())
        say(r.stdout.strip())

    old = rec.current(deck, RESUME)
    resumed = bool(old and not (home / old / "stop").exists())
    rid = old if resumed else datetime.now().strftime("%Y-%m-%d-%H%M%S")
    here, owner = home / rid, secrets.token_hex(8)
    clips = here / "clips"
    clips.mkdir(parents=True, exist_ok=True)
    log = here / "transcript.jsonl"
    done = set()
    if log.exists():
        done = {json.loads(line)["clip"] for line in log.read_text(encoding="utf-8").splitlines() if line.strip()}
    now = home / "now.json"
    rec.write(now, {"id": rid, "owner": owner, "beat": time.time()})
    say(f"RECORDING {'again ' if resumed else ''}{here}: open the live link on the computer in the room")

    replaced, ended = threading.Event(), threading.Event()

    def beat():   # its own thread: a slow transcription must not look like a dead recorder
        while not ended.wait(4):
            if rec.read(now).get("owner") not in (owner, None):
                replaced.set()
                return
            if not (here / "stop").exists():
                try:
                    rec.write(now, {"id": rid, "owner": owner, "beat": time.time()})
                except OSError:
                    pass
    threading.Thread(target=beat, daemon=True).start()

    tries: dict[str, int] = {}
    stopping, mic_was = 0.0, None
    try:
        while not replaced.is_set():
            m = rec.mic(deck)
            mic_now = "paused" if m["paused"] else "on" if m["page"] else "off"
            if mic_now != mic_was and not stopping and (mic_was or mic_now != "off"):
                say(f"MIC {mic_now}")
            mic_was = mic_now
            for f in sorted(p for p in clips.iterdir() if p.suffix != ".tmp" and p.name not in done):
                if replaced.is_set():
                    break
                ms, _, slide = f.stem.partition("-")
                try:
                    text = transcribe(url, f.read_bytes()) if f.stat().st_size > SMALL else ""
                except (OSError, ValueError) as e:
                    tries[f.name] = tries.get(f.name, 0) + 1
                    if tries[f.name] < 3:
                        time.sleep(2)
                        break   # keep the order: this clip again first
                    say(f"ERROR clip {f.name} not transcribed: {e}")
                    text = "[not transcribed]"
                at = datetime.fromtimestamp(int(ms) / 1000).strftime("%H:%M")
                with log.open("a", encoding="utf-8") as out:
                    out.write(json.dumps({"clip": f.name, "at": at, "slide": slide, "text": text}, ensure_ascii=False) + "\n")
                done.add(f.name)
                if text:
                    with (here / "transcript.md").open("a", encoding="utf-8") as out:
                        out.write(f"- {at} `{slide}` {text}\n")
                if text and text != "[not transcribed]":
                    say(f"HEARD {at} [{slide}] {text}")
                    if a.discard_audio:
                        f.unlink(missing_ok=True)
            if (here / "stop").exists():
                stopping = stopping or time.time()
                rest = [p for p in clips.iterdir() if p.suffix != ".tmp" and p.name not in done]
                if time.time() - stopping > TAIL and not rest:
                    say(f"STOPPED {here / 'transcript.md'}")
                    return
            time.sleep(.5)
        say("REPLACED by a newer record.py on this deck")
    finally:
        ended.set()


if __name__ == "__main__":
    main()
