import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { cleanupFixtures, engineFixture, scriptFor, simulateProcessDeath } from './fakes/fixture.mjs'
import { installRemoteManager } from './fakes/remote-manager.mjs'
import { commitAll, identityIn, installFramework, recordOf, storedTier, writeModules } from './fakes/stored-framework.mjs'
import { resolvePlaybook } from '../server/config/load.mjs'
import { checkSummary } from '../server/runtime/check-summary.mjs'
import { runChecks } from '../server/runtime/checks.mjs'
import { candidateProjection, fingerprint } from '../server/runtime/fingerprint.mjs'
import { gateReason, gatingResult, testedNothing } from '../server/runtime/baseline-failures.mjs'
import { resumeRun, startRun } from '../server/runtime/launch.mjs'
import { locksRoot, readPoolLocks, releaseModules, releaseRunLocks, takeModules } from '../server/runtime/module-locks.mjs'
import { moduleScope, modulesDrive, scopeDifference, shownScope } from '../server/runtime/modules-tier.mjs'
import { checkoutPaths } from '../server/runtime/path-overlap.mjs'
import { destinationFingerprint } from '../server/runtime/source-delivery.mjs'
import { readEvents } from '../server/runtime/store.mjs'
import { writeRecord } from '../server/runtime/stored-results.mjs'
import { beginTesting, claimContents, claimKey, endTesting, liveChecksum, liveModuleDir, readAnswer, standingClaims, storedSupport, sweepTesting, usableRecord } from '../server/runtime/stored-results.mjs'
import { contentWaitStanding } from '../server/runtime/run-explanation/standing.mjs'
import { explainRun } from '../server/runtime/run-explanation.mjs'
import { destroyRunInstances } from '../server/runtime/stage-instances.mjs'
import { modulesWords } from '../server/runtime/stored-results/words.mjs'
import { sourceState } from '../server/staleness.mjs'

/** The component as the page compiles it, rendered to text. */
async function rendered (file, props) {
  const { compileScript, parse } = await import('vue/compiler-sfc')
  const { createSSRApp } = await import('vue')
  const { renderToString } = await import('@vue/server-renderer')
  const { descriptor } = parse(await fs.readFile(new URL(file, import.meta.url), 'utf8'))
  const { content } = compileScript(descriptor, { id: 'x', inlineTemplate: true })
  const code = content.replace(/from (["'])vue\1/g, `from ${JSON.stringify(import.meta.resolve('vue'))}`)
  const { default: component } = await import(`data:text/javascript,${encodeURIComponent(code)}`)
  return (await renderToString(createSSRApp(component, props))).replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ')
}

export const name = 'stored selftest results — given to the drive, read back strictly, written at delivery, voided by a failure, claimed by one run at a time'

const sh = promisify(execFile)
const P = 'devpanel-project'
const fence = (o) => '```json\n' + JSON.stringify(o) + '\n```'
const revision = (p) => (p.match(/Current revision: (sha256:[a-f0-9]{64})/) ?? [])[1] ?? null
const exists = (p) => fs.lstat(p).then(() => true, () => false)
const FP = `sha256:${'a'.repeat(64)}`

export default async function (t) {
  const temps = []
  const frameworks = []
  const temp = async (p) => { const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), p))); temps.push(d); return d }
  const until = async (label, check, ms = 20000) => {
    const end = Date.now() + ms
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const framework = async (tree, options) => { const f = await installFramework(tree, options); frameworks.push(f); return f }

  // --- one drive through the real check runner, on a tree given whole -----------------------------------------------
  const project = async (modules) => {
    const dir = await temp('stored-live-')
    await sh('git', ['-C', dir, 'init', '-q', '-b', 'main'])
    await writeModules(dir, modules)
    const f = await framework(dir)
    await commitAll(dir)
    return { dir, f }
  }
  const copyOf = async (dir) => { const into = path.join(await temp('stored-tree-'), 'tree'); await fs.cp(dir, into, { recursive: true, filter: (src) => path.basename(src) !== '.git' && path.basename(src) !== 'testresults.json' }); return into }
  let pools = 0
  const driver = (live) => {
    const pool = `pool-${process.pid}-${++pools}`
    let runs = 0
    return async ({ tree = live, kind = 'modules', modules = null, tests = null, mode = 'results', target = storedTier(), ssh = null, signal = null, onDriveWait = null, attribution = null, contents = true, dependencies = null, runId = `run-${++runs}` } = {}) => {
      const support = await storedSupport({ root: tree, target })
      const { moduleChecksums, revisionFiles } = await import('../server/runtime/modules-tier.mjs')
      const checksums = moduleChecksums(revisionFiles((await fingerprint(tree, {})).entries.filter((e) => !e.path.endsWith('/testresults.json'))), ['@c'])
      const said = contents ? Object.fromEntries(await Promise.all(Object.entries(checksums).map(async ([m, checksum]) => [m, { checksum, identity: await identityIn(tree, m) }]))) : null
      const stored = { ...support, kind, mode: tests ? 'named' : mode, pool, projectPath: live, collections: ['@c'], modules: tests ? null : modules, attribution, contents: said, dependencies }
      const driven = modulesDrive(target, tests ? { selection: { tests, scenarios: [] }, stored } : { affected: { modules, core: null }, files: [], stored }).target
      if (ssh) Object.assign(driven, { kind: 'ssh', ssh })
      const runDir = await temp('stored-run-')
      // A drive's tree never holds a stored result: a candidate's is left out of it (AC4).
      return { runDir, pool, checksums, check: await runChecks({ target: driven, prepared: { tree: await copyOf(tree), identity: {} }, revision: FP, workspacePath: tree, runDir, runId, signal, onDriveWait }) }
    }
  }
  const liveFile = (dir, module) => path.join(dir, module, 'testresults.json')
  const put = async (dir, module, record) => fs.writeFile(liveFile(dir, module), JSON.stringify(record))
  const given = async (f) => (await f.log()).filter((l) => /^(results|plain)/.test(l)).at(-1)

  // --- one whole run --------------------------------------------------------------------------------------------------
  const scenario = async ({ modules, edit, reader = false, control = {}, tier = storedTier(), results = true, before = null, confirm = true, sizing = null, f: existing = null }) => {
    const state = { engine: null, prompts: [] }
    const script = async (turn) => {
      const { stepId, round, prompt } = turn
      if (stepId.startsWith('brief')) return fence({ targetRole: 'worker', prompt: 'Do the work.', windowDecision: 'keep' })
      if (stepId === 'implement') {
        state.prompts.push({ who: 'author', round, prompt })
        await edit(state.engine.run.workspace.path, round)
        return fence({ summary: 'Implemented', basedOnRevision: revision(prompt) })
      }
      if (stepId.startsWith('audit-')) { state.prompts.push({ who: 'auditor', round, prompt }); return fence({ verdict: 'approved', artifactRevision: revision(prompt), findings: [], priorFindings: [] }) }
      if (stepId === 'confirm') return fence({ satisfied: confirm, criteria: [{ id: 'AC1', met: confirm, ...(confirm ? {} : { unmet: 'owner-gate' }) }], revision: revision(prompt) })
      return scriptFor()(turn)
    }
    const f = await engineFixture({ playbook: 'implementation', script, delivery: 'apply-to-source' })
    if (existing) f.projectPath = existing.projectPath
    const mock = existing?.mock ?? await framework(f.projectPath, { results })
    if (!existing) { await writeModules(f.projectPath, modules); await commitAll(f.projectPath) }
    await mock.set(control)
    await mock.clear()
    await fs.appendFile(path.join(f.configRoot, 'playbooks/implementation.yaml'), `\nchecks: ${JSON.stringify({ requirement: 'required', target: tier })}\n`)
    if (sizing) {
      const file = path.join(f.issuePath, 'issue.json')
      await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), sizing }, null, 2) + '\n')
    }
    const runOptions = { participants: { 'auditor-1': { model: 'gpt-6-astra' } } }
    const resolved = await resolvePlaybook('implementation', { root: f.configRoot, runOptions, projectId: P })
    if (!resolved.ok) throw new Error(resolved.errors.map((e) => e.message).join('; '))
    const engine = state.engine = await startRun({ expectConfigHash: resolved.resolved.configHash, playbookId: 'implementation', issue: { ...f.issue, project: P }, issuePath: f.issuePath, projectPath: f.projectPath,
      harnesses: f.harnesses, stepStore: f.stepStore, workspaceProvider: f.workspaceProvider, configRoot: f.configRoot, probe: f.probe, clock: f.clock, deliveryProvider: f.delivery, runOptions })
    engine.run.modulePool = { id: existing?.pool ?? `pool-${engine.runId}`, framework: null, members: [{ project: P, path: f.projectPath, collections: ['@c'] }], frameworkCollections: ['@c'],
      hookReader: reader ? { run: '@boilerplate/tooling/module-scope.sh' } : null, owners: {}, targets: {} }
    engine.run.moduleLocks = { pool: engine.run.modulePool.id, project: P, issueId: f.issue.id, held: [], waiting: null }
    await before?.(engine, f, mock)
    await engine.drive()
    return { engine, f, mock, prompts: state.prompts, pool: engine.run.modulePool.id, check: engine.run.checkResults.at(-1), events: (await readEvents(f.issuePath, engine.runId)).events, live: (m) => liveFile(f.projectPath, m) }
  }
  const THREE = { '@c/a': {}, '@c/b': {}, '@c/z': {} }
  const change = (module, files) => async (ws) => { for (const [n, text] of Object.entries(files)) { await fs.mkdir(path.dirname(path.join(ws, module, n)), { recursive: true }); await fs.writeFile(path.join(ws, module, n), text) } }
  const DEPENDS = { dependencies: [{ module: '@c/b', dependsOn: '@c/a' }] }

  try {
    t.section('reuse across drives requires the same reachable inputs and the same record')
    {
      const { dir } = await project({ ...THREE, '@c/other': {} })
      const drive = driver(dir)
      const list = [{ module: '@c/a', dependsOn: '@c/b' }, { module: '@c/b', dependsOn: '@c/z' }, { module: '@c/z', dependsOn: '@c/b' }]
      const args = { target: storedTier({ verifyDependencyClosure: true }), modules: ['@c/a'], dependencies: { state: 'read', list } }
      const first = await drive(args)
      const [record] = JSON.parse(await fs.readFile(path.join(first.runDir, first.check.stored.recordsFile), 'utf8'))
      t.ok('cycle terminates with evidence', /^[0-9a-f]{64}$/.test(record.closure))
      const publish = row => writeRecord(first.pool, row, { runId: 'published' })
      t.eq('cannot publish malformed input proof', Boolean((await publish({ ...record, closure: null })).skipped), true)
      t.eq('fresh pass published', await publish(record), { written: true })
      t.ok('late older writer cannot displace it', (await publish({ ...record, testedAt: '2020-01-01T00:00:00Z' })).skipped?.includes('recent'))
      await fs.writeFile(path.join(dir, '@c/other/change.mjs'), 'unrelated')
      const same = await drive({ ...args, dependencies: { state: 'read', list: list.slice().reverse() } })
      t.eq('unrelated change and edge order leave reuse intact', same.check.stored.reused, ['@c/a'])
      const stale = await usableRecord(first.pool, { ...record, closure: 'a'.repeat(64) }, { handed: record })
      t.ok('direct waiter cannot take over an older dependency set', stale.withheld && !stale.record)
      const missing = await drive({ ...args, dependencies: null })
      t.eq('missing graph forces fresh tests without any publication', [missing.check.stored.supplied, Boolean(missing.check.stored.recordsFile)], [0, false])
      const absent = await drive({ ...args, dependencies: { state: 'read', list: [...list, { module: '@c/z', dependsOn: '@c/absent' }] } })
      t.eq('missing node also forces fresh tests', absent.check.stored.supplied, 0)
      await fs.writeFile(path.join(dir, '@c/z/new.mjs'), 'transitive edit')
      const changed = await drive(args)
      t.eq('same module bytes but a transitive dependency changed', [changed.checksums['@c/a'] === first.checksums['@c/a'], changed.check.stored.supplied, changed.check.stored.fresh], [true, 0, ['@c/a']])
      const [newer] = JSON.parse(await fs.readFile(path.join(changed.runDir, changed.check.stored.recordsFile), 'utf8'))
      t.eq('changed input graph can publish its own answer', await publish(newer), { written: true })
      await put(dir, '@c/a', { ...newer.record, verifiedAt: 'external' })
      t.eq('replaced file loses its proof', (await drive(args)).check.stored.supplied, 0)
    }

    t.section('a change that was tested but never delivered cannot evict a live dependent')
    {
      const { dir } = await project({ ...THREE, '@c/independent': {} })
      const drive = driver(dir)
      const opts = { target: storedTier({ verifyDependencyClosure: true }), modules: ['@c/b'],
        dependencies: { state: 'read', list: [...DEPENDS.dependencies, { module: '@c/a', dependsOn: '@c/z' }] } }
      const records = r => fs.readFile(path.join(r.runDir, r.check.stored.recordsFile), 'utf8').then(JSON.parse)
      const live = await drive(opts)
      const [old] = await records(live)
      const publish = row => writeRecord(live.pool, row, { runId: 'live', lockWaitMs: 0 })
      t.eq('initial pass is saved', await publish(old), { written: true })
      const original = await fs.readFile(liveFile(dir, '@c/b'), 'utf8')
      for (const module of ['@c/a', '@c/z']) {
        const tree = await copyOf(dir)
        await change(module, { 'index.mjs': '// pending\n' })(tree)
        const candidate = await drive({ ...opts, tree, modules: ['@c/b', '@c/independent'] })
        const rows = await records(candidate)
        const b = rows.find(row => row.module === '@c/b')
        t.ok(module + ' changes the inputs of B only', b.checksum === old.checksum && b.closure !== old.closure)
        t.ok(module + ' must reach the live source before publishing B', (await publish(b)).skipped?.includes(module))
        t.eq('the live record survives ' + module, await fs.readFile(liveFile(dir, '@c/b'), 'utf8'), original)
        t.eq('B is still reusable on the live source', (await drive(opts)).check.stored.reused, ['@c/b'])
        if (module === '@c/a') t.eq('an unrelated pass can still be published', await publish(rows.find(row => row.module === '@c/independent')), { written: true })
      }
      t.ok('strict records require the publication evidence', !!(await publish({ ...old, inputs: undefined })).skipped)
    }

    t.section('a newer test of different bytes does not displace a delivered pass')
    {
      const { dir } = await project(THREE)
      const drive = driver(dir)
      const opts = { target: storedTier({ verifyDependencyClosure: true }), modules: ['@c/a'], dependencies: { state: 'read', list: [] } }
      const tree = await copyOf(dir)
      await change('@c/a', { 'index.mjs': '// pending\n' })(tree)
      const read = async r => JSON.parse(await fs.readFile(path.join(r.runDir, r.check.stored.recordsFile), 'utf8'))[0]
      const candidate = await drive({ ...opts, tree })
      const fresh = await read(candidate)
      const later = await read(await drive(opts))
      const publish = row => writeRecord(candidate.pool, row, { runId: 'publication' })
      t.eq('publish later test of old inputs', await publish(later), { written: true })
      const earlier = { ...fresh, testedAt: '2020-01-01T00:00:00Z' }
      t.ok('the earlier result still requires delivery', (await publish(earlier)).skipped?.includes('live source'))
      await fs.copyFile(path.join(tree, '@c/a/index.mjs'), path.join(dir, '@c/a/index.mjs'))
      t.eq('newly delivered inputs may publish their own earlier pass', await publish(earlier), { written: true })
      t.eq('the delivered version is reusable', (await drive(opts)).check.stored.reused, ['@c/a'])
      t.ok('older test of those same inputs still loses', (await publish({ ...earlier, testedAt: '2019-01-01T00:00:00Z' })).skipped?.includes('recent'))
    }

    t.section('the main drive inherits only a reproduced base failure')
    {
      const r = await scenario({ modules: { ...THREE, '@c/b': { broken: 'already broken' } }, reader: true, control: DEPENDS, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('raw failure retained, proven inherited, closure passes', [r.check.result, r.check.modules.proof?.state, gatingResult(r.check, r.engine.run), r.engine.run.status], ['failed', 'inherited', 'passed', 'completed'], JSON.stringify(r.check.modules.proof))
      t.eq('both proof drives name only the failed test', (await r.mock.log()).filter(l => l.startsWith('named')), ['named b/works', 'named b/works'])
      t.eq('the broken module has no saved result', await exists(r.live('@c/b')), false)
      t.ok('inherited test visible in UI and result text', [await rendered('../src/components/issue/ModulesCheck.vue', { check: r.check }), modulesWords(r.check).join(' ')].every(text => text.includes('b/works')))
      const bad = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: change('@c/a', { broken: 'new fault' }) })
      t.eq('a passing base leaves the regression blocked', [bad.check.modules.proof?.state, gatingResult(bad.check, bad.engine.run)], ['unproven', 'failed'])
      t.eq('even a green dependent needs its tested inputs', [await exists(bad.live('@c/a')), await exists(bad.live('@c/b'))], [false, false])
    }
    t.section('all three drives see the same two failing threads and a failed optional collector')
    {
      const tier = storedTier({ finallyCommands: [{ id: 'collect-instance-memory', run: 'exit 1', required: false }] })
      const r = await scenario({ modules: { ...THREE, '@c/b': { broken: 'known' } }, reader: true, tier,
        control: { ...DEPENDS, failureThreads: ['worker', 'admin'] }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      const proof = r.check.modules.proof
      t.eq('two observed failures on the same test can be inherited', [proof?.state, gatingResult(r.check, r.engine.run), r.engine.run.status], ['inherited', 'passed', 'completed'])
      t.ok('the optional collector did fail on each drive', [r.check, proof.candidate, proof.base].every(c => c.commands.some(cmd => cmd.id === 'collect-instance-memory' && !cmd.passed)))
    }

    t.section('the comparison cannot see the running base after the candidate instance was removed')
    for (const mode of ['unavailable', 'temporary', 'replaced']) {
      const root = await temp('proof-stage-')
      const marker = path.join(root, 'reset')
      const afterReset = { temporary: 'rm ' + marker + ' && exit 1', unavailable: 'exit 1', replaced: 'echo changed && exit 0' }[mode]
      const tier = storedTier({
        targeted: { test: '@boilerplate/tooling/named-selftests.sh {{instance}} {{tests}}' },
        test: { ...storedTier().modules.test, run: '@boilerplate/tooling/stage-module-selftest.sh {{instance}} AppOne {{filters}}' },
        load: { id: 'load', run: 'true {{instance}}' }, restart: { id: 'restart', run: 'true {{instance}}' }, ready: { id: 'ready', run: 'true {{instance}}' },
        instance: { root, max: 1, create: { run: 'mkdir {{instance}}' }, start: { run: 'true {{instance}}' },
          destroy: { run: 'rmdir {{instance}} && touch ' + marker },
          baseIdentity: 'if test -e ' + marker + '; then ' + afterReset + '; fi; echo initial' }
      })
      tier.retryFailed = 1
      const r = await scenario({ modules: { ...THREE, '@c/b': { broken: 'known' } }, reader: true, control: DEPENDS, tier,
        edit: change('@c/a', { 'x.mjs': '1\n' }) })
      await destroyRunInstances(r.engine.runId, { reason: 'proof-test-finished' })
      const run = r.engine.run
      const proof = r.check.modules.proof
      const history = run.checkHistory.at(-1)
      t.eq(mode + ' never repeats the whole drive or asks the author to edit', [run.checkHistory.length, r.prompts.filter(p => p.who === 'author').length], [1, 1])
      t.eq(mode + ' only retries an unavailable observation once', [proof.retry?.step ?? null, history.runs.length], mode === 'replaced' ? [null, 3] : ['base', 4])
      if (mode === 'temporary') {
        t.eq('only a new complete proof can pass', [proof.state, history.gating, run.status], ['inherited', 'passed', 'completed'])
        t.ok('the two attempts have separate evidence', proof.retry.dir !== proof.base.dir)
      } else {
        t.eq(mode + ' leaves delivery blocked and no repeated pattern', [run.blockedReason, history.gating, history.inconclusive, !!history.failurePattern, proof.reason],
          ['checks-inconclusive', 'failed', true, false, mode === 'replaced' ? 'stage-base-changed' : 'unavailable'])
        t.ok(mode + ' says the comparison was interrupted', explainRun(run).headline.includes('comparison was interrupted') &&
          modulesWords(r.check).join(' ').includes('inconclusive') && (await rendered('../src/components/issue/ModulesCheck.vue', { check: r.check })).includes('Comparison interrupted'))
      }
    }

    t.section('the answer is read strictly: what does not match is refused with its reason, and a stated failure is kept')
    {
      const report = (tests) => `== /i/runtime/selftest.report\n${JSON.stringify(tests)}\n`
      const line = (v, tests = []) => `log\n== /i/runtime/module.testresults\n${typeof v === 'string' ? v : JSON.stringify({ schema: 'module-testresults-set/v1', ...v })}\n${report(tests)}`
      const ran = (module) => ({ test: `${module.split('/')[1]}/works`, module, ms: 1, thread: 'worker' })
      const taken = (module) => ({ test: `${module.split('/')[1]}/works`, module, skipped: true, reason: 'reused: passed', reused: { verifiedAt: 'x', ms: 1 } })
      const r = recordOf('@c/a', 'one')
      const read = (a) => [a.state, [...a.reused], [...a.records.keys()]]
      t.eq('the report marks the tests of the supplied record as reused', read(readAnswer(line({ records: {}, failed: {} }, [taken('@c/a')]), [r])), ['valid', ['@c/a'], ['@c/a']])
      t.eq('a fresh record is not reuse', read(readAnswer(line({ records: { '@c/a': recordOf('@c/a', 'two') }, failed: {} }, [ran('@c/a'), { ...ran('@c/a'), thread: 'admin' }]), [r])), ['valid', [], ['@c/a']])
      t.eq('a supplied record of a module that has no test any more: neither reused nor passed', read(readAnswer(line({ records: {}, failed: {} }, [{ test: 'a/no-selftests', module: '@c/a' }]), [r])), ['valid', [], []])
      const skippedItself = { ...ran('@c/a'), skipped: true, selfSkipped: true, reason: 'needs a camera' }
      t.eq('a supplied record of a module whose test skipped itself: neither reused nor passed', read(readAnswer(line({ records: {}, failed: {} }, [skippedItself]), [r])), ['valid', [], []])
      t.eq('a skip without the test\'s own word or without a reason explains nothing', [{ selfSkipped: undefined }, { reason: '' }].map((x) => readAnswer(line({ records: {}, failed: {} }, [{ ...skippedItself, ...x }]), [r]).state), ['unreadable', 'unreadable'])
      t.eq('a skip beside a failure clears nothing', readAnswer(line({ records: {}, failed: {} }, [skippedItself, { ...ran('@c/a'), thread: 'admin', error: 'broken' }]), [r]).state, 'unreadable')
      const aborted = { ...ran('@c/a'), thread: 'admin', skipped: true, reason: 'not run: run cancelled' }
      t.eq('one thread skipped itself, the other was stopped', readAnswer(line({ records: {}, failed: {} }, [skippedItself, aborted]), [r]).state, 'unreadable')
      t.eq('a heavy test that the record does not hold is no contradiction', readAnswer(line({ records: {}, failed: {} }, [skippedItself, { ...aborted, test: 'a/heavy' }]), [r]).state, 'valid')
      t.eq('one test both skipped and reused', readAnswer(line({ records: {}, failed: {} }, [skippedItself, taken('@c/a')]), [r]).state, 'unreadable')
      for (const own of [{ selfSkipped: true, reason: 'needs a camera' }, { reason: 'not run: run cancelled' }]) {
        t.eq('a new record beside a tree-wide test that did not run: ' + own.reason, readAnswer(line({ records: { '@c/a': recordOf('@c/a', 'two') }, failed: {} }, [ran('@c/a'), { ...ran('@c/a'), thread: 'admin' }, { test: 'a/tree', module: '@c/a', thread: 'worker', treeWide: true, skipped: true, ...own }]), [r]).state, 'unreadable')
      }
      for (const [reason, unaccounted] of [['failed: a/works', false], ['failed: a/works; did not run: a/other on worker', true]]) {
        const answer = readAnswer(line({ records: {}, failed: { '@c/a': reason } }, [{ ...ran('@c/a'), error: 'broken' }]), [r])
        t.eq(`${reason}: whether the failure can be inherited`, [answer.state, Boolean(answer.unaccounted)], ['valid', unaccounted])
      }
      t.eq('one row both skipped itself and reused', readAnswer(line({ records: {}, failed: {} }, [{ ...skippedItself, reused: { verifiedAt: 'x', ms: 1 } }]), [r]).state, 'unreadable')
      t.eq('a new record of two threads and a pass that names none', readAnswer(line({ records: { '@c/a': recordOf('@c/a', 'two') }, failed: {} }, [{ ...ran('@c/a'), thread: undefined }]), [r]).state, 'unreadable')
      t.eq('a reused module whose own tree-wide test did not run', readAnswer(line({ records: {}, failed: {} }, [taken('@c/a'), { ...aborted, test: 'a/tree', treeWide: true }]), [r]).state, 'unreadable')
      t.eq('a new pass of a test that one thread skipped', readAnswer(line({ records: { '@c/a': recordOf('@c/a', 'two') }, failed: {} }, [ran('@c/a'), { ...ran('@c/a'), thread: 'admin' }, { ...aborted, thread: 'fox' }]), [r]).state, 'unreadable')
      t.eq('null, no line, a line with nothing after it', [readAnswer(line('null')).state, readAnswer('nothing').state, readAnswer('== /i/runtime/module.testresults\n').state], ['null', 'missing', 'missing'])
      const empty = { records: {}, failed: {} }
      for (const [label, result] of [['no pass', { result: 'fail', threads: ['worker'] }], ['empty threads', { result: 'pass', threads: [] }], ['negative duration', { result: 'pass', threads: ['worker'], ms: -1 }]]) {
        const answer = { ...empty, records: { '@c/a': { ...r, tests: { 'a/works': result } } } }
        t.eq(label, readAnswer(line(answer, [ran('@c/a')])).state, 'unreadable')
      }
      const fresh = { ...empty, records: { '@c/a': r } }
      t.eq('pass missing a declared thread', readAnswer(line(fresh, [ran('@c/a')])).state, 'unreadable')
      t.eq('test not in supplied record', readAnswer(line(empty, [{ ...taken('@c/a'), test: 'a/missing' }]), [r]).state, 'unreadable')
      t.eq('contradictory failure and reuse', readAnswer(line(empty, [{ ...taken('@c/a'), error: 'failure' }]), [r]).state, 'unreadable')
      t.eq('no observed tests in a returned pass', readAnswer(line(fresh)).state, 'unreadable')
      for (const [label, text, supplied] of [['another version', line({ ...empty, schema: 'module-testresults-set/v9' })], ['no JSON', line('{oops')], ['two answers', line(empty) + line(empty)],
        ['an unknown field', line({ ...empty, more: 1 })], ['lists in place of objects by module', line({ records: [], failed: [] })], ['a record without a content', line({ ...empty, records: { '@c/a': { schema: 'module-testresults/v1', module: '@c/a' } } })],
        ['a record under another module', line({ ...empty, records: { '@c/b': r } })], ['a supplied record nobody answers for', line(empty), [r]],
        ['a reuse nobody supplied (auditor-1-I1-09)', line(empty, [taken('@c/a')])], ['a reuse beside a fresh record', line({ ...empty, records: { '@c/a': r } }, [taken('@c/a')]), [r]]]) {
        const a = readAnswer(text, supplied)
        t.ok(`unreadable: ${label}`, a.state === 'unreadable' && a.reason.length > 10 && !a.records.size, a.reason)
      }
      const partly = readAnswer(line({ records: {}, failed: { '@c/b': 'failed: b/works', '@c/d': 'did not run: d/x, d/y' }, more: 1 }))
      t.eq('a well-formed failed entry beside an unknown field still counts', [partly.state, partly.failed.map((f) => [f.module, f.test ?? null])], ['unreadable', [['@c/b', 'b/works'], ['@c/d', null]]])
    }

    t.section('a seat-written testresults.json changes nothing, and neither does the panel\'s own write in the live source (AC4, AC13)')
    {
      const { dir } = await project(THREE)
      const ws = { path: dir, isolation: 'git-worktree', resultCollections: ['@c'] }
      const print = async () => (await fingerprint(dir, { projection: candidateProjection(ws) })).fingerprint
      const workspace = { source: { path: dir }, symlinks: null, base: {}, baseCommit: null }
      const baseline = new Map()
      const destination = async () => (await destinationFingerprint(workspace, baseline)).fingerprint
      const read = async () => ({ candidate: await print(), destination: await destination(), checksum: await liveChecksum(await liveModuleDir(dir, '@c/a'), '@c/a'), overlap: await checkoutPaths(dir), locks: await readPoolLocks('pool'), stale: (await sourceState()).sourceChangedAt })
      const before = await read()
      await put(dir, '@c/a', recordOf('@c/a', 'forged'))
      t.eq('candidate and destination fingerprint, module checksum, overlap, locks and the stale-code reading are what they were', await read(), before)
      t.ok('git ignores it', !(await sh('git', ['-C', dir, 'status', '--porcelain'])).stdout.includes('testresults'))
      t.ok('a file of that name elsewhere is ordinary source', (await (async () => { await fs.writeFile(path.join(dir, 'testresults.json'), '{}'); return print() })()) !== before.candidate)
    }

    t.section('a run: the records go to the drive in the configured command, the delivered pass is written back, the next run reuses it (AC3, AC5, AC9)')
    const first = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: async (ws) => { await change('@c/a', { 'x.mjs': 'export {}\n' })(ws); await put(ws, '@c/b', recordOf('@c/b', await identityIn(ws, '@c/b'))) } })
    {
      const { check, live, mock, f } = first
      t.eq('completed, delivered', [first.engine.run.status, Boolean(first.engine.run.delivery?.completedAt)], ['completed', true], first.engine.run.blockedReason ?? check?.error)
      t.eq('one drive, with the option before the modules; the seat\'s own record of @c/b was not given', await mock.log(), ['results - @c/a @c/b'])
      t.eq('both tested fresh', [check.stored.mode, check.stored.answer.state, check.stored.fresh, check.stored.reused], ['results', 'valid', ['@c/a', '@c/b'], []])
      t.eq('written for both, and only them', [first.engine.run.delivery.moduleResults, await exists(live('@c/z'))], [{ written: ['@c/a', '@c/b'], skipped: [] }, false])
      t.eq('each describes the content that was tested', JSON.parse(await fs.readFile(live('@c/a'), 'utf8')).content, await identityIn(f.projectPath, '@c/a'))
      t.eq('the source shows no new file but the change', (await sh('git', ['-C', f.projectPath, 'status', '--porcelain', '--untracked-files=all'])).stdout.trim(), '?? @c/a/x.mjs')
      t.ok('the delivered change names no stored result', !first.engine.run.delivery.changedPaths.some((p) => p.endsWith('testresults.json')), first.engine.run.delivery.changedPaths.join())
      const second = await scenario({ f: { projectPath: f.projectPath, mock, pool: first.pool }, reader: true, control: DEPENDS, edit: change('@c/a', { 'y.txt': 'more\n' }) })
      t.eq('the next run withholds changed @c/a before testing and reuses @c/b', [await mock.log(), second.check.stored.reused, second.check.stored.fresh], [['results @c/b @c/a @c/b'], ['@c/b'], ['@c/a']])
      t.eq('its time is saved, the rest expected', [second.check.stored.saved, second.check.stored.expected], [{ ms: 1000, unknown: 0 }, { ms: 1000, unknown: 0 }])
      const page = await rendered('../src/components/issue/ModulesCheck.vue', { check: second.check })
      t.ok('the page: reused and fresh, the times, and thread runs on a line of their own', ['Tests 2 fresh · 1 reused · 0 skipped · 0 failed', 'Thread runs 4 ran · 2 reused', 'Test time 1 s expected · 1 s saved', 'Reused @c/b', '@c/b direct dependent of @c/a'].every((x) => page.includes(x)), page)
      t.eq('tests and thread runs are counted apart', [second.check.stored.tests, second.check.stored.threadRuns], [{ fresh: 2, reused: 1, skipped: 0, failed: 0 }, { ran: 4, reused: 2 }])
      t.eq('the seats and the report read the same', ((m) => [m.scope.modules, m.stored.reused])(checkSummary(second.check).modules), [[{ module: '@c/a', reasons: ['changed by the revision'] }, { module: '@c/b', reasons: ['direct dependent of @c/a'] }], ['@c/b']])
    }

    t.section('an undelivered drive preserves passes for unchanged live modules only')
    {
      const r = await scenario({ modules: THREE, reader: true, control: DEPENDS, confirm: false, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('a dependent of an undelivered module waits too', [r.check.stored.answer.state, Boolean(r.engine.run.delivery?.completedAt), await exists(r.live('@c/a')), await exists(r.live('@c/b'))], ['valid', false, false, false], r.engine.run.status)
      t.ok('the record names the pending dependency', r.check.modules.saved.skipped.some(s => s.module === '@c/b' && s.reason.includes('@c/a')))
    }

    t.section('a module the live source changed meanwhile gets no record (AC5)')
    {
      const r = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: async (ws) => change('@c/a', { 'x.mjs': '1\n' })(ws),
        before: async (engine, f) => { const real = engine.deliveryProvider; engine.deliveryProvider = { ...real, deliver: async (args) => { await fs.writeFile(path.join(f.projectPath, '@c/b/index.mjs'), '// moved\n'); return real.deliver(args) } } } })
      t.eq('@c/a is written, @c/b is not, with the reason', [r.engine.run.delivery.moduleResults.written, r.engine.run.delivery.moduleResults.skipped], [['@c/a'], [{ module: '@c/b', reason: 'the module in the live source is not the one that was tested' }]])
    }

    t.section('a legacy framework: the same command, the same gate, no claim, no record, no wider scope (AC11)')
    {
      const r = await scenario({ modules: THREE, results: false, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('completed on one plain drive of the affected module', [r.engine.run.status, await r.mock.log()], ['completed', ['plain - @c/a']], r.check?.error)
      t.eq('nothing of stored results on the check or the delivery', [r.check.stored, r.check.modules.extra, r.engine.run.delivery.moduleResults, r.check.modules.affected.dependents], [undefined, undefined, undefined, undefined])
      t.ok('said on the scope', r.check.modules.scope.options.storedResults === 'not supported' && /does not take --results/.test(r.check.modules.scope.options.reason), JSON.stringify(r.check.modules.scope.options))
      t.eq('its command is byte for byte the configured one', r.check.commands.find((c) => c.id === 'module-selftest-1').run, '@boilerplate/tooling/stage-module-selftest.sh /inst AppOne \'@c/a\'')
    }

    t.section('a module of the composing application in the answer: not stored, and no reason to refuse the others')
    {
      const r = await scenario({ modules: THREE, reader: true, control: { ...DEPENDS, answer: 'foreign' }, edit: change('@c/a', { 'foreign.txt': '1\n' }) })
      t.eq('one drive with the option, and its answer stands', [await r.mock.log(), r.check.stored.answer.state, r.check.stored.fresh], [['results - @c/a @c/b'], 'valid', ['@c/a', '@c/b']], r.check.stored.answer.reason)
      t.eq('only the modules of the tree are written', r.engine.run.delivery.moduleResults, { written: ['@c/a', '@c/b'], skipped: [] })
    }

    t.section('an answer that proves nothing never passes: a plain drive decides, on the first drive too (AC10; auditor-1-04, 05, 09)')
    for (const [answer, state] of [['version', 'unreadable'], ['garbage', 'unreadable'], ['missing', 'missing'], ['mismatch', 'mismatch']]) {
      const r = await scenario({ modules: THREE, reader: true, control: { ...DEPENDS, answer }, edit: change('@c/a', { [`${answer}.txt`]: '1\n' }) })
      t.eq(`${answer}: no record was supplied, yet the drive ran again without the option`, await r.mock.log(), ['results - @c/a @c/b', 'plain - @c/a @c/b'])
      t.eq(`${answer}: the plain drive's report gates, the reason and the rejected drive are on record`, [r.engine.run.status, r.check.stored.mode, r.check.stored.fallback.state, r.check.attempts.length, r.engine.run.delivery.moduleResults ?? null], ['completed', 'plain', state, 1, null])
      t.ok(`${answer}: shown`, checkSummary(r.check).modules.stored.fallback.reason.length > 10 && r.events.some((e) => e.type === 'stored-results-rejected'), checkSummary(r.check).modules.stored.fallback.reason)
      if (answer === 'mismatch') {
        t.ok('input mismatch stays local to the run', r.engine.run.modules.plain?.reason.includes('input identity'))
        t.eq('no mismatched result was saved', [await exists(r.live('@c/a')), await exists(r.live('@c/b'))], [false, false])
        const again = await scenario({ f: { projectPath: r.f.projectPath, mock: r.mock, pool: r.pool }, reader: true, control: DEPENDS, edit: change('@c/a', { 'again.txt': '1\n' }) })
        t.eq('a later run with the same script still uses stored results', [await r.mock.log(), again.check.stored.mode], [['results - @c/a @c/b'], 'results'])
      }
      if (answer === 'version') {
        // The script's text is this fixture's own (it names its control directory), so another fixture is not affected.
        const again = await scenario({ f: { projectPath: r.f.projectPath, mock: r.mock, pool: r.pool }, reader: true, control: { ...DEPENDS, answer }, edit: change('@c/a', { 'again.txt': '1\n' }) })
        t.eq('the next run with that script goes straight to the plain drive, saying why', [await r.mock.log(), again.check.stored.mode, /version/.test(again.check.stored.reason), Boolean(again.check.stored.since)], [['plain - @c/a @c/b'], 'plain', true, true])
      }
    }
    {
      const none = await scenario({ modules: THREE, reader: true, control: { ...DEPENDS, answer: 'null' }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('null with no record supplied: the report decides, nothing is kept', [await none.mock.log(), none.engine.run.status, none.check.stored.answer.state, none.engine.run.delivery.moduleResults ?? null], [['results - @c/a @c/b'], 'completed', 'null', null])
      const some = await scenario({ modules: THREE, reader: true, control: { ...DEPENDS, answer: 'null' }, edit: change('@c/a', { 'x.mjs': '1\n' }), before: async (_e, f) => put(f.projectPath, '@c/b', recordOf('@c/b', await identityIn(f.projectPath, '@c/b'))) })
      t.eq('null with a record supplied: nothing says it was used, so a plain drive follows', await some.mock.log(), ['results @c/b @c/a @c/b', 'plain - @c/a @c/b'])
      const failing = await scenario({ modules: THREE, reader: true, control: { ...DEPENDS, answer: 'missing' }, edit: async (ws, round) => { await change('@c/a', { 'x.mjs': `${round}\n` })(ws); if (round === 0) await change('@c/a', { broken: '1\n' })(ws); else await fs.rm(path.join(ws, '@c/a/broken'), { force: true }) } })
      const beforeRepair = (await failing.mock.log()).slice(0, 2)
      t.ok('a failed test with a missing answer goes to the author after that one drive', beforeRepair[0] === 'results - @c/a @c/b' && beforeRepair[1].startsWith('named'), beforeRepair.join(' | '))
      t.ok('as a failed test, not driven twice', failing.events.some((e) => e.type === 'checks-retry-skipped' && e.reason === 'tests-failed') && failing.engine.run.status === 'completed', failing.engine.run.blockedReason)
    }

    t.section('three different states: proven zero work, nothing affected, no result; testedNothing still blocks (AC9)')
    {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      await put(dir, '@c/a', recordOf('@c/a', await identityIn(dir, '@c/a')))
      await put(dir, '@c/b', recordOf('@c/b', await identityIn(dir, '@c/b')))
      const { modulesSelftestFailures } = await import('../server/runtime/modules-tier.mjs')
      const judged = async ({ check, runDir }, target = storedTier()) => {
        const driven = modulesDrive(target, { affected: { modules: ['@c/a'], core: null }, files: [] }).target
        const { failures, unreadable } = await modulesSelftestFailures({ runDir, target: driven, check })
        return { ...check, tier: 'modules', modules: { tests: [{ id: 'module-selftest-1', slot: 'test', filters: ['@c/a'] }], selftestFailures: failures, ...(unreadable.length ? { reportUnreadable: unreadable } : {}) } }
      }
      const all = await judged(await drive({ modules: ['@c/a', '@c/b'] }))
      t.eq('every module reused beside the tree-wide test: passes, and is not testedNothing', [all.stored.reused, gatingResult(all, {}), testedNothing(all)], [['@c/a', '@c/b'], 'passed', false])
      await f.set({ noTreewide: true })
      const empty = await judged(await drive({ modules: ['@c/a', '@c/b'] }))
      t.eq('every module reused and no test ran: proved nothing, blocks', [gatingResult(empty, {}), testedNothing(empty)], ['failed', true])
      t.ok('in its own words', /every module was reused and no test ran/.test(gateReason(empty, {})), gateReason(empty, {}))
      t.eq('nothing affected runs no test command at all', modulesDrive(storedTier(), { affected: { modules: [], core: null }, files: [] }).plan.tests, [])
    }

    t.section('which content a record describes is the framework\'s word; what failed is voided and tested again (AC6; auditor-1-02, auditor-2-F4)')
    {
      // A is what the file describes; the live module moved to B.
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      const treeA = await copyOf(dir)
      const A = await identityIn(dir, '@c/a')
      await put(dir, '@c/a', recordOf('@c/a', A))
      await fs.writeFile(path.join(dir, '@c/a/broken'), 'B fails\n')
      const b = await drive({ modules: ['@c/a'] })
      t.eq('live moved A to B: failed B keeps A\'s record', [b.check.stored.voided, await exists(liveFile(dir, '@c/a'))], [[{ module: '@c/a', reason: 'failed', file: 'other-content' }], true])
      await drive({ tree: treeA, modules: ['@c/a'] })
      t.eq('A itself is still reused', await given(f), 'results @c/a @c/a')
      // The same content A, failing for a reason outside the module.
      await fs.mkdir(path.join(treeA, '@c/z/breaks'), { recursive: true })
      await fs.writeFile(path.join(treeA, '@c/z/breaks/a'), '')
      await fs.rm(liveFile(dir, '@c/a'))
      const failedA = await drive({ tree: treeA, modules: ['@c/a'] })
      t.eq('A fails while no file is there: voided', failedA.check.stored.voided, [{ module: '@c/a', reason: 'failed', file: 'none' }])
      await put(dir, '@c/a', recordOf('@c/a', A))
      await fs.rm(path.join(treeA, '@c/z/breaks'), { recursive: true })
      const back = await drive({ tree: treeA, modules: ['@c/a'] })
      t.eq('return to A is tested again', [await given(f), back.check.stored.withheld.map((w) => [w.module, /failed at/.test(w.reason)])], ['results - @c/a', [['@c/a', true]]])

      const second = await project(THREE)
      const drive2 = driver(second.dir)
      const tree = await copyOf(second.dir)
      await put(second.dir, '@c/a', recordOf('@c/a', await identityIn(second.dir, '@c/a')))
      await fs.writeFile(path.join(second.dir, '@c/a/index.mjs'), '// moved on\n')
      await fs.mkdir(path.join(tree, '@c/z/breaks'), { recursive: true })
      await fs.writeFile(path.join(tree, '@c/z/breaks/a'), '')
      await second.f.set({})
      // Withheld or not, the record of A must go once A failed: make the framework test it by another record identity first.
      const plain = await drive2({ tree, modules: ['@c/a'], mode: 'plain', target: storedTier() })
      t.eq('failed A after the move removes it, though the live module is another', [plain.check.stored.voided, await exists(liveFile(second.dir, '@c/a'))], [[{ module: '@c/a', reason: 'failed', file: 'removed' }], false])

      await fs.writeFile(liveFile(second.dir, '@c/b'), JSON.stringify({ schema: 'module-testresults/v1', module: '@c/b' }))
      const unreadable = await drive2({ modules: ['@c/b'] })
      t.eq('unreadable identity: not used, not deleted, shown', [await given(second.f), await exists(liveFile(second.dir, '@c/b')), /states no content identity/.test(unreadable.check.stored.withheld[0].reason)], ['results - @c/b', true, true])
    }

    t.section('an interruption: the reader\'s identity finds a record the panel did not write (auditor-1-02)')
    for (const [label, { contents, other = false }, expected] of [
      ['interruption with an externally written record: removed', { contents: true }, ['removed', false]],
      ['same, record of other content: kept', { contents: true, other: true }, ['other-content', true]],
      ['same, reader without contents: kept, withheld, shown', { contents: false }, ['unproven', true]]]) {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      await put(dir, '@c/a', recordOf('@c/a', other ? 'content-of-something-else' : await identityIn(dir, '@c/a')))
      await f.hold()
      const controller = new AbortController()
      const running = drive({ modules: ['@c/a'], signal: controller.signal, contents })
      await until('the test command to run', f.started)
      controller.abort()
      const { check } = await running
      await f.go()
      t.eq(label, [check.stored.voided.map((v) => [v.reason, v.file]), await exists(liveFile(dir, '@c/a'))], [[['interrupted', expected[0]]], expected[1]])
      t.eq(`${label} — the claim is gone`, standingClaims(), [])
      if (!contents) {
        t.ok('the report names the file', check.stored.voided[0].path.endsWith('@c/a/testresults.json'))
        await f.set({})
        await drive({ modules: ['@c/a'] })
        t.eq('and the panel itself does not use it', await given(f), 'results - @c/a')
      }
    }
    {
      const { dir } = await project(THREE)
      const identity = await identityIn(dir, '@c/a')
      await put(dir, '@c/a', recordOf('@c/a', identity))
      const module = { module: '@c/a', dir: await liveModuleDir(dir, '@c/a'), checksum: await liveChecksum(await liveModuleDir(dir, '@c/a'), '@c/a'), identity }
      await beginTesting('dead-pool', [module], { runId: 'gone' })
      t.eq('a living owner\'s test is left alone', [await sweepTesting(), await exists(liveFile(dir, '@c/a'))], [[], true])
      const crypto = await import('node:crypto')
      const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24)
      const file = path.join(locksRoot(), hash('dead-pool'), 'content', `${hash(module.dir)}.json`)
      const state = JSON.parse(await fs.readFile(file, 'utf8'))
      state.testing[0].owner.processStartedAt = '1'
      await fs.writeFile(file, JSON.stringify(state))
      t.eq('panel dies during the test: removed at the next start', [(await sweepTesting()).map((v) => [v.module, v.file]), await exists(liveFile(dir, '@c/a'))], [[['@c/a', 'removed']], false])
      await put(dir, '@c/a', recordOf('@c/a', identity))
      t.ok('and voided from then on', /interrupted/.test((await usableRecord('dead-pool', module)).withheld))
    }

    t.section('over SSH, as the stage is reached: the set lies beside the candidate and goes with it; an interrupted command is stopped before its claim goes (AC3, AC7)')
    {
      const shimDir = await temp('stored-shim-')
      const manager = await installRemoteManager(shimDir)
      await fs.mkdir(path.join(shimDir, 'units'))
      await fs.writeFile(path.join(shimDir, 'units', 'no-fence'), '')
      const shim = path.join(shimDir, 'ssh')
      await fs.writeFile(shim, ['#!/bin/sh', manager, 'for last; do :; done', 'exec /bin/sh -c "$last"'].join('\n') + '\n', { mode: 0o755 })
      const saved = { bin: process.env.DEVPANEL_SSH_BIN, host: process.env.STORED_TEST_HOST }
      process.env.DEVPANEL_SSH_BIN = shim; process.env.STORED_TEST_HOST = 'shim'
      try {
        const { dir, f } = await project(THREE)
        const drive = driver(dir)
        const ssh = { hostRef: 'env:STORED_TEST_HOST', workdir: await temp('stored-remote-') }
        await put(dir, '@c/a', recordOf('@c/a', await identityIn(dir, '@c/a')))
        const passed = await drive({ modules: ['@c/a', '@c/b'], ssh })
        t.eq('the record is given and reused', [passed.check.result, await f.log(), passed.check.stored.reused, passed.check.stored.fresh], ['passed', ['results @c/a @c/a @c/b'], ['@c/a'], ['@c/b']], passed.check.error)
        t.ok('the file is named beside the candidate directory, outside it', /--results='[^']*\/devpanel-check-[0-9a-f-]+\.[0-9a-f]+\.results\.json' /.test(passed.check.commands.find((c) => c.id === 'module-selftest-1').run), passed.check.commands.find((c) => c.id === 'module-selftest-1')?.run)
        t.eq('the candidate arrived as the revision and nothing more, and nothing is left on the stage', [passed.check.materialization.beforeCommands, await fs.readdir(ssh.workdir)], [{ modified: 0, deleted: 0, added: 0, reappeared: 0 }, []])
        await f.hold()
        const controller = new AbortController()
        const running = drive({ modules: ['@c/a'], ssh, signal: controller.signal })
        await until('the remote test to run', f.started)
        t.eq('its content is claimed while it runs', standingClaims().map((h) => h.kind), ['modules'])
        controller.abort()
        const cut = (await running).check
        await f.go()
        t.eq('cancelled: stopped on the stage, voided, and the claim is gone', [cut.materialization.remoteTermination?.confirmed, cut.stored.voided.map((v) => [v.module, v.reason, v.file]), standingClaims()], [true, [['@c/a', 'interrupted', 'removed']], []], cut.error)
        t.eq('nothing is left on the stage', await fs.readdir(ssh.workdir), [])
      } finally {
        for (const [key, value] of [['DEVPANEL_SSH_BIN', saved.bin], ['STORED_TEST_HOST', saved.host]]) if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
    }

    t.section('two runs never test one content at once; the second takes the first\'s result or tests itself (AC7)')
    {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      const waits = []
      const note = async (w) => { waits.push([w.phase, w.reason, w.holders?.map((h) => [h.runId, h.kind])]) }
      const pair = async (one, two, between = async () => {}) => {
        waits.length = 0
        await f.clear()
        await f.hold()
        const a = drive({ runId: 'holder', ...one })
        await until('the holder to test', f.started)
        const b = drive({ runId: 'waiter', onDriveWait: note, ...two })
        await until('the waiter to wait', () => waits.length)
        const during = (await f.log()).length
        await between()
        await f.go()
        await f.set({})
        return { during, a: await a, b: await b, log: await f.log() }
      }
      const passed = await pair({ modules: ['@c/a', '@c/b'] }, { modules: ['@c/b', '@c/z'] })
      t.eq('while the first tests, the second has started nothing', passed.during, 1)
      t.eq('it waited, told who holds it, and that ended', waits, [['start', 'module-content', [['holder', 'modules']]], ['end', 'module-content', undefined]])
      t.eq('then it is given the shared module\'s pass and tests the rest', [passed.log, passed.b.check.stored.reused], [['results - @c/a @c/b', 'results @c/b @c/b @c/z'], ['@c/b']])
      t.ok('the run says whom it waits for, and why', /run one, whose check is testing the other modules of its tree/.test(contentWaitStanding({ since: '2026-01-01T00:00:00Z', holders: [{ runId: 'one', kind: 'extra' }] }).detail))
      t.eq('no result file was written for that', await exists(liveFile(dir, '@c/b')), false)

      const broken = await copyOf(dir)
      await fs.mkdir(path.join(broken, '@c/z/breaks'), { recursive: true })
      await fs.writeFile(path.join(broken, '@c/z/breaks/b'), '')
      const failed = await pair({ tree: broken, modules: ['@c/b'] }, { modules: ['@c/b'] })
      t.eq('the first fails: the second tests the module itself', [failed.a.check.result, failed.log[1], failed.b.check.stored.fresh], ['failed', 'results - @c/b', ['@c/b']])

      const controller = new AbortController()
      const cancelled = await pair({ modules: ['@c/b'], signal: controller.signal }, { modules: ['@c/b'] }, async () => controller.abort())
      t.eq('the first is cancelled: the second tests it itself', [cancelled.a.check.error, cancelled.b.check.result], ['cancelled', 'passed'])

      const waiter = new AbortController()
      const stopped = await pair({ modules: ['@c/b'] }, { modules: ['@c/b'], signal: waiter.signal }, async () => { waiter.abort(); await until('the wait to end', () => waits.length === 2) })
      t.eq('waiter cancelled: it ends at once, tested nothing and voids nothing', [stopped.b.check.error, stopped.b.check.stored.tested, stopped.b.check.stored.voided, stopped.log.length], ['cancelled', false, undefined, 1])

      const other = await pair({ modules: ['@c/a'], kind: 'extra' }, { tests: ['b/works'], kind: 'targeted', attribution: { modules: ['@c/a'], checksums: {} } })
      t.eq('targeted against ordinary: a named test waits for its module too, and takes no record', [other.during, other.log[1], other.b.check.result], [1, 'named b/works', 'passed'])
      t.eq('a wait for another run\'s extra drive says so', [waits[0][2], other.b.check.stored.waited.for], [[['holder', 'extra']], [{ runId: 'holder', kind: 'extra' }]])
    }

    t.section('a holder that failed or was cancelled settles its content before any other drive can take its record (AC6, AC7; auditor-2-I1-01, auditor-1-I1-02)')
    for (const how of ['failed', 'cancelled']) {
      for (const kind of ['targeted', 'modules']) {
        const { dir, f } = await project(THREE)
        const drive = driver(dir)
        const collecting = path.join(await temp('stored-collect-'), 'began')
        // A collector keeps the holder's drive open after its tests: the time in which its record must not be taken.
        const target = storedTier({ finallyCommands: [{ id: 'collect', run: `touch '${collecting}'; sleep 0.6`, required: false }] })
        // The content of @c/b is the same in both trees; it fails in this one for a reason outside the module.
        const tree = await copyOf(dir)
        if (how === 'failed') {
          await fs.mkdir(path.join(tree, '@c/z/breaks'), { recursive: true })
          await fs.writeFile(path.join(tree, '@c/z/breaks/b'), '')
        }
        const controller = new AbortController()
        await f.hold()
        const holder = drive({ tree, target, kind, runId: 'holder', signal: controller.signal, ...(kind === 'targeted' ? { tests: ['b/works'], attribution: { modules: ['@c/b'], checksums: {} } } : { modules: ['@c/b'] }) })
        await until('the holder to test', f.started)
        // A pass of that content stands in the live source, as another delivery left it.
        await put(dir, '@c/b', recordOf('@c/b', await identityIn(dir, '@c/b')))
        let waits = 0
        const waiter = drive({ modules: ['@c/b'], runId: 'waiter', onDriveWait: async () => { waits++ } })
        await until('the waiter to wait', () => waits)
        if (how === 'cancelled') controller.abort()
        await f.go()
        await until('the holder to collect', () => exists(collecting))
        const between = drive({ modules: ['@c/b'], runId: 'between' })
        const [h, w, b] = await Promise.all([holder, waiter, between])
        const label = `${kind === 'targeted' ? 'targeted' : 'ordinary'} holder ${how}`
        t.eq(`${label}: the old pass was voided and is gone`, h.check.stored.voided.filter((v) => v.file !== 'none').map((v) => [v.module, v.reason, v.file]), [['@c/b', how === 'failed' ? 'failed' : 'interrupted', 'removed']])
        // Whichever of the two comes first is given nothing and tests; the other may take that new pass.
        t.eq(`${label}: the waiter and a drive begun in between both waited and passed`, [w, b].map((d) => [d.check.result, Boolean(d.check.stored.waited)]), [['passed', true], ['passed', true]])
        t.eq(`${label}: the content was tested again, once, with no record given`, (await f.log()).filter((l) => l === 'results - @c/b').length, kind === 'modules' ? 2 : 1, (await f.log()).join(' | '))
        t.eq(`${label}: every claim is gone`, standingClaims(), [])
      }
    }

    t.section('a waiter of two holders hears every drive that ends meanwhile: the last word on a content counts (AC6, AC7; auditor-1-I2-01)')
    {
      const at = (checksum) => ({ dir: `/w-${process.pid}`, checksum })
      const pass = (n) => ({ record: { n }, testedAt: `2026-01-01T00:00:0${n}Z` })
      const run = async (last) => {
        const b = await claimContents([at('b')], { holder: 'b' })
        const c = await claimContents([at('c')], { holder: 'c' })
        const waiter = claimContents([at('b'), at('c')], { holder: 'waiter' })
        await new Promise((resolve) => setImmediate(resolve))
        b.release(new Map([[claimKey(at('b')), pass(1)]]))
        // Takes the content the first holder let go, while the waiter still waits for the second.
        const between = await claimContents([at('b')], { holder: 'between' })
        between.release(last ? new Map([[claimKey(at('b')), last]]) : undefined)
        c.release(new Map([[claimKey(at('c')), pass(2)]]))
        const w = await waiter
        w.release()
        return [w.handed.get(claimKey(at('b'))) ?? null, w.handed.get(claimKey(at('c')))]
      }
      t.eq('a drive between failed: the earlier pass is not handed on', await run(null), [null, pass(2)])
      t.eq('a drive between passed: its pass is the one handed on', await run(pass(3)), [pass(3), pass(2)])
      t.eq('no claim is left', standingClaims(), [])
      // The same from the marks on disk, which a panel started since would read.
      const { dir } = await project(THREE)
      const pool = `pool-${process.pid}-handed`
      const content = { module: '@c/b', dir: path.join(dir, '@c/b'), checksum: 'sum', identity: 'one' }
      const clock = { iso: () => '2026-01-01T00:00:05Z', now: () => 0 }
      const id = await beginTesting(pool, [content], { runId: 'r', clock })
      await endTesting(pool, [content], id, new Map([['@c/b', { reason: 'failed', remove: true }]]), { runId: 'r', clock })
      const handed = (testedAt) => usableRecord(pool, content, { handed: { record: recordOf('@c/b', 'one'), testedAt } })
      t.eq('a pass older than a failure is withheld, a newer one is given', [Boolean((await handed('2026-01-01T00:00:04Z')).withheld), Boolean((await handed('2026-01-01T00:00:06Z')).record)], [true, true])
    }

    t.section('a drive whose commands changed the candidate leaves nothing for delivery (AC5; auditor-1-I2-02)')
    {
      const { dir } = await project(THREE)
      const edited = await driver(dir)({ modules: ['@c/a'], kind: 'extra', target: storedTier({ finallyCommands: [{ id: 'edit', run: 'echo changed >> @c/a/index.mjs', required: false }] }) })
      t.eq('it is unavailable, and no record of it is kept', [edited.check.result, edited.check.stored.answer.state, edited.check.stored.fresh, edited.check.stored.recordsFile ?? null], ['unavailable', 'valid', [], null], edited.check.error)
    }

    t.section('the results file cannot lead the panel out of the candidate (auditor-1-I1-01)')
    {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      const outside = await temp('stored-host-')
      const hostFile = path.join(outside, 'host-file')
      await fs.writeFile(hostFile, 'untouched\n')
      // What a candidate's own load or ready command could do: a link where the results file used to go.
      const plant = { id: 'ready', run: `ln -s '${hostFile}' .devpanel-results.json` }
      const planted = await drive({ modules: ['@c/a'], target: storedTier({ ready: plant }) })
      t.eq('a link planted before the test: the host file is what it was, and the drive ran', [await fs.readFile(hostFile, 'utf8'), planted.check.result, await f.log()], ['untouched\n', 'passed', ['results - @c/a']], planted.check.error)
      const runDir = await temp('stored-run-')
      const own = await runChecks({ target: { kind: 'local', commands: [{ id: 'make', run: 'echo mine > .devpanel-results.json' }], finallyCommands: [{ id: 'look', run: 'cat .devpanel-results.json' }] }, prepared: { tree: await copyOf(dir), identity: {} }, revision: FP, workspacePath: dir, runDir })
      t.eq('a check without stored results removes nothing of the candidate\'s', [own.result, own.commands.at(-1).stdout], ['passed', 'mine\n'])
      // A module that is a link in the live source is not followed either, to read, to remove or to write.
      const elsewhere = path.join(outside, 'module')
      await fs.mkdir(elsewhere)
      await fs.writeFile(path.join(elsewhere, 'index.mjs'), '// elsewhere\n')
      await fs.writeFile(path.join(elsewhere, 'testresults.json'), JSON.stringify(recordOf('@c/link', 'one')))
      await fs.symlink(elsewhere, path.join(dir, '@c/link'))
      const linked = await usableRecord('link-pool', { module: '@c/link', dir: path.join(dir, '@c/link'), checksum: 'x' })
      t.ok('a linked module directory is not read', !linked.record && /is a link/.test(linked.withheld ?? ''), JSON.stringify(linked))
    }

    t.section('a project that tracks the result file takes no part: nothing is read, given, removed or written (auditor-1-I1-10)')
    {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      const before = await drive({ modules: ['@c/b'] })
      t.eq('ignored there, stored results are on', before.check.stored?.mode, 'results')
      await put(dir, '@c/a', recordOf('@c/a', await identityIn(dir, '@c/a')))
      await sh('git', ['-C', dir, 'add', '-f', '@c/a/testresults.json'])
      const support = await storedSupport({ root: dir, target: storedTier(), projectPath: dir })
      t.eq('one tracked file turns it off, with the reason', [support.supported, /tracks @c\/a\/testresults\.json/.test(support.reason ?? '')], [false, true], support.reason)
      // Tracked only after the drive was told it may take part: the removal itself asks git once more.
      const tree = await copyOf(dir)
      await fs.writeFile(path.join(tree, '@c/z/broken'), '')
      await fs.mkdir(path.join(tree, '@c/z/breaks'), { recursive: true })
      await fs.writeFile(path.join(tree, '@c/z/breaks/a'), '')
      const failed = await drive({ tree, modules: ['@c/a'], mode: 'plain' })
      t.eq('a failed check leaves the tracked file where it is', [failed.check.result, failed.check.stored.voided.map((v) => v.file), await exists(liveFile(dir, '@c/a'))], ['failed', ['source'], true])
      const run = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: change('@c/a', { 'x.mjs': '1\n' }),
        before: async (_e, fx) => { await put(fx.projectPath, '@c/b', recordOf('@c/b', await identityIn(fx.projectPath, '@c/b'))); await sh('git', ['-C', fx.projectPath, 'add', '-f', '@c/b/testresults.json']) } })
      t.eq('a whole run: the plain command, no record given or written, the tracked file untouched', [(await run.mock.log())[0], run.check.stored ?? null, run.engine.run.delivery?.moduleResults ?? null, await exists(run.live('@c/a')), await exists(run.live('@c/b'))], ['plain - @c/a', null, null, false, true], run.engine.run.blockedReason)
      await f.set({})
    }

    t.section('a drive that ran no test proved nothing, whatever its answer lists (AC9; auditor-1-I1-06)')
    {
      const { dir, f } = await project(THREE)
      const drive = driver(dir)
      const { modulesSelftestFailures } = await import('../server/runtime/modules-tier.mjs')
      const judged = async ({ check, runDir }) => {
        const { failures, unreadable } = await modulesSelftestFailures({ runDir, target: modulesDrive(storedTier(), { affected: { modules: ['@c/ghost'], core: null }, files: [] }).target, check })
        return { ...check, tier: 'modules', modules: { tests: [{ id: 'module-selftest-1', slot: 'test', filters: ['@c/ghost'] }], selftestFailures: failures, ...(unreadable.length ? { reportUnreadable: unreadable } : {}) } }
      }
      await f.set({ noTreewide: true })
      const ghost = await judged(await drive({ modules: ['@c/ghost'] }))
      t.eq('a listed module the tree does not hold, an empty report, an empty answer: blocks', [ghost.result, ghost.stored.answer.state, ghost.stored.tests.fresh, gatingResult(ghost, {}), testedNothing(ghost)], ['passed', 'valid', 0, 'failed', true])
      t.ok('in its own words', /the selftest report shows no test that ran/.test(gateReason(ghost, {}) ?? ''), gateReason(ghost, {}))
      const plain = await drive({ modules: ['@c/ghost'], mode: 'plain' })
      t.eq('the same without stored results, on a framework that has them', ((c) => [gatingResult(c, {}), testedNothing(c)])(await judged(plain)), ['failed', true])
      const { stored: _stored, ...legacy } = plain.check
      t.eq('a project without support keeps its gate (AC11)', gatingResult(await judged({ check: legacy, runDir: plain.runDir }), {}), 'passed')
      await f.set({})
      t.eq('one test that ran is enough', gatingResult(await judged(await drive({ modules: ['@c/ghost'] })), {}), 'passed')
    }

    t.section('a name match is never proof: without the tester\'s word every module is claimed (auditor-1-03)')
    {
      // x/y is a test of @c/b, while @c/x exists.
      const { dir, f } = await project({ '@c/b': { 'test-name': 'x/y\n' }, '@c/x': {} })
      const drive = driver(dir)
      const { statedModules } = await import('../server/runtime/stored-results.mjs')
      const run = (named) => ({ revisions: [{ fingerprint: 'r1', modules: { checksums: { '@c/b': 'one', '@c/x': 'two' } } }], checkHistory: [{ revision: 'r1', namedFailures: named }] })
      t.eq('nobody stated a module for x/y', statedModules(run([{ command: 't', test: 'x/y' }]), ['x/y']), null)
      t.eq('the tester did', statedModules(run([{ command: 't', test: 'x/y', module: '@c/b' }]), ['x/y']), { modules: ['@c/b'], checksums: { '@c/b': 'one', '@c/x': 'two' } })
      t.eq('two modules for one name: both', statedModules(run([{ command: 't', test: 'x/y', modules: ['@c/b', '@c/x'] }]), ['x/y']).modules, ['@c/b', '@c/x'])
      t.eq('one name without a module among several: none is trusted', statedModules(run([{ command: 't', test: 'x/y', module: '@c/b' }]), ['x/y', 'other']), null)
      for (const kind of ['targeted', 'diagnostic']) {
        const waits = []
        await f.clear()
        await f.hold()
        const a = drive({ tests: ['x/y'], kind, runId: 'named' })
        await until('the named test to run', f.started)
        const b = drive({ modules: ['@c/b'], runId: 'ordinary', onDriveWait: async (w) => { waits.push(w.phase) } })
        await until('the ordinary drive to wait', () => waits.length)
        t.eq(`${kind}, names only: an ordinary drive of @c/b waits`, await f.log(), ['named x/y'])
        await f.go()
        await f.set({})
        await a
        t.eq(`${kind}: and then runs`, (await b).check.result, 'passed')
      }
      // A failure nobody tied to a module: all are withheld, and no file goes on that word.
      for (const m of ['@c/b', '@c/x']) await put(dir, m, recordOf(m, await identityIn(dir, m)))
      const tree = await copyOf(dir)
      await fs.mkdir(path.join(tree, '@c/x/breaks'), { recursive: true })
      await fs.writeFile(path.join(tree, '@c/x/breaks/b'), '')
      await f.set({ noModule: true })
      const unstated = await drive({ tree, tests: ['x/y'], kind: 'targeted' })
      t.eq('failed targeted test without a stated module: every claimed module voided, no file deleted', [unstated.check.stored.voided.map((v) => [v.module, v.file]), await exists(liveFile(dir, '@c/b')), await exists(liveFile(dir, '@c/x'))],
        [[['@c/b', 'kept'], ['@c/x', 'other-content']], true, true])
      await f.set({})
      const stated = await drive({ tree, tests: ['x/y'], kind: 'targeted' })
      t.eq('with the module stated, its file goes and no other', [stated.check.stored.voided.map((v) => [v.module, v.file]), await exists(liveFile(dir, '@c/b')), await exists(liveFile(dir, '@c/x'))], [[['@c/b', 'removed']], false, true])
      const diagnostic = await drive({ tree, tests: ['x/y'], kind: 'diagnostic' })
      t.eq('a diagnostic drive is no check: it voids nothing', diagnostic.check.stored.voided, [])
    }

    t.section('both runs hold an instance and the host is full: the waiter holds none the holder still needs (no deadlock)')
    {
      const { dir, f } = await project(THREE)
      const root = path.join(await temp('stored-instances-'), 'instances')
      const tier = storedTier({ test: { id: 'module-selftest', run: '@boilerplate/tooling/stage-module-selftest.sh {{instance}} AppOne {{filters}}', report: 'selftest', timeoutSeconds: 60 }, targeted: undefined, timing: undefined,
        lint: { id: 'lint', run: 'ls {{instance}} {{files}}' }, load: { id: 'load', run: 'true {{instance}}' }, restart: { id: 'restart', run: 'true {{instance}}' }, ready: { id: 'ready', run: 'true {{instance}}' },
        instance: { root, max: 2, create: { run: 'mkdir -p {{instance}}' }, start: { run: 'true {{instance}}' }, destroy: { run: 'rm -rf {{instance}}' } } })
      const pool = `cap-${process.pid}`
      const run = async (runId, modules, onDriveWait) => {
        const stored = { ...await storedSupport({ root: dir, target: tier }), kind: 'modules', mode: 'results', pool, projectPath: dir, collections: ['@c'], modules, contents: null, attribution: null }
        const { target } = modulesDrive(tier, { affected: { modules, core: null }, files: [], instanceName: runId, stored })
        return runChecks({ target, prepared: { tree: await copyOf(dir), identity: {} }, revision: FP, workspacePath: dir, runDir: await temp('stored-run-'), runId, onDriveWait })
      }
      try {
        await f.hold()
        let waiting = null
        const a = run('dp-cap-one', ['@c/a'])
        await until('the holder to test', f.started)
        const b = run('dp-cap-two', ['@c/a'], async (w) => { waiting ??= w.reason })
        await until('the waiter, its instance up, to wait for the content', () => waiting)
        t.eq('both instances stand, the second run waits for the content alone', [(await fs.readdir(root)).sort(), waiting], [['dp-cap-one', 'dp-cap-two'], 'module-content'])
        await f.go()
        t.eq('both end', [(await a).result, (await b).result], ['passed', 'passed'])
      } finally { for (const id of ['dp-cap-one', 'dp-cap-two']) await destroyRunInstances(id, { reason: 'test' }) }
    }

    t.section('without the framework\'s dependencies the rest of the tree runs apart, and blocks only on proof (auditor-1-01, auditor-2-R2-01)')
    {
      const red = await scenario({ modules: { ...THREE, '@c/z': { broken: 'since long\n' } }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      const extra = red.check.modules.extra
      t.eq('reader off, unrelated module already red on the base: not blocked', [red.engine.run.status, gatingResult(red.check, red.engine.run)], ['completed', 'passed'], red.engine.run.blockedReason)
      t.eq('the failure is shown, with what it was', [extra.state, extra.failures.map((x) => [x.test, x.module, x.verdict])], ['failed-before', [['z/works', '@c/z', 'failed-before']]])
      t.eq('the main drive first, then the others, then the named test here and on the base', await red.mock.log(), ['results - @c/a', 'results - @c/b @c/z', 'named z/works', 'named z/works'])
      t.ok('why they ran', /did not say which modules depend/.test(extra.reason) && /no reader is declared/.test(extra.reason), extra.reason)
      t.eq('passes beside it are delivered, the red module gets nothing', [red.engine.run.delivery.moduleResults.written, await exists(red.live('@c/z'))], [['@c/a', '@c/b'], false])
      t.eq('in the seats\' summary too', checkSummary(red.check).modules.extra.failures[0].verdict, 'failed-before')
      // The result text and the page say the same (AC8).
      const words = modulesWords(red.check, red.engine.run.delivery).join('\n')
      t.ok('result.md: the module and its reason, the wider scope and why, the failure and its verdict, what was not read, what was written', ['`@c/a`: changed by the revision', 'The other 2 modules of the tree ran apart, because the framework did not say', '`z/works` of `@c/z`: failed before this revision too', 'other projects were not read (no reader is declared): there may be some', 'Stored results written into the source: @c/a, @c/b.'].every((x) => words.includes(x)), words)
      const page = await rendered('../src/components/issue/ModulesCheck.vue', { check: red.check })
      t.ok('the page: the same', ['@c/a changed by the revision', 'Subscribers in other projects not read (no reader is declared), there may be some', 'failed before this revision too', 'z/works failed before too', 'Other modules'].every((x) => page.includes(x)), page)

      const caused = await scenario({ modules: THREE, edit: async (ws, round) => { if (round === 0) await change('@c/a', { 'breaks/z': '' })(ws); else { await fs.rm(path.join(ws, '@c/a/breaks'), { recursive: true, force: true }); await change('@c/a', { 'x.mjs': 'repaired\n' })(ws) } } })
      const history = caused.engine.run.checkHistory.find((h) => h.tier === 'modules')
      t.eq('unrelated module broken by the revision: blocked, and the author repairs it', [history.result, history.gating, history.namedFailures, caused.engine.run.status], ['passed', 'failed', [{ command: 'module-selftest-1', test: 'z/works', module: '@c/z' }], 'completed'], caused.engine.run.blockedReason)
      t.ok('the author is told', caused.prompts.some((p) => p.who === 'author' && p.round === 1 && p.prompt.includes('z/works')))

      const alone = await scenario({ modules: { ...THREE, '@c/z': { broken: '1\n' } }, control: { passAlone: ['z/works'] }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('passes alone: not blocked, not a pass either', [alone.engine.run.status, alone.check.modules.extra.state, alone.check.modules.extra.failures[0].verdict, alone.check.modules.extra.failures[0].detail], ['completed', 'incomplete', 'not-proved', 'it passed when run again alone'])

      const { targeted: _none, timing: _timing, ...slots } = storedTier().modules
      const unproved = await scenario({ modules: { ...THREE, '@c/z': { broken: '1\n' } }, control: { noModule: true }, tier: { kind: 'local', retryFailed: 0, modules: slots }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('no proof possible: incomplete coverage', [unproved.engine.run.status, unproved.check.modules.extra.state, unproved.check.modules.extra.failures.map((x) => x.verdict)], ['completed', 'incomplete', ['not-proved']], unproved.engine.run.blockedReason)

      const off = moduleScope({ target: storedTier(), affected: red.check.modules.affected, hooks: { state: 'undeclared' }, stored: { supported: true } })
      t.eq('subscribers in other projects are not read, which is not none', off.subscribersElsewhere, { state: 'not-read', modules: [], reason: 'no reader is declared' })
    }

    t.section('passing on the base needs a report that shows the test run there (auditor-1-R3-03)')
    {
      const r = await scenario({ modules: THREE, control: { needsFile: '@c/a/breaks/z' }, edit: change('@c/a', { 'breaks/z': '' }) })
      t.eq('failed twice on the candidate, not run on the base: not proved, not blocked, not a pass', [r.engine.run.status, r.check.modules.extra.state, r.check.modules.extra.failures.map((x) => [x.verdict, x.detail])], ['completed', 'incomplete', [['not-proved', 'no report shows it run on the base']]], r.engine.run.blockedReason)
      t.ok('the base drive has a directory of its own', /^checks\/proof-base-\d+$/.test(r.check.modules.extra.baseDir), r.check.modules.extra.baseDir)
      // A collector reports whatever the running instance shows: a pass of that name there is not the base's test passing.
      const collect = { id: 'collect', run: 'printf \'== i/runtime/selftest.report\\n{"tests":[{"test":"z/works"}]}\\n\'', report: 'selftest' }
      const collected = await scenario({ modules: THREE, control: { needsFile: '@c/a/breaks/z' }, tier: storedTier({ finallyCommands: [collect] }), edit: change('@c/a', { 'breaks/z': '' }) })
      t.eq('a collector\'s pass of that name on the base proves nothing (auditor-1-I1-07)', [collected.engine.run.status, collected.check.modules.extra.state, collected.check.modules.extra.failures.map((x) => [x.verdict, x.detail])], ['completed', 'incomplete', [['not-proved', 'no report shows it run on the base']]], collected.engine.run.blockedReason)
    }

    t.section('the proof on the base knows the base\'s own contents (AC6; auditor-1-I1-11)')
    {
      let at = null
      const running = scenario({ modules: THREE, reader: true, edit: change('@c/a', { 'breaks/z': '' }), before: async (engine, f, mock) => {
        at = { engine, f, mock }
        // Written by a person's own command: the live module holds the base's bytes, and the panel never wrote a record of them.
        await put(f.projectPath, '@c/a', recordOf('@c/a', await identityIn(f.projectPath, '@c/a')))
        await mock.hold({ holdWithout: '@c/a/breaks/z' })
      } })
      await until('the proof on the base', async () => at && (await at.mock.log()).filter((l) => l === 'named z/works').length === 2)
      at.engine.controller.abort()
      await at.mock.go()
      await running
      t.eq('cut short, it removes the record of the base content it was testing', await exists(liveFile(at.f.projectPath, '@c/a')), false)
    }

    const other = 'instance-b-project'
    // Another project of the pool, whose module subscribes to the hook @c/a declares.
    const subscriber = async () => {
      const shop = await project({ 'own-modules/shop': { 'hook.params': '(a)\n' } })
      const tier = storedTier({ collections: ['@c', 'own-modules'] })
      const wire = async (engine) => {
        Object.assign(engine.run.modulePool, { framework: P, members: [{ project: P, path: engine.run.workspace.source.path, collections: ['@c'] }, { project: other, path: shop.dir, collections: ['@c', 'own-modules'] }],
          frameworkCollections: ['@c', '@boilerplate'], owners: { 'own-modules/shop': other }, targets: { [other]: tier } })
      }
      return { shop, wire, modules: { ...THREE, '@c/a': { 'hook.sig': '(a)\n', 'changelog.txt': 'v1 released\n' } } }
    }
    t.section('subscribers in another project: their own drive, their own live records (AC1, AC15 cross-project hooks)')
    {
      const { shop, wire, modules } = await subscriber()
      const control = { dependencies: [...DEPENDS.dependencies, { module: 'own-modules/shop', dependsOn: '@c/a' }] }
      const r = await scenario({ modules, reader: true, control, before: wire, edit: change('@c/a', { 'hook.sig': '(a, b)\n' }) })
      t.ok('the subscriber waits for the tested framework bytes', r.check.modules.saved.skipped.some(s => s.module === 'own-modules/shop' && s.reason.includes('@c/a')), JSON.stringify(r.check.modules.saved))
      t.eq('the run\'s drive, then the subscriber\'s', await r.mock.log(), ['results - @c/a @c/b', 'results - own-modules/shop'])
      t.eq('named on the scope with its project and hook', r.check.modules.scope.subscribersElsewhere, { state: 'read', modules: [{ module: 'own-modules/shop', project: other, hooks: ['h'] }] })
      t.eq('its pass is written into its own live source', [r.engine.run.delivery.moduleResults.written, await exists(liveFile(shop.dir, 'own-modules/shop'))], [['@c/a', '@c/b', 'own-modules/shop'], true], JSON.stringify(r.engine.run.delivery.moduleResults))
      const again = await scenario({ f: { projectPath: r.f.projectPath, mock: r.mock, pool: r.pool }, reader: true, control: DEPENDS, before: wire, edit: change('@c/a', { 'hook.sig': '(a, b, c)\n' }) })
      t.eq('the next change of the hook reuses it: the framework judges it valid', [(await r.mock.log()).at(-1), again.check.subscribers[0].stored.reused], ['results own-modules/shop own-modules/shop', ['own-modules/shop']])
      // What that drive did is shown like the run's own (AC8; auditor-1-I1-08).
      const page = await rendered('../src/components/issue/ModulesCheck.vue', { check: again.check })
      t.ok('the page: the other project\'s drive, its verdict, its counts and what it reused', [`${other} own-modules/shop · passed`, 'Reused own-modules/shop'].every((x) => page.includes(x)), page)
      const words = modulesWords(again.check, again.engine.run.delivery).join('\n')
      t.ok('result.md: the same', [`The hook subscribers of ${other} ran in a drive of that project: own-modules/shop, passed`, '1 reused (own-modules/shop)'].every((x) => words.includes(x)), words)
      t.eq('the seats\' summary: the same', (checkSummary(again.check).modules.subscribers ?? []).map((s) => [s.project, s.gating, s.stored?.reused]), [[other, 'passed', ['own-modules/shop']]])
      const red = structuredClone(again.check)
      Object.assign(red.subscribers[0], { gating: 'failed', result: 'failed', error: 'it broke', selftestFailures: [{ command: 'module-selftest-1', test: 'shop/works', module: 'own-modules/shop' }] })
      t.ok('a failure there is named in both', [await rendered('../src/components/issue/ModulesCheck.vue', { check: red }), modulesWords(red).join('\n')].every((x) => x.includes('shop/works') && x.includes('it broke')))
      const quiet = await scenario({ modules, reader: true, control: DEPENDS, before: wire, edit: change('@c/b', { 'x.mjs': '1\n' }) })
      t.eq('read, nothing changed: none', quiet.check.modules.scope.subscribersElsewhere, { state: 'read', modules: [] })
    }

    t.section('a candidate merged onto a moved source is read and locked like any revision before its drive (AC1; auditor-1-I1-04, auditor-2-I1-02)')
    {
      const { wire, modules } = await subscriber()
      const policy = { '**/changelog.txt': 'prepend' }
      const drifted = () => {
        let live = null
        return scenario({ modules, reader: true, control: DEPENDS, before: async (engine) => { live = engine.run.workspace.source.path; await wire(engine) },
          edit: async (ws) => { await change('@c/a', { 'hook.sig': '(a, b)\n', 'changelog.txt': 'mine\nv1 released\n' })(ws); await fs.writeFile(path.join(live, '@c/a/changelog.txt'), 'theirs\nv1 released\n') } })
      }
      const r = await drifted()
      const { engine, mock } = r
      t.eq('its delivery met another landing\'s changelog entry', engine.run.blockedReason, 'source-delivery-blocked', engine.run.delivery?.error)
      t.eq('the failed delivery left no result for the pending dependency', await exists(r.live('@c/b')), false)
      const approved = engine.run.revisions.at(-1)
      // As the supervisor finds an ended run: its locks were given back, and another run has the subscriber now.
      await releaseRunLocks(engine.run)
      const foreign = { pool: engine.run.modulePool.id, modules: ['own-modules/shop'], runId: 'another-run', project: other, issueId: 'another-issue', issuePath: await temp('stored-issue-'), startedAt: '2026-01-01T00:00:00Z' }
      const taken = await takeModules(foreign)
      let waited = null
      engine.onModuleWait = (wait) => { waited = { ...wait, ticket: engine.heldWriteTicket ?? null } }
      engine.moduleLockPollMs = 20
      await mock.clear()
      await mock.hold(DEPENDS)
      const reconciling = engine.reconcileDelivery({ policy })
      await until('the reconcile to wait for the module, or to drive', async () => waited || await mock.started())
      t.eq('it waits for the module another run holds, holding no write ticket, and drives nothing yet', [waited?.holders.map((h) => [h.module, h.runId]), waited?.ticket, await mock.log()], [[['own-modules/shop', 'another-run']], null, []])
      await releaseModules({ pool: foreign.pool, held: taken.held })
      await until('its drive', mock.started)
      t.eq('its locks stand for other runs while it drives', (await readPoolLocks(foreign.pool)).map((l) => [l.module, l.runId === engine.runId, l.state]), ['@c/a', 'own-modules/shop'].map((m) => [m, true, 'held']))
      await mock.go()
      await reconciling
      const merged = engine.run.revisions.at(-1)
      t.eq('delivered', [engine.run.status, merged.reconciledFrom], ['completed', approved.fingerprint], `${engine.run.blockedReason} ${JSON.stringify(engine.run.reconciliations?.at(-1)?.error)}`)
      t.eq('the changed dependency requires a fresh test while the unrelated subscriber is reused', await mock.log(), ['results - @c/a @c/b', 'results own-modules/shop own-modules/shop'])
      t.eq('on the revision\'s record', [merged.hooks?.state, merged.hooks?.changed, merged.affectedModules.viaHooks?.map((v) => v.module), merged.moduleLocks?.added], ['read', ['h'], ['own-modules/shop'], ['@c/a', 'own-modules/shop']])
      const check = engine.run.checkResults.at(-1)
      t.eq('and its check names the modules with their reasons', [check.modules.scope?.modules.map((m) => m.module), check.subscribers?.map((s) => [s.project, s.gating])], [['@c/a', '@c/b'], [[other, 'passed']]])
      t.ok('the approved revision\'s reading stays beside the merged one\'s', merged.hooks?.file && merged.hooks.file !== approved.hooks.file, `${approved.hooks.file} ${merged.hooks?.file}`)

      const cut = (await drifted()).engine
      await releaseRunLocks(cut.run)
      const again = await takeModules({ ...foreign, pool: cut.run.modulePool.id })
      cut.onModuleWait = () => cut.controller.abort()
      cut.moduleLockPollMs = 20
      await cut.reconcileDelivery({ policy })
      t.eq('stopped while it waits: refused, nothing delivered, nothing held, its modules still owed', [cut.run.status, cut.run.blockedReason, cut.run.reconciliations.map((r) => r.state), cut.run.moduleLocks.held, cut.run.moduleLocks.owed, cut.run.moduleLocks.continuation ?? null],
        ['blocked', 'source-delivery-blocked', ['stopped'], [], ['@c/a', 'own-modules/shop'], null])
      await releaseModules({ pool: cut.run.modulePool.id, held: again.held })

      const broken = await drifted()
      await broken.mock.set({ ...DEPENDS, fail: true })
      await broken.engine.reconcileDelivery({ policy })
      t.eq('a reading that fails on the merged candidate leaves it undelivered', [broken.engine.run.status, broken.engine.run.reconciliations.at(-1).state, /hook reader could not read/.test(broken.engine.run.reconciliations.at(-1).checks?.error ?? '')], ['blocked', 'revalidation-failed', true])
    }

    t.section('the reader\'s lists stand on their own: one that is missing or malformed widens the scope, with the reason (auditor-1-01)')
    for (const [label, dependencies, reason] of [['absent', undefined, /prints no dependencies/], ['malformed', [{ module: '@c/b' }], /dependencies\[0\] needs module and dependsOn/]]) {
      const r = await scenario({ modules: THREE, reader: true, control: { dependencies }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq(`${label}: the rest of the tree ran apart, and the run completes`, [r.engine.run.status, await r.mock.log(), r.check.modules.extra.state], ['completed', ['results - @c/a', 'results - @c/b @c/z'], 'passed'], r.engine.run.blockedReason)
      t.ok(`${label}: with the reason`, reason.test(r.check.modules.extra.reason), r.check.modules.extra.reason)
    }
    {
      const r = await scenario({ modules: THREE, reader: true, control: { fail: true }, edit: change('@c/a', { 'x.mjs': '1\n' }) })
      t.eq('a reader that fails as a whole: unavailable as before, and nothing wider is driven', [r.check.result, r.check.modules.extra, r.engine.run.status], ['unavailable', undefined, 'blocked'])
    }

    t.section('a browser-only revision: its module\'s selftests and scenarios, the browser filters unchanged (AC14, AC15)')
    {
      const { targeted: _none, timing: _timing, ...slots } = storedTier().modules
      const r = await scenario({ modules: THREE, reader: true, control: DEPENDS, tier: { kind: 'local', retryFailed: 0, modules: { ...slots, browser: { id: 'browser', run: 'ls -d {{filters}}' } } }, edit: change('@c/a', { 'browser-scenarios/one.mjs': 'export {}\n' }) })
      t.eq('the dependent has its selftests run, not its scenarios', [r.check.commands.filter((c) => /^(module-selftest|browser)/.test(c.id)).map((c) => [c.id, c.run.replace(/--results=\S+ /, '')])],
        [[['module-selftest-1', '@boilerplate/tooling/stage-module-selftest.sh /inst AppOne {{results}} \'@c/a\' \'@c/b\''.replace('{{results}} ', '')], ['browser-1', 'ls -d \'@c/a\'']]])
    }

    t.section('what the start was shown stays apart from what it read, and every check says what changed (AC2)')
    {
      const shown = { id: `sha256:${'1'.repeat(64)}`, revision: null, deployment: 'local', options: { test: 'another command' }, modules: [{ module: '@c/q', reasons: ['listed by the triage'] }], core: [], extra: { reason: 'r', count: 7 } }
      const r = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: change('@c/a', { 'x.mjs': '1\n' }), before: async (engine) => { engine.run.modules.preview = { shown, atStart: { ...shown, id: `sha256:${'2'.repeat(64)}`, modules: [] } } } })
      const d = r.check.modules.sincePreview
      t.eq('a stale preview: the drive used the new list, and the difference is on the check', [await r.mock.log(), d.of, d.added, d.removed, d.extra, Boolean(d.revision), Boolean(d.options)], [['results - @c/a @c/b'], 'shown', ['@c/a', '@c/b'], ['@c/q'], { before: 7, after: 0 }, true, true])
      t.eq('what was shown is still on the run', r.engine.run.modules.preview.shown.modules[0].module, '@c/q')
      // A change of the same size, or in another project only, is one too (auditor-1-I1-03).
      const scopeOf = ({ elsewhere = [], extra = null, state = 'read' }) => moduleScope({ target: storedTier(), revision: 'r', hooks: { state }, stored: { supported: true, mode: 'results' },
        affected: { modules: ['@c/a'], fromPaths: ['@c/a'], viaHooks: elsewhere.map((module) => ({ module, project: other, hooks: ['h'], inTree: false })), extra: extra && { reason: 'why', modules: extra } } })
      const shownAs = (scope) => shownScope(JSON.parse(JSON.stringify(scope)))
      const said = async (difference) => [modulesWords({ modules: { scope: scopeOf({}), sincePreview: { of: 'shown', ...difference } } }).join('\n'), await rendered('../src/components/issue/ModulesCheck.vue', { check: { modules: { scope: scopeOf({}), sincePreview: { of: 'shown', ...difference } } } })]
      const subscribers = scopeDifference(shownAs(scopeOf({ elsewhere: ['own-modules/one'] })), scopeOf({ elsewhere: ['own-modules/two'] }))
      t.eq('one subscriber in another project for another', subscribers?.subscribers, { added: [`own-modules/two (${other})`], removed: [`own-modules/one (${other})`] })
      t.ok('said in the result and on the page', subscribers && (await said(subscribers)).every((x) => x.includes('own-modules/two') && x.includes('own-modules/one')))
      const swapped = scopeDifference(shownAs(scopeOf({ extra: ['@c/b', '@c/y'] })), scopeOf({ extra: ['@c/b', '@c/z'] }))
      t.eq('one of the other modules for another, their number the same', swapped?.extra, { before: 2, after: 2, added: ['@c/z'], removed: ['@c/y'] })
      t.ok('said too', swapped && (await said(swapped)).every((x) => x.includes('@c/z') && x.includes('@c/y')))
      t.eq('subscribers no longer read', scopeDifference(shownAs(scopeOf({})), scopeOf({ state: 'unavailable' }))?.subscribers, { added: [], removed: [], state: { before: 'read', after: 'unavailable' } })
      // The root's filter is part of the command, not of the list of modules (auditor-1-I2-03).
      const rooted = (rootFilter) => moduleScope({ target: { ...storedTier(), modules: { ...storedTier().modules, ...(rootFilter ? { rootFilter } : {}) } }, revision: 'r', stored: { supported: true, mode: 'results' }, affected: { modules: [], fromPaths: [], core: { dirs: ['.'] } } })
      t.eq('another filter for the root is a difference', [scopeDifference(shownAs(rooted()), rooted('core'))?.options?.after.rootFilter, scopeDifference(shownAs(rooted('core')), rooted('core'))], ['core', null])
      t.eq('the same list: no difference', scopeDifference(shownAs(scopeOf({ elsewhere: ['own-modules/one'], extra: ['@c/b'] })), scopeOf({ elsewhere: ['own-modules/one'], extra: ['@c/b'] })), null)
    }

    t.section('a resumed run whose revision is re-expressed keeps its hook subscribers and the locks it needs (AC4; auditor-1-I1-05, auditor-1-06)')
    {
      const { wire, modules } = await subscriber()
      const r = await scenario({ modules, reader: true, control: DEPENDS, edit: async (ws) => { await change('@c/a', { 'hook.sig': '(a, b)\n' })(ws); await put(ws, '@c/b', recordOf('@c/b', 'forged')) },
        before: async (engine) => {
          await wire(engine)
          delete engine.run.workspace.resultCollections
          const record = engine.recordRevision.bind(engine)
          engine.recordRevision = async (n) => { const fp = await record(n); engine.controller.abort(); return fp }
        } })
      const old = r.engine.run.revisions.at(-1)
      t.eq('the revision names the other project\'s subscriber and waits for its lock', [old.affectedModules.viaHooks.map((v) => v.module), old.moduleLocks?.pending], [['own-modules/shop'], ['@c/a', '@c/b', 'own-modules/shop']])
      await simulateProcessDeath(r.f.issuePath)
      const engine = await resumeRun({ issuePath: r.f.issuePath, runId: r.engine.runId, projectPath: r.f.projectPath, harnesses: r.f.harnesses, stepStore: r.f.stepStore, workspaceProvider: r.f.workspaceProvider, configRoot: r.f.configRoot, clock: r.f.clock, deliveryProvider: r.f.delivery })
      t.eq('re-expressed without the file', await engine.dropStoredResults(), true)
      const now = engine.run.revisions.at(-1)
      t.eq('it still names the subscriber, its dependents and its locks', [now.migratedFrom === old.fingerprint, now.hooks?.state, now.affectedModules.viaHooks?.map((v) => v.module), now.affectedModules.dependents?.modules.map((d) => d.module), now.moduleLocks?.pending], [true, 'read', ['own-modules/shop'], ['@c/b'], ['@c/a', 'own-modules/shop']])
    }

    t.section('a run older code started, resumed: the seat\'s file is in no revision, diff, composed tree or delivery (auditor-1-06)')
    {
      const { candidateDiff } = await import('../server/runtime/diff.mjs')
      const { composeTree } = await import('../server/runtime/module-hooks.mjs')
      let old = null
      const r = await scenario({ modules: THREE, reader: true, control: DEPENDS, edit: async (ws) => { await change('@c/a', { 'x.mjs': '1\n' })(ws); await put(ws, '@c/b', recordOf('@c/b', 'forged')) },
        before: async (engine) => {
          // What older code left: no rule on the workspace, no part in stored results.
          delete engine.run.workspace.resultCollections
          engine.run.modules = {}
          const record = engine.recordRevision.bind(engine)
          engine.recordRevision = async (n) => { const fp = await record(n); engine.controller.abort(); return fp }
        } })
      old = r.engine.run.revisions.at(-1).fingerprint
      t.eq('its revision holds the file, as older code read it', [r.engine.run.status, (await fingerprint(r.engine.run.workspace.path, { baseline: r.engine.baseline, baseCommit: r.engine.run.workspace.baseCommit })).fingerprint], ['cancelled', old])
      await simulateProcessDeath(r.f.issuePath)
      const engine = await resumeRun({ issuePath: r.f.issuePath, runId: r.engine.runId, projectPath: r.f.projectPath, harnesses: r.f.harnesses, stepStore: r.f.stepStore, workspaceProvider: r.f.workspaceProvider, configRoot: r.f.configRoot, clock: r.f.clock, deliveryProvider: r.f.delivery })
      t.eq('the rule is read off its snapshot', engine.run.workspace.resultCollections, ['@c'])
      t.eq('the revision is re-expressed without it', [await engine.dropStoredResults(), engine.run.revisions.at(-1).migratedFrom, engine.run.revisions.at(-1).storedResultsDropped], [true, old, ['@c/b/testresults.json']])
      const ws = engine.run.workspace
      t.ok('not in the diff a reviewer reads', !(await candidateDiff(ws.path, { baseCommit: ws.baseCommit, gitDir: ws.gitDir, resultCollections: ws.resultCollections })).text.includes('testresults'))
      const into = path.join(await temp('stored-compose-'), 'tree')
      await composeTree({ project: P, memberPath: r.f.projectPath, frameworkCollections: ['@c'], from: ws.path, into, revision: old, baseline: engine.baseline })
      t.eq('not in a composed tree, which holds the change', [await exists(path.join(into, '@c/b/testresults.json')), await exists(path.join(into, '@c/a/x.mjs'))], [false, true])
      const { applyToSource } = await import('../server/runtime/source-delivery.mjs')
      const full = await fingerprint(ws.path, { baseline: engine.baseline, baseCommit: ws.baseCommit })
      const refused = await applyToSource({ workspace: ws, baseline: engine.baseline, revision: full.fingerprint, fingerprint: full, receipt: { reconstruction: { verified: true, fingerprint: full.fingerprint } }, runDir: path.join(r.f.issuePath, 'runs', engine.runId) })
      t.eq('a change set that still names it is refused at the last step', [refused.application.state, /testresults\.json/.test(refused.application.error), await exists(liveFile(r.f.projectPath, '@c/b'))], ['stored-result', true, false])
    }

    t.section('checks refreshed on such a revision: the request moves with it, and a passing check is not refused (AC4, AC14; auditor-1-I2-05)')
    {
      const r = await scenario({ modules: THREE, confirm: false, edit: async (ws) => { await change('@c/a', { 'x.mjs': '1\n' })(ws); await put(ws, '@c/b', recordOf('@c/b', 'forged')) },
        before: async (engine) => { delete engine.run.workspace.resultCollections; engine.run.modules = {} } })
      const { engine } = r
      const old = engine.run.revisions.at(-1).fingerprint
      t.eq('it stands at closure', [engine.run.status, engine.run.blockedReason], ['blocked', 'closure-conditions-unmet'])
      // What a resume reads off the snapshot (launch).
      engine.run.workspace.resultCollections = ['@c']
      await engine.refreshClosureChecks(null)
      t.eq('the request names the old revision', engine.run.checkRefresh.revision, old)
      await engine.drive()
      const now = engine.run.revisions.at(-1).fingerprint
      t.ok('the revision was re-expressed', now !== old)
      t.eq('the request and the check name the new one, and the refresh counted', [engine.run.checkRefresh.revision, engine.run.checkRefresh.migratedFrom, engine.run.checkResults.at(-1).revision, engine.run.checkResults.at(-1).result, engine.run.blockedReason], [now, old, now, 'passed', 'closure-conditions-unmet'])
    }
  } finally {
    for (const f of frameworks) { await f.go(); await f.remove() }
    for (const d of temps) await fs.rm(d, { recursive: true, force: true })
    await cleanupFixtures()
  }
}
