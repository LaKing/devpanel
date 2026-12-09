// A run's workspace after the run: whether it is unchanged, and releasing, discarding or removing it.
import fs from 'node:fs/promises'
import { baselineOf } from '../fingerprint.mjs'
import * as store from '../store.mjs'
import { run } from './basics.mjs'
import { directoryProvider } from './other-providers.mjs'
import { gitWorktreeProvider } from './worktree-provider.mjs'

/*
 * Releasing the issue and destroying the candidate are different acts.
 *
 * The git provider's release() is `worktree remove --force`, which deletes
 * uncommitted work. A run that stopped without delivering still holds the only
 * copy of what was written, so the two must be callable apart: ownership always
 * goes back, the candidate goes only when it is genuinely redundant.
 */

/**
 * Is this workspace provably identical to the baseline it started from?
 *
 * The question matters because the alternative test — "did the run record a
 * revision" — answers a different one. A revision is fingerprinted from a
 * response, so an author that edited files and was then cancelled, killed or
 * failed before it ever answered has produced no revision and plenty of work.
 *
 * Three outcomes, and only the first permits deleting anything:
 *   proven-unchanged  the content hashes match the persisted baseline exactly
 *   changed           they do not
 *   unprovable        the baseline or the workspace could not be read
 *
 * Unprovable is treated as changed. Being wrong in that direction wastes disk;
 * being wrong in the other direction destroys work nobody kept a copy of.
 */
export async function workspaceUnchanged (engine) {
  const dir = engine.run.workspace?.path
  if (!dir) return { unchanged: true, proven: true, reason: 'there is no workspace' }

  try {
    await fs.access(dir)
  } catch {
    return { unchanged: true, proven: true, reason: 'the workspace is not on disk' }
  }

  const baseline = engine.baseline?.size ? engine.baseline : await store.readBaseline(engine.issuePath, engine.runId)
  if (!baseline) {
    return { unchanged: false, proven: false, reason: 'no baseline was recorded, so nothing can be compared' }
  }
  if (baseline.modesError) {
    return { unchanged: false, proven: false, reason: `the recorded modes could not be read, so a mode change cannot be ruled out — ${baseline.modesError}` }
  }

  let current
  try {
    current = await baselineOf(dir)
  } catch (error) {
    return { unchanged: false, proven: false, reason: `the workspace could not be read: ${error.message}` }
  }

  if (current.size !== baseline.size) {
    return { unchanged: false, proven: true, reason: 'the workspace has files the baseline does not, or is missing some' }
  }
  for (const [rel, hash] of current) {
    if (baseline.get(rel) !== hash) {
      return { unchanged: false, proven: true, reason: `${rel} differs from the baseline` }
    }
    const mode = baseline.modes?.get(rel)
    if (mode !== undefined && current.modes?.get(rel) !== mode) {
      return { unchanged: false, proven: true, reason: `${rel} changed mode since the baseline` }
    }
  }
  return { unchanged: true, proven: true, reason: 'every file matches the baseline' }
}

/** Hand the issue back. The workspace, if any, stays exactly where it is. */
export async function releaseOwnership (engine, { reason = null } = {}) {
  if (engine.run.workspace?.path && engine.run.workspace.state === 'active') {
    engine.run.workspace.state = 'retained'
    engine.run.workspace.retainedReason = reason
    await store.writeRun(engine.issuePath, engine.runId, engine.run)
  }
  await engine.runLock?.release()
}

/** Destroy the candidate. Irreversible: only for work that is captured or absent. */
export async function discardWorkspace (engine) {
  if (!engine.run.workspace?.path || engine.run.workspace.state === 'removed') return
  if (engine.run.workspace.isolation === 'in-place') {
    // The workspace IS the project. Nothing here may delete it.
    engine.run.workspace.state = 'retained'
    engine.run.workspace.retainedReason = 'in-place: the project checkout is never removed'
    await store.writeRun(engine.issuePath, engine.runId, engine.run)
    return
  }
  await engine.workspaceProvider?.release({ projectPath: engine.projectPath, path: engine.run.workspace.path, repository: engine.run.workspace.repository ?? null })
  if (engine.run.workspace.retention && engine.run.workspace.scratchPath) await fs.rm(engine.run.workspace.scratchPath,{recursive:true,force:true})
  // Related-project snapshots are copies of other projects: they go with the
  // worktree, and never into an archive bundle.
  for (const r of engine.run.workspace.related ?? []) if (r.snapshot) await fs.rm(r.snapshot, { recursive: true, force: true }).catch(() => {})
  engine.run.workspace.state = 'removed'
  engine.run.workspace.retainedReason = null
  engine.workspaceReleasedAt = engine.clock.now()
  await store.writeRun(engine.issuePath, engine.runId, engine.run)
}

/**
 * Remove a settled run's workspace without loading its engine (run deletion,
 * supervisor.deleteRun). The provider is chosen as resumeRun chooses it; an
 * in-place workspace is the project checkout and is never touched.
 */
export async function removeRunWorkspace (run, projectPath) {
  const ws = run.workspace
  if (!ws?.path || ws.state === 'removed' || ws.isolation === 'in-place') return
  const provider = ws.base?.policy === 'staged-release' || ws.isolation === 'none' ? directoryProvider : gitWorktreeProvider
  await provider.release({ projectPath, path: ws.path, repository: ws.repository ?? null })
  if (ws.scratchPath) await fs.rm(ws.scratchPath, { recursive: true, force: true })
  for (const r of ws.related ?? []) if (r.snapshot) await fs.rm(r.snapshot, { recursive: true, force: true }).catch(() => {})
}

/** Discard the candidate and hand the issue back. The teardown path. */
export async function releaseWorkspace (engine) {
  await discardWorkspace(engine)
  await engine.runLock?.release()
}
