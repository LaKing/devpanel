import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { instanceCycleTarget, cycleGate, suiteRanOf, readReports } from '../server/runtime/full-verification-drive.mjs'
import { cycleInstanceName } from '../server/runtime/instance-drive.mjs'
import { parallelSelftestDrive } from '../server/runtime/parallel-selftest.mjs'
import { parallelBrowserDrive } from '../server/runtime/parallel-browser.mjs'
import { judgeRerun, partitionReruns, rerunCommands, rerunVerdicts, runRerunGroups } from '../server/runtime/full-verification-rerun.mjs'
import { joinPartitions } from '../server/runtime/selftest-partitions.mjs'
import { stageInputs } from '../server/runtime/instance-inputs.mjs'

export const name = 'Full verification — two complete inventories, disjoint results and reruns on the owning instance'
const cmd = id => ({ id, run: id + ' {{instance}}' })
const cycleId = '2026-12-12.14'
const project = 'app'
const plan = [
  { thread: 'admin', tests: ['m/common', 'm/skip'], skipped: ['m/skip'] },
  { thread: 'fox', tests: ['m/common'], skipped: [] },
  { thread: 'worker', tests: ['m/common', 'm/heavy'], skipped: [] }
]
function body (part, root, edit = () => {}) {
  const manifest = { version: 1, part, plan: structuredClone(plan) }
  const results = plan.filter(p => (p.thread === 'worker') === (part === 'worker')).flatMap(p =>
    p.tests.map(test => ({ test, thread: p.thread, ms: 10, ...(p.skipped.includes(test) ? { skipped: true, reason: 'external' } : {}) })))
  edit(manifest, results)
  return ['PASS m/common', '== ' + root + '/runtime/selftest.partition', JSON.stringify(manifest), JSON.stringify(results), ''].join('\n')
}
const accepted = (a, b) => { try { return joinPartitions(a, b) } catch { return false } }

export default async function (t) {
  t.section('a complete exit and exactly one verdict per thread and test')
  const original = part => ({ text: body(part, '/stage/' + part), instance: { root: '/stage/' + part }, command: { passed: true, exitCode: 0 } })
  const worker = original('worker')
  const others = original('others')
  const evidence = joinPartitions(worker, others)
  t.eq('test keys repeated across threads count separately', [evidence.count, evidence.threads, evidence.failed], [5, 3, []])
  t.ok('one complete report remains', evidence.text.includes('selftest.report') && !evidence.text.includes('selftest.partition'))
  for (const [label, edit] of [
    ['missing', (_, rows) => rows.pop()],
    ['repeated', (_, rows) => rows.push(rows[0])],
    ['unexpected', (_, rows) => { rows[0].test = 'm/new' }],
    ['wrong thread', (_, rows) => { rows[0].thread = 'worker' }],
    ['wrong instance plan', m => { m.plan[2].tests[1] = 'm/removed' }],
    ['planned skip turned into pass', (_, rows) => { delete rows[1].skipped }],
    ['unexplained skip', (_, rows) => { delete rows[1].reason }],
    ['cancelled entry', (_, rows) => { rows[0].cancelled = true }],
    ['spoiled group', (_, rows) => { Object.assign(rows[0], { skipped: true, reason: 'not run: earlier timeout' }) }],
    ['missing duration', (_, rows) => { delete rows[0].ms }],
    ['invalid duration', (_, rows) => { rows[0].ms = -1 }],
    ['skipped and failed', (_, rows) => { rows[1].error = 'fail' }],
    ['hidden failure', (_, rows) => { rows[0].error = 'fail' }],
    ['wrong part', m => { m.part = 'worker' }],
    ['repeated thread', m => { m.plan.push(m.plan[1]) }],
    ['repeated key', m => { m.plan[1].tests.push('m/common') }],
    ['missing worker', m => { m.plan.pop() }],
    ['unknown version', m => { m.version++ }]
  ]) t.eq(label, accepted(worker, { ...others, text: body('others', others.instance.root, edit) }), false)
  for (const text of [others.text + 'incomplete', '== /arbitrary/selftest.report\n' + others.text, others.text.replace('/stage/', '/other/'), others.text + others.text]) {
    t.eq('ambiguous or truncated output', accepted(worker, { ...others, text }), false)
  }
  for (const bad of [{ exitCode: 1 }, { signal: 'SIGTERM' }, { timedOut: true }, { passed: false }, { unavailable: 'no reply' }]) {
    t.eq('invalid exit', accepted({ ...worker, command: { ...worker.command, ...bad } }, others), false)
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'verification-parts-'))
  try {
    const marker = path.join(root, '@boilerplate/tooling/stage-selftest-partition.mjs')
    await fs.mkdir(path.dirname(marker), { recursive: true })
    const make = async ({ max = 4, browser = false, fault, fail = false, enabled = true, workerWait = null, serviceWait = null } = {}) => {
      const suite = {
        parallelSelftest: enabled, test: { id: 'suite', run: '@boilerplate/tooling/stage-module-selftest.sh {{instance}} T --all', report: 'selftest' },
        ...(browser ? { parallelBrowser: browser !== 'after', browser: cmd('browser') } : {})
      }
      const infra = { staging: { ssh: {} }, testDrive: { modules: {
        lint: cmd('lint'), load: cmd('load'), restart: cmd('restart'), ready: cmd('ready'), finallyCommands: [cmd('collect')],
        instance: { root: '/instances', max, create: cmd('create'), start: { ...cmd('start'), busyExitCodes: [75] }, destroy: cmd('destroy'), fullSuite: suite }
      } } }
      const target = instanceCycleTarget(infra, cycleInstanceName(cycleId, project))
      const runDir = await fs.mkdtemp(path.join(root, 'run-'))
      const args = { target, clock: Date, runId: 'owner', baseCommit: 'same', revision: null, base: true, workspacePath: root, dirName: 'full', runDir }
      const seen = []
      const admission = []
      args.onInstanceHeld = owner => admission.push([owner.name, seen.map(r => r[0])])
      const releases = []
      const released = Promise.withResolvers()
      const remove = async (name, { reason, runId }) => {
        const receipt = { name, host: 'test', root: '/instances/' + name, runId, reason, passed: fault !== 'cleanup' }
        releases.push(receipt)
        released.resolve()
        if (fault === 'wrong-cleanup') return { ...receipt, runId: 'other' }
        return fault === 'lost-cleanup' ? null : receipt
      }
      const drive = async ({ target, onInstanceHeld, onInstanceReady, dirName }) => {
        const { name, root, tryOnly } = target.stageInstance
        const command = target.commands.find(c => c.id === 'suite' || c.id === 'browser')
        const part = command.run.split('--partition=')[1]
        const fresh = !dirName.endsWith('-serial')
        seen.push([dirName, name, part, tryOnly, target.commands.length])
        if (dirName === 'full-others' && fault === 'full') return { result: 'unavailable', instancePoolFull: true }
        onInstanceHeld?.({ name, host: 'test' })
        if (fault === 'duplicate-held') onInstanceHeld?.({ name, host: 'test' })
        if (suite.parallelBrowser && part === 'worker') {
          await new Promise(resolve => setImmediate(resolve))
          if (seen.length !== 1) throw Error('three cold starts overlapped')
          if (fault === 'unready') return { result: 'failed', commands: [{ id: 'ready', passed: false }] }
          onInstanceReady({ name, host: 'test' })
          onInstanceReady({ name, host: 'test' })
        }
        if (part === 'worker' && workerWait) await workerWait(released.promise)
        if (dirName === 'full' && fault === 'primary') throw new Error('primary failed')
        if (part === 'others' && fault === 'primary') {
          await new Promise(resolve => setTimeout(resolve, 10))
          seen.push(['joined'])
        }
        if (part === 'others' && fault === 'throw') throw new Error('no reply')
        if ((dirName === 'full-others' && ['busy', 'uncertain', 'busy-owner'].includes(fault)) ||
            (dirName === 'full-browser' && ['browser-busy', 'browser-busy-owner'].includes(fault))) return {
          result: 'failed', commands: [{ id: 'instance-start', passed: false, exitCode: 75 }],
          stageInstance: { name, root, fresh: true, host: 'test', state: 'destroyed',
            destroyed: { name, root, host: 'test', runId: fault.endsWith('-owner') ? 'wrong' : 'owner', passed: fault !== 'uncertain' } }
        }
        const instance = { name, root, host: 'test', state: 'live', fresh }
        if (part === 'others' && serviceWait) {
          onInstanceReady({ name, host: 'test', root: '/instances' })
          await serviceWait(released.promise)
        }
        const passed = !part || (fail !== true && fail !== part)
        const text = part ? body(part, root, (m, rows) => {
          if (!passed) rows[0].error = 'test failed'
          if (part === 'others' && fault === 'missing') rows.pop()
        }) : 'ran'
        await fs.mkdir(path.join(runDir, dirName))
        for (const suffix of ['stdout', 'log']) await fs.writeFile(path.join(runDir, dirName, command.id + '.' + suffix), text)
        const check = {
          dir: dirName, result: passed ? 'passed' : 'failed', baseCommit: 'same', treeIdentity: 'tree', stageInstance: instance,
          commands: [{ ...command, passed, exitCode: passed ? 0 : 1, startedAt: new Date(part === 'others' ? 100 : 105).toISOString(), durationMs: 8 }, { id: 'collect', passed: true }]
        }
        if (part && fault === part + '-command') check.commands[0].run = 'unrelated'
        if (dirName === 'full-browser') {
          if (fault === 'browser-host') instance.host = 'another'
          if (fault === 'browser-root') instance.root += '-wrong'
          if (fault === 'browser-collector') check.commands.pop()
          if (fault === 'browser-timeout') check.commands[0].timedOut = true
          if (fault === 'browser-duplicate') check.commands.push(check.commands[0])
          if (fault === 'browser-command') check.commands[0].run = 'unrelated'
          if (fault === 'browser-unavailable') check.commands[0].unavailable = 'no reply'
        }
        if (part === 'others') {
          const web = target.commands.find(c => c.id === 'browser')
          if (web && fault !== 'absent') {
            const passed = fault !== 'red'
            const entry = { ...web, passed, exitCode: passed ? 0 : 1, durationMs: 21 }
            if (!passed) check.result = 'failed'
            if (fault === 'late') entry.timedOut = true
            if (fault === 'changed') entry.run += ' --other'
            if (fault === 'unavailable') entry.unavailable = 'no reply'
            if (fault === 'exit') entry.exitCode = 1
            if (fault === 'signal') entry.signal = 'SIGTERM'
            check.commands.splice(fault === 'early' ? 0 : 1, 0, entry)
            if (fault === 'twice') check.commands.push(entry)
            for (const ext of ['stdout', 'log']) {
              if (fault !== ext) await fs.writeFile(path.join(runDir, dirName, web.id + '.' + ext), 'browser ' + ext)
            }
          }
          if (fault === 'version') check.treeIdentity = 'different'
          if (fault === 'commit') check.baseCommit = 'different'
          if (fault === 'identity') instance.name = 'alien'
          if (fault === 'host') instance.host = 'another'
          if (fault === 'collector') check.commands.pop()
          if (fault === 'skipped') check.skipped = [{ id: 'collect' }]
          if (fault === 'timeout') check.commands[0].timedOut = true
        }
        if (fresh && fault?.includes('inputs')) {
          const change = fault.startsWith('browser-') ? dirName === 'full-browser' : part === 'others'
          const release = change && fault.endsWith('-release') ? 'a'.repeat(12) : 'b'.repeat(12)
          const golden = change && fault.endsWith('-data') ? 'v-2' : 'v-1'
          const line = `stage-instance: created ${name} at ${root} from /tmp/x (golden ${golden}, 1 shared read-only paths)`
          const stdout = change && fault.endsWith('-absent') ? line : `base release ${release}: ok\n${line}`
          check.commands.unshift({ id: 'instance-create', passed: true, stageInputs: stageInputs(stdout) })
        }
        return check
      }
      const inner = parallelSelftestDrive({ infra, cycleId, project, drive, remove })
      const removeBrowser = async (name, { runId }) => fault === 'browser-lost' ? null : {
        name, root: '/instances/' + name, host: 'test', runId: fault === 'browser-owner' ? 'other' : runId, passed: fault !== 'browser-stuck'
      }
      const run = parallelBrowserDrive({ infra, cycleId, project, drive: inner, remove: removeBrowser })
      return { args, seen, releases, admission, run: () => run(args) }
    }

    t.section('compatibility and scarce slots')
    const old = await make()
    await old.run()
    t.eq('old snapshot gets one whole command', old.seen.map(row => row[2]), [undefined])
    await fs.writeFile(marker, 'version 1')
    for (const [browser, fault] of [['after'], ['after', 'full'], ['after', 'duplicate-held'], [true], [true, 'full']]) {
      const f = await make({ browser, fault })
      const result = await f.run()
      t.eq('verification slots first ' + String(browser) + '/' + fault,
        [result.result, f.admission], ['passed', [[f.args.target.stageInstance.name,
          browser === true ? ['full', 'full-others', 'full-browser'] : ['full', 'full-others']]]])
    }
    for (const options of [{ max: 1 }, { enabled: false }, { max: 2, browser: true }]) {
      const f = await make(options)
      await f.run()
      t.ok('no spare slot or disabled', f.seen.every(row => !row[2]))
    }
    for (const fault of ['full', 'busy']) {
      const f = await make({ fault })
      const result = await f.run()
      t.eq('confirmed refusal reuses the first instance', [result.result, result.partitions?.mode, f.seen.length, f.seen[2]?.[1] === f.seen[0][1], f.seen[2]?.[4]], ['passed', 'serial', 3, true, 1])
      t.eq('the spare slot attempt never waits', f.seen[1]?.[3], true)
      t.eq('the reused primary is never released early', f.releases, [])
    }
    for (const fault of ['uncertain', 'busy-owner', 'timeout', 'identity', 'host', 'skipped', 'missing', 'collector', 'version', 'commit', 'throw', 'cleanup', 'lost-cleanup',
      'inputs-release', 'inputs-absent', 'inputs-data']) {
      const f = await make({ fault })
      const check = await f.run()
      const covered = await suiteRanOf({ ...f.args, check, suiteId: 'suite' })
      t.eq(fault + ' cannot be inherited, replayed or counted as coverage', [cycleGate(check, { failures: { verdict: 'baseline-known' } }), covered, f.seen.length], ['unavailable', null, 2])
    }
    const failed = await make({ fault: 'primary' })
    const message = await failed.run().catch(e => e.message)
    t.eq('even a thrown primary joins its sibling', [message, failed.seen.at(-1)?.[0]], ['primary failed', 'joined'])

    t.section('a complete green secondary releases its slot before the worker finishes')
    const waitForRelease = async released => {
      let timer
      const late = new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('finished instance kept its slot')), 5000) })
      try { await Promise.race([released, late]) } finally { clearTimeout(timer) }
    }
    const gated = await make({ workerWait: waitForRelease })
    const green = await gated.run()
    t.eq('the same run released only the secondary', [green.result, gated.releases.length, gated.releases[0].name, gated.releases[0].runId],
      ['passed', 1, green.partitions?.others.name, 'owner'])
    t.eq('diagnostics retain its receipt', green.otherSelftests.stageInstance.destroyed, gated.releases[0])
    t.eq('the command spans both starts and counts their overlap once', [green.commands[0].startedAt, green.commands[0].durationMs],
      [new Date(100).toISOString(), 13])

    t.section('two slots let browser checks follow the service tests')
    for (const fail of [false, 'others']) {
      const test = await make({ browser: 'after', serviceWait: waitForRelease, fail })
      const check = await test.run()
      t.eq('the worker is released while the service drive is still running',
        [test.releases[0]?.name, test.releases[0]?.runId, check.stageInstance?.destroyed], [check.partitions?.worker.name, 'owner', test.releases[0]])
      t.eq('a failed service retains its own instance for reruns', [check.result, check.partitions?.failed.length, test.releases.length],
        fail ? ['failed', 1, 1] : ['passed', 0, 2])
    }
    for (const fault of ['lost-cleanup', 'wrong-cleanup', 'cleanup']) {
      const test = await make({ browser: 'after', serviceWait: waitForRelease, fault, fail: 'others' })
      const check = await test.run()
      t.eq(fault + ' on the worker prevents a usable result', [check.result, check.partitionFailure, test.releases.length], ['unavailable', true, 1])
    }
    const badWorker = await make({ browser: 'after', serviceWait: async () => {}, fail: 'worker' })
    const workerResult = await badWorker.run()
    t.eq('a worker failure keeps its own instance for reruns', [workerResult.result, badWorker.releases.map(r => r.name)], ['failed', [workerResult.partitions?.others.name]])
    for (const fault of [null, 'full', 'busy']) {
      const test = await make({ max: 2, browser: 'after', fault })
      const result = await test.run()
      const evidence = result.browserDrive
      t.eq('only the final service command list includes the browser', [test.seen.length, test.seen[0][4], test.seen.at(-1)[4]], [fault ? 3 : 2, 4, fault ? 2 : 5])
      t.eq('commands stay distinct', result.commands.map(c => [c.id, c.passed]), [['suite', true], ['browser', true], ['collect', true]])
      t.eq('the browser runs on the correct owner', [evidence.afterServices, evidence.stageInstance.name, evidence.durationMs, result.partitions.mode],
        [true, result.partitions.others.name, 21, fault ? 'serial' : 'parallel'])
      t.eq('without sibling readiness the worker stays available', test.releases.map(r => r.name), fault ? [] : [result.partitions.others.name])
      for (const ext of ['stdout', 'log']) t.eq('primary keeps ' + ext, await fs.readFile(path.join(test.args.runDir, result.dir, 'browser.' + ext), 'utf8'), 'browser ' + ext)
    }
    const broken = await make({ browser: 'after', fault: 'red' })
    const browserError = await broken.run()
    t.eq('a failed browser cannot be inherited', [cycleGate(browserError, { failures: { verdict: 'baseline-known' } }), browserError.browserFailure, browserError.commands[0].passed], ['failed', true, true])
    const red = await make({ browser: 'after', fail: true })
    const failedSuite = await red.run()
    t.eq('service errors keep their instance and the browser has its own verdict',
      [failedSuite.result, failedSuite.browserDrive?.result, failedSuite.partitions?.failed.length, red.releases.length], ['failed', 'passed', 2, 0])
    for (const fault of ['absent', 'late', 'changed', 'unavailable', 'exit', 'signal', 'early', 'twice', 'stdout', 'log', 'cleanup', 'missing', 'uncertain', 'collector',
      'worker-command', 'others-command']) {
      const test = await make({ browser: 'after', fault })
      const check = await test.run()
      t.eq(fault + ' on the shared instance blocks coverage', [check.partitionFailure, check.result, await suiteRanOf({ ...test.args, check, suiteId: 'suite' })], [true, 'unavailable', null])
    }

    t.section('parallel browser and two selftest instances retain their own evidence')
    const unready = await make({ browser: true, fault: 'unready' })
    t.eq('an unready primary releases neither sibling and proves no coverage', [(await unready.run()).result, unready.seen.length], ['unavailable', 1])
    const busyBrowser = await make({ browser: true, fault: 'browser-busy' })
    const fallback = await busyBrowser.run()
    t.eq('only a confirmed busy release retries on the primary', [fallback.result, fallback.browserFallback?.reason], ['passed', 'stage-full'])
    const same = await make({ browser: true, fault: 'matching-inputs' })
    t.eq('all three instances report the same release and golden copy', (await same.run()).result, 'passed')
    for (const fault of ['browser-busy-owner', 'browser-lost', 'browser-owner', 'browser-stuck', 'browser-host', 'browser-root', 'browser-collector', 'browser-timeout', 'browser-duplicate',
      'browser-command', 'browser-unavailable', 'browser-inputs-release', 'browser-inputs-data', 'browser-inputs-absent']) {
      const attempt = await make({ browser: true, fault })
      const result = await attempt.run()
      t.eq(fault + ' cannot be green or cleared by a selftest rerun', [result.result, result.browserFailure], ['unavailable', true])
    }
    const f = await make({ browser: true, fail: true })
    const check = await f.run()
    t.eq('a failed partition stays live for reruns', f.releases, [])
    t.eq('three distinct instances', [new Set(f.seen.map(row => row[1])).size, check.partitions?.mode, check.browserDrive?.result], [3, 'parallel', 'passed'])
    t.eq('both test failures survive', [check.result, check.partitions?.failed.length], ['failed', 2])
    t.ok('the completed suite counts', !!(await suiteRanOf({ ...f.args, check, suiteId: 'suite' })))
    const [report] = await readReports({ ...f.args, check })
    t.eq('report keeps identities, skips and failures', [report.report.length, report.report.filter(r => r.error).length, report.report.find(r => r.skipped)?.reason], [5, 2, 'external'])
    const tests = partitionReruns([{ test: 'm/common', command: 'suite' }], check.partitions)
    const groups = rerunCommands(tests, { template: { id: 'retry', run: 'retry {{tests}}' }, placeholder: 'tests' })
    t.eq('one failed name on both instances makes two reruns', [groups.length, new Set(tests.map(t => t.instance)).size], [2, 2])
    const { command } = groups[0]
    const first = groups[0].tests[0]
    const judge = (instance, thread) => judgeRerun({ drive: { result: 'passed', stageInstance: { name: instance, state: 'live', fresh: false }, commands: [{ id: command.id, passed: true }] },
      command, tests: [first], reports: [{ report: [{ thread, test: first.test }] }] })[0].rerun
    t.eq('a different thread cannot clear it', judge(first.instance, 'foreign'), 'not-observed')
    t.eq('a different instance cannot clear it', judge('other', first.threads[0]), 'not-observed')
    t.eq('the failing thread passed on its own instance', judge(first.instance, first.threads[0]), 'passed')

    t.section('a verdict needs every original instance and records the key only once')
    for (const other of ['passed', 'failed', 'not-observed']) {
      const observed = tests.map((test, i) => ({ ...test, rerun: i ? other : 'passed', dir: 'run-' + i }))
      const merged = rerunVerdicts(observed)
      t.eq('an instance reported ' + other, [merged.length, merged[0].rerun, merged[0].observations], [1, other, observed])
    }

    t.section('reruns overlap only between independent instances and drain before cleanup')
    const lanes = ['worker', 'others', 'worker', 'others'].map(instance => ({ tests: [{ instance }] }))
    const active = new Set()
    let maximum = 0, collisions = 0
    const results = await runRerunGroups(lanes, () => false, async ({ tests }, i) => {
      const { instance } = tests[0]
      if (active.has(instance)) collisions++
      active.add(instance)
      maximum = Math.max(maximum, active.size)
      if (!i) await new Promise(resolve => setImmediate(resolve))
      active.delete(instance)
      return { i }
    })
    t.eq('separate instances overlap and records follow command order', [maximum, collisions, ...results.map(r => r.i)], [2, 0, 0, 1, 2, 3])
    let interrupted = false
    const partial = await runRerunGroups(lanes, () => interrupted, async (_, i) => {
      interrupted = true
      return { i }
    })
    t.eq('an interruption prevents every new rerun', partial, [{ i: 0 }])
    const log = []
    let completed
    const failure = await runRerunGroups(lanes, () => false, async (_, i) => {
      if (!i) throw Error('failed')
      await new Promise(resolve => setImmediate(resolve))
      log.push(i)
      return { i }
    }, rows => { completed = rows }).catch(e => e)
    t.eq('a transport failure drains its sibling but starts nothing more', [failure.message, ...log], ['failed', 1])
    t.eq('the completed sibling is retained without an empty row for the lost command', completed, [{ i: 1 }])
  } finally { await fs.rm(root, { force: true, recursive: true }) }
}
