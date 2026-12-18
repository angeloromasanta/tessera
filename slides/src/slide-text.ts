// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// A slide as plain text: what a person reading it on screen sees. The audience
// view's assistant is told this (present.ts sends it with each slide change,
// poll.ts publishFollow), so it carries only the visible words: never the
// speaker notes, comments or annotation boxes.

import type { Slide, SlideElement } from './model'

const MAX_TEXT = 3000

/** Inline html (the sanitized b/i/u/br/span subset) as text. */
export function htmlText(html: string): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\{\{[a-z]+(:[^}]*)?\}\}/gi, '') // layout tokens ({{page}}, {{page:2}})
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim()
}

const isTitle = (e: SlideElement) => e.type === 'text' && !e.annotation && (e.role === 'title' || e.id === 'co-title')

/** The slide's title: its title box, else its name. */
export function slideTitle(slide: Slide | undefined): string {
  if (!slide) return ''
  const el = slide.elements.find(isTitle)
  const t = el && el.type === 'text' ? htmlText(el.html).replace(/\n+/g, ' ') : ''
  return t || slide.name || ''
}

/** Top to bottom, then left to right: the reading order of the boxes. */
const readingOrder = (a: SlideElement, b: SlideElement) => (Math.abs(a.y - b.y) > 12 ? a.y - b.y : a.x - b.x)

/** `{title, text}`: the title and every other visible word, capped. */
export function slideBrief(slide: Slide): { title: string; text: string } {
  const title = slideTitle(slide)
  const parts: string[] = []
  for (const e of [...slide.elements].sort(readingOrder)) {
    if (e.annotation) continue
    if (e.type === 'text') {
      if (isTitle(e)) continue
      const s = htmlText(e.html)
      if (s) parts.push(s)
    } else if (e.type === 'table') {
      for (const row of e.rows ?? []) {
        const cells = (row.cells ?? []).map((c) => htmlText(c.html).replace(/\n+/g, ' ')).filter(Boolean)
        if (cells.length) parts.push(cells.join(' | '))
      }
    } else if (e.type === 'poll') {
      if (e.question?.trim()) parts.push(`Question for the room: ${e.question.trim()}`)
    }
  }
  return { title, text: parts.join('\n').slice(0, MAX_TEXT) }
}
