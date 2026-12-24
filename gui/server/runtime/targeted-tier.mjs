import { isSelftestReport, isSuiteLevel, selftestEntries, selftestStates } from './baseline-failures.mjs'
import { collectionMatcher, printedReport } from './modules-tier.mjs'
import { baseRefutes } from './module-proof.mjs'

/*
 * Which tests a repair revision's targeted tier runs (`tiers.targeted`,
 * execution-contract.md "Reviews"). The names come from two structured records,
 * never from a finding's text: the failures an earlier revision's latest
 * drive gated on (a failed check is a finding the round cannot pass over, and
 * when every reviewer approved it is the only one), and `failingTests` on the
 * open blocking findings. Either all of them are usable or none run: a partial
 * set would not prove the repair, so the revision runs its smoke and says why.
 */

const DEFAULT_MAX_TESTS = 20
const MAX_NAME_LENGTH = 200

/** Safe to shell-quote and meaningful to run: a test, not a suite-level entry, and never read as an option. */
export const usableTestName = (name) => typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME_LENGTH &&
  !name.startsWith('-') && !/[\u0000-\u001f\u007f-\u009f]/.test(name) && !isSuiteLevel(name)

export const targetedConfig = (target) => target?.modules?.targeted ?? target?.tiers?.targeted
export const hasNamedChecks = (selection) => Boolean(selection?.tests?.length || selection?.scenarios?.length)
export const usableScenario = (name) => usableTestName(name) && /^[A-Za-z0-9_@.-]+\/[A-Za-z0-9_@.-]+$/.test(name)

/** Match only a modified or added Boilerplate scenario definition, never its helpers or a deletion. */
export function changedRecurringScenarios (entries, collections, recurring) {
  if (!recurring?.length) return []
  const wanted = new Set(recurring.filter(usableScenario))
  const owns = collectionMatcher(collections)
  const names = new Set()
  for (const { path, status } of entries) {
    if (status !== 'added' && status !== 'modified') continue
    const match = /^([^/]+)\/([^/]+)\/browser-scenarios\/(?:opt-in\/)?([^/]+)\.mjs$/.exec(path)
    if (!match || !owns(match[1])) continue
    const name = match[2] + '/' + match[3]
    if (wanted.has(name)) names.add(name)
  }
  return [...names].sort()
}

/** Browser runner's named verdicts. Ignore aggregate lines and SKIP results. */
export function browserVerdicts (check, prefix) {
  if (!prefix) return []
  return (check?.commands ?? []).filter((c) => c.id.startsWith(prefix + '-') && /^\d+$/.test(c.id.slice(prefix.length + 1)))
    .flatMap((c) => (c.results?.lines ?? []).map((line) => /^(PASS|FAIL) (\S+)(?:\s|$)/.exec(line)?.slice(1)).filter(Boolean))
    .filter(([, name]) => usableScenario(name))
}

/** The failures a drive gated on, by name: new ones and those no comparison could judge, each with the module the tester stated, if any. */
export const namedFailuresOf = (check) => {
  const selftest = check?.baselineComparison?.selftest
  return [...(check?.modules?.selftestFailures ?? []), ...(selftest?.newFailures ?? []), ...(selftest?.unjudged ?? [])]
    // A module the stored-results answer failed names no test that could be run by name.
    .filter((f) => !f.fromAnswer).map(({ command, test, module, modules, treeWide }) => ({ command, test, ...(modules ? { modules } : module ? { module } : {}), ...(treeWide ? { treeWide } : {}) }))
}

/**
 * The decision for `revision` of a target declaring the tier, from what the run
 * recorded before it: `{ tests, sources }` or `{ declined: { reason, names? } }`.
 * The first revision can probe changed browser definitions with repeated failures
 * in this issue's explicitly accumulated history. A historical result never gates it.
 */
export function selectTargeted ({ target, run, revision }) {
  const declared = targetedConfig(target)
  if (!declared) return null
  const revisions = run.revisions ?? []
  const at = revisions.findLastIndex((r) => r.fingerprint === revision)
  if (at < 1) {
    const scenarios = revisions[at]?.modules?.changedRecurringScenarios
    if (!target.modules?.targeted?.browser || !scenarios?.length || scenarios.length > (declared.maxTests ?? DEFAULT_MAX_TESTS)) return null
    return { tests: [], scenarios, sources: [{ from: 'accumulated-browser-failures', tests: [], scenarios }] }
  }
  const sources = []
  // The latest drive of an earlier revision: a later pass of the same bytes (a full drive after
  // a failed smoke) supersedes what failed, and a revision that only asked for a diagnostic drive has none.
  const drive = (run.checkHistory ?? []).filter((h) => h.revision !== revision && h.result !== 'not-run').at(-1)
  if (drive?.gating === 'failed' && !drive.inconclusive) {
    const tests = (drive.namedFailures ?? []).map((f) => f.test)
    const scenarios = target.modules?.targeted?.browser ? drive.failedScenarios ?? [] : []
    if (tests.length || scenarios.length) sources.push({ from: 'drive', revision: drive.revision, ...(drive.tier ? { tier: drive.tier } : {}), dir: drive.dir ?? null, tests, ...(scenarios.length ? { scenarios } : {}) })
  }
  for (const f of run.outstandingFindings ?? []) {
    if (f.blocking === true && f.failingTests?.length) sources.push({ from: 'finding', id: f.id, tests: f.failingTests })
  }
  // Fill spare capacity with recent failures in the affected modules only.
  // Never displace a required test or resurrect a superseded full drive.
  const relevant = new Set(revisions[at].affectedModules?.modules ?? [])
  if (declared.test && relevant.size) {
    const chosen = new Set(sources.flatMap(s => s.tests))
    const scenarios = new Set(sources.flatMap(s => s.scenarios ?? []))
    const recent = []
    const history = (run.checkHistory ?? []).filter(h => h.revision !== revision && h.tier === 'modules').slice(-3).reverse()
    for (const h of history) {
      if (h.gating === 'passed') break
      if (h === drive || h.gating !== 'failed' || h.inconclusive) continue
      for (const f of h.namedFailures ?? []) {
        if (chosen.size + scenarios.size >= (declared.maxTests ?? DEFAULT_MAX_TESTS)) break
        if (!relevant.has(f.module) || !usableTestName(f.test) || chosen.has(f.test)) continue
        chosen.add(f.test)
        recent.push(f.test)
      }
    }
    if (recent.length) sources.push({ from: 'recent-module-failures', tests: recent })
  }
  const names = [...new Set(sources.flatMap((s) => s.tests))].sort()
  const scenarios = [...new Set(sources.flatMap((s) => s.scenarios ?? []))].sort()
  if (!names.length && !scenarios.length) return { declined: { reason: 'no-named-tests' } }
  const unusable = [...names.filter((name) => !usableTestName(name)), ...scenarios.filter((name) => !usableScenario(name))]
  if (unusable.length) return { declined: { reason: 'unusable-name', names: unusable.slice(0, 10).map((name) => String(name).slice(0, MAX_NAME_LENGTH)) } }
  if (names.length + scenarios.length > (declared.maxTests ?? DEFAULT_MAX_TESTS)) return { declined: { reason: 'too-many', names: [...names, ...scenarios].slice(0, 10) } }
  return { tests: names, ...(scenarios.length ? { scenarios } : {}), sources }
}

/** The signature an earlier modules drive recorded for each of its failed tests that scan the whole tree. */
function knownTreeWide (drive) {
  const { moduleProof: proof, inheritedFailures = [], namedFailures = [], failurePattern } = drive
  // The proof lists its signatures in the order of the drive's failures. A comparison that was interrupted leaves
  // no pattern (repeated-checks.mjs), and then they are the only record of how the test failed.
  const signed = (failures) => failures.map((f, i) => [f, proof?.signatures?.length === failures.length ? proof.signatures[i] : null])
  return new Map([...signed(inheritedFailures), ...signed(namedFailures).map(([f, signature]) => [f, failurePattern?.signatures?.[f.test] ?? signature])]
    .filter(([f, signature]) => f.treeWide && signature).map(([f, signature]) => [f.test, signature]))
}

/**
 * Whether a failed targeted drive leaves its answer to the modules drive of the same revision (execution-contract.md
 * "The modules tier"). A test that scans the whole tree can fail on files this run never touched, and only the modules
 * drive compares with the base, so an author round cannot settle it. True only when every failure is such a test, failed
 * the same way (`pattern`, repeated-checks.mjs: null for anything but a complete drive with readable failures) in the
 * run's latest modules drive, and that drive's comparison did not see it pass on the base. It waives nothing: the
 * modules drive gates the revision with its own result, and must show each of these tests as run (`unprovenOwed`).
 */
export function awaitsModulesDrive ({ check, pattern, history = [] }) {
  const failures = check.modules?.selftestFailures ?? []
  if (check.tier !== 'targeted' || check.result !== 'failed' || !pattern?.signatures || !failures.length) return false
  if (check.targeted?.missing?.length || check.targeted?.missingScenarios?.length) return false
  // The latest one, usable or not: evidence of a drive before one that could not run may be out of date.
  const earlier = history.findLast((h) => h.tier === 'modules' && h.result !== 'not-run')
  if (!['passed', 'failed'].includes(earlier?.result)) return false
  const known = knownTreeWide(earlier)
  return failures.every((f) => known.has(f.test) && known.get(f.test) === pattern.signatures[f.test] && !baseRefutes(earlier.moduleProof, f.test))
}

/**
 * The tests a failed targeted drive of `revision` left to its modules drive that this drive does not show as run. Each of
 * them must have run, for the same module, on every thread the targeted report has it on: a thread that is gone would take
 * its failure along. A targeted report that can no longer be read proves none of them. The filters of a modules drive select by module, and which tree-wide tests it adds is the candidate's
 * own declaration: without this, a revision that takes its failing test out of that selection would pass the gate.
 */
export async function unprovenOwed ({ runDir, target, check, history = [], revision }) {
  const owed = history.findLast((h) => h.revision === revision && h.awaitsModules)?.namedFailures ?? []
  if (!owed.length) return []
  const earlier = history.findLast((h) => h.revision === revision && h.awaitsModules)
  const read = async (of) => {
    const rows = []
    for (const { id, report } of target.commands ?? []) if (isSelftestReport(report)) rows.push(...selftestEntries(await printedReport(runDir, of, id), { threads: true }))
    return rows
  }
  const place = (e) => JSON.stringify([e.test, e.module, e.thread ?? null])
  // The history keeps the directory of a check and not its commands, and a selftest command prints a report only when it ran.
  const left = await read({ dir: earlier.dir, commands: (target.commands ?? []).map(({ id }) => ({ id, passed: true })) })
  const now = await read(check)
  const ran = (e) => e.state === 'PASS' || e.state === 'FAIL'
  return owed.map((f) => f.test).filter((test) => {
    const rows = now.filter((e) => e.test === test)
    const places = left.filter((e) => e.test === test).map(place)
    return !places.length || !rows.length || !rows.every(ran) || !places.every((p) => rows.some((e) => place(e) === p))
  })
}

/** Inspect the selected commands' evidence, including browser-only module repairs. */
export async function namedCheckEvidence ({ runDir, target, check, selection }) {
  const tests = selection.tests ?? []
  const scenarios = selection.scenarios ?? []
  // The selected test command reports its own results. A modules finalizer can
  // read another report from the running instance, so it cannot prove the selector.
  const reporting = target.modules ? { commands: target.commands.filter((c) => c.id === `${target.modules.test.id}-1`) } : target
  const missing = tests.length ? await missingNamedTests({ runDir, target: reporting, check, tests }) : []
  const ran = new Set(browserVerdicts(check, target.modules?.browser?.id).map(([, name]) => name))
  const missingScenarios = scenarios.filter((name) => !ran.has(name))
  return { tests, missing, ...(scenarios.length ? { scenarios, missingScenarios } : {}) }
}

/**
 * The named tests the drive's selftest reports do not show as run (passed or
 * failed): a filter that matched nothing must not read as a pass. A failed command's
 * report counts too, or a test that ran and failed would be told as missing beside its failure.
 */
export async function missingNamedTests ({ runDir, target, check, tests }) {
  const ran = new Set()
  for (const { id, report } of [...(target.commands ?? []), ...(target.finallyCommands ?? [])]) {
    if (!isSelftestReport(report)) continue
    const printed = await printedReport(runDir, check, id)
    if (!printed) continue
    for (const [test, state] of selftestStates(printed).state) if (state !== 'SKIP') ran.add(test)
  }
  return tests.filter((test) => !ran.has(test))
}
