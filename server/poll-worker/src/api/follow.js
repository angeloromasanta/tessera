// GET  /api/follow?s=CODE  → { follow: { on, slide, furthest, url, at } | null }
// POST /api/follow  { s, on, ahead, slide, furthest, url, deck?, brief? }  → { ok: true }
//   `ahead`: laptops may go past the furthest slide shown (off: look back only).
//   A POST without slide/furthest keeps the stored ones (a toggle in the editor).
//   `brief` {id, title, text}: the visible text of the slide on screen, and
//   `deck` the deck's title, kept for the laptops' assistant (src/api/ask.js);
//   neither rides in the pushed message.
//
// Laptops following the slides (the audience view). The presenting deck POSTs
// the slide on screen at every slide change while "Audience can follow" is on;
// each laptop holds ONE WebSocket to /api/live?s=CODE&ch=follow and the slide
// arrives INSIDE the pushed message, so a slide change costs one request (this
// POST) however many laptops follow. A laptop never re-reads on a change.
//
// The phones' join page is not woken by slide changes: only turning following
// on or off, or a new audience link, signals the default channel (the join page
// then re-reads /api/session, which carries { on, url } to show "Open the
// slides on this device").
//
// WHO MAY WRITE: the presenter (it moves every laptop in the room), so POST
// needs the lecturer key when LECTURER_PASSWORD is configured. GET stays open.

import { preflight, json, body, badSession, sessionFrom, denyLecturer } from './_lib.js'
import { current } from '../context.js'

/** Slide ids are uid()s ("slide-abc123"), template ids ("s15") or names. */
const SLIDE_ID = /^[A-Za-z0-9_.:-]{1,80}$/

export const MAX_BRIEF_TITLE = 200
export const MAX_BRIEF_TEXT = 3000

/** The slide's text for the assistant, capped; null when there is none. */
export function cleanBrief(b) {
  const id = String(b?.id ?? '')
  if (!SLIDE_ID.test(id)) return null
  const flat = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, n)
  const title = flat(b?.title, MAX_BRIEF_TITLE)
  const text = flat(b?.text, MAX_BRIEF_TEXT)
  return title || text ? { id, title, text } : null
}

/** Keep only what a laptop needs, at sizes it can use. */
export function cleanFollow(b) {
  const out = { on: !!b?.on, ahead: !!b?.ahead }
  const slide = String(b?.slide ?? '')
  if (SLIDE_ID.test(slide)) out.slide = slide
  const furthest = String(b?.furthest ?? '')
  if (SLIDE_ID.test(furthest)) out.furthest = furthest
  const url = String(b?.url ?? '').trim()
  if (url.length <= 500 && /^https?:\/\/[^\s"<>]+$/i.test(url)) out.url = url
  return out
}

export default async function handler(req, res) {
  if (preflight(req, res)) return
  const self = current.getStore()?.self
  if (!self) return json(res, 500, { error: 'internal server error' })

  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const session = String(req.query.s ?? '').trim().toLowerCase()
      if (badSession(session)) return json(res, 400, { error: 'bad code' })
      res.setHeader('cache-control', 'no-store')
      return json(res, 200, { follow: self.followGet() })
    }

    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    if (denyLecturer(req, res)) return

    const b = body(req)
    const { mismatch, code: session } = sessionFrom(req, b)
    if (mismatch) return json(res, 400, { error: 'code mismatch' })
    if (badSession(session)) return json(res, 400, { error: 'bad code' })
    if (JSON.stringify(b ?? null).length > 12_000) return json(res, 413, { error: 'payload too large' })

    const brief = cleanBrief(b?.brief)
    const deck = String(b?.deck ?? '').trim().slice(0, MAX_BRIEF_TITLE)
    const follow = self.followSet(cleanFollow(b), { brief, deck })
    return json(res, 200, { ok: true, follow })
  } catch (e) {
    console.error('follow:', e)
    return json(res, 500, { error: 'internal server error' })
  }
}
