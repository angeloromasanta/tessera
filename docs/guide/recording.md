# Recording a class

An agent records a class through the deck's live link, reads what is said as
it is said, and works on the deck meanwhile. The page has the microphone; the
agent has the transcript.

```bash
$PY $T/live/record.py DECK.html          # live link + recording; prints what is heard
$PY $T/live/record.py DECK.html --stop   # from another shell: ends it
```

- **Needs**: the live link set up ([publishing.md](publishing.md), "live"),
  reached over https or localhost (browsers give no microphone otherwise), and
  `TESSERA_TRANSCRIBE_URL`: a service that takes a POST with an audio file as
  its body and answers JSON with a `text`. The deck needs a shell with the
  recording pill: `node scripts/upgrade-deck.mjs DECK.html`.
- **Run it so each output line reaches the agent** (in Claude Code: Monitor).
  Run again within 10 minutes, it goes on with the same recording, so a watch
  that expires is just started again. Lines: `LIVE`, `RECORDING`, `MIC
  on|paused|off`, `HEARD 10:42 [slide-id] text`, `ERROR`, `STOPPED`.
- **The pill** in the top bar, where "Agent listening" was: **Recording** (red)
  while an agent records and a page has the microphone; **Recording paused** or
  **Not recording yet** (amber) while the agent waits for one. A click pauses
  or starts it. If the agent's command dies, the page stops recording within
  half a minute.
- **One page has the microphone.** A computer that opens the link takes it by
  itself (the browser asks the first time) if no other page has it; a phone
  only on a click. A click on another page moves it there.
- **Clips** are cut every 20 s and when the show settles on another slide, and
  carry the id of the slide in the room. A lost connection keeps them and sends
  them later; closing the page loses the clip being recorded.
- **Slides land in the running show**: add one with `slide.py new` as usual. A
  brand-new template (never saved as a deck) reloads instead.
- **Files**: `build/recording/<deck>/<date-time>/` beside the deck:
  `transcript.md`, `transcript.jsonl`, `clips/` (`--discard-audio` deletes each
  clip once transcribed). It holds people's voices: tell the room, keep it out
  of git, never publish it.

Check: `$PY $TESSERA/scripts/test-live-record.py` (fake microphone).
