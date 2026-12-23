# Publishing a deck

Everything goes through `$T/publish.py`. Pick the target from what was asked:

| asked for | command | where it lands |
|---|---|---|
| slides **for students**, a copy to share | `publish.py students DECK.html` | a Cloudflare Worker, `https://<name>.<subdomain>.workers.dev` |
| a link **to present from** (editor, live polls) | `publish.py teach DECK.html` | the same, full deck |
| slides the room **follows on their laptops** during the talk | `publish.py audience DECK.html` | the same, a follow copy |
| **watch and edit** from a phone or another computer | `publish.py live DECK.html` | the live link, `$TESSERA_LIVE_URL/deck/<slug>` |
| a frozen **file** to hand over (no upload) | `publish.py students DECK.html --no-upload` | `$DECK_DIR/build/publish/<deck>-students.html` |
| what is already out | `publish.py status DECK.html` | |

```bash
$PY $T/publish.py students $DECK_DIR/<deck>.html --name <worker-name>
$PY $T/publish.py teach    $DECK_DIR/<deck>.html --name <worker-name>
$PY $T/publish.py audience $DECK_DIR/<deck>.html            # name defaults to <deck>-audience
$PY $T/publish.py live     $DECK_DIR/<deck>.html            # --stop when done
```

**Uploads go to your own Cloudflare account**, on Workers Free, as static
assets through `wrangler deploy` (`npx wrangler login` once). The link is
`https://<name>.<subdomain>.workers.dev`, with `<subdomain>` from
`TESSERA_CF_SUBDOMAIN` in `.env` ([README.md](README.md), "Configuration";
the poll service's setup writes it). A name given once is saved in
`$DECK_DIR/publish.json`, so a redeploy is the same command without `--name`.
Uploading needs network access (a sandbox off). `--no-upload` builds
(students) or checks (teach) without publishing. These are public links:
never publish student data, grades or keys.

A deck that is open in the editor is published from the editor's document, so
unsaved live edits are included in `students`; `teach` uploads the file itself
and refuses while the editor has unsaved changes.

## students: the frozen copy

**In the editor**, Save ▾ → **Export a frozen copy…** makes the same frozen
copy as a local file, without uploading it
(`$TESSERA/slides/src/editor/export-frozen.ts`). It has none of this command's
per-deck options (cover, swap, notes, scrub, drop, nav pane), and it asks the
person for their own lecturer key. Use `publish.py students` (with
`--no-upload` for just the file) when the deck has a `publish.json` entry, a
link is wanted, or an agent makes the copy.

Written to `$DECK_DIR/build/publish/<deck>-students.html`, then uploaded.
The source is never changed. The copy:

- opens straight into the show (`readonly`), with the slide-list pane (☰)
  and a Download button that saves the file (`$T/nav.js`; the button shows only
  on a web address), on this repo's current player shell
  (`$TESSERA/slides/dist-single`, so build the shell first if it is stale);
- has its own `docId`, and no `collab`, `agentNotes` or poll configuration;
- drops hidden slides, drill-down (`stateOf`) slides and their chips, and the
  slides listed under `drop`;
- carries every figure as a page in the file (`devSrc` baked, then removed);
- **freezes every poll**: the results are read once from the poll service and
  written into the slide (`frozen`). A choice, rating or quiz shows its bars,
  an open question its saved summary. No QR, no join code, no request to the
  service, and never the room's own words or names.

Freezing reads answers with the lecturer key, `TESSERA_LECTURER_KEY` in the
gitignored `.env` (never print or commit it). Without it the script stops and
says so. Alternatives: `--answers FILE.json`
(`{"<poll code>": ["answer", …]}`, also how to rehearse offline) or
`--drop-polls` (remove the poll slides).

**A slide whose figure reads the poll service** (the clustered hive, the hive
matrix) is removed and reported: a live reader cannot run without the service.
To keep one, freeze the figure itself first: run the service's own clustering
on the bucket's answers locally, bake the result into a copy of the page so
it no longer calls `/api/`, and `swap` that copy in (below). Never group the
answers by hand. A page that carries `<meta name="tessera-offline-ok">` (the
lab card) is kept: the copy adds `data-offline` to its `<html>` tag and the
page hides its live parts.

`publish.json`, per deck file (all keys optional):

```json
{"week-1.html": {
  "students": {"name": "intro-week-1",
               "drop": ["about-me", "s39-thanks"],
               "scrub": [["Dr\\. Jane Doe<br>", ""]],
               "names": "jane|doe",
               "swap": {"page-fig-x": "build/fig-x-online.html"},
               "notes": {"s15b-prompt": "Shorter note for students."},
               "cover": "page-cover",
               "keep_states": false,
               "out": "build/online/week-1.html", "upload": "build/online"},
  "teach": {"name": "intro-week-1-teach"},
  "live": {"slug": "week-1"}}}
```

`drop` lists slide ids to leave out; `scrub` is regex/replacement pairs
applied to slide text, notes and figure pages; `names` is a regex the script
warns about if it still matches (the presenter's name, a student's). `swap`
replaces a page asset with a local file. `cover` replaces that asset with the
template's current one. `out` + `upload` build several decks into one folder
with a landing page and publish the folder.

## teach: the deck to present from

**Cleans the deck first, every time:** assets nothing in the deck uses (left by
removed or copied-in slides; a merged deck can carry 15 MB of them) are deleted
from the deck itself, through the open editor when it is open (`slide.py prune
DECK --go` is the same step by hand; `--keep-assets` skips it). Then it uploads
the deck file after two checks: `slide.py doctor` (a figure that is not in the
file is fatal) and the file is under Cloudflare's 25 MiB.
Polls work as in the local file, with the same join code. Edits made in the
hosted copy stay in that browser: the file here is the source. A deck with
unreconciled live edits (not yet in its spec) is refused: reconcile first.
Redeploy after each edit the presenter should see in the link (the same
command, no `--name`).

## audience: the room follows on their laptops

The presenter turns on **Present ▾ → Let laptops follow the slides** (saved in
the deck as `poll.follow`; it gives the deck a join code if it has none). While
presenting, the deck then sends the slide on screen to the poll service at
each change (`POST /api/follow`, one request per change), and every laptop
that opened the audience copy goes there. A viewer may look back (a "Back to
the speaker" pill returns), never ahead of the furthest slide shown, unless
**Present ▾ → Laptops may skip ahead** is on (`poll.followAhead`; it takes
effect at once, also mid-talk; turning it off sends laptops that were past
the limit back to the speaker). The join
page (the QR the phones scan) shows "Follow the slides on this device ↗"
while following is on.

Beside the slides, each laptop has a panel (on the right of a wide screen,
over the slides on a narrow one; × hides it, "Ask ◀" brings it back):
**Ask**, a chat with the class assistant about the slide being viewed, and
**Respond**, the join page, for the polls and labs. The assistant knows only
the slides you have shown: the presenting deck sends each slide's visible
text with the slide change (no notes, comments or annotation boxes). It
answers while following is on, up to `ASK_MAX_PER_DAY` questions per join
code and `ASK_MAX_PER_VIEWER` per laptop (`docs/server-setup.md`).

`publish.py audience DECK.html` builds and uploads the copy: a player
(`readonly`, own `docId`) with `poll: {session, service, audienceCopy: true}`;
speaker notes, comments, requests, annotations and `agentNotes` are dropped,
hidden slides too (states kept); polls stay but are drawn without their
answers. It writes the link into the deck (`poll.audienceUrl`), which is the
link the join page offers. Republish after edits that the room should see.
A hosted full deck (`teach`) also works: its link with `#audience` opens the
follow view, and is what the join page offers when no audience copy exists
(but the file then carries the notes).

**Cost** (Workers Free): each laptop holds one WebSocket (one request when it
connects; slide changes arrive inside it, pings are answered without waking
the service), and each slide change is one POST from the presenter: a class
of 60 laptops and 100 slide changes is about 200 requests. A figure that reads
the poll service (word cloud, hive, game screen) reads it from each laptop
while it is on screen, like a phone would: the largest cost of a follow
session, so keep such slides few.

## live: the deck on a link, edited from anywhere

A small server on your machine, `$T/live/serve.py` (stdlib only), serves each
deck named in `$T/live/decks.json` (gitignored; `decks.example.json` shows the
shape) with `$T/live/sync.js` appended, and reads that file on every request.
`publish.py live` adds the slug (`--stop` removes it):

- **Run the server**: `$PY $T/live/serve.py`, listening on
  `TESSERA_LIVE_LOCAL` (default `http://127.0.0.1:8000`). `publish.py live`
  waits for `<local>/deck/<slug>/version` to answer.
- **Make it reachable** from a phone with any tunnel or reverse proxy in front
  of that address (a Cloudflare Tunnel, a VPN, your LAN), and set
  `TESSERA_LIVE_URL` to the public base, so the command prints the right link.
  **Put a login in front of it**: whoever opens the link sees the whole deck
  and can change it.

The link is the deck, in both directions, and the page never reloads for it:

- **The page follows the file.** Edit with `slide.py` or recompile as usual:
  the page waits until the file stops changing, patches the changed slides in
  place and on a phone (or with `?follow`) moves to the slide just edited. A
  recompile's new join code cannot be patched, so the page shows "The join
  code changed — tap to reload". In presentation mode patches wait.
- **What is done in the page is written to the file.** Delete a slide, add
  one, move one, retype a text, move an element, paste a picture: a moment
  after the hand lifts, the page POSTs the difference to `/<slug>/edit` and
  the server applies it as `slide.py` would (the open editor on the machine
  when there is one, else the file, under the same lock, with the same
  backup in `build/backups/`). It can change the deck's slides and title and
  add the assets its new elements name; nothing else (theme, layouts, the
  poll session) travels.
- **Where both sides changed the same thing, the deck wins.** Edits are
  compare-and-set per slide: a slide an agent changed first, or has claimed,
  is refused, the page shows the deck's version again and says "A change was
  not kept" and why. The other slides of the same edit are saved.
- **Unsaved work is never synced over.** While a request or an edit has not
  reached the server the page holds its sync; a red pill says "Not saved yet —
  retrying" when the server cannot be reached. A gesture made while a sync is
  still downloading makes that sync stand down and is written first
  (`scripts/test-live-sync.py`).
- **Undo works there too.** The bin deletes a slide in one tap; the toast
  "Slide deleted · Undo" and the top bar's undo/redo buttons (⌘Z / ⌘⇧Z) take
  it back, and each step is written to the file like any edit
  (`scripts/test-live-undo.py`).
- **The pill says whether an agent is listening.** The page asks
  `/<slug>/agent` every 5 s (the agent bridge's `/listening` for that deck):
  "Agent listening" while a `slide.py requests DECK --wait` runs, else "No
  agent listening", so a request typed there is known to be waiting. While an
  agent records the class it says "Recording" ([recording.md](recording.md)).

**On a phone it is the way to steer the deck.** A deck on the current shell
opens there as a vertical scroll of slides with the ask box docked below,
bound to the slide in view (no text editing, no slide list: deleting or
adding a slide needs the desktop layout, or a typed request). A request is
POSTed to `/<slug>/request` and recorded with `slide.py ask TARGET SLIDE
"text"`, which wakes an agent's `requests --wait`. Both write routes need the
header `X-Key: deck-request`, so no form on another site can write.

**A new slide can be asked for.** Add a slide and type what it should be
("What should this slide be?"): the empty slide is saved at the same place
with the same id (`slide.py new --empty`) and the request is recorded on it,
so the agent builds on it and its reply shows there.

`$PY $TESSERA/scripts/test-live-request.py` checks both write routes on a copy of
the template.

**Have an agent answer while you type.** With the deck open in an editor on
the machine, `slide.py requests live --wait` blocks until a request arrives.
With no editor open, requests go into the file: the agent reads
`slide.py requests DECK.html` on a loop, answers with `slide.py reply`, and
the answer shows under the request on the phone at the next sync.

**A deck the editor refuses patches for reloads on every edit.** The usual
cause is two elements with one id on a slide (the editor checks the whole deck
on each patch); the page's console says `[deck-preview] {status: invalid …}`.

## Older paths

`$T/export_deck.py` (a `readonly` copy with live polls) stays only because
`publish.py` and older deck build scripts import its helpers; use
`students --no-upload` instead. A read-only copy is not access control: for
that, put `live` behind a login.

## Uploads and taking them down

`publish.py` uploads through `$T/cf_upload.py`, which also works on its own for
any static file or folder: `up FILE|FOLDER [--name SLUG]` (same name again =
same URL), `ls` (what it published), `rm NAME|--all`, `prune --days N`, and
`whoami` (checks the Cloudflare login). Each upload is one Worker at
`https://<name>.<subdomain>.workers.dev`, so a removal is one `wrangler delete`
and leaves nothing behind. It records uploads in `TESSERA_CF_REGISTRY`; run
`$PY $T/cf_upload.py --help` for the details.
