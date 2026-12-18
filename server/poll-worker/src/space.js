// One Durable Object per poll ("c:CODE") or join code ("s:CODE").
//
// It replaces Firestore: the poll document, its answers and its images live in
// this object's SQLite, and the route handlers run INSIDE it (src/index.js
// forwards the request here). Running here rather than in the Worker matters on
// the Free plan: a Worker request gets 10 ms of CPU, a Durable Object request
// 30 s, which is what clustering, a 1.6 MB help photo or a 600 kB upload need.
//
// It also replaces polling. Pages keep a WebSocket to GET /api/live, and every
// write here sends one small {"t":"changed"} to each of them; a page re-reads
// over HTTP only after that (see public/live.js). The socket uses the
// hibernation API, so an idle room costs nothing between changes, and
// "ping" is answered without waking the object.
//
// It also holds the game layer of an activity poll (docs/game.md): tables
// `players`, `moves`, `privates` and the kv fields gameState / gameV /
// gameEpoch / gameAccept / gameSeq. Live sockets have a channel: one opened with
// `&ch=state` (a phone) hears only state-channel writes (game state, private,
// kick, reset); a default one (a screen, a figure) hears every write.

import { DurableObject } from 'cloudflare:workers'
import { current } from './context.js'
import { runHandler } from './adapter.js'
import poll from './api/poll.js'
import answer from './api/answer.js'
import upload from './api/upload.js'
import blob from './api/blob.js'
import summarize from './api/summarize.js'
import cluster from './api/cluster.js'
import draw from './api/draw.js'
import help from './api/help.js'
import remix from './api/remix.js'
import session from './api/session.js'
import game from './api/game.js'
import ai from './api/ai.js'
import follow from './api/follow.js'
import ask from './api/ask.js'
import { MAX_GAME_PLAYERS, MAX_GAME_MOVES, MAX_GAME_MOVES_PER_READ } from './api/_lib.js'

export const ROUTES = { poll, answer, upload, blob, summarize, cluster, draw, help, remix, session, game, ai, follow, ask }

/** Socket tags (hibernation API): the channel a page listens on. `follow`
 *  (a laptop following the slides) hears only the slide on screen, sent in the
 *  message itself (followSet), never the coalesced "changed" signals. */
const CHANNELS = ['all', 'state']
const SOCKET_TAGS = [...CHANNELS, 'follow']

/** Broadcasts are coalesced: a burst of answers is one signal per window. */
const SIGNAL_EVERY_MS = 400

/** Cap live WebSocket connections per Durable Object. */
const MAX_WS_PER_SPACE = 1000
/** Slides kept as text for the laptops' assistant (briefPut). */
const MAX_BRIEFS = 300

/** Retention window for idle Durable Objects (30 days); enforced via alarm(). */
const RETENTION_MS = 30 * 24 * 3600_000

export class Space extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.key = ''
    this.ans = null            // answers cache: [{id, text, at, name}] oldest first, or null
    this.signals = { all: { last: 0, timer: 0 }, state: { last: 0, timer: 0 } }   // per channel
    this.lastAlarmAt = 0
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`)
      this.sql.exec(`CREATE TABLE IF NOT EXISTS answers (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, name TEXT, v TEXT)`)
      this.sql.exec(`CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, bytes BLOB NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, at TEXT NOT NULL)`)
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`)
      // The game layer. `owner` is namespaced (`slot:<slot>` or `pid:<pid>`).
      this.sql.exec(`CREATE TABLE IF NOT EXISTS players (pid TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL, kicked INTEGER NOT NULL DEFAULT 0)`)
      this.sql.exec(`CREATE TABLE IF NOT EXISTS moves (seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, k TEXT NOT NULL, pid TEXT NOT NULL, slot TEXT, data TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (owner, k))`)
      this.sql.exec(`CREATE INDEX IF NOT EXISTS moves_pid ON moves (pid)`)
      this.sql.exec(`CREATE TABLE IF NOT EXISTS privates (pid TEXT PRIMARY KEY, v TEXT NOT NULL)`)
      this.key = this.sql.exec(`SELECT v FROM meta WHERE k = 'key'`).toArray()[0]?.v ?? ''
    })
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
  }

  // --- retention alarm --------------------------------------------------------

  /** Record last write time and schedule a retention alarm 30 days out. */
  touch() {
    const now = Date.now()
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('lastWrite', ?)`, String(now))
    if (!this.lastAlarmAt || now - this.lastAlarmAt > 3600_000) {
      this.lastAlarmAt = now
      this.ctx.waitUntil(this.ctx.storage.setAlarm(now + RETENTION_MS).catch(() => {}))
    }
  }

  /** Prune stale blobs and poll/game data once idle past RETENTION_MS. */
  async alarm() {
    const last = Number(this.sql.exec(`SELECT v FROM meta WHERE k = 'lastWrite'`).toArray()[0]?.v || 0)
    const now = Date.now()
    if (last && now - last < RETENTION_MS) {
      await this.ctx.storage.setAlarm(last + RETENTION_MS)
      return
    }
    this.sql.exec(`DELETE FROM blobs`)
    this.sql.exec(`DELETE FROM answers`)
    this.sql.exec(`DELETE FROM players`)
    this.sql.exec(`DELETE FROM moves`)
    this.sql.exec(`DELETE FROM privates`)
    this.sql.exec(`DELETE FROM kv`)
    this.sql.exec(`DELETE FROM meta WHERE k = 'lastWrite'`)
    this.ans = []
    this.lastAlarmAt = 0
  }

  // --- HTTP -----------------------------------------------------------------

  async fetch(request) {
    const url = new URL(request.url)
    const key = request.headers.get('x-space') ?? ''
    if (key && key !== this.key) {
      this.key = key
      this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('key', ?)`, key)
    }
    const route = url.pathname.replace(/^\/api\//, '')
    if (route === 'live') return this.live(request)
    const handler = Object.hasOwn(ROUTES, route) ? ROUTES[route] : null
    if (!handler) return new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } })
    const bodyText = request.headers.get('x-body-read') === '1' ? await request.text() : undefined
    return current.run({ self: this }, () => runHandler(handler, request, { url, bodyText }))
  }

  live(request) {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('{"error":"expected a WebSocket"}', { status: 426, headers: { 'content-type': 'application/json' } })
    }
    if (this.ctx.getWebSockets().length >= MAX_WS_PER_SPACE) {
      return new Response('{"error":"too many live connections"}', { status: 429, headers: { 'content-type': 'application/json' } })
    }
    const [client, server] = Object.values(new WebSocketPair())
    const asked = new URL(request.url).searchParams.get('ch')
    const ch = SOCKET_TAGS.includes(asked) ? asked : 'all'
    this.ctx.acceptWebSocket(server, [ch])
    server.send('{"t":"hello"}')
    // a laptop that (re)connects is told where the show is at once: no GET
    if (ch === 'follow') {
      const f = this.followGet()
      if (f) server.send(JSON.stringify({ t: 'follow', ...f }))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  webSocketMessage(ws) {
    // Pages send only "ping", which the hibernation auto-response answers.
    try { ws.close(1008, 'unexpected message') } catch {}
  }
  webSocketClose(ws, code) {
    const safe = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
    try { ws.close(safe) } catch {}
  }
  webSocketError(ws) { try { ws.close(1011) } catch {} }

  /** Tell the open pages that something here changed. Every write wakes the
   *  default ('all') sockets; a state-channel write (`ch = 'state'`: game state,
   *  private, kick, reset) also wakes the `&ch=state` ones. */
  changed(ch = 'all') {
    this.signal('all')
    if (ch === 'state') this.signal('state')
  }

  /** One coalesced {"t":"changed"} per channel per SIGNAL_EVERY_MS. */
  signal(tag) {
    if (!CHANNELS.includes(tag)) return
    const s = this.signals[tag]
    const msg = tag === 'state' ? '{"t":"changed","ch":"state"}' : '{"t":"changed"}'
    const send = () => {
      s.timer = 0
      s.last = Date.now()
      for (const ws of this.ctx.getWebSockets(tag)) { try { ws.send(msg) } catch {} }
    }
    const now = Date.now()
    if (now - s.last >= SIGNAL_EVERY_MS) {
      send()
    } else if (!s.timer) {
      const wait = SIGNAL_EVERY_MS - (now - s.last)
      this.ctx.waitUntil(new Promise((resolve) => {
        s.timer = setTimeout(() => {
          try { send() } finally { resolve() }
        }, wait)
      }))
    }
  }

  // --- the poll document (Firestore polls/{code}) ------------------------------

  pollGet() {
    const rows = this.sql.exec(`SELECT k, v FROM kv`).toArray()
    if (!rows.length) return null
    const out = {}
    for (const r of rows) out[r.k] = JSON.parse(r.v)
    return out
  }

  /** Upsert the named fields only, like a Firestore PATCH with an updateMask.
   *  Values are coerced as _lib's old toFields did: integers, booleans, else
   *  strings; undefined and null are skipped. */
  pollSet(patch) {
    let n = 0
    for (const [k, v] of Object.entries(patch ?? {})) {
      if (v === undefined || v === null) continue
      const val = typeof v === 'number' ? Math.trunc(v) : typeof v === 'boolean' ? v : String(v)
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, k, JSON.stringify(val))
      n++
    }
    if (n) { this.touch(); this.changed() }
  }

  /** Optimistic CAS on a single kv string field: applies `patch` only when `kv[key] ?? ''` equals `expected`. */
  pollSetIf(key, expected, patch) {
    const cur = this.kvGet(key) ?? ''
    if (cur !== expected) return false
    this.pollSet(patch)
    return true
  }

  /** Atomically consume `amount` from a per-day quota counter stored in `kv`. */
  quotaConsume(dayKey, countKey, day, limit, amount = 1) {
    const curDay = this.kvGet(dayKey)
    const used = curDay === day ? Number(this.kvGet(countKey)) || 0 : 0
    if (used + amount > limit) return { ok: false, used }
    const next = used + amount
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, dayKey, JSON.stringify(String(day)))
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, countKey, JSON.stringify(Math.trunc(next)))
    this.touch()
    return { ok: true, used: next }
  }

  /** Atomically claim a cooldown timestamp if at least `ms` has elapsed since the previous one. */
  cooldownClaim(key, ms) {
    const now = Date.now()
    const prev = this.kvGet(key)
    const last = prev ? Date.parse(prev) : 0
    const wait = last + ms - now
    if (wait > 0) return { ok: false, wait }
    const at = new Date(now).toISOString()
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, key, JSON.stringify(at))
    this.touch()
    return { ok: true, at }
  }

  // --- answers (polls/{code}/answers) ------------------------------------------

  answersList() {
    if (!this.ans) {
      this.ans = this.sql.exec(`SELECT id, text, at, name FROM answers ORDER BY at, seq`).toArray()
        .map((r) => ({ id: r.id, text: r.text, at: r.at, name: r.name ?? '' }))
    }
    // A copy so callers never mutate the in-memory cache.
    return this.ans.slice()
  }

  answersCount() { return this.ans ? this.ans.length : this.answersList().length }

  answerAdd(text, name) {
    const id = autoId()
    const at = new Date().toISOString()
    const seq = (this.sql.exec(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM answers`).one()).n
    this.sql.exec(`INSERT INTO answers (id, seq, text, at, name) VALUES (?, ?, ?, ?, ?)`, id, seq, text, at, name || null)
    if (this.ans) this.ans.push({ id, text, at, name: name || '' })
    this.touch()
    this.changed()
    return this.answersCount()
  }

  /** Atomic check-and-insert for POST /api/answer: checks closed & cap, inserts, seeds question/createdAt, returns true count. */
  answerAddChecked({ text, name, maxAnswers, question, lecturer = false }) {
    const poll = this.pollGet()
    if (poll?.closed) return { status: 403, body: { error: 'This question is closed.', closed: true } }
    if (this.answersCount() >= maxAnswers) return { status: 429, body: { error: 'this poll is full' } }
    const id = autoId()
    const at = new Date().toISOString()
    const seq = (this.sql.exec(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM answers`).one()).n
    this.sql.exec(`INSERT INTO answers (id, seq, text, at, name) VALUES (?, ?, ?, ?, ?)`, id, seq, text, at, name || null)
    if (this.ans) this.ans.push({ id, text, at, name: name || '' })
    if (!poll?.question && question) {
      const cap = lecturer ? 2000 : 300
      const cleanQ = String(question).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, cap)
      if (cleanQ) {
        this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('question', ?)`, JSON.stringify(cleanQ))
        this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('createdAt', ?)`, JSON.stringify(at))
      } else if (!poll) {
        this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('createdAt', ?)`, JSON.stringify(at))
      }
    } else if (!poll) {
      this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('createdAt', ?)`, JSON.stringify(at))
    }
    this.touch()
    this.changed()
    return { status: 200, body: { ok: true, count: this.answersCount() } }
  }

  answersDelete() {
    const n = this.answersCount()
    this.sql.exec(`DELETE FROM answers`)
    this.ans = []
    this.changed()
    return n
  }

  vectorsList() {
    const out = {}
    for (const r of this.sql.exec(`SELECT id, v FROM answers WHERE v IS NOT NULL`)) out[r.id] = r.v
    return out
  }

  vectorsPut(byId) {
    for (const [id, v] of Object.entries(byId ?? {})) this.sql.exec(`UPDATE answers SET v = ? WHERE id = ?`, String(v), id)
  }

  // --- images (polls/{code}/blobs) ---------------------------------------------

  blobPut(id, bytes, mime) {
    this.sql.exec(`INSERT INTO blobs (id, bytes, mime, size, at) VALUES (?, ?, ?, ?, ?)`, id, bytes, mime, bytes.byteLength, new Date().toISOString())
    this.touch()
    this.changed()
    return id
  }

  /** Atomic check-and-insert for POST /api/upload: requires existing poll (unless lecturer), enforces count and total byte cap. */
  blobPutChecked(id, bytes, mime, { maxCount, maxBytes, requirePoll = true, lecturer = false }) {
    const poll = this.pollGet()
    if (poll?.closed) return { status: 403, body: { error: 'This question is closed.', closed: true } }
    if (requirePoll && !lecturer && !poll) {
      return { status: 403, body: { error: 'This poll is not open for uploads.' } }
    }
    const stats = this.sql.exec(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM blobs`).one()
    if (stats.n >= maxCount) return { status: 429, body: { error: 'this poll is full' } }
    if (stats.total + bytes.byteLength > maxBytes) {
      return { status: 429, body: { error: 'storage limit reached for this poll' } }
    }
    this.sql.exec(`INSERT INTO blobs (id, bytes, mime, size, at) VALUES (?, ?, ?, ?, ?)`, id, bytes, mime, bytes.byteLength, new Date().toISOString())
    this.touch()
    this.changed()
    return { status: 200, id }
  }

  blobGet(id) {
    const r = this.sql.exec(`SELECT bytes, mime FROM blobs WHERE id = ?`, id).toArray()[0]
    return r ? { body: new Uint8Array(r.bytes), mime: r.mime || 'image/jpeg' } : null
  }

  blobIds() { return this.sql.exec(`SELECT id FROM blobs ORDER BY at`).toArray().map((r) => r.id) }

  blobsDelete() {
    const n = this.sql.exec(`SELECT COUNT(*) AS n FROM blobs`).one().n
    this.sql.exec(`DELETE FROM blobs`)
    this.changed()
    return n
  }

  // --- the session (sessions/{code}) ---------------------------------------------

  sessionGet() {
    const p = this.pollGet()
    // what the join page needs to offer the slides on a laptop: never the slide
    const f = this.followGet()
    const follow = f?.on && f.url ? { on: true, url: f.url } : null
    // a join code whose laptops follow is a session before any question is asked
    if (!p || (p.activeJson === undefined && !f)) return null
    let active = null
    if (p.activeJson) { try { active = JSON.parse(p.activeJson) } catch { active = null } }
    return { active, at: p.at ?? '', follow }
  }

  sessionSet(active) {
    const at = new Date().toISOString()
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('activeJson', ?)`, JSON.stringify(active ? JSON.stringify(active) : ''))
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('at', ?)`, JSON.stringify(at))
    this.touch()
    this.changed()
    return { active: active ?? null, at }
  }

  // --- laptops following the slides (src/api/follow.js) ----------------------------

  followGet() {
    const r = this.sql.exec(`SELECT v FROM kv WHERE k = 'followJson'`).toArray()[0]
    if (!r) return null
    try { return JSON.parse(JSON.parse(r.v)) } catch { return null }
  }

  /** Store the slide on screen and push it to every following laptop. Only a
   *  change of `on` or `url` wakes the join pages (the default channel), so the
   *  phones are not re-read at every slide. */
  followSet(next, { brief = null, deck = '' } = {}) {
    if (brief) this.briefPut(brief)
    if (deck) this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('followDeck', ?)`, JSON.stringify(deck))
    const prev = this.followGet()
    // a toggle from the editor sends no slide: keep where the show is
    const f = { ...next, at: new Date().toISOString() }
    if (!f.slide && prev?.slide) f.slide = prev.slide
    if (!f.furthest && prev?.furthest) f.furthest = prev.furthest
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('followJson', ?)`, JSON.stringify(JSON.stringify(f)))
    this.touch()
    const msg = JSON.stringify({ t: 'follow', ...f })
    for (const ws of this.ctx.getWebSockets('follow')) { try { ws.send(msg) } catch {} }
    if (!prev || prev.on !== f.on || (prev.url ?? '') !== (f.url ?? '')) this.changed()
    return f
  }

  /** The slides the presenter has shown, as text for the laptops' assistant
   *  (src/api/ask.js): one row per slide, the order they were first shown in,
   *  at most MAX_BRIEFS (the oldest goes first). */
  briefPut(b) {
    const order = (this.kvGet('briefOrder') ?? []).filter((id) => id !== b.id)
    order.push(b.id)
    while (order.length > MAX_BRIEFS) this.sql.exec(`DELETE FROM kv WHERE k = ?`, 'brief:' + order.shift())
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, 'brief:' + b.id, JSON.stringify({ title: b.title, text: b.text }))
    this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('briefOrder', ?)`, JSON.stringify(order))
  }

  /** `{deck, slides: [{id, title, text}]}` in the order they were shown. */
  briefs() {
    const order = this.kvGet('briefOrder') ?? []
    const slides = []
    for (const id of order) {
      const b = this.kvGet('brief:' + id)
      if (b) slides.push({ id, title: String(b.title ?? ''), text: String(b.text ?? '') })
    }
    return { deck: String(this.kvGet('followDeck') ?? ''), slides }
  }

  // --- the game layer (docs/game.md) ---------------------------------------------
  //
  // Each op is ONE synchronous method: nothing else runs on this object between
  // its check and its write, so a `first` move and a compare-and-set are atomic.
  // Ops return {status, body} for the handler (src/api/game.js) to send.

  kvGet(k) {
    const r = this.sql.exec(`SELECT v FROM kv WHERE k = ?`, k).toArray()[0]
    return r ? JSON.parse(r.v) : undefined
  }

  /** `text` is already JSON (serialized and size-checked by the handler). */
  kvPutJson(k, text) { this.sql.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`, k, text) }

  gameMeta() {
    let epoch = this.kvGet('gameEpoch')
    if (!epoch) { epoch = newEpoch(); this.kvPutJson('gameEpoch', JSON.stringify(epoch)) }
    return { v: this.kvGet('gameV') ?? 0, epoch, accept: this.kvGet('gameAccept') ?? null, seq: this.kvGet('gameSeq') ?? 0 }
  }

  gamePlayer(pid) { return this.sql.exec(`SELECT pid, name, at, kicked FROM players WHERE pid = ?`, pid).toArray()[0] ?? null }

  gameMe(pid) {
    const p = this.gamePlayer(pid)
    const priv = this.sql.exec(`SELECT v FROM privates WHERE pid = ?`, pid).toArray()[0]
    const rows = this.sql.exec(`SELECT seq, k, slot, data, at FROM moves WHERE pid = ? ORDER BY seq`, pid).toArray()
    const counts = new Map()
    for (const r of rows) counts.set(r.k, (counts.get(r.k) || 0) + 1)
    const moves = {}
    for (const r of rows) {
      const entry = { data: JSON.parse(r.data), at: r.at, seq: r.seq, ...(r.slot ? { slot: r.slot } : {}) }
      if (!r.slot) {
        moves[r.k] = entry
      } else {
        // When a player holds multiple moves sharing key `k` (multi-slot or unslotted+slotted),
        // expose each slotted move under `slot/k` too so none are silently clobbered, while
        // keeping `moves[k]` backwards-compatible (and never overwriting an unslotted move).
        if (counts.get(r.k) > 1) moves[`${r.slot}/${r.k}`] = entry
        if (!Object.hasOwn(moves, r.k) || moves[r.k].slot) moves[r.k] = entry
      }
    }
    return { pid, name: p?.name ?? '', joined: !!p, kicked: !!p?.kicked, private: priv ? JSON.parse(priv.v) : null, moves }
  }

  /** GET /api/game. `pid`: a phone's own view; `lecturer`: the roster and the moves after `since`. */
  gameRead({ pid, lecturer, since } = {}) {
    const m = this.gameMeta()
    const out = {
      v: m.v, epoch: m.epoch, state: this.kvGet('gameState') ?? {}, accept: m.accept,
      count: this.sql.exec(`SELECT COUNT(*) AS n FROM players WHERE kicked = 0`).one().n,
    }
    if (pid) out.me = this.gameMe(pid)
    if (lecturer) {
      out.players = this.sql.exec(`SELECT pid, name, at, kicked FROM players ORDER BY at, pid`).toArray()
        .map((r) => ({ pid: r.pid, name: r.name, at: r.at, kicked: !!r.kicked }))
      const rows = this.sql.exec(`SELECT seq, pid, k, slot, data, at FROM moves WHERE seq > ? ORDER BY seq LIMIT ?`,
        Math.max(0, Math.trunc(Number(since) || 0)), MAX_GAME_MOVES_PER_READ + 1).toArray()
      const more = rows.length > MAX_GAME_MOVES_PER_READ
      if (more) rows.length = MAX_GAME_MOVES_PER_READ
      out.moves = rows.map((r) => ({ seq: r.seq, pid: r.pid, k: r.k, ...(r.slot ? { slot: r.slot } : {}), data: JSON.parse(r.data), at: r.at }))
      // The highest seq handed out; when the read was paged, the last one returned.
      out.seq = more ? rows.at(-1).seq : m.seq
      if (more) out.more = true
    }
    return out
  }

  gameJoin(pid, name) {
    const m = this.gameMeta()
    const p = this.gamePlayer(pid)
    if ((!p || p.kicked) && m.accept && m.accept.join === false) {
      return { status: 403, body: { error: 'Joining is closed.', closed: true } }
    }
    if (!p) {
      if (this.sql.exec(`SELECT COUNT(*) AS n FROM players`).one().n >= MAX_GAME_PLAYERS) {
        return { status: 429, body: { error: 'This game is full.' } }
      }
      this.sql.exec(`INSERT INTO players (pid, name, at, kicked) VALUES (?, ?, ?, 0)`, pid, name ?? '', Date.now())
    } else {
      this.sql.exec(`UPDATE players SET kicked = 0, name = ? WHERE pid = ?`, name ?? p.name, pid)
    }
    this.touch()
    this.changed()
    return { status: 200, body: { pid, epoch: m.epoch, name: name ?? p?.name ?? '' } }
  }

  /** {pid, k, slot?, data (JSON text), mode: 'last' | 'first'} */
  gameMove({ pid, k, slot, data, mode }) {
    const at = Date.now()
    const p = this.gamePlayer(pid)
    if (!p) return { status: 403, body: { error: 'Join the game first.', joined: false } }
    if (p.kicked) return { status: 403, body: { error: 'You were removed from this game.', kicked: true } }
    const m = this.gameMeta()
    if (!accepts(m.accept, k, at)) return { status: 403, body: { error: 'This round is closed.', closed: true } }
    const owner = slot ? 'slot:' + slot : 'pid:' + pid
    const prev = this.sql.exec(`SELECT seq, pid, at FROM moves WHERE owner = ? AND k = ?`, owner, k).toArray()[0]
    if (prev && mode === 'first') return { status: 409, body: { error: 'taken', by: prev.pid, at: prev.at } }
    if (!prev && this.sql.exec(`SELECT COUNT(*) AS n FROM moves`).one().n >= MAX_GAME_MOVES) {
      return { status: 429, body: { error: 'This game has taken all the moves it can.' } }
    }
    const seq = m.seq + 1
    this.kvPutJson('gameSeq', String(seq))
    if (prev) this.sql.exec(`DELETE FROM moves WHERE seq = ?`, prev.seq)
    this.sql.exec(`INSERT INTO moves (seq, owner, k, pid, slot, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)`, seq, owner, k, pid, slot || null, data, at)
    this.touch()
    this.changed()
    return { status: 200, body: { ok: true, seq, at } }
  }

  /** {state? (JSON text), accept? (undefined keeps, null clears), privates? {pid: JSON text | null}, ifV?} */
  gameState({ state, accept, privates, ifV }) {
    const m = this.gameMeta()
    if (ifV !== undefined && ifV !== m.v) {
      return { status: 409, body: { error: 'stale', v: m.v, state: this.kvGet('gameState') ?? {} } }
    }
    if (privates) {
      let delta = 0
      for (const [pid, t] of Object.entries(privates)) {
        const exists = this.sql.exec(`SELECT 1 FROM privates WHERE pid = ?`, pid).toArray().length > 0
        if (t === null) { if (exists) delta-- }
        else if (!exists) delta++
      }
      const have = this.sql.exec(`SELECT COUNT(*) AS n FROM privates`).one().n
      if (have + delta > MAX_GAME_PLAYERS) return { status: 429, body: { error: `at most ${MAX_GAME_PLAYERS} private values per game` } }
    }
    if (state !== undefined) this.kvPutJson('gameState', state)
    if (accept !== undefined) this.kvPutJson('gameAccept', JSON.stringify(accept))
    for (const [pid, t] of Object.entries(privates ?? {})) {
      if (t === null) this.sql.exec(`DELETE FROM privates WHERE pid = ?`, pid)
      else this.sql.exec(`INSERT OR REPLACE INTO privates (pid, v) VALUES (?, ?)`, pid, t)
    }
    const v = m.v + 1
    this.kvPutJson('gameV', String(v))
    this.touch()
    this.changed('state')
    return { status: 200, body: { v } }
  }

  gameKick(pid) {
    if (!this.gamePlayer(pid)) return { status: 404, body: { error: 'no such player' } }
    this.sql.exec(`UPDATE players SET kicked = 1 WHERE pid = ?`, pid)
    this.touch()
    this.changed('state')
    return { status: 200, body: { ok: true } }
  }

  /** Players, moves and private values go; state {}, accept null, a new epoch.
   *  `gameSeq` keeps counting, so a reader's old `since` never hides a new move. */
  gameReset() {
    const m = this.gameMeta()
    this.sql.exec(`DELETE FROM players`)
    this.sql.exec(`DELETE FROM moves`)
    this.sql.exec(`DELETE FROM privates`)
    const v = m.v + 1
    const epoch = newEpoch()
    this.kvPutJson('gameState', '{}')
    this.kvPutJson('gameAccept', 'null')
    this.kvPutJson('gameEpoch', JSON.stringify(epoch))
    this.kvPutJson('gameV', String(v))
    this.touch()
    this.changed('state')
    return { status: 200, body: { v, epoch } }
  }
}

/** Does `accept` (docs/game.md, "Accept") take a move under key `k` at server time `now`? */
export function accepts(accept, k, now) {
  if (!accept) return true
  if (typeof accept.until === 'number' && now > accept.until) return false
  if (!Array.isArray(accept.moves)) return true
  return accept.moves.some((p) => (p.endsWith('*') ? k.startsWith(p.slice(0, -1)) : p === k))
}

/** A game's epoch: new on every reset, so phones know to join again. */
function newEpoch() {
  const A = 'abcdefghijkmnpqrstuvwxyz23456789'
  let s = ''
  for (const x of crypto.getRandomValues(new Uint8Array(8))) s += A[x & 31]
  return s
}

/** Firestore-style auto id: 20 characters, URL-safe. */
function autoId() {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const b = crypto.getRandomValues(new Uint8Array(20))
  let s = ''
  for (const x of b) s += A[x % A.length]
  return s
}
