// node test/cluster.test.mjs — tests for src/api/_cluster.js (outlier clamping,
// nearestFree fallback, embed chunking, vector maths, untrusted question delimiting).
import assert from 'node:assert/strict'
import {
  normalize, encodeVec, decodeVec, clusterVectors, tsne, alignTo, snap, cellXY,
  nearestFree, matchIds, keywordLabels, embed, llmLabels, llmScores,
} from '../src/api/_cluster.js'

// --- encodeVec / decodeVec round-trip ------------------------------------------
{
  const v = normalize([1, 2, 3, -4])
  const back = decodeVec(encodeVec(v))
  assert.equal(back.length, v.length)
  for (let i = 0; i < v.length; i++) assert.ok(Math.abs(back[i] - v[i]) < 1e-6)
}

// --- clusterVectors, tsne, alignTo, matchIds, keywordLabels --------------------
{
  const X = [
    ...Array.from({ length: 6 }, (_, i) => normalize([1, 0.05 * i, 0, 0])),
    ...Array.from({ length: 6 }, (_, i) => normalize([0, 1, 0.05 * i, 0])),
    ...Array.from({ length: 6 }, (_, i) => normalize([0, 0, 1, 0.05 * i])),
  ]
  const c = clusterVectors(X, 7)
  assert.ok(c.k >= 2 && c.k <= 8)
  assert.equal(c.lab.length, X.length)

  const Y = tsne(c.Dm, 3, { iters: 100 })
  assert.equal(Y.length, X.length)
  const aligned = alignTo(Y, Y.map(([x, y]) => [x, y]))
  assert.equal(aligned.length, X.length)

  const ids = matchIds(c.C, { 5: c.C[0] })
  assert.equal(ids[0], 5)
  assert.equal(new Set(ids).size, c.C.length)

  const kw = keywordLabels({ 0: ['python coding scripts', 'python automation'], 1: ['marketing strategy', 'brand marketing'] })
  assert.match(kw[0], /python/)
  assert.match(kw[1], /marketing/)
}

// --- M11: snap() resists extreme t-SNE outliers without blowing up lattice -----
{
  const Y = [
    ...Array.from({ length: 25 }, (_, i) => [Math.cos(i), Math.sin(i)]),
    [1e7, -1e7], // pathological outlier
  ]
  const t0 = Date.now()
  const cells = snap(Y)
  assert.ok(Date.now() - t0 < 2000, 'snap() with extreme outlier must finish fast')
  assert.equal(cells.length, Y.length)
  assert.equal(new Set(cells.map(([q, r]) => `${q},${r}`)).size, Y.length, 'every point gets a unique cell')
  assert.equal(snap([]).length, 0)
}

// --- M11: nearestFree() never returns null even when radius 40 is full ---------
{
  const taken = new Set()
  for (let r = -41; r <= 41; r++) {
    for (let q = -41; q <= 41; q++) taken.add(`${q},${r}`)
  }
  const free = nearestFree(0, 0, taken)
  assert.ok(Array.isArray(free) && free.length === 2, 'nearestFree must not return null')
  assert.ok(!taken.has(`${free[0]},${free[1]}`), 'returned cell must be free')
  assert.equal(cellXY(free[0], free[1]).length, 2)
}

// --- M11: embed() chunks >100 texts into batches of <=100 with timeout ---------
{
  process.env.OPENROUTER_API_KEY = 'test-key'
  const realFetch = globalThis.fetch
  const batchSizes = []
  let sawSignal = true
  let sawTitle = ''
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    batchSizes.push(body.input.length)
    if (!init.signal) sawSignal = false
    sawTitle = init.headers['x-title']
    return new Response(JSON.stringify({
      data: body.input.map((t, index) => ({ index, embedding: [index + 1, t.length] })),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const texts = Array.from({ length: 250 }, (_, i) => `item-${i}`)
  const vecs = await embed(texts)
  assert.deepEqual(batchSizes, [100, 100, 50])
  assert.equal(vecs.length, 250)
  assert.equal(sawSignal, true, 'embed fetch must attach timeout signal')
  assert.equal(sawTitle, 'tessera audience polls', 'embed must use shared appHeaders')
  assert.deepEqual(await embed([]), [])

  // --- M10: llmLabels & llmScores delimit untrusted question & answers ---------
  const prompts = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    prompts.push(body.messages[0].content)
    const reply = prompts.length === 1 ? '{"0": "Core skills"}' : '{"1":[2]}'
    return new Response(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const labs = await llmLabels('Evil\x00question', { 0: ['build tools'] })
  assert.deepEqual(labs, { 0: 'Core skills' })
  const scores = await llmScores('Evil\x00question', [{ neg: 'Theory', pos: 'Practice' }], [{ id: 'a1', text: 'hands-on labs' }])
  assert.deepEqual(scores, { a1: [2] })
  for (const p of prompts) {
    assert.match(p, /<question>Evil question<\/question>/)
    assert.match(p, /<answers>[\s\S]*<\/answers>/)
    assert.match(p, /untrusted audience data/i)
  }

  globalThis.fetch = realFetch
  delete process.env.OPENROUTER_API_KEY
}

console.log('cluster: ok')
