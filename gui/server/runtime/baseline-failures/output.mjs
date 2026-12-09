// Failures read from command output: the parts of a TAP or plain output, their fingerprints, and the comparison of
// a candidate's failures with the base's.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { FENCE_NOTICES } from '../remote-check-process.mjs'

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex')

const clip = (text) => String(text ?? '').slice(0, 240)

// F1-b: remote check directory, unit names, local mkdtemp directory.
const ENGINE_NAMES = /devpanel-check-(?:[0-9a-f]{12}-[0-9a-f]{12}|[0-9a-f]{24}|[A-Za-z0-9]{6})\b/g

const STDERR = '--- stderr ---'

const FAIL = /^\s*(?:FAIL(?:ED)?|not ok|✗|✘|×)(?=[\s:]|$)/

const PASS = /^\s*(?:PASS|ok|✓|✔)(?=[\s:]|$)/

const SEPARATOR = /\s(?:—|-)\s|:\s/

// F2-b: a test point, nested in whole 4-space levels.
const POINT = /^((?: {4})*)(not ok|ok) (\d+)(?: - (.*))?$/

const TRAILER = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms']

/**
 * The command's own stdout and stderr from its log (F1-a), or null when the
 * log is not the runner's. The runner writes `$ <run>`, a blank line, stdout,
 * then `\n--- stderr ---\n` and stderr when there is any, then the exit line;
 * the separate `.stdout` file says exactly where stdout ends.
 */
export function commandOutput (log, run, stdout = null) {
  const head = `$ ${run}\n\n`
  const text = String(log).replace(/\r\n/g, '\n')
  const footer = /\n--- exit [^\n]* ---\n$/.exec(text)
  if (!text.startsWith(head) || !footer) return null
  const body = text.slice(head.length, footer.index)
  const separator = `\n${STDERR}\n`
  const out = stdout === null ? null : String(stdout).replace(/\r\n/g, '\n')
  const end = out !== null && body.startsWith(out) ? out.length : body.indexOf(separator) < 0 ? body.length : body.indexOf(separator)
  const rest = body.slice(end)
  if (rest !== '' && !rest.startsWith(separator)) return null
  return { stdout: body.slice(0, end), stderr: rest === '' ? null : rest.slice(separator.length) }
}

// A final newline ends the last line; it is not a blank line of its own.
const splitLines = (text) => text === '' ? [] : text.replace(/\n$/, '').split('\n')

function identity (line) {
  const rest = line.replace(/^\s*(?:FAIL(?:ED)?|not ok|✗|✘|×):?\s*/, '')
  const m = SEPARATOR.exec(rest)
  return { test: m ? rest.slice(0, m.index) : rest, message: m ? rest.slice(m.index + m[0].length) : '' }
}

function fingerprinted (command, failures) {
  // `key` is a TAP test's full path (JSON), so names containing ' > ' cannot collide.
  return failures.map((f) => ({ command, test: clip(f.test), message: clip(f.message), fingerprint: sha256([command, f.key ?? f.test, f.lines.join('\n')].join('\0')) }))
}

function tapParts (command, lines) {
  const failures = []; const passes = []; const unattributed = []
  const stderrAt = lines.indexOf(STDERR)
  const end = stderrAt < 0 ? lines.length : stderrAt
  // F2-e(iii): the top-level plan and the exact trailer, last on stdout.
  let stop = end
  while (stop > 0 && lines[stop - 1] === '') stop--
  const tail = lines.slice(stop - 9, stop)
  const trailer = stop >= 10 && /^1\.\.\d+$/.test(tail[0]) && TRAILER.every((key, i) => new RegExp(`^# ${key} \\d+(?:\\.\\d+)?$`).test(tail[i + 1]))
  const bodyEnd = trailer ? stop - 9 : end
  // C6: a test's identity is the path of enclosing test names. node:test opens
  // each test with `# Subtest: X` at its own depth and closes it with its point
  // at that depth, so `parents[k]` is the test open at depth k. A point whose
  // enclosing tests are not all open, or that closes a different name than the
  // one opened at its depth, leaves the hierarchy unestablished: not-made.
  const parents = []
  let ambiguous = null
  for (let i = 1; i < bodyEnd; i++) {
    const line = lines[i]
    const point = POINT.exec(line)
    if (point) {
      const [, indent, kind, , name = ''] = point
      const depth = indent.length / 4
      // (Array.from: a skipped depth is a hole, which `some` would not visit.)
      if (Array.from({ length: depth }, (_, k) => parents[k]).some((p) => p === undefined)) ambiguous ??= `the enclosing tests of "${name}" are not established`
      if (parents[depth] !== undefined && parents[depth] !== name) ambiguous ??= `"${name}" closes the test opened as "${parents[depth]}"`
      const path = [...parents.slice(0, depth), name]
      parents.length = depth
      const block = [`${indent}${kind}${point[4] !== undefined ? ` - ${name}` : ''}`]
      // F2-c: the YAML block opens directly after its point and closes at `<indent>  ...`.
      if (lines[i + 1] === `${indent}  ---`) {
        block.push(lines[i + 1])
        let j = i + 2
        // F2-d: the reporter's timing is the block's first key, at its own depth.
        if (new RegExp(`^${indent}  duration_ms: \\d+(?:\\.\\d+)?$`).test(lines[j] ?? '')) j++
        for (; j < bodyEnd && lines[j] !== `${indent}  ...`; j++) block.push(lines[j])
        if (j < bodyEnd) block.push(lines[j])
        i = j
      }
      if (kind === 'not ok') failures.push({ test: path.join(' > '), key: JSON.stringify(path), message: '', lines: block })
      else passes.push(`${kind} ${JSON.stringify(path)}`)
      continue
    }
    const subtest = /^((?: {4})*)# Subtest: (.*)$/.exec(line)
    if (subtest) {
      // F2-e(i): a header directly before its own point, or opening its nested stream that closes with it.
      const [, indent, name] = subtest
      const next = lines[i + 1] ?? ''
      const own = POINT.exec(next)
      const closing = lines.slice(i + 1, bodyEnd).find((x) => x.startsWith(indent) && !x.startsWith(indent + ' ') && !x.startsWith(indent + '#'))
      const closes = closing && POINT.exec(closing)
      if ((own && own[1] === indent && (own[4] ?? '') === name) ||
          (next.startsWith(indent + '    ') && closes && closes[1] === indent && (closes[4] ?? '') === name)) {
        parents.length = indent.length / 4
        parents[indent.length / 4] = name
        continue
      }
    }
    // F2-e(ii): a nested plan directly before its parent's point.
    const plan = /^((?: {4})+)1\.\.\d+$/.exec(line)
    if (plan) {
      const parent = POINT.exec(lines[i + 1] ?? '')
      if (parent && parent[1] === plan[1].slice(4)) continue
    }
    unattributed.push(line)
  }
  // What follows the trailer (its final newline) and stderr stay as written.
  for (let i = trailer ? stop : end; i < lines.length; i++) unattributed.push(lines[i])
  return { failures: fingerprinted(command, failures), passes, unattributed, ...(ambiguous ? { ambiguous } : {}) }
}

/**
 * A command's output (`{stdout, stderr}`, or stdout alone as a string) split
 * into failure blocks, pass points and unattributed lines.
 */
export function outputParts (command, output) {
  const { stdout, stderr = null } = typeof output === 'string' ? { stdout: output } : output
  const prepare = (text) => splitLines(String(text).replace(/\r\n/g, '\n').replace(ENGINE_NAMES, 'devpanel-check-*'))
  const lines = [...prepare(stdout), ...(stderr === null ? [] : [STDERR, ...prepare(stderr)])]
  if (/^TAP version 1[34]$/.test(lines[0] ?? '')) return tapParts(command, lines)
  const failures = []; const passes = []; const unattributed = []
  let current = null
  let inStderr = false
  for (const line of lines) {
    if (line === STDERR) { current = null; inStderr = true; unattributed.push(line); continue }
    if (!inStderr && FAIL.test(line)) { current = { ...identity(line), lines: [line] }; failures.push(current); continue }
    if (!inStderr && PASS.test(line)) { passes.push(line); current = null; continue }
    if (current) current.lines.push(line)
    else unattributed.push(line)
  }
  return { failures: fingerprinted(command, failures), passes, unattributed }
}

/** Multiset difference: the items of `a` that `b` does not account for. */
function unmatched (a, b, key = (x) => x) {
  const pool = b.map(key)
  return a.filter((x) => { const i = pool.indexOf(key(x)); if (i < 0) return true; pool.splice(i, 1); return false })
}

async function readOutput (runDir, check, command) {
  const dir = path.join(runDir, check.dir ?? '')
  try {
    const stdout = await fs.readFile(path.join(dir, `${command.id}.stdout`), 'utf8').catch(() => null)
    return commandOutput(await fs.readFile(path.join(dir, command.log), 'utf8'), command.run, stdout)
  } catch { return null }
}

const requiredIds = (target) => [...(target?.commands ?? []), ...(target?.finallyCommands ?? [])].filter((c) => c.required !== false).map((c) => c.id)

/** AC1: the failure fingerprints of a check's failed required commands, as stored with a baseline. */
export async function failureFingerprints ({ runDir, check, target }) {
  const required = new Set(requiredIds(target))
  const failures = []
  for (const c of (check.commands ?? []).filter((x) => required.has(x.id) && !x.passed)) {
    const output = await readOutput(runDir, check, c)
    const parts = output === null ? null : outputParts(c.id, output)
    failures.push(...(parts?.failures ?? []), {
      command: c.id, test: '(command)', message: `exit ${c.exitCode ?? c.signal ?? 'none'}${c.timedOut ? ' (timed out)' : ''}`,
      fingerprint: parts ? sha256([c.id, c.exitCode, parts.passes.join('\n'), parts.unattributed.join('\n')].join('\0')) : null,
      ...(parts ? {} : { unreadable: true }), ...(parts?.ambiguous ? { ambiguous: parts.ambiguous } : {})
    })
  }
  return failures
}

/*
 * How a failed required command failed, when that names one failure across
 * revisions of a run (the retry rule, selftest-retry.mjs). Read off the complete
 * log, so an unreadable one names nothing and the failure is retried.
 *
 *   timeout-no-output  it timed out having printed nothing. The status lines of
 *                      systemd-run and ssh around a remote command, and the
 *                      launcher's exact fence notices, are the wrapper's, not the
 *                      command's output
 *   crash:<sha256>     its output holds crash lines, or it died of a core-dump
 *                      signal: the signal and the distinct crash lines, numbers
 *                      and hex ids replaced, so a pid or a restart count does not
 *                      make another crash. Result lines (PASS, FAIL) are not crash
 *                      lines: a test named after a crash is a test
 *
 * Anything else has `way: null`.
 */
const WRAPPER_LINE = /^(?:Running (?:scope )?as unit: |Finished with result: |Main processes terminated with: |Service runtime: |CPU time consumed: |Memory (?:swap )?peak: |IP traffic (?:received|sent): |IO bytes (?:read|written): |Warning: Permanently added |Connection to \S+ closed)/

const LAUNCHER_LINES = new Set(Object.values(FENCE_NOTICES))

const CRASH_LINE = /\b(?:crash(?:ed|es|ing)?|panic(?:ked)?|segmentation fault|core dumped|uncaught|unhandled (?:exception|rejection)|fatal error|out of memory)\b/i

const CORE_SIGNALS = new Set(['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGFPE'])

const crashLineKey = (line) => line.replace(ENGINE_NAMES, 'devpanel-check-*').replace(/\b(?=[0-9a-f]*\d)[0-9a-f]+\b/gi, '#').replace(/\d+/g, '#').trim()

export async function failureIdentities ({ runDir, check }) {
  const identities = []
  for (const c of (check.commands ?? []).filter((x) => x.required !== false && !x.passed)) {
    const output = await readOutput(runDir, check, c)
    if (output === null) { identities.push({ command: c.id, way: null }); continue }
    const lines = [output.stdout, output.stderr ?? ''].flatMap((text) => splitLines(text.replace(/\r\n/g, '\n'))).filter((l) => l.trim() !== '')
    if (c.timedOut && lines.every((l) => WRAPPER_LINE.test(l) || LAUNCHER_LINES.has(l))) { identities.push({ command: c.id, way: 'timeout-no-output' }); continue }
    const crashes = lines.filter((l) => CRASH_LINE.test(l) && !FAIL.test(l) && !PASS.test(l))
    const core = CORE_SIGNALS.has(c.signal) ? c.signal : null
    identities.push(crashes.length || core
      ? { command: c.id, way: `crash:${sha256(JSON.stringify([core, ...[...new Set(crashes.map(crashLineKey))].sort()]))}`, marker: clip(crashes[0]?.trim() ?? core) }
      : { command: c.id, way: null })
  }
  return identities
}

/**
 * The candidate's failed check against the base of the same source revision.
 * `baseline-known` only when every failure of every failed required command is
 * the base's own; otherwise `new-failures` (naming them) or `not-made` (why the
 * comparison could not establish it). Both of those block.
 */
export async function compareFailures ({ runDir, target, base, candidate, sourceRevision }) {
  const record = { verdict: 'not-made', reason: null, sourceRevision, capturedAt: base?.capturedAt ?? base?.at ?? null, baselineDir: base?.dir ?? null,
    baselineKnown: [], newFailures: [], notRun: [], notMade: [],
    instruction: 'Only newFailures count against the candidate; baselineKnown failures occur identically on the unchanged base of the same source revision and do not block. not-made means nothing may be taken as inherited.' }
  const notMade = (reason) => { record.verdict = 'not-made'; record.reason = reason; return record }
  if (!base) return notMade('no baseline of this source revision could be captured')
  if (base.result === 'unavailable') return notMade(`the base could not be checked: ${base.error ?? 'unavailable'}`)
  if ((base.sourceRevision ?? base.baseCommit) !== sourceRevision) return notMade(`the baseline is of ${base.sourceRevision ?? base.baseCommit ?? 'an unknown revision'}, not ${sourceRevision}`)

  const required = requiredIds(target)
  const ran = new Map((candidate.commands ?? []).map((c) => [c.id, c]))
  record.notRun = required.filter((id) => !ran.has(id))
  if (record.notRun.length) record.notMade.push({ command: null, reason: `required ${record.notRun.length === 1 ? 'command' : 'commands'} ${record.notRun.join(', ')} did not run, so ${record.notRun.length === 1 ? 'its' : 'their'} outcome is unknown` })

  for (const c of (candidate.commands ?? []).filter((x) => required.includes(x.id) && !x.passed)) {
    const b = (base.commands ?? []).find((x) => x.id === c.id)
    const whole = (reason) => record.newFailures.push({ command: c.id, test: '(command)', message: reason })
    if (!b) { record.notMade.push({ command: c.id, reason: 'the base did not run it' }); continue }
    if (b.passed) { whole('passes on the base'); continue }
    if (c.timedOut || c.signal || b.timedOut || b.signal) { whole('a timeout or signal is never inherited'); continue }
    if (b.exitCode !== c.exitCode) { whole(`exit ${c.exitCode} here, ${b.exitCode} on the base`); continue }
    const [bo, co] = [await readOutput(runDir, base, b), await readOutput(runDir, candidate, c)]
    if (bo === null || co === null) { record.notMade.push({ command: c.id, reason: 'its log could not be read as the runner wrote it' }); continue }
    const [bp, cp] = [outputParts(c.id, bo), outputParts(c.id, co)]
    const ambiguous = cp.ambiguous ?? bp.ambiguous
    if (ambiguous) { record.notMade.push({ command: c.id, reason: `its test hierarchy could not be established: ${clip(ambiguous)}` }); continue }
    const fresh = unmatched(cp.failures, bp.failures, (f) => f.fingerprint)
    record.newFailures.push(...fresh)
    record.baselineKnown.push(...unmatched(cp.failures, fresh, (f) => f.fingerprint))
    if (fresh.length) continue
    const lost = unmatched(bp.passes, cp.passes)
    if (lost.length) record.notMade.push({ command: c.id, reason: `the base reported results the candidate did not: ${clip(lost.slice(0, 3).join('; '))}` })
    else if (bp.unattributed.join('\n') !== cp.unattributed.join('\n')) record.notMade.push({ command: c.id, reason: 'output outside its failure blocks differs from the base' })
    else if (!cp.failures.length) record.baselineKnown.push({ command: c.id, test: '(command)', message: `exit ${c.exitCode}`, fingerprint: sha256([c.id, c.exitCode, cp.unattributed.join('\n')].join('\0')) })
  }
  if (record.newFailures.length) { record.verdict = 'new-failures'; record.reason = `${record.newFailures.length} ${record.newFailures.length === 1 ? 'failure does' : 'failures do'} not occur on the base` }
  else if (record.notMade.length) return notMade(record.notMade.map((x) => x.command ? `${x.command}: ${x.reason}` : x.reason).join('; '))
  else { record.verdict = 'baseline-known'; record.reason = null }
  return record
}
