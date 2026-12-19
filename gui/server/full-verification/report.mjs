// The text of a red cycle: failing tests with excerpts, the flaky section, attachments, and the issue report.
import fs from 'node:fs/promises'
import path from 'node:path'
import { selftestReport } from '../runtime/baseline-failures.mjs'
import { movingPaths, SHOWN_PATHS } from '../runtime/full-verification-snapshot.mjs'

/** Failing tests shown in a red issue's body; every one is in its failing-tests attachment. */
export const SHOWN_FAILURES = 30

const EXCERPT_CHARS = 2000

const STACK_LINES = 20

/**
 * The failing tests of a stage's full check, each with its basis: a failure the previous green
 * drive does not have (`new`), a failure no comparison could judge (`unjudged`: no or an incomplete
 * baseline; for a failed command, the failures its own output names, `parsed` from
 * baseline-failures.mjs failureFingerprints), or a failed required command nothing narrower names
 * (`command`). Unstable failures are ignored by the gate and are not listed.
 */
export function failingTestsOf (check, parsed = []) {
  const out = []
  const seen = new Set()
  const add = ({ command, test, message = null, context = null }, basis) => {
    const key = `${command}\u0000${test}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ command, test, basis, ...(message ? { message } : {}), ...(context ? { context } : {}) })
  }
  const namedIn = (command) => parsed.filter((f) => f.command === command && f.test && f.test !== '(command)')
  // Named failures from a command's own output always take precedence over a whole-command entry, whatever
  // the comparison said ('passes on the base', a timeout, an exit code that differs): its reason stays as context.
  const addNamedFirst = (f, basis) => {
    const named = f.test === '(command)' ? namedIn(f.command) : []
    if (named.length) named.forEach((n) => add({ ...n, context: f.message }, basis))
    else add(f, basis)
  }
  for (const f of check?.selftest?.newFailures ?? []) add(f, 'new')
  // Failed here and passed only alone in the previous green cycle (full-verification-drive.mjs): never inherited.
  for (const f of check?.flakyAgain ?? []) add(f, 'flaky-again')
  for (const f of check?.selftest?.unjudged ?? []) add(f, 'unjudged')
  for (const f of check?.failures?.newFailures ?? []) addNamedFirst(f, 'new')
  if (check?.result?.result === 'failed' && check.gating !== 'passed') {
    // A failed command no comparison named (no baseline, an unreadable or differing base): what its output names, else the command.
    for (const c of (check.result.commands ?? []).filter((c) => c.required !== false && !c.passed && !out.some((f) => f.command === c.id))) {
      const named = namedIn(c.id)
      if (named.length) named.forEach((f) => add(f, 'unjudged'))
      else add({ command: c.id, test: '(command)', message: `exit ${c.exitCode ?? c.signal ?? 'none'}${c.timedOut ? ' (timed out)' : ''}` }, 'command')
    }
  }
  return out
}

/** The failed entry of a named test in a selftest report (the walk selftestStates makes). */
function reportEntry (report, test) {
  let found = null
  const walk = (o) => {
    if (found) return
    if (Array.isArray(o)) return o.forEach(walk)
    if (!o || typeof o !== 'object') return
    if (o.test === test && !o.skipped && (o.error || o.stack)) { found = o; return }
    Object.values(o).forEach(walk)
  }
  walk(report)
  return found
}

const asText = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2))

/**
 * A failing test's excerpt: its own selftest-report entry (error and the start of its stack),
 * else the lines around its name in the command's log, else the command's stderr tail.
 */
export async function excerptOf ({ runDir, dir, command, test, commands = [] }) {
  const base = path.join(runDir ?? '', dir ?? '')
  const clip = (text, source) => ({ source, text: text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}\n… (excerpt cut at ${EXCERPT_CHARS} characters; the whole log is ${path.join(dir ?? '', `${command}.log`)} in the run directory)` : text })
  const read = (name) => (runDir ? fs.readFile(path.join(base, name), 'utf8').catch(() => null) : null)
  if (test !== '(command)') {
    // Read directly: readReport gives nothing for a report command that did not pass.
    const stdout = await read(`${command}.stdout`)
    const parsed = stdout === null ? null : selftestReport(stdout)
    const entry = parsed?.report ? reportEntry(parsed.report, test) : null
    if (entry) {
      const stack = entry.stack ? asText(entry.stack).split('\n').slice(0, STACK_LINES).join('\n') : null
      return clip([entry.error ? asText(entry.error) : null, stack].filter(Boolean).join('\n'), 'selftest report')
    }
    const lines = (await read(`${command}.log`))?.split('\n') ?? []
    const at = lines.findIndex((l) => l.includes(test))
    if (at >= 0) return clip(lines.slice(Math.max(0, at - 5), at + 6).join('\n'), 'log')
  }
  const stderr = commands.find((c) => c.id === command)?.stderr
  if (stderr) return clip(stderr, 'stderr tail')
  const log = test === '(command)' ? await read(`${command}.log`) : null
  if (log) return clip(log.split('\n').slice(-20).join('\n'), 'log tail')
  return { source: null, text: null }
}

/** A Markdown fence longer than any backtick run in the text. */
function fenced (text) {
  const fence = '`'.repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1)
  return `${fence}text\n${text}\n${fence}`
}

export const failureBlock = (f) => [`### \`${f.command}: ${f.test}\` (${f.basis})`, '', ...(f.from ? [`From the instance entry of \`${f.from.project}\`${f.from.driveId ? ` (drive \`${f.from.driveId}\`)` : f.from.runId ? ` (run \`${f.from.runId}\`)` : ''}.`, ''] : []), ...(f.message ? [f.message, ''] : []),
  ...(f.context ? [`The command against the previous green drive: ${f.context}.`, ''] : []),
  f.excerpt?.text ? `${fenced(f.excerpt.text)}\n_From the ${f.excerpt.source}._` : 'No excerpt found: neither the selftest report, the log nor the stderr tail names it.', ''].join('\n')

export const plural = (n, one, many) => (n === 1 ? one : many)

/** The flaky tests of an entry, apart from its failing ones: failed in the whole suite, passed when rerun alone. */
const flakySection = (flaky) => ['## Flaky: failed in the whole suite, passed alone on the same instance', '',
  'These do not make the stage red; each is recorded in the project\'s selftest history as a failure and a pass on one tree.', '',
  ...flaky.map((f) => `- \`${f.command}: ${f.test}\` (rerun in \`${f.dirs?.join('\`, \`') ?? f.dir ?? 'unknown'}\`)`), ''].join('\n')

/** Why an entry's failed tests were or were not rerun, in a line. */
const rerunLine = (rerun) => !rerun ? null
  : rerun.state === 'ran' ? `- Rerun of failed tests alone: ${rerun.tests.length} rerun, ${rerun.tests.filter((t) => t.rerun === 'passed').length} passed alone (flaky), ${rerun.tests.filter((t) => t.rerun !== 'passed').length} failed again or not observed`
    : rerun.state === 'skipped' ? `- Rerun of failed tests alone: not done, ${rerun.reason}: ${rerun.message}`
      : `- Rerun of failed tests alone: ${rerun.state}${rerun.error ? ` (${rerun.error})` : ''}`

/** What testing by changed modules would have missed: a module that failed with the contents it passed with in the last cycle. */
const selectionLine = (s) => !s ? null
  : s.missed.length ? `- Not caught by testing the changed modules: ${s.missed.map((m) => `${m.module} (${m.tests.join(', ')})`).join('; ')}. Their contents and direct dependencies are the same as in \`${s.since.driveId}\` of ${s.since.at}, where they passed. Changed since then: ${s.changed.length ? `${s.changed.slice(0, 20).join(', ')}${s.changed.length > 20 ? ` and ${s.changed.length - 20} more` : ''}` : 'no module'}.`
    : `- Each failing module changed since \`${s.since.driveId}\` of ${s.since.at}, has a changed direct dependency, or failed there too: testing the changed modules names it.`

/** Every failing test with its excerpt, in parts of at most `maxBytes`, split only between tests. */
export function failureAttachments ({ name, failures, unread = [], flaky = [], maxBytes }) {
  const head = (i, n) => `# Failing tests: ${name}${n > 1 ? ` (part ${i} of ${n})` : ''}\n\nAll ${failures.length} failing ${plural(failures.length, 'test', 'tests')} with ${plural(failures.length, 'its excerpt', 'their excerpts')}.\n\n`
  const blocks = failures.map(failureBlock)
  if (flaky.length) blocks.push(flakySection(flaky))
  if (unread.length) blocks.push(['## Reports that could not be read', '', ...unread.map((u) => `- \`${u.command}\`: ${u.reason}`), ''].join('\n'))
  const headroom = Buffer.byteLength(head(9999, 9999))
  const parts = []
  let current = []
  let bytes = headroom
  for (const block of blocks) {
    const size = Buffer.byteLength(block) + 1
    if (current.length && bytes + size > maxBytes) { parts.push(current); current = []; bytes = headroom }
    current.push(block)
    bytes += size
  }
  if (current.length) parts.push(current)
  return parts.map((blocksOf, i) => ({ name: parts.length === 1 ? 'failing-tests.md' : `failing-tests-${i + 1}.md`, text: head(i + 1, parts.length) + blocksOf.join('\n') }))
}

/** The report of a red project's issue: the cycle, the run, why it is red, the first failing tests, then what changed. */
export function redIssueReport ({ record, entry, name, stage, failures, unread = [], flaky = [], parts = [], changes = null }) {
  const lines = [`# ${name}`, '',
    `The full verification ${record.id} found ${entry.project} red on ${stage}. The cycle opened this issue with that cycle's evidence; no version was bumped.`, '',
    `- Cycle: \`${record.id}\` (record \`issues/.verification/${record.date}/cycle.json\`)`,
    entry.mode === 'derived' ? `- No drive of its own: the entry is derived from the instance entries of this cycle whose snapshots materialized ${entry.project}'s checkout (${entry.derived?.rule ?? 'every one green'}).`
      : entry.mode === 'instance' ? `- Drive: \`${entry.driveId}\` on stage instance \`${entry.instance?.name ?? 'none created'}\`${entry.instance?.destroyed ? (entry.instance.destroyed.passed ? ' (destroyed)' : ` (its destroy failed: ${entry.instance.destroyed.error})`) : ''}; evidence \`${entry.evidence?.dir ?? entry.runDir ?? 'none'}\`` : entry.runId ? `- Run: \`${entry.runId}\` in \`${entry.runHome}\`` : '- Run: none started']
  if (entry.derived) {
    lines.push('- Derived from:')
    for (const f of entry.derived.from) {
      const bad = entry.derived.red.find((r) => r.project === f.project)
      lines.push(`  - \`${f.project}\` on ${f.stage ?? 'its stage'}: ${bad ? bad.reason : 'green'}${f.driveId ? `, drive \`${f.driveId}\`` : f.runId ? `, run \`${f.runId}\`` : ''}; evidence \`${f.evidence ?? 'none'}\``)
    }
    if (entry.derived.unmaterialized?.total) lines.push(`- Framework paths no instance's snapshot held (untested): ${entry.derived.unmaterialized.total}, first ${entry.derived.unmaterialized.paths.map((p) => `\`${p}\``).join(', ')}`)
  }
  if (entry.incomplete) lines.push(`- Incomplete: ${entry.incomplete.reason}: ${entry.incomplete.message}`)
  if (entry.status) lines.push(`- Run status: ${entry.status}${entry.blockedReason ? ` (${entry.blockedReason})` : ''}${entry.release ? `; release ${entry.release.status}` : ''}`)
  if (entry.refusal) lines.push(`- Not started: ${entry.refusal.code ? `${entry.refusal.code}: ` : ''}${entry.refusal.message}`)
  if (entry.check) {
    lines.push(`- Full check: ${entry.check.result ?? 'no result'}, gate ${entry.check.gating}${entry.check.baseline?.cycleId ? `, compared with cycle ${entry.check.baseline.cycleId}` : ', no previous green cycle to compare with'}`)
    if (entry.check.selftestVerdict) lines.push(`- Selftest comparison: ${entry.check.selftestVerdict}${entry.check.selftestReason ? ` (${entry.check.selftestReason})` : ''}`)
  }
  if (entry.selftestPartitions) {
    const p = entry.selftestPartitions
    lines.push(`- Verified ${p.count} selftest results on ${p.threads} threads in ${p.mode} mode. The worker on ${p.worker} took ${Math.round(p.workerMs / 1000)} s. The remaining threads on ${p.others} took ${Math.round(p.othersMs / 1000)} s.${p.fallback ? ' Fallback reason ' + p.fallback + '.' : ''}`)
  }
  if (entry.partitionFailure) lines.push('- Incomplete selftest evidence. ' + entry.partitionFailure)
  if (entry.selftestCleanup?.passed === false) lines.push('- Selftest instance removal failed for ' + entry.selftestCleanup.name)
  if (entry.browserDrive) {
    const b = entry.browserDrive
    lines.push(`- Browser checks ran in ${b.mode} mode on ${b.instance ?? 'an unavailable instance'} with result ${b.result}. Evidence is in ${b.dir}.${b.error ? ' ' + b.error : ''}`)
  }
  if (rerunLine(entry.rerun)) lines.push(rerunLine(entry.rerun))
  if (selectionLine(entry.storedResults?.selection)) lines.push(selectionLine(entry.storedResults.selection))
  const moving = entry.snapshotDuringEdits ? movingPaths(entry.snapshotMotion) : []
  if (entry.snapshotDuringEdits) {
    const m = entry.snapshotMotion
    lines.push(`- Snapshot taken during edits: ${m.during?.total ?? 0} ${plural(m.during?.total ?? 0, 'path', 'paths')} changed while it was read, ${m.recent?.total ?? 0} within ${Math.round((m.windowMs ?? 0) / 60000)} minutes before it (newest change ${m.newest?.at ?? 'unknown'}${m.newest ? ` in \`${m.newest.path}\`` : ''}). The failures may come from a half-done change; the verdict was not changed.`)
  }
  lines.push('')
  if (moving.length) lines.push('## Moving paths at snapshot time', '', ...moving.map((p) => `- \`${p.checkout}\`: \`${p.path}\``), ...(moving.length >= SHOWN_PATHS ? ['', `The first ${moving.length} are shown; the cycle record's \`snapshotMotion\` has the totals.`] : []), '')
  if (failures.length) {
    lines.push(entry.derived ? `## Failing tests of the instance entries it is derived from (${failures.length})` : `## Failing tests (${failures.length})`, '')
    if (failures.length > SHOWN_FAILURES) lines.push(`The first ${SHOWN_FAILURES} are shown here; every one is in the attachment named below.`, '')
    for (const f of failures.slice(0, SHOWN_FAILURES)) lines.push(failureBlock(f))
  } else lines.push('## Failing tests', '', entry.derived ? 'The instance entries it is derived from name no failing test; the lines above say why each is not green.' : 'The check names no failing test; the run status above says why the stage is red.', '')
  // What changed since the last verification, right after the failing tests (changesSection).
  if (changes) lines.push(changes)
  if (unread.length) lines.push('## Reports that could not be read', '', ...unread.map((u) => `- \`${u.command}\`: ${u.reason}`), '')
  if (flaky.length) lines.push(flakySection(flaky))
  if (parts.length) lines.push(`All ${failures.length} failing ${plural(failures.length, 'test', 'tests')} with ${plural(failures.length, 'its excerpt', 'their excerpts')}: ${parts.map((p) => `\`${p.name}\``).join(', ')} on the report step (000).`, '')
  return lines.join('\n')
}

export const report = ({ project, stage }) => `# Full verification of ${project} on ${stage}

This is the panel's full verification (a cycle after a number of deliveries, on request, or at a
configured time), not a reported problem. Release the project's development
checkout as it stands to the staging environment \`${stage}\` and assess that release as for any staging
release. After the release, the engine drives the project's full check tier on the same snapshot and
compares it with the previous green cycle; a new failure stops the run on its own.

Nothing is to be changed, delivered or opened: no source edit, no version bump, no issue. Accept the
release when the release evidence shows it healthy; reject it, with the evidence, when it does not.
`
