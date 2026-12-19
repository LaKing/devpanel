import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createHandoffRecorder, readHandoff } from '../server/handoffs.mjs'
import { createRecommendedStarts } from '../server/recommended-starts.mjs'
import { createTopSupervisor } from '../server/top-supervisor.mjs'

export const name = 'top-level supervisor — a temporarily refused automatic start is offered once what refused it has cleared, on a test clock'

/*
 * The real supervisor, start gate, ready queue and refusal reading over run folders on disk, with a model that takes
 * what it is offered. Time moves only when a test moves it: a poll happens when `h.poll()` fires the poll timer, and
 * nothing here waits on the machine's clock.
 */
const LEGACY = JSON.parse(await fs.readFile(new URL('./fixtures/legacy-auto-start.json', import.meta.url), 'utf8'))
const START = Date.parse('2026-01-10T00:00:00.000Z')
const POLL = 3000
const CONFIG = { playbooks: new Map([['prompt', 'writes'], ['plan-and-implement', 'writes'], ['analysis', 'reads']].map(([id, strategy]) => [id, { id, strategy }])), strategies: new Map([['writes', { phases: [{ step: { recordsRevision: true } }] }], ['reads', { phases: [{ step: {} }] }]]) }
const LIMITS = { maxCalls: 200, maxRuns: 50, maxConcurrent: 1, maxStartsPerIssue: 5 }
const temps = []

function testClock () {
  let now = START
  const timers = new Set()
  return {
    now: () => now,
    setInterval: (fn, ms) => { const timer = { fn, ms, due: now + ms }; timers.add(timer); return timer },
    clearInterval: (timer) => timers.delete(timer),
    /** Move on without firing what came due meanwhile more than once. */
    jump (ms) { now += ms; for (const timer of timers) timer.due = Math.max(timer.due, now) },
    /** Move on, firing what is due in order. */
    advance (ms) {
      const end = now + ms
      for (;;) {
        const [timer] = [...timers].filter((t) => t.due <= end).sort((a, b) => a.due - b.due)
        if (!timer) break
        now = timer.due; timer.due += timer.ms; timer.fn()
      }
      now = end
    }
  }
}

async function setup ({ projects = ['p'], limits = LIMITS, dir = null, rows = null, root = null } = {}) {
  root ??= await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-handoff-'))
  if (!temps.includes(root)) temps.push(root)
  const clock = testClock()
  const h = { root, dir: dir ?? path.join(root, 'supervisor'), clock, rows: rows ?? Object.fromEntries(projects.map((p) => [p, []])), runs: {}, frozen: null, holds: {}, conflicts: {}, levels: {}, script: [], configHash: 'h', prompts: [], starts: [], take: true, startGate: null, onCall: null, last: null }
  const adapter = { invoke: async (args) => {
    const prompt = JSON.parse(args.prompt), { event } = prompt
    h.prompts.push(prompt)
    if (prompt.readyQueue.rows) h.last = prompt.readyQueue
    await h.onCall?.(prompt)
    let action = null
    if (h.script.length && event.type === 'user') action = { type: 'preview', ...h.script.shift() }
    else if (event.result?.previewId) action = { type: 'start_run', project: event.action.project, issueId: event.action.issueId, previewId: event.result.previewId }
    else if (h.take && h.last.next) action = { type: 'preview', project: h.last.next.project, issueId: h.last.next.id, playbook: h.last.next.refusedStart?.playbook ?? 'prompt' }
    return { session: args.session ?? { id: 's' }, response: JSON.stringify({ message: 'ok', action }), usage: { costUsd: 0 } }
  } }
  const read = createRecommendedStarts({
    resolve: async (id, _project, _config, options) => ({ playbook: { id }, participants: { planner: { model: { id: options?.participants?.planner?.model ?? 'm' } } }, budgets: { maxCostUsd: 2 } }),
    operatorRequest: (project, issue) => h.recorder.operatorRequest?.({ project, issueId: issue.id }),
    freezeHolds: async (project) => h.frozen?.projects.includes(project) ? { cycleId: h.frozen.id } : null,
    availability: { check: async (id) => h.holds[id] ?? null }
  })
  h.recorder = createHandoffRecorder({ issuesDir: path.join(root, 'issues'), now: clock.now })
  const tools = {
    projects: async () => projects.map((id) => ({ id })), playbooks: async () => [], listIssues: async (p) => structuredClone(h.rows[p]),
    readyQueueFacts: async (issuesByProject, { refused }) => {
      const recommended = {}, requested = {}
      for (const [p, list] of Object.entries(issuesByProject)) {
        const facts = await read(p, list, { config: CONFIG, refused })
        Object.assign(recommended, facts.recommended); Object.assign(requested, facts.requested)
      }
      return { holders: {}, reportLevels: h.levels, moduleConflicts: h.conflicts, recommended, requested }
    },
    freezeId: () => h.frozen?.id ?? null, handoffs: h.recorder, codingPlaybook: async (id) => CONFIG.playbooks.get(id)?.strategy === 'writes',
    preview: async () => ({ ok: true, configHash: h.configHash, tactic: 'implementation', limits: { budgets: { maxCostUsd: 2 } } }),
    launchState: async (p) => p.configHash === h.configHash ? { key: p.configHash } : { blockedReason: 'Configuration changed since preview; preview again before starting' },
    startAdmission: async (a) => h.admission?.(a) ?? null,
    start: async (p) => {
      h.starts.push(`${p.project}/${p.issueId}`)
      await h.startGate?.(p)
      const runId = `2026-01-10T00-00-${String(h.starts.length).padStart(2, '0')}-000Z-coding`
      h.runs[runId] = { runId, status: 'running', outcome: null, issue: { project: p.project, id: p.issueId }, playbook: { id: p.playbook } }
      const row = h.row(p.project, p.issueId)
      if (row) row.latestRun = { runId, status: 'running', live: true, playbook: p.playbook, startedAt: new Date(clock.now()).toISOString() }
      return { runId, status: 'running' }
    },
    getRun: async (_p, _i, runId) => structuredClone(h.runs[runId]),
    stop: async (r) => { h.runs[r.runId].status = 'cancelled' }
  }
  h.tools = tools
  h.row = (project, id) => h.rows[project].find((i) => i.id === id)
  h.open = async () => { h.agent = await createTopSupervisor({ dir: h.dir, models: async () => [{ id: 'm', title: 'M', model: 'wire', defaultEffort: 'high', verification: { status: 'verified' } }], adapter, tools, pollMs: POLL, clock }) }
  await h.open()
  h.settled = async () => { await h.agent.settled(); await h.recorder.settled() }
  h.begin = async () => { await h.agent.start({ model: 'm', projects, message: 'go', limits }); await h.settled() }
  h.poll = async (n = 1) => { for (let i = 0; i < n; i++) { clock.advance(POLL); await h.settled() } }
  /** A completed autonomous triage on disk, with the record its automatic start left. */
  h.triaged = async (project, id, { record, openedAt = '2026-01-01', autoStart = true, ...over } = {}) => {
    const issuePath = path.join(root, 'issues', project, id), runId = `2026-01-09T00-00-00-000Z-${id}`, runDir = path.join(issuePath, 'runs', runId)
    await fs.mkdir(runDir, { recursive: true })
    await fs.writeFile(path.join(runDir, 'resolved-playbook.json'), JSON.stringify({ tactic: 'triage', runOptions: autoStart === null ? {} : { autoStart } }))
    if (record) await fs.writeFile(path.join(runDir, 'auto-start.json'), JSON.stringify({ ...record, triageRunId: runId }))
    const row = { id, name: id, status: 'open', openedAt, path: issuePath, latestRun: { runId, status: 'completed', live: false, playbook: 'triage', startedAt: '2026-01-09T00:00:00.000Z', endedAt: '2026-01-09T01:00:00.000Z' },
      sizing: { runId, at: '2026-01-09T00:50:00.000Z', recommendedPlaybook: 'plan-and-implement', autonomy: { verdict: 'autonomous' }, affectedModules: [] }, ...over }
    h.rows[project].push(row)
    return row
  }
  /** Another issue's run, through the real gate, holding a slot. */
  h.occupy = async (project, id) => { h.rows[project].push({ id, name: id, status: 'open', openedAt: '2026-01-05', latestRun: null }); return (await h.agent.autoStart({ project, issueId: id, playbook: 'prompt', triageRunId: 't' })).runId }
  h.end = (project, id, runId, status = 'completed') => {
    h.runs[runId].status = status
    Object.assign(h.row(project, id), { latestRun: { runId, status, live: false, playbook: 'prompt' }, disposition: { value: 'resolved' } })
  }
  h.offers = () => h.prompts.map((p) => p.event).filter((e) => e.type === 'capacity-freed' || e.capacityFreed).map((e) => e.capacityFreed ?? e)
  h.close = async () => { await h.agent.stop(); await h.settled(); await h.agent.shutdown() }
  return h
}

const OLD = LEGACY.temporary['supervisor concurrency']
const NEW = { ...OLD, refusal: { ...OLD.refusal, retryable: true } }

export default async function (t) {
  t.section('a handoff only reads start inputs and still passes the normal gate')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    const seen = []
    const handoff = issueId => h.agent.autoStart({ project: 'p', issueId, playbook: 'prompt', triageRunId: 'original' })
    h.tools.preview = async () => { throw Error('unexpected display preview') }
    h.tools.autoStartPreview = async () => ({ ok: false, errors: [{ message: 'invalid recommendation' }] })
    t.ok('failed resolution blocks the start', (await handoff('a').catch(e => e.message)).includes('invalid recommendation'))
    h.tools.autoStartPreview = async () => ({ ok: true, configHash: 'changed', limits: { budgets: { maxCostUsd: 2 } } })
    t.ok('the gate still checks for a changed configuration', (await handoff('b').catch(e => e.message)).includes('Configuration changed'))
    t.eq('no attempts reached the launcher', h.starts, [])
    h.tools.autoStartPreview = async a => {
      seen.push(a)
      return { ok: true, configHash: h.configHash, limits: { budgets: { maxCostUsd: 2 } } }
    }
    let launch
    h.startGate = request => { launch = request }
    await handoff('c')
    t.eq('the gate kept the spending ceiling and verified hash', [launch.maxCostUsd, launch.configHash], [2, h.configHash])
    t.eq('an autonomous start gets no extra options', seen, [{ project: 'p', issueId: 'c', playbook: 'prompt', runOptions: {} }])
    t.eq('the next automatic start must wait for capacity', await handoff('d').then(() => null, e => e.retryable), true)
    t.eq('launched once', h.starts, ['p/c'])
    await h.close()
  }

  t.section('a concurrency refusal written before this existed: one wake when a slot frees, and nothing starts by itself')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    const runId = await h.occupy('p', 'other')
    await h.triaged('p', 'a', { record: OLD })
    await h.poll(2)
    const before = h.prompts.length
    t.eq('nothing offered while every slot is held', h.offers(), [])
    h.end('p', 'other', runId)
    await h.poll(2)
    t.eq('one offer, with the issue', h.offers().map((e) => [e.next.id, e.next.refusedStart.playbook]), [['a', 'plan-and-implement']])
    t.eq('in one call', h.prompts.length - before, 1)
    await h.poll(10)
    t.eq('ten more polls wake nobody', h.prompts.length - before, 1)
    t.eq('and nothing started without start_run', h.starts, ['p/other'])
    await h.close()
  }

  t.section('the supervisor takes the offer: previewed and started once')
  {
    const h = await setup()
    await h.begin()
    const runId = await h.occupy('p', 'other')
    await h.triaged('p', 'a', { record: NEW })
    await h.poll()
    h.end('p', 'other', runId)
    await h.poll(12)
    t.eq('started once, through start_run', h.starts, ['p/other', 'p/a'])
    const { segments, requests } = await readHandoff(path.join(h.root, 'issues'), 'p', 'a')
    t.eq('what it waited for is on record: capacity, then eligible until it started', [...new Set(segments.map((s) => s.primary))], ['capacity', 'eligible-idle'])
    t.eq('up to the moment its run started', new Date(segments.at(-1).to).toISOString(), h.row('p', 'a').latestRun.startedAt)
    t.eq('with who asked for the start', requests.map((r) => [r.by, r.playbook]), [['supervisor', 'plan-and-implement']])
    await h.close()
  }

  t.section('a refusal whose reason is gone before any reading saw it is news once')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    await h.triaged('p', 'a', { record: NEW })
    await h.poll(11)
    t.eq('offered once', h.offers().map((e) => e.freed), [[{ project: 'p', reason: 'refusal-cleared' }]])
    await h.close()
  }

  t.section('full verification: the thaw is noticed at the next poll; a project outside the cycle goes on meanwhile')
  {
    const h = await setup({ projects: ['p', 'q'] })
    await h.begin()
    h.frozen = { id: 'cycle', projects: ['p'] }
    const runId = await h.occupy('q', 'other')
    await h.triaged('p', 'frozen', { record: NEW, openedAt: '2026-01-01' })
    await h.triaged('q', 'free', { record: NEW, openedAt: '2026-01-02' })
    await h.poll(2)
    h.end('q', 'other', runId)
    await h.poll(3)
    t.eq('during the cycle only the unfrozen project\'s issue starts, though it is newer', h.starts, ['q/other', 'q/free'])
    h.end('q', 'free', h.row('q', 'free').latestRun.runId)
    await h.poll(3)
    t.eq('the frozen one is not tried', h.starts.length, 2)
    t.eq('and says what holds it', h.last.rows.find((r) => r.id === 'frozen').blockedBy.map((b) => [b.kind, b.cycleId]), [['verification-gate', 'cycle']])
    h.frozen = null
    const offers = h.offers().length
    await h.poll()
    t.eq('thawed: offered at the next poll', h.offers().slice(offers).map((e) => e.freed[0].reason), ['verification-ended'])
    t.eq('and started', h.starts.at(-1), 'p/frozen')
    await h.close()
  }

  t.section('simultaneous releases: one wake, then the next issue in the same chain, oldest first')
  {
    const h = await setup({ limits: { ...LIMITS, maxConcurrent: 2 } })
    await h.begin()
    h.frozen = { id: 'cycle', projects: ['p'] }
    const runs = [await h.occupy('p', 'x'), await h.occupy('p', 'y')]
    await h.triaged('p', 'younger', { record: NEW, openedAt: '2026-01-02' })
    await h.triaged('p', 'older', { record: NEW, openedAt: '2026-01-01' })
    await h.poll(2)
    const before = h.offers().length
    h.frozen = null; h.end('p', 'x', runs[0]); h.end('p', 'y', runs[1])
    await h.poll(12)
    t.eq('both start, the oldest first', h.starts.slice(2), ['p/older', 'p/younger'])
    t.eq('for one offer', h.offers().length - before, 1)
    await h.close()
  }

  t.section('reservations: a start in flight holds the last slot; its refusal gives one offer')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    await h.triaged('p', 'a', { record: NEW })
    let refuse
    h.startGate = () => new Promise((_resolve, reject) => { refuse = () => reject(Object.assign(new Error('busy'), { status: 409, started: false, retryable: true })) })
    const started = h.agent.autoStart({ project: 'p', issueId: 'b', playbook: 'prompt', triageRunId: 't' }).catch((e) => e.message)
    while (!refuse) await new Promise((resolve) => setImmediate(resolve))
    await h.poll()
    t.eq('reserved: nothing to offer', h.offers(), [])
    refuse()
    t.eq('the start was refused', await started, 'busy')
    await h.poll(11)
    t.eq('its slot is offered once', h.offers().map((e) => e.next.id), ['a'])
    await h.close()
  }

  t.section('cancellation: a cancelled run frees its slot; what a person settled or restarted is no longer offered')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    const runId = await h.occupy('p', 'x')
    await h.triaged('p', 'settled', { record: NEW, openedAt: '2026-01-01' })
    await h.triaged('p', 'restarted', { record: NEW, openedAt: '2026-01-02' })
    await h.triaged('p', 'left', { record: NEW, openedAt: '2026-01-03' })
    await h.poll()
    h.row('p', 'settled').disposition = { value: 'declined' }
    h.row('p', 'restarted').latestRun = { runId: '2026-01-10T00-00-00-000Z-person', status: 'failed', live: false, playbook: 'plan-and-implement', startedAt: '2026-01-10T00:00:01.000Z' }
    h.end('p', 'x', runId, 'cancelled')
    await h.poll(12)
    t.eq('one offer, of the one still waiting', h.offers().map((e) => e.next.id), ['left'])
    await h.close()
  }

  t.section('restarts: before the offer, after the reservation, after the run exists')
  {
    const h = await setup()
    await h.triaged('p', 'a', { record: OLD })
    await h.agent.shutdown()
    await h.open()
    await h.poll(3)
    t.eq('a stopped supervisor starts nothing', h.starts, [])
    await h.begin()
    t.eq('the refusal is on disk, so the first prompt offers it and it starts once', [h.prompts[0].readyQueue.next.id, h.starts], ['a', ['p/a']])
    await h.agent.shutdown()
    await h.open()
    await h.begin(); await h.poll(5)
    t.eq('after a restart with its run on record nothing starts it again', h.starts, ['p/a'])
    await h.close()

    const g = await setup()
    await g.triaged('p', 'a', { record: NEW })
    await g.agent.shutdown()
    const file = path.join(g.dir, 'state.json')
    await fs.mkdir(g.dir, { recursive: true })
    const state = JSON.parse(await fs.readFile(file, 'utf8').catch(() => '{"status":"stopped","session":null,"model":null,"queue":[],"ownedRuns":[],"previews":{},"calls":0,"starts":0,"startsByIssue":{},"failedLaunches":{},"startBudgetVersion":2}'))
    await fs.writeFile(file, JSON.stringify({ ...state, launches: [{ id: 'l', project: 'p', issueId: 'a', playbook: 'prompt', status: 'reserved' }] }))
    await g.open()
    await g.begin(); await g.poll(5)
    t.eq('cut off between reservation and run: held for a person, never started a second time', [g.starts, g.last.rows[0].blockedBy.map((b) => b.kind)], [[], ['launch-unresolved']])
    await g.close()
  }

  t.section('a prerequisite settles: one offer')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    h.rows.p.push({ id: 'first', name: 'first', status: 'open', openedAt: '2026-01-01', latestRun: { runId: 'r', status: 'failed', live: false } })
    await h.triaged('p', 'second', { record: { ...NEW, refusal: { by: 'start-admission', code: 'dependencies', message: 'second waits for first', retryable: true } }, dependsOn: { issues: [{ project: 'p', id: 'first' }] } })
    await h.poll(2)
    t.eq('not before', h.offers(), [])
    h.row('p', 'first').disposition = { value: 'resolved' }
    await h.poll(11)
    t.eq('once after', h.offers().map((e) => [e.next.id, e.freed[0].reason]), [['second', 'dependency-settled']])
    await h.close()
  }

  t.section('a start the supervisor itself was refused for a prerequisite is offered when that settles')
  {
    const h = await setup()
    h.take = false
    const row = await h.triaged('p', 'second', { autoStart: false })
    h.admission = () => row.dependsOn ? { code: 'dependencies', message: 'second waits for first' } : null
    h.onCall = async ({ event }) => { if (event.type === 'user') h.last = { next: { project: 'p', id: 'second' } } }
    h.take = true
    row.dependsOn = { issues: [{ project: 'p', id: 'first' }] }
    h.rows.p.push({ id: 'first', name: 'first', status: 'open', openedAt: '2026-01-01', latestRun: { runId: 'r', status: 'failed', live: false } })
    await h.begin()
    t.eq('refused, and asked for', [h.starts, Object.keys(h.agent.get().capacityRefused ?? {})], [[], ['p/second']])
    row.dependsOn = null
    await h.poll(3)
    t.eq('started once it can be', h.starts, ['p/second'])
    await h.close()
  }

  t.section('a refused start outlives its activation as an offer, and starts nothing by itself')
  {
    const h = await setup()
    const row = await h.triaged('p', 'second', { autoStart: false })
    const settled = await h.triaged('p', 'settled', { autoStart: false, openedAt: '2026-01-02' })
    h.rows.p.push({ id: 'first', name: 'first', status: 'open', openedAt: '2026-01-01', latestRun: { runId: 'r', status: 'failed', live: false } })
    const waits = { issues: [{ project: 'p', id: 'first' }] }
    h.admission = (a) => h.row('p', a.issueId).dependsOn ? { code: 'dependencies', message: 'waits for first' } : null
    for (const id of ['second', 'settled']) {
      h.row('p', id).dependsOn = waits
      h.onCall = async ({ event }) => { if (event.type === 'user') h.last = { next: { project: 'p', id, refusedStart: { playbook: 'plan-and-implement' } } } }
      if (id === 'second') await h.begin()
      else { await h.agent.chat('this one too'); await h.settled() }
    }
    h.onCall = null; h.take = false
    const kept = () => h.agent.get().capacityRefused ?? {}
    t.eq('both refused, with the playbook', Object.entries(kept()).map(([key, r]) => [key, r.playbook]), [['p/second', 'plan-and-implement'], ['p/settled', 'plan-and-implement']])
    await h.agent.stop(); await h.settled()
    settled.disposition = { value: 'declined' }; row.dependsOn = null
    const before = h.prompts.length
    await h.begin()
    t.eq('the next activation offers it at once, as that playbook, and drops what a person settled', [h.prompts[before].readyQueue.next?.id, h.prompts[before].readyQueue.next?.refusedStart.playbook, Object.keys(kept())], ['second', 'plan-and-implement', ['p/second']])
    await h.poll(12)
    t.eq('an offer is all it is: nothing starts', h.starts, [])
    h.holds = { m: { exhaustedUntil: '2026-01-11T00:00:00.000Z' } }
    await h.agent.stop(); await h.settled(); await h.begin()
    t.eq('under the conditions of now', [h.last.next, h.last.rows.find((r) => r.id === 'second').blockedBy?.map((b) => b.kind)], [null, ['model-held']])
    h.holds = {}; h.take = true
    await h.poll(12)
    t.eq('started by the supervisor\'s own preview and start_run, once', h.starts, ['p/second'])
    await h.agent.stop(); await h.settled()
    await h.agent.reset()
    t.eq('a New session starts clean', kept(), {})
    await h.close()
  }

  t.section('a spending window: a start refused at its own cost is not tried again before the window rolls')
  {
    const h = await setup({ limits: { ...LIMITS, maxConcurrent: 5 } })
    await h.agent.shutdown()
    const room = { starts: 100, usd: 100, unpricedRuns: 100, unpricedCalls: 1000 }
    await fs.writeFile(path.join(h.dir, 'spending-policy.json'), JSON.stringify({ version: 1, enforceAllowances: true, daily: { ...room, usd: 5 }, monthly: room, perWakeCalls: 50, concurrent: 9 }))
    await h.open()
    await h.begin()
    await h.occupy('p', 'x'); await h.occupy('p', 'y')
    h.rows.p.push({ id: 'a', name: 'a', status: 'open', openedAt: '2026-01-01', latestRun: { runId: 'r', status: 'failed', live: false, playbook: 'prompt' } })
    h.onCall = async ({ event }) => { if (event.type === 'user') h.last = { ...h.last, next: { project: 'p', id: 'a' } } }
    await h.agent.chat('start it')
    await h.settled()
    const refusals = () => h.prompts.filter((p) => /Refused by daily\.usd/.test(p.event.result?.error ?? '')).length
    await h.poll(12)
    t.eq('refused once, and said to be held by the window', [refusals(), h.last.rows.find((r) => r.id === 'a').blockedBy.map((b) => b.kind)], [1, ['spending-window']])
    h.clock.jump(24 * 3600_000)
    await h.poll(2)
    t.eq('the next day it is offered and starts', [h.offers().at(-1)?.freed[0].reason, h.starts.at(-1), refusals()], ['spending-window-rolled', 'p/a', 1])
    await h.close()
  }

  t.section('disjoint module sets: an issue that shares no held module is offered while an older one waits')
  {
    const h = await setup({ limits: { ...LIMITS, maxConcurrent: 2 } })
    await h.begin()
    h.conflicts = { 'p/overlapping': [{ module: 'shared', runId: 'r', project: 'p', issueId: 'x' }] }
    await h.triaged('p', 'overlapping', { record: NEW, openedAt: '2026-01-01' })
    await h.triaged('p', 'disjoint', { record: NEW, openedAt: '2026-01-02' })
    await h.poll(3)
    t.eq('only the disjoint one starts', h.starts, ['p/disjoint'])
    h.conflicts = {}
    await h.poll(12)
    t.eq('the lock\'s release is found by the idle reading, within 30 s', h.starts, ['p/disjoint', 'p/overlapping'])
    await h.close()
  }

  t.section('a model on hold: offered once the hold is gone')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    h.holds = { m: { exhaustedUntil: '2026-01-11T00:00:00.000Z' } }
    await h.triaged('p', 'a', { record: NEW })
    await h.poll(2)
    t.eq('held, not offered', h.offers(), [])
    h.holds = {}
    await h.poll(11)
    t.eq('offered once', h.offers().map((e) => e.freed[0].reason), ['model-available'])
    await h.close()
  }

  // Both alternatives are refused by the real start_run; the recommended start's automatic start was switched off or refused.
  const asks = async (h, ...requests) => {
    h.startGate = () => { throw Object.assign(new Error('busy'), { status: 409, started: false, retryable: true }) }
    for (const [n, request] of requests.entries()) {
      h.script = [{ project: 'p', issueId: 'a', ...request }]
      if (n) { await h.agent.chat('and this'); await h.settled() } else await h.begin()
    }
    h.startGate = null
  }
  const IDLE_READING = 11
  const other = { participants: { planner: { model: 'other' } } }

  t.section('five configurations refused: the oldest is told, offered and measured when it frees; only the display is short')
  {
    const h = await setup({ limits: { ...LIMITS, maxStartsPerIssue: 20 } })
    h.take = false
    const models = ['m1', 'm2', 'm3', 'm4', 'm5'], seat = (model) => ({ participants: { planner: { model } } })
    const request = (model) => ({ playbook: 'plan-and-implement', runOptions: seat(model) })
    const last = async () => (await readHandoff(path.join(h.root, 'issues'), 'p', 'a')).segments.at(-1)
    const size = () => { const { capacityOffered, capacityRefused } = h.agent.get(); return 1 + ({ ...capacityOffered, ...capacityRefused }['p/a'].earlier?.length ?? 0) }
    const hold = (...free) => { h.holds = Object.fromEntries([...models, 'm'].filter((m) => !free.includes(m)).map((m) => [m, { exhaustedUntil: null }])) }
    hold()
    await h.triaged('p', 'a', { autoStart: false })
    await asks(h, ...models.map(request))
    await h.poll(IDLE_READING)
    t.eq('all five are kept, and nothing is offered', [size(), h.offers().length, (await last()).primary], [5, 0, 'model-held'])
    h.startGate = () => { throw Object.assign(new Error('busy'), { status: 409, started: false, retryable: true }) }
    for (let i = 0; i < 3; i++) { h.script = [{ project: 'p', issueId: 'a', ...request('m5') }]; await h.agent.chat('again'); await h.settled() }
    h.startGate = null
    t.eq('one configuration refused again replaces itself', size(), 5)
    await h.agent.chat('what waits?'); await h.settled()
    const calls = h.prompts.length
    hold('m1')
    await h.poll(IDLE_READING)
    t.eq('the oldest freed: one wake, with its own options', [h.prompts.length - calls, h.offers().map((e) => [e.freed.map((f) => f.reason), e.next.refusedStart.playbook, e.next.refusedStart.runOptions])], [1, [[['model-available'], 'plan-and-implement', seat('m1')]]])
    t.eq('three of the others are shown, and how many are not', [h.offers()[0]?.next.otherStarts.map((s) => s.runOptions.participants.planner.model), h.offers()[0]?.next.otherStartsOmitted], [['m5', 'm4', 'm3'], 1])
    t.eq('and eligible from then on', [(await last()).primary, (await last()).secondary], ['eligible-idle', ['model-held']])
    await h.poll(IDLE_READING * 3)
    t.eq('no second wake on later polls', h.offers().length, 1)
    await h.agent.shutdown(); await h.open(); await h.begin()
    t.eq('after a restart it is in the first prompt', [size(), h.last.next?.refusedStart.runOptions], [5, seat('m1')])
    await h.poll(IDLE_READING)
    t.eq('and wakes nobody again', [h.offers().length, (await last()).primary], [1, 'eligible-idle'])
    await h.close()
  }

  t.section('a state file from before this existed: a refused start kept as a time only')
  {
    const h = await setup()
    h.take = false
    await h.triaged('p', 'a', { autoStart: null })
    h.conflicts = { 'p/a': [{ module: 'shared', runId: 'r', project: 'p', issueId: 'x' }] }
    await h.begin(); await h.agent.shutdown()
    const file = path.join(h.dir, 'state.json'), at = new Date(START).toISOString()
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), capacityRefused: { 'p/a': at } }))
    const last = async () => { const s = (await readHandoff(path.join(h.root, 'issues'), 'p', 'a')).segments.at(-1); return [s.primary, s.cause] }
    await h.open(); await h.begin(); await h.poll(IDLE_READING)
    t.eq('held by a module: named', [h.last.next, await last()], [null, ['module-lock', 'module-lock']])
    h.conflicts = {}
    await h.poll(IDLE_READING)
    t.eq('released: one generic offer, its time unknown', [h.offers().map((e) => [e.freed.map((f) => f.reason), e.next.refusedStart]), await last()], [[[['module-lock-released'], { at }]], ['unknown', 'refused-start-unidentified']])
    await h.agent.shutdown(); await h.open(); await h.begin(); await h.poll(IDLE_READING)
    t.eq('after a restart the same, and no second wake', [h.last.next?.refusedStart, h.offers().length, await last()], [{ at }, 1, ['unknown', 'refused-start-unidentified']])
    await h.close()
  }

  t.section('a coding start freed while a read-only one of the same issue is on offer: told once, over polls and a restart')
  {
    const h = await setup({ limits: { ...LIMITS, maxStartsPerIssue: 20 } })
    h.take = false
    h.holds = { m: { exhaustedUntil: null } }
    await h.triaged('p', 'a', { record: NEW })
    await asks(h, { playbook: 'analysis', runOptions: other })
    await h.poll(IDLE_READING)
    t.eq('the read-only one is on offer, as it was asked for', [h.last.next?.refusedStart.playbook, h.last.next?.refusedStart.runOptions], ['analysis', other])
    const before = h.offers().length
    h.holds = {}
    await h.poll(IDLE_READING)
    t.eq('the coding start is news, and the one offered', h.offers().slice(before).map((e) => [e.freed[0].reason, e.next.refusedStart.playbook]), [['model-available', 'plan-and-implement']])
    await h.poll(3 * IDLE_READING)
    t.eq('once, however often it is read', h.offers().length - before, 1)
    const calls = h.prompts.length
    await h.agent.shutdown(); await h.open(); await h.begin(); await h.poll(3 * IDLE_READING)
    t.eq('a restarted panel says it in its first prompt and wakes nobody again', [h.prompts.length - calls, h.prompts[calls].readyQueue.next?.refusedStart.playbook, h.offers().length - before], [1, 'plan-and-implement', 1])
    t.eq('and nothing started', h.starts.length, 1)
    await h.close()
  }

  t.section('the same playbook with other participants is a start of its own')
  {
    const h = await setup({ limits: { ...LIMITS, maxStartsPerIssue: 20 } })
    h.take = false
    h.holds = { other: { exhaustedUntil: null } }
    await h.triaged('p', 'a', { record: NEW })
    await asks(h, { playbook: 'plan-and-implement', runOptions: other })
    await h.poll(IDLE_READING)
    const cause = async () => { const s = (await readHandoff(path.join(h.root, 'issues'), 'p', 'a')).segments.at(-1); return [s.primary, s.secondary] }
    t.eq('the default one stays on offer, and its time is idle', [h.last.next?.refusedStart.playbook, h.last.next?.refusedStart.runOptions, await cause()], ['plan-and-implement', undefined, ['eligible-idle', ['model-held']]])
    const before = h.offers().length
    h.holds = {}
    await h.poll(4 * IDLE_READING)
    t.eq('the other one freed: told once', h.offers().slice(before).map((e) => [e.freed[0].reason, e.next.refusedStart.runOptions]), [['model-available', other]])
    await h.agent.shutdown(); await h.open(); await h.begin(); await h.poll(3 * IDLE_READING)
    t.eq('nor again after a restart', h.offers().length - before, 1)
    await h.close()
  }

  t.section('a second refused start does not forget the first')
  {
    const h = await setup({ limits: { ...LIMITS, maxStartsPerIssue: 20 } })
    h.take = false
    h.holds = { m: { exhaustedUntil: null } }
    await h.triaged('p', 'a', { autoStart: false })
    await asks(h, { playbook: 'prompt' }, { playbook: 'analysis', runOptions: other })
    await h.poll(IDLE_READING)
    const before = h.offers().length
    h.holds = {}
    await h.poll(4 * IDLE_READING)
    t.eq('the coding one is told when it can go', h.offers().slice(before).map((e) => e.next.refusedStart.playbook), ['prompt'])
    h.script = []; h.take = true
    await h.agent.chat('take it'); await h.settled()
    t.eq('started, both are answered', [h.starts.length, h.agent.get().capacityRefused, h.agent.get().capacityOffered], [3, {}, {}])
    await h.close()
  }

  t.section('a reporter trusted further: one wake')
  {
    const h = await setup()
    h.take = false
    h.levels = { 'p/a': 'none' }
    await h.begin()
    await h.triaged('p', 'a', { record: NEW })
    await h.poll(IDLE_READING)
    h.levels = {}
    await h.poll(4 * IDLE_READING)
    t.eq('told once', h.offers().map((e) => e.freed.map((f) => f.reason)), [['trust-raised']])
    await h.close()
  }

  t.section('a person\'s refused request is measured, and never offered to the supervisor')
  {
    const h = await setup()
    await h.triaged('p', 'a', { autoStart: false })
    await h.begin()
    h.holds = { other: { exhaustedUntil: null } }
    await h.recorder.request({ project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt', runOptions: other })
    const last = async () => (await readHandoff(path.join(h.root, 'issues'), 'p', 'a')).segments.at(-1).cause
    await h.poll(IDLE_READING)
    t.eq('held by the model it seats', await last(), 'model-held')
    h.holds = {}
    await h.poll(2 * IDLE_READING)
    t.eq('freed: a person asks again, nobody is woken and nothing starts', [await last(), h.offers(), h.starts, h.last.next], ['start-refused', [], [], null])
    await h.close()
  }

  t.section('a stale preview is refused, previewed again and started once')
  {
    const h = await setup()
    await h.begin()
    await h.triaged('p', 'a', { record: NEW })
    h.onCall = async ({ event }) => { if (event.result?.previewId && h.configHash === 'h') h.configHash = 'edited' }
    await h.poll(3)
    t.ok('the first start was refused as changed', h.prompts.some((p) => /Configuration changed since preview/.test(p.event.result?.error ?? '')))
    t.eq('the second started it', h.starts, ['p/a'])
    await h.close()
  }

  t.section('AC8: a declined offer stays next, ahead of newer issues, until it starts')
  {
    const h = await setup()
    h.take = false
    await h.begin()
    await h.triaged('p', 'old', { record: NEW, openedAt: '2026-01-01' })
    await h.poll(2)
    const since = h.last.next.eligibleSince
    h.rows.p.push({ id: 'new', name: 'new', status: 'open', openedAt: '2026-01-09', latestRun: null })
    await h.poll(2)
    t.eq('still next, with since when it could start', [h.last.next.id, h.last.next.eligibleSince === since, Boolean(since)], ['old', true, true])
    await h.close()
  }

  t.section('the waiting is recorded during a long model call and while the supervisor is stopped')
  {
    const h = await setup()
    h.take = false
    await h.triaged('p', 'a', { record: NEW })
    const read = async () => (await readHandoff(path.join(h.root, 'issues'), 'p', 'a')).segments
    const tick = async () => { h.clock.advance(30_000); await h.agent.watched(); await h.recorder.settled() }
    await tick()
    t.eq('stopped: a decision of a person', (await read()).at(-1).cause, 'supervisor-not-active')
    let release
    h.onCall = () => new Promise((resolve) => { release = resolve })
    await h.agent.start({ model: 'm', projects: ['p'], message: 'go', limits: LIMITS })
    while (!release) await new Promise((resolve) => setImmediate(resolve))
    await tick(); await tick()
    t.eq('during a call: eligible, the model is busy', (await read()).at(-1).cause, 'model-turn-running')
    h.onCall = null; release()
    await h.settled()
    await h.close()
  }

  for (const dir of temps) await fs.rm(dir, { recursive: true, force: true })
}
