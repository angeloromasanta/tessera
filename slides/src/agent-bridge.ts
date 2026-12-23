import { AgentEditor, type ReadOptions } from './agent-editor'
import type { Store } from './store'
import { pendingRequests, signalIds } from './requests'
import { hasFileHandle, currentFileName, isEncryptionActive } from './save'
import { foldDiskChanges, OtherDeckError } from './save-merge'

const BRIDGE = 'http://127.0.0.1:18765'

/** What a save through the bridge came to. `merged`: the file had changed on
 *  disk; its changes are now in the editor and the caller saves again. */
export type BridgeSave =
  | { status: 'saved' }
  | { status: 'merged'; applied: number; kept: string[] }
  | { status: 'busy' }
  | { status: 'refused'; message: string }
  | { status: 'failed' }

/** SHA-256 hex of the trimmed block text — the bridge's `version_token`. */
async function versionToken(text: string): Promise<string | null> {
  try {
    const bytes = new TextEncoder().encode(text.replace(/\r\n?/g, '\n').trim())
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

/** Optional localhost transport; no credentials or server dependency in the deck.
 *  `loaded` is the #tessera-doc text this tab booted from: the file version its
 *  first save is based on. */
export function connectAgentBridge(store: Store, flush: () => void, presenting: () => boolean, loaded: string | null = null) {
  const file = location.href.split('#')[0]
  const storageKey = `tessera-agent:${file}`
  let sessionId = crypto.randomUUID(), docId = store.doc.docId
  let pointer = false, composing = false, token = '', stopped = false, bridgeSaves = false
  // The bridge's save protocol (from its /tick replies): 2 = raw body + base
  // version; anything older takes the JSON form it has always taken.
  let saveVersion = 0
  // The file version this editor's document is built on: the block it loaded,
  // then whatever it last saved or folded in. `json` is that version's
  // document, the base a fold diffs against. Never seed with ciphertext when
  // the deck is password-encrypted.
  let base: { token: Promise<string | null> | string | null; json: string | null } =
    !isEncryptionActive() && loaded ? { token: versionToken(loaded), json: loaded } : { token: null, json: null }
  // The "Ask the agent" field is not an edit of the document: typing the next
  // request must never hold up the agent working on the last one.
  // A show running in this tab does not hold edits back: it repaints the
  // slides they change (present.ts, live). Only goTo waits for the show.
  const busy = () => pointer || composing || (!!document.activeElement?.closest('input, textarea, select, [contenteditable="true"]') && !document.activeElement?.closest('.ed-agent-input')) || !!document.querySelector('dialog[open]')
  const agent = new AgentEditor(store, busy, flush)
  window.addEventListener('pointerdown', () => { pointer = true }, true)
  window.addEventListener('pointerup', () => { pointer = false }, true)
  window.addEventListener('pointercancel', () => { pointer = false }, true)
  window.addEventListener('blur', () => { pointer = false; composing = false })
  window.addEventListener('compositionstart', () => { composing = true }, true)
  window.addEventListener('compositionend', () => { composing = false }, true)
  /** Show a slide by id: a mirror on a phone follows the slide being edited
   *  elsewhere (the assistant's deck_preview). Never while presenting. */
  const goTo = (slideId: string): boolean => {
    const i = store.doc.slides.findIndex((x) => x.id === slideId)
    if (i < 0 || presenting()) return false
    store.goTo(i)
    return true
  }
  /** Write the editor's document into the deck file through the bridge (it
   *  replaces only the #tessera-doc block on disk). `parts` are the file's
   *  pieces, `json` the document they carry. */
  let saveToFile: (parts: string[], json: string) => Promise<BridgeSave> = async () => ({ status: 'failed' })
  const api = {
    version: 1, read: (options?: ReadOptions) => agent.read(options), apply: agent.apply.bind(agent), goTo,
    get sessionId() { return sessionId },
    saveToFile: (parts: string[], json: string) => saveToFile(parts, json),
  }
  // Hosted/shared documents never discover or connect to the local service.
  if (location.protocol !== 'file:') return api
  // Auto-connect: the local bridge hands an open file:// deck its token on
  // request (/claim), so nothing is pasted. Clicking the button turns it off
  // for this file (remembered) and on again.
  const offKey = `tessera-agent-off:${file}`
  let off = false
  try { token = localStorage.getItem(storageKey) || ''; off = localStorage.getItem(offKey) === '1' } catch { /* optional */ }
  // The top bar's agent pill (editor.ts) paints this state; its menu sends
  // tessera-agent-toggle to turn the connection off for this file and on again.
  const status = (connected: boolean) => {
    window.dispatchEvent(new CustomEvent('tessera-agent-status', {
      detail: { off, connected, lastActivity: agent.lastActivity || '' },
    }))
  }
  window.addEventListener('tessera-agent-toggle', () => {
    off = !off
    try { off ? localStorage.setItem(offKey, '1') : localStorage.removeItem(offKey) } catch { /* session only */ }
    if (off) { disconnect(); setListening(false); setRecording('') }
    status(false)
  })
  let pending: { commandId: string; result: unknown } | null = null
  // whether an agent is listening for requests: told by the bridge on each tick
  let heard: boolean | null = null
  const setListening = (on: boolean) => {
    if (on === heard) return
    heard = on
    window.dispatchEvent(new CustomEvent('tessera-agent-listening', { detail: on }))
  }
  // whether an agent records the class through the live link: a page opened
  // from disk only shows it ('' = no)
  let recorded = ''
  const setRecording = (state: string) => {
    if (state === recorded) return
    recorded = state
    window.dispatchEvent(new CustomEvent('tessera-agent-recording', { detail: state }))
  }
  let misses = 0
  // Held ticks (a bridge that says `hold`): the bridge keeps the tick open
  // until a command comes, so a command lands at once instead of at the next
  // 750 ms tick. What the tick reported must not go stale while held: a new
  // or edited request (listeners wait on it) or the first save (canSave)
  // ends the hold early and the next tick reports it. A command the bridge
  // wrote into an ended hold is handed out again on the next tick.
  const HOLD = 3
  let bridgeHolds = false
  let held: AbortController | null = null
  let reported = ''
  const report = () => JSON.stringify([signalIds(store.doc), hasFileHandle() || bridgeSaves])
  const recheck = () => { if (held && report() !== reported) held.abort('news') }
  store.on('doc', recheck)
  const disconnect = () => {
    token = ''; pending = null; sessionId = crypto.randomUUID()
    try { localStorage.removeItem(storageKey) } catch { /* optional */ }
    status(false)
  }
  saveToFile = async (parts: string[], json: string): Promise<BridgeSave> => {
    if (!token || off || isEncryptionActive()) return { status: 'failed' }
    const auth = { Authorization: `Bearer ${token}` }
    try {
      let r: Response
      if (saveVersion >= 2) {
        // The file itself as the body: no JSON wrapping of 15 MB on either
        // side, and the Blob takes the pieces without joining them first.
        const baseToken = (await base.token) ?? ''
        const q = new URLSearchParams({ file, docId: store.doc.docId, base: baseToken })
        r = await fetch(`${BRIDGE}/save?${q}`, {
          method: 'POST', headers: { 'Content-Type': 'text/html', ...auth },
          body: new Blob(parts, { type: 'text/html' }), signal: AbortSignal.timeout(30000),
        })
      } else {
        r = await fetch(`${BRIDGE}/save`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
          body: JSON.stringify({ file, docId: store.doc.docId, html: parts.join('') }), signal: AbortSignal.timeout(30000),
        })
      }
      if (r.status === 409) {
        // The file changed since this editor's base: fold its changes in.
        const body = await r.json()
        if (typeof body.doc !== 'string' || typeof body.token !== 'string') return { status: 'failed' }
        if (!base.json) {
          // Nothing to diff against (a starter deck): the file's version is
          // the base from now on, and this tab's document wins as a whole.
          base = { token: body.token, json: body.doc }
          return { status: 'merged', applied: 0, kept: ['(whole document)'] }
        }
        if (agent.isBusy()) return { status: 'busy' }
        let fold
        try { fold = foldDiskChanges(store.doc, base.json, body.doc) } catch (error) {
          if (error instanceof OtherDeckError) return { status: 'refused', message: error.message }
          throw error
        }
        if (fold.applied) agent.commitDoc(fold.doc)
        base = { token: body.token, json: body.doc }
        return { status: 'merged', applied: fold.applied, kept: fold.kept }
      }
      if (r.status === 400) {
        const body = await r.json().catch(() => ({}))
        if (/another deck/.test(String(body.error))) return { status: 'refused', message: String(body.error) }
        return { status: 'failed' }
      }
      if (!r.ok) return { status: 'failed' }
      const body = await r.json().catch(() => ({}))
      if (typeof body.token === 'string') base = { token: body.token, json }
      bridgeSaves = true
      recheck()
      return { status: 'saved' }
    } catch { return { status: 'failed' } }
  }
  async function claim() {
    const response = await fetch(`${BRIDGE}/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, docId: store.doc.docId }), signal: AbortSignal.timeout(4000),
    })
    if (!response.ok) throw Error('claim refused')
    const body = await response.json()
    if (typeof body.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)) throw Error('no token')
    token = body.token
    try { localStorage.setItem(storageKey, token) } catch { /* session only */ }
  }
  window.addEventListener('tessera-file-target-changed', disconnect)
  store.on('doc', () => {
    if (store.doc.docId !== docId) { docId = store.doc.docId; disconnect() }
  })
  async function tick() {
    if (stopped) return
    let delay = 0, command = false, spun = false
    const started = Date.now()
    const name = currentFileName()
    // Saved under another name ("Save a copy…", "Duplicate as new deck…"): this
    // tab no longer IS the file its URL names. Stay disconnected — re-claiming
    // would hand an agent editing that file this other document instead.
    const moved = !!name && name !== decodeURIComponent(new URL(file).pathname.split('/').pop()!)
    if (moved && token) disconnect()
    if (!token && !off && !moved) {
      try { await claim(); misses = 0 } catch { misses++ }
    }
    if (token && !off) {
      const usedToken = token
      const usedSession = sessionId
      const sent = pending
      const hold = bridgeHolds && !sent ? HOLD : 0
      const ctrl = new AbortController()
      const timer = window.setTimeout(() => ctrl.abort(), 8000 + hold * 1000)
      if (hold) held = ctrl
      try {
        const pendingIds = signalIds(store.doc)
        reported = report()
        const response = await fetch(`${BRIDGE}/tick`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${usedToken}` },
          body: JSON.stringify({ sessionId, file, docId: store.doc.docId, title: store.doc.title, dirty: store.dirty, canSave: hasFileHandle() || bridgeSaves, busy: busy(), pending: pendingRequests(store.doc), pendingIds, reply: sent, ...(hold ? { hold } : {}) }),
          signal: ctrl.signal,
        })
        // A stale token (bridge state reset): drop it and claim a fresh one.
        if (response.status === 403) { if (usedToken === token) disconnect(); throw Error('capability refused') }
        if (!response.ok) throw Error('connection refused')
        const body = await response.json()
        if (usedToken !== token || usedSession !== sessionId) throw Error('connection changed')
        saveVersion = typeof body.saveVersion === 'number' ? body.saveVersion : 0
        bridgeHolds = body.hold === true
        if (pending === sent) pending = null
        status(true)
        setListening(!!body.listening)
        setRecording(typeof body.recording === 'string' ? body.recording : '')
        spun = !!hold && !body.command && Date.now() - started < 100
        if (body.command) {
          const c = body.command
          let result: unknown
          try {
            result = c.kind === 'read' ? agent.read(c.request?.options) : c.kind === 'patch' ? agent.apply(c.request) : { status: 'invalid' }
          } catch (error) { result = { status: 'invalid', message: String(error) } }
          pending = { commandId: c.id, result }
          command = true
          status(true)
        }
      } catch {
        // A hold ended early on purpose is not a lost connection.
        if (ctrl.signal.reason !== 'news') { status(false); setListening(false); setRecording(''); delay = 750 }
      } finally { window.clearTimeout(timer); if (held === ctrl) held = null }
    }
    // Without a bridge, probe quietly: 2 s at first, backing off to 5 s.
    if (!token) delay = Math.min(5000, 2000 + misses * 500)
    else if (pending) delay = command ? 0 : 50
    else if (!bridgeHolds) delay = 750
    else if (spun) delay = 250  // a hold that did not hold: never spin
    // A held tick answers at once only when something happened: tick again
    // straight away, without a timer (a hidden tab's timers are throttled to
    // 1 s and, after 5 min, to once a minute; a pending fetch is not).
    if (delay) window.setTimeout(() => void tick(), delay)
    else void Promise.resolve().then(tick)
  }
  window.addEventListener('pagehide', () => { stopped = true })
  window.addEventListener('pageshow', () => { if (stopped) { stopped = false; void tick() } })
  status(false)
  void tick()
  return api
}
