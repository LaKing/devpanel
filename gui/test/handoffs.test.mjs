import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { readAutoStart, readRefusal } from '../server/auto-start.mjs'
import { BUCKETS, createHandoffRecorder, handoffFile, handoffState, partitionHandoff, readHandoff } from '../server/handoffs.mjs'
import { removeHandoff } from '../server/handoff-files.mjs'
import { collectHandoffs, issueHandoff, percentile } from '../server/handoffs/report.mjs'
import { createRecommendedStarts, frozenWritesCode } from '../server/recommended-starts.mjs'
import { initRun } from '../server/runtime/store.mjs'
import { buildReadyQueue, startId } from '../server/ready-queue.mjs'

export const name = 'handoffs — what an issue waits for between its triage and its first coding run, each instant counted once'

const MIN = 60_000
const T0 = Date.parse('2026-01-10T00:00:00.000Z')
const at = (minutes) => new Date(T0 + minutes * MIN).toISOString()
const LIMITS = { maxRuns: 10, maxConcurrent: 2, maxStartsPerIssue: 3 }
const TEMPORARY = { state: 'temporary', at: at(0) }
const fact = (over = {}) => ({ waiting: true, triageRunId: 'triage', triagedAt: at(-1), playbook: 'prompt', verdict: 'autonomous', autoStart: true, refusal: TEMPORARY, gate: null, held: [], ...over })
const issue = (over = {}) => ({ id: 'a', name: 'a', status: 'open', openedAt: at(-60), latestRun: { runId: 'triage', status: 'completed', live: false, playbook: 'triage' }, ...over })
const FULL = { limits: LIMITS, launches: [1, 2].map((n) => ({ project: 'x', issueId: `i${n}`, status: 'started', runStatus: 'running' })) }

async function readingOf ({ row = {}, f = {}, state = { limits: LIMITS }, ...over } = {}) {
  const recommended = { 'p/a': fact(f) }, issuesByProject = { p: [issue(row)] }
  return { recommended, issuesByProject, queue: await buildReadyQueue({ issuesByProject, recommended, state, now: T0, ...over }) }
}

async function stateOf (args = {}, how = {}) {
  const { queue, recommended } = await readingOf(args)
  const outside = !queue.rows.length, row = (outside ? queue.outsideRows : queue.rows)[0]
  return handoffState({ row, starts: queue.attribution['p/a'], because: queue.because, fact: recommended['p/a'], outside, ...how })
}

export default async function (t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-handoffs-'))
  try {
    t.section('every cause has its bucket')
    const gate = { cycleId: 'c' }, held = [{ model: 'm', role: 'planner' }]
    const lock = { moduleConflicts: { 'p/a': [{ module: 'x', runId: 'r', project: 'p', issueId: 'b' }] } }
    const waits = { dependsOn: { issues: [{ project: 'p', id: 'gone' }] } }
    const cases = [
      ['nothing in the way', {}, {}, 'eligible-idle', 'offered-not-started'],
      ['nothing in the way, the model is busy', {}, { working: true }, 'eligible-idle', 'model-turn-running'],
      ['a full verification', { f: { gate } }, {}, 'verification-gate', 'verification-gate'],
      ['a module lock', lock, {}, 'module-lock', 'module-lock'],
      ['another run holds the checkout', { holders: { p: { issueId: 'b', runId: 'r' } } }, {}, 'capacity', 'checkout-held'],
      ['every slot held', { state: FULL }, {}, 'capacity', 'concurrency'],
      ['a reservation of its own', { state: { limits: LIMITS, launches: [{ project: 'p', issueId: 'a', status: 'reserved' }] } }, {}, 'capacity', 'launch-unresolved'],
      ['a model on hold', { f: { held } }, {}, 'model-held', 'model-held'],
      ['a verdict that asks the owner', { f: { verdict: 'needs-owner-input', refusal: null } }, {}, 'decisions', 'verdict-not-autonomous'],
      ['a report nobody may start from here', { reportLevels: { 'p/a': 'none' } }, {}, 'decisions', 'report-trust'],
      ['an assess-only report, whose coding start only a person can give', { reportLevels: { 'p/a': 'assess' } }, {}, 'decisions', 'report-trust'],
      ['conditions nobody could read', { f: { unavailable: 'x' } }, {}, 'unknown', 'start-unverified'],
      ['a triage whose settings cannot be read', { f: { autoStart: null, autoStartUnread: true, refusal: null } }, {}, 'unknown', 'automatic-start-unread'],
      ['a stopped supervisor', {}, { active: false }, 'decisions', 'supervisor-not-active'],
      ['autoStart never set', { f: { autoStart: null, refusal: null } }, {}, 'decisions', 'automatic-start-not-set'],
      ['a final refusal', { f: { refusal: { state: 'final' } } }, {}, 'decisions', 'automatic-start-refused'],
      ['autoStart switched off', { f: { autoStart: false, refusal: null } }, {}, 'planned-deferral', 'automatic-start-opted-out'],
      ['outside the campaign', { state: { limits: LIMITS, campaign: { projects: ['q'] } } }, {}, 'campaign-scope', 'campaign-scope'],
      ['a refusal nobody recognises', { f: { refusal: { state: 'unrecognised' } } }, {}, 'unknown', 'refusal-unrecognised'],
      ['no outcome on record', { f: { refusal: null } }, {}, 'unknown', 'automatic-start-not-recorded']
    ]
    for (const [label, args, how, primary, cause] of cases) {
      const state = await stateOf(args, how)
      t.eq(label, [state.primary, state.cause], [primary, cause])
    }
    const prerequisite = { id: 'b', name: 'b', status: 'open', latestRun: null }
    const queue = await buildReadyQueue({ issuesByProject: { p: [issue({ dependsOn: { issues: [{ project: 'p', id: 'b' }] } }), prerequisite] }, recommended: { 'p/a': fact() }, state: { limits: LIMITS } })
    t.eq('a prerequisite', handoffState({ row: queue.rows.find((r) => r.id === 'a'), starts: queue.attribution['p/a'], fact: fact() }).primary, 'prerequisites')
    t.ok('a settled prerequisite holds nothing', (await stateOf({ row: waits })).primary === 'eligible-idle')

    t.section('overlaps: one primary cause, the others kept')
    t.eq('the verification gate first', await stateOf({ f: { gate, held }, state: FULL, ...lock }), { primary: 'verification-gate', cause: 'verification-gate', secondary: ['module-lock', 'model-held', 'concurrency'] })
    const busy = { latestRun: { runId: 'z-again', status: 'running', live: true, playbook: 'triage' } }
    t.eq('a gate holds the coding start whatever else runs on the issue', await stateOf({ f: { gate }, row: busy }), { primary: 'verification-gate', cause: 'verification-gate', secondary: ['own-run'] })
    const triageAsked = { refused: { 'p/a': { at: at(1), playbook: 'triage', coding: false } }, requested: { 'p/a': { [startId('triage')]: { coding: false, gate: null, held: [] } } } }
    t.eq('and whatever read-only start was refused and could go now', (await stateOf({ f: { gate }, ...triageAsked })).primary, 'verification-gate')
    t.eq('a read-only start asked for does not authorize the coding one', (await stateOf({ f: { autoStart: null, refusal: null }, ...triageAsked })).cause, 'automatic-start-not-set')
    t.eq('a limit of the supervisor\'s own starts says nothing about an issue outside its campaign', (await stateOf({ state: { ...FULL, campaign: { projects: ['q'] } } })).secondary, [])
    t.eq('nor while it is stopped', (await stateOf({ state: FULL }, { active: false })).secondary, [])
    t.eq('work a scheduler never offered is eligible idle all the same', await stateOf({}, { offered: false }), { primary: 'eligible-idle', cause: 'not-offered', secondary: [] })

    t.section('the division is exact, and what nobody observed is unknown')
    const seg = (from, to, primary, cause = primary, secondary = []) => ({ from: T0 + from, to: T0 + to, primary, cause, secondary })
    const part = partitionHandoff({ from: T0, to: T0 + 100, segments: [seg(10, 30, 'capacity', 'concurrency', ['model-held']), seg(20, 50, 'eligible-idle'), seg(60, 500, 'module-lock')] })
    t.eq('each instant once, clipped to the interval', [part.ms.unknown, part.ms.capacity, part.ms['eligible-idle'], part.ms['module-lock']], [20, 20, 20, 40])
    t.eq('the buckets add up to it', Object.values(part.ms).reduce((a, b) => a + b, 0), part.totalMs)
    t.eq('the secondary cause is kept beside, not added', part.secondary, { 'model-held': 20 })
    t.eq('nothing recorded at all is all unknown', partitionHandoff({ from: 0, to: 7, segments: [] }).ms.unknown, 7)

    /** A recorder on a clock of its own, fed one reading a minute from each `steps` entry until the next. */
    const timeline = async (id, steps, end, { requests = {} } = {}) => {
      let now = T0
      await fs.mkdir(path.join(root, id, 'a'), { recursive: true })
      const recorder = createHandoffRecorder({ issuesDir: root, now: () => now })
      const marks = Object.keys(steps).map(Number).sort((a, b) => a - b)
      for (let minute = 0; minute < end; minute++) {
        now = T0 + minute * MIN
        if (requests[minute]) await recorder.request({ project: id, issueId: 'a', by: requests[minute], playbook: 'prompt' })
        const step = steps[marks.filter((m) => m <= minute).at(-1)]
        if (!step) continue
        const { queue, recommended, issuesByProject } = await readingOf(step)
        const rename = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/^p/, id), v]))
        for (const r of [...queue.rows, ...queue.outsideRows]) r.project = id
        queue.attribution = rename(queue.attribution)
        await recorder.observe({ queue, recommended: rename(recommended), issuesByProject: rename(issuesByProject), active: true, working: false })
      }
      now = T0 + end * MIN
      const coding = issue({ latestRun: { runId: 'coding', status: 'running', live: true, playbook: 'prompt', startedAt: at(end) } })
      await recorder.observe({ queue: { rows: [], because: [], canStartNow: true }, issuesByProject: { [id]: [coding] }, active: true, working: false })
      const record = await readHandoff(root, id, 'a')
      const { ms, totalMs } = partitionHandoff({ from: T0, to: T0 + end * MIN, segments: record?.segments ?? [] })
      t.eq(`${id}: the buckets add up to the interval`, [Object.values(ms).reduce((a, b) => a + b, 0), totalMs], [end * MIN, end * MIN])
      return Object.fromEntries(Object.entries(ms).filter(([, v]) => v).map(([b, v]) => [b, v / MIN]))
    }

    t.section('recorded as it happens')
    t.eq('capacity, then eligible until it starts', await timeline('plain', { 0: { state: FULL }, 10: {} }, 15), { capacity: 10, 'eligible-idle': 5 })
    t.eq('nobody looked for ten minutes: unknown, not guessed', await timeline('gap', { 0: { state: FULL }, 5: null, 15: {} }, 20), { capacity: 4, 'eligible-idle': 5, unknown: 11 })
    t.eq('an unrecognised refusal is unknown', await timeline('unrecognised', { 0: { f: { refusal: { state: 'unrecognised' } } } }, 5), { unknown: 5 })

    t.section('an automatic start switched off: planned until somebody asks')
    const off = { autoStart: false, refusal: null }, asked = { refused: { 'p/a': { at: at(5), playbook: 'prompt', coding: true } } }
    t.eq('never asked for', await timeline('deferred', { 0: { f: off } }, 8), { 'planned-deferral': 8 })
    t.eq('asked for and refused as occupied, then free', await timeline('occupied', { 0: { f: off }, 5: { f: off, state: FULL, ...asked }, 9: { f: off, ...asked } }, 12, { requests: { 5: 'supervisor' } }), { capacity: 4, 'planned-deferral': 5, 'eligible-idle': 3 })
    t.eq('asked for and refused for good', await timeline('final', { 0: { f: off } }, 12, { requests: { 5: 'operator' } }), { decisions: 7, 'planned-deferral': 5 })
    t.eq('a request before this triage does not count', (await stateOf({ f: off }, { requested: false })).primary, 'planned-deferral')

    t.section('only what was watched is claimed')
    {
      let now = T0
      const issuesDir = path.join(root, 'restart'), file = handoffFile(issuesDir, 'p', 'a')
      await fs.mkdir(path.join(issuesDir, 'p', 'a'), { recursive: true })
      const reading = await readingOf({ state: FULL })
      const open = () => createHandoffRecorder({ issuesDir, now: () => now })
      const spans = async () => (await readHandoff(issuesDir, 'p', 'a')).segments.map((s) => [(s.from - T0) / 1000, (s.to - T0) / 1000])
      const first = open()
      await first.observe(reading)
      now += MIN; await first.observe(reading)
      const second = open()
      now += 30_000; await second.observe(reading)
      now += MIN; await second.observe(reading)
      t.eq('a restart within the bridged gap: the time between two processes is not covered', await spans(), [[0, 60], [90, 150]])
      now += 30_000
      await second.observe({ queue: { rows: [], because: [], canStartNow: true }, issuesByProject: { p: [issue()] } })
      t.eq('it left for a reason nobody saw: not covered either', await spans(), [[0, 60], [90, 150]])
      now += 30_000; await second.observe(reading)
      t.eq('back again: a new segment', (await spans()).length, 3)
      await fs.rm(path.join(issuesDir, 'p', 'a'), { recursive: true }); await fs.rm(file)
      now += 30_000
      await second.observe({ queue: { rows: [], because: [], canStartNow: true }, issuesByProject: { p: [] } })
      t.ok('deleted while it waited: its record does not come back', await fs.stat(file).then(() => false, () => true))
    }

    t.section('a supervisor reading overlaps permanent deletion')
    {
      const issuesDir = path.join(root, 'deleting')
      const folder = path.join(issuesDir, 'p', 'a')
      const recorder = createHandoffRecorder({ issuesDir })
      const request = { project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt' }
      await fs.mkdir(folder, { recursive: true })
      await recorder.observe(await readingOf({ state: FULL }))
      await recorder.request(request)
      await fs.rmdir(folder)
      await removeHandoff(issuesDir, 'p', 'a', async file => {
        t.eq('no old request during removal', await recorder.operatorRequest(request), null)
        await fs.rm(file)
      })
      await fs.mkdir(folder)
      await recorder.request({ ...request, playbook: 'implementation' })
      const record = await readHandoff(issuesDir, 'p', 'a')
      t.eq('no previous wait or request after reuse', [record.segments, record.requests.map(r => r.playbook)], [[], ['implementation']])
    }

    t.section('a request names an issue that exists, or nothing is written')
    {
      const issuesDir = path.join(root, 'names', 'issues'), lines = []
      await fs.mkdir(path.join(issuesDir, 'p', 'a'), { recursive: true })
      const recorder = createHandoffRecorder({ issuesDir, log: (line) => lines.push(line) })
      for (const [project, issueId] of [['p', '../../../outside'], ['..', 'up'], ['p', '..'], ['p', 'nobody'], ['p', 'a/b'], ['p', ''], ['p', 'a\0b'], ['p', 'x'.repeat(300)]]) await recorder.request({ project, issueId, by: 'operator', playbook: 'prompt' })
      t.eq('nothing anywhere', [(await fs.readdir(path.join(root, 'names'), { recursive: true })).sort(), lines], [['issues', 'issues/p', 'issues/p/a'], []])
      await recorder.request({ project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt' })
      t.eq('an issue that exists is recorded', (await readHandoff(issuesDir, 'p', 'a')).requests.length, 1)
      for (const read of [() => handoffFile(issuesDir, 'p', '../x'), () => handoffFile(issuesDir, '../p', 'x')]) t.ok('reading and removing refuse such a name too', (() => { try { read(); return false } catch { return true } })())
    }

    t.section('what a start needs and cannot be read is said')
    {
      const dir = path.join(root, 'facts'), writes = { phases: [{ step: { recordsRevision: true } }] }
      const config = { playbooks: new Map([['prompt', { id: 'prompt', strategy: 'w' }]]), strategies: new Map([['w', writes]]) }
      const sized = issue({ path: dir, sizing: { runId: 'triage', recommendedPlaybook: 'prompt', autonomy: { verdict: 'autonomous' } } })
      const seat = { participants: { planner: { model: { id: 'm' } } }, budgets: { maxCostUsd: 2 } }
      const boom = async () => { throw new Error('unreadable') }
      const read = async (over, rows = [sized], how = {}) => createRecommendedStarts({ resolve: async () => seat, availability: { check: async () => null }, ...over })('p', rows, { config, ...how })
      const facts = async (over) => { const out = await read(over); return (out.recommended ?? out)['p/a'] }
      t.eq('all read: nothing to say', (await facts({})).unavailable, undefined)
      for (const [label, over] of [['a playbook that does not resolve', { resolve: async () => null }], ['one that throws', { resolve: boom }], ['a model\'s hold', { availability: { check: boom } }], ['the freeze', { freezeHolds: boom }]]) t.ok(label, Boolean((await facts(over)).unavailable))
      t.eq('the triage\'s own snapshot', [(await facts({})).autoStart, (await facts({})).autoStartUnread], [null, true])
      const locks = (await read({}, [sized], { locksUnread: 'x', refused: { 'p/a': { at: at(1), playbook: 'triage' } } }))
      t.eq('module locks: of the start that writes code only', [Boolean(locks.recommended['p/a'].unavailable), Boolean(locks.requested['p/a'][startId('triage')].unavailable)], [true, false])
      const asked = []
      await read({ resolve: async (playbook, _p, _c, runOptions) => { asked.push([playbook, runOptions]); return seat } }, [sized], { refused: { 'p/a': { at: at(1), playbook: 'triage', runOptions: { intent: 'x' } } } })
      t.ok('a refused start is read as it was asked for', asked.some(([playbook, runOptions]) => playbook === 'triage' && runOptions?.intent === 'x'))

      const waitingOf = async (rows) => { const out = await read({}, rows); return Object.keys(out.recommended ?? out) }
      const ran = (over) => [{ ...sized, latestRun: { runId: 'z-later', status: 'failed', live: false, playbook: 'retired', ...over } }]
      await fs.mkdir(path.join(dir, 'runs', 'z-later'), { recursive: true })
      t.eq('a later run of a removed coding playbook ended the waiting', await waitingOf(ran({ writesCode: true })), [])
      await fs.writeFile(path.join(dir, 'runs', 'z-later', 'resolved-playbook.json'), JSON.stringify(writes))
      t.eq('told from its snapshot when the record is older', await waitingOf(ran({ writesCode: null })), [])
      for (const [runId, phases] of [['codes', writes.phases], ['reads', [{ step: {} }]]]) {
        const run = await initRun(dir, { runId, issue: {}, resolved: { playbook: { id: 'x', version: 1 }, prompts: {}, participants: {}, phases, budgets: {} } })
        t.eq(`a run record keeps it: ${runId}`, run.playbook.writesCode, runId === 'codes')
      }
    }

    t.section('a write that fails is logged and stops nothing')
    {
      const lines = [], blocked = path.join(root, 'a-file')
      await fs.writeFile(blocked, '')
      const recorder = createHandoffRecorder({ issuesDir: blocked, log: (line) => lines.push(line) })
      await recorder.request({ project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt' })
      await recorder.request({ project: 'p', issueId: 'a', by: 'operator', playbook: 'prompt' })
      t.eq('once', lines.length, 1)
    }

    t.section('first attempt and retries are apart')
    const triage = { runId: 'triage', status: 'completed', startedAt: at(-30), endedAt: at(0), playbook: { id: 'triage' }, reportDisposition: { sizing: { recommendedPlaybook: 'prompt' } } }
    const coding = (id, from, to, over = {}) => ({ runId: id, status: 'completed', startedAt: at(from), endedAt: at(to), playbook: { id: 'prompt' }, ...over })
    const ids = new Set(['prompt'])
    const twice = issueHandoff({ coding: ids, now: T0, runs: [coding('second', 40, 60, { revisions: [{}], delivery: { completedAt: at(61) } }), triage, coding('first', 10, 20, { status: 'failed' })] })
    t.eq('the interval ends at the first attempt, whatever became of it', [twice.codingRunId, twice.waitMs / MIN], ['first', 10])
    t.eq('the second is a retry, with its own wait', twice.retries, { count: 1, waitMs: 20 * MIN })
    t.eq('phases, and end to end from the triage to the delivery', [twice.phases.triageMs / MIN, twice.phases.codingMs / MIN, twice.endToEndMs / MIN], [30, 10, 91])
    t.eq('a coding run before any triage has no handoff', issueHandoff({ coding: ids, now: T0, runs: [triage, coding('early', -60, -50)] }), null)
    t.eq('percentiles', [percentile([], 50), percentile([1, 2, 3, 4], 50), percentile([10, 20], 90)], [null, 3, 19])

    t.section('the report, in this process: the same before and after archiving; deleting removes the record')
    const issuesDir = path.join(root, 'issues'), projectsDir = path.join(root, 'projects'), P = 'p-project', CLI = 'cli-project'
    const save = { issues: process.env.DEVPANEL_ISSUES_DIR, projects: process.env.DEVPANEL_PROJECTS_DIR }
    const write = async (id, runs, sizing, project = P) => {
      const dir = path.join(issuesDir, project, id)
      await fs.mkdir(path.join(dir, '000-report'), { recursive: true })
      await fs.writeFile(path.join(dir, '000-report', 'response.md'), 'report')
      await fs.writeFile(path.join(dir, 'issue.json'), JSON.stringify({ name: id, status: 'open', openedAt: at(-60), sizing }))
      for (const run of runs) {
        await fs.mkdir(path.join(dir, 'runs', run.runId, 'outputs'), { recursive: true })
        await fs.writeFile(path.join(dir, 'runs', run.runId, 'run.json'), JSON.stringify({ outcome: null, workspace: { isolation: 'worktree', path: null, baseCommit: null, state: 'removed' }, participants: {}, phase: {}, steps: [], revisions: [], approvals: [], checkResults: [], outstandingFindings: [], budgets: { limits: {}, used: {} }, failures: [], delivery: null, closure: null, recovery: { required: false }, ...run }))
        await fs.writeFile(path.join(dir, 'runs', run.runId, 'resolved-playbook.json'), JSON.stringify({ participants: {}, runOptions: { autoStart: true } }))
      }
    }
    for (const project of [P, CLI]) await fs.mkdir(path.join(projectsDir, project), { recursive: true })
    const sizing = { runId: 'triage', recommendedPlaybook: 'prompt', autonomy: { verdict: 'autonomous' } }
    const iso = (s) => ({ ...s, from: new Date(s.from).toISOString(), to: new Date(s.to).toISOString(), triageRunId: 'triage' })
    const keep = async (id, segments, project = P) => {
      await fs.mkdir(path.dirname(handoffFile(issuesDir, project, id)), { recursive: true })
      await fs.writeFile(handoffFile(issuesDir, project, id), JSON.stringify({ version: 1, project, issueId: id, requests: [], segments: segments.map(iso) }))
    }
    const fill = async (project) => {
      await write('2026-01-09-started', [triage, coding('first', 30, 40)], sizing, project)
      await write('2026-01-09-waiting', [triage], sizing, project)
      await write('2026-01-09-worded', [triage], sizing, project)
      // Of a playbook the catalogue no longer has, ended before it recorded a revision: only its own snapshot says it wrote code.
      await write('2026-01-09-retired', [triage, coding('tried', 25, 26, { status: 'failed', playbook: { id: 'retired' } })], sizing, project)
      await fs.writeFile(path.join(issuesDir, project, '2026-01-09-retired', 'runs', 'tried', 'resolved-playbook.json'), JSON.stringify({ participants: {}, phases: [{ step: { recordsRevision: true } }] }))
      await keep('2026-01-09-started', [seg(0, 20 * MIN, 'verification-gate'), seg(20 * MIN, 30 * MIN, 'eligible-idle', 'offered-not-started')], project)
      await keep('2026-01-09-waiting', [seg(0, 5 * MIN, 'capacity', 'concurrency'), seg(5 * MIN, 9 * MIN, 'eligible-idle', 'offered-not-started')], project)
      await fs.writeFile(path.join(issuesDir, project, '2026-01-09-worded', 'runs', 'triage', 'auto-start.json'), JSON.stringify({ decision: 'start', launchedBy: 'supervisor', at: at(0), refusal: { by: 'supervisor', code: null, message: 'worded otherwise' } }))
    }
    await fill(P)
    const startedIds = (report) => report.started.map((r) => [r.issueId, r.codingRunId]).sort()
    const sorted = (report) => [...report.started].sort((x, y) => x.issueId.localeCompare(y.issueId))
    /** What a report of one filled project says, whichever process made it. */
    const asserts = (report, whose) => {
      t.eq(`${whose}: the started ones, a removed playbook's too`, startedIds(report), [['2026-01-09-retired', 'tried'], ['2026-01-09-started', 'first']])
      const row = report.started.find((r) => r.issueId === '2026-01-09-started')
      t.eq(`${whose}: divided`, [row.waitMs / MIN, row.buckets['verification-gate'] / MIN, row.buckets['eligible-idle'] / MIN], [30, 20, 10])
      t.eq(`${whose}: a refusal it does not recognise is named`, report.unrecognisedRefusals.map((r) => r.message), ['worded otherwise'])
      t.eq(`${whose}: every bucket is reported`, Object.keys(report.summary.blockers), BUCKETS)
    }
    const oldReading = (report) => [report.projects[0].oldestEligible, report.projects[0].lastSeenEligible.issueId, report.projects[0].lastSeenEligible.eligibleSince]
    const LAST_SEEN = [null, '2026-01-09-waiting', at(5)]
    process.env.DEVPANEL_ISSUES_DIR = issuesDir
    process.env.DEVPANEL_PROJECTS_DIR = projectsDir
    let issues
    try { issues = await import(`../server/issues.js?handoffs=${Date.now()}`) } finally {
      for (const [key, variable] of [['issues', 'DEVPANEL_ISSUES_DIR'], ['projects', 'DEVPANEL_PROJECTS_DIR']]) {
        if (save[key] === undefined) delete process.env[variable]
        else process.env[variable] = save[key]
      }
    }
    const report = (now, over = {}) => collectHandoffs({ project: P, listProjects: issues.listProjects, listIssues: issues.listIssues, readRunRecords: issues.readRunRecords, readHandoff: (p, id) => readHandoff(issuesDir, p, id),
      readRefusal: async (i, runId) => readRefusal(await readAutoStart(i.path, runId)), readWritesCode: (i, run) => frozenWritesCode(i.path, run.runId), coding: ids, now, ...over })
    const NOW = T0 + 9.5 * MIN, here = await report(NOW)
    asserts(here, 'in this process')
    t.eq('an old reading is no state of now: last seen eligible, not eligible', oldReading(await report(NOW + 60 * MIN)), LAST_SEEN)
    t.eq('the period selects by the first coding start', (await report(NOW, { from: T0 + 31 * MIN })).started, [])
    t.eq('read half a minute ago: eligible now', [here.projects[0].oldestEligible.issueId, here.projects[0].lastSeenEligible], ['2026-01-09-waiting', null])
    // Triaged again later than another, but opened first: the oldest issue is the one opened first.
    const aged = [['2026-01-08-opened-first', -300, 3], ['2026-01-09-triaged-first', -60, 0]]
    for (const [id, opened, triaged] of aged) {
      await write(id, [{ ...triage, endedAt: at(triaged) }], sizing)
      const file = path.join(issuesDir, P, id, 'issue.json')
      await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), openedAt: at(opened) }))
      await keep(id, [seg(triaged * MIN, 9 * MIN, 'eligible-idle', 'offered-not-started')])
    }
    const { oldestEligible } = (await report(NOW)).projects[0]
    t.eq('oldest by when it was opened, with since when it could start beside it', [oldestEligible.issueId, oldestEligible.openedAt, oldestEligible.eligibleSince], ['2026-01-08-opened-first', at(-300), at(3)])
    const later = (await report(NOW + 10 * MIN)).projects[0]
    t.eq('ten minutes unobserved: nobody is called eligible now', [later.oldestEligible, later.lastSeenEligible.issueId], [null, '2026-01-08-opened-first'])
    for (const [id] of aged) await fs.rm(path.join(issuesDir, P, id), { recursive: true })
    for (const id of ['2026-01-09-started', '2026-01-09-retired']) {
      await issues.setIssueDisposition(P, id, { value: 'resolved', evidence: 'test', by: 'operator' })
      await issues.setIssueArchived(P, id, true)
    }
    t.eq('packed, this process reports the same', sorted(await report(NOW)), sorted(here))
    t.ok('it is packed', await fs.stat(path.join(issuesDir, P, '2026-01-09-started')).then(() => false, () => true))
    await issues.deleteIssue(P, '2026-01-09-started')
    t.eq('deleted, its record is gone', await readHandoff(issuesDir, P, '2026-01-09-started'), null)
    await issues.setIssueArchived(P, '2026-01-09-waiting', true)
    t.ok('and an archived one keeps it', (await readHandoff(issuesDir, P, '2026-01-09-waiting')).segments.length === 2)

    // Last, and on issues of its own: where a child's output cannot be read only this fails, and what it says is not observed.
    t.section('the command, in a process of its own: the same report, before and after archiving')
    await fill(CLI)
    const gui = fileURLToPath(new URL('..', import.meta.url))
    const command = async (...args) => {
      const { stdout } = await promisify(execFile)(process.execPath, ['tools/handoffs.mjs', '--project', CLI, ...args], { cwd: gui, maxBuffer: 1 << 24, env: { ...process.env, DEVPANEL_ISSUES_DIR: issuesDir, DEVPANEL_PROJECTS_DIR: projectsDir } })
      if (!stdout) throw new Error('child output unobservable: the command printed nothing that could be read here')
      return JSON.parse(stdout)
    }
    const before = await command()
    asserts(before, 'the command')
    t.eq('an old reading there too', oldReading(before), LAST_SEEN)
    t.eq('its period too', (await command('--from', at(31))).started, [])
    for (const id of ['2026-01-09-started', '2026-01-09-retired']) {
      await issues.setIssueDisposition(CLI, id, { value: 'resolved', evidence: 'test', by: 'operator' })
      await issues.setIssueArchived(CLI, id, true)
    }
    t.eq('archived, it reads the same', sorted(await command()), sorted(before))
  } finally { await fs.rm(root, { recursive: true, force: true }) }
}
