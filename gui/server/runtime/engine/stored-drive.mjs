// Engine part: the modules tier with stored selftest results (stored-results.mjs): what a drive is told of them, the
// answer that cannot stand, the extra modules and the proof of what the revision broke, and the write at delivery.
import fs from 'node:fs/promises'
import path from 'node:path'
import { isSelftestReport, selftestEntries, selftestReport, gatingResult } from '../baseline-failures.mjs'
import { runChecks } from '../checks.mjs'
import { changedManifests } from '../dependency-sync.mjs'
import { RESULTS_SLOT, exitedOnItsOwn, extraLimit, modulesDrive, modulesSelftestFailures } from '../modules-tier.mjs'
import { rejectScript, statedModules, storedMode, storedSupport, unusableAnswer, writeRecord } from '../stored-results.mjs'
import * as store from '../store.mjs'
import { usableTestName } from '../targeted-tier.mjs'
import { attemptRecord } from './basics.mjs'

/** The same drive without stored results: its own report is then the whole evidence. */
const plainTarget = (target, why) => ({ ...target, commands: target.commands.map((c) => ({ ...c, run: c.run.replace(`--results=${RESULTS_SLOT} `, '') })), stored: { ...target.stored, mode: 'plain', ...why } })

/**
 * How each test of a proof drive ended: name -> PASS | FAIL | SKIP | REUSED (a failure on any thread is the test's, then
 * a pass). Read off its test command's own report alone, and only when that command ended by itself in a drive that
 * completed: a collector reports whatever the instance shows, which is no word on the named tests.
 */
async function testStates ({ runDir, target, check }) {
  const states = new Map()
  const rank = { FAIL: 3, PASS: 2, REUSED: 1, SKIP: 0 }
  const id = `${target.modules.test.id}-1`
  const record = check.result === 'unavailable' ? null : check.commands?.find((c) => c.id === id)
  if (record && (record.passed || exitedOnItsOwn(record)) && isSelftestReport(target.commands.find((c) => c.id === id)?.report)) {
    const stdout = await fs.readFile(path.join(runDir, check.dir ?? '', `${id}.stdout`), 'utf8').catch(() => null)
    for (const e of selftestEntries(stdout === null ? null : selftestReport(stdout).report)) if (!states.has(e.test) || rank[e.state] > rank[states.get(e.test)]) states.set(e.test, e.state)
  }
  return states
}

export class EngineStoredDrive {
  /**
   * What a drive of this tree is told of stored results, or `{ supported: false, reason }`. Only a run this code
   * started takes part (`run.modules.stored`): one resumed from older code ends on the path it began on.
   */
  async storedFor (configured, { kind = 'modules', root = this.run.workspace.path, projectPath = this.run.workspace.source?.path ?? this.projectPath, reading = null } = {}) {
    if (!this.run.modules?.stored || !configured?.modules) return { supported: false, reason: 'this run was started without stored results' }
    const support = await storedSupport({ root, target: configured, projectPath })
    if (!support.supported || !projectPath) return { supported: false, reason: support.reason ?? 'the live source of this project is not known' }
    const read = await this.readingAt(reading)
    return { ...support, kind, ...storedMode(support, this.run.modules.plain ?? null), pool: this.run.modulePool?.id ?? `project:${this.run.issue?.project}`, projectPath, collections: configured.modules.collections,
      modules: null, attribution: null, contents: read?.contents ?? null, dependencies: read?.dependencies ?? null }
  }

  /** What a hook reading said beside its hooks (readRevisionHooks): `{ dependencies, contents }`, or null. */
  async readingAt (file) {
    return file ? fs.readFile(path.join(store.runDir(this.issuePath, this.runId), file), 'utf8').then(JSON.parse, () => null) : null
  }

  /** The same for a drive of named tests: it takes no records, and claims the modules the tester stated for each name, or every module. */
  namedDrive (stored, kind, tests) {
    return { ...stored, kind, mode: 'named', modules: null, attribution: statedModules(this.run, tests) }
  }

  /**
   * One drive and, where its commands passed beside an answer that proves nothing, the same drive without stored
   * results, whose own report then decides. A failure is judged first and keeps its retry rules (`run`).
   */
  async driveWithAnswer (target, run, { revision }) {
    const runDir = store.runDir(this.issuePath, this.runId)
    const result = await run(target)
    const read = await modulesSelftestFailures({ runDir, target, check: result })
    const unusable = unusableAnswer(result)
    // A report without a test that ran is no reason to stop here: the plain drive may show them.
    if (!unusable || read.failures.length || read.unreadable.some((u) => !u.testedNothing) || this.controller.signal.aborted) return { result, read, target }
    const why = { reason: unusable.reason, since: this.clock.iso() }
    // A format this code does not know stays unknown until it is updated; anything else is this run's own experience.
    if (unusable.state === 'unreadable') rejectScript(target.stored.script, why.reason, why.since)
    else this.run.modules.plain ??= why
    await this.persist({ type: 'stored-results-rejected', revision, state: unusable.state, reason: unusable.reason, dir: result.dir })
    const driven = plainTarget(target, why)
    const plain = await run(driven)
    plain.attempts = [{ ...attemptRecord(result), storedResults: unusable }, ...(plain.attempts ?? [])]
    plain.stored = { ...plain.stored, fallback: { ...unusable, dir: result.dir } }
    return { result: plain, read: await modulesSelftestFailures({ runDir, target: driven, check: plain }), target: driven }
  }

  /**
   * The modules nothing tied to the revision (affectedModules.extra), in a drive of their own once everything that
   * gates has passed. A failure there is shown, and blocks only when the revision is shown to have caused it
   * (provenCauses); whatever could not be shown is incomplete coverage, never a pass. No retry: nothing hangs on it.
   */
  async extraChecks (result, { target, revision, common, record, fingerprint: fp }) {
    const extra = target.stored?.extra
    if (!extra || target.tier !== 'modules' || gatingResult(result, this.run) !== 'passed' || this.controller.signal.aborted) return
    const said = result.modules.extra = { reason: extra.reason, modules: extra.modules.length, state: 'incomplete', failures: [] }
    const manifests = changedManifests(fp?.entries, target.modules.instance?.syncDependencies?.manifests)
    if (manifests.length) { said.detail = `the revision changes dependency manifests (${manifests.slice(0, 3).join(', ')}), so another drive would install them on the whole stage again`; return }
    const stored = { ...target.stored, kind: 'extra', extra: null, modules: extra.modules, ...storedMode(target.stored, this.run.modules.plain ?? null) }
    const instance = target.stageInstance?.name ?? null
    const driven = modulesDrive(target, { affected: { modules: extra.modules, core: null }, files: [], instanceName: instance, stored, testOnly: true, limitSeconds: extraLimit(target.modules) }).target
    await this.persist({ type: 'extra-modules-started', revision, modules: extra.modules.length, reason: extra.reason })
    const drive = await runChecks({ ...common, target: driven, revision, fingerprint: fp })
    this.noteStageInstance(drive)
    const read = await modulesSelftestFailures({ runDir: common.runDir, target: driven, check: drive })
    Object.assign(said, { dir: drive.dir, result: drive.result, durationMs: drive.durationMs, stored: drive.stored ?? null })
    const unusable = unusableAnswer(drive)
    if (read.failures.length) {
      said.failures = await this.provenCauses(read.failures, { target, stored, instance, revision, common, record, fingerprint: fp, drive, said })
      const caused = said.failures.filter((f) => f.verdict === 'caused')
      result.modules.selftestFailures.push(...caused.map(({ verdict, detail, ...f }) => ({ ...f, cause: 'extra' })))
      said.state = caused.length ? 'caused' : said.failures.every((f) => f.verdict === 'failed-before') ? 'failed-before' : 'incomplete'
    } else if (drive.result !== 'passed') said.detail = drive.error ?? `${drive.commands?.find((c) => !c.passed)?.id ?? 'the drive'} did not finish normally`
    else if (unusable ?? read.unreadable[0]) said.detail = unusable?.reason ?? read.unreadable[0].error
    else said.state = 'passed'
    await this.persist({ type: 'extra-modules', revision, state: said.state, dir: drive.dir, failures: said.failures.length })
  }

  /**
   * Which failures of the extra drive the revision caused: the same tests run again on the candidate and, where they
   * fail again, on the base it started from, by the same command. Caused: failed twice here and seen to pass there.
   * Failed there too: it failed before. A test that was skipped, reused or not named by a report proves nothing.
   */
  async provenCauses (failures, { target, stored, instance, revision, common, record, fingerprint: fp, drive, said }) {
    const verdicts = new Map()
    const judge = (test, verdict, detail) => verdicts.set(test, { verdict, detail })
    const known = this.run.modules.failedOnBase?.baseCommit === common.baseCommit ? this.run.modules.failedOnBase.tests : []
    const pending = []
    for (const f of failures) {
      if (known.includes(f.test)) judge(f.test, 'failed-before', 'it failed on the base in an earlier drive of this run')
      else if (f.fromAnswer || !usableTestName(f.test)) judge(f.test, 'not-proved', 'no single test is named, so it cannot be run again')
      else if (!pending.includes(f.test)) pending.push(f.test)
    }
    const modulesOf = (tests) => { const all = failures.filter((f) => tests.includes(f.test)); return all.every((f) => f.modules ?? f.module) ? [...new Set(all.flatMap((f) => f.modules ?? [f.module]))].sort() : null }
    const proof = (tests, contents = stored.contents) => {
      const modules = modulesOf(tests)
      const checksums = record?.modules?.checksums
      const told = { ...stored, contents, kind: 'proof', mode: 'named', modules: null, attribution: modules && checksums ? { modules, checksums } : null }
      if (target.modules.targeted?.test && tests.length <= (target.modules.targeted.maxTests ?? 20)) return modulesDrive(target, { selection: { tests, scenarios: [] }, instanceName: instance, stored: told }).target
      return modules ? modulesDrive(target, { affected: { modules, core: null }, files: [], instanceName: instance, stored: told, testOnly: true }).target : null
    }
    const again = pending.length ? proof(pending) : null
    if (pending.length && !again) for (const t of pending) judge(t, 'not-proved', 'too many tests failed to name them, and the tester states no module for each')
    if (again && !this.controller.signal.aborted) {
      const rerun = await runChecks({ ...common, target: again, revision, fingerprint: fp })
      this.noteStageInstance(rerun)
      said.rerunDir = rerun.dir
      const here = await testStates({ runDir: common.runDir, target: again, check: rerun })
      const failing = pending.filter((t) => here.get(t) === 'FAIL')
      for (const t of pending) if (!failing.includes(t)) judge(t, 'not-proved', here.get(t) === 'PASS' ? 'it passed when run again alone' : 'it did not run again')
      // The base's modules are other bytes: their identities are those the reader gave on that base, or unknown.
      const ofBase = this.run.hooks?.base?.baseCommit === common.baseCommit ? await this.readingAt(this.run.hooks.base.file) : null
      const onBase = failing.length ? proof(failing, ofBase?.contents ?? null) : null
      if (onBase && !this.controller.signal.aborted) {
        const base = await runChecks({ ...common, target: onBase, revision: null, base: true, dirName: `proof-base-${path.basename(drive.dir)}` })
        this.noteStageInstance(base)
        said.baseDir = base.dir
        const there = await testStates({ runDir: common.runDir, target: onBase, check: base })
        for (const t of failing) {
          if (there.get(t) === 'PASS') judge(t, 'caused', 'it failed twice on this revision and passed on the base')
          else if (there.get(t) === 'FAIL') judge(t, 'failed-before', 'it fails on the base too')
          else judge(t, 'not-proved', 'no report shows it run on the base')
        }
        const before = failing.filter((t) => there.get(t) === 'FAIL')
        if (before.length) this.run.modules.failedOnBase = { baseCommit: common.baseCommit, tests: [...new Set([...known, ...before])] }
      }
    }
    return failures.map((f) => ({ ...f, ...(verdicts.get(f.test) ?? { verdict: 'not-proved', detail: 'the drive was stopped before it could be run again' }) }))
  }

  /**
   * At delivery: the fresh passes of the delivered revision's check, each into its module in the live source, where
   * that module now holds the tested bytes (stored-results/content.mjs writeRecord). Never fails the delivery.
   */
  async writeStoredResults (revision) {
    const check = this.run.checkResults.filter((c) => c.revision === revision && c.tier === 'modules' && gatingResult(c, this.run) === 'passed').at(-1)
    const files = [check?.stored, check?.modules?.extra?.stored, ...(check?.subscribers ?? []).map((s) => s.stored)].map((s) => s?.recordsFile).filter(Boolean)
    if (!files.length) return null
    const said = { written: [], skipped: [] }
    for (const file of files) {
      const records = await fs.readFile(path.join(store.runDir(this.issuePath, this.runId), file), 'utf8').then(JSON.parse).catch((error) => { said.skipped.push({ module: null, reason: `${file} cannot be read: ${error.message}` }); return [] })
      for (const r of records) {
        const done = await writeRecord(this.run.modulePool?.id ?? `project:${this.run.issue?.project}`, r, { runId: this.runId, clock: this.clock }).catch((error) => ({ skipped: error.message }))
        if (done.written) said.written.push(r.module)
        else said.skipped.push({ module: r.module, reason: done.skipped })
      }
    }
    return said
  }
}
