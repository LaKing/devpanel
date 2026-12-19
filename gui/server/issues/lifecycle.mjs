// Issue storage part: archive, pack, restore and delete: each holds the issue's locks for the whole operation (issue-locks.mjs,
// issue-bundle.mjs).
import { resolveProjectPath } from '../project-path.mjs'
import { writeJson } from '../runtime/persistence.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { reconcilePending } from '../runtime/run-control.mjs'
import { acquireIssueLock, admissionLockFile, removeAllSettled, withIssueLock } from '../issue-locks.mjs'
import { removeHandoff } from '../handoff-files.mjs'
import { unrecordedCleanup, unrecordedRefusal } from '../runtime/cleanup-barrier.mjs'
import { ARCHIVE_FILE, archiveState } from '../issue-archive.mjs'
import { archiveRoot, archivedIdHolders, bundleFiles, deletePacked, packIssue, packedSummary, refuseArchiveOverBundle, unpackIssue } from '../issue-bundle.mjs'

export function lifecyclePart (store) {
  /**
   * Archive hides an issue; it is not a statement about it. Archiving without a
   * disposition is always possible from the panel; it is recorded as an override
   * on the archive record, with the reason when one was given. The supervisor's
   * own rule (a disposition first) lives in the supervisor, not here.
   */
  async function setIssueArchived (project, id, archived, { overrideReason = null, admissionHeld = false, seams = {} } = {}) {
    await store.requireProject(project)
    requireOwnId(project, id)
    if (!store.ISSUE_PATTERN.test(String(id))) await store.issueDir(project, id)
    if (archived) await archiveIssue(project, id, { overrideReason, admissionHeld, seams })
    else await restoreIssue(project, id, { admissionHeld, seams })
    return store.getIssue(project, id)
  }

  /*
   * Pack, restore and delete hold the issue's lifecycle locks for the whole operation
   * (issue-locks.mjs), in two phases: the project's admission lock (unless the caller
   * already holds it: an inquiry's pack and reopen run inside the supervisor's admission)
   * and the id's bundle lock; then, with those held, they decide what is there (a folder,
   * a bundle, neither) and only for a folder take its run lock (a dead owner taken over, an
   * unknown one never), its step lock and the moves lock. Every refusal comes before the
   * first change and is ISSUE_BUSY (409, retryable). `seams` exist only for tests.
   */
  const LIFECYCLE_WAIT_MS = 10000

  /*
   * An id a lifecycle operation, an archived note or a receipt acts on names a direct child of the project
   * folder: ISSUE_PATTERN alone admits separators and dot segments in the slug, which would reach outside it.
   */
  function requireOwnId (project, id) {
    const value = typeof id === 'string' ? id : ''
    const projectDir = path.resolve(store.ISSUES_DIR, project)
    if (!value || /[/\\\0]/.test(value) || value === '.' || value === '..' || path.dirname(path.resolve(projectDir, value)) !== projectDir) {
      throw new store.IssueError('no such issue', 404)
    }
  }

  async function withOuterLocks (project, id, { purpose, doing, admissionHeld = false, seams = {} }, fn) {
    const waitMs = seams.lockWaitMs ?? LIFECYCLE_WAIT_MS
    const admission = admissionHeld ? null : await acquireIssueLock(admissionLockFile(store.ISSUES_DIR, project), { purpose, doing, waitMs: seams.admissionWaitMs ?? waitMs, mkdir: true })
    try {
      return await withIssueLock(bundleFiles(store.ISSUES_DIR, project, id).lock, { purpose, doing, waitMs, mkdir: true }, fn)
    } finally {
      await admission?.release()
    }
  }

  async function withFolderLocks (project, dir, { purpose, doing, seams = {} }, fn) {
    const waitMs = seams.lockWaitMs ?? LIFECYCLE_WAIT_MS
    return withIssueLock(path.join(dir, '.run.lock'), { purpose, doing, waitMs: 0 }, () =>
      withIssueLock(path.join(dir, '.step-alloc.lock'), { purpose, doing, waitMs }, () =>
        withIssueLock(path.join(archiveRoot(store.ISSUES_DIR), project, '.moves.lock'), { purpose, doing, waitMs, mkdir: true }, fn)))
  }

  async function archiveIssue (project, id, { overrideReason, admissionHeld, seams }) {
    const doing = `Archiving ${id}`
    await withOuterLocks(project, id, { purpose: 'issue-archive', doing, admissionHeld, seams }, async () => {
      const dir = path.join(store.ISSUES_DIR, project, id)
      if (!await store.folderExists(dir)) {
        // Archiving what is already packed is a repeat, and harmless.
        if (await packedSummary(store.ISSUES_DIR, project, id)) return
        await store.issueDir(project, id)
      }
      await withFolderLocks(project, dir, { purpose: 'issue-archive', doing, seams }, async () => {
        // Refused before the marker: the folder stays as it was, and the bundle of its id with it.
        await refuseArchiveOverBundle(store.ISSUES_DIR, project, id)
        const marked = Boolean(await archiveState(dir))
        if (!marked) {
          await refuseActiveRuns(dir, 'archiving')
          await requireCleanupRecorded(dir, 'archiving this issue')
        }
        await seams.whileLocked?.(dir)
        if (!marked) await writeArchiveMarker(dir, overrideReason)
        await packHeld(project, id, dir)
      })
    })
  }

  /** Pack an archived issue out of the project folder (issue-bundle.mjs). Only the archive endpoint treats a packed issue as a repeat. */
  async function packArchived (project, id, { admissionHeld = false, seams = {} } = {}) {
    await store.requireProject(project)
    requireOwnId(project, id)
    const doing = `Packing ${id}`
    return withOuterLocks(project, id, { purpose: 'issue-pack', doing, admissionHeld, seams }, async () => {
      const dir = path.join(store.ISSUES_DIR, project, id)
      if (!await store.folderExists(dir)) {
        if ((await archivedIdHolders(store.ISSUES_DIR, project, id)).length) throw Object.assign(new Error(`${id} has no folder to pack; it was packed already.`), { status: 409 })
        await store.issueDir(project, id)
      }
      return withFolderLocks(project, dir, { purpose: 'issue-pack', doing, seams }, async () => {
        if (!await archiveState(dir)) throw new store.IssueError('Only an archived issue is packed.', 409)
        await seams.whileLocked?.(dir)
        return packHeld(project, id, dir)
      })
    })
  }

  /** The pack itself; the caller holds every lifecycle lock of the issue. */
  async function packHeld (project, id, dir) {
    await requireCleanupRecorded(dir, 'packing this issue')
    await refuseActiveRuns(dir, 'packing')
    const issue = await store.readIssue(project, id)
    let released = null
    const summary = await packIssue({
      issuesDir: store.ISSUES_DIR, project, id, held: true,
      issue: { ...issue, runs: await store.runSummaries(dir) },
      releaseWorktrees: async (paths) => { released = await releaseWorktrees(dir, project, { only: paths }) }
    })
    if (released?.pruned) await store.git('git', ['-C', released.projectPath, 'worktree', 'prune']).catch(() => {})
    return summary
  }

  /*
   * Restore: a packed issue is unpacked with its run and step locks already taken in the
   * extracted tree (issue-bundle.mjs unpackIssue); an archived folder takes them in place.
   * Either way the marker comes off and the kept notes become steps under those locks.
   */
  async function restoreIssue (project, id, { admissionHeld, seams }) {
    const doing = `Restoring ${id}`
    await withOuterLocks(project, id, { purpose: 'issue-restore', doing, admissionHeld, seams }, async () => {
      const dir = path.join(store.ISSUES_DIR, project, id)
      if ((await archivedIdHolders(store.ISSUES_DIR, project, id)).length) {
        // A folder beside its bundle is refused there, as a collision naming both.
        await unpackIssue({
          issuesDir: store.ISSUES_DIR, project, id, bundleHeld: true, issueLocks: { purpose: 'issue-restore' },
          beforePublish: seams.beforePublish, removeFile: seams.removeFile, releaseLock: seams.releaseLock, movesWaitMs: seams.lockWaitMs ?? LIFECYCLE_WAIT_MS,
          whilePublished: (target) => unarchiveHeld(project, id, target, seams)
        })
        return
      }
      if (!await store.folderExists(dir)) await store.issueDir(project, id)
      await withFolderLocks(project, dir, { purpose: 'issue-restore', doing, seams }, () => unarchiveHeld(project, id, dir, seams))
    })
  }

  async function unarchiveHeld (project, id, dir, seams) {
    await seams.whileLocked?.(dir)
    await fs.rm(path.join(dir, ARCHIVE_FILE), { force: true })
    await drainHeld(project, id)
  }

  /*
   * Kept notes of a restored issue become its steps, with the step lock the restore holds; the
   * notes file goes only after every note is written (each keyed by invocationId, so a retried
   * restore repeats nothing). Still held by a bundle: the notes are that issue's.
   */
  async function drainHeld (project, id) {
    if ((await archivedIdHolders(store.ISSUES_DIR, project, id)).length) return
    for (const { name, text, invocationId } of await store.readArchivedNotes(project, id)) await store.createStep(project, id, { name, text, invocationId, stepLockHeld: true })
    await fs.rm(bundleFiles(store.ISSUES_DIR, project, id).notes, { force: true })
  }

  /*
   * An in-place run's unproved cleanup outlives its run record only in the
   * project barrier file (reconcile reads active issues alone). An open entry the
   * file does not hold — its write failed — would be dropped by archiving,
   * packing or deleting the issue, so each is refused instead.
   */
  async function requireCleanupRecorded (dir, verb) {
    for (const name of await fs.readdir(path.join(dir, 'runs')).catch(() => [])) {
      if (name.startsWith('worktree-') || name.startsWith('workspace-')) continue
      const run = await fs.readFile(path.join(dir, 'runs', name, 'run.json'), 'utf8').then(JSON.parse, () => null)
      if ((await unrecordedCleanup(path.dirname(dir), run)).length) throw new store.IssueError(unrecordedRefusal(run, verb), 409)
    }
  }

  /*
   * A run that is live, paused, awaiting reconcile or recovery refuses archiving, packing
   * and deleting. Read under the run lock, so a dead owner's lock taken over still finds
   * its run's record saying so.
   */
  async function refuseActiveRuns (dir, verb) {
    let runs = []
    try { runs = await fs.readdir(path.join(dir, 'runs'), { withFileTypes: true }) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    for (const entry of runs.filter((e) => e.isDirectory())) {
      let run
      try { run = JSON.parse(await fs.readFile(path.join(dir, 'runs', entry.name, 'run.json'), 'utf8')) } catch (error) {
        if (error.code === 'ENOENT') continue
        throw new store.IssueError(`Run state could not be checked. Resolve it before ${verb}.`, 409)
      }
      if (['pending', 'preflighting', 'running', 'stopping', 'paused'].includes(run.status) ||
          reconcilePending(run) ||
          run.recovery?.required || run.blockedReason === 'recovery-required' ||
          Object.values(run.participants ?? {}).some((p) => p.pendingInvocation || p.state === 'recovery-required')) {
        throw new store.IssueError(`Stop the active run and resolve any pending recovery before ${verb} this issue.`, 409)
      }
    }
  }

  // Archive preserves every existing file in place; the override lives in the archive record itself, the one file archiving creates.
  async function writeArchiveMarker (dir, overrideReason) {
    let meta = {}
    try { meta = JSON.parse(await fs.readFile(path.join(dir, store.META_FILE), 'utf8')) } catch { meta = {} }
    let archiveOverride = null
    if (!meta.disposition) {
      const reason = typeof overrideReason === 'string' && overrideReason.trim() ? overrideReason.trim() : null
      archiveOverride = { reason }
    }
    await writeJson(path.join(dir, ARCHIVE_FILE), { archivedAt: new Date().toISOString(), ...(archiveOverride ? { override: archiveOverride } : {}) })
  }

  /**
   * Hand every git worktree living under `dir` back to the project that owns it.
   *
   * A run's workspace is a worktree of the HOST project, registered in that
   * repository's .git/worktrees. Deleting the issue folder on its own leaves the
   * registration behind — `git worktree list` in the project keeps reporting a
   * path that is not there any more. Since a blocked or cancelled run deliberately
   * keeps its worktree, an issue being deleted is quite likely to hold one.
   *
   * Removal first, prune afterwards: prune clears any registration whose directory
   * has gone, which covers whatever removal could not handle.
   */
  async function releaseWorktrees (dir, project, { only = null } = {}) {
    const projectPath = await resolveProjectPath(project, { projectsDir: store.PROJECTS_DIR })
    const inside = only
      ? (p) => only.includes(p)
      : (p) => p === dir || p.startsWith(dir + path.sep)

    let listed = ''
    try {
      ({ stdout: listed } = await store.git('git', ['-C', projectPath, 'worktree', 'list', '--porcelain']))
    } catch {
      // Not a git repository, or unreadable: there is no registration to strip.
      return { pruned: false }
    }

    for (const line of listed.split(String.fromCharCode(10))) {
      if (!line.startsWith('worktree ')) continue
      const at = line.slice('worktree '.length).trim()
      if (!inside(at)) continue
      await store.git('git', ['-C', projectPath, 'worktree', 'remove', '--force', at]).catch(() => {})
    }
    return { projectPath, pruned: true }
  }

  /**
   * Delete an issue and everything under it, permanently.
   *
   * Gated behind archiving on purpose. Archive is the reversible step and already
   * refuses an issue with a live or recovery-required run, so delete never has to
   * reason about one — and nothing can be destroyed that was not first taken out
   * of the active lists deliberately.
   *
   * Under the lifecycle locks (setIssueArchived above), decided only once they are held.
   * A folder leaves its public path in one rename before anything is removed, so its
   * locks and marker stand until it is unreachable. A failure after that rename leaves
   * the moved-aside folder where it is and names it (`strandedPath`); nothing recovers it.
   */
  async function deleteIssue (project, id, { seams = {} } = {}) {
    await store.requireProject(project)
    requireOwnId(project, id)
    if (!store.ISSUE_PATTERN.test(String(id))) await store.issueDir(project, id)
    const doing = `Deleting ${id}`
    return withOuterLocks(project, id, { purpose: 'issue-delete', doing, seams }, async () => {
      const dir = path.join(store.ISSUES_DIR, project, id)
      const files = bundleFiles(store.ISSUES_DIR, project, id)
      const holders = await archivedIdHolders(store.ISSUES_DIR, project, id)
      if (!await store.folderExists(dir)) {
        if (!holders.length) throw new store.IssueError('no such issue', 404)
        const summary = await packedSummary(store.ISSUES_DIR, project, id)
        await seams.whileLocked?.(null)
        await deletePacked(store.ISSUES_DIR, project, id, { removeFile: seams.removeFile })
        await removeHandoff(store.ISSUES_DIR, project, id)
        await writeJson(path.join(store.ISSUES_DIR, project, '.deleted-issues', id + '.json'), { project, id, runIds: (summary?.results ?? []).map((r) => r.runId), deletedAt: new Date().toISOString(), packed: true })
        return { project, id, deleted: true }
      }
      return withFolderLocks(project, dir, { purpose: 'issue-delete', doing, seams }, async () => {
        if (!await archiveState(dir)) {
          throw new store.IssueError('Archive this issue before deleting it. Archiving is reversible; deleting is not.', 409)
        }
        await refuseActiveRuns(dir, 'deleting')
        await requireCleanupRecorded(dir, 'deleting this issue')
        await seams.whileLocked?.(dir)
        const runIds = (await fs.readdir(path.join(dir,'runs')).catch(error=>{if(error.code==='ENOENT')return [];throw error})).filter(id=>!id.startsWith('worktree-')&&!id.startsWith('workspace-'))
        const released = await releaseWorktrees(dir, project)
        const removing = await fs.mkdtemp(path.join(path.dirname(dir), '.removing-'))
        const moved = path.join(removing, id)
        try { await fs.rename(dir, moved) } catch (error) {
          await fs.rmdir(removing).catch(() => {})
          throw error
        }
        try {
          await seams.afterUnpublish?.(moved)
          // What is kept beside a bundle of this id is that issue's, not this folder's.
          if (!holders.length) await removeHandoff(store.ISSUES_DIR, project, id, file =>
            removeAllSettled([files.notes, files.repeatLookup, file], seams.removeFile))
          await fs.rm(removing, { recursive: true, force: true })
          await writeJson(path.join(path.dirname(dir),'.deleted-issues',id+'.json'), {project,id,runIds,deletedAt:new Date().toISOString()})
        } catch (error) {
          if (await store.folderExists(moved)) throw strandedError(error, moved)
          throw error
        }
        // After the directory is gone, so every registration that pointed into it
        // is now prunable.
        if (released.pruned) {
          await store.git('git', ['-C', released.projectPath, 'worktree', 'prune']).catch(() => {})
        }
        return { project, id, deleted: true }
      })
    })
  }

  /** A delete that failed after moving the folder aside: the folder stays there, and the error says where (index.js sends it on). */
  function strandedError (error, moved) {
    const e = error instanceof Error ? error : new Error(String(error))
    e.strandedPath = moved
    e.message = `${e.message}; the issue's folder was left at ${moved}; remove it by hand or retry the delete`
    if (typeof e.status !== 'number') e.status = 500
    return e
  }

  return { setIssueArchived, requireOwnId, packArchived, deleteIssue }
}
