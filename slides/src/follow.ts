// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// The audience view: the slides on a laptop in the room, following the
// presenter. Opened from an audience copy (`doc.poll.audienceCopy`, made by
// publish.py audience) or any hosted deck with `#audience` on its link.
//
// The show goes wherever the presenter goes. The viewer may look back on their
// own (a "Back to the speaker" pill brings them back) but never ahead of the
// furthest slide the presenter has shown: the slides past it are hidden,
// unless the presenter lets laptops skip ahead (`ahead`, doc.poll.followAhead).
//
// Cost: ONE WebSocket to the poll service (/api/live?s=CODE&ch=follow), which
// is one request; every slide change arrives inside a message on it, so a
// laptop never polls and never re-reads. Polls are drawn without reading their
// answers (present.ts audienceShow).
//
// Beside the slides, a panel (follow-panel.ts): Ask, a chat with the class
// assistant about the slide being viewed (POST /api/ask, one request per
// question), and Respond, the room's join page for the polls and labs.

import type { TesseraDoc } from './model'
import { pollHost } from './model'
import { Store } from './store'
import { startPresentation, type PresentSession } from './present'
import { injectFonts } from './fonts'
import { setNoKeyPrompts } from './poll'
import { exposeApi } from './legacy'
import { t } from './i18n'
import { followPanel } from './follow-panel'

interface FollowState { on: boolean; ahead?: boolean; slide?: string; furthest?: string }

/** Keep-alive while connected; answered by the service without waking it. */
const PING_MS = 30_000

export function audienceMode(doc: TesseraDoc) {
  document.title = doc.title
  setNoKeyPrompts(true)
  if (doc.fonts?.length) injectFonts(doc)
  document.getElementById('tessera-splash')?.remove()
  document.body.classList.add('tessera-audience')

  // the author's own notes never reach a laptop, whatever file this is
  for (const s of doc.slides) {
    s.elements = s.elements.filter((e) => !e.annotation)
    s.notes = ''
    delete s.comments
  }

  const store = new Store(doc)
  const authorHidden = new Set(doc.slides.filter((s) => s.hidden).map((s) => s.id))
  let current: string | null = null
  let furthest: string | null = null
  let viewing = ''
  let following = true
  let on = false
  let ahead = false

  /** Hide every walked slide past the furthest one shown (the author's hidden
   *  slides stay hidden). Before the presenter has shown anything: slide 1. */
  const lock = (commit: boolean) => {
    const fi = furthest ? store.doc.slides.findIndex((s) => s.id === furthest) : -1
    const first = store.doc.slides.findIndex((s) => !s.stateOf && !authorHidden.has(s.id))
    const limit = ahead ? store.doc.slides.length - 1 : fi >= 0 ? fi : Math.max(0, first)
    const changes: [number, boolean][] = []
    store.doc.slides.forEach((s, i) => {
      if (s.stateOf) return
      const hide = authorHidden.has(s.id) || i > limit
      if (!!s.hidden !== hide) changes.push([i, hide])
    })
    if (!changes.length) return
    const apply = () => changes.forEach(([i, h]) => { if (h) store.doc.slides[i].hidden = true; else delete store.doc.slides[i].hidden })
    if (commit) store.commit(apply, 'slides')
    else apply()
  }
  lock(false)

  // ——— chrome: a status chip and the way back to the speaker ———
  const status = document.createElement('div')
  status.className = 'tessera-follow-status'
  const pill = document.createElement('button')
  pill.className = 'tessera-follow-pill'
  pill.textContent = t('Back to the speaker ▶')
  document.body.append(status, pill)
  const paint = (state: 'connecting' | 'live' | 'off' | 'none') => {
    status.dataset.state = state
    status.textContent = state === 'live' ? t('● Following the speaker')
      : state === 'off' ? t('The speaker is not sharing the slides right now')
        : state === 'none' ? t('This copy cannot follow the speaker (no join code)')
          : t('Connecting…')
    pill.classList.toggle('show', on && !following && !!current)
  }

  // ——— the panel beside the slides: Ask and Respond ———
  const session = doc.poll?.session
  const host = pollHost(doc.poll?.service ? { service: doc.poll.service } : undefined)
  const panel = session && host ? followPanel(doc, store, { host, session }) : null

  // ——— the show ———
  let show: PresentSession | null = null
  const live = {
    doc: () => store.doc,
    on: (fn: () => void) => {
      const offs = [store.on('doc', fn), store.on('slides', fn)]
      return () => offs.forEach((off) => off())
    },
  }
  const start = (at: number) => {
    show = startPresentation(store.doc, at, (last) => { setTimeout(() => start(last), 0) }, {
      fullscreen: false, audience: true, live,
      onSlide: (id) => {
        viewing = id
        following = !current || viewing === current
        pill.classList.toggle('show', on && !following && !!current)
        panel?.viewing(id)
      },
    })
    // inside the show's overlay, so they stay on screen when it goes fullscreen (F)
    const overlay = document.querySelector('.tessera-present-overlay')
    overlay?.append(status, pill)
    if (overlay && panel) overlay.append(panel.opener)
  }
  pill.addEventListener('click', () => { following = true; if (current) show?.goToId(current); paint('live') })
  exposeApi({ format: doc.format, doc, readonly: true })
  start(Math.max(0, store.doc.slides.findIndex((s) => !s.hidden && !s.stateOf)))

  const apply = (f: FollowState) => {
    on = f.on
    const opened = !!f.ahead !== ahead
    ahead = !!f.ahead
    if (f.furthest && f.furthest !== furthest && store.doc.slides.some((s) => s.id === f.furthest)) {
      furthest = f.furthest
      lock(true)
    } else if (opened) lock(true)
    // skipping ahead was turned off while this laptop was past the limit
    const vi = store.doc.slides.findIndex((s) => s.id === viewing)
    if (opened && !ahead && vi >= 0 && store.doc.slides[vi].hidden && current) {
      following = true
      setTimeout(() => show?.goToId(current!), 0)
    }
    if (f.slide && store.doc.slides.some((s) => s.id === f.slide)) {
      const moved = f.slide !== current
      current = f.slide
      if (on && following && moved) setTimeout(() => show?.goToId(f.slide!), 0)
    }
    paint(on ? 'live' : 'off')
    panel?.sharing(on)
  }

  // ——— the link: one socket, the slide inside each message ———
  if (!session || !host || typeof WebSocket === 'undefined') { paint('none'); return }
  let ws: WebSocket | null = null
  let ping = 0
  let retry = 0
  let retryTimer = 0
  const connect = () => {
    if (ws) return
    paint('connecting')
    const sock = new WebSocket(`${host.replace(/^http/, 'ws')}/api/live?s=${encodeURIComponent(session)}&ch=follow`)
    ws = sock
    sock.onopen = () => {
      retry = 0
      clearInterval(ping)
      ping = window.setInterval(() => { try { sock.send('ping') } catch { /* closing */ } }, PING_MS)
      paint(on ? 'live' : 'off')
    }
    sock.onmessage = (e) => {
      let m: { t?: string } & FollowState
      try { m = JSON.parse(String(e.data)) } catch { return }
      if (m.t === 'follow') apply(m)
    }
    sock.onclose = () => {
      clearInterval(ping)
      if (ws === sock) ws = null
      paint('connecting')
      // wifi drops and lids close: come back with backoff, 1, 2, 4 … 30 s
      const delay = Math.min(30_000, 1000 * 2 ** retry)
      retry = Math.min(retry + 1, 5)
      clearTimeout(retryTimer)
      retryTimer = window.setTimeout(connect, delay)
    }
  }
  // a laptop woken from sleep reconnects at once rather than after its backoff
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !ws) { clearTimeout(retryTimer); retry = 0; connect() }
  })
  connect()
}
