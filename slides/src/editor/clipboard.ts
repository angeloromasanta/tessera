// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// System-clipboard copy/paste: external objects (images, text) onto the canvas,
// and elements or whole slides between decks (across tabs/windows).
//
// Deck content is written to the clipboard as JSON tagged with `__tessera:"clip"`
// (a deck on an older shell writes the old tag, legacy.ts; both are read)
// (plain text, so it survives the OS clipboard). Referenced assets (image data,
// fonts) travel inside the payload, so pasting into another deck brings the
// pixels and typefaces along; asset-key collisions with different content are
// remapped so nothing clobbers the target deck.

import type { TesseraDoc, Slide, SlideElement } from '../model'
import { dropDevSrc, forkFigureAssets, remintPollCodes, uid } from '../model'
import { injectFonts } from '../fonts'
import { LEGACY_CLIP_TAG } from '../legacy'

export interface ClipPayload {
  __tessera: 'clip'
  kind: 'elements' | 'slides'
  elements?: SlideElement[]
  slides?: Slide[]
  assets?: Record<string, string>
  fonts?: TesseraDoc['fonts']
}

function assetKeysOf(els: SlideElement[], fonts?: TesseraDoc['fonts']): Set<string> {
  const keys = new Set<string>()
  const addRef = (ref: unknown) => {
    if (typeof ref === 'string' && ref.startsWith('asset:')) keys.add(ref.slice(6))
  }
  for (const el of els) {
    // image, media and embed can carry `asset:` refs in src/poster
    if (el.type === 'image' || el.type === 'media') addRef(el.src)
    if (el.type === 'media' || el.type === 'embed') addRef(el.poster)
    if (el.type === 'poll' && typeof el.activityAsset === 'string') keys.add(el.activityAsset)
    const a = (el as { asset?: string }).asset
    if (typeof a === 'string') keys.add(a) // svg & embed elements reference an asset key
  }
  for (const f of fonts ?? []) {
    if (typeof f.asset === 'string') keys.add(f.asset)
  }
  return keys
}

function collectAssets(els: SlideElement[], doc: TesseraDoc, fonts?: TesseraDoc['fonts']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of assetKeysOf(els, fonts)) if (doc.assets?.[k] != null) out[k] = doc.assets[k]
  return out
}

export function serializeElements(els: SlideElement[], doc: TesseraDoc): string {
  const payload: ClipPayload = {
    __tessera: 'clip', kind: 'elements',
    elements: JSON.parse(JSON.stringify(els)),
    assets: collectAssets(els, doc),
  }
  return JSON.stringify(payload)
}

export function serializeSlides(slides: Slide[], doc: TesseraDoc): string {
  const els = slides.flatMap((s) => s.elements)
  const payload: ClipPayload = {
    __tessera: 'clip', kind: 'slides',
    slides: JSON.parse(JSON.stringify(slides)),
    assets: collectAssets(els, doc, doc.fonts),
    fonts: doc.fonts ? JSON.parse(JSON.stringify(doc.fonts)) : undefined, // carry typefaces so pasted slides keep their look
  }
  return JSON.stringify(payload)
}

export function parseClip(text: string): ClipPayload | null {
  if (!text || text.length > 40_000_000) return null
  try { const p = JSON.parse(text); return p && (p.__tessera === 'clip' || p[LEGACY_CLIP_TAG] === 'clip') ? p as ClipPayload : null } catch { return null }
}

/** Merge payload assets into doc; on same-key-different-value, remap to a fresh key. */
function mergeAssets(payload: ClipPayload, doc: TesseraDoc): Map<string, string> {
  const remap = new Map<string, string>()
  if (!payload.assets) return remap
  doc.assets = doc.assets ?? {}
  for (const [k, v] of Object.entries(payload.assets)) {
    if (doc.assets[k] === undefined) doc.assets[k] = v
    else if (doc.assets[k] !== v) { const nk = `${k}-${uid('a')}`; doc.assets[nk] = v; remap.set(k, nk) }
  }
  return remap
}

function rewriteRefs(els: SlideElement[], remap: Map<string, string>) {
  if (!remap.size) return
  const rewriteRef = (ref: string | undefined): string | undefined => {
    if (typeof ref === 'string' && ref.startsWith('asset:')) {
      const k = ref.slice(6)
      if (remap.has(k)) return 'asset:' + remap.get(k)
    }
    return ref
  }
  for (const el of els) {
    if (el.type === 'image' || el.type === 'media') el.src = rewriteRef(el.src) ?? el.src
    if ((el.type === 'media' || el.type === 'embed') && el.poster) el.poster = rewriteRef(el.poster)
    if (el.type === 'poll' && typeof el.activityAsset === 'string' && remap.has(el.activityAsset)) {
      el.activityAsset = remap.get(el.activityAsset)
    }
    const a = (el as { asset?: string }).asset
    if (typeof a === 'string' && remap.has(a)) (el as { asset?: string }).asset = remap.get(a)
  }
}

/** Insert pasted elements onto a slide with fresh ids, nudged so they're visible. */
export function insertElements(payload: ClipPayload, doc: TesseraDoc, slide: Slide): SlideElement[] {
  const had = new Set(Object.keys(doc.assets ?? {}))
  const remap = mergeAssets(payload, doc)
  const els: SlideElement[] = (payload.elements ?? []).map((e) => ({
    ...(JSON.parse(JSON.stringify(e)) as SlideElement),
    id: uid(e.type[0]),
    x: (e.x ?? 0) + 20, y: (e.y ?? 0) + 20,
  }))
  rewriteRefs(els, remap)
  remintPollCodes(els) // a pasted poll is a new poll, not a second mouth on the old one
  forkFigureAssets(doc, els, had)
  dropDevSrc(els)
  slide.elements.push(...els)
  return els
}

/** Insert pasted slides at `at` with fresh slide ids; merge assets + fonts. */
export function insertSlides(payload: ClipPayload, doc: TesseraDoc, at: number): Slide[] {
  // keys the deck already had: a slide pasted back into its own deck must not
  // stay on the original's figure page (see forkFigureAssets)
  const had = new Set(Object.keys(doc.assets ?? {}))
  const remap = mergeAssets(payload, doc)
  if (payload.fonts?.length) {
    doc.fonts = doc.fonts ?? []
    for (const raw of payload.fonts) {
      const f = { ...raw, asset: remap.get(raw.asset) ?? raw.asset }
      const exists = doc.fonts.some((g) =>
        g.family === f.family &&
        (g.weight ?? '') === (f.weight ?? '') &&
        (g.style ?? '') === (f.style ?? '') &&
        (g.unicodeRange ?? '') === (f.unicodeRange ?? ''))
      if (!exists) doc.fonts.push(f)
    }
  }
  const slides: Slide[] = (payload.slides ?? []).map((s) => {
    const copy = JSON.parse(JSON.stringify(s)) as Slide
    copy.id = uid('slide')
    if (copy.stateOf) delete copy.stateOf // a pasted state becomes a normal slide
    rewriteRefs(copy.elements, remap)
    remintPollCodes(copy.elements)
    forkFigureAssets(doc, copy.elements, had)
    dropDevSrc(copy.elements)
    return copy
  })
  doc.slides.splice(at, 0, ...slides)
  if (typeof document !== 'undefined' && doc.fonts?.length) injectFonts(doc)
  return slides
}
