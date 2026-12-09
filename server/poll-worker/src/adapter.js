// Run a Vercel-style handler — handler(req, res) with req.query, req.body,
// req.headers and res.status/setHeader/end — against a Workers Request, and
// return a Response.
//
// The route handlers in ./api/ were written for Vercel and are kept as they
// were: everything they knew about Firestore lived in _lib.js, so swapping
// that file and this adapter is the whole port. A handler that diverges from
// its Vercel twin says so at the top.

import { adoptLegacyHeaders } from './legacy.js'

/** Stream-read a Request body up to `maxBytes`, aborting as soon as the limit
 *  is exceeded. Returns `{ bytes }` or `{ tooLarge: true }`. */
export async function readLimitedBody(request, maxBytes) {
  const cl = request.headers.get('content-length')
  if (cl !== null && cl !== '') {
    const n = Number(cl)
    if (Number.isFinite(n) && n > maxBytes) return { tooLarge: true }
  }
  if (!request.body) return { bytes: new Uint8Array(0) }
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch {}
        return { tooLarge: true }
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength }
  return { bytes }
}

const DEFAULT_MAX_BODY = 2_726_298 // ~2.6 MiB fallback cap if called directly

export async function runHandler(handler, request, { url, bodyText, maxBodyBytes = DEFAULT_MAX_BODY } = {}) {
  url ??= new URL(request.url)
  const headers = {}
  request.headers.forEach((v, k) => { headers[k] = v })
  // Handlers read the current header names; a deck from before the rename
  // sends the old ones (src/legacy.js).
  adoptLegacyHeaders(headers)
  // Always derive forwarded proto/host from the request URL itself so client
  // headers cannot spoof the origin used by upload.js and qr.js.
  headers['x-forwarded-proto'] = url.protocol.replace(':', '')
  headers['x-forwarded-host'] = url.host

  if (bodyText === undefined && request.method !== 'GET' && request.method !== 'HEAD') {
    const read = await readLimitedBody(request, maxBodyBytes)
    if (read.tooLarge) {
      return new Response(JSON.stringify({ error: 'request body too large' }), {
        status: 413, headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }
    bodyText = new TextDecoder().decode(read.bytes)
  }
  // Vercel parses JSON bodies only for a JSON content-type and hands anything
  // else over as a string; _lib.body() accepts either.
  let body
  if (bodyText) {
    if ((headers['content-type'] ?? '').includes('application/json')) {
      try { body = JSON.parse(bodyText) } catch { body = bodyText }
    } else body = bodyText
  }

  const req = { method: request.method, headers, query: Object.fromEntries(url.searchParams), body, url: url.pathname + url.search }
  let status = 200
  let payload = null
  const out = new Headers()
  const res = {
    status(code) { status = code; return res },
    setHeader(k, v) { out.set(k, String(v)); return res },
    getHeader(k) { return out.get(k) },
    end(b) { payload = b ?? null; return res },
  }
  await handler(req, res)
  const empty = request.method === 'HEAD' || status === 204 || status === 304
  return new Response(empty ? null : payload, { status, headers: out })
}
