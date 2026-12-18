// The Worker: a router in front of the Durable Objects.
//
//   /                       the join page (public/, served without running this)
//   /api/qr, /api/lecturer  answered here: no storage
//   /api/live               a WebSocket to the poll or join code's object
//                           (&ch=follow: a laptop following the slides)
//   /api/follow, /api/ask   the join code's object (?s=): the slide on screen,
//                           the laptops' assistant
//   /api/<route>            forwarded to the object its code names, which runs
//                           the handler (src/space.js)
//
// Which object: `?c=CODE` (a poll) or `?s=CODE` (a join code) in the URL, else
// `code` / `s` in a JSON body. Pages served by this service put the code in the
// URL (public/live.js does it for activity pages), so a large body — a photo
// for the lab helper, an upload — is never parsed here: a Worker request gets
// 10 ms of CPU on the Free plan, the object 30 s.

import { runHandler, readLimitedBody } from './adapter.js'
import { CORS, badCode, badSession } from './api/_lib.js'
import qr from './api/qr.js'
import lecturer from './api/lecturer.js'
import { ROUTES } from './space.js'

export { Space } from './space.js'

/** Bodies the router may parse to find their code. Larger ones must say it in the URL. */
const MAX_ROUTED_BODY = 256 * 1024
/** Streaming body cap for routes that carry images, documents or activity HTML (~2.6 MiB). */
const MAX_LARGE_BODY = Math.floor(2.6 * 1024 * 1024)
const LARGE_BODY_ROUTES = new Set(['upload', 'help', 'ai', 'poll'])
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH'])

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' },
})

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    const m = /^\/api\/([a-z]+)$/.exec(url.pathname)
    if (!m) return json(404, { error: 'not found' })
    const route = m[1]

    if (route === 'qr') return runHandler(qr, request, { url })
    if (route === 'lecturer') return runHandler(lecturer, request, { url })
    if (route !== 'live' && !Object.hasOwn(ROUTES, route)) return json(404, { error: 'not found' })

    const isSession = route === 'session' || route === 'follow' || route === 'ask' || (route === 'live' && url.searchParams.has('s'))
    let code = String(url.searchParams.get(isSession ? 's' : 'c') ?? '').trim().toLowerCase()
    let bodyBytes
    let bodyText
    if (BODY_METHODS.has(request.method)) {
      const limit = !code
        ? MAX_ROUTED_BODY
        : (LARGE_BODY_ROUTES.has(route) ? MAX_LARGE_BODY : MAX_ROUTED_BODY)
      const read = await readLimitedBody(request, limit)
      if (read.tooLarge) {
        const msg = !code
          ? `put the code in the URL (?${isSession ? 's' : 'c'}=CODE) for a body this large`
          : 'request body too large'
        return json(413, { error: msg })
      }
      bodyBytes = read.bytes
      if (!code) {
        bodyText = new TextDecoder().decode(bodyBytes)
        try {
          const b = JSON.parse(bodyText)
          code = String((isSession ? b?.s : b?.code) ?? '').trim().toLowerCase()
        } catch { /* the handler reports the bad body */ }
      }
    }
    if (isSession ? badSession(code) : badCode(code)) return json(400, { error: 'bad code' })

    const key = (isSession ? 's:' : 'c:') + code
    const headers = new Headers(request.headers)
    headers.set('x-space', key)
    headers.delete('x-body-read')
    const init = { method: request.method, headers }
    if (bodyText !== undefined) {
      headers.set('x-body-read', '1')
      init.body = bodyText
    } else if (bodyBytes !== undefined) {
      headers.set('x-body-read', '1')
      init.body = bodyBytes
    } else if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body
    }
    return env.SPACE.get(env.SPACE.idFromName(key)).fetch(request.url, init)
  },
}
