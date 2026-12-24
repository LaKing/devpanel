// Stored selftest results: a modules check in sentences, for the run's result text (run-result-step.mjs).

import { interruptedModuleProof } from '../module-proof.mjs'

const seconds = ({ ms, unknown }) => `${Math.round(ms / 1000)} s${unknown ? ` (not stated for ${unknown} module${unknown === 1 ? '' : 's'})` : ''}`
const count = (n) => n === null || n === undefined ? 'not stated' : String(n)
const few = (list, n = 12) => `${list.slice(0, n).join(', ')}${list.length > n ? ` and ${list.length - n} more` : ''}`

const VERDICTS = { caused: 'caused by this revision', 'failed-before': 'failed before this revision too', 'not-proved': 'not shown to be caused by this revision' }
const FILES = { removed: 'its stored result was removed', kept: 'its stored result stays and is not used again', 'other-content': 'the stored result is of other content and stays', none: 'no stored result existed',
  unusable: 'its stored result cannot be read and is not used', source: 'its stored result stays, because git does not say it is an untracked file', unproven: 'whether the stored result is of this content is not known, so it stays; devpanel does not use it, a person\'s own command still could' }

const READ = { read: 'read', unavailable: 'could not be read', 'not-read': 'not read' }
const GATES = { passed: 'passed', failed: 'failed' }

/** What came and went of a list a scope difference names; empty when neither is known. */
const changesOf = ({ added = [], removed = [] }) => added.length || removed.length ? ` (${[added.length ? `added ${few(added)}` : null, removed.length ? `no longer ${few(removed)}` : null].filter(Boolean).join('; ')})` : ''

/** What one drive did with stored results; empty for a drive without them. */
function driveWords (s) {
  if (!s?.tested) return []
  const t = s.tests
  const lines = [s.mode === 'results' ? `Stored results were used: ${s.supplied} given, ${s.reused.length} reused${s.reused.length ? ` (${few(s.reused)})` : ''}.` : `Without stored results: ${s.reason ?? 'every module was tested'}.`,
    `Tests: ${count(t.fresh)} passed fresh, ${count(t.reused)} reused, ${count(t.skipped)} skipped, ${count(t.failed)} failed.`,
    // Another unit than tests: one test runs on every thread that declares it.
    `Thread runs: ${count(s.threadRuns.ran)} ran, ${count(s.threadRuns.reused)} reused.`,
    `Expected test time ${seconds(s.expected)}; time saved ${seconds(s.saved)}.`]
  if (s.answer?.state === 'mismatch') lines.push('The returned results refer to different test inputs and cannot be used.')
  if (s.fallback) lines.push(`The drive ran a second time without stored results: ${s.fallback.reason} (${s.fallback.state}, ${s.fallback.dir}).`)
  if (s.incomplete.length) lines.push(`Incomplete coverage, nothing says these were tested: ${few(s.incomplete)}.`)
  if (s.waited?.ms) lines.push(`It waited ${Math.round(s.waited.ms / 1000)} s while ${s.waited.for.map((h) => `run ${h.runId} (${h.kind} drive)`).join(', ')} tested the same module content.`)
  for (const w of s.withheld) lines.push(`Not given to the drive: the result of ${w.module}; ${w.reason}.`)
  for (const v of s.voided) lines.push(`${v.module} ${v.reason === 'interrupted' ? 'was cut short' : 'failed'}: ${FILES[v.file]}${v.path ? ` (${v.path})` : ''}.`)
  return lines
}

/** The modules check of a run: the modules with their reasons, the wider scope, the counts and what was written. Null for a check without a scope. */
export function modulesWords (check, delivery = null) {
  const scope = check?.modules?.scope
  if (!scope) return null
  const lines = scope.modules.map((m) => `- \`${m.module}\`: ${m.reasons.join('; ')}`)
  for (const d of scope.core) lines.push(`- core directory \`${d}\`: changed by the revision`)
  const elsewhere = scope.subscribersElsewhere
  lines.push('', elsewhere.state !== 'read' ? `Hook subscribers in other projects were not read${elsewhere.reason ? ` (${elsewhere.reason})` : ''}: there may be some.`
    : elsewhere.modules.length ? `Hook subscribers in other projects, tested there: ${elsewhere.modules.map((m) => `${m.module} (${m.project})`).join(', ')}.` : 'Hook subscribers in other projects: none.')
  const since = check.modules.sincePreview
  if (since) {
    const parts = [since.added.length ? `added ${few(since.added)}` : null, since.removed.length ? `no longer ${few(since.removed)}` : null, since.extra ? `other modules ${since.extra.before} → ${since.extra.after}${changesOf(since.extra)}` : null,
      since.subscribers ? `subscribers in other projects${since.subscribers.state ? ` ${READ[since.subscribers.state.before]} → ${READ[since.subscribers.state.after]}` : ''}${changesOf(since.subscribers)}` : null,
      ...['revision', 'deployment', 'options'].filter((k) => since[k]).map((k) => `another ${k === 'options' ? 'set of options' : k}`)].filter(Boolean)
    lines.push(`Changed since the list ${since.of === 'shown' ? 'the start was shown' : 'read at the start'}: ${parts.join('; ')}.`)
  }
  const interruption = interruptedModuleProof(check)
  if (interruption) lines.push('The comparison was inconclusive because ' + interruption + '. Delivery remains blocked.')
  else if (check.modules.inheritedFailures?.length) lines.push(`The same failures reproduced on the candidate and its base (${check.modules.proof.baseCommit}): ${few(check.modules.inheritedFailures.map(f => f.test))}.`)
  else if (check.modules.proof) lines.push('The comparison with the saved base did not prove that the failures were inherited.')
  if (check.modules.saved?.written?.length) lines.push(`Saved after the drive: ${few(check.modules.saved.written)}.`)
  lines.push(...driveWords(check.stored))
  if (!check.stored && scope.options.storedResults === 'not supported') lines.push(`Stored results are not used: ${scope.options.reason}.`)
  for (const s of check.subscribers ?? []) {
    lines.push('', `The hook subscribers of ${s.project} ran in a drive of that project: ${s.modules.join(', ')}, ${GATES[s.gating] ?? 'did not complete'}${s.durationMs ? ` in ${Math.round(s.durationMs / 1000)} s` : ''}${s.dir ? ` (${s.dir})` : ''}${s.error ? `: ${s.error}` : ''}.`)
    for (const f of s.selftestFailures ?? []) lines.push(`- \`${f.test}\`${f.module ? ` of \`${f.module}\`` : ''}: failed`)
    lines.push(...driveWords(s.stored))
  }
  const extra = check.modules.extra
  if (extra) {
    lines.push('', `The other ${extra.modules} modules of the tree ran apart, because ${extra.reason}: ${{ passed: 'they passed', caused: 'this revision broke some of them', 'failed-before': 'what failed had failed before', incomplete: 'incomplete coverage, which is no pass' }[extra.state]}${extra.detail ? ` (${extra.detail})` : ''}.`)
    for (const f of extra.failures) lines.push(`- \`${f.test}\`${f.module ? ` of \`${f.module}\`` : ''}: ${VERDICTS[f.verdict]} (${f.detail})`)
    lines.push(...driveWords(extra.stored))
  }
  const results = delivery?.moduleResults
  if (results) {
    lines.push('', results.written.length ? `Stored results written into the source: ${few(results.written)}.` : 'No stored result was written into the source.')
    for (const s of results.skipped) lines.push(`- not written${s.module ? ` for \`${s.module}\`` : ''}: ${s.reason}`)
    if (results.error) lines.push(`- writing them failed: ${results.error}`)
  }
  return lines
}
