// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// Font utilities: the curated system-stack choices offered in the editor,
// and @font-face injection for fonts embedded in the document's asset table.

import type { TesseraDoc } from './model'

const SAFE_WEIGHT = /^(?:normal|bold|auto|\d{1,4}(?:\.\d+)?(?:\s+\d{1,4}(?:\.\d+)?)?)$/i
const SAFE_STYLE = /^(?:normal|italic|oblique(?:\s+-?\d+(?:\.\d+)?deg(?:\s+-?\d+(?:\.\d+)?deg)?)?)$/i
const SAFE_UNICODE_RANGE = /^U\+[0-9a-f?]{1,6}(?:-[0-9a-f]{1,6})?(?:\s*,\s*U\+[0-9a-f?]{1,6}(?:-[0-9a-f]{1,6})?)*$/i
const SAFE_DATA_URI = /^data:[a-z0-9.+/-]+(?:;[a-z0-9.=+-]+)*,/i

/**
 * (Re)register @font-face rules for every embedded font in the document.
 * Idempotent — call at boot and again whenever a font is added.
 */
export function injectFonts(doc: TesseraDoc) {
  const css = (doc.fonts ?? [])
    .map((f) => {
      const src = doc.assets?.[f.asset]
      if (typeof src !== 'string' || !SAFE_DATA_URI.test(src) || /[\r\n]/.test(src)) return ''
      const family = typeof f.family === 'string' ? f.family.replace(/[\r\n\u0000]/g, '').trim() : ''
      if (!family) return ''
      const weightRaw = f.weight != null ? String(f.weight).trim() : 'normal'
      const weight = SAFE_WEIGHT.test(weightRaw) ? weightRaw : 'normal'
      const styleRaw = f.style != null ? String(f.style).trim() : 'normal'
      const style = SAFE_STYLE.test(styleRaw) ? styleRaw : 'normal'
      const rangeRaw = f.unicodeRange != null ? String(f.unicodeRange).trim() : ''
      const range = rangeRaw && SAFE_UNICODE_RANGE.test(rangeRaw) ? `unicode-range:${rangeRaw};` : ''
      return `@font-face{font-family:${JSON.stringify(family)};src:url(${JSON.stringify(src)});` +
        `font-weight:${weight};font-style:${style};${range}font-display:swap}`
    })
    .filter(Boolean)
    .join('\n')
  let style = document.getElementById('tessera-fonts') as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = 'tessera-fonts'
    document.head.appendChild(style)
  }
  style.textContent = css
}
