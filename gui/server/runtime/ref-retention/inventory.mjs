// Ref retention: the runs a repository's refs belong to, and whether a run's refs may retire.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { inspectJournalReadOnly } from '../store.mjs'
import { selectUndeliveredApproval } from '../carry-forward.mjs'
import { reconcilePending } from '../run-control.mjs'
import { ownerLiveness } from '../lock.mjs'
import { parsePatchContent } from '../../staging-coverage.mjs'
import { isIssueId } from '../../issues.js'
import { OID, NUL, RefRetirementAborted, strictGit, retirementTarget } from './git.mjs'

const SETTLED = ['completed', 'failed', 'cancelled']

const LIVE = ['preflighting', 'pending', 'running', 'stopping']

const strictDir = async (dir, at) => {
  try { return await fs.readdir(dir, { withFileTypes: true }) } catch (error) {
    throw new RefRetirementAborted(`cannot list ${dir}: ${error.code ?? error.message}`, { kind: 'enumeration', at })
  }
}

/** Whether a file exists; any answer but "yes" or "no such file" aborts. */
const strictExists = async (file, at) => {
  try { await fs.access(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw new RefRetirementAborted(`cannot read ${file}: ${error.code ?? error.message}`, { kind: 'enumeration', at })
  }
}

/**
 * The open issues' runs, strictly: a directory that cannot be listed aborts.
 * A run record that cannot be read or parsed is kept as unreadable, not an
 * abort (its refs stay). Nothing is written; no run is read through store.readRun.
 */
export async function inventory (issuesRoot) {
  const issues = []
  for (const project of await strictDir(issuesRoot, { step: 'issues' })) {
    if (!project.isDirectory() || project.name.startsWith('.')) continue
    const projectDir = path.join(issuesRoot, project.name)
    for (const issue of await strictDir(projectDir, { project: project.name, step: 'project' })) {
      if (!issue.isDirectory() || issue.name.startsWith('.')) continue
      issues.push(await issueInventory({ issuePath: path.join(projectDir, issue.name), project: project.name, issueId: issue.name }))
    }
  }
  const byRun = new Map()
  for (const issue of issues) for (const entry of issue.runs) byRun.set(entry.runId, [...(byRun.get(entry.runId) ?? []), entry])
  return { issues, byRun }
}

/** One issue folder's runs, strictly. */
async function issueInventory ({ issuePath, project, issueId }) {
  const at = { project, issue: issueId, step: 'runs' }
  const archived = await strictExists(path.join(issuePath, '.archive.json'), at)
  let entries = []
  try { entries = await fs.readdir(path.join(issuePath, 'runs'), { withFileTypes: true }) } catch (error) {
    if (error.code !== 'ENOENT') throw new RefRetirementAborted(`cannot list ${path.join(issuePath, 'runs')}: ${error.code ?? error.message}`, { kind: 'enumeration', at })
  }
  // Only a folder the panel itself takes for an issue (issues.js isIssueId, getIssue's rule) can
  // authorize anything; another (a backup, a copy) is read so a run id there still counts as a holder.
  const issue = { project, issueId, issuePath, archived, notIssue: !isIssueId(issueId), runs: [] }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('worktree-') || e.name.startsWith('workspace-')) continue
    const file = path.join(issuePath, 'runs', e.name, 'run.json')
    let run = null, written = 0
    try {
      run = JSON.parse(await fs.readFile(file, 'utf8'))
      if (!run || typeof run !== 'object' || Array.isArray(run)) run = null
    } catch { run = null }
    if (run) {
      try { written = (await fs.stat(file)).mtimeMs } catch (error) {
        throw new RefRetirementAborted(`cannot stat ${file}: ${error.code ?? error.message}`, { kind: 'enumeration', at })
      }
    }
    issue.runs.push({ project, issueId, issuePath, runId: e.name, run, written, issue })
  }
  issue.unreadable = issue.runs.some((r) => !r.run)
  issue.seedRunId = issue.unreadable ? null : selectUndeliveredApproval(issuePath, issue.runs.map((r) => ({ id: r.runId, prior: r.run, written: r.written })))?.runId ?? null
  return issue
}

/** The repository the run's refs were written in, as recorded. */
export const recordedRepository = (run) => run?.workspace?.repository?.source ?? run?.workspace?.source?.repository ?? null

async function lockLive (issuePath, runId) {
  let record
  try { record = JSON.parse(await fs.readFile(path.join(issuePath, '.run.lock'), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return false
    return true   // unreadable: cannot tell, so held
  }
  if (record?.owner?.runId !== runId) return false
  return (await ownerLiveness(record.owner)) !== 'dead'
}

async function publicationPhase (issuePath, runId) {
  try { return JSON.parse(await fs.readFile(path.join(issuePath, 'runs', runId, 'publication.json'), 'utf8'))?.phase ?? null } catch (error) {
    return error.code === 'ENOENT' ? null : 'unreadable'
  }
}

/**
 * The gates on one run, from its record and what was read beside it. `deleting`:
 * the run is being deleted (proof enough once the gates hold; its workspace goes
 * with it). Otherwise a passing run still needs proveDelivered.
 * Returns { keep: reason } or { ok: true }.
 */
export function retentionOf (entry, { actions, lockHeld = false, publication = null, journalClean = true, deleting = false } = {}) {
  if (entry.issue?.notIssue) return { keep: 'not-an-issue' }
  if (entry.issue?.archived) return { keep: 'archived-issue' }
  if (!entry.run) return { keep: 'unreadable-record' }
  if (entry.issue?.unreadable) return { keep: 'issue-has-unreadable-record' }
  if (!journalClean || publication === 'unreadable') return { keep: 'unreadable-record' }
  const run = entry.run
  if (run.runId !== entry.runId || run.issue?.project !== entry.project || run.issue?.id !== entry.issueId) return { keep: 'ambiguous-record' }
  if (LIVE.includes(run.status) || lockHeld) return { keep: 'live' }
  if (run.status === 'paused') return { keep: 'paused' }
  if (run.recovery?.required || run.journal?.recoveryRequired || Object.values(run.participants ?? {}).some((p) => p?.pendingInvocation || p?.state === 'recovery-required')) return { keep: 'recovery' }
  if (reconcilePending(run)) return { keep: 'reconcile-pending' }
  if (run.pendingDeliveryReturn) return { keep: 'delivery-return-pending' }
  if (['publishing', 'published'].includes(run.integration?.phase) || publication === 'publishing') return { keep: 'integration-pending' }
  const offered = actions(run)
  if (offered.includes('integrate')) return { keep: 'integration-pending' }
  if (offered.includes('finalize') || offered.includes('reconcile-delivery')) return { keep: 'finalize-able' }
  if (offered.includes('recover')) return { keep: 'recovery' }
  if (offered.includes('resume')) return { keep: 'resumable' }
  if (!SETTLED.includes(run.status)) return { keep: run.status === 'blocked' ? 'blocked' : 'not-settled' }
  if (offered.length !== 1 || offered[0] !== 'start-new') return { keep: `still-actionable:${offered.join(',')}` }
  if (entry.issue?.seedRunId === entry.runId) return { keep: 'carry-forward-seed' }
  if (deleting) return { ok: true }
  if (['active', 'retained'].includes(run.workspace?.state)) return { keep: 'worktree-retained' }
  const d = run.delivery, a = d?.application
  if (run.status !== 'completed' || d?.action !== 'apply-to-source' || !d.completedAt || run.landed || run.artifactApplication) return { keep: 'not-delivered' }
  if (!a || a.verified !== true || a.state !== 'complete' || ['merged', 'mergedFrom', 'merge', 'composed', 'owners'].some((k) => k in a) || d.merged || d.conflicts) return { keep: 'not-exact-delivery' }
  if (!d.revision || d.revision !== run.closure?.revision || d.reconstruction?.verified !== true || !a.path || a.path !== run.workspace?.source?.path) return { keep: 'not-exact-delivery' }
  return { ok: true }
}

/**
 * The gates on one inventoried run, reading what retentionOf needs beside the
 * record (lock, journal, publication journal), all without writing.
 */
export async function evaluateRun (entry, { actionsOf, deleting = false }) {
  if (!entry.run || entry.issue?.notIssue || entry.issue?.archived || entry.issue?.unreadable) return retentionOf(entry, { actions: actionsOf, deleting })
  const journal = await inspectJournalReadOnly(entry.issuePath, entry.runId)
  return retentionOf(entry, {
    actions: actionsOf,
    deleting,
    journalClean: journal.clean,
    lockHeld: await lockLive(entry.issuePath, entry.runId),
    publication: await publicationPhase(entry.issuePath, entry.runId)
  })
}

export const realOrNull = (p) => p ? fs.realpath(p).catch(() => null) : Promise.resolve(null)

const sha256 = (bytes) => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex')

/**
 * The proof that an exact apply-to-source delivery is committed: the patch is the
 * delivered one (its recorded hash) and covers the whole delivery (its paths are
 * changedPaths), the destination is the recorded checkout and repository, and its
 * HEAD's original tree holds every post-image (mode and full blob), deletions absent.
 * { proved: true, target } or { proved: false, reason }. Git warnings throw.
 */
export async function proveDelivered (entry) {
  const run = entry.run, d = run.delivery, ws = run.workspace
  const runDir = path.join(entry.issuePath, 'runs', entry.runId)
  const file = path.resolve(runDir, String(d.artifactRef ?? ''))
  if (!d.artifactRef || !file.startsWith(runDir + path.sep)) return { proved: false, reason: 'patch-unverified' }
  const bytes = await fs.readFile(file).catch(() => null)
  if (!bytes || !d.application?.patchHash || sha256(bytes) !== d.application.patchHash) return { proved: false, reason: 'patch-unverified' }
  const parsed = parsePatchContent(bytes.toString('utf8'))
  const changed = Array.isArray(d.changedPaths) ? d.changedPaths : []
  const paths = (parsed ?? []).map((e) => e.path)
  if (!parsed?.length || !changed.length || new Set(paths).size !== paths.length || new Set(changed).size !== changed.length ||
    paths.length !== changed.length || !changed.every((p) => paths.includes(p))) return { proved: false, reason: 'patch-unverified' }
  if (parsed.some((e) => e.post !== null && (!e.post.blob || !OID.test(e.post.blob) || !e.post.mode))) return { proved: false, reason: 'not-committed' }

  const recordedPath = ws?.source?.path, recordedRepo = ws?.source?.repository
  if (!recordedPath || !recordedRepo || !(await realOrNull(recordedPath))) return { proved: false, reason: 'destination-mismatch' }
  const target = await retirementTarget(recordedPath)
  if (target.path !== recordedPath || target.repository !== recordedRepo) return { proved: false, reason: 'destination-mismatch' }

  const listing = await strictGit(['--literal-pathspecs', '--git-dir', recordedRepo, 'ls-tree', '-r', '-t', '-z', '--full-tree', target.head, '--', ...paths])
  const tree = new Map()
  for (const line of listing.split(NUL)) {
    if (!line) continue
    const tab = line.indexOf('\t')
    const [mode, type, oid] = line.slice(0, tab).split(' ')
    tree.set(line.slice(tab + 1), { mode, type, oid })
  }
  for (const e of parsed) {
    const got = tree.get(e.path)
    if (e.post === null ? got : !got || got.type !== 'blob' || got.mode !== e.post.mode || got.oid !== e.post.blob) return { proved: false, reason: 'not-committed' }
  }
  return { proved: true, target }
}
