// Stored selftest results: one drive's use of them, around its test command: what it claims, what it is given, what
// its answer says, and what that voids.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { isSelftestReport, selftestEntries, selftestReport } from '../baseline-failures/selftest-report.mjs'
import { RESULTS_SLOT, exitedOnItsOwn, moduleChecksums, revisionFiles } from '../modules-tier.mjs'
import { headTreeConflict } from '../head-trees.mjs'
import { readRegularFile } from '../persistence.mjs'
import { shellQuote } from '../ssh.mjs'
import { claimContents, claimKey } from './claims.mjs'
import { dependencyClosure, onStageBase, publicationInputs } from './dependencies.mjs'
import { beginTesting, endTesting, liveModuleDir, trackedResults, usableRecord } from './content.mjs'
import { figuresOf, identityOf, readAnswer, resultSet } from './format.mjs'

/**
 * Whether the tier's test command takes stored results: `{ supported, script?, reason? }`. The command names its
 * program literally (infrastructure/modules-errors.mjs) and runs in the candidate directory, so the script that
 * will run is the tree's own, and it is read there: no option is ever sent to one that does not name it.
 * A live source (`projectPath`) that tracks a result file takes no part: the file is the project's own source there.
 */
export async function storedSupport ({ root, target, projectPath = null }) {
  const test = target?.modules?.test
  const no = (reason) => ({ supported: false, reason })
  if (!test) return no('the project declares no modules tier')
  if (test.kind) return no('the test command runs confined, where a file beside the candidate cannot be read')
  if (!test.run.includes('{{filters}}')) return no('the test command takes one filter at a time')
  const program = test.run.split(' ')[0]
  if (path.isAbsolute(program) || program.split('/').includes('..')) return no(`the test command's program ${program} is not the candidate's own`)
  const text = await fs.realpath(path.join(root, program)).then((file) => readRegularFile(file, 'utf8')).catch(() => null)
  if (text === null) return no(`the tree holds no ${program}`)
  if (!text.includes('--results=')) return no(`${program} does not take --results`)
  const tracked = projectPath ? await trackedResults(projectPath, target.modules.collections) : null
  if (tracked) return no(tracked)
  return { supported: true, script: crypto.createHash('sha256').update(text).digest('hex') }
}

// Scripts whose answer this process could not read: their drives run without stored results until a restart.
const rejected = new Map()
export const rejectScript = (script, reason, since) => { if (script && !rejected.has(script)) rejected.set(script, { reason, since }) }

/** How a run's next drive uses the interface: `{ mode: results | plain, reason?, since? }`. `plain` is the run's own earlier word, if any. */
export function storedMode (support, plain = null) {
  const why = plain ?? rejected.get(support.script)
  return why ? { mode: 'plain', reason: why.reason, since: why.since } : { mode: 'results' }
}

/**
 * The modules a drive of named tests may touch: `{ modules, checksums }` as the tester stated them in a report on a
 * tree of those checksums, or null when any name has no stated module. A name that looks like a module proves nothing.
 */
export function statedModules (run, names) {
  const history = [...(run.checkHistory ?? []), ...(run.checkResults ?? []).map((c) => ({ revision: c.revision, namedFailures: c.modules?.selftestFailures }))]
  const modules = new Set()
  let tree = null
  for (const name of names) {
    const said = history.findLast((h) => (h.namedFailures ?? []).some((f) => f.test === name && (f.modules ?? f.module)))
    if (!said) return null
    // One tree for all of them: two statements about different trees cannot be held against one set of checksums.
    if (tree !== null && tree !== said.revision) return null
    tree = said.revision
    for (const f of said.namedFailures.filter((x) => x.test === name)) for (const m of f.modules ?? [f.module]) if (m) modules.add(m)
  }
  const checksums = (run.revisions ?? []).findLast((r) => r.fingerprint === tree)?.modules?.checksums
  return checksums && modules.size ? { modules: [...modules], checksums } : null
}

/** The contents a drive tests, off the bytes it tests: `[{ module, checksum }]`. */
function contentsOf ({ modules, attribution }, checksums) {
  const every = Object.keys(checksums)
  let names = modules ?? every
  if (!modules && attribution) {
    // Where a stated test lives now: in its module, or, had it moved since, in a module that changed with it.
    const changed = every.filter((m) => attribution.checksums[m] !== checksums[m])
    names = attribution.modules.every((m) => m in checksums) ? [...new Set([...attribution.modules, ...changed])] : every
  }
  return names.filter((m) => m in checksums).map((module) => ({ module, checksum: checksums[module] }))
}

const sum = (values) => ({ ms: values.reduce((n, v) => n + (v ?? 0), 0), unknown: values.filter((v) => v === null).length })

/**
 * A drive's session with the stored results (`target.stored`, engine/stored-drive.mjs), or null without one:
 *
 *   covers(command)   whether it is the drive's test command
 *   run(command, once, put)   claims the contents, gives the records through `put(text)` (the file's path where the
 *                     command runs) and runs it
 *   conclude()        once the finalizers ran and everything was stopped: counts, voids what failed or was cut short,
 *                     `result.stored`, and only then lets go of the contents, so nobody takes a record of one before
 */
export async function openStored ({ stored, entries, target, result, dir, runDir, runId, clock, signal, platform, onWait }) {
  const checksums = moduleChecksums(revisionFiles(entries), stored.collections)
  const closureOf = target.modules.verifyDependencyClosure && stored.mode === 'results' ? dependencyClosure(stored, checksums) : null
  const contents = await Promise.all(contentsOf(stored, checksums).map(async (c) => ({ ...c, dir: await liveModuleDir(stored.projectPath, c.module),
    ...(closureOf ? { closure: closureOf(c.module) } : {}),
    // The reader's identity counts for these bytes only: the same module of the same checksum.
    identity: stored.contents?.[c.module]?.checksum === c.checksum ? stored.contents[c.module].identity : null })))
  const commandId = `${target.modules.test.id}-1`
  const voids = stored.kind !== 'diagnostic'
  // Whether an interruption may remove live files: a drive of named tests only where the tester's word bounds what it touched.
  const removable = !['targeted', 'proof'].includes(stored.kind) || Boolean(stored.attribution?.modules.every((m) => m in checksums))
  const mayRemove = module => removable && !headTreeConflict(stored.headTrees, [module])
  const state = { claim: null, mark: null, record: null, startedAt: null, supplied: [], handed: new Map(), withheld: [], known: new Map(), waited: null, answer: null, problem: null }
  const notRun = async (command, why) => {
    const log = `${command.id}.log`
    await fs.writeFile(path.join(dir, log), `$ ${command.run}\n\n${why}\n`, 'utf8')
    return { id: command.id, run: command.run, required: command.required !== false, exitCode: null, signal: null, timedOut: false, durationMs: 0, log, passed: false, error: why }
  }

  return {
    covers: (command) => command.id === commandId,

    async run (command, once, put) {
      // The instance is acquired after openStored. Bind the environment
      // before joining another drive's claim or reading any live records.
      if (closureOf && target.stageInstance?.baseIdentity) {
        for (const c of contents) c.closure = onStageBase(c.closure, result.stageInstance?.baseIdentity)
      }
      const wait = { id: crypto.randomUUID(), from: null }
      state.claim = await claimContents(contents, { holder: { runId, kind: stored.kind }, signal, onWait: async ({ phase, holders }) => {
        const said = { id: wait.id, host: result.driveSlot?.host ?? null, reason: 'module-content', dir: result.dir }
        if (phase === 'start') {
          wait.from = clock.iso()
          state.waited = { from: wait.from, ms: 0, for: holders }
          await onWait?.({ phase, ...said, from: wait.from, holders })
        } else {
          state.waited.ms = Math.max(0, clock.now() - Date.parse(wait.from))
          await onWait?.({ phase, ...said, from: wait.from, to: clock.iso() })
        }
      } })
      if (!state.claim) return notRun(command, 'stopped while another run tested the same module content')
      try {
        let filled = command
        if (stored.mode === 'results') {
          for (const c of contents) {
            const handed = state.claim.handed.get(claimKey(c)) ?? null
            const read = await usableRecord(stored.pool, c, { platform, clock, handed })
            if (handed && read.record) state.handed.set(c.module, handed.testedAt)
            if (read.record ?? read.known) state.known.set(c.module, read.record ?? read.known)
            if (read.record) state.supplied.push(read.record)
            else if (read.withheld) state.withheld.push({ module: c.module, reason: read.withheld })
          }
          const file = await put(resultSet(state.supplied))
          filled = { ...command, run: command.run.replace(RESULTS_SLOT, () => shellQuote(file)) }
        }
        if (voids) state.mark = await beginTesting(stored.pool, contents.map((c) => ({ ...c, remove: mayRemove(c.module) })), { runId, clock, platform })
        state.startedAt = clock.iso()
        state.record = await once(filled)
      } catch (error) {
        // Nothing was tested when the records could not be handed over or the mark not written.
        if (!state.startedAt) return notRun(command, `the stored results could not be prepared: ${error.message}`)
        // It began, and nothing says how it ended: an interruption.
        Object.assign(state, { record: { passed: false, exitCode: null }, answer: readAnswer('') })
        throw error
      }
      const stdout = await fs.readFile(path.join(dir, `${command.id}.stdout`), 'utf8').catch(() => '')
      state.answer = readAnswer(stdout, stored.mode === 'results' ? state.supplied : [])
      if (state.answer.state === 'valid' && stored.mode === 'results') {
        const wanted = new Map(contents.map(c => [c.module, c.identity]))
        for (const [module, record] of state.answer.records) {
          // A triage can list a module of the application that composes this tree (affected.notInTree). Its filter ran, but
          // no checksum of the candidate covers it: its record is not stored, and says nothing against the others.
          if (!(module in checksums)) {
            state.answer.records.delete(module)
            continue
          }
          if (wanted.has(module) && (!wanted.get(module) || wanted.get(module) === identityOf(record))) continue
          // The schema is understood. Only this run saw an answer for
          // different inputs, so it cannot disqualify the script globally.
          state.answer = { state: 'mismatch', reason: 'unexpected module or test input identity for ' + module, records: new Map(), reused: new Set(), failed: state.answer.failed }
          break
        }
      }
      return state.record
    },

    async conclude () {
      const passed = new Map()
      try { await this.settle(passed) } finally { state.claim?.release(passed) }
    },

    /** What `conclude` does before it lets go; `passed` receives the records a waiting drive may take over. */
    async settle (passed) {
      const { record, answer } = state
      const base = { kind: stored.kind, mode: stored.mode, ...(stored.reason ? { reason: stored.reason, since: stored.since } : {}), modules: contents.length, ...(state.waited ? { waited: state.waited } : {}) }
      if (!record) { result.stored = { ...base, tested: false }; return }
      const reports = []
      for (const c of [...(target.commands ?? []), ...(target.finallyCommands ?? [])].filter((x) => isSelftestReport(x.report))) {
        const text = await fs.readFile(path.join(dir, `${c.id}.stdout`), 'utf8').catch(() => null)
        const report = text === null ? null : selftestReport(text).report
        if (report) reports.push(selftestEntries(report))
      }
      const failing = new Map()
      for (const e of reports.flat().filter((x) => x.state === 'FAIL')) failing.set(e.test, new Set([...(failing.get(e.test) ?? []), ...(e.module ? [e.module] : [])]))
      const named = new Set(reports.flat().map((e) => e.module).filter(Boolean))
      const valid = answer.state === 'valid'
      const proven = valid ? new Set(answer.records.keys()) : new Set()
      const marks = new Map()
      const mark = (module, reason, remove) => { if (!marks.has(module)) marks.set(module, { reason, remove: remove && !headTreeConflict(stored.headTrees, [module]) }) }
      for (const f of answer.failed) mark(f.module, 'failed', true)
      for (const modules of failing.values()) for (const m of modules) mark(m, 'failed', true)
      const rest = () => contents.filter((c) => !marks.has(c.module) && !proven.has(c.module))
      const unstated = [...failing.values()].some((m) => !m.size) && !answer.failed.length
      if (!record.passed && !exitedOnItsOwn(record)) for (const c of rest()) mark(c.module, 'interrupted', removable)
      // A failure nobody tied to a module speaks of them all: none is used again, but no file goes on that word.
      else if (unstated || (!record.passed && !marks.size)) for (const c of rest()) mark(c.module, 'failed', false)
      const voided = state.mark ? await endTesting(stored.pool, contents, state.mark, marks, { runId, clock }) : []
      // An unavailable drive hands nothing on and leaves nothing for delivery: its commands may have tested other bytes than the revision's.
      const ended = record.passed || (record.exitCode === 1 && exitedOnItsOwn(record) && marks.size > 0)
      const bound = valid && ended && !unstated && !answer.unaccounted && stored.mode === 'results' && result.result !== 'unavailable' && !signal?.aborted &&
        result.materialization?.verified && Boolean(result.materialization.afterCommands)
      // A pass taken over keeps the time of its own test: a failure between that test and this drive still speaks against it.
      const testedAt = (c) => answer.reused.has(c.module) ? state.handed.get(c.module) ?? state.startedAt : state.startedAt
      if (bound) for (const c of contents) if (c.closure !== null && proven.has(c.module) && !marks.has(c.module)) passed.set(claimKey(c), { record: answer.records.get(c.module), testedAt: testedAt(c), closure: c.closure })
      const reused = stored.mode === 'results' && valid ? [...answer.reused].sort() : []
      const fresh = bound ? contents.filter((c) => c.closure !== null && !marks.has(c.module) && answer.records.has(c.module) && (!answer.reused.has(c.module) || state.handed.has(c.module))) : []
      const recordsFile = path.join(dir, 'module-results.json')
      if (fresh.length) {
        const inputsFor = publicationInputs(stored, checksums)
        const records = fresh.map(c => ({ ...c, ...inputsFor(c.module), testedAt: testedAt(c), record: answer.records.get(c.module) }))
        await fs.writeFile(recordsFile, JSON.stringify(records), 'utf8')
      }
      const figures = (modules) => modules.map((m) => figuresOf(valid && answer.records.has(m) ? answer.records.get(m) : state.known.get(m)))
      const tested = contents.map((c) => c.module).filter((m) => !reused.includes(m))
      result.stored = { ...base, tested: true, answer: { state: answer.state, ...(answer.unaccounted ? { unaccounted: true } : {}), ...(answer.reason ? { reason: answer.reason } : {}) },
        supplied: state.supplied.length, withheld: state.withheld, reused, fresh: fresh.filter((c) => !reused.includes(c.module)).map((c) => c.module), failed: answer.failed.map(({ module, test }) => ({ module, ...(test ? { test } : {}) })),
        // A module nothing speaks of: no record, no failure, no reuse and no test stated to be its own.
        incomplete: valid || named.size ? tested.filter((m) => !proven.has(m) && !marks.has(m) && !named.has(m)) : [],
        ...countTests(reports[0] ?? [], figures(reused)),
        expected: sum(tested.map((m) => figuresOf(state.known.get(m)).durationMs)), saved: sum(figures(reused).map((f) => f.durationMs)),
        voided, ...(fresh.length ? { recordsFile: path.relative(runDir, recordsFile) } : {}) }
    }
  }
}

/**
 * Tests by name, and thread runs (one test runs on as many threads as declare it), counted apart: the two are
 * different things and are never set against each other. The report has one entry for a reused test, whatever threads
 * it ran on, so the records state those; a figure no record states is null.
 */
function countTests (entries, reused) {
  const byTest = new Map()
  const rank = { FAIL: 3, PASS: 2, REUSED: 1, SKIP: 0 }
  for (const e of entries) if (!e.suite) byTest.set(e.test, rank[e.state] > rank[byTest.get(e.test) ?? 'SKIP'] ? e.state : byTest.get(e.test) ?? e.state)
  const tests = (state) => [...byTest.values()].filter((s) => s === state).length
  const runs = (state) => entries.filter((e) => !e.suite && e.state === state).length
  const stated = (key) => reused.some((f) => f[key] === null) ? null : reused.reduce((n, f) => n + f[key], 0)
  return {
    tests: { fresh: tests('PASS'), reused: tests('REUSED') || stated('tests'), skipped: tests('SKIP'), failed: tests('FAIL') },
    threadRuns: { ran: runs('PASS') + runs('FAIL'), reused: stated('threadRuns') }
  }
}

/**
 * Why a drive's answer cannot stand beside its passing commands, or null: `{ state, reason }`. Asked only once the
 * commands passed and no test is known to have failed (execution-contract.md "Stored selftest results"); a drive
 * the answer does not cover then runs again without stored results, and that drive's own report decides.
 */
export function unusableAnswer (check) {
  const s = check?.stored
  if (check?.result !== 'passed' || s?.mode !== 'results' || !s.tested) return null
  if (s.answer.state === 'null') return s.supplied ? { state: 'null', reason: 'the framework answered null, so nothing says which of the supplied results it used' } : null
  return s.answer.state === 'valid' ? null : s.answer
}
