#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Tessera authors (see LICENSE)
// CONFORMANCE GATE — old updaters are frozen code; every shell must satisfy
// the splice contract they rely on (see postbuild-compress.mjs): plaintext
// #tessera-doc, regex-extractable, balanced script tags, and a v0.1.0-style
// text splice must produce a well-formed document.
//
// It also covers the SECOND class of plaintext block: `application/tessera+*`
// data blocks written by kernel/src/save.ts `registerShellBlocks` — language
// packs a file may still carry from upstream. A pack body is arbitrary
// translated text, so unlike the document it is not shaped by us: it can contain `<`, quotes, non-ASCII, and
// — if nothing stopped it — the literal sequence that closes a script tag.
// A fresh build carries no packs, so the gate SYNTHESIZES an adversarial one
// and proves the contract holds with it in the file (and, as a negative
// control, that the same pack written *unescaped* is caught).
//
// The `<`-escape rule is deliberately restated here rather than imported: a
// gate that shares code with the thing it gates cannot notice the thing
// drifting. The one link back to the implementation is a source assertion
// (checkEscapeIsImplemented) that the rule is still applied on both write
// paths in kernel/src/save.ts.
//
// Run it on a fresh build before re-hosting decks:
//   node scripts/shell-gate.mjs slides/dist-single/tessera.html

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEGACY_BLOCK_TYPE_RE, LEGACY_DOC_ID, LEGACY_DOC_OPEN } from './legacy.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = dirname(here)

// Never write these literals: this file is not bundled, but the habit is the
// hard rule (AGENTS.md #1) and the adversarial fixtures below need them as
// data, not as tokens the reader's tooling might act on.
const SCRIPT_CLOSE = '</scr' + 'ipt>'
const DOC_BLOCK_OPEN = '<script type="application/tessera+json" id="tessera-doc">'
const DOC_BLOCK_RE = /<script type="application\/tessera\+json" id="tessera-doc">[\s\S]*?<\/script>/

/** The escape every plaintext deck block is written with. `<` can then never
 *  start a close tag, a comment, or a nested `<script` — and stays valid JSON. */
const escapeBlockText = (json) => json.replace(/</g, '\\u003c')

const fail = (msg) => { throw new Error('GATE: ' + msg) }

// --- a small rawtext scanner ------------------------------------------------
//
// Script content is RAWTEXT: an HTML parser ends the element at the first
// `</script` followed by whitespace, `/` or `>` (case-insensitive). Modelling
// that is enough to reason about DOMParser → outerHTML without a DOM in node,
// because the escaped/double-escaped script-data states it ignores can only be
// entered through a raw `<` — which every check below forbids in a data block.

const CLOSE_RE = /<\/script[\s/>]/i

/** Index of the parser-visible end of script data starting at `from`, or -1. */
function scriptDataEnd(html, from) {
  const rest = html.slice(from)
  const m = rest.match(CLOSE_RE)
  return m ? from + m.index : -1
}

/** Every `<script>` in the file, with its attributes and raw text. */
function scanScripts(html) {
  const out = []
  const openRe = /<script\b([^>]*)>/gi
  let m
  while ((m = openRe.exec(html))) {
    const bodyStart = m.index + m[0].length
    const end = scriptDataEnd(html, bodyStart)
    if (end < 0) fail(`unterminated <script> at offset ${m.index}`)
    const attrs = m[1]
    out.push({
      attrs,
      id: (attrs.match(/\bid="([^"]*)"/i) ?? [])[1] ?? '',
      type: (attrs.match(/\btype="([^"]*)"/i) ?? [])[1] ?? '',
      text: html.slice(bodyStart, end),
      start: m.index,
    })
    openRe.lastIndex = end + SCRIPT_CLOSE.length
  }
  return out
}

/** HTML attribute-value escaping, as a DOM serializer does it. */
const attrValue = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')

// --- invariant 1: the frozen splice contract --------------------------------

/** The checks the gate has always run, on any candidate file. */
function checkSpliceContract(html, label) {
  if (!DOC_BLOCK_RE.test(html)) fail(`#tessera-doc block not found/extractable (${label})`)
  const opens = (html.match(/<script[\s>]/g) ?? []).length
  const closes = html.split(SCRIPT_CLOSE).length - 1
  if (opens !== closes) fail(`script tag imbalance ${opens}/${closes} (${label})`)

  const fakeDoc = escapeBlockText(JSON.stringify({ format: 'tessera/slides', probe: '<tag> & </close>' }))
  // function replacement throughout: `$` in generated text must stay literal
  const spliced = html.replace(DOC_BLOCK_RE, () => `${DOC_BLOCK_OPEN}\n${fakeDoc}\n${SCRIPT_CLOSE}`)
  if (!spliced.includes(fakeDoc)) fail(`splice failed (${label})`)
  const opens2 = (spliced.match(/<script[\s>]/g) ?? []).length
  const closes2 = spliced.split(SCRIPT_CLOSE).length - 1
  if (opens2 !== closes2) fail(`spliced document imbalanced (${label})`)
  return spliced
}

// --- invariant 2: every plaintext data block is escaped and lossless --------

/**
 * `application/tessera+*` blocks are the app's plaintext data: the document
 * itself and anything `registerShellBlocks` writes beside it. All of them are
 * JSON with `<` escaped, so none can terminate its own script element, open a
 * comment, or forge another block's opening tag.
 */
function checkDataBlocks(html, label) {
  const blocks = scanScripts(html).filter((s) => /^application\/tessera\+/.test(s.type) || LEGACY_BLOCK_TYPE_RE.test(s.type))
  const docs = blocks.filter((b) => b.id === 'tessera-doc' || b.id === LEGACY_DOC_ID)
  if (docs.length !== 1) fail(`expected exactly one #tessera-doc, found ${docs.length} (${label})`)

  const ids = new Set()
  for (const b of blocks) {
    const where = `${b.type}#${b.id || '(no id)'} (${label})`
    if (b.id && ids.has(b.id)) fail(`duplicate block id ${b.id} (${label})`)
    if (b.id) ids.add(b.id)
    if (b.text.includes('<')) fail(`unescaped "<" in ${where} — must be written as \\u003c`)
    const text = b.text.trim()
    // A fresh build ships an EMPTY doc block (it boots the starter deck); an
    // empty block is legal, anything present must be JSON.
    if (!text) continue
    try {
      JSON.parse(text)
    } catch (e) {
      fail(`${where} is not parseable JSON: ${e.message}`)
    }
  }
  return blocks
}

// --- invariant 3: a pack-carrying shell ------------------------------------

/**
 * A pack designed to break the file if anything is unescaped: it closes a
 * script tag, forges a `#tessera-doc` opening tag (an old updater splices into
 * the FIRST match, so a forged one placed above the real block would hijack
 * the document), opens an HTML comment, and carries non-ASCII, RTL, emoji and
 * the line separators JSON leaves raw.
 */
const ADVERSARIAL_PACK = {
  app: 'slides',
  version: '9.9.9',
  // ampersand + quote: the lang also lands in the `id` and `data-lang`
  // ATTRIBUTES — a second escaping path (attrValue here, a DOM serializer
  // in the product), which must not let a pack break out of the tag.
  lang: 'zz-Adv&"ersarial',
  label: '한국어 · 日本語 · Ελληνικά · «Z» 🎌',
  strings: {
    Save: SCRIPT_CLOSE,
    Open: `${DOC_BLOCK_OPEN}{\"format\":\"tessera/slides\",\"hijacked\":true}${SCRIPT_CLOSE}`,
    // …and the block name a deck saved before the rename carries
    OpenLegacy: `${LEGACY_DOC_OPEN}{\"hijacked\":true}${SCRIPT_CLOSE}`,
    Close: '</SCRIPT\t> </script/ <script> <!-- --> <![CDATA[',
    Quotes: '\"\'`\\ & &amp; &quot; \u0000\u001f',
    // JSON.stringify leaves these RAW in its output: a JS parser reads them
    // as line terminators even though JSON does not.
    Separators: 'a\u2028b\u2029c',
    RTL: 'مرحبا — שלום',
  },
}

/** Exactly how kernel/src/save.ts serializes one registered block. */
function packBlockHtml(pack, { escaped = true } = {}) {
  const json = JSON.stringify(pack)
  const text = escaped ? escapeBlockText(json) : json
  return (
    `<script type="application/tessera+lang" id="${attrValue('tessera-lang-' + pack.lang)}"` +
    ` data-lang="${attrValue(pack.lang)}">\n${text}\n${SCRIPT_CLOSE}`
  )
}

// Function replacements: a `$` in a pack body must stay literal.
/** Insert a block where `serializeBody` does — appended to <head>. */
const withBlockInHead = (html, block) => html.replace('</head>', () => `${block}\n</head>`)
/** …and, for the forged-doc-block case, ABOVE the real #tessera-doc. */
const withBlockBeforeDoc = (html, block) => html.replace(DOC_BLOCK_OPEN, () => `${block}\n${DOC_BLOCK_OPEN}`)

function checkPackCarryingShell(shell) {
  const pack = ADVERSARIAL_PACK
  const block = packBlockHtml(pack)
  const realDoc = shell.match(DOC_BLOCK_RE)[0]

  for (const [where, html] of [
    ['pack after #tessera-doc', withBlockInHead(shell, block)],
    ['pack before #tessera-doc', withBlockBeforeDoc(shell, block)],
  ]) {
    checkSpliceContract(html, where)
    const blocks = checkDataBlocks(html, where)

    // The forged opening tag inside the pack must not become what an updater
    // extracts — the real block, wherever the pack sits, is still the match.
    if (html.match(DOC_BLOCK_RE)[0] !== realDoc) fail(`#tessera-doc extraction hijacked by a pack (${where})`)

    // Round-trip: what a parser sees in the block is byte-identical to what we
    // wrote, and JSON.parse of it reproduces the pack exactly.
    // by id, not by type: a shell may already carry real packs of its own
    const wantId = attrValue('tessera-lang-' + pack.lang)
    const got = blocks.find((b) => b.id === wantId)
    if (!got) fail(`pack block not found after insertion (${where})`)
    if (got.text.trim() !== escapeBlockText(JSON.stringify(pack)))
      fail(`pack block text changed on round-trip (${where})`)
    const parsed = JSON.parse(got.text)
    if (JSON.stringify(parsed) !== JSON.stringify(pack)) fail(`pack did not round-trip losslessly (${where})`)

    // …and it survives the frozen text splice unchanged: an updater rewriting
    // the document must not disturb the languages riding beside it.
    const spliced = checkSpliceContract(html, where + ' + splice')
    if (!spliced.includes(block)) fail(`pack block did not survive the doc splice (${where})`)
    checkDataBlocks(spliced, where + ' + splice')
  }

  // NEGATIVE CONTROL — the same pack written without the escape must be
  // caught. If this passes, the checks above prove nothing.
  const raw = packBlockHtml(pack, { escaped: false })
  let caught = 0
  for (const html of [withBlockInHead(shell, raw), withBlockBeforeDoc(shell, raw)]) {
    try {
      checkSpliceContract(html, 'unescaped control')
      checkDataBlocks(html, 'unescaped control')
      if (html.match(DOC_BLOCK_RE)[0] !== realDoc) fail('hijack')
    } catch {
      caught++
    }
  }
  if (caught !== 2) fail('negative control passed — the pack-block checks have no teeth')
}

// --- invariant 4: the product still applies the escape ----------------------

/**
 * The only assertion that reaches into the implementation. The gate works on
 * built artifacts, and a fresh shell carries no packs, so nothing above could
 * notice `serializeBody` quietly dropping the escape on the block it writes at
 * save time — which is precisely the change that would brick shipped files.
 * If a refactor moves the rule, re-point this check; do not delete it.
 */
function checkEscapeIsImplemented() {
  const src = join(repoRoot, 'kernel/src/save.ts')
  if (!existsSync(src)) return // an app repo vendored without the kernel
  const text = readFileSync(src, 'utf8')
  const docFast = /export const escapeDocBody\b[\s\S]*?(?:split\('<'\)\.join\('\\\\u003c'\)|replace\(\/<\/g,\s*'\\\\u003c'\))/.test(text)
  const blocksFast = /function blocksHtml\b[\s\S]*?(?:split\('<'\)\.join\('\\\\u003c'\)|replace\(\/<\/g,\s*'\\\\u003c'\))/.test(text)
  const fallbackApplied = (text.match(/replace\(\/<\/g,\s*'\\\\u003c'\)/g) ?? []).length
  if (!docFast || !blocksFast || fallbackApplied < 2) {
    fail(
      'kernel/src/save.ts no longer applies the \\u003c escape on all write paths ' +
        `(escapeDocBody=${docFast}, blocksHtml=${blocksFast}, replaceCount=${fallbackApplied})`,
    )
  }
}

/** Throws with a GATE: message on the first violated invariant. */
export function gateShell(shellPath) {
  const shell = readFileSync(shellPath, 'utf8')
  checkSpliceContract(shell, 'shell')
  checkDataBlocks(shell, 'shell')
  checkPackCarryingShell(shell)
  checkEscapeIsImplemented()
  console.log('conformance gate: old-updater splice contract OK (incl. pack-carrying shell)')
}

// CLI: node scripts/shell-gate.mjs <path-to-shell.html>
const isCli = (() => {
  if (!process.argv[1]) return false
  const a = resolve(fileURLToPath(import.meta.url))
  const b = resolve(process.argv[1])
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
})()
if (isCli) {
  const target = process.argv[2]
  if (!target) {
    console.error('usage: node scripts/shell-gate.mjs <shell.html>')
    process.exit(2)
  }
  gateShell(target)
}
