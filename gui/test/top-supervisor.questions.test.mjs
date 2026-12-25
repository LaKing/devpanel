import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTopSupervisor, releaseAuthorization } from '../server/top-supervisor.mjs'
import { settledBy } from '../server/top-supervisor/questions.mjs'
import { parseSupervisorResponse } from '../server/supervisor-response.mjs'
import { questionWait } from '../server/notifications/waits.mjs'
import { questionDestination } from '../src/notifications.js'

export const name = 'top-level supervisor — a question that no longer needs a person is withdrawn'

const wait = async (test) => { const end = Date.now() + 4000; while (!test()) { if (Date.now() > end) throw Error('Timed out'); await new Promise((r) => setTimeout(r, 10)) } }
const at = (m) => new Date(Date.parse('2026-12-24T10:00:00Z') + m * 60_000).toISOString()
const standing = (over = {}) => ({ archived: false, archivedAt: null, disposition: null, runs: [], ...over })

export default async function (t) {
  t.section('1. what settles a question')
  {
    const q = { id: 'sq', at: at(10), question: 'q', project: 'p', issueId: 'i' }
    t.eq('nothing happened: it stands', settledBy(q, standing()), null)
    t.eq('an issue that could not be read keeps it', settledBy(q, null), null)
    t.ok('archived since', /archived/.test(settledBy(q, standing({ archived: true, archivedAt: at(20) }))))
    t.ok('deleted', /deleted/.test(settledBy(q, { deleted: true })))
    t.ok('decided since', /decided: resolved/.test(settledBy(q, standing({ disposition: { value: 'resolved', at: at(20) } }))))
    t.eq('partially resolved leaves work: it stands', settledBy(q, standing({ disposition: { value: 'partially-resolved', at: at(20) } })), null)
    t.eq('asked about an issue already decided and archived: it stands', settledBy(q, standing({ archived: true, archivedAt: at(6), disposition: { value: 'resolved', at: at(5) } })), null)
    const later = { runId: 'r2', startedAt: at(20), status: 'completed', result: 'delivered' }
    t.eq('a later delivery settles nothing for a question that names no run', settledBy(q, standing({ runs: [later] })), null)
    const about = { ...q, run: { runId: 'r1', status: 'blocked' } }
    t.eq('its run is still blocked: it stands', settledBy(about, standing({ runs: [{ runId: 'r1', status: 'blocked' }] })), null)
    t.ok('its run completed', /r1.*completed/.test(settledBy(about, standing({ runs: [{ runId: 'r1', status: 'completed' }] }))))
    t.ok('a later run delivered', /r2 delivered/.test(settledBy(about, standing({ runs: [{ runId: 'r1', status: 'blocked' }, later] }))))
    t.eq('a later triage delivers nothing', settledBy(about, standing({ runs: [{ ...later, result: 'reported' }] })), null)
    t.eq('an earlier delivery is not news', settledBy(about, standing({ runs: [{ ...later, startedAt: at(1) }] })), null)
  }

  t.section('2. where a withdrawn question is read')
  {
    const q = { id: 'sq', at: at(0), withdrawn: { at: at(5), by: 'devpanel', reason: 'its issue was archived' } }
    t.eq('its wait ended', [questionWait(q).handledAt, questionWait(q).how, questionWait(q).by], [at(5), 'withdrawn', 'devpanel'])
    t.eq('an alert leading to it says why', questionDestination([q], 'sq').state, 'withdrawn')
    const preview = { project: 'p', issueId: 'i', playbook: 'deployment', configHash: 'h', release: { mode: 'production', environment: 'production', releaseId: 'r' } }
    const bound = { previewId: 'v', project: 'p', issueId: 'i', playbook: 'deployment', environment: 'production', mode: 'production', releaseId: 'r', configHash: 'h', usedBy: null }
    t.ok('a withdrawn authorization starts nothing', /withdrawn/.test(releaseAuthorization({ questions: [{ ...q, authorizes: bound }] }, 'v', preview).refused))
    const ok = (action) => { try { parseSupervisorResponse(JSON.stringify({ message: 'm', action })); return true } catch { return false } }
    t.ok('withdraw_question needs the id and a reason', ok({ type: 'withdraw_question', questionId: 'sq', reason: 'r' }) && !ok({ type: 'withdraw_question', questionId: 'sq' }))
  }

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-supervisor-questions-'))
  const invocations = [], emitted = []
  let script = []
  const world = {}
  const models = async () => [{ id: 'test-model', title: 'Test model', harness: 'claude', model: 'wire-model', defaultEffort: 'high', verification: { status: 'verified' } }]
  const adapter = { invoke: async (args) => {
    const prompt = JSON.parse(args.prompt)
    invocations.push(prompt)
    return { session: args.session ?? { id: 's' }, response: JSON.stringify({ message: 'ok', action: script.shift()?.() ?? null }), usage: { costUsd: 0.01 } }
  } }
  const tools = {
    projects: async () => [{ id: 'p' }], playbooks: async () => [], listIssues: async () => [], getIssue: async () => ({ runs: [] }),
    getRun: async () => ({ status: 'blocked' }),
    issueStanding: async (_p, id) => { if (world[id] === 'unreadable') throw Object.assign(new Error('busy'), { status: 503 }); return world[id] ?? standing() }
  }
  const options = { dir, models, adapter, tools, emit: (e) => emitted.push(e), pollMs: 20 }
  let agent = await createTopSupervisor(options)
  try {
    t.section('3. the supervisor asks, sees what is open, and takes one back')
    const act = async (action) => {
      const count = () => invocations.filter((p) => p.event?.type === 'tool-result').length
      const before = count()
      script = [() => action]
      await agent.chat('go on')
      await wait(() => count() > before)
      await wait(() => agent.get().status === 'active')
      return JSON.stringify(invocations.filter((p) => p.event?.type === 'tool-result').at(-1).event)
    }
    await agent.start({ model: 'test-model', projects: ['p'], message: 'Coordinate' })
    await wait(() => agent.get().status === 'active' && invocations.length === 1)
    t.ok('with nothing open the prompt says nothing about it', !('openQuestions' in invocations[0]))
    for (const issueId of ['a', 'b', 'c', 'd']) await act({ type: 'ask_operator', question: `About ${issueId}?`, project: 'p', issueId, ...(issueId === 'b' ? { runId: 'r1' } : {}) })
    t.eq('four are open, and the prompt lists them', [agent.questions().length, invocations.at(-1).openQuestions.map((q) => q.issueId)], [4, ['a', 'b', 'c', 'd']])
    t.eq('the stopped run one names is kept with it', agent.questions()[1].run, { runId: 'r1', status: 'blocked' })
    const [a, b, c, d] = agent.questions().map((q) => q.id)
    await act({ type: 'withdraw_question', questionId: d, reason: 'the host was repaired' })
    t.eq('taken back by the supervisor', [agent.questions().map((q) => q.id), agent.questionRecord(d).withdrawn.by, agent.questionRecord(d).withdrawn.reason], [[a, b, c], 'supervisor', 'the host was repaired'])
    t.ok('once only', /No open question has that id/.test(await act({ type: 'withdraw_question', questionId: d, reason: 'again' })))

    t.section('4. the panel withdraws what events settled, with the supervisor stopped')
    await agent.stop()
    const calls = invocations.length
    world.a = standing({ archived: true, archivedAt: new Date(Date.now() + 1000).toISOString() })
    world.b = standing({ runs: [{ runId: 'r1', status: 'completed' }] })
    world.c = 'unreadable'
    emitted.length = 0
    await agent.recheckQuestions()
    t.eq('only the one whose issue cannot be read is left', agent.questions().map((q) => q.id), [c])
    t.eq('the pages are told of each', emitted.filter((e) => e.type === 'question').map((e) => e.questionId), [a, b])
    t.eq('no model was called', invocations.length, calls)
    t.ok('the chat says why', agent.get().messages.some((m) => /Question withdrawn \(its issue was archived\)/.test(m.text)))
    const late = await agent.answerQuestion(a, { answer: 'yes', actor: 'ana' }).catch((e) => e)
    t.ok('an answer to it is refused, with the reason', late.status === 409 && /archived/.test(late.message))

    t.section('5. an answer given while it is stopped reaches the next activation')
    await agent.answerQuestion(c, { answer: 'do it', actor: 'ana' })
    await agent.start({ model: 'test-model', projects: ['p'], message: 'Continue' })
    await wait(() => invocations.some((p) => p.event?.type === 'operator-answer' && p.event.answer === 'do it'))
    t.ok('as an operator-answer event', true)
    await wait(() => agent.get().status === 'active')
    await act({ type: 'ask_operator', question: 'About e?', project: 'p', issueId: 'e' })

    t.section('6. a question that went stale while the service was down')
    await agent.shutdown()
    world.e = standing({ disposition: { value: 'resolved', at: new Date(Date.now() + 1000).toISOString() } })
    agent = await createTopSupervisor(options)
    await wait(() => agent.questions().length === 0)
    t.ok('is withdrawn at the start, and that is on disk', JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8')).questions.every((q) => q.answer || q.withdrawn))
  } finally {
    await agent.shutdown()
    await fs.rm(dir, { recursive: true, force: true })
  }
}
