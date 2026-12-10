# The `tessera/slides` document format

*Normative reference for the JSON document model, current as of tessera/slides
**v1.0.6** (format version `1`). The authoritative source is
[`slides/src/model.ts`](../slides/src/model.ts) — this document tracks it. If
the two disagree, the code wins; please file that as a docs bug.*

A deck `.html` file carries one JSON document inside a single plaintext block:

```html
<script type="application/tessera+json" id="tessera-doc">
{ "format": "tessera/slides", "version": 1, ... }
</script>
```

Everything else in the HTML file is the fixed *shell* (the runtime, styles,
license notices). The document block is the only part that changes between
saves. See [architecture.md](architecture.md) for how the file is built and
saves itself; this document specifies the JSON.

This spec is for people writing tools, generators, or agents against the
format. If you want to *author a good-looking deck*, read the skill's
`guide/reference/agents.md` — it maps content to the right
feature. This one is the
dry reference of every field.

---


Files saved before the rename carry older names for the block id and type,
the `format` value and the encrypted envelope. Every reader accepts both
(the old names live only in `kernel/src/legacy.ts` and `slides/src/legacy.ts`);
writers write the names above, except that an existing document keeps the
`format` value it was written with (an older shell refuses any other).

## Conventions

- **Coordinates** are pixels in the slide space defined by `doc.size` (default
  `1280 × 720`, a 16:9 canvas). `x,y` is an element's top-left corner.
- **Colors** are any CSS color string, including `rgba(...)` for alpha.
- **Angles** are degrees. Rotation is clockwise. Gradient angles follow the CSS
  convention (`0` = bottom→top, `90` = left→right).
- **Ids are identity.** Elements that share an `id` across adjacent slides
  *morph* into each other; slide `stateOf` and element `link` both reference
  slide ids. Generators must emit deterministic, stable ids.
- **Additive & forward-compatible.** Unknown fields are preserved through
  parse → serialize. Old files must open in newer shells. Never repurpose or
  remove a field; add optional ones.
- **Pure data.** Text HTML is sanitized to an inline whitelist; chart options
  are pure JSON (no functions). A document can never carry executable code.
- **Self-contained.** Everything a view needs is in the file. External
  references (image/media URLs) are allowed but break the offline guarantee;
  embedded `data:`/`asset:` sources keep it intact.

When writing the JSON into the file block, **escape every `<` as `\u003c`** so
the string `</script>` can never appear and terminate the block.

---

## Top-level: `TesseraDoc`

| Field | Type | Required | Notes |
|---|---|---|---|
| `format` | `"tessera/slides"` | yes | Format discriminant. Check it before editing. |
| `version` | `number` | yes | Format version. Current: `1`. |
| `docId` | `string` (uuid) | yes* | Stable per-document identity, minted at creation. **Never regenerate it.** *Minted on load if a pre-`docId` file lacks one. |
| `title` | `string` | yes | Deck title; also synced to the HTML `<title>`. |
| `size` | `{ width, height }` | yes | Slide coordinate space in px. Default `1280 × 720`. |
| `theme` | `Theme` | yes | Deck-wide defaults (see below). |
| `slides` | `Slide[]` | yes | Linear order; state slides sit right after their parent. Must be non-empty. |
| `modified` | `string` (ISO) | yes | Last-modified timestamp. |
| `present?` | `{ slideNumber?, controls?, progress? }` | no | Present-mode Reveal chrome toggles. |
| `assets?` | `Record<string,string>` | no | Shared blobs (raw SVG markup or `data:` URIs), referenced by key as `"asset:<key>"`. |
| `fonts?` | `Array<{ family, asset, weight?, style?, unicodeRange? }>` | no | Embedded `@font-face`s injected at boot; `asset` is a key into `assets` (a woff2 data URI). `weight` is written into the rule verbatim, so a RANGE (`"200 800"`) makes one variable-font file serve every weight. `unicodeRange` splits a family across subset files (`latin`, `latin-ext`, …) the way a webfont service does — tens of KB instead of hundreds; a glyph outside every declared range falls back to the next font in the stack. |
| `layouts?` | `Slide[]` | no | Slide-shaped templates (see [Layouts](#layouts)). Absent = the built-in starter layouts are offered. |
| `collab?` | `Collab` | no | **Legacy.** Relay credentials written by shells before 2026-10-22 (see [Legacy collaboration fields](#legacy-collaboration-fields)). |
| `poll?` | `{ session?, service?, follow?, audienceUrl?, audienceCopy? }` | no | `session`: **one join code for the whole deck**, minted with an `s` prefix. Present mode publishes the question on screen to it and the audience's page follows. Absent = every poll prints its own `code` (pre-v1.0.12 behaviour). `service`: the poll-service base URL this deck (and every deck forked from it) talks to — the deployment travels in the file rather than being compiled into the app. `follow`: laptops follow the slides (Present ▾; present mode POSTs each slide to `/api/follow`). `followAhead`: they may also go past the furthest slide shown (default: look back only). `audienceUrl`: the published audience copy, offered by the join page. `audienceCopy`: this file is that copy and opens as the follow view (`#audience` on any hosted deck does the same). See `guide/publishing.md`, "audience". |
| `template?` | `boolean` | no | Template file: every open mints a fresh `docId`, drops `collab` and re-mints poll codes (see [File modes](#file-modes)). Set in the JSON; the editor has no switch for it. |
| `readonly?` | `boolean` | no | Player file: boots straight into the presentation, no editor. |

### `Theme`

| Field | Type | Notes |
|---|---|---|
| `background` | `string` | Default slide/canvas background. |
| `color` | `string` | Default text color. |
| `accent` | `string` | Single accent color; also seeds derived chart palettes. |
| `fontFamily` | `string` | Default font stack. |
| `chartPalette?` | `string[]` | Ordered series colors for new charts. Absent = derived from `accent`. |
| `table?` | `Partial<TableStyle>` | Defaults for newly inserted tables. Omitted properties use the standard table style; existing tables retain their own `style`. |

---

## `Slide`

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | `string` | yes | Stable slide id. Link + morph targets reference it. |
| `background` | `string` | yes | Slide background (CSS color). |
| `transition` | `TransitionKind` | yes | `none \| fade \| slide \| zoom \| morph`. `morph` tweens matched element ids from the previous slide. |
| `elements` | `SlideElement[]` | yes | **Array order = paint order (z).** First element is at the back. |
| `notes` | `string` | yes | Speaker notes (travel in the file; shown in speaker view). |
| `name?` | `string` | no | Friendly label for link pickers / state badges. |
| `stateOf?` | `string` | no | Marks this slide a hidden *state* variant of the slide with this id (see [Interactive states](#interactive-states)). |
| `hidden?` | `boolean` | no | Hidden slide: kept in the deck and the editor (faded thumbnail, eye button), skipped when presenting and left out of the counter, frozen exports and published copies. |
| `hover?` | `{ type, dim?, default? }` | no | Present-mode hover behaviour: `type: 'focus-group'` (dim elements outside the hovered group) or `'reveal'` (`showOnHover` set swap; `default` names the resting set). |
| `comments?` | `Comment[]` | no | Review threads. Editor-only — never rendered in present/print, but saved in the file. |

### `Comment`

`{ id, author, text, at (ISO) }` plus an optional anchor and thread:

- Anchor: `elementId?` (thread pinned to an element), or `x?`/`y?` (a point in
  slide coordinates), or neither/dangling (the whole slide).
- `resolved?: boolean`; `replies?: Array<{ id, author, text, at }>`.

`window.tessera.comments()` returns the flat, typed-anchor list — the entry point
for tooling that processes flagged issues in a deck.

---

## Elements

Every element carries the common `ElementBase` fields, plus type-specific ones.

### `ElementBase` (shared by all)

| Field | Type | Notes |
|---|---|---|
| `id` | `string` | Identity. Shared ids across adjacent slides morph. |
| `x, y, w, h` | `number` | Frame in slide px (top-left origin). |
| `rotation` | `number` | Degrees, clockwise. |
| `opacity` | `number` | `0..1`. |
| `shadow?` | `ShadowSpec \| ShadowSpec[]` | Drop shadow(s): `{ x?, y?, blur, color }`. An array stacks (e.g. elevation + glow). Follows the element's alpha shape. |
| `fx?` | `Fx` | Presentation behaviour — runs in present mode only (see [`fx`](#fx-presentation-effects)). |
| `link?` | `string` | While presenting, clicking jumps to this slide id. `"@back"` returns to the slide shown before this one (a slide and its states count as one; with nothing before it, the previous slide). A shell from before `@back` ignores it. |
| `group?` | `string` | Semantic group tag — hover focus + multi-element present behaviours target it. |
| `groupId?` | `string` | *Editor* grouping (select/move as one). Distinct from `group`. |
| `showOnHover?` | `string` | In-slide hover reveal: visible only while an element whose `group` equals this value is hovered (with `slide.hover.type='reveal'`). |
| `role?` | `string` | Layout role (`title`/`subtitle`/`body`/`kicker` by convention) — drives cross-layout content moves. Free-form. |
| `annotation?` | `boolean` | The author's note to the builder ("chart here"): drawn in the editor as a dashed yellow box (N adds one), never rendered when presenting, printing or in any exported/published copy. Its frame says where the described thing goes; an agent builds it and deletes the box. |

The element `type` discriminant is one of: `text`, `shape`, `image`, `svg`,
`chart`, `table`, `media`, `poll`, `embed`.

### `text`

`type: "text"` — `html` (sanitized inline subset: `b/i/u/s/code/mark/br/span`;
in a left-aligned box a line holding nothing but one `<code>` span renders as a
code block, indented to its list level, and consecutive such lines join),
`fontSize`, `fontFamily`, `fontWeight`, `color`, `align` (`left|center|right`),
`valign` (`top|middle|bottom`), `lineHeight`. Optional `letterSpacing` (px) and
`placeholder` (a dimmed prompt shown while `html` is empty; hidden in
present/print).

Text also resolves dynamic-field tokens at render time — `{{page}}`,
`{{pages}}`, `{{title}}`, `{{date}}`, `{{time}}` — with an optional zero-pad
width on page/pages (`{{page:2}}` → `06`). The model stores the raw token;
only the rendered output is resolved, so numbering re-flows when slides move.

### `shape`

`type: "shape"` — `shape: rect | ellipse | triangle | arrow | line | path`,
plus `fill`, `stroke`, `strokeWidth`, `radius` (rect corner). Options:

- `fillGradient?`: `{ angle, stops: [{ at: 0..1, color }] }` — linear gradient;
  when set it wins over `fill` (kept as the solid fallback).
- `strokeStyle?`: `solid | dashed | dotted` (wins over legacy `strokeDash?`).
- **line** shapes take their color from `fill`, draw horizontally across the
  box (rotate for vertical), and accept tips `lineStart?`/`lineEnd?` =
  `none | arrow | dot | bar`.
- **path** shapes carry `d?` (SVG path data) authored in the `pathBox?`
  viewBox `[x, y, w, h]`.

### `image`

`type: "image"` — `src` (a `data:` URI or `"asset:<key>"`), `fit`
(`contain|cover|fill`), `radius`. Embed images as `data:` URIs in `doc.assets`
and reference them to keep the file self-contained.

### `svg`

`type: "svg"` — `asset?` (key into `doc.assets` holding raw SVG markup;
preferred, dedupes) or `markup?` (inline SVG). `css?` is injected inside the
svg and scoped to it at render (hover/focus/animation styles stay contained).
Prefer composing native `shape`/`text`/`path` elements when they can morph;
use `svg` for static artwork/geography.

### `chart`

`type: "chart"` — `option` is a **pure-JSON, ECharts-*shaped*** option object
(the format is ECharts-compatible; the renderer is the in-house `charts-lite`
engine, not ECharts). Static SVG snapshots on the editor canvas / thumbnails /
print; a live interactive instance (tooltips, wheel-zoom, drag-pan) while
presenting.

- `preset?`: `bar | line | pie | scatter` — the panel's re-seed key.
- `source?`: `{ tableId }` — live binding; the chart's labels + series values
  track that table element (data only; styling/axes preserved).

**Chart rules that bite:**

- Bar/line series `data` must be **plain numbers**. `{value, itemStyle}` item
  objects coerce to `0`; only **pie** takes `{name, value}`.
- Color **by series**, not per bar — per-item bar colors are unsupported.
- Formatters are **template strings only** (`{b}`, `{c}`, `{d}`) — never
  functions (they can't serialize).
- **Dual y-axis**: `yAxis` may be an array of two `{type:"value"}` axes; a
  series selects one via `yAxisIndex: 0|1`. Give the second axis
  `axisLabel:{formatter:"{value}%"}` for a percentage scale.
- Unknown option keys degrade gracefully (ignored, never fatal).

### `table`

`type: "table"` — a real HTML `<table>` (table-layout fixed), rendered
identically on canvas/thumbnails/present/print.

- `columns`: `Array<{ w }>` — fractional column weights, normalised at render.
- `rows`: `Array<{ cells: TableCell[] }>` where `TableCell` = `{ html, align?,
  color?, bg?, bold? }` (`html` is the same sanitized inline subset as text).
- `header`: `boolean` — treat row 0 as a styled header.
- `style`: `TableStyle` = `{ headerBg, headerColor, zebra?, borderColor,
  borderWidth, cellPadX, cellPadY, fontSize, fontFamily?, color, radius,
  rules?, headerRule?, headerCaps? }`. `rules` is `grid` (absent: every cell
  boxed) or `rows` (a hairline between rows only); `headerRule` is the colour of
  a 2px rule under the header row; `headerCaps` sets the header in small
  letter-spaced capitals. All three are optional and ignored by older shells.
  In cell `html`, `<code>` renders as a command chip and `<mark>` as a tag in the
  theme accent (filled when it wraps `<b>`).

Cohesion lives in `style`; cells carry only overrides. Morphs as a box —
cell *content* does not morph. In tab-to-tab sync `rows` is a whole-value LWW
register (concurrent different-cell edits are last-writer-wins).

### `media`

`type: "media"` — `kind: video | audio`, `src` (a `data:` URI = embedded, an
external URL / relative path = referenced, or `"asset:<key>"`). Video also
takes `poster?` (`data:`/`asset:`/URL), `fit?` (`contain|cover|fill`),
`radius?`. Playback flags: `controls?`, `autoplay?`, `loop?`, `muted?`.

- **Autoplay fires only in present mode** (never on the canvas or in
  thumbnails), and browsers require `muted: true` for a video to autoplay — so
  `defaultMedia` mutes video by default.
- Embed only **short** clips. The editor warns above `MEDIA_EMBED_BUDGET`
  (8 MB) and offers a URL instead — a big data URI makes the file slow to open
  and save.

### `poll`

`type: "poll"` — an audience question. Required: `question` (plain text) and
`code` (this question's answer bucket, `/^[a-z0-9]{4,12}$/`). Optional:
`service?` (poll-service base URL for this one question; absent = the viewer's
`localStorage['tessera-poll-url']`, else the deck's `doc.poll.service`, else the
build's `DEFAULT_POLL_HOST` — empty unless the shell was built with
`POLL_HOST`), `summary?` +
`summaryAt?` (the last AI summary), `prompt?` (extra instruction for the
summarizer), `model?` (model slug override), and the usual `fontSize?` /
`fontFamily?` / `color?` / `accent?`.

**What the room is asked to do** — `kind?`, absent = `"open"`:

| `kind` | Extra fields | Answer wire value | Reported as |
|---|---|---|---|
| `"open"` | — | free text | AI themes (`summary`) |
| `"choice"` | `options: string[]`, `multi?: boolean` | the option's own text; `multi` sends a JSON array of picked option strings | a bar per option (`tallyChoices`) |
| `"rating"` | `min?` `max?` (default 1..5), `minLabel?` `maxLabel?` | the number as digits | the average + distribution (`ratingStats`) |

One wire shape for all three: an answer is always a string, so the service is
unchanged by question kind and answers already collected survive an edit to the
options. Tallying is a client-side read (`slides/src/model.ts`), shared by the
live slide and the spreadsheet export so they can never disagree.

`requireName?: boolean` (absent = anonymous) makes the audience page ask for a
name once per session and send it with every answer. Names are stored in the
service alongside the answer, are **never** sent to the summarizer, and reach
the presenter only through the Excel export.

`multi?: boolean` (`choice` only, absent = one pick) lets the room pick more
than one option. The wire shape stays one string: instead of submitting on the
first tap, the join page's option buttons toggle and a Send button posts
`JSON.stringify(picks)` — the picked options' own text, in the author's order.
`tallyChoices` recognizes an answer whose text parses as a JSON array of
strings as several picks: each matching one is counted, an unmatched one lands
under `other`, and `total` still counts ANSWERS (respondents) rather than
picks, so a `multi` chart's percentages read "x% of the room picked this," not
"x% of all picks were this."

- **Renders deterministically everywhere** — question, join URL + QR, and any
  saved `summary`. The live parts (response count, Summarize, the raw-response
  toggle) exist **only in present mode** (`mountLivePolls`), the same split that
  keeps `media` from autoplaying on the canvas. A poll slide therefore opens,
  prints, and reads correctly with no network at all.
- **Answers are never stored in the file.** Only `summary` is written back, so a
  deck you reshare records what the room said without carrying every individual
  response with it. Answers live in the poll service; see
  `server/poll-worker/README.md` (the older Vercel service is no longer
  shipped).
- **The join code is the only capability.** It is printed on a projector by
  design, so treat both question and answers as public.
- **Two codes, two jobs.** `doc.poll.session` is what the audience *joins* — one
  QR for the whole talk, whose page follows the question being presented — and
  `code` is where *this* question's answers are stored. A deck with no session
  falls back to printing `code` itself. Session codes carry an `s` prefix and
  question codes never can (the alphabet has no `s`), so the audience page can
  tell them apart with no round trip.
- **A copied poll gets a fresh `code`** (`remintPollCodes`, called from layout
  instantiation, paste, and duplicate) — two elements sharing a code would pool
  their answers into one poll. The one exception is a state slide, which is
  another view of the same question and keeps it. A forked DOCUMENT (a template
  open, "Save a copy…" for another room) re-mints `poll.session` for the same reason:
  two speakers must not steer each other's audience.

### `embed`

`type: "embed"` — a live web page in the slide, rendered as a sandboxed
`<iframe>`. The only element that executes JavaScript.

| Field | Type | Notes |
|---|---|---|
| `asset?` | `string` | key into `doc.assets` holding the page's HTML → `srcdoc` |
| `html?` | `string` | raw inline HTML, used when `asset` is unset |
| `src?` | `string` | URL to load; only used when `asset`/`html` are unset |
| `poster?` | `string` | still for canvas/thumbnails/print (`data:`/`asset:`) |
| `zoom?` | `number` | logical viewport is `w/zoom × h/zoom`, scaled to the box |
| `radius?` | `number` | corner radius, px |
| `sandbox?` | `string[]` | extra tokens on top of `allow-scripts` |
| `liveInEditor?` | `boolean` | also run on the editor canvas (default off) |

- **Inline beats remote.** `asset`/`html` travels in the file and works
  offline; `src` makes the deck depend on a host being reachable.
- **`allow-same-origin` is stripped at render time** on every embed EXCEPT one
  loading a cross-origin `http(s)` `src`. In a sandbox the token means "keep
  your own origin"; for an inline (`asset`/`html`) page that origin is the
  parent's, so granting it would hand the frame this document — and the
  document holds the deck's E2EE room keys. For a third-party URL the origin is
  the third party's and the parent stays unreachable, so the token is honoured
  when the element asks for it. A hosted player (YouTube, Vimeo) renders a
  blank rectangle without it.
- **Live in present mode only** unless `liveInEditor` is set; every other
  surface rasterizes slides and cannot rasterize an iframe, hence `poster`.
- Keyboard focus inside the frame captures the arrow keys, so the deck stops
  advancing until the viewer clicks the slide background.

---

## `fx` (presentation effects)

All `fx` behaviour runs in **present mode only**.

| Field | Type | Meaning |
|---|---|---|
| `enter?` | `'fade-up' \| 'fade' \| 'fade-down' \| 'slide-left' \| 'slide-right' \| 'slide-up' \| 'slide-down'` | Entrance animation. `fade-*` nudge ~16px; `slide-*` sweep ~120px from an edge. Only runs on non-morph arrivals. |
| `order?` | `number` | Stagger step in the entrance sequence; **equal values enter together**. |
| `countUp?` | `boolean` | Animate numeric parts of the text from 0 to their final value. |
| `ambient?` | `'kenburns'` | Continuous ambient motion for full-bleed photos. |
| `ken?` | `{ dir?, scale?, duration? }` | Ken-burns tuning. `dir: 'drift'` (default) is an endless slow yoyo zoom; `'out'`/`'in'` play once per slide entry (`'out'` starts zoomed by `scale` and settles). `duration` in seconds. |
| `loop?` | dash-march or motion-path | Continuous loop (below). |

`loop` is one of:

- `{ type: 'dash-march', distance?, duration? }` — marching dashed strokes.
- `{ type: 'motion-path', path, duration, delay?, ease?, speeds? }` — the
  element travels an SVG path **relative to its rest position** (the first
  anchor is `0,0`). `ease` sets per-lap tempo; `speeds[]` gives per-anchor speed
  multipliers (`1` = normal, `<1` dwells, `>1` rushes; length matches the
  anchor count). Never combine a motion-path loop with an entrance tween.

---

## Interactive states

A slide with `stateOf: "<parent-id>"` is a hidden variant of its parent:

- Skipped by linear navigation. Reached only by element `link`s (`link: "@back"` leaves for the slide the show came from).
- While on a state, `ArrowLeft` returns to the parent, `ArrowRight` continues
  *past* it.
- If it shares element ids with its parent (or a sibling state) and the
  transition is `morph`, the matched elements glide between the two.

State slides live adjacent to their parent in `slides[]` and render nested in
the editor sidebar. A clickable trigger should be a padded transparent hit
rect, not the label text itself.

---

## Layouts

`doc.layouts` holds `Slide`-shaped templates (plus the built-ins in `model.ts`).
Instantiating a layout **keeps element ids** — slides born from the same layout
share ids, so their common chrome morphs across transitions and stays traceable
for a re-apply merge.

Applying a layout to an existing slide matches donors first by id, then by
`role` (same element type required); the layout supplies frame + typography
while content (text `html`, `link`) rides along. Layout-owned leftovers are
dropped unless they are text someone actually wrote; user extras survive on top.

---

## Legacy collaboration fields

`doc.collab` (`room`, `key`, `on`, `sync`, `writerPub`, `writerPriv`, `role`)
was written by shells that had the end-to-end-encrypted relay. The relay and
its Share UI were removed on 2026-10-22: a current shell preserves the field
(the format is additive) but never connects with it. Two tabs or files with
one `docId` still merge their edits over BroadcastChannel in the same browser
profile; that needs no `collab`. The old field-by-field spec is in git history
(`git log -- docs/format.md`).

---

## File modes

| Mode | Set by | Behaviour |
|---|---|---|
| **Editable deck** | (default) | Boots the editor; saves rewrite the file in place. |
| **Template** | `template: true` | Every open mints a fresh `docId`, drops `collab` and re-mints every poll code (`parseDoc` strips the flag) — each opener gets an independent deck. |
| **Player / presentation package** | `readonly: true` | Boots straight into the presentation; never shows the editor. Collab is stripped from the saved copy. |

**Editing a template is a mode of its own.** Opening one CONSUMES the flag —
that is the instantiation — so by the time you are looking at a master
template you are holding an ordinary deck, and ⌘S would write it back as one:
same `docId` for everybody and one shared poll session. Edit a master on disk
instead (`slide.py`, or splice the JSON) and keep `template: true` in it; a
copy meant as a new deck gets its own `docId` and poll codes with
`slide.py fork --polls`.

Encryption is orthogonal: the `#tessera-doc` block may hold a `tessera/enc`
envelope (PBKDF2-SHA-256 + AES-GCM over the doc JSON) instead of plaintext
document JSON — boot shows a password gate, and saves stay encrypted. The
current editor has no UI to set or remove a password. The envelope is still plaintext
JSON in the block, so the splice contract holds.

---

## Format invariants (do not break)

1. `format: "tessera/slides"` plus **additive, optional** fields — old files open
   in newer shells; unknown fields survive parse → serialize.
2. Element **ids are identity** — morph, states, and links all key off them.
   Generators must emit deterministic ids.
3. The data-block JSON stays `<`-escaped; text HTML and chart options stay pure
   data (no functions, sanitized HTML) — a document can never smuggle code.
4. Asset references are `asset:` keys into `doc.assets`; a self-contained file
   fetches nothing external at view time.
5. Motion paths are stored **relative** to the element's rest position; the
   first path anchor is that position by definition.
6. Every document carries a stable `docId` — never derive it from content,
   never regenerate it on save.

## Minimal valid document

```json
{
  "format": "tessera/slides",
  "version": 1,
  "title": "My deck",
  "size": { "width": 1280, "height": 720 },
  "theme": {
    "background": "#101418", "color": "#F2F0EA",
    "accent": "#FF9E8A", "fontFamily": "system-ui, sans-serif"
  },
  "slides": [
    {
      "id": "s1", "background": "#101418", "transition": "none",
      "notes": "speaker notes here",
      "elements": [
        {
          "id": "t1", "type": "text",
          "x": 96, "y": 260, "w": 1088, "h": 160,
          "rotation": 0, "opacity": 1,
          "html": "Hello from a tool.",
          "fontSize": 88, "fontFamily": "system-ui, sans-serif",
          "fontWeight": 800, "color": "#F2F0EA",
          "align": "left", "valign": "top", "lineHeight": 1.1
        }
      ]
    }
  ],
  "modified": "2026-07-19T00:00:00.000Z"
}
```

`docId` is omitted above for brevity — `parseDoc` mints one on load. When a
tool *creates* a document from scratch, generate a fresh uuid for `docId`.
