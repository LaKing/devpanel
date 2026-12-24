import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { codeRun, createDeliveryHealth } from '../server/delivery-health.mjs'
import { blockingTests, recurringTests } from '../server/runtime/recurring-tests.mjs'

export const name = 'delivery dashboard across live and archived runs'
export default async function (t) {
  const issuesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'panel-health-'))
  const issue = '2026-03-10-issue'
  const project = 'example-project'
  const other = 'other-project'
  let now = Date.parse('2026-03-11T00:00Z'), lists = 0
  const at = ms => new Date(now - ms).toISOString()
  const run = (runId, rest = {}) => ({ runId, playbook: { id: 'implementation', writesCode: true },
    status: 'blocked', startedAt: at(60_000), endedAt: at(1000), revisions: [{ fingerprint: 'f' }], ...rest })
  const fail = { revision: 'f', dir: 'checks/001', result: 'failed', tier: 'modules', namedFailures: [
    { module: 'core/m', test: 'm/test' }, { module: 'core/m', test: 'm/test' }, { test: 'fake', fromAnswer: true }
  ] }
  const timed = { at: at(30000), durationMs: 20000, cache: { fresh: 5, reused: 4, failed: 1, savedMs: 123 }, resources: {
    host: { maxSomeAvg10: 2, maxSwapKiB: 500 }, panelGC: { longestMs: 4 }, gcProfileMaxMs: 321, instance: { MemoryPeak: 800 } } }
  const blocked = run('a', { checkHistory: [{ ...fail, runs: [timed, { at: at(27000), durationMs: 8000 }] }], checkResults: [
    { ...fail, ...timed, commands: [{ run: 'private' }], modules: { selftestFailures: [{ module: 'core/m', test: 'm/test', error: 'private' }] } }
  ] })
  const delivered = run('b', { status: 'completed', delivery: { action: 'source', completedAt: at(500) } })
  const landed = run('c', { landed: { landedAt: at(500) }, delivery: delivered.delivery })
  const role = { project, issue, now }
  const live = (id, p = project) => path.join(issuesDir, p, issue, 'runs', id, 'run.json')
  const archive = path.join(issuesDir, '.archive', project, issue)
  const write = async (file, value) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify(value))
  }
  try {
    t.eq('duplicates in one report and absent results', blockingTests(blocked), [{ module: 'core/m', test: 'm/test' }])
    t.eq('a malformed history does not hide the usable check', blockingTests({ ...blocked, checkHistory: [{ ...fail, namedFailures: {} }] }), [{ module: 'core/m', test: 'm/test' }])
    t.eq('ignore bad names', blockingTests(run('d', { checkHistory: [{ ...fail, namedFailures: [
      null, { module: 'bad\nmodule', test: 'm/test' }, { module: 'm', test: ' ' }, { module: 'x'.repeat(201), test: 'm/test' }
    ] }] })), [])
    t.eq('delivery went through', blockingTests(landed), [])
    t.eq('last check passed', blockingTests(run('d', { checkHistory: [fail, { ...fail, gating: 'passed' }] })), [])
    t.eq('earlier failures since revised', blockingTests(run('d', { checkHistory: [{ ...fail, revision: 'old' }] })), [])
    const row = codeRun(blocked, role)
    t.eq('a retry in one run is never a recurring blocker', recurringTests([row, row]), [])
    t.eq('another project is not a recurrence', recurringTests([row, { ...row, project: other, runId: 'b' }]), [])
    t.eq('overlapping intervals charged once', row.checksMs, 20000)
    t.eq('current result and history count once', [row.drives.reused, row.drives.tested, row.drives.measuredDrives], [4, 6, 1])
    t.eq('status alone cannot imply delivery', codeRun(run('none', { status: 'completed', delivery: { completedAt: at(10), action: 'none' } }), role).delivery, null)
    t.eq('older code-writing playbook', codeRun(run('legacy', { playbook: { id: 'prompt' } }), role).runId, 'legacy')
    for (const [label, fields] of Object.entries({ 'non-code': { playbook: { id: 'prompt', writesCode: false } }, paused: { status: 'paused' }, running: { status: 'running' }, old: { startedAt: at(7 * 86400_000 + 1) }, future: { startedAt: at(-1) } })) {
      t.eq('excludes ' + label, codeRun(run('ignored', fields), role), null)
    }
    await write(archive + '.runs.json', [run('a', { status: 'completed' }), delivered, landed, run('d', { checkHistory: [fail] })])
    await write(live('a'), blocked)
    await write(live('a', other), run('a', { startedAt: at(7 * 86400_000), checkHistory: [fail] }))
    await write(live('bad'), '{unreadable')
    await write(archive + '-invalid.runs.json', '')
    await write(archive + '-missing.tar.gz', [])
    const report = createDeliveryHealth({ issuesDir, clock: () => now, listProjectIds: async () => { lists++; return [project, other] } })
    const [health, same] = await Promise.all([report(), report()])
    t.eq('one read for multiple visitors', [same === health, lists], [true, 1])
    t.eq('two projects and five runs, live wins on overlap', [health.total.runs, health.total.delivered, health.total.manual, health.total.blocked], [5, 2, 1, 4])
    t.eq('manual delivery can still have a blocked engine status', health.projects[0].delivered, 2)
    t.eq('only runs with current evidence', [health.total.measuredRuns, health.total.measuredDrives, health.total.sampledDrives], [1, 1, 1])
    t.eq('peaks do not add', [health.total.instancePeak, health.total.peakPSI, health.total.panelMaxGcMs, health.total.gcProfileMaxMs], [800, 2, 4, 321])
    t.eq('one recurring test, one issue, two runs', health.recurring.map(r => [r.project, r.test, r.issues, r.runs]), [[project, 'm/test', 1, 2]])
    t.eq('each project has its own warning list', health.projects.map(p => p.recurring.length), [1, 0])
    t.eq('bad or missing indexes reported', health.incompleteFiles, 3)
    t.eq('no commands or diagnostics', JSON.stringify(health).includes('private'), false)
    await write(live('a'), { ...blocked, landed: landed.landed })
    await write(live('future'), run('future', { startedAt: at(-61000), endedAt: at(-62000) }))
    t.eq('short-lived snapshot', await report() === health, true)
    now += 60_001
    const next = await report()
    t.eq('rolling boundary, updated record and retracted warning', [next.total.runs, next.total.delivered, next.total.undeliveredChecksMs, next.recurring.length], [4, 3, 0, 0])
    now += 60_001
    t.eq('a concurrent write joins the window without another file change', (await report()).total.runs, 5)
  } finally { await fs.rm(issuesDir, { recursive: true, force: true }) }
}
