// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// The panel beside the slides in the audience view (follow.ts): a laptop in
// the room reads the slides on the left and, on the right,
//
//   · Ask — a chat with the class assistant about the slide being viewed.
//     One POST /api/ask per question. The laptop names the slide; what the
//     assistant knows of it is what the presenter's show sent (the slide's
//     visible text, slide-text.ts), never anything from this page. The chat
//     stays in this tab (sessionStorage) and its last turns ride along.
//   · Respond — the room's join page, so the polls and labs are answered on
//     the same screen. Loaded the first time the tab is opened; a dot on the
//     tab marks a slide that asks the room something.
//
// Wide screens dock the panel on the right (the show shrinks to the rest);
// narrow ones open it over the slides. Either way it can be put away, and the
// "Ask" button on the slides brings it back.

import type { Slide, TesseraDoc } from './model'
import type { Store } from './store'
import { slideTitle } from './slide-text'
import { t } from './i18n'

interface Turn { role: 'user' | 'assistant'; text: string; on?: string; error?: boolean }

/** Turns sent with a question (the service keeps at most six). */
const HISTORY_TURNS = 6
const MAX_QUESTION = 800
const WIDE = '(min-width: 900px)'

export interface FollowPanel {
  /** The button on the slides that brings the panel back. */
  opener: HTMLButtonElement
  /** The laptop now shows this slide. */
  viewing(id: string): void
  /** The speaker shares the slides (the assistant is open) or not. */
  sharing(on: boolean): void
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A model's short answer as html: code blocks, paragraphs, bullets, **bold**. */
export function answerHtml(s: string): string {
  const out: string[] = []
  const blocks = String(s ?? '').split(/```[a-z0-9_-]*\n?/i)
  blocks.forEach((b, i) => {
    if (i % 2) { out.push(`<pre>${esc(b.replace(/\n$/, ''))}</pre>`); return }
    for (const line of b.split('\n')) {
      const l = esc(line).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>')
      if (/^\s*([-•*]|\d+[.)])\s+/.test(line)) out.push(`<div class="tf-li">${l.replace(/^\s*([-•*]|\d+[.)])\s+/, '')}</div>`)
      else if (l.trim()) out.push(`<p>${l}</p>`)
    }
  })
  return out.join('')
}

const store_ = (k: string) => { try { return sessionStorage.getItem(k) } catch { return null } }
const save_ = (k: string, v: string) => { try { sessionStorage.setItem(k, v) } catch { /* storage blocked */ } }

/** One id per laptop, for the service's per-laptop fairness cap. */
function viewerId(): string {
  const k = 'tessera-follow-viewer'
  try {
    let v = localStorage.getItem(k)
    if (!v || !/^[a-z0-9]{16}$/.test(v)) {
      v = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')
      localStorage.setItem(k, v)
    }
    return v
  } catch {
    return ''
  }
}

export function followPanel(doc: TesseraDoc, store: Store, cfg: { host: string; session: string }): FollowPanel {
  const { host, session } = cfg
  const joinUrl = `${host}/${encodeURIComponent(session)}`
  const wide = window.matchMedia(WIDE)
  const body = document.body
  let viewing = ''
  let shown = wide.matches

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text) e.textContent = text
    return e
  }

  // ——— frame ———
  const panel = el('aside', 'tessera-follow-panel')
  panel.setAttribute('aria-label', t('Ask and respond'))
  const tabs = el('nav', 'tf-tabs')
  const askTab = el('button', 'tf-tab active', t('Ask'))
  askTab.dataset.tab = 'ask'
  const respondTab = el('button', 'tf-tab', t('Respond'))
  respondTab.dataset.tab = 'respond'
  const hide = el('button', 'tf-hide', '×')
  hide.title = t('Hide the panel')
  hide.setAttribute('aria-label', t('Hide the panel'))
  tabs.append(askTab, respondTab, hide)

  const askPane = el('section', 'tf-pane tf-ask active')
  const msgs = el('div', 'tf-msgs')
  const hint = el('p', 'tf-hint', t('Ask anything about the class. The assistant reads the slides the speaker has shown, starting with the one you are on.'))
  msgs.append(hint)
  const form = el('form', 'tf-form')
  const ctx = el('div', 'tf-ctx')
  const box = el('textarea')
  box.maxLength = MAX_QUESTION
  box.rows = 2
  box.placeholder = t('Ask a question…')
  const send = el('button', 'tf-send', t('Send'))
  send.type = 'submit'
  const row = el('div', 'tf-row')
  row.append(box, send)
  form.append(ctx, row)
  askPane.append(msgs, form)

  const respondPane = el('section', 'tf-pane tf-respond')
  panel.append(tabs, askPane, respondPane)
  body.append(panel)

  const opener = el('button', 'tessera-follow-open', t('Ask ◀'))
  opener.title = t('Ask about the slides, answer the room’s questions')

  // ——— docked or over the slides ———
  const layout = () => {
    body.classList.toggle('tessera-follow-docked', shown && wide.matches)
    body.classList.toggle('tessera-follow-over', shown && !wide.matches)
    opener.classList.toggle('show', !shown)
    // the show measures its overlay on resize: tell it the room changed
    window.dispatchEvent(new Event('resize'))
  }
  const setShown = (v: boolean) => {
    shown = v
    if (v && document.fullscreenElement) void document.exitFullscreen?.().catch(() => {})
    layout()
    if (v && askTab.classList.contains('active')) box.focus({ preventScroll: true })
  }
  hide.addEventListener('click', () => setShown(false))
  opener.addEventListener('click', () => setShown(true))
  wide.addEventListener?.('change', () => { if (!wide.matches) shown = false; layout() })
  layout()

  // ——— tabs ———
  const showTab = (name: 'ask' | 'respond') => {
    askTab.classList.toggle('active', name === 'ask')
    respondTab.classList.toggle('active', name === 'respond')
    askPane.classList.toggle('active', name === 'ask')
    respondPane.classList.toggle('active', name === 'respond')
    if (name === 'respond' && !respondPane.firstChild) {
      const note = el('p', 'tf-open')
      note.append(t('Answer the speaker’s questions here, or') + ' ')
      const a = el('a', '', t('open them in a new tab ↗'))
      a.href = joinUrl
      a.target = '_blank'
      a.rel = 'noopener'
      note.append(a)
      const frame = el('iframe')
      frame.src = joinUrl
      frame.title = t('Respond')
      frame.allow = 'clipboard-write; camera'
      respondPane.append(note, frame)
    }
    if (name === 'ask') box.focus({ preventScroll: true })
  }
  askTab.addEventListener('click', () => showTab('ask'))
  respondTab.addEventListener('click', () => showTab('respond'))

  // ——— the chat ———
  const chatKey = `tessera-follow-chat:${session}:${doc.docId ?? ''}`
  let turns: Turn[] = []
  try { turns = JSON.parse(store_(chatKey) ?? '[]') } catch { turns = [] }
  if (!Array.isArray(turns)) turns = []

  const bubble = (turn: Turn) => {
    const d = el('div', `tf-msg ${turn.role === 'user' ? 'me' : 'ai'}${turn.error ? ' err' : ''}`)
    if (turn.role === 'user') {
      if (turn.on) d.append(el('span', 'tf-on', t('on “{title}”', { title: turn.on })))
      d.append(el('div', '', turn.text))
    } else if (turn.error) {
      d.textContent = turn.text
    } else {
      d.innerHTML = answerHtml(turn.text)
    }
    msgs.append(d)
    return d
  }
  const scroll = () => { msgs.scrollTop = msgs.scrollHeight }
  turns.forEach(bubble)
  scroll()

  const slideOf = (id: string): Slide | undefined => store.doc.slides.find((s) => s.id === id)
  const titleOf = (id: string) => {
    const s = slideOf(id)
    const parent = s?.stateOf ? slideOf(s.stateOf) : undefined
    return slideTitle(s) || slideTitle(parent) || t('this slide')
  }
  const paintCtx = () => { ctx.textContent = viewing ? t('About “{title}”', { title: titleOf(viewing) }) : '' }

  /** The last turns that came back as answers, oldest first, starting on a question. */
  const history = () => {
    const ok: Turn[] = []
    for (let i = 0; i + 1 < turns.length; i++) {
      if (turns[i].role === 'user' && turns[i + 1].role === 'assistant' && !turns[i + 1].error) {
        ok.push(turns[i], turns[i + 1])
        i++
      }
    }
    return ok.slice(-HISTORY_TURNS).map(({ role, text }) => ({ role, text }))
  }

  let busy = false
  const ask = async () => {
    const question = box.value.trim()
    if (!question || busy) return
    busy = true
    send.disabled = true
    box.value = ''
    const past = history()
    const mine: Turn = { role: 'user', text: question, on: viewing ? titleOf(viewing) : undefined }
    turns.push(mine)
    bubble(mine)
    const wait = el('div', 'tf-msg ai wait', t('Thinking…'))
    msgs.append(wait)
    scroll()
    let reply: Turn
    try {
      const r = await fetch(`${host}/api/ask?s=${encodeURIComponent(session)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ s: session, slide: viewing || undefined, question, history: past, viewer: viewerId() || undefined }),
      })
      const d = await r.json().catch(() => ({})) as { answer?: string; error?: string }
      reply = r.ok && d.answer
        ? { role: 'assistant', text: d.answer }
        : { role: 'assistant', text: d.error || t('The assistant could not be reached.'), error: true }
    } catch {
      reply = { role: 'assistant', text: t('The assistant could not be reached.'), error: true }
    }
    wait.remove()
    turns.push(reply)
    turns = turns.slice(-60)
    save_(chatKey, JSON.stringify(turns))
    bubble(reply)
    scroll()
    busy = false
    send.disabled = false
  }
  form.addEventListener('submit', (ev) => { ev.preventDefault(); void ask() })
  box.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); void ask() }
  })

  return {
    opener,
    viewing(id) {
      viewing = id
      paintCtx()
      const s = slideOf(id)
      respondTab.classList.toggle('dot', !!s?.elements.some((e) => e.type === 'poll'))
    },
    sharing(on) {
      panel.classList.toggle('closed', !on)
      hint.textContent = on
        ? t('Ask anything about the class. The assistant reads the slides the speaker has shown, starting with the one you are on.')
        : t('The assistant opens while the speaker shares the slides.')
    },
  }
}
