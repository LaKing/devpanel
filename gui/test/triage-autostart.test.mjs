import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { decideAutoStart, readAutoStart, readRefusal, routeAutoStart } from '../server/auto-start.mjs'
import { legacyTemporaryRefusal } from '../server/auto-start-legacy.mjs'
import { startAdmission } from '../server/start-admission.mjs'
import { createStartGate } from '../server/supervisor-starts.mjs'
import { createTopSupervisor } from '../server/top-supervisor.mjs'

export const name = 'triage autoStart — the recommended playbook starts after an autonomous triage, under the ordinary admission'

const wait = async (ok, ms = 5000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)) } }

const sizing = (size, verdict = 'autonomous') => ({ size, affectedModules: [], recommendedPlaybook: size === 'minor' ? 'prompt' : 'plan-and-implement', autonomy: { verdict, reason: 'r' }, seats: [] })
const snapshotOf = (autoStart) => ({ tactic: 'triage', runOptions: autoStart === undefined ? {} : { autoStart } })
const runOf = ({ size = 'minor', verdict = 'autonomous', status = 'completed', disposition = 'accepted', supervisorLaunchId = null } = {}) =>
  ({ status, outcome: 'resolved', ...(supervisorLaunchId ? { supervisorLaunchId } : {}), reportDisposition: { disposition, issues: [], sizing: sizing(size, verdict) } })

const temps = []

/** A finished triage run on disk: its snapshot and record, as routeAutoStart reads them. */
async function triageOnDisk ({ autoStart = true, ...run } = {}) {
  const issuePath = await fs.mkdtemp(path.join(os.tmpdir(), 'devpanel-autostart-'))
  temps.push(issuePath)
  const runId = '2026-11-07T00-00-00-000Z-test'
  const dir = path.join(issuePath, 'runs', runId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'resolved-playbook.json'), JSON.stringify(snapshotOf(autoStart)))
  await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(runOf(run)))
  return { issuePath, runId }
}

export default async function (t) {
  t.section('1. the decision is exactly: autoStart on, a closed triage, an autonomous verdict')
  t.eq('autonomous minor starts prompt', decideAutoStart(snapshotOf(true), runOf({ size: 'minor' })), { start: true, playbook: 'prompt' })
  t.eq('autonomous major starts plan-and-implement', decideAutoStart(snapshotOf(true), runOf({ size: 'major' })), { start: true, playbook: 'plan-and-implement' })
  t.eq('autoStart off starts nothing', decideAutoStart(snapshotOf(false), runOf()).start, false)
  t.eq('autoStart absent starts nothing', decideAutoStart(snapshotOf(undefined), runOf()).reason, 'auto-start-off')
  t.eq('needs-owner-input starts nothing', decideAutoStart(snapshotOf(true), runOf({ verdict: 'needs-owner-input' })).reason, 'verdict:needs-owner-input')
  t.eq('too-large starts nothing', decideAutoStart(snapshotOf(true), runOf({ verdict: 'too-large' })).reason, 'verdict:too-large')
  t.eq('a triage that did not close starts nothing', decideAutoStart(snapshotOf(true), runOf({ status: 'blocked' })).reason, 'not-closed')
  t.eq('no disposition gate: an autonomous no-findings record passes the decision', decideAutoStart(snapshotOf(true), runOf({ disposition: 'no-findings' })).start, true)

  t.section('2. the shared start admission: report trust and open dependencies')
  {
    const reporters = { relay: { project: 'p', policy: { fault: 'any', request: 'assess' } } }
    const reported = { id: 'feature', project: 'p', report: { kind: 'request', reporter: 'relay', trust: 'request' } }
    t.eq('an assess-only report is refused prompt', (await startAdmission({ issue: reported, playbook: 'prompt' }, { reporters }))?.code, 'report-trust')
    t.eq('and plan-and-implement', (await startAdmission({ issue: reported, playbook: 'plan-and-implement' }, { reporters }))?.code, 'report-trust')
    t.eq('but admitted for triage', await startAdmission({ issue: reported, playbook: 'triage' }, { reporters }), null)
    const waiting = { id: 'second', project: 'p', dependsOn: { issues: [{ project: 'p', id: 'first' }] } }
    const open = await startAdmission({ issue: waiting, playbook: 'prompt' }, { read: async () => ({ id: 'first', name: 'First' }) })
    t.eq('an unsettled prerequisite is refused', [open?.code, open?.waiting?.map((d) => d.id)], ['dependencies', ['first']])
    t.ok('with the message start_run gives', open.message.includes('second waits for first'))
    t.eq('a settled one is not', await startAdmission({ issue: waiting, playbook: 'prompt' }, { read: async () => ({ id: 'first', disposition: { value: 'resolved' } }) }), null)
  }

  t.section('3. routing: the recommended playbook starts on the same issue, once')
  {
    const plain = { id: 'plain', project: 'p' }
    for (const [size, playbook] of [['minor', 'prompt'], ['major', 'plan-and-implement']]) {
      const { issuePath, runId } = await triageOnDisk({ size })
      const started = []
      const deps = { getIssue: async () => plain, startOperator: async (a) => { started.push(a); return { runId: `next-${started.length}`, status: 'preflighting' } } }
      const record = await routeAutoStart({ project: 'p', issueId: 'plain', issuePath, runId }, deps)
      t.eq(`${size}: ${playbook} starts on the same issue`, started, [{ project: 'p', issueId: 'plain', playbookId: playbook }])
      t.eq(`${size}: recorded with the started run`, [record.decision, record.playbook, record.startedRunId], ['start', playbook, 'next-1'])
      t.eq(`${size}: on the triage run`, (await readAutoStart(issuePath, runId))?.startedRunId, 'next-1')
      await routeAutoStart({ project: 'p', issueId: 'plain', issuePath, runId }, deps)
      t.eq(`${size}: never twice`, started.length, 1)
    }

    const off = await triageOnDisk({ autoStart: false })
    let calls = 0
    const counting = { getIssue: async () => plain, startOperator: async () => { calls++; return { runId: 'x', status: 'running' } } }
    t.eq('autoStart off: nothing routed', await routeAutoStart({ project: 'p', issueId: 'plain', ...off }, counting), null)
    t.eq('and nothing recorded', await readAutoStart(off.issuePath, off.runId), null)
    for (const verdict of ['needs-owner-input', 'too-large']) {
      const held = await triageOnDisk({ verdict })
      const record = await routeAutoStart({ project: 'p', issueId: 'plain', ...held }, counting)
      t.eq(`${verdict}: recorded, nothing started`, [record.decision, record.reason], ['none', `verdict:${verdict}`])
    }
    t.eq('no start in any of them', calls, 0)
  }

  t.section('4. refused automatically: an assess-only report, an open dependency')
  {
    const reporters = { relay: { project: 'p', policy: { fault: 'any', request: 'assess' } } }
    const reported = { id: 'feature', project: 'p', report: { kind: 'request', reporter: 'relay', trust: 'request' }, sizing: sizing('minor') }
    const waiting = { id: 'second', project: 'p', dependsOn: { issues: [{ project: 'p', id: 'first' }] }, sizing: sizing('major') }
    for (const [label, issue, code] of [['an assess-only report', reported, 'report-trust'], ['an open dependency', waiting, 'dependencies']]) {
      const { issuePath, runId } = await triageOnDisk({ size: issue.sizing.size })
      let calls = 0
      const deps = { getIssue: async () => issue, reporters, read: async () => ({ id: 'first', name: 'First' }), startOperator: async () => { calls++; return { runId: 'x', status: 'running' } } }
      const record = await routeAutoStart({ project: 'p', issueId: issue.id, issuePath, runId }, deps)
      t.eq(`${label}: refused by the start admission`, [record.refusal?.by, record.refusal?.code, calls], ['start-admission', code, 0])
      await routeAutoStart({ project: 'p', issueId: issue.id, issuePath, runId }, deps)
      t.eq(`${label}: recorded once, never retried`, [calls, (await readAutoStart(issuePath, runId))?.refusal?.code], [0, code])
      t.eq(`${label}: the recommendation is still offered on the issue`, issue.sizing.recommendedPlaybook, issue.sizing.size === 'minor' ? 'prompt' : 'plan-and-implement')
    }
  }

  t.section('5. a triage the supervisor started goes through its start gate')
  {
    const plain = { id: 'plain', project: 'p' }
    const { issuePath, runId } = await triageOnDisk({ size: 'major', supervisorLaunchId: 'launch-1' })
    const gated = []
    const record = await routeAutoStart({ project: 'p', issueId: 'plain', issuePath, runId }, {
      getIssue: async () => plain,
      startOperator: async () => { throw new Error('the operator path was taken') },
      supervisorGate: async (a) => { gated.push(a); return { runId: 'next', status: 'preflighting' } }
    })
    t.eq('the gate starts it', [gated[0]?.playbook, record.startedRunId, record.launchedBy], ['plan-and-implement', 'next', 'supervisor'])
    const orphan = await triageOnDisk({ size: 'minor', supervisorLaunchId: 'launch-2' })
    const none = await routeAutoStart({ project: 'p', issueId: 'plain', ...orphan }, { getIssue: async () => plain, startOperator: async () => { throw new Error('operator path') } })
    t.eq('without a supervisor attached, nothing starts and it says so', [none.startedRunId ?? null, none.refusal?.code], [null, 'no-supervisor'])

    // The gate itself: refused outside an activation; inside one, start_run's own
    // gate (session limits, ledger reservation, ownership) launches it.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sup-autostart-'))
    const started = []
    // The run the gate starts ends before shutdown, or a stop ends it: shutdown
    // waits for owned runs to leave a live status.
    let runStatus = 'running'
    const adapter = { invoke: async (args) => ({ session: args.session ?? { id: 's' }, response: JSON.stringify({ message: 'ok', action: null }), usage: { costUsd: 0 } }) }
    const tools = {
      projects: async () => [{ id: 'p' }], playbooks: async () => [], listIssues: async () => [],
      getIssue: async () => ({ issue: plain, reports: [], runs: [] }),
      preview: async (a) => ({ ok: true, configHash: `h-${a.playbook}`, tactic: 'implementation', limits: { budgets: { maxCostUsd: 2 } } }),
      start: async (a) => { started.push(a); return { runId: `r${started.length}`, status: 'running' } },
      getRun: async () => ({ status: runStatus, outcome: runStatus === 'running' ? null : 'resolved' }),
      stop: async () => { runStatus = 'cancelled'; return { stopped: true } }
    }
    const agent = await createTopSupervisor({ dir, models: async () => [{ id: 'm', title: 'M', model: 'm', verification: { status: 'verified' } }], adapter, tools, pollMs: 20 })
    let refused = null
    try { await agent.autoStart({ project: 'p', issueId: 'plain', playbook: 'prompt', triageRunId: 't1' }) } catch (error) { refused = error }
    t.eq('refused while the supervisor is not running', [refused?.status, started.length], [409, 0])
    await agent.start({ model: 'm', projects: ['p'], message: 'go', limits: { maxCalls: 20, maxRuns: 2, maxConcurrent: 1, maxStartsPerIssue: 2 } })
    await wait(() => ['active'].includes(agent.get().status))
    const run = await agent.autoStart({ project: 'p', issueId: 'plain', playbook: 'prompt', triageRunId: 't1' })
    t.eq('started through the gate, with a launch id', [run.runId, started[0]?.playbook, Boolean(started[0]?.launchId)], ['r1', 'prompt', true])
    const ledger = (await fs.readFile(path.join(dir, 'ledger.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    t.ok('the start holds a ledger reservation for its configured ceiling', ledger.some((l) => l.kind === 'reserve' && l.subject === 'run-start' && l.meta?.playbook === 'prompt' && l.reservedUsdMicros === 2000000), JSON.stringify(ledger))
    runStatus = 'completed'
    await agent.shutdown()
    t.ok('the supervisor shuts down', true)
    await fs.rm(dir, { recursive: true, force: true })
  }

  t.section('6. a refusal says whether it is temporary')
  {
    const plain = { id: 'plain', project: 'p' }
    const refuse = async (start, over = {}) => {
      const { issuePath, runId } = await triageOnDisk({ size: 'major', supervisorLaunchId: 'launch' })
      await routeAutoStart({ project: 'p', issueId: 'plain', issuePath, runId }, { getIssue: async () => plain, supervisorGate: start, ...over })
      return readAutoStart(issuePath, runId)
    }
    const gate = (over, extra = {}) => {
      const state = { starts: 0, startsByIssue: {}, failedLaunches: {}, ownedRuns: [], launches: [], limits: { maxRuns: 9, maxConcurrent: 1, maxStartsPerIssue: 3 }, ...over }
      return () => createStartGate({ getState: () => state, save: async () => {}, tools: { getRun: async () => ({ status: 'running' }), start: async () => ({ runId: 'x', status: 'running' }) }, ...extra }).start({ project: 'p', issueId: 'plain', playbook: 'prompt', configHash: 'h', maxCostUsd: 2 })
    }
    const full = { launches: [{ id: 'l', project: 'p', issueId: 'o', runId: 'r', status: 'started', runStatus: 'running' }] }
    const room = { usd: 100, starts: 100, unpricedRuns: 100 }, none = { committedUsdMicros: 0, committedUsd: 0, starts: 0, unpricedRuns: 0 }
    const spent = { policy: { active: true, policy: { concurrent: 9, enforceAllowances: true, daily: { ...room, starts: 1 }, monthly: room } }, ledger: { usage: () => ({ day: { ...none, starts: 1 }, month: none }) } }
    const thrown = (message, detail = {}) => async () => { throw Object.assign(new Error(message), detail) }
    for (const [label, start, state, over] of [
      ['every slot held', gate(full), 'temporary'], ['a spent window', gate({}, spent), 'temporary'], ['finishing', gate({ finishing: true }), 'temporary'],
      ['a module lock', thrown('locked', { retryable: true, code: 'MODULE_LOCKED' }), 'temporary'],
      ['a shutdown', thrown('unused'), 'temporary', { shuttingDown: () => true }], ['no supervisor attached', null, 'temporary'],
      ['an open dependency', thrown('unused'), 'temporary', { getIssue: async () => ({ ...plain, dependsOn: { issues: [{ project: 'p', id: 'first' }] } }), read: async () => ({ id: 'first' }) }],
      ['the session\'s start limit', gate({ starts: 9 }), 'final'], ['an unchanged failed launch', gate({ failedLaunches: { '["p","plain","h"]': { reason: 'x' } } }), 'final'], ['anything else', thrown('some fault'), 'final']
    ]) {
      const record = await refuse(start, over)
      t.eq(`${label}: ${state}`, [typeof record.refusal.retryable, readRefusal(record).state], ['boolean', state])
    }
    t.eq('a spent window keeps its limit', (await refuse(gate({}, spent))).refusal.limit, 'daily.starts')
  }

  t.section('7. records written before that: recognised by their whole text and origin, or not at all')
  {
    // Captured from the code that wrote them, never regenerated.
    const { temporary, final } = JSON.parse(await fs.readFile(new URL('./fixtures/legacy-auto-start.json', import.meta.url), 'utf8'))
    const gateOnly = /Concurrent-run|Refused by|Supervisor|supervisor is/
    for (const [label, record] of Object.entries(temporary)) {
      const other = record.launchedBy === 'supervisor' ? { launchedBy: 'operator', refusal: { ...record.refusal, by: 'run-supervisor' } } : { launchedBy: 'supervisor', refusal: { ...record.refusal, by: 'supervisor' } }
      const { message } = record.refusal, worded = (text) => legacyTemporaryRefusal({ ...record, refusal: { ...record.refusal, message: text } })
      t.eq(`${label}: recognised`, [record.refusal.code, readRefusal(record)?.state], [null, 'temporary'])
      t.eq(`${label}: ${gateOnly.test(message) ? 'only the gate says so' : 'either origin says so'}`, Boolean(legacyTemporaryRefusal({ ...record, ...other })), !gateOnly.test(message))
      t.eq(`${label}: not with a word changed, text around it, another origin or a code`, [worded(message.replace(/ (is|reached|by|stopping|stopped|cannot) ?/, ' was ')), worded(`x ${message}`), worded(`${message} x`), worded(`${message}\n`),
        legacyTemporaryRefusal({ ...record, refusal: { ...record.refusal, by: 'start-admission' } }), legacyTemporaryRefusal({ ...record, launchedBy: other.launchedBy }), legacyTemporaryRefusal({ ...record, refusal: { ...record.refusal, code: 'X' } }), legacyTemporaryRefusal({ ...record, startedRunId: 'r' })], Array(8).fill(null))
    }
    for (const [label, record] of Object.entries(final)) t.eq(`${label}: not recognised`, readRefusal(record).state, 'unrecognised')
    t.eq('a known code is read as before', ['dependencies', 'MODULE_LOCKED', 'report-trust', 'OTHER'].map((code) => readRefusal({ decision: 'start', launchedBy: 'supervisor', refusal: { by: 'supervisor', code, message: 'm' } }).state), ['temporary', 'temporary', 'final', 'unrecognised'])
  }
  for (const dir of temps) await fs.rm(dir, { recursive: true, force: true })
}
