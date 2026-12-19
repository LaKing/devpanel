import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createHandoffRecorder, readHandoff } from '../server/handoffs.mjs'
import { runControlRoutes } from '../server/index/run-control-routes.mjs'
import { buildReadyQueue, freedSince, queueObservation, rememberStart } from '../server/ready-queue.mjs'
import { createRecommendedStarts } from '../server/recommended-starts.mjs'

export const name = 'an issue with several possible starts — what is offered, what is news and what its waiting is called, read together'

/*
 * One reading as the panel takes it: the facts of each start (recommended-starts.mjs), the queue, the recorder. Only the
 * configuration, the models on hold and the issue's folder are the test's. A playbook seats the model of its own name, so
 * holding that model blocks that start and no other.
 */
const LEGACY = JSON.parse(await fs.readFile(new URL('./fixtures/legacy-auto-start.json', import.meta.url), 'utf8'))
const REFUSED = LEGACY.temporary['supervisor concurrency']
const T0 = Date.parse('2026-01-10T00:00:00.000Z'), TRIAGE = '2026-01-09T00-00-00-000Z-triage'
const iso = (ms) => new Date(ms).toISOString()
const WRITES = { phases: [{ step: { recordsRevision: true } }] }, READS = { phases: [{ step: {} }] }
const CONFIG = { playbooks: new Map([['prompt', 'w'], ['refactoring', 'w'], ['analysis', 'r']].map(([id, strategy]) => [id, { id, strategy }])), strategies: new Map([['w', WRITES], ['r', READS]]) }
const other = { participants: { worker: { model: 'other' } } }
const LIMITS = { maxRuns: 10, maxConcurrent: 3, maxStartsPerIssue: 3 }

export default async function (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-alternatives-'))
  let count = 0
  /**
   * One triaged issue of a project of its own. `automatic`: its automatic start was refused for something temporary; false:
   * switched off; null: never set. `asked` as a string is a refusal as older versions kept it: its time.
   */
  async function world ({ automatic = true, asked = null, operator = null } = {}) {
    const project = `p${++count}`, issuesDir = path.join(root, 'issues'), dir = path.join(issuesDir, project, 'a', 'runs', TRIAGE)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'resolved-playbook.json'), JSON.stringify({ runOptions: automatic === null ? {} : { autoStart: automatic } }))
    if (automatic) await fs.writeFile(path.join(dir, 'auto-start.json'), JSON.stringify({ ...REFUSED, triageRunId: TRIAGE }))
    const w = { now: T0, holds: new Set(), row: { id: 'a', name: 'a', status: 'open', openedAt: iso(T0 - 9e7), path: path.join(issuesDir, project, 'a'), latestRun: { runId: TRIAGE, status: 'completed', live: false, playbook: 'triage', startedAt: iso(T0 - 8e7) },
      sizing: { runId: TRIAGE, at: iso(T0 - 7e7), recommendedPlaybook: 'prompt', autonomy: { verdict: 'autonomous' } } } }
    const refused = typeof asked === 'string' ? { [`${project}/a`]: asked } : asked ? { [`${project}/a`]: { at: iso(T0 - 1000), coding: asked.playbook !== 'analysis', maxCostUsd: null, ...asked } } : {}
    const open = () => {
      w.recorder = createHandoffRecorder({ issuesDir, now: () => w.now })
      w.facts = createRecommendedStarts({
        resolve: async (playbook, _project, _config, options) => ({ participants: { worker: { model: { id: options?.participants?.worker?.model ?? playbook } } }, budgets: { maxCostUsd: 2 } }),
        availability: { check: async (id) => w.holds.has(id) ? { exhaustedUntil: null } : null },
        operatorRequest: async (p, issue) => await w.recorder.operatorRequest?.({ project: p, issueId: issue.id })
      })
    }
    open()
    w.restart = open
    if (operator) await w.recorder.request({ project, issueId: 'a', by: 'operator', ...operator })
    /** One reading, with the models in `holds` on hold: its queue, the offer, and the bucket the recorder wrote. */
    w.read = async (holds = [], over = {}) => {
      w.now += 1000; w.holds = new Set(holds)
      const issuesByProject = { [project]: [{ ...w.row, ...over.row }] }
      const facts = await w.facts(project, issuesByProject[project], { config: CONFIG, refused })
      const queue = await buildReadyQueue({ issuesByProject, ...facts, refused, reportLevels: over.level ? { [`${project}/a`]: over.level } : {}, moduleConflicts: over.locks ? { [`${project}/a`]: over.locks } : {}, state: { limits: LIMITS, ...over.state?.(project) }, now: w.now })
      await w.recorder.observe({ queue, recommended: facts.recommended, issuesByProject, active: true, working: false, ...over.how })
      const last = (await readHandoff(issuesDir, project, 'a'))?.segments.at(-1), start = queue.next?.refusedStart
      return { queue, offer: start ? [start.playbook, start.runOptions?.participants?.worker?.model ?? null] : null, bucket: last ? [last.primary, ...last.secondary] : null, cause: last?.cause ?? null }
    }
    return w
  }
  /** What a later reading is told, off the baseline as the state file keeps it. */
  const news = (before, after) => freedSince(JSON.parse(JSON.stringify(queueObservation(before.queue))), after.queue)?.freed.map((f) => f.reason) ?? null

  try {
    /*
     * The recommended coding start (`prompt`, refused for something temporary) and a second one, each free or held by its
     * own model. States: the first letter is the recommended start, the second the other; f free, h held.
     */
    t.section('two starts of one issue: offer, wake and bucket')
    const PROMPT = ['prompt', null], IDLE = 'eligible-idle', HELD = 'model-held'
    const matrix = [
      { label: 'another coding playbook', asked: { playbook: 'refactoring' }, model: 'refactoring', offer: { ff: ['refactoring', null], fh: PROMPT, hf: ['refactoring', null], hh: null }, bucket: { ff: [IDLE], fh: [IDLE, HELD], hf: [IDLE, HELD], hh: [HELD] }, quiet: [] },
      { label: 'the same playbook, other participants', asked: { playbook: 'prompt', runOptions: other }, model: 'other', offer: { ff: ['prompt', 'other'], fh: PROMPT, hf: ['prompt', 'other'], hh: null }, bucket: { ff: [IDLE], fh: [IDLE, HELD], hf: [IDLE, HELD], hh: [HELD] }, quiet: [] },
      // A read-only start never stands for the coding one, nor is it news beside a coding start on offer.
      { label: 'a read-only playbook', asked: { playbook: 'analysis' }, model: 'analysis', offer: { ff: PROMPT, fh: PROMPT, hf: ['analysis', null], hh: null }, bucket: { ff: [IDLE], fh: [IDLE], hf: [HELD], hh: [HELD] }, quiet: ['fh>ff'] },
      { label: 'a read-only playbook, other participants', asked: { playbook: 'analysis', runOptions: other }, model: 'other', offer: { ff: PROMPT, fh: PROMPT, hf: ['analysis', 'other'], hh: null }, bucket: { ff: [IDLE], fh: [IDLE], hf: [HELD], hh: [HELD] }, quiet: ['fh>ff'] },
      // What a person asked for is measured, and never offered or news.
      { label: 'a person\'s request', operator: { playbook: 'prompt', runOptions: other }, model: 'other', offer: { ff: PROMPT, fh: PROMPT, hf: null, hh: null }, bucket: { ff: [IDLE], fh: [IDLE, HELD], hf: [HELD], hh: [HELD] }, quiet: ['fh>ff', 'hh>hf'] },
      { label: 'a person\'s request, the automatic start switched off', automatic: false, operator: { playbook: 'prompt', runOptions: other }, model: 'other', offer: { ff: null, fh: null, hf: null, hh: null },
        bucket: { ff: ['decisions'], fh: [HELD, 'start-refused'], hf: ['decisions', HELD], hh: [HELD, 'start-refused'] }, quiet: ['hh>hf', 'hh>fh', 'hh>ff', 'fh>ff', 'hf>ff'] }
    ]
    for (const { label, model, offer, bucket, quiet, ...how } of matrix) {
      const w = await world(how), seen = {}
      const holds = { ff: [], fh: [model], hf: ['prompt'], hh: ['prompt', model] }
      for (const [state, held] of Object.entries(holds)) seen[state] = await w.read(held)
      t.eq(`${label}: offer`, Object.fromEntries(Object.entries(seen).map(([s, r]) => [s, r.offer])), offer)
      t.eq(`${label}: bucket`, Object.fromEntries(Object.entries(seen).map(([s, r]) => [s, r.bucket])), bucket)
      const moves = ['hh>hf', 'hh>fh', 'hh>ff', 'fh>ff', 'hf>ff']
      t.eq(`${label}: wake`, Object.fromEntries(moves.map((m) => { const [from, to] = m.split('>'); return [m, news(seen[from], seen[to])] })), Object.fromEntries(moves.map((m) => [m, quiet.includes(m) ? null : ['model-available']])))
      t.eq(`${label}: the same reading again, or one start held again, is no news`, ['hh>hh', 'hf>hf', 'fh>fh', 'ff>ff', 'ff>fh', 'ff>hf'].filter((m) => { const [from, to] = m.split('>'); return news(seen[from], seen[to]) }), [])
    }

    t.section('a held start beside a free one: each with what holds it, and the reason is the freed one\'s own')
    {
      const w = await world({ asked: { playbook: 'refactoring' } })
      const { queue } = await w.read(['refactoring'])
      t.eq('the other start is shown with its block', queue.next?.otherStarts, [{ playbook: 'refactoring', blockedBy: ['model-held'] }])
      const both = await w.read(['refactoring', 'prompt'])
      t.eq('both held: the row says what holds the one asked for last, the other is beside it', [both.queue.rows[0].blockedBy.map((b) => b.playbook), both.queue.rows[0].otherStarts], [['refactoring'], [{ playbook: 'prompt', blockedBy: ['model-held'] }]])
    }

    t.section('every block whose end only the queue can see is told once')
    {
      const run = { runId: '2026-01-09T12-00-00-000Z-other', status: 'running', live: true, playbook: 'analysis', startedAt: iso(T0 - 5e7) }
      const cases = [
        ['report-trust, nothing allowed', { level: 'none' }, 'trust-raised'],
        ['report-trust, assess only', { level: 'assess' }, 'trust-raised'],
        ['owner-input', { row: { latestRun: { runId: TRIAGE, status: 'completed', live: false, startedAt: iso(T0 - 8e7), ownerInput: { answered: false } } } }, 'owner-answered'],
        ['unreadable-run', { row: { unreadableNewerRuns: ['x'] } }, 'run-record-settled'],
        ['launch-unresolved', { state: (p) => ({ launches: [{ project: p, issueId: 'a', status: 'uncertain' }] }) }, 'launch-reconciled'],
        ['failed-launch', { state: (p) => ({ failedLaunches: { [JSON.stringify([p, 'a', 'prompt'])]: { reason: 'x' } } }) }, 'launch-retry-authorized'],
        ['module-lock', { locks: [{ module: 'm', runId: 'r' }] }, 'module-lock-released'],
        // Raised only by Start, whose first prompt carries the queue.
        ['start-limit', { state: (p) => ({ startsByIssue: { [`${p}/a`]: 3 } }) }, null]
      ]
      for (const [label, over, reason] of cases) {
        const w = await world(), held = await w.read([], over), free = await w.read(), again = await w.read()
        t.eq(label, [news(held, free), news(free, again)], [reason && [reason], null])
      }
      const w = await world({ automatic: false, asked: { playbook: 'prompt' } })
      const held = await w.read([], { row: { latestRun: run } }), free = await w.read([], { row: { latestRun: { ...run, status: 'completed', live: false } } })
      t.eq('own-run: the issue\'s own run held a start asked for meanwhile', [held.queue.next, news(held, free)], [null, ['run-ended']])
      const fresh = await world(), plain = { row: { latestRun: null, sizing: null } }
      t.eq('a report no triage has seen yet, too', news(await fresh.read([], { ...plain, level: 'none' }), await fresh.read([], plain)), ['trust-raised'])
    }

    t.section('a refusal kept with its time only: a generic offer, and time nobody can name')
    {
      const at = iso(T0 - 1000), UNNAMED = 'refused-start-unidentified', GENERIC = { at }
      const says = (r) => [r.queue.next?.refusedStart ?? null, r.cause, r.bucket]
      for (const [label, automatic] of [['the automatic start never set', null], ['switched off', false]]) {
        const w = await world({ automatic, asked: at })
        const held = await w.read(['prompt']), free = await w.read()
        t.eq(`${label}: offered without a playbook or options, its time unknown`, says(free), [GENERIC, UNNAMED, ['unknown']])
        t.eq(`${label}: the recommendation's model on hold does not hold it, and is kept beside`, says(held), [GENERIC, UNNAMED, ['unknown', 'model-held']])
        t.eq(`${label}: nor is its release news`, news(held, free), null)
        w.restart()
        const after = await w.read()
        t.eq(`${label}: after a restart too, with no second word`, [says(after), news(free, after)], [[GENERIC, UNNAMED, ['unknown']], null])
      }
      const cases = [
        ['a module its triage named', () => ({ locks: [{ module: 'm', runId: 'r' }] }), 'module-lock', 'module-lock', 'module-lock-released'],
        ['trust', () => ({ level: 'none' }), 'report-trust', 'decisions', 'trust-raised'],
        ['a prerequisite', (project) => ({ row: { dependsOn: { issues: [{ project, id: 'a' }] } } }), 'dependency', 'prerequisites', 'dependency-settled'],
        ['every slot taken', () => ({ state: () => ({ limits: { ...LIMITS, maxConcurrent: 0 } }) }), 'concurrency', 'capacity', 'concurrency-freed']
      ]
      for (const [label, over, cause, bucket, reason] of cases) {
        const w = await world({ automatic: null, asked: at }), held = await w.read([], over(`p${count}`))
        w.restart()
        const free = await w.read(), again = await w.read()
        t.eq(`${label}: named, and its end told once`, [says(held), news(held, free), news(free, again)], [[null, cause, [bucket, UNNAMED]], [reason], null])
      }
      const w = await world({ automatic: null, asked: at })
      t.eq('a stopped supervisor is named', says(await w.read([], { how: { active: false } })).slice(1), ['supervisor-not-active', ['decisions']])
      const assess = await w.read([], { level: 'assess' })
      t.eq('an assess-only report: offered with what it may start, the recommendation held by trust', [says(assess), assess.queue.rows[0].allowedPlaybooks?.includes('prompt')], [[GENERIC, UNNAMED, ['unknown', 'report-trust']], false])
    }

    t.section('beside it, what is on record of a coding start counts by itself')
    {
      const at = iso(T0 - 1000), GENERIC = [null, null]
      const says = (r) => [r.offer, r.bucket]
      // Read before and after a restart: both readings, or the one they agree on.
      const steady = async (w, holds) => { const first = says(await w.read(holds)); w.restart(); const second = says(await w.read(holds)); return JSON.stringify(first) === JSON.stringify(second) ? first : { first, second } }
      const automatic = await world({ asked: at })
      t.eq('a refused automatic start', await steady(automatic, []), [PROMPT, [IDLE]])
      t.eq('held by its model, only the unnamed one is on offer', await steady(automatic, ['prompt']), [GENERIC, [HELD]])
      t.eq('and its release is news', news(await automatic.read(['prompt']), await automatic.read()), ['model-available'])
      for (const [how, cause] of [[null, 'automatic-start-not-set'], [false, 'start-refused']]) {
        const w = await world({ automatic: how, asked: at })
        await w.recorder.request({ project: `p${count}`, issueId: 'a', by: 'supervisor', playbook: 'prompt' })
        t.eq(`a recorded request for a coding start (${cause})`, [await steady(w, []), (await w.read()).cause], [[GENERIC, ['decisions']], cause])
        t.eq('held by its model', await steady(w, ['prompt']), [GENERIC, [HELD, cause]])
      }
      const person = await world({ automatic: null, asked: at, operator: { playbook: 'prompt', runOptions: other } })
      t.eq('a person\'s request, as it was asked for', [await steady(person, ['other']), await steady(person, [])], [[GENERIC, [HELD, 'start-refused']], [GENERIC, ['decisions']]])
      const later = await world({ automatic: false, asked: rememberStart(at, { at: iso(T0 - 500), playbook: 'refactoring' }) })
      await later.recorder.request({ project: `p${count}`, issueId: 'a', by: 'supervisor', playbook: 'refactoring' })
      t.eq('a start refused later does not drop it, and is offered first', [await steady(later, []), (await later.read()).queue.next.otherStarts], [[['refactoring', null], [IDLE]], [{ at }]])
      t.eq('held, the unnamed one is on offer and the time is the named one\'s', await steady(later, ['refactoring']), [GENERIC, [HELD]])
    }

    t.section('a person\'s request is measured as it was asked for, until a run or a new triage answers it')
    {
      const w = await world({ automatic: false, operator: { playbook: 'prompt', runOptions: { ...other, rounds: { review: 2 }, budgets: { maxCostUsd: 3 } } } })
      t.eq('held by the model it seats', (await w.read(['other'])).bucket[0], 'model-held')
      const { requests } = await readHandoff(path.join(root, 'issues'), `p${count}`, 'a')
      t.eq('only what decides its admission is kept', requests[0].runOptions, other)
      w.restart()
      t.eq('after a restart too', (await w.read(['other'])).bucket[0], 'model-held')
      const busy = await world({ automatic: false, operator: { playbook: 'prompt', runOptions: other } }), project = `p${count}`
      for (let i = 0; i < 60; i++) await busy.recorder.request({ project, issueId: 'a', by: 'supervisor', playbook: 'prompt' })
      t.eq('sixty later requests of the supervisor do not push it out, and the record stays short', [(await busy.read(['other'])).bucket[0], (await readHandoff(path.join(root, 'issues'), project, 'a')).requests.length], ['model-held', 51])
      t.eq('a prerequisite and a report\'s trust do not stop a person', (await w.read([], { level: 'none', row: { dependsOn: { issues: [{ project: `p${count}`, id: 'a' }] } } })).bucket[0], 'decisions')
      t.eq('a stopped supervisor neither', (await w.read(['other'], { how: { active: false } })).bucket[0], 'model-held')
      const later = { latestRun: { runId: '2026-01-11T00-00-00-000Z-later', status: 'completed', live: false, playbook: 'analysis', startedAt: iso(T0 + 9e6) } }
      t.eq('a later run answered it', (await w.read(['other'], { row: later })).bucket, ['decisions'])
      t.eq('a newer triage starts over', (await w.read(['other'], { row: { sizing: { ...w.row.sizing, at: iso(T0 + 9e6) } } })).bucket, ['planned-deferral'])
      const bad = await world({ automatic: false, operator: { playbook: 'prompt', runOptions: { participants: 'x' } } })
      t.eq('options nobody could start with hold nothing', (await bad.read(['prompt'])).bucket, ['model-held', 'start-refused'])
    }

    t.section('the panel\'s start entrance records the request as it was made, and starts as before')
    {
      const routes = {}, recorded = [], started = []
      const app = new Proxy({}, { get: (_app, verb) => (url, ...handlers) => { routes[`${verb} ${url}`] = handlers.at(-1) } })
      const ctx = { app, route: (handler) => handler, codingPlaybook: async (id) => id === 'prompt', handoffs: { request: async (r) => { recorded.push(r) } }, supervisor: { start: async (s) => { started.push([s.playbookId, s.runOptions]); return {} } } }
      runControlRoutes(new Proxy(ctx, { get: (c, name) => name in c ? c[name] : () => {} }))
      const post = (body) => routes['post /api/projects/:project/issues/:id/runs']({ params: { project: 'p', id: 'a' }, body }, { status: () => ({ json: () => {} }) })
      await post({ playbook: 'prompt', runOptions: other }); await post({ playbook: 'analysis', runOptions: other })
      t.eq('a coding one, with its participants', recorded, [{ project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt', runOptions: other }])
      t.eq('each started once', started, [['prompt', other], ['analysis', other]])
    }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
}
