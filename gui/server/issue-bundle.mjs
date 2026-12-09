import fs from 'node:fs/promises'
import path from 'node:path'

import { writeJson } from './runtime/persistence.mjs'
import { relocate, withLock } from './runtime/lock.mjs'
import { acquireIssueLock, removeAllSettled } from './issue-locks.mjs'
import { run, BIG, bundleFiles, exists, readJson, archivedIdHolders, collision, refuseArchiveOverBundle, withMoves, filesIn, restoreOwnerAccess } from './issue-bundle/files.mjs'
import { runRecords, results, stagingOperations, saveWorktreeChanges } from './issue-bundle/records.mjs'
export { archiveRoot, bundleFiles, archivedIdHolders, refuseArchiveOverBundle, withMoves } from './issue-bundle/files.mjs'
export { packedSummary, packedSummaries, packedJournals, packedRuns, deletePacked } from './issue-bundle/packed.mjs'

/*
 * An archived issue, packed.
 *
 * Archiving takes an issue out of the project's folder and keeps it as one
 * compressed bundle under `issues/.archive/<project>/`:
 *
 *   <id>.tar.gz      the whole issue folder, minus run worktrees (checkouts of
 *                    the project). Every run's patch is inside, and a worktree's
 *                    own changes are saved as a patch before it goes.
 *   <id>.json        what is shown without unpacking: the issue as the lists
 *                    describe it, each run's summary, and each run's result
 *   <id>.runs.json   the run records, for the supervisor's history statistics
 *   <id>.notes.json  notes the engine owed the issue after it was archived, kept
 *                    beside the bundle, which stays as verified; a restore turns
 *                    them into steps (issues.js createEngineNote)
 *   <id>.coverage-receipts.json  which notes this issue's own releases still owe
 *                    others, since packing (staging-coverage.mjs)
 *   <id>.repeat-lookup.json  the outcome of a repeat lookup that was still pending when
 *                    the report was opened, in whatever state the issue is since
 *                    (report-identity.mjs); it outlives a restore, as notes do
 *
 * Packing is verified before anything is removed: the bundle must list every
 * file that was packed. Before anything is read, owner access is restored on what
 * the panel's own user owns (restoreOwnerAccess); the bundle keeps the modes as
 * restored, and run scratch is packed like everything else. Restore unpacks it
 * back into the project folder, after which the three files go. A run cannot be resumed after its issue was packed
 * — its worktree is gone — but everything it recorded comes back.
 *
 * An id names one issue. The bundle, its summary and its run records hold their id
 * (archivedIdHolders): packing refuses to replace them and restore refuses to replace
 * a folder, each naming both, and a bundle is published with link(), which cannot
 * replace one. `<bundle>.lock` keeps one pack, restore or delete per id, and a new
 * issue takes it for the id it is about to create (issues.js openIssueFolder).
 * `.moves.lock` is held while an issue moves between folder and bundle, and by a
 * listing that must see each issue exactly once (report-identity.mjs).
 *
 * Through issues.js, pack, restore and delete run under the issue's lifecycle locks
 * (issue-locks.mjs): admission, this bundle lock and, for a folder, its `.run.lock`,
 * `.step-alloc.lock` and the moves lock, for the whole operation. A packed restore takes
 * the run and step locks inside the extracted tree, so the folder appears at its path
 * already locked; no empty reservation is made. It holds the moves lock only for the
 * publishing rename and the removal of the bundle files.
 */

/**
 * Pack an issue folder into its bundle and remove the folder.
 * `issue` is the issue as the lists describe it (issues.js readIssue), kept
 * as the summary. `releaseWorktrees(dir)` hands run worktrees back to git.
 */
export async function packIssue ({ issuesDir, project, id, issue, releaseWorktrees, held = false }) {
  const dir = path.join(issuesDir, project, id)
  const files = bundleFiles(issuesDir, project, id)
  await fs.mkdir(files.dir, { recursive: true })
  // `held`: the caller holds this id's bundle lock and the moves lock for the whole pack (issues.js).
  const locked = held ? (fn) => fn() : (fn) => withLock(files.lock, { purpose: 'issue-pack' }, fn)
  const moving = held ? (fn) => fn() : (fn) => withMoves(issuesDir, project, fn)
  return locked(async () => {
    // Before a worktree is touched: a refused issue stays exactly as it was.
    if (!await exists(dir)) throw Object.assign(new Error(`${id} has no folder to pack; it was packed already.`), { status: 409 })
    await refuseArchiveOverBundle(issuesDir, project, id)
    // Before the run records, results and worktrees are read: they read nothing an unreadable mode hid.
    await restoreOwnerAccess(dir)

    const runs = await runRecords(dir)
    const { runs: runList = [], ...described } = issue
    const summary = {
      version: 1,
      issue: { ...described, path: null, packed: true },
      runs: runList,
      results: await results(dir, runs),
      operations: await stagingOperations(dir),
      packedAt: new Date().toISOString()
    }

    // Only worktrees whose changes are now saved go; any other stays in the bundle.
    const saved = await saveWorktreeChanges(dir, runs)
    await releaseWorktrees?.(saved.map((name) => path.join(dir, 'runs', name)))
    for (const name of saved) await fs.rm(path.join(dir, 'runs', name), { recursive: true, force: true })
    // A private repository (0d) goes with its worktree: its base and published
    // candidates are refs in the source repository, and it is no record.
    for (const { record } of runs) {
      const root = record.workspace?.repository?.kind === 'private' ? path.join(dir, 'runs', record.runId, 'git') : null
      if (root && !await exists(path.join(dir, 'runs', `worktree-${record.runId}`))) await fs.rm(root, { recursive: true, force: true })
    }

    const packed = await filesIn(dir)
    // This attempt's own file: nothing else can name what becomes the bundle, and tar has exited before it does.
    const work = await fs.mkdtemp(path.join(files.dir, '.pack-'))
    const tmp = path.join(work, 'bundle.tar.gz')
    let removing
    try {
      await run('tar', ['-C', path.join(issuesDir, project), '--exclude', `${id}/.run.lock`, '--exclude', `${id}/.run.lock.*`, '--exclude', `${id}/.step-alloc.lock`, '--exclude', `${id}/.step-alloc.lock.*`, '-czf', tmp, id], BIG)
      // Verified before anything is removed: the bundle unpacks, and holds every
      // file that was there. Unpacked rather than listed: tar escapes names in a
      // listing (a seat once created a file named with git's C-quoting, `\\303\\237…`),
      // GNU tar's way out (--quoting-style=literal) does not exist in macOS's bsdtar,
      // and an unpacked tree is compared by the same filesIn() whatever tar wrote.
      const verifyDir = await fs.mkdtemp(path.join(path.dirname(files.bundle), '.verify-'))
      let unpacked
      try {
        await run('tar', ['-C', verifyDir, '-xzf', tmp], BIG)
        unpacked = new Set(await filesIn(path.join(verifyDir, id)).catch(() => []))
      } finally {
        await fs.rm(verifyDir, { recursive: true, force: true })
      }
      const missing = packed.filter((f) => !unpacked.has(f))
      if (missing.length) {
        throw Object.assign(new Error(`The archive bundle is missing ${missing.length} file(s) (${missing.slice(0, 3).join(', ')}); the issue was left unpacked.`), { status: 500 })
      }
      const unpackedBytes = (await Promise.all(packed.map((f) => fs.lstat(path.join(dir, f)).then((s) => s.size, () => 0)))).reduce((a, b) => a + b, 0)
      await moving(async () => {
        // link(), not rename(): it cannot replace a bundle another writer put there.
        try { await fs.link(tmp, files.bundle) } catch (error) {
          if (error.code === 'EEXIST') throw collision(issuesDir, project, id, `Archiving ${id}`)
          throw error
        }
        await fs.rm(work, { recursive: true, force: true })
        summary.bundle = { bytes: (await fs.stat(files.bundle)).size, unpackedBytes, files: packed.length }
        await writeJson(files.runs, runs.map((r) => r.record))
        await writeJson(files.summary, summary)
        // Out of reach in one step, then removed: a request reading the issue meanwhile sees it whole or
        // not at all. It never sees a run whose journal has gone, and cannot write into a tree being removed.
        removing = await fs.mkdtemp(path.join(path.dirname(dir), '.removing-'))
        await fs.rename(dir, path.join(removing, id))
      })
    } finally {
      await fs.rm(work, { recursive: true, force: true })
    }
    await fs.rm(removing, { recursive: true, force: true })
    return summary
  })
}

/**
 * Unpack a bundle back into the project folder; the bundle files go once it is there.
 * Extracted privately and published whole by one rename onto a path that does not exist:
 * anything already there, empty or not, refuses the restore. No reservation is made, so
 * no empty folder can take a writer before the content arrives; new issues and other
 * lifecycle operations of this id are kept out by the bundle lock (held throughout).
 *
 * `issueLocks` ({purpose}): take `.run.lock` and `.step-alloc.lock` inside the extracted
 * tree before it is published, so the folder appears at its path already locked; the
 * handles follow it (lock.mjs relocate) and are released only after every bundle file
 * removal has settled and `whilePublished(target)` has run. `bundleHeld`: the caller
 * holds this id's bundle lock. `beforePublish`, `removeFile` and `releaseLock` exist only so a
 * test can land between the steps.
 */
export async function unpackIssue ({ issuesDir, project, id, beforePublish = null, bundleHeld = false, issueLocks = null, whilePublished = null, removeFile = null, releaseLock = null, movesWaitMs = 10000 }) {
  const files = bundleFiles(issuesDir, project, id)
  const target = path.join(issuesDir, project, id)
  await fs.mkdir(files.dir, { recursive: true })
  const locked = bundleHeld ? (fn) => fn() : (fn) => withLock(files.lock, { purpose: 'issue-restore' }, fn)
  return locked(async () => {
    const held = await archivedIdHolders(issuesDir, project, id)
    if (await exists(target)) {
      // The other restore got here first: nothing is extracted over what has happened since.
      if (!held.length) return target
      throw collision(issuesDir, project, id, `Restoring ${id}`)
    }
    const work = await fs.mkdtemp(path.join(issuesDir, project, '.restoring-'))
    let locks = []
    let failure = null
    try {
      await run('tar', ['-C', work, '-xzf', files.bundle], BIG)
      const extracted = path.join(work, id)
      if (!await exists(extracted)) {
        throw Object.assign(new Error('The bundle did not unpack to the issue folder.'), { status: 500 })
      }
      // Worktrees did not travel: say so on each run, so nothing offers to resume one.
      for (const entry of await fs.readdir(path.join(extracted, 'runs'), { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || /^(worktree|workspace)-/.test(entry.name)) continue
        const file = path.join(extracted, 'runs', entry.name, 'run.json')
        const record = await readJson(file).catch(() => null)
        if (record?.workspace && record.workspace.state !== 'removed') {
          record.workspace = { ...record.workspace, state: 'removed', retainedReason: 'removed when the issue was archived' }
          await writeJson(file, record)
        }
      }
      if (issueLocks) {
        for (const name of ['.run.lock', '.step-alloc.lock']) {
          locks.push(await acquireIssueLock(path.join(extracted, name), { purpose: issueLocks.purpose ?? 'issue-restore' }))
        }
      }
      await beforePublish?.()
      await withMoves(issuesDir, project, async () => {
        if (await fs.lstat(target).then(() => true, () => false)) throw collision(issuesDir, project, id, `Restoring ${id}`)
        await fs.rename(extracted, target)
        // Synchronously, with nothing awaited between: the handles name the published files.
        locks = locks.map((lock) => relocate(lock, path.join(target, path.basename(lock.file))))
        // Inside moves, as before: a listing never sees the folder and its bundle at once.
        await removeAllSettled([files.bundle, files.summary, files.runs, files.receipts], removeFile)
      }, { waitMs: movesWaitMs })
      await whilePublished?.(target)
    } catch (error) {
      failure = error
      throw error
    } finally {
      // Every lock is released and the work removed, whichever of them fails; a failure here is reported
      // only when nothing failed before it.
      const cleanup = []
      for (const lock of locks.reverse()) {
        try { await (releaseLock ? releaseLock(lock) : lock.release()) } catch (error) { cleanup.push(error) }
      }
      await fs.rm(work, { recursive: true, force: true }).catch((error) => cleanup.push(error))
      if (!failure && cleanup.length) throw cleanup[0]
    }
    return target
  })
}
