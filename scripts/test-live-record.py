"""Recording a class on the live link (tools/live/record.py): the pill, the
microphone, clips tagged with the slide in the show, pause, one page at a time,
stop. A fake microphone and a stand-in transcriber. Needs python playwright.

    python scripts/test-live-record.py
"""
import json, os, queue, re, shutil, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
TESSERA = Path(__file__).resolve().parent.parent
WORK = Path(tempfile.mkdtemp()); deck = WORK / "x.html"; deck.write_bytes((TESSERA / "template.html").read_bytes())
sys.path.insert(0, str(TESSERA / "tools")); import deckio
_text = deck.read_text(encoding="utf-8"); _doc = deckio.read(_text)
_doc.pop("template", None)   # a template mints new poll codes on every open: a real deck does not
deckio.write_deck_atomic(deck, deckio.splice(_text, _doc), _doc)
(WORK / "decks.json").write_text(json.dumps({"decks": {"x-deck": str(deck)}}))
heads = []
class Stub(BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(405); self.end_headers()
    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"])); heads.append(body[:4])
        out = json.dumps({"text": f"clip {len(heads)}"}).encode()
        self.send_response(200); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
stub = ThreadingHTTPServer(("127.0.0.1", 0), Stub); threading.Thread(target=stub.serve_forever, daemon=True).start()
env = dict(os.environ, TESSERA_NO_LIVE="1", PYTHONIOENCODING="utf-8", TESSERA_TRANSCRIBE_URL=f"http://127.0.0.1:{stub.server_port}/")
srv = subprocess.Popen([sys.executable, str(TESSERA / "tools/live/serve.py"), "--port", "8767", "--decks", str(WORK / "decks.json")], env=env)
RECORD = [sys.executable, str(TESSERA / "tools/live/record.py"), str(deck)]
lines = queue.Queue(); seen = []
def record():
    p = subprocess.Popen(RECORD + ["--no-publish"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8")
    threading.Thread(target=lambda: [lines.put(l.strip()) for l in p.stdout], daemon=True).start()
    return p
def heard(word, secs):
    end = time.time() + secs
    while time.time() < end:
        try: seen.append(lines.get(timeout=.3))
        except queue.Empty: continue
        if word in seen[-1]: return True
    return False
out = []
def check(name, ok): out.append(bool(ok)); print(f"{'PASS' if ok else 'FAIL'}  {name}", flush=True)
agent = None
try:
    time.sleep(1.5)
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"])
        ctx = b.new_context(viewport={"width": 1400, "height": 900}); pg = ctx.new_page()
        URL = "http://127.0.0.1:8767/deck/x-deck"
        def pill(page, text, secs=12):
            try: page.locator(".ed-listen", has_text=re.compile(f"^{text}$")).first.wait_for(timeout=secs * 1000); return True
            except Exception: print("   pill is:", page.locator(".ed-listen").first.text_content()); return False
        pg.goto(URL)
        check("no recording: the pill is about listening", pill(pg, "No agent listening"))
        agent = record()
        check("an agent records: the pill says Recording", pill(pg, "Recording"))
        check("the agent is told the microphone is on", heard("MIC on", 10))
        two = ctx.new_page(); two.goto(URL)
        check("a second page shows it and does not take the microphone", pill(two, "Recording") and "another page" in two.locator(".ed-listen").first.get_attribute("title"))
        two.close(); pg.bring_to_front()
        pg.evaluate("[...document.querySelectorAll('button')].find(b => /present|slideshow/i.test(b.title + b.textContent)).click()")
        pg.wait_for_selector(".tessera-present-overlay .slides section.present[data-slide-id]", timeout=8000); time.sleep(3)
        a = pg.evaluate("document.querySelector('.tessera-present-overlay .slides section.present').dataset.slideId")
        for _ in range(12):   # through the builds of a slide to the next one
            pg.keyboard.press("PageDown"); time.sleep(.5)
            z = pg.evaluate("document.querySelector('.tessera-present-overlay .slides section.present').dataset.slideId")
            if z != a: break
        check("leaving a slide sends its clip, named after it", z != a and heard(f"[{a}]", 12))
        check("the clip is a whole audio file", heads and heads[0] == b"\x1aE\xdf\xa3")
        subprocess.run([sys.executable, str(TESSERA / "tools/slide.py"), "new", str(deck), "--layout", "points", "--id", "drafted", "--after", z], env=env, check=True, capture_output=True)
        try: pg.wait_for_selector(".tessera-present-overlay section[data-slide-id=drafted]", state="attached", timeout=15000); landed = True
        except Exception: landed = False
        check("a slide the agent adds lands in the running show", landed and pg.evaluate("document.querySelector('.tessera-present-overlay .slides section.present').dataset.slideId") == z)
        check("20 s on one slide make a clip of that slide", heard(f"[{z}]", 30))
        pg.keyboard.press("Escape"); time.sleep(1)
        pg.locator(".ed-listen").first.click()
        check("a click pauses", pill(pg, "Recording paused") and heard("MIC paused", 10))
        time.sleep(6); check("and it stays paused", pill(pg, "Recording paused", 1))
        pg.locator(".ed-listen").first.click()
        check("another click goes on", pill(pg, "Recording") and heard("MIC on", 10))
        agent.kill(); agent.wait(); agent = record()
        check("a restarted command goes on with the same recording", heard("RECORDING again", 10))
        time.sleep(4); n = len(heads)
        subprocess.run(RECORD + ["--stop"], env=env, check=True, capture_output=True)
        check("stop: the pill goes back", pill(pg, "No agent listening"))
        check("the last clip arrives, then the command ends", heard("STOPPED", 40) and len(heads) > n and agent.wait(10) == 0)
        folder = next((WORK / "build/recording/x").glob("2*"))
        check("one folder, transcript and clips kept", len(list((WORK / "build/recording/x").glob("2*"))) == 1
              and len((folder / "transcript.md").read_text(encoding="utf-8").splitlines()) == len(list((folder / "clips").iterdir())))
        b.close()
finally:
    if agent and agent.poll() is None: agent.kill()
    srv.terminate(); srv.wait(); stub.shutdown(); shutil.rmtree(WORK, ignore_errors=True)
if not all(out): print("\n".join(seen))
sys.exit(0 if len(out) == 15 and all(out) else 1)
