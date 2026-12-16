"""The live link (tools/live): a slide deleted in the served page while a sync
from disk is still downloading stays deleted after the deck changes on disk
again, in the page and in the file. Needs python playwright (chromium).

    python scripts/test-live-sync.py
"""
import copy, json, os, shutil, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

TESSERA = Path(__file__).resolve().parent.parent
WORK = Path(tempfile.mkdtemp())
deck = WORK / "x.html"; shutil.copy(TESSERA / "template.html", deck)
(WORK / "decks.json").write_text(json.dumps({"decks": {"x-deck": str(deck)}}))
env = dict(os.environ, TESSERA_NO_LIVE="1")
srv = subprocess.Popen([sys.executable, str(TESSERA / "tools/live/serve.py"), "--port", "8765",
                        "--decks", str(WORK / "decks.json")], env=env)
sys.path.insert(0, str(TESSERA / "tools")); os.environ["TESSERA_NO_LIVE"] = "1"
import slide

def disk_change(tag):
    d = slide.FileDeck(deck); new = copy.deepcopy(d.doc)
    new["slides"][0]["notes"] = tag
    d.apply(slide.diff(d.doc, new), "claude")

def file_ids():
    return [s["id"] for s in slide.FileDeck(deck).doc["slides"]]

ok = False
try:
    time.sleep(1.5)
    with sync_playwright() as p:
        b = p.chromium.launch(); pg = b.new_page()
        delay = {"on": False}
        def slow(route):
            if delay["on"]:
                time.sleep(4)
            route.continue_()
        pg.route("**/x-deck/doc", slow)
        pg.goto("http://127.0.0.1:8765/deck/x-deck")
        pg.wait_for_function("window.tessera && window.tessera.agent")
        time.sleep(2)
        victim = file_ids()[2]
        delay["on"] = True
        disk_change("one")                       # the deck changes on disk...
        pg.wait_for_timeout(2500)                # ...the page starts syncing (slow /doc)
        res = pg.evaluate("""async (id) => {      // ...and the slide is deleted here meanwhile
            const a = window.tessera.agent, doc = (await a.read()).doc;
            const sl = doc.slides.find(s => s.id === id);
            const r = await a.apply({id: 'del-' + Date.now(), docId: doc.docId, agent: 'Person',
                                     patches: [{path: ['slides', {id}], before: sl}]});
            window.dispatchEvent(new KeyboardEvent('keyup'));
            return r.status; }""", victim)
        print("delete in page:", res)
        delay["on"] = False
        pg.wait_for_timeout(7000)
        disk_change("two")                       # another agent edit lands on disk
        pg.wait_for_timeout(6000)
        page_ids = pg.evaluate("async () => (await window.tessera.agent.read()).doc.slides.map(s => s.id)")
        print("in page:", victim in page_ids, "| in file:", victim in file_ids())
        ok = victim not in page_ids and victim not in file_ids()
        print("PASS" if ok else "FAIL: the slide came back")
        b.close()
finally:
    srv.terminate()
    shutil.rmtree(WORK, ignore_errors=True)
sys.exit(0 if ok else 1)
