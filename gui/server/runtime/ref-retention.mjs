import fs from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { acquireSourceLocks, releaseSourceLocks } from './source-lock.mjs'
import { RefRetirementAborted, gitArgs, retirementEnv, parseRef, listRefs, refFormat } from './ref-retention/git.mjs'
import { inventory, recordedRepository, evaluateRun, realOrNull, proveDelivered } from './ref-retention/inventory.mjs'
export { RUN_ID, RefRetirementAborted, strictGit, parseRef, listRefs, refFormat, retirementTarget } from './ref-retention/git.mjs'
export { inventory, recordedRepository, retentionOf, evaluateRun, proveDelivered } from './ref-retention/inventory.mjs'

/*
 * Retiring refs/devpanel/* of runs that no longer need them (execution-contract.md
 * "Retiring refs/devpanel/*"). When in doubt, keep the ref: a leaked ref costs a
 * few objects, a wrongly retired one loses evidence.
 *
 * A ref goes only when its run sits in an open issue with a readable, settled
 * record whose retention is proven unneeded: an exact apply-to-source delivery
 * whose delivered bytes are committed at the destination's HEAD, or the run was
 * deleted (deleteRun). Packed issues are never read, so their refs stay.
 *
 * Every Git call here is strict (strictGit): replacement objects are ignored and
 * anything on stderr, even beside exit 0, aborts the pass. The deletion is one
 * `update-ref --no-deref --stdin` transaction under the delivery lock, each ref
 * against its expected oid, re-read while the transaction holds its locks.
 *
 * The caller passes `actionsOf` (supervisor.mjs supportedActions): importing the
 * supervisor here would make a cycle.
 */

const count = (map, key) => { map[key] = (map[key] ?? 0) + 1 }

/**
 * What the rule would retire, per repository (`repositories`: [{ repository,
 * projects }]). Read-only: no lock, nothing written; a destination proof made
 * here is a preview (retireRefs proves it again under the lock). Any enumeration
 * error or Git warning throws RefRetirementAborted; there is no partial result.
 */
export async function scanRetirement ({ issuesRoot, repositories, actionsOf }) {
  const index = await inventory(issuesRoot)
  const decisions = new Map()
  const decide = async (entry, repository) => {
    const key = `${entry.issuePath}\0${entry.runId}\0${repository}`
    if (decisions.has(key)) return decisions.get(key)
    let result = await evaluateRun(entry, { actionsOf })
    if (result.ok) {
      const recorded = await realOrNull(recordedRepository(entry.run))
      if (!recorded || recorded !== repository) result = { keep: 'repository-mismatch' }
      else {
        const proof = await proveDelivered(entry).catch((error) => { throw annotate(error, { project: entry.project, issue: entry.issueId, run: entry.runId, step: 'proof' }) })
        result = proof.proved ? { ok: true, target: proof.target } : { keep: proof.reason }
      }
    }
    decisions.set(key, result)
    return result
  }

  const reports = []
  for (const { repository: given, projects = [] } of repositories) {
    const at = { projects, repository: given, step: 'repository' }
    const repository = await fs.realpath(given).catch((error) => { throw new RefRetirementAborted(`repository ${given} cannot be read: ${error.code ?? error.message}`, { kind: 'enumeration', at }) })
    const format = await refFormat(repository).catch((error) => { throw annotate(error, at) })
    const refs = await listRefs(repository).catch((error) => { throw annotate(error, at) })
    const report = { repository, projects, refFormat: format, preview: true, total: refs.length, byFamily: {}, retire: [], kept: {} }
    for (const r of refs) count(report.byFamily, r.ref.split('/')[2] ?? 'other')
    if (format !== 'files') {
      report.blocked = 'unsupported-ref-format'
      report.kept['unsupported-ref-format'] = refs.length
      reports.push(report)
      continue
    }
    for (const r of refs) {
      if (r.symref) { count(report.kept, 'symbolic'); continue }
      const parsed = parseRef(r.ref)
      if (!parsed) { count(report.kept, 'other-shape'); continue }
      const holders = index.byRun.get(parsed.runId) ?? []
      if (!holders.length) { count(report.kept, 'unattributed'); continue }
      if (holders.length > 1) { count(report.kept, 'ambiguous'); continue }
      const result = await decide(holders[0], repository)
      if (!result.ok) { count(report.kept, result.keep); continue }
      report.retire.push({ ref: r.ref, oid: r.oid, runId: parsed.runId, project: holders[0].project, issue: holders[0].issueId, destination: result.target })
    }
    reports.push(report)
  }
  return { reports, index }
}

function annotate (error, at) {
  if (error instanceof RefRetirementAborted && !error.at) error.at = at
  return error
}

/** The reply lines of a running `update-ref --stdin`, awaited one at a time. */
function replies (child) {
  const queue = [], waiting = []
  let buffer = '', closed = false
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1)
      if (waiting.length) waiting.shift()(line); else queue.push(line)
    }
  })
  child.stdout.on('close', () => { closed = true; while (waiting.length) waiting.shift()(null) })
  return () => queue.length ? Promise.resolve(queue.shift()) : closed ? Promise.resolve(null) : new Promise((resolve) => waiting.push(resolve))
}

const EXPECTED_OID_REFUSAL = /^fatal: prepare: cannot lock ref '([^']+)': is at [0-9a-f]+ but expected [0-9a-f]+\n?$/

/**
 * One transaction deleting `selected` ([{ ref, oid }]) in `repository`, each
 * against its oid, with --no-deref. While prepared (Git then holds every ref's
 * lock), the refs are read again: any that moved, vanished or turned symbolic
 * aborts the whole transaction (`changed`, nothing deleted). Returns
 * { retired, changed }. Anything else unexpected throws RefRetirementAborted.
 */
export async function deleteTransaction (repository, selected, { afterPrepare = null } = {}) {
  const command = 'git update-ref --no-deref --stdin'
  const child = spawn('git', gitArgs(['--git-dir', repository, 'update-ref', '--no-deref', '--stdin']), { env: retirementEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => { stderr += c })
  child.stdin.on('error', () => {})
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)))
  child.on('error', () => {})
  const next = replies(child)
  const send = (line) => child.stdin.write(line + '\n')
  const fail = async (message) => {
    child.stdin.end()
    await exited
    const refusal = EXPECTED_OID_REFUSAL.exec(stderr)
    if (refusal && selected.some((s) => s.ref === refusal[1])) return { retired: [], changed: selected.map((s) => s.ref) }
    throw new RefRetirementAborted(`${command}: ${message}${stderr ? `: ${stderr.trim().split('\n')[0]}` : ''}`, { kind: 'git-failed', command, stderr, at: { repository, step: 'transaction' } })
  }
  const expect = async (line, reply) => {
    send(line)
    const got = await next()
    return got === reply
  }
  if (!(await expect('start', 'start: ok'))) return fail('start was not acknowledged')
  for (const s of selected) send(`delete ${s.ref} ${s.oid}`)
  if (!(await expect('prepare', 'prepare: ok'))) return fail('prepare was not acknowledged')
  if (afterPrepare) await afterPrepare()
  let now
  try {
    now = await listRefs(repository, selected.map((s) => s.ref))
  } catch (error) {
    await expect('abort', 'abort: ok').catch(() => {})
    child.stdin.end()
    await exited
    throw annotate(error, { repository, step: 'prepared re-check' })
  }
  const exact = now.filter((r) => selected.some((s) => s.ref === r.ref))
  const intact = selected.every((s) => exact.some((r) => r.ref === s.ref && r.oid === s.oid && !r.symref)) && exact.length === selected.length
  if (!intact) {
    const aborted = await expect('abort', 'abort: ok')
    child.stdin.end()
    const code = await exited
    if (!aborted || code !== 0 || stderr) throw new RefRetirementAborted(`${command}: abort was not clean${stderr ? `: ${stderr.trim()}` : ''}`, { kind: 'git-failed', command, stderr, at: { repository, step: 'abort' } })
    return { retired: [], changed: selected.filter((s) => !exact.some((r) => r.ref === s.ref && r.oid === s.oid && !r.symref)).map((s) => s.ref) }
  }
  // Git has said something on stderr while preparing: a warning, never a commit after it.
  if (stderr) {
    await expect('abort', 'abort: ok').catch(() => {})
    child.stdin.end()
    await exited
    throw new RefRetirementAborted(`${command} warned before commit: ${stderr.trim().split('\n')[0]}`, { kind: 'git-warning', command, stderr, at: { repository, step: 'prepared' } })
  }
  if (!(await expect('commit', 'commit: ok'))) return fail('commit was not acknowledged')
  child.stdin.end()
  const code = await exited
  if (code !== 0 || stderr) throw new RefRetirementAborted(`${command} ${code !== 0 ? `exited ${code}` : 'warned'}: ${stderr.trim()}`, { kind: code !== 0 ? 'git-failed' : 'git-warning', command, stderr, at: { repository, step: 'commit' } })
  return { retired: selected.map((s) => s.ref), changed: [] }
}

/**
 * Retire `selected` ([{ ref, oid }]) in `repository` under the delivery lock of
 * every repository in `lockRepositories` (runtime/source-lock.mjs). Under the
 * lock: the ref format again, a strict re-listing (a name no longer direct at
 * its captured oid stays, `changed`), then `reprove` (the tool's proofs again;
 * returns the subset still proved and why the rest stays), then the transaction.
 */
export async function retireRefs ({ repository, lockRepositories = [repository], selected, reprove = null, clock, hooks = {} }) {
  const locks = await acquireSourceLocks([repository, ...lockRepositories], { purpose: 'ref-retirement', clock })
  try {
    if ((await refFormat(repository)) !== 'files') return { retired: [], changed: [], dropped: selected.map((s) => ({ ref: s.ref, reason: 'unsupported-ref-format' })), blocked: 'unsupported-ref-format' }
    const current = new Map((await listRefs(repository)).map((r) => [r.ref, r]))
    const changed = []
    let still = selected.filter((s) => {
      const r = current.get(s.ref)
      const ok = r && !r.symref && r.oid === s.oid
      if (!ok) changed.push(s.ref)
      return ok
    })
    let dropped = []
    if (reprove && still.length) ({ keep: still, dropped } = await reprove(still))
    if (!still.length) return { retired: [], changed, dropped }
    if (hooks.beforePrepare) await hooks.beforePrepare()
    const result = await deleteTransaction(repository, still, { afterPrepare: hooks.afterPrepare })
    return { retired: result.retired, changed: [...changed, ...result.changed], dropped }
  } finally {
    await releaseSourceLocks(locks)
  }
}

/**
 * Apply the scan: per repository, retire what it listed, the proofs made again
 * under the lock (destination re-read and equal to the preview's). Returns the
 * per-repository outcome; a Git warning or enumeration error throws.
 */
export async function applyRetirement ({ issuesRoot, repositories, actionsOf, clock, hooks = {} }) {
  const { reports } = await scanRetirement({ issuesRoot, repositories, actionsOf })
  const outcomes = []
  for (const report of reports) {
    if (report.blocked || !report.retire.length) { outcomes.push({ ...report, retired: [], changed: [], dropped: [] }); continue }
    const destinations = [...new Set(report.retire.map((r) => r.destination.repository))]
    const reprove = async (still) => {
      // The scan again, now under the lock: the gates and the proof, the destination (path, repository, HEAD) equal to the preview's.
      const again = await scanRetirement({ issuesRoot, repositories: [{ repository: report.repository, projects: report.projects }], actionsOf })
      const listed = again.reports[0].retire
      const keep = [], dropped = []
      for (const s of still) {
        const before = report.retire.find((r) => r.ref === s.ref)
        const now = listed.find((r) => r.ref === s.ref && r.oid === s.oid)
        if (now && JSON.stringify(now.destination) === JSON.stringify(before.destination)) keep.push(s); else dropped.push({ ref: s.ref, reason: now ? 'destination-mismatch' : 'no-longer-proved' })
      }
      return { keep, dropped }
    }
    if (hooks.beforeLock) await hooks.beforeLock(report)
    const result = await retireRefs({ repository: report.repository, lockRepositories: destinations, selected: report.retire.map(({ ref, oid }) => ({ ref, oid })), reprove, clock, hooks })
    outcomes.push({ ...report, preview: false, ...result })
  }
  return outcomes
}

/**
 * deleteRun's side, before anything is removed: the gates on the run being
 * deleted, read from the strict inventory of every open issue (the run id held
 * by this issue alone: a run of that id anywhere else keeps the refs), the
 * record read raw, and the refs named for it, captured with their oids.
 * { eligible, repository, refs } or { eligible: false, reason }.
 */
export async function planDeletedRun ({ issuesRoot, issuePath, runId, actionsOf }) {
  const holders = (await inventory(issuesRoot)).byRun.get(runId) ?? []
  if (holders.length > 1) return { eligible: false, reason: 'ambiguous' }
  const entry = holders[0]
  if (!entry || await realOrNull(entry.issuePath) !== await realOrNull(issuePath)) return { eligible: false, reason: 'unreadable-record' }
  const result = await evaluateRun(entry, { actionsOf, deleting: true })
  if (!result.ok) return { eligible: false, reason: result.keep }
  const repository = await realOrNull(recordedRepository(entry.run))
  if (!repository) return { eligible: false, reason: 'repository-mismatch' }
  if ((await refFormat(repository)) !== 'files') return { eligible: false, reason: 'unsupported-ref-format' }
  const refs = (await listRefs(repository)).filter((r) => !r.symref && parseRef(r.ref)?.runId === runId).map(({ ref, oid }) => ({ ref, oid }))
  return { eligible: true, repository, refs }
}
