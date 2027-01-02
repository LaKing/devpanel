// The selftest report of a drive: reading it, the state of each test, and the comparison with the base's report.
import fs from 'node:fs/promises'
import path from 'node:path'

/*
 * Selftest reports (execution-contract.md "Selftest reports"). A command that
 * declares `report: selftest` prints one `== <path>/selftest.report` line
 * and then that file's JSON (after a few summary lines grepped from it). The
 * failed tests are read from the structure, never from text: a test is any
 * object with a string `test`, failed when it has `error` or `stack` and is not
 * skipped, and its identity is that whole string. This is a case of its own
 * beside the byte rules above; it never makes a failure inherited.
 *
 * An older spelling carries a site prefix, `<site>-selftest`; it names the same
 * format and is read the same (SELFTEST_REPORT), so existing configuration keeps
 * its value and its configHash.
 */
export const SELFTEST_REPORT = /^(?:[a-z0-9][a-z0-9.]*-)?selftest$/

export const isSelftestReport = (report) => typeof report === 'string' && SELFTEST_REPORT.test(report)

const REPORT_HEADER = /^== (\S*\/selftest\.report)$/

/** The report in a command's stdout, or `{ error }` saying why it cannot be read. */
export function selftestReport (stdout) {
  const lines = String(stdout ?? '').replace(/\r\n/g, '\n').split('\n')
  const headers = lines.flatMap((l, i) => REPORT_HEADER.test(l) ? [i] : [])
  if (headers.length !== 1) return { error: `expected exactly one "== …/selftest.report" line, found ${headers.length}` }
  const start = headers[0] + 1
  const next = lines.findIndex((l, i) => i > start && l.startsWith('== '))
  // JSON escapes newlines, so no line of the report starts with `== `.
  const segment = lines.slice(start, next < 0 ? lines.length : next)
  // `cat` prints the file last; the grepped summary lines before it are
  // fragments of it and never parse together with what follows.
  for (let i = 0; i < segment.length; i++) {
    if (!/^[[{]/.test(segment[i])) continue
    const text = segment.slice(i).join('\n')
    // The value ends where its brackets balance: a report file without a final
    // newline glues the next "== <log>" header to its closing brace.
    try { return { path: REPORT_HEADER.exec(lines[headers[0]])[1], report: JSON.parse(text.slice(0, jsonEnd(text))) } } catch {}
  }
  return { error: 'no JSON report follows the line naming it' }
}

/** The length of the JSON object or array at the start of `text` (string-aware), or the whole text. */
function jsonEnd (text) {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{' || c === '[') depth++
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1
  }
  return text.length
}

/** A tester entry for a whole suite or thread, not one test: the last name segment is parenthesised. */
export const isSuiteLevel = (test) => /(^|\/)\([a-z-]+\)$/.test(test)

/**
 * The tester's own failure for a requested name that none of its running threads answered: the test did not run.
 * An entry that states its thread was reported by one, so it is that test's failure whatever its text says.
 */
const isUnreported = (o) => !o.skipped && (o.thread ?? '') === '' && [o.error?.message ?? o.error, o.stack].some((text) => typeof text === 'string' && /^(?:Error: )?no running thread reported this test\b/i.test(text.trim()))

/** A test that did not run because a stored result of the same content was taken: the tester marks such a skip with `reused`. */
const isReused = (o) => Boolean(o.reused) && typeof o.reused === 'object' && !o.error && !o.stack

/**
 * Each test the report names and how it ended (a name that failed once is failed),
 * and the `module` a tester may state beside a test (selftest-history.mjs).
 */
export function selftestStates (report) {
  const state = new Map()
  const modules = new Map()
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (typeof o.test === 'string') {
      if (state.get(o.test) !== 'FAIL') state.set(o.test, isReused(o) ? 'REUSED' : o.skipped ? 'SKIP' : (o.error || o.stack) ? 'FAIL' : 'PASS')
      if (typeof o.module === 'string' && !modules.has(o.test)) modules.set(o.test, o.module)
    }
    Object.values(o).forEach(walk)
  }
  walk(report)
  return { state, modules }
}

/**
 * Every entry of the report, one per thread a test ran on: `{ test, module, state, suite }`, `REUSED` where the
 * tester says an earlier result was taken instead of running it (stored-results/drive.mjs).
 */
export function selftestEntries (report, { threads = false } = {}) {
  const out = []
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (typeof o.test === 'string') {
      out.push({ test: o.test, ...(threads ? { thread: o.thread, conflicting: Boolean((o.skipped || o.reused) && (o.error || o.stack)) || Boolean(o.reused && o.selfSkipped) } : {}), module: typeof o.module === 'string' ? o.module : null, suite: isSuiteLevel(o.test),
        state: isReused(o) ? 'REUSED' : o.skipped ? 'SKIP' : (o.error || o.stack) ? 'FAIL' : 'PASS',
        ...(o.treeWide === true ? { treeWide: true } : {}), ...(isUnreported(o) ? { unreported: true } : {}),
        // Both together: the test's own word that it skipped itself. A reason alone is also given to a test the runner did not start.
        ...(o.skipped && o.selfSkipped === true && (typeof o.reason === 'string' && o.reason.trim()) ? { selfSkipped: true } : {}) })
    }
    Object.values(o).forEach(walk)
  }
  walk(report)
  return out
}

const namedAs = (states, wanted) => [...states].filter(([, s]) => s === wanted).map(([test]) => test)

/** The names of the report's failed tests (a name that failed once is failed). */
export function failedSelftests (report) {
  return namedAs(selftestStates(report).state, 'FAIL')
}

/**
 * The tests the report says were skipped and never failed, with the reason the tester gave
 * (a string `skipped`, else `reason`): on a stage instance these are the tests that cannot run
 * there by design (no network, no provisioned secret), neither failures nor passes.
 */
export function skippedSelftests (report) {
  const { state } = selftestStates(report)
  const reasons = new Map()
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (typeof o.test === 'string' && o.skipped && !reasons.has(o.test)) reasons.set(o.test, typeof o.skipped === 'string' ? o.skipped : (typeof o.reason === 'string' ? o.reason : null))
    Object.values(o).forEach(walk)
  }
  walk(report)
  return [...state].filter(([, s]) => s === 'SKIP').map(([test]) => ({ test, reason: reasons.get(test) ?? null }))
}

/** The names of the report's tests that passed. */
export const passedSelftests = (report) => namedAs(selftestStates(report).state, 'PASS')

export async function readReport (runDir, check, id) {
  const c = (check?.commands ?? []).find((x) => x.id === id)
  if (!c) return { error: 'did not run', notRun: true }
  if (!c.passed) return { failed: true }
  const stdout = await fs.readFile(path.join(runDir, check.dir ?? '', `${id}.stdout`), 'utf8').catch(() => null)
  return stdout === null ? { error: 'its output could not be read' } : selftestReport(stdout)
}

/**
 * The suite-level failures ("worker/(suite)", "(suite-busy)") in a check's
 * declared selftest reports: non-empty means some suite never ran, so the check
 * cannot serve as a complete base. engine.checkCandidate redrives such a base
 * once and never keeps or caches it.
 */
export async function unfinishedSuites ({ runDir, target, check }) {
  const declared = [...(target?.commands ?? []), ...(target?.finallyCommands ?? [])].filter((c) => isSelftestReport(c.report))
  const found = []
  for (const { id } of declared) {
    const r = await readReport(runDir, check, id)
    if (r.failed || r.notRun) found.push(`${id}/(report)`)
    else if (r.report) found.push(...failedSelftests(r.report).filter(isSuiteLevel))
  }
  return found
}

/**
 * The candidate's selftest failures against the base of the same source
 * revision, or null when no command declares a report. `new-failures` (naming
 * them) and `not-made` (a report that cannot be read or compared while the
 * candidate lists failures) fail the check; `baseline-known`, `none`, `unstable`
 * and `not-applicable` (the command itself failed: the byte rules judge it) do not.
 *
 * `unstable(command, test)` is what history says of a failed test
 * (selftest-history.mjs): a test it classifies is taken out before any base is
 * read, since no answer of the base could make its failure gate, and listed in
 * `unstable` unless the base fails it too. The rest go on as if it were not there.
 */
export async function compareSelftestReports ({ runDir, target, base, candidate, sourceRevision, unstable = null }) {
  const declared = [...(target?.commands ?? []), ...(target?.finallyCommands ?? [])].filter((c) => isSelftestReport(c.report))
  if (!declared.length) return null
  const record = { verdict: 'none', reason: null, reports: [], newFailures: [], baselineKnown: [],
    instruction: 'Selftest failures compared with the base by test name. newFailures fail the check and must be fixed or explained by the author; baselineKnown failures occur on the unchanged base too and do not block. not-made means the report could not be read or compared while the candidate lists failures (including a base whose selftest run did not complete): it is not evidence of a regression, and the remedy is a complete base, not a source change.' }
  const notMade = []
  // What an operator's acceptance names (identifyCheckFailures): the candidate's failed
  // tests no comparison judged, and the reports that could not be read at all.
  const unjudged = []
  const unread = []
  const ignoredTests = []
  // How many of the not-made reasons are an unfinished base and nothing else: then the comparison is
  // inconclusive for a reason outside the candidate (inconclusiveBase), not a report it failed to produce.
  let unfinishedBase = 0
  const read = (check, id) => readReport(runDir, check, id)
  for (const { id } of declared) {
    const cand = await read(candidate, id)
    if (cand.failed) { record.reports.push({ command: id, verdict: 'not-applicable' }); continue }
    if (cand.error) { notMade.push(`${id}: ${cand.error}`); unread.push({ command: id, reason: cand.error, ...(cand.notRun ? { notRun: true } : {}) }); continue }
    const failed = failedSelftests(cand.report)
    if (!failed.length) { record.reports.push({ command: id, path: cand.path, failed: 0, verdict: 'none' }); continue }
    const notJudged = (tests) => unjudged.push(...tests.map((test) => ({ command: id, test })))
    const flagged = new Map(unstable ? failed.flatMap((test) => { const entry = unstable(id, test); return entry ? [[test, entry]] : [] }) : [])
    const open = failed.filter((test) => !flagged.has(test))
    // `report` is the base's when it was read; complete says it could call a failure new.
    const ignore = ({ report: baseReport = null, known = new Set(), complete = false } = {}) => {
      if (!flagged.size) return 0
      const seen = selftestStates(cand.report).state
      const passedOnBase = baseReport ? passedSelftests(baseReport).filter((test) => !seen.has(test)) : null
      const ignored = [...flagged].filter(([test]) => !known.has(test)).map(([test, entry]) => ({ command: id, test, ...entry, ignoredByGate: true, comparedNew: complete,
        ...(isSuiteLevel(test) ? { level: 'suite', notObserved: passedOnBase ? { count: passedOnBase.length, sample: passedOnBase.slice(0, 10) } : null } : {}) }))
      ignoredTests.push(...ignored)
      return ignored.length
    }
    // No answer of the base can judge what is open: the reason counts only if something is.
    const giveUp = (reason, unfinishedRun = false) => {
      ignore()
      if (!open.length) { record.reports.push({ command: id, path: cand.path, failed: failed.length, verdict: 'unstable' }); return }
      notMade.push(reason)
      if (unfinishedRun) unfinishedBase++
      notJudged(open)
    }
    if (!base || base.result === 'unavailable') { giveUp(`${id}: no baseline of this source revision could be captured`); continue }
    if ((base.sourceRevision ?? base.baseCommit) !== sourceRevision) { giveUp(`${id}: the baseline is not of ${sourceRevision}`); continue }
    const b = await read(base, id)
    // A base whose report command failed or never ran stopped before its selftests (a readiness race on
    // 2026-11-01): like a suite that did not finish, a fresh base answers it, not the author. A report
    // that was produced but cannot be read is another matter, and stays a plain not-made.
    if (b.failed || b.notRun) { giveUp(`${id}: on the base, ${b.error ?? 'the command failed'}, so its selftest run did not complete`, true); continue }
    if (b.error) { giveUp(`${id}: on the base, ${b.error}`); continue }
    const known = new Set(failedSelftests(b.report))
    const fresh = open.filter((test) => !known.has(test))
    // A suite-level entry on the base ("worker/(suite)" after an RPC timeout, "(suite-busy)", "admin/(thread-ready)")
    // means some suite there never ran, so a failure absent from the base may simply not have been reached: the
    // comparison cannot call it new. DKIM run 2026-10-17 was refused twice on two inherited failures this way.
    const unfinished = [...known].filter(isSuiteLevel)
    if (fresh.length && unfinished.length) {
      ignore({ report: b.report, known })
      notMade.push(`${id}: the base selftest run did not complete (${unfinished.join(', ')}), so ${fresh.length} candidate ${fresh.length === 1 ? 'failure' : 'failures'} cannot be judged new or inherited`)
      unfinishedBase++
      notJudged(fresh)
      continue
    }
    record.newFailures.push(...fresh.map((test) => ({ command: id, test })))
    record.baselineKnown.push(...failed.filter((test) => known.has(test)).map((test) => ({ command: id, test })))
    const ignoredHere = ignore({ report: b.report, known, complete: !unfinished.length })
    record.reports.push({ command: id, path: cand.path, failed: failed.length, verdict: fresh.length ? 'new-failures' : ignoredHere ? 'unstable' : 'baseline-known' })
  }
  if (record.newFailures.length) { record.verdict = 'new-failures'; record.reason = `${record.newFailures.length} selftest ${record.newFailures.length === 1 ? 'failure does' : 'failures do'} not occur on the base` }
  else if (notMade.length) { record.verdict = 'not-made'; record.reason = notMade.join('; '); if (unfinishedBase === notMade.length) record.baseUnfinished = true }
  else if (ignoredTests.length) record.verdict = 'unstable'
  else if (record.baselineKnown.length) record.verdict = 'baseline-known'
  else if (record.reports.length && record.reports.every((r) => r.verdict === 'not-applicable')) record.verdict = 'not-applicable'
  if (unjudged.length) record.unjudged = unjudged
  if (unread.length) record.unread = unread
  if (ignoredTests.length) {
    record.unstable = ignoredTests
    record.instruction += ' unstable lists failures the gate ignored because recorded drives classify the test as unstable (each entry says which drives and whether this revision touched its module): they do not count against the candidate, but one can still be a real regression.'
  }
  return record
}
