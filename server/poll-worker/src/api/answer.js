// POST /api/answer  { code, text, question?, name? }  → { ok: true, count }
//
// Called by the audience join page. `question` is optional and only used to seed
// the poll document the first time somebody answers, so a reopened join page can
// show the question even if the presenter never pre-registered it.
//
// One wire shape for all three question kinds: a multiple-choice pick sends the
// option's own text and a rating sends the number as digits. The tallying lives
// in the deck (slides/src/model.ts), so a question whose options were edited
// after somebody answered still has every answer it collected.

import {
  preflight, json, body, badCode, codeFrom, hasLecturer,
  MAX_ANSWER_CHARS, MAX_ANSWERS, MAX_NAME_CHARS,
  addAnswerChecked,
} from './_lib.js'

export default async function handler(req, res) {
  if (preflight(req, res)) return
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })

  const b = body(req)
  const { mismatch, code } = codeFrom(req, b)
  if (mismatch) return json(res, 400, { error: 'code mismatch' })
  if (badCode(code)) return json(res, 400, { error: 'bad code' })

  const text = String(b.text ?? '').trim()
  if (!text) return json(res, 400, { error: 'empty answer' })
  if (text.length > MAX_ANSWER_CHARS) {
    return json(res, 413, { error: `answer too long (max ${MAX_ANSWER_CHARS} characters)` })
  }

  // Optional: only questions with "Ask for a name" turned on send one, and an
  // empty one is stored as no name at all rather than as a blank column.
  const name = String(b.name ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_NAME_CHARS)

  try {
    const r = await addAnswerChecked(code, {
      text,
      name: name || undefined,
      maxAnswers: MAX_ANSWERS,
      question: b.question,
      lecturer: hasLecturer(req),
    })
    return json(res, r.status, r.body)
  } catch (e) {
    console.error('answer:', e)
    return json(res, 500, { error: 'internal server error' })
  }
}
