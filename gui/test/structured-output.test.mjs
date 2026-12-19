import { extractOutput, describeContract, scanObject } from '../server/runtime/structured-output.mjs'
import { CONFIG_ROOT } from './helpers.mjs'

export const name = 'structured output — boundaries, selection and classification'

const NL = String.fromCharCode(10)
const fence = (text) => ['```json', text, '```'].join(NL)
const root = CONFIG_ROOT

export default async function (t) {
  t.section('1. a JSON string containing three backticks does not end the block')
  {
    // The exact shape that lost a valid handoff in the first live runs: a prompt
    // with embedded code examples inside the JSON string.
    const prompt = 'Implement it. Example:' + NL + '```js' + NL + 'const x = 1' + NL + '```' + NL + 'Then stop.'
    const obj = { targetRole: 'author', prompt, rationale: 'because' }
    const text = 'Here is the brief.' + NL + fence(JSON.stringify(obj, null, 2))
    const r = await extractOutput(text, 'handoff', { root })
    t.eq('the handoff is valid', r.valid, true, r.error)
    t.eq('and the prompt survived intact', r.output?.prompt, prompt)
    t.eq('it was found in a fence', r.diagnostics.fenced, 1)
  }

  t.section('2. a bare object is accepted when nothing is fenced')
  {
    const text = 'Final answer:' + NL + JSON.stringify({ summary: 's', basedOnRevision: null, resolves: [] }) + NL + 'Done.'
    const r = await extractOutput(text, 'authorArtifact', { root })
    t.eq('valid', r.valid, true, r.error)
    t.eq('nothing fenced', r.diagnostics.fenced, 0)
    t.eq('one bare candidate', r.diagnostics.bare, 1)
  }

  t.section('3. two different compliant objects are ambiguous, not guessed at')
  {
    const a = { targetRole: 'author', prompt: 'A' }
    const b = { targetRole: 'author', prompt: 'B' }
    const text = fence(JSON.stringify(a)) + NL + 'or perhaps' + NL + fence(JSON.stringify(b))
    const r = await extractOutput(text, 'handoff', { root })
    t.eq('invalid', r.valid, false)
    t.eq('classified as ambiguous', r.classification, 'ambiguous-output')
    t.ok('the error counts them', /2 different JSON objects/.test(r.error), r.error)

    const same = fence(JSON.stringify(a)) + NL + fence(JSON.stringify(a))
    const r2 = await extractOutput(same, 'handoff', { root })
    t.eq('but identical repeats are fine', r2.valid, true)
  }

  t.section('one explicit authorArtifact envelope still has to satisfy the frozen author contract')
  {
    const body = { summary: 'A "quoted" {result} and a newline\n', resolves: ['A'], basedOnRevision: 'rev', notes: 'checked' }
    const wrap = (authorArtifact) => fence(JSON.stringify({ authorArtifact }, null, 2))
    const read = text => extractOutput(text, 'authorArtifact', { root })
    const one = await read('Done.\n' + wrap(body).replaceAll('\n', '\r\n'))
    t.eq('the summary, references and starting revision arrive unchanged', one.output, body)
    t.eq('the envelope is recorded in diagnostics', [one.valid, one.diagnostics.unwrapped], [true, [0]])
    const plain = await read(fence(JSON.stringify(body)))
    t.eq('normal answers keep their original diagnostics', plain.diagnostics.unwrapped, undefined)
    t.eq('two different answers still require repair', (await read(wrap(body) + NL + fence('{"summary":"other"}'))).classification, 'ambiguous-output')
    t.eq('matching direct and enveloped answers agree', (await read(fence(JSON.stringify(body)) + NL + wrap(body))).valid, true)
    for (const [label, text] of [
      ['a sibling would be lost', fence(JSON.stringify({ authorArtifact: body, ownerHolds: [] }))],
      ['a second layer', wrap({ authorArtifact: body })],
      ['a wrong field type', wrap({ ...body, notes: [] })],
      ['missing summary', wrap({ notes: 'incomplete' })],
      ['additional fields', wrap({ ...body, changedFiles: [] })],
      ['no object inside', wrap(null)],
      ['a bare example', JSON.stringify({ authorArtifact: body })],
      ['an unclosed fence', wrap(body).slice(0, -3)],
      ['another object inside the fence', fence(JSON.stringify({ authorArtifact: body }) + '\n{"summary":"other"}')],
      ['duplicate envelope keys', fence('{"authorArtifact":{}, "authorArtifact":{"summary":"chosen"}}')],
      ['duplicate inner keys', fence('{"authorArtifact":{"summary":"one","summ\\u0061ry":"two"}}')]
    ]) t.eq(label + ' still needs a repair', (await read(text)).valid, false)
    const reviewer = { verdict: 'approved', artifactRevision: null, findings: [] }
    t.eq('an auditor verdict is outside the author rule', (await extractOutput(fence(JSON.stringify({ reviewResult: reviewer })), 'reviewResult', { root })).valid, false)
    const contracts = { hash: 'test-stricter-author', defs: { authorArtifact: { type: 'object', required: ['summary', 'details'], properties: { summary: {}, details: {} } } } }
    t.eq('a stricter snapshot still governs', (await extractOutput(wrap(body), 'authorArtifact', { contracts })).error, 'missing details')
  }

  t.section('4. an example block does not compete with the real answer')
  {
    const example = fence(JSON.stringify({ example: true, note: 'this is the shape' }))
    const real = fence(JSON.stringify({ verdict: 'approved', artifactRevision: null, findings: [] }))
    const r = await extractOutput('Shape:' + NL + example + NL + 'Verdict:' + NL + real, 'reviewResult', { root })
    t.eq('the compliant one is chosen', r.valid, true, r.error)
    t.eq('two candidates were seen', r.diagnostics.candidates, 2)
  }

  t.section('5. a contract violation names the fields in the validator\'s words')
  {
    const r = await extractOutput(fence(JSON.stringify({ notes: 'only' })), 'authorArtifact', { root })
    t.eq('invalid', r.valid, false)
    t.eq('classified as a contract violation', r.classification, 'contract-violation')
    t.ok('names the missing field', /missing summary/.test(r.error), r.error)

    const bad = await extractOutput(fence(JSON.stringify({ verdict: 'maybe', artifactRevision: null, findings: [] })), 'reviewResult', { root })
    t.ok('an enum violation is reported with its path', /\/verdict/.test(bad.error), bad.error)
    t.ok('and with the allowed values', /\/verdict must be equal to one of the allowed values \("approved", "changes-needed"/.test(bad.error), bad.error)

    const long = await extractOutput(fence(JSON.stringify({ targetRole: 'author', prompt: 'x'.repeat(2950) })), 'handoff', { root })
    t.ok('a length violation names the actual length and how much to cut', /\/prompt must NOT have more than 2400 characters \(it has 2950; shorten by at least 550\)/.test(long.error), long.error)
  }

  t.section('5a. a single handoff may miss only the length limit by a little')
  {
    const handoff = (n, extra = {}) => fence(JSON.stringify({ targetRole: 'author', prompt: 'x'.repeat(n), ...extra }))
    const attempt = (n) => ({ output: { prompt: 'x'.repeat(n) } })
    const judge = (text, earlier, contract = 'handoff') => extractOutput(text, contract, { root, earlierAttempts: earlier })

    const landed = await judge(handoff(2402), [attempt(2700), attempt(2450)])
    t.eq('the recorded 2402-character case is accepted', landed.valid, true, landed.error)
    t.eq('and says what was tolerated', landed.tolerated, { path: '/prompt', limit: 2400, length: 2402, lengths: [2700, 2450, 2402] })
    t.eq('the prompt is not cut', landed.output.prompt.length, 2402)
    t.eq('the tolerance edge is accepted', (await judge(handoff(2520), [attempt(2700)])).valid, true)
    t.eq('an attempt without a prompt is no measurement', (await judge(handoff(2402), [{ output: null }, attempt(2450)])).valid, true)

    const refused = async (label, text, earlier, contract) => {
      const r = await judge(text, earlier, contract)
      t.eq(label, `${r.valid}/${r.classification}/${r.tolerated ?? null}`, 'false/contract-violation/null', r.error)
      return r
    }
    await refused('one past the tolerance', handoff(2521), [attempt(2700)])
    await refused('far over the limit, though shrinking', handoff(3000), [attempt(4000), attempt(3500)])
    t.eq('no further repair after a small miss', (await judge(handoff(2406), [attempt(2634)])).valid, true)
    await refused('multiple oversized objects', handoff(2406) + '\n' + handoff(2407), [])
    await refused('another violation beside the length', handoff(2402, { extra: true }), [attempt(2450)])
    const triage = { fit: true, issuePresent: true, reasoning: 'r', autonomy: { verdict: 'autonomous', reason: 'r' }, acceptanceCriteria: [{ id: 'AC1', statement: 's', verifiable: true }], firstHandoff: { targetRole: 'author', prompt: 'x'.repeat(2402), windowDecision: 'keep' } }
    const first = await refused('firstHandoff is another contract', fence(JSON.stringify(triage)), [{ output: { firstHandoff: { prompt: 'x'.repeat(2450) } } }], 'triageResult')
    t.ok('and only its length was wrong', /^does not satisfy the triageResult contract — \/firstHandoff\/prompt must NOT have more than 2400 characters/.test(first.error), first.error)

    // The schema counts code points; an emoji is one character and two UTF-16 units.
    const emoji = '😀'
    const mixed = (emojis, plain) => emoji.repeat(emojis) + 'x'.repeat(plain)
    const prompted = (prompt) => fence(JSON.stringify({ targetRole: 'author', prompt }))
    const converging = await judge(prompted(mixed(121, 2281)), [attempt(2700), attempt(2450)])
    t.eq('a converging 2402 characters in 2523 UTF-16 units is accepted', converging.valid, true, converging.error)
    t.eq('and is recorded in characters', converging.tolerated, { path: '/prompt', limit: 2400, length: 2402, lengths: [2700, 2450, 2402] })
    t.eq('the tolerance edge counted in characters is accepted', (await judge(prompted(mixed(200, 2320)), [attempt(2700)])).valid, true)
    await refused('one past the tolerance counted in characters', prompted(mixed(200, 2321)), [attempt(2700)])

    const initial = await extractOutput(handoff(2462), 'handoff', { root })
    t.eq('no repair for the recorded first attempt', initial.tolerated.lengths, [2462])
    t.eq('whole prompt retained', initial.output.prompt.length, 2462)
  }

  t.section('6. no JSON at all is classified as no structured output')
  {
    const r = await extractOutput('I have thoughts but no structured output.', 'handoff', { root })
    t.eq('invalid', r.valid, false)
    t.eq('classification', r.classification, 'no-structured-output')
    t.ok('the error says what to do', /fenced json block/.test(r.error), r.error)
  }

  t.section('7. the scanner')
  {
    t.eq('closes at the matching brace', scanObject('{"a":{"b":"}"}} tail', 0), 15)
    t.eq('honours escapes inside strings', scanObject('{"a":"\\"}"}', 0), 11)
    t.eq('reports an unclosed object', scanObject('{"a":1', 0), -1)
  }

  t.section('8. a contract renders as a definition, not a name')
  {
    const def = {
      required: ['verdict', 'findings'],
      additionalProperties: false,
      properties: {
        verdict: { enum: ['approved', 'changes-needed'], description: 'the verdict' },
        findings: { type: 'array', items: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, blocking: { type: 'boolean' } } } },
        notes: { type: 'string' }
      }
    }
    const text = describeContract('reviewResult', def)
    t.ok('names the contract', text.includes('`reviewResult`'))
    t.ok('marks required fields', text.includes('verdict (required)'))
    t.ok('marks optional fields', text.includes('notes (optional)'))
    t.ok('lists enum values', text.includes('"approved", "changes-needed"'))
    t.ok('describes nested item fields', text.includes('- id (required)'))
    t.ok('says extra fields are refused', text.includes('No other fields are accepted'))
    t.ok('degrades honestly without a definition', describeContract('x', null).includes('unavailable'))

    // A nested OBJECT is described one level in too. Without this, the
    // coordinator is told a field is an "object" and has to guess its shape —
    // which is exactly how operatorRequest would have reached it.
    const withObject = {
      required: ['targetRole'],
      properties: {
        targetRole: { type: 'string' },
        operatorRequest: {
          type: 'object',
          required: ['question', 'reason'],
          description: 'work the run cannot do for itself',
          properties: {
            question: { type: 'string', description: 'what is being asked' },
            reason: { type: 'string', description: 'why the run cannot proceed' },
            projectAction: { type: 'string', description: 'the action that would do it' }
          }
        }
      }
    }
    const nested = describeContract('handoff', withObject)
    t.ok('the object field keeps its own description', nested.includes('operatorRequest (optional): object — work the run cannot do for itself'), nested)
    t.ok('its required sub-fields are named as required', nested.includes('- question (required): string — what is being asked') && nested.includes('- reason (required): string'), nested)
    t.ok('and its optional sub-field is named without it', nested.includes('- projectAction: string — the action that would do it'), nested)
  }

  t.section('9. the real handoff contract reaches the coordinator with the request spelled out')
  {
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const schema = JSON.parse(await fs.readFile(path.join(process.cwd(), '..', 'schemas', 'agent-outputs.schema.json'), 'utf8'))
    const text = describeContract('handoff', schema.$defs.handoff)
    t.ok('operatorRequest is offered', /operatorRequest \(optional\)/.test(text), text)
    t.ok('with question, reason and the suggested action', /- question \(required\)/.test(text) && /- reason \(required\)/.test(text) && /- projectAction:/.test(text), text)

    // The two-seat triage's investigators answer triageDisposition: its owner questions sit two levels down.
    const disposition = describeContract('triageDisposition', schema.$defs.triageDisposition)
    t.ok('triageDisposition states the question items, their id pattern and categories',
      disposition.includes('        - id (required): string, matching ^Q[0-9]+$') &&
      disposition.includes('        - category (required): one of "owner-gate", "requirement-conflict", "authorization", "missing-information"') &&
      disposition.includes('        - recommendation (required):') && disposition.includes('        - title (required):'), disposition)
    const lines = disposition.split(NL)
    const at = lines.findIndex((l) => l.startsWith('        - category (required):'))
    t.eq('each category is explained on a line of its own, indented under the field',
      lines.slice(at + 1, at + 5).map((l) => l.match(/^ {12}([a-z-]+): /)?.[1] ?? l), ['owner-gate', 'requirement-conflict', 'authorization', 'missing-information'])
    t.ok('and says the id is Q1, Q2, … by position',disposition.includes('        - id (required): string, matching ^Q[0-9]+$ — Q1, Q2, … in the order the questions are listed'), disposition)
  }

  t.section('10. an owner question id is numbered by position; a category outside the enum is still repaired with the allowed values')
  {
    // A faithful fixture of d250 run d789bb76's outputs/006.json (investigator, triageDisposition):
    // complete and useful, rejected after repair for "id":"close-or-dedupe","category":"scope".
    const d789bb76 = {
      disposition: 'needs-information',
      reasoning: 'The reported assistant personality error is the one an earlier open issue already tracks.',
      response: 'This looks like the same defect as the earlier report; the owner should decide whether to close it or merge the two.',
      issues: [],
      windowDecision: 'keep',
      size: 'minor',
      sizeReason: 'Closing or merging a duplicate is a single decision.',
      affectedModules: [],
      autonomy: {
        verdict: 'needs-owner-input',
        reason: 'Whether to close this report as a duplicate or merge it is the owner\'s intent.',
        questions: [{ id: 'close-or-dedupe', question: 'Close this report as a duplicate of the earlier one, or keep both?', category: 'scope', recommendation: 'Close it as a duplicate; the earlier issue carries the evidence.' }]
      }
    }
    const asWritten = await extractOutput('Done.' + NL + fence(JSON.stringify(d789bb76)), 'triageDisposition', { root })
    t.eq('as written it is still a contract violation', asWritten.classification, 'contract-violation')
    t.ok('for the category alone, the id no longer counts', !/\/id /.test(asWritten.error ?? '') && /\/autonomy\/questions\/0\/category must be equal to one of the allowed values/.test(asWritten.error ?? ''), asWritten.error)
    t.ok('and the repair names the allowed values', asWritten.error?.includes('("owner-gate", "requirement-conflict", "authorization", "missing-information")'), asWritten.error)

    const repaired = { ...d789bb76, autonomy: { ...d789bb76.autonomy, questions: [{ ...d789bb76.autonomy.questions[0], category: 'owner-gate' }, { question: 'Tell the reporter?', category: 'missing-information', recommendation: 'Yes.' }] } }
    const r = await extractOutput(fence(JSON.stringify(repaired)), 'triageDisposition', { root })
    t.eq('with an allowed category it is a valid triage disposition', r.valid, true, r.error)
    t.eq('its questions are numbered Q1, Q2 by position', r.output?.autonomy.questions.map((q) => q.id), ['Q1', 'Q2'])
    t.eq('nothing else in a question changed', r.output?.autonomy.questions[0].question, d789bb76.autonomy.questions[0].question)
    t.eq('the ids as written are kept in the diagnostics', r.diagnostics.questionIds, [['close-or-dedupe', null]])

    const conforming = { ...repaired, autonomy: { ...repaired.autonomy, questions: [{ ...repaired.autonomy.questions[0], id: 'Q2' }, { ...repaired.autonomy.questions[1], id: 'Q5' }] } }
    const kept = await extractOutput(fence(JSON.stringify(conforming)), 'triageDisposition', { root })
    t.eq('conforming ids are left as they are', kept.output?.autonomy.questions.map((q) => q.id), ['Q2', 'Q5'])
    t.eq('and nothing is recorded as numbered', kept.diagnostics.questionIds, undefined)

    const missing = { ...repaired, autonomy: { ...repaired.autonomy, questions: [{ id: 'x', question: 'q', category: 'owner-gate' }] } }
    const m = await extractOutput(fence(JSON.stringify(missing)), 'triageDisposition', { root })
    t.ok('a missing recommendation stays a contract violation', m.valid === false && /must have required property 'recommendation'/.test(m.error ?? ''), m.error)
  }
}
