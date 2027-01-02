import { interruptedModuleProof, provenInheritance } from './module-proof.mjs'
import { isSuiteLevel } from './baseline-failures/selftest-report.mjs'
export { commandOutput, outputParts, failureFingerprints, failureIdentities, compareFailures } from './baseline-failures/output.mjs'
export { SELFTEST_REPORT, isSelftestReport, selftestReport, isSuiteLevel, selftestEntries, selftestStates, failedSelftests, skippedSelftests, passedSelftests, readReport, unfinishedSuites, compareSelftestReports } from './baseline-failures/selftest-report.mjs'

/*
 * Inherited check failures (execution-contract.md "Inherited check failures").
 *
 * A failed required command of the candidate is inherited only when the base
 * of the same source revision failed it the same way. "The same way" is read
 * off each command's complete log, never a digest of it:
 *
 *   failure blocks  a failure line (FAIL, not ok, ✗ …) with its test identity
 *                   (in TAP the path of enclosing test names, `parent > child`)
 *                   and every diagnostic line that belongs to it
 *   pass points     a pass line (PASS, ok, ✓ …), by its exact text
 *   unattributed    every other line, in order (stderr always)
 *
 * Every candidate failure block must equal a distinct base block (else
 * new-failures, naming the test); every base pass must still be reported (else
 * not-made); the unattributed lines must equal the base's exactly, in order
 * (else not-made). Lines are compared byte for byte. The only normalisation is
 * the table below, each rule at the exact position its format defines it:
 *
 *   N0    CRLF becomes LF
 *   F1-a  the runner's `$ <run>` header and `--- exit … ---` footer are cut
 *   F1-b  engine-generated devpanel-check-* names
 *   F1-c  `--- stderr ---` ends any block; stderr is unattributed
 *   F2    node:test TAP (line 1 `TAP version 13|14`): the test-point ordinal,
 *         the YAML block's first `duration_ms` key, `# Subtest:` headers
 *         before their own point, nested plans before their parent point,
 *         and the top-level plan + trailer at the end of stdout
 *
 * Anything else that differs keeps a failure from counting as inherited.
 */

/**
 * Whether `check` fails the gate only because the base's selftest run did not finish (`baseUnfinished`): without
 * the selftest comparison it would pass. Such a result says nothing about the candidate. The review loop stops
 * on it (`checks-inconclusive`) instead of giving the author a round, and Refresh checks drives a fresh base,
 * since an unfinished base is never kept or cached (engine.checkCandidate).
 *
 * A modules drive can lose its report or its comparison with the saved base. Both need fresh checks.
 * Before this, three runs of 2026-11-07 whose every command and test passed gave their author a round for a
 * report line the staging script did not print, and ended `checks-failed-unchanged`.
 */
export function inconclusiveBase (check, run) {
  if (unreadableReportOnly(check) || interruptedModuleProof(check)) return true
  const selftest = check?.baselineComparison?.selftest
  if (selftest?.verdict !== 'not-made' || !selftest.baseUnfinished) return false
  return gatingResult({ ...check, baselineComparison: { ...check.baselineComparison, selftest: null } }, run) === 'passed'
}

/**
 * A modules drive whose commands all passed and whose readable reports name no failed test, gated only because
 * a selftest report could not be read. It still blocks (a pass nobody could examine proves no test), but it is
 * the drive's tooling that failed to show its report, not the candidate that failed a test.
 */
export const unreadableReportOnly = (check) => check?.tier === 'modules' && check.result === 'passed' && !check.modules?.selftestFailures?.length && Boolean(check.modules?.reportUnreadable?.length)

/**
 * A modules drive that tested nothing: it passed, but no module or core directory was affected, so no
 * selftest ran and no report was read (modulesSelftestFailures marks it `testedNothing`; a record from
 * before that is read through its empty plan, `modules.tests: []`). The gate still fails it, and it is a
 * case of unreadableReportOnly, but it is said apart from a failed test and from a report that was not
 * shown or a base that did not finish: nothing was tested at all.
 */
export const testedNothing = (check) => unreadableReportOnly(check) &&
  (check.modules.reportUnreadable.some((r) => r.testedNothing) || (Array.isArray(check.modules.tests) && check.modules.tests.length === 0))

/**
 * Every test and browser command of a modules drive that did not pass, as the
 * module or core directory it tested, and those that never ran (`notRun`): what
 * prompts and explanations list, so one round names every failing module. Null
 * for a record without the drive's plan. A command that took several filters
 * (`{{filters}}`) says only that one of them failed: its modules are then read
 * off the failed tests (the `module` a tester states, else the name's first
 * segment against the module's directory name; `by: 'test-names'`), and when
 * no name matches a module the entry lists every filter as `undetermined`.
 */
export function failedModuleTests (check) {
  const tests = check?.modules?.tests
  if (!Array.isArray(tests)) return null
  const byId = new Map((check.commands ?? []).map((c) => [c.id, c]))
  // The module a tester states beside a failed test, else the test name's first segment.
  const namedPrefixes = new Set((check.modules.selftestFailures ?? []).flatMap((f) => [f.module, String(f.test).split('/')[0]]).filter(Boolean))
  // A name dropped as no registered test (targeted-tier.mjs) did not fail; `targeted.dropped` lists it.
  const dropped = new Set((check.targeted?.dropped ?? []).map((d) => d.test))
  const coverage = (t) => t.names ? { names: t.names.filter((n) => !dropped.has(n)) } : t.filters ? { filters: t.filters } : t.module ? { module: t.module } : { core: t.core }
  const failed = []
  for (const t of tests) {
    const c = byId.get(t.id)
    if (!c || c.passed || t.names?.every((n) => dropped.has(n))) continue
    const how = { slot: t.slot, command: t.id, exitCode: c.exitCode ?? null, ...(c.timedOut ? { timedOut: true } : {}), ...(c.signal ? { signal: c.signal } : {}) }
    if (!t.filters) { failed.push({ ...coverage(t), ...how }); continue }
    const hit = (t.modules ?? []).filter((m) => namedPrefixes.has(m) || namedPrefixes.has(m.slice(m.lastIndexOf('/') + 1)))
    if (hit.length) for (const module of hit) failed.push({ module, ...how, by: 'test-names' })
    else failed.push({ filters: t.filters, ...how, undetermined: true })
  }
  const notRun = tests.filter((t) => !byId.has(t.id)).map((t) => ({ ...coverage(t), slot: t.slot, command: t.id }))
  return { failed, notRun }
}

/** `failedModuleTests` in words, or '' when nothing failed and everything ran. */
export function failedModulesWords (check) {
  const read = failedModuleTests(check)
  if (!read || (!read.failed.length && !read.notRun.length)) return ''
  const name = (f) => f.names ? f.names.join(', ') : f.module ? f.module : f.core !== undefined ? `core ${f.core}` : `one of ${f.filters.join(', ')}`
  const one = (f) => `${name(f)} (${f.command}${f.timedOut ? ', timed out' : f.signal ? `, ${f.signal}` : f.exitCode === null ? '' : `, exit ${f.exitCode}`}${f.by ? ', read off the failed tests\' names' : ''})`
  const parts = []
  if (read.failed.length) parts.push(`failed ${check.tier === 'targeted' ? 'named checks' : 'modules'} of this drive: ${read.failed.map(one).join(', ')}`)
  if (read.notRun.length) parts.push(`not run, outcome unknown: ${read.notRun.map((f) => `${name(f)} (${f.command})`).join(', ')}`)
  return parts.join('; ')
}

/** Whether a modules drive's reports name a failed test, or could not be read. */
const modulesReportBlocks = (check) => Boolean(check.modules?.selftestFailures?.length || check.modules?.reportUnreadable?.length)

/** Whether a check's selftest reports name a failure it may not pass over. */
const selftestBlocks = (check) => ['new-failures', 'not-made'].includes(check?.baselineComparison?.selftest?.verdict)

/**
 * What a check result counts as for the gates: a failure whose every failed
 * required command is baseline-known, against the base of this run's source
 * revision, counts as passed. A selftest report with a new failure, or one that
 * cannot be compared, makes it failed whatever ran; it never makes a failure
 * pass. `result` itself always stays what ran.
 */
export function gatingResult (check, run) {
  if (check?.tier === 'modules' || (check?.tier === 'targeted' && check.modules)) {
    const inherited = check.modules?.inheritedFailures
    if (inherited?.length) {
      if (check.tier !== 'modules' || !provenInheritance(check, run) || modulesReportBlocks(check) ||
          check.subscribers?.some(s => s.gating !== 'passed')) {
        return check.result === 'passed' ? 'failed' : check.result
      }
      return 'passed'
    }
    return check.result === 'passed' && (modulesReportBlocks(check) || check.modules?.proof?.state === 'inherited') ? 'failed' : check.result
  }
  if (check?.result === 'passed') return selftestBlocks(check) ? 'failed' : 'passed'
  if (check?.result !== 'failed') return check?.result
  const f = check.baselineComparison?.failures
  return f?.verdict === 'baseline-known' && Boolean(f.sourceRevision) && f.sourceRevision === run?.workspace?.baseCommit && !selftestBlocks(check) ? 'passed' : 'failed'
}

/**
 * Whether the checks requirement is met. An optional check blocks only when it failed, or when it is `unproven`: it owes an
 * answer about this content that it could not give (its hook subscribers are unknown, or a failure left to it was not run).
 */
export const requirementMet = (requirement, gating, check) =>
  requirement === 'none' || gating === 'passed' || (requirement === 'optional' && gating !== 'failed' && !check?.unproven)

/**
 * In words, which condition made `gatingResult` anything but passed, or null
 * when it passed: only what gated, so a failure inherited from the base is not
 * named beside the selftest that blocked. The records it reads stay on the check.
 */
export function gateReason (check, run) {
  if (gatingResult(check, run) === 'passed') return null
  if (!['passed', 'failed'].includes(check?.result)) return `the check did not complete (${check?.result ?? 'no result'})${check?.error ? `: ${check.error}` : ''}`
  // Names no thread reported, where the drive does not show whether such a test exists (targeted-tier.mjs).
  const undecided = (check.targeted?.undecided ?? []).map((u) => `${u.test} was reported by no thread, and it is not known whether it is registered: ${u.reason}`)
  const named = (list) => `${list.slice(0, 5).map((f) => `${f.command ?? '?'}: ${f.test}${f.message ? ` (${f.message})` : ''}`).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`
  if (check.tier === 'modules' || (check.tier === 'targeted' && check.modules)) {
    const parts = []
    const failed = (check.commands ?? []).filter((c) => c.required !== false && !c.passed).map((c) => c.id)
    if (check.result === 'failed') parts.push(failed.length ? `required ${failed.length === 1 ? 'command' : 'commands'} ${failed.join(', ')} failed` : check.error ?? 'the check failed')
    const modules = failedModulesWords(check)
    if (modules) parts.push(modules)
    if (check.modules?.selftestFailures?.length) parts.push(`the selftest report names failed tests: ${named(check.modules.selftestFailures)}`)
    if (check.modules?.reportUnreadable?.some((r) => r.allReused)) parts.push('the drive tested nothing: every module was reused and no test ran, the tree-wide ones included')
    else if (check.modules?.reportUnreadable?.some((r) => r.noTestRan)) parts.push('the drive tested nothing: the selftest report shows no test that ran')
    else if (testedNothing(check)) parts.push('the drive tested nothing: no module or core directory was affected, so no selftest ran and no report was read')
    else if (check.modules?.reportUnreadable?.length) parts.push(`selftest report unreadable: ${check.modules.reportUnreadable.map((r) => `${r.command} (${r.error})`).join(', ')}`)
    const interrupted = interruptedModuleProof(check)
    if (interrupted) parts.push(interrupted)
    parts.push(...undecided)
    return parts.join('; ') + ' (no base proof of an identical failure)'
  }
  const parts = []
  const f = check.baselineComparison?.failures
  if (check.result === 'failed' && !(f?.verdict === 'baseline-known' && Boolean(f.sourceRevision) && f.sourceRevision === run?.workspace?.baseCommit)) {
    const failed = (check.commands ?? []).filter((c) => c.required !== false && !c.passed).map((c) => c.id)
    parts.push(failed.length ? `required ${failed.length === 1 ? 'command' : 'commands'} ${failed.join(', ')} failed` : check.error ?? 'the check failed')
    if (f?.verdict === 'new-failures') parts.push(`not on the base: ${named(f.newFailures)}`)
    else if (f?.verdict === 'not-made') parts.push(`comparison with the base not made: ${f.reason}`)
    else if (f?.verdict === 'baseline-known') parts.push(`known only on ${f.sourceRevision ?? 'an unknown revision'}, not this source revision`)
    else parts.push('no comparison with the base was made')
  }
  const selftest = check.baselineComparison?.selftest
  if (selftest?.verdict === 'new-failures') parts.push(`selftest verdict new-failures: ${named(selftest.newFailures)}`)
  else if (selftest?.verdict === 'not-made') parts.push(`selftest verdict not-made: ${selftest.reason}`)
  parts.push(...undecided)
  return parts.join('; ')
}

/**
 * What an operator accepting this check would have to name (engine.acceptCheckResult):
 * every failure that keeps it from passing the gate, read off the record alone.
 * `failures` carry the `key` a request names; `level` is `test` or `command` (a
 * whole command, a timeout, a suite-level entry) and `basis` is `new` (against a
 * compared base), `unjudged` (no comparison could judge it) or `command` (the command
 * failed and nothing narrower is known). `notRun` lists required commands an earlier
 * named failure kept from running. Any `unidentified` reason means the failure is not
 * identified, so nothing can be accepted: a check that did not complete, a report that
 * could not be read, a required command nothing explains the absence of.
 */
export function identifyCheckFailures (check, run) {
  const failures = []
  const notRun = []
  const unidentified = []
  const done = () => ({ failures, notRun, unidentified })
  if (!check) { unidentified.push('this revision has no full check result; Refresh checks runs the full drive'); return done() }
  if (gatingResult(check, run) === 'passed') { unidentified.push('the check passes the gate; there is no failure to accept'); return done() }
  if (!['passed', 'failed'].includes(check.result)) { unidentified.push(`the check did not complete (${check.result ?? 'no result'})${check.error ? `: ${check.error}` : ''}`); return done() }
  const add = (entry) => { if (!failures.some((f) => f.key === entry.key)) failures.push(entry) }
  const addTest = ({ command, test, message = null }, basis) => {
    if (test === '(command)') add({ key: command, command, test: null, message, level: 'command', basis })
    else add({ key: `${command}: ${test}`, command, test, message, level: isSuiteLevel(test) ? 'command' : 'test', basis })
  }
  const skipped = new Set((check.skipped ?? []).map((s) => s.id))
  const didNotRun = (id) => {
    if (!skipped.has(id)) unidentified.push(`required command ${id} did not run and no earlier failure explains it`)
    else if (!notRun.includes(id)) notRun.push(id)
  }
  const f = check.baselineComparison?.failures
  const inherited = f?.verdict === 'baseline-known' && Boolean(f.sourceRevision) && f.sourceRevision === run?.workspace?.baseCommit
  if (check.result === 'failed' && !inherited) {
    const failed = (check.commands ?? []).filter((c) => c.required !== false && !c.passed)
    if (!failed.length) unidentified.push(check.error ?? 'the check failed without naming a required command that failed')
    for (const c of failed) {
      const named = f?.verdict === 'new-failures' ? (f.newFailures ?? []).filter((x) => x.command === c.id) : []
      if (named.length) named.forEach((x) => addTest(x, 'new'))
      else add({ key: c.id, command: c.id, test: null, message: `exit ${c.exitCode ?? c.signal ?? 'none'}${c.timedOut ? ' (timed out)' : ''}`, level: 'command', basis: 'command' })
    }
    for (const id of f?.notRun ?? []) didNotRun(id)
    for (const s of check.skipped ?? []) if (s.required !== false) didNotRun(s.id)
  }
  const selftest = check.baselineComparison?.selftest
  if (selftest?.verdict === 'new-failures') (selftest.newFailures ?? []).forEach((x) => addTest(x, 'new'))
  for (const x of selftest?.unjudged ?? []) addTest(x, 'unjudged')
  for (const u of selftest?.unread ?? []) {
    if (u.notRun && skipped.has(u.command)) didNotRun(u.command)
    else unidentified.push(`selftest report of ${u.command}: ${u.reason}`)
  }
  if (selftest?.verdict === 'not-made' && !selftest.unjudged?.length && !selftest.unread?.length) unidentified.push(`selftest comparison not made: ${selftest.reason}`)
  if (!failures.length && !unidentified.length) unidentified.push('the check record names no failure')
  return done()
}
