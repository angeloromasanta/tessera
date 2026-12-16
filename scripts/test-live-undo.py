"""The editor's undo on the live link (tools/live): a slide deleted with the bin
is offered back by the toast, and the toolbar's undo/redo buttons work; each
step reaches the deck file. Needs python playwright (chromium).

    python scripts/test-live-undo.py
"""
import json, os, shutil, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright
TESSERA = Path(__file__).resolve().parent.parent
WORK = Path(tempfile.mkdtemp()); deck = WORK / "x.html"; shutil.copy(TESSERA / "template.html", deck)
(WORK / "decks.json").write_text(json.dumps({"decks": {"x-deck": str(deck)}}))
env = dict(os.environ, TESSERA_NO_LIVE="1")
srv = subprocess.Popen([sys.executable, str(TESSERA / "tools/live/serve.py"), "--port", "8766", "--decks", str(WORK / "decks.json")], env=env)
sys.path.insert(0, str(TESSERA / "tools")); os.environ["TESSERA_NO_LIVE"] = "1"
import slide
ids = lambda: [s["id"] for s in slide.FileDeck(deck).doc["slides"]]
out = []
def check(name, ok): out.append(f"{'PASS' if ok else 'FAIL'}  {name}")
try:
    time.sleep(1.5)
    with sync_playwright() as p:
        b = p.chromium.launch(); pg = b.new_page(viewport={"width": 1400, "height": 900})
        pg.goto("http://127.0.0.1:8766/deck/x-deck"); pg.wait_for_selector(".ed-history"); time.sleep(1.5)
        undo, redo = pg.locator(".ed-history .ed-btn").nth(0), pg.locator(".ed-history .ed-btn").nth(1)
        check("undo greyed out at start", undo.is_disabled() and redo.is_disabled())
        victim = ids()[3]
        pg.evaluate("i => document.querySelectorAll('[title=\"Delete slide\"]')[i].click()", 3)
        pg.mouse.move(5, 5); pg.mouse.up()   # a pointerup, as a real click makes
        pg.wait_for_selector(".ed-toast.has-action")
        check("toast offers Undo: " + pg.locator(".ed-toast").inner_text().replace("\n", " "), True)
        check("undo enabled after delete", not undo.is_disabled())
        time.sleep(3)
        check("deletion reached the file", victim not in ids())
        pg.locator(".ed-toast-action").click(); time.sleep(3)
        check("toast Undo brings the slide back (file)", victim in ids())
        check("redo enabled after undo", not redo.is_disabled())
        redo.click(); time.sleep(3)
        check("redo button deletes it again (file)", victim not in ids())
        undo.click(); time.sleep(3)
        check("undo button restores it (file)", victim in ids() and ids().index(victim) == 3)
        b.close()
finally:
    srv.terminate(); shutil.rmtree(WORK, ignore_errors=True)
print("\n".join(out))
sys.exit(0 if out and all(l.startswith("PASS") for l in out) else 1)
