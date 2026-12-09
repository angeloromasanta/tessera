// POST /api/ai  {code, task, input, image?, json?, max?}            → {text, json?}   (a phone or a screen)
//               {code, system?, model?, input, image?, json?, max?}  with the lecturer key
//
// One model route for any game (docs/game.md, "/api/ai"): a judge, a hint, a
// generated scenario. The model key stays here, as for /api/help.
//
// What the model is told never comes from a phone. An audience call names a
// `task`, and the task is declared in the activity page the deck published for
// this code (POST /api/poll, presenter-only), in
//   <script type="application/json" id="tessera-ai">{"tasks": {"judge": {"system": "...", "model": "...", "max": 600, "json": false}}}</script>
// So a phone cannot rewrite the brief, and a page with no such tag gets nothing.
// Like /api/help it answers only while that page was published in the last
// AI_OPEN_HOURS (publishing happens when the slide is presented). The lecturer
// key may instead send its own `system` and `model`, with no window.
//
// Both: `input` and the reply are capped, `image` is passed to the model and
// dropped (never stored), and AI_MAX_PER_DAY calls per code per day.

import {
  preflight, json, body, badCode, codeFrom, hasLecturer, getPoll, setPoll, consumeQuota,
  gamePlayer, playerId, PLAYER_TOKEN_RE, MODEL_RE,
  GAME_KEY_RE, MAX_AI_INPUT, MAX_AI_SYSTEM, MAX_AI_TOKENS, MAX_AI_IMAGE, appHeaders,
} from './_lib.js'
import { LEGACY_AI_TAG_ID } from '../legacy.js'
import { chatText } from './_model.js'

export const DEFAULT_MODEL = 'anthropic/claude-haiku-5.5'
const DEFAULT_MAX = 600
const MAX_REPLY_CHARS = 20_000
const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024
const OPEN_HOURS = () => Number(process.env.AI_OPEN_HOURS) || 3
const MAX_PER_DAY = () => Number(process.env.AI_MAX_PER_DAY) || 2000
const IMAGE_PREFIX = /^data:image\/(jpeg|png|webp);base64,/
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const JSON_RULE = 'Reply with JSON only: no prose before or after it, and no code fence.'

export const CLOSED = 'The AI opens when this activity is on screen.'

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const AI_TAG = new RegExp(
  String.raw`<script\b[^>]*\bid\s*=\s*["']?(?:tessera-ai|${LEGACY_AI_TAG_ID})["']?[^>]*>([\s\S]*?)<\/script\s*>`, 'i')

/** The `tasks` object of `<script type="application/json" id="tessera-ai">` (or
 *  the tag's old id, src/legacy.js) in a published activity page, or null. A `<` escaped as \u003c comes back. */
export function aiTasks(html) {
  const m = String(html ?? '').match(AI_TAG)
  if (!m) return null
  try {
    const o = JSON.parse(m[1])
    const t = o?.tasks
    return isPlainObj(t) ? t : null
  } catch {
    return null
  }
}

/** The reply as JSON, best effort: a code fence or prose around it is dropped.
 *  undefined when nothing in it parses. */
export function parseJson(text) {
  let s = String(text ?? '').trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  try { return JSON.parse(s) } catch { /* look inside */ }
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const a = s.indexOf(open)
    const z = s.lastIndexOf(close)
    if (a >= 0 && z > a) { try { return JSON.parse(s.slice(a, z + 1)) } catch { /* next */ } }
  }
  return undefined
}

/** The real provider call. `{model, messages, max}` in, the reply's text out
 *  (thinking gets its own headroom over `max`: _model.js). */
export async function openRouterChat({ model, messages, max }) {
  return chatText({ model, messages, max, feature: 'game' })
}

export const DEFAULT_IMAGE_MODEL = 'google/gemini-3.1-flash-lite-image'
const imageModel = () => (MODEL_RE.test(String(process.env.IMAGE_MODEL ?? '')) ? process.env.IMAGE_MODEL : DEFAULT_IMAGE_MODEL)

/** A picture as a data: URL: an https URL from the provider is fetched here, so
 *  the phone can draw it on a canvas (and shrink it) without a CORS taint. */
export async function asDataUrl(url, fetchImpl = fetch) {
  const raw = String(url ?? '')
  if (IMAGE_RE.test(raw)) {
    const approx = Math.floor(((raw.length - raw.indexOf(',') - 1) * 3) / 4)
    if (approx > MAX_REMOTE_IMAGE_BYTES) throw new Error('the image is too large')
    return raw
  }
  let parsed
  try { parsed = new URL(raw) } catch { throw new Error('invalid image URL') }
  if (parsed.protocol !== 'https:') throw new Error('image URL must use https')
  const r = await fetchImpl(parsed.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  if (!r.ok) throw new Error(`the image could not be fetched (HTTP ${r.status})`)
  const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  if (!ALLOWED_IMAGE_TYPES.has(type)) throw new Error(`unsupported image content-type: ${type || 'none'}`)
  const cl = Number(r.headers.get('content-length') ?? 0)
  if (Number.isFinite(cl) && cl > MAX_REMOTE_IMAGE_BYTES) throw new Error('the image is too large')

  let bytes
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_REMOTE_IMAGE_BYTES) {
          try { await reader.cancel() } catch {}
          throw new Error('the image is too large')
        }
        chunks.push(value)
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    bytes = new Uint8Array(total)
    let off = 0
    for (const c of chunks) { bytes.set(c, off); off += c.byteLength }
  } else {
    bytes = new Uint8Array(await r.arrayBuffer())
    if (bytes.byteLength > MAX_REMOTE_IMAGE_BYTES) throw new Error('the image is too large')
  }
  return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
}

/** The image provider call. `{model, prompt}` in, the picture as a data: URL out. */
export async function openRouterImage({ model, prompt }) {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set')
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...appHeaders('game') },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ model, modalities: ['image', 'text'], messages: [{ role: 'user', content: prompt }] }),
  })
  const payload = await r.json().catch(() => null)
  if (!r.ok) throw new Error(`the image call failed: ${payload?.error?.message ?? `HTTP ${r.status}`}`)
  const url = payload?.choices?.[0]?.message?.images?.[0]?.image_url?.url
  if (!url) throw new Error('the model returned no image')
  return await asDataUrl(url)
}

const fail = (status, error, extra) => ({ status, body: { error, ...extra } })
const posInt = (v) => (Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.trunc(Number(v)) : undefined)

/**
 * The whole route without storage or network, so it can be tested:
 * `poll` is the code's poll document (getPoll), `save(patch)` writes the daily
 * counter (or `quota(day, limit)` consumes it atomically), `chat({model, messages, max})`
 * resolves to the reply's text.
 * Returns {status, body}.
 */
export async function serve(b, {
  poll, lecturer = false, kicked = false, now = Date.now(),
  chat = openRouterChat, draw = openRouterImage, save = async () => {}, quota = null,
} = {}) {
  if (!lecturer && kicked) return fail(403, 'You were removed from this game.', { kicked: true })

  // --- what the model is told -------------------------------------------------
  let def = null
  const task = b?.task === undefined || b?.task === null || b?.task === '' ? '' : String(b.task)
  if (task && !GAME_KEY_RE.test(task)) return fail(400, 'bad task name')
  if (!lecturer) {
    if (!task) return fail(400, 'task is required')
    const opened = poll?.htmlAt ? Date.parse(poll.htmlAt) : 0
    const tasks = poll?.html ? aiTasks(poll.html) : null
    if (!tasks || !(now - opened < OPEN_HOURS() * 3600_000)) return fail(403, CLOSED, { closed: true })
    def = Object.hasOwn(tasks, task) ? tasks[task] : null
    if (!isPlainObj(def) || (def.image !== true && typeof def.system !== 'string')) {
      return fail(400, `this activity declares no AI task "${task}"`)
    }
  } else if (task) {
    const tasks = poll?.html ? aiTasks(poll.html) : null
    def = tasks && Object.hasOwn(tasks, task) && isPlainObj(tasks[task]) ? tasks[task] : null
    if (!def && b.system == null) return fail(400, `this activity declares no AI task "${task}"`)
  }

  let system = typeof def?.system === 'string' ? def.system.slice(0, MAX_AI_SYSTEM) : ''
  let model = typeof def?.model === 'string' && MODEL_RE.test(def.model) ? def.model : DEFAULT_MODEL
  let lecturerModel = ''
  if (lecturer) {
    if (b.system != null) {
      if (typeof b.system !== 'string') return fail(400, 'system must be text')
      if (b.system.length > MAX_AI_SYSTEM) return fail(413, `system too long (max ${MAX_AI_SYSTEM} characters)`)
      system = b.system
    }
    if (b.model != null) {
      if (typeof b.model !== 'string' || !MODEL_RE.test(b.model)) return fail(400, 'bad model')
      model = b.model
      lecturerModel = b.model
    }
  }

  // --- input --------------------------------------------------------------------
  if (b.input != null && typeof b.input !== 'string') return fail(400, 'input must be text')
  const input = String(b.input ?? '')
  if (input.length > MAX_AI_INPUT) return fail(413, `input too long (max ${MAX_AI_INPUT} characters)`)
  let image = ''
  if (b.image != null && b.image !== '') {
    if (typeof b.image !== 'string' || !IMAGE_PREFIX.test(b.image)) return fail(400, 'The image must be a JPEG, PNG or WebP data URL.')
    if (b.image.length > MAX_AI_IMAGE) return fail(413, 'The image is too large.')
    if (!IMAGE_RE.test(b.image)) return fail(400, 'The image must be a JPEG, PNG or WebP data URL.')
    image = b.image
  }
  if (!input.trim() && !image) return fail(400, 'input is empty')
  if (def?.image && !input.trim()) return fail(400, 'input is empty')

  const cap = lecturer ? MAX_AI_TOKENS : Math.min(MAX_AI_TOKENS, posInt(def?.max) ?? DEFAULT_MAX)
  const max = Math.min(cap, posInt(b.max) ?? (lecturer ? posInt(def?.max) ?? DEFAULT_MAX : cap))
  // A phone may opt INTO JSON, never disable a task's required JSON output.
  const wantJson = lecturer ? !!(b.json ?? def?.json) : !!(def?.json || b.json)

  // --- the daily ceiling ---------------------------------------------------------
  const day = new Date(now).toISOString().slice(0, 10)
  const limit = MAX_PER_DAY()
  if (quota) {
    const q = await quota(day, limit)
    if (!q?.ok) return fail(429, 'The AI has answered enough for today.')
  } else {
    const used = poll?.aiDay === day ? Number(poll.aiCount) || 0 : 0
    if (used >= limit) return fail(429, 'The AI has answered enough for today.')
    await save({ aiDay: day, aiCount: used + 1 })
  }

  // --- a picture: a task declared with "image": true ----------------------------------
  // The task's `system` is the brief and the phone's input is appended to it;
  // the reply is {image: data URL}, which the page shrinks and stores (/api/upload).
  if (def?.image) {
    const prompt = [system.trim(), input.trim()].filter(Boolean).join('\n\n')
    const m = lecturerModel || (typeof def.model === 'string' && MODEL_RE.test(def.model) ? def.model : imageModel())
    try {
      return { status: 200, body: { image: await draw({ model: m, prompt }) } }
    } catch (e) {
      console.error('ai image:', e)
      return fail(502, 'The AI could not draw this just now. Try again in a moment.')
    }
  }

  // --- the call ---------------------------------------------------------------------
  const sys = [system.trim(), wantJson ? JSON_RULE : ''].filter(Boolean).join('\n\n')
  const content = [{ type: 'text', text: input || '(see the image)' }]
  if (image) content.push({ type: 'image_url', image_url: { url: image } })
  const messages = [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content }]
  let text
  try {
    text = String(await chat({ model, messages, max })).trim().slice(0, MAX_REPLY_CHARS)
  } catch (e) {
    console.error('ai:', e)
    return fail(502, 'The AI could not answer just now. Try again in a moment.')
  }
  const out = { text }
  if (wantJson) {
    const j = parseJson(text)
    if (j !== undefined) out.json = j
  }
  return { status: 200, body: out }
}

export default async function handler(req, res) {
  if (preflight(req, res)) return
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
  const b = body(req)
  const { mismatch, code } = codeFrom(req, b)
  if (mismatch) return json(res, 400, { error: 'code mismatch' })
  if (badCode(code)) return json(res, 400, { error: 'bad code' })
  try {
    const lecturer = hasLecturer(req)
    let kicked = false
    if (!lecturer) {
      const tok = req.headers?.['x-tessera-player']
      if (tok && PLAYER_TOKEN_RE.test(String(tok))) {
        const p = await gamePlayer(code, playerId(code, String(tok)))
        kicked = !!p?.kicked
      }
    }
    const r = await serve(b, {
      poll: await getPoll(code),
      lecturer,
      kicked,
      quota: (day, limit) => consumeQuota(code, 'aiDay', 'aiCount', day, limit),
    })
    return json(res, r.status, r.body)
  } catch (e) {
    console.error('ai:', e)
    return json(res, 500, { error: 'internal server error' })
  }
}
