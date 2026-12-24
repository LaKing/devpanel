import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isSelftestReport, isSuiteLevel, selftestReport } from './baseline-failures/selftest-report.mjs'
import { driveCommands, exitedOnItsOwn } from './instance-drive.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const MODULE_PROOF_VERSION = 2
export const transient = /tim[e ]+d?[- ]?out|deadline|ETIMEDOUT|out of memory|ECONN(?:RESET|REFUSED)|EAI_AGAIN|ENOSPC|SIG(?:TERM|KILL)|socket hang up|heap limit|\bOOM\b/i
export const observationKey = (failures, signatures) => digest(failures.map(({ command, module, test }, i) => [command, module, test, signatures[i]]))

// Some runners put only the first line of a multiline assertion in JSON.
// The unprefixed FAIL block carries the file list and stack. Bind those lines
// verbatim, omitting only the elapsed time in the runner's heading.
function diagnosticBlocks (stdout, wanted) {
  const blocks = new Map()
  const lines = stdout.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('FAIL ')) continue
    const header = /^FAIL (\S+)(?: — (.*))?$/.exec(lines[i].trimEnd().replace(/ \(\d+ms\)$/, ''))
    if (!header || !wanted.has(header[1])) return null
    const extra = []
    while (/^[ \t]/.test(lines[i + 1])) extra.push(lines[++i])
    if (!blocks.has(header[1])) blocks.set(header[1], [])
    blocks.get(header[1]).push({ heading: header[2] || 'failed', extra })
  }
  return blocks
}

// The runner prints failure details and appends the corresponding report rows
// in the same order. Attach them before sorting by thread. A partial set of
// blocks, repeated thread or unnamed duplicate cannot establish inheritance.
function testSignature (rows, blocks) {
  const threads = new Map()
  let failures = 0
  for (const row of rows) {
    const thread = row.thread ?? null
    if (threads.has(thread) || (thread === null ? rows.length > 1 : typeof thread !== 'string' || !thread.trim())) return null
    if (!row.error && !row.stack) {
      threads.set(thread, null)
      continue
    }
    const block = blocks?.[failures]
    failures++
    if (![row.error, row.error?.message, row.stack].some(x => typeof x === 'string' && x.trim()) ||
        (blocks && block?.heading !== row.error) || (row.treeWide && !block) ||
        (typeof row.error === 'string' && /:\s*$/.test(row.error) && !row.stack && !block?.extra.some(line => line.trim())) ||
        transient.test(JSON.stringify([row.error, row.stack, block?.extra]))) return null
    threads.set(thread, digest([row.test, row.module, thread, row.error, row.stack, block?.extra]))
  }
  if (!failures || (blocks && failures !== blocks.length)) return null
  // Preserve the digest of existing single-thread observations. In a group,
  // bind every thread, including passes, independent of scheduling order.
  if (threads.size === 1) return threads.values().next().value
  return digest([...threads].sort(([a], [b]) => a < b ? -1 : 1))
}

export function failureSignatures (report, failures, stdout = '') {
  const wanted = new Map(failures.map(f => [f.test, f.module]))
  if (!wanted.size || wanted.size !== failures.length) return null
  const blocks = diagnosticBlocks(stdout, wanted)
  if (!blocks) return null
  const seen = new Map(failures.map(f => [f.test, []]))
  let ambiguous = false
  function visit (row) {
    if (!row || typeof row !== 'object') return
    if (typeof row.test === 'string') {
      if (wanted.has(row.test)) {
        if (!row.module || row.module !== wanted.get(row.test) || row.skipped || row.reused || isSuiteLevel(row.test)) ambiguous = true
        seen.get(row.test).push(row)
      } else if (row.error || row.stack) ambiguous = true
    }
    Object.values(row).forEach(visit)
  }
  visit(report)
  if (ambiguous) return null
  const signatures = failures.map(f => testSignature(seen.get(f.test), blocks.get(f.test)))
  return signatures.every(Boolean) ? signatures : null
}

export function changedProofInputs (entries, target, failures) {
  const scripts = [target.modules.test.run, target.modules.targeted.test].map(s => s.split(/\s+/)[0].replace(/^\.\//, ''))
  return entries?.some(e => {
    if (e.status === 'unchanged') return false
    if (scripts.includes(e.path)) return true
    return failures.some(f => e.path.startsWith(f.module + '/') &&
      /^(?:selftests?|tests?|specs?)(?:@[^/]+)?(?:\/|\.|$)/i.test(e.path.slice(f.module.length + 1)))
  })
}

export const requiredFor = (target, check) => [...driveCommands(target, check.stageInstance?.fresh), ...(target.finallyCommands ?? [])]
  .filter(c => c.required !== false).map(c => c.id)

function complete (check, id, required) {
  if (!['passed', 'failed'].includes(check.result) || check.error || !check.dir || !check.treeIdentity ||
      !check.materialization?.verified || !check.materialization.afterCommands || check.diagnostic || check.prepared ||
      check.stored?.error || check.stored?.answer?.unaccounted ||
      (check.stored?.mode === 'results' && check.stored.answer?.state !== 'valid') ||
      check.stageInstance?.disturbedBy?.length || check.stageInstance?.foreignSync || check.stageInstance?.baseChanged) return false
  const after = check.materialization.afterCommands
  if (after.modified !== 0 || after.deleted !== 0 || after.reappeared !== 0) return false
  const commands = check.commands ?? []
  if (typeof id !== 'string' || !id || !Array.isArray(required) || !required.includes(id) || !Array.isArray(commands) ||
      commands.some(c => !c?.id || typeof c.passed !== 'boolean') ||
      required.some(key => commands.filter(c => c.id === key).length !== 1)) return false
  // An optional measurement can exit unsuccessfully without invalidating the
  // test. An interrupted or unlaunchable command still leaves the drive in doubt.
  const failed = commands.filter(c => !c.passed && (c.required !== false || required.includes(c.id) || !exitedOnItsOwn(c)))
  if (commands.some(c => c.timedOut || c.signal || c.unavailable || c.error || c.fromSmoke || (c.passed && c.exitCode !== 0))) return false
  return check.result === 'failed' ? failed.length === 1 && failed[0].id === id && failed[0].exitCode === 1 : !failed.length
}

export async function proofSignatures (runDir, target, check, failures) {
  const id = target.modules.test.id + '-1'
  if (target.stageInstance?.baseIdentity && !check.stageInstance?.baseIdentity) return null
  if (!complete(check, id, requiredFor(target, check)) || !isSelftestReport(target.commands.find(c => c.id === id)?.report)) return null
  const stdout = await fs.readFile(path.join(runDir, check.dir, id + '.stdout'), 'utf8').catch(() => null)
  return stdout ? failureSignatures(selftestReport(stdout).report, failures, stdout) : null
}

// A drive that failed before its test command finished: a load, restart or readiness step ended it, or the command timed out,
// got a signal or could not start, so it observed nothing. The
// candidate's tests ran on this revision before, and the base is not the author's, so neither is an answer to the author.
const neverTested = (proof, side) => side?.result === 'failed' && Array.isArray(side.commands) && !side.commands.some(c => c.id === proof.command && !c.interrupted && !c.timedOut)

/**
 * Whether the comparison saw `test` pass on the base, so its failure is this candidate's. One proof covers every failure of
 * a drive: it stays unproven when one of them is new, and says nothing then against the others (`base.passed`). A record
 * without that list speaks for all of them.
 */
export const baseRefutes = (proof, test) => proof?.state === 'unproven' && proof.reason !== 'stage-base-changed' &&
  ['passed', 'failed'].includes(proof.base?.result) && !neverTested(proof, proof.base) && (proof.base.passed?.includes(test) ?? true)

// A failed comparison leaves the raw gate closed. Only a failure to obtain an
// observation stops the repair loop. A healthy drive with different evidence
// still sends the original failure to the author. Older records lack reason.
export function interruptedModuleProof (check) {
  const proof = check?.modules?.proof
  if (check?.tier !== 'modules' || proof?.state !== 'unproven' || !check.modules.selftestFailures?.length ||
      check.error || check.modules.reportUnreadable?.length || check.subscribers?.some(s => s.gating !== 'passed')) return null
  if (proof.reset?.passed === false) return 'the candidate instance could not be removed before testing the base'
  if (proof.reason === 'stage-base-changed') return 'the stage base changed or became unreadable during the comparison'
  if (proof.reason === 'memory-pressure') return 'memory pressure prevented the comparison from starting'
  if (proof.reason === 'dependency-sync') return 'a dependency update interrupted the comparison'
  if (proof.base?.result === 'unavailable') return 'the saved base could not be checked'
  if (proof.candidate?.result === 'unavailable') return 'the candidate could not be checked again'
  for (const [side, name] of [[proof.candidate, 'candidate'], [proof.base, 'base']]) {
    if (neverTested(proof, side)) return `the ${name} instance did not reach the tests or did not finish them (${side.commands.find(c => !c.passed)?.id ?? 'no command'} failed)`
  }
  return null
}

// The decision is replayed at closure and after restart, against the saved
// revision, exact failure list and both independent check directories.
export function provenInheritance (check, run) {
  const { proof, inheritedFailures: rows } = check.modules
  if (!Array.isArray(rows) || !rows.length || proof?.version !== MODULE_PROOF_VERSION || proof.state !== 'inherited' ||
      !proof.baseCommit || proof.baseCommit !== run?.workspace?.baseCommit ||
      !check.revision || proof.revision !== check.revision || !complete(check, proof.command, proof.required) ||
      !Array.isArray(proof.signatures) || proof.signatures.length !== rows.length ||
      rows.some(f => !f?.test || !f.module || f.command !== proof.command || f.fromAnswer || f.modules) ||
      proof.key !== observationKey(rows, proof.signatures) ||
      proof.candidate?.revision !== check.revision || proof.candidate?.treeIdentity !== check.treeIdentity ||
      proof.base?.baseCommit !== proof.baseCommit || !proof.base?.baseFingerprint || !proof.base?.treeIdentity || proof.base.baseMatchesSnapshot !== true ||
      (check.stageInstance && (!proof.reset?.passed || proof.reset.name !== check.stageInstance.name || !proof.base.fresh)) ||
      new Set([check.dir, proof.candidate.dir, proof.base.dir]).size !== 3) return false
  return [proof.candidate, proof.base].every(o => o.dir && ['passed', 'failed'].includes(o.result) &&
    (o.stageBase ?? null) === (check.stageInstance?.baseIdentity ?? null) &&
    Array.isArray(o.signatures) && o.signatures.length === rows.length &&
    o.signatures.every((s, i) => /^[\da-f]{64}$/.test(s) && s === proof.signatures[i]))
}
